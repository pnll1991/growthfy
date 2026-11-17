-- Agentes de IA como integrantes (20261214000100_ai_agents): crear «Grok de Ana» y «Grok de Beto» (permisos, rol, nombre), que no sean personas
-- (invitaciones, avisos), su token y el MCP como el agente (comentarios con su nombre, informar su avance), pedirle a un agente (elegir, mensaje,
-- aviso dirigido), @agente en un comentario (pedido o mensaje), vuelta a «Pendiente» si falla, alertas, la rutina de cada agente en webhook_claim
-- y desactivar. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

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

-- ================================================================= crear agentes
SELECT t.as_m('a2');   -- account: gestiona tareas, no el equipo
SELECT t.fails(format($$SELECT public.create_ai_agent('Grok de Beto', %L, %L)$$, t.id('a2'), t.id('role_ACCOUNT')), 'Solo quien administra el equipo', 'sin equipo:manage no se crean agentes');
SELECT t.as_m('a1');
SELECT t.fails(format($$SELECT public.create_ai_agent('Grok total', %L, %L)$$, t.id('a1'), t.id('role_OWNER')), 'no puede ser el de dueño', 'un agente no tiene todos los permisos');
SELECT t.fails(format($$SELECT public.create_ai_agent('Beto Account', %L, %L)$$, t.id('a1'), t.id('role_ACCOUNT')), 'Ya hay alguien del equipo con ese nombre', 'nombre repetido');
SELECT t.fails(format($$SELECT public.create_ai_agent('Grok de Sur', %L, %L)$$, t.id('b1'), t.id('role_ACCOUNT')), 'Elegí de quién es el agente', 'el dueño es de la agencia');
SELECT t.set_id('g_ana', (public.create_ai_agent('Grok de Ana', t.id('a1'), t.id('role_ACCOUNT')) ->> 'id')::uuid);
SELECT t.set_id('g_beto', (public.create_ai_agent('Grok de Beto', t.id('a2'), t.id('role_ACCOUNT')) ->> 'id')::uuid);
SELECT t.fails($$INSERT INTO public.member (tenant_id, name, email, role_id, kind, weekly_capacity_minutes) VALUES ('$$ || t.id('A') || $$', 'Bot trucho', 'x@y.zz', '$$ || t.id('role_ACCOUNT') || $$', 'ai', 0)$$,
    'se crean desde Equipo', 'desde el navegador no se crea un agente');
SELECT t.as_postgres();
SELECT t.eq('un agente: identidad propia sin login, sin capacidad ni tarifas, con dueño',
    (SELECT concat_ws(' / ', kind, auth_user_id IS NOT NULL, (SELECT count(*) FROM auth.users u WHERE u.id = m.auth_user_id), weekly_capacity_minutes, cost_rate_cents, is_owner,
                      ai_owner_id = t.id('a1'), email LIKE 'ia-%@agentes.growthfy.invalid') FROM public.member m WHERE id = t.id('g_ana')),
    'ai / t / 0 / 0 / 0 / f / t / t');
