-- ==============================================================================
-- Campanella v8.8.0 — Função agregada para visão Anual do Calendário (Ano)
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.calendar_year_summary(
  p_school uuid,
  p_year int,
  p_teacher uuid DEFAULT NULL::uuid,
  p_student uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_isadmin boolean;
  v_own_teacher uuid;
  v_from date;
  v_to date;
  v_outcome jsonb;
BEGIN
  -- 1. Validação de licença da escola
  IF NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Periodo ou licenca invalida';
  END IF;

  v_isadmin := public.is_school_admin(p_school)
               OR current_user = 'postgres'
               OR nullif(current_setting('request.jwt.claim.role', true), '') = 'service_role';

  -- 2. Controle de acesso por perfil (admin vs docente)
  IF NOT v_isadmin THEN
    SELECT teacher_id INTO v_own_teacher
    FROM public.calendar_teacher_users
    WHERE user_id = auth.uid() AND school_id = p_school;

    IF v_own_teacher IS NULL OR (p_teacher IS NOT NULL AND p_teacher <> v_own_teacher)
       OR NOT EXISTS(SELECT 1 FROM public.teachers WHERE id = v_own_teacher AND active) THEN
      RAISE EXCEPTION 'Sem acesso a esta escola';
    END IF;
  END IF;

  -- 3. Limites do ano
  IF p_year IS NULL OR p_year < 2000 OR p_year > 2100 THEN
    RAISE EXCEPTION 'Ano invalido';
  END IF;

  v_from := make_date(p_year, 1, 1);
  v_to := make_date(p_year, 12, 31);

  -- 4. Agregação diária otimizada
  WITH daily_lessons AS (
    SELECT
      l.scheduled_date AS day_date,
      count(*) FILTER (WHERE l.status IN ('scheduled', 'reserved', 'completed', 'absent_consumed'))::int AS lessons,
      count(*) FILTER (WHERE l.status = 'completed')::int AS completed,
      count(*) FILTER (WHERE l.status = 'absent_consumed')::int AS absent,
      count(*) FILTER (WHERE l.status = 'needs_reschedule' OR (l.status = 'reserved' AND l.reservation_expires_at <= now()))::int AS pending,
      count(*) FILTER (WHERE l.status = 'cancelled')::int AS cancelled,
      count(*) FILTER (WHERE l.origin IN ('makeup', 'after_end'))::int AS makeup
    FROM public.calendar_lessons l
    JOIN public.contracts c ON c.id = l.contract_id
    WHERE l.school_id = p_school
      AND (v_isadmin OR l.teacher_id = v_own_teacher)
      AND (p_teacher IS NULL OR l.teacher_id = p_teacher)
      AND (p_student IS NULL OR c.student_id = p_student OR c.student2_id = p_student)
      AND l.scheduled_date BETWEEN v_from AND v_to
    GROUP BY l.scheduled_date
  ),
  daily_blocks AS (
    SELECT
      d::date AS day_date,
      bool_or(b.start_time IS NULL AND b.end_time IS NULL) AS blocked_full,
      (array_agg(b.reason ORDER BY b.created_at))[1] AS block_reason
    FROM public.calendar_blocks b
    CROSS JOIN LATERAL generate_series(
      greatest(b.start_date, v_from),
      least(b.end_date, v_to),
      '1 day'::interval
    ) AS d
    WHERE b.school_id = p_school
      AND b.cancelled_at IS NULL
      AND b.start_date <= v_to
      AND b.end_date >= v_from
      AND (b.teacher_id IS NULL OR (v_isadmin AND (p_teacher IS NULL OR b.teacher_id = p_teacher)) OR b.teacher_id = coalesce(p_teacher, v_own_teacher))
    GROUP BY d::date
  ),
  combined_days AS (
    SELECT
      coalesce(l.day_date, b.day_date) AS day_date,
      coalesce(l.lessons, 0) AS lessons,
      coalesce(l.completed, 0) AS completed,
      coalesce(l.absent, 0) AS absent,
      coalesce(l.pending, 0) AS pending,
      coalesce(l.cancelled, 0) AS cancelled,
      coalesce(l.makeup, 0) AS makeup,
      coalesce(b.blocked_full, false) AS blocked_full,
      b.block_reason
    FROM daily_lessons l
    FULL OUTER JOIN daily_blocks b ON b.day_date = l.day_date
  )
  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'date', to_char(c.day_date, 'YYYY-MM-DD'),
      'lessons', c.lessons,
      'completed', c.completed,
      'absent', c.absent,
      'pending', c.pending,
      'cancelled', c.cancelled,
      'makeup', c.makeup,
      'blocked_full', c.blocked_full,
      'block_reason', c.block_reason
    ) ORDER BY c.day_date
  ), '[]'::jsonb)
  INTO v_outcome
  FROM combined_days c;

  RETURN v_outcome;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.calendar_year_summary(uuid, int, uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.calendar_year_summary(uuid, int, uuid, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
