// Testes E2E em Chrome headless para Campanella v8.11.0 (CANC + PERM + MOD + versao)
// ZERO chamadas ao banco de producao. Dados 100% sinteticos "TESTE DEV".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TEST_PORT || 8115);

const SCHOOL_ID = '11111111-1111-4111-8111-111111118110';
const SUPER_USER_ID = '22222222-2222-4222-8222-222222228110';
const COMMON_USER_ID = '22222222-2222-4222-8222-222222228111';
const T1 = '44444444-4444-4444-8444-444444448110';
const SLOT_MON = '77777777-7777-4777-8777-777777778110';
const PKG_10 = '88888888-8888-4888-8888-888888888110';
const S1 = '55555555-5555-4555-8555-555555558110';
const S2 = '55555555-5555-4555-8555-555555558111';
const E1 = 'e1000001-1111-4111-8111-111111118110';
const C1 = 'c1000001-1111-4111-8111-111111118110';
const E2 = 'e1000002-1111-4111-8111-111111118111';
const C2 = 'c1000002-1111-4111-8111-111111118111';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}
function addDaysISO(n) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function createBackendState({ asCommonAdmin = false, deletionPending = false, failSchoolDetailsRpc = false, zeroModels = false } = {}) {
  const activeUserId = asCommonAdmin ? COMMON_USER_ID : SUPER_USER_ID;
  return {
    schoolId: SCHOOL_ID,
    user: { id: activeUserId, email: asCommonAdmin ? 'comum@example.invalid' : 'super@example.invalid', user_metadata: { full_name: asCommonAdmin ? 'TESTE DEV Admin Comum' : 'TESTE DEV Super Admin' } },
    failSchoolDetailsRpc,
    rpcLog: [],
    directSchoolPatches: 0,
    lessons: [
      { id: 'l-1', contract_id: C1, enrollment_id: E1, student_id: S1, teacher_id: T1, teacher_name: 'TESTE DEV Prof', number: 1, lesson_number: 1, date: addDaysISO(5), time: '09:00', original_date: addDaysISO(5), original_time: '09:00', duration: 60, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] },
      { id: 'l-2', contract_id: C1, enrollment_id: E1, student_id: S1, teacher_id: T1, teacher_name: 'TESTE DEV Prof', number: 2, lesson_number: 2, date: addDaysISO(45), time: '09:00', original_date: addDaysISO(45), original_time: '09:00', duration: 60, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] },
      { id: 'l-3', contract_id: C2, enrollment_id: E2, student_id: S2, teacher_id: T1, teacher_name: 'TESTE DEV Prof', number: 1, lesson_number: 1, date: addDaysISO(10), time: '10:00', original_date: addDaysISO(10), original_time: '10:00', duration: 60, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] }
    ],
    tables: {
      profiles: [
        { id: SUPER_USER_ID, email: 'super@example.invalid', full_name: 'TESTE DEV Super Admin' },
        { id: COMMON_USER_ID, email: 'comum@example.invalid', full_name: 'TESTE DEV Admin Comum' }
      ],
      platform_admins: [],
      schools: [{
        id: SCHOOL_ID,
        name: 'TESTE DEV Escola v8110',
        admin_user_id: SUPER_USER_ID,
        contact_email: 'escola@example.invalid',
        deletion_requested_at: deletionPending ? new Date().toISOString() : null,
        deletion_due_at: deletionPending ? new Date(Date.now() + 20 * 86400000).toISOString() : null,
        deletion_started_at: null,
        status: 'active',
        active: true
      }],
      school_members: [
        { school_id: SCHOOL_ID, user_id: SUPER_USER_ID, role: 'admin', created_at: '2026-01-01T00:00:00Z' },
        { school_id: SCHOOL_ID, user_id: COMMON_USER_ID, role: 'admin', created_at: '2026-01-02T00:00:00Z' }
      ],
      school_licenses: [{ id: 'lic-1', school_id: SCHOOL_ID, plan: 'profissional', suspended_at: null, expires_on: '2099-12-31' }],
      school_settings: [{ id: 'set-1', school_id: SCHOOL_ID, owner_name: 'TESTE DEV Owner' }],
      external_signatures: [],
      teachers: [{ id: T1, school_id: SCHOOL_ID, name: 'TESTE DEV Prof', email: 'prof@example.invalid', active: true }],
      packages: [{ id: PKG_10, school_id: SCHOOL_ID, name: 'TESTE DEV Pacote 10', kind: 'individual', duration_type: 'trimestral', duration_months: 3, lessons_count: 10, weekly_frequency: 1, default_total: 1000, active: true, created_at: '2026-01-01T10:00:00Z' }],
      crm_pipeline_columns: [],
      leads: [],
      crm_activities: [],
      crm_followups: [],
      crm_appointments: [],
      crm_tags: [],
      interviews: [],
      interview_invites: [],
      contract_types: zeroModels ? [] : [{ id: 'ct-1', school_id: SCHOOL_ID, name: 'Modelo Escola Individual', kind: 'individual', body_text: 'Contrato {{nome_aluno}} {{cpf_aluno}} {{email_aluno}} {{telefone_aluno}} {{endereco_aluno}} {{curso}} {{quantidade_aulas}} {{valor_total}} {{parcelas}} {{valor_parcela}} {{data_inicio}} {{data_termino}} {{assinatura/contratado}} {{assinatura/contratante}}', active: true }],
      students: [
        { id: S1, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno Cancelamento', email: 's1@example.invalid', phone: '11910000001', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON], created_at: '2026-12-01T10:00:00Z' },
        { id: S2, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno Termino', email: 's2@example.invalid', phone: '11910000002', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON], created_at: '2026-12-02T10:00:00Z' }
      ],
      enrollments: [
        { id: E1, school_id: SCHOOL_ID, student_id: S1, teacher_id: T1, course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', kind: 'individual', enrollment_mode: 'package', lessons_count: 10, weekly_frequency: 1, start_date: addDaysISO(-10), end_date: addDaysISO(90), origin: 'ongoing', status: 'active', ongoing_data: { remaining_lessons: 10, lessons_done_before: 0, overflow_policy: 'to_reschedule' }, schedule_data: { calendar_v6: { slot_ids: [SLOT_MON] } }, cancellation_notice_at: null, cancellation_effective_date: null, closure_reason: null, created_at: '2026-12-01T10:00:00Z' },
        { id: E2, school_id: SCHOOL_ID, student_id: S2, teacher_id: T1, course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', kind: 'individual', enrollment_mode: 'package', lessons_count: 10, weekly_frequency: 1, start_date: addDaysISO(-10), end_date: addDaysISO(90), origin: 'new', status: 'active', schedule_data: { calendar_v6: { slot_ids: [SLOT_MON] } }, cancellation_notice_at: null, cancellation_effective_date: null, closure_reason: null, created_at: '2026-12-02T10:00:00Z' }
      ],
      contracts: [
        {
          id: C1, school_id: SCHOOL_ID, enrollment_id: E1, student_id: S1, kind: 'individual', status: 'signed',
          enrollment_origin: 'ongoing', schedule_from_date: addDaysISO(-10), contract_type_id: null, template_version: 'preexisting', created_at: '2026-12-01T10:00:00Z',
          terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof', course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', lessons_count: 10, remaining_lessons: 10, weekly_frequency: 1, start_date: addDaysISO(-10), end_date: addDaysISO(90), overflow_policy: 'to_reschedule', ongoing: { remaining_lessons: 10, lessons_done_before: 0, overflow_policy: 'to_reschedule' }, calendar_v6: { slot_ids: [SLOT_MON], calculated_end: addDaysISO(90) } },
          audit: {}
        },
        {
          id: C2, school_id: SCHOOL_ID, enrollment_id: E2, student_id: S2, kind: 'individual', status: 'signed',
          enrollment_origin: 'new', contract_type_id: null, template_version: 'v1', created_at: '2026-12-02T10:00:00Z',
          terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof', course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', lessons_count: 10, weekly_frequency: 1, start_date: addDaysISO(-10), end_date: addDaysISO(90), calendar_v6: { slot_ids: [SLOT_MON], calculated_end: addDaysISO(90) } },
          audit: {}
        }
      ]
    },
    slots: [
      { id: SLOT_MON, teacher_id: T1, weekday: 1, time: '09:00', duration: 60, active: true, slot_date: null }
    ]
  };
}

