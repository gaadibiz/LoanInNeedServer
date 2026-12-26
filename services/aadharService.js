const prisma = require('../utils/prismaClient');
const { Prisma } = require('@prisma/client');
const AadhaarModel = require('../models/aadhaarModel');
const AddressModel = require('../models/adressModel');
const UserModel = require('../models/userModel');
const signzyService = require('./signzyService');
const documentService = require('./documentService');
const logger = require('../utils/logger');
const { BadRequestError, NotFoundError } = require('../GlobalExceptionHandler/exception');
const { extractVerifiedUserProfile } = require('../utils/digilockerProfileHelper');

const decodeProviderFile = (value) => {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;

  const encoded = String(value).replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;

  return Buffer.from(encoded, 'base64');
};

const uploadDigilockerDocument = async (userId, tx, { value, docType, filename, mimetype }) => {

  const buffer = decodeProviderFile(value);
  if (!buffer) return null;

  const existing = await tx.userDocument.findFirst({
    where: {
      userId: Number(userId),
      docType,
      fileName: filename,
    },
  });
  console.log("existing", existing)
  if (existing) return existing;

  return documentService.uploadDocument(userId, {
    buffer,
    originalname: filename,
    mimetype,
    size: buffer.length,
  }, docType, tx);
};

class AadhaarService {

  /**
   * Mask Aadhaar number - shows only last 4 digits
   * Example: 1234 5678 9012 -> ********9012
   */
  maskAadhaar(aadhaar) {
    return aadhaar.replace(/.(?=....)/g, "*");
  }

  /**
   * Validate Aadhaar number format
   * Format: Must be 12 digits starting with 2-9
   */
  validateAadhaarFormat(aadhaar) {
    const regex = /^[2-9]{1}[0-9]{11}$/;
    return regex.test(aadhaar);
  }

  /**
   * Submit Aadhaar number - creates or updates record
   */
  async submitAadhaar(userId, number) {
    if (!number) throw new BadRequestError("Aadhaar number is required");

    // Remove spaces if any
    const cleanedNumber = number.toString().replace(/\s/g, '');

    if (!this.validateAadhaarFormat(cleanedNumber)) {
      throw new BadRequestError("Invalid Aadhaar number format. Must be 12 digits starting with 2-9");
    }

    // Do not mask the Aadhaar before storing as per new requirement
    const finalAadhaar = cleanedNumber;

    return prisma.$transaction(async (tx) => {
      const existing = await AadhaarModel.findByUserId(userId, tx);

      if (existing) {
        // Update existing record — try to update with real number
        try {
          return await AadhaarModel.updateAadhaarRecord(userId, {
            aadhaarNumber: finalAadhaar
          }, tx);
        } catch (err) {
          if (err.code === 'P2002') {
            throw new BadRequestError("This Aadhaar number is already registered with another account.");
          }
          throw err;
        }
      }

      // Create new record
      try {
        return await AadhaarModel.createAadhaarRecord(userId, finalAadhaar, tx);
      } catch (err) {
        if (err.code === 'P2002') {
          throw new BadRequestError("This Aadhaar number is already registered with another account.");
        }
        throw err;
      }
    });
  }

  /**
   * Get Aadhaar verification status
   */
  async getAadhaarStatus(userId) {
    const record = await AadhaarModel.findByUserId(userId);
    if (!record) throw new NotFoundError("Aadhaar not submitted");

    return {
      aadhaarNumber: record.aadhaarNumber, // already masked in DB
      verified: record.verified,
      verifiedAt: record.verifiedAt,
      submittedAt: record.createdAt || null
    };
  }

  /**
   * Verify Aadhaar - typically called by admin/automated system
   */
  async verifyAadhaar(userId) {
    return prisma.$transaction(async (tx) => {
      const existing = await AadhaarModel.findByUserId(userId, tx);
      if (!existing) throw new NotFoundError("Aadhaar record not found");

      const updated = await AadhaarModel.verifyAadhaar(userId, tx);
      return { message: "Aadhaar verified successfully", updated };
    });
  }

  /**
   * Get full Aadhaar details (admin only)
   */
  async getAadhaarDetails(userId) {
    const data = await AadhaarModel.findByUserId(userId);
    if (!data) throw new NotFoundError("Aadhaar record not found");
    return data;
  }

