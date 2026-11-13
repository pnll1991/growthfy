-- Growthfy · el asistente como cliente MCP (docs/DATA-MODEL.md → «Herramientas externas del asistente»):
-- el servidor MCP de Growthfy le ofrece a la IA, además de sus herramientas, las de las conexiones que la agencia habilite.
--   * connection.slug              : identificador estable de la conexión (sale del nombre al crearla). La IA ve «<slug>__<herramienta>».
--   * connection.assistant_enabled : la agencia decide qué conexiones ve el asistente (apagado por defecto).
--   * connection.assistant_write   : además, si puede usar las herramientas que el servidor no declara de solo lectura (apagado por defecto).
--   * assistant_external_tools(token)        : lo que ese token puede usar (cualquiera con un token válido; no devuelve nada secreto).
--   * assistant_external_begin / _end        : solo service_role (Edge Function mcp). begin valida token, permiso, límites y conexión, deja la
--                                              llamada en ai_audit y devuelve la dirección y el token CIFRADO; end cierra la auditoría.
-- Quién: una persona con clientes:view (lo que llega de afuera son datos de clientes). Escribir pide además un token con permiso de escritura.
-- Vuelta atrás: rollback/20261128000100_assistant_external_drop.sql.

BEGIN;

ALTER TABLE public.connection
    ADD COLUMN slug text CONSTRAINT connection_slug_check CHECK (slug ~ '^[a-z0-9]+(_[a-z0-9]+)*$' AND length(slug) <= 16),
    ADD COLUMN assistant_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN assistant_write boolean NOT NULL DEFAULT false;

-- Slug libre para una agencia a partir de un nombre (misma regla que connections.slugFrom; si está tomado, _2, _3…).
CREATE FUNCTION private.connection_slug(p_tenant uuid, p_name text, p_skip uuid DEFAULT NULL) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_base text; v_try text; v_n int := 1;
BEGIN
    v_base := rtrim(left(btrim(regexp_replace(lower(coalesce(p_name, '')), '[^a-z0-9]+', '_', 'g'), '_'), 16), '_');
    IF v_base = '' THEN v_base := 'conexion'; END IF;
    v_try := v_base;
    WHILE EXISTS (SELECT 1 FROM public.connection c WHERE c.tenant_id = p_tenant AND c.slug = v_try AND c.id IS DISTINCT FROM p_skip) LOOP
        v_n := v_n + 1;
        v_try := rtrim(left(v_base, 16 - length('_' || v_n)), '_') || '_' || v_n;
    END LOOP;
    RETURN v_try;
END $$;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT id, tenant_id, name FROM public.connection WHERE slug IS NULL ORDER BY created_at, id LOOP
        UPDATE public.connection SET slug = private.connection_slug(r.tenant_id, r.name, r.id) WHERE id = r.id;
    END LOOP;
END $$;
ALTER TABLE public.connection ALTER COLUMN slug SET NOT NULL;
CREATE UNIQUE INDEX connection_slug_uniq ON public.connection (tenant_id, slug);

-- El slug se fija al crear y no cambia (los nombres de las herramientas quedan estables aunque se renombre la conexión).
CREATE FUNCTION private.connection_slug_biu() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN NEW.slug := private.connection_slug(NEW.tenant_id, NEW.name);
    ELSE NEW.slug := OLD.slug; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER c_connection_slug BEFORE INSERT OR UPDATE ON public.connection FOR EACH ROW EXECUTE FUNCTION private.connection_slug_biu();

GRANT UPDATE (assistant_enabled, assistant_write) ON public.connection TO authenticated;

-- Token → persona. NULL si el token no sirve (desconocido, revocado, vencido, sin lectura o de una persona inactiva).
CREATE FUNCTION private.assistant_token_member(p_token text) RETURNS public.assistant_token
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.assistant_token;
BEGIN
    IF p_token IS NULL OR length(p_token) NOT BETWEEN 10 AND 200 THEN RETURN NULL; END IF;
    SELECT t.* INTO v_t FROM public.assistant_token t JOIN public.member m ON m.id = t.member_id
     WHERE t.token_hash = private.token_hash(p_token) AND t.revoked_at IS NULL AND t.expires_at > now() AND 'read' = ANY (t.scopes)
       AND m.active AND m.auth_user_id IS NOT NULL;
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN v_t;
END $$;

-- Herramientas externas que puede usar un token: una fila por herramienta ofrecida, con la conexión de la que sale.
-- Conexión habilitada para el asistente, con token cargado y cuya última prueba no falló; herramienta de solo lectura, o cualquiera si la
-- conexión permite modificar y el token tiene permiso de escritura; nombre dentro de las reglas (connections.externalToolName).
CREATE FUNCTION private.assistant_external_catalog(p_t public.assistant_token) RETURNS TABLE (connection_id uuid, name text, remote_name text, tool jsonb, conn_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT c.id, c.slug || '__' || (x.t ->> 'name'), x.t ->> 'name', x.t, c.name
      FROM public.connection c CROSS JOIN LATERAL jsonb_array_elements(c.tools) WITH ORDINALITY AS x(t, ord)
     WHERE p_t.id IS NOT NULL AND c.tenant_id = p_t.tenant_id AND c.provider = 'mcp' AND c.assistant_enabled AND c.secret_set_at IS NOT NULL AND c.last_check_ok IS NOT FALSE
       AND 'clientes:view' = ANY (private.member_perms(p_t.member_id))
       AND (coalesce((x.t ->> 'read_only')::boolean, false) OR (c.assistant_write AND 'write' = ANY (p_t.scopes)))
       AND (c.slug || '__' || (x.t ->> 'name')) ~ '^[A-Za-z0-9_-]{1,64}$' AND left(x.t ->> 'name', 1) <> '_'
     ORDER BY c.created_at, c.id, x.ord
$$;

CREATE FUNCTION public.assistant_external_tools(p_token text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'name', k.name, 'title', k.conn_name || ': ' || k.remote_name,
               'description', left('[Servicio externo «' || k.conn_name || '»] ' || coalesce(k.tool ->> 'description', ''), 400),
               'input_schema', CASE WHEN jsonb_typeof(k.tool -> 'input_schema') = 'object' THEN k.tool -> 'input_schema' ELSE '{"type":"object"}'::jsonb END,
               'read_only', coalesce((k.tool ->> 'read_only')::boolean, false))), '[]'::jsonb)
      FROM private.assistant_external_catalog(private.assistant_token_member(p_token)) k
