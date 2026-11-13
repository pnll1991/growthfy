-- El asistente como cliente MCP (20261128000100_assistant_external.sql): slug estable, qué herramientas externas ve cada token
-- (conexión habilitada, lectura por defecto, escritura con doble llave, permiso clientes:view), begin/end solo para service_role y auditoría.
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
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated, service_role;
CREATE FUNCTION t.tk(p_k text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT token FROM t.tok WHERE k = p_k $$;
CREATE FUNCTION t.names(p_k text) RETURNS text LANGUAGE sql AS $$
    SELECT coalesce(string_agg(x ->> 'name', ',' ORDER BY ord), '') FROM jsonb_array_elements(public.assistant_external_tools(t.tk(p_k))) WITH ORDINALITY AS z(x, ord) $$;
GRANT EXECUTE ON FUNCTION t.tk(text), t.names(text) TO anon, authenticated, service_role;

SELECT t.as_m('a1'); INSERT INTO t.tok VALUES ('a1r', public.create_assistant_token('a1 lectura') ->> 'token'), ('a1w', public.create_assistant_token('a1 escritura', 90, true) ->> 'token');
SELECT t.as_m('a3'); INSERT INTO t.tok VALUES ('a3w', public.create_assistant_token('a3', 90, true) ->> 'token');
SELECT t.as_m('b1'); INSERT INTO t.tok VALUES ('b1w', public.create_assistant_token('b1', 90, true) ->> 'token');

-- ---------------------------------------------------------------- slug
SELECT t.as_m('a1');
INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'Meta Ads (oficial)', 'https://mcp.example.com/ads');
SELECT t.set_id('k1', (SELECT id FROM public.connection));
INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'Meta ads: OFICIAL!', 'https://mcp.example.com/otro'), ('mcp', '¡¡¡', 'https://mcp.example.com/raro');
SELECT t.eq('slug desde el nombre; repetido suma _2; sin letras, «conexion»', (SELECT string_agg(slug, ',' ORDER BY slug) FROM public.connection), 'conexion,meta_ads_ofici_2,meta_ads_oficial');
UPDATE public.connection SET name = 'Meta' WHERE id = t.id('k1');
SELECT t.eq('renombrar no cambia el slug', (SELECT slug FROM public.connection WHERE id = t.id('k1')), 'meta_ads_oficial');
SELECT t.fails($$UPDATE public.connection SET slug = 'otro' WHERE id = t.id('k1')$$, 'permission denied', 'el navegador no escribe el slug');
DELETE FROM public.connection WHERE id <> t.id('k1');

