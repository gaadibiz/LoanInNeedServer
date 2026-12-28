const { Prisma } = require('@prisma/client');
const prisma = require('../utils/prismaClient');
const logger = require('../utils/logger');
const { fetchFinnauxLoanDetails } = require('./finnauxApiClient');
const { updateLoanApplicationToBumchum } = require('./loanService');

const LOAN_APP_SCALAR_FIELDS = new Set(Object.keys(Prisma.LoanApplicationScalarFieldEnum || {}));

/**
 * Mapping from Finnaux's 6 loanStatus values to LoanInNeed's LoanStatus enum
 * (which is also used as `actual_status` in landmark_erp_api).
 */
const FINNAUX_LOAN_STATUS_MAP = {
    live: 'LIVE',
    overdue: 'OVERDUE',
    'partially paid': 'PARTIALLY_PAID',
    partially_paid: 'PARTIALLY_PAID',
    closed: 'CLOSED',
    settled: 'SETTLED',
    'written-off': 'WRITTEN_OFF',
    written_off: 'WRITTEN_OFF'
};

const VALID_FINNAUX_LOAN_STATUSES = [
    'Live',
    'Overdue',
    'Partially Paid',
    'Closed',
    'Settled',
    'Written-off'
];

const toOptionalNumber = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
};

const toOptionalString = (value) => {
    if (value === undefined || value === null) return null;
    const str = String(value).trim();
    return str === '' ? null : str;
};

/**
 * Maps a Finnaux loanStatus string to LoanInNeed / CRM LoanStatus.
 *
 * @param   {string|null} loanStatus
 * @returns {string|null} 'DISBUSTED' | 'CLOSED' | null
 */
const mapFinnauxLoanStatus = (loanStatus) => {
    if (!loanStatus || typeof loanStatus !== 'string') return null;
    const key = loanStatus.trim().toLowerCase();
    return FINNAUX_LOAN_STATUS_MAP[key] || null;
};

/**
 * Normalizes any 19-field Finnaux loan detail object (from Get_CompleteDetail_ForNaveen
 * or the real-time outbound webhook) into a consistent shape.
 *
 * @param   {object} record
 * @returns {object}
 */
const normalizeFinnauxLoanRecord = (record = {}) => {
    const rawLoanId = record.loanId ?? record.LoanId;
    const parsedLoanId = rawLoanId !== undefined && rawLoanId !== null && rawLoanId !== ''
        ? parseInt(rawLoanId, 10)
        : null;

    return {
        loanId: Number.isFinite(parsedLoanId) ? parsedLoanId : null,
        ApplicationNumber: toOptionalString(record.ApplicationNumber ?? record.applicationNumber),
        loanNumber: toOptionalString(record.loanNumber ?? record.LoanNumber),
        crmLoanId: toOptionalString(record.crmLoanId ?? record.CrmLoanId),
        loanDate: toOptionalString(record.loanDate ?? record.LoanDate),
        dueDate: toOptionalString(record.dueDate ?? record.DueDate),
        loanAmount: toOptionalNumber(record.loanAmount ?? record.LoanAmount),
        productName: toOptionalString(record.productName ?? record.ProductName),
        interestAmountAsOnDate: toOptionalNumber(record.interestAmountAsOnDate),
        overdueInterest: toOptionalNumber(record.overdueInterest),
        netPayableAmount: toOptionalNumber(record.netPayableAmount),
        lastReceiptAmount: toOptionalNumber(record.lastReceiptAmount),
        lastReceiptDate: toOptionalString(record.lastReceiptDate),
        totalAmountReceived: toOptionalNumber(record.totalAmountReceived),
        currentOutstandingAmount: toOptionalNumber(record.currentOutstandingAmount),
        loanStatus: toOptionalString(record.loanStatus ?? record.LoanStatus) || 'Live',
        cifNumber: toOptionalString(record.cifNumber ?? record.CifNumber),
        closureSettlementWriteOffDate: toOptionalString(record.closureSettlementWriteOffDate),
        agreementInterest: toOptionalNumber(record.agreementInterest)
    };
};

