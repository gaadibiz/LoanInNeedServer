/**
 * Shared helpers for extracting and validating verified user profile fields
 * (name, dob, gender) from DigiLocker Aadhaar & PAN payloads.
 */

function normalizeName(rawName) {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeGender(rawGender) {
  if (!rawGender || typeof rawGender !== 'string') return null;
  const g = rawGender.trim().toUpperCase();
  if (!g) return null;
  if (g === 'M' || g === 'MALE') return 'MALE';
  if (g === 'F' || g === 'FEMALE') return 'FEMALE';
  if (
    g === 'T' ||
    g === 'O' ||
    g === 'OTHER' ||
    g === 'OTHERS' ||
    g === 'TRANSGENDER' ||
    g === 'PREFER_NOT_TO_SAY'
  ) {
    return 'PREFER_NOT_TO_SAY';
  }
  return null;
}

function parseDobToDate(rawDob) {
  if (!rawDob) return null;
  if (rawDob instanceof Date) {
    return Number.isNaN(rawDob.getTime()) ? null : rawDob;
  }
  if (typeof rawDob !== 'string') return null;

  const trimmed = rawDob.trim();
  if (!trimmed) return null;

  let year;
  let month;
  let day;

  const dmyMatch = trimmed.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  const ymdMatch = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);

  if (dmyMatch) {
    day = Number(dmyMatch[1]);
    month = Number(dmyMatch[2]);
    year = Number(dmyMatch[3]);
  } else if (ymdMatch) {
    year = Number(ymdMatch[1]);
    month = Number(ymdMatch[2]);
    day = Number(ymdMatch[3]);
  } else {
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

/**
 * Returns { name, dob, gender } only when all three fields are present and valid.
 * Returns null otherwise so partial/empty data never overwrites existing user fields.
 */
function extractVerifiedUserProfile({ name, dob, gender } = {}) {
  const cleanName = normalizeName(name);
  const cleanDob = parseDobToDate(dob);
  const cleanGender = normalizeGender(gender);

  if (!cleanName || !cleanDob || !cleanGender) {
    return null;
  }

  return {
    name: cleanName,
    dob: cleanDob,
    gender: cleanGender,
  };
}

/**
 * Extracts name, dob, and gender from DigiLocker PANCR XML (attributes on <Person ...>
 * or matching XML elements), if present.
 */
function extractProfileFromPanXml(xmlText) {
  if (!xmlText || typeof xmlText !== 'string') {
    return { name: null, dob: null, gender: null };
  }

  const readAttr = (tagPattern, attrName) => {
    const tagMatch = xmlText.match(tagPattern);
    if (!tagMatch) return null;
    const attrRegex = new RegExp(`\\b${attrName}\\s*=\\s*["']([^"']*)["']`, 'i');
    const attrMatch = tagMatch[0].match(attrRegex);
    return attrMatch ? attrMatch[1].trim() || null : null;
  };

  const readTag = (tagName) => {
    const tagRegex = new RegExp(`<${tagName}[^>]*>([^<]+)</${tagName}>`, 'i');
    const match = xmlText.match(tagRegex);
    return match ? match[1].trim() || null : null;
  };

  const personTag = /<Person\b[^>]*>/i;

  const name =
    readAttr(personTag, 'name') ||
    readTag('Name') ||
    null;
  const dob =
    readAttr(personTag, 'dob') ||
    readTag('DOB') ||
    readTag('DateOfBirth') ||
    null;
  const gender =
    readAttr(personTag, 'gender') ||
    readTag('Gender') ||
    null;

  return { name, dob, gender };
}

/**
 * Extracts PAN number (ABCDE1234F) from DigiLocker PANCR XML without any AI/OCR.
 */
function extractPanFromPanXml(xmlText) {
  if (!xmlText || typeof xmlText !== 'string') return null;

  const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
  const clean = (val) => {
    if (!val || typeof val !== 'string') return null;
    const candidate = val.trim().toUpperCase();
    return panRegex.test(candidate) ? candidate : null;
  };

  // Common DigiLocker PANCR XML attributes/tags: <Certificate number="...">, <PAN>...</PAN>
  const attrPatterns = [
    /<Certificate\b[^>]*\bnumber\s*=\s*["']([^"']+)["']/i,
    /\bpanno\s*=\s*["']([^"']+)["']/i,
    /\bpan\s*=\s*["']([^"']+)["']/i,
    /\bnum\s*=\s*["']([^"']+)["']/i,
  ];
  for (const re of attrPatterns) {
    const m = xmlText.match(re);
    const parsed = clean(m?.[1]);
    if (parsed) return parsed;
  }

  const tagPatterns = [
    /<PAN[^>]*>([^<]+)<\/PAN>/i,
    /<panno[^>]*>([^<]+)<\/panno>/i,
    /<PanNumber[^>]*>([^<]+)<\/PanNumber>/i,
  ];
  for (const re of tagPatterns) {
    const m = xmlText.match(re);
    const parsed = clean(m?.[1]);
    if (parsed) return parsed;
  }

  // Fallback: first valid PAN pattern anywhere in the XML
  const anyMatch = xmlText.toUpperCase().match(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/);
  return anyMatch ? anyMatch[0] : null;
}

module.exports = {
  normalizeName,
  normalizeGender,
  parseDobToDate,
  extractVerifiedUserProfile,
  extractProfileFromPanXml,
  extractPanFromPanXml,
};
