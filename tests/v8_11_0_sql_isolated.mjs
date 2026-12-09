// Campanella v8.11.0 (Fase 1 de 2) — Testes SQL Isolados Espelhando Producao (PG15 Docker)
// Cobre:
//   - Reproducao dos comportamentos antigos ANTES de sql/59 (CANC 7-arg, DUO student2_id ambiguo, PERM 8 sobrecargas + cancel_school_deletion admin comum + schools UPDATE direto)
//   - Aplicacao de sql/59 2x seguidas (idempotencia + 0 linhas reais alteradas)
//   - CANC: cancelamento imediato (individual & dupla, motivo apenas observacao), termino natural (mantem horario, rejeita data futura),
//           cancelamento agendado (futuro, lessons > eff canceladas c/ original_date/time, horario mantido, scheduled_cancellation_date sem cancellation_notice_at),
//           bloqueios 1.3.g (alterar horario, ajustar saldo, reagendar > eff, pular > eff, pausa push > eff vs reagendar <= eff permitido),
//           update_scheduled_cancellation (antecipar, adiar com restauracao + conflito -> needs_reschedule, erro <= hoje, desfazer + M22 renumber),
//           apply_due_enrollment_cancellations (leitura derivada antes do job, permissoes, conclusao automatica, idempotencia, preservacao em rematricula futura)
//   - DUO:  onboarding_prepare_duo_enrollment com encerrar_anteriores=false (sucesso sem ambiguidade, erro aluno 1 ativo, erro aluno 2 ativo, encerrar_anteriores=true, ongoing duo)
//   - PERM: 0 sobrecargas legadas (8 removidas), cancel_school_deletion bloqueado p/ admin comum e liberado p/ Super Admin e Platform Admin,
//           public.schools UPDATE direto bloqueado em admin_user_id/deletion_*/contact_email e permitido em name (renameSchool) com trigger updated_at,
//           update_school_details(6 args) OK, proacl verificado nas 24 funcoes (anon SO em school_admin_invite_preview e student_portal_view; service_role SO nas 4 internas).
// ZERO chamadas ao banco de producao. Dados 100% sinteticos "TESTE DEV".
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_CONTAINER = `campanella-v8110-sql-${process.pid}`;
const PG_DB = 'campanella_v8110_test';

const MIG54 = fs.readFileSync(path.join(ROOT, 'sql/54_upgrade_v8100_enrollments_schema_and_migration.sql'), 'utf8');
const MIG55 = fs.readFileSync(path.join(ROOT, 'sql/55_upgrade_v8100_m22_renumber_and_m19_overflow.sql'), 'utf8');
const MIG56 = fs.readFileSync(path.join(ROOT, 'sql/56_upgrade_v8100_enrollment_lifecycle_and_rpcs.sql'), 'utf8');
const MIG57 = fs.readFileSync(path.join(ROOT, 'sql/57_upgrade_v8101_fix_d109_d110_d111.sql'), 'utf8');
const MIG58 = fs.readFileSync(path.join(ROOT, 'sql/58_upgrade_v8102_fix_d112_d113_d114.sql'), 'utf8');
const MIG59 = fs.readFileSync(path.join(ROOT, 'sql/59_upgrade_v8110_cancelamento_agendado_dupla_permissoes_modelos.sql'), 'utf8');
const REF_SQL = fs.readFileSync(path.join(ROOT, 'sql/_referencia_funcoes_banco_20261209_v8102.sql'), 'utf8').replace(/\r\n/g, '\n');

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
  'lock_sent_contract(',
  'mark_contract_closed(',
  'calendar_expire_reservations(',
  'calendar_explain_schedule_pending_reason(',
  'calendar_update_student_schedule(',
  'calendar_reschedule(',
  'calendar_skip_lesson(',
  'calendar_create_student_pause(',
  'calendar_student_pause_impact(',
  'calendar_estimate_remaining(',
  'calendar_overview(',
  'calendar_weekly_roster(',
  'calendar_year_summary(',
  'student_portal_view(',
  'student_reports_list(',
  'calendar_unrecorded_lessons(',
  'finalize_external_enrollment(',
  'void_manual_contract(',
  'close_prior_student_contracts(',
  'onboarding_prepare_duo_enrollment(',
  'cancel_school_deletion(',
  'update_school_details(p_school uuid, p_name text, p_email text, p_phone text, p_address text, p_cnpj text)',
  'update_school_details(p_school uuid, p_name text, p_email text, p_phone text, p_address text)',
  'schedule_school_deletion(p_school uuid, p_confirm_name text)',
  'schedule_school_deletion(p_school uuid)',
  'issue_license_key(p_recipient_name text, p_recipient_email text, p_school_name text, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date)',
  'issue_license_key(p_recipient_name text, p_recipient_email text, p_school_name text, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date, p_plan text, p_extra_students_packs integer, p_extra_teachers integer)',
  'issue_school_renewal_key(p_school uuid, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date)',
  'issue_school_renewal_key(p_school uuid, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date, p_plan text, p_extra_students_packs integer, p_extra_teachers integer)',
  'manage_school_license(p_school uuid, p_action text, p_days integer, p_expires_on date, p_note text)',
  'manage_school_license(p_school uuid, p_action text, p_days integer, p_expires_on date, p_note text, p_plan text, p_extra_students_packs integer, p_extra_teachers integer)',
  'school_admin_revoke_invite(p_invite_id uuid)',
  'school_admin_revoke_invite(p_school uuid, p_invite_id uuid)',
  'school_admin_toggle_teacher(p_school uuid, p_user_id uuid, p_enable boolean)',
  'school_admin_toggle_teacher(p_school uuid, p_user_id uuid, p_enable boolean, p_name text)',
  'transfer_school_admin(p_school uuid, p_new_admin uuid)',
  'transfer_school_admin(p_school uuid, p_email text)',
  'school_admin_invite_preview(',
  'school_admin_accept_invite(',
  'school_admin_create_invite(',
  'school_admin_list(',
  'school_admin_remove_member(',
  'accept_my_pending_invites(',
  'activate_school_license(',
  'create_school(',
  'redeem_school_renewal_key(',
  'revoke_license_key(',
  'revoke_school_renewal_key(',
  'begin_school_purge(',
  'purge_school_permanently(',
  'remove_school_member(',
  'manage_school_member('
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

function dateOffset(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function nextWeekdayFrom(baseIso, targetDow) {
  const d = new Date(`${baseIso}T12:00:00Z`);
  for (let i = 0; i < 14; i++) {
    if (d.getUTCDay() === targetDow) return d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return baseIso;
}

const SCH_A = '11111111-1111-4111-8111-111111111111';
const SUPER_A = 'aaaa0001-1111-4111-8111-111111111111';
const COMMON_ADM_A = 'aaaa0002-1111-4111-8111-111111111111';
const PLAT_ADM = 'aaaa0003-1111-4111-8111-111111111111';
const TCH_USER = 'bbbb0001-1111-4111-8111-111111111111';
const TCH_1 = 'cccc0001-1111-4111-8111-111111111111';
const TCH_2 = 'cccc0002-1111-4111-8111-111111111111';
const SL_MON = 'dddd0001-1111-4111-8111-111111111111';
const SL_WED = 'dddd0002-1111-4111-8111-111111111111';
const SL_T2_FRI = 'dddd0003-1111-4111-8111-111111111111';
const SL_TUE = 'dddd0004-1111-4111-8111-111111111111';
const PKG_STD = 'eeee0001-1111-4111-8111-111111111111';
const PKG_DUO = 'eeee0002-1111-4111-8111-111111111111';

const SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA extensions;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;

CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  email text,
  email_confirmed_at timestamptz DEFAULT now(),
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb
);

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user);
$$;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY,
  email text,
  full_name text,
  role text DEFAULT 'user'
);

CREATE TABLE public.platform_admins (
  user_id uuid PRIMARY KEY
);

CREATE TABLE public.schools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_by uuid,
  admin_user_id uuid,
  contact_email text,
  contact_phone text,
  address text,
  cnpj text,
  deletion_requested_at timestamptz,
  deletion_due_at timestamptz,
  deletion_started_at timestamptz,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END;
