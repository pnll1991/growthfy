BEGIN;

-- Incluso si vuelve a «review», una versión anterior no puede devolver la tarea.
ALTER TABLE public.task ADD COLUMN review_version bigint NOT NULL DEFAULT 0;
CREATE FUNCTION private.task_review_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    -- El agente entrega en revisión. La aprobación y el cierre le corresponden a una persona.
    IF NEW.status IN ('approved', 'done') AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status)
       AND EXISTS (SELECT 1 FROM public.member_public m WHERE m.id = private.current_member() AND m.kind = 'ai') THEN
        RAISE EXCEPTION 'La aprobación de la tarea requiere una persona. Dejala en revisión.' USING ERRCODE = '42501';
    END IF;
    NEW.review_version := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.review_version + 1 END;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.task_review_version() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER d_task_review_version BEFORE INSERT OR UPDATE ON public.task
    FOR EACH ROW EXECUTE FUNCTION private.task_review_version();

CREATE FUNCTION public.request_task_changes(p_task_id uuid, p_version bigint, p_message text, p_position double precision)
RETURNS public.task LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('tareas:manage', 'No tenés permiso para pedir cambios.');
    v_task public.task;
    v_name text;
    v_ai boolean;
    v_body text := regexp_replace(coalesce(p_message, ''), '^\s+|\s+$', '', 'g');
BEGIN
    IF length(v_body) NOT BETWEEN 1 AND 2000 THEN
        RAISE EXCEPTION 'Escribí los cambios en hasta 2000 caracteres.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_task FROM public.task WHERE id = p_task_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND OR v_task.status <> 'review' OR v_task.review_version IS DISTINCT FROM p_version THEN
        RAISE EXCEPTION 'La revisión cambió. Volvé a abrir la tarea antes de pedir cambios.' USING ERRCODE = '23514';
    END IF;
    IF v_task.assigned_to IS NOT NULL THEN
        SELECT name, kind = 'ai' INTO v_name, v_ai FROM public.member_public
        WHERE id = v_task.assigned_to AND tenant_id = v_tenant AND active;
        IF NOT FOUND THEN RAISE EXCEPTION 'La persona asignada ya no está activa.' USING ERRCODE = '23514'; END IF;
        IF NOT starts_with(v_body, '@' || v_name) THEN v_body := '@' || v_name || ' ' || v_body; END IF;
    END IF;
    UPDATE public.task SET status = CASE WHEN v_ai THEN 'pending' ELSE 'in_progress' END,
        position = p_position, done_at = NULL WHERE id = v_task.id AND tenant_id = v_tenant RETURNING * INTO STRICT v_task;
    INSERT INTO public.task_comment (tenant_id, task_id, body, mentions)
    VALUES (v_tenant, p_task_id, v_body, array_remove(ARRAY[v_task.assigned_to], NULL));
    RETURN v_task;
END $$;
REVOKE ALL ON FUNCTION public.request_task_changes(uuid, bigint, text, double precision) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_task_changes(uuid, bigint, text, double precision) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
