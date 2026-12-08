const prisma = require('../utils/prismaClient');
const logger = require('../utils/logger');
const { fetchFinnauxLoanDetails } = require('./finnauxApiClient');
const { updateLoanApplicationToBumchum } = require('./loanService');

const toFloatOrNull = (val) => {
    if (val === undefined || val === null || val === '') return null;
    const num = parseFloat(val);
    return Number.isNaN(num) ? null : num;
};

const toIntOrNull = (val) => {
    if (val === undefined || val === null || val === '') return null;
    const num = parseInt(val, 10);
    return Number.isNaN(num) ? null : num;
};

const toTrimmedOrNull = (val) => {
    if (val === undefined || val === null || val === '') return null;
    const str = String(val).trim();
    return str.length > 0 ? str : null;
};

/**
 * Normalizes Finnaux loanStatus values (including the 6 official statuses:
 * "Live", "Overdue", "Partially Paid", "Closed", "Settled", "Written-off")
 * to the Prisma LoanStatus enum.
 */
const mapLoanStatus = (status) => {
    if (!status) return null;
    const s = String(status).toUpperCase().trim().replace(/[\s-]+/g, '_');

    if (s === 'DISBURSED' || s === 'DISBURSAL') return 'DISBUSTED';
    if (s === 'SANCTIONED' || s === 'SANCTION' || s === 'APPROVE') return 'APPROVED';
    if (
        s === 'LIVE' ||
        s === 'OVERDUE' ||
        s === 'PARTIALLY_PAID' ||
        s === 'ACTIVE' ||
        s === 'RUNNING' ||
        s === 'CURRENT' ||
        s === 'OPEN'
    ) {
        return 'IN_PROGRESS';
    }
    if (
        s === 'CLOSED' ||
        s === 'SETTLED' ||
        s === 'SETTLEMENT' ||
        s === 'WRITTEN_OFF' ||
        s === 'WRITE_OFF' ||
        s === 'WRITEOFF' ||
        s === 'PAID' ||
        s === 'CLOSURE'
    ) {
        return 'CLOSED';
    }
    if (s === 'ON_HOLD' || s === 'PAUSED' || s === 'WAITING') return 'HOLD';
    if (s === 'REJECT' || s === 'CANCELLED' || s === 'CANCELED') return 'REJECTED';

    const validStatuses = ['PENDING', 'APPROVED', 'REJECTED', 'CLOSED', 'HOLD', 'IN_PROGRESS', 'COMPLETED', 'DISBUSTED'];
    if (validStatuses.includes(s)) return s;
    return null;
};

/**
 * Extracts and normalizes all 19 fields from Finnaux Get_CompleteDetail_ForNaveen
 * and outbound webhook payloads.
 */
