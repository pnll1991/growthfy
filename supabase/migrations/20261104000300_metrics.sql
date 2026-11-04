-- Growthfy · agency_metrics(p_month): lo que muestra Inicio, con las mismas reglas que js/data/agency.js
-- (retainerPeriod, rolloverIn, feeFor, revenueFor, profitability, mrr, utilization, churn). Forma: docs/DATA-MODEL.md → «Forma de agency_metrics».
--
-- SECURITY DEFINER: suma horas, gastos y facturas de toda la agencia aunque quien llama no vea cada fila (p. ej. finanzas:view sin horas:view_all);
-- exige finanzas:view y solo lee filas de su agencia. Montos en centavos de report_currency; minutos enteros; porcentajes 0–100 (null sin base).
-- Los clientes internos (is_internal) y sus proyectos no cuentan en ingresos, costos, margen, MRR, churn ni clientes; sus horas sí en utilización
-- (como no facturables).
-- Vuelta atrás: rollback/20261104000300_metrics_drop.sql.

BEGIN;

-- Días hábiles (lunes a viernes) entre dos fechas inclusive (agency.workdays).
CREATE OR REPLACE FUNCTION private.workdays(p_from date, p_to date) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT count(*)::int FROM generate_series(p_from, p_to, interval '1 day') d WHERE extract(isodow FROM d) < 6
$$;

-- Minutos facturables de un proyecto entre dos fechas (fin exclusivo).
CREATE OR REPLACE FUNCTION private.billable_minutes(p_project uuid, p_from date, p_to_excl date) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(sum(e.minutes), 0)::bigint FROM public.time_entry e
     WHERE e.project_id = p_project AND e.billable AND (p_from IS NULL OR e.date >= p_from) AND e.date < p_to_excl
$$;

-- Ingreso reconocido de un proyecto en un período, en centavos de project.currency (agency.revenueFor).
CREATE OR REPLACE FUNCTION private.revenue_for(p public.project, p_period date) RETURNS bigint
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
END $$;

