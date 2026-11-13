-- El asistente sin horas (20261130000100_assistant_hours_off.sql): con el módulo Horas apagado no se ofrecen ni se ejecutan las herramientas
-- de horas; con Horas encendido (o en otra agencia) todo sigue igual.
BEGIN;
\ir _setup.sql

CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated, service_role;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args) $$;
CREATE FUNCTION t.hours(k text) RETURNS text LANGUAGE sql AS $$
    SELECT coalesce(string_agg(e ->> 'name', ',' ORDER BY o), '(ninguna)') FROM jsonb_array_elements(public.assistant_tools_for((SELECT token FROM t.tok WHERE tok.k = hours.k))) WITH ORDINALITY z(e, o)
     WHERE e ->> 'name' IN ('get_hours', 'log_hours', 'list_retainers_at_risk') $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;
SELECT t.as_m('a1'); INSERT INTO t.tok VALUES ('a1', public.create_assistant_token('a1', 90, true) ->> 'token');
SELECT t.as_m('b1'); INSERT INTO t.tok VALUES ('b1', public.create_assistant_token('b1', 90, true) ->> 'token');
INSERT INTO t.tok VALUES ('malo', 'gf_pat_inventado_inventado_inventado');

SELECT t.as_anon();
SELECT t.eq('con Horas encendido: el catálogo completo', jsonb_array_length(public.assistant_tools_for((SELECT token FROM t.tok WHERE k = 'a1'))), jsonb_array_length(public.assistant_tools()));
SELECT t.eq('y las de horas funcionan', t.c('a1', 'log_hours', '{"project":"Retainer Uno","minutes":60}') #>> '{data,created}', 'true');

SELECT t.as_postgres();
UPDATE public.tenant_settings SET enabled_modules = ARRAY['home', 'clients', 'projects', 'tasks', 'invoices', 'expenses', 'team', 'agency'] WHERE tenant_id = t.id('A');
SELECT t.as_anon();
SELECT t.eq('sin Horas: no se ofrecen las de horas', t.hours('a1'), '(ninguna)');
SELECT t.eq('y el resto del catálogo queda, en orden', (SELECT string_agg(e ->> 'name', ',' ORDER BY o) FROM jsonb_array_elements(public.assistant_tools_for((SELECT token FROM t.tok WHERE k = 'a1'))) WITH ORDINALITY z(e, o)),
    (SELECT string_agg(e ->> 'name', ',' ORDER BY o) FROM jsonb_array_elements(public.assistant_tools()) WITH ORDINALITY z(e, o) WHERE e ->> 'name' NOT IN ('get_hours', 'log_hours', 'list_retainers_at_risk')));
SELECT t.eq('tampoco se ejecutan: get_hours', t.c('a1', 'get_hours', '{"from":"2026-11-01","to":"2026-11-30","group_by":"member"}') #>> '{error,code}', 'module_off');
SELECT t.eq('log_hours, con un mensaje que orienta', t.c('a1', 'log_hours', '{"project":"Retainer Uno","minutes":60}') #>> '{error,message}',
    'La agencia no usa el módulo Horas: no hay horas cargadas ni consumo de horas. Para ver cómo viene un proyecto usá list_deliverables.');
SELECT t.eq('list_retainers_at_risk', t.c('a1', 'list_retainers_at_risk') #>> '{error,code}', 'module_off');
SELECT t.eq('las demás siguen andando', t.c('a1', 'search_clients', '{"q":"Cliente"}') ->> 'ok', 'true');
SELECT t.eq('list_deliverables también', t.c('a1', 'list_deliverables') ->> 'ok', 'true');
SELECT t.eq('otra agencia, con Horas, no cambia', t.hours('b1'), 'list_retainers_at_risk,get_hours,log_hours');
SELECT t.eq('y puede llamarlas', t.c('b1', 'get_hours', '{"from":"2026-11-01","to":"2026-11-30","group_by":"member"}') ->> 'ok', 'true');
SELECT t.eq('un token que no sirve ve el catálogo completo (y la llamada lo rechaza como siempre)', t.hours('malo') || '/' || (t.c('malo', 'get_hours', '{"from":"2026-11-01","to":"2026-11-30","group_by":"member"}') #>> '{error,code}'),
    'list_retainers_at_risk,get_hours,log_hours/invalid_token');
SELECT t.fails($$SELECT assistant.hours_off('x')$$, 'permission denied', 'anon no pregunta por los módulos de una agencia');
SELECT t.as_postgres();
SELECT t.eq('los rechazos quedan auditados y no cargaron horas', (SELECT count(*)::int FROM public.ai_audit WHERE error_code = 'module_off' AND tenant_id = t.id('A')) || '/' ||
    (SELECT count(*)::int FROM public.time_entry WHERE tenant_id = t.id('A')), '3/1');

ROLLBACK;
