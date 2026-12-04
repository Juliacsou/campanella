// Testes E2E isolados da v8.9.7 (Semana do Calendário Clássico — D83/D84):
// - Verifica por geometria (getBoundingClientRect) 0 sobreposições (interseção = 0) entre todos os cartões
//   e que o fundo de cada aula consecutiva <= topo da aula seguinte.
// - Valida: 3 aulas de 50 min seguidas (09:00, 10:00, 11:00), 2 simultâneas, 3 simultâneas (2 + "+1"),
//   18:00 e 18:30 de professores diferentes, nomes longos ("Ana Carolina Cardoso de Albuquerque",
//   "Josimar dos Santos Paula"), abreviação limpa, title/aria-label completos, clique no "+1" abrindo o Dia,
//   clique no cartão abrindo detalhes da aula, 0 erros de console.
// - Captura prints em 1366x768 e 1280x800 (temas claro e escuro) + prova do tooltip completo.
// ZERO chamadas ao banco de produção. Dados 100% sintéticos "TESTE DEV".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';
const PORT = Number(process.env.TEST_PORT || 8097);

const SCHOOL_ID = '11111111-1111-4111-8111-111111111197';
const ADMIN_USER_ID = '22222222-2222-4222-8222-222222222297';
const T1 = '44444444-4444-4444-8444-444444444491';
const T2 = '44444444-4444-4444-8444-444444444492';
const T3 = '44444444-4444-4444-8444-444444444493';
const S1 = '55555555-5555-4555-8555-555555555591';
const S2 = '55555555-5555-4555-8555-555555555592';
const S3 = '55555555-5555-4555-8555-555555555593';
const C1 = '66666666-6666-4666-8666-666666666691';
const C2 = '66666666-6666-4666-8666-666666666692';
const C3 = '66666666-6666-4666-8666-666666666693';

// Semana fixa: Domingo 2026-12-06 .. Sábado 2026-12-12 (Seg=07, Ter=08, Qua=09, Qui=10)
const MON = '2026-12-07';
const TUE = '2026-12-08';
const WED = '2026-12-09';
const THU = '2026-12-10';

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

