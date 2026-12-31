const prisma = require('../utils/prismaClient');
const logger = require('../utils/logger');
const { BadRequestError } = require('../GlobalExceptionHandler/exception');
const { enqueueJob } = require('../utils/postgresMQ');
const phonePrefillService = require('./phonePrefillService');
const ipQualityService = require('./ipQualityService');
const { buildFinnauxJobPayload } = require('./finnauxIntegrationService');
const { default: axios } = require('axios');
require('dotenv').config();

function evaluateEligibility({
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
} = {}) {
    // Signup-style Eligibility Check
    // Uses the payload format coming from the frontend Step 2
    if (monthlySalaryRange || salaryReceivedIn || occupation) {
        logger.info(`[ELIGIBILITY] Checking for User - Amount: ${loanAmount}, Salary: ${monthlySalaryRange}, ReceivedIn: ${salaryReceivedIn}, Occ: ${occupation}, City: ${city}`);

        if (
            salaryReceivedIn !== "Bank Transfer" ||
            monthlySalaryRange === "Less than Rs.25,000/-"
        ) {
            return {
                statusCode: 200,
                eligible: false,
                reason: "Does not meet basic criteria."
            };
        }
        return {
            statusCode: 200,
            eligible: true,
            message: "Eligible for next steps."
        };
    }

    // Calculator-style Eligibility Check
    if (income !== undefined && expense !== undefined && tenure !== undefined) {
        const expenseAmount = (income * expense) / 100;
        const netIncome = income - expenseAmount;
        const maxEmi = netIncome * 0.4; // 40% EMI rule
        const totalMonths = tenure * 12;
        const eligibleLoanAmount = maxEmi * totalMonths;

        return {
            statusCode: 200,
            eligible: true,
            eligibleAmount: eligibleLoanAmount > 0 ? eligibleLoanAmount : 0,
            emi: maxEmi > 0 ? maxEmi : 0
        };
    }

    return { statusCode: 400, error: "Invalid eligibility parameters provided." };
}

// Builds the frontend /signup deep link, carrying forward the Step 2 payload
// so the user isn't asked to re-enter it after registering their phone.
function buildSignupRedirectUrl(params = {}) {
    const FRONTEND_URL = process.env.NODE_ENV === "production" ? process.env.FRONTEND_URL : "https://test.loaninneed.in"
    const query = Object.entries(params)
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => `${key}=${encodeURI(value)}`)
        .join('&');
    return `${FRONTEND_URL}/login${query ? `?${query}` : ''}`;
}

function mapBumchumActualStatus(status) {
    if (!status) return status;
    return String(status).trim().toUpperCase() === 'PENDING' ? 'FRESH' : status;
}

function buildKycFailureFields(user, aadhaarVerification) {
    const isPanVerified = Boolean(user?.panVerification?.verified);
    const isAadhaarVerified = Boolean(
        aadhaarVerification?.verified && user?.digilockerStatus === 'CONSENT_COMPLETED'
    );
    const rawPanDigilocker = user?.panDigilocker || null;
    const rawAadhaarDigilocker = user?.aadhaarDigilocker || null;

    const panErrorCode = isPanVerified
        ? null
        : (rawPanDigilocker?.errorCode || rawPanDigilocker?.reason || rawPanDigilocker?.httpStatus || null);
    const aadhaarErrorCode = isAadhaarVerified
        ? null
        : (rawAadhaarDigilocker?.errorCode || rawAadhaarDigilocker?.reason || rawAadhaarDigilocker?.httpStatus || null);

    const panDigilocker = rawPanDigilocker
        ? { ...rawPanDigilocker, ...(panErrorCode ? { errorCode: panErrorCode } : {}) }
        : null;
    const aadhaarDigilocker = rawAadhaarDigilocker
        ? { ...rawAadhaarDigilocker, ...(aadhaarErrorCode ? { errorCode: aadhaarErrorCode } : {}) }
        : null;

    return {
        panDigilocker,
        aadhaarDigilocker,
        digilocker_verified_phone: user?.digilockerVerifiedPhone || null,
        digilocker_details_response: user?.digilockerDetailsResponse || null,
        pan_verification_failure_reason: isPanVerified
            ? null
            : (panDigilocker?.message || panDigilocker?.reason || null),
        aadhaar_verification_failure_reason: isAadhaarVerified
            ? null
            : (aadhaarDigilocker?.message || aadhaarDigilocker?.reason || null),
        pan_verification_error_code: panErrorCode,
        aadhaar_verification_error_code: aadhaarErrorCode,
    };
}

