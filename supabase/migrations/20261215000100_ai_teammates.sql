-- Growthfy · Grok como un compañero más del tablero (docs/DATA-MODEL.md → «Grok como compañero»). Simplifica 20261212–20261214: en vez de
-- «pedidos a la IA» con estados propios, el agente trabaja con las mismas reglas que una persona.
--   * Se la das asignándosela (responsable = el agente; en la app, «Dársela a mi Grok»): le llega task.ai_requested a su rutina.
--     Sacársela (asignarla a otra persona) le avisa task.ai_canceled.
--   * Le hablás con @agente en un comentario (cualquier persona que ve la tarea): le llega task.ai_message, la esté trabajando o no.
--   * Él mueve la tarea en el tablero (MCP update_task): «En curso» al arrancar, «En revisión» al terminar (una persona la aprueba y la pasa a
--     «Terminada»); si le falta algo, la deja en «Pendiente» y te @menciona (la campana, el email y el WhatsApp de siempre).
--   * task_ai_run queda como cronómetro interno, derivado del tablero: asignada → (queued) · «En curso» → working · «En revisión»/«Terminada» →
--     done · vuelve a «Pendiente» → failed («esperando respuesta»). Si vuelve a «En curso», empieza otro tramo.
--   * Se van las alertas task_ai_failed / task_ai_done (avisa la @mención) y, del catálogo del MCP, request_task_ai y cancel_task_ai (ahora se
--     asigna con update_task). set_task_ai_status queda como atajo obsoleto (working → «En curso», done → «En revisión», failed → «Pendiente»)
--     para que una rutina vieja no se rompa.
-- Vuelta atrás: rollback/20261215000100_ai_teammates_drop.sql (vuelven las alertas y el catálogo de 20261214000100; no borra datos).

BEGIN;

-- ============================================================================================================ asignar a un agente = dársela
-- quien está haciendo el cambio, o quien creó la tarea si lo hace el sistema
CREATE FUNCTION private.task_ai_actor(p_t public.task) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT coalesce(private.current_member(), p_t.created_by) $$;

CREATE FUNCTION private.task_ai_on_assign(p_t public.task, p_old uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_r public.task_ai_run; v_new boolean;
BEGIN
    IF p_t.id IS NULL OR private.webhook_is_seed('task', p_t.id) THEN RETURN; END IF;
    v_new := EXISTS (SELECT 1 FROM public.member m WHERE m.id = p_t.assigned_to AND m.kind = 'ai' AND m.active);
    -- el pedido en curso de otro (o de nadie): se cierra como cancelado y se le avisa a ese agente
    FOR v_r IN SELECT * FROM public.task_ai_run r WHERE r.task_id = p_t.id AND r.status IN ('queued', 'working')
                 AND r.agent_id IS DISTINCT FROM p_t.assigned_to FOR UPDATE LOOP
        UPDATE public.task_ai_run r SET status = 'canceled', finished_at = clock_timestamp(), canceled_by = private.current_member(), updated_at = now()
         WHERE r.id = v_r.id RETURNING * INTO v_r;
        PERFORM private.webhook_task_ai_emit(p_t, v_r, 'task.ai_canceled');
    END LOOP;
    IF v_new AND p_t.status <> 'done' AND NOT EXISTS (SELECT 1 FROM public.task_ai_run r WHERE r.task_id = p_t.id AND r.status IN ('queued', 'working')) THEN
        PERFORM private.task_ai_request(p_t, p_t.assigned_to, NULL, private.task_ai_actor(p_t));
    END IF;
END $$;

CREATE FUNCTION private.task_agent_assigned() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM private.task_ai_on_assign(NEW, OLD.assigned_to);
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'task_agent_assigned (%): %', NEW.id, SQLERRM;
    RETURN NULL;
END $$;
CREATE TRIGGER z_task_agent_assigned AFTER UPDATE OF assigned_to ON public.task
    FOR EACH ROW WHEN (NEW.assigned_to IS DISTINCT FROM OLD.assigned_to) EXECUTE FUNCTION private.task_agent_assigned();

-- creada ya asignada a un agente: al confirmar (como task.created), con la fila como quedó
CREATE FUNCTION private.task_agent_created() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task;
BEGIN
    SELECT * INTO v_t FROM public.task WHERE id = NEW.id;
    IF v_t.id IS NOT NULL THEN PERFORM private.task_ai_on_assign(v_t, NULL); END IF;
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'task_agent_created (%): %', NEW.id, SQLERRM;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER zz_task_agent_created AFTER INSERT ON public.task DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.assigned_to IS NOT NULL) EXECUTE FUNCTION private.task_agent_created();

