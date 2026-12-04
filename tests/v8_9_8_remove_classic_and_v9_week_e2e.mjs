// Testes E2E isolados da Fase 7 (v8.9.8):
// - Remoção completa do calendário clássico: navegador com localStorage['campanella:cal:v9'] = 'false'
//   abre o calendário novo (Admin e Professor), limpa a chave antiga sem afetar outras chaves,
//   e não exibe "clássico"/"Voltar ao calendário clássico"/"Usar o calendário novo"/"Visualização do Calendário".
// - Telas preservadas: Admin (Dia/Semana/Mês/Ano, Horários, Bloqueios + "Ver no calendário" com destaque,
//   Alunos + "Ver calendário", Reagendamentos, menu do dia, modal da aula) e Professor (Minha agenda,
//   Configurações sem switcher, Bloqueios).
// - Correção da Semana do V9 (D83): máx. 2 cartões lado a lado + cartão "+N" disjunto que abre o Dia,
//   3 aulas consecutivas (09/10/11h), 2 simultâneas, 3 simultâneas (2 + "+1"), 4 simultâneas (2 + "+2"),
//   nomes longos ("Ana Carolina Cardoso de Albuquerque", "Arley Matheus Salazar dos Santos") e dupla
//   ("Felipe Souza & Anna Clara Lima" -> "Felipe & Anna"), horário "19:00" nunca cortado,
//   0 interseções entre pares de cartões (getBoundingClientRect), title e aria-label completos.
// - Prints em 1366x768 e 1280x800 (claro e escuro) + mobile 390x844.
// ZERO chamadas ao banco de produção. Dados 100% sintéticos "TESTE DEV".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';
const PORT = Number(process.env.TEST_PORT || 8098);

const SCHOOL_ID = '11111111-1111-4111-8111-111111111198';
const ADMIN_USER_ID = '22222222-2222-4222-8222-222222222298';
const TEACHER_USER_ID = '33333333-3333-4333-8333-333333333398';
const T1 = '44444444-4444-4444-8444-444444444481';
const T2 = '44444444-4444-4444-8444-444444444482';
const T3 = '44444444-4444-4444-8444-444444444483';
const T4 = '44444444-4444-4444-8444-444444444484';
const S1 = '55555555-5555-4555-8555-555555555581';
const S2 = '55555555-5555-4555-8555-555555555582';
const S3 = '55555555-5555-4555-8555-555555555583';
const S4 = '55555555-5555-4555-8555-555555555584';
const C1 = '66666666-6666-4666-8666-666666666681';
const C2 = '66666666-6666-4666-8666-666666666682';
const C3 = '66666666-6666-4666-8666-666666666683';
const C4 = '66666666-6666-4666-8666-666666666684';
const SLOT1 = '77777777-7777-4777-8777-777777777781';
const BLOCK1 = '99999999-9999-4999-8999-999999999981';

// Semana fixa: Dom 2026-12-06 .. Sáb 2026-12-12
const MON = '2026-12-07';
const TUE = '2026-12-08';
const WED = '2026-12-09';
const THU = '2026-12-10';
const FRI = '2026-12-11';
const BLOCK_DATE = '2026-12-18';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

let activeRoleMode = 'admin';

