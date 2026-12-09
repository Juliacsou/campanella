// Testes SQL isolados em PostgreSQL 15 (Docker local) para Campanella v8.10.0
// Cobre: M23 (separacao enrollments 1:1 contracts, migracao + idempotencia 2x, RLS multi-escola,
//        imutabilidade contrato assinado, revogacao delete_contract_cascade/void_manual_contract,
//        delete_enrollment_cascade, cancel_pending_enrollment, close_enrollment aviso previo vs termino,
//        assinatura manual + Autentique simulado + dupla + onboarding + rematricula + aditivo),
//        M19/D108 (excedentes: somente schedule_after_end e to_reschedule criando needs_reschedule reais),
//        M22 (_renumber_enrollment_lessons em reagendar, pular, pausar, bloqueio, cancelar, alterar horarios, ongoing).
// ZERO acesso a producao. Remove o container Docker ao terminar.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_CONTAINER = 'campanella_v8100_sql_pg';
const PG_DB = 'campanella_v8100_test';

const MIG54 = fs.readFileSync(path.join(ROOT_DIR, 'sql/54_upgrade_v8100_enrollments_schema_and_migration.sql'), 'utf8');
const MIG55 = fs.readFileSync(path.join(ROOT_DIR, 'sql/55_upgrade_v8100_m22_renumber_and_m19_overflow.sql'), 'utf8');
const MIG56 = fs.readFileSync(path.join(ROOT_DIR, 'sql/56_upgrade_v8100_enrollment_lifecycle_and_rpcs.sql'), 'utf8');
const REF_SQL = fs.readFileSync(path.join(ROOT_DIR, 'sql/_referencia_funcoes_banco_20261204.sql'), 'utf8');
const MIG52 = fs.readFileSync(path.join(ROOT_DIR, 'sql/52_upgrade_v899_bugfixes.sql'), 'utf8');
const MIG53 = fs.readFileSync(path.join(ROOT_DIR, 'sql/53_upgrade_v8910_bugfixes.sql'), 'utf8');

