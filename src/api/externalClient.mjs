/**
 * Resilient ES2022+ asynchronous fetch client with:
 * - Strict HTTPS origin allow-listing
 * - Per-attempt AbortController timeouts + external AbortSignal forwarding
 * - Exponential backoff retries with jitter (retries only transient errors)
 * - HTTP status and JSON Content-Type validation
 * - Payload schema validation & XSS-safe sanitization
 * - Graceful offline/error fallbacks (never leaks unhandled rejections)
 */

import { sanitizeAvatarUrl, sanitizeText, validateAllowedUrl } from '../core/validation.mjs';

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const FALLBACK_PROFILES = Object.freeze([
  { id: 1, name: 'Elena Morales', species: 'Faculty Mentor', origin: 'Northgate Exchange', status: 'Active', avatarUrl: null },
  { id: 2, name: 'Marcus Chen', species: 'Lab Coordinator', origin: 'Pacific Cohort', status: 'Active', avatarUrl: null },
  { id: 3, name: 'Priya Nair', species: 'Academic Advisor', origin: 'Systems Division', status: 'Active', avatarUrl: null },
  { id: 4, name: 'David Okafor', species: 'Peer Lead', origin: 'Engineering Hall', status: 'Active', avatarUrl: null },
  { id: 5, name: 'Hannah Lind', species: 'Faculty Mentor', origin: 'Applied Math Wing', status: 'Active', avatarUrl: null },
  { id: 6, name: 'Tomasz Nowak', species: 'Visiting Fellow', origin: 'Robotics Annex', status: 'Active', avatarUrl: null },
]);

/**
 * Fallback campus weather condition used when Open-Meteo is unreachable or fails validation.
 * @param {string} [city='Campus']
 */
export function createFallbackWeather(city = 'Northgate Campus') {
  return {
    location: sanitizeText(city, 60, 'Campus'),
    temperatureC: 14.2,
    humidityPct: 68,
    windKmh: 11.5,
    weatherCode: 3,
    condition: 'Overcast (Offline Fallback)',
    severity: 'nominal',
    advisory: 'Weather service unavailable; displaying baseline campus condition. Normal attendance policy applies.',
    observedAt: null,
  };
}

/**
 * Returns deterministic fallback external profiles.
 */
export function getFallbackProfiles() {
  return FALLBACK_PROFILES.map((item) => ({ ...item }));
}

/**
 * Translates WMO weather code from Open-Meteo into readable condition and attendance impact.
 * @param {number} code
 * @param {number} temperatureC
 * @param {number} windKmh
 */
export function classifyWeatherCondition(code, temperatureC, windKmh) {
  let condition = 'Clear Skies';
  let severity = 'nominal';
  let advisory = 'Normal campus transit and on-time check-in policy in effect.';

  if (code >= 95) {
    condition = 'Thunderstorm';
    severity = 'alert';
    advisory = 'Severe weather advisory active; allow a 20-minute transit grace period for morning labs.';
  } else if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) {
    condition = 'Heavy Rain';
    severity = 'caution';
    advisory = 'Wet weather transit caution; review Late entries with weather flag before finalizing.';
  } else if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
    condition = 'Snow / Freezing Conditions';
    severity = 'alert';
    advisory = 'Snow advisory active; remote attendance accommodations enabled for flagged commuters.';
  } else if (code >= 51 && code <= 57) {
    condition = 'Light Drizzle';
    severity = 'nominal';
    advisory = 'Light precipitation reported; minor footpath delays possible near South Gate.';
  } else if (code === 45 || code === 48) {
    condition = 'Dense Fog';
    severity = 'caution';
    advisory = 'Low visibility advisory; regional shuttle delays may impact 08:00–09:30 arrivals.';
  } else if (code === 1 || code === 2 || code === 3) {
    condition = code === 3 ? 'Overcast' : 'Partly Cloudy';
  }

  if (temperatureC >= 35) {
    severity = 'alert';
    advisory = 'Extreme heat advisory; shaded entry checkpoints open and outdoor lab schedules adjusted.';
  } else if (temperatureC <= -2) {
    severity = 'alert';
    advisory = 'Sub-freezing advisory; icy walkways reported around engineering buildings.';
  } else if (windKmh >= 45 && severity === 'nominal') {
    severity = 'caution';
    advisory = 'High wind advisory; transit delays possible on elevated light-rail lines.';
  }

  return { condition, severity, advisory };
}

