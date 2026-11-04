-- OAuth 2.1 para clientes MCP interactivos: registro dinámico (matriz de redirect_uri y límite), consentimiento (oauth_approve), canje con PKCE S256, refresh con
-- rotación, reutilización de código / refresh (revoca el grant), vencimientos, revocación (oauth_revoke, list_oauth_grants, revoke_oauth_grant), personas inactivas o
-- con invitación pendiente, aislamiento entre agencias, el token de acceso como assistant_token (assistant_call lo trata igual que uno personal), permisos de EXECUTE
-- y que no queden secretos en ai_audit ni en las tablas.
BEGIN;
\ir _setup.sql

CREATE TABLE t.sec (k text PRIMARY KEY, v text NOT NULL);          -- secretos emitidos (para buscarlos después en logs y auditoría)
CREATE TABLE t.cl (k text PRIMARY KEY, client_id text NOT NULL, uri text NOT NULL);
CREATE TABLE t.out (k text PRIMARY KEY, j jsonb);
GRANT ALL ON t.sec, t.cl, t.out TO anon, authenticated, service_role;
-- verificador PKCE de 50 caracteres por etiqueta, y su challenge S256
CREATE FUNCTION t.ver(tag text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT rpad('v-' || tag, 50, 'abcXYZ0123456789') $$;
CREATE FUNCTION t.s256(v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT rtrim(translate(encode(sha256(convert_to(v, 'UTF8')), 'base64'), '+/', '-_'), '=') $$;
CREATE FUNCTION t.reg(p_name text, p_uris text[]) RETURNS jsonb LANGUAGE sql AS $$ SELECT public.oauth_register_client(p_name, p_uris) $$;
-- «aprobar como la persona» → «canjear como anon»; deja la sesión en anon. Guarda el código y los tokens.
CREATE FUNCTION t.flow(p_person text, p_client text, p_tag text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE c t.cl; v_code text; v jsonb;
BEGIN
    SELECT * INTO c FROM t.cl WHERE k = p_client;
    PERFORM t.as_m(p_person);
    v_code := public.oauth_approve(c.client_id, c.uri, t.s256(t.ver(p_tag)), 'read', NULL);
    PERFORM t.as_anon();
    INSERT INTO t.sec VALUES (p_tag || ':code', v_code);
    v := public.oauth_exchange_code(c.client_id, v_code, t.ver(p_tag), c.uri);
    IF v ? 'access_token' THEN INSERT INTO t.sec VALUES (p_tag || ':at', v ->> 'access_token'), (p_tag || ':rt', v ->> 'refresh_token'); END IF;
    RETURN v;
END $$;
CREATE FUNCTION t.sv(p_k text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT v FROM t.sec WHERE k = p_k $$;
CREATE FUNCTION t.cid(p_k text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT client_id FROM t.cl WHERE k = p_k $$;
CREATE FUNCTION t.call(p_tag text, p_tool text DEFAULT 'get_my_day', p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$ SELECT public.assistant_call(t.sv(p_tag || ':at'), p_tool, p_args) $$;
CREATE FUNCTION t.refresh(p_client text, p_tag text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
    v := public.oauth_refresh(t.cid(p_client), t.sv(p_tag || ':rt'));
    IF v ? 'access_token' THEN INSERT INTO t.sec VALUES (p_tag || '2:at', v ->> 'access_token'), (p_tag || '2:rt', v ->> 'refresh_token'); END IF;
    RETURN v;
END $$;
CREATE FUNCTION t.bad_uri(p text) RETURNS text LANGUAGE sql AS $$ SELECT CASE WHEN (x ->> 'error') = 'invalid_request' THEN 'ok' ELSE coalesce(x::text, 'null') END FROM (SELECT t.reg('X', ARRAY[p]) AS x) z $$;
GRANT EXECUTE ON FUNCTION t.bad_uri(text) TO anon, authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- ---------------------------------------------------------------- registro dinámico: redirect_uri
SELECT t.as_anon();
CREATE TEMP TABLE r1 AS SELECT t.reg('Grok Bot', ARRAY['https://grok.example.com/oauth/callback']) AS j;
GRANT SELECT ON r1 TO PUBLIC;
SELECT t.eq('201: client_id, client_id_issued_at, client_name, redirect_uris, grant_types, response_types y token_endpoint_auth_method none',
    (SELECT string_agg(k, ',' ORDER BY k) FROM r1, jsonb_object_keys(j) k), 'client_id,client_id_issued_at,client_name,grant_types,redirect_uris,response_types,token_endpoint_auth_method');
SELECT t.ok((SELECT (j ->> 'client_id') ~ '^gfc_[A-Za-z0-9_-]{22}$' AND (j ->> 'token_endpoint_auth_method') = 'none' AND j -> 'grant_types' = '["authorization_code","refresh_token"]'::jsonb
                    AND j -> 'response_types' = '["code"]'::jsonb AND (j ->> 'client_id_issued_at')::bigint > 1700000000 FROM r1), 'formato del client_id y metadatos');
INSERT INTO t.cl SELECT 'grok', j ->> 'client_id', 'https://grok.example.com/oauth/callback' FROM r1;
INSERT INTO t.cl SELECT 'cursor', (t.reg('Cursor', ARRAY['cursor://anysphere.cursor-mcp/oauth/callback', 'http://127.0.0.1:8123/cb'])) ->> 'client_id', 'cursor://anysphere.cursor-mcp/oauth/callback';
INSERT INTO t.cl SELECT 'claude', (t.reg('Claude', ARRAY['https://claude.ai/api/mcp/auth_callback', 'http://localhost:6274/oauth/callback'])) ->> 'client_id', 'https://claude.ai/api/mcp/auth_callback';
SELECT t.eq('aceptadas: https, http://localhost[:puerto], http://127.0.0.1[:puerto], cursor://anysphere.cursor-mcp/oauth/callback, con puerto y query', (SELECT string_agg(coalesce(x ->> 'error', 'ok'), ',') FROM (VALUES
    (t.reg('A', ARRAY['https://app.example.com/cb'])), (t.reg('A', ARRAY['http://localhost/cb'])), (t.reg('A', ARRAY['http://localhost:3000/cb'])), (t.reg('A', ARRAY['http://127.0.0.1/cb'])),
    (t.reg('A', ARRAY['http://127.0.0.1:8080/cb'])), (t.reg('A', ARRAY['cursor://anysphere.cursor-mcp/oauth/callback'])), (t.reg('A', ARRAY['https://a.example.com:8443/cb?x=1&y=2'])),
    (t.reg('A', ARRAY['https://chatgpt.com/connector_platform_oauth_redirect']))) v(x)), 'ok,ok,ok,ok,ok,ok,ok,ok');
SELECT t.eq('rechazadas: javascript:, data:, file:, ftp:, esquema propio no permitido, mayúsculas en el esquema', (SELECT string_agg(t.bad_uri(u), ',') FROM unnest(ARRAY[
    'javascript:alert(1)', 'data:text/html,hola', 'file:///etc/passwd', 'ftp://example.com/cb', 'myapp://callback', 'HTTPS://example.com/cb', 'vscode://x/cb', 'about:blank']) u), 'ok,ok,ok,ok,ok,ok,ok,ok');
SELECT t.eq('rechazadas: http fuera de localhost, subdominios que imitan localhost / 127.0.0.1', (SELECT string_agg(t.bad_uri(u), ',') FROM unnest(ARRAY[
    'http://example.com/cb', 'http://localhost.evil.com/cb', 'http://127.0.0.1.evil.com/cb', 'http://0.0.0.0/cb', 'http://[::1]/cb', 'http://192.168.1.5/cb']) u), 'ok,ok,ok,ok,ok,ok');
SELECT t.eq('rechazadas: comodines, fragmentos, usuario@, espacios, barras invertidas, vacío, largo', (SELECT string_agg(t.bad_uri(u), ',') FROM unnest(ARRAY[
    'https://*.example.com/cb', 'https://example.com/*', 'https://example.com/cb#frag', 'https://user:pw@example.com/cb', 'https://example.com/c b', 'https://example.com/cb\evil',
    '', '   ', 'https://' || repeat('a', 2100) || '.com/cb', 'https://example.com/cb' || chr(10) || 'x', 'https:///cb', 'https://-bad.com/cb', 'cursor://']) u), 'ok,ok,ok,ok,ok,ok,ok,ok,ok,ok,ok,ok,ok');
SELECT t.eq('hasta 5 redirect_uris', t.reg('X', ARRAY['https://a.com/1', 'https://a.com/2', 'https://a.com/3', 'https://a.com/4', 'https://a.com/5']) ? 'client_id', true);
SELECT t.eq('seis: error', t.reg('X', ARRAY['https://a.com/1', 'https://a.com/2', 'https://a.com/3', 'https://a.com/4', 'https://a.com/5', 'https://a.com/6']) ->> 'error', 'invalid_request');
SELECT t.eq('ninguna', t.reg('X', ARRAY[]::text[]) ->> 'error', 'invalid_request');
SELECT t.eq('nula', t.reg('X', NULL) ->> 'error', 'invalid_request');
SELECT t.eq('repetidas', t.reg('X', ARRAY['https://a.com/1', 'https://a.com/1']) ->> 'error', 'invalid_request');
SELECT t.eq('una mala entre buenas rechaza todo', t.reg('X', ARRAY['https://a.com/1', 'javascript:alert(1)']) ->> 'error', 'invalid_request');
SELECT t.eq('nombre: 1 a 80 caracteres', (SELECT string_agg(coalesce(x ->> 'error', 'ok'), ',') FROM (VALUES (t.reg('', ARRAY['https://a.com/1'])), (t.reg('   ', ARRAY['https://a.com/1'])), (t.reg(NULL, ARRAY['https://a.com/1'])),
    (t.reg(repeat('n', 81), ARRAY['https://a.com/1'])), (t.reg(repeat('n', 80), ARRAY['https://a.com/1'])), (t.reg('Con' || chr(7) || 'control', ARRAY['https://a.com/1']))) v(x)), 'invalid_request,invalid_request,invalid_request,invalid_request,ok,invalid_request');
SELECT t.as_postgres();
SELECT t.eq('los rechazados no crearon clientes', t.val($$SELECT count(*) FROM public.oauth_client WHERE client_name = 'X' AND cardinality(redirect_uris) <> 5$$), '0');
SELECT t.as_anon();
SELECT t.eq('oauth_client_info: nombre y redirect_uris', public.oauth_client_info(t.cid('grok')), '{"client_name": "Grok Bot", "redirect_uris": ["https://grok.example.com/oauth/callback"]}'::jsonb);
SELECT t.ok(public.oauth_client_info('gfc_noexiste') IS NULL AND public.oauth_client_info(NULL) IS NULL AND public.oauth_client_info('x'' OR 1=1') IS NULL, 'oauth_client_info: null si no existe');

-- ---------------------------------------------------------------- camino feliz: aprobar → canjear → llamar → refresh → llamar
CREATE TEMP TABLE f1 AS SELECT t.flow('a2', 'grok', 'f1') AS j;
GRANT SELECT ON f1 TO PUBLIC;
SELECT t.eq('/token: access_token Bearer 3600 s, refresh_token y scope read', (SELECT string_agg(k, ',' ORDER BY k) FROM f1, jsonb_object_keys(j) k), 'access_token,expires_in,refresh_token,scope,token_type');
SELECT t.ok((SELECT (j ->> 'access_token') ~ '^gf_oat_[A-Za-z0-9_-]{43}$' AND (j ->> 'refresh_token') ~ '^gf_ort_[A-Za-z0-9_-]{43}$' AND j ->> 'token_type' = 'Bearer'
                    AND (j ->> 'expires_in')::int = 3600 AND j ->> 'scope' = 'read' FROM f1), 'formatos gf_oat_ / gf_ort_ + 43 caracteres');
SELECT t.ok((SELECT length(t.sv('f1:code')) = 43), 'el código tiene 43 caracteres');
SELECT t.eq('assistant_call con el access token: corre como la persona (a2: capacidad 2400)', t.call('f1') #>> '{data,hours,capacity_minutes}', '2400');
SELECT t.eq('mismos permisos que su dueña: a2 no ve finanzas', t.call('f1', 'get_agency_summary') #>> '{error,code}', 'forbidden');
SELECT t.eq('sí ve lo suyo (clientes)', t.call('f1', 'search_clients', '{"q":"Cliente"}') ->> 'ok', 'true');
SELECT t.eq('assistant_tools sigue igual (10 de lectura + 8 de escritura)', jsonb_array_length(public.assistant_tools()), 18);
SELECT t.as_postgres();
SELECT t.eq('el token de acceso es un assistant_token: kind oauth, scope read, ~1 hora, etiqueta = nombre del cliente, ligado al grant',
    t.val($$SELECT kind || '/' || scopes::text || '/' || label || '/' || (grant_id IS NOT NULL) || '/' || (abs(extract(epoch FROM expires_at - now()) - 3600) < 10) || '/' || use_count FROM public.assistant_token WHERE token_hash = private.token_hash(t.sv('f1:at'))$$),
    'oauth/{read}/Grok Bot/true/true/3');
SELECT t.eq('el refresh vence en 30 días', t.val($$SELECT (abs(extract(epoch FROM expires_at - now()) - 30 * 86400) < 10)::text FROM public.oauth_refresh WHERE token_hash = private.token_hash(t.sv('f1:rt'))$$), 'true');
SELECT t.eq('el código quedó usado', t.val($$SELECT (used_at IS NOT NULL)::text FROM public.oauth_code WHERE code_hash = private.token_hash(t.sv('f1:code'))$$), 'true');
SELECT t.eq('una sola app conectada, activa, con último uso', t.val($$SELECT count(*) || '/' || (min(last_used_at) IS NOT NULL) FROM public.oauth_grant WHERE revoked_at IS NULL$$), '1/true');
-- refresh
SELECT t.as_anon();
CREATE TEMP TABLE f1b AS SELECT t.refresh('grok', 'f1') AS j;
GRANT SELECT ON f1b TO PUBLIC;
SELECT t.ok((SELECT (j ->> 'access_token') ~ '^gf_oat_' AND (j ->> 'access_token') <> t.sv('f1:at') AND (j ->> 'refresh_token') <> t.sv('f1:rt') FROM f1b), 'el refresh emite tokens nuevos (rotación)');
SELECT t.eq('llamar con el access token nuevo', t.call('f12') #>> '{data,hours,capacity_minutes}', '2400');
SELECT t.eq('el access token anterior sigue valiendo hasta que vence', t.call('f1') ->> 'ok', 'true');
SELECT t.as_m('a2');
SELECT t.eq('el token de acceso no aparece en la lista de «Conectar con IA» (assistant_token_public)', t.cnt($$SELECT 1 FROM public.assistant_token_public WHERE kind = 'oauth'$$), 0);

-- ---------------------------------------------------------------- PKCE y redirect_uri
SELECT t.as_m('a2');
SELECT set_config('x.code', public.oauth_approve(t.cid('claude'), 'https://claude.ai/api/mcp/auth_callback', t.s256(t.ver('p1'))), true);
SELECT t.as_anon();
SELECT t.eq('verificador equivocado', public.oauth_exchange_code(t.cid('claude'), current_setting('x.code'), t.ver('otro'), 'https://claude.ai/api/mcp/auth_callback') ->> 'error', 'invalid_grant');
SELECT t.eq('verificador muy corto', public.oauth_exchange_code(t.cid('claude'), current_setting('x.code'), 'corto', 'https://claude.ai/api/mcp/auth_callback') ->> 'error', 'invalid_request');
SELECT t.eq('verificador con caracteres inválidos', public.oauth_exchange_code(t.cid('claude'), current_setting('x.code'), repeat('ñ', 50), 'https://claude.ai/api/mcp/auth_callback') ->> 'error', 'invalid_request');
SELECT t.eq('el challenge «plain» (el mismo valor) no sirve: solo S256', public.oauth_exchange_code(t.cid('claude'), current_setting('x.code'), t.s256(t.ver('p1')), 'https://claude.ai/api/mcp/auth_callback') ->> 'error', 'invalid_grant');
SELECT t.eq('otro redirect_uri en el canje', public.oauth_exchange_code(t.cid('claude'), current_setting('x.code'), t.ver('p1'), 'http://localhost:6274/oauth/callback') ->> 'error', 'invalid_grant');
SELECT t.eq('otro cliente con el mismo código', public.oauth_exchange_code(t.cid('grok'), current_setting('x.code'), t.ver('p1'), 'https://grok.example.com/oauth/callback') ->> 'error', 'invalid_grant');
SELECT t.eq('cliente desconocido', public.oauth_exchange_code('gfc_noexiste', current_setting('x.code'), t.ver('p1'), 'https://claude.ai/api/mcp/auth_callback') ->> 'error', 'invalid_client');
SELECT t.eq('faltan parámetros', public.oauth_exchange_code(t.cid('claude'), NULL, t.ver('p1'), 'https://claude.ai/api/mcp/auth_callback') ->> 'error', 'invalid_request');
SELECT t.eq('código inventado', public.oauth_exchange_code(t.cid('claude'), rpad('x', 43, 'y'), t.ver('p1'), 'https://claude.ai/api/mcp/auth_callback') ->> 'error', 'invalid_grant');
SELECT t.eq('los intentos fallidos no quemaron el código: con el verificador bueno sirve', public.oauth_exchange_code(t.cid('claude'), current_setting('x.code'), t.ver('p1'), 'https://claude.ai/api/mcp/auth_callback') ? 'access_token', true);
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.oauth_approve('gfc_noexiste', 'https://x.com/cb', '$$ || t.s256(t.ver('p2')) || $$')$$, 'invalid_client', 'approve: cliente desconocido');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback/', '$$ || t.s256(t.ver('p2')) || $$')$$, 'invalid_request', 'redirect_uri con barra de más');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callbac', '$$ || t.s256(t.ver('p2')) || $$')$$, 'invalid_request', 'redirect_uri prefijo');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://evil.example.com/cb', '$$ || t.s256(t.ver('p2')) || $$')$$, 'invalid_request', 'redirect_uri de otro sitio');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'HTTPS://claude.ai/api/mcp/auth_callback', '$$ || t.s256(t.ver('p2')) || $$')$$, 'invalid_request', 'redirect_uri con otra capitalización');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', NULL)$$, 'invalid_request', 'sin code_challenge');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', 'corto')$$, 'invalid_request', 'code_challenge corto');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', repeat('+', 43))$$, 'invalid_request', 'code_challenge que no es base64url');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', repeat('a', 129))$$, 'invalid_request', 'code_challenge de más de 128');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', '$$ || t.s256(t.ver('p2')) || $$', 'write')$$, 'invalid_request', 'scope write');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', '$$ || t.s256(t.ver('p2')) || $$', 'read write')$$, 'invalid_request', 'scope read write');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', '$$ || t.s256(t.ver('p2')) || $$', 'read', repeat('r', 2100))$$, 'invalid_request', 'resource enorme');
SELECT t.ok(length(public.oauth_approve(t.cid('claude'), 'https://claude.ai/api/mcp/auth_callback', t.s256(t.ver('p3')), NULL, 'https://x.supabase.co/functions/v1/mcp')) = 43, 'scope nulo = read; resource opcional');
SELECT t.ok(length(public.oauth_approve(t.cid('claude'), 'http://localhost:6274/oauth/callback', t.s256(t.ver('p3')), 'read')) = 43, 'otro redirect_uri registrado del mismo cliente');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', '$$ || t.s256(t.ver('p3')) || $$')$$, 'permission denied', 'anon no autoriza (la identidad sale de la sesión)');

-- ---------------------------------------------------------------- reutilización de un código
CREATE TEMP TABLE f2 AS SELECT t.flow('a2', 'cursor', 'f2') AS j;
GRANT SELECT ON f2 TO PUBLIC;
SELECT t.eq('canje normal', (SELECT j ? 'access_token' FROM f2), true);
SELECT t.eq('reutilizar el código: invalid_grant', public.oauth_exchange_code(t.cid('cursor'), t.sv('f2:code'), t.ver('f2'), 'cursor://anysphere.cursor-mcp/oauth/callback') ->> 'error', 'invalid_grant');
SELECT t.eq('y se revocó el grant: el access token ya no sirve (mismo error que cualquier token inválido)', t.call('f2') #>> '{error,code}', 'invalid_token');
SELECT t.eq('ni el refresh', public.oauth_refresh(t.cid('cursor'), t.sv('f2:rt')) ->> 'error', 'invalid_grant');
SELECT t.as_m('a2');
SELECT t.eq('la app ya no figura entre las conectadas', t.cnt($$SELECT 1 FROM public.list_oauth_grants() g WHERE g ->> 'client_name' = 'Cursor'$$), 0);

-- ---------------------------------------------------------------- reutilización de un refresh
SELECT t.as_anon();
CREATE TEMP TABLE f3 AS SELECT t.flow('a3', 'claude', 'f3') AS j;
GRANT SELECT ON f3 TO PUBLIC;
CREATE TEMP TABLE f3b AS SELECT t.refresh('claude', 'f3') AS j;
GRANT SELECT ON f3b TO PUBLIC;
SELECT t.eq('refresh normal (rotación)', (SELECT j ? 'refresh_token' FROM f3b), true);
SELECT t.eq('el access token nuevo anda', t.call('f32') ->> 'ok', 'true');
SELECT t.eq('usar el refresh VIEJO otra vez: invalid_grant', public.oauth_refresh(t.cid('claude'), t.sv('f3:rt')) ->> 'error', 'invalid_grant');
SELECT t.eq('y se revocó el grant entero: el access token nuevo ya no sirve', t.call('f32') #>> '{error,code}', 'invalid_token');
SELECT t.eq('ni el viejo', t.call('f3') #>> '{error,code}', 'invalid_token');
SELECT t.eq('ni el refresh nuevo', public.oauth_refresh(t.cid('claude'), t.sv('f32:rt')) ->> 'error', 'invalid_grant');
SELECT t.eq('refresh de otro cliente', public.oauth_refresh(t.cid('cursor'), t.sv('f1:rt')) ->> 'error', 'invalid_grant');
SELECT t.eq('cliente desconocido', public.oauth_refresh('gfc_noexiste', t.sv('f1:rt')) ->> 'error', 'invalid_client');
SELECT t.eq('refresh inventado', public.oauth_refresh(t.cid('grok'), 'gf_ort_' || repeat('Z', 43)) ->> 'error', 'invalid_grant');
SELECT t.eq('sin parámetros', public.oauth_refresh(NULL, NULL) ->> 'error', 'invalid_request');

-- ---------------------------------------------------------------- vencimientos
SELECT t.as_m('a4');
SELECT set_config('x.code2', public.oauth_approve(t.cid('grok'), 'https://grok.example.com/oauth/callback', t.s256(t.ver('e1'))), true);
SELECT t.as_postgres();
UPDATE public.oauth_code SET expires_at = now() - interval '1 second' WHERE code_hash = private.token_hash(current_setting('x.code2'));
SELECT t.as_anon();
SELECT t.eq('código vencido (5 min)', public.oauth_exchange_code(t.cid('grok'), current_setting('x.code2'), t.ver('e1'), 'https://grok.example.com/oauth/callback') ->> 'error', 'invalid_grant');
SELECT t.as_postgres();
SELECT t.eq('el código nace con 5 minutos', t.val($$SELECT (abs(extract(epoch FROM expires_at - created_at) - 300) < 2)::text FROM public.oauth_code WHERE code_hash = private.token_hash(t.sv('f1:code'))$$), 'true');
SELECT t.as_anon();
CREATE TEMP TABLE f4 AS SELECT t.flow('a4', 'grok', 'f4') AS j;
GRANT SELECT ON f4 TO PUBLIC;
SELECT t.as_postgres();
UPDATE public.assistant_token SET expires_at = now() - interval '1 second' WHERE token_hash = private.token_hash(t.sv('f4:at'));
SELECT t.as_anon();
SELECT t.eq('access token vencido (1 h)', t.call('f4') #>> '{error,code}', 'invalid_token');
SELECT t.eq('el refresh sigue sirviendo y da un access token nuevo', t.refresh('grok', 'f4') ? 'access_token', true);
SELECT t.eq('que anda', t.call('f42') ->> 'ok', 'true');
SELECT t.as_postgres();
UPDATE public.oauth_refresh SET expires_at = now() - interval '1 second' WHERE token_hash = private.token_hash(t.sv('f42:rt'));
SELECT t.as_anon();
SELECT t.eq('refresh vencido (30 días)', public.oauth_refresh(t.cid('grok'), t.sv('f42:rt')) ->> 'error', 'invalid_grant');

-- ---------------------------------------------------------------- revocar: oauth_revoke
CREATE TEMP TABLE f5 AS SELECT t.flow('a2', 'claude', 'f5') AS j;
GRANT SELECT ON f5 TO PUBLIC;
SELECT t.eq('oauth_revoke de un access token: siempre responde sin error', (SELECT count(*) FROM (SELECT public.oauth_revoke(t.sv('f5:at'))) z), 1::bigint);
SELECT t.eq('ese access token ya no sirve', t.call('f5') #>> '{error,code}', 'invalid_token');
SELECT t.eq('el refresh del mismo grant sigue (solo se revocó ese token)', t.refresh('claude', 'f5') ? 'access_token', true);
SELECT t.eq('el nuevo anda', t.call('f52') ->> 'ok', 'true');
SELECT public.oauth_revoke(t.sv('f52:rt'));
SELECT t.eq('revocar un refresh cierra el grant entero: el access token nuevo, muerto', t.call('f52') #>> '{error,code}', 'invalid_token');
SELECT t.eq('y ya no se puede refrescar', public.oauth_refresh(t.cid('claude'), t.sv('f52:rt')) ->> 'error', 'invalid_grant');
SELECT t.eq('revocar algo que no existe / vacío / nulo / enorme no falla ni avisa', (SELECT count(*) FROM (SELECT public.oauth_revoke('gf_oat_' || repeat('Q', 43)), public.oauth_revoke(''), public.oauth_revoke(NULL), public.oauth_revoke(repeat('x', 500))) z), 1::bigint);
SELECT t.eq('revocar dos veces el mismo tampoco', (SELECT count(*) FROM (SELECT public.oauth_revoke(t.sv('f5:at'))) z), 1::bigint);
SELECT t.eq('un token personal (gf_pat_) no se revoca por acá', (SELECT count(*) FROM (SELECT public.oauth_revoke('gf_pat_' || repeat('Q', 43))) z), 1::bigint);

-- ---------------------------------------------------------------- list_oauth_grants / revoke_oauth_grant
CREATE TEMP TABLE f6 AS SELECT t.flow('a2', 'cursor', 'f6') AS j;
GRANT SELECT ON f6 TO PUBLIC;
CREATE TEMP TABLE f7 AS SELECT t.flow('a3', 'grok', 'f7') AS j;
GRANT SELECT ON f7 TO PUBLIC;
CREATE TEMP TABLE f8 AS SELECT t.flow('b1', 'claude', 'f8') AS j;
GRANT SELECT ON f8 TO PUBLIC;
SELECT t.as_m('a2');
SELECT t.eq('a2 (sin equipo:manage) ve solo las suyas', (SELECT string_agg((g ->> 'client_name') || ':' || (g ->> 'mine') || ':' || (g ->> 'member_name'), ',' ORDER BY g ->> 'client_name') FROM public.list_oauth_grants() g),
    'Cursor:true:Beto Account,Grok Bot:true:Beto Account');
SELECT t.eq('campos: id, cliente, persona, scopes, creada y último uso (nada secreto)', (SELECT string_agg(k, ',' ORDER BY k) FROM (SELECT jsonb_object_keys(q.g) k FROM (SELECT g FROM public.list_oauth_grants() g LIMIT 1) q) z),
    'client_id,client_name,created_at,id,last_used_at,member_id,member_name,mine,scopes');
SELECT t.as_postgres();
SELECT t.set_id('g_a3', (SELECT id FROM public.oauth_grant WHERE member_id = t.id('a3') AND revoked_at IS NULL));
SELECT t.set_id('g_a2', (SELECT id FROM public.oauth_grant g JOIN public.oauth_client c USING (client_id) WHERE member_id = t.id('a2') AND c.client_name = 'Cursor' AND revoked_at IS NULL));
SELECT t.set_id('g_b1', (SELECT id FROM public.oauth_grant WHERE member_id = t.id('b1')));
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.revoke_oauth_grant('$$ || t.id('g_a3') || $$')$$, 'no existe o no tenés acceso', 'a2 no revoca la app de a3');
SELECT t.fails($$SELECT public.revoke_oauth_grant('$$ || t.id('g_b1') || $$')$$, 'no existe o no tenés acceso', 'ni la de otra agencia');
SELECT t.as_m('a1');   -- equipo:manage
SELECT t.eq('la dueña (equipo:manage) ve las de toda su agencia, no las de B', (SELECT string_agg((g ->> 'member_name') || '/' || (g ->> 'client_name') || '/' || (g ->> 'mine'), ',' ORDER BY g ->> 'member_name', g ->> 'client_name') FROM public.list_oauth_grants() g),
    'Beto Account/Cursor/false,Beto Account/Grok Bot/false,Caro Especialista/Grok Bot/false,Dani Finanzas/Grok Bot/false');
SELECT t.as_m('b1');
SELECT t.eq('la dueña de B ve solo la suya', (SELECT string_agg(g ->> 'member_name' || '/' || (g ->> 'client_name'), ',') FROM public.list_oauth_grants() g), 'Sergio Sur/Claude');
SELECT t.fails($$SELECT public.revoke_oauth_grant('$$ || t.id('g_a3') || $$')$$, 'no existe o no tenés acceso', 'B no revoca la de A (aunque sea dueña)');
SELECT t.eq('el token de B corre en B', (SELECT public.assistant_call(t.sv('f8:at'), 'search_clients', '{"q":"Cliente"}') #>> '{data,clients,0,name}'), 'Cliente Sur');
SELECT t.as_m('a1');
SELECT public.revoke_oauth_grant(t.id('g_a3'));
SELECT t.as_anon();
SELECT t.eq('revocada por la dueña: el access token de a3 muere de inmediato', t.call('f7') #>> '{error,code}', 'invalid_token');
SELECT t.eq('y su refresh', public.oauth_refresh(t.cid('grok'), t.sv('f7:rt')) ->> 'error', 'invalid_grant');
SELECT t.as_m('a2');
SELECT public.revoke_oauth_grant(t.id('g_a2'));
SELECT t.as_anon();
SELECT t.eq('a2 revoca la suya: muere su token', t.call('f6') #>> '{error,code}', 'invalid_token');
SELECT t.as_m('a1');
SELECT t.eq('revocar una ya revocada es inocuo', (SELECT count(*) FROM (SELECT public.revoke_oauth_grant(t.id('g_a2'))) z), 1::bigint);
SELECT t.eq('quedan las de a2 con Grok (f1) y a4 con Grok (f4)', (SELECT string_agg(g ->> 'member_name' || '/' || (g ->> 'client_name'), ',' ORDER BY g ->> 'member_name') FROM public.list_oauth_grants() g), 'Beto Account/Grok Bot,Dani Finanzas/Grok Bot');
-- volver a autorizar reactiva el MISMO grant, pero los tokens viejos siguen muertos
SELECT t.as_anon();
CREATE TEMP TABLE f9 AS SELECT t.flow('a2', 'cursor', 'f9') AS j;
GRANT SELECT ON f9 TO PUBLIC;
SELECT t.eq('al reautorizar, el token nuevo anda', t.call('f9') ->> 'ok', 'true');
SELECT t.eq('los viejos de esa app, no', t.call('f6') #>> '{error,code}', 'invalid_token');
SELECT t.as_postgres();
SELECT t.eq('mismo grant reactivado', t.val($$SELECT (id = '$$ || t.id('g_a2') || $$' AND revoked_at IS NULL)::text FROM public.oauth_grant WHERE member_id = '$$ || t.id('a2') || $$' AND client_id = '$$ || t.cid('cursor') || $$'$$), 'true');

-- ---------------------------------------------------------------- persona inactiva / invitación pendiente
SELECT t.as_postgres();
UPDATE public.member SET active = false WHERE id = t.id('a6');
UPDATE public.member SET auth_user_id = NULL WHERE id = t.id('a5');
SELECT t.as_m('a6');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', '$$ || t.s256(t.ver('i1')) || $$')$$, 'no pertenece a ninguna agencia|permission|invalid_request', 'inactiva: no autoriza');
SELECT t.as_m('a5');
SELECT t.fails($$SELECT public.oauth_approve('$$ || t.cid('claude') || $$', 'https://claude.ai/api/mcp/auth_callback', '$$ || t.s256(t.ver('i1')) || $$')$$, 'no pertenece a ninguna agencia|permission|invalid_request', 'invitación pendiente: no autoriza');
-- una persona con tokens vivos que se desactiva: todo deja de servir
SELECT t.as_anon();
CREATE TEMP TABLE f10 AS SELECT t.flow('a3', 'claude', 'f10') AS j;
GRANT SELECT ON f10 TO PUBLIC;
SELECT t.eq('antes de desactivarla anda', t.call('f10') ->> 'ok', 'true');
SELECT t.as_m('a3');
SELECT set_config('x.code3', public.oauth_approve(t.cid('grok'), 'https://grok.example.com/oauth/callback', t.s256(t.ver('i2'))), true);
SELECT t.as_postgres();
UPDATE public.member SET active = false WHERE id = t.id('a3');
SELECT t.as_anon();
SELECT t.eq('desactivada: su access token, invalid_token', t.call('f10') #>> '{error,code}', 'invalid_token');
SELECT t.eq('su refresh, invalid_grant', public.oauth_refresh(t.cid('claude'), t.sv('f10:rt')) ->> 'error', 'invalid_grant');
SELECT t.eq('un código ya aprobado, tampoco se canjea', public.oauth_exchange_code(t.cid('grok'), current_setting('x.code3'), t.ver('i2'), 'https://grok.example.com/oauth/callback') ->> 'error', 'invalid_grant');
SELECT t.as_postgres();
UPDATE public.member SET active = true WHERE id = t.id('a3');
SELECT t.as_anon();
SELECT t.eq('reactivada, su grant sigue vivo y el token anda otra vez', t.call('f10') ->> 'ok', 'true');
SELECT t.as_postgres();
UPDATE public.member SET auth_user_id = NULL WHERE id = t.id('a3');
SELECT t.as_anon();
SELECT t.eq('con la invitación pendiente de nuevo: invalid_token', t.call('f10') #>> '{error,code}', 'invalid_token');
SELECT t.as_postgres();
UPDATE public.member SET auth_user_id = t.id('uid_a3') WHERE id = t.id('a3');

-- ---------------------------------------------------------------- límites y auditoría con el token OAuth
SELECT t.as_anon();
CREATE TEMP TABLE f11 AS SELECT t.flow('a1', 'grok', 'f11') AS j;
GRANT SELECT ON f11 TO PUBLIC;
SELECT t.as_postgres();
INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, ok) SELECT t.id('A'), t.id('a1'), (SELECT id FROM public.assistant_token WHERE token_hash = private.token_hash(t.sv('f11:at'))), 'list_alerts', true FROM generate_series(1, 120);
SELECT t.as_anon();
SELECT t.eq('120 por hora por token: también rige para el token OAuth', t.call('f11') #>> '{error,code}', 'rate_limited');
SELECT t.eq('un token OAuth nuevo del mismo grant (otro refresh) tiene su propio contador', t.refresh('grok', 'f11') ? 'access_token', true);
SELECT t.eq('y corre como la dueña (puede ver las finanzas)', t.call('f112', 'get_agency_summary') ->> 'ok', 'true');

-- ---------------------------------------------------------------- permisos de ejecución y tablas
SELECT t.as_postgres();
SELECT t.eq('EXECUTE: anon solo las 5 anónimas; authenticated las 8; PUBLIC ninguna',
    (SELECT string_agg(p.proname || '=' || has_function_privilege('anon', p.oid, 'EXECUTE')::int || has_function_privilege('authenticated', p.oid, 'EXECUTE')::int ||
                       (EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE'))::int, ',' ORDER BY p.proname)
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname LIKE '%oauth%'),
    'list_oauth_grants=010,oauth_approve=010,oauth_client_info=110,oauth_exchange_code=110,oauth_refresh=110,oauth_register_client=110,oauth_revoke=110,revoke_oauth_grant=010');
SELECT t.eq('las funciones privadas de OAuth no son de anon ni de authenticated', (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'private' AND (p.proname LIKE 'oauth%' OR p.proname = 'pkce_s256') AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))), 0);
SELECT t.as_anon();
SELECT t.fails('SELECT * FROM public.oauth_client', 'permission denied', 'anon no lee oauth_client');
SELECT t.fails('SELECT * FROM public.oauth_grant', 'permission denied', 'ni oauth_grant');
SELECT t.fails('SELECT * FROM public.oauth_code', 'permission denied', 'ni oauth_code');
SELECT t.fails('SELECT * FROM public.oauth_refresh', 'permission denied', 'ni oauth_refresh');
SELECT t.fails($$INSERT INTO public.oauth_client (client_id, client_name, redirect_uris) VALUES ('gfc_' || repeat('a', 22), 'x', ARRAY['https://a.com/cb'])$$, 'permission denied', 'ni inserta clientes directo');
SELECT t.fails($$SELECT public.list_oauth_grants()$$, 'permission denied', 'anon no lista apps conectadas');
SELECT t.fails($$SELECT public.revoke_oauth_grant(gen_random_uuid())$$, 'permission denied', 'ni revoca');
SELECT t.as_m('a1');
SELECT t.fails('SELECT * FROM public.oauth_client', 'permission denied', 'authenticated tampoco lee oauth_client');
SELECT t.fails('SELECT * FROM public.oauth_grant', 'permission denied', 'ni oauth_grant');
SELECT t.fails('SELECT * FROM public.oauth_code', 'permission denied', 'ni oauth_code');
SELECT t.fails('SELECT * FROM public.oauth_refresh', 'permission denied', 'ni oauth_refresh');
SELECT t.fails($$UPDATE public.oauth_grant SET revoked_at = NULL$$, 'permission denied', 'ni reactiva un grant a mano');
SELECT t.fails($$UPDATE public.assistant_token SET grant_id = NULL$$, 'permission denied', 'ni toca assistant_token');

-- ---------------------------------------------------------------- auditoría y secretos
SELECT t.as_postgres();
SELECT t.eq('eventos de OAuth en ai_audit con la persona identificada',
    t.val($$SELECT string_agg(DISTINCT replace(tool, 'oauth:', ''), ',' ORDER BY replace(tool, 'oauth:', '')) FROM public.ai_audit WHERE tool LIKE 'oauth:%'$$), 'approve,code_reuse,exchange,refresh,refresh_reuse,revoke,revoke_grant');
SELECT t.eq('todos con persona y agencia; los rechazados con su código', t.val($$SELECT count(*) FILTER (WHERE member_id IS NULL OR tenant_id IS NULL) || '/' || bool_and(ok = (error_code IS NULL)) FROM public.ai_audit WHERE tool LIKE 'oauth:%'$$), '0/true');
SELECT t.eq('la reutilización quedó registrada como rechazo', t.val($$SELECT string_agg(tool || ':' || error_code, ',' ORDER BY tool) FROM public.ai_audit WHERE tool IN ('oauth:code_reuse', 'oauth:refresh_reuse')$$), 'oauth:code_reuse:invalid_grant,oauth:refresh_reuse:invalid_grant');
SELECT t.eq('args de los eventos: solo el client_id (público)', t.val($$SELECT string_agg(DISTINCT (SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(args) k), '|') FROM public.ai_audit WHERE tool LIKE 'oauth:%'$$), 'client_id');
SELECT t.eq('ningún secreto (código, token de acceso, refresh) en ai_audit', t.val($$SELECT count(*) FROM public.ai_audit a, t.sec s WHERE a::text LIKE '%' || s.v || '%'$$), '0');
SELECT t.eq('ni en assistant_token, oauth_grant, oauth_code, oauth_refresh, oauth_client', t.val($$SELECT (SELECT count(*) FROM public.assistant_token a, t.sec s WHERE a::text LIKE '%' || s.v || '%')
        + (SELECT count(*) FROM public.oauth_grant a, t.sec s WHERE a::text LIKE '%' || s.v || '%') + (SELECT count(*) FROM public.oauth_code a, t.sec s WHERE a::text LIKE '%' || s.v || '%')
        + (SELECT count(*) FROM public.oauth_refresh a, t.sec s WHERE a::text LIKE '%' || s.v || '%') + (SELECT count(*) FROM public.oauth_client a, t.sec s WHERE a::text LIKE '%' || s.v || '%')$$), '0');
SELECT t.eq('se guardan los hashes (SHA-256 hex) de código, access y refresh', t.val($$SELECT (SELECT count(*) FROM public.oauth_code WHERE code_hash = private.token_hash(t.sv('f1:code')))
        || '/' || (SELECT count(*) FROM public.assistant_token WHERE token_hash = private.token_hash(t.sv('f1:at'))) || '/' || (SELECT count(*) FROM public.oauth_refresh WHERE token_hash = private.token_hash(t.sv('f1:rt')))$$), '1/1/1');
SELECT t.eq('las llamadas con el token OAuth también se auditan, como las de cualquier token', t.val($$SELECT count(*) FROM public.ai_audit a JOIN public.assistant_token k ON k.id = a.token_id WHERE k.kind = 'oauth' AND a.tool NOT LIKE 'oauth:%' AND a.ok$$)::int > 3, true);

-- ---------------------------------------------------------------- límite de registros: 60 por hora en total
SELECT t.as_postgres();
INSERT INTO public.oauth_client (client_id, client_name, redirect_uris, created_at)
    SELECT 'gfc_' || lpad(i::text, 22, 'z'), 'Carga ' || i, ARRAY['https://carga.example.com/cb'], clock_timestamp() FROM generate_series(1, 60 - (SELECT count(*)::int FROM public.oauth_client WHERE created_at >= clock_timestamp() - interval '1 hour') ) i;
SELECT t.as_anon();
SELECT t.eq('el registro 61 de la hora: rate_limited', t.reg('Uno más', ARRAY['https://mas.example.com/cb']) ->> 'error', 'rate_limited');
SELECT t.as_postgres();
UPDATE public.oauth_client SET created_at = now() - interval '2 hours' WHERE client_name LIKE 'Carga %';
SELECT t.as_anon();
SELECT t.eq('pasada la hora vuelve a andar', t.reg('Uno más', ARRAY['https://mas.example.com/cb']) ? 'client_id', true);

ROLLBACK;
