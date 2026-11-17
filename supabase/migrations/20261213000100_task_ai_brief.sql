-- Growthfy · «Que la haga la IA» sin trabas de más (sigue a 20261212000100_task_ai.sql).
-- Antes, request_task_ai pedía 20 caracteres de DESCRIPCIÓN: una tarea con un título que ya dice todo («Subir y hacer anuncio con las imágenes
-- que mandó Mariano») y sin descripción no se podía pedir. Ahora alcanza con 20 caracteres entre el título y la descripción, que es lo que
-- recibe la IA (webhook task.ai_requested: detail.title y detail.description). Lo demás no cambia (permisos, terminada, uno activo).
-- Además, cuando la IA arranca (set_task_ai_status = working, desde «en cola» o sin pedido previo) la tarea pasa sola a «En curso» si estaba en
-- «Pendiente» o «Aprobada» (private.task_ai_start_task). Sale el task.updated de siempre con el cambio de estado.
-- Vuelta atrás: rollback/20261213000100_task_ai_brief_drop.sql (vuelve a pedir 20 caracteres de descripción y la IA deja de mover la tarea).

BEGIN;

CREATE OR REPLACE FUNCTION public.request_task_ai(p_task uuid) RETURNS public.task_ai_run
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task := private.task_ai_task(p_task); v_r public.task_ai_run;
BEGIN
    IF private.current_member() IS NULL OR v_t.id IS NULL THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.has_perm('tareas:manage') THEN
        RAISE EXCEPTION 'Solo quien gestiona las tareas puede pedirle a la IA que la trabaje.' USING ERRCODE = '42501';
    END IF;
    IF v_t.status = 'done' THEN RAISE EXCEPTION 'La tarea ya está terminada.' USING ERRCODE = '22023'; END IF;
    -- el brief es el título más la descripción (la IA recibe los dos): alcanza con que entre los dos digan qué hacer
    IF length(btrim(coalesce(v_t.title, '') || ' ' || coalesce(v_t.description, ''))) < 20 THEN
        RAISE EXCEPTION 'Contale a la IA qué tiene que hacer: completá el título o la descripción (al menos 20 caracteres entre los dos).' USING ERRCODE = '22023';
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

-- La IA arrancó: la tarea pasa a «En curso» (al final de la columna) si estaba en «Pendiente» o «Aprobada». En revisión o terminada no se toca.
-- Corre como dueño (SECURITY DEFINER): no pasa por la regla de «solo tus tareas» (private.client_write() es falso acá), pero sí por los demás
-- disparadores (done_at, aprobación, task.updated hacia Watch con from/to del estado).
CREATE FUNCTION private.task_ai_start_task(p_t public.task) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF p_t.id IS NULL OR p_t.status NOT IN ('pending', 'approved') THEN RETURN; END IF;
    UPDATE public.task t
       SET status = 'in_progress',
           position = coalesce((SELECT max(x.position) + 1 FROM public.task x WHERE x.tenant_id = p_t.tenant_id AND x.status = 'in_progress'), 0)
     WHERE t.id = p_t.id AND t.status IN ('pending', 'approved');
END $$;
REVOKE ALL ON FUNCTION private.task_ai_start_task(public.task) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION private.task_ai_start_task(public.task) FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION private.task_ai_start_task(public.task) FROM authenticated'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION private.task_ai_start_task(public.task) TO service_role'; END IF;
END $$;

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
        PERFORM private.task_ai_start_task(v_t);
        RETURN v_r;
    END IF;
    -- la IA arranca (pasa de «en cola» a «trabajando»): la tarea pasa a «En curso». Si ya estaba trabajando, no se toca el tablero.
    IF p_status = 'working' AND v_r.status = 'queued' THEN PERFORM private.task_ai_start_task(v_t); END IF;
    UPDATE public.task_ai_run r
       SET status = p_status,
           started_at = CASE WHEN p_status = 'working' THEN coalesce(r.started_at, now()) ELSE r.started_at END,
           finished_at = CASE WHEN p_status IN ('done', 'failed') THEN now() END,
           note = coalesce(v_note, r.note), updated_at = now()
     WHERE r.id = v_r.id
    RETURNING * INTO v_r;
    RETURN v_r;
END $$;

-- CREATE OR REPLACE conserva los permisos de 20261212000100 (authenticated y service_role; sin PUBLIC ni anon).

-- Las descripciones de request_task_ai y set_task_ai_status en el catálogo del MCP, con las reglas nuevas.
ALTER FUNCTION assistant.catalog_write() RENAME TO catalog_write_pre_brief;
CREATE FUNCTION assistant.catalog_write() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_agg(CASE WHEN e ->> 'name' = 'request_task_ai'
                          THEN jsonb_set(e, '{description}', to_jsonb(replace(e ->> 'description',
                               'Pide que la tarea tenga una descripción de al menos 20 caracteres (si no, pedile a la persona el brief)',
                               'Pide que el título y la descripción, juntos, digan qué hacer (al menos 20 caracteres; si no, pedile a la persona el brief)')))
                          WHEN e ->> 'name' = 'set_task_ai_status'
                          THEN jsonb_set(e, '{description}', to_jsonb(replace(e ->> 'description',
                               'No cambia el estado de la tarea en el tablero (eso lo hace una persona).',
                               'Con `working` la tarea pasa sola a «En curso» en el tablero (si estaba en Pendiente o Aprobada); pasarla a revisión o terminarla lo hace una persona.')))
                          ELSE e END ORDER BY o)
      FROM jsonb_array_elements(assistant.catalog_write_pre_brief()) WITH ORDINALITY x(e, o)
$$;
REVOKE ALL ON FUNCTION assistant.catalog_write() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION assistant.catalog_write(), assistant.catalog_write_pre_brief() FROM anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION assistant.catalog_write() TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role'; END IF;
END $$;
NOTIFY pgrst, 'reload schema';

COMMIT;
