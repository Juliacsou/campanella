-- Campanella — Referencia completa de funcoes public do banco (v8.11.0, 09/12/2026)
-- Total de funcoes: 157

-- Function: _overflow_theoretical_slot(p_slot_ids uuid[], p_after date, p_n integer, p_fallback_date date, p_fallback_time time without time zone)
CREATE OR REPLACE FUNCTION public._overflow_theoretical_slot(p_slot_ids uuid[], p_after date, p_n integer, p_fallback_date date DEFAULT NULL::date, p_fallback_time time without time zone DEFAULT NULL::time without time zone)
 RETURNS TABLE(out_date date, out_time time without time zone, out_duration integer)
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

-- Function: _renumber_enrollment_lessons(p_school uuid, p_enrollment uuid)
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

-- Function: _student_portal_assert_access(p_school uuid, p_student uuid)
CREATE OR REPLACE FUNCTION public._student_portal_assert_access(p_school uuid, p_student uuid)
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

-- Function: _sync_student_schedule_after_enrollment_change(p_school uuid, p_student_id uuid)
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

-- Function: accept_my_pending_invites()
CREATE OR REPLACE FUNCTION public.accept_my_pending_invites()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_my_email text;
  v_admin_count int := 0;
  v_teacher_count int := 0;
  r_adm record;
begin
  if auth.uid() is null then
    return jsonb_build_object('admin_accepted', 0, 'teacher_accepted', 0);
  end if;

  select lower(btrim(coalesce(u.email, p.email, '')))
  into v_my_email
  from auth.users u
  left join public.profiles p on p.id = u.id
  where u.id = auth.uid();

  if coalesce(v_my_email, '') = '' then
    return jsonb_build_object('admin_accepted', 0, 'teacher_accepted', 0);
  end if;

  insert into public.profiles (id, email)
  values (auth.uid(), v_my_email)
  on conflict (id) do update set email = excluded.email;

  -- Ativa convites de administrador pendentes para este e-mail
  for r_adm in
    select *
    from public.school_admin_invites i
    where lower(btrim(i.email)) = v_my_email
      and i.accepted_at is null
      and i.revoked_at is null
      and i.expires_at > now()
  loop
    insert into public.school_members (school_id, user_id, role)
    values (r_adm.school_id, auth.uid(), 'admin')
    on conflict (school_id, user_id) do update set role = 'admin';

    if r_adm.also_teacher then
      perform public.school_admin_toggle_teacher(r_adm.school_id, auth.uid(), true, r_adm.full_name);
    end if;

    update public.school_admin_invites
    set accepted_at = now(),
        accepted_by = auth.uid()
    where id = r_adm.id;

    v_admin_count := v_admin_count + 1;
  end loop;

  -- Se o módulo de convites docentes do calendário V6 existir, ativa convites docentes pendentes do mesmo e-mail
  if to_regclass('public.calendar_teacher_invites') is not null and to_regclass('public.calendar_teacher_accounts') is not null then
    execute $dyn$
      with pending as (
        update public.calendar_teacher_invites i
        set used_at = coalesce(i.used_at, now()),
            accepted_user_id = coalesce(i.accepted_user_id, auth.uid())
        from public.teachers t
        where i.teacher_id = t.id
          and i.revoked_at is null
          and i.used_at is null
          and i.expires_at > now()
          and lower(btrim(coalesce(i.email, t.email, ''))) = $1
        returning i.school_id, i.teacher_id, lower(btrim(coalesce(i.email, t.email, ''))) as email
      ),
      linked as (
        insert into public.calendar_teacher_accounts (school_id, teacher_id, user_id, email)
        select distinct p.school_id, p.teacher_id, auth.uid(), p.email
        from pending p
        on conflict (teacher_id) do update
          set user_id = excluded.user_id,
              email = excluded.email
        returning 1
      )
      select count(*)::int from linked
    $dyn$ into v_teacher_count using v_my_email;
  end if;

  return jsonb_build_object(
    'admin_accepted', v_admin_count,
    'teacher_accepted', v_teacher_count
  );
end;
$function$;

