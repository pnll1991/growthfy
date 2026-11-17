-- Detalle de una tarea en el MCP (20261211000100_mcp_get_task): get_task por id o por título exacto, con todo lo que tiene la tarea (brief,
-- personas, fechas, piezas vinculadas, comentarios), con los permisos de cada persona y aislamiento entre agencias; list_tasks con created_by,
-- created_at y description_excerpt_text; task.created con detail.created_by (y sin la descripción). Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.flush() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    SET CONSTRAINTS public.zz_task_created_webhook IMMEDIATE;
    SET CONSTRAINTS public.zz_task_created_webhook DEFERRED;
END $$;
CREATE FUNCTION t.whp(p_where text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r jsonb; n int;
BEGIN
    EXECUTE 'SELECT count(*)::int, max(payload::text)::jsonb FROM private.webhook_event WHERE ' || p_where INTO n, r;
    IF n <> 1 THEN RAISE EXCEPTION 'esperaba un evento con %, hay %', p_where, n; END IF;
    RETURN r;
END $$;
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
CREATE FUNCTION t.err(j jsonb, code text, frag text DEFAULT '') RETURNS text LANGUAGE sql AS $$
    SELECT CASE WHEN j ->> 'ok' = 'false' AND j #>> '{error,code}' = code AND j #>> '{error,message}' ~* frag THEN 'ok' ELSE coalesce(j::text, 'null') END
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

SELECT t.as_m('a1'); INSERT INTO t.tok VALUES ('a1', public.create_assistant_token('a1') ->> 'token');
SELECT t.as_m('a4'); INSERT INTO t.tok VALUES ('a4', public.create_assistant_token('a4') ->> 'token');
SELECT t.as_m('b1'); INSERT INTO t.tok VALUES ('b1', public.create_assistant_token('b1') ->> 'token');

-- ================================================================= datos
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, priority, assigned_to, start_date, end_date, estimate_minutes)
VALUES (t.set_id('tk1', gen_random_uuid()), t.id('p1'), 'Anuncio del Bodegón',
        E'Brief: anuncio para Meta.\r\nFormato: 1080x1350, 3 variantes.\n\nCTA: «Reservá tu mesa».  ', 'high', t.id('a3'), '2026-11-05', '2026-11-10', 180),
       (t.set_id('tk2', gen_random_uuid()), t.id('p1'), 'Repetida', NULL, 'normal', NULL, NULL, NULL, NULL),
       (t.set_id('tk3', gen_random_uuid()), t.id('p1'), 'repetida ', NULL, 'low', NULL, NULL, NULL, NULL),
       (t.set_id('tk_long', gen_random_uuid()), t.id('p1'), 'Brief largo', repeat('palabra ', 1200), 'normal', t.id('a4'), NULL, NULL, NULL);
SELECT t.flush();
INSERT INTO public.content_item (id, client_id, title, channel, format, task_id, copy, asset_url, publish_on)
VALUES (t.set_id('ci1', gen_random_uuid()), t.id('c1'), 'Anuncio Bodegón v1', 'instagram', 'post', t.id('tk1'), 'Copy secreto del anuncio',
        'https://drive.example.com/bodegon', '2026-11-15');
SELECT t.as_m('a3');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk1'), 'Primer comentario', ARRAY[t.id('a2')]);
SELECT t.as_m('a2');
INSERT INTO public.task_comment (task_id, body) VALUES (t.id('tk1'), 'Segundo: ' || repeat('z', 1500));
SELECT t.as_postgres();
-- todo se inserta en la misma transacción (mismo now()): el primero se corre una hora atrás sin disparadores (que fijan created_at)
SET LOCAL session_replication_role = replica;
UPDATE public.task_comment SET created_at = now() - interval '1 hour' WHERE body = 'Primer comentario';
SET LOCAL session_replication_role = origin;
INSERT INTO public.task (tenant_id, project_id, title, description) VALUES (t.id('B'), t.id('pb1'), 'Anuncio del Bodegón', 'Brief de Sur');

