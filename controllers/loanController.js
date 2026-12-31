const asyncHandler = require('express-async-handler');
const prisma = require('../utils/prismaClient');
const logger = require('../utils/logger');
const { BadRequestError } = require('../GlobalExceptionHandler/exception');
const { generateApplicationPdf, formatApplicationNumber } = require('../services/pdfService');
const path = require('path');
const { streamJsonArray } = require('../utils/streamExporter');
const { createLoanApplication, sendLoanApplicationToBumchum, checkBumchumBlockStatus } = require('../services/loanService');
const { formatApplicationData } = require('../services/exportService');
const UserModel = require('../models/userModel');
const axios = require('axios');
require('dotenv').config();
let localActiveSubmissions = 0;
const MAX_CONCURRENT_SUBMISSIONS = process.env.MAX_CONCURRENT_SUBMISSIONS ? parseInt(process.env.MAX_CONCURRENT_SUBMISSIONS) : 10;
const ENABLE_SUBMISSION_LOAD_SHEDDING = process.env.ENABLE_SUBMISSION_LOAD_SHEDDING === 'true';

async function requestSubmissionSlot() {
    if (!process.send) {
        if (localActiveSubmissions >= MAX_CONCURRENT_SUBMISSIONS) return false;
        localActiveSubmissions++;
        return true;
    }
    return new Promise(resolve => {
        const reqId = crypto.randomUUID();
        const handler = (msg) => {
            if (msg.reqId === reqId) {
                process.removeListener('message', handler);
                resolve(msg.cmd === 'submissionSlotGranted');
            }
        };
        process.on('message', handler);
        process.send({ cmd: 'requestSubmissionSlot', reqId });
    });
}

function releaseSubmissionSlot() {
    if (!process.send) {
        localActiveSubmissions = Math.max(0, localActiveSubmissions - 1);
    } else {
        process.send({ cmd: 'releaseSubmissionSlot' });
    }
}


/**
 * @desc    Apply for a Loan
 * @route   POST /api/loans/apply
 * @access  Private
 */
const applyForLoan = asyncHandler(async (req, res) => {
    const { loanAmount, purposeOfLoan, loanType, monthlyIncome } = req.body;
    const userId = req.user.id;
    let ip = req.body.ipAddress || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    let ipAddress = typeof ip === 'string' ? ip.split(',')[0].trim() : String(ip)

    const result = await createLoanApplication(userId, loanAmount, loanType, req.attribution, ipAddress);

    res.status(201).json({
        message: 'Loan application submitted successfully.',
        applicationId: result.applicationId,
        attribution: result.partnerId ? `Partner ${result.partnerId}` : 'Organic'
    });
});


/**
 * @desc    Get status of loan application for all and for specific LIN IDs
 * @route   GET /api/loans/status
 * @access  Private (API Key)
 */
const getLoanStatus = asyncHandler(async (req, res) => {
    const { linId } = req.query;

    if (linId) {
        // Strict input validation: Allow only alphanumeric, dash, and underscore
        // This explicitly rejects SQL injection payloads like "SELECT * FROM"
        const isValidFormat = /^[a-zA-Z0-9_-]+$/.test(linId);
        if (!isValidFormat) {
            return res.status(400).json({
                success: false,
                message: "Invalid linId format. SQL Injection payloads or special characters are not allowed."
            });
        }
    }

    let filter = {};
    if (linId) {
        filter = {
            user: { customUserId: linId }
        };
    }

    const applications = await prisma.loanApplication.findMany({
        where: filter,
        include: {
            user: true,
        }
    });

    const data = applications.map(app => ({
        linId: app.user?.customUserId || app.id.toString(),
        status: app.status,
        applicationNumber: app.id,
        createdAt: app.createdAt,
        updatedAt: app.updatedAt
    }));

    res.status(200).json({ data });
});

/**
 * @desc    Export detailed loan applications
 * @route   GET /api/loans/export
 * @access  Private (API Key)
 */