/**
 * Resolves the local LoanApplication matching a normalized Finnaux loan record.
 * Priority: finnauxLoanId (LoanApplication / FinnauxLoanDetail) -> crmLoanId -> finnauxApplicationNumber -> loanAccountNumber.
 *
 * @param   {object} normalized
 * @returns {Promise<object|null>}
 */
const resolveLoanApplication = async (normalized) => {
    if (normalized.loanId) {
        const existingDetail = await prisma.finnauxLoanDetail.findUnique({
            where: { finnauxLoanId: normalized.loanId },
            include: { application: true }
        });
        if (existingDetail?.application) return existingDetail.application;

        if (LOAN_APP_SCALAR_FIELDS.has('finnauxLoanId')) {
            const byFinnauxLoanId = await prisma.loanApplication.findFirst({
                where: { finnauxLoanId: normalized.loanId },
                orderBy: { id: 'desc' }
            });
            if (byFinnauxLoanId) return byFinnauxLoanId;
        }
    }

    if (normalized.crmLoanId) {
        const parsedCrmId = parseInt(normalized.crmLoanId, 10);
        if (!Number.isNaN(parsedCrmId) && String(parsedCrmId) === normalized.crmLoanId) {
            const byId = await prisma.loanApplication.findUnique({
                where: { id: parsedCrmId }
            });
            if (byId) return byId;
        }
    }

    if (normalized.ApplicationNumber) {
        const byAppNum = await prisma.loanApplication.findFirst({
            where: { finnauxApplicationNumber: normalized.ApplicationNumber },
            orderBy: { id: 'desc' }
        });
        if (byAppNum) return byAppNum;
    }

    if (normalized.loanNumber) {
        const byLoanNum = await prisma.loanApplication.findFirst({
            where: { loanAccountNumber: normalized.loanNumber },
            orderBy: { id: 'desc' }
        });
        if (byLoanNum) return byLoanNum;
    }

    return null;
};

const COMPARE_FIELDS = [
    'loanNumber',
    'crmLoanId',
    'loanDate',
    'dueDate',
    'loanAmount',
    'productName',
    'interestAmountAsOnDate',
    'overdueInterest',
    'netPayableAmount',
    'lastReceiptAmount',
    'lastReceiptDate',
    'totalAmountReceived',
    'currentOutstandingAmount',
    'loanStatus',
    'cifNumber',
    'closureSettlementWriteOffDate',
    'agreementInterest'
];

/**
 * Checks whether any of the 19 Finnaux fields changed compared to the stored DB row.
 */
const hasLoanDetailChanged = (existing, normalized) => {
    if (!existing) return true;
    if ((existing.applicationNumber || null) !== (normalized.ApplicationNumber || null)) {
        return true;
    }
    return COMPARE_FIELDS.some((field) => (existing[field] ?? null) !== (normalized[field] ?? null));
};

/**
 * Builds the payload sent to landmark_erp_api (/api/v1/leads/webhook/update-external-lead).
 */
