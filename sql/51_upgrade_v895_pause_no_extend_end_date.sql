-- ==============================================================================
-- Campanella v8.9.5 — Correção C.6 / D76 na Pausa do Aluno:
-- calendar_create_student_pause e calendar_student_pause_impact NUNCA alteram
-- contracts.terms.end_date. Aulas pausadas cuja nova data ultrapassaria o
-- término atual ficam pendentes (needs_reschedule) dentro da vigência atual.
-- Aditiva e idempotente. NÃO altera sql/48, sql/49 nem sql/50. NÃO inicia Fase 6.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.calendar_student_pause_impact(p_school uuid, p_student uuid, p_from date, p_to date, p_mode text DEFAULT 'push'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  c record;
  l record;
  t_id uuid;
  target_slots uuid[];
  contract_mode text;
  effective_mode text;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  past_skipped_count integer := 0;
  future_lessons jsonb := '[]'::jsonb;
  future_count integer := 0;
  last_contract_date date;
  start_search date;
  forecast jsonb;
  sim_list jsonb := '[]'::jsonb;
  sim_item jsonb;
  idx integer := 0;
  partner_name text;
  result_lessons jsonb := '[]'::jsonb;
  current_end_date date;
BEGIN
  IF NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  IF auth.role() IN ('service_role', 'postgres') OR session_user IN ('postgres', 'supabase_admin') THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(p_school);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = p_school AND tu.user_id = auth.uid();
    IF own_teacher IS NULL THEN
      RAISE EXCEPTION 'Acesso negado';
    END IF;
  END IF;

  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_from < '2000-01-01'::date THEN
    RAISE EXCEPTION 'Confira o período da pausa do aluno';
  END IF;

  IF NOT isadmin AND p_from < today_sp THEN
    RAISE EXCEPTION 'Professor não pode criar pausa com data de início no passado.';
  END IF;

  SELECT * INTO c FROM public.contracts
   WHERE school_id = p_school
     AND (student_id = p_student OR student2_id = p_student)
     AND status IN ('signed', 'ready_manual', 'sent', 'pre_enrolled')
   ORDER BY (status = 'signed') DESC, created_at DESC
   LIMIT 1;

  IF c.id IS NULL THEN
    RAISE EXCEPTION 'Nenhum contrato ativo encontrado para este aluno';
  END IF;

  t_id := coalesce((c.terms->>'teacher_id')::uuid, (SELECT calendar_teacher_id FROM public.students WHERE id = p_student));
  IF t_id IS NULL THEN
    SELECT teacher_id INTO t_id FROM public.calendar_lessons WHERE school_id = p_school AND contract_id = c.id LIMIT 1;
  END IF;

  IF NOT isadmin AND (t_id IS NULL OR t_id <> own_teacher) THEN
    RAISE EXCEPTION 'Você só pode criar pausa para seus próprios alunos';
  END IF;

  IF c.kind = 'dupla' THEN
    SELECT full_name INTO partner_name
      FROM public.students
     WHERE id = CASE WHEN c.student_id = p_student THEN c.student2_id ELSE c.student_id END;
  END IF;

  contract_mode := coalesce(c.terms->>'enrollment_mode', 'package');
  current_end_date := CASE WHEN nullif(c.terms->>'end_date', '') IS NOT NULL THEN (c.terms->>'end_date')::date ELSE NULL END;
  IF contract_mode = 'recurrence' THEN
    effective_mode := 'cancel';
  ELSIF p_mode = 'reschedule' THEN
    effective_mode := 'reschedule';
  ELSE
    effective_mode := 'push';
  END IF;

  SELECT count(*)::int INTO past_skipped_count
    FROM public.calendar_lessons cl
   WHERE cl.school_id = p_school
     AND cl.contract_id = c.id
     AND cl.status IN ('scheduled', 'reserved', 'completed', 'absent_consumed')
     AND cl.scheduled_date BETWEEN p_from AND least(p_to, today_sp - 1);

  -- Identificar slots habituais para simulação do modo push
  IF effective_mode = 'push' THEN
    SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_slots sl
      JOIN public.students st ON st.id = p_student AND st.school_id = p_school
     WHERE sl.school_id = p_school
       AND (t_id IS NULL OR sl.teacher_id = t_id)
       AND sl.active AND sl.slot_date IS NULL
       AND sl.id = ANY(coalesce(st.calendar_slot_ids, '{}'::uuid[]));

    IF coalesce(cardinality(target_slots), 0) = 0 THEN
      SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
        INTO target_slots
        FROM public.calendar_slots sl
       WHERE sl.school_id = p_school
         AND (t_id IS NULL OR sl.teacher_id = t_id)
         AND sl.active AND sl.slot_date IS NULL
         AND sl.id IN (
           SELECT (jsonb_array_elements_text(coalesce(c.terms->'calendar_v6'->'slot_ids', '[]'::jsonb)))::uuid
         );
    END IF;

    IF coalesce(cardinality(target_slots), 0) = 0 THEN
      SELECT coalesce(array_agg(DISTINCT sl.id), '{}'::uuid[])
        INTO target_slots
        FROM public.calendar_lessons l2
        JOIN public.calendar_slots sl ON sl.id = l2.slot_id
       WHERE l2.school_id = p_school
         AND l2.contract_id = c.id
         AND (t_id IS NULL OR sl.teacher_id = t_id)
         AND sl.active AND sl.slot_date IS NULL;
    END IF;
  END IF;

  SELECT count(*)::int INTO future_count
    FROM public.calendar_lessons cl
   WHERE cl.school_id = p_school
     AND cl.contract_id = c.id
     AND cl.status IN ('scheduled', 'reserved')
     AND cl.scheduled_date >= today_sp
     AND cl.scheduled_date BETWEEN p_from AND p_to;

  IF effective_mode = 'push' AND future_count > 0 AND coalesce(cardinality(target_slots), 0) > 0 AND t_id IS NOT NULL THEN
    SELECT max(coalesce(l2.scheduled_date, l2.original_date))
      INTO last_contract_date
      FROM public.calendar_lessons l2
     WHERE l2.school_id = p_school
       AND l2.contract_id = c.id
       AND l2.status IN ('scheduled', 'reserved', 'completed', 'absent_consumed');

    start_search := greatest(coalesce(last_contract_date, p_to), p_to + 1);
    BEGIN
      forecast := public.calendar_preview(p_school, t_id, start_search, future_count, target_slots);
      sim_list := coalesce(forecast->'lessons', '[]'::jsonb);
    EXCEPTION WHEN OTHERS THEN
      sim_list := '[]'::jsonb;
    END;
  END IF;

  FOR l IN
    SELECT cl.*
      FROM public.calendar_lessons cl
     WHERE cl.school_id = p_school
       AND cl.contract_id = c.id
       AND cl.status IN ('scheduled', 'reserved')
       AND cl.scheduled_date >= today_sp
       AND cl.scheduled_date BETWEEN p_from AND p_to
     ORDER BY cl.scheduled_date ASC, cl.start_time ASC
  LOOP
    IF effective_mode = 'cancel' THEN
      result_lessons := result_lessons || jsonb_build_object(
        'lesson_id', l.id,
        'lesson_number', l.lesson_number,
        'old_date', l.scheduled_date,
        'old_time', to_char(l.start_time, 'HH24:MI'),
        'outcome', 'cancel',
        'new_date', NULL,
        'new_time', NULL
      );
    ELSIF effective_mode = 'reschedule' THEN
      result_lessons := result_lessons || jsonb_build_object(
        'lesson_id', l.id,
        'lesson_number', l.lesson_number,
        'old_date', l.scheduled_date,
        'old_time', to_char(l.start_time, 'HH24:MI'),
        'outcome', 'reschedule',
        'new_date', NULL,
        'new_time', NULL
      );
    ELSE
      sim_item := sim_list->idx;
      IF sim_item IS NOT NULL AND (current_end_date IS NULL OR (sim_item->>'date')::date <= current_end_date) THEN
        result_lessons := result_lessons || jsonb_build_object(
          'lesson_id', l.id,
          'lesson_number', l.lesson_number,
          'old_date', l.scheduled_date,
          'old_time', to_char(l.start_time, 'HH24:MI'),
          'outcome', 'push',
          'new_date', sim_item->>'date',
          'new_time', sim_item->>'time'
        );
      ELSE
        result_lessons := result_lessons || jsonb_build_object(
          'lesson_id', l.id,
          'lesson_number', l.lesson_number,
          'old_date', l.scheduled_date,
          'old_time', to_char(l.start_time, 'HH24:MI'),
          'outcome', 'reschedule',
          'new_date', NULL,
          'new_time', NULL
        );
      END IF;
      idx := idx + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'contract_id', c.id,
    'contract_end_date', current_end_date,
    'contract_mode', contract_mode,
    'effective_mode', effective_mode,
    'is_duo', (c.kind = 'dupla'),
    'partner_name', partner_name,
    'is_past_range', (p_from < today_sp),
    'past_skipped_count', past_skipped_count,
    'affected_count', jsonb_array_length(result_lessons),
    'lessons', result_lessons
  );
