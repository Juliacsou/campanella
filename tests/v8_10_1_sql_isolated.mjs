// Testes SQL isolados em PostgreSQL 15 (Docker local) para Campanella v8.10.1
// Espelha RESTRICOES REAIS de producao (NOT NULL, CHECK, UNIQUE em calendar_lessons, contracts,
// enrollments, calendar_slots, calendar_lesson_history, lesson_reports, calendar_student_pauses).
//
// Cobre:
// - Guarda de esquema NOT NULL (falha se divergir de producao)
// - Simulador de resolucao nomeada do PostgREST (pg_proc proargnames + pronargdefaults)
// - Reproducao ANTES de sql/57 + verificacao DEPOIS para D109, D110 e D111
// - Testes obrigatorios 1 a 9 (D109 2 opcoes + sem excedentes + onboarding + duo + addendum,
//   D110 imediato + aviso previo + termino natural + permissao admin + GRANT/REVOKE + resolucao unica,
//   D111 futuro/passado + 2 opcoes + reducao + mesmo valor + dry-run=real + risco adjacente needs_reschedule,
//   delete_enrollment_cascade, migration 57 2x idempotente sem mudar dados).
// ZERO acesso a producao. Remove o container Docker ao terminar.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_CONTAINER = 'campanella_v8101_sql_pg';
const PG_DB = 'campanella_v8101_test';

const MIG54 = fs.readFileSync(path.join(ROOT_DIR, 'sql/54_upgrade_v8100_enrollments_schema_and_migration.sql'), 'utf8');
const MIG55 = fs.readFileSync(path.join(ROOT_DIR, 'sql/55_upgrade_v8100_m22_renumber_and_m19_overflow.sql'), 'utf8');
const MIG56 = fs.readFileSync(path.join(ROOT_DIR, 'sql/56_upgrade_v8100_enrollment_lifecycle_and_rpcs.sql'), 'utf8');
const MIG57 = fs.readFileSync(path.join(ROOT_DIR, 'sql/57_upgrade_v8101_fix_d109_d110_d111.sql'), 'utf8');
const REF_SQL = fs.readFileSync(path.join(ROOT_DIR, 'sql/_referencia_funcoes_banco_20261204.sql'), 'utf8');
const REF_20261208 = fs.readFileSync(path.join(ROOT_DIR, 'sql/_referencia_funcoes_banco_20261208.sql'), 'utf8');

function extractFunction(src, signaturePrefix) {
  const start = src.indexOf(signaturePrefix);
  if (start < 0) throw new Error(`Funcao nao encontrada na referencia: ${signaturePrefix}`);
  const endMarker = '$function$;';
  let end = src.indexOf(endMarker, start);
  if (end < 0) {
    const endAlt = '$function$\n;';
    end = src.indexOf(endAlt, start);
    if (end < 0) throw new Error(`Fim da funcao nao encontrado para: ${signaturePrefix}`);
    return src.slice(start, end + endAlt.length);
  }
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
  'CREATE OR REPLACE FUNCTION public.calendar_estimate_remaining(',
  'CREATE OR REPLACE FUNCTION public.close_prior_student_contracts('
].map(sig => extractFunction(REF_SQL, sig)).join('\n\n');

const LEGACY_OVERLOADS = [
  'CREATE OR REPLACE FUNCTION public.close_enrollment(p_contract_id uuid)',
  'CREATE OR REPLACE FUNCTION public.close_enrollment(p_contract_id uuid, p_reason text, p_closed_date date DEFAULT NULL::date, p_keep_until_date date DEFAULT NULL::date)',
  'CREATE OR REPLACE FUNCTION public.calendar_update_student_schedule(p_school uuid, p_student uuid, p_teacher uuid, p_slots uuid[])'
].map(sig => extractFunction(REF_SQL, sig)).join('\n\n');

const PROD_CALENDAR_LESSONS_NOT_NULL = [
  'contract_id',
  'created_at',
  'duration_minutes',
  'enrollment_id',
  'id',
  'lesson_number',
  'manual_override',
  'origin',
  'original_date',
  'original_time',
  'school_id',
  'status',
  'teacher_id',
  'updated_at'
].sort();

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

// Simula resolucao nomeada do PostgREST em pg_proc:
// Uma sobrecarga casa se TODOS os argumentos enviados existem em proargnames
// e TODOS os argumentos obrigatorios (os primeiros pronargs - pronargdefaults) estao presentes.
function postgrestCandidates(fnName, passedNames) {
  const raw = psql(`
    SELECT coalesce(json_agg(json_build_object(
      'sig', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
      'argnames', coalesce(p.proargnames, ARRAY[]::text[]),
      'nargs', p.pronargs,
      'ndefaults', p.pronargdefaults
    )), '[]'::json)
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.proname = '${fnName}';
  `);
  const fns = JSON.parse(raw);
  const passedSet = new Set(passedNames);
  return fns.filter(f => {
    const names = f.argnames || [];
    for (const k of passedSet) {
      if (!names.includes(k)) return false;
    }
    const requiredCount = Number(f.nargs) - Number(f.ndefaults);
    for (let i = 0; i < requiredCount; i++) {
      if (!passedSet.has(names[i])) return false;
    }
    return true;
  });
}

