import fs from 'fs';
import http from 'http';
import path from 'path';
import assert from 'assert/strict';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = process.cwd();
const ARTIFACT_DIR = '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';
const PORT = 8011;

let SUPABASE_ACCESS_TOKEN = process.env.SUPABASE_ACCESS_TOKEN;
if (!SUPABASE_ACCESS_TOKEN) {
  try {
    const envContent = fs.readFileSync('/home/antigravity/.env', 'utf8');
    const m = envContent.match(/SUPABASE_ACCESS_TOKEN=([^\s\r\n]+)/);
    if (m) SUPABASE_ACCESS_TOKEN = m[1];
  } catch (_) {}
}
const SUPABASE_PROJECT_REF = process.env.SUPABASE_PROJECT_REF || 'tyxmskdgbnrcaacwwkhi';
const SUPA_URL = `https://${SUPABASE_PROJECT_REF}.supabase.co`;
const SCHOOL_ID = '50b73af8-ec2a-4623-a516-e3ecd0d7da2c';
const ADMIN_EMAIL = 'julia.correa.souza@gmail.com';

async function sqlQuery(query) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(`https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/database/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SUPABASE_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ query })
    });
    if (res.ok) return await res.json();
    const txt = await res.text();
    if (attempt < 4 && res.status >= 500) {
      await new Promise((r) => setTimeout(r, attempt * 1000));
      continue;
    }
    throw new Error(`SQL query failed (${res.status}): ${txt}`);
  }
}

const keysRes = await fetch(`https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/api-keys`, {
  headers: { Authorization: `Bearer ${SUPABASE_ACCESS_TOKEN}` }
});
const keys = await keysRes.json();
const SERVICE_ROLE = keys.find((k) => k.name === 'service_role')?.api_key;
const ANON_KEY = keys.find((k) => k.name === 'anon')?.api_key;

async function getJwtForEmail(email) {
  const linkRes = await fetch(`${SUPA_URL}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${SERVICE_ROLE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'magiclink', email })
  });
  const linkData = await linkRes.json();
  const getRes = await fetch(linkData.action_link, { redirect: 'manual' });
  const loc = getRes.headers.get('location') || '';
  const authHash = loc.slice(loc.indexOf('#'));
  const params = new URLSearchParams(authHash.slice(1));
  return {
    access_token: params.get('access_token'),
    refresh_token: params.get('refresh_token'),
    authHash
  };
}

async function callAnonRpc(rpcName, payload) {
  const res = await fetch(`${SUPA_URL}/rest/v1/rpc/${rpcName}`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${ANON_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

async function callAuthRpc(rpcName, payload, jwt) {
  const res = await fetch(`${SUPA_URL}/rest/v1/rpc/${rpcName}`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

function startStaticServer() {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.json': 'application/json'
  };
  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const filePath = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const content = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': mime[ext] || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(content);
  });
  return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

async function cleanupTestData() {
  await sqlQuery(`
    DELETE FROM public.student_portal_links
     WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%');
    DELETE FROM public.lesson_report_history
     WHERE report_id IN (
       SELECT lr.id FROM public.lesson_reports lr
       JOIN public.contracts c ON c.id = lr.contract_id
       WHERE c.terms->>'course' LIKE 'TESTE DEV%'
          OR lr.internal_note LIKE '%TESTE DEV%'
     );
    DELETE FROM public.lesson_reports
     WHERE contract_id IN (SELECT id FROM public.contracts WHERE terms->>'course' LIKE 'TESTE DEV%')
        OR internal_note LIKE '%TESTE DEV%';
    DELETE FROM public.calendar_student_pauses
     WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
        OR reason LIKE '%TESTE DEV%';
    DELETE FROM public.calendar_blocks
     WHERE teacher_id IN (SELECT id FROM public.teachers WHERE name LIKE 'TESTE DEV%')
        OR reason LIKE '%TESTE DEV%';
    DELETE FROM public.calendar_lesson_history
     WHERE lesson_id IN (
       SELECT l.id FROM public.calendar_lessons l
       JOIN public.contracts c ON c.id = l.contract_id
       WHERE c.terms->>'course' LIKE 'TESTE DEV%'
     );
    DELETE FROM public.calendar_lessons
     WHERE contract_id IN (SELECT id FROM public.contracts WHERE terms->>'course' LIKE 'TESTE DEV%');
    DELETE FROM public.contracts
     WHERE terms->>'course' LIKE 'TESTE DEV%'
        OR student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
        OR student2_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%');
    DELETE FROM public.calendar_slots
     WHERE teacher_id IN (SELECT id FROM public.teachers WHERE name LIKE 'TESTE DEV%');
    DELETE FROM public.students WHERE full_name LIKE 'TESTE DEV%';
    DELETE FROM public.leads WHERE name LIKE 'TESTE DEV%';
    DELETE FROM public.teachers WHERE name LIKE 'TESTE DEV%';
  `);
}

function scanRecursive(obj, pathStr, findings, forbiddenKeys, forbiddenValues, uuidRe) {
  if (obj === null || obj === undefined) return;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => scanRecursive(item, `${pathStr}[${idx}]`, findings, forbiddenKeys, forbiddenValues, uuidRe));
    return;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      const kLower = k.toLowerCase();
      for (const fk of forbiddenKeys) {
        if (kLower === fk || kLower.includes(fk)) {
          findings.push(`Chave proibida encontrada em ${pathStr}.${k}`);
        }
      }
      scanRecursive(v, `${pathStr}.${k}`, findings, forbiddenKeys, forbiddenValues, uuidRe);
    }
    return;
  }
  const str = String(obj);
  const strLower = str.toLowerCase();
  for (const fv of forbiddenValues) {
    if (strLower.includes(fv.toLowerCase())) {
      findings.push(`Valor proibido "${fv}" encontrado em ${pathStr}: ${str.slice(0, 80)}`);
    }
  }
  if (uuidRe.test(str)) {
    findings.push(`UUID interno encontrado em ${pathStr}: ${str}`);
  }
}

