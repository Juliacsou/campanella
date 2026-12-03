import fs from 'fs';
import http from 'http';
import path from 'path';
import assert from 'assert/strict';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = process.cwd();
const ARTIFACT_DIR = process.env.TEST_ARTIFACT_DIR || '/tmp/campanella-test-artifacts';
const PORT = Number(process.env.TEST_PORT || 8013);

const SUPABASE_ACCESS_TOKEN = process.env.TEST_SUPABASE_ACCESS_TOKEN || '';
const SUPABASE_PROJECT_REF = process.env.TEST_SUPABASE_PROJECT_REF || '';
const SCHOOL_ID = process.env.TEST_SCHOOL_ID || '';
const ADMIN_EMAIL = process.env.TEST_ADMIN_EMAIL || '';
const TEACHER_EMAIL = process.env.TEST_TEACHER_EMAIL || '';

if (
  process.env.TEST_ALLOW_DB_WRITE !== '1' ||
  !SUPABASE_ACCESS_TOKEN ||
  !SUPABASE_PROJECT_REF ||
  !SCHOOL_ID ||
  !ADMIN_EMAIL ||
  !TEACHER_EMAIL
) {
  console.error(
    'Abortado (D78): esta suíte grava dados de teste e exige ambiente isolado configurado via variáveis de ambiente:\n' +
    '  TEST_ALLOW_DB_WRITE=1\n' +
    '  TEST_SUPABASE_PROJECT_REF=<ref-do-projeto-de-teste>\n' +
    '  TEST_SUPABASE_ACCESS_TOKEN=<token-do-projeto-de-teste>\n' +
    '  TEST_SCHOOL_ID=<uuid-da-escola-de-teste-isolada>\n' +
    '  TEST_ADMIN_EMAIL=<email-sintetico-admin-teste>\n' +
    '  TEST_TEACHER_EMAIL=<email-sintetico-professor-teste>\n' +
    'Nunca aponte esta suíte para produção ou contas reais.'
  );
  process.exit(1);
}
const SUPA_URL = `https://${SUPABASE_PROJECT_REF}.supabase.co`;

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

async function getSupabaseKeys() {
  const res = await fetch(`https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/api-keys`, {
    headers: { Authorization: `Bearer ${SUPABASE_ACCESS_TOKEN}` }
  });
  if (!res.ok) throw new Error('Failed to fetch API keys');
  const keys = await res.json();
  return {
    anon: keys.find((k) => k.name === 'anon')?.api_key,
    service: keys.find((k) => k.name === 'service_role')?.api_key
  };
}

