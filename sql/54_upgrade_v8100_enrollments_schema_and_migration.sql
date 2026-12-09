-- =============================================================================
-- Migration 54 — Campanella v8.10.0 — M23: Separação Estrutural MATRÍCULA x CONTRATO
-- Relação estritamente 1:1 (contracts.enrollment_id NOT NULL UNIQUE -> enrollments.id)
-- Idempotente, somente aditiva, sem apagar ou sobrescrever dados existentes.
-- =============================================================================

BEGIN;

-- 1. Função auxiliar pura para derivar o status da matrícula de forma idêntica ao enrollmentState() do front
CREATE OR REPLACE FUNCTION public.derive_enrollment_status(
  p_contract_status text,
  p_start_date date,
  p_end_date date,
  p_closure_reason text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path TO ''
AS $function$
DECLARE
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  IF p_contract_status = 'void' THEN
    RETURN 'cancelled';
  END IF;
  IF p_contract_status IN ('closed', 'superseded') THEN
    IF lower(coalesce(p_closure_reason, '')) IN ('rematricula_anterior', 'termino', 'term_end', 'fim_vigencia', 'migrado para turma em dupla')
       OR p_contract_status = 'superseded' THEN
      RETURN 'closed';
    END IF;
    -- Contratos encerrados manualmente antes da M23 aparecem como 'closed' para preservar 100% o status visível na migração
    RETURN 'closed';
  END IF;
  IF p_contract_status = 'signed' THEN
    IF p_start_date IS NOT NULL AND p_start_date > today_sp THEN
      RETURN 'scheduled';
    END IF;
    IF p_end_date IS NOT NULL AND p_end_date < today_sp THEN
      RETURN 'expired';
    END IF;
    RETURN 'active';
  END IF;
  -- draft, sent, pre_enrolled, ready_manual
  RETURN 'pending';
END;
$function$;

GRANT EXECUTE ON FUNCTION public.derive_enrollment_status(text, date, date, text) TO authenticated, service_role;

-- 2. Nova tabela public.enrollments (fonte da verdade da MATRÍCULA)
CREATE TABLE IF NOT EXISTS public.enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid REFERENCES public.students(id),
  student2_id uuid REFERENCES public.students(id),
  lead_id uuid REFERENCES public.leads(id),
  teacher_id uuid REFERENCES public.teachers(id),
  course text,
  course_id uuid, -- reservado para M13 (lista de cursos por escola)
  package_id uuid REFERENCES public.packages(id) ON DELETE SET NULL,
  package_name text,
  kind text NOT NULL DEFAULT 'individual' CHECK (kind IN ('individual', 'menor', 'dupla')),
  enrollment_mode text NOT NULL DEFAULT 'package' CHECK (enrollment_mode IN ('package', 'recurrence', 'custom')),
  lessons_count integer,
  weekly_frequency integer,
  start_date date,
  end_date date,
  schedule_from_date date,
  origin text NOT NULL DEFAULT 'new' CHECK (origin IN ('new', 'ongoing', 'preexisting', 'renewal')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scheduled', 'active', 'expired', 'closed', 'cancelled')),
  previous_enrollment_id uuid REFERENCES public.enrollments(id) ON DELETE SET NULL,
  schedule_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  ongoing_data jsonb,
  closed_at timestamptz,
  closure_reason text,
  cancellation_notice_at date,
  cancellation_effective_date date,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, id)
);

CREATE INDEX IF NOT EXISTS idx_enrollments_school_status ON public.enrollments (school_id, status);
CREATE INDEX IF NOT EXISTS idx_enrollments_school_student ON public.enrollments (school_id, student_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_school_student2 ON public.enrollments (school_id, student2_id) WHERE student2_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_enrollments_school_teacher ON public.enrollments (school_id, teacher_id) WHERE teacher_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_enrollments_school_lead ON public.enrollments (school_id, lead_id) WHERE lead_id IS NOT NULL;

-- Triggers padrão de segurança e updated_at (iguais aos de contracts)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname='public' AND p.proname='stamp_updated_at')
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'set_updated_at' AND tgrelid = 'public.enrollments'::regclass) THEN
    CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.enrollments FOR EACH ROW EXECUTE FUNCTION public.stamp_updated_at();
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname='public' AND p.proname='prevent_school_transfer')
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'prevent_school_transfer' AND tgrelid = 'public.enrollments'::regclass) THEN
    CREATE TRIGGER prevent_school_transfer BEFORE UPDATE ON public.enrollments FOR EACH ROW EXECUTE FUNCTION public.prevent_school_transfer();
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname='public' AND p.proname='enforce_school_license_write')
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'enforce_school_license_write' AND tgrelid = 'public.enrollments'::regclass) THEN
    CREATE TRIGGER enforce_school_license_write BEFORE INSERT OR UPDATE OR DELETE ON public.enrollments FOR EACH ROW EXECUTE FUNCTION public.enforce_school_license_write();
  END IF;
