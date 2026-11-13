-- Growthfy · conector de Meta Ads (docs/DATA-MODEL.md → «Meta Ads»):
--   * connection.secret_expires_at: cuándo vence el acceso (Meta entrega accesos de unos 60 días, sin refresh token). Solo lo escribe el servidor.
--   * kpi_snapshot acepta el origen `meta_ads` (el canal `meta` ya existía para la carga a mano).
--   * connection_service acepta el proveedor `meta_ads` en el inicio de sesión, guarda el vencimiento del acceso (`expires_at` en oauth_finish),
--     suma `renew_secret` (el acceso renovado antes de vencer) y guarda sus KPIs: inversión, impresiones, clics, leads, compras y su valor,
--     en el canal `meta`, sin pisar lo cargado a mano.
--   * connection_sync_list suma las conexiones de Meta Ads.
-- Vuelta atrás: rollback/20261204000100_meta_ads_drop.sql.

BEGIN;

ALTER TABLE public.connection ADD COLUMN secret_expires_at timestamptz;
ALTER TABLE public.kpi_snapshot
    DROP CONSTRAINT kpi_source_check,
    ADD CONSTRAINT kpi_source_check CHECK (source IN ('manual', 'search_console', 'ga4', 'google_ads', 'meta_ads'));

CREATE OR REPLACE FUNCTION public.connection_service(p_action text, p_tenant uuid, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    a jsonb := coalesce(p_args, '{}'::jsonb);
    v_c public.connection; v_member uuid; v_label text; v_name text; v_base text; v_n int := 1; v_written int := 0; v_skipped int := 0; v_rc int; r jsonb; v_cur text;
BEGIN
    IF p_tenant IS NULL OR NOT EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = p_tenant) THEN
        RAISE EXCEPTION 'La agencia no existe.' USING ERRCODE = 'P0002';
    END IF;

    -- ------------------------------------------------------------ inicio de sesión con el proveedor (todavía no hay conexión)
    IF p_action IN ('oauth_begin', 'oauth_finish') THEN
        IF a ->> 'provider' IS NULL OR NOT (a ->> 'provider' = ANY (ARRAY['search_console', 'ga4', 'google_ads', 'meta_ads'])) THEN RAISE EXCEPTION 'Ese servicio todavía no se puede conectar.' USING ERRCODE = '22023'; END IF;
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
            v_base := CASE a ->> 'provider' WHEN 'ga4' THEN 'Google Analytics' WHEN 'google_ads' THEN 'Google Ads' WHEN 'meta_ads' THEN 'Meta Ads' ELSE 'Search Console' END;
            v_name := left(v_base || coalesce(' · ' || v_label, ''), 80);
            WHILE EXISTS (SELECT 1 FROM public.connection c WHERE c.tenant_id = p_tenant AND lower(btrim(c.name)) = lower(v_name)) LOOP
                v_n := v_n + 1; v_name := left(v_base || coalesce(' · ' || v_label, ''), 74) || ' (' || v_n || ')';
            END LOOP;
            INSERT INTO public.connection (tenant_id, provider, name, created_by, account_label) VALUES (p_tenant, a ->> 'provider', v_name, v_member, v_label) RETURNING * INTO v_c;
        END IF;
        INSERT INTO private.connection_secret (connection_id, token_enc) VALUES (v_c.id, a ->> 'token_enc')
        ON CONFLICT (connection_id) DO UPDATE SET token_enc = EXCLUDED.token_enc, updated_at = now();
        UPDATE public.connection SET secret_set_at = now(), secret_hint = left(a ->> 'hint', 12), last_check_at = NULL, last_check_ok = NULL, last_check_message = NULL,
               secret_expires_at = nullif(a ->> 'expires_at', '')::timestamptz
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
    ELSIF p_action = 'renew_secret' THEN
        -- el mismo acceso, renovado antes de vencer (Meta): cambia el secreto y su vencimiento sin tocar el resultado de la última prueba
        IF coalesce(a ->> 'token_enc', '') = '' THEN RAISE EXCEPTION 'Falta el token.' USING ERRCODE = '23514'; END IF;
        UPDATE private.connection_secret SET token_enc = a ->> 'token_enc', updated_at = now() WHERE connection_id = v_c.id;
        IF NOT FOUND THEN RAISE EXCEPTION 'La conexión no tiene un acceso para renovar.' USING ERRCODE = 'P0002'; END IF;
        UPDATE public.connection SET secret_set_at = now(), secret_expires_at = nullif(a ->> 'expires_at', '')::timestamptz WHERE id = v_c.id RETURNING * INTO v_c;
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
        IF v_c.provider NOT IN ('search_console', 'ga4', 'google_ads', 'meta_ads') THEN RAISE EXCEPTION 'Esta conexión no trae datos.' USING ERRCODE = '22023'; END IF;
        IF jsonb_typeof(a -> 'rows') <> 'array' OR jsonb_array_length(a -> 'rows') > 5000 THEN RAISE EXCEPTION 'Los datos no son válidos.' USING ERRCODE = '23514'; END IF;
        SELECT s.currency INTO v_cur FROM public.tenant_settings s WHERE s.tenant_id = p_tenant;
        FOR r IN SELECT x FROM jsonb_array_elements(a -> 'rows') x LOOP
            -- solo clientes de esta agencia que tengan una cuenta de esta conexión asignada
            CONTINUE WHEN NOT EXISTS (SELECT 1 FROM public.connection_account ca WHERE ca.connection_id = v_c.id AND ca.client_id = (r ->> 'client_id')::uuid);
            IF v_c.provider = 'ga4' THEN
                -- sesiones, eventos clave e ingresos del sitio (canal web). Sin moneda de la propiedad no hay ingresos: nunca se mezclan monedas.
                INSERT INTO public.kpi_snapshot (tenant_id, client_id, period, channel, currency, sessions, conversions, revenue_cents, source, synced_at)
                VALUES (p_tenant, (r ->> 'client_id')::uuid, private.period_of((r ->> 'period')::date), 'web', coalesce(nullif(r ->> 'currency', ''), v_cur, 'ARS'),
                        (r ->> 'sessions')::bigint, (r ->> 'conversions')::int, CASE WHEN nullif(r ->> 'currency', '') IS NULL THEN NULL ELSE (r ->> 'revenue_cents')::bigint END, 'ga4', now())
                ON CONFLICT (client_id, period, channel) DO UPDATE SET sessions = EXCLUDED.sessions, conversions = EXCLUDED.conversions, revenue_cents = EXCLUDED.revenue_cents,
                       currency = EXCLUDED.currency, synced_at = now()
                 WHERE public.kpi_snapshot.source = 'ga4';
            ELSIF v_c.provider = 'meta_ads' THEN
                -- inversión, impresiones, clics en el enlace, leads, compras y su valor (canal meta), en la moneda de la cuenta publicitaria.
                INSERT INTO public.kpi_snapshot (tenant_id, client_id, period, channel, currency, spend_cents, impressions, clicks, leads, conversions, revenue_cents, source, synced_at)
                VALUES (p_tenant, (r ->> 'client_id')::uuid, private.period_of((r ->> 'period')::date), 'meta', coalesce(nullif(r ->> 'currency', ''), v_cur, 'ARS'),
                        (r ->> 'spend_cents')::bigint, (r ->> 'impressions')::bigint, least((r ->> 'clicks')::bigint, (r ->> 'impressions')::bigint), (r ->> 'leads')::int, (r ->> 'conversions')::int,
                        (r ->> 'revenue_cents')::bigint, 'meta_ads', now())
                ON CONFLICT (client_id, period, channel) DO UPDATE SET spend_cents = EXCLUDED.spend_cents, impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks, leads = EXCLUDED.leads,
                       conversions = EXCLUDED.conversions, revenue_cents = EXCLUDED.revenue_cents, currency = EXCLUDED.currency, synced_at = now()
                 WHERE public.kpi_snapshot.source = 'meta_ads';
            ELSIF v_c.provider = 'google_ads' THEN
                -- inversión, impresiones, clics, conversiones y su valor (canal google), en la moneda de la cuenta publicitaria. Cuentas de un
                -- mismo cliente en monedas distintas: llegan sin moneda y sin plata (nunca se mezclan monedas).
                INSERT INTO public.kpi_snapshot (tenant_id, client_id, period, channel, currency, spend_cents, impressions, clicks, conversions, revenue_cents, source, synced_at)
                VALUES (p_tenant, (r ->> 'client_id')::uuid, private.period_of((r ->> 'period')::date), 'google', coalesce(nullif(r ->> 'currency', ''), v_cur, 'ARS'),
                        (r ->> 'spend_cents')::bigint, (r ->> 'impressions')::bigint, least((r ->> 'clicks')::bigint, (r ->> 'impressions')::bigint), (r ->> 'conversions')::int,
                        (r ->> 'revenue_cents')::bigint, 'google_ads', now())
                ON CONFLICT (client_id, period, channel) DO UPDATE SET spend_cents = EXCLUDED.spend_cents, impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks,
                       conversions = EXCLUDED.conversions, revenue_cents = EXCLUDED.revenue_cents, currency = EXCLUDED.currency, synced_at = now()
                 WHERE public.kpi_snapshot.source = 'google_ads';
            ELSE
                INSERT INTO public.kpi_snapshot (tenant_id, client_id, period, channel, currency, clicks, impressions, source, synced_at)
                VALUES (p_tenant, (r ->> 'client_id')::uuid, private.period_of((r ->> 'period')::date), 'seo', coalesce(v_cur, 'ARS'),
                        least((r ->> 'clicks')::bigint, (r ->> 'impressions')::bigint), (r ->> 'impressions')::bigint, 'search_console', now())
                ON CONFLICT (client_id, period, channel) DO UPDATE SET clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions, synced_at = now()
                 WHERE public.kpi_snapshot.source = 'search_console';
            END IF;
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

DROP FUNCTION public.connection_sync_list();
CREATE FUNCTION public.connection_sync_list() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('tenant_id', c.tenant_id, 'connection_id', c.id, 'provider', c.provider) ORDER BY c.created_at, c.id), '[]'::jsonb)
      FROM public.connection c WHERE c.provider IN ('search_console', 'ga4', 'google_ads', 'meta_ads') AND c.secret_set_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.connection_account ca WHERE ca.connection_id = c.id AND ca.client_id IS NOT NULL)
$$;

REVOKE ALL ON FUNCTION public.connection_service(text, uuid, jsonb), public.connection_sync_list() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.connection_service(text, uuid, jsonb), public.connection_sync_list() FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.connection_service(text, uuid, jsonb), public.connection_sync_list() FROM authenticated'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.connection_service(text, uuid, jsonb), public.connection_sync_list() TO service_role'; END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