-- Rentabilidad de un conjunto de proyectos en un período, en p_currency (agency.profitability con un solo período).
-- Horas valorizadas con su snapshot; gastos no pass-through del proyecto (o del cliente, sin proyecto). Conversión con fx_rate a la fecha.
CREATE OR REPLACE FUNCTION private.profitability(p_tenant uuid, p_projects uuid[], p_period date, p_currency text, p_base text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_rev bigint := 0; v_lab bigint := 0; v_exp bigint := 0; v_min bigint := 0; v_miss boolean := false;
    v_next date := private.add_months(p_period, 1); v_clients uuid[]; p public.project; r record; v bigint; v_cost bigint; v_margin bigint;
BEGIN
    SELECT coalesce(array_agg(DISTINCT x.client_id), '{}') INTO v_clients FROM public.project x WHERE x.id = ANY (p_projects) AND x.tenant_id = p_tenant;
    FOR p IN SELECT * FROM public.project x WHERE x.id = ANY (p_projects) AND x.tenant_id = p_tenant ORDER BY x.created_at, x.id LOOP
        v := private.revenue_for(p, p_period);
        IF v <> 0 THEN
            v := private.convert(p_tenant, v, p.currency, p_currency, private.period_end(p_period), p_base);
            IF v IS NULL THEN v_miss := true; ELSE v_rev := v_rev + v; END IF;
        END IF;
    END LOOP;
    FOR r IN SELECT e.minutes, e.cost_rate_cents, e.rate_currency, e.date FROM public.time_entry e
              WHERE e.tenant_id = p_tenant AND e.project_id = ANY (p_projects) AND e.date >= p_period AND e.date < v_next LOOP
        v_min := v_min + r.minutes;
        v := private.convert(p_tenant, round(r.minutes * coalesce(r.cost_rate_cents, 0) / 60.0), coalesce(r.rate_currency, p_base), p_currency, r.date, p_base);
        IF v IS NULL THEN v_miss := true; ELSE v_lab := v_lab + v; END IF;
    END LOOP;
    FOR r IN SELECT x.amount_cents, x.currency, x.date FROM public.expense x
              WHERE x.tenant_id = p_tenant AND NOT x.pass_through AND x.date >= p_period AND x.date < v_next
                AND (x.project_id = ANY (p_projects) OR (x.project_id IS NULL AND x.client_id = ANY (v_clients))) LOOP
        v := private.convert(p_tenant, r.amount_cents, r.currency, p_currency, r.date, p_base);
        IF v IS NULL THEN v_miss := true; ELSE v_exp := v_exp + v; END IF;
    END LOOP;
    v_cost := v_lab + v_exp; v_margin := v_rev - v_cost;
    RETURN jsonb_build_object('revenue', v_rev, 'labor', v_lab, 'expenses', v_exp, 'cost', v_cost, 'margin', v_margin,
        'margin_pct', CASE WHEN v_rev <> 0 THEN v_margin::float8 / v_rev * 100 END, 'minutes', v_min,
        'effective_rate', CASE WHEN v_min > 0 THEN round(v_rev / (v_min / 60.0)) END, 'missing_fx', v_miss);
END $$;

-- MRR de un período: fee vigente de los retainers activos (no internos) que corren ese mes, convertido (agency.mrr).
CREATE OR REPLACE FUNCTION private.mrr(p_tenant uuid, p_period date, p_currency text, p_base text) RETURNS jsonb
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
END $$;

CREATE OR REPLACE FUNCTION public.agency_metrics(p_month date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('finanzas:view', 'No tenés permiso para ver las finanzas de la agencia.');
    v_set public.tenant_settings := private.settings_of(v_tenant);
    v_cur text := v_set.report_currency; v_base text := v_set.currency;
    v_month date := private.period_of(coalesce(p_month, private.tenant_today(v_tenant)));
    v_today date := private.tenant_today(v_tenant);
    v_cfg jsonb := '{"burn_warn_pct":80,"burn_crit_pct":100}'::jsonb || coalesce(v_set.alert_config, '{}'::jsonb);
    v_projects uuid[]; v_mrr jsonb; v_prev jsonb; v_prof jsonb; v_miss boolean := false;
    v_series jsonb := '[]'::jsonb; v_clients jsonb := '[]'::jsonb; v_retainers jsonb; v_team jsonb;
    v_recv bigint := 0; v_over bigint := 0; v_coll bigint := 0; v bigint; r record; v_per date; v_cp jsonb;
    v_from date; v_to date; v_days int; v_cap bigint; v_logged bigint; v_bill bigint;
    v_at_start int; v_lost int;
BEGIN
    IF p_month IS NULL THEN RAISE EXCEPTION 'Elegí el mes.' USING ERRCODE = '22023'; END IF;
    SELECT coalesce(array_agg(p.id), '{}') INTO v_projects FROM public.project p JOIN public.client c ON c.id = p.client_id
     WHERE p.tenant_id = v_tenant AND NOT c.is_internal;

    -- MRR del mes, del anterior y serie de 12 meses
    v_mrr := private.mrr(v_tenant, v_month, v_cur, v_base);
    v_prev := private.mrr(v_tenant, private.add_months(v_month, -1), v_cur, v_base);
    v_miss := (v_mrr ->> 'missing_fx')::boolean;
    FOR i IN REVERSE 11..0 LOOP
        v_per := private.add_months(v_month, -i);
        v_series := v_series || jsonb_build_array(jsonb_build_object('period', v_per,
            'mrr_cents', CASE WHEN i = 0 THEN v_mrr -> 'mrr' WHEN i = 1 THEN v_prev -> 'mrr' ELSE private.mrr(v_tenant, v_per, v_cur, v_base) -> 'mrr' END));
    END LOOP;

    -- rentabilidad de todos los proyectos no internos y por cliente
    v_prof := private.profitability(v_tenant, v_projects, v_month, v_cur, v_base);
    v_miss := v_miss OR (v_prof ->> 'missing_fx')::boolean;
    FOR r IN SELECT c.id, c.name, array_agg(p.id) AS projects FROM public.client c JOIN public.project p ON p.client_id = c.id
              WHERE c.tenant_id = v_tenant AND NOT c.is_internal GROUP BY c.id, c.name LOOP
        v_cp := private.profitability(v_tenant, r.projects, v_month, v_cur, v_base);
        CONTINUE WHEN (v_cp ->> 'revenue')::bigint = 0 AND (v_cp ->> 'cost')::bigint = 0 AND (v_cp ->> 'minutes')::bigint = 0;
        v_clients := v_clients || jsonb_build_array(jsonb_build_object('client_id', r.id, 'name', r.name, 'revenue_cents', v_cp -> 'revenue',
            'cost_cents', v_cp -> 'cost', 'margin_cents', v_cp -> 'margin', 'margin_pct', v_cp -> 'margin_pct', 'minutes', v_cp -> 'minutes'));
    END LOOP;
    SELECT coalesce(jsonb_agg(x ORDER BY (x ->> 'revenue_cents')::bigint DESC, x ->> 'name'), '[]'::jsonb) INTO v_clients FROM jsonb_array_elements(v_clients) x;

    -- cobranzas: saldo de facturas emitidas (a la cotización de hoy), vencidas y cobros del mes
    FOR r IN SELECT i.total_cents - i.paid_cents AS bal, i.currency, i.due_date FROM public.invoice i
              WHERE i.tenant_id = v_tenant AND i.status = 'issued' AND i.total_cents > i.paid_cents LOOP
        v := private.convert(v_tenant, r.bal, r.currency, v_cur, v_today, v_base);
        IF v IS NULL THEN v_miss := true; CONTINUE; END IF;
        v_recv := v_recv + v;
        IF r.due_date IS NOT NULL AND r.due_date < v_today THEN v_over := v_over + v; END IF;
    END LOOP;
    FOR r IN SELECT p.amount_cents, p.currency, p.date FROM public.payment p
              WHERE p.tenant_id = v_tenant AND p.date >= v_month AND p.date < private.add_months(v_month, 1) LOOP
        v := private.convert(v_tenant, r.amount_cents, r.currency, v_cur, r.date, v_base);
        IF v IS NULL THEN v_miss := true; ELSE v_coll := v_coll + v; END IF;
    END LOOP;

    -- utilización: últimos 30 días hasta hoy, o el mes completo si p_month es pasado
    IF private.period_end(v_month) < v_today THEN v_from := v_month; v_to := private.period_end(v_month);
    ELSE v_from := v_today - 29; v_to := v_today; END IF;
    v_days := private.workdays(v_from, v_to);
    SELECT coalesce(jsonb_agg(jsonb_build_object('member_id', z.id, 'name', z.name, 'capacity', z.capacity, 'logged', z.logged, 'billable', z.billable,
               'utilization_pct', CASE WHEN z.capacity > 0 THEN z.logged::float8 / z.capacity * 100 END,
               'billable_pct', CASE WHEN z.capacity > 0 THEN z.billable::float8 / z.capacity * 100 END) ORDER BY z.name), '[]'::jsonb),
           coalesce(sum(z.capacity), 0), coalesce(sum(z.logged), 0), coalesce(sum(z.billable), 0)
      INTO v_team, v_cap, v_logged, v_bill
      FROM (SELECT m.id, m.name, round(m.weekly_capacity_minutes::numeric / 5 * v_days)::bigint AS capacity,
                   coalesce(sum(e.minutes), 0)::bigint AS logged,
                   coalesce(sum(e.minutes) FILTER (WHERE e.billable AND NOT c.is_internal), 0)::bigint AS billable
              FROM public.member m
              LEFT JOIN public.time_entry e ON e.member_id = m.id AND e.date BETWEEN v_from AND v_to
              LEFT JOIN public.project p ON p.id = e.project_id
              LEFT JOIN public.client c ON c.id = p.client_id
             WHERE m.tenant_id = v_tenant AND m.active
             GROUP BY m.id, m.name, m.weekly_capacity_minutes) z;

    -- churn del mes (agency.churn), sin internos
    SELECT count(*) FILTER (WHERE c.started_on IS NOT NULL AND c.started_on < v_month AND (c.churned_on IS NULL OR c.churned_on >= v_month)),
           count(*) FILTER (WHERE c.churned_on IS NOT NULL AND c.churned_on >= v_month AND c.churned_on <= private.period_end(v_month))
      INTO v_at_start, v_lost
      FROM public.client c WHERE c.tenant_id = v_tenant AND NOT c.is_internal;

    -- retainers activos en el mes, más riesgosos primero
    SELECT coalesce(jsonb_agg(z.j ORDER BY CASE z.j ->> 'pace' WHEN 'over' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END,
                                            (z.j ->> 'burn_pct')::float8 DESC NULLS FIRST, z.j ->> 'name'), '[]'::jsonb)
      INTO v_retainers
      FROM (SELECT jsonb_build_object('project_id', p.id, 'client_id', p.client_id, 'name', p.name, 'client_name', c.name, 'owner_id', p.owner_id,
                       'currency', p.currency) ||
                   (private.retainer_period(p, v_month, v_today, (v_cfg ->> 'burn_warn_pct')::numeric, (v_cfg ->> 'burn_crit_pct')::numeric) - 'remaining') AS j
              FROM public.project p JOIN public.client c ON c.id = p.client_id
             WHERE p.tenant_id = v_tenant AND NOT c.is_internal AND p.kind = 'retainer' AND p.status = 'active' AND p.archived_at IS NULL
               AND private.runs_in(p.start_on, p.end_on, v_month)) z;

    RETURN jsonb_build_object(
        'month', v_month, 'currency', v_cur, 'missing_fx', v_miss,
        'mrr_cents', v_mrr -> 'mrr', 'mrr_prev_cents', v_prev -> 'mrr', 'active_retainers', v_mrr -> 'count',
        'active_clients', (SELECT count(*) FROM public.client c WHERE c.tenant_id = v_tenant AND NOT c.is_internal AND c.status = 'active' AND c.archived_at IS NULL),
        'revenue_cents', v_prof -> 'revenue', 'cost_cents', v_prof -> 'cost', 'margin_cents', v_prof -> 'margin', 'margin_pct', v_prof -> 'margin_pct',
        'receivable_cents', v_recv, 'overdue_cents', v_over, 'collected_cents', v_coll,
        'utilization_pct', CASE WHEN v_cap > 0 THEN v_logged::float8 / v_cap * 100 END,
        'billable_pct', CASE WHEN v_cap > 0 THEN v_bill::float8 / v_cap * 100 END,
        'churn_pct', CASE WHEN v_at_start > 0 THEN v_lost::float8 / v_at_start * 100 END,
        'mrr_series', v_series, 'clients', v_clients, 'retainers', v_retainers, 'team', v_team);
END $$;

DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.agency_metrics(date) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