const exportLoanApplications = asyncHandler(async (req, res) => {
    const { from, to, filterIncomplete } = req.query;

    if (!from || !to) throw new BadRequestError('Both "from" and "to" query parameters are required in ISO format.');

    const fromDate = new Date(from);
    const toDate = new Date(to);

    if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
        throw new BadRequestError('Invalid date format for "from" or "to" parameters.');
    }

    const applicationIds = await prisma.loanApplication.findMany({
        where: { createdAt: { gte: fromDate, lte: toDate } },
        select: { id: true }
    });

    const CHUNK_SIZE = 1;
    const fetchChunkFn = async (chunkIds) => {
        const chunkApps = await prisma.loanApplication.findMany({
            where: { id: { in: chunkIds } },
            include: {
                user: {
                    include: { address: true, employment: true, business: true, locations: true, documents: true, aadhaarVerification: true, panVerification: true }
                }
            }
        });

        let validChunk = chunkApps;
        if (filterIncomplete !== 'false') {
            validChunk = chunkApps.filter(app => {
                const u = app.user;
                if (!u || !u.name || !u.panVerification?.panNumber || !u.aadhaarVerification?.aadhaarNumber) return false;
                const isComplete = u.panVerification.verified === true && u.aadhaarVerification.verified === true;
                if (!isComplete) return false;
                return (u.documents || []).some(d => d.docType === 'BANK_STATEMENT');
            });
        }

        return Promise.all(validChunk.map(formatApplicationData));
    };

    await streamJsonArray(res, applicationIds.map(a => a.id), CHUNK_SIZE, fetchChunkFn);
});

/**
 * @desc    Download loan application as PDF
 * @route   GET /api/loans/:applicationId/pdf
 * @access  Private (Auth Token)
 */
const downloadApplicationPdf = asyncHandler(async (req, res) => {
    const { applicationId } = req.params;
    const userId = req.user.id;

    const appId = parseInt(applicationId, 10);
    if (isNaN(appId)) {
        throw new BadRequestError('Invalid application ID.');
    }

    // Fetch the loan application with all related data
    const application = await prisma.loanApplication.findFirst({
        where: {
            id: appId,
            userId: userId  // Ensure user can only download their own
        },
        include: {
            user: {
                include: {
                    employment: true,
                    address: true,
                    panVerification: true,
                    aadhaarVerification: true,
                }
            }
        }
    });

    if (!application) {
        throw new BadRequestError('Loan application not found or access denied.');
    }

    logger.info('[PDF] Generating PDF for Application %s, User %s', appId, userId);

    const pdfBuffer = await generateApplicationPdf(application);
    const appNumber = formatApplicationNumber(application.id, application.createdAt);
    const fileName = `LoanApplication_${appNumber.replace(/\//g, '-')}.pdf`;

    res.set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'Content-Length': pdfBuffer.length,
    });

    res.send(pdfBuffer);
});

/**
 * @desc    Update loan application status from LOS system
 * @route   PUT /api/loans/update-status
 * @access  Private (API Key)
 */
const updateLoanStatusFromLos = asyncHandler(async (req, res) => {
    const { employeeId, employeeName, id, status, reason, loanNo, applicationNumber } = req.body;

    if (!id || !status) {
        throw new BadRequestError('Both "id" and "status" are required in the request body.');
    }

    const validStatuses = ['PENDING', 'APPROVED', 'REJECTED', 'CLOSED', 'HOLD', 'IN_PROGRESS', 'COMPLETED', 'DISBUSTED'];
    const uppercaseStatus = status.toUpperCase();
    if (!validStatuses.includes(uppercaseStatus)) {
        throw new BadRequestError(`Invalid status value. Must be one of: ${validStatuses.join(', ')}`);
    }

    if (uppercaseStatus === 'REJECTED' && (!reason || reason.trim() === '')) {
        throw new BadRequestError('Reason is required when status is REJECTED.');
    }

    // Try finding the application either by its `id` (as integer) or `customUserId` of the User
    let loanApplication = null;
    const searchIdInt = parseInt(id, 10);

    // 1. Check if ID matches a LoanApplication.id directly
    if (!isNaN(searchIdInt)) {
        loanApplication = await prisma.loanApplication.findUnique({
            where: { id: searchIdInt }
        });
    }

    // 2. If not found, check if ID matches a User's customUserId (linId) and fetch their latest application
    if (!loanApplication) {
        const userWithApp = await prisma.user.findUnique({
            where: { customUserId: id.toString() },
            include: {
                loanApplications: {
                    orderBy: { createdAt: 'desc' },
                    take: 1
                }
            }
        });

        if (userWithApp && userWithApp.loanApplications.length > 0) {
            loanApplication = userWithApp.loanApplications[0];
        }
    }

    if (!loanApplication) {
        throw new BadRequestError(`Loan Application not found for id: ${id}`);
    }

    // Map LOS payload to Prisma fields
    const updatedApplication = await prisma.loanApplication.update({
        where: { id: loanApplication.id },
        data: {
            // Prisma will enforce validation naturally if we feed it correct types
            status: uppercaseStatus,
            reason: reason || null,
            employeeId: employeeId ? employeeId.toString() : null,
            employeeName: employeeName || null,
            loanAccountNumber: loanNo ? loanNo.toString() : null,
            losApplicationNumber: applicationNumber ? applicationNumber.toString() : null
        },
        include: {
            user: {
                include: {
                    aadhaarVerification: true
                }
            }
        }
    });

    const returnedAadhaar = updatedApplication.user?.aadhaarVerification?.aadhaarNumber || null;

    res.status(200).json({
        success: true,
        message: 'Loan application updated successfully from LOS.',
        data: {
            applicationId: updatedApplication.id,
            status: updatedApplication.status,
            loanAccountNumber: updatedApplication.loanAccountNumber,
            aadhaarNo: returnedAadhaar
        }
    });
});

