-- ==============================================================================
-- Campanella v8.9.2 — Correções das Fases 1 a 5 (D49, D50, D51, D55, D57, D68)
-- Aditiva, idempotente, sem exclusão destrutiva de dados.
-- ==============================================================================

-- ==============================================================================
-- 1. D68 — calendar_student_pauses: remover política SELECT direta e ajustar FKs
-- ==============================================================================
DROP POLICY IF EXISTS cal_pauses_select ON public.calendar_student_pauses;

ALTER TABLE public.calendar_student_pauses
  DROP CONSTRAINT IF EXISTS calendar_student_pauses_created_by_fkey,
  ADD CONSTRAINT calendar_student_pauses_created_by_fkey
    FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE public.calendar_student_pauses
  DROP CONSTRAINT IF EXISTS calendar_student_pauses_cancelled_by_fkey,
  ADD CONSTRAINT calendar_student_pauses_cancelled_by_fkey
    FOREIGN KEY (cancelled_by) REFERENCES auth.users(id) ON DELETE SET NULL;

-- ==============================================================================
-- 2. D49 — Restaurar public.calendar_overview completa (base sql/30) + has_report/report_id
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.calendar_overview(
  p_school uuid,
  p_from date,
  p_to date,
  p_teacher uuid DEFAULT NULL::uuid
)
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
        'student_id', st.id, 'student2_id', st2.id, 'kind', c.kind, 'course', c.terms->>'course', 'total', c.terms->>'lessons_count',
        'reserved_until', l.reservation_expires_at,
        'has_report', (lr.id IS NOT NULL),
        'report_id', lr.id
      ) ORDER BY l.scheduled_date, l.start_time)
      FROM public.calendar_lessons l
      JOIN public.contracts c ON c.id = l.contract_id
      LEFT JOIN public.students st ON st.id = c.student_id
      LEFT JOIN public.students st2 ON st2.id = c.student2_id
      LEFT JOIN public.leads ld ON ld.id = c.lead_id
      LEFT JOIN public.lesson_reports lr ON lr.lesson_id = l.id
      WHERE l.school_id = p_school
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
        'course', c.terms->>'course', 'total', c.terms->>'lessons_count',
        'status', c.status, 'contract_end', c.terms->>'end_date',
        'contact_phone', CASE WHEN st.is_minor THEN coalesce(st.guardian_phone, st.phone, ld.phone) ELSE coalesce(st.phone, ld.phone) END,
        'contact_email', CASE WHEN st.is_minor THEN coalesce(st.guardian_email, st.email) ELSE st.email END,
        'done', (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.status IN ('completed', 'absent_consumed'))
            + coalesce((SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id), 0),
        'legacy_completed', coalesce((SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id), 0),
        'completed', (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.status = 'completed')
            + coalesce((SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id), 0),
        'consumed_absences', (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.status = 'absent_consumed'),
        'scheduled', (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.status IN ('scheduled', 'reserved')
            AND (l.status <> 'reserved' OR l.reservation_expires_at > now())),
        'pending', (SELECT count(*) FROM public.calendar_lessons l WHERE l.contract_id = c.id
            AND (l.status = 'needs_reschedule' OR (l.status = 'reserved' AND l.reservation_expires_at <= now())))
      ))
      FROM public.contracts c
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

