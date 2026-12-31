const asyncHandler = require('express-async-handler');
const prisma = require('../utils/prismaClient');
const logger = require('../utils/logger');
const { NotFoundError, BadRequestError } = require('../GlobalExceptionHandler/exception');
const { buildFinnauxJobPayload, getBase64Documents } = require('../services/finnauxIntegrationService');
const {
    VALID_FINNAUX_LOAN_STATUSES,
    ACTIVE_LOAN_SYNC_STATUSES,
    syncSingleFinnauxLoan,
    syncAllFinnauxLoans,
    syncActiveAndPartiallyPaidLoansForUser
} = require('../services/finnauxLoanSyncService');
const { default: axios } = require('axios');
const { sendLoanApplicationToBumchum, updateLoanApplicationToBumchum, updatedLoanApplicationToBumchum } = require('../services/loanService');
const moment = require("moment-timezone");
const UserModel = require('../models/userModel');

/**
 * @desc    Rebuild and persist a job's rawRequest from current source data
 *          (documents as base64 + fileName). Does not send to Finnaux or
 *          touch job.status/retryCount — use the cron worker for that.
 * @route   POST /api/finnaux/applications/:applicationId/trigger
 * @access  Private (API Key / Admin)
 */
const triggerFinnauxIntegration = asyncHandler(async (req, res) => {
    const { applicationId } = req.params;

    let job = await prisma.finnauxIntegrationJob.findUnique({
        where: { applicationId: parseInt(applicationId) },
        select: {
            id: true,
            userId: true,
            applicationId: true,
            ipAddress: true,
            aadharDocumentId: true,
            panDocumentId: true,
            salarySlipDocumentId: true,
            bankStatementDocumentId: true,
        }
    });

    let app;
    if (!job) {
        app = await prisma.loanApplication.findFirst({ where: { id: parseInt(applicationId), blacklist: false } });
        if (!app) {
            throw new NotFoundError(`LoanApplication ID ${applicationId} not found`);
        }
    }

    const userId = job ? job.userId : app.userId;

    let updated_documents = {}

    if (!job || (!job.aadharDocumentId && !job.panDocumentId && !job.salarySlipDocumentId && !job.bankStatementDocumentId)) {
        const userDocuments = await prisma.userDocument.findMany({
            where: { userId },
            select: {
                id: true,
                docType: true,
            },
            orderBy: { uploadedAt: 'desc' }
        });

        userDocuments.forEach(doc => {
            if (doc.docType === 'AADHAAR' && !updated_documents.aadharDocumentId) {
                updated_documents.aadharDocumentId = doc.id
            }
            if (doc.docType === 'PAN' && !updated_documents.panDocumentId) {
                updated_documents.panDocumentId = doc.id
            }
            if (doc.docType === 'PAY_SLIP' && !updated_documents.salarySlipDocumentId) {
                updated_documents.salarySlipDocumentId = doc.id
            }
            if (doc.docType === 'BANK_STATEMENT' && !updated_documents.bankStatementDocumentId) {
                updated_documents.bankStatementDocumentId = doc.id
            }
        })
    }

    if (!job) {
        job = await prisma.finnauxIntegrationJob.create({
            data: {
                ...updated_documents,
                userId: app.userId,
                applicationId: app.id,
                ipAddress: app.ipAddress,
                status: 'PENDING'
            }
        });
    }

    const payload = await buildFinnauxJobPayload(job.userId, job.applicationId, job.ipAddress);

    const updatedJob = await prisma.finnauxIntegrationJob.update({
        where: { id: job.id },
        data: { ...updated_documents, rawRequest: JSON.parse(JSON.stringify(payload)) }
    });

    res.status(200).json({
        success: true,
        message: 'Finnaux rawRequest refreshed successfully (documents rebuilt as base64 + fileName).',
        job: updatedJob
    });
});

/**
 * @desc    Get Finnaux integration jobs with raw payload data, filtered by createdAt date range
 * @route   GET /api/finnaux/payloads?from=<ISO date>&to=<ISO date>&page=&pageLimit=
 * @access  Private (API Key)
 */


const formatToIST = (date) => {
    if (!date) return null;

    const d = moment(date);

    if (!d.isValid()) return null;

    return d.tz("Asia/Kolkata").format("YYYY-MM-DDTHH:mm:ss.SSSZ");
};

const toFinnauxColumnNames = (user) => {
    const application = user.loanApplications[0] || {};
    const location = user.locations?.[0] || {};
    const utm = user.utm || {};
    const ipQualityDetail = user.ipQualityDetail || {}
    return {
        id: application.id || null,
        dob: user.dob,
        area: user.address?.city || null,
        city: user.address?.city || null,
        name: user.name,
        panNo: user.panVerification?.panNumber || null,
        aadhaarNo: user.aadhaarVerification?.aadhaarNumber || null,
        state: user.address?.state || null,
        extras: {},
        gender: user.gender,
        loanId: application.id || null,
        loanNo: application.loanAccountNumber || null,
        reason: application.reason || null,
        reloan: application.reloan ?? null,
        status: application.status || null,
        pinCode: user.address?.postalCode || null,
        address1: user.address?.permanentAddress || null,
        address2: '',
        bankName: null,
        district: user.address?.district || null,
        ifscCode: null,
        landmark: user.address?.landmark || null,
        mobileNo: user.phone,
        utmTerms: utm.utmTerm || null,
        utmMedium: utm.utmMedium || null,
        utmSource: utm.utmSource || null,
        employeeId: application.employeeId || null,
        fatherName: null,
        incomeType: application.employmentDetail?.employmentType || user.employment?.employmentType || null,
        loanAmount: application.loanAmount || null,
        loanPeriod: null,
        riskFactor: null,
        createdAt: application.createdAt ? formatToIST(application.createdAt) : null,
        updatedAt: application.updatedAt ? formatToIST(application.updatedAt) : null,
        geolocation: {
            latitude: ipQualityDetail.latitude ?? null,
            longitude: ipQualityDetail.longitude ?? null,
        },
        countryCode: ipQualityDetail.countryCode ?? null,
        ipAddress: ipQualityDetail.ipAddress ?? null,
        IPAddress: ipQualityDetail.ipAddress ?? null,
        fraudScore: ipQualityDetail.fraudScore ?? null,
        vpn: ipQualityDetail.vpn ?? null,
        IPStatus: (String(ipQualityDetail.recentAbuse) === 'true' || Number(ipQualityDetail.fraudScore)) > 0 ? 'F' : 'P',
        loanPurpose: application.loanType || null,
        officeEmail: null,
        utmCampaign: utm.utmCampaign || null,
        utmContent: utm.utmContent || null,
        aadhaarBack: null,
        employeeName: application.employeeName || null,
        workingYears: null,
        bankAccountNo: null,
        monthlyIncome: application.employmentDetail?.monthlyIncome || user.employment?.monthlyIncome || null,
        personalEmail: user.email,
        termsAccepted: true,
        profilePicture: null,
        addressDocument: null,
        organizationName: user.employment?.employerName || ipQualityDetail.organization || null,
        preferredEmiDate: null,
        applicationNumber: null,
        loanAccountNumber: application.loanAccountNumber || null,
        isMobileOtpVerified: user.phoneVerified,
        isOfficeEmailVerified: false,
        employmentProofDocument: null,
        isPersonalEmailOtpVerified: false,
        ...(user.finnauxIntegrationJobs?.[0]?.rawResponse || {})
    };
};