-- token cargado, prueba ok y cuatro herramientas: dos de lectura, una que modifica y una con nombre inválido
SELECT t.as_service();
SELECT public.connection_service('set_secret', t.id('A'), jsonb_build_object('connection_id', t.id('k1'), 'token_enc', 'v1:iv:cifrado', 'hint', '…a1b2'));
SELECT public.connection_service('set_check', t.id('A'), jsonb_build_object('connection_id', t.id('k1'), 'ok', true, 'message', 'ok', 'tools',
    '[{"name":"get_insights","description":"Inversión y resultados","input_schema":{"type":"object","properties":{"account":{"type":"string"}}},"read_only":true},
      {"name":"list_accounts","description":"Cuentas","input_schema":{"type":"object"},"read_only":true},
      {"name":"pause_campaign","description":"Pausa una campaña","input_schema":{"type":"object"},"read_only":false},
      {"name":"con espacios","description":"x","input_schema":{"type":"object"},"read_only":true}]'::jsonb));

-- ---------------------------------------------------------------- qué ve cada token
SELECT t.as_anon();
SELECT t.eq('apagado por defecto: el asistente no ve nada', t.names('a1w'), '');
SELECT t.as_m('a1'); UPDATE public.connection SET assistant_enabled = true WHERE id = t.id('k1');
SELECT t.as_anon();
SELECT t.eq('habilitada: solo las de lectura, con el slug adelante', t.names('a1w'), 'meta_ads_oficial__get_insights,meta_ads_oficial__list_accounts');
SELECT t.eq('forma de una herramienta', (SELECT (x - 'name')::text FROM jsonb_array_elements(public.assistant_external_tools(t.tk('a1r'))) x LIMIT 1),
    '{"title": "Meta: get_insights", "read_only": true, "description": "[Servicio externo «Meta»] Inversión y resultados", "input_schema": {"type": "object", "properties": {"account": {"type": "string"}}}}');
SELECT t.eq('otra agencia no las ve', t.names('b1w'), '');
SELECT t.eq('un token cualquiera tampoco', (SELECT public.assistant_external_tools('gf_pat_inventado_inventado_inventado')::text), '[]');
SELECT t.as_m('a1'); UPDATE public.connection SET assistant_write = true WHERE id = t.id('k1');
SELECT t.as_anon();
SELECT t.eq('permitir modificar + token de escritura: aparece la que modifica', t.names('a1w'), 'meta_ads_oficial__get_insights,meta_ads_oficial__list_accounts,meta_ads_oficial__pause_campaign');
SELECT t.eq('con token de solo lectura, no', t.names('a1r'), 'meta_ads_oficial__get_insights,meta_ads_oficial__list_accounts');
SELECT t.eq('una especialista con clientes:view también las ve', t.names('a3w'), 'meta_ads_oficial__get_insights,meta_ads_oficial__list_accounts,meta_ads_oficial__pause_campaign');
SELECT t.as_postgres(); UPDATE public.member SET denies = ARRAY['clientes:view'] WHERE id = t.id('a3');
SELECT t.as_anon();
SELECT t.eq('sin clientes:view, ninguna', t.names('a3w'), '');

-- ---------------------------------------------------------------- llamar: solo la Edge Function
SELECT t.fails($$SELECT public.assistant_external_begin(t.tk('a1w'), 'meta_ads_oficial__get_insights', '{}')$$, 'permission denied', 'anon no puede pedir el token cifrado');
SELECT t.as_m('a1');
SELECT t.fails($$SELECT public.assistant_external_begin(t.tk('a1w'), 'meta_ads_oficial__get_insights', '{}')$$, 'permission denied', 'una persona con sesión tampoco');
SELECT t.as_service();
CREATE TEMP TABLE b AS SELECT public.assistant_external_begin(t.tk('a1r'), 'meta_ads_oficial__get_insights', '{"account":"act_1"}') AS j;
SELECT t.eq('begin devuelve lo que hace falta para llamar', (SELECT (j ->> 'ok') || '|' || (j ->> 'endpoint_url') || '|' || (j ->> 'token_enc') || '|' || (j ->> 'remote_tool') FROM b),
    'true|https://mcp.example.com/ads|v1:iv:cifrado|get_insights');
SELECT t.as_postgres();
SELECT t.eq('queda pendiente en la auditoría, a nombre de la persona', (SELECT tool || '|' || error_code || '|' || (member_id = t.id('a1')) || '|' || args::text FROM public.ai_audit WHERE id = (SELECT (j ->> 'audit_id')::uuid FROM b)),
    'meta_ads_oficial__get_insights|pending|true|{"account": "act_1"}');
SELECT t.as_service();
SELECT public.assistant_external_end((SELECT (j ->> 'audit_id')::uuid FROM b), true);
SELECT t.as_postgres();
SELECT t.eq('end cierra la auditoría y cuenta el uso del token', (SELECT a.ok || '|' || coalesce(a.error_code, '-') || '|' || k.use_count FROM public.ai_audit a JOIN public.assistant_token k ON k.id = a.token_id
    WHERE a.id = (SELECT (j ->> 'audit_id')::uuid FROM b)), 'true|-|1');
SELECT t.as_service();
SELECT t.eq('token de solo lectura no llama a la que modifica', public.assistant_external_begin(t.tk('a1r'), 'meta_ads_oficial__pause_campaign', '{}') #>> '{error,code}', 'unknown_tool');
SELECT t.eq('con escritura, sí', public.assistant_external_begin(t.tk('a1w'), 'meta_ads_oficial__pause_campaign', '{"id":"1"}') ->> 'remote_tool', 'pause_campaign');
SELECT t.eq('sin clientes:view', public.assistant_external_begin(t.tk('a3w'), 'meta_ads_oficial__get_insights', '{}') #>> '{error,code}', 'unknown_tool');
SELECT t.eq('otra agencia', public.assistant_external_begin(t.tk('b1w'), 'meta_ads_oficial__get_insights', '{}') #>> '{error,code}', 'unknown_tool');
SELECT t.eq('token inválido', public.assistant_external_begin('gf_pat_inventado_inventado_inventado', 'meta_ads_oficial__get_insights', '{}') #>> '{error,code}', 'invalid_token');
SELECT t.eq('argumentos que no son un objeto', public.assistant_external_begin(t.tk('a1w'), 'meta_ads_oficial__get_insights', '[1]') #>> '{error,code}', 'invalid_args');
SELECT t.as_m('a1'); UPDATE public.connection SET assistant_enabled = false WHERE id = t.id('k1');
SELECT t.as_service();
SELECT t.eq('al deshabilitar la conexión deja de funcionar al instante', public.assistant_external_begin(t.tk('a1w'), 'meta_ads_oficial__get_insights', '{}') #>> '{error,code}', 'unknown_tool');
SELECT t.as_m('a1'); UPDATE public.connection SET assistant_enabled = true, endpoint_url = 'https://otro.example.com/mcp' WHERE id = t.id('k1');
SELECT t.as_anon();
SELECT t.eq('cambiar la dirección (borra token y herramientas) las saca del asistente', t.names('a1w'), '');
SELECT t.as_postgres();
SELECT t.eq('los rechazos también quedan auditados', (SELECT count(*)::int FROM public.ai_audit WHERE error_code IN ('unknown_tool', 'invalid_args') AND tenant_id = t.id('A')), 4);

ROLLBACK;