const buildCrmSyncPayload = (application, normalized, mappedStatus, { waitForSync = true } = {}) => {
    const statusToSend = mappedStatus || application.status;
    const reason = normalized.closureSettlementWriteOffDate && ['Closed', 'Settled', 'Written-off'].includes(normalized.loanStatus)
        ? `${normalized.loanStatus} on ${normalized.closureSettlementWriteOffDate}`
        : application.reason;

    return {
        user_id: application.userId,
        id: application.id,
        updated_by_source: 'FINNAUX',
        waitForSync,
        actual_status: statusToSend === 'PENDING' ? 'FRESH' : statusToSend,
        reason: reason || undefined,
        approved_loan_amount: normalized.loanAmount ?? undefined,
        loan_date: normalized.loanDate || undefined,
        loan_start_date: normalized.loanDate || undefined,
        loan_end_date: normalized.dueDate || undefined,
        disbursement_date: normalized.loanDate || undefined,
        loan_account_number: normalized.loanNumber || undefined,
        finnaux_application_number: normalized.ApplicationNumber || undefined,
        finnaux_loan_number: normalized.loanNumber || undefined,
        finnaux_loan_id: normalized.loanId ?? undefined,
        finnaux_product_name: normalized.productName || undefined,
        finnaux_due_date: normalized.dueDate || undefined,
        finnaux_interest_amount_as_on_date: normalized.interestAmountAsOnDate ?? undefined,
        finnaux_overdue_interest: normalized.overdueInterest ?? undefined,
        finnaux_net_payable_amount: normalized.netPayableAmount ?? undefined,
        finnaux_last_receipt_amount: normalized.lastReceiptAmount ?? undefined,
        finnaux_last_receipt_date: normalized.lastReceiptDate || undefined,
        finnaux_total_amount_received: normalized.totalAmountReceived ?? undefined,
        finnaux_current_outstanding_amount: normalized.currentOutstandingAmount ?? undefined,
        finnaux_loan_status: normalized.loanStatus || undefined,
        finnaux_cif_number: normalized.cifNumber || undefined,
        finnaux_closure_settlement_write_off_date: normalized.closureSettlementWriteOffDate || undefined,
        finnaux_agreement_interest: normalized.agreementInterest ?? undefined,
        extras: {
            finnauxLoanId: normalized.loanId,
            ApplicationNumber: normalized.ApplicationNumber,
            loanNumber: normalized.loanNumber,
            crmLoanId: normalized.crmLoanId,
            loanDate: normalized.loanDate,
            dueDate: normalized.dueDate,
            loanAmount: normalized.loanAmount,
            productName: normalized.productName,
            interestAmountAsOnDate: normalized.interestAmountAsOnDate,
            overdueInterest: normalized.overdueInterest,
            netPayableAmount: normalized.netPayableAmount,
            lastReceiptAmount: normalized.lastReceiptAmount,
            lastReceiptDate: normalized.lastReceiptDate,
            totalAmountReceived: normalized.totalAmountReceived,
            currentOutstandingAmount: normalized.currentOutstandingAmount,
            loanStatus: normalized.loanStatus,
            cifNumber: normalized.cifNumber,
            closureSettlementWriteOffDate: normalized.closureSettlementWriteOffDate,
            agreementInterest: normalized.agreementInterest,
            finnaux_loan_details: normalized
        }
    };
};

