// Campanella v9 — Novo Componente de Calendário (Inspirado no Class Calendar)
// Versão 8.8.0 — Fase 1: Visões Semana, Mês e Ano

export function createCalendarV9({
  sb,
  ui,
  db,
  safe,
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
    getSnapshot().lessons.filter((l) => l.date === date && (!teacher || l.teacher_id === teacher) && l.status !== 'cancelled')
      .sort((a, b) => niceTime(a.time).localeCompare(niceTime(b.time)));

  const interviewsFor = (date, teacher = null) =>
    (getSnapshot().interviews || []).filter((a) => a.date === date && (!teacher || a.teacher_id === teacher) && ['scheduled', 'completed'].includes(a.state))
      .sort((a, b) => niceTime(a.time).localeCompare(niceTime(b.time)));

  const blocksFor = (date, teacher = null) =>
    getSnapshot().blocks.filter((b) => {
      const from = b.from || b.start_date || b.date_from;
      const to = b.to || b.end_date || b.date_to;
      return date >= from && date <= to && (!teacher || !b.teacher_id || b.teacher_id === teacher);
    });

  // Year Summary RPC caller with caching
  async function loadYearSummary(year, force = false) {
    const t = selectedTeacher();
    const cacheKey = `${school()}_${year}_${t || 'all'}`;
    if (!force && state.yearCache[cacheKey]) return state.yearCache[cacheKey];

    state.loadingYear = true;
    try {
      const { data, error } = await sb.rpc('calendar_year_summary', {
        p_school: school(),
        p_year: Number(year),
        p_teacher: t || null,
        p_student: null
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

  function setMode(mode) {
    state.mode = mode;
    localStorage.setItem('campanella:cal:mode', mode);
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

    return `
      <div class="cc-toolbar">
        <div class="cc-toolbar-left">
          <div class="actions" style="display:flex;gap:4px">
            <button type="button" class="btn mini ghost" data-action="calV9Nav" data-dir="prev" title="Período anterior (←)">‹</button>
            <button type="button" class="btn mini ghost" data-action="calV9Nav" data-dir="today" title="Hoje (T)">Hoje</button>
            <button type="button" class="btn mini ghost" data-action="calV9Nav" data-dir="next" title="Próximo período (→)">›</button>
          </div>
          <span class="cc-nav-title">${safe(title)}</span>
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
          <input type="text" class="input mini" placeholder="Buscar aluno..." disabled style="opacity:0.6;cursor:not-allowed;width:130px;" title="Busca de aluno estará ativa na Fase 2" />
          <button type="button" class="btn mini light" data-action="calV9ToggleLegend">Legenda</button>
          <button type="button" class="btn mini" data-action="calNewOneOff">${iconSvg ? iconSvg('plus', 14) : '+'} Horário avulso</button>
        </div>
      </div>
    `;
  }

  function renderMetrics() {
    const teacher = selectedTeacher();
    const upcoming = getSnapshot().lessons.filter((l) => l.status === 'scheduled' && l.date === today() && (!teacher || l.teacher_id === teacher)).length;
    const pending = getSnapshot().lessons.filter((l) => l.status === 'needs_reschedule' && (!teacher || l.teacher_id === teacher)).length;
    const totalStudents = getSnapshot().students.filter((s) => !teacher || s.teacher_id === teacher).length;

    let periodCount = 0;
    let periodLabel = 'no período';
    if (state.mode === 'day') {
      periodLabel = 'no dia';
      periodCount = sessionsFor(state.selected, teacher).length;
    } else if (state.mode === 'week') {
      periodLabel = 'na semana';
      const s = startOfWeek(state.selected);
      const weekDates = Array.from({ length: 7 }, (_, i) => shift(s, i));
      periodCount = getSnapshot().lessons.filter((l) => l.status !== 'cancelled' && weekDates.includes(l.date) && (!teacher || l.teacher_id === teacher)).length;
    } else if (state.mode === 'month') {
      periodLabel = 'no mês';
      const curMonth = state.selected.slice(0, 7);
      periodCount = getSnapshot().lessons.filter((l) => l.status !== 'cancelled' && l.date && l.date.slice(0, 7) === curMonth && (!teacher || l.teacher_id === teacher)).length;
    } else if (state.mode === 'year') {
      periodLabel = 'no ano';
      const curYear = String(parse(state.selected).getFullYear());
      periodCount = getSnapshot().lessons.filter((l) => l.status !== 'cancelled' && l.date && l.date.slice(0, 4) === curYear && (!teacher || l.teacher_id === teacher)).length;
    }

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
          <span>Alunos vinculados</span>
        </div>
        <div class="cc-metric-card ${pending ? 'attention' : ''}">
          <strong>${pending}</strong>
          <span>Aulas a reagendar</span>
        </div>
      </div>
    `;
  }

  function renderLegendBar() {
    return `
      <div class="cc-legend-bar">
        <span style="font-weight:700;color:var(--cc-muted);margin-right:4px;">Legenda:</span>
        <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-scheduled-bg);border-color:var(--cc-scheduled-border)"></span> Agendada</div>
        <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-reserved-bg);border:1px dashed var(--cc-reserved-border)"></span> Pré-reserva</div>
        <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-completed-bg);border-color:var(--cc-completed-border)"></span> Realizada</div>
        <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-absent-bg);border-color:var(--cc-absent-border)"></span> Falta</div>
        <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-pending-bg);border-color:var(--cc-pending-border)"></span> A reagendar</div>
        <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-makeup-bg);border-color:var(--cc-makeup-border)"></span> ↺ Reposição</div>
        <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-block-stripe);border-color:var(--cc-border)"></span> Bloqueio / Recesso</div>
        <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-interview-bg);border-color:var(--cc-interview-border)"></span> Entrevista</div>
      </div>
    `;
  }

  function renderLegendModal() {
    return `
      <div class="cc-popover-overlay" data-action="calV9CloseLegend">
        <div class="cc-popover-card" onclick="event.stopPropagation()">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
            <h3 style="margin:0;font-size:16px;">Legenda do Calendário</h3>
            <button type="button" class="btn mini ghost" data-action="calV9CloseLegend">✕</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;font-size:13px;">
            <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-scheduled-bg);border-color:var(--cc-scheduled-border)"></span> <b>Agendada:</b> Aula confirmada com professor</div>
            <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-reserved-bg);border:1px dashed var(--cc-reserved-border)"></span> <b>Pré-reserva:</b> Aguardando assinatura de contrato</div>
            <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-completed-bg);border-color:var(--cc-completed-border)"></span> <b>Realizada:</b> Presença registrada</div>
            <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-absent-bg);border-color:var(--cc-absent-border)"></span> <b>Falta contabilizada:</b> Ausência sem reposição</div>
            <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-pending-bg);border-color:var(--cc-pending-border)"></span> <b>A reagendar:</b> Cancelamento com direito a reposição</div>
            <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-makeup-bg);border-color:var(--cc-makeup-border)"></span> <b>Reposição:</b> Aula originada de reagendamento (↺)</div>
            <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-block-stripe);border-color:var(--cc-border)"></span> <b>Bloqueio / Recesso:</b> Período sem aulas na escola ou professor</div>
            <div class="cc-legend-item"><span class="cc-legend-swatch" style="background:var(--cc-interview-bg);border-color:var(--cc-interview-border)"></span> <b>Entrevista:</b> Agendamento comercial do CRM</div>
          </div>
          <div style="margin-top:20px;text-align:right;">
            <button type="button" class="btn light mini" data-action="calV9CloseLegend">Entendido</button>
          </div>
        </div>
      </div>
    `;
  }

  // --- Week View ---
  function renderWeekView() {
    const dates = Array.from({ length: 7 }, (_, i) => shift(startOfWeek(state.selected), i));
    const teacher = selectedTeacher();
    const lessonPool = dates.flatMap((d) => sessionsFor(d, teacher));
    const interviewPool = dates.flatMap((d) => interviewsFor(d, teacher));
    const slotPool = getSnapshot().slots.filter(
      (s) => s.active && (teacher === null || s.teacher_id === teacher) &&
        ((s.slot_date && dates.includes(s.slot_date)) || (s.slot_date === null && dates.some((d) => parse(d).getDay() === s.weekday)))
    );

    let min = 8 * 60;
    let max = 20 * 60;
    for (const l of lessonPool) {
      const start = asMinutes(l.time);
      if (start != null) {
        min = Math.min(min, start - 60);
        max = Math.max(max, start + Number(l.duration || 60) + 60);
      }
    }
    for (const iv of interviewPool) {
      const start = asMinutes(iv.time);
      if (start != null) {
        min = Math.min(min, start - 60);
        max = Math.max(max, start + Number(iv.duration || 30) + 60);
      }
    }
    for (const s of slotPool) {
      const start = asMinutes(s.time);
      if (start != null) {
        min = Math.min(min, start - 60);
        max = Math.max(max, start + Number(s.duration || 60) + 60);
      }
    }
    min = Math.max(6 * 60, Math.floor(min / 60) * 60);
    max = Math.min(23 * 60, Math.ceil(max / 60) * 60);
    if (max - min < 8 * 60) max = min + 8 * 60;

    const hoursCount = Math.max(1, Math.round((max - min) / 60));
    const hours = Array.from({ length: hoursCount }, (_, i) => min + i * 60);
    const totalMinutes = max - min;

    // Current time indicator calculation
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const isNowVisible = nowMinutes >= min && nowMinutes <= max;
    const nowTopPercent = isNowVisible ? ((nowMinutes - min) / totalMinutes) * 100 : null;

    return `
      <div class="cc-week-grid">
        <!-- Week Header -->
        <div class="cc-week-head">
          <div class="cc-week-head-spacer"></div>
          ${dates.map((d) => {
            const dayNum = parse(d).getDay();
            const isToday = d === today();
            return `
              <div class="cc-week-day-title ${isToday ? 'is-today' : ''}" data-action="calOpenDay" data-date="${d}">
                <b>${shortDays[dayNum]}</b>
                <span>${parse(d).getDate()}</span>
              </div>
            `;
          }).join('')}
        </div>

        <!-- All Day Row (Blocks) -->
        <div class="cc-week-allday-row">
          <div class="cc-week-allday-label">Dia todo</div>
          ${dates.map((d) => {
            const blocks = blocksFor(d, teacher).filter(isFullDayBlock);
            return `
              <div class="cc-week-allday-cell">
                ${blocks.map((b) => `<div class="cc-block-banner" data-action="calBlockDetail" data-id="${b.id}" title="${safe(b.reason)}">${safe(b.reason)}</div>`).join('')}
              </div>
            `;
          }).join('')}
        </div>

        <!-- Week Body with Time Labels -->
        <div class="cc-week-body">
          <div class="cc-week-time-col">
            ${hours.map((h) => `<div class="cc-time-label" style="top:${((h - min) / totalMinutes) * 100}%">${String(Math.floor(h / 60)).padStart(2, '0')}:00</div>`).join('')}
          </div>

          ${dates.map((d) => {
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
                ${teacher ? datedSlots.map((s) => {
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
                  return `
                    <button type="button" class="cc-card ${statusCls}" style="top:${top}%;height:${height}%;" data-action="calLesson" data-id="${l.id}">
                      <strong>${isMakeup ? '↺ ' : ''}${safe(l.student_name)}</strong>
                      <span>${safe(niceTime(l.time))} · Aula ${l.lesson_number}/${safe(l.total || '?')}</span>
                      <small>${safe(l.status === 'scheduled' ? 'Agendada' : l.status === 'completed' ? 'Realizada' : l.status === 'absent_consumed' ? 'Falta' : l.status)}</small>
                    </button>
                  `;
                }).join('')}

                <!-- CRM Interviews -->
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
            const fullBlocked = blocks.some(isFullDayBlock);

            const displayPills = lessons.slice(0, 3);
            const moreCount = lessons.length - displayPills.length;

            return `
              <div class="cc-month-cell ${isOther ? 'is-other-month' : ''} ${isChosen ? 'is-chosen' : ''} ${isToday ? 'is-today' : ''} ${fullBlocked ? 'is-blocked' : ''}" data-action="calOpenDay" data-date="${d}">
                <div class="cc-month-cell-header">
                  <span class="cc-day-num">${parse(d).getDate()}</span>
                  ${blocks.length ? `<span style="font-size:10px;color:var(--cc-block-text);font-weight:600;" title="${safe(blocks[0].reason)}">${safe(blocks[0].reason.slice(0, 8))}</span>` : ''}
                </div>

                ${displayPills.map((l) => {
                  const statusCls = `cc-status-${l.status}`;
                  return `
                    <span class="cc-pill ${statusCls}" data-action="calLesson" data-id="${l.id}" title="${safe(niceTime(l.time))} ${safe(l.student_name)}">
                      ${safe(niceTime(l.time))} ${safe(l.student_name)}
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
  function renderYearView() {
    const yr = parse(state.selected).getFullYear();
    const t = selectedTeacher();
    const cacheKey = `${school()}_${yr}_${t || 'all'}`;
    const yearData = state.yearCache[cacheKey] || {};

    return `
      <div class="cc-year-grid">
        ${Array.from({ length: 12 }, (_, mIdx) => {
          const firstOfMonth = new Date(yr, mIdx, 1);
          const daysInMonth = new Date(yr, mIdx + 1, 0).getDate();
          const startDayOfWeek = firstOfMonth.getDay(); // 0 = Domingo

          return `
            <div class="cc-mini-month">
              <div class="cc-mini-month-head" data-action="calV9OpenMonth" data-month="${yr}-${String(mIdx + 1).padStart(2, '0')}-01">
                ${monthNames[mIdx]}
              </div>
              <div class="cc-mini-weekdays">
                ${shortDays.map((sd) => `<span>${sd[0]}</span>`).join('')}
              </div>
              <div class="cc-mini-days">
                ${Array.from({ length: startDayOfWeek }, () => `<div class="cc-mini-day is-empty"></div>`).join('')}

                ${Array.from({ length: daysInMonth }, (_, dIdx) => {
                  const day = dIdx + 1;
                  const dateStr = `${yr}-${String(mIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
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

  // --- Day View ---
  function renderDayView() {
    return `
      <div style="background:var(--cc-bg);border:1px solid var(--cc-border);border-radius:10px;padding:20px;">
        ${v6.dayView ? v6.dayView() : '<p class="muted">Nenhuma aula para o dia selecionado.</p>'}
      </div>
    `;
  }

  // --- Main View Entrypoint ---
  function view() {
    if (state.mode === 'year') {
      const yr = parse(state.selected).getFullYear();
      const t = selectedTeacher();
      const cacheKey = `${school()}_${yr}_${t || 'all'}`;
      if (!state.yearCache[cacheKey] && !state.loadingYear) {
        loadYearSummary(yr).then(() => {
          if (teacherMode()) v6.renderCalendar();
          else render();
        });
      }
    }

    return `
      <div class="cc-container">
        ${renderFlagBanner()}
        ${renderToolbar()}
        ${renderMetrics()}

        <section class="cc-main-area">
          ${state.mode === 'week' ? renderWeekView() : state.mode === 'month' ? renderMonthView() : state.mode === 'year' ? renderYearView() : renderDayView()}
        </section>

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

    // Default to delegating to v6 action
    return v6.action(name, element, event);
  }

  // Expose global controller for keyboard shortcuts and tests
  if (typeof window !== 'undefined') {
    window.calendarV9 = {
      setMode,
      setPeriod,
      getState: () => state,
      loadYearSummary
    };
  }

  return {
    view,
    action,
    setMode,
    setPeriod,
    loadYearSummary,
    getState: () => state,
    isV9Enabled: () => localStorage.getItem('campanella:cal:v9') === 'true'
  };
}