END;
$function$
;

REVOKE ALL ON FUNCTION public.calendar_student_pause_impact(uuid, uuid, date, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_student_pause_impact(uuid, uuid, date, date, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.calendar_create_student_pause(p_school uuid, p_student uuid, p_from date, p_to date, p_reason text, p_mode text DEFAULT 'push'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  pause_id uuid;
  isadmin boolean;
  own_teacher uuid;
  c record;
  l record;
  t_id uuid;
  target_slots uuid[];
  mode_ text;
  action_mode text;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  affected_list jsonb := '[]'::jsonb;
  pushed_count integer := 0;
  reschedule_count integer := 0;
  cancelled_count integer := 0;
  last_contract_date date;
  start_search date;
  forecast jsonb;
  new_row jsonb;
  new_date date;
  new_time time;
  new_duration integer;
  new_slot_id uuid;
  max_num integer;
  current_end_date date;
BEGIN
  IF NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  IF auth.role() IN ('service_role', 'postgres') OR session_user IN ('postgres', 'supabase_admin') THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(p_school);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = p_school AND tu.user_id = auth.uid();
    IF own_teacher IS NULL THEN
      RAISE EXCEPTION 'Acesso negado';
    END IF;
  END IF;

  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_from < '2000-01-01'::date
     OR length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 2 AND 140 THEN
    RAISE EXCEPTION 'Confira o período e o motivo da pausa do aluno';
  END IF;

  IF NOT isadmin AND p_from < today_sp THEN
    RAISE EXCEPTION 'Professor não pode criar pausa com data de início no passado.';
  END IF;

  SELECT * INTO c FROM public.contracts
   WHERE school_id = p_school
     AND (student_id = p_student OR student2_id = p_student)
     AND status IN ('signed', 'ready_manual', 'sent', 'pre_enrolled')
   ORDER BY (status = 'signed') DESC, created_at DESC
   LIMIT 1;

  IF c.id IS NULL THEN
    RAISE EXCEPTION 'Nenhum contrato ativo encontrado para este aluno';
  END IF;

  t_id := coalesce((c.terms->>'teacher_id')::uuid, (SELECT calendar_teacher_id FROM public.students WHERE id = p_student));
  IF t_id IS NULL THEN
    SELECT teacher_id INTO t_id FROM public.calendar_lessons WHERE school_id = p_school AND contract_id = c.id LIMIT 1;
  END IF;

  IF NOT isadmin AND (t_id IS NULL OR t_id <> own_teacher) THEN
    RAISE EXCEPTION 'Você só pode criar pausa para seus próprios alunos';
  END IF;

  mode_ := coalesce(c.terms->>'enrollment_mode', 'package');
  IF mode_ = 'recurrence' THEN
    action_mode := 'cancel';
  ELSIF p_mode = 'reschedule' THEN
    action_mode := 'reschedule';
  ELSE
    action_mode := 'push';
  END IF;

  current_end_date := CASE WHEN c.terms->>'end_date' IS NOT NULL AND c.terms->>'end_date' <> '' THEN (c.terms->>'end_date')::date ELSE NULL END;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_school::text, 101));
  IF t_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(t_id::text, 0));
  END IF;

  -- 1. Identificar os horários semanais habituais do aluno
  IF action_mode = 'push' THEN
    SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_slots sl
      JOIN public.students st ON st.id = p_student AND st.school_id = p_school
     WHERE sl.school_id = p_school
       AND (t_id IS NULL OR sl.teacher_id = t_id)
       AND sl.active
       AND sl.slot_date IS NULL
       AND sl.id = ANY(coalesce(st.calendar_slot_ids, '{}'::uuid[]));

    IF coalesce(cardinality(target_slots), 0) = 0 THEN
      SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
        INTO target_slots
        FROM public.calendar_slots sl
       WHERE sl.school_id = p_school
         AND (t_id IS NULL OR sl.teacher_id = t_id)
         AND sl.active
         AND sl.slot_date IS NULL
         AND sl.id IN (
           SELECT (jsonb_array_elements_text(coalesce(c.terms->'calendar_v6'->'slot_ids', '[]'::jsonb)))::uuid
         );
    END IF;

    IF coalesce(cardinality(target_slots), 0) = 0 THEN
      SELECT coalesce(array_agg(DISTINCT sl.id), '{}'::uuid[])
        INTO target_slots
        FROM public.calendar_lessons l2
        JOIN public.calendar_slots sl ON sl.id = l2.slot_id
       WHERE l2.school_id = p_school
         AND l2.contract_id = c.id
         AND (t_id IS NULL OR sl.teacher_id = t_id)
         AND sl.active
         AND sl.slot_date IS NULL;
    END IF;
  END IF;

  -- 2. Insere a pausa
  INSERT INTO public.calendar_student_pauses (
    school_id, student_id, contract_id, teacher_id, start_date, end_date, reason, created_by
  ) VALUES (
    p_school, p_student, c.id, t_id, p_from, p_to, btrim(p_reason), auth.uid()
  ) RETURNING id INTO pause_id;

  -- 3. Processar APENAS aulas FUTURAS (scheduled_date >= hoje em America/Sao_Paulo) dentro do período
  FOR l IN
    SELECT cl.*
      FROM public.calendar_lessons cl
     WHERE cl.school_id = p_school
       AND cl.contract_id = c.id
       AND cl.status IN ('scheduled', 'reserved')
       AND cl.scheduled_date >= today_sp
       AND cl.scheduled_date BETWEEN p_from AND p_to
     ORDER BY cl.scheduled_date ASC, cl.start_time ASC
     FOR UPDATE OF cl
  LOOP
    IF action_mode = 'cancel' THEN
      UPDATE public.calendar_lessons
         SET status = 'cancelled',
             scheduled_date = NULL,
             start_time = NULL,
             updated_at = now()
       WHERE id = l.id;

      INSERT INTO public.calendar_lesson_history(
        school_id, lesson_id, actor_id, event, old_date, old_time, note
      ) VALUES (
        p_school, l.id, auth.uid(), 'cancelled_by_pause', l.scheduled_date, l.start_time, btrim(p_reason)
      );

      cancelled_count := cancelled_count + 1;
      affected_list := affected_list || jsonb_build_object(
        'lesson_id', l.id,
        'lesson_number', l.lesson_number,
        'date', l.scheduled_date,
        'time', to_char(l.start_time, 'HH24:MI'),
        'duration', l.duration_minutes,
        'outcome', 'cancel'
      );

    ELSIF action_mode = 'reschedule' THEN
      UPDATE public.calendar_lessons
         SET status = 'needs_reschedule',
             scheduled_date = NULL,
             start_time = NULL,
             updated_at = now()
       WHERE id = l.id;

      INSERT INTO public.calendar_lesson_history(
        school_id, lesson_id, actor_id, event, old_date, old_time, note
      ) VALUES (
        p_school, l.id, auth.uid(), 'paused_needs_reschedule', l.scheduled_date, l.start_time, btrim(p_reason)
      );

      reschedule_count := reschedule_count + 1;
      affected_list := affected_list || jsonb_build_object(
        'lesson_id', l.id,
        'lesson_number', l.lesson_number,
        'date', l.scheduled_date,
        'time', to_char(l.start_time, 'HH24:MI'),
        'duration', l.duration_minutes,
        'outcome', 'reschedule'
      );

    ELSE
      -- Pacote fechado, modo push: usa calendar_preview (mesmo motor de disponibilidade da calendar_skip_lesson)
      -- a partir de max(last_contract_date, p_to + 1), garantindo que nunca caia dentro da pausa nem colida
      SELECT max(coalesce(l2.scheduled_date, l2.original_date))
        INTO last_contract_date
        FROM public.calendar_lessons l2
       WHERE l2.school_id = p_school
         AND l2.contract_id = c.id
         AND l2.status IN ('scheduled', 'reserved', 'completed', 'absent_consumed');

      start_search := greatest(
        coalesce(last_contract_date, p_to),
        p_to + 1
      );

      new_row := NULL;
      IF coalesce(cardinality(target_slots), 0) > 0 AND t_id IS NOT NULL THEN
        BEGIN
          forecast := public.calendar_preview(p_school, t_id, start_search, 1, target_slots);
          new_row := forecast->'lessons'->0;
        EXCEPTION WHEN OTHERS THEN
          new_row := NULL;
        END;
      END IF;

      IF new_row IS NOT NULL AND (current_end_date IS NULL OR (new_row->>'date')::date <= current_end_date) THEN
        new_date := (new_row->>'date')::date;
        new_time := (new_row->>'time')::time;
        new_duration := (new_row->>'duration')::integer;
        new_slot_id := (new_row->>'slot_id')::uuid;

        INSERT INTO public.calendar_lesson_history(
          school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note
        ) VALUES (
          p_school, l.id, auth.uid(), 'pushed_by_pause', l.scheduled_date, l.start_time, new_date, new_time, btrim(p_reason)
        );

        UPDATE public.calendar_lessons
           SET scheduled_date = new_date,
               start_time = new_time,
               duration_minutes = coalesce(new_duration, duration_minutes),
               slot_id = coalesce(new_slot_id, slot_id),
               manual_override = true,
               updated_at = now()
         WHERE id = l.id;


        pushed_count := pushed_count + 1;
        affected_list := affected_list || jsonb_build_object(
          'lesson_id', l.id,
          'lesson_number', l.lesson_number,
          'date', l.scheduled_date,
          'time', to_char(l.start_time, 'HH24:MI'),
          'new_date', new_date,
          'new_time', to_char(new_time, 'HH24:MI'),
          'duration', l.duration_minutes,
          'outcome', 'push'
        );
      ELSE
        UPDATE public.calendar_lessons
           SET status = 'needs_reschedule',
               scheduled_date = NULL,
               start_time = NULL,
               updated_at = now()
         WHERE id = l.id;

        INSERT INTO public.calendar_lesson_history(
          school_id, lesson_id, actor_id, event, old_date, old_time, note
        ) VALUES (
          p_school, l.id, auth.uid(), 'pushed_by_pause_pending', l.scheduled_date, l.start_time, btrim(p_reason)
        );

        reschedule_count := reschedule_count + 1;
        affected_list := affected_list || jsonb_build_object(
          'lesson_id', l.id,
          'lesson_number', l.lesson_number,
          'date', l.scheduled_date,
          'time', to_char(l.start_time, 'HH24:MI'),
          'duration', l.duration_minutes,
          'outcome', 'reschedule'
        );
      END IF;
    END IF;
  END LOOP;

  -- Reordena números de aula se pacote
  IF mode_ <> 'recurrence' THEN
    SELECT max(lesson_number) INTO max_num
      FROM public.calendar_lessons
     WHERE school_id = p_school AND contract_id = c.id;

    IF coalesce(max_num, 0) <= 250 THEN
      UPDATE public.calendar_lessons
         SET lesson_number = lesson_number + 250
       WHERE school_id = p_school AND contract_id = c.id;

      WITH ordered AS (
        SELECT id,
               row_number() OVER (
                 ORDER BY coalesce(scheduled_date, original_date) ASC,
                          coalesce(start_time, original_time) ASC,
                          created_at ASC,
                          id ASC
               ) AS rn
          FROM public.calendar_lessons
         WHERE school_id = p_school AND contract_id = c.id
      )
      UPDATE public.calendar_lessons cl
         SET lesson_number = ordered.rn
        FROM ordered
       WHERE cl.id = ordered.id;
    END IF;
  END IF;

  UPDATE public.calendar_student_pauses
     SET affected_count = jsonb_array_length(affected_list),
         affected_lessons = affected_list
   WHERE id = pause_id;

  RETURN jsonb_build_object(
    'id', pause_id,
    'affected_count', jsonb_array_length(affected_list),
    'pushed_count', pushed_count,
    'reschedule_count', reschedule_count,
    'cancelled_count', cancelled_count,
    'affected_lessons', affected_list,
    'mode', mode_,
    'action_mode', action_mode
  );
END;
$function$
;

REVOKE ALL ON FUNCTION public.calendar_create_student_pause(uuid, uuid, date, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_create_student_pause(uuid, uuid, date, date, text, text) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
