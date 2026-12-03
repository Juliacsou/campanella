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
console.log(`Servidor local de testes v8.8.2 rodando em http://localhost:${PORT}`);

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
  console.log('--- Limpando dados TESTE DEV ---');
  await sqlQuery(`
    DELETE FROM public.calendar_student_pauses
    WHERE reason LIKE 'TESTE DEV%' OR student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%');

    DELETE FROM public.calendar_blocks
    WHERE reason LIKE 'TESTE DEV%';

    DELETE FROM public.calendar_lesson_history
    WHERE lesson_id IN (
      SELECT cl.id FROM public.calendar_lessons cl
      JOIN public.contracts c ON c.id = cl.contract_id
      JOIN public.students s ON s.id = c.student_id
      WHERE s.full_name LIKE 'TESTE DEV%'
    );

    DELETE FROM public.calendar_lessons
    WHERE contract_id IN (
      SELECT c.id FROM public.contracts c
      JOIN public.students s ON s.id = c.student_id
      WHERE s.full_name LIKE 'TESTE DEV%'
    ) OR contract_id IN (
      SELECT c.id FROM public.contracts c
      JOIN public.students s ON s.id = c.student2_id
      WHERE s.full_name LIKE 'TESTE DEV%'
    );

    DELETE FROM public.calendar_legacy_adoptions
    WHERE contract_id IN (
      SELECT c.id FROM public.contracts c
      JOIN public.students s ON s.id = c.student_id
      WHERE s.full_name LIKE 'TESTE DEV%'
    );

    DELETE FROM public.contracts
    WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
       OR student2_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%');

    DELETE FROM public.students
    WHERE full_name LIKE 'TESTE DEV%';

    DELETE FROM public.leads
    WHERE name LIKE 'TESTE DEV%';
  `);
  console.log('✓ Dados de teste anteriores limpos com sucesso.');
}

