const axios = require('axios');
const prisma = require('../utils/prismaClient');
const PanModel = require('../models/panModel');
const AadhaarModel = require('../models/aadhaarModel');
const UserModel = require('../models/userModel');
const signzyService = require('./signzyService');
const documentService = require('./documentService');
// const ocrService = require('./ocrService'); // AI/OCR not needed with DigiLocker Pull Document V2 XML
const logger = require('../utils/logger');
const { BadRequestError, NotFoundError } = require('../GlobalExceptionHandler/exception');
const {
  extractVerifiedUserProfile,
  extractProfileFromPanXml,
  extractPanFromPanXml,
} = require('../utils/digilockerProfileHelper');

class PanService {

  /**
   * Mask PAN number - shows only last 4 characters
   * Example: ABCDE1234F -> ****E1234F
   */
  maskPAN(pan) {
    return pan.replace(/.(?=....)/g, "*");
  }

  /**
   * Validate PAN number format
   * Format: 5 letters + 4 digits + 1 letter (e.g., ABCDE1234F)
   */
  validatePANFormat(pan) {
    const regex = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
    return regex.test(pan);
  }

  /**
   * Submit PAN number - creates or updates record
   */
  async submitPAN(userId, number) {
    if (!number) throw new BadRequestError("PAN number is required");

    const panUpper = number.toUpperCase().trim();
    if (!this.validatePANFormat(panUpper)) {
      throw new BadRequestError("Invalid PAN format. Expected format: ABCDE1234F");
    }

    // Mask the PAN before storing
    const masked = this.maskPAN(panUpper);

    return prisma.$transaction(async (tx) => {
      const existing = await PanModel.findByUserId(userId, tx);

      if (existing) {
        // Update existing record
        return PanModel.updatePanRecord(userId, {
          panNumber: masked,
          verified: false,
          verifiedAt: null
        }, tx);
      }

      // Create new record
      return PanModel.createPanRecord(userId, masked, tx);
    });
  }

  /**
   * Get PAN verification status
   */
  async getPanStatus(userId) {
    const data = await PanModel.findByUserId(userId);
    if (!data) throw new NotFoundError("PAN not submitted");

    return {
      panNumber: data.panNumber, // already masked in DB
      verified: data.verified,
      verifiedAt: data.verifiedAt,
      submittedAt: data.createdAt || null
    };
  }

  /**
   * Verify PAN - typically called by admin/automated system
   */
  async verifyPAN(userId) {
    return prisma.$transaction(async (tx) => {
      const existing = await PanModel.findByUserId(userId, tx);
      if (!existing) throw new NotFoundError("PAN record not found");

      const updated = await PanModel.verifyPan(userId, tx);
      return { message: "PAN verified successfully", updated };
    });
  }

  /**
   * Get full PAN details (admin only)
   */
  async getPanDetails(userId) {
    const data = await PanModel.findByUserId(userId);
    if (!data) throw new NotFoundError("PAN record not found");
    return data;
  }

  getPanDigilockerMessage(reason, extra = {}) {
    const panSuffix = extra?.panNumber ? ` (${extra.panNumber})` : '';
    const messages = {
      PAN_ALREADY_REGISTERED: `PAN${panSuffix} is already registered with another mobile number.`,
      PAN_NOT_LINKED: 'PAN is not linked in your DigiLocker.',
      PAN_NOT_IN_DIGILOCKER: 'PAN is not available in your DigiLocker.',
      PAN_SEARCH_PARAMS_MISSING: 'PAN number is required for DigiLocker verification.',
      PAN_PULL_BAD_REQUEST: 'Invalid PAN number or PAN name. Please check PAN and retry.',
      PAN_PULL_VALIDATION_ERROR: 'Invalid PAN number or PAN name. Please check PAN and retry.',
      DIGILOCKER_AUTH_FAILED: 'DigiLocker authentication failed. Please retry.',
      DIGILOCKER_ACCESS_DENIED: 'PAN was not selected in DigiLocker. Please retry and give PAN consent.',
      DIGILOCKER_RATE_LIMITED: 'Too many attempts. Please wait and retry.',
      UPSTREAM_SERVICE_UNAVAILABLE: 'PAN service is temporarily down. Please retry shortly.',
      DIGILOCKER_SERVICE_UNAVAILABLE: 'DigiLocker is temporarily busy. Please retry shortly.',
      PAN_EXTRACTION_FAILED: 'Could not read PAN from DigiLocker. Please retry.',
      MISSING_REQUEST_ID: 'Session expired. Please retry DigiLocker verification.',
      DIGILOCKER_PAN_FAILED: 'Could not verify PAN via DigiLocker. Please retry.',
    };
    return reason ? (messages[reason] || null) : null;
  }