END $$;

-- RLS e GRANTs de public.enrollments (multi-escola estrito; sem DELETE direto por authenticated)
ALTER TABLE public.enrollments ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'enrollments' AND policyname = 'enrollments_member_select') THEN
    IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname='public' AND p.proname='calendar_is_teacher') THEN
      CREATE POLICY enrollments_member_select ON public.enrollments
        FOR SELECT TO authenticated
        USING (public.is_school_member(school_id) OR (teacher_id IS NOT NULL AND public.calendar_is_teacher(school_id, teacher_id)));
    ELSE
      CREATE POLICY enrollments_member_select ON public.enrollments
        FOR SELECT TO authenticated
        USING (public.is_school_member(school_id));
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'enrollments' AND policyname = 'enrollments_admin_insert') THEN
    CREATE POLICY enrollments_admin_insert ON public.enrollments
      FOR INSERT TO authenticated
      WITH CHECK (public.is_school_admin(school_id) AND public.has_active_school_license(school_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'enrollments' AND policyname = 'enrollments_admin_update') THEN
    CREATE POLICY enrollments_admin_update ON public.enrollments
      FOR UPDATE TO authenticated
      USING (public.is_school_admin(school_id) AND public.has_active_school_license(school_id))
      WITH CHECK (public.is_school_admin(school_id) AND public.has_active_school_license(school_id));
  END IF;
END $$;

REVOKE ALL ON TABLE public.enrollments FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON TABLE public.enrollments TO authenticated;
GRANT ALL ON TABLE public.enrollments TO service_role;

-- Garantir que authenticated não tem DELETE direto em contracts (somente via delete_enrollment_cascade)
REVOKE DELETE ON TABLE public.contracts FROM authenticated;

-- 3. Colunas enrollment_id nas tabelas existentes (aditivo, sem remover contract_id)
ALTER TABLE public.contracts ADD COLUMN IF NOT EXISTS enrollment_id uuid;
ALTER TABLE public.calendar_lessons ADD COLUMN IF NOT EXISTS enrollment_id uuid;
ALTER TABLE public.calendar_student_pauses ADD COLUMN IF NOT EXISTS enrollment_id uuid;
ALTER TABLE public.lesson_reports ADD COLUMN IF NOT EXISTS enrollment_id uuid;
ALTER TABLE public.calendar_legacy_adoptions ADD COLUMN IF NOT EXISTS enrollment_id uuid;

-- Amplia faixa da check constraint de lesson_number para suportar renumeração segura em dois passos (M22) mesmo até 500 aulas
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.calendar_lessons'::regclass
      AND conname = 'calendar_lessons_lesson_number_check'
  ) THEN
    ALTER TABLE public.calendar_lessons DROP CONSTRAINT calendar_lessons_lesson_number_check;
  END IF;
  ALTER TABLE public.calendar_lessons
    ADD CONSTRAINT calendar_lessons_lesson_number_check CHECK (lesson_number >= 1 AND lesson_number <= 2000);
END $$;

-- 4. MIGRAÇÃO IDEMPOTENTE DOS DADOS EXISTENTES (1 matrícula para cada contrato existente, sem apagar nem sobrescrever nada)
DO $$
DECLARE
  rec record;
  v_enr_id uuid;
  v_origin text;
  v_mode text;
  v_start date;
  v_end date;
  v_status text;
  v_teacher uuid;
  v_pkg uuid;
  v_lessons_cnt integer;
  v_weekly_freq integer;
  v_sched_data jsonb;
  v_ongoing jsonb;
