const axios = require('axios');
const logger = require('../utils/logger');
require('dotenv').config();

let OpenAI = null;
try {
  OpenAI = require('openai');
} catch (e) {
  logger.warn('[OPENAI_OCR] openai npm package not found. Using direct HTTP REST fallback via axios.');
}
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || process.env.OPENAI_KEY;

let openaiClient = null;
function getOpenAIClient() {
  if (!openaiClient && OpenAI && OPENAI_API_KEY) {
    try {
      openaiClient = new OpenAI({ apiKey: OPENAI_API_KEY });
    } catch (err) {
      logger.warn(`[OPENAI_OCR] Failed to initialize OpenAI client: ${err.message}`);
    }
  }
  return openaiClient;
}

const pythonServerUrl = process.env.PYTHON_SERVER_BASE_URL || 'https://pyms.g4broker.ca';
const pdfLayoutExtractorWithAzure = `${pythonServerUrl.replace(/\/+$/, '')}/ocr_extract_azure`;

const AADHAAR_INSTRUCTION = `Extract the following details from this Indian Aadhaar Card document:
- aadhaar_number: Exactly 12 digits, no spaces, no hyphens (e.g. "234567890123"). Must be 12 digits starting with 2-9.
- name: Full name of the person (optional)
- dob: Date of birth (optional)
- gender: "MALE", "FEMALE", or "OTHER" (optional)
- address: Full address if visible (optional)
Return a valid raw JSON object only with these exact keys. If a field is not visible, return null.`;

const PAN_INSTRUCTION = `Extract the following details from this Indian PAN Card / PAN Verification Record document:
- pan_number: Exactly 10 alphanumeric characters in format AAAAA9999A (5 uppercase letters, 4 digits, 1 uppercase letter, e.g. "ABCDE1234F").
- name: Full name of the person (optional)
- dob: Date of birth (optional)
- father_name: Father's name if visible (optional)
Return a valid raw JSON object only with these exact keys. If a field is not visible, return null.`;

class OcrService {
  /**
   * Normalize and validate 12-digit Aadhaar number
   * Format: Must be exactly 12 digits starting with 2-9
   */
  sanitizeAadhaar(val) {
    if (!val) return null;
    const cleaned = String(val).replace(/\D/g, '');
    return /^[2-9]\d{11}$/.test(cleaned) ? cleaned : null;
  }

  /**
   * Fallback regex extractor for raw text
   * Aadhaar numbers are 12 digits, grouped as 4-4-4, starting with 2-9
   * Strictly avoids 16-digit Virtual IDs (VID)
   */
  extractAadhaarFromText(text) {
    if (!text || typeof text !== 'string') return null;

    // 1. Remove VID blocks completely so 16-digit Virtual IDs are never matched as Aadhaar
    const textWithoutVid = text.replace(/VID\s*:?[\s\d-]+/gi, '');

    // 2. Pattern 1: Grouped 4-4-4 digits (separated by space or hyphen)
    const groupedMatches = [...textWithoutVid.matchAll(/\b([2-9]\d{3})[ -](\d{4})[ -](\d{4})\b(?!\s*[- ]?\d{4})/g)];
    for (const m of groupedMatches) {
      const full = `${m[1]}${m[2]}${m[3]}`;
      const sanitized = this.sanitizeAadhaar(full);
      if (sanitized) return sanitized;
    }

    // 3. Pattern 2: Continuous 12 digits starting with 2-9
    const continuousMatches = [...textWithoutVid.matchAll(/(?<!\d)([2-9]\d{11})(?!\d)/g)];
    for (const m of continuousMatches) {
      const sanitized = this.sanitizeAadhaar(m[1]);
      if (sanitized) return sanitized;
    }

    return null;
  }

