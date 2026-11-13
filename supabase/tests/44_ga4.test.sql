-- Conector de GA4 (20261202000100_ga4.sql): conexión por cuenta de Google separada de la de Search Console, KPIs del canal web (sesiones,
-- eventos clave, ingresos) sin pisar lo manual ni mezclar monedas, lista de sincronización con el proveedor y sesiones en el portal.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.as_service() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM set_config('role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
END $$;
GRANT EXECUTE ON FUNCTION t.as_service() TO authenticated, anon, service_role;
GRANT USAGE ON SCHEMA t TO service_role;
GRANT SELECT ON t.ids TO service_role;
CREATE FUNCTION t.svc(p_action text, p_args jsonb, p_tenant text DEFAULT 'A') RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.connection_service(p_action, t.id(p_tenant), p_args) $$;
CREATE FUNCTION t.web() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT coalesce(string_agg(concat_ws(':', period, sessions, coalesce(conversions::text, '-'), coalesce(revenue_cents::text, '-'), currency, source), ',' ORDER BY period), '(nada)')
      FROM public.kpi_snapshot WHERE client_id = t.id('c1') AND channel = 'web' $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon, service_role;

SELECT t.as_service();
SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'ga4', 'member_id', t.id('a1'), 'state', repeat('g', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'));
SELECT t.eq('el inicio de sesión recuerda que era para GA4', public.connection_oauth_take(repeat('g', 43)) ->> 'provider', 'ga4');
SELECT t.fails($$SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'mcp', 'member_id', t.id('a1'), 'state', repeat('x', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'))$$,
    'todavía no se puede conectar', 'un servidor MCP no se conecta iniciando sesión');
SELECT t.set_id('sc', (t.svc('oauth_finish', jsonb_build_object('provider', 'search_console', 'member_id', t.id('a1'), 'account_label', 'ana@norte.test', 'token_enc', 'v1:iv:sc', 'hint', '')) #>> '{connection,id}')::uuid);
SELECT t.set_id('ga', (t.svc('oauth_finish', jsonb_build_object('provider', 'ga4', 'member_id', t.id('a1'), 'account_label', 'ana@norte.test', 'token_enc', 'v1:iv:ga', 'hint', '')) #>> '{connection,id}')::uuid);
SELECT t.as_m('a1');
SELECT t.eq('la misma cuenta de Google tiene una conexión por servicio', (SELECT string_agg(provider || '=' || name || '=' || slug, ' | ' ORDER BY provider) FROM public.connection),
    'ga4=Google Analytics · ana@norte.test=google_analytics | search_console=Search Console · ana@norte.test=search_console_a');

SELECT t.as_service();
SELECT t.svc('put_accounts', jsonb_build_object('connection_id', t.id('ga'), 'accounts', '[{"external_id":"properties/111","name":"Sitio Uno"},{"external_id":"properties/222","name":"Tienda Uno"}]'::jsonb));
SELECT t.as_m('a1');
UPDATE public.connection_account SET client_id = t.id('c1') WHERE connection_id = t.id('ga');
INSERT INTO public.kpi_snapshot (client_id, period, channel, sessions, conversions) VALUES (t.id('c1'), '2026-09-01', 'web', 900, 12);
SELECT t.eq('se puede cargar a mano el canal web con sesiones', t.web(), '2026-09-01:900:12:-:ARS:manual');

SELECT t.as_service();
SELECT t.eq('la lista diaria trae las conexiones con cuentas asignadas, con su proveedor', (SELECT string_agg(x ->> 'provider', ',' ORDER BY x ->> 'provider') FROM jsonb_array_elements(public.connection_sync_list()) x), 'ga4');
SELECT t.eq('guarda sesiones, eventos clave e ingresos; no toca lo manual', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('ga'), 'rows', jsonb_build_array(
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-09-01', 'sessions', 1, 'conversions', 1, 'revenue_cents', 1, 'currency', 'USD'),
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-10-01', 'sessions', 5200, 'conversions', 140, 'revenue_cents', 1234500, 'currency', 'USD'),
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'sessions', 1800, 'conversions', 40, 'revenue_cents', null, 'currency', null),
    jsonb_build_object('client_id', t.id('cb1'), 'period', '2026-10-01', 'sessions', 9, 'conversions', 9, 'revenue_cents', 9, 'currency', 'USD'))))::text, '{"written": 2, "skipped_manual": 1}');
SELECT t.eq('quedan así (sin moneda de la propiedad no hay ingresos)', t.web(), '2026-09-01:900:12:-:ARS:manual,2026-10-01:5200:140:1234500:USD:ga4,2026-11-01:1800:40:-:ARS:ga4');
SELECT t.eq('otra corrida actualiza lo sincronizado, también la moneda', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('ga'), 'rows', jsonb_build_array(
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'sessions', 2100, 'conversions', 47, 'revenue_cents', 50000, 'currency', 'EUR'))))::text, '{"written": 1, "skipped_manual": 0}');
SELECT t.eq('y quedan con los valores nuevos', t.web(), '2026-09-01:900:12:-:ARS:manual,2026-10-01:5200:140:1234500:USD:ga4,2026-11-01:2100:47:50000:EUR:ga4');
SELECT t.as_postgres();
SELECT t.eq('nada en otra agencia', (SELECT count(*)::int FROM public.kpi_snapshot WHERE tenant_id = t.id('B')), 0);

-- Search Console sigue escribiendo su canal, sin cruzarse
SELECT t.as_service();
SELECT t.svc('put_accounts', jsonb_build_object('connection_id', t.id('sc'), 'accounts', '[{"external_id":"sc-domain:uno.com","name":"uno.com"}]'::jsonb));
SELECT t.as_m('a1'); UPDATE public.connection_account SET client_id = t.id('c1') WHERE connection_id = t.id('sc');
SELECT t.as_service();
SELECT t.eq('Search Console guarda en seo', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('sc'), 'rows', jsonb_build_array(jsonb_build_object('client_id', t.id('c1'), 'period', '2026-10-01', 'clicks', 10, 'impressions', 100))))::text, '{"written": 1, "skipped_manual": 0}');
SELECT t.as_postgres();
SELECT t.eq('cada origen en su canal', (SELECT string_agg(channel || '=' || source, ',' ORDER BY channel, period) FROM public.kpi_snapshot WHERE client_id = t.id('c1')), 'seo=search_console,web=manual,web=ga4,web=ga4');

-- el portal del cliente recibe las sesiones (solo meses cerrados)
INSERT INTO public.share_link (id, tenant_id, kind, client_id) VALUES (t.set_id('l1', gen_random_uuid()), t.id('A'), 'portal', t.id('c1'));
CREATE FUNCTION t.token() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT token FROM public.share_link WHERE id = t.id('l1') $$;
GRANT EXECUTE ON FUNCTION t.token() TO anon;
SELECT t.as_anon();
SELECT t.eq('portal: sesiones del canal web y null en los demás', (SELECT string_agg(concat_ws(':', x ->> 'period', x ->> 'channel', coalesce(x ->> 'sessions', 'null'), coalesce(x ->> 'clicks', 'null')), ',' ORDER BY x ->> 'period', x ->> 'channel')
    FROM jsonb_array_elements(public.portal_get(t.token()) -> 'kpis') x), '2026-09-01:web:900:null,2026-10-01:seo:null:10,2026-10-01:web:5200:null');

ROLLBACK;
