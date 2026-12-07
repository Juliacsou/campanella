-- =============================================================================
-- Campanella v8.9.9 — Migração 52: Correção de bugs abertos (D96, D100, D98,
-- D06, D70, D71, D18, D101)
-- Idempotente (CREATE OR REPLACE + UPDATE filtrado).
-- Preserva SECURITY DEFINER, SET search_path TO '' e GRANTs restritos.
-- =============================================================================

BEGIN;

-- =============================================================================
-- 1. D98 — Trigger trg_leads_pipeline_init: não atribuir coluna inicial a leads
--    won/lost (ex.: importados como Fechado ou Não convertido)
-- =============================================================================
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

-- =============================================================================
-- 2. D96 + D100 + D98 — Importação em lote atômica de leads
--    public.crm_import_leads(p_school uuid, p_rows jsonb) RETURNS jsonb
-- =============================================================================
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

REVOKE ALL ON FUNCTION public.crm_import_leads(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_import_leads(uuid, jsonb) TO authenticated, service_role;

-- =============================================================================
-- 3. D06 — Exclusão segura de lead pelo admin da escola
--    public.crm_delete_lead(p_school uuid, p_lead uuid) RETURNS jsonb
-- =============================================================================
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

REVOKE ALL ON FUNCTION public.crm_delete_lead(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_delete_lead(uuid, uuid) TO authenticated, service_role;

-- =============================================================================
-- 4. D70 + D71 — calendar_update_student_schedule
--    - D70: nunca mover/recalcular aula com data anterior a p_from_date (nem na
--      mesma semana, nem no ramo permanente nem no temporário).
--    - D71: no ramo permanente, cada aula muda de dia dentro da MESMA semana
--      (date_trunc('week', old_date) .. +6), nunca antes de greatest(p_from_date, hoje),
--      nunca depois de terms.end_date; sem vaga na semana -> 'needs_reschedule'
--      (sem adiantar aulas posteriores nem preencher buracos de Para reagendar).
-- =============================================================================
CREATE OR REPLACE FUNCTION public.calendar_update_student_schedule(
  p_school uuid,
  p_student uuid,
  p_teacher uuid,
  p_slots uuid[],
  p_from_date date,
  p_until_date date DEFAULT NULL::date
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

    -- D70: window_start NUNCA recua antes de effective_from (nem na mesma semana)
    window_start := greatest(effective_from, current_day);

    IF NOT is_temporary THEN
      -- D70 + D71: seleciona apenas aulas regulares com scheduled_date >= window_start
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
        -- Libera temporariamente a ocupacao das aulas que vao mudar de dia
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

        -- D71: Para cada aula, busca vaga na MESMA semana (date_trunc('week', old_date) .. +6),
        -- nunca antes de greatest(effective_from, hoje, contract_start) e nunca depois de contract_end.
        -- Sem vaga na semana -> mantem em 'needs_reschedule' (nao adianta nem empurra).
        FOR i IN 0..count_to_move - 1 LOOP
          old_row := old_rows->i;
          old_dt := (old_row->>'old_date')::date;
          w_start := date_trunc('week', old_dt)::date;
          w_end := w_start + 6;
          search_start := greatest(w_start, effective_from, current_day, contract_start);
          search_end := CASE WHEN contract_end IS NOT NULL THEN least(w_end, contract_end) ELSE w_end END;

          -- Respeita o limite de aulas por semana da nova grade (contando aulas do contrato ja alocadas nesta semana)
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
             note_text || ' (sem vaga na semana: mantida em A reagendar)');

            pending_total := pending_total + 1;
          END IF;
        END LOOP;
      END IF;

    ELSE
      -- Ramo temporario (D70: nunca recuar window_start nem temp_gen_start antes de effective_from)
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

        -- Verifica se ha ao menos um horario disponivel na grade escolhida no periodo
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

        -- D70 + D71: cada aula da janela muda de dia dentro da MESMA semana,
        -- respeitando window_start (>= effective_from), temp_gen_end e contract_end,
        -- sem nunca adiantar aulas de semanas futuras nem alterar aulas < effective_from.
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
             note_text || ' (sem vaga na semana: mantida em A reagendar)');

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

-- =============================================================================
-- 5. D101 — apply_contract_addendum: não recalcular término do contrato
--    fechado (pacote) salvo quando o próprio aditivo altera explicitamente o
--    término; excedentes ficam em needs_reschedule sem alterar end_date.
-- =============================================================================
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

  RETURN addendum_record;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_contract_addendum(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_contract_addendum(uuid, jsonb) TO authenticated, service_role;

-- =============================================================================
-- 6. D18 — Backfill de duração nos pacotes antigos sem duração preenchida
-- =============================================================================
UPDATE public.packages
SET
  duration_type = CASE
    WHEN lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) LIKE '%semestral%' THEN 'semestral'
    WHEN lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) LIKE '%trimestral%' THEN 'trimestral'
    WHEN lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) LIKE '%anual%' THEN 'anual'
    WHEN lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) LIKE '%mensal%' THEN 'mensal'
    ELSE duration_type
  END,
  duration_months = CASE
    WHEN lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) LIKE '%semestral%' THEN 6
    WHEN lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) LIKE '%trimestral%' THEN 3
    WHEN lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) LIKE '%anual%' THEN 12
    WHEN lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) LIKE '%mensal%' THEN 1
    ELSE duration_months
  END
WHERE duration_type IS NULL
  AND duration_months IS NULL
  AND lower(translate(name, 'ÁÀÂÃÉÈÊÍÌÎÓÒÔÕÚÙÛÇáàâãéèêíìîóòôõúùûç', 'AAAAEEEIIIOOOOUUUCaaaaeeeiiioooouuuc')) ~ '(anual|semestral|trimestral|mensal)';

COMMIT;
