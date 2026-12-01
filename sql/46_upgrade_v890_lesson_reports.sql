-- ==============================================================================
-- Campanella v8.9.0 — Fase 4: Class Report (Diário de Classe & Lições de Casa)
-- ==============================================================================

-- 1. Tabela public.lesson_reports
CREATE TABLE IF NOT EXISTS public.lesson_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL UNIQUE REFERENCES public.calendar_lessons(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  teacher_id uuid REFERENCES public.teachers(id) ON DELETE SET NULL,
  content text CHECK (content IS NULL OR length(content) <= 4000),
  homework text CHECK (homework IS NULL OR length(homework) <= 4000),
  homework_due_date date,
  student_note text CHECK (student_note IS NULL OR length(student_note) <= 2000),
  internal_note text CHECK (internal_note IS NULL OR length(internal_note) <= 2000),
  links jsonb NOT NULL DEFAULT '[]'::jsonb,
  visible_to_student boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz
);

-- 2. Tabela public.lesson_report_history
CREATE TABLE IF NOT EXISTS public.lesson_report_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES public.lesson_reports(id) ON DELETE CASCADE,
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  changed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  content text,
  homework text,
  homework_due_date date,
  student_note text,
  internal_note text,
  links jsonb NOT NULL DEFAULT '[]'::jsonb,
  visible_to_student boolean NOT NULL DEFAULT true
);

-- Índices otimizados
CREATE INDEX IF NOT EXISTS idx_lesson_reports_school_contract ON public.lesson_reports(school_id, contract_id);
CREATE INDEX IF NOT EXISTS idx_lesson_reports_lesson ON public.lesson_reports(lesson_id);
CREATE INDEX IF NOT EXISTS idx_lesson_reports_school_homework_due ON public.lesson_reports(school_id, homework_due_date);
CREATE INDEX IF NOT EXISTS idx_lesson_report_history_report ON public.lesson_report_history(report_id, changed_at DESC);

-- RLS habilitado sem políticas para anon
ALTER TABLE public.lesson_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_report_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS lesson_reports_authenticated ON public.lesson_reports;
CREATE POLICY lesson_reports_authenticated ON public.lesson_reports
  FOR SELECT TO authenticated
  USING (
    public.is_school_admin(school_id) OR
    EXISTS (
      SELECT 1 FROM public.calendar_teacher_users tu
      WHERE tu.user_id = auth.uid() AND tu.school_id = lesson_reports.school_id
        AND (lesson_reports.teacher_id IS NULL OR tu.teacher_id = lesson_reports.teacher_id)
    )
  );

DROP POLICY IF EXISTS lesson_report_history_authenticated ON public.lesson_report_history;
CREATE POLICY lesson_report_history_authenticated ON public.lesson_report_history
  FOR SELECT TO authenticated
  USING (
    public.is_school_admin(school_id) OR
    EXISTS (
      SELECT 1 FROM public.calendar_teacher_users tu
      WHERE tu.user_id = auth.uid() AND tu.school_id = lesson_report_history.school_id
    )
  );

-- 3. RPC public.lesson_report_get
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

  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(l.school_id);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = l.school_id AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR (l.teacher_id IS NOT NULL AND l.teacher_id <> own_teacher) THEN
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

  -- Report da aula anterior desse contrato para "Copiar do report anterior"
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

  -- Próxima aula agendada para data padrão da lição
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

-- 4. RPC public.lesson_report_upsert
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

  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(l.school_id);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = l.school_id AND tu.user_id = auth.uid();
    IF own_teacher IS NULL OR (l.teacher_id IS NOT NULL AND l.teacher_id <> own_teacher) THEN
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

  -- Validações de tamanho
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

  -- Validação de links: lista JSON, max 5, https apenas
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
    -- Grava histórico da versão anterior antes de atualizar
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

    -- Grava versão 1 no histórico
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

-- 5. RPC public.lesson_report_history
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
    IF own_teacher IS NULL OR (l.teacher_id IS NOT NULL AND l.teacher_id <> own_teacher) THEN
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