-- Function: activate_preexisting_contract(p_contract_id uuid)
CREATE OR REPLACE FUNCTION public.activate_preexisting_contract(p_contract_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  l public.leads%ROWTYPE;
  s1_id uuid;
  s2_id uuid;
  s1_name text;
  s2_name text;
  s_snap jsonb;
BEGIN
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Contrato nao encontrado'; END IF;
  IF NOT public.is_school_admin(c.school_id) OR NOT public.has_active_school_license(c.school_id) THEN
    RAISE EXCEPTION 'Acesso negado a esta escola';
  END IF;
  IF c.status = 'signed' THEN RETURN true; END IF;

  s1_id := c.student_id;
  s2_id := c.student2_id;

  IF c.lead_id IS NOT NULL THEN
    SELECT * INTO l FROM public.leads WHERE id = c.lead_id;
  END IF;

  s1_name := coalesce(c.student_snapshot->'student1'->>'full_name', c.student_snapshot->>'full_name', l.name, 'Aluno');
  s2_name := coalesce(c.student_snapshot->'student2'->>'full_name', l.student2_name, 'Aluno 2');

  IF s1_id IS NULL THEN
    INSERT INTO public.students (school_id, lead_id, full_name, phone, guardian_name, is_minor)
    VALUES (c.school_id, c.lead_id, s1_name, l.phone, l.guardian_name, (c.kind = 'menor'))
    RETURNING id INTO s1_id;
  END IF;

  IF c.kind = 'dupla' AND s2_id IS NULL THEN
    INSERT INTO public.students (school_id, lead_id, full_name, guardian_name, is_minor)
    VALUES (c.school_id, c.lead_id, s2_name, l.guardian_name, false)
    RETURNING id INTO s2_id;
  END IF;

  s_snap := coalesce(c.student_snapshot, jsonb_build_object(
    'full_name', CASE WHEN c.kind = 'dupla' THEN s1_name || ' & ' || s2_name ELSE s1_name END,
    'student1', jsonb_build_object('full_name', s1_name),
    'student2', jsonb_build_object('full_name', s2_name),
    'signer_student_index', 1
  ));

  UPDATE public.contracts SET
    student_id = s1_id,
    student2_id = CASE WHEN c.kind = 'dupla' THEN s2_id ELSE NULL END,
    status = 'signed',
    token_hash = NULL,
    token_expires_at = NULL,
    audit = jsonb_build_object(
      'method', CASE WHEN c.kind = 'dupla' THEN 'preexisting_enrollment_duo' ELSE 'preexisting_enrollment' END,
      'signature', 'physical_prior'
    ),
    student_snapshot = s_snap
  WHERE id = c.id;

  IF c.lead_id IS NOT NULL THEN
    UPDATE public.leads SET
      student_id = s1_id,
      status = 'convertido',
      crm_stage = 'matriculado',
      updated_at = now()
    WHERE id = c.lead_id;
  END IF;

  IF c.interview_id IS NOT NULL THEN
    UPDATE public.interviews SET
      pipeline_status = 'enrolled'
    WHERE id = c.interview_id;
  END IF;

  RETURN true;
END;
$function$;

-- Function: activate_school_license(p_key text)
CREATE OR REPLACE FUNCTION public.activate_school_license(p_key text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  k public.license_keys%rowtype;
  sid uuid;
  verified_email text;
  expiration date;
  local_today date;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Faça login antes de ativar';
  END IF;

  SELECT lower(email) INTO verified_email
  FROM auth.users
  WHERE id = auth.uid() AND email_confirmed_at IS NOT NULL;

  IF verified_email IS NULL THEN
    RAISE EXCEPTION 'Confirme seu e-mail antes de ativar a chave';
  END IF;

  IF p_key IS NULL OR p_key !~* '^CAMP-[A-F0-9]{8}-[A-F0-9]{8}-[A-F0-9]{8}-[A-F0-9]{8}$' THEN
    RAISE EXCEPTION 'Código de ativação inválido';
  END IF;

  SELECT * INTO k FROM public.license_keys
  WHERE code_hash = encode(sha256(convert_to(upper(btrim(p_key)),'utf8')),'hex') FOR UPDATE;

  IF NOT FOUND OR k.revoked_at IS NOT NULL OR k.redeemed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Chave inexistente, revogada ou já utilizada';
  END IF;

  IF k.recipient_email <> verified_email THEN
    RAISE EXCEPTION 'Esta chave foi emitida para outro e-mail';
  END IF;

  local_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  expiration := CASE k.validity_mode
    WHEN 'days' THEN local_today + k.validity_days - 1
    WHEN 'date' THEN k.expires_on
    ELSE NULL
  END;

  IF expiration IS NOT NULL AND expiration < local_today THEN
    RAISE EXCEPTION 'Esta chave já venceu';
  END IF;

  INSERT INTO public.schools(name, created_by, admin_user_id)
  VALUES (k.school_name, auth.uid(), auth.uid())
  RETURNING id INTO sid;

  INSERT INTO public.school_licenses(
    school_id, kind, expires_on, issued_by, updated_by, note,
    plan, extra_students_packs, extra_teachers
  ) VALUES (
    sid, k.kind, expiration, k.created_by, auth.uid(), 'Ativada com chave',
    COALESCE(k.plan, 'essencial'), COALESCE(k.extra_students_packs, 0), COALESCE(k.extra_teachers, 0)
  );

  INSERT INTO public.school_members(school_id, user_id, role)
  VALUES (sid, auth.uid(), 'admin');

  INSERT INTO public.school_settings(school_id, owner_name)
  VALUES (sid, '');

  UPDATE public.license_keys
  SET redeemed_by = auth.uid(), redeemed_school_id = sid, redeemed_at = now()
  WHERE id = k.id;

  INSERT INTO public.license_events(school_id, key_id, action, actor_id, detail)
  VALUES (
    sid, k.id, 'ativacao', auth.uid(),
    jsonb_build_object(
      'termino', expiration,
      'tipo', k.kind,
      'plano', COALESCE(k.plan, 'essencial'),
      'adicionais_alunos_packs', COALESCE(k.extra_students_packs, 0),
      'adicionais_professores', COALESCE(k.extra_teachers, 0)
    )
  );

  RETURN sid;
END;
$function$;

-- Function: adjust_ongoing_enrollment(p_contract_id uuid, p_data jsonb, p_reason text, p_dry_run boolean)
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

-- Function: admin_complete_pre_enrollment(p_contract_id uuid, p_student jsonb)
CREATE OR REPLACE FUNCTION public.admin_complete_pre_enrollment(p_contract_id uuid, p_student jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.contracts%ROWTYPE;
  s1 jsonb;
  s2 jsonb;
BEGIN
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Contrato nao encontrado'; END IF;
  IF NOT public.is_school_admin(c.school_id) OR NOT public.has_active_school_license(c.school_id) THEN
    RAISE EXCEPTION 'Acesso negado a esta escola';
  END IF;
  IF c.status NOT IN ('draft', 'sent', 'pre_enrolled') THEN
    RAISE EXCEPTION 'Contrato nao esta em etapa de pre-matricula';
  END IF;
  IF p_student IS NULL OR jsonb_typeof(p_student) <> 'object' THEN
    RAISE EXCEPTION 'Dados da pre-matricula invalidos';
  END IF;

  IF c.kind = 'dupla' THEN
    s1 := coalesce(p_student->'student1', p_student);
    s2 := p_student->'student2';
    IF s2 IS NULL OR jsonb_typeof(s2) <> 'object' THEN
      RAISE EXCEPTION 'Dados do 2º aluno da dupla incompletos';
    END IF;
    IF NULLIF(btrim(s1->>'full_name'), '') IS NULL OR NULLIF(btrim(s2->>'full_name'), '') IS NULL THEN
      RAISE EXCEPTION 'Nome completo de ambos os alunos e obrigatorio';
    END IF;

    IF c.lead_id IS NOT NULL THEN
      UPDATE public.leads SET
        name = coalesce(NULLIF(btrim(s1->>'full_name'), ''), name),
        student2_name = coalesce(NULLIF(btrim(s2->>'full_name'), ''), student2_name),
        guardian_name = coalesce(NULLIF(btrim(p_student->>'guardian_name'), ''), guardian_name),
        crm_stage = 'pre_matricula_feita',
        updated_at = now()
      WHERE id = c.lead_id;
    END IF;
  ELSE
    IF NULLIF(btrim(p_student->>'full_name'), '') IS NULL THEN
      RAISE EXCEPTION 'Nome completo do aluno e obrigatorio';
    END IF;

    IF c.lead_id IS NOT NULL THEN
      UPDATE public.leads SET
        name = coalesce(NULLIF(btrim(p_student->>'full_name'), ''), name),
        guardian_name = coalesce(NULLIF(btrim(p_student->>'guardian_name'), ''), guardian_name),
        crm_stage = 'pre_matricula_feita',
        updated_at = now()
      WHERE id = c.lead_id;
    END IF;
  END IF;

  UPDATE public.contracts SET
    student_snapshot = p_student,
    status = 'pre_enrolled',
    token_hash = NULL,
    token_expires_at = NULL
  WHERE id = c.id;

  RETURN true;
END;
$function$;

-- Function: apply_contract_addendum(p_contract_id uuid, p_data jsonb)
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
$function$;

-- Function: apply_due_enrollment_cancellations(p_school uuid)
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

-- Function: apply_signed_schedule()
CREATE OR REPLACE FUNCTION public.apply_signed_schedule()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF NEW.status = 'signed'
     AND OLD.status IS DISTINCT FROM 'signed'
     AND NEW.student_id IS NOT NULL THEN

    UPDATE public.students
    SET
      current_schedule = NEW.terms->'lesson_schedule',
      current_weekly_days = ARRAY(
        SELECT (v->>'day')::integer
        FROM jsonb_array_elements(
          NEW.terms->'lesson_schedule'
        ) v
      ),
      current_lesson_time =
        (NEW.terms->'lesson_schedule'->0->>'time')::time
    WHERE id = NEW.student_id
      AND (
        current_schedule IS NULL
        OR current_schedule = '[]'::jsonb
      );

  END IF;

  RETURN NEW;
END;
$function$;

-- Function: begin_school_purge(p_school uuid)
CREATE OR REPLACE FUNCTION public.begin_school_purge(p_school uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 IF coalesce(auth.role(),'') <> 'service_role' THEN RAISE EXCEPTION 'Somente o servidor pode iniciar a exclusao'; END IF;
 PERFORM 1 FROM public.schools WHERE id=p_school AND deletion_requested_at IS NOT NULL
  AND deletion_due_at<=now() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Exclusao nao autorizada ou prazo nao concluido'; END IF;
 UPDATE public.schools SET deletion_started_at=coalesce(deletion_started_at,now()) WHERE id=p_school;
END; $function$;

-- Function: calendar_accept_invite(p_token text)
CREATE OR REPLACE FUNCTION public.calendar_accept_invite(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
      declare
        v_clean text := split_part(split_part(split_part(btrim(coalesce(p_token, '')), '#', 1), '&', 1), '?', 1);
        v_hash text;
        v_inv record;
        v_email text;
      begin
        if auth.uid() is null then
          raise exception 'Autenticação necessária.';
        end if;
        if v_clean = '' then
          raise exception 'Convite inválido.';
        end if;
        v_hash := encode(sha256(convert_to(v_clean, 'utf8')), 'hex');

        select i.*, coalesce(i.email, t.email) as target_email
        into v_inv
        from public.calendar_teacher_invites i
        join public.teachers t on t.id = i.teacher_id
        where i.token_hash = v_hash
          and i.revoked_at is null
          and i.expires_at > now()
        for update;

        if not found then
          raise exception 'Convite inválido ou expirado.';
        end if;

        select lower(btrim(email)) into v_email
        from auth.users
        where id = auth.uid();

        if v_email is distinct from lower(btrim(v_inv.target_email)) then
          raise exception 'Use o mesmo e-mail convidado pela escola (%).', v_inv.target_email;
        end if;

        insert into public.calendar_teacher_accounts (school_id, teacher_id, user_id, email)
        values (v_inv.school_id, v_inv.teacher_id, auth.uid(), v_email)
        on conflict (teacher_id) do update
          set user_id = excluded.user_id,
              email = excluded.email;

        update public.calendar_teacher_invites
        set used_at = coalesce(used_at, now()),
            accepted_user_id = coalesce(accepted_user_id, auth.uid())
        where id = v_inv.id;

        return jsonb_build_object(
          'school_id', v_inv.school_id,
          'teacher_id', v_inv.teacher_id
        );
      end;
      $function$;

-- Function: calendar_add_slot(p_school uuid, p_teacher uuid, p_weekday integer, p_start time without time zone, p_duration integer, p_date date)
CREATE OR REPLACE FUNCTION public.calendar_add_slot(p_school uuid, p_teacher uuid, p_weekday integer, p_start time without time zone, p_duration integer DEFAULT 60, p_date date DEFAULT NULL::date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE new_id uuid;
BEGIN
 IF NOT public.calendar_can_manage(p_school,p_teacher) THEN RAISE EXCEPTION 'Sem acesso a esta agenda'; END IF;
 IF p_duration NOT BETWEEN 15 AND 240 OR p_start IS NULL OR EXTRACT(EPOCH FROM p_start)/60+p_duration>1440
  OR (p_date IS NULL AND p_weekday NOT BETWEEN 0 AND 6) OR (p_date IS NOT NULL AND p_weekday IS NOT NULL)
 THEN RAISE EXCEPTION 'Horario invalido'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_teacher::text,0));
 IF EXISTS(SELECT 1 FROM public.calendar_slots s WHERE s.teacher_id=p_teacher AND s.active
 AND ((p_date IS NULL AND s.slot_date IS NULL AND s.weekday=p_weekday) OR
      (p_date IS NOT NULL AND (s.slot_date=p_date OR (s.slot_date IS NULL AND s.weekday=EXTRACT(DOW FROM p_date)))))
 AND s.start_time < (p_start+p_duration*interval '1 minute')::time
 AND (s.start_time+s.duration_minutes*interval '1 minute')::time > p_start)
 THEN RAISE EXCEPTION 'Ja existe horario sobreposto nesta agenda'; END IF;
 INSERT INTO public.calendar_slots(school_id,teacher_id,weekday,slot_date,start_time,duration_minutes)
 VALUES(p_school,p_teacher,p_weekday,p_date,p_start,p_duration) RETURNING id INTO new_id;
 RETURN new_id;
END; $function$;

-- Function: calendar_adjust_ongoing_balance(p_contract_id uuid, p_data jsonb, p_reason text, p_dry_run boolean)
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

-- Function: calendar_adopt_legacy(p_contract uuid, p_start date, p_completed integer, p_slots uuid[])
CREATE OR REPLACE FUNCTION public.calendar_adopt_legacy(p_contract uuid, p_start date, p_completed integer, p_slots uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE c public.contracts%ROWTYPE; teacher uuid; n integer; remaining integer; forecast jsonb; a jsonb; num integer;
BEGIN
 SELECT * INTO c FROM public.contracts WHERE id=p_contract FOR UPDATE;
 IF NOT FOUND OR NOT public.is_school_admin(c.school_id) OR NOT public.has_active_school_license(c.school_id) THEN
  RAISE EXCEPTION 'Contrato ou permissao indisponivel'; END IF;
 IF c.status<>'signed' OR c.terms->'calendar_v6' IS NOT NULL OR
   EXISTS(SELECT 1 FROM public.calendar_legacy_adoptions WHERE contract_id=p_contract) THEN
  RAISE EXCEPTION 'Somente contratos legados ativos e nao importados podem ser vinculados'; END IF;
 IF EXISTS(SELECT 1 FROM public.calendar_lessons WHERE contract_id=p_contract) THEN
  RAISE EXCEPTION 'Este contrato ja possui aulas no calendario'; END IF;
 teacher:=(c.terms->>'teacher_id')::uuid;
 n:=(c.terms->>'lessons_count')::integer;
 IF teacher IS NULL OR n NOT BETWEEN 1 AND 500 OR p_completed NOT BETWEEN 0 AND n THEN
  RAISE EXCEPTION 'Professor, quantidade ou saldo anterior invalidos'; END IF;
 IF p_start<(now() AT TIME ZONE 'America/Sao_Paulo')::date THEN
  RAISE EXCEPTION 'Escolha a primeira data futura para o saldo restante'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(c.school_id::text,101));
 PERFORM pg_advisory_xact_lock(hashtextextended(teacher::text,0));
 PERFORM public.calendar_expire_reservations(teacher);
 remaining:=n-p_completed;
 IF remaining>0 THEN
  forecast:=public.calendar_preview(c.school_id,teacher,p_start,remaining,p_slots);
 END IF;
 INSERT INTO public.calendar_legacy_adoptions(school_id,contract_id,completed_before_v6,created_by)
 VALUES(c.school_id,c.id,p_completed,auth.uid());
 num:=p_completed;
 IF remaining>0 THEN
  FOR a IN SELECT * FROM jsonb_array_elements(forecast->'lessons') LOOP
   num:=num+1;
   INSERT INTO public.calendar_lessons(school_id,contract_id,teacher_id,lesson_number,original_date,original_time,
    scheduled_date,start_time,duration_minutes,status)
   VALUES(c.school_id,c.id,teacher,num,(a->>'date')::date,(a->>'time')::time,
     (a->>'date')::date,(a->>'time')::time,(a->>'duration')::integer,'scheduled');
  END LOOP;
 END IF;
 RETURN jsonb_build_object('scheduled',remaining,'declared_completed',p_completed,
   'last_date',CASE WHEN remaining>0 THEN forecast->>'end_date' ELSE NULL END);
END; $function$;

-- Function: calendar_assign_student_teacher(p_school uuid, p_student uuid, p_teacher uuid)
CREATE OR REPLACE FUNCTION public.calendar_assign_student_teacher(p_school uuid, p_student uuid, p_teacher uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 IF NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN
  RAISE EXCEPTION 'Somente o administrador pode atribuir professores'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.teachers WHERE school_id=p_school AND id=p_teacher AND active) THEN
  RAISE EXCEPTION 'Selecione um professor ativo da escola'; END IF;
 IF EXISTS(SELECT 1 FROM public.contracts c WHERE c.school_id=p_school AND c.student_id=p_student
   AND c.status IN ('signed','pre_enrolled','ready_manual') AND c.terms->>'teacher_id' IS DISTINCT FROM p_teacher::text) THEN
  RAISE EXCEPTION 'Aluno possui matricula vigente com outro professor. Use a transferencia formal da matricula.'; END IF;
 UPDATE public.students SET calendar_teacher_id=p_teacher WHERE id=p_student AND school_id=p_school;
 IF NOT FOUND THEN RAISE EXCEPTION 'Aluno nao encontrado'; END IF;
END $function$;

-- Function: calendar_attach_slot_to_lesson()
CREATE OR REPLACE FUNCTION public.calendar_attach_slot_to_lesson()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 IF NEW.slot_id IS NULL THEN
  SELECT s.id INTO NEW.slot_id FROM public.calendar_slots s
  WHERE s.school_id=NEW.school_id AND s.teacher_id=NEW.teacher_id AND s.active
   AND s.slot_date IS NULL AND s.weekday=extract(dow FROM NEW.original_date)::int
   AND s.start_time=NEW.original_time AND s.duration_minutes=NEW.duration_minutes
  ORDER BY s.created_at ASC LIMIT 1;
 END IF;
 RETURN NEW;
END $function$;

-- Function: calendar_block_impact(p_school uuid, p_teacher uuid, p_from date, p_to date, p_start time without time zone, p_end time without time zone)
CREATE OR REPLACE FUNCTION public.calendar_block_impact(p_school uuid, p_teacher uuid, p_from date, p_to date, p_start time without time zone DEFAULT NULL::time without time zone, p_end time without time zone DEFAULT NULL::time without time zone)
 RETURNS integer
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  n integer;
  today_date date;
BEGIN
  IF p_teacher IS NULL THEN
    IF NOT public.is_school_admin(p_school) THEN RAISE EXCEPTION 'Acesso negado'; END IF;
  ELSIF NOT public.calendar_can_manage(p_school, p_teacher) THEN
    RAISE EXCEPTION 'Acesso negado';
  END IF;

  today_date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;

  SELECT count(*) INTO n
  FROM public.calendar_lessons l
  WHERE l.school_id = p_school
    AND (p_teacher IS NULL OR l.teacher_id = p_teacher)
    AND l.status IN ('reserved', 'scheduled')
    AND l.scheduled_date BETWEEN p_from AND p_to
    AND l.scheduled_date >= today_date
    AND (p_start IS NULL OR (l.start_time < p_end AND (l.start_time + l.duration_minutes * interval '1 minute')::time > p_start));

  RETURN n;
END;
$function$;

-- Function: calendar_can_manage(p_school uuid, p_teacher uuid)
CREATE OR REPLACE FUNCTION public.calendar_can_manage(p_school uuid, p_teacher uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT public.has_active_school_license(p_school) AND
  (public.is_school_admin(p_school) OR public.calendar_is_teacher(p_school,p_teacher));
$function$;

-- Function: calendar_cancel_block(p_block uuid)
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
END; $function$;

-- Function: calendar_cancel_lesson(p_lesson uuid, p_reason text)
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
$function$;

-- Function: calendar_cancel_student_pause(p_pause uuid)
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
$function$;

-- Function: calendar_change_student_schedule(p_school uuid, p_student uuid, p_slots uuid[])
CREATE OR REPLACE FUNCTION public.calendar_change_student_schedule(p_school uuid, p_student uuid, p_slots uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE t uuid;
BEGIN
 SELECT calendar_teacher_id INTO t FROM public.students WHERE id=p_student AND school_id=p_school;
 IF t IS NULL THEN RAISE EXCEPTION 'Aluno sem professor vinculado'; END IF;
 RETURN public.calendar_update_student_schedule(p_school,p_student,t,p_slots);
END $function$;

-- Function: calendar_complete_interview(p_appointment uuid, p_note text)
CREATE OR REPLACE FUNCTION public.calendar_complete_interview(p_appointment uuid, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_appt public.crm_appointments%rowtype;
BEGIN
  SELECT * INTO v_appt
  FROM public.crm_appointments
  WHERE id = p_appointment
  FOR UPDATE;

  IF v_appt.id IS NULL THEN
    RAISE EXCEPTION 'Entrevista não encontrada';
  END IF;

  IF NOT public.calendar_can_access(v_appt.school_id, v_appt.teacher_id) THEN
    RAISE EXCEPTION 'Sem permissão para atualizar esta entrevista';
  END IF;

  UPDATE public.crm_appointments
  SET state = 'completed',
      finished_at = COALESCE(finished_at, now()),
      note = CASE WHEN p_note IS NOT NULL AND length(trim(p_note)) > 0 THEN trim(p_note) ELSE note END
  WHERE id = p_appointment;

  INSERT INTO public.crm_activities (school_id, lead_id, kind, title, details, actor_id)
  VALUES (
    v_appt.school_id,
    v_appt.lead_id,
    'appointment',
    'Entrevista realizada',
    COALESCE(NULLIF(trim(p_note), ''), 'Marcada como realizada pelo calendário'),
    auth.uid()
  );

  PERFORM public.crm_apply_trigger_for_lead(v_appt.school_id, v_appt.lead_id, 'interview_completed');
END;
$function$;

-- Function: calendar_contract_status_sync()
CREATE OR REPLACE FUNCTION public.calendar_contract_status_sync()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 IF NEW.status=OLD.status OR NOT EXISTS(SELECT 1 FROM public.calendar_lessons WHERE contract_id=NEW.id) THEN RETURN NEW; END IF;
 IF NEW.status='signed' THEN
  -- Reservas expiradas ou bloqueadas permanecem pendentes. Nunca recriar aula sem consentimento.
  UPDATE public.calendar_lessons SET status='needs_reschedule',scheduled_date=NULL,start_time=NULL,
   updated_at=now() WHERE contract_id=NEW.id AND status='reserved' AND reservation_expires_at<now();
  UPDATE public.calendar_lessons SET status='scheduled',reservation_expires_at=NULL,updated_at=now()
   WHERE contract_id=NEW.id AND status='reserved';
 ELSIF NEW.status IN ('void','closed','superseded') THEN
  UPDATE public.calendar_lessons SET status='cancelled',scheduled_date=NULL,start_time=NULL,
     reservation_expires_at=NULL,updated_at=now()
  WHERE contract_id=NEW.id AND status IN ('reserved','scheduled','needs_reschedule');
 END IF;
 RETURN NEW;
END; $function$;

-- Function: calendar_create_block(p_school uuid, p_teacher uuid, p_from date, p_to date, p_reason text, p_start time without time zone, p_end time without time zone)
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
$function$;

-- Function: calendar_create_invite(p_school uuid, p_teacher uuid)
CREATE OR REPLACE FUNCTION public.calendar_create_invite(p_school uuid, p_teacher uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE email_value text; secret text;
BEGIN
 IF NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN RAISE EXCEPTION 'Acesso administrativo necessario'; END IF;
 SELECT lower(t.email) INTO email_value FROM public.teachers t WHERE t.school_id=p_school AND t.id=p_teacher AND t.active;
 IF email_value IS NULL THEN RAISE EXCEPTION 'Cadastre um professor ativo com e-mail'; END IF;
 IF EXISTS(SELECT 1 FROM public.calendar_teacher_users WHERE school_id=p_school AND teacher_id=p_teacher) THEN
  RAISE EXCEPTION 'Este professor ja possui acesso ativo'; END IF;
 UPDATE public.calendar_teacher_invites SET revoked_at=now() WHERE school_id=p_school AND teacher_id=p_teacher AND redeemed_at IS NULL AND revoked_at IS NULL;
 secret:=encode(extensions.gen_random_bytes(32),'hex');
 INSERT INTO public.calendar_teacher_invites(school_id,teacher_id,email,token_hash,expires_at,created_by)
 VALUES(p_school,p_teacher,email_value,encode(extensions.digest(secret,'sha256'),'hex'),now()+interval '7 days',auth.uid());
 RETURN secret;
END; $function$;

-- Function: calendar_create_student_pause(p_school uuid, p_student uuid, p_from date, p_to date, p_reason text, p_mode text)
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

-- Function: calendar_deactivate_slot(p_slot uuid)
CREATE OR REPLACE FUNCTION public.calendar_deactivate_slot(p_slot uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE sl public.calendar_slots%ROWTYPE;
BEGIN
 SELECT * INTO sl FROM public.calendar_slots WHERE id=p_slot FOR UPDATE;
 IF NOT FOUND OR NOT public.calendar_can_manage(sl.school_id,sl.teacher_id) THEN RAISE EXCEPTION 'Horario nao encontrado'; END IF;
 IF EXISTS(SELECT 1 FROM public.calendar_lessons l WHERE l.teacher_id=sl.teacher_id AND l.status IN ('reserved','scheduled')
  AND l.scheduled_date>=(now() AT TIME ZONE 'America/Sao_Paulo')::date AND l.start_time=sl.start_time
  AND l.duration_minutes=sl.duration_minutes AND
   (l.scheduled_date=sl.slot_date OR (sl.slot_date IS NULL AND EXTRACT(DOW FROM l.scheduled_date)=sl.weekday))) THEN
  RAISE EXCEPTION 'Este horario possui aulas futuras; bloqueie o periodo e reagende cada aula primeiro'; END IF;
 UPDATE public.calendar_slots SET active=false WHERE id=p_slot;
END; $function$;

-- Function: calendar_delete_lesson(p_lesson uuid)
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
$function$;

-- Function: calendar_delete_slot(p_slot uuid)
CREATE OR REPLACE FUNCTION public.calendar_delete_slot(p_slot uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  sl public.calendar_slots%ROWTYPE;
BEGIN
  SELECT * INTO sl FROM public.calendar_slots WHERE id = p_slot FOR UPDATE;
  IF NOT FOUND OR NOT public.calendar_can_manage(sl.school_id, sl.teacher_id) THEN
    RAISE EXCEPTION 'Horario nao encontrado';
  END IF;
  IF EXISTS(
    SELECT 1 FROM public.calendar_lessons l
    WHERE l.teacher_id = sl.teacher_id
      AND l.status IN ('reserved', 'scheduled')
      AND l.scheduled_date >= (now() AT TIME ZONE 'America/Sao_Paulo')::date
      AND l.start_time = sl.start_time
      AND l.duration_minutes = sl.duration_minutes
      AND (l.scheduled_date = sl.slot_date OR (sl.slot_date IS NULL AND EXTRACT(DOW FROM l.scheduled_date) = sl.weekday))
  ) THEN
    RAISE EXCEPTION 'Este horario possui aulas futuras; bloqueie o periodo e reagende cada aula primeiro';
  END IF;
  UPDATE public.calendar_lessons SET slot_id = NULL WHERE slot_id = p_slot;
  DELETE FROM public.calendar_slots WHERE id = p_slot;
END;
$function$;

-- Function: calendar_edit_weekly_slot(p_slot uuid, p_weekday integer, p_start time without time zone, p_duration integer)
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
END $function$;

-- Function: calendar_estimate_remaining(p_school uuid, p_teacher uuid, p_slots uuid[], p_weekly_frequency integer, p_start date, p_cutover date, p_contracted integer)
CREATE OR REPLACE FUNCTION public.calendar_estimate_remaining(p_school uuid, p_teacher uuid, p_slots uuid[], p_weekly_frequency integer, p_start date, p_cutover date, p_contracted integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  calc_to date;
  curr_d date;
  total_days integer := 0;
  total_weeks integer := 0;
  extra_days integer := 0;
  predicted_count integer := 0;
  skipped_count integer := 0;
  valid_count integer := 0;
  estimated_balance integer := 0;
  slot_rec record;
  block_rec record;
  skipped_dates jsonb := '[]'::jsonb;
  blocks_hit_ids uuid[] := ARRAY[]::uuid[];
  blocks_not_hit jsonb := '[]'::jsonb;
  total_blocks_found integer := 0;
  is_approximate boolean := false;
  has_slots boolean := false;
  slot_hit boolean;
  first_hit_reason text;
  first_hit_scope text;
  first_hit_block uuid;
  freq integer;
  week_workdays_blocked integer;
  week_workdays_total integer;
  week_predicted integer;
  week_skipped integer;
BEGIN
  IF auth.role() <> 'service_role' AND auth.uid() IS NOT NULL AND NOT public.calendar_can_manage(p_school, p_teacher) AND NOT public.is_school_admin(p_school) THEN
    RAISE EXCEPTION 'Acesso negado';
  END IF;

  IF p_start IS NULL OR p_cutover IS NULL THEN
    RAISE EXCEPTION 'Datas de início e corte são obrigatórias';
  END IF;

  calc_to := p_cutover - 1;

  IF calc_to >= p_start THEN
    total_days := (calc_to - p_start) + 1;
    total_weeks := total_days / 7;
    extra_days := total_days % 7;
  ELSE
    total_days := 0;
    total_weeks := 0;
    extra_days := 0;
  END IF;

  -- Contar quantos blocos existem no período
  SELECT count(*) INTO total_blocks_found
  FROM public.calendar_blocks b
  WHERE b.school_id = p_school
    AND b.cancelled_at IS NULL
    AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
    AND b.start_date <= calc_to
    AND b.end_date >= p_start;

  has_slots := (p_slots IS NOT NULL AND cardinality(p_slots) > 0);

  IF total_days > 0 THEN
    IF has_slots THEN
      -- Algoritmo exato por horários cadastrados
      curr_d := p_start;
      WHILE curr_d <= calc_to LOOP
        FOR slot_rec IN
          SELECT s.id, s.start_time, s.duration_minutes
          FROM public.calendar_slots s
          WHERE s.id = ANY(p_slots)
            AND s.weekday = EXTRACT(DOW FROM curr_d)::integer
            AND s.active AND s.slot_date IS NULL
          ORDER BY s.start_time
        LOOP
          predicted_count := predicted_count + 1;
          slot_hit := false;
          first_hit_reason := NULL;
          first_hit_scope := NULL;
          first_hit_block := NULL;

          FOR block_rec IN
            SELECT b.id, b.teacher_id, b.reason, b.start_time, b.end_time
            FROM public.calendar_blocks b
            WHERE b.school_id = p_school
              AND b.cancelled_at IS NULL
              AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
              AND curr_d BETWEEN b.start_date AND b.end_date
            ORDER BY (b.teacher_id IS NULL) DESC
          LOOP
            IF block_rec.start_time IS NULL OR block_rec.end_time IS NULL THEN
              slot_hit := true;
            ELSIF slot_rec.start_time < block_rec.end_time
              AND (slot_rec.start_time + slot_rec.duration_minutes * interval '1 minute')::time > block_rec.start_time THEN
              slot_hit := true;
            END IF;

            IF slot_hit THEN
              IF first_hit_reason IS NULL THEN
                first_hit_reason := block_rec.reason;
                first_hit_scope := CASE WHEN block_rec.teacher_id IS NULL THEN 'school' ELSE 'teacher' END;
                first_hit_block := block_rec.id;
              END IF;
              IF NOT (block_rec.id = ANY(blocks_hit_ids)) THEN
                blocks_hit_ids := array_append(blocks_hit_ids, block_rec.id);
              END IF;
            END IF;
          END LOOP;

          IF slot_hit THEN
            skipped_count := skipped_count + 1;
            skipped_dates := skipped_dates || jsonb_build_array(jsonb_build_object(
              'date', curr_d,
              'time', to_char(slot_rec.start_time, 'HH24:MI'),
              'block_id', first_hit_block,
              'reason', first_hit_reason,
              'scope', first_hit_scope
            ));
          ELSE
            valid_count := valid_count + 1;
          END IF;
        END LOOP;
        curr_d := curr_d + 1;
      END LOOP;
    ELSE
      -- Algoritmo aproximado por frequência semanal (RN-04b / PA-14)
      is_approximate := true;
      freq := greatest(1, coalesce(p_weekly_frequency, 1));
      curr_d := p_start;

      WHILE curr_d <= calc_to LOOP
        -- Analisar semana a semana de segunda a domingo (ou pedaço de semana)
        week_workdays_total := 0;
        week_workdays_blocked := 0;

        FOR i IN 0..6 LOOP
          EXIT WHEN curr_d > calc_to;
          -- Dias úteis de segunda a sexta (DOW 1 a 5)
          IF EXTRACT(DOW FROM curr_d) BETWEEN 1 AND 5 THEN
            week_workdays_total := week_workdays_total + 1;
            IF EXISTS (
              SELECT 1 FROM public.calendar_blocks b
              WHERE b.school_id = p_school
                AND b.cancelled_at IS NULL
                AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
                AND curr_d BETWEEN b.start_date AND b.end_date
            ) THEN
              week_workdays_blocked := week_workdays_blocked + 1;
              FOR block_rec IN
                SELECT b.id, b.teacher_id, b.reason
                FROM public.calendar_blocks b
                WHERE b.school_id = p_school
                  AND b.cancelled_at IS NULL
                  AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
                  AND curr_d BETWEEN b.start_date AND b.end_date
              LOOP
                IF NOT (block_rec.id = ANY(blocks_hit_ids)) THEN
                  blocks_hit_ids := array_append(blocks_hit_ids, block_rec.id);
                END IF;
                skipped_dates := skipped_dates || jsonb_build_array(jsonb_build_object(
                  'date', curr_d,
                  'block_id', block_rec.id,
                  'reason', block_rec.reason,
                  'scope', CASE WHEN block_rec.teacher_id IS NULL THEN 'school' ELSE 'teacher' END
                ));
              END LOOP;
            END IF;
          END IF;
          curr_d := curr_d + 1;
          EXIT WHEN EXTRACT(DOW FROM (curr_d - 1)) = 0; -- Encerrou domingo
        END LOOP;

        IF week_workdays_total > 0 THEN
          week_predicted := freq;
          predicted_count := predicted_count + week_predicted;
          IF week_workdays_blocked >= week_workdays_total THEN
            week_skipped := week_predicted;
          ELSE
            week_skipped := least(week_predicted, week_workdays_blocked);
          END IF;
          skipped_count := skipped_count + week_skipped;
          valid_count := valid_count + (week_predicted - week_skipped);
        END IF;
      END LOOP;
    END IF;
  END IF;

  -- Bloqueios no período que não atingiram horários de aula
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', b.id,
    'from', b.start_date,
    'to', b.end_date,
    'reason', b.reason,
    'scope', CASE WHEN b.teacher_id IS NULL THEN 'school' ELSE 'teacher' END
  )), '[]'::jsonb)
  INTO blocks_not_hit
  FROM public.calendar_blocks b
  WHERE b.school_id = p_school
    AND b.cancelled_at IS NULL
    AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
    AND b.start_date <= calc_to
    AND b.end_date >= p_start
    AND NOT (b.id = ANY(blocks_hit_ids));

  estimated_balance := greatest(0, coalesce(p_contracted, 0) - valid_count);

  RETURN jsonb_build_object(
    'period_from', p_start,
    'period_to', calc_to,
    'days', total_days,
    'weeks', total_weeks,
    'extra_days', extra_days,
    'occurrences', predicted_count,
    'skipped', skipped_count,
    'valid', valid_count,
    'contracted', coalesce(p_contracted, 0),
    'estimate', estimated_balance,
    'raw_difference', (coalesce(p_contracted, 0) - valid_count),
    'skipped_dates', skipped_dates,
    'blocks_not_hit', blocks_not_hit,
    'no_blocks_warning', (total_blocks_found = 0),
    'approximate', is_approximate
  );
END;
$function$;

-- Function: calendar_expire_reservations(p_teacher uuid)
CREATE OR REPLACE FUNCTION public.calendar_expire_reservations(p_teacher uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 UPDATE public.calendar_lessons SET status='needs_reschedule',scheduled_date=NULL,start_time=NULL,updated_at=now()
 WHERE teacher_id=p_teacher AND status='reserved' AND reservation_expires_at<now();
END; $function$;

-- Function: calendar_explain_schedule_pending_reason(p_school uuid, p_student uuid, p_teacher uuid, p_slots uuid[], p_old_date date, p_w_start date, p_w_end date, p_search_start date, p_search_end date, p_contract_end date, p_ignore_lesson_ids uuid[])
CREATE OR REPLACE FUNCTION public.calendar_explain_schedule_pending_reason(p_school uuid, p_student uuid, p_teacher uuid, p_slots uuid[], p_old_date date, p_w_start date, p_w_end date, p_search_start date, p_search_end date, p_contract_end date, p_ignore_lesson_ids uuid[] DEFAULT '{}'::uuid[])
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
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

-- Function: calendar_interview_preview_v65(p_token_hash text, p_teacher uuid, p_start date, p_count integer, p_slots uuid[])
CREATE OR REPLACE FUNCTION public.calendar_interview_preview_v65(p_token_hash text, p_teacher uuid, p_start date, p_count integer, p_slots uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  iv record;
  day_ date;
  sl record;
  chosen jsonb := '[]'::jsonb;
  num integer := 0;
  attempt integer := 0;
  last_date date;
BEGIN
  SELECT id,school_id,teacher_id INTO iv
  FROM public.interview_invites
  WHERE token_hash = p_token_hash AND revoked_at IS NULL AND used_at IS NULL
    AND expires_at > now();
  IF NOT FOUND THEN RAISE EXCEPTION 'Convite invalido ou expirado'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.teachers t
      WHERE t.id = p_teacher AND t.school_id = iv.school_id AND t.active) THEN
    RAISE EXCEPTION 'Professor responsavel indisponivel nesta escola';
  END IF;
  IF p_count NOT BETWEEN 1 AND 500
     OR p_start IS NULL OR p_start < (now() AT TIME ZONE 'America/Sao_Paulo')::date - 366
     OR coalesce(cardinality(p_slots),0) NOT BETWEEN 1 AND 14
     OR cardinality(p_slots) <> (SELECT count(DISTINCT s) FROM unnest(p_slots) s)
  THEN RAISE EXCEPTION 'Escolha uma data e horarios validos'; END IF;
  IF (SELECT count(*) FROM public.calendar_slots s
      WHERE s.id = ANY(p_slots) AND s.school_id = iv.school_id
      AND s.teacher_id = p_teacher AND s.active AND s.slot_date IS NULL)
      <> cardinality(p_slots) THEN
    RAISE EXCEPTION 'Horarios invalidos para o professor responsavel';
  END IF;
  day_ := p_start;
  WHILE num < p_count AND attempt < 2192 LOOP
    FOR sl IN SELECT id,start_time,duration_minutes FROM public.calendar_slots
      WHERE id = ANY(p_slots) AND weekday = extract(dow FROM day_)
        AND active AND slot_date IS NULL ORDER BY start_time,id LOOP
      IF public.calendar_slot_available(iv.school_id,p_teacher,day_,sl.start_time,sl.duration_minutes,NULL) THEN
        chosen := chosen || jsonb_build_array(jsonb_build_object(
          'date',day_, 'time',to_char(sl.start_time,'HH24:MI'),
          'duration',sl.duration_minutes,'slot_id',sl.id));
        num := num + 1;
        last_date := day_;
        EXIT WHEN num = p_count;
      END IF;
    END LOOP;
    day_ := day_ + 1;
    attempt := attempt + 1;
  END LOOP;
  IF num < p_count THEN
    RAISE EXCEPTION 'Nao ha horarios livres suficientes. Confira recessos e aulas ja agendadas';
  END IF;
  RETURN jsonb_build_object('lessons',chosen,'end_date',last_date,'total',num);
END $function$;

-- Function: calendar_invite_preview(p_token text)
CREATE OR REPLACE FUNCTION public.calendar_invite_preview(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
      declare
        v_clean text := split_part(split_part(split_part(btrim(coalesce(p_token, '')), '#', 1), '&', 1), '?', 1);
        v_hash text;
        v_inv record;
        v_user record;
      begin
        if v_clean = '' then
          return null;
        end if;
        v_hash := encode(sha256(convert_to(v_clean, 'utf8')), 'hex');

        select
          i.id,
          i.school_id,
          i.teacher_id,
          i.used_at,
          i.expires_at,
          coalesce(i.email, t.email) as email,
          t.name as teacher_name,
          s.name as school_name
        into v_inv
        from public.calendar_teacher_invites i
        join public.teachers t on t.id = i.teacher_id
        join public.schools s on s.id = i.school_id
        where i.token_hash = v_hash
          and i.revoked_at is null
          and i.expires_at > now()
        limit 1;

        if not found then
          return null;
        end if;

        select u.id, (u.email_confirmed_at is not null) as email_confirmed
        into v_user
        from auth.users u
        where lower(btrim(u.email)) = lower(btrim(v_inv.email))
        limit 1;

        -- Mesmo que used_at já tenha sido preenchido (ex.: scanner de e-mail ou clique prévio),
        -- retornamos os metadados do convite dentro do prazo de validade para permitir login imediato.
        return jsonb_build_object(
          'school_id', v_inv.school_id,
          'school_name', v_inv.school_name,
          'teacher_id', v_inv.teacher_id,
          'teacher_name', v_inv.teacher_name,
          'email', v_inv.email,
          'already_used', (v_inv.used_at is not null),
          'account_exists', (v_user.id is not null),
          'email_confirmed', coalesce(v_user.email_confirmed, false)
        );
      end;
      $function$;

-- Function: calendar_is_blocked(p_school uuid, p_teacher uuid, p_day date, p_time time without time zone, p_minutes integer)
CREATE OR REPLACE FUNCTION public.calendar_is_blocked(p_school uuid, p_teacher uuid, p_day date, p_time time without time zone, p_minutes integer)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT EXISTS(SELECT 1 FROM public.calendar_blocks b WHERE b.school_id=p_school
  AND b.cancelled_at IS NULL AND (b.teacher_id IS NULL OR b.teacher_id=p_teacher) AND p_day BETWEEN b.start_date AND b.end_date
  AND (b.start_time IS NULL OR (p_time < b.end_time AND (p_time+p_minutes*interval '1 minute')::time > b.start_time)));
$function$;

-- Function: calendar_is_teacher(p_school uuid, p_teacher uuid)
CREATE OR REPLACE FUNCTION public.calendar_is_teacher(p_school uuid, p_teacher uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT EXISTS(SELECT 1 FROM public.calendar_teacher_users u JOIN public.teachers t
  ON t.id=u.teacher_id AND t.school_id=u.school_id
  WHERE u.user_id=(SELECT auth.uid()) AND u.school_id=p_school
    AND t.active AND (p_teacher IS NULL OR u.teacher_id=p_teacher));
$function$;

-- Function: calendar_list_blocks(p_school uuid, p_from date, p_to date, p_teacher uuid)
CREATE OR REPLACE FUNCTION public.calendar_list_blocks(p_school uuid, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date, p_teacher uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  blocks_json jsonb;
  isadmin boolean;
  own_teacher uuid;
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
    'id', b.id,
    'school_id', b.school_id,
    'teacher_id', b.teacher_id,
    'teacher_name', t.name,
    'from', b.start_date,
    'to', b.end_date,
    'start_date', b.start_date,
    'end_date', b.end_date,
    'start_time', to_char(b.start_time, 'HH24:MI'),
    'end_time', to_char(b.end_time, 'HH24:MI'),
    'reason', b.reason,
    'is_historical', b.is_historical,
    'source', b.source,
    'affected_count', coalesce(b.affected_count, 0),
    'affected_lessons', coalesce(b.affected_lessons, '[]'::jsonb),
    'created_at', b.created_at
  ) ORDER BY b.start_date DESC, b.created_at DESC), '[]'::jsonb)
  INTO blocks_json
  FROM public.calendar_blocks b
  LEFT JOIN public.teachers t ON t.id = b.teacher_id
  WHERE b.school_id = p_school
    AND b.cancelled_at IS NULL
    AND (isadmin OR b.teacher_id IS NULL OR b.teacher_id = own_teacher)
    AND (p_teacher IS NULL OR b.teacher_id IS NULL OR b.teacher_id = p_teacher)
    AND (p_from IS NULL OR b.end_date >= p_from)
    AND (p_to IS NULL OR b.start_date <= p_to);

  RETURN blocks_json;
END;
$function$;

-- Function: calendar_list_student_pauses(p_school uuid, p_student uuid, p_from date, p_to date)
CREATE OR REPLACE FUNCTION public.calendar_list_student_pauses(p_school uuid, p_student uuid DEFAULT NULL::uuid, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date)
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

-- Function: calendar_my_access()
CREATE OR REPLACE FUNCTION public.calendar_my_access()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT coalesce(jsonb_agg(jsonb_build_object('school_id',u.school_id,'school_name',s.name,
    'teacher_id',u.teacher_id,'teacher_name',t.name) ORDER BY s.name),'[]'::jsonb)
 FROM public.calendar_teacher_users u JOIN public.schools s ON s.id=u.school_id
 JOIN public.teachers t ON t.id=u.teacher_id AND t.school_id=u.school_id
 WHERE u.user_id=auth.uid() AND t.active AND s.deletion_requested_at IS NULL
 AND public.has_active_school_license(u.school_id);
$function$;

-- Function: calendar_overview(p_school uuid, p_from date, p_to date, p_teacher uuid)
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

-- Function: calendar_preview(p_school uuid, p_teacher uuid, p_start date, p_count integer, p_slots uuid[], p_end_date date, p_mode text)
CREATE OR REPLACE FUNCTION public.calendar_preview(p_school uuid, p_teacher uuid, p_start date, p_count integer DEFAULT NULL::integer, p_slots uuid[] DEFAULT NULL::uuid[], p_end_date date DEFAULT NULL::date, p_mode text DEFAULT 'package'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  d date;
  sl record;
  chosen jsonb := '[]'::jsonb;
  n integer := 0;
  attempts integer := 0;
  last_date date;
  last_in_contract date;
  effective_mode text := coalesce(p_mode, 'package');
  fit_n integer := 0;
  overflow_n integer := 0;
  skipped_arr jsonb := '[]'::jsonb;
  sim_makeup_sched integer := 0;
  sim_makeup_unsched integer := 0;
  sim_after_end_date date;
  d_sim date;
  overflow_left integer;
  blk_reason text;
BEGIN
  IF auth.role() <> 'service_role' AND auth.uid() IS NOT NULL AND (NOT public.calendar_can_manage(p_school, p_teacher) OR NOT public.has_active_school_license(p_school)) THEN
    RAISE EXCEPTION 'Sem acesso ao calendario deste professor';
  END IF;

  IF p_start IS NULL OR p_start < (now() AT TIME ZONE 'America/Sao_Paulo')::date - 366
     OR coalesce(cardinality(p_slots), 0) NOT BETWEEN 1 AND 14 THEN
    RAISE EXCEPTION 'Selecione de 1 a 14 horarios e um periodo valido';
  END IF;

  IF (SELECT count(*) FROM public.calendar_slots WHERE id = ANY(p_slots) AND school_id = p_school AND teacher_id = p_teacher
      AND active AND slot_date IS NULL) <> cardinality(p_slots) THEN
    RAISE EXCEPTION 'Horarios inexistentes, inativos ou de outro professor';
  END IF;

  d := p_start;

  IF effective_mode = 'recurrence' THEN
    IF p_end_date IS NULL OR p_end_date < p_start THEN
      RAISE EXCEPTION 'Data final de contrato invalida para matricula por recorrencia';
    END IF;

    WHILE d <= p_end_date AND attempts < 2192 LOOP
      FOR sl IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
        WHERE id = ANY(p_slots) AND weekday = EXTRACT(DOW FROM d) AND active AND slot_date IS NULL ORDER BY start_time
      LOOP
        IF public.calendar_slot_available(p_school, p_teacher, d, sl.start_time, sl.duration_minutes, NULL) THEN
          chosen := chosen || jsonb_build_array(jsonb_build_object(
            'date', d,
            'time', to_char(sl.start_time, 'HH24:MI'),
            'duration', sl.duration_minutes,
            'slot_id', sl.id
          ));
          n := n + 1;
          last_date := d;
        ELSE
          SELECT reason INTO blk_reason FROM public.calendar_blocks b
          WHERE b.school_id = p_school AND b.cancelled_at IS NULL
            AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
            AND d BETWEEN b.start_date AND b.end_date
            AND (b.start_time IS NULL OR (sl.start_time < b.end_time AND (sl.start_time + sl.duration_minutes * interval '1 minute')::time > b.start_time))
          LIMIT 1;
          IF blk_reason IS NOT NULL THEN
            skipped_arr := skipped_arr || jsonb_build_array(jsonb_build_object('date', d, 'reason', blk_reason));
          END IF;
        END IF;
      END LOOP;
      d := d + 1;
      attempts := attempts + 1;
    END LOOP;

    RETURN jsonb_build_object(
      'lessons', chosen,
      'end_date', coalesce(last_date, p_end_date),
      'total', n,
      'fit_count', n,
      'overflow_count', 0,
      'last_date_in_contract', last_date,
      'skipped_dates', skipped_arr
    );

  ELSIF effective_mode = 'ongoing' THEN
    IF p_end_date IS NULL OR p_end_date < p_start THEN
      RAISE EXCEPTION 'Data final de contrato invalida para matricula em andamento';
    END IF;

    IF p_count IS NULL OR p_count < 0 THEN
      RAISE EXCEPTION 'Saldo de aulas restantes invalido';
    END IF;

    WHILE d <= p_end_date AND n < p_count AND attempts < 2192 LOOP
      FOR sl IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
        WHERE id = ANY(p_slots) AND weekday = EXTRACT(DOW FROM d) AND active AND slot_date IS NULL ORDER BY start_time
      LOOP
        IF public.calendar_slot_available(p_school, p_teacher, d, sl.start_time, sl.duration_minutes, NULL) THEN
          chosen := chosen || jsonb_build_array(jsonb_build_object(
            'date', d,
            'time', to_char(sl.start_time, 'HH24:MI'),
            'duration', sl.duration_minutes,
            'slot_id', sl.id
          ));
          n := n + 1;
          last_date := d;
          last_in_contract := d;
          EXIT WHEN n = p_count;
        ELSE
          SELECT reason INTO blk_reason FROM public.calendar_blocks b
          WHERE b.school_id = p_school AND b.cancelled_at IS NULL
            AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
            AND d BETWEEN b.start_date AND b.end_date
            AND (b.start_time IS NULL OR (sl.start_time < b.end_time AND (sl.start_time + sl.duration_minutes * interval '1 minute')::time > b.start_time))
          LIMIT 1;
          IF blk_reason IS NOT NULL THEN
            skipped_arr := skipped_arr || jsonb_build_array(jsonb_build_object('date', d, 'reason', blk_reason));
          END IF;
        END IF;
      END LOOP;
      d := d + 1;
      attempts := attempts + 1;
    END LOOP;

    fit_n := n;
    overflow_n := greatest(0, p_count - fit_n);

    -- Simulação dos destinos para excedentes se houver
    IF overflow_n > 0 THEN
      -- 1. Simulação Repor após término (sem limite rígido de 30 dias)
      d_sim := p_end_date + 1;
      overflow_left := overflow_n;

      WHILE d_sim <= (p_end_date + 730) AND overflow_left > 0 LOOP
        FOR sl IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
          WHERE id = ANY(p_slots) AND weekday = EXTRACT(DOW FROM d_sim) AND active AND slot_date IS NULL ORDER BY start_time
        LOOP
          IF public.calendar_slot_available(p_school, p_teacher, d_sim, sl.start_time, sl.duration_minutes, NULL) THEN
            sim_makeup_sched := sim_makeup_sched + 1;
            overflow_left := overflow_left - 1;
            EXIT WHEN overflow_left = 0;
          END IF;
        END LOOP;
        d_sim := d_sim + 1;
      END LOOP;
      sim_makeup_unsched := overflow_n - sim_makeup_sched;

      -- 2. Simulação Agendar após o fim (after_end)
      d_sim := p_end_date + 1;
      overflow_left := overflow_n;
      WHILE overflow_left > 0 AND d_sim <= (p_end_date + 730) LOOP
        FOR sl IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
          WHERE id = ANY(p_slots) AND weekday = EXTRACT(DOW FROM d_sim) AND active AND slot_date IS NULL ORDER BY start_time
        LOOP
          IF public.calendar_slot_available(p_school, p_teacher, d_sim, sl.start_time, sl.duration_minutes, NULL) THEN
            sim_after_end_date := d_sim;
            overflow_left := overflow_left - 1;
            EXIT WHEN overflow_left = 0;
          END IF;
        END LOOP;
        d_sim := d_sim + 1;
      END LOOP;
    END IF;

    RETURN jsonb_build_object(
      'lessons', chosen,
      'end_date', coalesce(last_in_contract, p_end_date),
      'total', fit_n,
      'fit_count', fit_n,
      'overflow_count', overflow_n,
      'last_date_in_contract', last_in_contract,
      'skipped_dates', skipped_arr,
      'overflow_simulation', jsonb_build_object(
        'after_end_last_date', sim_after_end_date,
        'makeup_scheduled', sim_makeup_sched,
        'makeup_unscheduled', sim_makeup_unsched
      )
    );

  ELSE
    -- Package mode (default)
    IF p_count IS NULL OR p_count NOT BETWEEN 1 AND 500 THEN
      RAISE EXCEPTION 'Quantidade de aulas invalida (1 a 500)';
    END IF;

    WHILE n < p_count AND attempts < 2192 LOOP
      FOR sl IN SELECT id, start_time, duration_minutes FROM public.calendar_slots
        WHERE id = ANY(p_slots) AND weekday = EXTRACT(DOW FROM d) AND active AND slot_date IS NULL ORDER BY start_time
      LOOP
        IF public.calendar_slot_available(p_school, p_teacher, d, sl.start_time, sl.duration_minutes, NULL) THEN
          chosen := chosen || jsonb_build_array(jsonb_build_object(
            'date', d,
            'time', to_char(sl.start_time, 'HH24:MI'),
            'duration', sl.duration_minutes,
            'slot_id', sl.id
          ));
          n := n + 1;
          last_date := d;
          EXIT WHEN n = p_count;
        ELSE
          SELECT reason INTO blk_reason FROM public.calendar_blocks b
          WHERE b.school_id = p_school AND b.cancelled_at IS NULL
            AND (b.teacher_id IS NULL OR b.teacher_id = p_teacher)
            AND d BETWEEN b.start_date AND b.end_date
            AND (b.start_time IS NULL OR (sl.start_time < b.end_time AND (sl.start_time + sl.duration_minutes * interval '1 minute')::time > b.start_time))
          LIMIT 1;
          IF blk_reason IS NOT NULL THEN
            skipped_arr := skipped_arr || jsonb_build_array(jsonb_build_object('date', d, 'reason', blk_reason));
          END IF;
        END IF;
      END LOOP;
      d := d + 1;
      attempts := attempts + 1;
    END LOOP;

    IF n < p_count THEN
      RAISE EXCEPTION 'Nao existem horarios livres suficientes no intervalo de calculo. Verifique ferias, grade e outros alunos.';
    END IF;

    RETURN jsonb_build_object(
      'lessons', chosen,
      'end_date', last_date,
      'total', n,
      'fit_count', n,
      'overflow_count', 0,
      'last_date_in_contract', last_date,
      'skipped_dates', skipped_arr
    );
  END IF;
END;
$function$;

-- Function: calendar_preview_student_schedule_change(p_school uuid, p_student uuid, p_teacher uuid, p_slots uuid[], p_from_date date, p_until_date date)
CREATE OR REPLACE FUNCTION public.calendar_preview_student_schedule_change(p_school uuid, p_student uuid, p_teacher uuid, p_slots uuid[], p_from_date date DEFAULT NULL::date, p_until_date date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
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

-- Function: calendar_record_lesson(p_lesson uuid, p_status text, p_note text)
CREATE OR REPLACE FUNCTION public.calendar_record_lesson(p_lesson uuid, p_status text, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE l public.calendar_lessons%ROWTYPE;
BEGIN
 SELECT * INTO l FROM public.calendar_lessons WHERE id=p_lesson FOR UPDATE;
 IF NOT FOUND OR NOT public.calendar_can_manage(l.school_id,l.teacher_id) THEN RAISE EXCEPTION 'Aula indisponivel'; END IF;
 IF l.status<>'scheduled' OR p_status NOT IN ('completed','absent_consumed','needs_reschedule') THEN
  RAISE EXCEPTION 'Esta aula nao admite alteracao de presenca'; END IF;
 IF l.scheduled_date>(now() AT TIME ZONE 'America/Sao_Paulo')::date THEN RAISE EXCEPTION 'Nao e possivel dar presenca em aula futura'; END IF;
 INSERT INTO public.calendar_lesson_history(school_id,lesson_id,actor_id,event,old_date,old_time,note)
 VALUES(l.school_id,l.id,auth.uid(),CASE p_status WHEN 'completed' THEN 'completed' WHEN 'absent_consumed' THEN 'absence_charged' ELSE 'absence_makeup' END,
 l.scheduled_date,l.start_time,nullif(left(coalesce(p_note,''),300),''));
 UPDATE public.calendar_lessons SET status=p_status,
 scheduled_date=CASE WHEN p_status='needs_reschedule' THEN NULL ELSE scheduled_date END,
 start_time=CASE WHEN p_status='needs_reschedule' THEN NULL ELSE start_time END,
 updated_at=now() WHERE id=p_lesson;
END; $function$;

-- Function: calendar_reschedule(p_lesson uuid, p_date date, p_time time without time zone, p_note text)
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

-- Function: calendar_revoke_teacher_access(p_school uuid, p_teacher uuid)
CREATE OR REPLACE FUNCTION public.calendar_revoke_teacher_access(p_school uuid, p_teacher uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 IF NOT public.is_school_admin(p_school) THEN RAISE EXCEPTION 'Somente o administrador pode revogar acesso'; END IF;
 DELETE FROM public.calendar_teacher_users WHERE school_id=p_school AND teacher_id=p_teacher;
 UPDATE public.calendar_teacher_invites SET revoked_at=now()
 WHERE school_id=p_school AND teacher_id=p_teacher AND redeemed_at IS NULL AND revoked_at IS NULL;
END; $function$;

-- Function: calendar_seed_contract()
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
$function$;

-- Function: calendar_skip_lesson(p_lesson uuid, p_note text, p_dry_run boolean)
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

-- Function: calendar_slot_available(p_school uuid, p_teacher uuid, p_day date, p_time time without time zone, p_minutes integer, p_exclude_lesson uuid)
CREATE OR REPLACE FUNCTION public.calendar_slot_available(p_school uuid, p_teacher uuid, p_day date, p_time time without time zone, p_minutes integer, p_exclude_lesson uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF p_day IS NULL OR p_time IS NULL OR p_minutes NOT BETWEEN 15 AND 240
    OR EXTRACT(EPOCH FROM p_time)/60+p_minutes>1440 THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.calendar_slots s WHERE s.school_id=p_school AND s.teacher_id=p_teacher
   AND s.active AND s.start_time=p_time AND s.duration_minutes=p_minutes
   AND (s.slot_date=p_day OR (s.slot_date IS NULL AND s.weekday=extract(dow FROM p_day)))) THEN RETURN false; END IF;
  IF public.calendar_is_blocked(p_school,p_teacher,p_day,p_time,p_minutes) THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM public.calendar_lessons l WHERE l.school_id=p_school AND l.teacher_id=p_teacher
    AND l.id IS DISTINCT FROM p_exclude_lesson AND l.scheduled_date=p_day
    AND l.status IN ('reserved','scheduled','completed','absent_consumed')
    AND (l.status<>'reserved' OR l.reservation_expires_at>=now())
    AND l.start_time < (p_time+p_minutes*interval '1 minute')::time
    AND (l.start_time+l.duration_minutes*interval '1 minute')::time>p_time) THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM public.crm_appointments a WHERE a.school_id=p_school AND a.teacher_id=p_teacher
    AND a.state='scheduled'
    AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date=p_day
    AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time < (p_time+p_minutes*interval '1 minute')::time
    AND ((a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time+coalesce(a.duration_minutes,30)*interval '1 minute')::time>p_time) THEN RETURN false; END IF;
  RETURN true;
END;
$function$;

-- Function: calendar_slot_edit_impact(p_slot uuid)
CREATE OR REPLACE FUNCTION public.calendar_slot_edit_impact(p_slot uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE s public.calendar_slots%ROWTYPE; n integer; students integer;
BEGIN
 SELECT * INTO s FROM public.calendar_slots WHERE id=p_slot AND active AND slot_date IS NULL;
 IF NOT FOUND OR NOT public.calendar_can_manage(s.school_id,s.teacher_id) THEN RAISE EXCEPTION 'Horario indisponivel'; END IF;
 SELECT count(*),count(DISTINCT coalesce(c.student_id,l.contract_id)) INTO n,students
 FROM public.calendar_lessons l JOIN public.contracts c ON c.id=l.contract_id
 WHERE l.slot_id=s.id AND NOT l.manual_override
   AND l.status IN ('scheduled','reserved') AND l.scheduled_date >= (now() AT TIME ZONE 'America/Sao_Paulo')::date;
 RETURN jsonb_build_object('lessons',n,'students',students,'teacher_id',s.teacher_id);
END $function$;

-- Function: calendar_student_pause_impact(p_school uuid, p_student uuid, p_from date, p_to date, p_mode text)
CREATE OR REPLACE FUNCTION public.calendar_student_pause_impact(p_school uuid, p_student uuid, p_from date, p_to date, p_mode text DEFAULT 'push'::text)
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
  current_end_date := CASE WHEN nullif(c.terms->>'end_date', '') IS NOT NULL THEN (c.terms->>'end_date')::date ELSE NULL END;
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
      IF sim_item IS NOT NULL AND (current_end_date IS NULL OR (sim_item->>'date')::date <= current_end_date) THEN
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
    'contract_end_date', current_end_date,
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

-- Function: calendar_student_profile(p_school uuid, p_student uuid)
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

-- Function: calendar_student_teacher_on_contract()
CREATE OR REPLACE FUNCTION public.calendar_student_teacher_on_contract()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  chosen_teacher uuid;
  current_teacher uuid;
  current_teacher2 uuid;
  prior_signed boolean;
  slots_arr uuid[];
BEGIN
 IF (NEW.student_id IS NULL AND NEW.student2_id IS NULL)
  OR NEW.status NOT IN ('signed','pre_enrolled','ready_manual')
  OR NEW.terms->>'teacher_id' IS NULL THEN RETURN NEW; END IF;

 IF TG_OP='UPDATE' THEN
  IF OLD.student_id IS NOT DISTINCT FROM NEW.student_id
     AND OLD.student2_id IS NOT DISTINCT FROM NEW.student2_id
     AND OLD.status=NEW.status THEN
   RETURN NEW;
  END IF;
 END IF;

 chosen_teacher:=(NEW.terms->>'teacher_id')::uuid;
 IF NOT EXISTS(SELECT 1 FROM public.teachers t WHERE t.school_id=NEW.school_id AND t.id=chosen_teacher) THEN
  RAISE EXCEPTION 'Professor do contrato nao pertence a escola'; END IF;

 IF NEW.terms->'calendar_v6' IS NOT NULL THEN
   slots_arr := ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(
      coalesce(NEW.terms->'calendar_v6'->'slot_ids','[]'::jsonb)) AS x(value));
 END IF;

 -- Aluno 1
 IF NEW.student_id IS NOT NULL THEN
   SELECT s.calendar_teacher_id INTO current_teacher FROM public.students s
    WHERE s.id=NEW.student_id AND s.school_id=NEW.school_id FOR UPDATE;
   IF FOUND THEN
     SELECT EXISTS(SELECT 1 FROM public.contracts c WHERE c.school_id=NEW.school_id
      AND (c.student_id=NEW.student_id OR c.student2_id=NEW.student_id)
      AND c.id<>NEW.id
      AND (NEW.previous_contract_id IS NULL OR c.id<>NEW.previous_contract_id)
      AND c.status='signed'
      AND c.terms->'calendar_v6' IS NOT NULL) INTO prior_signed;
     IF current_teacher IS DISTINCT FROM chosen_teacher AND prior_signed AND NEW.previous_contract_id IS NULL THEN
      RAISE EXCEPTION 'O aluno 1 desta matricula usa outro professor. Transfira o aluno no calendario primeiro'; END IF;
     IF NEW.terms->'calendar_v6' IS NOT NULL AND (TG_OP='INSERT' OR OLD.student_id IS DISTINCT FROM NEW.student_id OR (OLD.status IS DISTINCT FROM NEW.status AND NEW.status='signed')) THEN
       -- Se for rematrícula futura ainda não iniciada e não assinada, preserva o professor do contrato em vigor até assinar/iniciar
       IF NEW.status='signed' OR current_teacher IS NULL OR NOT prior_signed THEN
         UPDATE public.students SET calendar_teacher_id=chosen_teacher, calendar_slot_ids=slots_arr
         WHERE id=NEW.student_id AND school_id=NEW.school_id;
       END IF;
     ELSIF current_teacher IS NULL OR NEW.status='signed' THEN
       UPDATE public.students SET calendar_teacher_id=chosen_teacher
       WHERE id=NEW.student_id AND school_id=NEW.school_id;
     END IF;
   END IF;
 END IF;

 -- Aluno 2 (Dupla)
 IF NEW.student2_id IS NOT NULL THEN
   SELECT s.calendar_teacher_id INTO current_teacher2 FROM public.students s
    WHERE s.id=NEW.student2_id AND s.school_id=NEW.school_id FOR UPDATE;
   IF FOUND THEN
     SELECT EXISTS(SELECT 1 FROM public.contracts c WHERE c.school_id=NEW.school_id
      AND (c.student_id=NEW.student2_id OR c.student2_id=NEW.student2_id)
      AND c.id<>NEW.id
      AND (NEW.previous_contract_id IS NULL OR c.id<>NEW.previous_contract_id)
      AND c.status='signed'
      AND c.terms->'calendar_v6' IS NOT NULL) INTO prior_signed;
     IF current_teacher2 IS DISTINCT FROM chosen_teacher AND prior_signed AND NEW.previous_contract_id IS NULL THEN
      RAISE EXCEPTION 'O aluno 2 desta matricula usa outro professor. Transfira o aluno no calendario primeiro'; END IF;
     IF NEW.terms->'calendar_v6' IS NOT NULL AND (TG_OP='INSERT' OR OLD.student2_id IS DISTINCT FROM NEW.student2_id OR (OLD.status IS DISTINCT FROM NEW.status AND NEW.status='signed')) THEN
       IF NEW.status='signed' OR current_teacher2 IS NULL OR NOT prior_signed THEN
         UPDATE public.students SET calendar_teacher_id=chosen_teacher, calendar_slot_ids=slots_arr
         WHERE id=NEW.student2_id AND school_id=NEW.school_id;
       END IF;
     ELSIF current_teacher2 IS NULL OR NEW.status='signed' THEN
       UPDATE public.students SET calendar_teacher_id=chosen_teacher
       WHERE id=NEW.student2_id AND school_id=NEW.school_id;
     END IF;
   END IF;
 END IF;

 RETURN NEW;
END;
$function$;

-- Function: calendar_teacher_email_changed()
CREATE OR REPLACE FUNCTION public.calendar_teacher_email_changed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 IF lower(coalesce(OLD.email,'')) IS DISTINCT FROM lower(coalesce(NEW.email,'')) THEN
  DELETE FROM public.calendar_teacher_users WHERE school_id=NEW.school_id AND teacher_id=NEW.id;
  UPDATE public.calendar_teacher_invites SET revoked_at=now()
   WHERE school_id=NEW.school_id AND teacher_id=NEW.id AND redeemed_at IS NULL AND revoked_at IS NULL;
 END IF;
 RETURN NEW;
END; $function$;

-- Function: calendar_unrecorded_lessons(p_school uuid, p_teacher uuid, p_student uuid, p_limit integer)
CREATE OR REPLACE FUNCTION public.calendar_unrecorded_lessons(p_school uuid, p_teacher uuid DEFAULT NULL::uuid, p_student uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 200)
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

-- Function: calendar_update_my_teacher_name(p_school uuid, p_name text)
CREATE OR REPLACE FUNCTION public.calendar_update_my_teacher_name(p_school uuid, p_name text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_teacher uuid; v_name text := btrim(coalesce(p_name,''));
BEGIN
 IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Acesso nao autenticado'; END IF;
 IF length(v_name)<2 OR length(v_name)>120 THEN RAISE EXCEPTION 'Nome invalido'; END IF;
 SELECT c.teacher_id INTO v_teacher FROM public.calendar_teacher_users c
 WHERE c.school_id=p_school AND c.user_id=auth.uid();
 IF v_teacher IS NULL THEN RAISE EXCEPTION 'Voce nao possui perfil docente nesta escola'; END IF;
 UPDATE public.teachers SET name=v_name WHERE id=v_teacher AND school_id=p_school AND active;
 IF NOT FOUND THEN RAISE EXCEPTION 'Professor indisponivel'; END IF;
END; $function$;

-- Function: calendar_update_student_schedule(p_school uuid, p_student uuid, p_teacher uuid, p_slots uuid[], p_from_date date, p_until_date date)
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

-- Function: calendar_weekly_roster(p_school uuid, p_teacher uuid)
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

-- Function: calendar_year_summary(p_school uuid, p_year integer, p_teacher uuid, p_student uuid)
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

-- Function: can_read_legacy_contract_file(p_path text)
CREATE OR REPLACE FUNCTION public.can_read_legacy_contract_file(p_path text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT EXISTS(SELECT 1 FROM public.legacy_contract_files l
               WHERE l.path=p_path AND public.is_school_member(l.school_id));
$function$;

-- Function: cancel_pending_enrollment(p_school uuid, p_enrollment_id uuid)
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

-- Function: cancel_school_deletion(p_school uuid)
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

-- Function: close_enrollment(p_contract_id uuid, p_closure_type text, p_closed_date date, p_reason text)
CREATE OR REPLACE FUNCTION public.close_enrollment(p_contract_id uuid, p_closure_type text DEFAULT 'cancelled'::text, p_closed_date date DEFAULT NULL::date, p_reason text DEFAULT NULL::text)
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

-- Function: close_prior_student_contracts(p_school uuid, p_student_ids uuid[], p_reason text)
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

-- Function: confirm_manual_contract(p_contract_id uuid)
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
$function$;

-- Function: count_active_school_students(p_school uuid)
CREATE OR REPLACE FUNCTION public.count_active_school_students(p_school uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT count(DISTINCT s.id)::integer
  FROM public.students s
  LEFT JOIN public.contracts c ON c.student_id = s.id AND c.status = 'signed'
    AND (c.terms->>'end_date' IS NULL OR (c.terms->>'end_date')::date >= (now() AT TIME ZONE 'America/Sao_Paulo')::date)
  WHERE s.school_id = p_school
    AND (c.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM public.contracts c2 WHERE c2.student_id = s.id));
$function$;

-- Function: count_active_school_teachers(p_school uuid)
CREATE OR REPLACE FUNCTION public.count_active_school_teachers(p_school uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT count(*)::integer
  FROM public.teachers
  WHERE school_id = p_school AND active IS NOT FALSE;
$function$;

-- Function: create_school(p_name text)
CREATE OR REPLACE FUNCTION public.create_school(p_name text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE sid uuid;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.school_members WHERE user_id=(SELECT auth.uid()) AND role='admin') THEN
  RAISE EXCEPTION 'Apenas administradores podem cadastrar escolas';
 END IF;
 IF p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 2 AND 120 THEN
  RAISE EXCEPTION 'Nome da escola deve ter entre 2 e 120 caracteres';
 END IF;
 INSERT INTO public.schools(name,created_by) VALUES (btrim(p_name),auth.uid()) RETURNING id INTO sid;
 INSERT INTO public.school_members(school_id,user_id,role) VALUES(sid,auth.uid(),'admin');
 INSERT INTO public.school_settings(school_id,owner_name) VALUES(sid,'');
 RETURN sid;
END; $function$;

-- Function: crm_apply_trigger_for_lead(p_school uuid, p_lead uuid, p_trigger text)
CREATE OR REPLACE FUNCTION public.crm_apply_trigger_for_lead(p_school uuid, p_lead uuid, p_trigger text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_col_id uuid;
BEGIN
  IF p_school IS NULL OR p_lead IS NULL OR p_trigger IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT id INTO v_col_id
  FROM public.crm_pipeline_columns
  WHERE school_id = p_school
    AND auto_trigger = p_trigger
  ORDER BY position ASC, created_at ASC
  LIMIT 1;

  IF v_col_id IS NOT NULL THEN
    UPDATE public.leads
    SET crm_column_id = v_col_id,
        updated_at = now()
    WHERE id = p_lead
      AND school_id = p_school
      AND crm_column_id IS DISTINCT FROM v_col_id;
  END IF;

  RETURN v_col_id;
END;
$function$;

-- Function: crm_contract_sent()
CREATE OR REPLACE FUNCTION public.crm_contract_sent()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
 IF (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) AND
    NEW.status IN ('sent','pre_enrolled','ready_manual') THEN
  UPDATE public.leads SET crm_stage=CASE NEW.status
   WHEN 'sent' THEN 'pre_matricula_enviada'
   WHEN 'pre_enrolled' THEN 'pre_matricula_feita'
   WHEN 'ready_manual' THEN 'contrato_gerado' END
  WHERE id=NEW.lead_id AND crm_outcome='open';
 END IF;
 RETURN NEW;
END;$function$;

-- Function: crm_delete_lead(p_school uuid, p_lead uuid)
CREATE OR REPLACE FUNCTION public.crm_delete_lead(p_school uuid, p_lead uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_lead public.leads%ROWTYPE;
  v_interviews_count integer := 0;
  v_invites_count integer := 0;
  v_followups_count integer := 0;
  v_appts_count integer := 0;
  v_acts_count integer := 0;
BEGIN
  IF p_school IS NULL OR p_lead IS NULL THEN
    RAISE EXCEPTION 'Parametros obrigatorios ausentes';
  END IF;

  IF auth.role() <> 'service_role' THEN
    IF auth.uid() IS NULL OR NOT public.is_school_admin(p_school) THEN
      RAISE EXCEPTION 'Acesso negado: somente administradores da escola podem excluir leads';
    END IF;
    IF NOT public.has_active_school_license(p_school) THEN
      RAISE EXCEPTION 'Licenca inativa para esta escola';
    END IF;
  END IF;

  SELECT * INTO v_lead
  FROM public.leads
  WHERE id = p_lead AND school_id = p_school
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead nao encontrado nesta escola';
  END IF;

  IF v_lead.status = 'convertido'
     OR EXISTS (SELECT 1 FROM public.students s WHERE s.school_id = p_school AND s.lead_id = p_lead)
     OR EXISTS (SELECT 1 FROM public.contracts c WHERE c.school_id = p_school AND c.lead_id = p_lead) THEN
    RAISE EXCEPTION 'Este lead já virou aluno/matrícula e não pode ser excluído. Para tirá-lo do quadro, use Não convertido ou Fechado.';
  END IF;

  SELECT count(*) INTO v_interviews_count FROM public.interviews WHERE school_id = p_school AND lead_id = p_lead;
  SELECT count(*) INTO v_invites_count FROM public.interview_invites WHERE school_id = p_school AND lead_id = p_lead;
  SELECT count(*) INTO v_followups_count FROM public.crm_followups WHERE lead_id = p_lead;
  SELECT count(*) INTO v_appts_count FROM public.crm_appointments WHERE lead_id = p_lead;
  SELECT count(*) INTO v_acts_count FROM public.crm_activities WHERE lead_id = p_lead;

  -- interviews tem ON DELETE RESTRICT -> apagar antes do lead
  DELETE FROM public.interviews WHERE school_id = p_school AND lead_id = p_lead;
  DELETE FROM public.interview_invites WHERE school_id = p_school AND lead_id = p_lead;
  -- crm_followups, crm_appointments e crm_activities saem via ON DELETE CASCADE
  DELETE FROM public.leads WHERE id = p_lead AND school_id = p_school;

  RETURN jsonb_build_object(
    'deleted', true,
    'lead_id', p_lead,
    'deleted_interviews', v_interviews_count,
    'deleted_invites', v_invites_count,
    'deleted_followups', v_followups_count,
    'deleted_appointments', v_appts_count,
    'deleted_activities', v_acts_count
  );
END;
$function$;

-- Function: crm_import_leads(p_school uuid, p_rows jsonb)
CREATE OR REPLACE FUNCTION public.crm_import_leads(p_school uuid, p_rows jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_actor uuid;
  v_init_col uuid;
  v_row jsonb;
  v_idx integer := 0;
  v_linha text;
  v_name text;
  v_norm_name text;
  v_phone text;
  v_phone_digits text;
  v_ref text;
  v_outcome text;
  v_col_id uuid;
  v_req_col uuid;
  v_loss_reason text;
  v_status_orig text;
  v_source text;
  v_service text;
  v_region text;
  v_guardian text;
  v_obs text;
  v_motivo text;
  v_raw_first text;
  v_raw_last text;
  v_raw_ret text;
  v_ret_feito text;
  v_first_date date;
  v_last_date date;
  v_ret_date date;
  v_ret_done boolean;
  v_parsed_date date;
  v_date_valid boolean;
  v_y integer;
  v_m integer;
  v_d integer;
  v_lead_id uuid;
  v_imported integer := 0;
  v_duplicates integer := 0;
  v_failed jsonb := '[]'::jsonb;
  v_warnings jsonb := '[]'::jsonb;
BEGIN
  IF p_school IS NULL THEN
    RAISE EXCEPTION 'Escola obrigatoria';
  END IF;

  IF auth.role() <> 'service_role' THEN
    IF auth.uid() IS NULL OR NOT public.is_school_admin(p_school) THEN
      RAISE EXCEPTION 'Acesso negado a esta escola';
    END IF;
    IF NOT public.has_active_school_license(p_school) THEN
      RAISE EXCEPTION 'Licenca inativa para esta escola';
    END IF;
  END IF;

  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'Lista de linhas invalida (esperado array JSON)';
  END IF;

  SELECT id INTO v_actor FROM public.profiles WHERE id = auth.uid() LIMIT 1;

  SELECT id INTO v_init_col
  FROM public.crm_pipeline_columns
  WHERE school_id = p_school
  ORDER BY (CASE WHEN auto_trigger = 'lead_created' THEN 0 ELSE 1 END), position ASC, created_at ASC
  LIMIT 1;

  FOR v_row IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    v_idx := v_idx + 1;
    v_linha := coalesce(NULLIF(btrim(coalesce(v_row->>'linha', '')), ''), v_idx::text);
    v_name := btrim(coalesce(v_row->>'name', v_row->>'nome', ''));

    IF v_name = '' THEN
      v_failed := v_failed || jsonb_build_array(jsonb_build_object('linha', v_linha, 'erro', 'Nome obrigatorio'));
      CONTINUE;
    END IF;

    v_norm_name := btrim(regexp_replace(
      lower(translate(v_name, 'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇáàâãäéèêëíìîïóòôõöúùûüç', 'AAAAAEEEEIIIIOOOOOUUUUCaaaaaeeeeiiiiooooouuuuc')),
      '\s+', ' ', 'g'
    ));
    v_phone := NULLIF(btrim(coalesce(v_row->>'phone', v_row->>'whatsapp', '')), '');
    v_phone_digits := regexp_replace(coalesce(v_phone, ''), '[^0-9]', '', 'g');
    v_ref := NULLIF(btrim(coalesce(v_row->>'crm_origin_ref', v_row->>'referencia', '')), '');

    -- Duplicata por referencia na mesma escola OU nome normalizado + telefone (digitos)
    IF (v_ref IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.leads l
          WHERE l.school_id = p_school AND l.crm_origin_ref = v_ref
        ))
       OR (v_phone_digits <> '' AND EXISTS (
          SELECT 1 FROM public.leads l
          WHERE l.school_id = p_school
            AND btrim(regexp_replace(
                  lower(translate(coalesce(l.name, ''), 'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇáàâãäéèêëíìîïóòôõöúùûüç', 'AAAAAEEEEIIIIOOOOOUUUUCaaaaaeeeeiiiiooooouuuuc')),
                  '\s+', ' ', 'g'
                )) = v_norm_name
            AND regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g') = v_phone_digits
        )) THEN
      v_duplicates := v_duplicates + 1;
      CONTINUE;
    END IF;

    v_outcome := lower(btrim(coalesce(v_row->>'crm_outcome', 'open')));
    IF v_outcome NOT IN ('open', 'won', 'lost') THEN
      v_outcome := 'open';
    END IF;

    -- D98: lead won/lost nao recebe coluna inicial (lead_created)
    v_col_id := NULL;
    IF v_outcome = 'open' THEN
      v_req_col := NULL;
      BEGIN
        v_req_col := NULLIF(btrim(coalesce(v_row->>'crm_column_id', '')), '')::uuid;
      EXCEPTION WHEN others THEN
        v_req_col := NULL;
      END;
      IF v_req_col IS NOT NULL AND EXISTS (SELECT 1 FROM public.crm_pipeline_columns WHERE id = v_req_col AND school_id = p_school) THEN
        v_col_id := v_req_col;
      ELSE
        v_col_id := v_init_col;
      END IF;
    END IF;

    v_guardian := NULLIF(btrim(coalesce(v_row->>'guardian_name', v_row->>'responsavel', '')), '');
    v_source := NULLIF(btrim(coalesce(v_row->>'crm_source', v_row->>'origem', '')), '');
    v_service := coalesce(NULLIF(btrim(coalesce(v_row->>'crm_service', v_row->>'servico', '')), ''), 'Aulas de inglês');
    v_region := NULLIF(btrim(coalesce(v_row->>'crm_region', v_row->>'estado', '')), '');
    v_status_orig := NULLIF(btrim(coalesce(v_row->>'status_original', '')), '');
    v_obs := NULLIF(btrim(coalesce(v_row->>'observacoes', '')), '');
    v_motivo := NULLIF(btrim(coalesce(v_row->>'motivo_nao_fechamento', '')), '');
    v_loss_reason := NULLIF(btrim(coalesce(v_row->>'crm_loss_reason', '')), '');
    IF v_outcome = 'lost' AND v_loss_reason IS NULL THEN
      v_loss_reason := 'Não é nosso perfil';
    ELSIF v_outcome <> 'lost' THEN
      v_loss_reason := NULL;
    END IF;

    -- Parse seguro de primeiro_contato (aceita YYYY-MM-DD e DD/MM/YYYY; invalida -> NULL + aviso)
    v_raw_first := btrim(coalesce(v_row->>'crm_first_contact_on', v_row->>'primeiro_contato', ''));
    v_first_date := NULL;
    IF v_raw_first <> '' THEN
      v_parsed_date := NULL;
      v_date_valid := false;
      IF v_raw_first ~ '^\d{4}-\d{2}-\d{2}$' THEN
        v_y := substring(v_raw_first FROM 1 FOR 4)::integer;
        v_m := substring(v_raw_first FROM 6 FOR 2)::integer;
        v_d := substring(v_raw_first FROM 9 FOR 2)::integer;
        BEGIN
          v_parsed_date := make_date(v_y, v_m, v_d);
          v_date_valid := true;
        EXCEPTION WHEN others THEN
          v_date_valid := false;
        END;
      ELSIF v_raw_first ~ '^\d{2}/\d{2}/\d{4}$' THEN
        v_d := substring(v_raw_first FROM 1 FOR 2)::integer;
        v_m := substring(v_raw_first FROM 4 FOR 2)::integer;
        v_y := substring(v_raw_first FROM 7 FOR 4)::integer;
        BEGIN
          v_parsed_date := make_date(v_y, v_m, v_d);
          v_date_valid := true;
        EXCEPTION WHEN others THEN
          v_date_valid := false;
        END;
      END IF;
      IF v_date_valid THEN
        v_first_date := v_parsed_date;
      ELSE
        v_warnings := v_warnings || jsonb_build_array(jsonb_build_object('linha', v_linha, 'erro', 'primeiro_contato ignorado: data inválida'));
      END IF;
    END IF;

    -- Parse seguro de ultimo_contato
    v_raw_last := btrim(coalesce(v_row->>'crm_last_contact_on', v_row->>'ultimo_contato', ''));
    v_last_date := NULL;
    IF v_raw_last <> '' THEN
      v_parsed_date := NULL;
      v_date_valid := false;
      IF v_raw_last ~ '^\d{4}-\d{2}-\d{2}$' THEN
        v_y := substring(v_raw_last FROM 1 FOR 4)::integer;
        v_m := substring(v_raw_last FROM 6 FOR 2)::integer;
        v_d := substring(v_raw_last FROM 9 FOR 2)::integer;
        BEGIN
          v_parsed_date := make_date(v_y, v_m, v_d);
          v_date_valid := true;
        EXCEPTION WHEN others THEN
          v_date_valid := false;
        END;
      ELSIF v_raw_last ~ '^\d{2}/\d{2}/\d{4}$' THEN
        v_d := substring(v_raw_last FROM 1 FOR 2)::integer;
        v_m := substring(v_raw_last FROM 4 FOR 2)::integer;
        v_y := substring(v_raw_last FROM 7 FOR 4)::integer;
        BEGIN
          v_parsed_date := make_date(v_y, v_m, v_d);
          v_date_valid := true;
        EXCEPTION WHEN others THEN
          v_date_valid := false;
        END;
      END IF;
      IF v_date_valid THEN
        v_last_date := v_parsed_date;
      ELSE
        v_warnings := v_warnings || jsonb_build_array(jsonb_build_object('linha', v_linha, 'erro', 'ultimo_contato ignorado: data inválida'));
      END IF;
    END IF;

    -- Parse seguro de retorno_data (D100)
    v_raw_ret := btrim(coalesce(v_row->>'retorno_data', ''));
    v_ret_feito := btrim(coalesce(v_row->>'retorno_feito', ''));
    v_ret_date := NULL;
    IF v_raw_ret <> '' THEN
      v_parsed_date := NULL;
      v_date_valid := false;
      IF v_raw_ret ~ '^\d{4}-\d{2}-\d{2}$' THEN
        v_y := substring(v_raw_ret FROM 1 FOR 4)::integer;
        v_m := substring(v_raw_ret FROM 6 FOR 2)::integer;
        v_d := substring(v_raw_ret FROM 9 FOR 2)::integer;
        BEGIN
          v_parsed_date := make_date(v_y, v_m, v_d);
          v_date_valid := true;
        EXCEPTION WHEN others THEN
          v_date_valid := false;
        END;
      ELSIF v_raw_ret ~ '^\d{2}/\d{2}/\d{4}$' THEN
        v_d := substring(v_raw_ret FROM 1 FOR 2)::integer;
        v_m := substring(v_raw_ret FROM 4 FOR 2)::integer;
        v_y := substring(v_raw_ret FROM 7 FOR 4)::integer;
        BEGIN
          v_parsed_date := make_date(v_y, v_m, v_d);
          v_date_valid := true;
        EXCEPTION WHEN others THEN
          v_date_valid := false;
        END;
      END IF;
      IF v_date_valid THEN
        v_ret_date := v_parsed_date;
      ELSE
        v_warnings := v_warnings || jsonb_build_array(jsonb_build_object('linha', v_linha, 'erro', 'retorno ignorado: data inválida'));
      END IF;
    END IF;

    INSERT INTO public.leads (
      school_id, name, phone, guardian_name,
      crm_source, crm_service, crm_region,
      crm_first_contact_on, crm_last_contact_on,
      crm_column_id, crm_outcome, crm_archived_at,
      crm_loss_reason, crm_origin_ref, status
    ) VALUES (
      p_school, v_name, v_phone, v_guardian,
      v_source, v_service, v_region,
      v_first_date, v_last_date,
      v_col_id, v_outcome, CASE WHEN v_outcome = 'open' THEN NULL ELSE now() END,
      v_loss_reason, v_ref, 'novo'
    )
    RETURNING id INTO v_lead_id;

    INSERT INTO public.crm_activities (school_id, lead_id, kind, title, details, actor_id)
    VALUES (
      p_school,
      v_lead_id,
      'import',
      'Importado da planilha',
      'Status original: ' || coalesce(v_status_orig, '—') || E'\nOrigem: ' || coalesce(v_source, '—'),
      v_actor
    );

    IF v_obs IS NOT NULL THEN
      INSERT INTO public.crm_activities (school_id, lead_id, kind, title, details, actor_id)
      VALUES (p_school, v_lead_id, 'note', 'Observações da planilha', v_obs, v_actor);
    END IF;

    IF v_motivo IS NOT NULL AND v_motivo <> '-' THEN
      INSERT INTO public.crm_activities (school_id, lead_id, kind, title, details, actor_id)
      VALUES (p_school, v_lead_id, 'note', 'Comentário histórico (coluna motivo)', v_motivo, v_actor);
    END IF;

    IF v_ret_date IS NOT NULL THEN
      v_ret_done := upper(translate(v_ret_feito, 'ÃÁÀÂãáàâ', 'AAAAaaaa')) IN ('SIM', 'S', 'TRUE', '1', 'YES');
      INSERT INTO public.crm_followups (school_id, lead_id, due_on, channel, note, state, done_on, created_by)
      VALUES (
        p_school,
        v_lead_id,
        v_ret_date,
        'WhatsApp',
        'Retorno importado da planilha',
        CASE WHEN v_ret_done THEN 'done' ELSE 'pending' END,
        CASE WHEN v_ret_done THEN v_ret_date ELSE NULL END,
        v_actor
      );
    END IF;

    v_imported := v_imported + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'imported', v_imported,
    'duplicates', v_duplicates,
    'failed', v_failed,
    'warnings', v_warnings
  );
END;
$function$;

-- Function: crm_interview_completed()
CREATE OR REPLACE FUNCTION public.crm_interview_completed()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
 UPDATE public.leads SET crm_stage='entrevista_realizada'
 WHERE id=NEW.lead_id AND crm_outcome='open'
   AND crm_stage NOT IN ('contrato_enviado','pre_matricula_enviada',
                         'pre_matricula_feita','contrato_gerado','matriculado');
 RETURN NEW;
END;$function$;

-- Function: crm_sync_conversion()
CREATE OR REPLACE FUNCTION public.crm_sync_conversion()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
 IF NEW.status='convertido' THEN
  NEW.crm_outcome='won'; NEW.crm_stage='matriculado'; NEW.crm_archived_at=COALESCE(NEW.crm_archived_at,now());
 END IF;
 RETURN NEW;
END;$function$;

-- Function: crm_sync_pipeline(p_school uuid)
CREATE OR REPLACE FUNCTION public.crm_sync_pipeline(p_school uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_first_col uuid;
  v_auto_completed integer := 0;
  v_rec record;
BEGIN
  IF p_school IS NULL OR NOT public.is_school_member(p_school) THEN
    RETURN jsonb_build_object('auto_completed', 0);
  END IF;

  -- 1. Seed default columns if school has none
  IF NOT EXISTS (SELECT 1 FROM public.crm_pipeline_columns WHERE school_id = p_school) THEN
    INSERT INTO public.crm_pipeline_columns (school_id, name, position, auto_trigger)
    VALUES
      (p_school, 'Novos Leads', 1, 'lead_created'),
      (p_school, '1º Contato', 2, 'first_contact'),
      (p_school, 'Entrevista Agendada', 3, 'interview_scheduled'),
      (p_school, 'Entrevista Realizada', 4, 'interview_completed'),
      (p_school, 'Ficha Inicial / Proposta', 5, 'fiche_created');
  END IF;

  -- 2. Auto-identify interviews whose scheduled date/time + duration has passed
  FOR v_rec IN
    SELECT a.id, a.lead_id, a.scheduled_at, a.duration_minutes
    FROM public.crm_appointments a
    WHERE a.school_id = p_school
      AND a.state = 'scheduled'
      AND (a.scheduled_at + make_interval(mins => COALESCE(a.duration_minutes, 30))) <= now()
  LOOP
    UPDATE public.crm_appointments
    SET state = 'completed',
        finished_at = COALESCE(finished_at, now())
    WHERE id = v_rec.id;

    INSERT INTO public.crm_activities (school_id, lead_id, kind, title, details)
    VALUES (
      p_school,
      v_rec.lead_id,
      'appointment',
      'Entrevista realizada (identificada automaticamente pelo horário)',
      'O horário agendado da entrevista foi concluído.'
    );

    v_auto_completed := v_auto_completed + 1;
  END LOOP;

  -- 3. Assign any leads without crm_column_id to the best matching column
  SELECT id INTO v_first_col
  FROM public.crm_pipeline_columns
  WHERE school_id = p_school
  ORDER BY (CASE WHEN auto_trigger = 'lead_created' THEN 0 ELSE 1 END), position ASC, created_at ASC
  LIMIT 1;

  IF v_first_col IS NOT NULL THEN
    UPDATE public.leads l
    SET crm_column_id = COALESCE(
      (
        SELECT c.id FROM public.crm_pipeline_columns c
        WHERE c.school_id = p_school
          AND (
            (c.auto_trigger = 'contract_created' AND EXISTS (SELECT 1 FROM public.contracts ct WHERE ct.lead_id = l.id AND ct.status <> 'void'))
            OR (c.auto_trigger = 'fiche_created' AND (l.ficha_iniciada_at IS NOT NULL OR EXISTS (SELECT 1 FROM public.interviews iv WHERE iv.lead_id = l.id)))
            OR (c.auto_trigger = 'interview_completed' AND EXISTS (SELECT 1 FROM public.crm_appointments ap WHERE ap.lead_id = l.id AND ap.state = 'completed'))
            OR (c.auto_trigger = 'interview_scheduled' AND EXISTS (SELECT 1 FROM public.crm_appointments ap WHERE ap.lead_id = l.id AND ap.state = 'scheduled'))
            OR (c.auto_trigger = 'first_contact' AND (l.crm_last_contact_on IS NOT NULL OR EXISTS (SELECT 1 FROM public.crm_activities ac WHERE ac.lead_id = l.id AND ac.kind = 'contact')))
          )
        ORDER BY c.position DESC
        LIMIT 1
      ),
      v_first_col
    )
    WHERE l.school_id = p_school
      AND l.crm_column_id IS NULL;
  END IF;

  RETURN jsonb_build_object('auto_completed', v_auto_completed);
END;
$function$;

-- Function: delete_contract_cascade(p_school uuid, p_contract_id uuid)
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

-- Function: delete_enrollment_cascade(p_school uuid, p_enrollment_id uuid)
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

-- Function: delete_student_cascade(p_school uuid, p_student_id uuid)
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
$function$;

-- Function: derive_enrollment_status(p_contract_status text, p_start_date date, p_end_date date, p_closure_reason text)
CREATE OR REPLACE FUNCTION public.derive_enrollment_status(p_contract_status text, p_start_date date, p_end_date date, p_closure_reason text DEFAULT NULL::text)
 RETURNS text
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
  today_sp date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  IF p_contract_status = 'void' THEN
    RETURN 'cancelled';
  END IF;
  IF p_contract_status IN ('closed', 'superseded') THEN
    IF lower(coalesce(p_closure_reason, '')) IN ('rematricula_anterior', 'termino', 'term_end', 'fim_vigencia', 'migrado para turma em dupla')
       OR p_contract_status = 'superseded' THEN
      RETURN 'closed';
    END IF;
    -- Contratos encerrados manualmente antes da M23 aparecem como 'closed' para preservar 100% o status visível na migração
    RETURN 'closed';
  END IF;
  IF p_contract_status = 'signed' THEN
    IF p_start_date IS NOT NULL AND p_start_date > today_sp THEN
      RETURN 'scheduled';
    END IF;
    IF p_end_date IS NOT NULL AND p_end_date < today_sp THEN
      RETURN 'expired';
    END IF;
    RETURN 'active';
  END IF;
  -- draft, sent, pre_enrolled, ready_manual
  RETURN 'pending';
END;
$function$;

-- Function: enforce_plan_tools_restriction()
CREATE OR REPLACE FUNCTION public.enforce_plan_tools_restriction()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_school uuid;
  v_plan text;
BEGIN
  v_school := CASE WHEN TG_OP = 'DELETE' THEN OLD.school_id ELSE NEW.school_id END;

  SELECT plan INTO v_plan FROM public.school_licenses WHERE school_id = v_school;
  IF v_plan = 'crm' THEN
    RAISE EXCEPTION 'O plano CRM inclui apenas a gestão de CRM e leads. Faça upgrade para um plano de gestão (Essencial, Profissional ou Avançado) para utilizar esta ferramenta.';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;

-- Function: enforce_school_license_write()
CREATE OR REPLACE FUNCTION public.enforce_school_license_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE sid uuid;
BEGIN
 IF TG_OP='DELETE' AND current_setting('campanella.internal_purge',true)='on'
    AND coalesce(auth.role(),'')='service_role' THEN RETURN OLD; END IF;
 sid:=CASE WHEN TG_OP='DELETE' THEN OLD.school_id ELSE NEW.school_id END;
 IF NOT public.has_active_school_license(sid) THEN
  RAISE EXCEPTION 'Licenca da escola suspensa, vencida ou exclusao agendada'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END; $function$;

-- Function: enforce_student_plan_limits()
CREATE OR REPLACE FUNCTION public.enforce_student_plan_limits()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_limits record;
  v_active_count integer;
BEGIN
  SELECT * INTO v_limits FROM public.get_school_plan_limits(NEW.school_id);

  IF v_limits.o_is_crm_only THEN
    RAISE EXCEPTION 'O plano CRM não permite cadastro de alunos. Faça upgrade para um plano de gestão.';
  END IF;

  IF v_limits.o_plan <> 'ilimitado' THEN
    v_active_count := public.count_active_school_students(NEW.school_id);

    IF v_active_count >= v_limits.o_max_students THEN
      RAISE EXCEPTION 'Limite de alunos ativos atingido (% de % permitidos no plano %s). Contrate pacotes de +10 alunos por R$ 15/mês ou faça upgrade.',
        v_active_count, v_limits.o_max_students, upper(v_limits.o_plan);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- Function: enforce_teacher_plan_limits()
CREATE OR REPLACE FUNCTION public.enforce_teacher_plan_limits()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_limits record;
  v_active_count integer;
BEGIN
  -- Se estiver desativando o professor, sempre permite
  IF TG_OP = 'UPDATE' AND (NEW.active IS FALSE OR NEW.active = OLD.active) THEN
    RETURN NEW;
  END IF;

  IF NEW.active IS NOT FALSE THEN
    SELECT * INTO v_limits FROM public.get_school_plan_limits(NEW.school_id);

    IF v_limits.o_is_crm_only THEN
      RAISE EXCEPTION 'O plano CRM não permite cadastrar professores. Faça upgrade para um plano de gestão.';
    END IF;

    IF v_limits.o_plan <> 'ilimitado' THEN
      SELECT count(*) INTO v_active_count
      FROM public.teachers
      WHERE school_id = NEW.school_id
        AND active IS NOT FALSE
        AND (TG_OP = 'INSERT' OR id <> OLD.id);

      IF v_active_count >= v_limits.o_max_teachers THEN
        RAISE EXCEPTION 'Limite de professores ativos atingido (% de % permitidos no plano %s). Contrate +1 professor ativo por R$ 10/mês ou faça upgrade.',
          v_active_count, v_limits.o_max_teachers, upper(v_limits.o_plan);
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- Function: finalize_enrollment(p_token_hash text, p_student jsonb, p_signature_png text, p_signed_name text, p_signed_html text, p_signed_hash text, p_audit jsonb)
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
END; $function$;

-- Function: finalize_external_enrollment(p_record_id uuid)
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
END;$function$;

-- Function: finish_external_interview(p_invite uuid)
CREATE OR REPLACE FUNCTION public.finish_external_interview(p_invite uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
 update public.interview_invites set used_at=now()
 where id=p_invite and used_at is null and revoked_at is null;
 if not found then raise exception 'Link indisponivel'; end if;
end;
$function$;

-- Function: get_school_license_limits(p_school uuid)
CREATE OR REPLACE FUNCTION public.get_school_license_limits(p_school uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_lic public.school_licenses%rowtype;
  v_limits record;
  v_active_students integer;
  v_active_teachers integer;
  v_plan_name text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Entre na sua conta.';
  END IF;

  IF NOT (public.is_school_admin(p_school) OR public.is_platform_admin()) THEN
    RAISE EXCEPTION 'Sem permissão para consultar os limites desta escola.';
  END IF;

  SELECT * INTO v_lic FROM public.school_licenses WHERE school_id = p_school;
  SELECT * INTO v_limits FROM public.get_school_plan_limits(p_school);
  v_active_students := public.count_active_school_students(p_school);
  v_active_teachers := public.count_active_school_teachers(p_school);

  v_plan_name := CASE v_limits.o_plan
    WHEN 'crm' THEN 'CRM (Somente CRM)'
    WHEN 'essencial' THEN 'Essencial'
    WHEN 'profissional' THEN 'Profissional'
    WHEN 'avancado' THEN 'Avançado'
    ELSE 'Ilimitado'
  END;

  RETURN jsonb_build_object(
    'school_id', p_school,
    'plan', v_limits.o_plan,
    'plan_name', v_plan_name,
    'kind', COALESCE(v_lic.kind, 'paga'),
    'expires_on', v_lic.expires_on,
    'suspended_at', v_lic.suspended_at,
    'is_crm_only', v_limits.o_is_crm_only,
    'base_students', v_limits.o_base_students,
    'extra_students_packs', v_limits.o_extra_students_packs,
    'max_students', v_limits.o_max_students,
    'active_students', v_active_students,
    'base_teachers', v_limits.o_base_teachers,
    'extra_teachers', v_limits.o_extra_teachers,
    'max_teachers', v_limits.o_max_teachers,
    'active_teachers', v_active_teachers,
    'base_price', v_limits.o_base_price,
    'total_monthly', v_limits.o_total_monthly
  );
END;
$function$;

-- Function: get_school_plan_limits(p_school uuid, OUT o_plan text, OUT o_base_students integer, OUT o_extra_students_packs integer, OUT o_max_students integer, OUT o_base_teachers integer, OUT o_extra_teachers integer, OUT o_max_teachers integer, OUT o_is_crm_only boolean, OUT o_base_price numeric, OUT o_total_monthly numeric)
CREATE OR REPLACE FUNCTION public.get_school_plan_limits(p_school uuid, OUT o_plan text, OUT o_base_students integer, OUT o_extra_students_packs integer, OUT o_max_students integer, OUT o_base_teachers integer, OUT o_extra_teachers integer, OUT o_max_teachers integer, OUT o_is_crm_only boolean, OUT o_base_price numeric, OUT o_total_monthly numeric)
 RETURNS record
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_lic public.school_licenses%rowtype;
BEGIN
  SELECT * INTO v_lic FROM public.school_licenses WHERE school_id = p_school;
  IF NOT FOUND THEN
    o_plan := 'essencial';
    v_lic.extra_students_packs := 0;
    v_lic.extra_teachers := 0;
  ELSE
    o_plan := COALESCE(v_lic.plan, 'essencial');
  END IF;

  o_extra_students_packs := COALESCE(v_lic.extra_students_packs, 0);
  o_extra_teachers := COALESCE(v_lic.extra_teachers, 0);

  IF o_plan = 'crm' THEN
    o_base_students := 0;
    o_max_students := 0;
    o_base_teachers := 0;
    o_max_teachers := 0;
    o_is_crm_only := true;
    o_base_price := 69.00;
    o_total_monthly := 69.00;
  ELSIF o_plan = 'essencial' THEN
    o_base_students := 30;
    o_max_students := 30 + (o_extra_students_packs * 10);
    o_base_teachers := 3;
    o_max_teachers := 3 + o_extra_teachers;
    o_is_crm_only := false;
    o_base_price := 129.00;
    o_total_monthly := 129.00 + (o_extra_students_packs * 15.00) + (o_extra_teachers * 10.00);
  ELSIF o_plan = 'profissional' THEN
    o_base_students := 50;
    o_max_students := 50 + (o_extra_students_packs * 10);
    o_base_teachers := 5;
    o_max_teachers := 5 + o_extra_teachers;
    o_is_crm_only := false;
    o_base_price := 179.00;
    o_total_monthly := 179.00 + (o_extra_students_packs * 15.00) + (o_extra_teachers * 10.00);
  ELSIF o_plan = 'avancado' THEN
    o_base_students := 100;
    o_max_students := 100 + (o_extra_students_packs * 10);
    o_base_teachers := 10;
    o_max_teachers := 10 + o_extra_teachers;
    o_is_crm_only := false;
    o_base_price := 279.00;
    o_total_monthly := 279.00 + (o_extra_students_packs * 15.00) + (o_extra_teachers * 10.00);
  ELSE -- 'ilimitado'
    o_base_students := 999999;
    o_max_students := 999999;
    o_base_teachers := 999999;
    o_max_teachers := 999999;
    o_is_crm_only := false;
    o_base_price := 0.00;
    o_total_monthly := 0.00;
  END IF;
END;
$function$;

-- Function: has_active_school_license(p_school uuid)
CREATE OR REPLACE FUNCTION public.has_active_school_license(p_school uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT EXISTS(
  SELECT 1 FROM public.schools s JOIN public.school_licenses l ON l.school_id=s.id
  WHERE s.id=p_school AND s.deletion_requested_at IS NULL AND l.suspended_at IS NULL
  AND (l.expires_on IS NULL OR l.expires_on >= (now() AT TIME ZONE 'America/Sao_Paulo')::date)
 );
$function$;

-- Function: initialize_student_schedule()
CREATE OR REPLACE FUNCTION public.initialize_student_schedule()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
 if new.status = 'signed' and old.status <> 'signed' and new.student_id is not null then
  update public.students
  set current_weekly_days = coalesce(current_weekly_days,
         array(select jsonb_array_elements_text(new.terms->'weekly_days')::integer)),
      current_lesson_time = coalesce(current_lesson_time,
         (new.terms->>'lesson_time')::time)
  where id = new.student_id;
 end if;
 return new;
end;
$function$;

-- Function: is_admin()
CREATE OR REPLACE FUNCTION public.is_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists(
    select 1 from public.schools s where s.admin_user_id = auth.uid()
  ) or exists(
    select 1 from public.school_members m where m.user_id = auth.uid() and m.role = 'admin'
  );
$function$;

-- Function: is_platform_admin()
CREATE OR REPLACE FUNCTION public.is_platform_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT EXISTS (SELECT 1 FROM public.campanella_platform_admins WHERE user_id=(SELECT auth.uid()));
$function$;

-- Function: is_school_admin(p_school uuid)
CREATE OR REPLACE FUNCTION public.is_school_admin(p_school uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists(
    select 1
    from public.schools s
    where s.id = p_school
      and (
        s.admin_user_id = auth.uid()
        or exists(
          select 1
          from public.school_members m
          where m.school_id = s.id
            and m.user_id = auth.uid()
            and m.role = 'admin'
        )
      )
  );
$function$;

-- Function: is_school_member(p_school uuid)
CREATE OR REPLACE FUNCTION public.is_school_member(p_school uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select public.is_school_admin(p_school);
$function$;

-- Function: is_school_super_admin(p_school uuid)
CREATE OR REPLACE FUNCTION public.is_school_super_admin(p_school uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists(
    select 1
    from public.schools s
    where s.id = p_school
      and s.admin_user_id = auth.uid()
  );
$function$;

-- Function: is_staff()
CREATE OR REPLACE FUNCTION public.is_staff()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select public.is_admin();
$function$;

-- Function: issue_license_key(p_recipient_name text, p_recipient_email text, p_school_name text, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date, p_plan text, p_extra_students_packs integer, p_extra_teachers integer)
CREATE OR REPLACE FUNCTION public.issue_license_key(p_recipient_name text, p_recipient_email text, p_school_name text, p_kind text, p_validity_mode text, p_validity_days integer DEFAULT NULL::integer, p_expires_on date DEFAULT NULL::date, p_plan text DEFAULT 'essencial'::text, p_extra_students_packs integer DEFAULT 0, p_extra_teachers integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  secret text;
  code text;
  k uuid;
  local_today date;
  v_plan text := COALESCE(lower(btrim(p_plan)), 'essencial');
  v_packs integer := GREATEST(0, COALESCE(p_extra_students_packs, 0));
  v_profs integer := GREATEST(0, COALESCE(p_extra_teachers, 0));
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Acesso restrito ao administrador da plataforma';
  END IF;

  local_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;

  IF length(btrim(coalesce(p_recipient_name,''))) NOT BETWEEN 2 AND 120 OR
     length(btrim(coalesce(p_school_name,''))) NOT BETWEEN 2 AND 120 OR
     p_recipient_email IS NULL OR p_recipient_email !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' OR
     p_kind NOT IN ('paga','cortesia') OR p_validity_mode NOT IN ('days','date','unlimited') OR
     v_plan NOT IN ('crm', 'essencial', 'profissional', 'avancado', 'ilimitado') THEN
    RAISE EXCEPTION 'Dados da licença inválidos';
  END IF;

  IF (p_validity_mode='days' AND (p_validity_days IS NULL OR p_validity_days NOT BETWEEN 1 AND 3650 OR p_expires_on IS NOT NULL)) OR
     (p_validity_mode='date' AND (p_expires_on IS NULL OR p_expires_on<local_today OR p_validity_days IS NOT NULL)) OR
     (p_validity_mode='unlimited' AND (p_validity_days IS NOT NULL OR p_expires_on IS NOT NULL)) THEN
    RAISE EXCEPTION 'Informe um prazo em dias, uma data exata ou acesso sem vencimento';
  END IF;

  secret := upper(replace(gen_random_uuid()::text, '-', ''));
  code := format('CAMP-%s-%s-%s-%s', substr(secret,1,8), substr(secret,9,8), substr(secret,17,8), substr(secret,25,8));

  INSERT INTO public.license_keys(
    code_hash, code_suffix, recipient_name, recipient_email, school_name,
    kind, validity_mode, validity_days, expires_on, created_by,
    plan, extra_students_packs, extra_teachers
  ) VALUES (
    encode(sha256(convert_to(code, 'utf8')),'hex'), right(code,4),
    btrim(p_recipient_name), lower(btrim(p_recipient_email)), btrim(p_school_name),
    p_kind, p_validity_mode, p_validity_days, p_expires_on, auth.uid(),
    v_plan, v_packs, v_profs
  ) RETURNING id INTO k;

  INSERT INTO public.license_events(key_id, action, actor_id, detail)
  VALUES (
    k, 'chave_criada', auth.uid(),
    jsonb_build_object(
      'destinatario', lower(btrim(p_recipient_email)),
      'plano', v_plan,
      'adicionais_alunos_packs', v_packs,
      'adicionais_professores', v_profs
    )
  );

  RETURN jsonb_build_object('id', k, 'key', code, 'plan', v_plan);
END;
$function$;

-- Function: issue_school_renewal_key(p_school uuid, p_kind text, p_validity_mode text, p_validity_days integer, p_expires_on date, p_plan text, p_extra_students_packs integer, p_extra_teachers integer)
CREATE OR REPLACE FUNCTION public.issue_school_renewal_key(p_school uuid, p_kind text, p_validity_mode text, p_validity_days integer DEFAULT NULL::integer, p_expires_on date DEFAULT NULL::date, p_plan text DEFAULT NULL::text, p_extra_students_packs integer DEFAULT NULL::integer, p_extra_teachers integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  secret text;
  code text;
  k uuid;
  recipient text;
  school_name text;
  local_today date;
  v_cur_lic public.school_licenses%rowtype;
  v_plan text;
  v_packs integer;
  v_profs integer;
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Acesso exclusivo do administrador geral';
  END IF;

  SELECT s.name, lower(u.email) INTO school_name, recipient
  FROM public.schools s
  JOIN auth.users u ON u.id = s.admin_user_id
  WHERE s.id = p_school AND s.deletion_requested_at IS NULL;

  IF recipient IS NULL THEN
    RAISE EXCEPTION 'Escola sem administrador válido ou agendada para exclusão';
  END IF;

  SELECT * INTO v_cur_lic FROM public.school_licenses WHERE school_id = p_school;

  v_plan := COALESCE(lower(btrim(p_plan)), v_cur_lic.plan, 'essencial');
  v_packs := GREATEST(0, COALESCE(p_extra_students_packs, v_cur_lic.extra_students_packs, 0));
  v_profs := GREATEST(0, COALESCE(p_extra_teachers, v_cur_lic.extra_teachers, 0));

  local_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;

  IF p_kind NOT IN ('paga','cortesia') OR p_validity_mode NOT IN ('days','date','unlimited') OR
     v_plan NOT IN ('crm', 'essencial', 'profissional', 'avancado', 'ilimitado') OR
     (p_validity_mode='days' AND (p_validity_days IS NULL OR p_validity_days NOT BETWEEN 1 AND 3650 OR p_expires_on IS NOT NULL)) OR
     (p_validity_mode='date' AND (p_expires_on IS NULL OR p_expires_on<local_today OR p_validity_days IS NOT NULL)) OR
     (p_validity_mode='unlimited' AND (p_validity_days IS NOT NULL OR p_expires_on IS NOT NULL)) THEN
    RAISE EXCEPTION 'Tipo ou validade inválida';
  END IF;

  secret := upper(replace(gen_random_uuid()::text, '-', ''));
  code := format('CAMP-%s-%s-%s-%s', substr(secret,1,8), substr(secret,9,8), substr(secret,17,8), substr(secret,25,8));

  INSERT INTO public.school_renewal_keys(
    school_id, code_hash, code_suffix, recipient_email, kind,
    validity_mode, validity_days, expires_on, created_by,
    plan, extra_students_packs, extra_teachers
  ) VALUES (
    p_school, encode(sha256(convert_to(code, 'utf8')),'hex'), right(code,4),
    recipient, p_kind, p_validity_mode, p_validity_days, p_expires_on, auth.uid(),
    v_plan, v_packs, v_profs
  ) RETURNING id INTO k;

  INSERT INTO public.license_events(school_id, action, actor_id, detail)
  VALUES (
    p_school, 'chave_renovacao_criada', auth.uid(),
    jsonb_build_object(
      'email', recipient,
      'terminacao', right(code,4),
      'plano', v_plan,
      'adicionais_alunos_packs', v_packs,
      'adicionais_professores', v_profs
    )
  );

  RETURN jsonb_build_object('id', k, 'key', code, 'school_name', school_name, 'recipient_email', recipient, 'plan', v_plan);
END;
$function$;

-- Function: lesson_report_get(p_lesson uuid)
CREATE OR REPLACE FUNCTION public.lesson_report_get(p_lesson uuid)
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

-- Function: lesson_report_history(p_report uuid)
CREATE OR REPLACE FUNCTION public.lesson_report_history(p_report uuid)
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

-- Function: lesson_report_restore(p_history_id uuid)
CREATE OR REPLACE FUNCTION public.lesson_report_restore(p_history_id uuid)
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

-- Function: lesson_report_upsert(p_lesson uuid, p_content text, p_homework text, p_homework_due_date date, p_student_note text, p_internal_note text, p_links jsonb, p_visible_to_student boolean)
CREATE OR REPLACE FUNCTION public.lesson_report_upsert(p_lesson uuid, p_content text, p_homework text, p_homework_due_date date DEFAULT NULL::date, p_student_note text DEFAULT NULL::text, p_internal_note text DEFAULT NULL::text, p_links jsonb DEFAULT '[]'::jsonb, p_visible_to_student boolean DEFAULT true)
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

-- Function: lock_sent_contract()
CREATE OR REPLACE FUNCTION public.lock_sent_contract()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF coalesce(current_setting('campanella.allow_addendum', true), '') = '1' THEN
    RETURN NEW;
  END IF;

  -- Vínculo 1:1 não pode ser trocado após criação
  IF OLD.enrollment_id IS NOT NULL AND NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id THEN
    RAISE EXCEPTION 'Vinculo contrato-matricula nao pode ser alterado';
  END IF;

  -- Contrato assinado é imutável por fora das funções oficiais (aditivo / encerramento / rematrícula)
  IF OLD.status = 'signed' THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.terms IS DISTINCT FROM OLD.terms
       OR NEW.template_html IS DISTINCT FROM OLD.template_html
       OR NEW.template_version IS DISTINCT FROM OLD.template_version
       OR NEW.owner_name IS DISTINCT FROM OLD.owner_name
       OR NEW.owner_signature_png IS DISTINCT FROM OLD.owner_signature_png
       OR NEW.contract_type_id IS DISTINCT FROM OLD.contract_type_id
       OR NEW.signed_at IS DISTINCT FROM OLD.signed_at
       OR NEW.signed_name IS DISTINCT FROM OLD.signed_name
       OR NEW.signed_hash IS DISTINCT FROM OLD.signed_hash
       OR NEW.signature_png IS DISTINCT FROM OLD.signature_png
       OR NEW.signed_document_html IS DISTINCT FROM OLD.signed_document_html
       OR NEW.student_snapshot IS DISTINCT FROM OLD.student_snapshot
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.closed_at IS DISTINCT FROM OLD.closed_at
       OR NEW.closure_reason IS DISTINCT FROM OLD.closure_reason
    THEN
      RAISE EXCEPTION 'Contrato assinado nao pode ser alterado diretamente. Use Aditivo ou Encerrar/Cancelar matricula.';
    END IF;
    RETURN NEW;
  END IF;

  -- Antes de assinar, após envio (sent/pre_enrolled/ready_manual), conteúdo contratual continua bloqueado
  IF OLD.status <> 'draft' AND (
     NEW.terms IS DISTINCT FROM OLD.terms OR
     NEW.template_html IS DISTINCT FROM OLD.template_html OR
     NEW.template_version IS DISTINCT FROM OLD.template_version OR
     NEW.owner_name IS DISTINCT FROM OLD.owner_name OR
     NEW.owner_signature_png IS DISTINCT FROM OLD.owner_signature_png OR
     NEW.contract_type_id IS DISTINCT FROM OLD.contract_type_id
  ) THEN
    RAISE EXCEPTION 'Conteudo do contrato nao pode mudar apos envio';
  END IF;

  -- Proíbe cancelar contrato diretamente (status='void') fora das funções oficiais de matrícula
  IF NEW.status = 'void' AND OLD.status IS DISTINCT FROM 'void' THEN
    RAISE EXCEPTION 'Nao e permitido cancelar o contrato isoladamente. Use Cancelar matricula.';
  END IF;

  RETURN NEW;
END;
$function$;

-- Function: manage_school_license(p_school uuid, p_action text, p_days integer, p_expires_on date, p_note text, p_plan text, p_extra_students_packs integer, p_extra_teachers integer)
CREATE OR REPLACE FUNCTION public.manage_school_license(p_school uuid, p_action text, p_days integer DEFAULT NULL::integer, p_expires_on date DEFAULT NULL::date, p_note text DEFAULT NULL::text, p_plan text DEFAULT NULL::text, p_extra_students_packs integer DEFAULT NULL::integer, p_extra_teachers integer DEFAULT NULL::integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  l public.school_licenses%rowtype;
  local_today date;
  base_date date;
  v_plan text;
  v_packs integer;
  v_profs integer;
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Acesso restrito ao administrador da plataforma';
  END IF;

  SELECT * INTO l FROM public.school_licenses WHERE school_id = p_school FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Licença da escola não encontrada';
  END IF;

  local_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;

  v_plan := CASE
    WHEN p_plan IS NOT NULL AND lower(btrim(p_plan)) IN ('crm','essencial','profissional','avancado','ilimitado')
    THEN lower(btrim(p_plan))
    ELSE l.plan
  END;

  v_packs := CASE
    WHEN p_extra_students_packs IS NOT NULL AND p_extra_students_packs >= 0
    THEN p_extra_students_packs
    ELSE l.extra_students_packs
  END;

  v_profs := CASE
    WHEN p_extra_teachers IS NOT NULL AND p_extra_teachers >= 0
    THEN p_extra_teachers
    ELSE l.extra_teachers
  END;

  IF p_action = 'extend' THEN
    IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 3650 THEN
      RAISE EXCEPTION 'Informe de 1 a 3650 dias';
    END IF;
    base_date := greatest(local_today - 1, coalesce(l.expires_on, local_today - 1));
    UPDATE public.school_licenses
    SET expires_on = base_date + p_days,
        plan = v_plan,
        extra_students_packs = v_packs,
        extra_teachers = v_profs,
        updated_by = auth.uid(),
        updated_at = now(),
        note = coalesce(p_note, note)
    WHERE school_id = p_school;

  ELSIF p_action = 'set_date' THEN
    IF p_expires_on IS NULL OR p_expires_on < local_today THEN
      RAISE EXCEPTION 'Informe uma data de vencimento igual ou posterior a hoje';
    END IF;
    UPDATE public.school_licenses
    SET expires_on = p_expires_on,
        plan = v_plan,
        extra_students_packs = v_packs,
        extra_teachers = v_profs,
        updated_by = auth.uid(),
        updated_at = now(),
        note = coalesce(p_note, note)
    WHERE school_id = p_school;

  ELSIF p_action = 'unlimited' THEN
    UPDATE public.school_licenses
    SET expires_on = NULL,
        kind = 'cortesia',
        plan = v_plan,
        extra_students_packs = v_packs,
        extra_teachers = v_profs,
        updated_by = auth.uid(),
        updated_at = now(),
        note = coalesce(p_note, note)
    WHERE school_id = p_school;

  ELSIF p_action = 'mark_paid' THEN
    UPDATE public.school_licenses
    SET kind = 'paga',
        plan = v_plan,
        extra_students_packs = v_packs,
        extra_teachers = v_profs,
        updated_by = auth.uid(),
        updated_at = now(),
        note = coalesce(p_note, note)
    WHERE school_id = p_school;

  ELSIF p_action = 'mark_courtesy' THEN
    UPDATE public.school_licenses
    SET kind = 'cortesia',
        plan = v_plan,
        extra_students_packs = v_packs,
        extra_teachers = v_profs,
        updated_by = auth.uid(),
        updated_at = now(),
        note = coalesce(p_note, note)
    WHERE school_id = p_school;

  ELSIF p_action = 'suspend' THEN
    UPDATE public.school_licenses
    SET suspended_at = now(),
        updated_by = auth.uid(),
        updated_at = now(),
        note = coalesce(p_note, note)
    WHERE school_id = p_school;

  ELSIF p_action = 'resume' THEN
    UPDATE public.school_licenses
    SET suspended_at = NULL,
        updated_by = auth.uid(),
        updated_at = now(),
        note = coalesce(p_note, note)
    WHERE school_id = p_school;

  ELSIF p_action IN ('set_plan', 'set_addons', 'set_plan_and_addons') THEN
    UPDATE public.school_licenses
    SET plan = v_plan,
        extra_students_packs = v_packs,
        extra_teachers = v_profs,
        updated_by = auth.uid(),
        updated_at = now(),
        note = coalesce(p_note, note)
    WHERE school_id = p_school;

  ELSE
    RAISE EXCEPTION 'Ação de licença desconhecida';
  END IF;

  INSERT INTO public.license_events(school_id, action, actor_id, detail)
  VALUES (
    p_school, p_action, auth.uid(),
    jsonb_build_object(
      'dias', p_days,
      'data', p_expires_on,
      'observacao', p_note,
      'plano', v_plan,
      'adicionais_alunos_packs', v_packs,
      'adicionais_professores', v_profs
    )
  );
END;
$function$;

-- Function: manage_school_member(p_school uuid, p_email text, p_role text)
CREATE OR REPLACE FUNCTION public.manage_school_member(p_school uuid, p_email text, p_role text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE target uuid;
BEGIN
 IF NOT public.is_school_admin(p_school) THEN RAISE EXCEPTION 'Acesso negado'; END IF;
 PERFORM 1 FROM public.schools WHERE id=p_school FOR UPDATE;
 IF p_role NOT IN ('admin','operador') THEN RAISE EXCEPTION 'Permissao invalida'; END IF;
 SELECT id INTO target FROM public.profiles WHERE lower(email)=lower(btrim(p_email)) LIMIT 1;
 IF target IS NULL THEN RAISE EXCEPTION 'Conta nao encontrada. Cadastre o usuario em Authentication primeiro'; END IF;
 IF EXISTS(SELECT 1 FROM public.school_members WHERE school_id=p_school AND user_id=target AND role='admin')
   AND p_role<>'admin' AND (SELECT count(*) FROM public.school_members WHERE school_id=p_school AND role='admin')<=1
 THEN RAISE EXCEPTION 'A escola precisa ter pelo menos um administrador'; END IF;
 INSERT INTO public.school_members(school_id,user_id,role) VALUES(p_school,target,p_role)
 ON CONFLICT(school_id,user_id) DO UPDATE SET role=excluded.role;
END; $function$;

-- Function: mark_contract_closed()
CREATE OR REPLACE FUNCTION public.mark_contract_closed()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
 if old.status='closed' and new.status is distinct from old.status then
   raise exception 'Contrato encerrado nao pode ser reativado';
 end if;
 if old.status='signed' and new.status='superseded' then new.status='closed'; end if;
 if new.status='closed' and old.status is distinct from 'closed' then
    if old.status not in ('signed','superseded') then raise exception 'Apenas contratos assinados podem ser encerrados'; end if;
    new.closed_at=coalesce(new.closed_at,now());
    new.closure_reason=coalesce(new.closure_reason,'rematricula_anterior');
    new.token_hash=null;
    new.token_expires_at=null;
 end if;
 return new;
end;
$function$;

-- Function: mark_lead_interviewed()
CREATE OR REPLACE FUNCTION public.mark_lead_interviewed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
 update public.leads set status='entrevistado'
 where id=new.lead_id and status in ('novo','perdido');
 return new;
end;$function$;

-- Function: on_auth_user_created()
CREATE OR REPLACE FUNCTION public.on_auth_user_created()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 INSERT INTO public.profiles(id,email,role)
 VALUES(new.id,coalesce(new.email,''),'pending')
 ON CONFLICT(id) DO UPDATE SET email=excluded.email;
 RETURN new;
END; $function$;

-- Function: onboarding_import_students(p_school uuid, p_rows jsonb)
CREATE OR REPLACE FUNCTION public.onboarding_import_students(p_school uuid, p_rows jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  r record;
  rec jsonb;
  s public.students%ROWTYPE;
  nm text;
  raw_ph text;
  ph_digits text;
  ph text;
  cpf_in text;
  em text;
  raw_birth text;
  birth_in date;
  cep_in text;
  is_minor_in boolean;
  has_guardian boolean;
  g_name text;
  g_birth date;
  g_cpf text;
  g_phone text;
  g_email text;
  g_cep text;
  g_addr text;
  student_id uuid;
  match_count integer;
  line_no integer;
  inserted_count integer := 0;
  filled_count integer := 0;
  skipped_count integer := 0;
  rejected_count integer := 0;
  results jsonb := '[]'::jsonb;
  action text;
  err text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN
    RAISE EXCEPTION 'Apenas o administrador com licenca ativa pode importar alunos';
  END IF;
  IF coalesce(jsonb_typeof(p_rows), 'null') <> 'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Envie de 1 a 500 registros por lote';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_school::text, 67));

  FOR r IN SELECT value AS data, ordinality AS idx FROM jsonb_array_elements(p_rows) WITH ORDINALITY LOOP
    rec := r.data;
    line_no := coalesce(NULLIF(rec->>'linha', '')::integer, (r.idx + 1)::integer);
    action := 'erro';
    err := NULL;
    student_id := NULL;
    BEGIN
      nm := btrim(coalesce(rec->>'nome_completo', ''));
      raw_ph := btrim(coalesce(rec->>'telefone', ''));
      ph_digits := regexp_replace(raw_ph, '[^0-9]', '', 'g');
      IF ph_digits = '' THEN
        ph := NULL;
      ELSIF left(raw_ph, 1) = '+' AND left(ph_digits, 2) <> '55' THEN
        IF length(ph_digits) NOT BETWEEN 7 AND 15 THEN
          RAISE EXCEPTION 'Telefone internacional invalido (informe +DDI e numero)';
        END IF;
        ph := '+' || ph_digits;
      ELSE
        IF left(ph_digits, 2) = '55' AND length(ph_digits) IN (12, 13) THEN
          ph_digits := substring(ph_digits, 3);
        END IF;
        IF length(ph_digits) NOT BETWEEN 8 AND 15 THEN
          RAISE EXCEPTION 'Telefone invalido (informe com DDD ou +codigo do pais)';
        END IF;
        ph := ph_digits;
      END IF;

      cpf_in := regexp_replace(coalesce(rec->>'cpf', ''), '[^0-9]', '', 'g');
      em := lower(btrim(coalesce(rec->>'email', '')));
      raw_birth := btrim(coalesce(rec->>'data_nascimento', ''));
      cep_in := regexp_replace(coalesce(rec->>'cep', ''), '[^0-9]', '', 'g');

      IF length(nm) NOT BETWEEN 2 AND 180 THEN
        RAISE EXCEPTION 'Nome completo obrigatorio (2 a 180 caracteres)';
      END IF;
      IF cpf_in <> '' AND NOT public.onboarding_valid_cpf(cpf_in) THEN
        RAISE EXCEPTION 'CPF invalido';
      END IF;
      IF em <> '' AND (length(em) > 254 OR em !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$') THEN
        RAISE EXCEPTION 'E-mail invalido';
      END IF;
      IF cep_in <> '' AND length(cep_in) <> 8 THEN
        RAISE EXCEPTION 'CEP deve ter 8 digitos';
      END IF;

      birth_in := NULL;
      is_minor_in := NULL;
      IF raw_birth <> '' THEN
        IF raw_birth !~ '^\d{4}-\d{2}-\d{2}$' OR to_char(to_date(raw_birth, 'YYYY-MM-DD'), 'YYYY-MM-DD') <> raw_birth THEN
          RAISE EXCEPTION 'Data de nascimento invalida';
        END IF;
        birth_in := raw_birth::date;
        IF birth_in > (now() AT TIME ZONE 'America/Sao_Paulo')::date OR birth_in < DATE '1900-01-01' THEN
          RAISE EXCEPTION 'Data de nascimento fora do intervalo';
        END IF;
      END IF;

      g_name := nullif(btrim(coalesce(rec->>'responsavel_nome', '')), '');
      g_birth := NULL;
      IF nullif(btrim(coalesce(rec->>'responsavel_data_nascimento', '')), '') IS NOT NULL THEN
        g_birth := nullif(btrim(rec->>'responsavel_data_nascimento'), '')::date;
      END IF;
      g_cpf := nullif(regexp_replace(coalesce(rec->>'responsavel_cpf', ''), '[^0-9]', '', 'g'), '');
      IF g_cpf IS NOT NULL AND NOT public.onboarding_valid_cpf(g_cpf) THEN
        RAISE EXCEPTION 'CPF do responsavel invalido';
      END IF;
      g_phone := nullif(btrim(coalesce(rec->>'responsavel_telefone', '')), '');
      g_email := nullif(lower(btrim(coalesce(rec->>'responsavel_email', ''))), '');
      g_cep := nullif(regexp_replace(coalesce(rec->>'responsavel_cep', ''), '[^0-9]', '', 'g'), '');
      g_addr := nullif(btrim(coalesce(rec->>'responsavel_endereco', '')), '');
      has_guardian := (g_name IS NOT NULL OR g_cpf IS NOT NULL OR g_phone IS NOT NULL OR g_email IS NOT NULL);

      IF birth_in IS NOT NULL THEN
        is_minor_in := (birth_in + interval '18 years') > (now() AT TIME ZONE 'America/Sao_Paulo')::date;
      ELSIF has_guardian THEN
        is_minor_in := true;
      END IF;

      student_id := NULL;
      IF NULLIF(rec->>'aluno_id', '') IS NOT NULL THEN
        IF rec->>'aluno_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
          RAISE EXCEPTION 'Identificador de aluno invalido';
        END IF;
        student_id := (rec->>'aluno_id')::uuid;
        SELECT * INTO s FROM public.students WHERE school_id = p_school AND id = student_id FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'aluno_id nao pertence a esta escola';
        END IF;
        IF lower(btrim(s.full_name)) <> lower(nm) THEN
          RAISE EXCEPTION 'Nome nao coincide com o aluno_id; revise a planilha';
        END IF;
        IF cpf_in <> '' AND coalesce(s.cpf, '') <> '' AND regexp_replace(s.cpf, '[^0-9]', '', 'g') <> cpf_in THEN
          RAISE EXCEPTION 'CPF diferente do cadastro; revise manualmente';
        END IF;
      ELSE
        SELECT count(*), min(id::text)::uuid INTO match_count, student_id
        FROM public.students
        WHERE school_id = p_school
          AND cpf_in <> ''
          AND regexp_replace(coalesce(cpf, ''), '[^0-9]', '', 'g') = cpf_in;
        IF match_count > 1 THEN
          RAISE EXCEPTION 'CPF duplicado na escola; resolver manualmente';
        END IF;
        IF match_count = 0 THEN
          SELECT count(*), min(id::text)::uuid INTO match_count, student_id
          FROM public.students
          WHERE school_id = p_school
            AND lower(btrim(full_name)) = lower(nm)
            AND (
              (ph IS NOT NULL AND regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') IN (ph_digits, '55' || ph_digits))
              OR (em <> '' AND lower(coalesce(email, '')) = em)
            );
          IF match_count > 1 THEN
            RAISE EXCEPTION 'Mais de um cadastro coincide; resolver manualmente';
          END IF;
        END IF;
        IF student_id IS NOT NULL THEN
          SELECT * INTO s FROM public.students WHERE school_id = p_school AND id = student_id FOR UPDATE;
          IF lower(btrim(s.full_name)) <> lower(nm) THEN
            RAISE EXCEPTION 'CPF existente com outro nome; revisar manualmente';
          END IF;
          IF cpf_in <> '' AND coalesce(s.cpf, '') <> '' AND regexp_replace(s.cpf, '[^0-9]', '', 'g') <> cpf_in THEN
            RAISE EXCEPTION 'CPF diferente do cadastro; revisar manualmente';
          END IF;
        END IF;
      END IF;

      IF student_id IS NULL THEN
        INSERT INTO public.students(
          school_id, full_name, phone, cpf, email, birth_date, cep, address, is_minor,
          guardian_name, guardian_birth_date, guardian_cpf, guardian_phone, guardian_email, guardian_cep, guardian_address
        )
        VALUES(
          p_school, nm, ph, nullif(cpf_in, ''), nullif(em, ''), birth_in, nullif(cep_in, ''),
          nullif(btrim(coalesce(rec->>'endereco', '')), ''), is_minor_in,
          g_name, g_birth, g_cpf, g_phone, g_email, g_cep, g_addr
        )
        RETURNING id INTO student_id;
        inserted_count := inserted_count + 1;
        action := 'criado';
      ELSE
        UPDATE public.students st SET
          phone = coalesce(nullif(st.phone, ''), ph),
          cpf = coalesce(nullif(st.cpf, ''), nullif(cpf_in, '')),
          email = coalesce(nullif(st.email, ''), nullif(em, '')),
          birth_date = coalesce(st.birth_date, birth_in),
          is_minor = coalesce(st.is_minor, is_minor_in),
          cep = coalesce(nullif(st.cep, ''), nullif(cep_in, '')),
          address = coalesce(nullif(st.address, ''), nullif(btrim(coalesce(rec->>'endereco', '')), '')),
          guardian_name = coalesce(nullif(st.guardian_name, ''), g_name),
          guardian_birth_date = coalesce(st.guardian_birth_date, g_birth),
          guardian_cpf = coalesce(nullif(st.guardian_cpf, ''), g_cpf),
          guardian_phone = coalesce(nullif(st.guardian_phone, ''), g_phone),
          guardian_email = coalesce(nullif(st.guardian_email, ''), g_email),
          guardian_cep = coalesce(nullif(st.guardian_cep, ''), g_cep),
          guardian_address = coalesce(nullif(st.guardian_address, ''), g_addr)
        WHERE st.id = student_id AND st.school_id = p_school
          AND (
            (nullif(st.phone, '') IS NULL AND ph IS NOT NULL)
            OR (nullif(st.cpf, '') IS NULL AND cpf_in <> '')
            OR (nullif(st.email, '') IS NULL AND em <> '')
            OR (st.birth_date IS NULL AND birth_in IS NOT NULL)
            OR (st.is_minor IS NULL AND is_minor_in IS NOT NULL)
            OR (nullif(st.cep, '') IS NULL AND cep_in <> '')
            OR (nullif(st.address, '') IS NULL AND nullif(rec->>'endereco', '') IS NOT NULL)
            OR (nullif(st.guardian_name, '') IS NULL AND g_name IS NOT NULL)
            OR (st.guardian_birth_date IS NULL AND g_birth IS NOT NULL)
            OR (nullif(st.guardian_cpf, '') IS NULL AND g_cpf IS NOT NULL)
            OR (nullif(st.guardian_phone, '') IS NULL AND g_phone IS NOT NULL)
            OR (nullif(st.guardian_email, '') IS NULL AND g_email IS NOT NULL)
            OR (nullif(st.guardian_cep, '') IS NULL AND g_cep IS NOT NULL)
            OR (nullif(st.guardian_address, '') IS NULL AND g_addr IS NOT NULL)
          );
        IF FOUND THEN
          filled_count := filled_count + 1;
          action := 'completado';
        ELSE
          skipped_count := skipped_count + 1;
          action := 'ja_existente';
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      err := SQLERRM;
      rejected_count := rejected_count + 1;
      action := 'erro';
    END;
    results := results || jsonb_build_array(jsonb_build_object('linha', line_no, 'resultado', action, 'aluno_id', student_id, 'motivo', err));
  END LOOP;

  RETURN jsonb_build_object(
    'criados', inserted_count,
    'completados', filled_count,
    'existentes', skipped_count,
    'erros', rejected_count,
    'linhas', results
  );
END;
$function$;

-- Function: onboarding_prepare_duo_enrollment(p_school uuid, p_data jsonb)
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

-- Function: onboarding_prepare_enrollment(p_school uuid, p_data jsonb)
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
$function$;

-- Function: onboarding_prepare_enrollments_batch(p_school uuid, p_rows jsonb)
CREATE OR REPLACE FUNCTION public.onboarding_prepare_enrollments_batch(p_school uuid, p_rows jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v record; completed integer:=0; failed integer:=0; results jsonb:='[]'::jsonb; output jsonb; err text;
BEGIN
 IF auth.uid() IS NULL OR NOT public.is_school_admin(p_school) OR NOT public.has_active_school_license(p_school) THEN
  RAISE EXCEPTION 'Acesso nao autorizado';END IF;
 IF coalesce(jsonb_typeof(p_rows),'null')<>'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 200 THEN
  RAISE EXCEPTION 'Envie de 1 a 200 matriculas por vez';END IF;
 FOR v IN SELECT value AS item, ordinality AS line FROM jsonb_array_elements(p_rows) WITH ORDINALITY LOOP
  BEGIN
   output:=public.onboarding_prepare_enrollment(p_school,v.item);
   completed:=completed+1;
   results:=results||jsonb_build_array(jsonb_build_object('linha',coalesce(v.item->>'linha',v.line::text),'resultado','preparada','contrato_id',output->>'contrato_id'));
  EXCEPTION WHEN others THEN
   GET STACKED DIAGNOSTICS err=MESSAGE_TEXT;
   failed:=failed+1;
   results:=results||jsonb_build_array(jsonb_build_object('linha',coalesce(v.item->>'linha',v.line::text),'resultado','erro','motivo',err));
  END;
 END LOOP;
 RETURN jsonb_build_object('preparadas',completed,'erros',failed,'linhas',results);
END $function$;

-- Function: onboarding_valid_cpf(p_cpf text)
CREATE OR REPLACE FUNCTION public.onboarding_valid_cpf(p_cpf text)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
DECLARE s text:=regexp_replace(coalesce(p_cpf,''),'[^0-9]','','g'); n integer; i integer; sm integer; dig integer;
BEGIN
 IF length(s)<>11 OR s~'^([0-9])\1{10}$' THEN RETURN false; END IF;
 FOR n IN 9..10 LOOP
  sm:=0;
  FOR i IN 1..n LOOP sm:=sm+substring(s,i,1)::integer*(n+2-i); END LOOP;
  dig:=(sm*10)%11; IF dig=10 THEN dig:=0; END IF;
  IF dig<>substring(s,n+1,1)::integer THEN RETURN false; END IF;
 END LOOP;
 RETURN true;
END $function$;

-- Function: prepare_manual_contract(p_contract_id uuid)
CREATE OR REPLACE FUNCTION public.prepare_manual_contract(p_contract_id uuid)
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
BEGIN
  SELECT * INTO c FROM public.contracts WHERE id = p_contract_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Contrato nao encontrado'; END IF;
  IF NOT public.is_school_admin(c.school_id) OR NOT public.has_active_school_license(c.school_id) THEN
    RAISE EXCEPTION 'Acesso negado a esta escola';
  END IF;
  IF EXISTS (SELECT 1 FROM public.external_signatures WHERE contract_id = c.id) THEN
    RAISE EXCEPTION 'Este contrato usa assinatura externa e nao pode ser convertido';
  END IF;
  IF c.status = 'ready_manual' THEN RETURN false; END IF;
  IF c.status <> 'pre_enrolled' THEN RAISE EXCEPTION 'Conclua o pre-cadastro antes de gerar o documento'; END IF;

  s := c.student_snapshot;
  IF s IS NULL OR jsonb_typeof(s) <> 'object' THEN
    RAISE EXCEPTION 'Pre-matricula incompleta';
  END IF;

  IF c.kind = 'dupla' THEN
    s1 := coalesce(s->'student1', s);
    s2 := s->'student2';
    IF s2 IS NULL OR jsonb_typeof(s2) <> 'object' THEN
      RAISE EXCEPTION 'Dados do 2º aluno da dupla incompletos';
    END IF;
    IF NULLIF(btrim(s1->>'full_name'), '') IS NULL OR NULLIF(btrim(s2->>'full_name'), '') IS NULL THEN
      RAISE EXCEPTION 'Nome completo de ambos os alunos e obrigatorio';
    END IF;
  ELSE
    IF NULLIF(btrim(s->>'full_name'), '') IS NULL THEN
      RAISE EXCEPTION 'Nome completo do aluno e obrigatorio';
    END IF;
  END IF;

  UPDATE public.contracts
  SET status = 'ready_manual', token_hash = NULL, token_expires_at = NULL
  WHERE id = c.id;

  RETURN true;
END;
$function$;

-- Function: prevent_school_transfer()
CREATE OR REPLACE FUNCTION public.prevent_school_transfer()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
 IF OLD.school_id IS DISTINCT FROM NEW.school_id THEN
  RAISE EXCEPTION 'Nao e permitido transferir registros entre escolas';
 END IF;
 RETURN NEW;
END; $function$;

-- Function: purge_school_permanently(p_school uuid)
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
END; $function$;

-- Function: record_assinapi_event(p_event_id text, p_request_id text, p_event_type text, p_status text, p_verification_url text, p_final_sha256 text)
CREATE OR REPLACE FUNCTION public.record_assinapi_event(p_event_id text, p_request_id text, p_event_type text, p_status text, p_verification_url text DEFAULT NULL::text, p_final_sha256 text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE rec public.external_signatures%ROWTYPE;
BEGIN
 IF p_event_id IS NULL OR length(p_event_id)<4 OR length(p_event_id)>200 THEN RAISE EXCEPTION 'Evento invalido'; END IF;
 IF p_status NOT IN ('sent','in_progress','completed','declined','cancelled','expired') THEN RAISE EXCEPTION 'Estado invalido'; END IF;
 SELECT * INTO rec FROM public.external_signatures WHERE provider_request_id=p_request_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Assinatura desconhecida'; END IF;
 IF EXISTS(SELECT 1 FROM public.assinapi_webhook_events WHERE event_id=p_event_id) THEN RETURN false; END IF;
 INSERT INTO public.assinapi_webhook_events(event_id,request_id,event_type) VALUES(p_event_id,p_request_id,p_event_type);
 IF rec.status NOT IN ('completed','declined','cancelled','expired') THEN
  UPDATE public.external_signatures SET status=p_status,
   completed_at=CASE WHEN p_status='completed' THEN now() ELSE completed_at END,
   verification_url=COALESCE(p_verification_url,verification_url),final_sha256=COALESCE(p_final_sha256,final_sha256),
   backup_status=CASE WHEN p_status='completed' THEN 'pending' ELSE backup_status END,
   updated_at=now()
  WHERE id=rec.id;
 END IF;
 IF p_status='completed' THEN PERFORM public.finalize_external_enrollment(rec.id); END IF;
 RETURN true;
END;$function$;

-- Function: redeem_school_renewal_key(p_school uuid, p_key text)
CREATE OR REPLACE FUNCTION public.redeem_school_renewal_key(p_school uuid, p_key text)
 RETURNS date
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  k public.school_renewal_keys%rowtype;
  local_today date;
  expiration date;
  verified_email text;
BEGIN
  IF NOT public.is_school_admin(p_school) THEN
    RAISE EXCEPTION 'Você não administra esta escola';
  END IF;

  IF EXISTS(SELECT 1 FROM public.schools WHERE id = p_school AND deletion_requested_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Restaure a escola antes de aplicar uma chave';
  END IF;

  SELECT lower(email) INTO verified_email
  FROM auth.users
  WHERE id = auth.uid() AND email_confirmed_at IS NOT NULL;

  IF verified_email IS NULL THEN
    RAISE EXCEPTION 'Confirme seu e-mail';
  END IF;

  IF p_key IS NULL OR p_key !~* '^CAMP-[A-F0-9]{8}-[A-F0-9]{8}-[A-F0-9]{8}-[A-F0-9]{8}$' THEN
    RAISE EXCEPTION 'Código inválido';
  END IF;

  SELECT * INTO k FROM public.school_renewal_keys
  WHERE school_id = p_school AND code_hash = encode(sha256(convert_to(upper(btrim(p_key)),'utf8')),'hex') FOR UPDATE;

  IF NOT FOUND OR k.revoked_at IS NOT NULL OR k.redeemed_at IS NOT NULL OR k.recipient_email <> verified_email THEN
    RAISE EXCEPTION 'Chave não encontrada, revogada, utilizada ou vinculada a outro administrador';
  END IF;

  local_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  expiration := CASE k.validity_mode
    WHEN 'days' THEN local_today + k.validity_days - 1
    WHEN 'date' THEN k.expires_on
    ELSE NULL
  END;

  IF expiration IS NOT NULL AND expiration < local_today THEN
    RAISE EXCEPTION 'Esta chave já venceu';
  END IF;

  UPDATE public.school_licenses
  SET kind = k.kind,
      expires_on = expiration,
      suspended_at = NULL,
      plan = COALESCE(k.plan, plan, 'essencial'),
      extra_students_packs = COALESCE(k.extra_students_packs, extra_students_packs, 0),
      extra_teachers = COALESCE(k.extra_teachers, extra_teachers, 0),
      updated_by = auth.uid(),
      updated_at = now(),
      note = 'Renovada com chave individual'
  WHERE school_id = p_school;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Licença desta escola não encontrada';
  END IF;

  UPDATE public.school_renewal_keys
  SET redeemed_at = now(), redeemed_by = auth.uid()
  WHERE id = k.id;

  INSERT INTO public.license_events(school_id, action, actor_id, detail)
  VALUES (
    p_school, 'chave_renovacao_utilizada', auth.uid(),
    jsonb_build_object(
      'validade', expiration,
      'tipo', k.kind,
      'plano', COALESCE(k.plan, 'essencial'),
      'adicionais_alunos_packs', COALESCE(k.extra_students_packs, 0),
      'adicionais_professores', COALESCE(k.extra_teachers, 0)
    )
  );

  RETURN expiration;
END;
$function$;

-- Function: remove_school_member(p_school uuid, p_user uuid)
CREATE OR REPLACE FUNCTION public.remove_school_member(p_school uuid, p_user uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 IF NOT public.is_school_admin(p_school) THEN RAISE EXCEPTION 'Acesso negado'; END IF;
 PERFORM 1 FROM public.schools WHERE id=p_school FOR UPDATE;
 IF EXISTS(SELECT 1 FROM public.school_members WHERE school_id=p_school AND user_id=p_user AND role='admin')
  AND (SELECT count(*) FROM public.school_members WHERE school_id=p_school AND role='admin')<=1
 THEN RAISE EXCEPTION 'A escola precisa ter pelo menos um administrador'; END IF;
 DELETE FROM public.school_members WHERE school_id=p_school AND user_id=p_user;
END; $function$;

-- Function: revoke_license_key(p_key_id uuid)
CREATE OR REPLACE FUNCTION public.revoke_license_key(p_key_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 IF NOT public.is_platform_admin() THEN RAISE EXCEPTION 'Acesso restrito'; END IF;
 UPDATE public.license_keys SET revoked_at=now() WHERE id=p_key_id AND redeemed_at IS NULL AND revoked_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Chave ja usada, revogada ou inexistente'; END IF;
 INSERT INTO public.license_events(key_id,action,actor_id) VALUES(p_key_id,'chave_revogada',auth.uid());
END; $function$;

-- Function: revoke_school_renewal_key(p_key uuid)
CREATE OR REPLACE FUNCTION public.revoke_school_renewal_key(p_key uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE sid uuid;
BEGIN
 IF NOT public.is_platform_admin() THEN RAISE EXCEPTION 'Acesso restrito'; END IF;
 UPDATE public.school_renewal_keys SET revoked_at=now()
 WHERE id=p_key AND redeemed_at IS NULL AND revoked_at IS NULL RETURNING school_id INTO sid;
 IF sid IS NULL THEN RAISE EXCEPTION 'Chave ja utilizada, revogada ou nao encontrada'; END IF;
 INSERT INTO public.license_events(school_id,action,actor_id)
 VALUES(sid,'chave_renovacao_revogada',auth.uid());
END; $function$;

-- Function: schedule_school_deletion(p_school uuid, p_confirm_name text)
CREATE OR REPLACE FUNCTION public.schedule_school_deletion(p_school uuid, p_confirm_name text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_school public.schools%rowtype;
  v_due timestamptz := now() + interval '30 days';
begin
  if auth.uid() is null then
    raise exception 'Entre na sua conta.';
  end if;

  select * into v_school
  from public.schools
  where id = p_school
  for update;

  if not found then
    raise exception 'Escola não encontrada.';
  end if;

  if not (public.is_school_super_admin(p_school) or public.is_platform_admin()) then
    raise exception 'Somente o Administrador Super desta escola pode agendar a exclusão.';
  end if;

  if v_school.deletion_requested_at is not null then
    raise exception 'Esta escola já está com exclusão agendada.';
  end if;

  if lower(btrim(coalesce(p_confirm_name, ''))) <> lower(btrim(v_school.name)) then
    raise exception 'Digite exatamente o nome da escola para confirmar a exclusão.';
  end if;

  update public.schools
  set deletion_requested_at = now(),
      deletion_due_at = v_due,
      deletion_requested_by = auth.uid()
  where id = p_school;

  update public.school_licenses
  set suspended_at = coalesce(suspended_at, now()),
      suspended_reason = 'Exclusão solicitada pelo administrador',
      updated_at = now()
  where school_id = p_school;

  perform public.log_license_event(
    p_school,
    null,
    'exclusao_agendada',
    jsonb_build_object('expira_em', v_due, 'observacao', 'Janela de restauração de 30 dias iniciada')
  );

  return jsonb_build_object('school_id', p_school, 'deletion_due_at', v_due);
end;
$function$;

-- Function: school_admin_accept_invite(p_token text)
CREATE OR REPLACE FUNCTION public.school_admin_accept_invite(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_clean text := split_part(split_part(split_part(btrim(coalesce(p_token, '')), '#', 1), '&', 1), '?', 1);
  v_hash text;
  v_invite public.school_admin_invites%rowtype;
  v_my_email text;
begin
  if auth.uid() is null then
    raise exception 'Entre na sua conta para aceitar o convite.';
  end if;

  if v_clean = '' then
    raise exception 'Token de convite inválido.';
  end if;

  v_hash := encode(sha256(convert_to(v_clean, 'utf8')), 'hex');

  select * into v_invite
  from public.school_admin_invites i
  where i.token_hash = v_hash
    and i.revoked_at is null
    and i.expires_at > now()
  for update;

  if not found then
    raise exception 'O convite expirou, foi revogado ou não existe.';
  end if;

  select lower(btrim(coalesce(u.email, p.email, '')))
  into v_my_email
  from auth.users u
  left join public.profiles p on p.id = u.id
  where u.id = auth.uid();

  if v_my_email <> lower(btrim(v_invite.email)) then
    raise exception 'Este convite foi enviado exclusivamente para %.', v_invite.email;
  end if;

  insert into public. profiles (id, email)
  values (auth.uid(), v_my_email)
  on conflict (id) do update set email = excluded.email;

  insert into public.school_members (school_id, user_id, role)
  values (v_invite.school_id, auth.uid(), 'admin')
  on conflict (school_id, user_id) do update set role = 'admin';

  if v_invite.also_teacher then
    perform public.school_admin_toggle_teacher(v_invite.school_id, auth.uid(), true, v_invite.full_name);
  end if;

  update public.school_admin_invites
  set accepted_at = coalesce(accepted_at, now()),
      accepted_by = coalesce(accepted_by, auth.uid())
  where id = v_invite.id;

  return jsonb_build_object(
    'ok', true,
    'school_id', v_invite.school_id,
    'also_teacher', v_invite.also_teacher
  );
end;
$function$;

-- Function: school_admin_create_invite(p_school uuid, p_name text, p_email text, p_also_teacher boolean)
CREATE OR REPLACE FUNCTION public.school_admin_create_invite(p_school uuid, p_name text, p_email text, p_also_teacher boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_name text := btrim(coalesce(p_name, ''));
  v_token text;
  v_hash text;
  v_existing_user uuid;
  v_invite public.school_admin_invites%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Sessão inválida.';
  end if;

  if not (public.is_school_super_admin(p_school) or public.is_platform_admin()) then
    raise exception 'Somente o Administrador Super pode convidar outros administradores para a escola.';
  end if;

  if length(v_name) < 2 or length(v_name) > 160 then
    raise exception 'Informe o nome completo do administrador convidado.';
  end if;

  if v_email = '' or v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then
    raise exception 'Informe um e-mail válido para o convite.';
  end if;

  -- Verifica se já é administrador ativo da escola
  select p.id into v_existing_user
  from public.profiles p
  where lower(btrim(p.email)) = v_email
  limit 1;

  if v_existing_user is not null and exists (
    select 1 from public.school_members m
    where m.school_id = p_school and m.user_id = v_existing_user and m.role = 'admin'
  ) then
    if p_also_teacher then
      perform public.school_admin_toggle_teacher(p_school, v_existing_user, true, v_name);
    end if;
    return jsonb_build_object(
      'already_member', true,
      'user_id', v_existing_user,
      'email', v_email,
      'full_name', v_name,
      'also_teacher', p_also_teacher
    );
  end if;

  -- Revoga convites anteriores em aberto para este mesmo e-mail na escola
  update public.school_admin_invites
  set revoked_at = now()
  where school_id = p_school
    and lower(btrim(email)) = v_email
    and accepted_at is null
    and revoked_at is null;

  -- Gera token criptograficamente seguro via pg_catalog nativo sem depender de extensões externas
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_hash := encode(sha256(convert_to(v_token, 'utf8')), 'hex');

  insert into public.school_admin_invites (
    school_id, email, full_name, also_teacher, token_hash, invite_token, expires_at, created_by
  ) values (
    p_school, v_email, v_name, coalesce(p_also_teacher, false), v_hash, v_token, now() + interval '14 days', auth.uid()
  )
  returning * into v_invite;

  -- Se já marcou que também será professor, garante o cadastro do professor na escola desde já
  if p_also_teacher then
    if not exists (
      select 1 from public.teachers t
      where t.school_id = p_school and lower(btrim(coalesce(t.email, ''))) = v_email
    ) then
      insert into public.teachers (school_id, name, email, active)
      values (p_school, v_name, v_email, true);
    else
      update public.teachers
      set active = true
      where school_id = p_school and lower(btrim(coalesce(email, ''))) = v_email;
    end if;
  end if;

  return jsonb_build_object(
    'already_member', false,
    'invite_id', v_invite.id,
    'token', v_token,
    'email', v_invite.email,
    'full_name', v_invite.full_name,
    'also_teacher', v_invite.also_teacher,
    'expires_at', v_invite.expires_at
  );
end;
$function$;

-- Function: school_admin_invite_preview(p_token text)
CREATE OR REPLACE FUNCTION public.school_admin_invite_preview(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_clean text := split_part(split_part(split_part(btrim(coalesce(p_token, '')), '#', 1), '&', 1), '?', 1);
  v_hash text;
  v_invite public.school_admin_invites%rowtype;
  v_school_name text;
  v_user record;
begin
  if v_clean = '' then
    return null;
  end if;

  v_hash := encode(sha256(convert_to(v_clean, 'utf8')), 'hex');

  select * into v_invite
  from public.school_admin_invites i
  where i.token_hash = v_hash
    and i.revoked_at is null
    and i.expires_at > now()
  limit 1;

  if not found then
    return null;
  end if;

  select s.name into v_school_name
  from public.schools s
  where s.id = v_invite.school_id;

  select u.id, (u.email_confirmed_at is not null) as email_confirmed
  into v_user
  from auth.users u
  where lower(btrim(u.email)) = lower(btrim(v_invite.email))
  limit 1;

  return jsonb_build_object(
    'invite_id', v_invite.id,
    'school_id', v_invite.school_id,
    'school_name', coalesce(v_school_name, 'Escola Campanella'),
    'full_name', v_invite.full_name,
    'email', v_invite.email,
    'also_teacher', v_invite.also_teacher,
    'already_accepted', (v_invite.accepted_at is not null),
    'account_exists', (v_user.id is not null),
    'email_confirmed', coalesce(v_user.email_confirmed, false)
  );
end;
$function$;

-- Function: school_admin_list(p_school uuid)
CREATE OR REPLACE FUNCTION public.school_admin_list(p_school uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_school public.schools%rowtype;
  v_admins jsonb := '[]'::jsonb;
  v_invites jsonb := '[]'::jsonb;
begin
  if auth.uid() is null then
    raise exception 'Sessão inválida.';
  end if;

  if not (public.is_school_admin(p_school) or public.is_platform_admin()) then
    raise exception 'Sem permissão para consultar os administradores desta escola.';
  end if;

  select * into v_school
  from public.schools
  where id = p_school;

  if not found then
    raise exception 'Escola não encontrada.';
  end if;

  select coalesce(jsonb_agg(row_to_json(q)::jsonb order by q.is_super desc, q.created_at asc), '[]'::jsonb)
  into v_admins
  from (
    select
      m.user_id,
      coalesce(nullif(btrim(u.raw_user_meta_data->>'full_name'), ''), split_part(coalesce(p.email, u.email, ''), '@', 1), 'Administrador') as full_name,
      lower(btrim(coalesce(p.email, u.email, ''))) as email,
      (m.user_id = v_school.admin_user_id) as is_super,
      m.created_at,
      t.id as teacher_id,
      coalesce(t.active, false) as is_teacher
    from public.school_members m
    left join public.profiles p on p.id = m.user_id
    left join auth.users u on u.id = m.user_id
    left join lateral (
      select t1.id, t1.active
      from public.teachers t1
      where t1.school_id = p_school
        and lower(btrim(coalesce(t1.email, ''))) = lower(btrim(coalesce(p.email, u.email, '')))
      order by t1.active desc, t1.created_at asc
      limit 1
    ) t on true
    where m.school_id = p_school
      and m.role = 'admin'
  ) q;

  select coalesce(jsonb_agg(row_to_json(inv)::jsonb order by inv.created_at desc), '[]'::jsonb)
  into v_invites
  from (
    select
      i.id,
      i.full_name,
      i.email,
      i.also_teacher,
      i.invite_token,
      i.expires_at,
      i.created_at
    from public.school_admin_invites i
    where i.school_id = p_school
      and i.accepted_at is null
      and i.revoked_at is null
      and i.expires_at > now()
  ) inv;

  return jsonb_build_object(
    'school_id', p_school,
    'super_admin_user_id', v_school.admin_user_id,
    'is_super_admin', (v_school.admin_user_id = auth.uid() or public.is_platform_admin()),
    'admins', v_admins,
    'invites', v_invites
  );
end;
$function$;

-- Function: school_admin_remove_member(p_school uuid, p_user_id uuid)
CREATE OR REPLACE FUNCTION public.school_admin_remove_member(p_school uuid, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_school public.schools%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Sessão inválida.';
  end if;

  if not (public.is_school_super_admin(p_school) or public.is_platform_admin()) then
    raise exception 'Somente o Administrador Super pode remover outros administradores.';
  end if;

  select * into v_school
  from public.schools
  where id = p_school;

  if not found then
    raise exception 'Escola não encontrada.';
  end if;

  if p_user_id = v_school.admin_user_id then
    raise exception 'O Administrador Super não pode ser removido. Para alterar o Administrador Super, utilize a transferência de titularidade.';
  end if;

  delete from public.school_members
  where school_id = p_school
    and user_id = p_user_id
    and role = 'admin';

  return jsonb_build_object('ok', true, 'removed_user_id', p_user_id);
end;
$function$;

-- Function: school_admin_revoke_invite(p_school uuid, p_invite_id uuid)
CREATE OR REPLACE FUNCTION public.school_admin_revoke_invite(p_school uuid, p_invite_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
begin
  if auth.uid() is null then
    raise exception 'Sessão inválida.';
  end if;

  if not (public.is_school_super_admin(p_school) or public.is_platform_admin()) then
    raise exception 'Somente o Administrador Super pode revogar convites de administrador.';
  end if;

  update public.school_admin_invites
  set revoked_at = now()
  where id = p_invite_id
    and school_id = p_school
    and accepted_at is null;

  return jsonb_build_object('ok', true, 'invite_id', p_invite_id);
end;
$function$;

-- Function: school_admin_toggle_teacher(p_school uuid, p_user_id uuid, p_enable boolean, p_name text)
CREATE OR REPLACE FUNCTION public.school_admin_toggle_teacher(p_school uuid, p_user_id uuid, p_enable boolean DEFAULT true, p_name text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_email text;
  v_name text;
  v_teacher public.teachers%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Sessão inválida.';
  end if;

  if not (public.is_school_super_admin(p_school) or public.is_platform_admin() or (public.is_school_admin(p_school) and p_user_id = auth.uid())) then
    raise exception 'Apenas o Administrador Super (ou o próprio administrador) pode alterar a habilitação como professor.';
  end if;

  if not exists (
    select 1 from public.school_members m
    where m.school_id = p_school and m.user_id = p_user_id and m.role = 'admin'
  ) then
    raise exception 'Este usuário não é administrador desta escola.';
  end if;

  select
    lower(btrim(coalesce(p.email, u.email, ''))),
    coalesce(nullif(btrim(p_name), ''), nullif(btrim(u.raw_user_meta_data->>'full_name'), ''), split_part(coalesce(p.email, u.email, ''), '@', 1), 'Professor')
  into v_email, v_name
  from auth.users u
  left join public.profiles p on p.id = u.id
  where u.id = p_user_id;

  if coalesce(v_email, '') = '' then
    raise exception 'Não foi possível localizar o e-mail deste administrador.';
  end if;

  select * into v_teacher
  from public.teachers t
  where t.school_id = p_school
    and lower(btrim(coalesce(t.email, ''))) = v_email
  order by t.active desc, t.created_at asc
  limit 1
  for update;

  if p_enable then
    if v_teacher.id is null then
      insert into public.teachers (school_id, name, email, active)
      values (p_school, v_name, v_email, true)
      returning * into v_teacher;
    else
      update public.teachers
      set active = true,
          name = coalesce(nullif(btrim(p_name), ''), v_teacher.name)
      where id = v_teacher.id
      returning * into v_teacher;
    end if;

    -- Se a tabela de vínculos docentes do calendário V6 existir, vincula automaticamente o user_id
    if to_regclass('public.calendar_teacher_accounts') is not null then
      execute 'insert into public.calendar_teacher_accounts (school_id, teacher_id, user_id, email)
               values ($1, $2, $3, $4)
               on conflict (teacher_id) do update set user_id = excluded.user_id, email = excluded.email'
      using p_school, v_teacher.id, p_user_id, v_email;
    end if;
  else
    if v_teacher.id is not null then
      update public.teachers
      set active = false
      where id = v_teacher.id
      returning * into v_teacher;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'user_id', p_user_id,
    'teacher_id', v_teacher.id,
    'is_teacher', coalesce(v_teacher.active, false)
  );
end;
$function$;

-- Function: school_drive_connection_status(p_school uuid)
CREATE OR REPLACE FUNCTION public.school_drive_connection_status(p_school uuid)
 RETURNS TABLE(connected boolean, last_success_at timestamp with time zone, last_error text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT exists(SELECT 1 FROM public.school_drive_connections WHERE school_id=p_school),
 (SELECT d.last_success_at FROM public.school_drive_connections d WHERE d.school_id=p_school),
 (SELECT d.last_error FROM public.school_drive_connections d WHERE d.school_id=p_school)
 WHERE public.is_school_admin(p_school);
$function$;

-- Function: set_teacher_access_code(p_teacher uuid, p_code text)
CREATE OR REPLACE FUNCTION public.set_teacher_access_code(p_teacher uuid, p_code text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE sid uuid;
BEGIN
 SELECT school_id INTO sid FROM public.teachers WHERE id=p_teacher AND active=true;
 IF sid IS NULL OR NOT public.is_school_admin(sid) THEN RAISE EXCEPTION 'Professor indisponivel ou acesso negado'; END IF;
 IF length(p_code)<8 OR length(p_code)>60 THEN RAISE EXCEPTION 'Use codigo de 8 a 60 caracteres'; END IF;
 INSERT INTO public.teacher_access_codes(teacher_id,school_id,code_hash)
 VALUES(p_teacher,sid,extensions.crypt(p_code,extensions.gen_salt('bf')))
 ON CONFLICT(teacher_id) DO UPDATE SET code_hash=excluded.code_hash,updated_at=now();
END; $function$;

-- Function: stamp_updated_at()
CREATE OR REPLACE FUNCTION public.stamp_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin new.updated_at=now();return new;end;$function$;

-- Function: student_portal_get_or_create(p_school uuid, p_student uuid)
CREATE OR REPLACE FUNCTION public.student_portal_get_or_create(p_school uuid, p_student uuid)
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

-- Function: student_portal_regenerate(p_school uuid, p_student uuid)
CREATE OR REPLACE FUNCTION public.student_portal_regenerate(p_school uuid, p_student uuid)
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

-- Function: student_portal_revoke(p_school uuid, p_student uuid)
CREATE OR REPLACE FUNCTION public.student_portal_revoke(p_school uuid, p_student uuid)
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

-- Function: student_portal_settings(p_school uuid, p_student uuid, p_show_lesson_count boolean)
CREATE OR REPLACE FUNCTION public.student_portal_settings(p_school uuid, p_student uuid, p_show_lesson_count boolean)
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

-- Function: student_portal_view(p_token text, p_from date, p_to date)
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

-- Function: student_reports_list(p_school uuid, p_student uuid, p_from date, p_to date)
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

-- Function: submit_budget_pre_enrollment(p_lead_id uuid, p_student jsonb, p_terms jsonb)
CREATE OR REPLACE FUNCTION public.submit_budget_pre_enrollment(p_lead_id uuid, p_student jsonb, p_terms jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  l public.leads%ROWTYPE;
  c public.contracts%ROWTYPE;
  s1 jsonb;
  s2 jsonb;
  v_school_id uuid;
  v_is_duo boolean;
  v_kind text;
  v_contract_id uuid;
  v_template_html text;
  v_interview_id uuid;
BEGIN
  -- 1. Validar existência do lead
  SELECT * INTO l FROM public.leads WHERE id = p_lead_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead nao encontrado';
  END IF;

  v_school_id := l.school_id;
  IF v_school_id IS NOT NULL AND NOT public.has_active_school_license(v_school_id) THEN
    RAISE EXCEPTION 'Escola temporariamente indisponivel';
  END IF;

  v_kind := coalesce(p_terms->>'kind', l.kind, 'individual');
  v_is_duo := (v_kind = 'dupla' OR (p_terms->>'is_duo')::boolean = true);
  IF v_is_duo THEN
    v_kind := 'dupla';
  ELSIF (p_student->>'guardian_name' IS NOT NULL AND btrim(p_student->>'guardian_name') <> '') THEN
    v_kind := 'menor';
  ELSE
    v_kind := 'individual';
  END IF;

  -- 2. Atualizar dados do lead e avançar pipeline para 'pre_matricula_feita'
  IF v_is_duo THEN
    s1 := coalesce(p_student->'student1', p_student);
    s2 := p_student->'student2';
    UPDATE public.leads SET
      name = coalesce(NULLIF(btrim(s1->>'full_name'), ''), name),
      student2_name = coalesce(NULLIF(btrim(s2->>'full_name'), ''), student2_name),
      guardian_name = coalesce(NULLIF(btrim(p_student->>'guardian_name'), ''), guardian_name),
      phone = coalesce(NULLIF(btrim(s1->>'phone'), ''), phone),
      email = coalesce(NULLIF(btrim(s1->>'email'), ''), email),
      crm_stage = 'pre_matricula_feita',
      updated_at = now()
    WHERE id = l.id;
  ELSE
    UPDATE public.leads SET
      name = coalesce(NULLIF(btrim(p_student->>'full_name'), ''), name),
      guardian_name = coalesce(NULLIF(btrim(p_student->>'guardian_name'), ''), guardian_name),
      phone = coalesce(NULLIF(btrim(p_student->>'phone'), ''), phone),
      email = coalesce(NULLIF(btrim(p_student->>'email'), ''), email),
      crm_stage = 'pre_matricula_feita',
      updated_at = now()
    WHERE id = l.id;
  END IF;

  -- 3. Buscar ou criar contrato vinculado
  SELECT * INTO c FROM public.contracts
  WHERE lead_id = l.id AND status IN ('draft', 'sent', 'pre_enrolled')
  ORDER BY created_at DESC LIMIT 1 FOR UPDATE;

  IF FOUND THEN
    UPDATE public.contracts SET
      student_snapshot = p_student,
      status = 'pre_enrolled',
      terms = coalesce(p_terms, terms),
      kind = v_kind,
      token_hash = NULL,
      token_expires_at = NULL,
      updated_at = now()
    WHERE id = c.id;
    v_contract_id := c.id;
  ELSE
    v_template_html := '<div class="preexisting-contract-doc"><h2>Contrato de Prestação de Serviços Educacionais</h2><p>Contrato em elaboração pela escola a partir da pré-matrícula aceita pelo aluno.</p></div>';

    IF p_terms->>'interview_id' IS NOT NULL AND (p_terms->>'interview_id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_interview_id := (p_terms->>'interview_id')::uuid;
    ELSE
      v_interview_id := NULL;
    END IF;

    INSERT INTO public.contracts (
      school_id, lead_id, interview_id, kind, status, terms,
      template_html, template_version, student_snapshot
    ) VALUES (
      v_school_id,
      l.id,
      v_interview_id,
      v_kind,
      'pre_enrolled',
      coalesce(p_terms, '{}'::jsonb),
      v_template_html,
      'budget-pre-enrollment-v1',
      p_student
    ) RETURNING id INTO v_contract_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'pre_enrolled', true,
    'contract_id', v_contract_id,
    'lead_id', l.id,
    'message', 'Pré-matrícula recebida com sucesso. A escola entrará em contato sobre o contrato.'
  );
END;
$function$;

-- Function: transfer_school_admin(p_school uuid, p_email text)
CREATE OR REPLACE FUNCTION public.transfer_school_admin(p_school uuid, p_email text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_target uuid;
  v_school public.schools%rowtype;
  v_email text := lower(btrim(coalesce(p_email, '')));
begin
  if auth.uid() is null then
    raise exception 'Sessão inválida.';
  end if;

  select * into v_school
  from public.schools
  where id = p_school
  for update;

  if not found then
    raise exception 'Escola não encontrada.';
  end if;

  if not (public.is_school_super_admin(p_school) or public.is_platform_admin()) then
    raise exception 'Apenas o Administrador Super atual ou o gestor da plataforma pode transferir o cargo de Administrador Super.';
  end if;

  select id into v_target
  from public.profiles
  where lower(btrim(email)) = v_email;

  if v_target is null then
    raise exception 'O novo administrador precisa criar uma conta no Campanella antes da transferência.';
  end if;

  if v_target = v_school.admin_user_id then
    raise exception 'Este usuário já é o Administrador Super desta escola.';
  end if;

  update public.schools
  set admin_user_id = v_target
  where id = p_school;

  insert into public.school_members(school_id, user_id, role)
  values (p_school, v_target, 'admin')
  on conflict (school_id, user_id) do update set role = 'admin';

  insert into public.school_members(school_id, user_id, role)
  values (p_school, v_school.admin_user_id, 'admin')
  on conflict (school_id, user_id) do update set role = 'admin';

  perform public.log_license_event(
    p_school,
    null,
    'administrador_transferido',
    jsonb_build_object('novo_email', v_email, 'novo_admin', v_target, 'antigo_super_mantido_como_admin', v_school.admin_user_id)
  );
end;
$function$;

-- Function: trg_attach_enrollment_from_contract_fn()
CREATE OR REPLACE FUNCTION public.trg_attach_enrollment_from_contract_fn()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF NEW.enrollment_id IS NULL AND NEW.contract_id IS NOT NULL THEN
    SELECT c.enrollment_id INTO NEW.enrollment_id
      FROM public.contracts c
     WHERE c.id = NEW.contract_id;
  END IF;
  RETURN NEW;
END;
$function$;

-- Function: trg_contracts_ensure_enrollment_fn()
CREATE OR REPLACE FUNCTION public.trg_contracts_ensure_enrollment_fn()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_enr_id uuid;
  v_prev_enr uuid;
  v_start date;
  v_end date;
  v_teacher uuid;
  v_pkg uuid;
  v_lessons_cnt integer;
  v_weekly_freq integer;
  v_mode text;
  v_origin text;
  v_status text;
  v_sched_data jsonb;
BEGIN
  IF NEW.enrollment_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_start := NULLIF(NEW.terms->>'start_date', '')::date;
  v_end := NULLIF(NEW.terms->>'end_date', '')::date;
  v_teacher := CASE WHEN (NEW.terms->>'teacher_id') ~* '^[0-9a-f-]{36}$' THEN (NEW.terms->>'teacher_id')::uuid ELSE NULL END;
  IF v_teacher IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.teachers t WHERE t.id = v_teacher) THEN
    v_teacher := NULL;
  END IF;
  v_pkg := CASE WHEN (NEW.terms->>'package_id') ~* '^[0-9a-f-]{36}$' THEN (NEW.terms->>'package_id')::uuid ELSE NULL END;
  IF v_pkg IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.packages p WHERE p.id = v_pkg) THEN
    v_pkg := NULL;
  END IF;
  v_lessons_cnt := CASE WHEN (NEW.terms->>'lessons_count') ~ '^\d+$' THEN (NEW.terms->>'lessons_count')::integer ELSE NULL END;
  v_weekly_freq := CASE WHEN (NEW.terms->>'weekly_frequency') ~ '^\d+$' THEN (NEW.terms->>'weekly_frequency')::integer ELSE NULL END;

  v_mode := coalesce(NULLIF(NEW.terms->>'enrollment_mode', ''), 'package');
  IF v_mode NOT IN ('package', 'recurrence', 'custom') THEN v_mode := 'package'; END IF;

  v_origin := CASE
    WHEN NEW.enrollment_origin = 'ongoing' OR (NEW.terms->'ongoing') IS NOT NULL THEN 'ongoing'
    WHEN coalesce((NEW.terms->>'is_preexisting_contract')::boolean, false) THEN 'preexisting'
    WHEN NEW.previous_contract_id IS NOT NULL THEN 'renewal'
    ELSE 'new'
  END;

  v_status := public.derive_enrollment_status(NEW.status, v_start, v_end, NEW.closure_reason);

  IF NEW.previous_contract_id IS NOT NULL THEN
    SELECT c0.enrollment_id INTO v_prev_enr
      FROM public.contracts c0
     WHERE c0.id = NEW.previous_contract_id AND c0.school_id = NEW.school_id;
  END IF;

  v_sched_data := jsonb_strip_nulls(jsonb_build_object(
    'calendar_v6', NEW.terms->'calendar_v6',
    'lesson_schedule', NEW.terms->'lesson_schedule',
    'weekly_days', NEW.terms->'weekly_days',
    'lesson_time', NEW.terms->>'lesson_time'
  ));

  INSERT INTO public.enrollments (
    school_id, student_id, student2_id, lead_id, teacher_id,
    course, package_id, package_name, kind, enrollment_mode,
    lessons_count, weekly_frequency, start_date, end_date, schedule_from_date,
    origin, status, previous_enrollment_id, schedule_data, ongoing_data,
    closed_at, closure_reason, created_by
  ) VALUES (
    NEW.school_id, NEW.student_id, NEW.student2_id, NEW.lead_id, v_teacher,
    NEW.terms->>'course', v_pkg, NEW.terms->>'package_name',
    CASE WHEN NEW.kind IN ('individual', 'menor', 'dupla') THEN NEW.kind ELSE 'individual' END,
    v_mode,
    v_lessons_cnt, v_weekly_freq, v_start, v_end, NEW.schedule_from_date,
    v_origin, v_status, v_prev_enr, coalesce(v_sched_data, '{}'::jsonb), NEW.terms->'ongoing',
    NEW.closed_at, NEW.closure_reason, NEW.created_by
  )
  RETURNING id INTO v_enr_id;

  NEW.enrollment_id := v_enr_id;
  RETURN NEW;
END;
$function$;

-- Function: trg_contracts_pipeline()
CREATE OR REPLACE FUNCTION public.trg_contracts_pipeline()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.lead_id IS NOT NULL AND NEW.status <> 'void' THEN
    PERFORM public.crm_apply_trigger_for_lead(NEW.school_id, NEW.lead_id, 'contract_created');
  END IF;
  RETURN NEW;
END;
$function$;

-- Function: trg_contracts_sync_enrollment_fn()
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

-- Function: trg_crm_activities_pipeline()
CREATE OR REPLACE FUNCTION public.trg_crm_activities_pipeline()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_contact_count integer;
BEGIN
  IF NEW.kind = 'contact' THEN
    SELECT count(*) INTO v_contact_count
    FROM public.crm_activities
    WHERE school_id = NEW.school_id
      AND lead_id = NEW.lead_id
      AND kind = 'contact';

    IF v_contact_count <= 1 THEN
      PERFORM public.crm_apply_trigger_for_lead(NEW.school_id, NEW.lead_id, 'first_contact');
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- Function: trg_crm_appointments_pipeline()
CREATE OR REPLACE FUNCTION public.trg_crm_appointments_pipeline()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.state = 'scheduled' AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM 'scheduled' OR OLD.scheduled_at IS DISTINCT FROM NEW.scheduled_at) THEN
    PERFORM public.crm_apply_trigger_for_lead(NEW.school_id, NEW.lead_id, 'interview_scheduled');
  ELSIF NEW.state = 'completed' AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM 'completed') THEN
    PERFORM public.crm_apply_trigger_for_lead(NEW.school_id, NEW.lead_id, 'interview_completed');
  ELSIF NEW.state IN ('canceled', 'no_show') AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state) THEN
    PERFORM public.crm_apply_trigger_for_lead(NEW.school_id, NEW.lead_id, 'interview_canceled');
  END IF;
  RETURN NEW;
END;
$function$;

-- Function: trg_interviews_pipeline()
CREATE OR REPLACE FUNCTION public.trg_interviews_pipeline()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.lead_id IS NOT NULL THEN
    PERFORM public.crm_apply_trigger_for_lead(NEW.school_id, NEW.lead_id, 'fiche_created');
  END IF;
  RETURN NEW;
END;
$function$;

-- Function: trg_leads_pipeline_init()
CREATE OR REPLACE FUNCTION public.trg_leads_pipeline_init()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_col_id uuid;
BEGIN
  IF NEW.crm_column_id IS NULL AND NEW.school_id IS NOT NULL AND coalesce(NEW.crm_outcome, 'open') = 'open' THEN
    SELECT id INTO v_col_id
    FROM public.crm_pipeline_columns
    WHERE school_id = NEW.school_id
    ORDER BY (CASE WHEN auto_trigger = 'lead_created' THEN 0 ELSE 1 END), position ASC, created_at ASC
    LIMIT 1;
    NEW.crm_column_id := v_col_id;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.ficha_iniciada_at IS NOT NULL AND OLD.ficha_iniciada_at IS NULL THEN
    SELECT id INTO v_col_id
    FROM public.crm_pipeline_columns
    WHERE school_id = NEW.school_id
      AND auto_trigger = 'fiche_created'
    ORDER BY position ASC, created_at ASC
    LIMIT 1;
    IF v_col_id IS NOT NULL THEN
      NEW.crm_column_id := v_col_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- Function: update_scheduled_cancellation(p_enrollment_id uuid, p_new_date date)
CREATE OR REPLACE FUNCTION public.update_scheduled_cancellation(p_enrollment_id uuid, p_new_date date DEFAULT NULL::date)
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

-- Function: update_school_details(p_school uuid, p_name text, p_email text, p_phone text, p_address text, p_cnpj text)
CREATE OR REPLACE FUNCTION public.update_school_details(p_school uuid, p_name text, p_email text, p_phone text, p_address text, p_cnpj text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF NOT public.is_school_admin(p_school) THEN
    RAISE EXCEPTION 'Somente o administrador da escola pode editar os dados';
  END IF;
  IF EXISTS(SELECT 1 FROM public.schools WHERE id = p_school AND deletion_requested_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Restaure a escola antes de alterar as informacoes';
  END IF;
  IF length(btrim(coalesce(p_name, ''))) NOT BETWEEN 2 AND 120
     OR length(coalesce(p_email, '')) > 254
     OR length(coalesce(p_phone, '')) > 40
     OR length(coalesce(p_address, '')) > 500
     OR length(coalesce(p_cnpj, '')) > 30 THEN
    RAISE EXCEPTION 'Dados da escola invalidos';
  END IF;
  IF btrim(coalesce(p_email, '')) <> '' AND btrim(p_email) !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RAISE EXCEPTION 'E-mail da escola invalido';
  END IF;
  UPDATE public.schools
  SET
    name = btrim(p_name),
    contact_email = nullif(lower(btrim(p_email)), ''),
    contact_phone = nullif(btrim(p_phone), ''),
    address = nullif(btrim(p_address), ''),
    cnpj = CASE WHEN p_cnpj IS NULL THEN cnpj ELSE nullif(btrim(p_cnpj), '') END
  WHERE id = p_school;
END;
$function$;

-- Function: validate_crm_appointment_calendar()
CREATE OR REPLACE FUNCTION public.validate_crm_appointment_calendar()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_date date;
  v_time time without time zone;
  v_dur integer;
  v_end_minutes numeric;
BEGIN
  IF NEW.state = 'scheduled' THEN
    IF NEW.teacher_id IS NULL THEN
      RAISE EXCEPTION 'Selecione o professor designado para a entrevista.';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.teachers t
      WHERE t.id = NEW.teacher_id AND t.school_id = NEW.school_id AND t.active
    ) THEN
      RAISE EXCEPTION 'O professor selecionado para a entrevista nao esta ativo nesta escola.';
    END IF;

    v_date := (NEW.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date;
    v_time := (NEW.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time;
    v_dur := coalesce(NEW.duration_minutes, 30);
    v_end_minutes := EXTRACT(EPOCH FROM v_time) / 60 + v_dur;

    IF v_end_minutes > 1440 THEN
      RAISE EXCEPTION 'O horario da entrevista ultrapassa o fim do dia.';
    END IF;

    IF public.calendar_is_blocked(NEW.school_id, NEW.teacher_id, v_date, v_time, v_dur) THEN
      RAISE EXCEPTION 'O professor possui um bloqueio (ferias/indisponibilidade) em % as %.',
        to_char(v_date, 'DD/MM/YYYY'), to_char(v_time, 'HH24:MI');
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.calendar_lessons l
      WHERE l.school_id = NEW.school_id
        AND l.teacher_id = NEW.teacher_id
        AND l.scheduled_date = v_date
        AND l.status IN ('reserved', 'scheduled', 'completed', 'absent_consumed')
        AND (l.status <> 'reserved' OR l.reservation_expires_at >= now())
        AND l.start_time < (v_time + v_dur * interval '1 minute')::time
        AND (l.start_time + l.duration_minutes * interval '1 minute')::time > v_time
    ) THEN
      RAISE EXCEPTION 'O professor ja possui uma aula agendada em % no horario de %.',
        to_char(v_date, 'DD/MM/YYYY'), to_char(v_time, 'HH24:MI');
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.crm_appointments a
      WHERE a.school_id = NEW.school_id
        AND a.teacher_id = NEW.teacher_id
        AND a.id IS DISTINCT FROM NEW.id
        AND a.state = 'scheduled'
        AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date = v_date
        AND (a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time < (v_time + v_dur * interval '1 minute')::time
        AND ((a.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time + coalesce(a.duration_minutes, 30) * interval '1 minute')::time > v_time
    ) THEN
      RAISE EXCEPTION 'O professor ja possui outra entrevista agendada em % no horario de %.',
        to_char(v_date, 'DD/MM/YYYY'), to_char(v_time, 'HH24:MI');
    END IF;
  END IF;

  RETURN NEW;
END $function$;

-- Function: verify_external_interview(p_hash text, p_code text)
CREATE OR REPLACE FUNCTION public.verify_external_interview(p_hash text, p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE rec public.interview_invites%rowtype; good boolean;
BEGIN
 SELECT * INTO rec FROM public.interview_invites WHERE token_hash=p_hash FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF rec.revoked_at IS NOT NULL OR rec.used_at IS NOT NULL OR rec.expires_at<=now() OR rec.failed_attempts>=5
   OR NOT public.has_active_school_license(rec.school_id) THEN RETURN NULL; END IF;
 SELECT (tc.code_hash=extensions.crypt(coalesce(p_code,''),tc.code_hash)) INTO good
 FROM public.teacher_access_codes tc WHERE tc.teacher_id=rec.teacher_id AND tc.school_id=rec.school_id;
 IF NOT coalesce(good,false) THEN
  UPDATE public.interview_invites SET failed_attempts=failed_attempts+1 WHERE id=rec.id;
  RETURN NULL;
 END IF;
 RETURN jsonb_build_object('invite_id',rec.id,'lead_id',rec.lead_id,'teacher_id',rec.teacher_id,'school_id',rec.school_id);
END; $function$;

-- Function: void_manual_contract(p_contract_id uuid)
CREATE OR REPLACE FUNCTION public.void_manual_contract(p_contract_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE c public.contracts%ROWTYPE;
BEGIN
 SELECT * INTO c FROM public.contracts WHERE id=p_contract_id FOR UPDATE;
 IF NOT FOUND OR NOT public.is_school_admin(c.school_id) OR NOT public.has_active_school_license(c.school_id) THEN
  RAISE EXCEPTION 'Contrato indisponivel';
 END IF;
 IF EXISTS(SELECT 1 FROM public.external_signatures WHERE contract_id=c.id) THEN
  RAISE EXCEPTION 'Contrato vinculado a assinatura externa';
 END IF;
 IF c.status NOT IN ('draft','sent','pre_enrolled','ready_manual') THEN RAISE EXCEPTION 'Contrato nao pode ser cancelado'; END IF;
 UPDATE public.contracts SET status='void',token_hash=NULL,token_expires_at=NULL WHERE id=c.id;
 RETURN true;
END;
$function$;

