import { createClassReport } from './class-report.js?v=8.9.4';

// Campanella v9 — Novo Componente de Calendário (Inspirado no Class Calendar)
// Versão 8.9.2 — Correções das Fases 1 a 5 (D49–D68)

export function createCalendarV9({
  sb,
  ui,
  db,
  safe,
  safeAttr,
  dateBR,
  today,
  showModal,
  closeModal,
  toast,
  refresh,
  render,
  canAdmin,
  iconSvg,
  v6
}) {
  const classReport = createClassReport({
    sb,
    ui,
    db,
    safe,
    safeAttr,
    dateBR,
    today,
    showModal,
    closeModal,
    toast,
    refresh,
    render,
    canAdmin,
    iconSvg
  });

  const WEEK_STARTS_ON = 0; // 0 = Domingo, 1 = Segunda
  const weekNames = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
  const shortDays = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
  const monthNames = [
    'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
    'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
  ];

  const readStorage = (k) => {
    try { return typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null; } catch (_) { return null; }
  };
  const writeStorage = (k, v) => {
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(k, v); } catch (_) {}
  };

  let state = {
    selected: today(),
    mode: readStorage('campanella:cal:mode') || (typeof window !== 'undefined' && window.innerWidth < 640 ? 'day' : 'week'),
    teacher: 'all',
    studentId: null,
    studentData: null,
    studentProfile: null,
    searchQuery: '',
    searchActiveIndex: -1,
    searchOpen: false,
    yearCache: {},
    yearErrors: {},
    loadingYear: false,
    unrecordedCache: {},
    unrecordedErrors: {},
    loadingUnrecorded: false,
    selectedDates: new Set(),
    lastSelectedDate: null,
    multiSelectMode: false,
    showLegendModal: false,
    urlDateInitialized: false
  };

  const parse = (s) => new Date((s || today()) + 'T12:00:00');
  const iso = (d) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  const shift = (s, n) => {
    const d = parse(s);
    d.setDate(d.getDate() + n);
    return iso(d);
  };
  const monthShift = (s, n) => {
    const d = parse(s);
    d.setDate(1);
    d.setMonth(d.getMonth() + n);
    return iso(d);
  };
  const monthLabel = (s) => parse(s).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  const niceTime = (v) => String(v || '').slice(0, 5);
  const asMinutes = (time) => {
    if (!time) return null;
    const [h, m] = String(time).slice(0, 5).split(':').map(Number);
    return h * 60 + m;
  };
  const nowSaoPauloMinutes = () => {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(new Date());
      const hh = Number(parts.find((p) => p.type === 'hour')?.value || 0);
      const mm = Number(parts.find((p) => p.type === 'minute')?.value || 0);
      return (hh % 24) * 60 + mm;
    } catch (_) {
      const d = new Date();
      return d.getHours() * 60 + d.getMinutes();
    }
  };
  const isFullDayBlock = (b) => !b.start_time && !b.end_time;
  const teacherMode = () => ui.role === 'teacher';
  const school = () => ui.schoolId;
  const textStatus = (s) => ({ scheduled: 'Agendada', completed: 'Realizada', absent_consumed: 'Falta', needs_reschedule: 'A reagendar', reserved: 'Reservada', cancelled: 'Cancelada' }[s] || s);
  const norm = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

  const startOfWeek = (s) => {
    const d = parse(s);
    const day = d.getDay();
    const diff = (day - WEEK_STARTS_ON + 7) % 7;
    return shift(s, -diff);
  };

  const selectedTeacher = () => {
    if (teacherMode()) return ui.teacherId;
    if (state.teacher && state.teacher !== 'all') return state.teacher;
    return null;
  };

  const getSnapshot = () => v6.data ? v6.data() : { teachers: [], slots: [], blocks: [], lessons: [], interviews: [], students: [] };
  const teacherName = (id) => getSnapshot().teachers.find((t) => t.id === id)?.name || db.teachers?.find((t) => t.id === id)?.name || 'Professor';

  const sessionsFor = (date, teacher = null) =>
    getSnapshot().lessons.filter((l) =>
      l.date === date &&
      (!teacher || l.teacher_id === teacher) &&
      l.status !== 'cancelled' &&
      (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id))
    ).sort((a, b) => niceTime(a.time).localeCompare(niceTime(b.time)));

  const interviewsFor = (date, teacher = null) => {
    if (state.studentId) return [];
    return (getSnapshot().interviews || []).filter((a) => a.date === date && (!teacher || a.teacher_id === teacher) && ['scheduled', 'completed'].includes(a.state))
      .sort((a, b) => niceTime(a.time).localeCompare(niceTime(b.time)));
  };

  const blocksFor = (date, teacher = null) =>
    getSnapshot().blocks.filter((b) => {
      const from = b.from || b.start_date || b.date_from;
      const to = b.to || b.end_date || b.date_to;
      return date >= from && date <= to && (!teacher || !b.teacher_id || b.teacher_id === teacher);
    });

  const pausesFor = (date, teacher = null, student = null) => {
    if (v6.pausesFor) return v6.pausesFor(date, teacher, student);
    return (getSnapshot().pauses || []).filter((p) => {
      const from = p.from || p.start_date;
      const to = p.to || p.end_date;
      return date >= from && date <= to &&
        (!teacher || !p.teacher_id || p.teacher_id === teacher) &&
        (!student || p.student_id === student);
    });
  };

  function invalidateCaches() {
    state.yearCache = {};
    state.yearErrors = {};
    state.unrecordedCache = {};
    state.unrecordedErrors = {};
  }

  function rerender() {
    if (teacherMode()) v6.renderCalendar();
    else render();
  }

  // D52: Determina janela visível e garante que overview cubra a janela selecionada
  function visibleRangeFor(mode, selected) {
    const sel = selected || today();
    if (mode === 'day') return { from: sel, to: sel };
    if (mode === 'week') {
      const s = startOfWeek(sel);
      return { from: s, to: shift(s, 6) };
    }
    if (mode === 'month') {
      const m = parse(sel);
      m.setDate(1);
      const first = shift(iso(m), -m.getDay());
      return { from: first, to: shift(first, 41) };
    }
    return { from: null, to: null };
  }

  async function ensureRangeForCurrentView() {
    if (!v6.ensureRangeLoaded) return;
    if (state.mode === 'year') return;
    const { from, to } = visibleRangeFor(state.mode, state.selected);
    if (from && to) {
      await v6.ensureRangeLoaded(from, to);
    }
  }

  // D59: Year Summary RPC caller with caching & error state (prevents retry loop)
  async function loadYearSummary(year, force = false) {
    if (!school()) return {};
    const t = selectedTeacher();
    const cacheKey = `${school()}_${year}_${t || 'all'}_${state.studentId || 'all'}`;
    if (force) {
      delete state.yearErrors[cacheKey];
      delete state.yearCache[cacheKey];
    }
    if (!force && state.yearCache[cacheKey]) return state.yearCache[cacheKey];
    if (!force && state.yearErrors[cacheKey]) return {};

    state.loadingYear = true;
    try {
      const { data, error } = await sb.rpc('calendar_year_summary', {
        p_school: school(),
        p_year: Number(year),
        p_teacher: t || null,
        p_student: state.studentId || null
      });
      if (error) throw error;
      const map = {};
      (data || []).forEach((row) => {
        map[row.date] = row;
      });
      delete state.yearErrors[cacheKey];
      state.yearCache[cacheKey] = map;
      return map;
    } catch (err) {
      console.error('Erro ao carregar resumo anual:', err);
      state.yearErrors[cacheKey] = err?.message || 'Erro ao carregar resumo anual.';
      return {};
    } finally {
      state.loadingYear = false;
    }
  }

  // D57: Carrega todas as aulas passadas sem registro (fora da janela curta de ~3 meses)
  async function loadUnrecordedLessons(force = false) {
    if (!school()) return { total: 0, items: [] };
    const t = selectedTeacher();
    const uKey = `${school()}_${t || 'all'}_${state.studentId || 'all'}`;
    if (force) {
      delete state.unrecordedErrors[uKey];
      delete state.unrecordedCache[uKey];
    }
    if (!force && state.unrecordedCache[uKey]) return state.unrecordedCache[uKey];
    if (!force && state.unrecordedErrors[uKey]) return { total: 0, items: [] };

    state.loadingUnrecorded = true;
    try {
      const { data, error } = await sb.rpc('calendar_unrecorded_lessons', {
        p_school: school(),
        p_teacher: t || null,
        p_student: state.studentId || null,
        p_limit: 200
      });
      if (error) throw error;
      const parsed = {
        total: Number(data?.total || 0),
        items: Array.isArray(data?.items) ? data.items : []
      };
      delete state.unrecordedErrors[uKey];
      state.unrecordedCache[uKey] = parsed;
      return parsed;
    } catch (err) {
      console.warn('Erro ao carregar aulas sem registro:', err?.message || err);
      state.unrecordedErrors[uKey] = err?.message || 'Erro ao carregar aulas sem registro.';
      return { total: 0, items: [] };
    } finally {
      state.loadingUnrecorded = false;
    }
  }

  // D63: Keyboard shortcut listener — só vale quando V9 está visível na tela, sem modificadores Ctrl/Meta/Alt
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !window.__campanella_v9_shortcuts_bound) {
    window.__campanella_v9_shortcuts_bound = true;
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (readStorage('campanella:cal:v9') !== 'true') return;
      if (typeof document === 'undefined') return;
      if (!document.querySelector('.cc-container')) return;
      if (document.querySelector('#modal.open, #ccReportDrawerWrap')) return;

      const activeEl = document.activeElement;
      const activeTag = activeEl?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag) || activeEl?.isContentEditable) return;

      const isArrow = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
      if (isArrow) {
        const activeRole = activeEl?.getAttribute?.('role') || '';
        if (['BUTTON', 'A'].includes(activeTag) || ['tab', 'menuitem', 'option', 'listbox', 'slider'].includes(activeRole)) {
          return;
        }
      }

      if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        window.calendarV9?.setPeriod('today');
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        window.calendarV9?.setPeriod('prev');
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        window.calendarV9?.setPeriod('next');
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        window.calendarV9?.setMode('week');
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        window.calendarV9?.setMode('month');
      } else if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        window.calendarV9?.setMode('year');
      } else if (e.key === 'd' || e.key === 'D') {
        e.preventDefault();
        window.calendarV9?.setMode('day');
      }
    });
  }

  // Click outside to close combobox search dropdown
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !window.__cc_doc_click_bound) {
    window.__cc_doc_click_bound = true;
    document.addEventListener('click', (e) => {
      const box = document.getElementById('calV9SearchBox');
      if (box && !box.contains(e.target)) {
        const dropdown = document.getElementById('calV9SearchDropdown');
        if (dropdown) dropdown.style.display = 'none';
        state.searchOpen = false;
      }
    });
  }

  async function setMode(mode) {
    state.mode = mode;
    writeStorage('campanella:cal:mode', mode);
    if (mode !== 'month') {
      state.selectedDates.clear();
      state.multiSelectMode = false;
    }
    syncRouteURL();
    if (mode === 'year') {
      const yr = parse(state.selected).getFullYear();
      await loadYearSummary(yr);
      rerender();
    } else {
      await ensureRangeForCurrentView();
      rerender();
    }
  }

  async function setPeriod(dir) {
    if (dir === 'today') {
      state.selected = today();
    } else if (dir === 'prev') {
      if (state.mode === 'day') state.selected = shift(state.selected, -1);
      else if (state.mode === 'week') state.selected = shift(state.selected, -7);
      else if (state.mode === 'month') state.selected = monthShift(state.selected, -1);
      else if (state.mode === 'year') {
        const d = parse(state.selected);
        d.setFullYear(d.getFullYear() - 1);
        state.selected = iso(d);
      }
    } else if (dir === 'next') {
      if (state.mode === 'day') state.selected = shift(state.selected, 1);
      else if (state.mode === 'week') state.selected = shift(state.selected, 7);
      else if (state.mode === 'month') state.selected = monthShift(state.selected, 1);
      else if (state.mode === 'year') {
        const d = parse(state.selected);
        d.setFullYear(d.getFullYear() + 1);
        state.selected = iso(d);
      }
    }
    syncRouteURL();
    if (v6.setSelected) v6.setSelected(state.selected);
    if (state.mode === 'year') {
      await loadYearSummary(parse(state.selected).getFullYear());
      rerender();
    } else {
      await ensureRangeForCurrentView();
      rerender();
    }
  }

  async function setDate(dateStr) {
    if (!dateStr) return;
    state.selected = dateStr;
    if (v6.setSelected) v6.setSelected(dateStr);
    syncRouteURL();
    if (state.mode === 'year') {
      await loadYearSummary(parse(state.selected).getFullYear());
      rerender();
    } else {
      await ensureRangeForCurrentView();
      rerender();
    }
  }

  function syncRouteURL() {
    if (typeof window === 'undefined') return;
    if (state.studentId) {
      const targetHash = `#/agenda?aluno=${encodeURIComponent(state.studentId)}&v=${encodeURIComponent(state.mode)}&d=${encodeURIComponent(state.selected)}`;
      if (window.location.hash !== targetHash) {
        try { history.replaceState({}, '', window.location.pathname + window.location.search + targetHash); } catch (_) { window.location.hash = targetHash; }
      }
    } else if (window.location.hash.startsWith('#/agenda') && window.location.hash.includes('aluno=')) {
      try { history.replaceState({}, '', window.location.pathname + window.location.search + '#/agenda'); } catch (_) { window.location.hash = '#/agenda'; }
    }
  }

  async function setStudentMode(studentId, opts = {}) {
    if (!studentId) return clearStudentMode();
    const sList = getSnapshot().students;
    const found = sList.find((s) => s.student_id === studentId || s.contract_id === studentId) || null;
    const resolvedId = found?.student_id || studentId;
    state.studentId = resolvedId;
    state.studentData = found;
    state.searchQuery = '';
    state.searchOpen = false;
    state.searchActiveIndex = -1;
    state.mode = opts.mode || 'month';
    if (opts.date) {
      state.selected = opts.date;
      if (v6.setSelected) v6.setSelected(opts.date);
    }

    syncRouteURL();

    // D52: Garantir janela carregada para a data selecionada
    await ensureRangeForCurrentView();

    // Fetch full student profile asynchronously to populate habitual slots, contracts, done/total
    try {
      const profile = await v6.openStudent(resolvedId, false);
      state.studentProfile = profile;
      if (!state.studentData && profile) {
        state.studentData = {
          student_id: profile.id,
          name: profile.name,
          kind: profile.contracts?.some((c) => c.kind === 'dupla') ? 'dupla' : 'individual',
          teacher_id: profile.teacher_id,
          course: profile.contracts?.[0]?.course || 'Aulas',
          total: profile.contracts?.reduce((n, c) => n + Number(c.total || 0), 0) || 0,
          done: profile.contracts?.reduce((n, c) => n + (c.lessons || []).filter((l) => l.status === 'completed' || l.status === 'absent_consumed').length + Number(c.lessons_done_before || 0), 0) || 0,
          pending: profile.contracts?.reduce((n, c) => n + (c.lessons || []).filter((l) => l.status === 'needs_reschedule').length, 0) || 0
        };
      }
    } catch (err) {
      console.warn('Could not load student profile for side panel:', err);
    }

    await loadUnrecordedLessons();
    if (state.mode === 'year') {
      await loadYearSummary(parse(state.selected).getFullYear());
    }
    rerender();
  }

  function clearStudentMode(shouldRender = true) {
    state.studentId = null;
    state.studentData = null;
    state.studentProfile = null;
    state.searchQuery = '';
    state.searchOpen = false;
    state.searchActiveIndex = -1;
    syncRouteURL();
    if (shouldRender) rerender();
  }

  function getSearchMatches(q) {
    if (!q || q.trim().length < 2) return [];
    const normalizedQ = norm(q);
    const teacher = selectedTeacher();
    const allStudents = getSnapshot().students.filter((s) => !teacher || s.teacher_id === teacher);
    return allStudents.filter((s) => {
      const nameMatch = norm(s.name).includes(normalizedQ);
      const courseMatch = norm(s.course).includes(normalizedQ);
      return nameMatch || courseMatch;
    }).slice(0, 8);
  }

  function renderSearchDropdownItems(q) {
    const matches = getSearchMatches(q);
    if (!matches.length) {
      return `<div class="cc-search-empty">Nenhum aluno encontrado</div>`;
    }
    // Strict privacy constraint: NEVER display email or phone in search combobox results!
    return matches.map((s, idx) => `
      <div class="cc-search-item ${idx === state.searchActiveIndex ? 'selected' : ''}"
           role="option"
           data-action="calV9SelectStudent"
           data-id="${safeAttr(s.student_id || s.contract_id)}"
           data-index="${idx}">
        <div class="cc-search-item-name">${safe(s.name)}</div>
        <div class="cc-search-item-sub">${safe(teacherName(s.teacher_id))} · ${safe(s.course || 'Aulas')}</div>
      </div>
    `).join('');
  }

  function bindCombobox() {
    if (typeof document === 'undefined') return;
    const input = document.getElementById('calV9SearchInput');
    const dropdown = document.getElementById('calV9SearchDropdown');
    if (!input || !dropdown || input.__cc_bound) return;
    input.__cc_bound = true;

    input.addEventListener('input', (e) => {
      const val = e.target.value;
      state.searchQuery = val;
      state.searchActiveIndex = -1;
      if (!val || val.trim().length < 2) {
        state.searchOpen = false;
        dropdown.style.display = 'none';
        dropdown.innerHTML = '';
        return;
      }
      state.searchOpen = true;
      dropdown.style.display = 'block';
      dropdown.innerHTML = renderSearchDropdownItems(val);
    });

    input.addEventListener('keydown', (e) => {
      if (!state.searchOpen || dropdown.style.display === 'none') {
        if (e.key === 'ArrowDown' && input.value.trim().length >= 2) {
          state.searchOpen = true;
          dropdown.style.display = 'block';
          dropdown.innerHTML = renderSearchDropdownItems(input.value);
        }
        return;
      }
      const items = dropdown.querySelectorAll('.cc-search-item');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (items.length) {
          state.searchActiveIndex = (state.searchActiveIndex + 1) % items.length;
          items.forEach((it, idx) => it.classList.toggle('selected', idx === state.searchActiveIndex));
          items[state.searchActiveIndex]?.scrollIntoView({ block: 'nearest' });
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (items.length) {
          state.searchActiveIndex = (state.searchActiveIndex - 1 + items.length) % items.length;
          items.forEach((it, idx) => it.classList.toggle('selected', idx === state.searchActiveIndex));
          items[state.searchActiveIndex]?.scrollIntoView({ block: 'nearest' });
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (state.searchActiveIndex >= 0 && items[state.searchActiveIndex]) {
          const sid = items[state.searchActiveIndex].dataset.id;
          setStudentMode(sid);
        } else if (items.length === 1) {
          const sid = items[0].dataset.id;
          setStudentMode(sid);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        state.searchOpen = false;
        dropdown.style.display = 'none';
      }
    });
  }

  function renderFlagBanner() {
    return `
      <div class="cc-flag-bar">
        <span>✨ <b>Novo Calendário V9 ativo</b> (Experimentando novo visual do Class Calendar).</span>
        <button type="button" class="btn mini light" data-action="calSwitchToClassic">Voltar ao calendário clássico</button>
      </div>
    `;
  }

  function renderToolbar() {
    const curYear = parse(state.selected).getFullYear();
    let title = '';
    if (state.mode === 'day') {
      title = parse(state.selected).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
    } else if (state.mode === 'week') {
      const s = startOfWeek(state.selected);
      const e = shift(s, 6);
      title = `Semana ${dateBR(s).slice(0, 5)} – ${dateBR(e)}`;
    } else if (state.mode === 'month') {
      title = monthLabel(state.selected);
      title = title.charAt(0).toUpperCase() + title.slice(1);
    } else if (state.mode === 'year') {
      title = `${curYear}`;
    }

    const teacher = selectedTeacher();
    const teachersList = getSnapshot().teachers.filter((t) => t.active);

    const teacherSelectMarkup = teacherMode() ? '' : `
      <label class="cal-teacher-picker" style="margin:0;font-size:13px;display:flex;align-items:center;gap:6px;">
        <span style="color:var(--cc-muted);font-weight:600">Professor:</span>
        <select id="calV9TeacherFilter" data-action="calV9TeacherChange" style="padding:4px 8px;border-radius:6px;border:1px solid var(--cc-border);background:var(--cc-bg);color:var(--cc-text);font-size:13px;">
          <option value="all">Todos os professores</option>
          ${teachersList.map((t) => `<option value="${t.id}" ${teacher === t.id ? 'selected' : ''}>${safe(t.name)}</option>`).join('')}
        </select>
      </label>
    `;

    const studentName = state.studentData?.name || state.studentProfile?.name || '';
    const isStudentDuo = !!(
      state.studentData?.kind === 'dupla' ||
      state.studentData?.student2_id ||
      state.studentProfile?.contracts?.some((c) => c.kind === 'dupla')
    );
    const studentChipMarkup = state.studentId ? `
      <div class="cc-student-chip">
        <span>Vendo: <strong>${safe(studentName)}</strong>${isStudentDuo ? ' <span class="pill pill-signed cc-chip-duo-badge" style="font-size:10px;padding:1px 6px;margin-left:4px;">dupla</span>' : ''}</span>
        <button type="button" class="cc-chip-clear" data-action="calV9ClearStudent" title="Limpar filtro de aluno">✕</button>
      </div>
    ` : '';

    return `
      <div class="cc-toolbar">
        <div class="cc-toolbar-left">
          <div class="actions" style="display:flex;gap:4px">
            <button type="button" class="btn mini ghost" data-action="calV9Nav" data-dir="prev" title="Período anterior (←)">‹</button>
            <button type="button" class="btn mini ghost" data-action="calV9Nav" data-dir="today" title="Hoje (T)">Hoje</button>
            <button type="button" class="btn mini ghost" data-action="calV9Nav" data-dir="next" title="Próximo período (→)">›</button>
          </div>
          <span class="cc-nav-title">${safe(title)}</span>
          ${studentChipMarkup}
        </div>

        <div class="cc-toolbar-center">
          <div class="cc-segmented" role="tablist">
            <button type="button" class="cc-seg-btn ${state.mode === 'week' ? 'active' : ''}" data-action="calV9Mode" data-mode="week" title="Semana (S)">Semana</button>
            <button type="button" class="cc-seg-btn ${state.mode === 'month' ? 'active' : ''}" data-action="calV9Mode" data-mode="month" title="Mês (M)">Mês</button>
            <button type="button" class="cc-seg-btn ${state.mode === 'year' ? 'active' : ''}" data-action="calV9Mode" data-mode="year" title="Ano (A)">Ano</button>
            <button type="button" class="cc-seg-btn ${state.mode === 'day' ? 'active' : ''}" data-action="calV9Mode" data-mode="day" title="Dia (D)">Dia</button>
          </div>
        </div>

        <div class="cc-toolbar-right">
          ${teacherSelectMarkup}
          <div class="cc-search-box" id="calV9SearchBox">
            <input type="text"
                   id="calV9SearchInput"
                   class="input mini cc-search-input"
                   placeholder="🔍 Buscar aluno..."
                   autocomplete="off"
                   value="${safe(state.searchQuery || '')}"
                   title="Digite ao menos 2 letras para buscar aluno" />
            <div id="calV9SearchDropdown" class="cc-search-dropdown" style="display:none;" role="listbox"></div>
          </div>
          ${state.mode === 'month' ? `
            <button type="button" class="btn mini ${state.multiSelectMode ? 'primary' : 'light'}" data-action="calV9ToggleMultiSelect" title="Selecionar vários dias (ou use Shift+clique no mês)">
              ${state.multiSelectMode ? '✓ Selecionando dias' : '☑ Selecionar dias'}
            </button>
          ` : ''}
          <button type="button" class="btn mini light" data-action="calV9ToggleLegend">Legenda</button>
          <button type="button" class="btn mini" data-action="calNewOneOff">${iconSvg ? iconSvg('plus', 14) : '+'} Horário avulso</button>
        </div>
      </div>
    `;
  }

  function renderMetrics() {
    const teacher = selectedTeacher();
    const upcoming = getSnapshot().lessons.filter((l) =>
      l.status === 'scheduled' && l.date === today() && (!teacher || l.teacher_id === teacher) &&
      (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id))
    ).length;

    const pending = getSnapshot().lessons.filter((l) =>
      l.status === 'needs_reschedule' && (!teacher || l.teacher_id === teacher) &&
      (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id))
    ).length;

    let periodCount = 0;
    let periodLabel = 'no período';
    if (state.mode === 'day') {
      periodLabel = 'no dia';
      periodCount = sessionsFor(state.selected, teacher).length;
    } else if (state.mode === 'week') {
      periodLabel = 'na semana';
      const s = startOfWeek(state.selected);
      const weekDates = Array.from({ length: 7 }, (_, i) => shift(s, i));
      periodCount = getSnapshot().lessons.filter((l) =>
        l.status !== 'cancelled' && weekDates.includes(l.date) && (!teacher || l.teacher_id === teacher) &&
        (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id))
      ).length;
    } else if (state.mode === 'month') {
      periodLabel = 'no mês';
      const curMonth = state.selected.slice(0, 7);
      periodCount = getSnapshot().lessons.filter((l) =>
        l.status !== 'cancelled' && l.date && l.date.slice(0, 7) === curMonth && (!teacher || l.teacher_id === teacher) &&
        (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id))
      ).length;
    } else if (state.mode === 'year') {
      // D57: Usa calendar_year_summary (ano inteiro) em vez do snapshot curto de ~3 meses
      periodLabel = 'no ano';
      const curYear = parse(state.selected).getFullYear();
      const yKey = `${school()}_${curYear}_${teacher || 'all'}_${state.studentId || 'all'}`;
      const yMap = state.yearCache[yKey];
      if (yMap) {
        periodCount = Object.values(yMap).reduce((acc, row) => acc + Number(row.lessons || 0), 0);
      } else {
        periodCount = state.loadingYear ? '…' : 0;
      }
    }

    const totalStudents = state.studentId
      ? (Number(state.studentData?.total) || 1)
      : getSnapshot().students.filter((s) => !teacher || s.teacher_id === teacher).length;

    const studentLabel = state.studentId ? 'Aulas do pacote' : 'Alunos vinculados';

    // D57: Usa RPC calendar_unrecorded_lessons (todas as aulas passadas sem registro, não só a janela monthBounds)
    const uKey = `${school()}_${teacher || 'all'}_${state.studentId || 'all'}`;
    const cachedUnrecorded = state.unrecordedCache[uKey];
    const fallbackUnrecorded = getSnapshot().lessons.filter((l) =>
      l.status === 'scheduled' && l.date && l.date < today() && (!teacher || l.teacher_id === teacher) &&
      (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id))
    );
    const unrecordedTotal = cachedUnrecorded ? cachedUnrecorded.total : fallbackUnrecorded.length;

    return `
      <div class="cc-metrics">
        <div class="cc-metric-card">
          <strong>${upcoming}</strong>
          <span>Aulas hoje</span>
        </div>
        <div class="cc-metric-card">
          <strong>${periodCount}</strong>
          <span>Aulas ${periodLabel}</span>
        </div>
        <div class="cc-metric-card">
          <strong>${totalStudents}</strong>
          <span>${studentLabel}</span>
        </div>
        <div class="cc-metric-card ${pending ? 'attention' : ''}">
          <strong>${pending}</strong>
          <span>Aulas a reagendar</span>
        </div>
        <div class="cc-metric-card cc-metric-unrecorded ${unrecordedTotal > 0 ? 'has-unrecorded attention' : ''}" data-action="calV9OpenUnrecorded" title="Todas as aulas passadas ainda sem registro de presença/Class Report. Clique para abrir lista.">
          <strong>${unrecordedTotal}</strong>
          <span>Sem registro</span>
        </div>
      </div>
    `;
  }

  // --- Student Side Drawer / Panel ---
  function renderStudentSidePanel() {
    if (!state.studentId) return '';
    const sList = getSnapshot().students;
    const s = sList.find((st) => st.student_id === state.studentId || st.contract_id === state.studentId) || state.studentData || {};
    const profile = state.studentProfile;
    const sName = s.name || profile?.name || 'Aluno';
    const sCourse = s.course || profile?.contracts?.[0]?.course || 'Aulas';
    const sTeacher = s.teacher_id || profile?.teacher_id;

    // Usual slots
    const slots = profile?.current_slots?.length
      ? profile.current_slots
      : (profile?.contracts?.flatMap((c) => c.slots || []) || []);
    const uniqueSlots = [...new Map(slots.map((sl) => [`${sl.weekday}_${sl.time}`, sl])).values()]
      .sort((a, b) => a.weekday - b.weekday || niceTime(a.time).localeCompare(niceTime(b.time)));

    // Progress metrics (strictly matches student profile counts)
    const total = Number(s.total) || profile?.contracts?.reduce((n, c) => n + Number(c.total || 0), 0) || 0;
    const done = Number(s.done) || profile?.contracts?.reduce((n, c) => n + (c.lessons || []).filter((l) => l.status === 'completed' || l.status === 'absent_consumed').length + Number(c.lessons_done_before || 0), 0) || 0;
    const remaining = Math.max(0, total - done);
    const progressPercent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

    // D67: Lista real das aulas pendentes de reagendamento (não apenas o total)
    const pendingFromProfile = (profile?.contracts || [])
      .flatMap((c) => (c.lessons || []).map((l) => ({ ...l, lesson_number: l.lesson_number ?? l.number })))
      .filter((l) => l.status === 'needs_reschedule');
    const pendingFromSnap = getSnapshot().lessons.filter(
      (l) => l.status === 'needs_reschedule' &&
        (l.student_id === state.studentId || l.student2_id === state.studentId || (s.contract_id && l.contract_id === s.contract_id))
    );
    const pendingLessons = pendingFromProfile.length ? pendingFromProfile : pendingFromSnap;
    const pending = pendingLessons.length || Number(s.pending) || 0;

    // Next 3 lessons
    const allStudentLessons = getSnapshot().lessons.filter(
      (l) => (l.student_id === state.studentId || l.student2_id === state.studentId || (s.contract_id && l.contract_id === s.contract_id)) &&
        l.status !== 'cancelled' &&
        l.date >= today()
    ).sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || ''));
    const next3 = allStudentLessons.slice(0, 3);

    // Note: STRICTLY NO monetary values and NO WhatsApp / Call buttons in this calendar side panel!
    return `
      <aside class="cc-student-drawer" aria-label="Painel lateral do aluno">
        <div class="cc-drawer-head">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
            <h3>${safe(sName)}</h3>
            <button type="button" class="btn mini ghost" data-action="calV9ClearStudent" title="Fechar painel do aluno" style="font-size:16px;padding:2px 6px;line-height:1;">✕</button>
          </div>
          <div class="cc-drawer-meta">
            <span class="pill pill-light">${safe(sCourse)}</span>
            ${(s.kind === 'dupla' || profile?.contracts?.some((c) => c.kind === 'dupla')) ? '<span class="pill pill-signed" style="font-size:11px;">dupla</span>' : ''}
            <span>· Professor: <strong>${safe(teacherName(sTeacher))}</strong></span>
          </div>
        </div>

        <!-- Horários Habituais -->
        <div class="cc-drawer-section">
          <span class="cc-drawer-label">Horários semanais habituais</span>
          <div class="cc-drawer-slots">
            ${uniqueSlots.length ? uniqueSlots.map((sl) => `
              <span class="cc-drawer-slot-badge">${shortDays[sl.weekday]} às ${niceTime(sl.time)} (${Number(sl.duration || 60)}m)</span>
            `).join('') : '<span class="muted small">Sem horário fixo associado</span>'}
          </div>
        </div>

        <!-- Progresso de Aulas -->
        <div class="cc-drawer-section">
          <div class="cc-progress-labels">
            <span>Progresso do pacote</span>
            <span>${done} concluídas · ${remaining} restantes</span>
          </div>
          <div class="cc-progress-track">
            <div class="cc-progress-fill" style="width:${progressPercent}%"></div>
          </div>
        </div>

        <!-- D67: Lista de aulas a reagendar -->
        ${pending > 0 ? `
          <div class="cc-drawer-pending-box" style="flex-direction:column;align-items:stretch;gap:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
              <span>⚠️ <strong>${pending}</strong> aula(s) a reagendar</span>
              <button type="button" class="btn mini light" data-action="calV9OpenStudentReschedule" data-id="${safeAttr(s.student_id || state.studentId)}">Ver todas</button>
            </div>
            ${pendingLessons.length ? `
              <div class="cc-drawer-pending-list" style="display:flex;flex-direction:column;gap:6px;">
                ${pendingLessons.slice(0, 5).map((pl) => `
                  <div class="cc-drawer-pending-item" style="display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:12px;background:rgba(255,255,255,0.65);padding:6px 8px;border-radius:6px;">
                    <div>
                      <strong>Aula #${safe(pl.lesson_number || '?')}</strong>
                      <small style="display:block;color:var(--cc-muted);">Original: ${pl.original_date ? dateBR(pl.original_date) : 'Pendente'}${pl.original_time ? ' às ' + safe(niceTime(pl.original_time)) : ''}</small>
                    </div>
                    <button type="button" class="btn mini light" data-action="calReschedule" data-id="${safeAttr(pl.id)}">Reagendar</button>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>
        ` : ''}

        <!-- Próximas 3 Aulas -->
        <div class="cc-drawer-section">
          <span class="cc-drawer-label">Próximas aulas (${next3.length})</span>
          <div class="cc-drawer-next-list">
            ${next3.length ? next3.map((l) => `
              <div class="cc-drawer-lesson-item">
                <div class="cc-drawer-lesson-main">
                  <strong>${dateBR(l.date)} (${shortDays[parse(l.date).getDay()]}) · ${safe(niceTime(l.time))}</strong>
                  <small>Aula ${l.lesson_number}/${safe(l.total || '?')} · ${safe(textStatus(l.status))}</small>
                </div>
                <button type="button" class="btn mini ghost" data-action="calLesson" data-id="${l.id}">Ver</button>
              </div>
            `).join('') : '<span class="muted small">Nenhuma próxima aula agendada.</span>'}
          </div>
        </div>

        <!-- Link do Aluno + Abrir Perfil Completo -->
        <div style="margin-top:auto;padding-top:8px;display:flex;flex-direction:column;gap:8px;">
          ${(() => {
            const targetId = s.student_id || state.studentId;
            const duoId = s.student2_id && s.student2_id !== targetId ? s.student2_id : '';
            const duoParts = duoId && String(sName || '').includes(' & ') ? String(sName).split(' & ') : [sName, ''];
            const name1 = duoParts[0] || sName;
            const name2 = duoParts[1] || profile?.contracts?.find((c) => c.partner_id === duoId)?.partner_name || '';
            return `<button type="button" class="btn light block" data-action="calOpenStudentPortalModal" data-id="${safeAttr(targetId)}" data-name="${safeAttr(name1)}"${duoId ? ` data-duo-id="${safeAttr(duoId)}" data-duo-name="${safeAttr(name2)}"` : ''}>
              🔗 Link do aluno
            </button>`;
          })()}
          <button type="button" class="btn light block cc-drawer-open-btn" data-action="calV9OpenFullProfile" data-id="${safeAttr(s.student_id || state.studentId)}">
            Abrir perfil completo →
          </button>
        </div>
      </aside>
    `;
  }

  // D54: Agrupa aulas/entrevistas sobrepostas em colunas lado a lado (máx. 3 + "+N")
  function layoutDayEvents(rawEvents) {
    const events = rawEvents
      .map((ev) => {
        const startMin = asMinutes(ev.item.time);
        if (startMin == null) return null;
        const dur = Number(ev.item.duration || (ev.kind === 'interview' ? 30 : 60));
        return { ...ev, startMin, endMin: startMin + Math.max(15, dur) };
      })
      .filter(Boolean)
      .sort((a, b) => a.startMin - b.startMin || (b.endMin - b.startMin) - (a.endMin - a.startMin));

    const clusters = [];
    let current = [];
    let clusterEnd = -1;
    for (const ev of events) {
      if (!current.length || ev.startMin < clusterEnd) {
        current.push(ev);
        clusterEnd = Math.max(clusterEnd, ev.endMin);
      } else {
        clusters.push(current);
        current = [ev];
        clusterEnd = ev.endMin;
      }
    }
    if (current.length) clusters.push(current);

    const visible = [];
    const overflows = [];

    for (const cluster of clusters) {
      const colEnds = [];
      for (const ev of cluster) {
        let col = colEnds.findIndex((end) => end <= ev.startMin);
        if (col === -1) {
          col = colEnds.length;
          colEnds.push(ev.endMin);
        } else {
          colEnds[col] = ev.endMin;
        }
        ev.col = col;
      }
      const totalCols = colEnds.length;
      const shownCols = Math.min(totalCols, 3);
      const hidden = [];
      for (const ev of cluster) {
        if (ev.col < 3) {
          ev.displayCols = shownCols;
          visible.push(ev);
        } else {
          hidden.push(ev);
        }
      }
      if (hidden.length > 0) {
        overflows.push({
          count: hidden.length,
          startMin: hidden[0].startMin,
          hidden
        });
      }
    }

    return { visible, overflows };
  }

  // --- Week View ---
  function renderWeekView() {
    const s = startOfWeek(state.selected);
    const weekDates = Array.from({ length: 7 }, (_, i) => shift(s, i));
    const teacher = selectedTeacher();

    // Determine vertical time bounds
    const weekLessons = getSnapshot().lessons.filter((l) => weekDates.includes(l.date) && (!teacher || l.teacher_id === teacher) && l.status !== 'cancelled' &&
      (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id)));
    const weekSlots = getSnapshot().slots.filter((sl) => sl.active && (!teacher || sl.teacher_id === teacher));

    let minHour = 7;
    let maxHour = 20;

    weekLessons.forEach((l) => {
      const m = asMinutes(l.time);
      if (m != null) {
        minHour = Math.min(minHour, Math.floor(m / 60));
        maxHour = Math.max(maxHour, Math.ceil((m + Number(l.duration || 60)) / 60));
      }
    });

    weekSlots.forEach((sl) => {
      const m = asMinutes(sl.time);
      if (m != null) {
        minHour = Math.min(minHour, Math.floor(m / 60));
        maxHour = Math.max(maxHour, Math.ceil((m + Number(sl.duration || 60)) / 60));
      }
    });

    minHour = Math.max(0, Math.min(7, minHour));
    maxHour = Math.min(24, Math.max(20, maxHour));

    const hours = Array.from({ length: maxHour - minHour }, (_, i) => minHour + i);
    const totalMinutes = (maxHour - minHour) * 60;
    const min = minHour * 60;
    const bodyHeightPx = Math.max(540, hours.length * 60);

    // D67: Linha do agora em America/Sao_Paulo (não fuso local da máquina)
    const nowMinutes = nowSaoPauloMinutes();
    const nowTopPercent = nowMinutes >= min && nowMinutes <= maxHour * 60
      ? ((nowMinutes - min) / totalMinutes) * 100
      : null;

    // Separate full day blocks from partial blocks
    const fullBlocks = weekDates.map((d) => blocksFor(d, teacher).filter(isFullDayBlock));
    const hasAnyFullBlock = fullBlocks.some((bList) => bList.length > 0);

    // D62: Pausas só aparecem na Semana quando em modo aluno (não na Semana geral)
    const weekPauses = state.studentId
      ? weekDates.map((d) => pausesFor(d, teacher, state.studentId))
      : weekDates.map(() => []);
    const hasAnyPause = weekPauses.some((pList) => pList.length > 0);

    const slotPool = teacher ? getSnapshot().slots.filter((x) => x.active && x.teacher_id === teacher) : [];

    return `
      <div class="cc-week-grid">
        <!-- Week Header -->
        <div class="cc-week-head">
          <div class="cc-week-head-spacer"></div>
          ${weekDates.map((d) => {
            const dt = parse(d);
            const isToday = d === today();
            return `
              <div class="cc-week-day-title ${isToday ? 'is-today' : ''}" data-action="calV9OpenDayMenu" data-date="${d}" title="Clique para abrir opções do dia">
                <b>${shortDays[dt.getDay()]}</b>
                <span>${dt.getDate()}</span>
              </div>
            `;
          }).join('')}
        </div>

        <!-- Full Day Blocks (if any) -->
        ${hasAnyFullBlock ? `
          <div class="cc-week-allday-row">
            <div class="cc-week-allday-label">Dia todo</div>
            ${fullBlocks.map((bList) => `
              <div class="cc-week-allday-cell">
                ${bList.map((b) => `<div class="cc-block-banner" data-action="calBlockDetail" data-id="${b.id}">${safe(b.reason)}</div>`).join('')}
              </div>
            `).join('')}
          </div>
        ` : ''}

        <!-- Student Pauses (only in student mode — D62) -->
        ${hasAnyPause ? `
          <div class="cc-week-allday-row cc-pause-row">
            <div class="cc-week-allday-label">Pausas</div>
            ${weekPauses.map((pList) => `
              <div class="cc-week-allday-cell">
                ${pList.map((p) => `<div class="cc-pause-banner" data-action="calPauseDetail" data-id="${p.id}">⏸ ${safe(p.student_name)}: ${safe(p.reason)}</div>`).join('')}
              </div>
            `).join('')}
          </div>
        ` : ''}

        <!-- Week Body with Timelines (D54: classes alinhadas ao CSS + cálculo em minutos) -->
        <div class="cc-week-body" style="height:${bodyHeightPx}px;" data-min-minutes="${min}" data-total-minutes="${totalMinutes}">
          <div class="cc-week-time-col">
            ${hours.map((h) => {
              const topPct = ((h * 60 - min) / totalMinutes) * 100;
              return `<div class="cc-time-label" style="top:${topPct}%;">${String(h).padStart(2, '0')}:00</div>`;
            }).join('')}
          </div>

          ${weekDates.map((d) => {
            const lessons = sessionsFor(d, teacher);
            const interviews = interviewsFor(d, teacher);
            const blocks = blocksFor(d, teacher);
            const partialBlocks = blocks.filter((b) => !isFullDayBlock(b));
            const isToday = d === today();

            // Free slots in dashed outline
            const datedSlots = slotPool.filter(
              (s) => (s.slot_date === d || (s.slot_date === null && parse(d).getDay() === s.weekday)) &&
                !lessons.some((l) => l.teacher_id === s.teacher_id && asMinutes(l.time) < asMinutes(s.time) + Number(s.duration || 60) && asMinutes(s.time) < asMinutes(l.time) + Number(l.duration || 60))
            );

            // D54: Agrupar aulas e entrevistas lado a lado
            const { visible: layoutEvents, overflows } = layoutDayEvents([
              ...lessons.map((l) => ({ kind: 'lesson', item: l })),
              ...interviews.map((iv) => ({ kind: 'interview', item: iv }))
            ]);

            return `
              <div class="cc-week-col" data-date="${d}" data-min-minutes="${min}" data-total-minutes="${totalMinutes}">
                ${hours.map((h) => `<div class="cc-hour-line" style="top:${((h * 60 - min) / totalMinutes) * 100}%"></div>`).join('')}

                ${isToday && nowTopPercent != null ? `<div class="cc-now-indicator" style="top:${nowTopPercent}%" title="Agora (horário de Brasília)"></div>` : ''}

                <!-- Partial Block Bands -->
                ${partialBlocks.map((b) => {
                  const sTime = asMinutes(b.start_time);
                  const eTime = asMinutes(b.end_time);
                  if (sTime == null || eTime == null) return '';
                  const top = ((sTime - min) / totalMinutes) * 100;
                  const height = Math.max(3, ((eTime - sTime) / totalMinutes) * 100);
                  return `<div class="cc-block-banner" style="position:absolute;top:${top}%;height:${height}%;left:2px;right:2px;z-index:3;" data-action="calBlockDetail" data-id="${b.id}">${safe(b.reason)}</div>`;
                }).join('')}

                <!-- Free Available Slots -->
                ${teacher && !state.studentId ? datedSlots.map((s) => {
                  const sTime = asMinutes(s.time);
                  if (sTime == null) return '';
                  const top = ((sTime - min) / totalMinutes) * 100;
                  const height = Math.max(4, (Number(s.duration || 60) / totalMinutes) * 100);
                  return `<div class="cc-free-slot" style="top:${top}%;height:${height}%;" data-action="calSlotDetails" data-id="${s.id}" data-date="${d}" data-time="${safeAttr(niceTime(s.time))}"><span>${safe(niceTime(s.time))} Livre</span></div>`;
                }).join('') : ''}

                <!-- Lessons & Interviews laid out side-by-side (D54 + D58 draggable) -->
                ${layoutEvents.map((ev) => {
                  const top = ((ev.startMin - min) / totalMinutes) * 100;
                  const height = Math.max(4.5, ((ev.endMin - ev.startMin) / totalMinutes) * 100);
                  const widthPct = 100 / ev.displayCols;
                  const leftPct = ev.col * widthPct;
                  const posStyle = `top:${top}%;height:${height}%;left:calc(${leftPct}% + 2px);width:calc(${widthPct}% - 4px);right:auto;`;

                  if (ev.kind === 'interview') {
                    const iv = ev.item;
                    return `
                      <button type="button" class="cc-card cc-status-interview" style="${posStyle}" data-action="calInterview" data-id="${iv.id}">
                        <strong>Entrevista · ${safe(iv.student_name)}</strong>
                        <span>${safe(niceTime(iv.time))} · ${Number(iv.duration || 30)} min</span>
                        <small>${iv.state === 'completed' ? 'Realizada' : 'Agendada'}</small>
                      </button>
                    `;
                  }
                  const l = ev.item;
                  const statusCls = `cc-status-${l.status}`;
                  const isMakeup = l.origin === 'makeup' || l.origin === 'after_end';
                  const isUnrecorded = l.status === 'scheduled' && l.date && l.date < today();
                  const canDrag = ['scheduled', 'reserved', 'needs_reschedule'].includes(l.status) && (!l.date || l.date >= today()) && (!teacherMode() || l.teacher_id === ui.teacherId);
                  return `
                    <button type="button"
                            class="cc-card ${statusCls} ${isUnrecorded ? 'is-unrecorded' : ''} ${canDrag ? 'is-draggable' : ''}"
                            style="${posStyle}"
                            data-action="calLesson"
                            data-id="${l.id}"
                            data-lesson-time="${safeAttr(niceTime(l.time))}"
                            data-teacher-id="${safeAttr(l.teacher_id || '')}"
                            ${canDrag ? 'draggable="true" title="Clique para detalhes ou arraste para reagendar"' : ''}>
                      <strong>${isMakeup ? '↺ ' : ''}${safe(l.student_name)} ${l.has_report ? '📖' : ''}</strong>
                      <span>${safe(niceTime(l.time))} · Aula ${l.lesson_number}/${safe(l.total || '?')}</span>
                      <small>${safe(textStatus(l.status))}${isUnrecorded ? ' · <span class="cc-unrecorded-badge">Falta registrar</span>' : ''}</small>
                    </button>
                  `;
                }).join('')}

                <!-- D54: Overflow "+N" quando houver mais de 3 aulas no mesmo horário -->
                ${overflows.map((ov) => {
                  const top = ((ov.startMin - min) / totalMinutes) * 100;
                  return `
                    <button type="button"
                            class="cc-overflow-badge"
                            style="top:${top}%;"
                            data-action="calV9OpenDayMenu"
                            data-date="${d}"
                            title="Ver mais ${ov.count} aula(s) neste horário">
                      +${ov.count}
                    </button>
                  `;
                }).join('')}
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  // --- Month View ---
  function renderMultiSelectBar() {
    const count = state.selectedDates.size;
    if (!state.multiSelectMode && count === 0) return '';
    const sorted = [...state.selectedDates].sort();
    const weekdayNamesShort = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
    const presentWeekdays = [...new Set(sorted.map((d) => parse(d).getDay()))].sort();

    return `
      <div class="cc-multiselect-bar" id="calV9MultiSelectBar">
        <div class="cc-multiselect-info">
          <strong>${count} ${count === 1 ? 'dia selecionado' : 'dias selecionados'}</strong>
          <small class="muted">${count === 0 ? 'Clique ou use Shift+clique nos dias do mês para selecionar um intervalo.' : `${dateBR(sorted[0])}${count > 1 ? ` até ${dateBR(sorted[sorted.length - 1])}` : ''}`}</small>
        </div>
        ${count > 1 && presentWeekdays.length > 1 ? `
          <div class="cc-multiselect-weekdays">
            <span class="muted small">Filtrar:</span>
            ${presentWeekdays.map((wd) => `
              <button type="button" class="btn mini ghost" data-action="calV9FilterSelectedWeekday" data-weekday="${wd}">
                Só às ${weekdayNamesShort[wd]}
              </button>
            `).join('')}
          </div>
        ` : ''}
        <div class="cc-multiselect-actions">
          ${count > 0 ? `<button type="button" class="btn mini primary" data-action="calV9BatchBlockSelected">🔒 Bloquear ${count} dia(s)</button>` : ''}
          <button type="button" class="btn mini ghost" data-action="calV9ClearSelectedDates">Limpar seleção</button>
        </div>
      </div>
    `;
  }

  function renderMonthView() {
    const month = parse(state.selected);
    month.setDate(1);
    const firstDay = shift(iso(month), -month.getDay());
    const teacher = selectedTeacher();

    return `
      <div class="cc-month-wrap">
        ${renderMultiSelectBar()}
        <div class="cc-month-grid">
          ${shortDays.map((d, wdIdx) => `<div class="cc-month-head-col" data-action="calV9SelectWeekdayInMonth" data-weekday="${wdIdx}" title="Clique para selecionar todas as ${weekNames[wdIdx].toLowerCase()}s deste mês" style="cursor:pointer;">${d}</div>`).join('')}

          ${Array.from({ length: 42 }, (_, i) => {
            const d = shift(firstDay, i);
            const isOther = parse(d).getMonth() !== month.getMonth();
            const isToday = d === today();
            const isChosen = d === state.selected;
            const isMultiSelected = state.selectedDates.has(d);
            const lessons = sessionsFor(d, teacher);
            const interviews = interviewsFor(d, teacher);
            const blocks = blocksFor(d, teacher);
            // D62: Pausas só aparecem no Mês quando em modo aluno
            const pauses = state.studentId ? pausesFor(d, teacher, state.studentId) : [];
            const fullBlocked = blocks.some(isFullDayBlock);

            const displayPills = lessons.slice(0, 3);
            const moreCount = lessons.length - displayPills.length;

            return `
              <div class="cc-month-cell ${isOther ? 'is-other-month' : ''} ${isChosen ? 'is-chosen' : ''} ${isMultiSelected ? 'is-multi-selected' : ''} ${isToday ? 'is-today' : ''} ${fullBlocked ? 'is-blocked' : ''}" data-action="calV9MonthCellClick" data-date="${d}">
                <div class="cc-month-cell-header" data-action="calV9MonthCellClick" data-date="${d}">
                  <span class="cc-day-num">${parse(d).getDate()}</span>
                  <button type="button" class="cc-day-menu-btn" data-action="calV9OpenDayMenu" data-date="${d}" title="Ações do dia">+</button>
                  ${blocks.length ? `<span class="cc-month-block-badge" data-action="calBlockDetail" data-id="${blocks[0].id}" style="font-size:10px;color:var(--cc-block-text);font-weight:600;cursor:pointer;" title="${safe(blocks[0].reason)}">${safe(blocks[0].reason.length > 14 ? blocks[0].reason.slice(0, 13) + '…' : blocks[0].reason)}</span>` : ''}
                </div>

                ${pauses.map((p) => `
                  <span class="cc-pause-pill" data-action="calPauseDetail" data-id="${p.id}" title="Pausa: ${safe(p.student_name)} - ${safe(p.reason)}">
                    ⏸ ${safe(p.student_name)}
                  </span>
                `).join('')}

                ${displayPills.map((l) => {
                  const statusCls = `cc-status-${l.status}`;
                  const isUnrecorded = l.status === 'scheduled' && l.date && l.date < today();
                  const canDrag = ['scheduled', 'reserved', 'needs_reschedule'].includes(l.status) && (!l.date || l.date >= today()) && (!teacherMode() || l.teacher_id === ui.teacherId);
                  return `
                    <span class="cc-pill ${statusCls} ${isUnrecorded ? 'is-unrecorded' : ''} ${canDrag ? 'is-draggable' : ''}" data-action="calLesson" data-id="${l.id}" data-lesson-time="${safeAttr(niceTime(l.time))}" ${canDrag ? 'draggable="true"' : ''} title="${safe(niceTime(l.time))} ${safe(l.student_name)}${l.has_report ? ' (Com Class Report)' : ''}${isUnrecorded ? ' (Falta registrar)' : ''}">
                      ${safe(niceTime(l.time))} ${safe(l.student_name)}
                      ${l.has_report ? '<span class="cc-has-report-icon" title="Possui Class Report">📖</span>' : ''}
                      ${isUnrecorded ? '<span class="cc-unrecorded-badge" title="Falta registrar aula">!</span>' : ''}
                    </span>
                  `;
                }).join('')}

                ${moreCount > 0 ? `<span class="cc-pill-more" data-action="calV9OpenDayMenu" data-date="${d}">+${moreCount} mais</span>` : ''}

                <!-- Mobile Dots (shown on small screens) -->
                <div class="cc-month-dots">
                  ${lessons.slice(0, 4).map((l) => `<span class="cc-dot" style="background:${l.status === 'completed' ? 'var(--cc-completed-border)' : l.status === 'absent_consumed' ? 'var(--cc-absent-border)' : 'var(--cc-scheduled-border)'}"></span>`).join('')}
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <!-- Selected Day Details below Month Grid (desktop) -->
        <div class="cc-month-day-panel" style="background:var(--cc-bg);border:1px solid var(--cc-border);border-radius:10px;padding:16px;">
          ${v6.dayView ? v6.dayView() : ''}
        </div>
      </div>
    `;
  }

  // --- Year View (12 Mini-Months Grid) ---
  function getYearMonthsToRender() {
    if (state.studentId) {
      const c = state.studentProfile?.contracts?.[0] || {};
      const cStart = c.start || c.terms?.start_date;
      const cEnd = c.contract_end || c.terms?.end_date;
      if (cStart && cEnd) {
        const sDate = parse(cStart);
        const eDate = parse(cEnd);
        let cur = new Date(sDate.getFullYear(), sDate.getMonth(), 1);
        const endM = new Date(eDate.getFullYear(), eDate.getMonth(), 1);
        const months = [];
        while (cur <= endM && months.length < 24) {
          months.push({ year: cur.getFullYear(), month: cur.getMonth() });
          cur = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
        }
        if (months.length) return months;
      }
    }
    const yr = parse(state.selected).getFullYear();
    return Array.from({ length: 12 }, (_, i) => ({ year: yr, month: i }));
  }

  function renderYearView() {
    const yr = parse(state.selected).getFullYear();
    const t = selectedTeacher();
    const cacheKey = `${school()}_${yr}_${t || 'all'}_${state.studentId || 'all'}`;
    const yearError = state.yearErrors[cacheKey];
    const yearData = state.yearCache[cacheKey] || {};
    const months = getYearMonthsToRender();

    // D59: Se calendar_year_summary falhou, exibe erro explícito com botão "Tentar de novo" (sem loop)
    const errorBanner = yearError ? `
      <div class="cc-year-error-banner" role="alert" style="margin-bottom:14px;padding:12px 14px;border-radius:8px;border:1px solid #fecaca;background:#fef2f2;color:#991b1b;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
        <span>⚠️ Não foi possível carregar o resumo anual: ${safe(yearError)}</span>
        <button type="button" class="btn mini primary" data-action="calV9RetryYear">Tentar de novo</button>
      </div>
    ` : '';

    return `
      ${errorBanner}
      <div class="cc-year-grid">
        ${months.map(({ year, month: mIdx }) => {
          const firstOfMonth = new Date(year, mIdx, 1);
          const daysInMonth = new Date(year, mIdx + 1, 0).getDate();
          const startDayOfWeek = firstOfMonth.getDay(); // 0 = Domingo

          return `
            <div class="cc-mini-month">
              <div class="cc-mini-month-head" data-action="calV9OpenMonth" data-month="${year}-${String(mIdx + 1).padStart(2, '0')}-01">
                ${monthNames[mIdx]} ${months.some((m) => m.year !== months[0].year) ? `<small style="font-size:11px;color:var(--cc-muted)">${year}</small>` : ''}
              </div>
              <div class="cc-mini-weekdays">
                ${shortDays.map((sd) => `<span>${sd[0]}</span>`).join('')}
              </div>
              <div class="cc-mini-days">
                ${Array.from({ length: startDayOfWeek }, () => `<div class="cc-mini-day is-empty"></div>`).join('')}

                ${Array.from({ length: daysInMonth }, (_, dIdx) => {
                  const day = dIdx + 1;
                  const dateStr = `${year}-${String(mIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                  const isToday = dateStr === today();
                  const info = yearData[dateStr];

                  let domCls = '';
                  let tooltip = dateBR(dateStr);
                  let hasMultiple = false;

                  if (info) {
                    if (info.blocked_full) {
                      domCls = 'cc-dom-blocked';
                      tooltip += ` · Bloqueio: ${info.block_reason || 'Recesso'}`;
                    } else if (info.absent > 0) {
                      domCls = 'cc-dom-absent';
                      tooltip += ` · ${info.lessons} aula(s), ${info.absent} falta(s)`;
                    } else if (info.pending > 0) {
                      domCls = 'cc-dom-pending';
                      tooltip += ` · ${info.lessons} aula(s), ${info.pending} a reagendar`;
                    } else if (info.completed > 0 && info.completed === info.lessons) {
                      domCls = 'cc-dom-completed';
                      tooltip += ` · ${info.completed} aula(s) realizada(s)`;
                    } else if (info.lessons > 0) {
                      domCls = 'cc-dom-scheduled';
                      tooltip += ` · ${info.lessons} aula(s) agendada(s)`;
                    }
                    if (info.lessons > 1) hasMultiple = true;
                  } else if (state.studentId) {
                    const dayLessons = (state.studentProfile?.contracts?.length
                      ? state.studentProfile.contracts.flatMap((c) => c.lessons || [])
                      : getSnapshot().lessons
                    ).filter((l) => l.date === dateStr && l.status !== 'cancelled' && (l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id)));
                    const blocks = blocksFor(dateStr);
                    const fullBlocked = blocks.some(isFullDayBlock);
                    if (fullBlocked) {
                      domCls = 'cc-dom-blocked';
                      tooltip += ` · Bloqueio: ${blocks[0]?.reason || 'Recesso'}`;
                    } else if (dayLessons.some((l) => l.status === 'absent_consumed')) {
                      domCls = 'cc-dom-absent';
                      tooltip += ` · Falta consumida`;
                    } else if (dayLessons.some((l) => l.status === 'needs_reschedule')) {
                      domCls = 'cc-dom-pending';
                      tooltip += ` · Aula a reagendar`;
                    } else if (dayLessons.some((l) => l.origin === 'makeup' || l.origin === 'after_end')) {
                      domCls = 'cc-dom-makeup';
                      tooltip += ` · Reposição`;
                    } else if (dayLessons.length && dayLessons.every((l) => l.status === 'completed')) {
                      domCls = 'cc-dom-completed';
                      tooltip += ` · ${dayLessons.length} aula(s) realizada(s)`;
                    } else if (dayLessons.length) {
                      domCls = 'cc-dom-scheduled';
                      tooltip += ` · ${dayLessons.length} aula(s) agendada(s)`;
                    }
                    if (dayLessons.length > 1) hasMultiple = true;
                  }

                  return `
                    <div class="cc-mini-day ${domCls} ${isToday ? 'is-today' : ''}" data-action="calV9SelectDay" data-date="${dateStr}" title="${safe(tooltip)}">
                      ${day}
                      ${hasMultiple ? '<span class="cc-mini-dot"></span>' : ''}
                    </div>
                  `;
                }).join('')}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  // --- Day View ---
  function renderDayView() {
    const d = state.selected || today();
    const teacher = selectedTeacher();
    const dayLessons = sessionsFor(d, teacher);
    // D62: Pausas só aparecem no Dia quando em modo aluno
    const pauses = state.studentId ? pausesFor(d, teacher, state.studentId) : [];
    const isPastDay = d < today();
    const canPauseContext = !!state.studentId || dayLessons.length > 0;

    return `
      <div style="background:var(--cc-bg);border:1px solid var(--cc-border);border-radius:10px;padding:20px;">
        <div class="cc-day-actions-bar">
          ${isPastDay && teacherMode() ? `
            <button type="button" class="btn mini light" disabled title="Bloqueio em data passada não disponível para professor">🔒 Bloquear (passado)</button>
          ` : `
            <button type="button" class="btn mini light" data-action="calDayMenuNewBlock" data-date="${d}">${v6.iconSvg ? v6.iconSvg('lock', 14) : '🔒'} ${isPastDay ? '+ Bloqueio histórico' : '+ Novo bloqueio'}</button>
          `}
          ${canPauseContext ? `<button type="button" class="btn mini light" data-action="calDayMenuNewPause" data-date="${d}">⏸ + Pausa do aluno</button>` : ''}
          ${!isPastDay ? `<button type="button" class="btn mini light" data-action="calDayMenuNewOneOff" data-date="${d}">+ Horário avulso</button>` : ''}
        </div>

        ${pauses.map((p) => `
          <div class="cc-pause-alert-card">
            <div class="cc-pause-alert-info">
              <strong>⏸ Aluno em pausa: ${safe(p.student_name)}</strong>
              <small>${safe(p.reason)} · De ${dateBR(p.from)} a ${dateBR(p.to)} (${p.affected_count || 0} aula(s) afetada(s))</small>
            </div>
            <button type="button" class="btn mini light" data-action="calPauseDetail" data-id="${p.id}">Ver detalhes</button>
          </div>
        `).join('')}

        ${v6.dayView ? v6.dayView() : '<p class="muted">Nenhuma aula para o dia selecionado.</p>'}
      </div>
    `;
  }

  // --- Legend Bar and Modal ---
  function renderLegendBar() {
    return `
      <footer class="cc-legend-bar" aria-label="Legenda de status">
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-scheduled-bg);border-color:var(--cc-scheduled-border);"></span> Agendada</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-completed-bg);border-color:var(--cc-completed-border);"></span> Realizada</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-absent-bg);border-color:var(--cc-absent-border);"></span> Falta (consumida)</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-pending-bg);border-color:var(--cc-pending-border);"></span> A reagendar</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-makeup-bg);border-color:var(--cc-makeup-border);"></span> Reposição</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-pause-bg);border-color:var(--cc-pause-border);"></span> Pausa do aluno</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-block-stripe);border-color:var(--cc-border);"></span> Bloqueio/Recesso</span>
        <span class="cc-legend-item"><span style="font-size:12px;">📖</span> Class Report</span>
        <span class="cc-legend-item"><span class="cc-unrecorded-badge">!</span> Sem registro</span>
      </footer>
    `;
  }

  function renderLegendModal() {
    return `
      <div class="cc-popover-overlay" data-action="calV9CloseLegend">
        <div class="cc-popover-card" onclick="event.stopPropagation()">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
            <h3 style="margin:0;font-size:16px;">Legenda do Calendário</h3>
            <button type="button" class="btn mini ghost" data-action="calV9CloseLegend">✕</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;font-size:13px;">
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-scheduled-bg);border-color:var(--cc-scheduled-border);width:20px;height:20px;"></span>
              <div><strong>Agendada</strong>: aula regular prevista na grade.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-completed-bg);border-color:var(--cc-completed-border);width:20px;height:20px;"></span>
              <div><strong>Realizada</strong>: aula dada pelo professor e confirmada.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-absent-bg);border-color:var(--cc-absent-border);width:20px;height:20px;"></span>
              <div><strong>Falta</strong>: ausência do aluno (aula debitada).</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-pending-bg);border-color:var(--cc-pending-border);width:20px;height:20px;"></span>
              <div><strong>A reagendar</strong>: aula pendente de nova data.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-makeup-bg);border-color:var(--cc-makeup-border);width:20px;height:20px;"></span>
              <div><strong>Reposição</strong>: aula compensatória de falta ou cancelamento.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-pause-bg);border-color:var(--cc-pause-border);width:20px;height:20px;"></span>
              <div><strong>Pausa do aluno</strong>: período de ausência que empurra as aulas para o fim do pacote sem custo.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-block-stripe);border-color:var(--cc-border);width:20px;height:20px;"></span>
              <div><strong>Bloqueio/Recesso</strong>: indisponibilidade da escola ou professor.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span style="font-size:16px;">📖</span>
              <div><strong>Class Report</strong>: diário pedagógico registrado com conteúdo, lição e recados.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-unrecorded-badge" style="font-size:12px;padding:2px 6px;">!</span>
              <div><strong>Sem registro</strong>: aula passada que ainda não teve presença ou Class Report registrado.</div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // --- Student Profile Calendar View (Used inside Student Profile Accordion) ---
  function studentProfileCalendarView(profile, tab = 'month', selectedDate = null) {
    if (!profile) return '';
    const contracts = profile.contracts || [];
    const allLessons = contracts.flatMap((c) => (c.lessons || []).map((l) => ({ ...l, contract: c }))).filter((l) => l.status !== 'cancelled');
    const selDate = selectedDate || state.selected || today();

    if (tab === 'year') {
      // Contract package months
      const cStart = contracts[0]?.start || contracts[0]?.terms?.start_date;
      const cEnd = contracts[0]?.contract_end || contracts[0]?.terms?.end_date;
      let months = [];
      if (cStart && cEnd) {
        const sDate = parse(cStart);
        const eDate = parse(cEnd);
        let cur = new Date(sDate.getFullYear(), sDate.getMonth(), 1);
        const endM = new Date(eDate.getFullYear(), eDate.getMonth(), 1);
        while (cur <= endM && months.length < 24) {
          months.push({ year: cur.getFullYear(), month: cur.getMonth() });
          cur = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
        }
      }
      if (!months.length) {
        const yr = parse(selDate).getFullYear();
        months = Array.from({ length: 12 }, (_, i) => ({ year: yr, month: i }));
      }

      return `
        <div class="cc-year-grid" style="margin-top:10px;">
          ${months.map(({ year, month: mIdx }) => {
            const firstOfMonth = new Date(year, mIdx, 1);
            const daysInMonth = new Date(year, mIdx + 1, 0).getDate();
            const startDayOfWeek = firstOfMonth.getDay();

            return `
              <div class="cc-mini-month">
                <div class="cc-mini-month-head" data-action="calProfileCalSelectMonth" data-month="${year}-${String(mIdx + 1).padStart(2, '0')}-01" style="cursor:pointer;" title="Ver mês">
                  ${monthNames[mIdx]} ${months.some((m) => m.year !== months[0].year) ? `<small style="font-size:11px;color:var(--cc-muted)">${year}</small>` : ''}
                </div>
                <div class="cc-mini-weekdays">
                  ${shortDays.map((sd) => `<span>${sd[0]}</span>`).join('')}
                </div>
                <div class="cc-mini-days">
                  ${Array.from({ length: startDayOfWeek }, () => `<div class="cc-mini-day is-empty"></div>`).join('')}
                  ${Array.from({ length: daysInMonth }, (_, dIdx) => {
                    const day = dIdx + 1;
                    const dateStr = `${year}-${String(mIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                    const isToday = dateStr === today();
                    const dayLessons = allLessons.filter((l) => l.date === dateStr);
                    const blocks = blocksFor(dateStr);
                    const fullBlocked = blocks.some(isFullDayBlock);

                    let domCls = '';
                    let tooltip = dateBR(dateStr);
                    if (fullBlocked) {
                      domCls = 'cc-dom-blocked';
                      tooltip += ` · Bloqueio: ${blocks[0]?.reason || 'Recesso'}`;
                    } else if (dayLessons.some((l) => l.status === 'absent_consumed')) {
                      domCls = 'cc-dom-absent';
                      tooltip += ` · Falta consumida`;
                    } else if (dayLessons.some((l) => l.status === 'needs_reschedule')) {
                      domCls = 'cc-dom-pending';
                      tooltip += ` · Aula a reagendar`;
                    } else if (dayLessons.some((l) => l.origin === 'makeup' || l.origin === 'after_end')) {
                      domCls = 'cc-dom-makeup';
                      tooltip += ` · Reposição`;
                    } else if (dayLessons.length && dayLessons.every((l) => l.status === 'completed')) {
                      domCls = 'cc-dom-completed';
                      tooltip += ` · ${dayLessons.length} aula(s) realizada(s)`;
                    } else if (dayLessons.length) {
                      domCls = 'cc-dom-scheduled';
                      tooltip += ` · ${dayLessons.length} aula(s) agendada(s)`;
                    }

                    return `
                      <div class="cc-mini-day ${domCls} ${isToday ? 'is-today' : ''}" data-action="calProfileCalSelectDay" data-date="${dateStr}" title="${safe(tooltip)}">
                        ${day}
                        ${dayLessons.length > 1 ? '<span class="cc-mini-dot"></span>' : ''}
                      </div>
                    `;
                  }).join('')}
                </div>
              </div>
            `;
          }).join('')}
        </div>
        ${renderLegendBar()}
      `;
    }

    // Default: Month view
    const month = parse(selDate);
    month.setDate(1);
    const firstDay = shift(iso(month), -month.getDay());

    return `
      <div class="cc-month-wrap" style="margin-top:10px;">
        <div class="cc-month-grid">
          ${shortDays.map((d) => `<div class="cc-month-head-col">${d}</div>`).join('')}

          ${Array.from({ length: 42 }, (_, i) => {
            const d = shift(firstDay, i);
            const isOther = parse(d).getMonth() !== month.getMonth();
            const isToday = d === today();
            const isChosen = d === selDate;
            const dayLessons = allLessons.filter((l) => l.date === d);
            const blocks = blocksFor(d);
            const pauses = pausesFor(d, null, profile.id);
            const fullBlocked = blocks.some(isFullDayBlock);

            const displayPills = dayLessons.slice(0, 3);
            const moreCount = dayLessons.length - displayPills.length;

            return `
              <div class="cc-month-cell ${isOther ? 'is-other-month' : ''} ${isChosen ? 'is-chosen' : ''} ${isToday ? 'is-today' : ''} ${fullBlocked ? 'is-blocked' : ''}">
                <div class="cc-month-cell-header" data-action="calProfileCalSelectDay" data-date="${d}">
                  <span class="cc-day-num">${parse(d).getDate()}</span>
                  <button type="button" class="cc-day-menu-btn" data-action="calV9OpenDayMenu" data-date="${d}" title="Ações do dia (+ Bloqueio, + Pausa)">+</button>
                  ${blocks.length ? `<span style="font-size:10px;color:var(--cc-block-text);font-weight:600;" title="${safe(blocks[0].reason)}">${safe(blocks[0].reason.slice(0, 8))}</span>` : ''}
                </div>

                ${pauses.map((p) => `
                  <span class="cc-pause-pill" data-action="calPauseDetail" data-id="${p.id}" title="Pausa: ${safe(p.reason)}">
                    ⏸ Pausa (${safe(p.reason)})
                  </span>
                `).join('')}

                ${displayPills.map((l) => {
                  const statusCls = `cc-status-${l.status}`;
                  return `
                    <span class="cc-pill ${statusCls}" data-action="calLesson" data-id="${l.id}" title="${safe(niceTime(l.time))} Aula #${l.number || ''}${l.has_report ? ' (Com Class Report)' : ''}">
                      ${safe(niceTime(l.time))} Aula #${l.number || ''} ${l.has_report ? '📖' : ''}
                    </span>
                  `;
                }).join('')}

                ${moreCount > 0 ? `<span class="cc-pill-more">+${moreCount} mais</span>` : ''}

                <div class="cc-month-dots">
                  ${dayLessons.slice(0, 4).map((l) => `<span class="cc-dot" style="background:${l.status === 'completed' ? 'var(--cc-completed-border)' : l.status === 'absent_consumed' ? 'var(--cc-absent-border)' : 'var(--cc-scheduled-border)'}"></span>`).join('')}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
      ${renderLegendBar()}
    `;
  }

  // D58 (3.6): Arrastar e soltar aula para reagendar — usa a MESMA RPC calendar_reschedule do modal
  async function dropLessonTo(lessonId, targetDate, targetTime) {
    if (!lessonId || !targetDate || !targetTime) return;
    const l = getSnapshot().lessons.find((x) => x.id === lessonId);
    if (!l) {
      toast('Aula não encontrada para reagendar.', true);
      return;
    }
    if (!['scheduled', 'reserved', 'needs_reschedule'].includes(l.status)) {
      toast('Apenas aulas agendadas, reservadas ou pendentes podem ser reagendadas.', true);
      return;
    }
    if (teacherMode() && l.teacher_id !== ui.teacherId) {
      toast('Você só pode reagendar aulas da sua própria agenda.', true);
      return;
    }
    if (targetDate < today()) {
      toast('Escolha uma data atual ou futura para reagendar a aula.', true);
      return;
    }
    if (l.date === targetDate && niceTime(l.time) === niceTime(targetTime)) {
      return;
    }
    const cleanTime = niceTime(targetTime);
    const msg = `Reagendar a aula #${l.lesson_number} de ${l.student_name} (${l.date ? dateBR(l.date) + ' às ' + niceTime(l.time) : 'pendente'}) para ${dateBR(targetDate)} às ${cleanTime}?`;
    const ok = typeof window !== 'undefined' && typeof window.campanellaConfirm === 'function'
      ? await window.campanellaConfirm(msg, 'Confirmar reagendamento por arrastar', 'Confirmar reagendamento')
      : window.confirm(msg);
    if (!ok) return;

    try {
      const { error } = await sb.rpc('calendar_reschedule', {
        p_lesson: lessonId,
        p_date: targetDate,
        p_time: cleanTime,
        p_note: 'Reagendada no calendário'
      });
      if (error) throw error;
      toast(`Aula reagendada para ${dateBR(targetDate)} às ${cleanTime}.`);
      if (v6.reload) await v6.reload();
      else rerender();
    } catch (err) {
      toast(err?.message || 'Não foi possível reagendar para este horário.', true);
    }
  }

  // D58 (3.2): Agrupa datas selecionadas em intervalos contíguos e abre prévia antes de bloquear em lote
  function groupConsecutiveDates(sortedDates) {
    if (!sortedDates.length) return [];
    const ranges = [];
    let start = sortedDates[0];
    let prev = sortedDates[0];
    for (let i = 1; i < sortedDates.length; i++) {
      const d = sortedDates[i];
      if (shift(prev, 1) === d) {
        prev = d;
      } else {
        ranges.push({ from: start, to: prev });
        start = d;
        prev = d;
      }
    }
    ranges.push({ from: start, to: prev });
    return ranges;
  }

  async function openBatchBlockPreviewModal() {
    const sorted = [...state.selectedDates].sort();
    if (!sorted.length) {
      toast('Selecione ao menos um dia no calendário.');
      return;
    }
    if (teacherMode() && sorted.some((d) => d < today())) {
      toast('Professor não pode bloquear datas passadas. Remova dias passados da seleção.', true);
      return;
    }
    const ranges = groupConsecutiveDates(sorted);
    const teacher = teacherMode() ? ui.teacherId : selectedTeacher();
    let totalImpact = 0;
    try {
      for (const rg of ranges) {
        const { data: imp, error } = await sb.rpc('calendar_block_impact', {
          p_school: school(),
          p_teacher: teacher || null,
          p_from: rg.from,
          p_to: rg.to,
          p_start: null,
          p_end: null
        });
        if (error) throw error;
        const c = typeof imp === 'object' && imp !== null ? (imp.count ?? imp.impact ?? 0) : Number(imp || 0);
        totalImpact += Number(c || 0);
      }
    } catch (err) {
      toast(err?.message || 'Erro ao calcular impacto do bloqueio em lote.', true);
      return;
    }

    const teacherLabel = teacher ? teacherName(teacher) : 'Toda a escola';
    showModal(`
      <div class="eyebrow">Bloqueio em lote · Prévia</div>
      <h2>Bloquear ${sorted.length} dia(s) selecionado(s)</h2>
      <p class="modal-intro">
        <strong>Escopo:</strong> ${safe(teacherLabel)} · <strong>${ranges.length}</strong> período(s) ·
        <strong>${totalImpact}</strong> aula(s) futura(s) afetada(s).
      </p>
      <div style="max-height:140px;overflow-y:auto;padding:8px 10px;border:1px solid var(--cc-border);border-radius:6px;background:var(--bg-card,#f8fafc);font-size:12px;margin-bottom:12px;">
        ${ranges.map((rg) => `<div>• ${dateBR(rg.from)}${rg.to !== rg.from ? ` a ${dateBR(rg.to)}` : ''}</div>`).join('')}
      </div>
      <form id="ccBatchBlockForm">
        <label class="field">
          <span>Motivo do bloqueio</span>
          <input name="reason" type="text" maxlength="140" value="Recesso" required placeholder="Ex.: Recesso, Feriado, Formação">
        </label>
        <div class="form-footer" style="margin-top:16px;">
          <button type="button" class="btn ghost" data-action="close">Cancelar</button>
          <button type="submit" class="btn primary">Confirmar bloqueio de ${sorted.length} dia(s)</button>
        </div>
      </form>
    `);

    const formEl = document.getElementById('ccBatchBlockForm');
    if (formEl) {
      formEl.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const reason = (formEl.elements.reason?.value || '').trim();
        if (reason.length < 2) {
          toast('Informe o motivo do bloqueio (mínimo 2 caracteres).', true);
          return;
        }
        const submitBtn = formEl.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.disabled = true;
        try {
          for (const rg of ranges) {
            const { error } = await sb.rpc('calendar_create_block', {
              p_school: school(),
              p_teacher: teacher || null,
              p_from: rg.from,
              p_to: rg.to,
              p_start: null,
              p_end: null,
              p_reason: reason
            });
            if (error) throw error;
          }
          state.selectedDates.clear();
          state.multiSelectMode = false;
          closeModal();
          toast(`Bloqueio criado para ${sorted.length} dia(s).`);
          if (v6.reload) await v6.reload();
          else rerender();
        } catch (err) {
          toast(err?.message || 'Erro ao criar bloqueio em lote.', true);
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    }
  }

  // D58 (3.1 + 3.6): Vincula clique em célula vazia da Semana e arrastar/soltar no grid
  function bindGridInteractions() {
    if (typeof document === 'undefined') return;
    const container = document.querySelector('.cc-container');
    if (!container || container.__cc_grid_bound) return;
    container.__cc_grid_bound = true;

    // 1. Clique em célula vazia da Semana abre o menu do dia
    container.addEventListener('click', (e) => {
      const col = e.target.closest?.('.cc-week-col');
      if (!col) return;
      if (e.target.closest('.cc-card, .cc-free-slot, .cc-block-banner, .cc-overflow-badge, button')) return;
      const d = col.dataset.date;
      if (d && v6.openDayMenu) {
        v6.openDayMenu(d);
      }
    });

    // 2. Arrastar aula (.cc-card ou .cc-pill draggable)
    container.addEventListener('dragstart', (e) => {
      const card = e.target.closest?.('[draggable="true"][data-id]');
      if (!card || !e.dataTransfer) return;
      const payload = JSON.stringify({
        id: card.dataset.id,
        time: card.dataset.lessonTime || ''
      });
      e.dataTransfer.setData('application/x-campanella-lesson', payload);
      e.dataTransfer.setData('text/plain', card.dataset.id);
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('is-dragging');
    });

    container.addEventListener('dragend', (e) => {
      const card = e.target.closest?.('.is-dragging');
      if (card) card.classList.remove('is-dragging');
      container.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
    });

    container.addEventListener('dragover', (e) => {
      const target = e.target.closest?.('.cc-free-slot, .cc-week-col, .cc-month-cell');
      if (!target) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      target.classList.add('is-drop-target');
    });

    container.addEventListener('dragleave', (e) => {
      const target = e.target.closest?.('.cc-free-slot, .cc-week-col, .cc-month-cell');
      if (target) target.classList.remove('is-drop-target');
    });

    container.addEventListener('drop', async (e) => {
      const slotEl = e.target.closest?.('.cc-free-slot');
      const colEl = e.target.closest?.('.cc-week-col');
      const monthCellEl = e.target.closest?.('.cc-month-cell');
      const target = slotEl || colEl || monthCellEl;
      if (!target) return;
      e.preventDefault();
      container.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));

      let raw = '';
      try { raw = e.dataTransfer?.getData('application/x-campanella-lesson') || ''; } catch (_) {}
      let lessonId = '';
      let originalTime = '';
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          lessonId = parsed.id || '';
          originalTime = parsed.time || '';
        } catch (_) {}
      }
      if (!lessonId) {
        try { lessonId = e.dataTransfer?.getData('text/plain') || ''; } catch (_) {}
      }
      if (!lessonId) return;

      let targetDate = '';
      let targetTime = '';

      if (slotEl && slotEl.dataset.date && slotEl.dataset.time) {
        targetDate = slotEl.dataset.date;
        targetTime = slotEl.dataset.time;
      } else if (colEl && colEl.dataset.date) {
        targetDate = colEl.dataset.date;
        const rect = colEl.getBoundingClientRect();
        const minM = Number(colEl.dataset.minMinutes || 420);
        const totalM = Number(colEl.dataset.totalMinutes || 780);
        const relY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
        const snappedMin = Math.max(0, Math.min(23 * 60 + 45, Math.round((minM + (relY / Math.max(1, rect.height)) * totalM) / 15) * 15));
        targetTime = `${String(Math.floor(snappedMin / 60)).padStart(2, '0')}:${String(snappedMin % 60).padStart(2, '0')}`;
      } else if (monthCellEl && monthCellEl.dataset.date) {
        targetDate = monthCellEl.dataset.date;
        const lessonObj = getSnapshot().lessons.find((x) => x.id === lessonId);
        targetTime = originalTime || niceTime(lessonObj?.time) || '09:00';
      }

      if (targetDate && targetTime) {
        await dropLessonTo(lessonId, targetDate, targetTime);
      }
    });
  }

  // --- Main View Entrypoint ---
  function view() {
    // D52: Se abriu a URL com ?d=AAAA-MM-DD na rota #/agenda, sincroniza e recarrega a janela
    if (!state.urlDateInitialized && typeof window !== 'undefined' && window.location.hash) {
      state.urlDateInitialized = true;
      const qIdx = window.location.hash.indexOf('?');
      if (qIdx >= 0) {
        const params = new URLSearchParams(window.location.hash.slice(qIdx + 1));
        const dParam = params.get('d');
        const vParam = params.get('v');
        if (vParam && ['day', 'week', 'month', 'year'].includes(vParam)) {
          state.mode = vParam;
        }
        if (dParam && /^\d{4}-\d{2}-\d{2}$/.test(dParam) && dParam !== state.selected) {
          state.selected = dParam;
          if (v6.setSelected) v6.setSelected(dParam);
          ensureRangeForCurrentView().then(() => rerender());
        }
      }
    }

    const t = selectedTeacher();

    // D59: Carrega resumo anual apenas se não estiver em cache NEM em estado de erro (evita laço infinito)
    if (state.mode === 'year') {
      const yr = parse(state.selected).getFullYear();
      const cacheKey = `${school()}_${yr}_${t || 'all'}_${state.studentId || 'all'}`;
      if (!state.yearCache[cacheKey] && !state.yearErrors[cacheKey] && !state.loadingYear) {
        loadYearSummary(yr).then(() => rerender());
      }
    }

    // D57: Carrega contagem global de aulas passadas sem registro (fora da janela curta de ~3 meses)
    if (school()) {
      const uKey = `${school()}_${t || 'all'}_${state.studentId || 'all'}`;
      if (!state.unrecordedCache[uKey] && !state.unrecordedErrors[uKey] && !state.loadingUnrecorded) {
        loadUnrecordedLessons().then(() => rerender());
      }
    }

    setTimeout(() => {
      bindCombobox();
      bindGridInteractions();
    }, 0);

    return `
      <div class="cc-container">
        ${renderFlagBanner()}
        ${renderToolbar()}
        ${renderMetrics()}

        <div class="cc-workspace-layout ${state.studentId ? 'has-drawer' : ''}">
          <section class="cc-main-area">
            ${state.mode === 'week' ? renderWeekView() : state.mode === 'month' ? renderMonthView() : state.mode === 'year' ? renderYearView() : renderDayView()}
          </section>

          ${state.studentId ? renderStudentSidePanel() : ''}
        </div>

        ${renderLegendBar()}
        ${state.showLegendModal ? renderLegendModal() : ''}
      </div>
    `;
  }

  // Action dispatcher for calendar v9
  async function action(name, element, event) {
    if (name === 'calV9Mode') {
      const mode = element.dataset.mode;
      await setMode(mode);
      return;
    }
    if (name === 'calV9Nav') {
      const dir = element.dataset.dir;
      await setPeriod(dir);
      return;
    }
    if (name === 'calV9OpenMonth') {
      const targetDate = element.dataset.month;
      state.selected = targetDate;
      if (v6.setSelected) v6.setSelected(targetDate);
      await setMode('month');
      return;
    }
    if (name === 'calV9SelectDay') {
      const targetDate = element.dataset.date;
      state.selected = targetDate;
      if (v6.setSelected) v6.setSelected(targetDate);
      await setMode('month');
      return;
    }
    if (name === 'calV9RetryYear') {
      const yr = parse(state.selected).getFullYear();
      await loadYearSummary(yr, true);
      rerender();
      return;
    }
    if (name === 'calV9ToggleMultiSelect') {
      state.multiSelectMode = !state.multiSelectMode;
      if (!state.multiSelectMode) state.selectedDates.clear();
      rerender();
      return;
    }
    if (name === 'calV9ClearSelectedDates') {
      state.selectedDates.clear();
      state.lastSelectedDate = null;
      state.multiSelectMode = false;
      rerender();
      return;
    }
    if (name === 'calV9SelectWeekdayInMonth') {
      const wd = Number(element.dataset.weekday);
      if (!Number.isInteger(wd) || wd < 0 || wd > 6) return;
      const m = parse(state.selected);
      const yr = m.getFullYear();
      const mo = m.getMonth();
      const daysInMonth = new Date(yr, mo + 1, 0).getDate();
      state.selectedDates.clear();
      for (let day = 1; day <= daysInMonth; day++) {
        const dStr = `${yr}-${String(mo + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        if (parse(dStr).getDay() === wd) state.selectedDates.add(dStr);
      }
      state.multiSelectMode = true;
      rerender();
      return;
    }
    if (name === 'calV9FilterSelectedWeekday') {
      const wd = Number(element.dataset.weekday);
      if (!Number.isInteger(wd)) return;
      const filtered = [...state.selectedDates].filter((d) => parse(d).getDay() === wd);
      state.selectedDates = new Set(filtered);
      rerender();
      return;
    }
    if (name === 'calV9BatchBlockSelected') {
      return openBatchBlockPreviewModal();
    }
    if (name === 'calV9MonthCellClick') {
      const targetDate = element.dataset.date;
      if (!targetDate) return;
      // D58 (3.2): Shift+clique seleciona intervalo de dias; modo multi-seleção alterna o dia
      if (event?.shiftKey) {
        event.preventDefault();
        state.multiSelectMode = true;
        const anchor = state.lastSelectedDate || state.selected || targetDate;
        const a = anchor <= targetDate ? anchor : targetDate;
        const b = anchor <= targetDate ? targetDate : anchor;
        let cur = a;
        let guard = 0;
        while (cur <= b && guard < 90) {
          state.selectedDates.add(cur);
          cur = shift(cur, 1);
          guard++;
        }
        state.lastSelectedDate = targetDate;
        rerender();
        return;
      }
      if (state.multiSelectMode) {
        if (state.selectedDates.has(targetDate)) state.selectedDates.delete(targetDate);
        else state.selectedDates.add(targetDate);
        state.lastSelectedDate = targetDate;
        rerender();
        return;
      }
      state.lastSelectedDate = targetDate;
      if (v6.openDayMenu) return v6.openDayMenu(targetDate);
      return;
    }
    if (name === 'calV9ToggleLegend') {
      state.showLegendModal = !state.showLegendModal;
      rerender();
      return;
    }
    if (name === 'calV9CloseLegend') {
      state.showLegendModal = false;
      rerender();
      return;
    }
    if (name === 'calSwitchToClassic') {
      writeStorage('campanella:cal:v9', 'false');
      toast('Retornando ao calendário clássico.');
      rerender();
      return;
    }
    if (name === 'calSwitchToV9') {
      writeStorage('campanella:cal:v9', 'true');
      toast('Novo calendário V9 ativado.');
      rerender();
      return;
    }
    if (name === 'calV9TeacherChange') {
      state.teacher = element.value;
      rerender();
      await loadUnrecordedLessons(true);
      if (state.mode === 'year') {
        await loadYearSummary(parse(state.selected).getFullYear(), true);
      }
      rerender();
      return;
    }
    if (name === 'calV9SelectStudent') {
      const sid = element.dataset.id;
      await setStudentMode(sid);
      return;
    }
    if (name === 'calV9ClearStudent') {
      clearStudentMode();
      return;
    }
    if (name === 'calV9OpenFullProfile') {
      const sid = element.dataset.id;
      if (v6.openStudent) {
        await v6.openStudent(sid);
      }
      return;
    }
    if (name === 'calV9OpenStudentReschedule') {
      const sid = element.dataset.id;
      if (v6.openStudent) {
        await v6.openStudent(sid);
        if (v6.setStudentLessonsTab) v6.setStudentLessonsTab('pending');
      }
      return;
    }
    if (name === 'calV9OpenDayMenu') {
      if (event) event.stopPropagation();
      const targetDate = element.dataset.date || state.selected;
      if (v6.openDayMenu) return v6.openDayMenu(targetDate);
      return;
    }
    if (name === 'calV9NewPause') {
      const targetDate = element.dataset.date || state.selected;
      if (v6.newStudentPauseModal) return v6.newStudentPauseModal(state.studentId, targetDate);
      return;
    }
    if (name === 'calV9OpenUnrecorded') {
      const unrec = await loadUnrecordedLessons();
      const list = unrec?.items?.length ? unrec.items : getSnapshot().lessons.filter((l) =>
        l.status === 'scheduled' && l.date && l.date < today() && (!selectedTeacher() || l.teacher_id === selectedTeacher())
      );
      classReport.openUnrecordedModal(list, { onSaved: () => (v6.reload ? v6.reload() : rerender()) });
      return;
    }
    if (name === 'calOpenClassReport' || name === 'calV9OpenReport') {
      const lId = element.dataset.id;
      classReport.openDrawer(lId, { onSaved: () => (v6.reload ? v6.reload() : rerender()) });
      return;
    }

    // Default to delegating to v6 action
    return v6.action(name, element, event);
  }

  // Expose global controller for keyboard shortcuts and tests
  if (typeof window !== 'undefined') {
    window.calendarV9 = {
      setMode,
      setPeriod,
      setDate,
      setStudentMode,
      clearStudentMode,
      invalidateCaches,
      dropLessonTo,
      getState: () => state,
      loadYearSummary,
      loadUnrecordedLessons,
      studentProfileCalendarView,
      classReport
    };
  }

  return {
    view,
    action,
    setMode,
    setPeriod,
    setDate,
    setStudentMode,
    clearStudentMode,
    invalidateCaches,
    dropLessonTo,
    loadYearSummary,
    loadUnrecordedLessons,
    studentProfileCalendarView,
    getState: () => state,
    isV9Enabled: () => readStorage('campanella:cal:v9') === 'true',
    classReport
  };
}