const toFinnauxDateRangePayload = (user) => {
    const application = user.loanApplications[0] || {};
    const location = user.locations?.[0] || {};
    const utm = user.utm || {};
    const ipQualityDetail = user.ipQualityDetail || {}

    return {
        name: user.name,
        id: application.id || null,
        mobileNo: user.phone,
        loanPurpose: application.loanType || null,
        loanId: application.id || null,
        loanNo: application.loanAccountNumber || null,
        reason: application.reason || null,
        reloan: application.reloan ?? null,
        loanAmount: application.loanAmount || null,
        createdAt: application.createdAt ? formatToIST(application.createdAt) : null,
        updatedAt: application.updatedAt ? formatToIST(application.updatedAt) : null,
        utmMedium: utm.utmMedium || null,
        gender: user.gender,
        status: application.status || null,
        bankName: null,
        ifscCode: null,
        geolocation: {
            latitude: ipQualityDetail.latitude || null,
            longitude: ipQualityDetail.longitude || null,
        },
        countryCode: ipQualityDetail.countryCode || null,
        ipAddress: ipQualityDetail.ipAddress || null,
        IPAddress: ipQualityDetail.ipAddress || null,
        fraudScore: ipQualityDetail.fraudScore || null,
        vpn: ipQualityDetail.vpn || null,
        IPStatus: (String(ipQualityDetail.recentAbuse) === 'true' || Number(ipQualityDetail.fraudScore)) > 0 ? 'F' : 'P',
        employeeName: application.employeeName || null,
        ...(user.finnauxIntegrationJobs?.[0]?.rawResponse || {})
    };
};

// const getFinnauxRawPayloads = asyncHandler(async (req, res) => {
//     const id = req.params.id;

//     const { from, to } = req.query;

//     const hasId = !!id;
//     const hasDateRange = !!from && !!to;

//     if (!hasId && !hasDateRange) {
//         throw new BadRequestError(
//             'Either provide "id" or both "from" and "to" query parameters.'
//         );
//     }

//     let fromDate, toDate;
//     if (from || to) {
//         if ((from && !to) || (!from && to)) {
//             throw new BadRequestError(
//                 'Both "from" and "to" must be provided together.'
//             );
//         }
//         fromDate = new Date(`${from}T00:00:00+05:30`);
//         toDate = new Date(`${to}T00:00:00+05:30`);
//         toDate.setTime(toDate.getTime() + 24 * 60 * 60 * 1000);

//         if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
//             throw new BadRequestError('Invalid date format for "from" or "to" parameters.');
//         }
//     }

//     const applicationFilter = id
//         ? { id: parseInt(id) }
//         : { createdAt: { gte: fromDate, lt: toDate } };
//     const finnauxJobFilter = id
//         ? { applicationId: parseInt(id) }
//         : { createdAt: { gte: fromDate, lt: toDate } };

//     const where = {
//         loanApplications: {
//             some: applicationFilter,
//         },
//     };

//     const userRelations = id
//         ? {
//             aadhaarVerification: true,
//             panVerification: true,
//             employment: true,
//             address: true,
//             documents: {
//                 orderBy: { uploadedAt: 'desc' },
//             },
//             loanApplications: {
//                 where: applicationFilter,
//                 orderBy: { createdAt: 'desc' },
//                 include: {
//                     employmentDetail: true,
//                 },
//             },
//             loans: {
//                 orderBy: { createdAt: 'desc' },
//             },
//             finnauxIntegrationJobs: {
//                 where: finnauxJobFilter,
//                 orderBy: { createdAt: 'desc' },
//                 select: { rawResponse: true, applicationId: true, userId: true },
//             },
//             ipQualityDetail: true,
//             utm: true,
//             status: true,
//         }
//         : {
//             // address: true,
//             loanApplications: {
//                 where: applicationFilter,
//                 orderBy: { createdAt: 'desc' },
//                 include: {
//                     employmentDetail: true,
//                 },
//             },
//             finnauxIntegrationJobs: {
//                 where: finnauxJobFilter,
//                 orderBy: { createdAt: 'desc' },
//                 select: { rawResponse: true },
//             },
//             ipQualityDetail: true,
//             utm: {
//                 select: {
//                     utmMedium: true,
//                 }
//             },
//         };

//     const users = await
//         prisma.user.findMany({
//             where,
//             include: userRelations,
//             orderBy: { updatedAt: 'desc' },
//         })

//     const documents = id ? await getBase64Documents(id) : {};
//     const data = id
//         ? users.map((user) => ({
//             ...toFinnauxColumnNames(user),
//             ...documents,
//         }))
//         : users.map(toFinnauxDateRangePayload);

//     res.status(200).json({
//         success: true,
//         count: data.length,
//         totalCount: users.length,
//         data,
//     });
// });