const normalizeFinnauxLoanRecord = (rawData = {}) => {
    const finnauxLoanId = toIntOrNull(rawData.loanId ?? rawData.loan_id ?? rawData.LoanId);
    const applicationNumber = toTrimmedOrNull(
        rawData.ApplicationNumber ??
        rawData.applicationNumber ??
        rawData.finnauxApplicationNumber ??
        rawData.applicationNo ??
        rawData.finnauxApplicationId
    );
    const loanNumber = toTrimmedOrNull(
        rawData.loanNumber ?? rawData.loan_number ?? rawData.loanNo ?? rawData.LoanNumber ?? rawData.loanAccountNumber
    );
    const crmLoanId = toIntOrNull(
        rawData.crmLoanId ??
        rawData.crm_loan_id ??
        rawData.CrmLoanId ??
        rawData.applicationId ??
        rawData.loanApplicationId ??
        rawData.application_id ??
        rawData.id
    );

    const loanDate = toTrimmedOrNull(rawData.loanDate ?? rawData.loan_date ?? rawData.LoanDate);
    const dueDate = toTrimmedOrNull(rawData.dueDate ?? rawData.due_date ?? rawData.DueDate);
    const loanAmount = toFloatOrNull(rawData.loanAmount ?? rawData.loan_amount ?? rawData.LoanAmount);
    const productName = toTrimmedOrNull(
        rawData.productName ?? rawData.product_name ?? rawData.ProductName ?? rawData.productType ?? rawData.product_type
    );
    const interestAmountAsOnDate = toFloatOrNull(
        rawData.interestAmountAsOnDate ?? rawData.interest_amount_as_on_date ?? rawData.interestAmount
    );
    const overdueInterest = toFloatOrNull(
        rawData.overdueInterest ?? rawData.overdue_interest ?? rawData.OverdueInterest
    );
    const netPayableAmount = toFloatOrNull(
        rawData.netPayableAmount ?? rawData.net_payable_amount ?? rawData.NetPayableAmount
    );
    const lastReceiptAmount = toFloatOrNull(
        rawData.lastReceiptAmount ?? rawData.last_receipt_amount ?? rawData.LastReceiptAmount
    );
    const lastReceiptDate = toTrimmedOrNull(
        rawData.lastReceiptDate ?? rawData.last_receipt_date ?? rawData.LastReceiptDate
    );
    const totalAmountReceived = toFloatOrNull(
        rawData.totalAmountReceived ?? rawData.total_amount_received ?? rawData.TotalAmountReceived
    );
    const currentOutstandingAmount = toFloatOrNull(
        rawData.currentOutstandingAmount ??
        rawData.current_outstanding_amount ??
        rawData.outstandingAmount ??
        rawData.CurrentOutstandingAmount
    );
    const loanStatus = toTrimmedOrNull(
        rawData.loanStatus ?? rawData.loan_status ?? rawData.status ?? rawData.Status ?? rawData.LoanStatus
    );
    const cifNumber = toTrimmedOrNull(rawData.cifNumber ?? rawData.cif_number ?? rawData.CifNumber);
    const closureSettlementWriteOffDate = toTrimmedOrNull(
        rawData.closureSettlementWriteOffDate ??
        rawData.closureDate ??
        rawData.settlementDate ??
        rawData.writeOffDate ??
        rawData.closure_settlement_writeoff_date
    );
    const agreementInterest = toFloatOrNull(
        rawData.agreementInterest ?? rawData.agreement_interest ?? rawData.AgreementInterest
    );

    return {
        finnauxLoanId,
        applicationNumber,
        loanNumber,
        crmLoanId,
        loanDate,
        dueDate,
        loanAmount,
        productName,
        interestAmountAsOnDate,
        overdueInterest,
        netPayableAmount,
        lastReceiptAmount,
        lastReceiptDate,
        totalAmountReceived,
        currentOutstandingAmount,
        loanStatus,
        cifNumber,
        closureSettlementWriteOffDate,
        agreementInterest
    };
};

/**
 * Finds the matching LoanApplication in local DB using crmLoanId, ApplicationNumber,
 * loanNumber, or FinnauxIntegrationJob references.
 */
const findLoanApplicationForFinnauxRecord = async (record) => {
    if (record.crmLoanId) {
        const app = await prisma.loanApplication.findUnique({
            where: { id: record.crmLoanId },
            include: { user: true }
        });
        if (app) return app;
    }

    if (record.applicationNumber) {
        const app = await prisma.loanApplication.findFirst({
            where: { finnauxApplicationNumber: record.applicationNumber },
            include: { user: true }
        });
        if (app) return app;
    }

    if (record.loanNumber) {
        const app = await prisma.loanApplication.findFirst({
            where: {
                OR: [
                    { loanAccountNumber: record.loanNumber },
                    { finnauxLoanNumber: record.loanNumber }
                ]
            },
            include: { user: true }
        });
        if (app) return app;
    }

    if (record.applicationNumber) {
        const job = await prisma.finnauxIntegrationJob.findFirst({
            where: {
                OR: [
                    { finnauxApplicationId: record.applicationNumber },
                    { finnauxReferenceId: record.applicationNumber }
                ]
            },
            include: { application: { include: { user: true } } }
        });
        if (job && job.application) return job.application;
    }

    return null;
};

