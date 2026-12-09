import { createClassReport } from './class-report.js?v=8.11.0';

// Campanella v9 — Componente de Calendário (Inspirado no Class Calendar)
// Versão 8.11.0 — Cancelamento agendado, dupla, permissões e fim dos modelos padrão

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
    studentProfileError: null,
    studentYearCursor: null,
    activeStudentContext: null,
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
    urlDateInitialized: false,
    dragSelecting: false,
    dragAnchorDate: null,
    dragMoved: false,
    suppressNextDateClick: false,
    highlightedBlockId: null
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

  const NAME_CONNECTORS = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);

  // D83 (v8.9.8): Formatação inteligente do nome na Semana
  // - Dupla ("&"): primeiro nome de cada ("Felipe & Anna")
  // - Estreito (2+ colunas ou +N): primeiro nome + inicial do último sobrenome ("Guilherme O.", "Arley S.", "Ana A.")
  // - Largo (1 coluna): nome completo se couber limpo (<= 18 chars), senão primeiro nome + inicial do último sobrenome
  function formatWeekStudentName(fullName, isNarrow = false) {
    const raw = String(fullName || '').trim();
    if (!raw) return 'Aluno';
    if (raw.includes('&')) {
      return raw.split('&').map((part) => part.trim().split(/\s+/)[0] || '').filter(Boolean).join(' & ');
    }
    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length <= 1) return parts[0];
    if (!isNarrow && raw.length <= 18) return raw;
    let lastSurname = parts[parts.length - 1];
    for (let i = parts.length - 1; i >= 1; i--) {
      if (!NAME_CONNECTORS.has(parts[i].toLowerCase())) {
        lastSurname = parts[i];
        break;
      }
    }
    return `${parts[0]} ${lastSurname[0].toUpperCase()}.`;
  }

  function shortStudentName(fullName) {
    return formatWeekStudentName(fullName, true);
  }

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

  // D80: Limpeza centralizada de seleção (usada ao trocar aluno/professor/escola/modo)
  function clearSelection(syncDom = false) {
    state.selectedDates.clear();
    state.lastSelectedDate = null;
    state.multiSelectMode = false;
    state.dragSelecting = false;
    state.dragAnchorDate = null;
    state.dragMoved = false;
    if (syncDom) updateSelectionDOM();
  }

  function invalidateCaches() {
    state.yearCache = {};
    state.yearErrors = {};
    state.unrecordedCache = {};
    state.unrecordedErrors = {};
    clearSelection(false);
  }

  function rerender() {
    if (teacherMode()) v6.renderCalendar();
    else render();
  }

  // D82: Calcula limites de data abrangendo TODOS os contratos e aulas do aluno (incluindo 2027+, contratos antigos e after_end)
  function getStudentDateBounds(profile, extraLessons = []) {
    const contracts = profile?.contracts || [];
    const dates = [];
    const contractStarts = [];
    const contractEnds = [];
    contracts.forEach((c) => {
      const st = c.start || c.terms?.start_date;
      const en = c.contract_end || c.terms?.end_date;
      if (st) {
        dates.push(st);
        if (c.status === 'signed' || contracts.length === 1) contractStarts.push(st);
      }
      if (en) {
        dates.push(en);
        if (c.status === 'signed' || contracts.length === 1) contractEnds.push(en);
      }
      (c.lessons || []).forEach((l) => {
        if (l.date) dates.push(l.date);
      });
    });
    if (!contractStarts.length) {
      contracts.forEach((c) => {
        const st = c.start || c.terms?.start_date;
        const en = c.contract_end || c.terms?.end_date;
        if (st) contractStarts.push(st);
        if (en) contractEnds.push(en);
      });
    }
    (extraLessons || []).forEach((l) => {
      if (l.date) dates.push(l.date);
    });
    dates.sort();
    contractStarts.sort();
    contractEnds.sort();
    const curYear = parse(today()).getFullYear();
    const minDate = dates[0] || `${curYear}-01-01`;
    const maxDate = dates[dates.length - 1] || `${curYear}-12-31`;
    const minYr = Math.min(curYear, parse(minDate).getFullYear());
    const maxYr = Math.max(curYear, parse(maxDate).getFullYear());
    const years = [];
    for (let y = minYr; y <= maxYr && years.length < 6; y++) years.push(y);
    return {
      minDate,
      maxDate,
      contractStart: contractStarts[0] || null,
      contractEnd: contractEnds[contractEnds.length - 1] || null,
      years
    };
  }

  function isDateInContractValidity(dateStr, profile) {
    if (!dateStr) return false;
    const contracts = profile?.contracts || [];
    const signedOrActive = contracts.filter((c) => c.status === 'signed');
    const pool = signedOrActive.length ? signedOrActive : contracts;
    if (!pool.length) return true;
    const withBounds = pool.filter((c) => (c.start || c.terms?.start_date) && (c.contract_end || c.terms?.end_date));
    if (!withBounds.length) return true;
    return withBounds.some((c) => {
      const st = c.start || c.terms?.start_date;
      const en = c.contract_end || c.terms?.end_date;
      return dateStr >= st && dateStr <= en;
    });
  }

  function getStudentLessonsData(profile, studentId) {
    const contracts = profile?.contracts || [];
    let all = [];
    if (contracts.length) {
      all = contracts.flatMap((c) => (c.lessons || []).map((l) => ({
        ...l,
        lesson_number: l.lesson_number ?? l.number,
        student_id: studentId,
        student_name: profile?.name || 'Aluno',
        teacher_id: l.teacher_id || c.teacher_id || profile?.teacher_id,
        contract: c,
        contract_id: c.id,
        total: c.total
      })));
    } else if (studentId) {
      all = getSnapshot().lessons.filter(
        (l) => l.student_id === studentId || l.student2_id === studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id)
      );
    }
    const active = all.filter((l) => l.status !== 'cancelled');
    const cancelled = all.filter((l) => l.status === 'cancelled');
    const completed = active.filter((l) => l.status === 'completed');
    const absent = active.filter((l) => l.status === 'absent_consumed');
    const pending = active.filter((l) => l.status === 'needs_reschedule');
    const makeups = active.filter((l) => l.origin === 'makeup' || l.origin === 'after_end');
    const future = active.filter((l) => ['scheduled', 'reserved'].includes(l.status) && l.date >= today());
    const doneBefore = contracts.reduce((n, c) => n + Number(c.lessons_done_before ?? c.terms?.ongoing?.lessons_done_before ?? c.terms?.lessons_done_before ?? 0), 0);
    const total = contracts.length
      ? contracts.reduce((n, c) => n + Number(c.total || c.terms?.lessons_count || c.lessons_count || 0), 0)
      : (Number(state.studentData?.total) || active.length);
    const doneCount = doneBefore + completed.length + absent.length;
    const remaining = Math.max(0, total - doneCount);
    return { all, active, cancelled, completed, absent, pending, makeups, future, doneBefore, total, doneCount, remaining };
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
  async function loadYearSummary(year, force = false, studentOverride = undefined) {
    if (!school()) return {};
    const t = selectedTeacher();
    const stId = studentOverride !== undefined ? studentOverride : state.studentId;
    const cacheKey = `${school()}_${year}_${t || 'all'}_${stId || 'all'}`;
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
        p_student: stId || null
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

  // D82: Carrega resumo anual de todos os anos cobertos pelos contratos e aulas do aluno
  async function ensureStudentYearsLoaded(profile, force = false) {
    if (!profile) return;
    const bounds = getStudentDateBounds(profile);
    await Promise.all(bounds.years.map((yr) => loadYearSummary(yr, force, profile.id)));
  }

  async function ensureYearLoaded(year, force = false) {
    if (!year) return {};
    return loadYearSummary(year, force);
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

  // D63 + D89: Keyboard shortcut listener (incluindo Escape para fechar legenda e barra de seleção sem perder scroll)
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !window.__campanella_v9_shortcuts_bound) {
    window.__campanella_v9_shortcuts_bound = true;
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (typeof document === 'undefined') return;
      if (document.querySelector('#modal.open, #ccReportDrawerWrap')) return;

      // D89: Escape fecha legenda aberta ou limpa seleção/barra flutuante do calendário do aluno
      if (e.key === 'Escape') {
        const ctrl = window.calendarV9;
        const st = ctrl?.getState?.();
        if (st?.showLegendModal) {
          e.preventDefault();
          ctrl.closeLegend();
          return;
        }
        if (st?.selectedDates?.size > 0 || st?.multiSelectMode) {
          e.preventDefault();
          ctrl.clearSelection(true);
          return;
        }
        return;
      }

      if (!document.querySelector('.cc-container')) return;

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
    clearSelection(false);
    syncRouteURL();
    if (mode === 'year') {
      if (state.studentProfile) {
        await ensureStudentYearsLoaded(state.studentProfile);
      } else {
        const yr = parse(state.selected).getFullYear();
        await loadYearSummary(yr);
      }
      rerender();
    } else {
      await ensureRangeForCurrentView();
      rerender();
    }
  }

  async function setPeriod(dir) {
    state.highlightedBlockId = null;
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

  function setHighlightedBlock(blockId) {
    state.highlightedBlockId = blockId || null;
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
    // D80: limpa seleção anterior ao entrar em modo aluno ou trocar aluno
    clearSelection(false);
    const sList = getSnapshot().students;
    const found = sList.find((s) => s.student_id === studentId || s.contract_id === studentId) || null;
    const resolvedId = found?.student_id || studentId;
    state.studentId = resolvedId;
    state.studentData = found;
    state.studentProfile = null;
    state.studentProfileError = null;
    state.studentYearCursor = null;
    state.searchQuery = '';
    state.searchOpen = false;
    state.searchActiveIndex = -1;
    state.mode = opts.mode || 'year';
    if (opts.date) {
      state.selected = opts.date;
      if (v6.setSelected) v6.setSelected(opts.date);
    }

    syncRouteURL();

    // D52: Garantir janela carregada para a data selecionada
    await ensureRangeForCurrentView();

    // D82: Carrega perfil completo e guarda erro explícito se falhar (sem fallback silencioso)
    try {
      const profile = await v6.openStudent(resolvedId, false);
      state.studentProfile = profile;
      state.studentProfileError = null;
      if (!state.studentData && profile) {
        const stats = getStudentLessonsData(profile, resolvedId);
        state.studentData = {
          student_id: profile.id,
          name: profile.name,
          kind: profile.contracts?.some((c) => c.kind === 'dupla') ? 'dupla' : 'individual',
          teacher_id: profile.teacher_id,
          course: profile.contracts?.[0]?.course || 'Aulas',
          total: stats.total,
          done: stats.doneCount,
          pending: stats.pending.length
        };
      }
      if (profile) {
        await ensureStudentYearsLoaded(profile);
      }
    } catch (err) {
      console.warn('Could not load student profile for side panel:', err);
      state.studentProfileError = err?.message || 'Não foi possível carregar os dados completos do aluno.';
    }

    await loadUnrecordedLessons();
    if (state.mode === 'year' && !state.studentProfile) {
      await loadYearSummary(parse(state.selected).getFullYear());
    }
    rerender();
  }

  function clearStudentMode(shouldRender = true) {
    // D80: limpa seleção ao sair do modo aluno
    clearSelection(false);
    state.studentId = null;
    state.studentData = null;
    state.studentProfile = null;
    state.studentProfileError = null;
    state.studentYearCursor = null;
    state.activeStudentContext = null;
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

    // D79: SEM data-action no <select>! O evento change em app.js/calendar-v6.js faz o despacho.
    const teacherSelectMarkup = teacherMode() ? '' : `
      <label class="cal-teacher-picker" style="margin:0;font-size:13px;display:flex;align-items:center;gap:6px;">
        <span style="color:var(--cc-muted);font-weight:600">Professor:</span>
        <select id="calV9TeacherFilter" style="padding:4px 8px;border-radius:6px;border:1px solid var(--cc-border);background:var(--cc-bg);color:var(--cc-text);font-size:13px;">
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
          ${state.mode === 'month' && !state.studentId ? `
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

    const studentStats = state.studentId && state.studentProfile
      ? getStudentLessonsData(state.studentProfile, state.studentId)
      : null;

    const pending = studentStats
      ? studentStats.pending.length
      : getSnapshot().lessons.filter((l) =>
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
      // D57 + D82: Usa calendar_year_summary (ou perfil completo do aluno)
      periodLabel = 'no ano';
      const curYear = parse(state.selected).getFullYear();
      const yKey = `${school()}_${curYear}_${teacher || 'all'}_${state.studentId || 'all'}`;
      const yMap = state.yearCache[yKey];
      if (yMap) {
        periodCount = Object.values(yMap).reduce((acc, row) => acc + Number(row.lessons || 0), 0);
      } else if (studentStats) {
        periodCount = studentStats.active.filter((l) => l.date && l.date.startsWith(`${curYear}-`)).length;
      } else {
        periodCount = state.loadingYear ? '…' : 0;
      }
    }

    const totalStudents = state.studentId
      ? (studentStats ? studentStats.total : (Number(state.studentData?.total) || 1))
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

    // D90: Cards clicáveis ("Aulas a reagendar" e "Sem registro") têm aparência de botão/ação com seta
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
        <button type="button" class="cc-metric-card is-clickable ${pending ? 'attention' : ''}" data-action="calV9OpenPending" title="Ver e reagendar aulas pendentes">
          <strong>${pending}</strong>
          <span>Aulas a reagendar <em class="cc-metric-arrow" aria-hidden="true">→</em></span>
        </button>
        <button type="button" class="cc-metric-card is-clickable cc-metric-unrecorded ${unrecordedTotal > 0 ? 'has-unrecorded attention' : ''}" data-action="calV9OpenUnrecorded" title="Todas as aulas passadas ainda sem registro de presença/Class Report. Clique para abrir lista.">
          <strong>${unrecordedTotal}</strong>
          <span>Sem registro <em class="cc-metric-arrow" aria-hidden="true">→</em></span>
        </button>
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

    // Usual slots (D112: apenas horário atual real do aluno, sem fallback para horários do contrato)
    const legacySched = Array.isArray(profile?.current_schedule) && profile.current_schedule.length
      ? profile.current_schedule.map((item) => ({ weekday: Number(item.day ?? item.weekday), time: item.time || profile.current_lesson_time || '', duration: Number(item.duration || 60) })).filter((item) => Number.isInteger(item.weekday) && item.time)
      : (Array.isArray(profile?.current_weekly_days) && profile.current_weekly_days.length && profile?.current_lesson_time
        ? profile.current_weekly_days.map((d) => ({ weekday: Number(d), time: profile.current_lesson_time, duration: 60 })).filter((item) => Number.isInteger(item.weekday))
        : []);
    const slots = profile?.current_slots?.length ? profile.current_slots : legacySched;
    const uniqueSlots = [...new Map(slots.map((sl) => [`${sl.weekday}_${sl.time}`, sl])).values()]
      .sort((a, b) => a.weekday - b.weekday || niceTime(a.time).localeCompare(niceTime(b.time)));

    // Progress metrics (strictly matches student profile counts)
    const stats = getStudentLessonsData(profile, state.studentId);
    const total = stats.total;
    const done = stats.doneCount;
    const remaining = stats.remaining;
    const progressPercent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

    // D67: Lista real das aulas pendentes de reagendamento (não apenas o total)
    const pendingLessons = stats.pending;
    const pending = pendingLessons.length || Number(s.pending) || 0;

    // Next 3 lessons
    const next3 = stats.future
      .slice()
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || ''))
      .slice(0, 3);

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

        ${state.studentProfileError ? `
          <div class="cc-year-error-banner" role="alert" style="padding:10px;border-radius:8px;border:1px solid #fecaca;background:#fef2f2;color:#991b1b;font-size:12px;">
            <div style="margin-bottom:6px;">⚠️ ${safe(state.studentProfileError)}</div>
            <button type="button" class="btn mini primary" data-action="calV9RetryStudentProfile">Tentar de novo</button>
          </div>
        ` : ''}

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

  // D54 + D83 (v8.9.8): Agrupa aulas/entrevistas sobrepostas em no máx. 2 colunas lado a lado + faixas "+N"
  function layoutDayEvents(rawEvents) {
    const events = rawEvents
      .map((ev) => {
        const startMin = asMinutes(ev.item.time);
        if (startMin == null) return null;
        const dur = Math.max(15, Number(ev.item.duration || (ev.kind === 'interview' ? 30 : 60)));
        return { ...ev, startMin, durMin: dur, endMin: startMin + dur };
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
      const totalCols = Math.max(1, colEnds.length);
      const hasOverflow = totalCols >= 3;
      const shownCols = Math.min(totalCols, 2);
      const hidden = [];
      for (const ev of cluster) {
        ev.totalCols = totalCols;
        ev.displayCols = shownCols;
        ev.hasOverflow = hasOverflow;
        if (ev.col < 2) {
          visible.push(ev);
        } else {
          hidden.push(ev);
        }
      }
      if (hidden.length > 0) {
        hidden.sort((a, b) => a.startMin - b.startMin || (b.endMin - b.startMin) - (a.endMin - a.startMin));
        let cur = null;
        for (const h of hidden) {
          if (!cur) {
            cur = { startMin: h.startMin, endMin: h.endMin, hidden: [h] };
          } else if (h.startMin < cur.endMin) {
            cur.endMin = Math.max(cur.endMin, h.endMin);
            cur.hidden.push(h);
          } else {
            overflows.push({ count: cur.hidden.length, startMin: cur.startMin, endMin: cur.endMin, hidden: cur.hidden });
            cur = { startMin: h.startMin, endMin: h.endMin, hidden: [h] };
          }
        }
        if (cur) {
          overflows.push({ count: cur.hidden.length, startMin: cur.startMin, endMin: cur.endMin, hidden: cur.hidden });
        }
      }
    }

    return { visible, overflows };
  }

  // --- Week View (D83: cabeçalho+corpo rolam juntos, máx. 2 lado a lado + "+N", nome inteligente, horário íntegro) ---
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
    const hourPx = 60;
    const bodyHeightPx = Math.max(540, hours.length * hourPx);
    const pxPerMin = bodyHeightPx / totalMinutes;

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
        <div class="cc-week-scroll-inner">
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
                  ${bList.map((b) => `<div class="cc-block-banner ${state.highlightedBlockId === b.id ? 'is-highlighted' : ''}" data-action="calBlockDetail" data-id="${b.id}" data-block-id="${safeAttr(b.id)}">${safe(b.reason)}</div>`).join('')}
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

          <!-- Week Body with Timelines (D54 + D83) -->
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

              // D54 + D83: Máx. 2 cartões lado a lado + faixa "+N" disjunta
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
                    const topPx = (sTime - min) * pxPerMin;
                    const heightPx = Math.max(16, (eTime - sTime) * pxPerMin - 2);
                    return `<div class="cc-block-banner ${state.highlightedBlockId === b.id ? 'is-highlighted' : ''}" style="position:absolute;top:${topPx}px;height:${heightPx}px;left:2px;right:2px;z-index:3;" data-action="calBlockDetail" data-id="${b.id}" data-block-id="${safeAttr(b.id)}">${safe(b.reason)}</div>`;
                  }).join('')}

                  <!-- Free Available Slots -->
                  ${teacher && !state.studentId ? datedSlots.map((s) => {
                    const sTime = asMinutes(s.time);
                    if (sTime == null) return '';
                    const topPx = (sTime - min) * pxPerMin;
                    const heightPx = Math.max(16, Number(s.duration || 60) * pxPerMin - 2);
                    return `<div class="cc-free-slot" style="top:${topPx}px;height:${heightPx}px;" data-action="calSlotDetails" data-id="${s.id}" data-date="${d}" data-time="${safeAttr(niceTime(s.time))}"><span>${safe(niceTime(s.time))} Livre</span></div>`;
                  }).join('') : ''}

                  <!-- Lessons & Interviews laid out side-by-side (D54 + D58 + D83: máx. 2 + faixa "+N") -->
                  ${layoutEvents.map((ev) => {
                    const topPx = (ev.startMin - min) * pxPerMin;
                    const rawHeightPx = (ev.endMin - ev.startMin) * pxPerMin;
                    const heightPx = Math.max(16, rawHeightPx - 2);
                    const isNarrow = ev.displayCols >= 2 || ev.hasOverflow;
                    let hPos = 'left:2px;width:calc(100% - 4px);right:auto;';
                    if (ev.hasOverflow) {
                      hPos = ev.col === 0
                        ? 'left:2px;width:calc(41% - 3px);right:auto;'
                        : 'left:calc(41% + 1px);width:calc(41% - 3px);right:auto;';
                    } else if (ev.displayCols === 2) {
                      hPos = ev.col === 0
                        ? 'left:2px;width:calc(50% - 3px);right:auto;'
                        : 'left:calc(50% + 1px);width:calc(50% - 3px);right:auto;';
                    }
                    const posStyle = `top:${topPx}px;height:${heightPx}px;${hPos}`;
                    const sizeCls = heightPx < 36 ? 'is-tight' : (heightPx < 54 ? 'is-compact' : '');
                    const narrowCls = ev.hasOverflow ? 'is-narrow is-overflow-col' : (ev.displayCols === 2 ? 'is-narrow is-split' : '');

                    if (ev.kind === 'interview') {
                      const iv = ev.item;
                      const ivStatus = iv.state === 'completed' ? 'Realizada' : 'Agendada';
                      const fullTitle = `Entrevista · ${iv.student_name} · ${niceTime(iv.time)} (${ev.durMin} min) · ${ivStatus}`;
                      const ivName = formatWeekStudentName(iv.student_name, isNarrow);
                      return `
                        <button type="button"
                                class="cc-card cc-status-interview ${narrowCls} ${sizeCls}"
                                style="${posStyle}"
                                data-action="calInterview"
                                data-id="${iv.id}"
                                data-start-min="${ev.startMin}"
                                data-end-min="${ev.endMin}"
                                title="${safeAttr(fullTitle)}"
                                aria-label="${safeAttr(fullTitle)}">
                          <strong>${isNarrow ? safe(ivName) : `Entrevista · ${safe(ivName)}`}</strong>
                          <span>${safe(niceTime(iv.time))}${isNarrow ? '' : ` · ${ev.durMin}m`}</span>
                          ${!isNarrow && !sizeCls ? `<small>${ivStatus}</small>` : ''}
                        </button>
                      `;
                    }
                    const l = ev.item;
                    const statusCls = `cc-status-${l.status}`;
                    const isMakeup = l.origin === 'makeup' || l.origin === 'after_end';
                    const isUnrecorded = l.status === 'scheduled' && l.date && l.date < today();
                    const canDrag = ['scheduled', 'reserved', 'needs_reschedule'].includes(l.status) && (!l.date || l.date >= today()) && (!teacherMode() || l.teacher_id === ui.teacherId);
                    const fullTitle = `${l.student_name} · ${niceTime(l.time)} · Aula ${l.lesson_number}/${l.total || '?'} · ${textStatus(l.status)}${canDrag ? ' (clique ou arraste)' : ''}`;
                    // D83: Modo aluno não repete nome; modo geral usa formatação inteligente e horário sempre legível
                    const displayTitle = state.studentId
                      ? `${isMakeup ? '↺ ' : ''}${safe(niceTime(l.time))} · Aula ${l.lesson_number}/${safe(l.total || '?')}${l.has_report ? ' 📖' : ''}`
                      : `${isMakeup ? '↺ ' : ''}${safe(formatWeekStudentName(l.student_name, isNarrow))}${l.has_report ? ' 📖' : ''}`;
                    const displaySub = state.studentId
                      ? `${safe(textStatus(l.status))}${isUnrecorded ? ' · Falta registrar' : ''}`
                      : (isNarrow
                          ? safe(niceTime(l.time))
                          : `${safe(niceTime(l.time))} · #${l.lesson_number}/${safe(l.total || '?')}`);
                    const displaySmall = state.studentId
                      ? (l.course && !sizeCls ? safe(l.course) : '')
                      : (!isNarrow && !sizeCls ? `${safe(textStatus(l.status))}${isUnrecorded ? ' · <span class="cc-unrecorded-badge">!</span>' : ''}` : '');
                    return `
                      <button type="button"
                              class="cc-card ${statusCls} ${narrowCls} ${sizeCls} ${isUnrecorded ? 'is-unrecorded' : ''} ${canDrag ? 'is-draggable' : ''}"
                              style="${posStyle}"
                              data-action="calLesson"
                              data-id="${l.id}"
                              data-lesson-time="${safeAttr(niceTime(l.time))}"
                              data-teacher-id="${safeAttr(l.teacher_id || '')}"
                              data-start-min="${ev.startMin}"
                              data-end-min="${ev.endMin}"
                              ${canDrag ? 'draggable="true"' : ''}
                              title="${safeAttr(fullTitle)}"
                              aria-label="${safeAttr(fullTitle)}">
                        <strong>${displayTitle}</strong>
                        <span>${displaySub}</span>
                        ${displaySmall ? `<small>${displaySmall}</small>` : ''}
                      </button>
                    `;
                  }).join('')}

                  <!-- D54 + D83: Cartão "+N" em faixa própria (máx. 2 visíveis + "+N" abre o Dia) -->
                  ${overflows.map((ov) => {
                    const topPx = (ov.startMin - min) * pxPerMin;
                    const heightPx = Math.max(16, (ov.endMin - ov.startMin) * pxPerMin - 2);
                    const posStyle = `top:${topPx}px;height:${heightPx}px;left:calc(82% + 1px);width:calc(18% - 3px);right:auto;`;
                    const summary = ov.hidden.map((h) => `${h.item.student_name || (h.kind === 'interview' ? 'Lead' : 'Aluno')} (${niceTime(h.item.time)})`).join('; ');
                    const tip = `+${ov.count} aula(s) neste horário: ${summary} — clique para abrir o dia`;
                    return `
                      <button type="button"
                              class="cc-overflow-badge cc-overflow-card"
                              style="${posStyle}"
                              data-action="calV9OpenDay"
                              data-date="${d}"
                              data-start-min="${ov.startMin}"
                              data-end-min="${ov.endMin}"
                              title="${safeAttr(tip)}"
                              aria-label="${safeAttr(tip)}">
                        <strong>+${ov.count}</strong>
                      </button>
                    `;
                  }).join('')}
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>
    `;
  }

  // --- C.1: Floating Bottom Action Bar for Student Mode (Agenda & Profile) ---
  function getActiveStudentInfo() {
    if (state.studentId) {
      return {
        id: state.studentId,
        profile: state.studentProfile,
        context: 'agenda'
      };
    }
    if (state.activeStudentContext?.id) {
      return state.activeStudentContext;
    }
    return null;
  }

  function renderStudentFloatingActionBar() {
    const count = state.selectedDates.size;
    const ctx = getActiveStudentInfo();
    if (!ctx || count === 0) return '';

    const sorted = [...state.selectedDates].sort();
    const firstDate = sorted[0];
    const lastDate = sorted[sorted.length - 1];
    const isSingle = count === 1;
    const isPastAny = sorted.some((d) => d < today());
    const isPastFirst = firstDate < today();

    const stats = getStudentLessonsData(ctx.profile, ctx.id);
    const dayLessons = isSingle ? stats.active.filter((l) => l.date === firstDate) : [];
    const dayBlocks = isSingle ? blocksFor(firstDate, selectedTeacher()) : [];
    const fullBlocked = dayBlocks.some(isFullDayBlock);
    const inValidity = isSingle ? isDateInContractValidity(firstDate, ctx.profile) : false;

    const reschedulableLesson = dayLessons.find((l) => ['scheduled', 'reserved', 'needs_reschedule'].includes(l.status));
    const cancellableLesson = dayLessons.find((l) => (v6.canCancelOrDeleteLesson ? v6.canCancelOrDeleteLesson(l) : (['scheduled', 'reserved'].includes(l.status) && l.date >= today())));

    const canSchedule = isSingle && !isPastFirst && !fullBlocked && inValidity;
    const scheduleReason = !isSingle
      ? 'Selecione apenas 1 dia para agendar uma aula'
      : isPastFirst
        ? 'Não é possível agendar aula em data passada'
        : fullBlocked
          ? 'Dia bloqueado por recesso da escola'
          : !inValidity
            ? 'Data fora da vigência atual do contrato'
            : 'Encaixar aula pendente, reagendar ou abrir horário avulso nesta data';

    const canPause = !(teacherMode() && isPastAny);
    const pauseReason = !canPause
      ? 'Professor não pode criar pausa com data no passado'
      : isSingle
        ? 'Adicionar pausa do aluno nesta data (empurra aulas dentro da vigência)'
        : `Pausar o aluno nos ${count} dias selecionados com prévia de impacto`;

    const canReschedule = isSingle && !!reschedulableLesson;
    const rescheduleReason = !isSingle
      ? 'Selecione apenas 1 dia com aula para reagendar'
      : !reschedulableLesson
        ? 'Nenhuma aula reagendável nesta data'
        : `Reagendar aula #${reschedulableLesson.lesson_number || ''}`;

    const canCancel = isSingle && !!cancellableLesson;
    const cancelReason = !isSingle
      ? 'Selecione apenas 1 dia com aula para cancelar'
      : !cancellableLesson
        ? 'Nenhuma aula futura cancelável nesta data'
        : `Cancelar aula #${cancellableLesson.lesson_number || ''}`;

    const rangeText = isSingle ? dateBR(firstDate) : `${dateBR(firstDate)} – ${dateBR(lastDate)}`;

    return `
      <div class="cc-floating-action-bar" id="ccStudentActionBar" role="region" aria-label="Ações dos dias selecionados">
        <div class="cc-fab-counter">
          <strong>${count} ${count === 1 ? 'dia' : 'dias'}</strong>
          <span>${safe(rangeText)}</span>
        </div>
        <div class="cc-fab-actions">
          <button type="button" class="btn mini primary" data-action="calV9BarSchedule" data-date="${safeAttr(firstDate)}" data-student="${safeAttr(ctx.id)}" ${canSchedule ? '' : 'disabled'} title="${safeAttr(scheduleReason)}">
            ＋ Agendar aula
          </button>
          <button type="button" class="btn mini light" data-action="calV9BarPause" data-student="${safeAttr(ctx.id)}" ${canPause ? '' : 'disabled'} title="${safeAttr(pauseReason)}">
            ⏸ ${isSingle ? 'Adicionar pausa' : `Pausar aluno (${count} dias)`}
          </button>
          <button type="button" class="btn mini light" data-action="calV9BarReschedule" data-id="${safeAttr(reschedulableLesson?.id || '')}" ${canReschedule ? '' : 'disabled'} title="${safeAttr(rescheduleReason)}">
            ↺ Reagendar
          </button>
          <button type="button" class="btn mini danger" data-action="calV9BarCancel" data-id="${safeAttr(cancellableLesson?.id || '')}" ${canCancel ? '' : 'disabled'} title="${safeAttr(cancelReason)}">
            ✕ Cancelar
          </button>
          <button type="button" class="btn mini ghost" data-action="calV9BarViewDay" data-date="${safeAttr(firstDate)}" data-student="${safeAttr(ctx.id)}" ${isSingle ? '' : 'disabled'} title="${isSingle ? 'Abrir detalhes e ações deste dia' : 'Selecione apenas 1 dia para ver detalhes'}">
            👁 Ver o dia
          </button>
          <button type="button" class="btn mini ghost" data-action="calV9BarOnlyColumn" data-date="${safeAttr(firstDate)}" title="Selecionar todos os ${weekNames[parse(firstDate).getDay()].toLowerCase()}s deste mês">
            ↕ Só coluna
          </button>
          <button type="button" class="btn mini ghost" data-action="calV9ClearSelectedDates" title="Limpar seleção (Esc)">
            Limpar
          </button>
        </div>
      </div>
    `;
  }

  // --- Non-student mode Month Multi-select Bar (D88: nunca aparece em modo aluno!) ---
  function renderMultiSelectBar() {
    if (state.studentId) return '';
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

  // D81: Atualiza visual da seleção e barras SEM re-renderizar a página inteira (zero salto de scroll!)
  function updateSelectionDOM() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('.cc-month-cell[data-date], [data-student-cal-date]').forEach((el) => {
      const d = el.dataset.studentCalDate || el.dataset.date;
      if (d) el.classList.toggle('is-multi-selected', state.selectedDates.has(d));
    });
    const msHost = document.getElementById('calV9MultiSelectBarHost');
    if (msHost) msHost.innerHTML = renderMultiSelectBar();
    const fabHost = document.getElementById('ccStudentActionBarHost');
    if (fabHost) fabHost.innerHTML = renderStudentFloatingActionBar();
    const multiBtn = document.querySelector('[data-action="calV9ToggleMultiSelect"]');
    if (multiBtn) {
      multiBtn.classList.toggle('primary', state.multiSelectMode);
      multiBtn.classList.toggle('light', !state.multiSelectMode);
      multiBtn.textContent = state.multiSelectMode ? '✓ Selecionando dias' : '☑ Selecionar dias';
    }
  }

  // --- C.5: Unified Student Calendar Header (Agenda Student Mode & Profile > Calendário) ---
  function renderStudentCalendarHeader(profile, studentId) {
    const stats = getStudentLessonsData(profile, studentId);
    const bounds = getStudentDateBounds(profile, stats.all);
    const pauses = (getSnapshot().pauses || []).filter((p) => p.student_id === studentId);
    const teacher = profile?.teacher_id || selectedTeacher();
    const blocks = (getSnapshot().blocks || []).filter((b) => {
      const from = b.from || b.start_date;
      const to = b.to || b.end_date;
      if (!from || !to) return false;
      const matchesTeacher = !teacher || !b.teacher_id || b.teacher_id === teacher;
      const overlaps = (!bounds.contractStart || to >= bounds.contractStart) && (!bounds.contractEnd || from <= bounds.contractEnd);
      return matchesTeacher && overlaps;
    });

    const validityText = bounds.contractStart && bounds.contractEnd
      ? `${dateBR(bounds.contractStart)} a ${dateBR(bounds.contractEnd)}`
      : (bounds.contractStart ? `A partir de ${dateBR(bounds.contractStart)}` : 'Vigência livre');

    return `
      <div class="cc-student-cal-header">
        <div class="cc-student-cal-summary-top">
          <div class="cc-student-cal-headline">
            <strong>${stats.total} aula${stats.total === 1 ? '' : 's'}</strong>
            <span class="cc-student-cal-sub">(${stats.doneCount} concluída${stats.doneCount === 1 ? '' : 's'} / ${stats.remaining} restante${stats.remaining === 1 ? '' : 's'})</span>
            <span class="cc-student-cal-validity">· Vigência: <b>${safe(validityText)}</b></span>
          </div>
          <div class="cc-student-chips">
            ${stats.pending.length ? `<button type="button" class="cc-stat-chip is-pending" data-action="calV9OpenPending" title="Ver aulas a reagendar">A reagendar: <b>${stats.pending.length}</b></button>` : `<span class="cc-stat-chip">A reagendar: <b>0</b></span>`}
            <span class="cc-stat-chip ${stats.cancelled.length ? 'is-cancelled' : ''}">Canceladas: <b>${stats.cancelled.length}</b></span>
            <span class="cc-stat-chip ${stats.makeups.length ? 'is-makeup' : ''}">Reposições: <b>${stats.makeups.length}</b></span>
          </div>
        </div>
        ${(pauses.length || blocks.length) ? `
          <div class="cc-student-summary-lines">
            ${pauses.length ? `
              <div class="cc-summary-row">
                <span class="cc-summary-label">⏸ Pausas (${pauses.length}):</span>
                <div class="cc-summary-pills">
                  ${pauses.slice(0, 6).map((p) => `
                    <button type="button" class="cc-summary-pill is-pause" data-action="calPauseDetail" data-id="${safeAttr(p.id)}" title="Clique para ver detalhes ou excluir esta pausa">
                      ${dateBR(p.from || p.start_date)}${(p.to || p.end_date) !== (p.from || p.start_date) ? `–${dateBR(p.to || p.end_date)}` : ''} · ${safe(p.reason)}
                    </button>
                  `).join('')}
                </div>
              </div>
            ` : ''}
            ${blocks.length ? `
              <div class="cc-summary-row">
                <span class="cc-summary-label">🔒 Recessos/Bloqueios (${blocks.length}):</span>
                <div class="cc-summary-pills">
                  ${blocks.slice(0, 6).map((b) => `
                    <button type="button" class="cc-summary-pill is-block" data-action="calBlockDetail" data-id="${safeAttr(b.id)}" title="Clique para ver detalhes do recesso/bloqueio">
                      ${dateBR(b.from || b.start_date)}${(b.to || b.end_date) !== (b.from || b.start_date) ? `–${dateBR(b.to || b.end_date)}` : ''} · ${safe(b.reason)}
                    </button>
                  `).join('')}
                </div>
              </div>
            ` : ''}
          </div>
        ` : ''}
        <div class="cc-student-cal-hint">Dica: clique em um dia ou arraste por vários dias para agendar, pausar, cancelar ou reagendar sem sair da tela.</div>
      </div>
    `;
  }

  // --- C.3 + D82: Class Calendar-style 12-Month Student Year View ---
  function getStudentYearWindowMonths(profile, studentId) {
    const stats = getStudentLessonsData(profile, studentId);
    const bounds = getStudentDateBounds(profile, stats.all);
    let startIso = state.studentYearCursor;
    if (!startIso) {
      const todayMonth = today().slice(0, 7) + '-01';
      if (bounds.contractStart && bounds.contractStart > today()) {
        startIso = bounds.contractStart.slice(0, 7) + '-01';
      } else {
        startIso = todayMonth;
      }
    }
    const startDt = parse(startIso);
    const months = [];
    for (let i = 0; i < 12; i++) {
      const cur = new Date(startDt.getFullYear(), startDt.getMonth() + i, 1);
      months.push({ year: cur.getFullYear(), month: cur.getMonth() });
    }
    return { months, startIso, bounds };
  }

  function renderStudentYearCalendar(profile, studentId, context = 'agenda') {
    state.activeStudentContext = { id: studentId, profile, context };
    const stats = getStudentLessonsData(profile, studentId);
    const { months, startIso } = getStudentYearWindowMonths(profile, studentId);
    const teacher = profile?.teacher_id || selectedTeacher();

    // Indexar aulas por data para renderização O(1)
    const lessonsByDate = new Map();
    stats.all.forEach((l) => {
      if (!l.date) return;
      if (!lessonsByDate.has(l.date)) lessonsByDate.set(l.date, []);
      lessonsByDate.get(l.date).push(l);
    });

    const firstM = months[0];
    const lastM = months[months.length - 1];
    const spanLabel = `${monthNames[firstM.month].slice(0, 3)} ${firstM.year} – ${monthNames[lastM.month].slice(0, 3)} ${lastM.year}`;

    return `
      <div class="cc-student-year-wrap" data-student-calendar-root="${safeAttr(studentId)}" data-student-context="${safeAttr(context)}">
        ${renderStudentCalendarHeader(profile, studentId)}
        <div class="cc-student-year-nav">
          <div class="cc-student-year-nav-btns">
            <button type="button" class="btn mini ghost" data-action="calV9StudentYearNav" data-dir="prevYear" data-base="${safeAttr(startIso)}" title="Voltar 12 meses">« Ano anterior</button>
            <button type="button" class="btn mini ghost" data-action="calV9StudentYearNav" data-dir="prevMonth" data-base="${safeAttr(startIso)}" title="Voltar 1 mês">‹ Mês</button>
            <button type="button" class="btn mini light" data-action="calV9StudentYearNav" data-dir="today" title="Voltar para a janela inicial">Hoje</button>
            <button type="button" class="btn mini ghost" data-action="calV9StudentYearNav" data-dir="nextMonth" data-base="${safeAttr(startIso)}" title="Avançar 1 mês">Mês ›</button>
            <button type="button" class="btn mini ghost" data-action="calV9StudentYearNav" data-dir="nextYear" data-base="${safeAttr(startIso)}" title="Avançar 12 meses">Próximo ano »</button>
          </div>
          <strong class="cc-student-year-span">${safe(spanLabel)}</strong>
        </div>

        <div class="cc-cc-year-grid">
          ${months.map(({ year, month: mIdx }) => {
            const firstOfMonth = new Date(year, mIdx, 1);
            const daysInMonth = new Date(year, mIdx + 1, 0).getDate();
            const startDayOfWeek = firstOfMonth.getDay(); // Domingo = 0
            const monthPrefix = `${year}-${String(mIdx + 1).padStart(2, '0')}`;
            const monthLessonCount = stats.active.filter((l) => l.date && l.date.startsWith(monthPrefix)).length;

            return `
              <div class="cc-cc-month-card">
                <div class="cc-cc-month-head">
                  <button type="button" class="cc-cc-month-title" data-action="${context === 'profile' ? 'calProfileCalSelectMonth' : 'calV9OpenMonth'}" data-month="${monthPrefix}-01" title="Abrir visão mensal de ${monthNames[mIdx]} ${year}">
                    <span>${monthNames[mIdx]}</span>
                    <small>${year}</small>
                  </button>
                  <span class="cc-cc-month-pill ${monthLessonCount > 0 ? 'has-lessons' : ''}">${monthLessonCount} ${monthLessonCount === 1 ? 'aula' : 'aulas'}</span>
                </div>
                <div class="cc-mini-weekdays">
                  ${shortDays.map((sd) => `<span>${sd[0]}</span>`).join('')}
                </div>
                <div class="cc-cc-month-days">
                  ${Array.from({ length: startDayOfWeek }, () => `<div class="cc-cc-day is-empty"></div>`).join('')}
                  ${Array.from({ length: daysInMonth }, (_, dIdx) => {
                    const day = dIdx + 1;
                    const dateStr = `${monthPrefix}-${String(day).padStart(2, '0')}`;
                    const isToday = dateStr === today();
                    const isSelected = state.selectedDates.has(dateStr);
                    const allDayLessons = lessonsByDate.get(dateStr) || [];
                    const activeDayLessons = allDayLessons.filter((l) => l.status !== 'cancelled');
                    const cancelledDayLessons = allDayLessons.filter((l) => l.status === 'cancelled');
                    const blocks = blocksFor(dateStr, teacher);
                    const pauses = pausesFor(dateStr, null, studentId);
                    const fullBlocked = blocks.some(isFullDayBlock);
                    const primaryLesson = activeDayLessons[0] || cancelledDayLessons[0] || null;

                    let domCls = '';
                    const tipParts = [dateBR(dateStr)];
                    if (pauses.length) {
                      domCls = 'cc-dom-pause';
                      tipParts.push(`Pausa: ${pauses[0].reason}`);
                    } else if (fullBlocked) {
                      domCls = 'cc-dom-blocked';
                      tipParts.push(`Recesso/Bloqueio: ${blocks[0]?.reason || 'Recesso'}`);
                    } else if (activeDayLessons.some((l) => l.status === 'absent_consumed')) {
                      domCls = 'cc-dom-absent';
                    } else if (activeDayLessons.some((l) => l.status === 'needs_reschedule')) {
                      domCls = 'cc-dom-pending';
                    } else if (activeDayLessons.some((l) => l.origin === 'makeup' || l.origin === 'after_end')) {
                      domCls = 'cc-dom-makeup';
                    } else if (activeDayLessons.length && activeDayLessons.every((l) => l.status === 'completed')) {
                      domCls = 'cc-dom-completed';
                    } else if (activeDayLessons.length) {
                      domCls = 'cc-dom-scheduled';
                    } else if (cancelledDayLessons.length) {
                      domCls = 'cc-dom-cancelled';
                    }

                    allDayLessons.forEach((l) => {
                      tipParts.push(`Aula #${l.lesson_number || '?'} ${l.time ? niceTime(l.time) : ''} (${textStatus(l.status)})`);
                    });

                    const numBadge = primaryLesson && primaryLesson.lesson_number
                      ? `<span class="cc-cc-lesson-num">#${Number(primaryLesson.lesson_number)}</span>`
                      : '';

                    return `
                      <div class="cc-cc-day ${domCls} ${isToday ? 'is-today' : ''} ${isSelected ? 'is-multi-selected' : ''}"
                           data-student-cal-date="${dateStr}"
                           data-student-id="${safeAttr(studentId)}"
                           data-student-context="${safeAttr(context)}"
                           title="${safeAttr(tipParts.join(' · '))}">
                        <span class="cc-cc-day-num">${day}</span>
                        ${numBadge}
                      </div>
                    `;
                  }).join('')}
                </div>
              </div>
            `;
          }).join('')}
        </div>
        <div id="ccStudentActionBarHost">${renderStudentFloatingActionBar()}</div>
      </div>
    `;
  }

  function renderMonthView() {
    const month = parse(state.selected);
    month.setDate(1);
    const firstDay = shift(iso(month), -month.getDay());
    const teacher = selectedTeacher();
    const isStudentMode = !!state.studentId;
    if (isStudentMode) {
      state.activeStudentContext = { id: state.studentId, profile: state.studentProfile, context: 'agenda' };
    }

    return `
      <div class="cc-month-wrap" ${isStudentMode ? `data-student-calendar-root="${safeAttr(state.studentId)}" data-student-context="agenda"` : ''}>
        ${isStudentMode ? renderStudentCalendarHeader(state.studentProfile, state.studentId) : ''}
        <div id="calV9MultiSelectBarHost">${renderMultiSelectBar()}</div>
        <div class="cc-month-grid">
          <!-- D80: Cabeçalho dos dias da semana NÃO dispara seleção acidental (use "Só coluna" na barra) -->
          ${shortDays.map((d) => `<div class="cc-month-head-col">${d}</div>`).join('')}

          ${Array.from({ length: 42 }, (_, i) => {
            const d = shift(firstDay, i);
            const isOther = parse(d).getMonth() !== month.getMonth();
            const isToday = d === today();
            const isChosen = d === state.selected;
            const isMultiSelected = state.selectedDates.has(d);
            const lessons = sessionsFor(d, teacher);
            const blocks = blocksFor(d, teacher);
            // D62: Pausas só aparecem no Mês quando em modo aluno
            const pauses = isStudentMode ? pausesFor(d, teacher, state.studentId) : [];
            const fullBlocked = blocks.some(isFullDayBlock);

            const displayPills = lessons.slice(0, 3);
            const moreCount = lessons.length - displayPills.length;
            const hlBlock = blocks.find((b) => b.id === state.highlightedBlockId) || blocks[0];
            const isBlockHighlighted = !!(state.highlightedBlockId && blocks.some((b) => b.id === state.highlightedBlockId));

            return `
              <div class="cc-month-cell ${isOther ? 'is-other-month' : ''} ${isChosen ? 'is-chosen' : ''} ${isMultiSelected ? 'is-multi-selected' : ''} ${isToday ? 'is-today' : ''} ${fullBlocked ? 'is-blocked' : ''} ${isBlockHighlighted ? 'is-block-highlighted' : ''}"
                   ${isStudentMode ? `data-student-cal-date="${d}" data-student-id="${safeAttr(state.studentId)}" data-student-context="agenda"` : `data-action="calV9MonthCellClick"`}
                   data-date="${d}">
                <div class="cc-month-cell-header" ${isStudentMode ? '' : `data-action="calV9MonthCellClick" data-date="${d}"`}>
                  <span class="cc-day-num">${parse(d).getDate()}</span>
                  ${/* D90: Oculta botão "+" em dias bloqueados o dia todo */ !fullBlocked ? `<button type="button" class="cc-day-menu-btn" data-action="calV9OpenDayMenu" data-date="${d}" title="Ações do dia">+</button>` : ''}
                  ${hlBlock ? `<span class="cc-month-block-badge ${isBlockHighlighted ? 'is-highlighted' : ''}" data-action="calBlockDetail" data-id="${hlBlock.id}" data-block-id="${safeAttr(hlBlock.id)}" style="font-size:10px;color:var(--cc-block-text);font-weight:600;cursor:pointer;" title="${safe(hlBlock.reason)}">${safe(hlBlock.reason.length > 14 ? hlBlock.reason.slice(0, 13) + '…' : hlBlock.reason)}</span>` : ''}
                </div>

                ${pauses.map((p) => `
                  <span class="cc-pause-pill" data-action="calPauseDetail" data-id="${p.id}" title="Pausa: ${safe(p.student_name)} - ${safe(p.reason)}">
                    ⏸ ${safe(p.student_name)}
                  </span>
                `).join('')}

                ${displayPills.map((l) => {
                  const statusCls = `cc-status-${l.status}`;
                  const isMakeup = l.origin === 'makeup' || l.origin === 'after_end';
                  const isUnrecorded = l.status === 'scheduled' && l.date && l.date < today();
                  const canDrag = ['scheduled', 'reserved', 'needs_reschedule'].includes(l.status) && (!l.date || l.date >= today()) && (!teacherMode() || l.teacher_id === ui.teacherId);
                  return `
                    <span class="cc-pill ${statusCls} ${isMakeup ? 'is-makeup' : ''} ${isUnrecorded ? 'is-unrecorded' : ''} ${canDrag ? 'is-draggable' : ''}" data-action="calLesson" data-id="${l.id}" data-lesson-time="${safeAttr(niceTime(l.time))}" ${canDrag ? 'draggable="true"' : ''} title="${safe(niceTime(l.time))} ${safe(l.student_name)}${l.has_report ? ' (Com Class Report)' : ''}${isUnrecorded ? ' (Falta registrar)' : ''}">
                      ${safe(niceTime(l.time))} ${isStudentMode ? `Aula #${l.lesson_number || ''}` : safe(l.student_name)}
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

        ${isStudentMode ? `<div id="ccStudentActionBarHost">${renderStudentFloatingActionBar()}</div>` : ''}

        <!-- Selected Day Details below Month Grid (desktop) -->
        <div class="cc-month-day-panel" style="background:var(--cc-bg);border:1px solid var(--cc-border);border-radius:10px;padding:16px;">
          ${v6.dayView ? v6.dayView() : ''}
        </div>
      </div>
    `;
  }

  // --- Year View (General 12 Mini-Months Grid OR C.3 Student Year View) ---
  function renderYearView() {
    if (state.studentId) {
      return renderStudentYearCalendar(state.studentProfile, state.studentId, 'agenda');
    }

    const yr = parse(state.selected).getFullYear();
    const t = selectedTeacher();
    const cacheKey = `${school()}_${yr}_${t || 'all'}_all`;
    const yearError = state.yearErrors[cacheKey];
    const yearData = state.yearCache[cacheKey] || {};
    const months = Array.from({ length: 12 }, (_, i) => ({ year: yr, month: i }));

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
                ${monthNames[mIdx]}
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

  // --- Day View (D86 + D88: passa teacher/student explícitos; oculta bloqueio da escola no modo aluno) ---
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
          ${!state.studentId ? (isPastDay && teacherMode() ? `
            <button type="button" class="btn mini light" disabled title="Bloqueio em data passada não disponível para professor">🔒 Bloquear (passado)</button>
          ` : `
            <button type="button" class="btn mini light" data-action="calDayMenuNewBlock" data-date="${d}" data-teacher="${safeAttr(teacher || '')}">${v6.iconSvg ? v6.iconSvg('lock', 14) : '🔒'} ${isPastDay ? '+ Bloqueio histórico' : '+ Novo bloqueio'}</button>
          `) : ''}
          ${canPauseContext ? `<button type="button" class="btn mini light" data-action="calDayMenuNewPause" data-date="${d}" data-student="${safeAttr(state.studentId || '')}" data-teacher="${safeAttr(teacher || '')}">⏸ + Pausa do aluno</button>` : ''}
          ${!isPastDay ? `<button type="button" class="btn mini light" data-action="calDayMenuNewOneOff" data-date="${d}" data-teacher="${safeAttr(teacher || '')}">+ Horário avulso</button>` : ''}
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

  // --- Legend Bar and Modal (C.4 + D91: paleta distinta e fixa) ---
  function renderLegendBar() {
    return `
      <footer class="cc-legend-bar" aria-label="Legenda de status">
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-scheduled-bg);border-color:var(--cc-scheduled-border);"></span> Agendada</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-completed-bg);border-color:var(--cc-completed-border);"></span> Realizada</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-absent-bg);border-color:var(--cc-absent-border);"></span> Falta cobrada</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-cancelled-bg);border-color:var(--cc-cancelled-border);"></span> Cancelada</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch is-dashed" style="background:var(--cc-pending-bg);border-color:var(--cc-pending-border);"></span> A reagendar</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-makeup-bg);border-color:var(--cc-makeup-border);"></span> Reposição</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-pause-bg);border-color:var(--cc-pause-border);"></span> Pausa do aluno</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-block-stripe);border-color:var(--cc-block-border);"></span> Bloqueio/Recesso</span>
        <span class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-today-ring);border-color:var(--cc-today-ring);"></span> Hoje</span>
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
            <button type="button" class="btn mini ghost" data-action="calV9CloseLegend" title="Fechar (Esc)">✕</button>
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
              <div><strong>Falta cobrada</strong>: ausência do aluno com aula debitada.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-cancelled-bg);border-color:var(--cc-cancelled-border);width:20px;height:20px;"></span>
              <div><strong>Cancelada</strong>: aula cancelada na data original.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch is-dashed" style="background:var(--cc-pending-bg);border-color:var(--cc-pending-border);width:20px;height:20px;"></span>
              <div><strong>A reagendar</strong>: aula pendente de nova data dentro da vigência.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-makeup-bg);border-color:var(--cc-makeup-border);width:20px;height:20px;"></span>
              <div><strong>Reposição</strong>: aula compensatória de falta ou cancelamento.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-pause-bg);border-color:var(--cc-pause-border);width:20px;height:20px;"></span>
              <div><strong>Pausa do aluno</strong>: período de ausência que realoca as aulas dentro da vigência do pacote.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-block-stripe);border-color:var(--cc-block-border);width:20px;height:20px;"></span>
              <div><strong>Bloqueio/Recesso</strong>: indisponibilidade da escola ou professor.</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="cc-legend-swatch" style="background:var(--cc-today-ring);border-color:var(--cc-today-ring);width:20px;height:20px;"></span>
              <div><strong>Hoje</strong>: destaque da data atual (horário de Brasília).</div>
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

  // --- Student Profile Calendar View (Used inside Profile > Aba Calendário — Parte C) ---
  function studentProfileCalendarView(profile, tab = 'year', selectedDate = null) {
    if (!profile) return '';
    state.activeStudentContext = { id: profile.id, profile, context: 'profile' };
    const selDate = selectedDate || today();

    if (tab === 'year') {
      return `
        ${renderStudentYearCalendar(profile, profile.id, 'profile')}
        ${renderLegendBar()}
      `;
    }

    // Month view inside student profile (also supports C.1 floating bar & C.2 drag-select!)
    const stats = getStudentLessonsData(profile, profile.id);
    const month = parse(selDate);
    month.setDate(1);
    const firstDay = shift(iso(month), -month.getDay());
    const teacher = profile.teacher_id || null;

    return `
      <div class="cc-month-wrap" style="margin-top:10px;" data-student-calendar-root="${safeAttr(profile.id)}" data-student-context="profile">
        ${renderStudentCalendarHeader(profile, profile.id)}
        <div class="cc-month-grid">
          ${shortDays.map((d) => `<div class="cc-month-head-col">${d}</div>`).join('')}

          ${Array.from({ length: 42 }, (_, i) => {
            const d = shift(firstDay, i);
            const isOther = parse(d).getMonth() !== month.getMonth();
            const isToday = d === today();
            const isChosen = d === selDate;
            const isSelected = state.selectedDates.has(d);
            const dayLessons = stats.active.filter((l) => l.date === d);
            const blocks = blocksFor(d, teacher);
            const pauses = pausesFor(d, null, profile.id);
            const fullBlocked = blocks.some(isFullDayBlock);

            const displayPills = dayLessons.slice(0, 3);
            const moreCount = dayLessons.length - displayPills.length;

            return `
              <div class="cc-month-cell ${isOther ? 'is-other-month' : ''} ${isChosen ? 'is-chosen' : ''} ${isSelected ? 'is-multi-selected' : ''} ${isToday ? 'is-today' : ''} ${fullBlocked ? 'is-blocked' : ''}"
                   data-student-cal-date="${d}"
                   data-student-id="${safeAttr(profile.id)}"
                   data-student-context="profile"
                   data-date="${d}">
                <div class="cc-month-cell-header">
                  <span class="cc-day-num">${parse(d).getDate()}</span>
                  ${!fullBlocked ? `<button type="button" class="cc-day-menu-btn" data-action="calV9OpenDayMenu" data-date="${d}" data-student="${safeAttr(profile.id)}" data-teacher="${safeAttr(teacher || '')}" title="Ações do dia">+</button>` : ''}
                  ${blocks.length ? `<span class="cc-month-block-badge" data-action="calBlockDetail" data-id="${blocks[0].id}" style="font-size:10px;color:var(--cc-block-text);font-weight:600;cursor:pointer;" title="${safe(blocks[0].reason)}">${safe(blocks[0].reason.slice(0, 12))}</span>` : ''}
                </div>

                ${pauses.map((p) => `
                  <span class="cc-pause-pill" data-action="calPauseDetail" data-id="${p.id}" title="Pausa: ${safe(p.reason)}">
                    ⏸ Pausa (${safe(p.reason)})
                  </span>
                `).join('')}

                ${displayPills.map((l) => {
                  const statusCls = `cc-status-${l.status}`;
                  const isMakeup = l.origin === 'makeup' || l.origin === 'after_end';
                  return `
                    <span class="cc-pill ${statusCls} ${isMakeup ? 'is-makeup' : ''}" data-action="calLesson" data-id="${l.id}" title="${safe(niceTime(l.time))} Aula #${l.lesson_number || ''}${l.has_report ? ' (Com Class Report)' : ''}">
                      ${safe(niceTime(l.time))} Aula #${l.lesson_number || ''} ${l.has_report ? '📖' : ''}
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
        <div id="ccStudentActionBarHost">${renderStudentFloatingActionBar()}</div>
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

  // D88 + C.2: Pausar o aluno em lote (agrupa intervalos, prévia via calendar_student_pause_impact, grava via calendar_create_student_pause — NUNCA calendar_create_block!)
  async function openBatchStudentPauseModal(datesInput, studentIdInput) {
    const sorted = (Array.isArray(datesInput) ? datesInput : [...state.selectedDates]).slice().sort();
    const ctx = getActiveStudentInfo();
    const stId = studentIdInput || ctx?.id || state.studentId;
    if (!stId) {
      toast('Nenhum aluno selecionado para pausa.', true);
      return;
    }
    if (!sorted.length) {
      toast('Selecione ao menos um dia no calendário do aluno.');
      return;
    }
    if (teacherMode() && sorted.some((d) => d < today())) {
      toast('Professor não pode criar pausa com datas passadas. Remova dias passados da seleção.', true);
      return;
    }
    const ranges = groupConsecutiveDates(sorted);
    const stName = ctx?.profile?.name || state.studentData?.name || db.students?.find((s) => s.id === stId)?.full_name || 'Aluno';

    // Prévia obrigatória via calendar_student_pause_impact para cada intervalo
    const rangePreviews = [];
    let totalLessons = [];
    let isDuo = false;
    let partnerName = '';
    let hasPastSkipped = 0;
    let effectiveMode = 'push';
    let contractEndDate = null;

    try {
      for (const rg of ranges) {
        const { data: imp, error } = await sb.rpc('calendar_student_pause_impact', {
          p_school: school(),
          p_student: stId,
          p_from: rg.from,
          p_to: rg.to,
          p_mode: 'push'
        });
        if (error) throw error;
        rangePreviews.push({ range: rg, impact: imp });
        if (Array.isArray(imp?.lessons)) totalLessons = totalLessons.concat(imp.lessons);
        if (imp?.is_duo) {
          isDuo = true;
          if (imp.partner_name) partnerName = imp.partner_name;
        }
        if (imp?.past_skipped_count) hasPastSkipped += Number(imp.past_skipped_count || 0);
        if (imp?.effective_mode) effectiveMode = imp.effective_mode;
        if (imp?.contract_end_date) contractEndDate = imp.contract_end_date;
      }
    } catch (err) {
      toast(err?.message || 'Erro ao calcular prévia da pausa do aluno.', true);
      return;
    }

    const overflowCount = effectiveMode === 'push' ? totalLessons.filter((it) => it.outcome === 'reschedule').length : 0;
    const duoWarn = isDuo
      ? `<div class="inline-note" style="margin-bottom:8px;background:#fef3c7;border-color:#f59e0b;color:#92400e;"><strong>👥 Atenção — matrícula em dupla${partnerName ? ` (com ${safe(partnerName)})` : ''}:</strong> esta pausa afetará as aulas da dupla inteira.</div>`
      : '';
    const pastWarn = hasPastSkipped > 0
      ? `<div class="inline-note" style="margin-bottom:8px;background:#e0f2fe;border-color:#38bdf8;color:#075985;"><strong>Datas passadas preservadas:</strong> ${hasPastSkipped} aula(s) passada(s) não serão alteradas.</div>`
      : '';
    const endWarn = overflowCount > 0
      ? `<div class="inline-note" style="margin-bottom:8px;background:#fef3c7;border-color:#f59e0b;color:#92400e;"><strong>Vigência preservada:</strong> ${overflowCount} aula(s) ultrapassariam o término do contrato${contractEndDate ? ` (${dateBR(contractEndDate)})` : ''} e ficarão pendentes para reagendamento — a data de término do contrato não será estendida.</div>`
      : '';

    const tableHtml = totalLessons.length
      ? `<div class="table-wrap" style="max-height:180px;overflow-y:auto;margin:10px 0;"><table class="data-table"><thead><tr><th>Aula</th><th>Data atual</th><th>O que acontece</th></tr></thead><tbody>${totalLessons.map((it) => `<tr><td><b>#${safe(it.lesson_number)}</b></td><td>${dateBR(it.old_date)} ${safe(it.old_time || '')}</td><td>${it.outcome === 'cancel' ? 'Cancelada (recorrência)' : it.outcome === 'reschedule' ? 'Pendente para reagendamento' : `Empurrada para <strong>${dateBR(it.new_date)} ${safe(it.new_time || '')}</strong>`}</td></tr>`).join('')}</tbody></table></div>`
      : `<p class="muted small" style="margin:8px 0;">Nenhuma aula futura agendada será alterada neste(s) período(s).</p>`;

    showModal(`
      <div class="eyebrow">Pausa do aluno · Prévia do impacto</div>
      <h2>Pausar ${safe(stName)} (${sorted.length} dia${sorted.length === 1 ? '' : 's'})</h2>
      <p class="modal-intro">
        <strong>${ranges.length}</strong> período(s) selecionado(s) · <strong>${totalLessons.length}</strong> aula(s) futura(s) afetada(s).
        Esta ação cria uma <strong>pausa individual do aluno</strong> (nunca um bloqueio da escola).
      </p>
      <div style="max-height:110px;overflow-y:auto;padding:8px 10px;border:1px solid var(--cc-border);border-radius:6px;background:var(--bg-card,#f8fafc);font-size:12px;margin-bottom:10px;">
        ${ranges.map((rg) => `<div>• ${dateBR(rg.from)}${rg.to !== rg.from ? ` a ${dateBR(rg.to)}` : ''}</div>`).join('')}
      </div>
      ${duoWarn}${pastWarn}${endWarn}
      ${tableHtml}
      <form id="ccBatchStudentPauseForm">
        <label class="field">
          <span>Motivo da pausa</span>
          <input name="reason" type="text" maxlength="140" value="Viagem do aluno" required placeholder="Ex.: Viagem, férias da família, atestado">
        </label>
        <div class="form-footer" style="margin-top:16px;">
          <button type="button" class="btn ghost" data-action="close">Cancelar</button>
          <button type="submit" class="btn primary">Confirmar pausa (${sorted.length} dia${sorted.length === 1 ? '' : 's'})</button>
        </div>
      </form>
    `);

    const formEl = document.getElementById('ccBatchStudentPauseForm');
    if (formEl) {
      formEl.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const reason = (formEl.elements.reason?.value || '').trim();
        if (reason.length < 2) {
          toast('Informe o motivo da pausa (mínimo 2 caracteres).', true);
          return;
        }
        const submitBtn = formEl.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.disabled = true;
        try {
          let totalPushed = 0;
          let totalResched = 0;
          let totalCancelled = 0;
          for (const rg of ranges) {
            const { data: res, error } = await sb.rpc('calendar_create_student_pause', {
              p_school: school(),
              p_student: stId,
              p_from: rg.from,
              p_to: rg.to,
              p_reason: reason,
              p_mode: 'push'
            });
            if (error) throw error;
            totalPushed += Number(res?.pushed_count || 0);
            totalResched += Number(res?.reschedule_count || 0);
            totalCancelled += Number(res?.cancelled_count || 0);
          }
          clearSelection(false);
          closeModal();
          const parts = [];
          if (totalPushed > 0) parts.push(`${totalPushed} empurrada(s) dentro da vigência`);
          if (totalResched > 0) parts.push(`${totalResched} pendente(s) para reagendamento`);
          if (totalCancelled > 0) parts.push(`${totalCancelled} cancelada(s)`);
          toast(parts.length ? `Pausa criada para ${stName}: ${parts.join(', ')}.` : `Pausa criada para ${stName} (${sorted.length} dia(s)).`);
          if (v6.reload) await v6.reload();
          else rerender();
        } catch (err) {
          toast(err?.message || 'Erro ao criar pausa do aluno.', true);
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    }
  }

  async function openBatchBlockPreviewModal() {
    // D88: Em modo aluno, nunca cria bloqueio da escola — redireciona para pausa do aluno
    if (state.studentId) {
      return openBatchStudentPauseModal([...state.selectedDates].sort(), state.studentId);
    }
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
          clearSelection(false);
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

  // C.1 + C.2 + D81: Seleção por clique, Shift+clique e arrastar (mouse & toque) no Calendário do Aluno sem re-renderizar a página
  function selectDateRange(a, b, replace = true) {
    const start = a <= b ? a : b;
    const end = a <= b ? b : a;
    if (replace) state.selectedDates.clear();
    let cur = start;
    let guard = 0;
    while (cur <= end && guard < 120) {
      state.selectedDates.add(cur);
      cur = shift(cur, 1);
      guard++;
    }
  }

  function bindStudentDragInteractions() {
    if (typeof document === 'undefined' || document.__cc_student_drag_bound) return;
    document.__cc_student_drag_bound = true;

    const getCellDate = (el) => el?.closest?.('[data-student-cal-date]');
    const isInteractiveChild = (target) => !!target?.closest?.('.cc-pill, .cc-pause-pill, .cc-month-block-badge, .cc-day-menu-btn, .cc-pill-more, button, a');

    document.addEventListener('pointerdown', (e) => {
      if (e.button != null && e.button !== 0) return;
      const cell = getCellDate(e.target);
      if (!cell || isInteractiveChild(e.target)) return;
      const d = cell.dataset.studentCalDate;
      if (!d) return;
      state.dragSelecting = true;
      state.dragAnchorDate = d;
      state.dragMoved = false;
    });

    document.addEventListener('pointermove', (e) => {
      if (!state.dragSelecting || !state.dragAnchorDate) return;
      const under = e.pointerType === 'touch'
        ? document.elementFromPoint(e.clientX, e.clientY)
        : e.target;
      const cell = getCellDate(under);
      if (!cell) return;
      const curDate = cell.dataset.studentCalDate;
      if (!curDate) return;
      if (curDate !== state.dragAnchorDate) {
        state.dragMoved = true;
        selectDateRange(state.dragAnchorDate, curDate, true);
        state.lastSelectedDate = curDate;
        updateSelectionDOM();
      }
    });

    document.addEventListener('pointerup', () => {
      if (!state.dragSelecting) return;
      const moved = state.dragMoved;
      state.dragSelecting = false;
      state.dragAnchorDate = null;
      state.dragMoved = false;
      if (moved) {
        state.suppressNextDateClick = true;
        setTimeout(() => { state.suppressNextDateClick = false; }, 80);
      }
    });

    document.addEventListener('click', (e) => {
      // Ignora cliques dentro de modais ou gavetas abertas
      if (e.target.closest?.('#modal.open, #ccReportDrawerWrap')) return;
      const cell = getCellDate(e.target);
      if (cell) {
        if (isInteractiveChild(e.target)) return;
        if (state.suppressNextDateClick) {
          state.suppressNextDateClick = false;
          return;
        }
        const d = cell.dataset.studentCalDate;
        if (!d) return;
        if (e.shiftKey && state.lastSelectedDate) {
          selectDateRange(state.lastSelectedDate, d, false);
        } else if (state.selectedDates.size === 1 && state.selectedDates.has(d)) {
          state.selectedDates.clear();
          state.lastSelectedDate = null;
        } else {
          state.selectedDates.clear();
          state.selectedDates.add(d);
          state.lastSelectedDate = d;
        }
        updateSelectionDOM();
        return;
      }

      // Clique fora do calendário do aluno e fora da barra flutuante fecha a seleção (C.1)
      if (state.selectedDates.size > 0 && getActiveStudentInfo()) {
        if (e.target.closest?.('#ccStudentActionBar, #ccStudentActionBarHost, [data-student-calendar-root]')) return;
        clearSelection(true);
      }
    });
  }

  // Vincula interações de arrasto do calendário do aluno imediatamente (funciona no Perfil e na Agenda!)
  bindStudentDragInteractions();

  // D58 (3.1 + 3.6): Vincula clique em célula vazia da Semana e arrastar/soltar no grid
  function bindGridInteractions() {
    if (typeof document === 'undefined') return;
    const container = document.querySelector('.cc-container');
    if (!container || container.__cc_grid_bound) return;
    container.__cc_grid_bound = true;

    // 1. Clique em célula vazia da Semana abre o menu do dia (D86: passa teacherId e studentId)
    container.addEventListener('click', (e) => {
      const col = e.target.closest?.('.cc-week-col');
      if (!col) return;
      if (e.target.closest('.cc-card, .cc-free-slot, .cc-block-banner, .cc-overflow-badge, button')) return;
      const d = col.dataset.date;
      if (d && v6.openDayMenu) {
        v6.openDayMenu(d, { teacherId: selectedTeacher(), studentId: state.studentId });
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
    if (state.mode === 'year' && !state.studentId) {
      const yr = parse(state.selected).getFullYear();
      const cacheKey = `${school()}_${yr}_${t || 'all'}_all`;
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

  function closeLegend() {
    if (!state.showLegendModal) return;
    state.showLegendModal = false;
    rerender();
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
    if (name === 'calV9StudentYearNav') {
      const dir = element.dataset.dir;
      const base = element.dataset.base || state.studentYearCursor || (today().slice(0, 7) + '-01');
      if (dir === 'today') {
        state.studentYearCursor = null;
      } else if (dir === 'prevYear') {
        state.studentYearCursor = monthShift(base, -12);
      } else if (dir === 'nextYear') {
        state.studentYearCursor = monthShift(base, 12);
      } else if (dir === 'prevMonth') {
        state.studentYearCursor = monthShift(base, -1);
      } else if (dir === 'nextMonth') {
        state.studentYearCursor = monthShift(base, 1);
      }
      if (state.studentYearCursor) {
        const y1 = Number(state.studentYearCursor.slice(0, 4));
        await Promise.all([loadYearSummary(y1).catch(() => {}), loadYearSummary(y1 + 1).catch(() => {})]);
      }
      rerender();
      return;
    }
    if (name === 'calV9RetryStudentProfile') {
      if (state.studentId) {
        await setStudentMode(state.studentId, { mode: state.mode, date: state.selected });
      }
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
      // D81: atualiza apenas DOM de seleção sem saltar o scroll
      updateSelectionDOM();
      return;
    }
    if (name === 'calV9ClearSelectedDates') {
      // D81: limpa seleção no DOM sem re-renderizar a página inteira
      clearSelection(true);
      return;
    }
    if (name === 'calV9FilterSelectedWeekday') {
      const wd = Number(element.dataset.weekday);
      if (!Number.isInteger(wd)) return;
      const filtered = [...state.selectedDates].filter((d) => parse(d).getDay() === wd);
      state.selectedDates = new Set(filtered);
      updateSelectionDOM();
      return;
    }
    if (name === 'calV9BatchBlockSelected') {
      return openBatchBlockPreviewModal();
    }
    // C.1: Ações da barra flutuante do Calendário do Aluno
    if (name === 'calV9BarSchedule') {
      const d = element.dataset.date || [...state.selectedDates].sort()[0];
      const stId = element.dataset.student || getActiveStudentInfo()?.id;
      if (d && v6.openStudentScheduleModal) return v6.openStudentScheduleModal(d, stId);
      return;
    }
    if (name === 'calV9BarPause') {
      const sorted = [...state.selectedDates].sort();
      const stId = element.dataset.student || getActiveStudentInfo()?.id;
      if (!sorted.length || !stId) return;
      if (sorted.length === 1 && v6.newStudentPauseModal) {
        return v6.newStudentPauseModal(stId, sorted[0], { toDate: sorted[0], teacherId: selectedTeacher() });
      }
      return openBatchStudentPauseModal(sorted, stId);
    }
    if (name === 'calV9BarReschedule') {
      const lId = element.dataset.id;
      if (lId && v6.reschedule) return v6.reschedule(lId);
      return;
    }
    if (name === 'calV9BarCancel') {
      const lId = element.dataset.id;
      if (lId && v6.action) return v6.action('calCancelLesson', { dataset: { id: lId } });
      return;
    }
    if (name === 'calV9BarViewDay') {
      const d = element.dataset.date || [...state.selectedDates].sort()[0];
      const ctx = getActiveStudentInfo();
      if (!d) return;
      if (ctx?.context === 'agenda') {
        clearSelection(false);
        state.selected = d;
        if (v6.setSelected) v6.setSelected(d);
        await setMode('day');
        return;
      }
      if (v6.openDayMenu) {
        return v6.openDayMenu(d, { teacherId: ctx?.profile?.teacher_id || selectedTeacher(), studentId: ctx?.id || null });
      }
      return;
    }
    if (name === 'calV9BarOnlyColumn') {
      const anchor = element.dataset.date || state.lastSelectedDate || [...state.selectedDates].sort()[0];
      if (!anchor) return;
      const dt = parse(anchor);
      const yr = dt.getFullYear();
      const mo = dt.getMonth();
      const wd = dt.getDay();
      const daysInMonth = new Date(yr, mo + 1, 0).getDate();
      state.selectedDates.clear();
      for (let day = 1; day <= daysInMonth; day++) {
        const dStr = `${yr}-${String(mo + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        if (parse(dStr).getDay() === wd) state.selectedDates.add(dStr);
      }
      state.lastSelectedDate = anchor;
      updateSelectionDOM();
      return;
    }
    if (name === 'calV9MonthCellClick') {
      const targetDate = element.dataset.date;
      if (!targetDate) return;
      // D58 (3.2) + D81: Shift+clique seleciona intervalo de dias; modo multi-seleção alterna sem saltar scroll
      if (event?.shiftKey) {
        event.preventDefault();
        state.multiSelectMode = true;
        const anchor = state.lastSelectedDate || state.selected || targetDate;
        selectDateRange(anchor, targetDate, false);
        state.lastSelectedDate = targetDate;
        updateSelectionDOM();
        return;
      }
      if (state.multiSelectMode) {
        if (state.selectedDates.has(targetDate)) state.selectedDates.delete(targetDate);
        else state.selectedDates.add(targetDate);
        state.lastSelectedDate = targetDate;
        updateSelectionDOM();
        return;
      }
      state.lastSelectedDate = targetDate;
      if (v6.openDayMenu) return v6.openDayMenu(targetDate, { teacherId: selectedTeacher(), studentId: state.studentId });
      return;
    }
    if (name === 'calV9ToggleLegend') {
      state.showLegendModal = !state.showLegendModal;
      rerender();
      return;
    }
    if (name === 'calV9CloseLegend') {
      closeLegend();
      return;
    }
    if (name === 'calV9OpenDay') {
      if (event) event.stopPropagation();
      const targetDate = element.dataset.date || state.selected;
      state.selected = targetDate;
      if (v6.setSelected) v6.setSelected(targetDate);
      await setMode('day');
      return;
    }
    if (name === 'calV9TeacherChange') {
      // D79 + D80: Limpa seleção e atualiza filtro de professor sem travar
      clearSelection(false);
      state.teacher = element.value;
      rerender();
      await loadUnrecordedLessons(true);
      if (state.mode === 'year' && !state.studentId) {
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
        await v6.openStudent(sid, true, { tab: 'sobre' });
      }
      return;
    }
    if (name === 'calV9OpenStudentReschedule') {
      const sid = element.dataset.id;
      if (v6.openStudent) {
        if (v6.setStudentLessonsTab) v6.setStudentLessonsTab('pending');
        await v6.openStudent(sid, true, { tab: 'calendario' });
      }
      return;
    }
    if (name === 'calV9OpenPending') {
      // D90: Card "Aulas a reagendar" clicável abre fila de reagendamento filtrada pelo professor/aluno ativo
      if (v6.openPendingReschedulesModal) {
        return v6.openPendingReschedulesModal({
          teacherId: selectedTeacher(),
          studentId: state.studentId || state.activeStudentContext?.id || null
        });
      }
      return;
    }
    if (name === 'calV9OpenDayMenu') {
      if (event) event.stopPropagation();
      const targetDate = element.dataset.date || state.selected;
      const stId = element.dataset.student || state.studentId || null;
      const tcId = element.dataset.teacher || selectedTeacher();
      if (v6.openDayMenu) return v6.openDayMenu(targetDate, { teacherId: tcId, studentId: stId });
      return;
    }
    if (name === 'calV9NewPause') {
      const targetDate = element.dataset.date || state.selected;
      if (v6.newStudentPauseModal) return v6.newStudentPauseModal(state.studentId, targetDate, { teacherId: selectedTeacher() });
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
      setHighlightedBlock,
      setStudentMode,
      clearStudentMode,
      clearSelection,
      closeLegend,
      updateSelectionDOM,
      invalidateCaches,
      dropLessonTo,
      getState: () => state,
      loadYearSummary,
      ensureStudentYearsLoaded,
      ensureYearLoaded,
      loadUnrecordedLessons,
      openBatchStudentPauseModal,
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
    setHighlightedBlock,
    setStudentMode,
    clearStudentMode,
    clearSelection,
    closeLegend,
    updateSelectionDOM,
    invalidateCaches,
    dropLessonTo,
    loadYearSummary,
    ensureStudentYearsLoaded,
    ensureYearLoaded,
    loadUnrecordedLessons,
    openBatchStudentPauseModal,
    studentProfileCalendarView,
    getState: () => state,
    isV9Enabled: () => true,
    classReport
  };
}
