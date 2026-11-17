-- Vuelta atrás de 20261214000100_ai_agents.sql: sin agentes de IA. BORRA los agentes (y con ellos sus tokens y sus rutinas); sus comentarios
-- quedan sin autor, los pedidos que trabajaron quedan sin agente. Vuelven request_task_ai(p_task), task_ai_report, el aviso de la IA,
-- webhook_claim, las alertas, get_task y el catálogo de 20261213000100. Se puede repetir; si no está aplicada, no hace nada.
BEGIN;
DO $rb$ BEGIN
    IF to_regclass('private.ai_agent_endpoint') IS NULL THEN RETURN; END IF;
    -- MCP
    IF to_regprocedure('assistant.catalog_write_pre_agents()') IS NOT NULL THEN
        DROP FUNCTION assistant.catalog_write();
        ALTER FUNCTION assistant.catalog_write_pre_agents() RENAME TO catalog_write;
    END IF;
    IF to_regprocedure('assistant.t_get_task_pre_agents(jsonb)') IS NOT NULL THEN
        DROP FUNCTION assistant.t_get_task(jsonb);
        ALTER FUNCTION assistant.t_get_task_pre_agents(jsonb) RENAME TO t_get_task;
    END IF;
        EXECUTE $f$
CREATE OR REPLACE FUNCTION assistant.ai_run_json(r public.task_ai_run, p_done_at timestamptz) RETURNS jsonb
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
$f$;

        EXECUTE $f$