/**
 * Sleeps for `ms` milliseconds, rejecting promptly if the optional AbortSignal fires.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function delayWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Operation cancelled by caller.');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      cleanup();
      const abortErr = new Error('Operation cancelled by caller.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    }

    function cleanup() {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Computes exponential backoff delay capped at retryMaxDelayMs.
 * @param {number} attemptIndex Zero-based failed attempt index.
 * @param {number} baseDelayMs
 * @param {number} maxDelayMs
 * @param {() => number} [randomFn]
 * @returns {number}
 */
export function computeBackoffDelay(attemptIndex, baseDelayMs, maxDelayMs, randomFn = Math.random) {
  const raw = baseDelayMs * 2 ** Math.max(0, attemptIndex);
  const capped = Math.min(maxDelayMs, raw);
  const jitter = Math.floor(randomFn() * Math.min(120, Math.max(1, Math.floor(capped * 0.25))));
  return Math.min(maxDelayMs, capped + jitter);
}

/**
 * Performs a resilient HTTPS GET request expecting JSON, respecting allow-list, timeouts,
 * exponential backoff retries, HTTP status validation, and AbortSignal cancellation.
 *
 * @param {string} rawUrl
 * @param {object} options
 * @param {string[]} options.allowedOrigins
 * @param {number} [options.timeoutMs=4500]
 * @param {number} [options.maxRetries=2]
 * @param {number} [options.retryBaseDelayMs=250]
 * @param {number} [options.retryMaxDelayMs=2000]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 * @param {() => number} [options.randomFn]
 * @returns {Promise<{
 *   ok: boolean,
 *   data: any,
 *   url: string | null,
 *   statusCode: number | null,
 *   attempts: number,
 *   durationMs: number,
 *   error: string | null,
 *   abortedByCaller: boolean
 * }>}
 */
