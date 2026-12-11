-- CreateTable
CREATE TABLE "FinnauxLoanDetail" (
    "id" SERIAL NOT NULL,
    "finnauxLoanId" INTEGER NOT NULL,
    "applicationId" INTEGER,
    "applicationNumber" TEXT,
    "loanNumber" TEXT,
    "crmLoanId" TEXT,
    "loanDate" TEXT,
    "dueDate" TEXT,
    "loanAmount" DOUBLE PRECISION,
    "productName" TEXT,
    "interestAmountAsOnDate" DOUBLE PRECISION,
    "overdueInterest" DOUBLE PRECISION,
    "netPayableAmount" DOUBLE PRECISION,
    "lastReceiptAmount" DOUBLE PRECISION,
    "lastReceiptDate" TEXT,
    "totalAmountReceived" DOUBLE PRECISION,
    "currentOutstandingAmount" DOUBLE PRECISION,
    "loanStatus" TEXT NOT NULL,
    "cifNumber" TEXT,
    "closureSettlementWriteOffDate" TEXT,
    "agreementInterest" DOUBLE PRECISION,
    "rawPayload" JSONB,
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "crmSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FinnauxLoanDetail_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FinnauxLoanDetail_finnauxLoanId_key" ON "FinnauxLoanDetail"("finnauxLoanId");

-- CreateIndex
CREATE UNIQUE INDEX "FinnauxLoanDetail_applicationId_key" ON "FinnauxLoanDetail"("applicationId");

-- CreateIndex
CREATE INDEX "FinnauxLoanDetail_applicationNumber_idx" ON "FinnauxLoanDetail"("applicationNumber");

-- CreateIndex
CREATE INDEX "FinnauxLoanDetail_loanNumber_idx" ON "FinnauxLoanDetail"("loanNumber");

-- CreateIndex
CREATE INDEX "FinnauxLoanDetail_crmLoanId_idx" ON "FinnauxLoanDetail"("crmLoanId");

-- CreateIndex
CREATE INDEX "FinnauxLoanDetail_loanStatus_idx" ON "FinnauxLoanDetail"("loanStatus");

-- AddForeignKey
ALTER TABLE "FinnauxLoanDetail" ADD CONSTRAINT "FinnauxLoanDetail_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "LoanApplication"("id") ON DELETE SET NULL ON UPDATE CASCADE;