CREATE OR REPLACE FUNCTION assistant.t_request_task_ai(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_r public.task_ai_run; v_full jsonb;
BEGIN
    IF NOT private.has_perm('tareas:manage') THEN PERFORM assistant.forbid('pedirle a la IA que trabaje una tarea (lo hace quien gestiona las tareas)'); END IF;
    v_r := public.request_task_ai((a ->> 'task_id')::uuid);
    v_full := assistant.t_get_task(jsonb_build_object('task_id', v_r.task_id, 'comments_limit', 10));
    RETURN jsonb_build_object('requested', true, 'notified', 'task.ai_requested') || v_full;
END $$;
$f$;

    -- alertas
    IF to_regprocedure('private.current_alerts_pre_ai()') IS NOT NULL THEN
        DROP FUNCTION public.current_alerts();
        ALTER FUNCTION private.current_alerts_pre_ai() SET SCHEMA public;
        ALTER FUNCTION public.current_alerts_pre_ai() RENAME TO current_alerts;
        GRANT EXECUTE ON FUNCTION public.current_alerts() TO authenticated;
    END IF;
    -- webhooks
        EXECUTE $f$
CREATE OR REPLACE FUNCTION public.webhook_claim(p_limit integer DEFAULT 50, p_ids uuid[] DEFAULT NULL) RETURNS SETOF jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN QUERY
    WITH c AS (
        SELECT e.id FROM private.webhook_event e
         WHERE e.status = 'queued' AND e.next_attempt_at <= now() AND (e.locked_until IS NULL OR e.locked_until < now())
           AND (p_ids IS NULL OR e.id = ANY (p_ids))
         ORDER BY e.occurred_at, e.id
         LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
         FOR UPDATE SKIP LOCKED
    ), u AS (
        UPDATE private.webhook_event e SET attempts = e.attempts + 1, locked_until = now() + interval '5 minutes'
          FROM c WHERE e.id = c.id
        RETURNING e.*
    )
    SELECT jsonb_build_object('id', u.id, 'event_type', u.event_type, 'payload', u.payload, 'attempts', u.attempts)
      FROM u ORDER BY u.occurred_at, u.id;
END $$;
$f$;

        EXECUTE $f$
CREATE OR REPLACE FUNCTION private.webhook_task_ai_emit(p_t public.task, p_r public.task_ai_run, p_type text) RETURNS uuid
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
$f$;

    DROP TRIGGER IF EXISTS z_task_comment_ai ON public.task_comment;
    DROP FUNCTION IF EXISTS private.task_comment_ai();
    DROP FUNCTION IF EXISTS private.webhook_task_ai_message(public.task, public.task_ai_run, public.task_comment);
    DROP FUNCTION IF EXISTS private.webhook_agent(uuid);
    DELETE FROM private.webhook_event WHERE event_type = 'task.ai_message';
    ALTER TABLE private.webhook_event DROP CONSTRAINT IF EXISTS webhook_event_type_check;
    ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
        'task.created', 'task.updated', 'task.overdue', 'task.approved', 'task.ai_requested', 'task.ai_canceled', 'content.status_changed', 'content.scheduled',
        'content.rescheduled', 'content.unscheduled', 'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));
    ALTER TABLE private.webhook_event DROP COLUMN IF EXISTS agent_id;
    -- pedidos
    DROP FUNCTION IF EXISTS public.request_task_ai(uuid, uuid, text);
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
$f$;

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
$f$;

    GRANT EXECUTE ON FUNCTION public.request_task_ai(uuid) TO authenticated;
    DROP FUNCTION IF EXISTS private.task_ai_move(public.task);
    DROP FUNCTION IF EXISTS private.task_ai_pick_agent(uuid);
    DROP FUNCTION IF EXISTS private.task_ai_request(public.task, uuid, text, uuid);
    DROP INDEX IF EXISTS public.task_ai_run_agent_idx;
    DROP INDEX IF EXISTS public.task_ai_run_requester_idx;
    ALTER TABLE public.task_ai_run DROP COLUMN IF EXISTS moved_from;
    ALTER TABLE public.task_ai_run DROP COLUMN IF EXISTS message;
    ALTER TABLE public.task_ai_run DROP COLUMN IF EXISTS agent_id;
    -- agentes
    DROP FUNCTION IF EXISTS public.ai_agent_service(text, uuid, jsonb);
    DROP FUNCTION IF EXISTS public.revoke_ai_agent_tokens(uuid);
    DROP FUNCTION IF EXISTS public.create_ai_agent_token(uuid, int);
    DROP FUNCTION IF EXISTS public.update_ai_agent(uuid, text, uuid, uuid, boolean);
    DROP FUNCTION IF EXISTS public.create_ai_agent(text, uuid, uuid, text);
    DROP FUNCTION IF EXISTS public.list_ai_agents();
    DROP FUNCTION IF EXISTS private.ai_agent_json(public.member, boolean);
    DROP FUNCTION IF EXISTS private.ai_agent_role_ok(uuid);
    DROP FUNCTION IF EXISTS private.ai_agent_admin(public.member);
    DROP FUNCTION IF EXISTS private.ai_agent(uuid);
    DROP TABLE IF EXISTS private.ai_agent_endpoint;
    DROP TRIGGER IF EXISTS a_notify_outbox_skip_ai ON public.notify_outbox;
    DROP FUNCTION IF EXISTS private.notify_outbox_skip_ai();
    -- integrantes: los agentes se borran (sus tokens se van en cascada; comentarios y pedidos quedan sin autor / agente)
    DROP TRIGGER IF EXISTS b2_member_ai_guard ON public.member;
    DROP FUNCTION IF EXISTS private.member_ai_guard();
    UPDATE public.task t SET assigned_to = NULL WHERE t.assigned_to IN (SELECT id FROM public.member WHERE kind = 'ai');
    DELETE FROM public.assistant_token t WHERE t.member_id IN (SELECT id FROM public.member WHERE kind = 'ai');
    UPDATE public.task_comment c SET author_id = NULL WHERE c.author_id IN (SELECT id FROM public.member WHERE kind = 'ai');
    DELETE FROM public.member WHERE kind = 'ai';
    EXECUTE $v$
CREATE OR REPLACE FUNCTION public.team_pending_invites() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT m.id FROM public.member m
      LEFT JOIN auth.users u ON u.id = m.auth_user_id
     WHERE m.tenant_id = private.current_tenant()
       AND (m.auth_user_id IS NULL OR (u.email_confirmed_at IS NULL AND u.last_sign_in_at IS NULL))
$$;
$v$;
    DROP VIEW public.member_public;
    EXECUTE $v$
CREATE VIEW public.member_public WITH (security_barrier = true) AS
    SELECT m.id, m.tenant_id, m.auth_user_id, m.name, m.email, m.role_id, m.grants, m.denies, m.title, m.bill_rate_cents, m.rate_currency,
           m.weekly_capacity_minutes, m.active, m.is_owner, m.created_at
      FROM public.member m
     WHERE m.tenant_id = private.current_tenant();
$v$;
    GRANT SELECT ON public.member_public TO authenticated;
    DROP INDEX IF EXISTS public.member_ai_owner_idx;
    ALTER TABLE public.member DROP CONSTRAINT IF EXISTS member_ai_shape_check;
    ALTER TABLE public.member DROP COLUMN IF EXISTS ai_owner_id;
    ALTER TABLE public.member DROP COLUMN IF EXISTS kind;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