SELECT t.as_m('a1');
SELECT t.eq('no es una invitación pendiente', (SELECT count(*)::int FROM public.team_pending_invites() p WHERE p IN (t.id('g_ana'), t.id('g_beto'))), 0);
SELECT t.as_m('a3');
SELECT t.eq('todos ven los agentes (para elegir), sin rutina ni tokens si no los administran',
    (SELECT string_agg((a ->> 'name') || ':' || (a ->> 'can_admin') || ':' || (a ? 'tokens')::text || ':' || (a #>> '{owner,name}'), ', ' ORDER BY a ->> 'name') FROM jsonb_array_elements(public.list_ai_agents()) a),
    'Grok de Ana:false:false:Ana Dueña, Grok de Beto:false:false:Beto Account');
SELECT t.as_m('a2');
SELECT t.eq('el dueño administra el suyo', (SELECT string_agg((a ->> 'name') || ':' || (a ->> 'can_admin'), ', ' ORDER BY a ->> 'name') FROM jsonb_array_elements(public.list_ai_agents()) a),
    'Grok de Ana:false, Grok de Beto:true');
SELECT t.fails(format('SELECT public.create_ai_agent_token(%L)', t.id('g_ana')), 'Solo quien administra el equipo o el dueño', 'el token de un agente ajeno, no');
INSERT INTO t.tok VALUES ('beto_bot', public.create_ai_agent_token(t.id('g_beto')) ->> 'token');
SELECT t.as_m('a1');
INSERT INTO t.tok VALUES ('ana_bot', public.create_ai_agent_token(t.id('g_ana')) ->> 'token'), ('a1w', public.create_assistant_token('a1', 90, true) ->> 'token');
SELECT t.eq('el token del agente: con escritura, a su nombre', (SELECT (a #>> '{tokens,0,scopes}') FROM jsonb_array_elements(public.list_ai_agents()) a WHERE a ->> 'name' = 'Grok de Ana'), '["read", "write"]');
SELECT t.as_postgres();
SELECT t.eq('un agente no recibe emails (la cola lo descarta)', (SELECT private.enqueue_notification(t.id('g_ana'), 'test', '{}'::jsonb, 'test:agente')) >= 0
    AND (SELECT count(*) = 0 FROM public.notify_outbox o WHERE o.member_id = t.id('g_ana')), true);

-- ================================================================= datos
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, priority, assigned_to) VALUES
    (t.set_id('tk1', gen_random_uuid()), t.id('p1'), 'Anuncio del Bodegón', 'Anuncio para Meta del día del hombre.', 'high', t.id('a3')),
    (t.set_id('tk2', gen_random_uuid()), t.id('p1'), 'Video para Priam con el material del filmmaker', NULL, 'normal', NULL);
SELECT t.as_postgres(); SELECT t.wh_clear();

-- ================================================================= pedirle a un agente
SELECT t.as_m('a2');
SELECT t.fails(format('SELECT public.request_task_ai(%L)', t.id('tk1')), 'Elegí qué IA la trabaja', 'con dos agentes hay que elegir');
SELECT t.eq('a Grok de Ana, con un mensaje', (SELECT concat_ws(' / ', status, agent_id = t.id('g_ana'), message, requested_by = t.id('a2'))
    FROM public.request_task_ai(t.id('tk1'), t.id('g_ana'), 'Los posteos son los del 15 y el 16; la promo termina el 30; 5000 por día.')),
    'queued / t / Los posteos son los del 15 y el 16; la promo termina el 30; 5000 por día. / t');
SELECT t.as_postgres();
SELECT t.eq('el mensaje queda como comentario de quien pidió (mencionando al agente), sin un segundo pedido',
    (SELECT concat_ws(' / ', count(*), min(author_id::text) = t.id('a2')::text, bool_and(mentions = ARRAY[t.id('g_ana')])) FROM public.task_comment WHERE task_id = t.id('tk1'))
    || ' / ' || (SELECT count(*) FROM public.task_ai_run WHERE task_id = t.id('tk1')), '1 / t / t / 1');
SELECT t.eq('el aviso va al agente: detail.agent, el mensaje y agent_id para su rutina',
    (SELECT concat_ws(' / ', p #>> '{detail,agent,name}', p #>> '{detail,agent,owner,name}', p #>> '{detail,message}', p #>> '{detail,title}',
                      (SELECT agent_id = t.id('g_ana') FROM private.webhook_event WHERE event_type = 'task.ai_requested'))
       FROM t.whp($$event_type = 'task.ai_requested'$$) p),
    'Grok de Ana / Ana Dueña / Los posteos son los del 15 y el 16; la promo termina el 30; 5000 por día. / Anuncio del Bodegón / t');

-- la rutina del agente: webhook_claim la devuelve (la key cifrada) para mandarle el aviso a su Grok Bot
INSERT INTO private.ai_agent_endpoint (member_id, tenant_id, url, auth_enc, auth_hint) VALUES (t.id('g_ana'), t.id('A'), 'https://hooks.grok.example/ana', 'v1:aaa:bbb', '…ab12');
SELECT t.eq('webhook_claim: el evento del agente sale con su rutina; los demás, sin dest (Growthfy Watch)',
    (SELECT string_agg((e ->> 'event_type') || '=' || coalesce(e #>> '{dest,url}', 'watch') || '|' || coalesce(e #>> '{dest,auth_enc}', '-'), ', ' ORDER BY e ->> 'event_type')
       FROM public.webhook_claim(50) e), 'task.ai_requested=https://hooks.grok.example/ana|v1:aaa:bbb');
SELECT t.eq('(un evento sin agente sale sin dest)', (SELECT count(*)::int FROM private.webhook_event WHERE agent_id IS NULL), 0);
SELECT t.as_m('a1');
SELECT t.fails($$SELECT public.ai_agent_service('check', '$$ || t.id('A') || $$', '{}')$$, 'permission denied', 'la rutina solo la guarda la Edge Function (service_role)');
SELECT t.as_postgres();
SELECT t.eq('service: el dueño o equipo:manage guardan la rutina',
    (public.ai_agent_service('set_endpoint', t.id('A'), jsonb_build_object('agent_id', t.id('g_beto'), 'caller_id', t.id('a2'), 'can_manage', false,
        'url', 'https://hooks.grok.example/beto', 'auth_enc', 'v1:x:y', 'hint', '…9z')) #>> '{endpoint,host}'), 'hooks.grok.example');
SELECT t.fails($$SELECT public.ai_agent_service('set_endpoint', '$$ || t.id('A') || $$', jsonb_build_object('agent_id', '$$ || t.id('g_ana') || $$', 'caller_id', '$$ || t.id('a3') || $$', 'can_manage', false, 'url', 'https://x.example', 'auth_enc', 'v1:x:y'))$$,
    'Solo quien administra el equipo o el dueño', '(alguien más, no)');
SELECT t.fails($$SELECT public.ai_agent_service('set_endpoint', '$$ || t.id('A') || $$', jsonb_build_object('agent_id', '$$ || t.id('g_beto') || $$', 'caller_id', '$$ || t.id('a2') || $$', 'url', 'http://inseguro.example', 'auth_enc', 'v1:x:y'))$$,
    'https://', 'solo https');

-- ================================================================= el agente trabaja (MCP con su token)
SELECT t.as_anon();
SELECT t.eq('el agente lee la tarea', t.c('ana_bot', 'get_task', jsonb_build_object('task_id', t.id('tk1'))) #>> '{data,ai,last,agent,name}', 'Grok de Ana');
SELECT t.eq('working: la tarea pasa a «En curso»', (SELECT (j #>> '{data,ai,status}') || ' / ' || t.status(t.id('tk1'))
       FROM (SELECT t.c('ana_bot', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'working')) AS j) x), 'working / in_progress');
SELECT t.eq('comenta con su nombre', t.c('ana_bot', 'add_task_comment', jsonb_build_object('task_id', t.id('tk1'), 'body', 'Me falta el monto exacto: ¿5000 por día por anuncio o en total?')) #>> '{data,comment,author,name}', 'Grok de Ana');
SELECT t.eq('get_task: from_ai distingue lo que escribió el agente de lo de las personas',
    (SELECT string_agg((c #>> '{author,name}') || '=' || (c ->> 'from_ai'), ', ' ORDER BY c #>> '{author,name}') FROM jsonb_array_elements(t.c('a1w', 'get_task', jsonb_build_object('task_id', t.id('tk1'))) #> '{data,comments}') WITH ORDINALITY z(c, o)),
    'Beto Account=false, Grok de Ana=true');

-- chat: @agente mientras trabaja → task.ai_message
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_m('a2');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk1'), '@Grok de Ana 5000 por día en total, para los dos anuncios.', ARRAY[t.id('g_ana')]);
SELECT t.eq('@agente mientras trabaja: le llega el mensaje (task.ai_message), sin otro pedido',
    (SELECT concat_ws(' / ', p #>> '{detail,message}', p #>> '{detail,from,name}', p #>> '{detail,agent,name}') FROM t.whp($$event_type = 'task.ai_message'$$) p)
    || ' / ' || t.sval(format('SELECT count(*) FROM public.task_ai_run WHERE task_id = %L', t.id('tk1'))),
    '@Grok de Ana 5000 por día en total, para los dos anuncios. / Beto Account / Grok de Ana / 1');

-- falla: vuelve a «Pendiente» y le salta la alerta urgente a quien pidió
SELECT t.as_anon();
SELECT t.eq('failed: vuelve a «Pendiente»', (SELECT (j #>> '{data,ai,status}') || ' / ' || t.status(t.id('tk1'))
       FROM (SELECT t.c('ana_bot', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'failed', 'note', 'Faltan los links de los 2 posteos')) AS j) x), 'failed / pending');
SELECT t.as_m('a2');
SELECT t.eq('alerta urgente para quien pidió',
    (SELECT concat_ws(' / ', a ->> 'severity', a ->> 'title', a ->> 'detail', a ->> 'entity_type', (a ->> 'entity_id') = t.id('tk1')::text)
       FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_ai_failed'),
    'critical / Grok de Ana no pudo terminar «Anuncio del Bodegón» / Faltan los links de los 2 posteos / task / t');
SELECT t.eq('es la primera de la campana (las urgentes primero)', (SELECT a ->> 'rule' FROM public.current_alerts() a LIMIT 1) IN ('task_ai_failed', 'burn_over', 'budget_over'), true);
SELECT t.as_m('a3');
SELECT t.eq('a otra persona no le salta', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' LIKE 'task_ai_%'), 0);

-- si una persona la movió mientras trabajaba, no se toca
SELECT t.as_m('a2');
SELECT public.request_task_ai(t.id('tk1'), t.id('g_ana'));
SELECT t.as_anon();
SELECT t.c('ana_bot', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'working'));
SELECT t.as_m('a2');
UPDATE public.task SET status = 'review' WHERE id = t.id('tk1');
SELECT t.as_anon();
SELECT t.eq('failed después de que una persona la movió: queda donde la dejó', (SELECT t.status(t.id('tk1')) FROM (SELECT t.c('ana_bot', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'failed')) AS j) x), 'review');

-- ================================================================= @agente sin pedido: lo pide (con el comentario como mensaje)
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_m('a3');   -- sin tareas:manage: el comentario queda, sin pedido
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk2'), '@Grok de Beto ¿lo podés hacer?', ARRAY[t.id('g_beto')]);
SELECT t.eq('sin tareas:manage: el @agente no pide', t.sval(format('SELECT count(*) FROM public.task_ai_run WHERE task_id = %L', t.id('tk2'))), '0');
SELECT t.as_m('a2');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk2'), '@Grok de Beto armá un video de 30 s con lo que mandó el filmmaker.', ARRAY[t.id('g_beto')]);
SELECT t.eq('@agente (quien gestiona tareas): un pedido a ese agente con el comentario como mensaje',
    t.sval(format('SELECT concat_ws(%L, status, agent_id = %L, requested_by = %L, message) FROM public.task_ai_run WHERE task_id = %L', ' / ', t.id('g_beto'), t.id('a2'), t.id('tk2'))),
    'queued / t / t / @Grok de Beto armá un video de 30 s con lo que mandó el filmmaker.');
SELECT t.eq('(y el aviso va a su rutina)', t.sval($$SELECT agent_id::text FROM private.webhook_event WHERE event_type = 'task.ai_requested'$$), t.id('g_beto')::text);
SELECT t.as_anon();
SELECT t.eq('Grok de Ana no puede informar en el pedido de Grok de Beto (no gestiona esa tarea por el pedido, pero su rol sí): ok por permiso de rol',
    t.c('ana_bot', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk2'), 'status', 'working')) ->> 'ok', 'true');
SELECT t.c('beto_bot', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk2'), 'status', 'done', 'note', 'Video listo en Drive'));
SELECT t.as_m('a2');
SELECT t.eq('lista: alerta informativa para quien pidió', (SELECT concat_ws(' / ', a ->> 'severity', a ->> 'title') FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_ai_done'),
    'info / Grok de Beto terminó «Video para Priam con el material del filmmaker»');

-- ================================================================= MCP: elegir agente
SELECT t.as_anon();
SELECT t.eq('request_task_ai por MCP con agent por nombre y message',
    (SELECT concat_ws(' / ', j #>> '{data,ai,last,agent,name}', j #>> '{data,ai,last,message_text}')
       FROM (SELECT t.c('a1w', 'request_task_ai', jsonb_build_object('task_id', t.id('tk1'), 'agent', 'grok de beto', 'message', 'Probá otra vez con los links del comentario.')) AS j) x),
    'Grok de Beto / Probá otra vez con los links del comentario.');
SELECT t.eq('agente que no existe: not_found', t.err(t.c('a1w', 'request_task_ai', jsonb_build_object('task_id', t.id('tk2'), 'agent', 'Grok de Zoe')), 'not_found'), 'ok');
SELECT t.eq('un agente que se pide a sí mismo (sin agent): queda a su nombre',
    (SELECT j #>> '{data,ai,last,agent,name}' FROM (SELECT t.c('ana_bot', 'request_task_ai', jsonb_build_object('task_id', t.id('tk2'))) AS j) x), 'Grok de Ana');

-- ================================================================= desactivar
SELECT t.as_m('a1');
SELECT t.eq('desactivar corta sus tokens', (public.update_ai_agent(t.id('g_beto'), p_active => false) ->> 'active'), 'false');
SELECT t.as_anon();
SELECT t.eq('(su token ya no entra)', t.c('beto_bot', 'get_task', jsonb_build_object('task_id', t.id('tk1'))) #>> '{error,code}', 'invalid_token');
SELECT t.as_m('a2');
SELECT t.fails(format('SELECT public.request_task_ai(%L, %L)', t.id('tk2'), t.id('g_beto')), 'desactivado', 'a un agente desactivado no se le pide');

ROLLBACK;
