/**
 * Student Attendance Portal bootstrap controller.
 * Loads config/attendance.config.json, validates it, seeds 50,000 records,
 * fetches allow-listed external APIs with resilient retries/timeouts, merges data,
 * and wires interactive search, filter, sort, pagination, CSV export, and drawer state.
 */

import { fetchExternalEnrichment } from './api/externalClient.mjs';
import {
  debounce,
  mergeExternalData,
  queryAttendanceRecords,
  recordsToCsv,
  seedAttendanceRecords,
} from './core/attendanceEngine.mjs';
import { validateConfig } from './core/validation.mjs';
import {
  renderAttendanceRows,
  renderDetailDrawer,
  renderPagination,
  renderSecuritySummary,
  renderSkeletonRows,
  renderSortHeaders,
  renderSourcesPanel,
  renderSummaryKpis,
  renderTimingBudgets,
  renderWeatherPanel,
} from './ui/domRenderer.mjs';

const DEFAULT_FALLBACK_CONFIG = {
  appName: 'Student Attendance Portal',
  academicTerm: 'Fall 2026 Semester',
  datasetSize: 50000,
  defaultPageSize: 25,
  minPageSize: 10,
  maxPageSize: 100,
  maxQueryLength: 120,
  debounceMs: 200,
  fetchTimeoutMs: 4500,
  maxRetries: 2,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 2000,
  seedValue: 20261224,
  campus: { name: 'Northgate Campus', city: 'Portland, OR', latitude: 45.5152, longitude: -122.6784 },
  apiAllowList: {
    origins: ['https://api.open-meteo.com', 'https://rickandmortyapi.com'],
    avatarOrigins: ['https://rickandmortyapi.com'],
    endpoints: {
      openMeteo:
        'https://api.open-meteo.com/v1/forecast?latitude=45.5152&longitude=-122.6784&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&timezone=auto',
      rickAndMorty: 'https://rickandmortyapi.com/api/character?page=1',
    },
  },
  timingBudgetsMs: { seed: 800, fetch: 5500, merge: 200, filter: 150, render: 80 },
  departments: [
    'Computer Science',
    'Electrical Engineering',
    'Applied Mathematics',
    'Mechanical Engineering',
    'Bioinformatics',
    'Economics',
  ],
  sections: ['A1', 'A2', 'B1', 'B2', 'C1', 'Lab-1', 'Lab-2'],
  statuses: ['Present', 'Absent', 'Late', 'Excused'],
};

