// Campanella v8.10.2 — Testes SQL Isolados Espelhando Producao (PG15 Docker)
// Cobre: D112 (horario atual do aluno apos cancelamento/aviso/termino/dupla),
// D113 (Ajustar saldo atualiza enrollments.lessons_count sem mudar contracts.terms.lessons_count),
// D114 (aulas de pre-matricula ocultas nas leituras mantendo reserva de horario) e
// preservacao de D74 + idempotencia 2x de sql/58.
// ZERO chamadas ao banco de producao. Dados 100% sinteticos "TESTE DEV".
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_CONTAINER = `campanella-v8102-sql-${process.pid}`;
const PG_DB = 'campanella_v8102_test';

const MIG54 = fs.readFileSync(path.join(ROOT, 'sql/54_upgrade_v8100_enrollments_schema_and_migration.sql'), 'utf8');
const MIG55 = fs.readFileSync(path.join(ROOT, 'sql/55_upgrade_v8100_m22_renumber_and_m19_overflow.sql'), 'utf8');
const MIG56 = fs.readFileSync(path.join(ROOT, 'sql/56_upgrade_v8100_enrollment_lifecycle_and_rpcs.sql'), 'utf8');
const MIG57 = fs.readFileSync(path.join(ROOT, 'sql/57_upgrade_v8101_fix_d109_d110_d111.sql'), 'utf8');
const MIG58 = fs.readFileSync(path.join(ROOT, 'sql/58_upgrade_v8102_fix_d112_d113_d114.sql'), 'utf8');
const REF_SQL = fs.readFileSync(path.join(ROOT, 'sql/_referencia_funcoes_banco_20261209.sql'), 'utf8').replace(/\r\n/g, '\n');

function extractFunction(src, fnPrefix) {
  const chunks = src.split(/^-- Function: /m).slice(1);
  const match = chunks.find(c => c.startsWith(fnPrefix));
  if (!match) throw new Error(`Funcao nao encontrada na referencia: ${fnPrefix}`);
  return match.split('\n').slice(1).join('\n').trim();
}

const BASE_FUNCS = [
  'calendar_is_blocked(',
  'calendar_slot_available(',
  'calendar_preview(',
  'calendar_contract_status_sync(',
  'calendar_student_teacher_on_contract(',
  'mark_contract_closed(',
  'calendar_expire_reservations(',
  'calendar_overview(',
  'calendar_weekly_roster(',
  'calendar_year_summary(',
  'student_portal_view(',
  'student_reports_list(',
  'calendar_unrecorded_lessons(',
  'finalize_external_enrollment(',
  'void_manual_contract('
].map(sig => extractFunction(REF_SQL, sig)).join('\n\n');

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

