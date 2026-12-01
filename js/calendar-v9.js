import { createClassReport } from './class-report.js?v=8.9.1';

// Campanella v9 — Novo Componente de Calendário (Inspirado no Class Calendar)
// Versão 8.9.1 — Fase 5: Link do Aluno sem Login (Portal Simples)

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

  let state = {
    selected: today(),
    mode: localStorage.getItem('campanella:cal:mode') || (typeof window !== 'undefined' && window.innerWidth < 640 ? 'day' : 'week'),
    teacher: 'all',
    studentId: null,
    studentData: null,
    studentProfile: null,
    searchQuery: '',
    searchActiveIndex: -1,
    searchOpen: false,
    yearCache: {},
    loadingYear: false,
    showLegendModal: false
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
    const v6Teacher = v6.selectedTeacher ? v6.selectedTeacher() : null;
    if (state.teacher && state.teacher !== 'all') return state.teacher;
    return v6Teacher;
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

  // Year Summary RPC caller with caching
  async function loadYearSummary(year, force = false) {
    const t = selectedTeacher();
    const cacheKey = `${school()}_${year}_${t || 'all'}_${state.studentId || 'all'}`;
    if (!force && state.yearCache[cacheKey]) return state.yearCache[cacheKey];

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
      state.yearCache[cacheKey] = map;
      return map;
    } catch (err) {
      console.error('Erro ao carregar resumo anual:', err);
      return {};
    } finally {
      state.loadingYear = false;
    }
  }

  // Keyboard shortcut listener
  if (typeof window !== 'undefined' && !window.__campanella_v9_shortcuts_bound) {
    window.__campanella_v9_shortcuts_bound = true;
    window.addEventListener('keydown', (e) => {
      const activeTag = document.activeElement?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag) || document.activeElement?.isContentEditable) return;
      if (localStorage.getItem('campanella:cal:v9') !== 'true') return;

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
  if (typeof document !== 'undefined' && !window.__cc_doc_click_bound) {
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

  function setMode(mode) {
    state.mode = mode;
    localStorage.setItem('campanella:cal:mode', mode);
    syncRouteURL();
    if (mode === 'year') {
      const yr = parse(state.selected).getFullYear();
      loadYearSummary(yr).then(() => {
        if (teacherMode()) v6.renderCalendar();
        else render();
      });
    } else {
      if (teacherMode()) v6.renderCalendar();
      else render();
    }
  }

  function setPeriod(dir) {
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
        loadYearSummary(d.getFullYear());
      }
    } else if (dir === 'next') {
      if (state.mode === 'day') state.selected = shift(state.selected, 1);
      else if (state.mode === 'week') state.selected = shift(state.selected, 7);
      else if (state.mode === 'month') state.selected = monthShift(state.selected, 1);
      else if (state.mode === 'year') {
        const d = parse(state.selected);
        d.setFullYear(d.getFullYear() + 1);
        state.selected = iso(d);
        loadYearSummary(d.getFullYear());
      }
    }
    syncRouteURL();
    if (v6.setSelected) v6.setSelected(state.selected);
    if (state.mode === 'year') {
      loadYearSummary(parse(state.selected).getFullYear()).then(() => {
        if (teacherMode()) v6.renderCalendar();
        else render();
      });
    } else {
      if (teacherMode()) v6.renderCalendar();
      else render();
    }
  }

  function setDate(dateStr) {
    if (!dateStr) return;
    state.selected = dateStr;
    if (v6.setSelected) v6.setSelected(dateStr);
    syncRouteURL();
    if (state.mode === 'year') {
      loadYearSummary(parse(state.selected).getFullYear()).then(() => {
        if (teacherMode()) v6.renderCalendar();
        else render();
      });
    } else {
      if (teacherMode()) v6.renderCalendar();
      else render();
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
    if (opts.date) state.selected = opts.date;

    syncRouteURL();

    // Fetch full student profile asynchronously to populate habitual slots, contracts, done/total
    try {
      const profile = await v6.openStudent(studentId, false);
      state.studentProfile = profile;
      if (!state.studentData && profile) {
        state.studentData = {
          student_id: profile.id,
          name: profile.name,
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

    if (teacherMode()) v6.renderCalendar();
    else render();
  }

  function clearStudentMode() {
    state.studentId = null;
    state.studentData = null;
    state.studentProfile = null;
    state.searchQuery = '';
    state.searchOpen = false;
    state.searchActiveIndex = -1;
    syncRouteURL();
    if (teacherMode()) v6.renderCalendar();
    else render();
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
    const studentChipMarkup = state.studentId ? `
      <div class="cc-student-chip">
        <span>Vendo: <strong>${safe(studentName)}</strong></span>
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
      periodLabel = 'no ano';
      const curYear = String(parse(state.selected).getFullYear());
      periodCount = getSnapshot().lessons.filter((l) =>
        l.status !== 'cancelled' && l.date && l.date.slice(0, 4) === curYear && (!teacher || l.teacher_id === teacher) &&
        (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id))
      ).length;
    }

    const totalStudents = state.studentId
      ? (Number(state.studentData?.total) || 1)
      : getSnapshot().students.filter((s) => !teacher || s.teacher_id === teacher).length;

    const studentLabel = state.studentId ? 'Aulas do pacote' : 'Alunos vinculados';

    const unrecorded = getSnapshot().lessons.filter((l) =>
      l.status === 'scheduled' && l.date && l.date < today() && (!teacher || l.teacher_id === teacher) &&
      (!state.studentId || l.student_id === state.studentId || l.student2_id === state.studentId || (state.studentData?.contract_id && l.contract_id === state.studentData.contract_id))
    );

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
        <div class="cc-metric-card cc-metric-unrecorded ${unrecorded.length > 0 ? 'has-unrecorded attention' : ''}" data-action="calV9OpenUnrecorded" title="Aulas passadas ainda sem registro de presença/report. Clique para abrir lista.">
          <strong>${unrecorded.length}</strong>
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

    // Pending reschedules
    const pending = Number(s.pending) || profile?.contracts?.reduce((n, c) => n + (c.lessons || []).filter((l) => l.status === 'needs_reschedule').length, 0) || 0;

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

        <!-- Alerta de Reagendamento se houver -->
        ${pending > 0 ? `
          <div class="cc-drawer-pending-box">
            <span>⚠️ <strong>${pending}</strong> aula(s) a reagendar</span>
            <button type="button" class="btn mini light" data-action="calV9OpenStudentReschedule" data-id="${safeAttr(s.student_id || state.studentId)}">Reagendar</button>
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

    // Current time indicator position
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const nowTopPercent = nowMinutes >= min && nowMinutes <= maxHour * 60
      ? ((nowMinutes - min) / totalMinutes) * 100
      : null;

    // Separate full day blocks from partial blocks
    const fullBlocks = weekDates.map((d) => blocksFor(d, teacher).filter(isFullDayBlock));
    const hasAnyFullBlock = fullBlocks.some((bList) => bList.length > 0);

    // Week pauses
    const weekPauses = weekDates.map((d) => pausesFor(d, teacher, state.studentId));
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
              <div class="cc-week-day-title ${isToday ? 'is-today' : ''}" data-action="calV9OpenDayMenu" data-date="${d}" title="Clique para abrir opções do dia (+ Bloqueio, + Pausa)">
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

        <!-- Student Pauses (if any) -->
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

        <!-- Week Body with Timelines -->
        <div class="cc-week-body">
          <div class="cc-time-col">
            ${hours.map((h) => `
              <div class="cc-time-slot">
                <span>${String(h).padStart(2, '0')}:00</span>
              </div>
            `).join('')}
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

            return `
              <div class="cc-week-col" data-date="${d}">
                ${hours.map((h) => `<div class="cc-hour-line" style="top:${((h - min) / totalMinutes) * 100}%"></div>`).join('')}

                ${isToday && nowTopPercent != null ? `<div class="cc-now-indicator" style="top:${nowTopPercent}%"></div>` : ''}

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
                  return `<div class="cc-free-slot" style="top:${top}%;height:${height}%;" data-action="calSlotDetails" data-id="${s.id}"><span>${safe(niceTime(s.time))} Livre</span></div>`;
                }).join('') : ''}

                <!-- Lessons -->
                ${lessons.map((l) => {
                  const sTime = asMinutes(l.time);
                  if (sTime == null) return '';
                  const top = ((sTime - min) / totalMinutes) * 100;
                  const height = Math.max(7, (Number(l.duration || 60) / totalMinutes) * 100);
                  const statusCls = `cc-status-${l.status}`;
                  const isMakeup = l.origin === 'makeup' || l.origin === 'after_end';
                  const isUnrecorded = l.status === 'scheduled' && l.date && l.date < today();
                  return `
                    <button type="button" class="cc-card ${statusCls} ${isUnrecorded ? 'is-unrecorded' : ''}" style="top:${top}%;height:${height}%;" data-action="calLesson" data-id="${l.id}">
                      <strong>${isMakeup ? '↺ ' : ''}${safe(l.student_name)} ${l.has_report ? '📖' : ''}</strong>
                      <span>${safe(niceTime(l.time))} · Aula ${l.lesson_number}/${safe(l.total || '?')}</span>
                      <small>${safe(textStatus(l.status))}${isUnrecorded ? ' · <span class="cc-unrecorded-badge">Falta registrar</span>' : ''}</small>
                    </button>
                  `;
                }).join('')}

                <!-- CRM Interviews (hidden in student mode) -->
                ${interviews.map((iv) => {
                  const sTime = asMinutes(iv.time);
                  if (sTime == null) return '';
                  const top = ((sTime - min) / totalMinutes) * 100;
                  const height = Math.max(6, (Number(iv.duration || 30) / totalMinutes) * 100);
                  return `
                    <button type="button" class="cc-card cc-status-interview" style="top:${top}%;height:${height}%;" data-action="calInterview" data-id="${iv.id}">
                      <strong>Entrevista · ${safe(iv.student_name)}</strong>
                      <span>${safe(niceTime(iv.time))} · ${Number(iv.duration || 30)} min</span>
                      <small>${iv.state === 'completed' ? 'Realizada' : 'Agendada'}</small>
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
  function renderMonthView() {
    const month = parse(state.selected);
    month.setDate(1);
    const firstDay = shift(iso(month), -month.getDay());
    const teacher = selectedTeacher();

    return `
      <div class="cc-month-wrap">
        <div class="cc-month-grid">
          ${shortDays.map((d) => `<div class="cc-month-head-col">${d}</div>`).join('')}

          ${Array.from({ length: 42 }, (_, i) => {
            const d = shift(firstDay, i);
            const isOther = parse(d).getMonth() !== month.getMonth();
            const isToday = d === today();
            const isChosen = d === state.selected;
            const lessons = sessionsFor(d, teacher);
            const interviews = interviewsFor(d, teacher);
            const blocks = blocksFor(d, teacher);
            const pauses = pausesFor(d, teacher, state.studentId);
            const fullBlocked = blocks.some(isFullDayBlock);

            const displayPills = lessons.slice(0, 3);
            const moreCount = lessons.length - displayPills.length;

            return `
              <div class="cc-month-cell ${isOther ? 'is-other-month' : ''} ${isChosen ? 'is-chosen' : ''} ${isToday ? 'is-today' : ''} ${fullBlocked ? 'is-blocked' : ''}" data-action="calV9OpenDayMenu" data-date="${d}">
                <div class="cc-month-cell-header" data-action="calV9OpenDayMenu" data-date="${d}">
                  <span class="cc-day-num">${parse(d).getDate()}</span>
                  <button type="button" class="cc-day-menu-btn" data-action="calV9OpenDayMenu" data-date="${d}" title="Ações do dia (+ Bloqueio, + Pausa)">+</button>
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
                  return `
                    <span class="cc-pill ${statusCls} ${isUnrecorded ? 'is-unrecorded' : ''}" data-action="calLesson" data-id="${l.id}" title="${safe(niceTime(l.time))} ${safe(l.student_name)}${l.has_report ? ' (Com Class Report)' : ''}${isUnrecorded ? ' (Falta registrar)' : ''}">
                      ${safe(niceTime(l.time))} ${safe(l.student_name)}
                      ${l.has_report ? '<span class="cc-has-report-icon" title="Possui Class Report">📖</span>' : ''}
                      ${isUnrecorded ? '<span class="cc-unrecorded-badge" title="Falta registrar aula">!</span>' : ''}
                    </span>
                  `;
                }).join('')}

                ${moreCount > 0 ? `<span class="cc-pill-more">+${moreCount} mais</span>` : ''}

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
    const yearData = state.yearCache[cacheKey] || {};
    const months = getYearMonthsToRender();

    return `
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
                    // Check local lessons if year cache wasn't loaded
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
    const pauses = pausesFor(d, teacher, state.studentId);

    return `
      <div style="background:var(--cc-bg);border:1px solid var(--cc-border);border-radius:10px;padding:20px;">
        <div class="cc-day-actions-bar">
          <button type="button" class="btn mini light" data-action="calDayMenuNewBlock" data-date="${d}">${v6.iconSvg ? v6.iconSvg('lock', 14) : '🔒'} + Novo bloqueio</button>
          <button type="button" class="btn mini light" data-action="calDayMenuNewPause" data-date="${d}">⏸ + Pausa do aluno</button>
          <button type="button" class="btn mini light" data-action="calDayMenuNewOneOff" data-date="${d}">+ Horário avulso</button>
        </div>

        ${pauses.map((p) => `
          <div class="cc-pause-alert-card">
            <div class="cc-pause-alert-info">
              <strong>⏸ Aluno em pausa: ${safe(p.student_name)}</strong>
              <small>${safe(p.reason)} · De ${dateBR(p.from)} a ${dateBR(p.to)} (${p.affected_count || 0} aula(s) empurrada(s))</small>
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

  // --- Main View Entrypoint ---
  function view() {
    if (state.mode === 'year') {
      const yr = parse(state.selected).getFullYear();
      const t = selectedTeacher();
      const cacheKey = `${school()}_${yr}_${t || 'all'}_${state.studentId || 'all'}`;
      if (!state.yearCache[cacheKey] && !state.loadingYear) {
        loadYearSummary(yr).then(() => {
          if (teacherMode()) v6.renderCalendar();
          else render();
        });
      }
    }

    setTimeout(bindCombobox, 0);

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
      setMode(mode);
      return;
    }
    if (name === 'calV9Nav') {
      const dir = element.dataset.dir;
      setPeriod(dir);
      return;
    }
    if (name === 'calV9OpenMonth') {
      const targetDate = element.dataset.month;
      state.selected = targetDate;
      setMode('month');
      return;
    }
    if (name === 'calV9SelectDay') {
      const targetDate = element.dataset.date;
      state.selected = targetDate;
      setMode('month');
      return;
    }
    if (name === 'calV9ToggleLegend') {
      state.showLegendModal = !state.showLegendModal;
      if (teacherMode()) v6.renderCalendar();
      else render();
      return;
    }
    if (name === 'calV9CloseLegend') {
      state.showLegendModal = false;
      if (teacherMode()) v6.renderCalendar();
      else render();
      return;
    }
    if (name === 'calSwitchToClassic') {
      localStorage.setItem('campanella:cal:v9', 'false');
      toast('Retornando ao calendário clássico.');
      if (teacherMode()) v6.renderCalendar();
      else render();
      return;
    }
    if (name === 'calSwitchToV9') {
      localStorage.setItem('campanella:cal:v9', 'true');
      toast('Novo calendário V9 ativado.');
      if (teacherMode()) v6.renderCalendar();
      else render();
      return;
    }
    if (name === 'calV9TeacherChange') {
      state.teacher = element.value;
      if (state.mode === 'year') {
        loadYearSummary(parse(state.selected).getFullYear(), true).then(() => {
          if (teacherMode()) v6.renderCalendar();
          else render();
        });
      } else {
        if (teacherMode()) v6.renderCalendar();
        else render();
      }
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
      const teacher = selectedTeacher();
      const unrecorded = getSnapshot().lessons.filter((l) =>
        l.status === 'scheduled' && l.date && l.date < today() && (!teacher || l.teacher_id === teacher)
      );
      classReport.openUnrecordedModal(unrecorded, { onSaved: () => v6.renderCalendar() });
      return;
    }
    if (name === 'calOpenClassReport' || name === 'calV9OpenReport') {
      const lId = element.dataset.id;
      classReport.openDrawer(lId, { onSaved: () => v6.renderCalendar() });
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
      getState: () => state,
      loadYearSummary,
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
    loadYearSummary,
    studentProfileCalendarView,
    getState: () => state,
    isV9Enabled: () => localStorage.getItem('campanella:cal:v9') === 'true',
    classReport
  };
}