/**
 * Sends eligibility check lead data to Bumchum without requiring a saved LoanApplication.
 */
const ELIGIBILITY_LEAD_BLOCK_STATUSES = ['REJECTED', 'HOLD', 'IN_PROGRESS', 'PENDING'];
const ELIGIBILITY_LEAD_COOLDOWN_DAYS = 0;

async function findRecentCooldownApplication(userId) {
    if (!userId || ELIGIBILITY_LEAD_COOLDOWN_DAYS <= 0) return null;
    const cutoffDate = new Date(Date.now() - ELIGIBILITY_LEAD_COOLDOWN_DAYS * 24 * 60 * 60 * 1000);
    return prisma.loanApplication.findFirst({
        where: {
            userId: Number(userId),
            invalidApplication: false,
            status: { in: ELIGIBILITY_LEAD_BLOCK_STATUSES },
            createdAt: { gt: cutoffDate },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, createdAt: true },
    });
}

async function sendEligibilityLeadToBumchum(userId, payload = {}, ipAddress = '') {
    if (!userId) return;

    try {
        const numericUserId = Number(userId);
        const recentApp = await findRecentCooldownApplication(numericUserId);

        if (recentApp) {
            logger.info(
                `[ELIGIBILITY] Skipping Bumchum lead creation for userId=${userId}: recent application appId=${recentApp.id} (${recentApp.status}) createdAt=${recentApp.createdAt.toISOString()} is within ${ELIGIBILITY_LEAD_COOLDOWN_DAYS}-day window`
            );
            return;
        }

        const [user, aadhaarVerification, ipQualityDetail, addressDetail] = await Promise.all([
            prisma.user.findUnique({
                where: { id: numericUserId },
                include: { panVerification: true }
            }),
            prisma.aadhaarVerification.findUnique({
                where: { userId: numericUserId },
                select: { aadhaarNumber: true }
            }),
            prisma.ipQualityDetail.findUnique({
                where: { userId: numericUserId },
                select: { ipAddress: true }
            }),
            prisma.addressDetail.findUnique({
                where: { userId: numericUserId }
            })
        ]);

        const resolvedCity = payload.city || addressDetail?.city || null;

        let isBlocked = false;
        try {
            isBlocked = await checkBumchumBlockStatus({
                aadhaarNumber: aadhaarVerification?.aadhaarNumber,
                contactNumber: user?.phone,
                email: user?.email,
                panNumber: user?.panVerification?.panNumber,
                ipAddress: ipAddress || payload?.ipAddress || ipQualityDetail?.ipAddress || ''
            });
        } catch (error) {
            logger.error(`[BUMCHUM] Error checking block status in sendEligibilityLeadToBumchum for userId=${userId}: ${error?.message || error}`);
        }

        logger.info(`[ELIGIBILITY] Sending loan application to Bumchum for User ID: ${userId}`);
        const saveLeadUrl = `${process.env.BUMCHUM_SAVE_LEAD_BASE_URL}/create-external-leads`;

        await axios.post(saveLeadUrl, {
            user: {
                id: userId,
                ...(user || {})
            },
            application: {
                ...payload,
                ...(resolvedCity ? { city: resolvedCity } : {}),
                id: null
            },
            addressDetail: {
                ...(addressDetail || {}),
                ...(resolvedCity ? { city: resolvedCity } : {})
            },
            country_code: '+91',
            id: null,
            user_id: userId,
            source: 'WEBSITE',
            priority: 'HIGH',
            form_name: 'LOAN_IN_NEED',
            incoming_request: 'LOAN_IN_NEED',
            category_name: 'Loan Application',
            employment_type_uuid: payload.occupation === 'SALARIED'
                ? 'e54e543d-a20e-47b5-8bf1-a087e910d92b'
                : '3d9d2e30-2754-49f8-be31-3a14c1d720b7',
            action_item_category_uuid: 'f22bd31f-b9cb-4c8e-a07b-50f9b7083812',
            isBlacklisted: isBlocked ? '1' : '0',
            ...payload,
            ...(resolvedCity ? { city: resolvedCity } : {}),
            stage: "2"
        }, {
            headers: {
                'auth-Key': process.env.BUMCHUM_AUTH_KEY,
                'Content-Type': 'application/json'
            },
            timeout: 15000
        });
    } catch (error) {
        logger.error(`[BUMCHUM] Error sending eligibility lead for userId=${userId} to Bumchum: ${error?.message || error}`);
    }
}

