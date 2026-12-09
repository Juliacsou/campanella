-- =============================================================================
-- Migration 55 — Campanella v8.10.0 — M22 (Renumeração unificada por data) +
-- M19/D108 (Excedentes: somente schedule_after_end e to_reschedule)
-- Idempotente (CREATE OR REPLACE). Não altera dados reais em massa.
-- =============================================================================

CREATE OR REPLACE FUNCTION public._renumber_enrollment_lessons(p_school uuid, p_enrollment uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_done_before integer := 0;
  v_has_lessons boolean := false;
BEGIN
  IF p_school IS NULL OR p_enrollment IS NULL THEN
    RETURN;
  END IF;

  SELECT EXISTS(
    SELECT 1 FROM public.calendar_lessons
     WHERE school_id = p_school AND enrollment_id = p_enrollment
  ) INTO v_has_lessons;
  IF NOT v_has_lessons THEN
    RETURN;
  END IF;

  SELECT coalesce(
           (e.ongoing_data->>'lessons_done_before')::integer,
           (c.terms->'ongoing'->>'lessons_done_before')::integer,
           (c.terms->>'lessons_done_before')::integer,
           0
         )
    INTO v_done_before
    FROM public.enrollments e
    LEFT JOIN public.contracts c ON c.enrollment_id = e.id
   WHERE e.id = p_enrollment AND e.school_id = p_school
   LIMIT 1;
  v_done_before := greatest(0, coalesce(v_done_before, 0));

  UPDATE public.calendar_lessons
     SET lesson_number = lesson_number + 1000
   WHERE school_id = p_school
     AND enrollment_id = p_enrollment;

  WITH ordered AS (
    SELECT id,
           v_done_before + row_number() OVER (
             ORDER BY
               CASE WHEN status = 'cancelled' THEN 2
                    WHEN scheduled_date IS NOT NULL THEN 0
                    ELSE 1 END ASC,
               scheduled_date ASC NULLS LAST,
               start_time ASC NULLS LAST,
               lesson_number ASC,
               created_at ASC,
               id ASC
           ) AS rn
      FROM public.calendar_lessons
     WHERE school_id = p_school
       AND enrollment_id = p_enrollment
  )
  UPDATE public.calendar_lessons cl
     SET lesson_number = ordered.rn
    FROM ordered
   WHERE cl.id = ordered.id;
END;
$function$;
REVOKE ALL ON FUNCTION public._renumber_enrollment_lessons(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._renumber_enrollment_lessons(uuid, uuid) TO service_role;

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

        WHILE extra_scheduled < overflow_count LOOP
          INSERT INTO public.calendar_lessons(
            school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
            original_date, original_time, scheduled_date, start_time, duration_minutes,
            status, origin
          )
          VALUES(
            NEW.school_id, NEW.id, NEW.enrollment_id, p_teacher, NULL, curr_lesson_num,
            NULL, NULL, NULL, NULL, slot_dur,
            'needs_reschedule', 'overflow'
          );
          curr_lesson_num := curr_lesson_num + 1;
          extra_scheduled := extra_scheduled + 1;
        END LOOP;

      ELSE
        -- D108: to_reschedule (padrão) cria de fato as aulas excedentes em needs_reschedule (sem data)
        extra_scheduled := 0;
        WHILE extra_scheduled < overflow_count LOOP
          INSERT INTO public.calendar_lessons(
            school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
            original_date, original_time, scheduled_date, start_time, duration_minutes,
            status, origin
          )
          VALUES(
            NEW.school_id, NEW.id, NEW.enrollment_id, p_teacher, NULL, curr_lesson_num,
            NULL, NULL, NULL, NULL, slot_dur,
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

CREATE OR REPLACE FUNCTION public.calendar_reschedule(p_lesson uuid, p_date date, p_time time without time zone, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  l public.calendar_lessons%ROWTYPE;
  contract_status text;
  v_slot_duration integer;
BEGIN
 SELECT * INTO l FROM public.calendar_lessons WHERE id=p_lesson FOR UPDATE;
 IF NOT FOUND OR NOT public.calendar_can_manage(l.school_id,l.teacher_id) THEN RAISE EXCEPTION 'Aula indisponivel'; END IF;
 IF l.status NOT IN ('scheduled','needs_reschedule','reserved') THEN RAISE EXCEPTION 'Esta aula ja foi concluida ou cancelada'; END IF;
 SELECT status INTO contract_status FROM public.contracts WHERE id=l.contract_id AND school_id=l.school_id;
 IF contract_status NOT IN ('signed','draft','sent','pre_enrolled','ready_manual') THEN RAISE EXCEPTION 'Contrato encerrado'; END IF;
 IF contract_status<>'signed' AND NOT public.is_school_admin(l.school_id) THEN RAISE EXCEPTION 'Pre-reservas so podem ser alteradas pela administracao'; END IF;
 IF p_date<(now() AT TIME ZONE 'America/Sao_Paulo')::date THEN RAISE EXCEPTION 'Escolha uma data atual ou futura'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(l.school_id::text,101));
 PERFORM pg_advisory_xact_lock(hashtextextended(l.teacher_id::text,0));
 PERFORM public.calendar_expire_reservations(l.teacher_id);

 -- Localiza a duração do slot na grade do professor se houver
 SELECT s.duration_minutes INTO v_slot_duration
 FROM public.calendar_slots s
 WHERE s.school_id = l.school_id AND s.teacher_id = l.teacher_id AND s.active
   AND s.start_time = p_time
   AND (s.slot_date = p_date OR (s.slot_date IS NULL AND s.weekday = extract(dow FROM p_date)))
 LIMIT 1;

 IF NOT public.calendar_slot_available(l.school_id, l.teacher_id, p_date, p_time, coalesce(v_slot_duration, l.duration_minutes), p_lesson) THEN
  RAISE EXCEPTION 'Horario nao disponivel. Cadastre um horario avulso quando necessario'; END IF;

 INSERT INTO public.calendar_lesson_history(school_id,lesson_id,actor_id,event,old_date,old_time,new_date,new_time,note)
 VALUES(l.school_id,l.id,auth.uid(),'rescheduled',l.scheduled_date,l.start_time,p_date,p_time,nullif(left(coalesce(p_note,''),300),''));

 UPDATE public.calendar_lessons
 SET scheduled_date=p_date,
     start_time=p_time,
     duration_minutes=coalesce(v_slot_duration, duration_minutes),
     manual_override=true,
     status=CASE WHEN contract_status='signed' THEN 'scheduled' ELSE 'reserved' END,
     reservation_expires_at=CASE WHEN contract_status='signed' THEN NULL ELSE now()+interval '14 days' END,
     updated_at=now()
 WHERE id=l.id;

 PERFORM public._renumber_enrollment_lessons(l.school_id, l.enrollment_id);
END $function$
;

CREATE OR REPLACE FUNCTION public.calendar_skip_lesson(p_lesson uuid, p_note text DEFAULT NULL::text, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  l public.calendar_lessons%ROWTYPE;
  c public.contracts%ROWTYPE;
  target_slots uuid[];
  last_contract_date date;
  start_search date;
  forecast jsonb;
  new_row jsonb;
  new_date date;
  new_time time without time zone;
  new_duration integer;
  new_slot_id uuid;
  old_date_val date;
  old_time_val time without time zone;
  note_val text;
  max_num integer;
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

  PERFORM pg_advisory_xact_lock(hashtextextended(l.school_id::text, 101));
  PERFORM pg_advisory_xact_lock(hashtextextended(l.teacher_id::text, 0));
  PERFORM public.calendar_expire_reservations(l.teacher_id);

  -- 1. Identificar os horarios semanais habituais do aluno
  IF c.student_id IS NOT NULL THEN
    SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_slots sl
      JOIN public.students st ON st.id = c.student_id AND st.school_id = l.school_id
     WHERE sl.school_id = l.school_id
       AND sl.teacher_id = l.teacher_id
       AND sl.active
       AND sl.slot_date IS NULL
       AND sl.id = ANY(coalesce(st.calendar_slot_ids, '{}'::uuid[]));
  END IF;

  IF coalesce(cardinality(target_slots), 0) = 0 THEN
    SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_slots sl
     WHERE sl.school_id = l.school_id
       AND sl.teacher_id = l.teacher_id
       AND sl.active
       AND sl.slot_date IS NULL
       AND sl.id IN (
         SELECT (jsonb_array_elements_text(coalesce(c.terms->'calendar_v6'->'slot_ids', '[]'::jsonb)))::uuid
       );
  END IF;

  IF coalesce(cardinality(target_slots), 0) = 0 AND l.slot_id IS NOT NULL THEN
    SELECT coalesce(array_agg(sl.id), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_slots sl
     WHERE sl.id = l.slot_id
       AND sl.school_id = l.school_id
       AND sl.teacher_id = l.teacher_id
       AND sl.active
       AND sl.slot_date IS NULL;
  END IF;

  IF coalesce(cardinality(target_slots), 0) = 0 THEN
    SELECT coalesce(array_agg(DISTINCT sl.id), '{}'::uuid[])
      INTO target_slots
      FROM public.calendar_lessons l2
      JOIN public.calendar_slots sl ON sl.id = l2.slot_id
     WHERE l2.school_id = l.school_id
       AND l2.contract_id = l.contract_id
       AND sl.teacher_id = l.teacher_id
       AND sl.active
       AND sl.slot_date IS NULL;
  END IF;

  IF coalesce(cardinality(target_slots), 0) = 0 THEN
    RAISE EXCEPTION 'Nao foi possivel identificar o horario semanal fixo do aluno para adicionar a aula ao final.';
  END IF;

  -- 2. Determinar a ultima data agendada do contrato (excluindo esta aula)
  SELECT max(coalesce(l2.scheduled_date, l2.original_date))
    INTO last_contract_date
    FROM public.calendar_lessons l2
   WHERE l2.school_id = l.school_id
     AND l2.contract_id = l.contract_id
     AND l2.id <> l.id
     AND l2.status IN ('scheduled', 'reserved', 'completed', 'absent_consumed');

  old_date_val := coalesce(l.scheduled_date, l.original_date);
  old_time_val := coalesce(l.start_time, l.original_time);

  start_search := greatest(
    coalesce(last_contract_date, current_day),
    coalesce(old_date_val, current_day) + 1,
    current_day
  );

  forecast := public.calendar_preview(l.school_id, l.teacher_id, start_search, 1, target_slots);
  new_row := forecast->'lessons'->0;
  IF new_row IS NULL THEN
    RAISE EXCEPTION 'Nao foi possivel encontrar uma nova data disponivel no final do cronograma.';
  END IF;

  new_date := (new_row->>'date')::date;
  new_time := (new_row->>'time')::time;
  new_duration := (new_row->>'duration')::integer;
  new_slot_id := (new_row->>'slot_id')::uuid;

  IF NOT p_dry_run THEN
    note_val := coalesce(
      nullif(left(btrim(coalesce(p_note, '')), 300), ''),
      'Data pulada — aula adicionada ao final do cronograma'
    );

    INSERT INTO public.calendar_lesson_history(
      school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note
    )
    VALUES(
      l.school_id, l.id, auth.uid(), 'skipped_to_end', old_date_val, old_time_val, new_date, new_time, note_val
    );

    UPDATE public.calendar_lessons
       SET scheduled_date = new_date,
           start_time = new_time,
           duration_minutes = new_duration,
           slot_id = new_slot_id,
           manual_override = false,
           status = CASE WHEN c.status = 'signed' THEN 'scheduled' ELSE 'reserved' END,
           reservation_expires_at = CASE WHEN c.status = 'signed' THEN NULL ELSE now() + interval '14 days' END,
           updated_at = now()
     WHERE id = l.id;

    PERFORM public._renumber_enrollment_lessons(l.school_id, l.enrollment_id);
  END IF;

  RETURN jsonb_build_object(
    'lesson_id', l.id,
    'old_date', old_date_val,
    'old_time', to_char(old_time_val, 'HH24:MI'),
    'new_date', new_date,
    'new_time', to_char(new_time, 'HH24:MI'),
    'duration', new_duration,
    'slot_id', new_slot_id,
    'dry_run', p_dry_run
  );
END $function$
;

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
    school_id, student_id, contract_id, enrollment_id, teacher_id, start_date, end_date, reason, created_by
  ) VALUES (
    p_school, p_student, c.id, c.enrollment_id, t_id, p_from, p_to, btrim(p_reason), auth.uid()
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

  PERFORM public._renumber_enrollment_lessons(p_school, c.enrollment_id);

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

CREATE OR REPLACE FUNCTION public.calendar_cancel_student_pause(p_pause uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  sp public.calendar_student_pauses%ROWTYPE;
  isadmin boolean;
  own_teacher uuid;
BEGIN
  SELECT * INTO sp FROM public.calendar_student_pauses WHERE id = p_pause FOR UPDATE;
  IF NOT FOUND OR sp.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'Pausa não encontrada ou já cancelada';
  END IF;

  IF NOT public.has_active_school_license(sp.school_id) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  IF auth.role() IN ('service_role', 'postgres') OR session_user IN ('postgres', 'supabase_admin') THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(sp.school_id);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = sp.school_id AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR sp.teacher_id IS DISTINCT FROM own_teacher THEN
      RAISE EXCEPTION 'Acesso negado';
    END IF;
  END IF;

  UPDATE public.calendar_student_pauses
     SET cancelled_at = now(),
         cancelled_by = auth.uid()
   WHERE id = p_pause;

  IF sp.enrollment_id IS NOT NULL THEN
    PERFORM public._renumber_enrollment_lessons(sp.school_id, sp.enrollment_id);
  END IF;

  RETURN jsonb_build_object('success', true, 'id', p_pause);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.calendar_create_block(p_school uuid, p_teacher uuid, p_from date, p_to date, p_reason text, p_start time without time zone DEFAULT NULL::time without time zone, p_end time without time zone DEFAULT NULL::time without time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  new_id uuid;
  affected integer := 0;
  item record;
  mode_ text;
  today_date date;
  is_hist boolean;
  affected_list jsonb := '[]'::jsonb;
  affected_enrollments uuid[] := '{}'::uuid[];
  v_enr uuid;
BEGIN
  IF p_teacher IS NULL THEN
    IF NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN
      RAISE EXCEPTION 'Somente o administrador bloqueia a escola';
    END IF;
  ELSIF NOT public.calendar_can_manage(p_school, p_teacher) THEN
    RAISE EXCEPTION 'Acesso negado';
  END IF;

  today_date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;

  -- Professor não pode cadastrar bloqueio no passado (só administrador)
  IF p_teacher IS NOT NULL AND p_from < today_date AND NOT public.is_school_admin(p_school) THEN
    RAISE EXCEPTION 'Apenas administradores podem registrar calendário passado';
  END IF;

  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_from < '2000-01-01'::date
     OR length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 2 AND 140
     OR (p_start IS NULL) <> (p_end IS NULL) OR (p_start IS NOT NULL AND p_start >= p_end) THEN
    RAISE EXCEPTION 'Confira as datas, horas e o motivo do bloqueio';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_school::text, 101));
  IF p_teacher IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(p_teacher::text, 0));
  END IF;

  is_hist := (p_to < today_date);

  INSERT INTO public.calendar_blocks(
    school_id, teacher_id, start_date, end_date, start_time, end_time, reason, created_by, is_historical, source
  )
  VALUES(
    p_school, p_teacher, p_from, p_to, p_start, p_end, btrim(p_reason), auth.uid(), is_hist, 'manual'
  )
  RETURNING id INTO new_id;

  -- Aulas passadas (< today_date) NUNCA são alteradas
  FOR item IN SELECT l.id, l.school_id, l.enrollment_id, l.scheduled_date, l.start_time, c.terms,
                     coalesce(s.full_name, c.terms->>'student_name', 'Aluno') AS student_name,
                     coalesce(t.name, c.terms->>'teacher_name', 'Professor') AS teacher_name
    FROM public.calendar_lessons l
    LEFT JOIN public.contracts c ON c.id = l.contract_id
    LEFT JOIN public.students s ON s.id = c.student_id
    LEFT JOIN public.teachers t ON t.id = l.teacher_id
    WHERE l.school_id = p_school AND (p_teacher IS NULL OR l.teacher_id = p_teacher)
      AND l.status IN ('reserved', 'scheduled')
      AND l.scheduled_date BETWEEN p_from AND p_to
      AND l.scheduled_date >= today_date
      AND (p_start IS NULL OR (l.start_time < p_end AND (l.start_time + l.duration_minutes * interval '1 minute')::time > p_start))
    FOR UPDATE OF l
  LOOP
    IF item.enrollment_id IS NOT NULL AND NOT (item.enrollment_id = ANY(affected_enrollments)) THEN
      affected_enrollments := array_append(affected_enrollments, item.enrollment_id);
    END IF;
    affected_list := affected_list || jsonb_build_object(
      'lesson_id', item.id,
      'student_name', item.student_name,
      'date', item.scheduled_date,
      'time', to_char(item.start_time, 'HH24:MI'),
      'teacher_name', item.teacher_name
    );

    mode_ := coalesce(item.terms->>'enrollment_mode', 'package');
    IF mode_ = 'recurrence' THEN
      UPDATE public.calendar_lessons
        SET status = 'cancelled', scheduled_date = NULL, start_time = NULL, updated_at = now()
        WHERE id = item.id;
      INSERT INTO public.calendar_lesson_history(school_id, lesson_id, actor_id, event, old_date, old_time, note)
      VALUES(item.school_id, item.id, auth.uid(), 'cancelled_by_block', item.scheduled_date, item.start_time, p_reason);
    ELSE
      UPDATE public.calendar_lessons
        SET status = 'needs_reschedule', scheduled_date = NULL, start_time = NULL, updated_at = now()
        WHERE id = item.id;
      INSERT INTO public.calendar_lesson_history(school_id, lesson_id, actor_id, event, old_date, old_time, note)
      VALUES(item.school_id, item.id, auth.uid(), 'blocked', item.scheduled_date, item.start_time, p_reason);
      affected := affected + 1;
    END IF;
  END LOOP;

  -- Se em modo recorrência houve canceladas, total afetado considera todas
  IF jsonb_array_length(affected_list) > affected THEN
    affected := jsonb_array_length(affected_list);
  END IF;

  FOREACH v_enr IN ARRAY affected_enrollments LOOP
    PERFORM public._renumber_enrollment_lessons(p_school, v_enr);
  END LOOP;

  UPDATE public.calendar_blocks
  SET affected_count = affected,
      affected_lessons = affected_list
  WHERE id = new_id;

  RETURN jsonb_build_object('id', new_id, 'pending', affected, 'is_historical', is_hist, 'affected_lessons', affected_list);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.calendar_cancel_block(p_block uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE b public.calendar_blocks%ROWTYPE;
  v_enr uuid;
BEGIN
 SELECT * INTO b FROM public.calendar_blocks WHERE id=p_block FOR UPDATE;
 IF NOT FOUND OR b.cancelled_at IS NOT NULL THEN RAISE EXCEPTION 'Bloqueio nao encontrado'; END IF;
 IF b.teacher_id IS NULL THEN
  IF NOT public.is_school_admin(b.school_id) THEN RAISE EXCEPTION 'Acesso negado'; END IF;
 ELSIF NOT public.calendar_can_manage(b.school_id,b.teacher_id) THEN RAISE EXCEPTION 'Acesso negado'; END IF;
 UPDATE public.calendar_blocks SET cancelled_at=now(),cancelled_by=auth.uid() WHERE id=p_block;
 FOR v_enr IN
   SELECT DISTINCT l.enrollment_id
     FROM public.calendar_lessons l
    WHERE l.school_id = b.school_id
      AND l.enrollment_id IS NOT NULL
      AND (b.teacher_id IS NULL OR l.teacher_id = b.teacher_id)
      AND (l.original_date BETWEEN b.start_date AND b.end_date OR l.scheduled_date BETWEEN b.start_date AND b.end_date)
 LOOP
   PERFORM public._renumber_enrollment_lessons(b.school_id, v_enr);
 END LOOP;
END; $function$
;

CREATE OR REPLACE FUNCTION public.calendar_cancel_lesson(p_lesson uuid, p_reason text DEFAULT NULL::text)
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

    PERFORM public._renumber_enrollment_lessons(l.school_id, l.enrollment_id);
    RETURN jsonb_build_object('success', true, 'id', p_lesson, 'action', 'cancelled', 'mode', 'recurrence');
  ELSE
    -- Em pacote fechado: não consome nem perde aula do saldo e NUNCA altera end_date do contrato (D76).
    -- Simula primeiro via calendar_skip_lesson(p_dry_run => true): se a nova data couber dentro da
    -- vigência atual (<= end_date), empurra para o final; se ultrapassar end_date ou não houver
    -- horário fixo/vaga, mantém pendente para reagendamento dentro da vigência.
    -- Qualquer outro erro (D75) é propagado sem alterar a aula.
    BEGIN
      skip_res := public.calendar_skip_lesson(
        p_lesson,
        coalesce(reason_txt, 'Aula cancelada — realocada para o final do pacote'),
        true
      );
      new_date := (skip_res->>'new_date')::date;

      IF new_date IS NOT NULL
         AND nullif(c.terms->>'end_date', '') IS NOT NULL
         AND new_date > (c.terms->>'end_date')::date THEN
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
          coalesce(reason_txt, 'Aula cancelada no pacote — mantida para reagendamento dentro da vigência do contrato')
        );

        PERFORM public._renumber_enrollment_lessons(l.school_id, l.enrollment_id);
        RETURN jsonb_build_object('success', true, 'id', p_lesson, 'action', 'needs_reschedule', 'mode', 'package');
      END IF;

      skip_res := public.calendar_skip_lesson(
        p_lesson,
        coalesce(reason_txt, 'Aula cancelada — realocada para o final do pacote'),
        false
      );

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

        PERFORM public._renumber_enrollment_lessons(l.school_id, l.enrollment_id);
        RETURN jsonb_build_object('success', true, 'id', p_lesson, 'action', 'needs_reschedule', 'mode', 'package');
      END IF;
      RAISE;
    END;
  END IF;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.calendar_delete_lesson(p_lesson uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

  -- Exclusão lógica: remove da grade e do saldo ativo sem apagar calendar_lesson_history nem depender de CASCADE.
  UPDATE public.calendar_lessons
     SET status = 'cancelled',
         scheduled_date = NULL,
         start_time = NULL,
         updated_at = now()
   WHERE id = l.id;

  INSERT INTO public.calendar_lesson_history(
    school_id, lesson_id, actor_id, event, old_date, old_time, note
  ) VALUES (
    l.school_id, l.id, auth.uid(), 'deleted', l.scheduled_date, l.start_time,
    'Aula excluída da agenda (histórico preservado)'
  );

  PERFORM public._renumber_enrollment_lessons(l.school_id, l.enrollment_id);
  RETURN jsonb_build_object('success', true, 'id', p_lesson, 'logical_delete', true);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.calendar_edit_weekly_slot(p_slot uuid, p_weekday integer, p_start time without time zone, p_duration integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE s public.calendar_slots%ROWTYPE; l record; next_date date;
 old_day integer; current_day date:=(now() AT TIME ZONE 'America/Sao_Paulo')::date;
 attempt integer; moved integer:=0; affected integer:=0; max_attempts integer:=104;
 affected_enrollments uuid[]:='{}'::uuid[]; v_enr uuid;
BEGIN
 SELECT * INTO s FROM public.calendar_slots WHERE id=p_slot FOR UPDATE;
 IF NOT FOUND OR NOT s.active OR s.slot_date IS NOT NULL OR NOT public.calendar_can_manage(s.school_id,s.teacher_id) THEN
  RAISE EXCEPTION 'Somente horarios semanais ativos podem ser editados'; END IF;
 IF p_weekday NOT BETWEEN 0 AND 6 OR p_duration NOT BETWEEN 15 AND 240 OR p_start IS NULL
  OR EXTRACT(EPOCH FROM p_start)/60+p_duration>1440 THEN RAISE EXCEPTION 'Dia, hora ou duracao invalida'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(s.school_id::text,101));
 PERFORM pg_advisory_xact_lock(hashtextextended(s.teacher_id::text,0));
 PERFORM public.calendar_expire_reservations(s.teacher_id);
 -- Nao permitir que o novo horario se sobreponha a outra disponibilidade recorrente.
 IF EXISTS (SELECT 1 FROM public.calendar_slots x WHERE x.teacher_id=s.teacher_id AND x.id<>s.id AND x.active
  AND x.slot_date IS NULL AND x.weekday=p_weekday
  AND EXTRACT(EPOCH FROM x.start_time)/60 < EXTRACT(EPOCH FROM p_start)/60+p_duration
  AND EXTRACT(EPOCH FROM x.start_time)/60+x.duration_minutes > EXTRACT(EPOCH FROM p_start)/60) THEN
  RAISE EXCEPTION 'Novo horario sobrepoe outro horario semanal do professor'; END IF;
 SELECT count(*) INTO affected FROM public.calendar_lessons x
 WHERE x.slot_id=s.id AND NOT x.manual_override AND x.status IN ('scheduled','reserved') AND x.scheduled_date>=current_day;
 UPDATE public.calendar_slots SET weekday=p_weekday,start_time=p_start,duration_minutes=p_duration WHERE id=s.id;
 FOR l IN SELECT x.id,x.school_id,x.teacher_id,x.scheduled_date,x.start_time,x.duration_minutes,x.contract_id,x.enrollment_id,
                   c.terms->>'start_date' AS contract_start
  FROM public.calendar_lessons x JOIN public.contracts c ON c.id=x.contract_id
  WHERE x.slot_id=s.id AND NOT x.manual_override
   AND x.status IN ('scheduled','reserved') AND x.scheduled_date>=current_day
  ORDER BY x.scheduled_date,x.start_time,x.lesson_number
 LOOP
  -- A semana da aula permanece a referencia. Em caso de feriado ou conflito,
  -- so pula para a proxima semana valida; nunca sobrescreve outra aula.
  next_date:=l.scheduled_date-extract(dow FROM l.scheduled_date)::int+p_weekday;
  IF next_date<current_day THEN
    next_date:=next_date+((current_day-next_date+6)/7)*7;
  END IF;
  IF l.contract_start IS NOT NULL AND next_date<l.contract_start::date THEN
    next_date:=next_date+((l.contract_start::date-next_date+6)/7)*7;
  END IF;
  attempt:=0;
  WHILE NOT public.calendar_slot_available(s.school_id,s.teacher_id,next_date,p_start,p_duration,l.id) LOOP
   next_date:=next_date+7; attempt:=attempt+1;
   IF attempt>=max_attempts THEN
    RAISE EXCEPTION 'Nao foi possivel atualizar todas as aulas sem conflitos. Nenhuma alteracao foi salva. Reagende as aulas pendentes individualmente.';
   END IF;
  END LOOP;
  INSERT INTO public.calendar_lesson_history(school_id,lesson_id,actor_id,event,old_date,old_time,new_date,new_time,note)
   VALUES(l.school_id,l.id,auth.uid(),'recurring_slot_changed',l.scheduled_date,l.start_time,next_date,p_start,
    'Horario semanal atualizado com confirmacao do professor/administrador');
  UPDATE public.calendar_lessons SET scheduled_date=next_date,start_time=p_start,duration_minutes=p_duration,updated_at=now()
   WHERE id=l.id;
  IF l.enrollment_id IS NOT NULL AND NOT (l.enrollment_id = ANY(affected_enrollments)) THEN
   affected_enrollments:=array_append(affected_enrollments,l.enrollment_id);
  END IF;
  moved:=moved+1;
 END LOOP;
 FOREACH v_enr IN ARRAY affected_enrollments LOOP
  PERFORM public._renumber_enrollment_lessons(s.school_id, v_enr);
 END LOOP;
 RETURN jsonb_build_object('updated',moved,'affected',affected,'teacher_id',s.teacher_id);
END $function$
;

CREATE OR REPLACE FUNCTION public.calendar_update_student_schedule(p_school uuid, p_student uuid, p_teacher uuid, p_slots uuid[], p_from_date date DEFAULT NULL::date, p_until_date date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  student_row public.students%ROWTYPE;
  current_teacher uuid;
  return_teacher uuid;
  return_slots uuid[];
  teacher_changed boolean;
  is_temporary boolean;
  effective_from date;
  window_start date;
  temp_gen_start date;
  temp_gen_end date;
  window_end date;
  return_start date;
  in_return_weekday boolean := false;
  in_temp_weekday boolean := false;
  temp_in_last_week integer := 0;
  weekly_quota integer := 1;
  new_weekly_limit integer := 1;
  c record;
  lesson record;
  slot_rec record;
  old_rows jsonb;
  window_old_rows jsonb;
  window_count integer := 0;
  temp_chosen jsonb;
  chosen jsonb;
  old_row jsonb;
  new_row jsonb;
  old_dt date;
  w_start date;
  w_end date;
  search_start date;
  search_end date;
  contract_start date;
  contract_end date;
  count_to_move integer;
  n integer;
  i integer;
  d date;
  attempts integer;
  lessons_in_week integer;
  placed_in_week integer;
  matched boolean;
  row_teacher uuid;
  row_is_temp boolean;
  note_text text;
  pending_reason text;
  event_name text;
  updated_total integer := 0;
  pending_total integer := 0;
  current_day date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  lock_teacher uuid;
BEGIN
  IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR NOT public.has_active_school_license(p_school)) THEN
    RAISE EXCEPTION 'Acesso nao autorizado ou licenca indisponivel';
  END IF;

  SELECT * INTO student_row FROM public.students
   WHERE school_id = p_school AND id = p_student FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Aluno nao encontrado nesta escola'; END IF;

  current_teacher := student_row.calendar_teacher_id;
  IF current_teacher IS NULL THEN
    SELECT (c0.terms->>'teacher_id')::uuid INTO current_teacher
    FROM public.contracts c0 WHERE c0.school_id = p_school AND c0.student_id = p_student
      AND c0.status = 'signed' AND c0.terms->'calendar_v6' IS NOT NULL
    ORDER BY c0.created_at DESC LIMIT 1;
  END IF;
  IF current_teacher IS NULL THEN RAISE EXCEPTION 'Professor atual nao identificado'; END IF;

  teacher_changed := (current_teacher IS DISTINCT FROM p_teacher);
  IF auth.role() <> 'service_role' THEN
    IF teacher_changed THEN
      IF NOT public.is_school_admin(p_school) THEN
        RAISE EXCEPTION 'Somente a administracao pode transferir o aluno para outro professor';
      END IF;
    ELSIF NOT public.calendar_can_manage(p_school, current_teacher) THEN
      RAISE EXCEPTION 'Voce nao pode editar a agenda deste aluno';
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.teachers t
      WHERE t.id = p_teacher AND t.school_id = p_school AND t.active) THEN
    RAISE EXCEPTION 'Professor de destino nao esta ativo nesta escola';
  END IF;

  IF coalesce(cardinality(p_slots), 0) NOT BETWEEN 1 AND 14 OR
     (SELECT count(DISTINCT id) FROM unnest(coalesce(p_slots, '{}'::uuid[])) AS slot_ids(id)) <> cardinality(p_slots) THEN
    RAISE EXCEPTION 'Selecione de 1 a 14 horarios semanais distintos';
  END IF;

  IF (SELECT count(*) FROM public.calendar_slots sl WHERE sl.id = ANY(p_slots)
    AND sl.school_id = p_school AND sl.teacher_id = p_teacher AND sl.active AND sl.slot_date IS NULL)
       <> cardinality(p_slots) THEN
    RAISE EXCEPTION 'Os horarios escolhidos devem pertencer ao professor de destino';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.contracts c0 WHERE c0.school_id = p_school
   AND (c0.student_id = p_student OR c0.student2_id = p_student) AND c0.status = 'signed'
   AND c0.terms->'calendar_v6' IS NOT NULL) THEN
    RAISE EXCEPTION 'E necessaria matricula V6 assinada para alterar a agenda';
  END IF;

  IF teacher_changed AND EXISTS (SELECT 1 FROM public.contracts c0
   WHERE c0.school_id = p_school AND (c0.student_id = p_student OR c0.student2_id = p_student) AND
    c0.status IN ('pre_enrolled', 'ready_manual') AND c0.terms->'calendar_v6' IS NOT NULL) THEN
    RAISE EXCEPTION 'Ha pre-matricula pendente. Finalize-a antes de transferir o professor';
  END IF;

  IF p_from_date IS NOT NULL AND p_from_date < current_day THEN
    RAISE EXCEPTION 'A data inicial da alteracao nao pode ser anterior a hoje';
  END IF;

  effective_from := coalesce(p_from_date, current_day);
  is_temporary := (p_until_date IS NOT NULL);
  new_weekly_limit := greatest(1, cardinality(p_slots));

  IF is_temporary AND p_until_date < effective_from THEN
    RAISE EXCEPTION 'A data de fim nao pode ser anterior a data de inicio';
  END IF;

  return_teacher := current_teacher;
  SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
    INTO return_slots
    FROM public.calendar_slots sl
   WHERE sl.school_id = p_school
     AND sl.teacher_id = return_teacher
     AND sl.active
     AND sl.slot_date IS NULL
     AND sl.id = ANY(coalesce(student_row.calendar_slot_ids, '{}'::uuid[]));

  PERFORM pg_advisory_xact_lock(hashtextextended(p_school::text, 101));
  FOR lock_teacher IN SELECT id FROM (SELECT current_teacher AS id UNION SELECT p_teacher AS id) z ORDER BY id
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(lock_teacher::text, 0));
  END LOOP;
  PERFORM public.calendar_expire_reservations(p_teacher);
  IF current_teacher IS DISTINCT FROM p_teacher THEN
    PERFORM public.calendar_expire_reservations(current_teacher);
  END IF;

  FOR c IN SELECT c0.id, c0.enrollment_id, c0.terms FROM public.contracts c0
     WHERE c0.school_id = p_school AND (c0.student_id = p_student OR c0.student2_id = p_student) AND c0.status = 'signed'
     AND c0.terms->'calendar_v6' IS NOT NULL
     ORDER BY c0.created_at, c0.id
  LOOP
    contract_start := coalesce(NULLIF(c.terms->>'start_date', '')::date, current_day);
    contract_end := NULLIF(c.terms->>'end_date', '')::date;

    IF coalesce(cardinality(return_slots), 0) = 0 THEN
      SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
        INTO return_slots
        FROM public.calendar_slots sl
       WHERE sl.school_id = p_school
         AND sl.teacher_id = return_teacher
         AND sl.active
         AND sl.slot_date IS NULL
         AND sl.id IN (
           SELECT (jsonb_array_elements_text(coalesce(c.terms->'calendar_v6'->'slot_ids', '[]'::jsonb)))::uuid
         );
    END IF;

    weekly_quota := greatest(1, coalesce(nullif(cardinality(return_slots), 0), cardinality(p_slots)));
    window_start := greatest(effective_from, current_day);

    IF NOT is_temporary THEN
      SELECT count(*), coalesce(jsonb_agg(jsonb_build_object(
        'id', l.id, 'old_date', l.scheduled_date, 'old_time', l.start_time,
        'old_teacher', l.teacher_id) ORDER BY l.scheduled_date, l.start_time, l.lesson_number), '[]'::jsonb)
        INTO count_to_move, old_rows
      FROM public.calendar_lessons l
      WHERE l.school_id = p_school AND l.contract_id = c.id
        AND l.status IN ('scheduled', 'reserved')
        AND l.scheduled_date >= window_start
        AND NOT l.manual_override;

      IF teacher_changed THEN
        FOR lesson IN SELECT l.* FROM public.calendar_lessons l
         WHERE l.school_id = p_school AND l.contract_id = c.id AND
           (l.status = 'needs_reschedule' OR (l.status IN ('scheduled', 'reserved') AND
             l.scheduled_date >= window_start AND l.manual_override))
         FOR UPDATE
        LOOP
          INSERT INTO public.calendar_lesson_history
           (school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note)
          VALUES (p_school, lesson.id, auth.uid(), 'teacher_transfer_pending', lesson.scheduled_date,
           lesson.start_time, NULL, NULL, 'Mudanca de professor: reagendar individualmente com o aluno');
          UPDATE public.calendar_lessons SET teacher_id = p_teacher, slot_id = NULL,
           status = 'needs_reschedule', scheduled_date = NULL, start_time = NULL,
           reservation_expires_at = NULL, manual_override = true, updated_at = now()
          WHERE id = lesson.id;
          pending_total := pending_total + 1;
        END LOOP;
      END IF;

      IF count_to_move > 0 THEN
        UPDATE public.calendar_lessons SET status = 'needs_reschedule', scheduled_date = NULL,
         start_time = NULL, slot_id = NULL, reservation_expires_at = NULL, updated_at = now()
        WHERE school_id = p_school AND contract_id = c.id
         AND status IN ('scheduled', 'reserved')
         AND scheduled_date >= window_start
         AND NOT manual_override;

        event_name := CASE WHEN teacher_changed THEN 'student_teacher_transferred' ELSE 'student_schedule_changed' END;
        note_text := CASE
          WHEN teacher_changed AND p_from_date IS NOT NULL THEN 'Aluno transferido para outro professor a partir de ' || to_char(p_from_date, 'DD/MM/YYYY')
          WHEN teacher_changed THEN 'Aluno transferido para outro professor'
          WHEN p_from_date IS NOT NULL THEN 'Grade do aluno alterada a partir de ' || to_char(p_from_date, 'DD/MM/YYYY')
          ELSE 'Grade do aluno alterada'
        END;

        FOR i IN 0..count_to_move - 1 LOOP
          old_row := old_rows->i;
          old_dt := (old_row->>'old_date')::date;
          w_start := date_trunc('week', old_dt)::date;
          w_end := w_start + 6;
          search_start := greatest(w_start, effective_from, current_day, contract_start);
          search_end := CASE WHEN contract_end IS NOT NULL THEN least(w_end, contract_end) ELSE w_end END;

          SELECT count(*) INTO placed_in_week
          FROM public.calendar_lessons l
          WHERE l.school_id = p_school AND l.contract_id = c.id
            AND l.status IN ('scheduled', 'reserved')
            AND l.scheduled_date BETWEEN w_start AND w_end
            AND l.scheduled_date >= window_start
            AND NOT l.manual_override;

          matched := false;
          IF placed_in_week < new_weekly_limit AND search_start <= search_end THEN
            d := search_start;
            WHILE d <= search_end AND NOT matched LOOP
              FOR slot_rec IN
                SELECT sl.id, sl.start_time, sl.duration_minutes
                FROM public.calendar_slots sl
                WHERE sl.id = ANY(p_slots)
                  AND sl.school_id = p_school
                  AND sl.teacher_id = p_teacher
                  AND sl.weekday = EXTRACT(DOW FROM d)
                  AND sl.active AND sl.slot_date IS NULL
                ORDER BY sl.start_time
              LOOP
                IF public.calendar_slot_available(p_school, p_teacher, d, slot_rec.start_time, slot_rec.duration_minutes, NULL) THEN
                  INSERT INTO public.calendar_lesson_history
                   (school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note)
                  VALUES (p_school, (old_row->>'id')::uuid, auth.uid(),
                   event_name,
                   old_dt, (old_row->>'old_time')::time,
                   d, slot_rec.start_time,
                   note_text);

                  UPDATE public.calendar_lessons SET
                   teacher_id = p_teacher,
                   scheduled_date = d,
                   start_time = slot_rec.start_time,
                   duration_minutes = slot_rec.duration_minutes,
                   slot_id = slot_rec.id,
                   status = 'scheduled',
                   manual_override = false,
                   reservation_expires_at = NULL,
                   updated_at = now()
                  WHERE id = (old_row->>'id')::uuid;

                  updated_total := updated_total + 1;
                  matched := true;
                  EXIT;
                END IF;
              END LOOP;
              d := d + 1;
            END LOOP;
          END IF;

          IF NOT matched THEN
            pending_reason := public.calendar_explain_schedule_pending_reason(
              p_school, p_student, p_teacher, p_slots, old_dt, w_start, w_end, search_start, search_end, contract_end
            );

            UPDATE public.calendar_lessons SET
             teacher_id = p_teacher,
             status = 'needs_reschedule',
             scheduled_date = NULL,
             start_time = NULL,
             slot_id = NULL,
             reservation_expires_at = NULL,
             updated_at = now()
            WHERE id = (old_row->>'id')::uuid;

            INSERT INTO public.calendar_lesson_history
             (school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note)
            VALUES (p_school, (old_row->>'id')::uuid, auth.uid(),
             event_name,
             old_dt, (old_row->>'old_time')::time,
             NULL, NULL,
             note_text || ' (' || pending_reason || ')');

            pending_total := pending_total + 1;
          END IF;
        END LOOP;
      END IF;

    ELSE
      IF coalesce(cardinality(return_slots), 0) = 0 THEN
        RAISE EXCEPTION 'Nao foi possivel identificar os horarios habituais de retorno do aluno';
      END IF;

      IF p_until_date = effective_from THEN
        window_start := greatest(effective_from, current_day);
        temp_gen_start := greatest(window_start, contract_start);
        temp_gen_end := date_trunc('week', effective_from)::date + 6;
        window_end := temp_gen_end;
        return_start := temp_gen_end + 1;
      ELSE
        window_start := greatest(effective_from, current_day);
        temp_gen_start := greatest(effective_from, current_day, contract_start);
        in_return_weekday := EXISTS (
          SELECT 1 FROM public.calendar_slots sl
          WHERE sl.id = ANY(return_slots) AND sl.weekday = EXTRACT(DOW FROM p_until_date)
        );
        in_temp_weekday := EXISTS (
          SELECT 1 FROM public.calendar_slots sl
          WHERE sl.id = ANY(p_slots) AND sl.weekday = EXTRACT(DOW FROM p_until_date)
        );

        SELECT count(*) INTO temp_in_last_week
        FROM generate_series(greatest(temp_gen_start, date_trunc('week', p_until_date)::date), p_until_date, interval '1 day') AS g(d)
        JOIN public.calendar_slots sl
          ON sl.id = ANY(p_slots)
         AND sl.weekday = EXTRACT(DOW FROM g.d::date)
         AND sl.active AND sl.slot_date IS NULL;

        IF in_return_weekday AND NOT in_temp_weekday AND temp_in_last_week = 0 THEN
          temp_gen_end := p_until_date - 1;
          window_end := temp_gen_end;
          return_start := p_until_date;
        ELSE
          temp_gen_end := p_until_date;
          IF temp_in_last_week >= cardinality(p_slots) THEN
            window_end := date_trunc('week', p_until_date)::date + 6;
          ELSE
            window_end := p_until_date;
          END IF;
          return_start := window_end + 1;
        END IF;
      END IF;

      SELECT count(*), coalesce(jsonb_agg(jsonb_build_object(
        'id', l.id, 'old_date', l.scheduled_date, 'old_time', l.start_time,
        'old_teacher', l.teacher_id) ORDER BY l.scheduled_date, l.start_time, l.lesson_number), '[]'::jsonb)
        INTO window_count, window_old_rows
      FROM public.calendar_lessons l
      WHERE l.school_id = p_school AND l.contract_id = c.id
        AND l.status IN ('scheduled', 'reserved') AND NOT l.manual_override
        AND l.scheduled_date >= window_start
        AND l.scheduled_date BETWEEN window_start AND window_end;

      IF window_count > 0 THEN
        UPDATE public.calendar_lessons SET status = 'needs_reschedule', scheduled_date = NULL,
         start_time = NULL, slot_id = NULL, reservation_expires_at = NULL, updated_at = now()
        WHERE school_id = p_school AND contract_id = c.id AND status IN ('scheduled', 'reserved')
         AND scheduled_date >= window_start AND scheduled_date BETWEEN window_start AND window_end
         AND NOT manual_override;

        temp_chosen := '[]'::jsonb;
        d := temp_gen_start;
        WHILE d <= temp_gen_end LOOP
          FOR slot_rec IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
            WHERE id = ANY(p_slots) AND weekday = EXTRACT(DOW FROM d) AND active AND slot_date IS NULL
            ORDER BY start_time
          LOOP
            IF public.calendar_slot_available(p_school, p_teacher, d, slot_rec.start_time, slot_rec.duration_minutes, NULL) THEN
              temp_chosen := temp_chosen || jsonb_build_array(jsonb_build_object(
                'date', d,
                'time', to_char(slot_rec.start_time, 'HH24:MI'),
                'duration', slot_rec.duration_minutes,
                'slot_id', slot_rec.id,
                'teacher_id', p_teacher,
                'is_temp', true
              ));
            END IF;
          END LOOP;
          d := d + 1;
        END LOOP;

        IF jsonb_array_length(temp_chosen) = 0 THEN
          RAISE EXCEPTION 'Nenhum horario disponivel na grade escolhida para o periodo informado (% a %). Verifique o dia da semana, bloqueios ou ocupacao.',
            to_char(temp_gen_start, 'DD/MM/YYYY'), to_char(temp_gen_end, 'DD/MM/YYYY');
        END IF;

        note_text := CASE
          WHEN p_until_date = effective_from THEN 'Alteracao temporaria de horario na semana de ' || to_char(effective_from, 'DD/MM/YYYY')
          ELSE 'Alteracao temporaria de horario (' || to_char(effective_from, 'DD/MM/YYYY') || ' a ' || to_char(temp_gen_end, 'DD/MM/YYYY') || ')'
        END;

        FOR i IN 0..window_count - 1 LOOP
          old_row := window_old_rows->i;
          old_dt := (old_row->>'old_date')::date;
          w_start := date_trunc('week', old_dt)::date;
          w_end := w_start + 6;
          search_start := greatest(w_start, temp_gen_start, window_start, contract_start);
          search_end := least(w_end, temp_gen_end);
          IF contract_end IS NOT NULL THEN
            search_end := least(search_end, contract_end);
          END IF;

          SELECT count(*) INTO placed_in_week
          FROM public.calendar_lessons l
          WHERE l.school_id = p_school AND l.contract_id = c.id
            AND l.status IN ('scheduled', 'reserved')
            AND l.scheduled_date BETWEEN w_start AND w_end
            AND l.scheduled_date >= window_start
            AND NOT l.manual_override;

          matched := false;
          IF placed_in_week < new_weekly_limit AND search_start <= search_end THEN
            d := search_start;
            WHILE d <= search_end AND NOT matched LOOP
              FOR slot_rec IN
                SELECT sl.id, sl.start_time, sl.duration_minutes
                FROM public.calendar_slots sl
                WHERE sl.id = ANY(p_slots)
                  AND sl.school_id = p_school
                  AND sl.teacher_id = p_teacher
                  AND sl.weekday = EXTRACT(DOW FROM d)
                  AND sl.active AND sl.slot_date IS NULL
                ORDER BY sl.start_time
              LOOP
                IF public.calendar_slot_available(p_school, p_teacher, d, slot_rec.start_time, slot_rec.duration_minutes, NULL) THEN
                  INSERT INTO public.calendar_lesson_history
                   (school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note)
                  VALUES (p_school, (old_row->>'id')::uuid, auth.uid(),
                   'student_schedule_temp_changed',
                   old_dt, (old_row->>'old_time')::time,
                   d, slot_rec.start_time,
                   note_text);

                  UPDATE public.calendar_lessons SET
                   teacher_id = p_teacher,
                   scheduled_date = d,
                   start_time = slot_rec.start_time,
                   duration_minutes = slot_rec.duration_minutes,
                   slot_id = slot_rec.id,
                   status = 'scheduled',
                   manual_override = false,
                   reservation_expires_at = NULL,
                   updated_at = now()
                  WHERE id = (old_row->>'id')::uuid;

                  updated_total := updated_total + 1;
                  matched := true;
                  EXIT;
                END IF;
              END LOOP;
              d := d + 1;
            END LOOP;
          END IF;

          IF NOT matched THEN
            pending_reason := public.calendar_explain_schedule_pending_reason(
              p_school, p_student, p_teacher, p_slots, old_dt, w_start, w_end, search_start, search_end, contract_end
            );

            UPDATE public.calendar_lessons SET
             teacher_id = p_teacher,
             status = 'needs_reschedule',
             scheduled_date = NULL,
             start_time = NULL,
             slot_id = NULL,
             reservation_expires_at = NULL,
             updated_at = now()
            WHERE id = (old_row->>'id')::uuid;

            INSERT INTO public.calendar_lesson_history
             (school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note)
            VALUES (p_school, (old_row->>'id')::uuid, auth.uid(),
             'student_schedule_temp_changed',
             old_dt, (old_row->>'old_time')::time,
             NULL, NULL,
             note_text || ' (' || pending_reason || ')');

            pending_total := pending_total + 1;
          END IF;
        END LOOP;
      END IF;
    END IF;
  END LOOP;

  IF p_from_date IS NOT NULL AND updated_total = 0 AND pending_total = 0 THEN
    RAISE EXCEPTION 'Nao ha aulas futuras regulares a partir de % para alterar.', to_char(p_from_date, 'DD/MM/YYYY');
  END IF;

  IF NOT is_temporary THEN
    UPDATE public.students SET calendar_teacher_id = p_teacher, calendar_slot_ids = p_slots
     WHERE id = p_student AND school_id = p_school;

    -- M23: Alterar horários / transferir professor grava na MATRÍCULA (public.enrollments), nunca no contrato assinado
    UPDATE public.enrollments e
       SET teacher_id = p_teacher,
           schedule_data = coalesce(e.schedule_data, '{}'::jsonb) || jsonb_build_object(
             'calendar_v6', coalesce(e.schedule_data->'calendar_v6', '{}'::jsonb) || jsonb_build_object('slot_ids', to_jsonb(p_slots)),
             'lesson_schedule', coalesce((
               SELECT jsonb_agg(jsonb_build_object('day', sl.weekday, 'time', to_char(sl.start_time, 'HH24:MI'), 'duration_minutes', sl.duration_minutes, 'slot_id', sl.id) ORDER BY sl.weekday, sl.start_time)
                 FROM public.calendar_slots sl WHERE sl.id = ANY(p_slots) AND sl.school_id = p_school
             ), '[]'::jsonb),
             'weekly_days', coalesce((
               SELECT to_jsonb(array_agg(sl.weekday ORDER BY sl.weekday, sl.start_time))
                 FROM public.calendar_slots sl WHERE sl.id = ANY(p_slots) AND sl.school_id = p_school
             ), '[]'::jsonb),
             'lesson_time', (
               SELECT to_char(min(sl.start_time), 'HH24:MI')
                 FROM public.calendar_slots sl WHERE sl.id = ANY(p_slots) AND sl.school_id = p_school
             )
           ),
           updated_at = now()
     WHERE e.school_id = p_school
       AND (e.student_id = p_student OR e.student2_id = p_student)
       AND e.status IN ('scheduled', 'active');
  END IF;

  FOR c IN SELECT e0.id AS enrollment_id FROM public.enrollments e0
     WHERE e0.school_id = p_school AND (e0.student_id = p_student OR e0.student2_id = p_student)
       AND e0.status IN ('scheduled', 'active', 'expired')
  LOOP
    PERFORM public._renumber_enrollment_lessons(p_school, c.enrollment_id);
  END LOOP;

  RETURN jsonb_build_object(
    'updated', updated_total,
    'pending', pending_total,
    'teacher_changed', (NOT is_temporary AND teacher_changed),
    'temporary', is_temporary,
    'from_date', p_from_date,
    'until_date', p_until_date,
    'teacher_id', CASE WHEN is_temporary THEN current_teacher ELSE p_teacher END
  );
END;
$function$
;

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

    -- D101: aulas que passariam do termino ficam em needs_reschedule sem data, mantendo new_end_date
    IF coalesce(c.terms->>'enrollment_mode', '') <> 'recurrence' AND new_end_date IS NOT NULL THEN
      pending_overflow := greatest(0, target_future_count - inserted_count);
      FOR k IN 1..pending_overflow LOOP
        l_num := l_num + 1;
        INSERT INTO public.calendar_lessons(
          school_id, contract_id, teacher_id, slot_id, lesson_number,
          original_date, original_time, scheduled_date, start_time, duration_minutes, status
        ) VALUES (
          c.school_id, c.id, new_teacher, NULL, l_num,
          NULL, NULL, NULL, NULL, coalesce(first_duration, 60), 'needs_reschedule'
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
    AND status = 'scheduled'
    AND scheduled_date >= today_date;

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
        AND status = 'scheduled'
        AND scheduled_date >= today_date
      ORDER BY scheduled_date DESC, start_time DESC
      LIMIT (-future_lessons_diff)
    LOOP
      DELETE FROM public.calendar_lessons WHERE id = item.id;
    END LOOP;
  ELSIF future_lessons_diff > 0 THEN
    teacher_id := (c.terms->>'teacher_id')::uuid;
    a_slots := ARRAY(SELECT jsonb_array_elements_text(c.terms->'calendar_v6'->'slot_ids')::uuid);
    end_d := (c.terms->>'end_date')::date;
    curr_d := today_date;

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
        curr_d := end_d + 1;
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

      WHILE added_count < future_lessons_diff LOOP
        INSERT INTO public.calendar_lessons(
          school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
          original_date, original_time, scheduled_date, start_time, duration_minutes,
          status, origin
        )
        VALUES(
          c.school_id, c.id, c.enrollment_id, teacher_id, NULL, curr_lesson_num,
          NULL, NULL, NULL, NULL, 60,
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
  SET terms = jsonb_set(terms, '{ongoing}', new_ongoing),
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
    AND status = 'scheduled'
    AND scheduled_date >= today_date;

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
        AND status = 'scheduled'
        AND scheduled_date >= today_date
      ORDER BY scheduled_date DESC, start_time DESC
      LIMIT (-future_lessons_diff)
    LOOP
      DELETE FROM public.calendar_lessons WHERE id = item.id;
    END LOOP;
  ELSIF future_lessons_diff > 0 THEN
    teacher_id := (c.terms->>'teacher_id')::uuid;
    a_slots := ARRAY(SELECT jsonb_array_elements_text(c.terms->'calendar_v6'->'slot_ids')::uuid);
    end_d := (c.terms->>'end_date')::date;
    curr_d := today_date;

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
        curr_d := end_d + 1;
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

      WHILE added_count < future_lessons_diff LOOP
        INSERT INTO public.calendar_lessons(
          school_id, contract_id, enrollment_id, teacher_id, slot_id, lesson_number,
          original_date, original_time, scheduled_date, start_time, duration_minutes,
          status, origin
        )
        VALUES(
          c.school_id, c.id, c.enrollment_id, teacher_id, NULL, curr_lesson_num,
          NULL, NULL, NULL, NULL, 60,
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
  SET terms = jsonb_set(terms, '{ongoing}', new_ongoing, true),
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

CREATE OR REPLACE FUNCTION public.onboarding_prepare_enrollment(p_school uuid, p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
<<fn_onb>>
DECLARE
 student_id uuid; teacher_id uuid; slot_list uuid[]; day_ids integer[];
 pstart date; pend_date date; schedule jsonb; first_hour time;
 nlessons integer; freq integer; nparc integer; total numeric;
 first_due date; payment text; amount_text text;
 model_id uuid; model_kind text; model_html text; model_version text;
 contract_status text:='signed';
 is_preexisting boolean:=true;
 is_recurrence boolean:=false;
 is_ongoing boolean:=false;
 cutover_date date;
 remaining_lessons_val integer;
 contracted_lessons_val integer;
 done_before_val integer;
 overflow_policy_val text;
 makeup_days_val integer;
 mode_text text;
 terms jsonb; snapshot jsonb; led uuid; inter uuid; contract_id uuid;
 school_name text; owner text; st record; prof record; pkg record; model record;
 projection jsonb; audit_info jsonb; ongoing_terms jsonb;
BEGIN
 IF auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN
  RAISE EXCEPTION 'Acesso nao autorizado'; END IF;

 student_id:=(p_data->>'aluno_id')::uuid;
 SELECT * INTO st FROM public.students WHERE id=student_id AND school_id=p_school;
 IF st.id IS NULL THEN RAISE EXCEPTION 'Aluno nao encontrado'; END IF;

 teacher_id:=(p_data->>'professor_id')::uuid;
 SELECT * INTO prof FROM public.teachers WHERE id=teacher_id AND school_id=p_school AND active;
 IF prof.id IS NULL THEN RAISE EXCEPTION 'Professor inativo ou inexistente'; END IF;

 slot_list:=ARRAY(SELECT jsonb_array_elements_text(coalesce(p_data->'horarios_ids','[]'::jsonb))::uuid);
 IF cardinality(slot_list)<1 THEN RAISE EXCEPTION 'Selecione os horarios'; END IF;

 SELECT array_agg(cs.weekday ORDER BY cs.weekday,cs.start_time), min(cs.start_time),
        coalesce(jsonb_agg(jsonb_build_object('day',cs.weekday,'time',to_char(cs.start_time,'HH24:MI'),'duration_minutes',cs.duration_minutes,'slot_id',cs.id) ORDER BY cs.weekday,cs.start_time),'[]'::jsonb)
   INTO day_ids, first_hour, schedule
   FROM public.calendar_slots cs
   WHERE cs.id=ANY(slot_list) AND cs.school_id=p_school AND cs.teacher_id=fn_onb.teacher_id AND cs.active AND cs.slot_date IS NULL;
 IF cardinality(day_ids)<>cardinality(slot_list) THEN RAISE EXCEPTION 'Horarios invalidos'; END IF;

 pstart:=(p_data->>'data_inicio')::date;
 IF pstart IS NULL THEN RAISE EXCEPTION 'Data de inicio invalida'; END IF;

 is_ongoing := (coalesce(p_data->>'tipo', 'nova') IN ('em_andamento', 'andamento', 'vigente', 'implantacao'));

 IF is_ongoing THEN
  cutover_date := coalesce(nullif(p_data->>'agendar_aulas_a_partir_de', '')::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date);
  IF pstart >= cutover_date THEN
    RAISE EXCEPTION 'Em matricula em andamento, data_inicio deve ser anterior a agendar_aulas_a_partir_de';
  END IF;
  pend_date := (p_data->>'data_termino')::date;
  IF pend_date IS NULL THEN
    RAISE EXCEPTION 'Informe data_termino (fim real do contrato)';
  END IF;
  IF pend_date < cutover_date THEN
    RAISE EXCEPTION 'Contrato terminou antes da data de corte';
  END IF;
 END IF;

 SELECT * INTO pkg FROM public.packages WHERE id=(p_data->>'pacote_id')::uuid AND school_id=p_school AND active;
 IF pkg.id IS NULL THEN RAISE EXCEPTION 'Pacote inativo ou inexistente'; END IF;

 freq := cardinality(slot_list);
 IF NOT is_ongoing AND freq <> pkg.weekly_frequency THEN
  RAISE EXCEPTION 'Quantidade de horarios incompativel com a frequencia do pacote';
 END IF;

 model_kind:='individual';
 is_preexisting:=true;
 model_html:='<p>Contrato preexistente assinado externamente antes da implantação.</p>';
 model_version:='preexisting';
 contract_status:='signed';
 audit_info:=jsonb_build_object(
   'method', CASE WHEN is_ongoing THEN 'ongoing_import' ELSE 'onboarding_csv' END,
   'signature', 'physical_prior',
   'created_by', auth.uid()
 );

 mode_text := coalesce(nullif(btrim(p_data->>'modo'), ''), 'package');
 is_recurrence := (mode_text = 'recorrencia');

 nparc:=coalesce(nullif(p_data->>'parcelas','')::integer,1);
 total:=coalesce((p_data->>'valor_total')::numeric,pkg.default_total,0);
 first_due:=coalesce(nullif(p_data->>'primeiro_vencimento','')::date,pstart);
 payment:=coalesce(nullif(btrim(p_data->>'forma_pagamento'),''),'A combinar');
 amount_text:=coalesce(nullif(btrim(p_data->>'valor_total_extenso'),''),'Conforme valor indicado numericamente');

 PERFORM pg_advisory_xact_lock(hashtextextended(p_school::text,101));
 PERFORM pg_advisory_xact_lock(hashtextextended(teacher_id::text,0));
 PERFORM public.calendar_expire_reservations(teacher_id);

 IF is_ongoing THEN
  contracted_lessons_val := coalesce((p_data->>'aulas_contratadas')::integer, pkg.lessons_count);
  remaining_lessons_val := nullif(p_data->>'aulas_restantes', '')::integer;

  IF remaining_lessons_val IS NULL THEN
    -- Estimar via calendar_estimate_remaining
    SELECT (e->>'estimate')::integer INTO remaining_lessons_val
    FROM public.calendar_estimate_remaining(p_school, teacher_id, slot_list, freq, pstart, cutover_date, contracted_lessons_val) e;
  END IF;

  done_before_val := coalesce((p_data->>'aulas_realizadas_antes')::integer, greatest(0, contracted_lessons_val - coalesce(remaining_lessons_val, 0)));
  overflow_policy_val := CASE WHEN lower(coalesce(p_data->>'destino_excedentes', '')) = 'schedule_after_end' THEN 'schedule_after_end' ELSE 'to_reschedule' END;
  makeup_days_val := NULL;

  IF is_recurrence THEN
    projection := public.calendar_preview(p_school, teacher_id, cutover_date, NULL, slot_list, pend_date, 'recurrence');
    nlessons := (projection->>'total')::integer;
  ELSE
    projection := public.calendar_preview(p_school, teacher_id, cutover_date, remaining_lessons_val, slot_list, pend_date, 'ongoing');
    nlessons := contracted_lessons_val;
  END IF;
 ELSE
  IF is_recurrence THEN
   pend_date:=(p_data->>'data_termino')::date;
   IF pend_date IS NULL OR pend_date<pstart THEN
    RAISE EXCEPTION 'Data de termino invalida para matricula por recorrencia';
   END IF;
   projection:=public.calendar_preview(p_school,teacher_id,pstart,NULL,slot_list,pend_date,'recurrence');
   nlessons:=(projection->>'total')::integer;
   mode_text:='recurrence';
  ELSE
   nlessons:=pkg.lessons_count;
   projection:=public.calendar_preview(p_school,teacher_id,pstart,nlessons,slot_list,NULL,'package');
   mode_text:='package';
   pend_date := (projection->>'end_date')::date;
  END IF;
 END IF;

 SELECT name INTO school_name FROM public.schools WHERE id=p_school;
 SELECT owner_name INTO owner FROM public.school_settings WHERE school_id=p_school LIMIT 1;

 terms:=jsonb_build_object(
   'package_id',pkg.id,'package_name',pkg.name,
   'course',coalesce(nullif(btrim(p_data->>'curso'),''),'Ingles'),
   'teacher_id',teacher_id,'teacher_name',prof.name,
   'lessons_count',nlessons,'weekly_frequency',freq,
   'lesson_schedule',schedule,'weekly_days',to_jsonb(day_ids),
   'lesson_time',to_char(first_hour,'HH24:MI'),
   'start_date',pstart,'end_date',pend_date,
   'total_amount',total,'total_extenso',amount_text,
   'installments',nparc,'installment_amount',round(total/greatest(1,nparc),2),
   'first_installment_amount',total-round(total/greatest(1,nparc),2)*(greatest(1,nparc)-1),
   'first_due_date',first_due,'payment_method',payment,
   'enrollment_mode',mode_text,
   'is_preexisting_contract',is_preexisting,
   'calendar_v6',jsonb_build_object('slot_ids',to_jsonb(slot_list),'calculated_end',projection->>'end_date'),
   'school_name',school_name,'custom_fields','{}'::jsonb,
   'source', CASE WHEN is_ongoing THEN 'onboarding_ongoing_csv' ELSE 'onboarding_csv_v67' END
 );

 IF is_ongoing THEN
  ongoing_terms := jsonb_build_object(
    'lessons_contracted', contracted_lessons_val,
    'lessons_done_before', done_before_val,
    'remaining_lessons', remaining_lessons_val,
    'remaining_source', coalesce(p_data->>'origem_saldo', 'school'),
    'schedule_from_date', cutover_date,
    'overflow_policy', overflow_policy_val,
    'overflow_makeup_days', makeup_days_val,
    'overflow_lessons', coalesce((projection->>'overflow_count')::integer, 0),
    'fit_lessons', coalesce((projection->>'fit_count')::integer, 0),
    'onboarding_note', coalesce(p_data->>'observacoes_implantacao', '')
  );
  terms := jsonb_set(terms, '{ongoing}', ongoing_terms);
 END IF;

 snapshot:=to_jsonb(st);
 led:=st.lead_id;
 IF led IS NULL THEN
  INSERT INTO public.leads(school_id,name,guardian_name,phone,status,source)
    VALUES(p_school,st.full_name,st.guardian_name,st.phone,'convertido', CASE WHEN is_ongoing THEN 'implantacao' ELSE 'onboarding' END)
    RETURNING id INTO led;
  UPDATE public.students SET lead_id=led WHERE id=student_id AND school_id=p_school;
 END IF;

 SELECT id INTO inter FROM public.interviews WHERE school_id=p_school AND lead_id=led;
 IF inter IS NULL THEN
  INSERT INTO public.interviews(school_id,lead_id,package_id,interviewer_id,teacher_id,course,lessons_count,
   weekly_frequency,calendar_slot_ids,weekly_days,lesson_time,lesson_schedule,start_date,end_date,
   total_amount,total_extenso,installments,installment_amount,first_installment_amount,first_due_date,payment_method)
  VALUES(p_school,led,pkg.id,auth.uid(),teacher_id,terms->>'course',nlessons,freq,slot_list,day_ids,
   first_hour,schedule,pstart,pend_date,total,amount_text,nparc,
   round(total/greatest(1,nparc),2),total-round(total/greatest(1,nparc),2)*(greatest(1,nparc)-1),first_due,payment)
  RETURNING id INTO inter;
 END IF;

 INSERT INTO public.contracts(
    school_id,lead_id,student_id,interview_id,kind,status,terms,contract_type_id,
    template_html,template_version,owner_name,student_snapshot,created_by,audit,
    enrollment_origin,schedule_from_date,onboarded_at
 )
 VALUES(
    p_school,led,student_id,inter,model_kind,contract_status,terms,model_id,
    model_html,model_version,owner,snapshot,auth.uid(),audit_info,
    CASE WHEN is_ongoing THEN 'ongoing' ELSE 'new' END,
    CASE WHEN is_ongoing THEN cutover_date ELSE NULL END,
    CASE WHEN is_ongoing THEN now() ELSE NULL END
 )
 RETURNING id INTO contract_id;

 RETURN jsonb_build_object(
   'contrato_id',contract_id,'aluno_id',student_id,
   'aulas',nlessons,'primeira_aula',projection->'lessons'->0->>'date',
   'ultima_aula',projection->>'end_date','estado',contract_status,
   'excedentes',coalesce(projection->>'overflow_count', '0')
 );
END;
$function$
;

CREATE OR REPLACE FUNCTION public.onboarding_prepare_duo_enrollment(p_school uuid, p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
<<fn_onb_duo>>
DECLARE
  st1 public.students%ROWTYPE;
  st2 public.students%ROWTYPE;
  prof public.teachers%ROWTYPE;
  pkg public.packages%ROWTYPE;
  model public.contract_types%ROWTYPE;
  slot_list uuid[];
  nslots integer;
  nlessons integer;
  freq integer;
  pstart date;
  pend_date date;
  cutover_date date;
  first_due date;
  total numeric(12,2);
  nparc integer;
  package_id uuid;
  model_id uuid;
  teacher_id uuid;
  student1_id uuid;
  student2_id uuid;
  projection jsonb;
  schedule jsonb;
  terms jsonb;
  snapshot jsonb;
  led uuid;
  inter uuid;
  contract_id uuid;
  school_name text;
  owner text;
  amount_text text;
  day_ids int[];
  first_hour time;
  payment text;
  is_preexisting boolean;
  is_recurrence boolean;
  is_ongoing boolean;
  model_html text;
  model_version text;
  contract_status text;
  audit_info jsonb;
  mode_text text;
  signer_idx smallint;
  close_prior boolean;
  contracted_lessons_val integer;
  remaining_lessons_val integer;
  done_before_val integer;
  overflow_policy_val text;
  makeup_days_val integer;
  ongoing_terms jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN
   RAISE EXCEPTION 'Apenas a administracao pode importar matriculas em dupla'; END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data)<>'object' THEN RAISE EXCEPTION 'Dados da matricula em dupla invalidos';END IF;

  student1_id:=(p_data->>'aluno_1_id')::uuid;
  student2_id:=(p_data->>'aluno_2_id')::uuid;
  teacher_id:=(p_data->>'professor_id')::uuid;
  package_id:=(p_data->>'pacote_id')::uuid;
  model_id:=nullif(p_data->>'modelo_id','')::uuid;

  IF student1_id IS NULL OR student2_id IS NULL THEN
    RAISE EXCEPTION 'Informe os IDs de ambos os alunos da dupla';
  END IF;
  IF student1_id = student2_id THEN
    RAISE EXCEPTION 'Uma dupla exige dois alunos diferentes';
  END IF;

  signer_idx := coalesce((p_data->>'quem_assina')::smallint, 1);
  IF signer_idx NOT IN (1, 2) THEN signer_idx := 1; END IF;

  close_prior := coalesce((p_data->>'encerrar_anteriores')::boolean,
                 coalesce((p_data->>'encerrar_anteriores') IN ('sim','true','1'), false));

  is_ongoing := (coalesce(p_data->>'tipo', 'nova') IN ('em_andamento', 'andamento', 'vigente', 'implantacao'));
  is_preexisting:=is_ongoing OR coalesce((p_data->>'contrato_preexistente')::boolean,false) OR model_id IS NULL;
  mode_text := coalesce(nullif(btrim(p_data->>'modo'), ''), 'package');
  is_recurrence:= (mode_text = 'recorrencia');

  -- Localizar alunos
  SELECT * INTO st1 FROM public.students WHERE school_id=p_school AND id=student1_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Aluno 1 nao identificado nesta escola';END IF;

  SELECT * INTO st2 FROM public.students WHERE school_id=p_school AND id=student2_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Aluno 2 nao identificado nesta escola';END IF;

  -- Validar professor e pacote
  SELECT * INTO prof FROM public.teachers WHERE school_id=p_school AND id=teacher_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Professor inexistente ou inativo nesta escola';END IF;

  SELECT * INTO pkg FROM public.packages WHERE school_id=p_school AND id=package_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pacote inexistente ou inativo nesta escola';END IF;

  -- Se solicitado fechar anteriores, encerra contratos ativos existentes
  IF close_prior THEN
    PERFORM public.close_prior_student_contracts(p_school, ARRAY[student1_id, student2_id], 'Migrado para turma em dupla');
  ELSE
    IF EXISTS(SELECT 1 FROM public.contracts c WHERE c.school_id=p_school AND (c.student_id=student1_id OR c.student2_id=student1_id) AND c.status NOT IN ('void','closed','superseded')) THEN
      RAISE EXCEPTION 'Aluno 1 (%) ja possui contrato ativo. Habilite encerrar_anteriores para migrar para dupla.', st1.full_name;
    END IF;
    IF EXISTS(SELECT 1 FROM public.contracts c WHERE c.school_id=p_school AND (c.student_id=student2_id OR c.student2_id=student2_id) AND c.status NOT IN ('void','closed','superseded')) THEN
      RAISE EXCEPTION 'Aluno 2 (%) ja possui contrato ativo. Habilite encerrar_anteriores para migrar para dupla.', st2.full_name;
    END IF;
  END IF;

  pstart:=(p_data->>'data_inicio')::date;
  IF pstart IS NULL THEN
   RAISE EXCEPTION 'Data de inicio invalida'; END IF;

  IF is_ongoing THEN
    cutover_date := coalesce(nullif(p_data->>'agendar_aulas_a_partir_de', '')::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date);
    IF pstart >= cutover_date THEN
      RAISE EXCEPTION 'Em matricula em andamento, data_inicio deve ser anterior a agendar_aulas_a_partir_de';
    END IF;
    pend_date := (p_data->>'data_termino')::date;
    IF pend_date IS NULL THEN
      RAISE EXCEPTION 'Informe data_termino (fim real do contrato)';
    END IF;
    IF pend_date < cutover_date THEN
      RAISE EXCEPTION 'Contrato terminou antes da data de corte';
    END IF;
  ELSE
    IF pstart < (now() AT TIME ZONE 'America/Sao_Paulo')::date THEN
      RAISE EXCEPTION 'Data inicial deve ser hoje ou futura';
    END IF;
  END IF;

  IF is_preexisting THEN
   model_id:=NULL;
   model_html:='<div class="preexisting-contract-doc"><h2>Contrato Preexistente · Dupla</h2><p>Matrícula em dupla cadastrada no Campanella com base em contrato físico ou externo preexistente firmado diretamente com a escola.</p></div>';
   model_version:='preexisting';
   contract_status:='signed';
   audit_info:=jsonb_build_object(
     'method', CASE WHEN is_ongoing THEN 'ongoing_import_duo' ELSE 'preexisting_enrollment_duo' END,
     'signature', 'physical_prior',
     'imported_by', auth.uid()
   );
  ELSE
   SELECT * INTO model FROM public.contract_types WHERE school_id=p_school AND id=model_id AND active;
   IF NOT FOUND OR model.template_html IS NULL OR btrim(model.template_html)='' THEN
    RAISE EXCEPTION 'Selecione um modelo DOCX de dupla ativo e validado'; END IF;
   IF model.kind <> 'dupla' THEN
    RAISE EXCEPTION 'O modelo selecionado precisa ser da modalidade dupla'; END IF;
   model_html:=model.template_html;
   model_version:='custom-'||model.id::text||'-'||model.updated_at::text;
   contract_status:='pre_enrolled';
   audit_info:=jsonb_build_object('method','onboarding_duo_csv','signature','pending','imported_by',auth.uid());
  END IF;

  -- Validar horários
  IF jsonb_typeof(p_data->'horarios_ids')<>'array' THEN
   RAISE EXCEPTION 'Selecione IDs reais dos horarios do professor';END IF;

  SELECT coalesce(array_agg(e.value::uuid),'{}'::uuid[]) INTO slot_list
    FROM jsonb_array_elements_text(p_data->'horarios_ids') AS e(value);

  nslots:=cardinality(slot_list);
  freq:=cardinality(slot_list);
  IF NOT is_ongoing AND (nslots<>pkg.weekly_frequency OR (SELECT count(DISTINCT v) FROM unnest(slot_list) v)<>pkg.weekly_frequency) THEN
   RAISE EXCEPTION 'O pacote exige % horario(s) semanal(is) diferente(s)', pkg.weekly_frequency;END IF;

  IF (SELECT count(*) FROM public.calendar_slots sl WHERE sl.school_id=p_school
    AND sl.teacher_id=fn_onb_duo.teacher_id AND sl.id=ANY(slot_list) AND sl.active AND sl.slot_date IS NULL)<>nslots THEN
   RAISE EXCEPTION 'Horario do CSV nao corresponde a grade ativa do professor';END IF;

  SELECT array_agg(sl.weekday ORDER BY sl.weekday,sl.start_time),
         min(sl.start_time) INTO day_ids,first_hour
  FROM public.calendar_slots sl WHERE sl.id=ANY(slot_list) AND sl.school_id=p_school;

  SELECT coalesce(jsonb_agg(jsonb_build_object('day',sl.weekday,'time',to_char(sl.start_time,'HH24:MI'),
     'duration_minutes',sl.duration_minutes,'slot_id',sl.id) ORDER BY sl.weekday,sl.start_time),'[]'::jsonb)
  INTO schedule FROM public.calendar_slots sl WHERE sl.id=ANY(slot_list) AND sl.school_id=p_school;

  nparc:=coalesce((p_data->>'parcelas')::integer,1);
  total:=coalesce((p_data->>'valor_total')::numeric,pkg.default_total,0);
  first_due:=coalesce(nullif(p_data->>'primeiro_vencimento','')::date,pstart);
  payment:=coalesce(nullif(btrim(p_data->>'forma_pagamento'),''),'A combinar');
  amount_text:=coalesce(nullif(btrim(p_data->>'valor_total_extenso'),''),'Conforme valor indicado numericamente');

  PERFORM pg_advisory_xact_lock(hashtextextended(p_school::text,101));
  PERFORM pg_advisory_xact_lock(hashtextextended(teacher_id::text,0));
  PERFORM public.calendar_expire_reservations(teacher_id);

  IF is_ongoing THEN
    contracted_lessons_val := coalesce((p_data->>'aulas_contratadas')::integer, pkg.lessons_count);
    remaining_lessons_val := nullif(p_data->>'aulas_restantes', '')::integer;

    IF remaining_lessons_val IS NULL THEN
      SELECT (e->>'estimate')::integer INTO remaining_lessons_val
      FROM public.calendar_estimate_remaining(p_school, teacher_id, slot_list, freq, pstart, cutover_date, contracted_lessons_val) e;
    END IF;

    done_before_val := coalesce((p_data->>'aulas_realizadas_antes')::integer, greatest(0, contracted_lessons_val - coalesce(remaining_lessons_val, 0)));
    overflow_policy_val := CASE WHEN lower(coalesce(p_data->>'destino_excedentes', '')) = 'schedule_after_end' THEN 'schedule_after_end' ELSE 'to_reschedule' END;
    makeup_days_val := NULL;

    IF is_recurrence THEN
      projection := public.calendar_preview(p_school, teacher_id, cutover_date, NULL, slot_list, pend_date, 'recurrence');
      nlessons := (projection->>'total')::integer;
    ELSE
      projection := public.calendar_preview(p_school, teacher_id, cutover_date, remaining_lessons_val, slot_list, pend_date, 'ongoing');
      nlessons := contracted_lessons_val;
    END IF;
  ELSE
    IF is_recurrence THEN
     pend_date:=(p_data->>'data_termino')::date;
     IF pend_date IS NULL OR pend_date<pstart THEN
      RAISE EXCEPTION 'Data de termino invalida para matricula por recorrencia';
     END IF;
     projection:=public.calendar_preview(p_school,teacher_id,pstart,NULL,slot_list,pend_date,'recurrence');
     nlessons:=(projection->>'total')::integer;
     mode_text:='recurrence';
    ELSE
     nlessons:=pkg.lessons_count;
     projection:=public.calendar_preview(p_school,teacher_id,pstart,nlessons,slot_list,NULL,'package');
     mode_text:='package';
     pend_date:=(projection->>'end_date')::date;
    END IF;
  END IF;

  IF projection->>'end_date' IS NULL THEN RAISE EXCEPTION 'Nao foi possivel calcular as aulas';END IF;

  SELECT name INTO school_name FROM public.schools WHERE id=p_school;
  SELECT owner_name INTO owner FROM public.school_settings WHERE school_id=p_school LIMIT 1;

  terms:=jsonb_build_object(
    'package_id',pkg.id,'package_name',pkg.name,
    'course',coalesce(nullif(btrim(p_data->>'curso'),''),'Ingles'),
    'teacher_id',teacher_id,'teacher_name',prof.name,
    'lessons_count',nlessons,'weekly_frequency',freq,
    'lesson_schedule',schedule,'weekly_days',to_jsonb(day_ids),
    'lesson_time',to_char(first_hour,'HH24:MI'),
    'start_date',pstart,'end_date',pend_date,
    'total_amount',total,'total_extenso',amount_text,
    'installments',nparc,'installment_amount',round(total/greatest(1,nparc),2),
    'first_installment_amount',total-round(total/greatest(1,nparc),2)*(greatest(1,nparc)-1),
    'first_due_date',first_due,'payment_method',payment,
    'enrollment_mode',mode_text,
    'is_preexisting_contract',is_preexisting,
    'calendar_v6',jsonb_build_object('slot_ids',to_jsonb(slot_list),'calculated_end',projection->>'end_date'),
    'school_name',school_name,'custom_fields','{}'::jsonb,
    'signer_student_index',signer_idx,
    'source', CASE WHEN is_ongoing THEN 'onboarding_ongoing_duo_csv' ELSE 'onboarding_duo_csv' END
  );

  IF is_ongoing THEN
    ongoing_terms := jsonb_build_object(
      'lessons_contracted', contracted_lessons_val,
      'lessons_done_before', done_before_val,
      'remaining_lessons', remaining_lessons_val,
      'remaining_source', coalesce(p_data->>'origem_saldo', 'school'),
      'schedule_from_date', cutover_date,
      'overflow_policy', overflow_policy_val,
      'overflow_makeup_days', makeup_days_val,
      'overflow_lessons', coalesce((projection->>'overflow_count')::integer, 0),
      'fit_lessons', coalesce((projection->>'fit_count')::integer, 0),
      'onboarding_note', coalesce(p_data->>'observacoes_implantacao', '')
    );
    terms := jsonb_set(terms, '{ongoing}', ongoing_terms);
  END IF;

  snapshot:=jsonb_build_object(
    'student1', to_jsonb(st1),
    'student2', to_jsonb(st2),
    'signer_student_index', signer_idx,
    'full_name', st1.full_name || ' & ' || st2.full_name
  );

  led:=st1.lead_id;
  IF led IS NULL THEN
   INSERT INTO public.leads(school_id,name,guardian_name,phone,status,source)
     VALUES(p_school,st1.full_name || ' & ' || st2.full_name, st1.guardian_name, st1.phone, 'convertido', CASE WHEN is_ongoing THEN 'implantacao' ELSE 'onboarding' END)
     RETURNING id INTO led;
   UPDATE public.students SET lead_id=led WHERE id=student1_id AND school_id=p_school;
  END IF;

  SELECT id INTO inter FROM public.interviews WHERE school_id=p_school AND lead_id=led;
  IF inter IS NULL THEN
   INSERT INTO public.interviews(school_id,lead_id,package_id,interviewer_id,teacher_id,course,lessons_count,
    weekly_frequency,calendar_slot_ids,weekly_days,lesson_time,lesson_schedule,start_date,end_date,
    total_amount,total_extenso,installments,installment_amount,first_installment_amount,first_due_date,payment_method)
   VALUES(p_school,led,pkg.id,auth.uid(),teacher_id,terms->>'course',nlessons,freq,slot_list,day_ids,
    first_hour,schedule,pstart,pend_date,total,amount_text,nparc,
    round(total/greatest(1,nparc),2),total-round(total/greatest(1,nparc),2)*(greatest(1,nparc)-1),first_due,payment)
   RETURNING id INTO inter;
  END IF;

  INSERT INTO public.contracts(
     school_id, lead_id, student_id, student2_id, interview_id,
     kind, status, terms, contract_type_id,
     template_html, template_version, owner_name, student_snapshot,
     created_by, audit, signer_student_index,
     enrollment_origin, schedule_from_date, onboarded_at
  )
  VALUES(
     p_school, led, student1_id, student2_id, inter,
     'dupla', contract_status, terms, model_id,
     model_html, model_version, owner, snapshot,
     auth.uid(), audit_info, signer_idx,
     CASE WHEN is_ongoing THEN 'ongoing' ELSE 'new' END,
     CASE WHEN is_ongoing THEN cutover_date ELSE NULL END,
     CASE WHEN is_ongoing THEN now() ELSE NULL END
  )
  RETURNING id INTO contract_id;

  RETURN jsonb_build_object(
    'contrato_id', contract_id,
    'aluno_1_id', student1_id,
    'aluno_2_id', student2_id,
    'aulas', nlessons,
    'primeira_aula', projection->'lessons'->0->>'date',
    'ultima_aula', projection->>'end_date',
    'estado', contract_status,
    'excedentes', coalesce(projection->>'overflow_count', '0')
  );
END;
$function$
;

NOTIFY pgrst, 'reload schema';
