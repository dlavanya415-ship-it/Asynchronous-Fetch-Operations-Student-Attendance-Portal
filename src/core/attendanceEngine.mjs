/**
 * Pure ES2022+ 50,000-record attendance dataset engine.
 * Handles deterministic seeding, external API enrichment merging, validation,
 * fast single-pass filtering, sorting, pagination clamping, CSV export, and debounce.
 */

import {
  clampPagination,
  escapeCsvCell,
  sanitizeText,
  validateAttendanceRecord,
  validateSearchQuery,
} from './validation.mjs';

const FIRST_NAMES = [
  'Aarav', 'Maya', 'Liam', 'Sofia', 'Noah', 'Zoe', 'Ethan', 'Priya', 'Lucas', 'Hana',
  'Oliver', 'Amara', 'Daniel', 'Chloe', 'Mateo', 'Nadia', 'Samuel', 'Elena', 'Arjun', 'Grace',
  'Isaac', 'Mei', 'Benjamin', 'Tessa', 'Caleb', 'Sora', 'Henry', 'Aisha', 'Owen', 'Freya',
  'Gabriel', 'Riya', 'Nathan', 'Camila', 'Leo', 'Iris', 'Adrian', 'Layla', 'Victor', 'Clara',
];

const LAST_NAMES = [
  'Patel', 'Nguyen', 'Smith', 'Garcia', 'Kim', 'Okafor', 'Jensen', 'Rivera', 'Sharma', 'Miller',
  'Tanaka', 'Brooks', 'Rossi', 'Kowalski', 'Bennett', 'Das', 'Fernandez', 'Wright', 'Haddad', 'Sato',
  'Morales', 'Cho', 'Hayes', 'Silva', 'Kapoor', 'Larsen', 'Ibrahim', 'Foster', 'Alvarez', 'Park',
  'Murphy', 'Bhatt', 'Sullivan', 'Costa', 'Ahmed', 'Clarke', 'Vargas', 'Novak', 'Reed', 'Singh',
];

const NOTES = [
  'ID card verified at hall scanner.',
  'Morning lab check-in logged normally.',
  'Transit delay noted on regional rail.',
  'Medical documentation filed with office.',
  'Excused for inter-campus robotics symposium.',
  'Late entry following advisor meeting.',
  'Swipe registered at East Annex terminal.',
  'No issues recorded for session.',
];

/**
 * Fast deterministic PRNG (Mulberry32).
 * @param {number} seed
 */
function createPrng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Formats an integer padded to 2 digits without allocating locale objects.
 * @param {number} num
 */
function pad2(num) {
  return num < 10 ? `0${num}` : String(num);
}

/**
 * Seeds `count` attendance records deterministically and measures duration via performance.now().
 * @param {object} config
 * @param {number} [countOverride]
 * @returns {{ records: Array<object>, seedDurationMs: number, validCount: number, rejectedCount: number }}
 */