async function sendLoanApplicationToBumchum(userId, applicationId = '', stage = 3) {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            emailVerified: true,
            emailVerifiedAt: true,
            dob: true,
            gender: true,
            profileType: true,
            panVerification: true,
            panDigilocker: true,
            aadhaarDigilocker: true,
            digilockerVerifiedPhone: true,
            digilockerDetailsResponse: true,
            professionalEmail: true,
            digilockerStatus: true,
        }
    });
    let application = applicationId ? (await prisma.loanApplication.findUnique({
        where: { id: applicationId },
        select: {
            id: true,
            loanAmount: true,
            loanType: true,
            status: true,
            reason: true,
            employeeName: true,
            loanAccountNumber: true,
            ipAddress: true,
            blacklist: true
        }
    })) : {}

    let userDocuments = applicationId ? (await prisma.userDocument.findMany({
        where: { userId },
        select: {
            id: true,
            docType: true,
            fileName: true,
            fileUrl: true,
            filePath: true,
            mimeType: true
        },
        orderBy: { uploadedAt: 'desc' }
    })) : []

    let documents = {}
    userDocuments.forEach(doc => {
        if (doc.docType === 'AADHAAR' && !documents.aadhaar) {
            documents.aadhaar = {
                document_name: 'Aadhaar',
                link: doc.fileUrl,
                file_name: doc.fileName,
                mime_type: doc.mimeType,
                document: doc.filePath,
                attachments: [doc.filePath]
            }
        }
        if (doc.docType === 'PAN' && !documents.pan) {
            documents.pan = {
                document_name: 'PAN',
                link: doc.fileUrl,
                file_name: doc.fileName,
                mime_type: doc.mimeType,
                document: doc.filePath,
                attachments: [doc.filePath]
            }
        }
        if (doc.docType === 'PAY_SLIP' && !documents.salaryslip) {
            documents.salaryslip = {
                document_name: 'Salary Slip',
                link: doc.fileUrl,
                file_name: doc.fileName,
                mime_type: doc.mimeType,
                document: doc.filePath,
                attachments: [doc.filePath]
            }
        }
        if (doc.docType === 'BANK_STATEMENT' && !documents.bankstatement) {
            documents.bankstatement = {
                document_name: 'BANK_STATEMENT',
                link: doc.fileUrl,
                file_name: doc.fileName,
                mime_type: doc.mimeType,
                document: doc.filePath,
                attachments: [doc.filePath]
            }
        }
        if (doc.docType === 'DIGILOCKER_AADHAAR' && !documents.digilockerAadhaar) {
            documents.digilockerAadhaar = {
                document_name: 'DIGILOCKER_AADHAAR',
                link: doc.fileUrl,
                file_name: doc.fileName,
                mime_type: doc.mimeType,
                document: doc.filePath,
                attachments: [doc.filePath]
            }
        }
        if (doc.docType === 'DIGILOCKER_PHOTO' && !documents.digilockerPhoto) {
            documents.digilockerPhoto = {
                document_name: 'DIGILOCKER_PHOTO',
                link: doc.fileUrl,
                file_name: doc.fileName,
                mime_type: doc.mimeType,
                document: doc.filePath,
                attachments: [doc.filePath]
            }
        }
        if (doc.docType === 'DIGILOCKER_PAN' && !documents.digilockerPan) {
            documents.digilockerPan = {
                document_name: 'DIGILOCKER_PAN',
                link: doc.fileUrl,
                file_name: doc.fileName,
                mime_type: doc.mimeType,
                document: doc.filePath,
                attachments: [doc.filePath]
            }
        }
    })
    const aadhaarVerification = await prisma.aadhaarVerification.findUnique({
        where: { userId },
        select: {
            aadhaarNumber: true,
            name: true,
            dob: true,
            gender: true,
            address: true,
            eAadhaarFetchedAt: true,
            verified: true
        }
    });
    const addressDetail = await prisma.addressDetail.findUnique({
        where: { userId },
        select: {
            city: true,
            state: true,
            permanentAddress: true,
            currentAddressType: true,
            postalCode: true,
        }
    });
    const businessDetail = await prisma.businessDetail.findUnique({
        where: { userId },
        select: {
            firmName: true,
            gstNumber: true,
            tradeLicense: true,
            companyPan: true,
            address: true,
            city: true,
            state: true,
            pincode: true
        }
    });

    const employeeDetail = await prisma.employmentDetail.findUnique({
        where: { userId },
        select: {
            companyAddress: true,
            monthlyIncome: true,
            employerName: true,
            employmentType: true,
        }
    });
    const userLocation = await prisma.userLocation.findFirst({
        where: { userId },
        select: {
            latitude: true,
            longitude: true,
            accuracy: true,
            locality: true,
            city: true,
            state: true,
            country: true,
            postalCode: true,
            placeName: true,
        },
        orderBy: { capturedAt: 'desc' },
        take: 1
    });

    const phonePreFillDetails = await prisma.phonePrefillDetail.findUnique({
        where: { userId },
        select: {
            response: true,
        }
    });

    let utm = await prisma.utm.findUnique({
        where: { userId },
        select: {
            utmSource: true,
            utmMedium: true,
            utmCampaign: true,
            utmId: true,
            utmTerm: true,
            utmContent: true,
        }
    });

    const ipQualityDetail = await prisma.ipQualityDetail.findUnique({
        where: { userId },
        select: {
            proxy: true,
            botStatus: true,
            vpn: true,
            tor: true,
            countryCode: true,
            mobile: true,
            region: true,
            city: true,
            latitude: true,
            longitude: true,
            recentAbuse: true,
            ipAddress: true,
            fraudScore: true,
            organization: true,
            host: true,
            address: true
        }
    });

    let isBlocked = false;
    try {
        isBlocked = await checkBumchumBlockStatus({
            aadhaarNumber: aadhaarVerification?.aadhaarNumber,
            contactNumber: user?.phone,
            email: user?.email,
            panNumber: user?.panVerification?.panNumber,
            ipAddress: application?.ipAddress || ipQualityDetail?.ipAddress || ''
        });
        if (isBlocked && applicationId) {
            await prisma.loanApplication.update({
                where: { id: applicationId },
                data: { blacklist: true }
            }).catch(e => console.error(`[BUMCHUM] Error updating blacklist status for app ${applicationId}:`, e.message));
        }
    } catch (error) {
        console.error('[BUMCHUM] Error checking block status in sendLoanApplicationToBumchum:', error);
    }

    const saveLeadUrl = process.env.BUMCHUM_SAVE_LEAD_BASE_URL + '/create-external-leads';
    console.log(saveLeadUrl, user)

    try {
        const mappedApp =
            application && application.status
                ? { ...application, status: mapBumchumActualStatus(application.status) }
                : (application || {});
        await axios.post(saveLeadUrl, {
            user,
            application: mappedApp,
            ...(mappedApp.status ? { actual_status: mappedApp.status } : {}),
            aadhaarVerification: aadhaarVerification || {},
            addressDetail: addressDetail || {},
            businessDetail: businessDetail || {},
            employeeDetail: employeeDetail || {},
            userLocation: userLocation || {},
            documents: documents || {},
            phonePreFillDetails: phonePreFillDetails?.response || {},
            country_code: '+91',
            id: application.id || null,
            user_id: user.id || null,
            source: 'WEBSITE',
            priority: 'HIGH',
            form_name: 'LOAN_IN_NEED',
            incoming_request: 'LOAN_IN_NEED',
            category_name: 'Loan Application',
            date_of_visit: new Date().toISOString(),
            cancellation_dead_reason: application.reason || '',
            ipQualityDetail: ipQualityDetail,
            isPanVerified: user.panVerification && user.panVerification.verified ? '1' : '0',
            isEmailVerified: user.email && user.emailVerified ? '1' : '0',
            isAadhaarVerified: aadhaarVerification && aadhaarVerification.verified && user.digilockerStatus === 'CONSENT_COMPLETED' ? '1' : '0',
            ...buildKycFailureFields(user, aadhaarVerification),
            IPStatus: ipQualityDetail ? (String(ipQualityDetail.recentAbuse) === 'true' || Number(ipQualityDetail.fraudScore)) > 0 ? 'F' : 'P' : 'N/A',
            employment_type_uuid: employeeDetail?.employmentType === 'SALARIED' ? 'e54e543d-a20e-47b5-8bf1-a087e910d92b' : '3d9d2e30-2754-49f8-be31-3a14c1d720b7',
            action_item_category_uuid: 'f22bd31f-b9cb-4c8e-a07b-50f9b7083812',
            isBlacklisted: (isBlocked || application.blacklist) ? '1' : '0',
            reloan: application?.reloan ?? 0,
            is_reloan: application?.reloan ? 1 : 0,
            ...utm,
            stage
        }, {
            headers: {
                'auth-Key': process.env.BUMCHUM_AUTH_KEY,
                'Content-Type': 'application/json'
            },
            timeout: 15000
        });
        return true;
    } catch (error) {
        console.error(`[BUMCHUM] Error sending application appId=${application.id} for userId=${userId} to Bumchum:`, error?.message || error);
        throw error;
    }
}

