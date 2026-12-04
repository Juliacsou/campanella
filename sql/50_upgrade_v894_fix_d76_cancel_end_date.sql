-- ==============================================================================
-- Campanella v8.9.4 — Correção D76 (calendar_cancel_lesson: nunca estender
-- contracts.terms.end_date ao cancelar aula de pacote fechado)
-- Aditiva e idempotente. NÃO altera sql/48 nem sql/49. NÃO inicia Fase 6.
-- Preserva integralmente D75 (EXCEPTION WHEN raise_exception nas 3 mensagens
-- de ausência de horário/vaga + RAISE dos demais erros) e D51 (recorrência,
-- recusas de aula passada / realizada / falta contabilizada / cancelada, licença).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.calendar_cancel_lesson(
  p_lesson uuid,
  p_reason text DEFAULT NULL::text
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

        RETURN jsonb_build_object('success', true, 'id', p_lesson, 'action', 'needs_reschedule', 'mode', 'package');
      END IF;
      RAISE;
    END;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.calendar_cancel_lesson(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calendar_cancel_lesson(uuid, text) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
