-- Una conexión es una credencial. La cuenta externa es la unidad de medición.
-- Al desconectar se conserva el histórico, igual que en kpi_snapshot. Un cambio
-- de moneda para la misma cuenta y mes reemplaza el dato anterior.
BEGIN;

CREATE TABLE private.kpi_observation (
    tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    provider text NOT NULL CHECK (provider IN ('search_console', 'ga4', 'google_ads', 'meta_ads')),
    external_id text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 200),
    period date NOT NULL CHECK (extract(day FROM period) = 1),
    client_id uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    currency text CHECK (currency ~ '^[A-Z]{3}$'),
    spend_cents bigint CHECK (spend_cents >= 0),
    revenue_cents bigint CHECK (revenue_cents >= 0),
    clicks bigint CHECK (clicks >= 0),
    impressions bigint CHECK (impressions >= 0),
    sessions bigint CHECK (sessions >= 0),
    leads integer CHECK (leads >= 0),
    conversions integer CHECK (conversions >= 0),
    revision bigint NOT NULL,
    synced_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, provider, external_id, period)
);
CREATE INDEX kpi_observation_client_idx ON private.kpi_observation (client_id, provider, period);
ALTER TABLE private.kpi_observation ENABLE ROW LEVEL SECURITY;
CREATE SEQUENCE private.kpi_sync_revision;
REVOKE ALL ON private.kpi_observation, private.kpi_sync_revision FROM PUBLIC, anon, authenticated, service_role;

