const axios = require('axios');
const prisma = require('../utils/prismaClient');
const PanModel = require('../models/panModel');
const AadhaarModel = require('../models/aadhaarModel');
const UserModel = require('../models/userModel');
const signzyService = require('./signzyService');
const documentService = require('./documentService');
const ocrService = require('./ocrService');
const logger = require('../utils/logger');
const { BadRequestError, NotFoundError } = require('../GlobalExceptionHandler/exception');
const {
  extractVerifiedUserProfile,
  extractProfileFromPanXml,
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

  /**
   * Fetches PAN document from DigiLocker (getDetails -> getFiles),
   * uploads it as UserDocument with docType 'DIGILOCKER_PAN',
   * extracts PAN data via OpenAI OCR flow, and marks PanVerification as verified.
   *
   * @param {number} userId
   * @param {string|null} [requestIdOverride]
   * @returns {Promise<object>}
   */
  async saveVerifiedDigilockerPan(userId, requestIdOverride = null, maskedAadhaarOverride = null) {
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

    const failWithReason = async (reason, extra = {}) => {
      await persistPanDigilocker({
        saved: false,
        verified: false,
        panNumber: null,
        documentSaved: false,
        reason,
      });
      return { saved: false, reason, ...extra };
    };

    const user = await UserModel.findUserById(parsedUserId);
    const requestId = requestIdOverride || user?.digilockerRequestId;
    if (!requestId) {
      logger.warn(`[DIGILOCKER PAN] Missing requestId for user ${parsedUserId}`);
      return failWithReason('MISSING_REQUEST_ID');
    }

    // 1. Digilocker 2.0 Get Details
    const details = await signzyService.getDigilockerDetails(requestId);
    const files = Array.isArray(details?.files) ? details.files : [];
    const panFile = files.find((f) => {
      const doctype = String(f?.doctype || '').toUpperCase();
      const issuerid = String(f?.issuerid || '').toLowerCase();
      const fileId = String(f?.id || '').toUpperCase();
      return doctype === 'PANCR' || issuerid === 'in.gov.pan' || fileId.includes('-PANCR-');
    });

    if (!panFile || !panFile.id) {
      logger.warn(`[DIGILOCKER PAN] PANCR document not linked in DigiLocker for user ${parsedUserId}, requestId=${requestId}`);
      const notLinkedRes = await failWithReason('PAN_NOT_LINKED');

      // Best-effort fallback: if user already uploaded a PAN document and still has no PanVerification, extract via OCR
      (async () => {
        try {
          const existingPanDoc = await prisma.userDocument.findFirst({
            where: { userId: parsedUserId, docType: 'PAN' },
            orderBy: { uploadedAt: 'desc' },
            select: { fileUrl: true, mimeType: true },
          });
          if (existingPanDoc?.fileUrl) {
            await this.extractAndSavePanFromDocument({
              userId: parsedUserId,
              publicUrl: existingPanDoc.fileUrl,
              mimetype: existingPanDoc.mimeType || '',
            });
          }
        } catch (err) {
          logger.warn(`[DIGILOCKER PAN] Fallback PAN OCR failed for user ${parsedUserId}: ${err.message}`);
        }
      })();

      return notLinkedRes;
    }

    // 2. Extract PAN number immediately from DigiLocker panFile.id (in.gov.pan-PANCR-XXXXXXXXXX)
    //    and save & verify PanVerification right away before fetching PDF/XML files.
    let cleanPan = ocrService.sanitizePan(String(panFile.id).split('-').pop());
    if (cleanPan) {
      const existingByPan = await PanModel.findByPanNumber(cleanPan);
      if (existingByPan && existingByPan.userId !== parsedUserId) {
        logger.warn(`[DIGILOCKER PAN] PAN ${cleanPan} already registered to user ${existingByPan.userId}, skipping for user ${parsedUserId}`);
        return failWithReason('PAN_ALREADY_REGISTERED', { documentSaved: false });
      }

      const existingUserPan = await PanModel.findByUserId(parsedUserId);
      let resolvedMaskedAadhaar = maskedAadhaarOverride || existingUserPan?.masked_aadhaar || null;
      if (!resolvedMaskedAadhaar) {
        try {
          const aadhaarRecord = await AadhaarModel.findByUserId(parsedUserId);
          resolvedMaskedAadhaar = aadhaarRecord?.maskedAadharNumber || null;
        } catch (err) {
          logger.warn(`[DIGILOCKER PAN] Could not fetch Aadhaar record for masked_aadhaar: ${err.message}`);
        }
      }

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
      logger.info(`[DIGILOCKER PAN] ✅ Saved & verified PAN ${cleanPan} for user ${parsedUserId} from panFile.id`);

      await persistPanDigilocker({
        saved: true,
        verified: true,
        panNumber: cleanPan,
        documentSaved: false,
        reason: null,
      });
    } else {
      logger.warn(`[DIGILOCKER PAN] Could not extract PAN from panFile.id=${panFile.id} for user ${parsedUserId}, will try OCR on DigiLocker files`);
      await failWithReason('PAN_EXTRACTION_FAILED', { documentSaved: false });
    }

    // 3. Digilocker 2.0 Get Files (best-effort: PDF document, OCR fallback if cleanPan missing, & XML user profile) in background
    (async () => {
      try {
        let pdfBuffer = null;
        let pdfUrl = null;
        let xmlText = null;
        try {
          const filesResult = await signzyService.getDigilockerFiles(requestId, [panFile.id]);
          const fetchedFiles = Array.isArray(filesResult?.files) ? filesResult.files : [];
          const panEntry = fetchedFiles.find((f) => f?.id === panFile.id) || fetchedFiles[0];

          pdfUrl = panEntry?.file?.pdf || null;
          const xmlUrl = panEntry?.file?.xml || null;

          if (pdfUrl) {
            try {
              const pdfResp = await axios.get(pdfUrl, { responseType: 'arraybuffer', timeout: 30000 });
              pdfBuffer = Buffer.from(pdfResp.data);
            } catch (err) {
              logger.warn(`[DIGILOCKER PAN] Failed to download PAN PDF for user ${parsedUserId}: ${err.message}`);
            }
          }

          if (xmlUrl) {
            try {
              const xmlResp = await axios.get(xmlUrl, { responseType: 'text', timeout: 30000 });
              xmlText = typeof xmlResp.data === 'string' ? xmlResp.data : JSON.stringify(xmlResp.data);
            } catch (err) {
              logger.warn(`[DIGILOCKER PAN] Failed to download PAN XML for user ${parsedUserId}: ${err.message}`);
            }
          }
        } catch (filesErr) {
          logger.warn(`[DIGILOCKER PAN] getDigilockerFiles failed for user ${parsedUserId}: ${filesErr.message}`);
        }

        // 3b. Only run OCR if PAN number was NOT already extracted from panFile.id
        if (!cleanPan && (xmlText || pdfUrl || pdfBuffer)) {
          try {
            const ocrResult = await ocrService.extractPan({
              buffer: pdfBuffer,
              mimetype: pdfBuffer ? 'application/pdf' : '',
              publicUrl: pdfUrl,
              xmlText,
            });
            const ocrPan = ocrService.sanitizePan(ocrResult?.pan_number);
            if (ocrPan) {
              const existingByOcrPan = await PanModel.findByPanNumber(ocrPan);
              if (!existingByOcrPan || existingByOcrPan.userId === parsedUserId) {
                const existingUserPan = await PanModel.findByUserId(parsedUserId);
                const panPayload = {
                  panNumber: ocrPan,
                  verified: true,
                  verifiedAt: new Date(),
                };
                if (existingUserPan) {
                  await PanModel.updatePanRecord(parsedUserId, panPayload);
                } else {
                  await PanModel.createPanRecord(parsedUserId, panPayload);
                }
                cleanPan = ocrPan;
                logger.info(`[DIGILOCKER PAN] ✅ Saved & verified PAN ${cleanPan} for user ${parsedUserId} via OCR fallback`);
                await persistPanDigilocker({
                  saved: true,
                  verified: true,
                  panNumber: cleanPan,
                  documentSaved: Boolean(pdfBuffer),
                  reason: null,
                });
              }
            }
          } catch (ocrErr) {
            logger.warn(`[DIGILOCKER PAN] OCR fallback failed for user ${parsedUserId}: ${ocrErr.message}`);
          }
        }

        // 4. Save document as DIGILOCKER_PAN in UserDocument
        if (pdfBuffer) {
          try {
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
            if (cleanPan) {
              await persistPanDigilocker({
                saved: true,
                verified: true,
                panNumber: cleanPan,
                documentSaved: true,
                reason: null,
              });
            }
          } catch (docErr) {
            logger.error(`[DIGILOCKER PAN] Error saving DIGILOCKER_PAN document for user ${parsedUserId}: ${docErr.message}`);
          }
        }

        const xmlProfile = extractProfileFromPanXml(xmlText);
        const verifiedUserProfile = extractVerifiedUserProfile({
          name: xmlProfile.name || details?.userDetails?.name,
          dob: xmlProfile.dob || details?.userDetails?.dob,
          gender: xmlProfile.gender || details?.userDetails?.gender,
        });
        if (verifiedUserProfile) {
          try {
            await UserModel.updateUser(parsedUserId, verifiedUserProfile);
            logger.info(`[DIGILOCKER PAN] Updated user ${parsedUserId} profile (name, dob, gender) from DigiLocker`);
          } catch (userUpdateErr) {
            logger.warn(`[DIGILOCKER PAN] Failed to update user ${parsedUserId} profile: ${userUpdateErr.message}`);
          }
        }
      } catch (bgErr) {
        logger.warn(`[DIGILOCKER PAN] Background file/profile sync failed for user ${parsedUserId}: ${bgErr.message}`);
      }
    })();

    return {
      saved: Boolean(cleanPan),
      userId: parsedUserId,
      panNumber: cleanPan || null,
      verified: Boolean(cleanPan),
      documentSaved: false,
      ...(cleanPan ? {} : { reason: 'PAN_EXTRACTION_FAILED' }),
    };
  }

  /**
   * Best-effort OCR extraction of PAN number from an uploaded PAN document
   * when the user does not already have a PanVerification record.
   */
  async extractAndSavePanFromDocument({ userId, buffer = null, mimetype = '', publicUrl = null, client = prisma }) {
    const parsedUserId = Number(userId);
    if (!parsedUserId) return null;

    try {
      const existingUserPan = await client.panVerification.findUnique({
        where: { userId: parsedUserId },
        select: { id: true, panNumber: true },
      });
      if (existingUserPan?.panNumber) return existingUserPan;

      let resolvedBuffer = buffer;
      let resolvedMime = mimetype || '';

      if (!resolvedBuffer && publicUrl && !String(publicUrl).toLowerCase().includes('.pdf') && !String(resolvedMime).includes('pdf')) {
        try {
          const resp = await axios.get(publicUrl, { responseType: 'arraybuffer', timeout: 10000 });
          resolvedBuffer = Buffer.from(resp.data);
          if (!resolvedMime) {
            resolvedMime = resp.headers?.['content-type'] || 'image/jpeg';
          }
        } catch (downloadErr) {
          logger.warn(`[PAN OCR] Failed to download PAN document for user ${parsedUserId}: ${downloadErr.message}`);
        }
      }

      const extracted = await ocrService.extractPan({
        buffer: resolvedBuffer,
        mimetype: resolvedMime,
        publicUrl,
      });
      const cleanPan = ocrService.sanitizePan(extracted?.pan_number);
      if (!cleanPan) return null;

      const existingByPan = await client.panVerification.findUnique({
        where: { panNumber: cleanPan },
        select: { userId: true },
      });
      if (existingByPan && existingByPan.userId !== parsedUserId) {
        logger.warn(`[PAN OCR] Extracted PAN ${cleanPan} already belongs to user ${existingByPan.userId}, skipping for user ${parsedUserId}`);
        return null;
      }

      const saved = await client.panVerification.create({
        data: {
          userId: parsedUserId,
          panNumber: cleanPan,
          verified: false,
        },
      });
      logger.info(`[PAN OCR] ✅ Saved extracted PAN ${cleanPan} for user ${parsedUserId}`);
      return saved;
    } catch (err) {
      logger.warn(`[PAN OCR] Failed to extract/save PAN for user ${parsedUserId}: ${err.message}`);
      return null;
    }
  }
}

module.exports = new PanService();
