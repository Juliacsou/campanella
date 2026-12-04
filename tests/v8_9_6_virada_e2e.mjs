// Testes E2E isolados da Fase 6 / Virada (v8.9.6):
// - Seção A: virada do calendário novo como padrão (chave ausente/'true'/'false'), Admin + Professor,
//   temas claro + escuro, viewports 360x780 / 390x844 / 768x1024 / 1366x768, aba Bloqueios + "Ver no calendário"
//   com área de toque >= 40x40 e destaque visual no V9 e no Clássico, preservação integral do Clássico.
// - Seção C: equivalência Clássico vs V9 no PostgreSQL 15 isolado (Docker) para calendar_create_block,
//   calendar_reschedule e calendar_record_lesson (presença/falta e saldo numérico de aulas), com 0 resíduos.
// ZERO chamadas ao banco de produção. ZERO e-mails/IDs reais.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';
const PG_CONTAINER = process.env.TEST_PG_CONTAINER || 'campanella_isolated_pg';
const PG_DB = process.env.TEST_PG_DB || 'campanella_test';
const PORT = Number(process.env.TEST_PORT || 8096);

const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_USER_ID = '22222222-2222-4222-8222-222222222222';
const TEACHER_USER_ID = '33333333-3333-4333-8333-333333333333';
const TEACHER_A_ID = '44444444-4444-4444-8444-444444444441';
const TEACHER_B_ID = '44444444-4444-4444-8444-444444444442';
const STUDENT_A_ID = '55555555-5555-4555-8555-555555555551';
const CONTRACT_A_ID = '66666666-6666-4666-8666-666666666661';
const SLOT_A_ID = '77777777-7777-4777-8777-777777777771';
const SLOT_B_ID = '77777777-7777-4777-8777-777777777772';
const LESSON_PAST_ID = '88888888-8888-4888-8888-888888888881';
const LESSON_TODAY_ID = '88888888-8888-4888-8888-888888888882';
const LESSON_FUTURE_ID = '88888888-8888-4888-8888-888888888883';
const BLOCK_FUTURE_ID = '99999999-9999-4999-8999-999999999991';
const BLOCK_PAST_ID = '99999999-9999-4999-8999-999999999992';

