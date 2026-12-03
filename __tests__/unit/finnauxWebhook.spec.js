const { verifyWebhookAuth } = require('../../middleware/apiKeyAuth');
const { handleFinnauxWebhook } = require('../../controllers/finnauxController');
const prisma = require('../../utils/prismaClient');
const loanService = require('../../services/loanService');

jest.mock('../../utils/prismaClient', () => ({
    loanApplication: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
    },
    finnauxIntegrationJob: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
    },
    loan: {
        findFirst: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
    },
    user: {
        findFirst: jest.fn(),
    }
}));

jest.mock('../../services/loanService', () => ({
    updateLoanApplicationToBumchum: jest.fn(),
}));

describe('Finnaux Webhook Integration Tests', () => {
    let mockReq;
    let mockRes;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.EXPORT_API_KEY = 'test-export-key';
        process.env.FINNAUX_API_KEY = 'test-finnaux-key';

        mockRes = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn().mockReturnThis(),
        };
    });

    describe('verifyWebhookAuth middleware', () => {
        it('should accept valid x-api-key header', () => {
            const req = {
                headers: { 'x-api-key': 'test-export-key' },
            };
            const next = jest.fn();
            verifyWebhookAuth(req, {}, next);
            expect(next).toHaveBeenCalled();
        });

        it('should accept valid Authorization: Key header', () => {
            const req = {
                headers: { authorization: 'Key test-export-key' },
            };
            const next = jest.fn();
            verifyWebhookAuth(req, {}, next);
            expect(next).toHaveBeenCalled();
        });

        it('should accept valid x-api-key header with "Key " prefix', () => {
            const req = {
                headers: { 'x-api-key': 'Key test-export-key' },
            };
            const next = jest.fn();
            verifyWebhookAuth(req, {}, next);
            expect(next).toHaveBeenCalled();
        });

        it('should reject invalid or missing key', () => {
            const req = {
                headers: { 'x-api-key': 'wrong-key' },
            };
            const next = jest.fn();
            expect(() => verifyWebhookAuth(req, {}, next)).toThrow('Unauthorized');
            expect(next).not.toHaveBeenCalled();
        });
    });

    describe('handleFinnauxWebhook controller', () => {
        const mockApp = {
            id: 101,
            userId: 55,
            loanAccountNumber: null,
            finnauxApplicationNumber: null,
            status: 'PENDING',
            loanAmount: 15000,
            user: { id: 55, name: 'John Doe', phone: '9876543210' },
        };

        it('should process loan.create event successfully', async () => {
            mockReq = {
                headers: {},
                body: {
                    event: 'loan.create',
                    applicationId: 101,
                    finnauxApplicationNumber: 'FIN-APP-1234',
                    loanNumber: 'LN-2026-001',
                    loanDate: '2026-11-05',
                    dueDate: '2026-12-05',
                    loanAmount: 15000,
                    productType: 'Payday',
                    interestAmountAsOnDate: 0,
                    overdueInterest: 0,
                    netPayableAmount: 16500,
                    currentOutstandingAmount: 16500,
                    loanStatus: 'APPROVED',
                    amountPending: 16500,
                    amountPaid: 0,
                    repayAction: 'https://payment.loaninneed.com/pay/LN-2026-001'
                }
            };

            prisma.loanApplication.findUnique.mockResolvedValue(mockApp);
            prisma.loanApplication.update.mockResolvedValue({
                ...mockApp,
                status: 'APPROVED',
                loanAccountNumber: 'LN-2026-001',
                finnauxApplicationNumber: 'FIN-APP-1234',
                updatedAt: new Date()
            });
            prisma.finnauxIntegrationJob.findUnique.mockResolvedValue({ applicationId: 101 });
            prisma.finnauxIntegrationJob.update.mockResolvedValue({});
            prisma.loan.findFirst.mockResolvedValue(null);
            prisma.loan.create.mockResolvedValue({ id: 1 });

            await handleFinnauxWebhook(mockReq, mockRes);

            expect(prisma.loanApplication.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: 101 },
                    data: expect.objectContaining({
                        loanAccountNumber: 'LN-2026-001',
                        finnauxApplicationNumber: 'FIN-APP-1234',
                        status: 'APPROVED',
                    })
                })
            );

            expect(mockRes.status).toHaveBeenCalledWith(200);
            expect(mockRes.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    event: 'loan.create',
                    data: expect.objectContaining({
                        applicationId: 101,
                        loanAccountNumber: 'LN-2026-001',
                        status: 'APPROVED'
                    })
                })
            );
        });

        it('should process loan.update event with status DISBURSED mapping to DISBUSTED', async () => {
            mockReq = {
                headers: {},
                body: {
                    event: 'loan.update',
                    applicationId: 101,
                    loanNumber: 'LN-2026-001',
                    loanStatus: 'DISBURSED',
                    interestAmountAsOnDate: 120.5,
                    overdueInterest: 0,
                    netPayableAmount: 16620.5,
                    currentOutstandingAmount: 16620.5,
                    reason: 'Disbursed to bank account'
                }
            };

            prisma.loanApplication.findUnique.mockResolvedValue(mockApp);
            prisma.loanApplication.update.mockResolvedValue({
                ...mockApp,
                status: 'DISBUSTED',
                updatedAt: new Date()
            });
            prisma.finnauxIntegrationJob.findUnique.mockResolvedValue(null);
            prisma.loan.findFirst.mockResolvedValue(null);

            await handleFinnauxWebhook(mockReq, mockRes);

            expect(prisma.loanApplication.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: 101 },
                    data: expect.objectContaining({
                        status: 'DISBUSTED',
                        reason: 'Disbursed to bank account'
                    })
                })
            );
            expect(mockRes.status).toHaveBeenCalledWith(200);
        });

        it('should process payment.update event successfully', async () => {
            mockReq = {
                headers: {},
                body: {
                    event: 'payment.update',
                    applicationId: 101,
                    loanNumber: 'LN-2026-001',
                    lastReceiptAmount: 5000,
                    lastReceiptDate: '2026-11-15T10:00:00Z',
                    totalAmountReceived: 5000,
                    currentOutstandingAmount: 11500,
                    amountPaid: 5000,
                    amountPending: 11500,
                    loanStatus: 'ACTIVE'
                }
            };

            prisma.loanApplication.findUnique.mockResolvedValue(mockApp);
            prisma.loanApplication.update.mockResolvedValue({
                ...mockApp,
                status: 'IN_PROGRESS', // ACTIVE maps to IN_PROGRESS
                updatedAt: new Date()
            });
            prisma.finnauxIntegrationJob.findUnique.mockResolvedValue(null);
            prisma.loan.findFirst.mockResolvedValue(null);

            await handleFinnauxWebhook(mockReq, mockRes);

            expect(mockRes.status).toHaveBeenCalledWith(200);
            expect(mockRes.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    event: 'payment.update',
                    data: expect.objectContaining({
                        currentOutstandingAmount: 11500,
                        amountPaid: 5000
                    })
                })
            );
        });

        it('should reject unsupported event with 400', async () => {
            mockReq = {
                headers: {},
                body: {
                    event: 'unsupported.event',
                    applicationId: 101
                }
            };

            await expect(handleFinnauxWebhook(mockReq, mockRes)).rejects.toThrow('Invalid event');
        });
    });
});
