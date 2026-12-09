-- ==============================================================================
-- Campanella v8.10.2 — Migration 58: Correcoes pontuais D112, D113 e D114
-- ==============================================================================
-- Aditiva, idempotente (CREATE OR REPLACE FUNCTION + GRANT/REVOKE).
-- Nao altera nenhuma linha de dado real.
-- Baseada 100% nas definicoes vivas de producao (sql/_referencia_funcoes_banco_20261209.sql):
--   - D113: adjust_ongoing_enrollment e calendar_adjust_ongoing_balance atualizam
--     enrollments.lessons_count (sem alterar contracts.terms.lessons_count).
--   - D112 + D113 + D114: calendar_student_profile devolve total da matricula
--     (coalesce(e.lessons_count, terms->>lessons_count)), current_schedule do aluno
--     e omite aulas de contratos nao assinados (draft/sent/pre_enrolled/ready_manual).
--   - D114: calendar_overview, calendar_weekly_roster, calendar_year_summary
--     (preservando D74 de sql/49), student_portal_view e student_reports_list
--     ocultam aulas de contratos nao assinados mantendo intactas as reservas em
--     calendar_slot_available / calendar_preview.
-- ==============================================================================

BEGIN;

-- 1. D113: adjust_ongoing_enrollment
CREATE OR REPLACE FUNCTION public.adjust_ongoing_enrollment(p_contract_id uuid, p_data jsonb, p_reason text, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c record;
  new_remaining integer;
  new_done_before integer;
  new_source text;
  new_policy text;
  new_makeup_days integer;
  future_scheduled_count integer;
  past_non_cancelled_count integer;
  new_total_lessons integer;
  future_lessons_diff integer;
  old_ongoing jsonb;
  new_ongoing jsonb;
  audit_entry jsonb;
  item record;
  teacher_id uuid;
  a_slots uuid[];
  curr_lesson_num integer;
  today_date date;
  curr_d date;
  end_d date;
  sl record;
  added_count integer := 0;
  start_d date;
  enr_sched_from date;
  enr_slots uuid[];
  ov_after date;
  ov_slot record;
  ov_seq integer := 0;
  fallback_time time;
BEGIN
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id;
  IF c.id IS NULL THEN RAISE EXCEPTION 'Contrato não encontrado'; END IF;

  IF auth.role() <> 'service_role' AND auth.uid() IS NOT NULL AND NOT public.is_school_admin(c.school_id) THEN
    RAISE EXCEPTION 'Apenas administradores podem ajustar o saldo da matrícula';
  END IF;

  IF c.enrollment_origin <> 'ongoing' AND (c.terms->'ongoing') IS NULL THEN
    RAISE EXCEPTION 'Apenas matrículas em andamento permitem ajuste de saldo da implantação';
  END IF;

  IF btrim(coalesce(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'Informe o motivo do ajuste de saldo';
  END IF;

  today_date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  old_ongoing := coalesce(c.terms->'ongoing', '{}'::jsonb);

  new_remaining := (p_data->>'remaining_lessons')::integer;
  IF new_remaining IS NULL OR new_remaining < 0 OR new_remaining > 500 THEN
    RAISE EXCEPTION 'Saldo de aulas inválido (0 a 500)';
  END IF;

  new_done_before := coalesce((p_data->>'lessons_done_before')::integer, (old_ongoing->>'lessons_done_before')::integer, 0);
  new_source := coalesce(p_data->>'remaining_source', old_ongoing->>'remaining_source', 'school');
  new_policy := coalesce(nullif(p_data->>'overflow_policy', ''), nullif(old_ongoing->>'overflow_policy', ''), 'to_reschedule');
  new_makeup_days := NULL;

  -- Contar aulas futuras ainda não concluídas (status = 'scheduled' e scheduled_date >= today_date)
  SELECT count(*) INTO future_scheduled_count
  FROM public.calendar_lessons
  WHERE contract_id = c.id
    AND school_id = c.school_id
    AND (
      (status IN ('scheduled', 'reserved') AND scheduled_date >= today_date)
      OR status = 'needs_reschedule'
    );

  future_lessons_diff := new_remaining - future_scheduled_count;

  IF p_dry_run THEN
    RETURN jsonb_build_object(
      'current_remaining', (old_ongoing->>'remaining_lessons')::integer,
      'new_remaining', new_remaining,
      'future_scheduled_count', future_scheduled_count,
      'difference', future_lessons_diff,
      'will_remove', greatest(0, -future_lessons_diff),
      'will_add', greatest(0, future_lessons_diff)
    );
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(c.school_id::text, 101));

  -- Ajustar aulas futuras se necessário
  IF future_lessons_diff < 0 THEN
    -- Reduzir aulas futuras em excesso (das mais distantes para as mais próximas)
    FOR item IN
      SELECT id FROM public.calendar_lessons
      WHERE contract_id = c.id
        AND school_id = c.school_id
        AND (
          (status IN ('scheduled', 'reserved') AND scheduled_date >= today_date)
          OR status = 'needs_reschedule'
        )
      ORDER BY
        CASE
          WHEN status = 'needs_reschedule' AND origin = 'overflow' THEN 0
          WHEN status = 'needs_reschedule' THEN 1
          ELSE 2
        END ASC,
        scheduled_date DESC NULLS FIRST,
        start_time DESC NULLS FIRST,
        lesson_number DESC
      LIMIT (-future_lessons_diff)
    LOOP
      DELETE FROM public.calendar_lessons WHERE id = item.id;
    END LOOP;
  ELSIF future_lessons_diff > 0 THEN
    SELECT e.schedule_from_date,
           coalesce(e.teacher_id, NULLIF(c.terms->>'teacher_id', '')::uuid),
           CASE WHEN jsonb_typeof(e.schedule_data->'calendar_v6'->'slot_ids') = 'array'
                THEN ARRAY(SELECT jsonb_array_elements_text(e.schedule_data->'calendar_v6'->'slot_ids')::uuid)
                ELSE NULL END
      INTO enr_sched_from, teacher_id, enr_slots
      FROM public.enrollments e
     WHERE e.id = c.enrollment_id AND e.school_id = c.school_id;

    teacher_id := coalesce(teacher_id, NULLIF(c.terms->>'teacher_id', '')::uuid);
    IF enr_slots IS NOT NULL AND cardinality(enr_slots) > 0 THEN
      a_slots := enr_slots;
    ELSE
      a_slots := ARRAY(SELECT jsonb_array_elements_text(c.terms->'calendar_v6'->'slot_ids')::uuid);
    END IF;
    end_d := (c.terms->>'end_date')::date;
    start_d := GREATEST(
      today_date,
      coalesce(NULLIF(c.terms->>'start_date', '')::date, today_date),
      coalesce(enr_sched_from, c.schedule_from_date, NULLIF(old_ongoing->>'schedule_from_date', '')::date, today_date)
    );
    curr_d := start_d;
    fallback_time := CASE WHEN coalesce(c.terms->>'lesson_time', '') ~ '^[0-2]?[0-9]:[0-5][0-9](:[0-5][0-9])?$' THEN (c.terms->>'lesson_time')::time ELSE '00:00'::time END;

    SELECT coalesce(max(lesson_number), new_done_before) + 1 INTO curr_lesson_num
    FROM public.calendar_lessons WHERE contract_id = c.id;

    WHILE added_count < future_lessons_diff AND curr_d <= end_d LOOP
      FOR sl IN
        SELECT id, start_time, duration_minutes FROM public.calendar_slots
        WHERE id = ANY(a_slots) AND weekday = EXTRACT(DOW FROM curr_d) AND active AND slot_date IS NULL
        ORDER BY start_time
      LOOP
        IF public.calendar_slot_available(c.school_id, teacher_id, curr_d, sl.start_time, sl.duration_minutes, NULL) THEN
          INSERT INTO public.calendar_lessons(
            school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
            original_date, original_time, scheduled_date, start_time, duration_minutes,
            status, origin
          )
          VALUES(
            c.school_id, c.id, c.enrollment_id, teacher_id, sl.id, curr_lesson_num,
            curr_d, sl.start_time, curr_d, sl.start_time, sl.duration_minutes,
            'scheduled', 'regular'
          );
          curr_lesson_num := curr_lesson_num + 1;
          added_count := added_count + 1;
          EXIT WHEN added_count = future_lessons_diff;
        END IF;
      END LOOP;
      curr_d := curr_d + 1;
    END LOOP;

    IF added_count < future_lessons_diff THEN
      IF new_policy = 'schedule_after_end' THEN
        curr_d := GREATEST(today_date, end_d + 1);
        WHILE added_count < future_lessons_diff AND curr_d <= (end_d + 1095) LOOP
          FOR sl IN
            SELECT id, start_time, duration_minutes FROM public.calendar_slots
            WHERE id = ANY(a_slots) AND weekday = EXTRACT(DOW FROM curr_d) AND active AND slot_date IS NULL
            ORDER BY start_time
          LOOP
            IF public.calendar_slot_available(c.school_id, teacher_id, curr_d, sl.start_time, sl.duration_minutes, NULL) THEN
              INSERT INTO public.calendar_lessons(
                school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
                original_date, original_time, scheduled_date, start_time, duration_minutes,
                status, origin
              )
              VALUES(
                c.school_id, c.id, c.enrollment_id, teacher_id, sl.id, curr_lesson_num,
                curr_d, sl.start_time, curr_d, sl.start_time, sl.duration_minutes,
                'scheduled', 'after_end'
              );
              curr_lesson_num := curr_lesson_num + 1;
              added_count := added_count + 1;
              EXIT WHEN added_count = future_lessons_diff;
            END IF;
          END LOOP;
          curr_d := curr_d + 1;
        END LOOP;
      END IF;

      SELECT GREATEST(
        coalesce(end_d, start_d, today_date),
        coalesce(max(coalesce(scheduled_date, original_date)), coalesce(end_d, start_d, today_date))
      ) INTO ov_after
      FROM public.calendar_lessons
      WHERE contract_id = c.id
        AND school_id = c.school_id
        AND status <> 'cancelled';

      ov_seq := 0;
      WHILE added_count < future_lessons_diff LOOP
        ov_seq := ov_seq + 1;
        SELECT * INTO ov_slot FROM public._overflow_theoretical_slot(a_slots, ov_after, ov_seq, coalesce(end_d, today_date), fallback_time);
        INSERT INTO public.calendar_lessons(
          school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
          original_date, original_time, scheduled_date, start_time, duration_minutes,
          status, origin
        )
        VALUES(
          c.school_id, c.id, c.enrollment_id, teacher_id, NULL, curr_lesson_num,
          ov_slot.out_date, ov_slot.out_time, NULL, NULL, coalesce(ov_slot.out_duration, 60),
          'needs_reschedule', 'overflow'
        );
        curr_lesson_num := curr_lesson_num + 1;
        added_count := added_count + 1;
      END LOOP;
    END IF;
  END IF;

  new_ongoing := old_ongoing || jsonb_build_object(
    'remaining_lessons', new_remaining,
    'lessons_done_before', new_done_before,
    'remaining_source', new_source,
    'overflow_policy', new_policy,
    'overflow_makeup_days', new_makeup_days
  );

  audit_entry := jsonb_build_object(
    'at', now(),
    'by', auth.uid(),
    'reason', p_reason,
    'from', old_ongoing,
    'to', new_ongoing
  );

  PERFORM set_config('campanella.allow_addendum', '1', true);

  SELECT count(*) INTO past_non_cancelled_count
  FROM public.calendar_lessons
  WHERE contract_id = c.id
    AND school_id = c.school_id
    AND (
      status IN ('completed', 'absent_consumed')
      OR (status IN ('scheduled', 'reserved') AND scheduled_date < today_date)
    );
  new_total_lessons := greatest(0, coalesce(new_done_before, 0)) + coalesce(past_non_cancelled_count, 0) + new_remaining;

  UPDATE public.enrollments
     SET ongoing_data = new_ongoing,
         lessons_count = new_total_lessons,
         updated_at = now()
   WHERE id = c.enrollment_id AND school_id = c.school_id;

  PERFORM public._renumber_enrollment_lessons(c.school_id, c.enrollment_id);

  UPDATE public.contracts
  SET terms = jsonb_set(terms, '{ongoing}', new_ongoing, true) || jsonb_build_object('remaining_lessons', new_remaining, 'overflow_policy', new_policy),
      audit = jsonb_set(
        coalesce(audit, '{}'::jsonb),
        '{ongoing_adjustments}',
        coalesce(audit->'ongoing_adjustments', '[]'::jsonb) || jsonb_build_array(audit_entry)
      ),
      updated_at = now()
  WHERE id = c.id;

  RETURN jsonb_build_object(
    'success', true,
    'contract_id', c.id,
    'new_remaining', new_remaining,
    'lessons_adjusted', future_lessons_diff
  );
END;
$function$;

-- 2. D113: calendar_adjust_ongoing_balance
CREATE OR REPLACE FUNCTION public.calendar_adjust_ongoing_balance(p_contract_id uuid, p_data jsonb, p_reason text, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  new_remaining integer;
  new_done_before integer;
  new_source text;
  new_policy text;
  new_makeup_days integer;
  future_scheduled_count integer;
  past_non_cancelled_count integer;
  new_total_lessons integer;
  future_lessons_diff integer;
  old_ongoing jsonb;
  new_ongoing jsonb;
  audit_entry jsonb;
  item record;
  teacher_id uuid;
  a_slots uuid[];
  curr_lesson_num integer;
  today_date date;
  curr_d date;
  end_d date;
  sl record;
  added_count integer := 0;
  start_d date;
  enr_sched_from date;
  enr_slots uuid[];
  ov_after date;
  ov_slot record;
  ov_seq integer := 0;
  fallback_time time;
BEGIN
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id;
  IF c.id IS NULL THEN RAISE EXCEPTION 'Contrato não encontrado'; END IF;

  IF auth.role() <> 'service_role' AND auth.uid() IS NOT NULL AND NOT public.is_school_admin(c.school_id) THEN
    RAISE EXCEPTION 'Apenas administradores podem ajustar o saldo da matrícula';
  END IF;

  IF c.enrollment_origin <> 'ongoing' AND (c.terms->'ongoing') IS NULL THEN
    RAISE EXCEPTION 'Apenas matrículas em andamento permitem ajuste de saldo da implantação';
  END IF;

  IF btrim(coalesce(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'Informe o motivo do ajuste de saldo';
  END IF;

  today_date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  old_ongoing := coalesce(c.terms->'ongoing', '{}'::jsonb);

  new_remaining := (p_data->>'remaining_lessons')::integer;
  IF new_remaining IS NULL OR new_remaining < 0 OR new_remaining > 500 THEN
    RAISE EXCEPTION 'Saldo de aulas inválido (0 a 500)';
  END IF;

  new_done_before := coalesce((p_data->>'lessons_done_before')::integer, (old_ongoing->>'lessons_done_before')::integer, 0);
  new_source := coalesce(p_data->>'remaining_source', old_ongoing->>'remaining_source', 'school');
  new_policy := coalesce(nullif(p_data->>'overflow_policy', ''), nullif(old_ongoing->>'overflow_policy', ''), 'to_reschedule');
  new_makeup_days := NULL;

  -- Contar aulas futuras ainda não concluídas (status = 'scheduled' e scheduled_date >= today_date)
  SELECT count(*) INTO future_scheduled_count
  FROM public.calendar_lessons
  WHERE contract_id = c.id
    AND school_id = c.school_id
    AND (
      (status IN ('scheduled', 'reserved') AND scheduled_date >= today_date)
      OR status = 'needs_reschedule'
    );

  future_lessons_diff := new_remaining - future_scheduled_count;

  IF p_dry_run THEN
    RETURN jsonb_build_object(
      'current_remaining', (old_ongoing->>'remaining_lessons')::integer,
      'new_remaining', new_remaining,
      'future_scheduled_count', future_scheduled_count,
      'difference', future_lessons_diff,
      'will_remove', greatest(0, -future_lessons_diff),
      'will_add', greatest(0, future_lessons_diff)
    );
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(c.school_id::text, 101));

  -- Ajustar aulas futuras se necessário
  IF future_lessons_diff < 0 THEN
    FOR item IN
      SELECT id FROM public.calendar_lessons
      WHERE contract_id = c.id
        AND school_id = c.school_id
        AND (
          (status IN ('scheduled', 'reserved') AND scheduled_date >= today_date)
          OR status = 'needs_reschedule'
        )
      ORDER BY
        CASE
          WHEN status = 'needs_reschedule' AND origin = 'overflow' THEN 0
          WHEN status = 'needs_reschedule' THEN 1
          ELSE 2
        END ASC,
        scheduled_date DESC NULLS FIRST,
        start_time DESC NULLS FIRST,
        lesson_number DESC
      LIMIT (-future_lessons_diff)
    LOOP
      DELETE FROM public.calendar_lessons WHERE id = item.id;
    END LOOP;
  ELSIF future_lessons_diff > 0 THEN
    SELECT e.schedule_from_date,
           coalesce(e.teacher_id, NULLIF(c.terms->>'teacher_id', '')::uuid),
           CASE WHEN jsonb_typeof(e.schedule_data->'calendar_v6'->'slot_ids') = 'array'
                THEN ARRAY(SELECT jsonb_array_elements_text(e.schedule_data->'calendar_v6'->'slot_ids')::uuid)
                ELSE NULL END
      INTO enr_sched_from, teacher_id, enr_slots
      FROM public.enrollments e
     WHERE e.id = c.enrollment_id AND e.school_id = c.school_id;

    teacher_id := coalesce(teacher_id, NULLIF(c.terms->>'teacher_id', '')::uuid);
    IF enr_slots IS NOT NULL AND cardinality(enr_slots) > 0 THEN
      a_slots := enr_slots;
    ELSE
      a_slots := ARRAY(SELECT jsonb_array_elements_text(c.terms->'calendar_v6'->'slot_ids')::uuid);
    END IF;
    end_d := (c.terms->>'end_date')::date;
    start_d := GREATEST(
      today_date,
      coalesce(NULLIF(c.terms->>'start_date', '')::date, today_date),
      coalesce(enr_sched_from, c.schedule_from_date, NULLIF(old_ongoing->>'schedule_from_date', '')::date, today_date)
    );
    curr_d := start_d;
    fallback_time := CASE WHEN coalesce(c.terms->>'lesson_time', '') ~ '^[0-2]?[0-9]:[0-5][0-9](:[0-5][0-9])?$' THEN (c.terms->>'lesson_time')::time ELSE '00:00'::time END;

    SELECT coalesce(max(lesson_number), new_done_before) + 1 INTO curr_lesson_num
    FROM public.calendar_lessons WHERE contract_id = c.id;

    WHILE added_count < future_lessons_diff AND curr_d <= end_d LOOP
      FOR sl IN
        SELECT id, start_time, duration_minutes FROM public.calendar_slots
        WHERE id = ANY(a_slots) AND weekday = EXTRACT(DOW FROM curr_d) AND active AND slot_date IS NULL
        ORDER BY start_time
      LOOP
        IF public.calendar_slot_available(c.school_id, teacher_id, curr_d, sl.start_time, sl.duration_minutes, NULL) THEN
          INSERT INTO public.calendar_lessons(
            school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
            original_date, original_time, scheduled_date, start_time, duration_minutes,
            status, origin
          )
          VALUES(
            c.school_id, c.id, c.enrollment_id, teacher_id, sl.id, curr_lesson_num,
            curr_d, sl.start_time, curr_d, sl.start_time, sl.duration_minutes,
            'scheduled', 'regular'
          );
          curr_lesson_num := curr_lesson_num + 1;
          added_count := added_count + 1;
          EXIT WHEN added_count = future_lessons_diff;
        END IF;
      END LOOP;
      curr_d := curr_d + 1;
    END LOOP;

    IF added_count < future_lessons_diff THEN
      IF new_policy = 'schedule_after_end' THEN
        curr_d := GREATEST(today_date, end_d + 1);
        WHILE added_count < future_lessons_diff AND curr_d <= (end_d + 1095) LOOP
          FOR sl IN
            SELECT id, start_time, duration_minutes FROM public.calendar_slots
            WHERE id = ANY(a_slots) AND weekday = EXTRACT(DOW FROM curr_d) AND active AND slot_date IS NULL
            ORDER BY start_time
          LOOP
            IF public.calendar_slot_available(c.school_id, teacher_id, curr_d, sl.start_time, sl.duration_minutes, NULL) THEN
              INSERT INTO public.calendar_lessons(
                school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
                original_date, original_time, scheduled_date, start_time, duration_minutes,
                status, origin
              )
              VALUES(
                c.school_id, c.id, c.enrollment_id, teacher_id, sl.id, curr_lesson_num,
                curr_d, sl.start_time, curr_d, sl.start_time, sl.duration_minutes,
                'scheduled', 'after_end'
              );
              curr_lesson_num := curr_lesson_num + 1;
              added_count := added_count + 1;
              EXIT WHEN added_count = future_lessons_diff;
            END IF;
          END LOOP;
          curr_d := curr_d + 1;
        END LOOP;
      END IF;

      SELECT GREATEST(
        coalesce(end_d, start_d, today_date),
        coalesce(max(coalesce(scheduled_date, original_date)), coalesce(end_d, start_d, today_date))
      ) INTO ov_after
      FROM public.calendar_lessons
      WHERE contract_id = c.id
        AND school_id = c.school_id
        AND status <> 'cancelled';

      ov_seq := 0;
      WHILE added_count < future_lessons_diff LOOP
        ov_seq := ov_seq + 1;
        SELECT * INTO ov_slot FROM public._overflow_theoretical_slot(a_slots, ov_after, ov_seq, coalesce(end_d, today_date), fallback_time);
        INSERT INTO public.calendar_lessons(
          school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
          original_date, original_time, scheduled_date, start_time, duration_minutes,
          status, origin
        )
        VALUES(
          c.school_id, c.id, c.enrollment_id, teacher_id, NULL, curr_lesson_num,
          ov_slot.out_date, ov_slot.out_time, NULL, NULL, coalesce(ov_slot.out_duration, 60),
          'needs_reschedule', 'overflow'
        );
        curr_lesson_num := curr_lesson_num + 1;
        added_count := added_count + 1;
      END LOOP;
    END IF;
  END IF;

  new_ongoing := old_ongoing || jsonb_build_object(
    'remaining_lessons', new_remaining,
    'lessons_done_before', new_done_before,
    'remaining_source', new_source,
    'overflow_policy', new_policy,
    'overflow_makeup_days', new_makeup_days,
    'last_adjusted_at', now(),
    'last_adjusted_by', auth.uid(),
    'last_adjusted_reason', p_reason
  );

  audit_entry := jsonb_build_object(
    'action', 'adjust_ongoing_balance',
    'at', now(),
    'by', auth.uid(),
    'reason', p_reason,
    'old_remaining', (old_ongoing->>'remaining_lessons')::integer,
    'new_remaining', new_remaining,
    'diff', future_lessons_diff
  );

  PERFORM set_config('campanella.allow_addendum', '1', true);

  SELECT count(*) INTO past_non_cancelled_count
  FROM public.calendar_lessons
  WHERE contract_id = c.id
    AND school_id = c.school_id
    AND (
      status IN ('completed', 'absent_consumed')
      OR (status IN ('scheduled', 'reserved') AND scheduled_date < today_date)
    );
  new_total_lessons := greatest(0, coalesce(new_done_before, 0)) + coalesce(past_non_cancelled_count, 0) + new_remaining;

  UPDATE public.enrollments
     SET ongoing_data = new_ongoing,
         lessons_count = new_total_lessons,
         updated_at = now()
   WHERE id = c.enrollment_id AND school_id = c.school_id;

  PERFORM public._renumber_enrollment_lessons(c.school_id, c.enrollment_id);

  UPDATE public.contracts
  SET terms = jsonb_set(terms, '{ongoing}', new_ongoing, true) || jsonb_build_object('remaining_lessons', new_remaining, 'overflow_policy', new_policy),
      audit = coalesce(audit, '[]'::jsonb) || jsonb_build_array(audit_entry),
      updated_at = now()
  WHERE id = c.id;

  RETURN jsonb_build_object(
    'success', true,
    'previous_remaining', (old_ongoing->>'remaining_lessons')::integer,
    'new_remaining', new_remaining,
    'difference', future_lessons_diff,
    'added_lessons', added_count
  );
END;
$function$;

-- 3. D112 + D113 + D114: calendar_student_profile
CREATE OR REPLACE FUNCTION public.calendar_student_profile(p_school uuid, p_student uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  admin_ok boolean;
  own_teacher uuid;
  result jsonb;
BEGIN
  IF auth.role() IN ('service_role', 'postgres') OR current_user IN ('postgres', 'supabase_admin') THEN
    admin_ok := true;
  ELSE
    admin_ok := public.is_school_admin(p_school);
  END IF;
  IF NOT admin_ok AND NOT public.has_active_school_license(p_school) THEN RAISE EXCEPTION 'Licenca indisponivel'; END IF;

  IF NOT admin_ok THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = p_school AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.students s
      WHERE s.school_id = p_school AND s.id = p_student AND s.calendar_teacher_id = own_teacher
    ) THEN RAISE EXCEPTION 'Aluno nao vinculado a sua agenda'; END IF;
  END IF;

  SELECT jsonb_build_object(
    'id', s.id, 'name', s.full_name, 'teacher_id', s.calendar_teacher_id,
    'slot_ids', to_jsonb(s.calendar_slot_ids),
    'current_schedule', s.current_schedule,
    'current_weekly_days', to_jsonb(s.current_weekly_days),
    'current_lesson_time', to_char(s.current_lesson_time, 'HH24:MI'),
    'current_slots', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', x.id, 'weekday', x.weekday, 'time', to_char(x.start_time, 'HH24:MI'), 'duration', x.duration_minutes
      ) ORDER BY x.weekday, x.start_time)
      FROM public.calendar_slots x
      WHERE x.id = ANY(s.calendar_slot_ids) AND x.school_id = p_school AND x.active
    ), '[]'::jsonb),
    'phone', CASE WHEN s.is_minor THEN coalesce(s.guardian_phone, s.phone) ELSE s.phone END,
    'email', CASE WHEN s.is_minor THEN coalesce(s.guardian_email, s.email) ELSE s.email END,
    'contracts', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', c.id, 'enrollment_id', c.enrollment_id, 'kind', c.kind,
        'enrollment_origin', coalesce(e.origin, c.enrollment_origin),
        'enrollment_status', coalesce(e.status, public.derive_enrollment_status(c.status, NULLIF(c.terms->>'start_date','')::date, NULLIF(c.terms->>'end_date','')::date, c.closure_reason)),
        'cancellation_notice_at', e.cancellation_notice_at,
        'cancellation_effective_date', e.cancellation_effective_date,
        'ongoing_data', coalesce(e.ongoing_data, c.terms->'ongoing'),
        'schedule_from_date', c.schedule_from_date,
        'teacher_id', (c.terms->>'teacher_id')::uuid,
        'teacher_name', (SELECT t.name FROM public.teachers t WHERE t.id = (c.terms->>'teacher_id')::uuid AND t.school_id = p_school),
        'partner_id', CASE WHEN c.student_id = s.id THEN c.student2_id ELSE c.student_id END,
        'partner_name', (SELECT stp.full_name FROM public.students stp WHERE stp.id = CASE WHEN c.student_id = s.id THEN c.student2_id ELSE c.student_id END),
        'course', c.terms->>'course', 'package', c.terms->>'package_name',
        'status', c.status, 'total', coalesce(e.lessons_count::text, c.terms->>'lessons_count'), 'contract_total', c.terms->>'lessons_count',
        'lessons_done_before', coalesce((c.terms->'ongoing'->>'lessons_done_before')::integer, (c.terms->>'lessons_done_before')::integer, 0),
        'start', c.terms->>'start_date', 'contract_end', c.terms->>'end_date',
        'terms', c.terms, 'audit', c.audit,
        'slots', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', sl.id, 'weekday', sl.weekday, 'time', to_char(sl.start_time, 'HH24:MI'), 'duration', sl.duration_minutes
          ) ORDER BY sl.weekday, sl.start_time)
          FROM public.calendar_slots sl
          WHERE sl.id IN (
            SELECT lnk.slot_id FROM public.calendar_lessons lnk WHERE lnk.contract_id = c.id AND lnk.slot_id IS NOT NULL
          ) AND sl.slot_date IS NULL
        ), '[]'::jsonb),
        'lessons', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', l.id, 'number', l.lesson_number, 'teacher_id', l.teacher_id,
            'teacher_name', (SELECT t.name FROM public.teachers t WHERE t.id = l.teacher_id AND t.school_id = p_school),
            'date', CASE WHEN l.status = 'reserved' AND l.reservation_expires_at < now() THEN NULL ELSE l.scheduled_date END,
            'time', CASE WHEN l.status = 'reserved' AND l.reservation_expires_at < now() THEN NULL ELSE to_char(l.start_time, 'HH24:MI') END,
            'original_date', l.original_date, 'original_time', to_char(l.original_time, 'HH24:MI'),
            'duration', l.duration_minutes, 'slot_id', l.slot_id, 'manual_override', l.manual_override,
            'origin', l.origin, 'makeup_deadline', l.makeup_deadline,
            'status', CASE WHEN l.status = 'reserved' AND l.reservation_expires_at < now() THEN 'needs_reschedule' ELSE l.status END,
            'history', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'event', h.event, 'old_date', h.old_date, 'old_time', h.old_time,
                'new_date', h.new_date, 'new_time', h.new_time, 'note', h.note, 'at', h.created_at
              ) ORDER BY h.created_at)
              FROM public.calendar_lesson_history h WHERE h.lesson_id = l.id
            ), '[]'::jsonb)
          ) ORDER BY l.lesson_number)
          FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.school_id = p_school AND c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual')
        ), '[]'::jsonb)
      ) ORDER BY c.created_at DESC)
      FROM public.contracts c
      LEFT JOIN public.enrollments e ON e.id = c.enrollment_id
      WHERE c.school_id = p_school
        AND (c.student_id = s.id OR c.student2_id = s.id)
    ), '[]'::jsonb)
  ) INTO result
  FROM public.students s
  WHERE s.id = p_student AND s.school_id = p_school;

  RETURN result;