const getFinnauxRawPayloads = asyncHandler(async (req, res) => {
    const id = req.params.id;
    const { from, to } = req.query;
    // console.log("FETCHING FINNUAX DATA FOR : ", req.query, req.params)

    const hasId = !!id;
    const hasDateRange = !!from && !!to;

    if (!hasId && !hasDateRange) {
        throw new BadRequestError(
            'Either provide "id" or both "from" and "to" query parameters.'
        );
    }

    if ((from && !to) || (!from && to)) {
        throw new BadRequestError(
            'Both "from" and "to" must be provided together.'
        );
    }

    let fromDate;
    let toDate;

    if (hasDateRange) {
        fromDate = new Date(`${from}T00:00:00+05:30`);
        toDate = new Date(`${to}T00:00:00+05:30`);

        if (
            Number.isNaN(fromDate.getTime()) ||
            Number.isNaN(toDate.getTime())
        ) {
            throw new BadRequestError(
                'Invalid date format for "from" or "to" parameters.'
            );
        }

        // Exclusive upper bound
        toDate.setDate(toDate.getDate() + 1);
    }

    const applicationFilter = hasId
        ? {
            id: Number(id),
            blacklist: false,
            invalidApplication: false,
        }
        : {
            createdAt: {
                gte: fromDate,
                lt: toDate,
            },
            blacklist: false,
            invalidApplication: false,
        };

    const finnauxJobFilter = hasId
        ? {
            applicationId: Number(id),
        }
        : {
            createdAt: {
                gte: fromDate,
                lt: toDate,
            },
        };

    /*
     * ---------------------------------------------------------
     * ID REQUEST
     * ---------------------------------------------------------
     */
    const kycVerificationFilter = {
        aadhaarVerification: {
            is: {
                AND: [
                    { aadhaarNumber: { not: '' } },
                    { aadhaarNumber: { not: { startsWith: 'TEMP_' } } },
                ],
            },
        },
        panVerification: {
            is: {
                panNumber: { not: '' },
            },
        },
        AND: [
            { documents: { some: { docType: 'AADHAAR' } } },
            { documents: { some: { docType: 'PAN' } } },
            { documents: { some: { docType: 'PAY_SLIP' } } },
            { documents: { some: { docType: 'BANK_STATEMENT' } } },
        ],
    };

    if (hasId) {
        const user = await prisma.user.findFirst({
            where: {
                ...kycVerificationFilter,
                loanApplications: {
                    some: applicationFilter,
                },
            },

            include: {
                aadhaarVerification: true,
                panVerification: true,
                employment: true,
                address: true,

                documents: {
                    orderBy: {
                        uploadedAt: 'desc',
                    },
                },

                loanApplications: {
                    where: applicationFilter,
                    orderBy: {
                        createdAt: 'desc',
                    },
                    include: {
                        employmentDetail: true,
                    },
                },
                finnauxIntegrationJobs: {
                    where: finnauxJobFilter,
                    select: {
                        rawResponse: true,
                        applicationId: true,
                        userId: true,
                    },
                },

                ipQualityDetail: true,
                utm: true,
                status: true,
            },
        });

        if (!user) {
            return res.status(200).json({
                success: true,
                count: 0,
                totalCount: 0,
                data: [],
            });
        }

        /*
         * KEEP DOCUMENT SECTION SAME
         */
        const documents = await getBase64Documents(id);

        const data = [
            {
                ...toFinnauxColumnNames(user),
                ...documents,
            },
        ];

        return res.status(200).json({
            success: true,
            count: data.length,
            totalCount: data.length,
            data,
        });
    }

    /*
     * ---------------------------------------------------------
     * DATE RANGE REQUEST
     * ---------------------------------------------------------
     */

    const users = await prisma.user.findMany({
        where: {
            ...kycVerificationFilter,
            loanApplications: {
                some: applicationFilter,
            },
        },

        select: {
            name: true,
            phone: true,
            gender: true,

            loanApplications: {
                where: applicationFilter,
                orderBy: {
                    createdAt: 'desc',
                },
                take: 1,
                select: {
                    id: true,
                    loanType: true,
                    loanAccountNumber: true,
                    reason: true,
                    reloan: true,
                    loanAmount: true,
                    createdAt: true,
                    updatedAt: true,
                    status: true,
                    employeeName: true,
                    employmentDetail: {
                        select: {
                            employmentType: true,
                            monthlyIncome: true,
                        },
                    },
                },
            },

            finnauxIntegrationJobs: {
                where: finnauxJobFilter,
                orderBy: {
                    createdAt: 'desc',
                },
                take: 1,
                select: {
                    rawResponse: true,
                },
            },

            ipQualityDetail: {
                select: {
                    latitude: true,
                    longitude: true,
                    countryCode: true,
                    ipAddress: true,
                    fraudScore: true,
                    vpn: true,
                    recentAbuse: true,
                },
            },

            utm: {
                select: {
                    utmMedium: true,
                },
            },
        },
    });

    users.sort((a, b) => {
        const timeA = a.loanApplications?.[0]?.createdAt ? new Date(a.loanApplications[0].createdAt).getTime() : 0;
        const timeB = b.loanApplications?.[0]?.createdAt ? new Date(b.loanApplications[0].createdAt).getTime() : 0;
        return timeB - timeA;
    });

    const data = users.map(toFinnauxDateRangePayload);

    return res.status(200).json({
        success: true,
        count: data.length,
        totalCount: users.length,
        data,
    });
});

const resolveCrmDocumentUrl = (rawUrl) => {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    const cleanPath = trimmed.replace(/^\/+/, '');
    if (process.env.DO_SPACES_BUCKET && process.env.DO_SPACES_ENDPOINT) {
        try {
            const endpointHost = new URL(process.env.DO_SPACES_ENDPOINT).host;
            return `https://${process.env.DO_SPACES_BUCKET}.${endpointHost}/${cleanPath}`;
        } catch (_) { }
    }
    return trimmed;
};

const getFinnauxUserDocuments = asyncHandler(async (req, res) => {
    const { id } = req.query;
    if (!id) {
        throw new BadRequestError('Query param "id" is required.');
    }
    const app = await prisma.loanApplication.findFirst({
        where: { id: parseInt(id), blacklist: false },
        select: { id: true }
    });
    if (!app) {
        throw new NotFoundError(`LoanApplication ID ${id} not found`);
    }

    let documentsInfo = await prisma.finnauxIntegrationJob.findUnique({
        where: { applicationId: parseInt(id) }, select: {
            aadharDocumentId: true,
            panDocumentId: true,
            salarySlipDocumentId: true,
            bankStatementDocumentId: true,
        }
    });
    console.log(documentsInfo);

    if (!documentsInfo) {
        throw new NotFoundError(`Finnaux integration job not found for applicationId: ${id}`);
    }

    let userDocuments = await prisma.userDocument.findMany({
        where: {
            id: {
                in: [
                    documentsInfo.aadharDocumentId,
                    documentsInfo.panDocumentId,
                    documentsInfo.salarySlipDocumentId,
                    documentsInfo.bankStatementDocumentId
                ].filter(Boolean)
            }
        },
        select: {
            docType: true,
            fileName: true,
            fileUrl: true,
        },
        orderBy: { uploadedAt: 'desc' }
    });

    console.log(userDocuments);

    let documentBase64 = await Promise.all(userDocuments.map(async (doc) => {
        let base64Data = null;
        let doctype = doc.docType === 'AADHAAR' ? 'aadhaarFront' : doc.docType === 'PAN' ? 'panCard' : doc.docType === 'PAY_SLIP' ? 'salarySlips' : doc.docType === 'BANK_STATEMENT' ? 'bankStatements' : doc.docType;
        try {
            if (doc.fileUrl) {
                const response = await axios.get(doc.fileUrl, { responseType: 'arraybuffer' });
                base64Data = Buffer.from(response.data, 'binary').toString('base64');
                if (!base64Data) return null;
                if (doctype === 'bankStatements')
                    return { bankStatement: [base64Data, doc.fileName || null] };
                return { [doctype]: [base64Data, doc.fileName || null] };
            }
            return null;
        } catch (err) {
            logger.error(`[FINNAUX] Failed to encode document ${doc.id} (${doc.docType}): ${err.message}`);
            return null;
        }
    }));

    res.status(200).json({
        success: true,
        count: userDocuments.length,
        data: documentBase64
    });
});
/**
 * @desc    Update loan application status from Finnaux system.
 *          Finnaux is given `loanApplicationId` in the rawRequest payload
 *          (config/finnauxMapping.js) and calls back here with that same
 *          id to report the loan's decision status.
 * @route   POST /api/finnaux/applications/update-status
 * @access  Private (API Key)
 */
