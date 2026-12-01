-- ==============================================================================
-- Campanella v8.9.1 — Fase 5: Link do Aluno sem Login (Portal Simples)
-- Migration aditiva e idempotente (proximo numero livre apos 46)
-- ==============================================================================

-- 1. Tabela public.student_portal_links
CREATE TABLE IF NOT EXISTS public.student_portal_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE,
  token_hash text NOT NULL UNIQUE,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  last_viewed_at timestamptz,
  view_count integer NOT NULL DEFAULT 0,
  show_lesson_count boolean NOT NULL DEFAULT true
);

-- No maximo UM link ativo por aluno
CREATE UNIQUE INDEX IF NOT EXISTS uq_student_portal_links_active_student
  ON public.student_portal_links (student_id)
  WHERE revoked_at IS NULL;

-- Indices de performance para muitas visitas e consultas da equipe
CREATE INDEX IF NOT EXISTS idx_student_portal_links_token_hash_active
  ON public.student_portal_links (token_hash)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_student_portal_links_school_student
  ON public.student_portal_links (school_id, student_id);

-- 2. RLS estrito sem politica para anon nem para authenticated (acesso exclusivo via RPC)
ALTER TABLE public.student_portal_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_report_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS lesson_reports_authenticated ON public.lesson_reports;
DROP POLICY IF EXISTS lesson_report_history_authenticated ON public.lesson_report_history;

REVOKE ALL ON public.student_portal_links FROM anon, authenticated;
REVOKE ALL ON public.lesson_reports FROM anon, authenticated;
REVOKE ALL ON public.lesson_report_history FROM anon, authenticated;

-- 3. Funcao interna auxiliar de autorizacao para equipe (admin da escola ou professor do aluno)
CREATE OR REPLACE FUNCTION public._student_portal_assert_access(
  p_school uuid,
  p_student uuid
)
RETURNS void
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_student_teacher uuid;
  v_fallback_teacher_txt text;
  v_target_teacher uuid;
  v_exists boolean;
