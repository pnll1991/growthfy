-- Growthfy · «Que la haga la IA»: pedirle a Grok (Growthfy Watch) que trabaje una tarea desde la tarea misma, ver en qué está y cuánto tardó
-- (docs/DATA-MODEL.md → «La IA trabaja una tarea», docs/WEBHOOKS.md → «task.ai_requested»).
--   * public.task_ai_run : un registro por pedido (historial). status queued → working → done | failed, o canceled. requested_at / started_at /
--     finished_at son el cronómetro: en cola = started − requested, trabajando = finished − started, total = finished − requested; y de pedido a
--     «Terminada» = task.done_at − requested_at. Un solo pedido activo (queued o working) por tarea. Lo ve quien ve la tarea; nadie lo escribe
--     directo: solo las funciones de abajo.
--   * public.request_task_ai(p_task) : pide (tareas:manage; con brief de al menos 20 caracteres; no terminada; sin otro pedido activo) y avisa con
--     el webhook task.ai_requested (con el brief: la misma excepción de privacidad que task.approved, informada en privacidad.html).
--   * public.cancel_task_ai(p_task) : cancela el pedido activo (tareas:manage) y avisa con task.ai_canceled.
--   * private.task_ai_report(p_task, p_status, p_note) : lo que usa la IA para contar en qué está (working, done, failed). Si no había pedido y la
--     IA arranca sola (por ejemplo, por un task.approved), «working» abre uno (source = bot) para que igual se cronometre.
--   * MCP: request_task_ai y cancel_task_ai (la misma acción del botón, para que una IA o una persona desde el chat se lo pida al bot; tareas:manage),
--     set_task_ai_status y add_task_comment (lo que informa la IA). Todas de escritura (tokens con escritura). get_task suma `ai` (el último pedido
--     con sus tiempos y el historial) y list_tasks suma `ai_status`.
--   * task.ai_requested le da al bot todo lo que necesita para trabajar: título, descripción (brief), prioridad (y si es urgente), cliente,
--     proyecto, responsable, fechas (con días para el vencimiento o de atraso), estimación, fuera de alcance, quién la creó, aprobó y pidió y las
--     piezas vinculadas. Los comentarios no van en el webhook: el bot los lee con get_task.
--   * task.approved NO cambia (sigue saliendo al aprobar): qué hace Growthfy Watch con cada evento se decide del lado del bot.
-- Las versiones anteriores de catalog_read, catalog_write, t_get_task y t_list_tasks quedan con el sufijo `_pre_task_ai` (sin acceso desde la API)
-- para la vuelta atrás: rollback/20261212000100_task_ai_drop.sql.

BEGIN;

-- ============================================================================================================ tabla
CREATE TABLE public.task_ai_run (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    task_id      uuid NOT NULL REFERENCES public.task(id) ON DELETE CASCADE,
    status       text NOT NULL DEFAULT 'queued' CONSTRAINT task_ai_run_status_check CHECK (status IN ('queued', 'working', 'done', 'failed', 'canceled')),
    source       text NOT NULL DEFAULT 'button' CONSTRAINT task_ai_run_source_check CHECK (source IN ('button', 'bot')),
    requested_by uuid REFERENCES public.member(id) ON DELETE SET NULL,
    requested_at timestamptz NOT NULL DEFAULT now(),
    started_at   timestamptz,
    finished_at  timestamptz,
    canceled_by  uuid REFERENCES public.member(id) ON DELETE SET NULL,
    note         text CONSTRAINT task_ai_run_note_len CHECK (length(note) <= 500),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT task_ai_run_times_check CHECK ((started_at IS NULL OR started_at >= requested_at) AND (finished_at IS NULL OR finished_at >= requested_at)),
    CONSTRAINT task_ai_run_finished_check CHECK ((status IN ('queued', 'working')) = (finished_at IS NULL))
);
CREATE UNIQUE INDEX task_ai_run_active_idx ON public.task_ai_run (task_id) WHERE status IN ('queued', 'working');
CREATE INDEX task_ai_run_task_idx ON public.task_ai_run (task_id, requested_at DESC);
CREATE INDEX task_ai_run_tenant_idx ON public.task_ai_run (tenant_id, requested_at DESC);