async function updatedLoanApplicationToBumchum(userId, applicationId, stage = 3, data) {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            emailVerified: true,
            emailVerifiedAt: true,
            dob: true,
            gender: true,
            profileType: true,
            panVerification: true,
            panDigilocker: true,
            aadhaarDigilocker: true,
            digilockerVerifiedPhone: true,
            digilockerDetailsResponse: true,
            professionalEmail: true,
            digilockerStatus: true,
        }
    });
    let application = await prisma.loanApplication.findUnique({
        where: { id: applicationId },
        select: {
            id: true,
            loanAmount: true,
            loanType: true,
            status: true,
            reason: true,
            employeeName: true,
            loanAccountNumber: true,
            finnauxApplicationNumber: true,
            finnauxLoanNumber: true,
            finnauxLoanDate: true,
            reloan: true,
            ipAddress: true,
            blacklist: true,
            createdAt: true,
            updatedAt: true
        }
    })
    const finnauxJob = await prisma.finnauxIntegrationJob.findUnique({
        where: { applicationId },
        select: { updatedAt: true, rawResponse: true }
    });
    const disbursementDate =
        application?.finnauxLoanDate ||
        finnauxJob?.rawResponse?.loanDate ||
        finnauxJob?.updatedAt ||
        application?.updatedAt ||
        application?.createdAt ||
        undefined;
    const aadhaarVerification = await prisma.aadhaarVerification.findUnique({
        where: { userId },
        select: {
            aadhaarNumber: true,
            name: true,
            dob: true,
            gender: true,
            address: true,
            eAadhaarFetchedAt: true,
            verified: true
        }
    });
    const addressDetail = await prisma.addressDetail.findUnique({
        where: { userId },
        select: {
            city: true,
            state: true,
            permanentAddress: true,
            currentAddressType: true,
            postalCode: true,
        }
    });
    const businessDetail = await prisma.businessDetail.findUnique({
        where: { userId },
        select: {
            firmName: true,
            gstNumber: true,
            tradeLicense: true,
            companyPan: true,
            address: true,
            city: true,
            state: true,
            pincode: true
        }
    });
    const employeeDetail = await prisma.employmentDetail.findUnique({
        where: { userId },
        select: {
            companyAddress: true,
            monthlyIncome: true,
            employerName: true,
            employmentType: true,
        }
    });
    const userLocation = await prisma.userLocation.findFirst({
        where: { userId },
        select: {
            latitude: true,
            longitude: true,
            accuracy: true,
            locality: true,
            city: true,
            state: true,
            country: true,
            postalCode: true,
            placeName: true,
        },
        orderBy: { capturedAt: 'desc' },
        take: 1
    });

    const phonePreFillDetails = await prisma.phonePrefillDetail.findUnique({
        where: { userId },
        select: {
            response: true,
        }
    });

    let utm = await prisma.utm.findUnique({
        where: { userId },
        select: {
            utmSource: true,
            utmMedium: true,
            utmCampaign: true,
            utmId: true,
            utmTerm: true,
            utmContent: true,
        }
    });

    const ipQualityDetail = await prisma.ipQualityDetail.findUnique({
        where: { userId },
        select: {
            proxy: true,
            botStatus: true,
            vpn: true,
            tor: true,
            countryCode: true,
            mobile: true,
            region: true,
            city: true,
            latitude: true,
            longitude: true,
            recentAbuse: true,
            ipAddress: true,
            fraudScore: true,
            organization: true,
            host: true,
            address: true
        }
    });

    try {

        const updateLeadUrl = process.env.BUMCHUM_SAVE_LEAD_BASE_URL.endsWith('/create-external-leads')
            ? process.env.BUMCHUM_SAVE_LEAD_BASE_URL.replace(/\/create-external-leads$/, '/update-external-lead')
            : `${process.env.BUMCHUM_SAVE_LEAD_BASE_URL.replace(/\/+$/, '')}/update-external-lead`;

        const payload = {
            user,
            application: application || {},
            aadhaarVerification: aadhaarVerification || {},
            addressDetail: addressDetail || {},
            businessDetail: businessDetail || {},
            employeeDetail: employeeDetail || {},
            userLocation: userLocation || {},
            documents: {},
            phonePreFillDetails: phonePreFillDetails?.response || {},
            mobile_no: user?.phone ? String(user.phone).replace(/^\+91/, '') : undefined,
            name: user?.name || undefined,
            email: user?.email || undefined,
            gender: user?.gender || undefined,
            loan_amount: application?.loanAmount ?? undefined,
            loan_type: application?.loanType || undefined,
            disbursement_date: disbursementDate,
            loan_date: disbursementDate,
            loan_account_number: application?.finnauxLoanNumber || application?.loanAccountNumber || undefined,
            finnaux_application_number: application?.finnauxApplicationNumber || undefined,
            reloan: application?.reloan ?? undefined,
            profile_type: user?.profileType || undefined,
            isBlacklisted: application?.blacklist ? '1' : '0',
            employee_name: application?.employeeName || undefined,
            ip_address: application?.ipAddress || ipQualityDetail?.ipAddress || undefined,
            pan_number: user?.panVerification?.panNumber || undefined,
            aadhaar_number: aadhaarVerification?.aadhaarNumber || undefined,
            address_line1: addressDetail?.permanentAddress || undefined,
            city: addressDetail?.city || undefined,
            state: addressDetail?.state || undefined,
            postal_code: addressDetail?.postalCode || undefined,
            company_address: employeeDetail?.companyAddress || undefined,
            monthly_income: employeeDetail?.monthlyIncome ?? undefined,
            employment_type: employeeDetail?.employmentType || undefined,
            country_code: '+91',
            id: application.id || null,
            user_id: user.id || null,
            source: 'WEBSITE',
            priority: 'HOT',
            form_name: 'LOAN_IN_NEED',
            incoming_request: 'LOAN_IN_NEED',
            category_name: 'Loan Application',
            date_of_visit: new Date().toISOString(),
            cancellation_dead_reason: application.reason || '',
            ipQualityDetail: ipQualityDetail,
            isPanVerified: user.panVerification && user.panVerification.verified ? '1' : '0',
            isEmailVerified: user.email && user.emailVerified ? '1' : '0',
            isAadhaarVerified: aadhaarVerification && aadhaarVerification.verified && user.digilockerStatus === 'CONSENT_COMPLETED' ? '1' : '0',
            ...buildKycFailureFields(user, aadhaarVerification),
            IPStatus: ipQualityDetail ? (String(ipQualityDetail.recentAbuse) === 'true' || Number(ipQualityDetail.fraudScore)) > 0 ? 'F' : 'P' : 'N/A',
            employment_type_uuid: employeeDetail?.employmentType === 'SALARIED' ? 'e54e543d-a20e-47b5-8bf1-a087e910d92b' : '3d9d2e30-2754-49f8-be31-3a14c1d720b7',
            action_item_category_uuid: 'f22bd31f-b9cb-4c8e-a07b-50f9b7083812',
            ...utm,
            stage,
            ...data
        };

        const resolvedActualStatus = mapBumchumActualStatus(payload.actual_status || application?.status);
        if (resolvedActualStatus) {
            payload.actual_status = resolvedActualStatus;
        }
        if (payload.application?.status === 'PENDING') {
            payload.application = { ...payload.application, status: 'FRESH' };
        }

        const REQUEST_TIMEOUT_MS = 45000;
        try {
            const resp = await axios.post(updateLeadUrl, payload, {
                headers: {
                    'auth-Key': process.env.BUMCHUM_AUTH_KEY,
                    'Content-Type': 'application/json'
                },
                timeout: REQUEST_TIMEOUT_MS
            });
            logger.info(
                `[BUMCHUM] Updated application appId=${application.id}, userId=${userId}, status=${payload.actual_status || application.status} (http=${resp.status})`
            );
            return true;
        } catch (error) {
            const httpStatus = error?.response?.status;
            const errDetail = error?.response?.data ? JSON.stringify(error.response.data) : error?.message;
            logger.error(
                `[BUMCHUM] Failed updating appId=${application.id}, userId=${userId}, status=${payload.actual_status || application.status} (http=${httpStatus || 'N/A'}): ${errDetail}`
            );
            throw error;
        }
    } catch (error) {
        console.error(`[BUMCHUM] Error sending application appId=${application.id} for userId=${userId} to Bumchum:`, error?.message || error);
        throw error;
    }
}

