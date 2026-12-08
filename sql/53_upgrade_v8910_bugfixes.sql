-- =============================================================================
-- Migration 53 — Campanella v8.9.10 (Correções D106 e D104)
-- Idempotente (CREATE OR REPLACE FUNCTION + GRANT). Não altera migrations antigas.
-- =============================================================================

-- =============================================================================
-- 1. D106 — delete_contract_cascade: limpar ou ressincronizar agenda do(s) aluno(s)
--    ao excluir um contrato/matrícula, evitando horários fantasmas no perfil.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.delete_contract_cascade(p_school uuid, p_contract_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  v_student_ids uuid[];
  v_sid uuid;
  v_next public.contracts%ROWTYPE;
  v_next_teacher uuid;
  v_next_slots uuid[];
  v_next_days integer[];
  v_next_time time;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Apenas administradores da escola podem excluir contratos.';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id AND school_id = p_school FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Salva os alunos vinculados antes da exclusao do contrato (individual ou dupla)
  v_student_ids := ARRAY(
    SELECT DISTINCT x FROM unnest(ARRAY[c.student_id, c.student2_id]) AS x WHERE x IS NOT NULL
  );

  UPDATE public.contracts SET previous_contract_id = NULL WHERE previous_contract_id = p_contract_id AND school_id = p_school;
  DELETE FROM public.calendar_lesson_history WHERE school_id = p_school AND lesson_id IN (SELECT id FROM public.calendar_lessons WHERE contract_id = p_contract_id AND school_id = p_school);
  DELETE FROM public.calendar_lessons WHERE contract_id = p_contract_id AND school_id = p_school;
  DELETE FROM public.calendar_legacy_adoptions WHERE contract_id = p_contract_id AND school_id = p_school;
  DELETE FROM public.external_signatures WHERE contract_id = p_contract_id;
  DELETE FROM public.contracts WHERE id = p_contract_id AND school_id = p_school;

  -- D106: Para cada aluno do contrato excluido, verifica se ha outro contrato ativo com agenda
  FOREACH v_sid IN ARRAY v_student_ids LOOP
    SELECT c2.*
      INTO v_next
      FROM public.contracts c2
     WHERE c2.school_id = p_school
       AND (c2.student_id = v_sid OR c2.student2_id = v_sid)
       AND c2.status IN ('signed', 'pre_enrolled', 'ready_manual', 'sent', 'awaiting_signature')
       AND c2.terms->'calendar_v6' IS NOT NULL
     ORDER BY CASE WHEN c2.status = 'signed' THEN 0 ELSE 1 END, c2.created_at DESC, c2.id DESC
     LIMIT 1;

    IF NOT FOUND THEN
      UPDATE public.students
         SET calendar_teacher_id = NULL,
             calendar_slot_ids = '{}'::uuid[],
             current_schedule = NULL,
             current_weekly_days = NULL,
             current_lesson_time = NULL
       WHERE id = v_sid AND school_id = p_school;
    ELSE
      v_next_teacher := NULLIF(v_next.terms->>'teacher_id', '')::uuid;
      SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
        INTO v_next_slots
        FROM public.calendar_slots sl
       WHERE sl.school_id = p_school
         AND sl.active
         AND sl.slot_date IS NULL
         AND sl.id IN (
           SELECT (jsonb_array_elements_text(coalesce(v_next.terms->'calendar_v6'->'slot_ids', '[]'::jsonb)))::uuid
         );
      SELECT array_agg(elem::integer)
        INTO v_next_days
        FROM jsonb_array_elements_text(coalesce(v_next.terms->'weekly_days', '[]'::jsonb)) AS elem
       WHERE elem ~ '^[0-6]$';
      v_next_time := NULLIF(v_next.terms->>'lesson_time', '')::time;

      UPDATE public.students
         SET calendar_teacher_id = v_next_teacher,
             calendar_slot_ids = coalesce(v_next_slots, '{}'::uuid[]),
             current_schedule = CASE WHEN jsonb_typeof(v_next.terms->'lesson_schedule') = 'array' THEN v_next.terms->'lesson_schedule' ELSE NULL END,
             current_weekly_days = v_next_days,
             current_lesson_time = v_next_time
       WHERE id = v_sid AND school_id = p_school;
    END IF;
  END LOOP;

  RETURN true;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.delete_contract_cascade(uuid, uuid) TO authenticated, service_role;

-- =============================================================================
-- 2. D104 — Auxiliar para explicar exatamente por que uma aula ficou em
--    'needs_reschedule' ao alterar horários do aluno.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.calendar_explain_schedule_pending_reason(
  p_school uuid,
  p_student uuid,
  p_teacher uuid,
  p_slots uuid[],
  p_old_date date,
  p_w_start date,
  p_w_end date,
  p_search_start date,
  p_search_end date,
  p_contract_end date,
  p_ignore_lesson_ids uuid[] DEFAULT '{}'::uuid[]
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  cand_d date;
  slot_rec record;
  blk_reason text;
  reason_txt text := NULL;
BEGIN
  cand_d := p_w_start;
  WHILE cand_d <= p_w_end LOOP
    FOR slot_rec IN
      SELECT sl.id, sl.start_time, sl.duration_minutes
        FROM public.calendar_slots sl
       WHERE sl.id = ANY(p_slots)
         AND sl.school_id = p_school
         AND sl.teacher_id = p_teacher
         AND sl.weekday = EXTRACT(DOW FROM cand_d)
         AND sl.active AND sl.slot_date IS NULL
       ORDER BY sl.start_time
    LOOP
      IF p_contract_end IS NOT NULL AND cand_d > p_contract_end THEN
        RETURN 'novo dia na semana (' || to_char(cand_d, 'DD/MM/YYYY') || ') ultrapassa o término do contrato (' || to_char(p_contract_end, 'DD/MM/YYYY') || ')';
      END IF;
      IF cand_d < p_search_start THEN
        reason_txt := coalesce(reason_txt, 'novo dia na semana (' || to_char(cand_d, 'DD/MM/YYYY') || ') é anterior ao início da alteração (' || to_char(p_search_start, 'DD/MM/YYYY') || ')');
      ELSIF cand_d > p_search_end THEN
        reason_txt := coalesce(reason_txt, 'novo dia na semana (' || to_char(cand_d, 'DD/MM/YYYY') || ') fica fora do período da alteração (até ' || to_char(p_search_end, 'DD/MM/YYYY') || ')');
      ELSE
        SELECT b.reason INTO blk_reason
          FROM public.calendar_blocks b
         WHERE b.school_id = p_school
           AND b.cancelled_at IS NULL
           AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
           AND cand_d BETWEEN b.start_date AND b.end_date
           AND (b.start_time IS NULL OR (slot_rec.start_time < b.end_time AND (slot_rec.start_time + slot_rec.duration_minutes * interval '1 minute')::time > b.start_time))
         ORDER BY CASE WHEN b.teacher_id IS NULL THEN 0 ELSE 1 END
         LIMIT 1;
        IF blk_reason IS NOT NULL THEN
          RETURN 'bloqueio/feriado em ' || to_char(cand_d, 'DD/MM/YYYY') || ': ' || blk_reason;
        END IF;

        IF EXISTS (
          SELECT 1 FROM public.calendar_lessons l
           WHERE l.school_id = p_school AND l.teacher_id = p_teacher
             AND NOT (l.id = ANY(coalesce(p_ignore_lesson_ids, '{}'::uuid[])))
             AND l.scheduled_date = cand_d
             AND l.status IN ('reserved', 'scheduled', 'completed', 'absent_consumed')
             AND (l.status <> 'reserved' OR l.reservation_expires_at >= now())
             AND l.start_time < (slot_rec.start_time + slot_rec.duration_minutes * interval '1 minute')::time
             AND (l.start_time + l.duration_minutes * interval '1 minute')::time > slot_rec.start_time
        ) THEN
          reason_txt := coalesce(reason_txt, 'horário ocupado em ' || to_char(cand_d, 'DD/MM/YYYY') || ' às ' || to_char(slot_rec.start_time, 'HH24:MI'));
        ELSIF EXISTS (
          SELECT 1 FROM public.crm_appointments a
           WHERE a.school_id = p_school AND a.teacher_id = p_teacher
             AND a.state = 'scheduled'
             AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date = cand_d
             AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time < (slot_rec.start_time + slot_rec.duration_minutes * interval '1 minute')::time
             AND ((a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time + coalesce(a.duration_minutes, 30) * interval '1 minute')::time > slot_rec.start_time
        ) THEN
          reason_txt := coalesce(reason_txt, 'entrevista agendada em ' || to_char(cand_d, 'DD/MM/YYYY') || ' às ' || to_char(slot_rec.start_time, 'HH24:MI'));
        END IF;
      END IF;
    END LOOP;
    cand_d := cand_d + 1;
  END LOOP;

  RETURN coalesce(reason_txt, 'sem vaga disponível na semana de ' || to_char(p_w_start, 'DD/MM/YYYY'));
END;
$function$;

REVOKE ALL ON FUNCTION public.calendar_explain_schedule_pending_reason(uuid, uuid, uuid, uuid[], date, date, date, date, date, date, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_explain_schedule_pending_reason(uuid, uuid, uuid, uuid[], date, date, date, date, date, date, uuid[]) TO authenticated, service_role;

-- =============================================================================
-- 3. D104 — Prévia somente-leitura antes de confirmar alteração de horários,
--    listando quais aulas ficarão em "A reagendar" e o motivo exato de cada uma.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.calendar_preview_student_schedule_change(
  p_school uuid,
  p_student uuid,
  p_teacher uuid,
  p_slots uuid[],
  p_from_date date DEFAULT NULL,
  p_until_date date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  student_row public.students%ROWTYPE;
  current_teacher uuid;
  return_slots uuid[];
  teacher_changed boolean;
  is_temporary boolean;
  effective_from date;
  window_start date;
  temp_gen_start date;
  temp_gen_end date;
  window_end date;
  in_return_weekday boolean := false;
  in_temp_weekday boolean := false;
  temp_in_last_week integer := 0;
  new_weekly_limit integer := 1;
  c record;
  old_rows jsonb;
  old_row jsonb;
  old_dt date;
  w_start date;
  w_end date;
  search_start date;
  search_end date;
  contract_start date;
  contract_end date;
  move_count integer;
  move_ids uuid[];
  i integer;
  d date;
  slot_rec record;
  matched boolean;
  sim_keys text[] := '{}'::text[];
  week_placed integer;
  slot_key text;
  will_move integer := 0;
  will_pending integer := 0;
  pending_items jsonb := '[]'::jsonb;
  v_reason text;
  current_day date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR NOT public.has_active_school_license(p_school)) THEN
    RAISE EXCEPTION 'Acesso nao autorizado ou licenca indisponivel';
  END IF;

  SELECT * INTO student_row FROM public.students WHERE school_id = p_school AND id = p_student;
  IF NOT FOUND THEN RAISE EXCEPTION 'Aluno nao encontrado nesta escola'; END IF;

  current_teacher := student_row.calendar_teacher_id;
  IF current_teacher IS NULL THEN
    SELECT (c0.terms->>'teacher_id')::uuid INTO current_teacher
      FROM public.contracts c0 WHERE c0.school_id = p_school AND (c0.student_id = p_student OR c0.student2_id = p_student)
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
      RAISE EXCEPTION 'Voce nao pode visualizar a agenda deste aluno';
    END IF;
  END IF;

  effective_from := coalesce(p_from_date, current_day);
  is_temporary := (p_until_date IS NOT NULL);
  new_weekly_limit := greatest(1, coalesce(cardinality(p_slots), 1));

  SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
    INTO return_slots
    FROM public.calendar_slots sl
   WHERE sl.school_id = p_school
     AND sl.teacher_id = current_teacher
     AND sl.active AND sl.slot_date IS NULL
     AND sl.id = ANY(coalesce(student_row.calendar_slot_ids, '{}'::uuid[]));

  FOR c IN SELECT c0.id, c0.terms FROM public.contracts c0
     WHERE c0.school_id = p_school AND (c0.student_id = p_student OR c0.student2_id = p_student)
       AND c0.status = 'signed' AND c0.terms->'calendar_v6' IS NOT NULL
     ORDER BY c0.created_at, c0.id
  LOOP
    contract_start := coalesce(NULLIF(c.terms->>'start_date', '')::date, current_day);
    contract_end := NULLIF(c.terms->>'end_date', '')::date;
    window_start := greatest(effective_from, current_day);
    window_end := NULL;
    temp_gen_start := greatest(effective_from, current_day, contract_start);
    temp_gen_end := NULL;

    IF is_temporary THEN
      IF p_until_date = effective_from THEN
        temp_gen_end := date_trunc('week', effective_from)::date + 6;
        window_end := temp_gen_end;
      ELSE
        in_return_weekday := EXISTS (SELECT 1 FROM public.calendar_slots sl WHERE sl.id = ANY(return_slots) AND sl.weekday = EXTRACT(DOW FROM p_until_date));
        in_temp_weekday := EXISTS (SELECT 1 FROM public.calendar_slots sl WHERE sl.id = ANY(p_slots) AND sl.weekday = EXTRACT(DOW FROM p_until_date));
        SELECT count(*) INTO temp_in_last_week
          FROM generate_series(greatest(temp_gen_start, date_trunc('week', p_until_date)::date), p_until_date, interval '1 day') AS g(d)
          JOIN public.calendar_slots sl ON sl.id = ANY(p_slots) AND sl.weekday = EXTRACT(DOW FROM g.d::date) AND sl.active AND sl.slot_date IS NULL;
        IF in_return_weekday AND NOT in_temp_weekday AND temp_in_last_week = 0 THEN
          temp_gen_end := p_until_date - 1;
          window_end := temp_gen_end;
        ELSE
          temp_gen_end := p_until_date;
          IF temp_in_last_week >= cardinality(p_slots) THEN
            window_end := date_trunc('week', p_until_date)::date + 6;
          ELSE
            window_end := p_until_date;
          END IF;
        END IF;
      END IF;
    END IF;

    SELECT count(*),
           coalesce(array_agg(l.id), '{}'::uuid[]),
           coalesce(jsonb_agg(jsonb_build_object(
             'id', l.id, 'lesson_number', l.lesson_number, 'old_date', l.scheduled_date, 'old_time', to_char(l.start_time, 'HH24:MI')
           ) ORDER BY l.scheduled_date, l.start_time, l.lesson_number), '[]'::jsonb)
      INTO move_count, move_ids, old_rows
      FROM public.calendar_lessons l
     WHERE l.school_id = p_school AND l.contract_id = c.id
       AND l.status IN ('scheduled', 'reserved')
       AND NOT l.manual_override
       AND l.scheduled_date >= window_start
       AND (window_end IS NULL OR l.scheduled_date <= window_end);

    IF move_count > 0 THEN
      FOR i IN 0..move_count - 1 LOOP
        old_row := old_rows->i;
        old_dt := (old_row->>'old_date')::date;
        w_start := date_trunc('week', old_dt)::date;
        w_end := w_start + 6;
        IF is_temporary THEN
          search_start := greatest(w_start, temp_gen_start, window_start, contract_start);
          search_end := least(w_end, temp_gen_end);
          IF contract_end IS NOT NULL THEN search_end := least(search_end, contract_end); END IF;
        ELSE
          search_start := greatest(w_start, effective_from, current_day, contract_start);
          search_end := CASE WHEN contract_end IS NOT NULL THEN least(w_end, contract_end) ELSE w_end END;
        END IF;

        SELECT count(*) INTO week_placed
          FROM unnest(sim_keys) AS sk
         WHERE split_part(sk, '|', 1) = c.id::text
           AND split_part(sk, '|', 2) = w_start::text;

        matched := false;
        IF week_placed < new_weekly_limit AND search_start <= search_end THEN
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
              slot_key := c.id::text || '|' || w_start::text || '|' || d::text || '|' || slot_rec.id::text;
              IF NOT (slot_key = ANY(sim_keys))
                 AND NOT public.calendar_is_blocked(p_school, p_teacher, d, slot_rec.start_time, slot_rec.duration_minutes)
                 AND NOT EXISTS (
                   SELECT 1 FROM public.calendar_lessons l2
                    WHERE l2.school_id = p_school AND l2.teacher_id = p_teacher
                      AND NOT (l2.id = ANY(move_ids))
                      AND l2.scheduled_date = d
                      AND l2.status IN ('reserved', 'scheduled', 'completed', 'absent_consumed')
                      AND (l2.status <> 'reserved' OR l2.reservation_expires_at >= now())
                      AND l2.start_time < (slot_rec.start_time + slot_rec.duration_minutes * interval '1 minute')::time
                      AND (l2.start_time + l2.duration_minutes * interval '1 minute')::time > slot_rec.start_time
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM public.crm_appointments a
                    WHERE a.school_id = p_school AND a.teacher_id = p_teacher
                      AND a.state = 'scheduled'
                      AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date = d
                      AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time < (slot_rec.start_time + slot_rec.duration_minutes * interval '1 minute')::time
                      AND ((a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time + coalesce(a.duration_minutes, 30) * interval '1 minute')::time > slot_rec.start_time
                 ) THEN
                sim_keys := array_append(sim_keys, slot_key);
                will_move := will_move + 1;
                matched := true;
                EXIT;
              END IF;
            END LOOP;
            d := d + 1;
          END LOOP;
        END IF;

        IF NOT matched THEN
          v_reason := public.calendar_explain_schedule_pending_reason(
            p_school, p_student, p_teacher, p_slots, old_dt, w_start, w_end, search_start, search_end, contract_end, move_ids
          );
          will_pending := will_pending + 1;
          pending_items := pending_items || jsonb_build_array(jsonb_build_object(
            'lesson_number', (old_row->>'lesson_number')::integer,
            'old_date', old_dt,
            'old_time', old_row->>'old_time',
            'reason', v_reason
          ));
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'will_move', will_move,
    'will_pending', will_pending,
    'pending_items', pending_items,
    'mode', CASE WHEN is_temporary THEN 'temporary' ELSE 'permanent' END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.calendar_preview_student_schedule_change(uuid, uuid, uuid, uuid[], date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_preview_student_schedule_change(uuid, uuid, uuid, uuid[], date, date) TO authenticated, service_role;

-- =============================================================================
-- 4. D104 — Atualiza calendar_update_student_schedule (mesma assinatura e regras
--    da v8.9.9) apenas para gravar no histórico o motivo específico de cada aula
--    mantida em 'needs_reschedule' (ex.: feriado/bloqueio ou ultrapassa término).
-- =============================================================================
CREATE OR REPLACE FUNCTION public.calendar_update_student_schedule(
  p_school uuid,
  p_student uuid,
  p_teacher uuid,
  p_slots uuid[],
  p_from_date date DEFAULT NULL,
  p_until_date date DEFAULT NULL
)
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

  FOR c IN SELECT c0.id, c0.terms FROM public.contracts c0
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
  END IF;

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
$function$;

REVOKE ALL ON FUNCTION public.calendar_update_student_schedule(uuid, uuid, uuid, uuid[], date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_update_student_schedule(uuid, uuid, uuid, uuid[], date, date) TO authenticated, service_role;
