const cron = require('node-cron');
const logger = require('../utils/logger');
const { processPendingFinnauxIntegrations } = require('../services/finnauxIntegrationService');
const { syncAllFinnauxLoans } = require('../services/finnauxLoanSyncService');

let isLoanSyncRunning = false;

/**
 * Initializes the background workers for Finnaux:
 * 1. Outbound application push worker (runs every minute).
 * 2. Inbound loan detail sync worker (polls Get_CompleteDetail_ForNaveen once nightly at 2:00 AM IST).
 */
const startFinnauxWorker = () => {
    logger.info('[FINNAUX WORKER] Initializing Outbound Cron Job (runs every minute)...');

    cron.schedule('* * * * *', async () => {
        try {
            await processPendingFinnauxIntegrations();
        } catch (error) {
            logger.error(`[FINNAUX WORKER] Fatal error in cron cycle: ${error.message}`);
        }
    });

    if (process.env.FINNAUX_LOAN_SYNC_ENABLED !== 'false') {
        const syncSchedule = '0 2 * * *';
        logger.info(`[FINNAUX WORKER] Initializing Loan Detail Sync Cron Job (${syncSchedule}, Asia/Kolkata)...`);

        cron.schedule(syncSchedule, async () => {
            if (isLoanSyncRunning) {
                logger.warn('[FINNAUX WORKER] Skipping loan detail sync — previous cycle still running.');
                return;
            }
            isLoanSyncRunning = true;
            try {
                await syncAllFinnauxLoans({
                    loanTypes: ['Active', 'Closed'],
                    pushToCrm: true,
                    onlyIfChanged: true,
                    // Only sync applications that are still open on our side — never re-sync CLOSED ones.
                    // DISBUSTED / APPROVED: disbursed applications still on the older status names.
                    allowedAppStatuses: (process.env.FINNAUX_LOAN_SYNC_STATUSES || 'APPROVED,DISBUSTED,LIVE,OVERDUE,PARTIALLY_PAID')
                        .split(',').map((st) => st.trim()).filter(Boolean)
                });
            } catch (error) {
                logger.error(`[FINNAUX WORKER] Fatal error in loan detail sync cycle: ${error.message}`);
            } finally {
                isLoanSyncRunning = false;
            }
        }, {
            timezone: 'Asia/Kolkata'
        });
    }
};

module.exports = {
    startFinnauxWorker
};
