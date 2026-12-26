const logger = require('../utils/logger');
const { BadRequestError } = require('../GlobalExceptionHandler/exception');
const { saveFullKYC } = require('../services/kycService');
const documentVerificationService = require('../services/documentService'); // Import Document Service
const PanModel = require('../models/panModel'); // Import PanModel for direct access
const EmploymentModel = require('../models/employmentModel');
const AddressModel = require('../models/adressModel');
const surepassService = require('../services/surepassService'); // Import Surepass Service
const signzyService = require('../services/signzyService'); // Import Signzy Service
const { checkAndPushBumchumIfReady } = require('../services/loanService');

/**
 * Controller to handle full KYC submission (Employment + Address + Loan)
 * Expects a single form submission with all details.
 */
exports.getKYC = async (req, res, next) => {
  // Stub implementation to prevent crash
  res.status(200).json({ message: "KYC details not implemented yet" });
};

/**
 * Controller to handle full KYC submission (Employment + Address + Loan)
 * Expects a single form submission with all details.
 */
exports.submitKYC = async (req, res, next) => {
  try {
    const userId = req.user?.id || req.params.userId;
    if (!userId) throw new BadRequestError('User not found ❌');

    let ip = req.body.ipAddress || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    let ipAddress = typeof ip === 'string' ? ip.split(',')[0].trim() : String(ip)

    let data = req.body;
    data.ipAddress = ipAddress;

    logger.info('📝 [KYC] Full KYC submission request for userId=%s', userId, ip);


    const result = await saveFullKYC(userId, data);

    logger.info('✅ [KYC] Full KYC saved successfully for userId=%s', userId);

    res.status(200).json({
      success: true,
      message: 'Full KYC details saved successfully ✔️',
      data: result
    });

    (async () => {
      try {
        await checkAndPushBumchumIfReady(userId);
      } catch (error) {
        logger.error(`[BUMCHUM] Failed to sync after KYC submit for User ${userId}: ${error.message}`);
      }
    })();

  } catch (error) {
    // ✅ Fixed log to always use userId
    const userId = req.user?.id || req.params.userId;
    logger.error('❌ [KYC] Error saving full KYC for userId=%s: %s', userId, error.message);
    next(error);
  }
};

/**
 * Verify PAN (Bypass Mode)
 * Accepts any PAN number and stores the uploaded image.
 * Does NOT perform actual external verification.
 */
exports.verifyPAN = async (req, res, next) => {
  try {
    const { panNumber } = req.body;
    const panImage = req.file;
    const userId = req.user?.id || req.params?.userId;

    if (!panNumber) throw new BadRequestError('PAN number is required ❌');

    logger.info('📝 [KYC] PAN verification request for userId=%s, PAN=%s', userId, panNumber);

    // 1. Upload PAN Image to Supabase (if provided)
    let uploadedDoc = null;
    if (panImage) {
      uploadedDoc = await documentVerificationService.uploadDocument(
        userId,
        panImage,
        'PAN'
      );
      logger.info('✅ [KYC] PAN image uploaded successfully for userId=%s', userId);
    }

    const cleanPan = panNumber.trim().toUpperCase();

    // 1.5 Ensure PAN uniqueness across the system before calling Signzy
    const existingPanByNumber = await PanModel.findByPanNumber(cleanPan);
    if (existingPanByNumber && existingPanByNumber.userId !== userId) {
      throw new BadRequestError('This PAN number is already registered with another account ❌');
    }

    // 1.6 If the same PAN is already verified for this user (e.g. via DigiLocker),
    // skip calling Signzy again so upstream outages don't block the user.
    const existingPan = await PanModel.findByUserId(userId);
    if (existingPan?.verified && existingPan.panNumber === cleanPan) {
      logger.info('✅ [KYC] PAN already verified for userId=%s (skipping Signzy call)', userId);
      return res.status(200).json({
        success: true,
        message: 'PAN verified successfully ✔️',
        data: {
          panNumber: cleanPan,
          aadhaar_linked: Boolean(existingPan.aadhaar_linked),
          masked_aadhaar: existingPan.masked_aadhaar || null,
          isVerified: true,
        }
      });
    }

    // 2. Signzy API PAN Verification (if upstream is down, still persist PanVerification with verified: false)
    let panDetails;
    try {
      panDetails = await signzyService.verifyPAN(cleanPan);
    } catch (verifyErr) {
      const isUpstreamDown = verifyErr?.statusCode === 503 || verifyErr?.errorCode === 'UPSTREAM_SERVICE_DOWN';
      if (isUpstreamDown && /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
        const unverifiedData = {
          panNumber: cleanPan,
          verified: false,
          verifiedAt: null,
        };
        if (existingPan) {
          await PanModel.updatePanRecord(userId, unverifiedData);
        } else {
          await PanModel.createPanRecord(userId, unverifiedData);
        }
        logger.warn('⚠️ [KYC] Signzy PAN API down; saved unverified PanVerification for userId=%s, PAN=%s', userId, cleanPan);
      }
      throw verifyErr;
    }

    // 3. Persist PAN in DB
    const panData = {
      panNumber: cleanPan,
      aadhaar_linked: Boolean(panDetails?.aadhaar_linked),
      masked_aadhaar: panDetails?.masked_aadhaar || null,
      verified: true,
      verifiedAt: new Date()
    };

    let panRecord;
    if (existingPan) {
      // Update existing
      panRecord = await PanModel.updatePanRecord(userId, panData);
    } else {
      // Create new (directly verified)
      panRecord = await PanModel.createPanRecord(userId, panData);
    }

    logger.info('✅ [KYC] PAN verified and saved in DB for userId=%s', userId);

    (async () => {
      try {
        await checkAndPushBumchumIfReady(userId);
      } catch (error) {
        logger.error(`[BUMCHUM] Failed to sync after PAN verification for User ${userId}: ${error.message}`);
      }
    })();

    // 4. Return Success Response with Surepass Data
    // Return verified data to the frontend for autofill
    return res.status(200).json({
      success: true,
      message: 'PAN verified successfully ✔️',
      data: {
        panNumber: panNumber.toUpperCase(),
        aadhaar_linked: panData.aadhaar_linked,
        masked_aadhaar: panData.masked_aadhaar,
        isVerified: true,
        ...panDetails
      }
    });

  } catch (error) {
    logger.error('❌ [KYC] Error verifying PAN for userId=%s: %s', req.user?.id, error.message);
    next(error);
  }
};

