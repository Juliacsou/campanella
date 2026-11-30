-- ==============================================================================
-- Campanella v8.8.2 — Fase 3: Pausa do Aluno e Manipulação Direta no Calendário
-- ==============================================================================

-- 1. Tabela public.calendar_student_pauses
CREATE TABLE IF NOT EXISTS public.calendar_student_pauses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  contract_id uuid REFERENCES public.contracts(id) ON DELETE SET NULL,
  teacher_id uuid REFERENCES public.teachers(id) ON DELETE SET NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  reason text NOT NULL,
  affected_count integer NOT NULL DEFAULT 0,
  affected_lessons jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES auth.users(id),
  CONSTRAINT calendar_student_pauses_dates_chk CHECK (end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_cal_pauses_school_dates ON public.calendar_student_pauses(school_id, start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_cal_pauses_student ON public.calendar_student_pauses(student_id);
CREATE INDEX IF NOT EXISTS idx_cal_pauses_contract ON public.calendar_student_pauses(contract_id);

ALTER TABLE public.calendar_student_pauses ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cal_pauses_select ON public.calendar_student_pauses;
CREATE POLICY cal_pauses_select ON public.calendar_student_pauses
  FOR SELECT USING (
    public.is_school_admin(school_id) OR
    EXISTS (
      SELECT 1 FROM public.calendar_teacher_users tu
      WHERE tu.user_id = auth.uid() AND tu.school_id = calendar_student_pauses.school_id
        AND (calendar_student_pauses.teacher_id IS NULL OR tu.teacher_id = calendar_student_pauses.teacher_id)
    )
  );

-- 2. RPC public.calendar_create_student_pause
CREATE OR REPLACE FUNCTION public.calendar_create_student_pause(
  p_school uuid,
  p_student uuid,
  p_from date,
  p_to date,
  p_reason text
)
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
  affected_list jsonb := '[]'::jsonb;
  last_contract_date date;
  start_search date;
  forecast jsonb;
  new_row jsonb;
  new_date date;
  new_time time;
  new_duration integer;
  new_slot_id uuid;
  max_num integer;
BEGIN
  IF auth.role() IN ('service_role', 'postgres') OR current_user IN ('postgres', 'supabase_admin') THEN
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

  -- Localiza o contrato ativo do aluno (individual ou dupla)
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

  IF NOT isadmin AND own_teacher IS NOT NULL AND t_id <> own_teacher THEN
    RAISE EXCEPTION 'Você só pode criar pausa para seus próprios alunos';
  END IF;

  mode_ := coalesce(c.terms->>'enrollment_mode', 'package');

  PERFORM pg_advisory_xact_lock(hashtextextended(p_school::text, 101));
  IF t_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(t_id::text, 0));
  END IF;

  -- 1. Identificar os horários semanais habituais do aluno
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

  -- 2. Insere a pausa
  INSERT INTO public.calendar_student_pauses (
    school_id, student_id, contract_id, teacher_id, start_date, end_date, reason, created_by
  ) VALUES (
    p_school, p_student, c.id, t_id, p_from, p_to, btrim(p_reason), auth.uid()
  ) RETURNING id INTO pause_id;

  -- 3. Processar aulas agendadas dentro do período da pausa
  FOR l IN
    SELECT cl.*
      FROM public.calendar_lessons cl
     WHERE cl.school_id = p_school
       AND cl.contract_id = c.id
       AND cl.status IN ('scheduled', 'reserved')
       AND cl.scheduled_date BETWEEN p_from AND p_to
     ORDER BY cl.scheduled_date ASC, cl.start_time ASC
     FOR UPDATE OF cl
  LOOP
    affected_list := affected_list || jsonb_build_object(
      'lesson_id', l.id,
      'lesson_number', l.lesson_number,
      'date', l.scheduled_date,
      'time', to_char(l.start_time, 'HH24:MI'),
      'duration', l.duration_minutes
    );

    IF mode_ = 'recurrence' THEN
      -- Na recorrência, cancela as aulas do período de pausa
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
    ELSE
      -- Em pacote fechado: a pausa empurra as aulas para o fim do pacote
      -- Determina a última data agendada do contrato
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

      IF coalesce(cardinality(target_slots), 0) > 0 AND t_id IS NOT NULL THEN
        forecast := public.calendar_preview(p_school, t_id, start_search, 1, target_slots);
        new_row := forecast->'lessons'->0;
        IF new_row IS NOT NULL THEN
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

          -- Se a nova data ultrapassar o término atual do contrato, estende o contrato
          IF c.terms->>'end_date' IS NOT NULL AND new_date > (c.terms->>'end_date')::date THEN
            PERFORM set_config('campanella.allow_addendum', '1', true);
            UPDATE public.contracts
               SET terms = jsonb_set(terms, '{end_date}', to_jsonb(to_char(new_date, 'YYYY-MM-DD')))
             WHERE id = c.id;
          END IF;
        ELSE
          -- Se não encontrou vaga imediata, marca como needs_reschedule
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
        END IF;
      ELSE
        -- Sem slots definidos, marca para reagendamento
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
    'affected_lessons', affected_list,
    'mode', mode_
  );