/**
 * Builds the CRM sync payload for landmark_erp_api (Bumchum CRM).
 */
const buildCrmSyncPayload = ({
    record,
    rawData,
    loanApplication = null,
    source = 'FINNAUX_SYNC_API',
    event = 'loan.sync'
}) => {
    const mappedStatus = mapLoanStatus(record.loanStatus);
    const crmId = loanApplication?.id ?? record.crmLoanId ?? null;

    return {
        user_id: loanApplication?.userId ?? null,
        id: crmId,
        crm_loan_id: crmId,
        updated_by_source: 'FINNAUX',
        sync_source: source,
        event,
        actual_status: mappedStatus || loanApplication?.status || null,
        loan_status: record.loanStatus || mappedStatus || loanApplication?.status || null,
        finnaux_loan_id: record.finnauxLoanId,
        loan_number: record.loanNumber || loanApplication?.loanAccountNumber || null,
        finnaux_application_number: record.applicationNumber || loanApplication?.finnauxApplicationNumber || null,
        loan_date: record.loanDate,
        disbursement_date: record.loanDate || loanApplication?.finnauxLoanDate || loanApplication?.updatedAt || null,
        due_date: record.dueDate,
        initial_loan_amount: loanApplication?.loanAmount ?? null,
        finnaux_loan_amount: record.loanAmount,
        loan_amount: record.loanAmount !== null ? record.loanAmount : (loanApplication?.loanAmount ?? null),
        product_name: record.productName,
        product_type: record.productName,
        interest_amount_as_on_date: record.interestAmountAsOnDate,
        overdue_interest: record.overdueInterest,
        net_payable_amount: record.netPayableAmount,
        last_receipt_amount: record.lastReceiptAmount,
        last_receipt_date: record.lastReceiptDate,
        total_amount_received: record.totalAmountReceived,
        current_outstanding_amount: record.currentOutstandingAmount,
        amount_paid: record.totalAmountReceived,
        amount_pending: record.currentOutstandingAmount,
        cif_number: record.cifNumber,
        closure_settlement_writeoff_date: record.closureSettlementWriteOffDate,
        agreement_interest: record.agreementInterest,
        reason: loanApplication?.reason || null,
        employee_name: loanApplication?.employeeName || null,
        raw_payload: rawData
    };
};

/**
 * Persists Finnaux-supplied values strictly into dedicated `finnaux*` tracking
 * columns on LoanApplication + FinnauxSyncLog so initial website/user values
 * (loanAmount, status, reason, employeeName, loanAccountNumber) are NEVER overwritten.
 */
