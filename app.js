(() => {
  'use strict';

  /* ==========================================================================
     Constants & Endpoints (v1-compatible storage + Worker + Feedback webhook)
     ========================================================================== */

  const STORAGE_KEYS = {
    data: 'ai_planner_data_v1',
    theme: 'ai_planner_theme',
    adpTheme: 'adp-theme',
    model: 'ai_planner_model',
    settings: 'ai_planner_settings_v2',
    goals: 'ai_planner_goals_v2'
  };

  const DEFAULT_MODEL = 'gemini-helium';
  const AI_PROXY_ENDPOINT = 'https://daily-planner-proxy.gidzystar57.workers.dev';
  const FEEDBACK_ENDPOINT = 'https://script.google.com/macros/s/AKfycbyRzhzvq-BMoakJfN7fMCkaO3oRbB-9MDiiXr5-cUH5gUMKSCceMt_Tjoobg50on2pdsg/exec';
  const FEEDBACK_TIMEOUT_MS = 25000;
  const FEEDBACK_NAME_MAX = 60;
  const FEEDBACK_REVIEW_MAX = 1000;
  const REQUEST_TIMEOUT_MS = 90000;
  const CATEGORIES = ['Work', 'Learning', 'Creative', 'Personal'];
  const CATEGORY_ICON = {
    Work: '#i-briefcase',
    Learning: '#i-book',
    Creative: '#i-pen',
    Personal: '#i-leaf'
  };
  const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

  const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const DAY_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const DAY_SINGLE = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const DAY_MS = 86400000;
  const RING_CIRCUMFERENCE = 251.33;

  const PLAN_JSON_SCHEMA = {
    type: 'object',
    properties: {
      top3Priorities: {
        type: 'array',
        description: 'Up to 3 concise top priorities for the selected day.',
        items: { type: 'string' },
        maxItems: 3
      },
      tasks: {
        type: 'array',
        description: 'Scheduled tasks for the day avoiding clashes with existing tasks.',
        items: {
          type: 'object',
          properties: {
            startTime: {
              type: 'string',
              description: '24-hour start time in HH:MM format (00:00 to 23:59).'
            },
            title: {
              type: 'string',
              description: 'Concise action-oriented task title.'
            },
            category: {
              type: 'string',
              enum: CATEGORIES
            },
            durationMinutes: {
              type: 'integer',
              description: 'Whole-number duration in minutes between 15 and 480.'
            }
          },
          required: ['startTime', 'title', 'category', 'durationMinutes'],
          additionalProperties: false
        }
      }
    },
    required: ['top3Priorities', 'tasks'],
    additionalProperties: false
  };

  const FRAMEWORK_HINTS = {
    freeform: 'No framework — just say what matters today.',
    okrs: 'Drafting around outcomes and key results.',
    '12week': 'Pacing goals into 12-week sprints.',
    timeblocking: 'Grouping deep work into protected blocks.'
  };

  const FRAMEWORK_LABELS = {
    freeform: 'Freeform',
    okrs: 'OKRs',
    '12week': '12-Week Year',
    timeblocking: 'Time-Blocking'
  };

  const FOCUS_WINDOWS = ['Morning', 'Midday', 'Evening', 'Flexible'];

  const ALERT_MODE_LABELS = {
    voice: 'On-Device Voice',
    alarm: 'Alarm Tone',
    both: 'Voice + Alarm',
    vibrate: 'Vibrate Only'
  };

  const DEFAULT_SETTINGS = {
    userName: 'Gideon',
    userEmail: 'gideon@stratum.app',
    dob: '',
    focusWindow: 'Morning',
    timelineSpacing: 'Airy',
    framework: '12week',
    reminders: {
      planReady: true,
      planReadyTime: '07:30',
      nudgeMinutes: 10,
      startAlert: true,
      alertMode: 'both',
      eveningReset: false,
      eveningTime: '21:30'
    },
    lastBackupAt: ''
  };

  function normalizeYearlyGoal(item) {
    if (!item || typeof item !== 'object') return null;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 100) : '';
    if (!title) return null;
    return {
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : makeId('yg'),
      title,
      category: normalizeCategory(item.category),
      target: typeof item.target === 'string' ? item.target.trim().slice(0, 32) : '',
      done: Boolean(item.done)
    };
  }

  function getDefaultGoals() {
    const year = new Date().getFullYear();
    return {
      year,
      title: 'Launch AI Planner v1',
      targetLabel: `19 Jan ${year}`,
      savedFromLive: false,
      yearlyGoals: [],
      milestones: [
        { id: 'm1', title: 'Onboarding flow polished', pct: 80, done: true },
        { id: 'm2', title: 'Launch story locked', pct: 45, done: false }
      ],
      sprints: [
        { id: 's1', title: 'Polish Stratum AI flow', doneSteps: 3, totalSteps: 5, done: true },
        { id: 's2', title: 'Launch runway', doneSteps: 1, totalSteps: 4, done: false }
      ],
      todayTasks: [
        { id: 'gt1', title: 'Draft launch post', category: 'Creative', durationMinutes: 45, checked: true },
        { id: 'gt2', title: 'Test Stratum AI flow', category: 'Work', durationMinutes: 45, checked: false }
      ]
    };
  }

  /* ==========================================================================
     DOM & SVG Helpers (XSS-safe: no untrusted innerHTML)
     ========================================================================== */

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'className') {
        node.className = value;
      } else if (key === 'textContent') {
        node.textContent = value;
      } else if (key === 'style' && typeof value === 'object') {
        Object.assign(node.style, value);
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'selected' || key === 'required') {
        node[key] = Boolean(value);
      } else {
        node.setAttribute(key, String(value));
      }
    }
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === 'string') {
        node.appendChild(document.createTextNode(child));
      } else {
        node.appendChild(child);
      }
    }
    return node;
  }

  function svgUse(href, className = 'ic') {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(NS, 'use');
    use.setAttribute('href', href);
    svg.appendChild(use);
    return svg;
  }

  /* ==========================================================================
     Date, Time & Storage Helpers (preserves v1 YYYY-MM-DD localStorage schema)
     ========================================================================== */

  function startOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
  }

  function getLocalDateWithOffset(offsetDays) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  }

  function toLocalDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function parseISODate(iso) {
    const parts = (iso || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }

  function formatDateLabel(date) {
    return `${DAY_SHORT[date.getDay()]}, ${date.getDate()} ${MONTH_SHORT[date.getMonth()]} ${date.getFullYear()}`;
  }

  function formatEyebrowDate(date) {
    return `${DAY_SHORT[date.getDay()]} · ${date.getDate()} ${MONTH_SHORT[date.getMonth()]}`;
  }

  function formatLocalTimeHHMM(date) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  function format12Hour(hours, minutes) {
    const period = hours >= 12 ? 'PM' : 'AM';
    const hour12 = ((hours + 11) % 12) + 1;
    return `${hour12}:${String(minutes).padStart(2, '0')} ${period}`;
  }

  function formatHourLabel(hour24) {
    if (hour24 === 0) return '12 AM';
    if (hour24 < 12) return `${hour24} AM`;
    if (hour24 === 12) return '12 PM';
    return `${hour24 - 12} PM`;
  }

  function timeToMinutes(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  }

  function minutesToHHMM(total) {
    const clamped = Math.max(0, Math.min(1439, total));
    const h = Math.floor(clamped / 60);
    const m = clamped % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  function formatRange12(startTime, durationMinutes) {
    const startMin = timeToMinutes(startTime);
    const endMin = Math.min(1439, startMin + durationMinutes);
    const sh = Math.floor(startMin / 60);
    const sm = startMin % 60;
    const eh = Math.floor(endMin / 60);
    const em = endMin % 60;
    const startPeriod = sh >= 12 ? 'PM' : 'AM';
    const endPeriod = eh >= 12 ? 'PM' : 'AM';
    const s12 = `${((sh + 11) % 12) + 1}:${String(sm).padStart(2, '0')}`;
    const e12 = `${((eh + 11) % 12) + 1}:${String(em).padStart(2, '0')} ${endPeriod}`;
    if (startPeriod === endPeriod) {
      return `${s12} – ${e12}`;
    }
    return `${s12} ${startPeriod} – ${e12}`;
  }

  function formatDuration(minutes) {
    if (minutes < 60) return `${minutes} min`;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m === 0 ? `${h * 60} min` : `${h}h ${m}m`;
  }

  function makeId(prefix) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
    }
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function tasksOverlap(startA, durA, startB, durB) {
    const a1 = timeToMinutes(startA);
    const a2 = a1 + durA;
    const b1 = timeToMinutes(startB);
    const b2 = b1 + durB;
    return a1 < b2 && a2 > b1;
  }

  function safeGetStorage(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeSetStorage(key, value) {
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch {
      showToast('Could not save to browser storage.');
      return false;
    }
  }

  function normalizeCategory(value) {
    if (typeof value !== 'string') return 'Work';
    const found = CATEGORIES.find((c) => c.toLowerCase() === value.trim().toLowerCase());
    return found || 'Work';
  }

  function normalizePriority(item) {
    if (!item || typeof item !== 'object') return null;
    const text = typeof item.text === 'string' ? item.text.trim().slice(0, 120) : '';
    if (!text) return null;
    const out = {
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : makeId('p'),
      text,
      done: Boolean(item.done)
    };
    if (typeof item.category === 'string' && CATEGORIES.includes(normalizeCategory(item.category))) {
      out.category = normalizeCategory(item.category);
    }
    if (Number.isFinite(Number(item.durationMinutes)) && Number(item.durationMinutes) > 0) {
      out.durationMinutes = Math.round(Number(item.durationMinutes));
    }
    return out;
  }

  function normalizeTask(item) {
    if (!item || typeof item !== 'object') return null;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 140) : '';
    const startTime = typeof item.startTime === 'string' ? item.startTime.trim() : '';
    const duration = Number(item.durationMinutes);
    if (!title || !TIME_RE.test(startTime) || !Number.isFinite(duration)) return null;
    const clampedDur = Math.max(15, Math.min(720, Math.round(duration)));
    const out = {
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : makeId('t'),
      startTime,
      title,
      category: normalizeCategory(item.category),
      durationMinutes: clampedDur,
      done: Boolean(item.done)
    };
    if (item.tentative) out.tentative = true;
    return out;
  }

  function sortTasksInPlace(tasks) {
    tasks.sort((a, b) => {
      const diff = timeToMinutes(a.startTime) - timeToMinutes(b.startTime);
      if (diff !== 0) return diff;
      return a.title.localeCompare(b.title);
    });
  }

  function normalizePlannerData(raw) {
    const out = { version: 1, days: {} };
    if (!raw || typeof raw !== 'object' || !raw.days || typeof raw.days !== 'object') {
      return out;
    }
    for (const [dateKey, dayVal] of Object.entries(raw.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
      if (!dayVal || typeof dayVal !== 'object') continue;
      const priorities = Array.isArray(dayVal.priorities)
        ? dayVal.priorities.map(normalizePriority).filter(Boolean).slice(0, 3)
        : [];
      const tasks = Array.isArray(dayVal.tasks)
        ? dayVal.tasks.map(normalizeTask).filter(Boolean)
        : [];
      sortTasksInPlace(tasks);
      if (priorities.length > 0 || tasks.length > 0) {
        out.days[dateKey] = { priorities, tasks };
      }
    }
    return out;
  }

  /* ==========================================================================
     Application State
     ========================================================================== */

  const state = {
    activeViewId: 'view-home',
    previousViewId: 'view-home',
    activeDateKey: toLocalDateKey(new Date()),
    activeFilter: 'all',
    data: { version: 1, days: {} },
    model: DEFAULT_MODEL,
    settings: { ...DEFAULT_SETTINGS, reminders: { ...DEFAULT_SETTINGS.reminders } },
    goals: getDefaultGoals(),
    editingTaskId: null,
    editingPriorityId: null,
    proposal: null,
    chatMessages: [],
    isGenerating: false,
    recognition: null,
    isRecording: false,
    userStoppedVoice: true,
    voiceRestartTimer: null,
    voiceRestartCount: 0,
    deferredInstallPrompt: null,
    isSubmittingFeedback: false,
    scheduleAligned: false
  };

  function getActiveDateObj() {
    return parseISODate(state.activeDateKey) || startOfDay(new Date());
  }

  function getDayBucket(dateKey, createIfMissing = false) {
    if (!state.data.days[dateKey]) {
      if (!createIfMissing) return { priorities: [], tasks: [] };
      state.data.days[dateKey] = { priorities: [], tasks: [] };
    }
    return state.data.days[dateKey];
  }

  function cleanupDayIfEmpty(dateKey) {
    const day = state.data.days[dateKey];
    if (day && day.priorities.length === 0 && day.tasks.length === 0) {
      delete state.data.days[dateKey];
    }
  }

  function saveData() {
    safeSetStorage(STORAGE_KEYS.data, JSON.stringify(state.data));
  }

  function saveSettings() {
    safeSetStorage(STORAGE_KEYS.settings, JSON.stringify(state.settings));
  }

  function saveGoalsState() {
    safeSetStorage(STORAGE_KEYS.goals, JSON.stringify(state.goals));
  }

  function loadState() {
    const savedModel = safeGetStorage(STORAGE_KEYS.model);
    const candidateModel = savedModel && savedModel.trim() ? savedModel.trim() : DEFAULT_MODEL;
    state.model = /^gemini-(2\.5|2\.0|1\.5)-/i.test(candidateModel) ? DEFAULT_MODEL : candidateModel;

    const rawData = safeGetStorage(STORAGE_KEYS.data);
    if (rawData) {
      try {
        state.data = normalizePlannerData(JSON.parse(rawData));
      } catch {
        state.data = { version: 1, days: {} };
      }
    }

    const rawSettings = safeGetStorage(STORAGE_KEYS.settings);
    if (rawSettings) {
      try {
        const parsed = JSON.parse(rawSettings);
        if (parsed && typeof parsed === 'object') {
          const parsedRem = parsed.reminders && typeof parsed.reminders === 'object' ? parsed.reminders : {};
          const parsedNudge = [0, 5, 10, 15].includes(Number(parsedRem.nudgeMinutes))
            ? Number(parsedRem.nudgeMinutes)
            : (parsedRem.nudges === false ? 0 : DEFAULT_SETTINGS.reminders.nudgeMinutes);
          state.settings = {
            userName: typeof parsed.userName === 'string' && parsed.userName.trim() ? parsed.userName.trim().slice(0, 40) : DEFAULT_SETTINGS.userName,
            userEmail: typeof parsed.userEmail === 'string' && parsed.userEmail.trim() ? parsed.userEmail.trim().slice(0, 80) : DEFAULT_SETTINGS.userEmail,
            dob: typeof parsed.dob === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dob) ? parsed.dob : '',
            focusWindow: FOCUS_WINDOWS.includes(parsed.focusWindow) ? parsed.focusWindow : DEFAULT_SETTINGS.focusWindow,
            timelineSpacing: parsed.timelineSpacing === 'Compact' ? 'Compact' : 'Airy',
            framework: FRAMEWORK_HINTS[parsed.framework] ? parsed.framework : DEFAULT_SETTINGS.framework,
            reminders: {
              planReady: parsedRem.planReady !== false,
              planReadyTime: TIME_RE.test(parsedRem.planReadyTime || '') ? parsedRem.planReadyTime : DEFAULT_SETTINGS.reminders.planReadyTime,
              nudgeMinutes: parsedNudge,
              startAlert: parsedRem.startAlert !== false,
              alertMode: ALERT_MODE_LABELS[parsedRem.alertMode] ? parsedRem.alertMode : DEFAULT_SETTINGS.reminders.alertMode,
              eveningReset: Boolean(parsedRem.eveningReset),
              eveningTime: TIME_RE.test(parsedRem.eveningTime || '') ? parsedRem.eveningTime : DEFAULT_SETTINGS.reminders.eveningTime
            },
            lastBackupAt: typeof parsed.lastBackupAt === 'string' ? parsed.lastBackupAt : ''
          };
        }
      } catch {
        // Keep defaults.
      }
    }

    const rawGoals = safeGetStorage(STORAGE_KEYS.goals);
    if (rawGoals) {
      try {
        const parsed = JSON.parse(rawGoals);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.milestones) && Array.isArray(parsed.sprints)) {
          const migrateBrand = (str) => typeof str === 'string' ? str.replace(/\bLive AI\b/g, 'Stratum AI') : str;
          state.goals = {
            ...getDefaultGoals(),
            ...parsed,
            yearlyGoals: Array.isArray(parsed.yearlyGoals)
              ? parsed.yearlyGoals.map(normalizeYearlyGoal).filter(Boolean)
              : [],
            milestones: parsed.milestones.map((m) => ({ ...m, title: migrateBrand(m.title) })),
            sprints: parsed.sprints.map((s) => ({ ...s, title: migrateBrand(s.title) })),
            todayTasks: Array.isArray(parsed.todayTasks)
              ? parsed.todayTasks.map((t) => ({ ...t, title: migrateBrand(t.title) }))
              : getDefaultGoals().todayTasks
          };
        }
      } catch {
        // Keep defaults.
      }
    }
  }

  /* ==========================================================================
     SPA View Router, App-Wide Toasts & Modals
     ========================================================================== */

  let appToastTimer = null;

  function showToast(first, second) {
    const message = typeof second === 'string' ? second : first;
    if (!message) return;
    const toast = $('#appToast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('is-show');
    clearTimeout(appToastTimer);
    appToastTimer = setTimeout(() => toast.classList.remove('is-show'), 2800);
  }

  function switchView(viewId) {
    const target = document.getElementById(viewId);
    if (!target || !target.classList.contains('app-view')) return;

    if (state.activeViewId && state.activeViewId !== viewId) {
      state.previousViewId = state.activeViewId;
    }
    state.activeViewId = viewId;

    $$('.app-view').forEach((view) => {
      const active = view === target;
      view.classList.toggle('is-active', active);
      view.hidden = !active;
    });

    const openBooking = $('#bookingOverlay');
    if (openBooking && !openBooking.hidden && typeof closeBookingSheetFn === 'function') {
      closeBookingSheetFn();
    }

    // Update persistent bottom navigation & desktop sidebar highlights (Settings maps to Profile tab)
    const navViewId = viewId === 'view-settings' ? 'view-profile' : viewId;
    $$('#bottomNav .dock-btn[data-view], #sidebarNav .side-nav-btn[data-view]').forEach((btn) => {
      const active = btn.dataset.view === navViewId;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    // Scroll newly active view cleanly to top (and align "Now" on Schedule)
    if (viewId === 'view-schedule') {
      requestAnimationFrame(() => {
        alignNow(false);
      });
    } else if (viewId === 'view-live-ai') {
      requestAnimationFrame(() => {
        const chat = $('#liveChat', target);
        if (chat) chat.scrollTop = state.chatMessages.length > 0 ? chat.scrollHeight : 0;
      });
    } else {
      const scrollEl = $('.view-scroll', target);
      if (scrollEl) scrollEl.scrollTop = 0;
    }
  }

  const modalState = new WeakMap();
  let closeBookingSheetFn = null;

  function openInPhoneModal(modal, focusTarget = null) {
    if (!modal) return;
    const info = modalState.get(modal) || {};
    info.lastFocused = document.activeElement;
    clearTimeout(info.closeTimer);
    modal.hidden = false;
    requestAnimationFrame(() => modal.classList.add('is-open'));
    modalState.set(modal, info);
    const toFocus = focusTarget || $('input:not([type="hidden"]), button.modal-cancel, button', modal);
    if (toFocus && typeof toFocus.focus === 'function') {
      toFocus.focus({ preventScroll: true });
    }
  }

  function closeInPhoneModal(modal) {
    if (!modal || modal.hidden) return;
    const info = modalState.get(modal) || {};
    modal.classList.remove('is-open');
    clearTimeout(info.closeTimer);
    info.closeTimer = setTimeout(() => {
      modal.hidden = true;
      if (info.lastFocused && typeof info.lastFocused.focus === 'function') {
        info.lastFocused.focus({ preventScroll: true });
      }
    }, 190);
    modalState.set(modal, info);
  }

  function bindInPhoneModals() {
    $$('.modal').forEach((modal) => {
      $$('[data-modal-close]', modal).forEach((btn) => {
        btn.addEventListener('click', () => closeInPhoneModal(modal));
      });
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const openModals = $$('.modal:not([hidden])');
      if (openModals.length > 0) {
        event.preventDefault();
        closeInPhoneModal(openModals[openModals.length - 1]);
        return;
      }
      const bookingOverlay = $('#bookingOverlay');
      if (bookingOverlay && !bookingOverlay.hidden && typeof closeBookingSheetFn === 'function') {
        event.preventDefault();
        closeBookingSheetFn(true);
      }
    });
  }

  /* ==========================================================================
     01 · Home (Hero, Center-Locked 7-Day Strip, Priorities, Progress, Goals)
     ========================================================================== */

  const home = $('#view-home');
  const priorityModal = $('#priorityModal');
  const homeSearchModal = $('#homeSearchModal');

  function getCenteredWeekDatesFor(dateObj) {
    // Always place dateObj in the 4th (center, index 3) slot with 3 preceding & 3 following days
    const list = [];
    for (let offset = -3; offset <= 3; offset++) {
      list.push(new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate() + offset));
    }
    return list;
  }

  function renderHome() {
    if (!home) return;
    const activeDate = getActiveDateObj();
    const activeKey = state.activeDateKey;
    const todayKey = toLocalDateKey(new Date());
    const day = getDayBucket(activeKey, false);

    const greeting = $('#homeGreeting', home);
    const dateNode = $('#homeDate', home);
    if (greeting) greeting.textContent = `Hello, ${state.settings.userName}`;
    if (dateNode) dateNode.textContent = formatDateLabel(activeDate);

    // Center-locked 7-day calendar strip (active date always occupies 4th/center slot)
    const weekStrip = $('#weekStrip', home);
    if (weekStrip) {
      const week = getCenteredWeekDatesFor(activeDate);
      const frag = document.createDocumentFragment();
      weekStrip.setAttribute(
        'aria-label',
        `7 days centered on ${DAY_LONG[activeDate.getDay()]} ${activeDate.getDate()} ${MONTH_LONG[activeDate.getMonth()]} ${activeDate.getFullYear()}`
      );
      week.forEach((d, idx) => {
        const key = toLocalDateKey(d);
        const isToday = key === todayKey;
        const isSelected = idx === 3 || key === activeKey;
        const isOtherMonth = d.getMonth() !== activeDate.getMonth();
        const bucket = state.data.days[key];
        const hasItems = Boolean(bucket && (bucket.tasks.length > 0 || bucket.priorities.length > 0));
        const classes = ['day'];
        if (isToday) classes.push('is-today');
        if (isSelected) classes.push('is-selected');
        if (isOtherMonth) classes.push('is-next-month');
        if (hasItems) classes.push('has-items');

        const btn = el('button', {
          type: 'button',
          className: classes.join(' '),
          'aria-label': `${DAY_LONG[d.getDay()]} ${d.getDate()} ${MONTH_LONG[d.getMonth()]}`,
          'aria-current': isSelected ? 'date' : null,
          onclick: () => {
            state.activeDateKey = key;
            state.scheduleAligned = false;
            renderAll();
          }
        }, [
          el('span', { className: 'dow', textContent: DAY_SINGLE[d.getDay()] }),
          el('span', { className: 'dom', textContent: String(d.getDate()) })
        ]);
        frag.appendChild(btn);
      });
      weekStrip.replaceChildren(frag);
    }

    // Carry-over button state based on yesterday's unfinished items
    const carryBtn = $('#carryBtn', home);
    if (carryBtn) {
      const yesterdayKey = toLocalDateKey(getLocalDateWithOffset(-1));
      const yesterday = state.data.days[yesterdayKey];
      const unfinishedCount = yesterday
        ? yesterday.tasks.filter((t) => !t.done).length + yesterday.priorities.filter((p) => !p.done).length
        : 0;
      carryBtn.classList.remove('is-done');
      const labelSpan = $('span', carryBtn);
      const useEl = $('use', carryBtn);
      if (useEl) useEl.setAttribute('href', '#i-restore');
      if (labelSpan) {
        labelSpan.textContent = unfinishedCount > 0
          ? `Carry over ${unfinishedCount} unfinished`
          : 'Carry over unfinished';
      }
    }

    // Top 3 Priorities
    const prioCount = $('#prioCount', home);
    const prioList = $('#prioList', home);
    const prioAddBtn = $('#prioAddBtn', home);
    const donePrios = day.priorities.filter((p) => p.done).length;
    if (prioCount) {
      prioCount.textContent = `${donePrios}/${day.priorities.length || 3}`;
      prioCount.classList.toggle('is-complete', day.priorities.length > 0 && donePrios === day.priorities.length);
    }
    if (prioAddBtn) {
      prioAddBtn.hidden = day.priorities.length >= 3;
    }

    if (prioList) {
      if (day.priorities.length === 0) {
        prioList.replaceChildren(
          el('div', { className: 'prio-empty' }, [
            el('span', { textContent: 'No priorities yet. Pick up to 3 outcomes for this day.' }),
            el('button', {
              type: 'button',
              className: 'prio-empty-cta',
              onclick: () => openPriorityModal(null)
            }, [
              svgUse('#i-plus'),
              el('span', { textContent: 'Add priority' })
            ])
          ])
        );
      } else {
        const fallbackCats = ['work', 'learning', 'creative'];
        const frag = document.createDocumentFragment();
        day.priorities.forEach((prio, idx) => {
          const catClass = prio.category ? prio.category.toLowerCase() : fallbackCats[idx % fallbackCats.length];
          const catText = prio.category || `Priority ${idx + 1}`;
          const durText = prio.durationMinutes ? `· ${prio.durationMinutes} min` : (prio.done ? '· Done' : '· Focus');

          const checkbox = el('input', {
            type: 'checkbox',
            className: 'sr-only prio-input',
            checked: prio.done,
            onchange: () => togglePriority(prio.id)
          });

          const row = el('label', { className: `prio-row ${catClass}${prio.done ? ' is-done' : ''}` }, [
            checkbox,
            el('span', { className: 'check', 'aria-hidden': 'true' }, svgUse('#i-check', 'ic ic-xs')),
            el('span', { className: 'prio-copy' }, [
              el('span', { className: 'prio-title', textContent: prio.text }),
              el('span', { className: 'prio-meta' }, [
                el('i', { className: 'cat-dot' }),
                el('b', { className: 'cat-text', textContent: catText }),
                el('span', { textContent: durText })
              ])
            ])
          ]);

          const editBtn = el('button', {
            type: 'button',
            className: 'prio-edit-btn',
            'aria-label': `Edit priority ${prio.text}`,
            title: 'Edit priority',
            onclick: () => openPriorityModal(prio.id)
          }, svgUse('#i-pen'));

          frag.appendChild(el('div', { className: 'prio-row-wrap' }, [row, editBtn]));
        });
        prioList.replaceChildren(frag);
      }
    }

    // Daily Progress Ring (matches v1: priorities + tasks)
    const total = day.priorities.length + day.tasks.length;
    const completed = donePrios + day.tasks.filter((t) => t.done).length;
    const pct = total === 0 ? 0 : Math.round((completed / total) * 100);
    const offset = RING_CIRCUMFERENCE * (1 - pct / 100);

    const progressCard = $('#progressCard', home);
    const ringFill = $('#ringFill', home);
    const ringNum = $('#ringNum', home);
    const progressSub = $('#progressSub', home);

    if (progressCard) progressCard.setAttribute('aria-label', `Daily Progress: ${pct} percent`);
    if (ringFill) {
      ringFill.style.animation = 'none';
      ringFill.style.strokeDashoffset = offset.toFixed(2);
      ringFill.style.opacity = pct === 0 ? '0' : '1';
    }
    if (ringNum) {
      ringNum.replaceChildren(document.createTextNode(String(pct)), el('span', { textContent: '%' }));
    }
    if (progressSub) {
      progressSub.textContent = `${completed} of ${total} ${total === 1 ? 'item' : 'items'} done`;
    }

    // Category Counts
    const counts = { Work: 0, Learning: 0, Creative: 0, Personal: 0 };
    day.tasks.forEach((t) => {
      if (counts[t.category] !== undefined) counts[t.category] += 1;
    });
    const setText = (id, val) => {
      const n = $(id, home);
      if (n) n.textContent = String(val);
    };
    setText('#catCountWork', counts.Work);
    setText('#catCountLearning', counts.Learning);
    setText('#catCountCreative', counts.Creative);
    setText('#catCountPersonal', counts.Personal);

    // Dual-State Yearly Goal Tracker (under Top Priorities Bento)
    renderHomeGoalsTicker();
  }

  function renderHomeGoalsTicker() {
    const tickerCard = $('#homeGoalsTicker', home);
    const track = $('#goalsTickerTrack', home);
    const eyebrow = $('#goalsTickerEyebrow', home);
    const addBtn = $('#homeAddGoalsBtn', home);
    const evalLink = $('#homeTickerEvalLink', home);
    if (!tickerCard || !track) return;

    const yg = Array.isArray(state.goals.yearlyGoals) ? state.goals.yearlyGoals : [];
    const hasGoals = yg.length > 0;
    const year = state.goals.year || new Date().getFullYear();

    tickerCard.classList.toggle('has-goals', hasGoals);
    if (addBtn) addBtn.hidden = hasGoals;
    if (evalLink) evalLink.hidden = !hasGoals;

    const buildHalf = (isDuplicate) => {
      const items = [];
      if (!hasGoals) {
        const prompts = [
          'Set your yearly goals',
          'You need to set your yearly goals',
          'Turn big ambitions into daily blocks',
          `Track your ${year} milestones with Stratum AI`
        ];
        prompts.forEach((phrase) => {
          items.push(
            el('span', { className: 'ticker-prompt-pill', 'aria-hidden': isDuplicate ? 'true' : null }, [
              svgUse('#i-sparkle', 'ic'),
              el('span', { textContent: phrase })
            ])
          );
        });
      } else {
        // Ensure smooth wide marquee even with 1-2 goals
        const repeatFactor = yg.length === 1 ? 3 : (yg.length === 2 ? 2 : 1);
        for (let r = 0; r < repeatFactor; r++) {
          yg.forEach((goal) => {
            const catSlug = normalizeCategory(goal.category).toLowerCase();
            items.push(
              el('span', {
                className: `ticker-goal-pill ${catSlug}${goal.done ? ' is-done' : ''}`,
                'aria-hidden': isDuplicate ? 'true' : null
              }, [
                el('i', { className: 'cat-dot' }),
                el('span', { className: 'ticker-goal-text', textContent: goal.title }),
                goal.target ? el('span', { className: 'ticker-goal-target', textContent: `· ${goal.target}` }) : null
              ])
            );
          });
        }
      }
      return items;
    };

    if (eyebrow) {
      eyebrow.textContent = hasGoals
        ? `${year} Yearly Goals · ${yg.length} active`
        : `${year} Yearly Goals · Not set yet`;
    }

    const frag = document.createDocumentFragment();
    buildHalf(false).forEach((node) => frag.appendChild(node));
    buildHalf(true).forEach((node) => frag.appendChild(node));
    track.replaceChildren(frag);
    track.style.animationDuration = hasGoals ? `${Math.max(18, yg.length * 7)}s` : '26s';
  }

  function openPriorityModal(priorityId = null) {
    if (!priorityModal) return;
    state.editingPriorityId = priorityId;
    const titleEl = $('#priorityModalTitle', priorityModal);
    const inputEl = $('#priorityTextInput', priorityModal);
    const errorEl = $('#priorityFormError', priorityModal);
    const delBtn = $('#priorityDeleteBtn', priorityModal);

    if (errorEl) {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }

    if (priorityId) {
      const day = getDayBucket(state.activeDateKey, false);
      const item = day.priorities.find((p) => p.id === priorityId);
      if (!item) return;
      if (titleEl) titleEl.textContent = 'Edit Priority';
      if (inputEl) inputEl.value = item.text;
      if (delBtn) delBtn.hidden = false;
    } else {
      if (titleEl) titleEl.textContent = 'Add Priority';
      if (inputEl) inputEl.value = '';
      if (delBtn) delBtn.hidden = true;
    }
    openInPhoneModal(priorityModal, inputEl);
  }

  function handleSavePriority(event) {
    event.preventDefault();
    const inputEl = $('#priorityTextInput', priorityModal);
    const errorEl = $('#priorityFormError', priorityModal);
    const clean = inputEl ? inputEl.value.trim().slice(0, 120) : '';
    if (!clean) {
      if (errorEl) {
        errorEl.textContent = 'Please enter a priority outcome.';
        errorEl.hidden = false;
      }
      if (inputEl) inputEl.focus();
      return;
    }

    const key = state.activeDateKey;
    const day = getDayBucket(key, true);

    if (state.editingPriorityId) {
      const target = day.priorities.find((p) => p.id === state.editingPriorityId);
      if (target) {
        target.text = clean;
        saveData();
        showToast(home, 'Priority updated.');
      }
    } else {
      if (day.priorities.length >= 3) {
        if (errorEl) {
          errorEl.textContent = 'Maximum of 3 priorities per day.';
          errorEl.hidden = false;
        }
        return;
      }
      const exists = day.priorities.some((p) => p.text.trim().toLowerCase() === clean.toLowerCase());
      if (exists) {
        if (errorEl) {
          errorEl.textContent = 'That priority is already on your list.';
          errorEl.hidden = false;
        }
        return;
      }
      day.priorities.push({ id: makeId('p'), text: clean, done: false });
      saveData();
      showToast(home, 'Priority added.');
    }

    state.editingPriorityId = null;
    closeInPhoneModal(priorityModal);
    renderAll();
  }

  function togglePriority(id) {
    const day = getDayBucket(state.activeDateKey, false);
    const item = day.priorities.find((p) => p.id === id);
    if (!item) return;
    item.done = !item.done;
    saveData();
    renderAll();
  }

  function deletePriority(id) {
    const key = state.activeDateKey;
    const day = getDayBucket(key, false);
    day.priorities = day.priorities.filter((p) => p.id !== id);
    cleanupDayIfEmpty(key);
    saveData();
    renderAll();
    showToast(home, 'Priority removed.');
  }

  function carryOverUnfinished() {
    const yesterdayKey = toLocalDateKey(getLocalDateWithOffset(-1));
    const todayKey = toLocalDateKey(getLocalDateWithOffset(0));

    const yesterday = state.data.days[yesterdayKey];
    if (!yesterday) {
      showToast(home, 'No unfinished items found on yesterday.');
      return;
    }

    const unfinishedTasks = yesterday.tasks.filter((t) => !t.done);
    const unfinishedPrios = yesterday.priorities.filter((p) => !p.done);

    if (unfinishedTasks.length === 0 && unfinishedPrios.length === 0) {
      showToast(home, 'Yesterday is all caught up — nothing to carry over.');
      return;
    }

    const today = getDayBucket(todayKey, true);
    const existingTaskKeys = new Set(
      today.tasks.map((t) => `${t.title.trim().toLowerCase()}|${t.startTime}`)
    );
    const existingPrioKeys = new Set(
      today.priorities.map((p) => p.text.trim().toLowerCase())
    );

    let movedTasks = 0;
    let skippedDupes = 0;
    const keepYesterdayTasks = [];

    for (const task of yesterday.tasks) {
      if (task.done) {
        keepYesterdayTasks.push(task);
        continue;
      }
      const sig = `${task.title.trim().toLowerCase()}|${task.startTime}`;
      if (existingTaskKeys.has(sig)) {
        skippedDupes += 1;
        keepYesterdayTasks.push(task);
      } else {
        today.tasks.push({ ...task, done: false });
        existingTaskKeys.add(sig);
        movedTasks += 1;
      }
    }

    let movedPrios = 0;
    let cappedPrios = 0;
    const keepYesterdayPrios = [];

    for (const prio of yesterday.priorities) {
      if (prio.done) {
        keepYesterdayPrios.push(prio);
        continue;
      }
      const sig = prio.text.trim().toLowerCase();
      if (existingPrioKeys.has(sig)) {
        skippedDupes += 1;
        keepYesterdayPrios.push(prio);
      } else if (today.priorities.length >= 3) {
        cappedPrios += 1;
        keepYesterdayPrios.push(prio);
      } else {
        today.priorities.push({ ...prio, done: false });
        existingPrioKeys.add(sig);
        movedPrios += 1;
      }
    }

    yesterday.tasks = keepYesterdayTasks;
    yesterday.priorities = keepYesterdayPrios;
    sortTasksInPlace(today.tasks);
    cleanupDayIfEmpty(yesterdayKey);
    cleanupDayIfEmpty(todayKey);
    saveData();

    state.activeDateKey = todayKey;
    renderAll();

    const movedTotal = movedTasks + movedPrios;
    const carryBtn = $('#carryBtn', home);
    if (carryBtn && movedTotal > 0) {
      carryBtn.classList.add('is-done');
      const useEl = $('use', carryBtn);
      const spanEl = $('span', carryBtn);
      if (useEl) useEl.setAttribute('href', '#i-check');
      if (spanEl) spanEl.textContent = `${movedTotal} item${movedTotal === 1 ? '' : 's'} carried over`;
    }

    const parts = [];
    if (movedTotal > 0) parts.push(`Moved ${movedTotal} item${movedTotal === 1 ? '' : 's'} to Today`);
    if (skippedDupes > 0) parts.push(`${skippedDupes} duplicate${skippedDupes === 1 ? '' : 's'} skipped`);
    if (cappedPrios > 0) parts.push(`${cappedPrios} priorit${cappedPrios === 1 ? 'y' : 'ies'} kept (3-item cap)`);

    showToast(home, parts.join(' · ') || 'No new items moved.');
  }

  function renderSearchResults(query) {
    const container = $('#homeSearchResults', homeSearchModal);
    if (!container) return;
    const q = (query || '').trim().toLowerCase();
    const matches = [];

    for (const [dateKey, dayVal] of Object.entries(state.data.days)) {
      dayVal.tasks.forEach((t) => {
        if (!q || t.title.toLowerCase().includes(q) || t.category.toLowerCase().includes(q)) {
          matches.push({
            type: 'Task',
            dateKey,
            title: t.title,
            meta: `${dateKey} · ${formatRange12(t.startTime, t.durationMinutes)} · ${t.category}`,
            targetView: 'view-schedule'
          });
        }
      });
      dayVal.priorities.forEach((p) => {
        if (!q || p.text.toLowerCase().includes(q)) {
          matches.push({
            type: 'Priority',
            dateKey,
            title: p.text,
            meta: `${dateKey} · Top Priority${p.done ? ' · Done' : ''}`,
            targetView: 'view-home'
          });
        }
      });
    }

    if (Array.isArray(state.goals.yearlyGoals)) {
      state.goals.yearlyGoals.forEach((yg) => {
        if (!q || yg.title.toLowerCase().includes(q) || (yg.category || '').toLowerCase().includes(q)) {
          matches.push({
            type: 'Yearly Goal',
            dateKey: null,
            title: yg.title,
            meta: `Yearly Goal · ${yg.category}${yg.target ? ` · ${yg.target}` : ''}`,
            targetView: 'view-goals'
          });
        }
      });
    }

    state.goals.milestones.forEach((m) => {
      if (!q || m.title.toLowerCase().includes(q)) {
        matches.push({
          type: 'Milestone',
          dateKey: null,
          title: m.title,
          meta: `Evaluation Milestone · ${m.pct}%`,
          targetView: 'view-goals'
        });
      }
    });

    if (matches.length === 0) {
      container.replaceChildren(
        el('div', {
          className: 'ai-notice',
          textContent: q ? `No matches for "${query.trim()}".` : 'No saved tasks or priorities yet.'
        })
      );
      return;
    }

    const list = el('div', { className: 'search-results' });
    matches.slice(0, 16).forEach((m) => {
      list.appendChild(
        el('button', {
          type: 'button',
          className: 'search-item',
          onclick: () => {
            if (m.dateKey) {
              state.activeDateKey = m.dateKey;
              renderAll();
            }
            closeInPhoneModal(homeSearchModal);
            switchView(m.targetView);
          }
        }, [
          el('span', { className: 'search-item-title', textContent: m.title }),
          el('span', { className: 'search-item-meta', textContent: m.meta })
        ])
      );
    });
    container.replaceChildren(list);
  }

  /* ==========================================================================
     02 · Schedule (24h Timeline, Now Line, Filters, Add/Edit/Toggle/Delete)
     ========================================================================== */

  const schedule = $('#view-schedule');
  const taskModal = $('#taskModal');
  const TIMELINE_TOP = 18;

  function getHourHeight() {
    return state.settings.timelineSpacing === 'Compact' ? 54 : 72;
  }

  function getNowTopPx() {
    const now = new Date();
    return TIMELINE_TOP + ((now.getHours() * 60 + now.getMinutes()) / 60) * getHourHeight();
  }

  function alignNow(smooth) {
    if (!schedule) return;
    const scroller = $('#timelineScroll', schedule);
    const nowLine = $('#nowLine', schedule);
    if (!scroller || !scroller.clientHeight) return;
    const targetTop = Math.max(0, getNowTopPx() - scroller.clientHeight * 0.45);
    if (smooth && !reduceMotion) {
      scroller.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      scroller.scrollTop = targetTop;
    }
    if (nowLine) {
      nowLine.classList.remove('is-pulse');
      void nowLine.offsetWidth;
      nowLine.classList.add('is-pulse');
    }
    state.scheduleAligned = true;
  }

  function getScheduleTitleForDate(dateKey, dateObj) {
    const todayKey = toLocalDateKey(getLocalDateWithOffset(0));
    const yesterdayKey = toLocalDateKey(getLocalDateWithOffset(-1));
    const tomorrowKey = toLocalDateKey(getLocalDateWithOffset(1));
    if (dateKey === todayKey) return "Today's Schedule";
    if (dateKey === yesterdayKey) return "Yesterday's Schedule";
    if (dateKey === tomorrowKey) return "Tomorrow's Schedule";
    return `${DAY_SHORT[dateObj.getDay()]} · ${dateObj.getDate()} ${MONTH_SHORT[dateObj.getMonth()]}`;
  }

  function computeOverlapColumns(tasks) {
    const placed = tasks.map((task) => {
      const start = timeToMinutes(task.startTime);
      const end = start + task.durationMinutes;
      return { task, start, end, col: 0, totalCols: 1 };
    });

    for (let i = 0; i < placed.length; i++) {
      const cur = placed[i];
      const usedCols = new Set();
      for (let j = 0; j < i; j++) {
        const prev = placed[j];
        if (prev.start < cur.end && prev.end > cur.start) {
          usedCols.add(prev.col);
        }
      }
      let col = 0;
      while (usedCols.has(col)) col += 1;
      cur.col = col;
    }

    for (let i = 0; i < placed.length; i++) {
      const cur = placed[i];
      let maxCol = cur.col;
      for (let j = 0; j < placed.length; j++) {
        const other = placed[j];
        if (other.start < cur.end && other.end > cur.start) {
          if (other.col > maxCol) maxCol = other.col;
        }
      }
      cur.totalCols = maxCol + 1;
    }

    return placed;
  }

  function renderSchedule() {
    if (!schedule) return;
    const activeDate = getActiveDateObj();
    const activeKey = state.activeDateKey;
    const todayKey = toLocalDateKey(new Date());
    const day = getDayBucket(activeKey, false);
    const hourH = getHourHeight();

    const eyebrow = $('#schedEyebrow', schedule);
    const titleEl = $('#schedTitle', schedule);
    if (eyebrow) eyebrow.textContent = formatEyebrowDate(activeDate);
    if (titleEl) titleEl.textContent = getScheduleTitleForDate(activeKey, activeDate);

    // Sync filter button states
    $$('.filter-row .chip', schedule).forEach((btn) => {
      const active = (btn.dataset.filter || 'all') === state.activeFilter;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    const timeline = $('#timeline', schedule);
    if (!timeline) return;
    timeline.style.height = `${TIMELINE_TOP + 24 * hourH + 6}px`;

    const frag = document.createDocumentFragment();

    // 24 Hour Labels
    for (let h = 0; h < 24; h++) {
      frag.appendChild(
        el('div', {
          className: 'hour',
          style: { top: `${TIMELINE_TOP + h * hourH}px` },
          textContent: formatHourLabel(h)
        })
      );
    }

    // Filtered Tasks
    const visibleTasks = day.tasks.filter((t) =>
      state.activeFilter === 'all' || t.category.toLowerCase() === state.activeFilter
    );
    const laidOut = computeOverlapColumns(visibleTasks);

    laidOut.forEach(({ task, start, col, totalCols }) => {
      const catSlug = task.category.toLowerCase();
      const topPx = TIMELINE_TOP + (start / 60) * hourH + 2;
      const rawHeight = (task.durationMinutes / 60) * hourH - 4;
      const heightPx = Math.max(46, rawHeight);
      const isShort = heightPx < 62;

      const styleObj = {
        top: `${Math.round(topPx)}px`,
        height: `${Math.round(heightPx)}px`
      };
      if (totalCols > 1) {
        const pctWidth = 100 / totalCols;
        styleObj.left = `calc(48px + ${col * pctWidth}% * (1 - 50px / 100%))`;
        styleObj.left = `calc(48px + (100% - 50px) * ${col / totalCols})`;
        styleObj.right = 'auto';
        styleObj.width = `calc((100% - 50px) / ${totalCols} - 4px)`;
      }

      const checkBtn = el('button', {
        type: 'button',
        className: 'ev-check',
        'aria-label': task.done ? `Mark ${task.title} incomplete` : `Mark ${task.title} complete`,
        'aria-pressed': String(task.done),
        onclick: (e) => {
          e.stopPropagation();
          toggleTask(task.id);
        }
      }, svgUse('#i-check'));

      const catLabel = el('span', { className: 'ev-cat' }, [
        el('i', { className: 'cat-dot' }),
        document.createTextNode(task.category),
        task.tentative ? el('span', { className: 'ev-tentative', textContent: 'Hold' }) : null
      ]);

      const blockChildren = [
        el('div', { className: 'ev-top-row' }, [catLabel, checkBtn]),
        el('span', { className: 'ev-title', textContent: task.title })
      ];
      if (!isShort) {
        blockChildren.push(
          el('span', {
            className: 'ev-time',
            textContent: `${formatRange12(task.startTime, task.durationMinutes)} · ${formatDuration(task.durationMinutes)}`
          })
        );
      }

      const block = el('div', {
        className: `ev ${catSlug}${isShort ? ' short' : ''}${task.done ? ' is-done' : ''}`,
        'data-cat': catSlug,
        role: 'button',
        tabindex: '0',
        style: styleObj,
        onclick: () => openTaskModal(task.id),
        onkeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openTaskModal(task.id);
          }
        }
      }, blockChildren);

      frag.appendChild(block);
    });

    // Open Add-Task Slots (offer clean slots in open hours from 8 AM to 8 PM)
    const candidateHours = [8, 9, 10, 11, 13, 14, 15, 16, 17, 18, 19, 20];
    let addedSlots = 0;
    for (const h of candidateHours) {
      if (addedSlots >= 6 && day.tasks.length > 0) break;
      const slotStart = `${String(h).padStart(2, '0')}:00`;
      const clashes = day.tasks.some((t) => tasksOverlap(slotStart, 45, t.startTime, t.durationMinutes));
      if (clashes) continue;
      // Space slots nicely when day is mostly empty
      if (day.tasks.length === 0 && h % 2 === 1) continue;

      const slotTop = TIMELINE_TOP + h * hourH + 2;
      const slotHeight = Math.min(50, hourH - 8);
      frag.appendChild(
        el('button', {
          type: 'button',
          className: 'add-slot',
          'data-start': slotStart,
          style: { top: `${Math.round(slotTop)}px`, height: `${Math.round(slotHeight)}px` },
          onclick: () => openTaskModal(null, slotStart)
        }, [
          svgUse('#i-plus'),
          el('span', { textContent: `Add task · ${formatHourLabel(h)}` })
        ])
      );
      addedSlots += 1;
    }

    // Real Now Line
    const now = new Date();
    const nowTop = getNowTopPx();
    const nowLine = el('div', {
      className: 'now-line',
      id: 'nowLine',
      style: { top: `${Math.round(nowTop)}px`, opacity: activeKey === todayKey ? '1' : '0.45' }
    }, [
      el('span', { className: 'now-pill' }, [
        el('i', { className: 'now-dot', 'aria-hidden': 'true' }),
        document.createTextNode(`${format12Hour(now.getHours(), now.getMinutes())} · Now`)
      ])
    ]);
    frag.appendChild(nowLine);

    timeline.replaceChildren(frag);
  }

  function openTaskModal(taskId = null, defaultStart = '09:00') {
    if (!taskModal) return;
    state.editingTaskId = taskId;
    const titleHead = $('#taskModalTitle', taskModal);
    const titleIn = $('#taskTitleInput', taskModal);
    const startIn = $('#taskStartInput', taskModal);
    const durIn = $('#taskDurationInput', taskModal);
    const catIn = $('#taskCategoryInput', taskModal);
    const doneRow = $('#taskDoneRow', taskModal);
    const doneIn = $('#taskDoneInput', taskModal);
    const errEl = $('#taskFormError', taskModal);
    const delBtn = $('#taskDeleteBtn', taskModal);

    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = '';
    }

    if (taskId) {
      const day = getDayBucket(state.activeDateKey, false);
      const task = day.tasks.find((t) => t.id === taskId);
      if (!task) return;
      if (titleHead) titleHead.textContent = 'Edit Task';
      if (titleIn) titleIn.value = task.title;
      if (startIn) startIn.value = task.startTime;
      if (durIn) durIn.value = String(task.durationMinutes);
      if (catIn) catIn.value = task.category;
      if (doneIn) doneIn.checked = task.done;
      if (doneRow) doneRow.hidden = false;
      if (delBtn) delBtn.hidden = false;
    } else {
      if (titleHead) titleHead.textContent = 'Add Task';
      if (titleIn) titleIn.value = '';
      if (startIn) startIn.value = TIME_RE.test(defaultStart) ? defaultStart : '09:00';
      if (durIn) durIn.value = '45';
      if (catIn) {
        catIn.value = state.activeFilter !== 'all' ? normalizeCategory(state.activeFilter) : 'Work';
      }
      if (doneIn) doneIn.checked = false;
      if (doneRow) doneRow.hidden = true;
      if (delBtn) delBtn.hidden = true;
    }

    openInPhoneModal(taskModal, titleIn);
  }

  function handleSaveTask(event) {
    event.preventDefault();
    const titleIn = $('#taskTitleInput', taskModal);
    const startIn = $('#taskStartInput', taskModal);
    const durIn = $('#taskDurationInput', taskModal);
    const catIn = $('#taskCategoryInput', taskModal);
    const doneIn = $('#taskDoneInput', taskModal);
    const errEl = $('#taskFormError', taskModal);

    const title = titleIn ? titleIn.value.trim().slice(0, 140) : '';
    const startTime = startIn ? startIn.value.trim() : '';
    const duration = Number(durIn ? durIn.value : 0);
    const category = normalizeCategory(catIn ? catIn.value : 'Work');
    const done = Boolean(doneIn && doneIn.checked);

    const showErr = (msg, focusEl) => {
      if (errEl) {
        errEl.textContent = msg;
        errEl.hidden = false;
      }
      if (focusEl) focusEl.focus();
    };

    if (!title) return showErr('Please enter a task title.', titleIn);
    if (!TIME_RE.test(startTime)) return showErr('Please enter a valid start time (00:00–23:59).', startIn);
    if (!Number.isInteger(duration) || duration < 15 || duration > 720) {
      return showErr('Duration must be a whole number between 15 and 720 minutes.', durIn);
    }

    const key = state.activeDateKey;
    const day = getDayBucket(key, true);

    if (state.editingTaskId) {
      const existing = day.tasks.find((t) => t.id === state.editingTaskId);
      if (existing) {
        existing.title = title;
        existing.startTime = startTime;
        existing.durationMinutes = duration;
        existing.category = category;
        existing.done = done;
      }
      showToast(schedule, 'Task updated.');
    } else {
      day.tasks.push({
        id: makeId('t'),
        title,
        startTime,
        durationMinutes: duration,
        category,
        done: false
      });
      showToast(schedule, `Task added · ${formatRange12(startTime, duration)}`);
    }

    sortTasksInPlace(day.tasks);
    saveData();
    state.editingTaskId = null;
    closeInPhoneModal(taskModal);
    if (state.proposal && state.proposal.dateKey === key) {
      recomputeProposalConflicts();
    }
    renderAll();
  }

  function toggleTask(id) {
    const day = getDayBucket(state.activeDateKey, false);
    const task = day.tasks.find((t) => t.id === id);
    if (!task) return;
    task.done = !task.done;
    saveData();
    renderAll();
  }

  function deleteTask(id) {
    const key = state.activeDateKey;
    const day = getDayBucket(key, false);
    day.tasks = day.tasks.filter((t) => t.id !== id);
    cleanupDayIfEmpty(key);
    saveData();
    if (state.proposal && state.proposal.dateKey === key) {
      recomputeProposalConflicts();
    }
    renderAll();
    showToast(schedule, 'Task deleted.');
  }

  /* ==========================================================================
     03 · Live AI (Cloudflare Worker Proxy + Web Speech API + Clash Detection)
     ========================================================================== */

  const live = $('#view-live-ai');

  function setVoiceStatus(text, isError = false) {
    const node = $('#liveVoiceStatus', live);
    if (!node) return;
    if (!text) {
      node.hidden = true;
      node.textContent = '';
      node.classList.remove('ai-notice--error');
      return;
    }
    node.hidden = false;
    node.textContent = text;
    node.classList.toggle('ai-notice--error', isError);
  }

  function setAiError(message) {
    const node = $('#liveAiError', live);
    if (!node) return;
    if (!message) {
      node.hidden = true;
      node.textContent = '';
      return;
    }
    node.hidden = false;
    node.textContent = message;
  }

  function stopVoiceRecognition() {
    state.userStoppedVoice = true;
    if (state.voiceRestartTimer !== null) {
      window.clearTimeout(state.voiceRestartTimer);
      state.voiceRestartTimer = null;
    }
    if (state.recognition) {
      const rec = state.recognition;
      state.recognition = null;
      try {
        rec.onstart = null;
        rec.onend = null;
        rec.onerror = null;
        rec.onresult = null;
        rec.stop();
      } catch {
        // Ignore stop errors.
      }
    }
    state.isRecording = false;
    state.voiceRestartCount = 0;
    const aiMic = $('#aiMic', live);
    const aiInput = $('#aiInput', live);
    if (aiMic) {
      aiMic.classList.remove('is-listening');
      aiMic.setAttribute('aria-pressed', 'false');
    }
    if (aiInput) aiInput.placeholder = 'Tell Stratum AI about your day — paste raw thoughts or tap the mic to talk.';
    const statusNode = $('#liveVoiceStatus', live);
    if (statusNode && /^(Listening|Still listening)/i.test(statusNode.textContent.trim())) {
      setVoiceStatus('');
    }
  }

  function normalizeSpeechToken(word) {
    return word.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, '');
  }

  function mergeSpeechSegments(existing, incoming, aggressive = false) {
    const a = (existing || '').trim();
    const b = (incoming || '').trim();
    if (!a) return b;
    if (!b) return a;

    const aWords = a.split(/\s+/);
    const bWords = b.split(/\s+/);
    const aNorm = aWords.map(normalizeSpeechToken).filter(Boolean);
    const bNorm = bWords.map(normalizeSpeechToken).filter(Boolean);

    if (aNorm.length === 0) return b;
    if (bNorm.length === 0) return a;

    const aStr = aNorm.join(' ');
    const bStr = bNorm.join(' ');

    if (aStr === bStr) return b.length >= a.length ? b : a;
    if (bStr.startsWith(`${aStr} `)) return b;
    if (aStr.endsWith(` ${bStr}`)) return a;

    if (aggressive && aNorm.length >= bNorm.length) {
      const searchStart = Math.max(0, aNorm.length - Math.min(aNorm.length, bNorm.length + 6));
      for (let i = searchStart; i <= aNorm.length - bNorm.length; i++) {
        let match = true;
        for (let j = 0; j < bNorm.length; j++) {
          if (aNorm[i + j] !== bNorm[j]) {
            match = false;
            break;
          }
        }
        if (match) return a;
      }
    }

    const minOverlap = aggressive ? 1 : 2;
    const maxOverlap = Math.min(aNorm.length, bNorm.length);
    for (let len = maxOverlap; len >= minOverlap; len--) {
      let match = true;
      for (let i = 0; i < len; i++) {
        if (aNorm[aNorm.length - len + i] !== bNorm[i]) {
          match = false;
          break;
        }
      }
      if (match) {
        let keepCount = aWords.length;
        let seen = 0;
        for (let idx = aWords.length - 1; idx >= 0; idx--) {
          if (normalizeSpeechToken(aWords[idx])) {
            seen += 1;
            if (seen === len) {
              keepCount = idx;
              break;
            }
          }
        }
        return [...aWords.slice(0, keepCount), ...bWords].join(' ');
      }
    }

    return `${a} ${b}`;
  }

  function joinSpeechParts(...parts) {
    return parts
      .map((p) => (p || '').trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ');
  }

  function toggleVoiceInput() {
    const aiMic = $('#aiMic', live);
    const aiInput = $('#aiInput', live);
    if (!aiMic || !aiInput) return;

    if (state.isRecording) {
      stopVoiceRecognition();
      setVoiceStatus('Voice stopped. You can edit your note before generating.');
      return;
    }

    const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      setVoiceStatus('Voice input is not supported in this browser — type your plan below.', true);
      aiInput.focus();
      return;
    }

    if (!navigator.onLine) {
      setVoiceStatus('You are offline — voice recognition requires internet. Type your plan instead.', true);
      aiInput.focus();
      return;
    }

    const isAndroid = /Android/i.test(navigator.userAgent || '');
    state.userStoppedVoice = false;
    state.isRecording = true;
    state.voiceRestartCount = 0;

    const baseText = aiInput.value.trim();
    let committedText = '';
    let sessionFinal = '';
    let sessionInterim = '';
    let sessionHadResult = false;

    const startSession = () => {
      if (state.userStoppedVoice || !state.isRecording) return;
      const recognition = new SpeechRecognitionCtor();
      recognition.lang = navigator.language || 'en-US';
      recognition.continuous = !isAndroid;
      recognition.interimResults = true;
      sessionFinal = '';
      sessionInterim = '';
      sessionHadResult = false;

      recognition.onstart = () => {
        if (state.userStoppedVoice) {
          stopVoiceRecognition();
          return;
        }
        aiMic.classList.add('is-listening');
        aiMic.setAttribute('aria-pressed', 'true');
        aiInput.placeholder = 'Listening…';
        setVoiceStatus("Listening… tap the mic again when you're done.");
      };

      recognition.onresult = (event) => {
        if (state.userStoppedVoice) return;
        let finalText = '';
        let interimText = '';
        for (let i = 0; i < event.results.length; i++) {
          const res = event.results[i];
          const txt = res && res[0] ? res[0].transcript.trim() : '';
          if (!txt) continue;
          if (res.isFinal) {
            finalText = mergeSpeechSegments(finalText, txt, true);
          } else {
            interimText = mergeSpeechSegments(interimText, txt, true);
          }
        }
        sessionFinal = finalText;
        sessionInterim = interimText;
        sessionHadResult = Boolean(finalText || interimText);
        const currentSession = mergeSpeechSegments(sessionFinal, sessionInterim, true);
        const fullSpoken = mergeSpeechSegments(committedText, currentSession, false);
        aiInput.value = joinSpeechParts(baseText, fullSpoken);
      };

      recognition.onerror = (event) => {
        const code = event.error || 'unknown';
        if (code === 'no-speech') {
          if (!state.userStoppedVoice) {
            setVoiceStatus("Still listening… keep speaking or tap mic to stop.");
          }
          return;
        }
        if (code === 'aborted' && state.userStoppedVoice) return;
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setVoiceStatus('Microphone permission denied. Type your plan below instead.', true);
        } else if (code === 'audio-capture') {
          setVoiceStatus('No microphone found. Type your plan below instead.', true);
        } else if (code === 'network') {
          setVoiceStatus('Voice recognition failed due to a network error.', true);
        } else {
          setVoiceStatus('Voice input unavailable right now. Please type your plan.', true);
        }
        aiInput.focus();
        stopVoiceRecognition();
      };

      recognition.onend = () => {
        if (state.userStoppedVoice || !state.isRecording) return;
        const toCommit = sessionFinal || sessionInterim;
        if (toCommit) {
          committedText = mergeSpeechSegments(committedText, toCommit, false);
          sessionFinal = '';
          sessionInterim = '';
        }
        if (!navigator.onLine) {
          stopVoiceRecognition();
          setVoiceStatus('Connection lost — voice stopped.', true);
          return;
        }
        state.voiceRestartCount = sessionHadResult ? 0 : state.voiceRestartCount + 1;
        if (state.voiceRestartCount > 12) {
          stopVoiceRecognition();
          setVoiceStatus('Voice paused after extended silence. Tap mic to continue.');
          return;
        }
        state.voiceRestartTimer = window.setTimeout(() => {
          state.voiceRestartTimer = null;
          startSession();
        }, isAndroid ? 180 : 250);
      };

      state.recognition = recognition;
      try {
        recognition.start();
      } catch {
        stopVoiceRecognition();
        setVoiceStatus('Could not start microphone. Please type your plan.', true);
        aiInput.focus();
      }
    };

    startSession();
  }

  function validatePlanPayload(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('The AI planner returned an unexpected format. Please try generating again.');
    }
    if (!Array.isArray(parsed.top3Priorities) || !Array.isArray(parsed.tasks)) {
      throw new Error('The AI planner response was incomplete. Please try generating again.');
    }

    const seenPrio = new Set();
    const top3Priorities = [];
    for (const raw of parsed.top3Priorities) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim().slice(0, 120);
      if (!trimmed) continue;
      const norm = trimmed.toLowerCase();
      if (seenPrio.has(norm)) continue;
      seenPrio.add(norm);
      top3Priorities.push(trimmed);
      if (top3Priorities.length >= 3) break;
    }

    const tasks = [];
    for (const item of parsed.tasks) {
      if (!item || typeof item !== 'object') {
        throw new Error('A suggested task was invalid. Please try generating again.');
      }
      const startTime = typeof item.startTime === 'string' ? item.startTime.trim() : '';
      const title = typeof item.title === 'string' ? item.title.trim().slice(0, 140) : '';
      const category = item.category;
      const duration = item.durationMinutes;

      if (!TIME_RE.test(startTime)) {
        throw new Error(`Invalid task start time "${startTime}" returned by AI. Please try again.`);
      }
      if (!title) {
        throw new Error('AI returned a task with an empty title. Please try again.');
      }
      if (!CATEGORIES.includes(category)) {
        throw new Error(`Invalid task category "${String(category)}" returned by AI. Please try again.`);
      }
      if (!Number.isInteger(duration) || duration < 15 || duration > 720) {
        throw new Error(`Invalid task duration "${String(duration)}" returned by AI. Please try again.`);
      }

      tasks.push({ startTime, title, category, durationMinutes: duration });
    }

    sortTasksInPlace(tasks);
    return { top3Priorities, tasks };
  }

  function extractInteractionText(responseJson) {
    if (!responseJson || typeof responseJson !== 'object') {
      throw new Error('Received an empty response from the AI planner. Please try again.');
    }
    if (responseJson.status && responseJson.status !== 'completed') {
      const errDetail = Array.isArray(responseJson.errors) && responseJson.errors[0]?.message
        ? responseJson.errors[0].message
        : `The AI planner stopped before finishing (status: ${responseJson.status}).`;
      throw new Error(errDetail);
    }
    if (!Array.isArray(responseJson.steps)) {
      throw new Error('The AI planner response was missing output steps. Please try again.');
    }

    const outputChunks = [];
    for (let i = responseJson.steps.length - 1; i >= 0; i--) {
      const step = responseJson.steps[i];
      if (!step || step.type !== 'model_output') {
        if (outputChunks.length > 0) break;
        continue;
      }
      if (Array.isArray(step.content)) {
        const stepTexts = [];
        for (const item of step.content) {
          if (item && item.type === 'text' && typeof item.text === 'string') {
            stepTexts.push(item.text);
          }
        }
        outputChunks.unshift(stepTexts.join(''));
      }
    }

    const combined = outputChunks.join('').trim();
    if (!combined) {
      throw new Error('The AI planner returned no text. Try adding a bit more detail and retry.');
    }
    return combined;
  }

  function buildPromptContext(dateKey, dateObj, promptText, modifyInstruction = '', previousProposal = null) {
    const now = new Date();
    const day = getDayBucket(dateKey, false);
    const isToday = dateKey === toLocalDateKey(now);
    const tz = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
      } catch {
        return 'local';
      }
    })();

    const payload = {
      targetDate: dateKey,
      targetWeekday: DAY_LONG[dateObj.getDay()],
      isToday,
      currentLocalTime: formatLocalTimeHHMM(now),
      timezone: tz,
      planningFramework: state.settings.framework,
      existingPriorities: day.priorities.map((p) => ({ text: p.text, done: p.done })),
      existingTasks: day.tasks.map((t) => ({
        startTime: t.startTime,
        durationMinutes: t.durationMinutes,
        title: t.title,
        category: t.category,
        done: t.done
      })),
      userRequest: promptText || 'Build a balanced, realistic daily plan around my existing schedule.'
    };

    if (state.chatMessages.length > 0) {
      payload.conversationHistory = state.chatMessages.slice(-6).map((m) => ({
        role: m.role,
        text: m.text
      }));
    }

    if (modifyInstruction && previousProposal) {
      payload.previousProposal = {
        top3Priorities: previousProposal.top3Priorities.map((p) => p.text),
        tasks: previousProposal.tasks.map((t) => ({
          startTime: t.startTime,
          durationMinutes: t.durationMinutes,
          title: t.title,
          category: t.category
        }))
      };
      payload.modifyInstruction = modifyInstruction;
    }

    return JSON.stringify(payload, null, 2);
  }

  function getFriendlyProxyError(status, errCode, apiMsg, apiReason) {
    const lowerMsg = apiMsg.toLowerCase();
    const lowerReason = apiReason.toLowerCase();

    if (errCode === 'MISSING_API_KEY') {
      return 'AI planning is almost ready — the server API key has not been configured yet. You can still add and edit tasks manually.';
    }
    if (errCode === 'ORIGIN_NOT_ALLOWED') {
      return 'This app URL is not authorized to use the AI planner service. Please open the official GitHub Pages site.';
    }
    if (errCode === 'PAYLOAD_TOO_LARGE' || errCode === 'INPUT_TOO_LARGE' || status === 413) {
      return 'Your planning notes are too long. Please shorten your request and try again.';
    }
    if (
      status === 401 ||
      status === 403 ||
      lowerReason.includes('api_key') ||
      (status === 400 && lowerMsg.includes('api key'))
    ) {
      return 'The AI planner service could not authenticate with Gemini. Please try again later.';
    }
    if (status === 404) {
      return 'The AI planner service or model could not be found. Please try again later.';
    }
    if (status === 429) {
      return 'Too many AI requests right now. Please wait a moment and try again.';
    }
    if (errCode === 'UPSTREAM_TIMEOUT' || status === 504) {
      return 'The AI planner took too long to respond. Please try again in a moment.';
    }
    if (status === 502 || status === 503 || status >= 500) {
      if (lowerMsg.includes('high demand') || lowerMsg.includes('overloaded')) {
        return 'The AI model is temporarily busy due to high demand. Please try again in a moment.';
      }
      return 'The AI planner service is temporarily unavailable. Please try again in a few moments.';
    }
    if (status === 400) {
      return apiMsg
        ? `Could not process your planning request: ${apiMsg}`
        : 'Could not process your planning request. Try rephrasing or shortening your notes.';
    }
    return apiMsg
      ? `Something went wrong while generating your plan: ${apiMsg}`
      : `Could not generate your plan right now (error ${status}). Please try again.`;
  }

  async function requestGeminiPlan(dateKey, dateObj, promptText, modifyInstruction = '', previousProposal = null) {
    if (!navigator.onLine) {
      throw new Error("You're offline right now. Reconnect to generate an AI plan — you can still manage your schedule manually.");
    }

    const systemInstruction = [
      'You are a practical daily planning assistant.',
      'Plan a realistic, focused schedule for the provided targetDate, planningFramework, and userRequest.',
      'Schedule around existingTasks to avoid time clashes whenever possible.',
      'If isToday is true, prefer scheduling new tasks at or after currentLocalTime.',
      'Use 24-hour HH:MM startTime values (00:00 to 23:59).',
      'Only use categories: Work, Learning, Creative, Personal.',
      'durationMinutes must be an integer between 15 and 480.',
      'Return at most 3 concise top3Priorities.',
      'If modifyInstruction and previousProposal are provided, revise previousProposal to satisfy modifyInstruction while still respecting existingTasks.'
    ].join(' ');

    const body = {
      model: state.model || DEFAULT_MODEL,
      store: false,
      system_instruction: systemInstruction,
      input: buildPromptContext(dateKey, dateObj, promptText, modifyInstruction, previousProposal),
      generation_config: {
        thinking_level: 'low'
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: PLAN_JSON_SCHEMA
      }
    };

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response;
    try {
      response = await fetch(AI_PROXY_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('The AI planner took too long to respond. Please try again.');
      }
      throw new Error('Could not reach the AI planner service. Please check your connection and try again.');
    } finally {
      window.clearTimeout(timer);
    }

    if (!response.ok) {
      let apiMsg = '';
      let apiReason = '';
      let errCode = '';
      try {
        const errJson = await response.json();
        const errObj = Array.isArray(errJson) ? errJson[0]?.error : errJson?.error;
        errCode = typeof errObj?.code === 'string' ? errObj.code : '';
        apiMsg = typeof errObj?.message === 'string' ? errObj.message : '';
        apiReason = typeof errObj?.reason === 'string' ? errObj.reason : '';
        if (!apiReason && Array.isArray(errObj?.details)) {
          const info = errObj.details.find((d) => d && typeof d.reason === 'string');
          if (info) apiReason = info.reason;
        }
      } catch {
        // Ignore parse failure on error body.
      }
      const sanitizedMsg = apiMsg
        .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
        .trim()
        .slice(0, 180);

      throw new Error(getFriendlyProxyError(response.status, errCode, sanitizedMsg, apiReason));
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('Received an unreadable response from the AI planner. Please try again.');
    }

    const text = extractInteractionText(data);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Received an invalid plan format from AI. Please try regenerating.');
    }

    return validatePlanPayload(parsed);
  }

  function createPendingProposal(dateKey, dateObj, plan, promptText) {
    state.proposal = {
      dateKey,
      dateLabel: formatDateLabel(dateObj),
      promptText: promptText || 'Balanced daily plan',
      top3Priorities: plan.top3Priorities.map((text, idx) => ({
        id: `pp_${idx}`,
        text,
        selected: true
      })),
      priorityMode: 'fill',
      tasks: plan.tasks.map((task, idx) => ({
        id: `pt_${idx}`,
        ...task,
        include: true,
        resolution: 'keep',
        conflicts: []
      }))
    };
    recomputeProposalConflicts();
  }

  function recomputeProposalConflicts() {
    if (!state.proposal) return;
    const day = getDayBucket(state.proposal.dateKey, false);
    for (const pt of state.proposal.tasks) {
      pt.conflicts = day.tasks.filter((existing) =>
        tasksOverlap(pt.startTime, pt.durationMinutes, existing.startTime, existing.durationMinutes)
      );
      if (pt.conflicts.length === 0) {
        pt.resolution = 'add';
      } else if (pt.resolution === 'add') {
        pt.resolution = 'keep';
      }
    }
  }

  function resetApplyButton() {
    const applyButton = $('#applyDrafts', live);
    if (!applyButton) return;
    applyButton.classList.remove('is-applied');
    const label = $('span', applyButton);
    const icon = $('use', applyButton);
    const targetKey = state.proposal ? state.proposal.dateKey : state.activeDateKey;
    const todayKey = toLocalDateKey(new Date());
    if (label) {
      label.textContent = targetKey === todayKey ? "Apply to Today's Schedule" : `Apply to ${targetKey}`;
    }
    if (icon) icon.setAttribute('href', '#i-calendar-plus');
  }

  function renderLiveChatThread() {
    const thread = $('#liveChatThread', live);
    if (!thread) return;

    const frag = document.createDocumentFragment();
    frag.appendChild(
      el('div', { className: 'ai-bubble' }, [
        el('div', { className: 'ai-bubble-head' }, [
          svgUse('#i-sparkle', 'ic ic-xs'),
          el('span', { textContent: 'Stratum AI' })
        ]),
        el('p', {
          textContent: "Share your raw thoughts, meetings, or priorities by typing or voice. I'll organize them into realistic time blocks you can refine before applying."
        })
      ])
    );

    if (state.chatMessages.length === 0) {
      frag.appendChild(
        el('div', {
          className: 'user-bubble',
          id: 'liveUserBubble',
          textContent: 'Turn this keynote into a calm, realistic day. Protect my morning focus.'
        })
      );
    } else {
      state.chatMessages.forEach((msg) => {
        if (msg.role === 'user') {
          frag.appendChild(el('div', { className: 'user-bubble', textContent: msg.text }));
        } else {
          frag.appendChild(
            el('div', { className: 'ai-bubble' }, [
              el('div', { className: 'ai-bubble-head' }, [
                svgUse('#i-sparkle', 'ic ic-xs'),
                el('span', { textContent: 'Stratum AI' })
              ]),
              el('p', { textContent: msg.text })
            ])
          );
        }
      });
    }

    if (state.isGenerating) {
      frag.appendChild(
        el('div', { className: 'ai-thinking', role: 'status', 'aria-live': 'polite' }, [
          el('span', { className: 'thinking-dots', 'aria-hidden': 'true' }, [el('i'), el('i'), el('i')]),
          el('span', { textContent: 'Stratum AI is drafting your time blocks…' })
        ])
      );
    }

    thread.replaceChildren(frag);
  }

  function renderLiveAI() {
    if (!live) return;
    const activeDate = getActiveDateObj();
    const todayKey = toLocalDateKey(new Date());
    const eyebrow = $('#liveEyebrow', live);
    if (eyebrow) {
      const prefix = state.activeDateKey === todayKey ? 'Today' : DAY_SHORT[activeDate.getDay()];
      eyebrow.textContent = `${prefix} · ${activeDate.getDate()} ${MONTH_SHORT[activeDate.getMonth()]}`;
    }

    // Online/Offline pill
    const pill = $('#livePill', live);
    const pillText = $('#livePillText', live);
    if (pill) pill.classList.toggle('is-offline', !navigator.onLine);
    if (pillText) pillText.textContent = navigator.onLine ? 'Online' : 'Offline';

    // Sync framework pills
    $$('.fw-pill', live).forEach((btn) => {
      const active = btn.dataset.fw === state.settings.framework;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const fwHint = $('#fwHint', live);
    if (fwHint) fwHint.textContent = FRAMEWORK_HINTS[state.settings.framework] || FRAMEWORK_HINTS.freeform;

    // Sync Save to Yearly Goals button
    const saveGoalsBtn = $('#saveGoals', live);
    if (saveGoalsBtn) {
      saveGoalsBtn.classList.toggle('is-saved', Boolean(state.goals.savedFromLive));
      saveGoalsBtn.setAttribute('aria-pressed', String(Boolean(state.goals.savedFromLive)));
      const label = $('span', saveGoalsBtn);
      const icon = $('use', saveGoalsBtn);
      if (label) label.textContent = state.goals.savedFromLive ? 'Saved to Goals' : 'Save to Yearly Goals';
      if (icon) icon.setAttribute('href', state.goals.savedFromLive ? '#i-check' : '#i-save');
    }

    renderLiveChatThread();

    const prioBox = $('#livePrioBox', live);
    const draftList = $('#draftList', live);
    const aiLabelText = $('#aiLabelText', live);
    const videoChip = $('#videoChip', live);
    if (videoChip) videoChip.hidden = state.chatMessages.length > 0;

    if (!state.proposal) {
      if (prioBox) prioBox.hidden = true;
      if (state.chatMessages.length === 0) {
        if (aiLabelText) aiLabelText.textContent = 'Stratum AI draft · 3 blocks ready';
        if (draftList && !draftList.querySelector('[data-sample-title]')) {
          const starterItems = [
            { title: 'Polish onboarding copy', start: '09:00', dur: 60, cat: 'Work' },
            { title: 'Review AI schedule drafts', start: '10:15', dur: 45, cat: 'Learning' },
            { title: 'Record launch teaser', start: '11:15', dur: 45, cat: 'Creative' }
          ];
          const frag = document.createDocumentFragment();
          starterItems.forEach((item) => {
            frag.appendChild(
              el('button', {
                type: 'button',
                className: `draft-card ${item.cat.toLowerCase()} is-on`,
                'aria-pressed': 'true',
                'data-sample-title': item.title,
                'data-sample-start': item.start,
                'data-sample-dur': String(item.dur),
                'data-sample-cat': item.cat
              }, [
                el('span', { className: 'cat-icon-tile' }, svgUse(CATEGORY_ICON[item.cat] || '#i-briefcase')),
                el('span', { className: 'draft-copy' }, [
                  el('span', { className: 'draft-title', textContent: item.title }),
                  el('span', { className: 'draft-meta' }, [
                    el('i', { className: 'cat-dot' }),
                    el('b', { className: 'cat-text', textContent: item.cat }),
                    el('span', { textContent: `${formatRange12(item.start, item.dur)} · ${formatDuration(item.dur)}` })
                  ])
                ]),
                el('span', { className: 'draft-check', 'aria-hidden': 'true' }, svgUse('#i-check'))
              ])
            );
          });
          draftList.replaceChildren(frag);
        }
      }
      resetApplyButton();
      return;
    }

    const p = state.proposal;
    recomputeProposalConflicts();

    if (aiLabelText) {
      aiLabelText.textContent = `Stratum AI draft · ${p.tasks.length} block${p.tasks.length === 1 ? '' : 's'} for ${p.dateKey}`;
    }

    // Proposed Priorities + Priority Conflict Mode
    if (prioBox) {
      if (p.top3Priorities.length === 0) {
        prioBox.hidden = true;
      } else {
        prioBox.hidden = false;
        const day = getDayBucket(p.dateKey, false);
        const existingCount = day.priorities.length;
        const selectedCount = p.top3Priorities.filter((x) => x.selected).length;
        const children = [
          el('div', { className: 'ai-prio-head' }, [
            el('span', { textContent: 'Suggested Top 3 Priorities' }),
            el('span', { textContent: `${selectedCount}/${p.top3Priorities.length}` })
          ])
        ];
        p.top3Priorities.forEach((item) => {
          const cb = el('input', {
            type: 'checkbox',
            checked: item.selected,
            onchange: () => {
              item.selected = cb.checked;
              renderLiveAI();
            }
          });
          children.push(
            el('label', { className: 'ai-prio-item' }, [
              cb,
              el('span', { textContent: item.text })
            ])
          );
        });

        if (existingCount > 0 && selectedCount > 0 && existingCount + selectedCount > 3) {
          const mkRadio = (val, text) => el('label', { className: 'ai-clash-opt' }, [
            el('input', {
              type: 'radio',
              name: 'ai-prio-mode',
              value: val,
              checked: p.priorityMode === val,
              onchange: () => { p.priorityMode = val; }
            }),
            el('span', { textContent: text })
          ]);
          children.push(
            el('div', { className: 'ai-clash-box' }, [
              el('div', { className: 'ai-clash-title', textContent: `Already ${existingCount} on ${p.dateKey} (cap 3):` }),
              el('div', { className: 'ai-clash-opts' }, [
                mkRadio('fill', 'Fill slots'),
                mkRadio('keep', 'Keep existing'),
                mkRadio('replace', 'Replace')
              ])
            ])
          );
        }

        prioBox.replaceChildren(...children);
      }
    }

    // Proposed Tasks (.draft-card + optional clash resolution box)
    if (draftList) {
      const frag = document.createDocumentFragment();
      p.tasks.forEach((pt) => {
        const catSlug = pt.category.toLowerCase();
        const card = el('button', {
          type: 'button',
          className: `draft-card ${catSlug}${pt.include ? ' is-on' : ''}`,
          'aria-pressed': String(pt.include),
          onclick: () => {
            pt.include = !pt.include;
            renderLiveAI();
          }
        }, [
          el('span', { className: 'cat-icon-tile' }, svgUse(CATEGORY_ICON[pt.category] || '#i-briefcase')),
          el('span', { className: 'draft-copy' }, [
            el('span', { className: 'draft-title', textContent: pt.title }),
            el('span', { className: 'draft-meta' }, [
              el('i', { className: 'cat-dot' }),
              el('b', { className: 'cat-text', textContent: pt.category }),
              el('span', { textContent: `${formatRange12(pt.startTime, pt.durationMinutes)} · ${formatDuration(pt.durationMinutes)}` })
            ])
          ]),
          el('span', { className: 'draft-check', 'aria-hidden': 'true' }, svgUse('#i-check'))
        ]);

        const wrapper = el('div', {}, [card]);

        if (pt.include && pt.conflicts.length > 0) {
          const names = pt.conflicts.map((c) => `${c.title} (${c.startTime})`).join(', ');
          const groupName = `clash-${pt.id}`;
          const mkOpt = (val, labelText) => el('label', { className: 'ai-clash-opt' }, [
            el('input', {
              type: 'radio',
              name: groupName,
              value: val,
              checked: pt.resolution === val,
              onchange: () => { pt.resolution = val; }
            }),
            el('span', { textContent: labelText })
          ]);
          wrapper.appendChild(
            el('div', { className: 'ai-clash-box' }, [
              el('div', { className: 'ai-clash-title', textContent: `Clash with ${names}` }),
              el('div', { className: 'ai-clash-opts' }, [
                mkOpt('keep', 'Keep existing'),
                mkOpt('overlap', 'Allow overlap'),
                mkOpt('replace', 'Replace')
              ])
            ])
          );
        }

        frag.appendChild(wrapper);
      });
      draftList.replaceChildren(frag);
    }

    resetApplyButton();
  }

  async function handleGeneratePlan(overrideText = '') {
    if (!live || state.isGenerating) return;
    const aiInput = $('#aiInput', live);
    const aiGenerate = $('#aiGenerate', live);
    const draftList = $('#draftList', live);
    const liveChat = $('#liveChat', live);

    setAiError('');
    if (state.isRecording) stopVoiceRecognition();

    const dateObj = getActiveDateObj();
    const dateKey = state.activeDateKey;
    const typed = typeof overrideText === 'string' && overrideText.trim()
      ? overrideText.trim()
      : (aiInput ? aiInput.value.trim() : '');
    const isModifying = Boolean(typed && state.proposal && state.proposal.dateKey === dateKey);
    const userMessage = typed || 'Plan a calm, realistic day protecting morning focus.';
    const promptText = isModifying ? state.proposal.promptText : userMessage;
    const modifyInstruction = isModifying ? typed : '';
    const previousProposal = isModifying ? state.proposal : null;

    state.chatMessages.push({ role: 'user', text: userMessage });
    if (aiInput) aiInput.value = '';

    state.isGenerating = true;
    const genSpan = aiGenerate ? $('span', aiGenerate) : null;
    if (aiGenerate) {
      aiGenerate.disabled = true;
      aiGenerate.setAttribute('aria-busy', 'true');
      if (genSpan) genSpan.textContent = 'Generating…';
    }
    if (draftList) draftList.classList.add('is-refreshing');
    renderLiveChatThread();
    if (liveChat) liveChat.scrollTop = liveChat.scrollHeight;

    try {
      const plan = await requestGeminiPlan(dateKey, dateObj, promptText, modifyInstruction, previousProposal);
      createPendingProposal(dateKey, dateObj, plan, isModifying ? `${promptText} (${modifyInstruction})` : promptText);
      const count = plan.tasks.length;
      const prioCount = plan.top3Priorities.length;
      const replyText = isModifying
        ? `Updated your draft with ${count} time block${count === 1 ? '' : 's'}. Review or adjust any block below before applying to your schedule.`
        : `I've organized your thoughts into ${count} focused time block${count === 1 ? '' : 's'}${prioCount > 0 ? ` and ${prioCount} top priorit${prioCount === 1 ? 'y' : 'ies'}` : ''}. Toggle any card or tell me what to refine before applying.`;
      state.chatMessages.push({ role: 'assistant', text: replyText });
      renderLiveAI();
      if (liveChat) liveChat.scrollTop = liveChat.scrollHeight;
      showToast(live, `Stratum AI draft ready · ${count} block${count === 1 ? '' : 's'} for ${dateKey}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to generate your plan right now. Please try again.';
      setAiError(msg);
      showToast(live, 'Could not generate plan — see notice above.');
    } finally {
      state.isGenerating = false;
      renderLiveChatThread();
      if (draftList) draftList.classList.remove('is-refreshing');
      if (aiGenerate) {
        aiGenerate.disabled = false;
        aiGenerate.removeAttribute('aria-busy');
        if (genSpan) genSpan.textContent = 'Generate Plan';
      }
    }
  }

  function approveProposal() {
    const applyButton = $('#applyDrafts', live);
    if (!applyButton) return;

    // If user hasn't generated a live proposal yet, apply the checked starter sample cards directly
    if (!state.proposal) {
      const draftCards = $$('.draft-card.is-on', live);
      if (draftCards.length === 0) {
        showToast(live, 'Pick at least one block to apply.');
        return;
      }
      const key = state.activeDateKey;
      const day = getDayBucket(key, true);
      const existingSigs = new Set(day.tasks.map((t) => `${t.title.toLowerCase()}|${t.startTime}`));
      let added = 0;
      draftCards.forEach((card) => {
        const title = card.dataset.sampleTitle || $('.draft-title', card)?.textContent?.trim() || 'Focus block';
        const startTime = card.dataset.sampleStart || '09:00';
        const durationMinutes = Number(card.dataset.sampleDur) || 45;
        const category = normalizeCategory(card.dataset.sampleCat || 'Work');
        const sig = `${title.toLowerCase()}|${startTime}`;
        if (!existingSigs.has(sig)) {
          day.tasks.push({ id: makeId('t'), title, startTime, durationMinutes, category, done: false });
          existingSigs.add(sig);
          added += 1;
        }
      });
      sortTasksInPlace(day.tasks);
      saveData();
      renderAll();
      applyButton.classList.add('is-applied');
      const label = $('span', applyButton);
      const icon = $('use', applyButton);
      if (label) label.textContent = "Added to Schedule";
      if (icon) icon.setAttribute('href', '#i-check');
      showToast(live, added > 0 ? `${added} block${added === 1 ? '' : 's'} added to ${key}.` : 'Those blocks are already on your schedule.');
      return;
    }

    const p = state.proposal;
    recomputeProposalConflicts();
    const includedTasks = p.tasks.filter((t) => t.include);
    const selectedPrios = p.top3Priorities.filter((x) => x.selected);

    if (includedTasks.length === 0 && selectedPrios.length === 0) {
      showToast(live, 'Pick at least one block or priority to apply.');
      return;
    }

    const day = getDayBucket(p.dateKey, true);
    let addedPrios = 0;
    let addedTasks = 0;
    let replacedCount = 0;
    let skippedClashes = 0;

    // 1. Priorities
    if (selectedPrios.length > 0) {
      if (p.priorityMode === 'replace') {
        day.priorities = selectedPrios.slice(0, 3).map((x) => ({
          id: makeId('p'),
          text: x.text,
          done: false
        }));
        addedPrios = day.priorities.length;
      } else if (p.priorityMode === 'fill' || day.priorities.length + selectedPrios.length <= 3) {
        const seen = new Set(day.priorities.map((x) => x.text.trim().toLowerCase()));
        for (const item of selectedPrios) {
          if (day.priorities.length >= 3) break;
          const norm = item.text.trim().toLowerCase();
          if (seen.has(norm)) continue;
          day.priorities.push({ id: makeId('p'), text: item.text, done: false });
          seen.add(norm);
          addedPrios += 1;
        }
      }
    }

    // 2. Tasks (never silently overwrite clashes)
    const idsToRemove = new Set();
    const tasksToAdd = [];

    for (const pt of includedTasks) {
      if (pt.conflicts.length === 0 || pt.resolution === 'add' || pt.resolution === 'overlap') {
        tasksToAdd.push({
          id: makeId('t'),
          startTime: pt.startTime,
          title: pt.title,
          category: pt.category,
          durationMinutes: pt.durationMinutes,
          done: false
        });
        addedTasks += 1;
      } else if (pt.resolution === 'replace') {
        for (const existing of pt.conflicts) idsToRemove.add(existing.id);
        tasksToAdd.push({
          id: makeId('t'),
          startTime: pt.startTime,
          title: pt.title,
          category: pt.category,
          durationMinutes: pt.durationMinutes,
          done: false
        });
        addedTasks += 1;
      } else {
        skippedClashes += 1;
      }
    }

    if (idsToRemove.size > 0) {
      replacedCount = idsToRemove.size;
      day.tasks = day.tasks.filter((t) => !idsToRemove.has(t.id));
    }
    day.tasks.push(...tasksToAdd);
    sortTasksInPlace(day.tasks);
    cleanupDayIfEmpty(p.dateKey);
    saveData();

    state.activeDateKey = p.dateKey;
    state.proposal = null;
    renderAll();

    applyButton.classList.add('is-applied');
    const label = $('span', applyButton);
    const icon = $('use', applyButton);
    if (label) label.textContent = "Added to Schedule";
    if (icon) icon.setAttribute('href', '#i-check');

    const parts = [];
    if (addedTasks > 0) parts.push(`Scheduled ${addedTasks} task${addedTasks === 1 ? '' : 's'}`);
    if (addedPrios > 0) parts.push(`${addedPrios} priorit${addedPrios === 1 ? 'y' : 'ies'}`);
    if (replacedCount > 0) parts.push(`replaced ${replacedCount}`);
    if (skippedClashes > 0) parts.push(`skipped ${skippedClashes} clash${skippedClashes === 1 ? '' : 'es'}`);
    showToast(live, parts.join(' · ') || 'No changes applied.');
  }

  /* ==========================================================================
     04 · Future Booking Sheet (Expandable Calendar + Real localStorage Booking)
     ========================================================================== */

  const booking = $('#bookingOverlay');
  const switchHandlers = new Map();

  function initFutureBooking() {
    if (!booking) return;
    const sheet = $('#bookingSheet', booking);
    const dim = $('#bookingDim', booking);
    const fabBookBtn = $('#fabBookBtn');
    const bookingToAiBtn = $('#bookingToAiBtn', booking);
    const closeButton = $('#sheetClose', booking);
    const dateValue = $('#dateValue', booking);
    const bookButton = $('#bookBtn', booking);
    const bookLabel = $('#bookBtnText', booking);
    const holdSwitch = $('#holdSwitch', booking);
    const titleInput = $('#bookingTitleInput', booking);
    let sheetCloseTimer = null;
    let lastSheetInvoker = null;

    function resetBooking() {
      if (!bookButton || !bookButton.classList.contains('is-booked')) return;
      bookButton.classList.remove('is-booked');
      if (bookLabel) bookLabel.textContent = 'Book Slot';
      const icon = $('use', bookButton);
      if (icon) icon.setAttribute('href', '#i-calendar-plus');
    }

    function selectInGroup(buttons, selectedBtn) {
      buttons.forEach((button) => {
        const active = button === selectedBtn;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      });
    }

    const MAX_YEARS_AHEAD = 10;
    const dateField = $('.date-field', booking);
    const dateTrigger = $('#dateTrigger', booking);
    const dateSub = $('#dateSub', booking);
    const dateCalendar = $('#dateCalendar', booking);
    const calPrev = $('#calPrev', booking);
    const calNext = $('#calNext', booking);
    const calTitle = $('#calTitle', booking);
    const calTitleText = $('#calTitleText', booking);
    const calDaysView = $('#calDaysView', booking);
    const calMonthsView = $('#calMonthsView', booking);
    const calYearsView = $('#calYearsView', booking);
    const calDays = $('#calDays', booking);
    const calMonths = $('#calMonths', booking);
    const calYears = $('#calYears', booking);

    const today = startOfDay(new Date());
    const maxYear = today.getFullYear() + MAX_YEARS_AHEAD;
    const maxDate = new Date(maxYear, 11, 31);

    function isDisabledDate(date) {
      return date.getTime() < today.getTime() || date.getTime() > maxDate.getTime();
    }

    function relativeLabel(date) {
      const days = Math.round((startOfDay(date).getTime() - today.getTime()) / DAY_MS);
      if (days <= 0) return 'Today';
      if (days === 1) return 'Tomorrow';
      if (days < 21) return `In ${days} days`;
      if (days < 60) return `In ${Math.round(days / 7)} weeks`;
      const months = Math.max(1, Math.round(days / 30.44));
      return months === 1 ? 'In 1 month' : `In ${months} months`;
    }

    let selected = parseISODate(dateTrigger && dateTrigger.dataset.selected) || getLocalDateWithOffset(7);
    if (selected.getTime() < today.getTime()) selected = getLocalDateWithOffset(1);
    if (selected.getTime() > maxDate.getTime()) selected = new Date(maxDate);
    let viewYear = selected.getFullYear();
    let viewMonth = selected.getMonth();
    let calView = 'days';

    function commitDate(date) {
      selected = startOfDay(date);
      if (dateTrigger) dateTrigger.dataset.selected = toLocalDateKey(selected);
      if (dateValue) dateValue.textContent = formatDateLabel(selected);
      if (dateSub) dateSub.textContent = relativeLabel(selected);
      resetBooking();
    }

    function setCalendarOpen(open, options) {
      if (!dateTrigger || !dateCalendar) return;
      const shouldScroll = !options || options.scroll !== false;
      dateTrigger.setAttribute('aria-expanded', String(open));
      dateCalendar.inert = !open;
      dateCalendar.setAttribute('aria-hidden', String(!open));
      if (dateField) dateField.classList.toggle('is-open', open);
      if (!open) return;
      calView = 'days';
      viewYear = selected.getFullYear();
      viewMonth = selected.getMonth();
      renderCalendar();
      if (shouldScroll) {
        window.setTimeout(() => {
          dateCalendar.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
        }, reduceMotion ? 0 : 140);
      }
    }

    const monthIndex = (year, month) => year * 12 + month;
    function canStep(delta) {
      if (calView === 'days') {
        const next = monthIndex(viewYear, viewMonth) + delta;
        return next >= monthIndex(today.getFullYear(), today.getMonth()) && next <= monthIndex(maxYear, 11);
      }
      if (calView === 'months') {
        const next = viewYear + delta;
        return next >= today.getFullYear() && next <= maxYear;
      }
      return false;
    }

    function stepView(delta) {
      if (!canStep(delta)) return;
      if (calView === 'days') {
        const next = new Date(viewYear, viewMonth + delta, 1);
        viewYear = next.getFullYear();
        viewMonth = next.getMonth();
      } else if (calView === 'months') {
        viewYear += delta;
      }
      renderCalendar();
    }

    function focusFirst(container, selector) {
      if (!container) return false;
      const target = container.querySelector(selector);
      if (!target) return false;
      target.focus({ preventScroll: true });
      return true;
    }

    function renderDays() {
      if (!calDays) return;
      const lead = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7;
      const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
      const totalCells = Math.ceil((lead + daysInMonth) / 7) * 7;
      const cells = document.createDocumentFragment();
      for (let index = 0; index < totalCells; index++) {
        const dayNumber = index - lead + 1;
        if (dayNumber < 1 || dayNumber > daysInMonth) {
          const blank = document.createElement('span');
          blank.className = 'cal-blank';
          blank.setAttribute('aria-hidden', 'true');
          cells.appendChild(blank);
          continue;
        }
        const date = new Date(viewYear, viewMonth, dayNumber);
        const disabled = isDisabledDate(date);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'cal-day';
        button.dataset.day = toLocalDateKey(date);
        button.textContent = String(dayNumber);
        button.disabled = disabled;
        button.setAttribute('aria-label', `${DAY_LONG[date.getDay()]} ${dayNumber} ${MONTH_LONG[viewMonth]} ${viewYear}${disabled ? ', unavailable' : ''}`);
        if (date.getTime() === today.getTime()) button.classList.add('is-today');
        if (date.getTime() === selected.getTime()) {
          button.classList.add('is-selected');
          button.setAttribute('aria-pressed', 'true');
        }
        cells.appendChild(button);
      }
      calDays.replaceChildren(cells);
      const tabbable = calDays.querySelector('.cal-day.is-selected:not(:disabled)') || calDays.querySelector('.cal-day:not(:disabled)');
      $$('.cal-day', calDays).forEach((button) => { button.tabIndex = button === tabbable ? 0 : -1; });
    }

    function renderMonths() {
      if (!calMonths) return;
      const cells = document.createDocumentFragment();
      MONTH_SHORT.forEach((name, month) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'cal-cell';
        button.dataset.month = String(month);
        button.textContent = name;
        const disabled = viewYear === today.getFullYear() && month < today.getMonth();
        button.disabled = disabled;
        button.setAttribute('aria-label', `${MONTH_LONG[month]} ${viewYear}${disabled ? ', unavailable' : ''}`);
        if (viewYear === today.getFullYear() && month === today.getMonth()) button.classList.add('is-current');
        if (viewYear === selected.getFullYear() && month === selected.getMonth()) {
          button.classList.add('is-selected');
          button.setAttribute('aria-pressed', 'true');
        }
        cells.appendChild(button);
      });
      calMonths.replaceChildren(cells);
    }

    function renderYears() {
      if (!calYears) return;
      const cells = document.createDocumentFragment();
      for (let year = today.getFullYear(); year <= maxYear; year++) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'cal-cell';
        button.dataset.year = String(year);
        button.textContent = String(year);
        button.setAttribute('aria-label', String(year));
        if (year === today.getFullYear()) button.classList.add('is-current');
        if (year === selected.getFullYear()) {
          button.classList.add('is-selected');
          button.setAttribute('aria-pressed', 'true');
        }
        cells.appendChild(button);
      }
      calYears.replaceChildren(cells);
    }

    function renderCalendar() {
      if (!dateCalendar) return;
      if (calDaysView) calDaysView.hidden = calView !== 'days';
      if (calMonthsView) calMonthsView.hidden = calView !== 'months';
      if (calYearsView) calYearsView.hidden = calView !== 'years';
      if (calTitleText) {
        calTitleText.textContent = calView === 'days'
          ? `${MONTH_LONG[viewMonth]} ${viewYear}`
          : calView === 'months'
            ? String(viewYear)
            : `${today.getFullYear()} – ${maxYear}`;
      }
      if (calTitle) {
        calTitle.disabled = calView === 'years';
        calTitle.setAttribute('aria-label', calView === 'days' ? 'Choose month and year' : calView === 'months' ? 'Choose year' : 'Year range');
      }
      if (calPrev) {
        calPrev.disabled = !canStep(-1);
        calPrev.setAttribute('aria-label', calView === 'months' ? 'Previous year' : 'Previous month');
      }
      if (calNext) {
        calNext.disabled = !canStep(1);
        calNext.setAttribute('aria-label', calView === 'months' ? 'Next year' : 'Next month');
      }
      if (calView === 'days') renderDays();
      else if (calView === 'months') renderMonths();
      else renderYears();
    }

    if (dateTrigger) {
      dateTrigger.addEventListener('click', () => {
        setCalendarOpen(dateTrigger.getAttribute('aria-expanded') !== 'true');
      });
    }
    if (calPrev) calPrev.addEventListener('click', () => stepView(-1));
    if (calNext) calNext.addEventListener('click', () => stepView(1));

    if (calTitle) {
      calTitle.addEventListener('click', () => {
        if (calView === 'days') {
          calView = 'months';
          renderCalendar();
          if (!focusFirst(calMonths, '.cal-cell.is-selected:not(:disabled)')) focusFirst(calMonths, '.cal-cell:not(:disabled)');
        } else if (calView === 'months') {
          calView = 'years';
          renderCalendar();
          if (!focusFirst(calYears, '.cal-cell.is-selected')) focusFirst(calYears, '.cal-cell');
        }
      });
    }

    if (calMonths) {
      calMonths.addEventListener('click', (event) => {
        const button = event.target.closest('.cal-cell');
        if (!button || button.disabled) return;
        viewMonth = Number(button.dataset.month);
        calView = 'days';
        renderCalendar();
        if (!focusFirst(calDays, '.cal-day.is-selected:not(:disabled)')) focusFirst(calDays, '.cal-day:not(:disabled)');
      });
    }

    if (calYears) {
      calYears.addEventListener('click', (event) => {
        const button = event.target.closest('.cal-cell');
        if (!button) return;
        viewYear = Number(button.dataset.year);
        if (viewYear === today.getFullYear() && viewMonth < today.getMonth()) viewMonth = today.getMonth();
        calView = 'months';
        renderCalendar();
        if (!focusFirst(calMonths, '.cal-cell.is-selected:not(:disabled)')) focusFirst(calMonths, '.cal-cell:not(:disabled)');
      });
    }

    if (calDays) {
      calDays.addEventListener('click', (event) => {
        const button = event.target.closest('.cal-day');
        if (!button || button.disabled) return;
        const date = parseISODate(button.dataset.day);
        if (!date) return;
        commitDate(date);
        setCalendarOpen(false);
        if (dateTrigger) dateTrigger.focus({ preventScroll: true });
      });

      calDays.addEventListener('keydown', (event) => {
        const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
        const offset = offsets[event.key];
        if (!offset) return;
        const button = event.target.closest('.cal-day');
        if (!button) return;
        const current = parseISODate(button.dataset.day);
        if (!current) return;
        event.preventDefault();
        const next = new Date(current.getFullYear(), current.getMonth(), current.getDate() + offset);
        if (isDisabledDate(next)) return;
        viewYear = next.getFullYear();
        viewMonth = next.getMonth();
        renderCalendar();
        focusFirst(calDays, `[data-day="${toLocalDateKey(next)}"]`);
      });
    }

    commitDate(selected);
    setCalendarOpen(false, { scroll: false });

    if (titleInput) titleInput.addEventListener('input', resetBooking);

    ['.slot-chip', '.pill-cat', '.repeat-seg button'].forEach((selector) => {
      const buttons = $$(selector, booking);
      buttons.forEach((button) => {
        button.addEventListener('click', () => {
          selectInGroup(buttons, button);
          resetBooking();
        });
      });
    });

    if (holdSwitch) switchHandlers.set(holdSwitch, () => resetBooking());

    if (bookButton) {
      bookButton.addEventListener('click', () => {
        if (bookButton.classList.contains('is-booked')) return;
        const timeChip = $('.slot-chip.is-active', booking);
        const startTime = (timeChip && timeChip.dataset.time) || '13:00';
        const timeText = timeChip ? timeChip.textContent.trim() : '1:00 PM';
        const catChip = $('.pill-cat.is-active', booking);
        const category = normalizeCategory((catChip && catChip.dataset.cat) || 'Creative');
        const repeatChip = $('.repeat-seg button.is-active', booking);
        const repeatText = (repeatChip && repeatChip.dataset.repeat) || 'Once';
        const holdOn = holdSwitch ? holdSwitch.getAttribute('aria-checked') === 'true' : false;
        const customTitle = titleInput ? titleInput.value.trim().slice(0, 140) : '';
        const taskTitle = customTitle || `${category} focus block`;

        // Generate dates for Once / Daily (7d) / Weekly (4w) / Monthly (3m)
        const targetDates = [new Date(selected)];
        if (repeatText === 'Daily') {
          for (let i = 1; i < 7; i++) {
            targetDates.push(new Date(selected.getFullYear(), selected.getMonth(), selected.getDate() + i));
          }
        } else if (repeatText === 'Weekly') {
          for (let i = 1; i < 4; i++) {
            targetDates.push(new Date(selected.getFullYear(), selected.getMonth(), selected.getDate() + i * 7));
          }
        } else if (repeatText === 'Monthly') {
          for (let i = 1; i < 3; i++) {
            targetDates.push(new Date(selected.getFullYear(), selected.getMonth() + i, selected.getDate()));
          }
        }

        let createdCount = 0;
        targetDates.forEach((d) => {
          const key = toLocalDateKey(d);
          const day = getDayBucket(key, true);
          const sig = `${taskTitle.toLowerCase()}|${startTime}`;
          const exists = day.tasks.some((t) => `${t.title.toLowerCase()}|${t.startTime}` === sig);
          if (!exists) {
            const newTask = {
              id: makeId('t'),
              startTime,
              title: taskTitle,
              category,
              durationMinutes: 45,
              done: false
            };
            if (holdOn) newTask.tentative = true;
            day.tasks.push(newTask);
            sortTasksInPlace(day.tasks);
            createdCount += 1;
          }
        });

        saveData();
        renderAll();

        const dateText = dateValue ? dateValue.textContent : '';
        const shortDate = dateText.replace(/^[A-Za-z]{3}, /, '');
        const repeatNote = repeatText !== 'Once' ? ` · ${repeatText} (${createdCount})` : '';

        bookButton.classList.add('is-booked');
        if (bookLabel) bookLabel.textContent = holdOn ? 'Hold Saved' : 'Slot Booked';
        const icon = $('use', bookButton);
        if (icon) icon.setAttribute('href', '#i-check');
        showToast(
          booking,
          holdOn
            ? `Tentative hold saved · ${shortDate}, ${timeText}${repeatNote}`
            : `Booked · ${shortDate}, ${timeText}${repeatNote}`
        );
      });
    }

    function closeSheet(fromEscape = false) {
      if (booking.hidden) return;
      if (fromEscape && dateTrigger && dateTrigger.getAttribute('aria-expanded') === 'true') {
        setCalendarOpen(false, { scroll: false });
        dateTrigger.focus({ preventScroll: true });
        return;
      }
      if (dateTrigger && dateTrigger.getAttribute('aria-expanded') === 'true') {
        setCalendarOpen(false, { scroll: false });
      }
      booking.classList.remove('is-open');
      clearTimeout(sheetCloseTimer);
      sheetCloseTimer = setTimeout(() => {
        booking.hidden = true;
        if (lastSheetInvoker && typeof lastSheetInvoker.focus === 'function') {
          lastSheetInvoker.focus({ preventScroll: true });
        }
      }, reduceMotion ? 0 : 320);
    }

    function openSheet() {
      lastSheetInvoker = document.activeElement;
      clearTimeout(sheetCloseTimer);
      resetBooking();
      booking.hidden = false;
      requestAnimationFrame(() => booking.classList.add('is-open'));
      if (sheet) sheet.focus({ preventScroll: true });
    }

    closeBookingSheetFn = closeSheet;

    if (closeButton) closeButton.addEventListener('click', () => closeSheet(false));
    if (dim) dim.addEventListener('click', () => closeSheet(false));
    if (fabBookBtn) {
      fabBookBtn.addEventListener('click', () => {
        switchView('view-live-ai');
        const aiInput = $('#aiInput');
        if (aiInput) requestAnimationFrame(() => aiInput.focus({ preventScroll: true }));
      });
    }
    const liveBookFutureBtn = $('#liveBookFutureBtn');
    if (liveBookFutureBtn) liveBookFutureBtn.addEventListener('click', openSheet);
    const aiComposerBookBtn = $('#aiComposerBookBtn');
    if (aiComposerBookBtn) aiComposerBookBtn.addEventListener('click', openSheet);
    const sidebarBookBtn = $('#sidebarBookBtn');
    if (sidebarBookBtn) sidebarBookBtn.addEventListener('click', openSheet);
    if (bookingToAiBtn) {
      bookingToAiBtn.addEventListener('click', () => {
        closeSheet(false);
        switchView('view-live-ai');
      });
    }
  }

  /* ==========================================================================
     05 · Yearly Goals Cascade (Persisted + Push to Active Day's Schedule)
     ========================================================================== */

  const goalsScreen = $('#view-goals');

  function computeGoalPercent() {
    const g = state.goals;
    const mAvg = g.milestones.length
      ? g.milestones.reduce((sum, m) => sum + (m.done ? 100 : m.pct), 0) / g.milestones.length
      : 0;
    const sAvg = g.sprints.length
      ? g.sprints.reduce((sum, s) => sum + (s.done ? 100 : Math.round((s.doneSteps / Math.max(1, s.totalSteps)) * 100)), 0) / g.sprints.length
      : 0;
    return Math.round((mAvg + sAvg) / 2);
  }

  function renderGoals() {
    if (!goalsScreen) return;
    const g = state.goals;
    const pct = computeGoalPercent();

    const yearPill = $('#goalYearPill', goalsScreen);
    const goalTitle = $('#goalTitle', goalsScreen);
    const goalPct = $('#goalPct', goalsScreen);
    const goalBar = $('#goalBar', goalsScreen);
    const goalBarFill = $('#goalBarFill', goalsScreen);
    const goalTarget = $('#goalTarget', goalsScreen);
    const goalRemaining = $('#goalRemaining', goalsScreen);

    if (yearPill) yearPill.textContent = String(g.year);
    if (goalTitle) goalTitle.textContent = getPrimaryGoalTitle();
    if (goalPct) {
      goalPct.setAttribute('aria-label', `${pct} percent complete`);
      goalPct.replaceChildren(document.createTextNode(String(pct)), el('span', { textContent: '%' }));
    }
    if (goalBar) goalBar.setAttribute('aria-valuenow', String(pct));
    if (goalBarFill) goalBarFill.style.width = `${pct}%`;
    if (goalTarget) goalTarget.textContent = `Target · ${g.targetLabel}`;
    if (goalRemaining) goalRemaining.textContent = `${Math.max(0, 100 - pct)}% to go`;

    // Monthly Milestones
    const monthlyMeta = $('#monthlyMeta', goalsScreen);
    const monthlyList = $('#monthlyList', goalsScreen);
    const mDone = g.milestones.filter((m) => m.done).length;
    if (monthlyMeta) monthlyMeta.textContent = `${mDone} of ${g.milestones.length}`;
    if (monthlyList) {
      const frag = document.createDocumentFragment();
      g.milestones.forEach((m) => {
        const tick = el('i', { className: `tick${m.done ? ' is-done' : ''}` }, m.done ? svgUse('#i-check') : null);
        frag.appendChild(
          el('div', { className: 'mini-row' }, [
            el('button', {
              type: 'button',
              className: 'mini-row-btn',
              'aria-pressed': String(m.done),
              onclick: () => {
                m.done = !m.done;
                saveGoalsState();
                renderGoals();
                renderHome();
              }
            }, [
              el('span', { className: 'mini-name' }, [tick, document.createTextNode(m.title)]),
              el('b', { className: 'mini-val', textContent: `${m.done ? 100 : m.pct}%` })
            ])
          ])
        );
      });
      monthlyList.replaceChildren(frag);
    }

    // Weekly Sprints
    const weeklyList = $('#weeklyList', goalsScreen);
    if (weeklyList) {
      const frag = document.createDocumentFragment();
      g.sprints.forEach((s) => {
        const tick = el('i', { className: `tick${s.done ? ' is-done' : ''}` }, s.done ? svgUse('#i-check') : null);
        const dots = el('span', { className: 'dots', 'aria-hidden': 'true' });
        const filled = s.done ? s.totalSteps : s.doneSteps;
        for (let i = 0; i < s.totalSteps; i++) {
          dots.appendChild(el('i', { className: i < filled ? 'on' : '' }));
        }
        frag.appendChild(
          el('div', { className: 'mini-row' }, [
            el('button', {
              type: 'button',
              className: 'mini-row-btn',
              'aria-pressed': String(s.done),
              onclick: () => {
                s.done = !s.done;
                saveGoalsState();
                renderGoals();
                renderHome();
              }
            }, [
              el('span', { className: 'mini-name' }, [tick, document.createTextNode(s.title)]),
              dots,
              el('b', { className: 'mini-val', textContent: `${filled}/${s.totalSteps}` })
            ])
          ])
        );
      });
      weeklyList.replaceChildren(frag);
    }

    // Today's Tasks chips
    const todayGrid = $('#todayGrid', goalsScreen);
    const todayMeta = $('#todayMeta', goalsScreen);
    const readyCount = g.todayTasks.filter((t) => t.checked).length;
    if (todayMeta) todayMeta.textContent = `${readyCount} of ${g.todayTasks.length} ready`;
    if (todayGrid) {
      const frag = document.createDocumentFragment();
      g.todayTasks.forEach((t) => {
        frag.appendChild(
          el('button', {
            type: 'button',
            className: `task-chip${t.checked ? ' is-checked' : ''}`,
            'aria-pressed': String(t.checked),
            onclick: () => {
              t.checked = !t.checked;
              saveGoalsState();
              resetPushButton();
              renderGoals();
            }
          }, [
            el('i', { className: 'task-check', 'aria-hidden': 'true' }, svgUse('#i-check')),
            el('span', { textContent: t.title })
          ])
        );
      });
      todayGrid.replaceChildren(frag);
    }

    renderGoalsAnalytics(pct);
    renderGoalsAiSuggestions(pct);
  }

  function renderGoalsAnalytics(currentPct) {
    const chartWrap = $('#goalsChartWrap', goalsScreen);
    const strip = $('#goalsContribStrip', goalsScreen);
    if (!chartWrap) return;

    const g = state.goals;
    const now = new Date();
    const curMonth = now.getMonth(); // 0..11
    const targetYear = g.year || now.getFullYear();

    // Aggregate real completed tasks per month in targetYear
    const monthlyDoneTasks = new Array(12).fill(0);
    let totalDoneTasks = 0;
    let totalPlannedTasks = 0;
    for (const [dateKey, day] of Object.entries(state.data.days)) {
      const d = parseISODate(dateKey);
      if (!d) continue;
      day.tasks.forEach((t) => {
        totalPlannedTasks += 1;
        if (t.done) {
          totalDoneTasks += 1;
          if (d.getFullYear() === targetYear) {
            monthlyDoneTasks[d.getMonth()] += 1;
          }
        }
      });
    }

    const readyGoalTasks = g.todayTasks.filter((t) => t.checked).length;
    const effectiveCurMonthTasks = Math.max(monthlyDoneTasks[curMonth], readyGoalTasks);
    const displayBars = monthlyDoneTasks.map((count, idx) => {
      if (idx === curMonth) return Math.max(count, effectiveCurMonthTasks, 2);
      if (idx < curMonth) return Math.max(count, 1);
      return count;
    });
    const maxBar = Math.max(5, ...displayBars);

    // Build actual yearly progress points up to current month + projected dotted trajectory
    const actualPoints = [];
    for (let m = 0; m <= curMonth; m++) {
      const ratio = curMonth === 0 ? 1 : (m + 1) / (curMonth + 1);
      const val = m === curMonth ? currentPct : Math.round(currentPct * ratio * 0.88);
      actualPoints.push({ month: m, pct: Math.max(4, Math.min(100, val)) });
    }

    const NS = 'http://www.w3.org/2000/svg';
    const svgEl = (tag, attrs = {}) => {
      const node = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      return node;
    };

    const W = 360;
    const H = 156;
    const padL = 30;
    const padR = 12;
    const padT = 14;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const stepX = plotW / 12;
    const xFor = (m) => padL + stepX * m + stepX / 2;
    const yFor = (val) => padT + plotH * (1 - Math.max(0, Math.min(100, val)) / 100);

    const svg = svgEl('svg', {
      class: 'goals-chart-svg',
      viewBox: `0 0 ${W} ${H}`,
      'aria-hidden': 'true'
    });

    // Soft area gradient
    const defs = svgEl('defs');
    const grad = svgEl('linearGradient', { id: 'goalsAreaGrad', x1: '0', y1: '0', x2: '0', y2: '1' });
    grad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': 'var(--red)', 'stop-opacity': '0.24' }));
    grad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': 'var(--red)', 'stop-opacity': '0.01' }));
    defs.appendChild(grad);
    svg.appendChild(defs);

    // Horizontal gridlines & Y labels
    [0, 50, 100].forEach((tick) => {
      const y = yFor(tick);
      svg.appendChild(svgEl('line', { class: 'chart-grid-line', x1: padL, y1: y, x2: W - padR, y2: y }));
      const label = svgEl('text', { class: 'chart-axis-text', x: padL - 6, y: y + 3, 'text-anchor': 'end' });
      label.textContent = `${tick}%`;
      svg.appendChild(label);
    });

    // Monthly daily-task contribution bars + X month labels
    displayBars.forEach((count, m) => {
      const cx = xFor(m);
      const barW = 12;
      const barH = count > 0 ? Math.max(8, (count / maxBar) * (plotH * 0.62)) : 4;
      const barY = padT + plotH - barH;
      svg.appendChild(
        svgEl('rect', {
          class: `chart-task-bar${m === curMonth ? ' is-current' : ''}`,
          x: (cx - barW / 2).toFixed(1),
          y: barY.toFixed(1),
          width: barW,
          height: barH.toFixed(1),
          rx: 4
        })
      );

      const mLabel = svgEl('text', {
        class: `chart-axis-text${m === curMonth ? ' is-current' : ''}`,
        x: cx.toFixed(1),
        y: H - 8,
        'text-anchor': 'middle'
      });
      mLabel.textContent = MONTH_SHORT[m];
      svg.appendChild(mLabel);
    });

    // Projected target trajectory from current month to Dec (100%)
    const curPt = actualPoints[actualPoints.length - 1];
    const projPath = `M ${xFor(curPt.month).toFixed(1)} ${yFor(curPt.pct).toFixed(1)} L ${xFor(11).toFixed(1)} ${yFor(100).toFixed(1)}`;
    svg.appendChild(svgEl('path', { class: 'chart-target-line', d: projPath }));

    // Actual progress line & area
    if (actualPoints.length === 1) {
      const x0 = padL;
      const y0 = yFor(Math.max(8, Math.round(currentPct * 0.45)));
      const x1 = xFor(curPt.month);
      const y1 = yFor(curPt.pct);
      const baseY = padT + plotH;
      svg.appendChild(
        svgEl('path', {
          class: 'chart-pace-area',
          d: `M ${x0} ${baseY} L ${x0} ${y0.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x1.toFixed(1)} ${baseY} Z`
        })
      );
      svg.appendChild(
        svgEl('path', {
          class: 'chart-pace-line',
          d: `M ${x0} ${y0.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)}`
        })
      );
    } else {
      const lineD = actualPoints
        .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${xFor(pt.month).toFixed(1)} ${yFor(pt.pct).toFixed(1)}`)
        .join(' ');
      const baseY = padT + plotH;
      const areaD = `${lineD} L ${xFor(curPt.month).toFixed(1)} ${baseY} L ${xFor(actualPoints[0].month).toFixed(1)} ${baseY} Z`;
      svg.appendChild(svgEl('path', { class: 'chart-pace-area', d: areaD }));
      svg.appendChild(svgEl('path', { class: 'chart-pace-line', d: lineD }));
    }

    // Current month highlighted point
    actualPoints.forEach((pt) => {
      const isCur = pt.month === curMonth;
      svg.appendChild(
        svgEl('circle', {
          class: `chart-pace-dot${isCur ? ' is-current' : ''}`,
          cx: xFor(pt.month).toFixed(1),
          cy: yFor(pt.pct).toFixed(1),
          r: isCur ? 4.8 : 3.2
        })
      );
    });

    chartWrap.setAttribute(
      'aria-label',
      `${targetYear} goal progress at ${currentPct}% in ${MONTH_LONG[curMonth]}, with ${totalDoneTasks} daily tasks completed contributing to monthly milestones.`
    );
    chartWrap.replaceChildren(svg);

    if (strip) {
      const doneMilestones = g.milestones.filter((m) => m.done).length;
      const totalSprintSteps = g.sprints.reduce((sum, s) => sum + s.totalSteps, 0);
      const doneSprintSteps = g.sprints.reduce((sum, s) => sum + (s.done ? s.totalSteps : s.doneSteps), 0);

      strip.replaceChildren(
        el('div', { className: 'contrib-pill' }, [
          el('span', { className: 'contrib-k', textContent: 'Daily Tasks' }),
          el('strong', { className: 'contrib-v', textContent: `${totalDoneTasks}/${Math.max(totalPlannedTasks, g.todayTasks.length)}` }),
          el('span', { className: 'contrib-s', textContent: 'Fuel weekly sprints' })
        ]),
        el('div', { className: 'contrib-pill' }, [
          el('span', { className: 'contrib-k', textContent: 'Weekly Sprints' }),
          el('strong', { className: 'contrib-v', textContent: `${doneSprintSteps}/${totalSprintSteps}` }),
          el('span', { className: 'contrib-s', textContent: 'Steps completed' })
        ]),
        el('div', { className: 'contrib-pill' }, [
          el('span', { className: 'contrib-k', textContent: 'Milestones' }),
          el('strong', { className: 'contrib-v', textContent: `${doneMilestones}/${g.milestones.length}` }),
          el('span', { className: 'contrib-s', textContent: `${currentPct}% yearly goal` })
        ])
      );
    }
  }

  function renderGoalsAiSuggestions(currentPct) {
    const listEl = $('#goalsAiSuggestions', goalsScreen);
    if (!listEl) return;

    const g = state.goals;
    const primaryTitle = getPrimaryGoalTitle();
    const yg = Array.isArray(g.yearlyGoals) ? g.yearlyGoals : [];
    const suggestions = [];
    const nextMilestone = g.milestones.find((m) => !m.done);
    const nextSprint = g.sprints.find((s) => !s.done);
    const readyTask = g.todayTasks.find((t) => t.checked);

    if (yg.length === 0) {
      suggestions.push(
        'Tap "Manage Goals" above to add your personal 2027 goals — they will automatically scroll live on your Home dashboard.'
      );
    }
    if (nextMilestone) {
      suggestions.push(
        `Focus on "${nextMilestone.title}" (${nextMilestone.pct}%) — block two 45-min focus sessions this week to keep "${primaryTitle}" ahead of schedule.`
      );
    }
    if (nextSprint) {
      const rem = Math.max(1, nextSprint.totalSteps - nextSprint.doneSteps);
      suggestions.push(
        `Complete the remaining ${rem} step${rem === 1 ? '' : 's'} in "${nextSprint.title}" to push yearly momentum past ${Math.min(100, currentPct + 12)}%.`
      );
    }
    if (readyTask && suggestions.length < 3) {
      suggestions.push(
        `Push "${readyTask.title}" onto today's timeline so daily progress compounds directly into this month's milestone.`
      );
    }
    if (suggestions.length === 0) {
      suggestions.push(
        `All current milestones for "${primaryTitle}" are complete! Open Stratum AI to draft your next sprint and keep momentum high.`
      );
    }

    const frag = document.createDocumentFragment();
    suggestions.slice(0, 3).forEach((tip) => {
      frag.appendChild(
        el('li', { className: 'goals-ai-item' }, [
          el('i', { className: 'goals-ai-dot', 'aria-hidden': 'true' }),
          el('span', { textContent: tip })
        ])
      );
    });
    listEl.replaceChildren(frag);
  }

  function resetPushButton() {
    const pushButton = $('#pushBtn', goalsScreen);
    const pushLabel = $('#pushBtnText', goalsScreen);
    if (!pushButton) return;
    pushButton.classList.remove('is-pushed');
    if (pushLabel) pushLabel.textContent = 'Push to Schedule';
    const icon = $('use', pushButton);
    if (icon) icon.setAttribute('href', '#i-arrow-right');
  }

  function findNextOpenSlot(dayTasks, durationMinutes = 45) {
    const now = new Date();
    const startHour = Math.max(9, Math.min(18, now.getHours() + 1));
    for (let h = startHour; h <= 21; h++) {
      const candidate = `${String(h).padStart(2, '0')}:00`;
      if (!dayTasks.some((t) => tasksOverlap(candidate, durationMinutes, t.startTime, t.durationMinutes))) {
        return candidate;
      }
    }
    for (let h = 8; h < startHour; h++) {
      const candidate = `${String(h).padStart(2, '0')}:00`;
      if (!dayTasks.some((t) => tasksOverlap(candidate, durationMinutes, t.startTime, t.durationMinutes))) {
        return candidate;
      }
    }
    return '15:00';
  }

  function handlePushGoalsToSchedule() {
    const pushButton = $('#pushBtn', goalsScreen);
    const pushLabel = $('#pushBtnText', goalsScreen);
    if (!pushButton || pushButton.classList.contains('is-pushed')) return;

    const selectedTasks = state.goals.todayTasks.filter((t) => t.checked);
    if (selectedTasks.length === 0) {
      showToast(goalsScreen, 'Pick at least one task to push.');
      return;
    }

    const key = state.activeDateKey;
    const day = getDayBucket(key, true);
    let added = 0;
    selectedTasks.forEach((gt) => {
      const exists = day.tasks.some((t) => t.title.toLowerCase() === gt.title.toLowerCase());
      if (exists) return;
      const slot = findNextOpenSlot(day.tasks, gt.durationMinutes || 45);
      day.tasks.push({
        id: makeId('t'),
        startTime: slot,
        title: gt.title,
        category: normalizeCategory(gt.category || 'Work'),
        durationMinutes: gt.durationMinutes || 45,
        done: false
      });
      added += 1;
    });

    sortTasksInPlace(day.tasks);
    saveData();
    renderAll();

    pushButton.classList.add('is-pushed');
    if (pushLabel) pushLabel.textContent = 'Pushed to Schedule';
    const icon = $('use', pushButton);
    if (icon) icon.setAttribute('href', '#i-check');
    showToast(
      goalsScreen,
      added > 0
        ? `${added} task${added === 1 ? '' : 's'} added to ${key}.`
        : 'Selected goal tasks are already on your schedule.'
    );
  }

  /* ==========================================================================
     06 · Profile, Settings, Analytics, Achievements, Backup & Feedback Webhook
     ========================================================================== */

  const profile = $('#view-profile');
  const settingsScreen = $('#view-settings');

  function computeAnalytics() {
    const today = startOfDay(new Date());
    const last7Keys = new Set();
    for (let i = 0; i < 7; i++) {
      last7Keys.add(toLocalDateKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)));
    }

    let weekTotal = 0;
    let weekDone = 0;
    let weekMinutes = 0;
    let totalTasks = 0;
    let totalDoneTasks = 0;
    let totalDonePrios = 0;
    const catCounts = { Work: 0, Learning: 0, Creative: 0, Personal: 0 };
    const activeDays = Object.keys(state.data.days).sort();

    for (const [dateKey, day] of Object.entries(state.data.days)) {
      const inWeek = last7Keys.has(dateKey);
      day.tasks.forEach((t) => {
        totalTasks += 1;
        if (t.done) totalDoneTasks += 1;
        if (catCounts[t.category] !== undefined) catCounts[t.category] += 1;
        if (inWeek) {
          weekTotal += 1;
          if (t.done) weekDone += 1;
          weekMinutes += t.durationMinutes;
        }
      });
      day.priorities.forEach((p) => {
        if (p.done) totalDonePrios += 1;
        if (inWeek) {
          weekTotal += 1;
          if (p.done) weekDone += 1;
        }
      });
    }

    // Streak of consecutive days ending today or yesterday with at least 1 saved item
    let streak = 0;
    for (let offset = 0; offset < 365; offset++) {
      const key = toLocalDateKey(getLocalDateWithOffset(-offset));
      const d = state.data.days[key];
      if (d && (d.tasks.length > 0 || d.priorities.length > 0)) {
        streak += 1;
      } else if (offset === 0) {
        continue;
      } else {
        break;
      }
    }

    const weekPct = weekTotal === 0 ? 0 : Math.round((weekDone / weekTotal) * 100);
    return {
      weekTotal,
      weekDone,
      weekPct,
      weekHours: (weekMinutes / 60).toFixed(1),
      totalTasks,
      totalDoneTasks,
      totalDonePrios,
      catCounts,
      daysPlanned: activeDays.length,
      streak
    };
  }

  function computeAchievements() {
    const stats = computeAnalytics();
    const today = getDayBucket(toLocalDateKey(new Date()), false);
    const allTop3Done = today.priorities.length === 3 && today.priorities.every((p) => p.done);
    const list = [
      { title: 'First Focus Block', desc: 'Schedule at least 1 task on your timeline.', unlocked: stats.totalTasks >= 1, cat: 'work' },
      { title: 'Task Finisher', desc: 'Complete 3 or more scheduled tasks.', unlocked: stats.totalDoneTasks >= 3, cat: 'personal' },
      { title: 'Top 3 Sweeper', desc: 'Check off all 3 Top Priorities in a day.', unlocked: allTop3Done || stats.totalDonePrios >= 3, cat: 'creative' },
      { title: 'Balanced Week', desc: 'Plan across 3 or more categories.', unlocked: Object.values(stats.catCounts).filter((n) => n > 0).length >= 3, cat: 'learning' },
      { title: 'Multi-Day Planner', desc: 'Plan schedules across 3+ different dates.', unlocked: stats.daysPlanned >= 3, cat: 'work' },
      { title: 'Goal Cascade', desc: 'Complete at least one yearly milestone.', unlocked: state.goals.milestones.some((m) => m.done), cat: 'personal' }
    ];
    return list;
  }

  /* ---------- Yearly Goals Manager Modal ---------- */

  const yearlyGoalsModal = $('#yearlyGoalsModal');

  function getPrimaryGoalTitle() {
    const yg = Array.isArray(state.goals.yearlyGoals) ? state.goals.yearlyGoals : [];
    const active = yg.find((item) => !item.done) || yg[0];
    return active ? active.title : state.goals.title;
  }

  function renderYearlyGoalsModalList() {
    if (!yearlyGoalsModal) return;
    const listEl = $('#yearlyGoalsList', yearlyGoalsModal);
    const countLabel = $('#yearlyGoalsCountLabel', yearlyGoalsModal);
    const yg = Array.isArray(state.goals.yearlyGoals) ? state.goals.yearlyGoals : [];
    if (countLabel) countLabel.textContent = `${yg.length} set`;
    if (!listEl) return;

    if (yg.length === 0) {
      listEl.replaceChildren(
        el('div', {
          className: 'yg-empty',
          textContent: 'No yearly goals added yet. Add your first goal above — it will scroll live on your Home tracker.'
        })
      );
      return;
    }

    const frag = document.createDocumentFragment();
    yg.forEach((goal) => {
      const catSlug = normalizeCategory(goal.category).toLowerCase();
      const checkBtn = el('button', {
        type: 'button',
        className: 'yg-item-check',
        'aria-label': goal.done ? `Mark ${goal.title} active` : `Mark ${goal.title} complete`,
        'aria-pressed': String(Boolean(goal.done)),
        onclick: () => {
          goal.done = !goal.done;
          saveGoalsState();
          renderYearlyGoalsModalList();
          renderAll();
        }
      }, svgUse('#i-check'));

      const delBtn = el('button', {
        type: 'button',
        className: 'yg-item-del',
        'aria-label': `Delete yearly goal ${goal.title}`,
        onclick: () => {
          state.goals.yearlyGoals = state.goals.yearlyGoals.filter((item) => item.id !== goal.id);
          saveGoalsState();
          renderYearlyGoalsModalList();
          renderAll();
          showToast('Yearly goal removed.');
        }
      }, svgUse('#i-trash'));

      frag.appendChild(
        el('div', { className: `yg-item ${catSlug}${goal.done ? ' is-done' : ''}` }, [
          checkBtn,
          el('div', { className: 'yg-item-copy' }, [
            el('div', { className: 'yg-item-title', textContent: goal.title }),
            el('div', { className: 'yg-item-meta' }, [
              el('i', { className: 'cat-dot' }),
              el('span', { textContent: goal.category }),
              goal.target ? el('span', { textContent: `· ${goal.target}` }) : null
            ])
          ]),
          delBtn
        ])
      );
    });
    listEl.replaceChildren(frag);
  }

  function openYearlyGoalsModal() {
    if (!yearlyGoalsModal) return;
    const errEl = $('#yearlyGoalFormError', yearlyGoalsModal);
    const titleIn = $('#yearlyGoalTitleInput', yearlyGoalsModal);
    const targetIn = $('#yearlyGoalTargetInput', yearlyGoalsModal);
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = '';
    }
    if (titleIn) titleIn.value = '';
    if (targetIn) targetIn.value = '';
    renderYearlyGoalsModalList();
    openInPhoneModal(yearlyGoalsModal, titleIn);
  }

  function handleAddYearlyGoal(event) {
    event.preventDefault();
    if (!yearlyGoalsModal) return;
    const titleIn = $('#yearlyGoalTitleInput', yearlyGoalsModal);
    const catIn = $('#yearlyGoalCatInput', yearlyGoalsModal);
    const targetIn = $('#yearlyGoalTargetInput', yearlyGoalsModal);
    const errEl = $('#yearlyGoalFormError', yearlyGoalsModal);

    const title = titleIn ? titleIn.value.trim().slice(0, 100) : '';
    const category = normalizeCategory(catIn ? catIn.value : 'Work');
    const target = targetIn ? targetIn.value.trim().slice(0, 32) : '';

    if (!title) {
      if (errEl) {
        errEl.textContent = 'Please enter a yearly goal.';
        errEl.hidden = false;
      }
      if (titleIn) titleIn.focus();
      return;
    }

    if (!Array.isArray(state.goals.yearlyGoals)) state.goals.yearlyGoals = [];
    const exists = state.goals.yearlyGoals.some((g) => g.title.toLowerCase() === title.toLowerCase());
    if (exists) {
      if (errEl) {
        errEl.textContent = 'That yearly goal is already on your list.';
        errEl.hidden = false;
      }
      if (titleIn) titleIn.focus();
      return;
    }

    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = '';
    }

    state.goals.yearlyGoals.push({
      id: makeId('yg'),
      title,
      category,
      target,
      done: false
    });
    saveGoalsState();
    if (titleIn) titleIn.value = '';
    if (targetIn) targetIn.value = '';
    renderYearlyGoalsModalList();
    renderAll();
    showToast('Yearly goal added to live tracker.');
    if (titleIn) titleIn.focus();
  }

  /* ---------- 100% Offline On-Device Alert Engine & Dynamic-Island Top Pill ---------- */

  let activeAlertContext = null;
  let alertAutoHideTimer = null;
  let alertSnoozeTimer = null;
  const firedAlerts = new Set();

  function formatTime12FromHHMM(hhmm) {
    if (!TIME_RE.test(hhmm || '')) return hhmm || '';
    const [h, m] = hhmm.split(':').map(Number);
    return format12Hour(h, m);
  }

  function playSynthesizedTone(kind = 'nudge') {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    try {
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const notes = kind === 'alarm'
        ? [
            { freq: 587.33, start: 0, dur: 0.16 },
            { freq: 880, start: 0.18, dur: 0.2 },
            { freq: 587.33, start: 0.44, dur: 0.16 },
            { freq: 880, start: 0.62, dur: 0.26 }
          ]
        : [
            { freq: 523.25, start: 0, dur: 0.14 },
            { freq: 659.25, start: 0.16, dur: 0.22 }
          ];
      notes.forEach(({ freq, start, dur }) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = kind === 'alarm' ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, now + start);
        gain.gain.setValueAtTime(0.001, now + start);
        gain.gain.exponentialRampToValueAtTime(0.18, now + start + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.001, now + start + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + start);
        osc.stop(now + start + dur + 0.02);
      });
      window.setTimeout(() => {
        ctx.close().catch(() => {});
      }, 1200);
    } catch {
      // Ignore Web Audio errors when autoplay is blocked before interaction.
    }
  }

  function speakOfflineReminder(text) {
    if (!('speechSynthesis' in window) || typeof window.SpeechSynthesisUtterance !== 'function') return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      const voices = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
      const localEn = voices.find((v) => v.localService && /^en/i.test(v.lang));
      const localAny = voices.find((v) => v.localService);
      if (localEn || localAny) utter.voice = localEn || localAny;
      utter.rate = 1.0;
      utter.pitch = 1.0;
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore speech synthesis errors on restricted environments.
    }
  }

  function deliverOfflineAlertMedia({ title, badge, isStart }) {
    const mode = state.settings.reminders.alertMode || 'both';
    if (typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(isStart ? [200, 90, 200, 90, 260] : [140, 80, 140]);
      } catch {
        // Ignore vibrate restrictions.
      }
    }
    const spokenText = isStart
      ? `Time for ${title}.`
      : `${badge}. Up next: ${title}.`;

    if (mode === 'alarm') {
      playSynthesizedTone(isStart ? 'alarm' : 'nudge');
    } else if (mode === 'voice') {
      speakOfflineReminder(spokenText);
    } else if (mode === 'both') {
      playSynthesizedTone(isStart ? 'alarm' : 'nudge');
      window.setTimeout(() => speakOfflineReminder(spokenText), 420);
    }

    if (typeof Notification === 'function' && Notification.permission === 'granted') {
      try {
        new Notification(badge, { body: title, tag: 'stratum-alert' });
      } catch {
        // Ignore Notification errors inside restricted contexts.
      }
    }
  }

  function dismissAlertIsland() {
    const island = $('#alertIsland');
    if (!island) return;
    clearTimeout(alertAutoHideTimer);
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore.
      }
    }
    island.classList.remove('is-visible');
    window.setTimeout(() => {
      if (!island.classList.contains('is-visible')) {
        island.hidden = true;
      }
    }, 260);
    activeAlertContext = null;
  }

  function triggerAlertIsland({ taskId = null, title, badge, timeText, isStart = true }) {
    const island = $('#alertIsland');
    if (!island) return;
    activeAlertContext = { taskId, title, badge, timeText, isStart };

    const badgeEl = $('#alertIslandBadge', island);
    const timeEl = $('#alertIslandTime', island);
    const titleEl = $('#alertIslandTitle', island);
    if (badgeEl) badgeEl.textContent = badge;
    if (timeEl) timeEl.textContent = timeText || '';
    if (titleEl) titleEl.textContent = title;

    clearTimeout(alertAutoHideTimer);
    island.hidden = false;
    requestAnimationFrame(() => island.classList.add('is-visible'));

    deliverOfflineAlertMedia({ title, badge, isStart });

    alertAutoHideTimer = window.setTimeout(() => {
      dismissAlertIsland();
    }, 18000);
  }

  function handleAlertDone() {
    const ctx = activeAlertContext;
    if (ctx && ctx.taskId) {
      const todayKey = toLocalDateKey(new Date());
      const day = getDayBucket(todayKey, false);
      const task = day.tasks.find((t) => t.id === ctx.taskId);
      if (task && !task.done) {
        task.done = true;
        saveData();
        renderAll();
      }
    }
    dismissAlertIsland();
    showToast('Marked done.');
  }

  function handleAlertSnooze() {
    const ctx = activeAlertContext ? { ...activeAlertContext } : null;
    dismissAlertIsland();
    if (!ctx) return;
    clearTimeout(alertSnoozeTimer);
    alertSnoozeTimer = window.setTimeout(() => {
      triggerAlertIsland({
        ...ctx,
        badge: 'Snoozed reminder'
      });
    }, 5 * 60 * 1000);
    showToast('Snoozed for 5 minutes.');
  }

  function checkScheduledAlerts() {
    const now = new Date();
    const todayKey = toLocalDateKey(now);
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const rem = state.settings.reminders;

    // 1. Morning Plan Ready reminder
    if (rem.planReady && TIME_RE.test(rem.planReadyTime || '')) {
      const targetMin = timeToMinutes(rem.planReadyTime);
      const sig = `${todayKey}|planReady|${rem.planReadyTime}`;
      if (nowMinutes === targetMin && !firedAlerts.has(sig)) {
        firedAlerts.add(sig);
        triggerAlertIsland({
          taskId: null,
          title: 'Your daily plan is ready — review your Top 3 Priorities',
          badge: 'Morning plan',
          timeText: formatTime12FromHHMM(rem.planReadyTime),
          isStart: false
        });
        return;
      }
    }

    // 2. Evening Reset reminder
    if (rem.eveningReset && TIME_RE.test(rem.eveningTime || '')) {
      const targetMin = timeToMinutes(rem.eveningTime);
      const sig = `${todayKey}|eveningReset|${rem.eveningTime}`;
      if (nowMinutes === targetMin && !firedAlerts.has(sig)) {
        firedAlerts.add(sig);
        triggerAlertIsland({
          taskId: null,
          title: 'Evening reset — wrap up today & carry over unfinished blocks',
          badge: 'Evening reset',
          timeText: formatTime12FromHHMM(rem.eveningTime),
          isStart: false
        });
        return;
      }
    }

    // 3. Today's scheduled task nudges & start-time alerts
    const day = getDayBucket(todayKey, false);
    if (!day.tasks || day.tasks.length === 0) return;

    const nudgeMins = Number(rem.nudgeMinutes) || 0;
    for (const task of day.tasks) {
      if (task.done) continue;
      const startMin = timeToMinutes(task.startTime);

      if (nudgeMins > 0 && nowMinutes === startMin - nudgeMins) {
        const sig = `${todayKey}|nudge|${task.id}|${nudgeMins}`;
        if (!firedAlerts.has(sig)) {
          firedAlerts.add(sig);
          triggerAlertIsland({
            taskId: task.id,
            title: task.title,
            badge: `In ${nudgeMins} min`,
            timeText: formatTime12FromHHMM(task.startTime),
            isStart: false
          });
          return;
        }
      }

      if (rem.startAlert && nowMinutes === startMin) {
        const sig = `${todayKey}|start|${task.id}`;
        if (!firedAlerts.has(sig)) {
          firedAlerts.add(sig);
          triggerAlertIsland({
            taskId: task.id,
            title: task.title,
            badge: 'Starting now',
            timeText: formatTime12FromHHMM(task.startTime),
            isStart: true
          });
          return;
        }
      }
    }
  }

  function renderProfile() {
    if (!profile) return;
    const acctName = $('#acctName', profile);
    const acctSub = $('#acctSub', profile);
    const goalsCountEl = $('#profileGoalsCount', profile);
    const analyticsVal = $('#profileAnalyticsVal', profile);
    const achieveVal = $('#profileAchieveVal', profile);

    if (acctName) acctName.textContent = state.settings.userName;
    if (acctSub) {
      const email = state.settings.userEmail || DEFAULT_SETTINGS.userEmail;
      acctSub.textContent = `${email} · Personal`;
    }

    const yg = Array.isArray(state.goals.yearlyGoals) ? state.goals.yearlyGoals : [];
    if (goalsCountEl) {
      goalsCountEl.textContent = yg.length > 0
        ? `${yg.length} goal${yg.length === 1 ? '' : 's'}`
        : 'Add goals';
    }

    const stats = computeAnalytics();
    if (analyticsVal) {
      analyticsVal.textContent = stats.weekTotal > 0 ? `${stats.weekPct}% this week` : 'This week';
    }

    const achievements = computeAchievements();
    const unlockedCount = achievements.filter((a) => a.unlocked).length;
    if (achieveVal) {
      achieveVal.textContent = stats.streak > 0
        ? `${stats.streak}d · ${unlockedCount}/${achievements.length}`
        : `${unlockedCount}/${achievements.length}`;
    }
  }

  function formatShortDob(iso) {
    const d = parseISODate(iso);
    if (!d) return '';
    return `${d.getDate()} ${MONTH_SHORT[d.getMonth()]}`;
  }

  function renderSettings() {
    if (!settingsScreen) return;
    const summaryEl = $('#settingsProfileSummary', settingsScreen);
    const syncMeta = $('#syncMeta', settingsScreen);

    if (summaryEl) {
      const parts = [state.settings.userName];
      const shortDob = formatShortDob(state.settings.dob);
      if (shortDob) parts.push(`Born ${shortDob}`);
      if (state.settings.focusWindow) parts.push(`${state.settings.focusWindow} focus`);
      summaryEl.textContent = parts.join(' · ');
    }

    if (syncMeta) {
      syncMeta.textContent = state.settings.lastBackupAt
        ? `Last backed up: ${state.settings.lastBackupAt}`
        : 'Saved locally · Export anytime';
    }

    // Timeline spacing segmented buttons
    $$('.spacing-seg button[data-spacing]', settingsScreen).forEach((btn) => {
      const active = btn.dataset.spacing === state.settings.timelineSpacing;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    // Default planning framework pills
    $$('[data-pref-fw]', settingsScreen).forEach((btn) => {
      const active = btn.dataset.prefFw === state.settings.framework;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    // Pre-task nudge buffer pills (0 / 5 / 10 / 15)
    const nudgeMins = Number(state.settings.reminders.nudgeMinutes) || 0;
    $$('[data-nudge-min]', settingsScreen).forEach((btn) => {
      const active = Number(btn.dataset.nudgeMin) === nudgeMins;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    // Alert delivery mode pills
    const alertMode = state.settings.reminders.alertMode || 'both';
    $$('[data-alert-mode]', settingsScreen).forEach((btn) => {
      const active = btn.dataset.alertMode === alertMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    const alertModeGroup = $('#alertModeGroup', settingsScreen);
    if (alertModeGroup) {
      alertModeGroup.classList.toggle('is-dimmed', nudgeMins === 0 && !state.settings.reminders.startAlert);
    }

    // Reminder switches & editable time pickers
    const syncSwitch = (id, on) => {
      const btn = $(id, settingsScreen);
      if (!btn) return;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-checked', String(on));
    };
    syncSwitch('#remStartAlert', state.settings.reminders.startAlert);
    syncSwitch('#remPlanReady', state.settings.reminders.planReady);
    syncSwitch('#remEvening', state.settings.reminders.eveningReset);

    const planReadyTimeIn = $('#remPlanReadyTime', settingsScreen);
    if (planReadyTimeIn) {
      planReadyTimeIn.value = state.settings.reminders.planReadyTime || '07:30';
      planReadyTimeIn.disabled = !state.settings.reminders.planReady;
    }
    const eveningTimeIn = $('#remEveningTime', settingsScreen);
    if (eveningTimeIn) {
      eveningTimeIn.value = state.settings.reminders.eveningTime || '21:30';
      eveningTimeIn.disabled = !state.settings.reminders.eveningReset;
    }
  }

  function openAnalyticsModal() {
    const modal = $('#analyticsModal');
    const container = $('#analyticsContent');
    if (!modal || !container) return;
    const stats = computeAnalytics();
    const maxCat = Math.max(1, ...Object.values(stats.catCounts));

    const grid = el('div', { className: 'analytics-grid' }, [
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', textContent: '7-Day Completion' }),
        el('div', { className: 'stat-val', textContent: `${stats.weekPct}%` }),
        el('div', { className: 'stat-sub', textContent: `${stats.weekDone} of ${stats.weekTotal} items` })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', textContent: 'Planned Hours' }),
        el('div', { className: 'stat-val', textContent: `${stats.weekHours}h` }),
        el('div', { className: 'stat-sub', textContent: 'Last 7 days' })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', textContent: 'Active Streak' }),
        el('div', { className: 'stat-val', textContent: `${stats.streak}d` }),
        el('div', { className: 'stat-sub', textContent: `${stats.daysPlanned} total day${stats.daysPlanned === 1 ? '' : 's'}` })
      ]),
      el('div', { className: 'stat-card' }, [
        el('div', { className: 'stat-label', textContent: 'Tasks Finished' }),
        el('div', { className: 'stat-val', textContent: String(stats.totalDoneTasks) }),
        el('div', { className: 'stat-sub', textContent: `of ${stats.totalTasks} all-time` })
      ])
    ]);

    const bars = el('div', { className: 'cat-bars' });
    CATEGORIES.forEach((cat) => {
      const count = stats.catCounts[cat] || 0;
      const pct = Math.round((count / maxCat) * 100);
      bars.appendChild(
        el('div', { className: `cat-bar-row ${cat.toLowerCase()}` }, [
          el('div', { className: 'cat-bar-top' }, [
            el('span', { textContent: cat }),
            el('span', { textContent: `${count} task${count === 1 ? '' : 's'}` })
          ]),
          el('div', { className: 'cat-bar-track' }, [
            el('div', { className: 'cat-bar-fill', style: { width: `${count === 0 ? 0 : Math.max(8, pct)}%` } })
          ])
        ])
      );
    });

    container.replaceChildren(grid, bars);
    openInPhoneModal(modal);
  }

  function openAchievementsModal() {
    const modal = $('#achievementsModal');
    const container = $('#achievementsContent');
    if (!modal || !container) return;
    const stats = computeAnalytics();
    const list = computeAchievements();
    const unlockedCount = list.filter((a) => a.unlocked).length;

    const streakBanner = el('div', { className: 'streak-banner' }, [
      el('div', { className: 'streak-icon', 'aria-hidden': 'true' }, svgUse('#i-flame')),
      el('div', { className: 'streak-copy' }, [
        el('div', { className: 'streak-title', textContent: `${stats.streak}-Day Planning Streak` }),
        el('div', {
          className: 'streak-sub',
          textContent: `${unlockedCount} of ${list.length} badges unlocked · ${stats.totalDoneTasks} tasks completed`
        })
      ])
    ]);

    const wrap = el('div', { className: 'achieve-list' });
    list.forEach((item) => {
      wrap.appendChild(
        el('div', { className: `achieve-item ${item.cat}${item.unlocked ? '' : ' is-locked'}` }, [
          el('div', { className: 'achieve-badge' }, svgUse(item.unlocked ? '#i-check' : '#i-award', 'ic ic-sm')),
          el('div', { className: 'achieve-copy' }, [
            el('div', { className: 'achieve-title', textContent: item.title }),
            el('div', { className: 'achieve-desc', textContent: item.desc })
          ]),
          el('span', { className: 'achieve-state', textContent: item.unlocked ? 'Unlocked' : 'Locked' })
        ])
      );
    });
    container.replaceChildren(streakBanner, wrap);
    openInPhoneModal(modal);
  }

  /* ---------- JSON Backup Export & Import (v1 compatible) ---------- */

  function handleExportJson() {
    const now = new Date();
    const backup = {
      app: 'ai-daily-planner',
      version: 1,
      exportedAt: now.toISOString(),
      theme: document.documentElement.dataset.theme || 'light',
      model: state.model,
      days: state.data.days,
      settings: state.settings,
      goals: state.goals
    };
    const json = JSON.stringify(backup, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = el('a', {
      href: url,
      download: `ai-daily-planner-backup-${toLocalDateKey(now)}.json`
    });
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    state.settings.lastBackupAt = `Today, ${format12Hour(now.getHours(), now.getMinutes())}`;
    saveSettings();
    renderProfile();
    renderSettings();
    showToast('Backup JSON file downloaded.');
  }

  function handleImportFile(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || ''));
        if (!parsed || typeof parsed !== 'object' || !parsed.days || typeof parsed.days !== 'object') {
          throw new Error('File does not contain valid Daily Planner data.');
        }
        const normalized = normalizePlannerData(parsed);
        const dayCount = Object.keys(normalized.days).length;
        const ok = window.confirm(
          `Import backup with ${dayCount} day${dayCount === 1 ? '' : 's'} of data? This will replace your current schedule data.`
        );
        if (!ok) {
          showToast('Import cancelled.');
          return;
        }
        state.data = normalized;
        saveData();

        if (parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'auto') {
          setTheme(parsed.theme);
        }
        if (typeof parsed.model === 'string' && /^[a-zA-Z0-9._-]+$/.test(parsed.model.trim())) {
          state.model = parsed.model.trim();
          safeSetStorage(STORAGE_KEYS.model, state.model);
        }
        if (parsed.settings && typeof parsed.settings === 'object') {
          const impRem = parsed.settings.reminders && typeof parsed.settings.reminders === 'object' ? parsed.settings.reminders : {};
          const impNudge = [0, 5, 10, 15].includes(Number(impRem.nudgeMinutes))
            ? Number(impRem.nudgeMinutes)
            : (impRem.nudges === false ? 0 : state.settings.reminders.nudgeMinutes);
          state.settings = {
            ...state.settings,
            ...parsed.settings,
            userEmail: typeof parsed.settings.userEmail === 'string' && parsed.settings.userEmail.trim()
              ? parsed.settings.userEmail.trim().slice(0, 80)
              : state.settings.userEmail,
            dob: typeof parsed.settings.dob === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.settings.dob)
              ? parsed.settings.dob
              : state.settings.dob,
            focusWindow: FOCUS_WINDOWS.includes(parsed.settings.focusWindow)
              ? parsed.settings.focusWindow
              : state.settings.focusWindow,
            reminders: {
              planReady: impRem.planReady !== undefined ? Boolean(impRem.planReady) : state.settings.reminders.planReady,
              planReadyTime: TIME_RE.test(impRem.planReadyTime || '') ? impRem.planReadyTime : state.settings.reminders.planReadyTime,
              nudgeMinutes: impNudge,
              startAlert: impRem.startAlert !== undefined ? Boolean(impRem.startAlert) : state.settings.reminders.startAlert,
              alertMode: ALERT_MODE_LABELS[impRem.alertMode] ? impRem.alertMode : state.settings.reminders.alertMode,
              eveningReset: impRem.eveningReset !== undefined ? Boolean(impRem.eveningReset) : state.settings.reminders.eveningReset,
              eveningTime: TIME_RE.test(impRem.eveningTime || '') ? impRem.eveningTime : state.settings.reminders.eveningTime
            }
          };
          saveSettings();
        }
        if (parsed.goals && typeof parsed.goals === 'object' && Array.isArray(parsed.goals.milestones)) {
          const migrateBrand = (str) => typeof str === 'string' ? str.replace(/\bLive AI\b/g, 'Stratum AI') : str;
          state.goals = {
            ...state.goals,
            ...parsed.goals,
            yearlyGoals: Array.isArray(parsed.goals.yearlyGoals)
              ? parsed.goals.yearlyGoals.map(normalizeYearlyGoal).filter(Boolean)
              : state.goals.yearlyGoals,
            milestones: parsed.goals.milestones.map((m) => ({ ...m, title: migrateBrand(m.title) })),
            sprints: Array.isArray(parsed.goals.sprints)
              ? parsed.goals.sprints.map((s) => ({ ...s, title: migrateBrand(s.title) }))
              : state.goals.sprints,
            todayTasks: Array.isArray(parsed.goals.todayTasks)
              ? parsed.goals.todayTasks.map((t) => ({ ...t, title: migrateBrand(t.title) }))
              : state.goals.todayTasks
          };
          saveGoalsState();
        }

        state.proposal = null;
        state.chatMessages = [];
        renderAll();
        showToast(`Imported ${dayCount} day${dayCount === 1 ? '' : 's'} successfully.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid JSON backup file.';
        showToast(msg);
      }
    };
    reader.onerror = () => {
      showToast('Could not read the selected file.');
    };
    reader.readAsText(file);
  }

  /* ---------- Reviews & Feedback (Google Apps Script /exec Webhook) ---------- */

  function getSelectedFeedbackRating() {
    const form = $('#feedbackForm');
    if (!form) return '';
    const checked = form.querySelector('input[name="rating"]:checked');
    return checked ? checked.value : '';
  }

  function updateFeedbackStarsUI(ratingValue) {
    const starBox = $('#feedbackStarRating');
    const ratingText = $('#feedbackRatingText');
    if (!starBox || !ratingText) return;
    const num = Number(ratingValue);
    const valid = Number.isInteger(num) && num >= 1 && num <= 5;
    $$('.star-option', starBox).forEach((opt) => {
      const starNum = Number(opt.getAttribute('data-star'));
      opt.classList.toggle('is-filled', valid && starNum <= num);
    });
    if (valid) {
      ratingText.textContent = `${num} out of 5 star${num === 1 ? '' : 's'}`;
      ratingText.classList.add('has-value');
    } else {
      ratingText.textContent = 'Select a rating';
      ratingText.classList.remove('has-value');
    }
  }

  function updateFeedbackCharCount() {
    const reviewEl = $('#feedbackReview');
    const countEl = $('#feedbackReviewCount');
    if (!reviewEl || !countEl) return;
    const len = reviewEl.value.length;
    countEl.textContent = `${len} / ${FEEDBACK_REVIEW_MAX}`;
    countEl.classList.toggle('is-near-limit', len >= Math.floor(FEEDBACK_REVIEW_MAX * 0.9));
  }

  function setFeedbackRatingError(message) {
    const errEl = $('#feedbackRatingError');
    const fieldset = $('#feedbackRatingFieldset');
    const rating1 = $('#feedbackRating1');
    if (!errEl || !fieldset || !rating1) return;
    if (message) {
      errEl.textContent = message;
      errEl.hidden = false;
      fieldset.setAttribute('aria-invalid', 'true');
      rating1.setAttribute('aria-invalid', 'true');
      rating1.setAttribute('aria-describedby', 'feedbackRatingError');
    } else {
      errEl.textContent = '';
      errEl.hidden = true;
      fieldset.removeAttribute('aria-invalid');
      rating1.removeAttribute('aria-invalid');
      rating1.removeAttribute('aria-describedby');
    }
  }

  function clearFeedbackStatus() {
    const okEl = $('#feedbackSuccess');
    const errEl = $('#feedbackError');
    if (okEl) {
      okEl.textContent = '';
      okEl.hidden = true;
    }
    if (errEl) {
      errEl.textContent = '';
      errEl.hidden = true;
    }
  }

  function showFeedbackSuccess(message) {
    clearFeedbackStatus();
    const okEl = $('#feedbackSuccess');
    if (okEl) {
      okEl.textContent = message;
      okEl.hidden = false;
    }
  }

  function showFeedbackError(message) {
    clearFeedbackStatus();
    const errEl = $('#feedbackError');
    if (errEl) {
      errEl.textContent = message;
      errEl.hidden = false;
    }
  }

  function setFeedbackSubmitting(isSubmitting) {
    const btn = $('#btnSubmitFeedback');
    if (!btn) return;
    btn.disabled = isSubmitting;
    btn.setAttribute('aria-busy', isSubmitting ? 'true' : 'false');
    btn.textContent = isSubmitting ? 'Sending…' : 'Submit feedback';
  }

  async function handleFeedbackSubmit(event) {
    event.preventDefault();
    const form = $('#feedbackForm');
    if (state.isSubmittingFeedback || !form) return;

    clearFeedbackStatus();
    const rating = getSelectedFeedbackRating();
    if (!/^[1-5]$/.test(rating)) {
      setFeedbackRatingError('Please select a rating from 1 to 5 stars.');
      const r1 = $('#feedbackRating1');
      if (r1) r1.focus();
      return;
    }
    setFeedbackRatingError('');

    const nameEl = $('#feedbackName');
    const reviewEl = $('#feedbackReview');
    const websiteEl = $('#feedbackWebsite');

    const name = nameEl ? nameEl.value.trim() : '';
    const review = reviewEl ? reviewEl.value.trim() : '';
    const website = websiteEl ? websiteEl.value : '';

    if (name.length > FEEDBACK_NAME_MAX) {
      showFeedbackError(`Name must be ${FEEDBACK_NAME_MAX} characters or fewer.`);
      if (nameEl) nameEl.focus();
      return;
    }
    if (review.length > FEEDBACK_REVIEW_MAX) {
      showFeedbackError(`Review or suggestion must be ${FEEDBACK_REVIEW_MAX} characters or fewer.`);
      if (reviewEl) reviewEl.focus();
      return;
    }

    if (!navigator.onLine) {
      showFeedbackError("You're offline right now. Your feedback wasn't sent — reconnect and try again.");
      return;
    }

    const params = new URLSearchParams();
    params.set('rating', rating);
    params.set('name', name);
    params.set('review', review);
    params.set('website', website);

    state.isSubmittingFeedback = true;
    setFeedbackSubmitting(true);

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), FEEDBACK_TIMEOUT_MS);

    try {
      const response = await fetch(FEEDBACK_ENDPOINT, {
        method: 'POST',
        body: params,
        signal: controller.signal
      });

      if (!response.ok) {
        showFeedbackError("We couldn't submit your feedback right now. Please try again in a moment.");
        return;
      }

      let data;
      try {
        data = await response.json();
      } catch {
        showFeedbackError('Received an unexpected response while sending your feedback. Please try again.');
        return;
      }

      if (data && data.ok === true) {
        const unchanged =
          getSelectedFeedbackRating() === rating &&
          (nameEl ? nameEl.value.trim() : '') === name &&
          (reviewEl ? reviewEl.value.trim() : '') === review;
        if (unchanged) {
          form.reset();
          updateFeedbackStarsUI('');
          updateFeedbackCharCount();
        }
        setFeedbackRatingError('');
        showFeedbackSuccess('Thank you! Your feedback has been submitted.');
        showToast('Thank you for your feedback!');
      } else {
        showFeedbackError("We couldn't submit your feedback right now. Please try again in a moment.");
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        showFeedbackError('Submitting your feedback took too long. Please try again.');
      } else if (!navigator.onLine) {
        showFeedbackError("You're offline right now. Your feedback wasn't sent — reconnect and try again.");
      } else {
        showFeedbackError("Couldn't reach the feedback service. Please check your connection and try again.");
      }
    } finally {
      window.clearTimeout(timer);
      state.isSubmittingFeedback = false;
      setFeedbackSubmitting(false);
    }
  }

  /* ==========================================================================
     Theme (synced between adp-theme and v1 ai_planner_theme)
     ========================================================================== */

  const root = document.documentElement;
  const sidebarThemeToggle = $('#sidebarThemeToggle');
  const sidebarThemeLabel = $('#sidebarThemeLabel');
  const themeMeta = $('meta[name="theme-color"]');
  const themeSegButtons = $$('.theme-seg button');
  const systemDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const THEME_PREFS = ['light', 'dark', 'auto'];

  let themePref = THEME_PREFS.includes(root.dataset.themePref) ? root.dataset.themePref : 'auto';

  function resolveTheme(pref) {
    if (pref === 'auto') return systemDark && systemDark.matches ? 'dark' : 'light';
    return pref;
  }

  function paintTheme(pref) {
    themePref = pref;
    const resolved = resolveTheme(pref);
    const dark = resolved === 'dark';
    root.dataset.theme = resolved;
    root.dataset.themePref = pref;
    if (sidebarThemeToggle) sidebarThemeToggle.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    if (sidebarThemeLabel) sidebarThemeLabel.textContent = dark ? 'Light theme' : 'Dark theme';
    if (themeMeta) themeMeta.setAttribute('content', dark ? '#101015' : '#F8F8FB');
    themeSegButtons.forEach((button) => {
      const active = (button.dataset.theme || '').toLowerCase() === pref;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  function setTheme(pref) {
    if (!THEME_PREFS.includes(pref)) return;
    if (!reduceMotion) {
      root.classList.add('theme-anim');
      window.setTimeout(() => root.classList.remove('theme-anim'), 420);
    }
    paintTheme(pref);
    const resolved = resolveTheme(pref);
    safeSetStorage(STORAGE_KEYS.adpTheme, pref);
    safeSetStorage(STORAGE_KEYS.theme, resolved);
  }

  /* ==========================================================================
     PWA & Service Worker (relative ./ paths for GitHub Pages)
     ========================================================================== */

  function setPwaSyncText(text) {
    const line = $('#pwaSyncLine', settingsScreen || document);
    if (!line) return;
    const span = $('span:not(.sync-dot)', line);
    if (span) span.textContent = text;
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      setPwaSyncText('Saved on this device · Local only');
      return;
    }
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then((reg) => {
        if (reg.active) {
          setPwaSyncText('Saved on this device · Offline ready');
        } else {
          setPwaSyncText('Preparing offline cache…');
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'activated') {
                setPwaSyncText('Saved on this device · Offline ready');
              }
            });
          });
        }
      })
      .catch(() => {
        setPwaSyncText('Saved on this device');
      });
  }

  function setupInstallPrompt() {
    const installRow = $('#installPwaRow', settingsScreen || document);
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      state.deferredInstallPrompt = event;
      if (installRow) installRow.hidden = false;
    });

    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      if (installRow) installRow.hidden = true;
      showToast('Daily Planner installed!');
    });

    if (installRow) {
      installRow.addEventListener('click', async () => {
        if (!state.deferredInstallPrompt) return;
        state.deferredInstallPrompt.prompt();
        await state.deferredInstallPrompt.userChoice;
        state.deferredInstallPrompt = null;
        installRow.hidden = true;
      });
    }
  }

  /* ==========================================================================
     Master Render & Event Wiring
     ========================================================================== */

  function renderAll() {
    renderHome();
    renderSchedule();
    renderLiveAI();
    renderGoals();
    renderProfile();
    renderSettings();
  }

  function bindEvents() {
    // SPA view navigation, back action & toast triggers
    document.addEventListener('click', (event) => {
      const backOrigin = event.target.closest('[data-action="back"]');
      if (backOrigin) {
        const backTarget = state.previousViewId && state.previousViewId !== state.activeViewId
          ? state.previousViewId
          : 'view-home';
        switchView(backTarget);
        return;
      }
      const origin = event.target.closest('[data-view]');
      if (!origin) return;
      switchView(origin.dataset.view);
    });

    document.addEventListener('click', (event) => {
      const origin = event.target.closest('[data-toast]');
      if (!origin) return;
      showToast(origin.dataset.toast);
    });

    // Generic switches
    $$('.switch').forEach((control) => {
      control.addEventListener('click', () => {
        const next = control.getAttribute('aria-checked') !== 'true';
        control.setAttribute('aria-checked', String(next));
        control.classList.toggle('is-on', next);
        const handler = switchHandlers.get(control);
        if (handler) handler(next);
      });
    });

    bindInPhoneModals();

    // 01 · Home events
    if (home) {
      const carryBtn = $('#carryBtn', home);
      if (carryBtn) carryBtn.addEventListener('click', carryOverUnfinished);

      const prioAddBtn = $('#prioAddBtn', home);
      if (prioAddBtn) prioAddBtn.addEventListener('click', () => openPriorityModal(null));

      const homeAddGoalsBtn = $('#homeAddGoalsBtn', home);
      if (homeAddGoalsBtn) {
        homeAddGoalsBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openYearlyGoalsModal();
        });
      }

      const homeGoalsTicker = $('#homeGoalsTicker', home);
      if (homeGoalsTicker) {
        homeGoalsTicker.addEventListener('click', (e) => {
          if (e.target.closest('button')) return;
          if (Array.isArray(state.goals.yearlyGoals) && state.goals.yearlyGoals.length > 0) {
            switchView('view-goals');
          } else {
            openYearlyGoalsModal();
          }
        });
      }

      const searchBtn = $('#homeSearchBtn', home);
      const searchInput = $('#homeSearchInput');
      if (searchBtn) {
        searchBtn.addEventListener('click', () => {
          if (searchInput) searchInput.value = '';
          renderSearchResults('');
          openInPhoneModal(homeSearchModal, searchInput);
        });
      }

      $$('[data-cat-jump]', home).forEach((tile) => {
        tile.addEventListener('click', () => {
          state.activeFilter = tile.dataset.catJump || 'all';
          renderSchedule();
          switchView('view-schedule');
        });
      });
    }

    // Shared Home & Goals modals (mounted on #appShell)
    const priorityForm = $('#priorityForm');
    if (priorityForm) priorityForm.addEventListener('submit', handleSavePriority);

    const priorityDeleteBtn = $('#priorityDeleteBtn');
    if (priorityDeleteBtn) {
      priorityDeleteBtn.addEventListener('click', () => {
        if (state.editingPriorityId) {
          const id = state.editingPriorityId;
          state.editingPriorityId = null;
          closeInPhoneModal(priorityModal);
          deletePriority(id);
        }
      });
    }

    const yearlyGoalForm = $('#yearlyGoalForm');
    if (yearlyGoalForm) yearlyGoalForm.addEventListener('submit', handleAddYearlyGoal);

    const searchInput = $('#homeSearchInput');
    const searchForm = $('#homeSearchForm');
    if (searchInput) {
      searchInput.addEventListener('input', () => renderSearchResults(searchInput.value));
    }
    if (searchForm) {
      searchForm.addEventListener('submit', (e) => {
        e.preventDefault();
        renderSearchResults(searchInput ? searchInput.value : '');
      });
    }

    // 02 · Schedule events
    if (schedule) {
      const jumpNow = $('#jumpNow', schedule);
      if (jumpNow) jumpNow.addEventListener('click', () => alignNow(true));

      $$('.filter-row .chip', schedule).forEach((button) => {
        button.addEventListener('click', () => {
          state.activeFilter = button.dataset.filter || 'all';
          renderSchedule();
        });
      });
    }

    // Shared Task modal (mounted on #appShell)
    const taskForm = $('#taskForm');
    if (taskForm) taskForm.addEventListener('submit', handleSaveTask);

    const taskDeleteBtn = $('#taskDeleteBtn');
    if (taskDeleteBtn) {
      taskDeleteBtn.addEventListener('click', () => {
        if (state.editingTaskId) {
          const id = state.editingTaskId;
          state.editingTaskId = null;
          closeInPhoneModal(taskModal);
          deleteTask(id);
        }
      });
    }

    // 03 · Stratum AI events
    if (live) {
      $$('.fw-pill', live).forEach((button) => {
        button.addEventListener('click', () => {
          state.settings.framework = button.dataset.fw || 'freeform';
          saveSettings();
          renderLiveAI();
          renderSettings();
        });
      });

      const saveGoalsBtn = $('#saveGoals', live);
      if (saveGoalsBtn) {
        saveGoalsBtn.addEventListener('click', () => {
          const nextSaved = !state.goals.savedFromLive;
          state.goals.savedFromLive = nextSaved;
          if (nextSaved && state.proposal && state.proposal.top3Priorities.length > 0) {
            state.proposal.top3Priorities.forEach((p) => {
              const exists = state.goals.todayTasks.some((t) => t.title.toLowerCase() === p.text.toLowerCase());
              if (!exists) {
                state.goals.todayTasks.push({
                  id: makeId('gt'),
                  title: p.text,
                  category: 'Work',
                  durationMinutes: 45,
                  checked: true
                });
              }
            });
          }
          saveGoalsState();
          renderLiveAI();
          renderGoals();
          renderHome();
          showToast(
            nextSaved
              ? `Goals saved to ${state.goals.title}.`
              : 'Removed from Evaluation goals.'
          );
        });
      }

      // Toggle starter sample draft cards before first AI generation
      const draftList = $('#draftList', live);
      if (draftList) {
        draftList.addEventListener('click', (event) => {
          if (state.proposal) return;
          const card = event.target.closest('.draft-card');
          if (!card) return;
          const included = !card.classList.contains('is-on');
          card.classList.toggle('is-on', included);
          card.setAttribute('aria-pressed', String(included));
          resetApplyButton();
        });
      }

      // Quick refinement chips
      $$('.refine-chip', live).forEach((chip) => {
        chip.addEventListener('click', () => {
          const prompt = chip.dataset.refine || chip.textContent.trim();
          const aiInputEl = $('#aiInput', live);
          if (aiInputEl) {
            aiInputEl.value = prompt;
            aiInputEl.focus();
          }
          handleGeneratePlan(prompt);
        });
      });

      const applyButton = $('#applyDrafts', live);
      if (applyButton) applyButton.addEventListener('click', approveProposal);

      const aiComposerForm = $('#aiComposerForm', live);
      const aiInput = $('#aiInput', live);
      const aiMic = $('#aiMic', live);
      const aiPlus = $('#aiPlus', live);

      if (aiComposerForm) {
        aiComposerForm.addEventListener('submit', (event) => {
          event.preventDefault();
          handleGeneratePlan();
        });
      }
      if (aiInput) {
        aiInput.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            if (event.isComposing || event.keyCode === 229) return;
            if (aiComposerForm && typeof aiComposerForm.requestSubmit === 'function') {
              aiComposerForm.requestSubmit();
            } else {
              handleGeneratePlan();
            }
          }
        });
      }
      if (aiPlus && aiInput) {
        aiPlus.addEventListener('click', () => {
          if (state.chatMessages.length > 0 || state.proposal) {
            state.chatMessages = [];
            state.proposal = null;
            setAiError('');
            renderLiveAI();
            showToast('Started a fresh Stratum AI session.');
          }
          aiInput.focus();
        });
      }
      if (aiMic) aiMic.addEventListener('click', toggleVoiceInput);
    }

    // 04 · Future booking bottom sheet overlay
    initFutureBooking();

    // 05 · Evaluation (Yearly Goals Cascade) events
    if (goalsScreen) {
      $$('[data-acc]', goalsScreen).forEach((accordion) => {
        const head = $('.acc-head', accordion);
        const body = $('.acc-body', accordion);
        if (!head || !body) return;
        head.addEventListener('click', () => {
          const next = head.getAttribute('aria-expanded') !== 'true';
          head.setAttribute('aria-expanded', String(next));
          accordion.classList.toggle('is-open', next);
          body.hidden = !next;
        });
      });

      const evalManageBtn = $('#evalManageGoalsBtn', goalsScreen);
      if (evalManageBtn) evalManageBtn.addEventListener('click', openYearlyGoalsModal);

      const pushBtn = $('#pushBtn', goalsScreen);
      if (pushBtn) pushBtn.addEventListener('click', handlePushGoalsToSchedule);

      const goalsAiPlanBtn = $('#goalsAiPlanBtn', goalsScreen);
      if (goalsAiPlanBtn) {
        goalsAiPlanBtn.addEventListener('click', () => {
          const nextM = state.goals.milestones.find((m) => !m.done);
          const activeGoalTitle = getPrimaryGoalTitle();
          const seed = nextM
            ? `Help me make real progress on "${nextM.title}" for my yearly goal "${activeGoalTitle}" today.`
            : `Help me plan focused blocks today to advance "${activeGoalTitle}".`;
          switchView('view-live-ai');
          const aiInputEl = $('#aiInput');
          if (aiInputEl) {
            aiInputEl.value = seed;
            requestAnimationFrame(() => aiInputEl.focus({ preventScroll: true }));
          }
        });
      }
    }

    // Shared Profile Edit opener (used by both Profile & Settings pages)
    const profileEditModal = $('#profileEditModal');
    const openProfileEdit = () => {
      const nameIn = $('#profileNameInput');
      const emailIn = $('#profileEmailInput');
      const dobIn = $('#profileDobInput');
      const focusIn = $('#profileFocusInput');
      if (nameIn) nameIn.value = state.settings.userName;
      if (emailIn) emailIn.value = state.settings.userEmail || DEFAULT_SETTINGS.userEmail;
      if (dobIn) dobIn.value = state.settings.dob || '';
      if (focusIn) focusIn.value = state.settings.focusWindow || 'Morning';
      openInPhoneModal(profileEditModal, nameIn);
    };

    // 06 · Profile events
    if (profile) {
      const editBtn = $('#editProfileBtn', profile);
      if (editBtn) editBtn.addEventListener('click', openProfileEdit);

      const openGoalsManagerBtn = $('#openGoalsManagerBtn', profile);
      if (openGoalsManagerBtn) openGoalsManagerBtn.addEventListener('click', openYearlyGoalsModal);

      const openAnalyticsBtn = $('#openAnalyticsBtn', profile);
      if (openAnalyticsBtn) openAnalyticsBtn.addEventListener('click', openAnalyticsModal);

      const planModal = $('#planModal');
      const openUpgradeBtn = $('#openUpgradeBtn', profile);
      const openPlanBtn = $('#openPlanBtn', profile);
      if (openUpgradeBtn && planModal) openUpgradeBtn.addEventListener('click', () => openInPhoneModal(planModal));
      if (openPlanBtn && planModal) openPlanBtn.addEventListener('click', () => openInPhoneModal(planModal));

      const openAchievementsBtn = $('#openAchievementsBtn', profile);
      if (openAchievementsBtn) openAchievementsBtn.addEventListener('click', openAchievementsModal);

      const helpModal = $('#helpModal');
      const openHelpBtn = $('#openHelpBtn', profile);
      if (openHelpBtn && helpModal) openHelpBtn.addEventListener('click', () => openInPhoneModal(helpModal));

      const privacyModal = $('#privacyModal');
      const openPrivacyBtn = $('#openPrivacyBtn', profile);
      if (openPrivacyBtn && privacyModal) openPrivacyBtn.addEventListener('click', () => openInPhoneModal(privacyModal));

      const feedbackModal = $('#feedbackModal');
      const openFeedbackBtn = $('#openFeedbackBtn', profile);
      if (openFeedbackBtn && feedbackModal) {
        openFeedbackBtn.addEventListener('click', () => {
          clearFeedbackStatus();
          setFeedbackRatingError('');
          updateFeedbackStarsUI(getSelectedFeedbackRating());
          updateFeedbackCharCount();
          openInPhoneModal(feedbackModal, $('#feedbackRating1'));
        });
      }
    }

    // 07 · Dedicated Settings page events (real selectable controls)
    if (settingsScreen) {
      const settingsEditBtn = $('#settingsEditProfileBtn', settingsScreen);
      if (settingsEditBtn) settingsEditBtn.addEventListener('click', openProfileEdit);

      // Timeline spacing segmented buttons (Airy / Compact)
      $$('.spacing-seg button[data-spacing]', settingsScreen).forEach((btn) => {
        btn.addEventListener('click', () => {
          const nextSpacing = btn.dataset.spacing === 'Compact' ? 'Compact' : 'Airy';
          state.settings.timelineSpacing = nextSpacing;
          saveSettings();
          renderSettings();
          renderSchedule();
          showToast(`Timeline spacing set to ${nextSpacing}.`);
        });
      });

      // Default planning style pills
      $$('[data-pref-fw]', settingsScreen).forEach((btn) => {
        btn.addEventListener('click', () => {
          const fw = btn.dataset.prefFw;
          if (!FRAMEWORK_HINTS[fw]) return;
          state.settings.framework = fw;
          saveSettings();
          renderSettings();
          renderLiveAI();
          showToast(`Planning style set to ${FRAMEWORK_LABELS[fw]}.`);
        });
      });

      // Pre-task nudge buffer pills (Off, 5m, 10m, 15m)
      $$('[data-nudge-min]', settingsScreen).forEach((btn) => {
        btn.addEventListener('click', () => {
          const mins = Number(btn.dataset.nudgeMin);
          if (![0, 5, 10, 15].includes(mins)) return;
          state.settings.reminders.nudgeMinutes = mins;
          saveSettings();
          renderSettings();
          showToast(mins === 0 ? 'Pre-task nudge turned off.' : `Pre-task nudge set to ${mins} min before.`);
        });
      });

      // Alert delivery mode pills (On-Device Voice, Alarm Tone, Voice + Alarm, Vibrate Only)
      $$('[data-alert-mode]', settingsScreen).forEach((btn) => {
        btn.addEventListener('click', () => {
          const mode = btn.dataset.alertMode;
          if (!ALERT_MODE_LABELS[mode]) return;
          state.settings.reminders.alertMode = mode;
          saveSettings();
          renderSettings();
          showToast(`Offline alerts set to ${ALERT_MODE_LABELS[mode]}.`);
        });
      });

      // Reminder switches
      const bindReminder = (id, key, label) => {
        const sw = $(id, settingsScreen);
        if (!sw) return;
        switchHandlers.set(sw, (on) => {
          state.settings.reminders[key] = on;
          saveSettings();
          renderSettings();
          showToast(`${label} ${on ? 'enabled' : 'paused'}.`);
        });
      };
      bindReminder('#remStartAlert', 'startAlert', 'Start-time alert');
      bindReminder('#remPlanReady', 'planReady', 'Morning plan alert');
      bindReminder('#remEvening', 'eveningReset', 'Evening reset');

      // Editable morning & evening reminder time pickers
      const planReadyTimeIn = $('#remPlanReadyTime', settingsScreen);
      if (planReadyTimeIn) {
        planReadyTimeIn.addEventListener('change', () => {
          if (TIME_RE.test(planReadyTimeIn.value)) {
            state.settings.reminders.planReadyTime = planReadyTimeIn.value;
            saveSettings();
            showToast(`Morning reminder updated to ${formatTime12FromHHMM(planReadyTimeIn.value)}.`);
          }
        });
      }

      const eveningTimeIn = $('#remEveningTime', settingsScreen);
      if (eveningTimeIn) {
        eveningTimeIn.addEventListener('change', () => {
          if (TIME_RE.test(eveningTimeIn.value)) {
            state.settings.reminders.eveningTime = eveningTimeIn.value;
            saveSettings();
            showToast(`Evening reset updated to ${formatTime12FromHHMM(eveningTimeIn.value)}.`);
          }
        });
      }

      // Test offline alert button
      const testAlertBtn = $('#testAlertBtn', settingsScreen);
      if (testAlertBtn) {
        testAlertBtn.addEventListener('click', () => {
          const today = getDayBucket(toLocalDateKey(new Date()), false);
          const nextTask = today.tasks.find((t) => !t.done);
          const mins = state.settings.reminders.nudgeMinutes;
          const badge = mins > 0 ? `Nudge · In ${mins} min` : 'Starting now';
          triggerAlertIsland({
            taskId: nextTask ? nextTask.id : null,
            title: nextTask ? nextTask.title : 'Deep work focus block',
            badge,
            timeText: nextTask ? formatTime12FromHHMM(nextTask.startTime) : format12Hour(new Date().getHours(), new Date().getMinutes()),
            isStart: mins === 0
          });
        });
      }

      const saveBackup = $('#saveBackup', settingsScreen);
      if (saveBackup) saveBackup.addEventListener('click', () => handleExportJson());

      const restoreBackup = $('#restoreBackup', settingsScreen);
      const importInput = $('#importFileInput', settingsScreen);
      if (restoreBackup && importInput) {
        restoreBackup.addEventListener('click', () => importInput.click());
        importInput.addEventListener('change', handleImportFile);
      }

      const clearModal = $('#clearModal');
      const clearBtn = $('#clearData', settingsScreen);
      const clearCancel = $('#clearCancel');
      if (clearBtn && clearModal) {
        clearBtn.addEventListener('click', () => openInPhoneModal(clearModal, clearCancel));
      }
    }

    // Dynamic-Island Alert Pill buttons
    const alertDoneBtn = $('#alertDoneBtn');
    const alertSnoozeBtn = $('#alertSnoozeBtn');
    const alertDismissBtn = $('#alertDismissBtn');
    if (alertDoneBtn) alertDoneBtn.addEventListener('click', handleAlertDone);
    if (alertSnoozeBtn) alertSnoozeBtn.addEventListener('click', handleAlertSnooze);
    if (alertDismissBtn) alertDismissBtn.addEventListener('click', dismissAlertIsland);

    const planNotifyBtn = $('#planNotifyBtn');
    const planModal = $('#planModal');
    if (planNotifyBtn) {
      planNotifyBtn.addEventListener('click', () => {
        closeInPhoneModal(planModal);
        showToast("You're on the Stratum Pro early access list!");
      });
    }

    // Shared Profile / Feedback / Clear modals (mounted on #appShell)
    const profileEditForm = $('#profileEditForm');
    if (profileEditForm) {
      profileEditForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const nameIn = $('#profileNameInput');
        const emailIn = $('#profileEmailInput');
        const dobIn = $('#profileDobInput');
        const focusIn = $('#profileFocusInput');
        const nextName = nameIn ? nameIn.value.trim().slice(0, 40) : '';
        const nextEmail = emailIn ? emailIn.value.trim().slice(0, 80) : '';
        const nextDob = dobIn && /^\d{4}-\d{2}-\d{2}$/.test(dobIn.value) ? dobIn.value : '';
        const nextFocus = focusIn && FOCUS_WINDOWS.includes(focusIn.value) ? focusIn.value : state.settings.focusWindow;
        if (nextName) state.settings.userName = nextName;
        if (nextEmail) state.settings.userEmail = nextEmail;
        state.settings.dob = nextDob;
        state.settings.focusWindow = nextFocus;
        saveSettings();
        closeInPhoneModal(profileEditModal);
        renderAll();
        showToast('Profile updated.');
      });
    }

    const feedbackForm = $('#feedbackForm');
    if (feedbackForm) {
      feedbackForm.addEventListener('submit', handleFeedbackSubmit);
      $$('input[name="rating"]', feedbackForm).forEach((radio) => {
        radio.addEventListener('change', () => {
          updateFeedbackStarsUI(radio.value);
          setFeedbackRatingError('');
          clearFeedbackStatus();
        });
      });
    }
    const feedbackName = $('#feedbackName');
    if (feedbackName) {
      feedbackName.addEventListener('input', () => {
        const errEl = $('#feedbackError');
        if (errEl && !errEl.hidden) clearFeedbackStatus();
      });
    }
    const feedbackReview = $('#feedbackReview');
    if (feedbackReview) {
      feedbackReview.addEventListener('input', () => {
        updateFeedbackCharCount();
        const errEl = $('#feedbackError');
        if (errEl && !errEl.hidden) clearFeedbackStatus();
      });
    }

    const clearModal = $('#clearModal');
    const clearConfirm = $('#clearConfirm');
    if (clearConfirm && clearModal) {
      clearConfirm.addEventListener('click', () => {
        state.data = { version: 1, days: {} };
        state.proposal = null;
        try {
          window.localStorage.removeItem(STORAGE_KEYS.data);
        } catch {
          // Ignore storage removal error.
        }
        closeInPhoneModal(clearModal);
        renderAll();
        showToast('Device schedule data cleared.');
      });
    }

    // Theme controls
    const toggleLightDark = () => {
      setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark');
    };
    if (sidebarThemeToggle) sidebarThemeToggle.addEventListener('click', toggleLightDark);
    themeSegButtons.forEach((button) => {
      button.addEventListener('click', () => setTheme((button.dataset.theme || '').toLowerCase()));
    });
    if (systemDark) {
      const handleSystemChange = () => {
        if (themePref === 'auto') paintTheme('auto');
      };
      if (typeof systemDark.addEventListener === 'function') systemDark.addEventListener('change', handleSystemChange);
      else if (typeof systemDark.addListener === 'function') systemDark.addListener(handleSystemChange);
    }

    // Online / Offline listeners
    window.addEventListener('online', () => renderLiveAI());
    window.addEventListener('offline', () => renderLiveAI());
  }

  /* ==========================================================================
     Bootstrap
     ========================================================================== */

  function init() {
    loadState();
    paintTheme(themePref);
    bindEvents();
    renderAll();
    switchView('view-home');

    window.setInterval(() => {
      renderSchedule();
    }, 60000);

    // Offline local alert watcher (checks every 15s for pre-task nudges & start-time alerts)
    window.setInterval(() => {
      checkScheduledAlerts();
    }, 15000);

    setupInstallPrompt();
    registerServiceWorker();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
