-- Growthfy · conexiones de la agencia con servicios externos (docs/DATA-MODEL.md → «Conexiones», docs/CONNECTORS.md):
--   * connection          : una conexión por servicio (hoy: un servidor MCP remoto con token). Sin credenciales: solo si están cargadas y cómo
--                           salió la última prueba. La administra quien tiene agencia:manage.
--   * connection_account  : cuentas externas de una conexión, cada una asignada (o no) a un cliente.
--   * private.connection_secret : el token, CIFRADO por la Edge Function `connections` (AES-GCM con CONNECTIONS_SECRET_KEY, que no está en
--                           la base). Sin acceso desde la API.
--   * connection_service  : lo único que usa la Edge Function (service_role): leer el token cifrado, guardarlo y anotar la prueba.
--   * El módulo `connections` pasa a ser un módulo base (private.modules_for_profile) y se enciende en las agencias que ya eligieron módulos.
-- Vuelta atrás: rollback/20261127000100_connections_drop.sql.

BEGIN;

CREATE TABLE public.connection (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id          uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    provider           text NOT NULL CONSTRAINT connection_provider_check CHECK (provider IN ('mcp', 'search_console', 'ga4', 'google_ads', 'meta_ads')),
    name               text NOT NULL CONSTRAINT connection_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 80),
    endpoint_url       text CONSTRAINT connection_endpoint_check CHECK (endpoint_url IS NULL OR (endpoint_url ~ '^https://[^\s/@]+(/\S*)?$' AND length(endpoint_url) <= 500)),
    created_by         uuid DEFAULT private.current_member() REFERENCES public.member(id) ON DELETE SET NULL,
    -- lo escribe solo la Edge Function (connection_service)
    secret_set_at      timestamptz,
    secret_hint        text,
    last_check_at      timestamptz,
    last_check_ok      boolean,
    last_check_message text,
    tools              jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT connection_mcp_endpoint CHECK (provider <> 'mcp' OR endpoint_url IS NOT NULL)
);
CREATE INDEX connection_tenant_idx ON public.connection (tenant_id, created_at);
CREATE UNIQUE INDEX connection_name_uniq ON public.connection (tenant_id, lower(btrim(name)));

