const axios = require('axios');
const logger = require('../utils/logger');
const { BadRequestError, ServiceUnavailableError } = require('../GlobalExceptionHandler/exception');
const { createCircuitBreaker } = require('../utils/circuitBreaker');
const { SERVICE_URLS } = require('../utils/microserviceUrl');
require('dotenv').config()
const FRONTEND_URL = process.env.FRONTEND_URL
const BACKEND_URL = process.env.SERVER_URL

const SIGNZY_TOKEN = process.env.SIGNZY_TOKEN || 'J6lbpOPjZSN3p0beAFp0ftcrCsuEPsVO' || 'UJULyodf25LFtNZGyoliwUvgvxWNYki1';
const DIGILOCKER_CALLBACK_URL =
  process.env.SERVER_URL + '/api/auth/aadhaar/save-verified-adhaar-details'
//'https://geographic-participate-impression-dat.trycloudflare.com/api/auth/aadhaar/save-verified-adhaar-details';

// Helper: Convert any DOB format (e.g., '19-06-2001', '19/06/2001', '19.06.2001') to 'YYYY-MM-DD' ('2001-06-19')
function formatDobToYYYYMMDD(dob) {
  if (!dob || typeof dob !== 'string') return dob || null;
  const trimmed = dob.trim();

  // Match DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY
  const dmyMatch = trimmed.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    const year = dmyMatch[3];
    return `${year}-${month}-${day}`;
  }

  // Match YYYY-MM-DD, YYYY/MM/DD, YYYY.MM.DD
  const ymdMatch = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymdMatch) {
    const year = ymdMatch[1];
    const month = ymdMatch[2].padStart(2, '0');
    const day = ymdMatch[3].padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  // Fallback to Date object parsing
  const parsedDate = new Date(trimmed);
  if (!isNaN(parsedDate.getTime())) {
    const year = parsedDate.getUTCFullYear();
    const month = String(parsedDate.getUTCMonth() + 1).padStart(2, '0');
    const day = String(parsedDate.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  return trimmed;
}

/**
 * True when a Signzy call failed because Signzy or its upstream source (e.g. NSDL/ITD)
 * is down, rather than because the user's input was wrong.
 */
function isUpstreamFailure(error) {
  // Opossum: circuit open / call timed out / too many concurrent calls
  if (['EOPENBREAKER', 'ETIMEDOUT', 'ESEMLOCKED'].includes(error?.code)) return true;
  // Network-level failure: no HTTP response at all
  if (error?.isAxiosError && !error.response) return true;

  const status = error?.response?.status;
  if (status >= 500) return true;

  const body = error?.response?.data?.error || error?.response?.data || {};
  const message = String(body.message || '').toLowerCase();
  // Signzy returns 409 "Error in getting data from Upstream" when the source registry is down
  if (message.includes('upstream')) return true;
  if (status === 409 && String(body.type || '').toLowerCase() === 'conflict') return true;

  return false;
}

const extractSignzyErrorMessage = (error, fallbackMessage) => {
  const data = error?.response?.data;
  return (
    data?.error?.message ||
    data?.message ||
    (typeof data === 'string' && data.trim()) ||
    fallbackMessage
  );
};

const ignoreClient4xxError = (err) => {
  const status = err?.response?.status;
  return status >= 400 && status < 500;
};

class SignZyService {
  constructor() {
    this.client = axios.create({
      baseURL: '',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': SIGNZY_TOKEN
      }
    });

    this.digilockerRequestUrlBreaker = createCircuitBreaker(
      (data) => {
        console.log(data, "here is the data request digilocker does")
        return this.client.post(SERVICE_URLS.requestDigilocker, { ...data, signup: true, })
      },
      'SignZy Digilocker Request URL'
    );

    this.digilockerGetEAadhaarBreaker = createCircuitBreaker(
      (data) => {
        return this.client.post(SERVICE_URLS.getEAadhaar, data)
      },
      'SignZy Digilocker Get e-Aadhaar',
      { errorFilter: ignoreClient4xxError, timeout: 60000 }
    );

    this.digilockerGetDetailsBreaker = createCircuitBreaker(
      (data) => this.client.post(SERVICE_URLS.getDigilockerDetails, data),
      'SignZy Digilocker Get Details',
      { errorFilter: ignoreClient4xxError, timeout: 60000 }
    );

    this.digilockerGetFilesBreaker = createCircuitBreaker(
      (data) => this.client.post(SERVICE_URLS.getDigilockerFiles, data),
      'SignZy Digilocker Get Files',
      { errorFilter: ignoreClient4xxError, timeout: 60000 }
    );

    this.digilockerPullDocumentV2Breaker = createCircuitBreaker(
      (data) => this.client.post(SERVICE_URLS.pullDigilockerDocumentsV2, data),
      'SignZy Digilocker Pull Document V2',
      { errorFilter: ignoreClient4xxError, timeout: 60000 }
    );

    this.phonePrefillBreaker = createCircuitBreaker(
      (data) => this.client.post(SERVICE_URLS.phonePrefill, data),
      'SignZy Phone Prefill'
    );

    this.ipQualityBreaker = createCircuitBreaker(
      (data) => this.client.post(SERVICE_URLS.ipQualityRiskScore, data),
      'SignZy IP Quality Check'
    );

    this.panExtensiveBreaker = createCircuitBreaker(
      (data) => this.client.post(SERVICE_URLS.panExtensive, data),
      'SignZy PAN Extensive'
    );
  }

  /**
   * Ask Signzy to generate a Digilocker consent URL for a user
   * @param {number} userId
   * @returns {Promise<{ url: string, requestId: string }>}
   */
  async createDigilockerUrl(userId, options = {}) {
    const consentValidTill = Math.floor(Date.now() / 1000) + 600;

    // Signzy posts the consent result here: it must be the live backend, never a dev tunnel.
    const callbackUrl = process.env.DIGILOCKER_CALLBACK_URL
    // || 'https://be-prod.bumchumfinserve.com/api/auth/aadhaar/save-verified-adhaar-details';
    const successRedirectUrl = "https://loaninneed.in/digilocker/callback/success"
    //"https://lender-insurance-bingo-testimony.trycloudflare.com/digilocker/callback/success" || "https://loaninneed.in/digilocker/callback/success";
    const failureRedirectUrl = "https://loaninneed.in/digilocker/callback/failure";
    // "https://lender-insurance-bingo-testimony.trycloudflare.com/digilocker/callback/failure" || "https://loaninneed.in/digilocker/callback/failure";

    try {
      const response = await this.digilockerRequestUrlBreaker.fire(
        {
          "signup": true,
          "redirectUrl": "https://www.signzy.com/",
          "redirectTime": "1",
          "callbackUrl": callbackUrl,
          "successRedirectUrl": successRedirectUrl,
          "successRedirectTime": options.successRedirectTime || "5",
          "failureRedirectUrl": failureRedirectUrl,
          "failureRedirectTime": options.failureRedirectTime || "5",
          "logoVisible": "true",
          "logo": "https://loaninneed.in/_next/image?url=%2Flin-logo.png&w=384&q=75",
          "supportEmailVisible": "true",
          "supportEmail": "support@signzy.com",
          "docType": [
            "PANCR",
            "ADHAR"
          ],
          "mandatoryDocTypes": [
            "PANCR",
            "ADHAR"
          ],
          "pinlessAuthentication": true,
          "consentValidTill": Math.floor(Date.now() / 1000) + 60000,
          "shortenUrl": true,
          "purpose": "kyc",
          "getScope": true,
          "showLoaderState": true,
          "internalId": `${userId}`,
          "companyName": "Signzy",
          "favIcon": "https://enr-biolerplate-7may26.s3.ap-south-1.amazonaws.com/company_outlet_logo/favicon_2026-09-03_06-30-06.png",
          "getBase64Files": false,
          "getEAadhaarJpeg": true,
          "purpose": "Loans",
          "serviceName": "Loan In Need",
        }
      );

      const result = response?.data?.result;

      if (!result?.url || !result?.requestId) {
        throw new BadRequestError('Digilocker did not return a valid URL');
      }

      return { url: result.url, requestId: result.requestId };
    } catch (error) {
      if (error.response?.data) {
        logger.error(`SignZy Digilocker API Error: ${JSON.stringify(error.response.data)}`);
      } else {
        logger.error(`SignZy Digilocker execution error: ${error.message}`);
      }
      throw new BadRequestError('Unable to generate Digilocker URL at this time');
    }
  }

  /**
   * Fetch the e-Aadhaar details Signzy retrieved from Digilocker for a completed requestId
   * @param {string} requestId
   * @returns {Promise<Object>} flattened e-Aadhaar fields + rawResponse for audit
   */
  async getEAadhaarDetails(requestId) {
    try {
      const response = await this.digilockerGetEAadhaarBreaker.fire({
        requestId,
        extraDigitalCertificateParams: true,
        getBase64Files: true,
        getEAadhaarPdf: true,
        getEAadhaarJpeg: true,
      });

      const result = response?.data?.result;

      if (!result) {
        throw new BadRequestError('Signzy did not return e-Aadhaar details');
      }

      const rawDob = result.dob || null;
      const formattedDob = formatDobToYYYYMMDD(rawDob);

      return {
        uid: result.uid,
        name: result.name,
        dob: formattedDob,
        dateOfBirth: formattedDob,
        gender: result.gender,
        address: result.address,
        photo: result.photo,
        splitAddress: result.splitAddress,
        aadhaarJpeg: result.aadhaarJpeg || response.data.aadhaarJpeg,
        rawResponse: result,
      };
    } catch (error) {
      const httpStatus = error?.response?.status || null;
      const upstreamMsg = extractSignzyErrorMessage(error, 'Unable to fetch e-Aadhaar details at this time');
      if (error.response?.data) {
        logger.error(`SignZy Get e-Aadhaar API Error (${httpStatus}): ${JSON.stringify(error.response.data)}`);
      } else {
        logger.error(`SignZy Get e-Aadhaar execution error (${error?.code || 'UNKNOWN'}): ${error.message}`);
      }
      const wrappedError = new BadRequestError(upstreamMsg);
      wrappedError.upstreamStatus = httpStatus;
      wrappedError.upstreamCode = error?.code || null;
      throw wrappedError;
    }
  }

  /**
   * Fetch all linked documents/files in a user's DigiLocker account.
   * Endpoint: POST /api/v3/digilocker-v2/getDetails
   * @param {string} requestId
   * @returns {Promise<{ userDetails?: object, files?: Array<object> }>}
   */
  async getDigilockerDetails(requestId) {
    if (!requestId) {
      throw new BadRequestError('requestId is required for DigiLocker getDetails');
    }

    try {
      const response = await this.digilockerGetDetailsBreaker.fire({ requestId });
      const result = response?.data?.result || response?.data;
      if (!result) {
        throw new BadRequestError('Signzy did not return DigiLocker details');
      }
      return result;
    } catch (error) {
      if (error.response?.data) {
        logger.error(`SignZy Digilocker Get Details API Error: ${JSON.stringify(error.response.data)}`);
      } else {
        logger.error(`SignZy Digilocker Get Details execution error: ${error.message}`);
      }
      throw new BadRequestError(
        extractSignzyErrorMessage(error, 'Unable to fetch DigiLocker details at this time')
      );
    }
  }

  /**
   * Fetch PDF/XML download URLs for specific DigiLocker fileIds.
   * Endpoint: POST /api/v3/digilocker-v2/getFiles
   * @param {string} requestId
   * @param {Array<string>} fileIds
   * @returns {Promise<{ files?: Array<object> }>}
   */
  async getDigilockerFiles(requestId, fileIds = []) {
    if (!requestId || !Array.isArray(fileIds) || fileIds.length === 0) {
      throw new BadRequestError('requestId and non-empty fileIds are required for DigiLocker getFiles');
    }

    try {
      const response = await this.digilockerGetFilesBreaker.fire({ requestId, fileIds });
      const result = response?.data?.result || response?.data;
      if (!result) {
        throw new BadRequestError('Signzy did not return DigiLocker files');
      }
      return result;
    } catch (error) {
      if (error.response?.data) {
        logger.error(`SignZy Digilocker Get Files API Error: ${JSON.stringify(error.response.data)}`);
      } else {
        logger.error(`SignZy Digilocker Get Files execution error: ${error.message}`);
      }
      throw new BadRequestError(
        extractSignzyErrorMessage(error, 'Unable to fetch DigiLocker files at this time')
      );
    }
  }

  /**
   * Pull a specific issuer document via DigiLocker 2.0 Pull Document V2 API.
   * Endpoint: POST /api/v3/digilocker-v2/pullDocumentsV2
   */
  async pullDigilockerDocumentV2({
    requestId,
    docType = 'PANCR',
    orgid = '001891',
    consent = 'Y',
    searchParameters = {},
    getBase64Files,
    getEAadhaarPdf,
  }) {
    if (!requestId) {
      throw new BadRequestError('requestId is required for DigiLocker pullDocumentsV2');
    }

    const payload = {
      requestId,
      docType,
      orgid,
      consent,
      searchParameters,
      ...(typeof getBase64Files === 'boolean' ? { getBase64Files } : {}),
      ...(typeof getEAadhaarPdf === 'boolean' ? { getEAadhaarPdf } : {}),
    };

    try {
      const response = await this.digilockerPullDocumentV2Breaker.fire(payload);
      const result = response?.data?.result || response?.data;
      if (!result) {
        throw new BadRequestError('Signzy did not return DigiLocker pullDocumentsV2 result');
      }
      return result;
    } catch (error) {
      const httpStatus = error?.response?.status || null;
      const upstreamMsg = extractSignzyErrorMessage(error, 'Unable to pull DigiLocker document at this time');
      if (error.response?.data) {
        logger.error(`SignZy Digilocker Pull Document V2 API Error (${httpStatus}): ${JSON.stringify(error.response.data)}`);
      } else {
        logger.error(`SignZy Digilocker Pull Document V2 execution error (${error?.code || 'UNKNOWN'}): ${error.message}`);
      }
      const wrappedError = new BadRequestError(upstreamMsg);
      wrappedError.upstreamStatus = httpStatus;
      wrappedError.upstreamCode = error?.code || null;
      throw wrappedError;
    }
  }

  /**
   * Fetch prefill details (addresses, alternate contacts, identity docs, income, etc.)
   * for a user from Signzy's Phone-to-Prefill API.
   * @param {{ phoneNumber: string, firstName: string, lastName?: string, pan?: string }} params
   * @returns {Promise<Object>} the raw `response` object from Signzy
   */
  async getPhonePrefillDetails({ mobileNumber, fullName, consent }) {
    try {
      const response = await this.phonePrefillBreaker.fire({
        mobileNumber,
        fullName,
        consent,
      });

      const result = response?.data?.response;

      if (!result) {
        throw new BadRequestError('Signzy did not return phone prefill details');
      }

      return result;
    } catch (error) {
      if (error.response?.data) {
        logger.error(`SignZy Phone Prefill API Error: ${JSON.stringify(error.response.data)}`);
      } else {
        logger.error(`SignZy Phone Prefill execution error: ${error.message}`);
      }
      throw new BadRequestError('Unable to fetch phone prefill details at this time');
    }
  }

  /**
   * Fetch IP Quality and Risk Scores for an IP address from Signzy's IP Quality Check API.
   * @param {string} ip
   * @returns {Promise<Object>} the result object from Signzy
   */
  async getIpQualityRiskScores(ip) {
    try {
      const response = await this.ipQualityBreaker.fire({ ip });
      const result = response?.data?.result || response?.data;

      if (!result) {
        throw new BadRequestError('Signzy did not return IP quality details');
      }

      return result;
    } catch (error) {
      if (error.response?.data) {
        logger.error(`SignZy IP Quality API Error: ${JSON.stringify(error.response.data)}`);
      } else {
        logger.error(`SignZy IP Quality execution error: ${error.message}`);
      }
      throw new BadRequestError('Unable to fetch IP quality details at this time');
    }
  }

  /**
   * Verify PAN via Signzy PAN Extensive API
   * @param {string} panNumber
   * @returns {Promise<Object>} normalized user details from PAN
   */
  async verifyPAN(panNumber) {
    try {
      const response = await this.panExtensiveBreaker.fire({
        panNumber: panNumber.toUpperCase(),
        getStatusInfo: "true"
      });

      const result = response?.data?.result;

      if (!result || !result.isValid) {
        throw new BadRequestError('Invalid PAN number. Please check and resubmit.');
      }

      const rawDob = result.dateOfBirth || result.dob || null;
      const formattedDob = formatDobToYYYYMMDD(rawDob);

      let genderMapped = result.gender;
      if (typeof genderMapped === 'string') {
        const g = genderMapped.trim().toUpperCase();
        if (g.startsWith('F')) genderMapped = 'F';
        else if (g.startsWith('M')) genderMapped = 'M';
      }

      const normalizedPan = result.number || panNumber.toUpperCase();

      return {
        ...result,
        client_id: `pan_comprehensive_${normalizedPan}`,
        pan_number: normalizedPan,
        panNumber: normalizedPan,
        full_name: result.name,
        full_name_split: [
          result.firstName,
          result.middleName,
          result.lastName
        ],
        masked_aadhaar: result.maskedAadhaarNumber || null,
        address: {
          line_1: result.address?.addressLineOne,
          line_2: result.address?.addressLineTwo,
          street_name: result.address?.street,
          zip: result.address?.pincode ? (Number(result.address.pincode) || result.address.pincode) : null,
          city: result.address?.city,
          state: result.address?.state,
          country: result.address?.country,
          full: result.address?.fullAddress
        },
        email: result.emailId,
        phone_number: result.mobileNumber,
        gender: genderMapped,
        dob: formattedDob,
        dateOfBirth: formattedDob,
        input_dob: null,
        aadhaar_linked: Boolean(result.aadhaarLinked),
        dob_verified: false,
        dob_check: false,
        category: result.category,
        less_info: false,
        status: result.panStatus,
        isVerified: true
      };
    } catch (error) {
      if (error.response?.data) {
        logger.error(`SignZy PAN API Error: ${JSON.stringify(error.response.data)}`);
      } else {
        logger.error(`SignZy PAN execution error: ${error.message}`);
      }
      if (error instanceof BadRequestError) {
        throw error;
      }
      if (isUpstreamFailure(error)) {
        throw new ServiceUnavailableError(
          'PAN verification service is temporarily down. Please try again after some time.',
          'UPSTREAM_SERVICE_DOWN'
        );
      }
      throw new BadRequestError(
        error.response?.data?.error?.message || error.response?.data?.message || 'Invalid PAN number. Please check and resubmit.'
      );
    }
  }
}

module.exports = new SignZyService();
