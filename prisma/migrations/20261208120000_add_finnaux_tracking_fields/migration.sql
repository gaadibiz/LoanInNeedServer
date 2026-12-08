-- AlterTable: Add dedicated Finnaux tracking columns on LoanApplication
-- so initial user-submitted values (loanAmount, status, reason, etc.) are never overwritten.
ALTER TABLE "LoanApplication"
ADD COLUMN IF NOT EXISTS "finnauxLoanId" INTEGER,
ADD COLUMN IF NOT EXISTS "finnauxLoanNumber" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxLoanAmount" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "finnauxLoanStatus" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxMappedStatus" "LoanStatus",
ADD COLUMN IF NOT EXISTS "finnauxProductName" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxLoanDate" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxDueDate" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxInterestAmountAsOnDate" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "finnauxOverdueInterest" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "finnauxNetPayableAmount" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "finnauxLastReceiptAmount" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "finnauxLastReceiptDate" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxTotalAmountReceived" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "finnauxCurrentOutstandingAmount" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "finnauxCifNumber" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxClosureSettlementWriteOffDate" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxAgreementInterest" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "finnauxReason" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxEmployeeName" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxLastSyncSource" TEXT,
ADD COLUMN IF NOT EXISTS "finnauxLastSyncedAt" TIMESTAMP(3);

-- CreateTable: Audit/tracking log for every Finnaux webhook, cron, or API update
CREATE TABLE IF NOT EXISTS "FinnauxSyncLog" (
    "id" SERIAL NOT NULL,
    "applicationId" INTEGER,
    "userId" INTEGER,
    "source" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "finnauxLoanId" INTEGER,
    "finnauxApplicationNumber" TEXT,
    "loanNumber" TEXT,
    "loanAmount" DOUBLE PRECISION,
    "loanStatus" TEXT,
    "mappedStatus" "LoanStatus",
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinnauxSyncLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FinnauxSyncLog_applicationId_createdAt_idx" ON "FinnauxSyncLog"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FinnauxSyncLog_source_createdAt_idx" ON "FinnauxSyncLog"("source", "createdAt");

-- AddForeignKey
ALTER TABLE "FinnauxSyncLog" ADD CONSTRAINT "FinnauxSyncLog_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "LoanApplication"("id") ON DELETE SET NULL ON UPDATE CASCADE;