  /**
   * Generate a Digilocker consent URL via Signzy and record the requestId
   * against the user so the frontend can later resolve it after redirect.
   * @param {number} userId
   * @param {string} [aadhaarNumber] - Optional in Digilocker 2.0 flow
   * @param {Object} [options]
   */
  async requestDigilockerUrl(userId, aadhaarNumber, options = {}) {
    // As in the earlier flow: when the user typed an Aadhaar number, validate it and keep it,
    // because Digilocker only returns a masked uid.
    let cleanedNumber = null;
    if (aadhaarNumber) {
      cleanedNumber = aadhaarNumber.toString().replace(/\s/g, '');
      if (!this.validateAadhaarFormat(cleanedNumber)) {
        throw new BadRequestError("Invalid Aadhaar number format. Must be 12 digits starting with 2-9");
      }
      const existingAadhaar = await AadhaarModel.findByAadhaarNumber(cleanedNumber);
      if (existingAadhaar && existingAadhaar.userId !== userId) {
        throw new BadRequestError("This Aadhaar number is already registered with another account.");
      }
    }

    let digilockerDetails = await signzyService.createDigilockerUrl(userId, options);
    await UserModel.updateUser(userId, {
      digilockerRequestId: digilockerDetails.requestId,
      digilockerStatus: 'URL_CREATED',
      panDigilocker: Prisma.DbNull,
      aadhaarDigilocker: Prisma.DbNull,
    });

    let aadhaarDetails = await AadhaarModel.findByUserId(userId);
    try {
      if (aadhaarDetails) {
        const isSameVerifiedAadhaar =
          Boolean(aadhaarDetails.verified && aadhaarDetails.eAadhaarFetchedAt) &&
          (!cleanedNumber || cleanedNumber === aadhaarDetails.aadhaarNumber);

        await AadhaarModel.updateAadhaarRecord(userId, {
          aadhaarNumber: cleanedNumber || aadhaarDetails.aadhaarNumber,
          verified: isSameVerifiedAadhaar ? true : false,
          verifiedAt: isSameVerifiedAadhaar ? aadhaarDetails.verifiedAt : null,
        });
      } else if (cleanedNumber) {
        await AadhaarModel.createAadhaarRecord(userId, cleanedNumber);
      }
    } catch (err) {
      if (err.code === 'P2002') {
        await this.persistAadhaarDigilocker(user.id, {
          saved: false,
          verified: false,
          aadhaarNumber: resolvedSavedNumber,
          maskedAadharNumber,
          documentSaved: false,
          reason: 'AADHAAR_ALREADY_REGISTERED',
          message: 'This Aadhaar number is already registered with another account.',
          requestId,
        });
        throw new BadRequestError("This Aadhaar number is already registered with another account.");
      }
      await this.persistAadhaarDigilocker(user.id, {
        saved: false,
        verified: false,
        aadhaarNumber: resolvedSavedNumber,
        maskedAadharNumber,
        documentSaved: false,
        reason: 'AADHAAR_SAVE_FAILED',
        message: err?.message || 'Failed to save Aadhaar details.',
        requestId,
      });
      throw err;
    }

    await prisma.panVerification.updateMany({
      where: { userId },
      data: { verified: false, verifiedAt: null },
    });
    logger.info(`[DIGILOCKER] URL created for user ${userId}, requestId=${digilockerDetails.requestId}`);

    return digilockerDetails;
  }



  async persistAadhaarDigilocker(userId, data, client = prisma) {
    try {
      await UserModel.updateUser(
        userId,
        {
          aadhaarDigilocker: {
            ...data,
            updatedAt: new Date().toISOString(),
          },
        },
        client
      );
    } catch (err) {
      logger.warn(`[DIGILOCKER AADHAAR] Failed to save User.aadhaarDigilocker for user ${userId}: ${err.message}`);
    }
  }

