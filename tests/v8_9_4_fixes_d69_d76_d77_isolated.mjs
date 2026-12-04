// Testes isolados (PostgreSQL 15 local em Docker + Chrome headless com Supabase 100% simulado localmente)
// para D69, D76 e D77 (preservando D74 e D75).
// ZERO chamadas ao projeto/escola de produção, ZERO e-mails ou IDs reais.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import { createCalendar } from '../js/calendar-v6.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_CONTAINER = process.env.TEST_PG_CONTAINER || 'campanella_isolated_pg';
const PG_DB = process.env.TEST_PG_DB || 'campanella_test';
const MIGRATION_49 = fs.readFileSync(path.join(ROOT_DIR, 'sql/49_upgrade_v893_fixes_d74_d75.sql'), 'utf8');
const MIGRATION_50 = fs.readFileSync(path.join(ROOT_DIR, 'sql/50_upgrade_v894_fix_d76_cancel_end_date.sql'), 'utf8');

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
// PARTE 1 — BANCO ISOLADO (PostgreSQL Docker local) — D76, D75, D74 e schema D69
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
        OR EXISTS(
          SELECT 1 FROM public.school_members m
          WHERE m.school_id = s.id AND m.user_id = auth.uid() AND m.role = 'admin'
        )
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
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $fn$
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
  IF EXISTS(SELECT 1 FROM public.crm_appointments a WHERE a.school_id = p_school AND a.teacher_id = p_teacher
    AND a.state = 'scheduled'
    AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date = p_day
    AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time < (p_time + p_minutes * interval '1 minute')::time
    AND ((a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time + coalesce(a.duration_minutes,30) * interval '1 minute')::time > p_time) THEN RETURN false; END IF;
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
  IF p_count IS NULL OR p_count NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Quantidade de aulas invalida (1 a 500)';
  END IF;
  WHILE n < p_count AND attempts < 2192 LOOP
    FOR sl IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
      WHERE id = ANY(p_slots) AND weekday = EXTRACT(DOW FROM d) AND active AND slot_date IS NULL ORDER BY start_time
    LOOP
      IF public.calendar_slot_available(p_school, p_teacher, d, sl.start_time, sl.duration_minutes, NULL) THEN
        chosen := chosen || jsonb_build_array(jsonb_build_object(
          'date', d, 'time', to_char(sl.start_time, 'HH24:MI'), 'duration', sl.duration_minutes, 'slot_id', sl.id
        ));
        n := n + 1;
        last_date := d;
        EXIT WHEN n = p_count;
      END IF;
    END LOOP;
    d := d + 1;
    attempts := attempts + 1;
  END LOOP;
  IF n < p_count THEN
    RAISE EXCEPTION 'Nao existem horarios livres suficientes no intervalo de calculo. Verifique ferias, grade e outros alunos.';
  END IF;
  RETURN jsonb_build_object('lessons', chosen, 'end_date', last_date, 'total', n);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.calendar_skip_lesson(p_lesson uuid, p_note text DEFAULT NULL::text, p_dry_run boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  l public.calendar_lessons%ROWTYPE;
  c public.contracts%ROWTYPE;
  target_slots uuid[];
  last_contract_date date;
  start_search date;
  forecast jsonb;
  new_row jsonb;
  new_date date;
  new_time time;
  new_duration int;
  new_slot_id uuid;
  old_date_val date;
  old_time_val time;
  note_val text;
  current_day date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  SELECT * INTO l FROM public.calendar_lessons WHERE id = p_lesson FOR UPDATE;
  IF NOT FOUND OR NOT public.calendar_can_manage(l.school_id, l.teacher_id) THEN
    RAISE EXCEPTION 'Aula indisponivel';
  END IF;
  IF l.status NOT IN ('scheduled', 'needs_reschedule', 'reserved') THEN
    RAISE EXCEPTION 'Esta aula ja foi concluida ou cancelada';
  END IF;
  SELECT * INTO c FROM public.contracts WHERE id = l.contract_id AND school_id = l.school_id;
  IF NOT FOUND OR c.status NOT IN ('signed', 'draft', 'sent', 'pre_enrolled', 'ready_manual') THEN
    RAISE EXCEPTION 'Contrato encerrado';
  END IF;
  IF c.status <> 'signed' AND NOT public.is_school_admin(l.school_id) THEN
    RAISE EXCEPTION 'Pre-reservas so podem ser alteradas pela administracao';
  END IF;
  PERFORM public.calendar_expire_reservations(l.teacher_id);

  IF c.student_id IS NOT NULL THEN
    SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_slots sl
      JOIN public.students st ON st.id = c.student_id AND st.school_id = l.school_id
     WHERE sl.school_id = l.school_id AND sl.teacher_id = l.teacher_id
       AND sl.active AND sl.slot_date IS NULL AND sl.id = ANY(coalesce(st.calendar_slot_ids, '{}'::uuid[]));
  END IF;
  IF coalesce(cardinality(target_slots), 0) = 0 THEN
    SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_slots sl
     WHERE sl.school_id = l.school_id AND sl.teacher_id = l.teacher_id
       AND sl.active AND sl.slot_date IS NULL
       AND sl.id IN (SELECT (jsonb_array_elements_text(coalesce(c.terms->'calendar_v6'->'slot_ids', '[]'::jsonb)))::uuid);
  END IF;
  IF coalesce(cardinality(target_slots), 0) = 0 AND l.slot_id IS NOT NULL THEN
    SELECT coalesce(array_agg(sl.id), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_slots sl
     WHERE sl.id = l.slot_id AND sl.school_id = l.school_id AND sl.teacher_id = l.teacher_id
       AND sl.active AND sl.slot_date IS NULL;
  END IF;
  IF coalesce(cardinality(target_slots), 0) = 0 THEN
    RAISE EXCEPTION 'Nao foi possivel identificar o horario semanal fixo do aluno para adicionar a aula ao final.';
  END IF;

  SELECT max(coalesce(l2.scheduled_date, l2.original_date)) INTO last_contract_date
    FROM public.calendar_lessons l2
   WHERE l2.school_id = l.school_id AND l2.contract_id = l.contract_id
     AND l2.id <> l.id AND l2.status IN ('scheduled', 'reserved', 'completed', 'absent_consumed');

  old_date_val := coalesce(l.scheduled_date, l.original_date);
  old_time_val := coalesce(l.start_time, l.original_time);
  start_search := greatest(coalesce(last_contract_date, current_day), coalesce(old_date_val, current_day) + 1, current_day);

  forecast := public.calendar_preview(l.school_id, l.teacher_id, start_search, 1, target_slots);
  new_row := forecast->'lessons'->0;
  IF new_row IS NULL THEN
    RAISE EXCEPTION 'Nao foi possivel encontrar uma nova data disponivel no final do cronograma.';
  END IF;

  new_date := (new_row->>'date')::date;
  new_time := (new_row->>'time')::time;
  new_duration := (new_row->>'duration')::int;
  new_slot_id := (new_row->>'slot_id')::uuid;

  IF NOT p_dry_run THEN
    note_val := coalesce(nullif(left(btrim(coalesce(p_note, '')), 300), ''), 'Data pulada — aula adicionada ao final do cronograma');
    INSERT INTO public.calendar_lesson_history(school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note)
    VALUES(l.school_id, l.id, auth.uid(), 'skipped_to_end', old_date_val, old_time_val, new_date, new_time, note_val);

    UPDATE public.calendar_lessons
       SET scheduled_date = new_date, start_time = new_time, duration_minutes = new_duration,
           slot_id = new_slot_id, manual_override = false,
           status = CASE WHEN c.status = 'signed' THEN 'scheduled' ELSE 'reserved' END,
           reservation_expires_at = CASE WHEN c.status = 'signed' THEN NULL ELSE now() + interval '14 days' END,
           updated_at = now()
     WHERE id = l.id;
  END IF;

  RETURN jsonb_build_object(
    'lesson_id', l.id, 'old_date', old_date_val, 'old_time', to_char(old_time_val, 'HH24:MI'),
    'new_date', new_date, 'new_time', to_char(new_time, 'HH24:MI'),
    'duration', new_duration, 'slot_id', new_slot_id, 'dry_run', p_dry_run
  );
END;
$fn$;
`;

psql(bootstrapSql);
psql(MIGRATION_49);
psql(MIGRATION_50);
psql(MIGRATION_50); // idempotência 2x
console.log('✓ Schema isolado criado e sql/49 + sql/50 aplicadas (sql/50 2x idempotente).');

const defCancel = psql(`SELECT pg_get_functiondef('public.calendar_cancel_lesson(uuid,text)'::regprocedure);`);
assert.ok(!defCancel.includes('allow_addendum'), 'D76: calendar_cancel_lesson não pode chamar allow_addendum');
assert.ok(!/UPDATE\s+public\.contracts/i.test(defCancel), 'D76: calendar_cancel_lesson não pode atualizar contracts');
assert.ok(!/EXCEPTION\s+WHEN\s+OTHERS/i.test(defCancel), 'D75: calendar_cancel_lesson não pode usar EXCEPTION WHEN OTHERS');
assert.ok(/EXCEPTION\s+WHEN\s+raise_exception/i.test(defCancel), 'D75: calendar_cancel_lesson deve preservar EXCEPTION WHEN raise_exception');

const aclCancel = psql(`SELECT proacl::text FROM pg_proc WHERE oid = 'public.calendar_cancel_lesson(uuid,text)'::regprocedure;`);
assert.ok(!aclCancel.includes('anon=') && !/[{,]=X\//.test(aclCancel), `ACL inválida: ${aclCancel}`);
console.log(`✓ [CATÁLOGO D76/D75] Definição e grants validados (acl=${aclCancel}).`);

const ids = {};
try {
  const seedRaw = psql(`
    WITH
      u_admin AS (INSERT INTO auth.users(email) VALUES ('teste.dev.admin@example.invalid') RETURNING id),
      u_prof  AS (INSERT INTO auth.users(email) VALUES ('teste.dev.prof@example.invalid') RETURNING id),
      u_other AS (INSERT INTO auth.users(email) VALUES ('teste.dev.other@example.invalid') RETURNING id),
      sch AS (INSERT INTO public.schools(name, admin_user_id) SELECT 'TESTE DEV Escola D76', id FROM u_admin RETURNING id),
      lic AS (INSERT INTO public.school_licenses(school_id, expires_on) SELECT id, '2099-12-31'::date FROM sch RETURNING id),
      t1 AS (INSERT INTO public.teachers(school_id, name, email, active) SELECT id, 'TESTE DEV Prof Com Acesso', 'teste.dev.prof@example.invalid', true FROM sch RETURNING id),
      t2 AS (INSERT INTO public.teachers(school_id, name, email, active) SELECT id, 'TESTE DEV Prof Sem Acesso', 'teste.dev.prof2@example.invalid', true FROM sch RETURNING id),
      tu AS (INSERT INTO public.calendar_teacher_users(school_id, teacher_id, user_id) SELECT sch.id, t1.id, u_prof.id FROM sch, t1, u_prof RETURNING teacher_id),
      sl1 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT sch.id, t1.id, 1, '09:00', 60, true FROM sch, t1 RETURNING id),
      sl2 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT sch.id, t2.id, 2, '10:00', 60, true FROM sch, t2 RETURNING id),
      st1 AS (INSERT INTO public.students(school_id, full_name, email, calendar_teacher_id, calendar_slot_ids) SELECT sch.id, 'TESTE DEV Aluno Vigencia Folgada', 'teste.dev.st1@example.invalid', t1.id, ARRAY[sl1.id] FROM sch, t1, sl1 RETURNING id),
      st2 AS (INSERT INTO public.students(school_id, full_name, email, calendar_teacher_id, calendar_slot_ids) SELECT sch.id, 'TESTE DEV Aluno Fim Proximo', 'teste.dev.st2@example.invalid', t2.id, ARRAY[sl2.id] FROM sch, t2, sl2 RETURNING id),
      -- Contrato 1: end_date folgado (2027-03-29), aulas em 2026-12-21 e 2026-12-28 -> skip empurra para 2027-01-04 (<= 2027-03-29)
      c_fit AS (INSERT INTO public.contracts(school_id, student_id, kind, status, enrollment_origin, terms)
        SELECT sch.id, st1.id, 'individual', 'signed', 'ongoing',
               jsonb_build_object('enrollment_mode','package','start_date','2026-10-01','end_date','2027-03-29','teacher_id',t1.id)
        FROM sch, st1, t1 RETURNING id),
      -- Contrato 2: end_date apertado (2026-12-23), aula em 2026-12-22 (terça) -> próxima terça 2026-12-29 > 2026-12-23!
      c_tight AS (INSERT INTO public.contracts(school_id, student_id, kind, status, enrollment_origin, terms)
        SELECT sch.id, st2.id, 'individual', 'signed', 'package',
               jsonb_build_object('enrollment_mode','package','start_date','2026-11-01','end_date','2026-12-23','teacher_id',t2.id)
        FROM sch, st2, t2 RETURNING id),
      -- Contrato 3: fechado (força erro real D75)
      c_closed AS (INSERT INTO public.contracts(school_id, student_id, kind, status, terms)
        SELECT sch.id, st1.id, 'individual', 'closed', jsonb_build_object('enrollment_mode','package','end_date','2027-03-29','teacher_id',t1.id)
        FROM sch, st1, t1 RETURNING id),
      -- Contrato 4: recorrência
      c_rec AS (INSERT INTO public.contracts(school_id, student_id, kind, status, terms)
        SELECT sch.id, st1.id, 'individual', 'signed', jsonb_build_object('enrollment_mode','recurrence','end_date','2027-03-29','teacher_id',t1.id)
        FROM sch, st1, t1 RETURNING id),
      l_fit_1 AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_fit.id, t1.id, sl1.id, 1, '2026-12-21', '09:00', '2026-12-21', '09:00', 'scheduled' FROM sch, c_fit, t1, sl1 RETURNING id),
      l_fit_2 AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_fit.id, t1.id, sl1.id, 2, '2026-12-28', '09:00', '2026-12-28', '09:00', 'scheduled' FROM sch, c_fit, t1, sl1 RETURNING id),
      l_tight_1 AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_tight.id, t2.id, sl2.id, 1, '2026-12-22', '10:00', '2026-12-22', '10:00', 'scheduled' FROM sch, c_tight, t2, sl2 RETURNING id),
      l_closed AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_closed.id, t1.id, sl1.id, 1, '2027-01-11', '09:00', '2027-01-11', '09:00', 'scheduled' FROM sch, c_closed, t1, sl1 RETURNING id),
      l_rec AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_rec.id, t1.id, sl1.id, 1, '2027-01-18', '09:00', '2027-01-18', '09:00', 'scheduled' FROM sch, c_rec, t1, sl1 RETURNING id),
      l_past AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_fit.id, t1.id, sl1.id, 3, '2026-01-12', '09:00', '2026-01-12', '09:00', 'scheduled' FROM sch, c_fit, t1, sl1 RETURNING id),
      l_abs AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status)
        SELECT sch.id, c_fit.id, t1.id, sl1.id, 4, '2026-02-02', '09:00', '2026-02-02', '09:00', 'absent_consumed' FROM sch, c_fit, t1, sl1 RETURNING id)
    SELECT jsonb_build_object(
      'u_admin', u_admin.id, 'u_prof', u_prof.id, 'u_other', u_other.id,
      'sch', sch.id, 't1', t1.id, 't2', t2.id, 'st1', st1.id, 'st2', st2.id,
      'c_fit', c_fit.id, 'c_tight', c_tight.id,
      'l_fit_1', l_fit_1.id, 'l_tight_1', l_tight_1.id,
      'l_closed', l_closed.id, 'l_rec', l_rec.id, 'l_past', l_past.id, 'l_abs', l_abs.id
    )
    FROM u_admin, u_prof, u_other, sch, t1, t2, st1, st2, c_fit, c_tight, l_fit_1, l_tight_1, l_closed, l_rec, l_past, l_abs;
  `);
  Object.assign(ids, JSON.parse(seedRaw));

  // D69 SQL schema check: contracts.start_date NÃO existe, mas terms->>'start_date' funciona!
  const errCol = psql(`SELECT id FROM public.contracts WHERE start_date = '2026-10-01';`, { expectError: true });
  assert.ok(/column "start_date" does not exist/i.test(errCol), `Esperava erro de coluna inexistente: ${errCol}`);
  const foundJsonFilter = psql(`
    SELECT id FROM public.contracts
    WHERE school_id = '${ids.sch}' AND student_id = '${ids.st1}'
      AND enrollment_origin = 'ongoing'
      AND terms->>'start_date' = '2026-10-01'
      AND created_at >= now() - interval '2 minutes'
    ORDER BY created_at DESC LIMIT 1;
  `);
  assert.equal(foundJsonFilter, ids.c_fit, 'Filtro terms->>start_date deve localizar o contrato ongoing');
  console.log('✓ [D69-SQL] Coluna start_date confirmada inexistente; filtro terms->>start_date + enrollment_origin localizou o contrato.');

  // D76.1: Pacote com nova data <= end_date -> empurra e NÃO altera end_date!
  const resFit = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_cancel_lesson('${ids.l_fit_1}', 'TESTE DEV cabe na vigencia');`),
    { user: 'authenticator' }
  ));
  assert.equal(resFit.success, true);
  assert.equal(resFit.action, 'pushed_to_end');
  assert.equal(resFit.new_date, '2027-01-04');
  const fitEndAfter = psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id = '${ids.c_fit}';`);
  assert.equal(fitEndAfter, '2027-03-29', 'end_date não pode mudar quando nova data cabe na vigência');

  // D76.2: Pacote cuja próxima vaga (2026-12-29) > end_date (2026-12-23) -> NÃO altera end_date, fica needs_reschedule, sem skipped_to_end!
  const resTight = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_cancel_lesson('${ids.l_tight_1}', 'TESTE DEV passaria do fim');`),
    { user: 'authenticator' }
  ));
  assert.equal(resTight.success, true);
  assert.equal(resTight.action, 'needs_reschedule');
  const tightEndAfter = psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id = '${ids.c_tight}';`);
  assert.equal(tightEndAfter, '2026-12-23', 'D76: end_date do contrato NUNCA pode ser estendido ao cancelar aula de pacote');
  const tightLessonAfter = JSON.parse(psql(`SELECT jsonb_build_object('status', status, 'date', scheduled_date, 'time', start_time) FROM public.calendar_lessons WHERE id = '${ids.l_tight_1}';`));
  assert.equal(tightLessonAfter.status, 'needs_reschedule');
  assert.equal(tightLessonAfter.date, null);
  assert.equal(tightLessonAfter.time, null);
  const tightHistEvents = psql(`SELECT string_agg(event, ',' ORDER BY created_at) FROM public.calendar_lesson_history WHERE lesson_id = '${ids.l_tight_1}';`);
  assert.equal(tightHistEvents, 'cancelled_pending_reschedule', `Não deve registrar skipped_to_end quando excede end_date, obteve: ${tightHistEvents}`);
  const tightPkgCount = Number(psql(`SELECT count(*) FROM public.calendar_lessons WHERE contract_id = '${ids.c_tight}' AND status <> 'cancelled';`));
  assert.equal(tightPkgCount, 1, 'Saldo da aula no pacote deve ser preservado');

  // D75 preservado: erro real ('Contrato encerrado') ainda propaga sem alterar aula!
  const errClosed = psql(
    asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_cancel_lesson('${ids.l_closed}', 'TESTE DEV D75');`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(errClosed.includes('Contrato encerrado'));
  const closedStatus = psql(`SELECT status FROM public.calendar_lessons WHERE id = '${ids.l_closed}';`);
  assert.equal(closedStatus, 'scheduled', 'D75: erro real não pode virar needs_reschedule');

  // D51 preservado: recorrência, aula passada e absent_consumed
  const resRec = JSON.parse(psql(asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_cancel_lesson('${ids.l_rec}');`), { user: 'authenticator' }));
  assert.equal(resRec.action, 'cancelled');
  const errPast = psql(asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_cancel_lesson('${ids.l_past}');`), { user: 'authenticator', expectError: true });
  assert.ok(errPast.includes('aula passada'));
  const errAbs = psql(asRoleSQL('authenticated', ids.u_admin, `SELECT public.calendar_cancel_lesson('${ids.l_abs}');`), { user: 'authenticator', expectError: true });
  assert.ok(errAbs.includes('falta contabilizada'));

  // D74 preservado: calendar_year_summary ainda nega anon e usuário sem vínculo
  const errYearAnon = psql(asRoleSQL('anon', null, `SELECT public.calendar_year_summary('${ids.sch}', 2026);`), { user: 'authenticator', expectError: true });
  assert.ok(/permission denied/i.test(errYearAnon));
  const errYearOther = psql(asRoleSQL('authenticated', ids.u_other, `SELECT public.calendar_year_summary('${ids.sch}', 2026);`), { user: 'authenticator', expectError: true });
  assert.ok(errYearOther.includes('Sem acesso a esta escola'));
  console.log(`✓ [D76-RPC] fit<=endDate: pushed_to_end(2027-01-04, end_date=${fitEndAfter}); overEndDate: needs_reschedule(end_date=${tightEndAfter}, hist=${tightHistEvents}, saldo=${tightPkgCount}); D75/D74/D51 preservados!`);

  // ============================================================================
  // PARTE 2 — D76 UI (copy de toast) e D77 UI (hasAccess Revogar vs Convidar)
  // ============================================================================
  globalThis.window = {
    campanellaConfirm: async () => true,
    location: { hash: '#/agenda', pathname: '/', search: '' },
    innerWidth: 1280
  };
  globalThis.localStorage = {
    _m: new Map(),
    getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
    setItem(k, v) { this._m.set(k, String(v)); },
    removeItem(k) { this._m.delete(k); }
  };

  const toasts = [];
  let cancelMode = 'needs_reschedule';
  const cal = createCalendar({
    sb: {
      async rpc(fn) {
        if (fn === 'calendar_overview') {
          return {
            data: {
              teachers: [
                { id: ids.t1, name: 'TESTE DEV Prof Com Acesso', active: true },
                { id: ids.t2, name: 'TESTE DEV Prof Sem Acesso', active: true }
              ],
              teacher_access: [{ teacher_id: ids.t1, user_id: ids.u_prof }],
              adopted_ids: [],
              lessons: [], blocks: [], slots: [], students: [], interviews: [],
              admin: true
            },
            error: null
          };
        }
        if (fn === 'calendar_weekly_roster' || fn === 'calendar_list_student_pauses') return { data: [], error: null };
        if (fn === 'calendar_cancel_lesson') {
          if (cancelMode === 'error') return { data: null, error: { message: 'Contrato encerrado' } };
          if (cancelMode === 'pushed_to_end') return { data: { success: true, action: 'pushed_to_end', new_date: '2027-01-04' }, error: null };
          return { data: { success: true, action: 'needs_reschedule' }, error: null };
        }
        return { data: null, error: null };
      }
    },
    ui: { schoolId: ids.sch, role: 'admin', page: 'teachers' },
    db: { teachers: [], students: [], contracts: [], leads: [] },
    safe: (x) => String(x ?? ''),
    dateBR: (d) => d,
    today: () => '2026-12-03',
    showModal: () => {},
    closeModal: () => {},
    toast: (m) => toasts.push(m),
    render: () => {},
    refresh: async () => {},
    lookup: () => null,
    navIcon: () => ''
  });
  await cal.load();
  // D77: hasAccess distingue professor com acesso de professor sem acesso
  assert.equal(cal.hasAccess(ids.t1), true, 'D77: professor em teacher_access deve ter hasAccess=true');
  assert.equal(cal.hasAccess(ids.t2), false, 'D77: professor fora de teacher_access deve ter hasAccess=false');
  console.log('✓ [D77-UI] hasAccess(Prof Com Acesso)=true, hasAccess(Prof Sem Acesso)=false.');

  // D76-UI: toasts verdadeiros + D75 sem toast no erro
  await cal.action('calCancelLesson', { dataset: { id: ids.l_tight_1 } });
  assert.ok(toasts[0].includes('dentro da vigência'), `Toast needs_reschedule inesperado: ${toasts[0]}`);
  cancelMode = 'pushed_to_end';
  await cal.action('calCancelLesson', { dataset: { id: ids.l_fit_1 } });
  assert.ok(toasts[1].includes('dentro da vigência'), `Toast pushed_to_end inesperado: ${toasts[1]}`);
  cancelMode = 'error';
  let errThrown = false;
  try { await cal.action('calCancelLesson', { dataset: { id: ids.l_closed } }); } catch (_) { errThrown = true; }
  assert.equal(errThrown, true);
  assert.equal(toasts.length, 2, 'Erro não pode gerar toast de sucesso');
  console.log('✓ [D76-UI] Toasts de cancelamento alinhados à vigência e D75 preservado.');

  // ============================================================================
  // PARTE 3 — D69 E2E REAL COM js/app.js EM CHROME HEADLESS (Supabase 100% simulado)
  // ============================================================================
  const appSource = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
  assert.ok(!appSource.includes(".eq('start_date'"), 'D69: js/app.js não pode mais filtrar coluna contracts.start_date');
  assert.ok(!appSource.includes('contractPayload.start_date'), 'D69: js/app.js não pode mais ler contractPayload.start_date');
  assert.ok(appSource.includes(".filter('terms->>start_date','eq',effectiveStartDate)"), 'D69: js/app.js deve filtrar terms->>start_date');

  // Servir arquivos estáticos locais + interceptar TODAS as chamadas *.supabase.co no Chrome!
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
  const server = http.createServer((req, res) => {
    const clean = (req.url || '/').split('?')[0];
    const fp = path.join(ROOT_DIR, clean === '/' ? 'index.html' : clean);
    if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': mime[path.extname(fp)] || 'application/octet-stream' });
    fs.createReadStream(fp).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: '/usr/bin/google-chrome',
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });

    // Estado 100% em memória do mock PostgREST (com validação estrita: rejeita 400 se tentar start_date!)
    const mockContracts = [];
    const mockQueries = [];
    const mockControl = {
      postMode: 'ok',         // 'ok' | 'commit_then_network_fail'
      refreshFail: false,
      idempotencyFail: false,
      studentProfileFail: false
    };
    const synthSchoolId = '11111111-1111-4111-8111-111111111111';
    const synthUserId = '22222222-2222-4222-8222-222222222222';
    const synthTeacherId = '33333333-3333-4333-8333-333333333333';
    const synthTeacher2Id = '33333333-3333-4333-8333-333333333334';
    const synthStudentId = '44444444-4444-4444-8444-444444444444';
    const synthLeadId = '55555555-5555-4555-8555-555555555555';
    const synthSlotId = '66666666-6666-4666-8666-666666666666';
    const synthInterviewId = '77777777-7777-4777-8777-777777777777';
    let postInsertCount = 0;

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (/fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdnjs\.cloudflare\.com/.test(url)) {
        return req.respond({ status: 200, contentType: 'text/css', body: '' });
      }
      // Bloquear qualquer acesso real ao Supabase e responder 100% localmente!
      if (url.includes('.supabase.co/')) {
        const u = new URL(url);
        const method = req.method();
        const corsHeaders = {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': '*',
          'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
          'content-type': 'application/json'
        };
        if (method === 'OPTIONS') return req.respond({ status: 204, headers: corsHeaders, body: '' });

        // Auth endpoints
        if (u.pathname.startsWith('/auth/v1/user')) {
          return req.respond({
            status: 200,
            headers: corsHeaders,
            body: JSON.stringify({ id: synthUserId, email: 'teste.dev.admin@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } })
          });
        }
        if (u.pathname.startsWith('/auth/v1/token')) {
          return req.respond({
            status: 200,
            headers: corsHeaders,
            body: JSON.stringify({
              access_token: 'mock.jwt.token',
              token_type: 'bearer',
              expires_in: 3600,
              refresh_token: 'mock-refresh',
              user: { id: synthUserId, email: 'teste.dev.admin@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } }
            })
          });
        }

        // RPCs
        if (u.pathname.startsWith('/rest/v1/rpc/')) {
          const fn = u.pathname.replace('/rest/v1/rpc/', '');
          if (fn === 'has_active_school_license') {
            return req.respond({ status: 200, headers: corsHeaders, body: 'true' });
          }
          if (fn === 'calendar_my_access' || fn === 'calendar_weekly_roster' || fn === 'calendar_list_student_pauses' || fn === 'student_reports_list') {
            return req.respond({ status: 200, headers: corsHeaders, body: '[]' });
          }
          if (fn === 'school_admin_list') {
            return req.respond({ status: 200, headers: corsHeaders, body: JSON.stringify([{ user_id: synthUserId, email: 'teste.dev.admin@example.invalid', role: 'admin', is_super: true }]) });
          }
          if (fn === 'calendar_overview') {
            return req.respond({
              status: 200,
              headers: corsHeaders,
              body: JSON.stringify({
                teachers: [
                  { id: synthTeacherId, name: 'TESTE DEV Prof Com Acesso', active: true },
                  { id: synthTeacher2Id, name: 'TESTE DEV Prof Sem Acesso', active: true }
                ],
                teacher_access: [{ teacher_id: synthTeacherId, user_id: synthUserId }],
                adopted_ids: [],
                slots: [{ id: synthSlotId, teacher_id: synthTeacherId, weekday: 1, slot_date: null, time: '09:00', duration: 60, active: true }],
                lessons: [], blocks: [], students: [], interviews: [], admin: true
              })
            });
          }
          if (fn === 'calendar_preview') {
            return req.respond({
              status: 200,
              headers: corsHeaders,
              body: JSON.stringify({
                lessons: [{ date: '2026-12-07', time: '09:00', duration: 60, slot_id: synthSlotId }],
                end_date: '2026-12-28', total: 1, fit_count: 1, overflow_count: 0, skipped_dates: []
              })
            });
          }
          if (fn === 'calendar_student_profile') {
            if (mockControl.studentProfileFail) {
              return req.respond({ status: 500, headers: corsHeaders, body: JSON.stringify({ message: 'TESTE DEV falha simulada no perfil' }) });
            }
            return req.respond({
              status: 200,
              headers: corsHeaders,
              body: JSON.stringify({ id: synthStudentId, name: 'TESTE DEV Aluno D69', contracts: [], slot_ids: [synthSlotId] })
            });
          }
          return req.respond({ status: 200, headers: corsHeaders, body: 'null' });
        }

        // REST Tables
        if (u.pathname.startsWith('/rest/v1/')) {
          const tbl = u.pathname.replace('/rest/v1/', '');
          const wantsSingle = String(req.headers()['accept'] || '').includes('application/vnd.pgrst.object+json');
          const sendRows = (rows, status = 200) => {
            if (wantsSingle) {
              return req.respond({ status, headers: corsHeaders, body: JSON.stringify(rows[0] ?? null) });
            }
            return req.respond({ status, headers: corsHeaders, body: JSON.stringify(rows) });
          };
          if (tbl === 'platform_admins') return sendRows([]);
          if (tbl === 'schools') {
            return sendRows([{ id: synthSchoolId, name: 'TESTE DEV Escola Isolada', admin_user_id: synthUserId, deletion_requested_at: null }]);
          }
          if (tbl === 'school_members') {
            return sendRows([{ school_id: synthSchoolId, user_id: synthUserId, role: 'admin' }]);
          }
          if (tbl === 'school_licenses') {
            return sendRows([{ school_id: synthSchoolId, suspended_at: null, expires_on: '2099-12-31', plan: 'pro', active: true }]);
          }
          if (tbl === 'teachers') {
            return sendRows([
              { id: synthTeacherId, school_id: synthSchoolId, name: 'TESTE DEV Prof Com Acesso', email: 'teste.dev.p1@example.invalid', active: true },
              { id: synthTeacher2Id, school_id: synthSchoolId, name: 'TESTE DEV Prof Sem Acesso', email: 'teste.dev.p2@example.invalid', active: true }
            ]);
          }
          if (tbl === 'students') {
            if (mockControl.refreshFail && method === 'GET') {
              return req.respond({ status: 500, headers: corsHeaders, body: JSON.stringify({ message: 'TESTE DEV falha simulada no refresh' }) });
            }
            if (method === 'PATCH') {
              const body = JSON.parse(req.postData() || '{}');
              return sendRows([{ id: synthStudentId, school_id: synthSchoolId, full_name: 'TESTE DEV Aluno D69', lead_id: synthLeadId, ...body }]);
            }
            return sendRows([{ id: synthStudentId, school_id: synthSchoolId, full_name: 'TESTE DEV Aluno D69', email: 'teste.dev.st@example.invalid', phone: '11999990001', lead_id: synthLeadId, active: true, calendar_teacher_id: synthTeacherId, calendar_slot_ids: [synthSlotId] }]);
          }
          if (tbl === 'leads') {
            return sendRows([{ id: synthLeadId, school_id: synthSchoolId, name: 'TESTE DEV Aluno D69', phone: '11999990001', status: 'convertido' }]);
          }
          if (tbl === 'interviews') {
            if (method === 'POST') {
              const body = JSON.parse(req.postData() || '{}');
              return sendRows([{ id: synthInterviewId, ...body }], 201);
            }
            return sendRows([]);
          }
          if (tbl === 'contracts') {
            if (method === 'GET') {
              mockQueries.push(u.search);
              // Validação estrita PostgREST: coluna start_date NÃO existe!
              if (u.searchParams.has('start_date')) {
                return req.respond({ status: 400, headers: corsHeaders, body: JSON.stringify({ code: '42703', message: 'column contracts.start_date does not exist' }) });
              }
              if (mockControl.idempotencyFail && u.searchParams.has('terms->>start_date')) {
                return req.respond({ status: 400, headers: corsHeaders, body: JSON.stringify({ code: 'PGRST999', message: 'TESTE DEV erro simulado na consulta de idempotencia' }) });
              }
              let list = [...mockContracts];
              const originFilter = u.searchParams.get('enrollment_origin');
              if (originFilter?.startsWith('eq.')) list = list.filter((c) => c.enrollment_origin === originFilter.slice(3));
              const startFilter = u.searchParams.get('terms->>start_date');
              if (startFilter?.startsWith('eq.')) list = list.filter((c) => c.terms?.start_date === startFilter.slice(3));
              return sendRows(list);
            }
            if (method === 'POST') {
              const body = JSON.parse(req.postData() || '{}');
              postInsertCount += 1;
              const created = { id: `88888888-8888-4888-8888-88888888880${postInsertCount}`, created_at: new Date().toISOString(), ...body };
              mockContracts.push(created);
              if (mockControl.postMode === 'commit_then_network_fail') {
                // Simula erro de rede DEPOIS de o servidor já ter persistido o contrato!
                return req.abort('failed');
              }
              return sendRows([created], 201);
            }
          }
          return sendRows([]);
        }
        return req.respond({ status: 200, headers: corsHeaders, body: '[]' });
      }
      return req.continue();
    });

    // Injetar sessão sintética no localStorage ANTES de carregar a página (usando qualquer project ref que app.js leia)
    await page.evaluateOnNewDocument((userId, schoolId) => {
      const fakeSess = {
        access_token: 'mock.jwt.token',
        refresh_token: 'mock-refresh',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        expires_in: 3600,
        token_type: 'bearer',
        user: { id: userId, email: 'teste.dev.admin@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } }
      };
      // Captura toasts exibidos na tela para assert preciso
      window.__capturedToasts = [];
      const origSetTimeout = window.setTimeout;
      window.addEventListener('DOMContentLoaded', () => {
        const toastEl = document.getElementById('toast');
        if (toastEl) {
          new MutationObserver(() => {
            const txt = toastEl.textContent?.trim();
            if (txt) window.__capturedToasts.push({ text: txt, isError: toastEl.getAttribute('data-kind') === 'error' });
          }).observe(toastEl, { childList: true, subtree: true, characterData: true, attributes: true });
        }
      });
      // Garante que o Supabase client encontre a sessão sintética
      const origGetItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (k) {
        if (typeof k === 'string' && /^sb-.*-auth-token$/.test(k)) return JSON.stringify(fakeSess);
        if (k === 'campanella:school') return schoolId;
        return origGetItem.call(this, k);
      };
    }, synthUserId, synthSchoolId);

    page.on('pageerror', (e) => console.error('[CHROME pageerror]', e.message));
    page.on('console', (m) => { if (m.type() === 'error') console.error('[CHROME console.error]', m.text()); });

    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await page.waitForSelector('#app .shell', { timeout: 15000 });
        break;
      } catch (err) {
        if (attempt === 3) throw err;
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
      }
    }

    // Conferência D77 na tela real de Professores (ambiente 100% simulado)
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.nav-btn')].find((b) => b.textContent.includes('Professores'));
      if (btn) btn.click();
    });
    await new Promise((r) => setTimeout(r, 400));
    const d77Dom = await page.evaluate((t1, t2) => {
      const rows = [...document.querySelectorAll('table tbody tr')].map((tr) => ({
        name: tr.textContent,
        hasRevoke: tr.innerHTML.includes('Revogar acesso à agenda'),
        hasInvite: tr.innerHTML.includes('Convidar para agenda')
      }));
      return {
        hasAccessT1: window.campanellaTest.calendar.hasAccess(t1),
        hasAccessT2: window.campanellaTest.calendar.hasAccess(t2),
        rows
      };
    }, synthTeacherId, synthTeacher2Id);
    assert.equal(d77Dom.hasAccessT1, true);
    assert.equal(d77Dom.hasAccessT2, false);
    assert.ok(d77Dom.rows.find((r) => r.name.includes('Com Acesso'))?.hasRevoke, 'Professor com acesso deve ver Revogar na tela');
    assert.ok(d77Dom.rows.find((r) => r.name.includes('Sem Acesso'))?.hasInvite, 'Professor sem acesso deve ver Convidar na tela');
    console.log('✓ [D77-DOM] Tela Professores exibiu "Revogar acesso à agenda" para professor com acesso e "Convidar para agenda" para professor sem acesso.');

    // Helper para abrir e submeter matrícula em andamento no modal real de app.js
    async function submitOngoingEnrollment(startDateVal = '2026-10-01') {
      await page.evaluate((stId, tId, slId, startVal) => {
        window.__capturedToasts = [];
        window.campanellaTest.manualEnrollmentForm(stId, 'ongoing');
        const f = document.getElementById('manualEnrollmentForm');
        f.noValidate = true;
        f.dataset.reviewed = '1'; // Etapa 2 já revisada -> aciona o salvamento direto
        const setVal = (name, val) => {
          const el = f.elements[name];
          if (!el) return;
          el.value = val;
          if (typeof el.dispatchEvent === 'function') el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        setVal('enrollment_origin', 'ongoing');
        setVal('type_option', 'preexisting');
        setVal('enrollment_mode', 'package');
        setVal('course', 'Inglês TESTE DEV');
        setVal('lessons_count', '10');
        setVal('weekly_frequency', '1');
        setVal('remaining_lessons', '2');
        setVal('lessons_done_before', '8');
        setVal('start_date', startVal);
        setVal('schedule_from_date', '2026-12-03');
        setVal('end_date', '2027-01-31');
        setVal('total_amount', '1000');
        setVal('installments', '2');
        setVal('teacher_id', tId);
        // Garante slot marcado no formulário
        if (!f.querySelector('input[name="cal_slot"]')) {
          const cb = document.createElement('input');
          cb.type = 'checkbox'; cb.name = 'cal_slot'; cb.value = slId; cb.checked = true;
          f.appendChild(cb);
        } else {
          f.querySelector('input[name="cal_slot"]').checked = true;
        }
        f.requestSubmit();
      }, synthStudentId, synthTeacherId, synthSlotId, startDateVal);
      await new Promise((r) => setTimeout(r, 900));
      return await page.evaluate(() => window.__capturedToasts);
    }

    // D69 Cenário 1: Ativar matrícula em andamento (happy path) -> ZERO 400, 1 insert, toast de sucesso!
    const toasts1 = await submitOngoingEnrollment('2026-10-01');
    assert.equal(postInsertCount, 1, `Esperava 1 insert no cenário 1, obteve ${postInsertCount} (toasts=${JSON.stringify(toasts1)})`);
    assert.ok(mockQueries.some((q) => q.includes('terms-%3E%3Estart_date=eq.2026-10-01') || q.includes('terms->>start_date=eq.2026-10-01')), `Query não usou terms->>start_date: ${JSON.stringify(mockQueries)}`);
    assert.ok(!mockQueries.some((q) => /[?&]start_date=/.test(q)), `Query ainda filtrou start_date na raiz: ${JSON.stringify(mockQueries)}`);
    assert.ok(toasts1.some((t) => !t.isError && t.text.includes('Matrícula em andamento cadastrada com sucesso')), `Toast de sucesso não apareceu: ${JSON.stringify(toasts1)}`);

    // D69 Cenário 2: Segundo envio imediato (duplo clique) -> reaproveita contrato existente, NÃO faz 2º insert!
    const toasts2 = await submitOngoingEnrollment('2026-10-01');
    assert.equal(postInsertCount, 1, `Duplo envio não pode criar 2ª matrícula, inserts=${postInsertCount}`);
    assert.ok(toasts2.some((t) => !t.isError && t.text.includes('Matrícula em andamento cadastrada com sucesso')));

    // D69 Cenário 3: Erro de rede no POST após servidor já gravar -> catch consulta terms->>start_date e recupera sem 2º insert!
    mockContracts.length = 0;
    postInsertCount = 0;
    mockControl.postMode = 'commit_then_network_fail';
    const toasts3 = await submitOngoingEnrollment('2026-09-15');
    mockControl.postMode = 'ok';
    assert.equal(postInsertCount, 1, `Catch deveria recuperar o contrato já gravado sem 2º insert, inserts=${postInsertCount}`);
    assert.ok(toasts3.some((t) => !t.isError && t.text.includes('Matrícula em andamento cadastrada com sucesso')), `Toast de sucesso falhou na recuperação do catch: ${JSON.stringify(toasts3)}`);

    // D69 Cenário 4: refresh() falha DEPOIS do insert -> toast de sucesso APARECE + aviso separado, sem 2º insert!
    mockContracts.length = 0;
    postInsertCount = 0;
    mockControl.refreshFail = true;
    const toasts4 = await submitOngoingEnrollment('2026-08-10');
    mockControl.refreshFail = false;
    assert.equal(postInsertCount, 1);
    assert.ok(toasts4.some((t) => !t.isError && t.text.includes('Matrícula em andamento cadastrada com sucesso')), `Toast de sucesso deve aparecer mesmo se refresh falhar: ${JSON.stringify(toasts4)}`);
    assert.ok(toasts4.some((t) => t.isError && t.text.includes('Matrícula salva, mas não foi possível atualizar a tela agora')), `Aviso de falha no refresh não apareceu: ${JSON.stringify(toasts4)}`);

    // D69 Cenário 5: studentDetail() falha DEPOIS do insert + refresh -> toast de sucesso APARECE + aviso separado!
    mockContracts.length = 0;
    postInsertCount = 0;
    mockControl.studentProfileFail = true;
    const toasts5 = await submitOngoingEnrollment('2026-07-10');
    mockControl.studentProfileFail = false;
    assert.equal(postInsertCount, 1);
    assert.ok(toasts5.some((t) => !t.isError && t.text.includes('Matrícula em andamento cadastrada com sucesso')), `Toast de sucesso deve aparecer mesmo se studentDetail falhar: ${JSON.stringify(toasts5)}`);
    assert.ok(toasts5.some((t) => t.isError && t.text.includes('Matrícula salva, mas não foi possível abrir o perfil do aluno agora')), `Aviso de falha no perfil não apareceu: ${JSON.stringify(toasts5)}`);

    // D69 Cenário 6: Consulta de idempotência retorna erro 400 -> NÃO ignora erro e NÃO faz insert cego!
    mockContracts.length = 0;
    postInsertCount = 0;
    mockControl.idempotencyFail = true;
    const toasts6 = await submitOngoingEnrollment('2026-06-10');
    mockControl.idempotencyFail = false;
    assert.equal(postInsertCount, 0, `Quando a consulta de idempotência falha com erro, NÃO pode fazer insert cego (inserts=${postInsertCount})`);
    assert.ok(!toasts6.some((t) => !t.isError && t.text.includes('cadastrada com sucesso')));

    console.log('✓ [D69-E2E] Todos os 6 cenários passaram (terms->>start_date sem 400, idempotência duplo clique, catch recovery, toast mantido com falha de refresh e studentDetail, erro na consulta não ignorado).');
  } finally {
    if (browser) await browser.close();
    server.close();
  }
} finally {
  // Limpeza completa de TODOS os dados TESTE DEV + escolas e usuários sintéticos no banco isolado
  psql(`
    DELETE FROM public.schools WHERE name ILIKE '%TESTE DEV%';
    DELETE FROM auth.users WHERE email ILIKE 'teste.dev.%@example.invalid';
  `);
  const residues = JSON.parse(psql(`
    SELECT jsonb_build_object(
      'schools', (SELECT count(*) FROM public.schools),
      'school_licenses', (SELECT count(*) FROM public.school_licenses),
      'school_members', (SELECT count(*) FROM public.school_members),
      'teachers', (SELECT count(*) FROM public.teachers),
      'calendar_teacher_users', (SELECT count(*) FROM public.calendar_teacher_users),
      'students', (SELECT count(*) FROM public.students),
      'leads', (SELECT count(*) FROM public.leads),
      'contracts', (SELECT count(*) FROM public.contracts),
      'calendar_slots', (SELECT count(*) FROM public.calendar_slots),
      'calendar_blocks', (SELECT count(*) FROM public.calendar_blocks),
      'calendar_lessons', (SELECT count(*) FROM public.calendar_lessons),
      'calendar_lesson_history', (SELECT count(*) FROM public.calendar_lesson_history),
      'lesson_reports', (SELECT count(*) FROM public.lesson_reports),
      'auth_users', (SELECT count(*) FROM auth.users)
    );
  `));
  console.log('\n--- Resíduos no banco isolado (todas as tabelas) ---');
  for (const [k, v] of Object.entries(residues)) {
    console.log(`  ${k}: ${v}`);
    assert.equal(Number(v), 0, `Resíduo inesperado em ${k}: ${v}`);
  }
  console.log('✓ 0 resíduos confirmados em todas as tabelas do ambiente isolado.');
}

console.log('\n=============================================================');
console.log('TODOS OS TESTES ISOLADOS D69, D76 E D77 PASSARAM!');
console.log('=============================================================');
