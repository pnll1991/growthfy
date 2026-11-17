-- «Que la haga la IA» (20261212000100_task_ai): pedir y cancelar desde la app (permisos, brief mínimo, uno activo por tarea), los webhooks
-- task.ai_requested / task.ai_canceled, el cronómetro (en cola, trabajando, total y de pedido a «Terminada»), lo que informa la IA por MCP
-- (set_task_ai_status, add_task_comment), get_task con `ai`, list_tasks con `ai_status`, RLS del historial y aislamiento entre agencias. Hoy = 2026-11-12.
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
-- corre el cronómetro de un pedido hacia atrás (sin pasar por las funciones: solo para medir)
CREATE FUNCTION t.shift(p_task uuid, p_req interval, p_start interval) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
    UPDATE public.task_ai_run SET requested_at = requested_at - p_req, started_at = started_at - p_start WHERE task_id = p_task AND finished_at IS NULL
$$;
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
CREATE FUNCTION t.err(j jsonb, code text, frag text DEFAULT '') RETURNS text LANGUAGE sql AS $$
    SELECT CASE WHEN j ->> 'ok' = 'false' AND j #>> '{error,code}' = code AND j #>> '{error,message}' ~* frag THEN 'ok' ELSE coalesce(j::text, 'null') END
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

SELECT t.as_m('a1'); INSERT INTO t.tok VALUES ('a1w', public.create_assistant_token('ia escritura', 90, true) ->> 'token'), ('a1r', public.create_assistant_token('ia lectura') ->> 'token');
SELECT t.as_m('a4'); INSERT INTO t.tok VALUES ('a4w', public.create_assistant_token('a4 escritura', 90, true) ->> 'token');
SELECT t.as_m('b1'); INSERT INTO t.tok VALUES ('b1w', public.create_assistant_token('b1 escritura', 90, true) ->> 'token');

-- ================================================================= datos
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, priority, assigned_to, start_date, end_date) VALUES
    (t.set_id('tk1', gen_random_uuid()), t.id('p1'), 'Anuncio del Bodegón', 'Brief: anuncio para Meta, 3 variantes 1080x1350 con CTA a reservas.', 'high', t.id('a3'), '2026-11-10', '2026-11-20'),
    (t.set_id('tk_short', gen_random_uuid()), t.id('p1'), 'Sin brief', 'Hacelo', 'normal', NULL, NULL, NULL),
    (t.set_id('tk_dani', gen_random_uuid()), t.id('p1'), 'Tarea de Dani', 'Una tarea con brief suficiente para la IA.', 'normal', t.id('a4'), NULL, NULL);
SELECT t.as_postgres(); SELECT t.wh_clear();