const updateLoanStatusFromFinnaux = asyncHandler(async (req, res) => {
    const { id } = req.params;
    /**{
    "employeeName": "Test",
    "id": "24",
    "status": "PENDING",
    "employeeId": "",
    "applicationNumber": "ABC",
    "reason": "test",
    "loanNo": "LoanAcNo"
	
  } */
    let {
        employeeName,
        status,
        applicationNo,
        applicationNumber,
        reason
    } = req.body
    req.body.id = id
    let finnauxApplicationNumber = applicationNumber || applicationNo
    req.body.finnauxApplicationNumber = applicationNumber || applicationNo

    if (!id || !status) {
        throw new BadRequestError('Both "id" and "status" are required in the request body.');
    }

    const validStatuses = [
        'PENDING', 'APPROVED', 'REJECTED', 'CLOSED', 'HOLD', 'IN_PROGRESS',
        'COMPLETED', 'DISBUSTED', 'LIVE', 'OVERDUE', 'PARTIALLY_PAID', 'SETTLED', 'WRITTEN_OFF'
    ];
    const uppercaseStatus = status.toUpperCase();
    if (!validStatuses.includes(uppercaseStatus)) {
        throw new BadRequestError(`Invalid status value. Must be one of: ${validStatuses.join(', ')}`);
    }

    if (uppercaseStatus === 'REJECTED' && (!reason || reason.trim() === '')) {
        throw new BadRequestError('Reason is required when status is REJECTED.');
    }

    const applicationId = parseInt(id, 10);
    if (isNaN(applicationId)) {
        throw new BadRequestError(`Invalid "loanApplicationId": ${id}`);
    }

    const loanApplication = await prisma.loanApplication.findUnique({ where: { id: applicationId } });
    if (!loanApplication) {
        throw new NotFoundError(`Loan Application not found for loanApplicationId: ${id}`);
    }

    const updatedApplication = await prisma.loanApplication.update({
        where: { id: loanApplication.id },
        data: {
            status: uppercaseStatus,
            reason: reason || loanApplication.reason,
            employeeName: employeeName || loanApplication.employeeName,
            finnauxApplicationNumber: finnauxApplicationNumber || loanApplication.finnauxApplicationNumber,
            updatedAt: new Date()
        }
    });

    let finnauxLoanApplication = await prisma.finnauxIntegrationJob.findUnique({
        where: { applicationId: updatedApplication.id },
        select: { rawRequest: true, applicationId: true, userId: true }
    });

    if (finnauxLoanApplication) {
        const updatedRawResponse = await prisma.finnauxIntegrationJob.update({
            where: { applicationId: updatedApplication.id },
            data: {
                rawRequest: { ...finnauxLoanApplication.rawRequest, ...req.body },
                rawResponse: { ...req.body },
                finnauxApplicationId: req.body.applicationNumber
            }
        });
    }
    logger.info(`[FINNAUX] Updated LoanApplication ${updatedApplication.id} to status ${updatedApplication.status}`);

    res.status(200).json({
        success: true,
        message: 'Loan application updated successfully from Finnaux.',
        data: [{
            id: updatedApplication.id,
            status: updatedApplication.status,
            applicationNumber: updatedApplication.finnauxApplicationNumber,
            applicationNo: updatedApplication.finnauxApplicationNumber,
            ...req.body
        }]
    });

    (async () => {
        try {
            if (!loanApplication.bumchumSyncedAt) {
                try {
                    await sendLoanApplicationToBumchum(updatedApplication.userId, updatedApplication.id);
                    await prisma.loanApplication.update({
                        where: { id: updatedApplication.id },
                        data: { bumchumSyncedAt: new Date() },
                    });
                } catch (syncErr) {
                    logger.warn(`[FINNAUX -> BUMCHUM] Pre-sync create-external-leads failed for appId=${updatedApplication.id}: ${syncErr?.message || syncErr}`);
                }
            }
            await updatedLoanApplicationToBumchum(updatedApplication.userId, updatedApplication.id, 3, {
                user_id: updatedApplication.userId,
                updated_by_source: 'FINNAUX',
                id: updatedApplication.id,
                actual_status: updatedApplication.status === 'PENDING' ? 'FRESH' : updatedApplication.status,
                reason: updatedApplication?.reason,
            });
        } catch (e) {
            logger.error(
                `[FINNAUX -> BUMCHUM] Failed to update CRM for appId=${updatedApplication.id}, userId=${updatedApplication.userId}, status=${updatedApplication.status}: ${e?.message || e}`
            );
        }
    })();
});

/**
 * @desc    Real-time outbound webhook receiver from Finnaux for the 19-field
 *          loan update payload (Loan Closer, Write-Off / Settlement, or live updates).
 * @route   POST /api/finnaux/webhook/loan-update
 * @access  Private (x-api-key / Authorization: Key)
 */
const handleFinnauxLoanWebhook = asyncHandler(async (req, res) => {
    const body = req.body;
    let records = [];

    if (Array.isArray(body)) {
        records = body;
    } else if (body && Array.isArray(body.data)) {
        records = body.data;
    } else if (body && body.data && typeof body.data === 'object') {
        records = [body.data];
    } else if (body && typeof body === 'object' && Object.keys(body).length > 0) {
        records = [body];
    }

    if (records.length === 0) {
        throw new BadRequestError('Request body must contain a Finnaux loan detail object or data array.');
    }

    const validStatusLower = new Set(VALID_FINNAUX_LOAN_STATUSES.map((s) => s.toLowerCase()));
    for (const rec of records) {
        const loanId = rec.loanId ?? rec.LoanId;
        const loanStatus = rec.loanStatus ?? rec.LoanStatus;
        if (!loanId) {
            throw new BadRequestError('Each Finnaux loan record must include "loanId".');
        }
        if (!loanStatus || !validStatusLower.has(String(loanStatus).trim().toLowerCase())) {
            throw new BadRequestError(
                `Invalid "loanStatus": "${loanStatus}". Must be one of: ${VALID_FINNAUX_LOAN_STATUSES.join(', ')}`
            );
        }
    }

    const results = [];
    for (const rec of records) {
        const result = await syncSingleFinnauxLoan(rec, { pushToCrm: true, onlyIfChanged: false, syncSource: 'WEBHOOK' });
        results.push(result);
    }

    res.status(200).json({
        success: true,
        message: `Processed ${results.length} Finnaux loan webhook update(s) successfully.`,
        data: results
    });
});

/**
 * @desc    Trigger manual sync from Finnaux Get_CompleteDetail_ForNaveen API.
 * @route   POST /api/finnaux/loans/sync
 * @access  Private (x-api-key / Authorization: Key)
 */
const syncFinnauxLoans = asyncHandler(async (req, res) => {
    const {
        actionItemUuid,
        loanType,
        loanTypes,
        loanId = 0,
        crmLoanId = null,
        applicationId = null,
        toDate = '',
        pushToCrm = true,
        onlyIfChanged = false
    } = req.body || {};

    let typesToSync = ['Active', 'Closed'];
    if (Array.isArray(loanTypes) && loanTypes.length > 0) {
        typesToSync = loanTypes;
    } else if (loanType) {
        if (loanType !== 'Active' && loanType !== 'Closed') {
            throw new BadRequestError('LoanType must be Active or Closed');
        }
        typesToSync = [loanType];
    }

    const summary = await syncAllFinnauxLoans({
        actionItemUuid,
        loanTypes: typesToSync,
        loanId: Number(loanId) || 0,
        crmLoanId: crmLoanId ?? applicationId ?? null,
        toDate: toDate || '',
        pushToCrm: Boolean(pushToCrm),
        onlyIfChanged: Boolean(onlyIfChanged)
    });

    res.status(200).json({
        success: true,
        message: 'Finnaux loan sync completed.',
        summary
    });
});

/**
 * @desc    Sync a specific customer application from Finnaux -> LoanInNeedServer -> Bumchum
 * @route   POST /api/loans/:applicationId/sync
 * @access  Private (Customer JWT)
 */