/**
 * Persists a single 19-field Finnaux loan record to FinnauxLoanDetail, updates
 * the matching LoanApplication & FinnauxIntegrationJob if found, and pushes
 * the update to landmark_erp_api (Bumchum CRM).
 *
 * @param   {object} rawRecord
 * @param   {object} [options]
 * @param   {boolean} [options.pushToCrm=true]
 * @param   {boolean} [options.onlyIfChanged=false]
 * @returns {Promise<object>}
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const syncSingleFinnauxLoan = async (rawRecord, options = {}, actionItemUuid = '') => {
    const { pushToCrm = true, onlyIfChanged = false, allowedAppStatuses = null, syncSource = null } = options;
    const normalized = normalizeFinnauxLoanRecord(rawRecord);

    if (!normalized.loanId) {
        throw new Error('Finnaux loan record is missing a valid numeric "loanId".');
    }

    const mappedStatus = mapFinnauxLoanStatus(normalized.loanStatus);
    const application = await resolveLoanApplication(normalized);

    const existingDetail = await prisma.finnauxLoanDetail.findUnique({
        where: { finnauxLoanId: normalized.loanId }
    });

    // When a status filter is given (nightly cron), only sync loans whose local
    // application is in one of those statuses (e.g. LIVE / COMPLETED). Already
    // CLOSED (or unmatched) applications are skipped — no DB write, no CRM push —
    // unless the CRM never confirmed this loan's last update (crmSyncedAt is null):
    // that one is retried, so a failed push does not leave the CRM lead stuck.
    if (Array.isArray(allowedAppStatuses) && allowedAppStatuses.length > 0) {
        const pendingCrmRetry = Boolean(existingDetail) && !existingDetail.crmSyncedAt;
        if (!application || (!allowedAppStatuses.includes(application.status) && !pendingCrmRetry)) {
            return {
                finnauxLoanId: normalized.loanId,
                applicationId: application ? application.id : null,
                matched: Boolean(application),
                skipped: true,
                skipReason: application ? `application status ${application.status} not in sync list` : 'no matching application',
                changed: false,
                mappedStatus,
                crmSynced: false
            };
        }
    }

    const changed = hasLoanDetailChanged(existingDetail, normalized);
    const now = new Date();

    const detailData = {
        applicationId: application ? application.id : (existingDetail?.applicationId ?? null),
        applicationNumber: normalized.ApplicationNumber,
        loanNumber: normalized.loanNumber,
        crmLoanId: normalized.crmLoanId,
        loanDate: normalized.loanDate,
        dueDate: normalized.dueDate,
        loanAmount: normalized.loanAmount,
        productName: normalized.productName,
        interestAmountAsOnDate: normalized.interestAmountAsOnDate,
        overdueInterest: normalized.overdueInterest,
        netPayableAmount: normalized.netPayableAmount,
        lastReceiptAmount: normalized.lastReceiptAmount,
        lastReceiptDate: normalized.lastReceiptDate,
        totalAmountReceived: normalized.totalAmountReceived,
        currentOutstandingAmount: normalized.currentOutstandingAmount,
        loanStatus: normalized.loanStatus,
        cifNumber: normalized.cifNumber,
        closureSettlementWriteOffDate: normalized.closureSettlementWriteOffDate,
        agreementInterest: normalized.agreementInterest,
        rawPayload: JSON.parse(JSON.stringify(rawRecord)),
        lastSyncedAt: now
    };

    const savedDetail = await prisma.finnauxLoanDetail.upsert({
        where: { finnauxLoanId: normalized.loanId },
        create: {
            finnauxLoanId: normalized.loanId,
            ...detailData
        },
        update: detailData
    });

    if (!application) {
        logger.warn(`[FINNAUX SYNC] No local LoanApplication matched for finnauxLoanId=${normalized.loanId}, crmLoanId=${normalized.crmLoanId}, ApplicationNumber=${normalized.ApplicationNumber}`);
        return {
            finnauxLoanId: normalized.loanId,
            applicationId: null,
            matched: false,
            changed,
            mappedStatus,
            crmSynced: false,
            detail: savedDetail
        };
    }

    const optionalFinnauxAppFields = {
        finnauxLoanId: normalized.loanId,
        finnauxLoanNumber: normalized.loanNumber,
        finnauxLoanAmount: normalized.loanAmount,
        finnauxLoanStatus: normalized.loanStatus,
        finnauxMappedStatus: mappedStatus,
        finnauxProductName: normalized.productName,
        finnauxLoanDate: normalized.loanDate,
        finnauxDueDate: normalized.dueDate,
        finnauxInterestAmountAsOnDate: normalized.interestAmountAsOnDate,
        finnauxOverdueInterest: normalized.overdueInterest,
        finnauxNetPayableAmount: normalized.netPayableAmount,
        finnauxLastReceiptAmount: normalized.lastReceiptAmount,
        finnauxLastReceiptDate: normalized.lastReceiptDate,
        finnauxTotalAmountReceived: normalized.totalAmountReceived,
        finnauxCurrentOutstandingAmount: normalized.currentOutstandingAmount,
        finnauxCifNumber: normalized.cifNumber,
        finnauxClosureSettlementWriteOffDate: normalized.closureSettlementWriteOffDate,
        finnauxAgreementInterest: normalized.agreementInterest,
        finnauxLastSyncedAt: now,
        ...(syncSource ? { finnauxLastSyncSource: syncSource } : {})
    };

    const appUpdateData = {
        updatedAt: now
    };
    for (const [key, val] of Object.entries(optionalFinnauxAppFields)) {
        if (LOAN_APP_SCALAR_FIELDS.has(key)) {
            appUpdateData[key] = val;
        }
    }
    if (mappedStatus) {
        appUpdateData.status = mappedStatus;
    }
    if (normalized.loanNumber) {
        appUpdateData.loanAccountNumber = normalized.loanNumber;
    }
    if (normalized.ApplicationNumber) {
        appUpdateData.finnauxApplicationNumber = normalized.ApplicationNumber;
    }

    const updatedApp = await prisma.loanApplication.update({
        where: { id: application.id },
        data: appUpdateData
    });

    // Keep FinnauxIntegrationJob in sync if one exists for this application
    await prisma.finnauxIntegrationJob.updateMany({
        where: { applicationId: application.id },
        data: {
            finnauxApplicationId: normalized.ApplicationNumber || undefined,
            finnauxReferenceId: String(normalized.loanId),
            rawResponse: JSON.parse(JSON.stringify(rawRecord))
        }
    });

    let crmSynced = false;
    let crmSkipped = false;
    let crmError = null;

    if (pushToCrm) {
        const shouldPush = !onlyIfChanged || changed || !existingDetail?.crmSyncedAt;
        if (!shouldPush) {
            crmSkipped = true;
        } else {
            try {
                // Always wait: the CRM then updates the lead before answering, so it can say
                // whether it really did (and the nightly cron pushes one loan at a time).
                const crmPayload = buildCrmSyncPayload(updatedApp, normalized, mappedStatus, {
                    waitForSync: true
                });
                // Only name the CRM lead when we really have its uuid: an empty/"null" value would
                // overwrite the lead's uuid in the CRM and show up as a duplicate lead.
                if (UUID_RE.test(String(actionItemUuid || ''))) {
                    crmPayload.action_item_uuid = actionItemUuid;
                }
                const crmResponse = await updateLoanApplicationToBumchum(crmPayload);
                // A CRM that reports sync_results tells us whether the lead was really written.
                // No sync_results (older CRM build) keeps the old behaviour: treat as synced.
                const syncResults = crmResponse?.data?.sync_results;
                if (Array.isArray(syncResults) && !syncResults.some((r) => r?.updated)) {
                    const reason = syncResults.map((r) => r?.error).filter(Boolean).join('; ') || 'no matching CRM lead or update skipped';
                    throw new Error(`CRM did not update the lead (${reason})`);
                }
                await prisma.finnauxLoanDetail.update({
                    where: { id: savedDetail.id },
                    data: { crmSyncedAt: new Date() }
                });
                crmSynced = true;
            } catch (err) {
                crmError = err.message;
                logger.error(`[FINNAUX SYNC] ❌ Failed to push finnauxLoanId=${normalized.loanId} (appId=${application.id}) to CRM: ${err.message}`);
            }
        }
    }

    return {
        finnauxLoanId: normalized.loanId,
        applicationId: updatedApp.id,
        matched: true,
        changed,
        mappedStatus,
        crmSynced,
        crmSkipped,
        crmError,
        detail: savedDetail
    };
};

/**
 * Fetches loan details from Finnaux (Active and/or Closed) and syncs them
 * into LoanInNeedServer DB and landmark_erp_api (CRM).
 *
 * @param   {object} [params]
 * @param   {Array<string>} [params.loanTypes=['Active', 'Closed']]
 * @param   {number} [params.loanId=0]
 * @param   {string} [params.toDate='']
 * @param   {boolean} [params.pushToCrm=true]
 * @param   {boolean} [params.onlyIfChanged=false]
 * @param   {Array<string>|null} [params.allowedAppStatuses=null] only sync applications in these LoanStatus values
 * @returns {Promise<object>}
 */