export function seedAttendanceRecords(config, countOverride) {
  const startMs = performance.now();
  const targetCount =
    Number.isInteger(countOverride) && countOverride >= 0 ? countOverride : config.datasetSize;
  const rng = createPrng(Number.isInteger(config.seedValue) ? config.seedValue : 20261224);

  const departments = Array.isArray(config.departments) && config.departments.length > 0
    ? config.departments
    : ['Computer Science', 'Electrical Engineering', 'Applied Mathematics'];
  const sections = Array.isArray(config.sections) && config.sections.length > 0
    ? config.sections
    : ['A1', 'A2', 'B1'];
  const statuses = Array.isArray(config.statuses) && config.statuses.length > 0
    ? config.statuses
    : ['Present', 'Absent', 'Late', 'Excused'];

  // Pre-build 20 realistic Fall 2026 session dates.
  const sessionDates = [];
  for (let day = 1; day <= 20; day += 1) {
    sessionDates.push(`2026-11-${pad2(day)}`);
  }

  const records = new Array(targetCount);
  let validCount = 0;
  let rejectedCount = 0;

  for (let i = 0; i < targetCount; i += 1) {
    const first = FIRST_NAMES[Math.floor(rng() * FIRST_NAMES.length)];
    const last = LAST_NAMES[Math.floor(rng() * LAST_NAMES.length)];
    const name = `${first} ${last}`;
    const rollNo = `STU-${String(100001 + i)}`;
    const department = departments[Math.floor(rng() * departments.length)];
    const section = sections[Math.floor(rng() * sections.length)];
    const date = sessionDates[Math.floor(rng() * sessionDates.length)];

    // Realistic distribution: ~74% Present, ~10% Late, ~10% Absent, ~6% Excused
    const roll = rng();
    let status = statuses[0];
    if (roll > 0.94 && statuses.includes('Excused')) {
      status = 'Excused';
    } else if (roll > 0.84 && statuses.includes('Absent')) {
      status = 'Absent';
    } else if (roll > 0.74 && statuses.includes('Late')) {
      status = 'Late';
    } else {
      status = statuses[0];
    }

    const baseRate =
      status === 'Present'
        ? 86 + rng() * 14
        : status === 'Late'
          ? 70 + rng() * 22
          : status === 'Excused'
            ? 74 + rng() * 20
            : 48 + rng() * 34;
    const attendanceRate = Math.round(baseRate * 10) / 10;

    let checkIn = '—';
    let checkInMinutes = 9999;
    if (status === 'Present') {
      const hour = 8 + Math.floor(rng() * 1);
      const min = Math.floor(rng() * 56);
      checkIn = `${pad2(hour)}:${pad2(min)}`;
      checkInMinutes = hour * 60 + min;
    } else if (status === 'Late') {
      const hour = 9;
      const min = 5 + Math.floor(rng() * 48);
      checkIn = `${pad2(hour)}:${pad2(min)}`;
      checkInMinutes = hour * 60 + min;
    }

    const note = NOTES[Math.floor(rng() * NOTES.length)];
    const record = {
      id: i + 1,
      rollNo,
      name,
      department,
      section,
      date,
      checkIn,
      checkInMinutes,
      status,
      attendanceRate,
      note,
      weatherFlag: false,
      weatherLabel: 'Normal',
      weatherNote: 'Baseline campus conditions.',
      advisorName: 'Unassigned',
      advisorOrigin: 'Campus Faculty',
      advisorSpecies: 'Faculty Mentor',
      advisorStatus: 'Active',
      advisorAvatarUrl: null,
      advisorSource: 'local',
      _search: `${rollNo} ${name} ${department} ${section} ${status} ${date}`.toLowerCase(),
    };

    if (validateAttendanceRecord(record, statuses)) {
      records[validCount] = record;
      validCount += 1;
    } else {
      rejectedCount += 1;
    }
  }

  records.length = validCount;
  const seedDurationMs = Math.round((performance.now() - startMs) * 100) / 100;
  return { records, seedDurationMs, validCount, rejectedCount };
}

/**
 * Merges fetched external profiles and campus weather alerts onto seeded attendance records.
 * Sanitizes external fields defensively before storing them on records.
 * @param {Array<object>} records
 * @param {{ source?: string, data?: Array<object> }} profilesResult
 * @param {{ source?: string, data?: object }} weatherResult
 * @returns {{ records: Array<object>, mergeDurationMs: number, weatherImpactedCount: number, mergedProfilesCount: number }}
 */