const persistFinnauxTrackingUpdate = async ({
    loanApplication = null,
    record,
    rawData,
    source = 'FINNAUX_SYNC_API',
    event = 'loan.sync',
    reason = null,
    employeeName = null
}) => {
    const mappedStatus = mapLoanStatus(record.loanStatus);
    const now = new Date();
    let updatedApplication = loanApplication;

    if (loanApplication) {
        const updateData = {
            finnauxLastSyncSource: source,
            finnauxLastSyncedAt: now,
            updatedAt: now
        };

        if (record.finnauxLoanId !== null) updateData.finnauxLoanId = record.finnauxLoanId;
        if (record.applicationNumber) updateData.finnauxApplicationNumber = record.applicationNumber;
        if (record.loanNumber) updateData.finnauxLoanNumber = record.loanNumber;
        if (record.loanAmount !== null) updateData.finnauxLoanAmount = record.loanAmount;
        if (record.loanStatus) updateData.finnauxLoanStatus = record.loanStatus;
        if (mappedStatus) updateData.finnauxMappedStatus = mappedStatus;
        if (record.productName) updateData.finnauxProductName = record.productName;
        if (record.loanDate) updateData.finnauxLoanDate = record.loanDate;
        if (record.dueDate) updateData.finnauxDueDate = record.dueDate;
        if (record.interestAmountAsOnDate !== null) {
            updateData.finnauxInterestAmountAsOnDate = record.interestAmountAsOnDate;
        }
        if (record.overdueInterest !== null) updateData.finnauxOverdueInterest = record.overdueInterest;
        if (record.netPayableAmount !== null) updateData.finnauxNetPayableAmount = record.netPayableAmount;
        if (record.lastReceiptAmount !== null) updateData.finnauxLastReceiptAmount = record.lastReceiptAmount;
        if (record.lastReceiptDate) updateData.finnauxLastReceiptDate = record.lastReceiptDate;
        if (record.totalAmountReceived !== null) updateData.finnauxTotalAmountReceived = record.totalAmountReceived;
        if (record.currentOutstandingAmount !== null) {
            updateData.finnauxCurrentOutstandingAmount = record.currentOutstandingAmount;
        }
        if (record.cifNumber) updateData.finnauxCifNumber = record.cifNumber;
        if (record.closureSettlementWriteOffDate) {
            updateData.finnauxClosureSettlementWriteOffDate = record.closureSettlementWriteOffDate;
        }
        if (record.agreementInterest !== null) updateData.finnauxAgreementInterest = record.agreementInterest;
        if (reason) updateData.finnauxReason = reason;
        if (employeeName) updateData.finnauxEmployeeName = employeeName;

        updatedApplication = await prisma.loanApplication.update({
            where: { id: loanApplication.id },
            data: updateData
        });

        const finnauxJob = await prisma.finnauxIntegrationJob.findUnique({
            where: { applicationId: loanApplication.id }
        });

        if (finnauxJob) {
            await prisma.finnauxIntegrationJob.update({
                where: { applicationId: loanApplication.id },
                data: {
                    finnauxApplicationId:
                        record.applicationNumber || finnauxJob.finnauxApplicationId || record.loanNumber,
                    rawResponse: {
                        ...(finnauxJob.rawResponse && typeof finnauxJob.rawResponse === 'object'
                            ? finnauxJob.rawResponse
                            : {}),
                        lastEvent: event,
                        lastSyncSource: source,
                        lastSyncPayload: rawData,
                        lastSyncedAt: now.toISOString()
                    }
                }
            });
        }
    }

    if (prisma.finnauxSyncLog && typeof prisma.finnauxSyncLog.create === 'function') {
        try {
            await prisma.finnauxSyncLog.create({
                data: {
                    applicationId: loanApplication?.id ?? null,
                    userId: loanApplication?.userId ?? null,
                    source,
                    event,
                    finnauxLoanId: record.finnauxLoanId,
                    finnauxApplicationNumber: record.applicationNumber,
                    loanNumber: record.loanNumber,
                    loanAmount: record.loanAmount,
                    loanStatus: record.loanStatus,
                    mappedStatus,
                    payload: rawData || {}
                }
            });
        } catch (logErr) {
            logger.warn(`[FINNAUX SYNC] Non-blocking FinnauxSyncLog write note: ${logErr.message}`);
        }
    }

    return { updatedApplication, mappedStatus };
};

/**
 * Syncs a single 19-field Finnaux loan record into dedicated Finnaux tracking
 * fields (preserving initial LoanApplication values) and pushes to landmark_erp_api (Bumchum CRM).
 */
const syncSingleFinnauxLoan = async (rawData, options = {}) => {
    const {
        source = 'FINNAUX_SYNC_API',
        event = 'loan.sync',
        syncToCrm = true
    } = options;

    const record = normalizeFinnauxLoanRecord(rawData);
    const loanApplication = await findLoanApplicationForFinnauxRecord(record);

    if (!loanApplication && !record.crmLoanId) {
        logger.warn('[FINNAUX SYNC] Unmatched Finnaux loan record (no local LoanApplication or crmLoanId):', {
            finnauxLoanId: record.finnauxLoanId,
            applicationNumber: record.applicationNumber,
            loanNumber: record.loanNumber
        });
        await persistFinnauxTrackingUpdate({
            loanApplication: null,
            record,
            rawData,
            source,
            event
        });
        return { status: 'unmatched', record };
    }

    const { updatedApplication, mappedStatus } = await persistFinnauxTrackingUpdate({
        loanApplication,
        record,
        rawData,
        source,
        event
    });

    let crmSynced = false;
    if (syncToCrm) {
        const crmPayload = buildCrmSyncPayload({
            record,
            rawData,
            loanApplication: updatedApplication,
            source,
            event
        });
        await updateLoanApplicationToBumchum(crmPayload);
        crmSynced = true;
    }

    return {
        status: 'synced',
        applicationId: updatedApplication?.id ?? record.crmLoanId,
        finnauxLoanId: record.finnauxLoanId,
        loanNumber: record.loanNumber,
        loanStatus: record.loanStatus,
        mappedStatus,
        crmSynced
    };
};

