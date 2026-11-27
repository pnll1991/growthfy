-- Borrar tareas desde el MCP (20261219000100_mcp_delete_tasks, issue #2): delete_task por id y delete_tasks en lote (vista previa, confirmación con
-- expected_count, tope de 50). Solo con token de escritura y tareas:manage, dentro de la agencia; un agente de IA no borra. Con la tarea se van
-- comentarios y pedidos a la IA; las piezas de contenido y las horas ligadas quedan sin tarea. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.wh_n(p_where text DEFAULT 'true') RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r int; BEGIN EXECUTE 'SELECT count(*)::int FROM private.webhook_event WHERE ' || p_where INTO r; RETURN r; END $$;
CREATE FUNCTION t.wh_clear() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ DELETE FROM private.webhook_event $$;
CREATE FUNCTION t.n(p_sql text) RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE r int; BEGIN EXECUTE 'SELECT count(*)::int FROM ' || p_sql INTO r; RETURN r; END $$;
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
CREATE FUNCTION t.err(j jsonb, code text, frag text DEFAULT '') RETURNS text LANGUAGE sql AS $$
    SELECT CASE WHEN j ->> 'ok' = 'false' AND j #>> '{error,code}' = code AND j #>> '{error,message}' ~* frag THEN 'ok' ELSE coalesce(j::text, 'null') END
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- tokens: a2 gestiona tareas (con y sin escritura), a3 solo las ve, b1 es de otra agencia; Grok de Ana tiene un rol que gestiona tareas
SELECT t.as_m('a1');
SELECT t.set_id('g_ana', (public.create_ai_agent('Grok de Ana', t.id('a1'), t.id('role_ACCOUNT')) ->> 'id')::uuid);
INSERT INTO t.tok VALUES ('ana_bot', public.create_ai_agent_token(t.id('g_ana')) ->> 'token');
SELECT t.as_m('a2'); INSERT INTO t.tok VALUES ('a2w', public.create_assistant_token('a2 escribe', 90, true) ->> 'token'), ('a2r', public.create_assistant_token('a2 lee', 90, false) ->> 'token');
SELECT t.as_m('a3'); INSERT INTO t.tok VALUES ('a3w', public.create_assistant_token('a3', 90, true) ->> 'token');
SELECT t.as_m('b1'); INSERT INTO t.tok VALUES ('b1w', public.create_assistant_token('b1', 90, true) ->> 'token');
INSERT INTO public.task (id, project_id, title) VALUES (t.set_id('tb', gen_random_uuid()), t.id('pb1'), 'Tarea de Sur');

SELECT t.as_postgres();
INSERT INTO public.project (id, tenant_id, client_id, name, kind, currency, fee_cents, hours_budget_minutes, start_on, owner_id)
VALUES (t.set_id('p2', gen_random_uuid()), t.id('A'), t.id('c1'), 'Campaña Dos', 'retainer', 'ARS', 1000000, 600, '2026-09-01', t.id('a2')),
       (t.set_id('p3', gen_random_uuid()), t.id('A'), t.id('c1'), 'Campaña Tres', 'retainer', 'ARS', 1000000, 600, '2026-09-01', t.id('a2'));

SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, assigned_to, status) VALUES
    (t.set_id('d1', gen_random_uuid()), t.id('p1'), 'Borrable uno', t.id('a3'), 'pending'),
    (t.set_id('d2', gen_random_uuid()), t.id('p1'), 'La tiene Grok', t.id('g_ana'), 'pending'),
    (t.set_id('k1', gen_random_uuid()), t.id('p1'), 'Se queda', NULL, 'pending'),
    (t.set_id('e1', gen_random_uuid()), t.id('p2'), 'Dos A', t.id('a3'), 'pending'),
    (t.set_id('e2', gen_random_uuid()), t.id('p2'), 'Dos B', NULL, 'in_progress'),
    (t.set_id('e3', gen_random_uuid()), t.id('p2'), 'Dos C', NULL, 'pending');
INSERT INTO public.task_comment (task_id, body) VALUES (t.id('d1'), 'Primer comentario'), (t.id('d1'), 'Segundo comentario');
SELECT t.as_postgres();
INSERT INTO public.content_item (id, tenant_id, client_id, title, task_id) VALUES (t.set_id('ci1', gen_random_uuid()), t.id('A'), t.id('c1'), 'Pieza ligada', t.id('d1'));
INSERT INTO public.time_entry (id, tenant_id, member_id, project_id, task_id, date, minutes) VALUES (t.set_id('te1', gen_random_uuid()), t.id('A'), t.id('a3'), t.id('p1'), t.id('d1'), '2026-11-10', 90);
SELECT t.as_m('a2'); SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED;
SELECT t.eq('la de Grok tiene su pedido en cola', t.n(format($$public.task_ai_run WHERE task_id = %L AND status = 'queued'$$, t.id('d2'))), 1);
SELECT t.as_postgres(); SELECT t.wh_clear();

