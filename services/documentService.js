const prisma = require('../utils/prismaClient');
const logger = require('../utils/logger');
const UserDocumentModel = require('../models/documentModel');
const { BadRequestError } = require('../GlobalExceptionHandler/exception');
const fs = require('fs').promises;
const crypto = require('crypto');
const path = require('path');
const OtpService = require('./otpService');
const { encodeBufferToBase64 } = require('../utils/base64Encoder');
const s3Client = require('../utils/s3Client');
const { PutObjectCommand } = require('@aws-sdk/client-s3');
const { checkAndPushBumchumIfReady } = require('./loanService');
const sharp = require('sharp');
const ocrService = require('./ocrService');

const UPLOAD_BUCKET = 'Documents';

class DocumentVerificationService {

  /**
   * ✅ Generic Document Upload
   * Supports: PAN, AADHAAR, PAY_SLIP, BANK_STATEMENT, PHOTO, SIGNATURE, GST, LICENSE, COMPANY_PAN
   */
  async uploadDocument(userId, file, docType, tx = prisma) {
    if (!file) throw new BadRequestError('No file provided');

    const validTypes = [
      'AADHAAR', 'PAN', 'PAY_SLIP', 'BANK_STATEMENT', 'PHOTO',
      'SIGNATURE', 'GST_CERTIFICATE', 'TRADE_LICENSE', 'COMPANY_PAN',
      'DIGILOCKER_PHOTO', 'DIGILOCKER_AADHAAR', 'DIGILOCKER_PAN'
    ];
    if (!validTypes.includes(docType)) {
      throw new BadRequestError(`Invalid document type: ${docType}`);
    }

    // 1. Construct Path
    const timestamp = Date.now();
    const sanitizedFilename = path.basename(file.originalname).replace(/[^a-zA-Z0-9.-]/g, '_');
    const filePath = `${docType}/${userId}/${timestamp}_${sanitizedFilename}`;

    // 2. Read File
    let fileBuffer;
    if (file.buffer) {
      fileBuffer = file.buffer;
    } else if (file.path) {
      fileBuffer = await fs.readFile(file.path);
    } else {
      throw new BadRequestError('File content missing');
    }

    let compressedBuffer = fileBuffer;
    let base64Data;

<<<<<<< HEAD
    // if (file.mimetype.startsWith('image/')) {
    //   try {
    //     compressedBuffer = await sharp(fileBuffer)
    //       .resize({
    //         width: 1600,
    //         withoutEnlargement: true,
    //       })
    //       .jpeg({
    //         quality: 70,
    //         mozjpeg: true,
    //       })
    //       .toBuffer();
    //     base64Data = compressedBuffer.toString('base64');
    //   } catch (_) {
    //     console.log("ERROR IN UPLOAD DOCUMET COMPRESSOR")
    //     base64Data = encodeBufferToBase64(fileBuffer, file.mimetype, false);
    //   }
    // } else {
=======
    if (file.mimetype.startsWith('image/')) {
      try {
        compressedBuffer = await sharp(fileBuffer)
          .resize({
            width: 1600,
            withoutEnlargement: true,
          })
          .jpeg({
            quality: 70,
            mozjpeg: true,
          })
          .toBuffer();
        base64Data = compressedBuffer.toString('base64');
      } catch (sharpError) {
        logger.warn(`[UPLOAD_COMPRESSOR] Sharp failed to compress image: ${sharpError.message}`);
        base64Data = encodeBufferToBase64(fileBuffer, file.mimetype, false);
      }
    } else {
>>>>>>> 1aa009422d0833fcd1a59614a870ee453265fbaf
      base64Data = encodeBufferToBase64(fileBuffer, file.mimetype, false);
   // }

    // 4 & 5. Save and Public URL
    let relativeFilePath, publicUrl;

    if (process.env.STORAGE_PROVIDER === 's3') {
      const s3Key = `${UPLOAD_BUCKET}/${filePath}`;
      const command = new PutObjectCommand({
        Bucket: process.env.DO_SPACES_BUCKET,
        Key: s3Key,
        Body: fileBuffer,
        ACL: 'public-read',
        ContentType: file.mimetype,
      });

      await s3Client.send(command);

      relativeFilePath = s3Key;
      // Depending on endpoint, it might be https://bucket.endpoint/key
      // Ensure we parse out the correct public URL. Assuming endpoints like https://sfo3.digitaloceanspaces.com
      const endpointHost = new URL(process.env.DO_SPACES_ENDPOINT).host; // e.g. sfo3.digitaloceanspaces.com
      publicUrl = `https://${process.env.DO_SPACES_BUCKET}.${endpointHost}/${s3Key}`;
    } else {
      // Local File System Fallback
      relativeFilePath = `uploads/${UPLOAD_BUCKET}/${filePath}`;
      const absoluteDirPath = path.join(__dirname, '..', `uploads/${UPLOAD_BUCKET}/${docType}/${userId}`);
      const absoluteFilePath = path.join(__dirname, '..', relativeFilePath);

      await fs.mkdir(absoluteDirPath, { recursive: true });
      await fs.writeFile(absoluteFilePath, fileBuffer);

      const appUrl = process.env.APP_URL || `http://localhost:${process.env.PORT || 5000}`;
      publicUrl = `${appUrl}/${relativeFilePath}`;
    }

    // 6. Checksum
    const checksum = crypto.createHash('sha256').update(fileBuffer).digest('hex');

    // 7. DB Persistence
    const document = await tx.userDocument.create({
      data: {
        userId: parseInt(userId),
        docType: docType,
        fileName: file.originalname,
        filePath: relativeFilePath,
        fileUrl: publicUrl,
        mimeType: file.mimetype,
        size: file.size,
        checksum: checksum,
        status: 'SUBMITTED'
      }
    });

    document.base64Data = base64Data;
    // 7.1 Auto-Extract Aadhaar Number via OCR for AADHAAR docType
    if (docType === 'AADHAAR') {
      try {
        console.log("EXTRACTION---------->")
        const ocrResult = await ocrService.extractAadhaar({
          buffer: compressedBuffer || fileBuffer,
          mimetype: file.mimetype,
          publicUrl,
          base64: base64Data
        });

        console.log(ocrResult, "------>")
        const rawNum = ocrResult?.aadhaar_number
        const cleanedAadhaar = rawNum ? String(rawNum).replace(/\D/g, '') : null;

        if (cleanedAadhaar && /^[2-9]\d{11}$/.test(cleanedAadhaar)) {
          // Check uniqueness across users
          const existing = await tx.aadhaarVerification.findFirst({
            where: {
              aadhaarNumber: cleanedAadhaar,
              userId: { not: parseInt(userId) }
            }
          });

          if (existing) {
            throw new BadRequestError('This Aadhaar number is already registered with another account.');
          }

          const user = await tx.user.findUnique({ where: { id: parseInt(userId) } });
          const isDigilockerVerified = user?.digilockerStatus === 'CONSENT_COMPLETED';

          await tx.aadhaarVerification.upsert({
            where: { userId: parseInt(userId) },
            create: {
              userId: parseInt(userId),
              aadhaarNumber: cleanedAadhaar,
              verified: true,
              verifiedAt: new Date(),
              name: ocrResult.name || user?.name || null,
              dob: ocrResult.dob || (user?.dob ? user.dob.toISOString().split('T')[0] : null),
              gender: ocrResult.gender || (user?.gender ? String(user.gender) : null),
              address: ocrResult.address || null,
              aadhaarJpegUrl: publicUrl,
              eAadhaarFetchedAt: isDigilockerVerified ? new Date() : null
            },
            update: {
              aadhaarNumber: cleanedAadhaar,
            }
          });

          document.extractedAadhaar = {
            aadhaarNumber: cleanedAadhaar,
            ...ocrResult
          };

          logger.info('✅ [OCR] Aadhaar number %s successfully extracted and saved for userId=%s', cleanedAadhaar, userId);
        } else {
          logger.warn('⚠️ [OCR] Could not extract valid 12-digit Aadhaar number from uploaded document for userId=%s', userId);
        }
      } catch (ocrErr) {
        if (ocrErr instanceof BadRequestError) {
          throw ocrErr;
        }
        logger.error('❌ [OCR] Error during Aadhaar OCR processing for userId=%s: %s', userId, ocrErr.message);
      }
    }

    // 8. Cleanup Temp File
    if (file.path) {
      try {
        await fs.unlink(file.path);
      } catch (e) {
        logger.warn('Failed to delete temp file: ' + file.path);
      }
    }

    // ---------- Bumchum Integration ----------
    // Only fire when this write is already committed (standalone call, not part of an
    // outer transaction started by submitDocuments below) — that caller checks once
    // after its own transaction commits instead.
   // if (tx === prisma) {
      (async () => {
        try {
          await checkAndPushBumchumIfReady(userId);
        } catch (error) {
          logger.error(`[BUMCHUM] Failed to sync after document upload for User ${userId}: ${error.message}`);
        }
      })();
    //}

    return document;
  }

  /**
   * Legacy Support: Bulk upload for Bank Statements & Salary Slips
   */
  async submitDocuments(userId, files) {
    const bankStatements = files?.bankStatements || [];
    const salarySlips = files?.salarySlips || [];

    if (bankStatements.length === 0 && salarySlips.length === 0) {
      throw new BadRequestError('At least one document is required');
    }

    const result = await prisma.$transaction(async tx => {
      const uploadedDocs = [];
      for (const file of bankStatements) {
        uploadedDocs.push(await this.uploadDocument(userId, file, 'BANK_STATEMENT', tx));
      }
      for (const file of salarySlips) {
        uploadedDocs.push(await this.uploadDocument(userId, file, 'PAY_SLIP', tx));
      }
      return uploadedDocs;
    }, {
      timeout: 30000, // 30 seconds
    });

    try {
      await checkAndPushBumchumIfReady(userId);
    } catch (error) {
      logger.error(`[BUMCHUM] Failed to sync after bulk document submit for User ${userId}: ${error.message}`);
    }

    return {
      message: 'Documents uploaded successfully. OTP sent for selfie verification ✅',
      isSelfiePending: true,
      uploadedDocs: result,
    };
  }

  /**
   * Get Document Status
   */
  async getDocumentStatus(userId) {
    const docs = await prisma.userDocument.findMany({
      where: { userId: parseInt(userId) },
      orderBy: { uploadedAt: 'desc' }
    });

    const isSelfieUploaded = docs.some(d => d.docType === 'PHOTO');

    return {
      docs,
      isSelfieUploaded,
      status: isSelfieUploaded ? 'Selfie Completed' : 'Pending Selfie Upload',
    };
  }
}

module.exports = new DocumentVerificationService();