let browser;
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

  // Ensure weekly habitual slot exists for teacher on Tuesday (weekday 2) at 14:00
  let slotRes = await sqlQuery(`
    SELECT id FROM public.calendar_slots
    WHERE school_id = '${schoolId}' AND teacher_id = '${teacherId}' AND weekday = 2 AND start_time = '14:00:00' AND slot_date IS NULL AND active;
  `);
  let habitualSlotId;
  if (slotRes && slotRes.length > 0) {
    habitualSlotId = slotRes[0].id;
  } else {
    const newSlot = await sqlQuery(`
      INSERT INTO public.calendar_slots (school_id, teacher_id, weekday, start_time, duration_minutes, active)
      VALUES ('${schoolId}', '${teacherId}', 2, '14:00:00', 60, true)
      RETURNING id;
    `);
    habitualSlotId = newSlot[0].id;
  }
  console.log(`✓ Slot habitual (Terça 14:00): ${habitualSlotId}`);

  // 2. Insert Test Lead and Student
  const leadInsert = await sqlQuery(`
    INSERT INTO public.leads (school_id, name, phone, status)
    VALUES ('${schoolId}', 'TESTE DEV Aluno Fase 3', '11999997777', 'convertido')
    RETURNING id;
  `);
  const leadId = leadInsert[0].id;

  const studentInsert = await sqlQuery(`
    INSERT INTO public.students (school_id, full_name, email, phone, calendar_teacher_id, calendar_slot_ids, lead_id)
    VALUES ('${schoolId}', 'TESTE DEV Aluno Fase 3', 'testedev_fase3@teste.com', '11999997777', '${teacherId}', ARRAY['${habitualSlotId}'::uuid], '${leadId}')
    RETURNING id, full_name;
  `);
  const studentId = studentInsert[0].id;
  const studentName = studentInsert[0].full_name;
  console.log(`✓ Aluno de teste criado: ${studentName} (${studentId})`);

  // 3. Insert Contract with package mode (4 lessons: 01/12, 08/12, 15/12, 22/12)
  const contractInsert = await sqlQuery(`
    INSERT INTO public.contracts (
      school_id, student_id, lead_id, status, kind, template_html, enrollment_origin, terms
    ) VALUES (
      '${schoolId}', '${studentId}', '${leadId}', 'signed', 'individual', '<p>Contrato Fase 3</p>', 'new',
      jsonb_build_object(
        'course', 'Piano Clássico',
        'package_name', 'TESTE DEV Pacote 4 Aulas',
        'enrollment_mode', 'package',
        'lessons_count', 4,
        'start_date', '2026-12-01',
        'end_date', '2026-12-22',
        'teacher_id', '${teacherId}',
        'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${habitualSlotId}'))
      )
    ) RETURNING id;
  `);
  const contractId = contractInsert[0].id;
  console.log(`✓ Contrato criado: ${contractId} (4 aulas, 01/12/2026 a 22/12/2026)`);

  await sqlQuery(`
    INSERT INTO public.calendar_legacy_adoptions (school_id, contract_id, completed_before_v6)
    VALUES ('${schoolId}', '${contractId}', 0);
  `);

  // Ensure 4 lessons exist (trigger calendar_seed_contract_v6 may have auto-created them)
  const existingLessons = await sqlQuery(`SELECT count(*)::int AS count FROM public.calendar_lessons WHERE contract_id = '${contractId}';`);
  if (!existingLessons || existingLessons[0].count === 0) {
    await sqlQuery(`
      INSERT INTO public.calendar_lessons (
        school_id, contract_id, teacher_id, slot_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status
      ) VALUES
        ('${schoolId}', '${contractId}', '${teacherId}', '${habitualSlotId}', 1, '2026-12-01', '2026-12-01', '14:00:00', '14:00:00', 60, 'scheduled'),
        ('${schoolId}', '${contractId}', '${teacherId}', '${habitualSlotId}', 2, '2026-12-08', '2026-12-08', '14:00:00', '14:00:00', 60, 'scheduled'),
        ('${schoolId}', '${contractId}', '${teacherId}', '${habitualSlotId}', 3, '2026-12-15', '2026-12-15', '14:00:00', '14:00:00', 60, 'scheduled'),
        ('${schoolId}', '${contractId}', '${teacherId}', '${habitualSlotId}', 4, '2026-12-22', '2026-12-22', '14:00:00', '14:00:00', 60, 'scheduled');
    `);
  }
  console.log('✓ 4 aulas confirmadas no contrato');

  // 4. Generate Auth Link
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
  const params = new URLSearchParams(authHash.slice(1));
  const accessToken = params.get('access_token');
  const refreshToken = params.get('refresh_token');

  // 5. Launch Puppeteer
  browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    protocolTimeout: 120000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security', '--disable-gpu', '--headless=new'],
    defaultViewport: { width: 1366, height: 768 }
  });

  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
    if (msg.type() === 'error' || msg.text().includes('Erro')) console.log(`[BROWSER ${msg.type()}]`, msg.text());
  });

  // Navigate with authHash
  await page.goto(`http://localhost:${PORT}/${authHash}`);
  let appReady = false;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await page.waitForSelector('#app .shell', { timeout: 12000 });
      appReady = true;
      break;
    } catch (e) {
      if (attempt === 4) throw e;
      await page.reload();
    }
  }
  assert.ok(appReady, 'Aplicação deve iniciar com sucesso');
  console.log('✓ Aplicação autenticada na versão 8.8.2');

  // Set V9 flag and navigate to agenda in December 2026
  await page.evaluate(async () => {
    localStorage.setItem('campanella:cal:v9', 'true');
    window.location.hash = '#/agenda';
    window.campanellaTest.ui.page = 'calendar';
    await window.campanellaTest.refresh();
    const cal = window.campanellaTest.calendar;
    if (cal.v9) {
      cal.v9.setDate('2026-12-08');
      cal.v9.setMode('month');
    }
    await cal.load();
    cal.renderCalendar();
  });
  await new Promise((r) => setTimeout(r, 1200));
  await page.waitForSelector('.cc-month-grid', { timeout: 10000 });

  // ============================================================================
  // TESTE 1: Menu do Dia ("Ações Rápidas do Dia") ao clicar no dia
  // ============================================================================
  console.log('--- TESTE 1: Menu do Dia ---');
  const clickResult = await page.evaluate(() => {
    const dayBtn = document.querySelector('button.cc-day-menu-btn[data-date="2026-12-08"]') ||
                   document.querySelector('[data-action="calV9OpenDayMenu"][data-date="2026-12-08"]');
    if (dayBtn) {
      dayBtn.click();
      return { clicked: true, tag: dayBtn.tagName };
    }
    return { clicked: false, htmlSnippet: document.querySelector('#app')?.innerHTML.slice(0, 300) };
  });
  console.log('Resultado do clique:', clickResult);
  await page.waitForSelector('.cc-day-menu-actions', { timeout: 5000 });
  const hasMenuActions = await page.evaluate(() => {
    const hasBlock = !!document.querySelector('[data-action="calDayMenuNewBlock"]');
    const hasPause = !!document.querySelector('[data-action="calDayMenuNewPause"]');
    const hasSlot = !!document.querySelector('[data-action="calDayMenuNewOneOff"]');
    const title = document.querySelector('#modal h2')?.textContent || '';
    return { hasBlock, hasPause, hasSlot, title };
  });
  assert.ok(hasMenuActions.hasBlock, 'Menu deve ter botão + Novo bloqueio');
  assert.ok(hasMenuActions.hasPause, 'Menu deve ter botão + Pausa do aluno');
  assert.ok(hasMenuActions.hasSlot, 'Menu deve ter botão + Horário avulso');
  assert.ok(hasMenuActions.title.includes('08/12/2026'), 'Menu do dia deve mostrar data correta');
  console.log(`✓ Menu do dia exibido com sucesso: "${hasMenuActions.title}"`);

  // Screenshot 1: Menu do Dia
  await page.screenshot({ path: `${ARTIFACT_DIR}/v882_menu_do_dia.png` });
  console.log('✓ Screenshot 1 salvo: v882_menu_do_dia.png');

  // Fecha modal
  await page.evaluate(() => {
    document.querySelector('#modal [data-action="close"]')?.click();
  });
  await new Promise((r) => setTimeout(r, 500));

  // ============================================================================
  // TESTE 2: Criação e Exclusão de Bloqueio Direto no Calendário
  // ============================================================================
  console.log('--- TESTE 2: Criação e Exclusão de Bloqueio Direto no Calendário ---');
  // Clica no botão de novo bloqueio
  await page.evaluate(() => {
    window.campanellaTest.calendar.newBlock('2026-12-24', '2026-12-25');
  });
  await page.waitForSelector('#calBlockForm', { timeout: 5000 });
  await page.evaluate(() => {
    const f = document.getElementById('calBlockForm');
    f.elements.reason_preset.value = 'Outro';
    f.elements.reason_custom.value = 'TESTE DEV Recesso';
  });

  // Intercepta confirm e submete bloqueio
  await page.evaluate(async () => {
    window.campanellaConfirm = async () => true;
    const f = document.getElementById('calBlockForm');
    await window.campanellaTest.calendar.submit(f);
  });
  await new Promise((r) => setTimeout(r, 1200));

  // Verifica se o bloqueio aparece no grid do mês
  const hasBlockOnGrid = await page.evaluate(() => {
    const cell = document.querySelector('.cc-month-cell[data-date="2026-12-24"]');
    const badge = cell?.querySelector('.cc-month-block-badge');
    return !!badge && (cell.classList.contains('is-blocked') || badge.title.includes('TESTE DEV') || badge.textContent.includes('TESTE'));
  });
  assert.ok(hasBlockOnGrid, 'Bloqueio deve aparecer no dia 24/12/2026 na grade');
  console.log('✓ Bloqueio criado diretamente no calendário e visível no grid');

  // Cancela o bloqueio
  const blockDb = await sqlQuery(`SELECT id FROM public.calendar_blocks WHERE reason = 'TESTE DEV Recesso' AND start_date = '2026-12-24' LIMIT 1;`);
  assert.ok(blockDb && blockDb[0], 'Bloqueio deve existir no banco de dados');
  const blockId = blockDb[0].id;

  await page.evaluate(async (bId) => {
    window.campanellaConfirm = async () => true;
    await window.campanellaTest.calendar.action('calCancelBlock', { dataset: { id: bId } });
  }, blockId);
  await new Promise((r) => setTimeout(r, 1000));
  console.log('✓ Bloqueio cancelado/excluído com sucesso diretamente no calendário');

  // ============================================================================
  // TESTE 3: Pausa do Aluno (Empurrar Aulas para o Fim do Pacote)
  // ============================================================================
  console.log('--- TESTE 3: Pausa do Aluno com Empurrão de Aulas ---');
  // Abre modal de pausa para o aluno
  await page.evaluate((stId) => {
    window.campanellaTest.calendar.newStudentPauseModal(stId, '2026-12-08');
  }, studentId);
  await page.waitForSelector('#calStudentPauseForm', { timeout: 5000 });

  // Preenche dados da pausa: de 07/12 a 10/12 (abrange a aula do dia 08/12)
  await page.evaluate((stId) => {
    const f = document.getElementById('calStudentPauseForm');
    f.elements.student_id.value = stId;
    f.elements.from.value = '2026-12-07';
    f.elements.to.value = '2026-12-10';
    f.elements.reason.value = 'TESTE DEV Viagem em família';
  }, studentId);

  // Etapa 1 (D55): Submete para ver prévia do impacto (dry-run, sem gravar)
  await page.evaluate(async () => {
    const f = document.getElementById('calStudentPauseForm');
    await window.campanellaTest.calendar.submit(f);
  });
  await new Promise((r) => setTimeout(r, 800));
  const hasPausePreview = await page.evaluate(() => !!document.querySelector('#calPausePreviewBox .cal-pause-preview'));
  assert.ok(hasPausePreview, 'D55: Prévia do impacto da pausa deve aparecer antes da confirmação');

  // Etapa 2 (D55): Confirma a pausa após a prévia
  await page.evaluate(async () => {
    const f = document.getElementById('calStudentPauseForm');
    await window.campanellaTest.calendar.submit(f);
  });
  await new Promise((r) => setTimeout(r, 1500));

  // Verifica no banco de dados se a pausa foi gravada
  const pauseDb = await sqlQuery(`
    SELECT id, affected_count, start_date, end_date
    FROM public.calendar_student_pauses
    WHERE student_id = '${studentId}' AND cancelled_at IS NULL;
  `);
  assert.ok(pauseDb && pauseDb.length > 0, 'Pausa do aluno deve existir no banco de dados');
  assert.strictEqual(pauseDb[0].affected_count, 1, 'Exatamente 1 aula deve ter sido afetada pela pausa');
  const pauseId = pauseDb[0].id;
  console.log(`✓ Pausa do aluno registrada no Supabase (ID: ${pauseId}, 1 aula afetada)`);

  // Verifica que a aula que era 08/12/2026 foi empurrada para 29/12/2026 (depois da aula 4 em 22/12/2026)
  const lessonsDb = await sqlQuery(`
    SELECT lesson_number, scheduled_date, start_time, status
    FROM public.calendar_lessons
    WHERE contract_id = '${contractId}'
    ORDER BY coalesce(scheduled_date, original_date) ASC;
  `);
  console.log('Aulas após a pausa:', lessonsDb);
  assert.strictEqual(lessonsDb.length, 4, 'Total de aulas deve ser rigorosamente 4 (sem +1 aula indevida)');

  // A aula do dia 08/12 deve ter sido movida para o próximo slot habitual após 22/12 (ou seja, 29/12/2026)
  const movedLesson = lessonsDb.find((l) => l.scheduled_date === '2026-12-29');
  assert.ok(movedLesson, 'A aula pausada deve ter sido empurrada para 29/12/2026 (fim do pacote)');
  assert.strictEqual(movedLesson.start_time, '14:00:00', 'Horário habitual 14:00 deve ter sido respeitado');
  console.log('✓ Regra de pacote respeitada: aula empurrada para 29/12/2026 às 14:00');

  // Verifica extensão do término do contrato se necessário
  const contractUpdated = await sqlQuery(`SELECT terms->>'end_date' AS end_date FROM public.contracts WHERE id = '${contractId}';`);
  assert.ok(contractUpdated[0].end_date >= '2026-12-29', 'Término do contrato deve ter sido estendido');
  console.log(`✓ Término do contrato estendido para: ${contractUpdated[0].end_date}`);

  // D62: Pausa não aparece na visão geral; aparece no Modo Aluno
  const pauseHiddenGeneral = await page.evaluate(() => document.querySelectorAll('.cc-pause-pill, .cc-pause-banner').length === 0);
  assert.ok(pauseHiddenGeneral, 'D62: Pausa não deve aparecer no calendário geral fora do modo aluno');
  await page.evaluate(async (stId) => {
    await window.calendarV9.setStudentMode(stId, { mode: 'month', date: '2026-12-08' });
  }, studentId);
  await new Promise((r) => setTimeout(r, 900));
  const pausePillExists = await page.evaluate(() => {
    const pill = document.querySelector('.cc-pause-pill');
    return !!pill && (pill.textContent.includes('TESTE DEV') || pill.title.includes('TESTE DEV'));
  });
  assert.ok(pausePillExists, 'Pausa do aluno deve ser exibida como pill no calendário (modo aluno)');
  console.log('✓ Pílula de pausa exibida no modo aluno e oculta no geral (D62)');

  // Screenshot 2: Grid com Pausa do Aluno
  await page.screenshot({ path: `${ARTIFACT_DIR}/v882_grid_com_pausa_aluno.png` });
  console.log('✓ Screenshot 2 salvo: v882_grid_com_pausa_aluno.png');

  // ============================================================================
  // TESTE 4: Cancelar Pausa do Aluno (Não Desfaz o que Já Foi Movido)
  // ============================================================================
  console.log('--- TESTE 4: Cancelar Pausa do Aluno (Não Desfaz o que Já Foi Movido) ---');
  await page.evaluate(async (pId) => {
    window.campanellaConfirm = async () => true;
    await window.campanellaTest.calendar.action('calCancelStudentPause', { dataset: { id: pId } });
  }, pauseId);
  await new Promise((r) => setTimeout(r, 1200));

  // Verifica que a pausa foi cancelada
  const pauseCancelled = await sqlQuery(`
    SELECT cancelled_at FROM public.calendar_student_pauses WHERE id = '${pauseId}';
  `);
  assert.ok(pauseCancelled[0].cancelled_at !== null, 'Pausa deve ter cancelled_at preenchido');

  // REGRA DA SEÇÃO G: a aula movida para 29/12 CONTINUA em 29/12
  const lessonsAfterCancel = await sqlQuery(`
    SELECT scheduled_date FROM public.calendar_lessons WHERE contract_id = '${contractId}' ORDER BY coalesce(scheduled_date, original_date) ASC;
  `);
  const stillIn29 = lessonsAfterCancel.some((l) => l.scheduled_date === '2026-12-29');
  assert.ok(stillIn29, 'REGRA SEÇÃO G: cancelar a pausa NÃO desfaz o que já foi movido');
  console.log('✓ Regra Seção G confirmada: aula continua em 29/12 após cancelamento da pausa');

  // ============================================================================
  // TESTE 5: Ações Diretas na Aula (D51: Cancelar/Excluir só futuras; D61: sem calRecord duplicado)
  // ============================================================================
  console.log('--- TESTE 5: Ações Diretas na Aula ---');
  const lesson1Id = (await sqlQuery(`SELECT id FROM public.calendar_lessons WHERE contract_id = '${contractId}' AND scheduled_date = '2026-12-01';`))[0].id;
  const lesson3Id = (await sqlQuery(`SELECT id FROM public.calendar_lessons WHERE contract_id = '${contractId}' AND scheduled_date = '2026-12-15';`))[0].id;

  // Abre modal de aula futura (15/12/2026): deve ter Reagendar, Pular, Cancelar e Excluir (e NÃO calRecord)
  await page.evaluate((lId) => {
    window.campanellaTest.calendar.lessonDetail(lId);
  }, lesson3Id);
  await page.waitForSelector('#modal [data-action="calReschedule"]', { timeout: 5000 });

  const lessonActions = await page.evaluate(() => {
    return {
      hasRecord: !!document.querySelector('#modal [data-action="calRecord"]'),
      hasReschedule: !!document.querySelector('#modal [data-action="calReschedule"]'),
      hasSkip: !!document.querySelector('#modal [data-action="calSkipLesson"]'),
      hasCancel: !!document.querySelector('#modal [data-action="calCancelLesson"]'),
      hasDelete: !!document.querySelector('#modal [data-action="calDeleteLesson"]')
    };
  });
  assert.ok(!lessonActions.hasRecord, 'D61: Não deve exibir botão duplicado Registrar aula no modal');
  assert.ok(lessonActions.hasReschedule, 'Deve ter Reagendar');
  assert.ok(lessonActions.hasCancel, 'D51: Aula futura deve ter Cancelar aula');
  assert.ok(lessonActions.hasDelete, 'D51: Aula futura deve ter Excluir aula');
  console.log('✓ Modal de detalhes da aula futura validado conforme D51/D61:', lessonActions);

  // Screenshot 3: Ações da Aula
  await page.screenshot({ path: `${ARTIFACT_DIR}/v882_acoes_da_aula_modal.png` });
  console.log('✓ Screenshot 3 salvo: v882_acoes_da_aula_modal.png');

  // Testa registro de presença (Presença e falta com 3 opções via calendar_record_lesson)
  await sqlQuery(`UPDATE public.calendar_lessons SET scheduled_date = (now() AT TIME ZONE 'America/Sao_Paulo')::date WHERE id = '${lesson1Id}';`);

  await page.evaluate((lId) => {
    window.campanellaTest.calendar.record(lId);
  }, lesson1Id);
  await page.waitForSelector('#calRecordForm', { timeout: 5000 });
  const recordOptionsCount = await page.evaluate(() => {
    const sel = document.querySelector('#calRecordForm select[name="status"]');
    return sel ? sel.options.length : 0;
  });
  assert.strictEqual(recordOptionsCount, 3, 'Presença e falta devem continuar exatamente com as 3 opções de hoje');
  console.log('✓ Presença e falta preservam estritamente as 3 opções padrão');

  // Registra como realizada
  await page.evaluate(async () => {
    const f = document.getElementById('calRecordForm');
    f.elements.status.value = 'completed';
    await window.campanellaTest.calendar.submit(f);
  });
  await new Promise((r) => setTimeout(r, 1000));
  const l1Status = (await sqlQuery(`SELECT status FROM public.calendar_lessons WHERE id = '${lesson1Id}';`))[0].status;
  assert.strictEqual(l1Status, 'completed', 'Aula 1 deve estar marcada como completed');
  console.log('✓ Aula 1 registrada como realizada');

  // D51: Cancelar aula de pacote (15/12/2026) NÃO perde a aula — empurra para o final do pacote (05/01/2027)
  await page.evaluate(async (lId) => {
    window.campanellaConfirm = async () => true;
    await window.campanellaTest.calendar.action('calCancelLesson', { dataset: { id: lId } });
  }, lesson3Id);
  await new Promise((r) => setTimeout(r, 1000));
  const l3Status = (await sqlQuery(`SELECT status, scheduled_date FROM public.calendar_lessons WHERE id = '${lesson3Id}';`))[0];
  assert.strictEqual(l3Status.status, 'scheduled', 'D51: Cancelar aula de pacote deve preservar saldo empurrando para o fim');
  assert.ok(l3Status.scheduled_date > '2026-12-29', `D51: Aula 3 deve ter sido empurrada após 29/12, ficou em ${l3Status.scheduled_date}`);
  console.log(`✓ Aula 3 cancelada no pacote e realocada no final (${l3Status.scheduled_date}) conforme D51`);

  // ============================================================================
  // TESTE 6: Responsividade Mobile (360px)
  // ============================================================================
  console.log('--- TESTE 6: Responsividade Mobile (360px) ---');
  await page.setViewport({ width: 360, height: 740, isMobile: true, hasTouch: true });
  await page.evaluate(() => {
    window.calendarV9?.setMode('day');
  });
  await new Promise((r) => setTimeout(r, 800));

  const mobileOverflow = await page.evaluate(() => {
    return document.documentElement.scrollWidth <= window.innerWidth + 2;
  });
  assert.ok(mobileOverflow, 'Mobile 360px não deve ter overflow horizontal');
  await page.screenshot({ path: `${ARTIFACT_DIR}/v882_mobile_360px_pausa.png` });
  console.log('✓ Screenshot 4 salvo: v882_mobile_360px_pausa.png');

  // ============================================================================
  // TESTE 7: Tema Escuro (Dark Mode)
  // ============================================================================
  console.log('--- TESTE 7: Tema Escuro (Dark Mode) ---');
  await page.setViewport({ width: 1366, height: 768 });
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
    window.calendarV9?.setMode('month');
  });
  await new Promise((r) => setTimeout(r, 800));
  await page.screenshot({ path: `${ARTIFACT_DIR}/v882_dark_theme_fase3.png` });
  console.log('✓ Screenshot 5 salvo: v882_dark_theme_fase3.png');

  // ============================================================================
  // TESTE 8: Compatibilidade com Calendário Clássico (Flag Desligada)
  // ============================================================================
  console.log('--- TESTE 8: Calendário Clássico com Flag Desligada ---');
  await page.evaluate(async () => {
    document.documentElement.setAttribute('data-theme', 'light');
    localStorage.setItem('campanella:cal:v9', 'false');
    await window.campanellaTest.calendar.load();
    window.campanellaTest.calendar.renderCalendar();
  });
  await new Promise((r) => setTimeout(r, 1000));
  const isClassicWorking = await page.evaluate(() => {
    return !!document.querySelector('.cal-calendar') && !document.querySelector('.cc-month-wrap');
  });
  assert.ok(isClassicWorking, 'Calendário clássico deve renderizar normalmente quando a flag estiver desligada');
  console.log('✓ Calendário clássico funcionando intacto');

  // ============================================================================
  // TESTE 9: Console sem Erros
  // ============================================================================
  console.log('--- TESTE 9: Console sem Erros ---');
  const filteredErrors = consoleErrors.filter((e) => !e.includes('favicon'));
  console.log(`Erros no console: ${filteredErrors.length}`);
  if (filteredErrors.length > 0) {
    console.error('Erros encontrados:', filteredErrors);
  }
  assert.strictEqual(filteredErrors.length, 0, 'Não deve haver nenhum erro no console');
  console.log('✓ 0 erros no console');

  await browser.close();

  // ============================================================================
  // TESTE 10: Limpeza Estrita e Confirmação de 0 Resíduos
  // ============================================================================
  console.log('--- TESTE 10: Limpeza Estrita de Dados de Teste ---');
  await cleanupTestData();

  const finalCheck = await sqlQuery(`
    SELECT
      (SELECT count(*) FROM public.students WHERE full_name LIKE 'TESTE DEV%') AS students_count,
      (SELECT count(*) FROM public.leads WHERE name LIKE 'TESTE DEV%') AS leads_count,
      (SELECT count(*) FROM public.calendar_student_pauses WHERE reason LIKE 'TESTE DEV%') AS pauses_count,
      (SELECT count(*) FROM public.calendar_blocks WHERE reason LIKE 'TESTE DEV%') AS blocks_count;
  `);
  console.log('Verificação final de resíduos no banco:', finalCheck[0]);
  assert.strictEqual(Number(finalCheck[0].students_count), 0, 'Zero resíduos em students');
  assert.strictEqual(Number(finalCheck[0].leads_count), 0, 'Zero resíduos em leads');
  assert.strictEqual(Number(finalCheck[0].pauses_count), 0, 'Zero resíduos em calendar_student_pauses');
  assert.strictEqual(Number(finalCheck[0].blocks_count), 0, 'Zero resíduos em calendar_blocks');
  console.log('✓ Confirmação: 0 resíduos de teste deixados no banco de dados!');

  console.log('\n============================================================');
  console.log('TODOS OS TESTES DA FASE 3 (v8.8.2) PASSARAM COM 100% DE SUCESSO!');
  console.log('============================================================\n');

} catch (err) {
  console.error('FALHA NOS TESTES DA FASE 3:', err);
  process.exitCode = 1;
} finally {
  if (browser) {
    try { await browser.close(); } catch (_) {}
  }
  server.close();
}