END;
$function$;

-- 4. D113 + D114: calendar_overview
CREATE OR REPLACE FUNCTION public.calendar_overview(p_school uuid, p_from date, p_to date, p_teacher uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  own_teacher uuid;
  isadmin boolean;
  outcome jsonb;
BEGIN
  isadmin := public.is_school_admin(p_school);
  IF NOT public.has_active_school_license(p_school) OR p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to > p_from + 550 THEN
    RAISE EXCEPTION 'Periodo ou licenca invalida';
  END IF;

  IF NOT isadmin THEN
    SELECT teacher_id INTO own_teacher
    FROM public.calendar_teacher_users
    WHERE user_id = auth.uid() AND school_id = p_school;

    IF own_teacher IS NULL OR (p_teacher IS NOT NULL AND p_teacher <> own_teacher)
       OR NOT EXISTS(SELECT 1 FROM public.teachers WHERE id = own_teacher AND active) THEN
      RAISE EXCEPTION 'Sem acesso a esta escola';
    END IF;
  END IF;

  SELECT jsonb_build_object(
    'teachers', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'active', t.active) ORDER BY t.name)
      FROM public.teachers t
      WHERE t.school_id = p_school AND (isadmin OR t.id = own_teacher)
    ), '[]'::jsonb),

    'slots', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', s.id, 'teacher_id', s.teacher_id, 'weekday', s.weekday,
        'slot_date', s.slot_date, 'time', to_char(s.start_time, 'HH24:MI'),
        'duration', s.duration_minutes, 'active', s.active
      ) ORDER BY s.start_time)
      FROM public.calendar_slots s
      WHERE s.school_id = p_school
        AND (isadmin OR s.teacher_id = own_teacher)
        AND (p_teacher IS NULL OR s.teacher_id = p_teacher)
        AND s.active
        AND (s.slot_date IS NULL OR s.slot_date BETWEEN p_from AND p_to)
    ), '[]'::jsonb),

    'blocks', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', b.id, 'teacher_id', b.teacher_id,
        'from', b.start_date, 'to', b.end_date,
        'start_time', b.start_time, 'end_time', b.end_time, 'reason', b.reason
      ) ORDER BY b.start_date)
      FROM public.calendar_blocks b
      WHERE b.school_id = p_school
        AND (isadmin OR b.teacher_id IS NULL OR b.teacher_id = own_teacher)
        AND (p_teacher IS NULL OR b.teacher_id IS NULL OR b.teacher_id = p_teacher)
        AND b.cancelled_at IS NULL
        AND b.end_date >= p_from AND b.start_date <= p_to
    ), '[]'::jsonb),

    'interviews', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', a.id, 'lead_id', a.lead_id, 'teacher_id', a.teacher_id,
        'student_name', CASE
          WHEN ld.kind = 'dupla' AND ld.student2_name IS NOT NULL THEN ld.name || ' & ' || ld.student2_name
          ELSE coalesce(ld.name, 'Interessado')
        END,
        'phone', ld.phone, 'service', ld.crm_service,
        'date', (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date,
        'time', to_char(a.scheduled_at AT TIME ZONE 'America/Sao_Paulo', 'HH24:MI'),
        'duration', coalesce(a.duration_minutes, 30),
        'state', a.state, 'note', a.note, 'scheduled_at', a.scheduled_at
      ) ORDER BY a.scheduled_at)
      FROM public.crm_appointments a
      JOIN public.leads ld ON ld.id = a.lead_id
      WHERE a.school_id = p_school
        AND a.teacher_id IS NOT NULL
        AND (isadmin OR a.teacher_id = own_teacher)
        AND (p_teacher IS NULL OR a.teacher_id = p_teacher)
        AND a.state IN ('scheduled', 'completed')
        AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN p_from AND p_to
    ), '[]'::jsonb),

    'lessons', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', l.id, 'teacher_id', l.teacher_id, 'contract_id', l.contract_id,
        'lesson_number', l.lesson_number,
        'date', CASE WHEN l.status = 'reserved' AND l.reservation_expires_at <= now() THEN NULL ELSE l.scheduled_date END,
        'time', CASE WHEN l.status = 'reserved' AND l.reservation_expires_at <= now() THEN NULL ELSE l.start_time END,
        'original_date', l.original_date, 'original_time', l.original_time, 'duration', l.duration_minutes,
        'status', CASE WHEN l.status = 'reserved' AND l.reservation_expires_at <= now() THEN 'needs_reschedule' ELSE l.status END,
        'student_name', CASE
          WHEN c.kind = 'dupla' AND st.id IS NOT NULL AND st2.id IS NOT NULL THEN st.full_name || ' & ' || st2.full_name
          WHEN c.kind = 'dupla' AND (c.student_snapshot->'student2'->>'full_name') IS NOT NULL THEN coalesce(st.full_name, c.student_snapshot->'student1'->>'full_name', c.student_snapshot->>'full_name', 'Aluno 1') || ' & ' || (c.student_snapshot->'student2'->>'full_name')
          ELSE coalesce(st.full_name, c.student_snapshot->>'full_name', ld.name, 'Aluno')
        END,
        'student_id', st.id, 'student2_id', st2.id, 'kind', c.kind, 'course', c.terms->>'course', 'total', coalesce(e.lessons_count::text, c.terms->>'lessons_count'),
        'reserved_until', l.reservation_expires_at,
        'has_report', (lr.id IS NOT NULL),
        'report_id', lr.id
      ) ORDER BY l.scheduled_date, l.start_time)
      FROM public.calendar_lessons l
      JOIN public.contracts c ON c.id = l.contract_id
      LEFT JOIN public.enrollments e ON e.id = c.enrollment_id
      LEFT JOIN public.students st ON st.id = c.student_id
      LEFT JOIN public.students st2 ON st2.id = c.student2_id
      LEFT JOIN public.leads ld ON ld.id = c.lead_id
      LEFT JOIN public.lesson_reports lr ON lr.lesson_id = l.id
      WHERE l.school_id = p_school
        AND c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual')
        AND (isadmin OR l.teacher_id = own_teacher)
        AND (p_teacher IS NULL OR l.teacher_id = p_teacher)
        AND (
          (l.scheduled_date BETWEEN p_from AND p_to)
          OR l.status = 'needs_reschedule'
          OR (l.status = 'reserved' AND l.reservation_expires_at <= now())
        )
    ), '[]'::jsonb),

    'students', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'contract_id', c.id, 'student_id', st.id, 'student2_id', st2.id,
        'teacher_id', coalesce(st.calendar_teacher_id, st2.calendar_teacher_id, (c.terms->>'teacher_id')::uuid),
        'name', CASE
          WHEN c.kind = 'dupla' AND st.id IS NOT NULL AND st2.id IS NOT NULL THEN st.full_name || ' & ' || st2.full_name
          WHEN c.kind = 'dupla' AND (c.student_snapshot->'student2'->>'full_name') IS NOT NULL THEN coalesce(st.full_name, c.student_snapshot->'student1'->>'full_name', c.student_snapshot->>'full_name', 'Aluno 1') || ' & ' || (c.student_snapshot->'student2'->>'full_name')
          ELSE coalesce(st.full_name, c.student_snapshot->>'full_name', ld.name, 'Aluno')
        END,
        'kind', c.kind,
        'course', c.terms->>'course', 'total', coalesce(e.lessons_count::text, c.terms->>'lessons_count'),
        'status', c.status, 'contract_end', c.terms->>'end_date',
        'contact_phone', CASE WHEN st.is_minor THEN coalesce(st.guardian_phone, st.phone, ld.phone) ELSE coalesce(st.phone, ld.phone) END,
        'contact_email', CASE WHEN st.is_minor THEN coalesce(st.guardian_email, st.email) ELSE st.email END,
        'done', (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.status IN ('completed', 'absent_consumed'))
            + coalesce((SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id), 0),
        'legacy_completed', coalesce((SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id), 0),
        'completed', (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.status = 'completed')
            + coalesce((SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id), 0),
        'consumed_absences', (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.status = 'absent_consumed'),
        'scheduled', CASE WHEN c.status IN ('draft', 'sent', 'pre_enrolled', 'ready_manual') THEN 0 ELSE (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.status IN ('scheduled', 'reserved')
            AND (l.status <> 'reserved' OR l.reservation_expires_at > now())) END,
        'pending', CASE WHEN c.status IN ('draft', 'sent', 'pre_enrolled', 'ready_manual') THEN 0 ELSE (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id
            AND (l.status = 'needs_reschedule' OR (l.status = 'reserved' AND l.reservation_expires_at <= now()))) END
      ))
      FROM public.contracts c
      LEFT JOIN public.enrollments e ON e.id = c.enrollment_id
      LEFT JOIN public.students st ON st.id = c.student_id
      LEFT JOIN public.students st2 ON st2.id = c.student2_id
      LEFT JOIN public.leads ld ON ld.id = c.lead_id
      WHERE c.school_id = p_school
        AND (c.terms->'calendar_v6' IS NOT NULL OR EXISTS(SELECT 1 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id))
        AND c.status IN ('signed', 'pre_enrolled', 'ready_manual')
        AND (isadmin OR coalesce(st.calendar_teacher_id::text, st2.calendar_teacher_id::text, c.terms->>'teacher_id') = own_teacher::text)
        AND (p_teacher IS NULL OR coalesce(st.calendar_teacher_id::text, st2.calendar_teacher_id::text, c.terms->>'teacher_id') = p_teacher::text)
    ), '[]'::jsonb),

    'adopted_ids', CASE WHEN isadmin THEN coalesce((SELECT jsonb_agg(a.contract_id) FROM public.calendar_legacy_adoptions a WHERE a.school_id = p_school), '[]'::jsonb) ELSE '[]'::jsonb END,
    'teacher_access', CASE WHEN isadmin THEN coalesce((SELECT jsonb_agg(jsonb_build_object('teacher_id', tu.teacher_id, 'user_id', tu.user_id)) FROM public.calendar_teacher_users tu WHERE tu.school_id = p_school), '[]'::jsonb) ELSE '[]'::jsonb END,
    'my_teacher_id', own_teacher,
    'admin', isadmin
  ) INTO outcome;

  RETURN outcome;
