-- Vuelta atrás de 20261213000100_task_ai_brief.sql: request_task_ai vuelve a pedir 20 caracteres de descripción (como en 20261212000100).
-- Se puede repetir; si 20261212000100 no está aplicada, no hace nada.
BEGIN;
DO $rb$ BEGIN
    IF to_regprocedure('assistant.catalog_write_pre_brief()') IS NOT NULL THEN
        DROP FUNCTION assistant.catalog_write();
        ALTER FUNCTION assistant.catalog_write_pre_brief() RENAME TO catalog_write;
    END IF;
    IF to_regprocedure('public.request_task_ai(uuid)') IS NOT NULL THEN
        EXECUTE $f$
CREATE OR REPLACE FUNCTION public.request_task_ai(p_task uuid) RETURNS public.task_ai_run
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task := private.task_ai_task(p_task); v_r public.task_ai_run;
BEGIN
    IF private.current_member() IS NULL OR v_t.id IS NULL THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.has_perm('tareas:manage') THEN
        RAISE EXCEPTION 'Solo quien gestiona las tareas puede pedirle a la IA que la trabaje.' USING ERRCODE = '42501';
    END IF;
    IF v_t.status = 'done' THEN RAISE EXCEPTION 'La tarea ya está terminada.' USING ERRCODE = '22023'; END IF;
    IF length(btrim(coalesce(v_t.description, ''))) < 20 THEN
        RAISE EXCEPTION 'Escribí en la descripción qué tiene que hacer la IA (al menos 20 caracteres).' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.task_ai_run r WHERE r.task_id = v_t.id AND r.status IN ('queued', 'working')) THEN
        RAISE EXCEPTION 'La IA ya tiene esta tarea en curso.' USING ERRCODE = '23505';
    END IF;
    INSERT INTO public.task_ai_run (tenant_id, task_id, requested_by) VALUES (v_t.tenant_id, v_t.id, private.current_member()) RETURNING * INTO v_r;
    PERFORM private.webhook_task_ai_emit(v_t, v_r, 'task.ai_requested');
    RETURN v_r;
EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'La IA ya tiene esta tarea en curso.' USING ERRCODE = '23505';
END $$;
$f$;
    END IF;
END $rb$;
DO $rb$ BEGIN
    IF to_regprocedure('private.task_ai_report(uuid, text, text)') IS NOT NULL THEN
        EXECUTE $f$
CREATE OR REPLACE FUNCTION private.task_ai_report(p_task uuid, p_status text, p_note text) RETURNS public.task_ai_run
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task := private.task_ai_task(p_task); v_me uuid := private.current_member(); v_r public.task_ai_run;
        v_note text := nullif(left(btrim(regexp_replace(coalesce(p_note, ''), '\s+', ' ', 'g')), 500), '');
BEGIN
    IF v_me IS NULL OR v_t.id IS NULL THEN RAISE EXCEPTION 'No encontré esa tarea (o no tenés permiso para verla).' USING ERRCODE = 'P0002'; END IF;
    IF p_status IS NULL OR p_status NOT IN ('working', 'done', 'failed') THEN
        RAISE EXCEPTION 'El estado tiene que ser working, done o failed.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_r FROM public.task_ai_run r WHERE r.task_id = v_t.id AND r.status IN ('queued', 'working') FOR UPDATE;
    IF NOT (private.has_perm('tareas:manage') OR v_t.assigned_to = v_me OR v_r.requested_by = v_me) THEN
        RAISE EXCEPTION 'No tenés permiso para informar el avance de la IA en esta tarea.' USING ERRCODE = '42501';
    END IF;
    IF v_r.id IS NULL THEN
        IF p_status <> 'working' THEN
            RAISE EXCEPTION 'No hay un pedido a la IA en curso para esta tarea: marcala primero como working.' USING ERRCODE = '22023';
        END IF;
        -- arrancó sin el botón (por ejemplo, con un task.approved): se abre el pedido para cronometrarlo igual
        INSERT INTO public.task_ai_run (tenant_id, task_id, status, source, requested_by, started_at, note)
        VALUES (v_t.tenant_id, v_t.id, 'working', 'bot', v_me, now(), v_note) RETURNING * INTO v_r;
        RETURN v_r;
    END IF;
    UPDATE public.task_ai_run r
       SET status = p_status,
           started_at = CASE WHEN p_status = 'working' THEN coalesce(r.started_at, now()) ELSE r.started_at END,
           finished_at = CASE WHEN p_status IN ('done', 'failed') THEN now() END,
           note = coalesce(v_note, r.note), updated_at = now()
     WHERE r.id = v_r.id
    RETURNING * INTO v_r;
    RETURN v_r;
END $$;
$f$;
    END IF;
    IF to_regclass('public.task_ai_run') IS NOT NULL THEN DROP FUNCTION IF EXISTS private.task_ai_start_task(public.task); END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
