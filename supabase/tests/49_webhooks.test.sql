-- Webhooks salientes hacia «Growthfy Watch» (20261207000100_webhooks): qué eventos salen, con qué datos (y cuáles nunca), sin avisar los datos
-- de ejemplo ni los importados, una sola vez lo vencido, errores agrupados, silencio por transacción, un error del emisor no corta la escritura,
-- permisos y la tabla de reintentos de webhook_mark. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

-- task.created es diferido (corre al confirmar): en la prueba se dispara a mano con SET CONSTRAINTS … IMMEDIATE.
CREATE FUNCTION t.flush() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    SET CONSTRAINTS public.zz_task_created_webhook IMMEDIATE;
    SET CONSTRAINTS public.zz_task_created_webhook DEFERRED;
END $$;
-- se guarda lo que se borra para revisar la privacidad de TODOS los payloads al final
CREATE TABLE t.seen (payload jsonb NOT NULL);
CREATE FUNCTION t.wh_clear() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
    INSERT INTO t.seen SELECT payload FROM private.webhook_event; DELETE FROM private.webhook_event;
$$;
CREATE FUNCTION t.wh_n(p_where text DEFAULT 'true') RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r int; BEGIN EXECUTE 'SELECT count(*)::int FROM private.webhook_event WHERE ' || p_where INTO r; RETURN r; END $$;
-- «tipo|nombre» de los eventos que cumplen p_where, en orden
CREATE FUNCTION t.wh(p_where text DEFAULT 'true') RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r text;
BEGIN
    EXECUTE 'SELECT coalesce(string_agg(event_type || ''|'' || coalesce(payload #>> ''{entity,name}'', ''''), '','' ORDER BY event_type, payload #>> ''{entity,name}''), '''')
               FROM private.webhook_event WHERE ' || p_where INTO r;
    RETURN r;
