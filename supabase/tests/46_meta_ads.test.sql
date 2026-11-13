-- Conector de Meta Ads (20261204000100_meta_ads.sql): conexión con vencimiento del acceso, renovación sin perder la última prueba, KPIs del
-- canal meta (inversión, impresiones, clics, leads, compras, valor) sin pisar lo manual, y lista de sincronización.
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
CREATE FUNCTION t.meta() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT coalesce(string_agg(concat_ws(':', period, coalesce(spend_cents::text, '-'), impressions, clicks, coalesce(leads::text, '-'), coalesce(conversions::text, '-'), coalesce(revenue_cents::text, '-'), currency, source), ',' ORDER BY period), '(nada)')
      FROM public.kpi_snapshot WHERE client_id = t.id('c1') AND channel = 'meta' $$;
CREATE FUNCTION t.secret(p_conn text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT token_enc FROM private.connection_secret WHERE connection_id = t.id(p_conn) $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon, service_role;

SELECT t.as_service();
SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'meta_ads', 'member_id', t.id('a1'), 'state', repeat('m', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'));
SELECT t.eq('el inicio de sesión recuerda que era para Meta Ads', public.connection_oauth_take(repeat('m', 43)) ->> 'provider', 'meta_ads');
SELECT t.fails($$SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'tiktok_ads', 'member_id', t.id('a1'), 'state', repeat('x', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'))$$,
    'todavía no se puede conectar', 'un proveedor que no existe');
SELECT t.set_id('me', (t.svc('oauth_finish', jsonb_build_object('provider', 'meta_ads', 'member_id', t.id('a1'), 'account_label', 'Ana Norte', 'token_enc', 'v1:iv:uno', 'hint', '',
    'expires_at', '2027-01-10T12:00:00Z')) #>> '{connection,id}')::uuid);
SELECT t.set_id('ad', (t.svc('oauth_finish', jsonb_build_object('provider', 'google_ads', 'member_id', t.id('a1'), 'account_label', 'ana@norte.test', 'token_enc', 'v1:iv:ad', 'hint', '')) #>> '{connection,id}')::uuid);
SELECT t.as_m('a1');
SELECT t.eq('la conexión se llama por la persona y guarda cuándo vence el acceso; las de Google no vencen', (SELECT string_agg(provider || '=' || name || '=' || coalesce(to_char(secret_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'sin vencimiento'), ' | ' ORDER BY provider) FROM public.connection),
    'google_ads=Google Ads · ana@norte.test=sin vencimiento | meta_ads=Meta Ads · Ana Norte=2027-01-10');
SELECT t.fails($$UPDATE public.connection SET secret_expires_at = now() + interval '10 years' WHERE id = t.id('me')$$, 'permission denied', 'el navegador no puede cambiar el vencimiento');

-- renovar el acceso: cambia el secreto y el vencimiento, y no borra el resultado de la última prueba
SELECT t.as_service();
SELECT t.svc('set_check', jsonb_build_object('connection_id', t.id('me'), 'ok', true, 'message', 'Conectó con Meta: 2 cuentas publicitarias.'));
SELECT t.svc('renew_secret', jsonb_build_object('connection_id', t.id('me'), 'token_enc', 'v1:iv:dos', 'expires_at', '2027-03-01T00:00:00Z'));
SELECT t.eq('el secreto es el nuevo', t.secret('me'), 'v1:iv:dos');
SELECT t.as_m('a1');
SELECT t.eq('vencimiento nuevo y la última prueba sigue', (SELECT to_char(secret_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') || '=' || last_check_ok || '=' || last_check_message FROM public.connection WHERE id = t.id('me')),
    '2027-03-01=true=Conectó con Meta: 2 cuentas publicitarias.');
SELECT t.as_service();
SELECT t.fails($$SELECT t.svc('renew_secret', jsonb_build_object('connection_id', t.id('me'), 'token_enc', ''))$$, 'Falta el token', 'renovar sin token');
-- volver a conectar la misma persona reutiliza la conexión y pisa el vencimiento
SELECT t.eq('volver a conectar reutiliza la conexión', (t.svc('oauth_finish', jsonb_build_object('provider', 'meta_ads', 'member_id', t.id('a1'), 'account_label', 'Ana Norte', 'token_enc', 'v1:iv:tres', 'hint', '',
    'expires_at', '2027-04-01T00:00:00Z')) #>> '{connection,id}')::uuid, t.id('me'));
SELECT t.eq('y queda con el secreto nuevo', t.secret('me'), 'v1:iv:tres');

SELECT t.svc('put_accounts', jsonb_build_object('connection_id', t.id('me'), 'accounts', '[{"external_id":"act_111","name":"Uno · 111"},{"external_id":"act_222","name":"Dos · 222"}]'::jsonb));
SELECT t.eq('nada para sincronizar hasta asignar una cuenta', public.connection_sync_list()::text, '[]');
SELECT t.as_m('a1');
UPDATE public.connection_account SET client_id = t.id('c1') WHERE connection_id = t.id('me');
INSERT INTO public.kpi_snapshot (client_id, period, channel, spend_cents, clicks, impressions, leads) VALUES (t.id('c1'), '2026-09-01', 'meta', 50000, 10, 100, 7);
SELECT t.eq('lo cargado a mano en el canal meta', t.meta(), '2026-09-01:50000:100:10:7:-:-:ARS:manual');

SELECT t.as_service();
SELECT t.eq('la lista diaria trae la conexión de Meta Ads', (SELECT string_agg(x ->> 'provider', ',' ORDER BY x ->> 'provider') FROM jsonb_array_elements(public.connection_sync_list()) x), 'meta_ads');
SELECT t.eq('guarda inversión, impresiones, clics, leads, compras y valor; no toca lo manual', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('me'), 'rows', jsonb_build_array(
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-09-01', 'spend_cents', 1, 'impressions', 1, 'clicks', 1, 'leads', 1, 'conversions', 1, 'revenue_cents', 1, 'currency', 'USD'),
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-10-01', 'spend_cents', 1234500, 'impressions', 80000, 'clicks', 90000, 'leads', 35, 'conversions', 140, 'revenue_cents', 5000000, 'currency', 'USD'),
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'spend_cents', null, 'impressions', 1800, 'clicks', 40, 'leads', 2, 'conversions', 3, 'revenue_cents', null, 'currency', null),
    jsonb_build_object('client_id', t.id('cb1'), 'period', '2026-10-01', 'spend_cents', 9, 'impressions', 9, 'clicks', 9, 'leads', 9, 'conversions', 9, 'revenue_cents', 9, 'currency', 'USD'))))::text, '{"written": 2, "skipped_manual": 1}');
SELECT t.eq('quedan así (clics ≤ impresiones; monedas mezcladas → sin plata, en la moneda de la agencia)', t.meta(),
    '2026-09-01:50000:100:10:7:-:-:ARS:manual,2026-10-01:1234500:80000:80000:35:140:5000000:USD:meta_ads,2026-11-01:-:1800:40:2:3:-:ARS:meta_ads');
SELECT t.as_m('a1');
UPDATE public.kpi_snapshot SET leads = 99 WHERE client_id = t.id('c1') AND channel = 'meta' AND period = '2026-11-01';
SELECT t.as_service();
SELECT t.eq('una fila editada a mano pasa a ser manual', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('me'), 'rows', jsonb_build_array(
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'spend_cents', 1, 'impressions', 1, 'clicks', 1, 'leads', 1, 'conversions', 1, 'revenue_cents', 1, 'currency', 'USD'))))::text, '{"written": 0, "skipped_manual": 1}');
SELECT t.as_postgres();
SELECT t.eq('nada en otra agencia', (SELECT count(*)::int FROM public.kpi_snapshot WHERE tenant_id = t.id('B')), 0);
SELECT t.eq('cada origen en su canal', (SELECT string_agg(channel || '=' || source, ',' ORDER BY period) FROM public.kpi_snapshot WHERE client_id = t.id('c1')), 'meta=manual,meta=meta_ads,meta=manual');

ROLLBACK;