const syncCustomerApplicationFromFinnaux = asyncHandler(async (req, res) => {
    const applicationId = parseInt(req.params?.applicationId, 10);
    if (!applicationId || isNaN(applicationId)) {
        throw new BadRequestError(`Invalid applicationId: ${req.params?.applicationId}`);
    }

    const userId = req.user?.id;
    const application = await prisma.loanApplication.findFirst({
        where: { id: applicationId, userId },
        select: { id: true, status: true },
    });

    if (!application) {
        throw new NotFoundError(`Loan application ${applicationId} not found for this user.`);
    }

    const summary = await syncAllFinnauxLoans({
        crmLoanId: String(application.id),
        loanTypes: ['Active', 'Closed'],
        pushToCrm: true,
        onlyIfChanged: false,
    });

    const updatedApplication = await prisma.loanApplication.findUnique({
        where: { id: application.id },
        include: { finnauxLoanDetail: true },
    });

    return res.status(200).json({
        success: true,
        message: 'Application synced successfully.',
        summary,
        data: updatedApplication,
    });
});

/**
 * @desc    Sync Active / Partially Paid loans from Finnaux -> LoanInNeedServer -> Bumchum CRM
 * @route   POST /api/loans/sync-active  |  POST /api/finnaux/loans/sync-active
 * @access  Private (Normal Bearer JWT via protect)
 */
const syncActiveAndPartiallyPaidLoansFromFinnaux = asyncHandler(async (req, res) => {
    const requestedAppId = req.body?.applicationId;
    if (!requestedAppId) throw new BadRequestError(`Please sync a valid application`);
    const onlyIfChanged = Boolean(req.body?.onlyIfChanged);
    const isCustomer = req.user?.role === 'CUSTOMER';

    if (requestedAppId) {
        const appId = parseInt(requestedAppId, 10);
        if (!appId || isNaN(appId)) {
            throw new BadRequestError(`Invalid applicationId: ${requestedAppId}`);
        }
        const app = await prisma.loanApplication.findFirst({
            where: {
                id: appId,
                ...(isCustomer ? { userId: req.user.id } : {}),
            },
            select: { id: true, status: true },
        });
        if (!app) {
            throw new NotFoundError(`Loan application ${appId} not found.`);
        }

        const summary = await syncAllFinnauxLoans({
            crmLoanId: String(app.id),
            loanTypes: ['Active', 'Closed'],
            pushToCrm: true,
            onlyIfChanged: false,
        });

        const updatedApplication = await prisma.loanApplication.findUnique({
            where: { id: app.id },
            include: { finnauxLoanDetail: true },
        });

        return res.status(200).json({
            success: true,
            message: 'Synced Successfully',
            summary,
            data: updatedApplication,
        });
    }

    if (isCustomer) {
        const { count, results } = await syncActiveAndPartiallyPaidLoansForUser(req.user.id, { onlyIfChanged });

        return res.status(200).json({
            success: true,
            message: `Synced ${count} active/partially paid application(s) from Finnaux and pushed to Bumchum CRM.`,
            count,
            results,
        });
    }

    // Non-customer (Admin / Staff JWT): sync all open/active/partially-paid applications across Finnaux -> Bumchum
    const summary = await syncAllFinnauxLoans({
        loanTypes: ['Active', 'Closed'],
        pushToCrm: true,
        onlyIfChanged,
        allowedAppStatuses: ACTIVE_LOAN_SYNC_STATUSES,
    });

    return res.status(200).json({
        success: true,
        message: 'Active/Partially Paid loans synced from Finnaux and pushed to Bumchum CRM.',
        summary,
    });
});

/**
 * @desc    Fetch persisted FinnauxLoanDetail records from LoanInNeedServer DB.
 * @route   GET /api/finnaux/loans/details
 * @access  Private (API Key)
 */
const getFinnauxLoanDetails = asyncHandler(async (req, res) => {
    const {
        loanStatus,
        applicationId,
        crmLoanId,
        loanNumber,
        applicationNumber,
        page = 1,
        limit = 20
    } = req.query;

    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (parsedPage - 1) * parsedLimit;

    const where = {};
    if (loanStatus) where.loanStatus = loanStatus;
    if (applicationId) where.applicationId = parseInt(applicationId, 10);
    if (crmLoanId) where.crmLoanId = String(crmLoanId);
    if (loanNumber) where.loanNumber = String(loanNumber);
    if (applicationNumber) where.applicationNumber = String(applicationNumber);

    const [total, records] = await Promise.all([
        prisma.finnauxLoanDetail.count({ where }),
        prisma.finnauxLoanDetail.findMany({
            where,
            orderBy: { lastSyncedAt: 'desc' },
            skip,
            take: parsedLimit,
            include: {
                application: {
                    select: {
                        id: true,
                        userId: true,
                        status: true,
                        loanAmount: true,
                        loanAccountNumber: true,
                        finnauxApplicationNumber: true
                    }
                }
            }
        })
    ]);

    res.status(200).json({
        success: true,
        pagination: {
            total,
            page: parsedPage,
            limit: parsedLimit,
            totalPages: Math.ceil(total / parsedLimit)
        },
        data: records
    });
});

/**
 * @desc    Fetch a single persisted FinnauxLoanDetail by Finnaux loanId or applicationId.
 * @route   GET /api/finnaux/loans/details/:id
 * @access  Private (API Key)
 */
const getFinnauxLoanDetailById = asyncHandler(async (req, res) => {
    const parsedId = parseInt(req.params.id, 10);
    if (Number.isNaN(parsedId)) {
        throw new BadRequestError(`Invalid loan id: ${req.params.id}`);
    }

    const detail = await prisma.finnauxLoanDetail.findFirst({
        where: {
            OR: [
                { finnauxLoanId: parsedId },
                { applicationId: parsedId }
            ]
        },
        include: {
            application: {
                select: {
                    id: true,
                    userId: true,
                    status: true,
                    loanAmount: true,
                    loanAccountNumber: true,
                    finnauxApplicationNumber: true
                }
            }
        }
    });

    if (!detail) {
        throw new NotFoundError(`Finnaux loan detail not found for id: ${req.params.id}`);
    }

    res.status(200).json({
        success: true,
        data: detail
    });
});

/**
 * @desc    Batch fetch LoanApplication details (without documents) for CRM fresh-lead sync
 * @route   POST /api/finnaux/applications/batch-details
 * @access  Private (x-api-key / Authorization: Key)
 */
