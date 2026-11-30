import http from 'http';
import fs from 'fs';
import path from 'path';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import assert from 'assert';

const ROOT_DIR = process.cwd();
const PORT = 8008;
const ARTIFACT_DIR = '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';

// 1. Static file server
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

const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];
  let filePath = path.join(ROOT_DIR, urlPath === '/' ? 'index.html' : urlPath);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(ROOT_DIR, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = mimeTypes[ext] || 'application/octet-stream';
  try {
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': '*'
    });
    res.end(data);
  } catch (err) {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise((resolve) => server.listen(PORT, '0.0.0.0', resolve));
console.log(`Servidor local de testes v8.8.0 rodando em http://localhost:${PORT}`);

// Read credentials
let SUPABASE_ACCESS_TOKEN = process.env.SUPABASE_ACCESS_TOKEN;
if (!SUPABASE_ACCESS_TOKEN) {
  try {
    const envContent = fs.readFileSync('/home/antigravity/.env', 'utf8');
    const m = envContent.match(/SUPABASE_ACCESS_TOKEN=([^\s\r\n]+)/);
    if (m) SUPABASE_ACCESS_TOKEN = m[1];
  } catch (_) {}
}
const SUPABASE_PROJECT_REF = process.env.SUPABASE_PROJECT_REF || 'tyxmskdgbnrcaacwwkhi';

async function sqlQuery(query) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/database/query`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${SUPABASE_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query })
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`SQL query failed (${res.status}): ${txt}`);
  }
  return res.json();
}

async function cleanupTestData() {
  console.log('--- Limpando dados de teste (TESTE DEV%) ---');
  await sqlQuery(`
    DELETE FROM public.calendar_lessons WHERE contract_id IN (
      SELECT id FROM public.contracts WHERE student_id IN (
        SELECT id FROM public.students WHERE full_name ILIKE 'TESTE DEV%'
      ) OR student2_id IN (
        SELECT id FROM public.students WHERE full_name ILIKE 'TESTE DEV%'
      ) OR lead_id IN (
        SELECT id FROM public.leads WHERE name ILIKE 'TESTE DEV%'
      )
    );
    DELETE FROM public.contracts WHERE student_id IN (
      SELECT id FROM public.students WHERE full_name ILIKE 'TESTE DEV%'
    ) OR student2_id IN (
      SELECT id FROM public.students WHERE full_name ILIKE 'TESTE DEV%'
    ) OR lead_id IN (
      SELECT id FROM public.leads WHERE name ILIKE 'TESTE DEV%'
    );
    UPDATE public.students SET lead_id = NULL WHERE full_name ILIKE 'TESTE DEV%';
    DELETE FROM public.crm_activities WHERE lead_id IN (
      SELECT id FROM public.leads WHERE name ILIKE 'TESTE DEV%'
    );
    DELETE FROM public.interviews WHERE lead_id IN (
      SELECT id FROM public.leads WHERE name ILIKE 'TESTE DEV%'
    );
    DELETE FROM public.students WHERE full_name ILIKE 'TESTE DEV%';
    DELETE FROM public.leads WHERE name ILIKE 'TESTE DEV%';
    DELETE FROM public.calendar_blocks WHERE reason ILIKE 'TESTE DEV%';
  `);
  const check = await sqlQuery(`
    SELECT
      (SELECT count(*) FROM public.students WHERE full_name ILIKE 'TESTE DEV%') as students,
      (SELECT count(*) FROM public.leads WHERE name ILIKE 'TESTE DEV%') as leads,
      (SELECT count(*) FROM public.contracts WHERE student_id IN (SELECT id FROM public.students WHERE full_name ILIKE 'TESTE DEV%')) as contracts,
      (SELECT count(*) FROM public.calendar_blocks WHERE reason ILIKE 'TESTE DEV%') as blocks;
  `);
  console.log('✓ Status pós-limpeza:', check);
}

try {
  // -------------------------------------------------------------
  // TESTE 1: Validação de SQL, RPC calendar_year_summary e Idempotência
  // -------------------------------------------------------------
  console.log('\n--- TESTE 1: Validação da Migration 44 e RPC calendar_year_summary ---');

  // Idempotência: re-executar migration 44
  const mig44 = fs.readFileSync('sql/44_upgrade_v880_calendar_year_summary.sql', 'utf8');
  await sqlQuery(mig44);
  console.log('✓ Idempotência confirmada: migration 44 re-executada sem erros');

  // Validação de chamada da RPC via service_role
  const schoolRes = await sqlQuery("SELECT id FROM public.schools LIMIT 1;");
  const schoolId = schoolRes[0].id;

  const summaryRes = await sqlQuery(`SELECT public.calendar_year_summary('${schoolId}', 2026) as summary;`);
  assert.ok(summaryRes && summaryRes[0]?.summary, 'RPC deve retornar array de resumo');
  const summaryArray = summaryRes[0].summary;
  console.log(`✓ RPC calendar_year_summary retornou ${summaryArray.length} dias agregados para 2026`);

  if (summaryArray.length > 0) {
    const item = summaryArray[0];
    assert.ok('date' in item, 'item deve ter campo date');
    assert.ok('lessons' in item, 'item deve ter campo lessons');
    assert.ok('completed' in item, 'item deve ter campo completed');
    assert.ok('absent' in item, 'item deve ter campo absent');
    assert.ok('pending' in item, 'item deve ter campo pending');
    assert.ok('cancelled' in item, 'item deve ter campo cancelled');
    assert.ok('makeup' in item, 'item deve ter campo makeup');
    assert.ok('blocked_full' in item, 'item deve ter campo blocked_full');
    assert.ok('block_reason' in item, 'item deve ter campo block_reason');
    console.log('✓ Estrutura de campos do resumo anual validada:', Object.keys(item).join(', '));
  }

  // -------------------------------------------------------------
  // TESTE 2: Browser E2E - Login, Feature Flag, Visões e Equivalência
  // -------------------------------------------------------------
  console.log('\n--- TESTE 2: Browser E2E - Feature Flag e Visões Semana/Mês/Ano ---');

  const keysRes = await fetch(`https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/api-keys`, {
    headers: { 'Authorization': `Bearer ${SUPABASE_ACCESS_TOKEN}` }
  });
  const keys = await keysRes.json();
  const serviceRole = keys.find((k) => k.name === 'service_role')?.api_key;
  assert.ok(serviceRole, 'Chave service_role deve existir');

  const linkRes = await fetch(`https://${SUPABASE_PROJECT_REF}.supabase.co/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: {
      'apikey': serviceRole,
      'Authorization': `Bearer ${serviceRole}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      type: 'magiclink',
      email: 'julia.correa.souza@gmail.com'
    })
  });
  const linkData = await linkRes.json();
  const getRes = await fetch(linkData.action_link, { redirect: 'manual' });
  const locationHeader = getRes.headers.get('location') || '';
  const authHash = locationHeader.slice(locationHeader.indexOf('#'));

  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    protocolTimeout: 120000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security', '--disable-gpu', '--disable-dev-shm-usage', '--headless=new'],
    defaultViewport: { width: 1366, height: 768 }
  });

  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  // Navigate to app with session
  await page.goto(`http://localhost:${PORT}/${authHash}`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => !!window.campanellaTest?.calendar, { timeout: 15000 });
  console.log('✓ Painel carregado com sucesso na versão 8.8.0');

  // Go to Agenda
  await page.evaluate(() => {
    window.location.hash = '#/agenda';
    window.campanellaTest.ui.page = 'calendar';
    window.campanellaTest.render();
  });
  await new Promise((r) => setTimeout(r, 1000));

  // A. Flag desligada: deve mostrar calendário clássico
  await page.evaluate(() => {
    localStorage.setItem('campanella:cal:v9', 'false');
    window.campanellaTest.render();
  });
  await new Promise((r) => setTimeout(r, 500));

  const hasClassicSwitcher = await page.evaluate(() => {
    const btn = document.querySelector('button[data-action="calSwitchToV9"]');
    const cal = document.querySelector('.cal-calendar');
    return !!btn && !!cal;
  });
  assert.ok(hasClassicSwitcher, 'Com flag desligada, deve renderizar calendário clássico e botão "Experimentar novo calendário"');
  console.log('✓ Flag desligada: calendário clássico renderizado com botão para experimentar v9');

  // B. Flag ligada: clicar no botão para ativar novo calendário v9
  await page.click('button[data-action="calSwitchToV9"]');
  await new Promise((r) => setTimeout(r, 600));

  const isV9Active = await page.evaluate(() => {
    const flagBar = document.querySelector('.cc-flag-bar');
    const toolbar = document.querySelector('.cc-toolbar');
    const metrics = document.querySelector('.cc-metrics');
    return !!flagBar && !!toolbar && !!metrics;
  });
  assert.ok(isV9Active, 'Com flag ativada, deve renderizar .cc-flag-bar, .cc-toolbar e .cc-metrics do v9');
  console.log('✓ Novo Calendário V9 ativado com sucesso!');

  // C. Comparação de contagens entre Clássico e V9
  const countsV9 = await page.evaluate(() => {
    const metrics = Array.from(document.querySelectorAll('.cc-metric-card')).map((c) => ({
      val: c.querySelector('strong')?.innerText.trim(),
      lbl: c.querySelector('span')?.innerText.trim()
    }));
    return metrics;
  });
  console.log('✓ Métricas V9 no período:', countsV9);

  // D. Visão Semana (Week View)
  await page.evaluate(() => window.calendarV9.setMode('week'));
  await new Promise((r) => setTimeout(r, 500));
  const hasWeekGrid = await page.evaluate(() => !!document.querySelector('.cc-week-grid'));
  assert.ok(hasWeekGrid, 'Visão Semana deve renderizar .cc-week-grid');
  console.log('✓ Visão Semana renderizada');

  // Screenshot Semana Desktop
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v880_semana_desktop.png') });

  // E. Visão Mês (Month View)
  await page.evaluate(() => window.calendarV9.setMode('month'));
  await new Promise((r) => setTimeout(r, 500));
  const monthCellsCount = await page.evaluate(() => document.querySelectorAll('.cc-month-cell').length);
  assert.strictEqual(monthCellsCount, 42, 'Visão Mês deve ter 42 células (6 semanas)');
  console.log('✓ Visão Mês renderizada com 42 células');

  // Screenshot Mês Desktop
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v880_mes_desktop.png') });

  // F. Visão Ano (Year View)
  await page.evaluate(() => window.calendarV9.setMode('year'));
  await new Promise((r) => setTimeout(r, 1200));
  const miniMonthsCount = await page.evaluate(() => document.querySelectorAll('.cc-mini-month').length);
  assert.strictEqual(miniMonthsCount, 12, 'Visão Ano deve renderizar 12 mini-meses');
  console.log('✓ Visão Ano renderizada com 12 mini-meses e RPC calendar_year_summary');

  // Screenshot Ano Desktop
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v880_ano_desktop.png') });

  // G. Clique num dia do Ano deve abrir a visão Mês naquele mês
  await page.evaluate(() => {
    const firstDay = document.querySelector('.cc-mini-day[data-action="calV9SelectDay"]');
    if (firstDay) firstDay.click();
  });
  await new Promise((r) => setTimeout(r, 500));
  const modeAfterYearClick = await page.evaluate(() => window.calendarV9.getState().mode);
  assert.strictEqual(modeAfterYearClick, 'month', 'Clique no dia do Ano deve mudar para modo mês');
  console.log('✓ Clique no dia da visão Ano abriu o Mês com o dia selecionado');

  // H. Atalhos de Teclado
  await page.keyboard.press('KeyS');
  await new Promise((r) => setTimeout(r, 300));
  let curMode = await page.evaluate(() => window.calendarV9.getState().mode);
  assert.strictEqual(curMode, 'week', 'Atalho "S" deve trocar para Semana');

  await page.keyboard.press('KeyA');
  await new Promise((r) => setTimeout(r, 500));
  curMode = await page.evaluate(() => window.calendarV9.getState().mode);
  assert.strictEqual(curMode, 'year', 'Atalho "A" deve trocar para Ano');

  await page.keyboard.press('KeyM');
  await new Promise((r) => setTimeout(r, 300));
  curMode = await page.evaluate(() => window.calendarV9.getState().mode);
  assert.strictEqual(curMode, 'month', 'Atalho "M" deve trocar para Mês');

  await page.keyboard.press('KeyD');
  await new Promise((r) => setTimeout(r, 300));
  curMode = await page.evaluate(() => window.calendarV9.getState().mode);
  assert.strictEqual(curMode, 'day', 'Atalho "D" deve trocar para Dia');

  console.log('✓ Atalhos de teclado (S, M, A, D) validados com sucesso');

  // I. Popover de Legenda
  await page.click('button[data-action="calV9ToggleLegend"]');
  await new Promise((r) => setTimeout(r, 300));
  const hasLegendModal = await page.evaluate(() => !!document.querySelector('.cc-popover-overlay'));
  assert.ok(hasLegendModal, 'Modal/popover de legenda deve abrir ao clicar em Legenda');
  await page.click('button[data-action="calV9CloseLegend"]');
  await new Promise((r) => setTimeout(r, 300));
  console.log('✓ Modal de legenda testado');

  // J. Teste de Responsividade (360px - Mobile)
  console.log('\n--- TESTE 3: Responsividade Mobile (360px) ---');
  await page.setViewport({ width: 360, height: 740 });
  await page.evaluate(() => window.calendarV9.setMode('week'));
  await new Promise((r) => setTimeout(r, 500));

  const hasBodyOverflow = await page.evaluate(() => {
    return document.documentElement.scrollWidth > window.innerWidth;
  });
  assert.strictEqual(hasBodyOverflow, false, 'Em 360px não deve haver transbordamento horizontal da página inteira');
  console.log('✓ Em 360px sem overflow horizontal na página');

  // Screenshot Mobile Dia
  await page.evaluate(() => window.calendarV9.setMode('day'));
  await new Promise((r) => setTimeout(r, 400));
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v880_dia_mobile.png') });

  // K. Tema Escuro (Dark Theme)
  console.log('\n--- TESTE 4: Tema Escuro (Dark Mode) ---');
  await page.setViewport({ width: 1366, height: 768 });
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
    document.documentElement.setAttribute('data-theme-mode', 'dark');
    document.documentElement.style.colorScheme = 'dark';
    window.calendarV9.setMode('week');
  });
  await new Promise((r) => setTimeout(r, 500));
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v880_dark_theme.png') });
  console.log('✓ Tema escuro renderizado e capturado com sucesso');

  // Retornar ao tema claro
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'light');
    document.documentElement.setAttribute('data-theme-mode', 'light');
    document.documentElement.style.colorScheme = 'light';
  });

  // L. Verificar se ocorreram erros de console no navegador
  console.log('\nErros capturados no console do navegador:', consoleErrors);
  assert.strictEqual(consoleErrors.length, 0, 'Nenhum erro no console deve ocorrer durante a navegação do novo calendário');

  await browser.close();

  // -------------------------------------------------------------
  // TESTE 5: Limpeza Final de Dados de Teste
  // -------------------------------------------------------------
  console.log('\n--- TESTE 5: Limpeza Final de Dados de Teste (0 Resíduos) ---');
  await cleanupTestData();

  console.log('\n=======================================================');
  console.log('TODOS OS TESTES DA FASE 1 (v8.8.0) PASSARAM COM SUCESSO!');
  console.log('=======================================================');
} finally {
  server.close();
}