/**
 * Fetches loan details from Finnaux Get_CompleteDetail_ForNaveen and syncs
 * each record to local DB + landmark_erp_api (Bumchum CRM).
 */
const syncFinnauxLoansFromApi = async ({
    LoanType = 'Active',
    LoanId = 0,
    ToDate = '',
    syncToCrm = true,
    pacingMs = 100
} = {}) => {
    const apiResult = await fetchFinnauxLoanDetails({ LoanType, LoanId, ToDate });
    const loans = apiResult.data || [];

    const summary = {
        loanType: LoanType,
        loanId: LoanId,
        toDate: ToDate || null,
        totalFetched: loans.length,
        syncedCount: 0,
        unmatchedCount: 0,
        failedCount: 0,
        errors: []
    };

    for (let i = 0; i < loans.length; i++) {
        const rawLoan = loans[i];
        try {
            const result = await syncSingleFinnauxLoan(rawLoan, {
                source: 'FINNAUX_SYNC_API',
                event: 'loan.sync',
                syncToCrm
            });
            if (result.status === 'synced') {
                summary.syncedCount += 1;
            } else {
                summary.unmatchedCount += 1;
            }
        } catch (err) {
            summary.failedCount += 1;
            summary.errors.push({
                loanId: rawLoan?.loanId ?? null,
                applicationNumber: rawLoan?.ApplicationNumber ?? null,
                crmLoanId: rawLoan?.crmLoanId ?? null,
                error: err.message
            });
            logger.error(
                `[FINNAUX SYNC] Failed syncing loanId=${rawLoan?.loanId} crmLoanId=${rawLoan?.crmLoanId}: ${err.message}`
            );
        }

        if (pacingMs > 0 && i < loans.length - 1) {
            await new Promise((resolve) => setTimeout(resolve, pacingMs));
        }
    }

    logger.info('[FINNAUX SYNC] Batch sync completed:', {
        loanType: summary.loanType,
        totalFetched: summary.totalFetched,
        syncedCount: summary.syncedCount,
        unmatchedCount: summary.unmatchedCount,
        failedCount: summary.failedCount
    });

    return summary;
};

/**
 * Syncs both Active and Closed loans from Finnaux to local DB + landmark_erp_api.
 */
const syncAllFinnauxLoans = async ({ ToDate = '', syncToCrm = true } = {}) => {
    const activeSummary = await syncFinnauxLoansFromApi({
        LoanType: 'Active',
        LoanId: 0,
        ToDate,
        syncToCrm
    });

    const closedSummary = await syncFinnauxLoansFromApi({
        LoanType: 'Closed',
        LoanId: 0,
        ToDate,
        syncToCrm
    });

    return {
        totalFetched: activeSummary.totalFetched + closedSummary.totalFetched,
        syncedCount: activeSummary.syncedCount + closedSummary.syncedCount,
        unmatchedCount: activeSummary.unmatchedCount + closedSummary.unmatchedCount,
        failedCount: activeSummary.failedCount + closedSummary.failedCount,
        active: activeSummary,
        closed: closedSummary
    };
};

module.exports = {
    mapLoanStatus,
    normalizeFinnauxLoanRecord,
    findLoanApplicationForFinnauxRecord,
    buildCrmSyncPayload,
    persistFinnauxTrackingUpdate,
    syncSingleFinnauxLoan,
    syncFinnauxLoansFromApi,
    syncAllFinnauxLoans
};