function buildMockShim(roleMode = 'admin') {
  const user = roleMode === 'teacher'
    ? { id: TEACHER_USER_ID, email: 'prof-v898@example.invalid', user_metadata: { full_name: 'TESTE DEV Prof Ana' } }
    : { id: ADMIN_USER_ID, email: 'admin-v898@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } };

  const lessons = [
    // SEGUNDA: 3 aulas de 50 min consecutivas (09:00, 10:00, 11:00) com nomes longos + nome curto
    { id: 'l-mon-0900', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: MON, original_date: MON, time: '09:00', original_time: '09:00', duration: 50, lesson_number: 1, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-mon-1000', contract_id: C2, student_id: S2, student_name: 'Arley Matheus Salazar dos Santos', teacher_id: T1, date: MON, original_date: MON, time: '10:00', original_time: '10:00', duration: 50, lesson_number: 2, total: 12, status: 'completed', origin: 'regular', has_report: true },
    { id: 'l-mon-1100', contract_id: C3, student_id: S3, student_name: 'Guilherme Oliveira', teacher_id: T1, date: MON, original_date: MON, time: '11:00', original_time: '11:00', duration: 50, lesson_number: 3, total: 12, status: 'scheduled', origin: 'regular', has_report: false },

    // TERÇA: dupla solo às 14:00 + 2 simultâneas às 19:00
    { id: 'l-tue-1400', contract_id: C4, student_id: S4, student_name: 'Felipe Souza & Anna Clara Lima', teacher_id: T1, date: TUE, original_date: TUE, time: '14:00', original_time: '14:00', duration: 60, lesson_number: 1, total: 10, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-tue-1900-a', contract_id: C3, student_id: S3, student_name: 'Guilherme Oliveira', teacher_id: T1, date: TUE, original_date: TUE, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 4, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-tue-1900-b', contract_id: C4, student_id: S4, student_name: 'Felipe Souza & Anna Clara Lima', teacher_id: T2, date: TUE, original_date: TUE, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 2, total: 10, status: 'completed', origin: 'regular', has_report: false },

    // QUARTA: 3 simultâneas às 19:00 -> 2 cartões + "+1"
    { id: 'l-wed-1900-a', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: WED, original_date: WED, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 5, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-wed-1900-b', contract_id: C2, student_id: S2, student_name: 'Arley Matheus Salazar dos Santos', teacher_id: T2, date: WED, original_date: WED, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 6, total: 12, status: 'completed', origin: 'regular', has_report: false },
    { id: 'l-wed-1900-c', contract_id: C3, student_id: S3, student_name: 'Guilherme Oliveira', teacher_id: T3, date: WED, original_date: WED, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 7, total: 12, status: 'scheduled', origin: 'regular', has_report: false },

    // QUINTA: 4 simultâneas às 19:00 -> 2 cartões + "+2"
    { id: 'l-thu-1900-a', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: THU, original_date: THU, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 8, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-thu-1900-b', contract_id: C2, student_id: S2, student_name: 'Arley Matheus Salazar dos Santos', teacher_id: T2, date: THU, original_date: THU, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 9, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-thu-1900-c', contract_id: C3, student_id: S3, student_name: 'Guilherme Oliveira', teacher_id: T3, date: THU, original_date: THU, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 10, total: 12, status: 'completed', origin: 'regular', has_report: false },
    { id: 'l-thu-1900-d', contract_id: C4, student_id: S4, student_name: 'Felipe Souza & Anna Clara Lima', teacher_id: T4, date: THU, original_date: THU, time: '19:00', original_time: '19:00', duration: 50, lesson_number: 3, total: 10, status: 'scheduled', origin: 'regular', has_report: false },

    // SEXTA: sobreposição parcial (15:00 e 15:30) + 1 aula pendente de reagendamento
    { id: 'l-fri-1500', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: FRI, original_date: FRI, time: '15:00', original_time: '15:00', duration: 50, lesson_number: 11, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-fri-1530', contract_id: C2, student_id: S2, student_name: 'Arley Matheus Salazar dos Santos', teacher_id: T2, date: FRI, original_date: FRI, time: '15:30', original_time: '15:30', duration: 50, lesson_number: 12, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-pending-1', contract_id: C3, student_id: S3, student_name: 'Guilherme Oliveira', teacher_id: T1, date: null, original_date: MON, time: null, original_time: '14:00', duration: 50, lesson_number: 5, total: 12, status: 'needs_reschedule', origin: 'regular', has_report: false }
  ];

  const blocks = [
    {
      id: BLOCK1,
      from: BLOCK_DATE,
      to: BLOCK_DATE,
      start_date: BLOCK_DATE,
      end_date: BLOCK_DATE,
      teacher_id: null,
      reason: 'TESTE DEV Recesso Escolar',
      start_time: null,
      end_time: null,
      affected_count: 0,
      affected_lessons: [],
      is_historical: false
    }
  ];

  const fx = {
    roleMode,
    schoolId: SCHOOL_ID,
    user,
    teacherUserId: TEACHER_USER_ID,
    teachers: [
      { id: T1, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Ana', email: 'prof-v898@example.invalid', active: true },
      { id: T2, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Bruno', email: 't2@example.invalid', active: true },
      { id: T3, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Clara', email: 't3@example.invalid', active: true },
      { id: T4, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Diego', email: 't4@example.invalid', active: true }
    ],
    slots: [
      { id: SLOT1, teacher_id: T1, weekday: 1, slot_date: null, time: '09:00', duration: 50, active: true }
    ],
    students: [
      { id: S1, school_id: SCHOOL_ID, full_name: 'Ana Carolina Cardoso de Albuquerque', status: 'active' },
      { id: S2, school_id: SCHOOL_ID, full_name: 'Arley Matheus Salazar dos Santos', status: 'active' },
      { id: S3, school_id: SCHOOL_ID, full_name: 'Guilherme Oliveira', status: 'active' },
      { id: S4, school_id: SCHOOL_ID, full_name: 'Felipe Souza & Anna Clara Lima', status: 'active' }
    ],
    lessons,
    interviews: [
      { id: 'iv-fri-1000', teacher_id: T2, student_name: 'TESTE DEV Lead Entrevista', service: 'Nivelamento', date: FRI, time: '10:00', duration: 30, state: 'scheduled' }
    ],
    blocks
  };

  return `
const FX = ${JSON.stringify(fx)};
function makeQuery(table) {
  let single = false;
  const resolveData = () => {
    if (table === 'platform_admins') return { data: single ? null : [], error: null };
    if (table === 'school_members') {
      const rows = FX.roleMode === 'teacher' ? [] : [{ school_id: FX.schoolId, user_id: FX.user.id, role: 'admin', schools: { id: FX.schoolId, name: 'TESTE DEV Escola v898' } }];
      return { data: single ? (rows[0] || null) : rows, error: null };
    }
    if (table === 'schools') {
      const rows = FX.roleMode === 'teacher' ? [] : [{ id: FX.schoolId, name: 'TESTE DEV Escola v898', slug: 'teste-dev-v898', owner_name: 'Admin', admin_user_id: FX.user.id, deletion_requested_at: null, settings: {} }];
      return { data: single ? (rows[0] || null) : rows, error: null };
    }
    if (table === 'school_licenses') {
      const rows = [{ id: 'lic-1', school_id: FX.schoolId, suspended_at: null, plan: 'pro', active: true, expires_on: '2099-12-31' }];
      return { data: single ? rows[0] : rows, error: null };
    }
    if (table === 'teachers') return { data: single ? FX.teachers[0] : FX.teachers, error: null };
    if (table === 'students') return { data: single ? FX.students[0] : FX.students, error: null };
    return { data: single ? null : [], error: null };
  };
  const proxy = new Proxy({}, {
    get(_, prop) {
      if (prop === 'then') return (res) => res(resolveData());
      if (prop === 'catch' || prop === 'finally') return undefined;
      if (prop === 'single' || prop === 'maybeSingle') return () => { single = true; return proxy; };
      return () => proxy;
    }
  });
  return proxy;
}

export function createClient() {
  return {
    auth: {
      async getSession() { return { data: { session: { user: FX.user, access_token: 'mock' } }, error: null }; },
      async getUser() { return { data: { user: FX.user }, error: null }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
      async signOut() { return { error: null }; }
    },
    storage: { from: () => ({ upload: async () => ({ data: {}, error: null }), createSignedUrl: async () => ({ data: { signedUrl: '' }, error: null }) }) },
    functions: { invoke: async () => ({ data: {}, error: null }) },
    from: (t) => makeQuery(t),
    async rpc(fn) {
      if (fn === 'is_platform_admin') return { data: false, error: null };
      if (fn === 'has_active_school_license') return { data: true, error: null };
      if (fn === 'school_admin_list') return { data: [{ user_id: FX.user.id, email: FX.user.email, role: 'admin', is_super: true }], error: null };
      if (fn === 'get_my_admin_schools' || fn === 'my_schools') {
        if (FX.roleMode === 'teacher') return { data: [], error: null };
        return { data: [{ id: FX.schoolId, school_id: FX.schoolId, name: 'TESTE DEV Escola v898', role: 'admin', is_super: true }], error: null };
      }
      if (fn === 'calendar_my_access') {
        if (FX.roleMode === 'teacher') {
          return { data: [{ school_id: FX.schoolId, school_name: 'TESTE DEV Escola v898', teacher_id: FX.teachers[0].id, teacher_name: FX.teachers[0].name, is_admin: false }], error: null };
        }
        return { data: [], error: null };
      }
      if (fn === 'accept_my_pending_invites') return { data: { teacher_accepted: 0 }, error: null };
      if (fn === 'calendar_overview') {
        return {
          data: {
            teachers: FX.teachers,
            slots: FX.slots,
            blocks: FX.blocks,
            lessons: FX.lessons,
            interviews: FX.interviews,
            students: [
              { student_id: FX.students[0].id, contract_id: '${C1}', name: FX.students[0].full_name, course: 'Inglês', teacher_id: FX.teachers[0].id, done: 1, completed: 1, total: 12, pending: 0 },
              { student_id: FX.students[1].id, contract_id: '${C2}', name: FX.students[1].full_name, course: 'Inglês', teacher_id: FX.teachers[1].id, done: 2, completed: 2, total: 12, pending: 0 },
              { student_id: FX.students[2].id, contract_id: '${C3}', name: FX.students[2].full_name, course: 'Espanhol', teacher_id: FX.teachers[0].id, done: 0, completed: 0, total: 12, pending: 1 },
              { student_id: FX.students[3].id, contract_id: '${C4}', name: FX.students[3].full_name, course: 'Inglês Dupla', teacher_id: FX.teachers[0].id, done: 1, completed: 1, total: 10, pending: 0 }
            ],
            teacher_access: [{ teacher_id: FX.teachers[0].id, user_id: FX.teacherUserId }],
            adopted_ids: []
          },
          error: null
        };
      }
      if (fn === 'calendar_weekly_roster') return { data: [{ slot_id: '${SLOT1}', teacher_id: FX.teachers[0].id, student_id: FX.students[0].id, contract_id: '${C1}', student_name: FX.students[0].full_name }], error: null };
      if (fn === 'calendar_list_student_pauses') return { data: [], error: null };
      if (fn === 'calendar_list_blocks') return { data: FX.blocks, error: null };
      if (fn === 'calendar_unrecorded_lessons') return { data: { total: 0, items: [] }, error: null };
      if (fn === 'calendar_year_summary') {
        return {
          data: [
            { date: '${MON}', lessons: 3, completed: 1, absent: 0, pending: 0, blocked_full: false },
            { date: '${WED}', lessons: 3, completed: 1, absent: 0, pending: 0, blocked_full: false },
            { date: '${BLOCK_DATE}', lessons: 0, completed: 0, absent: 0, pending: 0, blocked_full: true, block_reason: 'TESTE DEV Recesso Escolar' }
          ],
          error: null
        };
      }
      if (fn === 'calendar_student_profile') {
        return {
          data: {
            id: FX.students[0].id,
            name: FX.students[0].full_name,
            phone: '11999990000',
            teacher_id: FX.teachers[0].id,
            slot_ids: ['${SLOT1}'],
            contracts: [
              {
                id: '${C1}',
                status: 'signed',
                course: 'Inglês',
                teacher_id: FX.teachers[0].id,
                start_date: '${MON}',
                end_date: '2027-06-30',
                total: 12,
                done: 1,
                completed: 1,
                lessons: FX.lessons.filter((l) => l.contract_id === '${C1}').map((l) => ({ ...l, number: l.lesson_number }))
              }
            ]
          },
          error: null
        };
      }
      if (fn === 'student_reports_list') return { data: [], error: null };
      return { data: [], error: null };
    }
  };
}
`;
}

function startServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/__mock_supabase.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end(buildMockShim(activeRoleMode));
      return;
    }
    const filePath = path.join(ROOT_DIR, urlPath === '/' ? 'index.html' : urlPath);
    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Connection': 'close' });
        res.end('Not found');
        return;
      }
      if (urlPath === '/js/app.js') {
        const patched = content.toString('utf8').replace(
          /from\s+['"]https:\/\/esm\.sh\/@supabase\/supabase-js@[^'"]+['"]/,
          `from '/__mock_supabase.js?role=${activeRoleMode}&t=${Date.now()}'`
        );
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close' });
        res.end(patched);
        return;
      }
      if (urlPath === '/' || urlPath === '/index.html') {
        const patchedHtml = content.toString('utf8')
          .replace(/<link[^>]+fonts\.googleapis\.com[^>]*>/g, '')
          .replace(/<script[^>]+(unpkg\.com|cdnjs\.cloudflare\.com)[^>]*><\/script>/g, '');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close' });
        res.end(patchedHtml);
        return;
      }
      res.writeHead(200, { 'Content-Type': mimeTypes[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end(content);
    });
  });
  server.keepAliveTimeout = 0;
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openPage(browser, { roleMode = 'admin', width = 1366, height = 768, initStorage = {} } = {}) {
  activeRoleMode = roleMode;
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(e.message));
  await page.setViewport({ width, height });
  await page.evaluateOnNewDocument((st) => {
    try {
      localStorage.clear();
      for (const [k, v] of Object.entries(st)) {
        if (v !== null && v !== undefined) localStorage.setItem(k, String(v));
      }
    } catch (_) {}
  }, initStorage);
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load', timeout: 30000 });
  if (roleMode === 'admin') {
    await page.waitForSelector('button[data-action="navigate"][data-page="calendar"]', { timeout: 15000 });
    await page.evaluate(() => {
      document.querySelector('button[data-action="navigate"][data-page="calendar"]').click();
    });
  }
  await page.waitForSelector('.cc-container', { timeout: 15000 });
  await sleep(300);
  return { page, consoleErrors };
}

async function assertNoClassicText(page, label) {
  const res = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    const badText = bodyText.match(/clássic[oa]|voltar ao calendário clássico|usar o calendário novo|visualização do calendário/ig) || [];
    const badBtns = document.querySelectorAll('[data-action="calSwitchToClassic"], [data-action="calSwitchToV9"], .cc-flag-bar, .cal-week-grid, .cal-switcher').length;
    return { badText, badBtns };
  });
  assert.equal(res.badText.length, 0, `${label}: texto do clássico encontrado: ${JSON.stringify(res.badText)}`);
  assert.equal(res.badBtns, 0, `${label}: elemento do clássico encontrado (${res.badBtns})`);
}

async function auditV9WeekGeometry(page, label) {
  return page.evaluate((lbl) => {
    const cols = [...document.querySelectorAll('.cc-week-col')];
    const report = {
      label: lbl,
      colCount: cols.length,
      totalCards: 0,
      totalOverflows: 0,
      overlaps: [],
      consecutiveViolations: [],
      cutTimes: [],
      missingTooltips: [],
      cardsByDate: {}
    };

    for (const col of cols) {
      const date = col.dataset.date;
      const items = [...col.querySelectorAll('.cc-card, .cc-overflow-card')];
      const rects = items.map((el) => {
        const r = el.getBoundingClientRect();
        const isOverflow = el.classList.contains('cc-overflow-card');
        if (isOverflow) report.totalOverflows++;
        else report.totalCards++;
        const title = el.getAttribute('title') || '';
        const aria = el.getAttribute('aria-label') || '';
        if (!title || !aria) {
          report.missingTooltips.push({ date, text: el.textContent.trim(), title, aria });
        }
        const strong = el.querySelector('strong');
        const span = el.querySelector('span');
        if (!isOverflow && span) {
          const timeText = span.textContent.trim();
          const sw = span.scrollWidth;
          const cw = span.clientWidth;
          if (sw > cw + 1.5) {
            report.cutTimes.push({ date, timeText, sw, cw, cardWidth: r.width });
          }
        }
        return {
          date,
          isOverflow,
          id: el.dataset.id || null,
          startMin: Number(el.dataset.startMin),
          endMin: Number(el.dataset.endMin),
          nameText: strong ? strong.textContent.trim() : '',
          timeText: span ? span.textContent.trim() : '',
          title,
          aria,
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          width: r.width,
          height: r.height
        };
      });

      report.cardsByDate[date] = rects;

      // Pairwise intersection check across ALL cards + overflow cards in the same column
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          const xOverlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const yOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (xOverlap > 0.5 && yOverlap > 0.5) {
            report.overlaps.push({
              date,
              a: `${a.nameText} (${a.timeText})`,
              b: `${b.nameText} (${b.timeText})`,
              xOverlap: Number(xOverlap.toFixed(2)),
              yOverlap: Number(yOverlap.toFixed(2))
            });
          }
        }
      }

      // Consecutive non-overlapping events in same horizontal track: bottom_i <= top_j
      const lessonsOnly = rects.filter((x) => !x.isOverflow).sort((a, b) => a.startMin - b.startMin);
      for (let i = 0; i < lessonsOnly.length; i++) {
        for (let j = i + 1; j < lessonsOnly.length; j++) {
          const a = lessonsOnly[i];
          const b = lessonsOnly[j];
          if (a.endMin <= b.startMin && a.bottom > b.top + 0.5) {
            report.consecutiveViolations.push({
              date,
              a: `${a.nameText} (${a.timeText}) bottom=${a.bottom.toFixed(1)}`,
              b: `${b.nameText} (${b.timeText}) top=${b.top.toFixed(1)}`
            });
          }
        }
      }
    }
    return report;
  }, label);
}

