-- Cerrar el circuito con la IA (20261217000100_ai_review): alerta «terminó: revisala» para quien se la dio (hasta que sale de revisión), alerta
-- cuando los avisos a una IA fallan (para quien la administra) y la prueba de avisos (encola, dice si llegó, no se reintenta). Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
CREATE FUNCTION t.alerts(p_rule text) RETURNS text LANGUAGE sql AS $$
    SELECT coalesce(string_agg((a ->> 'severity') || ' | ' || (a ->> 'title') || ' | ' || (a ->> 'detail'), ' || ' ORDER BY a ->> 'title'), '-')
      FROM public.current_alerts() a WHERE a ->> 'rule' = p_rule
$$;
CREATE FUNCTION t.mark(p_where text, p_set text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN EXECUTE 'UPDATE private.webhook_event SET ' || p_set || ' WHERE ' || p_where; END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

SELECT t.as_m('a1');
SELECT t.set_id('g', (public.create_ai_agent('Grok de Beto', t.id('a2'), t.id('role_SPECIALIST')) ->> 'id')::uuid);
INSERT INTO t.tok VALUES ('bot', public.create_ai_agent_token(t.id('g')) ->> 'token');
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, assigned_to) VALUES (t.set_id('tk', gen_random_uuid()), t.id('p1'), 'Video Priam', 'Video de 30 s.', t.id('g'));
SELECT t.as_postgres(); SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED;

-- ================================================================= «terminó: revisala»
SELECT t.as_anon();
SELECT t.c('bot', 'update_task', jsonb_build_object('task_id', t.id('tk'), 'status', 'in_progress'));
SELECT t.as_m('a2');
SELECT t.eq('mientras trabaja: sin alerta', t.alerts('task_ai_review'), '-');
SELECT t.as_anon();
SELECT t.c('bot', 'update_task', jsonb_build_object('task_id', t.id('tk'), 'status', 'review', 'note', 'Video listo en Drive'));
SELECT t.as_m('a2');
SELECT t.eq('en revisión: a quien se la dio le aparece «terminó: revisala»', t.alerts('task_ai_review'), 'warning | Grok de Beto terminó «Video Priam»: revisala | Video listo en Drive');
SELECT t.as_m('a3');
SELECT t.eq('a otra persona no', t.alerts('task_ai_review'), '-');
SELECT t.as_m('a2');
UPDATE public.task SET status = 'done' WHERE id = t.id('tk');
SELECT t.eq('aprobada (Terminada): la alerta se va', t.alerts('task_ai_review'), '-');

-- ================================================================= los avisos fallan
SELECT t.as_m('a2');
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk'), '@Grok de Beto cambiá la música', ARRAY[t.id('g')]);
SELECT t.as_postgres();
SELECT t.mark($$event_type = 'task.ai_message'$$, $$attempts = 2, last_status_code = 401, last_error = 'Autorización rechazada (401)'$$);
SELECT t.as_m('a2');   -- su dueño
SELECT t.eq('a su dueño: «No le llegan los avisos»', t.alerts('ai_notice_failing'), 'critical | No le llegan los avisos a Grok de Beto | Autorización rechazada (401) · 1 aviso. Revisá su rutina en Equipo (Probar avisos).');
SELECT t.as_m('a1');   -- administra el equipo
SELECT t.eq('a quien administra el equipo también', t.alerts('ai_notice_failing') LIKE 'critical | No le llegan los avisos a Grok de Beto%', true);
SELECT t.as_m('a3');
SELECT t.eq('a otra persona no', t.alerts('ai_notice_failing'), '-');

-- ================================================================= probar avisos
SELECT t.as_m('a3');
SELECT t.fails(format('SELECT public.test_ai_agent(%L)', t.id('g')), 'Solo quien administra el equipo o el dueño', 'sin permiso no se prueba');
SELECT t.as_m('a2');
CREATE TEMP TABLE pr AS SELECT public.test_ai_agent(t.id('g')) AS j;
GRANT SELECT ON pr TO anon, authenticated;
SELECT t.eq('encola la prueba (sin rutina propia: a Growthfy Watch)', (SELECT j ->> 'destination' FROM pr), 'Growthfy Watch');
SELECT t.eq('todavía sin respuesta: pending', public.ai_agent_test_status((SELECT (j ->> 'event_id')::uuid FROM pr)) ->> 'status', 'pending');
SELECT t.as_postgres();
SELECT t.mark(format('id = %L', (SELECT j ->> 'event_id' FROM pr)), $$attempts = 1, last_status_code = 401, last_error = 'Autorización rechazada (401)'$$);
SELECT t.as_m('a2');
SELECT t.eq('rechazada: failed con el motivo, y no se reintenta', (SELECT concat_ws(' / ', j ->> 'status', j ->> 'code', j ->> 'error') FROM (SELECT public.ai_agent_test_status((SELECT (j ->> 'event_id')::uuid FROM pr)) AS j) x)
    || ' / ' || t.sval(format('SELECT status FROM private.webhook_event WHERE id = %L', (SELECT j ->> 'event_id' FROM pr))), 'failed / 401 / Autorización rechazada (401) / dead');
SELECT t.eq('la prueba no cuenta para «no le llegan los avisos»', (SELECT t.alerts('ai_notice_failing')) LIKE '%· 1 aviso.%', true);
SELECT public.test_ai_agent(t.id('g'));
SELECT t.as_postgres();
SELECT t.mark($$event_type = 'agent.test' AND status = 'queued'$$, $$status = 'delivered', delivered_at = now(), attempts = 1, last_status_code = 200$$);
SELECT t.as_m('a2');
SELECT t.eq('llegó: ok', public.ai_agent_test_status(t.sval($$SELECT id::text FROM private.webhook_event WHERE event_type = 'agent.test' AND status = 'delivered'$$)::uuid) ->> 'status', 'ok');
ROLLBACK;