export async function resilientFetchJson(rawUrl, options = {}) {
  const startMs = performance.now();
  const {
    allowedOrigins = [],
    timeoutMs = 4500,
    maxRetries = 2,
    retryBaseDelayMs = 250,
    retryMaxDelayMs = 2000,
    fetchImpl = globalThis.fetch,
    signal,
    randomFn = Math.random,
  } = options;

  const urlCheck = validateAllowedUrl(rawUrl, allowedOrigins);
  if (!urlCheck.ok || !urlCheck.url) {
    return {
      ok: false,
      data: null,
      url: null,
      statusCode: null,
      attempts: 0,
      durationMs: Math.round((performance.now() - startMs) * 100) / 100,
      error: `Blocked URL: ${urlCheck.reason}`,
      abortedByCaller: false,
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      data: null,
      url: urlCheck.url,
      statusCode: null,
      attempts: 0,
      durationMs: Math.round((performance.now() - startMs) * 100) / 100,
      error: 'Fetch API is not available in this runtime.',
      abortedByCaller: false,
    };
  }

  const safeMaxRetries = Number.isInteger(maxRetries) && maxRetries >= 0 ? Math.min(maxRetries, 5) : 2;
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 4500;
  let lastError = 'Unknown network error.';
  let lastStatus = null;
  let attempts = 0;

  for (let attempt = 0; attempt <= safeMaxRetries; attempt += 1) {
    if (signal?.aborted) {
      return {
        ok: false,
        data: null,
        url: urlCheck.url,
        statusCode: lastStatus,
        attempts,
        durationMs: Math.round((performance.now() - startMs) * 100) / 100,
        error: 'Request cancelled.',
        abortedByCaller: true,
      };
    }

    attempts += 1;
    const controller = new AbortController();
    let timedOut = false;
    let onCallerAbort = null;

    if (signal) {
      onCallerAbort = () => controller.abort();
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, safeTimeout);

    try {
      const response = await fetchImpl(urlCheck.url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });

      if (!response || typeof response.ok !== 'boolean' || typeof response.status !== 'number') {
        lastError = 'Invalid HTTP response object.';
        break;
      }

      lastStatus = response.status;

      if (!response.ok) {
        lastError = `HTTP ${response.status} ${sanitizeText(response.statusText || '', 40, 'error')}`;
        if (!RETRYABLE_HTTP_STATUSES.has(response.status)) {
          break;
        }
      } else {
        const contentType = response.headers?.get?.('content-type') || '';
        if (contentType && !contentType.toLowerCase().includes('json')) {
          lastError = `Unexpected content-type "${sanitizeText(contentType, 40)}". Expected JSON.`;
          break;
        }

        let payload;
        try {
          payload = await response.json();
        } catch {
          lastError = 'Malformed JSON payload received from API.';
          break;
        }

        return {
          ok: true,
          data: payload,
          url: urlCheck.url,
          statusCode: response.status,
          attempts,
          durationMs: Math.round((performance.now() - startMs) * 100) / 100,
          error: null,
          abortedByCaller: false,
        };
      }
    } catch (err) {
      if (signal?.aborted && !timedOut) {
        return {
          ok: false,
          data: null,
          url: urlCheck.url,
          statusCode: lastStatus,
          attempts,
          durationMs: Math.round((performance.now() - startMs) * 100) / 100,
          error: 'Request cancelled.',
          abortedByCaller: true,
        };
      }
      if (timedOut || err?.name === 'AbortError') {
        lastError = `Request timed out after ${safeTimeout} ms.`;
      } else {
        lastError = sanitizeText(err?.message || 'Network request failed.', 140, 'Network request failed.');
      }
    } finally {
      clearTimeout(timer);
      if (signal && onCallerAbort) {
        signal.removeEventListener('abort', onCallerAbort);
      }
    }

    if (attempt < safeMaxRetries) {
      const waitMs = computeBackoffDelay(attempt, retryBaseDelayMs, retryMaxDelayMs, randomFn);
      try {
        await delayWithAbort(waitMs, signal);
      } catch {
        return {
          ok: false,
          data: null,
          url: urlCheck.url,
          statusCode: lastStatus,
          attempts,
          durationMs: Math.round((performance.now() - startMs) * 100) / 100,
          error: 'Request cancelled during retry backoff.',
          abortedByCaller: true,
        };
      }
    }
  }

  return {
    ok: false,
    data: null,
    url: urlCheck.url,
    statusCode: lastStatus,
    attempts,
    durationMs: Math.round((performance.now() - startMs) * 100) / 100,
    error: lastError,
    abortedByCaller: false,
  };
}

/**
 * Validates and normalizes an Open-Meteo payload into a safe weather alert object.
 * @param {unknown} payload
 * @param {string} city
 */
