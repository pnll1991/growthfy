-- Vuelta atrás de 20261215000100_ai_teammates.sql: vuelven las alertas de la IA, el catálogo con request_task_ai / cancel_task_ai, el @agente
-- que crea pedidos y set_task_ai_status de 20261214000100. Asignar a un agente deja de dárselo. No borra datos. Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regprocedure('assistant.catalog_write_pre_teammates()') IS NULL THEN RETURN; END IF;
    DROP FUNCTION assistant.catalog_write();
    ALTER FUNCTION assistant.catalog_write_pre_teammates() RENAME TO catalog_write;
    DROP FUNCTION IF EXISTS assistant.t_update_task(jsonb);
    EXECUTE $f$
CREATE OR REPLACE FUNCTION assistant.t_set_task_ai_status(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_r public.task_ai_run := private.task_ai_report((a ->> 'task_id')::uuid, a ->> 'status', a ->> 'note'); v_t public.task;
BEGIN
    SELECT * INTO v_t FROM public.task t WHERE t.id = v_r.task_id;
    RETURN jsonb_build_object('updated', true, 'task', jsonb_build_object('id', v_t.id, 'title_text', assistant.clip(v_t.title), 'path', '#/tareas/' || v_t.id),
        'ai', assistant.ai_run_json(v_r, v_t.done_at));
END $$;
$f$;
    EXECUTE $f$
CREATE OR REPLACE FUNCTION public.current_alerts() RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_out jsonb[] := '{}';
    r record;
BEGIN
    -- el último pedido de cada tarea que pedí yo: con problemas (14 días, urgente) o lista (3 días)
    FOR r IN SELECT x.id, x.status, x.note, x.finished_at, t.id AS task_id, t.title, coalesce(a.name, 'La IA') AS agent
               FROM (SELECT DISTINCT ON (q.task_id) q.* FROM public.task_ai_run q WHERE q.tenant_id = v_tenant
                      ORDER BY q.task_id, q.status IN ('queued', 'working') DESC, q.requested_at DESC, q.id DESC) x
               JOIN public.task t ON t.id = x.task_id LEFT JOIN public.member a ON a.id = x.agent_id
              WHERE x.requested_by = v_me
                AND ((x.status = 'failed' AND x.finished_at >= now() - interval '14 days') OR (x.status = 'done' AND x.finished_at >= now() - interval '3 days'))
              ORDER BY x.finished_at, x.id LOOP
        v_out := v_out || CASE WHEN r.status = 'failed'
            THEN jsonb_build_object('event_key', 'task_ai_failed:' || r.id, 'rule', 'task_ai_failed', 'severity', 'critical',
                    'title', r.agent || ' no pudo terminar «' || r.title || '»', 'detail', coalesce(nullif(private.alert_snippet(r.note), ''), 'Revisá qué necesita en la tarea.'),
                    'entity_type', 'task', 'entity_id', r.task_id)
            ELSE jsonb_build_object('event_key', 'task_ai_done:' || r.id, 'rule', 'task_ai_done', 'severity', 'info',
                    'title', r.agent || ' terminó «' || r.title || '»', 'detail', coalesce(nullif(private.alert_snippet(r.note), ''), 'Revisá el resultado en la tarea.'),
                    'entity_type', 'task', 'entity_id', r.task_id) END;
    END LOOP;

    RETURN QUERY
        SELECT x.j FROM (
            SELECT b.j, 0 AS src, b.ord FROM private.current_alerts_pre_ai() WITH ORDINALITY AS b(j, ord)
            UNION ALL
            SELECT a.j || jsonb_build_object('created_at', private.tenant_today(v_tenant), 'read_at', s.read_at, 'snoozed_until', s.snoozed_until), 1, a.ord
              FROM unnest(v_out) WITH ORDINALITY AS a(j, ord)
              LEFT JOIN public.alert_state s ON s.member_id = v_me AND s.event_key = a.j ->> 'event_key'
        ) x
        ORDER BY CASE x.j ->> 'severity' WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, x.src, x.ord;
END $$;
$f$;
    EXECUTE $f$
CREATE OR REPLACE FUNCTION private.task_comment_ai() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_author public.member; v_t public.task; v_agent uuid; v_r public.task_ai_run;
BEGIN
    IF coalesce(current_setting('growthfy.ai_comment', true), '') = 'on' OR cardinality(NEW.mentions) = 0 THEN RETURN NULL; END IF;
    SELECT * INTO v_author FROM public.member m WHERE m.id = NEW.author_id;
    IF v_author.id IS NULL OR v_author.kind <> 'human' OR NOT private.has_perm('tareas:manage') THEN RETURN NULL; END IF;
    SELECT m.id INTO v_agent FROM public.member m WHERE m.id = ANY (NEW.mentions) AND m.kind = 'ai' AND m.active AND m.tenant_id = NEW.tenant_id
     ORDER BY array_position(NEW.mentions, m.id) LIMIT 1;
    IF v_agent IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO v_t FROM public.task t WHERE t.id = NEW.task_id;
    IF v_t.id IS NULL OR v_t.status = 'done' THEN RETURN NULL; END IF;
    BEGIN
        SELECT * INTO v_r FROM public.task_ai_run r WHERE r.task_id = v_t.id AND r.status IN ('queued', 'working');
        IF v_r.id IS NULL THEN
            PERFORM private.task_ai_request(v_t, v_agent, NEW.body, v_author.id);
        ELSIF v_r.agent_id = v_agent THEN
            PERFORM private.webhook_task_ai_message(v_t, v_r, NEW);
        END IF;
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'task_comment_ai: no se pudo avisar a la IA (%): %', NEW.task_id, SQLERRM;
    END;
    RETURN NULL;
END $$;
$f$;
    DROP TRIGGER IF EXISTS z_task_agent_status ON public.task;
    DROP TRIGGER IF EXISTS z_task_agent_assigned ON public.task;
    DROP TRIGGER IF EXISTS zz_task_agent_created ON public.task;
    DROP FUNCTION IF EXISTS private.task_agent_status();
    DROP FUNCTION IF EXISTS private.task_agent_assigned();
    DROP FUNCTION IF EXISTS private.task_agent_created();
    DROP FUNCTION IF EXISTS private.task_ai_on_assign(public.task, uuid);
    DROP FUNCTION IF EXISTS private.task_ai_actor(public.task);
    DROP FUNCTION IF EXISTS private.webhook_agent_message(public.task, uuid, public.task_comment);
    DROP FUNCTION IF EXISTS private.task_ai_note(uuid, text);
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