BEGIN
  -- Libera lock_sent_contract apenas dentro desta transação de migração para gravar contracts.enrollment_id
  PERFORM set_config('campanella.allow_addendum', '1', true);
  PERFORM set_config('campanella.internal_purge', 'on', true);

  FOR rec IN
    SELECT c.*
      FROM public.contracts c
     WHERE c.enrollment_id IS NULL
     ORDER BY c.created_at ASC, c.id ASC
  LOOP
    v_start := NULLIF(rec.terms->>'start_date', '')::date;
    v_end := NULLIF(rec.terms->>'end_date', '')::date;
    v_teacher := CASE WHEN (rec.terms->>'teacher_id') ~* '^[0-9a-f-]{36}$' THEN (rec.terms->>'teacher_id')::uuid ELSE NULL END;
    IF v_teacher IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.teachers t WHERE t.id = v_teacher) THEN
      v_teacher := NULL;
    END IF;
    v_pkg := CASE WHEN (rec.terms->>'package_id') ~* '^[0-9a-f-]{36}$' THEN (rec.terms->>'package_id')::uuid ELSE NULL END;
    IF v_pkg IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.packages p WHERE p.id = v_pkg) THEN
      v_pkg := NULL;
    END IF;
    v_lessons_cnt := CASE WHEN (rec.terms->>'lessons_count') ~ '^\d+$' THEN (rec.terms->>'lessons_count')::integer ELSE NULL END;
    v_weekly_freq := CASE WHEN (rec.terms->>'weekly_frequency') ~ '^\d+$' THEN (rec.terms->>'weekly_frequency')::integer ELSE NULL END;

    v_mode := coalesce(NULLIF(rec.terms->>'enrollment_mode', ''), 'package');
    IF v_mode NOT IN ('package', 'recurrence', 'custom') THEN
      v_mode := 'package';
    END IF;

    v_origin := CASE
      WHEN rec.enrollment_origin = 'ongoing' OR (rec.terms->'ongoing') IS NOT NULL THEN 'ongoing'
      WHEN coalesce((rec.terms->>'is_preexisting_contract')::boolean, false) THEN 'preexisting'
      WHEN rec.previous_contract_id IS NOT NULL THEN 'renewal'
      ELSE 'new'
    END;

    v_status := public.derive_enrollment_status(rec.status, v_start, v_end, rec.closure_reason);

    v_sched_data := jsonb_strip_nulls(jsonb_build_object(
      'calendar_v6', rec.terms->'calendar_v6',
      'lesson_schedule', rec.terms->'lesson_schedule',
      'weekly_days', rec.terms->'weekly_days',
      'lesson_time', rec.terms->>'lesson_time'
    ));
    v_ongoing := rec.terms->'ongoing';

    INSERT INTO public.enrollments (
      school_id, student_id, student2_id, lead_id, teacher_id,
      course, package_id, package_name, kind, enrollment_mode,
      lessons_count, weekly_frequency, start_date, end_date, schedule_from_date,
      origin, status, schedule_data, ongoing_data,
      closed_at, closure_reason,
      cancellation_notice_at, cancellation_effective_date,
      created_by, created_at, updated_at
    ) VALUES (
      rec.school_id, rec.student_id, rec.student2_id, rec.lead_id, v_teacher,
      rec.terms->>'course', v_pkg, rec.terms->>'package_name',
      CASE WHEN rec.kind IN ('individual', 'menor', 'dupla') THEN rec.kind ELSE 'individual' END,
      v_mode,
      v_lessons_cnt, v_weekly_freq, v_start, v_end, rec.schedule_from_date,
      v_origin, v_status, coalesce(v_sched_data, '{}'::jsonb), v_ongoing,
      rec.closed_at, rec.closure_reason,
      NULLIF(rec.terms->>'cancellation_notice_at', '')::date,
      NULLIF(rec.terms->>'cancellation_effective_date', '')::date,
      rec.created_by, rec.created_at, coalesce(rec.updated_at, rec.created_at)
    )
    RETURNING id INTO v_enr_id;

    UPDATE public.contracts
       SET enrollment_id = v_enr_id
     WHERE id = rec.id;
  END LOOP;

  -- Backfill previous_enrollment_id para rematrículas
  UPDATE public.enrollments e
     SET previous_enrollment_id = prev_c.enrollment_id
    FROM public.contracts c
    JOIN public.contracts prev_c ON prev_c.id = c.previous_contract_id
   WHERE c.enrollment_id = e.id
     AND c.previous_contract_id IS NOT NULL
     AND e.previous_enrollment_id IS NULL;

  -- Backfill enrollment_id em todas as tabelas filhas ligadas a contract_id
  UPDATE public.calendar_lessons l
     SET enrollment_id = c.enrollment_id
    FROM public.contracts c
   WHERE c.id = l.contract_id
     AND l.enrollment_id IS NULL;

  UPDATE public.calendar_student_pauses p
     SET enrollment_id = c.enrollment_id
    FROM public.contracts c
   WHERE c.id = p.contract_id
     AND p.contract_id IS NOT NULL
     AND p.enrollment_id IS NULL;

  UPDATE public.lesson_reports r
     SET enrollment_id = c.enrollment_id
    FROM public.contracts c
   WHERE c.id = r.contract_id
     AND r.enrollment_id IS NULL;

  UPDATE public.calendar_legacy_adoptions a
     SET enrollment_id = c.enrollment_id
    FROM public.contracts c
   WHERE c.id = a.contract_id
     AND a.enrollment_id IS NULL;

  PERFORM set_config('campanella.allow_addendum', '', true);
  PERFORM set_config('campanella.internal_purge', '', true);