// Detecta QUALQUER par de sobrecargas no schema public cujos conjuntos de argumentos nomeados se sobrepoem
function findOverlappingOverloads() {
  const raw = psql(`
    WITH dup AS (
      SELECT proname
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prokind = 'f'
        AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.objid = p.oid AND dep.deptype = 'e')
      GROUP BY proname HAVING count(*) > 1
    )
    SELECT coalesce(json_agg(json_build_object(
      'name', p.proname,
      'sig', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
      'argnames', coalesce(p.proargnames, ARRAY[]::text[]),
      'nargs', p.pronargs,
      'ndefaults', p.pronargdefaults
    )), '[]'::json)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN dup d ON d.proname = p.proname
    WHERE n.nspname = 'public' AND p.prokind = 'f'
      AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.objid = p.oid AND dep.deptype = 'e');
  `);
  const byName = new Map();
  for (const f of JSON.parse(raw)) {
    if (!byName.has(f.name)) byName.set(f.name, []);
    byName.get(f.name).push(f);
  }
  const overlaps = [];
  for (const [name, list] of byName.entries()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        const reqA = a.argnames.slice(0, a.nargs - a.ndefaults);
        const reqB = b.argnames.slice(0, b.nargs - b.ndefaults);
        const unionReq = new Set([...reqA, ...reqB]);
        const setA = new Set(a.argnames);
        const setB = new Set(b.argnames);
        // Existe alguma chamada com conjunto S tal que unionReq <= S <= (setA ∩ setB)?
        const canOverlap = [...unionReq].every(k => setA.has(k) && setB.has(k));
        if (canOverlap) {
          overlaps.push({ name, a: a.sig, b: b.sig, sampleCall: [...unionReq] });
        }
      }
    }
  }
  return overlaps;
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
CREATE TABLE public.packages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, kind text DEFAULT 'individual', duration_type text, duration_months integer, lessons_count integer NOT NULL DEFAULT 15, weekly_frequency integer NOT NULL DEFAULT 1, default_total numeric(12,2) DEFAULT 1500, contract_type_id uuid, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.contract_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, name text NOT NULL, kind text DEFAULT 'individual', body_text text, template_html text, version text DEFAULT 'v1', active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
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
-- ESPELHA EXATAMENTE AS RESTRICOES REAIS DE PRODUCAO EM public.calendar_lessons!
CREATE TABLE public.calendar_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id),
  slot_id uuid REFERENCES public.calendar_slots(id),
  lesson_number integer NOT NULL CONSTRAINT calendar_lessons_lesson_number_check CHECK (lesson_number >= 1 AND lesson_number <= 500),
  scheduled_date date,
  start_time time,
  original_date date NOT NULL,
  original_time time NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 60 CONSTRAINT calendar_lessons_duration_minutes_check CHECK (duration_minutes >= 15 AND duration_minutes <= 240),
  status text NOT NULL DEFAULT 'scheduled' CONSTRAINT calendar_lessons_status_check CHECK (status IN ('reserved','scheduled','completed','absent_consumed','needs_reschedule','cancelled')),
  manual_override boolean NOT NULL DEFAULT false,
  origin text NOT NULL DEFAULT 'regular' CONSTRAINT calendar_lessons_origin_check CHECK (origin IN ('regular','after_end','makeup','overflow')),
  makeup_deadline date,
  reservation_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_lesson_active_dates_chk CHECK (
    (status IN ('reserved','scheduled','completed','absent_consumed') AND scheduled_date IS NOT NULL AND start_time IS NOT NULL)
    OR
    (status IN ('needs_reschedule','cancelled') AND scheduled_date IS NULL AND start_time IS NULL)
  ),
  CONSTRAINT calendar_lesson_time_chk CHECK (
    start_time IS NULL OR ((EXTRACT(epoch FROM start_time) / 60::numeric) + duration_minutes::numeric <= 1440::numeric)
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
CREATE TABLE public.lesson_report_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL REFERENCES public.lesson_reports(id) ON DELETE CASCADE,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.calendar_legacy_adoptions (
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id),
  adopted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id, contract_id)
);
CREATE TABLE public.external_signatures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  provider text DEFAULT 'assinapi', provider_request_id text, status text DEFAULT 'pending',
  completed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.external_signature_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, event text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.school_licenses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, status text DEFAULT 'active', expires_on date DEFAULT '2099-12-31');