BEGIN
  SELECT true, s.calendar_teacher_id
    INTO v_exists, v_student_teacher
    FROM public.students s
   WHERE s.id = p_student AND s.school_id = p_school;

  IF NOT coalesce(v_exists, false) THEN
    RAISE EXCEPTION 'Aluno nao encontrado nesta escola';
  END IF;

  IF session_user = 'postgres' OR auth.role() = 'service_role' THEN
    RETURN;
  END IF;

  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Autenticacao obrigatoria';
  END IF;

  IF NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Licenca indisponivel';
  END IF;

  IF public.is_school_admin(p_school) THEN
    RETURN;
  END IF;

  -- Verifica se e o professor responsavel pelo aluno (calendar_teacher_id ou contrato ativo)
  SELECT c.terms->>'teacher_id'
    INTO v_fallback_teacher_txt
    FROM public.contracts c
   WHERE c.school_id = p_school
     AND (c.student_id = p_student OR c.student2_id = p_student)
     AND c.status = 'signed'
   ORDER BY c.created_at DESC
   LIMIT 1;

  v_target_teacher := coalesce(
    v_student_teacher,
    CASE WHEN v_fallback_teacher_txt ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         THEN v_fallback_teacher_txt::uuid
         ELSE NULL END
  );

  IF v_target_teacher IS NULL OR NOT public.calendar_can_manage(p_school, v_target_teacher) THEN
    RAISE EXCEPTION 'Acesso negado: aluno nao vinculado a sua agenda';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public._student_portal_assert_access(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- 4. RPC public.student_portal_get_or_create(p_school, p_student)
CREATE OR REPLACE FUNCTION public.student_portal_get_or_create(
  p_school uuid,
  p_student uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_row public.student_portal_links%ROWTYPE;
  v_token text;
  v_hash text;
BEGIN
  PERFORM public._student_portal_assert_access(p_school, p_student);

  PERFORM pg_advisory_xact_lock(hashtextextended(p_student::text, 891));

  SELECT * INTO v_row
    FROM public.student_portal_links
   WHERE school_id = p_school
     AND student_id = p_student
     AND revoked_at IS NULL
   LIMIT 1;

  IF v_row.id IS NULL THEN
    v_token := encode(extensions.gen_random_bytes(32), 'hex');
    v_hash  := encode(extensions.digest(v_token, 'sha256'), 'hex');

    INSERT INTO public.student_portal_links (
      school_id, student_id, token, token_hash, created_by, show_lesson_count
    ) VALUES (
      p_school, p_student, v_token, v_hash, auth.uid(), true
    )
    RETURNING * INTO v_row;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'token', v_row.token,
    'active', (v_row.revoked_at IS NULL),
    'show_lesson_count', v_row.show_lesson_count,
    'created_at', v_row.created_at,
    'last_viewed_at', v_row.last_viewed_at,
    'view_count', v_row.view_count
  );
END;
$function$;

-- 5. RPC public.student_portal_regenerate(p_school, p_student)
CREATE OR REPLACE FUNCTION public.student_portal_regenerate(
  p_school uuid,
  p_student uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_prev_show boolean := true;
  v_row public.student_portal_links%ROWTYPE;
  v_token text;
  v_hash text;
BEGIN
  PERFORM public._student_portal_assert_access(p_school, p_student);

  PERFORM pg_advisory_xact_lock(hashtextextended(p_student::text, 891));

  SELECT show_lesson_count INTO v_prev_show
    FROM public.student_portal_links
   WHERE school_id = p_school
     AND student_id = p_student
     AND revoked_at IS NULL
   LIMIT 1;

  v_prev_show := coalesce(v_prev_show, true);

  UPDATE public.student_portal_links
     SET revoked_at = now(),
         revoked_by = auth.uid()
   WHERE school_id = p_school
     AND student_id = p_student
     AND revoked_at IS NULL;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_hash  := encode(extensions.digest(v_token, 'sha256'), 'hex');

  INSERT INTO public.student_portal_links (
    school_id, student_id, token, token_hash, created_by, show_lesson_count
  ) VALUES (
    p_school, p_student, v_token, v_hash, auth.uid(), v_prev_show
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'token', v_row.token,
    'active', true,
    'show_lesson_count', v_row.show_lesson_count,
    'created_at', v_row.created_at,
    'last_viewed_at', v_row.last_viewed_at,
    'view_count', v_row.view_count
  );
END;
$function$;

-- 6. RPC public.student_portal_revoke(p_school, p_student)
CREATE OR REPLACE FUNCTION public.student_portal_revoke(
  p_school uuid,
  p_student uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_count integer;
BEGIN
  PERFORM public._student_portal_assert_access(p_school, p_student);

  PERFORM pg_advisory_xact_lock(hashtextextended(p_student::text, 891));

  UPDATE public.student_portal_links
     SET revoked_at = now(),
         revoked_by = auth.uid()
   WHERE school_id = p_school
     AND student_id = p_student
     AND revoked_at IS NULL;

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN jsonb_build_object(
    'revoked', (v_count > 0),
    'active', false
  );
END;
$function$;

-- 7. RPC public.student_portal_settings(p_school, p_student, p_show_lesson_count)
CREATE OR REPLACE FUNCTION public.student_portal_settings(
  p_school uuid,
  p_student uuid,
  p_show_lesson_count boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_row public.student_portal_links%ROWTYPE;
BEGIN
  PERFORM public._student_portal_assert_access(p_school, p_student);

  UPDATE public.student_portal_links
     SET show_lesson_count = coalesce(p_show_lesson_count, true)
   WHERE school_id = p_school
     AND student_id = p_student
     AND revoked_at IS NULL
  RETURNING * INTO v_row;

  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'Nenhum link ativo encontrado para este aluno';
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'token', v_row.token,
    'active', true,
    'show_lesson_count', v_row.show_lesson_count,
    'created_at', v_row.created_at,
    'last_viewed_at', v_row.last_viewed_at,
    'view_count', v_row.view_count
  );
END;
$function$;

-- 8. RPC publica public.student_portal_view(p_token, p_from, p_to)
-- VOLATILE para permitir UPDATE seguro de last_viewed_at e view_count sem quebrar leitura.
-- NUNCA devolve dados sensiveis, financeiros, IDs internos, outro aluno da dupla ou internal_note.
CREATE OR REPLACE FUNCTION public.student_portal_view(
  p_token text,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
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
             CASE WHEN (c.terms->>'lessons_count') ~ '^[0-9]+$'
                  THEN (c.terms->>'lessons_count')::integer
                  ELSE 0 END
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

-- 9. Permissoes de execucao das RPCs
REVOKE ALL ON FUNCTION public.student_portal_get_or_create(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.student_portal_regenerate(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.student_portal_revoke(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.student_portal_settings(uuid, uuid, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.student_portal_view(text, date, date) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.student_portal_get_or_create(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.student_portal_regenerate(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.student_portal_revoke(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.student_portal_settings(uuid, uuid, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.student_portal_view(text, date, date) TO anon, authenticated;

-- 10. Recarrega schema do PostgREST
NOTIFY pgrst, 'reload schema';
