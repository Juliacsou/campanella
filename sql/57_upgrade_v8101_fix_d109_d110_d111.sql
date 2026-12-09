-- ==============================================================================
-- Campanella v8.10.1 — Correção pontual dos bugs D109, D110 e D111
-- Base: v8.10.0 (migrations 54, 55, 56 já aplicadas)
--
-- Regras:
-- - Somente DDL de funções e GRANT/REVOKE (NÃO altera nenhum dado existente).
-- - Idempotente (pode ser executada 2x seguidas sem erro).
-- - NOTA OPERACIONAL: se a migration 56 for reexecutada em algum ambiente
--   (ela recria as sobrecargas antigas de close_enrollment), esta migration 57
--   deve ser executada novamente em seguida para remover as sobrecargas.
--
-- Conteúdo:
-- 1. D109: Helper interno public._overflow_theoretical_slot() + preenchimento
--    de original_date/original_time NOT NULL em calendar_seed_contract,
--    apply_contract_addendum, adjust_ongoing_enrollment e calendar_adjust_ongoing_balance.
-- 2. D110: Remoção das sobrecargas ambíguas de public.close_enrollment (1 arg e
--    4 args com date) e public.calendar_update_student_schedule (4 args),
--    alinhamento de permissão de close_enrollment para is_school_admin e
--    REVOKE EXECUTE de PUBLIC/anon.
-- 3. D111: Busca de aulas novas em adjust_ongoing_enrollment e
--    calendar_adjust_ongoing_balance começa em GREATEST(hoje, start_date,
--    schedule_from_date), respeita p_data.overflow_policy e inclui
--    needs_reschedule na contagem de aulas ainda devidas (dry-run = real).
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Helper interno D109: calcula a n-ésima ocorrência teórica semanal após p_after
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._overflow_theoretical_slot(
  p_slot_ids uuid[],
  p_after date,
  p_n integer,
  p_fallback_date date DEFAULT NULL::date,
  p_fallback_time time without time zone DEFAULT NULL::time without time zone
)
RETURNS TABLE(
  out_date date,
  out_time time without time zone,
  out_duration integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_base date := coalesce(p_after, p_fallback_date, v_today);
  v_target integer := greatest(1, coalesce(p_n, 1));
  v_found integer := 0;
  v_d date;
  v_has_slots boolean := false;
  v_sl record;
BEGIN
  IF p_slot_ids IS NOT NULL AND cardinality(p_slot_ids) > 0 THEN
    SELECT EXISTS(
      SELECT 1 FROM public.calendar_slots cs
      WHERE cs.id = ANY(p_slot_ids)
        AND cs.active
        AND cs.slot_date IS NULL
    ) INTO v_has_slots;
  END IF;

  IF v_has_slots THEN
    v_d := v_base + 1;
    WHILE v_d <= (v_base + 1095) LOOP
      FOR v_sl IN
        SELECT cs.start_time, cs.duration_minutes
        FROM public.calendar_slots cs
        WHERE cs.id = ANY(p_slot_ids)
          AND cs.active
          AND cs.slot_date IS NULL
          AND cs.weekday = EXTRACT(DOW FROM v_d)::integer
        ORDER BY cs.start_time ASC
      LOOP
        v_found := v_found + 1;
        IF v_found = v_target THEN
          out_date := v_d;
          out_time := v_sl.start_time;
          out_duration := greatest(15, least(240, coalesce(v_sl.duration_minutes, 60)));
          RETURN NEXT;
          RETURN;
        END IF;
      END LOOP;
      v_d := v_d + 1;
    END LOOP;
  END IF;

  -- Fallback seguro (nunca devolve NULL)
  out_date := coalesce(p_fallback_date, p_after, v_today);
  out_time := coalesce(p_fallback_time, '00:00'::time);
  out_duration := 60;
  RETURN NEXT;
  RETURN;
END;
$function$;

REVOKE ALL ON FUNCTION public._overflow_theoretical_slot(uuid[], date, integer, date, time without time zone) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._overflow_theoretical_slot(uuid[], date, integer, date, time without time zone) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. D109: calendar_seed_contract (original_date/original_time NOT NULL em excedentes)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.calendar_seed_contract()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c jsonb;
  previews jsonb;
  a jsonb;
  p_teacher uuid;
  a_slots uuid[];
  count_ integer;
  mode_ text;
  end_date_ date;
  is_ongoing boolean;
  start_calc date;
  lessons_done_before integer := 0;
  overflow_policy text := 'to_reschedule';
  overflow_makeup_days integer := NULL;
  slot_dur integer := 60;
  ov_slot record;
  ov_seq integer := 0;
  fallback_time time;
  curr_lesson_num integer;
  overflow_count integer;
  makeup_limit date;
  d_extra date;
  extra_scheduled integer;
  sl record;
BEGIN
  c := NEW.terms->'calendar_v6';
  IF c IS NULL THEN RETURN NEW; END IF;

  p_teacher := (NEW.terms->>'teacher_id')::uuid;
  count_ := (NEW.terms->>'lessons_count')::integer;
  a_slots := ARRAY(SELECT jsonb_array_elements_text(c->'slot_ids')::uuid);
  mode_ := coalesce(NEW.terms->>'enrollment_mode', 'package');
  end_date_ := (NEW.terms->>'end_date')::date;
  is_ongoing := (NEW.enrollment_origin = 'ongoing' OR (NEW.terms->'ongoing') IS NOT NULL);

  IF p_teacher IS NULL THEN RAISE EXCEPTION 'Matricula V6 sem professor'; END IF;

  IF is_ongoing THEN
    start_calc := coalesce(NEW.schedule_from_date, (NEW.terms->'ongoing'->>'schedule_from_date')::date, (NEW.terms->>'start_date')::date);
    lessons_done_before := coalesce((NEW.terms->'ongoing'->>'lessons_done_before')::integer, 0);
    overflow_policy := coalesce(nullif(NEW.terms->'ongoing'->>'overflow_policy', ''), 'to_reschedule');
    overflow_makeup_days := (NEW.terms->'ongoing'->>'overflow_makeup_days')::integer;
    -- D45: em matrícula em andamento, SEMPRE usar remaining_lessons como teto de aulas
    count_ := coalesce((NEW.terms->'ongoing'->>'remaining_lessons')::integer, count_);
  ELSE
    start_calc := (NEW.terms->>'start_date')::date;
  END IF;

  IF mode_ = 'recurrence' AND NOT is_ongoing THEN
    IF end_date_ IS NULL THEN RAISE EXCEPTION 'Matricula por recorrencia sem data final'; END IF;
  ELSIF is_ongoing THEN
    IF count_ IS NULL OR count_ < 0 THEN RAISE EXCEPTION 'Matricula em andamento sem saldo de aulas valido'; END IF;
    IF end_date_ IS NULL THEN RAISE EXCEPTION 'Matricula em andamento sem data de término'; END IF;
  ELSE
    IF count_ IS NULL THEN RAISE EXCEPTION 'Matricula V6 sem aulas'; END IF;
  END IF;

  IF NOT public.is_school_admin(NEW.school_id) AND auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'Somente a administracao pode criar matrículas';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.school_id::text, 101));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_teacher::text, 0));
  PERFORM public.calendar_expire_reservations(p_teacher);

  IF is_ongoing THEN
    -- D45: Matrícula em andamento gera preview com modo 'ongoing' respeitando remaining_lessons e end_date
    previews := public.calendar_preview(NEW.school_id, p_teacher, start_calc, count_, a_slots, end_date_, 'ongoing');
  ELSE
    previews := public.calendar_preview(
      NEW.school_id,
      p_teacher,
      start_calc,
      count_,
      a_slots,
      end_date_,
      mode_
    );

    IF (previews->>'end_date')::date <> (c->>'calculated_end')::date THEN
      RAISE EXCEPTION 'A disponibilidade mudou. Recalcule o calendario da matricula antes de salvar';
    END IF;
  END IF;

  curr_lesson_num := lessons_done_before + 1;

  SELECT coalesce(cs.duration_minutes, 60) INTO slot_dur FROM public.calendar_slots cs WHERE cs.id = ANY(a_slots) AND cs.school_id = NEW.school_id ORDER BY cs.weekday, cs.start_time LIMIT 1;
  slot_dur := greatest(15, least(240, coalesce(slot_dur, 60)));
  fallback_time := CASE WHEN coalesce(NEW.terms->>'lesson_time', '') ~ '^[0-2]?[0-9]:[0-5][0-9](:[0-5][0-9])?$' THEN (NEW.terms->>'lesson_time')::time ELSE '00:00'::time END;

  -- Inserir as aulas regulares agendadas
  FOR a IN SELECT * FROM jsonb_array_elements(previews->'lessons') LOOP
    INSERT INTO public.calendar_lessons(
      school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
      original_date, original_time, scheduled_date, start_time, duration_minutes,
      status, reservation_expires_at, origin
    )
    VALUES(
      NEW.school_id, NEW.id, NEW.enrollment_id, p_teacher, (a->>'slot_id')::uuid, curr_lesson_num,
      (a->>'date')::date, (a->>'time')::time, (a->>'date')::date, (a->>'time')::time,
      (a->>'duration')::integer,
      CASE WHEN NEW.status = 'signed' THEN 'scheduled' ELSE 'reserved' END,
      CASE WHEN NEW.status = 'signed' THEN NULL ELSE now() + interval '14 days' END,
      'regular'
    );
    curr_lesson_num := curr_lesson_num + 1;
  END LOOP;

  -- M19 + D108: Tratamento das aulas excedentes (SOMENTE 2 opções: schedule_after_end e to_reschedule)
  IF is_ongoing THEN
    overflow_count := coalesce((previews->>'overflow_count')::integer, 0);

    IF overflow_count > 0 THEN
      IF overflow_policy = 'schedule_after_end' THEN
        d_extra := end_date_ + 1;
        extra_scheduled := 0;

        WHILE extra_scheduled < overflow_count AND d_extra <= (end_date_ + 1095) LOOP
          FOR sl IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
            WHERE id = ANY(a_slots) AND weekday = EXTRACT(DOW FROM d_extra) AND active AND slot_date IS NULL ORDER BY start_time
          LOOP
            IF public.calendar_slot_available(NEW.school_id, p_teacher, d_extra, sl.start_time, sl.duration_minutes, NULL) THEN
              INSERT INTO public.calendar_lessons(
                school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
                original_date, original_time, scheduled_date, start_time, duration_minutes,
                status, origin
              )
              VALUES(
                NEW.school_id, NEW.id, NEW.enrollment_id, p_teacher, sl.id, curr_lesson_num,
                d_extra, sl.start_time, d_extra, sl.start_time, sl.duration_minutes,
                CASE WHEN NEW.status = 'signed' THEN 'scheduled' ELSE 'reserved' END,
                'after_end'
              );
              curr_lesson_num := curr_lesson_num + 1;
              extra_scheduled := extra_scheduled + 1;
              EXIT WHEN extra_scheduled = overflow_count;
            END IF;
          END LOOP;
          d_extra := d_extra + 1;
        END LOOP;

        ov_seq := 0;
        WHILE extra_scheduled < overflow_count LOOP
          ov_seq := ov_seq + 1;
          SELECT * INTO ov_slot FROM public._overflow_theoretical_slot(a_slots, end_date_, ov_seq, end_date_, fallback_time);
          INSERT INTO public.calendar_lessons(
            school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
            original_date, original_time, scheduled_date, start_time, duration_minutes,
            status, origin
          )
          VALUES(
            NEW.school_id, NEW.id, NEW.enrollment_id, p_teacher, NULL, curr_lesson_num,
            ov_slot.out_date, ov_slot.out_time, NULL, NULL, coalesce(ov_slot.out_duration, slot_dur, 60),
            'needs_reschedule', 'overflow'
          );
          curr_lesson_num := curr_lesson_num + 1;
          extra_scheduled := extra_scheduled + 1;
        END LOOP;

      ELSE
        -- D108/D109: to_reschedule (padrão) cria as aulas excedentes em needs_reschedule com data/hora teóricas NOT NULL
        extra_scheduled := 0;
        ov_seq := 0;
        WHILE extra_scheduled < overflow_count LOOP
          ov_seq := ov_seq + 1;
          SELECT * INTO ov_slot FROM public._overflow_theoretical_slot(a_slots, end_date_, ov_seq, end_date_, fallback_time);
          INSERT INTO public.calendar_lessons(
            school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
            original_date, original_time, scheduled_date, start_time, duration_minutes,
            status, origin
          )
          VALUES(
            NEW.school_id, NEW.id, NEW.enrollment_id, p_teacher, NULL, curr_lesson_num,
            ov_slot.out_date, ov_slot.out_time, NULL, NULL, coalesce(ov_slot.out_duration, slot_dur, 60),
            'needs_reschedule', 'overflow'
          );
          curr_lesson_num := curr_lesson_num + 1;
          extra_scheduled := extra_scheduled + 1;
        END LOOP;
      END IF;
    END IF;
  END IF;

  PERFORM public._renumber_enrollment_lessons(NEW.school_id, NEW.enrollment_id);

  RETURN NEW;