async function updateLoanApplicationToBumchum(data) {
    const normalizedData = data ? { ...data } : data;
    if (normalizedData?.actual_status) {
        normalizedData.actual_status = mapBumchumActualStatus(normalizedData.actual_status);
    }
    if (normalizedData?.application?.status === 'PENDING') {
        normalizedData.application = { ...normalizedData.application, status: 'FRESH' };
    }
    const updateLeadUrl = process.env.BUMCHUM_SAVE_LEAD_BASE_URL.endsWith('/create-external-leads')
        ? process.env.BUMCHUM_SAVE_LEAD_BASE_URL.replace(/\/create-external-leads$/, '/update-external-lead')
        : `${process.env.BUMCHUM_SAVE_LEAD_BASE_URL.replace(/\/+$/, '')}/update-external-lead`;

    try {
        const response = await axios.post(updateLeadUrl,
            normalizedData, {
            headers: {
                'auth-Key': process.env.BUMCHUM_AUTH_KEY,
                'Content-Type': 'application/json'
            }
        });
        // With waitForSync the CRM reports per-lead results in data.sync_results.
        return response?.data;
    } catch (error) {
        console.error('Error sending loan application to Bumchum:', error);
        throw error;
    }
}

/**
 * Checks if applicant params (Aadhaar, Contact, Email, PAN, IP) are blocked in Bumchum.
 * Returns true if blocked, false otherwise.
 */
