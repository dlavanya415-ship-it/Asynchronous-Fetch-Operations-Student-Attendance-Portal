import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  fetchExternalEnrichment,
  fetchExternalProfiles,
  fetchWeatherAlert,
  parseOpenMeteoPayload,
  parseRickAndMortyPayload,
  resilientFetchJson,
} from '../src/api/externalClient.mjs';
import {
  mergeExternalData,
  queryAttendanceRecords,
  recordsToCsv,
  seedAttendanceRecords,
} from '../src/core/attendanceEngine.mjs';
import {
  clampPagination,
  escapeCsvCell,
  sanitizeAvatarUrl,
  validateAllowedUrl,
  validateConfig,
  validateSearchQuery,
} from '../src/core/validation.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const rawConfig = JSON.parse(readFileSync(path.join(ROOT_DIR, 'config/attendance.config.json'), 'utf8'));
const config = validateConfig(rawConfig);

function makeJsonResponse(body, status = 200, statusText = 'OK', contentType = 'application/json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    async json() {
      return body;
    },
  };
}

test('config/attendance.config.json validates with 50,000 dataset size and strict allow-list', () => {
  assert.equal(config.datasetSize, 50000);
  assert.ok(config.defaultPageSize >= config.minPageSize && config.defaultPageSize <= config.maxPageSize);
  assert.ok(config.maxQueryLength > 0);
  assert.ok(config.debounceMs > 0);
  assert.ok(config.fetchTimeoutMs > 0);
  assert.ok(config.maxRetries >= 1);
  assert.ok(config.apiAllowList.origins.includes('https://api.open-meteo.com'));
  assert.ok(config.apiAllowList.origins.includes('https://rickandmortyapi.com'));
  assert.ok(config.timingBudgetsMs.seed > 0);
  assert.ok(config.timingBudgetsMs.filter > 0);
  assert.ok(config.timingBudgetsMs.render > 0);
});

test('URL allow-list rejects insecure schemes, credentials, control chars, and spoofed hosts', () => {
  const origins = config.apiAllowList.origins;
  assert.equal(validateAllowedUrl('https://api.open-meteo.com/v1/forecast?latitude=45', origins).ok, true);
  assert.equal(validateAllowedUrl('https://rickandmortyapi.com/api/character', origins).ok, true);

  assert.equal(validateAllowedUrl('http://api.open-meteo.com/v1/forecast', origins).ok, false);
  assert.equal(validateAllowedUrl('javascript:alert(1)', origins).ok, false);
  assert.equal(validateAllowedUrl('data:text/html,<script>alert(1)</script>', origins).ok, false);
  assert.equal(validateAllowedUrl('https://api.open-meteo.com.evil.example/v1/forecast', origins).ok, false);
  assert.equal(validateAllowedUrl('https://user:pass@api.open-meteo.com/v1/forecast', origins).ok, false);
  assert.equal(validateAllowedUrl('https://api.open-meteo.com/v1/forecast\nX-Inject: 1', origins).ok, false);
  assert.equal(validateAllowedUrl('', origins).ok, false);
  assert.equal(validateAllowedUrl(null, origins).ok, false);
});

test('resilientFetchJson retries transient 500 errors with backoff and succeeds', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    if (calls < 3) {
      return makeJsonResponse({ error: 'temporary' }, 500, 'Server Error');
    }
    return makeJsonResponse({ ok: true, value: 42 }, 200, 'OK');
  };

  const result = await resilientFetchJson(config.apiAllowList.endpoints.openMeteo, {
    allowedOrigins: config.apiAllowList.origins,
    fetchImpl: mockFetch,
    maxRetries: 2,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 5,
    randomFn: () => 0,
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.data, { ok: true, value: 42 });
  assert.ok(result.durationMs >= 0);
});

test('resilientFetchJson does NOT retry non-retryable 404 responses', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return makeJsonResponse({ error: 'not found' }, 404, 'Not Found');
  };

  const result = await resilientFetchJson(config.apiAllowList.endpoints.rickAndMorty, {
    allowedOrigins: config.apiAllowList.origins,
    fetchImpl: mockFetch,
    maxRetries: 3,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 5,
  });

  assert.equal(result.ok, false);
  assert.equal(calls, 1);
  assert.equal(result.attempts, 1);
  assert.equal(result.statusCode, 404);
});

test('resilientFetchJson aborts stalled requests via AbortController timeout and returns error', async () => {
  let calls = 0;
  const stalledFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      calls += 1;
      init.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        reject(err);
      });
    });

  const result = await resilientFetchJson(config.apiAllowList.endpoints.openMeteo, {
    allowedOrigins: config.apiAllowList.origins,
    fetchImpl: stalledFetch,
    timeoutMs: 15,
    maxRetries: 1,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 5,
    randomFn: () => 0,
  });

  assert.equal(result.ok, false);
  assert.equal(calls, 2);
  assert.equal(result.abortedByCaller, false);
  assert.match(result.error, /timed out/i);
});

