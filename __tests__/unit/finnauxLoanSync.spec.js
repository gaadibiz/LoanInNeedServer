jest.mock('../../utils/prismaClient', () => ({
    loanApplication: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn()
    },
    finnauxLoanDetail: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn()
    },
    finnauxIntegrationJob: {
        updateMany: jest.fn()
    }
}));

jest.mock('../../services/finnauxApiClient', () => ({
    sendApplicationToFinnaux: jest.fn(),
    fetchFinnauxLoanDetails: jest.fn()
}));

jest.mock('../../services/loanService', () => ({
    updateLoanApplicationToBumchum: jest.fn()
}));

const prisma = require('../../utils/prismaClient');
const { fetchFinnauxLoanDetails } = require('../../services/finnauxApiClient');
const { updateLoanApplicationToBumchum } = require('../../services/loanService');
const {
    normalizeFinnauxLoanRecord,
    mapFinnauxLoanStatus,
    hasLoanDetailChanged,
    syncSingleFinnauxLoan,
    syncAllFinnauxLoans
} = require('../../services/finnauxLoanSyncService');
const { verifyFinnauxWebhookAuth } = require('../../middleware/apiKeyAuth');
const finnauxController = require('../../controllers/finnauxController');

const SAMPLE_FINNAUX_RECORD = {
    loanId: 116,
    ApplicationNumber: 'APMUM00090',
    loanNumber: 'NFPL0000021',
    crmLoanId: '574',
    loanDate: '2026-08-25',
    dueDate: '2026-10-01',
    loanAmount: 8000.0,
    productName: 'PAY DAY LOAN',
    interestAmountAsOnDate: 2812.0,
    overdueInterest: 3876.0,
    netPayableAmount: 14688.0,
    lastReceiptAmount: 2000.0,
    lastReceiptDate: '2026-11-02',
    totalAmountReceived: 8000.0,
    currentOutstandingAmount: 6688.0,
    loanStatus: 'Overdue',
    cifNumber: 'CIF0000000115',
    closureSettlementWriteOffDate: null,
    agreementInterest: 2812.0
};