-- ================================================================= get_task por id
SELECT t.as_anon();
CREATE TEMP TABLE g AS SELECT t.c('a1', 'get_task', jsonb_build_object('task_id', t.id('tk1'))) AS j;
GRANT SELECT ON g TO anon, authenticated;
SELECT t.eq('ok', (SELECT j ->> 'ok' FROM g), 'true');
SELECT t.eq('la tarea: título, brief (texto plano, saltos de línea normalizados), estado, prioridad, personas, fechas, estimación y ruta',
    (SELECT (j #> '{data,task}') - 'created_at' FROM g),
    jsonb_build_object('id', t.id('tk1'), 'title_text', 'Anuncio del Bodegón',
        'description_text', E'Brief: anuncio para Meta.\nFormato: 1080x1350, 3 variantes.\n\nCTA: «Reservá tu mesa».', 'description_truncated', false,
        'status', 'pending', 'status_label', 'Pendiente', 'priority', 'high', 'priority_label', 'Alta',
        'client', jsonb_build_object('id', t.id('c1'), 'name', 'Cliente Uno'), 'project', jsonb_build_object('id', t.id('p1'), 'name', 'Retainer Uno'),
        'assignee', jsonb_build_object('id', t.id('a3'), 'name', 'Caro Especialista'),
        'created_by', jsonb_build_object('id', t.id('a2'), 'name', 'Beto Account'),
        'approved_by', NULL, 'approved_at', NULL,
        'start_date', '2026-11-05', 'due_date', '2026-11-10', 'done_at', NULL, 'overdue', true, 'days_overdue', 2,
        'estimate_minutes', 180, 'out_of_scope', false, 'path', '#/tareas/' || t.id('tk1')));
SELECT t.ok((SELECT (j #>> '{data,task,created_at}') ~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$' FROM g), 'created_at en ISO UTC');
SELECT t.eq('piezas vinculadas: ruta y link del material, nunca el copy',
    (SELECT concat_ws(' / ', j #>> '{data,links_total}', j #>> '{data,links,0,title_text}', j #>> '{data,links,0,status_label}', j #>> '{data,links,0,asset_url}',
                      j #>> '{data,links,0,publish_on}', j #>> '{data,links,0,path}') FROM g),
    '1 / Anuncio Bodegón v1 / Idea / https://drive.example.com/bodegon / 2026-11-15 / #/contenidos/' || t.id('ci1'));
SELECT t.eq('comentarios en orden cronológico, con autor y menciones; los largos recortados a 1000',
    (SELECT concat_ws(' / ', j #>> '{data,comments_total}', j #>> '{data,comments_truncated}', j #>> '{data,comments,0,author,name}', j #>> '{data,comments,0,body_text}',
                      j #>> '{data,comments,0,mentions,0,name}', j #>> '{data,comments,1,author,name}', length(j #>> '{data,comments,1,body_text}'), j #>> '{data,comments,1,body_truncated}')
       FROM g),
    '2 / false / Caro Especialista / Primer comentario / Beto Account / Beto Account / 1000 / true');
SELECT t.eq('nunca copys ni emails', (SELECT j::text ~* '(copy|secreto|@)' FROM g), false);
SELECT t.eq('comments_limit: los más recientes', (SELECT concat_ws(' / ', jsonb_array_length(j #> '{data,comments}'), j #>> '{data,comments_truncated}', left(j #>> '{data,comments,0,body_text}', 8))
       FROM (SELECT t.c('a1', 'get_task', jsonb_build_object('task_id', t.id('tk1'), 'comments_limit', 1)) AS j) x), '1 / true / Segundo:');
SELECT t.eq('comments_limit 0: ninguno', (SELECT jsonb_array_length(j #> '{data,comments}') || '/' || (j #>> '{data,comments_total}')
       FROM (SELECT t.c('a1', 'get_task', jsonb_build_object('task_id', t.id('tk1'), 'comments_limit', 0)) AS j) x), '0/2');
SELECT t.eq('id en mayúsculas', t.c('a1', 'get_task', jsonb_build_object('task_id', upper(t.id('tk1')::text))) #>> '{data,task,id}', t.id('tk1')::text);

-- ================================================================= get_task por título
SELECT t.eq('por título exacto, sin distinguir mayúsculas', t.c('a1', 'get_task', '{"title":"anuncio del bodegón"}') #>> '{data,task,id}', t.id('tk1')::text);
SELECT t.eq('dos con el mismo título: ambiguous con los ids', t.err(t.c('a1', 'get_task', '{"title":"Repetida"}'), 'ambiguous', t.id('tk2')::text), 'ok');
SELECT t.eq('(y el otro id)', t.err(t.c('a1', 'get_task', '{"title":"Repetida"}'), 'ambiguous', t.id('tk3')::text), 'ok');
SELECT t.eq('título que no existe', t.err(t.c('a1', 'get_task', '{"title":"No existe"}'), 'not_found'), 'ok');
SELECT t.eq('ni id ni título', t.err(t.c('a1', 'get_task', '{}'), 'invalid_args', 'task_id'), 'ok');
SELECT t.eq('los dos a la vez', t.err(t.c('a1', 'get_task', jsonb_build_object('task_id', t.id('tk1'), 'title', 'Anuncio del Bodegón')), 'invalid_args'), 'ok');
SELECT t.eq('id mal formado', t.err(t.c('a1', 'get_task', '{"task_id":"a7c4b4fd"}'), 'invalid_args'), 'ok');
SELECT t.eq('campo desconocido', t.err(t.c('a1', 'get_task', '{"id":"x"}'), 'invalid_args'), 'ok');

-- ================================================================= brief largo, permisos y agencias
SELECT t.eq('brief de más de 8000 caracteres: recortado y marcado',
    (SELECT length(j #>> '{data,task,description_text}') || '/' || (j #>> '{data,task,description_truncated}') FROM (SELECT t.c('a1', 'get_task', jsonb_build_object('task_id', t.id('tk_long'))) AS j) x), '8000/true');
SELECT t.eq('sin tareas:view: una ajena es «no encontrada»', t.err(t.c('a4', 'get_task', jsonb_build_object('task_id', t.id('tk1'))), 'not_found'), 'ok');
SELECT t.eq('(la propia sí)', t.c('a4', 'get_task', jsonb_build_object('task_id', t.id('tk_long'))) #>> '{data,task,title_text}', 'Brief largo');
SELECT t.eq('otra agencia: por id, no la ve', t.err(t.c('b1', 'get_task', jsonb_build_object('task_id', t.id('tk1'))), 'not_found'), 'ok');
SELECT t.eq('(por título, ve solo la suya)', t.c('b1', 'get_task', '{"title":"Anuncio del Bodegón"}') #>> '{data,task,description_text}', 'Brief de Sur');
SELECT t.eq('es de solo lectura y pide tareas:view (informativo)',
    (SELECT (e ->> 'read_only') || ' ' || (e ->> 'requires') FROM jsonb_array_elements(public.assistant_tools()) e WHERE e ->> 'name' = 'get_task'), 'true ["tareas:view"]');

-- aprobada: quién y cuándo
SELECT t.as_m('a2');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk1');
SELECT t.as_anon();
SELECT t.eq('aprobada: approved_by y approved_at',
    (SELECT concat_ws(' / ', j #>> '{data,task,status_label}', j #>> '{data,task,approved_by,name}', (j #>> '{data,task,approved_at}') IS NOT NULL)
       FROM (SELECT t.c('a1', 'get_task', jsonb_build_object('task_id', t.id('tk1'))) AS j) x), 'Aprobada / Beto Account / t');

-- ================================================================= list_tasks: created_by, created_at y extracto
CREATE TEMP TABLE lt AS SELECT t.c('a1', 'list_tasks', '{"status":"all"}') AS j;
GRANT SELECT ON lt TO anon, authenticated;
SELECT t.eq('created_by, created_at y extracto de una línea',
    (SELECT concat_ws(' / ', i #>> '{created_by,name}', (i ->> 'created_at') ~ '^\d{4}-\d\d-\d\dT', i ->> 'description_excerpt_text')
       FROM lt, jsonb_array_elements(j #> '{data,tasks}') i WHERE i ->> 'id' = t.id('tk1')::text),
    'Beto Account / t / Brief: anuncio para Meta. Formato: 1080x1350, 3 variantes. CTA: «Reservá tu mesa».');
SELECT t.eq('extracto de 200 caracteres como máximo (con «…»)',
    (SELECT length(i ->> 'description_excerpt_text') || '/' || right(i ->> 'description_excerpt_text', 1) FROM lt, jsonb_array_elements(j #> '{data,tasks}') i WHERE i ->> 'id' = t.id('tk_long')::text), '200/…');
SELECT t.eq('sin descripción: null', (SELECT jsonb_typeof(i -> 'description_excerpt_text') FROM lt, jsonb_array_elements(j #> '{data,tasks}') i WHERE i ->> 'id' = t.id('tk2')::text), 'null');
SELECT t.eq('mismo orden y totales de siempre', (SELECT (j #>> '{data,total}') || '/' || jsonb_array_length(j #> '{data,tasks}') FROM lt),
    (SELECT (j #>> '{data,total}') || '/' || jsonb_array_length(j #> '{data,tasks}') FROM (SELECT public.assistant_call((SELECT token FROM t.tok WHERE k = 'a1'), 'list_tasks', '{"status":"all"}') AS j) x));

-- ================================================================= task.created con created_by (sin la descripción)
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, assigned_to)
VALUES (t.set_id('tk_new', gen_random_uuid()), t.id('p1'), 'Tarea con webhook', 'Descripción privada del webhook', t.id('a3'));
SELECT t.flush();
SELECT t.eq('task.created: detail.created_by',
    (SELECT concat_ws(' / ', p #>> '{detail,created_by,name}', (p #>> '{detail,created_by,id}') = t.id('a2')::text, p #>> '{responsible,name}')
       FROM t.whp($$event_type = 'task.created' AND entity_id = '$$ || t.id('tk_new') || $$'$$) p),
    'Beto Account / t / Caro Especialista');
SELECT t.eq('task.created: sin la descripción',
    (SELECT p::text ~* '(description|privada)' FROM t.whp($$event_type = 'task.created' AND entity_id = '$$ || t.id('tk_new') || $$'$$) p), false);

ROLLBACK;
