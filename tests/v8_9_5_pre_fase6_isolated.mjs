// Testes isolados (PostgreSQL 15 local em Docker + Chrome headless com Supabase 100% simulado localmente)
// para v8.9.5: D79–D93, D92 (Perfil em Abas), Parte C (Novo Calendário do Aluno + C.6 sql/51).
// ZERO chamadas ao projeto/escola de produção, ZERO e-mails ou IDs reais.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';
const PG_CONTAINER = process.env.TEST_PG_CONTAINER || 'campanella_isolated_pg';
const PG_DB = process.env.TEST_PG_DB || 'campanella_test';
const MIGRATION_45 = fs.readFileSync(path.join(ROOT_DIR, 'sql/45_upgrade_v882_calendar_student_pauses_and_actions.sql'), 'utf8');
const MIGRATION_48 = fs.readFileSync(path.join(ROOT_DIR, 'sql/48_upgrade_v892_fixes_d49_d68.sql'), 'utf8');
const MIGRATION_49 = fs.readFileSync(path.join(ROOT_DIR, 'sql/49_upgrade_v893_fixes_d74_d75.sql'), 'utf8');
const MIGRATION_50 = fs.readFileSync(path.join(ROOT_DIR, 'sql/50_upgrade_v894_fix_d76_cancel_end_date.sql'), 'utf8');
const MIGRATION_51 = fs.readFileSync(path.join(ROOT_DIR, 'sql/51_upgrade_v895_pause_no_extend_end_date.sql'), 'utf8');

function psql(sql, { user = 'postgres', expectError = false } = {}) {
  const args = [
    'exec', '-i', PG_CONTAINER,
    'psql', '-U', user, '-d', PG_DB,
    '-v', 'ON_ERROR_STOP=1',
    '-X', '-q', '-t', '-A'
  ];
  try {
    const out = execFileSync('docker', args, { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    if (expectError) throw new Error(`Esperava erro SQL, mas executou com sucesso. Saída: ${out}`);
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

// ============================================================================
// PARTE 1 — BANCO ISOLADO (PostgreSQL Docker local) — C.6 (sql/51) + D74/D75/D76
// ============================================================================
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

CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL
);

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.role', true), '');
$$;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.schools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  admin_user_id uuid REFERENCES auth.users(id),
  deletion_requested_at timestamptz
);
CREATE TABLE IF NOT EXISTS public.school_licenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  suspended_at timestamptz,
  expires_on date
);
CREATE TABLE IF NOT EXISTS public.school_members (
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'admin',
  PRIMARY KEY (school_id, user_id)
);
CREATE TABLE IF NOT EXISTS public.teachers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL,
  email text,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS public.calendar_teacher_users (
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  PRIMARY KEY (school_id, teacher_id, user_id)
);
CREATE TABLE IF NOT EXISTS public.students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  full_name text NOT NULL,
  email text,
  phone text,
  calendar_teacher_id uuid REFERENCES public.teachers(id),
  calendar_slot_ids uuid[] DEFAULT '{}'::uuid[]
);
CREATE TABLE IF NOT EXISTS public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  name text NOT NULL
);
CREATE TABLE IF NOT EXISTS public.contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.leads(id),
  student_id uuid REFERENCES public.students(id),
  student2_id uuid REFERENCES public.students(id),
  kind text NOT NULL DEFAULT 'individual',
  status text NOT NULL DEFAULT 'signed',
  enrollment_origin text DEFAULT 'new',
  terms jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.calendar_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  weekday int,
  slot_date date,
  start_time time NOT NULL,
  duration_minutes int NOT NULL DEFAULT 60,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS public.calendar_blocks (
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
CREATE TABLE IF NOT EXISTS public.calendar_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid NOT NULL REFERENCES public.teachers(id) ON DELETE CASCADE,
  slot_id uuid REFERENCES public.calendar_slots(id),
  lesson_number int NOT NULL,
  original_date date,
  original_time time,
  scheduled_date date,
  start_time time,
  duration_minutes int NOT NULL DEFAULT 60,
  status text NOT NULL DEFAULT 'scheduled',
  origin text,
  manual_override boolean NOT NULL DEFAULT false,
  reservation_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.calendar_lesson_history (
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
CREATE TABLE IF NOT EXISTS public.lesson_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL UNIQUE REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  content text
);
CREATE TABLE IF NOT EXISTS public.crm_appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  teacher_id uuid REFERENCES public.teachers(id),
  state text NOT NULL DEFAULT 'scheduled',
  scheduled_at timestamptz NOT NULL,
  duration_minutes int DEFAULT 30
);

