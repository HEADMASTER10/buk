/* Off Days & Downtime Frontend Module
   Mounted into FleetOps under Accounting & Data Entry > Off Days (#/offdays/*).
   Zero external chart/UI dependencies; reuses FleetOpsHost helpers and theme tokens. */

(function () {
  'use strict';

  const host = () => window.FleetOpsHost;
  const esc = (s) => host().esc(s);
  const api = (p, m, b) => host().api(p, m, b);
  const toast = (m, k) => host().toast(m, k);
  const ask = (opts) => host().ask(opts);
  const fmtDateTime = (iso) => host().fmtDateTime(iso);
  const copyText = (t, btn) => host().copyText(t, btn);

  // One fixed BUK slide color per party everywhere (matches CSS variables in offdays.css)
  const PARTY_COLORS = {
    Driver: '#0284c7',
    Dispatch: '#e5356b',
    Broker: '#db2777',
    'Shop/Truck': '#2253e6',
    'HR/No driver': '#9346e8',
    'Weather/ELD/Transit': '#f97316',
    Accident: '#dc2626',
    'Home time': '#0ca688',
  };

  const PARTY_SHORT = {
    Driver: 'Drv',
    Dispatch: 'Dsp',
    Broker: 'Brk',
    'Shop/Truck': 'Shp',
    'HR/No driver': 'HR',
    'Weather/ELD/Transit': 'Wth',
    Accident: 'Acc',
    'Home time': 'Hm',
  };

  const PARTY_MEDIUM = {
    Driver: 'Driver',
    Dispatch: 'Dispatch',
    Broker: 'Broker',
    'Shop/Truck': 'Shop',
    'HR/No driver': 'No Driver',
    'Weather/ELD/Transit': 'Weather',
    Accident: 'Accident',
    'Home time': 'Home',
  };

  const BAND_CLASS = {
    Excellent: 'excellent',
    Good: 'good',
    Weak: 'weak',
    Critical: 'critical',
  };

  const BAND_COLOR = {
    Excellent: 'var(--od-excellent)',
    Good: 'var(--od-good)',
    Weak: 'var(--od-weak)',
    Critical: 'var(--od-critical)',
  };

  const TABS = [
    { id: 'overview', label: 'Overview' },
    { id: 'weeks', label: 'Weeks' },
    { id: 'incidents', label: 'Incidents' },
    { id: 'trucks', label: 'Trucks' },
    { id: 'fleet-status', label: 'Fleet Status' },
    { id: 'ai-audit', label: 'AI Load Audit' },
    { id: 'settings', label: 'Settings' },
  ];

  // Shared UI state (persists across tab switches)
  const state = {
    tab: 'overview',
    month: '', // YYYY-MM, initialized from bootstrap.today
    selectedWeek: null, // 1 | 2 | 3 | 4
    bootstrap: null,
    analytics: null,
    incidentsData: null,
    trucksData: null,
    aiAudit: {
      groups: null,
      loadingGroups: false,
      selectedChatIds: [],
      groupSearch: '',
      fromDate: '',
      toDate: '',
      maxGapHours: 8,
      refreshTelegram: false,
      enableOcr: true,
      showBridgeSettings: false,
      bridgeSaving: false,
      bridgeMsg: '',
      showMatrix: false,
      running: false,
      error: '',
      result: null,
      storedProposals: [],
      matrixOnlyFlagged: false,
      matrixSearch: '',
      gapFilter: 'flagged',
      proposalFilter: 'pending', // 'pending' | 'sure' | 'unsure' | 'already_logged'
      selectedProposalIds: [],
      editingProposalIds: [],
      expandedEvidenceIds: [],
      proposalDrafts: {},
      approvingBusy: false,
      approveError: '',
    },
    incFilter: {
      q: '',
      month: '', // '' = selected month or 'ALL'
      party: '',
      reasonId: '',
      ongoing: false,
      includeVoided: false,
      sortBy: 'startDate_desc',
    },
    trucksFilter: {
      q: '',
      sortBy: 'unit',
    },
    weekMatrixFilter: {
      q: '',
      onlyAffected: false,
      sortBy: 'unit', // 'unit' | 'lost'
    },
    fleetStatus: {
      preset: 'this_month', // 'this_month' | 'last_month' | 'custom'
      startDate: '',
      endDate: '',
      filter: 'all', // 'all' | 'active' | 'inactive' | 'was_inactive' | 'left'
      q: '',
      sortBy: 'unit',
      sortDir: 'asc',
      data: null,
      loading: false,
      error: '',
      timelineOnlyOff: false,
    },
    fleetPerf: {
      basis: 'actual', // 'actual' (Fixed Fleet Days) | 'formula' (Trucks × Days)
      yearFilter: '', // '' = All years, or '2026', etc.
      pickMonth: '', // '01'..'12'
      pickYear: '', // '2026', etc.
      data: null,
      editingMonth: null, // 'YYYY-MM'
      draft: null,
      saving: false,
      error: '',
    },
    importPreview: null,
    importViewFilter: 'all',
    drawerMode: null, // 'log' | 'timeline' | 'history' | 'import' | null
    logForm: null, // preserved on failed save!
    timelineUnit: null,
  };

  // ───────── Small Formatting & Date Utilities ─────────
  const monthLabel = (ym) => {
    if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || '—';
    const [y, m] = ym.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  };

  const monthShort = (ym) => {
    if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || '';
    const [y, m] = ym.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
      month: 'short',
      year: '2-digit',
      timeZone: 'UTC',
    });
  };

  const fmtDateShort = (ymd) => {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd || '—';
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
  };

  const fmtWeekRangeShort = (start, end) => {
    if (!start || !end) return '';
    const sameMo = start.slice(0, 7) === end.slice(0, 7);
    return sameMo
      ? `${fmtDateShort(start)}–${Number(end.slice(8, 10))}`
      : `${fmtDateShort(start)}–${fmtDateShort(end)}`;
  };

  const fmtWeekdayDate = (ymd) => {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd || '—';
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
  };

  const fmtWeekdayShort = (ymd) => {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '';
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
      weekday: 'short',
      timeZone: 'UTC',
    });
  };

  const shiftDateYmd = (ymd, deltaDays) => {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
    const ms = Date.parse(ymd + 'T00:00:00Z');
    if (!Number.isFinite(ms)) return ymd;
    return new Date(ms + deltaDays * 86400000).toISOString().slice(0, 10);
  };

  const resolveSelectedWeek = (weeks) => {
    if (!weeks || !weeks.length) return null;
    if (state.selectedWeek) {
      const found = weeks.find((w) => w.index === state.selectedWeek);
      if (found) return found;
    }
    const inProg = weeks.find((w) => w.status === 'in_progress');
    if (inProg) {
      state.selectedWeek = inProg.index;
      return inProg;
    }
    const lastCompleted = [...weeks].reverse().find((w) => w.status === 'completed' && w.capacity > 0);
    if (lastCompleted) {
      state.selectedWeek = lastCompleted.index;
      return lastCompleted;
    }
    state.selectedWeek = weeks[0].index;
    return weeks[0];
  };

  const uptimeColor = (pct) => {
    if (pct === null || pct === undefined) return 'var(--mut)';
    if (pct >= 88) return 'var(--od-excellent)';
    if (pct >= 82) return 'var(--od-good)';
    if (pct >= 76) return 'var(--od-weak)';
    return 'var(--od-critical)';
  };

  const shiftMonth = (ym, delta) => {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };

  const daysBetweenInc = (a, b) => {
    if (!a || !b || b < a) return 0;
    return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000) + 1;
  };

  const wordCount = (s) => {
    const t = String(s || '').trim();
    return t ? t.split(/\s+/).length : 0;
  };

  const fmtNum = (n) => {
    if (n === null || n === undefined) return '—';
    const v = Math.round(Number(n) * 10) / 10;
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  };

  const fmtDays = (n) => {
    if (n === null || n === undefined) return '—';
    return `${fmtNum(n)}d`;
  };

  const fmtDaysWord = (n) => {
    if (n === null || n === undefined) return '—';
    const v = Math.round(Number(n) * 10) / 10;
    return `${fmtNum(v)} day${v === 1 ? '' : 's'}`;
  };

  const incParties = (obj) => {
    if (!obj) return [];
    if (Array.isArray(obj.parties) && obj.parties.length) return obj.parties;
    return obj.party ? [obj.party] : [];
  };

  const partyPill = (party) => {
    const col = PARTY_COLORS[party] || '#94a3b8';
    return `<span class="od-party-pill" style="--p-color:${col}"><span class="od-party-dot"></span>${esc(party)}</span>`;
  };

  const partyPills = (partiesOrSingle, opts = {}) => {
    const list = Array.isArray(partiesOrSingle)
      ? partiesOrSingle.filter(Boolean)
      : partiesOrSingle
      ? [partiesOrSingle]
      : [];
    if (!list.length) return '';
    if (list.length === 1) return partyPill(list[0]);
    const splitTxt = opts.showSplit ? `<span class="od-split-badge" title="Lost days are split equally across ${list.length} tags (no double-counting)">÷${list.length} split</span>` : '';
    return `<span class="od-party-pills">${list.map((p) => partyPill(p)).join('')}${splitTxt}</span>`;
  };

  const cellBgForParties = (parties) => {
    if (!parties || !parties.length) return '#94a3b8';
    if (parties.length === 1) return PARTY_COLORS[parties[0]] || '#94a3b8';
    const step = 100 / parties.length;
    const stops = parties.map((p, i) => {
      const col = PARTY_COLORS[p] || '#94a3b8';
      return `${col} ${(i * step).toFixed(1)}% ${((i + 1) * step).toFixed(1)}%`;
    });
    return `linear-gradient(135deg, ${stops.join(', ')})`;
  };

  const cellLabelForParties = (parties, compact = false) => {
    if (!parties || !parties.length) return '';
    if (parties.length === 1) {
      return compact ? PARTY_SHORT[parties[0]] || '' : PARTY_MEDIUM[parties[0]] || PARTY_SHORT[parties[0]] || '';
    }
    if (compact) {
      return `${PARTY_SHORT[parties[0]] || ''}+`;
    }
    return parties
      .slice(0, 2)
      .map((p) => PARTY_SHORT[p] || p.slice(0, 3))
      .join('/') + (parties.length > 2 ? '+' : '');
  };

  const bandBadge = (band) => {
    if (!band) return `<span class="od-band none">No data</span>`;
    return `<span class="od-band ${BAND_CLASS[band] || 'none'}">${esc(band)}</span>`;
  };

  // ───────── Tooltip Helper ─────────
  let tipEl = null;
  function showTip(ev, html) {
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.className = 'od-tooltip';
      document.body.appendChild(tipEl);
    }
    tipEl.innerHTML = html;
    tipEl.hidden = false;
    const x = Math.min(window.innerWidth - 270, ev.clientX + 14);
    const y = Math.min(window.innerHeight - 120, ev.clientY + 14);
    tipEl.style.left = Math.max(8, x) + 'px';
    tipEl.style.top = Math.max(8, y) + 'px';
  }
  function hideTip() {
    if (tipEl) tipEl.hidden = true;
  }

  // ───────── Persistent Drawer DOM (lives outside #app so polling never wipes open forms) ─────────
  function ensureDrawerDom() {
    if (document.getElementById('odDrawer')) return;
    const backdrop = document.createElement('div');
    backdrop.id = 'odDrawerBackdrop';
    backdrop.className = 'od-drawer-backdrop';
    backdrop.addEventListener('click', closeDrawer);

    const drawer = document.createElement('aside');
    drawer.id = 'odDrawer';
    drawer.className = 'od-drawer';
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');

    document.body.appendChild(backdrop);
    document.body.appendChild(drawer);
  }

  function openDrawer(mode, widthPx) {
    ensureDrawerDom();
    state.drawerMode = mode;
    const dr = document.getElementById('odDrawer');
    dr.style.width = widthPx ? `min(${widthPx}px, 100vw)` : '';
    document.getElementById('odDrawerBackdrop').classList.add('open');
    dr.classList.add('open');
  }

  function closeDrawer() {
    state.drawerMode = null;
    document.getElementById('odDrawerBackdrop')?.classList.remove('open');
    document.getElementById('odDrawer')?.classList.remove('open');
    hideTip();
  }

  // ───────── Data Loaders ─────────
  async function loadBootstrap(force = false) {
    if (state.bootstrap && !force) return state.bootstrap;
    const data = await api('/offdays/bootstrap');
    state.bootstrap = data;
    if (!state.month) {
      state.month = data.today.slice(0, 7);
    }
    return data;
  }

  function goTab(tab, opts) {
    if (opts && opts.filterIncidents) {
      state.incFilter = {
        ...state.incFilter,
        q: opts.filterIncidents.q ?? '',
        month: opts.filterIncidents.month ?? state.month,
        party: opts.filterIncidents.party ?? '',
        reasonId: opts.filterIncidents.reasonId ?? '',
        ongoing: Boolean(opts.filterIncidents.ongoing),
        includeVoided: false,
      };
    }
    const targetHash = `#/offdays/${tab}`;
    if (location.hash === targetHash) {
      render(tab);
    } else {
      location.hash = targetHash;
    }
  }

  // ───────── Main Entry Point ─────────
  async function render(tabRaw) {
    const validTab = TABS.some((t) => t.id === tabRaw) ? tabRaw : 'overview';
    state.tab = validTab;
    const appEl = document.getElementById('app');

    // Immediate skeleton loading state
    appEl.innerHTML = renderShellHtml(
      `<div class="od-loading"><div class="od-skel" style="height:148px"></div><div class="od-skel" style="height:260px"></div><div class="od-skel" style="height:180px"></div></div>`
    );
    wireShellEvents();

    try {
      await loadBootstrap(true);
      await renderCurrentTabContent();
    } catch (err) {
      if (err.message === 'Signed out') return;
      appEl.innerHTML = renderShellHtml(
        `<div class="od-error-box"><strong>Could not load Off Days data</strong><span>${esc(err.message)}</span><div><button class="sm" id="odRetryBtn">Retry</button></div></div>`
      );
      wireShellEvents();
      document.getElementById('odRetryBtn')?.addEventListener('click', () => render(state.tab));
    }
  }

  function renderShellHtml(bodyHtml) {
    const showMonthPicker = state.tab !== 'settings' && state.tab !== 'ai-audit' && state.tab !== 'fleet-status';
    const curMonthLbl = state.month ? monthLabel(state.month) : 'Loading...';
    const ongoing = state.bootstrap?.ongoingCount || 0;

    return `
      <div class="od-wrap">
        <div class="od-topbar">
          <div class="od-title-group">
            <h1>Off Days &amp; Downtime</h1>
          </div>
          <div class="od-topbar-actions">
            <a
              class="od-dl-btn"
              id="odBtnDownloadReport"
              href="/api/offdays/report.xlsx"
              download
              title="Download all months in Google Sheets report style (Dashboard, chart, formulas, notes)"
            >
              <span aria-hidden="true">↓</span>
              <span>Download Report (.xlsx)</span>
            </a>
            <button type="button" class="od-log-cta" id="odBtnLog">
              <span aria-hidden="true">+</span>
              <span>Log incident</span>
            </button>
          </div>
        </div>

        <div class="od-nav-bar">
          <nav class="od-tabs" aria-label="Off Days sections">
            ${TABS.map(
              (t) => `
              <a href="#/offdays/${t.id}" class="od-tab ${state.tab === t.id ? 'on' : ''}">
                ${esc(t.label)}
                ${t.id === 'incidents' && ongoing ? `<span class="pill warn" style="font-size:11px;padding:1px 6px">${ongoing} off</span>` : ''}
              </a>`
            ).join('')}
          </nav>
          ${
            showMonthPicker
              ? `<div class="od-month-picker" aria-label="Select month">
                  <button type="button" id="odPrevMo" title="Previous month" aria-label="Previous month">‹</button>
                  <span class="od-month-label" id="odMoLabel">${esc(curMonthLbl)}</span>
                  <button type="button" id="odNextMo" title="Next month" aria-label="Next month">›</button>
                </div>`
              : ''
          }
        </div>

        <div id="odTabBody">${bodyHtml}</div>
      </div>
      <button type="button" class="od-log-cta od-fab" id="odFabLog" aria-label="Log incident">+ Log incident</button>
    `;
  }

  function wireShellEvents() {
    document.getElementById('odBtnLog')?.addEventListener('click', () => openLogDrawer());
    document.getElementById('odFabLog')?.addEventListener('click', () => openLogDrawer());
    document.getElementById('odPrevMo')?.addEventListener('click', () => {
      if (!state.month) return;
      state.month = shiftMonth(state.month, -1);
      state.selectedWeek = null;
      if (state.tab === 'incidents' && state.incFilter.month !== 'ALL') {
        state.incFilter.month = state.month;
      }
      renderCurrentTabContent();
    });
    document.getElementById('odNextMo')?.addEventListener('click', () => {
      if (!state.month) return;
      state.month = shiftMonth(state.month, 1);
      state.selectedWeek = null;
      if (state.tab === 'incidents' && state.incFilter.month !== 'ALL') {
        state.incFilter.month = state.month;
      }
      renderCurrentTabContent();
    });
  }

  async function renderCurrentTabContent() {
    const lbl = document.getElementById('odMoLabel');
    if (lbl && state.month) lbl.textContent = monthLabel(state.month);

    const body = document.getElementById('odTabBody');
    if (!body) return;

    if (state.tab === 'overview') {
      const fpQs = new URLSearchParams({ basis: state.fleetPerf.basis || 'actual' });
      if (state.fleetPerf.yearFilter) fpQs.set('year', state.fleetPerf.yearFilter);
      if (state.month) fpQs.set('month', state.month);
      const [data, fpData] = await Promise.all([
        api(`/offdays/analytics?month=${encodeURIComponent(state.month)}`),
        api(`/offdays/fleet-performance?${fpQs.toString()}`),
      ]);
      state.analytics = data;
      state.fleetPerf.data = fpData;
      renderOverview(body, data);
    } else if (state.tab === 'weeks') {
      const [analytics, trucks] = await Promise.all([
        api(`/offdays/analytics?month=${encodeURIComponent(state.month)}`),
        api(`/offdays/trucks?month=${encodeURIComponent(state.month)}`),
      ]);
      state.analytics = analytics;
      state.trucksData = trucks;
      renderWeeks(body, analytics, trucks);
    } else if (state.tab === 'incidents') {
      if (!state.incFilter.month) state.incFilter.month = state.month;
      await renderIncidents(body);
    } else if (state.tab === 'trucks') {
      const data = await api(`/offdays/trucks?month=${encodeURIComponent(state.month)}`);
      state.trucksData = data;
      renderTrucks(body, data);
    } else if (state.tab === 'fleet-status') {
      await renderFleetStatus(body);
    } else if (state.tab === 'ai-audit') {
      await renderAiAudit(body, { refreshSaved: true });
    } else if (state.tab === 'settings') {
      await loadBootstrap(true);
      renderSettings(body);
    }
  }

  // ───────────────────────── TAB 1: OVERVIEW ─────────────────────────
  function renderOverviewWeekSectionHtml(d, w) {
    if (!w) return '';
    const rankBadge =
      w.status === 'in_progress'
        ? `<span class="pill" style="background:var(--accbg);color:var(--acc)">In progress</span>`
        : w.status === 'upcoming'
        ? `<span class="pill">Upcoming</span>`
        : w.rank !== null
        ? `<span class="pill">Rank #${w.rank} of ${w.rankOutOf}</span>`
        : `<span class="pill">No capacity</span>`;

    const deltaHtml =
      w.deltaUptimeVsPrior === null
        ? '—'
        : `<span style="color:${w.deltaUptimeVsPrior > 0 ? 'var(--ok)' : w.deltaUptimeVsPrior < 0 ? 'var(--bad)' : 'var(--ink)'}">${w.deltaUptimeVsPrior > 0 ? '+' : ''}${w.deltaUptimeVsPrior.toFixed(1)}%</span>`;

    const wkCauses = Object.entries(w.byParty || {})
      .filter(([, days]) => days > 0)
      .sort((a, b) => b[1] - a[1]);
    const maxCauseDays = Math.max(0.1, ...wkCauses.map(([, days]) => days));

    return `
      <div class="od-card-head">
        <div>
          <h3 class="od-card-title">Weekly Statistics — ${esc(w.label)}</h3>
          <p class="od-card-sub">${esc(fmtDateShort(w.startDate))} – ${esc(fmtDateShort(w.endDate))}</p>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="od-wk-picker" role="tablist" aria-label="Choose week">
            ${d.weeks
              .map(
                (wk) => `
              <button type="button" role="tab" aria-selected="${wk.index === w.index ? 'true' : 'false'}"
                class="od-wk-pick-btn ${wk.index === w.index ? 'on' : ''}" data-ov-pick-wk="${wk.index}">
                ${wk.status === 'in_progress' ? `<span class="od-wk-live-dot" title="Current week"></span>` : ''}
                W${wk.index} (${esc(fmtWeekRangeShort(wk.startDate, wk.endDate))})
              </button>`
              )
              .join('')}
          </div>
          <button type="button" class="sm" id="odOvCopyWk">Copy text</button>
          <button type="button" class="sm" id="odOvWkGraph">Prediction Graph</button>
          <button type="button" class="sm" id="odOvWkReport">Weekly Report</button>
          <button type="button" class="sm pri" id="odOvOpenWkMatrix">Open Week Matrix →</button>
        </div>
      </div>

      <div class="od-ov-wk-kpis">
        <div class="od-ov-wk-tile">
          <div class="od-ov-wk-k">Week Uptime</div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <div class="od-ov-wk-v" style="color:${w.band ? BAND_COLOR[w.band] : 'var(--mut)'}">
              ${w.availabilityPct !== null ? `${w.availabilityPct.toFixed(1)}%` : '—'}
            </div>
            ${bandBadge(w.band)}
          </div>
          <div class="od-ov-wk-sub">
            ${w.downtimePct !== null ? `${w.downtimePct.toFixed(1)}% adj. downtime` : 'No elapsed capacity'} · ${rankBadge}
          </div>
        </div>

        <div class="od-ov-wk-tile">
          <div class="od-ov-wk-k">vs Prior Week</div>
          <div class="od-ov-wk-v">${deltaHtml}</div>
          <div class="od-ov-wk-sub">
            ${w.deltaUptimeVsPrior === null ? 'No prior week' : 'Uptime change'}
          </div>
        </div>

        <div class="od-ov-wk-tile">
          <div class="od-ov-wk-k">Lost Days &amp; Fleet Impact</div>
          <div class="od-ov-wk-v">${esc(fmtDays(w.rawLostDays))}</div>
          <div class="od-ov-wk-sub">
            ${w.trucksAffected} truck${w.trucksAffected === 1 ? '' : 's'} affected · ${fmtDays(w.adjustedLostDays)} billable${w.freeHomeDays > 0 ? ` (${fmtDays(w.freeHomeDays)} free home)` : ''} · ${w.capacity} cap
          </div>
        </div>

        <div class="od-ov-wk-tile">
          <div class="od-ov-wk-k">Top Cause &amp; Biggest Loss</div>
          <div style="margin-top:2px">
            ${w.topCause ? `${partyPill(w.topCause.party)} <strong class="od-num" style="margin-left:4px">${esc(fmtDays(w.topCause.days))}</strong>` : '<span class="mut">No billable losses</span>'}
          </div>
          <div class="od-ov-wk-sub">
            ${
              w.biggestSingleLoss
                ? `Biggest: Unit ${esc(w.biggestSingleLoss.unit)} (${esc(fmtDays(w.biggestSingleLoss.days))} · ${esc(incParties(w.biggestSingleLoss).join(' + '))})`
                : 'Clean week across the fleet.'
            }
          </div>
        </div>
      </div>

      <div class="od-grid-2">
        <div>
          <div class="mut" style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:8px">Day-by-Day Uptime</div>
          <div class="od-wk-daily-strip">
            ${(w.dailyBreakdown || [])
              .map((day) => {
                const isToday = day.date === d.today;
                const col = day.future ? 'var(--mut)' : uptimeColor(day.availabilityPct);
                const tip = day.future
                  ? `${fmtWeekdayDate(day.date)} — Upcoming`
                  : `${fmtWeekdayDate(day.date)}: ${day.availabilityPct !== null ? day.availabilityPct.toFixed(1) + '% uptime' : 'No capacity'} · ${day.offTrucks} truck(s) off · ${fmtDays(day.adjustedLost)} billable / ${day.activeTrucks} active`;
                return `
                <div class="od-wk-day-chip ${isToday ? 'today' : ''} ${day.future ? 'future' : ''}" data-ov-day-tip="${esc(tip)}">
                  <div class="od-wk-day-name">${esc(fmtWeekdayShort(day.date))} ${day.date.slice(8).replace(/^0/, '')}</div>
                  <div class="od-wk-day-pct" style="color:${col}">${day.future || day.availabilityPct === null ? '—' : `${day.availabilityPct.toFixed(0)}%`}</div>
                  <div class="od-wk-day-off">${day.future ? 'Future' : `${day.offTrucks} off`}</div>
                </div>`;
              })
              .join('')}
          </div>
        </div>

        <div>
          <div class="mut" style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:8px">Week Causes</div>
          ${
            wkCauses.length
              ? `<div class="od-pareto" style="gap:8px">
                  ${wkCauses
                    .map(([party, days]) => {
                      const col = PARTY_COLORS[party] || '#94a3b8';
                      const pctW = Math.max(4, (days / maxCauseDays) * 100);
                      return `
                      <button type="button" class="od-bar-row" style="padding:3px 6px" data-open-party="${esc(party)}">
                        <span class="od-bar-name"><span class="od-party-dot" style="--p-color:${col}"></span>${esc(party)}</span>
                        <span class="od-bar-track"><span class="od-bar-fill" style="width:${pctW.toFixed(1)}%;background:${col}"></span></span>
                        <span class="od-bar-val">${esc(fmtDays(days))}</span>
                      </button>`;
                    })
                    .join('')}
                </div>`
              : `<p class="mut" style="margin:8px 0 0;font-size:13px">Zero billable off days.</p>`
          }
        </div>
      </div>
    `;
  }

  function renderOverview(container, d) {
    const cur = d.current;
    const uptime = cur.availabilityPct;
    const band = cur.band;
    const ringColor = band ? BAND_COLOR[band] : '#cbd5e1';
    const r = 58;
    const circ = 2 * Math.PI * r;
    const pct = uptime !== null ? Math.max(0, Math.min(100, uptime)) : 0;
    const dashOffset = circ * (1 - pct / 100);

    // KPI 1: Downtime %
    const downtimeVal = cur.downtimePct !== null ? `${cur.downtimePct.toFixed(1)}%` : '—';
    const downtimeMeaning =
      cur.totalDays > 0
        ? `${cur.activeTrucks} trucks · ${cur.totalDays} truck-days`
        : 'No capacity data';

    // KPI 2: Lost Days
    const lostVal = fmtDays(cur.offDays);
    const lostMeaning =
      cur.freeHomeDays > 0
        ? `${fmtDays(cur.rawOffDays)} total · ${fmtDays(cur.freeHomeDays)} free home`
        : `${fmtDays(cur.rawOffDays)} total`;

    // KPI 3: Change vs Last Month (Uptime %)
    let deltaVal = '—';
    let deltaColor = 'var(--ink)';
    let deltaMeaning = 'No prior month';
    if (d.deltaUptimeVsLastMonth !== null) {
      const s = d.deltaUptimeVsLastMonth;
      deltaVal = `${s > 0 ? '+' : ''}${s.toFixed(1)}%`;
      deltaColor = s > 0 ? 'var(--ok)' : s < 0 ? 'var(--bad)' : 'var(--ink)';
      const prevLbl = monthShort(d.previousMonth.month);
      deltaMeaning = `${prevLbl}: ${d.previousMonth.availabilityPct.toFixed(1)}% → ${cur.availabilityPct.toFixed(1)}%`;
    }

    // KPI 4: Momentum
    let momVal = '—';
    if (d.momentum.slopePerDay !== null) {
      const sl = d.momentum.slopePerDay;
      momVal = `${sl > 0 ? '+' : ''}${sl.toFixed(2)}%/d`;
    }
    const momMeaning =
      d.momentum.direction === 'improving'
        ? 'Improving'
        : d.momentum.direction === 'worsening'
        ? 'Worsening'
        : d.momentum.direction === 'steady'
        ? 'Steady'
        : 'Needs 13+ days';

    // KPI 5: Full-Month Forecast (Uptime %)
    let frcVal = '—';
    let frcColor = 'var(--ink)';
    let frcMeaning = 'Needs 14+ days';
    if (d.forecast.status === 'ok' && d.forecast.projectedUptimePct !== null) {
      frcVal = `${d.forecast.projectedUptimePct.toFixed(1)}%`;
      frcColor = uptimeColor(d.forecast.projectedUptimePct);
      frcMeaning = `${d.forecast.lowUptimePct.toFixed(1)}%–${d.forecast.highUptimePct.toFixed(1)}% · ${fmtDays(d.forecast.projectedLost)} lost`;
    } else if (d.forecast.status === 'completed' && d.forecast.projectedUptimePct !== null) {
      frcVal = `${d.forecast.projectedUptimePct.toFixed(1)}%`;
      frcColor = uptimeColor(d.forecast.projectedUptimePct);
      frcMeaning = `Final · ${fmtDays(d.forecast.projectedLost)} lost`;
    } else if (d.forecast.status === 'upcoming') {
      frcMeaning = 'Upcoming month';
    }

    // KPI 6: Remaining Days Forecast (next N days only — exposes end-of-month spikes)
    let remFrcVal = '—';
    let remFrcColor = 'var(--ink)';
    let remFrcMeaning = 'Needs 14+ days';
    const remFrcLabel =
      d.forecast.status === 'ok' && d.forecast.daysLeft > 0
        ? `Next ${d.forecast.daysLeft}d Forecast`
        : 'Remaining Days';
    if (d.forecast.status === 'ok') {
      if (d.forecast.daysLeft === 0) {
        remFrcMeaning = 'Final day of month';
      } else if (d.forecast.remainingUptimePct !== null) {
        remFrcVal = `${d.forecast.remainingUptimePct.toFixed(1)}%`;
        remFrcColor = uptimeColor(d.forecast.remainingUptimePct);
        const parts = [];
        if (d.forecast.scheduledFutureBillableDays > 0) parts.push(`${fmtDays(d.forecast.scheduledFutureBillableDays)} sched`);
        if (d.forecast.ongoingProjectedBillableDays > 0) parts.push(`${fmtDays(d.forecast.ongoingProjectedBillableDays)} still off`);
        if (d.forecast.unplannedExpectedDays > 0) parts.push(`${fmtDays(d.forecast.unplannedExpectedDays)} est.`);
        remFrcMeaning = parts.length
          ? `${fmtDays(d.forecast.remainingProjectedLost)} lost (${parts.join(' + ')})`
          : `${fmtDays(d.forecast.remainingProjectedLost)} lost · ${d.forecast.remainingLowUptimePct.toFixed(1)}%–${d.forecast.remainingHighUptimePct.toFixed(1)}%`;
      } else {
        remFrcMeaning = 'No remaining capacity';
      }
    } else if (d.forecast.status === 'completed') {
      remFrcMeaning = 'Month completed';
    } else if (d.forecast.status === 'upcoming') {
      remFrcMeaning = 'Upcoming month';
    }

    if (cur.totalDays === 0 && cur.rawOffDays === 0 && d.monthlyHistory.length <= 1) {
      container.innerHTML = `
        <section class="od-card od-fp-card" id="odFleetPerfCard"></section>
        <div class="od-card od-empty">
          <h3>No off-day records for ${esc(monthLabel(d.month))}</h3>
          <p>Log your first incident in under 15 seconds, or import your existing Excel report with a live preview.</p>
          <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:8px">
            <button type="button" class="pri" id="odEmptyLog">+ Log incident</button>
            <button type="button" id="odEmptyImport">Import Excel report</button>
          </div>
        </div>`;
      renderFleetPerformanceCard(document.getElementById('odFleetPerfCard'));
      document.getElementById('odEmptyLog')?.addEventListener('click', () => openLogDrawer());
      document.getElementById('odEmptyImport')?.addEventListener('click', () => openImportDrawer());
      return;
    }

    const selWeek = resolveSelectedWeek(d.weeks);

    container.innerHTML = `
      <!-- 1. Top Hero: Monthly Uptime Ring + 5 KPI Cards -->
      <section class="od-hero" aria-label="Monthly performance summary">
        <div class="od-score-card">
          <div class="od-ring-wrap">
            <svg class="od-ring-svg" viewBox="0 0 144 144" aria-hidden="true">
              <circle cx="72" cy="72" r="${r}" fill="none" stroke="var(--s3)" stroke-width="11"></circle>
              <circle cx="72" cy="72" r="${r}" fill="none" stroke="${ringColor}" stroke-width="11"
                stroke-linecap="round" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${dashOffset.toFixed(1)}"></circle>
            </svg>
            <div class="od-ring-center">
              <div class="od-ring-val" style="font-size:32px">${uptime !== null ? uptime.toFixed(1) + '%' : '—'}</div>
              <div class="od-ring-sub">Uptime</div>
            </div>
          </div>
          ${bandBadge(band)}
          <div class="mut" style="font-size:12px">
            ${cur.downtimePct !== null ? `${cur.downtimePct.toFixed(1)}% adj. downtime · Target ≥ 92%` : 'No capacity data'}
          </div>
        </div>

        <div class="od-kpi-grid">
          <div class="od-kpi">
            <div class="od-kpi-lbl">Downtime %</div>
            <div class="od-kpi-val">${esc(downtimeVal)}</div>
            <div class="od-kpi-meaning">${esc(downtimeMeaning)}</div>
          </div>
          <div class="od-kpi">
            <div class="od-kpi-lbl">Lost Days (Adjusted)</div>
            <div class="od-kpi-val">${esc(lostVal)}</div>
            <div class="od-kpi-meaning">${esc(lostMeaning)}</div>
          </div>
          <div class="od-kpi">
            <div class="od-kpi-lbl">Uptime vs Last Month</div>
            <div class="od-kpi-val" style="color:${deltaColor}">${esc(deltaVal)}</div>
            <div class="od-kpi-meaning">${esc(deltaMeaning)}</div>
          </div>
          <div class="od-kpi">
            <div class="od-kpi-lbl">Momentum (7-day MA)</div>
            <div class="od-kpi-val">${esc(momVal)}</div>
            <div class="od-kpi-meaning">${esc(momMeaning)}</div>
          </div>
          <div class="od-kpi">
            <div class="od-kpi-lbl">Month-End Forecast</div>
            <div class="od-kpi-val" style="${d.forecast.status === 'insufficient_data' ? 'font-size:18px;color:var(--mut)' : `color:${frcColor}`}">${esc(frcVal)}</div>
            <div class="od-kpi-meaning">${esc(frcMeaning)}</div>
          </div>
          <div class="od-kpi">
            <div class="od-kpi-lbl">${esc(remFrcLabel)}</div>
            <div class="od-kpi-val" style="${remFrcVal === '—' ? 'font-size:18px;color:var(--mut)' : `color:${remFrcColor}`}">${esc(remFrcVal)}</div>
            <div class="od-kpi-meaning">${esc(remFrcMeaning)}</div>
          </div>
        </div>
      </section>

      <!-- 2. Fleet Performance Dashboard (Overview + Downtime Breakdown) -->
      <section class="od-card od-fp-card" id="odFleetPerfCard" aria-label="Fleet Performance Dashboard"></section>

      <!-- 3. Weekly Statistics Section (with specific week chooser) -->
      <section class="od-card" id="odOvWeekCard">
        ${renderOverviewWeekSectionHtml(d, selWeek)}
      </section>

      <!-- 3. Daily Downtime Line Chart -->
      <section class="od-card">
        <div class="od-card-head">
          <div>
            <h3 class="od-card-title">Daily Downtime % — ${esc(monthLabel(d.month))}</h3>
            ${
              d.momentum.projectedEndDayDowntimePct !== null && d.momentum.projectedEomUptimePct !== null
                ? `<p class="od-card-sub">If momentum (${d.momentum.slopePerDay > 0 ? '+' : ''}${d.momentum.slopePerDay.toFixed(2)}%/d) holds to month-end: daily downtime reaches <strong>${d.momentum.projectedEndDayDowntimePct.toFixed(1)}%</strong> · est. month-end uptime <strong>${d.momentum.projectedEomUptimePct.toFixed(1)}%</strong></p>`
                : ''
            }
          </div>
          <div class="od-hm-legend">
            <span><span style="display:inline-block;width:14px;height:2px;background:var(--acc);vertical-align:middle;margin-right:4px"></span>Daily %</span>
            <span><span style="display:inline-block;width:14px;height:2px;background:var(--ink);vertical-align:middle;margin-right:4px"></span>7d MA</span>
            <span><span style="display:inline-block;width:14px;border-top:2px dashed var(--warn);vertical-align:middle;margin-right:4px"></span>Momentum</span>
            <span><span style="display:inline-block;width:14px;border-top:2px dashed var(--ok);vertical-align:middle;margin-right:4px"></span>8% Target</span>
            <span><span style="display:inline-block;width:14px;border-top:2px dashed var(--pur);vertical-align:middle;margin-right:4px"></span>Forecast</span>
          </div>
        </div>
        <div class="od-chart-box" id="odDailyChart"></div>
      </section>

      <!-- 4. Causes Pareto + Stacked Monthly Causes -->
      <section class="od-grid-2">
        <div class="od-card">
          <div class="od-card-head">
            <h3 class="od-card-title">Causes Breakdown</h3>
          </div>
          ${renderParetoHtml(d)}
        </div>

        <div class="od-card">
          <div class="od-card-head">
            <h3 class="od-card-title">Stacked Monthly Causes</h3>
          </div>
          <div class="od-chart-box" id="odStackedChart"></div>
        </div>
      </section>

      <!-- 5. Excel-Style Side-by-Side (Clustered) Monthly Causes Comparison -->
      <section class="od-card">
        <div class="od-card-head">
          <h3 class="od-card-title">Monthly Causes Comparison</h3>
          <div class="od-hm-legend" id="odGroupedLegend"></div>
        </div>
        <div class="od-chart-box" id="odGroupedChart"></div>
      </section>

      <!-- 6. Fix First (Top 3 Causes by Uptime Impact) -->
      <section class="od-card">
        <div class="od-card-head">
          <h3 class="od-card-title">Fix First</h3>
        </div>
        ${
          d.fixFirst.length
            ? `<div class="od-fix-grid">
                ${d.fixFirst
                  .map(
                    (f, i) => `
                  <div class="od-fix-item" role="button" tabindex="0" data-open-party="${esc(f.party)}">
                    <div class="od-fix-top">
                      <span class="mut" style="font-weight:700;font-size:12px">#${i + 1}</span>
                      ${partyPill(f.party)}
                    </div>
                    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px">
                      <div class="od-fix-days">${esc(fmtDays(f.daysLost))} <span class="mut" style="font-size:12px;font-weight:400">lost</span></div>
                      <div class="od-fix-gain">+${f.uptimeGainIfHalved.toFixed(1)}% uptime if halved</div>
                    </div>
                    <div class="od-fix-action">${esc(f.action)}</div>
                  </div>`
                  )
                  .join('')}
              </div>`
            : `<p class="mut" style="margin:0">No billable downtime causes to fix in ${esc(monthLabel(d.month))}.</p>`
        }
      </section>

      <!-- 7. Still Off Now + Top 5 Repeat Drivers -->
      <section class="od-grid-2">
        <div class="od-card">
          <div class="od-card-head">
            <h3 class="od-card-title">Still Off Now (${d.stillOffNow.length})</h3>
          </div>
          ${
            d.stillOffNow.length
              ? `<div class="od-list">
                  ${d.stillOffNow
                    .map(
                      (s) => `
                    <div class="od-list-row">
                      <div style="min-width:0">
                        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                          <strong>Unit ${esc(s.unit)}</strong>
                          ${s.driver ? `<span class="mut">${esc(s.driver)}</span>` : ''}
                          ${partyPills(incParties(s), { showSplit: true })}
                        </div>
                        <div class="mut" style="font-size:12.5px;margin-top:4px">
                          Since ${esc(fmtDateShort(s.startDate))} · <strong>${s.daysSoFar}d so far</strong> · ${esc(s.reasonName)}
                          ${s.note ? ` — ${esc(s.note.slice(0, 90))}${s.note.length > 90 ? '…' : ''}` : ''}
                        </div>
                      </div>
                      <button type="button" class="sm" data-edit-inc="${esc(s.id)}">Update</button>
                    </div>`
                    )
                    .join('')}
                </div>`
              : `<p class="mut" style="margin:0">No trucks currently marked "Still off".</p>`
          }
        </div>

        <div class="od-card">
          <div class="od-card-head">
            <h3 class="od-card-title">Top 5 Repeat Drivers</h3>
          </div>
          ${
            d.topRepeatDrivers.length
              ? `<div class="od-list">
                  ${d.topRepeatDrivers
                    .map(
                      (drv, idx) => `
                    <div class="od-list-row clickable" role="button" tabindex="0" data-filter-driver="${esc(drv.driver)}" data-filter-unit="${esc(drv.units[0] || '')}">
                      <div>
                        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                          <span class="mut od-num" style="font-weight:700">#${idx + 1}</span>
                          <strong>${esc(drv.driver)}</strong>
                          <span class="mut" style="font-size:12px">Unit ${esc(drv.units.join(', '))}</span>
                        </div>
                        <div class="mut" style="font-size:12px;margin-top:3px">Most common: ${esc(drv.topParty)}</div>
                      </div>
                      <div style="text-align:right">
                        <div class="od-num" style="font-weight:700">${drv.incidentCount}× · ${esc(fmtDays(drv.rawDays))}</div>
                        <div class="mut od-num" style="font-size:11.5px">${esc(fmtDays(drv.adjustedDays))} billable</div>
                      </div>
                    </div>`
                    )
                    .join('')}
                </div>`
              : `<p class="mut" style="margin:0">No driver incidents recorded in ${esc(monthLabel(d.month))}.</p>`
          }
        </div>
      </section>

      <!-- 8. Monthly Downtime vs Uptime Chart + Table -->
      <section class="od-card">
        <div class="od-card-head">
          <h3 class="od-card-title">Monthly Uptime vs Downtime</h3>
        </div>
        <div class="od-chart-box" id="odMonthlyChart" style="margin-bottom:20px"></div>
        <div class="od-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Month</th>
                <th class="num">Active Trucks</th>
                <th class="num">Total Days</th>
                <th class="num">Off Days</th>
                <th class="num">Downtime</th>
                <th class="num">Uptime</th>
                <th class="num">Status</th>
              </tr>
            </thead>
            <tbody>
              ${[...d.monthlyHistory]
                .reverse()
                .map(
                  (m) => `
                <tr class="link ${m.month === d.month ? 'editing' : ''}" data-pick-month="${esc(m.month)}">
                  <td><strong>${esc(monthLabel(m.month))}</strong></td>
                  <td class="num">${m.activeTrucks}</td>
                  <td class="num">${m.totalDays}</td>
                  <td class="num" title="${fmtNum(m.rawOffDays)}d total, ${fmtNum(m.freeHomeDays)}d free home excluded">${esc(fmtNum(m.offDays))}</td>
                  <td class="num">${m.downtimePct !== null ? m.downtimePct.toFixed(1) + '%' : '—'}</td>
                  <td class="num"><strong style="color:${uptimeColor(m.availabilityPct)}">${m.availabilityPct !== null ? m.availabilityPct.toFixed(1) + '%' : '—'}</strong></td>
                  <td class="num">${bandBadge(m.band)}</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;

    // Render Fleet Performance Dashboard tables (Overview + Downtime Breakdown)
    renderFleetPerformanceCard(document.getElementById('odFleetPerfCard'));

    // Render SVG Charts & wire interactive clicks + tooltips
    mountDailyLineChart(document.getElementById('odDailyChart'), d);
    mountStackedMonthlyChart(document.getElementById('odStackedChart'), d);
    mountGroupedMonthlyChart(document.getElementById('odGroupedChart'), document.getElementById('odGroupedLegend'), d);
    mountMonthlyAvsDChart(document.getElementById('odMonthlyChart'), d);

    const wireOverviewWeekCard = () => {
      const card = document.getElementById('odOvWeekCard');
      if (!card) return;
      const activeWk = resolveSelectedWeek(d.weeks);
      card.querySelectorAll('[data-ov-pick-wk]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.selectedWeek = Number(btn.dataset.ovPickWk);
          const nextWk = resolveSelectedWeek(d.weeks);
          card.innerHTML = renderOverviewWeekSectionHtml(d, nextWk);
          wireOverviewWeekCard();
        });
      });
      card.querySelector('#odOvCopyWk')?.addEventListener('click', (ev) => {
        if (activeWk) copyText(activeWk.copyReportText, ev.currentTarget);
      });
      card.querySelector('#odOvWkGraph')?.addEventListener('click', () => {
        if (activeWk) openWeeklyGraphDrawer(d, activeWk);
      });
      card.querySelector('#odOvWkReport')?.addEventListener('click', async () => {
        if (!activeWk) return;
        const trucks =
          state.trucksData && state.trucksData.month === d.month
            ? state.trucksData
            : await api(`/offdays/trucks?month=${encodeURIComponent(d.month)}`);
        state.trucksData = trucks;
        openWeeklyReportDrawer(d, activeWk, trucks);
      });
      card.querySelector('#odOvOpenWkMatrix')?.addEventListener('click', () => {
        goTab('weeks');
      });
      card.querySelectorAll('[data-ov-day-tip]').forEach((chip) => {
        chip.addEventListener('mousemove', (ev) => showTip(ev, esc(chip.dataset.ovDayTip)));
        chip.addEventListener('mouseleave', hideTip);
      });
      card.querySelectorAll('[data-open-party]').forEach((el) => {
        el.addEventListener('click', () =>
          goTab('incidents', { filterIncidents: { month: d.month, party: el.dataset.openParty } })
        );
      });
    };
    wireOverviewWeekCard();

    container.querySelectorAll('[data-open-party]').forEach((el) => {
      if (el.closest('#odOvWeekCard')) return;
      const handler = () =>
        goTab('incidents', { filterIncidents: { month: d.month, party: el.dataset.openParty } });
      el.addEventListener('click', handler);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handler();
        }
      });
    });

    container.querySelectorAll('[data-filter-driver]').forEach((el) => {
      const handler = () =>
        goTab('incidents', {
          filterIncidents: { month: d.month, q: el.dataset.filterDriver.replace(/^Unit\s+/, '') },
        });
      el.addEventListener('click', handler);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handler();
        }
      });
    });

    container.querySelectorAll('[data-edit-inc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api(`/offdays/incidents?includeVoided=0`);
        const found = res.items.find((x) => x.id === btn.dataset.editInc);
        if (found) openLogDrawer(found);
      });
    });

    container.querySelectorAll('[data-pick-month]').forEach((tr) => {
      tr.addEventListener('click', () => {
        state.month = tr.dataset.pickMonth;
        state.selectedWeek = null;
        renderCurrentTabContent();
      });
    });
  }

  // ───────────────────────── FLEET PERFORMANCE DASHBOARD (IN OVERVIEW) ─────────────────────────
  const FP_MONTH_NAMES = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];

  const FP_CATEGORIES = [
    { key: 'homeTime', label: 'Home Time' },
    { key: 'shopTruckIssue', label: 'Shop / Truck Issue' },
    { key: 'transitEldWeather', label: 'Transit / ELD / Weather' },
    { key: 'dispatchBrokerFault', label: 'Dispatch / Broker Fault' },
    { key: 'accident', label: 'Accident' },
    { key: 'hrNoDriver', label: 'HR / No Driver' },
    { key: 'driverFault', label: 'Driver Fault' },
  ];

  const fpDaysInMonth = (ym) => {
    const [y, m] = ym.split('-').map(Number);
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  };

  const fpRound1 = (n) => Math.round(n * 10) / 10;
  const fpRound2 = (n) => Math.round(n * 100) / 100;

  const fpFmtInt = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    return Math.round(v) === v
      ? v.toLocaleString('en-US')
      : fpRound1(v).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  };

  const fpFmtDec1 = (n) => {
    const v = Number(n);
    return Number.isFinite(v) ? v.toFixed(1) : '0.0';
  };

  const fpFmtBreak = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    const r = fpRound2(v);
    return String(r);
  };

  const fpFmtPct = (n) => {
    const v = Number(n);
    return `${(Number.isFinite(v) ? v : 0).toFixed(1)}%`;
  };

  function fpComputeDraftMetrics(draft, baseRow) {
    const activeTrucks = Math.max(0, Number(draft.activeTrucks) || 0);
    const daysInMonth = Math.min(31, Math.max(1, Number(draft.daysInMonth) || fpDaysInMonth(draft.month)));
    const breakdown = {};
    let nonWorking = 0;
    for (const c of FP_CATEGORIES) {
      const v = Math.max(0, Number(draft[c.key]) || 0);
      breakdown[c.key] = fpRound2(v);
      nonWorking += breakdown[c.key];
    }
    nonWorking = fpRound2(nonWorking);

    const capacityTouched =
      draft.isNew ||
      draft.dirtyFields.has('activeTrucks') ||
      draft.dirtyFields.has('daysInMonth') ||
      (baseRow?.overriddenFields || []).includes('activeTrucks') ||
      (baseRow?.overriddenFields || []).includes('daysInMonth');

    const formulaWorking = fpRound2(activeTrucks * daysInMonth);
    const totalWorkingDays =
      state.fleetPerf.basis === 'formula' || capacityTouched || !baseRow || baseRow.actualFleetWorkingDays === 0
        ? formulaWorking
        : baseRow.actualFleetWorkingDays;

    const workedDays = fpRound2(Math.max(0, totalWorkingDays - nonWorking));
    const downtimePct =
      totalWorkingDays > 0 ? fpRound1(Math.min(100, Math.max(0, (nonWorking / totalWorkingDays) * 100))) : 0;
    const availabilityPct = totalWorkingDays > 0 ? fpRound1(Math.max(0, 100 - downtimePct)) : 0;

    return {
      activeTrucks,
      daysInMonth,
      totalWorkingDays,
      workedDays,
      nonWorkingDays: nonWorking,
      downtimePct,
      availabilityPct,
      breakdown,
    };
  }

  function fpStartEditingMonth(ym, baseRow) {
    const fp = state.fleetPerf;
    const [y, m] = ym.split('-').map(Number);
    const dim = baseRow ? baseRow.daysInMonth : fpDaysInMonth(ym);
    const isNew = !baseRow || (baseRow.live.actualFleetWorkingDays === 0 && baseRow.live.nonWorkingDays === 0 && !baseRow.hasOverride);
    fp.editingMonth = ym;
    fp.error = '';
    fp.pickYear = String(y);
    fp.pickMonth = String(m).padStart(2, '0');
    fp.draft = {
      month: ym,
      isNew,
      activeTrucks: baseRow ? String(baseRow.activeTrucks) : '0',
      daysInMonth: String(dim),
      homeTime: baseRow ? String(baseRow.breakdown.homeTime) : '0',
      shopTruckIssue: baseRow ? String(baseRow.breakdown.shopTruckIssue) : '0',
      transitEldWeather: baseRow ? String(baseRow.breakdown.transitEldWeather) : '0',
      dispatchBrokerFault: baseRow ? String(baseRow.breakdown.dispatchBrokerFault) : '0',
      accident: baseRow ? String(baseRow.breakdown.accident) : '0',
      hrNoDriver: baseRow ? String(baseRow.breakdown.hrNoDriver) : '0',
      driverFault: baseRow ? String(baseRow.breakdown.driverFault) : '0',
      dirtyFields: new Set(),
    };
  }

  async function refreshFleetPerformanceData(cardEl, opts = {}) {
    const fp = state.fleetPerf;
    const qs = new URLSearchParams({ basis: fp.basis || 'actual' });
    if (fp.yearFilter) qs.set('year', fp.yearFilter);
    const incMo = opts.includeMonth || state.month;
    if (incMo) qs.set('month', incMo);
    try {
      const data = await api(`/offdays/fleet-performance?${qs.toString()}`);
      fp.data = data;
      fp.error = '';
      renderFleetPerformanceCard(cardEl);
    } catch (err) {
      if (err.message === 'Signed out') return;
      fp.error = err.message || 'Could not load Fleet Performance Dashboard.';
      renderFleetPerformanceCard(cardEl);
    }
  }

  function renderFleetPerformanceCard(cardEl) {
    if (!cardEl) return;
    const fp = state.fleetPerf;
    const data = fp.data;
    if (!data) {
      cardEl.innerHTML = `<div class="od-loading"><div class="od-skel" style="height:200px"></div></div>`;
      return;
    }

    const todayYm = data.today ? data.today.slice(0, 7) : state.month || new Date().toISOString().slice(0, 7);
    if (!fp.pickYear) fp.pickYear = (state.month || todayYm).slice(0, 4);
    if (!fp.pickMonth) fp.pickMonth = (state.month || todayYm).slice(5, 7);

    // Combine persisted/live rows with a newly-selected draft month if not yet in data.rows
    let displayRows = [...(data.rows || [])];
    if (fp.editingMonth && fp.draft && !displayRows.some((r) => r.month === fp.editingMonth)) {
      const [dy, dm] = fp.editingMonth.split('-').map(Number);
      const dim = fpDaysInMonth(fp.editingMonth);
      displayRows.push({
        month: fp.editingMonth,
        year: dy,
        monthNum: dm,
        monthLabel: monthLabel(fp.editingMonth),
        activeTrucks: 0,
        daysInMonth: dim,
        elapsedDays: 0,
        totalWorkingDays: 0,
        formulaWorkingDays: 0,
        actualFleetWorkingDays: 0,
        workedDays: 0,
        nonWorkingDays: 0,
        downtimePct: 0,
        availabilityPct: 0,
        breakdown: {
          homeTime: 0,
          shopTruckIssue: 0,
          transitEldWeather: 0,
          dispatchBrokerFault: 0,
          accident: 0,
          hrNoDriver: 0,
          driverFault: 0,
        },
        fleetCounts: { totalInMonth: 0, activeDrivers: 0, inactiveDrivers: 0, leftFleet: 0 },
        live: {
          activeTrucks: 0,
          daysInMonth: dim,
          actualFleetWorkingDays: 0,
          formulaWorkingDays: 0,
          nonWorkingDays: 0,
          breakdown: {
            homeTime: 0,
            shopTruckIssue: 0,
            transitEldWeather: 0,
            dispatchBrokerFault: 0,
            accident: 0,
            hrNoDriver: 0,
            driverFault: 0,
          },
        },
        hasOverride: false,
        overriddenFields: [],
        updatedAt: '',
        updatedBy: '',
      });
      displayRows.sort((a, b) => a.month.localeCompare(b.month));
    }

    const rowMap = new Map(displayRows.map((r) => [r.month, r]));
    const editingRow = fp.editingMonth ? rowMap.get(fp.editingMonth) : null;
    const draftMetrics = fp.editingMonth && fp.draft ? fpComputeDraftMetrics(fp.draft, editingRow) : null;

    // Live-updated breakdown totals (reflects unsaved draft edits in real time)
    const liveTotals = {};
    for (const c of FP_CATEGORIES) {
      let sum = 0;
      for (const r of displayRows) {
        const val =
          fp.editingMonth === r.month && draftMetrics ? draftMetrics.breakdown[c.key] : r.breakdown[c.key];
        sum += Number(val) || 0;
      }
      liveTotals[c.key] = fpRound2(sum);
    }

    // Highlighted month snapshot (selected overview month or latest row)
    const focusRow =
      rowMap.get(fp.editingMonth || '') ||
      rowMap.get(state.month || '') ||
      displayRows[displayRows.length - 1] ||
      null;

    const availYears = [...new Set([...(data.availableYears || []), Number(todayYm.slice(0, 4))])].sort((a, b) => a - b);
    const curPickYear = Number(fp.pickYear) || Number(todayYm.slice(0, 4));
    const yearChoices = [...new Set([...availYears, curPickYear - 1, curPickYear, curPickYear + 1])].sort((a, b) => a - b);

    const snapshotBarHtml = focusRow
      ? (() => {
          const fc = focusRow.fleetCounts || { totalInMonth: 0, activeDrivers: 0, inactiveDrivers: 0, leftFleet: 0 };
          const isEd = fp.editingMonth === focusRow.month && draftMetrics;
          const worked = isEd ? draftMetrics.workedDays : focusRow.workedDays;
          const nonW = isEd ? draftMetrics.nonWorkingDays : focusRow.nonWorkingDays;
          const avail = isEd ? draftMetrics.availabilityPct : focusRow.availabilityPct;
          return `
            <div class="od-fp-snapshot" aria-label="Selected month fleet status breakdown">
              <span class="od-fp-snap-mo">${esc(focusRow.monthLabel)}</span>
              <span class="od-fp-snap-pill active" title="Trucks in fleet with active driver at end of period">
                <span class="od-fs-dot" aria-hidden="true"></span>
                Active Drivers: <strong class="od-num">${fc.activeDrivers}</strong>
              </span>
              <span class="od-fp-snap-pill inactive" title="Trucks in fleet tagged HR / No Driver at end of period">
                <span class="od-fs-dot" aria-hidden="true"></span>
                Inactive (No Driver): <strong class="od-num">${fc.inactiveDrivers}</strong>
              </span>
              ${
                fc.leftFleet > 0
                  ? `<span class="od-fp-snap-pill left" title="Trucks active earlier in ${esc(focusRow.monthLabel)} that left before period end">
                      <span class="od-fs-dot" aria-hidden="true"></span>
                      Left Fleet: <strong class="od-num">${fc.leftFleet}</strong>
                    </span>`
                  : ''
              }
              <span class="od-fp-snap-sep" aria-hidden="true"></span>
              <span class="od-fp-snap-stat">
                Worked: <strong class="od-num" style="color:var(--ok)" data-fp-snap="worked">${esc(fpFmtInt(worked))}d</strong>
              </span>
              <span class="od-fp-snap-stat">
                Non-Working: <strong class="od-num" data-fp-snap="nonWorking">${esc(fpFmtDec1(nonW))}d</strong>
              </span>
              <span class="od-fp-snap-stat">
                Availability: <strong class="od-num" style="color:${uptimeColor(avail)}" data-fp-snap="avail">${esc(fpFmtPct(avail))}</strong>
              </span>
            </div>`;
        })()
      : '';

    cardEl.innerHTML = `
      <div class="od-fp-head">
        <div>
          <h3 class="od-card-title">Fleet Performance Dashboard</h3>
          <p class="od-card-sub">
            Pulled from fixed fleet periods &amp; incidents (active/inactive drivers, clipped working &amp; non-working days). Click <strong>Edit</strong> on any month or pick a Month &amp; Year to enter figures.
          </p>
        </div>

        <div class="od-fp-controls">
          <div class="od-seg" role="group" aria-label="Working days calculation basis">
            <button type="button" data-fp-basis="actual" class="${fp.basis === 'actual' ? 'on' : ''}" title="Uses exact fixed fleet-period working days (accounts for mid-month joins, leaves, and elapsed days)">
              Fixed Fleet Days
            </button>
            <button type="button" data-fp-basis="formula" class="${fp.basis === 'formula' ? 'on' : ''}" title="Uses Active Trucks × Days in Month">
              Trucks × Days
            </button>
          </div>

          <select id="odFpYearFilter" aria-label="Filter by year" class="od-fp-select">
            <option value="" ${!fp.yearFilter ? 'selected' : ''}>All Years</option>
            ${availYears.map((y) => `<option value="${y}" ${String(fp.yearFilter) === String(y) ? 'selected' : ''}>${y}</option>`).join('')}
          </select>

          <div class="od-fp-picker" aria-label="Select or add month and year">
            <select id="odFpPickMonth" aria-label="Select month" class="od-fp-select">
              ${FP_MONTH_NAMES.map((name, i) => {
                const mStr = String(i + 1).padStart(2, '0');
                return `<option value="${mStr}" ${fp.pickMonth === mStr ? 'selected' : ''}>${esc(name)}</option>`;
              }).join('')}
            </select>
            <select id="odFpPickYear" aria-label="Select year" class="od-fp-select">
              ${yearChoices.map((y) => `<option value="${y}" ${String(curPickYear) === String(y) ? 'selected' : ''}>${y}</option>`).join('')}
            </select>
            <button type="button" class="sm pri" id="odFpPickGo">Edit / Add Month</button>
          </div>
        </div>
      </div>

      ${snapshotBarHtml}

      ${fp.error ? `<div class="od-error-box" style="margin-bottom:12px"><strong>Could not save changes</strong><span>${esc(fp.error)}</span></div>` : ''}

      <!-- Table 1: Fleet Performance Overview -->
      <div class="od-fp-section-block">
        <div class="od-fp-table-wrap">
          <table class="od-fp-table od-fp-overview-table" aria-label="Fleet Performance Overview">
            <thead>
              <tr>
                <th class="od-fp-col-month">MONTH</th>
                <th class="od-fp-col-num">ACTIVE TRUCKS</th>
                <th class="od-fp-col-num">DAYS IN MONTH</th>
                <th class="od-fp-col-num">TOTAL WORKING DAYS</th>
                <th class="od-fp-col-num">NON-WORKING DAYS</th>
                <th class="od-fp-col-num">DOWNTIME %</th>
                <th class="od-fp-col-num">AVAILABILITY %</th>
                <th class="od-fp-col-act">ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              ${
                displayRows.length
                  ? displayRows
                      .map((row) => {
                        const isEdit = fp.editingMonth === row.month && fp.draft && draftMetrics;
                        const isSel = row.month === state.month;
                        const fc = row.fleetCounts || { activeDrivers: 0, inactiveDrivers: 0, leftFleet: 0 };
                        const hasLiveCounts =
                          fc.totalInMonth > 0 && !(row.overriddenFields || []).includes('activeTrucks');
                        const showElapsedSub =
                          row.elapsedDays > 0 &&
                          row.elapsedDays < row.daysInMonth &&
                          !(row.overriddenFields || []).includes('daysInMonth');

                        if (isEdit) {
                          return `
                            <tr class="od-fp-row is-editing" data-fp-row="${esc(row.month)}">
                              <td class="od-fp-td-month">
                                <strong>${esc(row.monthLabel)}</strong>
                                <span class="od-fp-badge editing">Editing</span>
                              </td>
                              <td class="od-fp-td-num">
                                <input type="number" class="od-fp-input" min="0" max="10000" step="1"
                                  data-fp-input="activeTrucks" value="${esc(fp.draft.activeTrucks)}" aria-label="Active Trucks for ${esc(row.monthLabel)}">
                              </td>
                              <td class="od-fp-td-num">
                                <input type="number" class="od-fp-input" min="1" max="31" step="1"
                                  data-fp-input="daysInMonth" value="${esc(fp.draft.daysInMonth)}" aria-label="Days in Month for ${esc(row.monthLabel)}">
                              </td>
                              <td class="od-fp-td-num">
                                <strong class="od-num" data-fp-calc="totalWorkingDays">${esc(fpFmtInt(draftMetrics.totalWorkingDays))}</strong>
                                <div class="od-fp-sub" data-fp-calc="workedDays">Worked: ${esc(fpFmtInt(draftMetrics.workedDays))}</div>
                              </td>
                              <td class="od-fp-td-num">
                                <strong class="od-num" data-fp-calc="nonWorkingDays">${esc(fpFmtDec1(draftMetrics.nonWorkingDays))}</strong>
                              </td>
                              <td class="od-fp-td-pct">
                                <strong class="od-num" data-fp-calc="downtimePct">${esc(fpFmtPct(draftMetrics.downtimePct))}</strong>
                              </td>
                              <td class="od-fp-td-pct">
                                <strong class="od-num" data-fp-calc="availabilityPct">${esc(fpFmtPct(draftMetrics.availabilityPct))}</strong>
                              </td>
                              <td class="od-fp-td-act">
                                <button type="button" class="sm pri" id="odFpSaveBtn" ${fp.saving ? 'disabled' : ''}>${fp.saving ? 'Saving…' : 'Save'}</button>
                                <button type="button" class="sm" id="odFpCancelBtn" ${fp.saving ? 'disabled' : ''}>Cancel</button>
                              </td>
                            </tr>`;
                        }

                        const capTitle =
                          fp.basis === 'actual' && !row.overriddenFields.includes('activeTrucks') && !row.overriddenFields.includes('daysInMonth')
                            ? `Fixed fleet capacity: ${fpFmtInt(row.actualFleetWorkingDays)} truck-days (Active Trucks × Days in Month = ${fpFmtInt(row.formulaWorkingDays)}) · Actual Worked: ${fpFmtInt(row.workedDays)}`
                            : `Formula: ${row.activeTrucks} × ${row.daysInMonth} = ${fpFmtInt(row.formulaWorkingDays)} · Actual Worked: ${fpFmtInt(row.workedDays)}`;

                        return `
                          <tr class="od-fp-row ${isSel ? 'is-selected' : ''}" data-fp-row="${esc(row.month)}">
                            <td class="od-fp-td-month">
                              <button type="button" class="od-fp-month-btn" data-fp-focus-month="${esc(row.month)}" title="Switch Overview to ${esc(row.monthLabel)}">
                                ${esc(row.monthLabel)}
                              </button>
                              ${row.hasOverride ? `<span class="od-fp-badge edited" title="Contains saved manual edits${row.updatedBy ? ` by ${esc(row.updatedBy)}` : ''}">Edited</span>` : ''}
                            </td>
                            <td class="od-fp-td-num" title="${hasLiveCounts ? `${fc.activeDrivers} active, ${fc.inactiveDrivers} inactive (HR/No Driver)${fc.leftFleet ? `, ${fc.leftFleet} left` : ''}` : ''}">
                              <span class="od-num">${row.activeTrucks}</span>
                              ${
                                hasLiveCounts
                                  ? `<div class="od-fp-sub">${fc.activeDrivers} act · ${fc.inactiveDrivers} inact${fc.leftFleet ? ` · ${fc.leftFleet} left` : ''}</div>`
                                  : ''
                              }
                            </td>
                            <td class="od-fp-td-num">
                              <span class="od-num">${row.daysInMonth}</span>
                              ${showElapsedSub ? `<div class="od-fp-sub">${row.elapsedDays}d elapsed</div>` : ''}
                            </td>
                            <td class="od-fp-td-num" title="${esc(capTitle)}">
                              <span class="od-num">${esc(fpFmtInt(row.totalWorkingDays))}</span>
                              <div class="od-fp-sub">Worked: ${esc(fpFmtInt(row.workedDays))}</div>
                            </td>
                            <td class="od-fp-td-num">
                              <span class="od-num">${esc(fpFmtDec1(row.nonWorkingDays))}</span>
                            </td>
                            <td class="od-fp-td-pct">
                              <strong class="od-num">${esc(fpFmtPct(row.downtimePct))}</strong>
                            </td>
                            <td class="od-fp-td-pct">
                              <strong class="od-num">${esc(fpFmtPct(row.availabilityPct))}</strong>
                            </td>
                            <td class="od-fp-td-act">
                              <button type="button" class="sm" data-fp-edit="${esc(row.month)}">Edit</button>
                              ${
                                row.hasOverride
                                  ? `<button type="button" class="sm ghost" data-fp-reset="${esc(row.month)}" title="Reset to live fixed fleet data">Reset</button>`
                                  : ''
                              }
                            </td>
                          </tr>`;
                      })
                      .join('')
                  : `<tr><td colspan="8" style="text-align:center;padding:24px" class="mut">No months for the selected year. Pick a Month &amp; Year above to add figures.</td></tr>`
              }
            </tbody>
          </table>
        </div>
      </div>

      <!-- Table 2: Downtime Breakdown -->
      <div class="od-fp-section-block">
        <div class="od-fp-table-wrap">
          <table class="od-fp-table od-fp-breakdown-table" aria-label="Downtime Breakdown">
            <thead>
              <tr>
                <th class="od-fp-col-month">MONTH</th>
                ${FP_CATEGORIES.map((c) => `<th class="od-fp-col-num">${esc(c.label)}</th>`).join('')}
              </tr>
            </thead>
            <tbody>
              ${
                displayRows.length
                  ? displayRows
                      .map((row) => {
                        const isEdit = fp.editingMonth === row.month && fp.draft && draftMetrics;
                        const isSel = row.month === state.month;

                        if (isEdit) {
                          return `
                            <tr class="od-fp-row is-editing" data-fp-bd-row="${esc(row.month)}">
                              <td class="od-fp-td-month">
                                <strong>${esc(row.monthLabel)}</strong>
                              </td>
                              ${FP_CATEGORIES.map(
                                (c) => `
                                <td class="od-fp-td-num">
                                  <input type="number" class="od-fp-input" min="0" max="100000" step="0.01"
                                    data-fp-input="${esc(c.key)}" value="${esc(fp.draft[c.key])}" aria-label="${esc(c.label)} for ${esc(row.monthLabel)}">
                                </td>`
                              ).join('')}
                            </tr>`;
                        }

                        return `
                          <tr class="od-fp-row ${isSel ? 'is-selected' : ''}" data-fp-bd-row="${esc(row.month)}">
                            <td class="od-fp-td-month">
                              <strong>${esc(row.monthLabel)}</strong>
                            </td>
                            ${FP_CATEGORIES.map((c) => {
                              const val = row.breakdown[c.key];
                              const isManual = (row.overriddenFields || []).includes(c.key);
                              const liveVal = row.live?.breakdown?.[c.key] ?? 0;
                              const tip = isManual ? `Manual override (live fleet data: ${fpFmtBreak(liveVal)})` : `Live fleet data`;
                              return `
                                <td class="od-fp-td-num ${isManual ? 'is-overridden' : ''}" title="${esc(tip)}" data-fp-dbl-edit="${esc(row.month)}">
                                  <span class="od-num">${esc(fpFmtBreak(val))}</span>
                                </td>`;
                            }).join('')}
                          </tr>`;
                      })
                      .join('')
                  : `<tr><td colspan="8" style="text-align:center;padding:24px" class="mut">No downtime breakdown records for the selected year.</td></tr>`
              }
            </tbody>
            <tfoot>
              <tr class="od-fp-total-row">
                <td class="od-fp-td-month"><strong>Total</strong></td>
                ${FP_CATEGORIES.map(
                  (c) => `
                  <td class="od-fp-td-num">
                    <strong class="od-num" data-fp-total="${esc(c.key)}">${esc(fpFmtBreak(liveTotals[c.key]))}</strong>
                  </td>`
                ).join('')}
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;

    // Wire Basis toggle (Fixed Fleet Days vs Trucks × Days)
    cardEl.querySelectorAll('[data-fp-basis]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextBasis = btn.dataset.fpBasis === 'formula' ? 'formula' : 'actual';
        if (fp.basis === nextBasis) return;
        fp.basis = nextBasis;
        refreshFleetPerformanceData(cardEl);
      });
    });

    // Wire Year filter
    cardEl.querySelector('#odFpYearFilter')?.addEventListener('change', (e) => {
      fp.yearFilter = e.target.value || '';
      fp.editingMonth = null;
      fp.draft = null;
      refreshFleetPerformanceData(cardEl);
    });

    // Wire Month & Year Picker ("Edit / Add Month")
    cardEl.querySelector('#odFpPickMonth')?.addEventListener('change', (e) => {
      fp.pickMonth = e.target.value;
    });
    cardEl.querySelector('#odFpPickYear')?.addEventListener('change', (e) => {
      fp.pickYear = e.target.value;
    });
    cardEl.querySelector('#odFpPickGo')?.addEventListener('click', async () => {
      const m = cardEl.querySelector('#odFpPickMonth')?.value || fp.pickMonth || todayYm.slice(5, 7);
      const y = cardEl.querySelector('#odFpPickYear')?.value || fp.pickYear || todayYm.slice(0, 4);
      const targetYm = `${y}-${m}`;
      fp.pickMonth = m;
      fp.pickYear = y;
      // If year filter would hide the chosen year, switch to that year or All Years
      if (fp.yearFilter && String(fp.yearFilter) !== String(y)) {
        fp.yearFilter = '';
        await refreshFleetPerformanceData(cardEl, { includeMonth: targetYm });
      }
      const existing = (fp.data?.rows || []).find((r) => r.month === targetYm) || null;
      fpStartEditingMonth(targetYm, existing);
      renderFleetPerformanceCard(cardEl);
      cardEl.querySelector('[data-fp-input="activeTrucks"]')?.focus();
    });

    // Wire clicking a month name to focus Overview on that month
    cardEl.querySelectorAll('[data-fp-focus-month]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ym = btn.dataset.fpFocusMonth;
        if (ym && ym !== state.month) {
          state.month = ym;
          state.selectedWeek = null;
          renderCurrentTabContent();
        }
      });
    });

    // Wire Edit button & double-click edit on breakdown cells
    cardEl.querySelectorAll('[data-fp-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ym = btn.dataset.fpEdit;
        fpStartEditingMonth(ym, rowMap.get(ym) || null);
        renderFleetPerformanceCard(cardEl);
        cardEl.querySelector('[data-fp-input="activeTrucks"]')?.focus();
      });
    });
    cardEl.querySelectorAll('[data-fp-dbl-edit]').forEach((td) => {
      td.addEventListener('dblclick', () => {
        const ym = td.dataset.fpDblEdit;
        fpStartEditingMonth(ym, rowMap.get(ym) || null);
        renderFleetPerformanceCard(cardEl);
      });
    });

    // Wire Reset to Live button
    cardEl.querySelectorAll('[data-fp-reset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ym = btn.dataset.fpReset;
        const ok = await ask({
          title: `Reset ${monthLabel(ym)} to live fleet data?`,
          body: 'This removes your manual overrides for this month and restores the live fixed fleet figures.',
          confirm: 'Reset to Live',
        });
        if (!ok) return;
        try {
          const qs = new URLSearchParams({ basis: fp.basis || 'actual' });
          if (fp.yearFilter) qs.set('year', fp.yearFilter);
          const res = await api(`/offdays/fleet-performance/${encodeURIComponent(ym)}?${qs.toString()}`, 'DELETE');
          fp.data = res.dashboard;
          fp.editingMonth = null;
          fp.draft = null;
          fp.error = '';
          toast(`${monthLabel(ym)} reset to live fleet data`);
          renderFleetPerformanceCard(cardEl);
        } catch (err) {
          toast(err.message || 'Could not reset month', 'bad');
        }
      });
    });

    // Wire inline editing live auto-recalculation, Save, Cancel, Enter/Escape
    if (fp.editingMonth && fp.draft) {
      const updateLivePreview = () => {
        const m = fpComputeDraftMetrics(fp.draft, editingRow);
        const setTxt = (sel, txt) => {
          const el = cardEl.querySelector(sel);
          if (el) el.textContent = txt;
        };
        setTxt('[data-fp-calc="totalWorkingDays"]', fpFmtInt(m.totalWorkingDays));
        setTxt('[data-fp-calc="workedDays"]', `Worked: ${fpFmtInt(m.workedDays)}`);
        setTxt('[data-fp-calc="nonWorkingDays"]', fpFmtDec1(m.nonWorkingDays));
        setTxt('[data-fp-calc="downtimePct"]', fpFmtPct(m.downtimePct));
        setTxt('[data-fp-calc="availabilityPct"]', fpFmtPct(m.availabilityPct));

        // Update snapshot bar if focused on the edited month
        if (focusRow && focusRow.month === fp.editingMonth) {
          setTxt('[data-fp-snap="worked"]', `${fpFmtInt(m.workedDays)}d`);
          setTxt('[data-fp-snap="nonWorking"]', `${fpFmtDec1(m.nonWorkingDays)}d`);
          const availEl = cardEl.querySelector('[data-fp-snap="avail"]');
          if (availEl) {
            availEl.textContent = fpFmtPct(m.availabilityPct);
            availEl.style.color = uptimeColor(m.availabilityPct);
          }
        }

        // Update Table 2 Total row live
        for (const c of FP_CATEGORIES) {
          let sum = 0;
          for (const r of displayRows) {
            const v = r.month === fp.editingMonth ? m.breakdown[c.key] : r.breakdown[c.key];
            sum += Number(v) || 0;
          }
          setTxt(`[data-fp-total="${c.key}"]`, fpFmtBreak(fpRound2(sum)));
        }
      };

      const doSave = async () => {
        if (fp.saving) return;
        const dft = fp.draft;
        const base = editingRow;
        const prevOverrides = new Set(base?.overriddenFields || []);

        const payload = {
          basis: fp.basis || 'actual',
          yearFilter: fp.yearFilter || null,
        };

        const resolveField = (field, liveVal, isInt = false) => {
          const rawStr = String(dft[field] ?? '').trim();
          if (rawStr === '') return null;
          const num = Number(rawStr);
          if (!Number.isFinite(num) || num < 0) return num; // let server return clean validation error
          const norm = isInt ? num : fpRound2(num);
          // Persist explicit value if: new month, previously overridden, or user changed it from live
          if (dft.isNew || prevOverrides.has(field) || dft.dirtyFields.has(field) || norm !== liveVal) {
            return norm;
          }
          return null;
        };

        payload.activeTrucks = resolveField('activeTrucks', base?.live?.activeTrucks ?? 0, true);
        payload.daysInMonth = resolveField('daysInMonth', base?.live?.daysInMonth ?? fpDaysInMonth(dft.month), true);
        for (const c of FP_CATEGORIES) {
          payload[c.key] = resolveField(c.key, base?.live?.breakdown?.[c.key] ?? 0, false);
        }

        fp.saving = true;
        fp.error = '';
        const saveBtn = cardEl.querySelector('#odFpSaveBtn');
        if (saveBtn) {
          saveBtn.disabled = true;
          saveBtn.textContent = 'Saving…';
        }

        try {
          const res = await api(`/offdays/fleet-performance/${encodeURIComponent(dft.month)}`, 'PUT', payload);
          fp.data = res.dashboard;
          fp.editingMonth = null;
          fp.draft = null;
          fp.saving = false;
          fp.error = '';
          toast(`Saved ${monthLabel(dft.month)} Fleet Performance figures`);
          renderFleetPerformanceCard(cardEl);
        } catch (err) {
          fp.saving = false;
          fp.error = err.message || 'Could not save Fleet Performance figures.';
          renderFleetPerformanceCard(cardEl);
        }
      };

      cardEl.querySelectorAll('[data-fp-input]').forEach((inp) => {
        const field = inp.dataset.fpInput;
        inp.addEventListener('input', () => {
          fp.draft[field] = inp.value;
          fp.draft.dirtyFields.add(field);
          updateLivePreview();
        });
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            doSave();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            fp.editingMonth = null;
            fp.draft = null;
            fp.error = '';
            renderFleetPerformanceCard(cardEl);
          }
        });
      });

      cardEl.querySelector('#odFpSaveBtn')?.addEventListener('click', doSave);
      cardEl.querySelector('#odFpCancelBtn')?.addEventListener('click', () => {
        fp.editingMonth = null;
        fp.draft = null;
        fp.error = '';
        renderFleetPerformanceCard(cardEl);
      });
    }
  }

  function renderParetoHtml(d) {
    if (!d.causes.length) {
      return `<p class="mut" style="margin:0">No off-day incidents in ${esc(monthLabel(d.month))}.</p>`;
    }
    const maxVal = Math.max(...d.causes.map((c) => c.adjustedDays || c.rawDays), 0.1);
    return `<div class="od-pareto">
      ${d.causes
        .map((c) => {
          const col = PARTY_COLORS[c.party] || '#94a3b8';
          const w = Math.max(2, (c.adjustedDays / maxVal) * 100);
          const sub =
            c.freeHomeDays > 0 ? ` (${fmtDays(c.rawDays)} raw, ${fmtDays(c.freeHomeDays)} free)` : '';
          return `
          <button type="button" class="od-bar-row" data-open-party="${esc(c.party)}"
            title="${esc(c.party)}: ${fmtDays(c.adjustedDays)} billable${sub} · ${c.incidentCount} incident(s) — Click to view">
            <span class="od-bar-name"><span class="od-party-dot" style="--p-color:${col}"></span>${esc(c.party)}</span>
            <span class="od-bar-track"><span class="od-bar-fill" style="width:${w.toFixed(1)}%;background:${col}"></span></span>
            <span class="od-bar-val">${esc(fmtDays(c.adjustedDays))}</span>
          </button>`;
        })
        .join('')}
    </div>`;
  }

  function mountDailyLineChart(el, d) {
    if (!el) return;
    const pts = d.dailySeries;
    if (!pts.length) {
      el.innerHTML = `<p class="mut" style="margin:0">No elapsed days in ${esc(monthLabel(d.month))} yet.</p>`;
      return;
    }

    const W = 760,
      H = 228,
      padL = 42,
      padR = 20,
      padT = 20,
      padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const [yrNum, moNum] = (d.month || '').split('-').map(Number);
    const daysInMo = yrNum && moNum ? new Date(Date.UTC(yrNum, moNum, 0)).getUTCDate() : 31;
    const maxDay = Math.max(pts[pts.length - 1].day, daysInMo);
    const peakVal = Math.max(
      8,
      ...pts.map((p) => Math.max(p.downtimePct ?? 0, p.ma7 ?? 0, p.momentumPct ?? 0))
    );
    const maxY = Math.min(100, Math.max(12, Math.ceil(peakVal / 5) * 5));

    const xOf = (day) => padL + ((day - 1) / Math.max(1, maxDay - 1)) * plotW;
    const yOf = (val) => padT + plotH - (Math.min(maxY, Math.max(0, val)) / maxY) * plotH;

    const actualPts = pts.filter((p) => !p.isForecast && p.downtimePct !== null);
    const forecastPts = pts.filter((p) => p.isForecast && p.downtimePct !== null);
    const maPts = actualPts.filter((p) => p.ma7 !== null);
    const momentumFuturePts = pts.filter((p) => p.isForecast && p.momentumPct !== null);

    const linePath = (arr, key) =>
      arr.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.day).toFixed(1)},${yOf(p[key]).toFixed(1)}`).join(' ');

    const forecastPath =
      actualPts.length && forecastPts.length
        ? linePath([actualPts[actualPts.length - 1], ...forecastPts], 'downtimePct')
        : '';

    const lastMaPt = maPts.length ? maPts[maPts.length - 1] : null;
    const momentumPath =
      lastMaPt && momentumFuturePts.length
        ? [
            `M${xOf(lastMaPt.day).toFixed(1)},${yOf(lastMaPt.ma7).toFixed(1)}`,
            ...momentumFuturePts.map((p) => `L${xOf(p.day).toFixed(1)},${yOf(p.momentumPct).toFixed(1)}`),
          ].join(' ')
        : '';
    const lastMomPt = momentumFuturePts.length ? momentumFuturePts[momentumFuturePts.length - 1] : null;
    const lastActual = actualPts.length ? actualPts[actualPts.length - 1] : null;
    const hasFuture = forecastPts.length > 0 || momentumFuturePts.length > 0;

    const yTicks = [0, Math.round(maxY / 2), maxY];
    const targetY = yOf(8);
    const stepW = plotW / Math.max(1, maxDay - 1);

    el.innerHTML = `
      <svg class="od-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily downtime percentage chart">
        ${yTicks
          .map(
            (t) => `
          <line x1="${padL}" y1="${yOf(t).toFixed(1)}" x2="${W - padR}" y2="${yOf(t).toFixed(1)}" stroke="var(--line-soft)" stroke-width="1"/>
          <text x="${padL - 8}" y="${(yOf(t) + 4).toFixed(1)}" fill="var(--mut)" font-size="11" text-anchor="end">${t}%</text>`
          )
          .join('')}
        ${
          lastActual && hasFuture
            ? `<line x1="${xOf(lastActual.day).toFixed(1)}" y1="${padT}" x2="${xOf(lastActual.day).toFixed(1)}" y2="${padT + plotH}" stroke="var(--line)" stroke-width="1" stroke-dasharray="3 3"/>
               <text x="${xOf(lastActual.day).toFixed(1)}" y="${padT - 5}" fill="var(--mut)" font-size="10" text-anchor="middle">Today</text>`
            : ''
        }
        <line x1="${padL}" y1="${targetY.toFixed(1)}" x2="${W - padR}" y2="${targetY.toFixed(1)}" stroke="var(--ok)" stroke-width="1.5" stroke-dasharray="5 4"/>
        <text x="${W - padR - 4}" y="${(targetY - 5).toFixed(1)}" fill="var(--ok)" font-size="10.5" text-anchor="end">8% target</text>

        ${actualPts.length ? `<path d="${linePath(actualPts, 'downtimePct')}" fill="none" stroke="var(--acc)" stroke-width="2.2" stroke-linejoin="round"/>` : ''}
        ${maPts.length ? `<path d="${linePath(maPts, 'ma7')}" fill="none" stroke="var(--ink)" stroke-opacity="0.72" stroke-width="1.8" stroke-linejoin="round"/>` : ''}
        ${forecastPath ? `<path d="${forecastPath}" fill="none" stroke="var(--pur)" stroke-width="2" stroke-dasharray="6 4"/>` : ''}
        ${momentumPath ? `<path d="${momentumPath}" fill="none" stroke="var(--warn)" stroke-width="2.2" stroke-dasharray="5 3" stroke-linejoin="round"/>` : ''}
        ${
          lastMomPt
            ? `<circle cx="${xOf(lastMomPt.day).toFixed(1)}" cy="${yOf(lastMomPt.momentumPct).toFixed(1)}" r="3.5" fill="var(--warn)" pointer-events="none"/>
               <text x="${(xOf(lastMomPt.day) - 4).toFixed(1)}" y="${(yOf(lastMomPt.momentumPct) < padT + 18 ? yOf(lastMomPt.momentumPct) + 14 : yOf(lastMomPt.momentumPct) - 7).toFixed(1)}" fill="var(--warn)" font-size="10.5" font-weight="600" text-anchor="end">${lastMomPt.momentumPct.toFixed(1)}%</text>`
            : ''
        }

        ${Array.from({ length: maxDay }, (_, i) => i + 1)
          .filter((day) => day === 1 || day % 5 === 0 || day === maxDay)
          .map(
            (day) => `<text x="${xOf(day).toFixed(1)}" y="${H - 8}" fill="var(--mut)" font-size="11" text-anchor="middle">${day}</text>`
          )
          .join('')}

        ${pts
          .map(
            (p, idx) =>
              `<rect x="${Math.max(padL, xOf(p.day) - stepW / 2).toFixed(1)}" y="${padT}" width="${Math.max(8, stepW).toFixed(1)}" height="${plotH}" fill="transparent" data-pt-idx="${idx}" style="cursor:pointer"/>
               ${
                 !p.isForecast && p.downtimePct !== null
                   ? `<circle cx="${xOf(p.day).toFixed(1)}" cy="${yOf(p.downtimePct).toFixed(1)}" r="2.8" fill="var(--acc)" pointer-events="none"/>`
                   : ''
               }`
          )
          .join('')}
      </svg>`;

    el.querySelectorAll('[data-pt-idx]').forEach((c) => {
      const p = pts[Number(c.dataset.ptIdx)];
      c.addEventListener('mousemove', (ev) => {
        if (p.isForecast) {
          const momLost = p.momentumPct !== null && p.activeTrucks > 0 ? (p.momentumPct / 100) * p.activeTrucks : null;
          const fParts = [];
          if (p.scheduledLost > 0) fParts.push(`${fmtDays(p.scheduledLost)} sched`);
          if (p.ongoingLost > 0) fParts.push(`${fmtDays(p.ongoingLost)} still off`);
          if (p.unplannedLost > 0) fParts.push(`${fmtDays(p.unplannedLost)} est.`);
          const fBreak = fParts.length ? ` (${fParts.join(' + ')})` : '';
          showTip(
            ev,
            `<strong>${esc(fmtDateShort(p.date))}</strong> <span class="mut">(Projected)</span><br>` +
              (p.downtimePct !== null
                ? `Forecast: <strong style="color:var(--pur)">${p.downtimePct.toFixed(1)}%</strong> (${(100 - p.downtimePct).toFixed(1)}% uptime · ${fmtDays(p.adjustedLost)}${fBreak})<br>`
                : '') +
              (p.momentumPct !== null
                ? `Momentum trend: <strong style="color:var(--warn)">${p.momentumPct.toFixed(1)}%</strong> (${(100 - p.momentumPct).toFixed(1)}% uptime${momLost !== null ? ` · ~${fmtDays(momLost)}` : ''})<br>`
                : '') +
              `Active trucks: ${p.activeTrucks}`
          );
        } else {
          showTip(
            ev,
            `<strong>${esc(fmtDateShort(p.date))}</strong><br>` +
              `Downtime: <strong>${p.downtimePct !== null ? p.downtimePct.toFixed(1) + '%' : '—'}</strong><br>` +
              (p.ma7 !== null ? `7-day MA: ${p.ma7.toFixed(1)}%<br>` : '') +
              `Lost: ${fmtDays(p.adjustedLost)} / ${p.activeTrucks} trucks`
          );
        }
      });
      c.addEventListener('mouseleave', hideTip);
    });
  }

  function mountStackedMonthlyChart(el, d) {
    if (!el) return;
    const months = d.monthlyHistory.slice(-8);
    if (!months.length) {
      el.innerHTML = `<p class="mut" style="margin:0">No monthly data yet.</p>`;
      return;
    }

    const W = 520,
      H = 220,
      padL = 40,
      padR = 12,
      padT = 14,
      padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxOff = Math.max(10, ...months.map((m) => m.offDays));
    const slotW = plotW / months.length;
    const barW = Math.min(44, Math.max(18, slotW * 0.56));
    const parties = Object.keys(PARTY_COLORS);

    const barsSvg = months
      .map((m, mi) => {
        const cx = padL + mi * slotW + slotW / 2;
        let accY = padT + plotH;
        const segs = parties
          .map((party) => {
            const v = m.byParty[party] || 0;
            if (v <= 0) return '';
            const segH = (v / maxOff) * plotH;
            accY -= segH;
            return `<rect x="${(cx - barW / 2).toFixed(1)}" y="${accY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, segH).toFixed(1)}"
              rx="2" fill="${PARTY_COLORS[party]}" data-st-mo="${esc(m.month)}" data-st-party="${esc(party)}" data-st-val="${esc(fmtNum(v))}" style="cursor:pointer"/>`;
          })
          .join('');
        return `${segs}<text x="${cx.toFixed(1)}" y="${H - 8}" fill="${m.month === d.month ? 'var(--ink)' : 'var(--mut)'}" font-weight="${m.month === d.month ? '600' : '400'}" font-size="11" text-anchor="middle">${esc(monthShort(m.month))}</text>`;
      })
      .join('');

    el.innerHTML = `
      <svg class="od-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Stacked monthly causes chart">
        ${[0, Math.round(maxOff / 2), Math.ceil(maxOff)]
          .map((t) => {
            const y = padT + plotH - (t / maxOff) * plotH;
            return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line-soft)"/>
                    <text x="${padL - 6}" y="${(y + 4).toFixed(1)}" fill="var(--mut)" font-size="11" text-anchor="end">${t}d</text>`;
          })
          .join('')}
        ${barsSvg}
      </svg>`;

    el.querySelectorAll('[data-st-party]').forEach((rect) => {
      rect.addEventListener('mousemove', (ev) => {
        showTip(
          ev,
          `<strong>${esc(monthLabel(rect.dataset.stMo))}</strong><br>${esc(rect.dataset.stParty)}: <strong>${esc(rect.dataset.stVal)}d</strong><br><span class="mut">Click to view incidents</span>`
        );
      });
      rect.addEventListener('mouseleave', hideTip);
      rect.addEventListener('click', () => {
        hideTip();
        goTab('incidents', {
          filterIncidents: { month: rect.dataset.stMo, party: rect.dataset.stParty },
        });
      });
    });
  }

  function mountGroupedMonthlyChart(el, legendEl, d) {
    if (!el) return;
    const months = d.monthlyHistory.slice(-8);
    if (!months.length) {
      el.innerHTML = `<p class="mut" style="margin:0">No monthly data yet.</p>`;
      return;
    }

    const allParties = Object.keys(PARTY_COLORS);
    // Show parties that have any days across displayed months (or all if completely empty)
    const activeParties = allParties.filter((p) => months.some((m) => (m.byParty[p] || 0) > 0));
    const parties = activeParties.length ? activeParties : allParties;

    if (legendEl) {
      legendEl.innerHTML = parties
        .map(
          (p) =>
            `<span><span class="od-party-dot" style="--p-color:${PARTY_COLORS[p]};display:inline-block;margin-right:5px"></span>${esc(p)}</span>`
        )
        .join('');
    }

    let maxVal = 0;
    for (const m of months) {
      for (const p of parties) maxVal = Math.max(maxVal, m.byParty[p] || 0);
    }
    const maxY = Math.max(10, Math.ceil(maxVal / 10) * 10);

    const W = Math.max(760, months.length * (parties.length * 18 + 44));
    const H = 250;
    const padL = 44;
    const padR = 16;
    const padT = 22;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / months.length;
    const groupW = Math.min(slotW * 0.78, parties.length * 26);
    const barGap = 2;
    const barW = Math.max(5, (groupW - barGap * (parties.length - 1)) / parties.length);

    const yOf = (val) => padT + plotH - (Math.min(maxY, Math.max(0, val)) / maxY) * plotH;
    const ticks = [0, Math.round(maxY * 0.25), Math.round(maxY * 0.5), Math.round(maxY * 0.75), maxY];

    const groupsSvg = months
      .map((m, mi) => {
        const cx = padL + mi * slotW + slotW / 2;
        const startX = cx - groupW / 2;
        const divider =
          mi > 0
            ? `<line x1="${(padL + mi * slotW).toFixed(1)}" y1="${padT}" x2="${(padL + mi * slotW).toFixed(1)}" y2="${padT + plotH}" stroke="var(--line-soft)" stroke-dasharray="3 3"/>`
            : '';

        const bars = parties
          .map((party, pi) => {
            const v = m.byParty[party] || 0;
            const bx = startX + pi * (barW + barGap);
            const by = yOf(v);
            const bh = Math.max(v > 0 ? 2 : 0, padT + plotH - by);
            const valLbl =
              v > 0 && barW >= 15
                ? `<text x="${(bx + barW / 2).toFixed(1)}" y="${(by - 4).toFixed(1)}" fill="var(--mut)" font-size="9.5" text-anchor="middle">${esc(fmtNum(v))}</text>`
                : '';
            return v > 0
              ? `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${PARTY_COLORS[party]}"
                   data-grp-mo="${esc(m.month)}" data-grp-party="${esc(party)}" data-grp-val="${esc(fmtNum(v))}" style="cursor:pointer"/>${valLbl}`
              : `<rect x="${bx.toFixed(1)}" y="${(padT + plotH - 1).toFixed(1)}" width="${barW.toFixed(1)}" height="1" fill="var(--line-soft)"/>`;
          })
          .join('');

        return `${divider}${bars}
          <text x="${cx.toFixed(1)}" y="${H - 10}" fill="${m.month === d.month ? 'var(--ink)' : 'var(--mut)'}" font-weight="${m.month === d.month ? '700' : '500'}" font-size="11.5" text-anchor="middle">${esc(monthShort(m.month))}</text>`;
      })
      .join('');

    el.innerHTML = `
      <svg class="od-chart-svg" viewBox="0 0 ${W} ${H}" style="min-width:${Math.min(W, 680)}px" role="img" aria-label="Side-by-side monthly causes comparison chart">
        ${ticks
          .map((t) => {
            const y = yOf(t);
            return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line-soft)"/>
                    <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" fill="var(--mut)" font-size="11" text-anchor="end">${t}d</text>`;
          })
          .join('')}
        ${groupsSvg}
      </svg>`;

    el.querySelectorAll('[data-grp-party]').forEach((rect) => {
      rect.addEventListener('mousemove', (ev) => {
        showTip(
          ev,
          `<strong>${esc(monthLabel(rect.dataset.grpMo))}</strong><br>${esc(rect.dataset.grpParty)}: <strong>${esc(rect.dataset.grpVal)}d</strong><br><span class="mut">Click to view incidents</span>`
        );
      });
      rect.addEventListener('mouseleave', hideTip);
      rect.addEventListener('click', () => {
        hideTip();
        goTab('incidents', {
          filterIncidents: { month: rect.dataset.grpMo, party: rect.dataset.grpParty },
        });
      });
    });
  }

  function mountMonthlyAvsDChart(el, d) {
    if (!el) return;
    const months = d.monthlyHistory.slice(-10);
    if (!months.length) return;

    const W = 760,
      H = 176,
      padL = 42,
      padR = 14,
      padT = 14,
      padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / months.length;
    const bw = Math.min(24, Math.max(10, slotW * 0.28));

    const yOf = (pct) => padT + plotH - (Math.min(100, Math.max(0, pct)) / 100) * plotH;

    el.innerHTML = `
      <svg class="od-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Monthly uptime versus downtime chart">
        ${[0, 50, 100]
          .map(
            (t) => `<line x1="${padL}" y1="${yOf(t).toFixed(1)}" x2="${W - padR}" y2="${yOf(t).toFixed(1)}" stroke="var(--line-soft)"/>
                    <text x="${padL - 8}" y="${(yOf(t) + 4).toFixed(1)}" fill="var(--mut)" font-size="11" text-anchor="end">${t}%</text>`
          )
          .join('')}
        ${months
          .map((m, i) => {
            const cx = padL + i * slotW + slotW / 2;
            const av = m.availabilityPct ?? 0;
            const dt = m.downtimePct ?? 0;
            const avY = yOf(av);
            const dtY = yOf(dt);
            return `
              <rect x="${(cx - bw - 2).toFixed(1)}" y="${avY.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, padT + plotH - avY).toFixed(1)}" rx="3" fill="var(--acc)" data-mad="${i}" style="cursor:pointer"/>
              <rect x="${(cx + 2).toFixed(1)}" y="${dtY.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, padT + plotH - dtY).toFixed(1)}" rx="3" fill="#f97316" data-mad="${i}" style="cursor:pointer"/>
              <text x="${cx.toFixed(1)}" y="${H - 7}" fill="var(--mut)" font-size="11" text-anchor="middle">${esc(monthShort(m.month))}</text>`;
          })
          .join('')}
      </svg>`;

    el.querySelectorAll('[data-mad]').forEach((r) => {
      const m = months[Number(r.dataset.mad)];
      r.addEventListener('mousemove', (ev) => {
        showTip(
          ev,
          `<strong>${esc(monthLabel(m.month))}</strong><br>` +
            `Uptime: <strong>${m.availabilityPct !== null ? m.availabilityPct.toFixed(1) + '%' : '—'}</strong>${m.band ? ` (${esc(m.band)})` : ''}<br>` +
            `Downtime: <strong>${m.downtimePct !== null ? m.downtimePct.toFixed(1) + '%' : '—'}</strong><br>` +
            `Lost: ${fmtDays(m.offDays)} / ${m.totalDays} truck-days`
        );
      });
      r.addEventListener('mouseleave', hideTip);
      r.addEventListener('click', () => {
        hideTip();
        state.month = m.month;
        state.selectedWeek = null;
        renderCurrentTabContent();
      });
    });
  }

  // ───────────────────────── TAB 2: WEEKS ─────────────────────────
  function renderWeeks(container, d, trucksData) {
    const selWeek = resolveSelectedWeek(d.weeks);
    const mf = state.weekMatrixFilter;

    // Prepare per-truck data clipped to the selected Mon–Sun week (only trucks active or having records in this week)
    const allTrucks = (trucksData?.trucks || [])
      .map((t) => {
        const cellByDate = new Map();
        let wkRawLost = 0;
        let wkAdjLost = 0;
        let wkOffCount = 0;
        let wkActiveDays = 0;
        const wkIncs = t.weekIncidents || t.incidents || [];
        const incById = new Map(wkIncs.map((inc) => [inc.id, inc]));

        for (const c of t.weekCells || t.cells || []) {
          if (selWeek && c.date >= selWeek.startDate && c.date <= selWeek.endDate) {
            cellByDate.set(c.date, c);
            if (c.active) wkActiveDays++;
            if (c.party) {
              const wgt = c.hoursLost ? c.hoursLost / 24 : 1;
              wkRawLost += wgt;
              if (!c.freeHome) wkAdjLost += wgt;
              wkOffCount++;
            }
          }
        }

        return {
          ...t,
          cellByDate,
          incById,
          wkIncs,
          wkRawLost: Math.round(wkRawLost * 100) / 100,
          wkAdjLost: Math.round(wkAdjLost * 100) / 100,
          wkOffCount,
          wkActiveDays,
        };
      })
      .filter((t) => t.wkActiveDays > 0 || t.wkOffCount > 0);

    const affectedCount = allTrucks.filter((t) => t.wkOffCount > 0).length;
    const q = mf.q.trim().toLowerCase();
    let visibleTrucks = allTrucks.filter((t) => {
      if (mf.onlyAffected && t.wkOffCount === 0) return false;
      if (q && !`${t.unit} ${t.driver}`.toLowerCase().includes(q)) return false;
      return true;
    });
    if (mf.sortBy === 'lost') {
      visibleTrucks = [...visibleTrucks].sort(
        (a, b) =>
          b.wkRawLost - a.wkRawLost ||
          a.unit.localeCompare(b.unit, undefined, { numeric: true })
      );
    }

    const daysList = selWeek?.dailyBreakdown || [];

    container.innerHTML = `
      <!-- 1. Selectable Week Cards Strip -->
      <section class="od-weeks-strip" aria-label="Select week of month">
        ${d.weeks
          .map((w) => {
            const isSel = selWeek && w.index === selWeek.index;
            const rankBadge =
              w.status === 'in_progress'
                ? `<span class="pill" style="background:var(--accbg);color:var(--acc)">In progress</span>`
                : w.status === 'upcoming'
                ? `<span class="pill">Upcoming</span>`
                : w.rank !== null
                ? `<span class="pill">#${w.rank} / ${w.rankOutOf}</span>`
                : `<span class="pill">No cap</span>`;
            const deltaText =
              w.deltaUptimeVsPrior === null
                ? '—'
                : `${w.deltaUptimeVsPrior > 0 ? '+' : ''}${w.deltaUptimeVsPrior.toFixed(1)}%`;
            const deltaCol =
              w.deltaUptimeVsPrior === null
                ? 'var(--mut)'
                : w.deltaUptimeVsPrior > 0
                ? 'var(--ok)'
                : w.deltaUptimeVsPrior < 0
                ? 'var(--bad)'
                : 'var(--mut)';

            return `
            <div class="od-week-card ${isSel ? 'selected' : ''} ${w.status === 'in_progress' ? 'current' : ''}" role="button" tabindex="0" data-sel-wk="${w.index}">
              <div class="od-week-head">
                <div>
                  <strong style="font-size:14.5px">${esc(w.label)}</strong>
                  <div class="mut" style="font-size:12px">${esc(fmtDateShort(w.startDate))} – ${esc(fmtDateShort(w.endDate))}</div>
                </div>
                ${rankBadge}
              </div>

              <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap">
                <div style="display:flex;align-items:baseline;gap:8px">
                  <div class="od-week-score" style="color:${w.band ? BAND_COLOR[w.band] : 'var(--mut)'}">
                    ${esc(fmtNum(w.rawLostDays))}<span style="font-size:14px;font-weight:600;margin-left:2px">d</span>
                  </div>
                  <span class="mut" style="font-size:12px">lost</span>
                </div>
                <div style="display:flex;align-items:center;gap:6px">
                  <strong class="od-num" style="font-size:13px;color:${w.band ? BAND_COLOR[w.band] : 'var(--mut)'}">
                    ${w.availabilityPct !== null ? `${w.availabilityPct.toFixed(1)}%` : '—'}
                  </strong>
                  ${bandBadge(w.band)}
                </div>
              </div>

              <div class="mut od-num" style="font-size:12px;display:flex;justify-content:space-between;gap:6px">
                <span>${w.trucksAffected} truck${w.trucksAffected === 1 ? '' : 's'} off · ${esc(fmtDays(w.adjustedLostDays))} billable</span>
                <span style="color:${deltaCol};font-weight:600">${esc(deltaText)}</span>
              </div>

              <div class="od-week-foot" style="margin-top:auto;padding-top:4px;border-top:1px solid var(--line-soft)">
                <span class="mut" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px">
                  ${w.topCause ? `Top: ${esc(w.topCause.party)}` : 'Zero billable off'}
                </span>
                <button type="button" class="sm" data-copy-wk="${w.index}" style="padding:3px 8px;font-size:11.5px">Copy</button>
              </div>
            </div>`;
          })
          .join('')}
      </section>

      ${
        selWeek
          ? `
      <!-- 2. Week Matrix: Rows = Trucks, Columns = Week Days -->
      <section class="od-card" style="padding:18px 20px;display:flex;flex-direction:column;gap:14px">
        <div class="od-card-head" style="margin-bottom:0">
          <div>
            <h3 class="od-card-title">${esc(selWeek.label)} · ${esc(fmtDaysWord(selWeek.rawLostDays))} off</h3>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button type="button" class="sm" id="odWkOpenGraph">Prediction Graph</button>
            <button type="button" class="sm pri" id="odWkOpenReport">Weekly Report</button>
            <div class="od-seg" role="group" aria-label="Filter trucks in week matrix">
              <button type="button" class="${!mf.onlyAffected ? 'on' : ''}" data-wm-scope="all">All trucks (${allTrucks.length})</button>
              <button type="button" class="${mf.onlyAffected ? 'on' : ''}" data-wm-scope="affected">With off days (${affectedCount})</button>
            </div>
          </div>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div class="od-filters" style="flex:1">
            <input type="search" id="odWmSearch" placeholder="Filter truck # or driver..." value="${esc(mf.q)}" style="max-width:260px">
            <select id="odWmSort" aria-label="Sort trucks">
              <option value="unit" ${mf.sortBy === 'unit' ? 'selected' : ''}>Sort by Truck #</option>
              <option value="lost" ${mf.sortBy === 'lost' ? 'selected' : ''}>Most lost days first</option>
            </select>
          </div>
          <div class="od-hm-legend">
            ${Object.entries(PARTY_COLORS)
              .map(
                ([p, col]) =>
                  `<span><span class="od-party-dot" style="--p-color:${col};display:inline-block;margin-right:4px"></span>${esc(p)}</span>`
              )
              .join('')}
            <span><span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#94a3b8;box-shadow:inset 0 0 0 2px #eef2f7;vertical-align:middle;margin-right:4px"></span>Free home</span>
          </div>
        </div>

        ${
          visibleTrucks.length
            ? `<div class="od-wm-scroll">
                <table class="od-wm-table">
                  <thead>
                    <tr>
                      <th class="od-wm-sticky">Truck / Driver</th>
                      ${daysList
                        .map((day) => {
                          const isToday = day.date === d.today;
                          const sub = day.future
                            ? 'Upcoming'
                            : day.availabilityPct !== null
                            ? `${day.availabilityPct.toFixed(0)}% · ${day.offTrucks} off`
                            : 'No cap';
                          return `
                          <th class="${isToday ? 'is-today' : ''}">
                            <div class="od-wm-day-th-name">${esc(fmtWeekdayShort(day.date))} ${esc(fmtDateShort(day.date))}${isToday ? ` <span style="color:var(--acc)">●</span>` : ''}</div>
                            <div class="od-wm-day-th-sub" style="color:${day.future ? 'var(--mut)' : uptimeColor(day.availabilityPct)}">${esc(sub)}</div>
                          </th>`;
                        })
                        .join('')}
                      <th style="min-width:68px;padding:10px 10px" class="num">Lost</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${visibleTrucks
                      .map(
                        (t) => `
                      <tr class="od-wm-trk-row">
                        <td class="od-wm-sticky od-wm-trk-cell" tabindex="0" data-wm-open-trk="${esc(t.unit)}" title="Click to open Unit ${esc(t.unit)} timeline &amp; log">
                          <div class="od-trk-head-row">
                            <div style="display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap">
                              <strong>Unit ${esc(t.unit)}</strong>
                              ${t.ongoing ? `<span class="pill warn" style="font-size:10px;padding:1px 6px">OFF</span>` : ''}
                              ${t.leftDate ? `<span class="pill" style="font-size:10px;padding:1px 6px" title="Driver left ${esc(fmtDateShort(t.leftDate))} — removed from this date">Left ${esc(fmtDateShort(t.leftDate))}</span>` : ''}
                            </div>
                            <button type="button" class="od-trk-log-mini" data-wm-quick-log="${esc(t.unit)}" title="Log incident for Unit ${esc(t.unit)}">+ Log</button>
                          </div>
                          <div class="mut" style="font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:180px;margin-top:2px">${esc(t.driver || 'No driver')}</div>
                        </td>
                        ${daysList
                          .map((day) => {
                            const c = t.cellByDate.get(day.date);
                            if (!c) return `<td><div class="od-wm-cell inactive"></div></td>`;
                            if (c.party) {
                              const ps = incParties(c);
                              const bg = cellBgForParties(ps);
                              const lbl = cellLabelForParties(ps, false);
                              const inc = c.incidentId ? t.incById.get(c.incidentId) : null;
                              const noteSnap = inc?.note ? `${inc.note.slice(0, 80)}${inc.note.length > 80 ? '…' : ''}` : '';
                              const splitHint = ps.length > 1 ? ` (split ÷${ps.length})` : '';
                              const tip = `Unit ${esc(t.unit)}${t.driver ? ` (${esc(t.driver)})` : ''} · ${esc(fmtWeekdayDate(day.date))}<br><strong>${esc(ps.join(' + '))}</strong>${esc(splitHint)} — ${esc(c.reasonName)}${inc?.ongoing ? ' · <strong>Still off</strong>' : ''}${c.freeHome ? ' · Free home day' : ''}${noteSnap ? `<br><span class="mut">${esc(noteSnap)}</span>` : ''}<br><span class="mut">Click to view note &amp; days off</span>`;
                              return `<td><button type="button" class="od-wm-cell hit ${c.freeHome ? 'free-home' : ''}" style="background:${bg}"
                                data-wm-inc-unit="${esc(t.unit)}" data-wm-inc-id="${esc(c.incidentId || '')}" data-wm-tip="${esc(tip)}">${esc(lbl)}</button></td>`;
                            }
                            if (!c.active) {
                              const inactiveTip =
                                t.leftDate && day.date >= t.leftDate
                                  ? `Unit ${esc(t.unit)} · ${esc(fmtWeekdayDate(day.date))}<br><span class="mut">Removed from ${esc(fmtDateShort(t.leftDate))} (driver left)</span>`
                                  : `Unit ${esc(t.unit)} · ${esc(fmtWeekdayDate(day.date))}<br><span class="mut">Not in fleet on this date</span>`;
                              return `<td><div class="od-wm-cell inactive" data-wm-tip="${esc(inactiveTip)}"></div></td>`;
                            }
                            if (c.future) {
                              return `<td><div class="od-wm-cell future" title="Upcoming"></div></td>`;
                            }
                            const tip = `Unit ${esc(t.unit)}${t.driver ? ` (${esc(t.driver)})` : ''} · ${esc(fmtWeekdayDate(day.date))}<br><span class="mut">Running — click to log off-day starting here</span>`;
                            return `<td><button type="button" class="od-wm-cell active-ok" data-wm-log-unit="${esc(t.unit)}" data-wm-log-date="${esc(day.date)}" data-wm-tip="${esc(tip)}">+</button></td>`;
                          })
                          .join('')}
                        <td class="num" style="padding:6px 10px;white-space:nowrap;color:${t.wkRawLost > 0 ? 'var(--ink)' : 'var(--mut)'}">
                          <strong>${t.wkRawLost > 0 ? esc(fmtDays(t.wkRawLost)) : '0'}</strong>
                        </td>
                      </tr>`
                      )
                      .join('')}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td class="od-wm-sticky">
                        <strong>Daily Fleet Uptime</strong>
                        <div class="mut" style="font-size:11px;font-weight:400">${selWeek.availabilityPct !== null ? selWeek.availabilityPct.toFixed(1) + '% week uptime' : 'No capacity'}</div>
                      </td>
                      ${daysList
                        .map(
                          (day) =>
                            `<td style="color:${day.future ? 'var(--mut)' : uptimeColor(day.availabilityPct)}">
                              <div>${day.future || day.availabilityPct === null ? '—' : `${day.availabilityPct.toFixed(0)}%`}</div>
                              <div class="mut" style="font-size:10.5px;font-weight:400">${day.future ? 'Future' : `${day.offTrucks} off`}</div>
                            </td>`
                        )
                        .join('')}
                      <td class="num" style="padding:9px 10px;white-space:nowrap" title="${fmtDays(selWeek.rawLostDays)} total, ${fmtDays(selWeek.adjustedLostDays)} billable">
                        <strong>${esc(fmtDays(selWeek.rawLostDays))}</strong>
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>`
            : `<div class="od-empty" style="padding:32px 16px">
                <h3>${mf.onlyAffected ? `No trucks had off days in ${esc(selWeek.label)}` : 'No matching trucks'}</h3>
                <p>${mf.onlyAffected ? 'Switch to "All trucks" to see the full active fleet grid.' : 'Try clearing the truck search filter.'}</p>
              </div>`
        }
      </section>`
          : ''
      }
    `;

    // Wire week selector cards
    container.querySelectorAll('[data-sel-wk]').forEach((card) => {
      const pick = () => {
        state.selectedWeek = Number(card.dataset.selWk);
        renderWeeks(container, d, trucksData);
      };
      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-copy-wk]')) return;
        pick();
      });
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pick();
        }
      });
    });

    container.querySelectorAll('[data-copy-wk]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const w = d.weeks.find((x) => x.index === Number(btn.dataset.copyWk));
        if (w) copyText(w.copyReportText, btn);
      });
    });

    document.getElementById('odWkOpenGraph')?.addEventListener('click', () => {
      if (selWeek) openWeeklyGraphDrawer(d, selWeek);
    });

    document.getElementById('odWkOpenReport')?.addEventListener('click', () => {
      if (selWeek) openWeeklyReportDrawer(d, selWeek, trucksData);
    });

    container.querySelectorAll('[data-wm-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.weekMatrixFilter.onlyAffected = btn.dataset.wmScope === 'affected';
        renderWeeks(container, d, trucksData);
      });
    });

    document.getElementById('odWmSearch')?.addEventListener('input', (e) => {
      state.weekMatrixFilter.q = e.target.value;
      renderWeeks(container, d, trucksData);
      const inp = document.getElementById('odWmSearch');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });

    document.getElementById('odWmSort')?.addEventListener('change', (e) => {
      state.weekMatrixFilter.sortBy = e.target.value;
      renderWeeks(container, d, trucksData);
    });

    // Tooltips on matrix cells
    container.querySelectorAll('[data-wm-tip]').forEach((cell) => {
      cell.addEventListener('mousemove', (ev) => showTip(ev, cell.dataset.wmTip));
      cell.addEventListener('mouseleave', hideTip);
    });

    const truckMap = new Map(allTrucks.map((t) => [t.unit, t]));

    // Click truck cell -> open truck timeline drawer (just like Trucks tab)
    container.querySelectorAll('[data-wm-open-trk]').forEach((cell) => {
      const openIt = () => {
        hideTip();
        const t = truckMap.get(cell.dataset.wmOpenTrk);
        if (t) openTruckTimelineDrawer(t, d.month);
      };
      cell.addEventListener('click', (e) => {
        if (e.target.closest('[data-wm-quick-log]')) return;
        openIt();
      });
      cell.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openIt();
        }
      });
    });

    // Click "+ Log" button next to truck number -> open Log Incident drawer directly for that truck
    container.querySelectorAll('[data-wm-quick-log]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideTip();
        const t = truckMap.get(btn.dataset.wmQuickLog);
        const defaultStart =
          selWeek && selWeek.startDate <= d.today && d.today <= selWeek.endDate
            ? d.today
            : selWeek?.startDate || d.today;
        openLogDrawer(null, { unit: btn.dataset.wmQuickLog, driver: t?.driver || '', startDate: defaultStart });
      });
    });

    // Click colored cell -> read-only Note & Days Off detail view (editing only via Unit or Incidents log)
    container.querySelectorAll('[data-wm-inc-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        hideTip();
        const t = truckMap.get(btn.dataset.wmIncUnit);
        const inc = t?.incById.get(btn.dataset.wmIncId);
        if (inc && t) openTagDetailDrawer(inc, t, { week: selWeek, today: d.today });
      });
    });

    // Click empty active cell -> quick log starting on that date (auto-counts until finished)
    container.querySelectorAll('[data-wm-log-unit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        hideTip();
        const t = truckMap.get(btn.dataset.wmLogUnit);
        const dt = btn.dataset.wmLogDate;
        openLogDrawer(null, { unit: btn.dataset.wmLogUnit, driver: t?.driver || '', startDate: dt });
      });
    });
  }

  async function confirmAndDeleteIncident(inc, { closeAfter = false } = {}) {
    if (!inc) return false;
    const span = inc.ongoing
      ? `${fmtDateShort(inc.startDate)} – Still off`
      : inc.endDate && inc.endDate !== inc.startDate
      ? `${fmtDateShort(inc.startDate)} – ${fmtDateShort(inc.endDate)}`
      : fmtDateShort(inc.startDate);
    const tagLabel = incParties(inc).join(' + ');
    const ok = await ask({
      title: `Delete ${tagLabel} tag for Unit ${inc.unit}?`,
      body: `${span}${inc.reasonName ? ' · ' + inc.reasonName : ''}. This removes the tag from weeks, trucks, and stats.`,
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return false;
    try {
      await api(`/offdays/incidents/${encodeURIComponent(inc.id)}/void`, 'POST', {
        reason: 'Deleted by user',
        expectedVersion: inc.version,
      });
      toast(`Deleted ${tagLabel} tag for Unit ${inc.unit}`);
      if (closeAfter) {
        state.logForm = null;
        closeDrawer();
      }
      await loadBootstrap(true);
      host().refreshBadges();
      await renderCurrentTabContent();
      return true;
    } catch (err) {
      toast(err.message, 'bad');
      return false;
    }
  }

  // ───────────────────────── TAB 3: INCIDENTS ─────────────────────────
  async function renderIncidents(container) {
    const f = state.incFilter;
    const qs = new URLSearchParams();
    if (f.month && f.month !== 'ALL') qs.set('month', f.month);
    if (f.party) qs.set('party', f.party);
    if (f.reasonId) qs.set('reasonId', f.reasonId);
    if (f.ongoing) qs.set('ongoing', '1');
    if (f.includeVoided) qs.set('includeVoided', '1');
    if (f.q) qs.set('q', f.q);

    const data = await api(`/offdays/incidents?${qs.toString()}`);
    state.incidentsData = data;
    const bs = state.bootstrap;

    const items = [...data.items];
    const [sortField, sortDir] = f.sortBy.split('_');
    const dir = sortDir === 'asc' ? 1 : -1;
    items.sort((a, b) => {
      if (sortField === 'unit') return a.unit.localeCompare(b.unit, undefined, { numeric: true }) * dir;
      if (sortField === 'days') return (a.totalDays - b.totalDays) * dir;
      if (sortField === 'party') return a.party.localeCompare(b.party) * dir;
      return a.startDate.localeCompare(b.startDate) * dir;
    });

    const filteredReasons = f.party ? bs.reasons.filter((r) => r.party === f.party) : bs.reasons;
    const exportUrl = `/api/offdays/export.xlsx?${qs.toString()}`;

    const hasActiveFilter = Boolean(f.q || f.party || f.reasonId || f.ongoing || f.includeVoided || f.month === 'ALL');

    container.innerHTML = `
      <div class="od-card" style="padding:16px 20px">
        <div class="od-filters">
          <input type="search" id="odIncSearch" placeholder="Search truck, driver, load #, note..." value="${esc(f.q)}">
          <select id="odIncMonth" aria-label="Filter by month">
            <option value="ALL" ${f.month === 'ALL' ? 'selected' : ''}>All months</option>
            ${[...new Set([state.month, ...(bs.availableMonths || [])])]
              .sort()
              .reverse()
              .map((m) => `<option value="${esc(m)}" ${f.month === m ? 'selected' : ''}>${esc(monthLabel(m))}</option>`)
              .join('')}
          </select>
          <select id="odIncParty" aria-label="Filter by party">
            <option value="">All parties</option>
            ${bs.parties.map((p) => `<option value="${esc(p)}" ${f.party === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}
          </select>
          <select id="odIncReason" aria-label="Filter by reason">
            <option value="">All reasons</option>
            ${filteredReasons
              .map((r) => `<option value="${esc(r.id)}" ${f.reasonId === r.id ? 'selected' : ''}>${esc(r.name)}${r.active ? '' : ' (hidden)'}</option>`)
              .join('')}
          </select>
          <select id="odIncSort" aria-label="Sort incidents">
            <option value="startDate_desc" ${f.sortBy === 'startDate_desc' ? 'selected' : ''}>Newest first</option>
            <option value="startDate_asc" ${f.sortBy === 'startDate_asc' ? 'selected' : ''}>Oldest first</option>
            <option value="days_desc" ${f.sortBy === 'days_desc' ? 'selected' : ''}>Longest first</option>
            <option value="unit_asc" ${f.sortBy === 'unit_asc' ? 'selected' : ''}>Truck #</option>
            <option value="party_asc" ${f.sortBy === 'party_asc' ? 'selected' : ''}>Party</option>
          </select>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
            <label class="od-switch"><input type="checkbox" id="odIncOngoing" ${f.ongoing ? 'checked' : ''}> Still off only</label>
            <label class="od-switch"><input type="checkbox" id="odIncVoided" ${f.includeVoided ? 'checked' : ''}> Show voided</label>
            ${hasActiveFilter ? `<button type="button" class="sm" id="odIncClear">Reset filters</button>` : ''}
            <span class="mut od-num" style="font-size:12.5px">${items.length} incident${items.length === 1 ? '' : 's'}</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="sm" id="odBtnImport">Import Excel</button>
            <a class="btn sm pri" href="/api/offdays/report.xlsx" download title="All months in Google Sheets report style with Dashboard, chart, formulas &amp; notes">Download Full Report (.xlsx)</a>
            <a class="btn sm" href="${exportUrl}" download title="Raw filtered incidents list">Export Filtered (.xlsx)</a>
          </div>
        </div>
      </div>

      <div class="od-card flush">
        <div class="od-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Truck / Driver</th>
                <th>Dates</th>
                <th class="num">Duration</th>
                <th>Party &amp; Reason</th>
                <th>Note / Load #</th>
                <th style="text-align:right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${
                items.length
                  ? items
                      .map((inc) => {
                        const dateStr = inc.ongoing
                          ? `${fmtDateShort(inc.startDate)} – <strong style="color:var(--warn)">Still off</strong>`
                          : inc.startDate === inc.endDate
                          ? fmtDateShort(inc.startDate)
                          : `${fmtDateShort(inc.startDate)} – ${fmtDateShort(inc.endDate)}`;
                        const durStr = fmtDays(inc.totalDays);
                        return `
                        <tr class="${inc.voided ? 'od-voided-row' : ''}">
                          <td>
                            <strong>Unit ${esc(inc.unit)}</strong>
                            <div class="mut" style="font-size:12.5px">${esc(inc.driver || 'No driver')}</div>
                          </td>
                          <td class="od-num" style="white-space:nowrap">${dateStr}</td>
                          <td class="num"><strong>${esc(durStr)}</strong></td>
                          <td>
                            ${partyPills(incParties(inc), { showSplit: true })}
                            <div class="mut" style="font-size:12.5px;margin-top:4px">${esc(inc.reasonName)}${inc.reasonActive ? '' : ' <span style="opacity:.7">(hidden)</span>'}</div>
                          </td>
                          <td class="od-note-cell">
                            ${inc.loadNo ? `<div><code>Load ${esc(inc.loadNo)}</code></div>` : ''}
                            <div>${esc(inc.note || '—')}</div>
                            ${inc.voided ? `<div style="color:var(--bad);margin-top:4px">Voided: ${esc(inc.voidReason)}</div>` : ''}
                          </td>
                          <td class="act">
                            ${!inc.voided ? `<button type="button" class="sm" data-inc-edit="${esc(inc.id)}">Edit</button>` : ''}
                            ${!inc.voided ? `<button type="button" class="sm danger" data-inc-void="${esc(inc.id)}">Delete</button>` : ''}
                            <button type="button" class="sm" data-inc-hist="${esc(inc.id)}">History${inc.version > 1 ? ` (v${inc.version})` : ''}</button>
                          </td>
                        </tr>`;
                      })
                      .join('')
                  : `<tr><td colspan="6"><div class="od-empty"><h3>No matching incidents</h3><p>Try clearing a filter, switching months, or log a new off-day incident.</p></div></td></tr>`
              }
            </tbody>
          </table>
        </div>
      </div>`;

    let searchTimer = null;
    document.getElementById('odIncSearch')?.addEventListener('input', (e) => {
      state.incFilter.q = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => renderIncidents(container), 220);
    });
    document.getElementById('odIncMonth')?.addEventListener('change', (e) => {
      state.incFilter.month = e.target.value;
      if (e.target.value !== 'ALL') state.month = e.target.value;
      renderIncidents(container);
    });
    document.getElementById('odIncParty')?.addEventListener('change', (e) => {
      state.incFilter.party = e.target.value;
      state.incFilter.reasonId = '';
      renderIncidents(container);
    });
    document.getElementById('odIncReason')?.addEventListener('change', (e) => {
      state.incFilter.reasonId = e.target.value;
      renderIncidents(container);
    });
    document.getElementById('odIncSort')?.addEventListener('change', (e) => {
      state.incFilter.sortBy = e.target.value;
      renderIncidents(container);
    });
    document.getElementById('odIncOngoing')?.addEventListener('change', (e) => {
      state.incFilter.ongoing = e.target.checked;
      renderIncidents(container);
    });
    document.getElementById('odIncVoided')?.addEventListener('change', (e) => {
      state.incFilter.includeVoided = e.target.checked;
      renderIncidents(container);
    });
    document.getElementById('odIncClear')?.addEventListener('click', () => {
      state.incFilter = {
        q: '',
        month: state.month,
        party: '',
        reasonId: '',
        ongoing: false,
        includeVoided: false,
        sortBy: 'startDate_desc',
      };
      renderIncidents(container);
    });
    document.getElementById('odBtnImport')?.addEventListener('click', () => openImportDrawer());

    const byId = new Map(items.map((x) => [x.id, x]));
    container.querySelectorAll('[data-inc-edit]').forEach((b) => {
      b.addEventListener('click', () => openLogDrawer(byId.get(b.dataset.incEdit)));
    });
    container.querySelectorAll('[data-inc-void]').forEach((b) => {
      b.addEventListener('click', () => {
        const inc = byId.get(b.dataset.incVoid);
        if (inc) confirmAndDeleteIncident(inc);
      });
    });
    container.querySelectorAll('[data-inc-hist]').forEach((b) => {
      b.addEventListener('click', () => openHistoryDrawer(b.dataset.incHist));
    });
  }

  // ───────────────────────── TAB 4: TRUCKS HEATMAP ─────────────────────────
  function renderTrucks(container, data) {
    const f = state.trucksFilter;
    const q = f.q.trim().toLowerCase();
    // Only show trucks that were active or had a record inside this calendar month (excludes cross-month week overlap bleed)
    let list = (data.trucks || []).filter(
      (t) =>
        (t.cells || []).some((c) => c.active || Boolean(c.party)) &&
        (!q || `${t.unit} ${t.driver}`.toLowerCase().includes(q))
    );
    if (f.sortBy === 'lost') {
      list = [...list].sort((a, b) => b.totalLost - a.totalLost || a.unit.localeCompare(b.unit, undefined, { numeric: true }));
    }

    const days = Array.from({ length: data.totalDays }, (_, i) => i + 1);

    container.innerHTML = `
      <div class="od-card" style="padding:16px 20px;display:flex;flex-direction:column;gap:12px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div class="od-filters" style="flex:1">
            <input type="search" id="odTrkSearch" placeholder="Filter by truck # or driver..." value="${esc(f.q)}">
            <select id="odTrkSort" aria-label="Sort trucks">
              <option value="unit" ${f.sortBy === 'unit' ? 'selected' : ''}>Sort by Truck #</option>
              <option value="lost" ${f.sortBy === 'lost' ? 'selected' : ''}>Most lost days first</option>
            </select>
          </div>
          <span class="mut od-num" style="font-size:12.5px">${list.length} trucks</span>
        </div>
        <div class="od-hm-legend">
          ${Object.entries(PARTY_COLORS)
            .map(
              ([p, col]) =>
                `<span><span class="od-party-dot" style="--p-color:${col};display:inline-block;margin-right:4px"></span>${esc(p)}</span>`
            )
            .join('')}
          <span><span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#94a3b8;box-shadow:inset 0 0 0 2px #eef2f7;vertical-align:middle;margin-right:4px"></span>Free home day</span>
          <span><span style="display:inline-block;width:10px;height:10px;border-radius:3px;border:1px dashed var(--line);vertical-align:middle;margin-right:4px"></span>Future</span>
        </div>
      </div>

      ${
        list.length
          ? `<div class="od-hm-scroll">
              <table class="od-hm-table">
                <thead>
                  <tr>
                    <th class="od-hm-sticky">Truck / Driver</th>
                    ${days.map((day) => `<th class="od-num">${day}</th>`).join('')}
                    <th style="padding:8px 12px" class="num">Lost</th>
                  </tr>
                </thead>
                <tbody>
                  ${list
                    .map(
                      (t) => `
                    <tr class="od-hm-row" tabindex="0" data-hm-unit="${esc(t.unit)}">
                      <td class="od-hm-sticky">
                        <div class="od-trk-head-row">
                          <div style="display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap">
                            <strong>Unit ${esc(t.unit)}</strong>
                            ${t.ongoing ? `<span class="pill warn" style="font-size:10px;padding:1px 6px">OFF</span>` : ''}
                            ${t.leftDate ? `<span class="pill" style="font-size:10px;padding:1px 6px" title="Removed from ${esc(fmtDateShort(t.leftDate))}">Left ${esc(fmtDateShort(t.leftDate))}</span>` : ''}
                          </div>
                          <button type="button" class="od-trk-log-mini" data-hm-quick-log="${esc(t.unit)}" title="Log incident for Unit ${esc(t.unit)}">+ Log</button>
                        </div>
                        <div class="mut" style="font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:165px">${esc(t.driver || 'No driver')}</div>
                      </td>
                      ${t.cells
                        .map((c) => {
                          if (c.party) {
                            const ps = incParties(c);
                            const bg = cellBgForParties(ps);
                            const lbl = cellLabelForParties(ps, true);
                            const splitTxt = ps.length > 1 ? ` · split ÷${ps.length}` : '';
                            return `<td><button type="button" class="od-hm-cell hit ${c.freeHome ? 'free-home' : ''}" style="background:${bg};border:0;padding:0;cursor:pointer"
                              data-hm-tag-unit="${esc(t.unit)}" data-hm-tag-inc="${esc(c.incidentId || '')}"
                              data-cell-tip="${esc(`Unit ${t.unit} · ${fmtDateShort(c.date)} · ${ps.join(' + ')} (${c.reasonName})${splitTxt}${c.freeHome ? ' · Free home day' : ''} — Click to read note`)}">${esc(lbl)}</button></td>`;
                          }
                          if (!c.active) {
                            const tip =
                              t.leftDate && c.date >= t.leftDate
                                ? `Unit ${t.unit} · ${fmtDateShort(c.date)} · Removed (driver left ${fmtDateShort(t.leftDate)})`
                                : `Unit ${t.unit} · ${fmtDateShort(c.date)} · Not in fleet`;
                            return `<td><div class="od-hm-cell inactive" data-cell-tip="${esc(tip)}"></div></td>`;
                          }
                          const cls = c.future ? 'future' : 'active-ok';
                          return `<td><div class="od-hm-cell ${cls}"></div></td>`;
                        })
                        .join('')}
                      <td class="num" style="padding:6px 12px;white-space:nowrap">
                        <strong>${t.totalLost > 0 ? esc(fmtDays(t.totalLost)) : '0'}</strong>
                      </td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
          : `<div class="od-card od-empty"><h3>No trucks in ${esc(monthLabel(data.month))}</h3><p>Sync trucks in Settings or import your Excel report to populate fleet capacity.</p></div>`
      }`;

    document.getElementById('odTrkSearch')?.addEventListener('input', (e) => {
      state.trucksFilter.q = e.target.value;
      renderTrucks(container, data);
    });
    document.getElementById('odTrkSort')?.addEventListener('change', (e) => {
      state.trucksFilter.sortBy = e.target.value;
      renderTrucks(container, data);
    });

    container.querySelectorAll('[data-cell-tip]').forEach((cell) => {
      cell.addEventListener('mousemove', (ev) => showTip(ev, esc(cell.dataset.cellTip)));
      cell.addEventListener('mouseleave', hideTip);
    });

    const truckMap = new Map(data.trucks.map((t) => [t.unit, t]));
    container.querySelectorAll('[data-hm-tag-inc]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideTip();
        const t = truckMap.get(btn.dataset.hmTagUnit);
        const inc = (t?.incidents || []).find((x) => x.id === btn.dataset.hmTagInc);
        if (inc && t) openTagDetailDrawer(inc, t, { today: data.today });
      });
    });

    container.querySelectorAll('[data-hm-quick-log]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideTip();
        const t = truckMap.get(btn.dataset.hmQuickLog);
        openLogDrawer(null, { unit: btn.dataset.hmQuickLog, driver: t?.driver || '' });
      });
    });

    container.querySelectorAll('[data-hm-unit]').forEach((row) => {
      const openIt = () => {
        hideTip();
        const t = truckMap.get(row.dataset.hmUnit);
        if (t) openTruckTimelineDrawer(t, data.month);
      };
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-hm-quick-log]') || e.target.closest('[data-hm-tag-inc]')) return;
        openIt();
      });
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openIt();
        }
      });
    });
  }

  // Read-only Off-Day Tag Detail Drawer (shown when clicking Home / Shop / No Driver tags in Weeks or Trucks)
  function openTagDetailDrawer(inc, truck, opts = {}) {
    openDrawer('tag_detail', 480);
    const dr = document.getElementById('odDrawer');
    const col = PARTY_COLORS[inc.party] || '#94a3b8';
    const today = opts.today || state.bootstrap?.today || '';
    const effEnd = inc.effectiveEndDate || (inc.ongoing ? (today >= inc.startDate ? today : inc.startDate) : inc.endDate || inc.startDate);
    const totalDays = inc.totalDays !== undefined ? inc.totalDays : daysBetweenInc(inc.startDate, effEnd);

    let weekDaysHtml = '';
    if (opts.week) {
      const clipStart = inc.startDate < opts.week.startDate ? opts.week.startDate : inc.startDate;
      const clipEnd = effEnd > opts.week.endDate ? opts.week.endDate : effEnd;
      const cappedEnd = today && clipEnd > today ? today : clipEnd;
      const daysInWk = cappedEnd >= clipStart ? daysBetweenInc(clipStart, cappedEnd) : 0;
      if (daysInWk !== totalDays) {
        weekDaysHtml = `<div class="mut" style="font-size:13px;margin-top:4px">${esc(fmtDaysWord(daysInWk))} in ${esc(opts.week.label)}</div>`;
      }
    }

    const dateSpan = inc.ongoing
      ? `${fmtDateShort(inc.startDate)} – Still off`
      : inc.startDate === effEnd
      ? fmtDateShort(inc.startDate)
      : `${fmtDateShort(inc.startDate)} – ${fmtDateShort(effEnd)}`;

    dr.innerHTML = `
      <div class="od-drawer-head">
        <div>
          <h2>Unit ${esc(truck.unit)} ${truck.driver ? `· ${esc(truck.driver)}` : ''}</h2>
        </div>
        <button type="button" class="sm" id="odDrClose" aria-label="Close">✕</button>
      </div>
      <div class="od-drawer-body">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          ${partyPills(incParties(inc), { showSplit: true })}
          <span style="font-weight:700;font-size:16px;color:var(--ink)">${esc(inc.reasonName || '')}</span>
          ${inc.ongoing ? `<span class="pill warn" style="font-size:12px">Still off</span>` : ''}
        </div>

        <div class="od-tag-summary">
          <div class="od-tag-stat">
            <div class="od-tag-stat-k">Days Not Worked</div>
            <div class="od-tag-stat-v">${esc(fmtDaysWord(totalDays))}</div>
            ${weekDaysHtml}
          </div>
          <div class="od-tag-stat">
            <div class="od-tag-stat-k">Dates</div>
            <div class="od-tag-stat-v" style="font-size:19px;margin-top:10px">${esc(dateSpan)}</div>
            ${inc.loadNo ? `<div class="mut" style="font-size:13px;margin-top:6px">Load <code>${esc(inc.loadNo)}</code></div>` : ''}
          </div>
        </div>

        <div>
          <div class="mut" style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px">Explanation / Note</div>
          <div class="od-tag-note-box" style="--p-color:${col}">${esc(inc.note || 'No note added.')}</div>
        </div>
      </div>
      <div class="od-drawer-foot">
        <span></span>
        <button type="button" class="pri" id="odDrClose2">Close</button>
      </div>`;

    document.getElementById('odDrClose')?.addEventListener('click', closeDrawer);
    document.getElementById('odDrClose2')?.addEventListener('click', closeDrawer);
  }

  function openTruckTimelineDrawer(truck, ym, panelMode = null, termAction = 'remove_from_date') {
    openDrawer('timeline', 540);
    const dr = document.getElementById('odDrawer');
    const today = state.bootstrap?.today || '';
    const hrReasons = (state.bootstrap?.reasons || []).filter((r) => r.party === 'HR/No driver' && r.active);
    const defaultHrReason = hrReasons.find((r) => r.id === 'hr_left')?.id || hrReasons[0]?.id || '';
    const defaultLeaveDate = truck.leftDate || today;
    const prevDayLabel = fmtDateShort(shiftDateYmd(defaultLeaveDate, -1));

    const terminatePanelHtml =
      panelMode === 'terminate'
        ? `
        <div class="od-action-panel" style="border-color:${termAction === 'hr_standing' ? 'var(--pur)' : 'var(--acc)'}">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
            <strong>Terminate Driver — Unit ${esc(truck.unit)}</strong>
            <button type="button" class="sm" id="odTlPanelCancel">Cancel</button>
          </div>
          <label>After driver leaves
            <select id="odTermAction">
              <option value="remove_from_date" ${termAction !== 'hr_standing' ? 'selected' : ''}>Remove truck from date left (visible on previous days, all records kept)</option>
              <option value="hr_standing" ${termAction === 'hr_standing' ? 'selected' : ''}>Keep truck standing with HR / No driver tag</option>
            </select>
          </label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <label>Date driver left
              <input type="date" id="odTermDate" value="${esc(defaultLeaveDate)}">
            </label>
            ${
              termAction === 'hr_standing'
                ? `<label>HR Reason
                    <select id="odTermReason">
                      ${hrReasons
                        .map((r) => `<option value="${esc(r.id)}" ${r.id === defaultHrReason ? 'selected' : ''}>${esc(r.name)}</option>`)
                        .join('')}
                    </select>
                  </label>`
                : `<label>Reason (optional)
                    <input type="text" id="odTermReasonText" placeholder="e.g. Driver left / OO departed">
                  </label>`
            }
          </div>
          ${
            termAction === 'hr_standing'
              ? `<label>Note
                  <input type="text" id="odTermNote" value="${esc(truck.driver ? `Driver ${truck.driver} left — truck standing open` : 'Truck standing open (no driver)')}">
                </label>
                <label class="od-switch">
                  <input type="checkbox" id="odTermClearDrv" checked>
                  <span>Set driver to "No Driver (HR)" in Units</span>
                </label>`
              : `<div class="od-preview-bar" id="odTermPreview">
                  Unit ${esc(truck.unit)} stays visible through ${esc(prevDayLabel)} with all records kept, and is removed starting ${esc(fmtDateShort(defaultLeaveDate))}.
                </div>`
          }
          <div style="display:flex;justify-content:flex-end;gap:8px">
            ${
              termAction === 'hr_standing'
                ? `<button type="button" class="pri" id="odTermSubmit" style="background:var(--pur);border-color:var(--pur);color:#ffffff">Mark Standing w/ HR Tag</button>`
                : `<button type="button" class="pri" id="odTermSubmit">Terminate &amp; Remove from Date</button>`
            }
          </div>
        </div>`
        : '';

    const removePanelHtml =
      panelMode === 'remove'
        ? `
        <div class="od-action-panel" style="border-color:var(--bad)">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
            <strong>Delete Truck Permanently — Unit ${esc(truck.unit)}</strong>
            <button type="button" class="sm" id="odTlPanelCancel">Cancel</button>
          </div>
          <label>Reason (optional)
            <input type="text" id="odRemReason" placeholder="e.g. Added by mistake">
          </label>
          <label class="od-switch">
            <input type="checkbox" id="odRemVoidIncs" checked>
            <span>Also void all off-day logs for Unit ${esc(truck.unit)}</span>
          </label>
          <div class="mut" style="font-size:12px">Use <strong>Terminate Driver</strong> instead if you want to keep previous weeks/months &amp; records.</div>
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button type="button" class="danger" id="odRemSubmit">Delete Permanently</button>
          </div>
        </div>`
        : '';

    dr.innerHTML = `
      <div class="od-drawer-head">
        <div>
          <h2>Unit ${esc(truck.unit)} ${truck.driver ? `· ${esc(truck.driver)}` : ''}</h2>
          <div class="mut" style="font-size:12.5px">
            ${esc(monthLabel(ym))} · ${esc(fmtDays(truck.totalLost))} total (${esc(fmtDays(truck.adjustedLost))} billable) · ${truck.activeDays} active days
            ${truck.leftDate ? ` · <strong>Left ${esc(fmtDateShort(truck.leftDate))}</strong>` : ''}
          </div>
        </div>
        <button type="button" class="sm" id="odDrClose" aria-label="Close">✕</button>
      </div>
      <div class="od-drawer-body">
        <div class="od-trk-actions-bar">
          <span class="mut" style="font-size:12px;font-weight:600">Driver / Truck Status</span>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${truck.leftDate ? `<button type="button" class="sm" id="odTlBtnReactivate" style="border-color:var(--ok);color:var(--ok)">Reactivate</button>` : ''}
            <button type="button" class="sm" id="odTlBtnTerm" style="border-color:var(--pur);color:var(--pur)">Terminate Driver</button>
            <button type="button" class="sm danger" id="odTlBtnRemove">Delete Truck</button>
          </div>
        </div>
        ${terminatePanelHtml}
        ${removePanelHtml}
        ${
          truck.incidents.length
            ? `<div class="od-timeline">
                ${truck.incidents
                  .map((inc) => {
                    const col = PARTY_COLORS[inc.party] || '#94a3b8';
                    const span = inc.ongoing
                      ? `${fmtDateShort(inc.startDate)} – Still off (${fmtDays(inc.totalDays)})`
                      : inc.startDate === inc.endDate
                      ? `${fmtDateShort(inc.startDate)} (1d)`
                      : `${fmtDateShort(inc.startDate)} – ${fmtDateShort(inc.endDate)} (${fmtDays(inc.totalDays)})`;
                    return `
                    <div class="od-tl-item" style="--p-color:${col}">
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                        ${partyPills(incParties(inc), { showSplit: true })}
                        <span class="mut od-num" style="font-size:12.5px">${esc(span)}</span>
                      </div>
                      <div style="font-weight:600;font-size:13.5px">${esc(inc.reasonName)} ${inc.loadNo ? `· <code>Load ${esc(inc.loadNo)}</code>` : ''}</div>
                      <div style="font-size:13px;color:var(--mut);white-space:pre-wrap">${esc(inc.note || 'No note added.')}</div>
                      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
                        <button type="button" class="sm" data-tl-edit="${esc(inc.id)}">Edit</button>
                        <button type="button" class="sm danger" data-tl-del="${esc(inc.id)}">Delete</button>
                        <button type="button" class="sm" data-tl-hist="${esc(inc.id)}">History</button>
                      </div>
                    </div>`;
                  })
                  .join('')}
              </div>`
            : `<div class="od-empty"><h3>Zero off days in ${esc(monthLabel(ym))}</h3><p>Unit ${esc(truck.unit)} ran clean all month.</p></div>`
        }
      </div>
      <div class="od-drawer-foot">
        <button type="button" id="odDrClose2">Close</button>
        <button type="button" class="pri" id="odTlLogUnit">+ Log incident for Unit ${esc(truck.unit)}</button>
      </div>`;

    document.getElementById('odDrClose')?.addEventListener('click', closeDrawer);
    document.getElementById('odDrClose2')?.addEventListener('click', closeDrawer);
    document.getElementById('odTlLogUnit')?.addEventListener('click', () => {
      openLogDrawer(null, { unit: truck.unit, driver: truck.driver });
    });
    document.getElementById('odTlBtnTerm')?.addEventListener('click', () => {
      openTruckTimelineDrawer(truck, ym, panelMode === 'terminate' ? null : 'terminate', termAction);
    });
    document.getElementById('odTlBtnRemove')?.addEventListener('click', () => {
      openTruckTimelineDrawer(truck, ym, panelMode === 'remove' ? null : 'remove', termAction);
    });
    document.getElementById('odTlPanelCancel')?.addEventListener('click', () => {
      openTruckTimelineDrawer(truck, ym, null, termAction);
    });

    document.getElementById('odTlBtnReactivate')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        await api(`/offdays/fleet/${encodeURIComponent(truck.unit)}/reactivate`, 'POST', { activeFrom: today });
        toast(`Unit ${truck.unit} reactivated in Off Days`);
        closeDrawer();
        await loadBootstrap(true);
        host().refreshBadges();
        await renderCurrentTabContent();
      } catch (err) {
        toast(err.message, 'bad');
        btn.disabled = false;
      }
    });

    document.getElementById('odTermAction')?.addEventListener('change', (e) => {
      openTruckTimelineDrawer(truck, ym, 'terminate', e.target.value);
    });

    document.getElementById('odTermDate')?.addEventListener('change', (e) => {
      const pv = document.getElementById('odTermPreview');
      const dt = e.target.value;
      if (pv && dt) {
        pv.textContent = `Unit ${truck.unit} stays visible through ${fmtDateShort(shiftDateYmd(dt, -1))} with all records kept, and is removed starting ${fmtDateShort(dt)}.`;
      }
    });

    document.getElementById('odTermSubmit')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const chosenAction = document.getElementById('odTermAction')?.value || termAction;
      const leaveDate = document.getElementById('odTermDate')?.value || today;
      btn.disabled = true;
      try {
        if (chosenAction === 'hr_standing') {
          await api(`/offdays/fleet/${encodeURIComponent(truck.unit)}/terminate-driver`, 'POST', {
            startDate: leaveDate,
            reasonId: document.getElementById('odTermReason')?.value || defaultHrReason,
            note: document.getElementById('odTermNote')?.value || '',
            driverName: truck.driver || '',
            clearDriver: Boolean(document.getElementById('odTermClearDrv')?.checked),
          });
          toast(`Unit ${truck.unit} marked standing with HR / No driver tag`);
        } else {
          await api(`/offdays/fleet/${encodeURIComponent(truck.unit)}/remove`, 'POST', {
            mode: 'deactivate',
            leaveDate,
            reason: document.getElementById('odTermReasonText')?.value || '',
          });
          toast(`Unit ${truck.unit} removed from ${fmtDateShort(leaveDate)} (previous days & all records kept)`);
        }
        closeDrawer();
        await loadBootstrap(true);
        host().refreshBadges();
        await renderCurrentTabContent();
      } catch (err) {
        toast(err.message, 'bad');
        btn.disabled = false;
      }
    });

    document.getElementById('odRemSubmit')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        await api(`/offdays/fleet/${encodeURIComponent(truck.unit)}/remove`, 'POST', {
          mode: 'delete',
          reason: document.getElementById('odRemReason')?.value || '',
          voidIncidents: Boolean(document.getElementById('odRemVoidIncs')?.checked),
        });
        toast(`Unit ${truck.unit} deleted from Off Days`);
        closeDrawer();
        await loadBootstrap(true);
        host().refreshBadges();
        await renderCurrentTabContent();
      } catch (err) {
        toast(err.message, 'bad');
        btn.disabled = false;
      }
    });

    const incMap = new Map(truck.incidents.map((x) => [x.id, x]));
    dr.querySelectorAll('[data-tl-edit]').forEach((b) => {
      b.addEventListener('click', () => openLogDrawer(incMap.get(b.dataset.tlEdit)));
    });
    dr.querySelectorAll('[data-tl-del]').forEach((b) => {
      b.addEventListener('click', async () => {
        const inc = incMap.get(b.dataset.tlDel);
        if (inc) await confirmAndDeleteIncident(inc, { closeAfter: true });
      });
    });
    dr.querySelectorAll('[data-tl-hist]').forEach((b) => {
      b.addEventListener('click', () => openHistoryDrawer(b.dataset.tlHist));
    });
  }

  // ───────────────────────── TAB 5: SETTINGS ─────────────────────────
  function renderSettings(container) {
    const bs = state.bootstrap;
    const fleetDraft = bs.fleet.map((f) => ({ ...f }));

    container.innerHTML = `
      <div class="od-settings-grid">
        <!-- Policy & Excel Import -->
        <section class="od-grid-2">
          <div class="od-card">
            <h3 class="od-card-title">Monthly Free Home Time</h3>
            <div style="display:flex;gap:12px;align-items:end;margin-top:14px;flex-wrap:wrap">
              <label style="max-width:180px">Free days / driver / month
                <input type="number" id="odSetFreeHome" min="0" max="31" step="0.5" value="${esc(bs.settings.freeHomeDaysPerMonth)}">
              </label>
              <button type="button" class="pri" id="odSaveSettings">Save policy</button>
            </div>
          </div>

          <div class="od-card">
            <h3 class="od-card-title">Excel Report (Import &amp; Download)</h3>
            <p class="od-card-sub">Download all months in the exact Google Sheets report layout (Dashboard, chart, formulas, conditional colors &amp; notes), or import an existing workbook.</p>
            <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap">
              <a class="btn pri" href="/api/offdays/report.xlsx" download>↓ Download Full Report (.xlsx)</a>
              <button type="button" id="odSetImport">Open Excel Importer</button>
            </div>
          </div>
        </section>

        <!-- Reasons Manager -->
        <section class="od-card">
          <div class="od-card-head">
            <h3 class="od-card-title">Parties &amp; Reasons</h3>
          </div>
          <div class="od-grid-2">
            ${bs.parties
              .map((party) => {
                const list = bs.reasons.filter((r) => r.party === party);
                return `
                <div class="od-reason-group">
                  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
                    ${partyPill(party)}
                    <span class="mut" style="font-size:12px">${list.filter((x) => x.active).length} active</span>
                  </div>
                  <div>
                    ${list
                      .map(
                        (r) => `
                      <div class="od-reason-row">
                        <span style="font-size:13.5px;${r.active ? '' : 'opacity:.5;text-decoration:line-through'}">${esc(r.name)}</span>
                        <div style="display:flex;gap:6px">
                          <button type="button" class="sm" data-rn-edit="${esc(r.id)}">Rename</button>
                          <button type="button" class="sm" data-rn-toggle="${esc(r.id)}" data-rn-active="${r.active ? '1' : '0'}">${r.active ? 'Hide' : 'Show'}</button>
                        </div>
                      </div>`
                      )
                      .join('')}
                  </div>
                  <div class="od-inline-new">
                    <input type="text" placeholder="Add new reason..." data-rn-input="${esc(party)}">
                    <button type="button" class="sm" data-rn-add="${esc(party)}">+ Add</button>
                  </div>
                </div>`;
              })
              .join('')}
          </div>
        </section>

        <!-- Fleet Active Dates -->
        <section class="od-card">
          <div class="od-card-head">
            <h3 class="od-card-title">Fleet Active Dates</h3>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="sm" id="odFleetSync">Sync from Units</button>
              <button type="button" class="sm" id="odFleetAdd">+ Add truck</button>
              <button type="button" class="sm pri" id="odFleetSave">Save fleet</button>
            </div>
          </div>
          <div class="od-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Unit #</th>
                  <th>Active From</th>
                  <th>Active To (blank = active)</th>
                  <th style="text-align:right">Remove</th>
                </tr>
              </thead>
              <tbody id="odFleetBody"></tbody>
            </table>
          </div>
        </section>
      </div>`;

    const paintFleetRows = () => {
      const tb = document.getElementById('odFleetBody');
      if (!tb) return;
      tb.innerHTML = fleetDraft.length
        ? fleetDraft
            .map(
              (row, i) => `
          <tr>
            <td><input type="text" value="${esc(row.unit)}" data-fl-i="${i}" data-fl-k="unit" style="max-width:120px" placeholder="e.g. 104"></td>
            <td><input type="date" value="${esc(row.activeFrom)}" data-fl-i="${i}" data-fl-k="activeFrom"></td>
            <td><input type="date" value="${esc(row.activeTo)}" data-fl-i="${i}" data-fl-k="activeTo"></td>
            <td class="act"><button type="button" class="sm danger" data-fl-del="${i}">Remove</button></td>
          </tr>`
            )
            .join('')
        : `<tr><td colspan="4" class="mut">No trucks in offday_fleet yet. Click "Sync from Units" to seed automatically.</td></tr>`;

      tb.querySelectorAll('[data-fl-i]').forEach((inp) => {
        inp.addEventListener('input', () => {
          fleetDraft[Number(inp.dataset.flI)][inp.dataset.flK] = inp.value.trim();
        });
      });
      tb.querySelectorAll('[data-fl-del]').forEach((b) => {
        b.addEventListener('click', () => {
          fleetDraft.splice(Number(b.dataset.flDel), 1);
          paintFleetRows();
        });
      });
    };
    paintFleetRows();

    document.getElementById('odSetImport')?.addEventListener('click', () => openImportDrawer());

    document.getElementById('odSaveSettings')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const v = Number(document.getElementById('odSetFreeHome').value);
        await api('/offdays/settings', 'PATCH', { freeHomeDaysPerMonth: v });
        await loadBootstrap(true);
        toast(`Saved: ${v} free home days per driver per month`);
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
      }
    });

    container.querySelectorAll('[data-rn-add]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const party = btn.dataset.rnAdd;
        const inp = container.querySelector(`[data-rn-input="${CSS.escape(party)}"]`);
        const name = inp?.value.trim();
        if (!name) return;
        btn.disabled = true;
        try {
          await api('/offdays/reasons', 'POST', { party, name });
          await loadBootstrap(true);
          toast(`Added "${name}" under ${party}`);
          renderSettings(container);
        } catch (err) {
          toast(err.message, 'bad');
          btn.disabled = false;
        }
      });
    });

    container.querySelectorAll('[data-rn-edit]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.rnEdit;
        const cur = bs.reasons.find((r) => r.id === id);
        if (!cur) return;
        const nextName = await ask({
          title: `Rename reason`,
          body: `Current name under ${cur.party}: "${cur.name}"`,
          label: 'New reason name',
          confirm: 'Rename',
        });
        if (!nextName) return;
        try {
          await api(`/offdays/reasons/${encodeURIComponent(id)}`, 'PATCH', { name: nextName });
          await loadBootstrap(true);
          toast('Reason renamed');
          renderSettings(container);
        } catch (err) {
          toast(err.message, 'bad');
        }
      });
    });

    container.querySelectorAll('[data-rn-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.rnToggle;
        const nextActive = btn.dataset.rnActive !== '1';
        try {
          await api(`/offdays/reasons/${encodeURIComponent(id)}`, 'PATCH', { active: nextActive });
          await loadBootstrap(true);
          toast(nextActive ? 'Reason restored' : 'Reason hidden (preserved on past records)');
          renderSettings(container);
        } catch (err) {
          toast(err.message, 'bad');
        }
      });
    });

    document.getElementById('odFleetSync')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const r = await api('/offdays/fleet/sync', 'POST');
        await loadBootstrap(true);
        toast(r.added ? `Synced ${r.added} truck(s) from Units` : 'Fleet is already up to date with Units');
        renderSettings(container);
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('odFleetAdd')?.addEventListener('click', () => {
      fleetDraft.unshift({ unit: '', activeFrom: `${state.bootstrap.today.slice(0, 7)}-01`, activeTo: '' });
      paintFleetRows();
    });

    document.getElementById('odFleetSave')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        await api('/offdays/fleet', 'PUT', { fleet: fleetDraft.filter((r) => r.unit) });
        await loadBootstrap(true);
        toast('Fleet active dates saved');
        renderSettings(container);
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ───────────────────────── SLIDE-OVER LOGGER (Clean 4-Section Form, Full-Day Tracking) ─────────────────────────
  async function openLogDrawer(existingInc = null, preset = null) {
    await loadBootstrap();
    const today = state.bootstrap.today;
    const initStart = existingInc?.startDate || preset?.startDate || today;
    const initEnd = existingInc
      ? existingInc.ongoing
        ? ''
        : existingInc.endDate || existingInc.startDate
      : preset?.endDate || '';
    const initOngoing = existingInc ? Boolean(existingInc.ongoing) : !initEnd;

    const initParties = existingInc
      ? incParties(existingInc)
      : Array.isArray(preset?.parties)
      ? preset.parties.filter(Boolean)
      : preset?.party
      ? [preset.party]
      : [];

    state.logForm = {
      id: existingInc?.id || null,
      expectedVersion: existingInc?.version || null,
      unit: existingInc?.unit || preset?.unit || '',
      driver: existingInc?.driver || preset?.driver || '',
      startDate: initStart,
      endDate: initEnd,
      ongoing: initOngoing,
      party: initParties[0] || '',
      parties: initParties,
      reasonId: existingInc?.reasonId || '',
      loadNo: existingInc?.loadNo || preset?.loadNo || '',
      note: existingInc?.note || preset?.note || '',
      showCalendar: false,
      calMonth: initStart.slice(0, 7),
      calPickStep: initEnd ? 0 : 1, // 0 = next tap sets start, 1 = next tap sets end
      addingReason: false,
      newReasonName: '',
      saving: false,
      error: '',
      truckQuery: existingInc?.unit || preset?.unit || '',
      pickerOpen: false,
      pickerIdx: 0,
    };

    openDrawer('log', 520);
    paintLogDrawer();
    if (!state.logForm.unit) {
      setTimeout(() => document.getElementById('odTruckInput')?.focus(), 60);
    }
  }

  function computePreviewText(f, today) {
    if (!f.startDate) return 'Pick start date';
    if (!f.endDate || f.ongoing) {
      if (f.startDate > today) {
        return `Starts ${fmtDateShort(f.startDate)} · Will auto-count days until finished`;
      }
      const d = daysBetweenInc(f.startDate, today);
      return `${d} day${d === 1 ? '' : 's'} off so far · Auto-counting from ${fmtDateShort(f.startDate)} until finished`;
    }
    if (f.endDate < f.startDate) return 'End date cannot be before start date';
    const d = daysBetweenInc(f.startDate, f.endDate);
    return d === 1
      ? `1 day off · ${fmtDateShort(f.startDate)} (Finished)`
      : `${d} days off · ${fmtDateShort(f.startDate)} – ${fmtDateShort(f.endDate)} (Finished)`;
  }

  function buildCalendarHtml(f, today) {
    const [y, m] = f.calMonth.split('-').map(Number);
    const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    const total = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const cells = [];
    for (let i = 0; i < firstDow; i++) cells.push(`<span></span>`);

    const isAutoCount = !f.endDate || f.ongoing;
    const effEnd = isAutoCount ? (today >= f.startDate ? today : f.startDate) : f.endDate || f.startDate;

    for (let day = 1; day <= total; day++) {
      const ymd = `${f.calMonth}-${String(day).padStart(2, '0')}`;
      const cls = ['od-cal-day'];
      if (ymd === today) cls.push('today');
      if (ymd === f.startDate) cls.push('start');
      if (ymd === effEnd && effEnd >= f.startDate) cls.push('end');
      if (f.startDate && effEnd > f.startDate && ymd > f.startDate && ymd < effEnd) {
        cls.push('in-range');
      }
      cells.push(`<button type="button" class="${cls.join(' ')}" data-cal-day="${ymd}">${day}</button>`);
    }

    return `
      <div class="od-cal">
        <div class="od-cal-head">
          <button type="button" class="sm" id="odCalPrev" aria-label="Previous calendar month">‹</button>
          <div style="display:flex;align-items:center;gap:8px">
            <strong>${esc(monthLabel(f.calMonth))}</strong>
            <button type="button" class="sm" id="odCalToday">Today</button>
          </div>
          <button type="button" class="sm" id="odCalNext" aria-label="Next calendar month">›</button>
        </div>
        <div class="od-cal-grid">
          ${['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((d) => `<div class="od-cal-dow">${d}</div>`).join('')}
          ${cells.join('')}
        </div>
      </div>`;
  }

  function paintLogDrawer() {
    const dr = document.getElementById('odDrawer');
    const f = state.logForm;
    const bs = state.bootstrap;
    if (!dr || !f || !bs) return;

    const today = bs.today;
    const selectedParties = Array.isArray(f.parties) && f.parties.length ? f.parties : f.party ? [f.party] : [];
    const primaryParty = selectedParties[0] || '';
    const partyReasons = selectedParties.length
      ? bs.reasons.filter((r) => selectedParties.includes(r.party) && (r.active || r.id === f.reasonId))
      : [];
    const splitShareText =
      selectedParties.length > 1
        ? `Equal split: ${(1 / selectedParties.length).toFixed(2).replace(/0$/, '')}d per tag per day (no double-counting)`
        : '';
    const wc = wordCount(f.note);
    const isAutoCount = !f.endDate || f.ongoing;
    const preview = computePreviewText(f, today);
    const badRange = !isAutoCount && f.endDate && f.endDate < f.startDate;

    dr.innerHTML = `
      <div class="od-drawer-head">
        <h2>${f.id ? `Edit Off-Day Log (v${f.expectedVersion})` : 'Log Off-Day'}</h2>
        <button type="button" class="sm" id="odLogClose" aria-label="Close">✕</button>
      </div>

      <div class="od-drawer-body" style="gap:14px">
        ${f.error ? `<div class="od-error-box" role="alert"><strong>Could not save</strong><span>${esc(f.error)}</span></div>` : ''}

        <!-- Section 1: Truck & Driver -->
        <div class="od-form-section">
          <div class="od-form-sec-head">
            <span class="od-form-sec-title">1 · Truck &amp; Driver</span>
            ${f.unit ? `<span class="pill" style="font-size:11px">Unit ${esc(f.unit)}</span>` : ''}
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <label class="od-picker">Truck *
              <input type="text" id="odTruckInput" value="${esc(f.truckQuery)}" placeholder="Search unit or driver..." autocomplete="off">
              <div class="od-picker-list" id="odTruckList" ${f.pickerOpen ? '' : 'hidden'}></div>
            </label>
            <label>Driver
              <input type="text" id="odDriverInput" value="${esc(f.driver)}" placeholder="Auto-filled">
            </label>
          </div>
        </div>

        <!-- Section 2: Dates (Full Days Only) -->
        <div class="od-form-section">
          <div class="od-form-sec-head">
            <span class="od-form-sec-title">2 · Dates (Full Days)</span>
            <button type="button" class="od-quick-btn ${f.showCalendar ? 'on' : ''}" id="odToggleCal">
              ${f.showCalendar ? 'Hide calendar' : 'Calendar picker'}
            </button>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <label>Start date *
              <input type="date" id="odStartDate" value="${esc(f.startDate)}">
            </label>
            <label>End date <span class="mut" style="font-weight:400">(blank = still off)</span>
              <input type="date" id="odEndDate" value="${esc(f.endDate)}">
            </label>
          </div>

          <div class="od-quick-row">
            <button type="button" class="od-quick-btn ${isAutoCount ? 'on' : ''}" id="odBtnAutoCount">Still off (auto-count)</button>
            ${
              isAutoCount && f.startDate && f.startDate <= today
                ? `<button type="button" class="od-quick-btn" id="odBtnFinishToday" style="border-color:rgba(56,193,130,0.45);color:var(--ok)">✓ Finish today</button>`
                : ''
            }
            <button type="button" class="od-quick-btn ${!isAutoCount && f.endDate === f.startDate ? 'on' : ''}" data-quick-span="1">1 day</button>
            <button type="button" class="od-quick-btn" data-quick-span="2">2d</button>
            <button type="button" class="od-quick-btn" data-quick-span="3">3d</button>
            <button type="button" class="od-quick-btn" data-quick-date="today">Start: Today</button>
            <button type="button" class="od-quick-btn" data-quick-date="yesterday">Start: Yesterday</button>
          </div>

          ${f.showCalendar ? buildCalendarHtml(f, today) : ''}

          <div class="od-preview-bar ${isAutoCount ? 'ongoing' : ''}" style="${badRange ? 'background:#fef2f2;border-color:#fecaca;color:#991b1b' : ''}">
            <span>${esc(preview)}</span>
          </div>
        </div>

        <!-- Section 3: Cause (Multi-Tag Parties & Reason) -->
        <div class="od-form-section">
          <div class="od-form-sec-head">
            <span class="od-form-sec-title">3 · Cause Tags * <span class="mut" style="font-weight:400;text-transform:none">(pick 1 or more)</span></span>
            ${selectedParties.length ? partyPills(selectedParties) : `<span class="mut" style="font-size:11.5px">Select 1+ tags</span>`}
          </div>

          <div class="od-party-grid">
            ${bs.parties
              .map((p) => {
                const col = PARTY_COLORS[p] || '#94a3b8';
                const isOn = selectedParties.includes(p);
                return `<button type="button" class="od-party-btn ${isOn ? 'on' : ''}" style="--p-color:${col}" data-pick-party="${esc(p)}" aria-pressed="${isOn ? 'true' : 'false'}">
                  <span class="od-party-dot"></span>
                  <span>${esc(p)}</span>
                </button>`;
              })
              .join('')}
          </div>

          ${
            splitShareText
              ? `<div class="od-split-note">${esc(splitShareText)}</div>`
              : ''
          }

          <div>
            <div style="display:flex;align-items:flex-end;gap:8px">
              <label style="flex:1">Reason *
                <select id="odReasonSelect" ${!selectedParties.length ? 'disabled' : ''}>
                  ${
                    selectedParties.length
                      ? `<option value="">-- Choose reason --</option>
                         ${
                           selectedParties.length === 1
                             ? partyReasons
                                 .map(
                                   (r) =>
                                     `<option value="${esc(r.id)}" ${f.reasonId === r.id ? 'selected' : ''}>${esc(r.name)}${r.active ? '' : ' (hidden)'}</option>`
                                 )
                                 .join('')
                             : selectedParties
                                 .map((sp) => {
                                   const grp = partyReasons.filter((r) => r.party === sp);
                                   if (!grp.length) return '';
                                   return `<optgroup label="${esc(sp)}">${grp
                                     .map(
                                       (r) =>
                                         `<option value="${esc(r.id)}" ${f.reasonId === r.id ? 'selected' : ''}>${esc(r.name)}${r.active ? '' : ' (hidden)'}</option>`
                                     )
                                     .join('')}</optgroup>`;
                                 })
                                 .join('')
                         }`
                      : `<option value="">Select a party tag above first</option>`
                  }
                </select>
              </label>
              ${
                primaryParty
                  ? `<button type="button" class="sm" id="odToggleNewReason" style="height:36px;white-space:nowrap">${f.addingReason ? 'Cancel' : '+ New'}</button>`
                  : ''
              }
            </div>
            ${
              primaryParty && f.addingReason
                ? `<div class="od-inline-new">
                    <input type="text" id="odNewReasonInput" value="${esc(f.newReasonName)}" placeholder="New ${esc(primaryParty)} reason...">
                    <button type="button" class="sm pri" id="odSaveNewReason">Add</button>
                  </div>`
                : ''
            }
          </div>
        </div>

        <!-- Section 4: Optional Details -->
        <div class="od-form-section">
          <div class="od-form-sec-head">
            <span class="od-form-sec-title">4 · Details (Optional)</span>
            <span class="od-word-count ${wc > 400 ? 'over' : ''}" id="odWordCount">${wc} / 400 words</span>
          </div>
          <label>Load #
            <input type="text" id="odLoadNo" value="${esc(f.loadNo)}" placeholder="e.g. 6596682">
          </label>
          <label>Note
            <textarea id="odNote" rows="2" placeholder="What happened, shop location, ETA...">${esc(f.note)}</textarea>
          </label>
        </div>
      </div>

      <div class="od-drawer-foot">
        <div style="display:flex;gap:8px">
          <button type="button" id="odLogCancel" ${f.saving ? 'disabled' : ''}>Cancel</button>
          ${f.id ? `<button type="button" class="danger" id="odLogDelete" ${f.saving ? 'disabled' : ''}>Delete</button>` : ''}
        </div>
        <button type="button" class="pri" id="odLogSubmit" ${f.saving || badRange || wc > 400 ? 'disabled' : ''}>
          ${f.saving ? 'Saving...' : f.id ? 'Save changes' : 'Save incident'}
        </button>
      </div>`;

    wireLogDrawerEvents();
  }

  function renderTruckPickerOptions() {
    const listEl = document.getElementById('odTruckList');
    const f = state.logForm;
    if (!listEl || !f) return;
    const q = f.truckQuery.trim().toLowerCase();
    const matches = state.bootstrap.trucks
      .filter((t) => !q || `${t.unit} ${t.driver}`.toLowerCase().includes(q))
      .slice(0, 24);
    listEl.hidden = !f.pickerOpen;
    if (!f.pickerOpen) return;

    listEl.innerHTML = matches.length
      ? matches
          .map(
            (t, idx) => `
          <button type="button" class="od-picker-opt ${idx === f.pickerIdx ? 'hi' : ''}" data-trk-u="${esc(t.unit)}" data-trk-d="${esc(t.driver)}">
            <span><strong>Unit ${esc(t.unit)}</strong>${t.archived ? ' <span class="mut">(archived)</span>' : ''}</span>
            <span class="mut" style="font-size:12px">${esc(t.driver || 'No driver')}</span>
          </button>`
          )
          .join('')
      : `<div class="mut" style="padding:10px;font-size:12.5px">No matching truck. Press Enter to use "${esc(f.truckQuery.trim().toUpperCase())}".</div>`;

    listEl.querySelectorAll('[data-trk-u]').forEach((opt) => {
      opt.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        selectTruck(opt.dataset.trkU, opt.dataset.trkD);
      });
    });
  }

  function selectTruck(unit, driver) {
    const f = state.logForm;
    f.unit = unit;
    f.truckQuery = unit;
    if (driver) f.driver = driver;
    f.pickerOpen = false;
    paintLogDrawer();
  }

  function wireLogDrawerEvents() {
    const f = state.logForm;
    const today = state.bootstrap.today;

    document.getElementById('odLogClose')?.addEventListener('click', closeDrawer);
    document.getElementById('odLogCancel')?.addEventListener('click', closeDrawer);
    document.getElementById('odLogDelete')?.addEventListener('click', async () => {
      if (!f.id) return;
      await confirmAndDeleteIncident(
        {
          id: f.id,
          version: f.expectedVersion,
          unit: f.unit,
          party: f.party,
          startDate: f.startDate,
          endDate: f.endDate,
          ongoing: f.ongoing,
          reasonName: state.bootstrap?.reasons.find((r) => r.id === f.reasonId)?.name || '',
        },
        { closeAfter: true }
      );
    });

    const truckInp = document.getElementById('odTruckInput');
    if (truckInp) {
      truckInp.addEventListener('focus', () => {
        f.pickerOpen = true;
        f.pickerIdx = 0;
        renderTruckPickerOptions();
      });
      truckInp.addEventListener('blur', () => {
        setTimeout(() => {
          f.pickerOpen = false;
          renderTruckPickerOptions();
        }, 120);
      });
      truckInp.addEventListener('input', (e) => {
        f.truckQuery = e.target.value;
        f.unit = e.target.value.trim().toUpperCase();
        f.pickerOpen = true;
        f.pickerIdx = 0;
        const exact = state.bootstrap.trucks.find((t) => t.unit.toLowerCase() === f.truckQuery.trim().toLowerCase());
        if (exact && exact.driver) {
          f.driver = exact.driver;
          const dInp = document.getElementById('odDriverInput');
          if (dInp) dInp.value = f.driver;
        }
        renderTruckPickerOptions();
      });
      truckInp.addEventListener('keydown', (e) => {
        const q = f.truckQuery.trim().toLowerCase();
        const matches = state.bootstrap.trucks
          .filter((t) => !q || `${t.unit} ${t.driver}`.toLowerCase().includes(q))
          .slice(0, 24);
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          f.pickerOpen = true;
          f.pickerIdx = Math.min(matches.length - 1, f.pickerIdx + 1);
          renderTruckPickerOptions();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          f.pickerIdx = Math.max(0, f.pickerIdx - 1);
          renderTruckPickerOptions();
        } else if (e.key === 'Enter' && f.pickerOpen) {
          e.preventDefault();
          if (matches[f.pickerIdx]) {
            selectTruck(matches[f.pickerIdx].unit, matches[f.pickerIdx].driver);
          } else if (f.truckQuery.trim()) {
            selectTruck(f.truckQuery.trim().toUpperCase(), f.driver);
          }
        }
      });
      renderTruckPickerOptions();
    }

    document.getElementById('odDriverInput')?.addEventListener('input', (e) => {
      f.driver = e.target.value;
    });

    document.getElementById('odBtnAutoCount')?.addEventListener('click', () => {
      f.endDate = '';
      f.ongoing = true;
      f.calPickStep = 1;
      paintLogDrawer();
    });

    document.getElementById('odBtnFinishToday')?.addEventListener('click', () => {
      f.endDate = today >= f.startDate ? today : f.startDate;
      f.ongoing = false;
      f.calPickStep = 0;
      paintLogDrawer();
    });

    document.getElementById('odToggleCal')?.addEventListener('click', () => {
      f.showCalendar = !f.showCalendar;
      if (f.showCalendar && f.startDate) f.calMonth = f.startDate.slice(0, 7);
      paintLogDrawer();
    });

    document.querySelectorAll('[data-quick-date]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.quickDate === 'yesterday' ? shiftDateYmd(today, -1) : today;
        f.startDate = target;
        if (f.endDate && f.endDate < target) {
          f.endDate = '';
          f.ongoing = true;
        }
        f.calMonth = target.slice(0, 7);
        f.calPickStep = f.endDate ? 0 : 1;
        paintLogDrawer();
      });
    });

    document.querySelectorAll('[data-quick-span]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const n = Number(btn.dataset.quickSpan);
        if (!f.startDate) f.startDate = today;
        f.endDate = shiftDateYmd(f.startDate, n - 1);
        f.ongoing = false;
        f.calPickStep = 0;
        paintLogDrawer();
      });
    });

    document.getElementById('odCalPrev')?.addEventListener('click', () => {
      f.calMonth = shiftMonth(f.calMonth, -1);
      paintLogDrawer();
    });
    document.getElementById('odCalNext')?.addEventListener('click', () => {
      f.calMonth = shiftMonth(f.calMonth, 1);
      paintLogDrawer();
    });
    document.getElementById('odCalToday')?.addEventListener('click', () => {
      f.calMonth = today.slice(0, 7);
      f.startDate = today;
      f.endDate = '';
      f.ongoing = true;
      f.calPickStep = 1;
      paintLogDrawer();
    });

    document.querySelectorAll('[data-cal-day]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const picked = btn.dataset.calDay;
        if (f.calPickStep === 0 || !f.startDate || picked < f.startDate) {
          f.startDate = picked;
          f.endDate = '';
          f.ongoing = true;
          f.calPickStep = 1;
        } else {
          f.endDate = picked;
          f.ongoing = false;
          f.calPickStep = 0;
        }
        paintLogDrawer();
      });
    });

    document.getElementById('odStartDate')?.addEventListener('change', (e) => {
      f.startDate = e.target.value;
      if (f.startDate) f.calMonth = f.startDate.slice(0, 7);
      if (!f.endDate) f.ongoing = true;
      paintLogDrawer();
    });
    document.getElementById('odEndDate')?.addEventListener('change', (e) => {
      f.endDate = e.target.value;
      f.ongoing = !f.endDate;
      f.calPickStep = f.endDate ? 0 : 1;
      paintLogDrawer();
    });

    document.querySelectorAll('[data-pick-party]').forEach((b) => {
      b.addEventListener('click', () => {
        const picked = b.dataset.pickParty;
        const cur = Array.isArray(f.parties) ? [...f.parties] : f.party ? [f.party] : [];
        const idx = cur.indexOf(picked);
        if (idx >= 0) {
          cur.splice(idx, 1);
        } else {
          cur.push(picked);
        }
        f.parties = cur;
        f.party = cur[0] || '';
        const curReason = state.bootstrap.reasons.find((r) => r.id === f.reasonId);
        if (!curReason || !cur.includes(curReason.party)) {
          const firstReason = cur.length
            ? state.bootstrap.reasons.find((r) => r.party === cur[0] && r.active)
            : null;
          f.reasonId = firstReason ? firstReason.id : '';
        }
        f.addingReason = false;
        paintLogDrawer();
      });
    });

    document.getElementById('odReasonSelect')?.addEventListener('change', (e) => {
      f.reasonId = e.target.value;
    });

    document.getElementById('odToggleNewReason')?.addEventListener('click', () => {
      f.addingReason = !f.addingReason;
      paintLogDrawer();
      if (f.addingReason) document.getElementById('odNewReasonInput')?.focus();
    });

    document.getElementById('odNewReasonInput')?.addEventListener('input', (e) => {
      f.newReasonName = e.target.value;
    });
    document.getElementById('odNewReasonInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('odSaveNewReason')?.click();
      }
    });

    document.getElementById('odSaveNewReason')?.addEventListener('click', async () => {
      const name = f.newReasonName.trim();
      if (!name || !f.party) return;
      try {
        const res = await api('/offdays/reasons', 'POST', { party: f.party, name });
        state.bootstrap.reasons = res.reasons;
        f.reasonId = res.reason.id;
        f.addingReason = false;
        f.newReasonName = '';
        toast(`Added reason "${res.reason.name}"`);
        paintLogDrawer();
      } catch (err) {
        f.error = err.message;
        paintLogDrawer();
      }
    });

    document.getElementById('odLoadNo')?.addEventListener('input', (e) => {
      f.loadNo = e.target.value;
    });

    document.getElementById('odNote')?.addEventListener('input', (e) => {
      f.note = e.target.value;
      const wc = wordCount(f.note);
      const el = document.getElementById('odWordCount');
      if (el) {
        el.textContent = `${wc} / 400 words`;
        el.classList.toggle('over', wc > 400);
      }
      const sub = document.getElementById('odLogSubmit');
      if (sub) sub.disabled = f.saving || wc > 400;
    });

    document.getElementById('odLogSubmit')?.addEventListener('click', submitLogForm);
  }

  async function submitLogForm() {
    const f = state.logForm;
    if (!f || f.saving) return;
    f.error = '';

    // Client-side fast feedback (still preserves every typed character!)
    if (!f.unit.trim()) {
      f.error = 'Please pick a truck / unit number.';
      return paintLogDrawer();
    }
    if (!f.startDate) {
      f.error = 'Please select a start date.';
      return paintLogDrawer();
    }
    const isOngoing = !f.endDate || f.ongoing;

    if (!isOngoing && f.endDate && f.endDate < f.startDate) {
      f.error = 'End date cannot be before start date.';
      return paintLogDrawer();
    }
    const selectedParties = Array.isArray(f.parties) && f.parties.length ? f.parties : f.party ? [f.party] : [];
    if (!selectedParties.length) {
      f.error = 'Please choose at least one party tag.';
      return paintLogDrawer();
    }
    if (!f.reasonId) {
      f.error = 'Please choose a reason.';
      return paintLogDrawer();
    }

    f.saving = true;
    paintLogDrawer();

    const payload = {
      unit: f.unit.trim(),
      driver: f.driver.trim(),
      startDate: f.startDate,
      endDate: isOngoing ? '' : f.endDate,
      ongoing: isOngoing,
      hoursLost: null,
      party: selectedParties[0],
      parties: selectedParties,
      reasonId: f.reasonId,
      loadNo: f.loadNo.trim(),
      note: f.note.trim(),
    };

    try {
      if (f.id) {
        await api(`/offdays/incidents/${encodeURIComponent(f.id)}`, 'PATCH', {
          ...payload,
          expectedVersion: f.expectedVersion,
        });
        toast(`Updated Unit ${payload.unit}`);
      } else {
        await api('/offdays/incidents', 'POST', payload);
        toast(`Logged off-day for Unit ${payload.unit}`);
      }
      state.logForm = null;
      closeDrawer();
      await loadBootstrap(true);
      host().refreshBadges();
      await renderCurrentTabContent();
    } catch (err) {
      // NEVER lose typed input on failed save
      f.saving = false;
      f.error = err.message || 'Save failed. Your input was preserved — please try again.';
      paintLogDrawer();
    }
  }

  // ───────────────────────── VERSION HISTORY DRAWER ─────────────────────────
  async function openHistoryDrawer(id) {
    openDrawer('history', 520);
    const dr = document.getElementById('odDrawer');
    dr.innerHTML = `<div class="od-drawer-head"><h2>Incident History</h2><button type="button" class="sm" id="odDrClose">✕</button></div>
      <div class="od-drawer-body"><div class="od-skel"></div></div>`;
    document.getElementById('odDrClose')?.addEventListener('click', closeDrawer);

    try {
      const vs = await api(`/offdays/incidents/${encodeURIComponent(id)}/history`);
      dr.innerHTML = `
        <div class="od-drawer-head">
          <div>
            <h2>Audit History · Unit ${esc(vs[vs.length - 1]?.unit || '')}</h2>
            <div class="mut" style="font-size:12px">${vs.length} version${vs.length === 1 ? '' : 's'} stored (append-only)</div>
          </div>
          <button type="button" class="sm" id="odDrClose">✕</button>
        </div>
        <div class="od-drawer-body">
          <div class="od-timeline">
            ${[...vs]
              .reverse()
              .map(
                (v) => `
              <div class="od-tl-item" style="--p-color:${v.voided ? '#f06a62' : PARTY_COLORS[v.party] || '#5b9cf5'}">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                  <strong>v${v.version} ${v.voided ? '· VOIDED' : v.version === 1 ? '· Created' : '· Edited'}</strong>
                  <span class="mut" style="font-size:12px">${esc(fmtDateTime(v.savedAt))}</span>
                </div>
                <div style="font-size:13px">
                  ${partyPills(incParties(v), { showSplit: true })} <span style="margin-left:6px">${esc(v.reasonName)}</span>
                </div>
                <div class="mut od-num" style="font-size:12.5px">
                  Dates: ${esc(v.startDate)}${v.ongoing ? ' – Still off' : v.hoursLost ? ` (${v.hoursLost}h)` : v.endDate && v.endDate !== v.startDate ? ' – ' + esc(v.endDate) : ''}
                  ${v.driver ? ` · Driver: ${esc(v.driver)}` : ''}
                  ${v.loadNo ? ` · Load ${esc(v.loadNo)}` : ''}
                </div>
                ${v.note ? `<div style="font-size:12.5px;color:var(--ink)">${esc(v.note)}</div>` : ''}
                ${v.voided ? `<div style="font-size:12.5px;color:var(--bad)">Void reason: ${esc(v.voidReason)}</div>` : ''}
                <div class="mut" style="font-size:11.5px">By ${esc(v.createdBy)} · Source: ${esc(v.source)}</div>
              </div>`
              )
              .join('')}
          </div>
        </div>
        <div class="od-drawer-foot">
          <span></span>
          <button type="button" id="odDrClose2">Close</button>
        </div>`;
      document.getElementById('odDrClose')?.addEventListener('click', closeDrawer);
      document.getElementById('odDrClose2')?.addEventListener('click', closeDrawer);
    } catch (err) {
      dr.querySelector('.od-drawer-body').innerHTML = `<div class="od-error-box">${esc(err.message)}</div>`;
    }
  }

  // ───────────────────────── EXCEL IMPORT PREVIEW DRAWER ─────────────────────────
  async function openImportDrawer() {
    await loadBootstrap();
    state.importPreview = null;
    state.importViewFilter = 'all';
    openDrawer('import', 980);
    paintImportDrawer();
  }

  function paintImportDrawer(extra = {}) {
    const dr = document.getElementById('odDrawer');
    const prev = state.importPreview;
    const bs = state.bootstrap;
    if (!dr) return;

    if (!prev) {
      dr.innerHTML = `
        <div class="od-drawer-head">
          <div>
            <h2>Import Excel Off-Days Report</h2>
            <div class="mut" style="font-size:12.5px">Preview every row, resolve Dispatch vs Broker &amp; unclear dates — nothing is saved until you confirm</div>
          </div>
          <button type="button" class="sm" id="odImpClose">✕</button>
        </div>
        <div class="od-drawer-body">
          ${extra.error ? `<div class="od-error-box">${esc(extra.error)}</div>` : ''}
          <div class="od-card" style="display:flex;flex-direction:column;gap:14px">
            <h3 class="od-card-title">1. Choose an Excel workbook (.xlsx)</h3>
            <input type="file" id="odImpFile" accept=".xlsx">
            <div class="mut" style="font-size:12.5px">Or load your attached Nov/Dec 2026 report directly from <code>offdays-googlesheets/</code>:</div>
            <div style="display:flex;gap:10px;flex-wrap:wrap">
              <button type="button" class="pri" id="odImpSample" ${extra.loading ? 'disabled' : ''}>
                ${extra.loading ? 'Parsing workbook...' : 'Preview attached Nov/Dec 2026 Excel'}
              </button>
            </div>
          </div>
          <div class="mut" style="font-size:13px;line-height:1.5">
            <strong>What the importer handles automatically:</strong>
            <ul style="margin:6px 0 0 18px;padding:0">
              <li>Treats blank &amp; merged truck cells as the truck above</li>
              <li>Skips <code>No Issue / Active</code> rows and summary/total footer rows</li>
              <li>Flags missing dates, missing years, unclear ranges, and <code>Dispatch/broker fault</code> (so you pick Dispatch or Broker)</li>
              <li>Prevents duplicates automatically if you re-import the same sheet</li>
            </ul>
          </div>
        </div>
        <div class="od-drawer-foot">
          <button type="button" id="odImpClose2">Close</button>
          <span></span>
        </div>`;

      document.getElementById('odImpClose')?.addEventListener('click', closeDrawer);
      document.getElementById('odImpClose2')?.addEventListener('click', closeDrawer);
      document.getElementById('odImpSample')?.addEventListener('click', async () => {
        paintImportDrawer({ loading: true });
        try {
          const data = await api('/offdays/import/preview', 'POST', { useAttachedSample: true });
          state.importPreview = data;
          paintImportDrawer();
        } catch (err) {
          paintImportDrawer({ error: err.message });
        }
      });
      document.getElementById('odImpFile')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        paintImportDrawer({ loading: true });
        try {
          const buf = await file.arrayBuffer();
          const resp = await fetch('/api/offdays/import/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: buf,
          });
          const j = await resp.json().catch(() => ({}));
          if (!resp.ok) throw new Error(j.error || resp.statusText);
          state.importPreview = j;
          paintImportDrawer();
        } catch (err) {
          paintImportDrawer({ error: err.message });
        }
      });
      return;
    }

    const rows = prev.rows;
    const isRowReady = (r) =>
      !r.isDuplicate &&
      Boolean(r.party) &&
      Boolean(r.reasonId) &&
      Boolean(r.startDate) &&
      (r.ongoing || (Boolean(r.endDate) && r.endDate >= r.startDate));

    const selectedCount = rows.filter((r) => r.include).length;
    const unresolvedSelected = rows.filter((r) => r.include && !isRowReady(r)).length;
    const needsReviewRows = rows.filter((r) => !r.isDuplicate && (r.flags.length > 0 || !isRowReady(r)));

    const visibleRows = rows.filter((r) => {
      if (state.importViewFilter === 'review') return !r.isDuplicate && (r.flags.length > 0 || !isRowReady(r));
      if (state.importViewFilter === 'ready') return isRowReady(r) && r.flags.length === 0;
      if (state.importViewFilter === 'dup') return r.isDuplicate;
      return true;
    });

    dr.innerHTML = `
      <div class="od-drawer-head">
        <div>
          <h2>Import Preview (${rows.length} rows parsed)</h2>
          <div class="mut" style="font-size:12px">
            Sheets: ${esc(prev.sheetsScanned.join(', '))} · Skipped ${prev.skippedActiveRows} Active + ${prev.skippedTotalRows} Total rows · ${prev.discoveredUnits.length} fleet trucks found
          </div>
        </div>
        <button type="button" class="sm" id="odImpClose">✕</button>
      </div>

      <div class="od-drawer-body">
        ${extra.error ? `<div class="od-error-box">${esc(extra.error)}</div>` : ''}

        <div class="od-import-summary">
          <button type="button" class="sm ${state.importViewFilter === 'all' ? 'pri' : ''}" data-imp-f="all">All (${rows.length})</button>
          <button type="button" class="sm ${state.importViewFilter === 'review' ? 'pri' : ''}" data-imp-f="review">Flagged / Review (${needsReviewRows.length})</button>
          <button type="button" class="sm ${state.importViewFilter === 'ready' ? 'pri' : ''}" data-imp-f="ready">Clean Ready (${prev.summary.ready})</button>
          <button type="button" class="sm ${state.importViewFilter === 'dup' ? 'pri' : ''}" data-imp-f="dup">Duplicates (${prev.summary.duplicates})</button>
          <span style="flex:1"></span>
          <button type="button" class="sm" id="odImpSelectReady">Select all valid</button>
          <button type="button" class="sm" id="odImpResetFile">Load different file</button>
        </div>

        <div class="od-table-wrap" style="border:1px solid var(--line);border-radius:10px">
          <table>
            <thead>
              <tr>
                <th style="width:36px">Use</th>
                <th>Row / Truck</th>
                <th>Party &amp; Reason</th>
                <th>Dates / Still off</th>
                <th>Flags &amp; Note</th>
              </tr>
            </thead>
            <tbody>
              ${visibleRows
                .map((r) => {
                  const idx = rows.indexOf(r);
                  const needsDbChoice = r.flags.some((fl) => fl.code === 'choose_dispatch_or_broker');
                  const partyReasons = r.party ? bs.reasons.filter((x) => x.party === r.party && x.active) : [];
                  return `
                  <tr style="${r.isDuplicate ? 'opacity:.5' : ''}">
                    <td>
                      <input type="checkbox" data-imp-inc="${idx}" ${r.include ? 'checked' : ''} ${r.isDuplicate ? 'disabled' : ''}>
                    </td>
                    <td style="white-space:nowrap">
                      <strong>Unit ${esc(r.unit)}</strong>
                      <div class="mut" style="font-size:11.5px">${esc(r.sheet)} R${r.rowNum}</div>
                      <div class="mut" style="font-size:11.5px">${esc(r.driver || '')}</div>
                    </td>
                    <td style="min-width:195px">
                      ${
                        needsDbChoice
                          ? `<div style="margin-bottom:6px">
                              <div class="od-choice-btns">
                                <button type="button" class="${r.party === 'Dispatch' ? 'on' : ''}" data-imp-db="${idx}" data-val="Dispatch">Dispatch${r.suggestedParty === 'Dispatch' ? ' ★' : ''}</button>
                                <button type="button" class="${r.party === 'Broker' ? 'on' : ''}" data-imp-db="${idx}" data-val="Broker">Broker${r.suggestedParty === 'Broker' ? ' ★' : ''}</button>
                              </div>
                            </div>`
                          : ''
                      }
                      <select data-imp-party="${idx}" style="width:100%;padding:5px 8px;font-size:12.5px">
                        <option value="">-- Choose party --</option>
                        ${bs.parties.map((p) => `<option value="${esc(p)}" ${r.party === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}
                      </select>
                      <select data-imp-reason="${idx}" style="width:100%;padding:5px 8px;font-size:12px;margin-top:4px">
                        <option value="">-- Reason --</option>
                        ${partyReasons.map((x) => `<option value="${esc(x.id)}" ${r.reasonId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
                      </select>
                    </td>
                    <td style="min-width:170px">
                      <div style="display:flex;gap:4px;align-items:center">
                        <input type="date" data-imp-start="${idx}" value="${esc(r.startDate)}" style="padding:4px 6px;font-size:12px;width:126px">
                      </div>
                      <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
                        ${
                          r.ongoing
                            ? `<span class="pill warn" style="font-size:11px">Still off</span>`
                            : `<input type="date" data-imp-end="${idx}" value="${esc(r.endDate)}" style="padding:4px 6px;font-size:12px;width:126px">`
                        }
                        <label style="display:inline-flex;align-items:center;gap:3px;font-size:11px;cursor:pointer">
                          <input type="checkbox" data-imp-ong="${idx}" ${r.ongoing ? 'checked' : ''} style="width:14px;height:14px;padding:0"> Off
                        </label>
                      </div>
                      ${
                        !r.ongoing
                          ? `<div style="display:flex;gap:4px;align-items:center;margin-top:4px">
                              <span class="mut" style="font-size:11px">Hrs:</span>
                              <input type="number" min="0" max="23.5" step="0.5" placeholder="full" data-imp-hrs="${idx}" value="${r.hoursLost != null ? esc(r.hoursLost) : ''}" style="padding:3px 6px;font-size:11.5px;width:66px">
                            </div>`
                          : ''
                      }
                      <div class="mut" style="font-size:11px;margin-top:3px">Raw: ${esc(r.rawDates || '(blank)')}${r.rawDays ? ` · ${esc(r.rawDays)}d` : ''}</div>
                    </td>
                    <td style="min-width:220px">
                      <div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:4px">
                        ${
                          r.flags.length
                            ? r.flags
                                .map((fl) => `<span class="od-flag-badge ${fl.code === 'duplicate' ? 'dup' : ''}" title="${esc(fl.message)}">${esc(fl.message)}</span>`)
                                .join('')
                            : `<span class="od-flag-badge ok">Ready</span>`
                        }
                      </div>
                      <div class="mut" style="font-size:12px;line-height:1.35">${esc(r.note || '—')}</div>
                    </td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>

        <label class="od-switch" style="margin-top:4px">
          <input type="checkbox" id="odImpSkipOverlaps" checked>
          <span>Skip rows that overlap another incident on the same truck (instead of blocking the batch)</span>
        </label>
      </div>

      <div class="od-drawer-foot">
        <div class="mut" style="font-size:12.5px">
          ${selectedCount} selected${unresolvedSelected ? ` · <strong style="color:var(--warn)">${unresolvedSelected} still missing party/date</strong>` : ' · Ready to save'}
        </div>
        <div style="display:flex;gap:8px">
          <button type="button" id="odImpClose2" ${extra.committing ? 'disabled' : ''}>Cancel</button>
          <button type="button" class="pri" id="odImpCommit" ${extra.committing || !selectedCount || unresolvedSelected > 0 ? 'disabled' : ''}>
            ${extra.committing ? 'Importing...' : `Confirm & Import ${selectedCount} Incident${selectedCount === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>`;

    document.getElementById('odImpClose')?.addEventListener('click', closeDrawer);
    document.getElementById('odImpClose2')?.addEventListener('click', closeDrawer);
    document.getElementById('odImpResetFile')?.addEventListener('click', () => {
      state.importPreview = null;
      paintImportDrawer();
    });

    dr.querySelectorAll('[data-imp-f]').forEach((b) => {
      b.addEventListener('click', () => {
        state.importViewFilter = b.dataset.impF;
        paintImportDrawer();
      });
    });

    document.getElementById('odImpSelectReady')?.addEventListener('click', () => {
      for (const r of rows) {
        if (isRowReady(r)) r.include = true;
      }
      paintImportDrawer();
    });

    dr.querySelectorAll('[data-imp-inc]').forEach((cb) => {
      cb.addEventListener('change', () => {
        rows[Number(cb.dataset.impInc)].include = cb.checked;
        paintImportDrawer();
      });
    });

    dr.querySelectorAll('[data-imp-db]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const r = rows[Number(btn.dataset.impDb)];
        r.party = btn.dataset.val;
        const firstR = bs.reasons.find((x) => x.party === r.party && x.active);
        r.reasonId = firstR ? firstR.id : '';
        if (isRowReady(r)) r.include = true;
        paintImportDrawer();
      });
    });

    dr.querySelectorAll('[data-imp-party]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const r = rows[Number(sel.dataset.impParty)];
        r.party = sel.value;
        const firstR = bs.reasons.find((x) => x.party === r.party && x.active);
        r.reasonId = firstR ? firstR.id : '';
        if (isRowReady(r)) r.include = true;
        paintImportDrawer();
      });
    });

    dr.querySelectorAll('[data-imp-reason]').forEach((sel) => {
      sel.addEventListener('change', () => {
        rows[Number(sel.dataset.impReason)].reasonId = sel.value;
      });
    });

    dr.querySelectorAll('[data-imp-start]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const r = rows[Number(inp.dataset.impStart)];
        r.startDate = inp.value;
        if (!r.ongoing && (!r.endDate || r.endDate < r.startDate)) r.endDate = r.startDate;
        paintImportDrawer();
      });
    });

    dr.querySelectorAll('[data-imp-end]').forEach((inp) => {
      inp.addEventListener('change', () => {
        rows[Number(inp.dataset.impEnd)].endDate = inp.value;
        paintImportDrawer();
      });
    });

    dr.querySelectorAll('[data-imp-ong]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const r = rows[Number(cb.dataset.impOng)];
        r.ongoing = cb.checked;
        if (r.ongoing) {
          r.endDate = '';
          r.hoursLost = null;
        } else if (!r.endDate) {
          r.endDate = r.startDate;
        }
        paintImportDrawer();
      });
    });

    dr.querySelectorAll('[data-imp-hrs]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const r = rows[Number(inp.dataset.impHrs)];
        const v = inp.value.trim();
        r.hoursLost = v === '' ? null : Number(v);
        if (r.hoursLost && r.startDate) r.endDate = r.startDate;
      });
    });

    document.getElementById('odImpCommit')?.addEventListener('click', async () => {
      const selected = rows.filter((r) => r.include);
      const skipOverlaps = Boolean(document.getElementById('odImpSkipOverlaps')?.checked);
      paintImportDrawer({ committing: true });
      try {
        const resp = await fetch('/api/offdays/import/commit', {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({
            rows: selected,
            discoveredUnits: prev.discoveredUnits,
            skipOverlaps,
          }),
        });
        const j = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error((j.errors?.length ? j.errors.join('\n') : j.error) || resp.statusText);
        toast(
          `Imported ${j.saved} incident(s)` +
            (j.skippedDuplicates ? ` · skipped ${j.skippedDuplicates} duplicate/overlap` : '') +
            (j.fleetAdded ? ` · added ${j.fleetAdded} truck(s) to fleet` : '')
        );
        state.importPreview = null;
        closeDrawer();
        await loadBootstrap(true);
        host().refreshBadges();
        await renderCurrentTabContent();
      } catch (err) {
        paintImportDrawer({ error: err.message });
      }
    });
  }

  // ───────────────────────── 2-SLIDE BUK WEEKLY REPORT GENERATOR ─────────────────────────
  const svgEsc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');

  const REPORT_CAUSE_META = {
    'Home time': { label: 'Home time', phrase: 'home time', shortNoun: 'at home', color: '#0ca688' },
    'Shop/Truck': { label: 'Shop or truck issues', phrase: 'shop work', shortNoun: 'in the shop', color: '#2253e6' },
    'HR/No driver': { label: 'No driver available', phrase: 'no driver', shortNoun: 'without a driver', color: '#9346e8' },
    Dispatch: { label: 'Dispatch', phrase: 'dispatch', shortNoun: 'for dispatch', color: '#e5356b' },
    Broker: { label: 'Broker', phrase: 'broker delays', shortNoun: 'for broker', color: '#ec4899' },
    'Weather/ELD/Transit': { label: 'Transit issues', phrase: 'transit issues', shortNoun: 'for transit', color: '#f97316' },
    Driver: { label: 'Driver issues', phrase: 'driver issues', shortNoun: 'for driver issue', color: '#0284c7' },
    Accident: { label: 'Accident', phrase: 'accidents', shortNoun: 'for accident', color: '#dc2626' },
  };

  const SMALL_NUM_WORDS = [
    'Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
    'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen', 'Twenty',
  ];

  function capNumberWord(n) {
    return Number.isInteger(n) && n >= 0 && n < SMALL_NUM_WORDS.length ? SMALL_NUM_WORDS[n] : String(n);
  }

  function lowNumberWord(n) {
    return capNumberWord(n).toLowerCase();
  }

  function joinOxford(arr) {
    if (!arr.length) return '';
    if (arr.length === 1) return arr[0];
    if (arr.length === 2) return `${arr[0]} and ${arr[1]}`;
    return `${arr.slice(0, -1).join(', ')} and ${arr[arr.length - 1]}`;
  }

  function wrapSvgText(text, maxChars, maxLines = 4) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [''];
    const lines = [];
    let cur = '';
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (next.length <= maxChars || !cur) {
        cur = next;
      } else {
        lines.push(cur);
        cur = w;
        if (lines.length === maxLines - 1) {
          // Put remaining words on the last line and clamp
          const restIdx = words.indexOf(w);
          const rest = words.slice(restIdx).join(' ');
          lines.push(rest.length > maxChars ? rest.slice(0, maxChars - 1).trimEnd() + '…' : rest);
          return lines;
        }
      }
    }
    if (cur) lines.push(cur.length > maxChars ? cur.slice(0, maxChars - 1).trimEnd() + '…' : cur);
    return lines.slice(0, maxLines);
  }

  function fmtFullWeekTitle(startYmd, endYmd, withYear = false) {
    const [sy, sm, sd] = startYmd.split('-').map(Number);
    const [ey, em, ed] = endYmd.split('-').map(Number);
    const sMo = new Date(Date.UTC(sy, sm - 1, 1)).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
    const eMo = new Date(Date.UTC(ey, em - 1, 1)).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
    const range = sy === ey && sm === em ? `${sMo} ${sd}–${ed}` : `${sMo} ${sd}–${eMo} ${ed}`;
    return withYear ? `${range}, ${ey}` : range;
  }

  function formatCompactDates(sortedYmds) {
    if (!sortedYmds.length) return '—';
    const runs = [];
    for (const d of sortedYmds) {
      const last = runs[runs.length - 1];
      if (last && shiftDateYmd(last.end, 1) === d) {
        last.end = d;
      } else {
        runs.push({ start: d, end: d });
      }
    }
    let prevMo = '';
    return runs
      .map((r) => {
        const sMo = r.start.slice(0, 7);
        const eMo = r.end.slice(0, 7);
        const sd = Number(r.start.slice(8, 10));
        const ed = Number(r.end.slice(8, 10));
        const sLabel = sMo === prevMo ? String(sd) : fmtDateShort(r.start);
        prevMo = eMo;
        if (r.start === r.end) return sLabel;
        return sMo === eMo ? `${sLabel}–${ed}` : `${fmtDateShort(r.start)}–${fmtDateShort(r.end)}`;
      })
      .join(', ');
  }

  function buildTruckReasonText(offCells, incById) {
    const byInc = new Map();
    for (const c of offCells) {
      const key = c.incidentId || `${c.party}|${c.reasonName}`;
      const cur = byInc.get(key) || { inc: c.incidentId ? incById.get(c.incidentId) : null, party: c.party, reasonName: c.reasonName, days: 0 };
      cur.days += c.hoursLost ? c.hoursLost / 24 : 1;
      byInc.set(key, cur);
    }
    const entries = [...byInc.values()].sort((a, b) => b.days - a.days);
    if (entries.length === 1) {
      const e = entries[0];
      const cleanNote = (e.inc?.note || '').replace(/\[Sheet:[^\]]*\]/gi, '').replace(/\s+/g, ' ').trim();
      if (cleanNote) return cleanNote.length > 74 ? cleanNote.slice(0, 73).trimEnd() + '…' : cleanNote;
      if (e.party === 'Home time') return 'Home time';
      return e.reasonName || e.party;
    }
    const parts = entries.slice(0, 3).map((e) => {
      const noun = REPORT_CAUSE_META[e.party]?.shortNoun || `for ${e.party.toLowerCase()}`;
      return `${fmtDaysWord(e.days)} ${noun}`;
    });
    return parts.join(' and ');
  }

  function buildWeeklyReportModel(analytics, week, trucksData) {
    const elapsedDays = Math.max(1, week.elapsedDays || 7);
    const assignedTrucks = [];
    const inactiveWithOff = [];

    for (const t of trucksData?.trucks || []) {
      const wkCells = (t.weekCells || t.cells || []).filter(
        (c) => c.date >= week.startDate && c.date <= week.endDate
      );
      const elapsedCells = wkCells.filter((c) => !c.future);
      const activeElapsedDays = elapsedCells.filter((c) => c.active).length;
      const offCells = elapsedCells.filter((c) => Boolean(c.party)).sort((a, b) => a.date.localeCompare(b.date));
      const daysOff = Math.round(offCells.reduce((a, c) => a + (c.hoursLost ? c.hoursLost / 24 : 1), 0) * 10) / 10;
      const incById = new Map((t.weekIncidents || t.incidents || []).map((i) => [i.id, i]));
      const needsUpdate = offCells.some((c) => c.incidentId && incById.get(c.incidentId)?.ongoing);

      const entry = {
        unit: t.unit,
        driver: t.driver || '',
        activeElapsedDays,
        daysOff,
        offDates: offCells.map((c) => c.date),
        datesLabel: formatCompactDates(offCells.map((c) => c.date)),
        reasonText: buildTruckReasonText(offCells, incById),
        needsUpdate,
        offCells,
      };

      if (activeElapsedDays > 0) {
        assignedTrucks.push(entry);
      } else if (daysOff > 0) {
        inactiveWithOff.push(entry);
      }
    }

    const assignedCount = assignedTrucks.length;
    const possibleTruckDays = assignedTrucks.reduce((a, t) => a + t.activeElapsedDays, 0);
    const assignedDaysOff = Math.round(assignedTrucks.reduce((a, t) => a + t.daysOff, 0) * 10) / 10;
    const workedTruckDays = Math.max(0, Math.round((possibleTruckDays - assignedDaysOff) * 10) / 10);
    const affectedAssigned = assignedTrucks
      .filter((t) => t.daysOff > 0)
      .sort((a, b) => b.daysOff - a.daysOff || a.unit.localeCompare(b.unit, undefined, { numeric: true }));
    const cleanAssignedCount = assignedCount - affectedAssigned.length;

    // Causes breakdown across assigned trucks (raw days off, equal-split across multi-tag incidents)
    const causeTotals = new Map();
    for (const t of affectedAssigned) {
      for (const c of t.offCells) {
        const wgt = c.hoursLost ? c.hoursLost / 24 : 1;
        const ps = incParties(c);
        const share = ps.length ? wgt / ps.length : wgt;
        for (const p of ps) {
          causeTotals.set(p, (causeTotals.get(p) || 0) + share);
        }
      }
    }
    const causes = [...causeTotals.entries()]
      .map(([party, days]) => ({
        party,
        label: REPORT_CAUSE_META[party]?.label || party,
        phrase: REPORT_CAUSE_META[party]?.phrase || party.toLowerCase(),
        color: REPORT_CAUSE_META[party]?.color || PARTY_COLORS[party] || '#64748b',
        days: Math.round(days * 10) / 10,
      }))
      .sort((a, b) => b.days - a.days);

    const inactiveDays = Math.round(inactiveWithOff.reduce((a, t) => a + t.daysOff, 0) * 10) / 10;
    const allDaysOff = Math.round((assignedDaysOff + inactiveDays) * 10) / 10;
    const allTrucksCount = assignedCount + inactiveWithOff.length;

    // Slide 2: Top 6 heavy-loss trucks in table, remaining in prose block
    const tableRows = affectedAssigned.slice(0, 6);
    const otherTrucks = affectedAssigned.slice(6);
    const otherDaysTotal = Math.round(otherTrucks.reduce((a, t) => a + t.daysOff, 0) * 10) / 10;

    return {
      week,
      today: analytics.today,
      elapsedDays,
      assignedCount,
      affectedCount: affectedAssigned.length,
      cleanAssignedCount,
      possibleTruckDays,
      workedTruckDays,
      assignedDaysOff,
      causes,
      inactiveWithOff,
      inactiveDays,
      allDaysOff,
      allTrucksCount,
      tableRows,
      otherTrucks,
      otherDaysTotal,
      rawUptimePct: possibleTruckDays > 0 ? Math.max(0, Math.round(((possibleTruckDays - assignedDaysOff) / possibleTruckDays) * 1000) / 10) : 100,
    };
  }

  function bukLogoSvg(rightX = 1224) {
    return `
      <text x="${rightX}" y="70" fill="#ffffff" font-family="Inter, Arial, Helvetica, sans-serif" font-size="42" font-weight="900" font-style="italic" text-anchor="end" letter-spacing="1">BUK</text>
      <text x="${rightX}" y="89" fill="#e2e8f0" font-family="Inter, Arial, Helvetica, sans-serif" font-size="11.5" font-weight="700" text-anchor="end" letter-spacing="2.2">TRANSPORTATION</text>
    `;
  }

  function buildSlide1Svg(m) {
    const FONT = 'Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Arial, sans-serif';
    const titleRange = fmtFullWeekTitle(m.week.startDate, m.week.endDate, false);
    const footerRange = fmtFullWeekTitle(m.week.startDate, m.week.endDate, true);
    const dayWord = m.elapsedDays === 7 ? 'seven days' : `${m.elapsedDays} day${m.elapsedDays === 1 ? '' : 's'}`;
    const subtitle =
      m.assignedCount > 0
        ? `${m.affectedCount} of the ${m.assignedCount} assigned trucks - ${fmtDaysWord(m.assignedDaysOff)} off, and the other ${m.cleanAssignedCount} worked all ${dayWord}`
        : 'No active fleet trucks recorded for this week';

    // Horizontal bar chart
    const bars = m.causes.slice(0, 6);
    const maxBarVal = Math.max(1, ...bars.map((b) => b.days));
    const chartLeft = 278;
    const chartWidth = 365;
    const chartTop = 264;
    const barH = bars.length > 5 ? 40 : 48;
    const barGap = bars.length > 5 ? 14 : 18;
    const chartBottom = chartTop + Math.max(1, bars.length) * (barH + barGap) + 8;

    const gridLines = [0, 0.25, 0.5, 0.75, 1]
      .map((frac) => {
        const gx = chartLeft + frac * chartWidth;
        return `<line x1="${gx.toFixed(1)}" y1="${chartTop - 10}" x2="${gx.toFixed(1)}" y2="${chartBottom}" stroke="${frac === 0 ? '#cbd5e1' : '#f1f5f9'}" stroke-width="${frac === 0 ? 1.5 : 1}"/>`;
      })
      .join('');

    const barsSvg = bars.length
      ? bars
          .map((b, i) => {
            const y = chartTop + i * (barH + barGap);
            const bw = Math.max(10, (b.days / maxBarVal) * chartWidth);
            return `
              <text x="${chartLeft - 14}" y="${(y + barH / 2 + 6).toFixed(1)}" fill="#0f2342" font-family="${FONT}" font-size="18.5" font-weight="700" text-anchor="end">${svgEsc(b.label)}</text>
              <rect x="${chartLeft}" y="${y}" width="${bw.toFixed(1)}" height="${barH}" rx="4" fill="${b.color}"/>
              <text x="${(chartLeft + bw + 10).toFixed(1)}" y="${(y + barH / 2 + 7).toFixed(1)}" fill="#0f2342" font-family="${FONT}" font-size="21" font-weight="800">${svgEsc(fmtNum(b.days))}</text>`;
          })
          .join('')
      : `<text x="${chartLeft}" y="${chartTop + 36}" fill="#64748b" font-family="${FONT}" font-size="20">Zero days off for assigned trucks this week.</text>`;

    // Right column top headline (Top 2 causes % share)
    const top1 = m.causes[0];
    const top2 = m.causes[1];
    let bigPctText = '100%';
    let bigDesc = 'All assigned trucks worked with zero off days this week.';
    if (m.assignedDaysOff > 0 && top1 && top2) {
      const comb = Math.round((top1.days + top2.days) * 10) / 10;
      const share = Math.round((comb / m.assignedDaysOff) * 100);
      bigPctText = `${share}%`;
      const cap1 = top1.phrase.charAt(0).toUpperCase() + top1.phrase.slice(1);
      bigDesc = `${cap1} and ${top2.phrase} accounted for ${fmtNum(comb)} of the ${fmtNum(m.assignedDaysOff)} days off.`;
    } else if (m.assignedDaysOff > 0 && top1) {
      const share = Math.round((top1.days / m.assignedDaysOff) * 100);
      bigPctText = `${share}%`;
      const cap1 = top1.phrase.charAt(0).toUpperCase() + top1.phrase.slice(1);
      bigDesc = `${cap1} accounted for ${fmtNum(top1.days)} of the ${fmtNum(m.assignedDaysOff)} days off.`;
    }
    const bigDescLines = wrapSvgText(bigDesc, 34, 3);

    // Right column secondary callout (Inactive trucks OR Fleet Uptime)
    let secHeading = '';
    let secBody = '';
    if (m.inactiveWithOff.length > 0) {
      secHeading = `Inactive trucks - ${fmtDaysWord(m.inactiveDays)}`;
      const parts = m.inactiveWithOff.slice(0, 4).map((t) => {
        const topP = t.offCells[0]?.party || '';
        const noun = REPORT_CAUSE_META[topP]?.shortNoun || 'off';
        return `truck ${t.unit} had ${fmtDaysWord(t.daysOff)} ${noun}`;
      });
      const listTxt = joinOxford(parts);
      secBody = `${listTxt.charAt(0).toUpperCase() + listTxt.slice(1)}. That brings the weekly total to ${fmtDaysWord(m.allDaysOff)} across all ${m.allTrucksCount} trucks.`;
    } else {
      secHeading = `Fleet uptime - ${m.week.availabilityPct !== null ? m.week.availabilityPct.toFixed(1) : m.rawUptimePct.toFixed(1)}%`;
      secBody = `${m.cleanAssignedCount} of ${m.assignedCount} assigned trucks ran all ${m.elapsedDays} day${m.elapsedDays === 1 ? '' : 's'} with zero off days (${fmtNum(m.workedTruckDays)} of ${fmtNum(m.possibleTruckDays)} truck-days).`;
    }
    const secBodyLines = wrapSvgText(secBody, 38, 4);

    return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <rect width="1280" height="720" fill="#ffffff"/>
      <rect width="1280" height="162" fill="#2347d1"/>
      <text x="56" y="70" fill="#ffffff" font-family="${FONT}" font-size="42" font-weight="800">Off days  -  ${svgEsc(titleRange)}</text>
      <text x="56" y="120" fill="#dbe7ff" font-family="${FONT}" font-size="22" font-weight="400">${svgEsc(subtitle)}</text>
      ${bukLogoSvg(1224)}

      <text x="56" y="226" fill="#0f2342" font-family="${FONT}" font-size="24" font-weight="800">Days off for assigned trucks</text>
      ${gridLines}
      ${barsSvg}

      <text x="760" y="282" fill="#2347d1" font-family="${FONT}" font-size="76" font-weight="800">${svgEsc(bigPctText)}</text>
      ${bigDescLines
        .map(
          (ln, i) =>
            `<text x="760" y="${334 + i * 31}" fill="#1f2937" font-family="${FONT}" font-size="22" font-weight="400">${svgEsc(ln)}</text>`
        )
        .join('')}

      <text x="760" y="458" fill="#15803d" font-family="${FONT}" font-size="24" font-weight="800">${svgEsc(secHeading)}</text>
      ${secBodyLines
        .map(
          (ln, i) =>
            `<text x="760" y="${498 + i * 28}" fill="#1f2937" font-family="${FONT}" font-size="20" font-weight="400">${svgEsc(ln)}</text>`
        )
        .join('')}

      <text x="56" y="662" fill="#475569" font-family="${FONT}" font-size="14.5">The ${m.assignedCount} assigned trucks worked ${svgEsc(fmtNum(m.workedTruckDays))} of ${svgEsc(fmtNum(m.possibleTruckDays))} possible truck-days.</text>
      <text x="56" y="694" fill="#64748b" font-family="${FONT}" font-size="14">BUK Transportation   /   Weekly off-days report   /   ${svgEsc(footerRange)}</text>
    </svg>`;
  }

  function buildSlide2Svg(m) {
    const FONT = 'Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Arial, sans-serif';
    const footerRange = fmtFullWeekTitle(m.week.startDate, m.week.endDate, true);

    // Build dynamic Slide 2 subtitle
    const fullWeek = m.tableRows.filter((t) => t.daysOff >= m.elapsedDays);
    const highOther = m.tableRows.filter((t) => t.daysOff < m.elapsedDays && t.daysOff >= 4);
    let subtitle = '';
    if (!m.tableRows.length) {
      subtitle = 'All assigned trucks worked the full week with zero off days';
    } else if (fullWeek.length && highOther.length) {
      const fUnits = joinOxford(fullWeek.map((t) => t.unit));
      const minD = Math.min(...highOther.map((t) => t.daysOff));
      const maxD = Math.max(...highOther.map((t) => t.daysOff));
      const rangeStr = minD === maxD ? `${fmtNum(minD)} days` : `${fmtNum(minD)} or ${fmtNum(maxD)} days`;
      subtitle = `${fullWeek.length === 1 ? 'Truck' : 'Trucks'} ${fUnits} spent the full week off, and ${lowNumberWord(highOther.length)} other truck${highOther.length === 1 ? '' : 's'} missed ${rangeStr}`;
    } else if (fullWeek.length) {
      const fUnits = joinOxford(fullWeek.map((t) => t.unit));
      subtitle = `${fullWeek.length === 1 ? 'Truck' : 'Trucks'} ${fUnits} spent the full week off`;
    } else {
      const top = m.tableRows[0];
      subtitle = `Truck ${top.unit} led the week with ${fmtDaysWord(top.daysOff)} off across ${m.affectedCount} affected truck${m.affectedCount === 1 ? '' : 's'}`;
    }

    // Table geometry
    const tx = 56;
    const ty = 186;
    const cols = [
      { key: 'truck', label: 'Truck', w: 102, align: 'left' },
      { key: 'days', label: 'Days off', w: 126, align: 'right' },
      { key: 'dates', label: 'Dates off', w: 174, align: 'left' },
      { key: 'reason', label: 'Reason for time off', w: 562, align: 'left' },
      { key: 'update', label: 'Update needed', w: 204, align: 'center' },
    ];
    const totalW = cols.reduce((a, c) => a + c.w, 0);
    const headH = 44;
    const rowH = 46;

    let colX = tx;
    const colXs = cols.map((c) => {
      const x = colX;
      colX += c.w;
      return x;
    });

    const headerCells = cols
      .map((c, i) => {
        const x = colXs[i];
        const anchor = c.align === 'right' ? 'end' : c.align === 'center' ? 'middle' : 'start';
        const textX = c.align === 'right' ? x + c.w - 14 : c.align === 'center' ? x + c.w / 2 : x + 14;
        return `
          <rect x="${x}" y="${ty}" width="${c.w}" height="${headH}" fill="#133466" stroke="#0f274d" stroke-width="1"/>
          <text x="${textX}" y="${ty + 28}" fill="#ffffff" font-family="${FONT}" font-size="16.5" font-weight="700" text-anchor="${anchor}">${svgEsc(c.label)}</text>`;
      })
      .join('');

    const bodyRows = m.tableRows
      .map((row, rIdx) => {
        const y = ty + headH + rIdx * rowH;
        const baseFill = rIdx % 2 === 0 ? '#f8fafc' : '#ffffff';
        const daysFill = '#f2ecff';
        const updFill = row.needsUpdate ? '#fef0d7' : baseFill;
        const reasonTrim = row.reasonText.length > 56 ? row.reasonText.slice(0, 55).trimEnd() + '…' : row.reasonText;
        return `
          <rect x="${colXs[0]}" y="${y}" width="${cols[0].w}" height="${rowH}" fill="${baseFill}" stroke="#dbe3ef" stroke-width="1"/>
          <text x="${colXs[0] + 14}" y="${y + 29}" fill="#133466" font-family="${FONT}" font-size="17" font-weight="800">${svgEsc(row.unit)}</text>

          <rect x="${colXs[1]}" y="${y}" width="${cols[1].w}" height="${rowH}" fill="${daysFill}" stroke="#dbe3ef" stroke-width="1"/>
          <text x="${colXs[1] + cols[1].w - 16}" y="${y + 29}" fill="#6d28d9" font-family="${FONT}" font-size="18" font-weight="800" text-anchor="end">${svgEsc(fmtNum(row.daysOff))}</text>

          <rect x="${colXs[2]}" y="${y}" width="${cols[2].w}" height="${rowH}" fill="${baseFill}" stroke="#dbe3ef" stroke-width="1"/>
          <text x="${colXs[2] + 14}" y="${y + 29}" fill="#1e293b" font-family="${FONT}" font-size="16.5">${svgEsc(row.datesLabel)}</text>

          <rect x="${colXs[3]}" y="${y}" width="${cols[3].w}" height="${rowH}" fill="${baseFill}" stroke="#dbe3ef" stroke-width="1"/>
          <text x="${colXs[3] + 14}" y="${y + 29}" fill="#1e293b" font-family="${FONT}" font-size="16.5">${svgEsc(reasonTrim)}</text>

          <rect x="${colXs[4]}" y="${y}" width="${cols[4].w}" height="${rowH}" fill="${updFill}" stroke="#dbe3ef" stroke-width="1"/>
          <text x="${colXs[4] + cols[4].w / 2}" y="${y + 29}" fill="${row.needsUpdate ? '#9a5200' : '#475569'}" font-family="${FONT}" font-size="16.5" font-weight="${row.needsUpdate ? '800' : '500'}" text-anchor="middle">${row.needsUpdate ? 'Yes' : '—'}</text>
        `;
      })
      .join('');

    const afterTableY = ty + headH + Math.max(1, m.tableRows.length) * rowH + 42;
    let othersSvg = '';
    if (m.otherTrucks.length > 0) {
      const heading = `${capNumberWord(m.otherTrucks.length)} other truck${m.otherTrucks.length === 1 ? '' : 's'} missed ${fmtDaysWord(m.otherDaysTotal)}`;
      const groups = new Map();
      for (const t of m.otherTrucks) {
        const k = fmtNum(t.daysOff);
        const list = groups.get(k) || [];
        list.push(t.unit);
        groups.set(k, list);
      }
      const sentences = [...groups.entries()].map(([dStr, units]) => {
        const dNum = Number(dStr);
        const uList = joinOxford(units);
        if (units.length === 1) {
          return `Truck ${uList} missed ${dNum === 1 ? 'one day' : `${lowNumberWord(dNum)} days`}.`;
        }
        return dNum === 1
          ? `Trucks ${uList} each missed one day.`
          : `Trucks ${uList} missed ${lowNumberWord(dNum)} each.`;
      });
      const bodyLines = wrapSvgText(sentences.join(' '), 92, 3);
      othersSvg = `
        <text x="56" y="${afterTableY}" fill="#6d28d9" font-family="${FONT}" font-size="23" font-weight="800">${svgEsc(heading)}</text>
        ${bodyLines
          .map(
            (ln, i) =>
              `<text x="56" y="${afterTableY + 34 + i * 28}" fill="#1e293b" font-family="${FONT}" font-size="18.5">${svgEsc(ln)}</text>`
          )
          .join('')}
      `;
    } else if (!m.tableRows.length) {
      othersSvg = `<text x="56" y="${ty + headH + 46}" fill="#475569" font-family="${FONT}" font-size="19">No trucks missed work during this week.</text>`;
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <rect width="1280" height="720" fill="#ffffff"/>
      <rect width="1280" height="162" fill="#742bd6"/>
      <text x="56" y="70" fill="#ffffff" font-family="${FONT}" font-size="42" font-weight="800">${m.assignedCount} trucks  -  ${svgEsc(fmtDaysWord(m.assignedDaysOff))} off</text>
      <text x="56" y="120" fill="#ede9fe" font-family="${FONT}" font-size="22" font-weight="400">${svgEsc(subtitle)}</text>
      ${bukLogoSvg(1224)}

      <rect x="${tx}" y="${ty}" width="${totalW}" height="${headH + m.tableRows.length * rowH}" fill="none" stroke="#133466" stroke-width="1.2"/>
      ${headerCells}
      ${bodyRows}
      ${othersSvg}

      <text x="56" y="694" fill="#64748b" font-family="${FONT}" font-size="14">BUK Transportation   /   Weekly off-days report   /   ${svgEsc(footerRange)}</text>
    </svg>`;
  }

  function downloadSvgAsPng(svgString, filename) {
    return new Promise((resolve, reject) => {
      const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 1600;
          canvas.height = 900;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          URL.revokeObjectURL(url);
          canvas.toBlob((pngBlob) => {
            if (!pngBlob) return reject(new Error('Could not generate PNG'));
            const a = document.createElement('a');
            const pngUrl = URL.createObjectURL(pngBlob);
            a.href = pngUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(pngUrl), 2000);
            resolve();
          }, 'image/png');
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  function printWeeklyReportSlides(slide1Svg, slide2Svg, title) {
    const win = window.open('', '_blank', 'width=1100,height=800');
    if (!win) {
      toast('Allow pop-ups to print or save as PDF', 'bad');
      return;
    }
    win.document.write(`<!doctype html><html><head><title>${esc(title)}</title><style>
      @page { size: landscape; margin: 8mm; }
      body { margin: 0; background: #fff; font-family: Inter, Arial, sans-serif; }
      .slide { width: 100%; page-break-after: always; display: flex; justify-content: center; align-items: center; }
      .slide:last-child { page-break-after: auto; }
      svg { width: 100%; height: auto; max-height: 96vh; display: block; }
    </style></head><body>
      <div class="slide">${slide1Svg}</div>
      <div class="slide">${slide2Svg}</div>
      <script>window.onload = function(){ setTimeout(function(){ window.print(); }, 250); };</script>
    </body></html>`);
    win.document.close();
  }

  function mountWeeklyPredictionChart(el, week, today) {
    if (!el || !week?.prediction) return;
    const pred = week.prediction;
    const pts = pred.points || [];
    if (!pts.length) {
      el.innerHTML = `<p class="mut" style="margin:0">No daily data for this week.</p>`;
      return;
    }

    const W = 760,
      H = 248,
      padL = 44,
      padR = 26,
      padT = 22,
      padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const n = pts.length;

    const peakVal = Math.max(
      8,
      ...pts.map((p) =>
        Math.max(
          p.actualDowntimePct ?? 0,
          p.actualMa7 ?? 0,
          p.forecastDowntimePct ?? 0,
          p.momentumDowntimePct ?? 0
        )
      )
    );
    const maxY = Math.min(100, Math.max(12, Math.ceil(peakVal / 5) * 5));
    const xOf = (idx) => padL + (idx / Math.max(1, n - 1)) * plotW;
    const yOf = (val) => padT + plotH - (Math.min(maxY, Math.max(0, val)) / maxY) * plotH;
    const stepW = plotW / Math.max(1, n - 1);

    const indexed = pts.map((p, idx) => ({ ...p, idx }));
    const actualPts = indexed.filter((p) => !p.future && p.actualDowntimePct !== null);
    const maPts = indexed.filter((p) => !p.future && p.actualMa7 !== null);
    const forecastPts = indexed.filter((p) => p.forecastDowntimePct !== null);
    const momPts = indexed.filter((p) => p.momentumDowntimePct !== null);

    const buildPath = (arr, fn) =>
      arr.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.idx).toFixed(1)},${yOf(fn(p)).toFixed(1)}`).join(' ');

    const actualPath = actualPts.length ? buildPath(actualPts, (p) => p.actualDowntimePct) : '';
    const maPath = maPts.length ? buildPath(maPts, (p) => p.actualMa7) : '';

    // In 'live' mode, connect the forecast line from the last actual point and momentum from the last 7d MA point
    const lastActual = actualPts.length ? actualPts[actualPts.length - 1] : null;
    const lastMa = maPts.length ? maPts[maPts.length - 1] : null;

    const forecastPath =
      forecastPts.length === 0
        ? ''
        : pred.mode === 'live' && lastActual
        ? [
            `M${xOf(lastActual.idx).toFixed(1)},${yOf(lastActual.actualDowntimePct).toFixed(1)}`,
            ...forecastPts.map((p) => `L${xOf(p.idx).toFixed(1)},${yOf(p.forecastDowntimePct).toFixed(1)}`),
          ].join(' ')
        : buildPath(forecastPts, (p) => p.forecastDowntimePct);

    const momentumPath =
      momPts.length === 0
        ? ''
        : pred.mode === 'live' && lastMa
        ? [
            `M${xOf(lastMa.idx).toFixed(1)},${yOf(lastMa.actualMa7).toFixed(1)}`,
            ...momPts.map((p) => `L${xOf(p.idx).toFixed(1)},${yOf(p.momentumDowntimePct).toFixed(1)}`),
          ].join(' ')
        : buildPath(momPts, (p) => p.momentumDowntimePct);

    const lastMom = momPts.length ? momPts[momPts.length - 1] : null;
    const lastFrc = forecastPts.length ? forecastPts[forecastPts.length - 1] : null;
    const todayIdx = indexed.findIndex((p) => p.date === today);
    const showTodayLine = pred.mode === 'live' && todayIdx >= 0;

    const yTicks = [0, Math.round(maxY / 2), maxY];
    const targetY = yOf(8);

    el.innerHTML = `
      <svg class="od-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Weekly actual versus forecast and momentum downtime chart">
        ${yTicks
          .map(
            (t) => `
          <line x1="${padL}" y1="${yOf(t).toFixed(1)}" x2="${W - padR}" y2="${yOf(t).toFixed(1)}" stroke="var(--line-soft)" stroke-width="1"/>
          <text x="${padL - 8}" y="${(yOf(t) + 4).toFixed(1)}" fill="var(--mut)" font-size="11" text-anchor="end">${t}%</text>`
          )
          .join('')}
        ${
          showTodayLine
            ? `<line x1="${xOf(todayIdx).toFixed(1)}" y1="${padT}" x2="${xOf(todayIdx).toFixed(1)}" y2="${padT + plotH}" stroke="var(--line)" stroke-width="1" stroke-dasharray="3 3"/>
               <text x="${xOf(todayIdx).toFixed(1)}" y="${padT - 6}" fill="var(--mut)" font-size="10.5" text-anchor="middle">Today</text>`
            : ''
        }
        <line x1="${padL}" y1="${targetY.toFixed(1)}" x2="${W - padR}" y2="${targetY.toFixed(1)}" stroke="var(--ok)" stroke-width="1.5" stroke-dasharray="5 4"/>
        <text x="${W - padR - 4}" y="${(targetY - 5).toFixed(1)}" fill="var(--ok)" font-size="10.5" text-anchor="end">8% target</text>

        ${actualPath ? `<path d="${actualPath}" fill="none" stroke="var(--acc)" stroke-width="2.4" stroke-linejoin="round"/>` : ''}
        ${maPath ? `<path d="${maPath}" fill="none" stroke="var(--ink)" stroke-opacity="0.72" stroke-width="1.8" stroke-linejoin="round"/>` : ''}
        ${forecastPath ? `<path d="${forecastPath}" fill="none" stroke="var(--pur)" stroke-width="2.2" stroke-dasharray="6 4" stroke-linejoin="round"/>` : ''}
        ${momentumPath ? `<path d="${momentumPath}" fill="none" stroke="var(--warn)" stroke-width="2.2" stroke-dasharray="5 3" stroke-linejoin="round"/>` : ''}

        ${actualPts
          .map(
            (p) =>
              `<circle cx="${xOf(p.idx).toFixed(1)}" cy="${yOf(p.actualDowntimePct).toFixed(1)}" r="3.4" fill="var(--acc)" pointer-events="none"/>`
          )
          .join('')}
        ${forecastPts
          .map(
            (p) =>
              `<circle cx="${xOf(p.idx).toFixed(1)}" cy="${yOf(p.forecastDowntimePct).toFixed(1)}" r="3" fill="var(--s1)" stroke="var(--pur)" stroke-width="1.8" pointer-events="none"/>`
          )
          .join('')}
        ${
          lastMom
            ? `<circle cx="${xOf(lastMom.idx).toFixed(1)}" cy="${yOf(lastMom.momentumDowntimePct).toFixed(1)}" r="3.5" fill="var(--warn)" pointer-events="none"/>
               <text x="${(xOf(lastMom.idx) - 4).toFixed(1)}" y="${(yOf(lastMom.momentumDowntimePct) < padT + 18 ? yOf(lastMom.momentumDowntimePct) + 14 : yOf(lastMom.momentumDowntimePct) - 7).toFixed(1)}" fill="var(--warn)" font-size="10.5" font-weight="600" text-anchor="end">${lastMom.momentumDowntimePct.toFixed(1)}%</text>`
            : ''
        }
        ${
          lastFrc && (!lastMom || Math.abs(yOf(lastFrc.forecastDowntimePct) - yOf(lastMom.momentumDowntimePct)) > 16)
            ? `<text x="${(xOf(lastFrc.idx) - 4).toFixed(1)}" y="${(yOf(lastFrc.forecastDowntimePct) < padT + 18 ? yOf(lastFrc.forecastDowntimePct) + 14 : yOf(lastFrc.forecastDowntimePct) - 7).toFixed(1)}" fill="var(--pur)" font-size="10.5" font-weight="600" text-anchor="end">${lastFrc.forecastDowntimePct.toFixed(1)}%</text>`
            : ''
        }

        ${indexed
          .map(
            (p) =>
              `<text x="${xOf(p.idx).toFixed(1)}" y="${H - 10}" fill="${p.date === today ? 'var(--ink)' : 'var(--mut)'}" font-weight="${p.date === today ? '700' : '400'}" font-size="11" text-anchor="middle">${esc(fmtWeekdayShort(p.date))} ${p.date.slice(8).replace(/^0/, '')}</text>`
          )
          .join('')}

        ${indexed
          .map(
            (p) =>
              `<rect x="${Math.max(padL, xOf(p.idx) - stepW / 2).toFixed(1)}" y="${padT}" width="${Math.max(18, stepW).toFixed(1)}" height="${plotH}" fill="transparent" data-wpt-idx="${p.idx}" style="cursor:pointer"/>`
          )
          .join('')}
      </svg>`;

    el.querySelectorAll('[data-wpt-idx]').forEach((rect) => {
      const p = indexed[Number(rect.dataset.wptIdx)];
      rect.addEventListener('mousemove', (ev) => {
        const lines = [`<strong>${esc(fmtWeekdayDate(p.date))}</strong>${p.future ? ' <span class="mut">(Upcoming)</span>' : ''}`];
        if (!p.future && p.actualDowntimePct !== null) {
          lines.push(
            `Actual: <strong style="color:var(--acc)">${p.actualDowntimePct.toFixed(1)}%</strong> (${(100 - p.actualDowntimePct).toFixed(1)}% uptime · ${fmtDays(p.actualLost)} / ${p.activeTrucks})`
          );
          if (p.actualMa7 !== null) lines.push(`7-day MA: ${p.actualMa7.toFixed(1)}%`);
        }
        if (p.forecastDowntimePct !== null) {
          const fParts = [];
          if (p.forecastScheduledLost > 0) fParts.push(`${fmtDays(p.forecastScheduledLost)} sched`);
          if (p.forecastOngoingLost > 0) fParts.push(`${fmtDays(p.forecastOngoingLost)} still off`);
          if (p.forecastUnplannedLost > 0) fParts.push(`${fmtDays(p.forecastUnplannedLost)} est.`);
          const fBreak = fParts.length ? ` (${fParts.join(' + ')})` : '';
          lines.push(
            `Forecast: <strong style="color:var(--pur)">${p.forecastDowntimePct.toFixed(1)}%</strong> (${(100 - p.forecastDowntimePct).toFixed(1)}% uptime · ${fmtDays(p.forecastLost)}${fBreak})`
          );
        }
        if (p.momentumDowntimePct !== null) {
          lines.push(
            `Momentum: <strong style="color:var(--warn)">${p.momentumDowntimePct.toFixed(1)}%</strong> (${(100 - p.momentumDowntimePct).toFixed(1)}% uptime)`
          );
        }
        if (!p.future && p.actualDowntimePct !== null && p.forecastDowntimePct !== null) {
          const diff = p.forecastDowntimePct - p.actualDowntimePct;
          lines.push(`<span class="mut">Forecast diff: ${diff > 0 ? '+' : ''}${diff.toFixed(1)} pts</span>`);
        }
        showTip(ev, lines.join('<br>'));
      });
      rect.addEventListener('mouseleave', hideTip);
    });
  }

  function openWeeklyGraphDrawer(analytics, initialWeek) {
    let activeWeek = initialWeek;

    const renderDrawer = () => {
      const pred = activeWeek.prediction || {
        mode: 'backtest',
        anchorDate: '',
        slopePerDay: null,
        actualUptimePct: activeWeek.availabilityPct,
        forecastUptimePct: null,
        forecastRemainingUptimePct: null,
        momentumUptimePct: null,
        forecastErrorPct: null,
        momentumErrorPct: null,
        points: [],
      };
      const isBacktest = pred.mode === 'backtest';
      const isLive = pred.mode === 'live';

      const modeBadge = isBacktest
        ? `<span class="pill">Completed · Backtest</span>`
        : isLive
        ? `<span class="pill" style="background:var(--accbg);color:var(--acc)">In progress · Live projection</span>`
        : `<span class="pill">Upcoming · Forecast</span>`;

      const modeSub = isBacktest
        ? `Comparing real Mon–Sun downtime against what Forecast & Momentum predicted entering the week (as of ${fmtWeekdayDate(pred.anchorDate)}).`
        : isLive
        ? `Actual downtime through ${fmtDateShort(analytics.today)}, plus live Forecast (scheduled + still off + baseline) and Momentum through ${fmtWeekdayDate(activeWeek.endDate)}.`
        : `Projected Mon–Sun downtime using scheduled incidents, ongoing carry-forward, recent baseline, and current momentum (as of ${fmtDateShort(pred.anchorDate)}).`;

      const fmtErr = (err) => {
        if (err === null || err === undefined) return 'Need prior week data';
        const abs = Math.abs(err);
        const col = abs <= 2 ? 'var(--ok)' : abs <= 5 ? 'var(--warn)' : 'var(--bad)';
        return `<span style="color:${col};font-weight:600">${err > 0 ? '+' : ''}${err.toFixed(1)} pts vs actual</span>`;
      };

      const pts = pred.points || [];
      const hasAnyPrediction = pts.some((p) => p.forecastDowntimePct !== null || p.momentumDowntimePct !== null);

      openDrawer('weekly_graph', 900);
      const dr = document.getElementById('odDrawer');
      dr.innerHTML = `
        <div class="od-drawer-head">
          <div>
            <h2>Actual vs Prediction — ${esc(activeWeek.label)}</h2>
          </div>
          <button type="button" class="sm" id="odWgClose" aria-label="Close">✕</button>
        </div>
        <div class="od-drawer-body" style="gap:16px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <div class="od-wk-picker" role="tablist" aria-label="Switch week">
              ${(analytics.weeks || [])
                .map(
                  (wk) => `
                <button type="button" role="tab" aria-selected="${wk.index === activeWeek.index ? 'true' : 'false'}"
                  class="od-wk-pick-btn ${wk.index === activeWeek.index ? 'on' : ''}" data-wg-pick="${wk.index}">
                  ${wk.status === 'in_progress' ? `<span class="od-wk-live-dot"></span>` : ''}
                  W${wk.index} (${esc(fmtWeekRangeShort(wk.startDate, wk.endDate))})
                </button>`
                )
                .join('')}
            </div>
            ${modeBadge}
          </div>

          <p class="mut" style="margin:0;font-size:13px">${esc(modeSub)}</p>

          <div class="od-ov-wk-kpis" style="grid-template-columns:repeat(3,minmax(0,1fr));margin-bottom:0">
            <div class="od-ov-wk-tile">
              <div class="od-ov-wk-k">${isLive ? 'Actual So Far' : 'Actual Week Uptime'}</div>
              <div class="od-ov-wk-v" style="color:${uptimeColor(pred.actualUptimePct)}">
                ${pred.actualUptimePct !== null ? `${pred.actualUptimePct.toFixed(1)}%` : '—'}
              </div>
              <div class="od-ov-wk-sub">
                ${activeWeek.downtimePct !== null ? `${activeWeek.downtimePct.toFixed(1)}% downtime · ${fmtDays(activeWeek.adjustedLostDays)} billable` : 'No elapsed days yet'}
              </div>
            </div>

            <div class="od-ov-wk-tile">
              <div class="od-ov-wk-k">${isBacktest ? 'Pre-Week Forecast' : 'Forecast Week Uptime'}</div>
              <div class="od-ov-wk-v" style="color:${pred.forecastUptimePct !== null ? uptimeColor(pred.forecastUptimePct) : 'var(--mut)'}">
                ${pred.forecastUptimePct !== null ? `${pred.forecastUptimePct.toFixed(1)}%` : '—'}
              </div>
              <div class="od-ov-wk-sub">
                ${
                  isBacktest
                    ? fmtErr(pred.forecastErrorPct)
                    : isLive && pred.forecastRemainingUptimePct !== null
                    ? `Remaining days: <strong>${pred.forecastRemainingUptimePct.toFixed(1)}%</strong>`
                    : pred.forecastUptimePct !== null
                    ? 'Hybrid (scheduled + still off + baseline)'
                    : 'Need prior week fleet data'
                }
              </div>
            </div>

            <div class="od-ov-wk-tile">
              <div class="od-ov-wk-k">${isBacktest ? 'Pre-Week Momentum' : 'Momentum Week Uptime'}</div>
              <div class="od-ov-wk-v" style="color:${pred.momentumUptimePct !== null ? uptimeColor(pred.momentumUptimePct) : 'var(--mut)'}">
                ${pred.momentumUptimePct !== null ? `${pred.momentumUptimePct.toFixed(1)}%` : '—'}
              </div>
              <div class="od-ov-wk-sub">
                ${
                  isBacktest
                    ? fmtErr(pred.momentumErrorPct)
                    : pred.slopePerDay !== null
                    ? `7d MA slope: ${pred.slopePerDay > 0 ? '+' : ''}${pred.slopePerDay.toFixed(2)}%/d`
                    : 'Need 13+ days of prior data'
                }
              </div>
            </div>
          </div>

          <div class="od-card" style="padding:16px 18px">
            <div class="od-card-head" style="margin-bottom:10px">
              <h3 class="od-card-title">Daily Downtime % — Mon to Sun</h3>
              <div class="od-hm-legend">
                <span><span style="display:inline-block;width:14px;height:2px;background:var(--acc);vertical-align:middle;margin-right:4px"></span>Actual %</span>
                <span><span style="display:inline-block;width:14px;height:2px;background:var(--ink);vertical-align:middle;margin-right:4px"></span>7d MA</span>
                <span><span style="display:inline-block;width:14px;border-top:2px dashed var(--pur);vertical-align:middle;margin-right:4px"></span>Forecast</span>
                <span><span style="display:inline-block;width:14px;border-top:2px dashed var(--warn);vertical-align:middle;margin-right:4px"></span>Momentum</span>
                <span><span style="display:inline-block;width:14px;border-top:2px dashed var(--ok);vertical-align:middle;margin-right:4px"></span>8% Target</span>
              </div>
            </div>
            <div class="od-chart-box" id="odWgChart"></div>
            ${
              !hasAnyPrediction
                ? `<p class="mut" style="margin:10px 0 0;font-size:12.5px">Not enough prior fleet history before ${esc(fmtDateShort(activeWeek.startDate))} to build a pre-week prediction.</p>`
                : ''
            }
          </div>

          <div class="od-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Day</th>
                  <th class="num">Trucks</th>
                  <th class="num">Actual Downtime</th>
                  <th class="num">Forecast Downtime</th>
                  <th class="num">Momentum Downtime</th>
                  <th class="num">${isBacktest ? 'Forecast Diff' : 'Status'}</th>
                </tr>
              </thead>
              <tbody>
                ${pts
                  .map((p) => {
                    const diff =
                      !p.future && p.actualDowntimePct !== null && p.forecastDowntimePct !== null
                        ? p.forecastDowntimePct - p.actualDowntimePct
                        : null;
                    const diffCol =
                      diff === null
                        ? 'var(--mut)'
                        : Math.abs(diff) <= 3
                        ? 'var(--ok)'
                        : Math.abs(diff) <= 7
                        ? 'var(--warn)'
                        : 'var(--bad)';
                    return `
                    <tr>
                      <td><strong>${esc(fmtWeekdayDate(p.date))}</strong>${p.date === analytics.today ? ' <span class="pill" style="font-size:10px;padding:1px 6px;background:var(--accbg);color:var(--acc)">Today</span>' : ''}</td>
                      <td class="num">${p.activeTrucks}</td>
                      <td class="num">${!p.future && p.actualDowntimePct !== null ? `<strong>${p.actualDowntimePct.toFixed(1)}%</strong> <span class="mut">(${fmtDays(p.actualLost)})</span>` : '—'}</td>
                      <td class="num" style="color:var(--pur)">${p.forecastDowntimePct !== null ? `<strong>${p.forecastDowntimePct.toFixed(1)}%</strong> <span class="mut">(${fmtDays(p.forecastLost)})</span>` : '—'}</td>
                      <td class="num" style="color:var(--warn)">${p.momentumDowntimePct !== null ? `<strong>${p.momentumDowntimePct.toFixed(1)}%</strong>` : '—'}</td>
                      <td class="num" style="color:${diffCol}">${
                        isBacktest
                          ? diff !== null
                            ? `${diff > 0 ? '+' : ''}${diff.toFixed(1)} pts`
                            : '—'
                          : p.future
                          ? '<span class="mut">Projected</span>'
                          : '<span class="mut">Actual</span>'
                      }</td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
        <div class="od-drawer-foot">
          <span class="mut" style="font-size:12.5px">Forecast Diff = Predicted Downtime % − Actual Downtime %</span>
          <button type="button" class="pri" id="odWgClose2">Close</button>
        </div>`;

      mountWeeklyPredictionChart(document.getElementById('odWgChart'), activeWeek, analytics.today);

      document.getElementById('odWgClose')?.addEventListener('click', closeDrawer);
      document.getElementById('odWgClose2')?.addEventListener('click', closeDrawer);
      dr.querySelectorAll('[data-wg-pick]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const next = (analytics.weeks || []).find((x) => x.index === Number(btn.dataset.wgPick));
          if (next) {
            activeWeek = next;
            state.selectedWeek = next.index;
            renderDrawer();
          }
        });
      });
    };

    renderDrawer();
  }

  function openWeeklyReportDrawer(analytics, week, trucksData) {
    const model = buildWeeklyReportModel(analytics, week, trucksData);
    const slide1Svg = buildSlide1Svg(model);
    const slide2Svg = buildSlide2Svg(model);
    const slug = `${week.startDate}_to_${week.endDate}`;

    openDrawer('weekly_report', 980);
    const dr = document.getElementById('odDrawer');
    dr.innerHTML = `
      <div class="od-drawer-head">
        <h2>Weekly Off-Days Report — ${esc(week.label)}</h2>
        <button type="button" class="sm" id="odRepClose" aria-label="Close">✕</button>
      </div>
      <div class="od-drawer-body">
        <div class="od-report-stack">
          <div>
            <div class="od-slide-bar">
              <strong>Slide 1 · Causes Breakdown &amp; Summary</strong>
              <button type="button" class="sm pri" id="odRepDl1">Download Slide 1 (PNG)</button>
            </div>
            <div class="od-slide-frame">${slide1Svg}</div>
          </div>

          <div>
            <div class="od-slide-bar">
              <strong>Slide 2 · Truck-by-Truck Off Days Table</strong>
              <button type="button" class="sm pri" id="odRepDl2">Download Slide 2 (PNG)</button>
            </div>
            <div class="od-slide-frame">${slide2Svg}</div>
          </div>
        </div>
      </div>
      <div class="od-drawer-foot">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" id="odRepCopy">Copy text</button>
          <button type="button" id="odRepPrint">Print / Save PDF</button>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" id="odRepClose2">Close</button>
          <button type="button" class="pri" id="odRepDlBoth">Download Both PNGs</button>
        </div>
      </div>`;

    document.getElementById('odRepClose')?.addEventListener('click', closeDrawer);
    document.getElementById('odRepClose2')?.addEventListener('click', closeDrawer);
    document.getElementById('odRepCopy')?.addEventListener('click', (ev) => {
      copyText(week.copyReportText, ev.currentTarget);
    });
    document.getElementById('odRepPrint')?.addEventListener('click', () => {
      printWeeklyReportSlides(slide1Svg, slide2Svg, `Off Days Report ${week.startDate} to ${week.endDate}`);
    });
    document.getElementById('odRepDl1')?.addEventListener('click', async () => {
      try {
        await downloadSvgAsPng(slide1Svg, `offdays-report-slide1-${slug}.png`);
        toast('Downloaded Slide 1 PNG');
      } catch (err) {
        toast(err.message || 'Download failed', 'bad');
      }
    });
    document.getElementById('odRepDl2')?.addEventListener('click', async () => {
      try {
        await downloadSvgAsPng(slide2Svg, `offdays-report-slide2-${slug}.png`);
        toast('Downloaded Slide 2 PNG');
      } catch (err) {
        toast(err.message || 'Download failed', 'bad');
      }
    });
    document.getElementById('odRepDlBoth')?.addEventListener('click', async () => {
      try {
        await downloadSvgAsPng(slide1Svg, `offdays-report-slide1-${slug}.png`);
        await new Promise((r) => setTimeout(r, 250));
        await downloadSvgAsPng(slide2Svg, `offdays-report-slide2-${slug}.png`);
        toast('Downloaded both report slides');
      } catch (err) {
        toast(err.message || 'Download failed', 'bad');
      }
    });
  }

  // ───────────────────────── TAB 5: AI LOAD AUDIT (STANDALONE MATRIX) ─────────────────────────
  function fmtHoursCompact(hours, timeKnown = true) {
    if (hours === null || hours === undefined) return '';
    if (!timeKnown) {
      const d = Math.max(1, Math.round(hours / 24));
      return `~${d}d`;
    }
    const h = Math.round(hours * 10) / 10;
    if (h >= 24) {
      const d = Math.floor(h / 24);
      const rem = Math.round((h - d * 24) * 10) / 10;
      return rem > 0 ? `${d}d${Math.round(rem)}h` : `${d}d`;
    }
    return `${Number.isInteger(h) ? h : h.toFixed(1)}h`;
  }

  function fmtLoadStamp(date, time) {
    if (!date) return '—';
    return time ? `${fmtDateShort(date)} ${time}` : `${fmtDateShort(date)} (no time)`;
  }

  const AI_PREFS_KEY = 'od_ai_audit_prefs_v2';

  function loadAiAuditPrefs() {
    try {
      const raw = localStorage.getItem(AI_PREFS_KEY);
      if (raw) return JSON.parse(raw);
      // Migrate v1 prefs while upgrading default maxGapHours from 6 -> 8
      const v1 = localStorage.getItem('od_ai_audit_prefs_v1');
      if (!v1) return null;
      const parsed = JSON.parse(v1);
      return { ...parsed, maxGapHours: parsed.maxGapHours === 6 ? 8 : parsed.maxGapHours || 8 };
    } catch {
      return null;
    }
  }

  function saveAiAuditPrefs() {
    try {
      const ai = state.aiAudit;
      localStorage.setItem(
        AI_PREFS_KEY,
        JSON.stringify({
          selectedChatIds: ai.selectedChatIds,
          fromDate: ai.fromDate,
          toDate: ai.toDate,
          maxGapHours: ai.maxGapHours,
          aiEngine: ai.aiEngine,
          scanFullChat: ai.scanFullChat,
          enableOcr: ai.enableOcr,
        })
      );
    } catch {}
  }

  function getProposalDraft(p) {
    const ai = state.aiAudit;
    if (!ai.proposalDrafts[p.id]) {
      ai.proposalDrafts[p.id] = {
        unit: p.unit || '',
        driver: p.driver || '',
        startDate: p.startDate || '',
        endDate: p.endDate || p.startDate || '',
        hoursLost: p.hoursLost != null ? String(p.hoursLost) : '',
        parties: Array.isArray(p.parties) && p.parties.length ? p.parties.slice() : ['Dispatch'],
        reasonId: p.reasonId || '',
        loadNo: p.loadNo || '',
        note: p.note || '',
      };
    }
    return ai.proposalDrafts[p.id];
  }

  async function loadSavedAiAudit(container, opts = {}) {
    const ai = state.aiAudit;
    const savedTrucks = ai.groups?.savedTrucks || [];
    if (!savedTrucks.length) return false;

    const savedIdSet = new Set(savedTrucks.map((t) => t.chatId));
    const requestedIds = Array.isArray(opts.chatIds) ? opts.chatIds : ai.selectedChatIds;
    const matchedSavedIds = opts.allSaved
      ? [...savedIdSet]
      : (requestedIds || []).filter((id) => savedIdSet.has(id));

    if (!matchedSavedIds.length) return false;

    const qs = new URLSearchParams({
      chatIds: matchedSavedIds.join(','),
      fromDate: ai.fromDate,
      toDate: ai.toDate,
      maxGapHours: String(ai.maxGapHours || 8),
    });

    try {
      const out = await api(`/offdays/ai-audit/saved?${qs.toString()}`);
      if (out && out.trucks && out.trucks.length) {
        ai.result = out;
        if (out.summary.flaggedGaps === 0 && out.summary.overnightTransitions > 0) {
          ai.gapFilter = 'flagged_overnight';
        } else if (out.summary.flaggedGaps === 0 && out.summary.overnightTransitions === 0) {
          ai.gapFilter = 'all';
        } else {
          ai.gapFilter = 'flagged';
        }
        return true;
      }
    } catch {}
    return false;
  }

  async function refreshAiAuditResult() {
    const ai = state.aiAudit;
    if (!ai.result || !ai.fromDate || !ai.toDate) return false;
    const chatIds = [
      ...new Set(
        (ai.result.trucks || [])
          .map((t) => t.chatId)
          .filter(Boolean)
      ),
    ];
    const targetIds = chatIds.length ? chatIds : ai.selectedChatIds || [];
    if (!targetIds.length) return false;

    const qs = new URLSearchParams({
      chatIds: targetIds.join(','),
      fromDate: ai.fromDate,
      toDate: ai.toDate,
      maxGapHours: String(ai.maxGapHours || 8),
    });

    try {
      const out = await api(`/offdays/ai-audit/saved?${qs.toString()}`);
      if (out && Array.isArray(out.trucks) && out.trucks.length) {
        // Preserve full-chat proposals & chatSummary from current session while updating matrix + logged status
        const prevProposals = ai.result?.proposals;
        const prevChatSummary = ai.result?.chatSummary;
        const prevLocalAi = ai.result?.localAi;
        const prevEngine = ai.result?.aiEngineUsed;
        if (Array.isArray(prevProposals) && prevProposals.length) {
          out.proposals = prevProposals;
          out.chatSummary = prevChatSummary;
        }
        if (prevLocalAi) out.localAi = prevLocalAi;
        if (prevEngine) out.aiEngineUsed = prevEngine;
        ai.result = out;
        return true;
      }
    } catch {}
    return false;
  }

  async function loadStoredProposals() {
    const ai = state.aiAudit;
    const qs = new URLSearchParams();
    if (ai.selectedChatIds?.length) qs.set('chatIds', ai.selectedChatIds.join(','));
    if (ai.fromDate) qs.set('fromDate', ai.fromDate);
    if (ai.toDate) qs.set('toDate', ai.toDate);
    try {
      const out = await api(`/offdays/ai-audit/proposals?${qs.toString()}`);
      if (out && Array.isArray(out.proposals)) {
        ai.storedProposals = out.proposals;
        if (ai.result) ai.result.proposals = out.proposals;
        return out.proposals;
      }
    } catch {}
    return [];
  }

  async function renderAiAudit(container, opts = {}) {
    if (!state.bootstrap) {
      try {
        await loadBootstrap();
      } catch {}
    }
    const ai = state.aiAudit;
    const today = state.bootstrap?.today || new Date().toISOString().slice(0, 10);

    // Restore last used groups & date range from localStorage
    if (!ai.fromDate || !ai.toDate) {
      const prefs = loadAiAuditPrefs();
      if (prefs?.fromDate && prefs?.toDate) {
        ai.fromDate = prefs.fromDate;
        ai.toDate = prefs.toDate;
        if (Array.isArray(prefs.selectedChatIds) && prefs.selectedChatIds.length) {
          ai.selectedChatIds = prefs.selectedChatIds;
        } else if (prefs.chatId) {
          ai.selectedChatIds = [prefs.chatId];
        }
        if (Number(prefs.maxGapHours) >= 1) ai.maxGapHours = Number(prefs.maxGapHours);
        if (typeof prefs.enableOcr === 'boolean') ai.enableOcr = prefs.enableOcr;
      } else {
        ai.toDate = today;
        ai.fromDate = shiftDateYmd(today, -30);
      }
    }

    if (!ai.groups && !ai.loadingGroups) {
      ai.loadingGroups = true;
      container.innerHTML = `<div class="od-loading"><div class="od-skel" style="height:120px"></div><div class="od-skel" style="height:240px"></div></div>`;
      try {
        ai.groups = await api('/offdays/ai-audit/groups');
        const allGroups = ai.groups.groups || [];
        const validIds = new Set(allGroups.map((g) => g.chatId));
        ai.selectedChatIds = (ai.selectedChatIds || []).filter((id) => validIds.has(id));

        if (!ai.selectedChatIds.length) {
          const activeTrucks = allGroups.filter((g) => g.isTruckGroup && !g.inactive);
          if (activeTrucks[0]) ai.selectedChatIds = [activeTrucks[0].chatId];
          else if (allGroups[0]) ai.selectedChatIds = [allGroups[0].chatId];
        }

        // Load stored proposals from Google Sheets immediately (0 AI calls!)
        await loadStoredProposals();
        if (ai.showMatrix) {
          await loadSavedAiAudit(container);
        }
      } catch (err) {
        ai.error = err.message || 'Could not load Telegram groups';
      } finally {
        ai.loadingGroups = false;
      }
    } else if (opts.refreshSaved && !ai.running) {
      await loadStoredProposals();
      if (ai.showMatrix && ai.result) await refreshAiAuditResult();
    }

    paintAiAudit(container);
  }

  function fmtProposalDateLabel(startDate, endDate, hoursLost) {
    if (!startDate) return '—';
    const s = fmtDateShort(startDate);
    if (hoursLost) return `${s} (${hoursLost}h)`;
    if (!endDate || endDate === startDate) return s;
    const ms = Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`);
    const days = Math.max(1, Math.round(ms / 86400000) + 1);
    return `${s} – ${fmtDateShort(endDate)} (${days}d)`;
  }

  function paintAiAudit(container) {
    const ai = state.aiAudit;
    const groupsData = ai.groups;
    const groups = groupsData?.groups || [];
    const today = state.bootstrap?.today || new Date().toISOString().slice(0, 10);
    const res = ai.result;

    const selectedSet = new Set(ai.selectedChatIds || []);
    const selectedGroups = groups.filter((g) => selectedSet.has(g.chatId));
    const gSearch = (ai.groupSearch || '').trim().toLowerCase();
    const filteredGroups = groups.filter(
      (g) =>
        !gSearch ||
        `${g.unit} ${g.driver} ${g.chatTitle}`.toLowerCase().includes(gSearch)
    );

    const localAiInfo = res?.localAi || groupsData?.localAi || null;
    const localAiOnline = Boolean(localAiInfo?.online && localAiInfo?.modelReady);
    const bs = state.bootstrap;
    const allReasons = bs?.reasons || [];
    const allParties = bs?.parties || [];

    const allProposals = Array.isArray(ai.storedProposals) && ai.storedProposals.length
      ? ai.storedProposals
      : Array.isArray(res?.proposals)
      ? res.proposals
      : [];

    const pendingProposals = allProposals.filter((p) => p.status === 'pending');
    const sureProposals = pendingProposals.filter((p) => p.certainty === 'sure');
    const unsureProposals = pendingProposals.filter((p) => p.certainty === 'unsure');
    const approvedProposals = allProposals.filter((p) => p.status === 'already_logged');

    const visibleProposals = allProposals.filter((p) => {
      if (ai.proposalFilter === 'sure') return p.status === 'pending' && p.certainty === 'sure';
      if (ai.proposalFilter === 'unsure') return p.status === 'pending' && p.certainty === 'unsure';
      if (ai.proposalFilter === 'already_logged') return p.status === 'already_logged';
      return p.status === 'pending';
    });

    const selectedPropSet = new Set(
      (ai.selectedProposalIds || []).filter((id) => pendingProposals.some((p) => p.id === id))
    );
    const expandedEvSet = new Set(ai.expandedEvidenceIds || []);
    const editingPropSet = new Set(ai.editingProposalIds || []);

    const curYm = (ai.fromDate || today).slice(0, 7);

    // Optional matrix data (only rendered when user toggles "Show Matrix")
    const allMatrixTrucks = res?.trucks || [];
    const visibleTrucks = ai.showMatrix ? allMatrixTrucks : [];

    container.innerHTML = `
      <!-- Clean Top Control Bar -->
      <section class="od-card od-ai-controls">
        <div class="od-ai-topbar">
          <div>
            <h3 class="od-card-title" style="margin:0">Off-Days AI Review</h3>
            <span class="mut" style="font-size:12px">Local AI only · Reads Telegram chats, BOL/POD &amp; timestamps</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="pill ${localAiOnline ? 'ok' : 'warn'}" style="font-size:11.5px" title="${esc(localAiInfo?.message || '')}">
              ${localAiOnline ? `● Local AI (${esc(localAiInfo.model)})` : '○ Local AI Offline'}
            </span>
            <button type="button" class="od-quick-btn ${ai.showBridgeSettings ? 'on' : ''}" id="odAiToggleBridge">
              ⚙ Bridge
            </button>
          </div>
        </div>

        ${
          ai.showBridgeSettings
            ? `<div class="od-ai-bridge-box">
                <div class="od-ai-bridge-grid">
                  <label class="od-ai-field" style="min-width:0">
                    <span class="od-ai-lbl">Local AI URL</span>
                    <input type="url" id="odAiBridgeUrl" value="${esc(localAiInfo?.url || 'http://127.0.0.1:11434')}" placeholder="https://your-tunnel.trycloudflare.com">
                  </label>
                  <label class="od-ai-field" style="min-width:0">
                    <span class="od-ai-lbl">Model</span>
                    <input type="text" id="odAiBridgeModel" value="${esc(localAiInfo?.model || 'gemma3:4b')}">
                  </label>
                  <div style="display:flex;gap:6px">
                    <button type="button" class="sm pri" id="odAiBridgeSave" ${ai.bridgeSaving ? 'disabled' : ''}>${ai.bridgeSaving ? 'Testing…' : 'Save & Test'}</button>
                    <button type="button" class="sm" id="odAiBridgeReset" ${ai.bridgeSaving ? 'disabled' : ''}>Reset</button>
                  </div>
                </div>
                ${ai.bridgeMsg || localAiInfo?.message ? `<div class="mut" style="font-size:12px">${esc(ai.bridgeMsg || localAiInfo.message)}</div>` : ''}
              </div>`
            : ''
        }

        <!-- Clean Truck Selector (no pin/saved clutter) -->
        <div class="od-ai-truck-strip">
          <div class="od-ai-truck-strip-head">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span class="od-ai-lbl" style="margin:0">Trucks (${selectedGroups.length})</span>
              <input type="search" id="odAiGrpSearch" placeholder="Search truck or driver..." value="${esc(ai.groupSearch || '')}" style="width:210px;height:28px;font-size:12.5px">
            </div>
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
              <button type="button" class="od-quick-btn" data-ai-pick="active">Active</button>
              <button type="button" class="od-quick-btn" data-ai-pick="all">All</button>
              <button type="button" class="od-quick-btn" data-ai-pick="clear">Clear</button>
            </div>
          </div>
          <div class="od-ai-truck-pills">
            ${
              filteredGroups.length
                ? filteredGroups
                    .map((g) => {
                      const on = selectedSet.has(g.chatId);
                      const label = g.unit
                        ? `TR ${g.unit}${g.driver ? ` · ${g.driver}` : ''}`
                        : g.chatTitle;
                      return `<button type="button" class="od-ai-tpill ${on ? 'on' : ''}" data-ai-tpill="${esc(g.chatId)}" title="${esc(g.chatTitle)}">${esc(label)}</button>`;
                    })
                    .join('')
                : `<span class="mut" style="font-size:12.5px;padding:4px">No matching trucks</span>`
            }
          </div>
        </div>

        <!-- Clean Date Range + Scan Button -->
        <div class="od-ai-scan-bar">
          <div class="od-ai-scan-dates">
            <label class="od-ai-field" style="min-width:130px">
              <span class="od-ai-lbl">From</span>
              <input type="date" id="odAiFrom" value="${esc(ai.fromDate)}">
            </label>
            <label class="od-ai-field" style="min-width:130px">
              <span class="od-ai-lbl">To</span>
              <input type="date" id="odAiTo" value="${esc(ai.toDate)}">
            </label>
            <div style="display:flex;gap:4px;padding-bottom:2px">
              <button type="button" class="od-quick-btn" data-ai-preset="1mo">1M</button>
              <button type="button" class="od-quick-btn" data-ai-preset="2mo">2M</button>
              <button type="button" class="od-quick-btn" data-ai-preset="3mo">3M</button>
              <button type="button" class="od-quick-btn" data-ai-preset="prevmo">Prev</button>
            </div>
          </div>

          <div class="od-ai-scan-right">
            <label class="od-switch" title="Read POD/BOL photos, PDFs & CamScanner links with Local AI OCR">
              <input type="checkbox" id="odAiEnableOcr" ${ai.enableOcr ? 'checked' : ''}>
              <span>OCR Docs</span>
            </label>
            <label class="od-switch" title="Pull latest messages fresh from Telegram instead of cache">
              <input type="checkbox" id="odAiRefreshTg" ${ai.refreshTelegram ? 'checked' : ''}>
              <span>Refresh TG</span>
            </label>
            <button type="button" class="pri" id="odAiRunBtn" ${ai.running || !selectedGroups.length ? 'disabled' : ''}>
              ${ai.running ? 'Scanning with Local AI…' : `Scan Chats (${selectedGroups.length})`}
            </button>
          </div>
        </div>

        ${ai.error ? `<div class="od-error-box" style="margin-top:12px"><strong>Scan stopped</strong><span>${esc(ai.error)}</span></div>` : ''}
      </section>

      ${
        ai.running
          ? `<div class="od-card" style="text-align:center;padding:36px 20px">
              <div style="font-weight:600;font-size:15px;margin-bottom:6px">Local AI is reading Telegram chats &amp; BOL/POD documents…</div>
              <div class="mut" style="font-size:13px">Comparing PU/DEL dates, checking actual delivery times, and preparing your review list. Results will be saved automatically.</div>
              <div class="od-skel" style="height:10px;max-width:300px;margin:16px auto 0"></div>
            </div>`
          : `
      <!-- Main Review List (Stored in Google Sheets — Always Visible) -->
      <section class="od-card flush">
        <div class="od-rev-head">
          <div class="od-seg">
            <button type="button" class="${ai.proposalFilter === 'pending' ? 'on' : ''}" data-ai-pfilter="pending">To Review (${pendingProposals.length})</button>
            <button type="button" class="${ai.proposalFilter === 'sure' ? 'on' : ''}" data-ai-pfilter="sure">Ready (${sureProposals.length})</button>
            <button type="button" class="${ai.proposalFilter === 'unsure' ? 'on' : ''}" data-ai-pfilter="unsure">Need Check (${unsureProposals.length})</button>
            <button type="button" class="${ai.proposalFilter === 'already_logged' ? 'on' : ''}" data-ai-pfilter="already_logged">Approved (${approvedProposals.length})</button>
          </div>

          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button type="button" class="od-quick-btn ${ai.showMatrix ? 'on' : ''}" id="odAiToggleMatrix">
              ${ai.showMatrix ? 'Hide Matrix' : 'Show Matrix'}
            </button>
            ${
              res
                ? `<a class="btn sm" href="/api/offdays/ai-audit/export.xlsx?chatIds=${encodeURIComponent((res.trucks || []).map((t) => t.chatId).join(','))}&amp;fromDate=${encodeURIComponent(res.fromDate)}&amp;toDate=${encodeURIComponent(res.toDate)}&amp;maxGapHours=${encodeURIComponent(res.maxGapHours)}" download>Export .xlsx</a>`
                : ''
            }
          </div>
        </div>

        ${
          pendingProposals.length && ai.proposalFilter !== 'already_logged'
            ? `<div class="od-rev-toolbar">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <button type="button" class="od-quick-btn" data-ai-pselect="sure">Select Ready (${sureProposals.length})</button>
                  <button type="button" class="od-quick-btn" data-ai-pselect="visible">Select All (${visibleProposals.filter((p) => p.status === 'pending').length})</button>
                  ${selectedPropSet.size ? `<button type="button" class="od-quick-btn" data-ai-pselect="clear">Clear</button>` : ''}
                </div>
                <button type="button" class="pri" id="odAiApproveSelected" ${ai.approvingBusy || !selectedPropSet.size ? 'disabled' : ''}>
                  ${ai.approvingBusy ? 'Saving…' : `✓ Approve Selected (${selectedPropSet.size})`}
                </button>
              </div>`
            : ''
        }

        ${
          ai.approveError
            ? `<div class="od-error-box" style="margin:12px 18px 0"><strong>Could not approve</strong><span>${esc(ai.approveError)}</span></div>`
            : ''
        }

        <div class="od-rev-list">
          ${
            visibleProposals.length
              ? visibleProposals
                  .map((p) => {
                    const draft = getProposalDraft(p);
                    const isPending = p.status === 'pending';
                    const isChecked = isPending && selectedPropSet.has(p.id);
                    const isEditing = isPending && editingPropSet.has(p.id);
                    const showChats = expandedEvSet.has(p.id);
                    const draftParties = Array.isArray(draft.parties) && draft.parties.length ? draft.parties : ['Dispatch'];
                    const primaryColor = PARTY_COLORS[draftParties[0]] || '#475569';
                    const reasonObj = allReasons.find((r) => r.id === draft.reasonId);
                    const reasonLabel = reasonObj?.name || p.reasonName || '';
                    const partyReasons = allReasons.filter(
                      (r) => draftParties.includes(r.party) && (r.active || r.id === draft.reasonId)
                    );
                    const dateLbl = fmtProposalDateLabel(
                      draft.startDate || p.startDate,
                      draft.endDate || p.endDate,
                      draft.hoursLost ? Number(draft.hoursLost) : p.hoursLost
                    );
                    const chats = p.evidence || [];

                    return `
                    <article class="od-rev-card ${isPending ? esc(p.certainty) : 'already_logged'} ${isChecked ? 'checked' : ''}">
                      <!-- Row 1: Who, Which Date, Status, Tag, Quick Actions -->
                      <div class="od-rev-row1">
                        <div class="od-rev-who">
                          ${
                            isPending
                              ? `<input type="checkbox" class="od-prop-chk" data-prop-chk="${esc(p.id)}" ${isChecked ? 'checked' : ''}>`
                              : ''
                          }
                          <strong style="font-size:14.5px">${esc(p.unit ? `TR ${p.unit}` : p.chatTitle)}</strong>
                          ${p.driver ? `<span class="mut" style="font-size:13px">${esc(p.driver)}</span>` : ''}
                          <span class="od-rev-date">${esc(dateLbl)}</span>
                          ${
                            !isPending
                              ? `<span class="pill" style="font-size:11px">✓ Approved</span>`
                              : p.certainty === 'sure'
                              ? `<span class="pill ok" style="font-size:11px">✓ Ready</span>`
                              : `<span class="pill warn" style="font-size:11px">? Check Email / Dispatchers</span>`
                          }
                          <span class="od-rev-tag">
                            <span class="od-rev-tag-dot" style="background:${primaryColor}"></span>
                            <span>${esc(draftParties.join(' + '))}${reasonLabel ? ` · ${esc(reasonLabel)}` : ''}</span>
                          </span>
                        </div>

                        <div class="od-rev-actions">
                          ${
                            isPending
                              ? `<button type="button" class="sm pri" data-prop-approve-one="${esc(p.id)}" ${ai.approvingBusy ? 'disabled' : ''}>✓ Approve</button>
                                 <button type="button" class="sm" data-prop-edit-toggle="${esc(p.id)}">${isEditing ? 'Done' : 'Edit'}</button>
                                 <button type="button" class="sm" data-prop-dismiss="${esc(p.id)}" title="Dismiss" ${ai.approvingBusy ? 'disabled' : ''}>✕</button>`
                              : `<span class="mut" style="font-size:12px">Logged in Off Days</span>`
                          }
                        </div>
                      </div>

                      <!-- Row 2: Delivery Timeline + Why Late -->
                      ${
                        p.scheduledDel || p.actualDel || p.nextPu
                          ? `<div class="od-rev-timeline">
                              ${p.scheduledDel ? `<span>Sched DEL <strong>${esc(p.scheduledDel)}</strong></span>` : ''}
                              ${
                                p.actualDel
                                  ? `<span>→ Actual DEL <strong style="color:${p.deliveryDelayHours >= 3 ? 'var(--bad)' : 'var(--ok)'}">${esc(p.actualDel)}</strong>${
                                      p.deliveryDelayHours >= 1 ? ` <span class="pill ${p.deliveryDelayHours >= 3 ? 'bad' : 'ok'}" style="font-size:10px;padding:0 5px">+${p.deliveryDelayHours}h</span>` : ''
                                    }</span>`
                                  : ''
                              }
                              ${p.nextPu ? `<span>→ Next PU <strong>${esc(p.nextPu)}</strong></span>` : ''}
                              ${p.loadNo ? `<span>· Load <code>${esc(p.loadNo)}</code></span>` : ''}
                            </div>`
                          : ''
                      }

                      <div class="od-rev-why">
                        <strong>Why late:</strong> ${esc(p.whyLate || p.note || 'Gap detected between loads.')}
                      </div>

                      <!-- Row 3: What to Check (ONLY when unsure) -->
                      ${
                        p.certainty === 'unsure' && p.verifyWith
                          ? `<div class="od-rev-check">
                              <strong>What to check:</strong> ${esc(p.verifyWith)}
                            </div>`
                          : ''
                      }

                      <!-- Collapsible Inline Editor (ONLY when user clicks Edit) -->
                      ${
                        isEditing
                          ? `<div class="od-rev-editor">
                              <label>Truck #
                                <input type="text" data-prop-field="unit" data-prop-id="${esc(p.id)}" value="${esc(draft.unit)}">
                              </label>
                              <label>Start Date
                                <input type="date" data-prop-field="startDate" data-prop-id="${esc(p.id)}" value="${esc(draft.startDate)}">
                              </label>
                              <label>End Date
                                <input type="date" data-prop-field="endDate" data-prop-id="${esc(p.id)}" value="${esc(draft.endDate)}">
                              </label>
                              <label>Hours Lost (optional)
                                <input type="number" min="0.5" max="23.5" step="0.5" data-prop-field="hoursLost" data-prop-id="${esc(p.id)}" value="${esc(draft.hoursLost)}" placeholder="Full day">
                              </label>
                              <label>Load #
                                <input type="text" data-prop-field="loadNo" data-prop-id="${esc(p.id)}" value="${esc(draft.loadNo)}">
                              </label>
                              <label style="grid-column:span 2">Reason
                                <select data-prop-field="reasonId" data-prop-id="${esc(p.id)}">
                                  ${partyReasons
                                    .map(
                                      (r) =>
                                        `<option value="${esc(r.id)}" ${draft.reasonId === r.id ? 'selected' : ''}>${esc(r.party)} — ${esc(r.name)}</option>`
                                    )
                                    .join('')}
                                </select>
                              </label>
                              <div style="grid-column:1 / -1">
                                <span style="font-size:11px;font-weight:600;color:var(--mut);display:block;margin-bottom:4px">Party</span>
                                <div class="od-prop-parties">
                                  ${allParties
                                    .map((pt) => {
                                      const on = draftParties.includes(pt);
                                      return `<button type="button" class="od-prop-party-chip ${on ? 'on' : ''}" style="--p-color:${PARTY_COLORS[pt] || '#475569'}" data-prop-party="${esc(pt)}" data-prop-id="${esc(p.id)}">${esc(pt)}</button>`;
                                    })
                                    .join('')}
                                </div>
                              </div>
                              <label style="grid-column:1 / -1">Note
                                <textarea rows="2" data-prop-field="note" data-prop-id="${esc(p.id)}">${esc(draft.note)}</textarea>
                              </label>
                            </div>`
                          : ''
                      }

                      <!-- Row 4: Clean Toggle to Show Chats -->
                      <div class="od-rev-foot">
                        <button type="button" class="od-quick-btn ${showChats ? 'on' : ''}" data-prop-toggle-ev="${esc(p.id)}">
                          💬 ${showChats ? 'Hide Chats' : `Show Chats (${chats.length})`}
                        </button>
                      </div>

                      ${
                        showChats
                          ? `<div class="od-rev-chats">
                              ${
                                chats.length
                                  ? chats
                                      .map(
                                        (ev) => `
                                        <div class="od-rev-chat-msg">
                                          <div class="od-rev-chat-head">
                                            <div>
                                              <strong>${esc(ev.senderName)}</strong>
                                              <span class="mut od-num" style="margin-left:6px">${esc(ev.dateET)} ${esc(ev.timeET)} ET</span>
                                              ${ev.kind && ev.kind !== 'chat' ? `<span class="pill" style="font-size:9.5px;padding:0 5px;margin-left:5px">${esc(ev.kind.toUpperCase())}</span>` : ''}
                                            </div>
                                            <div style="display:flex;gap:8px">
                                              ${ev.url ? `<a href="${esc(ev.url)}" target="_blank" rel="noopener">CamScanner ↗</a>` : ''}
                                              ${ev.messageUrl ? `<a href="${esc(ev.messageUrl)}" target="_blank" rel="noopener">Telegram ↗</a>` : ''}
                                            </div>
                                          </div>
                                          ${ev.text ? `<div>${esc(ev.text)}</div>` : ''}
                                          ${ev.ocrSummary ? `<div class="od-rev-chat-ocr"><strong>OCR:</strong> ${esc(ev.ocrSummary)}</div>` : ''}
                                        </div>`
                                      )
                                      .join('')
                                  : `<div class="mut" style="font-size:12.5px">No Telegram messages found during these dates — check email &amp; dispatchers.</div>`
                              }
                            </div>`
                          : ''
                      }
                    </article>`;
                  })
                  .join('')
              : `<div class="od-empty" style="padding:36px 16px">
                  <h3>${
                    allProposals.length
                      ? 'Nothing left in this tab'
                      : 'No scanned off days yet for these trucks &amp; dates'
                  }</h3>
                  <p>${
                    allProposals.length
                      ? 'Switch tabs above to see Approved or Need Check items.'
                      : 'Select 1 or more trucks above, pick your date range (1M, 2M, 3M), and click <strong>Scan Chats</strong>.'
                  }</p>
                </div>`
          }
        </div>
      </section>

      ${
        ai.showMatrix && res && visibleTrucks.length
          ? `
      <!-- Optional PU/DEL Day Matrix (hidden by default unless user clicks Show Matrix) -->
      <section class="od-card" style="padding:16px 18px;display:flex;flex-direction:column;gap:12px">
        <div class="od-card-head" style="margin-bottom:0">
          <h3 class="od-card-title">PU / DEL Day Matrix · ${esc(fmtDateShort(res.fromDate))} – ${esc(fmtDateShort(res.toDate))}</h3>
        </div>
        <div class="od-hm-scroll">
          <table class="od-hm-table od-ai-matrix">
            <thead>
              <tr>
                <th class="od-hm-sticky">Truck</th>
                ${res.dates
                  .map((dt) => `<th class="od-num">${Number(dt.slice(8, 10))}</th>`)
                  .join('')}
              </tr>
            </thead>
            <tbody>
              ${visibleTrucks
                .map((t) => {
                  const gapById = new Map((t.gaps || []).map((g) => [g.id, g]));
                  return `
                  <tr class="od-ai-row">
                    <td class="od-hm-sticky">
                      <strong>${esc(t.unit ? `TR ${t.unit}` : t.chatTitle.slice(0, 18))}</strong>
                      <div class="mut" style="font-size:11px">${esc(t.driver || '')}</div>
                    </td>
                    ${t.cells
                      .map((c) => {
                        const loggedParties = [...new Set((c.loggedOffdays || []).flatMap((o) => incParties(o)))];
                        const isTaggedEmpty = c.status === 'empty' && loggedParties.length > 0;
                        let lbl = '';
                        if (isTaggedEmpty) lbl = cellLabelForParties(loggedParties, true);
                        else if (c.status === 'flagged_major' || c.status === 'flagged_minor') {
                          const fg = c.gapIds.map((id) => gapById.get(id)).find((g) => g && g.status === 'flagged');
                          lbl = fmtHoursCompact(c.maxGapHours, fg ? fg.timeKnown : true);
                        } else if (c.status === 'overnight') lbl = fmtHoursCompact(c.maxGapHours, true);
                        else if (c.status === 'ok_turnaround') lbl = 'OK';
                        else if (c.status === 'on_load') lbl = '●';
                        const cellStyle = isTaggedEmpty ? `style="background:${cellBgForParties(loggedParties)};color:#fff;opacity:1"` : '';
                        return `<td>
                          <button type="button" class="od-ai-cell ${esc(c.status)} ${c.hasLoggedOffday ? 'has-log' : ''} ${isTaggedEmpty ? 'tagged-empty' : ''}"
                            ${cellStyle}
                            data-ai-cell-chat="${esc(t.chatId)}" data-ai-cell-date="${esc(c.date)}">
                            <span>${esc(lbl)}</span>
                          </button>
                        </td>`;
                      })
                      .join('')}
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      </section>`
          : ''
      }`
      }
    `;

    // ── Wire Local AI Bridge Settings ──
    document.getElementById('odAiToggleBridge')?.addEventListener('click', () => {
      ai.showBridgeSettings = !ai.showBridgeSettings;
      ai.bridgeMsg = '';
      paintAiAudit(container);
    });

    document.getElementById('odAiBridgeSave')?.addEventListener('click', async () => {
      const url = document.getElementById('odAiBridgeUrl')?.value?.trim() || '';
      const model = document.getElementById('odAiBridgeModel')?.value?.trim() || '';
      ai.bridgeSaving = true;
      ai.bridgeMsg = '';
      paintAiAudit(container);
      try {
        const out = await api('/offdays/ai-audit/local-ai', 'POST', { url, model });
        if (ai.groups) ai.groups.localAi = out.localAi;
        if (ai.result) ai.result.localAi = out.localAi;
        ai.bridgeMsg = out.localAi?.message || 'Saved';
        if (out.localAi?.online) {
          ai.showBridgeSettings = false;
          toast(`Connected to Local AI (${out.localAi.model})`);
        }
      } catch (err) {
        ai.bridgeMsg = err.message || 'Could not connect';
      } finally {
        ai.bridgeSaving = false;
        paintAiAudit(container);
      }
    });

    document.getElementById('odAiBridgeReset')?.addEventListener('click', async () => {
      ai.bridgeSaving = true;
      ai.bridgeMsg = '';
      paintAiAudit(container);
      try {
        const out = await api('/offdays/ai-audit/local-ai', 'POST', { reset: true });
        if (ai.groups) ai.groups.localAi = out.localAi;
        if (ai.result) ai.result.localAi = out.localAi;
        ai.bridgeMsg = out.localAi?.message || 'Reset';
      } catch (err) {
        ai.bridgeMsg = err.message || 'Reset failed';
      } finally {
        ai.bridgeSaving = false;
        paintAiAudit(container);
      }
    });

    // ── Wire Truck Picker ──
    document.getElementById('odAiGrpSearch')?.addEventListener('input', (e) => {
      ai.groupSearch = e.target.value;
      paintAiAudit(container);
      const inp = document.getElementById('odAiGrpSearch');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });

    container.querySelectorAll('[data-ai-pick]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.aiPick;
        if (mode === 'all') ai.selectedChatIds = groups.map((g) => g.chatId);
        else if (mode === 'active') ai.selectedChatIds = groups.filter((g) => g.isTruckGroup && !g.inactive).map((g) => g.chatId);
        else ai.selectedChatIds = [];
        saveAiAuditPrefs();
        await loadStoredProposals();
        paintAiAudit(container);
      });
    });

    container.querySelectorAll('[data-ai-tpill]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.aiTpill;
        const set = new Set(ai.selectedChatIds || []);
        if (set.has(id)) set.delete(id);
        else set.add(id);
        ai.selectedChatIds = [...set];
        saveAiAuditPrefs();
        await loadStoredProposals();
        paintAiAudit(container);
      });
    });

    // ── Wire Dates & Options ──
    document.getElementById('odAiFrom')?.addEventListener('change', async (e) => {
      ai.fromDate = e.target.value;
      saveAiAuditPrefs();
      await loadStoredProposals();
      paintAiAudit(container);
    });
    document.getElementById('odAiTo')?.addEventListener('change', async (e) => {
      ai.toDate = e.target.value;
      saveAiAuditPrefs();
      await loadStoredProposals();
      paintAiAudit(container);
    });
    document.getElementById('odAiEnableOcr')?.addEventListener('change', (e) => {
      ai.enableOcr = e.target.checked;
      saveAiAuditPrefs();
    });
    document.getElementById('odAiRefreshTg')?.addEventListener('change', (e) => {
      ai.refreshTelegram = e.target.checked;
    });

    container.querySelectorAll('[data-ai-preset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const p = btn.dataset.aiPreset;
        if (p === '1mo') {
          ai.toDate = today;
          ai.fromDate = shiftDateYmd(today, -30);
        } else if (p === '2mo') {
          ai.toDate = today;
          ai.fromDate = shiftDateYmd(today, -60);
        } else if (p === '3mo') {
          ai.toDate = today;
          ai.fromDate = shiftDateYmd(today, -90);
        } else if (p === 'prevmo') {
          const pm = shiftMonth(today.slice(0, 7), -1);
          const [py, pmNum] = pm.split('-').map(Number);
          const pLast = new Date(Date.UTC(py, pmNum, 0)).getUTCDate();
          ai.fromDate = `${pm}-01`;
          ai.toDate = `${pm}-${String(pLast).padStart(2, '0')}`;
        }
        saveAiAuditPrefs();
        await loadStoredProposals();
        paintAiAudit(container);
      });
    });

    // ── Wire Scan Chats (STRICTLY LOCAL AI) ──
    document.getElementById('odAiRunBtn')?.addEventListener('click', async () => {
      if (!ai.selectedChatIds?.length) return;
      ai.error = '';
      ai.approveError = '';
      ai.running = true;
      saveAiAuditPrefs();
      paintAiAudit(container);
      try {
        const out = await api('/offdays/ai-audit/analyze', 'POST', {
          chatIds: ai.selectedChatIds,
          fromDate: ai.fromDate,
          toDate: ai.toDate,
          maxGapHours: ai.maxGapHours,
          refreshTelegram: ai.refreshTelegram,
          aiEngine: 'local',
          scanFullChat: true,
          enableOcr: ai.enableOcr,
        });
        ai.result = out;
        ai.storedProposals = out.proposals || [];
        ai.proposalDrafts = {};
        ai.editingProposalIds = [];
        ai.selectedProposalIds = ai.storedProposals
          .filter((p) => p.status === 'pending' && p.certainty === 'sure')
          .map((p) => p.id);
        ai.proposalFilter = 'pending';
        const sureN = ai.storedProposals.filter((p) => p.status === 'pending' && p.certainty === 'sure').length;
        const unsureN = ai.storedProposals.filter((p) => p.status === 'pending' && p.certainty === 'unsure').length;
        toast(`Saved scan: ${sureN} ready · ${unsureN} need check`);
      } catch (err) {
        ai.error = err.message || 'Local AI scan failed';
      } finally {
        ai.running = false;
        paintAiAudit(container);
      }
    });

    // ── Wire Matrix Toggle ──
    document.getElementById('odAiToggleMatrix')?.addEventListener('click', async () => {
      ai.showMatrix = !ai.showMatrix;
      if (ai.showMatrix && !ai.result) {
        await loadSavedAiAudit(container);
      }
      paintAiAudit(container);
    });

    // ── Wire Review Queue Tabs, Selection, Chats Toggle, Inline Edit & Approval ──
    container.querySelectorAll('[data-ai-pfilter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ai.proposalFilter = btn.dataset.aiPfilter;
        paintAiAudit(container);
      });
    });

    container.querySelectorAll('[data-ai-pselect]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.aiPselect;
        if (mode === 'sure') ai.selectedProposalIds = sureProposals.map((p) => p.id);
        else if (mode === 'visible') ai.selectedProposalIds = visibleProposals.filter((p) => p.status === 'pending').map((p) => p.id);
        else ai.selectedProposalIds = [];
        paintAiAudit(container);
      });
    });

    container.querySelectorAll('[data-prop-chk]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const id = chk.dataset.propChk;
        const set = new Set(ai.selectedProposalIds || []);
        if (chk.checked) set.add(id);
        else set.delete(id);
        ai.selectedProposalIds = [...set];
        paintAiAudit(container);
      });
    });

    container.querySelectorAll('[data-prop-toggle-ev]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.propToggleEv;
        const set = new Set(ai.expandedEvidenceIds || []);
        if (set.has(id)) set.delete(id);
        else set.add(id);
        ai.expandedEvidenceIds = [...set];
        paintAiAudit(container);
      });
    });

    container.querySelectorAll('[data-prop-edit-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.propEditToggle;
        const set = new Set(ai.editingProposalIds || []);
        if (set.has(id)) set.delete(id);
        else set.add(id);
        ai.editingProposalIds = [...set];
        paintAiAudit(container);
      });
    });

    container.querySelectorAll('[data-prop-dismiss]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.propDismiss;
        ai.storedProposals = (ai.storedProposals || []).filter((p) => p.id !== id);
        if (ai.result?.proposals) ai.result.proposals = ai.storedProposals;
        ai.selectedProposalIds = (ai.selectedProposalIds || []).filter((x) => x !== id);
        paintAiAudit(container);
        try {
          await api(`/offdays/ai-audit/proposals/${encodeURIComponent(id)}/dismiss`, 'POST');
        } catch {}
      });
    });

    container.querySelectorAll('[data-prop-field]').forEach((el) => {
      const evName = el.tagName === 'SELECT' || el.type === 'date' ? 'change' : 'input';
      el.addEventListener(evName, () => {
        const id = el.dataset.propId;
        const field = el.dataset.propField;
        const prop = allProposals.find((x) => x.id === id);
        if (!prop) return;
        const draft = getProposalDraft(prop);
        draft[field] = el.value;
      });
    });

    container.querySelectorAll('[data-prop-party]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.propId;
        const pt = btn.dataset.propParty;
        const prop = allProposals.find((x) => x.id === id);
        if (!prop) return;
        const draft = getProposalDraft(prop);
        const set = new Set(draft.parties || []);
        if (set.has(pt)) {
          if (set.size > 1) set.delete(pt);
        } else {
          set.add(pt);
        }
        draft.parties = [...set];
        const validReason = allReasons.find((r) => draft.parties.includes(r.party) && r.id === draft.reasonId);
        if (!validReason) {
          const fallbackR = allReasons.find((r) => draft.parties.includes(r.party) && r.active);
          if (fallbackR) draft.reasonId = fallbackR.id;
        }
        paintAiAudit(container);
      });
    });

    const approveProposalIds = async (ids) => {
      const targetProps = ids
        .map((id) => allProposals.find((p) => p.id === id && p.status === 'pending'))
        .filter(Boolean);
      if (!targetProps.length) return;

      ai.approvingBusy = true;
      ai.approveError = '';
      paintAiAudit(container);

      const items = targetProps.map((p) => {
        const d = getProposalDraft(p);
        const hrs = d.hoursLost !== '' && Number(d.hoursLost) > 0 ? Number(d.hoursLost) : null;
        return {
          proposalId: p.id,
          unit: d.unit || p.unit,
          driver: d.driver || p.driver || '',
          startDate: d.startDate,
          endDate: hrs ? d.startDate : d.endDate || d.startDate,
          ongoing: false,
          hoursLost: hrs,
          parties: d.parties,
          party: d.parties[0],
          reasonId: d.reasonId,
          loadNo: d.loadNo || '',
          note: d.note || '',
          source: 'ai_local_approved',
        };
      });

      try {
        const out = await api('/offdays/ai-audit/approve', 'POST', { items });
        const failedIds = new Set((out.failed || []).map((f) => f.proposalId));
        const savedIds = targetProps.filter((p) => !failedIds.has(p.id)).map((p) => p.id);

        ai.selectedProposalIds = (ai.selectedProposalIds || []).filter((id) => !savedIds.includes(id));
        ai.editingProposalIds = (ai.editingProposalIds || []).filter((id) => !savedIds.includes(id));

        if (out.failedCount > 0) {
          ai.approveError = out.failed.map((f) => `TR ${f.unit || '?'}: ${f.error}`).join(' | ');
        }
        if (out.savedCount > 0) {
          toast(`Approved ${out.savedCount} off day${out.savedCount === 1 ? '' : 's'}!`);
          state.analytics = null;
          state.trucksData = null;
          state.incidentsData = null;
          await loadStoredProposals();
          if (ai.showMatrix && ai.result) await refreshAiAuditResult();
        }
      } catch (err) {
        ai.approveError = err.message || 'Approval failed';
      } finally {
        ai.approvingBusy = false;
        paintAiAudit(container);
      }
    };

    container.querySelectorAll('[data-prop-approve-one]').forEach((btn) => {
      btn.addEventListener('click', () => approveProposalIds([btn.dataset.propApproveOne]));
    });

    document.getElementById('odAiApproveSelected')?.addEventListener('click', () => {
      approveProposalIds([...selectedPropSet]);
    });

    // Optional Matrix cell click
    const truckByChat = new Map((res?.trucks || []).map((t) => [t.chatId, t]));
    container.querySelectorAll('[data-ai-cell-chat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = truckByChat.get(btn.dataset.aiCellChat);
        const dt = btn.dataset.aiCellDate;
        if (t) openAiAuditDetailDrawer(t, { date: dt });
      });
    });
  }

  function suggestGapTagDefaults(truck, gap) {
    const startDate =
      gap.prevDelDate === gap.nextPuDate
        ? gap.nextPuDate
        : gap.prevDelDate < gap.nextPuDate
        ? shiftDateYmd(gap.prevDelDate, 1)
        : gap.nextPuDate;
    const endDate = gap.nextPuDate >= startDate ? gap.nextPuDate : startDate;
    const loadNo = gap.nextLoad?.loadNumber || gap.prevLoad?.loadNumber || '';
    const note = [
      `AI Load Audit Gap (${fmtHoursCompact(gap.gapHours, gap.timeKnown)}):`,
      `Prev Load ${gap.prevLoad.loadNumber || '#' + gap.prevLoad.messageId} DEL ${fmtLoadStamp(gap.prevDelDate, gap.prevDelTime)}`,
      `→ Next Load ${gap.nextLoad.loadNumber || '#' + gap.nextLoad.messageId} PU ${fmtLoadStamp(gap.nextPuDate, gap.nextPuTime)}`,
    ].join(' ');
    return {
      unit: truck.unit || '',
      driver: truck.driver || '',
      startDate,
      endDate,
      loadNo,
      note,
    };
  }

  function openLogDrawerForGap(truck, gap) {
    openLogDrawer(null, suggestGapTagDefaults(truck, gap));
  }

  async function openAiAuditDetailDrawer(truck, opts = {}) {
    await loadBootstrap();
    openDrawer('ai_detail', 640);
    const dr = document.getElementById('odDrawer');
    if (!dr) return;

    const bs = state.bootstrap;
    const today = bs?.today || new Date().toISOString().slice(0, 10);
    const targetGapId = opts.gap?.id || null;
    const date = opts.date || null;

    let curTruck = truck;

    const getContext = () => {
      const cell = date ? (curTruck.cells || []).find((c) => c.date === date) : null;
      const gapObj = targetGapId ? (curTruck.gaps || []).find((g) => g.id === targetGapId) || opts.gap : null;
      const dayGaps = gapObj
        ? [gapObj]
        : cell
        ? (cell.gapIds || []).map((id) => (curTruck.gaps || []).find((g) => g.id === id)).filter(Boolean)
        : [];
      const dayLoads = date
        ? (curTruck.loadsInRange || []).filter((l) => l.puDate && l.delDate && date >= l.puDate && date <= l.delDate)
        : [];
      const primaryGap = dayGaps.find((g) => g.status === 'flagged') || dayGaps[0] || null;

      // Deduplicate all existing Off-Day tags touching this day or gap(s)
      const tagMap = new Map();
      for (const g of dayGaps) {
        for (const o of g.loggedOffdays || []) tagMap.set(o.id, o);
      }
      for (const o of cell?.loggedOffdays || []) tagMap.set(o.id, o);
      const existingTags = [...tagMap.values()];

      return { cell, dayGaps, dayLoads, primaryGap, existingTags };
    };

    const makeFreshTagForm = () => {
      const { primaryGap, dayLoads } = getContext();
      const useGapDefaults = Boolean(primaryGap && (targetGapId || primaryGap.status === 'flagged'));
      if (useGapDefaults) {
        const d = suggestGapTagDefaults(curTruck, primaryGap);
        return {
          editingId: null,
          expectedVersion: null,
          unit: d.unit,
          driver: d.driver,
          startDate: d.startDate,
          endDate: d.endDate,
          ongoing: false,
          parties: [],
          reasonId: '',
          loadNo: d.loadNo,
          note: d.note,
          addingReason: false,
          newReasonName: '',
          saving: false,
          error: '',
        };
      }
      const dStr = date || today;
      return {
        editingId: null,
        expectedVersion: null,
        unit: curTruck.unit || '',
        driver: curTruck.driver || '',
        startDate: dStr,
        endDate: dStr,
        ongoing: false,
        parties: [],
        reasonId: '',
        loadNo: dayLoads[0]?.loadNumber || '',
        note: '',
        addingReason: false,
        newReasonName: '',
        saving: false,
        error: '',
      };
    };

    let tagForm = makeFreshTagForm();

    const renderPinnedCard = (label, load) => `
      <div class="od-ai-msg-card">
        <div class="od-ai-msg-head">
          <div>
            <strong>${esc(label)}</strong>
            ${load.loadNumber ? `<code style="margin-left:6px">Load ${esc(load.loadNumber)}</code>` : `<span class="mut" style="margin-left:6px">Msg #${load.messageId}</span>`}
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            <span class="pill" style="font-size:10.5px">${esc(load.extractedBy === 'groq' ? 'AI' : 'Regex')} · ${esc(load.confidence)}</span>
            ${
              load.messageUrl
                ? `<a class="btn sm" href="${esc(load.messageUrl)}" target="_blank" rel="noopener">Open in Telegram ↗</a>`
                : ''
            }
          </div>
        </div>
        <div class="od-ai-msg-meta">
          <span><strong>PU:</strong> ${esc(fmtLoadStamp(load.puDate, load.puTime))}${load.origin ? ` (${esc(load.origin)})` : ''}</span>
          <span><strong>DEL:</strong> ${esc(fmtLoadStamp(load.delDate, load.delTime))}${load.destination ? ` (${esc(load.destination)})` : ''}</span>
          ${load.broker ? `<span><strong>Broker:</strong> ${esc(load.broker)}</span>` : ''}
          ${load.statusNote ? `<span><strong>Note:</strong> ${esc(load.statusNote)}</span>` : ''}
        </div>
        <pre class="od-ai-raw-text">${esc(load.rawText || '')}</pre>
      </div>`;

    const paintDrawer = () => {
      const { dayGaps, dayLoads, existingTags } = getContext();
      const f = tagForm;
      const curBs = state.bootstrap || bs;
      const selectedParties = Array.isArray(f.parties) ? f.parties : [];
      const primaryParty = selectedParties[0] || '';
      const partyReasons = selectedParties.length
        ? (curBs?.reasons || []).filter((r) => selectedParties.includes(r.party) && (r.active || r.id === f.reasonId))
        : [];
      const splitShareText =
        selectedParties.length > 1
          ? `Equal split: ${(1 / selectedParties.length).toFixed(2).replace(/0$/, '')}d per tag per day (no double-counting)`
          : '';
      const wc = wordCount(f.note);
      const isAutoCount = !f.endDate || f.ongoing;
      const badRange = !isAutoCount && f.endDate && f.endDate < f.startDate;
      const preview = computePreviewText(f, today);

      dr.innerHTML = `
        <div class="od-drawer-head">
          <div>
            <h2>${esc(curTruck.unit ? `TR ${curTruck.unit}` : curTruck.chatTitle)}${curTruck.driver ? ` · ${esc(curTruck.driver)}` : ''}</h2>
            <div class="mut" style="font-size:12.5px">
              ${date ? esc(fmtWeekdayDate(date)) : 'Gap Inspection & Tagging'} · TG: ${esc(curTruck.chatTitle)}
            </div>
          </div>
          <button type="button" class="sm" id="odDrClose" aria-label="Close">✕</button>
        </div>

        <div class="od-drawer-body" style="gap:14px">
          ${
            dayGaps.length
              ? dayGaps
                  .map((g) => {
                    const cls = g.status === 'flagged' ? 'bad' : g.status === 'overnight' ? 'warn' : 'ok';
                    return `
                    <div class="od-ai-gap-banner ${cls}">
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                        <strong>${esc(g.explanation)}</strong>
                        <span class="pill ${cls}">${esc(fmtHoursCompact(g.gapHours, g.timeKnown))}</span>
                      </div>
                    </div>`;
                  })
                  .join('')
              : ''
          }

          ${
            existingTags.length
              ? `<div class="od-ai-existing-tags">
                  <div class="od-form-sec-head" style="margin-bottom:6px">
                    <span class="od-form-sec-title">Logged Off-Day Tags (${existingTags.length})</span>
                    <span class="mut" style="font-size:11.5px">Live in Weeks &amp; Trucks</span>
                  </div>
                  ${existingTags
                    .map((o) => {
                      const ps = incParties(o);
                      const span = o.ongoing
                        ? `${fmtDateShort(o.startDate)} – Still off`
                        : o.endDate && o.endDate !== o.startDate
                        ? `${fmtDateShort(o.startDate)} – ${fmtDateShort(o.endDate)}`
                        : fmtDateShort(o.startDate);
                      const isEditingThis = f.editingId === o.id;
                      return `
                      <div class="od-ai-tag-item ${isEditingThis ? 'editing' : ''}" style="--p-color:${PARTY_COLORS[ps[0]] || '#94a3b8'}">
                        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                            ${partyPills(ps, { showSplit: true })}
                            <strong style="font-size:13px">${esc(o.reasonName || '')}</strong>
                            <span class="mut od-num" style="font-size:12px">${esc(span)}</span>
                          </div>
                          <div style="display:flex;align-items:center;gap:6px">
                            <button type="button" class="sm" data-ai-tag-edit="${esc(o.id)}">${isEditingThis ? 'Editing…' : 'Edit'}</button>
                            <button type="button" class="sm danger" data-ai-tag-del="${esc(o.id)}">Delete</button>
                          </div>
                        </div>
                        ${o.note ? `<div class="mut" style="font-size:12px;margin-top:4px;white-space:pre-wrap">${esc(o.note)}</div>` : ''}
                      </div>`;
                    })
                    .join('')}
                </div>`
              : ''
          }

          <!-- Direct Inline Off-Day Tagging Form -->
          <div class="od-form-section od-ai-tag-card" id="odAiTagCard">
            <div class="od-form-sec-head">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span class="od-form-sec-title">${f.editingId ? `Edit Off-Day Tag (v${f.expectedVersion})` : 'Add Off-Day Tag'}</span>
                <span class="pill ok" style="font-size:10.5px;padding:1px 7px">Syncs to Weeks &amp; Trucks</span>
              </div>
              ${
                f.editingId
                  ? `<button type="button" class="od-quick-btn" id="odAiTagCancelEdit">Cancel edit</button>`
                  : selectedParties.length
                  ? partyPills(selectedParties)
                  : `<span class="mut" style="font-size:11.5px">Pick 1+ tags below</span>`
              }
            </div>

            ${f.error ? `<div class="od-error-box" role="alert"><strong>Could not save tag</strong><span>${esc(f.error)}</span></div>` : ''}

            <div class="od-party-grid">
              ${(curBs?.parties || [])
                .map((p) => {
                  const col = PARTY_COLORS[p] || '#94a3b8';
                  const isOn = selectedParties.includes(p);
                  return `<button type="button" class="od-party-btn ${isOn ? 'on' : ''}" style="--p-color:${col}" data-ai-pick-party="${esc(p)}" aria-pressed="${isOn ? 'true' : 'false'}">
                    <span class="od-party-dot"></span>
                    <span>${esc(p)}</span>
                  </button>`;
                })
                .join('')}
            </div>

            ${splitShareText ? `<div class="od-split-note">${esc(splitShareText)}</div>` : ''}

            <div>
              <div style="display:flex;align-items:flex-end;gap:8px">
                <label style="flex:1">Reason *
                  <select id="odAiTagReason" ${!selectedParties.length ? 'disabled' : ''}>
                    ${
                      selectedParties.length
                        ? `<option value="">-- Choose reason --</option>
                           ${
                             selectedParties.length === 1
                               ? partyReasons
                                   .map(
                                     (r) =>
                                       `<option value="${esc(r.id)}" ${f.reasonId === r.id ? 'selected' : ''}>${esc(r.name)}${r.active ? '' : ' (hidden)'}</option>`
                                   )
                                   .join('')
                               : selectedParties
                                   .map((sp) => {
                                     const grp = partyReasons.filter((r) => r.party === sp);
                                     if (!grp.length) return '';
                                     return `<optgroup label="${esc(sp)}">${grp
                                       .map(
                                         (r) =>
                                           `<option value="${esc(r.id)}" ${f.reasonId === r.id ? 'selected' : ''}>${esc(r.name)}${r.active ? '' : ' (hidden)'}</option>`
                                       )
                                       .join('')}</optgroup>`;
                                   })
                                   .join('')
                           }`
                        : `<option value="">Select a tag above first</option>`
                    }
                  </select>
                </label>
                ${
                  primaryParty
                    ? `<button type="button" class="sm" id="odAiToggleNewReason" style="height:36px;white-space:nowrap">${f.addingReason ? 'Cancel' : '+ New'}</button>`
                    : ''
                }
              </div>
              ${
                primaryParty && f.addingReason
                  ? `<div class="od-inline-new">
                      <input type="text" id="odAiNewReasonInput" value="${esc(f.newReasonName)}" placeholder="New ${esc(primaryParty)} reason...">
                      <button type="button" class="sm pri" id="odAiSaveNewReason">Add</button>
                    </div>`
                  : ''
              }
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label>Start date *
                <input type="date" id="odAiTagStart" value="${esc(f.startDate)}">
              </label>
              <label>End date <span class="mut" style="font-weight:400">(blank = still off)</span>
                <input type="date" id="odAiTagEnd" value="${esc(f.endDate)}">
              </label>
            </div>

            <div class="od-quick-row">
              ${
                date && (f.startDate !== date || f.endDate !== date || f.ongoing)
                  ? `<button type="button" class="od-quick-btn" id="odAiTagThisDay">This day (${esc(fmtDateShort(date))})</button>`
                  : ''
              }
              <button type="button" class="od-quick-btn ${!isAutoCount && f.endDate === f.startDate ? 'on' : ''}" data-ai-qspan="1">1 day</button>
              <button type="button" class="od-quick-btn" data-ai-qspan="2">2d</button>
              <button type="button" class="od-quick-btn" data-ai-qspan="3">3d</button>
              <button type="button" class="od-quick-btn ${isAutoCount ? 'on' : ''}" id="odAiTagAutoCount">Still off (auto-count)</button>
            </div>

            <div class="od-preview-bar ${isAutoCount ? 'ongoing' : ''}" style="${badRange ? 'background:#fef2f2;border-color:#fecaca;color:#991b1b' : ''}">
              <span>${esc(preview)}</span>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
              <label>Truck # *
                <input type="text" id="odAiTagUnit" value="${esc(f.unit)}" placeholder="e.g. 102" list="odAiUnitDatalist">
                <datalist id="odAiUnitDatalist">
                  ${(curBs?.trucks || []).map((t) => `<option value="${esc(t.unit)}">${esc(t.driver || '')}</option>`).join('')}
                </datalist>
              </label>
              <label>Driver
                <input type="text" id="odAiTagDriver" value="${esc(f.driver)}" placeholder="Auto-filled">
              </label>
              <label>Load #
                <input type="text" id="odAiTagLoadNo" value="${esc(f.loadNo)}" placeholder="Optional">
              </label>
            </div>

            <div>
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px">
                <span style="font-size:12px;font-weight:600;color:var(--mut)">Note (optional)</span>
                <div style="display:flex;align-items:center;gap:8px">
                  ${f.note ? `<button type="button" class="od-quick-btn" id="odAiTagClearNote" style="padding:1px 7px;font-size:11px">Clear</button>` : ''}
                  <span class="od-word-count ${wc > 400 ? 'over' : ''}" id="odAiTagWordCount">${wc} / 400 words</span>
                </div>
              </div>
              <textarea id="odAiTagNote" rows="2" placeholder="What happened, shop location, home time details...">${esc(f.note)}</textarea>
            </div>

            <div style="display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:4px">
              <button type="button" class="pri" id="odAiTagSaveBtn" ${f.saving || badRange || wc > 400 ? 'disabled' : ''}>
                ${f.saving ? 'Saving…' : f.editingId ? 'Save Tag Changes' : '+ Save Tag'}
              </button>
            </div>
          </div>

          <!-- Pinned Load Messages for Reference -->
          ${
            dayGaps.length
              ? dayGaps
                  .map((g) => `${renderPinnedCard('Previous Load (DEL)', g.prevLoad)}${renderPinnedCard('Next Load (PU)', g.nextLoad)}`)
                  .join('')
              : dayLoads.length
              ? dayLoads.map((l, idx) => renderPinnedCard(`Pinned Load ${idx + 1}`, l)).join('')
              : `<div class="od-empty" style="padding:18px 12px">
                  <h3>No pinned load on ${esc(fmtDateShort(date || ''))}</h3>
                  <p>No pinned message in "${esc(curTruck.chatTitle)}" covers this date. You can tag this day above.</p>
                </div>`
          }
        </div>

        <div class="od-drawer-foot">
          <button type="button" id="odDrClose2">Close</button>
          <button type="button" id="odAiOpenFullLogger">Full Logger (Calendar)</button>
        </div>`;

      // Wire header/footer buttons
      document.getElementById('odDrClose')?.addEventListener('click', closeDrawer);
      document.getElementById('odDrClose2')?.addEventListener('click', closeDrawer);
      document.getElementById('odAiOpenFullLogger')?.addEventListener('click', () => {
        openLogDrawer(null, {
          unit: f.unit,
          driver: f.driver,
          startDate: f.startDate,
          endDate: f.ongoing ? '' : f.endDate,
          parties: f.parties,
          loadNo: f.loadNo,
          note: f.note,
        });
      });

      // Wire existing tag Edit / Delete buttons
      const existingById = new Map(existingTags.map((o) => [o.id, o]));
      dr.querySelectorAll('[data-ai-tag-edit]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const o = existingById.get(btn.dataset.aiTagEdit);
          if (!o) return;
          const ps = incParties(o);
          tagForm = {
            editingId: o.id,
            expectedVersion: o.version,
            unit: o.unit || curTruck.unit || '',
            driver: o.driver || curTruck.driver || '',
            startDate: o.startDate,
            endDate: o.ongoing ? '' : o.endDate || o.startDate,
            ongoing: Boolean(o.ongoing),
            parties: [...ps],
            reasonId: o.reasonId || '',
            loadNo: o.loadNo || '',
            note: o.note || '',
            addingReason: false,
            newReasonName: '',
            saving: false,
            error: '',
          };
          paintDrawer();
          document.getElementById('odAiTagCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      });

      dr.querySelectorAll('[data-ai-tag-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const o = existingById.get(btn.dataset.aiTagDel);
          if (!o) return;
          const deleted = await confirmAndDeleteIncident(o, { closeAfter: false });
          if (deleted) {
            const refreshedTruck = (state.aiAudit.result?.trucks || []).find((t) => t.chatId === curTruck.chatId);
            if (refreshedTruck) curTruck = refreshedTruck;
            if (tagForm.editingId === o.id) tagForm = makeFreshTagForm();
            paintDrawer();
          }
        });
      });

      document.getElementById('odAiTagCancelEdit')?.addEventListener('click', () => {
        tagForm = makeFreshTagForm();
        paintDrawer();
      });

      // Wire cause tag multi-select buttons
      dr.querySelectorAll('[data-ai-pick-party]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const picked = btn.dataset.aiPickParty;
          const cur = [...f.parties];
          const idx = cur.indexOf(picked);
          if (idx >= 0) cur.splice(idx, 1);
          else cur.push(picked);
          f.parties = cur;
          f.error = '';
          const reasons = (state.bootstrap?.reasons || []);
          const curReason = reasons.find((r) => r.id === f.reasonId);
          if (!curReason || !cur.includes(curReason.party)) {
            const firstReason = cur.length ? reasons.find((r) => r.party === cur[0] && r.active) : null;
            f.reasonId = firstReason ? firstReason.id : '';
          }
          f.addingReason = false;
          paintDrawer();
        });
      });

      document.getElementById('odAiTagReason')?.addEventListener('change', (e) => {
        f.reasonId = e.target.value;
      });

      document.getElementById('odAiToggleNewReason')?.addEventListener('click', () => {
        f.addingReason = !f.addingReason;
        paintDrawer();
        if (f.addingReason) document.getElementById('odAiNewReasonInput')?.focus();
      });

      document.getElementById('odAiNewReasonInput')?.addEventListener('input', (e) => {
        f.newReasonName = e.target.value;
      });
      document.getElementById('odAiNewReasonInput')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          document.getElementById('odAiSaveNewReason')?.click();
        }
      });

      document.getElementById('odAiSaveNewReason')?.addEventListener('click', async () => {
        const name = f.newReasonName.trim();
        const party = f.parties[0];
        if (!name || !party) return;
        try {
          const res = await api('/offdays/reasons', 'POST', { party, name });
          state.bootstrap.reasons = res.reasons;
          f.reasonId = res.reason.id;
          f.addingReason = false;
          f.newReasonName = '';
          toast(`Added reason "${res.reason.name}"`);
          paintDrawer();
        } catch (err) {
          f.error = err.message;
          paintDrawer();
        }
      });

      // Wire date controls
      document.getElementById('odAiTagStart')?.addEventListener('change', (e) => {
        f.startDate = e.target.value;
        if (!f.endDate) f.ongoing = true;
        paintDrawer();
      });
      document.getElementById('odAiTagEnd')?.addEventListener('change', (e) => {
        f.endDate = e.target.value;
        f.ongoing = !f.endDate;
        paintDrawer();
      });
      document.getElementById('odAiTagThisDay')?.addEventListener('click', () => {
        if (!date) return;
        f.startDate = date;
        f.endDate = date;
        f.ongoing = false;
        paintDrawer();
      });
      dr.querySelectorAll('[data-ai-qspan]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const n = Number(btn.dataset.aiQspan);
          if (!f.startDate) f.startDate = date || today;
          f.endDate = shiftDateYmd(f.startDate, n - 1);
          f.ongoing = false;
          paintDrawer();
        });
      });
      document.getElementById('odAiTagAutoCount')?.addEventListener('click', () => {
        f.endDate = '';
        f.ongoing = true;
        paintDrawer();
      });

      // Wire unit/driver/load/note inputs
      document.getElementById('odAiTagUnit')?.addEventListener('input', (e) => {
        f.unit = e.target.value.trim().toUpperCase();
        const match = (state.bootstrap?.trucks || []).find(
          (t) => t.unit.toLowerCase() === f.unit.toLowerCase()
        );
        if (match?.driver && !f.driver) {
          f.driver = match.driver;
          const dInp = document.getElementById('odAiTagDriver');
          if (dInp) dInp.value = f.driver;
        }
      });
      document.getElementById('odAiTagDriver')?.addEventListener('input', (e) => {
        f.driver = e.target.value;
      });
      document.getElementById('odAiTagLoadNo')?.addEventListener('input', (e) => {
        f.loadNo = e.target.value;
      });
      document.getElementById('odAiTagClearNote')?.addEventListener('click', () => {
        f.note = '';
        paintDrawer();
      });
      document.getElementById('odAiTagNote')?.addEventListener('input', (e) => {
        f.note = e.target.value;
        const nWc = wordCount(f.note);
        const el = document.getElementById('odAiTagWordCount');
        if (el) {
          el.textContent = `${nWc} / 400 words`;
          el.classList.toggle('over', nWc > 400);
        }
        const sub = document.getElementById('odAiTagSaveBtn');
        if (sub) sub.disabled = f.saving || nWc > 400;
      });

      // Wire Save Tag button
      document.getElementById('odAiTagSaveBtn')?.addEventListener('click', async () => {
        if (f.saving) return;
        f.error = '';

        if (!f.unit.trim()) {
          f.error = 'Please enter a Truck / Unit number.';
          return paintDrawer();
        }
        if (!f.startDate) {
          f.error = 'Please select a start date.';
          return paintDrawer();
        }
        const isOngoing = !f.endDate || f.ongoing;
        if (!isOngoing && f.endDate && f.endDate < f.startDate) {
          f.error = 'End date cannot be before start date.';
          return paintDrawer();
        }
        if (!f.parties.length) {
          f.error = 'Please select at least one cause tag.';
          return paintDrawer();
        }
        if (!f.reasonId) {
          f.error = 'Please choose a reason.';
          return paintDrawer();
        }

        f.saving = true;
        paintDrawer();

        const payload = {
          unit: f.unit.trim(),
          driver: f.driver.trim(),
          startDate: f.startDate,
          endDate: isOngoing ? '' : f.endDate,
          ongoing: isOngoing,
          hoursLost: null,
          party: f.parties[0],
          parties: [...f.parties],
          reasonId: f.reasonId,
          loadNo: f.loadNo.trim(),
          note: f.note.trim(),
        };

        try {
          const tagNames = f.parties.join(' + ');
          if (f.editingId) {
            await api(`/offdays/incidents/${encodeURIComponent(f.editingId)}`, 'PATCH', {
              ...payload,
              expectedVersion: f.expectedVersion,
            });
            toast(`Updated ${tagNames} tag for Unit ${payload.unit}`);
          } else {
            await api('/offdays/incidents', 'POST', payload);
            toast(`Added ${tagNames} tag for Unit ${payload.unit} — synced to Weeks & Trucks`);
          }
          await loadBootstrap(true);
          host().refreshBadges();
          await refreshAiAuditResult();
          const body = document.getElementById('odTabBody');
          if (body && state.tab === 'ai-audit') paintAiAudit(body);
          const refreshedTruck = (state.aiAudit.result?.trucks || []).find(
            (t) => t.chatId === curTruck.chatId
          );
          if (refreshedTruck) curTruck = refreshedTruck;
          tagForm = makeFreshTagForm();
          paintDrawer();
        } catch (err) {
          f.saving = false;
          f.error = err.message || 'Could not save tag. Your input was preserved — please try again.';
          paintDrawer();
        }
      });
    };

    paintDrawer();
    if (opts.focusTag) {
      setTimeout(() => document.getElementById('odAiTagCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 40);
    }
  }

  // ───────────────────────── TAB: FLEET STATUS ─────────────────────────
  const fsMonthStart = (ym) => `${ym}-01`;
  const fsMonthEnd = (ym) => {
    const [y, m] = ym.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return `${ym}-${String(last).padStart(2, '0')}`;
  };

  const fmtFsNum = (n) => {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return '0';
    const v = Math.round(Number(n) * 100) / 100;
    return String(v);
  };

  const fsNatCompare = (a, b) =>
    String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });

  function fsEnsureDates() {
    const fs = state.fleetStatus;
    const today = state.bootstrap?.today || new Date().toISOString().slice(0, 10);
    const curYm = today.slice(0, 7);
    if (!fs.startDate || !fs.endDate) {
      fs.preset = 'this_month';
      fs.startDate = fsMonthStart(curYm);
      fs.endDate = fsMonthEnd(curYm);
    }
  }

  function fsExportUrl() {
    const fs = state.fleetStatus;
    const qs = new URLSearchParams({
      startDate: fs.startDate,
      endDate: fs.endDate,
      filter: fs.filter,
      q: fs.q.trim(),
      sortBy: fs.sortBy,
      sortDir: fs.sortDir,
    });
    return `/api/offdays/fleet-status/export.xlsx?${qs.toString()}`;
  }

  function fsFilterAndSort(rows) {
    const fs = state.fleetStatus;
    const q = fs.q.trim().toLowerCase();
    const filtered = (rows || []).filter((r) => {
      if (fs.filter === 'active' && r.status !== 'active') return false;
      if (fs.filter === 'inactive' && r.status !== 'inactive') return false;
      if (fs.filter === 'was_inactive' && !r.wasInactive) return false;
      if (fs.filter === 'left' && r.status !== 'left') return false;
      if (q) {
        const hay = `${r.unit || ''} ${r.owner || ''} ${r.driver || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const statusOrder = { active: 0, inactive: 1, left: 2 };
    const dir = fs.sortDir === 'desc' ? -1 : 1;

    return filtered.sort((a, b) => {
      let cmp = 0;
      switch (fs.sortBy) {
        case 'owner':
          cmp = (a.owner || '').localeCompare(b.owner || '', undefined, { sensitivity: 'base' });
          break;
        case 'driver':
          cmp = (a.driver || '').localeCompare(b.driver || '', undefined, { sensitivity: 'base' });
          break;
        case 'status':
          cmp = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
          break;
        case 'supposed':
          cmp = (a.supposed || 0) - (b.supposed || 0);
          break;
        case 'worked':
          cmp = (a.worked || 0) - (b.worked || 0);
          break;
        case 'inactive':
          cmp = (a.inactive || 0) - (b.inactive || 0);
          break;
        case 'otherOff':
          cmp = (a.otherOff || 0) - (b.otherOff || 0);
          break;
        case 'inactiveRanges': {
          const ak = a.inactiveRanges?.[0]?.startDate || '9999-99-99';
          const bk = b.inactiveRanges?.[0]?.startDate || '9999-99-99';
          cmp = ak.localeCompare(bk);
          break;
        }
        case 'unit':
        default:
          cmp = fsNatCompare(a.unit, b.unit);
          break;
      }
      return cmp !== 0 ? cmp * dir : fsNatCompare(a.unit, b.unit);
    });
  }

  function fsSummarize(rows) {
    const sum = (list) => {
      const supposed = Math.round(list.reduce((a, r) => a + (r.supposed || 0), 0) * 100) / 100;
      const inactive = Math.round(list.reduce((a, r) => a + (r.inactive || 0), 0) * 100) / 100;
      const otherOff = Math.round(list.reduce((a, r) => a + (r.otherOff || 0), 0) * 100) / 100;
      const worked = Math.round(Math.max(0, supposed - inactive - otherOff) * 100) / 100;
      return { trucks: list.length, supposed, worked, inactive, otherOff };
    };
    return {
      totals: sum(rows),
      groupTotals: {
        active: sum(rows.filter((r) => r.status === 'active')),
        inactive: sum(rows.filter((r) => r.status === 'inactive')),
        left: sum(rows.filter((r) => r.status === 'left')),
      },
    };
  }

  function fsStatusBadge(row) {
    const cls = row.status === 'active' ? 'active' : row.status === 'inactive' ? 'inactive' : 'left';
    const lbl = row.status === 'active' ? 'Active' : row.status === 'inactive' ? 'Inactive' : 'Left';
    const extra = row.status === 'left' && row.leftDate ? ` title="Left ${esc(row.leftDate)}"` : '';
    return `<span class="od-fs-status ${cls}"${extra}><span class="od-fs-dot" aria-hidden="true"></span>${lbl}</span>`;
  }

  async function loadFleetStatusData(container) {
    const fs = state.fleetStatus;
    fsEnsureDates();
    if (fs.endDate < fs.startDate) {
      fs.loading = false;
      fs.error = 'End date cannot be before start date.';
      paintFleetStatusBody(container);
      return;
    }

    fs.loading = true;
    fs.error = '';
    paintFleetStatusBody(container);

    try {
      const qs = new URLSearchParams({ startDate: fs.startDate, endDate: fs.endDate });
      const data = await api(`/offdays/fleet-status?${qs.toString()}`);
      fs.data = data;
      fs.loading = false;
      fs.error = '';
    } catch (err) {
      if (err.message === 'Signed out') return;
      fs.loading = false;
      fs.error = err.message || 'Could not load Fleet Status data.';
    }
    paintFleetStatusBody(container);
  }

  async function renderFleetStatus(container) {
    fsEnsureDates();
    const fs = state.fleetStatus;

    container.innerHTML = `
      <div class="od-fs-wrap">
        <div class="od-card od-fs-controls">
          <div class="od-fs-top-row">
            <div class="od-fs-range-group">
              <div class="od-seg" role="group" aria-label="Date range preset">
                <button type="button" data-fs-preset="this_month" class="${fs.preset === 'this_month' ? 'on' : ''}">This month</button>
                <button type="button" data-fs-preset="last_month" class="${fs.preset === 'last_month' ? 'on' : ''}">Last month</button>
                <button type="button" data-fs-preset="custom" class="${fs.preset === 'custom' ? 'on' : ''}">Custom</button>
              </div>
              <div class="od-fs-custom-dates" id="odFsCustomWrap" ${fs.preset === 'custom' ? '' : 'hidden'}>
                <label class="od-fs-date-lbl">
                  <span>From</span>
                  <input type="date" id="odFsFrom" value="${esc(fs.startDate)}">
                </label>
                <label class="od-fs-date-lbl">
                  <span>To</span>
                  <input type="date" id="odFsTo" value="${esc(fs.endDate)}">
                </label>
                <button type="button" class="sm pri" id="odFsApplyCustom">Apply</button>
              </div>
              <span class="mut od-fs-range-note" id="odFsRangeNote"></span>
            </div>

            <div class="od-fs-right-actions">
              <a class="od-dl-btn od-fs-export-btn" id="odFsExportBtn" href="${esc(fsExportUrl())}" download>
                <span aria-hidden="true">↓</span>
                <span>Export Excel</span>
              </a>
            </div>
          </div>

          <div class="od-fs-filter-row">
            <div class="od-fs-chips" id="odFsFilterChips" role="group" aria-label="Status filter"></div>
            <div class="od-fs-search-wrap">
              <input
                type="search"
                id="odFsSearch"
                placeholder="Search unit, owner, or driver…"
                value="${esc(fs.q)}"
                aria-label="Search by unit, owner, or driver"
              >
            </div>
          </div>
        </div>

        <div id="odFsBody"></div>
      </div>
    `;

    // Wire preset buttons
    container.querySelectorAll('[data-fs-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.fsPreset;
        const today = state.bootstrap?.today || new Date().toISOString().slice(0, 10);
        const curYm = today.slice(0, 7);
        fs.preset = preset;
        container.querySelectorAll('[data-fs-preset]').forEach((b) => b.classList.toggle('on', b.dataset.fsPreset === preset));
        const customWrap = container.querySelector('#odFsCustomWrap');
        if (customWrap) customWrap.hidden = preset !== 'custom';

        if (preset === 'this_month') {
          fs.startDate = fsMonthStart(curYm);
          fs.endDate = fsMonthEnd(curYm);
          const fromEl = container.querySelector('#odFsFrom');
          const toEl = container.querySelector('#odFsTo');
          if (fromEl) fromEl.value = fs.startDate;
          if (toEl) toEl.value = fs.endDate;
          loadFleetStatusData(container);
        } else if (preset === 'last_month') {
          const prev = shiftMonth(curYm, -1);
          fs.startDate = fsMonthStart(prev);
          fs.endDate = fsMonthEnd(prev);
          const fromEl = container.querySelector('#odFsFrom');
          const toEl = container.querySelector('#odFsTo');
          if (fromEl) fromEl.value = fs.startDate;
          if (toEl) toEl.value = fs.endDate;
          loadFleetStatusData(container);
        }
      });
    });

    const applyCustomRange = () => {
      const fromVal = container.querySelector('#odFsFrom')?.value || '';
      const toVal = container.querySelector('#odFsTo')?.value || '';
      if (!fromVal || !toVal) {
        fs.error = 'Choose both From and To dates.';
        paintFleetStatusBody(container);
        return;
      }
      fs.preset = 'custom';
      fs.startDate = fromVal;
      fs.endDate = toVal;
      loadFleetStatusData(container);
    };

    container.querySelector('#odFsApplyCustom')?.addEventListener('click', applyCustomRange);
    container.querySelector('#odFsFrom')?.addEventListener('change', () => {
      const f = container.querySelector('#odFsFrom')?.value;
      const t = container.querySelector('#odFsTo')?.value;
      if (f && t && f <= t) applyCustomRange();
    });
    container.querySelector('#odFsTo')?.addEventListener('change', () => {
      const f = container.querySelector('#odFsFrom')?.value;
      const t = container.querySelector('#odFsTo')?.value;
      if (f && t && f <= t) applyCustomRange();
    });

    container.querySelector('#odFsSearch')?.addEventListener('input', (e) => {
      fs.q = e.target.value || '';
      paintFleetStatusBody(container);
    });

    await loadFleetStatusData(container);
  }

  function paintFleetStatusBody(container) {
    const fs = state.fleetStatus;
    const bodyEl = container.querySelector('#odFsBody');
    const chipsEl = container.querySelector('#odFsFilterChips');
    const noteEl = container.querySelector('#odFsRangeNote');
    const exportBtn = container.querySelector('#odFsExportBtn');
    if (!bodyEl) return;

    if (exportBtn) {
      exportBtn.href = fsExportUrl();
      exportBtn.classList.toggle('disabled', fs.loading || Boolean(fs.error));
    }

    // Update range caption
    if (noteEl) {
      if (fs.data) {
        const eff = fs.data.effectiveEndDate;
        const clipped = eff && eff < fs.data.endDate;
        noteEl.textContent = eff
          ? `${fmtDateShort(fs.data.startDate)} – ${fmtDateShort(eff)}${clipped ? ' (up to today)' : ''}`
          : `${fmtDateShort(fs.data.startDate)} – ${fmtDateShort(fs.data.endDate)} (future range)`;
      } else if (fs.startDate && fs.endDate) {
        noteEl.textContent = `${fmtDateShort(fs.startDate)} – ${fmtDateShort(fs.endDate)}`;
      }
    }

    // Update filter chips (keep counts synced to current report)
    if (chipsEl) {
      const counts = fs.data?.counts || { all: 0, active: 0, inactive: 0, was_inactive: 0, left: 0 };
      const filters = [
        { id: 'all', label: 'All', count: counts.all },
        { id: 'active', label: 'Active now', count: counts.active, tone: 'active' },
        { id: 'inactive', label: 'Inactive now', count: counts.inactive, tone: 'inactive' },
        { id: 'was_inactive', label: 'Was inactive', count: counts.was_inactive },
        { id: 'left', label: 'Left', count: counts.left, tone: 'left' },
      ];
      chipsEl.innerHTML = filters
        .map(
          (f) => `
          <button type="button" class="od-chip od-fs-chip ${f.tone || ''} ${fs.filter === f.id ? 'on' : ''}" data-fs-filter="${f.id}">
            <span>${esc(f.label)}</span>
            ${fs.data ? `<span class="od-fs-chip-cnt od-num">${f.count}</span>` : ''}
          </button>`
        )
        .join('');
      chipsEl.querySelectorAll('[data-fs-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          fs.filter = btn.dataset.fsFilter;
          paintFleetStatusBody(container);
        });
      });
    }

    // Loading state
    if (fs.loading) {
      bodyEl.innerHTML = `
        <div class="od-fs-kpis">
          <div class="od-skel" style="height:92px"></div>
          <div class="od-skel" style="height:92px"></div>
          <div class="od-skel" style="height:92px"></div>
          <div class="od-skel" style="height:92px"></div>
        </div>
        <div class="od-skel" style="height:340px;margin-top:16px"></div>
      `;
      return;
    }

    // Error state
    if (fs.error) {
      bodyEl.innerHTML = `
        <div class="od-error-box">
          <strong>Could not load Fleet Status</strong>
          <span>${esc(fs.error)}</span>
          <div style="margin-top:6px"><button type="button" class="sm" id="odFsRetryBtn">Retry</button></div>
        </div>
      `;
      bodyEl.querySelector('#odFsRetryBtn')?.addEventListener('click', () => loadFleetStatusData(container));
      return;
    }

    const report = fs.data;
    if (!report) return;

    const rows = fsFilterAndSort(report.rows);
    const { totals, groupTotals } = fsSummarize(rows);
    const pct = (part) => (totals.supposed > 0 ? `${((part / totals.supposed) * 100).toFixed(1)}% of supposed` : '—');

    const sortArrow = (key) => {
      if (fs.sortBy !== key) return `<span class="od-fs-sort-ico" aria-hidden="true">↕</span>`;
      return `<span class="od-fs-sort-ico active" aria-hidden="true">${fs.sortDir === 'asc' ? '▲' : '▼'}</span>`;
    };

    const thSort = (key, label, isNum = false) => `
      <th class="${isNum ? 'num' : ''}" aria-sort="${fs.sortBy === key ? (fs.sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}">
        <button type="button" class="od-fs-th-btn ${isNum ? 'num' : ''} ${fs.sortBy === key ? 'on' : ''}" data-fs-sort="${key}">
          <span>${esc(label)}</span>${sortArrow(key)}
        </button>
      </th>`;

    const summaryCardsHtml = `
      <div class="od-fs-kpis">
        <div class="od-kpi">
          <div class="od-kpi-lbl">Supposed</div>
          <div class="od-kpi-val od-num">${esc(fmtFsNum(totals.supposed))}</div>
          <div class="od-kpi-meaning">${totals.trucks} truck${totals.trucks === 1 ? '' : 's'} shown</div>
        </div>
        <div class="od-kpi od-fs-kpi-worked">
          <div class="od-kpi-lbl">Worked</div>
          <div class="od-kpi-val od-num" style="color:var(--ok)">${esc(fmtFsNum(totals.worked))}</div>
          <div class="od-kpi-meaning">${esc(pct(totals.worked))}</div>
        </div>
        <div class="od-kpi od-fs-kpi-inactive">
          <div class="od-kpi-lbl">Inactive (HR/No driver)</div>
          <div class="od-kpi-val od-num" style="color:var(--bad)">${esc(fmtFsNum(totals.inactive))}</div>
          <div class="od-kpi-meaning">${esc(pct(totals.inactive))}</div>
        </div>
        <div class="od-kpi">
          <div class="od-kpi-lbl">Other off</div>
          <div class="od-kpi-val od-num">${esc(fmtFsNum(totals.otherOff))}</div>
          <div class="od-kpi-meaning">${esc(pct(totals.otherOff))} · includes all home time</div>
        </div>
      </div>
    `;

    if (!rows.length) {
      const hasFilters = fs.filter !== 'all' || fs.q.trim() !== '';
      bodyEl.innerHTML = `
        ${summaryCardsHtml}
        <div class="od-card" style="margin-top:16px">
          <div class="od-empty">
            <h3>${hasFilters ? 'No trucks match your filters' : 'No fleet trucks found'}</h3>
            <p>${
              hasFilters
                ? 'Try clearing your search or switching back to "All" trucks.'
                : 'Add trucks in Settings → Fleet Active Periods to see their status here.'
            }</p>
            ${hasFilters ? `<button type="button" class="sm pri" id="odFsClearFilters">Clear filters</button>` : ''}
          </div>
        </div>
      `;
      bodyEl.querySelector('#odFsClearFilters')?.addEventListener('click', () => {
        fs.filter = 'all';
        fs.q = '';
        const sEl = container.querySelector('#odFsSearch');
        if (sEl) sEl.value = '';
        paintFleetStatusBody(container);
      });
      return;
    }

    const rowByUnit = new Map(rows.map((r) => [r.unit, r]));

    bodyEl.innerHTML = `
      ${summaryCardsHtml}
      <div class="od-card flush" style="margin-top:16px">
        <div class="od-fs-tbl-head">
          <div>
            <h3 class="od-card-title" style="margin:0">Fleet Status (${rows.length} truck${rows.length === 1 ? '' : 's'})</h3>
            <p class="od-card-sub" style="margin:2px 0 0">Click any truck to inspect its day-by-day timeline · Partial days count as hours / 24</p>
          </div>
        </div>
        <div class="od-fs-table-scroll">
          <table class="od-fs-table">
            <thead>
              <tr>
                ${thSort('unit', 'Unit')}
                ${thSort('owner', 'Owner')}
                ${thSort('driver', 'Driver')}
                ${thSort('status', 'Status')}
                ${thSort('supposed', 'Supposed', true)}
                ${thSort('worked', 'Worked', true)}
                ${thSort('inactive', 'Inactive', true)}
                ${thSort('otherOff', 'Other off', true)}
                ${thSort('inactiveRanges', 'Inactive date ranges')}
              </tr>
            </thead>
            <tbody>
              ${rows
                .map(
                  (r) => `
                <tr class="od-fs-row" tabindex="0" data-fs-unit="${esc(r.unit)}" title="Click to view day-by-day timeline for Unit ${esc(r.unit)}">
                  <td class="od-fs-unit"><strong>${esc(r.unit)}</strong></td>
                  <td>${r.owner ? esc(r.owner) : '<span class="mut">—</span>'}</td>
                  <td>${r.driver ? esc(r.driver) : '<span class="mut">—</span>'}</td>
                  <td>${fsStatusBadge(r)}</td>
                  <td class="num od-num">${esc(fmtFsNum(r.supposed))}</td>
                  <td class="num od-num od-fs-val-worked">${esc(fmtFsNum(r.worked))}</td>
                  <td class="num od-num ${r.inactive > 0 ? 'od-fs-val-inactive' : 'mut'}">${esc(fmtFsNum(r.inactive))}</td>
                  <td class="num od-num ${r.otherOff > 0 ? '' : 'mut'}">${esc(fmtFsNum(r.otherOff))}</td>
                  <td class="od-fs-ranges">${
                    r.inactiveRangesText
                      ? `<span class="od-fs-range-pill">${esc(r.inactiveRangesText)}</span>`
                      : '<span class="mut">—</span>'
                  }</td>
                </tr>`
                )
                .join('')}
            </tbody>
            <tfoot>
              <tr class="od-fs-total-row">
                <td colspan="4"><strong>Total</strong> <span class="mut" style="font-weight:500">(${totals.trucks} truck${totals.trucks === 1 ? '' : 's'})</span></td>
                <td class="num od-num"><strong>${esc(fmtFsNum(totals.supposed))}</strong></td>
                <td class="num od-num od-fs-val-worked"><strong>${esc(fmtFsNum(totals.worked))}</strong></td>
                <td class="num od-num ${totals.inactive > 0 ? 'od-fs-val-inactive' : ''}"><strong>${esc(fmtFsNum(totals.inactive))}</strong></td>
                <td class="num od-num"><strong>${esc(fmtFsNum(totals.otherOff))}</strong></td>
                <td></td>
              </tr>
              <tr class="od-fs-group-row">
                <td colspan="4">
                  <span class="od-fs-status active"><span class="od-fs-dot" aria-hidden="true"></span>Active now</span>
                  <span class="mut od-fs-grp-cnt">${groupTotals.active.trucks} truck${groupTotals.active.trucks === 1 ? '' : 's'}</span>
                </td>
                <td class="num od-num">${esc(fmtFsNum(groupTotals.active.supposed))}</td>
                <td class="num od-num od-fs-val-worked">${esc(fmtFsNum(groupTotals.active.worked))}</td>
                <td class="num od-num ${groupTotals.active.inactive > 0 ? 'od-fs-val-inactive' : 'mut'}">${esc(fmtFsNum(groupTotals.active.inactive))}</td>
                <td class="num od-num ${groupTotals.active.otherOff > 0 ? '' : 'mut'}">${esc(fmtFsNum(groupTotals.active.otherOff))}</td>
                <td></td>
              </tr>
              <tr class="od-fs-group-row">
                <td colspan="4">
                  <span class="od-fs-status inactive"><span class="od-fs-dot" aria-hidden="true"></span>Inactive now</span>
                  <span class="mut od-fs-grp-cnt">${groupTotals.inactive.trucks} truck${groupTotals.inactive.trucks === 1 ? '' : 's'}</span>
                </td>
                <td class="num od-num">${esc(fmtFsNum(groupTotals.inactive.supposed))}</td>
                <td class="num od-num od-fs-val-worked">${esc(fmtFsNum(groupTotals.inactive.worked))}</td>
                <td class="num od-num ${groupTotals.inactive.inactive > 0 ? 'od-fs-val-inactive' : 'mut'}">${esc(fmtFsNum(groupTotals.inactive.inactive))}</td>
                <td class="num od-num ${groupTotals.inactive.otherOff > 0 ? '' : 'mut'}">${esc(fmtFsNum(groupTotals.inactive.otherOff))}</td>
                <td></td>
              </tr>
              <tr class="od-fs-group-row">
                <td colspan="4">
                  <span class="od-fs-status left"><span class="od-fs-dot" aria-hidden="true"></span>Left</span>
                  <span class="mut od-fs-grp-cnt">${groupTotals.left.trucks} truck${groupTotals.left.trucks === 1 ? '' : 's'}</span>
                </td>
                <td class="num od-num">${esc(fmtFsNum(groupTotals.left.supposed))}</td>
                <td class="num od-num od-fs-val-worked">${esc(fmtFsNum(groupTotals.left.worked))}</td>
                <td class="num od-num ${groupTotals.left.inactive > 0 ? 'od-fs-val-inactive' : 'mut'}">${esc(fmtFsNum(groupTotals.left.inactive))}</td>
                <td class="num od-num ${groupTotals.left.otherOff > 0 ? '' : 'mut'}">${esc(fmtFsNum(groupTotals.left.otherOff))}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;

    // Wire column sorting
    bodyEl.querySelectorAll('[data-fs-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.fsSort;
        if (fs.sortBy === key) {
          fs.sortDir = fs.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          fs.sortBy = key;
          fs.sortDir = key === 'supposed' || key === 'worked' || key === 'inactive' || key === 'otherOff' ? 'desc' : 'asc';
        }
        paintFleetStatusBody(container);
      });
    });

    // Wire row click / keyboard Enter to open day-by-day timeline
    bodyEl.querySelectorAll('.od-fs-row').forEach((tr) => {
      const open = () => {
        const truck = rowByUnit.get(tr.dataset.fsUnit);
        if (truck) openFleetStatusTimelineDrawer(truck, report);
      };
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });
  }

  function openFleetStatusTimelineDrawer(truck, report) {
    openDrawer('fleet-timeline', 600);
    const dr = document.getElementById('odDrawer');
    if (!dr) return;

    const paint = () => {
      const onlyOff = state.fleetStatus.timelineOnlyOff;
      const allDays = truck.timeline || [];
      const shownDays = onlyOff
        ? allDays.filter((d) => d.inactive > 0 || d.otherOff > 0 || (d.ignoredIncidents && d.ignoredIncidents.length > 0))
        : allDays;

      const periodsText = (truck.fleetPeriods || [])
        .map((p) => `${fmtDateShort(p.activeFrom)} – ${p.activeTo ? fmtDateShort(p.activeTo) : 'Present'}`)
        .join(', ');

      const dayBadge = (d) => {
        if (d.future) return `<span class="od-fs-day-badge future">Future</span>`;
        if (!d.inFleet) return `<span class="od-fs-day-badge left">Not in fleet</span>`;
        if (d.kind === 'inactive') return `<span class="od-fs-day-badge inactive">Inactive (HR)</span>`;
        if (d.kind === 'other_off') return `<span class="od-fs-day-badge other">Other off</span>`;
        if (d.kind === 'partial') {
          const parts = [];
          if (d.worked > 0) parts.push(`${fmtFsNum(d.worked)}d worked`);
          if (d.inactive > 0) parts.push(`${fmtFsNum(d.inactive)}d inactive`);
          if (d.otherOff > 0) parts.push(`${fmtFsNum(d.otherOff)}d off`);
          return `<span class="od-fs-day-badge partial">${esc(parts.join(' · '))}</span>`;
        }
        return `<span class="od-fs-day-badge active">Worked</span>`;
      };

      const renderIncNotes = (list, ignored = false) => {
        if (!list || !list.length) return '';
        return list
          .map((inc) => {
            const hrs = inc.hoursLost !== null ? ` (${fmtFsNum(inc.hoursLost)}h)` : '';
            const ong = inc.ongoing ? ' · Still off' : '';
            const load = inc.loadNo ? ` · Load #${esc(inc.loadNo)}` : '';
            return `
              <div class="od-fs-tl-inc ${ignored ? 'ignored' : ''}">
                <div class="od-fs-tl-inc-head">
                  ${partyPills(inc.parties)}
                  <span class="od-fs-tl-reason">${esc(inc.reasonName)}${esc(hrs)}${esc(ong)}${load}</span>
                  ${ignored ? `<span class="od-fs-ignored-tag">Not counted (outside fleet period)</span>` : ''}
                </div>
                ${inc.note ? `<div class="od-fs-tl-note">${esc(inc.note)}</div>` : ''}
              </div>`;
          })
          .join('');
      };

      dr.innerHTML = `
        <div class="od-drawer-head">
          <div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
              <h2 style="margin:0">Unit ${esc(truck.unit)}</h2>
              ${fsStatusBadge(truck)}
            </div>
            <div class="mut" style="font-size:12.5px;margin-top:4px">
              ${truck.owner ? `Owner: <strong>${esc(truck.owner)}</strong> · ` : ''}
              ${truck.driver ? `Driver: <strong>${esc(truck.driver)}</strong> · ` : ''}
              ${esc(fmtDateShort(report.startDate))} – ${esc(fmtDateShort(report.effectiveEndDate || report.endDate))}
            </div>
            ${periodsText ? `<div class="mut" style="font-size:12px;margin-top:2px">Fleet periods: ${esc(periodsText)}</div>` : ''}
          </div>
          <button type="button" class="sm" id="odDrClose" aria-label="Close">✕</button>
        </div>

        <div class="od-drawer-body">
          <div class="od-fs-tl-kpis">
            <div class="od-fs-tl-kpi">
              <span>Supposed</span>
              <strong class="od-num">${esc(fmtFsNum(truck.supposed))}</strong>
            </div>
            <div class="od-fs-tl-kpi">
              <span>Worked</span>
              <strong class="od-num" style="color:var(--ok)">${esc(fmtFsNum(truck.worked))}</strong>
            </div>
            <div class="od-fs-tl-kpi">
              <span>Inactive</span>
              <strong class="od-num" style="color:var(--bad)">${esc(fmtFsNum(truck.inactive))}</strong>
            </div>
            <div class="od-fs-tl-kpi">
              <span>Other off</span>
              <strong class="od-num">${esc(fmtFsNum(truck.otherOff))}</strong>
            </div>
          </div>

          ${
            truck.inactiveRangesText
              ? `<div class="od-fs-tl-ranges-bar">
                   <span class="mut" style="font-size:12px;font-weight:600">Inactive ranges:</span>
                   <span class="od-fs-range-pill">${esc(truck.inactiveRangesText)}</span>
                 </div>`
              : ''
          }

          <div class="od-fs-tl-strip" aria-label="Day-by-day visual bar">
            ${allDays
              .map((d) => {
                const cls = d.future
                  ? 'future'
                  : !d.inFleet
                  ? 'left'
                  : d.kind === 'inactive'
                  ? 'inactive'
                  : d.kind === 'other_off'
                  ? 'other'
                  : d.kind === 'partial'
                  ? 'partial'
                  : 'active';
                return `<span class="od-fs-tl-pip ${cls}" title="${esc(`${d.date}: ${cls.replace('_', ' ')}`)}"></span>`;
              })
              .join('')}
          </div>

          <div class="od-fs-tl-bar">
            <strong style="font-size:13.5px">Day-by-day timeline (${shownDays.length} day${shownDays.length === 1 ? '' : 's'})</strong>
            <div class="od-seg">
              <button type="button" id="odFsTlAll" class="${!onlyOff ? 'on' : ''}">All days</button>
              <button type="button" id="odFsTlOff" class="${onlyOff ? 'on' : ''}">Inactive &amp; Off</button>
            </div>
          </div>

          ${
            shownDays.length
              ? `<div class="od-fs-tl-list">
                  ${shownDays
                    .map(
                      (d) => `
                    <div class="od-fs-tl-day ${d.future ? 'future' : !d.inFleet ? 'not-in-fleet' : d.kind}">
                      <div class="od-fs-tl-day-head">
                        <span class="od-fs-tl-date od-num">${esc(fmtWeekdayDate(d.date))}</span>
                        ${dayBadge(d)}
                      </div>
                      ${renderIncNotes(d.incidents, false)}
                      ${renderIncNotes(d.ignoredIncidents, true)}
                    </div>`
                    )
                    .join('')}
                </div>`
              : `<div class="od-empty" style="padding:28px 16px"><p>No inactive or off days in this range.</p></div>`
          }
        </div>
      `;

      dr.querySelector('#odDrClose')?.addEventListener('click', closeDrawer);
      dr.querySelector('#odFsTlAll')?.addEventListener('click', () => {
        state.fleetStatus.timelineOnlyOff = false;
        paint();
      });
      dr.querySelector('#odFsTlOff')?.addEventListener('click', () => {
        state.fleetStatus.timelineOnlyOff = true;
        paint();
      });
    };

    paint();
  }

  // Expose public API to index.html router
  window.OffDaysApp = {
    render,
    openLogDrawer,
    openImportDrawer,
    handleEscape() {
      if (state.drawerMode) {
        closeDrawer();
        return true;
      }
      if (state.fleetPerf.editingMonth) {
        state.fleetPerf.editingMonth = null;
        state.fleetPerf.draft = null;
        state.fleetPerf.error = '';
        renderFleetPerformanceCard(document.getElementById('odFleetPerfCard'));
        return true;
      }
      return false;
    },
  };
})();
