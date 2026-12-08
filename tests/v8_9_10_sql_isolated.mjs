// Testes SQL isolados em PostgreSQL 15 (Docker local) para Campanella v8.9.10
// Cobre: D106 (delete_contract_cascade), D104 (subproblema 2 aulas A reagendar + motivos + previa),
// D103 (determinismo calendar_preview + skipped_dates), D96 (atomicidade por lote crm_import_leads).
// Modo REPRO_V899=1 roda contra v8.9.9 (sem sql/53) para provar reproducao antes da correcao.
// ZERO acesso a producao. Remove o container Docker ao terminar.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_CONTAINER = 'campanella_v8910_sql_pg';
const PG_DB = 'campanella_v8910_test';
const REPRO_V899 = process.env.REPRO_V899 === '1';

const MIGRATION_52 = fs.readFileSync(path.join(ROOT_DIR, 'sql/52_upgrade_v899_bugfixes.sql'), 'utf8');
const MIGRATION_53_PATH = path.join(ROOT_DIR, 'sql/53_upgrade_v8910_bugfixes.sql');
const REF_SQL = fs.readFileSync(path.join(ROOT_DIR, 'sql/_referencia_funcoes_banco_20261204.sql'), 'utf8');

function extractFunction(src, signaturePrefix) {
  const start = src.indexOf(signaturePrefix);
  if (start < 0) throw new Error(`Funcao nao encontrada na referencia: ${signaturePrefix}`);
  const endMarker = '$function$;';
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Fim da funcao nao encontrado para: ${signaturePrefix}`);
  return src.slice(start, end + endMarker.length);
}

const FN_CALENDAR_IS_BLOCKED = extractFunction(REF_SQL, 'CREATE OR REPLACE FUNCTION public.calendar_is_blocked(');
const FN_CALENDAR_SLOT_AVAILABLE = extractFunction(REF_SQL, 'CREATE OR REPLACE FUNCTION public.calendar_slot_available(');
const FN_CALENDAR_PREVIEW = extractFunction(REF_SQL, 'CREATE OR REPLACE FUNCTION public.calendar_preview(');
const FN_DELETE_CONTRACT_CASCADE_OLD = extractFunction(REF_SQL, 'CREATE OR REPLACE FUNCTION public.delete_contract_cascade(');
const FN_DELETE_STUDENT_CASCADE = extractFunction(REF_SQL, 'CREATE OR REPLACE FUNCTION public.delete_student_cascade(');
const FN_CALENDAR_STUDENT_PROFILE = extractFunction(REF_SQL, 'CREATE OR REPLACE FUNCTION public.calendar_student_profile(');

function startContainer() {
  try { execFileSync('docker', ['rm', '-f', PG_CONTAINER], { stdio: 'ignore' }); } catch (_) {}
  execFileSync('docker', [
    'run', '-d', '--name', PG_CONTAINER,
    '-e', 'POSTGRES_PASSWORD=postgres',
    '-e', `POSTGRES_DB=${PG_DB}`,
    'postgres:15-alpine'
  ], { stdio: 'pipe' });
  for (let i = 0; i < 40; i++) {
    try {
      execFileSync('docker', ['exec', PG_CONTAINER, 'psql', '-U', 'postgres', '-d', PG_DB, '-c', 'SELECT 1'], { stdio: 'ignore' });
      return;
    } catch (_) {
      execFileSync('sleep', ['0.5']);
    }
  }
  throw new Error('PostgreSQL Docker nao ficou pronto a tempo');
}

function stopContainer() {
  try { execFileSync('docker', ['rm', '-f', PG_CONTAINER], { stdio: 'ignore' }); } catch (_) {}
}

function psql(sql, { user = 'postgres', expectError = false } = {}) {
  const args = [
    'exec', '-i', PG_CONTAINER,
    'psql', '-U', user, '-d', PG_DB,
    '-v', 'ON_ERROR_STOP=1',
    '-X', '-q', '-t', '-A'
  ];
  try {
    const out = execFileSync('docker', args, { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    if (expectError) throw new Error(`Esperava erro SQL, mas executou com sucesso. Saida: ${out}`);
    return out.trim();
  } catch (err) {
    if (expectError) return (err.stderr || err.message || '').trim();
    throw new Error(`psql falhou: ${err.stderr || err.message}`);
  }
}

function asRoleSQL(role, userId, innerSql) {
  const uidLine = userId
    ? `PERFORM set_config('request.jwt.claim.sub', '${userId}', true);`
    : `PERFORM set_config('request.jwt.claim.sub', '', true);`;
  return `
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.role', '${role}', true); ${uidLine} END $$;
SET LOCAL ROLE ${role};
${innerSql}
COMMIT;
`;
}

const bootstrapSql = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator NOINHERIT LOGIN PASSWORD 'testauth'; END IF;
END $$;
GRANT anon, authenticated, service_role TO authenticator;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.role', true), ''); $$;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users(id), email text, full_name text);
CREATE TABLE public.schools (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, admin_user_id uuid REFERENCES auth.users(id));
CREATE TABLE public.school_members (school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, role text NOT NULL DEFAULT 'admin', PRIMARY KEY (school_id, user_id));
CREATE TABLE public.teachers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, email text, active boolean NOT NULL DEFAULT true);
CREATE TABLE public.calendar_teacher_users (school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, PRIMARY KEY (school_id, teacher_id, user_id));
CREATE TABLE public.crm_pipeline_columns (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, position integer NOT NULL DEFAULT 1, auto_trigger text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL, student2_name text, kind text DEFAULT 'individual', phone text, guardian_name text,
  crm_source text, crm_service text, crm_region text, crm_first_contact_on date, crm_last_contact_on date,
  crm_column_id uuid REFERENCES public.crm_pipeline_columns(id) ON DELETE SET NULL,
  crm_outcome text DEFAULT 'open', crm_archived_at timestamptz, crm_loss_reason text, crm_origin_ref text,
  status text DEFAULT 'novo', ficha_iniciada_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX leads_crm_origin_ref_school_unique ON public.leads (school_id, crm_origin_ref) WHERE crm_origin_ref IS NOT NULL;
CREATE TABLE public.crm_activities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, kind text NOT NULL, title text NOT NULL, details text, actor_id uuid REFERENCES public.profiles(id), occurred_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.crm_followups (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, due_on date NOT NULL, channel text, note text, state text NOT NULL DEFAULT 'pending', done_on date, created_by uuid REFERENCES public.profiles(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.crm_appointments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, teacher_id uuid REFERENCES public.teachers(id), scheduled_at timestamptz NOT NULL, duration_minutes integer NOT NULL DEFAULT 30, state text NOT NULL DEFAULT 'scheduled', note text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.interviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE RESTRICT, teacher_id uuid REFERENCES public.teachers(id), course text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.interview_invites (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, teacher_id uuid REFERENCES public.teachers(id), token_hash text NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.packages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, kind text DEFAULT 'individual', duration_type text, duration_months integer, lessons_count integer NOT NULL DEFAULT 40, weekly_frequency integer NOT NULL DEFAULT 1, default_total numeric(12,2) DEFAULT 4000, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.leads(id), full_name text NOT NULL, email text, phone text,
  is_minor boolean NOT NULL DEFAULT false, guardian_phone text, guardian_email text,
  calendar_teacher_id uuid REFERENCES public.teachers(id),
  calendar_slot_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  current_schedule jsonb,
  current_weekly_days integer[],
  current_lesson_time time,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.leads(id), student_id uuid REFERENCES public.students(id), student2_id uuid REFERENCES public.students(id),
  previous_contract_id uuid REFERENCES public.contracts(id),
  kind text NOT NULL DEFAULT 'individual', status text NOT NULL DEFAULT 'signed',
  enrollment_origin text DEFAULT 'new', schedule_from_date date,
  terms jsonb NOT NULL DEFAULT '{}'::jsonb, audit jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  weekday integer, slot_date date, start_time time NOT NULL, duration_minutes integer NOT NULL DEFAULT 50,
  active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid REFERENCES public.teachers(id), start_date date NOT NULL, end_date date NOT NULL,
  start_time time, end_time time, reason text NOT NULL, cancelled_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_student_pauses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  start_date date NOT NULL, end_date date NOT NULL, reason text NOT NULL,
  cancelled_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  student_id uuid REFERENCES public.students(id),
  teacher_id uuid NOT NULL REFERENCES public.teachers(id),
  slot_id uuid REFERENCES public.calendar_slots(id),
  lesson_number integer NOT NULL, scheduled_date date, start_time time,
  original_date date, original_time time,
  duration_minutes integer NOT NULL DEFAULT 50, status text NOT NULL DEFAULT 'scheduled',
  manual_override boolean NOT NULL DEFAULT false, origin text DEFAULT 'regular', makeup_deadline date,
  reservation_expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_lesson_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  actor_id uuid, event text NOT NULL, old_date date, old_time time, new_date date, new_time time,
  note text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_legacy_adoptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE
);
CREATE TABLE public.external_signatures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE
);

CREATE OR REPLACE FUNCTION public.is_school_admin(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.schools s WHERE s.id = p_school AND s.admin_user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM public.school_members m WHERE m.school_id = p_school AND m.user_id = auth.uid() AND m.role = 'admin');
$$;
CREATE OR REPLACE FUNCTION public.has_active_school_license(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$ SELECT true; $$;
CREATE OR REPLACE FUNCTION public.calendar_can_manage(p_school uuid, p_teacher uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_school_admin(p_school)
      OR EXISTS (SELECT 1 FROM public.calendar_teacher_users tu WHERE tu.school_id = p_school AND tu.teacher_id = p_teacher AND tu.user_id = auth.uid());
$$;
CREATE OR REPLACE FUNCTION public.calendar_expire_reservations(p_teacher uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$ BEGIN RETURN; END; $$;
CREATE OR REPLACE FUNCTION public.calendar_teacher_schedule_lock(p_teacher uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtextextended(p_teacher::text, 0)); END; $$;
CREATE OR REPLACE FUNCTION public.calendar_log_lesson_history(p_school uuid, p_lesson uuid, p_event text, p_old_date date, p_old_time time, p_new_date date, p_new_time time, p_note text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  INSERT INTO public.calendar_lesson_history (school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note)
  VALUES (p_school, p_lesson, auth.uid(), p_event, p_old_date, p_old_time, p_new_date, p_new_time, p_note);
END;
$$;
GRANT EXECUTE ON FUNCTION public.is_school_admin(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_active_school_license(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_can_manage(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_expire_reservations(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_teacher_schedule_lock(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_log_lesson_history(uuid, uuid, text, date, time, date, time, text) TO authenticated, service_role;
`;

const SCHOOL = '11111111-1111-4111-8111-111111111110';
const ADMIN = '22222222-2222-4222-8222-222222222210';
const TEACHER1 = '44444444-4444-4444-8444-444444444410';
const TEACHER2 = '44444444-4444-4444-8444-444444444420';
const COL_INIT = 'c0000001-1111-4111-8111-111111111110';
const SLOT_MON_08 = '77777777-7777-4777-8777-777777777708';
const SLOT_MON_09 = '77777777-7777-4777-8777-777777777709';
const SLOT_TUE_09 = '77777777-7777-4777-8777-777777777712';
const SLOT_WED_09 = '77777777-7777-4777-8777-777777777713';

function seedBase() {
  psql(`
    INSERT INTO auth.users (id, email) VALUES ('${ADMIN}', 'admin-v8910@example.invalid');
    INSERT INTO public.profiles (id, email, full_name) VALUES ('${ADMIN}', 'admin-v8910@example.invalid', 'TESTE DEV Admin');
    INSERT INTO public.schools (id, name, admin_user_id) VALUES ('${SCHOOL}', 'TESTE DEV Escola v8910', '${ADMIN}');
    INSERT INTO public.school_members (school_id, user_id, role) VALUES ('${SCHOOL}', '${ADMIN}', 'admin');
    INSERT INTO public.teachers (id, school_id, name, email) VALUES
      ('${TEACHER1}', '${SCHOOL}', 'TESTE DEV Prof Ana', 'prof-ana@example.invalid'),
      ('${TEACHER2}', '${SCHOOL}', 'TESTE DEV Prof Bruno', 'prof-bruno@example.invalid');
    INSERT INTO public.crm_pipeline_columns (id, school_id, name, position, auto_trigger) VALUES
      ('${COL_INIT}', '${SCHOOL}', 'Novos Leads', 1, 'lead_created');
    INSERT INTO public.calendar_slots (id, school_id, teacher_id, weekday, slot_date, start_time, duration_minutes) VALUES
      ('${SLOT_MON_08}', '${SCHOOL}', '${TEACHER1}', 1, NULL, '08:00', 50),
      ('${SLOT_MON_09}', '${SCHOOL}', '${TEACHER1}', 1, NULL, '09:00', 50),
      ('${SLOT_TUE_09}', '${SCHOOL}', '${TEACHER1}', 2, NULL, '09:00', 50),
      ('${SLOT_WED_09}', '${SCHOOL}', '${TEACHER1}', 3, NULL, '09:00', 50);
    -- Feriados e recessos 2027 sinteticos (inclui Carnaval, Tiradentes Qua 21/04/2027, recesso julho, Proclamacao Seg 15/11/2027)
    INSERT INTO public.calendar_blocks (school_id, teacher_id, start_date, end_date, reason) VALUES
      ('${SCHOOL}', NULL, '2027-02-08', '2027-02-10', 'Carnaval'),
      ('${SCHOOL}', NULL, '2027-04-21', '2027-04-21', 'Tiradentes'),
      ('${SCHOOL}', NULL, '2027-07-05', '2027-08-01', 'Recesso de julho'),
      ('${SCHOOL}', NULL, '2027-11-15', '2027-11-15', 'Proclamacao da Republica');
  `);
}

async function run() {
  console.log(`=== Campanella v8.9.10 — Testes SQL Isolados (${REPRO_V899 ? 'REPRO v8.9.9' : 'VERIFICACAO v8.9.10'}) ===`);
  startContainer();
  try {
    psql(bootstrapSql);
    psql(FN_CALENDAR_IS_BLOCKED);
    psql(FN_CALENDAR_SLOT_AVAILABLE);
    psql(FN_CALENDAR_PREVIEW);
    psql(FN_DELETE_CONTRACT_CASCADE_OLD);
    psql(FN_DELETE_STUDENT_CASCADE);
    psql(FN_CALENDAR_STUDENT_PROFILE);
    psql(MIGRATION_52);

    if (!REPRO_V899) {
      const m53 = fs.readFileSync(MIGRATION_53_PATH, 'utf8');
      console.log('1) Aplicando sql/53_upgrade_v8910_bugfixes.sql (2x para idempotencia)...');
      psql(m53);
      psql(m53);
      console.log('   OK: Migration 53 aplicada e idempotente.');
    }

    seedBase();

    // =========================================================================
    // TESTE 1 — D106: delete_contract_cascade limpa horarios do aluno quando sem contrato ativo
    // =========================================================================
    console.log('2) Testando D106 (delete_contract_cascade: 1 contrato, 2 contratos e dupla)...');
    const st1 = '55555555-5555-4555-8555-555555555501';
    const st2 = '55555555-5555-4555-8555-555555555502';
    const st3 = '55555555-5555-4555-8555-555555555503';
    const c1 = '66666666-6666-4666-8666-666666666601';
    const c2a = '66666666-6666-4666-8666-666666666602';
    const c2b = '66666666-6666-4666-8666-666666666603';
    const cDuo = '66666666-6666-4666-8666-666666666604';

    psql(`
      INSERT INTO public.students (id, school_id, full_name, calendar_teacher_id, calendar_slot_ids, current_schedule, current_weekly_days, current_lesson_time)
      VALUES
        ('${st1}', '${SCHOOL}', 'TESTE DEV D106 Solo', '${TEACHER1}', ARRAY['${SLOT_MON_08}']::uuid[], '[{"day":1,"time":"08:00"}]'::jsonb, ARRAY[1], '08:00'),
        ('${st2}', '${SCHOOL}', 'TESTE DEV D106 Dois Contratos', '${TEACHER1}', ARRAY['${SLOT_TUE_09}']::uuid[], '[{"day":2,"time":"09:00"}]'::jsonb, ARRAY[2], '09:00'),
        ('${st3}', '${SCHOOL}', 'TESTE DEV D106 Parceiro Dupla', '${TEACHER1}', ARRAY['${SLOT_MON_08}']::uuid[], '[{"day":1,"time":"08:00"}]'::jsonb, ARRAY[1], '08:00');

      INSERT INTO public.contracts (id, school_id, student_id, kind, status, terms, created_at) VALUES
        ('${c1}', '${SCHOOL}', '${st1}', 'individual', 'signed',
          jsonb_build_object('teacher_id','${TEACHER1}','start_date','2027-01-11','end_date','2027-06-30','weekly_days',jsonb_build_array(1),'lesson_time','08:00','lesson_schedule',jsonb_build_array(jsonb_build_object('day',1,'time','08:00','duration_minutes',50)),'calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array('${SLOT_MON_08}'))),
          now() - interval '2 days'),
        ('${c2a}', '${SCHOOL}', '${st2}', 'individual', 'signed',
          jsonb_build_object('teacher_id','${TEACHER1}','start_date','2027-01-11','end_date','2027-06-30','weekly_days',jsonb_build_array(1),'lesson_time','08:00','lesson_schedule',jsonb_build_array(jsonb_build_object('day',1,'time','08:00','duration_minutes',50)),'calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array('${SLOT_MON_08}'))),
          now() - interval '2 days'),
        ('${c2b}', '${SCHOOL}', '${st2}', 'individual', 'signed',
          jsonb_build_object('teacher_id','${TEACHER1}','start_date','2027-07-01','end_date','2027-12-20','weekly_days',jsonb_build_array(2),'lesson_time','09:00','lesson_schedule',jsonb_build_array(jsonb_build_object('day',2,'time','09:00','duration_minutes',50)),'calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array('${SLOT_TUE_09}'))),
          now() - interval '1 day');

      INSERT INTO public.contracts (id, school_id, student_id, student2_id, kind, status, terms) VALUES
        ('${cDuo}', '${SCHOOL}', '${st1}', '${st3}', 'dupla', 'signed',
          jsonb_build_object('teacher_id','${TEACHER1}','start_date','2027-01-11','end_date','2027-06-30','weekly_days',jsonb_build_array(1),'lesson_time','08:00','lesson_schedule',jsonb_build_array(jsonb_build_object('day',1,'time','08:00','duration_minutes',50)),'calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array('${SLOT_MON_08}'))));
    `);

    // Exclui cDuo primeiro (st3 fica sem contrato; st1 ainda tem c1)
    psql(asRoleSQL('authenticated', ADMIN, `SELECT public.delete_contract_cascade('${SCHOOL}', '${cDuo}');`));
    const st3AfterDuo = JSON.parse(psql(`SELECT json_build_object('teacher', calendar_teacher_id, 'slots', calendar_slot_ids, 'sched', current_schedule, 'days', current_weekly_days, 'time', current_lesson_time) FROM public.students WHERE id='${st3}';`));

    // Exclui c1 (st1 fica sem contrato)
    psql(asRoleSQL('authenticated', ADMIN, `SELECT public.delete_contract_cascade('${SCHOOL}', '${c1}');`));
    const st1After = JSON.parse(psql(`SELECT json_build_object('teacher', calendar_teacher_id, 'slots', calendar_slot_ids, 'sched', current_schedule, 'days', current_weekly_days, 'time', current_lesson_time) FROM public.students WHERE id='${st1}';`));

    // Exclui c2b (st2 ainda tem c2a -> deve manter/sincronizar c2a!)
    psql(asRoleSQL('authenticated', ADMIN, `SELECT public.delete_contract_cascade('${SCHOOL}', '${c2b}');`));
    const st2AfterFirst = JSON.parse(psql(`SELECT json_build_object('teacher', calendar_teacher_id, 'slots', calendar_slot_ids, 'sched', current_schedule, 'days', current_weekly_days, 'time', current_lesson_time) FROM public.students WHERE id='${st2}';`));

    // Exclui c2a (agora st2 tambem fica sem contrato -> deve limpar tudo!)
    psql(asRoleSQL('authenticated', ADMIN, `SELECT public.delete_contract_cascade('${SCHOOL}', '${c2a}');`));
    const st2AfterBoth = JSON.parse(psql(`SELECT json_build_object('teacher', calendar_teacher_id, 'slots', calendar_slot_ids, 'sched', current_schedule, 'days', current_weekly_days, 'time', current_lesson_time) FROM public.students WHERE id='${st2}';`));

    if (REPRO_V899) {
      console.log('   [REPRO v8.9.9] st1After (deve reproduzir bug com slot ainda preenchido):', JSON.stringify(st1After));
      assert.ok(st1After.slots.length > 0, 'Esperava reproduzir D106 na v8.9.9 (slots ainda preenchidos)');
      console.log('   REPRO OK: D106 confirmado na v8.9.9 (calendar_slot_ids permanece preenchido apos delete_contract_cascade)!');
    } else {
      assert.equal(st1After.teacher, null, 'D106: st1 calendar_teacher_id deve ser NULL');
      assert.deepEqual(st1After.slots, [], 'D106: st1 calendar_slot_ids deve ser {}');
      assert.equal(st1After.sched, null, 'D106: st1 current_schedule deve ser NULL');
      assert.equal(st1After.days, null, 'D106: st1 current_weekly_days deve ser NULL');
      assert.equal(st1After.time, null, 'D106: st1 current_lesson_time deve ser NULL');

      assert.equal(st3AfterDuo.teacher, null, 'D106 dupla: st3 calendar_teacher_id deve ser NULL');
      assert.deepEqual(st3AfterDuo.slots, [], 'D106 dupla: st3 calendar_slot_ids deve ser {}');

      assert.equal(st2AfterFirst.teacher, TEACHER1, 'D106 2 contratos: st2 deve manter professor do contrato restante');
      assert.deepEqual(st2AfterFirst.slots, [SLOT_MON_08], 'D106 2 contratos: st2 deve sincronizar slot do contrato restante c2a');

      assert.equal(st2AfterBoth.teacher, null, 'D106 2 contratos: apos excluir ambos, teacher deve ser NULL');
      assert.deepEqual(st2AfterBoth.slots, [], 'D106 2 contratos: apos excluir ambos, slots devem ser {}');
      console.log('   OK: D106 passou em todos os 3 cenarios (solo, dupla, 2 contratos)!');
    }

    // =========================================================================
    // TESTE 2 — D104 SUBPROBLEMA: 40 aulas Seg 09:00 (11/01/2027) -> Qua 09:00 a partir de 01/03/2027
    // =========================================================================
    console.log('3) Testando D104 subproblema (40 aulas anuais Seg->Qua a partir de 01/03/2027)...');
    const stD104 = '55555555-5555-4555-8555-555555555504';
    const cD104 = '66666666-6666-4666-8666-666666666605';

    // Calcula exatamente as 40 aulas via calendar_preview (Seg 09:00, inicio 2027-01-11)
    const preview40 = JSON.parse(psql(asRoleSQL('authenticated', ADMIN, `
      SELECT public.calendar_preview('${SCHOOL}', '${TEACHER1}', '2027-01-11', 40, ARRAY['${SLOT_MON_09}']::uuid[], NULL, 'package');
    `)));
    assert.equal(preview40.total, 40, 'Preview deve retornar 40 aulas');
    const contractEndD104 = preview40.end_date;
    console.log(`   Contrato anual 40 aulas (Seg 09:00, inicio 11/01/2027): termino = ${contractEndD104}, puladas = ${JSON.stringify(preview40.skipped_dates)}`);

    psql(`
      INSERT INTO public.students (id, school_id, full_name, calendar_teacher_id, calendar_slot_ids)
      VALUES ('${stD104}', '${SCHOOL}', 'TESTE DEV D104 Anual', '${TEACHER1}', ARRAY['${SLOT_MON_09}']::uuid[]);
      INSERT INTO public.contracts (id, school_id, student_id, kind, status, terms)
      VALUES ('${cD104}', '${SCHOOL}', '${stD104}', 'individual', 'signed',
        jsonb_build_object('teacher_id','${TEACHER1}','course','Ingles','package_name','Anual 40','start_date','2027-01-11','end_date','${contractEndD104}','lessons_count',40,'calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array('${SLOT_MON_09}'))));
    `);
    for (let i = 0; i < preview40.lessons.length; i++) {
      const l = preview40.lessons[i];
      psql(`
        INSERT INTO public.calendar_lessons (school_id, contract_id, student_id, teacher_id, slot_id, lesson_number, scheduled_date, start_time, original_date, original_time, duration_minutes, status)
        VALUES ('${SCHOOL}', '${cD104}', '${stD104}', '${TEACHER1}', '${SLOT_MON_09}', ${i + 1}, '${l.date}', '09:00', '${l.date}', '09:00', 50, 'scheduled');
      `);
    }

    if (!REPRO_V899) {
      // Testa a nova RPC de previa antes de confirmar
      const prevChange = JSON.parse(psql(asRoleSQL('authenticated', ADMIN, `
        SELECT public.calendar_preview_student_schedule_change('${SCHOOL}', '${stD104}', '${TEACHER1}', ARRAY['${SLOT_WED_09}']::uuid[], '2027-03-01', NULL);
      `)));
      console.log('   Previa antes de confirmar:', JSON.stringify(prevChange));
      assert.equal(prevChange.will_pending, 2, `D104 previa deve listar exatamente 2 aulas em A reagendar (veio ${prevChange.will_pending})`);
      assert.equal(prevChange.pending_items.length, 2, 'pending_items deve ter 2 itens');
      assert.match(prevChange.pending_items[0].reason, /Tiradentes/i, `Motivo 1 deve citar Tiradentes: ${prevChange.pending_items[0].reason}`);
      assert.match(prevChange.pending_items[1].reason, /ultrapassa o t[eé]rmino do contrato/i, `Motivo 2 deve citar termino do contrato: ${prevChange.pending_items[1].reason}`);
    }

    const resD104 = JSON.parse(psql(asRoleSQL('authenticated', ADMIN, `
      SELECT public.calendar_update_student_schedule('${SCHOOL}', '${stD104}', '${TEACHER1}', ARRAY['${SLOT_WED_09}']::uuid[], '2027-03-01', NULL);
    `)));
    console.log('   Resultado calendar_update_student_schedule:', JSON.stringify(resD104));

    const pendingRows = JSON.parse(psql(`
      SELECT coalesce(json_agg(json_build_object(
        'lesson_number', l.lesson_number,
        'original_date', l.original_date,
        'status', l.status,
        'history_note', (SELECT h.note FROM public.calendar_lesson_history h WHERE h.lesson_id = l.id ORDER BY h.created_at DESC LIMIT 1)
      ) ORDER BY l.lesson_number), '[]'::json)
      FROM public.calendar_lessons l
      WHERE l.contract_id = '${cD104}' AND l.status = 'needs_reschedule';
    `));
    console.log('   Aulas em needs_reschedule:', JSON.stringify(pendingRows, null, 2));

    const endAfterD104 = psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id = '${cD104}';`);
    assert.equal(endAfterD104, contractEndD104, 'D104: end_date do contrato NUNCA pode ser alterado!');
    assert.equal(pendingRows.length, 2, `Esperava exatamente 2 aulas em A reagendar (Tiradentes + ultima semana > end_date), obteve ${pendingRows.length}`);

    if (REPRO_V899) {
      assert.ok(!/Tiradentes/i.test(pendingRows[0].history_note), 'Na v8.9.9, motivo era generico sem citar Tiradentes');
      console.log('   REPRO OK: D104 subproblema confirmado na v8.9.9 (2 aulas em A reagendar com motivo generico)!');
    } else {
      assert.match(pendingRows[0].history_note, /Tiradentes/i, `D104: historico da aula 1 deve explicar Tiradentes: ${pendingRows[0].history_note}`);
      assert.match(pendingRows[1].history_note, /ultrapassa o t[eé]rmino do contrato/i, `D104: historico da aula 2 deve explicar termino do contrato: ${pendingRows[1].history_note}`);
      console.log('   OK: D104 subproblema explicado com clareza na previa e no historico (sem alterar end_date)!');
    }

    // =========================================================================
    // TESTE 3 — D103: Determinismo calendar_preview em 10 alternancias de start_date
    // =========================================================================
    console.log('4) Testando D103 (determinismo SQL calendar_preview em 10 alternancias)...');
    const results11 = new Set();
    const results18 = new Set();
    for (let k = 0; k < 5; k++) {
      const p11 = JSON.parse(psql(asRoleSQL('authenticated', ADMIN, `
        SELECT public.calendar_preview('${SCHOOL}', '${TEACHER1}', '2027-01-11', 40, ARRAY['${SLOT_MON_08}']::uuid[], NULL, 'package');
      `)));
      const p18 = JSON.parse(psql(asRoleSQL('authenticated', ADMIN, `
        SELECT public.calendar_preview('${SCHOOL}', '${TEACHER1}', '2027-01-18', 40, ARRAY['${SLOT_MON_08}']::uuid[], NULL, 'package');
      `)));
      results11.add(p11.end_date);
      results18.add(p18.end_date);
      assert.ok(Array.isArray(p11.skipped_dates) && p11.skipped_dates.length > 0, 'skipped_dates deve listar bloqueios pulados');
    }
    assert.equal(results11.size, 1, `calendar_preview para 2027-01-11 nao foi deterministico: ${[...results11]}`);
    assert.equal(results18.size, 1, `calendar_preview para 2027-01-18 nao foi deterministico: ${[...results18]}`);
    console.log(`   OK: 10 chamadas deterministicas (11/01 -> ${[...results11][0]}; 18/01 -> ${[...results18][0]})!`);

    // =========================================================================
    // TESTE 4 — D96: Atomicidade de lote em crm_import_leads (120 leads: 50 + abort + reimport 120)
    // =========================================================================
    console.log('5) Testando D96 SQL (atomicidade por lote e reimportacao sem duplicata)...');
    const mkRows = (start, end) => Array.from({ length: end - start + 1 }, (_, i) => {
      const n = start + i;
      return {
        linha: String(n + 1),
        name: `TESTE DEV Lead ${String(n).padStart(3, '0')}`,
        phone: `1199000${String(n).padStart(4, '0')}`,
        crm_origin_ref: `D96-REF-${String(n).padStart(3, '0')}`,
        crm_outcome: 'open',
        crm_source: 'Instagram',
        crm_service: 'Ingles',
        status_original: 'Em contato'
      };
    });
    const chunk1 = mkRows(1, 50);
    const resC1 = JSON.parse(psql(asRoleSQL('authenticated', ADMIN, `
      SELECT public.crm_import_leads('${SCHOOL}', '${JSON.stringify(chunk1).replace(/'/g, "''")}'::jsonb);
    `)));
    assert.equal(resC1.imported, 50, 'Chunk 1 deve importar 50 leads');
    // Reimporta arquivo inteiro (120 linhas em 3 chunks de 50, 50, 20)
    const all120 = mkRows(1, 120);
    let reImp = 0, reDup = 0;
    for (let i = 0; i < all120.length; i += 50) {
      const sl = all120.slice(i, i + 50);
      const r = JSON.parse(psql(asRoleSQL('authenticated', ADMIN, `
        SELECT public.crm_import_leads('${SCHOOL}', '${JSON.stringify(sl).replace(/'/g, "''")}'::jsonb);
      `)));
      reImp += Number(r.imported || 0);
      reDup += Number(r.duplicates || 0);
    }
    assert.equal(reDup, 50, 'Reimportacao deve ignorar 50 duplicados');
    assert.equal(reImp, 70, 'Reimportacao deve importar exatamente os 70 restantes');
    const totalsD96 = JSON.parse(psql(`
      SELECT json_build_object(
        'leads', (SELECT count(*) FROM public.leads WHERE school_id='${SCHOOL}' AND name LIKE 'TESTE DEV Lead %'),
        'acts', (SELECT count(*) FROM public.crm_activities WHERE school_id='${SCHOOL}')
      );
    `));
    assert.equal(totalsD96.leads, 120, 'Total final de leads deve ser exatamente 120');
    assert.equal(totalsD96.acts, 120, 'Cada lead deve ter sua atividade de importacao');
    console.log('   OK: D96 SQL verificado (50 salvos + reimportacao 120 -> 50 dup + 70 novos = 120 total, 120 atividades)!');

    if (!REPRO_V899) {
      // =========================================================================
      // TESTE 5 — GRANTs e SECURITY DEFINER das funcoes da migration 53
      // =========================================================================
      console.log('6) Verificando SECURITY DEFINER, search_path e GRANTs...');
      const fnChecks = JSON.parse(psql(`
        SELECT json_agg(json_build_object(
          'name', p.proname,
          'secdef', p.prosecdef,
          'config', p.proconfig,
          'auth_exec', has_function_privilege('authenticated', p.oid, 'EXECUTE')
        ) ORDER BY p.proname)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('delete_contract_cascade', 'calendar_update_student_schedule', 'calendar_preview_student_schedule_change');
      `));
      for (const f of fnChecks) {
        assert.equal(f.secdef, true, `${f.name} deve ser SECURITY DEFINER`);
        assert.ok(Array.isArray(f.config) && f.config.some(c => c.includes('search_path')), `${f.name} deve fixar search_path`);
        assert.equal(f.auth_exec, true, `${f.name} deve ter GRANT EXECUTE para authenticated`);
      }
      console.log('   OK: Todas as funcoes com SECURITY DEFINER, search_path fixo e GRANT EXECUTE para authenticated!');
    }

    console.log(`\n=== SUCESSO: ${REPRO_V899 ? 'REPRO v8.9.9 concluida!' : 'Todos os testes SQL v8.9.10 passaram!'} ===`);
  } finally {
    stopContainer();
  }
}

run().catch(err => {
  console.error('\nFALHA NOS TESTES SQL:', err);
  process.exit(1);
});