-- ================================================================= catálogo
SELECT t.eq('catálogo: delete_task y delete_tasks, de escritura y marcadas como destructivas',
    (SELECT string_agg(concat_ws(':', e ->> 'name', e ->> 'read_only', e ->> 'destructive'), ',' ORDER BY e ->> 'name') FROM jsonb_array_elements(public.assistant_tools()) e WHERE e ->> 'name' LIKE 'delete_%'),
    'delete_task:false:true,delete_tasks:false:true');
SELECT t.eq('cuentan contra el tope de escrituras (están en catalog_write)',
    (SELECT count(*)::int FROM jsonb_array_elements(assistant.catalog_write()) e WHERE e ->> 'name' IN ('delete_task', 'delete_tasks')), 2);
SELECT t.eq('ninguna otra herramienta es destructiva', (SELECT count(*)::int FROM jsonb_array_elements(public.assistant_tools()) e WHERE e ->> 'destructive' = 'true'), 2);

-- ================================================================= quién puede
SELECT t.as_anon();
SELECT t.eq('token de solo lectura: write_not_allowed', t.err(t.c('a2r', 'delete_task', jsonb_build_object('task_id', t.id('d1'))), 'write_not_allowed'), 'ok');
SELECT t.eq('lote con token de solo lectura (aunque sea vista previa): write_not_allowed', t.err(t.c('a2r', 'delete_tasks', '{"all":true}'), 'write_not_allowed'), 'ok');
SELECT t.eq('sin tareas:manage no borra, ni la que tiene asignada', t.err(t.c('a3w', 'delete_task', jsonb_build_object('task_id', t.id('d1'))), 'forbidden', 'borrar tareas'), 'ok');
SELECT t.eq('sin tareas:manage tampoco el lote', t.err(t.c('a3w', 'delete_tasks', '{"project":"Campaña Dos"}'), 'forbidden', 'borrar tareas'), 'ok');
SELECT t.eq('un agente de IA no borra aunque su rol gestione tareas', t.err(t.c('ana_bot', 'delete_task', jsonb_build_object('task_id', t.id('k1'))), 'forbidden', 'agente de IA'), 'ok');
SELECT t.eq('ni en lote', t.err(t.c('ana_bot', 'delete_tasks', '{"all":true,"confirm":true,"expected_count":6}'), 'forbidden', 'agente de IA'), 'ok');
SELECT t.eq('otra agencia: no la encuentra', t.err(t.c('b1w', 'delete_task', jsonb_build_object('task_id', t.id('d1'))), 'not_found', 'No encontré'), 'ok');
SELECT t.eq('argumentos: falta task_id', t.err(t.c('a2w', 'delete_task', '{}'), 'invalid_args', 'task_id'), 'ok');
SELECT t.eq('nada se borró hasta acá', t.n('public.task'), 7);