export function parseOpenMeteoPayload(payload, city = 'Northgate Campus') {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Weather payload must be an object.' };
  }
  const current = /** @type {Record<string, unknown>} */ (payload).current;
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    return { ok: false, error: 'Weather payload is missing the "current" reading object.' };
  }

  const c = /** @type {Record<string, unknown>} */ (current);
  const temperatureC = Number(c.temperature_2m);
  const humidityPct = Number(c.relative_humidity_2m);
  const windKmh = Number(c.wind_speed_10m);
  const weatherCode = Number(c.weather_code);

  if (
    !Number.isFinite(temperatureC) ||
    temperatureC < -90 ||
    temperatureC > 65 ||
    !Number.isFinite(windKmh) ||
    windKmh < 0 ||
    windKmh > 400 ||
    !Number.isFinite(weatherCode)
  ) {
    return { ok: false, error: 'Weather numeric readings are missing or out of valid range.' };
  }

  const safeHumidity = Number.isFinite(humidityPct) ? Math.min(100, Math.max(0, Math.round(humidityPct))) : 50;
  const roundedTemp = Math.round(temperatureC * 10) / 10;
  const roundedWind = Math.round(windKmh * 10) / 10;
  const safeCode = Math.max(0, Math.floor(weatherCode));
  const { condition, severity, advisory } = classifyWeatherCondition(safeCode, roundedTemp, roundedWind);

  return {
    ok: true,
    data: {
      location: sanitizeText(city, 60, 'Campus'),
      temperatureC: roundedTemp,
      humidityPct: safeHumidity,
      windKmh: roundedWind,
      weatherCode: safeCode,
      condition,
      severity,
      advisory,
      observedAt: sanitizeText(c.time, 32, null) || null,
    },
  };
}

/**
 * Validates and normalizes Rick and Morty character payload into safe cohort profile records.
 * Strips control chars, enforces length caps, and validates avatar URLs.
 * @param {unknown} payload
 * @param {string[]} allowedAvatarOrigins
 */
export function parseRickAndMortyPayload(payload, allowedAvatarOrigins = ['https://rickandmortyapi.com']) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Profile payload must be an object.' };
  }
  const results = /** @type {Record<string, unknown>} */ (payload).results;
  if (!Array.isArray(results) || results.length === 0) {
    return { ok: false, error: 'Profile payload contains no character entries.' };
  }

  const cleaned = [];
  for (const item of results.slice(0, 20)) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const id = Number(item.id);
    const name = sanitizeText(item.name, 60, '');
    if (!Number.isInteger(id) || id <= 0 || !name) {
      continue;
    }
    cleaned.push({
      id,
      name,
      species: sanitizeText(item.species, 40, 'Exchange Cohort'),
      origin: sanitizeText(item.origin?.name, 60, 'Partner Campus'),
      status: sanitizeText(item.status, 24, 'Active'),
      avatarUrl: sanitizeAvatarUrl(item.image, allowedAvatarOrigins),
    });
  }

  if (cleaned.length === 0) {
    return { ok: false, error: 'No valid profile entries remained after schema sanitization.' };
  }

  return { ok: true, data: cleaned };
}

/**
 * Fetches campus weather from Open-Meteo with strict validation and graceful offline fallback.
 * @param {object} config
 * @param {object} [overrides]
 */
export async function fetchWeatherAlert(config, overrides = {}) {
  const endpoint = overrides.urlOverride ?? config.apiAllowList.endpoints.openMeteo;
  const city = config.campus?.city || config.campus?.name || 'Northgate Campus';
  const result = await resilientFetchJson(endpoint, {
    allowedOrigins: config.apiAllowList.origins,
    timeoutMs: overrides.timeoutMs ?? config.fetchTimeoutMs,
    maxRetries: overrides.maxRetries ?? config.maxRetries,
    retryBaseDelayMs: overrides.retryBaseDelayMs ?? config.retryBaseDelayMs,
    retryMaxDelayMs: overrides.retryMaxDelayMs ?? config.retryMaxDelayMs,
    fetchImpl: overrides.fetchImpl,
    signal: overrides.signal,
    randomFn: overrides.randomFn,
  });

  if (!result.ok) {
    return {
      ok: false,
      source: 'fallback',
      endpoint: result.url || endpoint,
      data: createFallbackWeather(city),
      statusCode: result.statusCode,
      attempts: result.attempts,
      durationMs: result.durationMs,
      error: result.error,
      abortedByCaller: result.abortedByCaller,
    };
  }

  const parsed = parseOpenMeteoPayload(result.data, city);
  if (!parsed.ok) {
    return {
      ok: false,
      source: 'fallback',
      endpoint: result.url || endpoint,
      data: createFallbackWeather(city),
      statusCode: result.statusCode,
      attempts: result.attempts,
      durationMs: result.durationMs,
      error: parsed.error,
      abortedByCaller: false,
    };
  }

  return {
    ok: true,
    source: 'live',
    endpoint: result.url || endpoint,
    data: parsed.data,
    statusCode: result.statusCode,
    attempts: result.attempts,
    durationMs: result.durationMs,
    error: null,
    abortedByCaller: false,
  };
}