describe('Finnaux Loan Details Sync & 19-Field Webhook Tests', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('mapFinnauxLoanStatus', () => {
        test.each([
            ['Live', 'LIVE'],
            ['Overdue', 'OVERDUE'],
            ['Partially Paid', 'PARTIALLY_PAID'],
            ['Closed', 'CLOSED'],
            ['Settled', 'SETTLED'],
            ['Written-off', 'WRITTEN_OFF']
        ])('maps "%s" -> "%s"', (input, expected) => {
            expect(mapFinnauxLoanStatus(input)).toBe(expected);
        });

        test('returns null for unknown status', () => {
            expect(mapFinnauxLoanStatus('Unknown')).toBeNull();
        });
    });

    describe('normalizeFinnauxLoanRecord', () => {
        test('extracts all 19 fields accurately', () => {
            const normalized = normalizeFinnauxLoanRecord(SAMPLE_FINNAUX_RECORD);
            expect(normalized).toEqual(SAMPLE_FINNAUX_RECORD);
            expect(Object.keys(normalized)).toHaveLength(19);
        });
    });

    describe('hasLoanDetailChanged', () => {
        test('returns false when all 19 fields match existing DB record', () => {
            const normalized = normalizeFinnauxLoanRecord(SAMPLE_FINNAUX_RECORD);
            const existing = {
                ...normalized,
                applicationNumber: normalized.ApplicationNumber
            };
            expect(hasLoanDetailChanged(existing, normalized)).toBe(false);
        });

        test('returns true when currentOutstandingAmount changes', () => {
            const normalized = normalizeFinnauxLoanRecord(SAMPLE_FINNAUX_RECORD);
            const existing = {
                ...normalized,
                applicationNumber: normalized.ApplicationNumber,
                currentOutstandingAmount: 5000
            };
            expect(hasLoanDetailChanged(existing, normalized)).toBe(true);
        });
    });

    describe('syncSingleFinnauxLoan', () => {
        test('upserts FinnauxLoanDetail, updates LoanApplication, and pushes 19 fields to CRM', async () => {
            prisma.loanApplication.findUnique.mockResolvedValue({
                id: 574,
                userId: 42,
                status: 'APPROVED',
                reason: null
            });
            prisma.finnauxLoanDetail.findUnique.mockResolvedValue(null);
            prisma.finnauxLoanDetail.upsert.mockResolvedValue({ id: 1, finnauxLoanId: 116 });
            prisma.loanApplication.update.mockResolvedValue({
                id: 574,
                userId: 42,
                status: 'OVERDUE',
                reason: null
            });
            prisma.finnauxIntegrationJob.updateMany.mockResolvedValue({ count: 1 });
            updateLoanApplicationToBumchum.mockResolvedValue(true);
            prisma.finnauxLoanDetail.update.mockResolvedValue({ id: 1 });

            const result = await syncSingleFinnauxLoan(SAMPLE_FINNAUX_RECORD);

            expect(result.matched).toBe(true);
            expect(result.applicationId).toBe(574);
            expect(result.mappedStatus).toBe('OVERDUE');
            expect(result.crmSynced).toBe(true);

            expect(prisma.finnauxLoanDetail.upsert).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { finnauxLoanId: 116 },
                    create: expect.objectContaining({
                        finnauxLoanId: 116,
                        applicationId: 574,
                        applicationNumber: 'APMUM00090',
                        loanNumber: 'NFPL0000021',
                        currentOutstandingAmount: 6688.0,
                        loanStatus: 'Overdue'
                    })
                })
            );

            expect(prisma.loanApplication.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: 574 },
                    data: expect.objectContaining({
                        status: 'OVERDUE',
                        loanAccountNumber: 'NFPL0000021',
                        finnauxApplicationNumber: 'APMUM00090'
                    })
                })
            );

            expect(updateLoanApplicationToBumchum).toHaveBeenCalledWith(
                expect.objectContaining({
                    user_id: 42,
                    id: 574,
                    updated_by_source: 'FINNAUX',
                    actual_status: 'OVERDUE',
                    approved_loan_amount: 8000.0,
                    loan_start_date: '2026-08-25',
                    loan_end_date: '2026-10-01',
                    loan_account_number: 'NFPL0000021',
                    extras: expect.objectContaining({
                        finnauxLoanId: 116,
                        loanStatus: 'Overdue',
                        currentOutstandingAmount: 6688.0,
                        finnaux_loan_details: SAMPLE_FINNAUX_RECORD
                    })
                })
            );
        });

        test('saves FinnauxLoanDetail even when no local LoanApplication matches', async () => {
            prisma.loanApplication.findUnique.mockResolvedValue(null);
            prisma.loanApplication.findFirst.mockResolvedValue(null);
            prisma.finnauxLoanDetail.findUnique.mockResolvedValue(null);
            prisma.finnauxLoanDetail.upsert.mockResolvedValue({ id: 2, finnauxLoanId: 116 });

            const result = await syncSingleFinnauxLoan(SAMPLE_FINNAUX_RECORD);

            expect(result.matched).toBe(false);
            expect(result.crmSynced).toBe(false);
            expect(prisma.finnauxLoanDetail.upsert).toHaveBeenCalled();
            expect(updateLoanApplicationToBumchum).not.toHaveBeenCalled();
        });
    });

    describe('syncAllFinnauxLoans', () => {
        test('fetches Active and Closed loans and aggregates results', async () => {
            const closedLoan = {
                ...SAMPLE_FINNAUX_RECORD,
                loanId: 117,
                crmLoanId: '575',
                loanStatus: 'Written-off',
                currentOutstandingAmount: 0,
                closureSettlementWriteOffDate: '2026-12-01'
            };

            fetchFinnauxLoanDetails
                .mockResolvedValueOnce([SAMPLE_FINNAUX_RECORD])
                .mockResolvedValueOnce([closedLoan]);

            prisma.loanApplication.findUnique
                .mockResolvedValueOnce({ id: 574, userId: 42, status: 'DISBUSTED' })
                .mockResolvedValueOnce({ id: 575, userId: 43, status: 'DISBUSTED' });
            prisma.finnauxLoanDetail.findUnique.mockResolvedValue(null);
            prisma.finnauxLoanDetail.upsert.mockResolvedValue({ id: 1 });
            prisma.loanApplication.update.mockImplementation(({ where, data }) =>
                Promise.resolve({ id: where.id, userId: 42, status: data.status })
            );
            prisma.finnauxIntegrationJob.updateMany.mockResolvedValue({ count: 1 });
            updateLoanApplicationToBumchum.mockResolvedValue(true);
            prisma.finnauxLoanDetail.update.mockResolvedValue({ id: 1 });

            const summary = await syncAllFinnauxLoans({ loanTypes: ['Active', 'Closed'] });

            expect(summary.totalFetched).toBe(2);
            expect(summary.syncedCount).toBe(2);
            expect(summary.crmSyncedCount).toBe(2);
            expect(summary.errors).toHaveLength(0);
        });
    });

    describe('verifyFinnauxWebhookAuth middleware', () => {
        const prevKey = process.env.FINNAUX_WEBHOOK_KEY;
        beforeAll(() => {
            process.env.FINNAUX_WEBHOOK_KEY = 'paromita$432';
        });
        afterAll(() => {
            process.env.FINNAUX_WEBHOOK_KEY = prevKey;
        });

        test('accepts x-api-key: Key paromita$432', () => {
            const req = { headers: { 'x-api-key': 'Key paromita$432' } };
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();

            verifyFinnauxWebhookAuth(req, res, next);
            expect(next).toHaveBeenCalled();
        });

        test('accepts Authorization: Key paromita$432', () => {
            const req = { headers: { authorization: 'Key paromita$432' } };
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();

            verifyFinnauxWebhookAuth(req, res, next);
            expect(next).toHaveBeenCalled();
        });

        test('rejects invalid key with 401', () => {
            const req = { headers: { 'x-api-key': 'Key wrong' } };
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();

            verifyFinnauxWebhookAuth(req, res, next);
            expect(next).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(401);
        });
    });

    describe('handleFinnauxLoanWebhook controller', () => {
        test('processes 19-field closure/write-off payload', async () => {
            const payload = {
                ...SAMPLE_FINNAUX_RECORD,
                loanStatus: 'Written-off',
                currentOutstandingAmount: 0,
                closureSettlementWriteOffDate: '2026-12-01'
            };

            prisma.loanApplication.findUnique.mockResolvedValue({
                id: 574,
                userId: 42,
                status: 'DISBUSTED'
            });
            prisma.finnauxLoanDetail.findUnique.mockResolvedValue(null);
            prisma.finnauxLoanDetail.upsert.mockResolvedValue({ id: 1, finnauxLoanId: 116 });
            prisma.loanApplication.update.mockResolvedValue({
                id: 574,
                userId: 42,
                status: 'WRITTEN_OFF'
            });
            prisma.finnauxIntegrationJob.updateMany.mockResolvedValue({ count: 1 });
            updateLoanApplicationToBumchum.mockResolvedValue(true);
            prisma.finnauxLoanDetail.update.mockResolvedValue({ id: 1 });

            const req = { body: payload };
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();

            await finnauxController.handleFinnauxLoanWebhook(req, res, next);

            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    data: expect.arrayContaining([
                        expect.objectContaining({
                            finnauxLoanId: 116,
                            mappedStatus: 'WRITTEN_OFF',
                            crmSynced: true
                        })
                    ])
                })
            );
        });

        test('rejects invalid loanStatus with BadRequestError', async () => {
            const req = {
                body: { ...SAMPLE_FINNAUX_RECORD, loanStatus: 'InvalidStatus' }
            };
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();

            await finnauxController.handleFinnauxLoanWebhook(req, res, next);
            expect(next).toHaveBeenCalledWith(expect.any(Error));
        });
    });
});
