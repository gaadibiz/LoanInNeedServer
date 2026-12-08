const {
    mapLoanStatus,
    normalizeFinnauxLoanRecord,
    syncSingleFinnauxLoan,
    syncAllFinnauxLoans
} = require('../../services/finnauxLoanSyncService');
const { handleFinnauxWebhook } = require('../../controllers/finnauxController');
const prisma = require('../../utils/prismaClient');
const loanService = require('../../services/loanService');
const finnauxApiClient = require('../../services/finnauxApiClient');

jest.mock('../../utils/prismaClient', () => ({
    loanApplication: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn()
    },
    finnauxIntegrationJob: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn()
    },
    finnauxSyncLog: {
        create: jest.fn()
    },
    loan: {
        findFirst: jest.fn(),
        update: jest.fn(),
        create: jest.fn()
    },
    user: {
        findFirst: jest.fn()
    }
}));

jest.mock('../../services/loanService', () => ({
    updateLoanApplicationToBumchum: jest.fn()
}));

jest.mock('../../services/finnauxApiClient', () => ({
    fetchFinnauxLoanDetails: jest.fn(),
    sendApplicationToFinnaux: jest.fn()
}));

describe('Finnaux Loan Details Sync & 19-Field Webhook Tests', () => {
    const sample19FieldRecord = {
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

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('mapLoanStatus for 6 Finnaux statuses', () => {
        it.each([
            ['Live', 'IN_PROGRESS'],
            ['Overdue', 'IN_PROGRESS'],
            ['Partially Paid', 'IN_PROGRESS'],
            ['Closed', 'CLOSED'],
            ['Settled', 'CLOSED'],
            ['Written-off', 'CLOSED']
        ])('maps "%s" -> "%s"', (input, expected) => {
            expect(mapLoanStatus(input)).toBe(expected);
        });
    });

    describe('normalizeFinnauxLoanRecord', () => {
        it('extracts all 19 fields accurately', () => {
            const normalized = normalizeFinnauxLoanRecord(sample19FieldRecord);
            expect(normalized).toEqual({
                finnauxLoanId: 116,
                applicationNumber: 'APMUM00090',
                loanNumber: 'NFPL0000021',
                crmLoanId: 574,
                loanDate: '2026-08-25',
                dueDate: '2026-10-01',
                loanAmount: 8000,
                productName: 'PAY DAY LOAN',
                interestAmountAsOnDate: 2812,
                overdueInterest: 3876,
                netPayableAmount: 14688,
                lastReceiptAmount: 2000,
                lastReceiptDate: '2026-11-02',
                totalAmountReceived: 8000,
                currentOutstandingAmount: 6688,
                loanStatus: 'Overdue',
                cifNumber: 'CIF0000000115',
                closureSettlementWriteOffDate: null,
                agreementInterest: 2812
            });
        });
    });

    describe('syncSingleFinnauxLoan', () => {
        it('updates DB and pushes all 19 fields to landmark_erp_api (Bumchum CRM)', async () => {
            const mockApp = {
                id: 574,
                userId: 99,
                loanAccountNumber: 'NFPL0000021',
                finnauxApplicationNumber: 'APMUM00090',
                status: 'PENDING',
                loanAmount: 10000
            };

            prisma.loanApplication.findUnique.mockResolvedValue(mockApp);
            prisma.loanApplication.update.mockResolvedValue({ ...mockApp, finnauxLoanAmount: 8000, updatedAt: new Date() });
            prisma.finnauxIntegrationJob.findUnique.mockResolvedValue({ applicationId: 574, rawResponse: {} });
            prisma.finnauxIntegrationJob.update.mockResolvedValue({});
            prisma.finnauxSyncLog.create.mockResolvedValue({ id: 1 });
            loanService.updateLoanApplicationToBumchum.mockResolvedValue();

            const result = await syncSingleFinnauxLoan(sample19FieldRecord);

            const updateData = prisma.loanApplication.update.mock.calls[0][0].data;
            expect(updateData).toEqual(
                expect.objectContaining({
                    finnauxLoanId: 116,
                    finnauxLoanAmount: 8000,
                    finnauxLoanStatus: 'Overdue',
                    finnauxMappedStatus: 'IN_PROGRESS',
                    finnauxLastSyncSource: 'FINNAUX_SYNC_API'
                })
            );
            expect(updateData.loanAmount).toBeUndefined();
            expect(updateData.status).toBeUndefined();
            expect(prisma.finnauxSyncLog.create).toHaveBeenCalled();

            expect(result).toEqual(
                expect.objectContaining({
                    status: 'synced',
                    applicationId: 574,
                    finnauxLoanId: 116,
                    loanStatus: 'Overdue',
                    mappedStatus: 'IN_PROGRESS',
                    crmSynced: true
                })
            );

            expect(loanService.updateLoanApplicationToBumchum).toHaveBeenCalledWith(
                expect.objectContaining({
                    user_id: 99,
                    id: 574,
                    crm_loan_id: 574,
                    finnaux_loan_id: 116,
                    updated_by_source: 'FINNAUX',
                    sync_source: 'FINNAUX_SYNC_API',
                    initial_loan_amount: 10000,
                    finnaux_loan_amount: 8000,
                    loan_amount: 8000,
                    loan_number: 'NFPL0000021',
                    finnaux_application_number: 'APMUM00090',
                    product_name: 'PAY DAY LOAN',
                    cif_number: 'CIF0000000115',
                    agreement_interest: 2812,
                    loan_status: 'Overdue',
                    actual_status: 'IN_PROGRESS',
                    net_payable_amount: 14688,
                    current_outstanding_amount: 6688
                })
            );
        });

        it('returns unmatched when no local LoanApplication or crmLoanId exists', async () => {
            prisma.loanApplication.findUnique.mockResolvedValue(null);
            prisma.loanApplication.findFirst.mockResolvedValue(null);
            prisma.finnauxIntegrationJob.findFirst.mockResolvedValue(null);

            const result = await syncSingleFinnauxLoan({
                ...sample19FieldRecord,
                crmLoanId: null
            });

            expect(result.status).toBe('unmatched');
            expect(loanService.updateLoanApplicationToBumchum).not.toHaveBeenCalled();
        });
    });

    describe('syncAllFinnauxLoans', () => {
        it('fetches both Active and Closed loans and aggregates results', async () => {
            finnauxApiClient.fetchFinnauxLoanDetails
                .mockResolvedValueOnce({ success: true, data: [sample19FieldRecord] })
                .mockResolvedValueOnce({
                    success: true,
                    data: [
                        {
                            ...sample19FieldRecord,
                            loanId: 117,
                            crmLoanId: '575',
                            loanStatus: 'Written-off',
                            currentOutstandingAmount: 0,
                            closureSettlementWriteOffDate: '2026-11-30'
                        }
                    ]
                });

            prisma.loanApplication.findUnique.mockImplementation(async ({ where }) => ({
                id: where.id,
                userId: 100,
                status: 'IN_PROGRESS',
                loanAmount: 8000
            }));
            prisma.loanApplication.update.mockImplementation(async ({ where, data }) => ({
                id: where.id,
                userId: 100,
                ...data
            }));
            prisma.finnauxIntegrationJob.findUnique.mockResolvedValue(null);
            prisma.loan.findFirst.mockResolvedValue(null);
            loanService.updateLoanApplicationToBumchum.mockResolvedValue();

            const summary = await syncAllFinnauxLoans();

            expect(finnauxApiClient.fetchFinnauxLoanDetails).toHaveBeenCalledTimes(2);
            expect(finnauxApiClient.fetchFinnauxLoanDetails).toHaveBeenNthCalledWith(1, {
                LoanType: 'Active',
                LoanId: 0,
                ToDate: ''
            });
            expect(finnauxApiClient.fetchFinnauxLoanDetails).toHaveBeenNthCalledWith(2, {
                LoanType: 'Closed',
                LoanId: 0,
                ToDate: ''
            });
            expect(summary.totalFetched).toBe(2);
            expect(summary.syncedCount).toBe(2);
            expect(summary.failedCount).toBe(0);
        });
    });

    describe('handleFinnauxWebhook with 19-field closure/write-off payload', () => {
        it('accepts crmLoanId and Written-off status on loan.closure event', async () => {
            const mockApp = {
                id: 574,
                userId: 99,
                loanAccountNumber: 'NFPL0000021',
                finnauxApplicationNumber: 'APMUM00090',
                status: 'IN_PROGRESS',
                loanAmount: 8000,
                user: { id: 99, name: 'Test User' }
            };

            prisma.loanApplication.findUnique.mockResolvedValue(mockApp);
            prisma.loanApplication.update.mockResolvedValue({
                ...mockApp,
                finnauxMappedStatus: 'CLOSED',
                finnauxLoanStatus: 'Written-off',
                updatedAt: new Date()
            });
            prisma.finnauxIntegrationJob.findUnique.mockResolvedValue({ applicationId: 574 });
            prisma.finnauxIntegrationJob.update.mockResolvedValue({});
            prisma.finnauxSyncLog.create.mockResolvedValue({ id: 3 });
            loanService.updateLoanApplicationToBumchum.mockResolvedValue();

            const req = {
                headers: {},
                body: {
                    event: 'loan.closure',
                    ...sample19FieldRecord,
                    loanStatus: 'Written-off',
                    currentOutstandingAmount: 0,
                    closureSettlementWriteOffDate: '2026-11-30'
                }
            };
            const res = {
                status: jest.fn().mockReturnThis(),
                json: jest.fn().mockReturnThis()
            };

            await handleFinnauxWebhook(req, res);

            expect(prisma.loanApplication.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: 574 },
                    data: expect.objectContaining({
                        finnauxMappedStatus: 'CLOSED',
                        finnauxLoanStatus: 'Written-off'
                    })
                })
            );
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    event: 'loan.closure',
                    data: expect.objectContaining({
                        applicationId: 574,
                        status: 'CLOSED',
                        rawLoanStatus: 'Written-off'
                    })
                })
            );
        });
    });
});