/**
 * Fetches external mentor/exchange cohort profiles from Rick and Morty API with fallback.
 * @param {object} config
 * @param {object} [overrides]
 */
export async function fetchExternalProfiles(config, overrides = {}) {
  const endpoint = overrides.urlOverride ?? config.apiAllowList.endpoints.rickAndMorty;
  const result = await resilientFetchJson(endpoint, {
    allowedOrigins: config.apiAllowList.origins,
    timeoutMs: overrides.timeoutMs ?? config.fetchTimeoutMs,
    maxRetries: overrides.maxRetries ?? config.maxRetries,
    retryBaseDelayMs: overrides.retryBaseDelayMs ?? config.retryBaseDelayMs,
    retryMaxDelayMs: overrides.retryMaxDelayMs ?? config.retryMaxDelayMs,
    fetchImpl: overrides.fetchImpl,
    signal: overrides.signal,
    randomFn: overrides.randomFn,
  });

  if (!result.ok) {
    return {
      ok: false,
      source: 'fallback',
      endpoint: result.url || endpoint,
      data: getFallbackProfiles(),
      statusCode: result.statusCode,
      attempts: result.attempts,
      durationMs: result.durationMs,
      error: result.error,
      abortedByCaller: result.abortedByCaller,
    };
  }

  const parsed = parseRickAndMortyPayload(result.data, config.apiAllowList.avatarOrigins || config.apiAllowList.origins);
  if (!parsed.ok) {
    return {
      ok: false,
      source: 'fallback',
      endpoint: result.url || endpoint,
      data: getFallbackProfiles(),
      statusCode: result.statusCode,
      attempts: result.attempts,
      durationMs: result.durationMs,
      error: parsed.error,
      abortedByCaller: false,
    };
  }

  return {
    ok: true,
    source: 'live',
    endpoint: result.url || endpoint,
    data: parsed.data,
    statusCode: result.statusCode,
    attempts: result.attempts,
    durationMs: result.durationMs,
    error: null,
    abortedByCaller: false,
  };
}

/**
 * Fetches both allow-listed external APIs concurrently via Promise.allSettled and reports timing.
 * @param {object} config
 * @param {object} [overrides]
 */
export async function fetchExternalEnrichment(config, overrides = {}) {
  const startMs = performance.now();
  const [weatherOutcome, profilesOutcome] = await Promise.allSettled([
    fetchWeatherAlert(config, overrides.weatherOverrides || overrides),
    fetchExternalProfiles(config, overrides.profileOverrides || overrides),
  ]);

  const weather =
    weatherOutcome.status === 'fulfilled'
      ? weatherOutcome.value
      : {
          ok: false,
          source: 'fallback',
          endpoint: config.apiAllowList.endpoints.openMeteo,
          data: createFallbackWeather(config.campus?.city),
          statusCode: null,
          attempts: 0,
          durationMs: 0,
          error: 'Weather fetch promise rejected unexpectedly.',
          abortedByCaller: false,
        };

  const profiles =
    profilesOutcome.status === 'fulfilled'
      ? profilesOutcome.value
      : {
          ok: false,
          source: 'fallback',
          endpoint: config.apiAllowList.endpoints.rickAndMorty,
          data: getFallbackProfiles(),
          statusCode: null,
          attempts: 0,
          durationMs: 0,
          error: 'Profiles fetch promise rejected unexpectedly.',
          abortedByCaller: false,
        };

  return {
    weather,
    profiles,
    totalDurationMs: Math.round((performance.now() - startMs) * 100) / 100,
  };
}