-- ============================================================================================================ el tablero lleva el cronómetro
-- (con la hora real, clock_timestamp(): un pedido y su cierre pueden pasar en la misma transacción y el orden tiene que quedar claro)
CREATE FUNCTION private.task_agent_status() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_r public.task_ai_run; v_agent boolean;
BEGIN
    SELECT * INTO v_r FROM public.task_ai_run r WHERE r.task_id = NEW.id AND r.status IN ('queued', 'working') FOR UPDATE;
    v_agent := EXISTS (SELECT 1 FROM public.member m WHERE m.id = NEW.assigned_to AND m.kind = 'ai');
    IF v_r.id IS NULL THEN
        -- el agente la retoma (por ejemplo, después de que le contestaste): otro tramo del cronómetro
        IF NEW.status = 'in_progress' AND v_agent AND private.current_member() = NEW.assigned_to THEN
            INSERT INTO public.task_ai_run (tenant_id, task_id, status, source, requested_by, agent_id, requested_at, started_at)
            VALUES (NEW.tenant_id, NEW.id, 'working', 'bot',
                    coalesce((SELECT x.requested_by FROM public.task_ai_run x WHERE x.task_id = NEW.id ORDER BY x.requested_at DESC LIMIT 1), NEW.created_by),
                    NEW.assigned_to, clock_timestamp(), clock_timestamp());   -- la hora real: el tramo nuevo siempre queda después del anterior
        END IF;
        RETURN NULL;
    END IF;
    IF NEW.status = 'in_progress' AND v_r.status = 'queued' THEN
        UPDATE public.task_ai_run r SET status = 'working', started_at = clock_timestamp(), updated_at = now() WHERE r.id = v_r.id;
    ELSIF NEW.status IN ('review', 'done') THEN
        UPDATE public.task_ai_run r SET status = 'done', finished_at = clock_timestamp(), updated_at = now() WHERE r.id = v_r.id;
    ELSIF NEW.status = 'pending' AND v_r.status = 'working' THEN
        -- la dejó en «Pendiente»: le falta algo (te lo pregunta con una @mención)
        UPDATE public.task_ai_run r SET status = 'failed', finished_at = clock_timestamp(), updated_at = now() WHERE r.id = v_r.id;
    END IF;
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'task_agent_status (%): %', NEW.id, SQLERRM;
    RETURN NULL;
END $$;
CREATE TRIGGER z_task_agent_status AFTER UPDATE OF status ON public.task
    FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status) EXECUTE FUNCTION private.task_agent_status();

-- ============================================================================================================ chat: @agente = mensaje
CREATE FUNCTION private.webhook_agent_message(p_t public.task, p_agent uuid, p_c public.task_comment) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid; v_r public.task_ai_run;
BEGIN
    IF p_t.id IS NULL OR private.webhook_is_seed('task', p_t.id) THEN RETURN NULL; END IF;
    SELECT * INTO v_r FROM public.task_ai_run r WHERE r.task_id = p_t.id ORDER BY r.status IN ('queued', 'working') DESC, r.finished_at DESC NULLS FIRST, r.requested_at DESC LIMIT 1;
    v_id := private.webhook_emit_safe('task.ai_message', p_t.tenant_id, p_t.client_id, 'task', p_t.id::text, p_t.title, p_t.status, p_t.assigned_to,
        jsonb_build_object('sent_at', private.webhook_iso(p_c.created_at), 'due_date', p_t.end_date), '#/tareas/' || p_t.id,
        jsonb_build_object('agent', private.webhook_agent(p_agent), 'assigned_to_agent', p_t.assigned_to = p_agent, 'title', p_t.title,
                           'status_label', private.task_status_label(p_t.status), 'message', left(p_c.body, 2000), 'comment_id', p_c.id,
                           'from', private.webhook_member(p_c.author_id), 'run_id', v_r.id),
        'task.ai_message:' || p_c.id || ':' || p_agent, p_c.created_at);
    IF v_id IS NOT NULL THEN UPDATE private.webhook_event e SET agent_id = p_agent WHERE e.id = v_id; END IF;
    RETURN v_id;
END $$;