$$;

-- Antes de llamar al servicio externo. Devuelve { ok: true, audit_id, endpoint_url, token_enc, remote_tool } o { ok: false, error: { code, message } }.
CREATE FUNCTION public.assistant_external_begin(p_token text, p_tool text, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_invalid jsonb := assistant.err('invalid_token', 'Token inválido o vencido.');
    v_t public.assistant_token; v_k record; v_c public.connection; v_enc text; v_id uuid := gen_random_uuid();
    v_tool_name text := left(coalesce(p_tool, '(vacío)'), 60); v_args jsonb := coalesce(p_args, '{}'::jsonb); v_write boolean;
BEGIN
    v_t := private.assistant_token_member(p_token);
    IF v_t.id IS NULL THEN RETURN v_invalid; END IF;
    PERFORM 1 FROM public.assistant_token WHERE id = v_t.id FOR UPDATE;   -- serializa las llamadas de un mismo token (como assistant_call)

    IF (SELECT count(*) FROM public.ai_audit a WHERE a.token_id = v_t.id AND a.created_at >= clock_timestamp() - interval '1 hour' AND a.error_code IS DISTINCT FROM 'rate_limited') >= 120
       OR (SELECT count(*) FROM public.ai_audit a WHERE a.tenant_id = v_t.tenant_id AND a.created_at >= clock_timestamp() - interval '1 day' AND a.error_code IS DISTINCT FROM 'rate_limited') >= 2000 THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'rate_limited', 0);
        RETURN assistant.err('rate_limited', 'Demasiadas consultas seguidas. Probá de nuevo más tarde.');
    END IF;

    SELECT * INTO v_k FROM private.assistant_external_catalog(v_t) k WHERE k.name = p_tool LIMIT 1;
    IF NOT FOUND THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'unknown_tool', 0);
        RETURN assistant.err('unknown_tool', 'Esa herramienta no existe o no está habilitada para el asistente.');
    END IF;
    IF jsonb_typeof(v_args) <> 'object' OR octet_length(v_args::text) > 16000 THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'invalid_args', 0);
        RETURN assistant.err('invalid_args', 'Los argumentos no son válidos o son demasiado grandes.');
    END IF;
    v_write := NOT coalesce((v_k.tool ->> 'read_only')::boolean, false);
    IF v_write AND (SELECT count(*) FROM public.ai_audit a WHERE a.token_id = v_t.id AND a.created_at >= clock_timestamp() - interval '1 hour'
                       AND a.error_code IS DISTINCT FROM 'rate_limited' AND a.args ? '_external_write') >= 60 THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'rate_limited', 0);
        RETURN assistant.err('rate_limited', 'Demasiados cambios seguidos (máximo 60 por hora). Probá de nuevo más tarde.');
    END IF;

    SELECT * INTO v_c FROM public.connection WHERE id = v_k.connection_id;
    SELECT s.token_enc INTO v_enc FROM private.connection_secret s WHERE s.connection_id = v_c.id;
    IF v_enc IS NULL THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'not_configured', 0);
        RETURN assistant.err('not_configured', 'A esa conexión le falta el token. Pedile a quien administra la agencia que lo cargue en Conexiones.');
    END IF;

    INSERT INTO public.ai_audit (id, tenant_id, member_id, token_id, tool, args, ok, error_code)
    VALUES (v_id, v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name,
            CASE WHEN v_write THEN assistant.audit_args(v_args) || '{"_external_write":true}'::jsonb ELSE assistant.audit_args(v_args) END, false, 'pending');
    RETURN jsonb_build_object('ok', true, 'audit_id', v_id, 'endpoint_url', v_c.endpoint_url, 'token_enc', v_enc, 'remote_tool', v_k.remote_name);
END $$;

CREATE FUNCTION public.assistant_external_end(p_audit_id uuid, p_ok boolean, p_error_code text DEFAULT NULL) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ SELECT assistant.gate_end(p_audit_id, p_ok, p_error_code, NULL) $$;

REVOKE ALL ON FUNCTION private.connection_slug(uuid, text, uuid), private.connection_slug_biu(), private.assistant_token_member(text), private.assistant_external_catalog(public.assistant_token),
    public.assistant_external_tools(text), public.assistant_external_begin(text, text, jsonb), public.assistant_external_end(uuid, boolean, text) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.assistant_external_begin(text, text, jsonb), public.assistant_external_end(uuid, boolean, text) FROM anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.assistant_external_tools(text) TO anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.assistant_external_begin(text, text, jsonb), public.assistant_external_end(uuid, boolean, text) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.assistant_external_begin(text, text, jsonb), public.assistant_external_end(uuid, boolean, text) TO service_role';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.assistant_external_tools(text) TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
