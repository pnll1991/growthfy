-- Entregables en el asistente (20261129000100_assistant_deliverables.sql): list_deliverables, set_deliverable_done y create_deliverable
-- con los permisos de cada persona, los mismos números que la app y aislamiento entre agencias. Hoy = 2026-11-12.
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
CREATE TABLE t.r (k text PRIMARY KEY, j jsonb);
GRANT ALL ON t.r TO anon, authenticated;
CREATE FUNCTION t.dl(k text, args jsonb DEFAULT '{}'::jsonb) RETURNS text LANGUAGE sql AS $$
    SELECT coalesce(string_agg(concat_ws('/', p ->> 'project', p ->> 'kind', p ->> 'planned', p ->> 'done', p ->> 'pct', p ->> 'elapsed_pct', p ->> 'pace'), ' | ' ORDER BY o), '(nada)')
      FROM jsonb_array_elements(t.c(k, 'list_deliverables', args) #> '{data,projects}') WITH ORDINALITY z(p, o) $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

SELECT t.as_m('a1'); INSERT INTO t.tok VALUES ('a1r', public.create_assistant_token('a1 lectura') ->> 'token'), ('a1', public.create_assistant_token('a1', 90, true) ->> 'token');
SELECT t.as_m('a3'); INSERT INTO t.tok VALUES ('a3', public.create_assistant_token('a3', 90, true) ->> 'token');
SELECT t.as_m('a5'); INSERT INTO t.tok VALUES ('a5', public.create_assistant_token('a5', 90, true) ->> 'token');
SELECT t.as_m('b1'); INSERT INTO t.tok VALUES ('b1', public.create_assistant_token('b1', 90, true) ->> 'token');

-- Puntual de Caro (a3, especialista): 1/10 → 30/11. El mensual «Retainer Uno» es de Beto (a2).
SELECT t.as_postgres();
INSERT INTO public.project (id, tenant_id, client_id, name, kind, currency, fee_cents, start_on, end_on, owner_id)
VALUES (t.set_id('px', gen_random_uuid()), t.id('A'), t.id('c1'), 'Sitio Uno', 'one_off', 'ARS', 5000000, '2026-10-01', '2026-11-30', t.id('a3'));
SELECT t.as_anon();

-- ---------------------------------------------------------------- create_deliverable
INSERT INTO t.r SELECT 'd1', t.c('a1', 'create_deliverable', '{"project":"Retainer Uno","name":" Posteos ","quantity":12}') AS j;
SELECT t.eq('la dueña suma un entregable al mensual (cantidad por mes)', (SELECT concat_ws('/', j #>> '{data,created}', j #>> '{data,deliverable,name}', j #>> '{data,deliverable,quantity}', j #>> '{data,deliverable,per}', j #>> '{data,project}') FROM t.r), 'true/Posteos/12/month/Retainer Uno');
INSERT INTO t.r SELECT 'd2', t.c('a1', 'create_deliverable', '{"project":"Retainer Uno","name":"Reporte mensual","quantity":1}');
INSERT INTO t.r SELECT 'dx', t.c('a1', 'create_deliverable', jsonb_build_object('project', t.id('px'), 'name', 'Páginas', 'quantity', 10));
SELECT t.eq('en un puntual la cantidad es el total', (SELECT j #>> '{data,deliverable,per}' FROM t.r WHERE k = 'dx'), 'project');
SELECT t.eq('la especialista no cambia lo pactado', t.err(t.c('a3', 'create_deliverable', '{"project":"Sitio Uno","name":"Extra","quantity":1}'), 'forbidden', 'cambiar los entregables'), 'ok');
SELECT t.eq('token de solo lectura no escribe', t.err(t.c('a1r', 'create_deliverable', '{"project":"Retainer Uno","name":"X","quantity":1}'), 'write_not_allowed'), 'ok');
SELECT t.eq('cantidad fuera de rango', t.err(t.c('a1', 'create_deliverable', '{"project":"Retainer Uno","name":"X","quantity":0}'), 'invalid_args'), 'ok');
SELECT t.eq('proyecto que no existe', t.err(t.c('a1', 'create_deliverable', '{"project":"Nadie","name":"X","quantity":1}'), 'not_found'), 'ok');
SELECT t.eq('otra agencia no llega al proyecto', t.err(t.c('b1', 'create_deliverable', jsonb_build_object('project', t.id('p1'), 'name', 'X', 'quantity', 1)), 'not_found'), 'ok');

-- ---------------------------------------------------------------- set_deliverable_done
SELECT t.eq('quien gestiona proyectos marca lo entregado (total del mes)', t.c('a1', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"posteos","done":6}') #>> '{data,deliverable}',
    jsonb_build_object('id', (SELECT (j #>> '{data,deliverable,id}')::uuid FROM t.r WHERE k = 'd1'), 'name', 'Posteos', 'quantity', 12, 'done', 6, 'month', '2026-11-01')::text);
SELECT t.eq('octubre, por parte del nombre', t.c('a1', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"Post","done":14,"month":"2026-10"}') #>> '{data,deliverable,done}', '14');
SELECT t.eq('la responsable del proyecto marca aunque no gestione proyectos', t.c('a3', 'set_deliverable_done', '{"project":"Sitio Uno","deliverable":"Páginas","done":2,"month":"2026-10"}') #>> '{data,updated}', 'true');
SELECT t.eq('pero no en un proyecto ajeno', t.err(t.c('a3', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"Posteos","done":9}'), 'forbidden', 'marcar entregables de este proyecto'), 'ok');
SELECT t.eq('solo lectura (rol): tampoco', t.err(t.c('a5', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"Posteos","done":9}'), 'forbidden', 'marcar entregables'), 'ok');
SELECT t.eq('token de solo lectura', t.err(t.c('a1r', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"Posteos","done":9}'), 'write_not_allowed'), 'ok');
SELECT t.eq('entregable que no existe', t.err(t.c('a1', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"Videos","done":1}'), 'not_found', 'list_deliverables'), 'ok');
SELECT t.eq('nombre ambiguo', t.err(t.c('a1', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"e","done":1}'), 'ambiguous', 'varios entregables'), 'ok');
SELECT t.eq('un entregable de otro proyecto no vale', t.err(t.c('a1', 'set_deliverable_done', jsonb_build_object('project', 'Retainer Uno', 'deliverable', (SELECT j #>> '{data,deliverable,id}' FROM t.r WHERE k = 'dx'), 'done', 1)), 'not_found'), 'ok');
SELECT t.eq('mes futuro', t.err(t.c('a1', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"Posteos","done":1,"month":"2026-12"}'), 'invalid_args', 'mes futuro'), 'ok');
SELECT t.eq('negativo', t.err(t.c('a1', 'set_deliverable_done', '{"project":"Retainer Uno","deliverable":"Posteos","done":-1}'), 'invalid_args'), 'ok');
SELECT t.as_postgres();
SELECT t.eq('los rechazos no escribieron nada', (SELECT jsonb_object_agg(d.name || '/' || l.period, l.done)
    FROM public.deliverable_log l JOIN public.project_deliverable d ON d.id = l.deliverable_id),
    '{"Páginas/2026-10-01":2,"Posteos/2026-10-01":14,"Posteos/2026-11-01":6}'::jsonb);
SELECT t.as_anon();

-- ---------------------------------------------------------------- list_deliverables (mismos números que la app: 37_deliverables / tests/deliverables.test.mjs)
SELECT t.eq('los atrasados primero', t.dl('a1'), 'Sitio Uno/one_off/10/2/20.0/70.5/behind | Retainer Uno/retainer/13/6/46.2/40.0/ok');
SELECT t.eq('mes y cliente en la respuesta', (SELECT (j #>> '{data,month}') || '/' || (j #>> '{data,projects,0,client}') FROM (SELECT t.c('a1', 'list_deliverables') AS j) x), '2026-11-01/Cliente Uno');
SELECT t.eq('detalle por entregable, en orden', (SELECT string_agg((i ->> 'name') || '=' || (i ->> 'done') || '/' || (i ->> 'quantity'), ',' ORDER BY o)
    FROM jsonb_array_elements(t.c('a1', 'list_deliverables', '{"project":"Retainer Uno"}') #> '{data,projects,0,items}') WITH ORDINALITY z(i, o)), 'Posteos=6/12,Reporte mensual=0/1');
SELECT t.eq('un mes cerrado: pasarse en uno no tapa el que falta', t.dl('a1', '{"project":"Retainer Uno","month":"2026-10"}'), 'Retainer Uno/retainer/13/14/92.3/100.0/ok');
SELECT t.eq('solo los atrasados', t.dl('a1', '{"only_behind":true}'), 'Sitio Uno/one_off/10/2/20.0/70.5/behind');
SELECT t.eq('por cliente', t.dl('a1', '{"client":"Cliente Uno","limit":1}'), 'Sitio Uno/one_off/10/2/20.0/70.5/behind');
SELECT t.eq('un proyecto sin entregables no aparece', t.dl('a1', jsonb_build_object('project', t.id('p_internal_A'))), '(nada)');
SELECT t.eq('la especialista (proyectos:view) lo ve con un token de solo lectura o de escritura', t.dl('a3', '{"only_behind":true}'), 'Sitio Uno/one_off/10/2/20.0/70.5/behind');
SELECT t.eq('otra agencia no ve nada', t.dl('b1'), '(nada)');
SELECT t.eq('ni pidiendo el proyecto por id', t.err(t.c('b1', 'list_deliverables', jsonb_build_object('project', t.id('p1'))), 'not_found'), 'ok');
SELECT t.eq('mes mal escrito', t.err(t.c('a1', 'list_deliverables', '{"month":"2026-13"}'), 'invalid_args'), 'ok');
SELECT t.as_postgres(); UPDATE public.member SET denies = ARRAY['proyectos:view'] WHERE id = t.id('a5');
SELECT t.as_anon();
SELECT t.eq('sin proyectos:view: prohibido', t.err(t.c('a5', 'list_deliverables'), 'forbidden', 'ver los proyectos'), 'ok');
SELECT t.as_postgres();
SELECT t.eq('todo quedó auditado, las escrituras también', (SELECT count(*) FILTER (WHERE tool = 'list_deliverables') || '/' || count(*) FILTER (WHERE tool = 'set_deliverable_done' AND ok) || '/' || count(*) FILTER (WHERE tool = 'create_deliverable' AND ok)
    FROM public.ai_audit WHERE tenant_id = t.id('A')), '10/3/3');

ROLLBACK;