-- ==============================================================================
-- 3. D50 & D68 — student_reports_list e lesson_report_* com licença + acesso estrito
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.student_reports_list(
  p_school uuid,
  p_student uuid,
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
    'total', c.terms->>'lessons_count',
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
  LEFT JOIN public.teachers t ON t.id = l.teacher_id
  LEFT JOIN public.lesson_reports lr ON lr.lesson_id = l.id
  WHERE l.school_id = p_school
    AND (c.student_id = p_student OR c.student2_id = p_student)
    AND (p_from IS NULL OR l.scheduled_date >= p_from)
    AND (p_to IS NULL OR l.scheduled_date <= p_to)
    AND (isadmin OR l.teacher_id = own_teacher OR lr.teacher_id = own_teacher);

  RETURN res;
END;
$function$;

CREATE OR REPLACE FUNCTION public.lesson_report_get(
  p_lesson uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  l record;
  c record;
  st_name text;
  st2_name text;
  t_name text;
  r record;
  prev_content text;
  prev_homework text;
  suggested_date date;
  v_count integer;
  author_created text;
  author_updated text;
BEGIN
  SELECT * INTO l FROM public.calendar_lessons WHERE id = p_lesson;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Aula nao encontrada';
  END IF;

  IF NOT public.has_active_school_license(l.school_id) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(l.school_id);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = l.school_id AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR l.teacher_id IS DISTINCT FROM own_teacher THEN
      RAISE EXCEPTION 'Acesso negado ao report desta aula';
    END IF;
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = l.contract_id;
  SELECT full_name INTO st_name FROM public.students WHERE id = c.student_id;
  SELECT full_name INTO st2_name FROM public.students WHERE id = c.student2_id;
  SELECT name INTO t_name FROM public.teachers WHERE id = l.teacher_id;

  SELECT * INTO r FROM public.lesson_reports WHERE lesson_id = p_lesson;

  IF r.id IS NOT NULL THEN
    SELECT count(*) INTO v_count FROM public.lesson_report_history WHERE report_id = r.id;
    SELECT coalesce(raw_user_meta_data->>'full_name', email, 'Professor') INTO author_created FROM auth.users WHERE id = r.created_by;
    SELECT coalesce(raw_user_meta_data->>'full_name', email, 'Professor') INTO author_updated FROM auth.users WHERE id = r.updated_by;
  END IF;

  SELECT lr.content, lr.homework INTO prev_content, prev_homework
    FROM public.calendar_lessons prev_l
    JOIN public.lesson_reports lr ON lr.lesson_id = prev_l.id
   WHERE prev_l.school_id = l.school_id
     AND prev_l.contract_id = l.contract_id
     AND prev_l.id <> l.id
     AND (
       coalesce(prev_l.scheduled_date, prev_l.original_date) < coalesce(l.scheduled_date, l.original_date)
       OR (
         coalesce(prev_l.scheduled_date, prev_l.original_date) = coalesce(l.scheduled_date, l.original_date)
         AND coalesce(prev_l.start_time, prev_l.original_time) < coalesce(l.start_time, l.original_time)
       )
       OR prev_l.lesson_number < l.lesson_number
     )
   ORDER BY coalesce(prev_l.scheduled_date, prev_l.original_date) DESC,
            coalesce(prev_l.start_time, prev_l.original_time) DESC
   LIMIT 1;

  SELECT next_l.scheduled_date INTO suggested_date
    FROM public.calendar_lessons next_l
   WHERE next_l.school_id = l.school_id
     AND next_l.contract_id = l.contract_id
     AND next_l.id <> l.id
     AND next_l.status = 'scheduled'
     AND next_l.scheduled_date >= coalesce(l.scheduled_date, (now() AT TIME ZONE 'America/Sao_Paulo')::date)
   ORDER BY next_l.scheduled_date ASC
   LIMIT 1;

  RETURN jsonb_build_object(
    'lesson', jsonb_build_object(
      'id', l.id,
      'school_id', l.school_id,
      'contract_id', l.contract_id,
      'teacher_id', l.teacher_id,
      'teacher_name', coalesce(t_name, 'Professor'),
      'lesson_number', l.lesson_number,
      'total', c.terms->>'lessons_count',
      'date', l.scheduled_date,
      'original_date', l.original_date,
      'time', to_char(l.start_time, 'HH24:MI'),
      'duration', l.duration_minutes,
      'status', l.status,
      'is_duo', c.kind = 'dupla',
      'student_id', c.student_id,
      'student_name', CASE
        WHEN c.kind = 'dupla' AND st_name IS NOT NULL AND st2_name IS NOT NULL THEN st_name || ' & ' || st2_name
        ELSE coalesce(st_name, c.student_snapshot->>'full_name', 'Aluno')
      END,
      'student2_id', c.student2_id,
      'student2_name', st2_name,
      'course', c.terms->>'course'
    ),
    'report', CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', r.id,
      'lesson_id', r.lesson_id,
      'content', r.content,
      'homework', r.homework,
      'homework_due_date', r.homework_due_date,
      'student_note', r.student_note,
      'internal_note', r.internal_note,
      'links', r.links,
      'visible_to_student', r.visible_to_student,
      'created_at', r.created_at,
      'created_by', r.created_by,
      'author_created', author_created,
      'updated_at', r.updated_at,
      'updated_by', r.updated_by,
      'author_updated', author_updated,
      'history_count', coalesce(v_count, 0)
    ) END,
    'previous_report', CASE WHEN prev_content IS NULL AND prev_homework IS NULL THEN NULL ELSE jsonb_build_object(
      'content', prev_content,
      'homework', prev_homework
    ) END,
    'suggested_due_date', suggested_date
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.lesson_report_upsert(
  p_lesson uuid,
  p_content text,
  p_homework text,
  p_homework_due_date date DEFAULT NULL,
  p_student_note text DEFAULT NULL,
  p_internal_note text DEFAULT NULL,
  p_links jsonb DEFAULT '[]'::jsonb,
  p_visible_to_student boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  l record;
  r record;
  history_id uuid;
  link_item jsonb;
  i integer;
  today_sp date;
BEGIN
  SELECT * INTO l FROM public.calendar_lessons WHERE id = p_lesson FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Aula nao encontrada';
  END IF;

  IF NOT public.has_active_school_license(l.school_id) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(l.school_id);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = l.school_id AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR l.teacher_id IS DISTINCT FROM own_teacher THEN
      RAISE EXCEPTION 'Acesso negado: professor nao pode gerenciar report de aula de outro professor';
    END IF;
  END IF;

  today_sp := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  IF l.scheduled_date IS NOT NULL AND l.scheduled_date > today_sp THEN
    RAISE EXCEPTION 'Nao e permitido registrar report para aula futura';
  END IF;

  IF l.status = 'cancelled' THEN
    RAISE EXCEPTION 'Nao e permitido registrar report para aula cancelada';
  END IF;

  IF l.status = 'needs_reschedule' THEN
    RAISE EXCEPTION 'Nao e permitido registrar report para aula pendente de reagendamento';
  END IF;

  IF p_content IS NOT NULL AND length(p_content) > 4000 THEN
    RAISE EXCEPTION 'Conteudo excede o limite de 4000 caracteres';
  END IF;
  IF p_homework IS NOT NULL AND length(p_homework) > 4000 THEN
    RAISE EXCEPTION 'Licao de casa excede o limite de 4000 caracteres';
  END IF;
  IF p_student_note IS NOT NULL AND length(p_student_note) > 2000 THEN
    RAISE EXCEPTION 'Recado para o aluno excede o limite de 2000 caracteres';
  END IF;
  IF p_internal_note IS NOT NULL AND length(p_internal_note) > 2000 THEN
    RAISE EXCEPTION 'Observacao interna excede o limite de 2000 caracteres';
  END IF;

  IF p_links IS NOT NULL THEN
    IF jsonb_typeof(p_links) <> 'array' THEN
      RAISE EXCEPTION 'Links devem ser uma lista JSON';
    END IF;
    IF jsonb_array_length(p_links) > 5 THEN
      RAISE EXCEPTION 'Maximo de 5 links permitidos';
    END IF;
    FOR i IN 0..(jsonb_array_length(p_links) - 1) LOOP
      link_item := p_links->i;
      IF link_item->>'url' IS NOT NULL AND link_item->>'url' <> '' THEN
        IF NOT (link_item->>'url' ~* '^https://') THEN
          RAISE EXCEPTION 'Apenas links seguros (https://) sao permitidos';
        END IF;
      END IF;
    END LOOP;
  END IF;

  SELECT * INTO r FROM public.lesson_reports WHERE lesson_id = p_lesson FOR UPDATE;

  IF r.id IS NOT NULL THEN
    INSERT INTO public.lesson_report_history (
      report_id, school_id, changed_by, changed_at,
      content, homework, homework_due_date, student_note, internal_note, links, visible_to_student
    ) VALUES (
      r.id, r.school_id, auth.uid(), now(),
      r.content, r.homework, r.homework_due_date, r.student_note, r.internal_note, r.links, r.visible_to_student
    ) RETURNING id INTO history_id;

    UPDATE public.lesson_reports
       SET content = p_content,
           homework = p_homework,
           homework_due_date = p_homework_due_date,
           student_note = p_student_note,
           internal_note = p_internal_note,
           links = coalesce(p_links, '[]'::jsonb),
           visible_to_student = coalesce(p_visible_to_student, true),
           teacher_id = l.teacher_id,
           updated_by = auth.uid(),
           updated_at = now()
     WHERE id = r.id
    RETURNING * INTO r;
  ELSE
    INSERT INTO public.lesson_reports (
      school_id, lesson_id, contract_id, teacher_id,
      content, homework, homework_due_date, student_note, internal_note, links, visible_to_student,
      created_by, created_at, updated_by, updated_at
    ) VALUES (
      l.school_id, l.id, l.contract_id, l.teacher_id,
      p_content, p_homework, p_homework_due_date, p_student_note, p_internal_note, coalesce(p_links, '[]'::jsonb), coalesce(p_visible_to_student, true),
      auth.uid(), now(), auth.uid(), now()
    ) RETURNING * INTO r;

    INSERT INTO public.lesson_report_history (
      report_id, school_id, changed_by, changed_at,
      content, homework, homework_due_date, student_note, internal_note, links, visible_to_student
    ) VALUES (
      r.id, r.school_id, auth.uid(), now(),
      r.content, r.homework, r.homework_due_date, r.student_note, r.internal_note, r.links, r.visible_to_student
    ) RETURNING id INTO history_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'id', r.id,
    'lesson_id', p_lesson,
    'updated_at', r.updated_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.lesson_report_history(
  p_report uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  r record;
  l record;
  res jsonb;
BEGIN
  SELECT * INTO r FROM public.lesson_reports WHERE id = p_report;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Report nao encontrado';
  END IF;

  IF NOT public.has_active_school_license(r.school_id) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  SELECT * INTO l FROM public.calendar_lessons WHERE id = r.lesson_id;

  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(r.school_id);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = r.school_id AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR l.teacher_id IS DISTINCT FROM own_teacher THEN
      RAISE EXCEPTION 'Acesso negado';
    END IF;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', h.id,
    'report_id', h.report_id,
    'changed_at', h.changed_at,
    'changed_by', h.changed_by,
    'author_name', coalesce(u.raw_user_meta_data->>'full_name', u.email, 'Usuário'),
    'content', h.content,
    'homework', h.homework,
    'homework_due_date', h.homework_due_date,
    'student_note', h.student_note,
    'internal_note', h.internal_note,
    'links', h.links,
    'visible_to_student', h.visible_to_student
  ) ORDER BY h.changed_at DESC), '[]'::jsonb) INTO res
  FROM public.lesson_report_history h
  LEFT JOIN auth.users u ON u.id = h.changed_by
  WHERE h.report_id = p_report;

  RETURN res;
END;
$function$;

CREATE OR REPLACE FUNCTION public.lesson_report_restore(
  p_history_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  h record;
  r record;
  l record;
BEGIN
  SELECT * INTO h FROM public.lesson_report_history WHERE id = p_history_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Versao do historico nao encontrada';
  END IF;

  SELECT * INTO r FROM public.lesson_reports WHERE id = h.report_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Report nao encontrado';
  END IF;

  IF NOT public.has_active_school_license(r.school_id) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  SELECT * INTO l FROM public.calendar_lessons WHERE id = r.lesson_id;

  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(r.school_id);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = r.school_id AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR l.teacher_id IS DISTINCT FROM own_teacher THEN
      RAISE EXCEPTION 'Acesso negado';
    END IF;
  END IF;

  INSERT INTO public.lesson_report_history (
    report_id, school_id, changed_by, changed_at,
    content, homework, homework_due_date, student_note, internal_note, links, visible_to_student
  ) VALUES (
    r.id, r.school_id, auth.uid(), now(),
    r.content, r.homework, r.homework_due_date, r.student_note, r.internal_note, r.links, r.visible_to_student
  );

  UPDATE public.lesson_reports
     SET content = h.content,
         homework = h.homework,
         homework_due_date = h.homework_due_date,
         student_note = h.student_note,
         internal_note = h.internal_note,
         links = h.links,
         visible_to_student = h.visible_to_student,
         updated_by = auth.uid(),
         updated_at = now()
   WHERE id = r.id
  RETURNING * INTO r;

  RETURN jsonb_build_object(
    'success', true,
    'id', r.id,
    'restored_from', p_history_id,
    'updated_at', r.updated_at
  );
END;
$function$;

-- ==============================================================================
-- 4. D51 & D68 — calendar_cancel_lesson e calendar_delete_lesson com regras de saldo/rastro/licença
-- ==============================================================================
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
    -- Empurra para o final do pacote via calendar_skip_lesson; se não houver horário fixo/vaga, deixa a reagendar.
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
    EXCEPTION WHEN OTHERS THEN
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
    END;
  END IF;
END;
$function$;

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

  RETURN jsonb_build_object('success', true, 'id', p_lesson, 'logical_delete', true);
END;
$function$;

-- ==============================================================================
-- 5. D55 & D68 — Prévia (impact) + pausa com p_mode, futuro apenas, licença e t_id estrito
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.calendar_student_pause_impact(
  p_school uuid,
  p_student uuid,
  p_from date,
  p_to date,
  p_mode text DEFAULT 'push'
)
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
      IF sim_item IS NOT NULL THEN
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
$function$;

DROP FUNCTION IF EXISTS public.calendar_create_student_pause(uuid, uuid, date, date, text);

CREATE OR REPLACE FUNCTION public.calendar_create_student_pause(
  p_school uuid,
  p_student uuid,
  p_from date,
  p_to date,
  p_reason text,
  p_mode text DEFAULT 'push'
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

        IF current_end_date IS NOT NULL AND new_date > current_end_date THEN
          current_end_date := new_date;
          PERFORM set_config('campanella.allow_addendum', '1', true);
          UPDATE public.contracts
             SET terms = jsonb_set(terms, '{end_date}', to_jsonb(to_char(new_date, 'YYYY-MM-DD')))
           WHERE id = c.id;
        END IF;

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
$function$;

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

  RETURN jsonb_build_object('success', true, 'id', p_pause);
END;
$function$;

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
    AND (isadmin OR sp.teacher_id = own_teacher OR st.calendar_teacher_id = own_teacher)
    AND (p_from IS NULL OR sp.end_date >= p_from)
    AND (p_to IS NULL OR sp.start_date <= p_to);

  RETURN res;
END;
$function$;

-- ==============================================================================
-- 6. D57 — RPC public.calendar_unrecorded_lessons (todas as aulas passadas sem registro)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.calendar_unrecorded_lessons(
  p_school uuid,
  p_teacher uuid DEFAULT NULL,
  p_student uuid DEFAULT NULL,
  p_limit integer DEFAULT 200
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_total integer := 0;
  v_items jsonb := '[]'::jsonb;
  v_lim integer := greatest(1, least(coalesce(p_limit, 200), 500));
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

    IF own_teacher IS NULL OR (p_teacher IS NOT NULL AND p_teacher <> own_teacher) THEN
      RAISE EXCEPTION 'Sem acesso a esta escola';
    END IF;
  END IF;

  SELECT count(*)::int INTO v_total
    FROM public.calendar_lessons l
    JOIN public.contracts c ON c.id = l.contract_id
   WHERE l.school_id = p_school
     AND l.status = 'scheduled'
     AND l.scheduled_date IS NOT NULL
     AND l.scheduled_date < today_sp
     AND (isadmin OR l.teacher_id = own_teacher)
     AND (p_teacher IS NULL OR l.teacher_id = p_teacher)
     AND (p_student IS NULL OR c.student_id = p_student OR c.student2_id = p_student);

  SELECT coalesce(jsonb_agg(row_obj), '[]'::jsonb) INTO v_items
  FROM (
    SELECT jsonb_build_object(
      'id', l.id,
      'contract_id', l.contract_id,
      'teacher_id', l.teacher_id,
      'teacher_name', coalesce(t.name, 'Professor'),
      'student_id', st.id,
      'student2_id', st2.id,
      'student_name', CASE
        WHEN c.kind = 'dupla' AND st.id IS NOT NULL AND st2.id IS NOT NULL THEN st.full_name || ' & ' || st2.full_name
        WHEN c.kind = 'dupla' AND (c.student_snapshot->'student2'->>'full_name') IS NOT NULL THEN coalesce(st.full_name, c.student_snapshot->'student1'->>'full_name', c.student_snapshot->>'full_name', 'Aluno 1') || ' & ' || (c.student_snapshot->'student2'->>'full_name')
        ELSE coalesce(st.full_name, c.student_snapshot->>'full_name', ld.name, 'Aluno')
      END,
      'lesson_number', l.lesson_number,
      'total', c.terms->>'lessons_count',
      'date', l.scheduled_date,
      'time', to_char(l.start_time, 'HH24:MI'),
      'duration', l.duration_minutes,
      'status', l.status
    ) AS row_obj
    FROM public.calendar_lessons l
    JOIN public.contracts c ON c.id = l.contract_id
    LEFT JOIN public.students st ON st.id = c.student_id
    LEFT JOIN public.students st2 ON st2.id = c.student2_id
    LEFT JOIN public.leads ld ON ld.id = c.lead_id
    LEFT JOIN public.teachers t ON t.id = l.teacher_id
    WHERE l.school_id = p_school
      AND l.status = 'scheduled'
      AND l.scheduled_date IS NOT NULL
      AND l.scheduled_date < today_sp
      AND (isadmin OR l.teacher_id = own_teacher)
      AND (p_teacher IS NULL OR l.teacher_id = p_teacher)
      AND (p_student IS NULL OR c.student_id = p_student OR c.student2_id = p_student)
    ORDER BY l.scheduled_date DESC, l.start_time DESC
    LIMIT v_lim
  ) sub;

  RETURN jsonb_build_object(
    'total', v_total,
    'items', v_items
  );
END;
$function$;

-- ==============================================================================
-- 7. Permissões estritas (D50 & D68): REVOKE de PUBLIC e anon, GRANT só authenticated/service_role
-- ==============================================================================
REVOKE ALL ON FUNCTION public.calendar_overview(uuid, date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_overview(uuid, date, date, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.student_reports_list(uuid, uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.student_reports_list(uuid, uuid, date, date) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.lesson_report_get(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lesson_report_get(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.lesson_report_upsert(uuid, text, text, date, text, text, jsonb, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lesson_report_upsert(uuid, text, text, date, text, text, jsonb, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.lesson_report_history(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lesson_report_history(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.lesson_report_restore(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lesson_report_restore(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_cancel_lesson(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_cancel_lesson(uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_delete_lesson(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_delete_lesson(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_student_pause_impact(uuid, uuid, date, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_student_pause_impact(uuid, uuid, date, date, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_create_student_pause(uuid, uuid, date, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_create_student_pause(uuid, uuid, date, date, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_cancel_student_pause(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_cancel_student_pause(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_list_student_pauses(uuid, uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_list_student_pauses(uuid, uuid, date, date) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_unrecorded_lessons(uuid, uuid, uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_unrecorded_lessons(uuid, uuid, uuid, integer) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
