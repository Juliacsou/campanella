// Campanella v8.10.2 — Testes E2E Chrome Headless (D112 + D113 + D114 + versao)
// ZERO chamadas ao banco de producao. Dados 100% sinteticos "TESTE DEV".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TEST_PORT || 8112);

const SCHOOL_ID = '11111111-1111-4111-8111-111111118102';
const ADMIN_USER_ID = '22222222-2222-4222-8222-222222228102';
const T1 = '44444444-4444-4444-8444-444444448101';
const SLOT_FRI = '77777777-7777-4777-8777-777777778105';
const SLOT_MON = '77777777-7777-4777-8777-777777778101';
const PKG_15 = '88888888-8888-4888-8888-888888888115';

// Alunos sinteticos TESTE DEV cobrindo D112 (cancelado, termino natural, dupla aluno 2), D113 (17 vs 15), D114 (pre-matricula)
const S_CANCEL = '55555555-5555-4555-8555-555555558201';
const S_NAT = '55555555-5555-4555-8555-555555558202';
const S_ADJ = '55555555-5555-4555-8555-555555558203';
const S_DUO1 = '55555555-5555-4555-8555-555555558204';
const S_DUO2 = '55555555-5555-4555-8555-555555558205';
const S_PRE = '55555555-5555-4555-8555-555555558206';

