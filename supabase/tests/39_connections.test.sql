-- Conexiones (20261127000100_connections.sql): solo agencia:manage, aislamiento entre agencias, columnas que el navegador no escribe,
-- el token cifrado fuera de la API, connection_service solo para service_role y cuentas externas asignadas a clientes.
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
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO service_role;
CREATE FUNCTION t.svc(p_action text, p_args jsonb, p_tenant text DEFAULT 'A') RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.connection_service(p_action, t.id(p_tenant), p_args) $$;
GRANT EXECUTE ON FUNCTION t.svc(text, jsonb, text) TO service_role, authenticated;

-- ---------------------------------------------------------------- alta y reglas
SELECT t.as_m('a1');
INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', '  Meta Ads  ', 'https://mcp.example.com/ads');
SELECT t.set_id('k1', (SELECT id FROM public.connection));
SELECT t.eq('la dueña crea una conexión (nombre limpio, sin token, sin probar)',
    (SELECT name || '|' || (secret_set_at IS NULL) || '|' || (last_check_ok IS NULL) || '|' || tools::text || '|' || (created_by = t.id('a1')) FROM public.connection), 'Meta Ads|true|true|[]|true');
SELECT t.fails($$INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'meta ads', 'https://otro.example.com')$$, 'connection_name_uniq', 'no se repite el nombre');
SELECT t.fails($$INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'Sin https', 'http://mcp.example.com')$$, 'connection_endpoint_check', 'solo https');
SELECT t.fails($$INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'Con usuario', 'https://u:p@mcp.example.com')$$, 'connection_endpoint_check', 'sin usuario ni contraseña en la dirección');
SELECT t.fails($$INSERT INTO public.connection (provider, name) VALUES ('mcp', 'Sin dirección')$$, 'connection_mcp_endpoint', 'un servidor MCP lleva dirección');
SELECT t.fails($$INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('otro', 'X', 'https://x.example.com')$$, 'connection_provider_check', 'proveedor del catálogo');
SELECT t.fails($$INSERT INTO public.connection (provider, name, endpoint_url, secret_set_at) VALUES ('mcp', 'Trampa', 'https://x.example.com', now())$$, 'permission denied', 'el navegador no marca el token como cargado');
SELECT t.fails($$UPDATE public.connection SET last_check_ok = true$$, 'permission denied', 'el navegador no inventa una prueba exitosa');
SELECT t.fails($$UPDATE public.connection SET tools = '[{"name":"x"}]'$$, 'permission denied', 'el navegador no escribe las herramientas');
SELECT t.fails($$SELECT * FROM private.connection_secret$$, 'permission denied', 'el navegador no lee tokens');
SELECT t.fails($$SELECT public.connection_service('get', t.id('A'), jsonb_build_object('connection_id', t.id('k1')))$$, 'permission denied', 'el navegador no llama a connection_service');

-- ---------------------------------------------------------------- permisos y aislamiento
SELECT t.as_m('a2');
SELECT t.eq('sin agencia:manage no se ven conexiones', t.cnt($$SELECT 1 FROM public.connection$$), 0);
SELECT t.fails($$INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'De Beto', 'https://x.example.com')$$, 'row-level security', 'sin agencia:manage no se crean');
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no las ve', t.cnt($$SELECT 1 FROM public.connection$$), 0);
INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'Meta Ads', 'https://mcp.example.com/ads');
SELECT t.set_id('kb', (SELECT id FROM public.connection));
SELECT t.eq('cada agencia tiene sus nombres', t.cnt($$SELECT 1 FROM public.connection$$), 1);