CREATE OR REPLACE FUNCTION public.has_active_school_license(p_school uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $fn$
  SELECT EXISTS(
    SELECT 1 FROM public.schools s JOIN public.school_licenses l ON l.school_id = s.id
    WHERE s.id = p_school AND s.deletion_requested_at IS NULL AND l.suspended_at IS NULL
      AND (l.expires_on IS NULL OR l.expires_on >= (now() AT TIME ZONE 'America/Sao_Paulo')::date)
  );
$fn$;

CREATE OR REPLACE FUNCTION public.is_school_admin(p_school uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $fn$
  SELECT EXISTS(
    SELECT 1 FROM public.schools s
    WHERE s.id = p_school
      AND (
        s.admin_user_id = auth.uid()
        OR EXISTS(SELECT 1 FROM public.school_members m WHERE m.school_id = s.id AND m.user_id = auth.uid() AND m.role = 'admin')
      )
  );
$fn$;

CREATE OR REPLACE FUNCTION public.calendar_is_teacher(p_school uuid, p_teacher uuid DEFAULT NULL::uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $fn$
  SELECT EXISTS(
    SELECT 1 FROM public.calendar_teacher_users u
    JOIN public.teachers t ON t.id = u.teacher_id AND t.school_id = u.school_id
    WHERE u.user_id = (SELECT auth.uid()) AND u.school_id = p_school
      AND t.active AND (p_teacher IS NULL OR u.teacher_id = p_teacher)
  );
$fn$;

CREATE OR REPLACE FUNCTION public.calendar_can_manage(p_school uuid, p_teacher uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $fn$
  SELECT public.has_active_school_license(p_school) AND
    (public.is_school_admin(p_school) OR public.calendar_is_teacher(p_school, p_teacher));
$fn$;

CREATE OR REPLACE FUNCTION public.calendar_expire_reservations(p_teacher uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $fn$
  UPDATE public.calendar_lessons
     SET status = 'needs_reschedule', scheduled_date = NULL, start_time = NULL, updated_at = now()
   WHERE teacher_id = p_teacher AND status = 'reserved' AND reservation_expires_at <= now();
$fn$;

CREATE OR REPLACE FUNCTION public.calendar_is_blocked(p_school uuid, p_teacher uuid, p_day date, p_time time, p_minutes int)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $fn$
  SELECT EXISTS(
    SELECT 1 FROM public.calendar_blocks b
    WHERE b.school_id = p_school AND b.cancelled_at IS NULL
      AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
      AND p_day BETWEEN b.start_date AND b.end_date
      AND (b.start_time IS NULL OR (p_time < b.end_time AND (p_time + p_minutes * interval '1 minute')::time > b.start_time))
  );
$fn$;

CREATE OR REPLACE FUNCTION public.calendar_slot_available(p_school uuid, p_teacher uuid, p_day date, p_time time, p_minutes int, p_exclude_lesson uuid DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
BEGIN
  IF p_day IS NULL OR p_time IS NULL OR p_minutes NOT BETWEEN 15 AND 240
    OR EXTRACT(EPOCH FROM p_time)/60 + p_minutes > 1440 THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.calendar_slots s WHERE s.school_id = p_school AND s.teacher_id = p_teacher
    AND s.active AND s.start_time = p_time AND s.duration_minutes = p_minutes
    AND (s.slot_date = p_day OR (s.slot_date IS NULL AND s.weekday = extract(dow FROM p_day)))) THEN RETURN false; END IF;
  IF public.calendar_is_blocked(p_school, p_teacher, p_day, p_time, p_minutes) THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM public.calendar_lessons l WHERE l.school_id = p_school AND l.teacher_id = p_teacher
    AND l.id IS DISTINCT FROM p_exclude_lesson AND l.scheduled_date = p_day
    AND l.status IN ('reserved','scheduled','completed','absent_consumed')
    AND (l.status <> 'reserved' OR l.reservation_expires_at >= now())
    AND l.start_time < (p_time + p_minutes * interval '1 minute')::time
    AND (l.start_time + l.duration_minutes * interval '1 minute')::time > p_time) THEN RETURN false; END IF;
  RETURN true;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.calendar_preview(p_school uuid, p_teacher uuid, p_start date, p_count int, p_slots uuid[], p_end_date date DEFAULT NULL, p_mode text DEFAULT 'package')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  chosen jsonb := '[]'::jsonb;
  d date := p_start;
  last_date date;
  n int := 0;
  attempts int := 0;
  sl record;
BEGIN
  WHILE n < p_count AND attempts < 2192 LOOP
    FOR sl IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
      WHERE id = ANY(p_slots) AND school_id = p_school AND teacher_id = p_teacher
        AND active AND slot_date IS NULL AND weekday = extract(dow FROM d)
      ORDER BY start_time LOOP
      IF public.calendar_slot_available(p_school, p_teacher, d, sl.start_time, sl.duration_minutes) THEN
        n := n + 1;
        chosen := chosen || jsonb_build_object('number', n, 'date', d, 'time', to_char(sl.start_time,'HH24:MI'), 'duration', sl.duration_minutes, 'slot_id', sl.id);
        last_date := d;
        EXIT WHEN n >= p_count;
      END IF;
    END LOOP;
    d := d + 1; attempts := attempts + 1;
  END LOOP;
  RETURN jsonb_build_object('lessons', chosen, 'end_date', last_date);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.calendar_skip_lesson(p_lesson uuid, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  l public.calendar_lessons%rowtype;
  c public.contracts%rowtype;
  slots uuid[];
  last_d date;
  preview jsonb;
  next_item jsonb;
  next_date date;
  next_time time;
BEGIN
  SELECT * INTO l FROM public.calendar_lessons WHERE id = p_lesson;
  IF NOT FOUND THEN RAISE EXCEPTION 'Aula nao encontrada'; END IF;
  SELECT * INTO c FROM public.contracts WHERE id = l.contract_id;
  IF c.status <> 'signed' THEN RAISE EXCEPTION 'Contrato encerrado ou indisponivel'; END IF;
  slots := ARRAY(SELECT jsonb_array_elements_text(coalesce(c.terms->'calendar_v6'->'slot_ids','[]'::jsonb))::uuid);
  SELECT greatest(coalesce(max(scheduled_date), current_date), coalesce(l.scheduled_date, current_date)) INTO last_d
    FROM public.calendar_lessons WHERE contract_id = l.contract_id AND scheduled_date IS NOT NULL;
  preview := public.calendar_preview(l.school_id, l.teacher_id, last_d + 1, 1, slots);
  next_item := preview->'lessons'->0;
  IF next_item IS NULL THEN RAISE EXCEPTION 'Sem vaga'; END IF;
  next_date := (next_item->>'date')::date;
  next_time := (next_item->>'time')::time;
  UPDATE public.calendar_lessons
     SET scheduled_date = next_date, start_time = next_time, slot_id = (next_item->>'slot_id')::uuid,
         manual_override = true, updated_at = now()
   WHERE id = l.id;
  INSERT INTO public.calendar_lesson_history(school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note)
  VALUES (l.school_id, l.id, (SELECT auth.uid()), 'skipped_to_end', l.scheduled_date, l.start_time, next_date, next_time, p_note);
  RETURN jsonb_build_object('date', next_date, 'time', to_char(next_time,'HH24:MI'));
END;
$fn$;

DROP TABLE IF EXISTS public.calendar_student_pauses CASCADE;
CREATE TABLE public.calendar_student_pauses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  contract_id uuid REFERENCES public.contracts(id) ON DELETE SET NULL,
  teacher_id uuid REFERENCES public.teachers(id) ON DELETE SET NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  reason text NOT NULL,
  affected_count int NOT NULL DEFAULT 0,
  affected_lessons jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid REFERENCES auth.users(id),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

async function runPostgresTests() {
  console.log('\n=== PARTE 1: PostgreSQL Isolado (Docker) — C.6 (sql/51) + D74/D75/D76 ===');
  psql(bootstrapSql);
  psql(MIGRATION_49);
  psql(MIGRATION_50);
  // Aplicar sql/51 2x para provar idempotência!
  psql(MIGRATION_51);
  psql(MIGRATION_51);
  console.log('✓ [sql/51] Aplicada 2x com sucesso (idempotente).');

  // Verificar grants (proacl) de ambas as funções de sql/51
  const grantsCheck = psql(`
    SELECT p.proname || ':' || coalesce(array_to_string(p.proacl, ','), '')
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN ('calendar_create_student_pause', 'calendar_student_pause_impact')
    ORDER BY p.proname;
  `);
  assert.ok(!/anon=X/.test(grantsCheck), `anon não deve ter EXECUTE: ${grantsCheck}`);
  assert.ok(/authenticated=X/.test(grantsCheck), `authenticated deve ter EXECUTE: ${grantsCheck}`);
  console.log('✓ [sql/51-GRANTS] REVOKE anon/PUBLIC + GRANT authenticated/service_role verificado.');

  // Seed 100% sintético
  const seedRaw = psql(`
    WITH
      u_admin AS (INSERT INTO auth.users(email) VALUES ('admin-v895@example.invalid') RETURNING id),
      u_prof  AS (INSERT INTO auth.users(email) VALUES ('prof-v895@example.invalid') RETURNING id),
      u_other AS (INSERT INTO auth.users(email) VALUES ('other-v895@example.invalid') RETURNING id),
      sch AS (INSERT INTO public.schools(name, admin_user_id) SELECT 'TESTE DEV Escola v895', u_admin.id FROM u_admin RETURNING id),
      lic AS (INSERT INTO public.school_licenses(school_id) SELECT id FROM sch RETURNING id),
      t1 AS (INSERT INTO public.teachers(school_id, name, email) SELECT sch.id, 'TESTE DEV Prof A', 'profa-v895@example.invalid' FROM sch RETURNING id),
      t2 AS (INSERT INTO public.teachers(school_id, name, email) SELECT sch.id, 'TESTE DEV Prof B', 'profb-v895@example.invalid' FROM sch RETURNING id),
      ctu AS (INSERT INTO public.calendar_teacher_users(school_id, teacher_id, user_id) SELECT sch.id, t1.id, u_prof.id FROM sch, t1, u_prof RETURNING teacher_id),
      sl1 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes) SELECT sch.id, t1.id, 1, '09:00', 60 FROM sch, t1 RETURNING id),
      sl2 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes) SELECT sch.id, t2.id, 2, '10:00', 60 FROM sch, t2 RETURNING id),
      st_fit AS (INSERT INTO public.students(school_id, full_name, calendar_teacher_id, calendar_slot_ids) SELECT sch.id, 'TESTE DEV Aluno Com Folga', t1.id, ARRAY[sl1.id] FROM sch, t1, sl1 RETURNING id),
      st_tight AS (INSERT INTO public.students(school_id, full_name, calendar_teacher_id, calendar_slot_ids) SELECT sch.id, 'TESTE DEV Aluno No Limite', t2.id, ARRAY[sl2.id] FROM sch, t2, sl2 RETURNING id),
      st_rec AS (INSERT INTO public.students(school_id, full_name, calendar_teacher_id, calendar_slot_ids) SELECT sch.id, 'TESTE DEV Aluno Recorrencia', t1.id, ARRAY[sl1.id] FROM sch, t1, sl1 RETURNING id),
      c_fit AS (INSERT INTO public.contracts(school_id, student_id, status, terms)
        SELECT sch.id, st_fit.id, 'signed', jsonb_build_object(
          'enrollment_mode', 'package', 'start_date', '2026-12-01', 'end_date', '2027-03-29',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array(sl1.id))
        ) FROM sch, st_fit, sl1 RETURNING id),
      c_tight AS (INSERT INTO public.contracts(school_id, student_id, status, terms)
        SELECT sch.id, st_tight.id, 'signed', jsonb_build_object(
          'enrollment_mode', 'package', 'start_date', '2026-12-01', 'end_date', '2026-12-23',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array(sl2.id))
        ) FROM sch, st_tight, sl2 RETURNING id),
      c_rec AS (INSERT INTO public.contracts(school_id, student_id, status, terms)
        SELECT sch.id, st_rec.id, 'signed', jsonb_build_object(
          'enrollment_mode', 'recurrence', 'start_date', '2026-12-01', 'end_date', '2027-06-30',
          'calendar_v6', jsonb_build_object('slot_ids', jsonb_build_array(sl1.id))
        ) FROM sch, st_rec, sl1 RETURNING id),
      l_fit_1 AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_fit.id, t1.id, sl1.id, 1, '2026-12-21', '09:00', '2026-12-21', '09:00', 'scheduled' FROM sch, c_fit, t1, sl1 RETURNING id),
      l_fit_2 AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_fit.id, t1.id, sl1.id, 2, '2026-12-28', '09:00', '2026-12-28', '09:00', 'scheduled' FROM sch, c_fit, t1, sl1 RETURNING id),
      l_tight_1 AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_tight.id, t2.id, sl2.id, 1, '2026-12-22', '10:00', '2026-12-22', '10:00', 'scheduled' FROM sch, c_tight, t2, sl2 RETURNING id),
      l_rec_1 AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_rec.id, t1.id, sl1.id, 1, '2027-01-11', '09:00', '2027-01-11', '09:00', 'scheduled' FROM sch, c_rec, t1, sl1 RETURNING id)
    SELECT jsonb_build_object(
      'u_admin', u_admin.id, 'u_prof', u_prof.id, 'u_other', u_other.id,
      'sch', sch.id, 't1', t1.id, 't2', t2.id,
      'st_fit', st_fit.id, 'st_tight', st_tight.id, 'st_rec', st_rec.id,
      'c_fit', c_fit.id, 'c_tight', c_tight.id, 'c_rec', c_rec.id,
      'l_fit_1', l_fit_1.id, 'l_tight_1', l_tight_1.id, 'l_rec_1', l_rec_1.id
    )
    FROM u_admin, u_prof, u_other, sch, t1, t2, st_fit, st_tight, st_rec, c_fit, c_tight, c_rec, l_fit_1, l_tight_1, l_rec_1;
  `);
  const ids = JSON.parse(seedRaw);

  // C.6 Caso 1: Pausa onde a nova data CABE na vigência (<= 2027-03-29) -> empurra para 2027-01-04, end_date inalterado!
  const impFit = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_student_pause_impact('${ids.sch}', '${ids.st_fit}', '2026-12-20', '2026-12-22', 'push');`),
    { user: 'authenticator' }
  ));
  assert.equal(impFit.affected_count, 1);
  assert.equal(impFit.lessons[0].outcome, 'push');
  assert.equal(impFit.lessons[0].new_date, '2027-01-04');
  assert.equal(impFit.contract_end_date, '2027-03-29');

  const resFit = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_create_student_pause('${ids.sch}', '${ids.st_fit}', '2026-12-20', '2026-12-22', 'TESTE DEV viagem', 'push');`),
    { user: 'authenticator' }
  ));
  assert.equal(resFit.pushed_count, 1);
  assert.equal(resFit.reschedule_count, 0);
  const fitEnd = psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id = '${ids.c_fit}';`);
  assert.equal(fitEnd, '2027-03-29');
  const fitLessonDate = psql(`SELECT scheduled_date FROM public.calendar_lessons WHERE id = '${ids.l_fit_1}';`);
  assert.equal(fitLessonDate, '2027-01-04');

  // C.6 Caso 2: Pausa onde a nova data (2026-12-29) ULTRAPASSARIA end_date (2026-12-23) -> impact diz 'reschedule', pause marca needs_reschedule e NÃO estende end_date!
  const impTight = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_student_pause_impact('${ids.sch}', '${ids.st_tight}', '2026-12-21', '2026-12-23', 'push');`),
    { user: 'authenticator' }
  ));
  assert.equal(impTight.affected_count, 1);
  assert.equal(impTight.lessons[0].outcome, 'reschedule', `Esperava outcome=reschedule na prévia quando ultrapassa end_date, obteve ${JSON.stringify(impTight)}`);
  assert.equal(impTight.lessons[0].new_date, null);
  assert.equal(impTight.contract_end_date, '2026-12-23');

  const resTight = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_create_student_pause('${ids.sch}', '${ids.st_tight}', '2026-12-21', '2026-12-23', 'TESTE DEV pausa no fim', 'push');`),
    { user: 'authenticator' }
  ));
  assert.equal(resTight.pushed_count, 0);
  assert.equal(resTight.reschedule_count, 1);
  const tightEnd = psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id = '${ids.c_tight}';`);
  assert.equal(tightEnd, '2026-12-23', 'C.6: end_date do contrato NUNCA pode ser estendido pela pausa');
  const tightAddendums = psql(`SELECT coalesce(jsonb_array_length(terms->'addendums'), 0) FROM public.contracts WHERE id = '${ids.c_tight}';`);
  assert.equal(Number(tightAddendums), 0, 'C.6: pausa não deve inserir aditivo estendendo end_date');
  const tightStatus = psql(`SELECT status || '|' || coalesce(scheduled_date::text, 'NULL') FROM public.calendar_lessons WHERE id = '${ids.l_tight_1}';`);
  assert.equal(tightStatus, 'needs_reschedule|NULL');
  const tightHist = psql(`SELECT string_agg(event, ',') FROM public.calendar_lesson_history WHERE lesson_id = '${ids.l_tight_1}';`);
  assert.equal(tightHist, 'pushed_by_pause_pending');

  // C.6 Caso 3: Recorrência ainda cancela
  const resRec = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_create_student_pause('${ids.sch}', '${ids.st_rec}', '2027-01-10', '2027-01-12', 'TESTE DEV rec', 'push');`),
    { user: 'authenticator' }
  ));
  assert.equal(resRec.cancelled_count, 1);

  // Permissão: professor não pode criar pausa no passado; anon negado
  const errProfPast = psql(
    asRoleSQL('authenticated', ids.u_prof, `SELECT public.calendar_create_student_pause('${ids.sch}', '${ids.st_fit}', '2025-01-01', '2025-01-02', 'TESTE DEV passado', 'push');`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(/passado/i.test(errProfPast));
  const errAnon = psql(
    asRoleSQL('anon', null, `SELECT public.calendar_create_student_pause('${ids.sch}', '${ids.st_fit}', '2027-02-01', '2027-02-02', 'TESTE DEV anon', 'push');`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(/permission denied/i.test(errAnon));

  // D74 preservado
  const errYearOther = psql(
    asRoleSQL('authenticated', ids.u_other, `SELECT public.calendar_year_summary('${ids.sch}', 2026);`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(/Sem acesso/i.test(errYearOther));

  // Limpeza completa + verificação de 0 resíduos
  psql(`
    DELETE FROM public.calendar_student_pauses WHERE school_id = '${ids.sch}';
    DELETE FROM public.schools WHERE id = '${ids.sch}';
    DELETE FROM auth.users WHERE id IN ('${ids.u_admin}', '${ids.u_prof}', '${ids.u_other}');
  `);
  const residues = JSON.parse(psql(`
    SELECT jsonb_build_object(
      'schools', (SELECT count(*) FROM public.schools),
      'students', (SELECT count(*) FROM public.students),
      'contracts', (SELECT count(*) FROM public.contracts),
      'calendar_lessons', (SELECT count(*) FROM public.calendar_lessons),
      'calendar_student_pauses', (SELECT count(*) FROM public.calendar_student_pauses),
      'calendar_blocks', (SELECT count(*) FROM public.calendar_blocks)
    );
  `));
  for (const [tbl, cnt] of Object.entries(residues)) {
    assert.equal(Number(cnt), 0, `Resíduo encontrado em ${tbl}: ${cnt}`);
  }
  console.log('✓ [C.6-RPC] fit<=end_date empurrado; >end_date -> needs_reschedule com end_date INALTERADO e 0 aditivos; recorrência cancelada; D74/D75/D76 preservados; 0 resíduos!');
  return residues;
}

// ============================================================================
// PARTE 2 — CHROME HEADLESS E2E COM SUPABASE 100% SIMULADO LOCALMENTE
// ============================================================================
function startStaticServer() {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json'
  };
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || '/').split('?')[0];
      let filePath = path.join(ROOT_DIR, cleanUrl === '/' ? 'index.html' : cleanUrl);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('Not found'); return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function runBrowserE2E() {
  console.log('\n=== PARTE 2: Chrome Headless E2E (Supabase 100% Mockado) — D79–D93 + Parte B + Parte C ===');
  const { server, url } = await startStaticServer();
  const chromePath = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
  assert.ok(chromePath, 'Chrome/Chromium não encontrado');

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const rpcLog = [];
  let currentRole = 'admin';
  let failNextStudentProfile = false;
  let createdPauses = [];
  let createdBlocks = [];
  let portalShowCount = true;

  const SCH_ID = '11111111-1111-4111-8111-111111111111';
  const U_ADMIN = '22222222-2222-4222-8222-222222222222';
  const U_PROF = '22222222-2222-4222-8222-222222222223';
  const T1_ID = '33333333-3333-4333-8333-333333333331';
  const T2_ID = '33333333-3333-4333-8333-333333333332';
  const ST1_ID = '44444444-4444-4444-8444-444444444441';
  const ST2_ID = '44444444-4444-4444-8444-444444444442';
  const ST3_ID = '44444444-4444-4444-8444-444444444443';
  const C1_ID = '55555555-5555-4555-8555-555555555551';
  const C2_ID = '55555555-5555-4555-8555-555555555552';
  const SL1_ID = '66666666-6666-4666-8666-666666666661';
  const SL2_ID = '66666666-6666-4666-8666-666666666662';
  const B1_ID = '77777777-7777-4777-8777-777777777771';

  // Datas sintéticas relativas a hoje (fuso São Paulo)
  const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const addDaysIso = (base, n) => {
    const d = new Date(base + 'T12:00:00');
    d.setDate(d.getDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const dPast = addDaysIso(todayIso, -5);
  const dFuture1 = addDaysIso(todayIso, 2);
  const dFuture2 = addDaysIso(todayIso, 4);
  const dBlocked = addDaysIso(todayIso, 6);
  const dCancel = addDaysIso(todayIso, 9);
  const dMakeup = addDaysIso(todayIso, 11);
  const dNextYear = `${Number(todayIso.slice(0, 4)) + 1}-02-15`;
  const dOutsideContract = `${Number(todayIso.slice(0, 4)) + 1}-09-20`;
  const dContractStart = addDaysIso(todayIso, -30);
  const dContractEnd = `${Number(todayIso.slice(0, 4)) + 1}-03-31`;

  const lessonsPool = [
    { id: '88888888-0001-4888-8888-000000000001', contract_id: C1_ID, teacher_id: T1_ID, student_id: ST1_ID, student_name: 'Maria Oliveira Santos', lesson_number: 1, number: 1, total: 10, date: dPast, original_date: dPast, time: '09:00', duration: 60, status: 'completed', course: 'Inglês', has_report: true },
    { id: '88888888-0002-4888-8888-000000000002', contract_id: C1_ID, teacher_id: T1_ID, student_id: ST1_ID, student_name: 'Maria Oliveira Santos', lesson_number: 2, number: 2, total: 10, date: dFuture1, original_date: dFuture1, time: '09:00', duration: 60, status: 'scheduled', course: 'Inglês', has_report: false },
    { id: '88888888-0003-4888-8888-000000000003', contract_id: C1_ID, teacher_id: T1_ID, student_id: ST2_ID, student_name: 'Carlos Eduardo Lima', lesson_number: 1, number: 1, total: 8, date: dFuture1, original_date: dFuture1, time: '09:00', duration: 60, status: 'scheduled', course: 'Espanhol', has_report: false },
    { id: '88888888-0004-4888-8888-000000000004', contract_id: C1_ID, teacher_id: T2_ID, student_id: ST3_ID, student_name: 'Ana Paula Ferreira', lesson_number: 1, number: 1, total: 8, date: dFuture1, original_date: dFuture1, time: '09:00', duration: 60, status: 'absent_consumed', course: 'Francês', has_report: false },
    { id: '88888888-0005-4888-8888-000000000005', contract_id: C1_ID, teacher_id: T1_ID, student_id: ST1_ID, student_name: 'Maria Oliveira Santos', lesson_number: 3, number: 3, total: 10, date: null, original_date: dFuture2, time: '09:00', duration: 60, status: 'needs_reschedule', course: 'Inglês', has_report: false },
    { id: '88888888-0006-4888-8888-000000000006', contract_id: C1_ID, teacher_id: T1_ID, student_id: ST1_ID, student_name: 'Maria Oliveira Santos', lesson_number: 4, number: 4, total: 10, date: dCancel, original_date: dCancel, time: '09:00', duration: 60, status: 'cancelled', course: 'Inglês', has_report: false },
    { id: '88888888-0007-4888-8888-000000000007', contract_id: C1_ID, teacher_id: T1_ID, student_id: ST1_ID, student_name: 'Maria Oliveira Santos', lesson_number: 5, number: 5, total: 10, date: dMakeup, original_date: dMakeup, time: '10:00', duration: 60, status: 'scheduled', origin: 'makeup', course: 'Inglês', has_report: false },
    { id: '88888888-0008-4888-8888-000000000008', contract_id: C2_ID, teacher_id: T1_ID, student_id: ST1_ID, student_name: 'Maria Oliveira Santos', lesson_number: 1, number: 1, total: 6, date: dNextYear, original_date: dNextYear, time: '09:00', duration: 60, status: 'scheduled', origin: 'after_end', course: 'Inglês Avançado', has_report: false }
  ];

  const blocksPool = [
    { id: B1_ID, school_id: SCH_ID, teacher_id: null, from: dBlocked, to: dBlocked, start_date: dBlocked, end_date: dBlocked, start_time: null, end_time: null, reason: 'Recesso Escolar', affected_count: 0 }
  ];

  async function buildPage(role = 'admin', viewport = { width: 1366, height: 860 }) {
    currentRole = role;
    const page = await browser.newPage();
    await page.setViewport(viewport);
    const consoleErrors = [];
    page.on('pageerror', (e) => consoleErrors.push(e.message));

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const u = req.url();
      if (/fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdnjs\.cloudflare\.com/.test(u)) {
        return req.respond({ status: 200, contentType: 'text/css', body: '' });
      }
      if (/esm\.sh\/@supabase\/supabase-js/.test(u)) {
        const shim = `
