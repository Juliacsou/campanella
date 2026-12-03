// Testes isolados (PostgreSQL local em Docker + módulos JS locais) para D74, D75 e D78.
// NÃO acessa o projeto Supabase de produção, NÃO usa escola real nem e-mails reais.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCalendar } from '../js/calendar-v6.js';
import { createCalendarV9 } from '../js/calendar-v9.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_CONTAINER = process.env.TEST_PG_CONTAINER || 'campanella_isolated_pg';
const PG_DB = process.env.TEST_PG_DB || 'campanella_test';
const MIGRATION_49 = fs.readFileSync(path.join(ROOT_DIR, 'sql/49_upgrade_v893_fixes_d74_d75.sql'), 'utf8');

function psql(sql, { user = 'postgres', expectError = false } = {}) {
  const args = [
    'exec', '-i', PG_CONTAINER,
    'psql', '-U', user, '-d', PG_DB,
    '-v', 'ON_ERROR_STOP=1',
    '-X', '-q', '-t', '-A'
  ];
  try {
    const out = execFileSync('docker', args, { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    if (expectError) {
      throw new Error(`Esperava erro SQL, mas executou com sucesso. Saída: ${out}`);
    }
    return out.trim();
  } catch (err) {
    if (expectError) {
      return (err.stderr || err.message || '').trim();
    }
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

// 1. Setup do schema isolado (somente no container Docker local)
const bootstrapSql = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    CREATE ROLE authenticator NOINHERIT LOGIN PASSWORD 'testauth';
  END IF;
END $$;

GRANT anon, authenticated, service_role TO authenticator;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL
);

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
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
  max_num int;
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
    SELECT coalesce(array_agg(DISTINCT sl.id), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_lessons l2
      JOIN public.calendar_slots sl ON sl.id = l2.slot_id
     WHERE l2.school_id = l.school_id AND l2.contract_id = l.contract_id
       AND sl.teacher_id = l.teacher_id AND sl.active AND sl.slot_date IS NULL;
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

CREATE OR REPLACE FUNCTION public.calendar_delete_lesson(p_lesson uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  l public.calendar_lessons%ROWTYPE;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  SELECT * INTO l FROM public.calendar_lessons WHERE id = p_lesson FOR UPDATE;
  IF NOT FOUND OR NOT public.calendar_can_manage(l.school_id, l.teacher_id) THEN
    RAISE EXCEPTION 'Aula indisponível';
  END IF;
  IF NOT public.has_active_school_license(l.school_id) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;
  IF l.status NOT IN ('scheduled', 'reserved', 'needs_reschedule') THEN
    RAISE EXCEPTION 'Não é permitido excluir aula já realizada, falta contabilizada ou já cancelada.';
  END IF;
  IF l.scheduled_date IS NOT NULL AND l.scheduled_date < today_sp THEN
    RAISE EXCEPTION 'Não é permitido excluir uma aula passada.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.lesson_reports WHERE lesson_id = p_lesson) THEN
    RAISE EXCEPTION 'Não é permitido excluir esta aula porque ela já possui Class Report registrado.';
  END IF;
  UPDATE public.calendar_lessons SET status = 'cancelled', scheduled_date = NULL, start_time = NULL, updated_at = now() WHERE id = l.id;
  INSERT INTO public.calendar_lesson_history(school_id, lesson_id, actor_id, event, old_date, old_time, note)
  VALUES (l.school_id, l.id, auth.uid(), 'deleted', l.scheduled_date, l.start_time, 'Aula excluída da agenda');
  RETURN jsonb_build_object('success', true, 'id', p_lesson, 'logical_delete', true);
END;
$fn$;
`;

psql(bootstrapSql);
// Aplicar migration sql/49 DUAS vezes (testa idempotência!)
psql(MIGRATION_49);
psql(MIGRATION_49);
console.log('✓ Schema isolado criado e sql/49_upgrade_v893_fixes_d74_d75.sql aplicada 2x (idempotente).');

// Conferência de pg_get_functiondef + grants no isolado
const defYear = psql(`SELECT pg_get_functiondef('public.calendar_year_summary(uuid,integer,uuid,uuid)'::regprocedure);`);
assert.ok(!defYear.includes("current_user = 'postgres'") && !defYear.includes('current_user'), 'calendar_year_summary não pode usar current_user');
assert.ok(defYear.includes("session_user IN ('postgres', 'supabase_admin')"), 'calendar_year_summary deve usar session_user/auth.role()');

const aclYear = psql(`SELECT proacl::text FROM pg_proc WHERE oid = 'public.calendar_year_summary(uuid,integer,uuid,uuid)'::regprocedure;`);
assert.ok(!aclYear.includes('anon=') && !/[{,]=X\//.test(aclYear), `Grants inválidos em calendar_year_summary: ${aclYear}`);
assert.ok(aclYear.includes('authenticated=X/') && aclYear.includes('service_role=X/'), `Faltam grants authenticated/service_role: ${aclYear}`);

const defCancel = psql(`SELECT pg_get_functiondef('public.calendar_cancel_lesson(uuid,text)'::regprocedure);`);
assert.ok(!/EXCEPTION\s+WHEN\s+OTHERS/i.test(defCancel), 'calendar_cancel_lesson não pode usar EXCEPTION WHEN OTHERS');
assert.ok(/EXCEPTION\s+WHEN\s+raise_exception/i.test(defCancel), 'calendar_cancel_lesson deve tratar apenas raise_exception explícito');
console.log(`✓ [CATÁLOGO] Definições e grants conferidos (calendar_year_summary acl=${aclYear}).`);

// IDs sintéticos para limpeza garantida no finally
const ids = {};
try {
  // Seed 100% sintético com prefixo TESTE DEV (escola A, escola B, escola C inativa, usuários sintéticos)
  const seedRaw = psql(`
    WITH
      u_admin_a AS (INSERT INTO auth.users(email) VALUES ('teste.dev.admin.a@example.invalid') RETURNING id),
      u_prof_a1 AS (INSERT INTO auth.users(email) VALUES ('teste.dev.prof.a1@example.invalid') RETURNING id),
      u_prof_a2 AS (INSERT INTO auth.users(email) VALUES ('teste.dev.prof.a2@example.invalid') RETURNING id),
      u_user_b  AS (INSERT INTO auth.users(email) VALUES ('teste.dev.user.b@example.invalid') RETURNING id),
      u_unlinked AS (INSERT INTO auth.users(email) VALUES ('teste.dev.unlinked@example.invalid') RETURNING id),
      sch_a AS (INSERT INTO public.schools(name, admin_user_id) SELECT 'TESTE DEV Escola A', id FROM u_admin_a RETURNING id),
      sch_b AS (INSERT INTO public.schools(name, admin_user_id) SELECT 'TESTE DEV Escola B', id FROM u_user_b RETURNING id),
      sch_c AS (INSERT INTO public.schools(name, admin_user_id) SELECT 'TESTE DEV Escola Licenca Inativa', id FROM u_admin_a RETURNING id),
      lic_a AS (INSERT INTO public.school_licenses(school_id, expires_on) SELECT id, '2099-12-31'::date FROM sch_a RETURNING id),
      lic_b AS (INSERT INTO public.school_licenses(school_id, expires_on) SELECT id, '2099-12-31'::date FROM sch_b RETURNING id),
      t_a1 AS (INSERT INTO public.teachers(school_id, name, email, active) SELECT id, 'TESTE DEV Prof A1', 'teste.dev.prof.a1@example.invalid', true FROM sch_a RETURNING id),
      t_a2 AS (INSERT INTO public.teachers(school_id, name, email, active) SELECT id, 'TESTE DEV Prof A2', 'teste.dev.prof.a2@example.invalid', true FROM sch_a RETURNING id),
      tu1 AS (INSERT INTO public.calendar_teacher_users(school_id, teacher_id, user_id) SELECT sch_a.id, t_a1.id, u_prof_a1.id FROM sch_a, t_a1, u_prof_a1 RETURNING teacher_id),
      tu2 AS (INSERT INTO public.calendar_teacher_users(school_id, teacher_id, user_id) SELECT sch_a.id, t_a2.id, u_prof_a2.id FROM sch_a, t_a2, u_prof_a2 RETURNING teacher_id),
      sl_a1 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT sch_a.id, t_a1.id, 1, '09:00', 60, true FROM sch_a, t_a1 RETURNING id),
      sl_a2 AS (INSERT INTO public.calendar_slots(school_id, teacher_id, weekday, start_time, duration_minutes, active) SELECT sch_a.id, t_a2.id, 2, '10:00', 60, true FROM sch_a, t_a2 RETURNING id),
      st_a1 AS (INSERT INTO public.students(school_id, full_name, email, calendar_teacher_id, calendar_slot_ids) SELECT sch_a.id, 'TESTE DEV Aluno A1', 'teste.dev.st.a1@example.invalid', t_a1.id, ARRAY[sl_a1.id] FROM sch_a, t_a1, sl_a1 RETURNING id),
      st_a2 AS (INSERT INTO public.students(school_id, full_name, email, calendar_teacher_id, calendar_slot_ids) SELECT sch_a.id, 'TESTE DEV Aluno A2', 'teste.dev.st.a2@example.invalid', t_a2.id, ARRAY[sl_a2.id] FROM sch_a, t_a2, sl_a2 RETURNING id),
      st_noslot AS (INSERT INTO public.students(school_id, full_name, email, calendar_teacher_id, calendar_slot_ids) SELECT sch_a.id, 'TESTE DEV Aluno Sem Slot', 'teste.dev.st.noslot@example.invalid', t_a1.id, '{}'::uuid[] FROM sch_a, t_a1 RETURNING id),
      c_pkg AS (INSERT INTO public.contracts(school_id, student_id, kind, status, terms) SELECT sch_a.id, st_a1.id, 'individual', 'signed', jsonb_build_object('enrollment_mode','package','end_date','2026-12-21','teacher_id',t_a1.id) FROM sch_a, st_a1, t_a1 RETURNING id),
      c_a2 AS (INSERT INTO public.contracts(school_id, student_id, kind, status, terms) SELECT sch_a.id, st_a2.id, 'individual', 'signed', jsonb_build_object('enrollment_mode','package','end_date','2026-12-22','teacher_id',t_a2.id) FROM sch_a, st_a2, t_a2 RETURNING id),
      c_closed AS (INSERT INTO public.contracts(school_id, student_id, kind, status, terms) SELECT sch_a.id, st_a1.id, 'individual', 'closed', jsonb_build_object('enrollment_mode','package','end_date','2026-12-28','teacher_id',t_a1.id) FROM sch_a, st_a1, t_a1 RETURNING id),
      c_pre AS (INSERT INTO public.contracts(school_id, student_id, kind, status, terms) SELECT sch_a.id, st_a1.id, 'individual', 'pre_enrolled', jsonb_build_object('enrollment_mode','package','end_date','2026-12-28','teacher_id',t_a1.id) FROM sch_a, st_a1, t_a1 RETURNING id),
      c_noslot AS (INSERT INTO public.contracts(school_id, student_id, kind, status, terms) SELECT sch_a.id, st_noslot.id, 'individual', 'signed', jsonb_build_object('enrollment_mode','package','end_date','2026-12-28','teacher_id',t_a1.id) FROM sch_a, st_noslot, t_a1 RETURNING id),
      c_rec AS (INSERT INTO public.contracts(school_id, student_id, kind, status, terms) SELECT sch_a.id, st_a1.id, 'individual', 'signed', jsonb_build_object('enrollment_mode','recurrence','end_date','2026-12-28','teacher_id',t_a1.id) FROM sch_a, st_a1, t_a1 RETURNING id),
      blk_all AS (INSERT INTO public.calendar_blocks(school_id, teacher_id, start_date, end_date, reason) SELECT sch_a.id, NULL, '2026-07-09', '2026-07-09', 'TESTE DEV Feriado Geral' FROM sch_a RETURNING id),
      blk_t2 AS (INSERT INTO public.calendar_blocks(school_id, teacher_id, start_date, end_date, reason) SELECT sch_a.id, t_a2.id, '2026-08-14', '2026-08-14', 'TESTE DEV Bloqueio Privado Prof A2' FROM sch_a, t_a2 RETURNING id),
      l_a1_jan AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_pkg.id, t_a1.id, sl_a1.id, 1, '2026-01-12', '09:00', '2026-01-12', '09:00', 'completed' FROM sch_a, c_pkg, t_a1, sl_a1 RETURNING id),
      l_a1_fut AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_pkg.id, t_a1.id, sl_a1.id, 2, '2026-12-21', '09:00', '2026-12-21', '09:00', 'scheduled' FROM sch_a, c_pkg, t_a1, sl_a1 RETURNING id),
      l_a1_past AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_pkg.id, t_a1.id, sl_a1.id, 3, '2026-02-02', '09:00', '2026-02-02', '09:00', 'scheduled' FROM sch_a, c_pkg, t_a1, sl_a1 RETURNING id),
      l_a1_abs AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_pkg.id, t_a1.id, sl_a1.id, 4, '2026-03-02', '09:00', '2026-03-02', '09:00', 'absent_consumed' FROM sch_a, c_pkg, t_a1, sl_a1 RETURNING id),
      l_a2_jun AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_a2.id, t_a2.id, sl_a2.id, 1, '2026-06-16', '10:00', '2026-06-16', '10:00', 'scheduled' FROM sch_a, c_a2, t_a2, sl_a2 RETURNING id),
      l_a2_fut AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_a2.id, t_a2.id, sl_a2.id, 2, '2026-12-22', '10:00', '2026-12-22', '10:00', 'scheduled' FROM sch_a, c_a2, t_a2, sl_a2 RETURNING id),
      l_closed AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_closed.id, t_a1.id, sl_a1.id, 1, '2026-12-28', '09:00', '2026-12-28', '09:00', 'scheduled' FROM sch_a, c_closed, t_a1, sl_a1 RETURNING id),
      l_pre AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status, reservation_expires_at) SELECT sch_a.id, c_pre.id, t_a1.id, sl_a1.id, 1, '2027-01-04', '09:00', '2027-01-04', '09:00', 'reserved', now() + interval '10 days' FROM sch_a, c_pre, t_a1, sl_a1 RETURNING id),
      l_noslot AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_noslot.id, t_a1.id, NULL, 1, '2027-01-11', '14:00', '2027-01-11', '14:00', 'scheduled' FROM sch_a, c_noslot, t_a1 RETURNING id),
      l_rec AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_rec.id, t_a1.id, sl_a1.id, 1, '2027-01-18', '09:00', '2027-01-18', '09:00', 'scheduled' FROM sch_a, c_rec, t_a1, sl_a1 RETURNING id),
      l_del AS (INSERT INTO public.calendar_lessons(school_id, contract_id, teacher_id, slot_id, lesson_number, original_date, original_time, scheduled_date, start_time, status) SELECT sch_a.id, c_pkg.id, t_a1.id, sl_a1.id, 5, '2027-01-25', '09:00', '2027-01-25', '09:00', 'scheduled' FROM sch_a, c_pkg, t_a1, sl_a1 RETURNING id)
    SELECT jsonb_build_object(
      'u_admin_a', u_admin_a.id, 'u_prof_a1', u_prof_a1.id, 'u_prof_a2', u_prof_a2.id,
      'u_user_b', u_user_b.id, 'u_unlinked', u_unlinked.id,
      'sch_a', sch_a.id, 'sch_b', sch_b.id, 'sch_c', sch_c.id,
      't_a1', t_a1.id, 't_a2', t_a2.id,
      'c_pkg', c_pkg.id, 'c_a2', c_a2.id,
      'l_a1_fut', l_a1_fut.id, 'l_a1_past', l_a1_past.id, 'l_a1_abs', l_a1_abs.id,
      'l_a2_fut', l_a2_fut.id, 'l_closed', l_closed.id, 'l_pre', l_pre.id,
      'l_noslot', l_noslot.id, 'l_rec', l_rec.id, 'l_del', l_del.id
    )
    FROM u_admin_a, u_prof_a1, u_prof_a2, u_user_b, u_unlinked, sch_a, sch_b, sch_c,
         t_a1, t_a2, c_pkg, c_a2, l_a1_fut, l_a1_past, l_a1_abs, l_a2_fut, l_closed, l_pre, l_noslot, l_rec, l_del;
  `);
  Object.assign(ids, JSON.parse(seedRaw));

  // ============================================================================
  // TESTES D74 — calendar_year_summary (executando como session_user=authenticator!)
  // ============================================================================
  const errAnon = psql(
    asRoleSQL('anon', null, `SELECT public.calendar_year_summary('${ids.sch_a}', 2026);`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(/permission denied/i.test(errAnon), `anon deveria receber permission denied, obteve: ${errAnon}`);

  const errOtherSchool = psql(
    asRoleSQL('authenticated', ids.u_user_b, `SELECT public.calendar_year_summary('${ids.sch_a}', 2026);`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(errOtherSchool.includes('Sem acesso a esta escola') && !errOtherSchool.includes('Feriado'), `usuário de outra escola deveria ser recusado sem vazar dados: ${errOtherSchool}`);

  const errUnlinked = psql(
    asRoleSQL('authenticated', ids.u_unlinked, `SELECT public.calendar_year_summary('${ids.sch_a}', 2026);`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(errUnlinked.includes('Sem acesso a esta escola'), `usuário sem vínculo deveria ser recusado: ${errUnlinked}`);

  const profOwnJson = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_prof_a1, `SELECT public.calendar_year_summary('${ids.sch_a}', 2026);`),
    { user: 'authenticator' }
  ));
  const profOwnTotal = profOwnJson.reduce((acc, r) => acc + (r.lessons || 0), 0);
  const profSeesOtherBlock = profOwnJson.some((r) => String(r.block_reason || '').includes('Privado Prof A2'));
  const profSeesSchoolBlock = profOwnJson.some((r) => String(r.block_reason || '').includes('Feriado Geral'));
  assert.equal(profOwnTotal, 5, `Professor A1 deve ver apenas suas 5 aulas de 2026 (não as 2 do Prof A2), obteve ${profOwnTotal}`);
  assert.equal(profSeesOtherBlock, false, 'Professor A1 não pode ver bloqueio privado do Prof A2');
  assert.equal(profSeesSchoolBlock, true, 'Professor A1 deve ver bloqueio geral da escola');

  const errProfOtherTeacher = psql(
    asRoleSQL('authenticated', ids.u_prof_a1, `SELECT public.calendar_year_summary('${ids.sch_a}', 2026, '${ids.t_a2}');`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(errProfOtherTeacher.includes('Sem acesso a esta escola'), `Professor A1 pedindo p_teacher=A2 deveria falhar: ${errProfOtherTeacher}`);

  const adminAllJson = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_year_summary('${ids.sch_a}', 2026);`),
    { user: 'authenticator' }
  ));
  const adminAllTotal = adminAllJson.reduce((acc, r) => acc + (r.lessons || 0), 0);
  assert.equal(adminAllTotal, 7, `Admin A deve ver todas as 7 aulas de 2026 (A1+A2), obteve ${adminAllTotal}`);

  const adminFilteredJson = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_year_summary('${ids.sch_a}', 2026, '${ids.t_a2}');`),
    { user: 'authenticator' }
  ));
  const adminFilteredTotal = adminFilteredJson.reduce((acc, r) => acc + (r.lessons || 0), 0);
  assert.equal(adminFilteredTotal, 2, `Admin A filtrando Prof A2 deve ver 2 aulas, obteve ${adminFilteredTotal}`);

  const serviceJson = JSON.parse(psql(
    asRoleSQL('service_role', null, `SELECT public.calendar_year_summary('${ids.sch_a}', 2026);`),
    { user: 'authenticator' }
  ));
  assert.equal(serviceJson.reduce((acc, r) => acc + (r.lessons || 0), 0), 7, 'service_role deve operar como admin');

  const errInactiveLic = psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_year_summary('${ids.sch_c}', 2026);`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(errInactiveLic.includes('Periodo ou licenca invalida'), `Licença inativa deveria ser recusada: ${errInactiveLic}`);

  // Validar contrato de formato de retorno (D57)
  const expectedKeys = ['absent', 'block_reason', 'blocked_full', 'cancelled', 'completed', 'date', 'lessons', 'makeup', 'pending'];
  assert.deepEqual(Object.keys(adminAllJson[0]).sort(), expectedKeys, 'Formato JSONB de calendar_year_summary alterado indevidamente');
  console.log(`✓ [D74-RPC] anon=permission_denied, otherSchool=recusado, unlinked=recusado, profA1=${profOwnTotal} (sem Prof A2), profOtherTeacher=recusado, adminAll=${adminAllTotal}, adminFilterA2=${adminFilteredTotal}, serviceRole=7, inactiveLicense=recusado`);

  // ============================================================================
  // TESTES D75 — calendar_cancel_lesson (propagação real de erro vs fallback)
  // ============================================================================
  // D75.1: Pacote fechado com skip bem-sucedido -> empurra para o final e estende end_date (D76 intocado)
  const resPush = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_cancel_lesson('${ids.l_a1_fut}', 'TESTE DEV cancelamento pacote');`),
    { user: 'authenticator' }
  ));
  assert.equal(resPush.success, true);
  assert.equal(resPush.action, 'pushed_to_end');
  assert.equal(resPush.new_date, '2027-02-01');
  const endAfterPush = psql(`SELECT terms->>'end_date' FROM public.contracts WHERE id = '${ids.c_pkg}';`);
  assert.equal(endAfterPush, '2027-02-01', 'D76 (extensão de end_date no pacote) deve permanecer intacto');

  // D75.2: Skip falha com erro real de negócio ('Contrato encerrado') -> PROPAGA erro, NÃO vira needs_reschedule!
  const beforeClosed = JSON.parse(psql(`SELECT jsonb_build_object('status', status, 'date', scheduled_date, 'time', start_time) FROM public.calendar_lessons WHERE id = '${ids.l_closed}';`));
  const errClosed = psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_cancel_lesson('${ids.l_closed}', 'TESTE DEV erro contrato encerrado');`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(errClosed.includes('Contrato encerrado'), `Deveria propagar 'Contrato encerrado', obteve: ${errClosed}`);
  const afterClosed = JSON.parse(psql(`SELECT jsonb_build_object('status', status, 'date', scheduled_date, 'time', start_time) FROM public.calendar_lessons WHERE id = '${ids.l_closed}';`));
  assert.deepEqual(afterClosed, beforeClosed, 'Aula de contrato encerrado NÃO pode ser alterada quando skip falha');
  const histClosed = Number(psql(`SELECT count(*) FROM public.calendar_lesson_history WHERE lesson_id = '${ids.l_closed}' AND event = 'cancelled_pending_reschedule';`));
  assert.equal(histClosed, 0, 'Não pode gravar history cancelled_pending_reschedule quando skip falha');

  // D75.3: Skip falha com erro de permissão (professor em pré-reserva) -> PROPAGA erro, NÃO vira needs_reschedule!
  const beforePre = JSON.parse(psql(`SELECT jsonb_build_object('status', status, 'date', scheduled_date, 'time', start_time) FROM public.calendar_lessons WHERE id = '${ids.l_pre}';`));
  const errPre = psql(
    asRoleSQL('authenticated', ids.u_prof_a1, `SELECT public.calendar_cancel_lesson('${ids.l_pre}', 'TESTE DEV prof pre reserva');`),
    { user: 'authenticator', expectError: true }
  );
  assert.ok(errPre.includes('Pre-reservas so podem ser alteradas pela administracao'), `Deveria propagar recusa de pré-reserva, obteve: ${errPre}`);
  const afterPre = JSON.parse(psql(`SELECT jsonb_build_object('status', status, 'date', scheduled_date, 'time', start_time) FROM public.calendar_lessons WHERE id = '${ids.l_pre}';`));
  assert.deepEqual(afterPre, beforePre, 'Pré-reserva NÃO pode virar needs_reschedule');
  const histPre = Number(psql(`SELECT count(*) FROM public.calendar_lesson_history WHERE lesson_id = '${ids.l_pre}' AND event = 'cancelled_pending_reschedule';`));
  assert.equal(histPre, 0);

  // D75.4: Erro real de banco (non-P0001, ex. lock_not_available / 55P03 injetado por trigger de teste) -> PROPAGA sem engolir!
  const beforeDbErr = JSON.parse(psql(`SELECT jsonb_build_object('status', status, 'date', scheduled_date, 'time', start_time) FROM public.calendar_lessons WHERE id = '${ids.l_a2_fut}';`));
  psql(`
    CREATE OR REPLACE FUNCTION public.test_dev_force_db_err() RETURNS trigger LANGUAGE plpgsql AS $t$
    BEGIN
      IF NEW.id = '${ids.l_a2_fut}'::uuid THEN
        RAISE EXCEPTION 'TESTE DEV erro simulado de lock' USING ERRCODE = '55P03';
      END IF;
      RETURN NEW;
    END $t$;
    CREATE TRIGGER trg_test_dev_force_db_err BEFORE UPDATE ON public.calendar_lessons
    FOR EACH ROW EXECUTE FUNCTION public.test_dev_force_db_err();
  `);
  const errDb = psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_cancel_lesson('${ids.l_a2_fut}', 'TESTE DEV erro banco');`),
    { user: 'authenticator', expectError: true }
  );
  psql(`DROP TRIGGER IF EXISTS trg_test_dev_force_db_err ON public.calendar_lessons; DROP FUNCTION IF EXISTS public.test_dev_force_db_err();`);
  assert.ok(errDb.includes('TESTE DEV erro simulado de lock'), `Erro 55P03 deveria propagar, obteve: ${errDb}`);
  const afterDbErr = JSON.parse(psql(`SELECT jsonb_build_object('status', status, 'date', scheduled_date, 'time', start_time) FROM public.calendar_lessons WHERE id = '${ids.l_a2_fut}';`));
  assert.deepEqual(afterDbErr, beforeDbErr, 'Erro 55P03 NÃO pode alterar aula para needs_reschedule');
  const histDbErr = Number(psql(`SELECT count(*) FROM public.calendar_lesson_history WHERE lesson_id = '${ids.l_a2_fut}' AND event = 'cancelled_pending_reschedule';`));
  assert.equal(histDbErr, 0);

  // D75.5: Fallback D51 legítimo (sem horário fixo) -> vira needs_reschedule com history explícito
  const resNoSlot = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_cancel_lesson('${ids.l_noslot}', 'TESTE DEV sem slot fixo');`),
    { user: 'authenticator' }
  ));
  assert.equal(resNoSlot.success, true);
  assert.equal(resNoSlot.action, 'needs_reschedule');
  const afterNoSlot = JSON.parse(psql(`SELECT jsonb_build_object('status', status, 'date', scheduled_date, 'time', start_time) FROM public.calendar_lessons WHERE id = '${ids.l_noslot}';`));
  assert.equal(afterNoSlot.status, 'needs_reschedule');
  assert.equal(afterNoSlot.date, null);
  const histNoSlot = Number(psql(`SELECT count(*) FROM public.calendar_lesson_history WHERE lesson_id = '${ids.l_noslot}' AND event = 'cancelled_pending_reschedule';`));
  assert.equal(histNoSlot, 1);

  // D75.6: Fallback D51 legítimo (todos os horários futuros bloqueados / sem vaga no preview) -> needs_reschedule
  psql(`INSERT INTO public.calendar_blocks(school_id, teacher_id, start_date, end_date, reason) VALUES ('${ids.sch_a}', '${ids.t_a2}', '2026-12-01', '2035-12-31', 'TESTE DEV Bloqueio Total');`);
  const resNoVacancy = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_cancel_lesson('${ids.l_a2_fut}', 'TESTE DEV sem vaga');`),
    { user: 'authenticator' }
  ));
  assert.equal(resNoVacancy.success, true);
  assert.equal(resNoVacancy.action, 'needs_reschedule');

  // D75.7: Regressões mantidas (recorrência, passada, absent_consumed, delete lógico)
  const resRec = JSON.parse(psql(
    asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_cancel_lesson('${ids.l_rec}', 'TESTE DEV recorrencia');`),
    { user: 'authenticator' }
  ));
  assert.equal(resRec.action, 'cancelled');
  const errPast = psql(asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_cancel_lesson('${ids.l_a1_past}');`), { user: 'authenticator', expectError: true });
  assert.ok(errPast.includes('aula passada'));
  const errAbs = psql(asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_cancel_lesson('${ids.l_a1_abs}');`), { user: 'authenticator', expectError: true });
  assert.ok(errAbs.includes('falta contabilizada'));
  const resDel = JSON.parse(psql(asRoleSQL('authenticated', ids.u_admin_a, `SELECT public.calendar_delete_lesson('${ids.l_del}');`), { user: 'authenticator' }));
  assert.equal(resDel.logical_delete, true);
  console.log(`✓ [D75-RPC] pushOK(new_date=${resPush.new_date}, endDateExt=${endAfterPush}), closedReject=true(statusUnchanged=${afterClosed.status}, hist=0), preReject=true(statusUnchanged=${afterPre.status}, hist=0), db55P03Reject=true(statusUnchanged=${afterDbErr.status}, hist=0), noSlotFallback=needs_reschedule, noVacancyFallback=needs_reschedule, rec=cancelled, past/abs/delete=OK`);

  // ============================================================================
  // TESTES DE UI ISOLADOS (sem rede / sem produção) — D75 Toast & D57/D74 Ano
  // ============================================================================
  globalThis.window = {
    campanellaConfirm: async () => true,
    location: { hash: '#/agenda', pathname: '/', search: '' },
    innerWidth: 1280
  };
  globalThis.localStorage = {
    _m: new Map([['campanella:cal:v9', 'true']]),
    getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
    setItem(k, v) { this._m.set(k, String(v)); },
    removeItem(k) { this._m.delete(k); }
  };

  let rpcCancelMode = 'error';
  const toasts = [];
  let modalsClosed = 0;
  const mockSb = {
    async rpc(fn, params) {
      if (fn === 'calendar_cancel_lesson') {
        if (rpcCancelMode === 'error') return { data: null, error: { message: 'Contrato encerrado' } };
        if (rpcCancelMode === 'push') return { data: { success: true, action: 'pushed_to_end', new_date: '2026-12-28' }, error: null };
        return { data: { success: true, action: 'needs_reschedule' }, error: null };
      }
      if (fn === 'calendar_overview') return { data: { lessons: [], blocks: [], slots: [], students: [], teachers: [] }, error: null };
      if (fn === 'calendar_weekly_roster' || fn === 'calendar_list_student_pauses') return { data: [], error: null };
      return { data: null, error: null };
    }
  };
  const cal = createCalendar({
    sb: mockSb,
    ui: { schoolId: ids.sch_a, role: 'admin', page: 'calendar' },
    db: { teachers: [], students: [], contracts: [], leads: [] },
    safe: (x) => String(x ?? ''),
    dateBR: (d) => d,
    today: () => '2026-12-03',
    showModal: () => {},
    closeModal: () => { modalsClosed += 1; },
    toast: (m) => { toasts.push(m); },
    render: () => {},
    refresh: async () => {},
    lookup: () => null,
    navIcon: () => ''
  });

  // 1) Quando RPC falha: rejeita, NÃO fecha modal e NÃO mostra toast de sucesso
  let uiThrew = null;
  try {
    await cal.action('calCancelLesson', { dataset: { id: ids.l_closed } });
  } catch (e) {
    uiThrew = e.message;
  }
  assert.equal(uiThrew, 'Contrato encerrado', 'UI calCancelLesson deve propagar erro da RPC');
  assert.equal(toasts.length, 0, 'UI NÃO pode mostrar toast de sucesso quando RPC falha');
  assert.equal(modalsClosed, 0, 'UI NÃO pode fechar modal quando RPC falha');

  // 2) Quando RPC retorna pushed_to_end: mostra toast correto
  rpcCancelMode = 'push';
  await cal.action('calCancelLesson', { dataset: { id: ids.l_a1_fut } });
  assert.ok(toasts[0]?.includes('realocada no final do pacote'), `Toast inesperado: ${toasts[0]}`);
  console.log('✓ [D75-UI] Falha propagada sem toast de sucesso nem closeModal; sucesso pushed_to_end exibe toast correto.');

  // D57 / D74 / D59 UI: calendar-v9 consumindo os payloads reais de calendar_year_summary
  let yearRpcCalls = 0;
  let yearRpcFail = false;
  const v9 = createCalendarV9({
    sb: {
      async rpc(fn, args) {
        if (fn === 'calendar_year_summary') {
          yearRpcCalls += 1;
          if (yearRpcFail) return { data: null, error: { message: 'Sem acesso a esta escola' } };
          return { data: args.p_teacher === ids.t_a2 ? adminFilteredJson : adminAllJson, error: null };
        }
        if (fn === 'calendar_unrecorded_lessons') return { data: { total: 0, items: [] }, error: null };
        return { data: [], error: null };
      }
    },
    ui: { schoolId: ids.sch_a, role: 'admin', page: 'calendar' },
    db: { teachers: [], students: [], contracts: [] },
    safe: (x) => String(x ?? ''),
    safeAttr: (x) => String(x ?? ''),
    dateBR: (d) => d,
    today: () => '2026-12-03',
    toast: () => {},
    showModal: () => {},
    closeModal: () => {},
    render: () => {},
    canAdmin: () => true,
    iconSvg: () => '',
    v6: {
      data: () => ({
        teachers: [
          { id: ids.t_a1, name: 'TESTE DEV Prof A1', active: true },
          { id: ids.t_a2, name: 'TESTE DEV Prof A2', active: true }
        ],
        lessons: [], blocks: [], slots: [], students: [], pauses: []
      }),
      teacherMode: () => false,
      setSelected: () => {},
      ensureRangeLoaded: async () => {},
      pausesFor: () => [],
      renderCalendar: () => {}
    }
  });
  await v9.setMode('year');
  await v9.setDate('2026-06-01');
  const htmlYearAll = v9.view();
  assert.ok(htmlYearAll.includes('>7<') && htmlYearAll.includes('Aulas no ano'), 'Visão Ano deve somar 7 aulas do ano inteiro (D57)');

  await v9.action('calV9TeacherChange', { value: ids.t_a2 });
  const htmlYearT2 = v9.view();
  assert.ok(htmlYearT2.includes('>2<') && htmlYearT2.includes('Aulas no ano'), 'Filtro de professor na Visão Ano deve refletir 2 aulas do Prof A2');

  // D59: erro de acesso no ano não cria loop de retentativa
  v9.invalidateCaches();
  yearRpcCalls = 0;
  yearRpcFail = true;
  await v9.setDate('2027-01-01');
  const htmlYearErr = v9.view();
  v9.view(); // segunda renderização NÃO deve chamar RPC novamente
  assert.equal(yearRpcCalls, 1, `Não deve entrar em loop de erro (D59), chamadas=${yearRpcCalls}`);
  assert.ok(htmlYearErr.includes('Tentar de novo'), 'Banner de erro com botão Tentar de novo deve aparecer');
  console.log('✓ [D74/D57/D59-UI] Visão Ano consumiu calendar_year_summary (all=7, filterA2=2) e erro exibiu banner sem loop (calls=1).');
} finally {
  // Limpeza completa de TODOS os dados TESTE DEV + escolas e usuários sintéticos
  psql(`
    DROP TRIGGER IF EXISTS trg_test_dev_force_db_err ON public.calendar_lessons;
    DROP FUNCTION IF EXISTS public.test_dev_force_db_err();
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

console.log('\n=========================================================');
console.log('TODOS OS TESTES ISOLADOS D74, D75 E D78 PASSARAM!');
console.log('=========================================================');