  mapPullDocumentErrorReason(pullErr) {
    const status = pullErr?.upstreamStatus || pullErr?.response?.status || null;
    const code = pullErr?.upstreamCode || pullErr?.code || null;
    const msg = String(pullErr?.message || '').toLowerCase();

    if (status === 400) return 'PAN_PULL_BAD_REQUEST';
    if (status === 401) return 'DIGILOCKER_AUTH_FAILED';
    if (status === 403) {
      if (msg.includes('rate') || msg.includes('limit') || msg.includes('too many')) {
        return 'DIGILOCKER_RATE_LIMITED';
      }
      return 'DIGILOCKER_ACCESS_DENIED';
    }
    if (status === 404) return 'PAN_NOT_LINKED';
    if (status === 409) return 'PAN_NOT_IN_DIGILOCKER';
    if (status === 422) return 'PAN_PULL_VALIDATION_ERROR';
    if ([500, 502, 503, 504].includes(status) || ['EOPENBREAKER', 'ETIMEDOUT', 'ESEMLOCKED'].includes(code)) {
      return 'DIGILOCKER_SERVICE_UNAVAILABLE';
    }

    if (msg.includes('not found') || msg.includes('no matching') || msg.includes('not linked') || msg.includes('no record')) {
      return 'PAN_NOT_LINKED';
    }
    if (msg.includes('upstream')) {
      return 'UPSTREAM_SERVICE_UNAVAILABLE';
    }
    return 'DIGILOCKER_PAN_FAILED';
  }

  sanitizePanNumber(value) {
    if (!value || typeof value !== 'string') return null;
    const cleaned = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    return this.validatePANFormat(cleaned) ? cleaned : null;
  }

