-- Growthfy · cerrar el circuito con la IA (docs/DATA-MODEL.md → «Revisar lo que hizo la IA»).
--   * Alerta task_ai_review: cuando una IA deja una tarea en «En revisión», a quien se la dio le aparece en la campana «Grok de Paolo terminó
--     «…»: revisala» (hasta que la tarea sale de revisión). Aprobar y pedir cambios se hace desde la tarea (js/modules/tasks.js).
--   * Alerta ai_notice_failing: si los avisos a una IA vienen fallando (401/403, o ya no se van a reintentar) en las últimas 24 h, a quien la
--     administra (equipo:manage o su dueño) le aparece «No le llegan los avisos a Grok de Paolo», con el motivo.
--   * Probar avisos: test_ai_agent(p_agent) encola un aviso de prueba (agent.test) a la rutina de esa IA (o a Growthfy Watch si no tiene una)
--     y ai_agent_test_status(p_event) dice si llegó. La prueba no se reintenta: si falla, queda cerrada con el motivo.
-- Vuelta atrás: rollback/20261217000100_ai_review_drop.sql.

BEGIN;

ALTER TABLE private.webhook_event DROP CONSTRAINT webhook_event_type_check;
ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
    'task.created', 'task.updated', 'task.overdue', 'task.approved', 'task.ai_requested', 'task.ai_canceled', 'task.ai_message', 'agent.test',
    'content.status_changed', 'content.scheduled', 'content.rescheduled', 'content.unscheduled', 'content.publish_missed', 'post.published',
    'invoice.overdue', 'system.error'));

-- ============================================================================================================ probar avisos
CREATE FUNCTION public.test_ai_agent(p_agent uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_a public.member := private.ai_agent(p_agent); v_id uuid; v_dest text;
BEGIN
    IF v_a.id IS NULL THEN RAISE EXCEPTION 'No existe esa IA.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.ai_agent_admin(v_a) THEN RAISE EXCEPTION 'Solo quien administra el equipo o el dueño de la IA pueden probar sus avisos.' USING ERRCODE = '42501'; END IF;
    v_id := private.webhook_emit('agent.test', v_a.tenant_id, NULL, 'member', v_a.id::text, v_a.name, 'test', NULL, '{}'::jsonb, '#/equipo',
        jsonb_build_object('agent', private.webhook_agent(v_a.id), 'message', 'Prueba de Growthfy: si te llega esto, los avisos funcionan. No hagas nada.',
                           'requested_by', private.webhook_member(private.current_member())),
        'agent.test:' || v_a.id || ':' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint, clock_timestamp());
    IF v_id IS NULL THEN RAISE EXCEPTION 'No se pudo encolar la prueba (los avisos están silenciados en esta sesión).' USING ERRCODE = '22023'; END IF;
    UPDATE private.webhook_event e SET agent_id = v_a.id WHERE e.id = v_id;
    SELECT substring(x.url FROM '^https://([^/?#]+)') INTO v_dest FROM private.ai_agent_endpoint x WHERE x.member_id = v_a.id;
    RETURN jsonb_build_object('event_id', v_id, 'destination', coalesce(v_dest, 'Growthfy Watch'));
END $$;

-- Si la prueba llegó. Una prueba que falló no se reintenta: se cierra con el motivo.
CREATE FUNCTION public.ai_agent_test_status(p_event uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v private.webhook_event; v_a public.member;
BEGIN
    SELECT * INTO v FROM private.webhook_event e WHERE e.id = p_event AND e.event_type = 'agent.test' AND e.tenant_id = private.current_tenant();
    IF v.id IS NULL THEN RAISE EXCEPTION 'No existe esa prueba.' USING ERRCODE = 'P0002'; END IF;
    v_a := private.ai_agent(v.agent_id);
    IF NOT private.ai_agent_admin(v_a) THEN RAISE EXCEPTION 'No tenés permiso para ver esa prueba.' USING ERRCODE = '42501'; END IF;
    IF v.status = 'queued' AND v.attempts >= 1 AND coalesce(v.last_status_code, 0) NOT BETWEEN 200 AND 299 THEN
        UPDATE private.webhook_event e SET status = 'dead', locked_until = NULL WHERE e.id = v.id RETURNING * INTO v;
    END IF;
    RETURN jsonb_build_object('status', CASE WHEN v.status = 'delivered' THEN 'ok' WHEN v.status = 'dead' THEN 'failed' ELSE 'pending' END,
        'code', v.last_status_code, 'error', v.last_error, 'attempts', v.attempts, 'delivered_at', v.delivered_at);
END $$;

-- ============================================================================================================ alertas
-- Las de siempre (private.current_alerts_pre_ai, como en 20261215000100) + «terminó: revisala» y «no le llegan los avisos».
CREATE OR REPLACE FUNCTION public.current_alerts() RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_manage boolean := private.has_perm('equipo:manage');
    v_out jsonb[] := '{}';
    r record;
BEGIN
    -- una IA dejó en revisión una tarea que le di yo
    FOR r IN SELECT t.id, t.title, a.name AS agent, x.id AS run_id, x.note
               FROM public.task t JOIN public.member a ON a.id = t.assigned_to AND a.kind = 'ai'
               JOIN LATERAL (SELECT q.* FROM public.task_ai_run q WHERE q.task_id = t.id ORDER BY q.requested_at DESC, q.id DESC LIMIT 1) x ON true
              WHERE t.tenant_id = v_tenant AND t.status = 'review' AND x.requested_by = v_me
              ORDER BY t.id LOOP
        v_out := v_out || jsonb_build_object('event_key', 'task_ai_review:' || r.id || ':' || r.run_id, 'rule', 'task_ai_review', 'severity', 'warning',
            'title', r.agent || ' terminó «' || r.title || '»: revisala', 'detail', coalesce(nullif(private.alert_snippet(r.note), ''), 'Aprobala o pedile cambios desde la tarea.'),
            'entity_type', 'task', 'entity_id', r.id);
    END LOOP;
    -- los avisos a una IA que administro vienen fallando
    FOR r IN SELECT a.id, a.name, max(e.last_status_code) AS code, max(e.last_error) AS err, count(*)::int AS n
               FROM private.webhook_event e JOIN public.member a ON a.id = e.agent_id AND a.kind = 'ai'
              WHERE e.tenant_id = v_tenant AND e.created_at >= now() - interval '24 hours' AND e.event_type <> 'agent.test'
                AND ((e.status = 'queued' AND e.last_status_code IN (401, 403)) OR e.status = 'dead')
                AND (v_manage OR a.ai_owner_id = v_me)
              GROUP BY a.id, a.name ORDER BY a.name LOOP
        v_out := v_out || jsonb_build_object('event_key', 'ai_notice_failing:' || r.id || ':' || to_char(now(), 'YYYYMMDD'), 'rule', 'ai_notice_failing', 'severity', 'critical',
            'title', 'No le llegan los avisos a ' || r.name,
            'detail', coalesce(r.err, 'Sin respuesta') || ' · ' || r.n || CASE WHEN r.n = 1 THEN ' aviso' ELSE ' avisos' END || '. Revisá su rutina en Equipo (Probar avisos).',
            'entity_type', 'member', 'entity_id', r.id);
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

-- ============================================================================================================ permisos
REVOKE ALL ON FUNCTION public.test_ai_agent(uuid), public.ai_agent_test_status(uuid) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.test_ai_agent(uuid), public.ai_agent_test_status(uuid) FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role'; END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.test_ai_agent(uuid), public.ai_agent_test_status(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