-- La de 20261214000100: ahora cualquier persona que ve la tarea le habla al agente con @, y siempre le llega como mensaje (no crea pedidos:
-- para dársela, se la asigna).
CREATE OR REPLACE FUNCTION private.task_comment_ai() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_author public.member; v_t public.task; v_agent uuid;
BEGIN
    IF coalesce(current_setting('growthfy.ai_comment', true), '') = 'on' OR cardinality(NEW.mentions) = 0 THEN RETURN NULL; END IF;
    SELECT * INTO v_author FROM public.member m WHERE m.id = NEW.author_id;
    IF v_author.id IS NULL OR v_author.kind <> 'human' THEN RETURN NULL; END IF;
    SELECT * INTO v_t FROM public.task t WHERE t.id = NEW.task_id;
    IF v_t.id IS NULL THEN RETURN NULL; END IF;
    FOR v_agent IN SELECT m.id FROM public.member m WHERE m.id = ANY (NEW.mentions) AND m.kind = 'ai' AND m.active AND m.tenant_id = NEW.tenant_id LOOP
        PERFORM private.webhook_agent_message(v_t, v_agent, NEW);
    END LOOP;
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'task_comment_ai: no se pudo avisar a la IA (%): %', NEW.task_id, SQLERRM;
    RETURN NULL;
END $$;

-- ============================================================================================================ alertas: las de siempre
-- (task_ai_failed / task_ai_done se van: el agente te @menciona cuando te necesita, y eso ya avisa)
CREATE OR REPLACE FUNCTION public.current_alerts() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT * FROM private.current_alerts_pre_ai() $$;