export function mergeExternalData(records, profilesResult, weatherResult) {
  const startMs = performance.now();
  const safeRecords = Array.isArray(records) ? records : [];
  const profileList = Array.isArray(profilesResult?.data) ? profilesResult.data : [];
  const profileSource = profilesResult?.source === 'live' ? 'live' : 'fallback';
  const weatherData = weatherResult?.data || null;
  const weatherSource = weatherResult?.source === 'live' ? 'live' : 'fallback';
  const hasAdvisory = weatherData && (weatherData.severity === 'caution' || weatherData.severity === 'alert');
  const weatherCondition = sanitizeText(weatherData?.condition, 48, 'Clear Skies');
  const weatherAdvisory = sanitizeText(weatherData?.advisory, 160, 'Normal attendance policy applies.');

  let weatherImpactedCount = 0;

  for (let i = 0; i < safeRecords.length; i += 1) {
    const rec = safeRecords[i];

    if (profileList.length > 0) {
      const profile = profileList[i % profileList.length];
      rec.advisorName = sanitizeText(profile?.name, 60, 'Campus Mentor');
      rec.advisorOrigin = sanitizeText(profile?.origin, 60, 'Partner Campus');
      rec.advisorSpecies = sanitizeText(profile?.species, 40, 'Exchange Cohort');
      rec.advisorStatus = sanitizeText(profile?.status, 24, 'Active');
      rec.advisorAvatarUrl = typeof profile?.avatarUrl === 'string' ? profile.avatarUrl : null;
      rec.advisorSource = profileSource;
    }

    // Flag Late / Absent / Excused commuters during active caution or severe weather alerts
    // (plus deterministic 1-in-22 check-in cohort under nominal conditions for clear weather auditability)
    const isImpacted = hasAdvisory
      ? rec.status === 'Late' || rec.status === 'Absent' || rec.status === 'Excused'
      : rec.status === 'Late' && rec.id % 4 === 0;

    rec.weatherFlag = Boolean(isImpacted);
    rec.weatherLabel = isImpacted
      ? hasAdvisory
        ? `${weatherCondition} Advisory`
        : 'Commute Delay Check'
      : weatherCondition;
    rec.weatherNote = isImpacted
      ? `${weatherAdvisory} (${weatherSource === 'live' ? 'Live Open-Meteo' : 'Offline Fallback'})`
      : `Condition at check-in: ${weatherCondition}.`;

    if (isImpacted) {
      weatherImpactedCount += 1;
    }
  }

  const mergeDurationMs = Math.round((performance.now() - startMs) * 100) / 100;
  return {
    records: safeRecords,
    mergeDurationMs,
    weatherImpactedCount,
    mergedProfilesCount: profileList.length,
  };
}

/**
 * Compares two records by the selected sort column.
 * @param {object} a
 * @param {object} b
 * @param {string} sortBy
 * @param {'asc' | 'desc'} sortDir
 */
function compareRecords(a, b, sortBy, sortDir) {
  const factor = sortDir === 'desc' ? -1 : 1;
  switch (sortBy) {
    case 'attendanceRate':
      return (a.attendanceRate - b.attendanceRate) * factor;
    case 'checkIn':
      return (a.checkInMinutes - b.checkInMinutes) * factor;
    case 'name':
      return a.name.localeCompare(b.name) * factor;
    case 'department':
      return a.department.localeCompare(b.department) * factor;
    case 'status':
      return a.status.localeCompare(b.status) * factor;
    case 'date':
      return (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) * factor;
    case 'rollNo':
    default:
      return (a.id - b.id) * factor;
  }
}

const VALID_SORT_FIELDS = new Set([
  'rollNo',
  'name',
  'department',
  'status',
  'attendanceRate',
  'date',
  'checkIn',
]);

/**
 * Validates query state, performs single-pass filtering + summary aggregation across all records,
 * sorts matches, clamps pagination, and reports measured filterDurationMs.
 *
 * @param {Array<object>} records
 * @param {object} state
 * @param {object} config
 */