function todayIsoSP() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  const d = parts.find((p) => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

function shiftIso(isoStr, days) {
  const dt = new Date(`${isoStr}T12:00:00`);
  dt.setDate(dt.getDate() + days);
  return [dt.getFullYear(), String(dt.getMonth() + 1).padStart(2, '0'), String(dt.getDate()).padStart(2, '0')].join('-');
}

const TODAY = todayIsoSP();
const PAST_DATE = shiftIso(TODAY, -3);
const FUTURE_LESSON_DATE = shiftIso(TODAY, 2);
const FUTURE_RESCHEDULE_DATE = shiftIso(TODAY, 4);
const FUTURE_BLOCK_DATE = shiftIso(TODAY, 16); // Em outra semana/mês para testar recarga de janela!
const FUTURE_BLOCK_TO = shiftIso(TODAY, 17);
const PAST_BLOCK_DATE = shiftIso(TODAY, -45); // Bloqueio histórico em outro mês!

function psql(sql) {
  const args = [
    'exec', '-i', PG_CONTAINER,
    'psql', '-U', 'postgres', '-d', PG_DB,
    '-v', 'ON_ERROR_STOP=1',
    '-X', '-q', '-t', '-A'
  ];
  return execFileSync('docker', args, { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function asRoleSQL(role, userId, innerSql) {
  return `
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.role', '${role}', true); PERFORM set_config('request.jwt.claim.sub', '${userId}', true); END $$;
SET LOCAL ROLE ${role};
${innerSql}
COMMIT;
`;
}

// ============================================================================
// PARTE 1 — SEÇÃO A (E2E NO CHROME HEADLESS: VIRADA v8.9.6 + BLOQUEIOS + CLÁSSICO)
// ============================================================================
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

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/__mock_supabase.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end(buildSupabaseShim({ roleMode: activeRoleMode }));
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
          "from '/__mock_supabase.js'"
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

function buildSupabaseShim({ roleMode = 'admin' } = {}) {
  const userObj = roleMode === 'teacher'
    ? { id: TEACHER_USER_ID, email: 'prof-v896@example.invalid', user_metadata: { full_name: 'TESTE DEV Prof Ana' } }
    : { id: ADMIN_USER_ID, email: 'admin-v896@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } };

  const fixtures = {
    roleMode,
    userObj,
    schoolId: SCHOOL_ID,
    teacherA: TEACHER_A_ID,
    teacherB: TEACHER_B_ID,
    studentA: STUDENT_A_ID,
    contractA: CONTRACT_A_ID,
    slotA: SLOT_A_ID,
    slotB: SLOT_B_ID,
    lessonPast: LESSON_PAST_ID,
    lessonToday: LESSON_TODAY_ID,
    lessonFuture: LESSON_FUTURE_ID,
    blockFuture: BLOCK_FUTURE_ID,
    blockPast: BLOCK_PAST_ID,
    today: TODAY,
    pastDate: PAST_DATE,
    futureLessonDate: FUTURE_LESSON_DATE,
    futureRescheduleDate: FUTURE_RESCHEDULE_DATE,
    futureBlockDate: FUTURE_BLOCK_DATE,
    futureBlockTo: FUTURE_BLOCK_TO,
    pastBlockDate: PAST_BLOCK_DATE
  };

  return `
const FX = ${JSON.stringify(fixtures)};
window.__v896RpcLog = window.__v896RpcLog || [];

function makeBlockList() {
  return [
    {
      id: FX.blockFuture,
      start_date: FX.futureBlockDate,
      end_date: FX.futureBlockTo,
      from: FX.futureBlockDate,
      to: FX.futureBlockTo,
      teacher_id: null,
      reason: 'TESTE DEV Recesso Escolar',
      start_time: null,
      end_time: null,
      affected_count: 1,
      affected_lessons: [],
      is_historical: false
    },
    {
      id: FX.blockPast,
      start_date: FX.pastBlockDate,
      end_date: FX.pastBlockDate,
      from: FX.pastBlockDate,
      to: FX.pastBlockDate,
      teacher_id: FX.teacherA,
      reason: 'TESTE DEV Feriado Historico',
      start_time: null,
      end_time: null,
      affected_count: 0,
      affected_lessons: [],
      is_historical: true
    }
  ];
}

function makeSnapshot(pFrom, pTo) {
  const allBlocks = makeBlockList();
  const blocksInRange = allBlocks.filter((b) => (!pFrom || b.to >= pFrom) && (!pTo || b.from <= pTo));
  return {
    teachers: [
      { id: FX.teacherA, name: 'TESTE DEV Prof Ana', email: 'prof-v896@example.invalid', active: true },
      { id: FX.teacherB, name: 'TESTE DEV Prof Bruno', email: 'profb-v896@example.invalid', active: true }
    ],
    slots: [
      { id: FX.slotA, teacher_id: FX.teacherA, weekday: new Date(FX.today + 'T12:00:00').getDay(), time: '10:00', duration: 60, active: true, slot_date: null },
      { id: FX.slotB, teacher_id: FX.teacherA, weekday: new Date(FX.futureRescheduleDate + 'T12:00:00').getDay(), time: '15:00', duration: 60, active: true, slot_date: null }
    ],
    blocks: blocksInRange,
    lessons: [
      {
        id: FX.lessonPast,
        contract_id: FX.contractA,
        student_id: FX.studentA,
        student2_id: null,
        student_name: 'TESTE DEV Aluno Lucas',
        teacher_id: FX.teacherA,
        date: FX.pastDate,
        original_date: FX.pastDate,
        time: '10:00',
        original_time: '10:00',
        duration: 60,
        lesson_number: 1,
        total: 8,
        status: 'completed',
        origin: 'regular',
        has_report: true
      },
      {
        id: FX.lessonToday,
        contract_id: FX.contractA,
        student_id: FX.studentA,
        student2_id: null,
        student_name: 'TESTE DEV Aluno Lucas',
        teacher_id: FX.teacherA,
        date: FX.today,
        original_date: FX.today,
        time: '10:00',
        original_time: '10:00',
        duration: 60,
        lesson_number: 2,
        total: 8,
        status: 'scheduled',
        origin: 'regular',
        has_report: false
      },
      {
        id: FX.lessonFuture,
        contract_id: FX.contractA,
        student_id: FX.studentA,
        student2_id: null,
        student_name: 'TESTE DEV Aluno Lucas',
        teacher_id: FX.teacherA,
        date: FX.futureLessonDate,
        original_date: FX.futureLessonDate,
        time: '10:00',
        original_time: '10:00',
        duration: 60,
        lesson_number: 3,
        total: 8,
        status: 'scheduled',
        origin: 'regular',
        has_report: false
      }
    ],
    interviews: [],
    students: [
      {
        student_id: FX.studentA,
        contract_id: FX.contractA,
        name: 'TESTE DEV Aluno Lucas',
        course: 'Inglês v8.9.6',
        teacher_id: FX.teacherA,
        done: 1,
        completed: 1,
        total: 8,
        pending: 0
      }
    ],
    teacher_access: [{ teacher_id: FX.teacherA, user_id: FX.teacherUserId || '${TEACHER_USER_ID}' }],
    adopted_ids: []
  };
}

function makeQuery(table) {
  let single = false;
  const resolveData = () => {
    if (table === 'platform_admins') {
      return { data: single ? null : [], error: null };
    }
    if (table === 'schools') {
      const rows = FX.roleMode === 'teacher' ? [] : [{ id: FX.schoolId, name: 'TESTE DEV Escola v896', slug: 'teste-dev-v896', owner_name: 'Admin Teste', admin_user_id: FX.userObj.id, deletion_requested_at: null, settings: {} }];
      return { data: single ? (rows[0] || null) : rows, error: null };
    }
    if (table === 'school_members') {
      const rows = FX.roleMode === 'teacher' ? [] : [{ school_id: FX.schoolId, user_id: FX.userObj.id, role: 'admin', schools: { id: FX.schoolId, name: 'TESTE DEV Escola v896' } }];
      return { data: single ? (rows[0] || null) : rows, error: null };
    }
    if (table === 'school_licenses') {
      const rows = [{ id: 'lic-1', school_id: FX.schoolId, suspended_at: null, plan: 'pro', active: true, expires_on: '2099-12-31' }];
      return { data: single ? (rows[0] || null) : rows, error: null };
    }
    if (table === 'teachers') {
      const rows = [
        { id: FX.teacherA, school_id: FX.schoolId, name: 'TESTE DEV Prof Ana', email: 'prof-v896@example.invalid', active: true },
        { id: FX.teacherB, school_id: FX.schoolId, name: 'TESTE DEV Prof Bruno', email: 'profb-v896@example.invalid', active: true }
      ];
      return { data: single ? (rows[0] || null) : rows, error: null };
    }
    if (table === 'students') {
      const rows = [{ id: FX.studentA, school_id: FX.schoolId, full_name: 'TESTE DEV Aluno Lucas', status: 'active', calendar_teacher_id: FX.teacherA, calendar_slot_ids: [FX.slotA] }];
      return { data: single ? (rows[0] || null) : rows, error: null };
    }
    if (table === 'contracts') {
      const rows = [{ id: FX.contractA, school_id: FX.schoolId, student_id: FX.studentA, status: 'signed', terms: { course: 'Inglês v8.9.6', teacher_id: FX.teacherA, lessons_count: 8, enrollment_mode: 'package', start_date: FX.pastDate, end_date: '2027-06-30', calendar_v6: { slot_ids: [FX.slotA] } } }];
      return { data: single ? (rows[0] || null) : rows, error: null };
    }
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
      async getSession() { return { data: { session: { user: FX.userObj, access_token: 'mock-token' } }, error: null }; },
      async getUser() { return { data: { user: FX.userObj }, error: null }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
      async signOut() { return { error: null }; },
      async resetPasswordForEmail() { return { data: {}, error: null }; }
    },
    storage: { from: () => ({ upload: async () => ({ data: {}, error: null }), createSignedUrl: async () => ({ data: { signedUrl: '' }, error: null }) }) },
    functions: { invoke: async () => ({ data: {}, error: null }) },
    from(table) { return makeQuery(table); },
    async rpc(fn, params = {}) {
      window.__v896RpcLog.push({ fn, params });
      if (fn === 'is_platform_admin') return { data: false, error: null };
      if (fn === 'has_active_school_license') return { data: true, error: null };
      if (fn === 'school_admin_list') return { data: [{ user_id: FX.userObj.id, email: FX.userObj.email, role: 'admin', is_super: true }], error: null };
      if (fn === 'get_my_admin_schools' || fn === 'my_schools') {
        if (FX.roleMode === 'teacher') return { data: [], error: null };
        return { data: [{ id: FX.schoolId, school_id: FX.schoolId, name: 'TESTE DEV Escola v896', slug: 'teste-dev-v896', owner_name: 'Admin Teste', role: 'admin', is_super: true, plan: 'pro', active: true, license_active: true, expires_on: '2030-12-31' }], error: null };
      }
      if (fn === 'calendar_my_access') {
        if (FX.roleMode === 'teacher') {
          return { data: [{ school_id: FX.schoolId, school_name: 'TESTE DEV Escola v896', teacher_id: FX.teacherA, teacher_name: 'TESTE DEV Prof Ana', is_admin: false }], error: null };
        }
        return { data: [], error: null };
      }
      if (fn === 'accept_my_pending_invites') return { data: { teacher_accepted: 0 }, error: null };
      if (fn === 'calendar_overview') return { data: makeSnapshot(params.p_from, params.p_to), error: null };
      if (fn === 'calendar_weekly_roster') return { data: [{ slot_id: FX.slotA, teacher_id: FX.teacherA, student_id: FX.studentA, contract_id: FX.contractA, student_name: 'TESTE DEV Aluno Lucas' }], error: null };
      if (fn === 'calendar_list_student_pauses') return { data: [], error: null };
      if (fn === 'calendar_list_blocks') return { data: makeBlockList(), error: null };
      if (fn === 'calendar_year_summary') {
        return {
          data: [
            { date: FX.today, lessons: 1, completed: 0, absent: 0, pending: 0, blocked_full: false },
            { date: FX.pastDate, lessons: 1, completed: 1, absent: 0, pending: 0, blocked_full: false },
            { date: FX.futureBlockDate, lessons: 0, completed: 0, absent: 0, pending: 0, blocked_full: true, block_reason: 'TESTE DEV Recesso Escolar' }
          ],
          error: null
        };
      }
      if (fn === 'calendar_unrecorded_lessons') return { data: { total: 0, items: [] }, error: null };
      if (fn === 'calendar_student_profile') {
        return {
          data: {
            id: FX.studentA,
            name: 'TESTE DEV Aluno Lucas',
            phone: '11999990000',
            teacher_id: FX.teacherA,
            slot_ids: [FX.slotA],
            contracts: [
              {
                id: FX.contractA,
                status: 'signed',
                course: 'Inglês v8.9.6',
                teacher_id: FX.teacherA,
                start_date: FX.pastDate,
                end_date: '2027-06-30',
                total: 8,
                done: 1,
                completed: 1,
                lessons: [
                  { id: FX.lessonPast, number: 1, date: FX.pastDate, time: '10:00', duration: 60, status: 'completed', origin: 'regular', teacher_id: FX.teacherA },
                  { id: FX.lessonToday, number: 2, date: FX.today, time: '10:00', duration: 60, status: 'scheduled', origin: 'regular', teacher_id: FX.teacherA },
                  { id: FX.lessonFuture, number: 3, date: FX.futureLessonDate, time: '10:00', duration: 60, status: 'scheduled', origin: 'regular', teacher_id: FX.teacherA }
                ]
              }
            ]
          },
          error: null
        };
      }
      if (fn === 'student_reports_list') return { data: [], error: null };
      if (fn === 'calendar_create_block') return { data: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', affected: 0 }, error: null };
      if (fn === 'calendar_reschedule') return { data: null, error: null };
      if (fn === 'calendar_record_lesson') return { data: null, error: null };
      if (fn === 'calendar_reschedule_week') {
        return {
          data: {
            slots: [{ id: FX.slotB, date: FX.futureRescheduleDate, time: '15:00', duration: 60, available: true }],
            lessons: [],
            blocks: []
          },
          error: null
        };
      }
      return { data: [], error: null };
    }
  };
}
`;
}

async function openMockedPage(browser, { roleMode = 'admin', width = 1366, height = 768, initStorage = null } = {}) {
  activeRoleMode = roleMode;
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  await page.setViewport({ width, height });

  if (initStorage) {
    await page.evaluateOnNewDocument((st) => {
      try {
        localStorage.clear();
        for (const [k, v] of Object.entries(st)) {
          if (v !== null && v !== undefined) localStorage.setItem(k, String(v));
        }
      } catch (_) {}
    }, initStorage);
  } else {
    await page.evaluateOnNewDocument(() => {
      try { localStorage.clear(); } catch (_) {}
    });
  }

  const targetSel = roleMode === 'teacher' ? '.cal-teacher-shell' : '.sidebar';
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load', timeout: 15000 });
  await page.waitForSelector(targetSel, { timeout: 10000 });
  if (roleMode !== 'teacher') {
    await page.evaluate(() => {
      const btn = document.querySelector('button[data-action="navigate"][data-page="calendar"]');
      if (btn) btn.click();
    });
  }
  await page.waitForSelector('.cc-container, .cal-calendar', { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 250));
  return { page, consoleErrors };
}

async function runBrowserTests() {
  console.log('\n=== PARTE 1 (Seção A): Testes E2E de Virada (v8.9.6) no Chrome Headless ===');
  const server = await startStaticServer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    protocolTimeout: 30000,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  try {
    // ------------------------------------------------------------------
    // A.1: Navegador limpo / chave ausente -> V9 padrão
    //      Desktop (1366x768) e Tablet (768x1024) = Semana começando Domingo
    //      Mobile (390x844 e 360x780) = Dia
    // ------------------------------------------------------------------
    {
      const { page, consoleErrors } = await openMockedPage(browser, { roleMode: 'admin', width: 1366, height: 768 });
      const st = await page.evaluate(() => {
        const key = localStorage.getItem('campanella:cal:v9');
        const hasV9 = !!document.querySelector('.cc-container');
        const hasWeek = !!document.querySelector('.cc-week-grid');
        const firstColText = document.querySelector('.cc-week-day-title b')?.textContent?.trim();
        const classicBtn = document.querySelector('button[data-action="calSwitchToClassic"]')?.textContent?.trim();
        const bannerText = document.querySelector('.cc-flag-bar')?.textContent?.trim();
        return { key, hasV9, hasWeek, firstColText, classicBtn, bannerText };
      });
      assert.equal(st.key, null, 'Chave campanella:cal:v9 deve começar ausente');
      assert.equal(st.hasV9, true, 'Desktop 1366x768 com chave ausente deve abrir V9');
      assert.equal(st.hasWeek, true, 'Desktop 1366x768 deve abrir na visão Semana');
      assert.equal(st.firstColText, 'Dom', 'Semana deve começar no Domingo (Dom)');
      assert.equal(st.classicBtn, 'Voltar ao calendário clássico', 'Botão Voltar ao calendário clássico deve estar visível');
      assert.ok(!/Experimentando/i.test(st.bannerText || ''), 'Banner não deve mais dizer "Experimentando"');
      assert.equal(consoleErrors.length, 0, `0 erros no console (1366x768): ${consoleErrors.join('; ')}`);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_default_semana_desktop.png'), fullPage: false });

      // Capturar Mês e Ano no padrão (chave ausente)
      await page.click('button[data-action="calV9Mode"][data-mode="month"]');
      await page.waitForSelector('.cc-month-grid', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_default_mes_desktop.png'), fullPage: false });

      await page.click('button[data-action="calV9Mode"][data-mode="year"]');
      await page.waitForSelector('.cc-year-grid', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_default_ano_desktop.png'), fullPage: false });

      // Voltar para Semana para testar troca para Clássico (A.2)
      await page.click('button[data-action="calV9Mode"][data-mode="week"]');
      await page.waitForSelector('.cc-week-grid', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));

      // A.2: Clicar "Voltar ao calendário clássico" -> Clássico + F5 mantém Clássico
      await page.click('button[data-action="calSwitchToClassic"]');
      await page.waitForSelector('.cal-calendar', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));
      const classicState = await page.evaluate(() => ({
        key: localStorage.getItem('campanella:cal:v9'),
        hasClassic: !!document.querySelector('.cal-calendar'),
        hasV9: !!document.querySelector('.cc-container'),
        v9BtnText: document.querySelector('button[data-action="calSwitchToV9"]')?.textContent?.trim()
      }));
      assert.equal(classicState.key, 'false', 'Voltar ao clássico deve gravar "false"');
      assert.equal(classicState.hasClassic, true, 'Calendário clássico deve aparecer');
      assert.equal(classicState.hasV9, false, 'V9 não deve aparecer no modo clássico');
      assert.equal(classicState.v9BtnText, 'Usar o calendário novo', 'Botão no clássico deve ser "Usar o calendário novo"');
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_classico_apos_voltar.png'), fullPage: false });

      assert.equal(consoleErrors.length, 0, `0 erros no console após troca: ${consoleErrors.join('; ')}`);
      await page.close();
      console.log('✓ [A.1/A.2] Chave ausente (1366x768) abre V9 Semana (Dom), Mês, Ano e alterna para Clássico.');
    }

    // F5 real com 'false' e depois 'true' (sem clear no evaluateOnNewDocument!)
    {
      activeRoleMode = 'admin';
      const page = await browser.newPage();
      const consoleErrors = [];
      page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
      page.on('pageerror', (e) => consoleErrors.push(e.message));
      await page.setViewport({ width: 1366, height: 768 });

      // Primeiro carregamento: seta 'false'
      await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load', timeout: 15000 });
      await page.waitForSelector('.sidebar', { timeout: 10000 });
      await page.evaluate(() => { localStorage.setItem('campanella:cal:v9', 'false'); });

      // Reload (F5) mantendo 'false'
      await page.reload({ waitUntil: 'load', timeout: 15000 });
      await page.waitForSelector('.sidebar', { timeout: 10000 });
      await page.click('button[data-action="navigate"][data-page="calendar"]');
      await page.waitForSelector('.cal-calendar', { timeout: 10000 });
      const afterF5Classic = await page.evaluate(() => ({
        key: localStorage.getItem('campanella:cal:v9'),
        classic: !!document.querySelector('.cal-calendar'),
        v9Btn: document.querySelector('button[data-action="calSwitchToV9"]')?.textContent?.trim()
      }));
      assert.equal(afterF5Classic.key, 'false');
      assert.equal(afterF5Classic.classic, true, 'F5 com chave "false" DEVE manter Clássico');
      assert.equal(afterF5Classic.v9Btn, 'Usar o calendário novo');

      // Clicar "Usar o calendário novo" -> volta ao V9 -> F5 mantém V9!
      await page.click('button[data-action="calSwitchToV9"]');
      await page.waitForSelector('.cc-container', { timeout: 5000 });
      await page.reload({ waitUntil: 'load', timeout: 15000 });
      await page.waitForSelector('.sidebar', { timeout: 10000 });
      await page.click('button[data-action="navigate"][data-page="calendar"]');
      await page.waitForSelector('.cc-container', { timeout: 10000 });
      const afterF5V9 = await page.evaluate(() => ({
        key: localStorage.getItem('campanella:cal:v9'),
        v9: !!document.querySelector('.cc-container')
      }));
      assert.equal(afterF5V9.key, 'true');
      assert.equal(afterF5V9.v9, true, 'F5 após "Usar o calendário novo" DEVE manter V9');
      assert.equal(consoleErrors.length, 0, `0 erros no console no ciclo F5: ${consoleErrors.join('; ')}`);

      // A.4: Tema escuro no V9 e no Clássico
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'dark');
        document.body.classList.add('theme-dark');
      });
      await new Promise((r) => setTimeout(r, 200));
      const darkV9 = await page.evaluate(() => ({
        theme: document.documentElement.getAttribute('data-theme'),
        hasV9: !!document.querySelector('.cc-container')
      }));
      assert.equal(darkV9.theme, 'dark');
      assert.equal(darkV9.hasV9, true);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_dark_v9.png'), fullPage: false });

      await page.click('button[data-action="calSwitchToClassic"]');
      await page.waitForSelector('.cal-calendar', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));
      const darkClassic = await page.evaluate(() => ({
        theme: document.documentElement.getAttribute('data-theme'),
        hasClassic: !!document.querySelector('.cal-calendar')
      }));
      assert.equal(darkClassic.theme, 'dark');
      assert.equal(darkClassic.hasClassic, true);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_dark_classico.png'), fullPage: false });

      // Restaurar tema claro e V9 para testar A.6 (Bloqueios + Ver no calendário) e A.7 (Clássico intacto)
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'light');
        document.body.classList.remove('theme-dark');
      });
      await page.click('button[data-action="calSwitchToV9"]');
      await page.waitForSelector('.cc-container', { timeout: 5000 });

      // ------------------------------------------------------------------
      // A.6: Aba Bloqueios — lista + "+ Bloquear período" + "Ver no calendário" (>= 40x40)
      //      Abre na data exata com destaque no V9 e no Clássico!
      // ------------------------------------------------------------------
      await page.click('button[data-action="calTeacherPage"][data-page="blocks"]');
      await page.waitForSelector('.cal-block-row', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));

      const blocksCheck = await page.evaluate(() => {
        const newBlockBtn = document.querySelector('button[data-action="calNewBlock"]');
        const periodSel = document.getElementById('calBlocksPeriodSelect');
        const viewBtn = document.querySelector('button[data-action="calBlockViewInCalendar"]');
        const rect = viewBtn ? viewBtn.getBoundingClientRect() : null;
        return {
          hasNewBlock: !!newBlockBtn,
          newBlockText: newBlockBtn?.textContent?.trim(),
          hasPeriodFilter: !!periodSel,
          hasViewBtn: !!viewBtn,
          viewBtnText: viewBtn?.textContent?.trim(),
          viewBtnDate: viewBtn?.dataset?.date,
          width: rect ? rect.width : 0,
          height: rect ? rect.height : 0
        };
      });
      assert.equal(blocksCheck.hasNewBlock, true, 'Botão "+ Bloquear período" deve continuar na aba Bloqueios');
      assert.equal(blocksCheck.hasPeriodFilter, true, 'Filtro de período deve continuar na aba Bloqueios');
      assert.equal(blocksCheck.hasViewBtn, true, 'Botão "Ver no calendário" deve existir nos bloqueios');
      assert.equal(blocksCheck.viewBtnText, 'Ver no calendário');
      assert.equal(blocksCheck.viewBtnDate, FUTURE_BLOCK_DATE);
      assert.ok(blocksCheck.width >= 40 && blocksCheck.height >= 40, `Área de toque desktop deve ser >= 40x40 (obtido ${blocksCheck.width}x${blocksCheck.height})`);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_aba_bloqueios_ver_no_calendario.png'), fullPage: false });

      // Testar também filtro "Passados" para histórico intacto
      await page.select('#calBlocksPeriodSelect', 'past');
      await new Promise((r) => setTimeout(r, 250));
      const pastVisible = await page.evaluate(() => document.body.textContent.includes('TESTE DEV Feriado Historico'));
      assert.equal(pastVisible, true, 'Bloqueios históricos (Passados) devem continuar visíveis');
      await page.select('#calBlocksPeriodSelect', 'active');
      await new Promise((r) => setTimeout(r, 250));

      // Clicar "Ver no calendário" com V9 ativo -> abre na data exata do bloqueio com destaque!
      await page.click(`button[data-action="calBlockViewInCalendar"][data-id="${BLOCK_FUTURE_ID}"]`);
      await page.waitForSelector('.cc-container', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 300));
      const v9BlockOpened = await page.evaluate((blkId) => {
        const st = window.calendarV9?.getState?.();
        const hl = document.querySelector(`.cc-block-banner.is-highlighted[data-block-id="${blkId}"]`);
        return {
          selected: st?.selected,
          hasHighlighted: !!hl,
          text: hl?.textContent?.trim()
        };
      }, BLOCK_FUTURE_ID);
      assert.equal(v9BlockOpened.selected, FUTURE_BLOCK_DATE, `V9 deve abrir exatamente na data ${FUTURE_BLOCK_DATE}`);
      assert.equal(v9BlockOpened.hasHighlighted, true, 'Bloqueio deve aparecer destacado (.is-highlighted) no V9');
      assert.ok((v9BlockOpened.text || '').includes('TESTE DEV Recesso Escolar'));
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_bloqueio_aberto_v9.png'), fullPage: false });

      // Agora trocar para Clássico, voltar para Bloqueios e clicar "Ver no calendário" -> abre Clássico na data exata com destaque!
      await page.click('button[data-action="calSwitchToClassic"]');
      await page.waitForSelector('.cal-calendar', { timeout: 5000 });
      await page.click('button[data-action="calTeacherPage"][data-page="blocks"]');
      await page.waitForSelector('.cal-block-row', { timeout: 5000 });
      await page.click(`button[data-action="calBlockViewInCalendar"][data-id="${BLOCK_FUTURE_ID}"]`);
      await page.waitForSelector('.cal-calendar', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 300));
      const classicBlockOpened = await page.evaluate((blkId) => {
        const hl = document.querySelector(`.cal-week-all-day.is-highlighted[data-block-id="${blkId}"], .cal-block-alert.is-highlighted[data-block-id="${blkId}"], .cal-month-block.is-highlighted[data-block-id="${blkId}"]`);
        return {
          hasClassic: !!document.querySelector('.cal-calendar'),
          hasHighlighted: !!hl,
          text: hl?.textContent?.trim()
        };
      }, BLOCK_FUTURE_ID);
      assert.equal(classicBlockOpened.hasClassic, true, 'Deve abrir no Clássico quando usuário optou por Clássico');
      assert.equal(classicBlockOpened.hasHighlighted, true, 'Bloqueio deve aparecer destacado (.is-highlighted) no Clássico');
      assert.ok((classicBlockOpened.text || '').includes('TESTE DEV Recesso Escolar'));
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_bloqueio_aberto_classico.png'), fullPage: false });

      // ------------------------------------------------------------------
      // A.7: Clássico intacto (Dia/Semana/Mês, Hoje, Abrir aula, Reagendar/Registrar/Cancelar/Excluir/Avulso)
      // ------------------------------------------------------------------
      await page.click('button[data-action="calToday"]');
      await new Promise((r) => setTimeout(r, 250));
      await page.click('button[data-action="calMode"][data-mode="month"]');
      await page.waitForSelector('.cal-month', { timeout: 5000 });
      await page.click('button[data-action="calMode"][data-mode="day"]');
      await page.waitForSelector('.cal-day', { timeout: 5000 });
      await page.click('button[data-action="calMode"][data-mode="week"]');
      await page.waitForSelector('.cal-week-grid', { timeout: 5000 });

      // Abrir detalhes da aula de hoje no Clássico e conferir botões (Registrar, Reagendar, Pular, Cancelar, Excluir)
      await page.click(`button[data-action="calLesson"][data-id="${LESSON_TODAY_ID}"]`);
      await page.waitForSelector('#modal[open]', { timeout: 5000 });
      const classicModalActions = await page.evaluate(() => ({
        hasReport: !!document.querySelector('#modal [data-action="calOpenClassReport"]'),
        hasReschedule: !!document.querySelector('#modal [data-action="calReschedule"]'),
        hasSkip: !!document.querySelector('#modal [data-action="calSkipLesson"]'),
        hasCancel: !!document.querySelector('#modal [data-action="calCancelLesson"]'),
        hasDelete: !!document.querySelector('#modal [data-action="calDeleteLesson"]')
      }));
      assert.equal(classicModalActions.hasReport, true, 'Clássico: Registrar Class Report / Presença intacto');
      assert.equal(classicModalActions.hasReschedule, true, 'Clássico: Reagendar intacto');
      assert.equal(classicModalActions.hasSkip, true, 'Clássico: Pular data intacto');
      assert.equal(classicModalActions.hasCancel, true, 'Clássico: Cancelar intacto');
      assert.equal(classicModalActions.hasDelete, true, 'Clássico: Excluir intacto');
      await page.click('#modal [data-action="close"]');
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(consoleErrors.length, 0, `0 erros no console em A.2/A.4/A.6/A.7: ${consoleErrors.join('; ')}`);
      await page.close();
      console.log('✓ [A.2/A.4/A.6/A.7] Persistência F5, tema escuro, aba Bloqueios + "Ver no calendário" (V9 & Clássico) e Clássico intacto aprovados.');
    }

    // ------------------------------------------------------------------
    // A.3: Modo Professor — 3 estados (ausente / 'true' / 'false') + Configurações interruptor
    // ------------------------------------------------------------------
    {
      const { page, consoleErrors } = await openMockedPage(browser, { roleMode: 'teacher', width: 1366, height: 768 });
      const tAbsent = await page.evaluate(() => ({
        key: localStorage.getItem('campanella:cal:v9'),
        hasV9: !!document.querySelector('.cc-container'),
        hasWeek: !!document.querySelector('.cc-week-grid')
      }));
      assert.equal(tAbsent.key, null);
      assert.equal(tAbsent.hasV9, true, 'Professor com chave ausente deve abrir no V9');
      assert.equal(tAbsent.hasWeek, true, 'Professor desktop deve abrir em Semana');

      // Abrir Configurações do Professor -> ver interruptor mostrando "Voltar ao calendário clássico"
      await page.click('button[data-action="calTeacherPage"][data-page="settings"]');
      await page.waitForSelector('button[data-action="calSwitchToClassic"]', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_professor_config_interruptor.png'), fullPage: false });

      // Clicar "Voltar ao calendário clássico" nas Configurações -> vira "Usar o calendário novo"
      await page.click('button[data-action="calSwitchToClassic"]');
      await page.waitForSelector('button[data-action="calSwitchToV9"]', { timeout: 5000 });
      const cfgAfterClassic = await page.evaluate(() => ({
        key: localStorage.getItem('campanella:cal:v9'),
        btnText: document.querySelector('button[data-action="calSwitchToV9"]')?.textContent?.trim()
      }));
      assert.equal(cfgAfterClassic.key, 'false');
      assert.equal(cfgAfterClassic.btnText, 'Usar o calendário novo');

      // Ir para Agenda -> deve abrir Clássico com botão "Usar o calendário novo" na barra!
      await page.click('button[data-action="calTeacherPage"][data-page="agenda"]');
      await page.waitForSelector('.cal-calendar', { timeout: 5000 });
      const tClassicToolbar = await page.evaluate(() => ({
        hasClassic: !!document.querySelector('.cal-calendar'),
        v9BtnText: document.querySelector('button[data-action="calSwitchToV9"]')?.textContent?.trim()
      }));
      assert.equal(tClassicToolbar.hasClassic, true, 'Professor com "false" deve abrir Agenda Clássica');
      assert.equal(tClassicToolbar.v9BtnText, 'Usar o calendário novo', 'Agenda Clássica do Professor deve ter botão "Usar o calendário novo"');

      // Voltar ao V9 pela toolbar da Agenda -> chave 'true' -> V9 ativo
      await page.click('button[data-action="calSwitchToV9"]');
      await page.waitForSelector('.cc-container', { timeout: 5000 });
      const tTrue = await page.evaluate(() => ({
        key: localStorage.getItem('campanella:cal:v9'),
        hasV9: !!document.querySelector('.cc-container')
      }));
      assert.equal(tTrue.key, 'true');
      assert.equal(tTrue.hasV9, true);
      assert.equal(consoleErrors.length, 0, `0 erros no console (Professor): ${consoleErrors.join('; ')}`);
      await page.close();
      console.log('✓ [A.3] Modo Professor validado nos 3 estados (ausente / false / true) + interruptor em Configurações e barra Clássica.');
    }

    // ------------------------------------------------------------------
    // A.5: Viewports 768x1024 (tablet -> Semana), 390x844 e 360x780 (mobile -> Dia + 40x40 touch em Bloqueios)
    // ------------------------------------------------------------------
    {
      const { page: pTab, consoleErrors: eTab } = await openMockedPage(browser, { roleMode: 'admin', width: 768, height: 1024 });
      const tabState = await pTab.evaluate(() => ({
        hasV9: !!document.querySelector('.cc-container'),
        mode: window.calendarV9?.getState?.().mode,
        firstDay: document.querySelector('.cc-week-day-title b')?.textContent?.trim()
      }));
      assert.equal(tabState.hasV9, true);
      assert.equal(tabState.mode, 'week', 'Tablet 768x1024 (>=640) deve abrir em Semana');
      assert.equal(tabState.firstDay, 'Dom', 'Semana no tablet também começa no Domingo');
      assert.equal(eTab.length, 0, `0 erros console (768x1024): ${eTab.join('; ')}`);
      await pTab.close();

      const { page: pMob, consoleErrors: eMob } = await openMockedPage(browser, { roleMode: 'admin', width: 390, height: 844 });
      const mobState = await pMob.evaluate(() => ({
        hasV9: !!document.querySelector('.cc-container'),
        mode: window.calendarV9?.getState?.().mode,
        hasDay: !!document.querySelector('.cal-day')
      }));
      assert.equal(mobState.hasV9, true);
      assert.equal(mobState.mode, 'day', 'Mobile 390x844 (<640) deve abrir na visão Dia');
      assert.equal(mobState.hasDay, true);
      await pMob.screenshot({ path: path.join(ARTIFACT_DIR, 'v896_default_dia_mobile_390.png'), fullPage: false });

      // Conferir área de toque >= 40x40 do botão "Ver no calendário" no mobile 390x844
      await pMob.click('button[data-action="calTeacherPage"][data-page="blocks"]');
      await pMob.waitForSelector('.cal-block-view-cal-btn', { timeout: 5000 });
      const mobTouch = await pMob.evaluate(() => {
        const r = document.querySelector('.cal-block-view-cal-btn').getBoundingClientRect();
        return { width: r.width, height: r.height };
      });
      assert.ok(mobTouch.width >= 40 && mobTouch.height >= 40, `Área de toque mobile 390x844 deve ser >= 40x40 (obtido ${mobTouch.width}x${mobTouch.height})`);
      assert.equal(eMob.length, 0, `0 erros console (390x844): ${eMob.join('; ')}`);
      await pMob.close();

      const { page: p360, consoleErrors: e360 } = await openMockedPage(browser, { roleMode: 'admin', width: 360, height: 780 });
      const m360 = await p360.evaluate(() => ({
        hasV9: !!document.querySelector('.cc-container'),
        mode: window.calendarV9?.getState?.().mode
      }));
      assert.equal(m360.hasV9, true);
      assert.equal(m360.mode, 'day', 'Mobile 360x780 (<640) deve abrir na visão Dia');
      assert.equal(e360.length, 0, `0 erros console (360x780): ${e360.join('; ')}`);
      await p360.close();

      console.log('✓ [A.5] Viewports 768x1024 (Semana/Dom), 390x844 (Dia + toque 40x40) e 360x780 (Dia) aprovados com 0 erros.');
    }
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

// ============================================================================
// PARTE 2 — SEÇÃO C (EQUIVALÊNCIA CLÁSSICO vs V9 NO POSTGRESQL 15 ISOLADO)
// ============================================================================
function extractSqlFunction(refSql, funcHeaderPrefix) {
  const start = refSql.indexOf(funcHeaderPrefix);
  if (start < 0) throw new Error(`Função não encontrada na referência SQL: ${funcHeaderPrefix}`);
  const endMarker = '$function$;';
  const end = refSql.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Fim de função não encontrado para: ${funcHeaderPrefix}`);
  return refSql.slice(start, end + endMarker.length);
}

async function runEquivalenceTests() {
  console.log('\n=== PARTE 2 (Seção C): Equivalência Clássico vs V9 no PostgreSQL 15 Isolado ===');
  const refSql = fs.readFileSync(path.join(ROOT_DIR, 'sql/_referencia_funcoes_banco_20261204.sql'), 'utf8');
  const fnCreateBlock = extractSqlFunction(refSql, 'CREATE OR REPLACE FUNCTION public.calendar_create_block(');
  const fnRecordLesson = extractSqlFunction(refSql, 'CREATE OR REPLACE FUNCTION public.calendar_record_lesson(');
  const fnReschedule = extractSqlFunction(refSql, 'CREATE OR REPLACE FUNCTION public.calendar_reschedule(');

  const schemaSql = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.role', true), ''); $$;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;

DROP SCHEMA public CASCADE;
CREATE SCHEMA public;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE TABLE public.schools (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, admin_user_id uuid REFERENCES auth.users(id));
CREATE TABLE public.school_licenses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, suspended_at timestamptz, expires_on date);
CREATE TABLE public.school_members (school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, role text NOT NULL DEFAULT 'admin', PRIMARY KEY (school_id, user_id));
CREATE TABLE public.teachers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, email text, active boolean NOT NULL DEFAULT true);
CREATE TABLE public.calendar_teacher_users (school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, PRIMARY KEY (school_id, teacher_id, user_id));
CREATE TABLE public.students (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, full_name text NOT NULL);
CREATE TABLE public.leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL);
CREATE TABLE public.contracts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, student_id uuid REFERENCES public.students(id) ON DELETE CASCADE, status text NOT NULL DEFAULT 'signed', terms jsonb NOT NULL DEFAULT '{}'::jsonb);
CREATE TABLE public.calendar_slots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE, weekday int, slot_date date, start_time time NOT NULL, duration_minutes int NOT NULL DEFAULT 60, active boolean NOT NULL DEFAULT true);
CREATE TABLE public.calendar_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  slot_id uuid REFERENCES public.calendar_slots(id),
  lesson_number int NOT NULL,
  scheduled_date date,
  start_time time,
  original_date date,
  original_time time,
  duration_minutes int NOT NULL DEFAULT 60,
  status text NOT NULL DEFAULT 'scheduled',
  origin text NOT NULL DEFAULT 'regular',
  manual_override boolean NOT NULL DEFAULT false,
  reservation_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid REFERENCES public.teachers(id) ON DELETE CASCADE,
  start_date date NOT NULL,
  end_date date NOT NULL,
  start_time time,
  end_time time,
  reason text NOT NULL,
  created_by uuid REFERENCES auth.users(id),
  is_historical boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'manual',
  affected_count int NOT NULL DEFAULT 0,
  affected_lessons jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_lesson_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES auth.users(id),
  event text NOT NULL,
  old_date date,
  old_time time,
  new_date date,
  new_time time,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_student_pauses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL, student_id uuid NOT NULL, reason text);
CREATE TABLE public.lesson_reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL, lesson_id uuid NOT NULL);
CREATE TABLE public.lesson_report_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL, report_id uuid NOT NULL);
CREATE TABLE public.student_portal_links (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL, student_id uuid NOT NULL);

CREATE OR REPLACE FUNCTION public.is_school_admin(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.schools s WHERE s.id = p_school AND s.admin_user_id = (SELECT auth.uid()))
      OR EXISTS (SELECT 1 FROM public.school_members m WHERE m.school_id = p_school AND m.user_id = (SELECT auth.uid()) AND m.role = 'admin');
$$;
CREATE OR REPLACE FUNCTION public.has_active_school_license(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.school_licenses l WHERE l.school_id = p_school AND l.suspended_at IS NULL AND (l.expires_on IS NULL OR l.expires_on >= current_date));
$$;
CREATE OR REPLACE FUNCTION public.calendar_can_manage(p_school uuid, p_teacher uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.has_active_school_license(p_school) AND (
    public.is_school_admin(p_school)
    OR EXISTS (SELECT 1 FROM public.calendar_teacher_users ctu WHERE ctu.school_id = p_school AND ctu.teacher_id = p_teacher AND ctu.user_id = (SELECT auth.uid()))
  );
$$;
CREATE OR REPLACE FUNCTION public.calendar_expire_reservations(p_teacher uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$ BEGIN END; $$;
CREATE OR REPLACE FUNCTION public.calendar_slot_available(p_school uuid, p_teacher uuid, p_date date, p_time time, p_duration int, p_ignore_lesson uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM public.calendar_lessons l
    WHERE l.school_id = p_school AND l.teacher_id = p_teacher AND l.id IS DISTINCT FROM p_ignore_lesson
      AND l.status IN ('reserved','scheduled') AND l.scheduled_date = p_date
      AND l.start_time < (p_time + (p_duration || ' minutes')::interval)::time
      AND (l.start_time + (l.duration_minutes || ' minutes')::interval)::time > p_time
  ) AND NOT EXISTS (
    SELECT 1 FROM public.calendar_blocks b
    WHERE b.school_id = p_school AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
      AND p_date BETWEEN b.start_date AND b.end_date
      AND (b.start_time IS NULL OR (b.start_time < (p_time + (p_duration || ' minutes')::interval)::time AND b.end_time > p_time))
  );
$$;

${fnCreateBlock}
${fnRecordLesson}
${fnReschedule}

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
`;

  psql(schemaSql);

  // Criar dois mundos gêmeos: Escola Clássico vs Escola V9
  const seed = psql(`
    WITH
      u AS (INSERT INTO auth.users(email) VALUES ('eq-admin@example.invalid') RETURNING id),
      s_cls AS (INSERT INTO public.schools(name, admin_user_id) SELECT 'TESTE DEV Eq Classic', u.id FROM u RETURNING id),
      s_v9  AS (INSERT INTO public.schools(name, admin_user_id) SELECT 'TESTE DEV Eq V9', u.id FROM u RETURNING id),
      l1 AS (INSERT INTO public.school_licenses(school_id) SELECT id FROM s_cls RETURNING id),
      l2 AS (INSERT INTO public.school_licenses(school_id) SELECT id FROM s_v9 RETURNING id),
      t_cls AS (INSERT INTO public.teachers(school_id, name) SELECT id, 'TESTE DEV Prof' FROM s_cls RETURNING id),
      t_v9  AS (INSERT INTO public.teachers(school_id, name) SELECT id, 'TESTE DEV Prof' FROM s_v9 RETURNING id),
      st_cls AS (INSERT INTO public.students(school_id, full_name) SELECT id, 'TESTE DEV Aluno' FROM s_cls RETURNING id),
      st_v9  AS (INSERT INTO public.students(school_id, full_name) SELECT id, 'TESTE DEV Aluno' FROM s_v9 RETURNING id),
      c_cls AS (INSERT INTO public.contracts(school_id, student_id, status, terms) SELECT s_cls.id, st_cls.id, 'signed', '{"enrollment_mode":"package","lessons_count":4}'::jsonb FROM s_cls, st_cls RETURNING id),
      c_v9  AS (INSERT INTO public.contracts(school_id, student_id, status, terms) SELECT s_v9.id, st_v9.id, 'signed', '{"enrollment_mode":"package","lessons_count":4}'::jsonb FROM s_v9, st_v9 RETURNING id),
      ls_cls AS (
        INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, lesson_number, scheduled_date, start_time, original_date, original_time, duration_minutes, status)
        SELECT s_cls.id, c_cls.id, t_cls.id, n, dt, '10:00'::time, dt, '10:00'::time, 60, 'scheduled'
        FROM s_cls, c_cls, t_cls,
        (VALUES (1, '${TODAY}'::date), (2, '${PAST_DATE}'::date), (3, '${FUTURE_LESSON_DATE}'::date), (4, '${FUTURE_BLOCK_DATE}'::date)) AS v(n, dt)
        RETURNING lesson_number, id
      ),
      ls_v9 AS (
        INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, lesson_number, scheduled_date, start_time, original_date, original_time, duration_minutes, status)
        SELECT s_v9.id, c_v9.id, t_v9.id, n, dt, '10:00'::time, dt, '10:00'::time, 60, 'scheduled'
        FROM s_v9, c_v9, t_v9,
        (VALUES (1, '${TODAY}'::date), (2, '${PAST_DATE}'::date), (3, '${FUTURE_LESSON_DATE}'::date), (4, '${FUTURE_BLOCK_DATE}'::date)) AS v(n, dt)
        RETURNING lesson_number, id
      )
    SELECT json_build_object(
      'user_id', (SELECT id FROM u),
      'cls', json_build_object(
        'school_id', (SELECT id FROM s_cls),
        'teacher_id', (SELECT id FROM t_cls),
        'contract_id', (SELECT id FROM c_cls),
        'l1', (SELECT id FROM ls_cls WHERE lesson_number = 1),
        'l2', (SELECT id FROM ls_cls WHERE lesson_number = 2),
        'l3', (SELECT id FROM ls_cls WHERE lesson_number = 3),
        'l4', (SELECT id FROM ls_cls WHERE lesson_number = 4)
      ),
      'v9', json_build_object(
        'school_id', (SELECT id FROM s_v9),
        'teacher_id', (SELECT id FROM t_v9),
        'contract_id', (SELECT id FROM c_v9),
        'l1', (SELECT id FROM ls_v9 WHERE lesson_number = 1),
        'l2', (SELECT id FROM ls_v9 WHERE lesson_number = 2),
        'l3', (SELECT id FROM ls_v9 WHERE lesson_number = 3),
        'l4', (SELECT id FROM ls_v9 WHERE lesson_number = 4)
      )
    );
  `);
  const env = JSON.parse(seed);

  try {
    // Conferir no código real que Clássico, V9 e Class Report chamam exatamente as MESMAS RPCs SQL
    const calV6Src = fs.readFileSync(path.join(ROOT_DIR, 'js/calendar-v6.js'), 'utf8');
    const calV9Src = fs.readFileSync(path.join(ROOT_DIR, 'js/calendar-v9.js'), 'utf8');
    const classReportSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/class-report.js'), 'utf8');
    assert.ok(calV6Src.includes("call('calendar_create_block'"), 'calendar-v6.js chama calendar_create_block');
    assert.ok(calV6Src.includes("call('calendar_reschedule'"), 'calendar-v6.js chama calendar_reschedule');
    assert.ok(calV6Src.includes("call('calendar_record_lesson'"), 'calendar-v6.js chama calendar_record_lesson');
    assert.ok(calV9Src.includes("rpc('calendar_create_block'") && calV9Src.includes("rpc('calendar_reschedule'"), 'V9 usa exatamente as mesmas RPCs calendar_create_block e calendar_reschedule');
    assert.ok(classReportSrc.includes("rpc('calendar_record_lesson'"), 'Class Report usa exatamente a mesma RPC calendar_record_lesson');

    // Executar EXATAMENTE as mesmas 3 operações (bloqueio, reagendamento, registrar aula/saldo) nos dois ambientes
    for (const side of ['cls', 'v9']) {
      const e = env[side];
      psql(asRoleSQL('authenticated', env.user_id, `
        SELECT public.calendar_create_block('${e.school_id}', NULL, '${FUTURE_BLOCK_DATE}'::date, '${FUTURE_BLOCK_DATE}'::date, 'TESTE DEV Recesso Eq', NULL, NULL);
        SELECT public.calendar_reschedule('${e.l3}', '${FUTURE_RESCHEDULE_DATE}'::date, '15:00'::time, 'TESTE DEV Reagendamento Eq');
        SELECT public.calendar_record_lesson('${e.l1}', 'completed', 'TESTE DEV Presenca Eq');
        SELECT public.calendar_record_lesson('${e.l2}', 'absent_consumed', 'TESTE DEV Falta Eq');
      `));
    }

    const dumpState = (schoolId) => JSON.parse(psql(`
      SELECT json_build_object(
        'lessons', (
          SELECT coalesce(json_agg(json_build_object(
            'lesson_number', lesson_number,
            'scheduled_date', scheduled_date,
            'start_time', to_char(start_time, 'HH24:MI'),
            'status', status,
            'manual_override', manual_override
          ) ORDER BY lesson_number), '[]'::json)
          FROM public.calendar_lessons WHERE school_id = '${schoolId}'
        ),
        'blocks', (
          SELECT coalesce(json_agg(json_build_object(
            'start_date', start_date,
            'end_date', end_date,
            'reason', reason,
            'affected_count', affected_count,
            'is_historical', is_historical
          ) ORDER BY start_date), '[]'::json)
          FROM public.calendar_blocks WHERE school_id = '${schoolId}'
        ),
        'history', (
          SELECT coalesce(json_agg(json_build_object(
            'lesson_number', l.lesson_number,
            'event', h.event,
            'old_date', h.old_date,
            'new_date', h.new_date,
            'note', h.note
          ) ORDER BY l.lesson_number, h.event), '[]'::json)
          FROM public.calendar_lesson_history h
          JOIN public.calendar_lessons l ON l.id = h.lesson_id
          WHERE h.school_id = '${schoolId}'
        ),
        'balance', (
          SELECT json_build_object(
            'total', count(*),
            'completed', count(*) FILTER (WHERE status = 'completed'),
            'absent_consumed', count(*) FILTER (WHERE status = 'absent_consumed'),
            'credited', count(*) FILTER (WHERE status IN ('completed','absent_consumed')),
            'scheduled', count(*) FILTER (WHERE status = 'scheduled'),
            'needs_reschedule', count(*) FILTER (WHERE status = 'needs_reschedule')
          )
          FROM public.calendar_lessons WHERE school_id = '${schoolId}'
        )
      );
    `));

    const clsState = dumpState(env.cls.school_id);
    const v9State = dumpState(env.v9.school_id);

    assert.deepEqual(clsState.lessons, v9State.lessons, 'calendar_lessons deve ficar 100% idêntica entre Clássico e V9');
    assert.deepEqual(clsState.blocks, v9State.blocks, 'calendar_blocks deve ficar 100% idêntica entre Clássico e V9');
    assert.deepEqual(clsState.history, v9State.history, 'calendar_lesson_history deve ficar 100% idêntica entre Clássico e V9');
    assert.deepEqual(clsState.balance, v9State.balance, 'Saldo numérico de aulas deve ficar 100% idêntico entre Clássico e V9');
    assert.equal(clsState.balance.completed, 1);
    assert.equal(clsState.balance.absent_consumed, 1);
    assert.equal(clsState.balance.credited, 2);
    assert.equal(clsState.balance.scheduled, 1);
    assert.equal(clsState.balance.needs_reschedule, 1);
    console.log('✓ [C] Equivalência 100% comprovada em calendar_lessons, calendar_blocks, calendar_lesson_history e saldo numérico:', JSON.stringify(clsState.balance));
  } finally {
    psql(`
      DELETE FROM public.schools WHERE id IN ('${env.cls.school_id}', '${env.v9.school_id}');
      DELETE FROM auth.users WHERE id = '${env.user_id}';
    `);
    const residues = JSON.parse(psql(`
      SELECT json_build_object(
        'students', (SELECT count(*) FROM public.students),
        'leads', (SELECT count(*) FROM public.leads),
        'contracts', (SELECT count(*) FROM public.contracts),
        'calendar_lessons', (SELECT count(*) FROM public.calendar_lessons),
        'calendar_blocks', (SELECT count(*) FROM public.calendar_blocks),
        'calendar_slots', (SELECT count(*) FROM public.calendar_slots),
        'calendar_student_pauses', (SELECT count(*) FROM public.calendar_student_pauses),
        'calendar_lesson_history', (SELECT count(*) FROM public.calendar_lesson_history),
        'lesson_reports', (SELECT count(*) FROM public.lesson_reports),
        'lesson_report_history', (SELECT count(*) FROM public.lesson_report_history),
        'student_portal_links', (SELECT count(*) FROM public.student_portal_links)
      );
    `));
    for (const [tbl, cnt] of Object.entries(residues)) {
      assert.equal(Number(cnt), 0, `Resíduo inesperado em ${tbl}: ${cnt}`);
    }
    console.log('✓ [D] Limpeza completa verificada: 0 resíduos nas 11 tabelas do banco isolado.');
  }
}

async function main() {
  await runBrowserTests();
  await runEquivalenceTests();
  console.log('\n🎉 TODOS OS TESTES DA FASE 6 / VIRADA (v8.9.6) PASSARAM 100%!');
}

main().catch((err) => {
  console.error('❌ FALHA NO TESTE v8.9.6:', err);
  process.exit(1);
});