END $$;

-- 5. Garantir relação estrita 1:1 no banco (NOT NULL + UNIQUE + FK) e FKs nas tabelas filhas
ALTER TABLE public.contracts ALTER COLUMN enrollment_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.contracts'::regclass AND conname = 'contracts_enrollment_id_key') THEN
    ALTER TABLE public.contracts ADD CONSTRAINT contracts_enrollment_id_key UNIQUE (enrollment_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.contracts'::regclass AND conname = 'contracts_enrollment_id_fkey') THEN
    ALTER TABLE public.contracts ADD CONSTRAINT contracts_enrollment_id_fkey
      FOREIGN KEY (enrollment_id) REFERENCES public.enrollments(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.contracts'::regclass AND conname = 'fk_contracts_enrollment_id_school') THEN
    ALTER TABLE public.contracts ADD CONSTRAINT fk_contracts_enrollment_id_school
      FOREIGN KEY (school_id, enrollment_id) REFERENCES public.enrollments(school_id, id);
  END IF;

  -- calendar_lessons
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.calendar_lessons'::regclass AND conname = 'calendar_lessons_enrollment_id_fkey') THEN
    ALTER TABLE public.calendar_lessons ADD CONSTRAINT calendar_lessons_enrollment_id_fkey
      FOREIGN KEY (enrollment_id) REFERENCES public.enrollments(id) ON DELETE CASCADE;
  END IF;
  ALTER TABLE public.calendar_lessons ALTER COLUMN enrollment_id SET NOT NULL;

  -- calendar_student_pauses (contract_id é nullable nesta tabela; enrollment_id acompanha)
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.calendar_student_pauses'::regclass AND conname = 'calendar_student_pauses_enrollment_id_fkey') THEN
    ALTER TABLE public.calendar_student_pauses ADD CONSTRAINT calendar_student_pauses_enrollment_id_fkey
      FOREIGN KEY (enrollment_id) REFERENCES public.enrollments(id) ON DELETE SET NULL;
  END IF;

  -- lesson_reports
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.lesson_reports'::regclass AND conname = 'lesson_reports_enrollment_id_fkey') THEN
    ALTER TABLE public.lesson_reports ADD CONSTRAINT lesson_reports_enrollment_id_fkey
      FOREIGN KEY (enrollment_id) REFERENCES public.enrollments(id) ON DELETE CASCADE;
  END IF;
  ALTER TABLE public.lesson_reports ALTER COLUMN enrollment_id SET NOT NULL;

  -- calendar_legacy_adoptions
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.calendar_legacy_adoptions'::regclass AND conname = 'calendar_legacy_adoptions_enrollment_id_fkey') THEN
    ALTER TABLE public.calendar_legacy_adoptions ADD CONSTRAINT calendar_legacy_adoptions_enrollment_id_fkey
      FOREIGN KEY (enrollment_id) REFERENCES public.enrollments(id) ON DELETE CASCADE;
  END IF;
  ALTER TABLE public.calendar_legacy_adoptions ALTER COLUMN enrollment_id SET NOT NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_calendar_lessons_enrollment ON public.calendar_lessons (school_id, enrollment_id);
CREATE INDEX IF NOT EXISTS idx_lesson_reports_enrollment ON public.lesson_reports (school_id, enrollment_id);
CREATE INDEX IF NOT EXISTS idx_calendar_student_pauses_enrollment ON public.calendar_student_pauses (school_id, enrollment_id) WHERE enrollment_id IS NOT NULL;

-- 6. Triggers 1:1 automáticos (qualquer inserção em contracts garante sua matrícula 1:1; assinatura/encerramento sincronizam)
CREATE OR REPLACE FUNCTION public.trg_contracts_ensure_enrollment_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_enr_id uuid;
  v_prev_enr uuid;
  v_start date;
  v_end date;
  v_teacher uuid;
  v_pkg uuid;
  v_lessons_cnt integer;
  v_weekly_freq integer;
  v_mode text;
  v_origin text;
  v_status text;
  v_sched_data jsonb;
BEGIN
  IF NEW.enrollment_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_start := NULLIF(NEW.terms->>'start_date', '')::date;
  v_end := NULLIF(NEW.terms->>'end_date', '')::date;
  v_teacher := CASE WHEN (NEW.terms->>'teacher_id') ~* '^[0-9a-f-]{36}$' THEN (NEW.terms->>'teacher_id')::uuid ELSE NULL END;
  IF v_teacher IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.teachers t WHERE t.id = v_teacher) THEN
    v_teacher := NULL;
  END IF;
  v_pkg := CASE WHEN (NEW.terms->>'package_id') ~* '^[0-9a-f-]{36}$' THEN (NEW.terms->>'package_id')::uuid ELSE NULL END;
  IF v_pkg IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.packages p WHERE p.id = v_pkg) THEN
    v_pkg := NULL;
  END IF;
  v_lessons_cnt := CASE WHEN (NEW.terms->>'lessons_count') ~ '^\d+$' THEN (NEW.terms->>'lessons_count')::integer ELSE NULL END;
  v_weekly_freq := CASE WHEN (NEW.terms->>'weekly_frequency') ~ '^\d+$' THEN (NEW.terms->>'weekly_frequency')::integer ELSE NULL END;

  v_mode := coalesce(NULLIF(NEW.terms->>'enrollment_mode', ''), 'package');
  IF v_mode NOT IN ('package', 'recurrence', 'custom') THEN v_mode := 'package'; END IF;

  v_origin := CASE
    WHEN NEW.enrollment_origin = 'ongoing' OR (NEW.terms->'ongoing') IS NOT NULL THEN 'ongoing'
    WHEN coalesce((NEW.terms->>'is_preexisting_contract')::boolean, false) THEN 'preexisting'
    WHEN NEW.previous_contract_id IS NOT NULL THEN 'renewal'
    ELSE 'new'
  END;

  v_status := public.derive_enrollment_status(NEW.status, v_start, v_end, NEW.closure_reason);

  IF NEW.previous_contract_id IS NOT NULL THEN
    SELECT c0.enrollment_id INTO v_prev_enr
      FROM public.contracts c0
     WHERE c0.id = NEW.previous_contract_id AND c0.school_id = NEW.school_id;
  END IF;

  v_sched_data := jsonb_strip_nulls(jsonb_build_object(
    'calendar_v6', NEW.terms->'calendar_v6',
    'lesson_schedule', NEW.terms->'lesson_schedule',
    'weekly_days', NEW.terms->'weekly_days',
    'lesson_time', NEW.terms->>'lesson_time'
  ));

  INSERT INTO public.enrollments (
    school_id, student_id, student2_id, lead_id, teacher_id,
    course, package_id, package_name, kind, enrollment_mode,
    lessons_count, weekly_frequency, start_date, end_date, schedule_from_date,
    origin, status, previous_enrollment_id, schedule_data, ongoing_data,
    closed_at, closure_reason, created_by
  ) VALUES (
    NEW.school_id, NEW.student_id, NEW.student2_id, NEW.lead_id, v_teacher,
    NEW.terms->>'course', v_pkg, NEW.terms->>'package_name',
    CASE WHEN NEW.kind IN ('individual', 'menor', 'dupla') THEN NEW.kind ELSE 'individual' END,
    v_mode,
    v_lessons_cnt, v_weekly_freq, v_start, v_end, NEW.schedule_from_date,
    v_origin, v_status, v_prev_enr, coalesce(v_sched_data, '{}'::jsonb), NEW.terms->'ongoing',
    NEW.closed_at, NEW.closure_reason, NEW.created_by
  )
  RETURNING id INTO v_enr_id;

  NEW.enrollment_id := v_enr_id;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS aa_contracts_ensure_enrollment ON public.contracts;