async function checkBumchumBlockStatus({ aadhaarNumber, contactNumber, email, panNumber, ipAddress }) {
    try {
        const bumchumBaseUrl = process.env.BUMCHUM_BASED_URL || process.env.BUMCHUM_SAVE_LEAD_BASE_URL;
        if (!bumchumBaseUrl) {
            logger.warn('[BUMCHUM] Bumchum base URL is not configured, skipping block check');
            return false;
        }

        const baseUrl = process.env.BUMCHUM_BASED_URL
            ? `${process.env.BUMCHUM_BASED_URL.replace(/\/+$/, '')}/api/v1/leads/check-block-status-by-key`
            : `${process.env.BUMCHUM_SAVE_LEAD_BASE_URL.replace(/\/+$/, '')}/check-block-status-by-key`;

        const response = await axios.get(baseUrl, {
            params: {
                aadhaar_number: aadhaarNumber || '',
                contact_number: contactNumber || '',
                email: email || '',
                pan_number: panNumber || '',
                ip_address: ipAddress || ''
            },
            headers: {
                'auth-Key': process.env.BUMCHUM_AUTH_KEY
            },
            timeout: 3000
        });

        const isBlocked = Boolean(response?.data?.data?.isBlocked ?? response?.data?.isBlocked);
        return isBlocked;
    } catch (error) {
        logger.error(`[BUMCHUM] Error checking block status: ${error.message}`);
        return false;
    }
}