export function createClient(supaUrl, anonKey) {
  const hdrs = (extra = {}) => ({ 'apikey': anonKey, 'Authorization': 'Bearer mock-tok', 'Content-Type': 'application/json', ...extra });
  const getSess = () => {
    try {
      const raw = localStorage.getItem('sb-mock-auth-token');
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  };
  const makeQuery = (table) => {
    const qs = [];
    let method = 'GET';
    let body = null;
    let single = false;
    let proxy;
    const q = {
      select(cols = '*') { qs.push('select=' + encodeURIComponent(cols)); return proxy; },
      eq(k, v) { qs.push(encodeURIComponent(k) + '=eq.' + encodeURIComponent(v)); return proxy; },
      neq(k, v) { qs.push(encodeURIComponent(k) + '=neq.' + encodeURIComponent(v)); return proxy; },
      in(k, arr) { qs.push(encodeURIComponent(k) + '=in.(' + arr.join(',') + ')'); return proxy; },
      is(k, v) { qs.push(encodeURIComponent(k) + '=is.' + v); return proxy; },
      gte(k, v) { qs.push(encodeURIComponent(k) + '=gte.' + encodeURIComponent(v)); return proxy; },
      lte(k, v) { qs.push(encodeURIComponent(k) + '=lte.' + encodeURIComponent(v)); return proxy; },
      or(expr) { qs.push('or=(' + encodeURIComponent(expr) + ')'); return proxy; },
      order(col, opts) { qs.push('order=' + encodeURIComponent(col) + (opts?.ascending === false ? '.desc' : '.asc')); return proxy; },
      limit(n) { qs.push('limit=' + Number(n)); return proxy; },
      range() { return proxy; },
      insert(v) { method = 'POST'; body = JSON.stringify(v); return proxy; },
      update(v) { method = 'PATCH'; body = JSON.stringify(v); return proxy; },
      upsert(v) { method = 'POST'; body = JSON.stringify(v); return proxy; },
      delete() { method = 'DELETE'; return proxy; },
      single() { single = true; return proxy; },
      maybeSingle() { single = true; return proxy; },
      then(resolve, reject) {
        const url = supaUrl + '/rest/v1/' + table + (qs.length ? '?' + qs.join('&') : '');
        const accept = single ? 'application/vnd.pgrst.object+json' : 'application/json';
        return fetch(url, { method, headers: hdrs({ Accept: accept }), body })
          .then(async (r) => {
            const text = await r.text();
            let data = null;
            try { data = text ? JSON.parse(text) : null; } catch (_) {}
            return r.ok ? { data, error: null } : { data: null, error: data || { message: 'HTTP ' + r.status } };
          })
          .then(resolve, reject);
      }
    };
    proxy = new Proxy(q, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === 'catch' || prop === 'finally') return undefined;
        return () => proxy;
      }
    });
    return proxy;
  };
  return {
    auth: {
      async getSession() { return { data: { session: getSess() }, error: null }; },
      async getUser() { const s = getSess(); return { data: { user: s?.user || null }, error: null }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
      async signOut() { return { error: null }; },
      async resetPasswordForEmail() { return { data: {}, error: null }; }
    },
    from: (table) => makeQuery(table),
    async rpc(fn, params = {}) {
      const r = await fetch(supaUrl + '/rest/v1/rpc/' + fn, { method: 'POST', headers: hdrs(), body: JSON.stringify(params) });
      const text = await r.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) {}
      return r.ok ? { data, error: null } : { data: null, error: data || { message: 'HTTP ' + r.status } };
    },
    storage: { from: () => ({ upload: async () => ({ data: {}, error: null }), createSignedUrl: async () => ({ data: { signedUrl: '' }, error: null }) }) },
    functions: { invoke: async () => ({ data: {}, error: null }) }
  };
}
`;
        return req.respond({
          status: 200,
          headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/javascript; charset=utf-8' },
          body: shim
        });
      }
      if (/supabase\.co/.test(u)) {
        const parsed = new URL(u);
        const p = parsed.pathname;
        const corsHeaders = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
          'Content-Type': 'application/json'
        };
        if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: corsHeaders, body: '' });

        // Auth session endpoints
        if (p.includes('/auth/v1/user')) {
          const usr = currentRole === 'teacher'
            ? { id: U_PROF, email: 'prof-e2e@example.invalid', aud: 'authenticated' }
            : { id: U_ADMIN, email: 'admin-e2e@example.invalid', aud: 'authenticated' };
          return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify(usr) });
        }
        if (p.includes('/auth/v1/token')) {
          const usr = currentRole === 'teacher'
            ? { id: U_PROF, email: 'prof-e2e@example.invalid', aud: 'authenticated' }
            : { id: U_ADMIN, email: 'admin-e2e@example.invalid', aud: 'authenticated' };
          return req.respond({
            status: 200, headers: corsHeaders,
            body: JSON.stringify({ access_token: 'mock-tok', refresh_token: 'mock-ref', expires_in: 3600, token_type: 'bearer', user: usr })
          });
        }

        // RPC endpoints
        if (p.includes('/rest/v1/rpc/')) {
          const fnName = p.split('/rest/v1/rpc/')[1];
          let body = {};
          try { body = JSON.parse(req.postData() || '{}'); } catch (_) {}
          rpcLog.push({ fn: fnName, body });

          if (fnName === 'has_active_school_license') {
            return req.respond({ status: 200, headers: corsHeaders, body: 'true' });
          }
          if (fnName === 'school_admin_list') {
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify([{ user_id: U_ADMIN, email: 'admin-e2e@example.invalid', role: 'admin', is_super: true }]) });
          }
          if (fnName === 'calendar_list_student_pauses') {
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify(createdPauses) });
          }
          if (fnName === 'calendar_weekly_roster') {
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify([]) });
          }
          if (fnName === 'get_my_admin_schools') {
            const list = currentRole === 'admin' ? [{ id: SCH_ID, name: 'TESTE DEV Escola', slug: 'teste-dev', owner_name: 'Admin Teste', role: 'admin', is_super: true }] : [];
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify(list) });
          }
          if (fnName === 'calendar_my_access') {
            const acc = currentRole === 'teacher'
              ? [{ school_id: SCH_ID, school_name: 'TESTE DEV Escola', teacher_id: T1_ID, teacher_name: 'Prof. Helena Costa', is_admin: false }]
              : [];
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify(acc) });
          }
          if (fnName === 'calendar_overview') {
            return req.respond({
              status: 200, headers: corsHeaders,
              body: JSON.stringify({
                admin: currentRole === 'admin',
                teachers: [
                  { id: T1_ID, name: 'Prof. Helena Costa', email: 'helena@example.invalid', active: true },
                  { id: T2_ID, name: 'Prof. Bruno Dias', email: 'bruno@example.invalid', active: true }
                ],
                teacher_access: [{ teacher_id: T1_ID, user_id: U_PROF }],
                adopted_ids: [],
                slots: [
                  { id: SL1_ID, teacher_id: T1_ID, weekday: 1, slot_date: null, time: '09:00', duration: 60, active: true },
                  { id: SL2_ID, teacher_id: T2_ID, weekday: 2, slot_date: null, time: '10:00', duration: 60, active: true }
                ],
                blocks: [...blocksPool, ...createdBlocks],
                pauses: createdPauses,
                lessons: lessonsPool,
                interviews: [],
                students: [
                  { student_id: ST1_ID, contract_id: C1_ID, name: 'Maria Oliveira Santos', teacher_id: T1_ID, course: 'Inglês', kind: 'individual', total: 16, done: 1, pending: 1 },
                  { student_id: ST2_ID, contract_id: C1_ID, name: 'Carlos Eduardo Lima', teacher_id: T1_ID, course: 'Espanhol', kind: 'individual', total: 8, done: 0, pending: 0 },
                  { student_id: ST3_ID, contract_id: C1_ID, name: 'Ana Paula Ferreira', teacher_id: T2_ID, course: 'Francês', kind: 'individual', total: 8, done: 1, pending: 0 }
                ],
                roster: [{ teacher_id: T1_ID, student_id: ST1_ID, slot_id: SL1_ID }]
              })
            });
          }
          if (fnName === 'calendar_student_profile') {
            if (failNextStudentProfile) {
              failNextStudentProfile = false;
              return req.respond({ status: 500, headers: corsHeaders, body: JSON.stringify({ message: 'Falha simulada de rede ao buscar perfil' }) });
            }
            const stId = body.p_student || ST1_ID;
            const stLessonsC1 = lessonsPool.filter((l) => l.student_id === stId && l.contract_id === C1_ID);
            const stLessonsC2 = lessonsPool.filter((l) => l.student_id === stId && l.contract_id === C2_ID);
            return req.respond({
              status: 200, headers: corsHeaders,
              body: JSON.stringify({
                id: stId,
                name: stId === ST1_ID ? 'Maria Oliveira Santos' : 'Carlos Eduardo Lima',
                email: 'maria-e2e@example.invalid',
                phone: '11999990001',
                teacher_id: T1_ID,
                slot_ids: [SL1_ID],
                current_slots: [{ id: SL1_ID, weekday: 1, time: '09:00', duration: 60 }],
                contracts: [
                  { id: C1_ID, student_id: stId, teacher_id: T1_ID, teacher_name: 'Prof. Helena Costa', course: 'Inglês', package: 'Semestral', kind: 'individual', status: 'signed', start: dContractStart, contract_end: dContractEnd, total: 10, lessons_done_before: 0, slots: [{ id: SL1_ID, weekday: 1, time: '09:00', duration: 60 }], lessons: stLessonsC1 },
                  { id: C2_ID, student_id: stId, teacher_id: T1_ID, teacher_name: 'Prof. Helena Costa', course: 'Inglês Avançado', package: 'Extensão', kind: 'individual', status: 'signed', start: dContractStart, contract_end: dContractEnd, total: 6, lessons_done_before: 0, slots: [{ id: SL1_ID, weekday: 1, time: '09:00', duration: 60 }], lessons: stLessonsC2 }
                ]
              })
            });
          }
          if (fnName === 'student_reports_list') {
            return req.respond({
              status: 200, headers: corsHeaders,
              body: JSON.stringify([
                { lesson_id: lessonsPool[0].id, lesson_number: 1, lesson_date: dPast, start_time: '09:00', status: 'completed', has_report: true, content: 'Present Perfect e conversação', homework: 'Exercícios pág. 42', student_note: 'Ótima evolução!', internal_note: 'Revisar pronúncia', links: [], updated_at: new Date().toISOString() },
                { lesson_id: lessonsPool[1].id, lesson_number: 2, lesson_date: dFuture1, start_time: '09:00', status: 'scheduled', has_report: false, content: '', homework: '', student_note: '', links: [] }
              ])
            });
          }
          if (fnName === 'lesson_report_get') {
            return req.respond({
              status: 200, headers: corsHeaders,
              body: JSON.stringify({
                lesson: { id: lessonsPool[0].id, lesson_number: 1, scheduled_date: dPast, start_time: '09:00', duration_minutes: 60, status: 'completed', student_name: 'Maria Oliveira Santos', teacher_name: 'Prof. Helena Costa', course: 'Inglês' },
                report: { id: '99999999-0001-4999-8999-000000000001', content: 'Present Perfect e conversação', homework: 'Exercícios pág. 42', student_note: 'Ótima evolução!', internal_note: 'Revisar pronúncia', links: [] }
              })
            });
          }
          if (fnName === 'calendar_year_summary') {
            return req.respond({
              status: 200, headers: corsHeaders,
              body: JSON.stringify([
                { date: dPast, lessons: 1, completed: 1, absent: 0, pending: 0, blocked_full: false },
                { date: dFuture1, lessons: 3, completed: 0, absent: 1, pending: 0, blocked_full: false },
                { date: dBlocked, lessons: 0, completed: 0, absent: 0, pending: 0, blocked_full: true, block_reason: 'Recesso Escolar' },
                { date: dNextYear, lessons: 1, completed: 0, absent: 0, pending: 0, blocked_full: false }
              ])
            });
          }
          if (fnName === 'calendar_unrecorded_lessons') {
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify({ total: 0, items: [] }) });
          }
          if (fnName === 'calendar_student_pause_impact') {
            return req.respond({
              status: 200, headers: corsHeaders,
              body: JSON.stringify({
                affected_count: 1,
                effective_mode: 'push',
                is_duo: false,
                is_past_range: false,
                past_skipped_count: 0,
                contract_end_date: dContractEnd,
                lessons: [{ lesson_id: lessonsPool[1].id, lesson_number: 2, old_date: dFuture1, old_time: '09:00', new_date: addDaysIso(dFuture1, 14), new_time: '09:00', outcome: 'push' }]
              })
            });
          }
          if (fnName === 'calendar_create_student_pause') {
            const pObj = { id: `pause-${createdPauses.length + 1}`, student_id: body.p_student, student_name: 'Maria Oliveira Santos', teacher_id: T1_ID, from: body.p_from, to: body.p_to, start_date: body.p_from, end_date: body.p_to, reason: body.p_reason, affected_count: 1 };
            createdPauses.push(pObj);
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify({ pause_id: pObj.id, affected_count: 1, pushed_count: 1, reschedule_count: 0, cancelled_count: 0 }) });
          }
          if (fnName === 'calendar_create_block') {
            createdBlocks.push(body);
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify({ pending: 0 }) });
          }
          if (fnName === 'student_portal_get_or_create' || fnName === 'student_portal_link_get' || fnName === 'student_portal_link_ensure') {
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify({ id: 'link-1', token: 'mock-portal-token', active: true, show_lesson_count: portalShowCount }) });
          }
          if (fnName === 'student_portal_settings' || fnName === 'student_portal_link_set_options') {
            portalShowCount = !!body.p_show_lesson_count;
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify({ id: 'link-1', token: 'mock-portal-token', active: true, show_lesson_count: portalShowCount }) });
          }
          return req.respond({ status: 200, headers: corsHeaders, body: 'null' });
        }

        // REST table endpoints (com suporte a Accept: application/vnd.pgrst.object+json)
        const wantsSingle = String(req.headers()['accept'] || '').includes('application/vnd.pgrst.object+json');
        const sendRows = (rows) => req.respond({
          status: 200, headers: corsHeaders,
          body: JSON.stringify(wantsSingle ? (rows[0] ?? null) : rows)
        });
        if (p.includes('/rest/v1/platform_admins')) return sendRows([]);
        if (p.includes('/rest/v1/school_members')) {
          return sendRows(currentRole === 'admin' ? [{ school_id: SCH_ID, user_id: U_ADMIN, role: 'admin' }] : []);
        }
        if (p.includes('/rest/v1/schools')) {
          return sendRows(currentRole === 'admin' ? [{ id: SCH_ID, name: 'TESTE DEV Escola', slug: 'teste-dev', owner_name: 'Admin Teste', admin_user_id: U_ADMIN, deletion_requested_at: null }] : []);
        }
        if (p.includes('/rest/v1/school_licenses')) {
          return sendRows([{ id: 'lic-1', school_id: SCH_ID, suspended_at: null, expires_on: '2099-12-31', plan: 'pro', active: true }]);
        }
        if (p.includes('/rest/v1/teachers')) {
          return sendRows([{ id: T1_ID, school_id: SCH_ID, name: 'Prof. Helena Costa', email: 'helena@example.invalid', active: true }, { id: T2_ID, school_id: SCH_ID, name: 'Prof. Bruno Dias', email: 'bruno@example.invalid', active: true }]);
        }
        if (p.includes('/rest/v1/students')) {
          return sendRows([{ id: ST1_ID, school_id: SCH_ID, full_name: 'Maria Oliveira Santos', email: 'maria-e2e@example.invalid', phone: '11999990001', calendar_teacher_id: T1_ID, calendar_slot_ids: [SL1_ID] }, { id: ST2_ID, school_id: SCH_ID, full_name: 'Carlos Eduardo Lima', email: 'carlos-e2e@example.invalid', phone: '11999990002', calendar_teacher_id: T1_ID, calendar_slot_ids: [SL1_ID] }]);
        }
        if (p.includes('/rest/v1/contracts')) {
          return sendRows([
            { id: C1_ID, school_id: SCH_ID, student_id: ST1_ID, kind: 'individual', status: 'signed', created_at: '2026-10-01T10:00:00Z', terms: { course: 'Inglês', package_name: 'Semestral', lessons_count: 10, start_date: dContractStart, end_date: dContractEnd, teacher_id: T1_ID, total_amount: 2000, calendar_v6: { slot_ids: [SL1_ID] } } },
            { id: C2_ID, school_id: SCH_ID, student_id: ST1_ID, kind: 'individual', status: 'signed', created_at: '2026-11-01T10:00:00Z', terms: { course: 'Inglês Avançado', package_name: 'Extensão', lessons_count: 6, start_date: dContractStart, end_date: dContractEnd, teacher_id: T1_ID, total_amount: 1200, calendar_v6: { slot_ids: [SL1_ID] } } }
          ]);
        }
        return sendRows([]);
      }
      return req.continue();
    });

    await page.evaluateOnNewDocument((usrRole, uAdmin, uProf, schId) => {
      const usr = usrRole === 'teacher'
        ? { id: uProf, email: 'prof-e2e@example.invalid', aud: 'authenticated' }
        : { id: uAdmin, email: 'admin-e2e@example.invalid', aud: 'authenticated' };
      const sess = { access_token: 'mock-tok', refresh_token: 'mock-ref', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user: usr };
      const origGetItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (k) {
        if (typeof k === 'string' && /^sb-.*-auth-token$/.test(k)) return JSON.stringify(sess);
        if (k === 'campanella:school') return schId;
        return origGetItem.call(this, k);
      };
      localStorage.setItem('campanella:cal:v9', 'true');
      localStorage.setItem('campanella:cal:mode', 'week');
    }, role, U_ADMIN, U_PROF, SCH_ID);

    page.on('console', (m) => { if (m.type() === 'error') console.error('[CHROME console.error]', m.text()); });

    await page.goto(url + '/#/agenda', { waitUntil: 'domcontentloaded', timeout: 20000 });
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await page.waitForSelector('.cc-container, .cal-profile-page, #app .shell', { timeout: 15000 });
        break;
      } catch (e) {
        const snap = await page.evaluate(() => document.body.innerText.slice(0, 300)).catch(() => '');
        if (attempt === 3) throw new Error(`${e.message} | body: ${snap} | errors: ${consoleErrors.join('; ')}`);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
      }
    }
    // Se abriu no painel admin mas não está na página Calendário ainda, navega para Calendário
    const hasCal = await page.$('.cc-container');
    if (!hasCal) {
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll('.nav-btn')].find((b) => b.dataset.page === 'calendar' || b.textContent.includes('Calendário'));
        if (btn) btn.click();
      });
      await page.waitForSelector('.cc-container', { timeout: 10000 });
    }
    console.log(`[E2E] buildPage(${role}) pronto em ${await page.evaluate(() => location.hash)}`);
    return { page, consoleErrors };
  }

  try {
    // ------------------------------------------------------------------------
    // ADMIN FLOW: D79–D93 + Parte B + Parte C
    // ------------------------------------------------------------------------
    const { page, consoleErrors } = await buildPage('admin', { width: 1366, height: 860 });

    // D79: <select id="calV9TeacherFilter"> sem data-action, abre sem travar e filtra via change
    const d79Info = await page.evaluate(() => {
      const sel = document.getElementById('calV9TeacherFilter');
      if (sel) sel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return {
        exists: !!sel,
        hasDataAction: sel?.hasAttribute('data-action'),
        busyAfterClick: document.body.classList.contains('is-busy')
      };
    });
    assert.equal(d79Info.exists, true, 'D79: select calV9TeacherFilter deve existir');
    assert.equal(d79Info.hasDataAction, false, 'D79: select calV9TeacherFilter NÃO deve ter data-action');
    assert.equal(d79Info.busyAfterClick, false, 'D79: clicar no select não deve ativar is-busy');
    await page.select('#calV9TeacherFilter', T1_ID);
    await new Promise((r) => setTimeout(r, 200));
    console.log('✓ [D79] Select de professor sem data-action, abre e filtra sem travar.');

    // D83 (atualizado v8.9.8): Week view com 3 aulas simultâneas — unified scroll wrapper, máx. 2 lado a lado + "+1", nome curto
    await page.select('#calV9TeacherFilter', 'all');
    await page.evaluate((dt) => window.calendarV9.setDate(dt), dFuture1);
    await new Promise((r) => setTimeout(r, 250));
    const d83Info = await page.evaluate((dt) => {
      const inner = document.querySelector('.cc-week-scroll-inner');
      const cards = [...document.querySelectorAll(`.cc-week-col[data-date="${dt}"] .cc-card`)];
      const overflows = [...document.querySelectorAll(`.cc-week-col[data-date="${dt}"] .cc-overflow-card`)];
      const narrow = cards.filter((c) => c.classList.contains('is-narrow'));
      return {
        hasUnifiedWrapper: !!inner && !!inner.querySelector('.cc-week-head') && !!inner.querySelector('.cc-week-body'),
        cardCount: cards.length,
        overflowCount: overflows.length,
        narrowCount: narrow.length,
        firstCardStrong: cards[0]?.querySelector('strong')?.textContent?.trim() || '',
        firstCardTitle: cards[0]?.getAttribute('title') || ''
      };
    }, dFuture1);
    assert.equal(d83Info.hasUnifiedWrapper, true, 'D83: cc-week-scroll-inner deve envolver cabeçalho e corpo');
    assert.equal(d83Info.narrowCount, 2, `D83 (v8.9.8): esperava 2 cartões is-narrow lado a lado + "+1", obteve ${d83Info.narrowCount}`);
    assert.equal(d83Info.overflowCount, 1, `D83 (v8.9.8): esperava 1 cartão "+1", obteve ${d83Info.overflowCount}`);
    assert.ok(d83Info.firstCardStrong.includes('.'), `D83: nome curto esperado em cartão estreito, obteve "${d83Info.firstCardStrong}"`);
    assert.ok(d83Info.firstCardTitle.includes('Maria Oliveira Santos'), 'D83: title deve conter nome completo');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v895_d83_semana_3col.png'), fullPage: false });
    console.log(`✓ [D83/v8.9.8] Semana com 3 aulas simultâneas: wrapper único, 2 cartões + "+1", nome curto "${d83Info.firstCardStrong}".`);

    // D86 + D87: Trocar para aba Horários, escolher Prof 2, voltar para Agenda -> filtro global preservado
    await page.click('[data-action="calTeacherPage"][data-page="slots"]');
    await new Promise((r) => setTimeout(r, 200));
    await page.select('#calTeacherFilter', T2_ID);
    await new Promise((r) => setTimeout(r, 200));
    await page.click('[data-action="calTeacherPage"][data-page="agenda"]');
    await new Promise((r) => setTimeout(r, 250));
    const d87TeacherAfter = await page.evaluate(() => document.getElementById('calV9TeacherFilter')?.value);
    assert.equal(d87TeacherAfter, 'all', `D87: aba Horários não deve vazar filtro para Agenda (obteve ${d87TeacherAfter})`);
    console.log('✓ [D87] Filtro da aba Horários isolado sem vazar para Agenda.');

    // D86: Filtrar por T1 no V9 e abrir menu do dia com 3 aulas (2 de T1, 1 de T2) -> só conta 2 aulas de T1!
    await page.select('#calV9TeacherFilter', T1_ID);
    await new Promise((r) => setTimeout(r, 250));
    await page.evaluate((dt) => {
      const btn = document.querySelector(`.cc-week-day-title[data-date="${dt}"]`);
      if (btn) btn.click();
    }, dFuture1);
    await new Promise((r) => setTimeout(r, 200));
    const d86ModalText = await page.evaluate(() => document.querySelector('#modal')?.textContent || '');
    assert.ok(d86ModalText.includes('2 aulas'), `D86: menu do dia deve respeitar filtro do V9 (2 aulas de T1), obteve: ${d86ModalText.slice(0, 200)}`);
    await page.click('#modal [data-action="close"]');
    await new Promise((r) => setTimeout(r, 150));
    console.log('✓ [D86] Menu do dia no V9 respeita professor filtrado (2 aulas em vez de 3).');

    // D84 (adaptado v8.9.8): Calendário clássico foi removido; confirma ausência de calSwitchToClassic e
    // layout lado a lado (máx. 2 + "+N") no V9 para as 3 aulas simultâneas de dFuture1
    await page.select('#calV9TeacherFilter', 'all');
    await new Promise((r) => setTimeout(r, 250));
    const d84Info = await page.evaluate((dt) => {
      const hasClassicSwitch = !!document.querySelector('[data-action="calSwitchToClassic"]');
      const cards = [...document.querySelectorAll(`.cc-week-col[data-date="${dt}"] .cc-card`)];
      const overflows = [...document.querySelectorAll(`.cc-week-col[data-date="${dt}"] .cc-overflow-card`)];
      const lefts = cards.map((c) => c.style.left);
      return { hasClassicSwitch, count: cards.length, overflows: overflows.length, uniqueLefts: new Set(lefts).size, lefts };
    }, dFuture1);
    assert.equal(d84Info.hasClassicSwitch, false, 'v8.9.8: calSwitchToClassic não existe mais');
    assert.ok(d84Info.count === 2 && d84Info.overflows === 1 && d84Info.uniqueLefts === 2, `D83/D84 (v8.9.8): 3 aulas simultâneas no V9 devem renderizar 2 colunas + "+1": ${JSON.stringify(d84Info)}`);
    console.log(`✓ [D84/v8.9.8] Clássico removido; V9 exibiu ${d84Info.count} cartões lado a lado + ${d84Info.overflows} "+N".`);

    // D89 (legenda) + D90 (métrica clicável + sem "+" em bloqueado) + D91 (paleta distinta)
    await page.click('[data-action="calV9ToggleLegend"]');
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(await page.$('.cc-popover-overlay'), 'D89: legenda deve abrir');
    await page.keyboard.press('Escape');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await page.$('.cc-popover-overlay'), null, 'D89: Escape deve fechar legenda');

    await page.click('[data-action="calV9OpenPending"]');
    await new Promise((r) => setTimeout(r, 200));
    const pendingModalOk = await page.evaluate(() => (document.querySelector('#modal')?.textContent || '').includes('Aulas a reagendar'));
    assert.equal(pendingModalOk, true, 'D90: card "Aulas a reagendar" clicável deve abrir modal de pendências');
    await page.click('#modal [data-action="close"]');
    await new Promise((r) => setTimeout(r, 150));

    // Ir para Mês: checar D80 (cabeçalho Dom..Sáb sem data-action), D90 (sem "+" no dia bloqueado), D91 (cores distintas), D81 (scroll sem salto)
    await page.click('[data-action="calV9Mode"][data-mode="month"]');
    await new Promise((r) => setTimeout(r, 250));
    const monthChecks = await page.evaluate((blockedDate) => {
      const headsWithAction = [...document.querySelectorAll('.cc-month-head-col[data-action]')].length;
      const blockedCell = document.querySelector(`.cc-month-cell[data-date="${blockedDate}"]`);
      const blockedHasPlus = !!blockedCell?.querySelector('.cc-day-menu-btn');
      const rootStyle = getComputedStyle(document.documentElement);
      const colors = {
        scheduled: rootStyle.getPropertyValue('--cc-scheduled-bg').trim(),
        completed: rootStyle.getPropertyValue('--cc-completed-bg').trim(),
        absent: rootStyle.getPropertyValue('--cc-absent-bg').trim(),
        cancelled: rootStyle.getPropertyValue('--cc-cancelled-bg').trim(),
        pending: rootStyle.getPropertyValue('--cc-pending-bg').trim(),
        pause: rootStyle.getPropertyValue('--cc-pause-bg').trim()
      };
      return { headsWithAction, blockedExists: !!blockedCell, blockedHasPlus, colors };
    }, dBlocked);
    assert.equal(monthChecks.headsWithAction, 0, 'D80: cabeçalho Dom..Sáb do mês não deve ter data-action');
    if (monthChecks.blockedExists) assert.equal(monthChecks.blockedHasPlus, false, 'D90: dia bloqueado o dia todo não deve exibir botão +');
    assert.equal(new Set(Object.values(monthChecks.colors)).size, 6, `D91: todas as cores de status devem ser distintas: ${JSON.stringify(monthChecks.colors)}`);
    console.log('✓ [D80+D89+D90+D91] Cabeçalho sem clique acidental, Escape fecha legenda, métrica clicável, sem "+" em bloqueado, 6 cores distintas.');

    // D81: Selecionar e desmarcar 10 vezes no modo multi-seleção do Mês -> scroll NÃO salta para 0!
    await page.setViewport({ width: 1366, height: 520 });
    await page.click('[data-action="calV9ToggleMultiSelect"]');
    await page.evaluate(() => {
      const c = document.querySelector('.content');
      if (c) c.scrollTop = 260;
      const m = document.querySelector('.main');
      if (m) m.scrollTop = 260;
      window.scrollTo(0, 260);
    });
    await new Promise((r) => setTimeout(r, 100));
    const scrollBefore = await page.evaluate(() => ({
      winY: window.scrollY,
      contentTop: document.querySelector('.content')?.scrollTop || 0,
      mainTop: document.querySelector('.main')?.scrollTop || 0
    }));
    for (let i = 0; i < 5; i++) {
      await page.evaluate((dt) => document.querySelector(`.cc-month-cell[data-date="${dt}"]`)?.click(), dFuture1);
      await page.evaluate((dt) => document.querySelector(`.cc-month-cell[data-date="${dt}"]`)?.click(), dFuture1);
    }
    const scrollAfter = await page.evaluate(() => ({
      winY: window.scrollY,
      contentTop: document.querySelector('.content')?.scrollTop || 0,
      mainTop: document.querySelector('.main')?.scrollTop || 0
    }));
    await page.setViewport({ width: 1366, height: 860 });
    assert.ok(
      Math.abs(scrollAfter.winY - scrollBefore.winY) <= 5 &&
      Math.abs(scrollAfter.contentTop - scrollBefore.contentTop) <= 5 &&
      Math.abs(scrollAfter.mainTop - scrollBefore.mainTop) <= 5,
      `D81: scroll não pode saltar ao selecionar/desmarcar (antes=${JSON.stringify(scrollBefore)}, depois=${JSON.stringify(scrollAfter)})`
    );
    assert.ok(scrollBefore.winY > 0 || scrollBefore.contentTop > 0 || scrollBefore.mainTop > 0, `D81: teste deve partir de scroll > 0 (antes=${JSON.stringify(scrollBefore)})`);
    console.log(`✓ [D81] 10 cliques de seleção/desmarcação mantiveram scroll intacto (content=${scrollBefore.contentTop}->${scrollAfter.contentTop}, win=${scrollBefore.winY}->${scrollAfter.winY}).`);

    // D82 erro explícito + retry + D80 limpa seleção ao buscar aluno + Parte C na Agenda
    failNextStudentProfile = true;
    await page.type('#calV9SearchInput', 'Maria');
    await new Promise((r) => setTimeout(r, 150));
    await page.click('.cc-search-item');
    await new Promise((r) => setTimeout(r, 350));
    const errBannerVisible = await page.evaluate(() => !!document.querySelector('[data-action="calV9RetryStudentProfile"]'));
    assert.equal(errBannerVisible, true, 'D82: falha ao carregar perfil do aluno deve mostrar banner com "Tentar de novo"');
    await page.click('[data-action="calV9RetryStudentProfile"]');
    await new Promise((r) => setTimeout(r, 350));
    const postRetryState = await page.evaluate((nextYrDate) => {
      const st = window.calendarV9.getState();
      const selectedCount = st.selectedDates.size;
      const yearCards = document.querySelectorAll('.cc-cc-month-card').length;
      const hasNextYearCell = !!document.querySelector(`[data-student-cal-date="${nextYrDate}"]`);
      const hasHeader = !!document.querySelector('.cc-student-cal-header');
      return { selectedCount, yearCards, hasNextYearCell, hasHeader };
    }, dNextYear);
    assert.equal(postRetryState.selectedCount, 0, 'D80: entrar em modo aluno deve ter 0 dias pré-selecionados');
    assert.equal(postRetryState.yearCards, 12, 'C.3: visão anual do aluno deve renderizar 12 mini-meses');
    assert.equal(postRetryState.hasNextYearCell, true, 'D82: visão anual deve incluir aulas de 2027/próximo ano');
    assert.equal(postRetryState.hasHeader, true, 'C.5: cabeçalho unificado deve estar presente');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v895_parte_c_ano_aluno_agenda.png'), fullPage: false });
    console.log('✓ [D80+D82+C.3+C.5] Erro explícito + retry funcionou; 0 dias pré-selecionados; 12 mini-meses cobrindo 2026+2027; cabeçalho unificado.');

    // Parte C.1: Clicar em dia livre dentro da vigência -> barra flutuante; clicar fora -> fecha; dia com aula -> Cancelar/Reagendar habilitados
    const dFreeValid = addDaysIso(todayIso, 3);
    await page.evaluate((dt) => document.querySelector(`[data-student-cal-date="${dt}"]`)?.click(), dFreeValid);
    await new Promise((r) => setTimeout(r, 120));
    const barFree = await page.evaluate(() => ({
      exists: !!document.getElementById('ccStudentActionBar'),
      text: document.getElementById('ccStudentActionBar')?.textContent || '',
      schedDisabled: document.querySelector('[data-action="calV9BarSchedule"]')?.disabled,
      pauseDisabled: document.querySelector('[data-action="calV9BarPause"]')?.disabled,
      cancelDisabled: document.querySelector('[data-action="calV9BarCancel"]')?.disabled,
      hasBlockBtn: !!(document.getElementById('ccStudentActionBar')?.textContent || '').includes('Bloquear')
    }));
    assert.equal(barFree.exists, true, 'C.1: barra flutuante deve abrir ao clicar em dia livre');
    assert.equal(barFree.schedDisabled, false, 'C.1: Agendar aula deve estar habilitado em dia livre na vigência');
    assert.equal(barFree.pauseDisabled, false, 'C.1: Adicionar pausa deve estar habilitado');
    assert.equal(barFree.cancelDisabled, true, 'C.1: Cancelar deve estar desabilitado em dia sem aula');
    assert.equal(barFree.hasBlockBtn, false, 'D88: modo aluno NUNCA deve oferecer "Bloquear"');

    // Dia com aula futura -> Cancelar e Reagendar habilitados
    await page.evaluate((dt) => document.querySelector(`[data-student-cal-date="${dt}"]`)?.click(), dFuture1);
    await new Promise((r) => setTimeout(r, 120));
    const barLesson = await page.evaluate(() => ({
      reschedDisabled: document.querySelector('[data-action="calV9BarReschedule"]')?.disabled,
      cancelDisabled: document.querySelector('[data-action="calV9BarCancel"]')?.disabled
    }));
    assert.equal(barLesson.reschedDisabled, false, 'C.1: Reagendar deve habilitar em dia com aula');
    assert.equal(barLesson.cancelDisabled, false, 'C.1: Cancelar deve habilitar em dia com aula futura');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v895_parte_c_barra_flutuante.png'), fullPage: false });

    // C.2 + D88: Arrastar 5 dias (pointerdown -> pointermove -> pointerup) -> Pausar aluno (5 dias) -> 0 calendar_create_block!
    const dragDates = [1, 2, 3, 4, 5].map((n) => addDaysIso(todayIso, n));
    await page.evaluate((dates) => {
      const startEl = document.querySelector(`[data-student-cal-date="${dates[0]}"]`);
      const endEl = document.querySelector(`[data-student-cal-date="${dates[4]}"]`);
      startEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
      endEl.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }));
    }, dragDates);
    await new Promise((r) => setTimeout(r, 150));
    const dragBarText = await page.evaluate(() => document.getElementById('ccStudentActionBar')?.textContent || '');
    assert.ok(dragBarText.includes('5 dias'), `C.2: arrastar 5 dias deve mostrar "5 dias", obteve "${dragBarText}"`);
    assert.ok(dragBarText.includes('Pausar aluno (5 dias)'), 'D88/C.2: botão deve ser "Pausar aluno (5 dias)"');
    const blocksBefore = createdBlocks.length;
    await page.click('[data-action="calV9BarPause"]');
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(await page.$('#ccBatchStudentPauseForm'), 'C.2: modal de prévia de pausa em lote deve abrir');
    await page.click('#ccBatchStudentPauseForm button[type="submit"]');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(createdBlocks.length, blocksBefore, 'D88: pausar aluno em lote NUNCA pode chamar calendar_create_block');
    assert.ok(createdPauses.length >= 1, 'C.2: pausa do aluno deve ser criada via calendar_create_student_pause');
    console.log('✓ [C.1+C.2+D88] Barra flutuante, drag 5 dias, prévia e criação de pausa do aluno com 0 chamadas a calendar_create_block.');

    // D83 modo aluno Semana: não repete o nome do aluno
    await page.evaluate(async (dt) => {
      await window.calendarV9.setDate(dt);
      await window.calendarV9.setMode('week');
    }, dFuture1);
    await new Promise((r) => setTimeout(r, 250));
    const studentWeekCard = await page.evaluate(() => document.querySelector('.cc-week-col .cc-card strong')?.textContent || '');
    assert.ok(studentWeekCard.length > 0 && !studentWeekCard.includes('Maria'), `D83: em modo aluno, cartão da Semana não deve repetir nome do aluno (obteve "${studentWeekCard}")`);
    console.log(`✓ [D83-Aluno] Cartão da Semana em modo aluno sem nome repetido: "${studentWeekCard.trim()}".`);

    // D92 (PARTE B): Página do Perfil do Aluno em ABAS (Admin: 4 abas) + URL #/aluno/<id>?aba=
    await page.evaluate(() => document.querySelector('[data-action="calV9OpenFullProfile"]')?.click());
    await page.waitForSelector('.cal-profile-tab', { timeout: 6000 }).catch(() => {});
    const adminTabs = await page.evaluate(() => ({
      tabs: [...document.querySelectorAll('.cal-profile-tab')].map((b) => b.dataset.tab),
      hash: window.location.hash,
      accordions: document.querySelectorAll('.cal-profile-accordion').length,
      bodySnippet: (document.querySelector('#pageContent')?.innerText || document.body.innerText).slice(0, 240)
    }));
    assert.deepEqual(adminTabs.tabs, ['sobre', 'contratos', 'calendario', 'reports'], `D92: admin deve ver 4 abas, obteve ${JSON.stringify(adminTabs)}`);
    assert.equal(adminTabs.accordions, 0, 'D92: acordeões antigos devem ser substituídos pelas abas');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v895_d92_perfil_aba_sobre.png'), fullPage: false });

    // Trocar para aba Contratos -> URL atualiza
    await page.click('.cal-profile-tab[data-tab="contratos"]');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok((await page.evaluate(() => window.location.hash)).includes('aba=contratos'), 'D92: URL deve incluir ?aba=contratos');

    // Trocar para aba Calendário -> Ano estilo Class Calendar
    await page.click('.cal-profile-tab[data-tab="calendario"]');
    await new Promise((r) => setTimeout(r, 250));
    assert.ok((await page.evaluate(() => window.location.hash)).includes('aba=calendario'), 'D92: URL deve incluir ?aba=calendario');
    assert.equal(await page.evaluate(() => document.querySelectorAll('.cc-cc-month-card').length), 12, 'Parte C no Perfil: 12 mini-meses');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v895_d92_perfil_aba_calendario.png'), fullPage: false });

    // D85 + D93: Aba Class Report -> filtros, subaba Lição de casa, e clique na linha abre gaveta!
    await page.click('.cal-profile-tab[data-tab="reports"]');
    await new Promise((r) => setTimeout(r, 250));
    assert.ok((await page.evaluate(() => window.location.hash)).includes('aba=reports'), 'D92: URL deve incluir ?aba=reports');
    const d93Checks = await page.evaluate(() => ({
      periodHasAction: document.getElementById('ccReportsPeriodFilter')?.hasAttribute('data-action'),
      hwHasAction: document.getElementById('ccReportsHomeworkFilter')?.hasAttribute('data-action'),
      unrecHasAction: document.getElementById('ccReportsUnrecordedFilter')?.hasAttribute('data-action')
    }));
    assert.equal(d93Checks.periodHasAction, false, 'D93: #ccReportsPeriodFilter sem data-action');
    assert.equal(d93Checks.hwHasAction, false, 'D93: #ccReportsHomeworkFilter sem data-action');
    assert.equal(d93Checks.unrecHasAction, false, 'D93: #ccReportsUnrecordedFilter sem data-action');
    await page.select('#ccReportsPeriodFilter', '90d');
    await new Promise((r) => setTimeout(r, 150));
    await page.click('[data-action="ccToggleSortDir"]');
    await new Promise((r) => setTimeout(r, 150));
    await page.click('[data-action="ccOpenReportRow"]');
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(await page.$('#ccReportDrawerWrap'), 'D85: clicar na linha do Class Report no perfil deve abrir a gaveta');
    await page.click('#ccReportDrawerWrap [data-action="ccCloseReportDrawer"]');
    await new Promise((r) => setTimeout(r, 150));
    // Subaba Lição de casa
    await page.click('[data-action="calProfileReportSubtab"][data-subtab="homework"]');
    await new Promise((r) => setTimeout(r, 150));
    assert.ok((await page.evaluate(() => document.body.textContent)).includes('Exercícios pág. 42'), 'D92: subaba Lição de casa deve exibir tarefas');

    // D93 no Portal do Aluno: interruptor #splShowLessonCount sem data-action, altera via change
    await page.click('[data-action="calOpenStudentPortalModal"]');
    await new Promise((r) => setTimeout(r, 250));
    const splHasAction = await page.evaluate(() => document.getElementById('splShowLessonCount')?.hasAttribute('data-action'));
    assert.equal(splHasAction, false, 'D93: #splShowLessonCount sem data-action');
    await page.click('#splShowLessonCount');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(portalShowCount, false, 'D93: alterar #splShowLessonCount deve invocar student_portal_link_set_options');
    await page.click('#modal [data-action="close"]');
    console.log('✓ [D85+D92+D93] Perfil com 4 abas, URL ?aba=, filtros/ordenar/gaveta do Class Report e Portal switch OK.');

    // Dark theme + Mobile 390px screenshots
    await page.click('.cal-profile-tab[data-tab="calendario"]');
    await new Promise((r) => setTimeout(r, 200));
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await new Promise((r) => setTimeout(r, 150));
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v895_dark_calendario_aluno.png'), fullPage: false });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await page.setViewport({ width: 390, height: 844 });
    await new Promise((r) => setTimeout(r, 150));
    await page.evaluate((dt) => document.querySelector(`[data-student-cal-date="${dt}"]`)?.click(), dFreeValid);
    await new Promise((r) => setTimeout(r, 150));
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v895_mobile_390_aluno.png'), fullPage: false });
    await page.close();

    // ------------------------------------------------------------------------
    // TEACHER FLOW: D92 garante que aba Contratos é OCULTA para professor!
    // ------------------------------------------------------------------------
    const { page: tPage, consoleErrors: tErrors } = await buildPage('teacher', { width: 1280, height: 800 });
    await tPage.evaluate(async (sid) => {
      await window.calendarV9.setStudentMode(sid);
    }, ST1_ID);
    await new Promise((r) => setTimeout(r, 300));
    await tPage.click('[data-action="calV9OpenFullProfile"]');
    await new Promise((r) => setTimeout(r, 350));
    const teacherTabs = await tPage.evaluate(() => [...document.querySelectorAll('.cal-profile-tab')].map((b) => b.dataset.tab));
    assert.deepEqual(teacherTabs, ['sobre', 'calendario', 'reports'], `D92-Prof: professor NÃO pode ver aba Contratos, obteve ${JSON.stringify(teacherTabs)}`);
    await tPage.close();
    console.log('✓ [D92-Professor] Professor vê apenas 3 abas (Sobre, Calendário, Class Report); aba Contratos oculta.');

    assert.equal(consoleErrors.length, 0, `Erros JS no Admin E2E: ${consoleErrors.join('; ')}`);
    assert.equal(tErrors.length, 0, `Erros JS no Professor E2E: ${tErrors.join('; ')}`);
    console.log(`✓ [E2E] Zero erros JS! Total de RPCs simuladas localmente: ${rpcLog.length}.`);
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
}

(async () => {
  await runPostgresTests();
  await runBrowserE2E();
  console.log('\n✅ TODOS OS TESTES ISOLADOS v8.9.5 PASSARAM COM 0 ERROS E 0 RESÍDUOS!');
})().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES ISOLADOS v8.9.5:', err);
  process.exit(1);
});
