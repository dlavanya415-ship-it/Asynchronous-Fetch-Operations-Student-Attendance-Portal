/**
 * XSS-safe DOM rendering layer.
 * Uses strictly document.createElement, textContent, and DocumentFragment.
 * Avoids all raw HTML injection and dynamic string-parsing DOM APIs.
 */

import { sanitizeAvatarUrl, sanitizeText } from '../core/validation.mjs';

function formatNumber(num) {
  return Number.isFinite(num) ? Math.round(num).toLocaleString('en-US') : '0';
}

function getStatusClass(status) {
  switch (status) {
    case 'Present':
      return 'status-text status-present';
    case 'Late':
      return 'status-text status-late';
    case 'Absent':
      return 'status-text status-absent';
    default:
      return 'status-text status-excused';
  }
}

function getInitials(name) {
  const cleaned = sanitizeText(name, 60, 'M');
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return 'M';
  }
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) {
    el.className = className;
  }
  if (text !== undefined && text !== null) {
    el.textContent = String(text);
  }
  return el;
}

/**
 * Renders geometry-matched skeleton rows while initial seed/fetch runs.
 * @param {HTMLElement} tbody
 * @param {number} rowCount
 */
export function renderSkeletonRows(tbody, rowCount = 10) {
  const fragment = document.createDocumentFragment();
  const widths = [74, 118, 128, 38, 82, 46, 56, 48, 64, 96];

  for (let i = 0; i < rowCount; i += 1) {
    const tr = document.createElement('tr');
    tr.className = 'is-skeleton';
    for (let c = 0; c < widths.length; c += 1) {
      const td = document.createElement('td');
      if (c === 5 || c === 7) {
        td.className = 'align-right';
      }
      const bar = createEl('span', 'skeleton-bar');
      bar.style.width = `${widths[c]}px`;
      td.appendChild(bar);
      tr.appendChild(td);
    }
    fragment.appendChild(tr);
  }

  tbody.replaceChildren(fragment);
}

/**
 * Renders paginated attendance rows with pure textContent + DocumentFragment and returns renderMs.
 * @param {HTMLElement} tbody
 * @param {Array<object>} rows
 * @param {(record: object) => void} onSelectRecord
 * @returns {number}
 */
export function renderAttendanceRows(tbody, rows, onSelectRecord) {
  const startMs = performance.now();
  const fragment = document.createDocumentFragment();

  for (let i = 0; i < rows.length; i += 1) {
    const rec = rows[i];
    const tr = document.createElement('tr');
    tr.dataset.recordId = String(rec.id);

    const tdRoll = createEl('td', 'cell-mono', rec.rollNo);

    const tdName = document.createElement('td');
    const nameBtn = createEl('button', 'cell-student-btn', rec.name);
    nameBtn.type = 'button';
    nameBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      onSelectRecord(rec);
    });
    tdName.appendChild(nameBtn);

    const tdDept = createEl('td', '', rec.department);
    const tdSection = createEl('td', 'cell-mono cell-muted', rec.section);
    const tdDate = createEl('td', 'cell-mono cell-muted', rec.date);
    const tdCheckIn = createEl('td', 'align-right cell-mono', rec.checkIn);

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(createEl('span', getStatusClass(rec.status), rec.status));

    const tdRate = createEl('td', 'align-right cell-mono', `${rec.attendanceRate.toFixed(1)}%`);

    const tdWeather = document.createElement('td');
    if (rec.weatherFlag) {
      tdWeather.appendChild(createEl('span', 'weather-flag-text', 'Flagged'));
    } else {
      tdWeather.appendChild(createEl('span', 'weather-clear-text', 'Clear'));
    }

    const tdMentor = createEl('td', 'cell-muted', rec.advisorName);

    tr.append(tdRoll, tdName, tdDept, tdSection, tdDate, tdCheckIn, tdStatus, tdRate, tdWeather, tdMentor);
    tr.addEventListener('click', () => onSelectRecord(rec));
    fragment.appendChild(tr);
  }

  tbody.replaceChildren(fragment);
  return Math.round((performance.now() - startMs) * 100) / 100;
}