// Documents required to mark bumchumSyncedAt complete, while any uploaded doc
// (including DigiLocker docs) should be pushed to CRM immediately.
const BUMCHUM_REQUIRED_DOC_TYPES = ['AADHAAR', 'PAN', 'PAY_SLIP', 'BANK_STATEMENT'];
const BUMCHUM_SYNCABLE_DOC_TYPES = [
    ...BUMCHUM_REQUIRED_DOC_TYPES,
    'DIGILOCKER_AADHAAR',
    'DIGILOCKER_PAN',
    'DIGILOCKER_PHOTO',
];

// KYC form data (LoanApplication) and documents are submitted at different times.
// Push available documents to Bumchum immediately whenever at least one document exists,
// and mark bumchumSyncedAt once all 4 required doc types are received.
async function checkAndPushBumchumIfReady(userId) {
    try {
        const documents = await prisma.userDocument.findMany({
            where: { userId, docType: { in: BUMCHUM_SYNCABLE_DOC_TYPES } },
            select: { docType: true }
        });
        const uploadedTypes = new Set(documents.map(doc => doc.docType));
        const hasAnyDocument = uploadedTypes.size > 0;
        const allRequiredDocsReceived = BUMCHUM_REQUIRED_DOC_TYPES.every(type => uploadedTypes.has(type));
        console.log("GET DOCUMENTS : ", uploadedTypes)
        if (!hasAnyDocument) return 0;

        const applications = await prisma.loanApplication.findMany({
            where: { userId, bumchumSyncedAt: null, invalidApplication: false },
            orderBy: { createdAt: 'asc' }
        });

        let pushedCount = 0;
        for (const application of applications) {
            try {
                await sendLoanApplicationToBumchum(userId, application.id);

                if (allRequiredDocsReceived) {
                    await prisma.loanApplication.update({
                        where: { id: application.id },
                        data: { bumchumSyncedAt: new Date() }
                    });
                }
                pushedCount += 1;
                logger.info(`[BUMCHUM] Synced application for userId=${userId} appId=${application.id} (allRequiredDocsReceived=${allRequiredDocsReceived})`);
            } catch (error) {
                logger.error(`[BUMCHUM] Failed to push application appId=${application.id} for User ${userId}: ${error.message}`);
            }
        }
        return pushedCount;
    } catch (error) {
        logger.error(`[BUMCHUM] Failed to check/push application(s) for User ${userId}: ${error.message}`);
        return 0;
    }
}