-- 6. RPC public.lesson_report_restore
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
    IF own_teacher IS NULL OR (l.teacher_id IS NOT NULL AND l.teacher_id <> own_teacher) THEN
      RAISE EXCEPTION 'Acesso negado';
    END IF;
  END IF;

  -- Salva estado atual no histórico antes de restaurar
  INSERT INTO public.lesson_report_history (
    report_id, school_id, changed_by, changed_at,
    content, homework, homework_due_date, student_note, internal_note, links, visible_to_student
  ) VALUES (
    r.id, r.school_id, auth.uid(), now(),
    r.content, r.homework, r.homework_due_date, r.student_note, r.internal_note, r.links, r.visible_to_student
  );

  -- Restaura os dados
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

-- 7. RPC public.student_reports_list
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
  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    isadmin := true;
  ELSE
    isadmin := public.is_school_admin(p_school);
  END IF;

  IF NOT isadmin THEN
    SELECT tu.teacher_id INTO own_teacher FROM public.calendar_teacher_users tu
      JOIN public.teachers t ON t.id = tu.teacher_id AND t.active
      WHERE tu.school_id = p_school AND tu.user_id = auth.uid();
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
    AND (isadmin OR own_teacher IS NULL OR l.teacher_id = own_teacher OR lr.teacher_id = own_teacher);

  RETURN res;
END;
$function$;

-- 8. Atualizar public.calendar_overview para incluir has_report na lista de aulas
CREATE OR REPLACE FUNCTION public.calendar_overview(
  p_school uuid,
  p_from date,
  p_to date,
  p_teacher uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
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
        'course', c.terms->>'course', 'total', c.terms->>'lessons_count',
        'done', (
          SELECT count(*) FROM public.calendar_lessons l2
          WHERE l2.contract_id = c.id AND l2.status IN ('completed', 'absent_consumed')
        ) + coalesce((SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id), 0),
        'completed', (
          SELECT count(*) FROM public.calendar_lessons l2
          WHERE l2.contract_id = c.id AND l2.status = 'completed'
        ) + coalesce((SELECT a.completed_before_v6 FROM public.calendar_legacy_adoptions a WHERE a.contract_id = c.id), 0),
        'consumed_absences', (
          SELECT count(*) FROM public.calendar_lessons l2
          WHERE l2.contract_id = c.id AND l2.status = 'absent_consumed'
        ),
        'scheduled', (
          SELECT count(*) FROM public.calendar_lessons l2
          WHERE l2.contract_id = c.id AND l2.status IN ('scheduled', 'reserved')
            AND (l2.status <> 'reserved' OR l2.reservation_expires_at > now())
        ),
        'pending', (
          SELECT count(*) FROM public.calendar_lessons l2
          WHERE l2.contract_id = c.id AND (
            l2.status = 'needs_reschedule'
            OR (l2.status = 'reserved' AND l2.reservation_expires_at <= now())
          )
        )
      ) ORDER BY c.created_at DESC)
      FROM public.contracts c
      LEFT JOIN public.students st ON st.id = c.student_id
      LEFT JOIN public.students st2 ON st2.id = c.student2_id
      LEFT JOIN public.leads ld ON ld.id = c.lead_id
      WHERE c.school_id = p_school
        AND c.status = 'signed'
        AND (isadmin OR coalesce(st.calendar_teacher_id, st2.calendar_teacher_id, (c.terms->>'teacher_id')::uuid) = own_teacher)
        AND (p_teacher IS NULL OR coalesce(st.calendar_teacher_id, st2.calendar_teacher_id, (c.terms->>'teacher_id')::uuid) = p_teacher)
    ), '[]'::jsonb)
  ) INTO outcome;

  RETURN outcome;
END;
$$;

-- 9. Grants para authenticated
GRANT EXECUTE ON FUNCTION public.lesson_report_get(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.lesson_report_upsert(uuid, text, text, date, text, text, jsonb, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.lesson_report_history(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.lesson_report_restore(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.student_reports_list(uuid, uuid, date, date) TO authenticated;