const checkEligibility = asyncHandler(async (req, res) => {
    const {
        loanAmount,
        monthlySalaryRange,
        salaryReceivedIn,
        cibilScore,
        purposeOfLoan,
        occupation,
        city,
        income,
        expense,
        tenure
    } = req.body;

    const recentApp = await findRecentCooldownApplication(req.user?.id);
    if (recentApp) {
        const eligibleAt = new Date(
            recentApp.createdAt.getTime() + ELIGIBILITY_LEAD_COOLDOWN_DAYS * 24 * 60 * 60 * 1000
        );
        const remainingDays = Math.max(
            1,
            Math.ceil((eligibleAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000))
        );
        const eligibleDateStr = eligibleAt.toISOString().split('T')[0];
        logger.info(
            `[ELIGIBILITY] User ${req.user?.id} marked not eligible due to recent appId=${recentApp.id} (${recentApp.status}) within ${ELIGIBILITY_LEAD_COOLDOWN_DAYS}-day window`
        );
        return res.status(200).json({
            eligible: false,
            reason: `Your previous application (${recentApp.status}) is within the ${ELIGIBILITY_LEAD_COOLDOWN_DAYS}-day policy window. You can reapply on or after ${eligibleDateStr} (${remainingDays} day(s) remaining).`,
            applicationStatus: recentApp.status,
            eligibleAfter: eligibleDateStr,
            remainingDays,
        });
    }

    let responsePayload = null;

    // Signup-style Eligibility Check
    // Now we use the new payload format coming from the frontend Step 2
    if (monthlySalaryRange || salaryReceivedIn || occupation) {
        logger.info(`[ELIGIBILITY] Checking for User - Amount: ${loanAmount}, Salary: ${monthlySalaryRange}, ReceivedIn: ${salaryReceivedIn}, Occ: ${occupation}, City: ${city}`);

        if (
            salaryReceivedIn !== "Bank Transfer" ||
            monthlySalaryRange === "Less than Rs.25,000/-"
        ) {
            responsePayload = {
                eligible: false,
                reason: "Does not meet basic criteria."
            };
        } else {
            responsePayload = {
                eligible: true,
                message: "Eligible for next steps."
            };
        }
    } else if (income !== undefined && expense !== undefined && tenure !== undefined) {
        // Calculator-style Eligibility Check
        const expenseAmount = (income * expense) / 100;
        const netIncome = income - expenseAmount;
        const maxEmi = netIncome * 0.4; // 40% EMI rule
        const totalMonths = tenure * 12;
        const eligibleLoanAmount = maxEmi * totalMonths;

        responsePayload = {
            eligible: true,
            eligibleAmount: eligibleLoanAmount > 0 ? eligibleLoanAmount : 0,
            emi: maxEmi > 0 ? maxEmi : 0
        };
    }

    if (!responsePayload) {
        return res.status(400).json({ error: "Invalid eligibility parameters provided." });
    }

    const rawIp = req.body.ipAddress || req.headers['x-forwarded-for'] || req.connection?.remoteAddress || req.ip || '';
    const ipAddress = typeof rawIp === 'string' ? rawIp.split(',')[0].trim() : String(rawIp);

    sendEligibilityLeadToBumchum(req.user?.id, req.body, ipAddress);

    return res.status(200).json(responsePayload);
});

module.exports = {
    applyForLoan,
    getLoanStatus,
    exportLoanApplications,
    downloadApplicationPdf,
    updateLoanStatusFromLos,
    checkEligibility
};