export function queryAttendanceRecords(records, state = {}, config = {}) {
  const startMs = performance.now();
  const safeRecords = Array.isArray(records) ? records : [];
  const queryInfo = validateSearchQuery(state.query, config.maxQueryLength);
  const needle = queryInfo.query.toLowerCase();
  const deptFilter = typeof state.department === 'string' && state.department !== 'All' ? state.department : null;
  const statusFilter = typeof state.status === 'string' && state.status !== 'All' ? state.status : null;
  const weatherOnly = Boolean(state.weatherOnly);
  const sortBy = VALID_SORT_FIELDS.has(state.sortBy) ? state.sortBy : 'rollNo';
  const sortDir = state.sortDir === 'desc' ? 'desc' : 'asc';

  const matched = [];
  let presentCount = 0;
  let absentCount = 0;
  let lateCount = 0;
  let excusedCount = 0;
  let weatherImpactedCount = 0;
  let rateSum = 0;

  for (let i = 0; i < safeRecords.length; i += 1) {
    const rec = safeRecords[i];
    if (deptFilter && rec.department !== deptFilter) {
      continue;
    }
    if (statusFilter && rec.status !== statusFilter) {
      continue;
    }
    if (weatherOnly && !rec.weatherFlag) {
      continue;
    }
    if (needle && !rec._search.includes(needle)) {
      continue;
    }

    matched.push(rec);
    rateSum += rec.attendanceRate;
    if (rec.weatherFlag) {
      weatherImpactedCount += 1;
    }
    if (rec.status === 'Present') {
      presentCount += 1;
    } else if (rec.status === 'Absent') {
      absentCount += 1;
    } else if (rec.status === 'Late') {
      lateCount += 1;
    } else if (rec.status === 'Excused') {
      excusedCount += 1;
    }
  }

  // Skip sorting when already in natural ascending rollNo order.
  if (!(sortBy === 'rollNo' && sortDir === 'asc') && matched.length > 1) {
    matched.sort((a, b) => compareRecords(a, b, sortBy, sortDir));
  }

  const pagination = clampPagination(state.page, state.pageSize, matched.length, config);
  const pageItems = matched.slice(pagination.startIndex, pagination.endIndex);
  const filterDurationMs = Math.round((performance.now() - startMs) * 100) / 100;

  const avgAttendanceRate =
    matched.length > 0 ? Math.round((rateSum / matched.length) * 10) / 10 : 0;

  return {
    items: pageItems,
    matchedRecords: matched,
    pagination,
    queryInfo,
    sortBy,
    sortDir,
    summary: {
      total: matched.length,
      datasetTotal: safeRecords.length,
      present: presentCount,
      absent: absentCount,
      late: lateCount,
      excused: excusedCount,
      presentRate: matched.length > 0 ? Math.round((presentCount / matched.length) * 1000) / 10 : 0,
      avgAttendanceRate,
      weatherImpacted: weatherImpactedCount,
    },
    filterDurationMs,
  };
}

/**
 * Exports rows to RFC 4180 CSV with spreadsheet formula-injection neutralization.
 * @param {Array<object>} rows
 * @returns {string}
 */
export function recordsToCsv(rows) {
  const header = [
    'Roll No',
    'Student Name',
    'Department',
    'Section',
    'Date',
    'Check-In',
    'Status',
    'Attendance Rate (%)',
    'Weather Flag',
    'Weather Context',
    'Mentor Profile',
    'Mentor Origin',
    'Notes',
  ];

  const lines = [header.join(',')];
  const safeRows = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < safeRows.length; i += 1) {
    const r = safeRows[i];
    lines.push(
      [
        escapeCsvCell(r.rollNo),
        escapeCsvCell(r.name),
        escapeCsvCell(r.department),
        escapeCsvCell(r.section),
        escapeCsvCell(r.date),
        escapeCsvCell(r.checkIn),
        escapeCsvCell(r.status),
        escapeCsvCell(r.attendanceRate),
        escapeCsvCell(r.weatherFlag ? 'Flagged' : 'Clear'),
        escapeCsvCell(r.weatherLabel),
        escapeCsvCell(r.advisorName),
        escapeCsvCell(r.advisorOrigin),
        escapeCsvCell(r.note),
      ].join(',')
    );
  }
  return lines.join('\n');
}

/**
 * Standard debounce wrapper with explicit cancel() support.
 * @template {(...args: any[]) => void} T
 * @param {T} fn
 * @param {number} waitMs
 */
export function debounce(fn, waitMs = 200) {
  let timerId = null;
  const safeWait = Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : 200;

  function debounced(...args) {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    timerId = setTimeout(() => {
      timerId = null;
      fn(...args);
    }, safeWait);
  }

  debounced.cancel = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  return debounced;
}