function psql(sql, { expectError = false } = {}) {
  const args = [
    'exec', '-i', PG_CONTAINER,
    'psql', '-U', 'postgres', '-d', PG_DB,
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
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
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
CREATE TABLE public.school_settings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, owner_name text, overflow_policy text DEFAULT 'to_reschedule', overflow_makeup_days integer DEFAULT 30);
CREATE TABLE public.teachers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, email text, active boolean NOT NULL DEFAULT true, UNIQUE (school_id, id));
CREATE TABLE public.calendar_teacher_users (school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, PRIMARY KEY (school_id, teacher_id, user_id));
CREATE TABLE public.leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, student2_name text, kind text DEFAULT 'individual', phone text, crm_service text, crm_stage text, crm_outcome text DEFAULT 'open', status text DEFAULT 'novo', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.crm_appointments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, teacher_id uuid REFERENCES public.teachers(id), scheduled_at timestamptz NOT NULL, duration_minutes integer NOT NULL DEFAULT 30, state text NOT NULL DEFAULT 'scheduled', note text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.packages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, kind text DEFAULT 'individual', lessons_count integer NOT NULL DEFAULT 15, weekly_frequency integer NOT NULL DEFAULT 1, default_total numeric(12,2) DEFAULT 1500, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.contract_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, kind text DEFAULT 'individual', body_text text, active boolean NOT NULL DEFAULT true);
CREATE TABLE public.interviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id), teacher_id uuid REFERENCES public.teachers(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid UNIQUE REFERENCES public.leads(id), full_name text NOT NULL, cpf text, email text, birth_date date, phone text,
  address text, cep text, is_minor boolean NOT NULL DEFAULT false,
  guardian_name text, guardian_birth_date date, guardian_cpf text, guardian_phone text, guardian_email text, guardian_address text, guardian_cep text,
  calendar_teacher_id uuid REFERENCES public.teachers(id),
  calendar_slot_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  current_schedule jsonb, current_weekly_days integer[], current_lesson_time time,
  active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, id)
);
CREATE TABLE public.contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.leads(id), student_id uuid REFERENCES public.students(id), student2_id uuid REFERENCES public.students(id),
  interview_id uuid REFERENCES public.interviews(id), previous_contract_id uuid REFERENCES public.contracts(id),
  contract_type_id uuid REFERENCES public.contract_types(id),
  kind text NOT NULL DEFAULT 'individual', status text NOT NULL DEFAULT 'signed',
  enrollment_origin text NOT NULL DEFAULT 'new', schedule_from_date date, onboarded_at timestamptz,
  signer_student_index integer DEFAULT 1,
  terms jsonb NOT NULL DEFAULT '{}'::jsonb,
  template_html text NOT NULL DEFAULT '<p>Contrato</p>', template_version text NOT NULL DEFAULT 'v1', owner_name text, owner_signature_png text,
  token_hash text UNIQUE, token_expires_at timestamptz, sent_at timestamptz, signed_at timestamptz,
  signed_name text, student_snapshot jsonb, signature_png text, signed_document_html text, signed_hash text,
  audit jsonb DEFAULT '{}'::jsonb, pdf_url text,
  closed_at timestamptz, closure_reason text, created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, id)
);
CREATE TABLE public.calendar_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  weekday integer, slot_date date, start_time time NOT NULL, duration_minutes integer NOT NULL DEFAULT 60,
  active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid REFERENCES public.teachers(id), start_date date NOT NULL, end_date date NOT NULL,
  start_time time, end_time time, reason text NOT NULL, created_by uuid,
  cancelled_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_student_pauses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  contract_id uuid REFERENCES public.contracts(id) ON DELETE SET NULL,
  teacher_id uuid REFERENCES public.teachers(id),
  start_date date NOT NULL, end_date date NOT NULL, reason text NOT NULL,
  affected_count integer NOT NULL DEFAULT 0, affected_lessons jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), cancelled_at timestamptz
);
CREATE TABLE public.calendar_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id),
  slot_id uuid REFERENCES public.calendar_slots(id),
  lesson_number integer NOT NULL CHECK (lesson_number >= 1 AND lesson_number <= 500),
  scheduled_date date,
  start_time time,
  original_date date NOT NULL,
  original_time time NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 60 CHECK (duration_minutes >= 15 AND duration_minutes <= 240),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('reserved','scheduled','completed','absent_consumed','needs_reschedule','cancelled')),
  manual_override boolean NOT NULL DEFAULT false,
  origin text NOT NULL DEFAULT 'regular' CHECK (origin IN ('regular','after_end','makeup','overflow')),
  makeup_deadline date,
  reservation_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_lesson_active_dates_chk CHECK (
    (status IN ('reserved','scheduled','completed','absent_consumed') AND scheduled_date IS NOT NULL AND start_time IS NOT NULL)
    OR
    (status IN ('needs_reschedule','cancelled') AND scheduled_date IS NULL AND start_time IS NULL)
  ),
  UNIQUE (school_id, contract_id, lesson_number)
);
CREATE TABLE public.calendar_lesson_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  actor_id uuid, event text NOT NULL, old_date date, old_time time, new_date date, new_time time,
  note text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.lesson_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL UNIQUE REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid, content text, homework text, homework_due_date date, student_note text, internal_note text,
  links jsonb NOT NULL DEFAULT '[]'::jsonb, visible_to_student boolean NOT NULL DEFAULT true,
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_by uuid, updated_at timestamptz
);
CREATE TABLE public.lesson_report_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL REFERENCES public.lesson_reports(id) ON DELETE CASCADE, changed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.calendar_legacy_adoptions (school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE, teacher_id uuid NOT NULL REFERENCES public.teachers(id), completed_before_v6 integer DEFAULT 0, adopted_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (school_id, contract_id));
CREATE TABLE public.external_signatures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  provider text DEFAULT 'assinapi', provider_request_id text, environment text DEFAULT 'sandbox',
  source_sha256 text, final_sha256 text, status text DEFAULT 'pending',
  completed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.student_portal_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE, show_lesson_count boolean NOT NULL DEFAULT true,
  revoked_at timestamptz, last_viewed_at timestamptz, view_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.school_licenses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, status text DEFAULT 'active', expires_on date DEFAULT '2099-12-31');