/**
 * Updates KPI strip using filtered aggregate summary counts.
 * @param {Record<string, HTMLElement>} els
 * @param {object} summary
 */
export function renderSummaryKpis(els, summary) {
  els.total.textContent = formatNumber(summary.total);
  els.totalSub.textContent = `of ${formatNumber(summary.datasetTotal)} total`;
  els.presentRate.textContent = `${summary.presentRate.toFixed(1)}%`;
  els.presentSub.textContent = `${formatNumber(summary.present)} present`;
  els.absentLate.textContent = formatNumber(summary.absent + summary.late);
  els.absentLateSub.textContent = `${formatNumber(summary.absent)} absent · ${formatNumber(summary.late)} late`;
  els.weatherFlagged.textContent = formatNumber(summary.weatherImpacted);
  els.avgRate.textContent = `Avg attendance ${summary.avgAttendanceRate.toFixed(1)}%`;
}

/**
 * Renders Open-Meteo weather advisory card safely.
 * @param {Record<string, HTMLElement>} els
 * @param {{ source: string, data: object, error: string | null }} weatherResult
 */
export function renderWeatherPanel(els, weatherResult) {
  const data = weatherResult.data;
  const isLive = weatherResult.source === 'live';

  els.sourceLabel.textContent = isLive ? 'Live' : 'Offline Fallback';
  els.sourceLabel.className = `weather-source ${isLive ? 'is-live' : 'is-fallback'}`;
  els.temp.textContent = `${data.temperatureC.toFixed(1)}°C`;
  els.condition.textContent = data.condition;
  els.meta.textContent = `${data.location} · Humidity ${data.humidityPct}% · Wind ${data.windKmh.toFixed(1)} km/h`;
  els.advisory.textContent = weatherResult.error
    ? `${data.advisory} (${weatherResult.error})`
    : data.advisory;
}

/**
 * Updates aria-sort attributes and directional arrows on sortable table headers.
 * @param {NodeListOf<HTMLButtonElement>} sortButtons
 * @param {string} sortBy
 * @param {'asc' | 'desc'} sortDir
 */
export function renderSortHeaders(sortButtons, sortBy, sortDir) {
  sortButtons.forEach((btn) => {
    const field = btn.dataset.sort;
    const th = btn.closest('th');
    const indicator = btn.querySelector('.sort-indicator');
    if (field === sortBy) {
      if (th) {
        th.setAttribute('aria-sort', sortDir === 'asc' ? 'ascending' : 'descending');
      }
      if (indicator) {
        indicator.textContent = sortDir === 'asc' ? '↑' : '↓';
      }
    } else {
      if (th) {
        th.setAttribute('aria-sort', 'none');
      }
      if (indicator) {
        indicator.textContent = '';
      }
    }
  });
}

/**
 * Updates pagination bar controls and disabled states.
 * @param {Record<string, HTMLElement>} els
 * @param {object} pagination
 */
export function renderPagination(els, pagination) {
  els.summary.textContent = `Showing ${formatNumber(pagination.displayStart)}–${formatNumber(pagination.displayEnd)} of ${formatNumber(pagination.totalItems)} records`;
  els.pageJump.value = String(pagination.page);
  els.pageJump.max = String(pagination.totalPages);
  els.pageTotal.textContent = `of ${formatNumber(pagination.totalPages)}`;

  els.firstBtn.disabled = pagination.page <= 1;
  els.prevBtn.disabled = pagination.page <= 1;
  els.nextBtn.disabled = pagination.page >= pagination.totalPages;
  els.lastBtn.disabled = pagination.page >= pagination.totalPages;
}

/**
 * Renders the External Data Sources & Resilience diagnostic cards.
 * @param {HTMLElement} container
 * @param {{ weather: object, profiles: object }} enrichment
 */
