jest.mock('axios');
jest.mock('../../../utils/prismaClient', () => ({
    userDocument: {
        findFirst: jest.fn()
    }
}));
jest.mock('../../../models/panModel', () => ({
    findByPanNumber: jest.fn(),
    findByUserId: jest.fn(),
    createPanRecord: jest.fn(),
    updatePanRecord: jest.fn()
}));
jest.mock('../../../models/aadhaarModel', () => ({
    findByUserId: jest.fn()
}));
jest.mock('../../../models/userModel', () => ({
    findUserById: jest.fn()
}));
jest.mock('../../../services/signzyService', () => ({
    getDigilockerDetails: jest.fn(),
    getDigilockerFiles: jest.fn()
}));
jest.mock('../../../services/documentService', () => ({
    uploadDocument: jest.fn()
}));

const axios = require('axios');
const prisma = require('../../../utils/prismaClient');
const PanModel = require('../../../models/panModel');
const UserModel = require('../../../models/userModel');
const signzyService = require('../../../services/signzyService');
const documentService = require('../../../services/documentService');
const ocrService = require('../../../services/ocrService');
const panService = require('../../../services/panService');

describe('DigiLocker PAN Fetch, OCR & Verification Tests', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('ocrService.sanitizePan validates AAAAA9999A format', () => {
        expect(ocrService.sanitizePan('nogps6763m')).toBe('NOGPS6763M');
        expect(ocrService.sanitizePan('12345ABCDE')).toBeNull();
    });

    test('saveVerifiedDigilockerPan fetches getDetails -> getFiles, uploads DIGILOCKER_PAN, extracts PAN, and marks verified', async () => {
        UserModel.findUserById.mockResolvedValue({
            id: 42,
            digilockerRequestId: '6523d076a92cfa002cbb559c'
        });

        signzyService.getDigilockerDetails.mockResolvedValue({
            files: [
                { doctype: 'ADHAR', issuerid: 'in.gov.uidai', id: 'in.gov.uidai-ADHAR-123' },
                { doctype: 'PANCR', issuerid: 'in.gov.pan', id: 'in.gov.pan-PANCR-NOGPS6763M' }
            ]
        });

        signzyService.getDigilockerFiles.mockResolvedValue({
            files: [
                {
                    id: 'in.gov.pan-PANCR-NOGPS6763M',
                    file: {
                        pdf: 'https://example.com/pan.pdf',
                        xml: 'https://example.com/pan.xml'
                    }
                }
            ]
        });

        axios.get
            .mockResolvedValueOnce({ data: Buffer.from('%PDF-1.4 fake') })
            .mockResolvedValueOnce({ data: '<PANCard><PanNumber>NOGPS6763M</PanNumber></PANCard>' });

        prisma.userDocument.findFirst.mockResolvedValue(null);
        documentService.uploadDocument.mockResolvedValue({ id: 99, docType: 'DIGILOCKER_PAN' });
        jest.spyOn(ocrService, 'extractPan').mockResolvedValue({
            pan_number: 'NOGPS6763M',
            name: 'Test User',
            dob: null,
            father_name: null
        });

        PanModel.findByPanNumber.mockResolvedValue(null);
        PanModel.findByUserId.mockResolvedValue(null);
        PanModel.createPanRecord.mockResolvedValue({ id: 10, panNumber: 'NOGPS6763M', verified: true });

        const result = await panService.saveVerifiedDigilockerPan(42, null, '********9012');

        expect(signzyService.getDigilockerDetails).toHaveBeenCalledWith('6523d076a92cfa002cbb559c');
        expect(signzyService.getDigilockerFiles).toHaveBeenCalledWith('6523d076a92cfa002cbb559c', ['in.gov.pan-PANCR-NOGPS6763M']);
        expect(documentService.uploadDocument).toHaveBeenCalledWith(
            42,
            expect.objectContaining({ originalname: 'DIGILOCKER_PAN.pdf', mimetype: 'application/pdf' }),
            'DIGILOCKER_PAN',
            prisma
        );
        expect(PanModel.createPanRecord).toHaveBeenCalledWith(
            42,
            expect.objectContaining({
                panNumber: 'NOGPS6763M',
                verified: true,
                aadhaar_linked: true,
                masked_aadhaar: '********9012'
            })
        );
        expect(result).toEqual(
            expect.objectContaining({
                saved: true,
                panNumber: 'NOGPS6763M',
                verified: true,
                documentSaved: true
            })
        );
    });

    test('saveVerifiedDigilockerPan returns PAN_NOT_LINKED gracefully if PANCR missing', async () => {
        UserModel.findUserById.mockResolvedValue({ id: 42, digilockerRequestId: 'req-1' });
        signzyService.getDigilockerDetails.mockResolvedValue({
            files: [{ doctype: 'ADHAR', issuerid: 'in.gov.uidai', id: 'in.gov.uidai-ADHAR-123' }]
        });

        const result = await panService.saveVerifiedDigilockerPan(42);

        expect(result).toEqual({ saved: false, reason: 'PAN_NOT_LINKED' });
        expect(signzyService.getDigilockerFiles).not.toHaveBeenCalled();
    });
});
