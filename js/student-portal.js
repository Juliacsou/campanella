// ==============================================================================
// Campanella v8.9.1 — Fase 5: Portal do Aluno sem Login & Modal da Equipe
// ==============================================================================

const MONTH_NAMES = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
];
const SHORT_DAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const WEEK_NAMES = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseYMD(ymd) {
  if (!ymd || typeof ymd !== 'string') return null;
  const parts = ymd.slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

function toYMD(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function shiftDays(ymd, days) {
  const d = parseYMD(ymd);
  if (!d) return ymd;
  d.setDate(d.getDate() + days);
  return toYMD(d);
}

function shiftMonths(ymd, months) {
  const d = parseYMD(ymd);
  if (!d) return ymd;
  const target = new Date(d.getFullYear(), d.getMonth() + months, 1);
  return toYMD(target);
}

function fmtDateBR(ymd) {
  if (!ymd || typeof ymd !== 'string') return '—';
  const p = ymd.slice(0, 10).split('-');
  return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : ymd;
}

function fmtDayMonth(ymd) {
  if (!ymd || typeof ymd !== 'string') return '';
  const p = ymd.slice(0, 10).split('-');
  return p.length === 3 ? `${p[2]}/${p[1]}` : ymd;
}

function fmtUpdatedSP(isoTs) {
  if (!isoTs) return '—';
  try {
    const dt = new Date(isoTs);
    if (Number.isNaN(dt.getTime())) return '—';
    const parts = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(dt);
    const get = (t) => parts.find((p) => p.type === t)?.value || '';
    return `${get('day')}/${get('month')}/${get('year')} ${get('hour')}:${get('minute')}`;
  } catch (_) {
    return '—';
  }
}

function statusClass(statusPublic) {
  if (statusPublic === 'Realizada') return 'st-completed';
  if (statusPublic === 'Falta') return 'st-absent';
  if (statusPublic === 'A reagendar') return 'st-reschedule';
  return 'st-scheduled';
}

function safeHttpsLinks(links) {
  if (!Array.isArray(links)) return [];
  return links.filter((l) => l && typeof l.url === 'string' && /^https:\/\//i.test(l.url.trim()));
}

// ==============================================================================
// 1. PÁGINA PÚBLICA DO ALUNO (#portal/<token>)
// ==============================================================================

export async function startStudentPortal(rawToken, { supaUrl, anonKey, themeToggleMarkup } = {}) {
  const root = document.getElementById('app');
  if (!root) return;

  // Sanitiza token sem nunca registrar no console
  const token = String(rawToken || '').split(/[#&?]/)[0].trim().toLowerCase();

  function renderUnavailable() {
    document.title = 'Portal do aluno · Indisponível';
    root.innerHTML = `
      <div class="sp-unavailable-wrap">
        <div class="sp-unavailable-card" role="status">
          <div class="sp-unavailable-icon" aria-hidden="true">🔒</div>
          <h1>Link indisponível</h1>
          <p>Link indisponível. Peça um novo ao seu professor.</p>
        </div>
      </div>
    `;
  }

  if (!/^[0-9a-f]{64}$/.test(token)) {
    renderUnavailable();
    return;
  }

  root.innerHTML = `
    <div class="sp-unavailable-wrap">
      <div class="sp-unavailable-card" role="status">
        <p>Carregando seu calendário de aulas...</p>
      </div>
    </div>
  `;

  async function fetchPortal(pFrom = null, pTo = null) {
    const payload = { p_token: token };
    if (pFrom) payload.p_from = pFrom;
    if (pTo) payload.p_to = pTo;
    const headers = {
      apikey: anonKey,
      'Content-Type': 'application/json'
    };
    if (anonKey && anonKey.startsWith('eyJ')) {
      headers.Authorization = `Bearer ${anonKey}`;
    }
    const res = await fetch(`${supaUrl}/rest/v1/rpc/student_portal_view`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) return { available: false };
    const data = await res.json().catch(() => null);
    return data && data.available ? data : { available: false };
  }

  let data = null;
  try {
    data = await fetchPortal();
  } catch (_) {
    renderUnavailable();
    return;
  }

  if (!data || !data.available) {
    renderUnavailable();
    return;
  }

  const state = {
    tab: 'calendar', // 'calendar' | 'reports' | 'homework'
    calMode: 'month', // 'month' | 'year'
    monthCursor: (data.today || toYMD(new Date())).slice(0, 7) + '-01',
    selectedDate: data.today || toYMD(new Date()),
    highlightReportKey: null
  };

  function closedDaysFor(ymd) {
    return (data.closed_days || []).filter((c) => c.from <= ymd && c.to >= ymd);
  }

  function lessonsFor(ymd) {
    return (data.lessons || []).filter((l) => l.date === ymd);
  }

  function reportKey(r) {
    return `${r.date || ''}_${r.lesson_number ?? ''}`;
  }

  async function ensureWindowCovers(targetMonthStart) {
    const d = parseYMD(targetMonthStart);
    if (!d) return;
    const mStart = toYMD(new Date(d.getFullYear(), d.getMonth(), 1));
    const mEnd = toYMD(new Date(d.getFullYear(), d.getMonth() + 1, 0));
    if (data.window_from && data.window_to && mStart >= data.window_from && mEnd <= data.window_to) {
      return;
    }
    const newFrom = shiftDays(mStart, -150);
    const newTo = shiftDays(mStart, 210);
    try {
      const fresh = await fetchPortal(newFrom, newTo);
      if (fresh && fresh.available) {
        data = fresh;
      }
    } catch (_) {
      // Mantém dados já carregados em caso de oscilação
    }
  }

  function defaultThemeToggle() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    return `<button type="button" class="sp-icon-btn" data-sp-toggle-theme aria-label="Alternar tema claro ou escuro" title="Alternar tema">${isDark ? '☀️' : '🌙'}</button>`;
  }

  function renderHeader() {
    const schoolName = data.school?.name || 'Escola de Idiomas';
    const firstName = data.student?.first_name || data.student?.display_name || 'Aluno';
    const modality = data.student?.modality || null;
    const teacherName = data.teacher?.name || null;
    const course = data.course || null;
    const prog = data.show_lesson_count && data.progress && Number(data.progress.total) > 0 ? data.progress : null;
    const pct = prog ? Math.min(100, Math.round((Number(prog.completed || 0) / Number(prog.total)) * 100)) : 0;

    return `
      <header class="sp-header">
        <div class="sp-header-inner">
          <div class="sp-brand-row">
            <div class="sp-brand">
              <span class="sp-mark" aria-hidden="true">${esc((schoolName[0] || 'C').toUpperCase())}</span>
              <div style="min-width:0;">
                <div class="sp-school-name">${esc(schoolName)}</div>
                <div class="sp-school-sub">Portal do aluno</div>
              </div>
            </div>
            ${typeof themeToggleMarkup === 'function' ? themeToggleMarkup() : defaultThemeToggle()}
          </div>

          <h1 class="sp-greeting">Olá, ${esc(firstName)}!</h1>

          <div class="sp-meta-row">
            ${course ? `<span class="sp-chip">${esc(course)}</span>` : ''}
            ${modality ? `<span class="sp-chip sp-chip-duo">${esc(modality)}</span>` : ''}
            ${teacherName ? `<span>Professor(a): <strong>${esc(teacherName)}</strong></span>` : ''}
          </div>

          ${prog ? `
            <div class="sp-progress-wrap" aria-label="Progresso de aulas">
              <div class="sp-progress-text">
                <span>Progresso do curso</span>
                <span>${Number(prog.completed)} concluídas · ${Number(prog.remaining)} restantes</span>
              </div>
              <div class="sp-progress-track">
                <div class="sp-progress-fill" style="width:${pct}%"></div>
              </div>
            </div>
          ` : ''}
        </div>
      </header>
    `;
  }

  function renderTabs() {
    const reportsCount = (data.reports || []).length;
    const upcomingHwCount = (data.homework || []).filter((h) => !h.homework_due_date || h.homework_due_date >= data.today).length;

    return `
      <nav class="sp-tabs-bar" aria-label="Seções do portal">
        <div class="sp-tabs-inner" role="tablist">
          <button type="button" role="tab" aria-selected="${state.tab === 'calendar'}" class="sp-tab-btn ${state.tab === 'calendar' ? 'is-active' : ''}" data-sp-tab="calendar">
            Calendário
          </button>
          <button type="button" role="tab" aria-selected="${state.tab === 'reports'}" class="sp-tab-btn ${state.tab === 'reports' ? 'is-active' : ''}" data-sp-tab="reports">
            Class Reports ${reportsCount > 0 ? `<span class="sp-tab-badge">${reportsCount}</span>` : ''}
          </button>
          <button type="button" role="tab" aria-selected="${state.tab === 'homework'}" class="sp-tab-btn ${state.tab === 'homework' ? 'is-active' : ''}" data-sp-tab="homework">
            Lição de casa ${upcomingHwCount > 0 ? `<span class="sp-tab-badge">${upcomingHwCount}</span>` : ''}
          </button>
        </div>
      </nav>
    `;
  }

  function renderDayDetail(ymd) {
    const dt = parseYMD(ymd);
    const dayLessons = lessonsFor(ymd);
    const closed = closedDaysFor(ymd);
    if (!dayLessons.length && !closed.length) return '';

    const title = dt ? `${WEEK_NAMES[dt.getDay()]}, ${fmtDateBR(ymd)}` : fmtDateBR(ymd);

    return `
      <div class="sp-day-detail" id="spDayDetail">
        <div class="sp-day-detail-head">${esc(title)}</div>
        <div class="sp-lesson-list">
          ${closed.map((c) => `
            <div class="sp-lesson-row">
              <div class="sp-lesson-main">
                <strong>${esc(c.label)}</strong>
                <small>${c.from === c.to ? fmtDateBR(c.from) : `${fmtDateBR(c.from)} a ${fmtDateBR(c.to)}`}</small>
              </div>
              <span class="sp-status-pill st-closed">${esc(c.label)}</span>
            </div>
          `).join('')}

          ${dayLessons.map((l) => {
            const cls = statusClass(l.status_public);
            const rKey = reportKey(l);
            return `
              <div class="sp-lesson-row">
                <div class="sp-lesson-main">
                  <strong>${l.time ? esc(l.time) : 'Horário a definir'}${data.show_lesson_count && l.lesson_number != null ? ` · Aula ${Number(l.lesson_number)}` : ''}</strong>
                  <small>${Number(l.duration || 60)} min · <span class="sp-status-pill ${cls}">${esc(l.status_public)}</span></small>
                </div>
                ${l.has_report ? `<button type="button" class="sp-report-jump-btn" data-sp-jump-report="${esc(rKey)}">Ver report</button>` : ''}
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  function renderMonthGrid() {
    const first = parseYMD(state.monthCursor) || parseYMD(data.today) || new Date();
    first.setDate(1);
    const gridStart = shiftDays(toYMD(first), -first.getDay());
    const targetMonth = first.getMonth();

    const cells = Array.from({ length: 42 }, (_, idx) => {
      const ymd = shiftDays(gridStart, idx);
      const dt = parseYMD(ymd);
      const isOther = dt.getMonth() !== targetMonth;
      const isToday = ymd === data.today;
      const isSelected = ymd === state.selectedDate;
      const dayLessons = lessonsFor(ymd);
      const closed = closedDaysFor(ymd);
      const isPause = closed.some((c) => c.label === 'Pausa');
      const isBlocked = closed.length > 0 && !isPause;

      let stateCls = '';
      if (dayLessons.length) {
        if (dayLessons.some((l) => l.status_public === 'Falta')) stateCls = 'st-absent';
        else if (dayLessons.some((l) => l.status_public === 'A reagendar')) stateCls = 'st-reschedule';
        else if (dayLessons.every((l) => l.status_public === 'Realizada')) stateCls = 'st-completed';
        else stateCls = 'st-scheduled';
      } else if (isPause) {
        stateCls = 'is-paused';
      } else if (isBlocked) {
        stateCls = 'is-blocked';
      }

      const firstLesson = dayLessons[0];
      const subLabel = firstLesson
        ? `${firstLesson.time || ''}${dayLessons.some((l) => l.has_report) ? ' 📖' : ''}`
        : (closed[0] ? closed[0].label : '');

      return `
        <button type="button"
          class="sp-day-cell ${isOther ? 'is-other-month' : ''} ${isToday ? 'is-today' : ''} ${isSelected ? 'is-selected' : ''} ${stateCls}"
          data-sp-day="${ymd}"
          aria-label="${fmtDateBR(ymd)}${firstLesson ? ` ${firstLesson.status_public}` : (closed[0] ? ` ${closed[0].label}` : '')}">
          <span class="sp-day-num">${dt.getDate()}</span>
          ${subLabel ? `<span class="sp-day-time">${esc(subLabel)}</span>` : ''}
        </button>
      `;
    }).join('');

    return `
      <div class="sp-month-grid">
        ${SHORT_DAYS.map((d) => `<div class="sp-weekday-head">${d}</div>`).join('')}
        ${cells}
      </div>
      ${renderDayDetail(state.selectedDate)}
    `;
  }

  function renderYearGrid() {
    const yr = (parseYMD(state.monthCursor) || parseYMD(data.today) || new Date()).getFullYear();
    return `
      <div class="sp-year-grid">
        ${MONTH_NAMES.map((mName, mIdx) => {
          const first = new Date(yr, mIdx, 1);
          const daysInMonth = new Date(yr, mIdx + 1, 0).getDate();
          const startDow = first.getDay();
          const monthIso = `${yr}-${String(mIdx + 1).padStart(2, '0')}-01`;
          return `
            <div class="sp-mini-month">
              <div class="sp-mini-month-head" data-sp-open-month="${monthIso}">${mName}</div>
              <div class="sp-mini-days">
                ${SHORT_DAYS.map((sd) => `<div class="sp-mini-day" style="font-weight:900;opacity:0.65;">${sd[0]}</div>`).join('')}
                ${Array.from({ length: startDow }, () => `<div class="sp-mini-day"></div>`).join('')}
                ${Array.from({ length: daysInMonth }, (_, dIdx) => {
                  const day = dIdx + 1;
                  const ymd = `${yr}-${String(mIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                  const dayLessons = lessonsFor(ymd);
                  const closed = closedDaysFor(ymd);
                  let cls = '';
                  if (dayLessons.length) {
                    if (dayLessons.some((l) => l.status_public === 'Falta')) cls = 'st-absent';
                    else if (dayLessons.some((l) => l.status_public === 'A reagendar')) cls = 'st-reschedule';
                    else if (dayLessons.every((l) => l.status_public === 'Realizada')) cls = 'st-completed';
                    else cls = 'st-scheduled';
                  } else if (closed.some((c) => c.label === 'Pausa')) {
                    cls = 'is-paused';
                  } else if (closed.length) {
                    cls = 'is-blocked';
                  }
                  return `<div class="sp-mini-day ${cls}" title="${fmtDateBR(ymd)}">${day}</div>`;
                }).join('')}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  function renderCalendarTab() {
    const cur = parseYMD(state.monthCursor) || parseYMD(data.today) || new Date();
    const titleLabel = state.calMode === 'year'
      ? String(cur.getFullYear())
      : `${MONTH_NAMES[cur.getMonth()]} ${cur.getFullYear()}`;

    const upcoming = (data.lessons || [])
      .filter((l) => l.date && l.date >= data.today && l.status_public === 'Agendada')
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || ''));

    const pendingReschedule = (data.lessons || []).filter((l) => l.status_public === 'A reagendar');

    return `
      <section class="sp-card">
        <div class="sp-cal-nav">
          <div class="sp-cal-nav-left">
            <button type="button" class="sp-icon-btn" data-sp-nav="prev" aria-label="Período anterior">‹</button>
            <span class="sp-cal-title">${esc(titleLabel)}</span>
            <button type="button" class="sp-icon-btn" data-sp-nav="next" aria-label="Próximo período">›</button>
            <button type="button" class="sp-icon-btn" data-sp-nav="today">Hoje</button>
          </div>
          <div class="sp-mode-switch" role="group" aria-label="Visualização do calendário">
            <button type="button" class="${state.calMode === 'month' ? 'is-active' : ''}" data-sp-cal-mode="month">Mês</button>
            <button type="button" class="${state.calMode === 'year' ? 'is-active' : ''}" data-sp-cal-mode="year">Ano</button>
          </div>
        </div>

        ${state.calMode === 'year' ? renderYearGrid() : renderMonthGrid()}

        <div class="sp-legend" aria-label="Legenda de cores">
          <span class="sp-legend-item"><span class="sp-legend-swatch" style="background:var(--cc-scheduled-bg);border-color:var(--cc-scheduled-border);"></span> Agendada</span>
          <span class="sp-legend-item"><span class="sp-legend-swatch" style="background:var(--cc-completed-bg);border-color:var(--cc-completed-border);"></span> Realizada</span>
          <span class="sp-legend-item"><span class="sp-legend-swatch" style="background:var(--cc-absent-bg);border-color:var(--cc-absent-border);"></span> Falta</span>
          <span class="sp-legend-item"><span class="sp-legend-swatch" style="background:var(--cc-pending-bg);border-color:var(--cc-pending-border);"></span> A reagendar</span>
          <span class="sp-legend-item"><span class="sp-legend-swatch" style="background:var(--cc-pause-bg);border-color:var(--cc-pause-border);"></span> Pausa</span>
          <span class="sp-legend-item"><span class="sp-legend-swatch" style="background:var(--cc-block-stripe);border-color:var(--cc-border);"></span> Sem aula / Feriado</span>
        </div>
      </section>

      <section class="sp-card">
        <h2 class="sp-section-title">
          <span>Próximas aulas</span>
          <span class="sp-tab-badge">${upcoming.length}</span>
        </h2>
        ${upcoming.length ? `
          <div class="sp-lesson-list">
            ${upcoming.slice(0, 12).map((l) => {
              const dt = parseYMD(l.date);
              const dow = dt ? SHORT_DAYS[dt.getDay()] : '';
              return `
                <div class="sp-lesson-row">
                  <div class="sp-lesson-main">
                    <strong>${fmtDateBR(l.date)}${dow ? ` (${dow})` : ''}${l.time ? ` · ${esc(l.time)}` : ''}</strong>
                    <small>${data.show_lesson_count && l.lesson_number != null ? `Aula ${Number(l.lesson_number)} · ` : ''}${Number(l.duration || 60)} min</small>
                  </div>
                  <span class="sp-status-pill st-scheduled">Agendada</span>
                </div>
              `;
            }).join('')}
          </div>
        ` : `<div class="sp-empty">Sem aulas futuras</div>`}
      </section>

      ${pendingReschedule.length ? `
        <section class="sp-card">
          <h2 class="sp-section-title">
            <span>Aulas a reagendar</span>
            <span class="sp-tab-badge">${pendingReschedule.length}</span>
          </h2>
          <div class="sp-lesson-list">
            ${pendingReschedule.map((l) => `
              <div class="sp-lesson-row">
                <div class="sp-lesson-main">
                  <strong>${data.show_lesson_count && l.lesson_number != null ? `Aula ${Number(l.lesson_number)}` : 'Aula pendente'}</strong>
                  <small>Combine a nova data com seu professor</small>
                </div>
                <span class="sp-status-pill st-reschedule">A reagendar</span>
              </div>
            `).join('')}
          </div>
        </section>
      ` : ''}
    `;
  }

  function renderReportsTab() {
    const reports = data.reports || [];
    if (!reports.length) {
      return `
        <section class="sp-card">
          <div class="sp-empty">Nenhum Class Report registrado ainda.</div>
        </section>
      `;
    }

    return reports.map((r) => {
      const rKey = reportKey(r);
      const isHighlighted = state.highlightReportKey === rKey;
      const links = safeHttpsLinks(r.links);
      return `
        <article class="sp-report-card ${isHighlighted ? 'is-highlighted' : ''}" data-sp-report-card="${esc(rKey)}">
          <div class="sp-report-head">
            <span class="sp-report-date">${fmtDateBR(r.date)}</span>
            ${data.show_lesson_count && r.lesson_number != null ? `<span class="sp-chip">Aula ${Number(r.lesson_number)}</span>` : ''}
          </div>

          ${r.content ? `
            <div class="sp-report-section">
              <div class="sp-report-label">O que vimos</div>
              <div class="sp-report-text">${esc(r.content)}</div>
            </div>
          ` : ''}

          ${r.homework ? `
            <div class="sp-report-section">
              <div class="sp-report-label">Lição de casa ${r.homework_due_date ? `· Para ${fmtDayMonth(r.homework_due_date)}` : ''}</div>
              <div class="sp-report-text">${esc(r.homework)}</div>
            </div>
          ` : ''}

          ${r.student_note ? `
            <div class="sp-report-section">
              <div class="sp-report-label">Recado do professor</div>
              <div class="sp-report-text">${esc(r.student_note)}</div>
            </div>
          ` : ''}

          ${links.length ? `
            <div class="sp-report-section">
              <div class="sp-report-label">Links</div>
              <div class="sp-links-list">
                ${links.map((lk) => `
                  <a class="sp-link-item" href="${esc(lk.url)}" target="_blank" rel="noopener noreferrer">
                    🔗 ${esc(lk.title || lk.url)}
                  </a>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </article>
      `;
    }).join('');
  }

  function renderHomeworkCard(h, isPast) {
    const links = safeHttpsLinks(h.links);
    return `
      <article class="sp-hw-item">
        <div class="sp-hw-head">
          ${h.homework_due_date
            ? `<span class="sp-hw-due ${isPast ? 'is-past' : ''}">Para ${fmtDayMonth(h.homework_due_date)}</span>`
            : `<span class="sp-hw-due ${isPast ? 'is-past' : ''}">Sem prazo definido</span>`}
          <small style="color:var(--cc-muted);font-size:12px;">
            ${data.show_lesson_count && h.lesson_number != null ? `Aula ${Number(h.lesson_number)} · ` : ''}${fmtDateBR(h.date)}
          </small>
        </div>
        <div class="sp-report-text">${esc(h.homework)}</div>
        ${links.length ? `
          <div class="sp-links-list" style="margin-top:8px;">
            ${links.map((lk) => `
              <a class="sp-link-item" href="${esc(lk.url)}" target="_blank" rel="noopener noreferrer">
                🔗 ${esc(lk.title || lk.url)}
              </a>
            `).join('')}
          </div>
        ` : ''}
      </article>
    `;
  }

  function renderHomeworkTab() {
    const list = data.homework || [];
    if (!list.length) {
      return `
        <section class="sp-card">
          <div class="sp-empty">Nenhuma lição de casa registrada ainda.</div>
        </section>
      `;
    }

    const upcoming = list.filter((h) => !h.homework_due_date || h.homework_due_date >= data.today);
    const past = list.filter((h) => h.homework_due_date && h.homework_due_date < data.today);

    return `
      <div>
        ${upcoming.length
          ? upcoming.map((h) => renderHomeworkCard(h, false)).join('')
          : `<section class="sp-card"><div class="sp-empty">Nenhuma lição pendente para os próximos dias.</div></section>`}

        ${past.length ? `
          <details class="sp-hw-past-details">
            <summary>Lições anteriores (${past.length})</summary>
            <div class="sp-hw-past-list">
              ${past.map((h) => renderHomeworkCard(h, true)).join('')}
            </div>
          </details>
        ` : ''}
      </div>
    `;
  }

  function render() {
    const schoolName = data.school?.name || 'Portal do aluno';
    document.title = `${schoolName} · Portal do aluno`;

    root.innerHTML = `
      <div class="sp-page">
        ${renderHeader()}
        ${renderTabs()}
        <main class="sp-main">
          ${state.tab === 'calendar' ? renderCalendarTab() : (state.tab === 'reports' ? renderReportsTab() : renderHomeworkTab())}
        </main>
        <footer class="sp-footer">
          <div>Última atualização: ${esc(fmtUpdatedSP(data.updated_at))}</div>
          <div>Este link é pessoal. Não compartilhe.</div>
        </footer>
      </div>
    `;
  }

  // Delegação de eventos isolada no root (sem depender do painel admin)
  root.addEventListener('click', async (e) => {
    if (e.target.closest('[data-sp-toggle-theme]')) {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      document.documentElement.style.colorScheme = next;
      render();
      return;
    }

    const tabBtn = e.target.closest('[data-sp-tab]');
    if (tabBtn) {
      state.tab = tabBtn.dataset.spTab;
      state.highlightReportKey = null;
      render();
      return;
    }

    const modeBtn = e.target.closest('[data-sp-cal-mode]');
    if (modeBtn) {
      state.calMode = modeBtn.dataset.spCalMode;
      render();
      return;
    }

    const navBtn = e.target.closest('[data-sp-nav]');
    if (navBtn) {
      const dir = navBtn.dataset.spNav;
      if (dir === 'today') {
        state.monthCursor = (data.today || toYMD(new Date())).slice(0, 7) + '-01';
        state.selectedDate = data.today || toYMD(new Date());
      } else if (dir === 'prev') {
        state.monthCursor = state.calMode === 'year'
          ? shiftMonths(state.monthCursor, -12)
          : shiftMonths(state.monthCursor, -1);
      } else if (dir === 'next') {
        state.monthCursor = state.calMode === 'year'
          ? shiftMonths(state.monthCursor, 12)
          : shiftMonths(state.monthCursor, 1);
      }
      await ensureWindowCovers(state.monthCursor);
      render();
      return;
    }

    const openMonthEl = e.target.closest('[data-sp-open-month]');
    if (openMonthEl) {
      state.monthCursor = openMonthEl.dataset.spOpenMonth;
      state.calMode = 'month';
      await ensureWindowCovers(state.monthCursor);
      render();
      return;
    }

    const dayBtn = e.target.closest('[data-sp-day]');
    if (dayBtn) {
      state.selectedDate = dayBtn.dataset.spDay;
      render();
      const detail = document.getElementById('spDayDetail');
      if (detail) detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }

    const jumpBtn = e.target.closest('[data-sp-jump-report]');
    if (jumpBtn) {
      const rKey = jumpBtn.dataset.spJumpReport;
      state.tab = 'reports';
      state.highlightReportKey = rKey;
      render();
      const card = root.querySelector(`[data-sp-report-card="${CSS.escape(rKey)}"]`);
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
  });

  render();
}

// ==============================================================================
// 2. MODAL DA EQUIPE ("Link do aluno")
// ==============================================================================

export function createStudentPortalTeamController(deps) {
  const { sb, showModal, toast, school } = deps;

  let currentModalState = null;

  function buildPortalUrl(token) {
    return `${location.origin}${location.pathname}#portal/${token}`;
  }

  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }

  function renderModal() {
    if (!currentModalState) return;
    const { students, activeIdx, linkData, loading, revoked } = currentModalState;
    const target = students[activeIdx] || students[0];
    const url = linkData?.token ? buildPortalUrl(linkData.token) : '';
    const isDuoList = students.length > 1;

    const duoSwitcher = isDuoList ? `
      <div class="spl-duo-switcher" role="tablist" aria-label="Integrantes da dupla">
        ${students.map((st, idx) => `
          <button type="button" class="btn mini ${idx === activeIdx ? '' : 'light'}" data-action="calPortalSwitchStudent" data-idx="${idx}">
            ${esc(st.name || `Aluno ${idx + 1}`)}
          </button>
        `).join('')}
      </div>
      <p class="muted" style="font-size:12px;margin:6px 0 0 0;">Em dupla, cada aluno possui seu próprio link individual e não vê o nome do outro integrante.</p>
    ` : '';

    const bodyContent = loading ? `
      <p class="muted" style="padding:16px 0;">Carregando link do aluno...</p>
    ` : (revoked || !linkData?.active ? `
      <div class="spl-notice" style="margin-top:14px;">
        <strong>Link desativado.</strong> O link anterior deixou de funcionar imediatamente. Você pode gerar um novo link quando quiser.
      </div>
      <div class="spl-footer-actions">
        <button type="button" class="btn ghost" data-action="close">Fechar</button>
        <button type="button" class="btn" data-action="calPortalRegenerate">Gerar novo link</button>
      </div>
    ` : `
      <div class="spl-url-box">
        <input id="splPortalUrlInput" class="spl-url-input" type="text" readonly value="${esc(url)}" aria-label="URL do portal do aluno">
        <button type="button" class="btn" data-action="calPortalCopy">Copiar link</button>
        <a class="btn light" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Abrir</a>
      </div>

      <div class="spl-setting-row">
        <label for="splShowLessonCount">
          <input id="splShowLessonCount" type="checkbox" ${linkData.show_lesson_count !== false ? 'checked' : ''} data-action="calPortalToggleCount">
          <span>Mostrar número de aulas</span>
        </label>
        <span class="muted" style="font-size:12px;">${linkData.show_lesson_count !== false ? 'Visível' : 'Oculto'}</span>
      </div>

      ${Number(linkData.view_count || 0) > 0 ? `
        <div class="spl-meta">
          Acessos: <strong>${Number(linkData.view_count)}</strong>${linkData.last_viewed_at ? ` · Último acesso: ${esc(fmtUpdatedSP(linkData.last_viewed_at))}` : ''}
        </div>
      ` : ''}

      <div class="spl-notice">
        Envie este link ao aluno pelo seu canal habitual. O sistema não envia mensagens.
      </div>

      <div class="spl-footer-actions">
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn light" data-action="calPortalRegenerate">Gerar novo link</button>
          <button type="button" class="btn danger" data-action="calPortalRevoke">Desativar link</button>
        </div>
        <button type="button" class="btn ghost" data-action="close">Fechar</button>
      </div>
    `);

    showModal(`
      <div class="eyebrow">Portal do aluno · Acesso sem login</div>
      <h2>Link do aluno${target?.name ? ` · ${esc(target.name)}` : ''}</h2>
      ${duoSwitcher}
      ${bodyContent}
    `);
  }

  async function loadCurrentStudentLink() {
    if (!currentModalState) return;
    const target = currentModalState.students[currentModalState.activeIdx];
    currentModalState.loading = true;
    currentModalState.revoked = false;
    renderModal();

    const { data, error } = await sb.rpc('student_portal_get_or_create', {
      p_school: school(),
      p_student: target.id
    });
    if (error) throw error;

    currentModalState.loading = false;
    currentModalState.linkData = data;
    currentModalState.revoked = !data?.active;
    renderModal();
  }

  async function openModal(studentId, opts = {}) {
    if (!studentId) throw new Error('Aluno não identificado.');
    const students = [{ id: studentId, name: opts.studentName || 'Aluno' }];
    if (opts.duoPartnerId && opts.duoPartnerId !== studentId) {
      students.push({ id: opts.duoPartnerId, name: opts.duoPartnerName || 'Integrante 2' });
    }
    currentModalState = {
      students,
      activeIdx: 0,
      linkData: null,
      loading: true,
      revoked: false
    };
    await loadCurrentStudentLink();
  }

  async function handleAction(name, element) {
    if (name === 'calPortalSwitchStudent') {
      if (!currentModalState) return;
      const idx = Number(element?.dataset?.idx || 0);
      if (idx >= 0 && idx < currentModalState.students.length) {
        currentModalState.activeIdx = idx;
        await loadCurrentStudentLink();
      }
      return;
    }

    if (name === 'calPortalCopy') {
      const token = currentModalState?.linkData?.token;
      if (!token) throw new Error('Nenhum link ativo disponível para copiar.');
      await copyText(buildPortalUrl(token));
      toast('Link copiado! Envie ao aluno pelo seu canal habitual.');
      return;
    }

    if (name === 'calPortalToggleCount') {
      if (!currentModalState) return;
      const target = currentModalState.students[currentModalState.activeIdx];
      const checked = !!element.checked;
      const { data, error } = await sb.rpc('student_portal_settings', {
        p_school: school(),
        p_student: target.id,
        p_show_lesson_count: checked
      });
      if (error) throw error;
      currentModalState.linkData = data;
      renderModal();
      toast(checked ? 'Número de aulas visível no link do aluno.' : 'Número de aulas ocultado no link do aluno.');
      return;
    }

    if (name === 'calPortalRegenerate') {
      if (!currentModalState) return;
      const target = currentModalState.students[currentModalState.activeIdx];
      const msg = currentModalState.revoked
        ? `Gerar um novo link de portal para ${target.name}?`
        : `Gerar um novo link para ${target.name}? Atenção: o link antigo para de funcionar imediatamente.`;
      const ok = typeof window.campanellaConfirm === 'function'
        ? await window.campanellaConfirm(msg, 'Gerar novo link', 'Confirmar novo link')
        : window.confirm(msg);
      if (!ok) return;

      const { data, error } = await sb.rpc('student_portal_regenerate', {
        p_school: school(),
        p_student: target.id
      });
      if (error) throw error;
      currentModalState.linkData = data;
      currentModalState.revoked = false;
      renderModal();
      toast('Novo link gerado! O link antigo parou de funcionar.');
      return;
    }

    if (name === 'calPortalRevoke') {
      if (!currentModalState) return;
      const target = currentModalState.students[currentModalState.activeIdx];
      const msg = `Desativar o link do aluno ${target.name}? O link atual deixará de abrir imediatamente.`;
      const ok = typeof window.campanellaConfirm === 'function'
        ? await window.campanellaConfirm(msg, 'Desativar link', 'Desativar')
        : window.confirm(msg);
      if (!ok) return;

      const { error } = await sb.rpc('student_portal_revoke', {
        p_school: school(),
        p_student: target.id
      });
      if (error) throw error;
      currentModalState.linkData = null;
      currentModalState.revoked = true;
      renderModal();
      toast('Link do aluno desativado com sucesso.');
      return;
    }
  }

  return { openModal, handleAction };
}