$$;
CREATE TRIGGER trg_schools_updated_at BEFORE UPDATE ON public.schools FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.school_members (
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'admin',
  created_at timestamptz DEFAULT now(),
  PRIMARY KEY (school_id, user_id)
);

CREATE TABLE public.school_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL UNIQUE REFERENCES public.schools(id) ON DELETE CASCADE,
  owner_name text DEFAULT ''
);

CREATE TABLE public.school_licenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL UNIQUE REFERENCES public.schools(id) ON DELETE CASCADE,
  kind text DEFAULT 'paga',
  plan text DEFAULT 'essencial',
  extra_students_packs integer DEFAULT 0,
  extra_teachers integer DEFAULT 0,
  expires_on date,
  suspended_at timestamptz,
  issued_by uuid,
  updated_by uuid,
  note text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.license_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash text UNIQUE,
  code_preview text,
  recipient_name text,
  recipient_email text,
  school_name text,
  kind text,
  plan text DEFAULT 'essencial',
  extra_students_packs integer DEFAULT 0,
  extra_teachers integer DEFAULT 0,
  validity_mode text,
  validity_days integer,
  expires_on date,
  created_by uuid,
  revoked_at timestamptz,
  redeemed_at timestamptz,
  redeemed_by uuid,
  redeemed_school_id uuid
);

CREATE TABLE public.school_renewal_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid,
  code_hash text UNIQUE,
  code_preview text,
  kind text,
  plan text DEFAULT 'essencial',
  extra_students_packs integer DEFAULT 0,
  extra_teachers integer DEFAULT 0,
  validity_mode text,
  validity_days integer,
  expires_on date,
  created_by uuid,
  revoked_at timestamptz,
  redeemed_at timestamptz,
  redeemed_by uuid
);

CREATE TABLE public.license_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid,
  key_id uuid,
  action text,
  actor_id uuid,
  detail jsonb,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.school_admin_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  email text NOT NULL,
  full_name text,
  also_teacher boolean DEFAULT false,
  token_hash text,
  invite_token text,
  expires_at timestamptz,
  accepted_at timestamptz,
  accepted_by uuid,
  revoked_at timestamptz,
  created_by uuid,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.teachers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL,
  email text,
  active boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.calendar_teacher_users (
  school_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz DEFAULT now(),
  PRIMARY KEY (school_id, teacher_id)
);

CREATE TABLE public.packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  name text NOT NULL,
  kind text DEFAULT 'individual',
  lessons_count integer NOT NULL DEFAULT 10,
  weekly_frequency integer NOT NULL DEFAULT 1,
  default_total numeric(12,2) DEFAULT 1000,
  active boolean DEFAULT true,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.contract_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'individual',
  template_html text,
  body_text text,
  active boolean DEFAULT true,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  name text NOT NULL,
  student2_name text,
  kind text DEFAULT 'individual',
  guardian_name text,
  phone text,
  crm_service text,
  status text DEFAULT 'novo',
  crm_stage text,
  crm_outcome text,
  source text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  lead_id uuid UNIQUE,
  full_name text NOT NULL,
  cpf text,
  email text,
  phone text,
  birth_date date,
  address text,
  cep text,
  is_minor boolean DEFAULT false,
  guardian_name text,
  guardian_cpf text,
  guardian_phone text,
  guardian_email text,
  guardian_birth_date date,
  guardian_address text,
  guardian_cep text,
  calendar_teacher_id uuid,
  calendar_slot_ids uuid[] DEFAULT '{}'::uuid[],
  current_schedule jsonb,
  current_weekly_days integer[],
  current_lesson_time time,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.interviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  lead_id uuid,
  package_id uuid,
  interviewer_id uuid,
  teacher_id uuid,
  course text,
  lessons_count integer,
  weekly_frequency integer,
  calendar_slot_ids uuid[],
  weekly_days integer[],
  lesson_time time,
  lesson_schedule jsonb,
  start_date date,
  end_date date,
  total_amount numeric(12,2),
  total_extenso text,
  installments integer,
  installment_amount numeric(12,2),
  first_installment_amount numeric(12,2),
  first_due_date date,
  payment_method text,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  lead_id uuid,
  student_id uuid REFERENCES public.students(id) ON DELETE SET NULL,
  student2_id uuid REFERENCES public.students(id) ON DELETE SET NULL,
  interview_id uuid,
  previous_contract_id uuid,
  contract_type_id uuid,
  kind text NOT NULL DEFAULT 'individual',
  status text NOT NULL DEFAULT 'draft',
  terms jsonb NOT NULL DEFAULT '{}'::jsonb,
  template_html text,
  template_version text,
  owner_name text,
  owner_signature_png text,
  student_snapshot jsonb,
  signature_png text,
  signed_name text,
  signed_document_html text,
  signed_hash text,
  signed_at timestamptz,
  token_hash text,
  token_expires_at timestamptz,
  audit jsonb DEFAULT '{}'::jsonb,
  closed_at timestamptz,
  closure_reason text,
  signer_student_index smallint,
  enrollment_origin text DEFAULT 'new',
  schedule_from_date date,
  onboarded_at timestamptz,
  created_by uuid,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.calendar_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  weekday integer,
  slot_date date,
  start_time time NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 60,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.calendar_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  teacher_id uuid,
  start_date date NOT NULL,
  end_date date NOT NULL,
  start_time time,
  end_time time,
  reason text,
  cancelled_at timestamptz,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.calendar_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL,
  slot_id uuid,
  lesson_number integer NOT NULL,
  original_date date,
  original_time time,
  scheduled_date date,
  start_time time,
  duration_minutes integer NOT NULL DEFAULT 60,
  status text NOT NULL DEFAULT 'scheduled',
  origin text NOT NULL DEFAULT 'regular',
  manual_override boolean NOT NULL DEFAULT false,
  reservation_expires_at timestamptz,
  makeup_deadline date,
  recorded_at timestamptz,
  recorded_by uuid,
  notes text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.calendar_lesson_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  lesson_id uuid NOT NULL REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  actor_id uuid,
  event text NOT NULL,
  old_date date,
  old_time time,
  new_date date,
  new_time time,
  note text,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.calendar_student_pauses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  student_id uuid NOT NULL,
  contract_id uuid,
  teacher_id uuid,
  start_date date NOT NULL,
  end_date date NOT NULL,
  reason text,
  affected_count integer DEFAULT 0,
  affected_lessons jsonb DEFAULT '[]'::jsonb,
  created_by uuid,
  cancelled_at timestamptz,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.calendar_legacy_adoptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  contract_id uuid NOT NULL UNIQUE,
  completed_before_v6 integer DEFAULT 0
);

CREATE TABLE public.lesson_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  contract_id uuid,
  lesson_id uuid NOT NULL UNIQUE REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  teacher_id uuid,
  content text,
  homework text,
  homework_due_date date,
  student_note text,
  internal_note text,
  links jsonb DEFAULT '[]'::jsonb,
  visible_to_student boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.student_portal_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  student_id uuid NOT NULL,
  token text,
  token_hash text NOT NULL,
  show_lesson_count boolean DEFAULT true,
  revoked_at timestamptz,
  last_viewed_at timestamptz,
  view_count integer DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.crm_appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  teacher_id uuid,
  scheduled_at timestamptz NOT NULL,
  duration_minutes integer DEFAULT 30,
  state text DEFAULT 'scheduled',
  note text,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.external_signatures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  contract_id uuid NOT NULL,
  status text DEFAULT 'sent',
  provider_request_id text,
  environment text,
  completed_at timestamptz,
  final_sha256 text,
  source_sha256 text
);

CREATE OR REPLACE FUNCTION public.is_platform_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid());
$$;
CREATE OR REPLACE FUNCTION public.is_school_admin(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.school_members m WHERE m.school_id = p_school AND m.user_id = auth.uid() AND m.role = 'admin'
  ) OR EXISTS (
    SELECT 1 FROM public.schools s WHERE s.id = p_school AND s.admin_user_id = auth.uid()
  );