const getBatchApplicationsWithoutDocuments = asyncHandler(async (req, res) => {
    const rawIds = Array.isArray(req.body?.applicationIds) ? req.body.applicationIds : [];
    const applicationIds = [...new Set(
        rawIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
    )];

    if (applicationIds.length === 0) {
        return res.status(200).json({
            success: true,
            count: 0,
            applications: []
        });
    }

    const apps = await prisma.loanApplication.findMany({
        where: { id: { in: applicationIds } },
        include: {
            user: {
                include: {
                    panVerification: true,
                    aadhaarVerification: true,
                    address: true,
                    employment: true,
                    business: true,
                    ipQualityDetail: true,
                    utm: true
                }
            }
        }
    });

    const applications = apps.map((app) => {
        const user = app.user || {};
        const { password: _password, ...safeUser } = user;
        const panVerification = user.panVerification || {};
        const aadhaarVerification = user.aadhaarVerification || {};
        const addressDetail = user.address || {};
        const employeeDetail = user.employment || {};
        const businessDetail = user.business || {};
        const ipQualityDetail = user.ipQualityDetail || null;
        const utm = user.utm || {};

        let stage = 1;
        if (panVerification?.verified && aadhaarVerification?.verified && user?.digilockerStatus === 'CONSENT_COMPLETED') {
            stage = 2;
        }
        if (stage >= 2 && (employeeDetail?.employerName || businessDetail?.businessName) && addressDetail?.permanentAddress) {
            stage = 3;
        }

        const disbursementDate = app.finnauxLoanDate || null;

        const mappedStatus = app.status === 'PENDING' ? 'FRESH' : app.status;

        return {
            id: app.id,
            user_id: app.userId,
            actual_status: mappedStatus,
            application: {
                ...app,
                status: mappedStatus,
                user: undefined
            },
            user: safeUser,
            aadhaarVerification,
            addressDetail,
            businessDetail,
            employeeDetail,
            documents: {},
            mobile_no: user.phone ? String(user.phone).replace(/^\+91/, '') : undefined,
            name: user.name || undefined,
            email: user.email || undefined,
            gender: user.gender || undefined,
            loan_amount: app.loanAmount ?? undefined,
            loan_type: app.loanType || undefined,
            disbursement_date: disbursementDate,
            loan_date: disbursementDate,
            loan_account_number: app.finnauxLoanNumber || app.loanAccountNumber || undefined,
            finnaux_application_number: app.finnauxApplicationNumber || undefined,
            finnaux_loan_number: app.finnauxLoanNumber || undefined,
            reloan: app.reloan ?? undefined,
            profile_type: user.profileType || undefined,
            isBlacklisted: app.blacklist ? '1' : '0',
            employee_name: app.employeeName || undefined,
            reason: app.reason || '',
            cancellation_dead_reason: app.reason || '',
            ip_address: app.ipAddress || ipQualityDetail?.ipAddress || undefined,
            pan_number: panVerification.panNumber || undefined,
            aadhaar_number: aadhaarVerification.aadhaarNumber || undefined,
            address_line1: addressDetail.permanentAddress || undefined,
            city: addressDetail.city || undefined,
            state: addressDetail.state || undefined,
            postal_code: addressDetail.postalCode || undefined,
            company_address: employeeDetail.companyAddress || undefined,
            monthly_income: employeeDetail.monthlyIncome ?? undefined,
            employment_type: employeeDetail.employmentType || undefined,
            isPanVerified: panVerification.verified ? '1' : '0',
            isEmailVerified: user.email && user.emailVerified ? '1' : '0',
            isAadhaarVerified: aadhaarVerification.verified && user.digilockerStatus === 'CONSENT_COMPLETED' ? '1' : '0',
            stage,
            ...utm
        };
    });

    return res.status(200).json({
        success: true,
        count: applications.length,
        applications
    });
});

const {
    normalizeGender,
    parseDobToDate,
} = require('../utils/digilockerProfileHelper');

const CRM_STATUS_ALIAS_MAP = {
    FRESH: 'PENDING',
    PENDING: 'PENDING',
    PARTIALLY_FILLED: 'PENDING',
    SUBMITTED: 'PENDING',
    FOLLOWUP: 'PENDING',
    DISBURSED: 'DISBUSTED',
    DISBUSTED: 'DISBUSTED',
};

const VALID_LOAN_STATUSES = [
    'PENDING', 'APPROVED', 'REJECTED', 'CLOSED', 'HOLD', 'IN_PROGRESS',
    'COMPLETED', 'DISBUSTED', 'LIVE', 'OVERDUE', 'PARTIALLY_PAID', 'SETTLED', 'WRITTEN_OFF',
];

const RELOAN_PRIOR_STATUSES = [
    'LIVE', 'CLOSED', 'DISBUSTED', 'COMPLETED', 'SETTLED', 'WRITTEN_OFF', 'OVERDUE', 'PARTIALLY_PAID',
];

function mapCrmStatusToLoanStatus(rawStatus, fallback = null) {
    if (!rawStatus) return fallback;
    const upper = String(rawStatus).trim().toUpperCase();
    const mapped = CRM_STATUS_ALIAS_MAP[upper] || upper;
    return VALID_LOAN_STATUSES.includes(mapped) ? mapped : fallback;
}

function mapCrmLoanType(rawLoanType) {
    const valid = [
        'MEDICAL_EMERGENCY', 'EDUCATION', 'HOME_RENOVATION',
        'DEBT_CONSOLIDATION', 'WEDDING', 'BUSINESS', 'TRAVEL', 'OTHER',
    ];
    if (!rawLoanType) return 'OTHER';
    const normalized = String(rawLoanType).trim().toUpperCase().replace(/\s+/g, '_');
    return valid.includes(normalized) ? normalized : 'OTHER';
}

function mapCrmDocType(docName) {
    const name = String(docName || '').toLowerCase();
    if (/aadhaar|aadhar/.test(name)) return 'AADHAAR';
    if (/pan/.test(name)) return 'PAN';
    if (/bank/.test(name)) return 'BANK_STATEMENT';
    if (/salary|pay[\s_-]*slip/.test(name)) return 'PAY_SLIP';
    if (/photo|selfie/.test(name)) return 'PHOTO';
    if (/signature|sign/.test(name)) return 'SIGNATURE';
    if (/gst/.test(name)) return 'GST_CERTIFICATE';
    if (/trade/.test(name)) return 'TRADE_LICENSE';
    return null;
}

/**
 * @desc    Update a PENDING loan application's status from CRM (landmark_erp_api)
 *          when an action item's status changes (newStatus !== oldStatus).
 *          Applications in any status other than PENDING are never modified.
 * @route   PUT /api/finnaux/applications/crm-status/:id
 * @access  Private (x-api-key / Authorization: Key)
 */
