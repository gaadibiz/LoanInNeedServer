require('dotenv').config();
const prisma = require('../utils/prismaClient');
const { normalizeFinnauxLoanRecord, mapFinnauxLoanStatus: mapLoanStatus } = require('../services/finnauxLoanSyncService');

const BATCH_SIZE = 200;
const isDryRun = process.argv.includes('--dry-run');

const extractPayloadFromJob = (job) => {
    const raw = job.rawResponse;
    if (!raw || typeof raw !== 'object') return null;
    if (raw.lastWebhookPayload && typeof raw.lastWebhookPayload === 'object') {
        return { ...raw, ...raw.lastWebhookPayload };
    }
    return raw;
};

async function backfillFinnauxTracking() {
    console.log(`[FINNAUX BACKFILL] Starting (dryRun=${isDryRun})...`);

    const totalJobs = await prisma.finnauxIntegrationJob.count({
        where: { rawResponse: { not: null } }
    });
    console.log(`[FINNAUX BACKFILL] Found ${totalJobs} FinnauxIntegrationJob rows with rawResponse.`);

    let lastId = 0;
    let processed = 0;
    let updatedApps = 0;
    let createdLogs = 0;
    let skippedExisting = 0;
    let errors = 0;

    while (true) {
        const jobs = await prisma.finnauxIntegrationJob.findMany({
            where: {
                id: { gt: lastId },
                rawResponse: { not: null }
            },
            orderBy: { id: 'asc' },
            take: BATCH_SIZE,
            select: {
                id: true,
                applicationId: true,
                userId: true,
                finnauxApplicationId: true,
                rawResponse: true,
                updatedAt: true
            }
        });

        if (jobs.length === 0) break;
        lastId = jobs[jobs.length - 1].id;

        const appIds = jobs.map((j) => j.applicationId);
        const existingLogs = await prisma.finnauxSyncLog.findMany({
            where: {
                applicationId: { in: appIds },
                source: 'FINNAUX_BACKFILL'
            },
            select: { applicationId: true }
        });
        const backfilledSet = new Set(existingLogs.map((l) => l.applicationId));

        for (const job of jobs) {
            processed += 1;
            const payload = extractPayloadFromJob(job);
            if (!payload) continue;

            if (backfilledSet.has(job.applicationId)) {
                skippedExisting += 1;
                continue;
            }

            const record = normalizeFinnauxLoanRecord({
                ...payload,
                ApplicationNumber:
                    payload.ApplicationNumber ||
                    payload.applicationNumber ||
                    payload.finnauxApplicationNumber ||
                    job.finnauxApplicationId ||
                    null
            });
            const mappedStatus = mapLoanStatus(record.loanStatus);
            const reason = payload.reason || payload.remarks || payload.rejectionReason || null;
            const employeeName = payload.employeeName || payload.employee_name || payload.agentName || null;

            const updateData = {
                finnauxLastSyncSource: 'FINNAUX_BACKFILL',
                finnauxLastSyncedAt: job.updatedAt || new Date()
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
            if (reason) updateData.finnauxReason = String(reason);
            if (employeeName) updateData.finnauxEmployeeName = String(employeeName);

            if (isDryRun) {
                updatedApps += 1;
                createdLogs += 1;
                continue;
            }

            try {
                await prisma.$transaction([
                    prisma.loanApplication.update({
                        where: { id: job.applicationId },
                        data: updateData
                    }),
                    prisma.finnauxSyncLog.create({
                        data: {
                            applicationId: job.applicationId,
                            userId: job.userId,
                            source: 'FINNAUX_BACKFILL',
                            event: job.rawResponse?.lastEvent || 'historical.backfill',
                            finnauxLoanId: record.finnauxLoanId,
                            finnauxApplicationNumber: record.applicationNumber,
                            loanNumber: record.loanNumber,
                            loanAmount: record.loanAmount,
                            loanStatus: record.loanStatus,
                            mappedStatus,
                            payload
                        }
                    })
                ]);
                updatedApps += 1;
                createdLogs += 1;
            } catch (err) {
                errors += 1;
                console.error(
                    `[FINNAUX BACKFILL] Error on jobId=${job.id} applicationId=${job.applicationId}: ${err.message}`
                );
            }
        }

        console.log(
            `[FINNAUX BACKFILL] Progress: ${processed}/${totalJobs} (updated=${updatedApps}, logs=${createdLogs}, skipped=${skippedExisting}, errors=${errors})`
        );
    }

    console.log('[FINNAUX BACKFILL] Complete:', {
        dryRun: isDryRun,
        totalJobs,
        processed,
        updatedApps,
        createdLogs,
        skippedExisting,
        errors
    });
}

backfillFinnauxTracking()
    .then(async () => {
        await prisma.$disconnect();
        process.exit(0);
    })
    .catch(async (err) => {
        console.error('[FINNAUX BACKFILL] Fatal error:', err);
        await prisma.$disconnect();
        process.exit(1);
    });
