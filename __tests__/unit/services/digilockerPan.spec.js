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
    findUserById: jest.fn(),
    updateUser: jest.fn()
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

    test('saveVerifiedDigilockerPan updates user name, dob, gender when all three are present', async () => {
        UserModel.findUserById.mockResolvedValue({
            id: 42,
            digilockerRequestId: 'req-pan-profile'
        });

        signzyService.getDigilockerDetails.mockResolvedValue({
            userDetails: { name: 'RAHUL SHARMA', dob: '15-08-1995', gender: 'M' },
            files: [{ doctype: 'PANCR', issuerid: 'in.gov.pan', id: 'in.gov.pan-PANCR-NOGPS6763M' }]
        });

        signzyService.getDigilockerFiles.mockResolvedValue({
            files: [{ id: 'in.gov.pan-PANCR-NOGPS6763M', file: { pdf: null, xml: null } }]
        });

        PanModel.findByPanNumber.mockResolvedValue(null);
        PanModel.findByUserId.mockResolvedValue(null);
        PanModel.createPanRecord.mockResolvedValue({ id: 10, panNumber: 'NOGPS6763M', verified: true });

        const result = await panService.saveVerifiedDigilockerPan(42);

        expect(result.saved).toBe(true);
        expect(UserModel.updateUser).toHaveBeenCalledWith(42, {
            name: 'RAHUL SHARMA',
            dob: new Date('1995-08-15T00:00:00.000Z'),
            gender: 'MALE'
        });
    });

    test('saveVerifiedDigilockerPan does NOT update user if any of name, dob, or gender is missing', async () => {
        UserModel.findUserById.mockResolvedValue({
            id: 42,
            digilockerRequestId: 'req-pan-partial'
        });

        signzyService.getDigilockerDetails.mockResolvedValue({
            userDetails: { name: 'RAHUL SHARMA', dob: '15-08-1995', gender: '' },
            files: [{ doctype: 'PANCR', issuerid: 'in.gov.pan', id: 'in.gov.pan-PANCR-NOGPS6763M' }]
        });

        signzyService.getDigilockerFiles.mockResolvedValue({
            files: [{ id: 'in.gov.pan-PANCR-NOGPS6763M', file: { pdf: null, xml: null } }]
        });

        PanModel.findByPanNumber.mockResolvedValue(null);
        PanModel.findByUserId.mockResolvedValue(null);
        PanModel.createPanRecord.mockResolvedValue({ id: 10, panNumber: 'NOGPS6763M', verified: true });

        const result = await panService.saveVerifiedDigilockerPan(42);

        expect(result.saved).toBe(true);
        expect(UserModel.updateUser).not.toHaveBeenCalled();
    });

    test('saveVerifiedDigilockerPan still saves PAN and user profile if getDigilockerFiles times out', async () => {
        UserModel.findUserById.mockResolvedValue({
            id: 71077,
            digilockerRequestId: '6b2a16ec93de00c83f2360b4'
        });

        signzyService.getDigilockerDetails.mockResolvedValue({
            userDetails: { name: 'Monika', dob: '19/06/2001', gender: 'F' },
            files: [{ doctype: 'PANCR', issuerid: 'in.gov.pan', id: 'in.gov.pan-PANCR-GCOPM0861B' }]
        });

        signzyService.getDigilockerFiles.mockRejectedValue(new Error('Unable to fetch DigiLocker files at this time'));

        PanModel.findByPanNumber.mockResolvedValue(null);
        PanModel.findByUserId.mockResolvedValue(null);
        PanModel.createPanRecord.mockResolvedValue({ id: 11, panNumber: 'GCOPM0861B', verified: true });

        const result = await panService.saveVerifiedDigilockerPan(71077, null, 'xxxxxxxx9394');

        expect(result).toEqual(
            expect.objectContaining({
                saved: true,
                panNumber: 'GCOPM0861B',
                verified: true,
                documentSaved: false
            })
        );
        expect(PanModel.createPanRecord).toHaveBeenCalledWith(
            71077,
            expect.objectContaining({
                panNumber: 'GCOPM0861B',
                verified: true,
                aadhaar_linked: true,
                masked_aadhaar: 'xxxxxxxx9394'
            })
        );
        expect(UserModel.updateUser).toHaveBeenCalledWith(71077, {
            name: 'Monika',
            dob: new Date('2001-06-19T00:00:00.000Z'),
            gender: 'FEMALE'
        });
    });
});
