const mockTx = {};

jest.mock('../../../utils/prismaClient', () => ({
  $transaction: jest.fn(async (cb) => cb(mockTx)),
  userDocument: { findFirst: jest.fn() },
}));

jest.mock('../../../models/aadhaarModel', () => ({
  findByUserId: jest.fn(),
  saveEAadhaarDetails: jest.fn(),
}));

jest.mock('../../../models/adressModel', () => ({
  upsertAddress: jest.fn(),
}));

jest.mock('../../../models/userModel', () => ({
  findUserById: jest.fn(),
  updateUser: jest.fn(),
}));

jest.mock('../../../services/signzyService', () => ({
  getEAadhaarDetails: jest.fn(),
}));

jest.mock('../../../services/documentService', () => ({
  uploadDocument: jest.fn(),
}));

jest.mock('../../../services/loanService', () => ({
  checkAndPushBumchumIfReady: jest.fn().mockResolvedValue(undefined),
}));

const prisma = require('../../../utils/prismaClient');
const UserModel = require('../../../models/userModel');
const AadhaarModel = require('../../../models/aadhaarModel');
const signzyService = require('../../../services/signzyService');
const aadharService = require('../../../services/aadharService');

describe('DigiLocker Aadhaar handleDigilockerCallback User Profile Update Tests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation(async (cb) => cb(mockTx));
    UserModel.findUserById.mockResolvedValue({
      id: 77,
      digilockerRequestId: 'req-aadhaar-1',
    });
    AadhaarModel.findByUserId.mockResolvedValue(null);
    AadhaarModel.saveEAadhaarDetails.mockResolvedValue({});
  });

  test('updates user name, dob, gender along with digilockerStatus when all three are present', async () => {
    signzyService.getEAadhaarDetails.mockResolvedValue({
      uid: '********1234',
      name: 'Priya Verma',
      dob: '1998-03-21',
      gender: 'F',
      splitAddress: {},
    });

    const result = await aadharService.handleDigilockerCallback(77, 'success');

    expect(result.saved).toBe(true);
    expect(UserModel.updateUser).toHaveBeenCalledWith(
      77,
      {
        digilockerStatus: 'CONSENT_COMPLETED',
        name: 'Priya Verma',
        dob: new Date('1998-03-21T00:00:00.000Z'),
        gender: 'FEMALE',
      },
      mockTx
    );
  });

  test('only updates digilockerStatus when any of name, dob, or gender is missing', async () => {
    signzyService.getEAadhaarDetails.mockResolvedValue({
      uid: '********1234',
      name: 'Priya Verma',
      dob: null,
      gender: 'F',
      splitAddress: {},
    });

    const result = await aadharService.handleDigilockerCallback(77, 'success');

    expect(result.saved).toBe(true);
    expect(UserModel.updateUser).toHaveBeenCalledWith(
      77,
      { digilockerStatus: 'CONSENT_COMPLETED' },
      mockTx
    );
  });
});