export function renderSourcesPanel(container, enrichment) {
  const fragment = document.createDocumentFragment();
  const entries = [
    {
      title: 'Open-Meteo Weather API',
      result: enrichment.weather,
      summary: `Condition: ${enrichment.weather.data.condition} · ${enrichment.weather.data.temperatureC.toFixed(1)}°C`,
    },
    {
      title: 'Rick and Morty Profile API',
      result: enrichment.profiles,
      summary: `Merged ${enrichment.profiles.data.length} validated cohort mentor profiles across records`,
    },
  ];

  for (const entry of entries) {
    const res = entry.result;
    const isLive = res.source === 'live';
    const card = createEl('article', 'surface-panel source-panel');

    const head = createEl('div', 'source-head');
    head.appendChild(createEl('h3', 'source-title', entry.title));
    head.appendChild(
      createEl(
        'span',
        `source-state ${isLive ? 'is-live' : 'is-fallback'}`,
        isLive ? 'Live Response' : 'Fallback Active'
      )
    );

    const urlP = createEl('p', 'source-url', res.endpoint || 'Allow-list validation blocked URL');

    const grid = createEl('div', 'source-meta-grid');
    const metrics = [
      ['HTTP Status', res.statusCode ? String(res.statusCode) : 'N/A'],
      ['Attempts', String(res.attempts)],
      ['Latency', `${res.durationMs.toFixed(1)} ms`],
    ];
    for (const [label, value] of metrics) {
      const cell = document.createElement('div');
      cell.appendChild(createEl('span', 'source-metric-label', label));
      cell.appendChild(createEl('span', 'source-metric-value', value));
      grid.appendChild(cell);
    }

    const note = createEl(
      'p',
      'source-note',
      res.error ? `Fallback reason: ${res.error} ${entry.summary}.` : entry.summary
    );

    card.append(head, urlP, grid, note);
    fragment.appendChild(card);
  }

  container.replaceChildren(fragment);
}

/**
 * Renders measured timing bars compared directly against config budgets.
 * @param {HTMLElement} container
 * @param {Record<string, number>} measured
 * @param {Record<string, number>} budgets
 */
export function renderTimingBudgets(container, measured, budgets) {
  const fragment = document.createDocumentFragment();
  const rows = [
    ['Seed 50k Records', measured.seed, budgets.seed],
    ['External API Fetch', measured.fetch, budgets.fetch],
    ['Merge & Validate', measured.merge, budgets.merge],
    ['Filter & Sort 50k', measured.filter, budgets.filter],
    ['DOM Page Render', measured.render, budgets.render],
  ];

  for (const [label, actualRaw, budgetRaw] of rows) {
    const actual = Number.isFinite(actualRaw) ? actualRaw : 0;
    const budget = Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : 100;
    const ratio = Math.min(1, actual / budget);
    const over = actual > budget;

    const rowEl = createEl('div', 'timing-row');
    rowEl.appendChild(createEl('span', 'timing-label', label));

    const track = createEl('div', 'timing-track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', `${label} timing`);
    track.setAttribute('aria-valuenow', String(Math.round(actual)));
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', String(budget));

    const fill = createEl('div', `timing-fill${over ? ' is-over' : ''}`);
    fill.style.width = '100%';
    fill.style.transform = `scaleX(${Math.max(0.02, ratio).toFixed(4)})`;
    track.appendChild(fill);

    const valuesEl = createEl('span', 'timing-values', `${actual.toFixed(2)} / ${budget} ms`);
    const statusEl = createEl(
      'span',
      `timing-status ${over ? 'is-over' : 'is-pass'}`,
      over ? 'Over Budget' : 'Within Budget'
    );

    rowEl.append(track, valuesEl, statusEl);
    fragment.appendChild(rowEl);
  }

  container.replaceChildren(fragment);
}

/**
 * Renders the concise plain-language security summary panel.
 * @param {HTMLElement} container
 * @param {object} config
 */
export function renderSecuritySummary(container, config) {
  const fragment = document.createDocumentFragment();
  const items = [
    [
      'Safe DOM Rendering',
      'Every dynamic table cell, advisory message, and drawer detail is written with textContent and DocumentFragment. Untrusted external strings can never execute as HTML or script.',
    ],
    [
      'Strict HTTPS Allow-Listing',
      `Outbound requests are restricted strictly to configured HTTPS origins (${config.apiAllowList.origins.join(', ')}), blocking plain HTTP, javascript:, data:, and embedded URL credentials.`,
    ],
    [
      'Upfront Input & Pagination Hygiene',
      `Search queries strip ASCII control characters and cap at ${config.maxQueryLength} characters. Page numbers and page sizes clamp strictly between ${config.minPageSize} and ${config.maxPageSize}.`,
    ],
    [
      'No Hardcoded Keys & Safe CSV Export',
      'Zero API secrets are embedded in client code. Exported CSV cells neutralize formula prefixes (=, +, -, @) to protect spreadsheet users.',
    ],
  ];

  for (const [title, desc] of items) {
    const item = createEl('div', 'security-item');
    item.appendChild(createEl('h3', 'security-item-title', title));
    item.appendChild(createEl('p', 'security-item-desc', desc));
    fragment.appendChild(item);
  }

  container.replaceChildren(fragment);
}