  /**
   * Extract text from document URL using Python Azure OCR microservice
   */
  async extractPdfText(url, apiEndpoint = pdfLayoutExtractorWithAzure, docType = 'prebuilt-document') {
    try {
      const time = `${Date.now()}-${Math.floor(Math.random() * 900000) + 100000}`;
      console.time("WORKER TO LOAD PDF _" + time);

      let requestUrl = `${apiEndpoint}?url=${encodeURIComponent(url)}`;
      if (apiEndpoint.includes('ocr_extract_azure')) {
        requestUrl += `&doc_type=${encodeURIComponent(docType)}&include_text=true`;
      }
      console.log(`Request Url: ${requestUrl}`);

      const { data } = await axios.get(requestUrl, { timeout: 30000 });
      console.timeEnd("WORKER TO LOAD PDF _" + time);
      return data;
    } catch (error) {
      logger.error(`[AZURE_OCR] Error loading OCR from ${apiEndpoint}: ${error.message}`);
      return null;
    }
  }

  /**
   * OpenAI text-based document extraction (when OCR text is already available)
   */
  async extractDocumentWithText(documentText, instruction = AADHAAR_INSTRUCTION) {
    if (!OPENAI_API_KEY) {
      logger.warn('[OPENAI_OCR] OPENAI_API_KEY not configured, skipping AI text extraction');
      return {};
    }

    try {
      const text = Array.isArray(documentText) ? documentText.join("\n\n") : documentText;
      const payload = {
        model: process.env.OPENAI_MODEL || 'gpt-4o',
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: "You are a precise data extraction engine for Indian documents. Extract only what is clearly visible — never guess or hallucinate. Return raw JSON only, no markdown or explanation."
          },
          { role: "user", content: `${instruction}\n\nDocument text (OCR extracted):\n${text}` }
        ],
        response_format: { type: "json_object" }
      };

      let raw = null;
      const openai = getOpenAIClient();
      if (openai) {
        const response = await openai.chat.completions.create(payload);
        raw = response.choices[0]?.message?.content;
      } else {
        const { data } = await axios.post('https://api.openai.com/v1/chat/completions', payload, {
          headers: {
            'Authorization': `Bearer ${OPENAI_API_KEY}`,
            'Content-Type': 'application/json'
          },
          timeout: 30000
        });
        raw = data.choices[0]?.message?.content;
      }