/**
 * Update Employment Details (PUT)
 */
exports.updateEmployment = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const data = req.body;
    logger.info('📝 [KYC] Update Employment request for userId=%s', userId);

    // Map frontend job stability values to enum values
    const stabilityMap = {
      'Very unstable': 'VERY_UNSTABLE',
      'Somewhat unstable': 'SOMEWHAT_UNSTABLE',
      'Neutral / moderate': 'NEUTRAL',
      Neutral: 'NEUTRAL',
      Stable: 'STABLE',
      'Very Stable': 'VERY_STABLE',
      // Also handle if already in enum format
      VERY_UNSTABLE: 'VERY_UNSTABLE',
      SOMEWHAT_UNSTABLE: 'SOMEWHAT_UNSTABLE',
      NEUTRAL: 'NEUTRAL',
      STABLE: 'STABLE',
      VERY_STABLE: 'VERY_STABLE',
    };

    const stabilityValue = data.stability ?
      (stabilityMap[data.stability] ||
        String(data.stability)
          .toUpperCase()
          .replace(/\s+/g, '_')
          .replace(/\/\s*MODERATE/gi, '')
          .trim()) : undefined;

    // Basic mapping
    const employmentPayload = {
      employmentType: data.employmentType, // Optional in update
      employerName: data.companyName,
      companyAddress: data.companyAddress,
      monthlyIncome: data.monthlyIncome ? Number(data.monthlyIncome) : undefined,
      stability: stabilityValue,
    };

    // Filter undefined values
    Object.keys(employmentPayload).forEach(key => employmentPayload[key] === undefined && delete employmentPayload[key]);

    let employment = await EmploymentModel.findByUserId(userId);
    if (employment) {
      employment = await EmploymentModel.updateEmploymentDetails(userId, employmentPayload);
    } else {
      // If not exists, create
      if (!employmentPayload.employerName || !employmentPayload.monthlyIncome) {
        throw new BadRequestError("Employment record not found and payload incomplete for creation.");
      }
      employment = await EmploymentModel.createEmploymentDetails(userId, employmentPayload);
    }

    (async () => {
      try {
        await checkAndPushBumchumIfReady(userId);
      } catch (error) {
        logger.error(`[BUMCHUM] Failed to sync after employment update for User ${userId}: ${error.message}`);
      }
    })();

    return res.status(200).json({ success: true, message: 'Employment details updated', data: employment });
  } catch (error) {
    next(error);
  }
};

/**
 * Update Address Details (PUT)
 */
exports.updateAddress = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const data = req.body;
    logger.info('📝 [KYC] Update Address request for userId=%s', userId);

    // Map frontend address type values to enum values
    const addressTypeMap = {
      'Owner(Self or Family)': 'OWNER_SELF_OR_FAMILY',
      Rented: 'RENTED',
      // Also handle if already in enum format
      OWNER_SELF_OR_FAMILY: 'OWNER_SELF_OR_FAMILY',
      OWNER: 'OWNER_SELF_OR_FAMILY', // Backward compatibility
      OWN: 'OWNER_SELF_OR_FAMILY', // Handle "OWN" mapping
      OWNED: 'OWNER_SELF_OR_FAMILY',
      RENTED: 'RENTED',
    };

    let addressTypeValue = data.currentAddressType ?
      (addressTypeMap[data.currentAddressType] ||
        String(data.currentAddressType).toUpperCase().replace(/\s+/g, '_').replace(/[()]/g, '')) : undefined;

    if (addressTypeValue && !['OWNER_SELF_OR_FAMILY', 'RENTED'].includes(addressTypeValue)) {
      addressTypeValue = undefined;
    }

    const addrPayload = {
      currentAddress: data.currentAddress,
      permanentAddress: data.permanentAddress,
      city: data.city || data.currentCity,
      state: data.state || data.currentState,
      postalCode: data.postalCode || data.pinCode || data.currentPostalCode,
      currentAddressType: addressTypeValue,
    };

    // Cleanup undefined
    Object.keys(addrPayload).forEach(key => addrPayload[key] === undefined && delete addrPayload[key]);

    let address = await AddressModel.findByUserId(userId);
    if (address) {
      address = await AddressModel.updateAddress(userId, addrPayload);
    } else {
      if (!addrPayload.currentAddress) {
        throw new BadRequestError("Address record not found and payload incomplete for creation.");
      }
      address = await AddressModel.createAddress(userId, addrPayload);
    }

    (async () => {
      try {
        await checkAndPushBumchumIfReady(userId);
      } catch (error) {
        logger.error(`[BUMCHUM] Failed to sync after address update for User ${userId}: ${error.message}`);
      }
    })();

    return res.status(200).json({ success: true, message: 'Address details updated', data: address });
  } catch (error) {
    next(error);
  }
};
