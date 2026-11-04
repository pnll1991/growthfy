-- Growthfy · tipos de cambio automáticos.
--
-- Una Edge Function (fx-sync) baja una vez por día hábil las cotizaciones de una API pública (dolarapi.com: BNA oficial, dólar MEP/bolsa, euro, real)
-- y se las pasa a public.fx_sync(), que las guarda en fx_rate de cada agencia que lo tenga activado.
--   * tenant_settings.fx_auto_source : 'BNA' | 'MEP' (de dónde sale el dólar) o NULL (la agencia carga todo a mano). Por defecto 'BNA'.
--   * public.fx_sync(p_rates, p_date) : solo service_role. Para cada agencia con moneda base ARS y fuente activa guarda la cotización de p_date de las monedas
--     que usa (clientes y proyectos activos, más la moneda de reporte). Nunca pisa una cotización cargada a mano ese día; las automáticas del día se actualizan.
--     p_rates = {"USD": {"BNA": 1570, "MEP": 1588.6}, "EUR": {"BNA": 1739.4}}: la cotización es lo que vale 1 unidad en ARS (precio de venta).
--     Si la fuente elegida no tiene esa moneda (MEP solo existe para USD) se usa BNA (oficial).
-- Vuelta atrás: rollback/20261114000100_fx_auto_drop.sql.

BEGIN;

ALTER TABLE public.tenant_settings
    ADD COLUMN fx_auto_source text DEFAULT 'BNA' CONSTRAINT settings_fx_auto_source_check CHECK (fx_auto_source IN ('BNA', 'MEP'));

CREATE OR REPLACE FUNCTION public.fx_sync(p_rates jsonb, p_date date) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer := 0; v_k integer;
BEGIN
    IF jsonb_typeof(p_rates) IS DISTINCT FROM 'object' OR p_date IS NULL THEN RAISE EXCEPTION 'Cotizaciones inválidas.' USING ERRCODE = '22023'; END IF;
    WITH need AS (
        SELECT s.tenant_id, s.fx_auto_source AS src, c.cur
          FROM public.tenant_settings s
          CROSS JOIN LATERAL (
              SELECT s.report_currency::text AS cur
              UNION SELECT cl.currency::text FROM public.client cl
                      WHERE cl.tenant_id = s.tenant_id AND cl.archived_at IS NULL AND NOT cl.is_internal AND cl.status <> 'churned'
              UNION SELECT pr.currency::text FROM public.project pr
                      WHERE pr.tenant_id = s.tenant_id AND pr.archived_at IS NULL AND pr.status IN ('active', 'paused')
          ) c
         WHERE s.fx_auto_source IS NOT NULL AND s.currency = 'ARS' AND c.cur <> 'ARS'
    ), pick AS (
        SELECT n.tenant_id, n.cur,
               CASE WHEN p_rates -> n.cur ? n.src THEN n.src ELSE 'BNA' END AS source,
               (p_rates -> n.cur ->> CASE WHEN p_rates -> n.cur ? n.src THEN n.src ELSE 'BNA' END)::numeric AS rate
          FROM need n
         WHERE jsonb_typeof(p_rates -> n.cur) = 'object'
    )
    INSERT INTO public.fx_rate (tenant_id, currency, on_date, rate, source)
    SELECT tenant_id, cur, p_date, rate, source FROM pick WHERE rate > 0
    ON CONFLICT (tenant_id, currency, on_date) DO UPDATE SET rate = EXCLUDED.rate, source = EXCLUDED.source
        WHERE public.fx_rate.source <> 'manual';
    GET DIAGNOSTICS v_k = ROW_COUNT; v_n := v_n + v_k;
    RETURN v_n;
END $$;

REVOKE ALL ON FUNCTION public.fx_sync(jsonb, date) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.fx_sync(jsonb, date) FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.fx_sync(jsonb, date) FROM authenticated'; END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.fx_sync(jsonb, date) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
