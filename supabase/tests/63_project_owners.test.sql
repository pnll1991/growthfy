-- Dos responsables por proyecto (20261222000100_project_owners): owner_id es el principal y co_owner_id el segundo, opcional.
-- Lo que se prueba: el responsable de siempre queda; quién puede cambiarlos (proyectos:manage, por RLS, como cualquier dato del proyecto);
-- las reglas de la base (sin principal el segundo pasa a principal, la misma persona dos veces queda una, de la misma agencia, borrar al
-- principal promueve al segundo); y que donde «ser responsable» cuenta, cuenta cualquiera de los dos: alertas, marcar entregables, resumen
-- semanal, Inicio (agency_metrics), importar y el MCP (create_project con `co_owner`, `owners` en las respuestas). Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated, service_role;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
CREATE FUNCTION t.owners(p uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT coalesce(m1.name, '-') || '|' || coalesce(m2.name, '-')
      FROM public.project x LEFT JOIN public.member m1 ON m1.id = x.owner_id LEFT JOIN public.member m2 ON m2.id = x.co_owner_id WHERE x.id = p
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- ---------------------------------------------------------------- compatibilidad
SELECT t.eq('el responsable de siempre sigue siéndolo (principal) y no hay segundo', t.owners(t.id('p1')), 'Beto Account|-');
SELECT t.ok(EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'project_co_owner_check'), 'CHECK project_co_owner_check');

-- ---------------------------------------------------------------- quién los cambia
SELECT t.as_m('a1');   -- dueña
UPDATE public.project SET co_owner_id = t.id('a3') WHERE id = t.id('p1');
SELECT t.eq('la dueña suma un segundo responsable', t.owners(t.id('p1')), 'Beto Account|Caro Especialista');
SELECT t.eq('co_owner_id se lee (grant por columna de 20261218000100_no_money)',
    t.val($$SELECT co_owner_id::text FROM public.project WHERE id = '$$ || t.id('p1') || $$'$$), t.id('a3')::text);
SELECT t.as_m('a3');   -- especialista: proyectos:view, sin manage (aunque ahora es responsable)
UPDATE public.project SET co_owner_id = t.id('a6') WHERE id = t.id('p1');
UPDATE public.project SET owner_id = t.id('a3') WHERE id = t.id('p1');
SELECT t.eq('sin proyectos:manage no cambia responsables, ni siendo uno de ellos', t.owners(t.id('p1')), 'Beto Account|Caro Especialista');
SELECT t.as_m('a5');   -- solo lectura
UPDATE public.project SET co_owner_id = NULL WHERE id = t.id('p1');
SELECT t.eq('solo lectura tampoco', t.owners(t.id('p1')), 'Beto Account|Caro Especialista');

SELECT t.as_m('a2');   -- account: proyectos:*
INSERT INTO public.project (id, client_id, name, kind, currency, fee_cents, pricing, start_on, co_owner_id)
VALUES (t.set_id('pq', gen_random_uuid()), t.id('c1'), 'Landing', 'one_off', 'ARS', 100000, 'fixed', '2026-11-01', t.id('a6'));
SELECT t.eq('sin principal, el segundo pasa a ser el principal', t.owners(t.id('pq')), 'Fede Diseño|-');
UPDATE public.project SET co_owner_id = t.id('a6') WHERE id = t.id('pq');
SELECT t.eq('la misma persona dos veces queda una sola vez', t.owners(t.id('pq')), 'Fede Diseño|-');
UPDATE public.project SET co_owner_id = t.id('a3') WHERE id = t.id('pq');
UPDATE public.project SET owner_id = NULL WHERE id = t.id('pq');
SELECT t.eq('sacar al principal deja al segundo como principal', t.owners(t.id('pq')), 'Caro Especialista|-');
SELECT t.fails($$UPDATE public.project SET co_owner_id = '$$ || t.id('b1') || $$' WHERE id = '$$ || t.id('pq') || $$'$$, 'La persona no existe en esta agencia',
    'el segundo responsable tiene que ser de la agencia');