-- ---------------------------------------------------------------- la Edge Function (service_role)
SELECT t.as_service();
SELECT t.eq('guarda el token cifrado y su pista', t.svc('set_secret', jsonb_build_object('connection_id', t.id('k1'), 'token_enc', 'v1:iv:cifrado', 'hint', '…a1b2')) #>> '{connection,secret_hint}', '…a1b2');
SELECT t.eq('devuelve el token cifrado solo a la función', t.svc('get', jsonb_build_object('connection_id', t.id('k1'))) ->> 'token_enc', 'v1:iv:cifrado');
SELECT t.eq('anota la prueba y las herramientas', t.svc('set_check', jsonb_build_object('connection_id', t.id('k1'), 'ok', true, 'message', 'Conectó con Meta: 2 herramientas.',
    'tools', '[{"name":"get_insights","description":"x"},{"name":"list_accounts","description":""}]'::jsonb)) #>> '{connection,last_check_ok}', 'true');
SELECT t.fails($$SELECT t.svc('get', jsonb_build_object('connection_id', t.id('kb')))$$, 'La conexión no existe', 'no cruza agencias aunque sea la clave de servicio');
SELECT t.fails($$SELECT t.svc('set_secret', jsonb_build_object('connection_id', t.id('k1'), 'token_enc', ''))$$, 'Falta el token', 'no guarda un token vacío');
SELECT t.fails($$SELECT t.svc('otra', jsonb_build_object('connection_id', t.id('k1')))$$, 'Acción desconocida', 'acción desconocida');
SELECT t.fails($$SELECT * FROM private.connection_secret$$, 'permission denied', 'ni la clave de servicio lee la tabla de tokens directo');

SELECT t.as_m('a1');
SELECT t.eq('la dueña ve el estado, no el token', (SELECT (secret_set_at IS NOT NULL) || '|' || secret_hint || '|' || last_check_ok || '|' || jsonb_array_length(tools) FROM public.connection), 'true|…a1b2|true|2');
UPDATE public.connection SET name = 'Meta Ads (oficial)' WHERE id = t.id('k1');
SELECT t.ok((SELECT secret_set_at IS NOT NULL AND last_check_ok FROM public.connection WHERE id = t.id('k1')), 'cambiar el nombre no toca el token ni la prueba');
SELECT t.as_service();
SELECT t.eq('un token nuevo invalida la prueba anterior', t.svc('set_secret', jsonb_build_object('connection_id', t.id('k1'), 'token_enc', 'v1:iv:otro', 'hint', '…zz99')) #>> '{connection,last_check_ok}', NULL);
SELECT t.svc('set_check', jsonb_build_object('connection_id', t.id('k1'), 'ok', false, 'message', 'El servidor rechazó el token (401).'));
SELECT t.as_m('a1');
SELECT t.eq('una prueba fallida conserva las herramientas conocidas', (SELECT last_check_ok || '|' || jsonb_array_length(tools) FROM public.connection WHERE id = t.id('k1')), 'false|2');
UPDATE public.connection SET endpoint_url = 'https://otro.example.com/mcp' WHERE id = t.id('k1');
SELECT t.eq('cambiar la dirección borra el token y la prueba', (SELECT (secret_set_at IS NULL) || '|' || (secret_hint IS NULL) || '|' || (last_check_ok IS NULL) || '|' || tools::text FROM public.connection WHERE id = t.id('k1')), 'true|true|true|[]');
SELECT t.as_postgres();
SELECT t.eq('y el token cifrado ya no está en la base', (SELECT count(*)::int FROM private.connection_secret WHERE connection_id = t.id('k1')), 0);

-- ---------------------------------------------------------------- cuentas externas → cliente
SELECT t.as_m('a1');
INSERT INTO public.connection_account (connection_id, external_id, name, client_id) VALUES (t.id('k1'), ' act_123 ', 'Cuenta de Uno', t.id('c1'));
SELECT t.set_id('ac1', (SELECT id FROM public.connection_account));
SELECT t.eq('cuenta asignada a un cliente', (SELECT external_id || '|' || name || '|' || (client_id = t.id('c1')) FROM public.connection_account), 'act_123|Cuenta de Uno|true');
SELECT t.fails($$INSERT INTO public.connection_account (connection_id, external_id) VALUES (t.id('k1'), 'act_123')$$, 'connection_account_uniq', 'una cuenta externa una sola vez por conexión');
SELECT t.fails($$INSERT INTO public.connection_account (connection_id, external_id, client_id) VALUES (t.id('k1'), 'act_9', t.id('cb1'))$$, 'El cliente no existe en esta agencia', 'no se asigna a un cliente de otra agencia');
SELECT t.fails($$INSERT INTO public.connection_account (connection_id, external_id) VALUES (t.id('kb'), 'act_9')$$, 'no existe en esta agencia', 'no se cuelga de una conexión de otra agencia');
UPDATE public.connection_account SET client_id = NULL WHERE id = t.id('ac1');
SELECT t.eq('se puede dejar sin asignar', (SELECT client_id IS NULL FROM public.connection_account WHERE id = t.id('ac1')), true);
SELECT t.as_m('a2');
SELECT t.eq('sin agencia:manage no se ven cuentas', t.cnt($$SELECT 1 FROM public.connection_account$$), 0);
SELECT t.as_m('a1');
DELETE FROM public.connection WHERE id = t.id('k1');
SELECT t.eq('borrar la conexión borra sus cuentas', t.cnt($$SELECT 1 FROM public.connection_account$$), 0);

-- ---------------------------------------------------------------- módulo base
SELECT t.as_postgres();
SELECT t.ok('connections' = ANY (private.modules_for_profile('{"team_size":"1-3"}'::jsonb)), 'Conexiones viene encendido en una agencia nueva con perfil');

ROLLBACK;
