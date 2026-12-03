import http from 'http';
import fs from 'fs';
import path from 'path';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import assert from 'assert';

const ROOT_DIR = process.cwd();
const PORT = 8010;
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
console.log(`Servidor local de testes v8.9.0 rodando em http://localhost:${PORT}`);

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
    DELETE FROM public.lesson_report_history
    WHERE report_id IN (
      SELECT lr.id FROM public.lesson_reports lr
      JOIN public.calendar_lessons cl ON cl.id = lr.lesson_id
      JOIN public.contracts c ON c.id = cl.contract_id
      JOIN public.students s ON s.id = c.student_id
      WHERE s.full_name LIKE 'TESTE DEV%'
    ) OR report_id IN (
      SELECT lr.id FROM public.lesson_reports lr
      JOIN public.calendar_lessons cl ON cl.id = lr.lesson_id
      JOIN public.teachers t ON t.id = cl.teacher_id
      WHERE t.name LIKE 'TESTE DEV%'
    );

    DELETE FROM public.lesson_reports
    WHERE lesson_id IN (
      SELECT cl.id FROM public.calendar_lessons cl
      JOIN public.contracts c ON c.id = cl.contract_id
      JOIN public.students s ON s.id = c.student_id
      WHERE s.full_name LIKE 'TESTE DEV%'
    ) OR lesson_id IN (
      SELECT cl.id FROM public.calendar_lessons cl
      JOIN public.teachers t ON t.id = cl.teacher_id
      WHERE t.name LIKE 'TESTE DEV%'
    );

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
    ) OR lesson_id IN (
      SELECT cl.id FROM public.calendar_lessons cl
      JOIN public.teachers t ON t.id = cl.teacher_id
      WHERE t.name LIKE 'TESTE DEV%'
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
    ) OR teacher_id IN (
      SELECT id FROM public.teachers WHERE name LIKE 'TESTE DEV%'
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

    DELETE FROM public.calendar_teacher_users
    WHERE teacher_id IN (SELECT id FROM public.teachers WHERE name LIKE 'TESTE DEV%');

    DELETE FROM public.calendar_slots
    WHERE teacher_id IN (SELECT id FROM public.teachers WHERE name LIKE 'TESTE DEV%');

    DELETE FROM public.teachers
    WHERE name LIKE 'TESTE DEV%';
  `);
  console.log('✓ Dados de teste anteriores limpos com sucesso.');
}

let browser;
try {
  await cleanupTestData();

  // 1. Get School and Primary Teacher
  const schoolRes = await sqlQuery("SELECT id FROM public.schools LIMIT 1;");
  const schoolId = schoolRes[0].id;

  const teacherARes = await sqlQuery(`
    INSERT INTO public.teachers (school_id, name, active)
    VALUES ('${schoolId}', 'TESTE DEV Prof A', true)
    RETURNING id;
  `);
  const teacherAId = teacherARes[0].id;

  const teacherBRes = await sqlQuery(`
    INSERT INTO public.teachers (school_id, name, active)
    VALUES ('${schoolId}', 'TESTE DEV Prof B', true)
    RETURNING id;
  `);
  const teacherBId = teacherBRes[0].id;
  console.log(`✓ Professores criados: Prof A (${teacherAId}), Prof B (${teacherBId})`);

  // 2. Create Leads and Duo Students
  const lead1Res = await sqlQuery(`
    INSERT INTO public.leads (school_id, name, phone, status)
    VALUES ('${schoolId}', 'TESTE DEV Aluno Duo 1', '11988881111', 'convertido')
    RETURNING id;
  `);
  const lead1Id = lead1Res[0].id;

  const lead2Res = await sqlQuery(`
    INSERT INTO public.leads (school_id, name, phone, status)
    VALUES ('${schoolId}', 'TESTE DEV Aluno Duo 2', '11988882222', 'convertido')
    RETURNING id;
  `);
  const lead2Id = lead2Res[0].id;

  const s1Res = await sqlQuery(`
    INSERT INTO public.students (school_id, full_name, email, phone, lead_id)
    VALUES ('${schoolId}', 'TESTE DEV Aluno Duo 1', 'teste.duo1@example.com', '11988881111', '${lead1Id}')
    RETURNING id;
  `);
  const student1Id = s1Res[0].id;

  const s2Res = await sqlQuery(`
    INSERT INTO public.students (school_id, full_name, email, phone, lead_id)
    VALUES ('${schoolId}', 'TESTE DEV Aluno Duo 2', 'teste.duo2@example.com', '11988882222', '${lead2Id}')
    RETURNING id;
  `);
  const student2Id = s2Res[0].id;
  console.log(`✓ Alunos em dupla criados: Duo 1 (${student1Id}), Duo 2 (${student2Id})`);

  // Create habitual slot for Teacher A
  const slotRes = await sqlQuery(`
    INSERT INTO public.calendar_slots (school_id, teacher_id, weekday, start_time, duration_minutes, active)
    VALUES ('${schoolId}', '${teacherAId}', 1, '10:00:00', 60, true)
    RETURNING id;
  `);
  const slotId = slotRes[0].id;

  // 3. Create Contract for Duo
  const contractRes = await sqlQuery(`
    INSERT INTO public.contracts (
      school_id, student_id, student2_id, lead_id, kind, status, template_html, terms
    ) VALUES (
      '${schoolId}',
      '${student1Id}',
      '${student2Id}',
      '${lead1Id}',
      'dupla',
      'signed',
      '<p>Contrato Teste Dupla</p>',
      jsonb_build_object(
        'course', 'Inglês em Dupla',
        'lessons_count', 4,
        'remaining_lessons', 4,
        'start_date', '2026-11-10',
        'end_date', '2026-12-01',
        'teacher_id', '${teacherAId}',
        'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${slotId}'))
      )
    ) RETURNING id;
  `);
  const contractId = contractRes[0].id;

  // Check if trigger auto-created lessons
  let existingLessons = await sqlQuery(`SELECT id, lesson_number, scheduled_date FROM public.calendar_lessons WHERE contract_id = '${contractId}';`);
  if (!existingLessons || existingLessons.length === 0) {
    existingLessons = await sqlQuery(`
      INSERT INTO public.calendar_lessons (
        school_id, contract_id, teacher_id, slot_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status
      ) VALUES
        ('${schoolId}', '${contractId}', '${teacherAId}', '${slotId}', 1, '2026-11-10', '2026-11-10', '10:00:00', '10:00:00', 60, 'completed'),
        ('${schoolId}', '${contractId}', '${teacherAId}', '${slotId}', 2, '2026-11-17', '2026-11-17', '10:00:00', '10:00:00', 60, 'scheduled'),
        ('${schoolId}', '${contractId}', '${teacherAId}', '${slotId}', 3, '2026-11-24', '2026-11-24', '10:00:00', '10:00:00', 60, 'scheduled'),
        ('${schoolId}', '${contractId}', '${teacherAId}', '${slotId}', 4, '2026-12-01', '2026-12-01', '10:00:00', '10:00:00', 60, 'scheduled')
      RETURNING id, lesson_number, scheduled_date;
    `);
  } else {
    await sqlQuery(`
      UPDATE public.calendar_lessons SET status = 'completed', scheduled_date = '2026-11-10', original_date = '2026-11-10', start_time = '10:00:00' WHERE contract_id = '${contractId}' AND lesson_number = 1;
      UPDATE public.calendar_lessons SET status = 'scheduled', scheduled_date = '2026-11-17', original_date = '2026-11-17', start_time = '10:00:00' WHERE contract_id = '${contractId}' AND lesson_number = 2;
      UPDATE public.calendar_lessons SET status = 'scheduled', scheduled_date = '2026-11-24', original_date = '2026-11-24', start_time = '10:00:00' WHERE contract_id = '${contractId}' AND lesson_number = 3;
      UPDATE public.calendar_lessons SET status = 'scheduled', scheduled_date = '2026-12-01', original_date = '2026-12-01', start_time = '10:00:00' WHERE contract_id = '${contractId}' AND lesson_number = 4;
    `);
    existingLessons = await sqlQuery(`SELECT id, lesson_number, scheduled_date FROM public.calendar_lessons WHERE contract_id = '${contractId}';`);
  }
  const lesson1 = existingLessons.find(l => l.lesson_number === 1);
  const lesson2 = existingLessons.find(l => l.lesson_number === 2);
  const lesson3 = existingLessons.find(l => l.lesson_number === 3);
  const lesson4 = existingLessons.find(l => l.lesson_number === 4);
  console.log(`✓ 4 aulas confirmadas para Prof A: L1=${lesson1.id}, L2=${lesson2.id}, L3=${lesson3.id}, L4=${lesson4.id}`);

  // Create 1 separate student and contract for Teacher B
  const leadBRes = await sqlQuery(`
    INSERT INTO public.leads (school_id, name, phone, status)
    VALUES ('${schoolId}', 'TESTE DEV Aluno B', '11988883333', 'convertido')
    RETURNING id;
  `);
  const leadBId = leadBRes[0].id;

  const sBRes = await sqlQuery(`
    INSERT INTO public.students (school_id, full_name, email, phone, lead_id)
    VALUES ('${schoolId}', 'TESTE DEV Aluno B', 'teste.alunob@example.com', '11988883333', '${leadBId}')
    RETURNING id;
  `);
  const studentBId = sBRes[0].id;

  const contractBRes = await sqlQuery(`
    INSERT INTO public.contracts (
      school_id, student_id, lead_id, kind, status, template_html, terms
    ) VALUES (
      '${schoolId}',
      '${studentBId}',
      '${leadBId}',
      'individual',
      'signed',
      '<p>Contrato Teste B</p>',
      jsonb_build_object(
        'course', 'Aulas Prof B',
        'lessons_count', 1,
        'remaining_lessons', 1,
        'teacher_id', '${teacherBId}'
      )
    ) RETURNING id;
  `);
  const contractBId = contractBRes[0].id;
  let lessonBRes = await sqlQuery(`SELECT id FROM public.calendar_lessons WHERE contract_id = '${contractBId}';`);
  if (!lessonBRes || lessonBRes.length === 0) {
    lessonBRes = await sqlQuery(`
      INSERT INTO public.calendar_lessons (
        school_id, contract_id, teacher_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status
      ) VALUES
        ('${schoolId}', '${contractBId}', '${teacherBId}', 1, '2026-11-12', '2026-11-12', '11:00:00', '11:00:00', 60, 'completed')
      RETURNING id;
    `);
  }
  const lessonBId = lessonBRes[0].id;
  console.log(`✓ Aula criada para Prof B: LB=${lessonBId}`);

  // 4. Test RPCs (Direct Database / SECURITY DEFINER checks)
  console.log('\n--- TESTE 1: RPCs, Upsert, Edição, Histórico e Restore ---');

  // Insert initial report for Lesson 1 via RPC lesson_report_upsert
  const rep1Res = await sqlQuery(`
    SELECT public.lesson_report_upsert(
      '${lesson1.id}'::uuid,
      'Conteúdo V1: Revisão do Simple Past e leitura do capítulo 3.'::text,
      'Lição V1: Exercícios páginas 45-46 no workbook.'::text,
      '2026-11-17'::date,
      'Ótima participação dos dois na conversa!'::text,
      'TESTE DEV Obs interna: revisar verbos irregulares na próxima.'::text,
      '[{"title": "Link Útil", "url": "https://example.com/grammar"}]'::jsonb,
      true
    ) AS result;
  `);
  const report1Id = rep1Res[0].result.id;
  console.log(`✓ Report criado para aula 1 via RPC: ${report1Id}`);

  // Check lesson_report_get RPC
  const getRepRes = await sqlQuery(`
    SELECT public.lesson_report_get('${lesson1.id}') AS result;
  `);
  const repData = getRepRes[0].result;
  assert.equal(repData.report.id, report1Id, 'lesson_report_get deve trazer o report');
  assert.equal(repData.lesson.is_duo, true, 'Deve identificar que a aula é em dupla');
  assert.ok(repData.lesson.student_name.includes('&'), 'Nome da dupla deve incluir ambos os alunos');
  assert.equal(repData.report.links.length, 1, 'Links deve conter 1 item');
  assert.equal(repData.suggested_due_date, '2026-11-17', 'Data sugerida de lição deve ser próxima aula');
  console.log('✓ lesson_report_get retornou dados completos da dupla e aula');

  // Test updating report via RPC to trigger history
  console.log('--- Testando versionamento de histórico no report ---');
  await sqlQuery(`
    SELECT public.lesson_report_upsert(
      '${lesson1.id}'::uuid,
      'Conteúdo V2: Prática intensiva de conversação.'::text,
      'Lição V2: Redação de 100 palavras sobre as férias.'::text,
      '2026-11-17'::date,
      'Muito bem no vocabulário novo!'::text,
      'TESTE DEV Obs interna V2: duo 1 foi mais participativo'::text,
      '[{"title": "Exercício Online", "url": "https://quiz.example.com"}]'::jsonb,
      true
    );
  `);

  // Verify history entry was created
  const historyRes = await sqlQuery(`
    SELECT public.lesson_report_history('${report1Id}'::uuid) AS result;
  `);
  const historyList = historyRes[0].result;
  assert.ok(historyList.length >= 1, 'Deve haver ao menos 1 versão no histórico');
  assert.equal(historyList[0].content, 'Conteúdo V1: Revisão do Simple Past e leitura do capítulo 3.', 'Histórico deve preservar Conteúdo V1');
  const historyEntryId = historyList[0].id;
  console.log(`✓ Histórico registrou versão anterior (id: ${historyEntryId})`);

  // Test restoring previous version
  console.log('--- Testando restore de versão anterior ---');
  const restoreRes = await sqlQuery(`
    SELECT public.lesson_report_restore('${historyEntryId}'::uuid) AS result;
  `);
  assert.equal(restoreRes[0].result.success, true, 'Restore deve retornar sucesso');

  const getRestored = await sqlQuery(`
    SELECT public.lesson_report_get('${lesson1.id}') AS result;
  `);
  assert.equal(getRestored[0].result.report.content, 'Conteúdo V1: Revisão do Simple Past e leitura do capítulo 3.', 'Conteúdo restaurado deve ser V1');
  console.log('✓ Versão V1 restaurada com sucesso');

  // Test RPC student_reports_list
  console.log('--- Testando student_reports_list ---');
  const studentReportsRes = await sqlQuery(`
    SELECT public.student_reports_list('${schoolId}'::uuid, '${student1Id}'::uuid) AS result;
  `);
  const studentReports = studentReportsRes[0].result;
  assert.ok(studentReports.length >= 4, 'student_reports_list deve trazer as 4 aulas do aluno');
  const repForL1 = studentReports.find(r => r.lesson_id === lesson1.id);
  assert.equal(repForL1.has_report, true, 'Aula 1 deve indicar has_report = true');
  assert.ok(repForL1.content.includes('Simple Past'), 'Conteúdo deve ser retornado');
  console.log('✓ student_reports_list retornou lista de aulas e reports corretamente');

  // 5. Test Frontend & E2E in Puppeteer
  console.log('\n--- INICIANDO TESTES E2E NO NAVEGADOR ---');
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
  assert.ok(accessToken, 'Deve obter access_token para login E2E');

  browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    protocolTimeout: 120000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security', '--disable-gpu', '--headless=new']
  });

  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (!text.includes('favicon') && !text.includes('Failed to load resource: net::ERR_NAME_NOT_RESOLVED')) {
        consoleErrors.push(text);
      }
    }
  });

  await page.setViewport({ width: 1280, height: 800 });

  // Navigate with authHash
  try {
    await page.goto(`http://localhost:${PORT}/${authHash}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  } catch (err) {
    if (!err.message?.includes('ERR_ABORTED')) throw err;
  }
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
  console.log('✓ Aplicação autenticada na versão 8.9.0');

  // Set V9 flag and navigate to agenda in November 2026
  await page.evaluate(async () => {
    localStorage.setItem('campanella:cal:v9', 'true');
    window.location.hash = '#/agenda';
    window.campanellaTest.ui.page = 'calendar';
    await window.campanellaTest.refresh();
    const cal = window.campanellaTest.calendar;
    if (cal.v9) {
      cal.v9.setDate('2026-11-20');
      cal.v9.setMode('month');
    }
    await cal.load();
    cal.renderCalendar();
  });
  await new Promise((r) => setTimeout(r, 2000));
  console.log('✓ Novo calendário ativado e carregado em novembro de 2026');

  // Verify "Sem registro" metric counter
  const metricText = await page.evaluate(() => {
    const el = document.querySelector('.cc-metric-unrecorded');
    return el ? el.innerText : null;
  });
  console.log('Metric unrecorded:', metricText);
  assert.ok(metricText && metricText.toLowerCase().includes('sem registro'), 'Deve exibir card de métrica de aulas sem registro');

  // Click on "Aulas sem registro" to open modal
  await page.evaluate(() => {
    const el = document.querySelector('.cc-metric-unrecorded');
    if (el) el.click();
  });
  await new Promise((r) => setTimeout(r, 1000));

  const modalOpen = await page.evaluate(() => {
    const modal = document.querySelector('#modal[open], #modal-body');
    return modal ? modal.innerText.includes('Aulas sem registro') : false;
  });
  assert.ok(modalOpen, 'Modal de aulas sem registro deve abrir');
  console.log('✓ Modal de aulas sem registro abriu perfeitamente');

  // Click [Registrar] button on our duo unrecorded lesson in modal
  await page.evaluate((targetLessonId) => {
    const btn = document.querySelector(`#modal [data-action="calOpenClassReport"][data-id="${targetLessonId}"]`) ||
                document.querySelector('#modal [data-action="calOpenClassReport"]');
    if (btn) btn.click();
  }, lesson2.id);
  await new Promise((r) => setTimeout(r, 1200));

  // Check Class Report Drawer opened (480px width panel)
  const drawerInfo = await page.evaluate(() => {
    const wrap = document.querySelector('#ccReportDrawerWrap');
    const drawer = document.querySelector('.cc-report-drawer');
    if (!wrap || !drawer) return null;
    const computed = window.getComputedStyle(drawer);
    return {
      open: !!drawer,
      width: computed.width,
      title: drawer.querySelector('.cc-report-student-name')?.innerText || '',
      subtitle: drawer.querySelector('.cc-report-meta')?.innerText || '',
      duoNotice: !!drawer.querySelector('.cc-report-duo-banner'),
      hasPresenceField: !!drawer.querySelector('.cc-presence-options')
    };
  });
  assert.ok(drawerInfo && drawerInfo.open, 'Drawer do Class Report deve estar aberto');
  assert.ok(drawerInfo.duoNotice, 'Deve exibir aviso de aula em dupla');
  assert.ok(drawerInfo.hasPresenceField, 'Deve exibir opções de presença para aula scheduled');
  console.log(`✓ Drawer aberto: largura ${drawerInfo.width}, título: "${drawerInfo.title}", aviso dupla: ${drawerInfo.duoNotice}`);

  // Test LocalStorage autosave draft
  await page.evaluate(() => {
    const content = document.querySelector('#reportContent');
    if (content) {
      content.value = 'Rascunho automático de teste';
      content.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await new Promise((r) => setTimeout(r, 500));

  const draftSaved = await page.evaluate(() => {
    return Object.keys(localStorage).some(k => k.startsWith('campanella:report_draft:') && localStorage.getItem(k).includes('Rascunho automático'));
  });
  assert.ok(draftSaved, 'Autosave deve gravar rascunho no localStorage');
  console.log('✓ Autosave de rascunho no localStorage verificado');

  // Fill and save report form
  await page.evaluate(() => {
    // Select presence: completed
    const presCompleted = document.querySelector('#ccReportForm input[name="presence_status"][value="completed"]');
    if (presCompleted) {
      presCompleted.checked = true;
      presCompleted.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const content = document.querySelector('#reportContent');
    if (content) content.value = 'Conteúdo registrado pelo drawer: Gramática e diálogo em dupla.';

    const hw = document.querySelector('#reportHomework');
    if (hw) hw.value = 'Lição registrada: páginas 50 e 51.';

    const note = document.querySelector('#reportStudentNote');
    if (note) note.value = 'Parabéns pela dedicação hoje!';

    const internal = document.querySelector('#reportInternalNote');
    if (internal) internal.value = 'TESTE DEV Obs interna da aula gravada';

    // Click submit
    const submitBtn = document.querySelector('#ccReportForm button[type="submit"]');
    if (submitBtn) submitBtn.click();
  });
  await new Promise((r) => setTimeout(r, 2000));

  // Take screenshot of desktop drawer on Lesson 1
  await page.evaluate((id) => {
    window.campanellaTest.calendar.action('calOpenClassReport', { dataset: { id } });
  }, lesson1.id);
  await new Promise((r) => setTimeout(r, 1200));

  const drawerDesktopScreenshot = path.join(ARTIFACT_DIR, 'v890_drawer_desktop.png');
  await page.screenshot({ path: drawerDesktopScreenshot });
  console.log(`✓ Screenshot salvo: ${drawerDesktopScreenshot}`);

  // Close drawer
  await page.evaluate(() => {
    const closeBtn = document.querySelector('#ccReportDrawerWrap [data-action="ccCloseReportDrawer"]');
    if (closeBtn) closeBtn.click();
  });
  await new Promise((r) => setTimeout(r, 500));

  // Test Student Profile: Open Student 1 Profile
  console.log('\n--- TESTE DO PERFIL DO ALUNO COM TABS DE REPORT E LIÇÃO ---');
  await page.evaluate(async (sId) => {
    await window.campanellaTest.calendar.openStudent(sId, true);
  }, student1Id);
  await new Promise((r) => setTimeout(r, 2000));

  // D66: a seção Calendário do aluno entra recolhida por padrão; abrir antes de inspecionar abas
  await page.evaluate(() => {
    const det = document.querySelector('.cc-profile-tab-bar')?.closest('details');
    if (det && !det.open) det.querySelector('summary')?.click();
  });
  await new Promise((r) => setTimeout(r, 300));

  // Verify segmented tabs exist: Mês, Ano, Class Report, Lição de casa, Lista
  const tabs = await page.evaluate(() => {
    return [...document.querySelectorAll('.cc-profile-tab-bar .cc-seg-btn')].map(b => b.innerText.trim());
  });
  console.log('Tabs encontradas no perfil:', tabs);
  assert.ok(tabs.includes('Class Report'), 'Deve conter aba Class Report');
  assert.ok(tabs.includes('Lição de casa'), 'Deve conter aba Lição de casa');
  assert.ok(tabs.includes('Lista'), 'Deve conter aba Lista');

  // Switch to "Class Report" tab
  await page.evaluate(() => {
    const btn = document.querySelector('.cc-profile-tab-bar [data-action="calProfileCalTab"][data-tab="report"]');
    if (btn) btn.click();
  });
  await new Promise((r) => setTimeout(r, 1200));

  const reportTableInfo = await page.evaluate(() => {
    const table = document.querySelector('.cc-reports-table, .cc-profile-reports-table-wrap table');
    const rows = document.querySelectorAll('.cc-reports-table tbody tr, .cc-profile-reports-table-wrap tbody tr');
    return {
      tableExists: !!table,
      rowCount: rows.length
    };
  });
  assert.ok(reportTableInfo.tableExists, 'Tabela de Class Report deve existir na aba');
  assert.ok(reportTableInfo.rowCount >= 1, 'Deve exibir linhas na tabela de Class Report');
  console.log(`✓ Tabela de Class Report exibindo ${reportTableInfo.rowCount} linhas`);

  const profileReportScreenshot = path.join(ARTIFACT_DIR, 'v890_profile_class_report.png');
  await page.screenshot({ path: profileReportScreenshot });
  console.log(`✓ Screenshot salvo: ${profileReportScreenshot}`);

  // Switch to "Lição de casa" tab
  await page.evaluate(() => {
    const btn = document.querySelector('.cc-profile-tab-bar [data-action="calProfileCalTab"][data-tab="homework"]');
    if (btn) btn.click();
  });
  await new Promise((r) => setTimeout(r, 1200));

  const homeworkCardCount = await page.evaluate(() => {
    return document.querySelectorAll('.cc-homework-card').length;
  });
  assert.ok(homeworkCardCount >= 1, 'Deve listar itens de lição de casa');
  console.log(`✓ Aba de Lição de casa exibindo ${homeworkCardCount} card(s)`);

  const profileHomeworkScreenshot = path.join(ARTIFACT_DIR, 'v890_profile_homework.png');
  await page.screenshot({ path: profileHomeworkScreenshot });
  console.log(`✓ Screenshot salvo: ${profileHomeworkScreenshot}`);

  // Switch to "Lista" tab: ensure 100% untouched
  await page.evaluate(() => {
    const btn = document.querySelector('.cc-profile-tab-bar [data-action="calProfileCalTab"][data-tab="list"]');
    if (btn) btn.click();
  });
  await new Promise((r) => setTimeout(r, 1200));

  const classicListWorking = await page.evaluate(() => {
    const metrics = document.querySelector('.cal-profile-metrics');
    const futureTab = document.querySelector('.cal-lessons-tab[data-tab="future"]');
    const pastTab = document.querySelector('.cal-lessons-tab[data-tab="past"]');
    return !!metrics && !!futureTab && !!pastTab;
  });
  assert.ok(classicListWorking, 'Aba Lista tradicional deve permanecer 100% idêntica e funcional');
  console.log('✓ Aba Lista tradicional intacta');

  // Mobile Viewport Test (360x740)
  console.log('\n--- TESTE EM DISPOSITIVO MÓVEL (360px) ---');
  await page.setViewport({ width: 360, height: 740, isMobile: true });
  await page.evaluate((id) => {
    window.campanellaTest.calendar.action('calOpenClassReport', { dataset: { id } });
  }, lesson1.id);
  await new Promise((r) => setTimeout(r, 1200));

  const mobileDrawerWidth = await page.evaluate(() => {
    const d = document.querySelector('#ccReportDrawerWrap .cc-report-drawer');
    return d ? window.getComputedStyle(d).width : '0px';
  });
  console.log(`Drawer no mobile: largura ${mobileDrawerWidth}`);

  const mobileScreenshot = path.join(ARTIFACT_DIR, 'v890_drawer_mobile.png');
  await page.screenshot({ path: mobileScreenshot });
  console.log(`✓ Screenshot mobile salvo: ${mobileScreenshot}`);

  // Close mobile drawer
  await page.evaluate(() => {
    const btn = document.querySelector('#ccReportDrawerWrap [data-action="ccCloseReportDrawer"]');
    if (btn) btn.click();
  });
  await new Promise((r) => setTimeout(r, 500));

  // Dark Theme Test
  console.log('\n--- TESTE DE TEMA ESCURO ---');
  await page.setViewport({ width: 1280, height: 800 });
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
    document.body.classList.add('theme-dark');
  });
  await page.evaluate((id) => {
    window.campanellaTest.calendar.action('calOpenClassReport', { dataset: { id } });
  }, lesson1.id);
  await new Promise((r) => setTimeout(r, 1200));

  const darkScreenshot = path.join(ARTIFACT_DIR, 'v890_dark_theme.png');
  await page.screenshot({ path: darkScreenshot });
  console.log(`✓ Screenshot tema escuro salvo: ${darkScreenshot}`);

  // Test Classic Calendar with flag OFF
  console.log('\n--- TESTE COM NOVO CALENDÁRIO DESLIGADO (FLAG OFF) ---');
  await page.evaluate(() => {
    localStorage.setItem('campanella:cal:v9', 'false');
    window.campanellaTest.calendar.action('calSwitchToClassic');
  });
  await new Promise((r) => setTimeout(r, 2000));

  const isClassic = await page.evaluate(() => {
    return !!document.querySelector('.cal-section') && !document.querySelector('.cc-v9-grid');
  });
  assert.ok(isClassic, 'Calendário clássico deve funcionar normalmente com a flag desligada');
  console.log('✓ Calendário clássico funcionando perfeitamente com a flag desligada');

  // Check console errors
  console.log('\n--- VERIFICAÇÃO DE ERROS NO CONSOLE ---');
  console.log(`Total de erros de console capturados: ${consoleErrors.length}`);
  if (consoleErrors.length > 0) {
    console.error('Erros de console:', consoleErrors);
  }
  assert.equal(consoleErrors.length, 0, 'Não deve haver nenhum erro de console no navegador');
  console.log('✓ 0 erros no console');

  console.log('\n========================================');
  console.log('TODOS OS TESTES DA FASE 4 PASSARAM COM SUCESSO!');
  console.log('========================================');

} finally {
  if (browser) await browser.close();
  server.close();
  await cleanupTestData();
}
