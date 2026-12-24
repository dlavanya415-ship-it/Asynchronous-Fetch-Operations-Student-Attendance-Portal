/**
 * Pure ES2022+ input validation, hygiene, URL allow-listing, and CSV safety helpers.
 * Zero external dependencies. Safe to execute in both browsers and Node.js.
 */

const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/g;
const MULTI_SPACE_REGEX = /\s+/g;

/**
 * Removes ASCII control characters and optionally collapses repeated whitespace.
 * @param {unknown} value
 * @param {boolean} [collapseWhitespace=true]
 * @returns {string}
 */
export function stripControlChars(value, collapseWhitespace = true) {
  if (typeof value !== 'string') {
    return '';
  }
  const cleaned = value.replace(CONTROL_CHAR_REGEX, ' ');
  return collapseWhitespace ? cleaned.replace(MULTI_SPACE_REGEX, ' ').trim() : cleaned;
}

/**
 * Safely coerces an unknown value to a bounded, control-char-free display string.
 * @param {unknown} value
 * @param {number} [maxLength=120]
 * @param {string} [fallback='']
 * @returns {string}
 */
export function sanitizeText(value, maxLength = 120, fallback = '') {
  if (typeof value !== 'string') {
    return fallback;
  }
  const safeLimit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : 120;
  const cleaned = stripControlChars(value, true);
  if (cleaned.length === 0) {
    return fallback;
  }
  return cleaned.length > safeLimit ? cleaned.slice(0, safeLimit) : cleaned;
}

/**
 * Validates that a candidate URL is strictly HTTPS, contains no credentials or control chars,
 * and matches an allow-listed origin (and optional path prefix check).
 * @param {unknown} rawUrl
 * @param {string[]} allowedOrigins
 * @returns {{ ok: boolean, url: string | null, origin: string | null, reason: string | null }}
 */
