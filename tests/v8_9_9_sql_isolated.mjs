// Testes SQL isolados em PostgreSQL 15 (Docker local) para Campanella v8.9.9
// Cobre: D96, D95 (tempos 40 e 200 linhas), D100, D98, D06, D70, D71, D18, D101.
// ZERO acesso à produção. Remove o container Docker ao terminar.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_CONTAINER = 'campanella_v899_sql_pg';
const PG_DB = 'campanella_v899_test';
const MIGRATION_52 = fs.readFileSync(path.join(ROOT_DIR, 'sql/52_upgrade_v899_bugfixes.sql'), 'utf8');
const REF_SQL = fs.readFileSync(path.join(ROOT_DIR, 'sql/_referencia_funcoes_banco_20261204.sql'), 'utf8');

function extractFunction(src, signaturePrefix) {
  const start = src.indexOf(signaturePrefix);
  if (start < 0) throw new Error(`Funcao nao encontrada na referencia: ${signaturePrefix}`);
  const endMarker = '$function$;';
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Fim da funcao nao encontrado para: ${signaturePrefix}`);
  return src.slice(start, end + endMarker.length);
}

const FN_CALENDAR_IS_BLOCKED = extractFunction(
  REF_SQL,
  'CREATE OR REPLACE FUNCTION public.calendar_is_blocked('
);
const FN_CALENDAR_SLOT_AVAILABLE = extractFunction(
  REF_SQL,
  'CREATE OR REPLACE FUNCTION public.calendar_slot_available('
);
const FN_CALENDAR_PREVIEW = extractFunction(
  REF_SQL,
  'CREATE OR REPLACE FUNCTION public.calendar_preview('
);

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

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id),
  email text,
  full_name text
);

CREATE TABLE public.schools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  admin_user_id uuid REFERENCES auth.users(id)
);

CREATE TABLE public.school_members (
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'admin',
  PRIMARY KEY (school_id, user_id)
);

CREATE TABLE public.teachers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL,
  email text,
  active boolean NOT NULL DEFAULT true
);

CREATE TABLE public.calendar_teacher_users (
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  PRIMARY KEY (school_id, teacher_id, user_id)
);

CREATE TABLE public.crm_pipeline_columns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL,
  position integer NOT NULL DEFAULT 1,
  auto_trigger text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL,
  student2_name text,
  kind text DEFAULT 'individual',
  phone text,
  guardian_name text,
  crm_source text,
  crm_service text,
  crm_region text,
  crm_first_contact_on date,
  crm_last_contact_on date,
  crm_column_id uuid REFERENCES public.crm_pipeline_columns(id) ON DELETE SET NULL,
  crm_outcome text DEFAULT 'open',
  crm_archived_at timestamptz,
  crm_loss_reason text,
  crm_origin_ref text,
  status text DEFAULT 'novo',
  ficha_iniciada_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX leads_crm_origin_ref_school_unique ON public.leads (school_id, crm_origin_ref) WHERE crm_origin_ref IS NOT NULL;

CREATE TABLE public.crm_activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  details text,
  actor_id uuid REFERENCES public.profiles(id),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.crm_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
  due_on date NOT NULL,
  channel text,
  note text,
  state text NOT NULL DEFAULT 'pending',
  done_on date,
  created_by uuid REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.crm_appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
  teacher_id uuid REFERENCES public.teachers(id),
  scheduled_at timestamptz NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 30,
  state text NOT NULL DEFAULT 'scheduled',
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.interviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE RESTRICT,
  teacher_id uuid REFERENCES public.teachers(id),
  course text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.interview_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
  teacher_id uuid REFERENCES public.teachers(id),
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text DEFAULT 'individual',
  duration_type text,
  duration_months integer,
  lessons_count integer NOT NULL DEFAULT 24,
  weekly_frequency integer NOT NULL DEFAULT 1,
  default_total numeric(12,2) DEFAULT 1200,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.leads(id),
  full_name text NOT NULL,
  email text,
  phone text,
  calendar_teacher_id uuid REFERENCES public.teachers(id),
  calendar_slot_ids uuid[] DEFAULT '{}'::uuid[],
  current_schedule jsonb,
  current_weekly_days integer[],
  current_lesson_time time,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.leads(id),
  student_id uuid REFERENCES public.students(id),
  student2_id uuid REFERENCES public.students(id),
  kind text NOT NULL DEFAULT 'individual',
  status text NOT NULL DEFAULT 'signed',
  enrollment_origin text DEFAULT 'new',
  terms jsonb NOT NULL DEFAULT '{}'::jsonb,
  audit jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.calendar_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  weekday integer,
  slot_date date,
  start_time time NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 60,
  active boolean NOT NULL DEFAULT true
);

CREATE TABLE public.calendar_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid REFERENCES public.teachers(id) ON DELETE CASCADE,
  start_date date NOT NULL,
  end_date date NOT NULL,
  start_time time,
  end_time time,
  reason text,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.calendar_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  slot_id uuid REFERENCES public.calendar_slots(id),
  lesson_number integer NOT NULL,
  original_date date,
  original_time time,
  scheduled_date date,
  start_time time,
  duration_minutes integer NOT NULL DEFAULT 60,
  status text NOT NULL DEFAULT 'scheduled',
  manual_override boolean NOT NULL DEFAULT false,
  reservation_expires_at timestamptz,
  origin text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contract_id, lesson_number)
);

CREATE TABLE public.calendar_lesson_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  actor_id uuid,
  event text NOT NULL,
  old_date date,
  old_time time,
  new_date date,
  new_time time,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.is_school_admin(p_school uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.schools s WHERE s.id = p_school AND s.admin_user_id = auth.uid()
  ) OR EXISTS (
    SELECT 1 FROM public.school_members m WHERE m.school_id = p_school AND m.user_id = auth.uid() AND m.role = 'admin'
  );
$$;

CREATE OR REPLACE FUNCTION public.has_active_school_license(p_school uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT true;
$$;

CREATE OR REPLACE FUNCTION public.calendar_can_manage(p_school uuid, p_teacher uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_school_admin(p_school) OR EXISTS (
    SELECT 1 FROM public.calendar_teacher_users tu
    WHERE tu.school_id = p_school AND tu.teacher_id = p_teacher AND tu.user_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.calendar_expire_reservations(p_teacher uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  RETURN;
END;
$$;

${FN_CALENDAR_IS_BLOCKED}
${FN_CALENDAR_SLOT_AVAILABLE}
${FN_CALENDAR_PREVIEW}
`;

// Helper: next Monday strictly in the future (at least 7 days from today so tests are date-independent)
function nextFutureMonday() {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 7));
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}
function fmtISO(d) { return d.toISOString().slice(0, 10); }
function addDaysDate(d, n) { const x = new Date(d.getTime()); x.setUTCDate(x.getUTCDate() + n); return x; }

