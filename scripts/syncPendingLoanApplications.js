const fs = require('fs');
const path = require('path');
const prisma = require('../utils/prismaClient');
const { sendLoanApplicationToBumchum } = require('../services/loanService');

const LOG_DIR = path.join(__dirname, '../logs');
const LOG_FILE = path.join(LOG_DIR, 'bumchum_sync_pending.log');

if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function formatIST(date) {
  if (!date) return 'N/A';
  const d = new Date(date);
  // Add 5 hours 30 mins for IST display
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(d.getTime() + istOffsetMs);
  return istDate.toISOString().replace('T', ' ').substring(0, 19) + ' IST';
}

function formatUTC(date) {
  if (!date) return 'N/A';
  return new Date(date).toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
}

function log(message) {
  const timestamp = new Date().toISOString();
  const formatted = `[${timestamp}] ${message}`;
  console.log(formatted);
  try {
    fs.appendFileSync(LOG_FILE, formatted + '\n');
  } catch (err) {
    console.error('Failed to write to log file:', err.message);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let isShuttingDown = false;

process.on('SIGINT', () => {
  log('Received SIGINT. Gracefully shutting down after current item...');
  isShuttingDown = true;
});

process.on('SIGTERM', () => {
  log('Received SIGTERM. Gracefully shutting down after current item...');
  isShuttingDown = true;
});

async function runPendingSync() {
  const INTERVAL_SEC = 20;
  const INTERVAL_MS = INTERVAL_SEC * 1000;

  // Window: Yesterday 3:00 PM IST (15:00) to Today 11:00 AM IST (11:00)
  // IST is UTC+05:30
  // Yesterday 15:00 IST = 2026-11-13 15:00:00 IST -> 2026-11-13 09:30:00 UTC
  // Today 11:00 IST = 2026-11-14 11:00:00 IST -> 2026-11-14 05:30:00 UTC
  const startUTC = new Date('2026-11-13T09:30:00.000Z');
  const endUTC = new Date('2026-11-14T05:30:00.000Z');

  log('================================================================');
  log('STARTING BATCH SYNC FOR PENDING LOAN APPLICATIONS');
  log(`Time Window (IST) : 2026-11-13 15:00:00 IST to 2026-11-14 11:00:00 IST`);
  log(`Time Window (UTC) : ${startUTC.toISOString()} to ${endUTC.toISOString()}`);
  log(`Filter Criteria   : status = 'PENDING'`);
  log(`Pacing Interval   : ${INTERVAL_SEC} seconds`);
  log(`Log File          : ${LOG_FILE}`);
  log('================================================================');

  const applications = await prisma.loanApplication.findMany({
    where: {
      status: 'PENDING',
      createdAt: {
        gte: startUTC,
        lte: endUTC
      }
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      userId: true,
      status: true,
      loanAmount: true,
      loanType: true,
      createdAt: true,
      bumchumSyncedAt: true,
      user: {
        select: {
          id: true,
          name: true,
          phone: true,
          email: true
        }
      }
    }
  });

  const total = applications.length;
  log(`Total PENDING applications found in target range: ${total}`);

  if (total === 0) {
    log('No pending applications to sync. Exiting.');
    return;
  }

  let successCount = 0;
  let failedCount = 0;
  const results = [];

  for (let i = 0; i < total; i++) {
    if (isShuttingDown) {
      log('Sync process interrupted by termination signal.');
      break;
    }

    const app = applications[i];
    const index = i + 1;
    const progress = ((index / total) * 100).toFixed(1);
    const createdIST = formatIST(app.createdAt);
    const createdUTC = formatUTC(app.createdAt);

    log('----------------------------------------------------------------');
    log(`[${index}/${total}] (${progress}%) Processing Loan Application #${app.id}`);
    log(`   User ID   : ${app.userId}`);
    log(`   Name      : ${app.user?.name || 'N/A'}`);
    log(`   Phone     : ${app.user?.phone || 'N/A'}`);
    log(`   Email     : ${app.user?.email || 'N/A'}`);
    log(`   Status    : ${app.status}`);
    log(`   Amount    : ₹${app.loanAmount || 0}`);
    log(`   Created At: ${createdIST} (${createdUTC})`);
    log(`   Previous bumchumSyncedAt: ${app.bumchumSyncedAt ? formatIST(app.bumchumSyncedAt) : 'None'}`);

    try {
      const syncStartTime = Date.now();
      await sendLoanApplicationToBumchum(app.userId, app.id);
      const syncDurationMs = Date.now() - syncStartTime;

      const now = new Date();
      await prisma.loanApplication.update({
        where: { id: app.id },
        data: { bumchumSyncedAt: now }
      });

      successCount++;
      log(`   >>> SUCCESS: Application #${app.id} synced to Bumchum CRM in ${syncDurationMs}ms (new bumchumSyncedAt: ${formatIST(now)})`);
      results.push({ appId: app.id, userId: app.userId, status: 'SUCCESS', durationMs: syncDurationMs });
    } catch (err) {
      failedCount++;
      const errMsg = err?.response?.data?.message || err?.response?.data || err?.message || String(err);
      log(`   >>> FAILED: Application #${app.id} sync error: ${JSON.stringify(errMsg)}`);
      results.push({ appId: app.id, userId: app.userId, status: 'FAILED', error: errMsg });
    }

    // Pacing delay of 20 seconds between requests (skip for the last item)
    if (index < total && !isShuttingDown) {
      log(`   [PACING] Waiting ${INTERVAL_SEC} seconds before next application...`);
      await sleep(INTERVAL_MS);
    }
  }

  log('================================================================');
  log('BATCH SYNC COMPLETED');
  log(`Total Considered: ${total}`);
  log(`Successful      : ${successCount}`);
  log(`Failed          : ${failedCount}`);
  if (failedCount > 0) {
    log('Failed items details:');
    results.filter(r => r.status === 'FAILED').forEach(f => {
      log(`   - App #${f.appId} (User #${f.userId}): ${JSON.stringify(f.error)}`);
    });
  }
  log('================================================================');
}

runPendingSync()
  .catch(err => {
    log(`FATAL ERROR: ${err.stack || err.message || err}`);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
