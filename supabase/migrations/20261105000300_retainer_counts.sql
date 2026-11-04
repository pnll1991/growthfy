-- Growthfy · regla de MRR actualizada (docs/DATA-MODEL.md → «Métricas», agency.retainerCounts): un retainer cuenta en un mes si corre ese mes y
--  active → sí · cancelled / done → sí en los meses que corrió (necesita end_on) · paused → solo en meses anteriores al actual.
-- Vale para el MRR (agency_metrics, agency_reports) y para el ingreso reconocido de retainers (private.revenue_for). Así el historial
-- incluye a los clientes que se fueron y el churn se ve.
-- Vuelta atrás: rollback/20261105000300_retainer_counts_drop.sql (vuelve a las versiones de 20261104000300_metrics.sql).

BEGIN;

CREATE OR REPLACE FUNCTION private.retainer_counts(p public.project, p_period date, p_today date) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT p.kind = 'retainer' AND private.runs_in(p.start_on, p.end_on, p_period)
       AND CASE p.status WHEN 'active' THEN true
                         WHEN 'paused' THEN p_today IS NOT NULL AND p_period < private.period_of(p_today)
                         ELSE p.end_on IS NOT NULL END
$$;

-- Ingreso reconocido de un proyecto en un período, en centavos de project.currency (agency.revenueFor).
CREATE OR REPLACE FUNCTION private.revenue_for(p public.project, p_period date) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rate numeric := coalesce(p.hourly_rate_cents, 0); v_cap numeric; v_now numeric; v_before numeric;
        v_start date; v_end date; v_n int; v_fee bigint; v_base bigint;
BEGIN
    IF p.kind = 'retainer' THEN
        IF NOT private.retainer_counts(p, p_period, private.tenant_today(p.tenant_id)) THEN RETURN 0; END IF;
        RETURN private.fee_for(p.id, p_period);
    END IF;
    IF p.pricing = 'hourly' THEN
        RETURN round(private.billable_minutes(p.id, p_period, private.add_months(p_period, 1)) * v_rate / 60);
    END IF;
    IF p.pricing = 'capped' THEN
        v_cap := round(coalesce(p.hours_budget_minutes, 0) * v_rate / 60);
        v_now := least(v_cap, round(private.billable_minutes(p.id, NULL, private.add_months(p_period, 1)) * v_rate / 60));
        v_before := least(v_cap, round(private.billable_minutes(p.id, NULL, p_period) * v_rate / 60));
        RETURN (v_now - v_before)::bigint;
    END IF;
    v_start := private.period_of(p.start_on);
    v_end := coalesce(private.period_of(p.end_on), v_start);
    IF p_period < v_start OR p_period > v_end THEN RETURN 0; END IF;
    v_n := (extract(year FROM v_end) - extract(year FROM v_start)) * 12 + extract(month FROM v_end) - extract(month FROM v_start) + 1;
    v_fee := coalesce(p.fee_cents, 0);
    v_base := floor(v_fee::numeric / v_n);
    RETURN CASE WHEN p_period = v_end THEN v_fee - v_base * (v_n - 1) ELSE v_base END;   -- el último mes se lleva el resto del redondeo
END $$;

-- MRR de un período: fee vigente de los retainers (no internos) que cuentan ese mes (agency.retainerCounts), convertido (agency.mrr).
CREATE OR REPLACE FUNCTION private.mrr(p_tenant uuid, p_period date, p_currency text, p_base text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_total bigint := 0; v_count int := 0; v_miss boolean := false; p public.project; v bigint; v_today date := private.tenant_today(p_tenant);
BEGIN
    FOR p IN SELECT x.* FROM public.project x JOIN public.client c ON c.id = x.client_id
              WHERE x.tenant_id = p_tenant AND NOT c.is_internal AND x.kind = 'retainer' ORDER BY x.created_at, x.id LOOP
        CONTINUE WHEN NOT private.retainer_counts(p, p_period, v_today);
        v := private.convert(p_tenant, private.fee_for(p.id, p_period), p.currency, p_currency, private.period_end(p_period), p_base);
        IF v IS NULL THEN v_miss := true; CONTINUE; END IF;
        v_total := v_total + v; v_count := v_count + 1;
    END LOOP;
    RETURN jsonb_build_object('mrr', v_total, 'count', v_count, 'missing_fx', v_miss);
END $$;

-- MRR por cliente de un período (agency.mrrByClient): { client_id: cents }. Las conversiones que faltan no suman (missing_fx aparte).
CREATE OR REPLACE FUNCTION private.mrr_by_client(p_tenant uuid, p_period date, p_currency text, p_base text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_out jsonb := '{}'::jsonb; p public.project; v bigint; v_today date := private.tenant_today(p_tenant);
BEGIN
    FOR p IN SELECT x.* FROM public.project x JOIN public.client c ON c.id = x.client_id
              WHERE x.tenant_id = p_tenant AND NOT c.is_internal AND x.kind = 'retainer' ORDER BY x.created_at, x.id LOOP
        CONTINUE WHEN NOT private.retainer_counts(p, p_period, v_today);
        v := private.convert(p_tenant, private.fee_for(p.id, p_period), p.currency, p_currency, private.period_end(p_period), p_base);
        CONTINUE WHEN v IS NULL;
        v_out := v_out || jsonb_build_object(p.client_id::text, coalesce((v_out ->> p.client_id::text)::bigint, 0) + v);
    END LOOP;
    RETURN v_out;
END $$;

DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f'
                AND NOT (n.nspname = 'public' AND p.proname IN ('portal_get', 'portal_act')) LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