END $$;
-- payload del único evento que cumple p_where
CREATE FUNCTION t.whp(p_where text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r jsonb; n int;
BEGIN
    EXECUTE 'SELECT count(*)::int, max(payload::text)::jsonb FROM private.webhook_event WHERE ' || p_where INTO n, r;
    IF n <> 1 THEN RAISE EXCEPTION 'esperaba un evento con %, hay %', p_where, n; END IF;
    RETURN r;
END $$;
-- un intento: lo deja listo, lo reclama y marca el resultado
CREATE FUNCTION t.wh_try(p_id uuid, p_ok boolean, p_code int, p_err text DEFAULT NULL) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    UPDATE private.webhook_event SET next_attempt_at = now() - interval '1 second' WHERE id = p_id;
    PERFORM public.webhook_claim(10, ARRAY[p_id]);
    RETURN public.webhook_mark(p_id, p_ok, p_code, p_err);
END $$;
-- lleva una pieza hasta «Programado» con las transiciones válidas
CREATE FUNCTION t.to_scheduled(p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM public.set_content_status(p_id, 'in_progress');
    PERFORM public.set_content_status(p_id, 'internal_review');
    PERFORM public.set_content_status(p_id, 'client_review');
    PERFORM public.set_content_status(p_id, 'approved');
    PERFORM public.set_content_status(p_id, 'scheduled');
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon;

-- ================================================================= tareas
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, assigned_to, start_date, end_date)
VALUES (t.set_id('tk1', gen_random_uuid()), t.id('p1'), 'Grilla diciembre', 'Descripción secreta de la tarea', t.id('a3'), '2026-11-10', '2026-11-22');
SELECT t.eq('task.created espera a que se confirme la transacción', t.wh_n(), 0);
SELECT t.flush();
SELECT t.eq('al confirmar: task.created', t.wh(), 'task.created|Grilla diciembre');
SELECT t.eq('con agencia, cliente, responsable, quién la creó, estado, fechas y ruta',
    (SELECT concat_ws(' / ', p #>> '{tenant,name}', p #>> '{client,name}', p #>> '{responsible,name}', p #>> '{actor,name}', p ->> 'status',
                      p #>> '{dates,start_date}', p #>> '{dates,due_date}', p ->> 'path', p #>> '{entity,type}', (p ->> 'entity_id') = t.id('tk1')::text,
                      p ->> 'version', (p ->> 'id') = t.sval('SELECT id::text FROM private.webhook_event'))
       FROM t.whp($$event_type = 'task.created'$$) p),
    'Agencia Norte / Cliente Uno / Caro Especialista / Beto Account / pending / 2026-11-10 / 2026-11-22 / #/tareas/' || t.id('tk1') || ' / task / t / 1 / t');
SELECT t.ok((t.whp($$event_type = 'task.created'$$) ->> 'occurred_at') ~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$', 'occurred_at en ISO UTC con milisegundos');

-- datos de ejemplo: ni sus tareas ni una tarea registrada en sample_record en la misma transacción
SELECT t.as_m('a1');
SELECT public.load_sample_data();
SELECT t.as_postgres();
INSERT INTO public.task (id, tenant_id, project_id, title) VALUES (t.set_id('tk_seed', gen_random_uuid()), t.id('A'), t.id('p1'), 'Tarea sembrada a mano');
INSERT INTO public.sample_record (tenant_id, table_name, row_id, position) VALUES (t.id('A'), 'task', t.id('tk_seed'), 999);
SELECT t.flush();
SELECT t.eq('las tareas de load_sample_data() y las registradas como ejemplo no dan task.created', t.wh($$event_type = 'task.created'$$), 'task.created|Grilla diciembre');

-- una tarea que se borra antes de confirmar no avisa
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title) VALUES (t.set_id('tk_tmp', gen_random_uuid()), t.id('p1'), 'Tarea efímera');
DELETE FROM public.task WHERE id = t.id('tk_tmp');
SELECT t.flush();
SELECT t.eq('borrada antes de confirmar: no avisa', t.wh_n($$payload #>> '{entity,name}' = 'Tarea efímera'$$), 0);

-- create_task del asistente sí avisa (es una acción real)
SELECT t.as_postgres();
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated;
SELECT t.as_m('a2');
INSERT INTO t.tok VALUES ('a2', public.create_assistant_token('a2 webhooks', 90, true) ->> 'token');
SELECT t.as_anon();
SELECT t.eq('create_task del asistente: ok',
    public.assistant_call((SELECT token FROM t.tok WHERE k = 'a2'), 'create_task', '{"title":"Tarea desde la IA","assignee":"Caro"}') ->> 'ok', 'true');
SELECT t.flush();
SELECT t.eq('create_task del asistente da task.created', t.wh_n($$event_type = 'task.created' AND payload #>> '{entity,name}' = 'Tarea desde la IA'$$), 1);

-- ================================================================= cambios de tarea
SELECT t.wh_clear();
SELECT t.as_m('a2');
UPDATE public.task SET title = 'Grilla de diciembre', priority = 'high', position = 7, description = 'Otra descripción secreta' WHERE id = t.id('tk1');
SELECT t.eq('título, prioridad, orden o descripción: no avisa', t.wh_n(), 0);
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk1');
SELECT t.eq('cambio de estado: task.updated con from/to',
    (t.whp($$event_type = 'task.updated'$$) -> 'detail')::text, '{"changes": {"status": {"to": "in_progress", "from": "pending"}}}');
SELECT t.wh_clear();
UPDATE public.task SET assigned_to = t.id('a6'), end_date = '2026-11-25' WHERE id = t.id('tk1');
SELECT t.eq('responsable y vencimiento: id y nombre de quien estaba y de quien queda',
    (SELECT concat_ws(' / ', p #>> '{detail,changes,assigned_to,from,name}', p #>> '{detail,changes,assigned_to,to,name}',
                      (p #>> '{detail,changes,assigned_to,to,id}') = t.id('a6')::text, p #>> '{detail,changes,due_date,from}', p #>> '{detail,changes,due_date,to}',
                      p #>> '{responsible,name}', p #>> '{entity,name}', p ? 'description')
       FROM t.whp($$event_type = 'task.updated'$$) p),
    'Caro Especialista / Fede Diseño / t / 2026-11-22 / 2026-11-25 / Fede Diseño / Grilla de diciembre / f');
SELECT t.wh_clear();
UPDATE public.task SET status = 'done' WHERE id = t.id('tk1');
SELECT t.ok((t.whp($$event_type = 'task.updated'$$) #>> '{dates,done_at}') IS NOT NULL, 'al terminarla, dates.done_at');
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk1');

-- las tareas de ejemplo tampoco avisan sus cambios
SELECT t.wh_clear();
SELECT t.as_m('a1');
UPDATE public.task SET status = 'review', end_date = '2026-11-10'
 WHERE id IN (SELECT row_id FROM public.sample_record WHERE table_name = 'task') AND status <> 'done' AND start_date <= '2026-11-10';
UPDATE public.task SET status = 'review' WHERE id IN (SELECT row_id FROM public.sample_record WHERE table_name = 'task') AND status = 'pending';
SELECT t.eq('cambios en tareas de ejemplo: no avisan', t.wh_n(), 0);

-- ================================================================= vencidas (una sola vez)
SELECT t.as_postgres();
SELECT t.wh_clear();
UPDATE public.task SET end_date = '2026-11-10' WHERE id = t.id('tk1');
SELECT t.wh_clear();
SELECT public.webhook_enqueue_due();
SELECT public.webhook_enqueue_due();
SELECT t.eq('webhook_enqueue_due() dos veces: un solo task.overdue (las de ejemplo vencidas no avisan)', t.wh($$event_type = 'task.overdue'$$), 'task.overdue|Grilla de diciembre');
SELECT t.eq('días de atraso en la zona de la agencia', t.whp($$event_type = 'task.overdue'$$) #>> '{detail,days_overdue}', '2');
UPDATE public.task SET end_date = '2026-11-30' WHERE id = t.id('tk1');
UPDATE public.task SET end_date = '2026-11-11' WHERE id = t.id('tk1');
SELECT public.webhook_enqueue_due();
SELECT t.eq('cambia la fecha y vuelve a vencer: sigue siendo uno solo', t.wh_n($$event_type = 'task.overdue'$$), 1);
UPDATE public.task SET status = 'done' WHERE id = t.id('tk1');
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk1');
SELECT public.webhook_enqueue_due();
SELECT t.eq('terminarla y reabrirla tampoco repite el aviso', t.wh_n($$event_type = 'task.overdue'$$), 1);
SELECT t.wh_clear();
SELECT public.webhook_enqueue_due();
SELECT t.eq('ni aunque el evento ya se haya purgado (webhook_once)', t.wh_n($$event_type = 'task.overdue'$$), 0);

-- lo ya vencido cuando se aplica la migración (la siembra) no avisa
INSERT INTO public.task (id, tenant_id, project_id, title, end_date) VALUES (t.set_id('tk_old', gen_random_uuid()), t.id('A'), t.id('p1'), 'Atrasada de antes', '2026-10-01');
SELECT private.webhook_due(now(), false);
SELECT public.webhook_enqueue_due();
SELECT t.eq('lo sembrado al migrar no avisa', t.wh_n($$event_type = 'task.overdue'$$), 0);
SELECT t.eq('la siembra queda en webhook_once', t.sval($$SELECT count(*) FROM private.webhook_once WHERE dedupe_key = 'task.overdue:$$ || t.id('tk_old') || $$'$$), '1');

-- ================================================================= contenidos
SELECT t.wh_clear();
SELECT t.as_m('a2');
INSERT INTO public.content_item (id, client_id, title, channel, format, copy, assigned_to, publish_on, publish_time)
VALUES (t.set_id('ci1', gen_random_uuid()), t.id('c1'), 'Reel de diciembre', 'instagram', 'reel', 'Copy secreto del reel', t.id('a3'), '2026-12-01', '10:00');
SELECT public.set_content_status(t.id('ci1'), 'in_progress');
SELECT public.set_content_status(t.id('ci1'), 'internal_review');
SELECT t.eq('idea → en producción → revisión interna: no avisa', t.wh_n(), 0);
SELECT public.set_content_status(t.id('ci1'), 'client_review');
SELECT public.set_content_status(t.id('ci1'), 'changes_requested', 'Cambiar la foto (comentario secreto)');
SELECT public.set_content_status(t.id('ci1'), 'client_review');
SELECT public.set_content_status(t.id('ci1'), 'approved');
SELECT t.eq('esperando al cliente, cambios pedidos y aprobado: content.status_changed', t.wh_n($$event_type = 'content.status_changed'$$), 4);
SELECT t.eq('con estado de origen y destino y su etiqueta, canal y formato',
    (SELECT concat_ws(' / ', p #>> '{detail,changes,status,from}', p #>> '{detail,changes,status,to}', p #>> '{detail,changes,status,from_label}',
                      p #>> '{detail,changes,status,to_label}', p #>> '{detail,channel}', p #>> '{detail,format}', p #>> '{responsible,name}', p ->> 'path')
       FROM t.whp($$event_type = 'content.status_changed' AND payload ->> 'status' = 'changes_requested'$$) p),
    'client_review / changes_requested / Esperando al cliente / Cambios pedidos / instagram / reel / Caro Especialista / #/contenidos/' || t.id('ci1'));
SELECT t.ok((t.whp($$event_type = 'content.status_changed' AND payload ->> 'status' = 'approved'$$) #>> '{dates,approved_at}') IS NOT NULL, 'aprobado: dates.approved_at');

SELECT t.wh_clear();
SELECT public.set_content_status(t.id('ci1'), 'scheduled');
SELECT t.eq('programado: content.scheduled con publish_at en la zona de la agencia',
    (SELECT (p #>> '{dates,publish_at}') || ' ' || (p ->> 'status') FROM t.whp($$event_type = 'content.scheduled'$$) p), '2026-12-01T13:00:00.000Z scheduled');
SELECT t.wh_clear();
SELECT public.set_content_status(t.id('ci1'), 'approved');
SELECT t.eq('scheduled → approved: content.unscheduled (no content.status_changed)', t.wh(), 'content.unscheduled|Reel de diciembre');
SELECT t.eq('motivo unscheduled', t.whp('true') #>> '{detail,reason}', 'unscheduled');
SELECT public.set_content_status(t.id('ci1'), 'scheduled');
SELECT t.wh_clear();
UPDATE public.content_item SET publish_on = '2026-12-03', publish_time = '18:30' WHERE id = t.id('ci1');
-- (desde 20261208000100_mcp_watch_reads la reprogramación es content.rescheduled; antes era content.scheduled con previous_publish_at)
SELECT t.eq('reprogramar: content.rescheduled con previous_publish_at (y ningún content.scheduled)',
    (SELECT (p #>> '{dates,publish_at}') || ' ← ' || (p #>> '{dates,previous_publish_at}') FROM t.whp($$event_type = 'content.rescheduled'$$) p) || ' ' || t.wh_n($$event_type = 'content.scheduled'$$),
    '2026-12-03T21:30:00.000Z ← 2026-12-01T13:00:00.000Z 0');
SELECT t.wh_clear();
UPDATE public.content_item SET copy = 'Otro copy secreto', title = 'Reel de diciembre v2' WHERE id = t.id('ci1');
SELECT t.eq('editar el texto o el título de una programada: no avisa', t.wh_n(), 0);
SELECT public.set_content_status(t.id('ci1'), 'published');
SELECT t.eq('publicado: post.published', t.wh(), 'post.published|Reel de diciembre v2');

-- borrar una pieza programada
INSERT INTO public.content_item (id, client_id, title) VALUES (t.set_id('ci2', gen_random_uuid()), t.id('c1'), 'Carrusel borrado');
SELECT t.to_scheduled(t.id('ci2'));
SELECT t.wh_clear();
DELETE FROM public.content_item WHERE id = t.id('ci2');
SELECT t.eq('borrar una programada: content.unscheduled con motivo deleted',
    (SELECT (p #>> '{entity,name}') || ' ' || (p #>> '{detail,reason}') || ' ' || coalesce(p ->> 'status', 'null') FROM t.whp($$event_type = 'content.unscheduled'$$) p),
    'Carrusel borrado deleted null');

-- posteo programado que no se publicó (1 h después de su horario)
INSERT INTO public.content_item (id, client_id, title, publish_on, publish_time)
VALUES (t.set_id('ci3', gen_random_uuid()), t.id('c1'), 'Post atrasado', ((now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '1 day')::date, '10:00'),
       (t.set_id('ci4', gen_random_uuid()), t.id('c1'), 'Post de mañana', ((now() AT TIME ZONE 'America/Argentina/Buenos_Aires') + interval '1 day')::date, '10:00');
SELECT t.to_scheduled(t.id('ci3'));
SELECT t.to_scheduled(t.id('ci4'));
SELECT t.as_postgres();
SELECT t.wh_clear();
SELECT public.webhook_enqueue_due();
SELECT public.webhook_enqueue_due();
SELECT t.eq('sigue programado 1 h después: un solo content.publish_missed (el de mañana no)', t.wh(), 'content.publish_missed|Post atrasado');
SELECT t.eq('a la hora justa todavía no', (public.webhook_enqueue_due(private.webhook_local_ts(t.id('A'), ((now() AT TIME ZONE 'America/Argentina/Buenos_Aires') + interval '1 day')::date, '10:59')) ->> 'publish_missed'), '0');
SELECT t.eq('pasada la hora, sí', (public.webhook_enqueue_due(private.webhook_local_ts(t.id('A'), ((now() AT TIME ZONE 'America/Argentina/Buenos_Aires') + interval '1 day')::date, '11:01')) ->> 'publish_missed'), '1');

-- ================================================================= facturas
SELECT t.wh_clear();
SELECT t.as_m('a4');
INSERT INTO public.invoice (id, client_id, currency, tax_pct, issue_date, due_date, notes)
VALUES (t.set_id('inv1', gen_random_uuid()), t.id('c1'), 'ARS', 21, '2026-10-20', '2026-11-01', 'Nota secreta');
INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents) VALUES (t.id('inv1'), 'Fee de octubre', 1, 10000000);
SELECT public.issue_invoice(t.id('inv1'));
-- importada que ya venía vencida
SELECT t.set_id('bi', public.import_begin('invoices', 'facturas.csv'));
SELECT public.import_rows(t.id('bi'), 'invoice', format($$[
    {"_line": 2, "client_id": "%s", "external_number": "X-0001", "currency": "ARS", "issue_date": "2026-09-05", "due_date": "2026-09-20", "tax_pct": 21,
     "lines": [{"description": "Fee septiembre", "quantity": 1, "unit_cents": 45000000}], "paid_cents": 10000000, "paid_on": "2026-09-10"}]$$, t.id('c1'))::jsonb);
SELECT t.as_postgres();
SELECT public.webhook_enqueue_due();
SELECT t.eq('emitida, vencida y con saldo: invoice.overdue (la importada ya vencida no)', t.wh(), 'invoice.overdue|Factura 1');
SELECT t.eq('responsable = dueño del cliente; número, días de atraso, fechas y ruta',
    (SELECT concat_ws(' / ', p #>> '{responsible,name}', p #>> '{client,name}', p #>> '{detail,number}', p #>> '{detail,days_overdue}', p #>> '{dates,issue_date}',
                      p #>> '{dates,due_date}', p ->> 'status', p ->> 'path')
       FROM t.whp($$event_type = 'invoice.overdue'$$) p),
    'Beto Account / Cliente Uno / 1 / 11 / 2026-10-20 / 2026-11-01 / issued / #/facturacion/' || t.id('inv1'));
SELECT t.eq('sin montos', t.wh_n($$payload::text ~ '_cents|10000000|12100000'$$), 0);
SELECT public.webhook_enqueue_due();
SELECT t.eq('una vez por factura', t.wh_n($$event_type = 'invoice.overdue'$$), 1);

-- ================================================================= system.error
SELECT t.wh_clear();
SELECT t.as_m('a3');
SELECT public.log_client_event('error', 'tareas', 'Falló algo con ana@norte.test', '#/tareas');
SELECT public.log_client_event('error', 'tareas', 'Volvió a fallar', '#/tareas');
SELECT public.log_client_event('warn', 'tareas', 'Solo un aviso', '#/tareas');
SELECT public.log_client_event('error', 'clientes', 'Otro origen', '#/clientes');
SELECT t.eq('app_log: uno por source cada 10 minutos (los warn no)', t.wh(), 'system.error|app_log,system.error|app_log');
SELECT t.eq('dos errores iguales en 10 minutos: count = 2, sin el texto, a la consola',
    (SELECT concat_ws(' / ', p #>> '{detail,origin}', p #>> '{detail,source}', p #>> '{detail,page}', p #>> '{detail,count}', p ->> 'path', p #>> '{tenant,name}', p ->> 'status')
       FROM t.whp($$event_type = 'system.error' AND payload #>> '{detail,source}' = 'tareas'$$) p),
    'app_log / tareas / #/tareas / 2 / #/dev / Agencia Norte / error');

SELECT t.as_m('a1');
SELECT public.send_test_notification();
SELECT t.as_postgres();
UPDATE public.notify_outbox SET attempts = 3 WHERE kind = 'test';
SELECT public.notify_mark(id, 'failed', 'Resend 500: algo con ana@norte.test') FROM public.notify_outbox WHERE kind = 'test';
SELECT t.eq('notify_mark final failed: system.error de notify con tipo y canal',
    (SELECT concat_ws(' / ', p #>> '{detail,origin}', p #>> '{detail,kind}', p #>> '{detail,channel}', p ->> 'path') FROM t.whp($$payload #>> '{detail,origin}' = 'notify'$$) p),
    'notify / test / email / #/dev');

INSERT INTO public.arca_document (id, tenant_id, invoice_id, kind, status, environment, provider, message)
VALUES (t.set_id('ad1', gen_random_uuid()), t.id('A'), t.id('inv1'), 'invoice', 'pending', 'homologacion', 'wsfe', NULL);
SELECT t.eq('arca pendiente: nada', t.wh_n($$payload #>> '{detail,origin}' = 'arca'$$), 0);
UPDATE public.arca_document SET status = 'error', message = 'Error secreto de ARCA' WHERE id = t.id('ad1');
UPDATE public.arca_document SET status = 'error', attempts = 2 WHERE id = t.id('ad1');
SELECT t.eq('arca_document en error: system.error con el cliente y la ruta a la factura',
    (SELECT concat_ws(' / ', p #>> '{detail,origin}', p #>> '{detail,provider}', p #>> '{detail,kind}', p #>> '{client,name}', p ->> 'path', p #>> '{detail,count}')
       FROM t.whp($$payload #>> '{detail,origin}' = 'arca'$$) p),
    'arca / wsfe / invoice / Cliente Uno / #/facturacion/' || t.id('inv1') || ' / 1');

INSERT INTO public.connection (id, tenant_id, provider, name) VALUES (t.set_id('cn1', gen_random_uuid()), t.id('A'), 'search_console', 'Search Console');
UPDATE public.connection SET last_sync_ok = true WHERE id = t.id('cn1');
SELECT t.eq('sincronización ok: nada', t.wh_n($$payload #>> '{detail,origin}' = 'connection'$$), 0);
UPDATE public.connection SET last_sync_ok = false, last_sync_message = 'Token secreto vencido' WHERE id = t.id('cn1');
UPDATE public.connection SET last_sync_ok = false WHERE id = t.id('cn1');
SELECT t.eq('connection.last_sync_ok pasa a false: system.error una vez',
    (SELECT concat_ws(' / ', p #>> '{detail,origin}', p #>> '{detail,provider}', p #>> '{detail,check}', p ->> 'path', p #>> '{detail,count}')
       FROM t.whp($$payload #>> '{detail,origin}' = 'connection'$$) p),
    'connection / search_console / sync / #/conexiones / 1');

-- ================================================================= privacidad (todo lo que se encoló en esta prueba)
SELECT t.wh_clear();
SELECT t.ok((SELECT count(*) FROM t.seen) >= 25, 'se revisan todos los payloads de la prueba');
SELECT t.eq('ningún payload lleva descripciones, copys, notas, comentarios, emails, montos ni textos de error',
    t.sval($$SELECT count(*) FROM t.seen WHERE payload::text ~* '(description|"copy"|"notes?"|review_note|@|_cents|secret|Falló|Resend|vencido|clave)'$$), '0');

-- ================================================================= seguridad
SELECT t.wh_clear();
SELECT t.as_m('a2');
SELECT set_config('growthfy.webhooks_mute', 'on', true);
UPDATE public.task SET status = 'review' WHERE id = t.id('tk1');
SELECT t.eq('con growthfy.webhooks_mute = on no se emite nada', t.wh_n(), 0);
SELECT set_config('growthfy.webhooks_mute', '', true);

SELECT t.as_postgres();
ALTER TABLE private.webhook_event ADD CONSTRAINT t_boom CHECK (event_type = 'nada') NOT VALID;
SELECT t.as_m('a2');
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk1');
SELECT t.eq('un error dentro del emisor no corta el UPDATE', t.val($$SELECT status FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$), 'pending');
SELECT t.eq('…y no queda evento', t.wh_n(), 0);
SELECT t.as_postgres();
ALTER TABLE private.webhook_event DROP CONSTRAINT t_boom;

SELECT t.eq('authenticated y anon no ejecutan las RPC de envío; service_role sí',
    (SELECT string_agg(r || ':' || has_function_privilege(r, f, 'EXECUTE'), ',' ORDER BY f, r)
       FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r,
            unnest(ARRAY['public.webhook_claim(integer, uuid[])', 'public.webhook_enqueue_due(timestamptz)', 'public.webhook_mark(uuid, boolean, integer, text)',
                         'public.webhook_purge()']) f),
    'anon:false,authenticated:false,service_role:true,anon:false,authenticated:false,service_role:true,anon:false,authenticated:false,service_role:true,anon:false,authenticated:false,service_role:true');
SELECT t.eq('ninguna función de webhooks de private se puede llamar desde la API',
    (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'private' AND p.proname LIKE 'webhook%'
        AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE'))), 0);
SELECT t.as_m('a1');
SELECT t.fails('SELECT public.webhook_claim()', 'permission denied', 'la dueña de una agencia no reclama eventos');
SELECT t.fails('SELECT public.webhook_enqueue_due()', 'permission denied', 'ni encola lo programado');
SELECT t.fails($$SELECT count(*) FROM private.webhook_event$$, 'permission denied', 'ni lee la cola');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.webhook_mark('00000000-0000-0000-0000-000000000000', true)$$, 'permission denied', 'anon no marca envíos');

-- ================================================================= reclamar y marcar (tabla de reintentos)
SELECT t.as_postgres();
SELECT t.wh_clear();
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk1');
UPDATE public.task SET status = 'review' WHERE id = t.id('tk1');
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk1');
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk1');
UPDATE public.task SET status = 'review' WHERE id = t.id('tk1');
SELECT t.set_id('e' || n, id) FROM (SELECT id, row_number() OVER (ORDER BY payload #>> '{detail,changes,status,to}', id) AS n FROM private.webhook_event) x;

SELECT t.eq('reclamar: +1 intento, bloqueado y con el payload', (SELECT (j ->> 'attempts') || ' ' || (j ->> 'event_type') || ' ' || (j #>> '{payload,event_type}')
                                                               FROM public.webhook_claim(10, ARRAY[t.id('e1')]) j), '1 task.updated task.updated');
SELECT t.eq('lo reclamado no se vuelve a reclamar mientras está bloqueado', (SELECT count(*)::int FROM public.webhook_claim(10, ARRAY[t.id('e1')])), 0);
SELECT t.eq('401: reintenta, sin el texto de la respuesta', public.webhook_mark(t.id('e1'), false, 401, 'Bearer clave-que-no-se-guarda'), 'queued');
SELECT t.eq('…con backoff de 2 minutos (+ hasta 10 %) y el error genérico',
    t.sval($$SELECT (next_attempt_at BETWEEN now() + interval '2 minutes' AND now() + interval '132 seconds') || ' ' || last_status_code || ' ' || last_error || ' ' || (locked_until IS NULL)
             FROM private.webhook_event WHERE id = '$$ || t.id('e1') || $$'$$), 'true 401 Autorización rechazada (401) true');
SELECT t.wh_try(t.id('e1'), false, 401) FROM generate_series(2, 5);
SELECT t.eq('al quinto 401 sigue en cola, con backoff de 32 minutos',
    t.sval($$SELECT status || ' ' || attempts || ' ' || (next_attempt_at >= now() + interval '32 minutes') FROM private.webhook_event WHERE id = '$$ || t.id('e1') || $$'$$), 'queued 5 true');
SELECT t.eq('401 al sexto intento: dead', t.wh_try(t.id('e1'), false, 403), 'dead');
SELECT t.eq('la clave nunca quedó en la fila', t.sval($$SELECT count(*) FROM private.webhook_event WHERE last_error ~ 'clave' OR payload::text ~ 'clave'$$), '0');

SELECT t.eq('otro 4xx: 3 intentos y dead', (SELECT string_agg(t.wh_try(t.id('e2'), false, 404), ',') FROM generate_series(1, 3)), 'queued,queued,dead');
SELECT t.eq('5xx, 429 y sin respuesta: siguen en cola al intento 10',
    (SELECT string_agg(t.wh_try(t.id('e3'), false, (ARRAY[500, 429, NULL, 503, 408])[1 + g % 5]), ',') FROM generate_series(1, 10) g),
    'queued,queued,queued,queued,queued,queued,queued,queued,queued,queued');
SELECT t.eq('el backoff no pasa de 60 minutos',
    t.sval($$SELECT next_attempt_at BETWEEN now() + interval '60 minutes' AND now() + interval '66 minutes' FROM private.webhook_event WHERE id = '$$ || t.id('e3') || $$'$$), 'true');
SELECT t.eq('…y quedan dead al intento 20', (SELECT string_agg(t.wh_try(t.id('e3'), false, 500), ',') FROM generate_series(11, 20) g), 'queued,queued,queued,queued,queued,queued,queued,queued,queued,dead');
SELECT t.wh_try(t.id('e4'), false, NULL);
SELECT t.eq('sin respuesta: error genérico', t.sval($$SELECT coalesce(last_status_code::text, 'null') || ' ' || last_error FROM private.webhook_event WHERE id = '$$ || t.id('e4') || $$'$$),
    'null Sin respuesta del receptor');
SELECT t.eq('2xx: delivered', t.wh_try(t.id('e4'), true, 200), 'delivered');
SELECT t.eq('…con la fecha de entrega y sin error', t.sval($$SELECT (delivered_at IS NOT NULL) || ' ' || coalesce(last_error, 'sin error') FROM private.webhook_event WHERE id = '$$ || t.id('e4') || $$'$$),
    'true sin error');
SELECT t.eq('marcar algo ya cerrado no lo cambia', public.webhook_mark(t.id('e4'), false, 500), 'delivered');
SELECT t.fails($$SELECT public.webhook_mark('00000000-0000-0000-0000-000000000000', true)$$, 'No existe ese evento', 'evento inexistente');

-- purga: entregados a los 14 días, dead a los 30; webhook_once solo si la entidad ya no existe
UPDATE private.webhook_event SET delivered_at = now() - interval '15 days' WHERE id = t.id('e4');
UPDATE private.webhook_event SET created_at = now() - interval '31 days' WHERE id = t.id('e2');
DELETE FROM public.task WHERE id = t.id('tk_old');
SELECT t.eq('purga', public.webhook_purge() - 'expired', '{"dead": 1, "once": 1, "delivered": 1}'::jsonb);
SELECT t.eq('lo vencido de una tarea que sigue existiendo no se purga', t.sval($$SELECT count(*) FROM private.webhook_once WHERE dedupe_key = 'task.overdue:$$ || t.id('tk1') || $$'$$), '1');

ROLLBACK;