const updatePendingApplicationStatusFromCrm = asyncHandler(async (req, res) => {
    const rawId = req.params?.id || req.body?.applicationId || req.body?.id;
    const applicationId = parseInt(rawId, 10);
    if (!applicationId || isNaN(applicationId)) {
        throw new BadRequestError(`Invalid loanApplicationId: ${rawId}`);
    }

    const rawStatus = String(req.body?.actual_status || req.body?.status || '').trim().toUpperCase();
    if (!rawStatus) {
        throw new BadRequestError('Status is required.');
    }

    const mappedStatus = mapCrmStatusToLoanStatus(rawStatus, null);

    if (!mappedStatus) {
        return res.status(200).json({
            success: false,
            updated: false,
            skipped: true,
            reason: 'UNSUPPORTED_LOAN_STATUS',
            receivedStatus: rawStatus,
        });
    }

    const loanApplication = await prisma.loanApplication.findUnique({
        where: { id: applicationId },
        select: { id: true, status: true, reason: true, employeeName: true },
    });

    if (!loanApplication) {
        throw new NotFoundError(`Loan Application not found for id: ${applicationId}`);
    }

    if (loanApplication.status !== 'PENDING') {
        logger.info(
            `[CRM -> LIN] Skipping status update for appId=${applicationId}: current status is ${loanApplication.status} (only PENDING allowed)`
        );
        return res.status(200).json({
            success: false,
            updated: false,
            skipped: true,
            reason: 'ONLY_PENDING_APPLICATIONS_CAN_BE_UPDATED',
            currentStatus: loanApplication.status,
        });
    }

    if (mappedStatus === loanApplication.status) {
        return res.status(200).json({
            success: true,
            updated: false,
            skipped: true,
            reason: 'STATUS_UNCHANGED',
            currentStatus: loanApplication.status,
        });
    }

    const updatedApplication = await prisma.$transaction(async (tx) => {
        const updatedApp = await tx.loanApplication.update({
            where: { id: loanApplication.id },
            data: {
                status: mappedStatus,
                reason: req.body?.reason || loanApplication.reason,
                updatedAt: new Date(),
            },
            select: {
                id: true,
                userId: true,
                status: true,
                reason: true,
                employeeName: true,
                ipAddress: true,
            },
        });

        try {
            const existingJob = await tx.finnauxIntegrationJob.findUnique({
                where: { applicationId: updatedApp.id },
                select: { id: true, ipAddress: true },
            });
            const finnauxRawRequest = await buildFinnauxJobPayload(
                updatedApp.userId,
                updatedApp.id,
                existingJob?.ipAddress || updatedApp.ipAddress || '',
                tx
            );
            const safeRawRequest = JSON.parse(JSON.stringify(finnauxRawRequest));

            if (existingJob) {
                await tx.finnauxIntegrationJob.update({
                    where: { applicationId: updatedApp.id },
                    data: {
                        rawRequest: safeRawRequest,
                        updatedAt: new Date(),
                    },
                });
            } else {
                await tx.finnauxIntegrationJob.create({
                    data: {
                        ipAddress: updatedApp.ipAddress || '',
                        userId: updatedApp.userId,
                        applicationId: updatedApp.id,
                        status: 'PENDING',
                        rawRequest: safeRawRequest,
                    },
                });
            }
        } catch (finnauxJobErr) {
            logger.warn(
                `[CRM -> LIN] Skipping finnauxIntegrationJob sync for appId=${updatedApp.id}: ${finnauxJobErr?.message || finnauxJobErr}`
            );
        }

        return updatedApp;
    });

    logger.info(
        `[CRM -> LIN] Updated PENDING LoanApplication appId=${updatedApplication.id} from PENDING to ${updatedApplication.status}`
    );

    return res.status(200).json({
        success: true,
        updated: true,
        data: updatedApplication,
    });
});

/**
 * @desc    Create User + KYC (PAN/Aadhaar/Address/Employment/Documents) + LoanApplication
 *          when a new CRM action item is created with Aadhaar, PAN, Bank Statement & Salary Slip.
 * @route   POST /api/finnaux/applications/create-from-crm
 * @access  Private (x-api-key / Authorization: Key)
 */
