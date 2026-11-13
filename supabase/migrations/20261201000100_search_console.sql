-- Growthfy · conector de Google Search Console (docs/DATA-MODEL.md → «Search Console», docs/CONNECTORS.md):
--   * connection suma account_label (la cuenta de Google que autorizó) y last_sync_* (cómo salió la última sincronización).
--   * kpi_snapshot suma source ('manual' | 'search_console') y synced_at: la sincronización escribe clics e impresiones del canal `seo`
--     y NUNCA pisa un mes cargado a mano. Si alguien edita desde la app un mes sincronizado, pasa a ser manual.
--   * private.connection_oauth_state: el `state` de un inicio de sesión con Google en curso (un solo uso, 10 minutos).
--   * connection_service suma acciones para la Edge Function: oauth_begin, oauth_finish, put_accounts, sync_targets, put_kpis, set_sync.
--   * connection_oauth_take(state) y connection_sync_list(): solo service_role (la vuelta de Google y la sincronización diaria).
-- Vuelta atrás: rollback/20261201000100_search_console_drop.sql.

BEGIN;

ALTER TABLE public.connection
    ADD COLUMN account_label text CONSTRAINT connection_account_label_len CHECK (account_label IS NULL OR length(account_label) <= 120),
    ADD COLUMN last_sync_at timestamptz,
    ADD COLUMN last_sync_ok boolean,
    ADD COLUMN last_sync_message text;

ALTER TABLE public.kpi_snapshot
    ADD COLUMN source text NOT NULL DEFAULT 'manual' CONSTRAINT kpi_source_check CHECK (source IN ('manual', 'search_console')),
    ADD COLUMN synced_at timestamptz;

-- Lo que una persona escribe desde la app es manual (aunque ese mes viniera de una sincronización): así la próxima no se lo pisa.
CREATE FUNCTION private.kpi_snapshot_source() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF private.client_write() THEN NEW.source := 'manual'; NEW.synced_at := NULL; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER c_kpi_snapshot_source BEFORE INSERT OR UPDATE ON public.kpi_snapshot FOR EACH ROW EXECUTE FUNCTION private.kpi_snapshot_source();

