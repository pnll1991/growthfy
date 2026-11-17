-- Grok como un compañero más (20261215000100_ai_teammates): dársela = asignársela (aviso a su rutina), sacársela (aviso de cancelación), el
-- agente la mueve como una persona (update_task: «En curso», «En revisión», «Pendiente» con @mención), el cronómetro sale del tablero, @agente
-- siempre es un mensaje, no hay alertas especiales y set_task_ai_status queda como atajo. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.flush() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
END $$;
CREATE FUNCTION t.whp(p_where text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r jsonb; n int;
BEGIN
    EXECUTE 'SELECT count(*)::int, max(payload::text)::jsonb FROM private.webhook_event WHERE ' || p_where INTO n, r;
    IF n <> 1 THEN RAISE EXCEPTION 'esperaba un evento con %, hay %', p_where, n; END IF;
    RETURN r;
END $$;
CREATE FUNCTION t.wh_n(p_where text DEFAULT 'true') RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r int; BEGIN EXECUTE 'SELECT count(*)::int FROM private.webhook_event WHERE ' || p_where INTO r; RETURN r; END $$;
CREATE FUNCTION t.wh_clear() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ DELETE FROM private.webhook_event $$;
CREATE FUNCTION t.run(p uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT coalesce((SELECT concat_ws(' / ', r.status, (SELECT name FROM public.member WHERE id = r.agent_id), r.started_at IS NOT NULL, r.finished_at IS NOT NULL)
                       FROM public.task_ai_run r WHERE r.task_id = p ORDER BY r.status IN ('queued', 'working') DESC, r.finished_at DESC NULLS FIRST, r.requested_at DESC, r.id DESC LIMIT 1), '-')
$$;
CREATE FUNCTION t.runs(p uuid) RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT count(*)::int FROM public.task_ai_run WHERE task_id = p $$;
CREATE FUNCTION t.status(p uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT status FROM public.task WHERE id = p $$;
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
CREATE FUNCTION t.err(j jsonb, code text, frag text DEFAULT '') RETURNS text LANGUAGE sql AS $$
    SELECT CASE WHEN j ->> 'ok' = 'false' AND j #>> '{error,code}' = code AND j #>> '{error,message}' ~* frag THEN 'ok' ELSE coalesce(j::text, 'null') END
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- agentes: Grok de Beto (rol especialista: no gestiona tareas) y Grok de Ana
SELECT t.as_m('a1');
SELECT t.set_id('g_beto', (public.create_ai_agent('Grok de Beto', t.id('a2'), t.id('role_SPECIALIST')) ->> 'id')::uuid);
SELECT t.set_id('g_ana', (public.create_ai_agent('Grok de Ana', t.id('a1'), t.id('role_ACCOUNT')) ->> 'id')::uuid);
INSERT INTO t.tok VALUES ('beto_bot', public.create_ai_agent_token(t.id('g_beto')) ->> 'token'), ('ana_bot', public.create_ai_agent_token(t.id('g_ana')) ->> 'token'),
    ('a1w', public.create_assistant_token('a1', 90, true) ->> 'token');
SELECT t.as_m('a3'); INSERT INTO t.tok VALUES ('a3w', public.create_assistant_token('a3', 90, true) ->> 'token');

SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, priority, assigned_to) VALUES
    (t.set_id('tk1', gen_random_uuid()), t.id('p1'), 'Anuncio del Bodegón', 'Anuncio para Meta del día del hombre.', 'high', t.id('a3')),
    (t.set_id('tk_new', gen_random_uuid()), t.id('p1'), 'Creada para Grok', 'Brief de la tarea nueva.', 'normal', t.id('g_beto'));
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_m('a2'); SELECT t.flush();
SELECT t.eq('creada ya asignada a un agente: se la da (al confirmar)', t.run(t.id('tk_new')) || ' | ' || t.wh_n($$event_type = 'task.ai_requested' AND agent_id IS NOT NULL$$), 'queued / Grok de Beto / f / f | 1');

-- ================================================================= dársela = asignársela
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_m('a2');
UPDATE public.task SET assigned_to = t.id('g_beto') WHERE id = t.id('tk1');   -- «Dársela a mi Grok»
SELECT t.eq('asignársela: un pedido (cronómetro) a su nombre, pedido por quien la asignó', t.run(t.id('tk1')) || ' | ' || t.sval(format('SELECT (requested_by = %L)::text FROM public.task_ai_run WHERE task_id = %L', t.id('a2'), t.id('tk1'))), 'queued / Grok de Beto / f / f | true');
SELECT t.eq('le llega el aviso con el brief, a su rutina (agent_id)',
    (SELECT concat_ws(' / ', p #>> '{detail,agent,name}', p #>> '{detail,agent,owner,name}', p #>> '{detail,title}', p #>> '{detail,description}', p #>> '{responsible,name}')
       FROM t.whp($$event_type = 'task.ai_requested'$$) p) || ' | ' || t.sval($$SELECT agent_id::text FROM private.webhook_event WHERE event_type = 'task.ai_requested'$$),
    'Grok de Beto / Beto Account / Anuncio del Bodegón / Anuncio para Meta del día del hombre. / Grok de Beto | ' || t.id('g_beto'));
UPDATE public.task SET title = 'Anuncio del Bodegón (Día del Hombre)' WHERE id = t.id('tk1');
SELECT t.eq('guardar otra cosa no le da otro pedido', t.runs(t.id('tk1')), 1);

-- ================================================================= el agente la mueve como una persona
SELECT t.as_anon();
SELECT t.eq('lee la tarea', t.c('beto_bot', 'get_task', jsonb_build_object('task_id', t.id('tk1'))) #>> '{data,task,assignee,name}', 'Grok de Beto');
SELECT t.eq('«En curso» al arrancar (su tarea: puede cambiarle el estado aunque su rol no gestione tareas)',
    (SELECT concat_ws(' / ', j #>> '{data,task,status}', j #>> '{data,ai,status}', j #>> '{data,ai,note_text}')
       FROM (SELECT t.c('beto_bot', 'update_task', jsonb_build_object('task_id', t.id('tk1'), 'status', 'in_progress', 'note', 'Armando las 3 variantes')) AS j) x),
    'in_progress / working / Armando las 3 variantes');
SELECT t.eq('no puede reasignarla (su rol no gestiona tareas)', t.err(t.c('beto_bot', 'update_task', jsonb_build_object('task_id', t.id('tk1'), 'assignee', 'Caro')), 'forbidden', 'reasignar'), 'ok');
SELECT t.eq('le falta algo: te @menciona y la deja en «Pendiente» (tramo esperando respuesta)',
    (SELECT t.c('beto_bot', 'add_task_comment', jsonb_build_object('task_id', t.id('tk1'), 'body', '@Beto ¿cuáles son los 2 posteos?', 'mentions', jsonb_build_array('Beto Account'))) #>> '{data,comment,author,name}')
    || ' / ' || (SELECT j #>> '{data,task,status}' FROM (SELECT t.c('beto_bot', 'update_task', jsonb_build_object('task_id', t.id('tk1'), 'status', 'pending')) AS j) x)
    || ' / ' || t.run(t.id('tk1')), 'Grok de Beto / pending / failed / Grok de Beto / t / t');
SELECT t.as_m('a2');
SELECT t.eq('la @mención del agente te avisa (la alerta de siempre)', (SELECT a ->> 'title' FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'), 'Grok de Beto te mencionó en «Anuncio del Bodegón (Día del Hombre)»');
SELECT t.eq('sin alertas especiales de la IA', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' LIKE 'task_ai_%'), 0);

-- le contestás con @agente: le llega el mensaje (no crea otro pedido)
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_m('a3');   -- cualquiera que ve la tarea le puede hablar
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk1'), '@Grok de Beto son los del 15 y el 16.', ARRAY[t.id('g_beto')]);
SELECT t.eq('@agente: task.ai_message a su rutina, sin pedido nuevo',
    (SELECT concat_ws(' / ', p #>> '{detail,message}', p #>> '{detail,from,name}', p #>> '{detail,agent,name}', p #>> '{detail,assigned_to_agent}', p #>> '{detail,status_label}')
       FROM t.whp($$event_type = 'task.ai_message'$$) p) || ' | ' || t.runs(t.id('tk1')),
    '@Grok de Beto son los del 15 y el 16. / Caro Especialista / Grok de Beto / true / Pendiente | 1');
SELECT t.as_anon();
SELECT t.eq('la retoma: otro tramo del cronómetro', (SELECT j #>> '{data,ai,status}' FROM (SELECT t.c('beto_bot', 'update_task', jsonb_build_object('task_id', t.id('tk1'), 'status', 'in_progress')) AS j) x)
    || ' / ' || t.runs(t.id('tk1')), 'working / 2');
SELECT t.eq('la termina: «En revisión» y el cronómetro se cierra', (SELECT concat_ws(' / ', j #>> '{data,task,status_label}', j #>> '{data,ai,status}', (j #>> '{data,ai,total_seconds}') IS NOT NULL)
       FROM (SELECT t.c('beto_bot', 'update_task', jsonb_build_object('task_id', t.id('tk1'), 'status', 'review', 'note', 'Listo en Drive')) AS j) x), 'En revisión / done / t');
SELECT t.as_m('a2');
UPDATE public.task SET status = 'done' WHERE id = t.id('tk1');   -- una persona la aprueba
SELECT t.eq('terminada por una persona: no abre otro tramo', t.runs(t.id('tk1')), 2);

-- ================================================================= sacársela
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, assigned_to) VALUES (t.set_id('tk2', gen_random_uuid()), t.id('p1'), 'Video Priam', 'Video de 30 s.', t.id('a3'));
UPDATE public.task SET assigned_to = t.id('g_ana') WHERE id = t.id('tk2');
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_m('a2');
UPDATE public.task SET assigned_to = t.id('a3') WHERE id = t.id('tk2');
SELECT t.eq('sacársela: el pedido se cancela y se le avisa', t.run(t.id('tk2')) || ' | ' || (SELECT p #>> '{detail,agent,name}' FROM t.whp($$event_type = 'task.ai_canceled'$$) p), 'canceled / Grok de Ana / f / t | Grok de Ana');
UPDATE public.task SET assigned_to = t.id('g_ana') WHERE id = t.id('tk2');
UPDATE public.task SET assigned_to = t.id('g_beto') WHERE id = t.id('tk2');
SELECT t.eq('pasársela de un agente a otro: se cancela el del primero y se le da al segundo', t.run(t.id('tk2')) || ' | ' || t.wh_n($$event_type = 'task.ai_canceled'$$) || ' | ' || t.runs(t.id('tk2')),
    'queued / Grok de Beto / f / f | 2 | 3');

-- ================================================================= MCP
SELECT t.as_anon();
SELECT t.eq('una persona se la da por MCP (update_task con assignee)', (SELECT j #>> '{data,task,assignee,name}' FROM (SELECT t.c('a1w', 'update_task', jsonb_build_object('task_id', t.id('tk2'), 'assignee', 'Grok de Ana')) AS j) x)
    || ' / ' || t.run(t.id('tk2')), 'Grok de Ana / queued / Grok de Ana / f / f');
SELECT t.eq('sin tareas:manage no se reasigna', t.err(t.c('a3w', 'update_task', jsonb_build_object('task_id', t.id('tk2'), 'assignee', 'Caro')), 'forbidden'), 'ok');
SELECT t.eq('sin nada que cambiar: invalid_args', t.err(t.c('a1w', 'update_task', jsonb_build_object('task_id', t.id('tk2'))), 'invalid_args'), 'ok');
SELECT t.eq('set_task_ai_status (obsoleta) es un atajo: done → «En revisión»',
    (SELECT j #>> '{data,task,status}' FROM (SELECT t.c('ana_bot', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk2'), 'status', 'done')) AS j) x) || ' / ' || t.run(t.id('tk2')),
    'review / done / Grok de Ana / f / t');
SELECT t.eq('catálogo: update_task sí; request_task_ai y cancel_task_ai ya no',
    (SELECT string_agg(e ->> 'name', ',' ORDER BY e ->> 'name') FROM jsonb_array_elements(public.assistant_tools()) e WHERE e ->> 'name' IN ('update_task', 'request_task_ai', 'cancel_task_ai', 'set_task_ai_status')),
    'set_task_ai_status,update_task');

ROLLBACK;
