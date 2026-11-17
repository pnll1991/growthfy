-- Columna «Aprobada» y webhook task.approved (20261210000100_task_approved): un evento por cada entrada a `approved` (ninguno al volver a guardar
-- una aprobada), también si se crea aprobada (al confirmar), uno solo si se crea y se aprueba en la misma transacción; approved_at / approved_by
-- los fija la base; aprobar pide tareas:manage; payload con el brief, prioridad, proyecto, quién aprobó, links y la ruta, sin comentarios, copys,
-- emails ni montos; sin datos de ejemplo ni con growthfy.webhooks_mute; cada agencia lo suyo; list_tasks con status = approved. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

-- task.created y el task.approved de una tarea creada aprobada son diferidos (corren al confirmar): se disparan a mano.
CREATE FUNCTION t.flush() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    SET CONSTRAINTS public.zz_task_created_webhook, public.zz_task_approved_created_webhook IMMEDIATE;
    SET CONSTRAINTS public.zz_task_created_webhook, public.zz_task_approved_created_webhook DEFERRED;
END $$;
CREATE TABLE t.seen (payload jsonb NOT NULL);
CREATE FUNCTION t.wh_clear() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
    INSERT INTO t.seen SELECT payload FROM private.webhook_event WHERE event_type = 'task.approved'; DELETE FROM private.webhook_event;
$$;
CREATE FUNCTION t.wh_n(p_where text DEFAULT 'true') RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r int; BEGIN EXECUTE 'SELECT count(*)::int FROM private.webhook_event WHERE ' || p_where INTO r; RETURN r; END $$;
CREATE FUNCTION t.whp(p_where text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r jsonb; n int;
BEGIN
    EXECUTE 'SELECT count(*)::int, max(payload::text)::jsonb FROM private.webhook_event WHERE ' || p_where INTO n, r;
    IF n <> 1 THEN RAISE EXCEPTION 'esperaba un evento con %, hay %', p_where, n; END IF;
    RETURN r;
END $$;
CREATE FUNCTION t.approved_n() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$
    SELECT count(*)::int FROM private.webhook_event WHERE event_type = 'task.approved'
$$;
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon;

-- ================================================================= de la columna «Pendiente» a «Aprobada»
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, priority, assigned_to, start_date, end_date, estimate_minutes)
VALUES (t.set_id('tk1', gen_random_uuid()), t.id('p1'), 'Landing de Black Friday',
        E'Brief: landing con 3 secciones, CTA a WhatsApp.\nTono: cercano.', 'high', t.id('a3'), '2026-11-12', '2026-11-20', 240);
INSERT INTO public.content_item (id, client_id, title, channel, format, task_id, copy, asset_url)
VALUES (t.set_id('ci1', gen_random_uuid()), t.id('c1'), 'Reel de Black Friday', 'instagram', 'reel', t.id('tk1'), 'Copy secreto del reel',
        'https://drive.example.com/carpeta-bf');
INSERT INTO public.task_comment (task_id, body) VALUES (t.id('tk1'), 'Comentario secreto de la tarea');
SELECT t.flush();
SELECT t.wh_clear();
SELECT t.eq('una tarea nueva en «Pendiente»: sin aprobación', t.val($$SELECT concat_ws('/', status, approved_at, approved_by) FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$), 'pending');

UPDATE public.task SET status = 'approved' WHERE id = t.id('tk1');
SELECT t.eq('pasarla a «Aprobada»: un task.approved (y el task.updated de siempre)',
    t.sval($$SELECT string_agg(event_type, ',' ORDER BY event_type) FROM private.webhook_event$$), 'task.approved,task.updated');
SELECT t.ok(t.val($$SELECT approved_at = now() AND approved_by = '$$ || t.id('a2') || $$' FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$)::boolean,
    'la base fija approved_at (ahora) y approved_by (quien la movió)');