ALTER TABLE public.task_ai_run ENABLE ROW LEVEL SECURITY;
-- «Quien ve la tarea» (la subconsulta aplica la RLS de task), como task_comment
CREATE POLICY task_ai_run_read ON public.task_ai_run FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND EXISTS (SELECT 1 FROM public.task t WHERE t.id = task_id));
REVOKE ALL ON public.task_ai_run FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.task_ai_run FROM anon'; END IF;
    -- los privilegios por defecto de Supabase dan todo a authenticated: acá solo lee (las escrituras van por las funciones)
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON public.task_ai_run FROM authenticated'; END IF;
END $$;
GRANT SELECT ON public.task_ai_run TO authenticated;

-- Etiquetas (las de AI_STATUS en js/data/task-ai.js)
CREATE FUNCTION private.task_ai_status_label(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE p WHEN 'queued' THEN 'En cola' WHEN 'working' THEN 'Trabajando' WHEN 'done' THEN 'Lista' WHEN 'failed' THEN 'Con problemas'
                  WHEN 'canceled' THEN 'Cancelada' END
$$;

-- La tarea si quien llama la ve (las funciones de abajo son SECURITY DEFINER: la regla de task_read, a mano). NULL si no.
CREATE FUNCTION private.task_ai_task(p_task uuid) RETURNS public.task
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT t.* FROM public.task t
     WHERE t.id = p_task AND t.tenant_id = private.current_tenant()
       AND (private.has_perm('tareas:view') OR t.assigned_to = private.current_member())
$$;

-- ============================================================================================================ webhooks
ALTER TABLE private.webhook_event DROP CONSTRAINT webhook_event_type_check;
ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
    'task.created', 'task.updated', 'task.overdue', 'task.approved', 'task.ai_requested', 'task.ai_canceled', 'content.status_changed', 'content.scheduled',
    'content.rescheduled', 'content.unscheduled', 'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));

-- task.ai_requested (con el brief, como task.approved) y task.ai_canceled (sin él). Nunca falla (webhook_emit_safe).
CREATE FUNCTION private.webhook_task_ai_emit(p_t public.task, p_r public.task_ai_run, p_type text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_desc text := nullif(btrim(coalesce(p_t.description, '')), ''); v_links jsonb; v_project jsonb; v_detail jsonb;
        v_today date := private.tenant_today(p_t.tenant_id);
BEGIN
    IF p_t.id IS NULL OR p_r.id IS NULL OR private.webhook_is_seed('task', p_t.id) THEN RETURN NULL; END IF;
    v_detail := jsonb_build_object('run_id', p_r.id, 'ai_status', p_r.status, 'ai_status_label', private.task_ai_status_label(p_r.status),
        'status_label', private.task_status_label(p_t.status), 'requested_by', private.webhook_member(p_r.requested_by));
    IF p_type = 'task.ai_requested' THEN
        SELECT jsonb_build_object('id', p.id, 'name', p.name) INTO v_project FROM public.project p WHERE p.id = p_t.project_id;
        SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                   'type', 'content', 'id', l.id, 'name', l.title, 'status', l.status, 'status_label', private.content_status_label(l.status),
                   'channel', l.channel, 'format', l.format, 'path', '#/contenidos/' || l.id, 'asset_url', l.asset_url, 'published_url', l.published_url))
                   ORDER BY l.created_at DESC, l.id), '[]'::jsonb)
          INTO v_links
          FROM (SELECT ci.* FROM public.content_item ci WHERE ci.task_id = p_t.id ORDER BY ci.created_at DESC, ci.id LIMIT 20) l;
        v_detail := v_detail || jsonb_build_object(
            'title', p_t.title,
            'description', left(v_desc, 8000), 'description_truncated', coalesce(length(v_desc) > 8000, false),
            'priority', p_t.priority, 'priority_label', private.task_priority_label(p_t.priority), 'urgent', p_t.priority = 'urgent', 'project', v_project,
            'due_in_days', p_t.end_date - v_today, 'overdue', p_t.status <> 'done' AND coalesce(p_t.end_date < v_today, false),
            'estimate_minutes', p_t.estimate_minutes, 'out_of_scope', p_t.out_of_scope,
            'created_by', private.webhook_member(p_t.created_by), 'approved_by', private.webhook_member(p_t.approved_by), 'links', v_links);
    ELSE
        v_detail := v_detail || jsonb_build_object('canceled_by', private.webhook_member(p_r.canceled_by));
    END IF;
    RETURN private.webhook_emit_safe(p_type, p_t.tenant_id, p_t.client_id, 'task', p_t.id::text, p_t.title, p_t.status, p_t.assigned_to,
        jsonb_strip_nulls(jsonb_build_object('start_date', p_t.start_date, 'due_date', p_t.end_date, 'created_at', private.webhook_iso(p_t.created_at),
                           'requested_at', private.webhook_iso(p_r.requested_at), 'finished_at', private.webhook_iso(p_r.finished_at))),
        '#/tareas/' || p_t.id, v_detail, p_type || ':' || p_r.id, coalesce(p_r.finished_at, p_r.requested_at));