  /**
   * Fetches PAN document from DigiLocker via Pull Document V2 (pullDocumentsV2),
   * extracts PAN & profile directly from fileId/XML (without AI/OCR),
   * uploads PDF as UserDocument with docType 'DIGILOCKER_PAN',
   * and marks PanVerification as verified.
   *
   * @param {number} userId
   * @param {string|null} [requestIdOverride]
   * @param {string|null} [maskedAadhaarOverride]
   * @param {object} [searchOverrides]
   * @returns {Promise<object>}
   */
  async saveVerifiedDigilockerPan(userId, requestIdOverride = null, maskedAadhaarOverride = null, searchOverrides = {}) {
    const parsedUserId = Number(userId);
    if (!parsedUserId) {
      throw new BadRequestError('Valid userId is required for DigiLocker PAN sync');
    }

    const persistPanDigilocker = async (panDigilockerData) => {
      try {
        await UserModel.updateUser(parsedUserId, {
          panDigilocker: panDigilockerData,
        });
      } catch (userPanErr) {
        logger.warn(`[DIGILOCKER PAN] Failed to save User.panDigilocker for user ${parsedUserId}: ${userPanErr.message}`);
      }
    };

    let requestedPan = null;
    let requestedPanName = null;

    const failWithReason = async (reason, extra = {}) => {
      const message = this.getPanDigilockerMessage(reason, extra);
      const pannoVal = extra.panno || extra.panNumber || requestedPan || null;
      const panNameVal = extra.panName || requestedPanName || null;
      await persistPanDigilocker({
        saved: false,
        verified: false,
        panNumber: extra.panNumber || requestedPan || null,
        panno: pannoVal,
        panName: panNameVal,
        documentSaved: false,
        reason,
        errorCode: extra.errorCode || reason || extra.httpStatus || null,
        message,
        ...(extra.httpStatus ? { httpStatus: extra.httpStatus } : {}),
      });
      return { saved: false, reason, message, ...extra };
    };

    const user = await UserModel.findUserById(parsedUserId);
    requestedPan = this.sanitizePanNumber(searchOverrides?.panno) || this.sanitizePanNumber(user?.panDigilocker?.panno || user?.panDigilocker?.panNumber) || null;
    requestedPanName = String(searchOverrides?.panName || user?.panDigilocker?.panName || '').trim() || null;
    const requestId = requestIdOverride || user?.digilockerRequestId;
    if (!requestId) {
      logger.warn(`[DIGILOCKER PAN] Missing requestId for user ${parsedUserId}`);
      return failWithReason('MISSING_REQUEST_ID');
    }

    /*
     * --- COMMENTED OUT: Old DigiLocker getDetails + getFiles + AI OCR flow ---
     * const details = await signzyService.getDigilockerDetails(requestId);
     * ...
     * const filesResult = await signzyService.getDigilockerFiles(requestId, [panFile.id]);
     * ...
     * const ocrResult = await ocrService.extractPan(...);
     * --- END COMMENTED OUT ---
     */

    // 1. Resolve searchParameters (panno, panName) for DigiLocker 2.0 Pull Document V2
    const existingUserPan = await PanModel.findByUserId(parsedUserId);
    let aadhaarRecord = null;
    try {
      aadhaarRecord = await AadhaarModel.findByUserId(parsedUserId);
    } catch (err) {
      logger.warn(`[DIGILOCKER PAN] Could not fetch Aadhaar record for user ${parsedUserId}: ${err.message}`);
    }

    let phonePrefill = null;
    try {
      phonePrefill = await prisma.phonePrefillDetail.findUnique({ where: { userId: parsedUserId } });
    } catch (err) {
      logger.warn(`[DIGILOCKER PAN] Could not fetch phonePrefillDetail for user ${parsedUserId}: ${err.message}`);
    }

    const searchPan =
      this.sanitizePanNumber(searchOverrides?.panno) ||
      this.sanitizePanNumber(existingUserPan?.panNumber) ||
      this.sanitizePanNumber(phonePrefill?.pan) ||
      this.sanitizePanNumber(phonePrefill?.response?.PAN?.[0]?.IdNumber) ||
      null;

    const prefillFullName =
      phonePrefill?.response?.name?.fullName ||
      [phonePrefill?.firstName, phonePrefill?.lastName].filter(Boolean).join(' ').trim() ||
      null;
    const searchName = String(
      searchOverrides?.panName ||
      user?.panDigilocker?.panName ||
      user?.name ||
      aadhaarRecord?.name ||
      prefillFullName ||
      ''
    ).trim() || null;

    requestedPan = searchPan;
    requestedPanName = searchName;

    if (!searchPan) {
      logger.warn(`[DIGILOCKER PAN] Missing pullDocumentsV2 panno for user ${parsedUserId}`);
      return failWithReason('PAN_SEARCH_PARAMS_MISSING');
    }

    const prevPanName = user?.panDigilocker?.panName
      ? String(user.panDigilocker.panName).trim()
      : null;
    const isSamePanName =
      !searchName ||
      !prevPanName ||
      searchName.toLowerCase() === prevPanName.toLowerCase();

    const isSameVerifiedPan =
      Boolean(existingUserPan?.verified && existingUserPan?.panNumber) &&
      (!searchPan || searchPan === existingUserPan.panNumber) &&
      isSamePanName;

    if (isSameVerifiedPan) {
      const existingPanDoc = await prisma.userDocument.findFirst({
        where: { userId: parsedUserId, docType: 'DIGILOCKER_PAN' },
        select: { id: true },
      });
      if (existingPanDoc) {
        await persistPanDigilocker({
          saved: true,
          verified: true,
          panNumber: existingUserPan.panNumber,
          panno: searchPan || existingUserPan.panNumber,
          panName: searchName,
          documentSaved: true,
          reason: null,
        });
        logger.info(`[DIGILOCKER PAN] Skipping pullDocumentsV2 for user ${parsedUserId}: PAN (${existingUserPan.panNumber}) already verified and document exists.`);
        return {
          saved: true,
          userId: parsedUserId,
          panNumber: existingUserPan.panNumber,
          verified: true,
          documentSaved: true,
        };
      }
    }

    // Include both panno and panName (when available) in pullDocumentsV2 searchParameters
    const searchParameters = {
      panno: searchPan,
      ...(searchName ? { panName: searchName } : {}),
    };

    // 2. Call DigiLocker 2.0 Pull Document V2 (docType: PANCR, orgid: 001891)
    let pullResult;
    try {
      pullResult = await signzyService.pullDigilockerDocumentV2({
        requestId,
        docType: 'PANCR',
        orgid: '001891',
        consent: 'Y',
        searchParameters,
      });
    } catch (pullErr) {
      const httpStatus = pullErr?.upstreamStatus || pullErr?.response?.status || null;
      const mappedReason = this.mapPullDocumentErrorReason(pullErr);
      logger.warn(`[DIGILOCKER PAN] pullDocumentsV2 failed for user ${parsedUserId}, requestId=${requestId}, status=${httpStatus}, reason=${mappedReason}: ${pullErr.message}`);
      return failWithReason(mappedReason, {
        ...(httpStatus ? { httpStatus } : {}),
      });
    }

    // Save pullDocumentsV2 metadata (avoid storing huge base64 blobs in User.digilockerDetailsResponse)
    try {
      const sanitizedResponse = {
        fileId: pullResult?.fileId || pullResult?.fieId || null,
        hasPdf: Boolean(pullResult?.pdf),
        hasXml: Boolean(pullResult?.xml),
        pdfUrl: typeof pullResult?.pdf === 'string' && pullResult.pdf.startsWith('http') ? pullResult.pdf : null,
        xmlUrl: typeof pullResult?.xml === 'string' && pullResult.xml.startsWith('http') ? pullResult.xml : null,
      };
      await UserModel.updateUser(parsedUserId, {
        digilockerDetailsResponse: sanitizedResponse,
      });
    } catch (dlSaveErr) {
      logger.warn(`[DIGILOCKER PAN] Failed to save digilockerDetailsResponse for user ${parsedUserId}: ${dlSaveErr.message}`);
    }

    const fileId = pullResult?.fileId || pullResult?.fieId || null;
    const pdfValue = pullResult?.pdf || null;
    const xmlValue = pullResult?.xml || null;

    // 3. Extract PAN number immediately from pullDocumentsV2 fileId (in.gov.pan-PANCR-XXXXXXXXXX)
    //    and save PanVerification + User.panDigilocker synchronously; XML parsing & PDF upload run in background.
    const cleanPan = fileId ? this.sanitizePanNumber(String(fileId).split('-').pop()) : null;

    if (!cleanPan) {
      logger.warn(`[DIGILOCKER PAN] Could not extract PAN from pullDocumentsV2 fileId=${fileId} for user ${parsedUserId}`);
      return failWithReason('PAN_EXTRACTION_FAILED', { documentSaved: false });
    }

    const existingByPan = await PanModel.findByPanNumber(cleanPan);
    if (existingByPan && existingByPan.userId !== parsedUserId) {
      logger.warn(`[DIGILOCKER PAN] PAN ${cleanPan} already registered to user ${existingByPan.userId}, skipping for user ${parsedUserId}`);
      return failWithReason('PAN_ALREADY_REGISTERED', { panNumber: cleanPan, documentSaved: false });
    }

    const resolvedMaskedAadhaar = maskedAadhaarOverride || existingUserPan?.masked_aadhaar || aadhaarRecord?.maskedAadharNumber || null;

    const panPayload = {
      panNumber: cleanPan,
      verified: true,
      verifiedAt: new Date(),
      ...(resolvedMaskedAadhaar
        ? { aadhaar_linked: true, masked_aadhaar: resolvedMaskedAadhaar }
        : {}),
    };

    if (existingUserPan) {
      await PanModel.updatePanRecord(parsedUserId, panPayload);
    } else {
      await PanModel.createPanRecord(parsedUserId, panPayload);
    }
    logger.info(`[DIGILOCKER PAN] ✅ Saved & verified PAN ${cleanPan} for user ${parsedUserId} from pullDocumentsV2 fileId`);

    await persistPanDigilocker({
      saved: true,
      verified: true,
      panNumber: cleanPan,
      panno: searchPan || cleanPan,
      panName: searchName,
      documentSaved: false,
      reason: null,
    });

    // 4. Background process: fetch DigiLocker verified phone (from getDetails) + XML profile + PDF upload
    (async () => {
      try {
        try {
          const details = await signzyService.getDigilockerDetails(requestId);
          const digilockerMobile = details?.userDetails?.mobile
            ? String(details.userDetails.mobile).trim()
            : null;
          if (digilockerMobile) {
            await UserModel.updateUser(parsedUserId, {
              digilockerVerifiedPhone: digilockerMobile,
            });
            logger.info(`[DIGILOCKER PAN] Saved digilockerVerifiedPhone for user ${parsedUserId}`);
          }
        } catch (dlPhoneErr) {
          logger.warn(`[DIGILOCKER PAN] Failed to fetch digilockerVerifiedPhone for user ${parsedUserId}: ${dlPhoneErr.message}`);
        }

        // 4a. Parse XML in background (for User profile: name, dob, gender)
        if (typeof xmlValue === 'string' && xmlValue.trim()) {
          let xmlText = null;
          const trimmedXml = xmlValue.trim();
          if (trimmedXml.startsWith('http://') || trimmedXml.startsWith('https://')) {
            try {
              const xmlResp = await axios.get(trimmedXml, { responseType: 'text', timeout: 30000 });
              xmlText = typeof xmlResp.data === 'string' ? xmlResp.data : JSON.stringify(xmlResp.data);
            } catch (err) {
              logger.warn(`[DIGILOCKER PAN] Failed to download PAN XML for user ${parsedUserId}: ${err.message}`);
            }
          } else if (trimmedXml.startsWith('<')) {
            xmlText = trimmedXml;
          } else {
            try {
              xmlText = Buffer.from(trimmedXml, 'base64').toString('utf8');
            } catch {
              xmlText = null;
            }
          }

          if (xmlText) {
            const xmlProfile = extractProfileFromPanXml(xmlText);
            const verifiedUserProfile = extractVerifiedUserProfile({
              name: xmlProfile.name || searchName,
              dob: xmlProfile.dob,
              gender: xmlProfile.gender,
            });
            if (verifiedUserProfile) {
              try {
                await UserModel.updateUser(parsedUserId, verifiedUserProfile);
                logger.info(`[DIGILOCKER PAN] Updated user ${parsedUserId} profile (name, dob, gender) from PAN XML`);
              } catch (userUpdateErr) {
                logger.warn(`[DIGILOCKER PAN] Failed to update user ${parsedUserId} profile: ${userUpdateErr.message}`);
              }
            }
          }
        }

        // 4b. Download/decode PDF and upload DIGILOCKER_PAN in background
        if (typeof pdfValue === 'string' && pdfValue.trim()) {
          let pdfBuffer = null;
          const trimmedPdf = pdfValue.trim();
          if (trimmedPdf.startsWith('http://') || trimmedPdf.startsWith('https://')) {
            const pdfResp = await axios.get(trimmedPdf, { responseType: 'arraybuffer', timeout: 30000 });
            pdfBuffer = Buffer.from(pdfResp.data);
          } else {
            const base64Data = trimmedPdf.replace(/^data:application\/pdf;base64,/i, '');
            pdfBuffer = Buffer.from(base64Data, 'base64');
          }

          if (pdfBuffer && pdfBuffer.length > 0) {
            const existingDoc = await prisma.userDocument.findFirst({
              where: {
                userId: parsedUserId,
                docType: 'DIGILOCKER_PAN',
                fileName: 'DIGILOCKER_PAN.pdf',
              },
            });
            if (!existingDoc) {
              await documentService.uploadDocument(
                parsedUserId,
                {
                  buffer: pdfBuffer,
                  originalname: 'DIGILOCKER_PAN.pdf',
                  mimetype: 'application/pdf',
                  size: pdfBuffer.length,
                },
                'DIGILOCKER_PAN',
                prisma,
              );
              logger.info(`[DIGILOCKER PAN] Uploaded DIGILOCKER_PAN document for user ${parsedUserId}`);
            }
            await persistPanDigilocker({
              saved: true,
              verified: true,
              panNumber: cleanPan,
              panno: searchPan || cleanPan,
              panName: searchName,
              documentSaved: true,
              reason: null,
            });
          }
        }
      } catch (bgErr) {
        logger.error(`[DIGILOCKER PAN] Background XML/PDF processing error for user ${parsedUserId}: ${bgErr.message}`);
      }
    })();

    return {
      saved: true,
      userId: parsedUserId,
      panNumber: cleanPan,
      verified: true,
      documentSaved: false,
    };
  }
}

module.exports = new PanService();