CREATE TABLE public.connection_account (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    connection_id uuid NOT NULL REFERENCES public.connection(id) ON DELETE CASCADE,
    external_id   text NOT NULL CONSTRAINT connection_account_external_len CHECK (length(btrim(external_id)) BETWEEN 1 AND 200),
    name          text CONSTRAINT connection_account_name_len CHECK (name IS NULL OR length(name) <= 80),
    client_id     uuid REFERENCES public.client(id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT connection_account_uniq UNIQUE (connection_id, external_id)
);
CREATE INDEX connection_account_tenant_idx ON public.connection_account (tenant_id, client_id);

CREATE TABLE private.connection_secret (
    connection_id uuid PRIMARY KEY REFERENCES public.connection(id) ON DELETE CASCADE,
    token_enc     text NOT NULL,
    updated_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.connection_secret ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.connection_secret FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON private.connection_secret FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON private.connection_secret FROM authenticated'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'REVOKE ALL ON private.connection_secret FROM service_role'; END IF;
END $$;

CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.connection FOR EACH ROW EXECUTE FUNCTION private.same_tenant('created_by:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.connection_account FOR EACH ROW EXECUTE FUNCTION private.same_tenant('connection_id:connection', 'client_id:client');

-- Tope por agencia, textos limpios y, si cambia la dirección o el proveedor, el token guardado deja de valer:
-- quien edita la conexión no puede mandar a otro servidor un token que cargó otra persona.
CREATE FUNCTION private.connection_biu() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    NEW.name := btrim(NEW.name);
    NEW.endpoint_url := nullif(btrim(NEW.endpoint_url), '');
    IF TG_OP = 'INSERT' THEN
        IF (SELECT count(*) FROM public.connection c WHERE c.tenant_id = NEW.tenant_id) >= 20 THEN
            RAISE EXCEPTION 'Llegaste al máximo de 20 conexiones. Quitá una para sumar otra.' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.provider IS DISTINCT FROM OLD.provider THEN
        RAISE EXCEPTION 'No se puede cambiar el servicio de una conexión. Creá una nueva.' USING ERRCODE = '23514';
    END IF;
    IF NEW.endpoint_url IS DISTINCT FROM OLD.endpoint_url THEN
        DELETE FROM private.connection_secret WHERE connection_id = OLD.id;
        NEW.secret_set_at := NULL; NEW.secret_hint := NULL; NEW.last_check_at := NULL; NEW.last_check_ok := NULL; NEW.last_check_message := NULL; NEW.tools := '[]'::jsonb;
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END $$;
CREATE TRIGGER b_connection_biu BEFORE INSERT OR UPDATE ON public.connection FOR EACH ROW EXECUTE FUNCTION private.connection_biu();

CREATE FUNCTION private.connection_account_biu() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    NEW.external_id := btrim(NEW.external_id);
    NEW.name := nullif(btrim(NEW.name), '');
    IF TG_OP = 'INSERT' AND (SELECT count(*) FROM public.connection_account a WHERE a.connection_id = NEW.connection_id) >= 200 THEN
        RAISE EXCEPTION 'Llegaste al máximo de 200 cuentas en esta conexión.' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
        RAISE EXCEPTION 'No se puede pasar una cuenta a otra conexión.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_connection_account_biu BEFORE INSERT OR UPDATE ON public.connection_account FOR EACH ROW EXECUTE FUNCTION private.connection_account_biu();

ALTER TABLE public.connection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_account ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE tab text;
BEGIN
    FOREACH tab IN ARRAY ARRAY['connection', 'connection_account'] LOOP
        EXECUTE format('CREATE POLICY admin_all ON public.%I FOR ALL TO authenticated
                          USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(''agencia:manage'')))
                          WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(''agencia:manage'')))', tab);
    END LOOP;
END $$;

REVOKE ALL ON public.connection, public.connection_account FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.connection, public.connection_account FROM anon'; END IF;
END $$;
REVOKE ALL ON public.connection, public.connection_account FROM authenticated;
GRANT SELECT, DELETE ON public.connection TO authenticated;
GRANT INSERT (provider, name, endpoint_url) ON public.connection TO authenticated;
GRANT UPDATE (name, endpoint_url) ON public.connection TO authenticated;
GRANT SELECT, DELETE ON public.connection_account TO authenticated;
GRANT INSERT (connection_id, external_id, name, client_id) ON public.connection_account TO authenticated;
GRANT UPDATE (external_id, name, client_id) ON public.connection_account TO authenticated;
GRANT ALL ON public.connection, public.connection_account TO service_role;