END $$;

-- ============================================================================================================ pedir, cancelar, informar
CREATE FUNCTION public.request_task_ai(p_task uuid) RETURNS public.task_ai_run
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

CREATE FUNCTION public.cancel_task_ai(p_task uuid) RETURNS public.task_ai_run
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task := private.task_ai_task(p_task); v_r public.task_ai_run;
BEGIN
    IF private.current_member() IS NULL OR v_t.id IS NULL THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.has_perm('tareas:manage') THEN
        RAISE EXCEPTION 'Solo quien gestiona las tareas puede cancelar el pedido a la IA.' USING ERRCODE = '42501';
    END IF;
    UPDATE public.task_ai_run r SET status = 'canceled', finished_at = now(), canceled_by = private.current_member(), updated_at = now()
     WHERE r.task_id = v_t.id AND r.status IN ('queued', 'working')
    RETURNING * INTO v_r;
    IF v_r.id IS NULL THEN RAISE EXCEPTION 'No hay un pedido a la IA en curso para esta tarea.' USING ERRCODE = 'P0002'; END IF;
    PERFORM private.webhook_task_ai_emit(v_t, v_r, 'task.ai_canceled');
    RETURN v_r;
END $$;

-- La IA cuenta en qué está. Puede quien gestiona tareas, la persona asignada o quien hizo el pedido (el dueño del token de la IA).
CREATE FUNCTION private.task_ai_report(p_task uuid, p_status text, p_note text) RETURNS public.task_ai_run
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

