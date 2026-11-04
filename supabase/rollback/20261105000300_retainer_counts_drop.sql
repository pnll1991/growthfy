-- Vuelta atrás de 20261105000300_retainer_counts.sql: revenue_for y mrr vuelven a las versiones de 20261104000300_metrics.sql
-- (retainers activos; el ingreso solo excluía los pausados) y se quitan retainer_counts y mrr_by_client. Se puede repetir sin errores.
BEGIN;
DO $rb$ BEGIN
    IF to_regnamespace('private') IS NOT NULL AND to_regclass('public.project') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.mrr_by_client(uuid, date, text, text);
        IF to_regprocedure('private.revenue_for(public.project, date)') IS NOT NULL THEN
            EXECUTE $fn$CREATE OR REPLACE FUNCTION private.revenue_for(p public.project, p_period date) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rate numeric := coalesce(p.hourly_rate_cents, 0); v_cap numeric; v_now numeric; v_before numeric;
        v_start date; v_end date; v_n int; v_fee bigint; v_base bigint;
BEGIN
    IF p.kind = 'retainer' THEN
        IF NOT private.runs_in(p.start_on, p.end_on, p_period) OR p.status = 'paused' THEN RETURN 0; END IF;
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
END $$;$fn$;
        END IF;
        IF to_regprocedure('private.mrr(uuid, date, text, text)') IS NOT NULL THEN
            EXECUTE $fn$CREATE OR REPLACE FUNCTION private.mrr(p_tenant uuid, p_period date, p_currency text, p_base text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_total bigint := 0; v_count int := 0; v_miss boolean := false; p public.project; v bigint;
BEGIN
    FOR p IN SELECT x.* FROM public.project x JOIN public.client c ON c.id = x.client_id
              WHERE x.tenant_id = p_tenant AND NOT c.is_internal AND x.kind = 'retainer' AND x.status = 'active' LOOP
        CONTINUE WHEN NOT private.runs_in(p.start_on, p.end_on, p_period);
        v := private.convert(p_tenant, private.fee_for(p.id, p_period), p.currency, p_currency, private.period_end(p_period), p_base);
        IF v IS NULL THEN v_miss := true; CONTINUE; END IF;
        v_total := v_total + v; v_count := v_count + 1;
    END LOOP;
    RETURN jsonb_build_object('mrr', v_total, 'count', v_count, 'missing_fx', v_miss);
END $$;$fn$;
        END IF;
        DROP FUNCTION IF EXISTS private.retainer_counts(public.project, date, date);
    END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
