const prisma = require('../utils/prismaClient');
const { Prisma } = require('@prisma/client');
const AadhaarModel = require('../models/aadhaarModel');
const PanModel = require('../models/panModel');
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
  async requestDigilockerUrl(userId, aadhaarNumber, panNumber, options = {}) {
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
        if (existingAadhaar.verified) {
          throw new BadRequestError("This Aadhaar number is already registered with another account.");
        }
        // Release stale unverified Aadhaar number so the current user does not hit P2002
        await AadhaarModel.updateAadhaarRecord(existingAadhaar.userId, {
          aadhaarNumber: `TEMP_${existingAadhaar.userId}`,
          verified: false,
          verifiedAt: null,
        });
      }
    }

    // Validate & pre-save PAN if passed in request-digilocker-url body
    let cleanedPan = null;
    if (panNumber) {
      cleanedPan = String(options.panNumber).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanedPan)) {
        throw new BadRequestError("Invalid PAN format. Expected format: ABCDE1234F");
      }
      const existingByPan = await PanModel.findByPanNumber(cleanedPan);
      if (existingByPan && existingByPan.userId !== userId) {
        if (existingByPan.verified) {
          throw new BadRequestError("This PAN number is already registered with another account.");
        }
        // Release stale unverified PAN number so the current user does not hit P2002
        await PanModel.updatePanRecord(existingByPan.userId, {
          panNumber: `TEMP_${existingByPan.userId}`,
          verified: false,
          verifiedAt: null,
        });
      }
    }

    let digilockerDetails = await signzyService.createDigilockerUrl(userId, options);
    let aadhaarDetails = await AadhaarModel.findByUserId(userId);
    const existingUserPan = await PanModel.findByUserId(userId);
    const currentUser = await UserModel.findUserById(userId);

    const cleanedPanName = options?.panName ? String(options.panName).trim() : null;
    const prevPanName = currentUser?.panDigilocker?.panName
      ? String(currentUser.panDigilocker.panName).trim()
      : null;

    const isSameVerifiedAadhaar =
      Boolean(aadhaarDetails?.verified) &&
      (!cleanedNumber || cleanedNumber === aadhaarDetails.aadhaarNumber);

    const isPanNumberSame = !cleanedPan || cleanedPan === existingUserPan?.panNumber;
    const isPanNameSame =
      !cleanedPanName ||
      !prevPanName ||
      cleanedPanName.toLowerCase() === prevPanName.toLowerCase();

    const isSameVerifiedPan =
      Boolean(existingUserPan?.verified) &&
      isPanNumberSame &&
      isPanNameSame;

    const effectivePan = cleanedPan || existingUserPan?.panNumber || currentUser?.panDigilocker?.panno || null;
    const effectivePanName = cleanedPanName || prevPanName || null;
    const initialPanDigilocker =
      effectivePan || effectivePanName
        ? {
            saved: false,
            verified: false,
            panNumber: effectivePan,
            panno: effectivePan,
            panName: effectivePanName,
          }
        : Prisma.DbNull;

    await UserModel.updateUser(userId, {
      digilockerRequestId: digilockerDetails.requestId,
      digilockerStatus: 'URL_CREATED',
      ...(isSameVerifiedPan ? {} : { panDigilocker: initialPanDigilocker }),
      ...(isSameVerifiedAadhaar ? {} : { aadhaarDigilocker: Prisma.DbNull }),
    });

    try {
      if (aadhaarDetails) {
        if (!isSameVerifiedAadhaar) {
          await AadhaarModel.updateAadhaarRecord(userId, {
            aadhaarNumber: cleanedNumber || aadhaarDetails.aadhaarNumber,
            verified: false,
            verifiedAt: null,
          });
        }
      } else if (cleanedNumber) {
        await AadhaarModel.createAadhaarRecord(userId, cleanedNumber);
      }
    } catch (err) {
      if (err.code === 'P2002') {
        await this.persistAadhaarDigilocker(userId, {
          saved: false,
          verified: false,
          aadhaarNumber: cleanedNumber || null,
          maskedAadharNumber: null,
          documentSaved: false,
          reason: 'AADHAAR_ALREADY_REGISTERED',
          message: 'This Aadhaar number is already registered with another account.',
          requestId: digilockerDetails?.requestId || null,
        });
        throw new BadRequestError("This Aadhaar number is already registered with another account.");
      }
      await this.persistAadhaarDigilocker(userId, {
        saved: false,
        verified: false,
        aadhaarNumber: cleanedNumber || null,
        maskedAadharNumber: null,
        documentSaved: false,
        reason: 'AADHAAR_SAVE_FAILED',
        message: err?.message || 'Failed to save Aadhaar details.',
        requestId: digilockerDetails?.requestId || null,
      });
      throw err;
    }

    if (isSameVerifiedPan) {
      // Same verified PAN (or omitted while already verified) — keep it untouched
    } else if (cleanedPan) {
      if (existingUserPan) {
        await PanModel.updatePanRecord(userId, {
          panNumber: cleanedPan,
          verified: false,
          verifiedAt: null,
        });
      } else {
        await PanModel.createPanRecord(userId, {
          panNumber: cleanedPan,
          verified: false,
          verifiedAt: null,
        });
      }
    } else if (existingUserPan) {
      await prisma.panVerification.updateMany({
        where: { userId },
        data: { verified: false, verifiedAt: null },
      });
    }
    logger.info(`[DIGILOCKER] URL created for user ${userId}, requestId=${digilockerDetails.requestId}`);

    return digilockerDetails;
  }



  async persistAadhaarDigilocker(userId, data, client = prisma) {
    try {
      const errorCode =
        data?.errorCode !== undefined
          ? data.errorCode
          : !data?.verified
            ? (data?.reason || data?.httpStatus || null)
            : null;
      await UserModel.updateUser(
        userId,
        {
          aadhaarDigilocker: {
            ...data,
            errorCode,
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
  getAadhaarDigilockerMessage(reason) {
    const messages = {
      AADHAAR_BAD_REQUEST: 'Invalid DigiLocker session or Aadhaar request. Please restart verification.',
      DIGILOCKER_AUTH_FAILED: 'DigiLocker authentication failed. Please retry.',
      DIGILOCKER_ACCESS_DENIED: 'Aadhaar access denied in DigiLocker. Please allow Aadhaar permission and retry.',
      DIGILOCKER_RATE_LIMITED: 'Too many attempts. Please wait and retry.',
      AADHAAR_NOT_FOUND: 'Aadhaar not found in your DigiLocker.',
      UPSTREAM_SERVICE_UNAVAILABLE: 'Aadhaar service is temporarily down. Please retry shortly.',
      AADHAAR_VALIDATION_ERROR: 'Invalid Aadhaar format. Please check Aadhaar number and retry.',
      DIGILOCKER_SERVICE_UNAVAILABLE: 'DigiLocker is temporarily busy. Please retry shortly.',
      CONSENT_FAILED: 'DigiLocker consent was not completed.',
      AADHAAR_ALREADY_REGISTERED: 'This Aadhaar is already registered with another account.',
      FETCH_FAILED: 'Could not verify Aadhaar via DigiLocker. Please retry.',
    };
    return reason ? (messages[reason] || null) : null;
  }

  mapEAadhaarErrorReason(err) {
    const status = err?.upstreamStatus || err?.response?.status || null;
    const code = err?.upstreamCode || err?.code || null;
    const msg = String(err?.message || '').toLowerCase();

    if (status === 400) return 'AADHAAR_BAD_REQUEST';
    if (status === 401) return 'DIGILOCKER_AUTH_FAILED';
    if (status === 403) {
      if (msg.includes('rate') || msg.includes('limit') || msg.includes('too many')) {
        return 'DIGILOCKER_RATE_LIMITED';
      }
      return 'DIGILOCKER_ACCESS_DENIED';
    }
    if (status === 404) return 'AADHAAR_NOT_FOUND';
    if (status === 409) return 'UPSTREAM_SERVICE_UNAVAILABLE';
    if (status === 422) return 'AADHAAR_VALIDATION_ERROR';
    if ([500, 502, 503, 504].includes(status) || ['EOPENBREAKER', 'ETIMEDOUT', 'ESEMLOCKED'].includes(code)) {
      return 'DIGILOCKER_SERVICE_UNAVAILABLE';
    }

    if (msg.includes('not found') || msg.includes('no matching') || msg.includes('no record')) {
      return 'AADHAAR_NOT_FOUND';
    }
    if (msg.includes('upstream')) {
      return 'UPSTREAM_SERVICE_UNAVAILABLE';
    }
    return 'FETCH_FAILED';
  }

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

    const preExistingAadhaar = await AadhaarModel.findByUserId(user.id);
    const isSameVerifiedAadhaarPre =
      Boolean(preExistingAadhaar?.verified) &&
      (!cleanInputAadhaar || cleanInputAadhaar === preExistingAadhaar.aadhaarNumber);

    if (isSameVerifiedAadhaarPre) {
      const existingAadhaarDocs = await prisma.userDocument.findMany({
        where: {
          userId: user.id,
          docType: { in: ['DIGILOCKER_AADHAAR', 'DIGILOCKER_PHOTO'] },
        },
        select: { id: true, docType: true },
      });
      if (existingAadhaarDocs.length > 0) {
        await UserModel.updateUser(user.id, { digilockerStatus: 'CONSENT_COMPLETED' });
        await this.persistAadhaarDigilocker(user.id, {
          saved: true,
          verified: true,
          aadhaarNumber: preExistingAadhaar.aadhaarNumber,
          maskedAadharNumber: preExistingAadhaar.maskedAadharNumber || null,
          documentSaved: true,
          reason: null,
          message: null,
          requestId,
        });
        logger.info(`[DIGILOCKER] Skipping e-Aadhaar fetch & doc upload for user ${user.id}: Aadhaar (${preExistingAadhaar.aadhaarNumber}) already verified and documents exist.`);
        (async () => {
          try {
            const { checkAndPushBumchumIfReady } = require('./loanService');
            await checkAndPushBumchumIfReady(user.id);
          } catch (syncErr) {
            logger.error(`[BUMCHUM] Failed to sync after Digilocker callback for user ${user.id}: ${syncErr.message}`);
          }
        })();
        return {
          userId: user.id,
          saved: true,
          maskedAadharNumber: preExistingAadhaar.maskedAadharNumber || null,
        };
      }
    }

    let eAadhaar;
    try {
      eAadhaar = await signzyService.getEAadhaarDetails(requestId);
    } catch (err) {
      const httpStatus = err?.upstreamStatus || err?.response?.status || null;
      const mappedReason = this.mapEAadhaarErrorReason(err);
      const mappedMessage = this.getAadhaarDigilockerMessage(mappedReason) || err?.message || 'Failed to fetch e-Aadhaar details from DigiLocker.';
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
          upstreamReason: mappedReason,
          ...(httpStatus ? { httpStatus } : {}),
          message: mappedMessage,
          requestId,
        });
        logger.warn(`[DIGILOCKER] Get e-Aadhaar failed on retry for user ${user.id} (status=${httpStatus}, reason=${mappedReason}), keeping previously verified Aadhaar (${existingAadhaar.aadhaarNumber}): ${err.message}`);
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
        reason: mappedReason,
        ...(httpStatus ? { httpStatus } : {}),
        message: mappedMessage,
        requestId,
      });
      logger.error(`[DIGILOCKER] Get e-Aadhaar failed for user ${user.id}, requestId=${requestId}, status=${httpStatus}, reason=${mappedReason}: ${err.message}`);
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

      // Upload Aadhaar documents in background so image compression & S3 uploads do not block the response
      (async () => {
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
      })();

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