async function markPriorPendingApplicationsInvalid(userId, newApplicationId, client = prisma) {
    const priorPendingApps = await client.loanApplication.findMany({
        where: {
            userId,
            id: { not: newApplicationId },
            status: 'PENDING',
            invalidApplication: false,
        },
        select: { id: true },
    });
    if (priorPendingApps.length === 0) return;

    const priorPendingIds = priorPendingApps.map((a) => a.id);

    await client.loanApplication.updateMany({
        where: { id: { in: priorPendingIds }, status: 'PENDING' },
        data: { invalidApplication: true },
    });
    await client.finnauxIntegrationJob.updateMany({
        where: {
            applicationId: { in: priorPendingIds },
            status: { in: ['PENDING', 'FAILED'] },
        },
        data: {
            status: 'FAILED',
            retryCount: 99,
            lastError: `Superseded by new application #${newApplicationId} (invalidApplication=true)`,
        },
    });
    logger.info(`[LOAN] Marked ${priorPendingIds.length} prior PENDING application(s) [${priorPendingIds.join(', ')}] as invalidApplication=true for User ${userId}`);
}

const UNDER_PROCESS_STATUSES = ['PENDING', 'HOLD', 'IN_PROGRESS'];
const REAPPLY_COOLDOWN_DAYS = 0;

/**
 * Blocks new application submission if the user has a non-invalid under-process
 * application (PENDING, HOLD, IN_PROGRESS) created within the cooldown window.
 */
async function ensureNoRecentUnderProcessApplication(userId, client = prisma) {
    if (REAPPLY_COOLDOWN_DAYS <= 0) return;
    const lastUnderProcess = await client.loanApplication.findFirst({
        where: {
            userId,
            invalidApplication: false,
            status: { in: UNDER_PROCESS_STATUSES },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, createdAt: true },
    });

    if (!lastUnderProcess) return;

    const eligibleAt = new Date(
        lastUnderProcess.createdAt.getTime() + REAPPLY_COOLDOWN_DAYS * 24 * 60 * 60 * 1000
    );
    if (Date.now() < eligibleAt.getTime()) {
        const remainingDays = Math.ceil((eligibleAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000));
        const eligibleDateStr = eligibleAt.toISOString().split('T')[0];
        logger.warn(
            `[LOAN] Blocked reapply for User ${userId}: appId=${lastUnderProcess.id} (${lastUnderProcess.status}) createdAt=${lastUnderProcess.createdAt.toISOString()}, eligibleAt=${eligibleDateStr}`
        );
        throw new BadRequestError(
            `Your previous application is currently under process (${lastUnderProcess.status}). You can submit a new application after ${REAPPLY_COOLDOWN_DAYS} days (on or after ${eligibleDateStr}, ${remainingDays} day(s) remaining).`
        );
    }
}