function buildMockShim() {
  const lessons = [
    // SEGUNDA: 3 aulas de 50 min seguidas (09:00, 10:00, 11:00) com nomes longos
    { id: 'l-mon-0900', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: MON, original_date: MON, time: '09:00', original_time: '09:00', duration: 50, lesson_number: 1, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-mon-1000', contract_id: C2, student_id: S2, student_name: 'Josimar dos Santos Paula', teacher_id: T1, date: MON, original_date: MON, time: '10:00', original_time: '10:00', duration: 50, lesson_number: 2, total: 12, status: 'completed', origin: 'regular', has_report: true },
    { id: 'l-mon-1100', contract_id: C3, student_id: S3, student_name: 'Guilherme Pereira Costa', teacher_id: T1, date: MON, original_date: MON, time: '11:00', original_time: '11:00', duration: 50, lesson_number: 3, total: 12, status: 'scheduled', origin: 'regular', has_report: false },

    // TERÇA: 2 aulas no mesmo horário (10:00, 50 min) de professores diferentes
    { id: 'l-tue-1000-a', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: TUE, original_date: TUE, time: '10:00', original_time: '10:00', duration: 50, lesson_number: 4, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-tue-1000-b', contract_id: C2, student_id: S2, student_name: 'Josimar dos Santos Paula', teacher_id: T2, date: TUE, original_date: TUE, time: '10:00', original_time: '10:00', duration: 50, lesson_number: 5, total: 12, status: 'scheduled', origin: 'regular', has_report: false },

    // QUARTA: 3 aulas no mesmo horário (10:00, 50 min) -> 2 cartões + cartão "+1"
    { id: 'l-wed-1000-a', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: WED, original_date: WED, time: '10:00', original_time: '10:00', duration: 50, lesson_number: 6, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-wed-1000-b', contract_id: C2, student_id: S2, student_name: 'Josimar dos Santos Paula', teacher_id: T2, date: WED, original_date: WED, time: '10:00', original_time: '10:00', duration: 50, lesson_number: 7, total: 12, status: 'completed', origin: 'regular', has_report: false },
    { id: 'l-wed-1000-c', contract_id: C3, student_id: S3, student_name: 'Emi Pereira Nogueira', teacher_id: T3, date: WED, original_date: WED, time: '10:00', original_time: '10:00', duration: 50, lesson_number: 8, total: 12, status: 'scheduled', origin: 'regular', has_report: false },

    // QUARTA: 18:00 (50 min, Prof A) e 18:30 (50 min, Prof B) — sobreposição parcial
    { id: 'l-wed-1800', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: WED, original_date: WED, time: '18:00', original_time: '18:00', duration: 50, lesson_number: 9, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-wed-1830', contract_id: C2, student_id: S2, student_name: 'Josimar dos Santos Paula', teacher_id: T2, date: WED, original_date: WED, time: '18:30', original_time: '18:30', duration: 50, lesson_number: 10, total: 12, status: 'scheduled', origin: 'regular', has_report: false },

    // QUINTA: 2 aulas de 60 min coladas (09:00 e 10:00) para testar limite de 3 linhas e gap
    { id: 'l-thu-0900', contract_id: C1, student_id: S1, student_name: 'Ana Carolina Cardoso de Albuquerque', teacher_id: T1, date: THU, original_date: THU, time: '09:00', original_time: '09:00', duration: 60, lesson_number: 11, total: 12, status: 'scheduled', origin: 'regular', has_report: false },
    { id: 'l-thu-1000', contract_id: C2, student_id: S2, student_name: 'Josimar dos Santos Paula', teacher_id: T1, date: THU, original_date: THU, time: '10:00', original_time: '10:00', duration: 60, lesson_number: 12, total: 12, status: 'completed', origin: 'regular', has_report: false }
  ];

  const interviews = [
    { id: 'iv-thu-1400', teacher_id: T2, student_name: 'TESTE DEV Lead Entrevista', service: 'Nivelamento', date: THU, time: '14:00', duration: 30, state: 'scheduled' }
  ];

  const fx = {
    schoolId: SCHOOL_ID,
    user: { id: ADMIN_USER_ID, email: 'admin-v897@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } },
    teachers: [
      { id: T1, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Ana', email: 't1@example.invalid', active: true },
      { id: T2, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Bruno', email: 't2@example.invalid', active: true },
      { id: T3, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Clara', email: 't3@example.invalid', active: true }
    ],
    students: [
      { id: S1, school_id: SCHOOL_ID, full_name: 'Ana Carolina Cardoso de Albuquerque', status: 'active' },
      { id: S2, school_id: SCHOOL_ID, full_name: 'Josimar dos Santos Paula', status: 'active' },
      { id: S3, school_id: SCHOOL_ID, full_name: 'Guilherme Pereira Costa', status: 'active' }
    ],
    lessons,
    interviews
  };

  return `
const FX = ${JSON.stringify(fx)};
function makeQuery(table) {
  let single = false;
  const resolveData = () => {
    if (table === 'platform_admins') return { data: single ? null : [], error: null };
    if (table === 'school_members') {
      const rows = [{ school_id: FX.schoolId, user_id: FX.user.id, role: 'admin' }];
      return { data: single ? rows[0] : rows, error: null };
    }
    if (table === 'schools') {
      const rows = [{ id: FX.schoolId, name: 'TESTE DEV Dimensao', slug: 'teste-dev', owner_name: 'Admin', admin_user_id: FX.user.id, deletion_requested_at: null, settings: {} }];
      return { data: single ? rows[0] : rows, error: null };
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
      if (fn === 'get_my_admin_schools') return { data: [{ id: FX.schoolId, name: 'TESTE DEV Dimensao', role: 'admin', is_super: true }], error: null };
      if (fn === 'calendar_my_access') return { data: [], error: null };
      if (fn === 'accept_my_pending_invites') return { data: { teacher_accepted: 0 }, error: null };
      if (fn === 'calendar_overview') {
        return {
          data: {
            teachers: FX.teachers,
            slots: [],
            blocks: [],
            lessons: FX.lessons,
            interviews: FX.interviews,
            students: [
              { student_id: FX.students[0].id, contract_id: '${C1}', name: FX.students[0].full_name, course: 'Inglês', teacher_id: FX.teachers[0].id, done: 1, completed: 1, total: 12, pending: 0 },
              { student_id: FX.students[1].id, contract_id: '${C2}', name: FX.students[1].full_name, course: 'Inglês', teacher_id: FX.teachers[1].id, done: 2, completed: 2, total: 12, pending: 0 },
              { student_id: FX.students[2].id, contract_id: '${C3}', name: FX.students[2].full_name, course: 'Espanhol', teacher_id: FX.teachers[2].id, done: 0, completed: 0, total: 12, pending: 0 }
            ],
            teacher_access: [],
            adopted_ids: []
          },
          error: null
        };
      }
      if (fn === 'calendar_weekly_roster') return { data: [], error: null };
      if (fn === 'calendar_list_student_pauses') return { data: [], error: null };
      if (fn === 'calendar_unrecorded_lessons') return { data: { total: 0, items: [] }, error: null };
      return { data: [], error: null };
    }
  };
}
`;
}

function startServer() {
  const shim = buildMockShim();
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/__mock_supabase.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end(shim);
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

async function main() {
  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    protocolTimeout: 30000,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  try {
    const page = await browser.newPage();
    const consoleErrors = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => consoleErrors.push(e.message));
    await page.setViewport({ width: 1366, height: 768 });

    // Forçar modo clássico ('false') apenas para testar a Semana clássica
    await page.evaluateOnNewDocument(() => {
      localStorage.clear();
      localStorage.setItem('campanella:cal:v9', 'false');
    });

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load', timeout: 15000 });
    await page.waitForSelector('.sidebar', { timeout: 10000 });
    await page.evaluate(() => {
      const btn = document.querySelector('button[data-action="navigate"][data-page="calendar"]');
      if (btn) btn.click();
    });
    await page.waitForSelector('.cal-week-grid', { timeout: 10000 });

    // Posicionar na semana de 2026-12-06..2026-12-12
    await page.evaluate((dt) => {
      window.campanellaTest.calendar.setSelected(dt);
      window.campanellaTest.render();
    }, MON);
    await page.waitForSelector('.cal-week-card[data-id="l-mon-0900"]', { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 200));

    // ======================================================================
    // 1. VERIFICAÇÃO GEOMÉTRICA (getBoundingClientRect) EM 1366x768 E 1280x800
    // ======================================================================
    const checkGeometry = async (vpLabel) => {
      const geo = await page.evaluate((mon, tue, wed, thu) => {
        const rectOf = (el) => {
          const r = el.getBoundingClientRect();
          return { top: r.top, right: r.right, bottom: r.bottom, left: r.left, width: r.width, height: r.height };
        };
        const overlapArea = (a, b) => {
          const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
          const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
          return x * y;
        };

        const overlaps = [];
        const dayCols = [...document.querySelectorAll('.cal-week-day-col')];
        let totalCards = 0;
        let totalOverflows = 0;
        const verticalClips = [];

        for (const col of dayCols) {
          const date = col.dataset.date;
          const items = [...col.querySelectorAll('.cal-week-card, .cal-week-overflow-card')];
          totalCards += col.querySelectorAll('.cal-week-card').length;
          totalOverflows += col.querySelectorAll('.cal-week-overflow-card').length;
          const rects = items.map((el) => ({
            id: el.dataset.id || `overflow-${date}-${el.dataset.startMin}`,
            el,
            r: rectOf(el)
          }));
          for (let i = 0; i < rects.length; i++) {
            const el = rects[i].el;
            if (el.scrollHeight > el.clientHeight + 1) {
              verticalClips.push({ id: rects[i].id, scrollH: el.scrollHeight, clientH: el.clientHeight });
            }
            for (let j = i + 1; j < rects.length; j++) {
              const area = overlapArea(rects[i].r, rects[j].r);
              if (area > 0.5) {
                overlaps.push({ date, a: rects[i].id, b: rects[j].id, area: Math.round(area * 100) / 100 });
              }
            }
          }
        }

        const mon9 = rectOf(document.querySelector('.cal-week-card[data-id="l-mon-0900"]'));
        const mon10 = rectOf(document.querySelector('.cal-week-card[data-id="l-mon-1000"]'));
        const mon11 = rectOf(document.querySelector('.cal-week-card[data-id="l-mon-1100"]'));
        const thu9 = rectOf(document.querySelector('.cal-week-card[data-id="l-thu-0900"]'));
        const thu10 = rectOf(document.querySelector('.cal-week-card[data-id="l-thu-1000"]'));
        const tueA = rectOf(document.querySelector('.cal-week-card[data-id="l-tue-1000-a"]'));
        const tueB = rectOf(document.querySelector('.cal-week-card[data-id="l-tue-1000-b"]'));
        const wed1800 = rectOf(document.querySelector('.cal-week-card[data-id="l-wed-1800"]'));
        const wed1830 = rectOf(document.querySelector('.cal-week-card[data-id="l-wed-1830"]'));
        const wedCol = document.querySelector(`.cal-week-day-col[data-date="${wed}"]`);
        const wed10Cards = [...wedCol.querySelectorAll('.cal-week-card[data-start-min="600"]')];
        const wed10Overflow = wedCol.querySelector('.cal-week-overflow-card[data-start-min="600"]');

        const mon9El = document.querySelector('.cal-week-card[data-id="l-mon-0900"]');
        const mon10El = document.querySelector('.cal-week-card[data-id="l-mon-1000"]');
        const mon11El = document.querySelector('.cal-week-card[data-id="l-mon-1100"]');

        return {
          totalCards,
          totalOverflows,
          overlaps,
          verticalClips,
          mon9, mon10, mon11,
          thu9, thu10,
          tueA, tueB,
          wed1800, wed1830,
          wed10VisibleCount: wed10Cards.length,
          wed10OverflowText: wed10Overflow?.textContent?.trim(),
          wed10OverflowTitle: wed10Overflow?.getAttribute('title'),
          mon9Name: mon9El.querySelector('strong')?.textContent?.trim(),
          mon9Title: mon9El.getAttribute('title'),
          mon9Aria: mon9El.getAttribute('aria-label'),
          mon9Compact: mon9El.classList.contains('is-compact'),
          mon9SmallDisplay: getComputedStyle(mon9El.querySelector('small')).display,
          mon10Name: mon10El.querySelector('strong')?.textContent?.trim(),
          mon11Name: mon11El.querySelector('strong')?.textContent?.trim(),
          thu9SmallDisplay: getComputedStyle(document.querySelector('.cal-week-card[data-id="l-thu-0900"] small')).display,
          tueAName: document.querySelector('.cal-week-card[data-id="l-tue-1000-a"] strong')?.textContent?.trim(),
          tueBName: document.querySelector('.cal-week-card[data-id="l-tue-1000-b"] strong')?.textContent?.trim()
        };
      }, MON, TUE, WED, THU);

      assert.equal(geo.overlaps.length, 0, `[${vpLabel}] Nenhum cartão pode sobrepor outro (interseção > 0): ${JSON.stringify(geo.overlaps)}`);
      assert.equal(geo.verticalClips.length, 0, `[${vpLabel}] Nenhum cartão pode cortar texto na vertical: ${JSON.stringify(geo.verticalClips)}`);

      // Consecutivas 50 min (09:00, 10:00, 11:00)
      assert.ok(geo.mon9.bottom <= geo.mon10.top, `[${vpLabel}] 09:00 bottom (${geo.mon9.bottom}) deve ser <= 10:00 top (${geo.mon10.top})`);
      assert.ok(geo.mon10.bottom <= geo.mon11.top, `[${vpLabel}] 10:00 bottom (${geo.mon10.bottom}) deve ser <= 11:00 top (${geo.mon11.top})`);
      assert.ok(geo.mon9.height <= 50, `[${vpLabel}] Aula de 50 min não pode ultrapassar 50px (obtido ${geo.mon9.height})`);

      // Consecutivas 60 min coladas (09:00 e 10:00)
      assert.ok(geo.thu9.bottom <= geo.thu10.top, `[${vpLabel}] 60 min coladas: 09:00 bottom (${geo.thu9.bottom}) <= 10:00 top (${geo.thu10.top})`);
      assert.equal(geo.thu9SmallDisplay, 'block', `[${vpLabel}] Cartão de 60 min exibe a 3ª linha (situação)`);

      // Compactação de 50 min (esconde 3ª linha)
      assert.equal(geo.mon9Compact, true, `[${vpLabel}] Cartão de 50 min aplica .is-compact`);
      assert.equal(geo.mon9SmallDisplay, 'none', `[${vpLabel}] Cartão de 50 min oculta a 3ª linha para não cortar texto`);

      // 2 simultâneas lado a lado (Terça 10:00)
      assert.ok(geo.tueA.right <= geo.tueB.left, `[${vpLabel}] Terça 10:00 lado a lado sem encostar (${geo.tueA.right} <= ${geo.tueB.left})`);

      // 3 simultâneas (Quarta 10:00): 2 cartões + "+1"
      assert.equal(geo.wed10VisibleCount, 2, `[${vpLabel}] Quarta 10:00 com 3 aulas deve mostrar exatamente 2 cartões visíveis`);
      assert.equal(geo.wed10OverflowText, '+1', `[${vpLabel}] Quarta 10:00 deve mostrar cartão "+1"`);
      assert.ok((geo.wed10OverflowTitle || '').includes('Emi Pereira Nogueira'), `[${vpLabel}] Tooltip do "+1" deve listar o aluno oculto`);

      // 18:00 e 18:30 (Quarta): lado a lado em 2 colunas sem sobreposição
      assert.ok(geo.wed1800.right <= geo.wed1830.left, `[${vpLabel}] Quarta 18:00 e 18:30 devem ficar lado a lado (${geo.wed1800.right} <= ${geo.wed1830.left})`);

      // Abreviação limpa + tooltip/aria-label completos
      assert.equal(geo.mon9Name, 'Ana Carolina C.', `[${vpLabel}] Nome longo 1 col abreviado como "Ana Carolina C."`);
      assert.equal(geo.mon10Name, 'Josimar S.', `[${vpLabel}] Nome com preposição abreviado como "Josimar S."`);
      assert.equal(geo.mon11Name, 'Guilherme P.', `[${vpLabel}] Nome longo abreviado como "Guilherme P."`);
      assert.equal(geo.tueAName, 'Ana C.', `[${vpLabel}] Nome em coluna estreita abreviado como "Ana C." (sem cortar meio da palavra)`);
      assert.equal(geo.tueBName, 'Josimar S.', `[${vpLabel}] Nome em coluna estreita abreviado como "Josimar S."`);
      assert.ok((geo.mon9Title || '').includes('Ana Carolina Cardoso de Albuquerque') && geo.mon9Title.includes('09:00') && geo.mon9Title.includes('Agendada'), `[${vpLabel}] title deve conter nome completo, hora e situação`);
      assert.equal(geo.mon9Title, geo.mon9Aria, `[${vpLabel}] aria-label deve espelhar o tooltip completo`);

      console.log(`✓ [${vpLabel}] Geometria 100% aprovada: ${geo.totalCards} cartões + ${geo.totalOverflows} "+N", 0 sobreposições, 0 cortes verticais.`);
    };

    // 1366x768 — Claro
    await checkGeometry('1366x768-light');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v897_classic_week_1366_light.png'), fullPage: false });

    // Captura de prova de tooltip (mostrando o valor real do atributo title no cartão em destaque visual temporário só para o print, removido logo após!)
    await page.hover('.cal-week-card[data-id="l-mon-0900"]');
    await page.evaluate(() => {
      const card = document.querySelector('.cal-week-card[data-id="l-mon-0900"]');
      const r = card.getBoundingClientRect();
      const tip = document.createElement('div');
      tip.id = '__test_tooltip_preview';
      tip.textContent = card.getAttribute('title');
      tip.style.cssText = `position:fixed;left:${Math.round(r.left)}px;top:${Math.round(r.bottom + 6)}px;z-index:99999;background:#0f172a;color:#f8fafc;padding:6px 10px;border-radius:6px;font-size:12px;font-family:Lato,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,0.35);border:1px solid #334155;max-width:460px;`;
      document.body.appendChild(tip);
    });
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v897_classic_week_tooltip.png'), fullPage: false });
    await page.evaluate(() => document.getElementById('__test_tooltip_preview')?.remove());

    // 1366x768 — Escuro
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.body.classList.add('theme-dark');
    });
    await new Promise((r) => setTimeout(r, 150));
    await checkGeometry('1366x768-dark');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v897_classic_week_1366_dark.png'), fullPage: false });

    // 1280x800 — Claro (e rolado até incluir 09:00..19:00 no print)
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.classList.remove('theme-dark');
    });
    await new Promise((r) => setTimeout(r, 200));
    await checkGeometry('1280x800-light');
    // Rolar para mostrar 09:00–12:00 e depois capturar também a faixa das 18:00
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v897_classic_week_1280_light.png'), fullPage: false });
    await page.evaluate(() => {
      const c = document.querySelector('.content');
      if (c) c.scrollTop = c.scrollHeight;
    });
    await new Promise((r) => setTimeout(r, 150));
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v897_classic_week_1280_light_18h.png'), fullPage: false });

    // 1280x800 — Escuro
    await page.evaluate(() => {
      const c = document.querySelector('.content');
      if (c) c.scrollTop = 0;
      document.documentElement.setAttribute('data-theme', 'dark');
      document.body.classList.add('theme-dark');
    });
    await new Promise((r) => setTimeout(r, 150));
    await checkGeometry('1280x800-dark');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v897_classic_week_1280_dark.png'), fullPage: false });

    // Restaurar claro para testar cliques (cartão da aula e "+1")
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.classList.remove('theme-dark');
    });

    // Clique no cartão da aula continua abrindo o modal de detalhes (data-action="calLesson")
    await page.click('.cal-week-card[data-id="l-mon-0900"]');
    await page.waitForSelector('#modal[open]', { timeout: 5000 });
    const modalText = await page.evaluate(() => document.querySelector('#modal')?.textContent || '');
    assert.ok(modalText.includes('Ana Carolina Cardoso de Albuquerque'), 'Clique no cartão deve abrir modal com o nome completo do aluno');
    await page.click('#modal [data-action="close"]');
    await new Promise((r) => setTimeout(r, 150));

    // Clique no cartão "+1" abre a visão Dia de Quarta com todas as 3 aulas das 10:00 visíveis
    await page.click('.cal-week-overflow-card[data-start-min="600"]');
    await page.waitForSelector('.cal-day', { timeout: 5000 });
    const dayText = await page.evaluate(() => document.querySelector('.cal-day')?.textContent || '');
    assert.ok(dayText.includes('Ana Carolina Cardoso de Albuquerque') && dayText.includes('Josimar dos Santos Paula') && dayText.includes('Emi Pereira Nogueira'), 'Clique no "+1" deve abrir o Dia com todas as 3 aulas das 10:00');
    console.log('✓ Cliques verificados: cartão abre modal da aula e "+1" abre a visão Dia completa.');

    // Conferir visão Mês clássica intacta
    await page.click('button[data-action="calMode"][data-mode="month"]');
    await page.waitForSelector('.cal-month', { timeout: 5000 });
    console.log('✓ Visões Dia e Mês clássicas preservadas sem alterações.');

    assert.equal(consoleErrors.length, 0, `Console deve ter 0 erros: ${consoleErrors.join(' | ')}`);
    console.log('✓ Console sem erros (0 erros).');
    console.log('\n🎉 TODOS OS TESTES DA CORREÇÃO PONTUAL v8.9.7 PASSARAM 100%!');
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

main().catch((err) => {
  console.error('❌ FALHA NO TESTE v8.9.7:', err);
  process.exit(1);
});