CREATE TABLE public.school_admin_invites (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE);
CREATE TABLE public.school_drive_connections (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE);
CREATE TABLE public.student_portal_links (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE, student_id uuid REFERENCES public.students(id) ON DELETE CASCADE);
CREATE TABLE public.teacher_invites (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE);
CREATE TABLE public.calendar_holidays (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid REFERENCES public.schools(id) ON DELETE CASCADE, holiday_date date NOT NULL, name text);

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
CREATE OR REPLACE FUNCTION public.calendar_expire_reservations(p_teacher uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$
  SELECT NULL::void;
$$;
GRANT EXECUTE ON FUNCTION public.is_school_admin(uuid) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_school_member(uuid) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_active_school_license(uuid) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_can_manage(uuid, uuid) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_expire_reservations(uuid) TO anon, authenticated, service_role;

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
  console.log('=== Campanella v8.10.1 — Testes SQL Isolados Espelhando Producao (PG15 Docker) ===');
  startContainer();
  try {
    psql(bootstrapSql);
    psql(BASE_FUNCS);

    const SC_A = '11111111-1111-4111-8111-111111111101';
    const ADM_A = '22222222-2222-4222-8222-222222222101';
    const TCH_USER = '22222222-2222-4222-8222-222222222102';
    const T1 = '33333333-3333-4333-8333-333333333101';
    const T2 = '33333333-3333-4333-8333-333333333102';
    const T3 = '33333333-3333-4333-8333-333333333103';
    const SL_FRI_22 = '44444444-4444-4444-8444-444444444105';
    const SL_MON_10 = '44444444-4444-4444-8444-444444444101';
    const SL_WED_14 = '44444444-4444-4444-8444-444444444103';
    const SL_T2_FRI = '44444444-4444-4444-8444-444444444205';
    const SL_T3_FRI = '44444444-4444-4444-8444-444444444305';
    const PKG_15 = '88888888-8888-4888-8888-888888888115';
    const PKG_DUO = '88888888-8888-4888-8888-888888888116';

    psql(`
      INSERT INTO auth.users (id, email) VALUES
        ('${ADM_A}', 'admin@example.invalid'),
        ('${TCH_USER}', 'teacher@example.invalid');
      INSERT INTO public.schools (id, name, admin_user_id) VALUES ('${SC_A}', 'TESTE DEV Escola v8101', '${ADM_A}');
      INSERT INTO public.school_members (school_id, user_id, role) VALUES
        ('${SC_A}', '${ADM_A}', 'admin'),
        ('${SC_A}', '${TCH_USER}', 'teacher');
      INSERT INTO public.school_settings (school_id, owner_name) VALUES ('${SC_A}', 'TESTE DEV Diretora');
      INSERT INTO public.teachers (id, school_id, name, email) VALUES
        ('${T1}', '${SC_A}', 'TESTE DEV Prof Sexta', 'prof1@example.invalid'),
        ('${T2}', '${SC_A}', 'TESTE DEV Prof Onboarding', 'prof2@example.invalid'),
        ('${T3}', '${SC_A}', 'TESTE DEV Prof Extra', 'prof3@example.invalid');
      INSERT INTO public.calendar_teacher_users (school_id, teacher_id, user_id) VALUES ('${SC_A}', '${T1}', '${TCH_USER}');
      INSERT INTO public.calendar_slots (id, school_id, teacher_id, weekday, start_time, duration_minutes) VALUES
        ('${SL_FRI_22}', '${SC_A}', '${T1}', 5, '22:00', 50),
        ('${SL_MON_10}', '${SC_A}', '${T1}', 1, '10:00', 50),
        ('${SL_WED_14}', '${SC_A}', '${T1}', 3, '14:00', 50),
        ('${SL_T2_FRI}', '${SC_A}', '${T2}', 5, '22:00', 50),
        ('${SL_T3_FRI}', '${SC_A}', '${T3}', 5, '22:00', 50);
      INSERT INTO public.packages (id, school_id, name, kind, lessons_count, weekly_frequency, default_total) VALUES
        ('${PKG_15}', '${SC_A}', 'TESTE DEV Pacote 15', 'individual', 15, 1, 1500),
        ('${PKG_DUO}', '${SC_A}', 'TESTE DEV Dupla 15', 'dupla', 15, 1, 2000);
    `);

    // Aplica migrations v8.10.0 (54, 55, 56) e triggers reais em public.contracts
    psql(MIG54);
    psql(MIG55);
    psql(MIG56);
    psql(LEGACY_OVERLOADS);
    psql(`
      CREATE TRIGGER lock_sent_contract_trg BEFORE UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.lock_sent_contract();
      CREATE TRIGGER zz_mark_contract_closed BEFORE UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.mark_contract_closed();
      CREATE TRIGGER calendar_seed_contract_v6 AFTER INSERT ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_seed_contract();
      CREATE TRIGGER calendar_contract_status_sync_v6 AFTER UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_contract_status_sync();
      CREATE TRIGGER calendar_student_teacher_contract_v63 AFTER INSERT OR UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_student_teacher_on_contract();
    `);

    // -------------------------------------------------------------------------
    // GUARDA DE ESQUEMA: compara colunas NOT NULL de calendar_lessons com producao
    // -------------------------------------------------------------------------
    console.log('0) Executando teste-guarda de restricoes NOT NULL de calendar_lessons vs producao...');
    const actualNotNull = JSON.parse(psql(`
      SELECT json_agg(column_name ORDER BY column_name)
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'calendar_lessons' AND is_nullable = 'NO';
    `));
    assert.deepEqual(actualNotNull, PROD_CALENDAR_LESSONS_NOT_NULL, 'Colunas NOT NULL de calendar_lessons DEVEM espelhar producao!');
    console.log('   OK: Guarda NOT NULL 100% alinhada com producao (' + actualNotNull.length + ' colunas NOT NULL).');

    // =========================================================================
    // FASE A — REPRODUCAO ANTES DA MIGRATION 57 (provando os 3 bugs na v8.10.0!)
    // =========================================================================
    console.log('\n--- FASE A: REPRODUCAO DOS 3 BUGS NA v8.10.0 (ANTES DE sql/57) ---');

    // REPRO D109: ativar matricula em andamento com 15 aulas (11/01/2027..15/03/2027, Sex 22:00 -> 9 cabem, 6 sobram) com to_reschedule
    const L_R109 = '90000001-0000-4000-8000-000000000109';
    const S_R109 = '50000001-0000-4000-8000-000000000109';
    psql(`
      INSERT INTO public.leads (id, school_id, name, status) VALUES ('${L_R109}', '${SC_A}', 'TESTE DEV Repro D109', 'convertido');
      INSERT INTO public.students (id, school_id, lead_id, full_name) VALUES ('${S_R109}', '${SC_A}', '${L_R109}', 'TESTE DEV Repro D109');
    `);
    const reproD109Err = psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${SC_A}', '${L_R109}', '${S_R109}', 'individual', 'signed', 'ongoing', '2027-01-11',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 15, 'weekly_frequency', 1,
          'start_date', '2027-01-11', 'end_date', '2027-03-15', 'lesson_time', '22:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_FRI_22}'), 'calculated_end', '2027-03-15'),
          'ongoing', jsonb_build_object('remaining_lessons', 15, 'lessons_done_before', 0, 'schedule_from_date', '2027-01-11', 'overflow_policy', 'to_reschedule')
        )
      );
    `), { expectError: true });
    assert.match(reproD109Err, /null value in column "original_date" of relation "calendar_lessons" violates not-null constraint/i, 'REPRO D109 deve falhar com erro 23502 original_date NOT NULL');
    console.log('   [REPRO D109 OK] Falhou exatamente com 23502: null value in column "original_date" violates not-null constraint.');

    // REPRO D110: PostgREST named-argument ambiguity em close_enrollment e calendar_update_student_schedule
    const preCloseCands = postgrestCandidates('close_enrollment', ['p_contract_id', 'p_reason', 'p_closed_date', 'p_keep_until_date']);
    assert.equal(preCloseCands.length, 2, 'REPRO D110: close_enrollment deve ter 2 candidatas ambiguas antes de sql/57');
    const preSchedCands = postgrestCandidates('calendar_update_student_schedule', ['p_school', 'p_student', 'p_teacher', 'p_slots']);
    assert.equal(preSchedCands.length, 2, 'REPRO D110: calendar_update_student_schedule(4 args) deve ter 2 candidatas ambiguas antes de sql/57');
    console.log('   [REPRO D110 OK] PostgREST encontrou 2 candidatas ambiguas para close_enrollment e 2 para calendar_update_student_schedule(4 args).');

    // REPRO D111: cria matricula em andamento com schedule_after_end (9+6=15), depois ajusta 15->17 com to_reschedule -> agenda ANTES de 2027-01-11!
    const L_R111 = '90000001-0000-4000-8000-000000000111';
    const S_R111 = '50000001-0000-4000-8000-000000000111';
    const C_R111 = '60000001-0000-4000-8000-000000000111';
    psql(`
      INSERT INTO public.leads (id, school_id, name, status) VALUES ('${L_R111}', '${SC_A}', 'TESTE DEV Repro D111', 'convertido');
      INSERT INTO public.students (id, school_id, lead_id, full_name) VALUES ('${S_R111}', '${SC_A}', '${L_R111}', 'TESTE DEV Repro D111');
    `);
    psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (id, school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${C_R111}', '${SC_A}', '${L_R111}', '${S_R111}', 'individual', 'signed', 'ongoing', '2027-01-11',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 15, 'weekly_frequency', 1,
          'start_date', '2027-01-11', 'end_date', '2027-03-15', 'lesson_time', '22:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_FRI_22}'), 'calculated_end', '2027-03-15'),
          'ongoing', jsonb_build_object('remaining_lessons', 15, 'lessons_done_before', 0, 'schedule_from_date', '2027-01-11', 'overflow_policy', 'schedule_after_end')
        )
      );
    `));
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_R111}', '{"remaining_lessons":17,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV repro D111', false);
    `));
    const reproD111BeforeStart = Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_R111}' AND scheduled_date < '2027-01-11';`));
    const reproD111Resch = Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_R111}' AND status = 'needs_reschedule';`));
    assert.equal(reproD111BeforeStart, 2, 'REPRO D111: na v8.10.0 as 2 aulas novas foram agendadas ANTES de 2027-01-11');
    assert.equal(reproD111Resch, 0, 'REPRO D111: na v8.10.0 a opcao to_reschedule foi ignorada (0 needs_reschedule)');
    console.log('   [REPRO D111 OK] Na v8.10.0, 2 aulas foram agendadas ANTES de 11/01/2027 e 0 ficaram em A reagendar.');

    // Limpa contrato de reproducao D111 usando delete_enrollment_cascade para comecar limpo
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.delete_enrollment_cascade('${SC_A}', (SELECT enrollment_id FROM public.contracts WHERE id = '${C_R111}'));
    `));

    // =========================================================================
    // FASE B — APLICAR MIGRATION 57 DUAS VEZES SEGUIDAS (Teste 9: idempotencia)
    // =========================================================================
    console.log('\n--- FASE B: APLICANDO sql/57 (2x SEGUIDAS — TESTE 9 IDEMPOTENCIA) ---');
    const before57 = snapshotCounts();
    psql(MIG57);
    const after57_1 = snapshotCounts();
    psql(MIG57);
    const after57_2 = snapshotCounts();
    assert.deepEqual(after57_1, before57, 'Migration 57 (1a execucao) nao pode alterar nenhuma linha de dado');
    assert.deepEqual(after57_2, before57, 'Migration 57 (2a execucao) idempotente e sem alterar nenhuma linha');
    assert.match(MIG57, /NOTIFY pgrst,\s*'reload schema';/i, 'Migration 57 deve conter NOTIFY pgrst');
    console.log('   OK: Teste 9 (Migration 57 2x idempotente, 0 linhas alteradas, NOTIFY pgrst presente) PASSOU!');

    // =========================================================================
    // FASE C — VERIFICACAO COMPLETA DE TODOS OS TESTES OBRIGATORIOS (1 a 7)
    // =========================================================================
    console.log('\n--- FASE C: VERIFICACAO POS-sql/57 ---');

    // TESTE 1 (D109): 15 aulas, 1x/sem Sex 22:00, 11/01/2027..15/03/2027 -> 9 cabem + 6 sobram
    console.log('1) Testando D109 (to_reschedule, schedule_after_end, sem excedentes e fallback)...');
    const C_109_RESCH = '60000002-0000-4000-8000-000000000109';
    psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (id, school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${C_109_RESCH}', '${SC_A}', '${L_R109}', '${S_R109}', 'individual', 'signed', 'ongoing', '2027-01-11',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 15, 'weekly_frequency', 1,
          'start_date', '2027-01-11', 'end_date', '2027-03-15', 'lesson_time', '22:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_FRI_22}'), 'calculated_end', '2027-03-15'),
          'ongoing', jsonb_build_object('remaining_lessons', 15, 'lessons_done_before', 0, 'schedule_from_date', '2027-01-11', 'overflow_policy', 'to_reschedule')
        )
      );
    `));
    const d109ReschRows = JSON.parse(psql(`
      SELECT json_agg(json_build_object(
        'num', lesson_number, 'status', status, 'origin', origin,
        'sched', scheduled_date, 'orig_date', original_date, 'orig_time', to_char(original_time, 'HH24:MI'),
        'dur', duration_minutes, 'enr_ok', enrollment_id IS NOT NULL
      ) ORDER BY lesson_number)
      FROM public.calendar_lessons WHERE contract_id = '${C_109_RESCH}';
    `));
    assert.equal(d109ReschRows.length, 15, 'D109 to_reschedule deve criar 15 aulas');
    const reg9 = d109ReschRows.filter(r => r.status === 'scheduled' && r.origin === 'regular');
    const ov6 = d109ReschRows.filter(r => r.status === 'needs_reschedule' && r.origin === 'overflow');
    assert.equal(reg9.length, 9, '9 aulas regulares agendadas');
    assert.equal(ov6.length, 6, '6 aulas excedentes em needs_reschedule');
    assert.deepEqual(ov6.map(r => r.num), [10, 11, 12, 13, 14, 15], 'Excedentes numeradas por ultimo (#10..#15)');
    assert.deepEqual(
      ov6.map(r => r.orig_date),
      ['2027-03-19', '2027-03-26', '2027-04-02', '2027-04-09', '2027-04-16', '2027-04-23'],
      'original_date das 6 excedentes deve seguir as sextas teoricas apos 15/03/2027'
    );
    assert.ok(ov6.every(r => r.orig_time === '22:00' && r.dur === 50 && r.sched === null && r.enr_ok), 'original_time=22:00, dur=50, scheduled_date=NULL');

    // Opcao 2: schedule_after_end (no prof T3 livre para nao conflitar com T1)
    const L_109_AE = '90000002-0000-4000-8000-000000000109';
    const S_109_AE = '50000002-0000-4000-8000-000000000109';
    const C_109_AE = '60000003-0000-4000-8000-000000000109';
    psql(`
      INSERT INTO public.leads (id, school_id, name, status) VALUES ('${L_109_AE}', '${SC_A}', 'TESTE DEV D109 AfterEnd', 'convertido');
      INSERT INTO public.students (id, school_id, lead_id, full_name) VALUES ('${S_109_AE}', '${SC_A}', '${L_109_AE}', 'TESTE DEV D109 AfterEnd');
    `);
    psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (id, school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${C_109_AE}', '${SC_A}', '${L_109_AE}', '${S_109_AE}', 'individual', 'signed', 'ongoing', '2027-01-11',
        jsonb_build_object(
          'teacher_id', '${T3}', 'course', 'Ingles', 'lessons_count', 15, 'weekly_frequency', 1,
          'start_date', '2027-01-11', 'end_date', '2027-03-15', 'lesson_time', '22:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_T3_FRI}'), 'calculated_end', '2027-03-15'),
          'ongoing', jsonb_build_object('remaining_lessons', 15, 'lessons_done_before', 0, 'schedule_from_date', '2027-01-11', 'overflow_policy', 'schedule_after_end')
        )
      );
    `));
    const aeCounts = JSON.parse(psql(`
      SELECT json_build_object(
        'reg', count(*) FILTER (WHERE status = 'scheduled' AND origin = 'regular'),
        'after_end', count(*) FILTER (WHERE status = 'scheduled' AND origin = 'after_end')
      ) FROM public.calendar_lessons WHERE contract_id = '${C_109_AE}';
    `));
    assert.deepEqual(aeCounts, { reg: 9, after_end: 6 }, 'D109 schedule_after_end: 9 regular + 6 after_end');

    // Caso extra: matricula em andamento SEM excedentes
    const L_NO_OV = '90000003-0000-4000-8000-000000000109';
    const S_NO_OV = '50000003-0000-4000-8000-000000000109';
    const C_NO_OV = '60000004-0000-4000-8000-000000000109';
    psql(`
      INSERT INTO public.leads (id, school_id, name, status) VALUES ('${L_NO_OV}', '${SC_A}', 'TESTE DEV D109 SemExcedente', 'convertido');
      INSERT INTO public.students (id, school_id, lead_id, full_name) VALUES ('${S_NO_OV}', '${SC_A}', '${L_NO_OV}', 'TESTE DEV D109 SemExcedente');
    `);
    psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (id, school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${C_NO_OV}', '${SC_A}', '${L_NO_OV}', '${S_NO_OV}', 'individual', 'signed', 'ongoing', '2027-01-11',
        jsonb_build_object(
          'teacher_id', '${T1}', 'course', 'Ingles', 'lessons_count', 5, 'weekly_frequency', 1,
          'start_date', '2027-01-11', 'end_date', '2027-03-15', 'lesson_time', '10:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_MON_10}'), 'calculated_end', '2027-03-15'),
          'ongoing', jsonb_build_object('remaining_lessons', 5, 'lessons_done_before', 0, 'schedule_from_date', '2027-01-11', 'overflow_policy', 'to_reschedule')
        )
      );
    `));
    assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_NO_OV}' AND status = 'scheduled' AND origin = 'regular';`)), 5);
    assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_NO_OV}' AND status = 'needs_reschedule';`)), 0);

    // Fallback _overflow_theoretical_slot sem slots ativos nunca devolve NULL
    const fb = JSON.parse(psql(`SELECT row_to_json(t) FROM public._overflow_theoretical_slot('{}'::uuid[], '2027-03-15', 1, '2027-03-15', '09:30'::time) t;`));
    assert.equal(fb.out_date, '2027-03-15');
    assert.equal(fb.out_time, '09:30:00');
    console.log('   OK: Teste 1 (D109 to_reschedule + schedule_after_end + sem excedentes + fallback) PASSOU!');

    // TESTE 2: Onboarding em massa (onboarding_prepare_enrollment + duo) nas 2 opcoes
    console.log('2) Testando onboarding_prepare_enrollment e onboarding_prepare_duo_enrollment com excedentes nas 2 opcoes...');
    const S_ONB_1 = '50000010-0000-4000-8000-000000000109';
    const S_ONB_1B = '50000013-0000-4000-8000-000000000109';
    const S_ONB_2 = '50000011-0000-4000-8000-000000000109';
    const S_ONB_3 = '50000012-0000-4000-8000-000000000109';
    const S_ONB_4 = '50000014-0000-4000-8000-000000000109';
    const S_ONB_5 = '50000015-0000-4000-8000-000000000109';
    const SL_T2_WED = '44444444-4444-4444-8444-444444444203';
    const SL_T3_WED = '44444444-4444-4444-8444-444444444303';
    psql(`
      INSERT INTO public.calendar_slots (id, school_id, teacher_id, weekday, start_time, duration_minutes) VALUES
        ('${SL_T2_WED}', '${SC_A}', '${T2}', 3, '16:00', 50),
        ('${SL_T3_WED}', '${SC_A}', '${T3}', 3, '18:00', 50);
      INSERT INTO public.students (id, school_id, full_name) VALUES
        ('${S_ONB_1}', '${SC_A}', 'TESTE DEV Onb Solo Resched'),
        ('${S_ONB_1B}', '${SC_A}', 'TESTE DEV Onb Solo AfterEnd'),
        ('${S_ONB_2}', '${SC_A}', 'TESTE DEV Onb Duo AfterEnd 1'),
        ('${S_ONB_3}', '${SC_A}', 'TESTE DEV Onb Duo AfterEnd 2'),
        ('${S_ONB_4}', '${SC_A}', 'TESTE DEV Onb Duo Resched 1'),
        ('${S_ONB_5}', '${SC_A}', 'TESTE DEV Onb Duo Resched 2');
    `);
    // Solo to_reschedule
    const onbSoloRes = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.onboarding_prepare_enrollment('${SC_A}', jsonb_build_object(
        'aluno_id', '${S_ONB_1}', 'professor_id', '${T2}', 'pacote_id', '${PKG_15}',
        'horarios_ids', jsonb_build_array('${SL_T2_FRI}'), 'tipo', 'em_andamento',
        'data_inicio', '2026-10-01', 'data_termino', '2027-02-10', 'agendar_aulas_a_partir_de', '2027-01-11',
        'aulas_contratadas', 15, 'aulas_realizadas_antes', 5, 'aulas_restantes', 10,
        'destino_excedentes', 'to_reschedule'
      ));
    `)));
    const onbSoloStats = JSON.parse(psql(`
      SELECT json_build_object(
        'reg', count(*) FILTER (WHERE status = 'scheduled'),
        'ov', count(*) FILTER (WHERE status = 'needs_reschedule' AND origin = 'overflow' AND original_date IS NOT NULL AND original_time IS NOT NULL)
      ) FROM public.calendar_lessons WHERE contract_id = '${onbSoloRes.contrato_id}';
    `));
    assert.equal(onbSoloStats.reg + onbSoloStats.ov, 10, 'Onboarding solo to_reschedule: total = 10');
    assert.ok(onbSoloStats.ov > 0, 'Onboarding solo to_reschedule gerou excedentes needs_reschedule com datas preenchidas');

    // Solo schedule_after_end
    const onbSoloAfter = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.onboarding_prepare_enrollment('${SC_A}', jsonb_build_object(
        'aluno_id', '${S_ONB_1B}', 'professor_id', '${T2}', 'pacote_id', '${PKG_15}',
        'horarios_ids', jsonb_build_array('${SL_T2_WED}'), 'tipo', 'em_andamento',
        'data_inicio', '2026-10-01', 'data_termino', '2027-02-10', 'agendar_aulas_a_partir_de', '2027-01-11',
        'aulas_contratadas', 15, 'aulas_realizadas_antes', 5, 'aulas_restantes', 10,
        'destino_excedentes', 'schedule_after_end'
      ));
    `)));
    const onbSoloAfterStats = JSON.parse(psql(`
      SELECT json_build_object(
        'reg', count(*) FILTER (WHERE status = 'scheduled' AND origin = 'regular'),
        'after_end', count(*) FILTER (WHERE status = 'scheduled' AND origin = 'after_end')
      ) FROM public.calendar_lessons WHERE contract_id = '${onbSoloAfter.contrato_id}';
    `));
    assert.equal(onbSoloAfterStats.reg + onbSoloAfterStats.after_end, 10, 'Onboarding solo schedule_after_end: total = 10');
    assert.ok(onbSoloAfterStats.after_end > 0, 'Onboarding solo schedule_after_end gerou aulas after_end');

    // Duo schedule_after_end (usa encerrar_anteriores: true conforme modelo CSV)
    const onbDuoRes = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.onboarding_prepare_duo_enrollment('${SC_A}', jsonb_build_object(
        'aluno_1_id', '${S_ONB_2}', 'aluno_2_id', '${S_ONB_3}', 'professor_id', '${T1}', 'pacote_id', '${PKG_DUO}',
        'horarios_ids', jsonb_build_array('${SL_WED_14}'), 'tipo', 'em_andamento',
        'data_inicio', '2026-10-01', 'data_termino', '2027-02-10', 'agendar_aulas_a_partir_de', '2027-01-11',
        'aulas_contratadas', 15, 'aulas_realizadas_antes', 5, 'aulas_restantes', 10,
        'destino_excedentes', 'schedule_after_end', 'encerrar_anteriores', true
      ));
    `)));
    const onbDuoStats = JSON.parse(psql(`
      SELECT json_build_object(
        'reg', count(*) FILTER (WHERE status = 'scheduled' AND origin = 'regular'),
        'after_end', count(*) FILTER (WHERE status = 'scheduled' AND origin = 'after_end')
      ) FROM public.calendar_lessons WHERE contract_id = '${onbDuoRes.contrato_id}';
    `));
    assert.equal(onbDuoStats.reg + onbDuoStats.after_end, 10, 'Onboarding duo schedule_after_end: total = 10');
    assert.ok(onbDuoStats.after_end > 0, 'Onboarding duo schedule_after_end gerou aulas after_end');

    // Duo to_reschedule
    const onbDuoResched = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.onboarding_prepare_duo_enrollment('${SC_A}', jsonb_build_object(
        'aluno_1_id', '${S_ONB_4}', 'aluno_2_id', '${S_ONB_5}', 'professor_id', '${T3}', 'pacote_id', '${PKG_DUO}',
        'horarios_ids', jsonb_build_array('${SL_T3_WED}'), 'tipo', 'em_andamento',
        'data_inicio', '2026-10-01', 'data_termino', '2027-02-10', 'agendar_aulas_a_partir_de', '2027-01-11',
        'aulas_contratadas', 15, 'aulas_realizadas_antes', 5, 'aulas_restantes', 10,
        'destino_excedentes', 'to_reschedule', 'encerrar_anteriores', true
      ));
    `)));
    const onbDuoReschedStats = JSON.parse(psql(`
      SELECT json_build_object(
        'reg', count(*) FILTER (WHERE status = 'scheduled'),
        'ov', count(*) FILTER (WHERE status = 'needs_reschedule' AND origin = 'overflow' AND original_date IS NOT NULL AND original_time IS NOT NULL)
      ) FROM public.calendar_lessons WHERE contract_id = '${onbDuoResched.contrato_id}';
    `));
    assert.equal(onbDuoReschedStats.reg + onbDuoReschedStats.ov, 10, 'Onboarding duo to_reschedule: total = 10');
    assert.ok(onbDuoReschedStats.ov > 0, 'Onboarding duo to_reschedule gerou excedentes needs_reschedule com datas preenchidas');
    console.log('   OK: Teste 2 (Onboarding solo & duo em ambas as opcoes to_reschedule e schedule_after_end) PASSOU!');

    // TESTE 3: apply_contract_addendum com sobras (D101 + D109)
    console.log('3) Testando apply_contract_addendum gerando sobras em needs_reschedule (D101 + D109)...');
    const addRes = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.apply_contract_addendum('${C_NO_OV}', jsonb_build_object(
        'effective_date', '2027-02-15',
        'lessons_count', 12,
        'slot_ids', jsonb_build_array('${SL_MON_10}'),
        'change_end_date', false,
        'reason', 'TESTE DEV aditivo com sobras'
      ));
    `)));
    assert.ok(Number(addRes.pending_reschedule_count) > 0, 'Aditivo D101 deve gerar aulas em pending_reschedule_count');
    const addOv = JSON.parse(psql(`
      SELECT json_agg(json_build_object('orig_date', original_date, 'orig_time', to_char(original_time, 'HH24:MI'), 'origin', origin, 'enr_ok', enrollment_id IS NOT NULL) ORDER BY lesson_number)
      FROM public.calendar_lessons WHERE contract_id = '${C_NO_OV}' AND status = 'needs_reschedule';
    `));
    assert.equal(addOv.length, Number(addRes.pending_reschedule_count));
    assert.ok(addOv.every(r => r.orig_date && r.orig_date > '2027-03-15' && r.orig_time === '10:00' && r.origin === 'overflow' && r.enr_ok), 'Sobras do aditivo com original_date/time preenchidos e origin=overflow');
    console.log('   OK: Teste 3 (apply_contract_addendum com sobras NOT NULL) PASSOU!');

    // TESTE 6 (D111): Ajustar saldo de aulas (futuro, passado, 2 opcoes, reducao, mesmo valor, dry-run = real, risco adjacente)
    console.log('4) Testando Teste 6 (D111: adjust_ongoing_enrollment + calendar_adjust_ongoing_balance)...');
    // 6a. Contrato C_109_AE (inicio futuro 11/01/2027, fim 15/03/2027, 9 regular + 6 after_end = 15) -> 15 para 17 com to_reschedule
    const dry17 = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_109_AE}', '{"remaining_lessons":17,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV sim 15->17', true);
    `)));
    assert.equal(dry17.future_scheduled_count, 15);
    assert.equal(dry17.will_add, 2);
    assert.equal(dry17.will_remove, 0);

    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_109_AE}', '{"remaining_lessons":17,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV real 15->17', false);
    `));
    const aeAfter17 = JSON.parse(psql(`
      SELECT json_build_object(
        'before_start', count(*) FILTER (WHERE scheduled_date < '2027-01-11'),
        'reg', count(*) FILTER (WHERE status = 'scheduled' AND origin = 'regular'),
        'after_end', count(*) FILTER (WHERE status = 'scheduled' AND origin = 'after_end'),
        'ov', count(*) FILTER (WHERE status = 'needs_reschedule' AND origin = 'overflow'),
        'ov_dates', coalesce(json_agg(original_date ORDER BY lesson_number) FILTER (WHERE status = 'needs_reschedule'), '[]'::json),
        'ov_nums', coalesce(json_agg(lesson_number ORDER BY lesson_number) FILTER (WHERE status = 'needs_reschedule'), '[]'::json)
      ) FROM public.calendar_lessons WHERE contract_id = '${C_109_AE}';
    `));
    assert.equal(aeAfter17.before_start, 0, 'D111: NENHUMA aula nova antes do inicio do contrato (11/01/2027)');
    assert.equal(aeAfter17.reg, 9);
    assert.equal(aeAfter17.after_end, 6);
    assert.equal(aeAfter17.ov, 2, 'D111: 2 aulas novas em A reagendar (overflow)');
    assert.deepEqual(aeAfter17.ov_nums, [16, 17], 'Aulas novas numeradas #16 e #17 no final');
    assert.deepEqual(aeAfter17.ov_dates, ['2027-04-30', '2027-05-07'], 'Datas teoricas apos a ultima after_end (23/04)');

    // 6b. Mesmo contrato (agora com 9 regular + 6 after_end + 2 needs_reschedule = 17):
    // Reduzir 17 -> 15 deve apagar primeiro as 2 overflow needs_reschedule!
    const dryDown = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_109_AE}', '{"remaining_lessons":15,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV sim 17->15', true);
    `)));
    assert.equal(dryDown.future_scheduled_count, 17, 'Risco adjacente: contagem inclui as 2 needs_reschedule');
    assert.equal(dryDown.will_remove, 2);
    assert.equal(dryDown.will_add, 0);

    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_109_AE}', '{"remaining_lessons":15,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV real 17->15', false);
    `));
    assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_109_AE}' AND status = 'needs_reschedule';`)), 0, 'Reducao apagou primeiro as 2 overflow needs_reschedule');
    assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_109_AE}' AND status = 'scheduled';`)), 15, '15 agendadas preservadas');

    // 6c. Ajustar 15 -> 17 com schedule_after_end: 2 novas after_end em 30/04 e 07/05!
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_109_AE}', '{"remaining_lessons":17,"overflow_policy":"schedule_after_end"}'::jsonb, 'TESTE DEV 15->17 after_end', false);
    `));
    const aeAfterEnd17 = JSON.parse(psql(`
      SELECT json_build_object(
        'before_start', count(*) FILTER (WHERE scheduled_date < '2027-01-11'),
        'after_end', count(*) FILTER (WHERE origin = 'after_end'),
        'last_two', (SELECT json_agg(scheduled_date ORDER BY scheduled_date) FROM (SELECT scheduled_date FROM public.calendar_lessons WHERE contract_id = '${C_109_AE}' ORDER BY scheduled_date DESC LIMIT 2) x)
      ) FROM public.calendar_lessons WHERE contract_id = '${C_109_AE}';
    `));
    assert.equal(aeAfterEnd17.before_start, 0);
    assert.equal(aeAfterEnd17.after_end, 8, '6 antigas + 2 novas after_end = 8');
    assert.deepEqual(aeAfterEnd17.last_two, ['2027-04-30', '2027-05-07']);

    // 6d. Risco adjacente em C_109_RESCH (9 regular + 6 overflow needs_reschedule = 15) -> ajustar 15 para 17 cria EXATAMENTE 2 (e nao 8!)
    const dryAdj = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_109_RESCH}', '{"remaining_lessons":17,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV risco adjacente', true);
    `)));
    assert.equal(dryAdj.future_scheduled_count, 15, 'Risco adjacente: 9 scheduled + 6 needs_reschedule = 15');
    assert.equal(dryAdj.will_add, 2, 'Risco adjacente: 17 - 15 = 2 (NAO 8!)');
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_109_RESCH}', '{"remaining_lessons":17,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV risco adjacente real', false);
    `));
    assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_109_RESCH}' AND status = 'needs_reschedule';`)), 8, '6 + 2 = 8 needs_reschedule');
    // Mesmo valor (17 -> 17): 0 adicoes e 0 remocoes
    const drySame = JSON.parse(psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.adjust_ongoing_enrollment('${C_109_RESCH}', '{"remaining_lessons":17,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV mesmo valor', true);
    `)));
    assert.equal(drySame.will_add, 0);
    assert.equal(drySame.will_remove, 0);

    // 6e. Inicio passado: calendar_adjust_ongoing_balance agenda a partir de hoje (nunca antes de hoje)
    const L_PAST = '90000020-0000-4000-8000-000000000111';
    const S_PAST = '50000020-0000-4000-8000-000000000111';
    const C_PAST = '60000020-0000-4000-8000-000000000111';
    psql(`
      INSERT INTO public.leads (id, school_id, name, status) VALUES ('${L_PAST}', '${SC_A}', 'TESTE DEV D111 Passado', 'convertido');
      INSERT INTO public.students (id, school_id, lead_id, full_name) VALUES ('${S_PAST}', '${SC_A}', '${L_PAST}', 'TESTE DEV D111 Passado');
    `);
    psql(asRoleSQL('authenticated', ADM_A, `
      INSERT INTO public.contracts (id, school_id, lead_id, student_id, kind, status, enrollment_origin, schedule_from_date, terms)
      VALUES (
        '${C_PAST}', '${SC_A}', '${L_PAST}', '${S_PAST}', 'individual', 'signed', 'ongoing', (now() AT TIME ZONE 'America/Sao_Paulo')::date,
        jsonb_build_object(
          'teacher_id', '${T3}', 'course', 'Ingles', 'lessons_count', 10, 'weekly_frequency', 1,
          'start_date', '2026-08-01', 'end_date', '2027-06-30', 'lesson_time', '22:00',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_T3_FRI}'), 'calculated_end', '2027-06-30'),
          'ongoing', jsonb_build_object('remaining_lessons', 2, 'lessons_done_before', 8, 'schedule_from_date', ((now() AT TIME ZONE 'America/Sao_Paulo')::date)::text, 'overflow_policy', 'to_reschedule')
        )
      );
    `));
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.calendar_adjust_ongoing_balance('${C_PAST}', '{"remaining_lessons":4,"overflow_policy":"to_reschedule"}'::jsonb, 'TESTE DEV inicio passado', false);
    `));
    const pastCheck = JSON.parse(psql(`
      SELECT json_build_object(
        'total', count(*),
        'before_today', count(*) FILTER (WHERE scheduled_date < (now() AT TIME ZONE 'America/Sao_Paulo')::date)
      ) FROM public.calendar_lessons WHERE contract_id = '${C_PAST}';
    `));
    assert.equal(pastCheck.total, 4);
    assert.equal(pastCheck.before_today, 0, 'Inicio passado: nunca agenda antes de hoje');
    console.log('   OK: Teste 6 (D111 futuro/passado + 2 opcoes + reducao + dry-run=real + risco adjacente) PASSOU!');

    // TESTES 4 e 5 (D110): resolucao nomeada unica + permissoes + imediato / aviso previo / termino natural
    console.log('5) Testando Testes 4 e 5 (D110: resolucao PostgREST unica, GRANTs, admin-only, imediato/aviso/termino)...');
    assert.equal(postgrestCandidates('close_enrollment', ['p_contract_id', 'p_reason', 'p_closed_date', 'p_keep_until_date']).length, 1, 'close_enrollment (4 args) deve casar com EXATAMENTE 1 funcao');
    assert.equal(postgrestCandidates('close_enrollment', ['p_contract_id']).length, 1, 'close_enrollment (1 arg) deve casar com EXATAMENTE 1 funcao');
    assert.equal(postgrestCandidates('calendar_update_student_schedule', ['p_school', 'p_student', 'p_teacher', 'p_slots']).length, 1, 'calendar_update_student_schedule (4 args) deve casar com EXATAMENTE 1 funcao');
    assert.equal(postgrestCandidates('calendar_update_student_schedule', ['p_school', 'p_student', 'p_teacher', 'p_slots', 'p_from_date', 'p_until_date']).length, 1, 'calendar_update_student_schedule (6 args) deve casar com EXATAMENTE 1 funcao');
    const overlaps = findOverlappingOverloads();
    assert.equal(overlaps.length, 0, `Nao deve haver sobrecargas ambiguas no banco isolado: ${JSON.stringify(overlaps)}`);

    // GRANTs de close_enrollment: anon/PUBLIC = false; authenticated/service_role = true
    const grantsClose = JSON.parse(psql(`
      SELECT json_build_object(
        'anon', has_function_privilege('anon', 'public.close_enrollment(uuid,text,date,numeric,numeric,boolean,text)', 'EXECUTE'),
        'pub', has_function_privilege('public', 'public.close_enrollment(uuid,text,date,numeric,numeric,boolean,text)', 'EXECUTE'),
        'auth', has_function_privilege('authenticated', 'public.close_enrollment(uuid,text,date,numeric,numeric,boolean,text)', 'EXECUTE'),
        'svc', has_function_privilege('service_role', 'public.close_enrollment(uuid,text,date,numeric,numeric,boolean,text)', 'EXECUTE')
      );
    `));
    assert.deepEqual(grantsClose, { anon: false, pub: false, auth: true, svc: true }, 'GRANTs de close_enrollment corretos');

    // Professor (nao admin) nao pode chamar close_enrollment
    const nonAdminCloseErr = psql(asRoleSQL('authenticated', TCH_USER, `
      SELECT public.close_enrollment(p_contract_id => '${C_109_RESCH}', p_reason => 'manual', p_closed_date => (now() AT TIME ZONE 'America/Sao_Paulo')::date, p_keep_until_date => false);
    `), { expectError: true });
    assert.match(nonAdminCloseErr, /Apenas administradores/i, 'Nao-admin deve ser bloqueado em close_enrollment');

    // Aviso previo (data futura 2027-02-01) em C_109_AE
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.close_enrollment(p_contract_id => '${C_109_AE}', p_reason => 'aviso previo teste', p_closed_date => '2027-02-01'::date, p_keep_until_date => true);
    `));
    const noticeCheck = JSON.parse(psql(`
      SELECT json_build_object(
        'enr_status', (SELECT status FROM public.enrollments WHERE id = (SELECT enrollment_id FROM public.contracts WHERE id = '${C_109_AE}')),
        'enr_notice_eff', (SELECT cancellation_effective_date FROM public.enrollments WHERE id = (SELECT enrollment_id FROM public.contracts WHERE id = '${C_109_AE}')),
        'c_status', (SELECT status FROM public.contracts WHERE id = '${C_109_AE}'),
        'slots_kept', (SELECT cardinality(calendar_slot_ids) FROM public.students WHERE id = '${S_109_AE}'),
        'kept_before', (SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_109_AE}' AND status = 'scheduled' AND scheduled_date <= '2027-02-01'),
        'canc_after', (SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_109_AE}' AND status = 'cancelled')
      );
    `));
    assert.ok(['active', 'scheduled'].includes(noticeCheck.enr_status), 'Aviso previo mantem matricula ativa/agendada');
    assert.equal(noticeCheck.enr_notice_eff, '2027-02-01');
    assert.equal(noticeCheck.c_status, 'signed');
    assert.equal(noticeCheck.slots_kept, 1, 'Aviso previo mantem horario semanal do aluno');
    assert.ok(noticeCheck.kept_before > 0 && noticeCheck.canc_after > 0, 'Aulas ate 01/02 mantidas; aulas apos 01/02 canceladas');

    // Cancelamento imediato em C_109_RESCH (tem 9 scheduled + 8 needs_reschedule)
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.close_enrollment(p_contract_id => '${C_109_RESCH}', p_reason => 'cancelamento imediato', p_closed_date => (now() AT TIME ZONE 'America/Sao_Paulo')::date, p_keep_until_date => false);
    `));
    const immCheck = JSON.parse(psql(`
      SELECT json_build_object(
        'enr_status', (SELECT status FROM public.enrollments WHERE id = (SELECT enrollment_id FROM public.contracts WHERE id = '${C_109_RESCH}')),
        'c_status', (SELECT status FROM public.contracts WHERE id = '${C_109_RESCH}'),
        'open_lessons', (SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_109_RESCH}' AND status <> 'cancelled'),
        'slots_after', (SELECT cardinality(calendar_slot_ids) FROM public.students WHERE id = '${S_R109}'),
        'teacher_after', (SELECT calendar_teacher_id FROM public.students WHERE id = '${S_R109}')
      );
    `));
    assert.deepEqual(immCheck, { enr_status: 'cancelled', c_status: 'closed', open_lessons: 0, slots_after: 0, teacher_after: null }, 'Cancelamento imediato cancela matricula+contrato+aulas (inclusive sem data) e libera horario');

    // Encerramento por termino natural em C_PAST -> horario semanal MANTIDO!
    psql(asRoleSQL('authenticated', ADM_A, `
      SELECT public.close_enrollment(p_contract_id => '${C_PAST}', p_reason => 'term_end', p_closed_date => (now() AT TIME ZONE 'America/Sao_Paulo')::date, p_keep_until_date => false);
    `));
    const termCheck = JSON.parse(psql(`
      SELECT json_build_object(
        'enr_status', (SELECT status FROM public.enrollments WHERE id = (SELECT enrollment_id FROM public.contracts WHERE id = '${C_PAST}')),
        'c_status', (SELECT status FROM public.contracts WHERE id = '${C_PAST}'),
        'slots_after', (SELECT cardinality(calendar_slot_ids) FROM public.students WHERE id = '${S_PAST}')
      );
    `));
    assert.deepEqual(termCheck, { enr_status: 'closed', c_status: 'closed', slots_after: 1 }, 'Encerramento por termino natural mantem horario semanal do aluno');
    console.log('   OK: Testes 4 e 5 (D110 completo) PASSARAM!');

    // TESTE 7: delete_enrollment_cascade (admin vs nao-admin, apaga tudo sem residuo)
    console.log('6) Testando Teste 7 (delete_enrollment_cascade completo)...');
    const nonAdminDelErr = psql(asRoleSQL('authenticated', TCH_USER, `
      SELECT public.delete_enrollment_cascade('${SC_A}', (SELECT enrollment_id FROM public.contracts WHERE id = '${C_NO_OV}'));
    `), { expectError: true });
    assert.match(nonAdminDelErr, /Apenas administradores/i);
    const enrNoOv = psql(`SELECT enrollment_id FROM public.contracts WHERE id = '${C_NO_OV}';`);
    psql(asRoleSQL('authenticated', ADM_A, `SELECT public.delete_enrollment_cascade('${SC_A}', '${enrNoOv}');`));
    assert.equal(Number(psql(`SELECT count(*) FROM public.enrollments WHERE id = '${enrNoOv}';`)), 0);
    assert.equal(Number(psql(`SELECT count(*) FROM public.contracts WHERE id = '${C_NO_OV}';`)), 0);
    assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${C_NO_OV}';`)), 0);
    console.log('   OK: Teste 7 (delete_enrollment_cascade) PASSOU!');

    console.log('\n=== SUCESSO: TODOS OS TESTES SQL ISOLADOS v8.10.1 (COM RESTRICOES REAIS DE PRODUCAO) PASSARAM! ===');
  } finally {
    stopContainer();
  }
}

run().catch(err => {
  console.error('\nFALHA NOS TESTES SQL v8.10.1:', err);
  process.exit(1);
});