CREATE TRIGGER aa_contracts_ensure_enrollment
  BEFORE INSERT ON public.contracts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_contracts_ensure_enrollment_fn();

CREATE OR REPLACE FUNCTION public.trg_contracts_sync_enrollment_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_start date;
  v_end date;
  v_new_status text;
  v_cur_enr_status text;
BEGIN
  IF NEW.enrollment_id IS NULL THEN RETURN NEW; END IF;

  SELECT status INTO v_cur_enr_status FROM public.enrollments WHERE id = NEW.enrollment_id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  v_start := NULLIF(NEW.terms->>'start_date', '')::date;
  v_end := NULLIF(NEW.terms->>'end_date', '')::date;

  -- Preserva 'cancelled' se a matrícula já foi explicitamente marcada como cancelada (ex.: close_enrollment)
  IF NEW.status = 'void' THEN
    v_new_status := 'cancelled';
  ELSIF NEW.status IN ('closed', 'superseded') AND v_cur_enr_status = 'cancelled' THEN
    v_new_status := 'cancelled';
  ELSE
    v_new_status := public.derive_enrollment_status(NEW.status, v_start, v_end, NEW.closure_reason);
  END IF;

  UPDATE public.enrollments
     SET student_id = coalesce(NEW.student_id, student_id),
         student2_id = coalesce(NEW.student2_id, student2_id),
         status = v_new_status,
         closed_at = coalesce(NEW.closed_at, closed_at),
         closure_reason = coalesce(NEW.closure_reason, closure_reason),
         cancellation_notice_at = coalesce(NULLIF(NEW.terms->>'cancellation_notice_at', '')::date, cancellation_notice_at),
         cancellation_effective_date = coalesce(NULLIF(NEW.terms->>'cancellation_effective_date', '')::date, cancellation_effective_date),
         updated_at = now()
   WHERE id = NEW.enrollment_id;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_contracts_sync_enrollment ON public.contracts;