END;
$function$;

-- 5. D114: calendar_weekly_roster
CREATE OR REPLACE FUNCTION public.calendar_weekly_roster(p_school uuid, p_teacher uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  roster jsonb;
BEGIN
  IF auth.uid() IS NULL OR p_school IS NULL OR NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Acesso indisponivel';
  END IF;

  isadmin := public.is_school_admin(p_school);
  IF NOT isadmin THEN
    SELECT u.teacher_id INTO own_teacher
    FROM public.calendar_teacher_users u
    JOIN public.teachers t ON t.id = u.teacher_id AND t.school_id = u.school_id AND t.active = true
    WHERE u.user_id = auth.uid() AND u.school_id = p_school;

    IF own_teacher IS NULL OR (p_teacher IS NOT NULL AND p_teacher <> own_teacher) THEN
      RAISE EXCEPTION 'Sem permissao para consultar esta grade';
    END IF;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'slot_id',r.slot_id,
    'teacher_id',r.teacher_id,
    'contract_id',r.contract_id,
    'student_id',r.student_id,
    'student_name',r.student_name
  ) ORDER BY r.teacher_id,r.slot_id,r.student_name),'[]'::jsonb)
  INTO roster
  FROM (
    SELECT DISTINCT ON (s.id, c.id)
      s.id AS slot_id,
      l.teacher_id,
      c.id AS contract_id,
      st.id AS student_id,
      coalesce(st.full_name, c.student_snapshot->>'full_name', ld.name, 'Aluno') AS student_name
    FROM public.calendar_lessons l
    JOIN public.calendar_slots s ON s.id = l.slot_id AND s.school_id = l.school_id
      AND s.teacher_id = l.teacher_id AND s.active = true AND s.slot_date IS NULL
    JOIN public.contracts c ON c.id = l.contract_id AND c.school_id = l.school_id
    LEFT JOIN public.students st ON st.id = c.student_id AND st.school_id = l.school_id
    LEFT JOIN public.leads ld ON ld.id = c.lead_id AND ld.school_id = l.school_id
    WHERE l.school_id = p_school
      AND (isadmin OR l.teacher_id = own_teacher)
      AND (p_teacher IS NULL OR l.teacher_id = p_teacher)
      AND l.status IN ('scheduled','reserved')
      AND (l.status <> 'reserved' OR l.reservation_expires_at > now())
      AND l.scheduled_date >= (now() AT TIME ZONE 'America/Sao_Paulo')::date
      AND l.manual_override = false
      AND c.status = 'signed'
    ORDER BY s.id,c.id,l.scheduled_date
  ) r;

  RETURN roster;