const ADMIN_A = '11111111-1111-1111-1111-111111111111';
const TEACHER_USER_A = '22222222-2222-2222-2222-222222222222';
const ADMIN_B = '33333333-3333-3333-3333-333333333333';
const SCHOOL_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SCHOOL_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const TEACHER_1 = 'aaaa1111-1111-1111-1111-111111111111';
const TEACHER_2 = 'aaaa2222-2222-2222-2222-222222222222';
const COL_INIT = 'c0000001-1111-1111-1111-111111111111';
const COL_CONT = 'c0000002-1111-1111-1111-111111111111';
const SLOT_T1_MON = '51010001-1111-1111-1111-111111111111';
const SLOT_T1_TUE = '51010002-1111-1111-1111-111111111111';
const SLOT_T1_WED = '51010003-1111-1111-1111-111111111111';
const SLOT_T2_TUE = '52020002-1111-1111-1111-111111111111';

try {
  console.log('1) Subindo container PostgreSQL 15 isolado...');
  startContainer();

  console.log('2) Bootstrap de schema + funcoes base...');
  psql(bootstrapSql);

  // Seed escolas, usuarios, professores, colunas, horarios e pacotes D18
  psql(`
    INSERT INTO auth.users(id, email) VALUES
      ('${ADMIN_A}', 'admin_a@teste.local'),
      ('${TEACHER_USER_A}', 'prof_a@teste.local'),
      ('${ADMIN_B}', 'admin_b@teste.local');
    INSERT INTO public.profiles(id, email, full_name) VALUES
      ('${ADMIN_A}', 'admin_a@teste.local', 'Admin Teste A'),
      ('${TEACHER_USER_A}', 'prof_a@teste.local', 'Prof Teste A'),
      ('${ADMIN_B}', 'admin_b@teste.local', 'Admin Teste B');
    INSERT INTO public.schools(id, name, admin_user_id) VALUES
      ('${SCHOOL_A}', 'Escola Teste A', '${ADMIN_A}'),
      ('${SCHOOL_B}', 'Escola Teste B', '${ADMIN_B}');
    INSERT INTO public.school_members(school_id, user_id, role) VALUES
      ('${SCHOOL_A}', '${ADMIN_A}', 'admin'),
      ('${SCHOOL_B}', '${ADMIN_B}', 'admin');
    INSERT INTO public.teachers(id, school_id, name, email, active) VALUES
      ('${TEACHER_1}', '${SCHOOL_A}', 'Prof Um', 'prof1@teste.local', true),
      ('${TEACHER_2}', '${SCHOOL_A}', 'Prof Dois', 'prof2@teste.local', true);
    INSERT INTO public.calendar_teacher_users(school_id, teacher_id, user_id) VALUES
      ('${SCHOOL_A}', '${TEACHER_1}', '${TEACHER_USER_A}');
    INSERT INTO public.crm_pipeline_columns(id, school_id, name, position, auto_trigger) VALUES
      ('${COL_INIT}', '${SCHOOL_A}', 'Novos Leads', 1, 'lead_created'),
      ('${COL_CONT}', '${SCHOOL_A}', 'Em Contato', 2, 'first_contact');
    INSERT INTO public.calendar_slots(id, school_id, teacher_id, weekday, start_time, duration_minutes, active) VALUES
      ('${SLOT_T1_MON}', '${SCHOOL_A}', '${TEACHER_1}', 1, '19:00', 60, true),
      ('${SLOT_T1_TUE}', '${SCHOOL_A}', '${TEACHER_1}', 2, '19:00', 60, true),
      ('${SLOT_T1_WED}', '${SCHOOL_A}', '${TEACHER_1}', 3, '19:00', 60, true),
      ('${SLOT_T2_TUE}', '${SCHOOL_A}', '${TEACHER_2}', 2, '19:00', 60, true);
    -- Pacotes para testar D18 backfill antes de rodar sql/52
    INSERT INTO public.packages(school_id, name, duration_type, duration_months) VALUES
      ('${SCHOOL_A}', 'Ingles Semestral 1x', NULL, NULL),
      ('${SCHOOL_A}', 'Ingles Trimestral 2x', NULL, NULL),
      ('${SCHOOL_A}', 'Ingles Anual VIP', NULL, NULL),
      ('${SCHOOL_A}', 'Plano Mensal Flex', NULL, NULL),
      ('${SCHOOL_A}', 'Pacote Livre Personalizado', NULL, NULL),
      ('${SCHOOL_A}', 'Semestral Ja Preenchido', 'personalizado', 5);
  `);

  console.log('3) Aplicando sql/52_upgrade_v899_bugfixes.sql (1a e 2a vez — idempotencia)...');
  psql(MIGRATION_52);
  // Instalar trigger trg_leads_pipeline_init sobre public.leads (como em producao)
  psql(`
    DROP TRIGGER IF EXISTS trg_leads_pipeline_init ON public.leads;
    CREATE TRIGGER trg_leads_pipeline_init
      BEFORE INSERT OR UPDATE ON public.leads
      FOR EACH ROW EXECUTE FUNCTION public.trg_leads_pipeline_init();
  `);
  // 2a aplicacao para validar idempotencia
  psql(MIGRATION_52);
  console.log('   OK: sql/52 aplicado 2x sem erros.');

  // =========================================================================
  // CHECK GRANTS (anon bloqueado; authenticated permitido)
  // =========================================================================
  console.log('4) Verificando GRANTs/REVOKEs (anon bloqueado)...');
  const anonErr1 = psql(asRoleSQL('anon', null, `SELECT public.crm_import_leads('${SCHOOL_A}', '[]'::jsonb);`), { user: 'authenticator', expectError: true });
  assert.match(anonErr1, /permission denied/i, `anon nao deveria chamar crm_import_leads: ${anonErr1}`);
  const anonErr2 = psql(asRoleSQL('anon', null, `SELECT public.crm_delete_lead('${SCHOOL_A}', gen_random_uuid());`), { user: 'authenticator', expectError: true });
  assert.match(anonErr2, /permission denied/i, `anon nao deveria chamar crm_delete_lead: ${anonErr2}`);
  console.log('   OK: anon bloqueado em crm_import_leads e crm_delete_lead.');

  // =========================================================================
  // TESTE D18 — Backfill de packages
  // =========================================================================
  console.log('5) Testando D18 (backfill packages)...');
  const d18Rows = JSON.parse(psql(`
    SELECT jsonb_agg(jsonb_build_object('name', name, 'type', duration_type, 'months', duration_months) ORDER BY name)
    FROM public.packages WHERE school_id = '${SCHOOL_A}';
  `));
  const byName = Object.fromEntries(d18Rows.map(r => [r.name, r]));
  assert.equal(byName['Ingles Semestral 1x'].type, 'semestral');
  assert.equal(byName['Ingles Semestral 1x'].months, 6);
  assert.equal(byName['Ingles Trimestral 2x'].type, 'trimestral');
  assert.equal(byName['Ingles Trimestral 2x'].months, 3);
  assert.equal(byName['Ingles Anual VIP'].type, 'anual');
  assert.equal(byName['Ingles Anual VIP'].months, 12);
  assert.equal(byName['Plano Mensal Flex'].type, 'mensal');
  assert.equal(byName['Plano Mensal Flex'].months, 1);
  assert.equal(byName['Pacote Livre Personalizado'].type, null);
  assert.equal(byName['Pacote Livre Personalizado'].months, null);
  assert.equal(byName['Semestral Ja Preenchido'].type, 'personalizado');
  assert.equal(byName['Semestral Ja Preenchido'].months, 5);
  console.log('   OK: D18 backfill exato (4 atualizados, 1 livre preservado NULL, 1 preenchido intacto).');

  // =========================================================================
  // TESTE D96 + D95 + D100 + D98 — crm_import_leads (40 e 200 linhas + retorno + won/lost)
  // =========================================================================
  console.log('6) Testando D96 + D95 + D100 + D98 (crm_import_leads)...');
  const buildBatch = (prefix, count) => {
    const arr = [];
    for (let i = 1; i <= count; i++) {
      const outcome = i % 10 === 0 ? 'won' : i % 10 === 9 ? 'lost' : 'open';
      const row = {
        linha: String(i + 1),
        name: `TESTE DEV ${prefix} Lead ${String(i).padStart(3, '0')}`,
        phone: `(11) 99${String(i).padStart(3, '0')}-${String(1000 + i).slice(-4)}`,
        crm_origin_ref: `REF_${prefix}_${i}`,
        crm_source: 'Instagram',
        crm_service: 'Inglês',
        crm_outcome: outcome,
        status_original: outcome === 'won' ? 'Fechado' : outcome === 'lost' ? 'Não é nosso perfil' : 'Em andamento',
        observacoes: i === 1 ? 'Observacao teste 1' : null,
        motivo_nao_fechamento: i === 2 ? 'Horario incompativel' : i === 3 ? '-' : null,
        crm_first_contact_on: '01/12/2026',
        crm_last_contact_on: '2026-12-05',
        retorno_data: i === 1 ? '15/12/2026' : i === 2 ? '10/12/2026' : i === 3 ? '31/02/2026' : null,
        retorno_feito: i === 1 ? 'NÃO' : i === 2 ? 'SIM' : i === 3 ? 'NÃO' : null
      };
      arr.push(row);
    }
    return arr;
  };

  // Lote 40 linhas
  const batch40 = buildBatch('B40', 40);
  const t40Start = Date.now();
  const res40 = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.crm_import_leads('${SCHOOL_A}', $$${JSON.stringify(batch40)}$$::jsonb);
  `), { user: 'authenticator' }));
  const t40Ms = Date.now() - t40Start;
  assert.equal(res40.imported, 40, `Esperava 40 importados, obteve ${JSON.stringify(res40)}`);
  assert.equal(res40.duplicates, 0);
  assert.equal(res40.failed.length, 0);
  assert.equal(res40.warnings.length, 1, `Esperava 1 warning de retorno invalido, obteve ${JSON.stringify(res40.warnings)}`);
  assert.equal(res40.warnings[0].erro, 'retorno ignorado: data inválida');

  // Reimportacao dos mesmos 40 -> 0 importados, 40 duplicados
  const res40Dup = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.crm_import_leads('${SCHOOL_A}', $$${JSON.stringify(batch40)}$$::jsonb);
  `), { user: 'authenticator' }));
  assert.equal(res40Dup.imported, 0);
  assert.equal(res40Dup.duplicates, 40);

  // Deduplicacao por nome normalizado (acento/caixa) + telefone so digitos (sem referencia)
  const dupByNamePhone = [{
    linha: '99',
    name: '  tésté dev b40 lead 001 ',
    phone: '11990011001',
    crm_outcome: 'open'
  }];
  const resDupNP = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.crm_import_leads('${SCHOOL_A}', $$${JSON.stringify(dupByNamePhone)}$$::jsonb);
  `), { user: 'authenticator' }));
  assert.equal(resDupNP.imported, 0);
  assert.equal(resDupNP.duplicates, 1);

  // D98: won e lost importados DEVEM ter crm_column_id IS NULL; open DEVEM ter COL_INIT
  const d98Check = JSON.parse(psql(`
    SELECT jsonb_build_object(
      'won_with_col', (SELECT count(*) FROM public.leads WHERE school_id='${SCHOOL_A}' AND crm_outcome='won' AND crm_column_id IS NOT NULL),
      'lost_with_col', (SELECT count(*) FROM public.leads WHERE school_id='${SCHOOL_A}' AND crm_outcome='lost' AND crm_column_id IS NOT NULL),
      'open_without_col', (SELECT count(*) FROM public.leads WHERE school_id='${SCHOOL_A}' AND crm_outcome='open' AND crm_column_id IS DISTINCT FROM '${COL_INIT}'),
      'won_total', (SELECT count(*) FROM public.leads WHERE school_id='${SCHOOL_A}' AND crm_outcome='won'),
      'lost_total', (SELECT count(*) FROM public.leads WHERE school_id='${SCHOOL_A}' AND crm_outcome='lost')
    );
  `));
  assert.equal(d98Check.won_with_col, 0, 'D98: lead won importado nao pode ter crm_column_id');
  assert.equal(d98Check.lost_with_col, 0, 'D98: lead lost importado nao pode ter crm_column_id');
  assert.equal(d98Check.open_without_col, 0, 'D98: lead open deve receber coluna inicial');
  assert.equal(d98Check.won_total, 4);
  assert.equal(d98Check.lost_total, 4);

  // D100: verificar crm_followups e crm_activities criados
  const d100Check = JSON.parse(psql(`
    SELECT jsonb_build_object(
      'fu1', (SELECT jsonb_build_object('due_on', f.due_on, 'channel', f.channel, 'state', f.state, 'done_on', f.done_on, 'note', f.note)
              FROM public.crm_followups f JOIN public.leads l ON l.id = f.lead_id WHERE l.crm_origin_ref='REF_B40_1'),
      'fu2', (SELECT jsonb_build_object('due_on', f.due_on, 'channel', f.channel, 'state', f.state, 'done_on', f.done_on)
              FROM public.crm_followups f JOIN public.leads l ON l.id = f.lead_id WHERE l.crm_origin_ref='REF_B40_2'),
      'fu3_count', (SELECT count(*) FROM public.crm_followups f JOIN public.leads l ON l.id = f.lead_id WHERE l.crm_origin_ref='REF_B40_3'),
      'lead3_exists', (SELECT count(*) FROM public.leads WHERE crm_origin_ref='REF_B40_3'),
      'act1_obs', (SELECT count(*) FROM public.crm_activities a JOIN public.leads l ON l.id = a.lead_id WHERE l.crm_origin_ref='REF_B40_1' AND a.kind='note' AND a.details='Observacao teste 1'),
      'act2_motivo', (SELECT count(*) FROM public.crm_activities a JOIN public.leads l ON l.id = a.lead_id WHERE l.crm_origin_ref='REF_B40_2' AND a.kind='note' AND a.details='Horario incompativel'),
      'act3_dash_ignored', (SELECT count(*) FROM public.crm_activities a JOIN public.leads l ON l.id = a.lead_id WHERE l.crm_origin_ref='REF_B40_3' AND a.kind='note')
    );
  `));
  assert.equal(d100Check.fu1.due_on, '2026-12-15');
  assert.equal(d100Check.fu1.channel, 'WhatsApp');
  assert.equal(d100Check.fu1.state, 'pending');
  assert.equal(d100Check.fu1.done_on, null);
  assert.equal(d100Check.fu2.due_on, '2026-12-10');
  assert.equal(d100Check.fu2.state, 'done');
  assert.equal(d100Check.fu2.done_on, '2026-12-10');
  assert.equal(d100Check.fu3_count, 0);
  assert.equal(d100Check.lead3_exists, 1);
  assert.equal(d100Check.act1_obs, 1);
  assert.equal(d100Check.act2_motivo, 1);
  assert.equal(d100Check.act3_dash_ignored, 0);

  // Lote 200 linhas em 4 chunks de 50 (igual ao front D96/D95)
  const batch200 = buildBatch('B200', 200);
  const t200Start = Date.now();
  let imp200 = 0;
  for (let i = 0; i < batch200.length; i += 50) {
    const chunk = batch200.slice(i, i + 50);
    const r = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
      SELECT public.crm_import_leads('${SCHOOL_A}', $$${JSON.stringify(chunk)}$$::jsonb);
    `), { user: 'authenticator' }));
    imp200 += r.imported;
  }
  const t200Ms = Date.now() - t200Start;
  assert.equal(imp200, 200);
  console.log(`   OK: D96/D95/D100/D98 passaram! Tempo 40 linhas: ${t40Ms} ms | Tempo 200 linhas (4x50): ${t200Ms} ms`);

  // =========================================================================
  // TESTE D06 — crm_delete_lead
  // =========================================================================
  console.log('7) Testando D06 (crm_delete_lead)...');
  const leadFree = psql(`SELECT id FROM public.leads WHERE crm_origin_ref = 'REF_B40_1';`);
  const leadConv = psql(`SELECT id FROM public.leads WHERE crm_origin_ref = 'REF_B40_4';`);
  const leadStudent = psql(`SELECT id FROM public.leads WHERE crm_origin_ref = 'REF_B40_5';`);
  const leadContract = psql(`SELECT id FROM public.leads WHERE crm_origin_ref = 'REF_B40_6';`);

  // Anexar entrevista (ON DELETE RESTRICT), invite e agendamento ao leadFree
  psql(`
    INSERT INTO public.interviews(school_id, lead_id, teacher_id, course) VALUES ('${SCHOOL_A}', '${leadFree}', '${TEACHER_1}', 'Inglês');
    INSERT INTO public.interview_invites(school_id, lead_id, teacher_id, token_hash, expires_at) VALUES ('${SCHOOL_A}', '${leadFree}', '${TEACHER_1}', 'tokhash1', now() + interval '7 days');
    INSERT INTO public.crm_appointments(school_id, lead_id, teacher_id, scheduled_at) VALUES ('${SCHOOL_A}', '${leadFree}', '${TEACHER_1}', now() + interval '2 days');
    UPDATE public.leads SET status = 'convertido' WHERE id = '${leadConv}';
    INSERT INTO public.students(school_id, lead_id, full_name) VALUES ('${SCHOOL_A}', '${leadStudent}', 'TESTE DEV Aluno Vinculado');
    INSERT INTO public.contracts(school_id, lead_id, status, terms) VALUES ('${SCHOOL_A}', '${leadContract}', 'draft', '{}'::jsonb);
  `);

  // Professor nao-admin bloqueado
  const d06TeacherErr = psql(asRoleSQL('authenticated', TEACHER_USER_A, `SELECT public.crm_delete_lead('${SCHOOL_A}', '${leadFree}');`), { user: 'authenticator', expectError: true });
  assert.match(d06TeacherErr, /somente administradores/i);

  // Admin de outra escola bloqueado
  const d06CrossErr = psql(asRoleSQL('authenticated', ADMIN_B, `SELECT public.crm_delete_lead('${SCHOOL_B}', '${leadFree}');`), { user: 'authenticator', expectError: true });
  assert.match(d06CrossErr, /Lead nao encontrado nesta escola/i);

  // Convertido bloqueado com mensagem exata
  const expectedBlockMsg = 'Este lead já virou aluno/matrícula e não pode ser excluído. Para tirá-lo do quadro, use Não convertido ou Fechado.';
  for (const blockedId of [leadConv, leadStudent, leadContract]) {
    const errMsg = psql(asRoleSQL('authenticated', ADMIN_A, `SELECT public.crm_delete_lead('${SCHOOL_A}', '${blockedId}');`), { user: 'authenticator', expectError: true });
    assert.ok(errMsg.includes(expectedBlockMsg), `Esperava mensagem exata D06, obteve: ${errMsg}`);
  }

  // Lead livre com entrevista/invite/followup/appointment/activity -> excluido com sucesso
  const delRes = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `SELECT public.crm_delete_lead('${SCHOOL_A}', '${leadFree}');`), { user: 'authenticator' }));
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.deleted_interviews, 1);
  assert.equal(delRes.deleted_invites, 1);
  assert.equal(delRes.deleted_followups, 1);
  assert.equal(delRes.deleted_appointments, 1);
  assert.ok(delRes.deleted_activities >= 2);
  assert.equal(Number(psql(`SELECT count(*) FROM public.leads WHERE id = '${leadFree}';`)), 0);
  console.log('   OK: D06 excluiu lead livre + 1 entrevista/invite/followup/agendamento e bloqueou convertido/aluno/contrato/nao-admin/outra-escola.');

  // =========================================================================
  // TESTE D71 + D70 — calendar_update_student_schedule (permanente, temporaria, transferencia)
  // =========================================================================
  console.log('8) Testando D71 + D70 (calendar_update_student_schedule)...');
  const mon1 = nextFutureMonday(); // Segunda da semana 1
  const tue1 = addDaysDate(mon1, 1); // Terca da semana 1 (p_from_date!)
  const wk = (n) => fmtISO(addDaysDate(mon1, (n - 1) * 7));
  const wkTue = (n) => fmtISO(addDaysDate(mon1, (n - 1) * 7 + 1));
  const wkWed = (n) => fmtISO(addDaysDate(mon1, (n - 1) * 7 + 2));
  const contractEndD71 = fmtISO(addDaysDate(mon1, 9 * 7 + 6)); // Fim na semana 10

  // Helper para criar aluno 1x/sem Seg 19h com 10 aulas (8 agendadas nas semanas 1,2,4,5,6,7,8,9 + 2 em needs_reschedule)
  function seedScheduleStudent(label, { addBlockOnWeek4Tue = false } = {}) {
    const stId = psql(`
      INSERT INTO public.students(school_id, full_name, calendar_teacher_id, calendar_slot_ids)
      VALUES ('${SCHOOL_A}', 'TESTE DEV ${label}', '${TEACHER_1}', ARRAY['${SLOT_T1_MON}'::uuid])
      RETURNING id;
    `);
    const ctId = psql(`
      INSERT INTO public.contracts(school_id, student_id, status, terms)
      VALUES ('${SCHOOL_A}', '${stId}', 'signed', jsonb_build_object(
        'teacher_id', '${TEACHER_1}',
        'start_date', '${wk(1)}',
        'end_date', '${contractEndD71}',
        'lessons_count', 10,
        'weekly_frequency', 1,
        'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SLOT_T1_MON}'))
      ))
      RETURNING id;
    `);
    // Semanas 1, 2, (semana 3 vazia = buraco!), 4, 5, 6, 7, 8, 9 (8 aulas agendadas) + 2 needs_reschedule = 10 aulas
    const scheduledWeeks = [1, 2, 4, 5, 6, 7, 8, 9];
    let num = 0;
    for (const w of scheduledWeeks) {
      num++;
      psql(`
        INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, duration_minutes, status)
        VALUES ('${SCHOOL_A}', '${ctId}', '${TEACHER_1}', '${SLOT_T1_MON}', ${num}, '${wk(w)}', '19:00', '${wk(w)}', '19:00', 60, 'scheduled');
      `);
    }
    for (let p = 0; p < 2; p++) {
      num++;
      psql(`
        INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, status)
        VALUES ('${SCHOOL_A}', '${ctId}', '${TEACHER_1}', NULL, ${num}, 'needs_reschedule');
      `);
    }
    if (addBlockOnWeek4Tue) {
      psql(`
        INSERT INTO public.calendar_blocks(school_id, teacher_id, start_date, end_date, reason)
        VALUES ('${SCHOOL_A}', '${TEACHER_1}', '${wkTue(4)}', '${wkTue(4)}', 'TESTE DEV Feriado Sem4');
      `);
    }
    return { stId, ctId };
  }

  function listLessons(ctId) {
    return JSON.parse(psql(`
      SELECT jsonb_agg(jsonb_build_object(
        'num', lesson_number,
        'date', scheduled_date,
        'time', to_char(start_time, 'HH24:MI'),
        'status', status,
        'teacher', CASE WHEN teacher_id = '${TEACHER_1}' THEN 'Prof Um' ELSE 'Prof Dois' END
      ) ORDER BY lesson_number)
      FROM public.calendar_lessons WHERE contract_id = '${ctId}';
    `));
  }

  // Caso 8A: Mudanca PERMANENTE a partir de TERCA da semana 1 (Seg -> Ter), com semana 3 vazia e Terca da semana 4 bloqueada
  const sPerm = seedScheduleStudent('D70_D71_Perm', { addBlockOnWeek4Tue: true });
  const permBefore = listLessons(sPerm.ctId);
  const resPerm = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.calendar_update_student_schedule(
      '${SCHOOL_A}', '${sPerm.stId}', '${TEACHER_1}', ARRAY['${SLOT_T1_TUE}'::uuid], '${fmtISO(tue1)}'::date, NULL
    );
  `), { user: 'authenticator' }));
  const permAfter = listLessons(sPerm.ctId);
  const permEndAfter = psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id = '${sPerm.ctId}';`);

  // Verificacoes rigorosas D70 + D71
  assert.equal(permAfter[0].date, wk(1), `D70: Aula #1 (${wk(1)} Seg < ${fmtISO(tue1)} Ter) NAO pode ser movida! Obteve: ${permAfter[0].date}`);
  assert.equal(permAfter[1].date, wkTue(2), `D71: Aula #2 deveria ir para Ter da sem 2 (${wkTue(2)}), obteve ${permAfter[1].date}`);
  // Semana 3 vazia NAO pode receber aula adiantada! Aula #3 era da semana 4 (bloqueada) -> needs_reschedule!
  assert.equal(permAfter[2].status, 'needs_reschedule', `D71: Aula #3 (sem 4 bloqueada) deveria ficar em needs_reschedule, obteve ${JSON.stringify(permAfter[2])}`);
  assert.equal(permAfter[2].date, null);
  assert.equal(permAfter[3].date, wkTue(5), `D71: Aula #4 (sem 5) deveria ir para Ter sem 5 (${wkTue(5)}), obteve ${permAfter[3].date}`);
  assert.equal(permAfter[4].date, wkTue(6));
  assert.equal(permAfter[5].date, wkTue(7));
  assert.equal(permAfter[6].date, wkTue(8));
  assert.equal(permAfter[7].date, wkTue(9));
  // As 2 aulas originalmente em needs_reschedule continuam needs_reschedule
  assert.equal(permAfter[8].status, 'needs_reschedule');
  assert.equal(permAfter[9].status, 'needs_reschedule');
  assert.equal(permEndAfter, contractEndD71, 'Fim do contrato nao pode mudar');
  assert.equal(resPerm.updated, 6);
  assert.equal(resPerm.pending, 1);

  // Remover bloqueio para os proximos cenarios nao sofrerem interferencia
  psql(`DELETE FROM public.calendar_blocks WHERE reason = 'TESTE DEV Feriado Sem4';`);

  // Caso 8B: Mudanca TEMPORARIA a partir de TERCA da semana 1 ate SEXTA da semana 2 (Seg -> Qua)
  const sTemp = seedScheduleStudent('D70_Temp');
  const tempBefore = listLessons(sTemp.ctId);
  const fri2 = fmtISO(addDaysDate(mon1, 7 + 4));
  const resTemp = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.calendar_update_student_schedule(
      '${SCHOOL_A}', '${sTemp.stId}', '${TEACHER_1}', ARRAY['${SLOT_T1_WED}'::uuid], '${fmtISO(tue1)}'::date, '${fri2}'::date
    );
  `), { user: 'authenticator' }));
  const tempAfter = listLessons(sTemp.ctId);
  assert.equal(tempAfter[0].date, wk(1), `D70 Temp: Aula #1 (${wk(1)} < ${fmtISO(tue1)}) NAO pode ser movida!`);
  assert.equal(tempAfter[1].date, wkWed(2), `D70 Temp: Aula #2 (sem 2) deveria ir para Qua sem 2 (${wkWed(2)}), obteve ${tempAfter[1].date}`);
  assert.equal(tempAfter[2].date, wk(4), `D70 Temp: Aula #3 (sem 4, apos periodo temp) deve continuar em Seg sem 4 (${wk(4)})`);
  assert.equal(resTemp.updated, 1);

  // Caso 8C: TRANSFERENCIA DE PROFESSOR a partir de TERCA da semana 1 (Prof Um Seg -> Prof Dois Ter)
  const sTrans = seedScheduleStudent('D70_Transfer');
  const transBefore = listLessons(sTrans.ctId);
  const resTrans = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.calendar_update_student_schedule(
      '${SCHOOL_A}', '${sTrans.stId}', '${TEACHER_2}', ARRAY['${SLOT_T2_TUE}'::uuid], '${fmtISO(tue1)}'::date, NULL
    );
  `), { user: 'authenticator' }));
  const transAfter = listLessons(sTrans.ctId);
  assert.equal(transAfter[0].date, wk(1), 'D70 Transfer: Aula #1 anterior a Terca deve ficar na data original');
  assert.equal(transAfter[0].teacher, 'Prof Um', 'D70 Transfer: Aula #1 anterior a Terca deve ficar com Prof Um');
  assert.equal(transAfter[1].date, wkTue(2), 'D70 Transfer: Aula #2 deve ir para Ter sem 2');
  assert.equal(transAfter[1].teacher, 'Prof Dois', 'D70 Transfer: Aula #2 deve ir para Prof Dois');
  assert.equal(transAfter[7].date, wkTue(9));
  assert.equal(transAfter[7].teacher, 'Prof Dois');
  console.log('   OK: D70 + D71 passaram nos 3 cenarios (permanente, temporaria, transferencia)!');

  // =========================================================================
  // TESTE D101 — apply_contract_addendum (pacote + recorrencia)
  // =========================================================================
  console.log('9) Testando D101 (apply_contract_addendum)...');
  // Usar Prof Dois (slot livre) ou criar Prof Tres exclusivo para evitar conflito com aulas dos testes D70
  const TEACHER_3 = 'aaaa3333-3333-3333-3333-333333333333';
  const SLOT_T3_MON = '53030001-1111-1111-1111-111111111111';
  const SLOT_T3_WED = '53030003-1111-1111-1111-111111111111';
  psql(`
    INSERT INTO public.teachers(id, school_id, name, active) VALUES ('${TEACHER_3}', '${SCHOOL_A}', 'Prof Tres', true);
    INSERT INTO public.calendar_slots(id, school_id, teacher_id, weekday, start_time, duration_minutes, active) VALUES
      ('${SLOT_T3_MON}', '${SCHOOL_A}', '${TEACHER_3}', 1, '10:00', 60, true),
      ('${SLOT_T3_WED}', '${SCHOOL_A}', '${TEACHER_3}', 3, '10:00', 60, true);
  `);

  // Contrato PACOTE fechado: inicio = mon1, end_date = 6 semanas depois (12 aulas em 2x/sem; ao mudar para 1x/sem cabem 6 aulas -> 6 excedentes em needs_reschedule!)
  const pkgEnd = fmtISO(addDaysDate(mon1, 5 * 7 + 6)); // 6 semanas completas
  const pkgNewExplicitEnd = fmtISO(addDaysDate(mon1, 13 * 7 + 6));
  const stPkg = psql(`INSERT INTO public.students(school_id, full_name, calendar_teacher_id) VALUES ('${SCHOOL_A}', 'TESTE DEV D101 Pacote', '${TEACHER_3}') RETURNING id;`);
  const ctPkg = psql(`
    INSERT INTO public.contracts(school_id, student_id, status, terms)
    VALUES ('${SCHOOL_A}', '${stPkg}', 'signed', jsonb_build_object(
      'enrollment_mode', 'package',
      'teacher_id', '${TEACHER_3}',
      'start_date', '${fmtISO(mon1)}',
      'end_date', '${pkgEnd}',
      'lessons_count', 12,
      'weekly_frequency', 2,
      'total_amount', 2400,
      'installments', 6,
      'installment_amount', 400,
      'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SLOT_T3_MON}', '${SLOT_T3_WED}'))
    )) RETURNING id;
  `);
  // Semear 12 aulas (2x/sem por 6 semanas)
  for (let w = 0; w < 6; w++) {
    psql(`
      INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, duration_minutes, status)
      VALUES
        ('${SCHOOL_A}', '${ctPkg}', '${TEACHER_3}', '${SLOT_T3_MON}', ${w * 2 + 1}, '${fmtISO(addDaysDate(mon1, w * 7))}', '10:00', '${fmtISO(addDaysDate(mon1, w * 7))}', '10:00', 60, 'scheduled'),
        ('${SCHOOL_A}', '${ctPkg}', '${TEACHER_3}', '${SLOT_T3_WED}', ${w * 2 + 2}, '${fmtISO(addDaysDate(mon1, w * 7 + 2))}', '10:00', '${fmtISO(addDaysDate(mon1, w * 7 + 2))}', '10:00', 60, 'scheduled');
    `);
  }

  // (101a) Aditivo mudando apenas grade (2x/sem -> 1x/sem), SEM alterar end_date
  const add101a = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.apply_contract_addendum('${ctPkg}', jsonb_build_object(
      'effective_date', '${fmtISO(mon1)}',
      'slot_ids', jsonb_build_array('${SLOT_T3_MON}'),
      'end_date', '${pkgEnd}',
      'change_end_date', false,
      'reason', 'Reducao de 2x para 1x por semana sem mudar termino'
    ));
  `), { user: 'authenticator' }));
  const pkgCheckA = JSON.parse(psql(`
    SELECT jsonb_build_object(
      'end_date', (SELECT terms->>'end_date' FROM public.contracts WHERE id='${ctPkg}'),
      'scheduled', (SELECT count(*) FROM public.calendar_lessons WHERE contract_id='${ctPkg}' AND status='scheduled'),
      'pending', (SELECT count(*) FROM public.calendar_lessons WHERE contract_id='${ctPkg}' AND status='needs_reschedule' AND scheduled_date IS NULL),
      'after_end', (SELECT count(*) FROM public.calendar_lessons WHERE contract_id='${ctPkg}' AND scheduled_date > '${pkgEnd}'::date)
    );
  `));
  assert.equal(pkgCheckA.end_date, pkgEnd, 'D101a: end_date NAO pode mudar');
  assert.equal(pkgCheckA.scheduled, 6, 'D101a: devem caber 6 aulas ate pkgEnd');
  assert.equal(pkgCheckA.pending, 6, 'D101a: 6 excedentes devem ficar em needs_reschedule sem data');
  assert.equal(pkgCheckA.after_end, 0, 'D101a: ZERO aulas apos end_date');
  assert.equal(add101a.pending_reschedule_count, 6);

  // (101b) Aditivo mudando apenas valor/parcelas (sem slot_ids, sem mudar end_date)
  const add101b = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.apply_contract_addendum('${ctPkg}', jsonb_build_object(
      'total_amount', 2000,
      'installments', 5,
      'installment_amount', 400,
      'end_date', '${pkgEnd}',
      'change_end_date', false,
      'reason', 'Ajuste de valor'
    ));
  `), { user: 'authenticator' }));
  assert.equal(psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id='${ctPkg}';`), pkgEnd);
  assert.equal(Number(psql(`SELECT terms->>'total_amount' FROM public.contracts WHERE id='${ctPkg}';`)), 2000);
  assert.equal(add101b.pending_reschedule_count, 0);

  // (101c) Aditivo alterando EXPLICITAMENTE end_date para pkgNewExplicitEnd
  const add101c = JSON.parse(psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.apply_contract_addendum('${ctPkg}', jsonb_build_object(
      'effective_date', '${fmtISO(mon1)}',
      'slot_ids', jsonb_build_array('${SLOT_T3_MON}'),
      'end_date', '${pkgNewExplicitEnd}',
      'change_end_date', true,
      'lessons_count', 12,
      'reason', 'Prorrogacao explicita do termino'
    ));
  `), { user: 'authenticator' }));
  assert.equal(psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id='${ctPkg}';`), pkgNewExplicitEnd);
  assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id='${ctPkg}' AND status='scheduled';`)), 12);
  assert.equal(add101c.pending_reschedule_count, 0);

  // (101d) Contrato RECORRENCIA: mudar grade sem mudar end_date, mudar valor, mudar end_date explicitamente
  const TEACHER_4 = 'aaaa4444-4444-4444-4444-444444444444';
  const SLOT_T4_MON = '54040001-1111-1111-1111-111111111111';
  const SLOT_T4_WED = '54040003-1111-1111-1111-111111111111';
  psql(`
    INSERT INTO public.teachers(id, school_id, name, active) VALUES ('${TEACHER_4}', '${SCHOOL_A}', 'Prof Quatro', true);
    INSERT INTO public.calendar_slots(id, school_id, teacher_id, weekday, start_time, duration_minutes, active) VALUES
      ('${SLOT_T4_MON}', '${SCHOOL_A}', '${TEACHER_4}', 1, '11:00', 60, true),
      ('${SLOT_T4_WED}', '${SCHOOL_A}', '${TEACHER_4}', 3, '11:00', 60, true);
  `);
  const stRec = psql(`INSERT INTO public.students(school_id, full_name, calendar_teacher_id) VALUES ('${SCHOOL_A}', 'TESTE DEV D101 Recorrencia', '${TEACHER_4}') RETURNING id;`);
  const ctRec = psql(`
    INSERT INTO public.contracts(school_id, student_id, status, terms)
    VALUES ('${SCHOOL_A}', '${stRec}', 'signed', jsonb_build_object(
      'enrollment_mode', 'recurrence',
      'teacher_id', '${TEACHER_4}',
      'start_date', '${fmtISO(mon1)}',
      'end_date', '${pkgEnd}',
      'lessons_count', 12,
      'weekly_frequency', 2,
      'total_amount', 1800,
      'installments', 6,
      'installment_amount', 300,
      'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array('${SLOT_T4_MON}', '${SLOT_T4_WED}'))
    )) RETURNING id;
  `);
  psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.apply_contract_addendum('${ctRec}', jsonb_build_object(
      'effective_date', '${fmtISO(mon1)}',
      'slot_ids', jsonb_build_array('${SLOT_T4_MON}'),
      'end_date', '${pkgEnd}',
      'change_end_date', false,
      'reason', 'Recorrencia 1x sem mudar termino'
    ));
  `), { user: 'authenticator' });
  assert.equal(psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id='${ctRec}';`), pkgEnd);
  assert.equal(Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id='${ctRec}' AND scheduled_date > '${pkgEnd}'::date;`)), 0);

  psql(asRoleSQL('authenticated', ADMIN_A, `
    SELECT public.apply_contract_addendum('${ctRec}', jsonb_build_object(
      'effective_date', '${fmtISO(mon1)}',
      'slot_ids', jsonb_build_array('${SLOT_T4_MON}'),
      'end_date', '${pkgNewExplicitEnd}',
      'change_end_date', true,
      'reason', 'Recorrencia prorrogada'
    ));
  `), { user: 'authenticator' });
  assert.equal(psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id='${ctRec}';`), pkgNewExplicitEnd);
  console.log('   OK: D101 passou para pacote e recorrencia (grade/valor mantem termino; overflow -> needs_reschedule; alteracao explicita muda termino)!');

  // Emitir relatorio estruturado em JSON para uso no relatorio final
  const summaryOut = {
    timing: { rows_40_ms: t40Ms, rows_200_ms: t200Ms },
    d70_p_from_date: fmtISO(tue1),
    d70_permanent: { before: permBefore, after: permAfter, contract_end: permEndAfter },
    d70_temporary: { until: fri2, before: tempBefore, after: tempAfter },
    d70_transfer: { before: transBefore, after: transAfter },
    d101_package: { original_end: pkgEnd, after_slot_only: pkgCheckA, after_explicit_end: pkgNewExplicitEnd }
  };
  const outPath = '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7/scratch/v899_sql_results.json';
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(summaryOut, null, 2));
  console.log('\n✅ TODOS OS TESTES SQL ISOLADOS (v8.9.9) PASSARAM!');
} finally {
  stopContainer();
}