const syncAllFinnauxLoans = async ({
    actionItemUuid,
    loanTypes = ['Active'],
    loanId = 0,
    crmLoanId = null,
    toDate = '',
    pushToCrm = true,
    onlyIfChanged = false,
    allowedAppStatuses = null
} = {}) => {
    const summary = {
        totalFetched: 0,
        skippedCount: 0,
        syncedCount: 0,
        unmatchedCount: 0,
        crmSyncedCount: 0,
        crmSkippedCount: 0,
        crmFailedCount: 0,
        errors: [],
        results: []
    };

    let targetLoanId = Number(loanId) || 0;
    const targetCrmLoanId = crmLoanId !== undefined && crmLoanId !== null && String(crmLoanId).trim() !== ''
        ? String(crmLoanId).trim()
        : null;

    // A loan booked in Finnaux outside our integration (e.g. backfilled) can carry a blank or
    // different crmLoanId: also identify it by the application's Finnaux application / loan number.
    let targetAppNumber = null;
    let targetLoanNumber = null;

    if (targetCrmLoanId && targetLoanId === 0) {
        const parsedAppId = parseInt(targetCrmLoanId, 10);
        if (!Number.isNaN(parsedAppId)) {
            const app = await prisma.loanApplication.findUnique({
                where: { id: parsedAppId },
                select: {
                    finnauxApplicationNumber: true,
                    loanAccountNumber: true,
                    finnauxLoanDetail: { select: { finnauxLoanId: true } },
                    finnauxIntegrationJob: { select: { status: true, finnauxReferenceId: true } },
                    ...(LOAN_APP_SCALAR_FIELDS.has('finnauxLoanId') ? { finnauxLoanId: true } : {})
                }
            });
            if (app?.finnauxLoanId || app?.finnauxLoanDetail?.finnauxLoanId) {
                targetLoanId = app.finnauxLoanId || app.finnauxLoanDetail.finnauxLoanId;
            } else if (app?.finnauxIntegrationJob?.status === 'SUCCESS' && app?.finnauxIntegrationJob?.finnauxReferenceId) {
                const parsedRef = parseInt(app.finnauxIntegrationJob.finnauxReferenceId, 10);
                if (Number.isFinite(parsedRef) && parsedRef > 0) {
                    targetLoanId = parsedRef;
                }
            }
            targetAppNumber = toOptionalString(app?.finnauxApplicationNumber);
            targetLoanNumber = toOptionalString(app?.loanAccountNumber);
        }
        if (targetLoanId === 0) {
            const existingDetail = await prisma.finnauxLoanDetail.findFirst({
                where: {
                    OR: [
                        ...(Number.isNaN(parsedAppId) ? [] : [{ applicationId: parsedAppId }]),
                        { crmLoanId: targetCrmLoanId },
                        ...(targetAppNumber ? [{ applicationNumber: targetAppNumber }] : []),
                        ...(targetLoanNumber ? [{ loanNumber: targetLoanNumber }] : [])
                    ]
                },
                select: { finnauxLoanId: true }
            });
            if (existingDetail?.finnauxLoanId) {
                targetLoanId = existingDetail.finnauxLoanId;
            }
        }
    }

    const seenLoanIds = new Set();
    const targetAppNumUpper = targetAppNumber ? targetAppNumber.toUpperCase() : null;
    const targetLoanNumUpper = targetLoanNumber ? targetLoanNumber.toUpperCase() : null;

    const runFetchPass = async (passToDate) => {
        for (const loanType of loanTypes) {
            const records = await fetchFinnauxLoanDetails({ loanType, loanId: targetLoanId, toDate: passToDate });
            for (const record of records) {
                const recLoanId = record.loanId ?? record.LoanId;
                if (recLoanId !== undefined && recLoanId !== null) {
                    if (seenLoanIds.has(Number(recLoanId))) continue;
                    seenLoanIds.add(Number(recLoanId));
                }

                if (targetCrmLoanId && targetLoanId === 0) {
                    const recCrmId = toOptionalString(record.crmLoanId ?? record.CrmLoanId);
                    const recAppNumber = toOptionalString(record.ApplicationNumber ?? record.applicationNumber);
                    const recLoanNumber = toOptionalString(record.loanNumber ?? record.LoanNumber);
                    const isTarget = recCrmId === targetCrmLoanId
                        || (targetAppNumUpper && recAppNumber && recAppNumber.toUpperCase() === targetAppNumUpper)
                        || (targetLoanNumUpper && recLoanNumber && recLoanNumber.toUpperCase() === targetLoanNumUpper);
                    if (!isTarget) {
                        continue;
                    }
                }

                summary.totalFetched += 1;
                try {
                    const res = await syncSingleFinnauxLoan(record, { pushToCrm, onlyIfChanged, allowedAppStatuses }, actionItemUuid);
                    summary.results.push(res);
                    if (res.skipped) {
                        summary.skippedCount += 1;
                    } else if (res.matched) {
                        summary.syncedCount += 1;
                    } else {
                        summary.unmatchedCount += 1;
                    }
                    if (res.crmSynced) summary.crmSyncedCount += 1;
                    if (res.crmSkipped) summary.crmSkippedCount += 1;
                    if (res.crmError) summary.crmFailedCount += 1;
                } catch (err) {
                    summary.errors.push({
                        loanId: recLoanId ?? null,
                        message: err.message
                    });
                    logger.error(`[FINNAUX SYNC] Error syncing loanId=${recLoanId}: ${err.message}`);
                }
            }
        }
    };

    await runFetchPass(toDate);

    logger.info('[FINNAUX SYNC] Cycle complete', {
        totalFetched: summary.totalFetched,
        syncedCount: summary.syncedCount,
        skippedCount: summary.skippedCount,
        unmatchedCount: summary.unmatchedCount,
        crmSyncedCount: summary.crmSyncedCount,
        crmSkippedCount: summary.crmSkippedCount,
        crmFailedCount: summary.crmFailedCount,
        errorCount: summary.errors.length
    });

    return summary;
};

