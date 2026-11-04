-- Growthfy · OAuth 2.1 para clientes MCP interactivos (Grok Bot, Claude, ChatGPT) (docs/DATA-MODEL.md → «OAuth para clientes MCP interactivos»).
-- Growthfy es su propio servidor de autorización (público, PKCE S256, registro dinámico). El token de acceso (gf_oat_…, 1 h) es un assistant_token más, ligado a su
-- grant: assistant_call lo trata como cualquier otro (permisos de la persona, solo lectura, límites, auditoría) y revocar el grant (o desactivar a la persona) lo mata.
-- Los refresh (gf_ort_…, 30 días) rotan en cada uso y reutilizar uno ya usado, o un código ya usado, revoca el grant entero. Solo se guardan hashes.
-- Los errores de las RPC anónimas vuelven como valor { error, error_description } (una excepción deshacería la revocación por reutilización); oauth_approve lanza
-- (message = código RFC 6749, detail = descripción).
-- Vuelta atrás: rollback/20261111000100_oauth_drop.sql.

BEGIN;

-- ============================================================================================================ tablas
-- Cliente público registrado (RFC 7591). Sin secretos y sin agencia (se registra sin sesión): nadie lo lee ni escribe desde el navegador, solo las RPC.
CREATE TABLE public.oauth_client (
    client_id     text PRIMARY KEY CONSTRAINT oauth_client_id_check CHECK (client_id ~ '^gfc_[A-Za-z0-9_-]{22}$'),
    client_name   text NOT NULL CONSTRAINT oauth_client_name_len CHECK (length(btrim(client_name)) BETWEEN 1 AND 80),
    redirect_uris text[] NOT NULL CONSTRAINT oauth_client_uris_len CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_used_at  timestamptz
);
CREATE INDEX oauth_client_created_idx ON public.oauth_client (created_at);

-- «App conectada»: una por persona y cliente. Revocarla invalida todos sus tokens al instante.
CREATE TABLE public.oauth_grant (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id    uuid NOT NULL REFERENCES public.member(id) ON DELETE CASCADE,
    client_id    text NOT NULL REFERENCES public.oauth_client(client_id) ON DELETE CASCADE,
    scopes       text[] NOT NULL DEFAULT ARRAY['read'] CONSTRAINT oauth_grant_scopes_check CHECK (scopes = ARRAY['read']),
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    revoked_at   timestamptz,
    CONSTRAINT oauth_grant_uniq UNIQUE (member_id, client_id)
);
CREATE INDEX oauth_grant_tenant_idx ON public.oauth_grant (tenant_id);

CREATE TABLE public.oauth_code (
    code_hash      text PRIMARY KEY CONSTRAINT oauth_code_hash_check CHECK (code_hash ~ '^[0-9a-f]{64}$'),
    tenant_id      uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    grant_id       uuid NOT NULL REFERENCES public.oauth_grant(id) ON DELETE CASCADE,
    client_id      text NOT NULL REFERENCES public.oauth_client(client_id) ON DELETE CASCADE,
    redirect_uri   text NOT NULL,
    code_challenge text NOT NULL CONSTRAINT oauth_code_challenge_check CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43,128}$'),
    expires_at     timestamptz NOT NULL,
    used_at        timestamptz,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_code_grant_idx ON public.oauth_code (grant_id);

