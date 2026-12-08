const cron = require('node-cron');
const logger = require('../utils/logger');
const { syncAllFinnauxLoans } = require('../services/finnauxLoanSyncService');

let isSyncRunning = false;

/**
 * Runs a single full sync cycle (Active + Closed loans) from Finnaux
 * Get_CompleteDetail_ForNaveen -> local DB + landmark_erp_api (Bumchum CRM).
 */
const runFinnauxLoanSyncCycle = async () => {
    if (isSyncRunning) {
        logger.debug('[FINNAUX SYNC WORKER] Previous sync cycle is still running. Skipping.');
        return null;
    }

    isSyncRunning = true;
    try {
        logger.info('[FINNAUX SYNC WORKER] Starting scheduled Finnaux -> Landmark ERP (Bumchum) sync...');
        const summary = await syncAllFinnauxLoans();
        logger.info('[FINNAUX SYNC WORKER] Scheduled sync finished:', {
            totalFetched: summary.totalFetched,
            syncedCount: summary.syncedCount,
            unmatchedCount: summary.unmatchedCount,
            failedCount: summary.failedCount
        });
        return summary;
    } catch (error) {
        logger.error(`[FINNAUX SYNC WORKER] Fatal error in sync cycle: ${error.message}`);
        return null;
    } finally {
        isSyncRunning = false;
    }
};

/**
 * Initializes the background cron worker for syncing Finnaux loan details
 * to local DB and landmark_erp_api (Bumchum CRM).
 * Default schedule: every 30 minutes (override via FINNAUX_SYNC_CRON).
 */
const startFinnauxLoanSyncWorker = () => {
    const schedule = process.env.FINNAUX_SYNC_CRON || '*/30 * * * *';
    logger.info(`[FINNAUX SYNC WORKER] Initializing Cron Job (schedule: "${schedule}")...`);

    cron.schedule(schedule, async () => {
        await runFinnauxLoanSyncCycle();
    });
};

if (require.main === module) {
    require('dotenv').config();
    runFinnauxLoanSyncCycle()
        .then(() => process.exit(0))
        .catch((err) => {
            logger.error(`[FINNAUX SYNC WORKER] Standalone run failed: ${err.message}`);
            process.exit(1);
        });
}

module.exports = {
    startFinnauxLoanSyncWorker,
    runFinnauxLoanSyncCycle
};