END;
$function$
;

-- ------------------------------------------------------------------------------
-- 3. D109: apply_contract_addendum (original_date/original_time NOT NULL em sobras D101)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_contract_addendum(p_contract_id uuid, p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  eff_date date;
  new_teacher uuid;
  new_pkg_id uuid;
  pkg public.packages%ROWTYPE;
  slot_list uuid[];
  new_freq integer;
  new_installment numeric(12,2);
  new_total numeric(12,2);
  new_installments integer;
  new_lessons_count integer;
  original_end date;
  req_end_date date;
  explicit_end_change boolean := false;
  new_end_date date;
  notes_in text;
  doc_name text;
  doc_data text;
  schedule jsonb;
  day_ids int[];
  first_hour time;
  first_duration integer := 60;
  teacher_nm text;
  addendum_record jsonb;
  updated_terms jsonb;
  completed_count integer := 0;
  projection jsonb;
  target_future_count integer;
  inserted_count integer := 0;
  pending_overflow integer := 0;
  les jsonb;
  l_num integer;
  k integer;
  ov_slot record;
BEGIN
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Contrato nao encontrado'; END IF;
  IF auth.role() <> 'service_role' THEN
    IF NOT public.is_school_admin(c.school_id) OR NOT public.has_active_school_license(c.school_id) THEN
      RAISE EXCEPTION 'Acesso negado a esta escola';
    END IF;
  END IF;
  IF c.status <> 'signed' THEN
    RAISE EXCEPTION 'Somente contratos ativos (assinados) podem receber aditivo';
  END IF;

  original_end := NULLIF(c.terms->>'end_date', '')::date;
  req_end_date := NULLIF(btrim(coalesce(p_data->>'end_date', '')), '')::date;
  explicit_end_change := coalesce((p_data->>'change_end_date')::boolean, false)
    OR (req_end_date IS NOT NULL AND req_end_date IS DISTINCT FROM original_end);

  eff_date := coalesce(NULLIF(p_data->>'effective_date', '')::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date);
  new_teacher := coalesce(NULLIF(p_data->>'teacher_id', '')::uuid, NULLIF(c.terms->>'teacher_id', '')::uuid);
  new_pkg_id := NULLIF(p_data->>'package_id', '')::uuid;
  new_installment := coalesce(NULLIF(p_data->>'installment_amount', '')::numeric, (c.terms->>'installment_amount')::numeric);
  new_total := coalesce(NULLIF(p_data->>'total_amount', '')::numeric, (c.terms->>'total_amount')::numeric);
  new_installments := coalesce(NULLIF(p_data->>'installments', '')::integer, (c.terms->>'installments')::integer);
  new_lessons_count := coalesce(NULLIF(p_data->>'lessons_count', '')::integer, (c.terms->>'lessons_count')::integer);
  new_end_date := CASE WHEN explicit_end_change AND req_end_date IS NOT NULL THEN req_end_date ELSE original_end END;
  notes_in := NULLIF(btrim(coalesce(p_data->>'notes', p_data->>'reason', '')), '');
  doc_name := NULLIF(btrim(coalesce(p_data->>'document_name', '')), '');
  doc_data := NULLIF(p_data->>'document_data', '');

  IF jsonb_typeof(p_data->'slot_ids') = 'array' AND jsonb_array_length(p_data->'slot_ids') > 0 THEN
    SELECT array_agg(x::uuid) INTO slot_list FROM jsonb_array_elements_text(p_data->'slot_ids') x;
  ELSIF jsonb_typeof(c.terms->'calendar_v6'->'slot_ids') = 'array' THEN
    SELECT array_agg(x::uuid) INTO slot_list FROM jsonb_array_elements_text(c.terms->'calendar_v6'->'slot_ids') x;
  END IF;

  new_freq := coalesce(cardinality(slot_list), NULLIF(p_data->>'weekly_frequency', '')::integer, (c.terms->>'weekly_frequency')::integer, 1);

  SELECT name INTO teacher_nm FROM public.teachers WHERE id = new_teacher AND school_id = c.school_id;
  IF new_pkg_id IS NOT NULL THEN
    SELECT * INTO pkg FROM public.packages WHERE id = new_pkg_id AND school_id = c.school_id;
  END IF;

  updated_terms := c.terms;
  IF new_pkg_id IS NOT NULL AND pkg.id IS NOT NULL THEN
    updated_terms := updated_terms || jsonb_build_object('package_id', pkg.id, 'package_name', pkg.name);
  END IF;
  IF new_teacher IS NOT NULL THEN
    updated_terms := updated_terms || jsonb_build_object('teacher_id', new_teacher, 'teacher_name', coalesce(teacher_nm, c.terms->>'teacher_name'));
  END IF;

  IF jsonb_typeof(p_data->'slot_ids') = 'array' AND coalesce(cardinality(slot_list), 0) > 0 THEN
    SELECT array_agg(sl.weekday ORDER BY sl.weekday, sl.start_time), min(sl.start_time), coalesce(min(sl.duration_minutes), 60)
    INTO day_ids, first_hour, first_duration
    FROM public.calendar_slots sl
    WHERE sl.id = ANY(slot_list) AND sl.school_id = c.school_id;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'day', sl.weekday,
      'time', to_char(sl.start_time, 'HH24:MI'),
      'duration_minutes', sl.duration_minutes,
      'slot_id', sl.id
    ) ORDER BY sl.weekday, sl.start_time), '[]'::jsonb)
    INTO schedule
    FROM public.calendar_slots sl
    WHERE sl.id = ANY(slot_list) AND sl.school_id = c.school_id;

    DELETE FROM public.calendar_lessons
    WHERE contract_id = c.id
      AND school_id = c.school_id
      AND (
        (status IN ('scheduled', 'reserved') AND scheduled_date >= eff_date)
        OR (status = 'needs_reschedule' AND scheduled_date IS NULL AND original_date IS NULL)
      );

    SELECT count(*) FILTER (WHERE status <> 'cancelled'), coalesce(max(lesson_number), 0)
    INTO completed_count, l_num
    FROM public.calendar_lessons
    WHERE contract_id = c.id AND school_id = c.school_id;

    target_future_count := NULLIF(p_data->>'remaining_lessons', '')::integer;
    IF target_future_count IS NULL THEN
      target_future_count := greatest(1, coalesce(new_lessons_count, completed_count + 4) - completed_count);
    END IF;

    IF coalesce(c.terms->>'enrollment_mode', '') = 'recurrence' AND new_end_date IS NOT NULL AND new_end_date >= eff_date THEN
      projection := public.calendar_preview(c.school_id, new_teacher, eff_date, NULL, slot_list, new_end_date, 'recurrence');
    ELSIF NOT explicit_end_change AND original_end IS NOT NULL THEN
      -- D101: nao mexe no termino -> limita vagas ate original_end usando modo 'ongoing'
      IF original_end >= eff_date THEN
        projection := public.calendar_preview(c.school_id, new_teacher, eff_date, target_future_count, slot_list, original_end, 'ongoing');
      ELSE
        projection := jsonb_build_object('lessons', '[]'::jsonb, 'overflow_count', target_future_count);
      END IF;
      new_end_date := original_end;
    ELSIF req_end_date IS NOT NULL THEN
      -- Aditivo altera explicitamente o termino para req_end_date
      IF req_end_date >= eff_date THEN
        projection := public.calendar_preview(c.school_id, new_teacher, eff_date, target_future_count, slot_list, req_end_date, 'ongoing');
      ELSE
        projection := jsonb_build_object('lessons', '[]'::jsonb, 'overflow_count', target_future_count);
      END IF;
      new_end_date := req_end_date;
    ELSE
      -- Aditivo solicita recalculo do termino sem data fixa informada
      projection := public.calendar_preview(c.school_id, new_teacher, eff_date, target_future_count, slot_list, NULL, 'package');
      new_end_date := coalesce((projection->>'end_date')::date, original_end);
    END IF;

    inserted_count := 0;
    FOR les IN SELECT value FROM jsonb_array_elements(coalesce(projection->'lessons', '[]'::jsonb)) LOOP
      l_num := l_num + 1;
      INSERT INTO public.calendar_lessons(
        school_id, contract_id, teacher_id, slot_id, lesson_number,
        original_date, original_time, scheduled_date, start_time, duration_minutes, status
      ) VALUES (
        c.school_id, c.id, new_teacher, NULLIF(les->>'slot_id', '')::uuid, l_num,
        (les->>'date')::date, (les->>'time')::time, (les->>'date')::date, (les->>'time')::time,
        coalesce((les->>'duration')::integer, first_duration, 60), 'scheduled'
      );
      inserted_count := inserted_count + 1;
    END LOOP;

    -- D101/D109: aulas que passariam do termino ficam em needs_reschedule (origin overflow) com data/hora teóricas NOT NULL
    IF coalesce(c.terms->>'enrollment_mode', '') <> 'recurrence' AND new_end_date IS NOT NULL THEN
      pending_overflow := greatest(0, target_future_count - inserted_count);
      FOR k IN 1..pending_overflow LOOP
        l_num := l_num + 1;
        SELECT * INTO ov_slot FROM public._overflow_theoretical_slot(
          slot_list,
          coalesce(new_end_date, original_end, eff_date),
          k,
          coalesce(new_end_date, original_end, eff_date),
          coalesce(first_hour, CASE WHEN coalesce(c.terms->>'lesson_time', '') ~ '^[0-2]?[0-9]:[0-5][0-9](:[0-5][0-9])?$' THEN (c.terms->>'lesson_time')::time ELSE '00:00'::time END)
        );
        INSERT INTO public.calendar_lessons(
          school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
          original_date, original_time, scheduled_date, start_time, duration_minutes, status, origin
        ) VALUES (
          c.school_id, c.id, c.enrollment_id, new_teacher, NULL, l_num,
          ov_slot.out_date, ov_slot.out_time, NULL, NULL, coalesce(ov_slot.out_duration, first_duration, 60), 'needs_reschedule', 'overflow'
        );
      END LOOP;
    END IF;

    updated_terms := updated_terms || jsonb_build_object(
      'weekly_frequency', new_freq,
      'weekly_days', to_jsonb(day_ids),
      'lesson_time', to_char(first_hour, 'HH24:MI'),
      'lesson_schedule', schedule,
      'lessons_count', l_num,
      'end_date', coalesce(new_end_date::text, original_end::text),
      'calendar_v6', coalesce(c.terms->'calendar_v6', '{}'::jsonb) || jsonb_build_object(
        'slot_ids', to_jsonb(slot_list),
        'calculated_end', coalesce(new_end_date::text, original_end::text)
      )
    );

    IF c.student_id IS NOT NULL THEN
      UPDATE public.students
      SET calendar_teacher_id = new_teacher, calendar_slot_ids = slot_list, current_schedule = schedule, current_weekly_days = day_ids, current_lesson_time = first_hour
      WHERE id = c.student_id AND school_id = c.school_id;
    END IF;
    IF c.student2_id IS NOT NULL THEN
      UPDATE public.students
      SET calendar_teacher_id = new_teacher, calendar_slot_ids = slot_list, current_schedule = schedule, current_weekly_days = day_ids, current_lesson_time = first_hour
      WHERE id = c.student2_id AND school_id = c.school_id;
    END IF;
  END IF;

  addendum_record := jsonb_build_object(
    'id', gen_random_uuid(),
    'date', eff_date::text,
    'created_at', now(),
    'created_by', auth.uid(),
    'effective_date', eff_date,
    'previous_weekly_frequency', c.terms->'weekly_frequency',
    'new_weekly_frequency', new_freq,
    'previous_installment_amount', c.terms->'installment_amount',
    'new_installment_amount', new_installment,
    'previous_total_amount', c.terms->'total_amount',
    'new_total_amount', new_total,
    'previous_end_date', original_end::text,
    'end_date', coalesce(new_end_date::text, original_end::text),
    'pending_reschedule_count', pending_overflow,
    'reason', notes_in,
    'notes', notes_in,
    'document_name', doc_name,
    'document_data', doc_data
  );

  updated_terms := updated_terms || jsonb_build_object(
    'installment_amount', new_installment,
    'total_amount', new_total,
    'total_extenso', coalesce(NULLIF(p_data->>'total_extenso', ''), updated_terms->>'total_extenso'),
    'installments', new_installments,
    'lessons_count', coalesce(new_lessons_count, (updated_terms->>'lessons_count')::integer),
    'end_date', coalesce(new_end_date::text, original_end::text),
    'discount_amount', coalesce(NULLIF(p_data->>'discount_amount', ''), updated_terms->>'discount_amount'),
    'discount_until', coalesce(NULLIF(p_data->>'discount_until', ''), updated_terms->>'discount_until'),
    'addendums', coalesce(updated_terms->'addendums', '[]'::jsonb) || jsonb_build_array(addendum_record)
  );

  PERFORM set_config('campanella.allow_addendum', '1', true);

  UPDATE public.contracts
  SET
    terms = updated_terms,
    audit = coalesce(audit, '{}'::jsonb) || jsonb_build_object(
      'addendums', coalesce(audit->'addendums', '[]'::jsonb) || jsonb_build_array(addendum_record)
    )
  WHERE id = c.id AND school_id = c.school_id;

  UPDATE public.enrollments
     SET teacher_id = coalesce(new_teacher, teacher_id),
         lessons_count = coalesce(new_lessons_count, (updated_terms->>'lessons_count')::integer, lessons_count),
         weekly_frequency = coalesce(new_freq, weekly_frequency),
         end_date = coalesce(new_end_date, original_end, end_date),
         schedule_data = CASE WHEN slot_list IS NOT NULL AND cardinality(slot_list) > 0 THEN
           coalesce(schedule_data, '{}'::jsonb) || jsonb_build_object(
             'calendar_v6', updated_terms->'calendar_v6',
             'lesson_schedule', updated_terms->'lesson_schedule',
             'weekly_days', updated_terms->'weekly_days',
             'lesson_time', updated_terms->>'lesson_time'
           )
         ELSE schedule_data END,
         updated_at = now()
   WHERE id = c.enrollment_id AND school_id = c.school_id;

  PERFORM public._renumber_enrollment_lessons(c.school_id, c.enrollment_id);

  RETURN addendum_record;