-- ============================================================================================================ MCP
-- Una línea del agente sobre el tramo actual (la que se ve en la tarea). Solo el agente asignado o quien gestiona tareas.
CREATE FUNCTION private.task_ai_note(p_task uuid, p_note text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task := private.task_ai_task(p_task); v_note text := nullif(left(btrim(regexp_replace(coalesce(p_note, ''), '\s+', ' ', 'g')), 500), '');
BEGIN
    IF v_note IS NULL OR v_t.id IS NULL OR NOT (v_t.assigned_to = private.current_member() OR private.has_perm('tareas:manage')) THEN RETURN; END IF;
    UPDATE public.task_ai_run r SET note = v_note, updated_at = now()
     WHERE r.id = (SELECT x.id FROM public.task_ai_run x WHERE x.task_id = v_t.id ORDER BY x.status IN ('queued', 'working') DESC, x.finished_at DESC NULLS FIRST, x.requested_at DESC LIMIT 1);
END $$;

-- Mover una tarea como lo haría una persona: estado y/o responsable (con las reglas de la app: la persona o el agente asignado cambia el estado
-- de su tarea; reasignar pide tareas:manage; aprobar también).
CREATE FUNCTION assistant.t_update_task(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_t public.task; v_who text := nullif(btrim(a ->> 'assignee'), ''); v_mid uuid; v_set_who boolean := a ? 'assignee'; v_st text := a ->> 'status'; v_r public.task_ai_run;
        v_pos double precision;
BEGIN
    SELECT * INTO v_t FROM public.task t WHERE t.id = (a ->> 'task_id')::uuid;
    IF v_t.id IS NULL THEN RAISE EXCEPTION 'No encontré esa tarea (o no tenés permiso para verla).' USING ERRCODE = 'P0002'; END IF;
    IF v_st IS NULL AND NOT v_set_who AND a ->> 'note' IS NULL THEN RAISE EXCEPTION 'Mandá `status`, `assignee` o `note`.' USING ERRCODE = '22023'; END IF;
    IF v_set_who THEN
        IF v_who IS NULL OR lower(v_who) IN ('none', 'nadie', 'sin asignar') THEN v_mid := NULL; ELSE v_mid := assistant.resolve_member(v_who); END IF;
        IF v_mid IS DISTINCT FROM v_t.assigned_to THEN
            IF NOT private.has_perm('tareas:manage') THEN PERFORM assistant.forbid('reasignar tareas (lo hace quien gestiona las tareas)'); END IF;
            UPDATE public.task t SET assigned_to = v_mid WHERE t.id = v_t.id RETURNING * INTO v_t;
        END IF;
    END IF;
    IF v_st IS NOT NULL AND v_st IS DISTINCT FROM v_t.status THEN
        IF v_st = 'approved' AND NOT private.has_perm('tareas:manage') THEN PERFORM assistant.forbid('aprobar tareas (lo hace quien gestiona las tareas)'); END IF;
        SELECT coalesce(max(x.position) + 1, 0) INTO v_pos FROM public.task x WHERE x.tenant_id = v_t.tenant_id AND x.status = v_st;
        UPDATE public.task t SET status = v_st, position = v_pos WHERE t.id = v_t.id RETURNING * INTO v_t;
        IF v_t.id IS NULL THEN RAISE EXCEPTION 'No tenés permiso para cambiar esta tarea.' USING ERRCODE = '42501'; END IF;
    END IF;
    PERFORM private.task_ai_note(v_t.id, a ->> 'note');
    SELECT * INTO v_r FROM public.task_ai_run r WHERE r.task_id = v_t.id ORDER BY r.status IN ('queued', 'working') DESC, r.finished_at DESC NULLS FIRST, r.requested_at DESC LIMIT 1;
    RETURN jsonb_build_object('updated', true,
        'task', jsonb_build_object('id', v_t.id, 'title_text', assistant.clip(v_t.title), 'status', v_t.status, 'status_label', private.task_status_label(v_t.status),
                                   'assignee', assistant.person(v_t.assigned_to), 'path', '#/tareas/' || v_t.id),
        'ai', assistant.ai_run_json(v_r, v_t.done_at));
END $$;

-- Atajo obsoleto (rutinas de 20261212000100): working → «En curso», done → «En revisión», failed → «Pendiente».
CREATE OR REPLACE FUNCTION assistant.t_set_task_ai_status(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF coalesce(a ->> 'status', '') NOT IN ('working', 'done', 'failed') THEN RAISE EXCEPTION 'El estado tiene que ser working, done o failed.' USING ERRCODE = '22023'; END IF;
    RETURN assistant.t_update_task(jsonb_build_object('task_id', a ->> 'task_id', 'note', a ->> 'note',
        'status', CASE a ->> 'status' WHEN 'working' THEN 'in_progress' WHEN 'done' THEN 'review' ELSE 'pending' END));
END $$;

ALTER FUNCTION assistant.catalog_write() RENAME TO catalog_write_pre_teammates;
CREATE FUNCTION assistant.catalog_write() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
SELECT (SELECT jsonb_agg(CASE
            WHEN e ->> 'name' = 'set_task_ai_status' THEN jsonb_set(e, '{description}',
                 '"Obsoleta: usá update_task. Atajo para rutinas viejas: working pasa la tarea a «En curso», done a «En revisión» y failed a «Pendiente»; note deja una línea en la tarea."'::jsonb)
            WHEN e ->> 'name' = 'add_task_comment' THEN jsonb_set(e, '{description}',
                 '"Usala para dejar en el hilo de la tarea tu avance, una pregunta o el link a lo que entregaste. Queda firmado con tu nombre (el de quien es el token: si sos un agente de IA, el del agente). `mentions` avisa a esas personas (por nombre, email o id), como una @mención en la app: si te falta un dato, preguntáselo a quien te dio la tarea mencionándola."'::jsonb)
            ELSE e END ORDER BY o)
          FROM jsonb_array_elements(assistant.catalog_write_pre_teammates()) WITH ORDINALITY x(e, o)
         WHERE e ->> 'name' NOT IN ('request_task_ai', 'cancel_task_ai'))
    || $json$[
 {"name":"update_task","title":"Mover o reasignar una tarea","description":"Usala para mover una tarea en el tablero como lo haría una persona: `status` in_progress al empezar a trabajarla, review cuando la terminaste (una persona la revisa y la pasa a terminada) y pending si te falta algo para seguir (antes preguntalo con add_task_comment mencionando a quien te la dio). `assignee` la reasigna (nombre, email o id; «none» para dejarla sin asignar; pide gestionar tareas). `note` deja una línea sobre en qué estás (se ve en la tarea). Tenés los mismos permisos que una persona con tu rol: si la tarea es tuya, podés cambiarle el estado.",
  "input_schema":{"type":"object","properties":{"task_id":{"type":"string","pattern":"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$","description":"Id de la tarea."},"status":{"type":"string","enum":["pending","in_progress","review","done"],"description":"Nuevo estado (opcional)."},"assignee":{"type":"string","maxLength":120,"description":"Nuevo responsable (opcional)."},"note":{"type":"string","maxLength":500,"description":"Una línea sobre en qué estás (opcional)."}},"required":["task_id"],"additionalProperties":false},
  "read_only":false,"requires":["tareas:view"]}
]$json$::jsonb
$$;

-- ============================================================================================================ permisos
REVOKE ALL ON FUNCTION private.task_ai_actor(public.task), private.task_ai_on_assign(public.task, uuid), private.task_agent_assigned(), private.task_agent_created(),
    private.task_agent_status(), private.webhook_agent_message(public.task, uuid, public.task_comment), private.task_ai_note(uuid, text),
    assistant.t_update_task(jsonb), assistant.catalog_write(), assistant.catalog_write_pre_teammates() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.task_ai_note(uuid, text), assistant.t_update_task(jsonb), assistant.catalog_write(), assistant.catalog_write_pre_teammates() FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION private.task_ai_note(uuid, text), assistant.t_update_task(jsonb), assistant.catalog_write(), assistant.catalog_write_pre_teammates() TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