const server = await startStaticServer();
let browser;
const results = [];
const recordResult = (name, status, detail = '') => {
  results.push({ name, status, detail });
  console.log(`${status === 'PASS' ? '✓' : '✗'} [${status}] ${name}${detail ? ` — ${detail}` : ''}`);
};

try {
  console.log(`Servidor local de testes v8.9.1 rodando em http://localhost:${PORT}`);
  await cleanupTestData();

  const adminSession = await getJwtForEmail(ADMIN_EMAIL);
  assert.ok(adminSession.access_token, 'JWT do admin deve ser gerado');

  // --- SETUP DADOS TESTE DEV ---
  const [tA] = await sqlQuery(`INSERT INTO public.teachers (school_id, name, active) VALUES ('${SCHOOL_ID}', 'TESTE DEV Prof Portal A', true) RETURNING id;`);
  const [tB] = await sqlQuery(`INSERT INTO public.teachers (school_id, name, active) VALUES ('${SCHOOL_ID}', 'TESTE DEV Prof Portal B', true) RETURNING id;`);

  const [leadDuo] = await sqlQuery(`INSERT INTO public.leads (school_id, name, status) VALUES ('${SCHOOL_ID}', 'TESTE DEV Lead Portal Duo', 'convertido') RETURNING id;`);
  const [leadNoAct] = await sqlQuery(`INSERT INTO public.leads (school_id, name, status) VALUES ('${SCHOOL_ID}', 'TESTE DEV Lead Sem Matricula', 'convertido') RETURNING id;`);

  const [stAna] = await sqlQuery(`
    INSERT INTO public.students (
      school_id, lead_id, full_name, cpf, phone, email, address, birth_date,
      is_minor, guardian_name, guardian_phone, guardian_email, calendar_teacher_id
    ) VALUES (
      '${SCHOOL_ID}', '${leadDuo.id}', 'TESTE DEV Aluna Portal Ana',
      '123.456.789-01', '11999990001', 'teste.dev.ana@example.com', 'Rua Secreta 123', '2000-05-10',
      true, 'TESTE DEV Responsavel Secreto', '11988887777', 'resp.secreto@example.com', '${tA.id}'
    ) RETURNING id;
  `);

  const [stBruno] = await sqlQuery(`
    INSERT INTO public.students (
      school_id, full_name, cpf, phone, email, calendar_teacher_id
    ) VALUES (
      '${SCHOOL_ID}', 'TESTE DEV Aluno Portal Bruno',
      '987.654.321-09', '11999990002', 'teste.dev.bruno@example.com', '${tA.id}'
    ) RETURNING id;
  `);

  const [stNoActive] = await sqlQuery(`
    INSERT INTO public.students (
      school_id, lead_id, full_name, phone, email, calendar_teacher_id
    ) VALUES (
      '${SCHOOL_ID}', '${leadNoAct.id}', 'TESTE DEV Aluno Sem Matricula',
      '11999990003', 'teste.dev.sem@example.com', '${tA.id}'
    ) RETURNING id;
  `);

  const [stTempDel] = await sqlQuery(`
    INSERT INTO public.students (
      school_id, full_name, calendar_teacher_id
    ) VALUES (
      '${SCHOOL_ID}', 'TESTE DEV Aluno Deletado', '${tA.id}'
    ) RETURNING id;
  `);

  const [cDuo] = await sqlQuery(`
    INSERT INTO public.contracts (school_id, lead_id, student_id, student2_id, kind, status, template_html, terms)
    VALUES (
      '${SCHOOL_ID}', '${leadDuo.id}', '${stAna.id}', '${stBruno.id}', 'dupla', 'signed', '<p>Contrato Duo</p>',
      '{"course": "TESTE DEV Inglês Portal", "lessons_count": 4, "teacher_id": "${tA.id}", "total_amount": 2400, "installments": 6, "installment_amount": 400}'
    ) RETURNING id;
  `);

  const [cClosed] = await sqlQuery(`
    INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, template_html, terms)
    VALUES (
      '${SCHOOL_ID}', '${leadNoAct.id}', '${stNoActive.id}', 'individual', 'closed', '<p>Contrato Encerrado</p>',
      '{"course": "TESTE DEV Espanhol Encerrado", "lessons_count": 2, "teacher_id": "${tA.id}"}'
    ) RETURNING id;
  `);

  // Datas relativas a hoje em America/Sao_Paulo
  const [datesRow] = await sqlQuery(`
    SELECT
      (now() AT TIME ZONE 'America/Sao_Paulo')::date AS today_sp,
      ((now() AT TIME ZONE 'America/Sao_Paulo')::date - 7) AS d_past1,
      ((now() AT TIME ZONE 'America/Sao_Paulo')::date - 3) AS d_past2,
      ((now() AT TIME ZONE 'America/Sao_Paulo')::date + 5) AS d_future1,
      ((now() AT TIME ZONE 'America/Sao_Paulo')::date + 10) AS d_future2,
      ((now() AT TIME ZONE 'America/Sao_Paulo')::date + 14) AS d_block1,
      ((now() AT TIME ZONE 'America/Sao_Paulo')::date + 18) AS d_block2,
      ((now() AT TIME ZONE 'America/Sao_Paulo')::date + 21) AS d_pause1,
      ((now() AT TIME ZONE 'America/Sao_Paulo')::date + 23) AS d_pause2;
  `);

  const [l1] = await sqlQuery(`
    INSERT INTO public.calendar_lessons (school_id, contract_id, teacher_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status)
    VALUES ('${SCHOOL_ID}', '${cDuo.id}', '${tA.id}', 1, '${datesRow.d_past1}', '${datesRow.d_past1}', '10:00:00', '10:00:00', 60, 'completed')
    RETURNING id;
  `);
  const [l2] = await sqlQuery(`
    INSERT INTO public.calendar_lessons (school_id, contract_id, teacher_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status)
    VALUES ('${SCHOOL_ID}', '${cDuo.id}', '${tA.id}', 2, '${datesRow.d_past2}', '${datesRow.d_past2}', '10:00:00', '10:00:00', 60, 'completed')
    RETURNING id;
  `);
  const [l3] = await sqlQuery(`
    INSERT INTO public.calendar_lessons (school_id, contract_id, teacher_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status)
    VALUES ('${SCHOOL_ID}', '${cDuo.id}', '${tA.id}', 3, '${datesRow.d_future1}', '${datesRow.d_future1}', '10:00:00', '10:00:00', 60, 'scheduled')
    RETURNING id;
  `);
  await sqlQuery(`
    INSERT INTO public.calendar_lessons (school_id, contract_id, teacher_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status)
    VALUES ('${SCHOOL_ID}', '${cDuo.id}', '${tA.id}', 4, NULL, '${datesRow.d_future2}', NULL, '10:00:00', 60, 'cancelled');
  `);

  const [lClosed] = await sqlQuery(`
    INSERT INTO public.calendar_lessons (school_id, contract_id, teacher_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status)
    VALUES ('${SCHOOL_ID}', '${cClosed.id}', '${tA.id}', 1, '${datesRow.d_past1}', '${datesRow.d_past1}', '15:00:00', '15:00:00', 60, 'completed')
    RETURNING id;
  `);

  // Reports: L1 visível ao aluno (com internal_note secreta!), L2 oculto ao aluno (visible_to_student=false)
  await sqlQuery(`
    SELECT public.lesson_report_upsert(
      '${l1.id}'::uuid,
      'Conteúdo compartilhado da dupla: Past Continuous e vocabulário de viagem.'::text,
      'Fazer páginas 12 e 13 do workbook.'::text,
      '${datesRow.d_future1}'::date,
      'Excelente evolução na conversação!'::text,
      'SEGREDO INTERNO TESTE DEV NAO VAZAR'::text,
      '[{"title": "Material Extra", "url": "https://example.com/aula1"}]'::jsonb,
      true
    );
    SELECT public.lesson_report_upsert(
      '${l2.id}'::uuid,
      'CONTEUDO OCULTO NAO DEVE APARECER NO PORTAL'::text,
      'LICAO OCULTA NAO DEVE APARECER'::text,
      '${datesRow.d_past1}'::date,
      NULL::text,
      'SEGREDO INTERNO TESTE DEV L2'::text,
      '[]'::jsonb,
      false
    );
    SELECT public.lesson_report_upsert(
      '${lClosed.id}'::uuid,
      'Histórico preservado da matrícula encerrada.'::text,
      'Revisão final do módulo.'::text,
      '${datesRow.d_past2}'::date,
      'Parabéns pela conclusão!'::text,
      'SEGREDO INTERNO TESTE DEV ENCERRADA'::text,
      '[]'::jsonb,
      true
    );
  `);

  // Bloqueios e Pausa com motivos privados (devem virar rótulos genéricos!)
  await sqlQuery(`
    INSERT INTO public.calendar_blocks (school_id, teacher_id, start_date, end_date, reason)
    VALUES
      ('${SCHOOL_ID}', '${tA.id}', '${datesRow.d_block1}', '${datesRow.d_block1}', 'TESTE DEV Consulta medica privada do prof'),
      ('${SCHOOL_ID}', NULL, '${datesRow.d_block2}', '${datesRow.d_block2}', 'TESTE DEV Recesso escolar de fim de ano');
    INSERT INTO public.calendar_student_pauses (school_id, student_id, contract_id, teacher_id, start_date, end_date, reason)
    VALUES ('${SCHOOL_ID}', '${stAna.id}', '${cDuo.id}', '${tA.id}', '${datesRow.d_pause1}', '${datesRow.d_pause2}', 'TESTE DEV Cirurgia particular secreta');
  `);

  // ============================================================================
  // TESTE 1: Critério 1 — Criação de link + Teste de Vazamento Recursivo (OBRIGATÓRIO)
  // ============================================================================
  const createAna = await callAuthRpc('student_portal_get_or_create', { p_school: SCHOOL_ID, p_student: stAna.id }, adminSession.access_token);
  assert.equal(createAna.status, 200, 'student_portal_get_or_create deve retornar 200');
  assert.match(createAna.data.token, /^[0-9a-f]{64}$/, 'Token deve ter 64 caracteres hex gerados no banco');
  const tokenAna = createAna.data.token;

  // Chamar de novo deve devolver o mesmo token (1 ativo por aluno)
  const getAgainAna = await callAuthRpc('student_portal_get_or_create', { p_school: SCHOOL_ID, p_student: stAna.id }, adminSession.access_token);
  assert.equal(getAgainAna.data.token, tokenAna, 'Chamada repetida deve retornar o mesmo token ativo');

  const viewAna = await callAnonRpc('student_portal_view', { p_token: tokenAna });
  assert.equal(viewAna.status, 200, 'student_portal_view deve retornar 200 via anon');
  assert.equal(viewAna.data.available, true, 'Portal da Ana deve estar disponível');

  const forbiddenKeys = [
    'cpf', 'phone', 'email', 'address', 'birth', 'guardian', 'value', 'price',
    'amount', 'installment', 'contract_id', 'student_id', 'lesson_id', 'internal_note',
    'teacher_id', 'school_id', 'token_hash'
  ];
  const forbiddenValues = [
    '123.456.789-01', '12345678901', '11999990001', 'teste.dev.ana@example.com',
    'Rua Secreta', '2000-05-10', 'Responsavel Secreto', '11988887777', 'resp.secreto@example.com',
    '2400', 'SEGREDO INTERNO', 'Bruno', 'Sem Matricula', 'Deletado',
    'Consulta medica privada', 'Cirurgia particular', 'CONTEUDO OCULTO', 'LICAO OCULTA', 'Cancelada'
  ];
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const leakFindings = [];
  scanRecursive(viewAna.data, 'root', leakFindings, forbiddenKeys, forbiddenValues, uuidRe);
  assert.equal(leakFindings.length, 0, `Vazamento detectado no JSON do portal: ${leakFindings.join(' | ')}`);

  // Verifica campos positivos obrigatórios
  assert.equal(viewAna.data.student.modality, 'Aula em dupla');
  assert.equal(viewAna.data.teacher.name, 'TESTE DEV Prof Portal A');
  assert.equal(viewAna.data.course, 'TESTE DEV Inglês Portal');
  assert.deepEqual(viewAna.data.progress, { completed: 2, remaining: 2, total: 4 });
  assert.equal(viewAna.data.lessons.length, 3, 'Aula cancelada nao deve aparecer (3 de 4)');
  assert.equal(viewAna.data.reports.length, 1, 'Apenas report visible_to_student=true deve aparecer');
  assert.equal(viewAna.data.homework.length, 1);
  const closedLabels = viewAna.data.closed_days.map((c) => c.label);
  assert.ok(closedLabels.includes('Sem aula'), 'Motivo privado de bloqueio deve virar "Sem aula"');
  assert.ok(closedLabels.includes('Recesso'), 'Bloqueio de recesso deve ter rotulo "Recesso"');
  assert.ok(closedLabels.includes('Pausa'), 'Pausa do aluno deve ter rotulo "Pausa"');

  // Verifica telemetria (VOLATILE UPDATE funcionou sem quebrar leitura)
  const [linkStats] = await sqlQuery(`SELECT view_count, last_viewed_at FROM public.student_portal_links WHERE student_id = '${stAna.id}' AND revoked_at IS NULL;`);
  assert.equal(Number(linkStats.view_count), 1, 'view_count deve ter sido incrementado para 1');
  assert.ok(linkStats.last_viewed_at, 'last_viewed_at deve ter sido preenchido');
  recordResult('Critério 1: Teste de vazamento recursivo + campos públicos + telemetria VOLATILE', 'PASS', '0 chaves/valores proibidos, 0 UUIDs, 0 dados sensíveis, view_count=1');

  // ============================================================================
  // TESTE 2: Dupla — Links independentes, sem nome do parceiro, mesmo Class Report
  // ============================================================================
  const createBruno = await callAuthRpc('student_portal_get_or_create', { p_school: SCHOOL_ID, p_student: stBruno.id }, adminSession.access_token);
  const tokenBruno = createBruno.data.token;
  assert.notEqual(tokenBruno, tokenAna, 'Integrantes da dupla devem ter tokens distintos');

  const viewBruno = await callAnonRpc('student_portal_view', { p_token: tokenBruno });
  assert.equal(viewBruno.data.available, true);
  const brunoFindings = [];
  scanRecursive(viewBruno.data, 'root', brunoFindings, forbiddenKeys, ['Ana', 'SEGREDO INTERNO', '123.456.789-01', '987.654.321-09'], uuidRe);
  assert.equal(brunoFindings.length, 0, `Vazamento no portal do Bruno: ${brunoFindings.join(' | ')}`);
  assert.equal(viewBruno.data.reports[0].content, viewAna.data.reports[0].content, 'Report da dupla deve ser o mesmo para os dois');
  assert.ok(viewBruno.data.closed_days.some((c) => c.label === 'Pausa'), 'Pausa da dupla aparece como "Pausa" sem vazar nome');
  recordResult('Caso de borda: Dupla (links próprios, sem nome do parceiro, mesmo report)', 'PASS');

  // ============================================================================
  // TESTE 3: Critério 2 — Token inválido, aleatório, revogado ou malformado -> {available: false}
  // ============================================================================
  const badMalformed = await callAnonRpc('student_portal_view', { p_token: 'nao-e-hex-valido' });
  const badRandom = await callAnonRpc('student_portal_view', { p_token: 'a'.repeat(64) });
  assert.deepEqual(badMalformed.data, { available: false });
  assert.deepEqual(badRandom.data, { available: false });
  recordResult('Critério 2: Token malformado ou aleatório retorna {available: false}', 'PASS');

  // ============================================================================
  // TESTE 4: Critério 3 — Anon bloqueado via REST nas 3 tabelas sensíveis
  // ============================================================================
  for (const tbl of ['student_portal_links', 'lesson_reports', 'lesson_report_history']) {
    const r = await fetch(`${SUPA_URL}/rest/v1/${tbl}?select=*&limit=5`, {
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` }
    });
    const body = await r.json().catch(() => null);
    const blocked = !r.ok || (Array.isArray(body) && body.length === 0);
    assert.ok(blocked, `Anon não pode ler ${tbl} (status=${r.status})`);
  }
  const policies = await sqlQuery(`SELECT tablename, policyname FROM pg_policies WHERE tablename IN ('student_portal_links', 'lesson_reports', 'lesson_report_history');`);
  assert.equal(policies.length, 0, 'Nao deve haver politicas RLS abertas para anon ou authenticated nas 3 tabelas');
  recordResult('Critério 3: Anon bloqueado via REST em student_portal_links, lesson_reports e lesson_report_history (0 políticas)', 'PASS');

  // ============================================================================
  // TESTE 5: Critério 5 — Toggle ocultar contagem + Regenerar (invalida na hora) + Revogar
  // ============================================================================
  const hideRes = await callAuthRpc('student_portal_settings', { p_school: SCHOOL_ID, p_student: stAna.id, p_show_lesson_count: false }, adminSession.access_token);
  assert.equal(hideRes.data.show_lesson_count, false);
  const viewHidden = await callAnonRpc('student_portal_view', { p_token: tokenAna });
  assert.equal(viewHidden.data.progress, null, 'progress deve ser null quando show_lesson_count=false');
  assert.equal(viewHidden.data.lessons.every((l) => !('lesson_number' in l)), true, 'lesson_number deve ser omitido nas aulas');
  assert.equal(viewHidden.data.reports.every((r) => !('lesson_number' in r)), true, 'lesson_number deve ser omitido nos reports');

  await callAuthRpc('student_portal_settings', { p_school: SCHOOL_ID, p_student: stAna.id, p_show_lesson_count: true }, adminSession.access_token);

  const regenRes = await callAuthRpc('student_portal_regenerate', { p_school: SCHOOL_ID, p_student: stAna.id }, adminSession.access_token);
  const newTokenAna = regenRes.data.token;
  assert.notEqual(newTokenAna, tokenAna, 'Regenerate deve gerar token diferente');
  const oldAfterRegen = await callAnonRpc('student_portal_view', { p_token: tokenAna });
  assert.deepEqual(oldAfterRegen.data, { available: false }, 'Link antigo deve parar na hora apos regenerar');
  const newAfterRegen = await callAnonRpc('student_portal_view', { p_token: newTokenAna });
  assert.equal(newAfterRegen.data.available, true, 'Novo link deve abrir imediatamente');

  // Testa revogar no link do Bruno
  const revBruno = await callAuthRpc('student_portal_revoke', { p_school: SCHOOL_ID, p_student: stBruno.id }, adminSession.access_token);
  assert.equal(revBruno.data.active, false);
  const brunoAfterRevoke = await callAnonRpc('student_portal_view', { p_token: tokenBruno });
  assert.deepEqual(brunoAfterRevoke.data, { available: false }, 'Link revogado deve retornar {available: false}');
  recordResult('Critério 5: Ocultar número de aulas + Regenerar invalida na hora + Revogar desativa na hora', 'PASS');

  // ============================================================================
  // TESTE 6: Casos de borda — Sem matrícula ativa, Professor trocado, Aluno excluído (CASCADE)
  // ============================================================================
  const linkNoAct = await callAuthRpc('student_portal_get_or_create', { p_school: SCHOOL_ID, p_student: stNoActive.id }, adminSession.access_token);
  const tokenNoAct = linkNoAct.data.token;
  const viewNoAct = await callAnonRpc('student_portal_view', { p_token: tokenNoAct });
  assert.equal(viewNoAct.data.available, true, 'Aluno sem matricula ativa ainda abre o portal');
  assert.equal(viewNoAct.data.reports.length, 1, 'Historico de reports permanece visivel');

  // Professor trocado
  await sqlQuery(`UPDATE public.students SET calendar_teacher_id = '${tB.id}' WHERE id = '${stAna.id}';`);
  const viewSwitched = await callAnonRpc('student_portal_view', { p_token: newTokenAna });
  assert.equal(viewSwitched.data.available, true);
  assert.equal(viewSwitched.data.teacher.name, 'TESTE DEV Prof Portal B', 'Link deve mostrar o novo professor automaticamente');
  await sqlQuery(`UPDATE public.students SET calendar_teacher_id = '${tA.id}' WHERE id = '${stAna.id}';`);

  // Aluno excluído -> link morre em cascata
  const linkDel = await callAuthRpc('student_portal_get_or_create', { p_school: SCHOOL_ID, p_student: stTempDel.id }, adminSession.access_token);
  const tokenDel = linkDel.data.token;
  await sqlQuery(`DELETE FROM public.students WHERE id = '${stTempDel.id}';`);
  const viewDel = await callAnonRpc('student_portal_view', { p_token: tokenDel });
  assert.deepEqual(viewDel.data, { available: false }, 'Aluno excluido deve invalidar link via ON DELETE CASCADE');
  recordResult('Casos de borda: Sem matrícula ativa, troca de professor e exclusão de aluno (CASCADE)', 'PASS');

  // ============================================================================
  // TESTE 6B: Isolamento docente nas RPCs do portal (Prof Ana nao gerencia link de aluno de outro prof)
  // ============================================================================
  const profAnaSession = await getJwtForEmail('anacarolinecampanella@gmail.com');
  const blockedPortal = await callAuthRpc('student_portal_get_or_create', { p_school: SCHOOL_ID, p_student: stAna.id }, profAnaSession.access_token);
  assert.equal(blockedPortal.ok, false, 'Outro professor nao pode gerar/ler link de aluno que nao e dele');
  assert.ok(String(blockedPortal.data?.message || '').includes('Acesso negado'), 'Mensagem deve indicar Acesso negado');
  recordResult('Segurança: Isolamento docente nas RPCs do portal (professor B bloqueado em aluno do professor A)', 'PASS', blockedPortal.data?.message);

  // ============================================================================
  // TESTE 7: Critério 4 — Página pública #portal/<token> em 360px + Auditoria de Rede + Tema Escuro + 0 Erros
  // ============================================================================
  browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    protocolTimeout: 120000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu']
  });

  const anonPage = await browser.newPage();
  await anonPage.setViewport({ width: 360, height: 800 });
  const anonConsoleErrors = [];
  const anonConsoleAll = [];
  const supabaseRequests = [];

  anonPage.on('console', (msg) => {
    const txt = msg.text();
    anonConsoleAll.push(txt);
    if (msg.type() === 'error') {
      if (!txt.includes('favicon')) anonConsoleErrors.push(txt);
    }
  });
  anonPage.on('pageerror', (err) => anonConsoleErrors.push(String(err)));
  anonPage.on('request', (req) => {
    const url = req.url();
    if (url.includes('supabase.co')) {
      supabaseRequests.push({ method: req.method(), url });
    }
  });

  await anonPage.goto(`http://localhost:${PORT}/#portal/${newTokenAna}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await anonPage.waitForSelector('.sp-page', { timeout: 25000 });
      break;
    } catch (e) {
      if (attempt === 2) {
        const htmlSnippet = await anonPage.evaluate(() => document.getElementById('app')?.innerHTML?.slice(0, 300));
        console.error('Portal debug:', htmlSnippet, 'errors:', anonConsoleErrors);
        throw e;
      }
      await anonPage.reload({ waitUntil: 'domcontentloaded' });
    }
  }
  await new Promise((r) => setTimeout(r, 800));

  // Auditoria de rede: SOMENTE student_portal_view pode ser chamado no Supabase!
  assert.ok(supabaseRequests.length >= 1, 'Deve chamar student_portal_view');
  const forbiddenRequests = supabaseRequests.filter((r) => !r.url.includes('/rest/v1/rpc/student_portal_view'));
  assert.equal(forbiddenRequests.length, 0, `Chamadas indevidas detectadas na rede: ${JSON.stringify(forbiddenRequests)}`);

  // Painel admin NÃO pode existir no DOM
  const hasAdminShell = await anonPage.evaluate(() => !!document.querySelector('.sidebar, .shell, #loginForm'));
  assert.equal(hasAdminShell, false, 'Painel admin ou login nao pode ser carregado no portal publico');

  // Layout 360px sem overflow horizontal
  const overflow360 = await anonPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow360, false, 'Pagina publica nao pode ter scroll horizontal em 360px');

  const pageText = await anonPage.evaluate(() => document.body.innerText);
  assert.ok(pageText.includes('Olá, TESTE!'), 'Saudacao com primeiro nome deve aparecer');
  assert.ok(pageText.includes('Aula em dupla'), 'Badge Aula em dupla deve aparecer');
  assert.ok(pageText.includes('2 concluídas · 2 restantes'), 'Progresso deve aparecer');
  assert.ok(pageText.includes('Última atualização:'), 'Rodape deve mostrar Ultima atualizacao');
  assert.ok(pageText.includes('Este link é pessoal. Não compartilhe.'), 'Aviso de privacidade no rodape');
  assert.ok(!pageText.includes('Bruno'), 'Nome do parceiro nunca aparece na UI');
  assert.ok(!pageText.includes('SEGREDO INTERNO'), 'Nota interna nunca aparece na UI');

  await anonPage.screenshot({ path: path.join(ARTIFACT_DIR, 'v891_portal_mobile_360.png') });

  // Navega para aba Class Reports
  await anonPage.click('[data-sp-tab="reports"]');
  await anonPage.waitForSelector('.sp-report-card');
  const repText = await anonPage.$eval('.sp-main', (el) => el.innerText);
  assert.ok(/O que vimos/i.test(repText) && repText.includes('Past Continuous'));
  assert.ok(/Recado do professor/i.test(repText) && repText.includes('Excelente evolução'));
  assert.ok(repText.includes('Material Extra'));
  await anonPage.screenshot({ path: path.join(ARTIFACT_DIR, 'v891_portal_reports_360.png') });

  // Navega para aba Lição de casa
  await anonPage.click('[data-sp-tab="homework"]');
  await anonPage.waitForSelector('.sp-hw-item');
  const hwText = await anonPage.$eval('.sp-main', (el) => el.innerText);
  assert.ok(hwText.includes('Para ') && hwText.includes('workbook'));

  // Tema escuro no portal público
  await anonPage.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await anonPage.click('[data-sp-tab="calendar"]');
  await anonPage.waitForSelector('.sp-month-grid');
  await anonPage.screenshot({ path: path.join(ARTIFACT_DIR, 'v891_portal_dark_theme.png') });

  async function checkPortalSameTab(url, selector) {
    await anonPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await anonPage.waitForSelector(selector, { timeout: 15000 });
        break;
      } catch (e) {
        if (attempt === 2) throw e;
        await anonPage.reload({ waitUntil: 'domcontentloaded' });
      }
    }
    return await anonPage.$eval(selector === '.sp-page' ? '.sp-main' : '.sp-unavailable-card', (el) => el.innerText);
  }

  // Testa aluno sem matrícula ativa ("Sem aulas futuras")
  const noActText = await checkPortalSameTab(`http://localhost:${PORT}/?p=noact#portal/${tokenNoAct}`, '.sp-page');
  assert.ok(noActText.includes('Sem aulas futuras'), 'Aluno sem matricula ativa deve exibir "Sem aulas futuras"');

  // Testa link revogado ("Link indisponível. Peça um novo ao seu professor.")
  const revText = await checkPortalSameTab(`http://localhost:${PORT}/?p=rev#portal/${tokenBruno}`, '.sp-unavailable-card h1');
  assert.ok(revText.includes('Link indisponível. Peça um novo ao seu professor.'));

  // Confirma que token NUNCA foi logado no console e 0 erros
  assert.equal(anonConsoleErrors.length, 0, `Erros no console do portal publico: ${anonConsoleErrors.join(' | ')}`);
  assert.equal(anonConsoleAll.some((l) => l.includes(newTokenAna) || l.includes(tokenNoAct)), false, 'Token nunca pode aparecer no console');
  recordResult('Critério 4: Página pública #portal/<token> (360px, rede limpa, tema escuro, revogado, sem matrícula, 0 erros)', 'PASS', `Apenas ${supabaseRequests.length} request(s) para student_portal_view`);

  // ============================================================================
  // TESTE 8: Tela da Equipe — Modal "Link do aluno" (Painel Lateral + Perfil) + Flag ON/OFF
  // ============================================================================
  const adminPage = anonPage;
  await adminPage.setViewport({ width: 1366, height: 850 });
  const adminErrors = [];
  adminPage.on('console', (m) => {
    if (m.type() === 'error') {
      const t = m.text();
      if (!t.includes('favicon')) adminErrors.push(t);
    }
  });
  adminPage.on('pageerror', (e) => adminErrors.push(String(e)));

  try {
    await adminPage.goto(`http://localhost:${PORT}/${adminSession.authHash}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  } catch (err) {
    if (!err.message?.includes('ERR_ABORTED')) throw err;
  }
  let appReady = false;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await adminPage.waitForSelector('#app .shell', { timeout: 12000 });
      appReady = true;
      break;
    } catch (e) {
      if (attempt === 4) throw e;
      await adminPage.reload({ waitUntil: 'domcontentloaded' });
    }
  }
  assert.ok(appReady, 'Aplicação admin deve iniciar com sucesso');

  // Abre o perfil do aluno diretamente via calendar.openStudent
  await adminPage.evaluate(async (studentId) => {
    localStorage.setItem('campanella:cal:v9', 'true');
    await window.campanellaTest.calendar.load();
    await window.campanellaTest.calendar.openStudent(studentId, true);
  }, stAna.id);
  await adminPage.waitForSelector('[data-action="calOpenStudentPortalModal"]', { timeout: 15000 });

  // Abre modal Link do aluno a partir do Perfil do Aluno
  await adminPage.click('[data-action="calOpenStudentPortalModal"]');
  await adminPage.waitForSelector('#splPortalUrlInput', { timeout: 15000 });

  const modalContent = await adminPage.$eval('#modal-body', (el) => el.textContent);
  assert.ok(modalContent.includes('Copiar link'), 'Modal deve ter botao Copiar link');
  assert.ok(modalContent.includes('Abrir'), 'Modal deve ter botao Abrir');
  assert.ok(modalContent.includes('Mostrar número de aulas'), 'Modal deve ter interruptor Mostrar numero de aulas');
  assert.ok(modalContent.includes('Gerar novo link'), 'Modal deve ter Gerar novo link');
  assert.ok(modalContent.includes('Desativar link'), 'Modal deve ter Desativar link');
  assert.ok(modalContent.includes('Envie este link ao aluno pelo seu canal habitual. O sistema não envia mensagens.'), 'Modal deve exibir aviso de nao envio');
  const modalHtml = await adminPage.$eval('#modal-body', (el) => el.innerHTML);
  assert.ok(!/whatsapp|wa\.me|mailto:/i.test(modalHtml), 'Modal Link do aluno NAO pode ter botao de WhatsApp ou e-mail');

  await adminPage.screenshot({ path: path.join(ARTIFACT_DIR, 'v891_team_modal_desktop.png') });
  await adminPage.click('#modal .close');

  // Verifica painel lateral na Agenda com flag ON
  await adminPage.evaluate(async (studentId) => {
    window.campanellaTest.ui.page = 'calendar';
    await window.campanellaTest.calendar.v9.setStudentMode(studentId, { mode: 'month' });
    window.campanellaTest.render();
  }, stAna.id);
  await adminPage.waitForSelector('.cc-student-drawer [data-action="calOpenStudentPortalModal"]', { timeout: 15000 });
  recordResult('Tela da equipe: Botão "Link do aluno" no Painel Lateral e Perfil + Modal sem WhatsApp/e-mail', 'PASS');

  // Verifica flag OFF (calendário clássico intacto com botão "Experimentar novo calendário")
  await adminPage.evaluate(() => {
    localStorage.setItem('campanella:cal:v9', 'false');
    window.campanellaTest.calendar.action('calSwitchToClassic');
  });
  await adminPage.waitForSelector('[data-action="calSwitchToV9"]', { timeout: 15000 });
  const isClassicOff = await adminPage.evaluate(() => !!document.querySelector('[data-action="calSwitchToV9"]') && !document.querySelector('.cc-v9-grid'));
  assert.ok(isClassicOff, 'Calendário clássico deve funcionar normalmente com a flag desligada');
  assert.equal(adminErrors.length, 0, `Erros no console do painel equipe: ${adminErrors.join(' | ')}`);
  recordResult('Regressão: Calendário novo (flag ON) e clássico (flag OFF) com 0 erros de console', 'PASS');

  console.log('\n========================================');
  console.log('TODOS OS TESTES DA FASE 5 (v8.9.1) PASSARAM!');
  console.log('========================================');
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
  console.log('\n--- Limpando dados TESTE DEV ---');
  await cleanupTestData();

  const tablesCheck = [
    ['teachers', "name LIKE 'TESTE DEV%'"],
    ['students', "full_name LIKE 'TESTE DEV%'"],
    ['leads', "name LIKE 'TESTE DEV%'"],
    ['contracts', "terms->>'course' LIKE 'TESTE DEV%'"],
    ['calendar_blocks', "reason LIKE '%TESTE DEV%'"],
    ['calendar_student_pauses', "reason LIKE '%TESTE DEV%'"],
    ['lesson_reports', "internal_note LIKE '%TESTE DEV%'"],
    ['lesson_report_history', "internal_note LIKE '%TESTE DEV%'"],
    ['student_portal_links', "student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')"]
  ];
  console.log('--- Verificação de resíduos (todas as tabelas) ---');
  for (const [tbl, cond] of tablesCheck) {
    const [r] = await sqlQuery(`SELECT count(*)::int AS c FROM public.${tbl} WHERE ${cond};`);
    console.log(`  ${tbl}: ${r.c}`);
    if (r.c !== 0) {
      throw new Error(`Resíduo encontrado em ${tbl}: ${r.c}`);
    }
  }
  console.log('✓ 0 resíduos confirmados em todas as tabelas.');
}
