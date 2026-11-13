-- Conector de Search Console (20261201000100_search_console.sql): inicio de sesión de un solo uso, conexión por cuenta de Google, sitios como
-- cuentas, KPIs del canal seo que no pisan lo cargado a mano y todo cerrado para el navegador.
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
CREATE FUNCTION t.kpis() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT coalesce(string_agg(period || ':' || clicks || '/' || impressions || ':' || source, ',' ORDER BY period), '(nada)') FROM public.kpi_snapshot WHERE client_id = t.id('c1') AND channel = 'seo' $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon, service_role;

-- ---------------------------------------------------------------- inicio de sesión (state de un solo uso)
SELECT t.as_m('a1');
SELECT t.fails($$SELECT public.connection_oauth_take('x')$$, 'permission denied', 'el navegador no consume un state');
SELECT t.fails($$SELECT public.connection_sync_list()$$, 'permission denied', 'ni lista las conexiones a sincronizar');
SELECT t.fails($$SELECT * FROM private.connection_oauth_state$$, 'permission denied', 'ni lee los inicios de sesión en curso');
SELECT t.as_service();
SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'search_console', 'member_id', t.id('a1'), 'state', repeat('s', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'));
SELECT t.fails($$SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'search_console', 'member_id', t.id('b1'), 'state', repeat('x', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'))$$,
    'La persona no existe en esta agencia', 'no se inicia a nombre de alguien de otra agencia');
SELECT t.fails($$SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'meta_ads', 'member_id', t.id('a1'), 'state', repeat('x', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'))$$,
    'todavía no se puede conectar', 'solo los servicios que ya se conectan');
SELECT t.eq('un state que no existe', public.connection_oauth_take(repeat('n', 43)), NULL);
SELECT t.eq('el state devuelve de quién era', public.connection_oauth_take(repeat('s', 43)) - 'tenant_id' - 'member_id', '{"provider": "search_console", "verifier": "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv", "return_to": "https://app.example.com/"}'::jsonb);
SELECT t.eq('y no sirve dos veces', public.connection_oauth_take(repeat('s', 43)), NULL);
SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'search_console', 'member_id', t.id('a1'), 'state', repeat('1', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'));
SELECT t.svc('oauth_begin', jsonb_build_object('provider', 'search_console', 'member_id', t.id('a1'), 'state', repeat('2', 43), 'verifier', repeat('v', 43), 'return_to', 'https://app.example.com/'));
SELECT t.eq('un inicio nuevo anula el anterior de esa persona', (public.connection_oauth_take(repeat('1', 43)) IS NULL) || '/' || (public.connection_oauth_take(repeat('2', 43)) IS NOT NULL), 'true/true');
SELECT t.as_postgres();
INSERT INTO private.connection_oauth_state VALUES (private.token_hash(repeat('e', 43)), t.id('A'), t.id('a1'), 'search_console', 'v', 'https://app.example.com/', now() - interval '1 minute');
SELECT t.as_service();
SELECT t.eq('un state vencido no sirve', public.connection_oauth_take(repeat('e', 43)), NULL);

-- ---------------------------------------------------------------- la conexión de una cuenta de Google
SELECT t.set_id('g1', (t.svc('oauth_finish', jsonb_build_object('provider', 'search_console', 'member_id', t.id('a1'), 'account_label', 'ana@norte.test', 'token_enc', 'v1:iv:refresh', 'hint', '…ab12')) #>> '{connection,id}')::uuid);
SELECT t.as_m('a1');
SELECT t.eq('queda la conexión, con la cuenta y sin dirección', (SELECT concat_ws('|', provider, name, account_label, slug, endpoint_url IS NULL, secret_set_at IS NOT NULL, created_by = t.id('a1')) FROM public.connection),
    'search_console|Search Console · ana@norte.test|ana@norte.test|search_console_a|t|t|t');
SELECT t.as_service();
SELECT t.eq('volver a conectar la misma cuenta no duplica: renueva el token', (t.svc('oauth_finish', jsonb_build_object('provider', 'search_console', 'member_id', t.id('a1'), 'account_label', 'ana@norte.test', 'token_enc', 'v1:iv:nuevo', 'hint', '…zz99')) #>> '{connection,id}')::uuid, t.id('g1'));
SELECT t.eq('y el token es el nuevo', t.svc('get', jsonb_build_object('connection_id', t.id('g1'))) ->> 'token_enc', 'v1:iv:nuevo');
SELECT t.ok((t.svc('oauth_finish', jsonb_build_object('provider', 'search_console', 'member_id', t.id('a1'), 'account_label', 'otra@norte.test', 'token_enc', 'v1:iv:otra', 'hint', '…')) #>> '{connection,id}')::uuid <> t.id('g1'), 'otra cuenta de Google es otra conexión');

-- ---------------------------------------------------------------- sitios → cuentas
SELECT t.eq('los sitios entran como cuentas', t.svc('put_accounts', jsonb_build_object('connection_id', t.id('g1'), 'accounts', '[{"external_id":"sc-domain:uno.com","name":"uno.com"},{"external_id":"https://www.dos.com/","name":"www.dos.com"},{"external_id":" ","name":"vacía"}]'::jsonb)) ->> 'accounts', '2');
SELECT t.as_m('a1');
UPDATE public.connection_account SET client_id = t.id('c1') WHERE external_id = 'sc-domain:uno.com';
SELECT t.as_service();
SELECT t.eq('volver a leerlos no pisa la asignación ni duplica', t.svc('put_accounts', jsonb_build_object('connection_id', t.id('g1'), 'accounts', '[{"external_id":"sc-domain:uno.com","name":"uno.com (dominio)"},{"external_id":"sc-domain:tres.com","name":"tres.com"}]'::jsonb)) ->> 'accounts', '3');
SELECT t.eq('solo los sitios asignados se sincronizan', t.svc('sync_targets', jsonb_build_object('connection_id', t.id('g1'))) -> 'accounts', jsonb_build_array(jsonb_build_object('external_id', 'sc-domain:uno.com', 'client_id', t.id('c1'))));
SELECT t.eq('la lista diaria trae las conexiones con algún sitio asignado', public.connection_sync_list(), jsonb_build_array(jsonb_build_object('tenant_id', t.id('A'), 'connection_id', t.id('g1'), 'provider', 'search_console')));

-- ---------------------------------------------------------------- KPIs: canal seo, sin pisar lo manual
SELECT t.as_m('a1');
INSERT INTO public.kpi_snapshot (client_id, period, channel, clicks, impressions) VALUES (t.id('c1'), '2026-09-01', 'seo', 50, 900);
SELECT t.as_service();
SELECT t.eq('guarda los meses nuevos y no toca el cargado a mano', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('g1'), 'rows', jsonb_build_array(
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-09-01', 'clicks', 1, 'impressions', 2),
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-10-01', 'clicks', 120, 'impressions', 4000),
    jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'clicks', 40, 'impressions', 1500),
    jsonb_build_object('client_id', t.id('cb1'), 'period', '2026-10-01', 'clicks', 9, 'impressions', 9))))::text, '{"written": 2, "skipped_manual": 1}');
SELECT t.eq('quedan así', t.kpis(), '2026-09-01:50/900:manual,2026-10-01:120/4000:search_console,2026-11-01:40/1500:search_console');
SELECT t.eq('otra corrida actualiza lo sincronizado', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('g1'), 'rows', jsonb_build_array(jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-12', 'clicks', 55, 'impressions', 1800))))::text, '{"written": 1, "skipped_manual": 0}');
SELECT t.as_postgres();
SELECT t.eq('no se escribió nada en otra agencia', (SELECT count(*)::int FROM public.kpi_snapshot WHERE tenant_id = t.id('B')), 0);
SELECT t.as_m('a1');
UPDATE public.kpi_snapshot SET clicks = 60 WHERE client_id = t.id('c1') AND period = '2026-11-01' AND channel = 'seo';
SELECT t.eq('si alguien lo edita en la app pasa a ser manual', t.kpis(), '2026-09-01:50/900:manual,2026-10-01:120/4000:search_console,2026-11-01:60/1800:manual');
SELECT t.as_service();
SELECT t.eq('y la próxima sincronización lo respeta', t.svc('put_kpis', jsonb_build_object('connection_id', t.id('g1'), 'rows', jsonb_build_array(jsonb_build_object('client_id', t.id('c1'), 'period', '2026-11-01', 'clicks', 70, 'impressions', 2000))))::text, '{"written": 0, "skipped_manual": 1}');
SELECT t.eq('anota la sincronización', t.svc('set_sync', jsonb_build_object('connection_id', t.id('g1'), 'ok', true, 'message', '1 sitio · 2 meses guardados')) #>> '{connection,last_sync_message}', '1 sitio · 2 meses guardados');
SELECT t.fails($$SELECT t.svc('put_kpis', jsonb_build_object('connection_id', t.id('g1'), 'rows', '[]'::jsonb), 'B')$$, 'La conexión no existe', 'no cruza agencias');

-- ---------------------------------------------------------------- el navegador
SELECT t.as_m('a1');
SELECT t.fails($$UPDATE public.connection SET account_label = 'otro@x.test'$$, 'permission denied', 'el navegador no cambia la cuenta conectada');
SELECT t.fails($$UPDATE public.connection SET last_sync_ok = true$$, 'permission denied', 'ni inventa una sincronización');
DELETE FROM public.connection WHERE id = t.id('g1');
SELECT t.eq('quitar la conexión deja los datos ya guardados', t.kpis(), '2026-09-01:50/900:manual,2026-10-01:120/4000:search_console,2026-11-01:60/1800:manual');

ROLLBACK;