-- ============================================================================================================ MCP
-- Un pedido en JSON con su cronómetro (segundos). Corre como la persona.
CREATE FUNCTION assistant.ai_run_json(r public.task_ai_run, p_done_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(
        'id', r.id, 'status', r.status, 'status_label', private.task_ai_status_label(r.status), 'source', r.source,
        'requested_by', assistant.person(r.requested_by), 'requested_at', assistant.iso(r.requested_at),
        'started_at', assistant.iso(r.started_at), 'finished_at', assistant.iso(r.finished_at),
        'canceled_by', assistant.person(r.canceled_by), 'note_text', assistant.clip(r.note),
        'live', r.finished_at IS NULL,
        'queue_seconds', floor(extract(epoch FROM coalesce(r.started_at, r.finished_at, now()) - r.requested_at))::bigint,
        'work_seconds', CASE WHEN r.started_at IS NOT NULL THEN floor(extract(epoch FROM coalesce(r.finished_at, now()) - r.started_at))::bigint END,
        'total_seconds', floor(extract(epoch FROM coalesce(r.finished_at, now()) - r.requested_at))::bigint,
        'to_done_seconds', CASE WHEN p_done_at >= r.requested_at THEN floor(extract(epoch FROM p_done_at - r.requested_at))::bigint END) END
$$;

ALTER FUNCTION assistant.catalog_read() RENAME TO catalog_read_pre_task_ai;
CREATE FUNCTION assistant.catalog_read() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_agg(CASE
        WHEN e ->> 'name' = 'get_task' THEN jsonb_set(e, '{description}', to_jsonb((e ->> 'description') || ' Trae también `ai`: el último pedido a la IA (status: queued = en cola, working = trabajando, done = lista, failed = con problemas, canceled = cancelada) con su cronómetro en segundos (queue_seconds, work_seconds, total_seconds y to_done_seconds = de pedido a «Terminada») y el historial de pedidos.'))
        WHEN e ->> 'name' = 'list_tasks' THEN jsonb_set(e, '{description}', to_jsonb((e ->> 'description') || ' `ai_status` es el estado del último pedido a la IA (o null si nunca se le pidió).'))
        ELSE e END ORDER BY o)
      FROM jsonb_array_elements(assistant.catalog_read_pre_task_ai()) WITH ORDINALITY x(e, o)
$$;

ALTER FUNCTION assistant.catalog_write() RENAME TO catalog_write_pre_task_ai;
CREATE FUNCTION assistant.catalog_write() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
SELECT assistant.catalog_write_pre_task_ai() || $json$[
 {"name":"request_task_ai","title":"Pedirle a la IA que trabaje una tarea","description":"Usala cuando la persona te pida que la IA (Grok, Growthfy Watch) haga una tarea: es lo mismo que el botón «Que la haga la IA» de la tarea. Growthfy le avisa al bot (webhook task.ai_requested) con el título, la descripción, la prioridad, el cliente, el proyecto, las fechas y las piezas vinculadas, y empieza a cronometrar. Pide que la tarea tenga una descripción de al menos 20 caracteres (si no, pedile a la persona el brief), que no esté terminada y que no haya otro pedido en curso. Solo quien gestiona tareas. Devuelve la tarea completa (como get_task) y el pedido.",
  "input_schema":{"type":"object","properties":{"task_id":{"type":"string","pattern":"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$","description":"Id de la tarea (buscalo con list_tasks o get_task)."}},"required":["task_id"],"additionalProperties":false},
  "read_only":false,"requires":["tareas:manage"]},
 {"name":"cancel_task_ai","title":"Cancelar el pedido a la IA","description":"Usala si la persona ya no quiere que la IA trabaje la tarea: cancela el pedido en curso (en cola o trabajando) y le avisa al bot (webhook task.ai_canceled). Solo quien gestiona tareas.",
  "input_schema":{"type":"object","properties":{"task_id":{"type":"string","pattern":"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$","description":"Id de la tarea."}},"required":["task_id"],"additionalProperties":false},
  "read_only":false,"requires":["tareas:manage"]},
 {"name":"set_task_ai_status","title":"Informar el avance de la IA en una tarea","description":"Usala cuando trabajes una tarea que te pidieron (webhook task.ai_requested o el botón «Que la haga la IA»): `working` al empezar, `done` al terminar y `failed` si no pudiste (explicá por qué en `note`). Growthfy lo muestra en la tarea y cronometra cuánto tardaste. Si no había pedido, `working` abre uno. No cambia el estado de la tarea en el tablero (eso lo hace una persona). Contá el detalle de lo que hiciste con add_task_comment.",
  "input_schema":{"type":"object","properties":{"task_id":{"type":"string","pattern":"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$","description":"Id de la tarea."},"status":{"type":"string","enum":["working","done","failed"],"description":"working = empezaste, done = terminaste, failed = no pudiste."},"note":{"type":"string","maxLength":500,"description":"Una línea para la persona (opcional): qué estás haciendo, qué entregaste o por qué falló."}},"required":["task_id","status"],"additionalProperties":false},
  "read_only":false,"requires":["tareas:view"]},
 {"name":"add_task_comment","title":"Comentar una tarea","description":"Usala para dejar en el hilo de la tarea tu avance, una pregunta o el link a lo que entregaste. Queda firmado por la persona dueña del token. `mentions` avisa a esas personas (por nombre, email o id), como una @mención en la app. Sin preguntas innecesarias: si te falta un dato para seguir, preguntalo acá.",
  "input_schema":{"type":"object","x-max-bytes":16384,"properties":{"task_id":{"type":"string","pattern":"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$","description":"Id de la tarea."},"body":{"type":"string","minLength":1,"maxLength":4000,"description":"El comentario."},"mentions":{"type":"array","maxItems":5,"items":{"type":"string","maxLength":120},"description":"Personas a avisar (opcional)."}},"required":["task_id","body"],"additionalProperties":false},
  "read_only":false,"requires":["tareas:view"]}
]$json$::jsonb
$$;

ALTER FUNCTION assistant.t_get_task(jsonb) RENAME TO t_get_task_pre_task_ai;
CREATE FUNCTION assistant.t_get_task(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_res jsonb := assistant.t_get_task_pre_task_ai(a); v_id uuid := (v_res #>> '{task,id}')::uuid; v_done timestamptz; v_last jsonb; v_hist jsonb; v_n int;
BEGIN
    SELECT t.done_at INTO v_done FROM public.task t WHERE t.id = v_id;
    SELECT count(*)::int INTO v_n FROM public.task_ai_run r WHERE r.task_id = v_id;
    SELECT assistant.ai_run_json(r, v_done) INTO v_last FROM public.task_ai_run r WHERE r.task_id = v_id ORDER BY r.status IN ('queued', 'working') DESC, r.requested_at DESC, r.id DESC LIMIT 1;
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'status', h.status, 'requested_at', assistant.iso(h.requested_at), 'finished_at', assistant.iso(h.finished_at),
               'total_seconds', floor(extract(epoch FROM coalesce(h.finished_at, now()) - h.requested_at))::bigint) ORDER BY h.requested_at DESC, h.id DESC), '[]'::jsonb)
      INTO v_hist
      FROM (SELECT * FROM public.task_ai_run r WHERE r.task_id = v_id ORDER BY r.status IN ('queued', 'working') DESC, r.requested_at DESC, r.id DESC LIMIT 10) h;
    RETURN v_res || jsonb_build_object('ai', jsonb_build_object('last', v_last, 'runs_total', v_n, 'runs', v_hist));