function getElements() {
  return {
    campusMeta: document.getElementById('campus-meta'),
    refreshBtn: document.getElementById('refresh-feeds-btn'),
    testTimeoutBtn: document.getElementById('test-timeout-btn'),
    globalAlert: document.getElementById('global-alert'),
    globalAlertText: document.getElementById('global-alert-text'),
    globalAlertDismiss: document.getElementById('global-alert-dismiss'),
    weather: {
      sourceLabel: document.getElementById('weather-source-label'),
      temp: document.getElementById('weather-temp'),
      condition: document.getElementById('weather-condition'),
      meta: document.getElementById('weather-meta'),
      advisory: document.getElementById('weather-advisory'),
    },
    kpis: {
      total: document.getElementById('kpi-total'),
      totalSub: document.getElementById('kpi-total-sub'),
      presentRate: document.getElementById('kpi-present-rate'),
      presentSub: document.getElementById('kpi-present-sub'),
      absentLate: document.getElementById('kpi-absent-late'),
      absentLateSub: document.getElementById('kpi-absent-late-sub'),
      weatherFlagged: document.getElementById('kpi-weather-flagged'),
      avgRate: document.getElementById('kpi-avg-rate'),
    },
    searchInput: document.getElementById('search-input'),
    clearSearchBtn: document.getElementById('clear-search-btn'),
    departmentSelect: document.getElementById('department-select'),
    pageSizeSelect: document.getElementById('page-size-select'),
    statusTabs: document.querySelectorAll('#status-tabs .segment-btn'),
    weatherFilterBtn: document.getElementById('weather-filter-btn'),
    exportCsvBtn: document.getElementById('export-csv-btn'),
    queryFeedback: document.getElementById('query-feedback'),
    tableScroll: document.querySelector('.table-scroll'),
    tbody: document.getElementById('attendance-tbody'),
    sortButtons: document.querySelectorAll('#attendance-table .sort-btn'),
    emptyState: document.getElementById('empty-state'),
    resetFiltersBtn: document.getElementById('reset-filters-btn'),
    paginationBar: document.getElementById('pagination-bar'),
    pagination: {
      summary: document.getElementById('pagination-summary'),
      firstBtn: document.getElementById('page-first-btn'),
      prevBtn: document.getElementById('page-prev-btn'),
      nextBtn: document.getElementById('page-next-btn'),
      lastBtn: document.getElementById('page-last-btn'),
      pageJump: document.getElementById('page-jump-input'),
      pageTotal: document.getElementById('page-total-label'),
    },
    sourcesGrid: document.getElementById('sources-grid'),
    timingList: document.getElementById('timing-list'),
    securityGrid: document.getElementById('security-grid'),
    drawer: {
      backdrop: document.getElementById('drawer-backdrop'),
      panel: document.getElementById('detail-drawer'),
      closeBtn: document.getElementById('drawer-close-btn'),
      rollNo: document.getElementById('drawer-roll-no'),
      title: document.getElementById('drawer-title'),
      body: document.getElementById('drawer-body'),
    },
  };
}