END;
$function$;

-- 3. RPC public.calendar_cancel_student_pause
CREATE OR REPLACE FUNCTION public.calendar_cancel_student_pause(
  p_pause uuid
)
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

  IF auth.role() IN ('service_role', 'postgres') OR current_user IN ('postgres', 'supabase_admin') THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(sp.school_id);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = sp.school_id AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR (sp.teacher_id IS NOT NULL AND sp.teacher_id <> own_teacher) THEN
      RAISE EXCEPTION 'Acesso negado';
    END IF;
  END IF;

  -- Regra Seção G: cancelar a pausa NÃO desfaz o que já foi movido
  UPDATE public.calendar_student_pauses
     SET cancelled_at = now(),
         cancelled_by = auth.uid()
   WHERE id = p_pause;

  RETURN jsonb_build_object('success', true, 'id', p_pause);
END;
$function$;

-- 4. RPC public.calendar_list_student_pauses
CREATE OR REPLACE FUNCTION public.calendar_list_student_pauses(
  p_school uuid,
  p_student uuid DEFAULT NULL,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL
)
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
  IF auth.role() IN ('service_role', 'postgres') OR current_user IN ('postgres', 'supabase_admin') THEN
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

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', sp.id,
    'school_id', sp.school_id,
    'student_id', sp.student_id,
    'student_name', st.full_name,
    'contract_id', sp.contract_id,
    'teacher_id', sp.teacher_id,
    'teacher_name', t.name,
    'from', sp.start_date,
    'to', sp.end_date,
    'start_date', sp.start_date,
    'end_date', sp.end_date,
    'reason', sp.reason,
    'affected_count', sp.affected_count,
    'affected_lessons', sp.affected_lessons,
    'created_at', sp.created_at
  ) ORDER BY sp.start_date DESC), '[]'::jsonb)
  INTO res
  FROM public.calendar_student_pauses sp
  JOIN public.students st ON st.id = sp.student_id
  LEFT JOIN public.teachers t ON t.id = sp.teacher_id
  WHERE sp.school_id = p_school
    AND sp.cancelled_at IS NULL
    AND (p_student IS NULL OR sp.student_id = p_student)
    AND (isadmin OR sp.teacher_id IS NULL OR sp.teacher_id = own_teacher)
    AND (p_from IS NULL OR sp.end_date >= p_from)
    AND (p_to IS NULL OR sp.start_date <= p_to);

  RETURN res;
END;
$function$;

-- 5. RPC public.calendar_cancel_lesson
CREATE OR REPLACE FUNCTION public.calendar_cancel_lesson(
  p_lesson uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  l public.calendar_lessons%ROWTYPE;
BEGIN
  SELECT * INTO l FROM public.calendar_lessons WHERE id = p_lesson FOR UPDATE;
  IF NOT FOUND OR NOT public.calendar_can_manage(l.school_id, l.teacher_id) THEN
    RAISE EXCEPTION 'Aula indisponível';
  END IF;

  IF l.status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Esta aula já foi realizada ou cancelada';
  END IF;

  UPDATE public.calendar_lessons
     SET status = 'cancelled',
         scheduled_date = NULL,
         start_time = NULL,
         updated_at = now()
   WHERE id = l.id;

  INSERT INTO public.calendar_lesson_history(
    school_id, lesson_id, actor_id, event, old_date, old_time, note
  ) VALUES (
    l.school_id, l.id, auth.uid(), 'cancelled', l.scheduled_date, l.start_time, nullif(left(btrim(coalesce(p_reason, '')), 300), '')
  );

  RETURN jsonb_build_object('success', true, 'id', p_lesson);
END;
$function$;

-- 6. RPC public.calendar_delete_lesson
CREATE OR REPLACE FUNCTION public.calendar_delete_lesson(
  p_lesson uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  l public.calendar_lessons%ROWTYPE;
BEGIN
  SELECT * INTO l FROM public.calendar_lessons WHERE id = p_lesson FOR UPDATE;
  IF NOT FOUND OR NOT public.calendar_can_manage(l.school_id, l.teacher_id) THEN
    RAISE EXCEPTION 'Aula indisponível';
  END IF;

  IF l.status = 'completed' THEN
    RAISE EXCEPTION 'Não é permitido excluir aula já realizada. Use o estorno de presença se necessário.';
  END IF;

  DELETE FROM public.calendar_lesson_history WHERE lesson_id = p_lesson;
  DELETE FROM public.calendar_lessons WHERE id = p_lesson;

  RETURN jsonb_build_object('success', true, 'id', p_lesson);
END;
$function$;

GRANT EXECUTE ON FUNCTION public.calendar_create_student_pause(uuid, uuid, date, date, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_cancel_student_pause(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_list_student_pauses(uuid, uuid, date, date) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_cancel_lesson(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calendar_delete_lesson(uuid) TO authenticated, service_role;

-- Notifica o PostgREST para recarregar o schema cache
NOTIFY pgrst, 'reload schema';