CREATE TABLE public.oauth_refresh (
    token_hash  text PRIMARY KEY CONSTRAINT oauth_refresh_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    tenant_id   uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    grant_id    uuid NOT NULL REFERENCES public.oauth_grant(id) ON DELETE CASCADE,
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    replaced_by text,
    revoked_at  timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_refresh_grant_idx ON public.oauth_refresh (grant_id);

CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.oauth_grant FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member');

ALTER TABLE public.oauth_client ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_code ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_refresh ENABLE ROW LEVEL SECURITY;
-- Sin políticas ni privilegios: ni anon ni authenticated leen o escriben estas tablas desde el navegador; solo las RPC (SECURITY DEFINER).
REVOKE ALL ON public.oauth_client, public.oauth_grant, public.oauth_code, public.oauth_refresh FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.oauth_client, public.oauth_grant, public.oauth_code, public.oauth_refresh FROM anon'; END IF;
END $$;
REVOKE ALL ON public.oauth_client, public.oauth_grant, public.oauth_code, public.oauth_refresh FROM authenticated;
GRANT ALL ON public.oauth_client, public.oauth_grant, public.oauth_code, public.oauth_refresh TO service_role;

-- El token de acceso OAuth es un assistant_token más (kind 'oauth', 1 hora, ligado a su grant).
ALTER TABLE public.assistant_token DROP CONSTRAINT assistant_token_kind_check;
ALTER TABLE public.assistant_token ADD CONSTRAINT assistant_token_kind_check CHECK (kind IN ('personal', 'session', 'oauth'));
ALTER TABLE public.assistant_token ADD COLUMN grant_id uuid REFERENCES public.oauth_grant(id) ON DELETE CASCADE;
ALTER TABLE public.assistant_token ADD CONSTRAINT assistant_token_grant_check CHECK ((kind = 'oauth') = (grant_id IS NOT NULL));
CREATE INDEX assistant_token_grant_idx ON public.assistant_token (grant_id) WHERE grant_id IS NOT NULL;
GRANT SELECT (grant_id) ON public.assistant_token TO authenticated;
-- «Conectar con IA» lista los tokens que crea la persona; los de acceso OAuth (uno por hora) se ven como apps conectadas en list_oauth_grants.
CREATE OR REPLACE VIEW public.assistant_token_public WITH (security_invoker = true) AS
    SELECT id, tenant_id, member_id, kind, label, token_prefix, scopes, expires_at, revoked_at, last_used_at, use_count, created_by, created_at
      FROM public.assistant_token WHERE kind <> 'oauth';

-- ============================================================================================================ ayudantes
CREATE OR REPLACE FUNCTION private.oauth_err(p_code text, p_desc text) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT jsonb_build_object('error', p_code, 'error_description', p_desc) $$;

-- Esquemas propios permitidos para redirect_uri (además de https y localhost): clientes de escritorio / IDE.
CREATE OR REPLACE FUNCTION private.oauth_custom_schemes() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT ARRAY['cursor'] $$;

-- NULL si el redirect_uri es aceptable; si no, el motivo.
CREATE OR REPLACE FUNCTION private.oauth_uri_error(p_uri text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE v_scheme text;
BEGIN
    IF p_uri IS NULL OR btrim(p_uri) = '' THEN RETURN 'Hay un redirect_uri vacío.'; END IF;
    IF length(p_uri) > 2048 THEN RETURN 'Un redirect_uri es demasiado largo.'; END IF;
    IF p_uri ~ '[[:space:][:cntrl:]]' THEN RETURN 'Un redirect_uri tiene espacios o caracteres de control.'; END IF;
    IF position('#' IN p_uri) > 0 THEN RETURN 'Un redirect_uri no puede llevar fragmento (#).'; END IF;
    IF position('*' IN p_uri) > 0 THEN RETURN 'Un redirect_uri no puede llevar comodines (*).'; END IF;
    IF position('\' IN p_uri) > 0 THEN RETURN 'Un redirect_uri no puede llevar barras invertidas.'; END IF;
    IF position('://' IN p_uri) = 0 THEN RETURN 'Un redirect_uri tiene que ser https://, http://localhost o un esquema permitido.'; END IF;
    v_scheme := split_part(p_uri, '://', 1);
    IF v_scheme = 'https' THEN
        IF p_uri ~ '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[^#*[:space:]\\]*)?$' THEN RETURN NULL; END IF;
        RETURN 'Un redirect_uri https:// no es válido (sin usuario, sin comodines).';
    ELSIF v_scheme = 'http' THEN
        IF p_uri ~ '^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?(/[^#*[:space:]\\]*)?$' THEN RETURN NULL; END IF;
        RETURN 'http:// solo se acepta para localhost o 127.0.0.1.';
    ELSIF v_scheme = ANY (private.oauth_custom_schemes()) THEN
        IF p_uri ~ ('^' || v_scheme || '://[A-Za-z0-9._-]+(:[0-9]{1,5})?(/[^#*[:space:]\\]*)?$') THEN RETURN NULL; END IF;
        RETURN 'El redirect_uri ' || v_scheme || ':// no es válido.';
    END IF;
    RETURN 'El esquema «' || left(v_scheme, 20) || '» no está permitido en redirect_uri.';
END $$;

-- PKCE S256: base64url(sha256(verifier)) sin relleno.
CREATE OR REPLACE FUNCTION private.pkce_s256(p_verifier text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT rtrim(translate(encode(sha256(convert_to(p_verifier, 'UTF8')), 'base64'), '+/', '-_'), '=') $$;

-- Evento de OAuth en ai_audit (solo cuando hay persona identificada). Nunca lleva secretos: ni códigos, ni verificadores, ni tokens.
CREATE OR REPLACE FUNCTION private.oauth_audit(p_tenant uuid, p_member uuid, p_event text, p_ok boolean, p_error text DEFAULT NULL, p_client text DEFAULT NULL) RETURNS void
LANGUAGE sql VOLATILE SET search_path = '' AS $$
    INSERT INTO public.ai_audit (tenant_id, member_id, tool, args, ok, error_code, duration_ms)
    SELECT p_tenant, p_member, 'oauth:' || p_event, CASE WHEN p_client IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('client_id', left(p_client, 40)) END, p_ok, p_error, 0
     WHERE p_tenant IS NOT NULL AND p_member IS NOT NULL
$$;

-- Revoca un grant y, de inmediato, todos sus tokens de acceso, sus refresh y sus códigos pendientes.
CREATE OR REPLACE FUNCTION private.oauth_revoke_grant(p_grant uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    UPDATE public.oauth_grant SET revoked_at = coalesce(revoked_at, now()) WHERE id = p_grant;
    UPDATE public.assistant_token SET revoked_at = coalesce(revoked_at, now()) WHERE grant_id = p_grant;
    UPDATE public.oauth_refresh SET revoked_at = coalesce(revoked_at, now()) WHERE grant_id = p_grant;
    UPDATE public.oauth_code SET used_at = coalesce(used_at, now()) WHERE grant_id = p_grant;
END $$;

-- Emite un access token (1 h) y un refresh (30 días) para un grant. Devuelve la respuesta de /token.
CREATE OR REPLACE FUNCTION private.oauth_issue(p_grant public.oauth_grant, p_client_name text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_at text := 'gf_oat_' || private.new_token(); v_rt text := 'gf_ort_' || private.new_token();
BEGIN
    INSERT INTO public.assistant_token (tenant_id, member_id, kind, label, token_hash, token_prefix, scopes, expires_at, created_by, grant_id)
    VALUES (p_grant.tenant_id, p_grant.member_id, 'oauth', left(btrim(p_client_name), 60), private.token_hash(v_at), left(v_at, 10), ARRAY['read'], now() + interval '1 hour', p_grant.member_id, p_grant.id);
    INSERT INTO public.oauth_refresh (token_hash, tenant_id, grant_id, expires_at) VALUES (private.token_hash(v_rt), p_grant.tenant_id, p_grant.id, now() + interval '30 days');
    UPDATE public.oauth_grant SET last_used_at = now() WHERE id = p_grant.id;
    RETURN jsonb_build_object('access_token', v_at, 'token_type', 'Bearer', 'expires_in', 3600, 'refresh_token', v_rt, 'scope', 'read');
END $$;

-- ============================================================================================================ RPC
-- Los errores vuelven como VALOR { error, error_description } (no como excepción): así los efectos de la detección de reutilización (revocar el grant) no se deshacen.
-- Códigos: invalid_request, invalid_client, invalid_grant; además rate_limited en el registro. oauth_approve (devuelve texto) sí lanza: message = el código, detail = la descripción.

CREATE OR REPLACE FUNCTION public.oauth_register_client(p_name text, p_redirect_uris text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_name text := btrim(coalesce(p_name, '')); v_uri text; v_err text; v_id text; v_dup int;
BEGIN
    IF length(v_name) NOT BETWEEN 1 AND 80 OR v_name ~ '[[:cntrl:]]' THEN RETURN private.oauth_err('invalid_request', 'client_name necesita entre 1 y 80 caracteres.'); END IF;
    IF p_redirect_uris IS NULL OR cardinality(p_redirect_uris) NOT BETWEEN 1 AND 5 THEN RETURN private.oauth_err('invalid_request', 'redirect_uris necesita entre 1 y 5 direcciones.'); END IF;
    FOREACH v_uri IN ARRAY p_redirect_uris LOOP
        v_err := private.oauth_uri_error(v_uri);
        IF v_err IS NOT NULL THEN RETURN private.oauth_err('invalid_request', v_err); END IF;
    END LOOP;
    SELECT count(DISTINCT u) INTO v_dup FROM unnest(p_redirect_uris) u;
    IF v_dup <> cardinality(p_redirect_uris) THEN RETURN private.oauth_err('invalid_request', 'Hay redirect_uris repetidos.'); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('oauth_register', 0));
    IF (SELECT count(*) FROM public.oauth_client WHERE created_at >= clock_timestamp() - interval '1 hour') >= 60 THEN
        RETURN private.oauth_err('rate_limited', 'Demasiados registros seguidos. Probá de nuevo más tarde.');
    END IF;
    v_id := 'gfc_' || left(private.new_token(), 22);
    INSERT INTO public.oauth_client (client_id, client_name, redirect_uris, created_at) VALUES (v_id, v_name, p_redirect_uris, clock_timestamp());
    RETURN jsonb_build_object('client_id', v_id, 'client_id_issued_at', floor(extract(epoch FROM now()))::bigint, 'client_name', v_name, 'redirect_uris', to_jsonb(p_redirect_uris),
        'grant_types', jsonb_build_array('authorization_code', 'refresh_token'), 'response_types', jsonb_build_array('code'), 'token_endpoint_auth_method', 'none');
END $$;

CREATE OR REPLACE FUNCTION public.oauth_client_info(p_client_id text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT jsonb_build_object('client_name', c.client_name, 'redirect_uris', to_jsonb(c.redirect_uris)) FROM public.oauth_client c WHERE c.client_id = p_client_id
$$;

-- La persona con sesión autoriza al cliente: devuelve el código de un solo uso (5 min). La identidad sale de la sesión (auth.uid()), nunca de un parámetro.
CREATE OR REPLACE FUNCTION public.oauth_approve(p_client_id text, p_redirect_uri text, p_code_challenge text, p_scope text DEFAULT 'read', p_resource text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_me uuid := private.current_member(); v_c public.oauth_client; v_g public.oauth_grant; v_code text;
BEGIN
    IF v_me IS NULL OR NOT EXISTS (SELECT 1 FROM public.member m WHERE m.id = v_me AND m.active AND m.auth_user_id IS NOT NULL) THEN
        RAISE EXCEPTION 'invalid_request' USING ERRCODE = '42501', DETAIL = 'Tu usuario no puede autorizar aplicaciones.';
    END IF;
    SELECT * INTO v_c FROM public.oauth_client WHERE client_id = p_client_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_client' USING ERRCODE = 'P0002', DETAIL = 'La aplicación no está registrada.'; END IF;
    IF p_redirect_uri IS NULL OR NOT p_redirect_uri = ANY (v_c.redirect_uris) THEN
        RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023', DETAIL = 'redirect_uri no coincide con ninguno de los registrados.';
    END IF;
    IF p_code_challenge IS NULL OR p_code_challenge !~ '^[A-Za-z0-9_-]{43,128}$' THEN
        RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023', DETAIL = 'Falta code_challenge (PKCE S256, base64url de 43 a 128 caracteres).';
    END IF;
    IF coalesce(btrim(p_scope), 'read') <> 'read' THEN RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023', DETAIL = 'Solo existe el scope «read».'; END IF;
    IF p_resource IS NOT NULL AND (length(p_resource) > 2048 OR p_resource ~ '[[:space:][:cntrl:]]') THEN
        RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023', DETAIL = 'resource no es válido.';
    END IF;
    INSERT INTO public.oauth_grant (tenant_id, member_id, client_id) VALUES (v_tenant, v_me, v_c.client_id)
    ON CONFLICT (member_id, client_id) DO UPDATE SET revoked_at = NULL, scopes = ARRAY['read'] RETURNING * INTO v_g;
    v_code := private.new_token();
    INSERT INTO public.oauth_code (code_hash, tenant_id, grant_id, client_id, redirect_uri, code_challenge, expires_at)
    VALUES (private.token_hash(v_code), v_tenant, v_g.id, v_c.client_id, p_redirect_uri, p_code_challenge, now() + interval '5 minutes');
    PERFORM private.oauth_audit(v_tenant, v_me, 'approve', true, NULL, v_c.client_id);
    RETURN v_code;
END $$;

CREATE OR REPLACE FUNCTION public.oauth_exchange_code(p_client_id text, p_code text, p_code_verifier text, p_redirect_uri text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_code public.oauth_code; v_g public.oauth_grant; v_c public.oauth_client; v_m public.member;
BEGIN
    IF p_client_id IS NULL OR p_code IS NULL OR p_code_verifier IS NULL OR p_redirect_uri IS NULL THEN RETURN private.oauth_err('invalid_request', 'Faltan parámetros.'); END IF;
    IF p_code_verifier !~ '^[A-Za-z0-9._~-]{43,128}$' THEN RETURN private.oauth_err('invalid_request', 'code_verifier no tiene el formato esperado (43 a 128 caracteres).'); END IF;
    SELECT * INTO v_c FROM public.oauth_client WHERE client_id = p_client_id;
    IF NOT FOUND THEN RETURN private.oauth_err('invalid_client', 'Aplicación desconocida.'); END IF;
    SELECT * INTO v_code FROM public.oauth_code WHERE code_hash = private.token_hash(p_code) FOR UPDATE;
    IF NOT FOUND OR v_code.client_id <> p_client_id THEN RETURN private.oauth_err('invalid_grant', 'El código no es válido o venció.'); END IF;
    SELECT * INTO v_g FROM public.oauth_grant WHERE id = v_code.grant_id FOR UPDATE;
    IF v_code.used_at IS NOT NULL THEN
        -- reutilización de un código: posible robo → se revoca el grant entero (y sus tokens)
        IF v_g.revoked_at IS NULL THEN
            PERFORM private.oauth_revoke_grant(v_g.id);
            PERFORM private.oauth_audit(v_g.tenant_id, v_g.member_id, 'code_reuse', false, 'invalid_grant', p_client_id);
        END IF;
        RETURN private.oauth_err('invalid_grant', 'El código ya se usó.');
    END IF;
    IF v_code.expires_at <= now() OR v_g.revoked_at IS NOT NULL THEN RETURN private.oauth_err('invalid_grant', 'El código no es válido o venció.'); END IF;
    IF v_code.redirect_uri <> p_redirect_uri THEN RETURN private.oauth_err('invalid_grant', 'redirect_uri no coincide con el de la autorización.'); END IF;
    IF private.pkce_s256(p_code_verifier) <> v_code.code_challenge THEN
        PERFORM private.oauth_audit(v_g.tenant_id, v_g.member_id, 'exchange', false, 'invalid_grant', p_client_id);
        RETURN private.oauth_err('invalid_grant', 'code_verifier no corresponde al code_challenge.');
    END IF;
    SELECT * INTO v_m FROM public.member WHERE id = v_g.member_id;
    IF NOT FOUND OR NOT v_m.active OR v_m.auth_user_id IS NULL THEN RETURN private.oauth_err('invalid_grant', 'La persona ya no puede usar la aplicación.'); END IF;
    UPDATE public.oauth_code SET used_at = now() WHERE code_hash = v_code.code_hash;
    UPDATE public.oauth_client SET last_used_at = now() WHERE client_id = p_client_id;
    PERFORM private.oauth_audit(v_g.tenant_id, v_g.member_id, 'exchange', true, NULL, p_client_id);
    RETURN private.oauth_issue(v_g, v_c.client_name);
END $$;

CREATE OR REPLACE FUNCTION public.oauth_refresh(p_client_id text, p_refresh_token text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_r public.oauth_refresh; v_g public.oauth_grant; v_c public.oauth_client; v_m public.member; v_out jsonb;
BEGIN
    IF p_client_id IS NULL OR p_refresh_token IS NULL THEN RETURN private.oauth_err('invalid_request', 'Faltan parámetros.'); END IF;
    SELECT * INTO v_c FROM public.oauth_client WHERE client_id = p_client_id;
    IF NOT FOUND THEN RETURN private.oauth_err('invalid_client', 'Aplicación desconocida.'); END IF;
    SELECT r.* INTO v_r FROM public.oauth_refresh r WHERE r.token_hash = private.token_hash(p_refresh_token) FOR UPDATE;
    IF NOT FOUND THEN RETURN private.oauth_err('invalid_grant', 'El refresh token no es válido o venció.'); END IF;
    SELECT * INTO v_g FROM public.oauth_grant WHERE id = v_r.grant_id FOR UPDATE;
    IF v_g.client_id <> p_client_id THEN RETURN private.oauth_err('invalid_grant', 'El refresh token no es válido o venció.'); END IF;
    IF v_r.used_at IS NOT NULL AND v_r.revoked_at IS NULL THEN
        -- reutilización de un refresh ya rotado: posible robo → se revoca el grant entero
        IF v_g.revoked_at IS NULL THEN
            PERFORM private.oauth_revoke_grant(v_g.id);
            PERFORM private.oauth_audit(v_g.tenant_id, v_g.member_id, 'refresh_reuse', false, 'invalid_grant', p_client_id);
        END IF;
        RETURN private.oauth_err('invalid_grant', 'El refresh token ya se usó: se cerró la sesión de la aplicación.');
    END IF;
    IF v_r.revoked_at IS NOT NULL OR v_r.expires_at <= now() OR v_g.revoked_at IS NOT NULL THEN RETURN private.oauth_err('invalid_grant', 'El refresh token no es válido o venció.'); END IF;
    SELECT * INTO v_m FROM public.member WHERE id = v_g.member_id;
    IF NOT FOUND OR NOT v_m.active OR v_m.auth_user_id IS NULL THEN RETURN private.oauth_err('invalid_grant', 'La persona ya no puede usar la aplicación.'); END IF;
    v_out := private.oauth_issue(v_g, v_c.client_name);
    UPDATE public.oauth_refresh SET used_at = now(), replaced_by = private.token_hash(v_out ->> 'refresh_token') WHERE token_hash = v_r.token_hash;
    UPDATE public.oauth_client SET last_used_at = now() WHERE client_id = p_client_id;
    PERFORM private.oauth_audit(v_g.tenant_id, v_g.member_id, 'refresh', true, NULL, p_client_id);
    RETURN v_out;
END $$;

-- RFC 7009: responde siempre igual, exista o no el token. Un access token se revoca solo; un refresh token cierra el grant entero.
CREATE OR REPLACE FUNCTION public.oauth_revoke(p_token text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.assistant_token; v_r public.oauth_refresh; v_g public.oauth_grant;
BEGIN
    IF p_token IS NULL OR length(p_token) NOT BETWEEN 10 AND 200 THEN RETURN; END IF;
    SELECT * INTO v_t FROM public.assistant_token WHERE token_hash = private.token_hash(p_token) AND kind = 'oauth';
    IF FOUND THEN
        UPDATE public.assistant_token SET revoked_at = coalesce(revoked_at, now()) WHERE id = v_t.id;
        PERFORM private.oauth_audit(v_t.tenant_id, v_t.member_id, 'revoke', true, NULL, NULL);
        RETURN;
    END IF;
    SELECT * INTO v_r FROM public.oauth_refresh WHERE token_hash = private.token_hash(p_token);
    IF FOUND THEN
        SELECT * INTO v_g FROM public.oauth_grant WHERE id = v_r.grant_id;
        PERFORM private.oauth_revoke_grant(v_g.id);
        PERFORM private.oauth_audit(v_g.tenant_id, v_g.member_id, 'revoke', true, NULL, v_g.client_id);
    END IF;
END $$;

-- Las apps conectadas de quien llama; con equipo:manage, las de toda la agencia.
CREATE OR REPLACE FUNCTION public.list_oauth_grants() RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_me uuid := private.current_member(); v_all boolean := private.has_perm('equipo:manage');
BEGIN
    RETURN QUERY
        SELECT jsonb_build_object('id', g.id, 'client_id', g.client_id, 'client_name', c.client_name, 'member_id', g.member_id, 'member_name', m.name, 'mine', g.member_id = v_me,
                                  'scopes', to_jsonb(g.scopes), 'created_at', g.created_at, 'last_used_at', g.last_used_at)
          FROM public.oauth_grant g JOIN public.oauth_client c ON c.client_id = g.client_id JOIN public.member m ON m.id = g.member_id
         WHERE g.tenant_id = v_tenant AND g.revoked_at IS NULL AND (g.member_id = v_me OR v_all)
         ORDER BY g.last_used_at DESC NULLS LAST, g.created_at DESC, g.id;
END $$;

CREATE OR REPLACE FUNCTION public.revoke_oauth_grant(p_id uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_me uuid := private.current_member(); v_g public.oauth_grant;
BEGIN
    SELECT * INTO v_g FROM public.oauth_grant WHERE id = p_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND OR (v_g.member_id <> v_me AND NOT private.has_perm('equipo:manage')) THEN RAISE EXCEPTION 'La aplicación conectada no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    PERFORM private.oauth_revoke_grant(v_g.id);
    PERFORM private.oauth_audit(v_tenant, v_me, 'revoke_grant', true, NULL, v_g.client_id);
END $$;

-- ============================================================================================================ el token OAuth entra por la misma compuerta que los demás
CREATE OR REPLACE FUNCTION assistant.gate_begin(p_token text, p_tool text, p_args jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_invalid jsonb := assistant.err('invalid_token', 'Token inválido o vencido.');
    v_t public.assistant_token; v_m public.member; v_tool jsonb; v_msg text; v_id uuid := gen_random_uuid();
    v_tool_name text := left(coalesce(p_tool, '(vacío)'), 60);
BEGIN
    IF p_token IS NULL OR length(p_token) NOT BETWEEN 10 AND 200 THEN RETURN v_invalid; END IF;
    SELECT * INTO v_t FROM public.assistant_token WHERE token_hash = private.token_hash(p_token) FOR UPDATE;   -- el bloqueo serializa las llamadas de un mismo token
    IF NOT FOUND THEN RETURN v_invalid; END IF;
    SELECT * INTO v_m FROM public.member WHERE id = v_t.member_id;
    IF v_t.revoked_at IS NOT NULL OR v_t.expires_at <= now() OR NOT ('read' = ANY (v_t.scopes))
       OR NOT FOUND OR NOT v_m.active OR v_m.auth_user_id IS NULL
       OR (v_t.grant_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.oauth_grant g WHERE g.id = v_t.grant_id AND g.revoked_at IS NOT NULL)) THEN   -- (token OAuth: el grant revocado lo mata)
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'invalid_token', 0);
        RETURN v_invalid;
    END IF;

    IF (SELECT count(*) FROM public.ai_audit a WHERE a.token_id = v_t.id AND a.created_at >= clock_timestamp() - interval '1 hour' AND a.error_code IS DISTINCT FROM 'rate_limited') >= 120
       OR (SELECT count(*) FROM public.ai_audit a WHERE a.tenant_id = v_t.tenant_id AND a.created_at >= clock_timestamp() - interval '1 day' AND a.error_code IS DISTINCT FROM 'rate_limited') >= 2000 THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'rate_limited', 0);
        RETURN assistant.err('rate_limited', 'Demasiadas consultas seguidas. Probá de nuevo más tarde.');
    END IF;

    SELECT e INTO v_tool FROM jsonb_array_elements(assistant.catalog()) e WHERE e ->> 'name' = p_tool;
    IF v_tool IS NULL THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'unknown_tool', 0);
        RETURN assistant.err('unknown_tool', 'Esa herramienta no existe.');
    END IF;
    v_msg := assistant.validate_args(v_tool -> 'input_schema', p_args);
    IF v_msg IS NOT NULL THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'invalid_args', 0);
        RETURN assistant.err('invalid_args', v_msg);
    END IF;

    INSERT INTO public.ai_audit (id, tenant_id, member_id, token_id, tool, args, ok, error_code)
    VALUES (v_id, v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'pending');
    RETURN jsonb_build_object('ok', true, 'audit_id', v_id, 'auth_user_id', v_m.auth_user_id);
END $$;

-- ============================================================================================================ permisos
DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f'
                AND NOT (n.nspname = 'public' AND p.proname IN ('portal_get', 'portal_act', 'assistant_tools', 'assistant_call')) LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
-- authenticated: la persona con sesión (consentimiento y «Conectar con IA»)
GRANT EXECUTE ON FUNCTION public.oauth_approve(text, text, text, text, text), public.list_oauth_grants(), public.revoke_oauth_grant(uuid) TO authenticated;
-- las Edge Functions llaman con la clave anónima: la identidad sale del código / token, nunca de un parámetro
GRANT EXECUTE ON FUNCTION public.oauth_register_client(text, text[]), public.oauth_client_info(text), public.oauth_exchange_code(text, text, text, text),
    public.oauth_refresh(text, text), public.oauth_revoke(text) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role;

-- Los GRANT de anon van al final (portal, asistente y OAuth).
REVOKE ALL ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb), public.assistant_tools(), public.assistant_call(text, text, jsonb),
    public.oauth_register_client(text, text[]), public.oauth_client_info(text), public.oauth_exchange_code(text, text, text, text), public.oauth_refresh(text, text),
    public.oauth_revoke(text) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb), public.assistant_tools(), public.assistant_call(text, text, jsonb),
                 public.oauth_register_client(text, text[]), public.oauth_client_info(text), public.oauth_exchange_code(text, text, text, text), public.oauth_refresh(text, text),
                 public.oauth_revoke(text) TO anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
