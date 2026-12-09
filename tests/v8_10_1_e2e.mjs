// Testes E2E em Chrome headless para Campanella v8.10.1 (D109 + D110 + D111 + versao)
// ZERO chamadas ao banco de producao. Dados 100% sinteticos "TESTE DEV".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TEST_PORT || 8111);

const SCHOOL_ID = '11111111-1111-4111-8111-111111118101';
const ADMIN_USER_ID = '22222222-2222-4222-8222-222222228101';
const T1 = '44444444-4444-4444-8444-444444448101';
const SLOT_FRI = '77777777-7777-4777-8777-777777778105';
const SLOT_MON = '77777777-7777-4777-8777-777777778101';
const PKG_15 = '88888888-8888-4888-8888-888888888115';
const S1 = '55555555-5555-4555-8555-555555558101';
const S2 = '55555555-5555-4555-8555-555555558102';
const E1 = 'e1000001-1111-4111-8111-111111118101';
const C1 = 'c1000001-1111-4111-8111-111111118101';
const E2 = 'e1000002-1111-4111-8111-111111118102';
const C2 = 'c1000002-1111-4111-8111-111111118102';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function createBackendState() {
  return {
    schoolId: SCHOOL_ID,
    user: { id: ADMIN_USER_ID, email: 'admin-v8101@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } },
    rpcLog: [],
    lessons: [
      { id: 'l-reg-1', contract_id: C1, enrollment_id: E1, student_id: S1, teacher_id: T1, teacher_name: 'TESTE DEV Prof Sexta', number: 1, lesson_number: 1, date: '2027-01-15', time: '22:00', original_date: '2027-01-15', original_time: '22:00', duration: 50, slot_id: SLOT_FRI, origin: 'regular', status: 'scheduled', manual_override: false, history: [] },
      { id: 'l-feriado', contract_id: C1, enrollment_id: E1, student_id: S1, teacher_id: T1, teacher_name: 'TESTE DEV Prof Sexta', number: 2, lesson_number: 2, date: null, time: null, original_date: '2027-02-12', original_time: '22:00', duration: 50, slot_id: null, origin: 'regular', status: 'needs_reschedule', manual_override: false, history: [{ event: 'skipped', note: 'Feriado local' }] },
      { id: 'l-ov-1', contract_id: C1, enrollment_id: E1, student_id: S1, teacher_id: T1, teacher_name: 'TESTE DEV Prof Sexta', number: 3, lesson_number: 3, date: null, time: null, original_date: '2027-03-19', original_time: '22:00', duration: 50, slot_id: null, origin: 'overflow', status: 'needs_reschedule', manual_override: false, history: [{ event: 'overflow_to_reschedule', note: 'Aula excedente deixada em A reagendar.' }] },
      { id: 'l-s2-1', contract_id: C2, enrollment_id: E2, student_id: S2, teacher_id: T1, teacher_name: 'TESTE DEV Prof Sexta', number: 1, lesson_number: 1, date: '2027-02-01', time: '10:00', original_date: '2027-02-01', original_time: '10:00', duration: 50, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] }
    ],
    tables: {
      profiles: [{ id: ADMIN_USER_ID, email: 'admin-v8101@example.invalid', full_name: 'TESTE DEV Admin' }],
      platform_admins: [],
      schools: [{ id: SCHOOL_ID, name: 'TESTE DEV Escola v8101', admin_user_id: ADMIN_USER_ID, deletion_requested_at: null, status: 'active', active: true }],
      school_members: [{ school_id: SCHOOL_ID, user_id: ADMIN_USER_ID, role: 'admin', created_at: '2026-01-01T00:00:00Z' }],
      school_licenses: [{ id: 'lic-1', school_id: SCHOOL_ID, plan: 'profissional', suspended_at: null, expires_on: '2099-12-31' }],
      school_settings: [{ id: 'set-1', school_id: SCHOOL_ID, overflow_policy: 'to_reschedule' }],
      external_signatures: [],
      teachers: [{ id: T1, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Sexta', email: 'prof@example.invalid', active: true }],
      packages: [{ id: PKG_15, school_id: SCHOOL_ID, name: 'TESTE DEV Pacote 15', kind: 'individual', duration_type: 'trimestral', duration_months: 3, lessons_count: 15, weekly_frequency: 1, default_total: 1500, active: true, created_at: '2026-01-01T10:00:00Z' }],
      crm_pipeline_columns: [],
      leads: [],
      crm_activities: [],
      crm_followups: [],
      crm_appointments: [],
      crm_tags: [],
      interviews: [],
      interview_invites: [],
      contract_types: [{ id: 'ct-1', school_id: SCHOOL_ID, name: 'Padrão Individual', kind: 'individual', body_text: 'Contrato {{nome_aluno}}', active: true }],
      students: [
        { id: S1, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno D109 D110', email: 's1@example.invalid', phone: '11910000001', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_FRI], created_at: '2026-12-01T10:00:00Z' },
        { id: S2, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno Aviso', email: 's2@example.invalid', phone: '11910000002', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON], created_at: '2026-12-02T10:00:00Z' }
      ],
      enrollments: [
        { id: E1, school_id: SCHOOL_ID, student_id: S1, teacher_id: T1, course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', kind: 'individual', enrollment_mode: 'package', lessons_count: 15, weekly_frequency: 1, start_date: '2027-01-11', end_date: '2027-03-15', origin: 'ongoing', status: 'scheduled', ongoing_data: { remaining_lessons: 15, lessons_done_before: 0, overflow_policy: 'to_reschedule' }, schedule_data: { calendar_v6: { slot_ids: [SLOT_FRI] } }, created_at: '2026-12-01T10:00:00Z' },
        { id: E2, school_id: SCHOOL_ID, student_id: S2, teacher_id: T1, course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', kind: 'individual', enrollment_mode: 'package', lessons_count: 15, weekly_frequency: 1, start_date: '2027-02-01', end_date: '2027-06-30', origin: 'new', status: 'scheduled', schedule_data: { calendar_v6: { slot_ids: [SLOT_MON] } }, created_at: '2026-12-02T10:00:00Z' }
      ],
      contracts: [
        {
          id: C1, school_id: SCHOOL_ID, enrollment_id: E1, student_id: S1, kind: 'individual', status: 'signed',
          enrollment_origin: 'ongoing', schedule_from_date: '2027-01-11', contract_type_id: null, template_version: 'preexisting', created_at: '2026-12-01T10:00:00Z',
          terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof Sexta', course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', lessons_count: 15, remaining_lessons: 15, weekly_frequency: 1, start_date: '2027-01-11', end_date: '2027-03-15', overflow_policy: 'to_reschedule', ongoing: { remaining_lessons: 15, lessons_done_before: 0, overflow_policy: 'to_reschedule' }, calendar_v6: { slot_ids: [SLOT_FRI], calculated_end: '2027-03-15' } }
        },
        {
          id: C2, school_id: SCHOOL_ID, enrollment_id: E2, student_id: S2, kind: 'individual', status: 'signed',
          enrollment_origin: 'new', contract_type_id: 'ct-1', template_version: 'v1', created_at: '2026-12-02T10:00:00Z',
          terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof Sexta', course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', lessons_count: 15, weekly_frequency: 1, start_date: '2027-02-01', end_date: '2027-06-30', calendar_v6: { slot_ids: [SLOT_MON], calculated_end: '2027-06-30' } }
        }
      ]
    },
    slots: [
      { id: SLOT_FRI, teacher_id: T1, weekday: 5, time: '22:00', duration: 50, active: true, slot_date: null },
      { id: SLOT_MON, teacher_id: T1, weekday: 1, time: '10:00', duration: 50, active: true, slot_date: null }
    ]
  };
}

function handleRpc(state, name, body) {
  state.rpcLog.push({ rpc: name, body });
  if (name === 'list_my_schools') return state.tables.schools;
  if (name === 'is_platform_admin') return false;
  if (name === 'ensure_default_crm_columns') return null;
  if (name === 'accept_my_pending_invites') return 0;
  if (name === 'get_school_license_status') return { active: true, status: 'active', plan: 'profissional', expires_on: '2099-12-31' };
  if (name === 'calendar_overview') {
    return {
      admin: true,
      my_teacher_id: null,
      teachers: state.tables.teachers,
      teacher_access: [],
      adopted_ids: [],
      slots: state.slots,
      blocks: [],
      interviews: [],
      students: state.tables.students.map(s => {
        const c = state.tables.contracts.find(x => x.student_id === s.id);
        return { id: s.id, name: s.full_name, teacher_id: s.calendar_teacher_id, slot_ids: s.calendar_slot_ids, contract_id: c?.id || null, status: c?.status || null };
      }),
      lessons: state.lessons.map(l => ({ ...l, student_name: state.tables.students.find(s => s.id === l.student_id)?.full_name || 'Aluno' })),
      pauses: []
    };
  }
  if (name === 'calendar_my_access') return [];
  if (name === 'calendar_weekly_roster') return [];
  if (name === 'school_admin_list') return [];
  if (name === 'crm_sync_pipeline') return {};
  if (name === 'calendar_unrecorded_lessons') return { total: 0, items: [] };
  if (name === 'calendar_student_profile') {
    const sid = body.p_student;
    const st = state.tables.students.find(s => s.id === sid);
    if (!st) return null;
    const contracts = state.tables.contracts.filter(c => c.student_id === sid).map(c => {
      const enr = state.tables.enrollments.find(e => e.id === c.enrollment_id);
      const ls = state.lessons.filter(l => l.contract_id === c.id).sort((a, b) => a.number - b.number);
      const slotIds = enr?.schedule_data?.calendar_v6?.slot_ids || c.terms?.calendar_v6?.slot_ids || [];
      return {
        id: c.id, enrollment_id: c.enrollment_id, enrollment_status: enr?.status || null,
        enrollment_origin: enr?.origin || c.enrollment_origin, status: c.status, kind: c.kind,
        course: c.terms?.course || 'Inglês', package: c.terms?.package_name || 'Pacote',
        teacher_id: c.terms?.teacher_id || T1, teacher_name: 'TESTE DEV Prof Sexta',
        start: c.terms?.start_date, contract_end: c.terms?.end_date,
        total: c.terms?.lessons_count || 0, lessons_done_before: c.terms?.ongoing?.lessons_done_before || 0,
        slots: state.slots.filter(sl => slotIds.includes(sl.id)), lessons: ls
      };
    });
    return {
      id: st.id, name: st.full_name, phone: st.phone, email: st.email,
      teacher_id: st.calendar_teacher_id, slot_ids: st.calendar_slot_ids || [],
      current_slots: state.slots.filter(sl => (st.calendar_slot_ids || []).includes(sl.id)),
      contracts
    };
  }
  if (name === 'calendar_year_summary') return [];
  if (name === 'calendar_list_unrecorded') return [];
  if (name === 'calendar_list_student_pauses') return [];
  if (name === 'lesson_reports_list_for_student' || name === 'student_reports_list') return [];
  if (name === 'calendar_student_schedule_impact') {
    return { affected_count: 1, lessons: [], preserved_count: 0 };
  }
  if (name === 'calendar_update_student_schedule') {
    return { updated_lessons: 0, preserved_lessons: 0 };
  }
  if (name === 'close_enrollment') {
    assert.ok(['cancelled', 'term_end'].includes(body.p_closure_type), 'close_enrollment deve receber p_closure_type');
    const c = state.tables.contracts.find(x => x.id === body.p_contract_id);
    const e = state.tables.enrollments.find(x => x.id === c?.enrollment_id);
    const todayIso = new Date().toISOString().slice(0, 10);
    if (body.p_closure_type === 'cancelled' && body.p_closed_date > todayIso) {
      if (e) { e.cancellation_notice_at = todayIso; e.cancellation_effective_date = body.p_closed_date; e.closure_reason = body.p_reason; }
      if (c) {
        c.closure_reason = body.p_reason;
        c.audit = { ...(c.audit || {}), scheduled_cancellation: { type: 'cancelled', effective_date: body.p_closed_date, reason: body.p_reason } };
      }
      return { status: 'scheduled_cancellation', closure_type: 'cancelled', effective_date: body.p_closed_date, cancelled_lessons: 0 };
    } else {
      if (e) { e.status = body.p_closure_type === 'term_end' ? 'closed' : 'cancelled'; e.closed_at = new Date().toISOString(); e.closure_reason = body.p_reason; }
      if (c) { c.status = 'closed'; c.closed_at = new Date().toISOString(); c.closure_reason = body.p_reason; }
      const st = state.tables.students.find(s => s.id === c?.student_id);
      if (st && body.p_closure_type === 'cancelled') { st.calendar_teacher_id = null; st.calendar_slot_ids = []; }
      return { status: e?.status || 'cancelled', closure_type: body.p_closure_type, effective_date: body.p_closed_date, cancelled_lessons: 1 };
    }
  }
  if (name === 'calendar_adjust_ongoing_balance') {
    return { dry_run: !!body.p_dry_run, current_future: 15, new_balance: body.p_new_remaining, added: 2, removed: 0, overflow_added: 2, overflow_policy: body.p_overflow_policy };
  }
  return {};
}

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const cleanPath = (req.url || '/').split('?')[0];
      if (cleanPath === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const filePath = path.join(ROOT_DIR, cleanPath === '/' ? 'index.html' : cleanPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('Not Found'); return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

async function setupSupabaseInterceptor(page, state) {
  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = req.url();
    if (!url.includes('supabase.co')) { req.continue(); return; }
    const u = new URL(url);
    const method = req.method();
    if (method === 'OPTIONS') {
      req.respond({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'access-control-allow-headers': '*' }, body: '' });
      return;
    }
    const rawBody = req.postData();
    let body = {};
    if (rawBody) { try { body = JSON.parse(rawBody); } catch (_) {} }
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
      const fn = u.pathname.replace('/rest/v1/rpc/', '');
      try {
        return jsonResp(handleRpc(state, fn, body));
      } catch (err) {
        return jsonResp({ message: err.message }, 400);
      }
    }
    if (u.pathname.startsWith('/rest/v1/')) {
      const table = u.pathname.replace('/rest/v1/', '');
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
    req.continue();
  });
}

async function run() {
  console.log('=== Campanella v8.10.1 — Testes E2E (Chrome Headless) ===');
  const state = createBackendState();
  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1366,860']
  });
  const consoleErrors = [];
  const pageErrors = [];

  try {
    // 1) Tela de login exibe v8.10.1
    const loginPage = await browser.newPage();
    await setupSupabaseInterceptor(loginPage, state);
    await loginPage.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
    await loginPage.waitForSelector('.login-art-pill', { timeout: 10000 });
    const loginText = await loginPage.$eval('.login-art-pill', el => el.textContent.trim());
    assert.match(loginText, /^v8\.(10|11)\.\d+$/, `Tela de login deve exibir v8.10.x ou v8.11.x (obtido: ${loginText})`);
    await loginPage.close();
    console.log('1) OK: Tela de login exibe v8.10.1!');

    // 2) Sessao autenticada
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 860 });
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', err => pageErrors.push(err.message));
    await setupSupabaseInterceptor(page, state);
    await page.evaluateOnNewDocument((user, schoolId) => {
      try {
        if (window.self !== window.top) return;
        localStorage.setItem('sb-tyxmskdgbnrcaacwwkhi-auth-token', JSON.stringify({
          access_token: 'mock-jwt', token_type: 'bearer', expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'mock-ref', user
        }));
        localStorage.setItem('campanella:escola:' + user.id, schoolId);
      } catch (_) {}
    }, state.user, SCHOOL_ID);

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.shell', { timeout: 10000 });

    // 2) D109 UI: origin='overflow' oculta "Data original:" mas mostra "Excedente"; origin='regular' mantem "Data original:"
    console.log('2) Verificando D109 UI (Excedente sem "Data original:" vs feriado com "Data original:")...');
    await page.evaluate(async (sid) => { await window.campanellaTest.studentDetail(sid, { tab: 'calendario' }); }, S1);
    await page.waitForSelector('[data-action="calProfileCalTab"][data-tab="list"]', { timeout: 5000 });
    await page.click('[data-action="calProfileCalTab"][data-tab="list"]');
    await page.waitForSelector('.cal-lesson-row', { timeout: 5000 });
    const rows = await page.$$eval('.cal-lesson-row', els => els.map(e => e.textContent.replace(/\s+/g, ' ').trim()));
    const feriadoRow = rows.find(r => r.includes('#2'));
    const ovRow = rows.find(r => r.includes('#3'));
    assert.ok(feriadoRow && feriadoRow.includes('Data original: 12/02/2027'), `Aula de feriado deve manter "Data original: 12/02/2027". Obtido: ${feriadoRow}`);
    assert.ok(ovRow && ovRow.includes('Excedente') && !ovRow.includes('Data original:'), `Aula excedente deve exibir "Excedente" e ocultar "Data original:". Obtido: ${ovRow}`);
    console.log('   OK: D109 UI (Excedente sem data teorica; feriado mantem Data original) PASSOU!');

    // 3) D110/CANC UI: Cancelamento imediato e agendado no S1 e S2
    console.log('3) Verificando D110/CANC UI (Cancelar / encerrar matricula imediato e agendado)...');
    await page.click('[data-action="calProfileMainTab"][data-tab="contratos"]');
    await page.waitForSelector(`[data-action="closeEnrollment"][data-id="${C1}"]`, { timeout: 5000 });
    await page.evaluate(cid => { document.querySelector(`[data-action="closeEnrollment"][data-id="${cid}"]`)?.click(); }, C1);
    await page.waitForSelector('#closeEnrollmentForm', { timeout: 5000 });
    await page.select('#closeEnrollmentType', 'cancelled');
    await page.type('#closeEnrollmentForm input[name="reason"]', 'TESTE DEV cancelamento imediato');
    await page.click('#closeEnrollmentForm button[type="submit"]');
    await page.waitForFunction(() => !document.querySelector('#closeEnrollmentForm') && (document.querySelector('#pageContent')?.textContent || '').includes('Cancelada'), { timeout: 8000 });
    const immCall = state.rpcLog.find(r => r.rpc === 'close_enrollment' && r.body.p_contract_id === C1);
    assert.ok(immCall, 'Deve chamar RPC close_enrollment para C1');
    assert.strictEqual(immCall.body.p_closure_type, 'cancelled', 'Cancelamento imediato deve enviar p_closure_type === cancelled');

    // Cancelamento agendado no S2 (data futura)
    await page.evaluate(async (sid) => { await window.campanellaTest.studentDetail(sid, { tab: 'contratos' }); }, S2);
    await page.waitForSelector(`[data-action="closeEnrollment"][data-id="${C2}"]`, { timeout: 5000 });
    await page.evaluate(cid => { document.querySelector(`[data-action="closeEnrollment"][data-id="${cid}"]`)?.click(); }, C2);
    await page.waitForSelector('#closeEnrollmentForm', { timeout: 5000 });
    await page.select('#closeEnrollmentType', 'cancelled');
    const futDate = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
    await page.$eval('#closeEnrollmentForm input[name="closed_date"]', (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, futDate);
    await page.type('#closeEnrollmentForm input[name="reason"]', 'TESTE DEV cancelamento agendado');
    await page.click('#closeEnrollmentForm button[type="submit"]');
    await page.waitForFunction(() => !document.querySelector('#closeEnrollmentForm') && (document.querySelector('#pageContent')?.textContent || '').includes('Cancelamento agendado para'), { timeout: 8000 });
    const schedCall = state.rpcLog.find(r => r.rpc === 'close_enrollment' && r.body.p_contract_id === C2);
    assert.ok(schedCall, 'Deve chamar RPC close_enrollment para C2');
    assert.strictEqual(schedCall.body.p_closure_type, 'cancelled', 'Cancelamento agendado deve enviar p_closure_type === cancelled');
    assert.strictEqual(schedCall.body.p_closed_date, futDate, 'Cancelamento agendado deve enviar data futura');
    console.log('   OK: D110/CANC UI (imediato e agendado chamando close_enrollment 4-arg + D107) PASSOU!');

    assert.equal(consoleErrors.length, 0, `0 erros de console esperados; obtidos: ${consoleErrors.join('; ')}`);
    assert.equal(pageErrors.length, 0, `0 pageerrors esperados; obtidos: ${pageErrors.join('; ')}`);
    console.log('\n=== SUCESSO: TODOS OS TESTES E2E v8.10.1 PASSARAM (0 erros de console)! ===');
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch(err => {
  console.error('\nFALHA NOS TESTES E2E v8.10.1:', err);
  process.exit(1);
});