CREATE TRIGGER trg_contracts_sync_enrollment
  AFTER UPDATE OF status, student_id, student2_id, closed_at, closure_reason ON public.contracts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_contracts_sync_enrollment_fn();

-- Trigger utilitário para anexar enrollment_id automaticamente nas tabelas filhas quando inserido apenas contract_id
CREATE OR REPLACE FUNCTION public.trg_attach_enrollment_from_contract_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.enrollment_id IS NULL AND NEW.contract_id IS NOT NULL THEN
    SELECT c.enrollment_id INTO NEW.enrollment_id
      FROM public.contracts c
     WHERE c.id = NEW.contract_id;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS aa_calendar_lessons_attach_enrollment ON public.calendar_lessons;
CREATE TRIGGER aa_calendar_lessons_attach_enrollment
  BEFORE INSERT ON public.calendar_lessons
  FOR EACH ROW EXECUTE FUNCTION public.trg_attach_enrollment_from_contract_fn();

DROP TRIGGER IF EXISTS aa_calendar_pauses_attach_enrollment ON public.calendar_student_pauses;
CREATE TRIGGER aa_calendar_pauses_attach_enrollment
  BEFORE INSERT ON public.calendar_student_pauses
  FOR EACH ROW EXECUTE FUNCTION public.trg_attach_enrollment_from_contract_fn();

