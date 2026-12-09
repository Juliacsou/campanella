-- ============================================================================
-- Campanella v8.11.0 (Fase 1 de 2)
-- 1) CANC: Cancelamento com data (inclusive futura = "Cancelamento agendado"),
--          substituindo "aviso previo", com conclusao automatica (pg_cron +
--          leitura + app-open), alteracao/desfazer cancelamento agendado e
--          bloqueio de acoes conflitantes.
-- 2) DUO:  Corrige ambiguidade student2_id (e demais variaveis) em
--          onboarding_prepare_duo_enrollment (encerrar_anteriores = false).
-- 3) PERM: Remove 8 sobrecargas legadas, restringe cancel_school_deletion a
--          Super Admin / Platform Admin, protege colunas sensiveis de
--          public.schools contra UPDATE direto de authenticated e ajusta
--          proacl (GRANT/REVOKE) das funcoes de licenca, exclusao e admins.
--
-- Migration estritamente aditiva e idempotente (nao altera dados reais).
-- Pode ser executada 2+ vezes seguidas sem erro.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. CANC — Comentario historico na coluna cancellation_notice_at
-- ----------------------------------------------------------------------------
COMMENT ON COLUMN public.enrollments.cancellation_notice_at IS
  'Data em que um cancelamento com data futura foi registrado (cancelamento agendado). Nome historico; nao exibir como aviso previo.';

-- ----------------------------------------------------------------------------
-- 1.1 CANC — close_enrollment (remove sobrecarga legada de 7 args e cria 4 args)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.close_enrollment(uuid, text, date, numeric, numeric, boolean, text);