SELECT t.as_postgres();
INSERT INTO public.member (id, tenant_id, name, email, role_id) VALUES (t.set_id('x1', gen_random_uuid()), t.id('A'), 'Ex Equipo', 'ex@norte.test', t.id('role_SPECIALIST'));
UPDATE public.project SET owner_id = t.id('x1'), co_owner_id = t.id('a6') WHERE id = t.id('pq');
DELETE FROM public.member WHERE id = t.id('x1');
SELECT t.eq('si se borra la persona principal, el segundo pasa a principal', t.owners(t.id('pq')), 'Fede Diseño|-');

-- ---------------------------------------------------------------- alertas (contrato por vencer del retainer p1)
UPDATE public.project SET end_on = '2026-11-30' WHERE id = t.id('p1');
SELECT t.as_m('a3');
SELECT t.ok(EXISTS (SELECT 1 FROM public.current_alerts() a WHERE a ->> 'rule' = 'contract_ending' AND a ->> 'entity_id' = t.id('p1')::text),
    'el segundo responsable recibe las alertas del proyecto');
SELECT t.as_m('a6');
SELECT t.ok(NOT EXISTS (SELECT 1 FROM public.current_alerts() a WHERE a ->> 'entity_id' = t.id('p1')::text), 'quien no es responsable (ni gestiona proyectos), no');

-- ---------------------------------------------------------------- entregables
SELECT t.as_m('a1');
INSERT INTO public.project_deliverable (id, project_id, name, quantity) VALUES (t.set_id('d1', gen_random_uuid()), t.id('p1'), 'Posteos', 12);
SELECT t.as_m('a3');
SELECT t.eq('el segundo responsable marca entregables', public.set_deliverable_done(t.id('d1'), '2026-11-01', 4), 4);
SELECT t.as_m('a6');
SELECT t.fails($$SELECT public.set_deliverable_done(t.id('d1'), '2026-11-01', 5)$$, 'No tenés permiso para marcar entregables', 'quien no es responsable, no');

-- ---------------------------------------------------------------- resumen semanal
SELECT t.as_postgres();
SELECT t.eq('el resumen semanal del segundo responsable trae su proyecto',
    (SELECT (d ->> 'scope') || '|' || (SELECT string_agg(i ->> 'rule', ',') FROM jsonb_array_elements(d -> 'items') i WHERE i ->> 'entity_id' = t.id('p1')::text)
       FROM private.notify_digest_for((SELECT m FROM public.member m WHERE m.id = t.id('a3'))) d), 'mine|contract_ending');
SELECT t.eq('quien no es responsable de nada no recibe resumen', private.notify_digest_for((SELECT m FROM public.member m WHERE m.id = t.id('a6'))), NULL);

-- ---------------------------------------------------------------- Inicio (agency_metrics)
SELECT t.as_m('a1');
SELECT t.eq('agency_metrics: cada retainer trae owner_id y co_owner_id',
    (SELECT (r ->> 'owner_id') || '|' || (r ->> 'co_owner_id') FROM jsonb_array_elements(public.agency_metrics('2026-11-01') -> 'retainers') r
      WHERE r ->> 'project_id' = t.id('p1')::text), t.id('a2') || '|' || t.id('a3'));
SELECT t.ok(public.agency_metrics('2026-11-01') ? 'mrr' OR public.agency_metrics('2026-11-01') ? 'month', 'agency_metrics sigue devolviendo el resto');
SELECT t.as_m('a3');
SELECT t.fails($$SELECT public.agency_metrics('2026-11-01')$$, '.', 'agency_metrics sigue pidiendo finanzas:view');
SELECT t.fails($$SELECT private.agency_metrics_pre_owners('2026-11-01')$$, 'permission denied', 'la versión anterior no se llama directo');