END;
$function$;

-- 6. D114 (+ D74 preservado): calendar_year_summary
CREATE OR REPLACE FUNCTION public.calendar_year_summary(p_school uuid, p_year integer, p_teacher uuid DEFAULT NULL::uuid, p_student uuid DEFAULT NULL::uuid)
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

  IF auth.role() = 'service_role' OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin')) THEN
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
      AND c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual')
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

-- 7. D113 + D114: student_portal_view
CREATE OR REPLACE FUNCTION public.student_portal_view(p_token text, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_clean_token text;
  v_hash text;
  v_link public.student_portal_links%ROWTYPE;
  v_school_name text;
  v_student_name text;
  v_student_first text;
  v_student_teacher_id uuid;
  v_teacher_id uuid;
  v_teacher_name text;
  v_course text;
  v_is_duo boolean := false;
  v_today date;
  v_from date;
  v_to date;
  v_prog_total integer := 0;
  v_prog_completed integer := 0;
  v_prog_remaining integer := 0;
  v_lessons jsonb;
  v_closed_days jsonb;
  v_reports jsonb;
  v_homework jsonb;
  v_updated_at timestamptz;
  v_max_rep_at timestamptz;
  v_max_les_at timestamptz;
  v_contract_teacher_txt text;
BEGIN
  -- 1) Valida formato estrito do token (64 caracteres hex)
  v_clean_token := lower(btrim(coalesce(p_token, '')));
  IF v_clean_token !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('available', false);
  END IF;

  -- 2) Busca pelo hash SHA-256 apenas links nao revogados
  v_hash := encode(extensions.digest(v_clean_token, 'sha256'), 'hex');

  SELECT * INTO v_link
    FROM public.student_portal_links
   WHERE token_hash = v_hash
     AND revoked_at IS NULL
   LIMIT 1;

  IF v_link.id IS NULL THEN
    RETURN jsonb_build_object('available', false);
  END IF;

  -- 3) Verifica licenca ativa da escola
  IF NOT public.has_active_school_license(v_link.school_id) THEN
    RETURN jsonb_build_object('available', false);
  END IF;

  -- 4) Busca apenas dados publicos basicos da escola e do proprio aluno
  SELECT sc.name INTO v_school_name
    FROM public.schools sc
   WHERE sc.id = v_link.school_id;

  IF v_school_name IS NULL THEN
    RETURN jsonb_build_object('available', false);
  END IF;

  SELECT btrim(st.full_name), st.calendar_teacher_id
    INTO v_student_name, v_student_teacher_id
    FROM public.students st
   WHERE st.id = v_link.student_id
     AND st.school_id = v_link.school_id;

  IF v_student_name IS NULL THEN
    RETURN jsonb_build_object('available', false);
  END IF;

  v_student_first := coalesce(nullif(split_part(v_student_name, ' ', 1), ''), v_student_name);

  -- 5) Atualiza telemetria de visualizacao sem nunca quebrar a leitura
  BEGIN
    UPDATE public.student_portal_links
       SET last_viewed_at = now(),
           view_count = coalesce(view_count, 0) + 1
     WHERE id = v_link.id;
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  -- 6) Fuso horario America/Sao_Paulo e janela limitada a no maximo 400 dias
  v_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_from := coalesce(p_from, v_today - 180);
  v_to := coalesce(p_to, v_today + 210);
  IF v_to < v_from THEN
    v_to := v_from;
  END IF;
  IF (v_to - v_from) > 400 THEN
    v_to := v_from + 400;
  END IF;

  -- 7) Contrato mais recente (prioriza assinado/ativo) para curso, modalidade dupla e professor
  SELECT c.terms->>'course',
         (c.kind = 'dupla'),
         c.terms->>'teacher_id'
    INTO v_course, v_is_duo, v_contract_teacher_txt
    FROM public.contracts c
   WHERE c.school_id = v_link.school_id
     AND (c.student_id = v_link.student_id OR c.student2_id = v_link.student_id)
   ORDER BY (c.status = 'signed') DESC, c.created_at DESC
   LIMIT 1;

  v_is_duo := coalesce(v_is_duo, false);

  v_teacher_id := coalesce(
    v_student_teacher_id,
    CASE WHEN v_contract_teacher_txt ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         THEN v_contract_teacher_txt::uuid
         ELSE NULL END
  );

  IF v_teacher_id IS NOT NULL THEN
    SELECT t.name INTO v_teacher_name
      FROM public.teachers t
     WHERE t.id = v_teacher_id
       AND t.school_id = v_link.school_id;
  END IF;

  -- 8) Progresso (mesmos numeros do perfil: done/total dos contratos ativos assinados, SEM valores)
  IF v_link.show_lesson_count THEN
    SELECT coalesce(sum(
             coalesce(
               e.lessons_count,
               CASE WHEN (c.terms->>'lessons_count') ~ '^[0-9]+$'
                    THEN (c.terms->>'lessons_count')::integer
                    ELSE 0 END
             )
           ), 0),
           coalesce(sum(
             (
               SELECT count(*)::integer
                 FROM public.calendar_lessons l2
                WHERE l2.contract_id = c.id
                  AND l2.school_id = v_link.school_id
                  AND l2.status IN ('completed', 'absent_consumed')
             )
             + coalesce(
                 CASE WHEN (c.terms->'ongoing'->>'lessons_done_before') ~ '^[0-9]+$'
                      THEN (c.terms->'ongoing'->>'lessons_done_before')::integer END,
                 CASE WHEN (c.terms->>'lessons_done_before') ~ '^[0-9]+$'
                      THEN (c.terms->>'lessons_done_before')::integer END,
                 0
               )
             + coalesce(
                 (SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id),
                 0
               )
           ), 0)
      INTO v_prog_total, v_prog_completed
      FROM public.contracts c
      LEFT JOIN public.enrollments e ON e.id = c.enrollment_id
     WHERE c.school_id = v_link.school_id
       AND (c.student_id = v_link.student_id OR c.student2_id = v_link.student_id)
       AND c.status = 'signed';

    v_prog_remaining := greatest(0, v_prog_total - v_prog_completed);
  END IF;

  -- 9) Aulas do aluno (individual ou dupla) na janela — exclui canceladas — LIMIT 400
  SELECT coalesce(jsonb_agg(item ORDER BY sort_date ASC NULLS LAST, sort_time ASC NULLS LAST), '[]'::jsonb)
    INTO v_lessons
    FROM (
      SELECT
        (
          jsonb_build_object(
            'date', CASE WHEN l.status = 'reserved' AND l.reservation_expires_at <= now() THEN NULL ELSE l.scheduled_date END,
            'time', CASE WHEN l.status = 'reserved' AND l.reservation_expires_at <= now() THEN NULL ELSE to_char(l.start_time, 'HH24:MI') END,
            'duration', l.duration_minutes,
            'status_public', CASE
              WHEN l.status = 'reserved' AND l.reservation_expires_at <= now() THEN 'A reagendar'
              WHEN l.status IN ('scheduled', 'reserved') THEN 'Agendada'
              WHEN l.status = 'completed' THEN 'Realizada'
              WHEN l.status = 'absent_consumed' THEN 'Falta'
              WHEN l.status = 'needs_reschedule' THEN 'A reagendar'
              ELSE 'Agendada'
            END,
            'has_report', EXISTS (
              SELECT 1 FROM public.lesson_reports lr
               WHERE lr.lesson_id = l.id
                 AND lr.visible_to_student = true
            )
          )
          || CASE WHEN v_link.show_lesson_count THEN jsonb_build_object('lesson_number', l.lesson_number) ELSE '{}'::jsonb END
        ) AS item,
        coalesce(
          CASE WHEN l.status = 'reserved' AND l.reservation_expires_at <= now() THEN NULL ELSE l.scheduled_date END,
          l.original_date
        ) AS sort_date,
        coalesce(l.start_time, l.original_time) AS sort_time
      FROM public.calendar_lessons l
      JOIN public.contracts c ON c.id = l.contract_id
      WHERE l.school_id = v_link.school_id
        AND (c.student_id = v_link.student_id OR c.student2_id = v_link.student_id)
        AND c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual')
        AND l.status <> 'cancelled'
        AND (
          (l.scheduled_date BETWEEN v_from AND v_to)
          OR (l.scheduled_date IS NULL AND coalesce(l.original_date, v_today) BETWEEN v_from AND v_to)
          OR l.status = 'needs_reschedule'
          OR (l.status = 'reserved' AND l.reservation_expires_at <= now())
        )
      ORDER BY coalesce(l.scheduled_date, l.original_date) ASC NULLS LAST,
               coalesce(l.start_time, l.original_time) ASC NULLS LAST
      LIMIT 400
    ) sub_l;

  -- 10) Dias fechados: bloqueios da escola/professor (apenas rotulo generico) + pausas do proprio aluno (rotulo "Pausa")
  SELECT coalesce(jsonb_agg(item ORDER BY sort_from ASC), '[]'::jsonb)
    INTO v_closed_days
    FROM (
      (
        SELECT
          jsonb_build_object(
            'from', b.start_date,
            'to', b.end_date,
            'label', CASE
              WHEN lower(coalesce(b.reason, '')) LIKE '%férias%' OR lower(coalesce(b.reason, '')) LIKE '%ferias%' THEN 'Férias'
              WHEN lower(coalesce(b.reason, '')) LIKE '%recesso%' THEN 'Recesso'
              WHEN lower(coalesce(b.reason, '')) LIKE '%feriado%' THEN 'Feriado'
              ELSE 'Sem aula'
            END
          ) AS item,
          b.start_date AS sort_from
        FROM public.calendar_blocks b
        WHERE b.school_id = v_link.school_id
          AND b.cancelled_at IS NULL
          AND (b.teacher_id IS NULL OR (v_teacher_id IS NOT NULL AND b.teacher_id = v_teacher_id))
          AND b.end_date >= v_from
          AND b.start_date <= v_to
        ORDER BY b.start_date ASC
        LIMIT 100
      )
      UNION ALL
      (
        SELECT
          jsonb_build_object(
            'from', p.start_date,
            'to', p.end_date,
            'label', 'Pausa'
          ) AS item,
          p.start_date AS sort_from
        FROM public.calendar_student_pauses p
        WHERE p.school_id = v_link.school_id
          AND p.cancelled_at IS NULL
          AND (
            p.student_id = v_link.student_id
            OR p.contract_id IN (
              SELECT c2.id FROM public.contracts c2
               WHERE c2.school_id = v_link.school_id
                 AND (c2.student_id = v_link.student_id OR c2.student2_id = v_link.student_id)
            )
          )
          AND p.end_date >= v_from
          AND p.start_date <= v_to
        ORDER BY p.start_date ASC
        LIMIT 100
      )
    ) sub_c;

  -- 11) Class Reports visiveis ao aluno (NUNCA internal_note, NUNCA IDs) — LIMIT 200
  SELECT coalesce(jsonb_agg(item ORDER BY sort_date DESC NULLS LAST, sort_time DESC NULLS LAST), '[]'::jsonb)
    INTO v_reports
    FROM (
      SELECT
        (
          jsonb_build_object(
            'date', coalesce(l.scheduled_date, l.original_date),
            'content', lr.content,
            'homework', lr.homework,
            'homework_due_date', lr.homework_due_date,
            'student_note', lr.student_note,
            'links', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'title', coalesce(nullif(btrim(elem->>'title'), ''), 'Link'),
                'url', elem->>'url'
              ))
              FROM jsonb_array_elements(coalesce(lr.links, '[]'::jsonb)) elem
              WHERE (elem->>'url') ~* '^https://'
            ), '[]'::jsonb)
          )
          || CASE WHEN v_link.show_lesson_count THEN jsonb_build_object('lesson_number', l.lesson_number) ELSE '{}'::jsonb END
        ) AS item,
        coalesce(l.scheduled_date, l.original_date) AS sort_date,
        coalesce(l.start_time, l.original_time) AS sort_time
      FROM public.lesson_reports lr
      JOIN public.calendar_lessons l ON l.id = lr.lesson_id
      JOIN public.contracts c ON c.id = l.contract_id
      WHERE lr.school_id = v_link.school_id
        AND (c.student_id = v_link.student_id OR c.student2_id = v_link.student_id)
        AND lr.visible_to_student = true
        AND l.status <> 'cancelled'
      ORDER BY coalesce(l.scheduled_date, l.original_date) DESC NULLS LAST,
               coalesce(l.start_time, l.original_time) DESC NULLS LAST
      LIMIT 200
    ) sub_r;

  -- 12) Lista de licoes de casa derivada dos reports visiveis, ordenada por homework_due_date — LIMIT 200
  SELECT coalesce(jsonb_agg(item ORDER BY sort_due ASC NULLS LAST, sort_date DESC NULLS LAST), '[]'::jsonb)
    INTO v_homework
    FROM (
      SELECT
        (
          jsonb_build_object(
            'date', coalesce(l.scheduled_date, l.original_date),
            'homework', lr.homework,
            'homework_due_date', lr.homework_due_date,
            'links', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'title', coalesce(nullif(btrim(elem->>'title'), ''), 'Link'),
                'url', elem->>'url'
              ))
              FROM jsonb_array_elements(coalesce(lr.links, '[]'::jsonb)) elem
              WHERE (elem->>'url') ~* '^https://'
            ), '[]'::jsonb)
          )
          || CASE WHEN v_link.show_lesson_count THEN jsonb_build_object('lesson_number', l.lesson_number) ELSE '{}'::jsonb END
        ) AS item,
        lr.homework_due_date AS sort_due,
        coalesce(l.scheduled_date, l.original_date) AS sort_date
      FROM public.lesson_reports lr
      JOIN public.calendar_lessons l ON l.id = lr.lesson_id
      JOIN public.contracts c ON c.id = l.contract_id
      WHERE lr.school_id = v_link.school_id
        AND (c.student_id = v_link.student_id OR c.student2_id = v_link.student_id)
        AND lr.visible_to_student = true
        AND l.status <> 'cancelled'
        AND btrim(coalesce(lr.homework, '')) <> ''
      ORDER BY lr.homework_due_date ASC NULLS LAST,
               coalesce(l.scheduled_date, l.original_date) DESC NULLS LAST
      LIMIT 200
    ) sub_hw;

  -- 13) Timestamp de ultima atualizacao
  SELECT max(coalesce(lr.updated_at, lr.created_at)) INTO v_max_rep_at
    FROM public.lesson_reports lr
    JOIN public.calendar_lessons l ON l.id = lr.lesson_id
    JOIN public.contracts c ON c.id = l.contract_id
   WHERE lr.school_id = v_link.school_id
     AND (c.student_id = v_link.student_id OR c.student2_id = v_link.student_id)
     AND lr.visible_to_student = true;

  SELECT max(coalesce(l.updated_at, l.created_at)) INTO v_max_les_at
    FROM public.calendar_lessons l
    JOIN public.contracts c ON c.id = l.contract_id
   WHERE l.school_id = v_link.school_id
     AND (c.student_id = v_link.student_id OR c.student2_id = v_link.student_id);

  v_updated_at := greatest(
    coalesce(v_max_rep_at, v_link.created_at),
    coalesce(v_max_les_at, v_link.created_at),
    v_link.created_at
  );

  RETURN jsonb_build_object(
    'available', true,
    'today', v_today,
    'window_from', v_from,
    'window_to', v_to,
    'updated_at', v_updated_at,
    'show_lesson_count', v_link.show_lesson_count,
    'school', jsonb_build_object('name', v_school_name),
    'student', jsonb_build_object(
      'first_name', v_student_first,
      'display_name', v_student_name,
      'modality', CASE WHEN v_is_duo THEN 'Aula em dupla' ELSE NULL END
    ),
    'teacher', CASE WHEN v_teacher_name IS NOT NULL THEN jsonb_build_object('name', v_teacher_name) ELSE NULL END,
    'course', v_course,
    'progress', CASE WHEN v_link.show_lesson_count THEN jsonb_build_object(
      'completed', v_prog_completed,
      'remaining', v_prog_remaining,
      'total', v_prog_total
    ) ELSE NULL END,
    'lessons', v_lessons,
    'closed_days', v_closed_days,
    'reports', v_reports,
    'homework', v_homework
  );
