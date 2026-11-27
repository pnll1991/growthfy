-- Asistente con IA · herramientas de ESCRITURA (create_client, update_client, create_project, log_hours, create_invoice, create_retainer_invoice, create_task, create_deal):
-- catálogo, alcance del token (un token de solo lectura no escribe), paridad de permisos con la app (quien no puede en la app, tampoco por IA), aislamiento entre
-- agencias, validación (listas anidadas, 16 KB), errores legibles, límite de cambios por hora (1000 desde 20261209000100_mcp_limits), auditoría y que la IA solo deja facturas en borrador. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql

CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
CREATE TABLE t.res (k text PRIMARY KEY, j jsonb);
GRANT ALL ON t.tok, t.res TO anon, authenticated, service_role;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
-- el resultado es un error con ese código y (opcional) ese fragmento de mensaje
CREATE FUNCTION t.err(j jsonb, code text, frag text DEFAULT '') RETURNS text LANGUAGE sql AS $$
    SELECT CASE WHEN j ->> 'ok' = 'false' AND j #>> '{error,code}' = code AND j #>> '{error,message}' ~* frag THEN 'ok' ELSE coalesce(j::text, 'null') END
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- tokens: a1 (dueña) con y sin escritura; a2 (account), a3 (especialista), a4 (finanzas) y a5 (solo lectura) con escritura; b1 (otra agencia) con escritura
SELECT t.as_m('a1'); INSERT INTO t.tok VALUES ('a1r', public.create_assistant_token('a1 lectura') ->> 'token'), ('a1', public.create_assistant_token('a1 escritura', 90, true) ->> 'token');
SELECT t.as_m('a2'); INSERT INTO t.tok VALUES ('a2', public.create_assistant_token('a2', 90, true) ->> 'token');
SELECT t.as_m('a3'); INSERT INTO t.tok VALUES ('a3', public.create_assistant_token('a3', 90, true) ->> 'token');
SELECT t.as_m('a4'); INSERT INTO t.tok VALUES ('a4', public.create_assistant_token('a4', 90, true) ->> 'token');
SELECT t.as_m('a5'); INSERT INTO t.tok VALUES ('a5', public.create_assistant_token('a5', 90, true) ->> 'token');
SELECT t.as_m('b1'); INSERT INTO t.tok VALUES ('b1', public.create_assistant_token('b1', 90, true) ->> 'token');

-- ---------------------------------------------------------------- catálogo y alcance
SELECT t.as_anon();
SELECT t.eq('assistant_tools: las 15 de escritura, después de las de lectura',
    (SELECT string_agg(e ->> 'name', ',' ORDER BY o) FROM jsonb_array_elements(public.assistant_tools()) WITH ORDINALITY z(e, o) WHERE (e -> 'read_only') = 'false'::jsonb),
    'create_client,update_client,create_project,log_hours,create_invoice,create_retainer_invoice,create_task,create_deal,set_deliverable_done,create_deliverable,set_task_ai_status,add_task_comment,update_task,delete_task,delete_tasks');