-- ================================================================= pedir desde la app
SELECT t.as_m('a3');   -- especialista: ve la tarea (es suya) pero no gestiona
SELECT t.fails(format('SELECT public.request_task_ai(%L)', t.id('tk1')), 'Solo quien gestiona las tareas puede pedirle a la IA', 'sin tareas:manage no se le pide a la IA');
SELECT t.as_m('a2');
SELECT t.fails(format('SELECT public.request_task_ai(%L)', t.id('tk_short')), 'al menos 20 caracteres', 'sin brief suficiente: no');
SELECT t.fails(format('SELECT public.request_task_ai(%L)', gen_random_uuid()), 'No existe o no tenés acceso', 'una tarea que no existe');
-- desde 20261213000100: cuenta el título + la descripción (una tarea con un título que ya dice qué hacer, sin descripción, se puede pedir)
INSERT INTO public.task (id, project_id, title) VALUES (t.set_id('tk_title', gen_random_uuid()), t.id('p1'), 'Subir y hacer anuncio con las imágenes que mandó Mariano');
SELECT t.eq('solo con un título que dice qué hacer: sí', (SELECT status FROM public.request_task_ai(t.id('tk_title'))), 'queued');
SELECT public.cancel_task_ai(t.id('tk_title'));
SELECT t.as_postgres(); SELECT t.wh_clear(); SELECT t.as_m('a2');
SELECT t.fails($$UPDATE public.task_ai_run SET status = 'done'$$, 'permission denied', 'nadie escribe el historial directo');
SELECT t.fails(format($$INSERT INTO public.task_ai_run (tenant_id, task_id) VALUES (%L, %L)$$, t.id('A'), t.id('tk1')), 'permission denied', '(ni inserta)');
CREATE TEMP TABLE run1 AS SELECT * FROM public.request_task_ai(t.id('tk1'));
GRANT SELECT ON run1 TO anon, authenticated;
SELECT t.eq('pedido: en cola, quién y cuándo', (SELECT concat_ws(' / ', status, source, requested_by = t.id('a2'), requested_at = now(), started_at, finished_at) FROM run1), 'queued / button / t / t');
SELECT t.fails(format('SELECT public.request_task_ai(%L)', t.id('tk1')), 'La IA ya tiene esta tarea en curso', 'uno activo por tarea');
SELECT t.eq('webhook task.ai_requested con el brief, prioridad, proyecto y quién lo pidió',
    (SELECT concat_ws(' / ', p ->> 'event_type', p #>> '{entity,name}', p #>> '{detail,ai_status}', p #>> '{detail,ai_status_label}', p #>> '{detail,description}',
                      p #>> '{detail,priority_label}', p #>> '{detail,project,name}', p #>> '{detail,requested_by,name}', p #>> '{responsible,name}',
                      (p #>> '{detail,run_id}') = (SELECT id::text FROM run1), (p #>> '{dates,requested_at}') ~ 'Z$', p ->> 'path')
       FROM t.whp($$event_type = 'task.ai_requested'$$) p),
    'task.ai_requested / Anuncio del Bodegón / queued / En cola / Brief: anuncio para Meta, 3 variantes 1080x1350 con CTA a reservas. / Alta / Retainer Uno / Beto Account / Caro Especialista / t / t / #/tareas/' || t.id('tk1'));
SELECT t.eq('y todo lo demás: título, urgencia, días para el vencimiento, cliente, fechas, quién la creó',
    (SELECT concat_ws(' / ', p #>> '{detail,title}', p #>> '{detail,priority}', p #>> '{detail,urgent}', p #>> '{detail,due_in_days}', p #>> '{detail,overdue}',
                      p #>> '{client,name}', p #>> '{dates,start_date}', p #>> '{dates,due_date}', p #>> '{detail,created_by,name}', p #>> '{detail,links}')
       FROM t.whp($$event_type = 'task.ai_requested'$$) p),
    'Anuncio del Bodegón / high / false / 8 / false / Cliente Uno / 2026-11-10 / 2026-11-20 / Beto Account / []');
SELECT t.eq('nunca emails, montos ni tokens', (SELECT p::text ~* '(@|_cents|gf_pat)' FROM t.whp($$event_type = 'task.ai_requested'$$) p), false);
SELECT t.as_m('a3');
SELECT t.eq('quien ve la tarea ve el pedido', (SELECT count(*)::int FROM public.task_ai_run WHERE task_id = t.id('tk1')), 1);
SELECT t.as_m('a4');
SELECT t.eq('quien no ve la tarea no ve el pedido', (SELECT count(*)::int FROM public.task_ai_run WHERE task_id = t.id('tk1')), 0);
SELECT t.as_m('b1');
SELECT t.eq('otra agencia tampoco', (SELECT count(*)::int FROM public.task_ai_run), 0);
SELECT t.fails(format('SELECT public.request_task_ai(%L)', t.id('tk1')), 'No existe o no tenés acceso', 'ni lo pide');

-- ================================================================= la IA informa (MCP)
SELECT t.as_anon();
SELECT t.eq('token de solo lectura: write_not_allowed', t.err(t.c('a1r', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'working')), 'write_not_allowed'), 'ok');
SELECT t.eq('otra agencia: not_found', t.err(t.c('b1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'working')), 'not_found'), 'ok');
SELECT t.eq('sin ver la tarea: not_found', t.err(t.c('a4w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'working')), 'not_found'), 'ok');
SELECT t.eq('estado inválido', t.err(t.c('a1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'queued')), 'invalid_args'), 'ok');
SELECT t.eq('working: arranca el cronómetro',
    (SELECT concat_ws(' / ', j #>> '{data,ai,status}', j #>> '{data,ai,status_label}', (j #>> '{data,ai,started_at}') IS NOT NULL, j #>> '{data,ai,live}', j #>> '{data,ai,note_text}')
       FROM (SELECT t.c('a1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'working', 'note', E'Armando las\n3 variantes')) AS j) x),
    'working / Trabajando / t / true / Armando las 3 variantes');
SELECT t.as_postgres();
SELECT t.eq('al arrancar la IA, la tarea pasa sola a «En curso» (desde 20261213000100) y sale el task.updated de siempre',
    t.sval(format('SELECT status FROM public.task WHERE id = %L', t.id('tk1'))) || ' / ' || t.wh_n($$event_type = 'task.updated' AND payload #>> '{detail,changes,status,to}' = 'in_progress'$$), 'in_progress / 1');
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk1');   -- una persona la vuelve a «Pendiente»
SELECT t.as_anon();
SELECT t.eq('otro working con la IA ya trabajando no vuelve a mover el tablero',
    (SELECT (j #>> '{data,ai,status}') || ' / ' || t.sval(format('SELECT status FROM public.task WHERE id = %L', t.id('tk1')))
       FROM (SELECT t.c('a1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'working')) AS j) x), 'working / pending');
SELECT t.shift(t.id('tk1'), interval '50 minutes', interval '45 minutes');   -- pedido hace 50 min, empezó hace 45
SELECT t.eq('comentario de la IA en el hilo, con mención',
    (SELECT concat_ws(' / ', j #>> '{data,created}', j #>> '{data,comment,author,name}', j #>> '{data,comment,mentions,0,name}')
       FROM (SELECT t.c('a1w', 'add_task_comment', jsonb_build_object('task_id', t.id('tk1'), 'body', 'Listas las 3 variantes: https://drive.example.com/x', 'mentions', jsonb_build_array('Beto'))) AS j) x),
    'true / Ana Dueña / Beto Account');
SELECT t.as_postgres();
SELECT t.eq('el comentario queda con la mención (dispara el aviso de siempre)', (SELECT mentions = ARRAY[t.id('a2')] FROM public.task_comment WHERE task_id = t.id('tk1')), true);
SELECT t.as_anon();
SELECT t.eq('comentar una tarea ajena: not_found', t.err(t.c('a4w', 'add_task_comment', jsonb_build_object('task_id', t.id('tk1'), 'body', 'hola')), 'not_found'), 'ok');
SELECT t.eq('mención a alguien que no existe: not_found', t.err(t.c('a1w', 'add_task_comment', jsonb_build_object('task_id', t.id('tk1'), 'body', 'hola', 'mentions', jsonb_build_array('Zoe'))), 'not_found'), 'ok');
CREATE TEMP TABLE fin AS SELECT t.c('a1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'done', 'note', 'Entregado en Drive')) AS j;
GRANT SELECT ON fin TO anon, authenticated;
SELECT t.eq('done: cierra el cronómetro (en cola 5 min, trabajando 45, total 50)',
    (SELECT concat_ws(' / ', j #>> '{data,ai,status_label}', j #>> '{data,ai,live}', j #>> '{data,ai,queue_seconds}', j #>> '{data,ai,work_seconds}', j #>> '{data,ai,total_seconds}',
                      j #>> '{data,ai,note_text}', j #>> '{data,ai,to_done_seconds}') FROM fin),
    'Lista / false / 300 / 2700 / 3000 / Entregado en Drive');
SELECT t.eq('done sin pedido activo: pide marcar working primero', t.err(t.c('a1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk1'), 'status', 'done')), 'invalid_args', 'working'), 'ok');

-- de pedido a «Terminada»
SELECT t.as_m('a2');
UPDATE public.task SET status = 'done' WHERE id = t.id('tk1');
SELECT t.as_postgres();
UPDATE public.task SET done_at = (SELECT requested_at FROM public.task_ai_run WHERE task_id = t.id('tk1')) + interval '2 hours' WHERE id = t.id('tk1');
SELECT t.as_anon();
CREATE TEMP TABLE gt AS SELECT t.c('a1r', 'get_task', jsonb_build_object('task_id', t.id('tk1'))) AS j;
GRANT SELECT ON gt TO anon, authenticated;
SELECT t.eq('get_task: el último pedido, de pedido a «Terminada» (2 h) y el historial',
    (SELECT concat_ws(' / ', j #>> '{data,ai,last,status}', j #>> '{data,ai,last,total_seconds}', j #>> '{data,ai,last,to_done_seconds}', j #>> '{data,ai,last,requested_by,name}',
                      j #>> '{data,ai,runs_total}', jsonb_array_length(j #> '{data,ai,runs}'), j #>> '{data,ai,runs,0,total_seconds}') FROM gt),
    'done / 3000 / 7200 / Beto Account / 1 / 1 / 3000');
SELECT t.eq('get_task sigue igual en lo demás', (SELECT j #>> '{data,task,title_text}' FROM gt), 'Anuncio del Bodegón');
SELECT t.as_m('a2');
SELECT t.fails(format('SELECT public.request_task_ai(%L)', t.id('tk1')), 'La tarea ya está terminada', 'terminada: no se pide');

-- ================================================================= cancelar
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_m('a2');
SELECT public.request_task_ai(t.id('tk_dani'));
SELECT t.as_m('a3');
SELECT t.fails(format('SELECT public.cancel_task_ai(%L)', t.id('tk_dani')), 'Solo quien gestiona las tareas puede cancelar', 'sin tareas:manage no se cancela');
SELECT t.as_m('a2');
SELECT t.eq('cancelar: canceled, quién y cuándo', (SELECT concat_ws(' / ', status, canceled_by = t.id('a2'), finished_at IS NOT NULL) FROM public.cancel_task_ai(t.id('tk_dani'))), 'canceled / t / t');
SELECT t.fails(format('SELECT public.cancel_task_ai(%L)', t.id('tk_dani')), 'No hay un pedido a la IA en curso', 'sin pedido activo no hay qué cancelar');
SELECT t.eq('task.ai_canceled sin la descripción',
    (SELECT concat_ws(' / ', p ->> 'event_type', p #>> '{detail,ai_status}', p #>> '{detail,canceled_by,name}', p #>> '{detail,requested_by,name}', p #> '{detail}' ? 'description', (p #>> '{dates,finished_at}') IS NOT NULL)
       FROM t.whp($$event_type = 'task.ai_canceled'$$) p),
    'task.ai_canceled / canceled / Beto Account / Beto Account / f / t');
SELECT t.ok((SELECT count(*) = 1 FROM public.request_task_ai(t.id('tk_dani'))), 'después de cancelar se puede volver a pedir');

-- la IA arranca sola (sin el botón, por ejemplo con un task.approved): working abre un pedido
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description) VALUES (t.set_id('tk_bot', gen_random_uuid()), t.id('p1'), 'Arranca sola', 'Brief suficiente para la IA, sin botón.');
SELECT t.as_anon();
SELECT t.eq('working sin pedido: lo abre (source bot)',
    (SELECT concat_ws(' / ', j #>> '{data,ai,status}', j #>> '{data,ai,source}', j #>> '{data,ai,requested_by,name}', j #>> '{data,ai,queue_seconds}')
       FROM (SELECT t.c('a1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk_bot'), 'status', 'working')) AS j) x), 'working / bot / Ana Dueña / 0');
SELECT t.eq('(y también la pasa a «En curso»)', t.sval(format('SELECT status FROM public.task WHERE id = %L', t.id('tk_bot'))), 'in_progress');
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, status) VALUES (t.set_id('tk_rev', gen_random_uuid()), t.id('p1'), 'En revisión: la IA no la mueve hacia atrás', 'review');
SELECT t.as_anon();
SELECT t.eq('en revisión: la IA arranca pero la tarea sigue en revisión',
    (SELECT (j #>> '{data,ai,status}') || ' / ' || t.sval(format('SELECT status FROM public.task WHERE id = %L', t.id('tk_rev')))
       FROM (SELECT t.c('a1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk_rev'), 'status', 'working')) AS j) x), 'working / review');
SELECT t.eq('failed con el motivo', (SELECT concat_ws(' / ', j #>> '{data,ai,status_label}', j #>> '{data,ai,note_text}')
       FROM (SELECT t.c('a1w', 'set_task_ai_status', jsonb_build_object('task_id', t.id('tk_bot'), 'status', 'failed', 'note', 'Falta el logo')) AS j) x), 'Con problemas / Falta el logo');

-- ================================================================= la misma acción por MCP: request_task_ai / cancel_task_ai
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, priority, end_date)
VALUES (t.set_id('tk_mcp', gen_random_uuid()), t.id('p1'), 'Pedida desde el chat', 'Brief: banner para la home con la promo de verano.', 'urgent', '2026-11-11');
SELECT t.as_postgres(); SELECT t.wh_clear();
SELECT t.as_anon();
SELECT t.eq('token de solo lectura: write_not_allowed', t.err(t.c('a1r', 'request_task_ai', jsonb_build_object('task_id', t.id('tk_mcp'))), 'write_not_allowed'), 'ok');
SELECT t.eq('sin tareas:manage: forbidden', t.err(t.c('a4w', 'request_task_ai', jsonb_build_object('task_id', t.id('tk_dani'))), 'forbidden', 'No tenés permiso para pedirle a la IA'), 'ok');
SELECT t.eq('sin brief: invalid_args con el motivo', t.err(t.c('a1w', 'request_task_ai', jsonb_build_object('task_id', t.id('tk_short'))), 'invalid_args', '20 caracteres'), 'ok');
SELECT t.eq('otra agencia: not_found', t.err(t.c('b1w', 'request_task_ai', jsonb_build_object('task_id', t.id('tk_mcp'))), 'not_found'), 'ok');
CREATE TEMP TABLE rq AS SELECT t.c('a1w', 'request_task_ai', jsonb_build_object('task_id', t.id('tk_mcp'))) AS j;
GRANT SELECT ON rq TO anon, authenticated;
SELECT t.eq('pedida: devuelve la tarea completa (título, brief, urgencia, vencida) y el pedido en cola',
    (SELECT concat_ws(' / ', j #>> '{data,requested}', j #>> '{data,notified}', j #>> '{data,task,title_text}', j #>> '{data,task,description_text}',
                      j #>> '{data,task,priority_label}', j #>> '{data,task,overdue}', j #>> '{data,ai,last,status}', j #>> '{data,ai,last,requested_by,name}') FROM rq),
    'true / task.ai_requested / Pedida desde el chat / Brief: banner para la home con la promo de verano. / Urgente / true / queued / Ana Dueña');
SELECT t.eq('dos veces: conflict', t.err(t.c('a1w', 'request_task_ai', jsonb_build_object('task_id', t.id('tk_mcp'))), 'conflict', 'en curso'), 'ok');
SELECT t.eq('le avisa al bot igual que el botón (urgente y vencida hace 1 día)',
    (SELECT concat_ws(' / ', p #>> '{detail,title}', p #>> '{detail,urgent}', p #>> '{detail,due_in_days}', p #>> '{detail,overdue}', p #>> '{detail,requested_by,name}')
       FROM t.whp($$event_type = 'task.ai_requested'$$) p),
    'Pedida desde el chat / true / -1 / true / Ana Dueña');
SELECT t.eq('cancelar por MCP', (SELECT concat_ws(' / ', j #>> '{data,canceled}', j #>> '{data,ai,status}', j #>> '{data,ai,canceled_by,name}')
       FROM (SELECT t.c('a1w', 'cancel_task_ai', jsonb_build_object('task_id', t.id('tk_mcp'))) AS j) x), 'true / canceled / Ana Dueña');
SELECT t.eq('(y avisa)', t.wh_n($$event_type = 'task.ai_canceled'$$), 1);
SELECT t.eq('cancelar sin pedido: not_found', t.err(t.c('a1w', 'cancel_task_ai', jsonb_build_object('task_id', t.id('tk_mcp'))), 'not_found'), 'ok');

-- ================================================================= list_tasks y catálogo
SELECT t.eq('list_tasks: ai_status del último pedido (o null)',
    (SELECT string_agg((i ->> 'title_text') || '=' || coalesce(i ->> 'ai_status', '-'), ', ' ORDER BY i ->> 'title_text')
       FROM jsonb_array_elements(t.c('a1r', 'list_tasks', '{"status":"all"}') #> '{data,tasks}') i WHERE i ->> 'title_text' IN ('Anuncio del Bodegón', 'Tarea de Dani', 'Arranca sola', 'Sin brief')),
    'Anuncio del Bodegón=done, Arranca sola=failed, Sin brief=-, Tarea de Dani=queued');
SELECT t.eq('las cuatro nuevas son de escritura y piden tareas:view (informativo)',
    (SELECT string_agg((e ->> 'name') || '=' || (e ->> 'read_only') || (e ->> 'requires'), ',' ORDER BY e ->> 'name') FROM jsonb_array_elements(public.assistant_tools()) e
      WHERE e ->> 'name' IN ('set_task_ai_status', 'add_task_comment', 'request_task_ai', 'cancel_task_ai')),
    'add_task_comment=false["tareas:view"],cancel_task_ai=false["tareas:manage"],request_task_ai=false["tareas:manage"],set_task_ai_status=false["tareas:view"]');
SELECT t.as_postgres();
SELECT t.eq('etiquetas', concat_ws(',', private.task_ai_status_label('queued'), private.task_ai_status_label('working'), private.task_ai_status_label('done'),
    private.task_ai_status_label('failed'), private.task_ai_status_label('canceled')), 'En cola,Trabajando,Lista,Con problemas,Cancelada');
SELECT t.fails($$INSERT INTO public.task_ai_run (tenant_id, task_id, status) VALUES ('$$ || t.id('A') || $$', '$$ || t.id('tk_short') || $$', 'done')$$,
    'task_ai_run_finished_check', 'terminado sin finished_at: no');

ROLLBACK;