DROP TRIGGER IF EXISTS aa_lesson_reports_attach_enrollment ON public.lesson_reports;
CREATE TRIGGER aa_lesson_reports_attach_enrollment
  BEFORE INSERT ON public.lesson_reports
  FOR EACH ROW EXECUTE FUNCTION public.trg_attach_enrollment_from_contract_fn();

DROP TRIGGER IF EXISTS aa_legacy_adoptions_attach_enrollment ON public.calendar_legacy_adoptions;
CREATE TRIGGER aa_legacy_adoptions_attach_enrollment
  BEFORE INSERT ON public.calendar_legacy_adoptions
  FOR EACH ROW EXECUTE FUNCTION public.trg_attach_enrollment_from_contract_fn();

-- 7. M23 — Imutabilidade reforçada de contrato assinado (somente funções oficiais com allow_addendum='1' alteram regras/status)
CREATE OR REPLACE FUNCTION public.lock_sent_contract()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  IF coalesce(current_setting('campanella.allow_addendum', true), '') = '1' THEN
    RETURN NEW;
  END IF;

  -- Vínculo 1:1 não pode ser trocado após criação
  IF OLD.enrollment_id IS NOT NULL AND NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id THEN
    RAISE EXCEPTION 'Vinculo contrato-matricula nao pode ser alterado';
  END IF;

  -- Contrato assinado é imutável por fora das funções oficiais (aditivo / encerramento / rematrícula)
  IF OLD.status = 'signed' THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.terms IS DISTINCT FROM OLD.terms
       OR NEW.template_html IS DISTINCT FROM OLD.template_html
       OR NEW.template_version IS DISTINCT FROM OLD.template_version
       OR NEW.owner_name IS DISTINCT FROM OLD.owner_name
       OR NEW.owner_signature_png IS DISTINCT FROM OLD.owner_signature_png
       OR NEW.contract_type_id IS DISTINCT FROM OLD.contract_type_id
       OR NEW.signed_at IS DISTINCT FROM OLD.signed_at
       OR NEW.signed_name IS DISTINCT FROM OLD.signed_name
       OR NEW.signed_hash IS DISTINCT FROM OLD.signed_hash
       OR NEW.signature_png IS DISTINCT FROM OLD.signature_png
       OR NEW.signed_document_html IS DISTINCT FROM OLD.signed_document_html
       OR NEW.student_snapshot IS DISTINCT FROM OLD.student_snapshot
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.closed_at IS DISTINCT FROM OLD.closed_at
       OR NEW.closure_reason IS DISTINCT FROM OLD.closure_reason
    THEN
      RAISE EXCEPTION 'Contrato assinado nao pode ser alterado diretamente. Use Aditivo ou Encerrar/Cancelar matricula.';
    END IF;
    RETURN NEW;
  END IF;

  -- Antes de assinar, após envio (sent/pre_enrolled/ready_manual), conteúdo contratual continua bloqueado
  IF OLD.status <> 'draft' AND (
     NEW.terms IS DISTINCT FROM OLD.terms OR
     NEW.template_html IS DISTINCT FROM OLD.template_html OR
     NEW.template_version IS DISTINCT FROM OLD.template_version OR
     NEW.owner_name IS DISTINCT FROM OLD.owner_name OR
     NEW.owner_signature_png IS DISTINCT FROM OLD.owner_signature_png OR
     NEW.contract_type_id IS DISTINCT FROM OLD.contract_type_id
  ) THEN
    RAISE EXCEPTION 'Conteudo do contrato nao pode mudar apos envio';
  END IF;

  -- Proíbe cancelar contrato diretamente (status='void') fora das funções oficiais de matrícula
  IF NEW.status = 'void' AND OLD.status IS DISTINCT FROM 'void' THEN
    RAISE EXCEPTION 'Nao e permitido cancelar o contrato isoladamente. Use Cancelar matricula.';
  END IF;

  RETURN NEW;
END;
$function$;

COMMIT;

NOTIFY pgrst, 'reload schema';