const createApplicationFromCrm = asyncHandler(async (req, res) => {
    const body = req.body || {};
    const digits = String(body.mobile_no || body.phone || '').replace(/\D/g, '');
    if (digits.length < 10) {
        throw new BadRequestError('Valid 10-digit mobile number is required.');
    }
    const last10 = digits.slice(-10);
    const countryCode = String(body.country_code || '+91').trim() || '+91';
    const normalizedPhone = `${countryCode.startsWith('+') ? countryCode : `+${countryCode}`}${last10}`;

    const cleanName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;
    const cleanEmail = typeof body.email === 'string' && body.email.trim() ? body.email.trim().toLowerCase() : null;
    const parsedDob = parseDobToDate(body.dob);
    const parsedGender = normalizeGender(body.gender);
    const cleanProfileType = ['INDIVIDUAL', 'FIRM'].includes(
        String(body.profile_type || '').trim().toUpperCase()
    )
        ? String(body.profile_type).trim().toUpperCase()
        : (['BUSINESS', 'FIRM'].includes(String(body.loan_type || '').trim().toUpperCase()) ? 'FIRM' : 'INDIVIDUAL');

    const mappedStatus = mapCrmStatusToLoanStatus(body.actual_status || body.status, 'PENDING');
    const mappedLoanType = mapCrmLoanType(body.loan_type);
    const parsedLoanAmount = body.loan_amount ? Number(body.loan_amount) : null;

    const cleanPan = body.pan_number ? String(body.pan_number).trim().toUpperCase() : null;
    const cleanAadhaar = body.aadhaar_number ? String(body.aadhaar_number).replace(/\D/g, '') : null;

    const result = await prisma.$transaction(async (tx) => {
        // 1. Find existing User by phone, email, PAN, or Aadhaar before creating a new User
        let user = await tx.user.findFirst({
            where: {
                OR: [
                    { phone: normalizedPhone },
                    { phone: last10 },
                    { phone: `91${last10}` },
                    ...(cleanEmail ? [{ email: cleanEmail }] : []),
                ],
            },
        });
        if (!user && cleanPan && /^[A-Z0-9]{10}$/.test(cleanPan)) {
            const panOwner = await tx.panVerification.findUnique({
                where: { panNumber: cleanPan },
                include: { user: true },
            });
            if (panOwner?.user) user = panOwner.user;
        }
        if (!user && cleanAadhaar && /^\d{12}$/.test(cleanAadhaar)) {
            const aadhaarOwner = await tx.aadhaarVerification.findUnique({
                where: { aadhaarNumber: cleanAadhaar },
                include: { user: true },
            });
            if (aadhaarOwner?.user) user = aadhaarOwner.user;
        }

        let emailToUse = cleanEmail;
        if (emailToUse) {
            const emailOwner = await tx.user.findUnique({ where: { email: emailToUse }, select: { id: true } });
            if (emailOwner && (!user || emailOwner.id !== user.id)) {
                emailToUse = null;
            }
        }

        if (!user) {
            user = await tx.user.create({
                data: {
                    phone: normalizedPhone,
                    phoneVerified: true,
                    phoneVerifiedAt: new Date(),
                    ...(cleanName ? { name: cleanName } : {}),
                    ...(emailToUse ? { email: emailToUse } : {}),
                    ...(parsedDob ? { dob: parsedDob } : {}),
                    ...(parsedGender ? { gender: parsedGender } : {}),
                    ...(cleanProfileType ? { profileType: cleanProfileType } : {}),
                },
            });
        } else {
            const userUpdates = {};
            if (!user.name && cleanName) userUpdates.name = cleanName;
            if (!user.email && emailToUse) userUpdates.email = emailToUse;
            if (!user.dob && parsedDob) userUpdates.dob = parsedDob;
            if (!user.gender && parsedGender) userUpdates.gender = parsedGender;
            if (!user.profileType && cleanProfileType) userUpdates.profileType = cleanProfileType;
            if (Object.keys(userUpdates).length > 0) {
                user = await tx.user.update({ where: { id: user.id }, data: userUpdates });
            }
        }

        if (cleanPan && /^[A-Z0-9]{10}$/.test(cleanPan)) {
            const existingPanByNum = await tx.panVerification.findUnique({ where: { panNumber: cleanPan } });
            if (!existingPanByNum || existingPanByNum.userId === user.id) {
                const existingUserPan = await tx.panVerification.findUnique({ where: { userId: user.id } });
                if (existingUserPan) {
                    await tx.panVerification.update({
                        where: { userId: user.id },
                        data: {
                            panNumber: cleanPan,
                            verified: existingUserPan.verified || Boolean(body.is_pan_verified),
                        },
                    });
                } else {
                    await tx.panVerification.create({
                        data: {
                            userId: user.id,
                            panNumber: cleanPan,
                            verified: Boolean(body.is_pan_verified),
                            verifiedAt: body.is_pan_verified ? new Date() : null,
                        },
                    });
                }
            }
        }

        if (cleanAadhaar && /^\d{12}$/.test(cleanAadhaar)) {
            const existingAadhaarByNum = await tx.aadhaarVerification.findUnique({ where: { aadhaarNumber: cleanAadhaar } });
            if (!existingAadhaarByNum || existingAadhaarByNum.userId === user.id) {
                const existingUserAadhaar = await tx.aadhaarVerification.findUnique({ where: { userId: user.id } });
                if (existingUserAadhaar) {
                    await tx.aadhaarVerification.update({
                        where: { userId: user.id },
                        data: {
                            aadhaarNumber: cleanAadhaar,
                            verified: existingUserAadhaar.verified || Boolean(body.is_aadhaar_verified),
                        },
                    });
                } else {
                    await tx.aadhaarVerification.create({
                        data: {
                            userId: user.id,
                            aadhaarNumber: cleanAadhaar,
                            verified: Boolean(body.is_aadhaar_verified),
                            verifiedAt: body.is_aadhaar_verified ? new Date() : null,
                        },
                    });
                }
            }
        }

        const currentAddr = [body.address_line1, body.address_line2, body.city, body.state, body.postal_code]
            .filter(Boolean)
            .join(', ') || null;
        if (currentAddr || body.city || body.state || body.postal_code) {
            await tx.addressDetail.upsert({
                where: { userId: user.id },
                create: {
                    userId: user.id,
                    currentAddress: currentAddr,
                    permanentAddress: body.address_line1 || currentAddr,
                    city: body.city || null,
                    state: body.state || null,
                    postalCode: body.postal_code ? String(body.postal_code) : null,
                },
                update: {
                    ...(currentAddr ? { currentAddress: currentAddr } : {}),
                    ...(body.address_line1 ? { permanentAddress: body.address_line1 } : {}),
                    ...(body.city ? { city: body.city } : {}),
                    ...(body.state ? { state: body.state } : {}),
                    ...(body.postal_code ? { postalCode: String(body.postal_code) } : {}),
                },
            });
        }

        let employment = await tx.employmentDetail.findUnique({ where: { userId: user.id } });
        const empTypeRaw = String(body.employment_type || '').trim().toUpperCase();
        const validEmpType = ['SALARIED', 'SELF_EMPLOYED', 'STUDENT', 'UNEMPLOYED', 'OTHER'].includes(empTypeRaw)
            ? empTypeRaw
            : (employment?.employmentType || 'SALARIED');
        const monthlyIncomeNum = body.monthly_income ? Number(body.monthly_income) : null;
        if (body.employment_type || body.company_address || (monthlyIncomeNum && !isNaN(monthlyIncomeNum))) {
            employment = await tx.employmentDetail.upsert({
                where: { userId: user.id },
                create: {
                    userId: user.id,
                    employmentType: validEmpType,
                    companyAddress: body.company_address || null,
                    monthlyIncome: monthlyIncomeNum && !isNaN(monthlyIncomeNum) ? monthlyIncomeNum : null,
                },
                update: {
                    employmentType: validEmpType,
                    ...(body.company_address ? { companyAddress: body.company_address } : {}),
                    ...(monthlyIncomeNum && !isNaN(monthlyIncomeNum) ? { monthlyIncome: monthlyIncomeNum } : {}),
                },
            });
        }

        const docsList = Array.isArray(body.documents) ? body.documents : [];
        const docIdsByType = {};
        for (const doc of docsList) {
            const docType = mapCrmDocType(doc?.document_name || doc?.docType);
            const rawFileUrl = doc?.link || doc?.fileUrl || doc?.document || null;
            const fileUrl = resolveCrmDocumentUrl(rawFileUrl);
            if (!docType || !fileUrl) continue;

            let docRecord = await tx.userDocument.findFirst({
                where: { userId: user.id, docType, fileUrl },
                select: { id: true },
            });
            if (!docRecord) {
                docRecord = await tx.userDocument.create({
                    data: {
                        userId: user.id,
                        docType,
                        fileName: doc?.file_name || `${docType}.pdf`,
                        filePath: doc?.document || rawFileUrl || fileUrl,
                        fileUrl,
                        mimeType: doc?.mime_type || 'application/octet-stream',
                        size: 0,
                        status: 'SUBMITTED',
                    },
                    select: { id: true },
                });
            }
            if (docType === 'AADHAAR' && !docIdsByType.aadharDocumentId) docIdsByType.aadharDocumentId = docRecord.id;
            if (docType === 'PAN' && !docIdsByType.panDocumentId) docIdsByType.panDocumentId = docRecord.id;
            if (docType === 'PAY_SLIP' && !docIdsByType.salarySlipDocumentId) docIdsByType.salarySlipDocumentId = docRecord.id;
            if (docType === 'BANK_STATEMENT' && !docIdsByType.bankStatementDocumentId) docIdsByType.bankStatementDocumentId = docRecord.id;
        }

        const priorLoan = await tx.loanApplication.findFirst({
            where: { userId: user.id, status: { in: RELOAN_PRIOR_STATUSES } },
            select: { id: true },
        });

        const application = await tx.loanApplication.create({
            data: {
                userId: user.id,
                employmentDetailId: employment?.id || null,
                loanType: mappedLoanType,
                loanAmount: parsedLoanAmount && !isNaN(parsedLoanAmount) ? parsedLoanAmount : null,
                otpVerified: true,
                status: mappedStatus,
                reason: body.reason || body.cancellation_dead_reason || null,
                employeeName: body.employee_name || null,
                ipAddress: body.ip_address || null,
                reloan: priorLoan ? 1 : 0,
                attributionSource: body.source || 'CRM',
                bumchumSyncedAt: new Date(),
            },
        });

        try {
            const finnauxRawRequest = await buildFinnauxJobPayload(
                user.id,
                application.id,
                body.ip_address || '',
                tx
            );
            await tx.finnauxIntegrationJob.create({
                data: {
                    ipAddress: body.ip_address || '',
                    userId: user.id,
                    applicationId: application.id,
                    status: 'PENDING',
                    ...docIdsByType,
                    rawRequest: JSON.parse(JSON.stringify(finnauxRawRequest)),
                },
            });
        } catch (finnauxJobErr) {
            logger.warn(
                `[CRM -> LIN] Skipping finnauxIntegrationJob creation for appId=${application.id}: ${finnauxJobErr?.message || finnauxJobErr}`
            );
        }

        return { userId: user.id, applicationId: application.id, status: application.status };
    }, {
        maxWait: 10000,
        timeout: 30000,
    });

    logger.info(`[CRM -> LIN] Created LoanApplication appId=${result.applicationId}, userId=${result.userId}, status=${result.status}`);

    return res.status(201).json({
        success: true,
        applicationId: result.applicationId,
        userId: result.userId,
        status: result.status,
    });
});

module.exports = {
    triggerFinnauxIntegration,
    getFinnauxRawPayloads,
    updateLoanStatusFromFinnaux,
    getFinnauxUserDocuments,
    handleFinnauxLoanWebhook,
    syncFinnauxLoans,
    syncCustomerApplicationFromFinnaux,
    syncActiveAndPartiallyPaidLoansFromFinnaux,
    getFinnauxLoanDetails,
    getFinnauxLoanDetailById,
    getBatchApplicationsWithoutDocuments,
    updatePendingApplicationStatusFromCrm,
    createApplicationFromCrm
};