test('resilientFetchJson stops immediately when caller AbortSignal cancels', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return makeJsonResponse({}, 200);
  };

  const result = await resilientFetchJson(config.apiAllowList.endpoints.openMeteo, {
    allowedOrigins: config.apiAllowList.origins,
    fetchImpl: mockFetch,
    signal: controller.signal,
  });

  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.equal(result.abortedByCaller, true);
});

test('fetchWeatherAlert and fetchExternalProfiles gracefully fall back on malformed JSON or wrong content-type', async () => {
  const htmlFetch = async () => makeJsonResponse('<html>error</html>', 200, 'OK', 'text/html');
  const weatherRes = await fetchWeatherAlert(config, {
    fetchImpl: htmlFetch,
    maxRetries: 0,
  });
  assert.equal(weatherRes.ok, false);
  assert.equal(weatherRes.source, 'fallback');
  assert.equal(typeof weatherRes.data.temperatureC, 'number');

  const badJsonFetch = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: () => 'application/json' },
    async json() {
      throw new SyntaxError('Unexpected token < in JSON');
    },
  });
  const profileRes = await fetchExternalProfiles(config, {
    fetchImpl: badJsonFetch,
    maxRetries: 0,
  });
  assert.equal(profileRes.ok, false);
  assert.equal(profileRes.source, 'fallback');
  assert.ok(Array.isArray(profileRes.data) && profileRes.data.length > 0);
});

test('API payload parsers reject malformed schemas and sanitize untrusted avatar URLs', () => {
  assert.equal(parseOpenMeteoPayload(null).ok, false);
  assert.equal(parseOpenMeteoPayload({ current: { temperature_2m: 999, wind_speed_10m: -5 } }).ok, false);
  assert.equal(parseRickAndMortyPayload({ results: [] }).ok, false);

  const parsed = parseRickAndMortyPayload(
    {
      results: [
        {
          id: 1,
          name: 'Dr.\u0007 <script>alert(1)</script> Rivera',
          species: 'Human',
          origin: { name: 'Earth\u0000 Campus' },
          status: 'Alive',
          image: 'javascript:alert(1)',
        },
        {
          id: 2,
          name: 'Safe Mentor',
          species: 'Human',
          origin: { name: 'Northgate' },
          status: 'Alive',
          image: 'https://rickandmortyapi.com/api/character/avatar/2.jpeg',
        },
      ],
    },
    config.apiAllowList.avatarOrigins
  );

  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.length, 2);
  assert.equal(parsed.data[0].avatarUrl, null);
  assert.equal(parsed.data[0].name.includes('\u0007'), false);
  assert.equal(parsed.data[1].avatarUrl, 'https://rickandmortyapi.com/api/character/avatar/2.jpeg');
  assert.equal(sanitizeAvatarUrl('https://evil.example/api/character/avatar/1.jpeg', config.apiAllowList.avatarOrigins), null);
});

test('fetchExternalEnrichment handles mixed success/failure concurrently', async () => {
  const mixedFetch = async (url) => {
    if (url.includes('open-meteo.com')) {
      return makeJsonResponse({
        current: {
          temperature_2m: 9.5,
          relative_humidity_2m: 82,
          wind_speed_10m: 22.1,
          weather_code: 63,
          time: '2026-11-18T08:00',
        },
      });
    }
    return makeJsonResponse({ error: 'down' }, 503, 'Unavailable');
  };

  const enrichment = await fetchExternalEnrichment(config, {
    fetchImpl: mixedFetch,
    maxRetries: 1,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 5,
    randomFn: () => 0,
  });

  assert.equal(enrichment.weather.source, 'live');
  assert.equal(enrichment.weather.data.condition, 'Heavy Rain');
  assert.equal(enrichment.weather.data.severity, 'caution');
  assert.equal(enrichment.profiles.source, 'fallback');
  assert.ok(enrichment.totalDurationMs >= 0);
});