const ACTIVE_LOAN_SYNC_STATUSES = [
    'LIVE',
    'PARTIALLY_PAID',
    'OVERDUE',
    'DISBUSTED',
    'APPROVED',
    'COMPLETED',
    'IN_PROGRESS'
];

/**
 * Syncs all active / partially-paid applications for a single customer from Finnaux -> LoanInNeed DB -> Bumchum CRM.
 */
const syncActiveAndPartiallyPaidLoansForUser = async (userId, { onlyIfChanged = false } = {}) => {
    const apps = await prisma.loanApplication.findMany({
        where: {
            userId: Number(userId),
            status: { in: ACTIVE_LOAN_SYNC_STATUSES },
        },
        select: { id: true },
        orderBy: { id: 'desc' },
    });

    const results = [];
    for (const app of apps) {
        try {
            const summary = await syncAllFinnauxLoans({
                crmLoanId: String(app.id),
                loanTypes: ['Active', 'Closed'],
                pushToCrm: true,
                onlyIfChanged,
                allowedAppStatuses: ACTIVE_LOAN_SYNC_STATUSES,
            });
            results.push({ applicationId: app.id, summary });
        } catch (err) {
            logger.warn(`[ACTIVE LOAN SYNC] Failed syncing appId=${app.id} for userId=${userId}: ${err?.message || err}`);
            results.push({ applicationId: app.id, error: err?.message || String(err) });
        }
    }

    return { count: apps.length, results };
};

module.exports = {
    FINNAUX_LOAN_STATUS_MAP,
    VALID_FINNAUX_LOAN_STATUSES,
    ACTIVE_LOAN_SYNC_STATUSES,
    normalizeFinnauxLoanRecord,
    mapFinnauxLoanStatus,
    resolveLoanApplication,
    hasLoanDetailChanged,
    buildCrmSyncPayload,
    syncSingleFinnauxLoan,
    syncAllFinnauxLoans,
    syncActiveAndPartiallyPaidLoansForUser
};
