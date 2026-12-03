// ==============================================================================
// Campanella v8.9.0 — Fase 4: Class Report (Diário de Classe & Lições de Casa)
// ==============================================================================

export function createClassReport({ sb, ui, db, safe, safeAttr, dateBR, today, showModal, closeModal, toast, refresh, render, canAdmin, iconSvg }) {
  const DRAFT_PREFIX = 'campanella:report_draft:';

  function getDraft(lessonId) {
    try {
      const raw = localStorage.getItem(DRAFT_PREFIX + lessonId);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function saveDraft(lessonId, data) {
    try {
      localStorage.setItem(DRAFT_PREFIX + lessonId, JSON.stringify(data));
    } catch (_) {}
  }

  function clearDraft(lessonId) {
    try {
      localStorage.removeItem(DRAFT_PREFIX + lessonId);
    } catch (_) {}
  }

  function niceTime(t) {
    if (!t) return '';
    return String(t).slice(0, 5);
  }

  // --- 1. Abertura do Painel Lateral / Drawer do Class Report ---
  async function openDrawer(lessonId, callbacks = {}) {
    if (!lessonId) return;

    // Buscar dados da aula e do report via RPC
    let data;
    try {
      const { data: res, error } = await sb.rpc('lesson_report_get', { p_lesson: lessonId });
      if (error) throw error;
      data = res;
    } catch (err) {
      console.error('Erro ao carregar Class Report:', err);
      toast(err.message || 'Erro ao carregar Class Report.');
      return;
    }

    const { lesson, report, previous_report, suggested_due_date } = data;
    const isScheduled = lesson.status === 'scheduled';
    const isDone = lesson.status === 'completed' || lesson.status === 'absent_consumed';
    const isFuture = lesson.date && lesson.date > today();

    if (isFuture) {
      toast('Class Report é permitido apenas para aulas de hoje ou passadas.');
      return;
    }

    // Carregar rascunho se houver
    const draft = getDraft(lessonId) || {};
    const initialContent = draft.content != null ? draft.content : (report?.content || '');
    const initialHomework = draft.homework != null ? draft.homework : (report?.homework || '');
    const initialDueDate = draft.homework_due_date != null ? draft.homework_due_date : (report?.homework_due_date || suggested_due_date || '');
    const initialStudentNote = draft.student_note != null ? draft.student_note : (report?.student_note || '');
    const initialInternalNote = draft.internal_note != null ? draft.internal_note : (report?.internal_note || '');
    const initialLinks = Array.isArray(draft.links) ? draft.links : (Array.isArray(report?.links) ? report.links : []);
    const initialVisible = draft.visible_to_student != null ? draft.visible_to_student : (report?.visible_to_student ?? true);
    const initialPresence = draft.presence || (isScheduled ? '' : lesson.status);

    // Remover drawer anterior se existente
    closeDrawer();

    // Criar container do drawer
    const drawerEl = document.createElement('div');
    drawerEl.id = 'ccReportDrawerWrap';
    drawerEl.className = 'cc-report-drawer-overlay';

    drawerEl.innerHTML = `
      <div class="cc-report-backdrop" data-action="ccCloseReportDrawer"></div>
      <aside class="cc-report-drawer" role="dialog" aria-label="Class Report da aula" aria-modal="true">
        <!-- Cabeçalho -->
        <header class="cc-report-header">
          <div class="cc-report-head-top">
            <span class="cc-report-badge">📖 Class Report</span>
            <button type="button" class="cc-report-close-btn" data-action="ccCloseReportDrawer" title="Fechar Class Report" aria-label="Fechar">✕</button>
          </div>
          <div class="cc-report-title-area">
            <h2 class="cc-report-student-name">${safe(lesson.student_name)}</h2>
            <div class="cc-report-meta">
              <span class="cc-report-lesson-num">Aula ${lesson.lesson_number} de ${safe(lesson.total || '?')}</span>
              <span>· ${dateBR(lesson.date)} às ${safe(niceTime(lesson.time))} (${Number(lesson.duration || 60)}m)</span>
              <span>· Prof. <strong>${safe(lesson.teacher_name)}</strong></span>
            </div>
          </div>
          ${lesson.is_duo ? `
            <div class="cc-report-duo-banner">
              👥 <strong>Aula em dupla:</strong> o recado e a lição de casa aparecem para os dois alunos.
            </div>
          ` : ''}
          ${draft.content != null || draft.homework != null ? `
            <div class="cc-report-draft-indicator">
              💾 Rascunho recuperado automaticamente.
              <button type="button" class="btn mini ghost" data-action="ccDiscardDraft" style="font-size:11px;padding:1px 6px;">Descartar rascunho</button>
            </div>
          ` : ''}
        </header>

        <!-- Formulário -->
        <form id="ccReportForm" class="cc-report-body" novalidate>
          <!-- 1. Presença -->
          <div class="cc-report-section cc-report-presence-section">
            <label class="cc-report-label">
              <span>Situação da aula / Presença</span>
              ${isScheduled ? '<span class="cc-badge-required">Obrigatório</span>' : ''}
            </label>
            ${isScheduled ? `
              <div class="cc-presence-options">
                <label class="cc-presence-radio ${initialPresence === 'completed' ? 'is-selected' : ''}">
                  <input type="radio" name="presence_status" value="completed" ${initialPresence === 'completed' ? 'checked' : ''} required>
                  <span class="cc-presence-dot dot-completed"></span>
                  <div class="cc-presence-text">
                    <strong>Presente</strong>
                    <small>Aula realizada normalmente</small>
                  </div>
                </label>
                <label class="cc-presence-radio ${initialPresence === 'absent_consumed' ? 'is-selected' : ''}">
                  <input type="radio" name="presence_status" value="absent_consumed" ${initialPresence === 'absent_consumed' ? 'checked' : ''}>
                  <span class="cc-presence-dot dot-absent"></span>
                  <div class="cc-presence-text">
                    <strong>Falta cobrada</strong>
                    <small>Desconta aula do saldo</small>
                  </div>
                </label>
                <label class="cc-presence-radio ${initialPresence === 'needs_reschedule' ? 'is-selected' : ''}">
                  <input type="radio" name="presence_status" value="needs_reschedule" ${initialPresence === 'needs_reschedule' ? 'checked' : ''}>
                  <span class="cc-presence-dot dot-reschedule"></span>
                  <div class="cc-presence-text">
                    <strong>Falta com reposição</strong>
                    <small>Envia aula para reagendamento</small>
                  </div>
                </label>
              </div>
            ` : `
              <div class="cc-presence-readonly">
                <span class="cc-presence-dot ${lesson.status === 'completed' ? 'dot-completed' : 'dot-absent'}"></span>
                <strong>${lesson.status === 'completed' ? 'Aula Realizada (Presente)' : 'Falta cobrada registrada'}</strong>
                <span class="muted small" style="margin-left:auto;">Presença confirmada</span>
              </div>
            `}
          </div>

          <!-- 2. O que foi dado na aula -->
          <div class="cc-report-section">
            <div class="cc-report-section-head">
              <label class="cc-report-label" for="reportContent">O que foi dado na aula</label>
              ${previous_report && (previous_report.content || previous_report.homework) ? `
                <button type="button" class="btn mini ghost cc-copy-prev-btn" data-action="ccCopyPrevReport" title="Copiar conteúdo e lição do report anterior deste aluno">
                  📋 Copiar da aula anterior
                </button>
              ` : ''}
            </div>
            <textarea id="reportContent" name="content" class="cc-report-textarea" rows="4" maxlength="4000" placeholder="Ex.: Unit 3 – past simple; listening p. 24; conversa livre sobre viagens">${safe(initialContent)}</textarea>
            <div class="cc-char-counter"><span id="contentCount">${initialContent.length}</span> / 4000</div>
          </div>

          <!-- 3. Lição de casa & Para quando -->
          <div class="cc-report-section">
            <label class="cc-report-label" for="reportHomework">Lição de casa</label>
            <textarea id="reportHomework" name="homework" class="cc-report-textarea" rows="3" maxlength="4000" placeholder="Ex.: Exercícios 4 e 5 da pág. 25; redação de 10 linhas sobre a rotina">${safe(initialHomework)}</textarea>
            <div class="cc-char-counter"><span id="homeworkCount">${initialHomework.length}</span> / 4000</div>

            <div class="cc-field-group" style="margin-top:10px;">
              <label class="cc-report-label" for="reportDueDate">Para quando (data de entrega)</label>
              <div style="display:flex;gap:8px;align-items:center;">
                <input type="date" id="reportDueDate" name="homework_due_date" class="cc-report-date-input" value="${safe(initialDueDate)}">
                ${suggested_due_date ? `<button type="button" class="btn mini ghost" data-action="ccSetNextLessonDate" data-date="${suggested_due_date}">Próxima aula (${dateBR(suggested_due_date)})</button>` : ''}
              </div>
            </div>
          </div>

          <!-- 4. Recado para o aluno -->
          <div class="cc-report-section">
            <div class="cc-report-section-head">
              <label class="cc-report-label" for="reportStudentNote">Recado para o aluno</label>
              <span class="pill pill-signed" style="font-size:11px;">visível no link do aluno</span>
            </div>
            <textarea id="reportStudentNote" name="student_note" class="cc-report-textarea" rows="3" maxlength="2000" placeholder="Mensagem de incentivo, recado ou orientação específica que aparecerá para o aluno">${safe(initialStudentNote)}</textarea>
            <div class="cc-char-counter"><span id="studentNoteCount">${initialStudentNote.length}</span> / 2000</div>
          </div>

          <!-- 5. Observação interna -->
          <div class="cc-report-section">
            <div class="cc-report-section-head">
              <label class="cc-report-label" for="reportInternalNote">Observação interna</label>
              <span class="pill pill-warning" style="font-size:11px;">só equipe — o aluno não vê</span>
            </div>
            <textarea id="reportInternalNote" name="internal_note" class="cc-report-textarea" rows="3" maxlength="2000" placeholder="Anotações pedagógicas internas, pontos de atenção ou alinhamentos com a escola/coordenação">${safe(initialInternalNote)}</textarea>
            <div class="cc-char-counter"><span id="internalNoteCount">${initialInternalNote.length}</span> / 2000</div>
          </div>

          <!-- 6. Links complementares (até 5) -->
          <div class="cc-report-section">
            <div class="cc-report-section-head">
              <label class="cc-report-label">Links (vídeos, áudios, exercícios online)</label>
              <button type="button" class="btn mini light" data-action="ccAddLink" id="ccAddLinkBtn" ${initialLinks.length >= 5 ? 'disabled' : ''}>+ Adicionar link</button>
            </div>
            <p class="muted small" style="margin:2px 0 8px 0">Apenas links seguros com HTTPS (máximo de 5 links).</p>
            <div id="ccLinksContainer" class="cc-links-list">
              ${initialLinks.map((lk, idx) => `
                <div class="cc-link-row" data-index="${idx}">
                  <input type="text" class="cc-link-title" placeholder="Título (ex.: Vídeo BBC)" value="${safe(lk.title || '')}" maxlength="100">
                  <input type="url" class="cc-link-url" placeholder="https://..." value="${safe(lk.url || '')}" maxlength="500">
                  <button type="button" class="btn mini ghost danger-text" data-action="ccRemoveLink" title="Remover link">✕</button>
                </div>
              `).join('')}
            </div>
          </div>

          <!-- 7. Interruptor para o link do aluno -->
          <div class="cc-report-section cc-report-switch-row">
            <div>
              <strong>Mostrar este report no link do aluno</strong>
              <small class="muted" style="display:block;">Se desligado, este relatório inteiro não aparecerá na visão do aluno.</small>
            </div>
            <label class="cc-toggle-switch">
              <input type="checkbox" id="reportVisibleToStudent" name="visible_to_student" ${initialVisible ? 'checked' : ''}>
              <span class="cc-toggle-slider"></span>
            </label>
          </div>

          <!-- 8. Link de histórico se houver versões -->
          ${report && report.history_count > 0 ? `
            <div class="cc-report-section" style="padding-top:8px;">
              <button type="button" class="btn mini ghost" data-action="ccViewHistory" data-id="${report.id}" style="color:var(--primary);font-weight:600;">
                📜 Histórico de alterações (${report.history_count} ${report.history_count === 1 ? 'versão' : 'versões'})
              </button>
            </div>
          ` : ''}

          <!-- Banner de erro / retry (D60) -->
          <div id="ccReportErrorBanner" class="cc-report-error-banner" role="alert" style="display:none;margin:12px 0;padding:12px;border-radius:8px;border:1px solid #fecaca;background:#fef2f2;color:#991b1b;font-size:13px;"></div>

          <!-- Rodapé de Ações -->
          <footer class="cc-report-footer">
            <button type="button" class="btn ghost" data-action="ccCloseReportDrawer">Fechar</button>
            <button type="submit" class="btn primary" id="ccSubmitReportBtn">Salvar Class Report</button>
          </footer>
        </form>
      </aside>
    `;

    document.body.appendChild(drawerEl);

    // Salvar estado ativo
    window._campanellaActiveReport = {
      lessonId,
      lesson,
      report,
      previous_report,
      callbacks
    };

    // Vincular manipuladores de eventos
    bindDrawerEvents(drawerEl, lessonId, lesson, report, previous_report, callbacks);
  }

  function closeDrawer() {
    const existing = document.getElementById('ccReportDrawerWrap');
    if (existing) {
      existing.remove();
    }
    window._campanellaActiveReport = null;
  }

  // --- 2. Eventos do Formulário do Drawer ---
  function bindDrawerEvents(wrapEl, lessonId, lesson, report, prevReport, callbacks) {
    const form = wrapEl.querySelector('#ccReportForm');
    if (!form) return;

    // Helper para salvar rascunho
    const updateDraftFromUI = () => {
      const content = form.elements?.content?.value || '';
      const homework = form.elements?.homework?.value || '';
      const homework_due_date = form.elements?.homework_due_date?.value || '';
      const student_note = form.elements?.student_note?.value || '';
      const internal_note = form.elements?.internal_note?.value || '';
      const visible_to_student = !!form.elements?.visible_to_student?.checked;
      const checkedRadio = form.querySelector('input[name="presence_status"]:checked');
      const presence = checkedRadio ? checkedRadio.value : (lesson.status === 'scheduled' ? '' : lesson.status);

      const links = [];
      const linkRows = wrapEl.querySelectorAll('.cc-link-row');
      linkRows.forEach((row) => {
        const title = row.querySelector('.cc-link-title')?.value?.trim() || '';
        const url = row.querySelector('.cc-link-url')?.value?.trim() || '';
        if (url) links.push({ title, url });
      });

      saveDraft(lessonId, {
        content,
        homework,
        homework_due_date,
        student_note,
        internal_note,
        visible_to_student,
        presence,
        links
      });
    };

    // Atualização de contadores de caracteres e auto-save
    const wireCounter = (inputId, counterId) => {
      const input = form.querySelector('#' + inputId);
      const counter = form.querySelector('#' + counterId);
      if (input && counter) {
        input.addEventListener('input', () => {
          counter.textContent = input.value.length;
          updateDraftFromUI();
        });
      }
    };

    wireCounter('reportContent', 'contentCount');
    wireCounter('reportHomework', 'homeworkCount');
    wireCounter('reportStudentNote', 'studentNoteCount');
    wireCounter('reportInternalNote', 'internalNoteCount');

    // Date & Switch changes
    form.querySelector('#reportDueDate')?.addEventListener('change', updateDraftFromUI);
    form.querySelector('#reportVisibleToStudent')?.addEventListener('change', updateDraftFromUI);

    // Radio presence styling & changes
    const radios = form.querySelectorAll('input[name="presence_status"]');
    radios.forEach((r) => {
      r.addEventListener('change', () => {
        form.querySelectorAll('.cc-presence-radio').forEach((lbl) => lbl.classList.remove('is-selected'));
        r.closest('.cc-presence-radio')?.classList.add('is-selected');
        updateDraftFromUI();
      });
    });

    // Ações de clique no drawer
    wrapEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;

      if (action === 'ccCloseReportDrawer') {
        e.preventDefault();
        closeDrawer();
      }

      if (action === 'ccDiscardDraft') {
        e.preventDefault();
        clearDraft(lessonId);
        openDrawer(lessonId, callbacks);
      }

      if (action === 'ccCopyPrevReport') {
        e.preventDefault();
        if (prevReport) {
          if (prevReport.content && form.elements.content) {
            form.elements.content.value = prevReport.content;
            const cEl = form.querySelector('#contentCount');
            if (cEl) cEl.textContent = prevReport.content.length;
          }
          if (prevReport.homework && form.elements.homework) {
            form.elements.homework.value = prevReport.homework;
            const hEl = form.querySelector('#homeworkCount');
            if (hEl) hEl.textContent = prevReport.homework.length;
          }
          updateDraftFromUI();
          toast('Conteúdo e lição copiados do report anterior.');
        }
      }

      if (action === 'ccSetNextLessonDate') {
        e.preventDefault();
        const d = btn.dataset.date;
        if (d && form.elements.homework_due_date) {
          form.elements.homework_due_date.value = d;
          updateDraftFromUI();
        }
      }

      if (action === 'ccAddLink') {
        e.preventDefault();
        const container = form.querySelector('#ccLinksContainer');
        const count = container.querySelectorAll('.cc-link-row').length;
        if (count >= 5) return;

        const row = document.createElement('div');
        row.className = 'cc-link-row';
        row.dataset.index = count;
        row.innerHTML = `
          <input type="text" class="cc-link-title" placeholder="Título (ex.: Vídeo BBC)" maxlength="100">
          <input type="url" class="cc-link-url" placeholder="https://..." maxlength="500">
          <button type="button" class="btn mini ghost danger-text" data-action="ccRemoveLink" title="Remover link">✕</button>
        `;
        container.appendChild(row);

        if (count + 1 >= 5) {
          form.querySelector('#ccAddLinkBtn')?.setAttribute('disabled', 'true');
        }

        row.querySelectorAll('input').forEach((inp) => inp.addEventListener('input', updateDraftFromUI));
        updateDraftFromUI();
      }

      if (action === 'ccRemoveLink') {
        e.preventDefault();
        btn.closest('.cc-link-row')?.remove();
        form.querySelector('#ccAddLinkBtn')?.removeAttribute('disabled');
        updateDraftFromUI();
      }

      if (action === 'ccViewHistory') {
        e.preventDefault();
        openHistoryModal(btn.dataset.id, lessonId, callbacks);
      }
      if (action === 'ccRetryReportUpsert') {
        e.preventDefault();
        form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      }
    });

    const showDrawerError = (message, allowRetry = false) => {
      const banner = form.querySelector('#ccReportErrorBanner');
      if (!banner) return;
      banner.style.display = 'block';
      banner.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px;">
          <div><strong>Atenção:</strong> ${safe(message)}</div>
          ${allowRetry ? `<div><button type="button" class="btn mini primary" data-action="ccRetryReportUpsert">Tentar salvar Class Report novamente</button></div>` : ''}
        </div>
      `;
    };

    const clearDrawerError = () => {
      const banner = form.querySelector('#ccReportErrorBanner');
      if (banner) {
        banner.style.display = 'none';
        banner.innerHTML = '';
      }
    };

    const markPresenceConfirmedUI = (statusVal) => {
      const sec = form.querySelector('.cc-report-presence-section');
      if (!sec) return;
      sec.innerHTML = `
        <label class="cc-report-label"><span>Situação da aula / Presença</span></label>
        <div class="cc-presence-readonly">
          <span class="cc-presence-dot ${statusVal === 'completed' ? 'dot-completed' : 'dot-absent'}"></span>
          <strong>${statusVal === 'completed' ? 'Aula Realizada (Presente)' : 'Falta cobrada registrada'}</strong>
          <span class="muted small" style="margin-left:auto;">Presença confirmada</span>
        </div>
      `;
    };

    // Submissão do formulário
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearDrawerError();
      const submitBtn = form.querySelector('#ccSubmitReportBtn');
      if (submitBtn) submitBtn.disabled = true;

      let attendanceJustRecorded = false;
      try {
        const isScheduled = lesson.status === 'scheduled';
        const checkedRadio = form.querySelector('input[name="presence_status"]:checked');
        const chosenPresence = isScheduled ? (checkedRadio ? checkedRadio.value : '') : null;

        if (isScheduled && !chosenPresence) {
          showDrawerError('Selecione a situação da aula (presença ou falta) antes de salvar.');
          if (submitBtn) submitBtn.disabled = false;
          return;
        }

        const content = form.elements?.content?.value?.trim() || null;
        const homework = form.elements?.homework?.value?.trim() || null;
        const homeworkDueDate = form.elements?.homework_due_date?.value || null;
        const studentNote = form.elements?.student_note?.value?.trim() || null;
        const internalNote = form.elements?.internal_note?.value?.trim() || null;
        const visibleToStudent = !!form.elements?.visible_to_student?.checked;

        // Validar links
        const links = [];
        const linkRows = wrapEl.querySelectorAll('.cc-link-row');
        for (const row of linkRows) {
          const title = row.querySelector('.cc-link-title')?.value?.trim() || '';
          const url = row.querySelector('.cc-link-url')?.value?.trim() || '';
          if (url) {
            if (!/^https:\/\//i.test(url)) {
              throw new Error('Todos os links devem iniciar com https:// (segurança).');
            }
            links.push({ title: title || url, url });
          }
        }
        if (links.length > 5) {
          throw new Error('Permitido no máximo 5 links.');
        }

        // D60: Se escolheu "Falta com reposição" (needs_reschedule) e há texto digitado no report, confirmar descarte antes de gravar
        if (isScheduled && chosenPresence === 'needs_reschedule') {
          const hasTypedReport = !!(content || homework || studentNote || internalNote || links.length > 0);
          if (hasTypedReport) {
            const warnMsg = 'Você preencheu informações no Class Report, mas escolheu "Falta com reposição". A aula será enviada para reagendamento e o texto digitado no Class Report NÃO será salvo. Deseja continuar e descartar o texto?';
            const confirmed = typeof window.campanellaConfirm === 'function'
              ? await window.campanellaConfirm(warnMsg, 'Descartar texto do Class Report?', 'Confirmar e enviar para reagendamento')
              : window.confirm(warnMsg);
            if (!confirmed) {
              if (submitBtn) submitBtn.disabled = false;
              return;
            }
          }
        }

        // 1. Gravar presença primeiro se aula ainda estiver 'scheduled'
        if (isScheduled) {
          const noteForAttendance = internalNote ? internalNote.slice(0, 300) : null;
          const { error: recErr } = await sb.rpc('calendar_record_lesson', {
            p_lesson: lessonId,
            p_status: chosenPresence,
            p_note: noteForAttendance
          });

          if (recErr) throw recErr;

          // Atualiza estado local imediatamente para evitar nova chamada a calendar_record_lesson em caso de retry do report
          lesson.status = chosenPresence;
          attendanceJustRecorded = true;
          if (chosenPresence !== 'needs_reschedule') {
            markPresenceConfirmedUI(chosenPresence);
          }

          // Se a aula foi enviada para reposição ('needs_reschedule'), não há Class Report
          if (chosenPresence === 'needs_reschedule') {
            clearDraft(lessonId);
            closeDrawer();
            toast('Aula marcada para reagendamento com reposição.');
            if (callbacks.onSaved) await callbacks.onSaved();
            return;
          }
        }

        // 2. Gravar Class Report via RPC upsert
        const { error: upErr } = await sb.rpc('lesson_report_upsert', {
          p_lesson: lessonId,
          p_content: content,
          p_homework: homework,
          p_homework_due_date: homeworkDueDate,
          p_student_note: studentNote,
          p_internal_note: internalNote,
          p_links: links,
          p_visible_to_student: visibleToStudent
        });

        if (upErr) throw upErr;

        // Sucesso: limpar rascunho, fechar drawer e recarregar
        clearDraft(lessonId);
        closeDrawer();
        toast('Class Report salvo com sucesso!');

        if (callbacks.onSaved) {
          await callbacks.onSaved();
        }
      } catch (err) {
        console.error('Erro ao salvar Class Report:', err);
        const alreadyRecorded = lesson.status !== 'scheduled';
        const prefix = (attendanceJustRecorded || alreadyRecorded)
          ? 'A presença já foi registrada, mas houve erro ao salvar o Class Report: '
          : '';
        showDrawerError(prefix + (err.message || 'Erro ao salvar Class Report.'), alreadyRecorded);
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  // --- 3. Modal de Histórico de Versões e Restauração ---
  async function openHistoryModal(reportId, lessonId, callbacks) {
    if (!reportId) return;

    let versions = [];
    try {
      const { data, error } = await sb.rpc('lesson_report_history', { p_report: reportId });
      if (error) throw error;
      versions = Array.isArray(data) ? data : [];
    } catch (err) {
      toast('Erro ao buscar histórico: ' + (err.message || 'Falha de comunicação.'));
      return;
    }

    if (!versions.length) {
      toast('Nenhum histórico disponível para este relatório.');
      return;
    }

    showModal(`
      <div class="eyebrow">Class Report</div>
      <h2>Histórico de versões</h2>
      <p class="modal-intro">Veja as alterações realizadas e restaure uma versão anterior se necessário.</p>

      <div class="cc-history-list" style="display:flex;flex-direction:column;gap:12px;max-height:420px;overflow-y:auto;padding-right:4px;">
        ${versions.map((v, idx) => `
          <div class="cc-history-card" style="background:var(--cc-bg-card,#f8fafc);border:1px solid var(--cc-border);border-radius:8px;padding:12px;">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
              <div>
                <strong>Versão ${versions.length - idx}</strong>
                <span class="muted small" style="display:block;">${new Date(v.changed_at).toLocaleString('pt-BR')} · por ${safe(v.author_name)}</span>
              </div>
              <button type="button" class="btn mini light" data-action="ccRestoreVersion" data-id="${v.id}">Restaurar esta versão</button>
            </div>
            ${v.content ? `<div style="margin-top:8px;font-size:12px;color:var(--cc-text);line-height:1.4;"><strong>Conteúdo:</strong> ${safe(v.content.slice(0, 160))}${v.content.length > 160 ? '…' : ''}</div>` : ''}
            ${v.homework ? `<div style="margin-top:4px;font-size:12px;color:var(--cc-text);line-height:1.4;"><strong>Lição:</strong> ${safe(v.homework.slice(0, 120))}${v.homework.length > 120 ? '…' : ''}${v.homework_due_date ? ` (para ${dateBR(v.homework_due_date)})` : ''}</div>` : ''}
          </div>
        `).join('')}
      </div>

      <div class="form-footer" style="margin-top:16px;">
        <button type="button" class="btn ghost" data-action="close">Fechar</button>
      </div>
    `);

    // Handler de restauração
    const modalEl = document.getElementById('modal');
    if (modalEl) {
      modalEl.onclick = async (ev) => {
        const btn = ev.target.closest('[data-action="ccRestoreVersion"]');
        if (!btn) return;
        const historyId = btn.dataset.id;
        if (!historyId) return;

        if (!confirm('Deseja restaurar esta versão? O estado atual será salvo no histórico antes da restauração.')) return;

        try {
          const { error } = await sb.rpc('lesson_report_restore', { p_history_id: historyId });
          if (error) throw error;
          closeModal();
          toast('Versão restaurada com sucesso!');
          clearDraft(lessonId);
          openDrawer(lessonId, callbacks);
          if (callbacks.onSaved) await callbacks.onSaved();
        } catch (err) {
          alert('Erro ao restaurar versão: ' + (err.message || 'Falha de comunicação.'));
        }
      };
    }
  }

  // --- 4. Modal de Aulas Sem Registro ---
  function openUnrecordedModal(lessons = [], callbacks = {}) {
    const unrecorded = (lessons || []).filter(
      (l) => l.status === 'scheduled' && l.date && l.date < today()
    ).sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || ''));

    if (!unrecorded.length) {
      toast('Nenhuma aula pendente de registro no momento.');
      return;
    }

    showModal(`
      <div class="eyebrow">Atenção Pedagógica</div>
      <h2>Aulas sem registro (${unrecorded.length})</h2>
      <p class="modal-intro">Aulas passadas que ainda estão com status agendado. Registre a presença e o Class Report para manter a frequência e o cronograma atualizados.</p>

      <div class="table-wrap" style="max-height:420px;overflow-y:auto;">
        <table class="data-table">
          <thead>
            <tr>
              <th>Data</th>
              <th>Horário</th>
              <th>Aluno</th>
              <th>Aula</th>
              <th style="text-align:right;">Ação</th>
            </tr>
          </thead>
          <tbody>
            ${unrecorded.map((l) => `
              <tr>
                <td><strong>${dateBR(l.date)}</strong></td>
                <td>${safe(niceTime(l.time))}</td>
                <td><b>${safe(l.student_name)}</b></td>
                <td>Aula #${l.lesson_number}</td>
                <td style="text-align:right;">
                  <button type="button" class="btn mini primary" data-action="calOpenClassReport" data-id="${l.id}">Registrar Class Report</button>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>

      <div class="form-footer" style="margin-top:16px;">
        <button type="button" class="btn ghost" data-action="close">Fechar</button>
      </div>
    `);
  }

  // --- 5. Visão da Aba "Class Report" no Perfil do Aluno ---
  function renderStudentProfileReportTab(studentId, schoolId, reportsList = [], filterOptions = {}) {
    const { period = 'all', onlyHomework = false, onlyUnrecorded = false, sortDir = 'desc' } = filterOptions;

    let items = Array.isArray(reportsList) ? [...reportsList] : [];

    // Filtros
    if (onlyHomework) {
      items = items.filter((x) => x.homework && x.homework.trim().length > 0);
    }
    if (onlyUnrecorded) {
      items = items.filter((x) => x.status === 'scheduled' && x.date && x.date < today());
    }
    if (period === 'last_30') {
      // D64: Cálculo do corte em America/Sao_Paulo (sem toISOString)
      const base = new Date(today() + 'T12:00:00');
      base.setDate(base.getDate() - 30);
      const iso30 = [base.getFullYear(), String(base.getMonth() + 1).padStart(2, '0'), String(base.getDate()).padStart(2, '0')].join('-');
      items = items.filter((x) => x.date && x.date >= iso30);
    }

    // Ordenação por data
    items.sort((a, b) => {
      const da = a.date || a.original_date || '';
      const db = b.date || b.original_date || '';
      return sortDir === 'asc' ? da.localeCompare(db) : db.localeCompare(da);
    });

    return `
      <div class="cc-profile-reports-wrap">
        <!-- Barra de Filtros e Ações -->
        <div class="cc-profile-reports-toolbar">
          <div class="cc-reports-filters">
            <label class="small">
              Período
              <select id="ccReportsPeriodFilter" data-action="ccChangeReportFilter">
                <option value="all" ${period === 'all' ? 'selected' : ''}>Todas as aulas</option>
                <option value="last_30" ${period === 'last_30' ? 'selected' : ''}>Últimos 30 dias</option>
              </select>
            </label>
            <label class="cc-checkbox-filter small">
              <input type="checkbox" id="ccReportsHomeworkFilter" data-action="ccToggleReportHomework" ${onlyHomework ? 'checked' : ''}>
              <span>Só com lição de casa</span>
            </label>
            <label class="cc-checkbox-filter small">
              <input type="checkbox" id="ccReportsUnrecordedFilter" data-action="ccToggleReportUnrecorded" ${onlyUnrecorded ? 'checked' : ''}>
              <span>Sem registro</span>
            </label>
            <button type="button" class="btn mini ghost" data-action="ccToggleSortDir" title="Alternar ordenação por data">
              ${sortDir === 'desc' ? 'Data ↓ (mais recentes)' : 'Data ↑ (mais antigas)'}
            </button>
          </div>
          <div class="cc-reports-count muted small">
            ${items.length} ${items.length === 1 ? 'registro' : 'registros'}
          </div>
        </div>

        <!-- Tabela Diário de Classe -->
        <div class="table-wrap cc-profile-reports-table-wrap">
          <table class="data-table cc-reports-table">
            <thead>
              <tr>
                <th style="width:70px;">Aula</th>
                <th style="width:110px;">Data</th>
                <th style="width:130px;">Situação</th>
                <th style="width:120px;">Professor</th>
                <th>Conteúdo ministrado</th>
                <th>Lição de casa</th>
                <th style="width:70px;text-align:center;">Recado</th>
                <th>Obs. interna</th>
                <th style="width:90px;text-align:right;">Ação</th>
              </tr>
            </thead>
            <tbody>
              ${items.length ? items.map((r) => {
                const isPastUnrecorded = r.status === 'scheduled' && r.date && r.date < today();
                const statusLabel = isPastUnrecorded ? 'Sem registro' : (r.status === 'completed' ? 'Presente' : r.status === 'absent_consumed' ? 'Falta cobrada' : r.status === 'needs_reschedule' ? 'A reagendar' : 'Agendada');
                const statusCls = isPastUnrecorded ? 'pill-warning' : (r.status === 'completed' ? 'pill-signed' : r.status === 'absent_consumed' ? 'pill-neutral' : 'pill-light');

                return `
                  <tr class="cc-report-row ${isPastUnrecorded ? 'is-unrecorded-row' : ''}" data-action="ccOpenReportRow" data-id="${r.lesson_id}" style="cursor:pointer;">
                    <td><strong>#${r.lesson_number}</strong></td>
                    <td>
                      <span>${r.date ? dateBR(r.date) : 'A definir'}</span>
                      ${r.time ? `<small class="muted" style="display:block;">${safe(niceTime(r.time))}</small>` : ''}
                    </td>
                    <td>
                      <span class="pill ${statusCls}">${statusLabel}</span>
                    </td>
                    <td><small>${safe(r.teacher_name)}</small></td>
                    <td>
                      ${r.content ? `<span class="cc-cell-text" title="${safe(r.content)}">${safe(r.content.length > 90 ? r.content.slice(0, 88) + '…' : r.content)}</span>` : '<span class="muted small">—</span>'}
                    </td>
                    <td>
                      ${r.homework ? `
                        <div>
                          <span class="cc-cell-text" title="${safe(r.homework)}">${safe(r.homework.length > 80 ? r.homework.slice(0, 78) + '…' : r.homework)}</span>
                          ${r.homework_due_date ? `<small class="muted" style="display:block;">Entrega: ${dateBR(r.homework_due_date)}</small>` : ''}
                        </div>
                      ` : '<span class="muted small">—</span>'}
                    </td>
                    <td style="text-align:center;">
                      ${r.student_note ? `<span title="${safe(r.student_note)}" style="cursor:help;font-size:16px;">💬</span>` : '<span class="muted">—</span>'}
                    </td>
                    <td>
                      ${r.internal_note ? `
                        <div style="font-size:11px;color:var(--text-secondary,#475569);">
                          <span class="pill pill-warning" style="font-size:9px;padding:1px 4px;margin-right:4px;">Interna</span>
                          <span title="${safe(r.internal_note)}">${safe(r.internal_note.length > 60 ? r.internal_note.slice(0, 58) + '…' : r.internal_note)}</span>
                        </div>
                      ` : '<span class="muted small">—</span>'}
                    </td>
                    <td style="text-align:right;">
                      <button type="button" class="btn mini ${r.has_report ? 'light' : 'primary'}" data-action="ccOpenReportRow" data-id="${r.lesson_id}">
                        ${r.has_report ? 'Ver report' : (isPastUnrecorded ? 'Registrar' : 'Report')}
                      </button>
                    </td>
                  </tr>
                `;
              }).join('') : `
                <tr>
                  <td colspan="9" style="text-align:center;padding:24px;color:var(--muted,#64748b);">
                    Nenhum Class Report encontrado com os filtros selecionados.
                  </td>
                </tr>
              `}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // --- 6. Visão da Aba "Lição de Casa" no Perfil do Aluno ---
  function renderStudentProfileHomeworkTab(reportsList = []) {
    const homeworkItems = (reportsList || []).filter(
      (x) => x.homework && x.homework.trim().length > 0
    ).sort((a, b) => {
      const da = a.homework_due_date || a.date || '9999-12-31';
      const db = b.homework_due_date || b.date || '9999-12-31';
      return da.localeCompare(db);
    });

    if (!homeworkItems.length) {
      return `
        <div class="panel cal-section" style="padding:24px;text-align:center;">
          <p class="muted">Nenhuma lição de casa registrada para este aluno.</p>
        </div>
      `;
    }

    const t = today();

    return `
      <div class="cc-homework-list" style="display:flex;flex-direction:column;gap:12px;">
        ${homeworkItems.map((h) => {
          const isOverdue = h.homework_due_date && h.homework_due_date < t;
          const isDueToday = h.homework_due_date === t;
          const dueBadge = isDueToday ? '<span class="pill pill-warning">Entrega hoje!</span>' : (isOverdue ? '<span class="pill pill-neutral">Entrega passada</span>' : '<span class="pill pill-signed">Próxima entrega</span>');
          const links = Array.isArray(h.links) ? h.links : [];

          return `
            <div class="cc-homework-card ${isOverdue ? 'is-overdue' : ''}">
              <div class="cc-hw-head">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  ${dueBadge}
                  <strong>${h.homework_due_date ? `Entrega até ${dateBR(h.homework_due_date)}` : 'Sem data definida'}</strong>
                  <span class="muted small">· Origem: <strong>Aula #${h.lesson_number}</strong> (${dateBR(h.date)}) · Prof. ${safe(h.teacher_name)}</span>
                </div>
                <button type="button" class="btn mini light" data-action="ccOpenReportRow" data-id="${h.lesson_id}">Abrir Class Report</button>
              </div>

              <div class="cc-hw-body">
                <p class="cc-hw-text">${safe(h.homework)}</p>
                ${links.length ? `
                  <div class="cc-hw-links">
                    <span class="small" style="font-weight:600;display:block;margin-bottom:4px;">Links anexados:</span>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      ${links.map((lk) => `
                        <a href="${safeAttr(lk.url)}" target="_blank" rel="noopener noreferrer" class="btn mini ghost" style="text-decoration:underline;">
                          🔗 ${safe(lk.title || lk.url)}
                        </a>
                      `).join('')}
                    </div>
                  </div>
                ` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  return {
    openDrawer,
    closeDrawer,
    openHistoryModal,
    openUnrecordedModal,
    renderStudentProfileReportTab,
    renderStudentProfileHomeworkTab,
    getDraft,
    saveDraft,
    clearDraft
  };
}
