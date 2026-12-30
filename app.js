(() => {
  'use strict';

  const STORAGE_KEYS = {
    data: 'ai_planner_data_v1',
    theme: 'ai_planner_theme',
    model: 'ai_planner_model'
  };

  const DEFAULT_MODEL = 'gemini-helium';
  const AI_PROXY_ENDPOINT = 'https://daily-planner-proxy.gidzystar57.workers.dev';
  const FEEDBACK_ENDPOINT = 'https://script.google.com/macros/s/AKfycbyRzhzvq-BMoakJfN7fMCkaO3oRbB-9MDiiXr5-cUH5gUMKSCceMt_Tjoobg50on2pdsg/exec';
  const FEEDBACK_TIMEOUT_MS = 25000;
  const FEEDBACK_NAME_MAX = 60;
  const FEEDBACK_REVIEW_MAX = 1000;
  const CATEGORIES = ['Work', 'Learning', 'Creative', 'Personal'];
  const REQUEST_TIMEOUT_MS = 90000;
  const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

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

  const state = {
    dayOffset: 0, // -1 Yesterday, 0 Today, +1 Tomorrow
    data: { version: 1, days: {} },
    theme: 'dark',
    model: DEFAULT_MODEL,
    editingTaskId: null,
    editingPriorityId: null,
    proposal: null, // In-memory only until Approve & Schedule
    isGenerating: false,
    recognition: null,
    isRecording: false,
    userStoppedVoice: true,
    voiceRestartTimer: null,
    voiceRestartCount: 0,
    deferredInstallPrompt: null,
    isSubmittingFeedback: false
  };

  const dom = {};

  /* ---------------------------------- */
  /* Safe DOM helpers (no innerHTML)    */
  /* ---------------------------------- */
  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'className') {
        node.className = value;
      } else if (key === 'textContent') {
        node.textContent = value;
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

  function clear(node) {
    node.replaceChildren();
  }

  function svgIcon(paths, size = 14) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.3');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const shape = document.createElementNS(NS, def.tag || 'path');
      for (const [k, v] of Object.entries(def)) {
        if (k !== 'tag') shape.setAttribute(k, String(v));
      }
      svg.appendChild(shape);
    }
    return svg;
  }

  const ICONS = {
    check: () => svgIcon([{ d: 'M20 6L9 17l-5-5' }], 14),
    edit: () => svgIcon([{ d: 'M12 20h9' }, { d: 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z' }], 14),
    trash: () => svgIcon([
      { tag: 'polyline', points: '3 6 5 6 21 6' },
      { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' },
      { d: 'M10 11v6' },
      { d: 'M14 11v6' },
      { d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' }
    ], 14),
    plus: () => svgIcon([{ d: 'M12 5v14' }, { d: 'M5 12h14' }], 13),
    close: () => svgIcon([{ d: 'M18 6L6 18' }, { d: 'M6 6l12 12' }], 14)
  };

  /* ---------------------------------- */
  /* Local Date & Time Helpers          */
  /* ---------------------------------- */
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

  function formatReadableDate(date) {
    return date.toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  }

  function formatLocalTimeHHMM(date) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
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

  function formatRange(startTime, durationMinutes) {
    const startMin = timeToMinutes(startTime);
    const rawEnd = startMin + durationMinutes;
    const endLabel = rawEnd >= 1440 ? '23:59+' : minutesToHHMM(rawEnd);
    return `${startTime}–${endLabel}`;
  }

  function formatDuration(minutes) {
    if (minutes < 60) return `${minutes}m`;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m === 0 ? `${h}h` : `${h}h ${m}m`;
  }

  function getActiveDate() {
    return getLocalDateWithOffset(state.dayOffset);
  }

  function getActiveDateKey() {
    return toLocalDateKey(getActiveDate());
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

  /* ---------------------------------- */
  /* Storage & Validation               */
  /* ---------------------------------- */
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
      showToast('Could not save to browser storage.', 'error');
      return false;
    }
  }

  function normalizeCategory(value) {
    return CATEGORIES.includes(value) ? value : 'Work';
  }

  function normalizePriority(item) {
    if (!item || typeof item !== 'object') return null;
    const text = typeof item.text === 'string' ? item.text.trim().slice(0, 120) : '';
    if (!text) return null;
    return {
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : makeId('p'),
      text,
      done: Boolean(item.done)
    };
  }

  function normalizeTask(item) {
    if (!item || typeof item !== 'object') return null;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 140) : '';
    const startTime = typeof item.startTime === 'string' ? item.startTime.trim() : '';
    const duration = Number(item.durationMinutes);
    if (!title || !TIME_RE.test(startTime) || !Number.isFinite(duration)) return null;
    const clampedDur = Math.max(15, Math.min(720, Math.round(duration)));
    return {
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : makeId('t'),
      startTime,
      title,
      category: normalizeCategory(item.category),
      durationMinutes: clampedDur,
      done: Boolean(item.done)
    };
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

  function sortTasksInPlace(tasks) {
    tasks.sort((a, b) => {
      const diff = timeToMinutes(a.startTime) - timeToMinutes(b.startTime);
      if (diff !== 0) return diff;
      return a.title.localeCompare(b.title);
    });
  }

  function loadState() {
    const savedTheme = safeGetStorage(STORAGE_KEYS.theme);
    state.theme = savedTheme === 'light' ? 'light' : 'dark';
    applyTheme(state.theme, false);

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
  }

  function saveData() {
    safeSetStorage(STORAGE_KEYS.data, JSON.stringify(state.data));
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

  /* ---------------------------------- */
  /* Theme & Toast                      */
  /* ---------------------------------- */
  function applyTheme(theme, persist = true) {
    const next = theme === 'light' ? 'light' : 'dark';
    state.theme = next;
    document.documentElement.setAttribute('data-theme', next);
    const metaTheme = document.getElementById('meta-theme-color');
    if (metaTheme) {
      metaTheme.setAttribute('content', next === 'light' ? '#F1F5F9' : '#0B132B');
    }
    if (dom.btnThemeToggle) {
      dom.btnThemeToggle.setAttribute(
        'aria-label',
        next === 'light' ? 'Switch to dark mode' : 'Switch to light mode'
      );
    }
    if (dom.btnThemeDark && dom.btnThemeLight) {
      dom.btnThemeDark.classList.toggle('is-active', next === 'dark');
      dom.btnThemeLight.classList.toggle('is-active', next === 'light');
    }
    if (persist) {
      safeSetStorage(STORAGE_KEYS.theme, next);
    }
  }

  function showToast(message, type = 'info') {
    while (dom.toastRegion.children.length >= 2) {
      dom.toastRegion.firstElementChild.remove();
    }
    const toast = el('div', {
      className: `toast toast--${type}`,
      textContent: message
    });
    dom.toastRegion.appendChild(toast);
    window.setTimeout(() => {
      toast.remove();
    }, 3000);
  }

  /* ---------------------------------- */
  /* Rendering                          */
  /* ---------------------------------- */
  function renderAll() {
    renderHeaderAndMode();
    renderDateBar();
    renderProgress();
    renderPriorities();
    renderProposal();
    renderSchedule();
  }

  function renderHeaderAndMode() {
    dom.aiModeBadge.textContent = 'LIVE AI';
    dom.aiModeBadge.className = 'mode-badge mode-badge--live';
    dom.aiModeHint.textContent = `Powered by ${DEFAULT_MODEL} via secure proxy.`;
    dom.headerModeSubtitle.textContent = 'Live AI · Offline-ready';
  }

  function renderDateBar() {
    const date = getActiveDate();
    const key = toLocalDateKey(date);
    dom.activeDateLabel.textContent = formatReadableDate(date);
    dom.activeDateKey.textContent = `Local date: ${key}`;

    document.querySelectorAll('[data-day-offset]').forEach((btn) => {
      const active = Number(btn.getAttribute('data-day-offset')) === state.dayOffset;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  function renderProgress() {
    const day = getDayBucket(getActiveDateKey(), false);
    const total = day.priorities.length + day.tasks.length;
    const completed =
      day.priorities.filter((p) => p.done).length +
      day.tasks.filter((t) => t.done).length;
    const pct = total === 0 ? 0 : Math.round((completed / total) * 100);

    dom.progressStats.textContent = `${completed} / ${total} · ${pct}%`;
    dom.progressFill.style.width = `${pct}%`;
    dom.progressBarWrap.setAttribute('aria-valuenow', String(pct));
  }

  function renderPriorities() {
    const key = getActiveDateKey();
    const day = getDayBucket(key, false);
    clear(dom.prioritiesList);

    dom.prioritiesCount.textContent = `${day.priorities.length} / 3`;
    dom.priorityAddForm.hidden = day.priorities.length >= 3;

    if (day.priorities.length === 0) {
      dom.prioritiesList.appendChild(
        el('li', {
          className: 'priority-empty',
          textContent: 'No priorities yet. Pick up to 3 outcomes that matter most.'
        })
      );
      return;
    }

    day.priorities.forEach((prio, index) => {
      if (state.editingPriorityId === prio.id) {
        const input = el('input', {
          type: 'text',
          className: 'text-input',
          value: prio.text,
          maxlength: '120',
          'aria-label': 'Edit priority'
        });
        const saveEdit = () => {
          const updated = input.value.trim();
          if (!updated) {
            state.editingPriorityId = null;
            renderPriorities();
            return;
          }
          const bucket = getDayBucket(key, true);
          const target = bucket.priorities.find((p) => p.id === prio.id);
          if (target) {
            target.text = updated.slice(0, 120);
            saveData();
          }
          state.editingPriorityId = null;
          renderPriorities();
        };
        const form = el('form', {
          className: 'priority-item',
          onsubmit: (e) => {
            e.preventDefault();
            saveEdit();
          }
        }, [
          input,
          el('button', { type: 'submit', className: 'btn btn-primary btn-sm', textContent: 'Save' }),
          el('button', {
            type: 'button',
            className: 'priority-del',
            'aria-label': 'Cancel editing priority',
            onclick: () => {
              state.editingPriorityId = null;
              renderPriorities();
            }
          }, ICONS.close())
        ]);
        const li = el('li', {}, form);
        dom.prioritiesList.appendChild(li);
        window.requestAnimationFrame(() => input.focus());
        return;
      }

      const checkBtn = el('button', {
        type: 'button',
        className: `check-btn${prio.done ? ' is-checked' : ''}`,
        'aria-label': prio.done ? `Mark "${prio.text}" incomplete` : `Mark "${prio.text}" complete`,
        'aria-pressed': String(prio.done),
        onclick: () => togglePriority(prio.id)
      }, prio.done ? ICONS.check() : null);

      const editBtn = el('button', {
        type: 'button',
        className: 'task-icon-btn',
        'aria-label': `Edit priority "${prio.text}"`,
        title: 'Edit priority',
        onclick: () => {
          state.editingPriorityId = prio.id;
          renderPriorities();
        }
      }, ICONS.edit());

      const delBtn = el('button', {
        type: 'button',
        className: 'priority-del',
        'aria-label': `Delete priority "${prio.text}"`,
        title: 'Delete priority',
        onclick: () => deletePriority(prio.id)
      }, ICONS.close());

      dom.prioritiesList.appendChild(
        el('li', { className: `priority-item${prio.done ? ' is-done' : ''}` }, [
          checkBtn,
          el('span', { className: 'priority-num', textContent: `${index + 1}.` }),
          el('span', { className: 'priority-text', textContent: prio.text }),
          editBtn,
          delBtn
        ])
      );
    });
  }

  function renderSchedule() {
    const key = getActiveDateKey();
    const day = getDayBucket(key, false);
    const currentHour = state.dayOffset === 0 ? new Date().getHours() : -1;

    clear(dom.hoursList);

    for (let hour = 0; hour < 24; hour++) {
      const hourStartMin = hour * 60;
      const hourEndMin = hourStartMin + 60;

      const startingTasks = day.tasks.filter((t) => {
        const s = timeToMinutes(t.startTime);
        return s >= hourStartMin && s < hourEndMin;
      });

      const continuingTasks = day.tasks.filter((t) => {
        const s = timeToMinutes(t.startTime);
        const e = s + t.durationMinutes;
        return s < hourStartMin && e > hourStartMin;
      });

      const bodyChildren = [];

      for (const span of continuingTasks) {
        bodyChildren.push(
          el('div', {
            className: 'span-hint',
            textContent: `↳ Continues: ${span.title} (${formatRange(span.startTime, span.durationMinutes)})`
          })
        );
      }

      for (const task of startingTasks) {
        bodyChildren.push(buildTaskCard(task));
      }

      const paddedHour = `${String(hour).padStart(2, '0')}:00`;
      const addBtn = el('button', {
        type: 'button',
        className: 'hour-add-btn',
        'aria-label': `Add task at ${formatHourLabel(hour)}`,
        onclick: () => openTaskDialog(null, paddedHour)
      }, [
        ICONS.plus(),
        el('span', { textContent: startingTasks.length > 0 ? 'Add another' : 'Add task' })
      ]);

      bodyChildren.push(addBtn);

      const classes = ['hour-row'];
      if (hour < 6) classes.push('is-overnight');
      if (hour === currentHour) classes.push('is-current');

      dom.hoursList.appendChild(
        el('div', {
          className: classes.join(' '),
          id: `hour-row-${hour}`,
          'data-hour': String(hour)
        }, [
          el('div', { className: 'hour-label', textContent: formatHourLabel(hour) }),
          el('div', { className: 'hour-body' }, bodyChildren)
        ])
      );
    }
  }

  function buildTaskCard(task) {
    const checkBtn = el('button', {
      type: 'button',
      className: `check-btn${task.done ? ' is-checked' : ''}`,
      'aria-label': task.done ? `Mark "${task.title}" incomplete` : `Mark "${task.title}" complete`,
      'aria-pressed': String(task.done),
      onclick: () => toggleTask(task.id)
    }, task.done ? ICONS.check() : null);

    const catClass = `cat-chip cat-${task.category.toLowerCase()}`;

    const editBtn = el('button', {
      type: 'button',
      className: 'task-icon-btn',
      'aria-label': `Edit "${task.title}"`,
      title: 'Edit task',
      onclick: () => openTaskDialog(task.id)
    }, ICONS.edit());

    const delBtn = el('button', {
      type: 'button',
      className: 'task-icon-btn task-icon-btn--del',
      'aria-label': `Delete "${task.title}"`,
      title: 'Delete task',
      onclick: () => deleteTask(task.id)
    }, ICONS.trash());

    return el('article', {
      className: `task-card cat-border-${task.category}${task.done ? ' is-done' : ''}`
    }, [
      checkBtn,
      el('div', { className: 'task-main' }, [
        el('p', { className: 'task-title', textContent: task.title }),
        el('div', { className: 'task-meta' }, [
          el('span', { textContent: `${formatRange(task.startTime, task.durationMinutes)} · ${formatDuration(task.durationMinutes)}` }),
          el('span', { className: catClass, textContent: task.category })
        ])
      ]),
      el('div', { className: 'task-actions' }, [editBtn, delBtn])
    ]);
  }

  /* ---------------------------------- */
  /* CRUD: Priorities & Tasks           */
  /* ---------------------------------- */
  function addPriority(text) {
    const clean = text.trim().slice(0, 120);
    if (!clean) return;
    const key = getActiveDateKey();
    const day = getDayBucket(key, true);
    if (day.priorities.length >= 3) {
      showToast('Maximum of 3 priorities per day.', 'warning');
      return;
    }
    const exists = day.priorities.some((p) => p.text.trim().toLowerCase() === clean.toLowerCase());
    if (exists) {
      showToast('That priority is already on your list.', 'warning');
      return;
    }
    day.priorities.push({ id: makeId('p'), text: clean, done: false });
    saveData();
    renderPriorities();
    renderProgress();
  }

  function togglePriority(id) {
    const day = getDayBucket(getActiveDateKey(), false);
    const item = day.priorities.find((p) => p.id === id);
    if (!item) return;
    item.done = !item.done;
    saveData();
    renderPriorities();
    renderProgress();
  }

  function deletePriority(id) {
    const key = getActiveDateKey();
    const day = getDayBucket(key, false);
    day.priorities = day.priorities.filter((p) => p.id !== id);
    cleanupDayIfEmpty(key);
    saveData();
    renderPriorities();
    renderProgress();
  }

  function toggleTask(id) {
    const day = getDayBucket(getActiveDateKey(), false);
    const task = day.tasks.find((t) => t.id === id);
    if (!task) return;
    task.done = !task.done;
    saveData();
    renderSchedule();
    renderProgress();
  }

  function deleteTask(id) {
    const key = getActiveDateKey();
    const day = getDayBucket(key, false);
    day.tasks = day.tasks.filter((t) => t.id !== id);
    cleanupDayIfEmpty(key);
    saveData();
    renderSchedule();
    renderProgress();
    if (state.proposal && state.proposal.dateKey === key) {
      recomputeProposalConflicts();
      renderProposal();
    }
    showToast('Task deleted.', 'info');
  }

  function openTaskDialog(taskId = null, defaultStart = '09:00') {
    state.editingTaskId = taskId;
    dom.taskFormError.hidden = true;
    dom.taskFormError.textContent = '';

    if (taskId) {
      const day = getDayBucket(getActiveDateKey(), false);
      const task = day.tasks.find((t) => t.id === taskId);
      if (!task) return;
      dom.taskDialogTitle.textContent = 'Edit Task';
      dom.taskTitleInput.value = task.title;
      dom.taskStartInput.value = task.startTime;
      dom.taskDurationInput.value = String(task.durationMinutes);
      dom.taskCategoryInput.value = task.category;
      dom.taskDoneInput.checked = task.done;
      dom.taskDoneRow.hidden = false;
      dom.btnDeleteTask.hidden = false;
    } else {
      dom.taskDialogTitle.textContent = 'Add Task';
      dom.taskTitleInput.value = '';
      dom.taskStartInput.value = TIME_RE.test(defaultStart) ? defaultStart : '09:00';
      dom.taskDurationInput.value = '60';
      dom.taskCategoryInput.value = 'Work';
      dom.taskDoneInput.checked = false;
      dom.taskDoneRow.hidden = true;
      dom.btnDeleteTask.hidden = true;
    }

    if (typeof dom.taskDialog.showModal === 'function') {
      dom.taskDialog.showModal();
    } else {
      dom.taskDialog.setAttribute('open', '');
    }
    dom.taskTitleInput.focus();
  }

  function closeTaskDialog() {
    state.editingTaskId = null;
    if (typeof dom.taskDialog.close === 'function' && dom.taskDialog.open) {
      dom.taskDialog.close();
    } else {
      dom.taskDialog.removeAttribute('open');
    }
  }

  function handleSaveTask(event) {
    event.preventDefault();
    const title = dom.taskTitleInput.value.trim().slice(0, 140);
    const startTime = dom.taskStartInput.value.trim();
    const duration = Number(dom.taskDurationInput.value);
    const category = normalizeCategory(dom.taskCategoryInput.value);
    const done = dom.taskDoneInput.checked;

    if (!title) {
      dom.taskFormError.textContent = 'Please enter a task title.';
      dom.taskFormError.hidden = false;
      dom.taskTitleInput.focus();
      return;
    }
    if (!TIME_RE.test(startTime)) {
      dom.taskFormError.textContent = 'Please enter a valid start time (00:00–23:59).';
      dom.taskFormError.hidden = false;
      dom.taskStartInput.focus();
      return;
    }
    if (!Number.isInteger(duration) || duration < 15 || duration > 720) {
      dom.taskFormError.textContent = 'Duration must be a whole number between 15 and 720 minutes.';
      dom.taskFormError.hidden = false;
      dom.taskDurationInput.focus();
      return;
    }

    const key = getActiveDateKey();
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
      showToast('Task updated.', 'success');
    } else {
      day.tasks.push({
        id: makeId('t'),
        title,
        startTime,
        durationMinutes: duration,
        category,
        done: false
      });
      showToast('Task added.', 'success');
    }

    sortTasksInPlace(day.tasks);
    saveData();
    closeTaskDialog();
    renderSchedule();
    renderProgress();
    if (state.proposal && state.proposal.dateKey === key) {
      recomputeProposalConflicts();
      renderProposal();
    }
  }

  /* ---------------------------------- */
  /* Carry Over Unfinished              */
  /* ---------------------------------- */
  function carryOverUnfinished() {
    const yesterdayKey = toLocalDateKey(getLocalDateWithOffset(-1));
    const todayKey = toLocalDateKey(getLocalDateWithOffset(0));

    const yesterday = state.data.days[yesterdayKey];
    if (!yesterday) {
      showToast('No unfinished items found on yesterday.', 'info');
      return;
    }

    const unfinishedTasks = yesterday.tasks.filter((t) => !t.done);
    const unfinishedPrios = yesterday.priorities.filter((p) => !p.done);

    if (unfinishedTasks.length === 0 && unfinishedPrios.length === 0) {
      showToast('Yesterday is all caught up — nothing to carry over.', 'success');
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

    state.dayOffset = 0;
    renderAll();

    const movedTotal = movedTasks + movedPrios;
    const parts = [];
    if (movedTotal > 0) parts.push(`Moved ${movedTotal} item${movedTotal === 1 ? '' : 's'} to Today`);
    if (skippedDupes > 0) parts.push(`${skippedDupes} duplicate${skippedDupes === 1 ? '' : 's'} skipped`);
    if (cappedPrios > 0) parts.push(`${cappedPrios} priorit${cappedPrios === 1 ? 'y' : 'ies'} kept on Yesterday (3-item cap)`);

    showToast(parts.join(' · ') || 'No new items moved.', movedTotal > 0 ? 'success' : 'warning');
  }

  /* ---------------------------------- */
  /* Voice Input (Web Speech API)       */
  /* ---------------------------------- */
  function setVoiceStatus(text, isError = false) {
    if (!text) {
      dom.voiceStatus.hidden = true;
      dom.voiceStatus.textContent = '';
      dom.voiceStatus.classList.remove('status-line--error');
      return;
    }
    dom.voiceStatus.hidden = false;
    dom.voiceStatus.textContent = text;
    dom.voiceStatus.classList.toggle('status-line--error', isError);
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
        // Ignore stop errors if already stopped.
      }
    }
    state.isRecording = false;
    state.voiceRestartCount = 0;
    dom.btnMic.classList.remove('btn-recording');
    dom.btnMic.setAttribute('aria-pressed', 'false');
    dom.btnMicLabel.textContent = 'Speak';
    if (dom.voiceStatus && /^(Listening|Still listening)/i.test(dom.voiceStatus.textContent.trim())) {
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

    // Exact duplicate (e.g. "goal" followed by "goal" or repeated final phrase).
    if (aStr === bStr) {
      return b.length >= a.length ? b : a;
    }

    // Incoming is a fuller prefix-extension of existing (e.g. "goal" -> "goal by 5:00 p.m.").
    if (bStr.startsWith(`${aStr} `)) {
      return b;
    }

    // Existing already ends with incoming (stale re-emitted tail).
    if (aStr.endsWith(` ${bStr}`)) {
      return a;
    }

    // Within a single recognition session, skip if incoming already appears in the recent tail.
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

    // Merge suffix-prefix overlap (e.g. "let's goal" + "goal by" -> "let's goal by").
    // Allow 1-word overlap within one session; require 2+ words across restarts.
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
    if (state.isRecording) {
      stopVoiceRecognition();
      setVoiceStatus('Voice stopped. You can edit the transcript above before generating.');
      return;
    }

    const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      setVoiceStatus('Voice input is not supported in this browser — type your plan in the box above.', true);
      dom.aiPromptInput.focus();
      return;
    }

    if (!navigator.onLine) {
      setVoiceStatus('You are offline — voice recognition requires internet. Please type your plan above.', true);
      dom.aiPromptInput.focus();
      return;
    }

    // Android Chrome has a known continuous=true bug that emits cumulative duplicate isFinal results.
    // On Android, use continuous=false paired with seamless auto-restart until the user taps Stop.
    const isAndroid = /Android/i.test(navigator.userAgent || '');

    state.userStoppedVoice = false;
    state.isRecording = true;
    state.voiceRestartCount = 0;

    const baseText = dom.aiPromptInput.value.trim();
    let committedText = '';
    let sessionFinal = '';
    let sessionInterim = '';
    let sessionHadResult = false;

    const setListeningUi = (active) => {
      dom.btnMic.classList.toggle('btn-recording', active);
      dom.btnMic.setAttribute('aria-pressed', String(active));
      dom.btnMicLabel.textContent = active ? 'Stop' : 'Speak';
    };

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
        setListeningUi(true);
        setVoiceStatus("Listening... tap Stop when you're done speaking.");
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

        // Merge interim onto final inside the current session to avoid repeating active words.
        const currentSession = mergeSpeechSegments(sessionFinal, sessionInterim, true);
        const fullSpoken = mergeSpeechSegments(committedText, currentSession, false);
        dom.aiPromptInput.value = joinSpeechParts(baseText, fullSpoken);
      };

      recognition.onerror = (event) => {
        const code = event.error || 'unknown';
        // Ignore transient silence/abort timeouts when user hasn't clicked Stop.
        if (code === 'no-speech') {
          if (!state.userStoppedVoice) {
            setVoiceStatus("Still listening... keep speaking or tap Stop when you're done.");
          }
          return;
        }
        if (code === 'aborted' && state.userStoppedVoice) {
          return;
        }

        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setVoiceStatus('Microphone permission denied. Type your plan in the box above instead.', true);
        } else if (code === 'audio-capture') {
          setVoiceStatus('No microphone found. Type your plan in the box above instead.', true);
        } else if (code === 'network') {
          setVoiceStatus('Voice recognition failed due to a network error. Please type your plan above.', true);
        } else {
          setVoiceStatus('Voice input unavailable right now. Please type your plan above.', true);
        }
        dom.aiPromptInput.focus();
        stopVoiceRecognition();
      };

      recognition.onend = () => {
        if (state.userStoppedVoice || !state.isRecording) {
          return;
        }
        // Preserve finalized text, or unfinalized interim speech if browser ended before finalizing.
        const toCommit = sessionFinal || sessionInterim;
        if (toCommit) {
          committedText = mergeSpeechSegments(committedText, toCommit, false);
          sessionFinal = '';
          sessionInterim = '';
        }
        if (!navigator.onLine) {
          stopVoiceRecognition();
          setVoiceStatus('Connection lost — voice stopped. You can edit the transcript above.', true);
          return;
        }
        if (sessionHadResult) {
          state.voiceRestartCount = 0;
        } else {
          state.voiceRestartCount += 1;
        }
        // Guard against endless restart loops on browsers that end immediately.
        if (state.voiceRestartCount > 12) {
          stopVoiceRecognition();
          setVoiceStatus('Voice session paused after extended silence. Tap Speak to continue or edit above.');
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
        setVoiceStatus('Could not start microphone. Please type your plan above.', true);
        dom.aiPromptInput.focus();
      }
    };

    startSession();
  }

  /* ---------------------------------- */
  /* Gemini AI Proxy                    */
  /* ---------------------------------- */
  function setAiError(message) {
    if (!message) {
      dom.aiError.hidden = true;
      dom.aiError.textContent = '';
      return;
    }
    dom.aiError.hidden = false;
    dom.aiError.textContent = message;
  }

  function setGenerating(active) {
    state.isGenerating = active;
    dom.btnGeneratePlan.disabled = active;
    dom.btnModifyProposal.disabled = active;
    dom.btnGenerateLabel.textContent = active ? 'Planning...' : 'Generate plan';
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

    // Read trailing consecutive model_output steps per Interactions REST API contract.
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
      targetWeekday: dateObj.toLocaleDateString(undefined, { weekday: 'long' }),
      isToday,
      currentLocalTime: formatLocalTimeHHMM(now),
      timezone: tz,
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

    if (modifyInstruction && previousProposal) {
      payload.previousProposal = {
        top3Priorities: previousProposal.top3Priorities,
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
      return 'The AI planner service could not authenticate with Gemini. Please try again later or contact the site owner.';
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
      'Plan a realistic, focused schedule for the provided targetDate and userRequest.',
      'Schedule around existingTasks to avoid time clashes whenever possible.',
      'If isToday is true, prefer scheduling new tasks at or after currentLocalTime.',
      'Use 24-hour HH:MM startTime values (00:00 to 23:59).',
      'Only use categories: Work, Learning, Creative, Personal.',
      'durationMinutes must be an integer between 15 and 480.',
      'Return at most 3 concise top3Priorities.',
      'If modifyInstruction and previousProposal are provided, revise previousProposal to satisfy modifyInstruction while still respecting existingTasks.'
    ].join(' ');

    const body = {
      model: DEFAULT_MODEL,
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

  async function handleGeneratePlan(modifyInstruction = '') {
    if (state.isGenerating) return;
    setAiError('');
    if (state.isRecording) stopVoiceRecognition();

    const dateObj = getActiveDate();
    const dateKey = toLocalDateKey(dateObj);
    const promptText = dom.aiPromptInput.value.trim();
    const previousProposal = modifyInstruction && state.proposal && state.proposal.dateKey === dateKey
      ? state.proposal
      : null;

    setGenerating(true);
    try {
      const plan = await requestGeminiPlan(dateKey, dateObj, promptText, modifyInstruction, previousProposal);
      createPendingProposal(dateKey, dateObj, plan, modifyInstruction);
      dom.proposalModifyInput.value = '';
      renderProposal();
      dom.proposalPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Unable to generate your plan right now. Please try again.');
    } finally {
      setGenerating(false);
    }
  }

  /* ---------------------------------- */
  /* AI Pending Proposal & Clash Logic  */
  /* ---------------------------------- */
  function createPendingProposal(dateKey, dateObj, plan, modifyInstruction) {
    state.proposal = {
      dateKey,
      dateLabel: formatReadableDate(dateObj),
      lastInstruction: modifyInstruction || '',
      top3Priorities: plan.top3Priorities.map((text, idx) => ({
        id: `pp_${idx}`,
        text,
        selected: true
      })),
      priorityMode: 'fill', // 'fill' | 'keep' | 'replace'
      tasks: plan.tasks.map((task, idx) => ({
        id: `pt_${idx}`,
        ...task,
        include: true,
        resolution: 'keep', // 'keep' (skip proposed) | 'overlap' | 'replace'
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

  function renderProposal() {
    if (!state.proposal) {
      dom.proposalPanel.hidden = true;
      return;
    }

    const p = state.proposal;
    dom.proposalPanel.hidden = false;
    dom.proposalTargetLabel.textContent = `Target: ${p.dateLabel} (${p.dateKey})`;

    dom.proposalModeBadge.textContent = 'LIVE AI';
    dom.proposalModeBadge.className = 'mode-badge mode-badge--live';

    // Proposed Priorities
    clear(dom.proposalPrioritiesList);
    if (p.top3Priorities.length === 0) {
      dom.proposalPrioritiesList.appendChild(
        el('p', { className: 'panel-hint', textContent: 'No priority changes proposed.' })
      );
    } else {
      p.top3Priorities.forEach((item) => {
        const cb = el('input', {
          type: 'checkbox',
          checked: item.selected,
          onchange: () => {
            item.selected = cb.checked;
            renderProposalPriorityConflict();
          }
        });
        dom.proposalPrioritiesList.appendChild(
          el('label', { className: 'proposal-prio-row' }, [
            cb,
            el('span', { textContent: item.text })
          ])
        );
      });
    }
    renderProposalPriorityConflict();

    // Proposed Tasks
    clear(dom.proposalTasksList);
    if (p.tasks.length === 0) {
      dom.proposalTasksList.appendChild(
        el('p', { className: 'panel-hint', textContent: 'No tasks proposed.' })
      );
      return;
    }

    p.tasks.forEach((pt) => {
      const hasClash = pt.conflicts.length > 0;
      const children = [
        el('div', { className: 'proposal-task-top' }, [
          el('span', {
            className: 'proposal-task-meta',
            textContent: `${formatRange(pt.startTime, pt.durationMinutes)} · ${formatDuration(pt.durationMinutes)}`
          }),
          el('span', {
            className: `cat-chip cat-${pt.category.toLowerCase()}`,
            textContent: pt.category
          })
        ]),
        el('p', { className: 'proposal-task-title', textContent: pt.title })
      ];

      if (!hasClash) {
        children.push(el('span', { className: 'clash-ok', textContent: 'No clash — ready to schedule' }));
      } else {
        const names = pt.conflicts
          .map((c) => `${c.title} (${formatRange(c.startTime, c.durationMinutes)})`)
          .join(', ');
        const groupName = `clash-${pt.id}`;
        const mkRadio = (value, labelText) => el('label', {}, [
          el('input', {
            type: 'radio',
            name: groupName,
            value,
            checked: pt.resolution === value,
            onchange: () => {
              pt.resolution = value;
            }
          }),
          el('span', { textContent: labelText })
        ]);

        children.push(
          el('div', { className: 'clash-box' }, [
            el('p', { className: 'clash-title', textContent: `Clash detected with: ${names}` }),
            el('div', { className: 'clash-options' }, [
              mkRadio('keep', 'Keep existing (skip proposed)'),
              mkRadio('overlap', 'Add alongside (allow overlap)'),
              mkRadio('replace', 'Replace existing task(s)')
            ])
          ])
        );
      }

      dom.proposalTasksList.appendChild(
        el('div', {
          className: `proposal-task-card${hasClash ? ' has-clash' : ''}`
        }, children)
      );
    });
  }

  function renderProposalPriorityConflict() {
    if (!state.proposal) return;
    const p = state.proposal;
    const day = getDayBucket(p.dateKey, false);
    const existingCount = day.priorities.length;
    const selectedCount = p.top3Priorities.filter((x) => x.selected).length;

    clear(dom.proposalPriorityConflict);
    if (existingCount === 0 || selectedCount === 0 || existingCount + selectedCount <= 3) {
      dom.proposalPriorityConflict.hidden = true;
      return;
    }

    dom.proposalPriorityConflict.hidden = false;
    const mkRadio = (value, labelText) => el('label', {}, [
      el('input', {
        type: 'radio',
        name: 'prio-conflict-mode',
        value,
        checked: p.priorityMode === value,
        onchange: () => {
          p.priorityMode = value;
        }
      }),
      el('span', { textContent: labelText })
    ]);

    dom.proposalPriorityConflict.appendChild(
      el('p', {
        className: 'clash-title',
        textContent: `Already have ${existingCount} priorit${existingCount === 1 ? 'y' : 'ies'} on ${p.dateKey} (cap is 3).`
      })
    );
    dom.proposalPriorityConflict.appendChild(
      el('div', { className: 'clash-options' }, [
        mkRadio('fill', 'Keep existing & fill remaining slots up to 3'),
        mkRadio('keep', 'Keep existing only (skip proposed priorities)'),
        mkRadio('replace', 'Replace existing priorities with selected')
      ])
    );
  }

  function approveProposal() {
    if (!state.proposal) return;
    const p = state.proposal;
    recomputeProposalConflicts();

    const day = getDayBucket(p.dateKey, true);
    let addedTasks = 0;
    let replacedCount = 0;
    let skippedClashes = 0;

    // 1. Priorities
    const selectedPrios = p.top3Priorities.filter((x) => x.selected);
    let addedPrios = 0;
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

    // 2. Tasks (never silently overwrite)
    const idsToRemove = new Set();
    const tasksToAdd = [];

    for (const pt of p.tasks) {
      if (pt.conflicts.length === 0 || pt.resolution === 'add') {
        tasksToAdd.push({
          id: makeId('t'),
          startTime: pt.startTime,
          title: pt.title,
          category: pt.category,
          durationMinutes: pt.durationMinutes,
          done: false
        });
        addedTasks += 1;
      } else if (pt.resolution === 'overlap') {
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
        for (const existing of pt.conflicts) {
          idsToRemove.add(existing.id);
        }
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

    // Switch view to the proposal's date so user sees scheduled items.
    const today = getLocalDateWithOffset(0);
    const targetParts = p.dateKey.split('-').map(Number);
    const targetDate = new Date(targetParts[0], targetParts[1] - 1, targetParts[2]);
    const diffDays = Math.round((targetDate - today) / 86400000);
    if (diffDays >= -1 && diffDays <= 1) {
      state.dayOffset = diffDays;
    }

    state.proposal = null;
    renderAll();

    const parts = [];
    if (addedTasks > 0) parts.push(`Scheduled ${addedTasks} task${addedTasks === 1 ? '' : 's'}`);
    if (addedPrios > 0) parts.push(`${addedPrios} priorit${addedPrios === 1 ? 'y' : 'ies'}`);
    if (replacedCount > 0) parts.push(`replaced ${replacedCount}`);
    if (skippedClashes > 0) parts.push(`skipped ${skippedClashes} clash${skippedClashes === 1 ? '' : 'es'}`);
    showToast(parts.join(' · ') || 'No changes applied.', 'success');
  }

  function discardProposal() {
    state.proposal = null;
    renderProposal();
    showToast('Proposal discarded. Schedule unchanged.', 'info');
  }

  /* ---------------------------------- */
  /* Settings & JSON Backup             */
  /* ---------------------------------- */
  function openSettingsDialog() {
    dom.settingsModel.value = state.model;
    dom.settingsBackupStatus.textContent = '';
    applyTheme(state.theme, false);

    if (typeof dom.settingsDialog.showModal === 'function') {
      dom.settingsDialog.showModal();
    } else {
      dom.settingsDialog.setAttribute('open', '');
    }
  }

  function closeSettingsDialog() {
    if (typeof dom.settingsDialog.close === 'function' && dom.settingsDialog.open) {
      dom.settingsDialog.close();
    } else {
      dom.settingsDialog.removeAttribute('open');
    }
  }

  function handleSaveModel() {
    const raw = dom.settingsModel.value.trim();
    if (!raw || !/^[a-zA-Z0-9._-]+$/.test(raw)) {
      showToast('Enter a valid model ID (letters, numbers, dots, hyphens).', 'warning');
      return;
    }
    state.model = raw;
    safeSetStorage(STORAGE_KEYS.model, raw);
    renderHeaderAndMode();
    showToast(
      raw === DEFAULT_MODEL
        ? `Model set to ${DEFAULT_MODEL}.`
        : `Saved ${raw}. Note: the proxy currently runs ${DEFAULT_MODEL}.`,
      'success'
    );
  }

  function handleExportJson() {
    const backup = {
      app: 'ai-daily-planner',
      version: 1,
      exportedAt: new Date().toISOString(),
      theme: state.theme,
      model: state.model,
      days: state.data.days
    };
    const json = JSON.stringify(backup, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = el('a', {
      href: url,
      download: `ai-daily-planner-backup-${toLocalDateKey(new Date())}.json`
    });
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    dom.settingsBackupStatus.textContent = 'Backup exported.';
    showToast('Backup JSON downloaded.', 'success');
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
          dom.settingsBackupStatus.textContent = 'Import cancelled.';
          return;
        }
        state.data = normalized;
        saveData();

        if (parsed.theme === 'light' || parsed.theme === 'dark') {
          applyTheme(parsed.theme, true);
        }
        if (typeof parsed.model === 'string' && /^[a-zA-Z0-9._-]+$/.test(parsed.model.trim())) {
          state.model = parsed.model.trim();
          safeSetStorage(STORAGE_KEYS.model, state.model);
          dom.settingsModel.value = state.model;
        }

        state.proposal = null;
        renderAll();
        dom.settingsBackupStatus.textContent = `Imported ${dayCount} day${dayCount === 1 ? '' : 's'} successfully.`;
        showToast('Backup imported successfully.', 'success');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid JSON backup file.';
        dom.settingsBackupStatus.textContent = msg;
        showToast(msg, 'error');
      }
    };
    reader.onerror = () => {
      dom.settingsBackupStatus.textContent = 'Could not read the selected file.';
    };
    reader.readAsText(file);
  }

  /* ---------------------------------- */
  /* PWA & Service Worker               */
  /* ---------------------------------- */
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      dom.pwaStatusText.textContent = 'Offline caching is not supported in this browser.';
      return;
    }
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then((reg) => {
        if (reg.active) {
          dom.pwaStatusText.textContent = 'Offline ready — app shell cached locally.';
        } else {
          dom.pwaStatusText.textContent = 'Preparing offline cache...';
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'activated') {
                dom.pwaStatusText.textContent = 'Offline ready — app shell cached locally.';
              }
            });
          });
        }
      })
      .catch(() => {
        dom.pwaStatusText.textContent = 'Offline cache could not be registered.';
      });
  }

  function setupInstallPrompt() {
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      state.deferredInstallPrompt = event;
      dom.btnInstallPwa.hidden = false;
    });

    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      dom.btnInstallPwa.hidden = true;
      showToast('Daily Planner installed!', 'success');
    });
  }

  async function triggerInstall() {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    dom.btnInstallPwa.hidden = true;
  }

  /* ---------------------------------- */
  /* Reviews & Feedback                 */
  /* ---------------------------------- */
  function getSelectedFeedbackRating() {
    if (!dom.feedbackForm) return '';
    const checked = dom.feedbackForm.querySelector('input[name="rating"]:checked');
    return checked ? checked.value : '';
  }

  function updateFeedbackStarsUI(ratingValue) {
    if (!dom.feedbackStarRating || !dom.feedbackRatingText) return;
    const num = Number(ratingValue);
    const valid = Number.isInteger(num) && num >= 1 && num <= 5;
    const options = dom.feedbackStarRating.querySelectorAll('.star-option');
    options.forEach((opt) => {
      const starNum = Number(opt.getAttribute('data-star'));
      opt.classList.toggle('is-filled', valid && starNum <= num);
    });
    if (valid) {
      dom.feedbackRatingText.textContent = `${num} out of 5 star${num === 1 ? '' : 's'}`;
      dom.feedbackRatingText.classList.add('has-value');
    } else {
      dom.feedbackRatingText.textContent = 'Select a rating';
      dom.feedbackRatingText.classList.remove('has-value');
    }
  }

  function updateFeedbackCharCount() {
    if (!dom.feedbackReview || !dom.feedbackReviewCount) return;
    const len = dom.feedbackReview.value.length;
    dom.feedbackReviewCount.textContent = `${len} / ${FEEDBACK_REVIEW_MAX}`;
    dom.feedbackReviewCount.classList.toggle('is-near-limit', len >= Math.floor(FEEDBACK_REVIEW_MAX * 0.9));
  }

  function setFeedbackRatingError(message) {
    if (!dom.feedbackRatingError || !dom.feedbackRatingFieldset || !dom.feedbackRating1) return;
    if (message) {
      dom.feedbackRatingError.textContent = message;
      dom.feedbackRatingError.hidden = false;
      dom.feedbackRatingFieldset.setAttribute('aria-invalid', 'true');
      dom.feedbackRating1.setAttribute('aria-invalid', 'true');
      dom.feedbackRating1.setAttribute('aria-describedby', 'feedback-rating-error');
    } else {
      dom.feedbackRatingError.textContent = '';
      dom.feedbackRatingError.hidden = true;
      dom.feedbackRatingFieldset.removeAttribute('aria-invalid');
      dom.feedbackRating1.removeAttribute('aria-invalid');
      dom.feedbackRating1.removeAttribute('aria-describedby');
    }
  }

  function clearFeedbackStatus() {
    if (dom.feedbackSuccess) {
      dom.feedbackSuccess.textContent = '';
      dom.feedbackSuccess.hidden = true;
    }
    if (dom.feedbackError) {
      dom.feedbackError.textContent = '';
      dom.feedbackError.hidden = true;
    }
  }

  function showFeedbackSuccess(message) {
    clearFeedbackStatus();
    if (dom.feedbackSuccess) {
      dom.feedbackSuccess.textContent = message;
      dom.feedbackSuccess.hidden = false;
    }
  }

  function showFeedbackError(message) {
    clearFeedbackStatus();
    if (dom.feedbackError) {
      dom.feedbackError.textContent = message;
      dom.feedbackError.hidden = false;
    }
  }

  function setFeedbackSubmitting(isSubmitting) {
    if (!dom.btnSubmitFeedback) return;
    dom.btnSubmitFeedback.disabled = isSubmitting;
    dom.btnSubmitFeedback.setAttribute('aria-busy', isSubmitting ? 'true' : 'false');
    dom.btnSubmitFeedback.textContent = isSubmitting ? 'Sending...' : 'Submit feedback';
  }

  async function handleFeedbackSubmit(event) {
    event.preventDefault();
    if (state.isSubmittingFeedback || !dom.feedbackForm) return;

    clearFeedbackStatus();

    const rating = getSelectedFeedbackRating();
    if (!/^[1-5]$/.test(rating)) {
      setFeedbackRatingError('Please select a rating from 1 to 5 stars.');
      if (dom.feedbackRating1) dom.feedbackRating1.focus();
      return;
    }
    setFeedbackRatingError('');

    const name = dom.feedbackName ? dom.feedbackName.value.trim() : '';
    const review = dom.feedbackReview ? dom.feedbackReview.value.trim() : '';
    const website = dom.feedbackWebsite ? dom.feedbackWebsite.value : '';

    if (name.length > FEEDBACK_NAME_MAX) {
      showFeedbackError(`Name must be ${FEEDBACK_NAME_MAX} characters or fewer.`);
      if (dom.feedbackName) dom.feedbackName.focus();
      return;
    }
    if (review.length > FEEDBACK_REVIEW_MAX) {
      showFeedbackError(`Review or suggestion must be ${FEEDBACK_REVIEW_MAX} characters or fewer.`);
      if (dom.feedbackReview) dom.feedbackReview.focus();
      return;
    }

    if (!navigator.onLine) {
      showFeedbackError("You're offline right now. Your feedback wasn't sent — reconnect and try again. What you typed is still here.");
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
          (dom.feedbackName ? dom.feedbackName.value.trim() : '') === name &&
          (dom.feedbackReview ? dom.feedbackReview.value.trim() : '') === review;
        if (unchanged) {
          dom.feedbackForm.reset();
          updateFeedbackStarsUI('');
          updateFeedbackCharCount();
        }
        setFeedbackRatingError('');
        showFeedbackSuccess('Thank you! Your feedback has been submitted.');
        showToast('Thank you for your feedback!', 'success');
      } else {
        showFeedbackError("We couldn't submit your feedback right now. Please try again in a moment.");
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        showFeedbackError('Submitting your feedback took too long. Please try again — what you typed is still here.');
      } else if (!navigator.onLine) {
        showFeedbackError("You're offline right now. Your feedback wasn't sent — reconnect and try again. What you typed is still here.");
      } else {
        showFeedbackError("Couldn't reach the feedback service. Please check your connection and try again — what you typed is still here.");
      }
    } finally {
      window.clearTimeout(timer);
      state.isSubmittingFeedback = false;
      setFeedbackSubmitting(false);
    }
  }

  /* ---------------------------------- */
  /* Navigation Helpers                 */
  /* ---------------------------------- */
  function jumpToCurrentHour(smooth = true) {
    const h = new Date().getHours();
    const row = document.getElementById(`hour-row-${h}`);
    if (row) {
      row.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    }
  }

  /* ---------------------------------- */
  /* Initialization & Event Wiring      */
  /* ---------------------------------- */
  function cacheDom() {
    const ids = [
      'header-mode-subtitle', 'btn-theme-toggle', 'btn-open-settings',
      'active-date-label', 'active-date-key', 'btn-carry-over',
      'progress-stats', 'progress-bar-wrap', 'progress-fill',
      'priorities-count', 'priorities-list', 'priority-add-form', 'priority-input',
      'ai-mode-badge', 'ai-mode-hint', 'ai-prompt-input', 'btn-mic', 'btn-mic-label',
      'btn-generate-plan', 'btn-generate-label', 'voice-status', 'ai-error',
      'proposal-panel', 'proposal-target-label', 'proposal-mode-badge',
      'proposal-priorities-list', 'proposal-priority-conflict', 'proposal-tasks-list',
      'proposal-modify-input', 'btn-modify-proposal', 'btn-approve-proposal', 'btn-discard-proposal',
      'btn-jump-now', 'hours-list',
      'feedback-form', 'feedback-rating-fieldset', 'feedback-star-rating',
      'feedback-rating-text', 'feedback-rating-error',
      'feedback-name', 'feedback-review', 'feedback-review-count', 'feedback-website',
      'btn-submit-feedback', 'feedback-success', 'feedback-error',
      'task-dialog', 'task-dialog-title', 'task-form', 'btn-close-task-dialog',
      'task-title-input', 'task-start-input', 'task-duration-input', 'task-category-input',
      'task-done-row', 'task-done-input', 'task-form-error', 'btn-delete-task', 'btn-cancel-task',
      'settings-dialog', 'btn-close-settings-dialog',
      'settings-model', 'btn-save-model', 'btn-reset-model',
      'btn-theme-dark', 'btn-theme-light',
      'btn-export-json', 'btn-import-json', 'import-file-input', 'settings-backup-status',
      'pwa-status-text', 'btn-install-pwa', 'toast-region'
    ];
    for (const id of ids) {
      const camel = id.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      dom[camel] = document.getElementById(id);
    }
    dom.feedbackRating1 = document.getElementById('feedback-rating-1');
  }

  function bindEvents() {
    dom.btnThemeToggle.addEventListener('click', () => {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark', true);
    });
    dom.btnThemeDark.addEventListener('click', () => applyTheme('dark', true));
    dom.btnThemeLight.addEventListener('click', () => applyTheme('light', true));

    document.querySelectorAll('[data-day-offset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.dayOffset = Number(btn.getAttribute('data-day-offset'));
        state.editingPriorityId = null;
        renderDateBar();
        renderProgress();
        renderPriorities();
        renderSchedule();
      });
    });

    dom.btnCarryOver.addEventListener('click', carryOverUnfinished);
    dom.btnJumpNow.addEventListener('click', () => jumpToCurrentHour(true));

    dom.priorityAddForm.addEventListener('submit', (e) => {
      e.preventDefault();
      addPriority(dom.priorityInput.value);
      dom.priorityInput.value = '';
    });

    dom.btnMic.addEventListener('click', toggleVoiceInput);
    dom.btnGeneratePlan.addEventListener('click', () => handleGeneratePlan(''));

    dom.btnModifyProposal.addEventListener('click', () => {
      const instruction = dom.proposalModifyInput.value.trim();
      if (!instruction) {
        showToast('Enter a modification instruction first.', 'warning');
        dom.proposalModifyInput.focus();
        return;
      }
      handleGeneratePlan(instruction);
    });
    dom.btnApproveProposal.addEventListener('click', approveProposal);
    dom.btnDiscardProposal.addEventListener('click', discardProposal);

    // Reviews & Feedback
    if (dom.feedbackForm) {
      dom.feedbackForm.addEventListener('submit', handleFeedbackSubmit);
      dom.feedbackForm.querySelectorAll('input[name="rating"]').forEach((radio) => {
        radio.addEventListener('change', () => {
          updateFeedbackStarsUI(radio.value);
          setFeedbackRatingError('');
          clearFeedbackStatus();
        });
      });
    }
    if (dom.feedbackName) {
      dom.feedbackName.addEventListener('input', () => {
        if (dom.feedbackError && !dom.feedbackError.hidden) clearFeedbackStatus();
      });
    }
    if (dom.feedbackReview) {
      dom.feedbackReview.addEventListener('input', () => {
        updateFeedbackCharCount();
        if (dom.feedbackError && !dom.feedbackError.hidden) clearFeedbackStatus();
      });
    }

    // Task dialog
    dom.taskForm.addEventListener('submit', handleSaveTask);
    dom.btnCloseTaskDialog.addEventListener('click', closeTaskDialog);
    dom.btnCancelTask.addEventListener('click', closeTaskDialog);
    dom.btnDeleteTask.addEventListener('click', () => {
      if (state.editingTaskId) {
        const id = state.editingTaskId;
        closeTaskDialog();
        deleteTask(id);
      }
    });
    dom.taskDialog.addEventListener('click', (e) => {
      if (e.target === dom.taskDialog) closeTaskDialog();
    });

    // Settings dialog
    dom.btnOpenSettings.addEventListener('click', openSettingsDialog);
    dom.btnCloseSettingsDialog.addEventListener('click', closeSettingsDialog);
    dom.settingsDialog.addEventListener('click', (e) => {
      if (e.target === dom.settingsDialog) closeSettingsDialog();
    });

    dom.btnSaveModel.addEventListener('click', handleSaveModel);
    dom.btnResetModel.addEventListener('click', () => {
      state.model = DEFAULT_MODEL;
      dom.settingsModel.value = DEFAULT_MODEL;
      safeSetStorage(STORAGE_KEYS.model, DEFAULT_MODEL);
      renderHeaderAndMode();
      showToast(`Model reset to ${DEFAULT_MODEL}.`, 'info');
    });

    dom.btnExportJson.addEventListener('click', handleExportJson);
    dom.btnImportJson.addEventListener('click', () => dom.importFileInput.click());
    dom.importFileInput.addEventListener('change', handleImportFile);
    dom.btnInstallPwa.addEventListener('click', triggerInstall);
  }

  function init() {
    cacheDom();
    loadState();
    bindEvents();
    renderAll();
    updateFeedbackStarsUI(getSelectedFeedbackRating());
    updateFeedbackCharCount();
    setupInstallPrompt();
    registerServiceWorker();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