CREATE OR REPLACE FUNCTION public.is_school_admin(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.school_members WHERE school_id = p_school AND user_id = auth.uid() AND role = 'admin');
$$;
CREATE OR REPLACE FUNCTION public.is_school_member(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.school_members WHERE school_id = p_school AND user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM public.calendar_teacher_users WHERE school_id = p_school AND user_id = auth.uid());
$$;
CREATE OR REPLACE FUNCTION public.has_active_school_license(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT true;
$$;
CREATE OR REPLACE FUNCTION public.calendar_can_manage(p_school uuid, p_teacher uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_school_admin(p_school) OR EXISTS (SELECT 1 FROM public.calendar_teacher_users WHERE school_id = p_school AND teacher_id = p_teacher AND user_id = auth.uid());
$$;
GRANT EXECUTE ON FUNCTION public.is_school_admin(uuid) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_school_member(uuid) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_active_school_license(uuid) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_can_manage(uuid, uuid) TO anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon;
`;

function snapshotCounts() {
  return JSON.parse(psql(`
    SELECT json_build_object(
      'contracts', (SELECT count(*) FROM public.contracts),
      'enrollments', (SELECT count(*) FROM public.enrollments),
      'lessons', (SELECT count(*) FROM public.calendar_lessons),
      'history', (SELECT count(*) FROM public.calendar_lesson_history),
      'students', (SELECT count(*) FROM public.students),
      'slots', (SELECT count(*) FROM public.calendar_slots)
    );
  `));
}

async function run() {
  console.log('=== Campanella v8.10.2 — Testes SQL Isolados Espelhando Producao (PG15 Docker) ===');
  startContainer();
  try {
    psql(bootstrapSql);
    psql(BASE_FUNCS);
    psql(MIG54);
    psql(MIG55);
    psql(MIG56);
    psql(MIG57);

    // Triggers reais de producao em public.contracts
    psql(`
      CREATE TRIGGER lock_sent_contract_trg BEFORE UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.lock_sent_contract();
      CREATE TRIGGER zz_mark_contract_closed BEFORE UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.mark_contract_closed();
      CREATE TRIGGER calendar_seed_contract_v6 AFTER INSERT ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_seed_contract();
      CREATE TRIGGER calendar_contract_status_sync_v6 AFTER UPDATE OF status ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_contract_status_sync();
      CREATE TRIGGER calendar_student_teacher_contract_v63 AFTER INSERT OR UPDATE OF student_id, student2_id, status ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_student_teacher_on_contract();
    `);

    const SC_A = '11111111-1111-4111-8111-111111118102';
    const SC_B = '11111111-1111-4111-8111-111111118199';
    const ADM_A = '22222222-2222-4222-8222-222222228102';
    const OUTSIDER = '22222222-2222-4222-8222-222222228199';
    const T1 = '33333333-3333-4333-8333-333333338101';
    const SL_FRI22 = '44444444-4444-4444-8444-444444448105';
    const SL_MON10 = '44444444-4444-4444-8444-444444448101';
    const SL_TUE10 = '44444444-4444-4444-8444-444444448102';
    const SL_WED14 = '44444444-4444-4444-8444-444444448103';
    const SL_THU16 = '44444444-4444-4444-8444-444444448104';
    const SL_SAT09 = '44444444-4444-4444-8444-444444448106';
    const SL_MON15 = '44444444-4444-4444-8444-444444448111';
    const SL_TUE15 = '44444444-4444-4444-8444-444444448112';
    const SL_WED18 = '44444444-4444-4444-8444-444444448113';
    const SL_THU18 = '44444444-4444-4444-8444-444444448114';
    const SL_FRI18 = '44444444-4444-4444-8444-444444448115';

    psql(`
      INSERT INTO auth.users (id, email) VALUES
        ('${ADM_A}', 'admin-v8102@example.invalid'),
        ('${OUTSIDER}', 'outsider@example.invalid');
      INSERT INTO public.schools (id, name, admin_user_id) VALUES
        ('${SC_A}', 'TESTE DEV Escola A', '${ADM_A}'),
        ('${SC_B}', 'TESTE DEV Escola B', '${OUTSIDER}');
      INSERT INTO public.school_members (school_id, user_id, role) VALUES
        ('${SC_A}', '${ADM_A}', 'admin'),
        ('${SC_B}', '${OUTSIDER}', 'admin');
      INSERT INTO public.teachers (id, school_id, name, email) VALUES
        ('${T1}', '${SC_A}', 'TESTE DEV Prof v8102', 'prof-v8102@example.invalid');
      INSERT INTO public.calendar_slots (id, school_id, teacher_id, weekday, start_time, duration_minutes) VALUES
        ('${SL_FRI22}', '${SC_A}', '${T1}', 5, '22:00', 50),
        ('${SL_MON10}', '${SC_A}', '${T1}', 1, '10:00', 50),
        ('${SL_TUE10}', '${SC_A}', '${T1}', 2, '10:00', 50),
        ('${SL_WED14}', '${SC_A}', '${T1}', 3, '14:00', 50),
        ('${SL_THU16}', '${SC_A}', '${T1}', 4, '16:00', 50),
        ('${SL_SAT09}', '${SC_A}', '${T1}', 6, '09:00', 50),
        ('${SL_MON15}', '${SC_A}', '${T1}', 1, '15:00', 50),
        ('${SL_TUE15}', '${SC_A}', '${T1}', 2, '15:00', 50),
        ('${SL_WED18}', '${SC_A}', '${T1}', 3, '18:00', 50),
        ('${SL_THU18}', '${SC_A}', '${T1}', 4, '18:00', 50),
        ('${SL_FRI18}', '${SC_A}', '${T1}', 5, '18:00', 50);
    `);

    const mkStudent = (tag, suffix) => {
      const lid = `90000000-0000-4000-8000-000000000${suffix}`;
      const sid = `50000000-0000-4000-8000-000000000${suffix}`;
      psql(`
        INSERT INTO public.leads (id, school_id, name, status) VALUES ('${lid}', '${SC_A}', 'TESTE DEV ${tag}', 'convertido');
        INSERT INTO public.students (id, school_id, lead_id, full_name) VALUES ('${sid}', '${SC_A}', '${lid}', 'TESTE DEV ${tag}');
      `);
      return { lid, sid };
    };

    // =========================================================================
    // FASE A: REPRODUCAO DOS 3 BUGS NA v8.10.1 (ANTES DE sql/58)
    // =========================================================================
    console.log('\n--- FASE A: REPRODUCAO DOS 3 BUGS NA v8.10.1 (ANTES DE sql/58) ---');

    // REPRO D112 + D113: cria matricula em andamento 15 aulas (11/01..15/03/2027, Sex 22:00)
    const r113 = mkStudent('Repro D113', '113');
    const cR113 = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${SC_A}', '${r113.lid}', '${r113.sid}', 'individual', 'signed', 'ongoing', '2027-01-11',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 15, 'weekly_frequency', 1,
          'start_date', '2027-01-11', 'end_date', '2027-03-15', 'lesson_time', '22:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_FRI22}'), 'calculated_end', '2027-03-15'),
          'ongoing', jsonb_build_object('remaining_lessons', 15, 'lessons_done_before', 0, 'schedule_from_date', '2027-01-11', 'overflow_policy', 'to_reschedule')
        )
      ) RETURNING id;
    `));
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${cR113}', '{"remaining_lessons":17,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV repro D113', false);
    `));
    const reproD113Prof = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${r113.sid}');`)));
    assert.equal(reproD113Prof.contracts[0].total, '15', 'REPRO D113: antes de sql/58, total no perfil continuava 15 mesmo apos ajuste para 17');
    console.log('   [REPRO D113 OK] Na v8.10.1, adjust_ongoing_enrollment 15->17 manteve profile.contracts[0].total = "15".');

    // REPRO D112: cancelar imediatamente -> current_slots fica [] mas contracts[0].slots ainda traz o horario
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.close_enrollment('${cR113}', 'TESTE DEV repro D112', CURRENT_DATE, NULL, NULL, false, NULL);
    `));
    const reproD112Prof = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${r113.sid}');`)));
    assert.equal(reproD112Prof.current_slots.length, 0, 'REPRO D112: banco limpou current_slots');
    assert.equal(reproD112Prof.contracts[0].slots.length, 1, 'REPRO D112: contracts[0].slots ainda continha o horario antigo (origem do fallback na tela)');
    console.log('   [REPRO D112 OK] Na v8.10.1, apos cancelamento imediato current_slots=[] mas contracts[0].slots ainda tinha 1 horario (fallback da tela).');

    // REPRO D114: cria pre-matricula (pre_enrolled) -> aparece em calendar_overview, weekly_roster, year_summary, student_profile, portal e reports!
    const r114 = mkStudent('Repro D114 Pre', '114');
    const tokenR114 = 'a'.repeat(64);
    psql(`
      INSERT INTO public.student_portal_links (school_id, student_id, token_hash)
      VALUES ('${SC_A}', '${r114.sid}', encode(extensions.digest('${tokenR114}', 'sha256'), 'hex'));
    `);
    const cR114 = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, student_snapshot, terms)
      VALUES (
        '${SC_A}', '${r114.lid}', '${r114.sid}', 'individual', 'pre_enrolled', 'new',
        jsonb_build_object('full_name', 'TESTE DEV Repro D114 Pre', 'cpf', '11144477735', 'email', 'r114@example.invalid', 'birth_date', '1995-01-01'),
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 4, 'weekly_frequency', 1,
          'start_date', '2027-04-05', 'end_date', '2027-04-26', 'lesson_time', '10:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_MON10}'), 'calculated_end', '2027-04-26')
        )
      ) RETURNING id;
    `));
    const preOv = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_overview('${SC_A}', '2027-04-01', '2027-04-30', '${T1}');`)));
    const preRoster = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_weekly_roster('${SC_A}', '${T1}');`)));
    const preYear = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_year_summary('${SC_A}', 2027, '${T1}', '${r114.sid}');`)));
    const preProf = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${r114.sid}');`)));
    const prePortal = JSON.parse(psql(asRoleSQL('anon', null, `SELECT public.student_portal_view('${tokenR114}', '2027-04-01', '2027-04-30');`)));
    assert.equal(preOv.lessons.filter(l => l.contract_id === cR114).length, 4, 'REPRO D114: overview mostrava 4 aulas da pre-matricula');
    assert.ok(preRoster.some(r => r.contract_id === cR114), 'REPRO D114: weekly_roster mostrava aluno da pre-matricula');
    assert.equal(preYear.reduce((s, d) => s + d.lessons, 0), 4, 'REPRO D114: year_summary somava 4 aulas da pre-matricula');
    assert.equal(preProf.contracts[0].lessons.length, 4, 'REPRO D114: student_profile mostrava 4 aulas da pre-matricula');
    assert.equal(prePortal.lessons.length, 4, 'REPRO D114: student_portal_view mostrava 4 aulas da pre-matricula');
    console.log('   [REPRO D114 OK] Na v8.10.1, aulas reserved da pre-matricula vazavam em overview, weekly_roster, year_summary, student_profile e portal.');

    // =========================================================================
    // FASE B: APLICAR sql/58 2x SEGUIDAS (TESTE 5 — IDEMPOTENCIA)
    // =========================================================================
    console.log('\n--- FASE B: APLICANDO sql/58 (2x SEGUIDAS — TESTE 5 IDEMPOTENCIA) ---');
    assert.match(MIG58, /NOTIFY\s+pgrst\s*,\s*'reload schema'\s*;/i, 'sql/58 deve terminar com NOTIFY pgrst');
    const beforeCounts = snapshotCounts();
    psql(MIG58);
    psql(MIG58);
    const afterCounts = snapshotCounts();
    assert.deepEqual(afterCounts, beforeCounts, 'sql/58 (2x) NAO pode alterar nenhuma linha de dado');
    console.log('   OK: Teste 5 (Migration 58 2x idempotente, 0 linhas alteradas, NOTIFY pgrst presente) PASSOU!');

    // =========================================================================
    // FASE C: VERIFICACAO POS-sql/58
    // =========================================================================
    console.log('\n--- FASE C: VERIFICACAO POS-sql/58 ---');

    // TESTE 3 (D114): pre_enrolled, ready_manual, conflito mantido, confirm_manual_contract, finalize_external_enrollment, cancel_pending_enrollment, reserva expirada
    console.log('1) Testando D114 completo (pre_enrolled, ready_manual, conflito, assinatura manual, Autentique simulado, cancelar, expirada)...');
    const postPreOv = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_overview('${SC_A}', '2027-04-01', '2027-04-30', '${T1}');`)));
    const postPreRoster = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_weekly_roster('${SC_A}', '${T1}');`)));
    const postPreYear = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_year_summary('${SC_A}', 2027, '${T1}', '${r114.sid}');`)));
    const postPreProf = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${r114.sid}');`)));
    const postPrePortal = JSON.parse(psql(asRoleSQL('anon', null, `SELECT public.student_portal_view('${tokenR114}', '2027-04-01', '2027-04-30');`)));
    const postPreRep = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.student_reports_list('${SC_A}', '${r114.sid}');`)));

    assert.equal(postPreOv.lessons.filter(l => l.contract_id === cR114).length, 0, 'D114: overview NAO mostra aulas de pre_enrolled');
    const ovStEntry = postPreOv.students.find(x => x.contract_id === cR114);
    assert.ok(ovStEntry && ovStEntry.scheduled === 0 && ovStEntry.pending === 0, 'D114: overview.students zera scheduled/pending na pre-matricula');
    assert.ok(!postPreRoster.some(r => r.contract_id === cR114), 'D114: weekly_roster NAO mostra aluno em pre_enrolled');
    assert.equal(postPreYear.reduce((s, d) => s + d.lessons, 0), 0, 'D114: year_summary = 0 na pre-matricula');
    assert.equal(postPreProf.contracts.length, 1, 'D114: contrato continua visivel na aba Contratos do perfil');
    assert.equal(postPreProf.contracts[0].lessons.length, 0, 'D114: lessons=[] no perfil enquanto pre_enrolled');
    assert.equal(postPrePortal.lessons.length, 0, 'D114: portal do aluno oculta aulas na pre-matricula');
    assert.equal(postPreRep.length, 0, 'D114: student_reports_list oculta aulas na pre-matricula');

    // Move para ready_manual -> continua oculto!
    psql(`UPDATE public.contracts SET status = 'ready_manual' WHERE id = '${cR114}';`);
    const readyOv = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_overview('${SC_A}', '2027-04-01', '2027-04-30', '${T1}');`)));
    assert.equal(readyOv.lessons.filter(l => l.contract_id === cR114).length, 0, 'D114: ready_manual continua oculto no overview');

    // 3b) Conflito de horario mantido enquanto pre-matricula ativa!
    const slotAvail = psql(`SELECT public.calendar_slot_available('${SC_A}', '${T1}', '2027-04-05', '10:00', 50);`);
    assert.equal(slotAvail, 'f', 'D114 3b: slot de pre-matricula DEVE continuar bloqueado (reserva mantida)');
    const prevOther = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.calendar_preview('${SC_A}', '${T1}', '2027-04-05', 4, ARRAY['${SL_MON10}']::uuid[], NULL, 'package');
    `)));
    assert.ok(prevOther.lessons[0].date > '2027-04-26', `D114 3b: outro aluno no mesmo slot deve pular as datas reservadas (1a data livre: ${prevOther.lessons[0].date})`);

    // 3c) Marcar como assinado manualmente -> aulas aparecem imediatamente com mesmas datas e numeracao M22!
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.confirm_manual_contract('${cR114}');`));
    const signedOv = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_overview('${SC_A}', '2027-04-01', '2027-04-30', '${T1}');`)));
    const signedRoster = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_weekly_roster('${SC_A}', '${T1}');`)));
    const signedYear = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_year_summary('${SC_A}', 2027, '${T1}', '${r114.sid}');`)));
    const signedProf = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${r114.sid}');`)));
    const signedPortal = JSON.parse(psql(asRoleSQL('anon', null, `SELECT public.student_portal_view('${tokenR114}', '2027-04-01', '2027-04-30');`)));
    assert.equal(signedOv.lessons.filter(l => l.contract_id === cR114).length, 4, 'D114 3c: apos assinatura manual, 4 aulas aparecem no overview');
    assert.ok(signedRoster.some(r => r.contract_id === cR114), 'D114 3c: apos assinatura manual, aparece na grade semanal');
    assert.equal(signedYear.reduce((s, d) => s + d.lessons, 0), 4, 'D114 3c: apos assinatura manual, 4 aulas no resumo anual');
    assert.deepEqual(signedProf.contracts[0].lessons.map(l => l.number), [1, 2, 3, 4], 'D114 3c: numeracao M22 1..4 preservada');
    assert.equal(signedPortal.lessons.length, 4, 'D114 3c: portal mostra 4 aulas apos assinatura');

    // 3d) Autentique simulado (finalize_external_enrollment)
    const stAut = mkStudent('D114 Autentique', '115');
    const cAut = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, student_snapshot, terms)
      VALUES (
        '${SC_A}', '${stAut.lid}', '${stAut.sid}', 'individual', 'sent', 'new',
        jsonb_build_object('full_name', 'TESTE DEV D114 Autentique'),
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 3, 'weekly_frequency', 1,
          'start_date', '2027-05-04', 'end_date', '2027-05-18', 'lesson_time', '10:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_TUE10}'), 'calculated_end', '2027-05-18')
        )
      ) RETURNING id;
    `));
    const autOvBefore = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_overview('${SC_A}', '2027-05-01', '2027-05-31', '${T1}');`)));
    assert.equal(autOvBefore.lessons.filter(l => l.contract_id === cAut).length, 0, 'D114 3d: sent (aguardando Autentique) oculto');
    const extSigId = psql(`
      INSERT INTO public.external_signatures (school_id, contract_id, provider_request_id, status, completed_at)
      VALUES ('${SC_A}', '${cAut}', 'sim-aut-8102', 'completed', now()) RETURNING id;
    `);
    psql(`SELECT public.finalize_external_enrollment('${extSigId}');`);
    const autOvAfter = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_overview('${SC_A}', '2027-05-01', '2027-05-31', '${T1}');`)));
    assert.equal(autOvAfter.lessons.filter(l => l.contract_id === cAut).length, 3, 'D114 3d: apos finalize_external_enrollment, 3 aulas aparecem');

    // 3f) cancel_pending_enrollment cancela reservas e libera horario
    const stCanPre = mkStudent('D114 CancelPre', '116');
    const cCanPreRow = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, terms)
      VALUES (
        '${SC_A}', '${stCanPre.lid}', '${stCanPre.sid}', 'individual', 'pre_enrolled', 'new',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 3, 'weekly_frequency', 1,
          'start_date', '2027-05-05', 'end_date', '2027-05-19', 'lesson_time', '14:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_WED14}'), 'calculated_end', '2027-05-19')
        )
      ) RETURNING json_build_object('id', id, 'enrollment_id', enrollment_id);
    `)));
    assert.equal(psql(`SELECT public.calendar_slot_available('${SC_A}', '${T1}', '2027-05-05', '14:00', 50);`), 'f');
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.cancel_pending_enrollment('${SC_A}', '${cCanPreRow.enrollment_id}');`));
    assert.equal(psql(`SELECT public.calendar_slot_available('${SC_A}', '${T1}', '2027-05-05', '14:00', 50);`), 't', 'D114 3f: cancel_pending_enrollment libera horario');
    assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${cCanPreRow.id}' AND status <> 'cancelled';`)), 0, 'D114 3f: todas aulas reservadas canceladas');

    // 3h) Reserva expirada (reservation_expires_at no passado)
    const stExp = mkStudent('D114 Expirada', '117');
    const cExp = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, student_snapshot, terms)
      VALUES (
        '${SC_A}', '${stExp.lid}', '${stExp.sid}', 'individual', 'pre_enrolled', 'new',
        jsonb_build_object('full_name', 'TESTE DEV D114 Expirada', 'cpf', '11144477735', 'email', 'exp@example.invalid', 'birth_date', '1995-01-01'),
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 2, 'weekly_frequency', 1,
          'start_date', '2027-06-03', 'end_date', '2027-06-10', 'lesson_time', '16:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_THU16}'), 'calculated_end', '2027-06-10')
        )
      ) RETURNING id;
    `));
    psql(`UPDATE public.calendar_lessons SET reservation_expires_at = now() - interval '1 day' WHERE contract_id = '${cExp}';`);
    assert.equal(psql(`SELECT public.calendar_slot_available('${SC_A}', '${T1}', '2027-06-03', '16:00', 50);`), 't', 'D114 3h: reserva expirada libera horario para outro aluno');
    psql(`SELECT public.calendar_expire_reservations('${T1}');`);
    const expOv = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_overview('${SC_A}', '2027-06-01', '2027-06-30', '${T1}');`)));
    assert.equal(expOv.lessons.filter(l => l.contract_id === cExp).length, 0, 'D114 3h: aulas needs_reschedule de pre-matricula expirada NAO aparecem em A reagendar antes da assinatura');
    psql(`UPDATE public.contracts SET status = 'ready_manual' WHERE id = '${cExp}';`);
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.confirm_manual_contract('${cExp}');`));
    const expSignedProf = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${stExp.sid}');`)));
    assert.equal(expSignedProf.contracts[0].lessons.filter(l => l.status === 'needs_reschedule').length, 2, 'D114 3h: apos assinatura, aulas expiradas aparecem em needs_reschedule');
    console.log('   OK: Teste 3 (D114 completo) PASSOU!');

    // TESTE 2 (D113): aumentar 15->17, reduzir 17->14, done_before=22 (37->39), contrato assinado imutavel, nao ajustada intacta
    console.log('2) Testando D113 completo (15->17, 17->14, done_before=22 -> 39, contrato assinado intacto)...');
    const st113 = mkStudent('D113 Saldo', '118');
    const token113 = 'b'.repeat(64);
    psql(`
      INSERT INTO public.student_portal_links (school_id, student_id, token_hash)
      VALUES ('${SC_A}', '${st113.sid}', encode(extensions.digest('${token113}', 'sha256'), 'hex'));
    `);
    const c113 = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${SC_A}', '${st113.lid}', '${st113.sid}', 'individual', 'signed', 'ongoing', '2027-01-11',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 15, 'weekly_frequency', 1,
          'start_date', '2027-01-11', 'end_date', '2027-03-15', 'lesson_time', '22:00', 'total_amount', 1500,
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_FRI22}'), 'calculated_end', '2027-03-15'),
          'ongoing', jsonb_build_object('remaining_lessons', 15, 'lessons_done_before', 0, 'schedule_from_date', '2027-01-11', 'overflow_policy', 'to_reschedule')
        )
      ) RETURNING id;
    `));
    const beforeContractSnap = JSON.parse(psql(`SELECT json_build_object('lc', terms->>'lessons_count', 'start', terms->>'start_date', 'end', terms->>'end_date', 'total_amount', terms->>'total_amount') FROM public.contracts WHERE id = '${c113}';`));

    // 2a: 15 -> 17
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.adjust_ongoing_enrollment('${c113}', '{"remaining_lessons":17,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV 15->17', false);`));
    const p17 = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${st113.sid}');`)));
    const port17 = JSON.parse(psql(asRoleSQL('anon', null, `SELECT public.student_portal_view('${token113}', '2027-01-01', '2027-04-30');`)));
    assert.equal(p17.contracts[0].total, '17', 'D113 2a: perfil mostra 17 aulas contratadas');
    assert.equal(p17.contracts[0].contract_total, '15', 'D113 2a: contract_total preserva 15 original');
    assert.equal(port17.progress.total, 17, 'D113 2a: portal do aluno acompanha total 17 da matricula');

    // 2b: 17 -> 14
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.adjust_ongoing_enrollment('${c113}', '{"remaining_lessons":14,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV 17->14', false);`));
    const p14 = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${st113.sid}');`)));
    assert.equal(p14.contracts[0].total, '14', 'D113 2b: perfil mostra 14 apos reducao');

    // 2d: contrato assinado intacto (terms.lessons_count, start_date, end_date, total_amount)
    const afterContractSnap = JSON.parse(psql(`SELECT json_build_object('lc', terms->>'lessons_count', 'start', terms->>'start_date', 'end', terms->>'end_date', 'total_amount', terms->>'total_amount') FROM public.contracts WHERE id = '${c113}';`));
    assert.deepEqual(afterContractSnap, beforeContractSnap, 'D113 2d: terms.lessons_count e demais clausulas do contrato assinado NAO mudaram');

    // 2c: matricula em andamento com 22 aulas antes + 15 restantes (=37), ajuste saldo 15 -> 17 (=39) usando calendar_adjust_ongoing_balance
    const st113b = mkStudent('D113 DoneBefore', '119');
    const c113b = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${SC_A}', '${st113b.lid}', '${st113b.sid}', 'individual', 'signed', 'ongoing', '2027-01-11',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 37, 'weekly_frequency', 1,
          'start_date', '2026-06-01', 'end_date', '2027-03-15', 'lesson_time', '09:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_SAT09}'), 'calculated_end', '2027-03-15'),
          'ongoing', jsonb_build_object('remaining_lessons', 15, 'lessons_done_before', 22, 'schedule_from_date', '2027-01-11', 'overflow_policy', 'to_reschedule')
        )
      ) RETURNING id;
    `));
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_adjust_ongoing_balance('${c113b}', '{"remaining_lessons":17,"lessons_done_before":22,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV 22+17=39', false);`));
    const p39 = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${st113b.sid}');`)));
    assert.equal(p39.contracts[0].total, '39', 'D113 2c: 22 antes + 17 restantes = 39 no perfil');
    assert.equal(psql(`SELECT terms->>'lessons_count' FROM public.contracts WHERE id = '${c113b}';`), '37', 'D113 2c: contracts.terms.lessons_count permaneceu 37');
    console.log('   OK: Teste 2 (D113 completo) PASSOU!');

    // TESTE 1 (D112 SQL): aviso previo antes/depois, termino natural, 2 matriculas (1 cancelada + 1 ativa), dupla
    console.log('3) Testando D112 completo (imediato, aviso previo, termino natural, 2 matriculas e dupla)...');
    // 1b: aviso previo ANTES da data efetiva mantem current_slots
    const stNot = mkStudent('D112 Aviso', '120');
    const cNot = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, terms)
      VALUES (
        '${SC_A}', '${stNot.lid}', '${stNot.sid}', 'individual', 'signed', 'new',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 6, 'weekly_frequency', 1,
          'start_date', '2027-02-01', 'end_date', '2027-03-08', 'lesson_time', '15:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_MON15}'), 'calculated_end', '2027-03-08')
        )
      ) RETURNING id;
    `));
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.close_enrollment('${cNot}', 'TESTE DEV aviso previo', '2027-02-15'::date, NULL, NULL, true, NULL);`));
    const pNot = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${stNot.sid}');`)));
    assert.equal(pNot.current_slots.length, 1, 'D112 1b: aviso previo antes da data efetiva MANTEM current_slots');

    // 1d: termino natural mantem current_slots
    const stNat = mkStudent('D112 Termino', '121');
    const cNat = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, terms)
      VALUES (
        '${SC_A}', '${stNat.lid}', '${stNat.sid}', 'individual', 'signed', 'new',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 4, 'weekly_frequency', 1,
          'start_date', '2027-02-02', 'end_date', '2027-02-23', 'lesson_time', '15:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_TUE15}'), 'calculated_end', '2027-02-23')
        )
      ) RETURNING id;
    `));
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.close_enrollment('${cNat}', 'term_end', CURRENT_DATE, NULL, NULL, false, NULL);`));
    const pNat = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${stNat.sid}');`)));
    assert.equal(pNat.current_slots.length, 1, 'D112 1d: termino natural MANTEM current_slots (regra da dona)');

    // 1f: aluno com 2 matriculas, cancela 1a -> mantem horario da 2a ativa
    const stTwo = mkStudent('D112 DuasMat', '122');
    const cTwo1 = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, terms)
      VALUES (
        '${SC_A}', '${stTwo.lid}', '${stTwo.sid}', 'individual', 'signed', 'new',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 4, 'weekly_frequency', 1,
          'start_date', '2027-02-03', 'end_date', '2027-02-24', 'lesson_time', '18:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_WED18}'), 'calculated_end', '2027-02-24')
        )
      ) RETURNING id;
    `));
    const cTwo2 = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, terms)
      VALUES (
        '${SC_A}', '${stTwo.lid}', '${stTwo.sid}', 'individual', 'signed', 'new',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Espanhol', 'lessons_count', 4, 'weekly_frequency', 1,
          'start_date', '2027-02-04', 'end_date', '2027-02-25', 'lesson_time', '18:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_THU18}'), 'calculated_end', '2027-02-25')
        )
      ) RETURNING id;
    `));
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.close_enrollment('${cTwo1}', 'TESTE DEV cancela 1a', CURRENT_DATE, NULL, NULL, false, NULL);`));
    const pTwo = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${stTwo.sid}');`)));
    assert.equal(pTwo.current_slots.length, 1, 'D112 1f: aluno com 2a matricula ativa mantem 1 slot');
    assert.equal(pTwo.current_slots[0].id, SL_THU18, 'D112 1f: slot mantido e exatamente o da matricula ativa (Qui 18:00)');

    // 1g: dupla -> ambos os alunos tem o slot enquanto ativa e ambos ficam sem slot ao cancelar imediatamente
    const duo1 = mkStudent('D112 Dupla 1', '123');
    const duo2 = mkStudent('D112 Dupla 2', '124');
    const cDuo = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, student2_id, kind, status, enrollment_origin, terms)
      VALUES (
        '${SC_A}', '${duo1.lid}', '${duo1.sid}', '${duo2.sid}', 'dupla', 'signed', 'new',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 4, 'weekly_frequency', 1,
          'start_date', '2027-02-05', 'end_date', '2027-02-26', 'lesson_time', '18:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_FRI18}'), 'calculated_end', '2027-02-26')
        )
      ) RETURNING id;
    `));
    assert.equal(JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${duo1.sid}');`))).current_slots.length, 1);
    assert.equal(JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${duo2.sid}');`))).current_slots.length, 1);
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.close_enrollment('${cDuo}', 'TESTE DEV cancela dupla', CURRENT_DATE, NULL, NULL, false, NULL);`));
    assert.equal(JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${duo1.sid}');`))).current_slots.length, 0, 'D112 1g: aluno 1 da dupla sem slot apos cancelamento');
    assert.equal(JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_student_profile('${SC_A}', '${duo2.sid}');`))).current_slots.length, 0, 'D112 1g: aluno 2 da dupla sem slot apos cancelamento');
    console.log('   OK: Teste 1 (D112 SQL: imediato, aviso previo, termino natural, 2 matriculas e dupla) PASSOU!');

    // Preservacao D74 em calendar_year_summary: outsider de outra escola bloqueado!
    console.log('4) Verificando preservacao de D74 em calendar_year_summary e GRANTs...');
    const d74Err = psql(asRoleSQL('authenticated', OUTSIDER, `SELECT public.calendar_year_summary('${SC_A}', 2027);`), { expectError: true });
    assert.match(d74Err, /Sem acesso a esta escola/i, 'D74: usuario de outra escola DEVE ser bloqueado em calendar_year_summary');
    const anonOvErr = psql(asRoleSQL('anon', null, `SELECT public.calendar_overview('${SC_A}', '2027-01-01', '2027-01-31');`), { expectError: true });
    assert.match(anonOvErr, /permission denied/i, 'anon deve continuar bloqueado em calendar_overview');
    console.log('   OK: D74 e GRANTs preservados!');

    console.log('\n=== SUCESSO: TODOS OS TESTES SQL ISOLADOS v8.10.2 PASSARAM! ===');
  } finally {
    stopContainer();
  }
}

run().catch(err => {
  console.error('\nFALHA NOS TESTES SQL v8.10.2:', err);
  process.exit(1);
});