test('input validation handles null, blank, control chars, oversized queries, and out-of-bounds pagination', () => {
  assert.equal(validateSearchQuery(null, config.maxQueryLength).query, '');
  assert.equal(validateSearchQuery('   \t\n  ', config.maxQueryLength).wasBlank, true);

  const ctrl = validateSearchQuery('maya\u0000\u0007patel', config.maxQueryLength);
  assert.equal(ctrl.query, 'maya patel');
  assert.equal(ctrl.sanitized, true);
  assert.ok(ctrl.warning);

  const oversized = validateSearchQuery('a'.repeat(config.maxQueryLength + 40), config.maxQueryLength);
  assert.equal(oversized.query.length, config.maxQueryLength);
  assert.equal(oversized.truncated, true);
  assert.ok(oversized.warning);

  const clampedLow = clampPagination(-10, 2, 500, config);
  assert.equal(clampedLow.page, 1);
  assert.equal(clampedLow.pageSize, config.minPageSize);
  assert.equal(clampedLow.clamped, true);

  const clampedHigh = clampPagination(999999, 9999, 250, config);
  assert.equal(clampedHigh.pageSize, config.maxPageSize);
  assert.equal(clampedHigh.page, 3);
  assert.equal(clampedHigh.clamped, true);

  const nanPage = clampPagination(Number.NaN, Number.NaN, 0, config);
  assert.equal(nanPage.page, 1);
  assert.equal(nanPage.totalPages, 1);
  assert.equal(nanPage.displayStart, 0);
  assert.equal(nanPage.displayEnd, 0);
});

test('empty dataset filters, sorts, and paginates safely without throwing', () => {
  const result = queryAttendanceRecords([], { query: 'test', page: 5, pageSize: 25, sortBy: 'name', sortDir: 'desc' }, config);
  assert.equal(result.items.length, 0);
  assert.equal(result.summary.total, 0);
  assert.equal(result.summary.presentRate, 0);
  assert.equal(result.pagination.page, 1);
  assert.equal(result.pagination.totalPages, 1);
});

test('CSV export neutralizes spreadsheet formula injection', () => {
  assert.equal(escapeCsvCell('=CMD|"/C calc"!A0'), '"\'=CMD|""/C calc""!A0"');
  assert.equal(escapeCsvCell('+SUM(A1:A2)'), "'+SUM(A1:A2)");
  assert.equal(escapeCsvCell('@evil'), "'@evil");
  const csv = recordsToCsv([
    {
      rollNo: 'STU-100001',
      name: '=HYPERLINK("https://evil.example")',
      department: 'Computer Science',
      section: 'A1',
      date: '2026-11-01',
      checkIn: '08:12',
      status: 'Present',
      attendanceRate: 98.4,
      weatherFlag: false,
      weatherLabel: 'Clear Skies',
      advisorName: 'Elena Morales',
      advisorOrigin: 'Northgate',
      note: 'Normal check-in',
    },
  ]);
  assert.match(csv, /'=HYPERLINK/);
});

test('static security check confirms zero unsafe DOM or code-eval sinks in src/', () => {
  const files = [
    'src/app.mjs',
    'src/api/externalClient.mjs',
    'src/core/attendanceEngine.mjs',
    'src/core/validation.mjs',
    'src/ui/domRenderer.mjs',
  ];
  const forbidden = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\s*\(|new\s+Function)\b/;
  for (const relPath of files) {
    const content = readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
    assert.equal(forbidden.test(content), false, `Forbidden unsafe sink found in ${relPath}`);
  }
});

test('50,000-record seed, merge, filter, sort, and paginate stay within configured timing budgets', () => {
  const seeded = seedAttendanceRecords(config);
  assert.equal(seeded.records.length, 50000);
  assert.equal(seeded.rejectedCount, 0);
  assert.ok(
    seeded.seedDurationMs <= config.timingBudgetsMs.seed,
    `Seed time ${seeded.seedDurationMs}ms exceeded budget ${config.timingBudgetsMs.seed}ms`
  );

  const merged = mergeExternalData(
    seeded.records,
    {
      source: 'live',
      data: [{ id: 1, name: 'Elena Morales', species: 'Human', origin: 'Earth', status: 'Alive', avatarUrl: null }],
    },
    {
      source: 'live',
      data: { condition: 'Heavy Rain', severity: 'caution', advisory: 'Transit caution.' },
    }
  );
  assert.ok(merged.weatherImpactedCount > 0);
  assert.ok(
    merged.mergeDurationMs <= config.timingBudgetsMs.merge,
    `Merge time ${merged.mergeDurationMs}ms exceeded budget ${config.timingBudgetsMs.merge}ms`
  );

  const filtered = queryAttendanceRecords(
    seeded.records,
    { query: 'maya', department: 'All', status: 'All', sortBy: 'attendanceRate', sortDir: 'desc', page: 2, pageSize: 25 },
    config
  );
  assert.ok(filtered.summary.total > 0);
  assert.ok(filtered.items.length <= 25);
  assert.ok(
    filtered.filterDurationMs <= config.timingBudgetsMs.filter,
    `Filter+sort time ${filtered.filterDurationMs}ms exceeded budget ${config.timingBudgetsMs.filter}ms`
  );

  // Verify descending sort order
  for (let i = 1; i < filtered.items.length; i += 1) {
    assert.ok(filtered.items[i - 1].attendanceRate >= filtered.items[i].attendanceRate);
  }
});
