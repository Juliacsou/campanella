-- ==============================================================================
-- Campanella v8.9.3 — Correções D74 e D75 (segurança calendar_year_summary e
-- propagação de erro em calendar_cancel_lesson)
-- Aditiva e idempotente. NÃO altera sql/44 nem sql/48. NÃO inicia Fase 6.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- D74: calendar_year_summary — remove current_user = 'postgres' em SECURITY DEFINER
-- e revoga EXECUTE de PUBLIC e anon (alinhado ao modelo das RPCs de pausa da v8.9.2)
-- ------------------------------------------------------------------------------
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

  IF auth.role() IN ('service_role', 'postgres') OR session_user IN ('postgres', 'supabase_admin') THEN
    v_isadmin := true;
  ELSE
    v_isadmin := public.is_school_admin(p_school);
  END IF;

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

REVOKE ALL ON FUNCTION public.calendar_year_summary(uuid, int, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_year_summary(uuid, int, uuid, uuid) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- D75: calendar_cancel_lesson — remove EXCEPTION WHEN OTHERS no ramo de pacote.
-- Apenas as duas exceções explícitas de ausência de horário fixo/vaga de
-- calendar_skip_lesson acionam o fallback para needs_reschedule; qualquer outro
-- erro (permissão, contrato encerrado, lock, erro de banco, etc.) é propagado.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.calendar_cancel_lesson(
  p_lesson uuid,
  p_reason text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  l public.calendar_lessons%ROWTYPE;
  c public.contracts%ROWTYPE;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  mode_ text;
  reason_txt text;
  skip_res jsonb;
  new_date date;
BEGIN
  SELECT * INTO l FROM public.calendar_lessons WHERE id = p_lesson FOR UPDATE;
  IF NOT FOUND OR NOT public.calendar_can_manage(l.school_id, l.teacher_id) THEN
    RAISE EXCEPTION 'Aula indisponível';
  END IF;

  IF NOT public.has_active_school_license(l.school_id) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  IF l.status NOT IN ('scheduled', 'reserved', 'needs_reschedule') THEN
    RAISE EXCEPTION 'Não é possível cancelar aula já realizada, falta contabilizada ou já cancelada.';
  END IF;

  IF l.scheduled_date IS NOT NULL AND l.scheduled_date < today_sp THEN
    RAISE EXCEPTION 'Não é possível cancelar uma aula passada.';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = l.contract_id AND school_id = l.school_id;
  mode_ := coalesce(c.terms->>'enrollment_mode', 'package');
  reason_txt := nullif(left(btrim(coalesce(p_reason, '')), 300), '');

  IF mode_ = 'recurrence' THEN
    -- Na recorrência, cancelar encerra a aula sem crédito de pacote
    UPDATE public.calendar_lessons
       SET status = 'cancelled',
           scheduled_date = NULL,
           start_time = NULL,
           updated_at = now()
     WHERE id = l.id;

    INSERT INTO public.calendar_lesson_history(
      school_id, lesson_id, actor_id, event, old_date, old_time, note
    ) VALUES (
      l.school_id, l.id, auth.uid(), 'cancelled', l.scheduled_date, l.start_time,
      coalesce(reason_txt, 'Aula cancelada (recorrência)')
    );

    RETURN jsonb_build_object('success', true, 'id', p_lesson, 'action', 'cancelled', 'mode', 'recurrence');
  ELSE
    -- Em pacote fechado: não consome nem perde aula do saldo.
    -- Empurra para o final do pacote via calendar_skip_lesson; apenas quando
    -- calendar_skip_lesson sinaliza ausência de horário fixo/vaga, deixa a reagendar.
    -- Qualquer outro erro é propagado sem alterar a aula.
    BEGIN
      skip_res := public.calendar_skip_lesson(
        p_lesson,
        coalesce(reason_txt, 'Aula cancelada — realocada para o final do pacote'),
        false
      );
      new_date := (skip_res->>'new_date')::date;

      IF new_date IS NOT NULL AND c.terms->>'end_date' IS NOT NULL AND new_date > (c.terms->>'end_date')::date THEN
        PERFORM set_config('campanella.allow_addendum', '1', true);
        UPDATE public.contracts
           SET terms = jsonb_set(terms, '{end_date}', to_jsonb(to_char(new_date, 'YYYY-MM-DD')))
         WHERE id = c.id;
      END IF;

      RETURN jsonb_build_object(
        'success', true,
        'id', p_lesson,
        'action', 'pushed_to_end',
        'mode', 'package',
        'new_date', skip_res->>'new_date',
        'new_time', skip_res->>'new_time'
      );
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM IN (
        'Nao foi possivel identificar o horario semanal fixo do aluno para adicionar a aula ao final.',
        'Nao foi possivel encontrar uma nova data disponivel no final do cronograma.',
        'Nao existem horarios livres suficientes no intervalo de calculo. Verifique ferias, grade e outros alunos.'
      ) THEN
        UPDATE public.calendar_lessons
           SET status = 'needs_reschedule',
               scheduled_date = NULL,
               start_time = NULL,
               updated_at = now()
         WHERE id = l.id;

        INSERT INTO public.calendar_lesson_history(
          school_id, lesson_id, actor_id, event, old_date, old_time, note
        ) VALUES (
          l.school_id, l.id, auth.uid(), 'cancelled_pending_reschedule', l.scheduled_date, l.start_time,
          coalesce(reason_txt, 'Aula cancelada no pacote — mantida para reagendamento')
        );

        RETURN jsonb_build_object('success', true, 'id', p_lesson, 'action', 'needs_reschedule', 'mode', 'package');
      END IF;
      RAISE;
    END;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.calendar_cancel_lesson(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_cancel_lesson(uuid, text) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