function handleRpc(state, name, body) {
  state.rpcLog.push({ rpc: name, body });
  if (name === 'list_my_schools') return state.tables.schools;
  if (name === 'is_platform_admin') return false;
  if (name === 'ensure_default_crm_columns') return null;
  if (name === 'accept_my_pending_invites') return { admin_accepted: 0, teacher_accepted: 0 };
  if (name === 'crm_sync_pipeline') return null;
  if (name === 'apply_due_enrollment_cancellations') return 0;
  if (name === 'has_active_school_license') return true;
  if (name === 'get_school_license_status') return { active: true, status: 'active', plan: 'profissional', expires_on: '2099-12-31' };
  if (name === 'school_admin_list') return { members: [], invites: [] };
  if (name === 'calendar_my_access') return [];
  if (name === 'calendar_weekly_roster') return [];
  if (name === 'calendar_list_blocks') return [];
  if (name === 'calendar_list_student_pauses') return [];
  if (name === 'calendar_year_summary') return [];
  if (name === 'student_reports_list') return [];
  if (name === 'calendar_overview') {
    return {
      admin: true, my_teacher_id: null, teachers: state.tables.teachers, teacher_access: [], adopted_ids: [],
      slots: state.slots, blocks: [], interviews: [], pauses: [],
      students: state.tables.students.map(s => ({ id: s.id, name: s.full_name, teacher_id: s.calendar_teacher_id, slot_ids: s.calendar_slot_ids })),
      lessons: state.lessons.map(l => ({ ...l, student_name: state.tables.students.find(s => s.id === l.student_id)?.full_name || 'Aluno' }))
    };
  }
  if (name === 'calendar_student_profile') {
    const s = state.tables.students.find(x => x.id === body.p_student);
    const cs = state.tables.contracts.filter(c => c.student_id === s.id);
    return {
      id: s.id, name: s.full_name, teacher_id: s.calendar_teacher_id, slot_ids: s.calendar_slot_ids,
      current_slots: (s.calendar_slot_ids || []).map(sid => state.slots.find(x => x.id === sid)).filter(Boolean),
      phone: s.phone, email: s.email,
      contracts: cs.map(c => {
        const e = state.tables.enrollments.find(x => x.id === c.enrollment_id);
        const schedCancel = e?.cancellation_notice_at && e?.cancellation_effective_date && e.cancellation_effective_date >= todayISO() ? e.cancellation_effective_date : null;
        return {
          id: c.id, enrollment_id: c.enrollment_id, kind: c.kind, status: c.status,
          enrollment_origin: e?.origin || c.enrollment_origin, enrollment_status: e?.status || 'active',
          scheduled_cancellation_date: schedCancel, cancellation_effective_date: e?.cancellation_effective_date || null,
          teacher_id: c.terms.teacher_id, teacher_name: c.terms.teacher_name, course: c.terms.course,
          package: c.terms.package_name, total: String(e?.lessons_count || c.terms.lessons_count),
          start: c.terms.start_date, contract_end: c.terms.end_date, terms: c.terms, audit: c.audit || {},
          lessons: state.lessons.filter(l => l.contract_id === c.id)
        };
      })
    };
  }
  if (name === 'update_school_details') {
    if (state.failSchoolDetailsRpc) {
      const err = new Error('Informe um e-mail institucional valido');
      err.status = 400;
      throw err;
    }
    return true;
  }
  if (name === 'close_enrollment') {
    // Valida exatamente a nova assinatura 4-arg (sem p_keep_until_date!)
    assert.equal('p_keep_until_date' in body, false, 'close_enrollment NAO deve enviar p_keep_until_date');
    assert.ok(['cancelled', 'term_end'].includes(body.p_closure_type), 'p_closure_type deve ser cancelled ou term_end');
    const c = state.tables.contracts.find(x => x.id === body.p_contract_id);
    const e = state.tables.enrollments.find(x => x.id === c.enrollment_id);
    if (body.p_closure_type === 'cancelled' && body.p_closed_date > todayISO()) {
      e.cancellation_notice_at = todayISO();
      e.cancellation_effective_date = body.p_closed_date;
      e.closure_reason = body.p_reason || null;
      c.closure_reason = body.p_reason || null;
      c.audit = { ...(c.audit || {}), scheduled_cancellation: { type: 'cancelled', effective_date: body.p_closed_date, reason: body.p_reason || null } };
      return { status: 'scheduled_cancellation', closure_type: 'cancelled', enrollment_id: e.id, contract_id: c.id, effective_date: body.p_closed_date, cancelled_lessons: 1 };
    }
    e.status = body.p_closure_type === 'term_end' ? 'closed' : 'cancelled';
    e.cancellation_notice_at = null;
    e.cancellation_effective_date = body.p_closed_date;
    e.closure_reason = body.p_reason || null;
    c.status = 'closed';
    c.closure_reason = body.p_reason || null;
    return { status: e.status, closure_type: body.p_closure_type, enrollment_id: e.id, contract_id: c.id, effective_date: body.p_closed_date, cancelled_lessons: 1 };
  }
  if (name === 'update_scheduled_cancellation') {
    const e = state.tables.enrollments.find(x => x.id === body.p_enrollment_id);
    const c = state.tables.contracts.find(x => x.enrollment_id === e.id);
    if (body.p_new_date === null) {
      e.cancellation_notice_at = null;
      e.cancellation_effective_date = null;
      e.closure_reason = null;
      if (c?.audit) delete c.audit.scheduled_cancellation;
      return { action: 'undone', enrollment_id: e.id, contract_id: c.id, restored_lessons: 1, needs_reschedule_lessons: 0 };
    }
    const oldDate = e.cancellation_effective_date;
    e.cancellation_effective_date = body.p_new_date;
    c.audit = { ...(c.audit || {}), scheduled_cancellation: { type: 'cancelled', effective_date: body.p_new_date } };
    return { action: body.p_new_date > oldDate ? 'extended' : 'shortened', enrollment_id: e.id, contract_id: c.id, old_date: oldDate, effective_date: body.p_new_date, restored_lessons: 1, cancelled_lessons: 0 };
  }
  return null;
}

function startStaticServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const cleanPath = (req.url || '/').split('?')[0];
      const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
      const fullPath = path.join(ROOT_DIR, rel);
      if (!fullPath.startsWith(ROOT_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

async function openMockedPage(browser, state) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = req.url();
    if (!url.includes('tyxmskdgbnrcaacwwkhi.supabase.co')) { req.continue(); return; }
    const u = new URL(url);
    const method = req.method();
    if (method === 'OPTIONS') {
      return req.respond({
        status: 204,
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'access-control-allow-headers': '*' },
        body: ''
      });
    }
    const jsonResp = (data, status = 200) => req.respond({
      status,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      body: JSON.stringify(data)
    });
    if (u.pathname.startsWith('/auth/v1/')) {
      if (u.pathname.endsWith('/user')) return jsonResp(state.user);
      if (u.pathname.endsWith('/token')) return jsonResp({ access_token: 'mock-jwt', token_type: 'bearer', expires_in: 3600, refresh_token: 'mock-ref', user: state.user });
      return jsonResp({});
    }
    if (u.pathname.startsWith('/rest/v1/rpc/')) {
      const rpcName = u.pathname.replace('/rest/v1/rpc/', '');
      const body = req.postData() ? JSON.parse(req.postData()) : {};
      try {
        return jsonResp(handleRpc(state, rpcName, body));
      } catch (err) {
        return jsonResp({ message: err.message }, err.status || 400);
      }
    }
    if (u.pathname.startsWith('/rest/v1/')) {
      const table = u.pathname.replace('/rest/v1/', '');
      if (method === 'PATCH' && table === 'schools') {
        state.directSchoolPatches += 1;
        return jsonResp({ message: 'permission denied' }, 403);
      }
      const rows = state.tables[table] || [];
      if (method === 'GET') {
        let out = rows.slice();
        for (const [k, v] of u.searchParams.entries()) {
          if (k === 'select' || k === 'order' || k === 'limit') continue;
          if (v.startsWith('eq.')) out = out.filter(r => String(r[k]) === v.slice(3));
        }
        const accept = req.headers()['accept'] || '';
        if (accept.includes('vnd.pgrst.object+json')) return jsonResp(out[0] || null);
        return jsonResp(out);
      }
      return jsonResp(rows);
    }
    return jsonResp({});
  });

  await page.evaluateOnNewDocument((s) => {
    try {
      if (window.self !== window.top) return;
      const sess = { access_token: 'mock-jwt', refresh_token: 'mock-refresh', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user: s.user };
      localStorage.setItem('sb-tyxmskdgbnrcaacwwkhi-auth-token', JSON.stringify(sess));
      localStorage.setItem('campanella:escola:' + s.user.id, s.schoolId);
    } catch (_) {}
  }, state);

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.shell', { timeout: 15000 });
  return page;
}