CREATE TABLE private.connection_oauth_state (
    state_hash text PRIMARY KEY,
    tenant_id  uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id  uuid NOT NULL REFERENCES public.member(id) ON DELETE CASCADE,
    provider   text NOT NULL,
    verifier   text NOT NULL,
    return_to  text NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.connection_oauth_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.connection_oauth_state FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON private.connection_oauth_state FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON private.connection_oauth_state FROM authenticated'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'REVOKE ALL ON private.connection_oauth_state FROM service_role'; END IF;
END $$;

-- Lo que usa la Edge Function `connections` (service_role). Acciones nuevas (las de siempre siguen igual: get, set_secret, set_check):
--   oauth_begin   { provider, member_id, state, verifier, return_to }         guarda el inicio de sesión en curso (10 minutos, un solo uso)
--   oauth_finish  { provider, member_id, account_label, token_enc, hint }     crea la conexión de esa cuenta (o la reconecta) y guarda el token cifrado
--   put_accounts  { connection_id, accounts: [{ external_id, name }] }        suma las cuentas nuevas y actualiza nombres (no toca la asignación a clientes)
--   sync_targets  { connection_id }                                           → { connection, token_enc, accounts: [{ external_id, client_id }] } (solo las asignadas)
--   put_kpis      { connection_id, rows: [{ client_id, period, clicks, impressions }] } → { written, skipped_manual }
--   set_sync      { connection_id, ok, message }
CREATE OR REPLACE FUNCTION public.connection_service(p_action text, p_tenant uuid, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    a jsonb := coalesce(p_args, '{}'::jsonb);
    v_c public.connection; v_member uuid; v_label text; v_name text; v_n int := 1; v_written int := 0; v_skipped int := 0; v_rc int; r jsonb; v_cur text;
BEGIN
    IF p_tenant IS NULL OR NOT EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = p_tenant) THEN
        RAISE EXCEPTION 'La agencia no existe.' USING ERRCODE = 'P0002';
    END IF;

    -- ------------------------------------------------------------ inicio de sesión con el proveedor (todavía no hay conexión)
    IF p_action IN ('oauth_begin', 'oauth_finish') THEN
        IF a ->> 'provider' IS DISTINCT FROM 'search_console' THEN RAISE EXCEPTION 'Ese servicio todavía no se puede conectar.' USING ERRCODE = '22023'; END IF;
        SELECT m.id INTO v_member FROM public.member m WHERE m.id = (a ->> 'member_id')::uuid AND m.tenant_id = p_tenant AND m.active;
        IF v_member IS NULL THEN RAISE EXCEPTION 'La persona no existe en esta agencia.' USING ERRCODE = 'P0002'; END IF;
        IF p_action = 'oauth_begin' THEN
            IF length(coalesce(a ->> 'state', '')) < 32 OR length(coalesce(a ->> 'verifier', '')) < 32 OR coalesce(a ->> 'return_to', '') = '' THEN
                RAISE EXCEPTION 'Faltan datos para iniciar la conexión.' USING ERRCODE = '23514';
            END IF;
            DELETE FROM private.connection_oauth_state WHERE expires_at < now() OR member_id = v_member;   -- un inicio por persona a la vez
            INSERT INTO private.connection_oauth_state (state_hash, tenant_id, member_id, provider, verifier, return_to, expires_at)
            VALUES (private.token_hash(a ->> 'state'), p_tenant, v_member, a ->> 'provider', a ->> 'verifier', left(a ->> 'return_to', 500), now() + interval '10 minutes');
            RETURN jsonb_build_object('ok', true);
        END IF;
        IF coalesce(a ->> 'token_enc', '') = '' THEN RAISE EXCEPTION 'Falta el token.' USING ERRCODE = '23514'; END IF;
        v_label := nullif(left(btrim(coalesce(a ->> 'account_label', '')), 120), '');
        SELECT * INTO v_c FROM public.connection WHERE tenant_id = p_tenant AND provider = a ->> 'provider' AND account_label IS NOT DISTINCT FROM v_label FOR UPDATE;
        IF NOT FOUND THEN
            v_name := left('Search Console' || coalesce(' · ' || v_label, ''), 80);
            WHILE EXISTS (SELECT 1 FROM public.connection c WHERE c.tenant_id = p_tenant AND lower(btrim(c.name)) = lower(v_name)) LOOP
                v_n := v_n + 1; v_name := left('Search Console' || coalesce(' · ' || v_label, ''), 74) || ' (' || v_n || ')';
            END LOOP;
            INSERT INTO public.connection (tenant_id, provider, name, created_by, account_label) VALUES (p_tenant, a ->> 'provider', v_name, v_member, v_label) RETURNING * INTO v_c;
        END IF;
        INSERT INTO private.connection_secret (connection_id, token_enc) VALUES (v_c.id, a ->> 'token_enc')
        ON CONFLICT (connection_id) DO UPDATE SET token_enc = EXCLUDED.token_enc, updated_at = now();
        UPDATE public.connection SET secret_set_at = now(), secret_hint = left(a ->> 'hint', 12), last_check_at = NULL, last_check_ok = NULL, last_check_message = NULL
         WHERE id = v_c.id RETURNING * INTO v_c;
        RETURN jsonb_build_object('connection', to_jsonb(v_c));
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
    ELSIF p_action = 'put_accounts' THEN
        IF jsonb_typeof(a -> 'accounts') <> 'array' OR jsonb_array_length(a -> 'accounts') > 200 THEN RAISE EXCEPTION 'La lista de cuentas no es válida.' USING ERRCODE = '23514'; END IF;
        INSERT INTO public.connection_account (tenant_id, connection_id, external_id, name)
        SELECT p_tenant, v_c.id, btrim(x ->> 'external_id'), nullif(left(btrim(coalesce(x ->> 'name', '')), 80), '')
          FROM jsonb_array_elements(a -> 'accounts') x WHERE btrim(coalesce(x ->> 'external_id', '')) <> '' AND length(x ->> 'external_id') <= 200
        ON CONFLICT (connection_id, external_id) DO UPDATE SET name = coalesce(EXCLUDED.name, public.connection_account.name);
        RETURN jsonb_build_object('accounts', (SELECT count(*) FROM public.connection_account ca WHERE ca.connection_id = v_c.id));
    ELSIF p_action = 'sync_targets' THEN
        RETURN jsonb_build_object('connection', to_jsonb(v_c), 'token_enc', (SELECT s.token_enc FROM private.connection_secret s WHERE s.connection_id = v_c.id),
            'accounts', (SELECT coalesce(jsonb_agg(jsonb_build_object('external_id', ca.external_id, 'client_id', ca.client_id) ORDER BY ca.created_at, ca.id), '[]'::jsonb)
                           FROM public.connection_account ca JOIN public.client cl ON cl.id = ca.client_id
                          WHERE ca.connection_id = v_c.id AND cl.archived_at IS NULL));
    ELSIF p_action = 'put_kpis' THEN
        IF v_c.provider <> 'search_console' THEN RAISE EXCEPTION 'Esta conexión no trae datos.' USING ERRCODE = '22023'; END IF;
        IF jsonb_typeof(a -> 'rows') <> 'array' OR jsonb_array_length(a -> 'rows') > 5000 THEN RAISE EXCEPTION 'Los datos no son válidos.' USING ERRCODE = '23514'; END IF;
        SELECT s.currency INTO v_cur FROM public.tenant_settings s WHERE s.tenant_id = p_tenant;
        FOR r IN SELECT x FROM jsonb_array_elements(a -> 'rows') x LOOP
            -- solo clientes de esta agencia que tengan una cuenta de esta conexión asignada
            CONTINUE WHEN NOT EXISTS (SELECT 1 FROM public.connection_account ca WHERE ca.connection_id = v_c.id AND ca.client_id = (r ->> 'client_id')::uuid);
            INSERT INTO public.kpi_snapshot (tenant_id, client_id, period, channel, currency, clicks, impressions, source, synced_at)
            VALUES (p_tenant, (r ->> 'client_id')::uuid, private.period_of((r ->> 'period')::date), 'seo', coalesce(v_cur, 'ARS'),
                    least((r ->> 'clicks')::bigint, (r ->> 'impressions')::bigint), (r ->> 'impressions')::bigint, 'search_console', now())
            ON CONFLICT (client_id, period, channel) DO UPDATE SET clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions, synced_at = now()
             WHERE public.kpi_snapshot.source = 'search_console';
            GET DIAGNOSTICS v_rc = ROW_COUNT;
            IF v_rc > 0 THEN v_written := v_written + 1; ELSE v_skipped := v_skipped + 1; END IF;
        END LOOP;
        RETURN jsonb_build_object('written', v_written, 'skipped_manual', v_skipped);
    ELSIF p_action = 'set_sync' THEN
        UPDATE public.connection SET last_sync_at = now(), last_sync_ok = coalesce((a ->> 'ok')::boolean, false), last_sync_message = left(a ->> 'message', 400)
         WHERE id = v_c.id RETURNING * INTO v_c;
        RETURN jsonb_build_object('connection', to_jsonb(v_c));
    END IF;
    RAISE EXCEPTION 'Acción desconocida.' USING ERRCODE = '22023';
END $$;

-- La vuelta de Google: consume el `state` (un solo uso, sin vencer) y dice de quién era. NULL si no existe o venció.
CREATE FUNCTION public.connection_oauth_take(p_state text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v private.connection_oauth_state;
BEGIN
    DELETE FROM private.connection_oauth_state WHERE state_hash = private.token_hash(p_state) RETURNING * INTO v;
    IF NOT FOUND OR v.expires_at < now() THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('tenant_id', v.tenant_id, 'member_id', v.member_id, 'provider', v.provider, 'verifier', v.verifier, 'return_to', v.return_to);
END $$;

-- Conexiones que la sincronización diaria tiene que recorrer: las de Search Console con la cuenta conectada.
CREATE FUNCTION public.connection_sync_list() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('tenant_id', c.tenant_id, 'connection_id', c.id) ORDER BY c.created_at, c.id), '[]'::jsonb)
      FROM public.connection c WHERE c.provider = 'search_console' AND c.secret_set_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.connection_account ca WHERE ca.connection_id = c.id AND ca.client_id IS NOT NULL)
$$;

REVOKE ALL ON FUNCTION private.kpi_snapshot_source(), public.connection_service(text, uuid, jsonb), public.connection_oauth_take(text), public.connection_sync_list() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.connection_service(text, uuid, jsonb), public.connection_oauth_take(text), public.connection_sync_list() FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.connection_service(text, uuid, jsonb), public.connection_oauth_take(text), public.connection_sync_list() FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.connection_service(text, uuid, jsonb), public.connection_oauth_take(text), public.connection_sync_list() TO service_role';
    END IF;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