      return typeof raw === "string" ? JSON.parse(raw) : (raw || {});
    } catch (error) {
      logger.error(`[OPENAI_OCR] Text extraction error: ${error.message}`);
      return {};
    }
  }

  /**
   * OpenAI Vision-based document extraction directly from image URL or base64
   */
  async extractDocumentWithVision(images, instruction = AADHAAR_INSTRUCTION) {
    if (!OPENAI_API_KEY) {
      logger.warn('[OPENAI_OCR] OPENAI_API_KEY not configured, skipping Vision extraction');
      return {};
    }

    try {
      const formattedImages = images.map((img) => {
        let url = img;
        if (!url.startsWith("http") && !url.startsWith("data:")) {
          url = `data:image/jpeg;base64,${url}`;
        }
        return {
          type: "image_url",
          image_url: { url }
        };
      });

      const payload = {
        model: process.env.OPENAI_MODEL || 'gpt-4o',
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: "You are a precise data extraction engine for Indian documents. Extract only what is clearly visible — never guess or hallucinate. Return raw JSON only, no markdown or explanation."
          },
          {
            role: "user",
            content: [
              { type: "text", text: instruction },
              ...formattedImages
            ]
          }
        ],
        response_format: { type: "json_object" }
      };

      let raw = null;
      const openai = getOpenAIClient();
      if (openai) {
        const response = await openai.chat.completions.create(payload);
        raw = response.choices[0]?.message?.content;
      } else {
        const { data } = await axios.post('https://api.openai.com/v1/chat/completions', payload, {
          headers: {
            'Authorization': `Bearer ${OPENAI_API_KEY}`,
            'Content-Type': 'application/json'
          },
          timeout: 30000
        });
        raw = data.choices[0]?.message?.content;
      }

      return typeof raw === "string" ? JSON.parse(raw) : (raw || {});
    } catch (error) {
      logger.error(`[OPENAI_OCR] Vision extraction error: ${error.message}`);
      return {};
    }
  }

  /**
   * Main Aadhaar OCR extraction pipeline:
   * 1. Buffer-First: Processes the in-memory image buffer/base64 directly via OpenAI Vision (no public URL required).
   * 2. Fallback: If buffer vision fails or if document is a PDF, attempts Azure OCR via publicUrl if available.
   * 3. Fallback: Regex extraction on raw text.
   */
  async extractAadhaar({ buffer, mimetype, publicUrl, base64 }) {
    let extracted = {
      aadhaar_number: null
    };

    logger.info(`[OCR] Starting Aadhaar extraction. Mimetype: ${mimetype}, HasBuffer: ${!!buffer}, HasBase64: ${!!base64}, HasPublicUrl: ${!!publicUrl}`);

    // 1. PRIMARY: Process directly from in-memory Buffer or Base64 (Buffer-First)
    const rawBase64 = base64 || (buffer ? buffer.toString('base64') : null);
    if (rawBase64 && !mimetype.includes('pdf')) {
      try {
        const mime = mimetype || 'image/jpeg';
        const imageSource = `data:${mime};base64,${rawBase64}`;
        const visionResult = await this.extractDocumentWithVision([imageSource], AADHAAR_INSTRUCTION);

        const rawNum = visionResult?.aadhaar_number || visionResult?.aadhaarNumber;
        const sanitized = this.sanitizeAadhaar(rawNum);
        if (sanitized) {
          logger.info(`✅ [BUFFER_VISION] Aadhaar number ${sanitized} extracted directly from in-memory buffer`);
          extracted.aadhaar_number = sanitized;
          if (visionResult.name) extracted.name = visionResult.name;
          if (visionResult.dob) extracted.dob = visionResult.dob;
          if (visionResult.gender) extracted.gender = visionResult.gender;
          if (visionResult.address) extracted.address = visionResult.address;
          return extracted;
        }
      } catch (err) {
        logger.warn(`[OCR] Buffer Vision extraction failed: ${err.message}`);
      }
    }

    // 2. FALLBACK: Try Azure OCR via publicUrl if available
    if (publicUrl && mimetype.includes('pdf')) {
      try {
        const azureResult = await this.extractPdfText(publicUrl);
        if (azureResult) {
          const rawText = typeof azureResult === 'string'
            ? azureResult
            : (azureResult.data?.content || azureResult.text || (Array.isArray(azureResult.pages) ? azureResult.pages.map(p => p.text || '').join('\n') : JSON.stringify(azureResult)));

          // Check regex first
          const fromRegex = this.extractAadhaarFromText(rawText);
          if (fromRegex) {
            logger.info(`✅ [AZURE_OCR] Aadhaar number ${fromRegex} successfully extracted from text OCR`);
            extracted.aadhaar_number = fromRegex;
            return extracted;
          }

          // If regex didn't catch it, pass raw text to OpenAI text completion
          const aiTextResult = await this.extractDocumentWithText(rawText, AADHAAR_INSTRUCTION);
          const rawNum = aiTextResult?.aadhaar_number || aiTextResult?.aadhaarNumber;
          const sanitized = this.sanitizeAadhaar(rawNum);
          if (sanitized) {
            logger.info(`✅ [OPENAI_OCR] Aadhaar number ${sanitized} extracted via OpenAI text model`);
            extracted.aadhaar_number = sanitized;
            if (aiTextResult.name) extracted.name = aiTextResult.name;
            if (aiTextResult.dob) extracted.dob = aiTextResult.dob;
            if (aiTextResult.gender) extracted.gender = aiTextResult.gender;
            return extracted;
          }
        }
      } catch (err) {
        logger.warn(`[OCR] Azure text extraction failed: ${err.message}`);
      }
    }

    // 3. Fallback regex on publicUrl string if present
    if (publicUrl) {
      const fromUrl = this.extractAadhaarFromText(publicUrl);
      if (fromUrl) {
        extracted.aadhaar_number = fromUrl;
        return extracted;
      }
    }

    return extracted;
  }

  /**
   * Normalize and validate 10-character Indian PAN number (AAAAA9999A).
   */
  sanitizePan(val) {
    if (!val) return null;
    const cleaned = String(val).toUpperCase().replace(/[^A-Z0-9]/g, '');
    return /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(cleaned) ? cleaned : null;
  }

  /**
   * Regex fallback extractor for PAN number from raw text.
   */
  extractPanFromText(text) {
    if (!text || typeof text !== 'string') return null;
    const match = text.toUpperCase().match(/\b([A-Z]{5}[0-9]{4}[A-Z]{1})\b/);
    return match ? this.sanitizePan(match[1]) : null;
  }

  /**
   * PAN OCR extraction pipeline using OpenAI model:
   * 1. XML/text extraction via OpenAI text model (when XML is available from DigiLocker).
   * 2. Image buffer via OpenAI Vision model (when buffer is an image).
   * 3. PDF publicUrl via Azure OCR -> OpenAI text model.
   * 4. Regex fallback on raw text.
   */
  async extractPan({ buffer, mimetype = '', publicUrl, xmlText } = {}) {
    const extracted = {
      pan_number: null,
      name: null,
      dob: null,
      father_name: null,
    };

    const mergeResult = (resObj) => {
      if (!resObj || typeof resObj !== 'object') return false;
      const sanitized = this.sanitizePan(resObj.pan_number || resObj.panNumber || resObj.pan);
      if (sanitized) extracted.pan_number = sanitized;
      if (resObj.name && !extracted.name) extracted.name = String(resObj.name).trim();
      if (resObj.dob && !extracted.dob) extracted.dob = String(resObj.dob).trim();
      if ((resObj.father_name || resObj.fatherName) && !extracted.father_name) {
        extracted.father_name = String(resObj.father_name || resObj.fatherName).trim();
      }
      return Boolean(extracted.pan_number);
    };

    // 1. OpenAI text model on DigiLocker XML
    if (xmlText && typeof xmlText === 'string') {
      try {
        const aiTextResult = await this.extractDocumentWithText(xmlText, PAN_INSTRUCTION);
        if (mergeResult(aiTextResult)) {
          logger.info(`✅ [OPENAI_OCR] PAN ${extracted.pan_number} extracted from DigiLocker XML`);
          return extracted;
        }
      } catch (err) {
        logger.warn(`[OCR] OpenAI XML PAN extraction failed: ${err.message}`);
      }
      const fromRegex = this.extractPanFromText(xmlText);
      if (fromRegex) {
        extracted.pan_number = fromRegex;
        return extracted;
      }
    }

    // 2. OpenAI Vision model on image buffer
    const rawBase64 = buffer ? buffer.toString('base64') : null;
    if (rawBase64 && !String(mimetype).includes('pdf')) {
      try {
        const mime = mimetype || 'image/jpeg';
        const imageSource = `data:${mime};base64,${rawBase64}`;
        const visionResult = await this.extractDocumentWithVision([imageSource], PAN_INSTRUCTION);
        if (mergeResult(visionResult)) {
          logger.info(`✅ [OPENAI_OCR] PAN ${extracted.pan_number} extracted via Vision`);
          return extracted;
        }
      } catch (err) {
        logger.warn(`[OCR] Vision PAN extraction failed: ${err.message}`);
      }
    }

    // 3. PDF publicUrl via Azure OCR -> OpenAI text model
    if (publicUrl) {
      try {
        const azureResult = await this.extractPdfText(publicUrl);
        if (azureResult) {
          const rawText = typeof azureResult === 'string'
            ? azureResult
            : (azureResult.data?.content || azureResult.text || (Array.isArray(azureResult.pages) ? azureResult.pages.map(p => p.text || '').join('\n') : JSON.stringify(azureResult)));

          const aiTextResult = await this.extractDocumentWithText(rawText, PAN_INSTRUCTION);
          if (mergeResult(aiTextResult)) {
            logger.info(`✅ [OPENAI_OCR] PAN ${extracted.pan_number} extracted from PDF`);
            return extracted;
          }

          const fromRegex = this.extractPanFromText(rawText);
          if (fromRegex) {
            extracted.pan_number = fromRegex;
            return extracted;
          }
        }
      } catch (err) {
        logger.warn(`[OCR] PDF PAN extraction failed: ${err.message}`);
      }
    }

    return extracted;
  }
}

const ocrService = new OcrService();

module.exports = ocrService;
module.exports.visionModel = getOpenAIClient();
module.exports.extractDocumentWithText = ocrService.extractDocumentWithText.bind(ocrService);
module.exports.extractDocumentWithVision = ocrService.extractDocumentWithVision.bind(ocrService);