$$;
CREATE OR REPLACE FUNCTION public.is_school_super_admin(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.schools s WHERE s.id = p_school AND s.admin_user_id = auth.uid());
$$;
CREATE OR REPLACE FUNCTION public.is_school_member(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_school_admin(p_school) OR EXISTS (
    SELECT 1 FROM public.school_members m WHERE m.school_id = p_school AND m.user_id = auth.uid()
  );
$$;
CREATE OR REPLACE FUNCTION public.has_active_school_license(p_school uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.school_licenses l
     WHERE l.school_id = p_school
       AND l.suspended_at IS NULL
       AND (l.expires_on IS NULL OR l.expires_on >= (now() AT TIME ZONE 'America/Sao_Paulo')::date)
  );
$$;
CREATE OR REPLACE FUNCTION public.calendar_can_manage(p_school uuid, p_teacher uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_school_admin(p_school) OR EXISTS (
    SELECT 1 FROM public.calendar_teacher_users tu
     WHERE tu.school_id = p_school AND tu.teacher_id = p_teacher AND tu.user_id = auth.uid()
  );
$$;

-- RLS espelhando producao em public.schools (antes da sql/59: authenticated tem UPDATE pleno na tabela)
ALTER TABLE public.schools ENABLE ROW LEVEL SECURITY;
CREATE POLICY schools_member_select ON public.schools FOR SELECT TO authenticated
  USING (public.is_school_member(id) OR public.is_platform_admin());
CREATE POLICY schools_admin_update ON public.schools FOR UPDATE TO authenticated
  USING (public.is_school_admin(id)) WITH CHECK (public.is_school_admin(id));
GRANT SELECT, UPDATE ON public.schools TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contracts, public.students, public.teachers, public.packages, public.contract_types, public.leads, public.interviews, public.calendar_slots, public.calendar_lessons, public.calendar_lesson_history, public.calendar_student_pauses, public.calendar_blocks, public.lesson_reports, public.student_portal_links, public.school_members, public.school_settings, public.school_licenses, public.school_admin_invites, public.profiles TO authenticated;
`;

function main() {
  console.log('=== Campanella v8.11.0 — Testes SQL Isolados (Docker PG15) ===');
  startContainer();
  try {
    console.log('1) Montando schema v8.10.2 (espelhando producao com 8 sobrecargas legadas)...');
    psql(SCHEMA_SQL);
    psql(MIG54);
    psql(MIG55);
    psql(BASE_FUNCS);
    psql(MIG56);
    psql(MIG57);
    psql(MIG58);

    // Seed triggers from contracts -> espelhando producao
    psql(`
      CREATE TRIGGER lock_sent_contract_trg BEFORE UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.lock_sent_contract();
      CREATE TRIGGER zz_mark_contract_closed BEFORE UPDATE ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.mark_contract_closed();
      CREATE TRIGGER calendar_seed_contract_v6 AFTER INSERT ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_seed_contract();
      CREATE TRIGGER calendar_contract_status_sync_v6 AFTER UPDATE OF status ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_contract_status_sync();
      CREATE TRIGGER calendar_student_teacher_contract_v63 AFTER INSERT OR UPDATE OF student_id, student2_id, status ON public.contracts FOR EACH ROW EXECUTE FUNCTION public.calendar_student_teacher_on_contract();
    `);

    // Seed base users, school, teachers, slots, packages
    psql(`
      INSERT INTO auth.users(id, email) VALUES
        ('${SUPER_A}', 'super@example.invalid'),
        ('${COMMON_ADM_A}', 'admin_comum@example.invalid'),
        ('${PLAT_ADM}', 'platform@example.invalid'),
        ('${TCH_USER}', 'prof@example.invalid');
      INSERT INTO public.profiles(id, email, full_name) VALUES
        ('${SUPER_A}', 'super@example.invalid', 'TESTE DEV Super Admin'),
        ('${COMMON_ADM_A}', 'admin_comum@example.invalid', 'TESTE DEV Admin Comum'),
        ('${PLAT_ADM}', 'platform@example.invalid', 'TESTE DEV Platform Admin'),
        ('${TCH_USER}', 'prof@example.invalid', 'TESTE DEV Professor');
      INSERT INTO public.platform_admins(user_id) VALUES ('${PLAT_ADM}');
      INSERT INTO public.schools(id, name, created_by, admin_user_id, contact_email)
        VALUES ('${SCH_A}', 'TESTE DEV Escola v8110', '${SUPER_A}', '${SUPER_A}', 'escola@example.invalid');
      INSERT INTO public.school_members(school_id, user_id, role) VALUES
        ('${SCH_A}', '${SUPER_A}', 'admin'),
        ('${SCH_A}', '${COMMON_ADM_A}', 'admin');
      INSERT INTO public.school_settings(school_id, owner_name) VALUES ('${SCH_A}', 'TESTE DEV Owner');
      INSERT INTO public.school_licenses(school_id, kind, plan, expires_on)
        VALUES ('${SCH_A}', 'cortesia', 'profissional', current_date + 365);
      INSERT INTO public.teachers(id, school_id, name, email, active) VALUES
        ('${TCH_1}', '${SCH_A}', 'TESTE DEV Prof 1', 'prof@example.invalid', true),
        ('${TCH_2}', '${SCH_A}', 'TESTE DEV Prof 2', 'prof2@example.invalid', true);
      INSERT INTO public.calendar_teacher_users(school_id, teacher_id, user_id) VALUES ('${SCH_A}', '${TCH_1}', '${TCH_USER}');
      INSERT INTO public.calendar_slots(id, school_id, teacher_id, weekday, start_time, duration_minutes, active) VALUES
        ('${SL_MON}', '${SCH_A}', '${TCH_1}', 1, '09:00', 60, true),
        ('${SL_TUE}', '${SCH_A}', '${TCH_1}', 2, '10:00', 60, true),
        ('${SL_WED}', '${SCH_A}', '${TCH_1}', 3, '11:00', 60, true),
        ('${SL_T2_FRI}', '${SCH_A}', '${TCH_2}', 5, '14:00', 60, true);
      INSERT INTO public.packages(id, school_id, name, kind, lessons_count, weekly_frequency, default_total, active) VALUES
        ('${PKG_STD}', '${SCH_A}', 'TESTE DEV Pacote 8', 'individual', 8, 1, 800, true),
        ('${PKG_DUO}', '${SCH_A}', 'TESTE DEV Dupla 6', 'dupla', 6, 1, 1200, true);
    `);

    const startFutureMon = nextWeekdayFrom(dateOffset(7), 1);

    // -------------------------------------------------------------------------
    // FASE A — REPRODUCAO DOS BUGS ANTIGOS (ANTES DE sql/59)
    // -------------------------------------------------------------------------
    console.log('2) Reproduzindo os 3 bugs/comportamentos antigos ANTES de sql/59...');

    // A.1 DUO antigo: onboarding_prepare_duo_enrollment com encerrar_anteriores=false -> ERRO ambiguidade student2_id!
    const sDuo1 = '10000001-1111-4111-8111-111111111111';
    const sDuo2 = '10000002-1111-4111-8111-111111111111';
    psql(`
      INSERT INTO public.students(id, school_id, full_name, phone) VALUES
        ('${sDuo1}', '${SCH_A}', 'TESTE DEV Duo A1', '11999990001'),
        ('${sDuo2}', '${SCH_A}', 'TESTE DEV Duo A2', '11999990002');
    `);
    const duoOldErr = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.onboarding_prepare_duo_enrollment('${SCH_A}', jsonb_build_object(
        'aluno_1_id', '${sDuo1}', 'aluno_2_id', '${sDuo2}',
        'professor_id', '${TCH_1}', 'pacote_id', '${PKG_DUO}',
        'contrato_preexistente', true, 'horarios_ids', jsonb_build_array('${SL_MON}'),
        'data_inicio', '${startFutureMon}', 'encerrar_anteriores', false
      ));
    `), { expectError: true });
    assert.ok(duoOldErr.includes('student2_id') && duoOldErr.includes('ambiguous'), `ANTES sql/59: esperava erro de ambiguidade em student2_id, obtido: ${duoOldErr}`);
    console.log('   OK [ANTES sql/59]: DUO reproduzido — erro "column reference student2_id is ambiguous" confirmado.');

    // A.2 PERM antigo: 8 sobrecargas legadas existem; admin comum consegue chamar cancel_school_deletion; authenticated consegue UPDATE direto em admin_user_id!
    const oldOverloads = Number(psql(`
      SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND (p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')') IN (
        'issue_license_key(p_recipient_name text, p_recipient_email text, p_school_name text, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date)',
        'issue_school_renewal_key(p_school uuid, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date)',
        'manage_school_license(p_school uuid, p_action text, p_days integer, p_expires_on date, p_note text)',
        'update_school_details(p_school uuid, p_name text, p_email text, p_phone text, p_address text)',
        'schedule_school_deletion(p_school uuid)',
        'school_admin_revoke_invite(p_invite_id uuid)',
        'school_admin_toggle_teacher(p_school uuid, p_user_id uuid, p_enable boolean)',
        'transfer_school_admin(p_school uuid, p_new_admin uuid)'
      );
    `));
    assert.equal(oldOverloads, 8, 'ANTES sql/59: devem existir as 8 sobrecargas legadas');

    psql(`UPDATE public.schools SET deletion_requested_at = now(), deletion_due_at = now() + interval '30 days' WHERE id = '${SCH_A}';`);
    psql(asRoleSQL('authenticated', COMMON_ADM_A, `SELECT public.cancel_school_deletion('${SCH_A}');`));
    const restoredByCommon = psql(`SELECT deletion_requested_at IS NULL FROM public.schools WHERE id = '${SCH_A}';`);
    assert.equal(restoredByCommon, 't', 'ANTES sql/59: admin comum conseguia chamar cancel_school_deletion');

    psql(asRoleSQL('authenticated', COMMON_ADM_A, `UPDATE public.schools SET deletion_due_at = now() + interval '99 days' WHERE id = '${SCH_A}';`));
    psql(`UPDATE public.schools SET deletion_due_at = NULL WHERE id = '${SCH_A}';`);
    console.log('   OK [ANTES sql/59]: PERM reproduzido — 8 sobrecargas presentes, admin comum restaurou escola e UPDATE direto em deletion_due_at funcionou.');

    // A.3 CANC antigo: close_enrollment tem 7 args (p_keep_until_date) e nao existem apply_due_enrollment_cancellations / update_scheduled_cancellation
    const oldCloseArgs = psql(`SELECT pg_get_function_identity_arguments(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='close_enrollment';`);
    assert.ok(oldCloseArgs.includes('p_keep_until_date'), 'ANTES sql/59: close_enrollment usava p_keep_until_date');
    assert.equal(psql(`SELECT to_regprocedure('public.apply_due_enrollment_cancellations(uuid)') IS NULL;`), 't');
    console.log('   OK [ANTES sql/59]: CANC reproduzido — close_enrollment legado 7-arg confirmado.');

    // -------------------------------------------------------------------------
    // FASE B — APLICAR sql/59 DUAS VEZES (IDEMPOTENCIA + 0 LINHAS ALTERADAS)
    // -------------------------------------------------------------------------
    console.log('3) Aplicando sql/59 2x seguidas (teste de idempotencia)...');
    const preCounts = psql(`SELECT count(*) FROM public.students;`);
    psql(MIG59);
    psql(MIG59);
    const postCounts = psql(`SELECT count(*) FROM public.students;`);
    assert.equal(postCounts, preCounts, 'sql/59 nao deve alterar nenhuma linha de dados');
    console.log('   OK: sql/59 aplicada 2x seguidas sem erro e sem alterar dados.');

    // -------------------------------------------------------------------------
    // FASE C — TESTES CANC (1.b a 1.m)
    // -------------------------------------------------------------------------
    console.log('4) Testando CANC completo (imediato, dupla, termino, agendado, bloqueios 1.3.g, alterar/desfazer, conclusao automatica, rematricula)...');

    // Helper para criar aluno + contrato assinado com 8 aulas semanais (Seg)
    function createSignedEnrollment(tag, slotId, teacherId, startDate, endDate, { student2Id = null, isOngoing = false, lessonsCount = 8, startOffsetDays = null } = {}) {
      const sid = psql(`INSERT INTO public.students(school_id, full_name, phone) VALUES ('${SCH_A}', 'TESTE DEV ${tag}', '11999991111') RETURNING id;`);
      const kind = student2Id ? 'dupla' : 'individual';
      const ongoingObj = isOngoing ? `, 'ongoing', jsonb_build_object('lessons_contracted', ${lessonsCount}, 'lessons_done_before', 0, 'remaining_lessons', ${lessonsCount}, 'schedule_from_date', '${startDate}', 'overflow_policy', 'to_reschedule')` : '';
      const cid = psql(asRoleSQL('authenticated', SUPER_A, `
        INSERT INTO public.contracts(school_id, student_id, student2_id, kind, status, enrollment_origin, schedule_from_date, terms)
        VALUES (
          '${SCH_A}', '${sid}', ${student2Id ? `'${student2Id}'` : 'NULL'}, '${kind}', 'signed',
          '${isOngoing ? 'ongoing' : 'new'}', ${isOngoing ? `'${startDate}'` : 'NULL'},
          jsonb_build_object(
            'teacher_id', '${teacherId}',
            'course', 'Ingles',
            'package_name', 'TESTE DEV Pacote',
            'lessons_count', ${lessonsCount},
            'weekly_frequency', 1,
            'start_date', '${startDate}',
            'end_date', '${endDate}',
            'enrollment_mode', 'package',
            'lesson_time', '09:00',
            'weekly_days', jsonb_build_array(1),
            'lesson_schedule', jsonb_build_array(jsonb_build_object('day', 1, 'time', '09:00', 'slot_id', '${slotId}')),
            'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${slotId}'))
            ${ongoingObj}
          )
        ) RETURNING id;
      `));
      const eid = psql(`SELECT enrollment_id FROM public.contracts WHERE id = '${cid}';`);
      return { sid, cid, eid };
    }

    const startMon = nextWeekdayFrom(dateOffset(7), 1);
    const endMon = dateOffset(90);

    // 1.m: PostgREST unica assinatura para close_enrollment (4 args) e ACLs
    const closeOverloads = psql(`SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='close_enrollment';`);
    assert.equal(closeOverloads, '1', 'close_enrollment deve ter EXATAMENTE 1 assinatura');
    assert.equal(psql(`SELECT has_function_privilege('anon', 'public.close_enrollment(uuid, text, date, text)', 'EXECUTE');`), 'f');
    assert.equal(psql(`SELECT has_function_privilege('authenticated', 'public.close_enrollment(uuid, text, date, text)', 'EXECUTE');`), 't');
    assert.equal(psql(`SELECT has_function_privilege('anon', 'public.apply_due_enrollment_cancellations(uuid)', 'EXECUTE');`), 'f');
    assert.equal(psql(`SELECT has_function_privilege('authenticated', 'public.apply_due_enrollment_cancellations(uuid)', 'EXECUTE');`), 't');
    assert.equal(psql(`SELECT has_function_privilege('anon', 'public.update_scheduled_cancellation(uuid, date)', 'EXECUTE');`), 'f');
    assert.equal(psql(`SELECT has_function_privilege('authenticated', 'public.update_scheduled_cancellation(uuid, date)', 'EXECUTE');`), 't');

    // 1.b: Cancelamento imediato (mesmo com p_reason='term_end', tipo='cancelled' governa!)
    const eImm = createSignedEnrollment('Imm1', SL_MON, TCH_1, startMon, endMon);
    const immLessonsBefore = Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE enrollment_id='${eImm.eid}' AND status='scheduled';`));
    assert.ok(immLessonsBefore >= 4, 'Deve gerar aulas para cancelar');
    const immRes = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.close_enrollment('${eImm.cid}', 'cancelled', current_date, 'term_end');
    `)));
    assert.equal(immRes.status, 'cancelled');
    assert.equal(psql(`SELECT status FROM public.enrollments WHERE id='${eImm.eid}';`), 'cancelled', '1.b: motivo term_end nao muda tipo cancelled');
    assert.equal(psql(`SELECT status FROM public.contracts WHERE id='${eImm.cid}';`), 'closed');
    assert.equal(psql(`SELECT count(*) FROM public.calendar_lessons WHERE enrollment_id='${eImm.eid}' AND status IN ('scheduled','reserved','needs_reschedule');`), '0');
    assert.equal(psql(`SELECT calendar_teacher_id IS NULL AND coalesce(cardinality(calendar_slot_ids),0)=0 FROM public.students WHERE id='${eImm.sid}';`), 't', '1.b: horario semanal liberado no cancelamento imediato');

    // 1.c: Cancelamento imediato em DUPLA libera horario dos DOIS alunos
    const sDuoImm2 = psql(`INSERT INTO public.students(school_id, full_name, phone) VALUES ('${SCH_A}', 'TESTE DEV DuoImm2', '11999991112') RETURNING id;`);
    const eDuoImm = createSignedEnrollment('DuoImm1', SL_MON, TCH_1, startMon, endMon, { student2Id: sDuoImm2 });
    psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.close_enrollment('${eDuoImm.cid}', 'cancelled', current_date, 'Dupla desistiu');`));
    assert.equal(psql(`SELECT count(*) FROM public.students WHERE id IN ('${eDuoImm.sid}', '${sDuoImm2}') AND calendar_teacher_id IS NULL AND coalesce(cardinality(calendar_slot_ids),0)=0;`), '2', '1.c: cancelamento imediato em dupla limpa horario dos 2 alunos');

    // 1.d & 1.e: Encerramento por termino (mantem horario, rejeita data futura, motivo livre nao vira cancelamento)
    const eTerm = createSignedEnrollment('TermEnd', SL_MON, TCH_1, startMon, endMon);
    const termFutureErr = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.close_enrollment('${eTerm.cid}', 'term_end', current_date + 10, 'fim futuro');
    `), { expectError: true });
    assert.ok(termFutureErr.includes('hoje ou data passada'), `1.e: term_end futuro deve ser rejeitado, obtido: ${termFutureErr}`);

    const termRes = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.close_enrollment('${eTerm.cid}', 'term_end', current_date, 'aluno desistiu');
    `)));
    assert.equal(termRes.status, 'closed');
    assert.equal(psql(`SELECT status FROM public.enrollments WHERE id='${eTerm.eid}';`), 'closed', '1.d: tipo term_end gera closed mesmo se motivo citar desistiu');
    assert.equal(psql(`SELECT calendar_teacher_id = '${TCH_1}' AND cardinality(calendar_slot_ids) = 1 FROM public.students WHERE id='${eTerm.sid}';`), 't', '1.d: term_end MANTEM horario semanal do aluno');
    // Limpa slot do eTerm para nao colidir com proximo teste
    psql(`DELETE FROM public.contracts WHERE id='${eTerm.cid}'; DELETE FROM public.enrollments WHERE id='${eTerm.eid}'; DELETE FROM public.students WHERE id='${eTerm.sid}';`);

    // 1.f: Cancelamento agendado (data futura) em matricula ongoing (para testar tambem bloqueio de ajustar saldo!)
    const eSched = createSignedEnrollment('Sched1', SL_MON, TCH_1, startMon, dateOffset(120), { isOngoing: true, lessonsCount: 8 });
    const schedDates = psql(`SELECT string_agg(scheduled_date::text, ',' ORDER BY scheduled_date) FROM public.calendar_lessons WHERE enrollment_id='${eSched.eid}' AND status='scheduled';`).split(',');
    assert.equal(schedDates.length, 8, 'Devem existir 8 aulas agendadas');
    const cutoffDate = schedDates[3]; // 4a aula -> mantem 4 aulas (0..3), cancela 4 aulas (4..7)
    const schedRes = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.close_enrollment('${eSched.cid}', 'cancelled', '${cutoffDate}'::date, 'Mudanca de cidade');
    `)));
    assert.equal(schedRes.status, 'scheduled_cancellation');
    assert.equal(schedRes.cancelled_lessons, 4, 'Deve cancelar exatamente as 4 aulas apos cutoffDate');
    assert.equal(psql(`SELECT status IN ('active','scheduled') AND cancellation_notice_at IS NOT NULL AND cancellation_effective_date = '${cutoffDate}'::date FROM public.enrollments WHERE id='${eSched.eid}';`), 't');
    assert.equal(psql(`SELECT status = 'signed' AND (terms ? 'cancellation_notice_at') = false AND (audit->'scheduled_cancellation'->>'effective_date') = '${cutoffDate}' FROM public.contracts WHERE id='${eSched.cid}';`), 't', '1.f: contracts.terms imutavel (sem cancellation_notice_at) e audit->scheduled_cancellation gravado');
    assert.equal(psql(`SELECT count(*) FROM public.calendar_lessons WHERE enrollment_id='${eSched.eid}' AND status='scheduled';`), '4');
    assert.equal(psql(`SELECT count(*) FROM public.calendar_lessons WHERE enrollment_id='${eSched.eid}' AND status='cancelled' AND original_date IS NOT NULL AND original_time IS NOT NULL;`), '4', '1.f: aulas canceladas preservam original_date e original_time');
    assert.equal(psql(`SELECT calendar_teacher_id = '${TCH_1}' FROM public.students WHERE id='${eSched.sid}';`), 't', '1.f: horario semanal mantido ate a data');

    // 1.5.f: calendar_student_profile retorna scheduled_cancellation_date e NAO cancellation_notice_at
    const profSched = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.calendar_student_profile('${SCH_A}', '${eSched.sid}');`)));
    const profC = profSched.contracts.find(x => x.id === eSched.cid);
    assert.equal(profC.scheduled_cancellation_date, cutoffDate, '1.5.f: scheduled_cancellation_date preenchido');
    assert.equal('cancellation_notice_at' in profC, false, '1.5.f: chave legada cancellation_notice_at removida do JSON');

    // 1.g: Bloqueios durante cancelamento agendado
    const expectedPrefix = 'Esta matrícula tem cancelamento agendado para';
    const blkSched = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.calendar_update_student_schedule('${SCH_A}', '${eSched.sid}', '${TCH_1}', ARRAY['${SL_WED}'::uuid], current_date, NULL);
    `), { expectError: true });
    assert.ok(blkSched.includes(expectedPrefix), `1.g: alterar horario deve ser bloqueado, obtido: ${blkSched}`);

    const blkAdj1 = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.adjust_ongoing_enrollment('${eSched.cid}', jsonb_build_object('remaining_lessons', 10), 'teste', false);
    `), { expectError: true });
    assert.ok(blkAdj1.includes(expectedPrefix), `1.g: adjust_ongoing_enrollment deve ser bloqueado, obtido: ${blkAdj1}`);

    const blkAdj2 = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.calendar_adjust_ongoing_balance('${eSched.cid}', jsonb_build_object('remaining_lessons', 10), 'teste', false);
    `), { expectError: true });
    assert.ok(blkAdj2.includes(expectedPrefix), `1.g: calendar_adjust_ongoing_balance deve ser bloqueado, obtido: ${blkAdj2}`);

    const lesson1Id = psql(`SELECT id FROM public.calendar_lessons WHERE enrollment_id='${eSched.eid}' AND status='scheduled' ORDER BY scheduled_date ASC LIMIT 1;`);
    const afterCutoffTue = nextWeekdayFrom(schedDates[5], 2);
    const blkResch = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.calendar_reschedule('${lesson1Id}', '${afterCutoffTue}'::date, '10:00'::time, 'tentativa apos cancelamento');
    `), { expectError: true });
    assert.ok(blkResch.includes(expectedPrefix), `1.g: reagendar para DEPOIS do cancelamento agendado deve ser bloqueado, obtido: ${blkResch}`);

    // Reagendar para ANTES/ATE a data do cancelamento agendado DEVE ser permitido!
    const beforeCutoffTue = nextWeekdayFrom(schedDates[0], 2);
    if (beforeCutoffTue <= cutoffDate) {
      psql(asRoleSQL('authenticated', SUPER_A, `
        SELECT public.calendar_reschedule('${lesson1Id}', '${beforeCutoffTue}'::date, '10:00'::time, 'reagendar antes da data');
      `));
      // Restaura para data original para nao afetar testes seguintes
      psql(asRoleSQL('authenticated', SUPER_A, `
        SELECT public.calendar_reschedule('${lesson1Id}', '${schedDates[0]}'::date, '09:00'::time, 'volta original');
      `));
    }

    const blkSkip = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.calendar_skip_lesson('${lesson1Id}', 'tentativa pular', false);
    `), { expectError: true });
    assert.ok(blkSkip.includes(expectedPrefix), `1.g: pular aula que cairia depois do cancelamento agendado deve ser bloqueado, obtido: ${blkSkip}`);

    const blkPausePush = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.calendar_create_student_pause('${SCH_A}', '${eSched.sid}', '${schedDates[1]}'::date, '${schedDates[2]}'::date, 'Pausa teste push', 'push');
    `), { expectError: true });
    assert.ok(blkPausePush.includes(expectedPrefix), `1.g: pausa push que empurraria aula apos cancelamento agendado deve ser bloqueada, obtido: ${blkPausePush}`);
    console.log('   OK: Todos os bloqueios 1.3.g (alterar horario, ajustar saldo, reagendar > data, pular > data, pausa push > data) + reagendar <= data funcionando!');

    // 1.h: update_scheduled_cancellation (antecipar, erro <= hoje, adiar com conflito -> needs_reschedule, desfazer)
    const errToday = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.update_scheduled_cancellation('${eSched.eid}', current_date);
    `), { expectError: true });
    assert.ok(errToday.includes('Encerrar matricula'), `1.h: data <= hoje deve recusar, obtido: ${errToday}`);

    // Antecipar para schedDates[1] (mantem 2 aulas, cancela mais 2)
    const shortRes = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.update_scheduled_cancellation('${eSched.eid}', '${schedDates[1]}'::date);
    `)));
    assert.equal(shortRes.action, 'shortened');
    assert.equal(shortRes.cancelled_lessons, 2);
    assert.equal(psql(`SELECT count(*) FROM public.calendar_lessons WHERE enrollment_id='${eSched.eid}' AND status='scheduled';`), '2');

    // Simular conflito no horario de schedDates[2] (bloqueio parcial do professor naquela data) antes de adiar para schedDates[3]
    psql(`INSERT INTO public.calendar_blocks(school_id, teacher_id, start_date, end_date, reason) VALUES ('${SCH_A}', '${TCH_1}', '${schedDates[2]}'::date, '${schedDates[2]}'::date, 'TESTE DEV Conflito');`);
    const extRes = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.update_scheduled_cancellation('${eSched.eid}', '${schedDates[3]}'::date);
    `)));
    assert.equal(extRes.action, 'extended');
    assert.equal(extRes.restored_lessons, 1, '1.h: schedDates[3] livre deve ser restaurada');
    assert.equal(extRes.needs_reschedule_lessons, 1, '1.h: schedDates[2] bloqueada deve ir para needs_reschedule');
    psql(`DELETE FROM public.calendar_blocks WHERE school_id='${SCH_A}' AND reason='TESTE DEV Conflito';`);

    // Desfazer cancelamento agendado (p_new_date = NULL)
    const undoRes = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.update_scheduled_cancellation('${eSched.eid}', NULL);
    `)));
    assert.equal(undoRes.action, 'undone');
    assert.equal(undoRes.restored_lessons, 4, '1.h: desfazer restaura as 4 aulas restantes');
    assert.equal(psql(`SELECT cancellation_notice_at IS NULL AND cancellation_effective_date IS NULL FROM public.enrollments WHERE id='${eSched.eid}';`), 't');
    assert.equal(psql(`SELECT (audit ? 'scheduled_cancellation') = false FROM public.contracts WHERE id='${eSched.cid}';`), 't');
    // Depois de desfazer, alterar horario volta a ser permitido!
    const afterUndoSched = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.calendar_update_student_schedule('${SCH_A}', '${eSched.sid}', '${TCH_1}', ARRAY['${SL_WED}'::uuid], current_date, NULL);
    `)));
    assert.ok(afterUndoSched.updated >= 1, '1.h: apos desfazer cancelamento agendado, alterar horario volta a funcionar');
    console.log('   OK: update_scheduled_cancellation (antecipar, adiar com conflito, erro <= hoje, desfazer + desbloqueio) PASSOU!');

    // 1.i, 1.j, 1.k: Conclusao automatica quando data passa (D < hoje) + leitura derivada antes do job + idempotencia + rematricula futura
    const eDue = createSignedEnrollment('DueAuto', SL_MON, TCH_1, startMon, dateOffset(120));
    // Agenda cancelamento para amanha e entao simula que o dia passou (seta cancellation_effective_date = ontem no banco)
    psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.close_enrollment('${eDue.cid}', 'cancelled', '${schedDates[2]}'::date, 'Cancelamento vencido');`));
    psql(`UPDATE public.enrollments SET cancellation_effective_date = current_date - 1 WHERE id = '${eDue.eid}';`);

    // 1.5.d: ANTES de rodar apply_due_enrollment_cancellations, leituras ja devem derivar como cancelada e ocultar aulas abertas apos a data!
    const profDueBefore = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.calendar_student_profile('${SCH_A}', '${eDue.sid}');`)));
    assert.equal(profDueBefore.contracts[0].enrollment_status, 'cancelled', '1.5.d: calendar_student_profile deriva cancelled quando data ja passou');
    assert.equal(profDueBefore.contracts[0].lessons.filter(l => ['scheduled', 'reserved', 'needs_reschedule'].includes(l.status)).length, 0, '1.5.d: calendar_student_profile oculta aulas abertas vencidas');

    const ovDueBefore = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.calendar_overview('${SCH_A}', current_date - 5, current_date + 120, '${TCH_1}');`)));
    assert.equal(ovDueBefore.lessons.filter(l => l.contract_id === eDue.cid && ['scheduled', 'reserved', 'needs_reschedule'].includes(l.status)).length, 0, '1.5.d: calendar_overview oculta aulas abertas vencidas');
    assert.equal(ovDueBefore.students.filter(s => s.contract_id === eDue.cid).length, 0, '1.5.d: calendar_overview exclui matricula vencida da lista ativa');

    const rosterDueBefore = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.calendar_weekly_roster('${SCH_A}', '${TCH_1}');`)));
    assert.equal(rosterDueBefore.filter(r => r.contract_id === eDue.cid).length, 0, '1.5.d: calendar_weekly_roster exclui matricula vencida');

    // Permissoes de apply_due_enrollment_cancellations
    const errNonAdminDue = psql(asRoleSQL('authenticated', TCH_USER, `SELECT public.apply_due_enrollment_cancellations('${SCH_A}');`), { expectError: true });
    assert.ok(errNonAdminDue.includes('Apenas administradores'), 'Non-admin nao pode rodar apply_due_enrollment_cancellations');
    const errNullSchoolAuth = psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.apply_due_enrollment_cancellations(NULL);`), { expectError: true });
    assert.ok(errNullSchoolAuth.includes('Apenas administradores'), 'Authenticated com p_school NULL deve ser recusado');

    // Rodar apply_due_enrollment_cancellations (1a vez conclui 1, 2a vez idempotente retorna 0)
    const applied1 = Number(psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.apply_due_enrollment_cancellations('${SCH_A}');`)));
    assert.equal(applied1, 1, '1.i: apply_due_enrollment_cancellations deve concluir 1 matricula');
    assert.equal(psql(`SELECT status FROM public.enrollments WHERE id='${eDue.eid}';`), 'cancelled');
    assert.equal(psql(`SELECT status FROM public.contracts WHERE id='${eDue.cid}';`), 'closed');
    assert.equal(psql(`SELECT count(*) FROM public.calendar_lessons WHERE enrollment_id='${eDue.eid}' AND status IN ('scheduled','reserved','needs_reschedule');`), '0');
    assert.equal(psql(`SELECT calendar_teacher_id IS NULL AND coalesce(cardinality(calendar_slot_ids),0)=0 FROM public.students WHERE id='${eDue.sid}';`), 't', '1.i: horario liberado automaticamente');
    const applied2 = Number(psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.apply_due_enrollment_cancellations('${SCH_A}');`)));
    assert.equal(applied2, 0, '1.i: 2a execucao deve retornar 0 (idempotente)');

    // 1.7.b: Rematricula futura preservada quando o cancelamento agendado anterior vence!
    const eOldRen = createSignedEnrollment('RenFuture', SL_MON, TCH_1, startMon, dateOffset(120));
    psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.close_enrollment('${eOldRen.cid}', 'cancelled', '${schedDates[2]}'::date, 'Troca de plano');`));
    // Cria rematricula com inicio futuro (T2_FRI) ligada por previous_contract_id
    const startFri = nextWeekdayFrom(dateOffset(35), 5);
    const cNewRen = psql(asRoleSQL('authenticated', SUPER_A, `
      INSERT INTO public.contracts(school_id, student_id, previous_contract_id, kind, status, terms)
      VALUES (
        '${SCH_A}', '${eOldRen.sid}', '${eOldRen.cid}', 'individual', 'signed',
        jsonb_build_object(
          'teacher_id', '${TCH_2}', 'course', 'Ingles', 'package_name', 'Novo Ciclo',
          'lessons_count', 4, 'weekly_frequency', 1, 'start_date', '${startFri}', 'end_date', '${dateOffset(140)}',
          'enrollment_mode', 'package', 'lesson_time', '14:00',
          'weekly_days', jsonb_build_array(5),
          'lesson_schedule', jsonb_build_array(jsonb_build_object('day', 5, 'time', '14:00', 'slot_id', '${SL_T2_FRI}')),
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SL_T2_FRI}'))
        )
      ) RETURNING id;
    `));
    psql(`UPDATE public.enrollments SET cancellation_effective_date = current_date - 1 WHERE id = '${eOldRen.eid}';`);
    const renApplied = Number(psql(`SELECT public.apply_due_enrollment_cancellations();`)); // chamada de sistema (postgres/pg_cron)
    assert.equal(renApplied, 1, '1.7.b: pg_cron/postgres conclui cancelamento vencido');
    assert.equal(psql(`SELECT status FROM public.enrollments WHERE id='${eOldRen.eid}';`), 'cancelled');
    assert.equal(psql(`SELECT status FROM public.contracts WHERE id='${cNewRen}';`), 'signed', '1.7.b: rematricula nova continua signed');
    assert.equal(psql(`SELECT calendar_teacher_id = '${TCH_2}' AND calendar_slot_ids = ARRAY['${SL_T2_FRI}'::uuid] FROM public.students WHERE id='${eOldRen.sid}';`), 't', '1.7.b: horario permanece sincronizado com a rematricula nova');
    console.log('   OK: Conclusao automatica (leitura derivada + pg_cron/admin + idempotencia + rematricula futura) PASSOU!');

    // Limpar slot SL_MON antes do teste DUO
    psql(`UPDATE public.calendar_lessons SET status='cancelled', scheduled_date=NULL, start_time=NULL WHERE school_id='${SCH_A}';`);

    // -------------------------------------------------------------------------
    // FASE D — TESTES DUO (2.a a 2.e)
    // -------------------------------------------------------------------------
    console.log('5) Testando DUO (onboarding_prepare_duo_enrollment com encerrar_anteriores=false/true e ongoing)...');
    // 2.a: encerrar_anteriores=false em 2 alunos limpos -> SUCESSO (sem ambiguidade!)
    const duoOk = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.onboarding_prepare_duo_enrollment('${SCH_A}', jsonb_build_object(
        'aluno_1_id', '${sDuo1}', 'aluno_2_id', '${sDuo2}',
        'professor_id', '${TCH_1}', 'pacote_id', '${PKG_DUO}',
        'contrato_preexistente', true, 'horarios_ids', jsonb_build_array('${SL_MON}'),
        'data_inicio', '${startFutureMon}', 'encerrar_anteriores', false
      ));
    `)));
    assert.ok(duoOk.contrato_id, '2.a: dupla deve ser criada com encerrar_anteriores=false');
    assert.equal(duoOk.aluno_1_id, sDuo1);
    assert.equal(duoOk.aluno_2_id, sDuo2);
    assert.equal(psql(`SELECT student_id='${sDuo1}' AND student2_id='${sDuo2}' AND status='signed' FROM public.contracts WHERE id='${duoOk.contrato_id}';`), 't');

    // 2.b: Aluno 1 ja possui contrato ativo + encerrar_anteriores=false -> RECUSA clara (nao erro de ambiguidade!)
    const sDuo3 = psql(`INSERT INTO public.students(school_id, full_name, phone) VALUES ('${SCH_A}', 'TESTE DEV Duo A3', '11999990003') RETURNING id;`);
    const errDuoS1 = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.onboarding_prepare_duo_enrollment('${SCH_A}', jsonb_build_object(
        'aluno_1_id', '${sDuo1}', 'aluno_2_id', '${sDuo3}',
        'professor_id', '${TCH_1}', 'pacote_id', '${PKG_DUO}',
        'contrato_preexistente', true, 'horarios_ids', jsonb_build_array('${SL_TUE}'),
        'data_inicio', '${startFutureMon}', 'encerrar_anteriores', false
      ));
    `), { expectError: true });
    assert.ok(errDuoS1.includes('Aluno 1') && errDuoS1.includes('ja possui contrato ativo'), `2.b: esperava recusa para Aluno 1, obtido: ${errDuoS1}`);

    // 2.c: Aluno 2 ja possui contrato ativo + encerrar_anteriores=false -> RECUSA clara (nao erro de ambiguidade!)
    const errDuoS2 = psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.onboarding_prepare_duo_enrollment('${SCH_A}', jsonb_build_object(
        'aluno_1_id', '${sDuo3}', 'aluno_2_id', '${sDuo2}',
        'professor_id', '${TCH_1}', 'pacote_id', '${PKG_DUO}',
        'contrato_preexistente', true, 'horarios_ids', jsonb_build_array('${SL_TUE}'),
        'data_inicio', '${startFutureMon}', 'encerrar_anteriores', false
      ));
    `), { expectError: true });
    assert.ok(errDuoS2.includes('Aluno 2') && errDuoS2.includes('ja possui contrato ativo'), `2.c: esperava recusa para Aluno 2, obtido: ${errDuoS2}`);

    // 2.d: encerrar_anteriores=true -> fecha anterior e cria dupla nova
    const duoClosePrior = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.onboarding_prepare_duo_enrollment('${SCH_A}', jsonb_build_object(
        'aluno_1_id', '${sDuo1}', 'aluno_2_id', '${sDuo3}',
        'professor_id', '${TCH_1}', 'pacote_id', '${PKG_DUO}',
        'contrato_preexistente', true, 'horarios_ids', jsonb_build_array('${SL_TUE}'),
        'data_inicio', '${startFutureMon}', 'encerrar_anteriores', true
      ));
    `)));
    assert.ok(duoClosePrior.contrato_id, '2.d: encerrar_anteriores=true deve suceder');
    assert.equal(psql(`SELECT status FROM public.contracts WHERE id='${duoOk.contrato_id}';`), 'closed', '2.d: contrato anterior fechado');

    // 2.e: Dupla em andamento (tipo='em_andamento', encerrar_anteriores=false) em 2 alunos novos
    const sDuo4 = psql(`INSERT INTO public.students(school_id, full_name, phone) VALUES ('${SCH_A}', 'TESTE DEV Duo A4', '11999990004') RETURNING id;`);
    const sDuo5 = psql(`INSERT INTO public.students(school_id, full_name, phone) VALUES ('${SCH_A}', 'TESTE DEV Duo A5', '11999990005') RETURNING id;`);
    const duoOngoing = JSON.parse(psql(asRoleSQL('authenticated', SUPER_A, `
      SELECT public.onboarding_prepare_duo_enrollment('${SCH_A}', jsonb_build_object(
        'aluno_1_id', '${sDuo4}', 'aluno_2_id', '${sDuo5}',
        'professor_id', '${TCH_2}', 'pacote_id', '${PKG_DUO}',
        'tipo', 'em_andamento', 'horarios_ids', jsonb_build_array('${SL_T2_FRI}'),
        'data_inicio', '${dateOffset(-30)}', 'agendar_aulas_a_partir_de', '${dateOffset(1)}',
        'data_termino', '${dateOffset(90)}', 'aulas_contratadas', 10, 'aulas_restantes', 4,
        'encerrar_anteriores', false
      ));
    `)));
    assert.ok(duoOngoing.contrato_id, '2.e: dupla em andamento com encerrar_anteriores=false deve suceder');
    console.log('   OK: Todos os 5 cenarios DUO (2.a–2.e) PASSARAM!');

    // -------------------------------------------------------------------------
    // FASE E — TESTES PERM (3.1 e 3.2)
    // -------------------------------------------------------------------------
    console.log('6) Testando PERM (8 sobrecargas removidas, cancel_school_deletion Super/Platform, public.schools UPDATE protection, proacl)...');

    // 3.1: 0 sobrecargas legadas
    const remOverloads = Number(psql(`
      SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND (p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')') IN (
        'issue_license_key(p_recipient_name text, p_recipient_email text, p_school_name text, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date)',
        'issue_school_renewal_key(p_school uuid, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date)',
        'manage_school_license(p_school uuid, p_action text, p_days integer, p_expires_on date, p_note text)',
        'update_school_details(p_school uuid, p_name text, p_email text, p_phone text, p_address text)',
        'schedule_school_deletion(p_school uuid)',
        'school_admin_revoke_invite(p_invite_id uuid)',
        'school_admin_toggle_teacher(p_school uuid, p_user_id uuid, p_enable boolean)',
        'transfer_school_admin(p_school uuid, p_new_admin uuid)'
      );
    `));
    assert.equal(remOverloads, 0, '3.1: todas as 8 sobrecargas legadas devem ter sido removidas');

    // 3.2.a: cancel_school_deletion bloqueado p/ admin comum, liberado p/ Super Admin e Platform Admin
    psql(`UPDATE public.schools SET deletion_requested_at = now(), deletion_due_at = now() + interval '30 days' WHERE id = '${SCH_A}';`);
    const errCancelCommon = psql(asRoleSQL('authenticated', COMMON_ADM_A, `SELECT public.cancel_school_deletion('${SCH_A}');`), { expectError: true });
    assert.ok(errCancelCommon.includes('Somente o Administrador Super'), `3.2: admin comum deve ser bloqueado em cancel_school_deletion, obtido: ${errCancelCommon}`);
    assert.equal(psql(`SELECT deletion_requested_at IS NOT NULL FROM public.schools WHERE id='${SCH_A}';`), 't');

    // Super Admin consegue restaurar!
    psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.cancel_school_deletion('${SCH_A}');`));
    assert.equal(psql(`SELECT deletion_requested_at IS NULL FROM public.schools WHERE id='${SCH_A}';`), 't', '3.2: Super Admin consegue restaurar');

    // Platform Admin tambem consegue restaurar!
    psql(`UPDATE public.schools SET deletion_requested_at = now(), deletion_due_at = now() + interval '30 days' WHERE id = '${SCH_A}';`);
    psql(asRoleSQL('authenticated', PLAT_ADM, `SELECT public.cancel_school_deletion('${SCH_A}');`));
    assert.equal(psql(`SELECT deletion_requested_at IS NULL FROM public.schools WHERE id='${SCH_A}';`), 't', '3.2: Platform Admin consegue restaurar');

    // 3.2.b: public.schools protecao contra UPDATE direto de authenticated
    for (const badSql of [
      `UPDATE public.schools SET admin_user_id = '${COMMON_ADM_A}' WHERE id = '${SCH_A}';`,
      `UPDATE public.schools SET deletion_due_at = now() + interval '5 days' WHERE id = '${SCH_A}';`,
      `UPDATE public.schools SET deletion_requested_at = now() WHERE id = '${SCH_A}';`,
      `UPDATE public.schools SET deletion_started_at = now() WHERE id = '${SCH_A}';`,
      `UPDATE public.schools SET contact_email = 'invalido' WHERE id = '${SCH_A}';`
    ]) {
      const e = psql(asRoleSQL('authenticated', COMMON_ADM_A, badSql), { expectError: true });
      assert.ok(e.includes('permission denied'), `3.2: UPDATE direto bloqueado (${badSql}), obtido: ${e}`);
    }

    // renameSchoolForm (UPDATE public.schools SET name = ...) CONTINUA funcionando como authenticated admin (incl. trigger set_updated_at)!
    psql(asRoleSQL('authenticated', COMMON_ADM_A, `UPDATE public.schools SET name = 'TESTE DEV Escola Renomeada' WHERE id = '${SCH_A}';`));
    assert.equal(psql(`SELECT name FROM public.schools WHERE id='${SCH_A}';`), 'TESTE DEV Escola Renomeada', '3.2: renameSchoolForm (UPDATE name) continua funcionando');

    // update_school_details (6 args) via RPC oficial funciona com email valido e rejeita invalido
    psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.update_school_details('${SCH_A}', 'TESTE DEV Escola v8110', 'contato@example.invalid', '11999990000', 'Rua Teste 1', '12.345.678/0001-99');`));
    assert.equal(psql(`SELECT contact_email FROM public.schools WHERE id='${SCH_A}';`), 'contato@example.invalid');
    const badEmailErr = psql(asRoleSQL('authenticated', SUPER_A, `SELECT public.update_school_details('${SCH_A}', 'TESTE DEV Escola v8110', 'nao-e-email', '', '', '');`), { expectError: true });
    assert.ok(badEmailErr.toLowerCase().includes('mail') || badEmailErr.length > 0, `update_school_details deve rejeitar email invalido, obtido: ${badEmailErr}`);

    // 3.2.c: Verificacao rigorosa de proacl em todas as 24 funcoes
    const serviceOnly = [
      'public.begin_school_purge(uuid)',
      'public.purge_school_permanently(uuid)',
      'public.remove_school_member(uuid, uuid)',
      'public.manage_school_member(uuid, text, text)'
    ];
    for (const sig of serviceOnly) {
      assert.equal(psql(`SELECT has_function_privilege('anon', '${sig}', 'EXECUTE');`), 'f', `${sig}: anon = false`);
      assert.equal(psql(`SELECT has_function_privilege('authenticated', '${sig}', 'EXECUTE');`), 'f', `${sig}: authenticated = false`);
      assert.equal(psql(`SELECT has_function_privilege('service_role', '${sig}', 'EXECUTE');`), 't', `${sig}: service_role = true`);
    }

    // Unica com anon entre as 24: school_admin_invite_preview(text)
    assert.equal(psql(`SELECT has_function_privilege('anon', 'public.school_admin_invite_preview(text)', 'EXECUTE');`), 't', 'school_admin_invite_preview: anon = true');
    assert.equal(psql(`SELECT has_function_privilege('anon', 'public.student_portal_view(text, date, date)', 'EXECUTE');`), 't', 'student_portal_view: anon = true');

    const authOnly = [
      'public.accept_my_pending_invites()',
      'public.activate_school_license(text)',
      'public.cancel_school_deletion(uuid)',
      'public.create_school(text)',
      'public.issue_license_key(text, text, text, text, text, integer, date, text, integer, integer)',
      'public.issue_school_renewal_key(uuid, text, text, integer, date, text, integer, integer)',
      'public.manage_school_license(uuid, text, integer, date, text, text, integer, integer)',
      'public.redeem_school_renewal_key(uuid, text)',
      'public.revoke_license_key(uuid)',
      'public.revoke_school_renewal_key(uuid)',
      'public.schedule_school_deletion(uuid, text)',
      'public.school_admin_accept_invite(text)',
      'public.school_admin_create_invite(uuid, text, text, boolean)',
      'public.school_admin_list(uuid)',
      'public.school_admin_remove_member(uuid, uuid)',
      'public.school_admin_revoke_invite(uuid, uuid)',
      'public.school_admin_toggle_teacher(uuid, uuid, boolean, text)',
      'public.transfer_school_admin(uuid, text)',
      'public.update_school_details(uuid, text, text, text, text, text)'
    ];
    for (const sig of authOnly) {
      assert.equal(psql(`SELECT has_function_privilege('anon', '${sig}', 'EXECUTE');`), 'f', `${sig}: anon = false`);
      assert.equal(psql(`SELECT has_function_privilege('authenticated', '${sig}', 'EXECUTE');`), 't', `${sig}: authenticated = true`);
      assert.equal(psql(`SELECT has_function_privilege('service_role', '${sig}', 'EXECUTE');`), 't', `${sig}: service_role = true`);
    }
    console.log('   OK: Todas as verificacoes PERM (8 sobrecargas, cancel_school_deletion, schools UPDATE, proacl das 24 funcoes) PASSARAM!');

    console.log('\n=== TODOS OS TESTES SQL ISOLADOS v8.11.0 PASSARAM COM 100% DE SUCESSO ===');
  } finally {
    stopContainer();
  }
}

main();