async function createLoanApplication(userId, loanAmount, loanType, reqAttribution, ipAddress = '') {
    await ensureNoRecentUnderProcessApplication(userId, prisma);

    let partnerId = null;
    let attributionSource = 'ORGANIC';
    let userDocuments = (await prisma.userDocument.findMany({
        where: { userId },
        select: {
            id: true,
            docType: true,
            fileName: true,
            fileUrl: true,
        }
    })) || [];

    let updated_documents = {}

    userDocuments.forEach(doc => {
        if (doc.docType === 'AADHAAR') {
            updated_documents.aadharDocumentId = doc.id
        }
        if (doc.docType === 'PAN') {
            updated_documents.panDocumentId = doc.id
        }
        if (doc.docType === 'PAY_SLIP') {
            updated_documents.salarySlipDocumentId = doc.id
        }
        if (doc.docType === 'BANK_STATEMENT') {
            updated_documents.bankStatementDocumentId = doc.id
        }
    })
    // 1. Check Locked Attribution on User (First-touch wins)
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (user.attributedPartnerId) {
        partnerId = user.attributedPartnerId;
        attributionSource = user.attributionType || 'EXISTING_LOCK';
        logger.info(`[LOAN] Using locked attribution for User ${userId}: Partner ${partnerId}`);
    }
    // 2. Check Session Attribution (if not locked)
    else if (reqAttribution?.partnerId) {
        partnerId = reqAttribution.partnerId;
        attributionSource = reqAttribution.source;
        logger.info(`[LOAN] Using session attribution for User ${userId}: Partner ${partnerId}`);

        if (!user.attributedPartnerId) {
            await prisma.user.update({
                where: { id: userId },
                data: {
                    attributedPartnerId: partnerId,
                    attributionType: 'ONLINE_LINK',
                    attributionDate: new Date()
                }
            });
        }
    }

    // 3. Create Application with Attribution
    // Mark reloan = 1 only if the user already has a disbursed/closed/settled/written-off/overdue loan
    const RELOAN_PRIOR_STATUSES = [
        'LIVE',
        'CLOSED',
        'DISBUSTED',
        'COMPLETED',
        'SETTLED',
        'WRITTEN_OFF',
        'OVERDUE',
        'PARTIALLY_PAID',
    ];
    const priorApplication = await prisma.loanApplication.findFirst({
        where: {
            userId,
            status: { in: RELOAN_PRIOR_STATUSES },
        },
        select: { id: true, status: true },
    });

    // Check Bumchum Block Status
    let isBlacklisted = false;
    try {
        isBlacklisted = await checkBumchumBlockStatus({
            aadhaarNumber: user?.aadhaarVerification?.aadhaarNumber,
            contactNumber: user?.phone,
            email: user?.email,
            panNumber: user?.panVerification?.panNumber,
            ipAddress: ipAddress,
        });
        if (isBlacklisted) {
            logger.warn(`[LOAN] User ${userId} is blocked in Bumchum, marking application as blacklisted`);
        }
    } catch (error) {
        logger.error(`[LOAN] Error checking block status for User ${userId}: ${error.message}`);
    }

    const application = await prisma.loanApplication.create({
        data: {
            userId,
            loanAmount: parseFloat(loanAmount),
            loanType: loanType || 'OTHER',
            status: 'PENDING',
            attributedPartnerId: partnerId,
            attributionSource: attributionSource,
            ipAddress: ipAddress,
            blacklist: isBlacklisted,
            reloan: priorApplication ? 1 : 0,
            //reason: priorApplication ? '1' : null
        }
    });

    // Mark any prior unprocessed PENDING applications for this user as invalidApplication = true
    // so they are not pushed to Finnaux.
    await markPriorPendingApplicationsInvalid(userId, application.id, prisma);

    // --- PHONE PREFILL (Signzy) ---
    // Best-effort: fetched details are saved to PhonePrefillDetail and later
    // forwarded to LOS as-is by the LOS worker. Must not block loan submission.
    try {
        await phonePrefillService.fetchAndSavePrefillDetails(userId);
        logger.info(`[LOAN] Phone prefill details fetched and saved for User ${userId}`);
    } catch (error) {
        logger.error(`[LOAN] Failed to fetch/save phone prefill details for User ${userId}: ${error.message}`);
    }

    // --- IP QUALITY CHECK (Signzy) ---
    if (ipAddress) {
        try {
            await ipQualityService.fetchAndSaveIpQuality(userId, ipAddress);
            logger.info(`[LOAN] IP quality details fetched and saved for User ${userId}`);
        } catch (error) {
            logger.error(`[LOAN] Failed to fetch/save IP quality details for User ${userId}: ${error.message}`);
        }
    }

    // --- LOS INTEGRATION (MQ) ---
    try {
        await prisma.losIntegrationJob.create({
            data: {
                userId,
                ipAddress: ipAddress,
                applicationId: application.id,
                status: 'PENDING'
            }
        });

        // Example MQ integration for PDF / Email generation offloading
        // enqueueJob('pdf-generation', { applicationId: application.id });

        logger.info(`[LOAN] Created LOS Integration Job for Application ${application.id}`);
    } catch (error) {
        logger.error(`[LOAN] Failed to queue LOS Integration Job for App ${application.id}: ${error.message}`);
    }

    // 4. Log Event
    if (partnerId) {
        await prisma.attributionLog.create({
            data: {
                partnerId: parseInt(partnerId),
                userId: userId,
                action: 'APPLICATION_CREATED',
                metadata: JSON.stringify({ applicationId: application.id, amount: loanAmount })
            }
        });
    }

    (async () => {
        try {
            await sendLoanApplicationToBumchum(userId, application.id)
            // Mark synced so the document-upload flow (checkAndPushBumchumIfReady) doesn't push this application again later.
            await prisma.loanApplication.update({ where: { id: application.id }, data: { bumchumSyncedAt: new Date() } });
        } catch (error) {
            console.error('Error sending loan application to Bumchum:', error);
        }
    })();

    return {
        applicationId: application.id,
        partnerId
    };
}

module.exports = {
    createLoanApplication,
    ensureNoRecentUnderProcessApplication,
    markPriorPendingApplicationsInvalid,
    evaluateEligibility,
    buildSignupRedirectUrl,
    sendLoanApplicationToBumchum,
    checkAndPushBumchumIfReady,
    updateLoanApplicationToBumchum,
    checkBumchumBlockStatus,
    updatedLoanApplicationToBumchum
};