END;
$function$
;

-- ------------------------------------------------------------------------------
-- 4. D109 + D111: adjust_ongoing_enrollment (data_inicial + needs_reschedule + original_date NOT NULL)
-- ------------------------------------------------------------------------------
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

  UPDATE public.enrollments
     SET ongoing_data = new_ongoing,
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
$function$
;

-- ------------------------------------------------------------------------------
-- 5. D109 + D111: calendar_adjust_ongoing_balance (mesma correção da cópia)
-- ------------------------------------------------------------------------------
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

  UPDATE public.enrollments
     SET ongoing_data = new_ongoing,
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
$function$
;


-- ------------------------------------------------------------------------------
-- 6. D110: Remover sobrecargas ambíguas de close_enrollment e
--    calendar_update_student_schedule + alinhar permissão/GRANTs
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.close_enrollment(uuid, text, date, date);
DROP FUNCTION IF EXISTS public.close_enrollment(uuid);
DROP FUNCTION IF EXISTS public.calendar_update_student_schedule(uuid, uuid, uuid, uuid[]);

CREATE OR REPLACE FUNCTION public.close_enrollment(p_contract_id uuid, p_reason text DEFAULT 'manual'::text, p_closed_date date DEFAULT NULL::date, p_cancellation_fee numeric DEFAULT NULL::numeric, p_last_installment numeric DEFAULT NULL::numeric, p_keep_until_date boolean DEFAULT false, p_document_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  eff_date date := coalesce(p_closed_date, today_sp);
  clean_reason text := coalesce(nullif(btrim(p_reason), ''), 'manual');
  is_natural_term_end boolean;
  notice_obj jsonb;
  v_sid uuid;
BEGIN
  -- Aceita contract_id ou enrollment_id
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id FOR UPDATE;
  IF NOT FOUND THEN
    SELECT * INTO c FROM public.contracts WHERE enrollment_id = p_contract_id FOR UPDATE;
  END IF;
  IF NOT FOUND OR (auth.role() <> 'service_role' AND NOT public.is_school_admin(c.school_id)) THEN
    RAISE EXCEPTION 'Apenas administradores podem encerrar ou cancelar matriculas';
  END IF;
  IF c.status <> 'signed' THEN
    RAISE EXCEPTION 'Somente matriculas assinadas e abertas podem ser encerradas';
  END IF;

  is_natural_term_end := lower(clean_reason) IN ('term_end', 'termino', 'fim_vigencia', 'rematricula_anterior');

  notice_obj := jsonb_build_object(
    'requested_at', now(),
    'requested_by', auth.uid(),
    'effective_date', eff_date,
    'reason', clean_reason,
    'cancellation_fee', p_cancellation_fee,
    'last_installment_amount', p_last_installment,
    'keep_until_date', p_keep_until_date,
    'document_note', p_document_note
  );

  PERFORM set_config('campanella.allow_addendum', '1', true);

  IF p_keep_until_date AND eff_date > today_sp THEN
    -- Aviso prévio com término futuro: mantém matrícula e horário ativos até eff_date; cancela apenas aulas após eff_date
    UPDATE public.enrollments
       SET closure_reason = clean_reason,
           cancellation_notice_at = today_sp,
           cancellation_effective_date = eff_date,
           updated_at = now()
     WHERE id = c.enrollment_id AND school_id = c.school_id;

    UPDATE public.contracts
       SET closure_reason = clean_reason,
           terms = coalesce(terms, '{}'::jsonb) || jsonb_build_object(
             'cancellation_notice_at', today_sp::text,
             'cancellation_effective_date', eff_date::text,
             'cancellation_reason', clean_reason
           ),
           audit = coalesce(audit, '{}'::jsonb) || jsonb_build_object('cancellation_notice', notice_obj)
     WHERE id = c.id AND school_id = c.school_id;

    UPDATE public.calendar_lessons
       SET status = 'cancelled', scheduled_date = NULL, start_time = NULL, reservation_expires_at = NULL, updated_at = now()
     WHERE enrollment_id = c.enrollment_id
       AND school_id = c.school_id
       AND status IN ('reserved', 'scheduled', 'needs_reschedule')
       AND scheduled_date > eff_date;
  ELSE
    -- Cancelamento imediato (ou encerramento por término): atualiza matrícula E contrato automaticamente
    UPDATE public.enrollments
       SET status = CASE WHEN is_natural_term_end THEN 'closed' ELSE 'cancelled' END,
           closed_at = coalesce(p_closed_date::timestamptz, now()),
           closure_reason = clean_reason,
           cancellation_effective_date = eff_date,
           updated_at = now()
     WHERE id = c.enrollment_id AND school_id = c.school_id;

    UPDATE public.contracts
       SET status = 'closed',
           closed_at = coalesce(p_closed_date::timestamptz, now()),
           closure_reason = clean_reason,
           terms = coalesce(terms, '{}'::jsonb) || jsonb_build_object(
             'cancellation_effective_date', eff_date::text,
             'cancellation_reason', clean_reason
           ),
           audit = coalesce(audit, '{}'::jsonb) || jsonb_build_object('cancellation_notice', notice_obj)
     WHERE id = c.id AND school_id = c.school_id AND status = 'signed';

    UPDATE public.calendar_lessons
       SET status = 'cancelled', scheduled_date = NULL, start_time = NULL, reservation_expires_at = NULL, updated_at = now()
     WHERE enrollment_id = c.enrollment_id
       AND school_id = c.school_id
       AND status IN ('reserved', 'scheduled', 'needs_reschedule')
       AND (scheduled_date IS NULL OR scheduled_date > eff_date);

    -- Regra preservada: encerrar por TÉRMINO mantém horário semanal; CANCELAR remove horário se sem outra matrícula/aulas
    IF NOT is_natural_term_end THEN
      FOREACH v_sid IN ARRAY ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[c.student_id, c.student2_id]) AS x WHERE x IS NOT NULL) LOOP
        PERFORM public._sync_student_schedule_after_enrollment_change(c.school_id, v_sid);
      END LOOP;
    END IF;
  END IF;
END;
$function$
;

REVOKE ALL ON FUNCTION public.close_enrollment(uuid, text, date, numeric, numeric, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_enrollment(uuid, text, date, numeric, numeric, boolean, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.adjust_ongoing_enrollment(uuid, jsonb, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_ongoing_enrollment(uuid, jsonb, text, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_adjust_ongoing_balance(uuid, jsonb, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_adjust_ongoing_balance(uuid, jsonb, text, boolean) TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