async function main() {
  console.log('=== Campanella v8.11.0 — Testes E2E (Chrome Headless) ===');
  const server = await startStaticServer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  try {
    // 1) MOD HTTP checks: templates/* e js/templates.js devem ser 404; exemplos/* e ajuda-contratos.html devem ser 200!
    console.log('1) Verificando HTTP 404 nos contratos padrao removidos e 200 no exemplo de marcadores...');
    for (const p of ['/templates/individual.docx', '/templates/menor.docx', '/templates/dupla.docx', '/templates/individual.html', '/js/templates.js']) {
      const r = await fetch(`http://127.0.0.1:${PORT}${p}`);
      assert.equal(r.status, 404, `${p} deve retornar 404 (removido)`);
    }
    const rEx = await fetch(`http://127.0.0.1:${PORT}/exemplos/Modelo_de_Contrato_com_Marcadores.docx`);
    assert.equal(rEx.status, 200, 'exemplos/Modelo_de_Contrato_com_Marcadores.docx DEVE continuar existindo (200)');
    const rHelp = await fetch(`http://127.0.0.1:${PORT}/ajuda-contratos.html`);
    assert.equal(rHelp.status, 200);
    const helpHtml = await rHelp.text();
    assert.ok(helpHtml.includes('exemplos/Modelo_de_Contrato_com_Marcadores.docx'), 'ajuda-contratos.html preserva link do arquivo de exemplo');
    console.log('   OK: 404 nos modelos padrao removidos + 200 no arquivo de exemplo e ajuda-contratos.html!');

    // 2) CANC UI completo (Super Admin)
    console.log('2) Verificando CANC UI (app-open RPC, modal sem aviso previo, cancelamento agendado, badge, bloqueios, alterar/desfazer, termino)...');
    const st1 = createBackendState();
    const p1 = await openMockedPage(browser, st1);

    // Verifica que apply_due_enrollment_cancellations foi chamada no carregamento
    assert.ok(st1.rpcLog.some(x => x.rpc === 'apply_due_enrollment_cancellations' && x.body.p_school === SCHOOL_ID), 'App-open deve chamar apply_due_enrollment_cancellations');

    const navTo = (page, p) => page.evaluate((pg) => { document.querySelector(`[data-action="navigate"][data-page="${pg}"]`)?.click(); }, p);

    // Abrir pagina Matriculas
    await navTo(p1, 'students');
    await p1.waitForFunction(() => document.body.innerText.includes('TESTE DEV Aluno Cancelamento'));

    // Abrir modal Encerrar matricula no C1
    await p1.evaluate((cid) => {
      document.querySelector(`[data-action="closeEnrollment"][data-id="${cid}"]`)?.click();
    }, C1);
    await p1.waitForSelector('#closeEnrollmentForm');
    const modalText = await p1.$eval('#modal', el => el.innerText);
    assert.ok(modalText.includes('Tipo de encerramento'), 'Modal deve exibir Tipo de encerramento');
    assert.ok(modalText.includes('Último dia de aula'), 'Modal deve exibir Ultimo dia de aula');
    assert.ok(!/aviso pr[eé]vio/i.test(modalText), 'Modal NAO pode mencionar aviso previo');

    // Testar que term_end define max=today()
    await p1.select('#closeEnrollmentType', 'term_end');
    const maxTerm = await p1.$eval('#closeEnrollmentForm input[name="closed_date"]', el => el.max);
    assert.equal(maxTerm, todayISO(), 'Término do contrato deve limitar data a hoje');

    // Voltar para Cancelamento e agendar para +20 dias
    const futDate = addDaysISO(20);
    await p1.select('#closeEnrollmentType', 'cancelled');
    await p1.$eval('#closeEnrollmentForm input[name="closed_date"]', (el, val) => { el.value = val; el.dispatchEvent(new Event('change', { bubbles: true })); }, futDate);
    const hintFut = await p1.$eval('#closeEnrollmentHint', el => el.innerText);
    assert.ok(hintFut.includes('Cancelamento agendado para'), `Hint futuro esperado, obtido: ${hintFut}`);
    await p1.type('#closeEnrollmentForm input[name="reason"]', 'TESTE DEV mudanca');
    await p1.click('#closeEnrollmentSubmit');
    await p1.waitForFunction(() => !document.querySelector('#closeEnrollmentForm') && document.body.innerText.includes('Cancelamento agendado para'), { timeout: 8000 });

    const closeCall1 = st1.rpcLog.find(x => x.rpc === 'close_enrollment' && x.body.p_contract_id === C1);
    assert.equal(closeCall1.body.p_closure_type, 'cancelled');
    assert.equal(closeCall1.body.p_closed_date, futDate);
    assert.equal(closeCall1.body.p_reason, 'TESTE DEV mudanca');

    // Verificar badge "Cancelamento agendado para dd/mm/aaaa" na tabela e ZERO "aviso previo"
    const bodyAfterSched = await p1.evaluate(() => document.body.innerText);
    assert.ok(bodyAfterSched.includes('Cancelamento agendado para'), 'Badge de cancelamento agendado deve aparecer');
    assert.ok(!/aviso pr[eé]vio/i.test(bodyAfterSched), 'Tela NAO pode mostrar aviso previo');

    // Clicar em "Ajustar saldo" durante cancelamento agendado -> bloqueio no front com mensagem exata
    await p1.evaluate((cid) => {
      document.querySelector(`[data-action="adjustOngoingBalance"][data-id="${cid}"]`)?.click();
    }, C1);
    await p1.waitForFunction(() => document.querySelector('#toast')?.innerText.includes('cancelamento agendado para'));

    // Abrir "Alterar cancelamento agendado" -> adiar +10 dias e depois Desfazer
    await p1.evaluate((cid) => {
      document.querySelector(`[data-action="manageScheduledCancellation"][data-id="${cid}"]`)?.click();
    }, C1);
    await p1.waitForSelector('#updateScheduledCancellationForm');
    const futDate2 = addDaysISO(30);
    await p1.$eval('#updateScheduledCancellationForm input[name="new_date"]', (el, val) => { el.value = val; }, futDate2);
    await p1.click('#updateScheduledCancellationForm button[type="submit"]');
    await p1.waitForFunction(() => !document.querySelector('#updateScheduledCancellationForm') && document.querySelector('#toast')?.innerText.includes('alterado para'), { timeout: 8000 });
    assert.ok(st1.rpcLog.some(x => x.rpc === 'update_scheduled_cancellation' && x.body.p_new_date === futDate2), 'Salvar nova data deve chamar update_scheduled_cancellation');

    // Abrir novamente e clicar Desfazer
    await p1.evaluate((cid) => {
      document.querySelector(`[data-action="manageScheduledCancellation"][data-id="${cid}"]`)?.click();
    }, C1);
    await p1.waitForSelector('#updateScheduledCancellationForm', { timeout: 8000 });
    await p1.evaluate(() => { window.campanellaConfirm = async () => true; });
    await p1.click('[data-action="undoScheduledCancellation"]');
    await p1.waitForFunction(() => !document.querySelector('#updateScheduledCancellationForm') && document.querySelector('#toast')?.innerText.includes('desfeito'), { timeout: 8000 });
    assert.ok(st1.rpcLog.some(x => x.rpc === 'update_scheduled_cancellation' && x.body.p_new_date === null), 'Desfazer deve chamar update_scheduled_cancellation com p_new_date=null');

    // Encerrar C2 por Término do contrato
    await p1.evaluate((cid) => {
      document.querySelector(`[data-action="closeEnrollment"][data-id="${cid}"]`)?.click();
    }, C2);
    await p1.waitForSelector('#closeEnrollmentForm', { timeout: 8000 });
    await p1.select('#closeEnrollmentType', 'term_end');
    await p1.click('#closeEnrollmentSubmit');
    await p1.waitForFunction(() => !document.querySelector('#closeEnrollmentForm') && document.querySelector('#toast')?.innerText.includes('término'), { timeout: 8000 });
    const termCall = st1.rpcLog.find(x => x.rpc === 'close_enrollment' && x.body.p_contract_id === C2);
    assert.equal(termCall.body.p_closure_type, 'term_end');
    await p1.close();
    console.log('   OK: CANC UI completo (modal, badge, bloqueio, alterar/desfazer, termino) PASSOU!');

    // 3) PERM UI: Admin comum NAO ve Restaurar escola / Cancelar exclusao; schoolDetailsForm NAO faz fallback PATCH
    console.log('3) Verificando PERM UI (admin comum sem botao Restaurar/Cancelar exclusao + Super Admin ve + sem fallback PATCH)...');
    const stCommon = createBackendState({ asCommonAdmin: true, deletionPending: true, failSchoolDetailsRpc: true });
    const pCommon = await openMockedPage(browser, stCommon);
    await navTo(pCommon, 'settings');
    await pCommon.waitForSelector('[data-action="navigate"][data-page="settings-deletion"]', { timeout: 8000 });
    await navTo(pCommon, 'settings-deletion');
    await pCommon.waitForFunction(() => document.body.innerText.includes('Exclusão da escola'), { timeout: 8000 });
    const restoreBtnsCommon = await pCommon.$$('[data-action="restoreSchool"]');
    assert.equal(restoreBtnsCommon.length, 0, 'Admin comum NAO pode ver nenhum botao restoreSchool (nem banner nem aba Exclusao)');
    const delTextCommon = await pCommon.evaluate(() => document.body.innerText);
    assert.ok(delTextCommon.includes('Somente o Administrador Super (dono) da escola pode restaurar a escola.'), 'Deve mostrar aviso de restricao ao Administrador Super');
    await pCommon.close();

    // Super Admin VE botoes de restaurar e schoolDetailsForm NAO faz fallback PATCH quando RPC falha
    const stSuperDel = createBackendState({ asCommonAdmin: false, deletionPending: true, failSchoolDetailsRpc: true });
    const pSuperDel = await openMockedPage(browser, stSuperDel);
    await navTo(pSuperDel, 'settings');
    await pSuperDel.waitForSelector('[data-action="navigate"][data-page="settings-deletion"]', { timeout: 8000 });
    await navTo(pSuperDel, 'settings-deletion');
    await pSuperDel.waitForFunction(() => document.body.innerText.includes('Exclusão da escola'), { timeout: 8000 });
    const restoreBtnsSuper = await pSuperDel.$$('[data-action="restoreSchool"]');
    assert.ok(restoreBtnsSuper.length >= 2, 'Super Admin DEVE ver botao no banner e na aba Exclusao');

    // Testar schoolDetailsForm sem fallback PATCH quando update_school_details falha
    const stDetails = createBackendState({ asCommonAdmin: false, deletionPending: false, failSchoolDetailsRpc: true });
    const pDetails = await openMockedPage(browser, stDetails);
    await navTo(pDetails, 'settings');
    await pDetails.waitForSelector('[data-action="navigate"][data-page="settings-identity"]', { timeout: 8000 });
    await navTo(pDetails, 'settings-identity');
    await pDetails.waitForSelector('#schoolDetailsForm', { timeout: 8000 });
    await pDetails.click('#schoolDetailsForm button.btn');
    await pDetails.waitForFunction(() => document.querySelector('#toast')?.innerText.includes('valido'), { timeout: 8000 });
    assert.equal(stDetails.directSchoolPatches, 0, 'schoolDetailsForm NAO pode fazer fallback direto em PATCH /rest/v1/schools');
    await pSuperDel.close();
    await pDetails.close();
    console.log('   OK: PERM UI (Super Admin vs admin comum + zero fallback PATCH em schools) PASSOU!');

    // 4) MOD UI: escola sem modelos mostra aviso claro; Contrato preexistente e Em andamento continuam funcionando
    console.log('4) Verificando MOD UI (escola sem modelos mostra aviso; preexistente e em andamento liberados)...');
    const stNoMod = createBackendState({ zeroModels: true });
    const pNoMod = await openMockedPage(browser, stNoMod);
    await navTo(pNoMod, 'directory');
    await pNoMod.waitForFunction(() => document.body.innerText.includes('TESTE DEV Aluno Cancelamento'));
    await pNoMod.evaluate((sid) => {
      document.querySelector(`[data-action="studentDetail"][data-id="${sid}"]`)?.click();
    }, S1);
    await pNoMod.waitForSelector('[data-action="calProfileMainTab"][data-tab="contratos"]');
    await pNoMod.click('[data-action="calProfileMainTab"][data-tab="contratos"]');
    await pNoMod.waitForSelector('[data-action="manualEnrollment"]');
    await pNoMod.click('[data-action="manualEnrollment"]');
    await pNoMod.waitForSelector('#manualEnrollmentForm');
    const extraTxt = await pNoMod.$eval('#contractExtraFields', el => el.innerText);
    assert.ok(extraTxt.includes('Cadastre um modelo de contrato em Serviços e contratos > Modelos de contratos'), `Aviso sem modelo esperado, obtido: ${extraTxt}`);
    // Selecionar Contrato preexistente limpa aviso de falta de modelo e funciona!
    await pNoMod.select('#manualContractType', 'preexisting');
    const extraPre = await pNoMod.$eval('#contractExtraFields', el => el.innerText);
    assert.ok(extraPre.includes('Contrato preexistente'), 'Contrato preexistente continua funcionando sem modelo');
    await pNoMod.close();
    console.log('   OK: MOD UI (aviso sem modelo + Contrato preexistente liberado) PASSOU!');

    console.log('\n=== TODOS OS TESTES E2E v8.11.0 PASSARAM COM 100% DE SUCESSO ===');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