export function validateAllowedUrl(rawUrl, allowedOrigins = []) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, url: null, origin: null, reason: 'URL must be a non-empty string.' };
  }
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    return { ok: false, url: null, origin: null, reason: 'URL contains forbidden control characters.' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, url: null, origin: null, reason: 'URL cannot be blank.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, url: null, origin: null, reason: 'URL is malformed.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, url: null, origin: null, reason: 'Only HTTPS endpoints are permitted.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, url: null, origin: null, reason: 'Embedded URL credentials are not allowed.' };
  }

  const normalizedAllowed = Array.isArray(allowedOrigins)
    ? allowedOrigins
        .map((entry) => {
          try {
            return new URL(String(entry)).origin;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];

  if (!normalizedAllowed.includes(parsed.origin)) {
    return {
      ok: false,
      url: null,
      origin: parsed.origin,
      reason: `Origin "${parsed.origin}" is not in the configured allow-list.`,
    };
  }

  return { ok: true, url: parsed.toString(), origin: parsed.origin, reason: null };
}

/**
 * Validates external avatar image URLs against allow-listed HTTPS origins.
 * Blocks javascript:, data:, http:, and protocol-relative URLs.
 * @param {unknown} rawUrl
 * @param {string[]} allowedOrigins
 * @returns {string | null}
 */
export function sanitizeAvatarUrl(rawUrl, allowedOrigins = ['https://rickandmortyapi.com']) {
  const result = validateAllowedUrl(rawUrl, allowedOrigins);
  if (!result.ok || !result.url) {
    return null;
  }
  const parsed = new URL(result.url);
  if (!parsed.pathname.startsWith('/api/character/avatar/')) {
    return null;
  }
  return parsed.toString();
}

/**
 * Validates and sanitizes search queries against null/blank/control-char/oversized input.
 * @param {unknown} rawQuery
 * @param {number} [maxQueryLength=120]
 * @returns {{
 *   query: string,
 *   rawLength: number,
 *   sanitized: boolean,
 *   truncated: boolean,
 *   wasBlank: boolean,
 *   warning: string | null
 * }}
 */
export function validateSearchQuery(rawQuery, maxQueryLength = 120) {
  const safeMax = Number.isInteger(maxQueryLength) && maxQueryLength > 0 ? maxQueryLength : 120;

  if (rawQuery === null || rawQuery === undefined) {
    return {
      query: '',
      rawLength: 0,
      sanitized: false,
      truncated: false,
      wasBlank: true,
      warning: null,
    };
  }

  if (typeof rawQuery !== 'string') {
    return {
      query: '',
      rawLength: 0,
      sanitized: true,
      truncated: false,
      wasBlank: true,
      warning: 'Search query must be text; non-text input was cleared.',
    };
  }

  const rawLength = rawQuery.length;
  const hadControlChars = CONTROL_CHAR_REGEX.test(rawQuery);
  CONTROL_CHAR_REGEX.lastIndex = 0;

  const cleaned = stripControlChars(rawQuery, true);
  if (cleaned.length === 0) {
    return {
      query: '',
      rawLength,
      sanitized: hadControlChars,
      truncated: false,
      wasBlank: true,
      warning: hadControlChars ? 'Control characters were removed from the query.' : null,
    };
  }

  const truncated = cleaned.length > safeMax;
  const query = truncated ? cleaned.slice(0, safeMax) : cleaned;
  const warnings = [];

  if (hadControlChars) {
    warnings.push('Control characters were stripped from the search query.');
  }
  if (truncated) {
    warnings.push(`Query exceeded ${safeMax} characters and was trimmed to fit the limit.`);
  }

  return {
    query,
    rawLength,
    sanitized: hadControlChars,
    truncated,
    wasBlank: false,
    warning: warnings.length > 0 ? warnings.join(' ') : null,
  };
}

/**
 * Clamps page and pageSize strictly within valid bounds even when totalItems is 0 or inputs are NaN.
 * @param {unknown} rawPage
 * @param {unknown} rawPageSize
 * @param {number} totalItems
 * @param {{ defaultPageSize?: number, minPageSize?: number, maxPageSize?: number }} [config]
 * @returns {{
 *   page: number,
 *   pageSize: number,
 *   totalItems: number,
 *   totalPages: number,
 *   startIndex: number,
 *   endIndex: number,
 *   displayStart: number,
 *   displayEnd: number,
 *   clamped: boolean
 * }}
 */
export function clampPagination(rawPage, rawPageSize, totalItems, config = {}) {
  const minSize = Number.isInteger(config.minPageSize) && config.minPageSize > 0 ? config.minPageSize : 10;
  const maxSize = Number.isInteger(config.maxPageSize) && config.maxPageSize >= minSize ? config.maxPageSize : 100;
  const defaultSize =
    Number.isInteger(config.defaultPageSize) && config.defaultPageSize >= minSize && config.defaultPageSize <= maxSize
      ? config.defaultPageSize
      : 25;

  const safeTotal = Number.isFinite(totalItems) && totalItems > 0 ? Math.floor(totalItems) : 0;

  let parsedSize = Number(rawPageSize);
  let clamped = false;
  if (!Number.isFinite(parsedSize) || parsedSize <= 0) {
    parsedSize = defaultSize;
    if (rawPageSize !== undefined && rawPageSize !== null && rawPageSize !== '') {
      clamped = true;
    }
  } else {
    parsedSize = Math.floor(parsedSize);
    if (parsedSize < minSize) {
      parsedSize = minSize;
      clamped = true;
    } else if (parsedSize > maxSize) {
      parsedSize = maxSize;
      clamped = true;
    }
  }

  const totalPages = Math.max(1, Math.ceil(safeTotal / parsedSize));

  let parsedPage = Number(rawPage);
  if (!Number.isFinite(parsedPage)) {
    parsedPage = 1;
    if (rawPage !== undefined && rawPage !== null && rawPage !== '') {
      clamped = true;
    }
  } else {
    parsedPage = Math.floor(parsedPage);
    if (parsedPage < 1) {
      parsedPage = 1;
      clamped = true;
    } else if (parsedPage > totalPages) {
      parsedPage = totalPages;
      clamped = true;
    }
  }

  const startIndex = safeTotal === 0 ? 0 : (parsedPage - 1) * parsedSize;
  const endIndex = safeTotal === 0 ? 0 : Math.min(safeTotal, startIndex + parsedSize);

  return {
    page: parsedPage,
    pageSize: parsedSize,
    totalItems: safeTotal,
    totalPages,
    startIndex,
    endIndex,
    displayStart: safeTotal === 0 ? 0 : startIndex + 1,
    displayEnd: endIndex,
    clamped,
  };
}

/**
 * Validates the runtime config object loaded from config/attendance.config.json.
 * @param {unknown} rawConfig
 * @returns {object}
 */
export function validateConfig(rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw new Error('Configuration must be a valid JSON object.');
  }

  const cfg = /** @type {Record<string, any>} */ (rawConfig);
  const requiredPositiveInts = [
    'datasetSize',
    'defaultPageSize',
    'minPageSize',
    'maxPageSize',
    'maxQueryLength',
    'debounceMs',
    'fetchTimeoutMs',
    'retryBaseDelayMs',
    'retryMaxDelayMs',
  ];

  for (const key of requiredPositiveInts) {
    if (!Number.isInteger(cfg[key]) || cfg[key] <= 0) {
      throw new Error(`Configuration key "${key}" must be a positive integer.`);
    }
  }

  if (!Number.isInteger(cfg.maxRetries) || cfg.maxRetries < 0 || cfg.maxRetries > 10) {
    throw new Error('Configuration key "maxRetries" must be an integer between 0 and 10.');
  }
  if (cfg.minPageSize > cfg.maxPageSize) {
    throw new Error('Configuration "minPageSize" cannot exceed "maxPageSize".');
  }
  if (cfg.defaultPageSize < cfg.minPageSize || cfg.defaultPageSize > cfg.maxPageSize) {
    throw new Error('Configuration "defaultPageSize" must be between "minPageSize" and "maxPageSize".');
  }

  const origins = cfg.apiAllowList?.origins;
  const endpoints = cfg.apiAllowList?.endpoints;
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new Error('Configuration "apiAllowList.origins" must be a non-empty array.');
  }
  if (!endpoints || typeof endpoints.openMeteo !== 'string' || typeof endpoints.rickAndMorty !== 'string') {
    throw new Error('Configuration must define "openMeteo" and "rickAndMorty" endpoints.');
  }

  const openMeteoCheck = validateAllowedUrl(endpoints.openMeteo, origins);
  if (!openMeteoCheck.ok) {
    throw new Error(`Invalid openMeteo endpoint: ${openMeteoCheck.reason}`);
  }
  const rmCheck = validateAllowedUrl(endpoints.rickAndMorty, origins);
  if (!rmCheck.ok) {
    throw new Error(`Invalid rickAndMorty endpoint: ${rmCheck.reason}`);
  }

  const budgetKeys = ['seed', 'fetch', 'merge', 'filter', 'render'];
  for (const key of budgetKeys) {
    if (typeof cfg.timingBudgetsMs?.[key] !== 'number' || cfg.timingBudgetsMs[key] <= 0) {
      throw new Error(`Configuration "timingBudgetsMs.${key}" must be a positive number.`);
    }
  }

  return cfg;
}

/**
 * Validates an attendance record structure and enforces allowed status values.
 * @param {object} record
 * @param {string[]} allowedStatuses
 * @returns {boolean}
 */
export function validateAttendanceRecord(record, allowedStatuses = ['Present', 'Absent', 'Late', 'Excused']) {
  if (!record || typeof record !== 'object') {
    return false;
  }
  if (typeof record.rollNo !== 'string' || !record.rollNo.trim()) {
    return false;
  }
  if (typeof record.name !== 'string' || !record.name.trim()) {
    return false;
  }
  if (!allowedStatuses.includes(record.status)) {
    return false;
  }
  if (typeof record.attendanceRate !== 'number' || !Number.isFinite(record.attendanceRate)) {
    return false;
  }
  return record.attendanceRate >= 0 && record.attendanceRate <= 100;
}

/**
 * Escapes a value for RFC 4180 CSV export and neutralizes spreadsheet formula injection.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  str = str.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}
