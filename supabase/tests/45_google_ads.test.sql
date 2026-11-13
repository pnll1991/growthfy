-- Conector de Google Ads (20261203000100_google_ads.sql): conexión por cuenta de Google separada de las de Search Console y GA4, KPIs del canal
-- google (inversión, impresiones, clics, conversiones, valor) sin pisar lo manual ni mezclar monedas, y lista de sincronización.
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
CREATE FUNCTION t.ads() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT coalesce(string_agg(concat_ws(':', period, coalesce(spend_cents::text, '-'), impressions, clicks, coalesce(conversions::text, '-'), coalesce(revenue_cents::text, '-'), currency, source), ',' ORDER BY period), '(nada)')
      FROM public.kpi_snapshot WHERE client_id = t.id('c1') AND channel = 'google' $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon, service_role;

SELECT t.as_service();
SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'google_ads', 'member_id', t.id('a1'), 'state', repeat('g', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'));
SELECT t.eq('el inicio de sesión recuerda que era para Google Ads', public.connection_oauth_take(repeat('g', 43)) ->> 'provider', 'google_ads');
SELECT t.fails($$SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'mcp', 'member_id', t.id('a1'), 'state', repeat('x', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'))$$,
    'todavía no se puede conectar', 'un servidor MCP no se conecta iniciando sesión');
SELECT t.set_id('ga', (t.svc('oauth_finish', jsonb_build_object('provider', 'ga4', 'member_id', t.id('a1'), 'account_label', 'ana@norte.test', 'token_enc', 'v1:iv:ga', 'hint', '')) #>> '{connection,id}')::uuid);
SELECT t.set_id('ad', (t.svc('oauth_finish', jsonb_build_object('provider', 'google_ads', 'member_id', t.id('a1'), 'account_label', 'ana@norte.test', 'token_enc', 'v1:iv:ad', 'hint', '')) #>> '{connection,id}')::uuid);
SELECT t.as_m('a1');
SELECT t.eq('la misma cuenta de Google tiene una conexión por servicio', (SELECT string_agg(provider || '=' || name, ' | ' ORDER BY provider) FROM public.connection),
    'ga4=Google Analytics · ana@norte.test | google_ads=Google Ads · ana@norte.test');

SELECT t.as_service();
SELECT t.svc('put_accounts', jsonb_build_object('connection_id', t.id('ad'), 'accounts', '[{"external_id":"1234567890","name":"Uno · 123-456-7890"},{"external_id":"2223334445@9998887776","name":"Dos · 222-333-4445"}]'::jsonb));
SELECT t.eq('nada para sincronizar hasta asignar una cuenta', public.connection_sync_list()::text, '[]');
SELECT t.as_m('a1');
UPDATE public.connection_account SET client_id = t.id('c1') WHERE connection_id = t.id('ad');
INSERT INTO public.kpi_snapshot (client_id, period, channel, spend_cents, clicks, impressions) VALUES (t.id('c1'), '2026-09-01', 'google', 50000, 10, 100);
SELECT t.eq('lo cargado a mano en el canal google', t.ads(), '2026-09-01:50000:100:10:-:-:ARS:manual');

SELECT t.as_service();
SELECT t.eq('la lista diaria trae la conexión de Google Ads', (SELECT string_agg(x ->> 'provider', ',' ORDER BY x ->> 'provider') FROM jsonb_array_elements(public.connection_sync_list()) x), 'google_ads');
SELECT t.eq('guarda inversión, impresiones, clics, conversiones y valor; no toca lo manual', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('ad'), 'rows', jsonb_build_array(
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-09-01', 'spend_cents', 1, 'impressions', 1, 'clicks', 1, 'conversions', 1, 'revenue_cents', 1, 'currency', 'USD'),
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-10-01', 'spend_cents', 1234500, 'impressions', 80000, 'clicks', 90000, 'conversions', 140, 'revenue_cents', 5000000, 'currency', 'USD'),
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'spend_cents', null, 'impressions', 1800, 'clicks', 40, 'conversions', 3, 'revenue_cents', null, 'currency', null),
    jsonb_build_object('client_id', t.id('cb1'), 'period', '2026-10-01', 'spend_cents', 9, 'impressions', 9, 'clicks', 9, 'conversions', 9, 'revenue_cents', 9, 'currency', 'USD'))))::text, '{"written": 2, "skipped_manual": 1}');
SELECT t.eq('quedan así (los clics nunca superan las impresiones; monedas mezcladas → sin plata, en la moneda de la agencia)', t.ads(),
    '2026-09-01:50000:100:10:-:-:ARS:manual,2026-10-01:1234500:80000:80000:140:5000000:USD:google_ads,2026-11-01:-:1800:40:3:-:ARS:google_ads');
SELECT t.eq('otra corrida actualiza lo sincronizado, también la moneda', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('ad'), 'rows', jsonb_build_array(
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'spend_cents', 70000, 'impressions', 2100, 'clicks', 47, 'conversions', 4, 'revenue_cents', 0, 'currency', 'EUR'))))::text, '{"written": 1, "skipped_manual": 0}');
SELECT t.eq('y quedan con los valores nuevos', t.ads(),
    '2026-09-01:50000:100:10:-:-:ARS:manual,2026-10-01:1234500:80000:80000:140:5000000:USD:google_ads,2026-11-01:70000:2100:47:4:0:EUR:google_ads');

-- quien edita a mano una fila sincronizada se la queda: la próxima corrida no la pisa
SELECT t.as_m('a1');
UPDATE public.kpi_snapshot SET spend_cents = 77 WHERE client_id = t.id('c1') AND channel = 'google' AND period = '2026-11-01';
SELECT t.as_service();
SELECT t.eq('una fila editada a mano pasa a ser manual', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('ad'), 'rows', jsonb_build_array(
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'spend_cents', 1, 'impressions', 1, 'clicks', 1, 'conversions', 1, 'revenue_cents', 1, 'currency', 'USD'))))::text, '{"written": 0, "skipped_manual": 1}');
SELECT t.as_postgres();
SELECT t.eq('nada en otra agencia', (SELECT count(*)::int FROM public.kpi_snapshot WHERE tenant_id = t.id('B')), 0);

-- GA4 no puede escribir el canal de Google Ads ni al revés
SELECT t.as_service();
SELECT t.svc('put_accounts', jsonb_build_object('connection_id', t.id('ga'), 'accounts', '[{"external_id":"properties/111","name":"Sitio"}]'::jsonb));
SELECT t.as_m('a1'); UPDATE public.connection_account SET client_id = t.id('c1') WHERE connection_id = t.id('ga');
SELECT t.as_service();
SELECT t.svc('put_kpis', jsonb_build_object('connection_id', t.id('ga'), 'rows', jsonb_build_array(jsonb_build_object('client_id', t.id('c1'), 'period', '2026-10-01', 'sessions', 10, 'conversions', 1, 'revenue_cents', 5, 'currency', 'USD'))));
SELECT t.as_postgres();
SELECT t.eq('cada origen en su canal', (SELECT string_agg(channel || '=' || source, ',' ORDER BY channel, period) FROM public.kpi_snapshot WHERE client_id = t.id('c1')), 'google=manual,google=google_ads,google=manual,web=ga4');

ROLLBACK;