END $$;

ALTER FUNCTION assistant.t_list_tasks(jsonb) RENAME TO t_list_tasks_pre_task_ai;
CREATE FUNCTION assistant.t_list_tasks(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_res jsonb := assistant.t_list_tasks_pre_task_ai(a); v_ai jsonb;
BEGIN
    SELECT jsonb_object_agg(l.task_id::text, l.status) INTO v_ai
      FROM (SELECT DISTINCT ON (r.task_id) r.task_id, r.status FROM public.task_ai_run r
             WHERE r.task_id IN (SELECT (e ->> 'id')::uuid FROM jsonb_array_elements(v_res -> 'tasks') e)
             ORDER BY r.task_id, r.status IN ('queued', 'working') DESC, r.requested_at DESC, r.id DESC) l;
    RETURN jsonb_set(v_res, '{tasks}', coalesce((
        SELECT jsonb_agg(e || jsonb_build_object('ai_status', v_ai -> (e ->> 'id')) ORDER BY o)
          FROM jsonb_array_elements(v_res -> 'tasks') WITH ORDINALITY z(e, o)), '[]'::jsonb));
END $$;

-- La acción del botón: pide (request_task_ai valida permisos y brief y avisa al bot) y devuelve la tarea completa para quien llamó.
CREATE FUNCTION assistant.t_request_task_ai(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_r public.task_ai_run; v_full jsonb;
BEGIN
    IF NOT private.has_perm('tareas:manage') THEN PERFORM assistant.forbid('pedirle a la IA que trabaje una tarea (lo hace quien gestiona las tareas)'); END IF;
    v_r := public.request_task_ai((a ->> 'task_id')::uuid);
    v_full := assistant.t_get_task(jsonb_build_object('task_id', v_r.task_id, 'comments_limit', 10));
    RETURN jsonb_build_object('requested', true, 'notified', 'task.ai_requested') || v_full;
END $$;

CREATE FUNCTION assistant.t_cancel_task_ai(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_r public.task_ai_run; v_t public.task;
BEGIN
    IF NOT private.has_perm('tareas:manage') THEN PERFORM assistant.forbid('cancelar el pedido a la IA (lo hace quien gestiona las tareas)'); END IF;
    v_r := public.cancel_task_ai((a ->> 'task_id')::uuid);
    SELECT * INTO v_t FROM public.task t WHERE t.id = v_r.task_id;
    RETURN jsonb_build_object('canceled', true, 'notified', 'task.ai_canceled',
        'task', jsonb_build_object('id', v_t.id, 'title_text', assistant.clip(v_t.title), 'path', '#/tareas/' || v_t.id), 'ai', assistant.ai_run_json(v_r, v_t.done_at));
END $$;

CREATE FUNCTION assistant.t_set_task_ai_status(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_r public.task_ai_run := private.task_ai_report((a ->> 'task_id')::uuid, a ->> 'status', a ->> 'note'); v_t public.task;
BEGIN
    SELECT * INTO v_t FROM public.task t WHERE t.id = v_r.task_id;
    RETURN jsonb_build_object('updated', true, 'task', jsonb_build_object('id', v_t.id, 'title_text', assistant.clip(v_t.title), 'path', '#/tareas/' || v_t.id),
        'ai', assistant.ai_run_json(v_r, v_t.done_at));
END $$;

CREATE FUNCTION assistant.t_add_task_comment(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_t public.task; v_ids uuid[] := '{}'; v_who text; v_c public.task_comment;
BEGIN
    -- task está bajo RLS: una ajena (o de otra agencia) es «no encontrada»
    SELECT * INTO v_t FROM public.task t WHERE t.id = (a ->> 'task_id')::uuid;
    IF v_t.id IS NULL THEN RAISE EXCEPTION 'No encontré esa tarea (o no tenés permiso para verla).' USING ERRCODE = 'P0002'; END IF;
    FOR v_who IN SELECT jsonb_array_elements_text(coalesce(a -> 'mentions', '[]'::jsonb)) LOOP
        v_ids := v_ids || assistant.resolve_member(v_who);
    END LOOP;
    INSERT INTO public.task_comment (task_id, body, mentions) VALUES (v_t.id, a ->> 'body', array_remove(v_ids, NULL)) RETURNING * INTO v_c;
    RETURN jsonb_build_object('created', true, 'comment', jsonb_build_object('id', v_c.id, 'author', assistant.person(v_c.author_id), 'created_at', assistant.iso(v_c.created_at),
               'mentions', coalesce((SELECT jsonb_agg(assistant.person(m)) FROM unnest(v_c.mentions) m), '[]'::jsonb)),
        'task', jsonb_build_object('id', v_t.id, 'title_text', assistant.clip(v_t.title), 'path', '#/tareas/' || v_t.id));
END $$;

-- ============================================================================================================ permisos
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION assistant.catalog_read_pre_task_ai(), assistant.catalog_write_pre_task_ai(), assistant.t_get_task_pre_task_ai(jsonb),
                 assistant.t_list_tasks_pre_task_ai(jsonb) FROM anon';
    END IF;
END $$;
REVOKE ALL ON FUNCTION private.task_ai_status_label(text), private.task_ai_task(uuid), private.webhook_task_ai_emit(public.task, public.task_ai_run, text),
    public.request_task_ai(uuid), public.cancel_task_ai(uuid), private.task_ai_report(uuid, text, text),
    assistant.ai_run_json(public.task_ai_run, timestamptz), assistant.catalog_read(), assistant.catalog_write(), assistant.t_get_task(jsonb), assistant.t_list_tasks(jsonb),
    assistant.t_set_task_ai_status(jsonb), assistant.t_add_task_comment(jsonb), assistant.t_request_task_ai(jsonb), assistant.t_cancel_task_ai(jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.task_ai_status_label(text), private.task_ai_task(uuid), private.webhook_task_ai_emit(public.task, public.task_ai_run, text),
                 public.request_task_ai(uuid), public.cancel_task_ai(uuid), private.task_ai_report(uuid, text, text),
                 assistant.ai_run_json(public.task_ai_run, timestamptz), assistant.catalog_read(), assistant.catalog_write(), assistant.t_get_task(jsonb), assistant.t_list_tasks(jsonb),
                 assistant.t_set_task_ai_status(jsonb), assistant.t_add_task_comment(jsonb), assistant.t_request_task_ai(jsonb), assistant.t_cancel_task_ai(jsonb) FROM anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.request_task_ai(uuid), public.cancel_task_ai(uuid), private.task_ai_report(uuid, text, text), private.task_ai_status_label(text),
    assistant.ai_run_json(public.task_ai_run, timestamptz), assistant.catalog_read(), assistant.catalog_write(), assistant.t_get_task(jsonb), assistant.t_list_tasks(jsonb),
    assistant.t_set_task_ai_status(jsonb), assistant.t_add_task_comment(jsonb), assistant.t_request_task_ai(jsonb), assistant.t_cancel_task_ai(jsonb) TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT ALL ON public.task_ai_run TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