END;
$function$;

-- 8. D113 + D114: student_reports_list
CREATE OR REPLACE FUNCTION public.student_reports_list(p_school uuid, p_student uuid, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  res jsonb;
BEGIN
  IF NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(p_school);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher
      FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
     WHERE tu.school_id = p_school AND tu.user_id = auth.uid();

    IF own_teacher IS NULL THEN
      RAISE EXCEPTION 'Sem acesso a esta escola';
    END IF;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'lesson_id', l.id,
    'contract_id', l.contract_id,
    'lesson_number', l.lesson_number,
    'total', coalesce(e.lessons_count::text, c.terms->>'lessons_count'),
    'date', l.scheduled_date,
    'original_date', l.original_date,
    'time', to_char(l.start_time, 'HH24:MI'),
    'duration', l.duration_minutes,
    'status', l.status,
    'teacher_id', l.teacher_id,
    'teacher_name', coalesce(t.name, 'Professor'),
    'report_id', lr.id,
    'has_report', (lr.id IS NOT NULL),
    'content', lr.content,
    'homework', lr.homework,
    'homework_due_date', lr.homework_due_date,
    'student_note', lr.student_note,
    'internal_note', CASE WHEN isadmin OR (own_teacher IS NOT NULL AND (lr.teacher_id = own_teacher OR l.teacher_id = own_teacher)) THEN lr.internal_note ELSE NULL END,
    'links', coalesce(lr.links, '[]'::jsonb),
    'visible_to_student', coalesce(lr.visible_to_student, true),
    'updated_at', lr.updated_at,
    'created_at', lr.created_at,
    'is_duo', c.kind = 'dupla'
  ) ORDER BY coalesce(l.scheduled_date, l.original_date) ASC, coalesce(l.start_time, l.original_time) ASC), '[]'::jsonb) INTO res
  FROM public.calendar_lessons l
  JOIN public.contracts c ON c.id = l.contract_id
  LEFT JOIN public.enrollments e ON e.id = c.enrollment_id
  LEFT JOIN public.teachers t ON t.id = l.teacher_id
  LEFT JOIN public.lesson_reports lr ON lr.lesson_id = l.id
  WHERE l.school_id = p_school
    AND c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual')
    AND (c.student_id = p_student OR c.student2_id = p_student)
    AND (p_from IS NULL OR l.scheduled_date >= p_from)
    AND (p_to IS NULL OR l.scheduled_date <= p_to)
    AND (isadmin OR l.teacher_id = own_teacher OR lr.teacher_id = own_teacher);

  RETURN res;
END;
$function$;

-- Preservacao estrita de privilegios (identicos a producao)
REVOKE ALL ON FUNCTION public.adjust_ongoing_enrollment(uuid, jsonb, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_ongoing_enrollment(uuid, jsonb, text, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_adjust_ongoing_balance(uuid, jsonb, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_adjust_ongoing_balance(uuid, jsonb, text, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_student_profile(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_student_profile(uuid, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_overview(uuid, date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_overview(uuid, date, date, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_weekly_roster(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_weekly_roster(uuid, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_year_summary(uuid, integer, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_year_summary(uuid, integer, uuid, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.student_portal_view(text, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.student_portal_view(text, date, date) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.student_reports_list(uuid, uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.student_reports_list(uuid, uuid, date, date) TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