const E_CANCEL = 'e2000001-1111-4111-8111-111111118102';
const C_CANCEL = 'c2000001-1111-4111-8111-111111118102';
const E_NAT = 'e2000002-1111-4111-8111-111111118102';
const C_NAT = 'c2000002-1111-4111-8111-111111118102';
const E_ADJ = 'e2000003-1111-4111-8111-111111118102';
const C_ADJ = 'c2000003-1111-4111-8111-111111118102';
const E_DUO = 'e2000004-1111-4111-8111-111111118102';
const C_DUO = 'c2000004-1111-4111-8111-111111118102';
const E_PRE = 'e2000005-1111-4111-8111-111111118102';
const C_PRE = 'c2000005-1111-4111-8111-111111118102';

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
    user: { id: ADMIN_USER_ID, email: 'admin-v8102@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } },
    slots: [
      { id: SLOT_FRI, teacher_id: T1, weekday: 5, time: '22:00', duration: 60, active: true, slot_date: null },
      { id: SLOT_MON, teacher_id: T1, weekday: 1, time: '10:00', duration: 50, active: true, slot_date: null }
    ],
    lessons: [
      { id: 'l-adj-1', contract_id: C_ADJ, enrollment_id: E_ADJ, student_id: S_ADJ, teacher_id: T1, teacher_name: 'TESTE DEV Prof v8102', number: 1, lesson_number: 1, date: '2027-01-15', time: '22:00', original_date: '2027-01-15', original_time: '22:00', duration: 60, slot_id: SLOT_FRI, origin: 'regular', status: 'scheduled', manual_override: false, history: [] }
    ],
    tables: {
      profiles: [{ id: ADMIN_USER_ID, email: 'admin-v8102@example.invalid', full_name: 'TESTE DEV Admin' }],
      platform_admins: [],
      schools: [{ id: SCHOOL_ID, name: 'TESTE DEV Escola v8102', admin_user_id: ADMIN_USER_ID, deletion_requested_at: null, status: 'active', active: true }],
      school_members: [{ school_id: SCHOOL_ID, user_id: ADMIN_USER_ID, role: 'admin', created_at: '2026-01-01T00:00:00Z' }],
      school_licenses: [{ id: 'lic-1', school_id: SCHOOL_ID, plan: 'profissional', suspended_at: null, expires_on: '2099-12-31' }],
      school_settings: [{ id: 'set-1', school_id: SCHOOL_ID, overflow_policy: 'to_reschedule' }],
      external_signatures: [],
      teachers: [{ id: T1, school_id: SCHOOL_ID, name: 'TESTE DEV Prof v8102', email: 'prof@example.invalid', active: true }],
      packages: [{ id: PKG_15, school_id: SCHOOL_ID, name: 'TESTE DEV Pacote 15', kind: 'individual', duration_type: 'trimestral', duration_months: 3, lessons_count: 15, weekly_frequency: 1, default_total: 1500, active: true, created_at: '2026-01-01T10:00:00Z' }],
      crm_pipeline_columns: [], leads: [], crm_activities: [], crm_followups: [], crm_appointments: [], crm_tags: [], interviews: [], interview_invites: [],
      contract_types: [{ id: 'ct-1', school_id: SCHOOL_ID, name: 'Padrão Individual', kind: 'individual', body_text: 'Contrato {{nome_aluno}}', active: true }],
      students: [
        // Cancelamento imediato: banco limpou calendar_slot_ids = [], mas o contrato antigo ainda tem terms.calendar_v6.slot_ids = [SLOT_FRI]
        { id: S_CANCEL, school_id: SCHOOL_ID, full_name: 'TESTE DEV Cancelado Imediato', email: 'c@example.invalid', phone: '11910000001', calendar_teacher_id: null, calendar_slot_ids: [], current_schedule: null, current_weekly_days: null, current_lesson_time: null, created_at: '2026-12-01T10:00:00Z' },
        // Termino natural: banco MANTEM calendar_slot_ids = [SLOT_FRI]
        { id: S_NAT, school_id: SCHOOL_ID, full_name: 'TESTE DEV Termino Natural', email: 'n@example.invalid', phone: '11910000002', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_FRI], created_at: '2026-12-02T10:00:00Z' },
        // Ajustar saldo D113: enrollment.lessons_count = 17, contract.terms.lessons_count = 15
        { id: S_ADJ, school_id: SCHOOL_ID, full_name: 'TESTE DEV Saldo 17', email: 'a@example.invalid', phone: '11910000003', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_FRI], created_at: '2026-12-03T10:00:00Z' },
        // Dupla: aluno 1 e aluno 2 ambos com SLOT_MON
        { id: S_DUO1, school_id: SCHOOL_ID, full_name: 'TESTE DEV Dupla Um', email: 'd1@example.invalid', phone: '11910000004', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON], created_at: '2026-12-04T10:00:00Z' },
        { id: S_DUO2, school_id: SCHOOL_ID, full_name: 'TESTE DEV Dupla Dois', email: 'd2@example.invalid', phone: '11910000005', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON], created_at: '2026-12-05T10:00:00Z' },
        // Pre-matricula: permanece em "Sem matricula" e com 0 aulas no calendario
        { id: S_PRE, school_id: SCHOOL_ID, full_name: 'TESTE DEV Pre Matricula', email: 'p@example.invalid', phone: '11910000006', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON], created_at: '2026-12-06T10:00:00Z' }
      ],
      enrollments: [
        { id: E_CANCEL, school_id: SCHOOL_ID, student_id: S_CANCEL, teacher_id: T1, course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', kind: 'individual', enrollment_mode: 'package', lessons_count: 15, weekly_frequency: 1, start_date: '2027-01-11', end_date: '2027-03-15', origin: 'ongoing', status: 'cancelled', schedule_data: { calendar_v6: { slot_ids: [SLOT_FRI] } }, created_at: '2026-12-01T10:00:00Z' },
        { id: E_NAT, school_id: SCHOOL_ID, student_id: S_NAT, teacher_id: T1, course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', kind: 'individual', enrollment_mode: 'package', lessons_count: 15, weekly_frequency: 1, start_date: '2026-01-11', end_date: '2026-03-15', origin: 'new', status: 'closed', closure_reason: 'Término natural', schedule_data: { calendar_v6: { slot_ids: [SLOT_FRI] } }, created_at: '2026-12-02T10:00:00Z' },
        { id: E_ADJ, school_id: SCHOOL_ID, student_id: S_ADJ, teacher_id: T1, course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', kind: 'individual', enrollment_mode: 'package', lessons_count: 17, weekly_frequency: 1, start_date: '2027-01-11', end_date: '2027-03-15', origin: 'ongoing', status: 'scheduled', ongoing_data: { remaining_lessons: 17, lessons_done_before: 0, overflow_policy: 'to_reschedule' }, schedule_data: { calendar_v6: { slot_ids: [SLOT_FRI] } }, created_at: '2026-12-03T10:00:00Z' },
        { id: E_DUO, school_id: SCHOOL_ID, student_id: S_DUO1, student2_id: S_DUO2, teacher_id: T1, course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', kind: 'dupla', enrollment_mode: 'package', lessons_count: 15, weekly_frequency: 1, start_date: '2027-02-01', end_date: '2027-06-30', origin: 'new', status: 'scheduled', schedule_data: { calendar_v6: { slot_ids: [SLOT_MON] } }, created_at: '2026-12-04T10:00:00Z' },
        { id: E_PRE, school_id: SCHOOL_ID, student_id: S_PRE, teacher_id: T1, course: 'Inglês', package_id: PKG_15, package_name: 'TESTE DEV Pacote 15', kind: 'individual', enrollment_mode: 'package', lessons_count: 10, weekly_frequency: 1, start_date: '2027-04-05', end_date: '2027-06-07', origin: 'new', status: 'pending', schedule_data: { calendar_v6: { slot_ids: [SLOT_MON] } }, created_at: '2026-12-06T10:00:00Z' }
      ],
      contracts: [
        { id: C_CANCEL, school_id: SCHOOL_ID, enrollment_id: E_CANCEL, student_id: S_CANCEL, kind: 'individual', status: 'closed', closure_reason: 'Cancelamento imediato', enrollment_origin: 'ongoing', created_at: '2026-12-01T10:00:00Z', terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof v8102', course: 'Inglês', package_name: 'TESTE DEV Pacote 15', lessons_count: 15, start_date: '2027-01-11', end_date: '2027-03-15', calendar_v6: { slot_ids: [SLOT_FRI] } } },
        { id: C_NAT, school_id: SCHOOL_ID, enrollment_id: E_NAT, student_id: S_NAT, kind: 'individual', status: 'closed', closure_reason: 'Término natural', enrollment_origin: 'new', created_at: '2026-12-02T10:00:00Z', terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof v8102', course: 'Inglês', package_name: 'TESTE DEV Pacote 15', lessons_count: 15, start_date: '2026-01-11', end_date: '2026-03-15', calendar_v6: { slot_ids: [SLOT_FRI] } } },
        { id: C_ADJ, school_id: SCHOOL_ID, enrollment_id: E_ADJ, student_id: S_ADJ, kind: 'individual', status: 'signed', enrollment_origin: 'ongoing', created_at: '2026-12-03T10:00:00Z', terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof v8102', course: 'Inglês', package_name: 'TESTE DEV Pacote 15', lessons_count: 15, remaining_lessons: 17, start_date: '2027-01-11', end_date: '2027-03-15', calendar_v6: { slot_ids: [SLOT_FRI] } } },
        { id: C_DUO, school_id: SCHOOL_ID, enrollment_id: E_DUO, student_id: S_DUO1, student2_id: S_DUO2, kind: 'dupla', status: 'signed', enrollment_origin: 'new', created_at: '2026-12-04T10:00:00Z', terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof v8102', course: 'Inglês', package_name: 'TESTE DEV Pacote 15', lessons_count: 15, start_date: '2027-02-01', end_date: '2027-06-30', calendar_v6: { slot_ids: [SLOT_MON] } } },
        { id: C_PRE, school_id: SCHOOL_ID, enrollment_id: E_PRE, student_id: S_PRE, kind: 'individual', status: 'pre_enrolled', enrollment_origin: 'new', created_at: '2026-12-06T10:00:00Z', terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof v8102', course: 'Inglês', package_name: 'TESTE DEV Pacote 15', lessons_count: 10, start_date: '2027-04-05', end_date: '2027-06-07', calendar_v6: { slot_ids: [SLOT_MON] } } }
      ]
    }
  };
}

function handleRpc(state, name, body) {
  if (name === 'list_my_schools') return state.tables.schools;
  if (name === 'is_platform_admin') return false;
  if (name === 'ensure_default_crm_columns' || name === 'crm_sync_pipeline') return {};
  if (name === 'accept_my_pending_invites') return 0;
  if (name === 'school_admin_list' || name === 'calendar_my_access' || name === 'calendar_weekly_roster' || name === 'calendar_year_summary' || name === 'calendar_list_student_pauses' || name === 'student_reports_list') return [];
  if (name === 'calendar_unrecorded_lessons') return { total: 0, items: [] };
  if (name === 'get_school_license_status') return { active: true, status: 'active', plan: 'profissional', expires_on: '2099-12-31' };
  if (name === 'calendar_overview') {
    return {
      admin: true, my_teacher_id: null, teachers: state.tables.teachers, teacher_access: [], adopted_ids: [],
      slots: state.slots, blocks: [], interviews: [],
      students: [
        { contract_id: C_CANCEL, student_id: S_CANCEL, teacher_id: T1, name: 'TESTE DEV Cancelado Imediato', kind: 'individual', course: 'Inglês', total: '15', status: 'closed', scheduled: 0, pending: 0, done: 0 },
        { contract_id: C_ADJ, student_id: S_ADJ, teacher_id: T1, name: 'TESTE DEV Saldo 17', kind: 'individual', course: 'Inglês', total: '17', status: 'signed', scheduled: 1, pending: 0, done: 0 }
      ],
      lessons: state.lessons,
      pauses: []
    };
  }
  if (name === 'calendar_student_profile') {
    const st = state.tables.students.find(x => x.id === body.p_student);
    if (!st) return null;
    const contracts = state.tables.contracts.filter(c => c.student_id === st.id || c.student2_id === st.id).map(c => {
      const enr = state.tables.enrollments.find(e => e.id === c.enrollment_id);
      const isUnsigned = ['draft', 'sent', 'pre_enrolled', 'ready_manual'].includes(c.status);
      const ls = isUnsigned ? [] : state.lessons.filter(l => l.contract_id === c.id);
      // Simula exatamente o banco real: contracts[].slots AINDA contem os slots originais do contrato!
      const contractSlotIds = c.terms?.calendar_v6?.slot_ids || [];
      return {
        id: c.id, enrollment_id: c.enrollment_id, enrollment_status: enr?.status || null,
        enrollment_origin: enr?.origin || c.enrollment_origin, status: c.status, kind: c.kind,
        course: c.terms?.course || 'Inglês', package: c.terms?.package_name || 'Pacote',
        teacher_id: c.terms?.teacher_id || T1, teacher_name: 'TESTE DEV Prof v8102',
        start: c.terms?.start_date, contract_end: c.terms?.end_date,
        total: String(enr?.lessons_count ?? c.terms?.lessons_count ?? 0),
        contract_total: String(c.terms?.lessons_count ?? 0),
        lessons_done_before: 0,
        slots: state.slots.filter(sl => contractSlotIds.includes(sl.id)),
        lessons: ls
      };
    });
    return {
      id: st.id, name: st.full_name, phone: st.phone, email: st.email,
      teacher_id: st.calendar_teacher_id, slot_ids: st.calendar_slot_ids || [],
      current_slots: state.slots.filter(sl => (st.calendar_slot_ids || []).includes(sl.id)),
      current_schedule: st.current_schedule || null,
      current_weekly_days: st.current_weekly_days || null,
      current_lesson_time: st.current_lesson_time || null,
      contracts
    };
  }
  return {};
}

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const cleanPath = (req.url || '/').split('?')[0];
      if (cleanPath === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const filePath = path.join(ROOT_DIR, cleanPath === '/' ? 'index.html' : cleanPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(200, { 'Content-Type': mimeTypes[path.extname(filePath)] || 'application/octet-stream' });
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
    let body = {};
    try { if (req.postData()) body = JSON.parse(req.postData()); } catch (_) {}
    const jsonResp = (data, status = 200) => req.respond({
      status, contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      body: JSON.stringify(data)
    });
    if (u.pathname.startsWith('/auth/v1/user')) return jsonResp(state.user);
    if (u.pathname.startsWith('/auth/v1/token')) return jsonResp({ access_token: 'mock-jwt', token_type: 'bearer', expires_in: 3600, refresh_token: 'mock-ref', user: state.user });
    if (u.pathname.startsWith('/rest/v1/rpc/')) return jsonResp(handleRpc(state, u.pathname.replace('/rest/v1/rpc/', ''), body));
    if (u.pathname.startsWith('/rest/v1/')) {
      const table = u.pathname.replace('/rest/v1/', '');
      let out = (state.tables[table] || []).slice();
      for (const [k, v] of u.searchParams.entries()) {
        if (k === 'select' || k === 'order' || k === 'limit') continue;
        if (v.startsWith('eq.')) out = out.filter(r => String(r[k]) === v.slice(3));
      }
      const accept = req.headers()['accept'] || '';
      if (accept.includes('vnd.pgrst.object+json')) return jsonResp(out[0] || null);
      return jsonResp(out);
    }
    req.continue();
  });
}

async function run() {
  console.log('=== Campanella v8.10.2 — Testes E2E (Chrome Headless) ===');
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
    // 1) Tela de login exibe versao atual (v8.10.x / v8.11.x)
    const loginPage = await browser.newPage();
    await setupSupabaseInterceptor(loginPage, state);
    await loginPage.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
    await loginPage.waitForSelector('.login-art-pill', { timeout: 10000 });
    assert.match(await loginPage.$eval('.login-art-pill', el => el.textContent.trim()), /^v8\.(10|11)\.\d+$/, 'Login deve exibir versao atual');
    await loginPage.close();
    console.log('1) OK: Tela de login exibe versao atual!');

    // 2) Sessao autenticada
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 860 });
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', err => pageErrors.push(err.message));
    await setupSupabaseInterceptor(page, state);
    await page.evaluateOnNewDocument((user, schoolId) => {
      if (window.self !== window.top) return;
      localStorage.setItem('sb-tyxmskdgbnrcaacwwkhi-auth-token', JSON.stringify({
        access_token: 'mock-jwt', token_type: 'bearer', expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'mock-ref', user
      }));
      localStorage.setItem('campanella:escola:' + user.id, schoolId);
    }, state.user, SCHOOL_ID);

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.shell', { timeout: 10000 });

    // 2) Lista de Alunos: D112 (cancelado='—', termino natural='Sex · 22:00', dupla 2='Seg · 10:00') + D113 ('17 aulas') + pre-matricula em 'Sem matricula'
    console.log('2) Verificando Lista de Alunos (D112 + D113 + aba Sem matricula)...');
    await page.evaluate(() => { document.querySelector('[data-action="navigate"][data-page="directory"]')?.click(); });
    await page.waitForSelector('table', { timeout: 5000 });
    // Aba Alunos ativos: S_ADJ (17 aulas + Sex 22:00) e S_DUO2 (Seg 10:00)
    const activeRows = await page.$$eval('tbody tr', trs => trs.map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent.replace(/\s+/g, ' ').trim())));
    const rowAdj = activeRows.find(r => r[0].includes('TESTE DEV Saldo 17'));
    const rowDuo2 = activeRows.find(r => r[0].includes('TESTE DEV Dupla Dois'));
    assert.ok(rowAdj && rowAdj[1].includes('17 aulas') && rowAdj[3].includes('22:00'), `D113/D112 lista ativos: esperado 17 aulas e 22:00. Obtido: ${JSON.stringify(rowAdj)}`);
    assert.ok(rowDuo2 && rowDuo2[3].includes('10:00'), `D112 dupla aluno 2: esperado 10:00. Obtido: ${JSON.stringify(rowDuo2)}`);

    // Aba Alunos antigos (closed): S_NAT (termino natural) deve manter '22:00'
    await page.click('[data-action="studentTab"][data-tab="closed"]');
    await page.waitForFunction(() => document.querySelector('#pageContent')?.textContent.includes('TESTE DEV Termino Natural'), { timeout: 5000 });
    const closedRows = await page.$$eval('tbody tr', trs => trs.map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent.replace(/\s+/g, ' ').trim())));
    const rowNat = closedRows.find(r => r[0].includes('TESTE DEV Termino Natural'));
    assert.ok(rowNat && rowNat[3].includes('22:00'), `D112 lista termino natural deve manter 22:00, obtido: ${JSON.stringify(rowNat)}`);

    // Aba Sem matricula (none): S_CANCEL deve mostrar '—' (sem horario do contrato!) e S_PRE continua em Sem matricula
    await page.click('[data-action="studentTab"][data-tab="none"]');
    await page.waitForFunction(() => document.querySelector('#pageContent')?.textContent.includes('TESTE DEV Cancelado Imediato'), { timeout: 5000 });
    const noneRows = await page.$$eval('tbody tr', trs => trs.map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent.replace(/\s+/g, ' ').trim())));
    const rowCancel = noneRows.find(r => r[0].includes('TESTE DEV Cancelado Imediato'));
    const rowPre = noneRows.find(r => r[0].includes('TESTE DEV Pre Matricula'));
    assert.ok(rowCancel && rowCancel[3] === '—', `D112 lista cancelado imediato deve mostrar "—", obtido: ${JSON.stringify(rowCancel)}`);
    assert.ok(rowPre, 'Pre-matricula deve continuar na aba Sem matricula (decisao da dona)');
    console.log('   OK: Lista de Alunos (D112 + D113 + Sem matricula preservada) PASSOU!');

    // 3) Perfil do aluno cancelado (D112): NAO mostra Sex 22:00 mesmo com contracts[0].slots preenchido
    console.log('3) Verificando Perfil do Aluno e Painel Lateral do Calendario (D112)...');
    await page.evaluate(async (sid) => { await window.campanellaTest.studentDetail(sid, { tab: 'sobre' }); }, S_CANCEL);
    await page.waitForSelector('.cal-student-slots', { timeout: 5000 });
    const cancelSlotsText = await page.$eval('.cal-student-slots', el => el.textContent.replace(/\s+/g, ' ').trim());
    assert.ok(!cancelSlotsText.includes('22:00') && cancelSlotsText.includes('Não há horário fixo associado'), `D112 perfil cancelado nao deve mostrar 22:00. Obtido: ${cancelSlotsText}`);

    // Painel lateral do Calendario V9 no modo aluno para S_CANCEL
    await page.evaluate(() => { document.querySelector('[data-action="navigate"][data-page="calendar"]')?.click(); });
    await page.waitForSelector('input[placeholder*="Buscar aluno"]', { timeout: 5000 });
    await page.type('input[placeholder*="Buscar aluno"]', 'Cancelado');
    await page.waitForSelector('[data-action="calV9SelectStudent"]', { timeout: 5000 });
    await page.click('[data-action="calV9SelectStudent"]');
    await page.waitForSelector('.cc-student-drawer .cc-drawer-slots', { timeout: 5000 });
    await page.waitForFunction(() => (document.querySelector('.cc-drawer-slots')?.textContent || '').includes('Sem horário fixo associado'), { timeout: 5000 });
    const drawerSlotsText = await page.$eval('.cc-drawer-slots', el => el.textContent.replace(/\s+/g, ' ').trim());
    assert.ok(!drawerSlotsText.includes('22:00') && drawerSlotsText.includes('Sem horário fixo associado'), `D112 painel lateral nao deve mostrar 22:00. Obtido: ${drawerSlotsText}`);
    console.log('   OK: Perfil e Painel Lateral (D112 sem fallback para contrato) PASSARAM!');

    // 4) Perfil do aluno ajustado (D113): "Aulas contratadas" = 17
    console.log('4) Verificando Perfil do Aluno ajustado (D113 = 17) e pre-matricula (D114 = 0 aulas)...');
    await page.evaluate(async (sid) => { await window.campanellaTest.studentDetail(sid, { tab: 'sobre' }); }, S_ADJ);
    await page.waitForSelector('.cal-profile-metrics', { timeout: 5000 });
    const metricsText = await page.$eval('.cal-profile-metrics', el => el.textContent.replace(/\s+/g, ' ').trim());
    assert.ok(metricsText.includes('17Aulas contratadas') || metricsText.includes('17 Aulas contratadas'), `D113 perfil deve mostrar 17 Aulas contratadas. Obtido: ${metricsText}`);

    // 5) Perfil do aluno em pre-matricula (D114): aba Contratos mostra contrato, aba Calendario tem 0 aulas
    await page.evaluate(async (sid) => { await window.campanellaTest.studentDetail(sid, { tab: 'contratos' }); }, S_PRE);
    await page.waitForFunction(() => (document.querySelector('#pageContent')?.textContent || '').includes('TESTE DEV Pacote 15'), { timeout: 5000 });
    const preCalBadge = await page.$eval('[data-action="calProfileMainTab"][data-tab="calendario"] .cal-tab-badge', el => el.textContent.trim());
    assert.strictEqual(preCalBadge, '0', 'D114: aba Calendario do perfil deve exibir 0 aulas enquanto pre-matricula');
    console.log('   OK: D113 (17 Aulas contratadas) e D114 (pre-matricula com 0 aulas no calendario e contrato visivel) PASSARAM!');

    assert.equal(consoleErrors.length, 0, `0 erros de console esperados; obtidos: ${consoleErrors.join('; ')}`);
    assert.equal(pageErrors.length, 0, `0 pageerrors esperados; obtidos: ${pageErrors.join('; ')}`);
    console.log('\n=== SUCESSO: TODOS OS TESTES E2E v8.10.2 PASSARAM (0 erros de console)! ===');
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch(err => {
  console.error('\nFALHA NOS TESTES E2E v8.10.2:', err);
  process.exit(1);
});
