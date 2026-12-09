-- =============================================================================
-- Migration 56 — Campanella v8.10.0 — M23: Ciclo de vida da MATRÍCULA
-- (delete_enrollment_cascade, cancel_pending_enrollment, close_enrollment,
--  revogação de delete_contract_cascade/void_manual_contract, signing + perfil)
-- Idempotente (CREATE OR REPLACE + GRANT/REVOKE).
-- =============================================================================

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

  -- Se o aluno ainda tem matrícula agendada, ativa, pendente ou expirada (encerrada por término mantém horário), mantém/ressincroniza dela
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
    -- Verifica se ainda há aulas agendadas/a reagendar (ex.: aviso prévio ou encerramento por término)
    SELECT EXISTS (
      SELECT 1 FROM public.calendar_lessons l
      JOIN public.enrollments e ON e.id = l.enrollment_id
     WHERE l.school_id = p_school
       AND (e.student_id = p_student_id OR e.student2_id = p_student_id)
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
REVOKE ALL ON FUNCTION public._sync_student_schedule_after_enrollment_change(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._sync_student_schedule_after_enrollment_change(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.delete_enrollment_cascade(p_school uuid, p_enrollment_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  e public.enrollments%ROWTYPE;
  c public.contracts%ROWTYPE;
  v_student_ids uuid[];
  v_sid uuid;
BEGIN
  IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school)) THEN
    RAISE EXCEPTION 'Apenas administradores da escola podem excluir matriculas.';
  END IF;

  -- Aceita tanto enrollment_id quanto contract_id (fallback seguro) para resolver o par 1:1
  SELECT * INTO e FROM public.enrollments WHERE id = p_enrollment_id AND school_id = p_school FOR UPDATE;
  IF NOT FOUND THEN
    SELECT e2.* INTO e
      FROM public.contracts c2
      JOIN public.enrollments e2 ON e2.id = c2.enrollment_id
     WHERE c2.id = p_enrollment_id AND c2.school_id = p_school
     FOR UPDATE OF e2;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
  END IF;

  SELECT * INTO c FROM public.contracts WHERE enrollment_id = e.id AND school_id = p_school FOR UPDATE;

  v_student_ids := ARRAY(
    SELECT DISTINCT x FROM unnest(ARRAY[e.student_id, e.student2_id, c.student_id, c.student2_id]) AS x WHERE x IS NOT NULL
  );

  PERFORM set_config('campanella.allow_addendum', '1', true);

  -- Solta vínculos de rematrículas posteriores
  UPDATE public.enrollments SET previous_enrollment_id = NULL WHERE previous_enrollment_id = e.id AND school_id = p_school;
  IF c.id IS NOT NULL THEN
    UPDATE public.contracts SET previous_contract_id = NULL WHERE previous_contract_id = c.id AND school_id = p_school;
  END IF;

  -- Remove todos os dados ligados à matrícula e ao contrato
  DELETE FROM public.lesson_report_history
   WHERE report_id IN (
     SELECT r.id FROM public.lesson_reports r
      WHERE r.school_id = p_school AND (r.enrollment_id = e.id OR (c.id IS NOT NULL AND r.contract_id = c.id))
   );
  DELETE FROM public.lesson_reports
   WHERE school_id = p_school AND (enrollment_id = e.id OR (c.id IS NOT NULL AND contract_id = c.id));
  DELETE FROM public.calendar_lesson_history
   WHERE school_id = p_school AND lesson_id IN (
     SELECT l.id FROM public.calendar_lessons l
      WHERE l.school_id = p_school AND (l.enrollment_id = e.id OR (c.id IS NOT NULL AND l.contract_id = c.id))
   );
  DELETE FROM public.calendar_lessons
   WHERE school_id = p_school AND (enrollment_id = e.id OR (c.id IS NOT NULL AND contract_id = c.id));
  DELETE FROM public.calendar_student_pauses
   WHERE school_id = p_school AND (enrollment_id = e.id OR (c.id IS NOT NULL AND contract_id = c.id));
  DELETE FROM public.calendar_legacy_adoptions
   WHERE school_id = p_school AND (enrollment_id = e.id OR (c.id IS NOT NULL AND contract_id = c.id));
  IF c.id IS NOT NULL THEN
    DELETE FROM public.external_signatures WHERE contract_id = c.id;
    DELETE FROM public.contracts WHERE id = c.id AND school_id = p_school;
  END IF;
  DELETE FROM public.enrollments WHERE id = e.id AND school_id = p_school;

  FOREACH v_sid IN ARRAY v_student_ids LOOP
    PERFORM public._sync_student_schedule_after_enrollment_change(p_school, v_sid);
  END LOOP;

  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.delete_enrollment_cascade(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_enrollment_cascade(uuid, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delete_contract_cascade(p_school uuid, p_contract_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_enr_id uuid;
BEGIN
  IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school)) THEN
    RAISE EXCEPTION 'Use delete_enrollment_cascade para excluir a matricula.';
  END IF;
  SELECT enrollment_id INTO v_enr_id FROM public.contracts WHERE id = p_contract_id AND school_id = p_school;
  IF v_enr_id IS NULL THEN RETURN false; END IF;
  RETURN public.delete_enrollment_cascade(p_school, v_enr_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.delete_contract_cascade(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_contract_cascade(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.cancel_pending_enrollment(p_school uuid, p_enrollment_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  e public.enrollments%ROWTYPE;
  c public.contracts%ROWTYPE;
  v_student_ids uuid[];
  v_sid uuid;
BEGIN
  IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school)) THEN
    RAISE EXCEPTION 'Matricula indisponivel';
  END IF;

  SELECT * INTO e FROM public.enrollments WHERE id = p_enrollment_id AND school_id = p_school FOR UPDATE;
  IF NOT FOUND THEN
    SELECT e2.* INTO e
      FROM public.contracts c2 JOIN public.enrollments e2 ON e2.id = c2.enrollment_id
     WHERE c2.id = p_enrollment_id AND c2.school_id = p_school
     FOR UPDATE OF e2;
    IF NOT FOUND THEN RAISE EXCEPTION 'Matricula nao encontrada'; END IF;
  END IF;

  SELECT * INTO c FROM public.contracts WHERE enrollment_id = e.id AND school_id = p_school FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Contrato da matricula nao encontrado'; END IF;
  IF EXISTS(SELECT 1 FROM public.external_signatures WHERE contract_id = c.id) THEN
    RAISE EXCEPTION 'Matricula vinculada a assinatura externa';
  END IF;
  IF c.status NOT IN ('draft', 'sent', 'pre_enrolled', 'ready_manual') THEN
    RAISE EXCEPTION 'Matricula ja assinada nao pode ser cancelada por este fluxo. Use Encerrar/Cancelar matricula.';
  END IF;

  PERFORM set_config('campanella.allow_addendum', '1', true);

  UPDATE public.enrollments
     SET status = 'cancelled',
         closed_at = now(),
         closure_reason = 'cancelada_antes_assinatura',
         updated_at = now()
   WHERE id = e.id AND school_id = p_school;

  UPDATE public.contracts
     SET status = 'void',
         token_hash = NULL,
         token_expires_at = NULL,
         updated_at = now()
   WHERE id = c.id AND school_id = p_school;

  v_student_ids := ARRAY(
    SELECT DISTINCT x FROM unnest(ARRAY[e.student_id, e.student2_id, c.student_id, c.student2_id]) AS x WHERE x IS NOT NULL
  );
  FOREACH v_sid IN ARRAY v_student_ids LOOP
    PERFORM public._sync_student_schedule_after_enrollment_change(p_school, v_sid);
  END LOOP;

  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.cancel_pending_enrollment(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_pending_enrollment(uuid, uuid) TO authenticated, service_role;

-- Revoga GRANT de void_manual_contract para impedir cancelamento isolado de contrato
REVOKE ALL ON FUNCTION public.void_manual_contract(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.void_manual_contract(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.close_enrollment(
  p_contract_id uuid,
  p_reason text DEFAULT 'manual'::text,
  p_closed_date date DEFAULT NULL::date,
  p_cancellation_fee numeric DEFAULT NULL::numeric,
  p_last_installment numeric DEFAULT NULL::numeric,
  p_keep_until_date boolean DEFAULT false,
  p_document_note text DEFAULT NULL::text
)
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
  IF NOT FOUND OR NOT public.is_school_member(c.school_id) THEN
    RAISE EXCEPTION 'Acesso negado';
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
$function$;
GRANT EXECUTE ON FUNCTION public.close_enrollment(uuid, text, date, numeric, numeric, boolean, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.close_enrollment(p_contract_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  PERFORM public.close_enrollment(p_contract_id, 'manual', NULL, NULL, NULL, false, NULL);
END;
$function$;
GRANT EXECUTE ON FUNCTION public.close_enrollment(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.close_enrollment(p_contract_id uuid, p_reason text, p_closed_date date DEFAULT NULL::date, p_keep_until_date date DEFAULT NULL::date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  effective_date date;
  keep_until date;
  cancelled_count integer := 0;
  is_natural_term_end boolean;
  v_sid uuid;
BEGIN
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id FOR UPDATE;
  IF NOT FOUND THEN
    SELECT * INTO c FROM public.contracts WHERE enrollment_id = p_contract_id FOR UPDATE;
  END IF;
  IF c.id IS NULL THEN RAISE EXCEPTION 'Matricula nao encontrada'; END IF;
  IF NOT public.is_school_admin(c.school_id) THEN RAISE EXCEPTION 'Acesso negado'; END IF;

  effective_date := coalesce(p_closed_date, (now() AT TIME ZONE 'America/Sao_Paulo')::date);
  keep_until := coalesce(p_keep_until_date, effective_date);
  is_natural_term_end := lower(coalesce(p_reason, '')) IN ('term_end', 'termino', 'fim_vigencia', 'rematricula_anterior');

  PERFORM set_config('campanella.allow_addendum', '1', true);

  UPDATE public.calendar_lessons
     SET status = 'cancelled', scheduled_date = NULL, start_time = NULL, reservation_expires_at = NULL, updated_at = now()
   WHERE enrollment_id = c.enrollment_id
     AND school_id = c.school_id
     AND status IN ('scheduled', 'reserved', 'needs_reschedule')
     AND (scheduled_date IS NULL OR scheduled_date > keep_until);

  GET DIAGNOSTICS cancelled_count = ROW_COUNT;

  UPDATE public.enrollments
     SET status = CASE WHEN is_natural_term_end THEN 'closed' ELSE 'cancelled' END,
         closed_at = now(),
         closure_reason = p_reason,
         cancellation_effective_date = keep_until,
         updated_at = now()
   WHERE id = c.enrollment_id AND school_id = c.school_id;

  UPDATE public.contracts
     SET status = 'closed',
         closed_at = now(),
         closure_reason = p_reason,
         updated_at = now()
   WHERE id = c.id;

  IF NOT is_natural_term_end THEN
    FOREACH v_sid IN ARRAY ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[c.student_id, c.student2_id]) AS x WHERE x IS NOT NULL) LOOP
      PERFORM public._sync_student_schedule_after_enrollment_change(c.school_id, v_sid);
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'contract_id', c.id,
    'enrollment_id', c.enrollment_id,
    'status', CASE WHEN is_natural_term_end THEN 'closed' ELSE 'cancelled' END,
    'cancelled_lessons', cancelled_count,
    'effective_date', effective_date,
    'keep_until', keep_until
  );
END;
$function$;
GRANT EXECUTE ON FUNCTION public.close_enrollment(uuid, text, date, date) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.confirm_manual_contract(p_contract_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  s jsonb;
  s1 jsonb;
  s2 jsonb;
  sid1 uuid;
  sid2 uuid;
  bdate1 date;
  bdate2 date;
  minor1 boolean;
  minor2 boolean;
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  start_dt date;
  close_immediately boolean := false;
BEGIN
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id FOR UPDATE;
  PERFORM set_config('campanella.allow_addendum', '1', true);
  IF NOT FOUND THEN RAISE EXCEPTION 'Contrato nao encontrado'; END IF;
  IF NOT public.is_school_admin(c.school_id) OR NOT public.has_active_school_license(c.school_id) THEN
    RAISE EXCEPTION 'Acesso negado a esta escola';
  END IF;
  IF c.status = 'signed' AND c.audit->>'method' = 'manual_registry' THEN RETURN false; END IF;
  IF c.status <> 'ready_manual' THEN RAISE EXCEPTION 'Gere o contrato antes de confirmar assinatura manual'; END IF;
  IF EXISTS (SELECT 1 FROM public.external_signatures WHERE contract_id = c.id) THEN
    RAISE EXCEPTION 'O contrato possui assinatura externa; consulte o registro original';
  END IF;

  s := c.student_snapshot;
  IF s IS NULL OR jsonb_typeof(s) <> 'object' THEN
    RAISE EXCEPTION 'Pre-matricula incompleta';
  END IF;

  start_dt := coalesce(NULLIF(c.terms->>'start_date', '')::date, today_sp);
  close_immediately := coalesce((c.terms->>'close_previous_immediately')::boolean, false);

  IF c.kind = 'dupla' THEN
    s1 := coalesce(s->'student1', s);
    s2 := s->'student2';
    IF s2 IS NULL OR jsonb_typeof(s2) <> 'object' THEN
      RAISE EXCEPTION 'Dados do 2º aluno da dupla incompletos';
    END IF;
    IF NULLIF(btrim(s1->>'full_name'), '') IS NULL OR NULLIF(btrim(s2->>'full_name'), '') IS NULL THEN
      RAISE EXCEPTION 'Nome completo de ambos os alunos e obrigatorio';
    END IF;

    -- Aluno 1
    sid1 := c.student_id;
    bdate1 := NULLIF(s1->>'birth_date', '')::date;
    IF bdate1 IS NOT NULL THEN
      minor1 := (bdate1 + interval '18 years')::date > today_sp;
    ELSE
      minor1 := coalesce((s1->>'is_minor')::boolean, NULLIF(btrim(s1->>'guardian_name'), '') IS NOT NULL, false);
    END IF;

    IF sid1 IS NOT NULL THEN
      UPDATE public.students SET
        full_name = coalesce(NULLIF(btrim(s1->>'full_name'), ''), full_name),
        cpf = coalesce(NULLIF(btrim(s1->>'cpf'), ''), cpf),
        email = coalesce(NULLIF(btrim(s1->>'email'), ''), email),
        birth_date = coalesce(bdate1, birth_date),
        phone = coalesce(NULLIF(btrim(s1->>'phone'), ''), phone),
        address = coalesce(NULLIF(btrim(s1->>'address'), ''), address),
        cep = coalesce(NULLIF(btrim(s1->>'cep'), ''), cep),
        is_minor = CASE WHEN bdate1 IS NOT NULL THEN minor1 ELSE coalesce((s1->>'is_minor')::boolean, is_minor, minor1) END,
        guardian_name = coalesce(NULLIF(btrim(s1->>'guardian_name'), ''), NULLIF(btrim(s->>'guardian_name'), ''), guardian_name),
        guardian_birth_date = coalesce(NULLIF(s1->>'guardian_birth_date', '')::date, NULLIF(s->>'guardian_birth_date', '')::date, guardian_birth_date),
        guardian_cpf = coalesce(NULLIF(btrim(s1->>'guardian_cpf'), ''), NULLIF(btrim(s->>'guardian_cpf'), ''), guardian_cpf),
        guardian_phone = coalesce(NULLIF(btrim(s1->>'guardian_phone'), ''), NULLIF(btrim(s->>'guardian_phone'), ''), guardian_phone),
        guardian_email = coalesce(NULLIF(btrim(s1->>'guardian_email'), ''), NULLIF(btrim(s->>'guardian_email'), ''), guardian_email),
        guardian_address = coalesce(NULLIF(btrim(s1->>'guardian_address'), ''), NULLIF(btrim(s->>'guardian_address'), ''), guardian_address),
        guardian_cep = coalesce(NULLIF(btrim(s1->>'guardian_cep'), ''), NULLIF(btrim(s->>'guardian_cep'), ''), guardian_cep)
      WHERE id = sid1 AND school_id = c.school_id;
    ELSE
      INSERT INTO public.students(
        school_id, lead_id, full_name, cpf, email, birth_date, phone, address, cep, is_minor,
        guardian_name, guardian_birth_date, guardian_cpf, guardian_phone, guardian_email, guardian_address, guardian_cep
      ) VALUES (
        c.school_id, c.lead_id, btrim(s1->>'full_name'), NULLIF(btrim(s1->>'cpf'), ''), NULLIF(btrim(s1->>'email'), ''), bdate1,
        NULLIF(btrim(s1->>'phone'), ''), NULLIF(btrim(s1->>'address'), ''), NULLIF(btrim(s1->>'cep'), ''), minor1,
        coalesce(NULLIF(btrim(s1->>'guardian_name'), ''), NULLIF(btrim(s->>'guardian_name'), '')),
        coalesce(NULLIF(s1->>'guardian_birth_date', '')::date, NULLIF(s->>'guardian_birth_date', '')::date),
        coalesce(NULLIF(btrim(s1->>'guardian_cpf'), ''), NULLIF(btrim(s->>'guardian_cpf'), '')),
        coalesce(NULLIF(btrim(s1->>'guardian_phone'), ''), NULLIF(btrim(s->>'guardian_phone'), '')),
        coalesce(NULLIF(btrim(s1->>'guardian_email'), ''), NULLIF(btrim(s->>'guardian_email'), '')),
        coalesce(NULLIF(btrim(s1->>'guardian_address'), ''), NULLIF(btrim(s->>'guardian_address'), '')),
        coalesce(NULLIF(btrim(s1->>'guardian_cep'), ''), NULLIF(btrim(s->>'guardian_cep'), ''))
      )
      ON CONFLICT (lead_id) DO UPDATE SET
        full_name = coalesce(excluded.full_name, public.students.full_name),
        cpf = coalesce(excluded.cpf, public.students.cpf),
        email = coalesce(excluded.email, public.students.email),
        birth_date = coalesce(excluded.birth_date, public.students.birth_date),
        phone = coalesce(excluded.phone, public.students.phone),
        address = coalesce(excluded.address, public.students.address),
        cep = coalesce(excluded.cep, public.students.cep),
        is_minor = coalesce(excluded.is_minor, public.students.is_minor),
        guardian_name = coalesce(excluded.guardian_name, public.students.guardian_name),
        guardian_birth_date = coalesce(excluded.guardian_birth_date, public.students.guardian_birth_date),
        guardian_cpf = coalesce(excluded.guardian_cpf, public.students.guardian_cpf),
        guardian_phone = coalesce(excluded.guardian_phone, public.students.guardian_phone),
        guardian_email = coalesce(excluded.guardian_email, public.students.guardian_email),
        guardian_address = coalesce(excluded.guardian_address, public.students.guardian_address),
        guardian_cep = coalesce(excluded.guardian_cep, public.students.guardian_cep)
      RETURNING id INTO sid1;
    END IF;

    -- Aluno 2
    sid2 := c.student2_id;
    bdate2 := NULLIF(s2->>'birth_date', '')::date;
    IF bdate2 IS NOT NULL THEN
      minor2 := (bdate2 + interval '18 years')::date > today_sp;
    ELSE
      minor2 := coalesce((s2->>'is_minor')::boolean, NULLIF(btrim(s2->>'guardian_name'), '') IS NOT NULL, false);
    END IF;

    IF sid2 IS NOT NULL THEN
      UPDATE public.students SET
        full_name = coalesce(NULLIF(btrim(s2->>'full_name'), ''), full_name),
        cpf = coalesce(NULLIF(btrim(s2->>'cpf'), ''), cpf),
        email = coalesce(NULLIF(btrim(s2->>'email'), ''), email),
        birth_date = coalesce(bdate2, birth_date),
        phone = coalesce(NULLIF(btrim(s2->>'phone'), ''), phone),
        address = coalesce(NULLIF(btrim(s2->>'address'), ''), address),
        cep = coalesce(NULLIF(btrim(s2->>'cep'), ''), cep),
        is_minor = CASE WHEN bdate2 IS NOT NULL THEN minor2 ELSE coalesce((s2->>'is_minor')::boolean, is_minor, minor2) END,
        guardian_name = coalesce(NULLIF(btrim(s2->>'guardian_name'), ''), NULLIF(btrim(s->>'guardian_name'), ''), guardian_name),
        guardian_birth_date = coalesce(NULLIF(s2->>'guardian_birth_date', '')::date, NULLIF(s->>'guardian_birth_date', '')::date, guardian_birth_date),
        guardian_cpf = coalesce(NULLIF(btrim(s2->>'guardian_cpf'), ''), NULLIF(btrim(s->>'guardian_cpf'), ''), guardian_cpf),
        guardian_phone = coalesce(NULLIF(btrim(s2->>'guardian_phone'), ''), NULLIF(btrim(s->>'guardian_phone'), ''), guardian_phone),
        guardian_email = coalesce(NULLIF(btrim(s2->>'guardian_email'), ''), NULLIF(btrim(s->>'guardian_email'), ''), guardian_email),
        guardian_address = coalesce(NULLIF(btrim(s2->>'guardian_address'), ''), NULLIF(btrim(s->>'guardian_address'), ''), guardian_address),
        guardian_cep = coalesce(NULLIF(btrim(s2->>'guardian_cep'), ''), NULLIF(btrim(s->>'guardian_cep'), ''), guardian_cep)
      WHERE id = sid2 AND school_id = c.school_id;
    ELSE
      INSERT INTO public.students(
        school_id, lead_id, full_name, cpf, email, birth_date, phone, address, cep, is_minor,
        guardian_name, guardian_birth_date, guardian_cpf, guardian_phone, guardian_email, guardian_address, guardian_cep
      ) VALUES (
        c.school_id, NULL, btrim(s2->>'full_name'), NULLIF(btrim(s2->>'cpf'), ''), NULLIF(btrim(s2->>'email'), ''), bdate2,
        NULLIF(btrim(s2->>'phone'), ''), NULLIF(btrim(s2->>'address'), ''), NULLIF(btrim(s2->>'cep'), ''), minor2,
        coalesce(NULLIF(btrim(s2->>'guardian_name'), ''), NULLIF(btrim(s->>'guardian_name'), '')),
        coalesce(NULLIF(s2->>'guardian_birth_date', '')::date, NULLIF(s->>'guardian_birth_date', '')::date),
        coalesce(NULLIF(btrim(s2->>'guardian_cpf'), ''), NULLIF(btrim(s->>'guardian_cpf'), '')),
        coalesce(NULLIF(btrim(s2->>'guardian_phone'), ''), NULLIF(btrim(s->>'guardian_phone'), '')),
        coalesce(NULLIF(btrim(s2->>'guardian_email'), ''), NULLIF(btrim(s->>'guardian_email'), '')),
        coalesce(NULLIF(btrim(s2->>'guardian_address'), ''), NULLIF(btrim(s->>'guardian_address'), '')),
        coalesce(NULLIF(btrim(s2->>'guardian_cep'), ''), NULLIF(btrim(s->>'guardian_cep'), ''))
      ) RETURNING id INTO sid2;
    END IF;

    IF close_immediately OR start_dt <= today_sp THEN
      IF c.previous_contract_id IS NOT NULL THEN
        UPDATE public.contracts
        SET status = 'closed', closed_at = coalesce(closed_at, now()), closure_reason = coalesce(closure_reason, 'rematricula_anterior')
        WHERE id = c.previous_contract_id AND school_id = c.school_id AND status = 'signed';
      END IF;
      UPDATE public.contracts
      SET status = 'closed', closed_at = coalesce(closed_at, now()), closure_reason = coalesce(closure_reason, CASE WHEN c.previous_contract_id IS NOT NULL THEN 'rematricula_anterior' ELSE 'Migrado para turma em dupla' END)
      WHERE school_id = c.school_id
        AND id <> c.id
        AND (student_id = ANY(ARRAY[sid1, sid2]) OR student2_id = ANY(ARRAY[sid1, sid2]))
        AND status = 'signed'
        AND (close_immediately OR coalesce(NULLIF(terms->>'end_date', '')::date, today_sp) <= start_dt);
    END IF;

    IF c.lead_id IS NOT NULL THEN
      UPDATE public.leads SET status = 'convertido', crm_stage = 'matriculado', crm_outcome = 'won', updated_at = now() WHERE id = c.lead_id;
    END IF;

    UPDATE public.contracts SET
      student_id = sid1,
      student2_id = sid2,
      status = 'signed',
      signed_at = now(),
      audit = coalesce(audit, '{}'::jsonb) || jsonb_build_object('method', 'manual_registry', 'signature', 'physical', 'confirmed_by', auth.uid(), 'confirmed_at', now())
    WHERE id = c.id;

    UPDATE public.calendar_lessons
    SET status = 'scheduled', reservation_expires_at = NULL, updated_at = now()
    WHERE contract_id = c.id AND school_id = c.school_id AND status = 'reserved';

    RETURN true;
  END IF;

  -- Modo Individual ou Menor
  IF NULLIF(btrim(s->>'full_name'), '') IS NULL THEN
    RAISE EXCEPTION 'Nome completo do aluno e obrigatorio';
  END IF;

  bdate1 := NULLIF(s->>'birth_date', '')::date;
  IF bdate1 IS NOT NULL THEN
    minor1 := (bdate1 + interval '18 years')::date > today_sp;
  ELSE
    minor1 := (c.kind = 'menor') OR coalesce((s->>'is_minor')::boolean, NULLIF(btrim(s->>'guardian_name'), '') IS NOT NULL, false);
  END IF;

  sid1 := c.student_id;
  IF sid1 IS NOT NULL THEN
    UPDATE public.students SET
      full_name = coalesce(NULLIF(btrim(s->>'full_name'), ''), full_name),
      cpf = coalesce(NULLIF(btrim(s->>'cpf'), ''), cpf),
      email = coalesce(NULLIF(btrim(s->>'email'), ''), email),
      birth_date = coalesce(bdate1, birth_date),
      phone = coalesce(NULLIF(btrim(s->>'phone'), ''), phone),
      address = coalesce(NULLIF(btrim(s->>'address'), ''), address),
      cep = coalesce(NULLIF(btrim(s->>'cep'), ''), cep),
      is_minor = CASE WHEN bdate1 IS NOT NULL THEN minor1 ELSE coalesce((s->>'is_minor')::boolean, is_minor, minor1) END,
      guardian_name = coalesce(NULLIF(btrim(s->>'guardian_name'), ''), guardian_name),
      guardian_birth_date = coalesce(NULLIF(s->>'guardian_birth_date', '')::date, guardian_birth_date),
      guardian_cpf = coalesce(NULLIF(btrim(s->>'guardian_cpf'), ''), guardian_cpf),
      guardian_phone = coalesce(NULLIF(btrim(s->>'guardian_phone'), ''), guardian_phone),
      guardian_email = coalesce(NULLIF(btrim(s->>'guardian_email'), ''), guardian_email),
      guardian_address = coalesce(NULLIF(btrim(s->>'guardian_address'), ''), guardian_address),
      guardian_cep = coalesce(NULLIF(btrim(s->>'guardian_cep'), ''), guardian_cep)
    WHERE id = sid1 AND school_id = c.school_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Aluno original nao pertence a esta escola'; END IF;
  ELSE
    INSERT INTO public.students(
      school_id, lead_id, full_name, cpf, email, birth_date, phone, address, cep, is_minor,
      guardian_name, guardian_birth_date, guardian_cpf, guardian_phone, guardian_email, guardian_address, guardian_cep
    ) VALUES (
      c.school_id, c.lead_id, btrim(s->>'full_name'), NULLIF(btrim(s->>'cpf'), ''), NULLIF(btrim(s->>'email'), ''), bdate1,
      NULLIF(btrim(s->>'phone'), ''), NULLIF(btrim(s->>'address'), ''), NULLIF(btrim(s->>'cep'), ''), minor1,
      NULLIF(btrim(s->>'guardian_name'), ''), NULLIF(s->>'guardian_birth_date', '')::date, NULLIF(btrim(s->>'guardian_cpf'), ''),
      NULLIF(btrim(s->>'guardian_phone'), ''), NULLIF(btrim(s->>'guardian_email'), ''), NULLIF(btrim(s->>'guardian_address'), ''),
      NULLIF(btrim(s->>'guardian_cep'), '')
    )
    ON CONFLICT (lead_id) DO UPDATE SET
      full_name = coalesce(excluded.full_name, public.students.full_name),
      cpf = coalesce(excluded.cpf, public.students.cpf),
      email = coalesce(excluded.email, public.students.email),
      birth_date = coalesce(excluded.birth_date, public.students.birth_date),
      phone = coalesce(excluded.phone, public.students.phone),
      address = coalesce(excluded.address, public.students.address),
      cep = coalesce(excluded.cep, public.students.cep),
      is_minor = coalesce(excluded.is_minor, public.students.is_minor),
      guardian_name = coalesce(excluded.guardian_name, public.students.guardian_name),
      guardian_birth_date = coalesce(excluded.guardian_birth_date, public.students.guardian_birth_date),
      guardian_cpf = coalesce(excluded.guardian_cpf, public.students.guardian_cpf),
      guardian_phone = coalesce(excluded.guardian_phone, public.students.guardian_phone),
      guardian_email = coalesce(excluded.guardian_email, public.students.guardian_email),
      guardian_address = coalesce(excluded.guardian_address, public.students.guardian_address),
      guardian_cep = coalesce(excluded.guardian_cep, public.students.guardian_cep)
    RETURNING id INTO sid1;
  END IF;

  IF close_immediately OR start_dt <= today_sp THEN
    IF c.previous_contract_id IS NOT NULL THEN
      UPDATE public.contracts
      SET status = 'closed', closed_at = coalesce(closed_at, now()), closure_reason = coalesce(closure_reason, 'rematricula_anterior')
      WHERE id = c.previous_contract_id AND school_id = c.school_id AND status = 'signed';
    END IF;
    UPDATE public.contracts
    SET status = 'closed', closed_at = coalesce(closed_at, now()), closure_reason = coalesce(closure_reason, 'rematricula_anterior')
    WHERE school_id = c.school_id
      AND id <> c.id
      AND (student_id = sid1 OR student2_id = sid1)
      AND status = 'signed'
      AND (close_immediately OR coalesce(NULLIF(terms->>'end_date', '')::date, today_sp) <= start_dt);
  END IF;

  IF c.lead_id IS NOT NULL THEN
    UPDATE public.leads SET status = 'convertido', crm_stage = 'matriculado', crm_outcome = 'won', updated_at = now() WHERE id = c.lead_id;
  END IF;

  UPDATE public.contracts SET
    student_id = sid1,
    status = 'signed',
    signed_at = now(),
    audit = coalesce(audit, '{}'::jsonb) || jsonb_build_object('method', 'manual_registry', 'signature', 'physical', 'confirmed_by', auth.uid(), 'confirmed_at', now())
  WHERE id = c.id;

  UPDATE public.calendar_lessons
  SET status = 'scheduled', reservation_expires_at = NULL, updated_at = now()
  WHERE contract_id = c.id AND school_id = c.school_id AND status = 'reserved';

  RETURN true;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.finalize_enrollment(p_token_hash text, p_student jsonb, p_signature_png text, p_signed_name text, p_signed_html text, p_signed_hash text, p_audit jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE c public.contracts%rowtype; sid uuid; dob date; minor boolean;
BEGIN
 SELECT * INTO c FROM public.contracts
 WHERE token_hash=p_token_hash AND status='sent' AND token_expires_at>now() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Link invalido, vencido ou ja utilizado'; END IF;
 IF c.kind='dupla' THEN RAISE EXCEPTION 'Assinatura de dupla nao habilitada'; END IF;
 dob:=(p_student->>'birth_date')::date;
 minor:=(dob+interval '18 years')::date>(now() AT TIME ZONE 'America/Sao_Paulo')::date;
 IF (minor AND c.kind<>'menor') OR (NOT minor AND c.kind<>'individual') THEN
  RAISE EXCEPTION 'Modelo incompativel com a idade do aluno'; END IF;
 IF c.student_id IS NOT NULL THEN
  sid:=c.student_id;
  UPDATE public.students SET
   full_name=p_student->>'full_name',cpf=p_student->>'cpf',email=p_student->>'email',
   birth_date=dob,phone=p_student->>'phone',address=p_student->>'address',
   cep=p_student->>'cep',is_minor=minor,
   guardian_name=p_student->>'guardian_name',guardian_birth_date=nullif(p_student->>'guardian_birth_date','')::date,
   guardian_cpf=p_student->>'guardian_cpf',guardian_phone=p_student->>'guardian_phone',
   guardian_email=p_student->>'guardian_email',guardian_address=p_student->>'guardian_address',
   guardian_cep=p_student->>'guardian_cep' WHERE id=sid AND school_id=c.school_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Aluno nao pertence a esta escola'; END IF;
 ELSE
  INSERT INTO public.students(school_id,lead_id,full_name,cpf,email,birth_date,phone,address,cep,is_minor,
   guardian_name,guardian_birth_date,guardian_cpf,guardian_phone,guardian_email,guardian_address,guardian_cep)
  VALUES(c.school_id,c.lead_id,p_student->>'full_name',p_student->>'cpf',p_student->>'email',dob,p_student->>'phone',
   p_student->>'address',p_student->>'cep',minor,
   p_student->>'guardian_name',nullif(p_student->>'guardian_birth_date','')::date,
   p_student->>'guardian_cpf',p_student->>'guardian_phone',p_student->>'guardian_email',
   p_student->>'guardian_address',p_student->>'guardian_cep')
  ON CONFLICT(lead_id) DO UPDATE SET full_name=excluded.full_name
  RETURNING id INTO sid;
 END IF;
 PERFORM set_config('campanella.allow_addendum', '1', true);
 UPDATE public.contracts SET status='superseded'
 WHERE school_id=c.school_id AND student_id=sid AND id<>c.id AND status='signed';
 UPDATE public.contracts SET student_id=sid,status='signed',signed_at=now(),signed_name=p_signed_name,
  student_snapshot=p_student,signature_png=p_signature_png,signed_document_html=p_signed_html,
  signed_hash=p_signed_hash,audit=p_audit,token_hash=null,token_expires_at=null
 WHERE id=c.id AND school_id=c.school_id;
 IF c.previous_contract_id IS NOT NULL THEN
  UPDATE public.contracts SET status='superseded'
  WHERE id=c.previous_contract_id AND school_id=c.school_id AND status='signed';
 END IF;
 UPDATE public.leads SET status='convertido' WHERE id=c.lead_id AND school_id=c.school_id;
 RETURN c.id;
END; $function$
;

CREATE OR REPLACE FUNCTION public.finalize_external_enrollment(p_record_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE e public.external_signatures%ROWTYPE; c public.contracts%ROWTYPE;
        s jsonb; sid uuid; bdate date; is_minor boolean;
BEGIN
 SELECT * INTO e FROM public.external_signatures WHERE id=p_record_id FOR UPDATE;
 IF NOT FOUND OR e.status <> 'completed' OR e.provider_request_id IS NULL THEN
  RAISE EXCEPTION 'Assinatura externa nao confirmada';
 END IF;
 SELECT * INTO c FROM public.contracts WHERE id=e.contract_id AND school_id=e.school_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Contrato nao encontrado'; END IF;
 IF c.status='signed' THEN RETURN false; END IF;
 IF c.status<>'sent' THEN RAISE EXCEPTION 'Contrato nao esta aguardando assinatura'; END IF;
 s:=c.student_snapshot;
 sid:=c.student_id;
 IF sid IS NULL THEN
   IF s IS NULL OR jsonb_typeof(s)<>'object' OR NULLIF(btrim(s->>'full_name'),'') IS NULL OR
     NULLIF(btrim(s->>'cpf'),'') IS NULL OR NULLIF(btrim(s->>'email'),'') IS NULL OR
     NULLIF(btrim(s->>'birth_date'),'') IS NULL THEN
      RAISE EXCEPTION 'Pre-cadastro incompleto. Necessaria reconciliacao antes de matricular';
   END IF;
   bdate := (s->>'birth_date')::date;
   is_minor := (bdate + interval '18 years')::date > (now() at time zone 'America/Sao_Paulo')::date;
   IF (is_minor AND c.kind <> 'menor') OR (NOT is_minor AND c.kind <> 'individual') THEN
      RAISE EXCEPTION 'Modalidade do contrato incompatível com idade';
   END IF;
   INSERT INTO public.students(lead_id,school_id,full_name,cpf,email,birth_date,phone,address,cep,is_minor,
      guardian_name,guardian_birth_date,guardian_cpf,guardian_phone,guardian_email,guardian_address,guardian_cep)
   VALUES(c.lead_id,c.school_id,s->>'full_name',s->>'cpf',s->>'email',bdate,s->>'phone',s->>'address',s->>'cep',is_minor,
      s->>'guardian_name',NULLIF(s->>'guardian_birth_date','')::date,s->>'guardian_cpf',s->>'guardian_phone',s->>'guardian_email',s->>'guardian_address',s->>'guardian_cep')
   ON CONFLICT(lead_id) DO UPDATE SET
      full_name=excluded.full_name,cpf=excluded.cpf,email=excluded.email,birth_date=excluded.birth_date,
      phone=excluded.phone,address=excluded.address,cep=excluded.cep,is_minor=excluded.is_minor,
      guardian_name=excluded.guardian_name,guardian_birth_date=excluded.guardian_birth_date,
      guardian_cpf=excluded.guardian_cpf,guardian_phone=excluded.guardian_phone,guardian_email=excluded.guardian_email,
      guardian_address=excluded.guardian_address,guardian_cep=excluded.guardian_cep
   RETURNING id INTO sid;
 END IF;
 PERFORM set_config('campanella.allow_addendum', '1', true);
 UPDATE public.contracts SET status='superseded'
 WHERE student_id=sid AND id<>c.id AND status='signed';
 UPDATE public.contracts SET student_id=sid,status='signed',signed_at=COALESCE(e.completed_at,now()),
  signed_name=COALESCE(s->>'guardian_name',s->>'full_name',c.signed_name),
  signed_hash=COALESCE(e.final_sha256,e.source_sha256),signature_png=NULL,
  signed_document_html=NULL,token_hash=NULL,token_expires_at=NULL,
  audit=jsonb_build_object('provider','assinapi','provider_request_id',e.provider_request_id,
                          'environment',e.environment,'method','assinatura_externa','completed_at',COALESCE(e.completed_at,now()))
 WHERE id=c.id;
 IF c.previous_contract_id IS NOT NULL THEN
   UPDATE public.contracts SET status='superseded' WHERE id=c.previous_contract_id AND status='signed';
 END IF;
 UPDATE public.leads SET status='convertido' WHERE id=c.lead_id AND school_id=c.school_id;
 RETURN true;
END;$function$
;

CREATE OR REPLACE FUNCTION public.delete_student_cascade(p_school uuid, p_student_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_lead_id uuid;
  v_cid uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Apenas administradores da escola podem excluir alunos.';
  END IF;

  SELECT lead_id INTO v_lead_id FROM public.students WHERE id = p_student_id AND school_id = p_school;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  FOR v_cid IN
    SELECT id FROM public.enrollments
    WHERE school_id = p_school AND (student_id = p_student_id OR student2_id = p_student_id)
  LOOP
    PERFORM public.delete_enrollment_cascade(p_school, v_cid);
  END LOOP;

  DELETE FROM public.students WHERE id = p_student_id AND school_id = p_school;

  IF v_lead_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.contracts WHERE school_id = p_school AND lead_id = v_lead_id)
     AND NOT EXISTS (SELECT 1 FROM public.students WHERE school_id = p_school AND lead_id = v_lead_id) THEN
    DELETE FROM public.interviews WHERE school_id = p_school AND lead_id = v_lead_id;
    DELETE FROM public.interview_invites WHERE school_id = p_school AND lead_id = v_lead_id;
    DELETE FROM public.crm_followups WHERE school_id = p_school AND lead_id = v_lead_id;
    DELETE FROM public.crm_appointments WHERE school_id = p_school AND lead_id = v_lead_id;
    DELETE FROM public.crm_activities WHERE school_id = p_school AND lead_id = v_lead_id;
    DELETE FROM public.leads WHERE school_id = p_school AND id = v_lead_id;
  END IF;

  RETURN true;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.purge_school_permanently(p_school uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE rec public.schools%rowtype;
BEGIN
 IF coalesce(auth.role(),'') <> 'service_role' THEN RAISE EXCEPTION 'Apenas o servidor pode executar exclusoes fisicas'; END IF;
 SELECT * INTO rec FROM public.schools WHERE id=p_school FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Escola nao encontrada'; END IF;
 IF rec.deletion_due_at IS NULL OR rec.deletion_due_at>now() OR rec.deletion_requested_at IS NULL OR rec.deletion_started_at IS NULL
 THEN RAISE EXCEPTION 'Prazo de 30 dias ainda nao concluido'; END IF;
 -- Liberacao interna para os triggers de licenca, apenas nesta transacao service_role.
 PERFORM set_config('campanella.internal_purge','on',true);
 -- Remove dependencias em ordem: links compostos entre tabelas nao bloqueiam o purge.
 DELETE FROM public.crm_activities WHERE school_id=p_school;
 DELETE FROM public.crm_appointments WHERE school_id=p_school;
 DELETE FROM public.crm_followups WHERE school_id=p_school;
 DELETE FROM public.interview_invites WHERE school_id=p_school;
 DELETE FROM public.teacher_access_codes WHERE school_id=p_school;
 DELETE FROM public.contracts WHERE school_id=p_school;
 DELETE FROM public.enrollments WHERE school_id=p_school;
 DELETE FROM public.students WHERE school_id=p_school;
 DELETE FROM public.interviews WHERE school_id=p_school;
 DELETE FROM public.leads WHERE school_id=p_school;
 DELETE FROM public.packages WHERE school_id=p_school;
 DELETE FROM public.teachers WHERE school_id=p_school;
 DELETE FROM public.contract_types WHERE school_id=p_school;
 DELETE FROM public.school_settings WHERE school_id=p_school;
 INSERT INTO public.school_deletion_audit(school_id,school_name,requested_at)
 VALUES(rec.id,rec.name,rec.deletion_requested_at) ON CONFLICT (school_id) DO NOTHING;
 DELETE FROM public.schools WHERE id=p_school;
 PERFORM set_config('campanella.internal_purge','',true);
END; $function$
;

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
        'status', c.status, 'total', c.terms->>'lessons_count',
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
          FROM public.calendar_lessons l WHERE l.contract_id = c.id AND l.school_id = p_school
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
$function$
;

CREATE OR REPLACE FUNCTION public.close_prior_student_contracts(p_school uuid, p_student_ids uuid[], p_reason text DEFAULT 'Migrado para turma em dupla'::text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_count integer := 0;
BEGIN
  IF NOT public.is_school_admin(p_school) THEN
    RAISE EXCEPTION 'Apenas administradores podem gerenciar contratos';
  END IF;

  PERFORM set_config('campanella.allow_addendum', '1', true);

  UPDATE public.contracts
  SET status = 'closed',
      closed_at = now(),
      closure_reason = p_reason,
      updated_at = now()
  WHERE school_id = p_school
    AND (student_id = ANY(p_student_ids) OR student2_id = ANY(p_student_ids))
    AND status IN ('signed', 'pre_enrolled', 'ready_manual', 'draft', 'sent');

  GET DIAGNOSTICS v_count = ROW_COUNT;

  UPDATE public.enrollments
  SET status = 'closed',
      closed_at = coalesce(closed_at, now()),
      closure_reason = coalesce(closure_reason, p_reason),
      updated_at = now()
  WHERE school_id = p_school
    AND (student_id = ANY(p_student_ids) OR student2_id = ANY(p_student_ids))
    AND status IN ('pending', 'scheduled', 'active', 'expired');

  RETURN v_count;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.close_prior_student_contracts(uuid, uuid[], text) TO authenticated;

NOTIFY pgrst, 'reload schema';