  /**
   * Called once the user is back from the Digilocker consent flow: look up
   * the requestId already stored on this user, fetch the e-Aadhaar via
   * Signzy, and persist it.
   */
  async handleDigilockerCallback(userId, status, aadhaarNumber = null) {
    let requestId = (await UserModel.findUserById(userId))?.digilockerRequestId;
    if (!requestId) throw new BadRequestError('requestId is required');

    const user = await UserModel.findUserById(userId);
    if (!user) throw new NotFoundError(`No user found for Digilocker requestId ${requestId}`);

    const cleanInputAadhaar = aadhaarNumber ? String(aadhaarNumber).replace(/\s/g, '') : null;

    if (status !== 'success') {
      await UserModel.updateUser(user.id, { digilockerStatus: 'CONSENT_FAILED' });
      await this.persistAadhaarDigilocker(user.id, {
        saved: false,
        verified: false,
        aadhaarNumber: cleanInputAadhaar,
        maskedAadharNumber: null,
        documentSaved: false,
        reason: 'CONSENT_FAILED',
        message: 'DigiLocker consent was not completed.',
        requestId,
      });
      logger.warn(`[DIGILOCKER] Consent not completed for user ${user.id}, requestId=${requestId}`);
      return { userId: user.id, saved: false };
    }

    let eAadhaar;
    try {
      eAadhaar = await signzyService.getEAadhaarDetails(requestId);
    } catch (err) {
      const existingAadhaar = await AadhaarModel.findByUserId(user.id);
      const isSameVerifiedAadhaar =
        Boolean(existingAadhaar?.verified && existingAadhaar?.eAadhaarFetchedAt) &&
        (!cleanInputAadhaar || cleanInputAadhaar === existingAadhaar.aadhaarNumber);

      if (isSameVerifiedAadhaar) {
        await this.persistAadhaarDigilocker(user.id, {
          saved: true,
          verified: true,
          aadhaarNumber: existingAadhaar.aadhaarNumber,
          maskedAadharNumber: existingAadhaar.maskedAadharNumber || null,
          documentSaved: false,
          reason: 'RETRY_FETCH_FAILED_PRESERVED',
          message: err?.message || 'e-Aadhaar fetch failed on retry; previously verified Aadhaar preserved.',
          requestId,
        });
        logger.warn(`[DIGILOCKER] Get e-Aadhaar failed on retry for user ${user.id}, keeping previously verified Aadhaar (${existingAadhaar.aadhaarNumber}): ${err.message}`);
        return {
          userId: user.id,
          saved: true,
          maskedAadharNumber: existingAadhaar.maskedAadharNumber || null,
        };
      }

      await UserModel.updateUser(user.id, { digilockerStatus: 'FETCH_FAILED' });
      await this.persistAadhaarDigilocker(user.id, {
        saved: false,
        verified: false,
        aadhaarNumber: cleanInputAadhaar || existingAadhaar?.aadhaarNumber || null,
        maskedAadharNumber: null,
        documentSaved: false,
        reason: 'FETCH_FAILED',
        message: err?.message || 'Failed to fetch e-Aadhaar details from DigiLocker.',
        requestId,
      });
      logger.error(`[DIGILOCKER] Get e-Aadhaar failed for user ${user.id}, requestId=${requestId}: ${err.message}`);
      throw err;
    }

    const maskedAadharNumber = eAadhaar.uid ? String(eAadhaar.uid) : null;
    let resolvedSavedNumber = cleanInputAadhaar;
    try {
      await prisma.$transaction(async (tx) => {
        const existingAadhaar = await AadhaarModel.findByUserId(user.id, tx);
        const resolvedNumber = existingAadhaar?.aadhaarNumber || (aadhaarNumber && /^[2-9]\d{11}$/.test(String(aadhaarNumber).replace(/\s/g, '')) ? String(aadhaarNumber).replace(/\s/g, '') : `TEMP_${user.id}`);
        resolvedSavedNumber = resolvedNumber;
        // maskedAadharNumber is declared outside the transaction: it is returned below.

        await AadhaarModel.saveEAadhaarDetails(user.id, { ...eAadhaar, uid: resolvedNumber, maskedAadharNumber }, tx);
        logger.info(`[DIGILOCKER] Digilocker e-Aadhaar details saved for user ${user.id} (aadhaarNumber: ${resolvedNumber}, maskedAadharNumber: ${maskedAadharNumber})`);

        const { splitAddress = {} } = eAadhaar;

        // Helper to extract clean string whether it's a string, array, or nested array
        const extractFirst = (val) => {
          if (!val) return null;
          if (Array.isArray(val)) {
            const first = val[0];
            return Array.isArray(first) ? (first[0] ? String(first[0]).trim() : null) : (first ? String(first).trim() : null);
          }
          return String(val).trim() || null;
        };

        const city = extractFirst(splitAddress.city) || extractFirst(splitAddress.district);
        const state = extractFirst(splitAddress.state);
        const postalCode = splitAddress.pincode ? String(splitAddress.pincode).trim() : null;
        const addressLine = splitAddress.addressLine ? String(splitAddress.addressLine).trim() : null;
        const landmark = splitAddress.landMark ? String(splitAddress.landMark).trim() : null;
        const district = extractFirst(splitAddress.district);

        // If addressLine is already present, use it; otherwise fallback to joining components
        const permanentAddress = addressLine || [landmark, city, district, state, postalCode].filter(Boolean).join(', ') || null;

        const addressData = {
          district,
          city,
          landmark,
          state,
          postalCode,
          permanentAddress,
        };

        await AddressModel.upsertAddress(user.id, addressData, tx);
        const verifiedUserProfile = extractVerifiedUserProfile({
          name: eAadhaar?.name || eAadhaar?.rawResponse?.name,
          dob: eAadhaar?.dob || eAadhaar?.rawResponse?.dob,
          gender: eAadhaar?.gender || eAadhaar?.rawResponse?.gender,
        });
        await UserModel.updateUser(
          user.id,
          {
            digilockerStatus: 'CONSENT_COMPLETED',
            aadhaarDigilocker: {
              saved: true,
              verified: true,
              aadhaarNumber: resolvedNumber,
              maskedAadharNumber,
              documentSaved: false,
              reason: null,
              message: null,
              requestId,
              updatedAt: new Date().toISOString(),
            },
            ...(verifiedUserProfile || {}),
          },
          tx
        );
        if (verifiedUserProfile) {
          logger.info(`[DIGILOCKER] Updated user ${user.id} profile (name, dob, gender) from e-Aadhaar`);
        }
      }, {
        maxWait: 10000,
        timeout: 30000
      });

      // Upload documents outside the DB transaction so image compression & S3 uploads do not block or timeout the transaction
      let docUploaded = false;
      try {
        if (eAadhaar?.photo) {
          await uploadDigilockerDocument(user.id, prisma, {
            value: eAadhaar.photo,
            docType: 'DIGILOCKER_PHOTO',
            filename: 'DIGILOCKER_PHOTO.jpg',
            mimetype: 'image/jpeg',
          });
          docUploaded = true;
        }
        if (eAadhaar?.rawResponse?.aadhaarJpeg) {
          await uploadDigilockerDocument(user.id, prisma, {
            value: eAadhaar.rawResponse.aadhaarJpeg,
            docType: 'DIGILOCKER_AADHAAR',
            filename: 'DIGILOCKER_AADHAAR.jpg',
            mimetype: 'image/jpeg',
          });
          docUploaded = true;
        }
        if (docUploaded) {
          await this.persistAadhaarDigilocker(user.id, {
            saved: true,
            verified: true,
            aadhaarNumber: resolvedSavedNumber,
            maskedAadharNumber,
            documentSaved: true,
            reason: null,
            message: null,
            requestId,
          });
        }
      } catch (e) {
        logger.error("Error uploading Digilocker documents", e);
      }

      (async () => {
        try {
          const { checkAndPushBumchumIfReady } = require('./loanService');
          await checkAndPushBumchumIfReady(user.id);
        } catch (syncErr) {
          logger.error(`[BUMCHUM] Failed to sync after Digilocker callback for user ${user.id}: ${syncErr.message}`);
        }
      })();
    } catch (err) {
      if (err.code === 'P2002') {
        await this.persistAadhaarDigilocker(user.id, {
          saved: false,
          verified: false,
          aadhaarNumber: resolvedSavedNumber,
          maskedAadharNumber,
          documentSaved: false,
          reason: 'AADHAAR_ALREADY_REGISTERED',
          message: 'This Aadhaar number is already registered with another account.',
          requestId,
        });
        throw new BadRequestError("This Aadhaar number is already registered with another account.");
      }
      await this.persistAadhaarDigilocker(user.id, {
        saved: false,
        verified: false,
        aadhaarNumber: resolvedSavedNumber,
        maskedAadharNumber,
        documentSaved: false,
        reason: 'AADHAAR_SAVE_FAILED',
        message: err?.message || 'Failed to save Aadhaar details.',
        requestId,
      });
      throw err;
    }

    logger.info(`[DIGILOCKER] e-Aadhaar fetched and saved for user ${user.id}`);

    return { userId: user.id, saved: true, maskedAadharNumber, data: eAadhaar };
  }
}

module.exports = new AadhaarService();