CREATE OR REPLACE FUNCTION public.close_enrollment(
  p_contract_id uuid,
  p_closure_type text DEFAULT 'cancelled'::text,
  p_closed_date date DEFAULT NULL::date,
  p_reason text DEFAULT NULL::text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  eff_date date := coalesce(p_closed_date, today_sp);
  v_type text := lower(btrim(coalesce(p_closure_type, 'cancelled')));
  clean_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  closure_obj jsonb;
  v_sid uuid;
  v_lesson record;
  v_cancelled_count integer := 0;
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

  IF v_type NOT IN ('cancelled', 'term_end') THEN
    RAISE EXCEPTION 'Tipo de encerramento invalido. Use cancelled ou term_end.';
  END IF;

  IF v_type = 'term_end' AND eff_date > today_sp THEN
    RAISE EXCEPTION 'Encerramento por termino so pode ser registrado para hoje ou data passada.';
  END IF;

  closure_obj := jsonb_build_object(
    'type', v_type,
    'requested_at', now(),
    'requested_by', auth.uid(),
    'effective_date', eff_date,
    'reason', clean_reason
  );

  PERFORM set_config('campanella.allow_addendum', '1', true);

  IF v_type = 'cancelled' AND eff_date > today_sp THEN
    -- Cancelamento agendado (data futura): matricula e horario continuam ativos ate eff_date;
    -- cancela apenas aulas abertas apos eff_date, preservando original_date/original_time para possivel desfazer.
    UPDATE public.enrollments
       SET closure_reason = clean_reason,
           cancellation_notice_at = today_sp,
           cancellation_effective_date = eff_date,
           updated_at = now()
     WHERE id = c.enrollment_id AND school_id = c.school_id;

    UPDATE public.contracts
       SET closure_reason = clean_reason,
           audit = (coalesce(audit, '{}'::jsonb) - 'cancellation_notice')
                   || jsonb_build_object('scheduled_cancellation', closure_obj)
     WHERE id = c.id AND school_id = c.school_id;

    FOR v_lesson IN
      SELECT l.id, l.scheduled_date, l.start_time, l.original_date, l.original_time
        FROM public.calendar_lessons l
       WHERE l.enrollment_id = c.enrollment_id
         AND l.school_id = c.school_id
         AND l.status IN ('reserved', 'scheduled', 'needs_reschedule')
         AND l.scheduled_date > eff_date
       ORDER BY l.scheduled_date ASC, l.start_time ASC
       FOR UPDATE OF l
    LOOP
      INSERT INTO public.calendar_lesson_history (
        school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note
      ) VALUES (
        c.school_id, v_lesson.id, auth.uid(), 'cancelamento_agendado',
        v_lesson.scheduled_date, v_lesson.start_time, NULL, NULL,
        coalesce(clean_reason, 'Cancelamento agendado para ' || to_char(eff_date, 'DD/MM/YYYY'))
      );

      UPDATE public.calendar_lessons
         SET original_date = coalesce(original_date, v_lesson.scheduled_date),
             original_time = coalesce(original_time, v_lesson.start_time),
             status = 'cancelled',
             scheduled_date = NULL,
             start_time = NULL,
             reservation_expires_at = NULL,
             updated_at = now()
       WHERE id = v_lesson.id;

      v_cancelled_count := v_cancelled_count + 1;
    END LOOP;

    PERFORM public._renumber_enrollment_lessons(c.school_id, c.enrollment_id);

    RETURN jsonb_build_object(
      'status', 'scheduled_cancellation',
      'closure_type', v_type,
      'enrollment_id', c.enrollment_id,
      'contract_id', c.id,
      'effective_date', eff_date,
      'cancelled_lessons', v_cancelled_count
    );
  ELSE
    -- Cancelamento imediato (eff_date <= hoje) OU encerramento por termino (eff_date <= hoje)
    UPDATE public.enrollments
       SET status = CASE WHEN v_type = 'term_end' THEN 'closed' ELSE 'cancelled' END,
           closed_at = coalesce(eff_date::timestamptz, now()),
           closure_reason = clean_reason,
           cancellation_notice_at = NULL,
           cancellation_effective_date = eff_date,
           updated_at = now()
     WHERE id = c.enrollment_id AND school_id = c.school_id;

    UPDATE public.contracts
       SET status = 'closed',
           closed_at = coalesce(eff_date::timestamptz, now()),
           closure_reason = clean_reason,
           audit = (coalesce(audit, '{}'::jsonb) - 'cancellation_notice' - 'scheduled_cancellation')
                   || jsonb_build_object('closure', closure_obj)
     WHERE id = c.id AND school_id = c.school_id AND status = 'signed';

    UPDATE public.calendar_lessons
       SET status = 'cancelled',
           scheduled_date = NULL,
           start_time = NULL,
           reservation_expires_at = NULL,
           updated_at = now()
     WHERE enrollment_id = c.enrollment_id
       AND school_id = c.school_id
       AND status IN ('reserved', 'scheduled', 'needs_reschedule')
       AND (scheduled_date IS NULL OR scheduled_date > eff_date);

    GET DIAGNOSTICS v_cancelled_count = ROW_COUNT;

    PERFORM public._renumber_enrollment_lessons(c.school_id, c.enrollment_id);

    -- Regra preservada: encerrar por TERMINO mantem horario semanal;
    -- CANCELAR libera horario semanal se nao houver outra matricula nem aulas abertas em matricula nao cancelada.
    IF v_type = 'cancelled' THEN
      FOREACH v_sid IN ARRAY ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[c.student_id, c.student2_id]) AS x WHERE x IS NOT NULL) LOOP
        PERFORM public._sync_student_schedule_after_enrollment_change(c.school_id, v_sid);
      END LOOP;
    END IF;

    RETURN jsonb_build_object(
      'status', CASE WHEN v_type = 'term_end' THEN 'closed' ELSE 'cancelled' END,
      'closure_type', v_type,
      'enrollment_id', c.enrollment_id,
      'contract_id', c.id,
      'effective_date', eff_date,
      'cancelled_lessons', v_cancelled_count
    );
  END IF;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 1.2 CANC — apply_due_enrollment_cancellations (idempotente, pg_cron + app-open)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_due_enrollment_cancellations(p_school uuid DEFAULT NULL::uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  is_system_caller boolean := (
    auth.role() = 'service_role'
    OR (auth.uid() IS NULL AND session_user IN ('postgres', 'supabase_admin'))
  );
  r record;
  v_sid uuid;
  v_count integer := 0;
BEGIN
  IF NOT is_system_caller THEN
    IF auth.uid() IS NULL OR p_school IS NULL OR NOT public.is_school_admin(p_school) THEN
      RAISE EXCEPTION 'Apenas administradores podem concluir cancelamentos agendados';
    END IF;
  END IF;

  PERFORM set_config('campanella.allow_addendum', '1', true);

  FOR r IN
    SELECT e.id AS enrollment_id,
           e.school_id,
           e.student_id,
           e.student2_id,
           e.cancellation_effective_date,
           e.closure_reason,
           c.id AS contract_id
      FROM public.enrollments e
      LEFT JOIN public.contracts c ON c.enrollment_id = e.id AND c.school_id = e.school_id
     WHERE (p_school IS NULL OR e.school_id = p_school)
       AND e.cancellation_notice_at IS NOT NULL
       AND e.cancellation_effective_date IS NOT NULL
       AND e.cancellation_effective_date < today_sp
       AND e.status IN ('active', 'scheduled', 'expired')
     ORDER BY e.cancellation_effective_date ASC, e.id ASC
     FOR UPDATE OF e SKIP LOCKED
  LOOP
    UPDATE public.enrollments
       SET status = 'cancelled',
           closed_at = coalesce(closed_at, r.cancellation_effective_date::timestamptz, now()),
           updated_at = now()
     WHERE id = r.enrollment_id AND school_id = r.school_id;

    IF r.contract_id IS NOT NULL THEN
      UPDATE public.contracts
         SET status = 'closed',
             closed_at = coalesce(closed_at, r.cancellation_effective_date::timestamptz, now()),
             closure_reason = coalesce(closure_reason, r.closure_reason),
             audit = (coalesce(audit, '{}'::jsonb) - 'cancellation_notice')
                     || jsonb_build_object(
                          'closure',
                          coalesce(audit->'scheduled_cancellation', '{}'::jsonb) || jsonb_build_object(
                            'type', 'cancelled',
                            'effective_date', r.cancellation_effective_date,
                            'completed_at', now(),
                            'completed_automatically', true
                          )
                        )
       WHERE id = r.contract_id AND school_id = r.school_id AND status = 'signed';
    END IF;

    UPDATE public.calendar_lessons
       SET status = 'cancelled',
           scheduled_date = NULL,
           start_time = NULL,
           reservation_expires_at = NULL,
           updated_at = now()
     WHERE enrollment_id = r.enrollment_id
       AND school_id = r.school_id
       AND status IN ('reserved', 'scheduled', 'needs_reschedule')
       AND (scheduled_date IS NULL OR scheduled_date > r.cancellation_effective_date);

    PERFORM public._renumber_enrollment_lessons(r.school_id, r.enrollment_id);

    FOREACH v_sid IN ARRAY ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[r.student_id, r.student2_id]) AS x WHERE x IS NOT NULL) LOOP
      PERFORM public._sync_student_schedule_after_enrollment_change(r.school_id, v_sid);
    END LOOP;

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 1.3 CANC — update_scheduled_cancellation (alterar data ou desfazer)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_scheduled_cancellation(
  p_enrollment_id uuid,
  p_new_date date DEFAULT NULL::date
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  e public.enrollments%ROWTYPE;
  c public.contracts%ROWTYPE;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  old_eff date;
  v_lesson record;
  v_orig_date date;
  v_orig_time time;
  v_restored integer := 0;
  v_to_reschedule integer := 0;
  v_cancelled integer := 0;
BEGIN
  -- Aceita enrollment_id ou contract_id
  SELECT * INTO e FROM public.enrollments WHERE id = p_enrollment_id FOR UPDATE;
  IF NOT FOUND THEN
    SELECT enr.* INTO e
      FROM public.contracts ct
      JOIN public.enrollments enr ON enr.id = ct.enrollment_id
     WHERE ct.id = p_enrollment_id
     FOR UPDATE OF enr;
  END IF;
  IF NOT FOUND OR (auth.role() <> 'service_role' AND NOT public.is_school_admin(e.school_id)) THEN
    RAISE EXCEPTION 'Apenas administradores podem alterar ou desfazer cancelamento agendado';
  END IF;

  SELECT * INTO c
    FROM public.contracts
   WHERE enrollment_id = e.id AND school_id = e.school_id
   FOR UPDATE;

  IF e.status NOT IN ('active', 'scheduled', 'expired')
     OR e.cancellation_notice_at IS NULL
     OR e.cancellation_effective_date IS NULL THEN
    RAISE EXCEPTION 'Esta matricula nao possui cancelamento agendado ativo.';
  END IF;

  IF e.cancellation_effective_date < today_sp THEN
    PERFORM public.apply_due_enrollment_cancellations(e.school_id);
    RAISE EXCEPTION 'A data do cancelamento agendado ja passou e a matricula foi cancelada.';
  END IF;

  old_eff := e.cancellation_effective_date;
  PERFORM set_config('campanella.allow_addendum', '1', true);

  IF p_new_date IS NULL THEN
    -- Desfazer cancelamento agendado
    UPDATE public.enrollments
       SET cancellation_notice_at = NULL,
           cancellation_effective_date = NULL,
           closure_reason = NULL,
           updated_at = now()
     WHERE id = e.id AND school_id = e.school_id;

    IF c.id IS NOT NULL THEN
      UPDATE public.contracts
         SET closure_reason = NULL,
             audit = coalesce(audit, '{}'::jsonb) - 'scheduled_cancellation' - 'cancellation_notice'
       WHERE id = c.id AND school_id = e.school_id;
    END IF;

    -- Restaura apenas aulas canceladas pelo cancelamento agendado
    FOR v_lesson IN
      SELECT l.id, l.teacher_id, l.duration_minutes, l.original_date, l.original_time,
             h.old_date AS hist_date, h.old_time AS hist_time
        FROM public.calendar_lessons l
        JOIN LATERAL (
          SELECT ch.event, ch.old_date, ch.old_time
            FROM public.calendar_lesson_history ch
           WHERE ch.lesson_id = l.id
           ORDER BY ch.created_at DESC, ch.id DESC
           LIMIT 1
        ) h ON h.event = 'cancelamento_agendado'
       WHERE l.enrollment_id = e.id
         AND l.school_id = e.school_id
         AND l.status = 'cancelled'
       ORDER BY coalesce(h.old_date, l.original_date) ASC NULLS LAST,
                coalesce(h.old_time, l.original_time) ASC NULLS LAST
       FOR UPDATE OF l
    LOOP
      v_orig_date := coalesce(v_lesson.hist_date, v_lesson.original_date);
      v_orig_time := coalesce(v_lesson.hist_time, v_lesson.original_time);

      IF v_orig_date IS NOT NULL
         AND v_orig_date >= today_sp
         AND v_orig_time IS NOT NULL
         AND public.calendar_slot_available(e.school_id, v_lesson.teacher_id, v_orig_date, v_orig_time, v_lesson.duration_minutes, v_lesson.id) THEN
        UPDATE public.calendar_lessons
           SET status = 'scheduled',
               scheduled_date = v_orig_date,
               start_time = v_orig_time,
               updated_at = now()
         WHERE id = v_lesson.id;

        INSERT INTO public.calendar_lesson_history (
          school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note
        ) VALUES (
          e.school_id, v_lesson.id, auth.uid(), 'cancelamento_agendado_desfeito',
          NULL, NULL, v_orig_date, v_orig_time, 'Cancelamento agendado desfeito — aula restaurada'
        );
        v_restored := v_restored + 1;
      ELSE
        UPDATE public.calendar_lessons
           SET status = 'needs_reschedule',
               scheduled_date = NULL,
               start_time = NULL,
               updated_at = now()
         WHERE id = v_lesson.id;

        INSERT INTO public.calendar_lesson_history (
          school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note
        ) VALUES (
          e.school_id, v_lesson.id, auth.uid(), 'cancelamento_agendado_desfeito',
          v_orig_date, v_orig_time, NULL, NULL,
          'Cancelamento agendado desfeito — horario original ocupado ou passado (aula enviada para A reagendar)'
        );
        v_to_reschedule := v_to_reschedule + 1;
      END IF;
    END LOOP;

    PERFORM public._renumber_enrollment_lessons(e.school_id, e.id);

    RETURN jsonb_build_object(
      'action', 'undone',
      'enrollment_id', e.id,
      'contract_id', c.id,
      'restored_lessons', v_restored,
      'needs_reschedule_lessons', v_to_reschedule
    );
  END IF;

  IF p_new_date <= today_sp THEN
    RAISE EXCEPTION 'Para encerrar hoje ou numa data passada, use Encerrar matricula.';
  END IF;

  IF p_new_date = old_eff THEN
    RETURN jsonb_build_object(
      'action', 'unchanged',
      'enrollment_id', e.id,
      'contract_id', c.id,
      'effective_date', p_new_date
    );
  END IF;

  UPDATE public.enrollments
     SET cancellation_effective_date = p_new_date,
         updated_at = now()
   WHERE id = e.id AND school_id = e.school_id;

  IF c.id IS NOT NULL THEN
    UPDATE public.contracts
       SET audit = (coalesce(audit, '{}'::jsonb) - 'cancellation_notice')
                   || jsonb_build_object(
                        'scheduled_cancellation',
                        coalesce(audit->'scheduled_cancellation', '{}'::jsonb) || jsonb_build_object(
                          'type', 'cancelled',
                          'effective_date', p_new_date,
                          'updated_at', now(),
                          'updated_by', auth.uid()
                        )
                      )
     WHERE id = c.id AND school_id = e.school_id;
  END IF;

  IF p_new_date > old_eff THEN
    -- Adiou o cancelamento: restaura aulas canceladas pelo cancelamento agendado com data original <= p_new_date
    FOR v_lesson IN
      SELECT l.id, l.teacher_id, l.duration_minutes, l.original_date, l.original_time,
             h.old_date AS hist_date, h.old_time AS hist_time
        FROM public.calendar_lessons l
        JOIN LATERAL (
          SELECT ch.event, ch.old_date, ch.old_time
            FROM public.calendar_lesson_history ch
           WHERE ch.lesson_id = l.id
           ORDER BY ch.created_at DESC, ch.id DESC
           LIMIT 1
        ) h ON h.event = 'cancelamento_agendado'
       WHERE l.enrollment_id = e.id
         AND l.school_id = e.school_id
         AND l.status = 'cancelled'
         AND coalesce(h.old_date, l.original_date) <= p_new_date
       ORDER BY coalesce(h.old_date, l.original_date) ASC NULLS LAST,
                coalesce(h.old_time, l.original_time) ASC NULLS LAST
       FOR UPDATE OF l
    LOOP
      v_orig_date := coalesce(v_lesson.hist_date, v_lesson.original_date);
      v_orig_time := coalesce(v_lesson.hist_time, v_lesson.original_time);

      IF v_orig_date IS NOT NULL
         AND v_orig_date >= today_sp
         AND v_orig_time IS NOT NULL
         AND public.calendar_slot_available(e.school_id, v_lesson.teacher_id, v_orig_date, v_orig_time, v_lesson.duration_minutes, v_lesson.id) THEN
        UPDATE public.calendar_lessons
           SET status = 'scheduled',
               scheduled_date = v_orig_date,
               start_time = v_orig_time,
               updated_at = now()
         WHERE id = v_lesson.id;

        INSERT INTO public.calendar_lesson_history (
          school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note
        ) VALUES (
          e.school_id, v_lesson.id, auth.uid(), 'cancelamento_agendado_alterado',
          NULL, NULL, v_orig_date, v_orig_time,
          'Data do cancelamento agendado alterada para ' || to_char(p_new_date, 'DD/MM/YYYY') || ' — aula restaurada'
        );
        v_restored := v_restored + 1;
      ELSE
        UPDATE public.calendar_lessons
           SET status = 'needs_reschedule',
               scheduled_date = NULL,
               start_time = NULL,
               updated_at = now()
         WHERE id = v_lesson.id;

        INSERT INTO public.calendar_lesson_history (
          school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note
        ) VALUES (
          e.school_id, v_lesson.id, auth.uid(), 'cancelamento_agendado_alterado',
          v_orig_date, v_orig_time, NULL, NULL,
          'Data do cancelamento agendado alterada para ' || to_char(p_new_date, 'DD/MM/YYYY') || ' — horario original ocupado ou passado (aula enviada para A reagendar)'
        );
        v_to_reschedule := v_to_reschedule + 1;
      END IF;
    END LOOP;

    PERFORM public._renumber_enrollment_lessons(e.school_id, e.id);

    RETURN jsonb_build_object(
      'action', 'extended',
      'enrollment_id', e.id,
      'contract_id', c.id,
      'old_date', old_eff,
      'effective_date', p_new_date,
      'restored_lessons', v_restored,
      'needs_reschedule_lessons', v_to_reschedule
    );
  ELSE
    -- Antecipou o cancelamento (mas ainda futuro > hoje): cancela aulas abertas apos p_new_date
    FOR v_lesson IN
      SELECT l.id, l.scheduled_date, l.start_time
        FROM public.calendar_lessons l
       WHERE l.enrollment_id = e.id
         AND l.school_id = e.school_id
         AND l.status IN ('reserved', 'scheduled', 'needs_reschedule')
         AND l.scheduled_date > p_new_date
       ORDER BY l.scheduled_date ASC, l.start_time ASC
       FOR UPDATE OF l
    LOOP
      INSERT INTO public.calendar_lesson_history (
        school_id, lesson_id, actor_id, event, old_date, old_time, new_date, new_time, note
      ) VALUES (
        e.school_id, v_lesson.id, auth.uid(), 'cancelamento_agendado',
        v_lesson.scheduled_date, v_lesson.start_time, NULL, NULL,
        'Data do cancelamento agendado antecipada para ' || to_char(p_new_date, 'DD/MM/YYYY')
      );

      UPDATE public.calendar_lessons
         SET original_date = coalesce(original_date, v_lesson.scheduled_date),
             original_time = coalesce(original_time, v_lesson.start_time),
             status = 'cancelled',
             scheduled_date = NULL,
             start_time = NULL,
             reservation_expires_at = NULL,
             updated_at = now()
       WHERE id = v_lesson.id;

      v_cancelled := v_cancelled + 1;
    END LOOP;

    PERFORM public._renumber_enrollment_lessons(e.school_id, e.id);

    RETURN jsonb_build_object(
      'action', 'shortened',
      'enrollment_id', e.id,
      'contract_id', c.id,
      'old_date', old_eff,
      'effective_date', p_new_date,
      'cancelled_lessons', v_cancelled
    );
  END IF;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 1.4 CANC — trg_contracts_sync_enrollment_fn (1.5.e: remove copia de terms->cancellation_notice_at)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_contracts_sync_enrollment_fn()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_start date;
  v_end date;
  v_new_status text;
  v_cur_enr_status text;
  v_clear_scheduled boolean := false;
BEGIN
  IF NEW.enrollment_id IS NULL THEN RETURN NEW; END IF;

  SELECT status INTO v_cur_enr_status FROM public.enrollments WHERE id = NEW.enrollment_id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  v_start := NULLIF(NEW.terms->>'start_date', '')::date;
  v_end := NULLIF(NEW.terms->>'end_date', '')::date;

  -- Preserva 'cancelled' se a matricula ja foi explicitamente marcada como cancelada (ex.: close_enrollment)
  IF NEW.status = 'void' THEN
    v_new_status := 'cancelled';
  ELSIF NEW.status IN ('closed', 'superseded') AND v_cur_enr_status = 'cancelled' THEN
    v_new_status := 'cancelled';
  ELSE
    v_new_status := public.derive_enrollment_status(NEW.status, v_start, v_end, NEW.closure_reason);
  END IF;

  -- Se o contrato anterior foi substituido por rematricula antes do cancelamento agendado, limpa a pendencia
  IF NEW.status IN ('closed', 'superseded') AND v_new_status = 'closed' AND (NEW.status = 'superseded' OR NEW.closure_reason = 'rematricula_anterior') THEN
    v_clear_scheduled := true;
  END IF;

  UPDATE public.enrollments
     SET student_id = coalesce(NEW.student_id, student_id),
         student2_id = coalesce(NEW.student2_id, student2_id),
         status = v_new_status,
         closed_at = coalesce(NEW.closed_at, closed_at),
         closure_reason = coalesce(NEW.closure_reason, closure_reason),
         cancellation_notice_at = CASE WHEN v_clear_scheduled THEN NULL ELSE cancellation_notice_at END,
         updated_at = now()
   WHERE id = NEW.enrollment_id;

  RETURN NEW;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 1.5 CANC — _sync_student_schedule_after_enrollment_change (1.5.g: comentario + exclui e.status='cancelled')
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._sync_student_schedule_after_enrollment_change(p_school uuid, p_student_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_next public.enrollments%ROWTYPE;
  v_next_slots uuid[];
  v_next_days integer[];
  v_next_time time;
  v_has_open_lessons boolean := false;
BEGIN
  IF p_student_id IS NULL THEN RETURN; END IF;

  -- Se o aluno ainda tem matricula agendada, ativa, pendente ou expirada (encerrada por termino mantem horario), mantem/ressincroniza dela
  SELECT e.*
    INTO v_next
    FROM public.enrollments e
   WHERE e.school_id = p_school
     AND (e.student_id = p_student_id OR e.student2_id = p_student_id)
     AND e.status IN ('active', 'scheduled', 'pending', 'expired')
   ORDER BY CASE e.status WHEN 'active' THEN 0 WHEN 'scheduled' THEN 1 WHEN 'expired' THEN 2 ELSE 3 END,
            e.created_at DESC, e.id DESC
   LIMIT 1;

  IF NOT FOUND THEN
    -- Verifica se ainda ha aulas agendadas/a reagendar em matriculas nao canceladas (ex.: cancelamento agendado ou encerramento por termino)
    SELECT EXISTS (
      SELECT 1 FROM public.calendar_lessons l
      JOIN public.enrollments e ON e.id = l.enrollment_id
     WHERE l.school_id = p_school
       AND (e.student_id = p_student_id OR e.student2_id = p_student_id)
       AND e.status <> 'cancelled'
       AND l.status IN ('scheduled', 'reserved', 'needs_reschedule')
    ) INTO v_has_open_lessons;

    IF NOT v_has_open_lessons THEN
      UPDATE public.students
         SET calendar_teacher_id = NULL,
             calendar_slot_ids = '{}'::uuid[],
             current_schedule = NULL,
             current_weekly_days = NULL,
             current_lesson_time = NULL
       WHERE id = p_student_id AND school_id = p_school;
    END IF;
  ELSE
    SELECT coalesce(array_agg(sl.id ORDER BY sl.weekday, sl.start_time), '{}'::uuid[])
      INTO v_next_slots
      FROM public.calendar_slots sl
     WHERE sl.school_id = p_school
       AND sl.active
       AND sl.slot_date IS NULL
       AND sl.id IN (
         SELECT (jsonb_array_elements_text(coalesce(v_next.schedule_data->'calendar_v6'->'slot_ids', '[]'::jsonb)))::uuid
       );
    SELECT array_agg(elem::integer)
      INTO v_next_days
      FROM jsonb_array_elements_text(coalesce(v_next.schedule_data->'weekly_days', '[]'::jsonb)) AS elem
     WHERE elem ~ '^[0-6]$';
    v_next_time := NULLIF(v_next.schedule_data->>'lesson_time', '')::time;

    UPDATE public.students
       SET calendar_teacher_id = v_next.teacher_id,
           calendar_slot_ids = coalesce(v_next_slots, '{}'::uuid[]),
           current_schedule = CASE WHEN jsonb_typeof(v_next.schedule_data->'lesson_schedule') = 'array' THEN v_next.schedule_data->'lesson_schedule' ELSE NULL END,
           current_weekly_days = v_next_days,
           current_lesson_time = v_next_time
     WHERE id = p_student_id AND school_id = p_school;
  END IF;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 1.6 CANC — Leitura coerente (1.5.d + 1.5.f):
--   calendar_student_profile, calendar_overview, calendar_weekly_roster,
--   calendar_year_summary, student_portal_view
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.calendar_student_profile(p_school uuid, p_student uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  admin_ok boolean;
  own_teacher uuid;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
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
        'enrollment_status', CASE
          WHEN e.status IN ('active', 'scheduled', 'expired')
               AND e.cancellation_notice_at IS NOT NULL
               AND e.cancellation_effective_date IS NOT NULL
               AND e.cancellation_effective_date < today_sp THEN 'cancelled'
          ELSE coalesce(e.status, public.derive_enrollment_status(c.status, NULLIF(c.terms->>'start_date','')::date, NULLIF(c.terms->>'end_date','')::date, c.closure_reason))
        END,
        'scheduled_cancellation_date', CASE
          WHEN e.status IN ('active', 'scheduled', 'expired')
               AND e.cancellation_notice_at IS NOT NULL
               AND e.cancellation_effective_date IS NOT NULL
               AND e.cancellation_effective_date >= today_sp THEN e.cancellation_effective_date
          ELSE NULL
        END,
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
          FROM public.calendar_lessons l
          WHERE l.contract_id = c.id
            AND l.school_id = p_school
            AND c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual')
            AND NOT (
              l.status IN ('scheduled', 'reserved', 'needs_reschedule')
              AND e.cancellation_notice_at IS NOT NULL
              AND e.cancellation_effective_date IS NOT NULL
              AND (
                (e.cancellation_effective_date < today_sp AND (l.scheduled_date IS NULL OR l.scheduled_date > e.cancellation_effective_date))
                OR (l.scheduled_date > e.cancellation_effective_date)
              )
            )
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

CREATE OR REPLACE FUNCTION public.calendar_overview(p_school uuid, p_from date, p_to date, p_teacher uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  own_teacher uuid;
  isadmin boolean;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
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
        AND NOT (
          l.status IN ('scheduled', 'reserved', 'needs_reschedule')
          AND e.cancellation_notice_at IS NOT NULL
          AND e.cancellation_effective_date IS NOT NULL
          AND (
            (e.cancellation_effective_date < today_sp AND (l.scheduled_date IS NULL OR l.scheduled_date > e.cancellation_effective_date))
            OR (l.scheduled_date > e.cancellation_effective_date)
          )
        )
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
        'scheduled_cancellation_date', CASE
          WHEN e.status IN ('active', 'scheduled', 'expired')
               AND e.cancellation_notice_at IS NOT NULL
               AND e.cancellation_effective_date IS NOT NULL
               AND e.cancellation_effective_date >= today_sp THEN e.cancellation_effective_date
          ELSE NULL
        END,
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
        AND NOT (
          e.status IN ('active', 'scheduled', 'expired')
          AND e.cancellation_notice_at IS NOT NULL
          AND e.cancellation_effective_date IS NOT NULL
          AND e.cancellation_effective_date < today_sp
        )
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

CREATE OR REPLACE FUNCTION public.calendar_weekly_roster(p_school uuid, p_teacher uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  isadmin boolean;
  own_teacher uuid;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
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
    LEFT JOIN public.enrollments e ON e.id = c.enrollment_id
    LEFT JOIN public.students st ON st.id = c.student_id AND st.school_id = l.school_id
    LEFT JOIN public.leads ld ON ld.id = c.lead_id AND ld.school_id = l.school_id
    WHERE l.school_id = p_school
      AND (isadmin OR l.teacher_id = own_teacher)
      AND (p_teacher IS NULL OR l.teacher_id = p_teacher)
      AND l.status IN ('scheduled','reserved')
      AND (l.status <> 'reserved' OR l.reservation_expires_at > now())
      AND l.scheduled_date >= today_sp
      AND l.manual_override = false
      AND c.status = 'signed'
      AND NOT (
        e.cancellation_notice_at IS NOT NULL
        AND e.cancellation_effective_date IS NOT NULL
        AND (e.cancellation_effective_date < today_sp OR l.scheduled_date > e.cancellation_effective_date)
      )
    ORDER BY s.id,c.id,l.scheduled_date
  ) r;

  RETURN roster;
END;
$function$;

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
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_outcome jsonb;
BEGIN
  -- 1. Validacao de licenca da escola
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

  -- 4. Agregacao diaria otimizada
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
    LEFT JOIN public.enrollments e ON e.id = c.enrollment_id
    WHERE l.school_id = p_school
      AND c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual')
      AND NOT (
        l.status IN ('scheduled', 'reserved', 'needs_reschedule')
        AND e.cancellation_notice_at IS NOT NULL
        AND e.cancellation_effective_date IS NOT NULL
        AND (
          (e.cancellation_effective_date < v_today AND (l.scheduled_date IS NULL OR l.scheduled_date > e.cancellation_effective_date))
          OR (l.scheduled_date > e.cancellation_effective_date)
        )
      )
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
       AND c.status = 'signed'
       AND NOT (
         e.cancellation_notice_at IS NOT NULL
         AND e.cancellation_effective_date IS NOT NULL
         AND e.cancellation_effective_date < v_today
       );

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
      LEFT JOIN public.enrollments e ON e.id = c.enrollment_id
      WHERE l.school_id = v_link.school_id
        AND (c.student_id = v_link.student_id OR c.student2_id = v_link.student_id)
        AND c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual')
        AND l.status <> 'cancelled'
        AND NOT (
          l.status IN ('scheduled', 'reserved', 'needs_reschedule')
          AND e.cancellation_notice_at IS NOT NULL
          AND e.cancellation_effective_date IS NOT NULL
          AND (
            (e.cancellation_effective_date < v_today AND (l.scheduled_date IS NULL OR l.scheduled_date > e.cancellation_effective_date))
            OR (l.scheduled_date > e.cancellation_effective_date)
          )
        )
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

-- ----------------------------------------------------------------------------
-- 1.7 CANC — Bloqueio de acoes conflitantes durante cancelamento agendado (1.3.g):
--   adjust_ongoing_enrollment, calendar_adjust_ongoing_balance,
--   calendar_update_student_schedule, calendar_reschedule,
--   calendar_skip_lesson, calendar_create_student_pause
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.adjust_ongoing_enrollment(p_contract_id uuid, p_data jsonb, p_reason text, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c record;
  v_sched_cancel date;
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

  -- CANC 1.3.g: bloqueia ajuste de saldo se houver cancelamento agendado ativo
  SELECT e.cancellation_effective_date INTO v_sched_cancel
    FROM public.enrollments e
   WHERE e.id = c.enrollment_id
     AND e.school_id = c.school_id
     AND e.status IN ('active', 'scheduled', 'expired')
     AND e.cancellation_notice_at IS NOT NULL
     AND e.cancellation_effective_date IS NOT NULL
     AND e.cancellation_effective_date >= today_date;
  IF v_sched_cancel IS NOT NULL THEN
    RAISE EXCEPTION 'Esta matrícula tem cancelamento agendado para %. Altere ou desfaça o cancelamento agendado antes.', to_char(v_sched_cancel, 'DD/MM/YYYY');
  END IF;

  old_ongoing := coalesce(c.terms->'ongoing', '{}'::jsonb);

  new_remaining := (p_data->>'remaining_lessons')::integer;
  IF new_remaining IS NULL OR new_remaining < 0 OR new_remaining > 500 THEN
    RAISE EXCEPTION 'Saldo de aulas inválido (0 a 500)';
  END IF;

  new_done_before := coalesce((p_data->>'lessons_done_before')::integer, (old_ongoing->>'lessons_done_before')::integer, 0);
  new_source := coalesce(p_data->>'remaining_source', old_ongoing->>'remaining_source', 'school');
  new_policy := coalesce(nullif(p_data->>'overflow_policy', ''), nullif(old_ongoing->>'overflow_policy', ''), 'to_reschedule');
  new_makeup_days := NULL;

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

CREATE OR REPLACE FUNCTION public.calendar_adjust_ongoing_balance(p_contract_id uuid, p_data jsonb, p_reason text, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  v_sched_cancel date;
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

  -- CANC 1.3.g: bloqueia ajuste de saldo se houver cancelamento agendado ativo
  SELECT e.cancellation_effective_date INTO v_sched_cancel
    FROM public.enrollments e
   WHERE e.id = c.enrollment_id
     AND e.school_id = c.school_id
     AND e.status IN ('active', 'scheduled', 'expired')
     AND e.cancellation_notice_at IS NOT NULL
     AND e.cancellation_effective_date IS NOT NULL
     AND e.cancellation_effective_date >= today_date;
  IF v_sched_cancel IS NOT NULL THEN
    RAISE EXCEPTION 'Esta matrícula tem cancelamento agendado para %. Altere ou desfaça o cancelamento agendado antes.', to_char(v_sched_cancel, 'DD/MM/YYYY');
  END IF;

  old_ongoing := coalesce(c.terms->'ongoing', '{}'::jsonb);

  new_remaining := (p_data->>'remaining_lessons')::integer;
  IF new_remaining IS NULL OR new_remaining < 0 OR new_remaining > 500 THEN
    RAISE EXCEPTION 'Saldo de aulas inválido (0 a 500)';
  END IF;

  new_done_before := coalesce((p_data->>'lessons_done_before')::integer, (old_ongoing->>'lessons_done_before')::integer, 0);
  new_source := coalesce(p_data->>'remaining_source', old_ongoing->>'remaining_source', 'school');
  new_policy := coalesce(nullif(p_data->>'overflow_policy', ''), nullif(old_ongoing->>'overflow_policy', ''), 'to_reschedule');
  new_makeup_days := NULL;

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

CREATE OR REPLACE FUNCTION public.calendar_update_student_schedule(p_school uuid, p_student uuid, p_teacher uuid, p_slots uuid[], p_from_date date DEFAULT NULL::date, p_until_date date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  student_row public.students%ROWTYPE;
  v_sched_cancel date;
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

  -- CANC 1.3.g: bloqueia alteracao de professor/horario se houver cancelamento agendado ativo
  SELECT e.cancellation_effective_date INTO v_sched_cancel
    FROM public.enrollments e
   WHERE e.school_id = p_school
     AND (e.student_id = p_student OR e.student2_id = p_student)
     AND e.status IN ('active', 'scheduled', 'expired')
     AND e.cancellation_notice_at IS NOT NULL
     AND e.cancellation_effective_date IS NOT NULL
     AND e.cancellation_effective_date >= current_day
   ORDER BY e.cancellation_effective_date ASC
   LIMIT 1;
  IF v_sched_cancel IS NOT NULL THEN
    RAISE EXCEPTION 'Esta matrícula tem cancelamento agendado para %. Altere ou desfaça o cancelamento agendado antes.', to_char(v_sched_cancel, 'DD/MM/YYYY');
  END IF;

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

    -- M23: Alterar horarios / transferir professor grava na MATRICULA (public.enrollments), nunca no contrato assinado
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
$function$;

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
  v_sched_cancel date;
BEGIN
 SELECT * INTO l FROM public.calendar_lessons WHERE id=p_lesson FOR UPDATE;
 IF NOT FOUND OR NOT public.calendar_can_manage(l.school_id,l.teacher_id) THEN RAISE EXCEPTION 'Aula indisponivel'; END IF;
 IF l.status NOT IN ('scheduled','needs_reschedule','reserved') THEN RAISE EXCEPTION 'Esta aula ja foi concluida ou cancelada'; END IF;
 SELECT status INTO contract_status FROM public.contracts WHERE id=l.contract_id AND school_id=l.school_id;
 IF contract_status NOT IN ('signed','draft','sent','pre_enrolled','ready_manual') THEN RAISE EXCEPTION 'Contrato encerrado'; END IF;
 IF contract_status<>'signed' AND NOT public.is_school_admin(l.school_id) THEN RAISE EXCEPTION 'Pre-reservas so podem ser alteradas pela administracao'; END IF;
 IF p_date<(now() AT TIME ZONE 'America/Sao_Paulo')::date THEN RAISE EXCEPTION 'Escolha uma data atual ou futura'; END IF;

 -- CANC 1.3.g: bloqueia reagendar para depois da data do cancelamento agendado (ate a data pode!)
 SELECT e.cancellation_effective_date INTO v_sched_cancel
   FROM public.enrollments e
  WHERE e.id = l.enrollment_id
    AND e.school_id = l.school_id
    AND e.status IN ('active', 'scheduled', 'expired')
    AND e.cancellation_notice_at IS NOT NULL
    AND e.cancellation_effective_date IS NOT NULL;
 IF v_sched_cancel IS NOT NULL AND p_date > v_sched_cancel THEN
   RAISE EXCEPTION 'Esta matrícula tem cancelamento agendado para %. Altere ou desfaça o cancelamento agendado antes.', to_char(v_sched_cancel, 'DD/MM/YYYY');
 END IF;

 PERFORM pg_advisory_xact_lock(hashtextextended(l.school_id::text,101));
 PERFORM pg_advisory_xact_lock(hashtextextended(l.teacher_id::text,0));
 PERFORM public.calendar_expire_reservations(l.teacher_id);

 -- Localiza a duracao do slot na grade do professor se houver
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
END $function$;

CREATE OR REPLACE FUNCTION public.calendar_skip_lesson(p_lesson uuid, p_note text DEFAULT NULL::text, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  l public.calendar_lessons%ROWTYPE;
  c public.contracts%ROWTYPE;
  v_sched_cancel date;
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

  -- CANC 1.3.g: bloqueia empurrar aula para depois da data do cancelamento agendado
  SELECT e.cancellation_effective_date INTO v_sched_cancel
    FROM public.enrollments e
   WHERE e.id = l.enrollment_id
     AND e.school_id = l.school_id
     AND e.status IN ('active', 'scheduled', 'expired')
     AND e.cancellation_notice_at IS NOT NULL
     AND e.cancellation_effective_date IS NOT NULL;
  IF v_sched_cancel IS NOT NULL AND new_date > v_sched_cancel THEN
    RAISE EXCEPTION 'Esta matrícula tem cancelamento agendado para %. Altere ou desfaça o cancelamento agendado antes.', to_char(v_sched_cancel, 'DD/MM/YYYY');
  END IF;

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
END $function$;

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
  v_sched_cancel date;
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

  SELECT e.cancellation_effective_date INTO v_sched_cancel
    FROM public.enrollments e
   WHERE e.id = c.enrollment_id
     AND e.school_id = p_school
     AND e.status IN ('active', 'scheduled', 'expired')
     AND e.cancellation_notice_at IS NOT NULL
     AND e.cancellation_effective_date IS NOT NULL
     AND e.cancellation_effective_date >= today_sp;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_school::text, 101));
  IF t_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(t_id::text, 0));
  END IF;

  -- 1. Identificar os horarios semanais habituais do aluno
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

  -- 3. Processar APENAS aulas FUTURAS (scheduled_date >= hoje em America/Sao_Paulo) dentro do periodo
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
      -- Pacote fechado, modo push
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

      -- CANC 1.3.g: pausa em modo push nao pode empurrar aula para depois do cancelamento agendado
      IF v_sched_cancel IS NOT NULL AND new_row IS NOT NULL AND (new_row->>'date')::date > v_sched_cancel THEN
        RAISE EXCEPTION 'Esta matrícula tem cancelamento agendado para %. Altere ou desfaça o cancelamento agendado antes.', to_char(v_sched_cancel, 'DD/MM/YYYY');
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
$function$;

-- ----------------------------------------------------------------------------
-- 1.8 CANC — Agendamento diario no pg_cron (03:05 UTC = 00:05 BRT), idempotente
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_job_id bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    FOR v_job_id IN
      SELECT jobid FROM cron.job WHERE jobname = 'campanella-concluir-cancelamentos'
    LOOP
      PERFORM cron.unschedule(v_job_id);
    END LOOP;
    PERFORM cron.schedule(
      'campanella-concluir-cancelamentos',
      '5 3 * * *',
      'SELECT public.apply_due_enrollment_cancellations();'
    );
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. DUO — Corrige ambiguidade student2_id (e demais variaveis) em onboarding_prepare_duo_enrollment
-- ----------------------------------------------------------------------------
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
  SELECT * INTO st1 FROM public.students WHERE school_id=p_school AND id=fn_onb_duo.student1_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Aluno 1 nao identificado nesta escola';END IF;

  SELECT * INTO st2 FROM public.students WHERE school_id=p_school AND id=fn_onb_duo.student2_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Aluno 2 nao identificado nesta escola';END IF;

  -- Validar professor e pacote
  SELECT * INTO prof FROM public.teachers WHERE school_id=p_school AND id=fn_onb_duo.teacher_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Professor inexistente ou inativo nesta escola';END IF;

  SELECT * INTO pkg FROM public.packages WHERE school_id=p_school AND id=fn_onb_duo.package_id AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pacote inexistente ou inativo nesta escola';END IF;

  -- Se solicitado fechar anteriores, encerra contratos ativos existentes
  IF close_prior THEN
    PERFORM public.close_prior_student_contracts(p_school, ARRAY[fn_onb_duo.student1_id, fn_onb_duo.student2_id], 'Migrado para turma em dupla');
  ELSE
    IF EXISTS(SELECT 1 FROM public.contracts c WHERE c.school_id=p_school AND (c.student_id=fn_onb_duo.student1_id OR c.student2_id=fn_onb_duo.student1_id) AND c.status NOT IN ('void','closed','superseded')) THEN
      RAISE EXCEPTION 'Aluno 1 (%) ja possui contrato ativo. Habilite encerrar_anteriores para migrar para dupla.', st1.full_name;
    END IF;
    IF EXISTS(SELECT 1 FROM public.contracts c WHERE c.school_id=p_school AND (c.student_id=fn_onb_duo.student2_id OR c.student2_id=fn_onb_duo.student2_id) AND c.status NOT IN ('void','closed','superseded')) THEN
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
   SELECT * INTO model FROM public.contract_types WHERE school_id=p_school AND id=fn_onb_duo.model_id AND active;
   IF NOT FOUND OR model.template_html IS NULL OR btrim(model.template_html)='' THEN
    RAISE EXCEPTION 'Selecione um modelo DOCX de dupla ativo e validado'; END IF;
   IF model.kind <> 'dupla' THEN
    RAISE EXCEPTION 'O modelo selecionado precisa ser da modalidade dupla'; END IF;
   model_html:=model.template_html;
   model_version:='custom-'||model.id::text||'-'||model.updated_at::text;
   contract_status:='pre_enrolled';
   audit_info:=jsonb_build_object('method','onboarding_duo_csv','signature','pending','imported_by',auth.uid());
  END IF;

  -- Validar horarios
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
  PERFORM pg_advisory_xact_lock(hashtextextended(fn_onb_duo.teacher_id::text,0));
  PERFORM public.calendar_expire_reservations(fn_onb_duo.teacher_id);

  IF is_ongoing THEN
    contracted_lessons_val := coalesce((p_data->>'aulas_contratadas')::integer, pkg.lessons_count);
    remaining_lessons_val := nullif(p_data->>'aulas_restantes', '')::integer;

    IF remaining_lessons_val IS NULL THEN
      SELECT (e->>'estimate')::integer INTO remaining_lessons_val
      FROM public.calendar_estimate_remaining(p_school, fn_onb_duo.teacher_id, slot_list, freq, pstart, cutover_date, contracted_lessons_val) e;
    END IF;

    done_before_val := coalesce((p_data->>'aulas_realizadas_antes')::integer, greatest(0, contracted_lessons_val - coalesce(remaining_lessons_val, 0)));
    overflow_policy_val := CASE WHEN lower(coalesce(p_data->>'destino_excedentes', '')) = 'schedule_after_end' THEN 'schedule_after_end' ELSE 'to_reschedule' END;
    makeup_days_val := NULL;

    IF is_recurrence THEN
      projection := public.calendar_preview(p_school, fn_onb_duo.teacher_id, cutover_date, NULL, slot_list, pend_date, 'recurrence');
      nlessons := (projection->>'total')::integer;
    ELSE
      projection := public.calendar_preview(p_school, fn_onb_duo.teacher_id, cutover_date, remaining_lessons_val, slot_list, pend_date, 'ongoing');
      nlessons := contracted_lessons_val;
    END IF;
  ELSE
    IF is_recurrence THEN
     pend_date:=(p_data->>'data_termino')::date;
     IF pend_date IS NULL OR pend_date<pstart THEN
      RAISE EXCEPTION 'Data de termino invalida para matricula por recorrencia';
     END IF;
     projection:=public.calendar_preview(p_school,fn_onb_duo.teacher_id,pstart,NULL,slot_list,pend_date,'recurrence');
     nlessons:=(projection->>'total')::integer;
     mode_text:='recurrence';
    ELSE
     nlessons:=pkg.lessons_count;
     projection:=public.calendar_preview(p_school,fn_onb_duo.teacher_id,pstart,nlessons,slot_list,NULL,'package');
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
    'teacher_id',fn_onb_duo.teacher_id,'teacher_name',prof.name,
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
   UPDATE public.students SET lead_id=led WHERE id=fn_onb_duo.student1_id AND school_id=p_school;
  END IF;

  SELECT id INTO inter FROM public.interviews WHERE school_id=p_school AND lead_id=led;
  IF inter IS NULL THEN
   INSERT INTO public.interviews(school_id,lead_id,package_id,interviewer_id,teacher_id,course,lessons_count,
    weekly_frequency,calendar_slot_ids,weekly_days,lesson_time,lesson_schedule,start_date,end_date,
    total_amount,total_extenso,installments,installment_amount,first_installment_amount,first_due_date,payment_method)
   VALUES(p_school,led,pkg.id,auth.uid(),fn_onb_duo.teacher_id,terms->>'course',nlessons,freq,slot_list,day_ids,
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
     p_school, led, fn_onb_duo.student1_id, fn_onb_duo.student2_id, inter,
     'dupla', contract_status, terms, fn_onb_duo.model_id,
     model_html, model_version, owner, snapshot,
     auth.uid(), audit_info, signer_idx,
     CASE WHEN is_ongoing THEN 'ongoing' ELSE 'new' END,
     CASE WHEN is_ongoing THEN cutover_date ELSE NULL END,
     CASE WHEN is_ongoing THEN now() ELSE NULL END
  )
  RETURNING id INTO contract_id;

  RETURN jsonb_build_object(
    'contrato_id', contract_id,
    'aluno_1_id', fn_onb_duo.student1_id,
    'aluno_2_id', fn_onb_duo.student2_id,
    'aulas', nlessons,
    'primeira_aula', projection->'lessons'->0->>'date',
    'ultima_aula', projection->>'end_date',
    'estado', contract_status,
    'excedentes', coalesce(projection->>'overflow_count', '0')
  );
END;
$function$;

-- ----------------------------------------------------------------------------
-- 3. PERM — Remocao das 8 sobrecargas legadas (3.1 a-h)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.issue_license_key(text, text, text, text, text, integer, date);
DROP FUNCTION IF EXISTS public.issue_school_renewal_key(uuid, text, text, integer, date);
DROP FUNCTION IF EXISTS public.manage_school_license(uuid, text, integer, date, text);
DROP FUNCTION IF EXISTS public.update_school_details(uuid, text, text, text, text);
DROP FUNCTION IF EXISTS public.schedule_school_deletion(uuid);
DROP FUNCTION IF EXISTS public.school_admin_revoke_invite(uuid);
DROP FUNCTION IF EXISTS public.school_admin_toggle_teacher(uuid, uuid, boolean);
DROP FUNCTION IF EXISTS public.transfer_school_admin(uuid, uuid);

-- ----------------------------------------------------------------------------
-- 3.2 PERM — Restringe cancel_school_deletion a Administrador Super ou Admin da Plataforma
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancel_school_deletion(p_school uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE deadline timestamptz; started timestamptz;
BEGIN
 IF NOT (public.is_school_super_admin(p_school) OR public.is_platform_admin()) THEN
  RAISE EXCEPTION 'Somente o Administrador Super (dono) da escola pode restaurar a escola';
 END IF;
 SELECT deletion_due_at,deletion_started_at INTO deadline,started FROM public.schools WHERE id=p_school FOR UPDATE;
 IF started IS NOT NULL OR deadline IS NULL OR deadline<=now() THEN RAISE EXCEPTION 'A exclusao nao pode mais ser cancelada'; END IF;
 UPDATE public.schools SET deletion_requested_at=NULL,deletion_due_at=NULL WHERE id=p_school;
 INSERT INTO public.license_events(school_id,action,actor_id)
 VALUES(p_school,'exclusao_cancelada',auth.uid());
END; $function$;

-- ----------------------------------------------------------------------------
-- 3.3 PERM — Protecao de colunas sensiveis em public.schools contra UPDATE direto de authenticated
--            (permite apenas renameSchoolForm via UPDATE(name); demais campos via RPCs SECURITY DEFINER)
-- ----------------------------------------------------------------------------
REVOKE UPDATE ON public.schools FROM authenticated;
GRANT UPDATE (name) ON public.schools TO authenticated;

-- ----------------------------------------------------------------------------
-- 3.4 PERM — Endurecimento explicito de proacl (REVOKE/GRANT) em todas as funcoes
--            de licenca, exclusao, administradores e novas/alteradas da v8.11.0
-- ----------------------------------------------------------------------------
-- Funcoes internas/exclusivas de service_role (bloqueadas para PUBLIC, anon e authenticated):
DO $$
BEGIN
  IF to_regprocedure('public.begin_school_purge(uuid)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.begin_school_purge(uuid) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.begin_school_purge(uuid) TO service_role';
  END IF;
  IF to_regprocedure('public.purge_school_permanently(uuid)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.purge_school_permanently(uuid) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.purge_school_permanently(uuid) TO service_role';
  END IF;
  IF to_regprocedure('public.remove_school_member(uuid, uuid)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.remove_school_member(uuid, uuid) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.remove_school_member(uuid, uuid) TO service_role';
  END IF;
  IF to_regprocedure('public.manage_school_member(uuid, text, text)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.manage_school_member(uuid, text, text) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.manage_school_member(uuid, text, text) TO service_role';
  END IF;
END
$$;

-- Unica funcao publica (anon) entre as de gestao de admins: preview de convite
DO $$
BEGIN
  IF to_regprocedure('public.school_admin_invite_preview(text)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.school_admin_invite_preview(text) FROM PUBLIC';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.school_admin_invite_preview(text) TO anon, authenticated, service_role';
  END IF;
END
$$;

-- Portal do aluno (mantem anon explicitamente)
REVOKE ALL ON FUNCTION public.student_portal_view(text, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.student_portal_view(text, date, date) TO anon, authenticated, service_role;

-- Demais funcoes de licenca, exclusao, administradores e dados da escola: apenas authenticated + service_role
DO $$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.accept_my_pending_invites()',
    'public.activate_school_license(text)',
    'public.cancel_school_deletion(uuid)',
    'public.create_school(text)',
    'public.issue_license_key(text, text, text, text, text, integer, date, text, integer, integer)',
    'public.issue_school_renewal_key(uuid, text, text, integer, date, text, integer, integer)',
    'public.manage_school_license(uuid, text, integer, date, text, text, integer, integer)',
    'public.redeem_school_renewal_key(uuid, text)',
    'public.revoke_license_key(uuid)',
    'public.revoke_school_renewal_key(uuid)',
    'public.schedule_school_deletion(uuid, text)',
    'public.school_admin_accept_invite(text)',
    'public.school_admin_create_invite(uuid, text, text, boolean)',
    'public.school_admin_list(uuid)',
    'public.school_admin_remove_member(uuid, uuid)',
    'public.school_admin_revoke_invite(uuid, uuid)',
    'public.school_admin_toggle_teacher(uuid, uuid, boolean, text)',
    'public.transfer_school_admin(uuid, text)',
    'public.update_school_details(uuid, text, text, text, text, text)'
  ]
  LOOP
    IF to_regprocedure(v_sig) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', v_sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', v_sig);
    END IF;
  END LOOP;
END
$$;

-- Funcoes CANC e DUO criadas/atualizadas nesta migration: apenas authenticated + service_role
REVOKE ALL ON FUNCTION public.close_enrollment(uuid, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_enrollment(uuid, text, date, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.apply_due_enrollment_cancellations(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_due_enrollment_cancellations(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.update_scheduled_cancellation(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_scheduled_cancellation(uuid, date) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_student_profile(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_student_profile(uuid, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_overview(uuid, date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_overview(uuid, date, date, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_weekly_roster(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_weekly_roster(uuid, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_year_summary(uuid, integer, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_year_summary(uuid, integer, uuid, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.adjust_ongoing_enrollment(uuid, jsonb, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_ongoing_enrollment(uuid, jsonb, text, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_adjust_ongoing_balance(uuid, jsonb, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_adjust_ongoing_balance(uuid, jsonb, text, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_update_student_schedule(uuid, uuid, uuid, uuid[], date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_update_student_schedule(uuid, uuid, uuid, uuid[], date, date) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_reschedule(uuid, date, time without time zone, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_reschedule(uuid, date, time without time zone, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_skip_lesson(uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_skip_lesson(uuid, text, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.calendar_create_student_pause(uuid, uuid, date, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_create_student_pause(uuid, uuid, date, date, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.onboarding_prepare_duo_enrollment(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.onboarding_prepare_duo_enrollment(uuid, jsonb) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public._sync_student_schedule_after_enrollment_change(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._sync_student_schedule_after_enrollment_change(uuid, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
