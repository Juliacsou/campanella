import http from 'http';
import fs from 'fs';
import path from 'path';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import assert from 'assert';

const ROOT_DIR = process.cwd();
const PORT = 8009;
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
console.log(`Servidor local de testes v8.8.1 rodando em http://localhost:${PORT}`);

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

async function sqlQuery(query, maxRetries = 5) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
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
        if (attempt < maxRetries && (res.status >= 500 || res.status === 429)) {
          console.warn(`Tentativa ${attempt} falhou com HTTP ${res.status}. Tentando novamente em ${attempt * 1000}ms...`);
          await new Promise((r) => setTimeout(r, attempt * 1000));
          continue;
        }
        throw new Error(`SQL query failed (${res.status}): ${txt}`);
      }
      return await res.json();
    } catch (err) {
      if (attempt < maxRetries && !err.message?.includes('violates') && !err.message?.includes('check constraint')) {
        console.warn(`Tentativa ${attempt} falhou: ${err.message}. Tentando novamente em ${attempt * 1000}ms...`);
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      throw err;
    }
  }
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
    DELETE FROM public.crm_appointments WHERE lead_id IN (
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
      (SELECT count(*) FROM public.contracts WHERE id IN (SELECT id FROM public.contracts WHERE terms->>'package_name' ILIKE 'TESTE DEV%')) as contracts;
  `);
  console.log('✓ Status pós-limpeza:', check);
}

try {
  await cleanupTestData();

  // 1. Get School and Teacher
  const schoolRes = await sqlQuery("SELECT id FROM public.schools LIMIT 1;");
  const schoolId = schoolRes[0].id;
  const teacherRes = await sqlQuery(`SELECT id, name FROM public.teachers WHERE school_id = '${schoolId}' AND active LIMIT 1;`);
  assert.ok(teacherRes && teacherRes[0], 'Deve haver ao menos 1 professor ativo');
  const teacherId = teacherRes[0].id;
  const teacherName = teacherRes[0].name;
  console.log(`Escola: ${schoolId}, Professor: ${teacherName} (${teacherId})`);

  // 2. Insert Test Lead and Student with Contract crossing years (2026 to 2027)
  const leadInsert = await sqlQuery(`
    INSERT INTO public.leads (school_id, name, phone, status)
    VALUES ('${schoolId}', 'TESTE DEV Aluno Fase 2', '11999998888', 'convertido')
    RETURNING id;
  `);
  const leadId = leadInsert[0].id;

  const studentInsert = await sqlQuery(`
    INSERT INTO public.students (school_id, full_name, email, phone, calendar_teacher_id, lead_id)
    VALUES ('${schoolId}', 'TESTE DEV Aluno Fase 2', 'testedev_fase2@teste.com', '11999998888', '${teacherId}', '${leadId}')
    RETURNING id, full_name;
  `);
  const studentId = studentInsert[0].id;
  const studentName = studentInsert[0].full_name;
  console.log(`✓ Aluno de teste criado: ${studentName} (${studentId})`);

  const contractInsert = await sqlQuery(`
    INSERT INTO public.contracts (
      school_id, student_id, lead_id, status, kind, template_html, enrollment_origin, terms
    ) VALUES (
      '${schoolId}', '${studentId}', '${leadId}', 'signed', 'individual', '<p>Contrato de Teste</p>', 'new',
      jsonb_build_object(
        'course', 'Inglês Particular',
        'package_name', 'TESTE DEV Pacote Anual',
        'lessons_count', 24,
        'start_date', '2026-09-01',
        'end_date', '2027-08-31',
        'teacher_id', '${teacherId}'
      )
    ) RETURNING id;
  `);
  const contractId = contractInsert[0].id;
  console.log(`✓ Contrato criado: ${contractId} (24 aulas, 01/09/2026 a 31/08/2027)`);

  await sqlQuery(`
    INSERT INTO public.calendar_legacy_adoptions (school_id, contract_id, completed_before_v6)
    VALUES ('${schoolId}', '${contractId}', 0);
  `);

  // Insert 3 lessons: 1 completed, 1 scheduled, 1 needs_reschedule (scheduled_date/start_time must be null for needs_reschedule)
  await sqlQuery(`
    INSERT INTO public.calendar_lessons (
      school_id, contract_id, teacher_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status
    ) VALUES
      ('${schoolId}', '${contractId}', '${teacherId}', 1, '2026-09-08', '2026-09-08', '14:00:00', '14:00:00', 60, 'completed'),
      ('${schoolId}', '${contractId}', '${teacherId}', 2, '2026-12-01', '2026-12-01', '14:00:00', '14:00:00', 60, 'scheduled'),
      ('${schoolId}', '${contractId}', '${teacherId}', 3, NULL, '2026-12-08', NULL, '14:00:00', 60, 'needs_reschedule');
  `);
  console.log('✓ 3 aulas criadas no calendário para o aluno de teste');

  // 3. Generate Auth Link
  const keysRes = await fetch(`https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/api-keys`, {
    headers: { 'Authorization': `Bearer ${SUPABASE_ACCESS_TOKEN}` }
  });
  const keys = await keysRes.json();
  const serviceRole = keys.find((k) => k.name === 'service_role')?.api_key;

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

  // 4. Launch Puppeteer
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

  // Navigate with auth session
  await page.goto(`http://localhost:${PORT}/${authHash}`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => !!window.campanellaTest?.calendar, { timeout: 15000 });
  console.log('✓ Aplicação iniciada com sucesso na versão 8.8.1');

  // Enable V9 feature flag and navigate to agenda
  await page.evaluate(async () => {
    localStorage.setItem('campanella:cal:v9', 'true');
    window.location.hash = '#/agenda';
    window.campanellaTest.ui.page = 'calendar';
    await window.campanellaTest.refresh();
  });
  await new Promise((r) => setTimeout(r, 1200));

  // -------------------------------------------------------------
  // TESTE 1: Combobox de Busca de Aluno no Calendário Principal
  // -------------------------------------------------------------
  console.log('\n--- TESTE 1: Combobox de Busca de Aluno no Calendário Principal ---');
  await page.waitForSelector('#calV9SearchInput', { timeout: 5000 });

  // Type search query: "Fase 2"
  await page.type('#calV9SearchInput', 'Fase 2', { delay: 50 });
  await new Promise((r) => setTimeout(r, 400));

  // Dropdown should be visible
  const dropdownVisible = await page.evaluate(() => {
    const dd = document.getElementById('calV9SearchDropdown');
    return dd && dd.style.display !== 'none' && dd.querySelectorAll('.cc-search-item').length > 0;
  });
  assert.ok(dropdownVisible, 'Dropdown de busca deve exibir resultados para "Fase 2"');
  console.log('✓ Dropdown de busca abriu e exibiu resultados');

  // Verify PRIVACY requirement: NO email and NO phone number in combobox results
  const searchResultsHtml = await page.evaluate(() => document.getElementById('calV9SearchDropdown')?.innerHTML || '');
  assert.ok(!searchResultsHtml.includes('11999998888'), 'PRIVACIDADE: Dropdown NÃO deve conter telefone');
  assert.ok(!searchResultsHtml.includes('testedev_fase2@teste.com'), 'PRIVACIDADE: Dropdown NÃO deve conter e-mail');
  assert.ok(searchResultsHtml.includes('TESTE DEV Aluno Fase 2'), 'Dropdown deve conter o nome do aluno');
  assert.ok(searchResultsHtml.includes('Inglês Particular'), 'Dropdown deve conter o curso do aluno');
  console.log('✓ PRIVACIDADE CONFIRMADA: 0 telefones e 0 e-mails expostos na busca combobox');

  // Select student from dropdown
  await page.click('.cc-search-item[data-action="calV9SelectStudent"]');
  await new Promise((r) => setTimeout(r, 800));

  // -------------------------------------------------------------
  // TESTE 2: Modo Aluno no Calendário Principal & Chip "Vendo: [Nome] ✕"
  // -------------------------------------------------------------
  console.log('\n--- TESTE 2: Modo Aluno & Chip na Toolbar ---');
  const chipText = await page.evaluate(() => document.querySelector('.cc-student-chip')?.textContent || '');
  assert.ok(chipText.includes('Vendo:'), 'Toolbar deve exibir chip "Vendo:"');
  assert.ok(chipText.includes('TESTE DEV Aluno Fase 2'), 'Chip deve conter o nome do aluno');
  console.log('✓ Chip persistente exibido:', chipText.trim());

  // Check current view mode: should be 'month' by default
  const activeMode = await page.evaluate(() => window.calendarV9?.getState()?.mode);
  assert.strictEqual(activeMode, 'month', 'Modo padrão ao selecionar aluno deve ser "Mês"');
  console.log('✓ Modo aluno entrou com visualização "Mês" por padrão');

  // Check URL route: should contain aluno=<studentId>
  const currentUrl = await page.evaluate(() => window.location.hash);
  assert.ok(currentUrl.includes(`aluno=${studentId}`), `URL deve conter parâmetro aluno=${studentId}`);
  assert.ok(currentUrl.includes('v=month'), 'URL deve conter parâmetro v=month');
  console.log('✓ Rota da URL sincronizada com sucesso:', currentUrl);

  // -------------------------------------------------------------
  // TESTE 3: Painel Lateral do Aluno (Drawer)
  // -------------------------------------------------------------
  console.log('\n--- TESTE 3: Painel Lateral do Aluno (Drawer) ---');
  await page.waitForSelector('.cc-student-drawer', { timeout: 5000 });

  const drawerInfo = await page.evaluate(() => {
    const drawer = document.querySelector('.cc-student-drawer');
    return {
      text: drawer?.textContent || '',
      hasProgress: !!drawer?.querySelector('.cc-progress-fill'),
      hasPendingBox: !!drawer?.querySelector('.cc-drawer-pending-box'),
      hasNextLessons: !!drawer?.querySelector('.cc-drawer-next-list'),
      hasOpenBtn: !!drawer?.querySelector('.cc-drawer-open-btn')
    };
  });

  assert.ok(drawerInfo.text.includes('TESTE DEV Aluno Fase 2'), 'Painel deve ter o nome do aluno');
  assert.ok(drawerInfo.text.includes('Inglês Particular'), 'Painel deve exibir o curso');
  assert.ok(drawerInfo.text.includes('1 concluídas · 23 restantes'), 'Painel deve exibir "1 concluídas · 23 restantes"');
  assert.ok(drawerInfo.text.includes('1 aula(s) a reagendar'), 'Painel deve exibir alerta de aula a reagendar');
  assert.ok(drawerInfo.hasProgress, 'Barra de progresso deve estar presente');
  assert.ok(drawerInfo.hasOpenBtn, 'Botão "Abrir perfil completo" deve estar presente');

  // Verify PRIVACY & Business Logic constraints in side drawer:
  assert.ok(!drawerInfo.text.includes('R$'), 'Painel NÃO deve exibir valores monetários (R$)');
  const drawerHtml = await page.evaluate(() => document.querySelector('.cc-student-drawer')?.innerHTML || '');
  assert.ok(!drawerHtml.includes('whatsapp') && !drawerHtml.includes('wa.me'), 'Painel NÃO deve ter botões de WhatsApp');
  assert.ok(!drawerHtml.includes('tel:'), 'Painel NÃO deve ter botões de chamada telefônica');
  console.log('✓ Painel lateral validado com todas as métricas, barra de progresso e restrições de negócio respeitadas');

  // Screenshot 1: Desktop - Calendário em Modo Aluno com Painel Lateral
  await page.screenshot({ path: `${ARTIFACT_DIR}/v881_modo_aluno_painel_desktop.png` });
  console.log('✓ Screenshot capturado: v881_modo_aluno_painel_desktop.png');

  // -------------------------------------------------------------
  // TESTE 4: Visão Ano no Modo Aluno (Duração do Contrato: 2026 a 2027)
  // -------------------------------------------------------------
  console.log('\n--- TESTE 4: Visão Ano no Modo Aluno (Contrato Cruzando Anos) ---');
  await page.evaluate(() => window.calendarV9?.setMode('year'));
  await new Promise((r) => setTimeout(r, 600));

  const yearMonths = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('.cc-mini-month-head')).map((el) => el.textContent.trim());
  });
  console.log('Meses exibidos na visão Ano:', yearMonths.join(', '));
  assert.ok(yearMonths.length >= 12, 'Visão Ano no modo aluno deve exibir ao menos 12 meses');
  assert.ok(yearMonths.some((m) => m.includes('2026')), 'Deve exibir meses de 2026');
  assert.ok(yearMonths.some((m) => m.includes('2027')), 'Deve exibir meses de 2027 quando contrato cruza ano');
  console.log('✓ Visão Ano exibiu com precisão os meses do pacote contratado entre anos diferentes');

  // Screenshot 2: Desktop - Visão Ano no Modo Aluno
  await page.screenshot({ path: `${ARTIFACT_DIR}/v881_ano_modo_aluno.png` });
  console.log('✓ Screenshot capturado: v881_ano_modo_aluno.png');

  // -------------------------------------------------------------
  // TESTE 5: Fechar Modo Aluno pelo Chip (✕)
  // -------------------------------------------------------------
  console.log('\n--- TESTE 5: Fechar Modo Aluno pelo Chip (✕) ---');
  await page.click('.cc-chip-clear');
  await new Promise((r) => setTimeout(r, 500));

  const studentIdAfterClear = await page.evaluate(() => window.calendarV9?.getState()?.studentId);
  assert.strictEqual(studentIdAfterClear, null, 'studentId deve ser null após clicar no chip ✕');
  const drawerPresent = await page.evaluate(() => !!document.querySelector('.cc-student-drawer'));
  assert.ok(!drawerPresent, 'Painel lateral deve ser removido após fechar modo aluno');
  const hashAfterClear = await page.evaluate(() => window.location.hash);
  assert.ok(!hashAfterClear.includes('aluno='), 'URL não deve conter parâmetro aluno');
  console.log('✓ Modo aluno encerrado e URL restaurada para #/agenda');

  // -------------------------------------------------------------
  // TESTE 6: "Ver calendário" na Lista de Alunos do Calendário
  // -------------------------------------------------------------
  console.log('\n--- TESTE 6: "Ver calendário" na Lista de Alunos (studentsView) ---');
  await page.evaluate(async () => {
    window.campanellaTest.calendar.action('calTeacherPage', { dataset: { page: 'students' } });
  });
  await new Promise((r) => setTimeout(r, 600));

  const verCalBtn = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button[data-action="calV9OpenStudentCalendar"]'));
    return btns.length;
  });
  assert.ok(verCalBtn > 0, 'Botão "Ver calendário" deve estar presente nos cartões de alunos');

  // Click "Ver calendário" for our test student
  await page.evaluate((sid) => {
    const btn = document.querySelector(`button[data-action="calV9OpenStudentCalendar"][data-id="${sid}"]`);
    if (btn) btn.click();
  }, studentId);
  await new Promise((r) => setTimeout(r, 800));

  const isBackInStudentMode = await page.evaluate((sid) => {
    return window.calendarV9?.getState()?.studentId === sid;
  }, studentId);
  assert.ok(isBackInStudentMode, 'Clicar em "Ver calendário" deve entrar no modo aluno no calendário');
  console.log('✓ Botão "Ver calendário" acionou o modo aluno com sucesso a partir da lista');

  // -------------------------------------------------------------
  // TESTE 7: Calendário do Aluno dentro do Perfil do Aluno (Mês | Ano | Lista)
  // -------------------------------------------------------------
  console.log('\n--- TESTE 7: Calendário do Aluno dentro do Perfil (Mês | Ano | Lista) ---');
  await page.evaluate(async (sid) => {
    await window.campanellaTest.calendar.openStudent(sid);
  }, studentId);
  await new Promise((r) => setTimeout(r, 1000));

  // Verify profile page loaded
  const profileName = await page.evaluate(() => document.querySelector('.cal-profile-head h1')?.textContent || '');
  assert.ok(profileName.includes('TESTE DEV Aluno Fase 2'), 'Página de perfil deve abrir para o aluno');

  // In accordion "Aulas e Horários", verify the switcher Mês | Ano | Lista
  const switcherExists = await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll('.cc-profile-tab-bar .cc-seg-btn')).map((b) => b.textContent.trim());
    return tabs.includes('Mês') && tabs.includes('Ano') && tabs.includes('Lista');
  });
  assert.ok(switcherExists, 'Accordion Aulas e Horários deve conter switcher Mês | Ano | Lista');
  console.log('✓ Switcher Mês | Ano | Lista presente no topo da seção de Aulas e Horários');

  // Verify default tab is 'Mês' with month grid visible
  const monthGridVisible = await page.evaluate(() => {
    return !!document.querySelector('.cc-profile-cal-container .cc-month-grid');
  });
  assert.ok(monthGridVisible, 'Grade de mês do aluno deve ser exibida por padrão');
  console.log('✓ Grade de mês do aluno renderizada por padrão');

  // Click 'Ano' tab
  await page.evaluate(() => {
    document.querySelector('.cc-profile-tab-bar button[data-action="calProfileCalTab"][data-tab="year"]')?.click();
  });
  await new Promise((r) => setTimeout(r, 600));

  const profileYearVisible = await page.evaluate(() => {
    return !!document.querySelector('.cc-profile-cal-container .cc-year-grid');
  });
  assert.ok(profileYearVisible, 'Grade de ano do aluno deve ser exibida ao clicar em "Ano"');
  console.log('✓ Visão Ano exibida no perfil do aluno');

  // Click 'Lista' tab
  await page.evaluate(() => {
    document.querySelector('.cc-profile-tab-bar button[data-action="calProfileCalTab"][data-tab="list"]')?.click();
  });
  await new Promise((r) => setTimeout(r, 600));

  const listViewVisible = await page.evaluate(() => {
    const listEl = document.querySelector('.cal-profile-list-view');
    return listEl && listEl.style.display !== 'none';
  });
  assert.ok(listViewVisible, 'Lista clássica de aulas deve ser exibida ao clicar em "Lista"');
  console.log('✓ Lista clássica de aulas exibida ao alternar para aba Lista');

  // Switch back to 'Mês' tab for screenshot
  await page.evaluate(() => {
    document.querySelector('.cc-profile-tab-bar button[data-action="calProfileCalTab"][data-tab="month"]')?.click();
  });
  await new Promise((r) => setTimeout(r, 600));

  // Screenshot 3: Desktop - Calendário dentro do Perfil do Aluno
  await page.evaluate(() => {
    document.querySelector('.cc-profile-cal-container')?.scrollIntoView({ block: 'center' });
  });
  await new Promise((r) => setTimeout(r, 400));
  await page.screenshot({ path: `${ARTIFACT_DIR}/v881_perfil_aluno_calendario.png` });
  console.log('✓ Screenshot capturado: v881_perfil_aluno_calendario.png');

  // -------------------------------------------------------------
  // TESTE 8: Persistência da Rota por URL (#/agenda?aluno=...&v=mes&d=...)
  // -------------------------------------------------------------
  console.log('\n--- TESTE 8: Persistência da Rota por URL ---');
  await page.goto(`http://localhost:${PORT}/#/agenda?aluno=${studentId}&v=month&d=2026-12-01`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => !!window.campanellaTest?.calendar, { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 1000));

  const reloadedStudentId = await page.evaluate(() => window.calendarV9?.getState()?.studentId);
  assert.strictEqual(reloadedStudentId, studentId, 'Recarregar a página com URL de aluno deve restaurar o modo aluno diretamente');
  console.log('✓ Recarga da URL direta restaurou com precisão o modo aluno');

  // -------------------------------------------------------------
  // TESTE 9: Responsividade Mobile (360px)
  // -------------------------------------------------------------
  console.log('\n--- TESTE 9: Responsividade Mobile 360px ---');
  await page.setViewport({ width: 360, height: 740, isMobile: true, hasTouch: true });
  await new Promise((r) => setTimeout(r, 800));

  const scrollWidthCheck = await page.evaluate(() => ({
    bodyScrollWidth: document.body.scrollWidth,
    windowWidth: window.innerWidth,
    hasHorizontalOverflow: document.body.scrollWidth > window.innerWidth + 2
  }));
  console.log('Verificação de transbordamento 360px:', scrollWidthCheck);
  assert.ok(!scrollWidthCheck.hasHorizontalOverflow, 'Não deve haver overflow horizontal em 360px');

  // Screenshot 4: Mobile 360px
  await page.screenshot({ path: `${ARTIFACT_DIR}/v881_mobile_360px_modo_aluno.png` });
  console.log('✓ Screenshot capturado: v881_mobile_360px_modo_aluno.png');

  // -------------------------------------------------------------
  // TESTE 10: Tema Escuro (Dark Mode)
  // -------------------------------------------------------------
  console.log('\n--- TESTE 10: Tema Escuro (Dark Mode) ---');
  await page.setViewport({ width: 1366, height: 768 });
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
  });
  await new Promise((r) => setTimeout(r, 600));

  // Screenshot 5: Dark Theme
  await page.screenshot({ path: `${ARTIFACT_DIR}/v881_dark_theme_modo_aluno.png` });
  console.log('✓ Screenshot capturado: v881_dark_theme_modo_aluno.png');

  // -------------------------------------------------------------
  // TESTE 11: Validação de 0 Erros de Console
  // -------------------------------------------------------------
  console.log('\n--- TESTE 11: Validação de Erros de Console ---');
  console.log(`Erros de console registrados durante a suíte: ${consoleErrors.length}`);
  if (consoleErrors.length > 0) {
    console.error('Erros capturados:', consoleErrors);
  }
  assert.strictEqual(consoleErrors.length, 0, 'Deve haver 0 erros no console');
  console.log('✓ 0 erros de console confirmados');

  await browser.close();

  // -------------------------------------------------------------
  // TESTE 12: Limpeza de Dados e Confirmação de 0 Resíduos
  // -------------------------------------------------------------
  await cleanupTestData();

  const finalCheck = await sqlQuery(`
    SELECT
      (SELECT count(*) FROM public.students WHERE full_name ILIKE 'TESTE DEV%') as students,
      (SELECT count(*) FROM public.leads WHERE name ILIKE 'TESTE DEV%') as leads,
      (SELECT count(*) FROM public.contracts WHERE student_id IN (SELECT id FROM public.students WHERE full_name ILIKE 'TESTE DEV%')) as contracts;
  `);
  console.log('✓ Resíduos finais verificados no banco:', finalCheck);
  assert.strictEqual(Number(finalCheck[0].students), 0, 'Zero resíduos em students');
  assert.strictEqual(Number(finalCheck[0].leads), 0, 'Zero resíduos em leads');
  assert.strictEqual(Number(finalCheck[0].contracts), 0, 'Zero resíduos em contracts');

  server.close();
  console.log('\n======================================================');
  console.log('TODOS OS TESTES DA FASE 2 (v8.8.1) PASSARAM COM 100% DE SUCESSO!');
  console.log('======================================================');
  process.exit(0);

} catch (err) {
  console.error('\n❌ FALHA NA SUÍTE DE TESTES DA FASE 2:', err);
  try { await cleanupTestData(); } catch (_) {}
  server.close();
  process.exit(1);
}
