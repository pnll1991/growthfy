-- Lecturas del MCP para «Growthfy Watch» (20261208000100_mcp_watch_reads): list_content_calendar, get_last_published y list_tasks con los
-- permisos de cada persona y aislamiento entre agencias, sin copys, descripciones, emails ni montos; content_item.published_at; el cupo nuevo
-- del token de solo lectura (ráfagas sin cortarse; 600 por hora en 20261208000100, 5000 desde 20261209000100_mcp_limits) sin abrir escrituras; y content.rescheduled con el payload alineado con
-- list_content_calendar. Hoy = 2026-11-12 (agencia en Buenos Aires, UTC-3).
BEGIN;
\ir _setup.sql

CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated, service_role;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
CREATE FUNCTION t.err(j jsonb, code text, frag text DEFAULT '') RETURNS text LANGUAGE sql AS $$
    SELECT CASE WHEN j ->> 'ok' = 'false' AND j #>> '{error,code}' = code AND j #>> '{error,message}' ~* frag THEN 'ok' ELSE coalesce(j::text, 'null') END
$$;
-- «título:calendar_status» de las piezas del calendario, en orden
CREATE FUNCTION t.cal(k text, args jsonb) RETURNS text LANGUAGE sql AS $$
    SELECT coalesce(string_agg((i ->> 'title') || ':' || (i ->> 'calendar_status'), ' | ' ORDER BY o), '(nada)')
      FROM jsonb_array_elements(t.c(k, 'list_content_calendar', args) #> '{data,items}') WITH ORDINALITY z(i, o)
$$;
-- «título:estado:responsable» de las tareas, en orden
CREATE FUNCTION t.tasks(k text, args jsonb DEFAULT '{}'::jsonb) RETURNS text LANGUAGE sql AS $$
    SELECT coalesce(string_agg((i ->> 'title_text') || ':' || (i ->> 'status') || ':' || coalesce(i #>> '{assignee,name}', '-'), ' | ' ORDER BY o), '(nada)')
      FROM jsonb_array_elements(t.c(k, 'list_tasks', args) #> '{data,tasks}') WITH ORDINALITY z(i, o)
$$;
-- lleva una pieza hasta el estado pedido por transiciones válidas (como lo haría la app)
CREATE FUNCTION t.move(p_id uuid, p_to text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s text;
BEGIN
    FOREACH s IN ARRAY CASE p_to
        WHEN 'idea' THEN ARRAY[]::text[]
        WHEN 'client_review' THEN ARRAY['in_progress', 'internal_review', 'client_review']
        WHEN 'changes_requested' THEN ARRAY['in_progress', 'internal_review', 'client_review', 'changes_requested']
        WHEN 'approved' THEN ARRAY['in_progress', 'internal_review', 'client_review', 'approved']
        WHEN 'scheduled' THEN ARRAY['in_progress', 'internal_review', 'client_review', 'approved', 'scheduled']
        WHEN 'published' THEN ARRAY['in_progress', 'internal_review', 'client_review', 'approved', 'scheduled', 'published'] END LOOP
        PERFORM public.set_content_status(p_id, s, CASE WHEN s = 'changes_requested' THEN 'Comentario secreto del cliente' END);
    END LOOP;
END $$;
CREATE FUNCTION t.wh_clear() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ DELETE FROM private.webhook_event $$;
CREATE FUNCTION t.wh_n(p_where text DEFAULT 'true') RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r int; BEGIN EXECUTE 'SELECT count(*)::int FROM private.webhook_event WHERE ' || p_where INTO r; RETURN r; END $$;
CREATE FUNCTION t.whp(p_where text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r jsonb; n int;
BEGIN
    EXECUTE 'SELECT count(*)::int, max(payload::text)::jsonb FROM private.webhook_event WHERE ' || p_where INTO n, r;
    IF n <> 1 THEN RAISE EXCEPTION 'esperaba un evento con %, hay %', p_where, n; END IF;
    RETURN r;
END $$;
CREATE TABLE t.seen (payload jsonb NOT NULL);
GRANT ALL ON t.seen TO authenticated, anon;
CREATE FUNCTION t.wh_keep() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ INSERT INTO t.seen SELECT payload FROM private.webhook_event $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- ---------------------------------------------------------------- tokens: solo lectura (como el del bot) y con escritura
SELECT t.as_m('a1'); INSERT INTO t.tok VALUES ('a1', public.create_assistant_token('bot watch') ->> 'token'), ('a1w', public.create_assistant_token('a1 escritura', 90, true) ->> 'token');
SELECT t.as_m('a3'); INSERT INTO t.tok VALUES ('a3', public.create_assistant_token('a3') ->> 'token');
SELECT t.as_m('a4'); INSERT INTO t.tok VALUES ('a4', public.create_assistant_token('a4') ->> 'token');
SELECT t.as_m('a5'); INSERT INTO t.tok VALUES ('a5', public.create_assistant_token('a5') ->> 'token');
SELECT t.as_m('b1'); INSERT INTO t.tok VALUES ('b1', public.create_assistant_token('b1') ->> 'token');
SELECT t.as_postgres();
SELECT t.set_id('tid_' || k, (SELECT id FROM public.assistant_token WHERE label = l)) FROM (VALUES ('a1', 'bot watch'), ('a1w', 'a1 escritura'), ('b1', 'b1')) x(k, l);

-- ================================================================= datos: calendario de contenidos
INSERT INTO public.client (id, tenant_id, name, currency, status, owner_id, started_on)
VALUES (t.set_id('c2', gen_random_uuid()), t.id('A'), 'Cliente Dos', 'ARS', 'active', t.id('a2'), '2026-10-01'),
       (t.set_id('c_arch', gen_random_uuid()), t.id('A'), 'Cliente Archivado', 'ARS', 'active', t.id('a2'), '2026-01-01');
SELECT t.as_m('a2');
INSERT INTO public.content_item (id, client_id, title, channel, format, copy, assigned_to, publish_on, publish_time) VALUES
    (t.set_id('k_idea', gen_random_uuid()), t.id('c1'), 'Idea de reel', 'instagram', 'reel', 'Copy secreto 1', t.id('a3'), '2026-11-20', '10:00'),
    (t.set_id('k_rev', gen_random_uuid()), t.id('c1'), 'Carrusel por aprobar', 'facebook', 'carousel', 'Copy secreto 2', t.id('a3'), '2026-11-21', NULL),
    (t.set_id('k_rej', gen_random_uuid()), t.id('c1'), 'Post rechazado', 'instagram', 'post', 'Copy secreto 3', NULL, '2026-11-22', '09:00'),
    (t.set_id('k_ok', gen_random_uuid()), t.id('c2'), 'Video aprobado', 'tiktok', 'video', 'Copy secreto 4', t.id('a6'), '2026-11-23', '12:00'),
    (t.set_id('k_sch', gen_random_uuid()), t.id('c1'), 'Story programada', 'instagram', 'story', 'Copy secreto 5', t.id('a3'), '2026-11-24', '18:30'),
    (t.set_id('k_pub', gen_random_uuid()), t.id('c1'), 'Post publicado', 'instagram', 'post', 'Copy secreto 6', t.id('a3'), '2026-11-02', '10:00'),
    (t.set_id('k_nodate', gen_random_uuid()), t.id('c1'), 'Sin fecha', 'instagram', 'post', NULL, NULL, NULL, NULL),
    (t.set_id('k_dic', gen_random_uuid()), t.id('c1'), 'Diciembre', 'linkedin', 'article', NULL, NULL, '2026-12-15', NULL),
    (t.set_id('k_fin', gen_random_uuid()), t.id('c2'), 'Pieza de Dani', 'linkedin', 'post', NULL, t.id('a4'), '2026-11-25', NULL);
SELECT t.move(t.id('k_rev'), 'client_review');
SELECT t.move(t.id('k_rej'), 'changes_requested');
SELECT t.move(t.id('k_ok'), 'approved');
SELECT t.move(t.id('k_sch'), 'scheduled');
SELECT t.move(t.id('k_pub'), 'published');
SELECT t.as_postgres();
INSERT INTO public.content_item (tenant_id, client_id, title, channel, publish_on) VALUES (t.id('B'), t.id('cb1'), 'Pieza de Sur', 'instagram', '2026-11-20');

-- ================================================================= content_item.published_at
SELECT t.ok((SELECT published_at BETWEEN now() AND clock_timestamp() FROM public.content_item WHERE id = t.id('k_pub')), 'published_at: lo fija la base al publicar (ahora)');
SELECT t.eq('las que no están publicadas no tienen', (SELECT count(*)::int FROM public.content_item WHERE published_at IS NOT NULL AND tenant_id = t.id('A')), 1);
SELECT t.as_m('a2');
UPDATE public.content_item SET published_at = '2020-01-01' WHERE id = t.id('k_pub');
UPDATE public.content_item SET published_at = '2020-01-01' WHERE id = t.id('k_sch');
SELECT t.as_postgres();
SELECT t.ok((SELECT published_at > '2026-01-01' FROM public.content_item WHERE id = t.id('k_pub')), 'no se edita a mano (ni quien gestiona contenidos)');
SELECT t.eq('ni se le pone a una que no está publicada', (SELECT published_at FROM public.content_item WHERE id = t.id('k_sch')), NULL);
-- datos de ejemplo o importados que ya vienen publicados: la que traen o el horario programado (nunca en el futuro)
INSERT INTO public.content_item (id, tenant_id, client_id, title, channel, status, publish_on, publish_time) VALUES
    (t.set_id('k_old_fb', gen_random_uuid()), t.id('A'), t.id('c1'), 'Facebook viejo', 'facebook', 'published', '2026-09-15', '12:00'),
    (t.set_id('k_fut', gen_random_uuid()), t.id('A'), t.id('c2'), 'Publicado con fecha futura', 'linkedin', 'published', '2030-01-01', '12:00');
INSERT INTO public.content_item (id, tenant_id, client_id, title, channel, status, publish_on, published_at) VALUES
    (t.set_id('k_old_ig', gen_random_uuid()), t.id('A'), t.id('c1'), 'Instagram viejo', 'instagram', 'published', '2026-10-01', now() - interval '20 days'),
    (t.set_id('k_arch', gen_random_uuid()), t.id('A'), t.id('c_arch'), 'De un archivado', 'instagram', 'published', '2026-10-01', now() - interval '40 days');
UPDATE public.client SET archived_at = now() WHERE id = t.id('c_arch');
SELECT t.eq('importada ya publicada: su horario programado', (SELECT published_at FROM public.content_item WHERE id = t.id('k_old_fb')), '2026-09-15 15:00+00'::timestamptz);
SELECT t.ok((SELECT published_at <= now() FROM public.content_item WHERE id = t.id('k_fut')), 'con horario futuro: ahora (nunca en el futuro)');
-- deja de estar publicada (vuelve atrás por base): se borra
UPDATE public.content_item SET status = 'scheduled' WHERE id = t.id('k_fut');
SELECT t.eq('si deja de estar publicada, se borra', (SELECT published_at FROM public.content_item WHERE id = t.id('k_fut')), NULL);
DELETE FROM public.content_item WHERE id = t.id('k_fut');

-- ================================================================= list_content_calendar
SELECT t.as_anon();
SELECT t.eq('noviembre, por fecha programada: cada estado real → estado del calendario',
    t.cal('a1', '{"from":"2026-11-01","to":"2026-11-30"}'),
    'Post publicado:published | Idea de reel:draft | Carrusel por aprobar:pending_approval | Post rechazado:rejected | Video aprobado:approved | Story programada:scheduled | Pieza de Dani:draft');
CREATE TEMP TABLE cal AS SELECT t.c('a1', 'list_content_calendar', '{"from":"2026-11-01","to":"2026-11-30"}') AS j;
GRANT SELECT ON cal TO anon, authenticated;
SELECT t.eq('una pieza: id, cliente, red, formato, estados, fecha y hora (UTC), responsable y ruta',
    (SELECT i - ARRAY['published_at', 'approved_at'] FROM cal, jsonb_array_elements(j #> '{data,items}') i WHERE i ->> 'id' = t.id('k_sch')::text),
    jsonb_build_object('id', t.id('k_sch'), 'title', 'Story programada', 'client', jsonb_build_object('id', t.id('c1'), 'name', 'Cliente Uno'),
        'channel', 'instagram', 'format', 'story', 'status', 'scheduled', 'status_label', 'Programado', 'calendar_status', 'scheduled',
        'publish_on', '2026-11-24', 'publish_time', '18:30', 'publish_at', '2026-11-24T21:30:00.000Z',
        'responsible', jsonb_build_object('id', t.id('a3'), 'name', 'Caro Especialista'), 'path', '#/contenidos/' || t.id('k_sch')));
SELECT t.eq('aprobada: approved_at (ISO UTC)', (SELECT (i ->> 'approved_at') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$' FROM cal, jsonb_array_elements(j #> '{data,items}') i WHERE i ->> 'id' = t.id('k_sch')::text), true);
SELECT t.eq('la publicada trae la fecha real de publicación', (SELECT (i ->> 'published_at') IS NOT NULL AND (i ->> 'publish_at') = '2026-11-02T13:00:00.000Z'
    FROM cal, jsonb_array_elements(j #> '{data,items}') i WHERE i ->> 'id' = t.id('k_pub')::text), true);
SELECT t.eq('sin hora: publish_time null y publish_at a las 23:59 de la agencia', (SELECT coalesce(i ->> 'publish_time', 'null') || ' ' || (i ->> 'publish_at')
    FROM cal, jsonb_array_elements(j #> '{data,items}') i WHERE i ->> 'id' = t.id('k_rev')::text), 'null 2026-11-22T02:59:00.000Z');
SELECT t.eq('sin responsable: null', (SELECT jsonb_typeof(i -> 'responsible') FROM cal, jsonb_array_elements(j #> '{data,items}') i WHERE i ->> 'id' = t.id('k_rej')::text), 'null');
SELECT t.eq('totales, alcance y sin recorte', (SELECT concat_ws('/', j #>> '{data,total}', j #>> '{data,scope}', j #>> '{data,truncated}', j #>> '{data,from}', j #>> '{data,to}') FROM cal),
    '7/all/false/2026-11-01/2026-11-30');
SELECT t.eq('nunca copys, emails ni montos', (SELECT j::text ~* '(copy|secret|@|_cents|comentario)' FROM cal), false);
SELECT t.eq('por cliente (nombre)', t.cal('a1', '{"from":"2026-11-01","to":"2026-11-30","client":"Cliente Dos"}'), 'Video aprobado:approved | Pieza de Dani:draft');
SELECT t.eq('por red', t.cal('a1', '{"from":"2026-11-01","to":"2026-11-30","channel":"instagram"}'), 'Post publicado:published | Idea de reel:draft | Post rechazado:rejected | Story programada:scheduled');
SELECT t.eq('por estado del calendario', t.cal('a1', '{"from":"2026-11-01","to":"2026-12-31","status":"draft"}'), 'Idea de reel:draft | Pieza de Dani:draft | Diciembre:draft');
SELECT t.eq('límite: recorta y avisa', (SELECT concat_ws('/', jsonb_array_length(j #> '{data,items}'), j #>> '{data,total}', j #>> '{data,truncated}')
    FROM (SELECT t.c('a1', 'list_content_calendar', '{"from":"2026-11-01","to":"2026-11-30","limit":2}') AS j) x), '2/7/true');
SELECT t.eq('las sin fecha no aparecen; el rango es inclusive', t.cal('a1', '{"from":"2026-11-24","to":"2026-11-24"}'), 'Story programada:scheduled');
SELECT t.eq('con token de escritura, lo mismo', t.cal('a1w', '{"from":"2026-11-20","to":"2026-11-20"}'), 'Idea de reel:draft');
SELECT t.eq('la especialista (contenidos:*) ve todo', (SELECT t.c('a3', 'list_content_calendar', '{"from":"2026-11-01","to":"2026-11-30"}') #>> '{data,total}'), '7');
SELECT t.eq('sin contenidos:view (finanzas): solo lo asignado', (SELECT (j #>> '{data,scope}') || ' ' || t.cal('a4', '{"from":"2026-11-01","to":"2026-11-30"}')
    FROM (SELECT t.c('a4', 'list_content_calendar', '{"from":"2026-11-01","to":"2026-11-30"}') AS j) x), 'assigned Pieza de Dani:draft');
SELECT t.eq('otra agencia no ve nada de A', t.cal('b1', '{"from":"2026-11-01","to":"2026-11-30"}'), 'Pieza de Sur:draft');
SELECT t.eq('ni pidiendo un cliente de A por id', t.err(t.c('b1', 'list_content_calendar', jsonb_build_object('from', '2026-11-01', 'to', '2026-11-30', 'client', t.id('c1'))), 'not_found'), 'ok');
SELECT t.eq('to antes que from', t.err(t.c('a1', 'list_content_calendar', '{"from":"2026-11-30","to":"2026-11-01"}'), 'invalid_args', 'anterior'), 'ok');
SELECT t.eq('más de 366 días', t.err(t.c('a1', 'list_content_calendar', '{"from":"2026-01-01","to":"2027-06-01"}'), 'invalid_args', '366'), 'ok');
SELECT t.eq('faltan las fechas', t.err(t.c('a1', 'list_content_calendar', '{}'), 'invalid_args', 'from'), 'ok');
SELECT t.eq('estado que no existe', t.err(t.c('a1', 'list_content_calendar', '{"from":"2026-11-01","to":"2026-11-30","status":"borrador"}'), 'invalid_args'), 'ok');
SELECT t.eq('fecha imposible', t.err(t.c('a1', 'list_content_calendar', '{"from":"2026-02-30","to":"2026-03-01"}'), 'invalid_args'), 'ok');

-- ================================================================= get_last_published
CREATE TEMP TABLE lp AS SELECT t.c('a1', 'get_last_published') AS j;
GRANT SELECT ON lp TO anon, authenticated;
SELECT t.eq('última publicación por cliente y red, la más vieja primero (sin clientes archivados)',
    (SELECT string_agg((c #>> '{client,name}') || '/' || (c ->> 'channel') || '=' || (c #>> '{content,title}') || '/' || (c ->> 'published_last_30d'), ' | ' ORDER BY o)
       FROM lp, jsonb_array_elements(j #> '{data,channels}') WITH ORDINALITY z(c, o)),
    'Cliente Uno/facebook=Facebook viejo/0 | Cliente Uno/instagram=Post publicado/2');
SELECT t.eq('fecha, días desde entonces (hoy de la agencia) y ruta',
    (SELECT concat_ws(' ', c ->> 'last_published_at', c ->> 'days_since', c #>> '{content,format}', c #>> '{content,path}') FROM lp, jsonb_array_elements(j #> '{data,channels}') c WHERE c ->> 'channel' = 'facebook'),
    '2026-09-15T15:00:00.000Z 58 post #/contenidos/' || t.id('k_old_fb'));
SELECT t.eq('totales', (SELECT concat_ws('/', j #>> '{data,total}', j #>> '{data,truncated}', j #>> '{data,as_of}', j #>> '{data,scope}') FROM lp), '2/false/2026-11-12/all');
SELECT t.eq('nunca copys, emails ni montos', (SELECT j::text ~* '(copy|secret|@|_cents)' FROM lp), false);
SELECT t.eq('por red', (SELECT string_agg(c #>> '{content,title}', ',') FROM jsonb_array_elements(t.c('a1', 'get_last_published', '{"channel":"instagram"}') #> '{data,channels}') c), 'Post publicado');
SELECT t.eq('por cliente: sin publicaciones, vacío', t.c('a1', 'get_last_published', '{"client":"Cliente Dos"}') #>> '{data,total}', '0');
SELECT t.eq('límite', (SELECT (j #>> '{data,truncated}') || '/' || jsonb_array_length(j #> '{data,channels}') FROM (SELECT t.c('a1', 'get_last_published', '{"limit":1}') AS j) x), 'true/1');
SELECT t.eq('otra agencia no ve nada', t.c('b1', 'get_last_published') #>> '{data,total}', '0');
SELECT t.eq('sin contenidos:view: solo lo asignado', (SELECT (j #>> '{data,scope}') || '/' || (j #>> '{data,total}') FROM (SELECT t.c('a4', 'get_last_published') AS j) x), 'assigned/0');

-- ================================================================= list_tasks
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, priority, assigned_to, start_date, end_date) VALUES
    (t.set_id('tk_late', gen_random_uuid()), t.id('p1'), 'Informe atrasado', 'Descripción secreta 1', 'high', t.id('a3'), '2026-11-01', '2026-11-10'),
    (t.set_id('tk_next', gen_random_uuid()), t.id('p1'), 'Grilla de diciembre', 'Descripción secreta 2', 'normal', t.id('a6'), NULL, '2026-11-20'),
    (t.set_id('tk_free', gen_random_uuid()), NULL, 'Sin asignar ni fecha', NULL, 'low', NULL, NULL, NULL),
    (t.set_id('tk_done', gen_random_uuid()), t.id('p1'), 'Ya terminada', NULL, 'normal', t.id('a3'), NULL, '2026-11-01'),
    (t.set_id('tk_urg', gen_random_uuid()), t.id('p1'), 'Urgente del mismo día', NULL, 'urgent', t.id('a4'), NULL, '2026-11-20');
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk_next');
UPDATE public.task SET status = 'done' WHERE id = t.id('tk_done');
SELECT t.as_postgres();
INSERT INTO public.task (tenant_id, project_id, title, end_date) VALUES (t.id('B'), t.id('pb1'), 'Tarea de Sur', '2026-11-05');
SELECT t.as_anon();
SELECT t.eq('abiertas de todo el equipo: por vencimiento y prioridad, las sin fecha al final',
    t.tasks('a1'), 'Informe atrasado:pending:Caro Especialista | Urgente del mismo día:pending:Dani Finanzas | Grilla de diciembre:in_progress:Fede Diseño | Sin asignar ni fecha:pending:-');
CREATE TEMP TABLE tk AS SELECT t.c('a1', 'list_tasks') AS j;
GRANT SELECT ON tk TO anon, authenticated;
-- (desde 20261211000100_mcp_get_task cada tarea suma created_by, created_at y description_excerpt_text: se prueban en 52_mcp_get_task)
SELECT t.eq('una tarea: estado, prioridad, responsable, cliente, proyecto, fechas, vencida y ruta',
    (SELECT i - ARRAY['created_by', 'created_at', 'description_excerpt_text', 'ai_status'] FROM tk, jsonb_array_elements(j #> '{data,tasks}') i WHERE i ->> 'id' = t.id('tk_late')::text),
    jsonb_build_object('id', t.id('tk_late'), 'title_text', 'Informe atrasado', 'status', 'pending', 'priority', 'high',
        'assignee', jsonb_build_object('id', t.id('a3'), 'name', 'Caro Especialista'), 'client', jsonb_build_object('id', t.id('c1'), 'name', 'Cliente Uno'),
        'project', jsonb_build_object('id', t.id('p1'), 'name', 'Retainer Uno'), 'start_date', '2026-11-01', 'due_date', '2026-11-10',
        'overdue', true, 'days_overdue', 2, 'done_at', NULL, 'path', '#/tareas/' || t.id('tk_late')));
SELECT t.eq('sin cliente ni proyecto: null', (SELECT jsonb_typeof(i -> 'client') || jsonb_typeof(i -> 'project') || (i ->> 'overdue') FROM tk, jsonb_array_elements(j #> '{data,tasks}') i WHERE i ->> 'id' = t.id('tk_free')::text), 'nullnullfalse');
SELECT t.eq('totales y alcance', (SELECT concat_ws('/', j #>> '{data,total}', j #>> '{data,scope}', j #>> '{data,status}', j #>> '{data,as_of}', j #>> '{data,truncated}') FROM tk), '4/all/open/2026-11-12/false');
SELECT t.eq('nunca descripciones (fuera del extracto de 20261211000100), emails ni montos',
    (SELECT (SELECT jsonb_agg(i - 'description_excerpt_text') FROM jsonb_array_elements(j #> '{data,tasks}') i)::text ~* '(descrip|secret|@|_cents)' FROM tk), false);
SELECT t.eq('de una persona (por nombre)', t.tasks('a1', '{"assignee":"Caro"}'), 'Informe atrasado:pending:Caro Especialista');
SELECT t.eq('(por email: el email no vuelve en la respuesta)', t.tasks('a1', '{"assignee":"fede@norte.test"}'), 'Grilla de diciembre:in_progress:Fede Diseño');
SELECT t.eq('las sin asignar', t.tasks('a1', '{"assignee":"none"}'), 'Sin asignar ni fecha:pending:-');
SELECT t.eq('vencidas: due_before = hoy', t.tasks('a1', '{"due_before":"2026-11-12"}'), 'Informe atrasado:pending:Caro Especialista');
SELECT t.eq('terminadas', t.tasks('a1', '{"status":"done"}'), 'Ya terminada:done:Caro Especialista');
SELECT t.eq('todas', t.c('a1', 'list_tasks', '{"status":"all"}') #>> '{data,total}', '5');
SELECT t.eq('por cliente', t.c('a1', 'list_tasks', '{"client":"Cliente Uno","status":"all"}') #>> '{data,total}', '4');
SELECT t.eq('límite', (SELECT (j #>> '{data,truncated}') || '/' || jsonb_array_length(j #> '{data,tasks}') FROM (SELECT t.c('a1', 'list_tasks', '{"limit":1}') AS j) x), 'true/1');
SELECT t.eq('sin tareas:view (finanzas): solo las propias', (SELECT (j #>> '{data,scope}') || ' ' || t.tasks('a4') FROM (SELECT t.c('a4', 'list_tasks') AS j) x), 'own Urgente del mismo día:pending:Dani Finanzas');
SELECT t.eq('solo lectura (rol) con tareas:view: todas', t.c('a5', 'list_tasks') #>> '{data,total}', '4');
SELECT t.eq('otra agencia no ve nada de A', t.tasks('b1'), 'Tarea de Sur:pending:-');
SELECT t.eq('persona que no existe', t.err(t.c('a1', 'list_tasks', '{"assignee":"Zoe"}'), 'not_found'), 'ok');
SELECT t.eq('ni una persona de otra agencia', t.err(t.c('b1', 'list_tasks', jsonb_build_object('assignee', t.id('a3'))), 'not_found'), 'ok');
SELECT t.eq('estado inválido', t.err(t.c('a1', 'list_tasks', '{"status":"closed"}'), 'invalid_args'), 'ok');

-- ================================================================= solo lectura: las tres son de lectura y no escriben nada
SELECT t.as_postgres();
SELECT t.eq('las tres son de solo lectura en el catálogo', (SELECT string_agg((e ->> 'name') || '=' || (e ->> 'read_only'), ',' ORDER BY e ->> 'name') FROM jsonb_array_elements(public.assistant_tools()) e
    WHERE e ->> 'name' IN ('list_content_calendar', 'get_last_published', 'list_tasks')), 'get_last_published=true,list_content_calendar=true,list_tasks=true');
CREATE TEMP TABLE em AS SELECT enabled_modules FROM public.tenant_settings WHERE tenant_id = t.id('A');
UPDATE public.tenant_settings SET enabled_modules = ARRAY['home', 'clients', 'projects', 'tasks', 'content', 'team', 'agency'] WHERE tenant_id = t.id('A');
SELECT t.eq('se ofrecen aunque la agencia apague Horas', (SELECT count(*)::int FROM jsonb_array_elements(public.assistant_tools_for((SELECT token FROM t.tok WHERE k = 'a1'))) e
    WHERE e ->> 'name' IN ('list_content_calendar', 'get_last_published', 'list_tasks', 'get_hours')), 3);
SELECT t.eq('y andan', (SELECT string_agg(t.c('a1', x, CASE x WHEN 'list_content_calendar' THEN '{"from":"2026-11-01","to":"2026-11-02"}'::jsonb ELSE '{}' END) ->> 'ok', ',')
    FROM unnest(ARRAY['list_content_calendar', 'get_last_published', 'list_tasks']) x), 'true,true,true');
UPDATE public.tenant_settings SET enabled_modules = (SELECT enabled_modules FROM em) WHERE tenant_id = t.id('A');
SELECT t.eq('todo quedó auditado', (SELECT count(*) FILTER (WHERE tool = 'list_content_calendar') || '/' || count(*) FILTER (WHERE tool = 'get_last_published') || '/' || count(*) FILTER (WHERE tool = 'list_tasks')
    FROM public.ai_audit WHERE tenant_id = t.id('A')), '17/6/16');
SELECT t.as_anon();
SELECT t.fails($$SELECT assistant.t_list_tasks('{}')$$, 'permission denied', 'anon no ejecuta una herramienta directamente');
SELECT t.fails($$SELECT assistant.rate_check(NULL::public.assistant_token)$$, 'permission denied', 'ni mira los límites');
SELECT t.as_postgres();

-- ================================================================= límites de uso del token de lectura
DELETE FROM public.ai_audit;
SELECT t.eq('los topes', assistant.rate_limits(), '{"read_token_per_hour": 5000, "write_token_per_hour": 5000, "writes_per_hour": 1000, "tenant_per_day": 50000}'::jsonb);  -- 20261209000100_mcp_limits
SELECT t.as_anon();
-- una ráfaga de lecturas seguidas (antes se cortaba a las pocas): 40 sin un solo rechazo
SELECT t.eq('ráfaga de 40 lecturas seguidas con el token de solo lectura: ninguna se corta',
    (SELECT count(*) FILTER (WHERE (t.c('a1', (ARRAY['list_content_calendar', 'get_last_published', 'list_tasks', 'list_alerts'])[1 + g % 4],
                                         CASE g % 4 WHEN 0 THEN '{"from":"2026-11-01","to":"2026-11-30"}'::jsonb ELSE '{}'::jsonb END) ->> 'ok')::boolean)::int
       FROM generate_series(1, 40) g), 40);
SELECT t.as_postgres();
INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, ok, created_at)
SELECT t.id('A'), t.id('a1'), t.id('tid_a1'), 'list_tasks', true, now() - interval '30 minutes' FROM generate_series(1, 650);
SELECT t.as_anon();
SELECT t.eq('pasadas las 600 de antes, el token de solo lectura sigue', t.c('a1', 'list_tasks') ->> 'ok', 'true');
SELECT t.as_postgres();
INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, ok, created_at)
SELECT t.id('A'), t.id('a1'), t.id('tid_a1'), 'list_tasks', true, now() - interval '30 minutes' FROM generate_series(1, 5000 - 691);
SELECT t.eq('(5000 en la última hora)', (SELECT count(*)::int FROM public.ai_audit WHERE token_id = t.id('tid_a1') AND error_code IS DISTINCT FROM 'rate_limited'), 5000);
SELECT t.as_anon();
SELECT t.eq('la 5001: rate_limited, con el tope y cuándo se libera (las más viejas tienen 30 min)', t.c('a1', 'list_tasks') #>> '{error,message}',
    'Demasiadas consultas seguidas: este token admite 5000 por hora. Probá de nuevo en 30 minutos.');
SELECT t.as_postgres();
SELECT t.eq('las de las conexiones usan el mismo límite', public.assistant_external_begin((SELECT token FROM t.tok WHERE k = 'a1'), 'x__y', '{}') #>> '{error,message}',
    'Demasiadas consultas seguidas: este token admite 5000 por hora. Probá de nuevo en 30 minutos.');
UPDATE public.ai_audit SET created_at = now() - interval '61 minutes' WHERE token_id = t.id('tid_a1') AND tool = 'list_tasks' AND created_at < now() - interval '29 minutes';
SELECT t.eq('cuando se liberan, la conexión responde lo de siempre (no hay límite)', public.assistant_external_begin((SELECT token FROM t.tok WHERE k = 'a1'), 'x__y', '{}') #>> '{error,code}', 'unknown_tool');
SELECT t.as_anon();
SELECT t.eq('y el token vuelve a andar', t.c('a1', 'list_tasks') ->> 'ok', 'true');
SELECT t.eq('más cupo no abre escrituras: el token de solo lectura sigue sin escribir', t.err(t.c('a1', 'create_task', '{"title":"No"}'), 'write_not_allowed'), 'ok');
SELECT t.as_postgres();
SELECT t.eq('(y no se creó nada)', (SELECT count(*)::int FROM public.task WHERE title = 'No'), 0);

-- un token con escritura lee igual que uno de solo lectura (5000 por hora) y escribe hasta 1000 por hora (20261209000100_mcp_limits)
INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, ok, created_at)
SELECT t.id('A'), t.id('a1'), t.id('tid_a1w'), 'list_tasks', true, now() - interval '10 minutes' FROM generate_series(1, 4999);
SELECT t.as_anon();
SELECT t.eq('token con escritura: la 5000 pasa (antes se cortaba en la 121)', t.c('a1w', 'list_tasks') ->> 'ok', 'true');
SELECT t.eq('la 121 no', t.c('a1w', 'list_tasks') #>> '{error,message}', 'Demasiadas consultas seguidas: este token admite 5000 por hora. Probá de nuevo en 50 minutos.');
SELECT t.as_postgres();
DELETE FROM public.ai_audit WHERE token_id = t.id('tid_a1w');
INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, ok) SELECT t.id('A'), t.id('a1'), t.id('tid_a1w'), 'create_task', true FROM generate_series(1, 1000);
SELECT t.as_anon();
SELECT t.eq('1000 escrituras por hora, con el tope en el mensaje', t.err(t.c('a1w', 'create_task', '{"title":"Una más"}'), 'rate_limited', 'máximo 1000 por hora'), 'ok');
SELECT t.eq('pero puede seguir leyendo', t.c('a1w', 'list_tasks') ->> 'ok', 'true');

-- la agencia: 50000 por día
SELECT t.as_postgres();
INSERT INTO public.ai_audit (tenant_id, member_id, tool, ok, created_at) SELECT t.id('A'), t.id('a2'), 'list_alerts', true, now() - interval '23 hours' FROM generate_series(1, 49990);
SELECT t.as_anon();
SELECT t.eq('50000 por día por agencia', t.c('a3', 'list_tasks') #>> '{error,message}', 'La agencia llegó al máximo de 50000 consultas por día. Probá de nuevo en 60 minutos.');
SELECT t.eq('B no se ve afectada', t.c('b1', 'list_tasks') ->> 'ok', 'true');

-- ================================================================= webhooks: content.rescheduled y el payload alineado con list_content_calendar
SELECT t.as_postgres();
DELETE FROM public.ai_audit;
SELECT t.wh_clear();
SELECT t.as_m('a2');
INSERT INTO public.content_item (id, client_id, title, channel, format, copy, assigned_to, publish_on, publish_time)
VALUES (t.set_id('w1', gen_random_uuid()), t.id('c2'), 'Reel con webhook', 'instagram', 'reel', 'Copy secreto del reel', t.id('a6'), '2026-12-01', '10:00');
SELECT t.move(t.id('w1'), 'changes_requested');
SELECT t.eq('cambios pedidos: content.status_changed con calendar_status rejected',
    (SELECT concat_ws(' ', p ->> 'status', p #>> '{detail,calendar_status}', p #>> '{detail,status_label}') FROM t.whp($$event_type = 'content.status_changed' AND payload ->> 'status' = 'changes_requested'$$) p),
    'changes_requested rejected Cambios pedidos');
SELECT t.wh_keep(); SELECT t.wh_clear();
SELECT public.set_content_status(t.id('w1'), 'client_review');
SELECT public.set_content_status(t.id('w1'), 'approved');
SELECT t.eq('por aprobar y aprobada', t.sval($$SELECT string_agg((payload ->> 'status') || '=' || (payload #>> '{detail,calendar_status}'), ',' ORDER BY payload ->> 'status') FROM private.webhook_event$$),
    'approved=approved,client_review=pending_approval');
SELECT t.wh_keep(); SELECT t.wh_clear();
SELECT public.set_content_status(t.id('w1'), 'scheduled');
SELECT t.eq('programar: content.scheduled (sin previous_publish_at)',
    (SELECT concat_ws(' ', p #>> '{detail,calendar_status}', p #>> '{dates,publish_at}', coalesce(p #>> '{dates,previous_publish_at}', 'sin-anterior')) FROM t.whp($$event_type = 'content.scheduled'$$) p),
    'scheduled 2026-12-01T13:00:00.000Z sin-anterior');
SELECT t.wh_keep(); SELECT t.wh_clear();
UPDATE public.content_item SET publish_on = '2026-12-02', publish_time = '11:15' WHERE id = t.id('w1');
SELECT t.eq('reprogramar: content.rescheduled con la fecha nueva y la anterior; ningún content.scheduled',
    (SELECT concat_ws(' ', p ->> 'event_type', p ->> 'status', p #>> '{detail,calendar_status}', p #>> '{dates,publish_at}', p #>> '{dates,previous_publish_at}') FROM t.whp($$event_type = 'content.rescheduled'$$) p)
        || ' ' || t.wh_n($$event_type = 'content.scheduled'$$),
    'content.rescheduled scheduled scheduled 2026-12-02T14:15:00.000Z 2026-12-01T13:00:00.000Z 0');
SELECT t.as_anon();
-- mismos nombres y valores en el webhook y en list_content_calendar
CREATE TEMP TABLE al AS SELECT
    (SELECT i FROM jsonb_array_elements(t.c('a1', 'list_content_calendar', '{"from":"2026-12-02","to":"2026-12-02"}') #> '{data,items}') i) AS item,
    t.whp($$event_type = 'content.rescheduled'$$) AS p;
GRANT SELECT ON al TO anon, authenticated;
SELECT t.eq('alineado con list_content_calendar: id, título, cliente, red, formato, estados, fecha, responsable y ruta',
    (SELECT jsonb_build_object('id', p ->> 'entity_id', 'title', p #>> '{entity,name}', 'client', p -> 'client', 'channel', p #>> '{detail,channel}', 'format', p #>> '{detail,format}',
         'status', p ->> 'status', 'status_label', p #>> '{detail,status_label}', 'calendar_status', p #>> '{detail,calendar_status}', 'publish_at', p #>> '{dates,publish_at}',
         'approved_at', p #>> '{dates,approved_at}', 'responsible', p -> 'responsible', 'path', p ->> 'path') FROM al),
    (SELECT item - ARRAY['publish_on', 'publish_time', 'published_at'] FROM al));
SELECT t.as_m('a2');
SELECT t.wh_keep(); SELECT t.wh_clear();
UPDATE public.content_item SET title = 'Reel con webhook v2', copy = 'Otro copy secreto' WHERE id = t.id('w1');
SELECT t.eq('cambiar título o copy de una programada: no avisa', t.wh_n(), 0);
SELECT public.set_content_status(t.id('w1'), 'published');
SELECT t.as_anon();
SELECT t.eq('post.published: dates.published_at = published_at de list_content_calendar',
    (SELECT (p #>> '{dates,published_at}') || ' ' || (p #>> '{detail,calendar_status}') FROM t.whp($$event_type = 'post.published'$$) p),
    (SELECT (i ->> 'published_at') || ' published' FROM jsonb_array_elements(t.c('a1', 'list_content_calendar', '{"from":"2026-12-02","to":"2026-12-02"}') #> '{data,items}') i));
SELECT t.as_m('a2');
SELECT t.wh_keep(); SELECT t.wh_clear();
-- borrar una programada: content.unscheduled, sin estado
INSERT INTO public.content_item (id, client_id, title, publish_on) VALUES (t.set_id('w2', gen_random_uuid()), t.id('c2'), 'Programada que se borra', '2026-12-10');
SELECT t.move(t.id('w2'), 'scheduled');
SELECT t.wh_keep(); SELECT t.wh_clear();
DELETE FROM public.content_item WHERE id = t.id('w2');
SELECT t.eq('borrar una programada: content.unscheduled (deleted), sin estado ni calendar_status',
    (SELECT concat_ws(' ', p #>> '{detail,reason}', coalesce(p ->> 'status', 'null'), coalesce(p #>> '{detail,calendar_status}', 'null')) FROM t.whp($$event_type = 'content.unscheduled'$$) p),
    'deleted null null');
SELECT t.wh_keep(); SELECT t.wh_clear();
-- posteo programado que no se publicó: también trae calendar_status
SELECT t.as_postgres();
SELECT public.webhook_enqueue_due('2026-11-25 12:00+00');
SELECT t.eq('content.publish_missed: calendar_status scheduled', (SELECT string_agg((payload #>> '{entity,name}') || ':' || (payload #>> '{detail,calendar_status}'), ',') FROM private.webhook_event WHERE event_type = 'content.publish_missed'),
    'Story programada:scheduled');
SELECT t.wh_keep();
SELECT t.eq('privacidad: ningún payload lleva copys, comentarios, emails ni montos',
    (SELECT count(*)::int FROM t.seen WHERE payload::text ~* '(description|"copy"|"notes?"|@|_cents|secret|comentario)'), 0);
SELECT t.ok((SELECT count(*) FROM t.seen) >= 8, '(se revisaron todos los payloads de la prueba)');
SELECT t.eq('ninguna función de webhooks se puede llamar desde la API (tampoco las anteriores)',
    (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'private' AND (p.proname LIKE 'webhook%' OR p.proname LIKE '%pre_watch')
        AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE'))), 0);
SELECT t.eq('las compuertas anteriores tampoco', (SELECT string_agg(r || ':' || has_function_privilege(r, f, 'EXECUTE'), ',' ORDER BY f, r)
    FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['assistant.gate_begin_pre_watch(text, text, jsonb)', 'assistant.external_begin_pre_watch(text, text, jsonb)']) f),
    'anon:false,authenticated:false,anon:false,authenticated:false');
SELECT t.eq('la compuerta nueva sí (assistant_call corre como quien llama)', has_function_privilege('anon', 'assistant.gate_begin(text, text, jsonb)', 'EXECUTE'), true);

ROLLBACK;
