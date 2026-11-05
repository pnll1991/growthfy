-- Avisos por email/WhatsApp de las @menciones en tareas y de las semanas de horas (enviada, aprobada, devuelta).
-- Engancha las tablas de 20261119000100_timesheets y 20261119000200_task_comments con private.enqueue_notification_safe
-- (20261116000100_notifications): un problema al encolar nunca corta el comentario ni la revisión de la semana.
-- Cada aviso respeta las preferencias de la persona (notify_pref) y la configuración de la agencia (notify_settings).
BEGIN;

-- ---------------------------------------------------------------- @menciones
-- A cada persona mencionada por primera vez en el comentario (al crearlo o al sumarla editándolo), si ve la tarea
-- (tareas:view o la tiene asignada: la misma regla que la alerta task_mention) y no es quien escribe.
CREATE FUNCTION private.task_comment_notify() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_task public.task; v_who text; v_m uuid; v_new uuid[];
BEGIN
    v_new := ARRAY(SELECT x FROM unnest(NEW.mentions) AS x
                    WHERE TG_OP = 'INSERT' OR NOT (x = ANY (coalesce(OLD.mentions, '{}'::uuid[]))));
    IF coalesce(cardinality(v_new), 0) = 0 THEN RETURN NULL; END IF;
    SELECT * INTO v_task FROM public.task WHERE id = NEW.task_id;
    IF v_task.id IS NULL THEN RETURN NULL; END IF;
    SELECT m.name INTO v_who FROM public.member m WHERE m.id = NEW.author_id;
    FOREACH v_m IN ARRAY v_new LOOP
        CONTINUE WHEN v_m IS NOT DISTINCT FROM NEW.author_id;
        CONTINUE WHEN NOT ('tareas:view' = ANY (private.member_perms(v_m)) OR v_task.assigned_to IS NOT DISTINCT FROM v_m);
        PERFORM private.enqueue_notification_safe(v_m, 'mention',
            jsonb_build_object('who', coalesce(v_who, 'Alguien'), 'where', v_task.title, 'comment', left(NEW.body, 280), 'path', '#/tareas'),
            'mention:' || NEW.id || ':' || v_m);
    END LOOP;
    RETURN NULL;
END $$;
CREATE TRIGGER z_task_comment_notify AFTER INSERT OR UPDATE OF mentions ON public.task_comment
    FOR EACH ROW EXECUTE FUNCTION private.task_comment_notify();

-- ---------------------------------------------------------------- semanas de horas
-- Enviada (si la agencia exige aprobación) → a quien aprueba (horas:manage_all, activa, con la cuenta aceptada, que no sea la misma persona).
-- Aprobada o rechazada → a la persona de la semana (texto «devolvió … para corregir», event = 'returned').
CREATE FUNCTION private.timesheet_notify() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_who text; v_payload jsonb; v_m uuid; v_approval boolean;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.submitted_at IS NOT DISTINCT FROM OLD.submitted_at AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at THEN
        RETURN NULL;
    END IF;
    v_payload := jsonb_build_object('week_from', NEW.week_start, 'week_to', NEW.week_start + 6, 'path', '#/horas');
    IF NEW.status = 'submitted' THEN
        SELECT coalesce(s.timesheet_approval, false) INTO v_approval FROM public.tenant_settings s WHERE s.tenant_id = NEW.tenant_id;
        IF NOT coalesce(v_approval, false) THEN RETURN NULL; END IF;
        SELECT m.name INTO v_who FROM public.member m WHERE m.id = NEW.member_id;
        FOR v_m IN SELECT m.id FROM public.member m
                    WHERE m.tenant_id = NEW.tenant_id AND m.active AND m.auth_user_id IS NOT NULL AND m.id <> NEW.member_id
                      AND 'horas:manage_all' = ANY (private.member_perms(m.id)) LOOP
            PERFORM private.enqueue_notification_safe(v_m, 'timesheet', v_payload || jsonb_build_object('event', 'submitted', 'who', coalesce(v_who, 'Alguien del equipo')),
                'timesheet:submitted:' || NEW.id || ':' || floor(extract(epoch FROM NEW.submitted_at))::bigint || ':' || v_m);
        END LOOP;
    ELSIF NEW.status IN ('approved', 'rejected') AND NEW.reviewed_at IS NOT NULL THEN
        SELECT m.name INTO v_who FROM public.member m WHERE m.id = NEW.reviewed_by;
        PERFORM private.enqueue_notification_safe(NEW.member_id, 'timesheet',
            v_payload || jsonb_build_object('event', CASE NEW.status WHEN 'approved' THEN 'approved' ELSE 'returned' END, 'who', v_who)
                      || CASE WHEN NEW.review_note IS NOT NULL THEN jsonb_build_object('comment', NEW.review_note) ELSE '{}'::jsonb END,
            'timesheet:' || NEW.status || ':' || NEW.id || ':' || floor(extract(epoch FROM NEW.reviewed_at))::bigint);
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER z_timesheet_notify AFTER INSERT OR UPDATE ON public.timesheet
    FOR EACH ROW EXECUTE FUNCTION private.timesheet_notify();

REVOKE ALL ON FUNCTION private.task_comment_notify() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.timesheet_notify() FROM PUBLIC;

COMMIT;