SELECT t.eq('payload: agencia, cliente, tarea, estado, responsable, quién aprobó, fechas y ruta',
    (SELECT concat_ws(' / ', p ->> 'event_type', p ->> 'version', p #>> '{tenant,name}', p #>> '{client,name}', p #>> '{entity,type}', p #>> '{entity,name}',
                      (p ->> 'entity_id') = t.id('tk1')::text, p ->> 'status', p #>> '{detail,status_label}', p #>> '{responsible,name}',
                      p #>> '{actor,name}', p #>> '{detail,approved_by,name}', (p #>> '{detail,approved_by,id}') = t.id('a2')::text,
                      p #>> '{dates,start_date}', p #>> '{dates,due_date}', p ->> 'path')
       FROM t.whp($$event_type = 'task.approved'$$) p),
    'task.approved / 1 / Agencia Norte / Cliente Uno / task / Landing de Black Friday / t / approved / Aprobada / Caro Especialista / Beto Account / Beto Account / t / 2026-11-12 / 2026-11-20 / #/tareas/' || t.id('tk1'));
SELECT t.eq('el brief, la prioridad, el proyecto, la estimación y quién la creó',
    (SELECT concat_ws(' / ', p #>> '{detail,description}', p #>> '{detail,description_truncated}', p #>> '{detail,priority}', p #>> '{detail,priority_label}',
                      p #>> '{detail,project,name}', p #>> '{detail,estimate_minutes}', p #>> '{detail,out_of_scope}', p #>> '{detail,created_by,name}')
       FROM t.whp($$event_type = 'task.approved'$$) p),
    E'Brief: landing con 3 secciones, CTA a WhatsApp.\nTono: cercano. / false / high / Alta / Retainer Uno / 240 / false / Beto Account');
SELECT t.eq('links: la pieza vinculada con su ruta y el link del material (sin el copy)',
    (SELECT (p #> '{detail,links}')::text FROM t.whp($$event_type = 'task.approved'$$) p),
    jsonb_build_array(jsonb_build_object('type', 'content', 'id', t.id('ci1'), 'name', 'Reel de Black Friday', 'status', 'idea', 'status_label',
        'Idea', 'channel', 'instagram', 'format', 'reel', 'path', '#/contenidos/' || t.id('ci1'),
        'asset_url', 'https://drive.example.com/carpeta-bf'))::text);
SELECT t.ok((t.whp($$event_type = 'task.approved'$$) #>> '{dates,approved_at}') ~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$', 'dates.approved_at en ISO UTC con milisegundos');
SELECT t.eq('occurred_at = approved_at', (SELECT p ->> 'occurred_at' = p #>> '{dates,approved_at}' FROM t.whp($$event_type = 'task.approved'$$) p), true);
SELECT t.eq('dedupe_key por tarea y momento de la aprobación',
    t.sval($$SELECT dedupe_key LIKE 'task.approved:$$ || t.id('tk1') || $$:%' FROM private.webhook_event WHERE event_type = 'task.approved'$$), 'true');
SELECT t.as_postgres();
SELECT t.eq('la cola entrega el task.approved como cualquier evento (webhook_claim)',
    (SELECT count(*)::int FROM public.webhook_claim(50) j WHERE j ->> 'event_type' = 'task.approved' AND j #>> '{payload,event_type}' = 'task.approved'), 1);
SELECT t.as_m('a2');

-- ================================================================= una sola vez por transición
SELECT t.wh_clear();
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk1');
UPDATE public.task SET title = 'Landing Black Friday', description = 'Brief corregido', priority = 'urgent', position = 3 WHERE id = t.id('tk1');
SELECT t.eq('guardar otra vez una tarea que ya estaba aprobada (mismo estado, título, brief, prioridad): no avisa', t.approved_n(), 0);
UPDATE public.task SET approved_at = '2020-01-01', approved_by = t.id('a6') WHERE id = t.id('tk1');
SELECT t.ok(t.val($$SELECT approved_at = now() AND approved_by = '$$ || t.id('a2') || $$' FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$)::boolean,
    'approved_at / approved_by no se editan a mano');

UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk1');
SELECT t.eq('al pasar a «En curso» la aprobación se conserva y no hay task.approved',
    t.val($$SELECT (approved_by = '$$ || t.id('a2') || $$')::text || '/' || (approved_at IS NOT NULL)::text FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$) || '/' || t.approved_n(), 'true/true/0');
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk1');
SELECT t.eq('si vuelve a «Pendiente», se limpia', t.val($$SELECT concat_ws('/', status, approved_at, approved_by) FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$), 'pending');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk1');
SELECT t.eq('aprobarla otra vez es otra transición: un task.approved nuevo, con el brief al día',
    (SELECT concat_ws(' / ', p #>> '{entity,name}', p #>> '{detail,description}', p #>> '{detail,priority}') FROM t.whp($$event_type = 'task.approved'$$) p),
    'Landing Black Friday / Brief corregido / urgent');
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk1');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk1');
SELECT t.eq('salir y volver a entrar en la misma transacción: sigue siendo uno (misma approved_at, misma dedupe_key)', t.approved_n(), 1);

-- ================================================================= permisos: aprobar pide tareas:manage
SELECT t.wh_clear();
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, assigned_to) VALUES (t.set_id('tk2', gen_random_uuid()), t.id('p1'), 'Tarea de Caro', t.id('a3'));
SELECT t.as_m('a3');
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk2');
SELECT t.eq('la persona asignada sin tareas:manage mueve su tarea como siempre', t.val($$SELECT status FROM public.task WHERE id = '$$ || t.id('tk2') || $$'$$), 'in_progress');
SELECT t.fails($$UPDATE public.task SET status = 'approved' WHERE id = '$$ || t.id('tk2') || $$'$$, 'Solo quien gestiona las tareas puede aprobarlas',
    'la persona asignada sin tareas:manage no puede aprobarla');
SELECT t.fails($$UPDATE public.task SET approved_at = now() WHERE id = '$$ || t.id('tk2') || $$'$$, 'Solo podés cambiar el estado',
    'ni tocar approved_at');
SELECT t.as_m('a2');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk2');
SELECT t.as_m('a3');
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk2');
SELECT t.eq('sí puede tomar una aprobada y pasarla a «En curso» (la aprobación queda)',
    t.val($$SELECT status || '/' || (approved_by = '$$ || t.id('a2') || $$')::text FROM public.task WHERE id = '$$ || t.id('tk2') || $$'$$), 'in_progress/true');
SELECT t.eq('un solo task.approved, el de quien la aprobó', (SELECT p #>> '{detail,approved_by,name}' FROM t.whp($$event_type = 'task.approved'$$) p), 'Beto Account');

-- ================================================================= creada directamente aprobada
SELECT t.wh_clear();
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description, status, assigned_to)
VALUES (t.set_id('tk3', gen_random_uuid()), t.id('p1'), 'Banner directo', 'Brief del banner', 'approved', t.id('a6'));
SELECT t.eq('creada aprobada: el aviso espera a que se confirme la transacción', t.approved_n(), 0);
SELECT t.flush();
SELECT t.eq('al confirmar: task.approved (y task.created)',
    (SELECT concat_ws(' / ', p #>> '{entity,name}', p #>> '{detail,description}', p #>> '{detail,approved_by,name}', p #>> '{responsible,name}', p #>> '{detail,links}')
       FROM t.whp($$event_type = 'task.approved'$$) p) || ' / ' || t.wh_n($$event_type = 'task.created' AND entity_id = '$$ || t.id('tk3') || $$'$$),
    'Banner directo / Brief del banner / Beto Account / Fede Diseño / [] / 1');

SELECT t.wh_clear();
INSERT INTO public.task (id, project_id, title) VALUES (t.set_id('tk4', gen_random_uuid()), t.id('p1'), 'Creada y aprobada enseguida');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk4');
SELECT t.flush();
SELECT t.eq('creada y aprobada en la misma transacción: un solo task.approved', t.wh_n($$event_type = 'task.approved' AND entity_id = '$$ || t.id('tk4') || $$'$$), 1);

SELECT t.wh_clear();
INSERT INTO public.task (id, project_id, title, status) VALUES (t.set_id('tk5', gen_random_uuid()), t.id('p1'), 'Aprobada por error', 'approved');
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk5');
INSERT INTO public.task (id, project_id, title, status) VALUES (t.set_id('tk6', gen_random_uuid()), t.id('p1'), 'Borrada enseguida', 'approved');
DELETE FROM public.task WHERE id = t.id('tk6');
SELECT t.flush();
SELECT t.eq('creada aprobada pero que al confirmar ya no lo está, o se borró: no avisa', t.approved_n(), 0);

-- ================================================================= sin datos de ejemplo ni importados; silencio
SELECT t.wh_clear();
SELECT t.as_m('a1');
SELECT public.load_sample_data();
SELECT t.flush();
UPDATE public.task SET status = 'approved' WHERE id IN (SELECT row_id FROM public.sample_record WHERE table_name = 'task') AND status = 'pending';
SELECT t.ok(t.val($$SELECT count(*) FROM public.task WHERE status = 'approved' AND id IN (SELECT row_id FROM public.sample_record WHERE table_name = 'task')$$)::int > 0,
    'hay tareas de ejemplo aprobadas');
SELECT t.eq('aprobar tareas de ejemplo: no avisa', t.approved_n(), 0);

SELECT t.as_m('a2');
SELECT set_config('growthfy.webhooks_mute', 'on', true);
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk2');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk2');
SELECT t.eq('con growthfy.webhooks_mute = on no se emite', t.approved_n(), 0);
SELECT set_config('growthfy.webhooks_mute', '', true);

-- un error al encolar no corta la aprobación
SELECT t.as_postgres();
ALTER TABLE private.webhook_event ADD CONSTRAINT t_boom CHECK (event_type = 'nada') NOT VALID;
SELECT t.as_m('a2');
UPDATE public.task SET status = 'pending' WHERE id = t.id('tk3');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk3');
SELECT t.eq('si el webhook falla, la tarea igual queda aprobada', t.val($$SELECT status FROM public.task WHERE id = '$$ || t.id('tk3') || $$'$$), 'approved');
SELECT t.as_postgres();
ALTER TABLE private.webhook_event DROP CONSTRAINT t_boom;

-- ================================================================= otra agencia
SELECT t.wh_clear();
SELECT t.as_m('b1');
INSERT INTO public.task (id, project_id, title) VALUES (t.set_id('tkb', gen_random_uuid()), t.id('pb1'), 'Tarea del Sur');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tkb');
SELECT t.eq('cada agencia avisa lo suyo', (SELECT concat_ws(' / ', p #>> '{tenant,name}', p #>> '{client,name}', p #>> '{detail,approved_by,name}', p #>> '{detail,project,name}')
       FROM t.whp($$event_type = 'task.approved'$$) p), 'Agencia Sur / Cliente Sur / Sergio Sur / Retainer Sur');
SELECT t.flush();

-- ================================================================= brief largo
SELECT t.wh_clear();
SELECT t.as_m('a2');
UPDATE public.task SET description = repeat('x', 9000), status = 'pending' WHERE id = t.id('tk1');
UPDATE public.task SET status = 'approved' WHERE id = t.id('tk1');
SELECT t.eq('un brief de más de 8000 caracteres sale recortado y avisado',
    (SELECT length(p #>> '{detail,description}') || ' / ' || (p #>> '{detail,description_truncated}') FROM t.whp($$event_type = 'task.approved'$$) p), '8000 / true');

-- ================================================================= privacidad
SELECT t.wh_clear();
SELECT t.ok(t.sval('SELECT count(*) FROM t.seen')::int >= 7, 'se revisan todos los task.approved de la prueba');
SELECT t.eq('ningún task.approved lleva comentarios, copys, emails ni montos',
    t.sval($$SELECT count(*) FROM t.seen WHERE payload::text ~* '(Comentario secreto|Copy secreto|"copy"|"body"|"notes?"|@|_cents|email|phone|token)'$$), '0');

-- ================================================================= MCP: list_tasks con status = approved
SELECT t.as_m('a1');
INSERT INTO t.tok VALUES ('a1', public.create_assistant_token('a1 aprobadas', 90, false) ->> 'token');
SELECT t.as_anon();
SELECT t.eq('list_tasks status=approved: solo las aprobadas',
    (SELECT string_agg(i ->> 'title_text', ' | ' ORDER BY i ->> 'title_text')
       FROM jsonb_array_elements(public.assistant_call((SELECT token FROM t.tok WHERE k = 'a1'), 'list_tasks', '{"status":"approved","client":"Cliente Uno"}') #> '{data,tasks}') i),
    'Banner directo | Creada y aprobada enseguida | Landing Black Friday | Tarea de Caro');
SELECT t.eq('list_tasks rechaza un estado que no existe y nombra approved entre los válidos',
    public.assistant_call((SELECT token FROM t.tok WHERE k = 'a1'), 'list_tasks', '{"status":"aprobada"}') #>> '{error,message}' ~ 'approved', true);
SELECT t.eq('las aprobadas cuentan como abiertas',
    (SELECT count(*)::int FROM jsonb_array_elements(public.assistant_call((SELECT token FROM t.tok WHERE k = 'a1'), 'list_tasks', '{"client":"Cliente Uno"}') #> '{data,tasks}') i
      WHERE i ->> 'status' = 'approved') >= 4, true);

-- ================================================================= estados
SELECT t.as_m('a2');
SELECT t.fails($$UPDATE public.task SET status = 'aprobada' WHERE id = '$$ || t.id('tk1') || $$'$$, 'task_status_check', 'un estado que no existe sigue fallando');
SELECT t.as_postgres();
SELECT t.eq('etiquetas', concat_ws(',', private.task_status_label('pending'), private.task_status_label('approved'), private.task_status_label('in_progress'),
    private.task_status_label('review'), private.task_status_label('done')), 'Pendiente,Aprobada,En curso,En revisión,Terminada');

ROLLBACK;