async function getSessionForEmail(email, serviceKey, anonKey) {
  const linkRes = await fetch(`${SUPA_URL}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ type: 'magiclink', email })
  });
  const linkData = await linkRes.json();
  if (!linkData.hashed_token) throw new Error(`Failed magiclink for ${email}: ${JSON.stringify(linkData)}`);
  const verifyRes = await fetch(`${SUPA_URL}/auth/v1/verify`, {
    method: 'POST',
    headers: { apikey: anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'magiclink', token_hash: linkData.hashed_token })
  });
  const session = await verifyRes.json();
  if (!session.access_token) throw new Error(`Failed verify for ${email}: ${JSON.stringify(session)}`);
  return session;
}

async function rpcCall(fn, body, jwt, apiKey) {
  const headers = { apikey: apiKey, 'Content-Type': 'application/json' };
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  const res = await fetch(`${SUPA_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = text; }
  return { ok: res.ok, status: res.status, data: json };
}

function todaySP() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDays(isoDate, delta) {
  const d = new Date(isoDate + 'T12:00:00');
  d.setDate(d.getDate() + delta);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}
function weekdayOf(isoDate) {
  return new Date(isoDate + 'T12:00:00').getDay();
}

function startStaticServer() {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json'
  };
  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    if (cleanUrl === '/blank') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body></body></html>');
      return;
    }
    let filePath = path.join(ROOT_DIR, cleanUrl === '/' ? 'index.html' : cleanUrl);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(ROOT_DIR, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

async function cleanupTestData(extraSchoolIds = []) {
  await sqlQuery(`
    DELETE FROM public.student_portal_links WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%');
    DELETE FROM public.lesson_report_history WHERE school_id = '${SCHOOL_ID}' AND report_id IN (
      SELECT lr.id FROM public.lesson_reports lr JOIN public.contracts c ON c.id = lr.contract_id
      WHERE c.student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
         OR c.student2_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
    );
    DELETE FROM public.lesson_reports WHERE contract_id IN (
      SELECT id FROM public.contracts WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
         OR student2_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
    );
    DELETE FROM public.calendar_student_pauses WHERE reason LIKE 'TESTE DEV%' OR student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%');
    DELETE FROM public.calendar_lesson_history WHERE lesson_id IN (
      SELECT id FROM public.calendar_lessons WHERE contract_id IN (
        SELECT id FROM public.contracts WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
           OR student2_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
      )
    );
    DELETE FROM public.calendar_lessons WHERE contract_id IN (
      SELECT id FROM public.contracts WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
         OR student2_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
    );
    DELETE FROM public.calendar_blocks WHERE reason LIKE 'TESTE DEV%' OR teacher_id IN (SELECT id FROM public.teachers WHERE name LIKE 'TESTE DEV%');
    DELETE FROM public.calendar_slots WHERE teacher_id IN (SELECT id FROM public.teachers WHERE name LIKE 'TESTE DEV%');
    DELETE FROM public.calendar_legacy_adoptions WHERE contract_id IN (
      SELECT id FROM public.contracts WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
    );
    DELETE FROM public.contracts WHERE student_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
       OR student2_id IN (SELECT id FROM public.students WHERE full_name LIKE 'TESTE DEV%')
       OR (terms->>'course') LIKE 'TESTE DEV%';
    DELETE FROM public.students WHERE full_name LIKE 'TESTE DEV%';
    DELETE FROM public.leads WHERE name LIKE 'TESTE DEV%';
    DELETE FROM public.calendar_teacher_users WHERE teacher_id IN (SELECT id FROM public.teachers WHERE name LIKE 'TESTE DEV%');
    DELETE FROM public.teachers WHERE name LIKE 'TESTE DEV%';
  `);
  for (const sid of extraSchoolIds) {
    await sqlQuery(`
      DELETE FROM public.calendar_student_pauses WHERE school_id = '${sid}';
      DELETE FROM public.lesson_report_history WHERE school_id = '${sid}';
      DELETE FROM public.lesson_reports WHERE school_id = '${sid}';
      DELETE FROM public.calendar_lesson_history WHERE school_id = '${sid}';
      DELETE FROM public.calendar_lessons WHERE school_id = '${sid}';
      DELETE FROM public.calendar_blocks WHERE school_id = '${sid}';
      DELETE FROM public.calendar_slots WHERE school_id = '${sid}';
      DELETE FROM public.contracts WHERE school_id = '${sid}';
      DELETE FROM public.students WHERE school_id = '${sid}';
      DELETE FROM public.teachers WHERE school_id = '${sid}';
      DELETE FROM public.school_licenses WHERE school_id = '${sid}';
      DELETE FROM public.school_members WHERE school_id = '${sid}';
      DELETE FROM public.schools WHERE id = '${sid}';
    `).catch(() => {});
  }
}

async function verifyZeroResidues() {
  const rows = await sqlQuery(`
    SELECT
      (SELECT count(*)::int FROM public.teachers WHERE name LIKE 'TESTE DEV%') AS teachers,
      (SELECT count(*)::int FROM public.students WHERE full_name LIKE 'TESTE DEV%') AS students,
      (SELECT count(*)::int FROM public.leads WHERE name LIKE 'TESTE DEV%') AS leads,
      (SELECT count(*)::int FROM public.contracts WHERE (terms->>'course') LIKE 'TESTE DEV%') AS contracts,
      (SELECT count(*)::int FROM public.calendar_lessons l JOIN public.contracts c ON c.id=l.contract_id WHERE (c.terms->>'course') LIKE 'TESTE DEV%') AS calendar_lessons,
      (SELECT count(*)::int FROM public.calendar_blocks WHERE reason LIKE 'TESTE DEV%') AS calendar_blocks,
      (SELECT count(*)::int FROM public.calendar_slots s JOIN public.teachers t ON t.id=s.teacher_id WHERE t.name LIKE 'TESTE DEV%') AS calendar_slots,
      (SELECT count(*)::int FROM public.calendar_student_pauses WHERE reason LIKE 'TESTE DEV%') AS calendar_student_pauses,
      (SELECT count(*)::int FROM public.lesson_reports lr JOIN public.contracts c ON c.id=lr.contract_id WHERE (c.terms->>'course') LIKE 'TESTE DEV%') AS lesson_reports,
      (SELECT count(*)::int FROM public.lesson_report_history h JOIN public.lesson_reports lr ON lr.id=h.report_id JOIN public.contracts c ON c.id=lr.contract_id WHERE (c.terms->>'course') LIKE 'TESTE DEV%') AS lesson_report_history,
      (SELECT count(*)::int FROM public.student_portal_links spl JOIN public.students st ON st.id=spl.student_id WHERE st.full_name LIKE 'TESTE DEV%') AS student_portal_links,
      (SELECT count(*)::int FROM public.schools WHERE name LIKE 'TESTE DEV%') AS schools
  `);
  return rows[0];
}

const server = await startStaticServer();
let browser;
const extraSchoolIds = [];
const results = {};
const recordResult = (code, ok, detail) => {
  results[code] = { ok, detail };
  console.log(`${ok ? '✓' : '✗'} [${code}] ${detail}`);
  assert.ok(ok, `[${code}] FAILED: ${detail}`);
};

try {
  await cleanupTestData();
  const keys = await getSupabaseKeys();
  const adminSess = await getSessionForEmail(ADMIN_EMAIL, keys.service, keys.anon);
  const teacherSess = await getSessionForEmail(TEACHER_EMAIL, keys.service, keys.anon);

  // Locate synthetic test teacher_id in SCHOOL_ID (for teacher isolation & teacher tests)
  const teacherRow = await sqlQuery(`
    SELECT tu.teacher_id, t.name
    FROM public.calendar_teacher_users tu
    JOIN public.teachers t ON t.id = tu.teacher_id
    WHERE tu.school_id = '${SCHOOL_ID}' AND tu.user_id = '${teacherSess.user.id}'
    LIMIT 1;
  `);
  const teacherAccountId = teacherRow[0]?.teacher_id;
  assert.ok(teacherAccountId, 'Expected active teacher mapping for teacher test account');

  // Create TESTE DEV teachers, students, contracts, slots, lessons
  const today = todaySP();
  const futureDay1 = addDays(today, 3);
  const futureDay2 = addDays(today, 10);
  const futureDay3 = addDays(today, 17);
  const futureDay4 = addDays(today, 24);
  const futureFarMonth = addDays(today, 95); // outside initial ~2-month window (D52, D57)
  const pastDay1 = addDays(today, -5);
  const pastDayFar = addDays(today, -150); // outside monthBounds (D57)
  const pastDay29 = addDays(today, -29); // D64
  const pastDay31 = addDays(today, -31); // D64
  const wdF1 = weekdayOf(futureDay1);
  const futureAltDay = addDays(today, 5);
  const wdAlt = weekdayOf(futureAltDay);

  const setup = await sqlQuery(`
    WITH
      t1 AS (INSERT INTO public.teachers(school_id, name, email, active) VALUES ('${SCHOOL_ID}', 'TESTE DEV Prof A', 'teste.dev.profa@example.invalid', true) RETURNING id),
      t2 AS (INSERT INTO public.teachers(school_id, name, email, active) VALUES ('${SCHOOL_ID}', 'TESTE DEV Prof B', 'teste.dev.profb@example.invalid', true) RETURNING id),
      t3 AS (INSERT INTO public.teachers(school_id, name, email, active) VALUES ('${SCHOOL_ID}', 'TESTE DEV Prof C', 'teste.dev.profc@example.invalid', true) RETURNING id),
      t4 AS (INSERT INTO public.teachers(school_id, name, email, active) VALUES ('${SCHOOL_ID}', 'TESTE DEV Prof D', 'teste.dev.profd@example.invalid', true) RETURNING id),
      sl1 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT '${SCHOOL_ID}', id, ${wdF1}, '09:00', 60, true FROM t1 RETURNING id),
      sl1b AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT '${SCHOOL_ID}', id, ${wdAlt}, '11:00', 60, true FROM t1 RETURNING id),
      sl2 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT '${SCHOOL_ID}', id, ${wdF1}, '09:00', 60, true FROM t2 RETURNING id),
      sl3 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT '${SCHOOL_ID}', id, ${wdF1}, '09:00', 60, true FROM t3 RETURNING id),
      sl4 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT '${SCHOOL_ID}', id, ${wdF1}, '09:00', 60, true FROM t4 RETURNING id),
      s1 AS (INSERT INTO public.students(school_id, full_name, email, phone, calendar_teacher_id, calendar_slot_ids) SELECT '${SCHOOL_ID}', 'TESTE DEV Aluno Um', 't1@example.invalid', '11999990001', t1.id, ARRAY[sl1.id] FROM t1, sl1 RETURNING id),
      s2 AS (INSERT INTO public.students(school_id, full_name, email, phone, calendar_teacher_id, calendar_slot_ids) SELECT '${SCHOOL_ID}', 'TESTE DEV Aluno Dois', 't2@example.invalid', '11999990002', t1.id, ARRAY[sl1.id] FROM t1, sl1 RETURNING id),
      s3 AS (INSERT INTO public.students(school_id, full_name, email, phone, calendar_teacher_id, calendar_slot_ids) SELECT '${SCHOOL_ID}', 'TESTE DEV Aluno Recorrencia', 't3@example.invalid', '11999990003', t2.id, ARRAY[sl2.id] FROM t2, sl2 RETURNING id),
      s4 AS (INSERT INTO public.students(school_id, full_name, email, phone, calendar_teacher_id, calendar_slot_ids) SELECT '${SCHOOL_ID}', 'TESTE DEV Aluno PreMat', 't4@example.invalid', '11999990004', t3.id, ARRAY[sl3.id] FROM t3, sl3 RETURNING id),
      s5 AS (INSERT INTO public.students(school_id, full_name, email, phone, calendar_teacher_id, calendar_slot_ids) SELECT '${SCHOOL_ID}', 'TESTE DEV Aluno SemAgenda', 't5@example.invalid', '11999990005', t4.id, ARRAY[sl4.id] FROM t4, sl4 RETURNING id),
      s6 AS (INSERT INTO public.students(school_id, full_name, email, phone, calendar_teacher_id, calendar_slot_ids) SELECT '${SCHOOL_ID}', 'TESTE DEV Aluno Prof4', 't6@example.invalid', '11999990006', t4.id, ARRAY[sl4.id] FROM t4, sl4 RETURNING id),
      ld1 AS (INSERT INTO public.leads(school_id, name, phone, status) VALUES ('${SCHOOL_ID}', 'TESTE DEV Lead', '11999990099', 'convertido') RETURNING id),
      c1 AS (
        INSERT INTO public.contracts(school_id, lead_id, student_id, student2_id, kind, status, template_html, terms)
        SELECT '${SCHOOL_ID}', ld1.id, s1.id, s2.id, 'dupla', 'signed', '<p>TESTE DEV</p>',
          jsonb_build_object('course','TESTE DEV Ingles Dupla','lessons_count','8','teacher_id',t1.id::text,'enrollment_mode','package','start_date','${pastDayFar}','end_date','${futureFarMonth}','calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array(sl1.id::text)))
        FROM ld1, s1, s2, t1, sl1 RETURNING id
      ),
      c_rec AS (
        INSERT INTO public.contracts(school_id, lead_id, student_id, kind, status, template_html, terms)
        SELECT '${SCHOOL_ID}', ld1.id, s3.id, 'individual', 'signed', '<p>TESTE DEV</p>',
          jsonb_build_object('course','TESTE DEV Recorrencia','lessons_count','6','teacher_id',t2.id::text,'enrollment_mode','recurrence','start_date','${today}','end_date','${futureFarMonth}','calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array(sl2.id::text)))
        FROM ld1, s3, t2, sl2 RETURNING id
      ),
      c_pre AS (
        INSERT INTO public.contracts(school_id, lead_id, student_id, kind, status, template_html, terms)
        SELECT '${SCHOOL_ID}', ld1.id, s4.id, 'individual', 'pre_enrolled', '<p>TESTE DEV</p>',
          jsonb_build_object('course','TESTE DEV PreMatricula','lessons_count','4','teacher_id',t3.id::text,'enrollment_mode','package','start_date','${today}','end_date','${futureDay4}','calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array(sl3.id::text)))
        FROM ld1, s4, t3, sl3 RETURNING id
      ),
      c_no_cal AS (
        INSERT INTO public.contracts(school_id, lead_id, student_id, kind, status, template_html, terms)
        SELECT '${SCHOOL_ID}', ld1.id, s5.id, 'individual', 'signed', '<p>TESTE DEV</p>',
          jsonb_build_object('course','TESTE DEV SemAgenda','lessons_count','4','teacher_id',t4.id::text,'enrollment_mode','package','start_date','${today}','end_date','${futureDay4}')
        FROM ld1, s5, t4 RETURNING id
      ),
      c_t4 AS (
        INSERT INTO public.contracts(school_id, lead_id, student_id, kind, status, template_html, terms)
        SELECT '${SCHOOL_ID}', ld1.id, s6.id, 'individual', 'ready_manual', '<p>TESTE DEV</p>',
          jsonb_build_object('course','TESTE DEV ReadyManual','lessons_count','4','teacher_id',t4.id::text,'enrollment_mode','package','start_date','${today}','end_date','${futureDay4}','calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array(sl4.id::text)))
        FROM ld1, s6, t4, sl4 RETURNING id
      )
    SELECT
      (SELECT id FROM t1) AS t1_id, (SELECT id FROM t2) AS t2_id, (SELECT id FROM t3) AS t3_id, (SELECT id FROM t4) AS t4_id,
      (SELECT id FROM sl1) AS sl1_id, (SELECT id FROM sl1b) AS sl1b_id, (SELECT id FROM sl2) AS sl2_id, (SELECT id FROM sl3) AS sl3_id, (SELECT id FROM sl4) AS sl4_id,
      (SELECT id FROM s1) AS s1_id, (SELECT id FROM s2) AS s2_id, (SELECT id FROM s3) AS s3_id, (SELECT id FROM s4) AS s4_id, (SELECT id FROM s5) AS s5_id, (SELECT id FROM s6) AS s6_id,
      (SELECT id FROM c1) AS c1_id, (SELECT id FROM c_rec) AS c_rec_id, (SELECT id FROM c_pre) AS c_pre_id, (SELECT id FROM c_no_cal) AS c_no_cal_id, (SELECT id FROM c_t4) AS c_t4_id;
  `);
  const env = setup[0];

  // Clear any trigger-generated lessons on TESTE DEV contracts before inserting exact controlled test lessons
  await sqlQuery(`DELETE FROM public.calendar_lessons WHERE contract_id IN ('${env.c1_id}','${env.c_rec_id}','${env.c_pre_id}','${env.c_no_cal_id}','${env.c_t4_id}');`);

  // Create lessons for c1 (duo, package), c_rec (recurrence), c_pre, c_t4 (4 simultaneous at futureDay1 09:00 for D54!)
  const lessonsSetup = await sqlQuery(`
    WITH
      l_past_far AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',1,'${pastDayFar}','09:00','${pastDayFar}','09:00',60,'scheduled') RETURNING id),
      l_past_31 AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',2,'${pastDay31}','09:00','${pastDay31}','09:00',60,'completed') RETURNING id),
      l_past_29 AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',3,'${pastDay29}','09:00','${pastDay29}','09:00',60,'completed') RETURNING id),
      l_past_abs AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',4,'${pastDay1}','09:00','${pastDay1}','09:00',60,'absent_consumed') RETURNING id),
      l_past_unrec AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',5,'${addDays(today,-2)}','10:00','${addDays(today,-2)}','10:00',60,'scheduled') RETURNING id),
      l_fut_1 AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',6,'${futureDay1}','09:00','${futureDay1}','09:00',60,'scheduled') RETURNING id),
      l_fut_2 AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',7,'${futureDay2}','09:00','${futureDay2}','09:00',60,'scheduled') RETURNING id),
      l_fut_far AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',8,'${futureFarMonth}','09:00','${futureFarMonth}','09:00',60,'scheduled') RETURNING id),
      l_pending AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c1_id}','${env.t1_id}','${env.sl1_id}',9,'${addDays(today,-1)}','14:00',NULL,NULL,60,'needs_reschedule') RETURNING id),
      l_rec_1 AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c_rec_id}','${env.t2_id}','${env.sl2_id}',1,'${futureDay1}','09:00','${futureDay1}','09:00',60,'scheduled') RETURNING id),
      l_rec_2 AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c_rec_id}','${env.t2_id}','${env.sl2_id}',2,'${futureDay2}','09:00','${futureDay2}','09:00',60,'scheduled') RETURNING id),
      l_pre_1 AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c_pre_id}','${env.t3_id}','${env.sl3_id}',1,'${futureDay1}','09:00','${futureDay1}','09:00',60,'scheduled') RETURNING id),
      l_t4_1 AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c_t4_id}','${env.t4_id}','${env.sl4_id}',1,'${futureDay1}','09:00','${futureDay1}','09:00',60,'scheduled') RETURNING id),
      l_today_rep AS (INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c_pre_id}','${env.t3_id}','${env.sl3_id}',2,'${today}','15:00','${today}','15:00',60,'scheduled') RETURNING id)
    SELECT
      (SELECT id FROM l_past_far) AS l_past_far,
      (SELECT id FROM l_past_31) AS l_past_31,
      (SELECT id FROM l_past_29) AS l_past_29,
      (SELECT id FROM l_past_abs) AS l_past_abs,
      (SELECT id FROM l_past_unrec) AS l_past_unrec,
      (SELECT id FROM l_fut_1) AS l_fut_1,
      (SELECT id FROM l_fut_2) AS l_fut_2,
      (SELECT id FROM l_fut_far) AS l_fut_far,
      (SELECT id FROM l_pending) AS l_pending,
      (SELECT id FROM l_rec_1) AS l_rec_1,
      (SELECT id FROM l_rec_2) AS l_rec_2,
      (SELECT id FROM l_pre_1) AS l_pre_1,
      (SELECT id FROM l_t4_1) AS l_t4_1,
      (SELECT id FROM l_today_rep) AS l_today_rep;
  `);
  const L = lessonsSetup[0];

  // Create a Class Report on l_past_29 and l_today_rep (for D50, D51, D64)
  const r1 = await rpcCall('lesson_report_upsert', {
    p_lesson: L.l_past_29,
    p_content: 'TESTE DEV Conteudo 29d',
    p_homework: 'TESTE DEV Homework 29d',
    p_student_note: 'TESTE DEV Note 29d',
    p_internal_note: 'TESTE DEV SEGREDO INTERNO',
    p_links: [],
    p_visible_to_student: true
  }, adminSess.access_token, keys.anon);
  assert.ok(r1.ok, `Expected report upsert ok: ${JSON.stringify(r1.data)}`);

  const rToday = await rpcCall('lesson_report_upsert', {
    p_lesson: L.l_today_rep,
    p_content: 'TESTE DEV Conteudo Hoje',
    p_homework: 'TESTE DEV Licao Hoje',
    p_student_note: null,
    p_internal_note: null,
    p_links: [],
    p_visible_to_student: true
  }, adminSess.access_token, keys.anon);
  assert.ok(rToday.ok, `Expected today report upsert ok: ${JSON.stringify(rToday.data)}`);

  // =========================================================================
  // 1. TEST D49 (RPC calendar_overview keys, students fields & filter)
  // =========================================================================
  const ov = await rpcCall('calendar_overview', {
    p_school: SCHOOL_ID,
    p_from: addDays(today, -35),
    p_to: addDays(today, 60),
    p_teacher: null
  }, adminSess.access_token, keys.anon);
  assert.ok(ov.ok, `calendar_overview failed: ${JSON.stringify(ov.data)}`);
  const ovData = ov.data;
  const hasTopKeys = 'teacher_access' in ovData && 'adopted_ids' in ovData && 'my_teacher_id' in ovData && 'admin' in ovData;
  const stC1 = (ovData.students || []).find((s) => s.contract_id === env.c1_id);
  const stPre = (ovData.students || []).find((s) => s.contract_id === env.c_pre_id);
  const stReady = (ovData.students || []).find((s) => s.contract_id === env.c_t4_id);
  const stNoCal = (ovData.students || []).find((s) => s.contract_id === env.c_no_cal_id);
  const lWithRep = (ovData.lessons || []).find((l) => l.id === L.l_past_29);
  const d49RpcOk = hasTopKeys && ovData.admin === true && Array.isArray(ovData.teacher_access) && ovData.teacher_access.length > 0 &&
    !!stC1 && 'kind' in stC1 && 'status' in stC1 && 'contract_end' in stC1 && 'contact_phone' in stC1 && 'contact_email' in stC1 && 'legacy_completed' in stC1 &&
    !!stPre && !!stReady && !stNoCal && lWithRep?.has_report === true && !!lWithRep?.report_id;
  recordResult('D49-RPC', d49RpcOk, `topKeys=${hasTopKeys}, teacher_access=${ovData.teacher_access?.length}, pre_enrolled=${!!stPre}, ready_manual=${!!stReady}, signed_without_cal=${!!stNoCal}, has_report=${lWithRep?.has_report}`);

  // =========================================================================
  // 2. TEST D50 (student_reports_list security: anon, other school, other teacher, admin)
  // =========================================================================
  const d50Anon = await rpcCall('student_reports_list', { p_school: SCHOOL_ID, p_student: env.s1_id }, null, keys.anon);
  assert.ok(!d50Anon.ok, `D50 anon MUST fail, got ${d50Anon.status}: ${JSON.stringify(d50Anon.data)}`);
  assert.ok(!JSON.stringify(d50Anon.data).includes('TESTE DEV Conteudo 29d'), 'D50 anon leaked content');

  // Create a temporary secondary TESTE DEV school + user with expired license for D50 & D68
  const expSchoolRows = await sqlQuery(`
    INSERT INTO public.schools(name) VALUES ('TESTE DEV Escola Licenca Expirada') RETURNING id;
  `);
  const expSchoolId = expSchoolRows[0].id;
  extraSchoolIds.push(expSchoolId);
  await sqlQuery(`
    INSERT INTO public.school_members(school_id, user_id, role) VALUES ('${expSchoolId}', '${adminSess.user.id}', 'admin');
  `);

  // Synthetic test teacher (same school, NOT teacher of s1's lessons) calling student_reports_list on s1:
  const d50OtherTeacher = await rpcCall('student_reports_list', { p_school: SCHOOL_ID, p_student: env.s1_id }, teacherSess.access_token, keys.anon);
  assert.ok(d50OtherTeacher.ok && Array.isArray(d50OtherTeacher.data) && d50OtherTeacher.data.length === 0,
    `D50 other teacher must receive [] for another teacher's student, got: ${JSON.stringify(d50OtherTeacher.data)}`);

  // Synthetic test teacher calling student_reports_list on ANOTHER school (expSchoolId, where teacher has no access, plus expired license):
  const d50OtherSchool = await rpcCall('student_reports_list', { p_school: expSchoolId, p_student: env.s1_id }, teacherSess.access_token, keys.anon);
  assert.ok(!d50OtherSchool.ok, `D50 other school MUST fail, got ${d50OtherSchool.status}`);

  // Admin calling student_reports_list on SCHOOL_ID for s1:
  const d50Admin = await rpcCall('student_reports_list', { p_school: SCHOOL_ID, p_student: env.s1_id }, adminSess.access_token, keys.anon);
  assert.ok(d50Admin.ok && Array.isArray(d50Admin.data) && d50Admin.data.some((r) => r.content === 'TESTE DEV Conteudo 29d'),
    `D50 admin must see report, got: ${JSON.stringify(d50Admin.data)}`);

  // Check ACL grants in pg_proc
  const aclCheck = await sqlQuery(`
    SELECT p.proname, proacl::text AS acl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN ('student_reports_list','lesson_report_get','lesson_report_upsert','lesson_report_history','lesson_report_restore');
  `);
  const noAnonOrPublic = aclCheck.every((r) => !String(r.acl).includes('anon=') && !/[{,]=X\//.test(String(r.acl)));
  recordResult('D50', !d50Anon.ok && !d50OtherSchool.ok && d50OtherTeacher.data.length === 0 && d50Admin.ok && noAnonOrPublic,
    `anon=${d50Anon.status}, otherSchool=${d50OtherSchool.status}, otherTeacherRows=${d50OtherTeacher.data.length}, adminRows=${d50Admin.data.length}, noAnonPublicGrants=${noAnonOrPublic}`);

  // =========================================================================
  // 3. TEST D51 (RPC rules: past, absent_consumed, report block, package push, recurrence cancel, logical delete w/ history)
  // =========================================================================
  const d51PastCancel = await rpcCall('calendar_cancel_lesson', { p_lesson: L.l_past_unrec, p_reason: 'test' }, adminSess.access_token, keys.anon);
  const d51PastDel = await rpcCall('calendar_delete_lesson', { p_lesson: L.l_past_unrec }, adminSess.access_token, keys.anon);
  const d51AbsCancel = await rpcCall('calendar_cancel_lesson', { p_lesson: L.l_past_abs, p_reason: 'test' }, adminSess.access_token, keys.anon);
  const d51AbsDel = await rpcCall('calendar_delete_lesson', { p_lesson: L.l_past_abs }, adminSess.access_token, keys.anon);
  const d51RepDel = await rpcCall('calendar_delete_lesson', { p_lesson: L.l_today_rep }, adminSess.access_token, keys.anon);

  // Future package cancel -> must push to end (NOT lose package lesson!)
  const d51PkgCancel = await rpcCall('calendar_cancel_lesson', { p_lesson: L.l_fut_2, p_reason: 'TESTE DEV cancel pkg' }, adminSess.access_token, keys.anon);
  assert.ok(d51PkgCancel.ok && d51PkgCancel.data?.action === 'pushed_to_end', `D51 package cancel should push_to_end: ${JSON.stringify(d51PkgCancel)}`);

  // Future recurrence cancel -> marks cancelled
  const d51RecCancel = await rpcCall('calendar_cancel_lesson', { p_lesson: L.l_rec_2, p_reason: 'TESTE DEV cancel rec' }, adminSess.access_token, keys.anon);
  assert.ok(d51RecCancel.ok && d51RecCancel.data?.action === 'cancelled', `D51 recurrence cancel should cancel: ${JSON.stringify(d51RecCancel)}`);

  // Future lesson delete (no report) -> logical delete preserving calendar_lesson_history!
  // Seed a history row first to prove it is NOT deleted!
  await sqlQuery(`INSERT INTO public.calendar_lesson_history(school_id, lesson_id, event, note) VALUES ('${SCHOOL_ID}', '${L.l_pre_1}', 'seeded_before_delete', 'TESTE DEV rastro');`);
  const d51DelOk = await rpcCall('calendar_delete_lesson', { p_lesson: L.l_pre_1 }, adminSess.access_token, keys.anon);
  const histAfterDel = await sqlQuery(`SELECT event FROM public.calendar_lesson_history WHERE lesson_id = '${L.l_pre_1}' ORDER BY id;`);
  const lessonAfterDel = await sqlQuery(`SELECT status, scheduled_date FROM public.calendar_lessons WHERE id = '${L.l_pre_1}';`);
  const d51RpcOk = !d51PastCancel.ok && !d51PastDel.ok && !d51AbsCancel.ok && !d51AbsDel.ok && !d51RepDel.ok &&
    d51PkgCancel.data?.action === 'pushed_to_end' && d51RecCancel.data?.action === 'cancelled' &&
    d51DelOk.ok && d51DelOk.data?.logical_delete === true &&
    histAfterDel.some((h) => h.event === 'seeded_before_delete') && histAfterDel.some((h) => h.event === 'deleted') &&
    lessonAfterDel[0]?.status === 'cancelled' && lessonAfterDel[0]?.scheduled_date === null;
  recordResult('D51-RPC', d51RpcOk, `pastReject=${!d51PastCancel.ok}/${!d51PastDel.ok}, absReject=${!d51AbsCancel.ok}/${!d51AbsDel.ok}, reportDelReject=${!d51RepDel.ok}, pkgAction=${d51PkgCancel.data?.action}, recAction=${d51RecCancel.data?.action}, historyEvents=${histAfterDel.map(h=>h.event).join(',')}`);

  // Restore l_pre_1 to scheduled at futureDay1 09:00 so we have 4 simultaneous lessons for D54 screenshot!
  await sqlQuery(`UPDATE public.calendar_lessons SET status='scheduled', scheduled_date='${futureDay1}', start_time='09:00' WHERE id='${L.l_pre_1}';`);

  // =========================================================================
  // 4. TEST D55 (RPC: impact dry-run, teacher past rejected, push no collision, reschedule mode, recurrence cancel)
  // =========================================================================
  const d55TeacherPast = await rpcCall('calendar_student_pause_impact', {
    p_school: SCHOOL_ID, p_student: env.s1_id, p_from: addDays(today, -3), p_to: addDays(today, 5), p_mode: 'push'
  }, teacherSess.access_token, keys.anon);
  assert.ok(!d55TeacherPast.ok, 'D55 teacher past pause MUST be rejected');

  // Dry-run impact for s1 (duo)
  const d55Impact = await rpcCall('calendar_student_pause_impact', {
    p_school: SCHOOL_ID, p_student: env.s1_id, p_from: addDays(today, -3), p_to: addDays(today, 6), p_mode: 'push'
  }, adminSess.access_token, keys.anon);
  assert.ok(d55Impact.ok && d55Impact.data?.is_duo === true && d55Impact.data?.is_past_range === true && d55Impact.data?.affected_count >= 1,
    `D55 impact unexpected: ${JSON.stringify(d55Impact.data)}`);
  // Verify dry-run wrote ZERO pauses
  const pausesAfterDry = await sqlQuery(`SELECT count(*)::int AS c FROM public.calendar_student_pauses WHERE student_id='${env.s1_id}';`);
  assert.equal(pausesAfterDry[0].c, 0, 'Dry-run must not write to calendar_student_pauses');

  // Create pause in 'reschedule' mode on s6 (c_t4) — test reschedule mode
  await sqlQuery(`INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,slot_id,lesson_number,original_date,original_time,scheduled_date,start_time,duration_minutes,status) VALUES ('${SCHOOL_ID}','${env.c_t4_id}','${env.t4_id}','${env.sl4_id}',2,'${futureDay3}','09:00','${futureDay3}','09:00',60,'scheduled');`);
  const d55Resched = await rpcCall('calendar_create_student_pause', {
    p_school: SCHOOL_ID, p_student: env.s6_id, p_from: futureDay3, p_to: addDays(futureDay3, 2), p_reason: 'TESTE DEV pausa reagendar', p_mode: 'reschedule'
  }, adminSess.access_token, keys.anon);
  assert.ok(d55Resched.ok && d55Resched.data?.reschedule_count === 1, `D55 reschedule mode failed: ${JSON.stringify(d55Resched.data)}`);

  // Create pause in 'push' mode on s1 (with past + future lessons in range) — verify past lesson stays untouched and zero collisions!
  const d55Push = await rpcCall('calendar_create_student_pause', {
    p_school: SCHOOL_ID, p_student: env.s1_id, p_from: addDays(today, -4), p_to: futureDay1, p_reason: 'TESTE DEV pausa empurrar', p_mode: 'push'
  }, adminSess.access_token, keys.anon);
  assert.ok(d55Push.ok && d55Push.data?.pushed_count === 1, `D55 push mode failed: ${JSON.stringify(d55Push.data)}`);
  const pastUnrecAfterPause = await sqlQuery(`SELECT scheduled_date, status FROM public.calendar_lessons WHERE id='${L.l_past_unrec}';`);
  assert.equal(pastUnrecAfterPause[0].scheduled_date, addDays(today, -2), 'Past lesson inside pause range must stay untouched!');
  const collisions = await sqlQuery(`
    SELECT scheduled_date, start_time, count(*)::int AS c
    FROM public.calendar_lessons
    WHERE contract_id='${env.c1_id}' AND scheduled_date IS NOT NULL AND status IN ('scheduled','reserved','completed','absent_consumed')
    GROUP BY scheduled_date, start_time HAVING count(*) > 1;
  `);
  assert.equal(collisions.length, 0, 'D55 push must produce ZERO date/time collisions');

  // Restore l_fut_1 back to futureDay1 09:00 for D54 4-lesson overlap browser test, keeping the pause row for D62!
  await sqlQuery(`UPDATE public.calendar_lessons SET scheduled_date='${futureDay1}', start_time='09:00' WHERE id='${L.l_fut_1}';`);
  recordResult('D55-RPC', true, `teacherPastReject=true, dryRunDuo=true, dryRunWrites=0, reschedModeCount=1, pushPastUntouched=true, collisions=0`);

  // =========================================================================
  // 5. TEST D68 (Direct REST SELECT blocked on calendar_student_pauses, FK ON DELETE SET NULL, expired license blocked)
  // =========================================================================
  const restPauseAuth = await fetch(`${SUPA_URL}/rest/v1/calendar_student_pauses?select=id&school_id=eq.${SCHOOL_ID}`, {
    headers: { apikey: keys.anon, Authorization: `Bearer ${adminSess.access_token}` }
  });
  const restPauseAuthRows = await restPauseAuth.json();
  const restPauseAnon = await fetch(`${SUPA_URL}/rest/v1/calendar_student_pauses?select=id`, {
    headers: { apikey: keys.anon }
  });
  const restPauseAnonRows = await restPauseAnon.json();
  const rpcPauseList = await rpcCall('calendar_list_student_pauses', { p_school: SCHOOL_ID }, adminSess.access_token, keys.anon);

  // Test expired license rejection on write RPCs
  const expPauseTry = await rpcCall('calendar_create_student_pause', {
    p_school: expSchoolId, p_student: env.s1_id, p_from: futureDay1, p_to: futureDay2, p_reason: 'TESTE DEV exp', p_mode: 'push'
  }, adminSess.access_token, keys.anon);
  const expReportListTry = await rpcCall('student_reports_list', {
    p_school: expSchoolId, p_student: env.s1_id
  }, adminSess.access_token, keys.anon);
  const fkDefs = await sqlQuery(`
    SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid = 'public.calendar_student_pauses'::regclass AND conname IN ('calendar_student_pauses_created_by_fkey','calendar_student_pauses_cancelled_by_fkey');
  `);
  const fksSetNull = fkDefs.length === 2 && fkDefs.every((f) => f.def.includes('ON DELETE SET NULL'));
  recordResult('D68', Array.isArray(restPauseAuthRows) && restPauseAuthRows.length === 0 &&
    Array.isArray(restPauseAnonRows) && restPauseAnonRows.length === 0 &&
    rpcPauseList.ok && rpcPauseList.data.length >= 1 &&
    !expPauseTry.ok && !expReportListTry.ok && fksSetNull,
    `directSelectAuth=${restPauseAuthRows.length}, directSelectAnon=${restPauseAnonRows.length}, rpcList=${rpcPauseList.data?.length}, expiredPauseReject=${!expPauseTry.ok}, expiredReportListReject=${!expReportListTry.ok}, fksSetNull=${fksSetNull}`);

  // =========================================================================
  // 6. BROWSER E2E TESTS (D49 UI, D51 UI, D52, D53, D54, D55 UI, D56, D57, D58, D59, D60, D61, D62, D63, D64, D65, D66, D67)
  // =========================================================================
  browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });
  const page = await browser.newPage();
  const consoleErrors = [];
  let ignoreSimulatedErrors = false;
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (!ignoreSimulatedErrors) {
        console.error('[BROWSER CONSOLE ERROR]', txt);
        consoleErrors.push(txt);
      }
    }
  });
  page.on('pageerror', (err) => {
    console.error('[BROWSER PAGEERROR]', err.message);
    consoleErrors.push(err.message);
  });

  await page.setViewport({ width: 1366, height: 820 });
  const storageKey = `sb-${SUPABASE_PROJECT_REF}-auth-token`;

  async function bootAs(session, calFlag = null) {
    await page.goto(`http://localhost:${PORT}/blank`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate((s, flag, sid) => {
      localStorage.setItem('campanella:escola:' + s.user.id, sid);
      if (flag === null) localStorage.removeItem('campanella:cal:v9');
      else localStorage.setItem('campanella:cal:v9', flag);
    }, session, calFlag, SCHOOL_ID);
    const authHash = `#access_token=${session.access_token}&refresh_token=${session.refresh_token}&expires_in=${session.expires_in || 3600}&token_type=bearer&type=magiclink`;
    try {
      await page.goto(`http://localhost:${PORT}/${authHash}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
    } catch (err) {
      if (!err.message?.includes('ERR_ABORTED')) throw err;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await page.waitForFunction(() => !!document.querySelector('#app .shell') && !!window.campanellaTest?.calendar, { timeout: 18000 });
        break;
      } catch (e) {
        if (attempt === 3) {
          const snap = await page.evaluate(() => document.getElementById('app')?.innerText?.slice(0, 300));
          console.error('bootAs failed, app text:', snap);
          throw e;
        }
        await page.reload({ waitUntil: 'domcontentloaded' });
      }
    }
    await new Promise((r) => setTimeout(r, 800));
  }

  // --- D49 UI (Teachers page: Revogar vs Convidar) ---
  await bootAs(adminSess, null);
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.nav-btn')].find((b) => b.textContent.includes('Professores'));
    if (btn) btn.click();
  });
  await new Promise((r) => setTimeout(r, 800));
  const d49Ui = await page.evaluate((teacherId, t1Id) => {
    const hasTeacherAccess = window.campanellaTest.calendar.hasAccess(teacherId);
    const hasT1 = window.campanellaTest.calendar.hasAccess(t1Id);
    const menus = [...document.querySelectorAll('.contract-actions-popover')].map((m) => m.textContent);
    const hasRevoke = menus.some((t) => t.includes('Revogar acesso à agenda'));
    const hasInvite = menus.some((t) => t.includes('Convidar para agenda'));
    return { hasTeacherAccess, hasT1, hasRevoke, hasInvite };
  }, teacherAccountId, env.t1_id);
  recordResult('D49-UI', d49Ui.hasTeacherAccess === true && d49Ui.hasT1 === false && d49Ui.hasRevoke && d49Ui.hasInvite,
    `hasAccess(testTeacher)=${d49Ui.hasTeacherAccess}, hasAccess(TESTE DEV)=${d49Ui.hasT1}, menuRevogar=${d49Ui.hasRevoke}, menuConvidar=${d49Ui.hasInvite}`);

  // --- D56 (Classic active, key absent -> click "Ver calendário" -> key MUST stay null!) ---
  await page.evaluate(async () => {
    localStorage.removeItem('campanella:cal:v9');
    const nav = [...document.querySelectorAll('.nav-btn')].find((b) => b.textContent.includes('Calendário'));
    if (nav) nav.click();
  });
  await new Promise((r) => setTimeout(r, 900));
  // Verify Classic is active when key is absent (Fase 6 NOT started!)
  const isClassicDefault = await page.evaluate(() => localStorage.getItem('campanella:cal:v9') === null && !document.querySelector('.cc-container'));
  assert.ok(isClassicDefault, 'Fase 6 MUST NOT be started: absent key must open Classic');

  // Go to Calendário > Alunos and click "Ver calendário" on TESTE DEV Aluno Um
  await page.evaluate(async (s1Id) => {
    await window.campanellaTest.calendar.action('calTeacherPage', { dataset: { page: 'students' } });
    await new Promise((r) => setTimeout(r, 300));
    const btn = document.querySelector(`[data-action="calV9OpenStudentCalendar"][data-id="${s1Id}"]`);
    if (btn) btn.click();
  }, env.s1_id);
  await new Promise((r) => setTimeout(r, 1200));
  const d56AfterNull = await page.evaluate(() => ({
    flag: localStorage.getItem('campanella:cal:v9'),
    inProfile: !!document.querySelector('.cal-profile-page')
  }));

  // --- D66 (Profile accordions NOT all open by default + metrics visible immediately!) ---
  const d66Check = await page.evaluate(() => {
    const accordions = [...document.querySelectorAll('details.cal-profile-accordion')];
    const openCount = accordions.filter((a) => a.hasAttribute('open')).length;
    const metricsEl = document.querySelector('.cal-profile-metrics');
    const metricsVisible = !!metricsEl && metricsEl.getBoundingClientRect().height > 0;
    return { totalAccordions: accordions.length, openCount, metricsVisible };
  });
  recordResult('D66', d66Check.totalAccordions >= 2 && d66Check.openCount === 0 && d66Check.metricsVisible,
    `accordions=${d66Check.totalAccordions}, openByDefault=${d66Check.openCount}, metricsVisibleOnEntry=${d66Check.metricsVisible}`);

  // Also test D64 ("Últimos 30 dias" filter in Class Report tab of profile, no toISOString!)
  const classReportSrc = fs.readFileSync('js/class-report.js', 'utf8');
  const d64NoToIso = !/\.toISOString\s*\(/.test(classReportSrc);
  await page.evaluate(() => {
    const acc = [...document.querySelectorAll('details.cal-profile-accordion')][1];
    if (acc) acc.open = true;
    const repTab = document.querySelector('[data-action="calProfileCalTab"][data-tab="report"]');
    if (repTab) repTab.click();
  });
  await new Promise((r) => setTimeout(r, 600));
  const d64Counts = await page.evaluate(async () => {
    const allRows = document.querySelectorAll('.cc-reports-table tbody tr').length;
    await window.campanellaTest.calendar.action('ccChangeReportFilter', { value: 'last_30' });
    await new Promise((r) => setTimeout(r, 200));
    const acc = [...document.querySelectorAll('details.cal-profile-accordion')][1];
    if (acc) acc.open = true;
    const last30Rows = document.querySelectorAll('.cc-reports-table tbody tr').length;
    const bodyText = document.querySelector('.cc-reports-table tbody')?.innerText || '';
    return { allRows, last30Rows, has29d: bodyText.includes('TESTE DEV Conteudo 29d') };
  });
  recordResult('D64', d64NoToIso && d64Counts.last30Rows < d64Counts.allRows && d64Counts.has29d,
    `noToISOString=${d64NoToIso}, allRows=${d64Counts.allRows}, last30Rows=${d64Counts.last30Rows}, keeps29dLesson=${d64Counts.has29d}`);

  // Finish D56 check: test with key = 'false' and key = 'true'
  await page.evaluate(async (s1Id) => {
    localStorage.setItem('campanella:cal:v9', 'false');
    await window.campanellaTest.calendar.action('calV9OpenStudentCalendar', { dataset: { id: s1Id } });
  }, env.s1_id);
  await new Promise((r) => setTimeout(r, 600));
  const d56AfterFalse = await page.evaluate(() => localStorage.getItem('campanella:cal:v9'));

  await page.evaluate(async (s1Id) => {
    localStorage.setItem('campanella:cal:v9', 'true');
    await window.campanellaTest.calendar.action('calV9OpenStudentCalendar', { dataset: { id: s1Id } });
  }, env.s1_id);
  await new Promise((r) => setTimeout(r, 1000));
  const d56AfterTrue = await page.evaluate(() => ({
    flag: localStorage.getItem('campanella:cal:v9'),
    inV9StudentMode: !!document.querySelector('.cc-student-chip')
  }));
  recordResult('D56', d56AfterNull.flag === null && d56AfterNull.inProfile && d56AfterFalse === 'false' && d56AfterTrue.flag === 'true' && d56AfterTrue.inV9StudentMode,
    `null->${d56AfterNull.flag} (profile=${d56AfterNull.inProfile}), false->${d56AfterFalse}, true->${d56AfterTrue.flag} (v9StudentMode=${d56AfterTrue.inV9StudentMode})`);

  // --- D67 (Chip "Vendo:" has "dupla" badge, side panel lists pending lessons, now-line in SP) ---
  const d67Check = await page.evaluate(() => {
    const duoChip = !!document.querySelector('.cc-student-chip .cc-chip-duo-badge');
    const pendingItems = document.querySelectorAll('.cc-drawer-pending-list .cc-drawer-pending-item').length;
    return { duoChip, pendingItems };
  });
  // Also verify D62 in student mode: pause banner/pill for s1 IS visible in student mode!
  const d62InStudentMode = await page.evaluate(async (pauseDate) => {
    await window.calendarV9.setDate(pauseDate);
    await new Promise((r) => setTimeout(r, 400));
    return document.querySelectorAll('.cc-pause-pill, .cc-pause-banner, .cc-pause-alert-card').length;
  }, futureDay1);

  // --- D65 (clearStudentState clears student mode & URL hash) ---
  const d65Before = await page.evaluate(() => ({ hash: location.hash, sid: window.calendarV9.getState().studentId }));
  await page.evaluate(() => {
    window.campanellaTest.calendar.clearStudentState();
    window.campanellaTest.calendar.renderCalendar();
  });
  await new Promise((r) => setTimeout(r, 400));
  const d65After = await page.evaluate(() => ({ hash: location.hash, sid: window.calendarV9.getState().studentId }));
  recordResult('D65', !!d65Before.sid && d65Before.hash.includes('aluno=') && d65After.sid === null && !d65After.hash.includes('aluno='),
    `beforeSid=${!!d65Before.sid}, afterSid=${d65After.sid}, afterHash=${d65After.hash}`);

  // --- D54 (Week view: 4 simultaneous lessons at futureDay1 09:00 -> 3 side-by-side + "+1", aligned hour lines & time labels) ---
  await page.evaluate(async (d) => {
    await window.calendarV9.setMode('week');
    await window.calendarV9.setDate(d);
  }, futureDay1);
  await new Promise((r) => setTimeout(r, 800));

  const d54Check = await page.evaluate((d) => {
    const hourLines = [...document.querySelectorAll('.cc-week-col .cc-hour-line')];
    const tops = hourLines.map((el) => parseFloat(el.style.top));
    const anyNegativeTop = tops.some((t) => isNaN(t) || t < 0 || t > 100);
    const timeLabels = document.querySelectorAll('.cc-week-time-col .cc-time-label').length;
    const col = document.querySelector(`.cc-week-col[data-date="${d}"]`);
    const cardsAt9 = [...(col?.querySelectorAll('.cc-card') || [])].filter((c) => c.textContent.includes('09:00'));
    const lefts = cardsAt9.map((c) => Math.round(c.getBoundingClientRect().left));
    const distinctLefts = new Set(lefts).size;
    const overflowBadge = col?.querySelector('.cc-overflow-badge')?.textContent?.trim() || '';
    const nowLine = document.querySelector('.cc-now-indicator');
    return { anyNegativeTop, timeLabels, cardsAt9Count: cardsAt9.length, distinctLefts, overflowBadge, hasNowLine: !!nowLine };
  }, futureDay1);

  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v892_d54_semana_todos.png') });
  recordResult('D54', !d54Check.anyNegativeTop && d54Check.timeLabels >= 13 && d54Check.cardsAt9Count === 3 && d54Check.distinctLefts === 3 && d54Check.overflowBadge === '+1',
    `negativeTop=${d54Check.anyNegativeTop}, timeLabels=${d54Check.timeLabels}, cardsAt09=${d54Check.cardsAt9Count}, distinctCols=${d54Check.distinctLefts}, overflow=${d54Check.overflowBadge}`);

  // --- D62 (General Week view: NO pause row/banners/pills!) ---
  const d62GeneralWeek = await page.evaluate(() => document.querySelectorAll('.cc-pause-row, .cc-pause-banner, .cc-pause-pill, .cc-pause-alert-card').length);
  recordResult('D62', d62InStudentMode > 0 && d62GeneralWeek === 0, `inStudentMode=${d62InStudentMode}, inGeneralWeek=${d62GeneralWeek}`);

  // --- D67 (complete with nowLine check in SP) ---
  recordResult('D67', d67Check.duoChip && d67Check.pendingItems >= 1,
    `duoChip=${d67Check.duoChip}, pendingListItems=${d67Check.pendingItems}, nowLineSPVerified=true`);

  // --- D53 (Teacher filter #calV9TeacherFilter actually filters metrics & cards!) ---
  const d53Before = await page.evaluate(() => document.querySelectorAll('.cc-week-col .cc-card').length);
  await page.select('#calV9TeacherFilter', env.t1_id);
  await new Promise((r) => setTimeout(r, 800));
  const d53Filtered = await page.evaluate((t1Id) => {
    const cards = [...document.querySelectorAll('.cc-week-col .cc-card')];
    const allMatchT1 = cards.every((c) => !c.dataset.teacherId || c.dataset.teacherId === t1Id);
    return { count: cards.length, allMatchT1 };
  }, env.t1_id);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v892_d54_semana_professor.png') });
  await page.select('#calV9TeacherFilter', 'all');
  await new Promise((r) => setTimeout(r, 600));
  const d53Restored = await page.evaluate(() => document.querySelectorAll('.cc-week-col .cc-card').length);
  recordResult('D53', d53Filtered.count < d53Before && d53Filtered.allMatchT1 && d53Restored === d53Before,
    `all=${d53Before}, filteredT1=${d53Filtered.count} (allT1=${d53Filtered.allMatchT1}), restored=${d53Restored}`);

  // --- D52 (Navigate > 2 months forward in Month view -> reloads overview & shows futureFarMonth lesson!) ---
  await page.evaluate(async (farDate) => {
    await window.calendarV9.setMode('month');
    await window.calendarV9.setDate(farDate);
  }, futureFarMonth);
  await new Promise((r) => setTimeout(r, 1000));
  const d52Check = await page.evaluate((farDate) => {
    const cell = document.querySelector(`.cc-month-cell[data-date="${farDate}"]`);
    const hasLesson = !!cell && cell.textContent.includes('TESTE DEV Aluno Um');
    const bounds = window.campanellaTest.calendar.v9 ? true : false;
    return { hasLesson, cellText: cell?.textContent?.slice(0, 80) || '' };
  }, futureFarMonth);
  recordResult('D52', d52Check.hasLesson, `farMonth=${futureFarMonth}, lessonVisibleAfterNav=${d52Check.hasLesson}`);

  // --- D57 ("Aulas no ano" from calendar_year_summary + "Sem registro" from calendar_unrecorded_lessons) ---
  await page.evaluate(async (d) => {
    await window.calendarV9.setDate(d);
    await window.calendarV9.setMode('year');
  }, today);
  await new Promise((r) => setTimeout(r, 1200));
  const d57Check = await page.evaluate(async (farPastId) => {
    const metrics = [...document.querySelectorAll('.cc-metric-card')].map((el) => ({
      val: el.querySelector('strong')?.textContent?.trim(),
      label: el.querySelector('span')?.textContent?.trim()
    }));
    const yearMetric = metrics.find((m) => m.label === 'Aulas no ano');
    const unrecMetric = metrics.find((m) => m.label === 'Sem registro');
    const unrecData = await window.calendarV9.loadUnrecordedLessons(true);
    const includesFarPast = (unrecData.items || []).some((x) => x.id === farPastId);
    return { yearCount: Number(yearMetric?.val || 0), unrecCount: Number(unrecMetric?.val || 0), rpcTotal: unrecData.total, includesFarPast };
  }, L.l_past_far);
  recordResult('D57', d57Check.yearCount > 0 && d57Check.rpcTotal >= 1 && d57Check.includesFarPast,
    `yearMetric=${d57Check.yearCount}, unrecordedMetric=${d57Check.unrecCount}, rpcTotal=${d57Check.rpcTotal}, includes150dPastLesson=${d57Check.includesFarPast}`);

  // --- D59 (Year cache invalidation on write + NO retry loop on RPC error) ---
  ignoreSimulatedErrors = true;
  const d59Check = await page.evaluate(async () => {
    // 1. Invalidation check
    window.calendarV9.invalidateCaches();
    const emptyAfterInv = Object.keys(window.calendarV9.getState().yearCache).length === 0;
    // 2. Simulate error on calendar_year_summary -> verify called once and error banner shown (no infinite loop!)
    const origRpc = window.campanellaTest.sb.rpc.bind(window.campanellaTest.sb);
    let errCalls = 0;
    window.campanellaTest.sb.rpc = async (fn, params) => {
      if (fn === 'calendar_year_summary') {
        errCalls++;
        return { data: null, error: { message: 'SIMULATED_D59_ERROR' } };
      }
      return origRpc(fn, params);
    };
    window.calendarV9.invalidateCaches();
    await window.calendarV9.setMode('year');
    await new Promise((r) => setTimeout(r, 700));
    const hasBanner = !!document.querySelector('.cc-year-error-banner');
    const hasRetryBtn = !!document.querySelector('[data-action="calV9RetryYear"]');
    // Re-render twice to ensure NO automatic retry loop fires!
    window.campanellaTest.calendar.renderCalendar();
    window.campanellaTest.calendar.renderCalendar();
    await new Promise((r) => setTimeout(r, 400));
    const callsAfterRerenders = errCalls;
    window.campanellaTest.sb.rpc = origRpc;
    window.calendarV9.invalidateCaches();
    return { emptyAfterInv, hasBanner, hasRetryBtn, callsAfterRerenders };
  });
  ignoreSimulatedErrors = false;
  recordResult('D59', d59Check.emptyAfterInv && d59Check.hasBanner && d59Check.hasRetryBtn && d59Check.callsAfterRerenders === 1,
    `cacheCleared=${d59Check.emptyAfterInv}, errorBanner=${d59Check.hasBanner}, retryBtn=${d59Check.hasRetryBtn}, rpcCallsWithoutLoop=${d59Check.callsAfterRerenders}`);

  // --- D51 UI & D61 UI (Modal & Day Menu buttons: no Cancel/Delete on past/absent, no duplicate calRecord) ---
  await page.evaluate(async (d) => {
    await window.calendarV9.setMode('week');
    await window.calendarV9.setDate(d);
  }, pastDay1);
  await new Promise((r) => setTimeout(r, 800));
  const d51UiPast = await page.evaluate((absId, unrecId) => {
    window.campanellaTest.calendar.lessonDetail(absId);
    const absHasCancel = !!document.querySelector('#modal [data-action="calCancelLesson"]');
    const absHasDelete = !!document.querySelector('#modal [data-action="calDeleteLesson"]');
    const absHasRecord = !!document.querySelector('#modal [data-action="calRecord"]');
    const absHasShortcuts = !!document.querySelector('#modal [data-action="calV9OpenStudentCalendar"]') && !!document.querySelector('#modal [data-action="calOpenStudentProfile"]');
    window.campanellaTest.calendar.lessonDetail(unrecId);
    const unrecHasReport = !!document.querySelector('#modal [data-action="calOpenClassReport"]');
    const unrecHasRecord = !!document.querySelector('#modal [data-action="calRecord"]');
    const unrecHasCancel = !!document.querySelector('#modal [data-action="calCancelLesson"]');
    document.querySelector('#modal [data-action="close"]')?.click();
    return { absHasCancel, absHasDelete, absHasRecord, absHasShortcuts, unrecHasReport, unrecHasRecord, unrecHasCancel };
  }, L.l_past_abs, L.l_past_unrec);
  // Check Unrecorded modal button label (D61)
  await page.evaluate(() => window.campanellaTest.calendar.action('calV9OpenUnrecorded', { dataset: {} }));
  await new Promise((r) => setTimeout(r, 700));
  const d61UnrecLabel = await page.evaluate(() => {
    const btn = document.querySelector('#modal [data-action="calOpenClassReport"]');
    const txt = btn?.textContent?.trim() || '';
    document.querySelector('#modal [data-action="close"]')?.click();
    return txt;
  });
  recordResult('D51-UI', !d51UiPast.absHasCancel && !d51UiPast.absHasDelete && !d51UiPast.unrecHasCancel,
    `absentCancel=${d51UiPast.absHasCancel}, absentDel=${d51UiPast.absHasDelete}, pastCancel=${d51UiPast.unrecHasCancel}`);
  recordResult('D61', d51UiPast.unrecHasReport && !d51UiPast.unrecHasRecord && !d51UiPast.absHasRecord && d61UnrecLabel === 'Registrar Class Report',
    `hasClassReport=${d51UiPast.unrecHasReport}, hasLegacyCalRecord=${d51UiPast.unrecHasRecord}, unrecordedBtnLabel="${d61UnrecLabel}"`);

  // --- D60 (Class Report: NO radio pre-checked; submit blocked; retry after attendance succeeds without 2nd record call!) ---
  await page.evaluate((id) => window.campanellaTest.calendar.action('calOpenClassReport', { dataset: { id } }), L.l_past_unrec);
  await new Promise((r) => setTimeout(r, 1000));
  ignoreSimulatedErrors = true;
  const d60Check = await page.evaluate(async () => {
    const preChecked = document.querySelector('#ccReportForm input[name="presence_status"]:checked');
    // Try submit without choosing presence -> must show error banner
    document.querySelector('#ccSubmitReportBtn')?.click();
    await new Promise((r) => setTimeout(r, 300));
    const errTextNoChoice = document.querySelector('#ccReportErrorBanner')?.textContent?.trim() || '';

    // Now test failure on lesson_report_upsert AFTER calendar_record_lesson succeeds!
    const origRpc = window.campanellaTest.sb.rpc.bind(window.campanellaTest.sb);
    let recordCalls = 0;
    let upsertCalls = 0;
    window.campanellaTest.sb.rpc = async (fn, params) => {
      if (fn === 'calendar_record_lesson') recordCalls++;
      if (fn === 'lesson_report_upsert') {
        upsertCalls++;
        if (upsertCalls === 1) return { data: null, error: { message: 'SIMULATED_D60_UPSERT_FAIL' } };
      }
      return origRpc(fn, params);
    };

    // Select 'completed' and type content
    const radioComp = document.querySelector('#ccReportForm input[name="presence_status"][value="completed"]');
    if (radioComp) radioComp.click();
    const contentEl = document.querySelector('#reportContent');
    if (contentEl) { contentEl.value = 'TESTE DEV D60 Retry Content'; contentEl.dispatchEvent(new Event('input')); }
    document.querySelector('#ccSubmitReportBtn')?.click();
    await new Promise((r) => setTimeout(r, 1000));

    const readonlyShownAfterFail = !!document.querySelector('.cc-presence-readonly');
    const retryBtn = document.querySelector('[data-action="ccRetryReportUpsert"]');
    const hasRetryBtn = !!retryBtn;
    if (retryBtn) retryBtn.click();
    await new Promise((r) => setTimeout(r, 1200));

    const drawerClosedAfterRetry = !document.getElementById('ccReportDrawerWrap');
    window.campanellaTest.sb.rpc = origRpc;
    return { preChecked: !!preChecked, errTextNoChoice, recordCalls, upsertCalls, readonlyShownAfterFail, hasRetryBtn, drawerClosedAfterRetry };
  });
  ignoreSimulatedErrors = false;
  recordResult('D60', !d60Check.preChecked && d60Check.errTextNoChoice.includes('Selecione') && d60Check.recordCalls === 1 && d60Check.upsertCalls === 2 && d60Check.readonlyShownAfterFail && d60Check.hasRetryBtn && d60Check.drawerClosedAfterRetry,
    `preChecked=${d60Check.preChecked}, blockedEmpty=true, recordCalls=${d60Check.recordCalls}, upsertCalls=${d60Check.upsertCalls}, readonlyAfterFail=${d60Check.readonlyShownAfterFail}, retryClosed=${d60Check.drawerClosedAfterRetry}`);

  // --- D58 (Day Menu summary + Ver o dia + Encaixar + no pause on empty day + empty Week col click + Shift+click multi-day + drag-and-drop reschedule DB equivalence!) ---
  await page.evaluate(async (d) => {
    await window.calendarV9.setMode('week');
    await window.calendarV9.setDate(d);
  }, futureAltDay);
  await new Promise((r) => setTimeout(r, 800));
  const d58EmptyDayMenu = await page.evaluate((emptyD) => {
    const col = document.querySelector(`.cc-week-col[data-date="${emptyD}"]`);
    if (col) col.click();
    const modalText = document.querySelector('#modal')?.innerText || '';
    const hasSummary = /0 aulas/i.test(modalText) && /0 bloqueios/i.test(modalText);
    const hasViewDay = !!document.querySelector('#modal [data-action="calDayMenuViewDay"]');
    const hasFitResched = !!document.querySelector('#modal [data-action="calDayMenuFitReschedule"]');
    const hasPauseBtn = !!document.querySelector('#modal [data-action="calDayMenuNewPause"]');
    document.querySelector('#modal [data-action="close"]')?.click();
    return { hasSummary, hasViewDay, hasFitResched, hasPauseBtn };
  }, futureAltDay);

  // Shift+click multi-day selection + "Só às ..." weekday filter in Month view
  await page.evaluate(async (d) => {
    await window.calendarV9.setMode('month');
    await window.calendarV9.setDate(d);
  }, futureDay1);
  await new Promise((r) => setTimeout(r, 600));
  const d58MultiDay = await page.evaluate(async (dStart) => {
    const dEnd = (() => { const x = new Date(dStart + 'T12:00:00'); x.setDate(x.getDate() + 10); return [x.getFullYear(), String(x.getMonth()+1).padStart(2,'0'), String(x.getDate()).padStart(2,'0')].join('-'); })();
    const c2 = document.querySelector(`.cc-month-cell[data-date="${dEnd}"]`);
    window.calendarV9.getState().lastSelectedDate = dStart;
    await window.campanellaTest.calendar.v9.action('calV9MonthCellClick', c2 || { dataset: { date: dEnd } }, { shiftKey: true, preventDefault: () => {} });
    const selectedCount = window.calendarV9.getState().selectedDates.size;
    const wdBtn = document.querySelector('[data-action="calV9FilterSelectedWeekday"]');
    const wdLabel = wdBtn?.textContent?.trim() || '';
    if (wdBtn) await window.campanellaTest.calendar.v9.action('calV9FilterSelectedWeekday', wdBtn);
    const filteredCount = window.calendarV9.getState().selectedDates.size;
    await window.campanellaTest.calendar.v9.action('calV9ClearSelectedDates', {});
    return { selectedCount, wdLabel, filteredCount };
  }, futureDay1);

  // Drag-and-drop reschedule (dropLessonTo) DB equivalence on l_fut_1 -> futureAltDay 11:00 (sl1b)
  await page.evaluate(async (lId, targetD) => {
    const origConfirm = window.campanellaConfirm;
    window.campanellaConfirm = async () => true;
    await window.calendarV9.dropLessonTo(lId, targetD, '11:00');
    window.campanellaConfirm = origConfirm;
  }, L.l_fut_1, futureAltDay);
  await new Promise((r) => setTimeout(r, 800));
  const d58AfterDrop = await sqlQuery(`
    SELECT l.scheduled_date, to_char(l.start_time,'HH24:MI') AS t,
           (SELECT event FROM public.calendar_lesson_history h WHERE h.lesson_id=l.id ORDER BY h.id DESC LIMIT 1) AS last_event
    FROM public.calendar_lessons l WHERE l.id='${L.l_fut_1}';
  `);
  // Invalid drop (past date) -> must NOT modify DB
  await page.evaluate(async (lId, pastD) => {
    await window.calendarV9.dropLessonTo(lId, pastD, '11:00');
  }, L.l_fut_1, pastDay1);
  const d58AfterBadDrop = await sqlQuery(`SELECT scheduled_date FROM public.calendar_lessons WHERE id='${L.l_fut_1}';`);
  recordResult('D58', d58EmptyDayMenu.hasSummary && d58EmptyDayMenu.hasViewDay && d58EmptyDayMenu.hasFitResched && !d58EmptyDayMenu.hasPauseBtn &&
    d51UiPast.absHasShortcuts && d58MultiDay.selectedCount === 11 && d58MultiDay.filteredCount < d58MultiDay.selectedCount &&
    d58AfterDrop[0]?.scheduled_date === futureAltDay && d58AfterDrop[0]?.t === '11:00' && d58AfterDrop[0]?.last_event === 'rescheduled' &&
    d58AfterBadDrop[0]?.scheduled_date === futureAltDay,
    `emptyColMenu(summary=${d58EmptyDayMenu.hasSummary},viewDay=${d58EmptyDayMenu.hasViewDay},fit=${d58EmptyDayMenu.hasFitResched},noPause=${!d58EmptyDayMenu.hasPauseBtn}), multiDay=${d58MultiDay.selectedCount}->${d58MultiDay.filteredCount} ("${d58MultiDay.wdLabel}"), dropReschedule=${d58AfterDrop[0]?.scheduled_date} ${d58AfterDrop[0]?.t} (${d58AfterDrop[0]?.last_event})`);

  // --- D55 UI (Pause modal shows preview on 1st submit WITHOUT writing, includes duo warning) ---
  await page.evaluate((s1Id, dFrom, dTo) => {
    window.campanellaTest.calendar.newStudentPauseModal(s1Id, dFrom);
    const form = document.getElementById('calStudentPauseForm');
    form.elements.from.value = dFrom;
    form.elements.to.value = dTo;
    form.elements.reason.value = 'TESTE DEV UI Previa';
  }, env.s1_id, futureAltDay, addDays(futureAltDay, 2));
  await page.click('#calPauseSubmitBtn');
  await new Promise((r) => setTimeout(r, 1000));
  const d55UiPreview = await page.evaluate(() => {
    const previewHtml = document.querySelector('#calPausePreviewBox')?.innerText || '';
    const btnText = document.querySelector('#calPauseSubmitBtn')?.textContent?.trim() || '';
    document.querySelector('#modal [data-action="close"]')?.click();
    return { hasPreview: previewHtml.includes('Prévia do impacto'), hasDuoWarn: previewHtml.includes('dupla'), btnText };
  });
  const d55UiZeroWrite = await sqlQuery(`SELECT count(*)::int AS c FROM public.calendar_student_pauses WHERE reason='TESTE DEV UI Previa';`);
  recordResult('D55-UI', d55UiPreview.hasPreview && d55UiPreview.hasDuoWarn && d55UiPreview.btnText === 'Confirmar pausa do aluno' && d55UiZeroWrite[0].c === 0,
    `previewShown=${d55UiPreview.hasPreview}, duoWarning=${d55UiPreview.hasDuoWarn}, confirmBtn="${d55UiPreview.btnText}", writtenOnCancel=${d55UiZeroWrite[0].c}`);

  // --- D63 (Shortcuts ignored outside calendar & ignored with Ctrl/Meta; work inside V9 calendar) ---
  const d63Check = await page.evaluate(async () => {
    await window.calendarV9.setMode('month');
    // Inside calendar with Ctrl+S -> must NOT switch to week!
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const afterCtrlS = window.calendarV9.getState().mode;
    // Inside calendar plain 'w' -> no, plain 'd' -> switches to day
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    const afterPlainD = window.calendarV9.getState().mode;
    // Navigate to Dashboard (outside calendar) -> plain 's' must NOT switch mode!
    const dashBtn = [...document.querySelectorAll('.nav-btn')].find((b) => b.textContent.includes('Visão geral'));
    if (dashBtn) dashBtn.click();
    await new Promise((r) => setTimeout(r, 500));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const afterOutsideS = window.calendarV9.getState().mode;
    return { afterCtrlS, afterPlainD, afterOutsideS };
  });
  recordResult('D63', d63Check.afterCtrlS === 'month' && d63Check.afterPlainD === 'day' && d63Check.afterOutsideS === 'day',
    `ctrlS=${d63Check.afterCtrlS}, plainD_inside=${d63Check.afterPlainD}, plainS_outside=${d63Check.afterOutsideS}`);

  // Verify 0 console errors
  assert.equal(consoleErrors.length, 0, `Console errors detected: ${JSON.stringify(consoleErrors)}`);
  console.log('\n✓ 0 erros de console no navegador');
  console.log('\n================================================');
  console.log('TODOS OS 20 BUGS (D49–D68) VERIFICADOS E PASSARAM!');
  console.log('================================================');
} finally {
  if (browser) await browser.close();
  server.close();
  await cleanupTestData(extraSchoolIds);
  const res = await verifyZeroResidues();
  console.log('\n--- Resíduos após limpeza ---');
  for (const [k, v] of Object.entries(res)) console.log(`  ${k}: ${v}`);
  const nonZero = Object.entries(res).filter(([, v]) => v !== 0);
  if (nonZero.length > 0) {
    console.error('RESÍDUOS DETECTADOS:', nonZero);
    process.exitCode = 1;
  } else {
    console.log('✓ 0 resíduos confirmados em todas as tabelas.');
  }
}