async function loadRuntimeConfig() {
  try {
    const response = await fetch('./config/attendance.config.json', { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const raw = await response.json();
    return { config: validateConfig(raw), warning: null };
  } catch (err) {
    return {
      config: DEFAULT_FALLBACK_CONFIG,
      warning: `Could not load external config (${err.message}). Using validated defaults.`,
    };
  }
}

function showNotice(els, message) {
  if (!message) {
    els.globalAlert.hidden = true;
    els.globalAlertText.textContent = '';
    return;
  }
  els.globalAlertText.textContent = message;
  els.globalAlert.hidden = false;
}

async function bootstrap() {
  const els = getElements();
  const { config, warning } = await loadRuntimeConfig();

  const state = {
    query: '',
    department: 'All',
    status: 'All',
    weatherOnly: false,
    sortBy: 'rollNo',
    sortDir: 'asc',
    page: 1,
    pageSize: config.defaultPageSize,
  };

  const timings = {
    seed: 0,
    fetch: 0,
    merge: 0,
    filter: 0,
    render: 0,
  };

  let records = [];
  let lastMatchedRecords = [];
  let activeFetchController = null;
  let lastFocusedTrigger = null;

  // Apply config bounds to UI controls
  els.campusMeta.textContent = `${config.campus.name} · ${config.academicTerm}`;
  els.searchInput.maxLength = config.maxQueryLength;
  els.pageSizeSelect.value = String(config.defaultPageSize);

  const deptFrag = document.createDocumentFragment();
  for (const dept of config.departments) {
    const opt = document.createElement('option');
    opt.value = dept;
    opt.textContent = dept;
    deptFrag.appendChild(opt);
  }
  els.departmentSelect.appendChild(deptFrag);

  renderSecuritySummary(els.securityGrid, config);
  renderSkeletonRows(els.tbody, Math.min(12, state.pageSize));

  if (warning) {
    showNotice(els, warning);
  }

  function openDrawer(record) {
    lastFocusedTrigger = document.activeElement;
    renderDetailDrawer(els.drawer, record, config.apiAllowList.avatarOrigins || config.apiAllowList.origins);
    els.drawer.backdrop.hidden = false;
    els.drawer.panel.hidden = false;
    els.drawer.closeBtn.focus();
  }

  function closeDrawer() {
    els.drawer.backdrop.hidden = true;
    els.drawer.panel.hidden = true;
    if (lastFocusedTrigger && typeof lastFocusedTrigger.focus === 'function') {
      lastFocusedTrigger.focus();
      lastFocusedTrigger = null;
    }
  }

  function updateView() {
    const result = queryAttendanceRecords(records, state, config);
    state.page = result.pagination.page;
    state.pageSize = result.pagination.pageSize;
    lastMatchedRecords = result.matchedRecords;
    timings.filter = result.filterDurationMs;

    renderSummaryKpis(els.kpis, result.summary);
    renderSortHeaders(els.sortButtons, result.sortBy, result.sortDir);

    if (result.queryInfo.warning) {
      els.queryFeedback.textContent = result.queryInfo.warning;
      els.queryFeedback.hidden = false;
    } else {
      els.queryFeedback.textContent = '';
      els.queryFeedback.hidden = true;
    }

    els.clearSearchBtn.hidden = els.searchInput.value.length === 0;

    if (result.items.length === 0) {
      els.tbody.replaceChildren();
      els.tableScroll.hidden = true;
      els.emptyState.hidden = false;
      els.paginationBar.hidden = true;
      timings.render = 0;
    } else {
      els.tableScroll.hidden = false;
      els.emptyState.hidden = true;
      els.paginationBar.hidden = false;
      timings.render = renderAttendanceRows(els.tbody, result.items, openDrawer);
    }

    renderPagination(els.pagination, result.pagination);
    renderTimingBudgets(els.timingList, timings, config.timingBudgetsMs);
  }

  // Seed 50,000 records immediately so UI renders within zero-latency frame budget
  const seeded = seedAttendanceRecords(config);
  records = seeded.records;
  timings.seed = seeded.seedDurationMs;
  updateView();

  async function runEnrichmentFetch(overrides = {}, noticePrefix = '') {
    if (activeFetchController) {
      activeFetchController.abort();
    }
    activeFetchController = new AbortController();
    const signal = activeFetchController.signal;

    els.refreshBtn.disabled = true;
    els.testTimeoutBtn.disabled = true;
    els.refreshBtn.textContent = 'Refreshing...';

    const enrichment = await fetchExternalEnrichment(config, {
      ...overrides,
      signal,
    });

    if (signal.aborted && (enrichment.weather.abortedByCaller || enrichment.profiles.abortedByCaller)) {
      return;
    }

    timings.fetch = enrichment.totalDurationMs;
    const merged = mergeExternalData(records, enrichment.profiles, enrichment.weather);
    timings.merge = merged.mergeDurationMs;

    renderWeatherPanel(els.weather, enrichment.weather);
    renderSourcesPanel(els.sourcesGrid, enrichment);
    updateView();

    const fallbackCount =
      (enrichment.weather.source === 'fallback' ? 1 : 0) +
      (enrichment.profiles.source === 'fallback' ? 1 : 0);

    if (fallbackCount > 0) {
      showNotice(
        els,
        `${noticePrefix}${fallbackCount} external feed${fallbackCount > 1 ? 's' : ''} switched to verified offline fallback after retries/timeout. All ${config.datasetSize.toLocaleString('en-US')} local records remain available.`
      );
    } else if (noticePrefix) {
      showNotice(els, `${noticePrefix}External feeds refreshed successfully.`);
    } else {
      showNotice(els, '');
    }

    els.refreshBtn.disabled = false;
    els.testTimeoutBtn.disabled = false;
    els.refreshBtn.textContent = 'Refresh Feeds';
  }

  // Debounced search handler
  const handleSearch = debounce((rawVal) => {
    state.query = rawVal;
    state.page = 1;
    updateView();
  }, config.debounceMs);

  els.searchInput.addEventListener('input', (event) => {
    els.clearSearchBtn.hidden = event.target.value.length === 0;
    handleSearch(event.target.value);
  });

  els.clearSearchBtn.addEventListener('click', () => {
    handleSearch.cancel();
    els.searchInput.value = '';
    state.query = '';
    state.page = 1;
    updateView();
    els.searchInput.focus();
  });

  els.departmentSelect.addEventListener('change', (event) => {
    state.department = event.target.value;
    state.page = 1;
    updateView();
  });

  els.pageSizeSelect.addEventListener('change', (event) => {
    state.pageSize = Number(event.target.value);
    state.page = 1;
    updateView();
  });

  els.statusTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextStatus = btn.dataset.status || 'All';
      state.status = nextStatus;
      state.page = 1;
      els.statusTabs.forEach((tab) => {
        const active = tab === btn;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      updateView();
    });
  });

  els.weatherFilterBtn.addEventListener('click', () => {
    state.weatherOnly = !state.weatherOnly;
    state.page = 1;
    els.weatherFilterBtn.setAttribute('aria-pressed', state.weatherOnly ? 'true' : 'false');
    updateView();
  });

  els.sortButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const field = btn.dataset.sort;
      if (!field) {
        return;
      }
      if (state.sortBy === field) {
        state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      } else {
        state.sortBy = field;
        state.sortDir = field === 'attendanceRate' ? 'desc' : 'asc';
      }
      state.page = 1;
      updateView();
    });
  });

  els.resetFiltersBtn.addEventListener('click', () => {
    handleSearch.cancel();
    els.searchInput.value = '';
    els.departmentSelect.value = 'All';
    els.pageSizeSelect.value = String(config.defaultPageSize);
    state.query = '';
    state.department = 'All';
    state.status = 'All';
    state.weatherOnly = false;
    state.sortBy = 'rollNo';
    state.sortDir = 'asc';
    state.page = 1;
    state.pageSize = config.defaultPageSize;

    els.weatherFilterBtn.setAttribute('aria-pressed', 'false');
    els.statusTabs.forEach((tab) => {
      const active = tab.dataset.status === 'All';
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    updateView();
  });

  // Pagination handlers
  els.pagination.firstBtn.addEventListener('click', () => {
    state.page = 1;
    updateView();
  });
  els.pagination.prevBtn.addEventListener('click', () => {
    state.page -= 1;
    updateView();
  });
  els.pagination.nextBtn.addEventListener('click', () => {
    state.page += 1;
    updateView();
  });
  els.pagination.lastBtn.addEventListener('click', () => {
    state.page = Number.MAX_SAFE_INTEGER;
    updateView();
  });
  els.pagination.pageJump.addEventListener('change', (event) => {
    state.page = Number(event.target.value);
    updateView();
  });

  // Safe CSV export (capped to 5,000 rows per download to stay responsive in browser)
  els.exportCsvBtn.addEventListener('click', () => {
    const cap = 5000;
    const exportSlice = lastMatchedRecords.slice(0, cap);
    const csv = recordsToCsv(exportSlice);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = 'attendance-export.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

    if (lastMatchedRecords.length > cap) {
      showNotice(
        els,
        `Exported the first ${cap.toLocaleString('en-US')} of ${lastMatchedRecords.length.toLocaleString('en-US')} matched rows with formula-injection protection.`
      );
    }
  });

  els.refreshBtn.addEventListener('click', () => {
    runEnrichmentFetch({}, 'Manual refresh: ');
  });

  // Live resilience demonstration: triggers AbortController 1ms timeout + retries + fallback
  els.testTimeoutBtn.addEventListener('click', () => {
    runEnrichmentFetch(
      {
        timeoutMs: 1,
        maxRetries: 2,
        retryBaseDelayMs: 60,
        retryMaxDelayMs: 120,
      },
      'Timeout test completed: '
    );
  });

  els.globalAlertDismiss.addEventListener('click', () => showNotice(els, ''));
  els.drawer.closeBtn.addEventListener('click', closeDrawer);
  els.drawer.backdrop.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !els.drawer.panel.hidden) {
      closeDrawer();
    }
  });

  // Kick off initial concurrent external enrichment fetch
  await runEnrichmentFetch();
}

bootstrap();