function extractFunction(src, signaturePrefix) {
  const start = src.indexOf(signaturePrefix);
  if (start < 0) throw new Error(`Funcao nao encontrada na referencia: ${signaturePrefix}`);
  const endMarker = '$function$;';
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Fim da funcao nao encontrado para: ${signaturePrefix}`);
  return src.slice(start, end + endMarker.length);
}

const BASE_FUNCS = [
  'CREATE OR REPLACE FUNCTION public.calendar_is_blocked(',
  'CREATE OR REPLACE FUNCTION public.calendar_slot_available(',
  'CREATE OR REPLACE FUNCTION public.calendar_preview(',
  'CREATE OR REPLACE FUNCTION public.calendar_contract_status_sync(',
  'CREATE OR REPLACE FUNCTION public.calendar_student_teacher_on_contract(',
  'CREATE OR REPLACE FUNCTION public.mark_contract_closed(',
  'CREATE OR REPLACE FUNCTION public.void_manual_contract(',
  'CREATE OR REPLACE FUNCTION public.record_assinapi_event(',
  'CREATE OR REPLACE FUNCTION public.calendar_estimate_remaining('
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
END $$;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.role', true), ''); $$;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users(id), email text, full_name text);
CREATE TABLE public.schools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, admin_user_id uuid REFERENCES auth.users(id),
  deletion_requested_at timestamptz, deletion_started_at timestamptz, deletion_due_at timestamptz
);
CREATE TABLE public.school_deletion_audit (school_id uuid PRIMARY KEY, school_name text, requested_at timestamptz);
CREATE TABLE public.school_members (school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, role text NOT NULL DEFAULT 'admin', PRIMARY KEY (school_id, user_id));
CREATE TABLE public.school_settings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, owner_name text, overflow_policy text DEFAULT 'to_reschedule', overflow_makeup_days integer DEFAULT 30);
CREATE TABLE public.teachers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, email text, active boolean NOT NULL DEFAULT true, UNIQUE (school_id, id));
CREATE TABLE public.calendar_teacher_users (school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, PRIMARY KEY (school_id, teacher_id, user_id));
CREATE TABLE public.teacher_access_codes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE);
CREATE TABLE public.crm_pipeline_columns (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, position integer NOT NULL DEFAULT 1, auto_trigger text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL, student2_name text, kind text DEFAULT 'individual', phone text, guardian_name text,
  source text, crm_source text, crm_service text, crm_region text, crm_first_contact_on date, crm_last_contact_on date,
  crm_column_id uuid REFERENCES public.crm_pipeline_columns(id) ON DELETE SET NULL,
  crm_stage text, crm_outcome text DEFAULT 'open', crm_archived_at timestamptz, crm_loss_reason text, crm_origin_ref text,
  status text DEFAULT 'novo', ficha_iniciada_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.crm_activities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, kind text NOT NULL, title text NOT NULL, details text, actor_id uuid, occurred_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.crm_followups (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, due_on date NOT NULL, channel text, note text, state text NOT NULL DEFAULT 'pending', done_on date, created_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.crm_appointments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, teacher_id uuid REFERENCES public.teachers(id), scheduled_at timestamptz NOT NULL, duration_minutes integer NOT NULL DEFAULT 30, state text NOT NULL DEFAULT 'scheduled', note text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.packages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, kind text DEFAULT 'individual', duration_type text, duration_months integer, lessons_count integer NOT NULL DEFAULT 40, weekly_frequency integer NOT NULL DEFAULT 1, default_total numeric(12,2) DEFAULT 4000, contract_type_id uuid, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.contract_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, kind text DEFAULT 'individual', body_text text, version text DEFAULT 'v1', active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.interviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.leads(id), package_id uuid REFERENCES public.packages(id),
  interviewer_id uuid, teacher_id uuid REFERENCES public.teachers(id), course text, lessons_count integer,
  weekly_frequency integer, calendar_slot_ids uuid[], weekly_days integer[], lesson_time time, lesson_schedule jsonb,
  start_date date, end_date date, total_amount numeric(12,2), total_extenso text, installments integer,
  installment_amount numeric(12,2), first_installment_amount numeric(12,2), first_due_date date, payment_method text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.interview_invites (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE, teacher_id uuid REFERENCES public.teachers(id), token_hash text NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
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
  lead_id uuid REFERENCES public.leads(id), student_id uuid REFERENCES public.students(id), student2_id uuid REFERENCES public.students(id),
  interview_id uuid REFERENCES public.interviews(id), previous_contract_id uuid REFERENCES public.contracts(id),
  contract_type_id uuid REFERENCES public.contract_types(id),
  kind text NOT NULL DEFAULT 'individual', status text NOT NULL DEFAULT 'signed',
  enrollment_origin text DEFAULT 'new', schedule_from_date date, onboarded_at timestamptz,
  signer_student_index integer DEFAULT 1,
  terms jsonb NOT NULL DEFAULT '{}'::jsonb,
  template_html text, template_version text, owner_name text, owner_signature_png text,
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
  start_time time, end_time time, reason text NOT NULL, created_by uuid, is_historical boolean DEFAULT false,
  source text DEFAULT 'manual', affected_count integer DEFAULT 0, affected_lessons jsonb DEFAULT '[]'::jsonb,
  cancelled_at timestamptz, cancelled_by uuid, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_student_pauses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  contract_id uuid REFERENCES public.contracts(id) ON DELETE SET NULL,
  teacher_id uuid REFERENCES public.teachers(id),
  start_date date NOT NULL, end_date date NOT NULL, reason text NOT NULL,
  affected_count integer NOT NULL DEFAULT 0, affected_lessons jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), cancelled_at timestamptz, cancelled_by uuid
);
CREATE TABLE public.calendar_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id),
  slot_id uuid REFERENCES public.calendar_slots(id),
  lesson_number integer NOT NULL CHECK (lesson_number >= 1 AND lesson_number <= 500),
  scheduled_date date, start_time time, original_date date, original_time time,
  duration_minutes integer NOT NULL DEFAULT 60, status text NOT NULL DEFAULT 'scheduled',
  manual_override boolean NOT NULL DEFAULT false, origin text DEFAULT 'regular' CHECK (origin IN ('regular','after_end','makeup','overflow')),
  makeup_deadline date, reservation_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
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
CREATE TABLE public.lesson_report_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL REFERENCES public.lesson_reports(id) ON DELETE CASCADE,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_legacy_adoptions (
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  completed_before_v6 integer NOT NULL DEFAULT 0, created_by uuid, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.external_signatures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'assinapi', provider_request_id text, environment text NOT NULL DEFAULT 'sandbox',
  status text NOT NULL DEFAULT 'sent', signing_url text, signer_names jsonb NOT NULL DEFAULT '[]'::jsonb,
  sent_at timestamptz, completed_at timestamptz, verification_url text, final_sha256 text, source_sha256 text,
  backup_status text NOT NULL DEFAULT 'none', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.assinapi_webhook_events (event_id text PRIMARY KEY, request_id text, event_type text, created_at timestamptz NOT NULL DEFAULT now());

CREATE OR REPLACE FUNCTION public.is_school_admin(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.schools s WHERE s.id = p_school AND s.admin_user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM public.school_members m WHERE m.school_id = p_school AND m.user_id = auth.uid() AND m.role = 'admin');
$$;
CREATE OR REPLACE FUNCTION public.is_school_member(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_school_admin(p_school)
      OR EXISTS (SELECT 1 FROM public.school_members m WHERE m.school_id = p_school AND m.user_id = auth.uid());
$$;
CREATE OR REPLACE FUNCTION public.calendar_is_teacher(p_school uuid, p_teacher uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.calendar_teacher_users tu WHERE tu.school_id = p_school AND tu.teacher_id = p_teacher AND tu.user_id = auth.uid());
$$;
CREATE OR REPLACE FUNCTION public.has_active_school_license(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$ SELECT true; $$;
CREATE OR REPLACE FUNCTION public.calendar_can_manage(p_school uuid, p_teacher uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_school_admin(p_school) OR public.calendar_is_teacher(p_school, p_teacher);
$$;
CREATE OR REPLACE FUNCTION public.calendar_expire_reservations(p_teacher uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$ BEGIN RETURN; END; $$;
CREATE OR REPLACE FUNCTION public.stamp_updated_at() RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
CREATE OR REPLACE FUNCTION public.prevent_school_transfer() RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$ BEGIN IF NEW.school_id IS DISTINCT FROM OLD.school_id THEN RAISE EXCEPTION 'Nao permitido transferir escola'; END IF; RETURN NEW; END; $$;
CREATE OR REPLACE FUNCTION public.enforce_school_license_write() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$ BEGIN RETURN COALESCE(NEW, OLD); END; $$;

GRANT SELECT, INSERT, UPDATE ON public.contracts TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.students TO authenticated;
GRANT SELECT ON public.calendar_lessons TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_school_admin(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_school_member(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_is_teacher(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_active_school_license(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_can_manage(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_expire_reservations(uuid) TO authenticated, service_role;
`;

const SC_A = '11111111-1111-4111-8111-11111111110a';
const SC_B = '11111111-1111-4111-8111-11111111110b';
const ADM_A = '22222222-2222-4222-8222-22222222220a';
const ADM_B = '22222222-2222-4222-8222-22222222220b';
const USER_NONADMIN = '22222222-2222-4222-8222-22222222220c';
const T1 = '44444444-4444-4444-8444-444444444401';
const T2 = '44444444-4444-4444-8444-444444444402';
const SL_MON = '77777777-7777-4777-8777-777777777701';
const SL_TUE = '77777777-7777-4777-8777-777777777702';
const SL_WED = '77777777-7777-4777-8777-777777777703';
const SL_THU = '77777777-7777-4777-8777-777777777704';
const SL_FRI = '77777777-7777-4777-8777-777777777705';
const SL_T2_MON = '77777777-7777-4777-8777-777777777706';
const PKG_4 = '88888888-8888-4888-8888-888888888804';
const CT_IND = '99999999-9999-4999-8999-999999999901';
const CT_DUO = '99999999-9999-4999-8999-999999999902';

function seedPreMigrationData() {
  psql(`
    INSERT INTO auth.users (id, email) VALUES
      ('${ADM_A}', 'adm-a@example.invalid'),
      ('${ADM_B}', 'adm-b@example.invalid'),
      ('${USER_NONADMIN}', 'prof@example.invalid');
    INSERT INTO public.profiles (id, email, full_name) VALUES
      ('${ADM_A}', 'adm-a@example.invalid', 'TESTE DEV Admin A'),
      ('${ADM_B}', 'adm-b@example.invalid', 'TESTE DEV Admin B'),
      ('${USER_NONADMIN}', 'prof@example.invalid', 'TESTE DEV Nao Admin');
    INSERT INTO public.schools (id, name, admin_user_id) VALUES
      ('${SC_A}', 'TESTE DEV Escola A', '${ADM_A}'),
      ('${SC_B}', 'TESTE DEV Escola B', '${ADM_B}');
    INSERT INTO public.school_members (school_id, user_id, role) VALUES
      ('${SC_A}', '${ADM_A}', 'admin'),
      ('${SC_B}', '${ADM_B}', 'admin');
    INSERT INTO public.school_settings (school_id, owner_name) VALUES ('${SC_A}', 'TESTE DEV Diretoria');
    INSERT INTO public.teachers (id, school_id, name, email) VALUES
      ('${T1}', '${SC_A}', 'TESTE DEV Prof Ana', 'ana@example.invalid'),
      ('${T2}', '${SC_A}', 'TESTE DEV Prof Bruno', 'bruno@example.invalid');
    INSERT INTO public.calendar_teacher_users (school_id, teacher_id, user_id) VALUES ('${SC_A}', '${T1}', '${USER_NONADMIN}');
    INSERT INTO public.calendar_slots (id, school_id, teacher_id, weekday, start_time, duration_minutes) VALUES
      ('${SL_MON}', '${SC_A}', '${T1}', 1, '09:00', 60),
      ('${SL_TUE}', '${SC_A}', '${T1}', 2, '09:00', 60),
      ('${SL_WED}', '${SC_A}', '${T1}', 3, '09:00', 60),
      ('${SL_THU}', '${SC_A}', '${T1}', 4, '09:00', 60),
      ('${SL_FRI}', '${SC_A}', '${T1}', 5, '09:00', 60),
      ('${SL_T2_MON}', '${SC_A}', '${T2}', 1, '10:00', 60);
    INSERT INTO public.contract_types (id, school_id, name, kind, body_text) VALUES
      ('${CT_IND}', '${SC_A}', 'Padrao Ind', 'individual', 'Contrato {{nome}}'),
      ('${CT_DUO}', '${SC_A}', 'Padrao Dupla', 'dupla', 'Contrato dupla {{nome}}');
    INSERT INTO public.packages (id, school_id, name, kind, lessons_count, weekly_frequency, default_total, contract_type_id) VALUES
      ('${PKG_4}', '${SC_A}', 'TESTE DEV Pacote 4', 'individual', 4, 1, 800, '${CT_IND}');

    -- Seed de TODOS os tipos de contratos ANTES da migracao 54 (Teste 15):
    -- pre_enrolled, ready_manual, sent (com student_id NULL!), signed ativo, signed agendado, signed expirado,
    -- closed, superseded, void, ongoing, preexisting, dupla, renewal
    INSERT INTO public.students (id, school_id, full_name, calendar_teacher_id, calendar_slot_ids) VALUES
      ('50000001-0000-4000-8000-000000000001', '${SC_A}', 'TESTE DEV Mig Ativo', '${T1}', ARRAY['${SL_MON}']::uuid[]),
      ('50000002-0000-4000-8000-000000000002', '${SC_A}', 'TESTE DEV Mig Dupla 2', '${T1}', ARRAY['${SL_MON}']::uuid[]),
      ('50000003-0000-4000-8000-000000000003', '${SC_A}', 'TESTE DEV Mig Outro', '${T1}', ARRAY['${SL_TUE}']::uuid[]);

    INSERT INTO public.contracts (id, school_id, student_id, student2_id, kind, status, enrollment_origin, previous_contract_id, terms) VALUES
      ('60000001-0000-4000-8000-000000000001', '${SC_A}', '50000001-0000-4000-8000-000000000001', NULL, 'individual', 'pre_enrolled', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2027-01-11","end_date":"2027-06-30","lessons_count":20}'),
      ('60000002-0000-4000-8000-000000000002', '${SC_A}', '50000001-0000-4000-8000-000000000001', NULL, 'individual', 'ready_manual', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2027-01-11","end_date":"2027-06-30","lessons_count":20}'),
      ('60000003-0000-4000-8000-000000000003', '${SC_A}', NULL, NULL, 'individual', 'sent', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2027-01-11","end_date":"2027-06-30","lessons_count":20}'),
      ('60000004-0000-4000-8000-000000000004', '${SC_A}', '50000001-0000-4000-8000-000000000001', NULL, 'individual', 'signed', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2026-01-01","end_date":"2027-12-31","lessons_count":40}'),
      ('60000005-0000-4000-8000-000000000005', '${SC_A}', '50000003-0000-4000-8000-000000000003', NULL, 'individual', 'signed', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2027-06-01","end_date":"2027-12-31","lessons_count":20}'),
      ('60000006-0000-4000-8000-000000000006', '${SC_A}', '50000003-0000-4000-8000-000000000003', NULL, 'individual', 'signed', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2025-01-01","end_date":"2025-12-31","lessons_count":20}'),
      ('60000007-0000-4000-8000-000000000007', '${SC_A}', '50000003-0000-4000-8000-000000000003', NULL, 'individual', 'closed', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2026-01-01","end_date":"2026-06-30","lessons_count":20}'),
      ('60000008-0000-4000-8000-000000000008', '${SC_A}', '50000003-0000-4000-8000-000000000003', NULL, 'individual', 'superseded', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2026-01-01","end_date":"2026-06-30","lessons_count":20}'),
      ('60000009-0000-4000-8000-000000000009', '${SC_A}', '50000003-0000-4000-8000-000000000003', NULL, 'individual', 'void', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2026-01-01","end_date":"2026-06-30","lessons_count":20}'),
      ('60000010-0000-4000-8000-000000000010', '${SC_A}', '50000001-0000-4000-8000-000000000001', NULL, 'individual', 'signed', 'ongoing', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2026-01-01","end_date":"2027-06-30","lessons_count":40,"ongoing":{"lessons_done_before":10,"remaining_lessons":30,"overflow_policy":"expire"}}'),
      ('60000011-0000-4000-8000-000000000011', '${SC_A}', '50000001-0000-4000-8000-000000000001', NULL, 'individual', 'signed', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2026-01-01","end_date":"2027-06-30","lessons_count":20,"is_preexisting_contract":true}'),
      ('60000012-0000-4000-8000-000000000012', '${SC_A}', '50000001-0000-4000-8000-000000000001', '50000002-0000-4000-8000-000000000002', 'dupla', 'signed', 'new', NULL, '{"course":"Ingles","teacher_id":"${T1}","start_date":"2026-01-01","end_date":"2027-06-30","lessons_count":20}'),
      ('60000013-0000-4000-8000-000000000013', '${SC_A}', '50000001-0000-4000-8000-000000000001', NULL, 'individual', 'signed', 'new', '60000004-0000-4000-8000-000000000004', '{"course":"Ingles","teacher_id":"${T1}","start_date":"2028-01-01","end_date":"2028-12-31","lessons_count":40}');

    INSERT INTO public.calendar_lessons (id, school_id, contract_id, teacher_id, slot_id, lesson_number, scheduled_date, start_time, original_date, original_time, duration_minutes, status) VALUES
      ('70000001-0000-4000-8000-000000000001', '${SC_A}', '60000004-0000-4000-8000-000000000004', '${T1}', '${SL_MON}', 1, '2026-12-14', '09:00', '2026-12-14', '09:00', 60, 'scheduled'),
      ('70000002-0000-4000-8000-000000000002', '${SC_A}', '60000004-0000-4000-8000-000000000004', '${T1}', '${SL_MON}', 2, '2026-12-21', '09:00', '2026-12-21', '09:00', 60, 'scheduled');
    INSERT INTO public.lesson_reports (id, school_id, lesson_id, contract_id, teacher_id, content) VALUES
      ('71000001-0000-4000-8000-000000000001', '${SC_A}', '70000001-0000-4000-8000-000000000001', '60000004-0000-4000-8000-000000000004', '${T1}', 'Aula teste relatorio');
    INSERT INTO public.calendar_student_pauses (school_id, student_id, contract_id, teacher_id, start_date, end_date, reason) VALUES
      ('${SC_A}', '50000001-0000-4000-8000-000000000001', '60000004-0000-4000-8000-000000000004', '${T1}', '2027-01-01', '2027-01-07', 'Viagem');
    INSERT INTO public.calendar_legacy_adoptions (school_id, contract_id, completed_before_v6) VALUES
      ('${SC_A}', '60000004-0000-4000-8000-000000000004', 0);
    INSERT INTO public.external_signatures (school_id, contract_id, provider_request_id, status) VALUES
      ('${SC_A}', '60000003-0000-4000-8000-000000000003', 'req-autentique-sim-1', 'sent');
  `);
}

async function run() {
  console.log('=== Campanella v8.10.0 — Testes SQL Isolados (PG15 Docker) ===');
  startContainer();
  try {
    psql(bootstrapSql);
    psql(BASE_FUNCS);
    psql(MIG52);
    psql(MIG53);

    // 1) TESTE 15 — Migração de TODOS os tipos + Idempotência 2x + Conferência de contagens
    console.log('1) Semeando dados sinteticos pre-migracao (13 tipos de contrato) e rodando sql/54, 55, 56 (2x)...');
    seedPreMigrationData();
    const beforeCounts = JSON.parse(psql(`
      SELECT json_build_object(
        'contracts', (SELECT count(*) FROM public.contracts),
        'lessons', (SELECT count(*) FROM public.calendar_lessons),
        'reports', (SELECT count(*) FROM public.lesson_reports),
        'pauses', (SELECT count(*) FROM public.calendar_student_pauses),
        'adoptions', (SELECT count(*) FROM public.calendar_legacy_adoptions),
        'ext_sigs', (SELECT count(*) FROM public.external_signatures)
      );
    `));

    // Aplica 1a vez + triggers que simulam o banco real (lock_sent_contract, calendar_seed_contract, calendar_contract_status_sync, mark_contract_closed)
    psql(MIG54);
    psql(MIG55);
    psql(MIG56);
    psql(`
      DROP TRIGGER IF EXISTS lock_sent_contract ON public.contracts;
      CREATE TRIGGER lock_sent_contract BEFORE UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.lock_sent_contract();
      DROP TRIGGER IF EXISTS calendar_seed_contract_v6 ON public.contracts;
      CREATE TRIGGER calendar_seed_contract_v6 AFTER INSERT ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_seed_contract();
      DROP TRIGGER IF EXISTS calendar_contract_status_sync_v6 ON public.contracts;
      CREATE TRIGGER calendar_contract_status_sync_v6 AFTER UPDATE OF status ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_contract_status_sync();
      DROP TRIGGER IF EXISTS zz_mark_contract_closed ON public.contracts;
      CREATE TRIGGER zz_mark_contract_closed BEFORE UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.mark_contract_closed();
      DROP TRIGGER IF EXISTS calendar_student_teacher_contract_v63 ON public.contracts;
      CREATE TRIGGER calendar_student_teacher_contract_v63 AFTER INSERT OR UPDATE OF student_id, student2_id, status ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_student_teacher_on_contract();
    `);
    // Aplica 2a vez (IDEMPOTÊNCIA!)
    psql(MIG54);
    psql(MIG55);
    psql(MIG56);

    const afterCounts = JSON.parse(psql(`
      SELECT json_build_object(
        'contracts', (SELECT count(*) FROM public.contracts),
        'enrollments', (SELECT count(*) FROM public.enrollments),
        'contracts_no_enr', (SELECT count(*) FROM public.contracts WHERE enrollment_id IS NULL),
        'enr_no_contract', (SELECT count(*) FROM public.enrollments e WHERE NOT EXISTS (SELECT 1 FROM public.contracts c WHERE c.enrollment_id = e.id)),
        'lessons', (SELECT count(*) FROM public.calendar_lessons),
        'lessons_no_enr', (SELECT count(*) FROM public.calendar_lessons WHERE enrollment_id IS NULL),
        'reports', (SELECT count(*) FROM public.lesson_reports),
        'reports_no_enr', (SELECT count(*) FROM public.lesson_reports WHERE enrollment_id IS NULL),
        'pauses', (SELECT count(*) FROM public.calendar_student_pauses),
        'pauses_no_enr', (SELECT count(*) FROM public.calendar_student_pauses WHERE contract_id IS NOT NULL AND enrollment_id IS NULL),
        'adoptions', (SELECT count(*) FROM public.calendar_legacy_adoptions),
        'adoptions_no_enr', (SELECT count(*) FROM public.calendar_legacy_adoptions WHERE enrollment_id IS NULL),
        'ext_sigs', (SELECT count(*) FROM public.external_signatures),
        'renewal_linked', (SELECT count(*) FROM public.enrollments WHERE origin = 'renewal' AND previous_enrollment_id IS NOT NULL),
        'origins', (SELECT json_object_agg(origin, cnt) FROM (SELECT origin, count(*) AS cnt FROM public.enrollments GROUP BY origin) x),
        'statuses', (SELECT json_object_agg(status, cnt) FROM (SELECT status, count(*) AS cnt FROM public.enrollments GROUP BY status) y)
      );
    `));
    console.log('   Contagens migracao isolada:', JSON.stringify(afterCounts));
    assert.equal(afterCounts.contracts, beforeCounts.contracts, 'Total de contratos preservado');
    assert.equal(afterCounts.enrollments, beforeCounts.contracts, '1 matricula para cada contrato (13=13)');
    assert.equal(afterCounts.contracts_no_enr, 0, '0 contratos sem matricula');
    assert.equal(afterCounts.enr_no_contract, 0, '0 matriculas sem contrato');
    assert.equal(afterCounts.lessons_no_enr, 0, '0 aulas sem enrollment_id');
    assert.equal(afterCounts.reports_no_enr, 0, '0 lesson_reports sem enrollment_id');
    assert.equal(afterCounts.pauses_no_enr, 0, '0 pausas com contrato sem enrollment_id');
    assert.equal(afterCounts.adoptions_no_enr, 0, '0 adocoes sem enrollment_id');
    assert.equal(afterCounts.renewal_linked, 1, 'Rematricula recebeu previous_enrollment_id');
    assert.equal(afterCounts.origins.ongoing, 1, 'origin=ongoing migrado');
    assert.equal(afterCounts.origins.preexisting, 1, 'origin=preexisting migrado');
    assert.equal(afterCounts.origins.renewal, 1, 'origin=renewal migrado');
    assert.equal(afterCounts.statuses.pending, 3, '3 pending (pre_enrolled, ready_manual, sent)');
    assert.equal(afterCounts.statuses.cancelled, 1, '1 cancelled (void)');
    assert.equal(afterCounts.statuses.closed, 2, '2 closed (closed, superseded)');
    assert.equal(afterCounts.statuses.expired, 1, '1 expired');
    assert.equal(afterCounts.statuses.scheduled, 2, '2 scheduled (futuros 2027-06 e 2028-01)');
    assert.equal(afterCounts.statuses.active, 4, '4 active');
    console.log('   OK: Teste 15 (Migracao + Idempotencia 2x) 100% PASSOU!');

    // 2) TESTE RLS multi-escola em public.enrollments
    console.log('2) Testando RLS multi-escola em public.enrollments...');
    const rlsB = Number(psql(asRoleSQL('authenticated', ADM_B, `SELECT count(*) FROM public.enrollments WHERE school_id = '${SC_A}';`)));
    assert.equal(rlsB, 0, 'Admin da Escola B NAO pode ver matriculas da Escola A');
    const rlsA = Number(psql(asRoleSQL('authenticated', ADM_A, `SELECT count(*) FROM public.enrollments WHERE school_id = '${SC_A}';`)));
    assert.equal(rlsA, 13, 'Admin da Escola A ve suas 13 matriculas');
    console.log('   OK: RLS multi-escola verificado!');

    // 3) TESTE 8 — Nenhuma forma de editar/cancelar/excluir so o contrato por authenticated
    console.log('3) Testando Teste 8 e Teste 6 (imutabilidade contrato assinado + revogacao GRANTs)...');
    const privs = JSON.parse(psql(`
      SELECT json_build_object(
        'del_contract_auth', has_function_privilege('authenticated', 'public.delete_contract_cascade(uuid, uuid)', 'EXECUTE'),
        'void_contract_auth', has_function_privilege('authenticated', 'public.void_manual_contract(uuid)', 'EXECUTE'),
        'del_enr_auth', has_function_privilege('authenticated', 'public.delete_enrollment_cascade(uuid, uuid)', 'EXECUTE'),
        'cancel_pend_auth', has_function_privilege('authenticated', 'public.cancel_pending_enrollment(uuid, uuid)', 'EXECUTE'),
        'table_del_contracts', has_table_privilege('authenticated', 'public.contracts', 'DELETE'),
        'table_del_enrollments', has_table_privilege('authenticated', 'public.enrollments', 'DELETE')
      );
    `));
    assert.equal(privs.del_contract_auth, false, 'delete_contract_cascade NAO pode ter GRANT para authenticated');
    assert.equal(privs.void_contract_auth, false, 'void_manual_contract NAO pode ter GRANT para authenticated');
    assert.equal(privs.del_enr_auth, true, 'delete_enrollment_cascade deve ter GRANT para authenticated');
    assert.equal(privs.cancel_pend_auth, true, 'cancel_pending_enrollment deve ter GRANT para authenticated');
    assert.equal(privs.table_del_contracts, false, 'authenticated NAO pode ter DELETE direto em contracts');
    assert.equal(privs.table_del_enrollments, false, 'authenticated NAO pode ter DELETE direto em enrollments');

    // Tentar alterar contrato assinado diretamente -> BLOQUEADO!
    const errDirectTerms = psql(asRoleSQL('authenticated', ADM_A, `
      UPDATE public.contracts SET terms = terms || '{"total_amount": 9999}'::jsonb WHERE id = '60000004-0000-4000-8000-000000000004';
    `), { expectError: true });
    assert.match(errDirectTerms, /Contrato assinado nao pode ser alterado diretamente/i, `Esperava bloqueio ao editar contrato assinado: ${errDirectTerms}`);

    const errDirectVoid = psql(asRoleSQL('authenticated', ADM_A, `
      UPDATE public.contracts SET status = 'void' WHERE id = '60000001-0000-4000-8000-000000000001';
    `), { expectError: true });
    assert.match(errDirectVoid, /Nao e permitido cancelar o contrato isoladamente/i, `Esperava bloqueio ao cancelar contrato isolado: ${errDirectVoid}`);
    console.log('   OK: Contrato assinado imutavel e 0 caminhos de cancelar/excluir so o contrato!');

    // 4) TESTE 3 — Autentique simulado (record_assinapi_event -> finalize_external_enrollment ativa matricula)
    console.log('4) Testando Teste 3 (Autentique simulado ativa matricula 1:1)...');
    psql(`
      UPDATE public.contracts
         SET student_snapshot = '{"full_name":"TESTE DEV Autentique","cpf":"12345678901","email":"aut@example.invalid","birth_date":"1995-05-10"}'::jsonb
       WHERE id = '60000003-0000-4000-8000-000000000003';
    `);
    psql(`SELECT public.record_assinapi_event('evt-aut-sim-001', 'req-autentique-sim-1', 'document.signed', 'completed', 'https://example.invalid/v', 'sha256test');`);
    const autState = JSON.parse(psql(`
      SELECT json_build_object('c_status', c.status, 'e_status', e.status, 'e_student', e.student_id IS NOT NULL)
        FROM public.contracts c JOIN public.enrollments e ON e.id = c.enrollment_id
       WHERE c.id = '60000003-0000-4000-8000-000000000003';
    `));
    assert.equal(autState.c_status, 'signed', 'Autentique assinou contrato');
    assert.equal(autState.e_status, 'scheduled', 'Autentique ativou/agendou matricula automaticamente');
    assert.equal(autState.e_student, true, 'Autentique populou student_id na matricula');
    console.log('   OK: Teste 3 (Autentique simulado) PASSOU!');

    // 5) TESTE 10 — M19 + D108: Excedentes em matricula em andamento (schedule_after_end vs to_reschedule)
    console.log('5) Testando Teste 10 (M19/D108: excedentes schedule_after_end e to_reschedule)...');
    const stuOv1 = '51000001-0000-4000-8000-000000000001';
    const stuOv2 = '51000002-0000-4000-8000-000000000002';
    psql(`
      INSERT INTO public.students (id, school_id, full_name, calendar_teacher_id, calendar_slot_ids) VALUES
        ('${stuOv1}', '${SC_A}', 'TESTE DEV Excedente AfterEnd', '${T1}', ARRAY['${SL_WED}']::uuid[]),
        ('${stuOv2}', '${SC_A}', 'TESTE DEV Excedente Reschedule', '${T1}', ARRAY['${SL_THU}']::uuid[]);
    `);
    // Janela de 2 semanas (2027-02-01 a 2027-02-14 -> cabem 2 quartas: 03/02 e 10/02), mas remaining_lessons = 5 -> sobram 3 excedentes!
    const cOvAfter = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES ('${SC_A}', '${stuOv1}', 'individual', 'signed', 'ongoing', '2027-02-01',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'enrollment_mode', 'package',
          'start_date', '2026-10-01', 'end_date', '2027-02-14', 'lessons_count', 15,
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_WED}'), 'calculated_end', '2027-02-10'),
          'ongoing', jsonb_build_object('lessons_done_before', 10, 'remaining_lessons', 5, 'overflow_policy', 'schedule_after_end')
        )
      ) RETURNING id;
    `));
    const ovAfterLessons = JSON.parse(psql(`
      SELECT json_agg(json_build_object('num', lesson_number, 'date', scheduled_date, 'status', status, 'origin', origin) ORDER BY lesson_number)
        FROM public.calendar_lessons WHERE contract_id = '${cOvAfter}';
    `));
    assert.equal(ovAfterLessons.length, 5, 'schedule_after_end deve criar todas as 5 aulas (2 regulares + 3 after_end)');
    assert.equal(ovAfterLessons.filter(l => l.origin === 'regular').length, 2, '2 aulas regulares ate o termino');
    assert.equal(ovAfterLessons.filter(l => l.origin === 'after_end').length, 3, '3 aulas apos o termino com origin=after_end');
    assert.deepEqual(ovAfterLessons.map(l => l.num), [11, 12, 13, 14, 15], 'M22 ongoing: numeracao a partir de lessons_done_before + 1 (11..15)');

    // Agora com to_reschedule (e tambem default quando omitido!): 2 quintas (04/02 e 11/02) + 3 em needs_reschedule SEM DATA!
    const cOvResch = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES ('${SC_A}', '${stuOv2}', 'individual', 'signed', 'ongoing', '2027-02-01',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'enrollment_mode', 'package',
          'start_date', '2026-10-01', 'end_date', '2027-02-14', 'lessons_count', 15,
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_THU}'), 'calculated_end', '2027-02-11'),
          'ongoing', jsonb_build_object('lessons_done_before', 10, 'remaining_lessons', 5, 'overflow_policy', 'to_reschedule')
        )
      ) RETURNING id;
    `));
    const ovReschLessons = JSON.parse(psql(`
      SELECT json_agg(json_build_object('num', lesson_number, 'date', scheduled_date, 'status', status, 'origin', origin) ORDER BY lesson_number)
        FROM public.calendar_lessons WHERE contract_id = '${cOvResch}';
    `));
    assert.equal(ovReschLessons.length, 5, 'D108 to_reschedule DEVE criar todas as 5 aulas (2 agendadas + 3 needs_reschedule)');
    assert.equal(ovReschLessons.filter(l => l.status === 'scheduled').length, 2, '2 aulas agendadas');
    assert.equal(ovReschLessons.filter(l => l.status === 'needs_reschedule' && l.date === null && l.origin === 'overflow').length, 3, 'D108: 3 aulas reais em needs_reschedule sem data!');
    assert.deepEqual(ovReschLessons.map(l => l.num), [11, 12, 13, 14, 15], 'M22: needs_reschedule ficam no FIM da numeracao (13, 14, 15)');
    console.log('   OK: Teste 10 (M19/D108 schedule_after_end e to_reschedule) PASSOU!');

    // 6) TESTE 12 + 13 — M22: Reagendar aula 1 para depois da aula 2, pular, pausar, bloqueio, cancelar
    console.log('6) Testando Testes 12 e 13 (M22: reagendar aula 1 -> apos aula 2, bloqueio, pausa, pular)...');
    const stuM22 = '52000001-0000-4000-8000-000000000001';
    psql(`INSERT INTO public.students (id, school_id, full_name, calendar_teacher_id, calendar_slot_ids) VALUES ('${stuM22}', '${SC_A}', 'TESTE DEV M22 Ordem', '${T1}', ARRAY['${SL_FRI}']::uuid[]);`);
    const prevM22 = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_preview('${SC_A}', '${T1}', '2027-04-02', 4, ARRAY['${SL_FRI}']::uuid[], NULL, 'package');`)));
    const cM22 = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, student_id, kind, status, terms)
      VALUES ('${SC_A}', '${stuM22}', 'individual', 'signed',
        jsonb_build_object('teacher_id','${T1}','course','Ingles','enrollment_mode','package','start_date','2027-04-02','end_date','${prevM22.end_date}','lessons_count',4,'calendar_v6',jsonb_build_object('slot_ids',jsonb_build_array('${SL_FRI}'),'calculated_end','${prevM22.end_date}'))
      ) RETURNING id;
    `));
    const m22Init = JSON.parse(psql(`SELECT json_agg(json_build_object('id',id,'num',lesson_number,'date',scheduled_date) ORDER BY lesson_number) FROM public.calendar_lessons WHERE contract_id='${cM22}';`));
    // m22Init[0] = 2027-04-02 (#1), m22Init[1] = 2027-04-09 (#2), m22Init[2] = 2027-04-16 (#3), m22Init[3] = 2027-04-23 (#4)
    // Anexa um lesson_report na antiga aula #1 para provar que o relatorio acompanha o lesson_id!
    psql(`INSERT INTO public.lesson_reports (school_id, lesson_id, contract_id, teacher_id, content) VALUES ('${SC_A}', '${m22Init[0].id}', '${cM22}', '${T1}', 'Relatorio da aula originalmente em 02/04');`);

    // Reagenda a aula #1 (02/04) para 13/04 (Terça — DEPOIS da aula #2 de 09/04 e ANTES da #3 de 16/04!)
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_reschedule('${m22Init[0].id}', '2027-04-13', '09:00', 'Teste M22');`));
    const m22AfterResch = JSON.parse(psql(`SELECT json_agg(json_build_object('id',id,'num',lesson_number,'date',scheduled_date) ORDER BY lesson_number) FROM public.calendar_lessons WHERE contract_id='${cM22}';`));
    assert.equal(m22AfterResch[0].id, m22Init[1].id, 'M22: antiga aula #2 (09/04) virou aula #1!');
    assert.equal(m22AfterResch[0].num, 1);
    assert.equal(m22AfterResch[1].id, m22Init[0].id, 'M22: antiga aula #1 reagendada para 13/04 virou aula #2!');
    assert.equal(m22AfterResch[1].num, 2);
    const repLinked = psql(`SELECT l.lesson_number FROM public.lesson_reports r JOIN public.calendar_lessons l ON l.id = r.lesson_id WHERE r.lesson_id = '${m22Init[0].id}';`);
    assert.equal(Number(repLinked), 2, 'M22: lesson_report acompanha a aula por lesson_id (agora #2)');

    // Cria bloqueio em 09/04 (atinge a atual aula #1 -> vai para needs_reschedule e DEVE ir para o FIM = #4!)
    const blkRes = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_create_block('${SC_A}', '${T1}', '2027-04-09', '2027-04-09', 'TESTE DEV Bloqueio M22');`)));
    const m22AfterBlk = JSON.parse(psql(`SELECT json_agg(json_build_object('id',id,'num',lesson_number,'date',scheduled_date,'status',status) ORDER BY lesson_number) FROM public.calendar_lessons WHERE contract_id='${cM22}';`));
    assert.deepEqual(m22AfterBlk.map(x => x.num), [1, 2, 3, 4], 'M22 apos bloqueio: numeracao consecutiva 1..4');
    assert.equal(m22AfterBlk[3].status, 'needs_reschedule', 'M22 apos bloqueio: aula sem data foi para o FIM (#4)');
    assert.equal(m22AfterBlk[0].date, '2027-04-13', 'M22 apos bloqueio: 13/04 virou #1');
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_cancel_block('${blkRes.id}');`));

    // Pausa em 16/04 (empurra ou deixa a reagendar, mantem ordem cronologica)
    const pauseRes = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_create_student_pause('${SC_A}', '${stuM22}', '2027-04-16', '2027-04-16', 'TESTE DEV Pausa M22', 'reschedule');`)));
    const m22AfterPause = JSON.parse(psql(`SELECT json_agg(json_build_object('num',lesson_number,'date',scheduled_date,'status',status) ORDER BY lesson_number) FROM public.calendar_lessons WHERE contract_id='${cM22}';`));
    assert.deepEqual(m22AfterPause.map(x => x.num), [1, 2, 3, 4], 'M22 apos pausa: 1..4 sem buracos');
    assert.equal(m22AfterPause[0].status, 'scheduled');
    assert.equal(m22AfterPause[1].status, 'scheduled');
    assert.equal(m22AfterPause[2].status, 'needs_reschedule');
    assert.equal(m22AfterPause[3].status, 'needs_reschedule');
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.calendar_cancel_student_pause('${pauseRes.id}');`));
    console.log('   OK: Testes 12 e 13 (M22 renumeracao em todas as operacoes) PASSARAM!');

    // 7) TESTE 7 — Cancelar matrícula (com aviso prévio e imediato) vs Encerrar por término
    console.log('7) Testando Teste 7 (cancelar com aviso previo vs cancelar imediato vs encerrar por termino)...');
    const stuCloseTerm = '53000001-0000-4000-8000-000000000001';
    const stuCloseCancel = '53000002-0000-4000-8000-000000000002';
    psql(`
      INSERT INTO public.students (id, school_id, full_name, calendar_teacher_id, calendar_slot_ids) VALUES
        ('${stuCloseTerm}', '${SC_A}', 'TESTE DEV Encerrar Termino', '${T2}', ARRAY['${SL_T2_MON}']::uuid[]),
        ('${stuCloseCancel}', '${SC_A}', 'TESTE DEV Cancelar Matricula', '${T2}', ARRAY['${SL_T2_MON}']::uuid[]);
    `);
    const cTerm = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, student_id, kind, status, terms)
      VALUES ('${SC_A}', '${stuCloseTerm}', 'individual', 'signed',
        jsonb_build_object('teacher_id','${T2}','course','Ingles','start_date','2026-01-01','end_date','2027-06-30','lessons_count',10))
      RETURNING id;
    `));
    const cCan = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, student_id, kind, status, terms)
      VALUES ('${SC_A}', '${stuCloseCancel}', 'individual', 'signed',
        jsonb_build_object('teacher_id','${T2}','course','Ingles','start_date','2026-01-01','end_date','2027-06-30','lessons_count',10))
      RETURNING id;
    `));

    // Encerrar por término -> matrícula closed, horário semanal CONTINUA!
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.close_enrollment('${cTerm}', 'term_end', NULL, NULL, NULL, false, NULL);`));
    const termCheck = JSON.parse(psql(`
      SELECT json_build_object('e_status', e.status, 'c_status', c.status, 'slots', s.calendar_slot_ids, 'teacher', s.calendar_teacher_id)
        FROM public.contracts c JOIN public.enrollments e ON e.id = c.enrollment_id JOIN public.students s ON s.id = c.student_id
       WHERE c.id = '${cTerm}';
    `));
    assert.equal(termCheck.e_status, 'closed', 'Encerrar por termino -> enrollment closed');
    assert.equal(termCheck.c_status, 'closed', 'Encerrar por termino -> contract closed');
    assert.deepEqual(termCheck.slots, [SL_T2_MON], 'Regra preservada: encerrar por termino NAO remove horario semanal!');

    // Cancelar com aviso prévio futuro -> horário permanece até data final
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.close_enrollment('${cCan}', 'Mudanca de cidade', '2027-03-31', NULL, NULL, true, NULL);`));
    const noticeCheck = JSON.parse(psql(`
      SELECT json_build_object('e_status', e.status, 'notice_eff', e.cancellation_effective_date, 'slots', s.calendar_slot_ids)
        FROM public.contracts c JOIN public.enrollments e ON e.id = c.enrollment_id JOIN public.students s ON s.id = c.student_id
       WHERE c.id = '${cCan}';
    `));
    assert.equal(noticeCheck.e_status, 'active', 'Aviso previo futuro mantem matricula ativa ate a data');
    assert.equal(noticeCheck.notice_eff, '2027-03-31', 'Data efetiva do aviso previo gravada na matricula');
    assert.deepEqual(noticeCheck.slots, [SL_T2_MON], 'Horario permanece durante o aviso previo');

    // Cancelar imediatamente -> matrícula cancelled, contrato closed, horário REMOVIDO!
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.close_enrollment('${cCan}', 'Cancelamento imediato', NULL, NULL, NULL, false, NULL);`));
    const cancelCheck = JSON.parse(psql(`
      SELECT json_build_object('e_status', e.status, 'c_status', c.status, 'slots', s.calendar_slot_ids, 'teacher', s.calendar_teacher_id)
        FROM public.contracts c JOIN public.enrollments e ON e.id = c.enrollment_id JOIN public.students s ON s.id = c.student_id
       WHERE c.id = '${cCan}';
    `));
    assert.equal(cancelCheck.e_status, 'cancelled', 'Cancelamento imediato -> enrollment cancelled');
    assert.equal(cancelCheck.c_status, 'closed', 'Cancelamento imediato -> contract closed automaticamente');
    assert.deepEqual(cancelCheck.slots, [], 'Cancelamento imediato remove horario semanal');
    assert.equal(cancelCheck.teacher, null, 'Cancelamento imediato remove professor semanal');
    console.log('   OK: Teste 7 (aviso previo, cancelamento imediato e encerrar por termino) PASSOU!');

    // 8) TESTE 9 — delete_enrollment_cascade (admin apaga tudo; nao-admin bloqueado)
    console.log('8) Testando Teste 9 (delete_enrollment_cascade admin vs nao-admin)...');
    const enrM22 = psql(`SELECT enrollment_id FROM public.contracts WHERE id = '${cM22}';`);
    const errNonAdminDel = psql(asRoleSQL('authenticated', USER_NONADMIN, `SELECT public.delete_enrollment_cascade('${SC_A}', '${enrM22}');`), { expectError: true });
    assert.match(errNonAdminDel, /Apenas administradores/i, `Nao-admin nao pode excluir matricula: ${errNonAdminDel}`);

    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.delete_enrollment_cascade('${SC_A}', '${enrM22}');`));
    const afterDel = JSON.parse(psql(`
      SELECT json_build_object(
        'enr', (SELECT count(*) FROM public.enrollments WHERE id = '${enrM22}'),
        'con', (SELECT count(*) FROM public.contracts WHERE id = '${cM22}'),
        'les', (SELECT count(*) FROM public.calendar_lessons WHERE enrollment_id = '${enrM22}'),
        'rep', (SELECT count(*) FROM public.lesson_reports WHERE enrollment_id = '${enrM22}'),
        'pau', (SELECT count(*) FROM public.calendar_student_pauses WHERE enrollment_id = '${enrM22}'),
        'stu_slots', (SELECT calendar_slot_ids FROM public.students WHERE id = '${stuM22}')
      );
    `));
    assert.equal(afterDel.enr, 0, 'Matricula apagada');
    assert.equal(afterDel.con, 0, 'Contrato apagado junto');
    assert.equal(afterDel.les, 0, 'Aulas apagadas junto');
    assert.equal(afterDel.rep, 0, 'Relatorios apagados junto');
    assert.equal(afterDel.pau, 0, 'Pausas apagadas junto');
    assert.deepEqual(afterDel.stu_slots, [], 'Horario semanal do aluno limpo (D106 preservado)');
    console.log('   OK: Teste 9 (delete_enrollment_cascade) PASSOU!');

    // 9) TESTE 11 — Alterar horários grava na matrícula, contrato assinado permanece intacto
    console.log('9) Testando Teste 11 (Alterar horarios grava na matricula sem alterar contrato)...');
    const beforeContractTerms = psql(`SELECT terms::text FROM public.contracts WHERE id = '${cOvAfter}';`);
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.calendar_update_student_schedule('${SC_A}', '${stuOv1}', '${T1}', ARRAY['${SL_FRI}']::uuid[], '2027-02-01', NULL);
    `));
    const afterContractTerms = psql(`SELECT terms::text FROM public.contracts WHERE id = '${cOvAfter}';`);
    const enrSched = psql(`SELECT schedule_data->'calendar_v6'->'slot_ids' FROM public.enrollments WHERE id = (SELECT enrollment_id FROM public.contracts WHERE id = '${cOvAfter}');`);
    assert.equal(afterContractTerms, beforeContractTerms, 'M23: alterar horarios NAO altera o contrato assinado!');
    assert.match(enrSched, new RegExp(SL_FRI), 'M23: alterar horarios grava os novos slots na MATRICULA!');
    console.log('   OK: Teste 11 PASSOU!');

    // 10) TESTE 4 — Onboarding em massa (onboarding_prepare_enrollment) com excedentes (padrao = to_reschedule)
    console.log('10) Testando Teste 4 + 10 (onboarding_prepare_enrollment cria par 1:1 + excedentes to_reschedule)...');
    const stuOnb = '54000001-0000-4000-8000-000000000001';
    psql(`INSERT INTO public.students (id, school_id, full_name) VALUES ('${stuOnb}', '${SC_A}', 'TESTE DEV Onboarding Excedente');`);
    const onbRes = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.onboarding_prepare_enrollment('${SC_A}', jsonb_build_object(
        'aluno_id', '${stuOnb}',
        'professor_id', '${T2}',
        'pacote_id', '${PKG_4}',
        'horarios_ids', jsonb_build_array('${SL_T2_MON}'),
        'tipo', 'em_andamento',
        'data_inicio', '2026-10-01',
        'data_termino', '2027-05-12',
        'agendar_aulas_a_partir_de', '2027-05-01',
        'aulas_contratadas', 10,
        'aulas_realizadas_antes', 6,
        'aulas_restantes', 4
      ));
    `)));
    const onbCheck = JSON.parse(psql(`
      SELECT json_build_object(
        'has_enr', (SELECT enrollment_id IS NOT NULL FROM public.contracts WHERE id = '${onbRes.contrato_id}'),
        'policy', (SELECT ongoing_data->>'overflow_policy' FROM public.enrollments WHERE id = (SELECT enrollment_id FROM public.contracts WHERE id = '${onbRes.contrato_id}')),
        'sched', (SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${onbRes.contrato_id}' AND status = 'scheduled'),
        'resch', (SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${onbRes.contrato_id}' AND status = 'needs_reschedule')
      );
    `));
    assert.equal(onbCheck.has_enr, true, 'Onboarding criou par 1:1 matricula+contrato');
    assert.equal(onbCheck.policy, 'to_reschedule', 'Onboarding usa to_reschedule como padrao (sem expire)');
    assert.equal(onbCheck.sched + onbCheck.resch, 4, 'Onboarding gerou todas as 4 aulas (sem descartar excedentes)');
    assert.ok(onbCheck.resch > 0, 'Excedentes do onboarding viraram needs_reschedule reais');
    console.log('   OK: Onboarding em massa com excedentes PASSOU!');

    console.log('\n=== SUCESSO: TODOS OS TESTES SQL ISOLADOS v8.10.0 PASSARAM! ===');
  } finally {
    stopContainer();
  }
}

run().catch(err => {
  console.error('\nFALHA NOS TESTES SQL v8.10.0:', err);
  process.exit(1);
});