SELECT t.eq('30 en total (15 de lectura con get_task desde 20261211000100; 15 de escritura: set_task_ai_status y add_task_comment desde 20261212000100, update_task desde 20261215000100 en lugar de request_task_ai / cancel_task_ai, delete_task y delete_tasks desde 20261219000100)', jsonb_array_length(public.assistant_tools()), 30);
SELECT t.ok((SELECT bool_and(e ?& ARRAY['name', 'title', 'description', 'input_schema', 'read_only', 'requires'] AND e #>> '{input_schema,type}' = 'object'
                             AND (e #> '{input_schema,additionalProperties}') = 'false'::jsonb AND jsonb_typeof(e -> 'requires') = 'array' AND jsonb_array_length(e -> 'requires') = 1)
             FROM jsonb_array_elements(public.assistant_tools()) e WHERE (e -> 'read_only') = 'false'::jsonb), 'cada herramienta de escritura: forma, esquema cerrado y un permiso requerido');
SELECT t.eq('permiso que pide cada una', (SELECT string_agg((e ->> 'name') || '=' || (e #>> '{requires,0}'), ';' ORDER BY o) FROM jsonb_array_elements(public.assistant_tools()) WITH ORDINALITY z(e, o) WHERE (e -> 'read_only') = 'false'::jsonb),
    'create_client=clientes:manage;update_client=clientes:manage;create_project=proyectos:manage;log_hours=horas:own;create_invoice=facturacion:manage;create_retainer_invoice=facturacion:manage;create_task=tareas:manage;create_deal=crm:manage;set_deliverable_done=proyectos:view;create_deliverable=proyectos:manage;set_task_ai_status=tareas:view;add_task_comment=tareas:view;update_task=tareas:view;delete_task=tareas:manage;delete_tasks=tareas:manage');
SELECT t.as_postgres();
SELECT t.eq('scopes guardados', (SELECT string_agg(label || '=' || scopes::text, ',' ORDER BY label) FROM public.assistant_token WHERE label IN ('a1 lectura', 'a1 escritura')), 'a1 escritura={read,write},a1 lectura={read}');

SELECT t.as_anon();
SELECT t.eq('token de solo lectura: write_not_allowed', t.err(t.c('a1r', 'create_client', '{"name":"No debería"}'), 'write_not_allowed', 'solo lectura'), 'ok');
SELECT t.eq('y las lecturas siguen andando con ese token', t.c('a1r', 'search_clients', '{"q":"Cliente"}') ->> 'ok', 'true');
SELECT t.as_postgres();
SELECT t.eq('no se creó nada', (SELECT count(*)::int FROM public.client WHERE name = 'No debería'), 0);
SELECT t.eq('queda auditado el intento', (SELECT count(*)::int FROM public.ai_audit WHERE tool = 'create_client' AND error_code = 'write_not_allowed'), 1);

-- ---------------------------------------------------------------- create_client
SELECT t.as_anon();
INSERT INTO t.res VALUES ('cl1', t.c('a1', 'create_client', '{"name":"  Panadería La Espiga ","legal_name":"La Espiga SRL","cuit":"30712345671","industry":"Gastronomía","owner":"Beto"}'));
SELECT t.as_postgres();
SELECT t.eq('create_client: ok y devuelve el id', (SELECT j ->> 'ok' FROM t.res WHERE k = 'cl1'), 'true');
SELECT t.eq('valores por defecto de la agencia y nombre recortado', (SELECT concat_ws('/', name, legal_name, cuit, tax_condition, country, currency, status, started_on, industry) FROM public.client WHERE id = ((SELECT j #>> '{data,client,id}' FROM t.res WHERE k = 'cl1'))::uuid),
    'Panadería La Espiga/La Espiga SRL/30712345671/RI/AR/ARS/onboarding/2026-11-12/Gastronomía');
SELECT t.eq('el responsable se resolvió por nombre', (SELECT m.name FROM public.client c JOIN public.member m ON m.id = c.owner_id WHERE c.id = ((SELECT j #>> '{data,client,id}' FROM t.res WHERE k = 'cl1'))::uuid), 'Beto Account');
SELECT t.as_anon();
SELECT t.eq('mismo nombre (otra capitalización): conflict con el id', t.err(t.c('a1', 'create_client', '{"name":"panadería la espiga"}'), 'conflict', 'Ya existe un cliente con ese nombre'), 'ok');
SELECT t.eq('CUIT inválido: mensaje de la app', t.err(t.c('a1', 'create_client', '{"name":"Con CUIT malo","cuit":"20123456780"}'), 'invalid_args', 'CUIT no es válido'), 'ok');
SELECT t.eq('enum inválido (validador)', t.err(t.c('a1', 'create_client', '{"name":"X","status":"churned"}'), 'invalid_args', 'tiene que ser uno de'), 'ok');
SELECT t.eq('falta el nombre', t.err(t.c('a1', 'create_client', '{}'), 'invalid_args', 'Falta el campo'), 'ok');
SELECT t.eq('campo desconocido', t.err(t.c('a1', 'create_client', '{"name":"X","is_internal":true}'), 'invalid_args', 'Campo desconocido'), 'ok');
SELECT t.eq('responsable inexistente', t.err(t.c('a1', 'create_client', '{"name":"Sin dueño","owner":"Nadie Existe"}'), 'not_found', 'persona'), 'ok');
SELECT t.eq('especialista (sin clientes:manage): prohibido, igual que en la app', t.err(t.c('a3', 'create_client', '{"name":"Prohibido"}'), 'forbidden', '^No tenés permiso para crear clientes'), 'ok');
SELECT t.eq('finanzas tampoco', t.err(t.c('a4', 'create_client', '{"name":"Prohibido"}'), 'forbidden'), 'ok');
SELECT t.eq('solo lectura (rol) tampoco', t.err(t.c('a5', 'create_client', '{"name":"Prohibido"}'), 'forbidden'), 'ok');
SELECT t.eq('account manager sí', t.c('a2', 'create_client', '{"name":"Cliente del Account","currency":"usd","status":"active"}') #>> '{data,client,currency}', 'USD');
SELECT t.as_postgres();
SELECT t.eq('los rechazados no crearon filas', (SELECT count(*)::int FROM public.client WHERE name IN ('Con CUIT malo', 'X', 'Sin dueño', 'Prohibido')), 0);

-- ---------------------------------------------------------------- update_client
SELECT t.as_anon();
SELECT t.eq('update_client por nombre', t.c('a1', 'update_client', '{"client":"Panadería La Espiga","status":"active","health":"watch","notes":"Pidió más contenido"}') #>> '{data,client,health}', 'watch');
SELECT t.as_postgres();
SELECT t.eq('cambió solo lo pedido', (SELECT concat_ws('/', status, health, notes, industry, legal_name, cuit) FROM public.client WHERE name = 'Panadería La Espiga'), 'active/watch/Pidió más contenido/Gastronomía/La Espiga SRL/30712345671');
SELECT t.as_anon();
SELECT t.eq('null en un campo opcional lo limpia', t.c('a1', 'update_client', ('{"client":"' || (SELECT j #>> '{data,client,id}' FROM t.res WHERE k = 'cl1') || '","industry":null,"website":"https://laespiga.test"}')::jsonb) ->> 'ok', 'true');
SELECT t.eq('sin campos para cambiar', t.err(t.c('a1', 'update_client', '{"client":"Panadería La Espiga"}'), 'invalid_args', 'al menos un campo'), 'ok');
SELECT t.eq('cliente inexistente', t.err(t.c('a1', 'update_client', '{"client":"No existe este","notes":"x"}'), 'not_found'), 'ok');
SELECT t.eq('nombre ambiguo', t.err(t.c('a1', 'update_client', '{"client":"Cliente","notes":"x"}'), 'ambiguous', 'usá el id'), 'ok');
SELECT t.eq('el cliente interno no se toca', t.err(t.c('a1', 'update_client', '{"client":"Norte","notes":"x"}'), 'not_found'), 'ok');
SELECT t.eq('especialista: prohibido', t.err(t.c('a3', 'update_client', '{"client":"Panadería La Espiga","notes":"x"}'), 'forbidden'), 'ok');
SELECT t.as_postgres();
SELECT t.eq('la ficha quedó con website y sin rubro', (SELECT concat_ws('/', website, coalesce(industry, '(vacío)')) FROM public.client WHERE name = 'Panadería La Espiga'), 'https://laespiga.test/(vacío)');
SELECT t.as_anon();
SELECT t.eq('otra agencia no ve ni edita este cliente', t.err(t.c('b1', 'update_client', ('{"client":"' || (SELECT j #>> '{data,client,id}' FROM t.res WHERE k = 'cl1') || '","notes":"intruso"}')::jsonb), 'not_found'), 'ok');
SELECT t.as_postgres();
SELECT t.eq('y no cambió', (SELECT notes FROM public.client WHERE name = 'Panadería La Espiga'), 'Pidió más contenido');

-- ---------------------------------------------------------------- create_project
SELECT t.as_anon();
INSERT INTO t.res VALUES ('pr1', t.c('a1', 'create_project', '{"client":"Panadería La Espiga","name":"Retainer La Espiga","kind":"retainer","fee_cents":8000000,"hours_budget_minutes":900,"pricing":"hourly","start_on":"2026-10-01"}'));
SELECT t.as_postgres();
SELECT t.eq('create_project retainer: ok', (SELECT j ->> 'ok' FROM t.res WHERE k = 'pr1'), 'true');
SELECT t.eq('hereda la moneda del cliente, un retainer es siempre de precio fijo', (SELECT concat_ws('/', currency, kind, pricing, fee_cents, hours_budget_minutes, start_on) FROM public.project WHERE id = ((SELECT j #>> '{data,project,id}' FROM t.res WHERE k = 'pr1'))::uuid), 'ARS/retainer/fixed/8000000/900/2026-10-01');
SELECT t.eq('el disparador creó el primer fee del historial', (SELECT concat_ws('/', effective_on, fee_cents) FROM public.project_fee WHERE project_id = ((SELECT j #>> '{data,project,id}' FROM t.res WHERE k = 'pr1'))::uuid), '2026-10-01/8000000');
SELECT t.as_anon();
SELECT t.eq('puntual por hora sin tarifa: mensaje de la app', t.err(t.c('a1', 'create_project', '{"client":"Panadería La Espiga","name":"Landing","kind":"one_off","pricing":"hourly"}'), 'invalid_args', 'tarifa por hora'), 'ok');
SELECT t.eq('fin antes del inicio', t.err(t.c('a1', 'create_project', '{"client":"Panadería La Espiga","name":"Landing","kind":"one_off","start_on":"2026-11-10","end_on":"2026-11-01"}'), 'invalid_args', 'fecha de fin'), 'ok');
SELECT t.eq('cliente inexistente', t.err(t.c('a1', 'create_project', '{"client":"Fantasma","name":"X","kind":"one_off"}'), 'not_found'), 'ok');
SELECT t.eq('puntual de precio fijo', t.c('a2', 'create_project', '{"client":"Panadería La Espiga","name":"Landing","kind":"one_off","fee_cents":9000000}') #>> '{data,project,kind}', 'one_off');
SELECT t.eq('especialista: prohibido', t.err(t.c('a3', 'create_project', '{"client":"Panadería La Espiga","name":"X","kind":"one_off"}'), 'forbidden'), 'ok');

-- ---------------------------------------------------------------- log_hours
SELECT t.as_anon();
INSERT INTO t.res VALUES ('h1', t.c('a3', 'log_hours', '{"project":"Retainer Uno","minutes":90,"note":"Reunión de kickoff","date":"2026-11-10"}'));
SELECT t.as_postgres();
SELECT t.eq('log_hours: ok', (SELECT j ->> 'ok' FROM t.res WHERE k = 'h1'), 'true');
SELECT t.eq('a nombre de quien tiene el token, facturable por defecto, con la tarifa de esa persona',
    (SELECT concat_ws('/', member_id = t.id('a3'), project_id = t.id('p1'), date, minutes, billable, note, cost_rate_cents, bill_rate_cents) FROM public.time_entry WHERE id = ((SELECT j #>> '{data,time_entry,id}' FROM t.res WHERE k = 'h1'))::uuid),
    't/t/2026-11-10/90/t/Reunión de kickoff/600000/2000000');
SELECT t.as_anon();
SELECT t.eq('por defecto, hoy', t.c('a3', 'log_hours', '{"project":"Retainer Uno","minutes":30,"billable":false}') #>> '{data,time_entry,date}', '2026-11-12');
SELECT t.eq('cargar horas de otra persona sin horas:manage_all: prohibido', t.err(t.c('a3', 'log_hours', '{"project":"Retainer Uno","minutes":30,"member":"Beto"}'), 'forbidden', 'otra persona'), 'ok');
SELECT t.eq('la dueña sí puede cargarlas a Caro', t.c('a1', 'log_hours', '{"project":"Retainer Uno","minutes":45,"member":"Caro Especialista","date":"2026-11-09"}') #>> '{data,time_entry,member_id}', t.id('a3')::text);
SELECT t.eq('fecha futura', t.err(t.c('a3', 'log_hours', '{"project":"Retainer Uno","minutes":30,"date":"2026-12-24"}'), 'invalid_args', 'futura'), 'ok');
SELECT t.eq('0 minutos (validador)', t.err(t.c('a3', 'log_hours', '{"project":"Retainer Uno","minutes":0}'), 'invalid_args', 'al menos 1'), 'ok');
SELECT t.eq('más de 24 h', t.err(t.c('a3', 'log_hours', '{"project":"Retainer Uno","minutes":1441}'), 'invalid_args', 'como máximo 1440'), 'ok');
SELECT t.eq('minutos con decimales', t.err(t.c('a3', 'log_hours', '{"project":"Retainer Uno","minutes":1.5}'), 'invalid_args', 'entero'), 'ok');
SELECT t.eq('proyecto inexistente', t.err(t.c('a3', 'log_hours', '{"project":"Sin proyecto","minutes":30}'), 'not_found'), 'ok');
SELECT t.eq('proyecto de otra agencia', t.err(t.c('a3', 'log_hours', ('{"project":"' || t.id('pb1') || '","minutes":30}')::jsonb), 'not_found'), 'ok');
SELECT t.eq('rol de solo lectura (sin horas:own): prohibido', t.err(t.c('a5', 'log_hours', '{"project":"Retainer Uno","minutes":30}'), 'forbidden', '^No tenés permiso para cargar horas'), 'ok');
SELECT t.eq('a2 (view_all implica own) puede cargar las suyas', t.c('a2', 'log_hours', '{"project":"Retainer Uno","minutes":20}') ->> 'ok', 'true');

-- ---------------------------------------------------------------- create_invoice (siempre borrador)
SELECT t.as_anon();
INSERT INTO t.res VALUES ('inv1', t.c('a1', 'create_invoice', '{"client":"Panadería La Espiga","due_date":"2026-12-10","notes":"Gracias","lines":[{"description":"Diseño de landing","quantity":2,"unit_cents":500000},{"description":"Hosting anual","unit_cents":120000}]}'));
SELECT t.as_postgres();
SELECT t.eq('create_invoice: ok', (SELECT j ->> 'ok' FROM t.res WHERE k = 'inv1'), 'true');
SELECT t.eq('borrador, tipo A (agencia RI → cliente RI) con IVA 21%', (SELECT concat_ws('/', j #>> '{data,invoice,status}', j #>> '{data,invoice,fiscal_type}', j #>> '{data,invoice,tax_pct}') FROM t.res WHERE k = 'inv1'), 'draft/A/21.00');
SELECT t.eq('subtotal = 2×5000 + 1200 (centavos), IVA y total', (SELECT concat_ws('/', j #>> '{data,invoice,subtotal_cents}', j #>> '{data,invoice,tax_cents}', j #>> '{data,invoice,total_cents}', j #>> '{data,invoice,lines}') FROM t.res WHERE k = 'inv1'), '1120000/235200/1355200/2');
SELECT t.eq('en la base: sin número ni fecha de emisión (no se emitió)', (SELECT concat_ws('/', status, coalesce(number::text, '(sin número)'), coalesce(issue_date::text, '(sin fecha)'), due_date, currency, notes, total_cents) FROM public.invoice WHERE id = ((SELECT j #>> '{data,invoice,id}' FROM t.res WHERE k = 'inv1'))::uuid),
    'draft/(sin número)/(sin fecha)/2026-12-10/ARS/Gracias/1355200');
SELECT t.eq('las líneas, con importe = cantidad × unitario', (SELECT string_agg(description || '=' || amount_cents || '/' || kind, ',' ORDER BY created_at, description) FROM public.invoice_line WHERE invoice_id = ((SELECT j #>> '{data,invoice,id}' FROM t.res WHERE k = 'inv1'))::uuid),
    'Diseño de landing=1000000/other,Hosting anual=120000/other');
SELECT t.as_anon();
SELECT t.eq('IVA forzado a 0 (exportación de servicios)', t.c('a4', 'create_invoice', '{"client":"Panadería La Espiga","tax_pct":0,"lines":[{"description":"Servicio","unit_cents":100000}]}') #>> '{data,invoice,total_cents}', '100000');
SELECT t.eq('account manager (facturacion:view, sin manage): prohibido', t.err(t.c('a2', 'create_invoice', '{"client":"Panadería La Espiga","lines":[{"description":"X","unit_cents":1}]}'), 'forbidden', 'crear facturas'), 'ok');
SELECT t.eq('lista vacía', t.err(t.c('a1', 'create_invoice', '{"client":"Panadería La Espiga","lines":[]}'), 'invalid_args', 'al menos 1'), 'ok');
SELECT t.eq('falta un dato de la segunda línea (mensaje con la posición)', t.err(t.c('a1', 'create_invoice', '{"client":"Panadería La Espiga","lines":[{"description":"A","unit_cents":1},{"description":"B"}]}'), 'invalid_args', 'lines\[2\]\.unit_cents'), 'ok');
SELECT t.eq('campo extra dentro de una línea', t.err(t.c('a1', 'create_invoice', '{"client":"Panadería La Espiga","lines":[{"description":"A","unit_cents":1,"kind":"fee"}]}'), 'invalid_args', 'Campo desconocido'), 'ok');
SELECT t.eq('más de 30 líneas', t.err(t.c('a1', 'create_invoice', jsonb_build_object('client', 'Panadería La Espiga', 'lines', (SELECT jsonb_agg(jsonb_build_object('description', 'L' || g, 'unit_cents', 1)) FROM generate_series(1, 31) g))), 'invalid_args', 'hasta 30'), 'ok');
SELECT t.eq('importe negativo', t.err(t.c('a1', 'create_invoice', '{"client":"Panadería La Espiga","lines":[{"description":"A","unit_cents":-5}]}'), 'invalid_args', 'al menos 0'), 'ok');
SELECT t.eq('un pedido grande (30 líneas de 250 caracteres, ~9 KB) entra: el límite de escritura es 16 KB',
    t.c('a1', 'create_invoice', jsonb_build_object('client', 'Panadería La Espiga', 'lines', (SELECT jsonb_agg(jsonb_build_object('description', repeat('d', 250), 'unit_cents', 100)) FROM generate_series(1, 30)))) #>> '{data,invoice,lines}', '30');
SELECT t.as_postgres();
SELECT t.eq('ninguna factura creada por IA quedó emitida', (SELECT count(*)::int FROM public.invoice WHERE client_id = (SELECT id FROM public.client WHERE name = 'Panadería La Espiga') AND status <> 'draft'), 0);

-- ---------------------------------------------------------------- create_retainer_invoice
SELECT t.as_anon();
INSERT INTO t.res VALUES ('ri1', t.c('a1', 'create_retainer_invoice', '{"project":"Retainer La Espiga","month":"2026-10"}'));
SELECT t.as_postgres();
SELECT t.eq('fee de octubre: borrador con una línea fee, mismo cálculo que la app', (SELECT concat_ws('/', j #>> '{data,invoice,status}', j #>> '{data,invoice,fiscal_type}', j #>> '{data,invoice,subtotal_cents}', j #>> '{data,invoice,total_cents}', j #>> '{data,invoice,lines}') FROM t.res WHERE k = 'ri1'),
    'draft/A/8000000/9680000/1');
SELECT t.eq('la línea es kind=fee del período', (SELECT concat_ws('/', kind, period) FROM public.invoice_line WHERE invoice_id = ((SELECT j #>> '{data,invoice,id}' FROM t.res WHERE k = 'ri1'))::uuid), 'fee/2026-10-01');
SELECT t.as_anon();
SELECT t.eq('el mismo mes otra vez: conflict', t.err(t.c('a1', 'create_retainer_invoice', '{"project":"Retainer La Espiga","month":"2026-10"}'), 'conflict', 'ya está'), 'ok');
SELECT t.eq('un mes en que el retainer no corre', t.err(t.c('a1', 'create_retainer_invoice', '{"project":"Retainer La Espiga","month":"2026-08"}'), 'invalid_args', 'no corre'), 'ok');
SELECT t.eq('un proyecto puntual no se factura por mes', t.err(t.c('a1', 'create_retainer_invoice', '{"project":"Landing","month":"2026-11"}'), 'invalid_args', 'retainers'), 'ok');
SELECT t.eq('mes mal escrito (validador)', t.err(t.c('a1', 'create_retainer_invoice', '{"project":"Retainer La Espiga","month":"2026-13"}'), 'invalid_args', 'formato'), 'ok');
SELECT t.eq('sin facturacion:manage: prohibido', t.err(t.c('a2', 'create_retainer_invoice', '{"project":"Retainer La Espiga","month":"2026-11"}'), 'forbidden'), 'ok');

-- ---------------------------------------------------------------- create_task
SELECT t.as_anon();
INSERT INTO t.res VALUES ('tk1', t.c('a2', 'create_task', '{"title":"Armar calendario de contenidos","project":"Retainer La Espiga","assignee":"Caro","end_date":"2026-11-20","priority":"high","estimate_minutes":120}'));
SELECT t.as_postgres();
SELECT t.eq('create_task: ok', (SELECT j ->> 'ok' FROM t.res WHERE k = 'tk1'), 'true');
SELECT t.eq('asignada a Caro, creada por Beto, en el proyecto', (SELECT concat_ws('/', assigned_to = t.id('a3'), created_by = t.id('a2'), project_id = (SELECT id FROM public.project WHERE name = 'Retainer La Espiga'), priority, end_date, status, estimate_minutes)
                                                                  FROM public.task WHERE id = ((SELECT j #>> '{data,task,id}' FROM t.res WHERE k = 'tk1'))::uuid), 't/t/t/high/2026-11-20/pending/120');
SELECT t.as_anon();
SELECT t.eq('prioridad por defecto normal', t.c('a2', 'create_task', '{"title":"Otra"}') #>> '{data,task,priority}', 'normal');
SELECT t.eq('especialista (solo tareas:view): prohibido', t.err(t.c('a3', 'create_task', '{"title":"X"}'), 'forbidden', 'crear tareas'), 'ok');
SELECT t.eq('fin antes del inicio', t.err(t.c('a2', 'create_task', '{"title":"X","start_date":"2026-11-10","end_date":"2026-11-01"}'), 'invalid_args', 'fecha de fin'), 'ok');
SELECT t.eq('persona inexistente', t.err(t.c('a2', 'create_task', '{"title":"X","assignee":"Fulano Inexistente"}'), 'not_found'), 'ok');

-- ---------------------------------------------------------------- create_deal
SELECT t.as_anon();
INSERT INTO t.res VALUES ('d1', t.c('a2', 'create_deal', '{"title":"Rediseño web Ferretería Sur","company":"Ferretería Sur","contact_name":"Marta","contact_email":"marta@sur.test","stage":"proposal","value_cents":15000000,"value_kind":"one_off","source":"referral"}'));
SELECT t.as_postgres();
SELECT t.eq('create_deal: probabilidad por defecto de la etapa y moneda de reporte', (SELECT concat_ws('/', stage, probability, currency, value_kind, value_cents, company_name, source, coalesce(client_id::text, '(sin cliente)')) FROM public.deal WHERE id = ((SELECT j #>> '{data,deal,id}' FROM t.res WHERE k = 'd1'))::uuid),
    'proposal/50/USD/one_off/15000000/Ferretería Sur/referral/(sin cliente)');
SELECT t.as_anon();
SELECT t.eq('de un cliente existente', t.c('a2', 'create_deal', '{"title":"Ampliar retainer","client":"Panadería La Espiga","value_cents":2000000,"probability":40}') #>> '{data,deal,probability}', '40');
SELECT t.eq('sin cliente ni empresa', t.err(t.c('a2', 'create_deal', '{"title":"Huérfana"}'), 'invalid_args', 'cliente existente'), 'ok');
SELECT t.eq('email inválido: regla de la base con su nombre', t.err(t.c('a2', 'create_deal', '{"title":"Mala","company":"X","contact_email":"no-es-email"}'), 'invalid_args', 'deal_contact_email_check'), 'ok');
SELECT t.eq('finanzas (solo crm:view): prohibido', t.err(t.c('a4', 'create_deal', '{"title":"Nueva","company":"X"}'), 'forbidden', 'crear oportunidades'), 'ok');

-- ---------------------------------------------------------------- límite de escritura: 1000 por hora y por token (60 antes de 20261209000100_mcp_limits)
SELECT t.as_postgres();
INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, duration_ms)
SELECT t.id('A'), t.id('a2'), (SELECT id FROM public.assistant_token WHERE label = 'a2'), 'create_task', '{}', true, 1 FROM generate_series(1, 1000);
SELECT t.as_anon();
SELECT t.eq('con 1000 cambios en la última hora: rate_limited (20261209000100_mcp_limits; antes 60)', t.err(t.c('a2', 'create_task', '{"title":"Una más"}'), 'rate_limited', 'máximo 1000 por hora'), 'ok');
SELECT t.eq('las lecturas de ese token siguen andando (el tope de lecturas es otro)', t.c('a2', 'list_alerts') ->> 'ok', 'true');
SELECT t.eq('otro token de escritura no se ve afectado', t.c('a1', 'update_client', '{"client":"Panadería La Espiga","health":"good"}') ->> 'ok', 'true');
SELECT t.as_postgres();
SELECT t.eq('no se creó la tarea rechazada', (SELECT count(*)::int FROM public.task WHERE title = 'Una más'), 0);

-- ---------------------------------------------------------------- auditoría y restauración del rol
SELECT t.as_postgres();
SELECT t.eq('cada escritura exitosa deja su fila ok (con el token)', (SELECT count(*)::int FROM public.ai_audit WHERE tool = 'create_client' AND ok AND token_id = (SELECT id FROM public.assistant_token WHERE label = 'a1 escritura')), 1);
SELECT t.eq('las rechazadas por permiso quedan con forbidden', (SELECT count(*)::int > 0 FROM public.ai_audit WHERE tool = 'create_client' AND error_code = 'forbidden'), true);
SELECT t.eq('las inválidas quedan con invalid_args', (SELECT count(*)::int > 0 FROM public.ai_audit WHERE tool = 'create_invoice' AND error_code = 'invalid_args'), true);
SELECT t.eq('ninguna quedó «pending»', (SELECT count(*)::int FROM public.ai_audit WHERE error_code = 'pending'), 0);
SELECT t.eq('un pedido enorme se audita solo con la marca _truncated (no se guarda entero)', (SELECT count(*)::int FROM public.ai_audit WHERE tool = 'create_invoice' AND ok AND args = '{"_truncated": true}'::jsonb), 1);
SELECT t.as_anon();
SELECT t.eq('el rol y las claims vuelven a ser los de quien llamó (anon)', current_user::text || '/' || (current_setting('request.jwt.claims')::jsonb ->> 'role'), 'anon/anon');
SELECT t.fails($$SELECT assistant.t_create_client('{"name":"directo"}')$$, 'permission denied', 'anon no ejecuta una herramienta de escritura directamente');
SELECT t.fails($$SELECT assistant.resolve_client('x')$$, 'permission denied', 'ni los ayudantes');
SELECT t.fails($$SELECT assistant.catalog_write()$$, 'permission denied', 'ni el catálogo');

ROLLBACK;