async function run() {
  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const allErrors = [];
  const summary = {};

  try {
    // =========================================================================
    // TESTE 1: Navegador com localStorage['campanella:cal:v9'] = 'false' (Admin)
    // =========================================================================
    {
      const { page, consoleErrors } = await openPage(browser, {
        roleMode: 'admin',
        width: 1366,
        height: 768,
        initStorage: {
          'campanella:cal:v9': 'false',
          'campanella:cal:mode': 'week',
          'campanella:keep_me': 'preserved-ok'
        }
      });

      // Chave antiga limpa, demais preservadas
      const storageState = await page.evaluate(() => ({
        v9Key: localStorage.getItem('campanella:cal:v9'),
        keepMe: localStorage.getItem('campanella:keep_me')
      }));
      assert.equal(storageState.v9Key, null, 'localStorage campanella:cal:v9 deve ser removida');
      assert.equal(storageState.keepMe, 'preserved-ok', 'Outras chaves do localStorage devem ser preservadas');

      // Navega para a semana fixa de testes e verifica zero clássico
      await page.evaluate(async (d) => {
        await window.calendarV9.setDate(d);
        await window.calendarV9.setMode('week');
      }, MON);
      await sleep(300);

      await assertNoClassicText(page, 'Admin Agenda (com localStorage=false prévio)');
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v898_admin_false_opens_v9.png'), fullPage: false });

      // =======================================================================
      // TESTE 3: Semana do V9 (D83) — 1366x768 Claro
      // =======================================================================
      const geom1366 = await auditV9WeekGeometry(page, '1366x768-light');
      assert.equal(geom1366.overlaps.length, 0, `Sobreposições em 1366: ${JSON.stringify(geom1366.overlaps)}`);
      assert.equal(geom1366.consecutiveViolations.length, 0, `Consecutivas sobrepostas em 1366: ${JSON.stringify(geom1366.consecutiveViolations)}`);
      assert.equal(geom1366.cutTimes.length, 0, `Horários cortados em 1366: ${JSON.stringify(geom1366.cutTimes)}`);
      assert.equal(geom1366.missingTooltips.length, 0, `Cards sem title/aria-label: ${JSON.stringify(geom1366.missingTooltips)}`);

      // Verifica formatação inteligente dos nomes e limites (+1 na quarta, +2 na quinta)
      const monCards = geom1366.cardsByDate[MON];
      assert.equal(monCards.length, 3, 'Segunda deve ter 3 aulas consecutivas');
      assert.equal(monCards[0].nameText, 'Ana A.', 'Nome longo (35 chars) em cartão largo deve abreviar sem cortar palavra');
      assert.equal(monCards[1].nameText.replace(' 📖', ''), 'Arley S.', 'Nome longo (32 chars) deve virar Arley S.');
      assert.equal(monCards[2].nameText, 'Guilherme Oliveira', 'Nome curto (18 chars) em 1 coluna cabe completo');
      assert.ok(monCards[0].title.includes('Ana Carolina Cardoso de Albuquerque'), 'Title completo preservado');

      const tueCards = geom1366.cardsByDate[TUE];
      const tueDuoSolo = tueCards.find((c) => c.id === 'l-tue-1400');
      const tue19A = tueCards.find((c) => c.id === 'l-tue-1900-a');
      const tue19B = tueCards.find((c) => c.id === 'l-tue-1900-b');
      assert.equal(tueDuoSolo.nameText, 'Felipe & Anna', 'Dupla deve exibir primeiro nome de cada');
      assert.equal(tue19A.nameText, 'Guilherme O.', '2 simultâneas devem abreviar para Primeiro + Inicial');
      assert.equal(tue19B.nameText, 'Felipe & Anna', 'Dupla em 2 simultâneas mantém Felipe & Anna');
      assert.equal(tue19A.timeText, '19:00', 'Cartão estreito exibe somente horário limpo (19:00)');
      assert.equal(tue19B.timeText, '19:00', 'Cartão estreito exibe somente horário limpo (19:00)');

      const wedCards = geom1366.cardsByDate[WED];
      assert.equal(wedCards.filter((c) => !c.isOverflow).length, 2, 'Quarta (3 simultâneas) deve mostrar máx. 2 cartões');
      const wedOv = wedCards.filter((c) => c.isOverflow);
      assert.equal(wedOv.length, 1, 'Quarta deve mostrar 1 cartão +1');
      assert.equal(wedOv[0].nameText, '+1');
      assert.ok(wedOv[0].title.includes('Guilherme Oliveira'), 'Tooltip do +1 lista aluno oculto');

      const thuCards = geom1366.cardsByDate[THU];
      assert.equal(thuCards.filter((c) => !c.isOverflow).length, 2, 'Quinta (4 simultâneas) deve mostrar máx. 2 cartões');
      const thuOv = thuCards.filter((c) => c.isOverflow);
      assert.equal(thuOv.length, 1, 'Quinta deve mostrar 1 cartão +2');
      assert.equal(thuOv[0].nameText, '+2');
      assert.ok(thuOv[0].title.includes('Guilherme Oliveira') && thuOv[0].title.includes('Felipe Souza & Anna Clara Lima'), 'Tooltip do +2 lista os 2 ocultos');

      // Print 1366 Claro (manhã 09–11h + tarde/noite 19h com 2, 2+1, 2+2)
      await page.evaluate(() => {
        const g = document.querySelector('.cc-week-grid');
        if (g) g.scrollIntoView({ block: 'start' });
      });
      await sleep(150);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v898_v9_week_1366_light.png'), fullPage: false });

      await page.evaluate(() => {
        const c19 = document.querySelector('.cc-card[data-id="l-wed-1900-a"]');
        if (c19) c19.scrollIntoView({ block: 'center', inline: 'center' });
      });
      await sleep(150);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v898_v9_week_1366_19h_light.png'), fullPage: false });

      // 1366 Escuro (19h com 2, 2+1, 2+2)
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'dark');
        document.body.classList.add('theme-dark');
      });
      await sleep(200);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v898_v9_week_1366_dark.png'), fullPage: false });

      // 1280x800 Escuro + Claro + Auditoria Geométrica em 1280px
      await page.setViewport({ width: 1280, height: 800 });
      await page.evaluate(() => {
        const c19 = document.querySelector('.cc-card[data-id="l-wed-1900-a"]');
        if (c19) c19.scrollIntoView({ block: 'center', inline: 'center' });
      });
      await sleep(200);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v898_v9_week_1280_dark.png'), fullPage: false });

      await page.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'light');
        document.body.classList.remove('theme-dark');
      });
      await sleep(200);
      const geom1280 = await auditV9WeekGeometry(page, '1280x800-light');
      assert.equal(geom1280.overlaps.length, 0, `Sobreposições em 1280: ${JSON.stringify(geom1280.overlaps)}`);
      assert.equal(geom1280.consecutiveViolations.length, 0, `Consecutivas em 1280: ${JSON.stringify(geom1280.consecutiveViolations)}`);
      assert.equal(geom1280.cutTimes.length, 0, `Horários cortados em 1280: ${JSON.stringify(geom1280.cutTimes)}`);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v898_v9_week_1280_light.png'), fullPage: false });

      // Modal da aula (clicando em um cartão da Semana)
      await page.setViewport({ width: 1366, height: 768 });
      await sleep(150);
      await page.evaluate(() => {
        const el = document.querySelector('.cc-card[data-action="calLesson"]');
        if (!el) throw new Error('Card da aula na Semana não encontrado');
        el.click();
      });
      await page.waitForSelector('#modal[open]', { timeout: 10000 });
      await page.evaluate(() => {
        const closeBtn = document.querySelector('#modal [data-action="close"]');
        if (closeBtn) closeBtn.click();
      });
      await sleep(150);

      // Clique no "+2" da Quinta abre a visão Dia daquela data mostrando TODAS as 4 aulas
      await page.evaluate((d) => {
        const btn = document.querySelector(`.cc-week-col[data-date="${d}"] .cc-overflow-card`);
        if (!btn) throw new Error('Botão +2 não encontrado');
        btn.click();
      }, THU);
      await page.waitForSelector('.cal-day', { timeout: 10000 });
      await sleep(250);
      const thuDayCount = await page.evaluate(() => document.querySelectorAll('.cal-day .cal-lesson').length);
      assert.equal(thuDayCount, 4, `Dia aberto pelo +2 deve mostrar todas as 4 aulas (encontradas: ${thuDayCount})`);

      // =======================================================================
      // TESTE 2: Demais visões e abas do Admin (Mês, Ano, Menu do dia,
      //          Horários, Bloqueios + "Ver no calendário", Alunos + "Ver calendário", Reagendamentos)
      // =======================================================================

      // Mês + Menu do dia
      await page.evaluate(async () => { await window.calendarV9.setMode('month'); });
      await page.waitForSelector('.cc-month-grid', { timeout: 10000 });
      await assertNoClassicText(page, 'Admin Mês');
      await page.evaluate((d) => {
        const cell = document.querySelector(`.cc-month-cell[data-date="${d}"]`);
        if (cell) cell.click();
      }, MON);
      await page.waitForSelector('#modal[open]', { timeout: 10000 });
      await page.evaluate(() => {
        const closeBtn = document.querySelector('#modal [data-action="close"]');
        if (closeBtn) closeBtn.click();
      });
      await sleep(150);

      // Ano
      await page.evaluate(async () => { await window.calendarV9.setMode('year'); });
      await page.waitForSelector('.cc-year-grid', { timeout: 10000 });
      await assertNoClassicText(page, 'Admin Ano');

      // Aba Horários (abre em 1 professor)
      await page.evaluate(() => {
        document.querySelector('.cal-secondary-sidebar button[data-page="slots"]').click();
      });
      await sleep(300);
      await assertNoClassicText(page, 'Admin Horários');
      const slotsVal = await page.evaluate(() => document.getElementById('calTeacherFilter')?.value || '');
      assert.ok(slotsVal && slotsVal !== 'all', `Horários deve abrir em 1 professor (atual: ${slotsVal})`);

      // Aba Reagendamentos
      await page.evaluate(() => {
        document.querySelector('.cal-secondary-sidebar button[data-page="reschedules"]').click();
      });
      await sleep(250);
      await assertNoClassicText(page, 'Admin Reagendamentos');
      const hasPending = await page.evaluate(() => document.body.innerText.includes('Aulas para reagendar'));
      assert.ok(hasPending, 'Aba Reagendamentos deve renderizar pendências');

      // Aba Alunos + "Ver calendário"
      await page.evaluate(() => {
        document.querySelector('.cal-secondary-sidebar button[data-page="students"]').click();
      });
      await sleep(250);
      await assertNoClassicText(page, 'Admin Alunos');
      await page.evaluate(() => {
        const btn = document.querySelector('[data-action="calV9OpenStudentCalendar"]');
        if (!btn) throw new Error('Botão Ver calendário não encontrado na aba Alunos');
        btn.click();
      });
      await page.waitForSelector('.cc-container', { timeout: 10000 });
      await sleep(300);
      const studentModeActive = await page.evaluate(() => !!window.calendarV9.getState().studentId);
      assert.ok(studentModeActive, 'Ver calendário deve abrir modo aluno no V9');

      // Aba Bloqueios + "Ver no calendário" abre no V9 com destaque
      await page.evaluate(() => {
        document.querySelector('.cal-secondary-sidebar button[data-page="blocks"]').click();
      });
      await sleep(300);
      await assertNoClassicText(page, 'Admin Bloqueios');
      await page.evaluate(() => {
        const btn = document.querySelector('[data-action="calBlockViewInCalendar"]');
        if (!btn) throw new Error('Botão Ver no calendário não encontrado em Bloqueios');
        btn.click();
      });
      await page.waitForSelector('.cc-container', { timeout: 10000 });
      await sleep(350);
      const blockHighlight = await page.evaluate((bid) => {
        const hl = document.querySelector(`.is-highlighted[data-block-id="${bid}"]`);
        return !!hl;
      }, BLOCK1);
      assert.ok(blockHighlight, 'Ver no calendário deve abrir o V9 destacando o bloqueio');

      summary.adminGeom1366 = { totalCards: geom1366.totalCards, totalOverflows: geom1366.totalOverflows, overlaps: 0 };
      summary.adminGeom1280 = { totalCards: geom1280.totalCards, totalOverflows: geom1280.totalOverflows, overlaps: 0 };
      allErrors.push(...consoleErrors.map((e) => `[admin] ${e}`));
      await page.close();
    }

    // =========================================================================
    // TESTE 1b + 2b: Professor com localStorage['campanella:cal:v9'] = 'false'
    // =========================================================================
    {
      const { page, consoleErrors } = await openPage(browser, {
        roleMode: 'teacher',
        width: 1366,
        height: 768,
        initStorage: {
          'campanella:cal:v9': 'false',
          'campanella:cal:mode': 'week'
        }
      });

      const v9KeyAfter = await page.evaluate(() => localStorage.getItem('campanella:cal:v9'));
      assert.equal(v9KeyAfter, null, 'Professor: localStorage campanella:cal:v9 deve ser removida');
      await assertNoClassicText(page, 'Professor Minha agenda (com localStorage=false prévio)');

      // Configurações do professor (Minha conta + Senha) sem v9Switcher
      await page.evaluate(() => {
        document.querySelector('button[data-action="calTeacherPage"][data-page="settings"]').click();
      });
      await sleep(300);
      await assertNoClassicText(page, 'Professor Configurações (Minha conta)');
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v898_teacher_config_no_classic.png'), fullPage: false });

      await page.evaluate(() => {
        const secBtn = document.querySelector('button[data-action="calTeacherSettingsTab"][data-tab="security"]');
        if (secBtn) secBtn.click();
      });
      await sleep(200);
      await assertNoClassicText(page, 'Professor Configurações (Senha)');

      // Bloqueios do professor + "Ver no calendário"
      await page.evaluate(() => {
        document.querySelector('button[data-action="calTeacherPage"][data-page="blocks"]').click();
      });
      await sleep(300);
      await assertNoClassicText(page, 'Professor Bloqueios');
      await page.evaluate(() => {
        const btn = document.querySelector('[data-action="calBlockViewInCalendar"]');
        if (btn) btn.click();
      });
      await page.waitForSelector('.cc-container', { timeout: 10000 });
      await sleep(300);
      await assertNoClassicText(page, 'Professor Agenda após Bloqueios');

      allErrors.push(...consoleErrors.map((e) => `[teacher] ${e}`));
      await page.close();
    }

    // =========================================================================
    // TESTE 3b: Mobile 390x844 (abre no Dia sem clássico)
    // =========================================================================
    {
      const { page, consoleErrors } = await openPage(browser, {
        roleMode: 'admin',
        width: 390,
        height: 844,
        initStorage: { 'campanella:cal:v9': 'false' }
      });
      await page.evaluate(async (d) => {
        await window.calendarV9.setDate(d);
        await window.calendarV9.setMode('day');
      }, THU);
      await page.waitForSelector('.cal-day', { timeout: 10000 });
      await sleep(250);
      await assertNoClassicText(page, 'Mobile 390x844');
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v898_v9_mobile_390.png'), fullPage: false });
      allErrors.push(...consoleErrors.map((e) => `[mobile] ${e}`));
      await page.close();
    }

    assert.equal(allErrors.length, 0, `Erros de console encontrados:\n${allErrors.join('\n')}`);
    console.log('OK v8.9.8 E2E COMPLETO:', JSON.stringify(summary));
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch((err) => {
  console.error('FALHA v8.9.8 E2E:', err);
  process.exit(1);
});