-- Lo que usa la Edge Function `connections` (service_role). Acciones:
--   get        { connection_id }                          → { connection, token_enc }
--   set_secret { connection_id, token_enc, hint }         → guarda el token cifrado; la prueba anterior deja de valer
--   set_check  { connection_id, ok, message, tools }      → anota el resultado de probar la conexión
CREATE FUNCTION public.connection_service(p_action text, p_tenant uuid, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    a jsonb := coalesce(p_args, '{}'::jsonb);
    v_c public.connection;
BEGIN
    IF p_tenant IS NULL OR NOT EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = p_tenant) THEN
        RAISE EXCEPTION 'La agencia no existe.' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_c FROM public.connection WHERE id = (a ->> 'connection_id')::uuid AND tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'La conexión no existe.' USING ERRCODE = 'P0002'; END IF;

    IF p_action = 'get' THEN
        RETURN jsonb_build_object('connection', to_jsonb(v_c), 'token_enc', (SELECT s.token_enc FROM private.connection_secret s WHERE s.connection_id = v_c.id));
    ELSIF p_action = 'set_secret' THEN
        IF coalesce(a ->> 'token_enc', '') = '' THEN RAISE EXCEPTION 'Falta el token.' USING ERRCODE = '23514'; END IF;
        INSERT INTO private.connection_secret (connection_id, token_enc) VALUES (v_c.id, a ->> 'token_enc')
        ON CONFLICT (connection_id) DO UPDATE SET token_enc = EXCLUDED.token_enc, updated_at = now();
        UPDATE public.connection SET secret_set_at = now(), secret_hint = left(a ->> 'hint', 12), last_check_at = NULL, last_check_ok = NULL, last_check_message = NULL
         WHERE id = v_c.id RETURNING * INTO v_c;
        RETURN jsonb_build_object('connection', to_jsonb(v_c));
    ELSIF p_action = 'set_check' THEN
        UPDATE public.connection SET last_check_at = now(), last_check_ok = coalesce((a ->> 'ok')::boolean, false), last_check_message = left(a ->> 'message', 400),
               tools = CASE WHEN jsonb_typeof(a -> 'tools') = 'array' THEN a -> 'tools' ELSE tools END
         WHERE id = v_c.id RETURNING * INTO v_c;
        RETURN jsonb_build_object('connection', to_jsonb(v_c));
    END IF;
    RAISE EXCEPTION 'Acción desconocida.' USING ERRCODE = '22023';
END $$;

-- Misma regla que modulesForProfile (js/data/onboarding.js): Conexiones es un módulo base.
CREATE OR REPLACE FUNCTION private.modules_for_profile(p jsonb) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
    v jsonb := private.normalize_agency_profile(p);
    v_s text[]; v_t text; v_rec text[] := '{}';
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    v_s := ARRAY(SELECT jsonb_array_elements_text(v -> 'services'));
    v_t := v ->> 'team_size';
    IF 'content' = ANY (v_s) THEN v_rec := v_rec || ARRAY['content', 'strategy']; END IF;
    IF 'branding' = ANY (v_s) THEN v_rec := v_rec || ARRAY['strategy', 'content']; END IF;
    IF 'consulting' = ANY (v_s) THEN v_rec := v_rec || ARRAY['strategy', 'proposals', 'reports']; END IF;
    IF 'ads' = ANY (v_s) OR 'seo' = ANY (v_s) THEN v_rec := v_rec || ARRAY['reports']; END IF;
    IF 'web' = ANY (v_s) THEN v_rec := v_rec || ARRAY['proposals']; END IF;
    IF v_t = '4-10' THEN v_rec := v_rec || ARRAY['capacity']; END IF;
    IF v_t IN ('11-30', '30+') THEN v_rec := v_rec || ARRAY['capacity', 'crm', 'proposals', 'reports']; END IF;
    RETURN ARRAY['home', 'clients', 'projects', 'tasks', 'invoices', 'expenses', 'team', 'agency', 'assistant', 'import', 'connections']
        || ARRAY(SELECT m.id FROM unnest(ARRAY['time', 'crm', 'proposals', 'content', 'strategy', 'capacity', 'reports']) WITH ORDINALITY AS m(id, o)
                  WHERE m.id = ANY (v_rec) ORDER BY m.o);
END $$;
-- Las agencias que ya eligieron módulos reciben Conexiones encendido (las de enabled_modules NULL ya lo ven).
UPDATE public.tenant_settings SET enabled_modules = enabled_modules || ARRAY['connections']
 WHERE enabled_modules IS NOT NULL AND NOT ('connections' = ANY (enabled_modules));

REVOKE ALL ON FUNCTION private.connection_biu(), private.connection_account_biu(), private.modules_for_profile(jsonb), public.connection_service(text, uuid, jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.connection_service(text, uuid, jsonb) FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.connection_service(text, uuid, jsonb) FROM authenticated'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.connection_service(text, uuid, jsonb) TO service_role'; END IF;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