-- ================================================================= delete_task
SELECT t.eq('dry_run: cuenta lo que cuelga y no borra',
    (SELECT concat_ws(' / ', j #>> '{data,deleted}', j #>> '{data,dry_run}', j #>> '{data,task,title_text}', j #>> '{data,task,comments}', j #>> '{data,task,ai_runs}',
                      j #>> '{data,task,content_items_unlinked}', j #>> '{data,task,time_entries_unlinked}', j #>> '{data,task,minutes_unlinked}')
       FROM (SELECT t.c('a2w', 'delete_task', jsonb_build_object('task_id', t.id('d1'), 'dry_run', true)) AS j) x) || ' | ' || t.n(format('public.task WHERE id = %L', t.id('d1'))),
    'false / true / Borrable uno / 2 / 0 / 1 / 1 / 90 | 1');
SELECT t.eq('borra y devuelve qué se fue',
    (SELECT concat_ws(' / ', j #>> '{data,deleted}', j #>> '{data,task,id}', j #>> '{data,task,title_text}', j #>> '{data,task,status}', j #>> '{data,task,assignee,name}',
                      j #>> '{data,task,client,name}', j #>> '{data,task,project,name}', j #>> '{data,task,comments}', j #>> '{data,task,content_items_unlinked}', j #>> '{data,task,minutes_unlinked}')
       FROM (SELECT t.c('a2w', 'delete_task', jsonb_build_object('task_id', t.id('d1'))) AS j) x),
    concat_ws(' / ', 'true', t.id('d1'), 'Borrable uno', 'pending', 'Caro Especialista', 'Cliente Uno', 'Retainer Uno', '2', '1', '90'));
SELECT t.eq('la tarea y sus comentarios ya no están', t.n(format('public.task WHERE id = %L', t.id('d1'))) || '/' || t.n(format('public.task_comment WHERE task_id = %L', t.id('d1'))), '0/0');
SELECT t.eq('la pieza de contenido sigue, sin tarea', t.n(format('public.content_item WHERE id = %L AND task_id IS NULL', t.id('ci1'))), 1);
SELECT t.eq('las horas siguen en su proyecto, sin tarea', t.n(format('public.time_entry WHERE id = %L AND task_id IS NULL AND minutes = 90 AND project_id = %L', t.id('te1'), t.id('p1'))), 1);
SELECT t.eq('otra vez: ya no existe', t.err(t.c('a2w', 'delete_task', jsonb_build_object('task_id', t.id('d1'))), 'not_found', 'ya esté borrada'), 'ok');

SELECT t.eq('la que tenía el agente: se va con su pedido y se avisa',
    (SELECT concat_ws(' / ', j #>> '{data,deleted}', j #>> '{data,task,ai_runs}', j #>> '{data,task,ai_in_progress}', j #>> '{data,task,assignee,name}')
       FROM (SELECT t.c('a2w', 'delete_task', jsonb_build_object('task_id', t.id('d2'))) AS j) x) || ' | ' || t.n(format('public.task_ai_run WHERE task_id = %L', t.id('d2')))
    || ' | ' || t.wh_n(format($$event_type = 'task.ai_canceled' AND entity_id = %L AND agent_id = %L$$, t.id('d2'), t.id('g_ana'))),
    'true / 1 / true / Grok de Ana | 0 | 1');
SELECT t.eq('auditoría: cada llamada queda registrada', t.n($$public.ai_audit WHERE tool = 'delete_task' AND ok$$) || '/' || t.n($$public.ai_audit WHERE tool = 'delete_task' AND NOT ok$$), '3/6');

-- ================================================================= delete_tasks: vista previa y confirmación
SELECT t.eq('sin filtros: no', t.err(t.c('a2w', 'delete_tasks', '{}'), 'invalid_args', 'Decí qué tareas'), 'ok');
SELECT t.eq('confirm solo tampoco alcanza', t.err(t.c('a2w', 'delete_tasks', '{"confirm":true,"expected_count":5}'), 'invalid_args', 'Decí qué tareas'), 'ok');
SELECT t.eq('all no se combina', t.err(t.c('a2w', 'delete_tasks', '{"all":true,"status":"pending"}'), 'invalid_args', 'no se combina'), 'ok');
SELECT t.eq('ids mal escritos', t.err(t.c('a2w', 'delete_tasks', '{"task_ids":["no-es-un-id"]}'), 'invalid_args', 'lista de ids'), 'ok');
SELECT t.eq('proyecto que no existe', t.err(t.c('a2w', 'delete_tasks', '{"project":"Campaña Inexistente"}'), 'not_found', 'proyecto'), 'ok');
SELECT t.eq('vista previa por proyecto: no borra',
    (SELECT concat_ws(' / ', j #>> '{data,deleted}', j #>> '{data,dry_run}', j #>> '{data,matched}', j #>> '{data,count}', j #>> '{data,remaining}', jsonb_array_length(j #> '{data,tasks}'),
                      (SELECT string_agg(e ->> 'title_text', ',' ORDER BY e ->> 'title_text') FROM jsonb_array_elements(j #> '{data,tasks}') e))
       FROM (SELECT t.c('a2w', 'delete_tasks', '{"project":"Campaña Dos"}') AS j) x) || ' | ' || t.n(format('public.task WHERE project_id = %L', t.id('p2'))),
    'false / true / 3 / 3 / 3 / 3 / Dos A,Dos B,Dos C | 3');
SELECT t.eq('los filtros se combinan (proyecto + estado + sin asignar)',
    (SELECT concat_ws('/', j #>> '{data,matched}', j #>> '{data,tasks,0,title_text}') FROM (SELECT t.c('a2w', 'delete_tasks', '{"project":"Campaña Dos","status":"pending","assignee":"none"}') AS j) x), '1/Dos C');
SELECT t.eq('por responsable', (SELECT concat_ws('/', j #>> '{data,matched}', j #>> '{data,tasks,0,title_text}') FROM (SELECT t.c('a2w', 'delete_tasks', '{"assignee":"Caro"}') AS j) x), '1/Dos A');
SELECT t.eq('por cliente: todas las de la agencia de ese cliente', t.c('a2w', 'delete_tasks', '{"client":"Cliente Uno"}') #>> '{data,matched}', '4');
SELECT t.eq('confirm sin expected_count: no borra', t.err(t.c('a2w', 'delete_tasks', '{"project":"Campaña Dos","confirm":true}'), 'invalid_args', 'expected_count'), 'ok');
SELECT t.eq('expected_count distinto: no borra nada', t.err(t.c('a2w', 'delete_tasks', '{"project":"Campaña Dos","confirm":true,"expected_count":2}'), 'invalid_args', 'esperabas 2 tareas y ahora coinciden 3'), 'ok');
SELECT t.eq('siguen las tres', t.n(format('public.task WHERE project_id = %L', t.id('p2'))), 3);
SELECT t.eq('ids: los de otra agencia no cuentan',
    t.c('a2w', 'delete_tasks', jsonb_build_object('task_ids', jsonb_build_array(t.id('e1'), t.id('tb'), t.id('e1')))) #>> '{data,matched}', '1');
SELECT t.eq('confirmado: borra las tres y lo cuenta',
    (SELECT concat_ws(' / ', j #>> '{data,deleted}', j #>> '{data,dry_run}', j #>> '{data,matched}', j #>> '{data,count}', j #>> '{data,remaining}', jsonb_array_length(j #> '{data,tasks}'), j #>> '{data,totals,comments}')
       FROM (SELECT t.c('a2w', 'delete_tasks', '{"project":"Campaña Dos","confirm":true,"expected_count":3}') AS j) x) || ' | ' || t.n(format('public.task WHERE project_id = %L', t.id('p2'))),
    'true / false / 3 / 3 / 0 / 3 / 0 | 0');
SELECT t.eq('nada que coincida: no es un error', (SELECT concat_ws('/', j #>> '{data,deleted}', j #>> '{data,matched}', j #>> '{data,note}')
    FROM (SELECT t.c('a2w', 'delete_tasks', '{"project":"Campaña Dos","confirm":true,"expected_count":0}') AS j) x), 'false/0/Ninguna tarea coincide: no hay nada para borrar.');

-- ================================================================= tope de 50 por llamada
SELECT t.as_m('a2');
INSERT INTO public.task (project_id, title, created_at) SELECT t.id('p3'), 'Masiva ' || lpad(g::text, 2, '0'), now() + g * interval '1 second' FROM generate_series(1, 55) g;
SELECT t.as_anon();
SELECT t.eq('vista previa de 55: muestra 50 y avisa',
    (SELECT concat_ws(' / ', j #>> '{data,matched}', j #>> '{data,count}', jsonb_array_length(j #> '{data,tasks}'), j #>> '{data,max_per_call}', j #>> '{data,tasks,0,title_text}', (j #>> '{data,note}') ~ 'de a 50')
       FROM (SELECT t.c('a2w', 'delete_tasks', '{"project":"Campaña Tres"}') AS j) x), '55 / 50 / 50 / 50 / Masiva 01 / t');
SELECT t.eq('primera tanda: 50, las más viejas; quedan 5',
    (SELECT concat_ws(' / ', j #>> '{data,deleted}', j #>> '{data,count}', j #>> '{data,remaining}') FROM (SELECT t.c('a2w', 'delete_tasks', '{"project":"Campaña Tres","confirm":true,"expected_count":55}') AS j) x)
    || ' | ' || t.sval(format('SELECT min(title) FROM public.task WHERE project_id = %L', t.id('p3'))), 'true / 50 / 5 | Masiva 51');
SELECT t.eq('segunda tanda: las 5 que quedaban',
    (SELECT concat_ws(' / ', j #>> '{data,count}', j #>> '{data,remaining}') FROM (SELECT t.c('a2w', 'delete_tasks', '{"project":"Campaña Tres","confirm":true,"expected_count":5}') AS j) x)
    || ' | ' || t.n(format('public.task WHERE project_id = %L', t.id('p3'))), '5 / 0 | 0');

-- ================================================================= all: solo la agencia propia
SELECT t.eq('all: vista previa de todo lo de la agencia', t.c('a2w', 'delete_tasks', '{"all":true}') #>> '{data,matched}', '1');
SELECT t.eq('all confirmado', (SELECT concat_ws('/', j #>> '{data,count}', j #>> '{data,tasks,0,title_text}') FROM (SELECT t.c('a2w', 'delete_tasks', '{"all":true,"confirm":true,"expected_count":1}') AS j) x), '1/Se queda');
SELECT t.eq('la otra agencia no se tocó', t.n(format('public.task WHERE tenant_id = %L', t.id('A'))) || '/' || t.n(format('public.task WHERE id = %L', t.id('tb'))), '0/1');

-- ================================================================= borrar desde la app también le avisa al agente
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, assigned_to) VALUES (t.set_id('d3', gen_random_uuid()), t.id('p1'), 'Otra de Grok', t.id('g_ana'));
SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED;
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_m('a2');
DELETE FROM public.task WHERE id = t.id('d3');
SELECT t.eq('borrada desde la app: task.ai_canceled al agente', t.wh_n(format($$event_type = 'task.ai_canceled' AND entity_id = %L$$, t.id('d3'))), 1);

ROLLBACK;