-- En Google Ads el sufijo @administradora solo indica la vía de acceso.
CREATE FUNCTION private.kpi_account_key(p_provider text, p_external_id text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
    SELECT CASE WHEN p_provider = 'google_ads' THEN split_part(p_external_id, '@', 1)
                WHEN p_provider = 'meta_ads' AND p_external_id ~ '^[0-9]+$' THEN 'act_' || p_external_id
                ELSE p_external_id END
$$;
REVOKE ALL ON FUNCTION private.kpi_account_key(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Se conserva el contrato de las operaciones de conexión y la vuelta atrás.
ALTER FUNCTION public.connection_service(text, uuid, jsonb) SET SCHEMA private;
REVOKE ALL ON FUNCTION private.connection_service(text, uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.connection_service(p_action text, p_tenant uuid, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_conn uuid;
    v_provider text;
    v_channel text;
    v_base text;
    v_rows jsonb;
    v_revision bigint;
    v_groups jsonb;
    v_written integer := 0;
    v_skipped integer := 0;
    v_pending integer := 0;
    v_mixed integer := 0;
    v_stale boolean;
    v_conflict boolean;
    v_legacy boolean;
    r record;
BEGIN
    IF p_action = 'sync_targets' THEN
        -- La versión se asigna antes de consultar al proveedor. Si dos lecturas
        -- terminan al revés, solo se acepta la más nueva de cada cuenta y mes.
        RETURN private.connection_service(p_action, p_tenant, p_args)
            || jsonb_build_object('sync_revision', nextval('private.kpi_sync_revision')::text);
    ELSIF p_action IS DISTINCT FROM 'put_kpis' THEN
        RETURN private.connection_service(p_action, p_tenant, p_args);
    END IF;

    SELECT c.id, c.provider, coalesce(s.currency, 'ARS') INTO v_conn, v_provider, v_base
      FROM public.connection c LEFT JOIN public.tenant_settings s ON s.tenant_id = c.tenant_id
     WHERE c.id = (p_args ->> 'connection_id')::uuid AND c.tenant_id = p_tenant FOR UPDATE OF c;
    IF NOT FOUND THEN RAISE EXCEPTION 'La conexión no existe.' USING ERRCODE = 'P0002'; END IF;
    v_channel := CASE v_provider WHEN 'google_ads' THEN 'google' WHEN 'meta_ads' THEN 'meta'
                               WHEN 'search_console' THEN 'seo' WHEN 'ga4' THEN 'web' END;
    IF v_channel IS NULL THEN RAISE EXCEPTION 'Esta conexión no trae datos.' USING ERRCODE = '22023'; END IF;
    v_rows := p_args -> 'rows';
    IF jsonb_typeof(v_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(v_rows) > 5000 THEN
        RAISE EXCEPTION 'Los datos no son válidos.' USING ERRCODE = '23514';
    END IF;

    -- Dos credenciales pueden escribir el mismo mes en paralelo. La sección
    -- crítica es local, por agencia y proveedor, sin llamadas a la red.
    PERFORM pg_advisory_xact_lock(hashtextextended('kpi:' || p_tenant || ':' || v_provider, 0));
    PERFORM 1 FROM public.connection_account a WHERE a.connection_id = v_conn FOR SHARE;
    v_revision := coalesce((p_args ->> 'sync_revision')::bigint, nextval('private.kpi_sync_revision'));

    -- Durante un despliegue gradual una función anterior puede enviar totales
    -- sin cuenta. Una sola asignación permite deducir la cuenta. Un agregado
    -- indivisible solo es aceptable si todavía no hay detalle ni otra conexión.
    v_legacy := NOT (p_args ? 'sync_revision') AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_rows) x WHERE x ? 'external_id');
    IF v_legacy AND EXISTS (
        SELECT 1 FROM public.connection_account a
         WHERE a.connection_id = v_conn AND a.client_id IN (SELECT (x->>'client_id')::uuid FROM jsonb_array_elements(v_rows) x)
         GROUP BY a.client_id HAVING count(*) > 1
    ) THEN
        IF EXISTS (
            SELECT 1 FROM jsonb_array_elements(v_rows) x
             WHERE EXISTS (SELECT 1 FROM private.kpi_observation o WHERE o.tenant_id = p_tenant AND o.provider = v_provider
                                AND o.client_id = (x->>'client_id')::uuid)
                OR EXISTS (SELECT 1 FROM public.connection_account a JOIN public.connection c ON c.id = a.connection_id
                            WHERE a.tenant_id = p_tenant AND c.provider = v_provider AND c.id <> v_conn AND a.client_id = (x->>'client_id')::uuid)
        ) THEN
            RAISE EXCEPTION 'Actualizá el conector para sincronizar los datos por cuenta.' USING ERRCODE = '23514';
        END IF;
        RETURN private.connection_service(p_action, p_tenant, p_args);
    END IF;

    -- Nunca aceptar una asignación vieja de la Edge Function ni mostrar el
    -- mismo origen a dos clientes por tener dos credenciales diferentes.
    WITH assigned AS (
        SELECT a.external_id, a.client_id, private.kpi_account_key(v_provider, a.external_id) AS account_key, a.connection_id
          FROM public.connection_account a JOIN public.connection c ON c.id = a.connection_id
          JOIN public.client cl ON cl.id = a.client_id AND cl.tenant_id = a.tenant_id AND cl.archived_at IS NULL
         WHERE a.tenant_id = p_tenant AND c.provider = v_provider
    ), attempted AS (
        SELECT DISTINCT (x->>'client_id')::uuid AS client_id, x->>'external_id' AS external_id
          FROM jsonb_array_elements(v_rows) x
    )
    SELECT bool_or(a.external_id IS NULL),
           bool_or(EXISTS (SELECT 1 FROM assigned b WHERE a.account_key = b.account_key AND a.client_id <> b.client_id))
      INTO v_stale, v_conflict
      FROM attempted t LEFT JOIN assigned a ON a.connection_id = v_conn AND a.client_id = t.client_id
                                         AND (v_legacy OR a.external_id = t.external_id);
    IF v_conflict OR (v_stale AND NOT v_legacy) THEN
        RETURN jsonb_build_object('written', 0, 'skipped_manual', 0, 'assignment_conflict', true);
    END IF;

    -- La moneda y las métricas provienen del informe de la cuenta. El cliente,
    -- proveedor y canal se validan contra la asignación vigente.
    WITH input AS (
        SELECT private.kpi_account_key(v_provider, a.external_id) AS account_key, a.client_id,
               private.period_of((x.item->>'period')::date) AS month, x.item, x.ord, a.external_id
          FROM jsonb_array_elements(v_rows) WITH ORDINALITY AS x(item,ord)
          JOIN public.connection_account a ON a.connection_id = v_conn AND a.client_id = (x.item->>'client_id')::uuid
                                          AND (v_legacy OR a.external_id = x.item->>'external_id')
          JOIN public.client cl ON cl.id = a.client_id AND cl.tenant_id = p_tenant AND cl.archived_at IS NULL
    ), unique_rows AS (
        SELECT DISTINCT ON (account_key, month) account_key, month, client_id, item
          FROM input ORDER BY account_key, month, external_id, ord DESC
    ), saved AS (
        INSERT INTO private.kpi_observation AS o
            (tenant_id, provider, external_id, period, client_id, currency, spend_cents, revenue_cents,
             clicks, impressions, sessions, leads, conversions, revision)
        SELECT p_tenant, v_provider, account_key, month, client_id,
               CASE WHEN v_channel <> 'seo' THEN nullif(item->>'currency', '') END,
               CASE WHEN v_channel IN ('meta','google') THEN (item->>'spend_cents')::bigint END,
               CASE WHEN v_channel <> 'seo' THEN (item->>'revenue_cents')::bigint END,
               CASE WHEN v_channel <> 'web' THEN least((item->>'clicks')::bigint, (item->>'impressions')::bigint) END,
               CASE WHEN v_channel <> 'web' THEN (item->>'impressions')::bigint END,
               CASE WHEN v_channel = 'web' THEN (item->>'sessions')::bigint END,
               CASE WHEN v_channel = 'meta' THEN (item->>'leads')::integer END,
               CASE WHEN v_channel <> 'seo' THEN (item->>'conversions')::integer END, v_revision
          FROM unique_rows
        ON CONFLICT (tenant_id, provider, external_id, period) DO UPDATE SET
            client_id = excluded.client_id, currency = excluded.currency, spend_cents = excluded.spend_cents,
            revenue_cents = excluded.revenue_cents, clicks = excluded.clicks, impressions = excluded.impressions,
            sessions = excluded.sessions, leads = excluded.leads, conversions = excluded.conversions,
            revision = excluded.revision, synced_at = now()
        WHERE o.revision < excluded.revision
        RETURNING external_id, client_id, period
    ), affected AS (
        SELECT client_id, period, true AS incoming FROM saved
        UNION ALL
        -- El mismo comando ve la versión anterior de la tabla. Una cuenta
        -- reasignada también requiere recalcular el mes del cliente anterior.
        SELECT o.client_id, o.period, false FROM saved s JOIN private.kpi_observation o
          ON o.tenant_id = p_tenant AND o.provider = v_provider AND o.external_id = s.external_id AND o.period = s.period
         WHERE o.client_id <> s.client_id
    )
    SELECT jsonb_agg(g) INTO v_groups FROM (
        SELECT client_id, period, bool_or(incoming) AS incoming FROM affected GROUP BY client_id, period
    ) g;

    FOR r IN
        WITH expected AS (
            SELECT DISTINCT a.client_id, private.kpi_account_key(v_provider, a.external_id) AS account_key
              FROM public.connection_account a JOIN public.connection c ON c.id = a.connection_id
             WHERE a.tenant_id = p_tenant AND c.provider = v_provider AND a.client_id IS NOT NULL
        )
        SELECT g.client_id, g.period, g.incoming, count(o.external_id) AS n,
               EXISTS (SELECT 1 FROM expected e WHERE e.client_id = g.client_id AND NOT EXISTS (
                   SELECT 1 FROM private.kpi_observation b WHERE b.tenant_id = p_tenant AND b.provider = v_provider
                     AND b.external_id = e.account_key AND b.client_id = g.client_id AND b.period = g.period)) AS incomplete,
               count(DISTINCT o.currency) > 1 OR bool_or(o.currency IS NULL AND v_channel <> 'seo'
                 AND (v_channel = 'web' OR o.spend_cents <> 0 OR o.revenue_cents <> 0)) AS mixed,
               min(o.currency) AS currency,
               CASE WHEN count(o.spend_cents) = count(*) THEN sum(o.spend_cents) END AS spend,
               CASE WHEN count(o.revenue_cents) = count(*) THEN sum(o.revenue_cents) END AS revenue,
               sum(o.clicks) AS clicks, sum(o.impressions) AS impressions, sum(o.sessions) AS sessions,
               sum(o.leads) AS leads, sum(o.conversions) AS conversions
          FROM jsonb_to_recordset(v_groups) AS g(client_id uuid, period date, incoming boolean)
          LEFT JOIN private.kpi_observation o ON o.tenant_id = p_tenant AND o.provider = v_provider
                                             AND o.client_id = g.client_id AND o.period = g.period
         GROUP BY g.client_id, g.period, g.incoming ORDER BY g.client_id, g.period
    LOOP
        IF r.n = 0 THEN
            DELETE FROM public.kpi_snapshot WHERE tenant_id = p_tenant AND source = v_provider AND channel = v_channel
                                                AND client_id = r.client_id AND period = r.period;
            CONTINUE;
        END IF;
        IF r.incoming AND r.incomplete THEN
            -- No reemplazar un total histórico con solo las primeras cuentas de
            -- la primera sincronización. Al llegar la última se completa el mes.
            v_pending := v_pending + 1;
            CONTINUE;
        END IF;

        INSERT INTO public.kpi_snapshot AS k
            (tenant_id, client_id, period, channel, currency, spend_cents, revenue_cents,
             clicks, impressions, sessions, leads, conversions, source, synced_at)
        VALUES (p_tenant, r.client_id, r.period, v_channel, coalesce(CASE WHEN NOT r.mixed THEN r.currency END, v_base),
                CASE WHEN NOT r.mixed THEN r.spend END, CASE WHEN NOT r.mixed THEN r.revenue END,
                r.clicks, r.impressions, r.sessions, r.leads, r.conversions, v_provider, now())
        ON CONFLICT (client_id, period, channel) DO UPDATE SET
            currency = excluded.currency, spend_cents = excluded.spend_cents, revenue_cents = excluded.revenue_cents,
            clicks = excluded.clicks, impressions = excluded.impressions, sessions = excluded.sessions, leads = excluded.leads,
            conversions = excluded.conversions, synced_at = now()
        WHERE k.source = excluded.source;
        IF r.incoming THEN
            IF FOUND THEN
                v_written := v_written + 1;
                IF r.mixed THEN v_mixed := v_mixed + 1; END IF;
            ELSE v_skipped := v_skipped + 1;
            END IF;
        END IF;
    END LOOP;
    RETURN jsonb_build_object('written', v_written, 'skipped_manual', v_skipped)
        || CASE WHEN v_pending > 0 THEN jsonb_build_object('pending', v_pending) ELSE '{}'::jsonb END
        || CASE WHEN v_mixed > 0 AND NOT v_legacy THEN jsonb_build_object('mixed_currency', v_mixed) ELSE '{}'::jsonb END;
END $$;
REVOKE ALL ON FUNCTION public.connection_service(text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.connection_service(text, uuid, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