/**
 * Populates the slide-over student detail drawer safely using textContent nodes.
 * @param {Record<string, HTMLElement>} els
 * @param {object} record
 * @param {string[]} allowedAvatarOrigins
 */
export function renderDetailDrawer(els, record, allowedAvatarOrigins) {
  els.rollNo.textContent = `${record.rollNo} · ${record.section}`;
  els.title.textContent = record.name;

  const fragment = document.createDocumentFragment();

  // Section 1: Attendance Record
  const secAttendance = createEl('section', 'drawer-section');
  secAttendance.appendChild(createEl('h3', 'drawer-section-title', 'Session Record'));
  const dl1 = createEl('dl', 'detail-list');
  const pairs = [
    ['Department', record.department],
    ['Session Date', record.date],
    ['Check-In Time', record.checkIn],
    ['Status', record.status],
    ['Attendance Rate', `${record.attendanceRate.toFixed(1)}%`],
    ['Log Note', record.note],
  ];
  for (const [k, v] of pairs) {
    dl1.appendChild(createEl('dt', '', k));
    const dd = createEl('dd', k === 'Status' ? getStatusClass(v) : '', v);
    dl1.appendChild(dd);
  }
  secAttendance.appendChild(dl1);

  // Section 2: Weather Context
  const secWeather = createEl('section', 'drawer-section');
  secWeather.appendChild(createEl('h3', 'drawer-section-title', 'Weather Context'));
  const dl2 = createEl('dl', 'detail-list');
  dl2.appendChild(createEl('dt', '', 'Flag'));
  dl2.appendChild(createEl('dd', '', record.weatherFlag ? 'Advisory Impacted' : 'Clear Conditions'));
  dl2.appendChild(createEl('dt', '', 'Condition'));
  dl2.appendChild(createEl('dd', '', record.weatherLabel));
  dl2.appendChild(createEl('dt', '', 'Policy Note'));
  dl2.appendChild(createEl('dd', '', record.weatherNote));
  secWeather.appendChild(dl2);

  // Section 3: Merged External Cohort Mentor Profile
  const secMentor = createEl('section', 'drawer-section');
  secMentor.appendChild(createEl('h3', 'drawer-section-title', 'Assigned Mentor Profile'));

  const mentorCard = createEl('div', 'mentor-card');
  const avatarWrap = createEl('div', 'mentor-avatar-wrap');
  const safeAvatar = sanitizeAvatarUrl(record.advisorAvatarUrl, allowedAvatarOrigins);

  const initialsFallback = createEl('span', 'mentor-initials', getInitials(record.advisorName));
  if (safeAvatar) {
    const img = document.createElement('img');
    img.className = 'mentor-avatar-img';
    img.src = safeAvatar;
    img.alt = `${record.advisorName} profile photo`;
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      avatarWrap.replaceChildren(initialsFallback);
    });
    avatarWrap.appendChild(img);
  } else {
    avatarWrap.appendChild(initialsFallback);
  }

  const mentorText = document.createElement('div');
  mentorText.appendChild(createEl('p', 'mentor-info-name', record.advisorName));
  mentorText.appendChild(
    createEl(
      'p',
      'mentor-info-meta',
      `${record.advisorSpecies} · ${record.advisorOrigin} · ${record.advisorSource === 'live' ? 'Live API' : 'Offline Fallback'}`
    )
  );
  mentorCard.append(avatarWrap, mentorText);
  secMentor.appendChild(mentorCard);

  fragment.append(secAttendance, secWeather, secMentor);
  els.body.replaceChildren(fragment);
}