-- ---------------------------------------------------------------- importar
SELECT t.as_m('a1');
SELECT t.set_id('bp', public.import_begin('projects', 'proyectos.csv'));
SELECT t.set_id('pi', ((public.import_rows(t.id('bp'), 'project', format($$[
    {"_line": 2, "client_id": "%s", "name": "Importado con dos", "kind": "one_off", "currency": "ARS", "fee_cents": 500000, "start_on": "2026-10-01", "owner_id": "%s", "co_owner_id": "%s"},
    {"_line": 3, "client_id": "%s", "name": "Importado con uno", "kind": "one_off", "currency": "ARS", "fee_cents": 500000, "start_on": "2026-10-01", "owner_id": "%s"}]$$,
    t.id('c1'), t.id('a2'), t.id('a6'), t.id('c1'), t.id('a2'))::jsonb) -> 'ids') ->> 0)::uuid);
SELECT t.eq('importar: con dos responsables', t.owners(t.id('pi')), 'Beto Account|Fede Diseño');
SELECT t.eq('importar: con uno, como antes', t.cnt($$SELECT 1 FROM public.project WHERE name = 'Importado con uno' AND co_owner_id IS NULL AND owner_id IS NOT NULL$$), 1);
SELECT t.fails(format($$SELECT public.import_rows(%L, 'project', '[{"_line": 7, "client_id": "%s", "name": "Ajeno", "kind": "one_off", "currency": "ARS", "fee_cents": 1, "start_on": "2026-10-01", "co_owner_id": "%s"}]')$$,
    t.id('bp'), t.id('c1'), t.id('b1')), 'Fila 7: una referencia no existe', 'importar: segundo responsable de otra agencia, error con su fila');
SELECT t.eq('y no queda nada de esa tanda', t.cnt($$SELECT 1 FROM public.project WHERE name = 'Ajeno'$$), 0);

-- ---------------------------------------------------------------- MCP
SELECT t.as_m('a1'); INSERT INTO t.tok VALUES ('a1', public.create_assistant_token('a1 escritura', 90, true) ->> 'token');
SELECT t.as_m('a3'); INSERT INTO t.tok VALUES ('a3', public.create_assistant_token('a3', 90, true) ->> 'token');
SELECT t.as_anon();
SELECT t.eq('catálogo: create_project acepta co_owner',
    (SELECT e #>> '{input_schema,properties,co_owner,type}' FROM jsonb_array_elements(public.assistant_tools()) e WHERE e ->> 'name' = 'create_project'), 'string');
SELECT t.eq('create_project con owner y co_owner',
    t.c('a1', 'create_project', '{"client":"Cliente Uno","name":"SEO","kind":"one_off","fee_cents":100000,"owner":"Beto Account","co_owner":"caro@norte.test"}') #> '{data,project,owners}',
    '["Beto Account", "Caro Especialista"]'::jsonb);
SELECT t.eq('create_project con un solo owner, como antes',
    t.c('a1', 'create_project', '{"client":"Cliente Uno","name":"Ads","kind":"one_off","fee_cents":100000,"owner":"Fede"}') #> '{data,project,owners}', '["Fede Diseño"]'::jsonb);
SELECT t.eq('create_project con solo co_owner: queda como principal',
    t.c('a1', 'create_project', '{"client":"Cliente Uno","name":"Mail","kind":"one_off","fee_cents":100000,"co_owner":"Fede"}') #> '{data,project,owners}', '["Fede Diseño"]'::jsonb);
SELECT t.eq('create_project sin responsables', t.c('a1', 'create_project', '{"client":"Cliente Uno","name":"Nada","kind":"one_off"}') #> '{data,project,owners}', '[]'::jsonb);
SELECT t.eq('get_client_overview: los responsables de cada proyecto, el principal primero',
    (SELECT p -> 'owners' FROM jsonb_array_elements(t.c('a3', 'get_client_overview', '{"client":"Cliente Uno"}') #> '{data,projects}') p WHERE p ->> 'name' = 'Retainer Uno'),
    '["Beto Account", "Caro Especialista"]'::jsonb);
SELECT t.eq('create_project sigue pidiendo proyectos:manage', t.c('a3', 'create_project', '{"client":"Cliente Uno","name":"No","kind":"one_off","co_owner":"Fede"}') #>> '{error,code}', 'forbidden');

ROLLBACK;
