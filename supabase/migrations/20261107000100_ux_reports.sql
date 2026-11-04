-- Growthfy · Correcciones de la auditoría UX (tanda 1), mes en curso y pipeline (docs/DATA-MODEL.md → «Mes en curso», «Pipeline: mensual y puntual separados»).
--  * agency_metrics: in_progress, elapsed_pct, revenue/margin_to_date (agency.profitabilityToDate: lo de precio fijo se prorratea por lo transcurrido del
--    mes; hourly/capped no), as_of y por cobrar / vencido a esa fecha (facturas emitidas hasta as_of, cobros con date ≤ as_of, no anuladas).
--  * agency_reports: los meses suman in_progress y los «a hoy»; el pipeline separa mensual de puntual (deal.value_kind) y deja de dar open/weighted/won_cents.
--  * Las personas con la invitación pendiente (member.auth_user_id null) no cuentan para capacidad ni utilización (agency_metrics.team, agency_reports.members).
-- Vuelta atrás: rollback/20261107000100_ux_reports_drop.sql (vuelve a las versiones de 20261104000300_metrics.sql y 20261105000400_reports.sql).

BEGIN;

-- Ingreso y margen «a hoy» de un conjunto de proyectos en un período (agency.profitabilityToDate). En el mes en curso el ingreso de los proyectos de
-- precio fijo se prorratea por la fracción transcurrida del mes; lo que se cobra por hora (hourly / capped) ya es real. En un mes cerrado (o futuro)
-- todo es igual al mes completo y elapsed_pct = 100. p_prof: el resultado de private.profitability del mismo período, si ya se calculó.
CREATE OR REPLACE FUNCTION private.profit_to_date(p_tenant uuid, p_projects uuid[], p_period date, p_currency text, p_base text, p_prof jsonb DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_prof jsonb := coalesce(p_prof, private.profitability(p_tenant, p_projects, p_period, p_currency, p_base));
    v_today date := private.tenant_today(p_tenant);
    v_inprog boolean := private.period_of(v_today) = p_period;
    v_share float8 := CASE WHEN v_inprog THEN private.elapsed_share(p_period, v_today) ELSE 1 END;
    v_hourly bigint := 0; v_rev bigint := (v_prof ->> 'revenue')::bigint; v_cost bigint := (v_prof ->> 'cost')::bigint; v_rtd bigint; v_mtd bigint; x public.project; v bigint;
BEGIN
    IF NOT v_inprog THEN
        RETURN jsonb_build_object('in_progress', false, 'elapsed_pct', 100, 'revenue_to_date', v_rev, 'margin_to_date', v_rev - v_cost,
                                  'margin_to_date_pct', v_prof -> 'margin_pct');
    END IF;
    FOR x IN SELECT y.* FROM public.project y WHERE y.id = ANY (p_projects) AND y.tenant_id = p_tenant AND y.kind = 'one_off' AND y.pricing IN ('hourly', 'capped') LOOP
        v := private.convert(p_tenant, private.revenue_for(x, p_period), x.currency, p_currency, private.period_end(p_period), p_base);
        v_hourly := v_hourly + coalesce(v, 0);
    END LOOP;
    v_rtd := private.js_round((v_rev - v_hourly) * v_share) + v_hourly;
    v_mtd := v_rtd - v_cost;
    RETURN jsonb_build_object('in_progress', true, 'elapsed_pct', v_share * 100, 'revenue_to_date', v_rtd, 'margin_to_date', v_mtd,
                              'margin_to_date_pct', CASE WHEN v_rtd <> 0 THEN v_mtd::float8 / v_rtd * 100 END);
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
    v_asof date; v_td jsonb; v_ctd jsonb; v_sm jsonb; v_inprog boolean := private.period_of(private.tenant_today(v_tenant)) = private.period_of(coalesce(p_month, private.tenant_today(v_tenant)));
BEGIN
    IF p_month IS NULL THEN RAISE EXCEPTION 'Elegí el mes.' USING ERRCODE = '22023'; END IF;
    SELECT coalesce(array_agg(p.id), '{}') INTO v_projects FROM public.project p JOIN public.client c ON c.id = p.client_id
     WHERE p.tenant_id = v_tenant AND NOT c.is_internal;

    -- MRR del mes, del anterior y serie de 12 meses
    v_mrr := private.mrr(v_tenant, v_month, v_cur, v_base);
    v_prev := private.mrr(v_tenant, private.add_months(v_month, -1), v_cur, v_base);
    v_miss := (v_mrr ->> 'missing_fx')::boolean OR (v_prev ->> 'missing_fx')::boolean;
    FOR i IN REVERSE 11..0 LOOP
        v_per := private.add_months(v_month, -i);
        IF i > 1 THEN v_sm := private.mrr(v_tenant, v_per, v_cur, v_base); v_miss := v_miss OR (v_sm ->> 'missing_fx')::boolean; END IF;   -- (como el front: cualquier mes de la serie sin cotización marca missing_fx)
        v_series := v_series || jsonb_build_array(jsonb_build_object('period', v_per,
            'mrr_cents', CASE WHEN i = 0 THEN v_mrr -> 'mrr' WHEN i = 1 THEN v_prev -> 'mrr' ELSE v_sm -> 'mrr' END));
    END LOOP;

    -- rentabilidad de todos los proyectos no internos y por cliente
    v_prof := private.profitability(v_tenant, v_projects, v_month, v_cur, v_base);
    v_miss := v_miss OR (v_prof ->> 'missing_fx')::boolean;
    FOR r IN SELECT c.id, c.name, array_agg(p.id) AS projects FROM public.client c JOIN public.project p ON p.client_id = c.id
              WHERE c.tenant_id = v_tenant AND NOT c.is_internal GROUP BY c.id, c.name LOOP
        v_cp := private.profitability(v_tenant, r.projects, v_month, v_cur, v_base);
        v_ctd := private.profit_to_date(v_tenant, r.projects, v_month, v_cur, v_base, v_cp);
        CONTINUE WHEN (v_cp ->> 'revenue')::bigint = 0 AND (v_cp ->> 'cost')::bigint = 0 AND (v_cp ->> 'minutes')::bigint = 0;
        v_clients := v_clients || jsonb_build_array(jsonb_build_object('client_id', r.id, 'name', r.name, 'revenue_cents', v_cp -> 'revenue',
            'cost_cents', v_cp -> 'cost', 'margin_cents', v_cp -> 'margin', 'margin_pct', v_cp -> 'margin_pct', 'minutes', v_cp -> 'minutes',
            'revenue_to_date_cents', v_ctd -> 'revenue_to_date', 'margin_to_date_cents', v_ctd -> 'margin_to_date', 'margin_to_date_pct', v_ctd -> 'margin_to_date_pct'));
    END LOOP;
    SELECT coalesce(jsonb_agg(x ORDER BY (x ->> 'revenue_cents')::bigint DESC, x ->> 'name'), '[]'::jsonb) INTO v_clients FROM jsonb_array_elements(v_clients) x;

    -- mes en curso: ingreso y margen «a hoy» (agency.profitabilityToDate)
    v_td := private.profit_to_date(v_tenant, v_projects, v_month, v_cur, v_base, v_prof);

    -- cobranzas a la fecha `as_of` (hoy si el mes es el actual; fin de mes si es pasado): facturas emitidas hasta esa fecha (no anuladas) menos los
    -- cobros con fecha ≤ as_of; vencidas = due_date < as_of. Cotización de esa fecha. Cobrado = lo cobrado dentro del mes.
    v_asof := CASE WHEN v_inprog THEN v_today ELSE private.period_end(v_month) END;
    FOR r IN SELECT i.total_cents - coalesce((SELECT sum(py.amount_cents) FROM public.payment py WHERE py.invoice_id = i.id AND py.date <= v_asof), 0) AS bal,
                    i.currency, i.due_date
               FROM public.invoice i JOIN public.client cl ON cl.id = i.client_id
              WHERE i.tenant_id = v_tenant AND NOT cl.is_internal AND i.status IN ('issued', 'paid') AND i.issue_date <= v_asof LOOP
        CONTINUE WHEN r.bal <= 0;
        v := private.convert(v_tenant, r.bal, r.currency, v_cur, v_asof, v_base);
        IF v IS NULL THEN v_miss := true; CONTINUE; END IF;
        v_recv := v_recv + v;
        IF r.due_date IS NOT NULL AND r.due_date < v_asof THEN v_over := v_over + v; END IF;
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
             WHERE m.tenant_id = v_tenant AND m.active AND m.auth_user_id IS NOT NULL   -- (invitación pendiente: no cuenta para capacidad)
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
        'month', v_month, 'currency', v_cur, 'missing_fx', v_miss, 'as_of', v_asof,
        'mrr_cents', v_mrr -> 'mrr', 'mrr_prev_cents', v_prev -> 'mrr', 'active_retainers', v_mrr -> 'count',
        'active_clients', (SELECT count(*) FROM public.client c WHERE c.tenant_id = v_tenant AND NOT c.is_internal AND c.status = 'active' AND c.archived_at IS NULL),
        'revenue_cents', v_prof -> 'revenue', 'cost_cents', v_prof -> 'cost', 'margin_cents', v_prof -> 'margin', 'margin_pct', v_prof -> 'margin_pct',
        'in_progress', v_td -> 'in_progress', 'elapsed_pct', v_td -> 'elapsed_pct', 'revenue_to_date_cents', v_td -> 'revenue_to_date',
        'margin_to_date_cents', v_td -> 'margin_to_date', 'margin_to_date_pct', v_td -> 'margin_to_date_pct',
        'receivable_cents', v_recv, 'overdue_cents', v_over, 'collected_cents', v_coll,
        'utilization_pct', CASE WHEN v_cap > 0 THEN v_logged::float8 / v_cap * 100 END,
        'billable_pct', CASE WHEN v_cap > 0 THEN v_bill::float8 / v_cap * 100 END,
        'churn_pct', CASE WHEN v_at_start > 0 THEN v_lost::float8 / v_at_start * 100 END,
        'mrr_series', v_series, 'clients', v_clients, 'retainers', v_retainers, 'team', v_team);
END $$;

CREATE OR REPLACE FUNCTION public.agency_reports(p_from date, p_to date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('finanzas:view', 'No tenés permiso para ver los reportes de la agencia.');
    v_set public.tenant_settings := private.settings_of(v_tenant);
    v_cur text := v_set.report_currency; v_base text := v_set.currency;
    v_today date := private.tenant_today(v_tenant);
    v_now date := private.period_of(private.tenant_today(v_tenant));
    v_from date; v_to date; v_end date; v_per date; v_miss boolean := false;
    v_projects uuid[]; v_months jsonb := '[]'::jsonb; v_clients jsonb := '[]'::jsonb; v_members jsonb; v_pipeline jsonb;
    v_prof jsonb; v_mrr jsonb; v_now_map jsonb; v_prev_map jsonb; v_hist jsonb := '{}'::jsonb; v_hist_from date;
    v_new bigint; v_exp bigint; v_con bigint; v_chu bigint; a bigint; b bigint; k text;
    v_at_start int; v_lost int; v_logged bigint; v_billable bigint; v_std bigint; v_std_miss boolean;
    c record; p public.project; v_cp uuid[]; v_rev bigint; v_margin bigint; v_ltv bigint; v_months_active int; v_mrr_sum bigint;
    v_over bigint; v_first date; v_last date; r jsonb;
    d record; v bigint; v_open int := 0; v_won int := 0; v_lostn int := 0;
    v_days bigint := 0; v_closed int := 0; v_close date; v_real jsonb; v_td jsonb;
    v_open_m bigint := 0; v_open_o bigint := 0; v_w_m bigint := 0; v_w_o bigint := 0; v_won_m bigint := 0; v_won_o bigint := 0;
BEGIN
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN RAISE EXCEPTION 'Elegí un rango de fechas válido.' USING ERRCODE = '22023'; END IF;
    v_from := private.period_of(p_from); v_to := private.period_of(p_to); v_end := private.period_end(v_to);
    IF v_to > private.add_months(v_from, 35) THEN RAISE EXCEPTION 'El rango puede tener hasta 36 meses.' USING ERRCODE = '22023'; END IF;
    SELECT coalesce(array_agg(x.id), '{}') INTO v_projects FROM public.project x JOIN public.client cl ON cl.id = x.client_id
     WHERE x.tenant_id = v_tenant AND NOT cl.is_internal;

    -- MRR por cliente de cada mes que hace falta (rango, mes anterior al rango y la historia de cada cliente hasta hoy), una sola vez.
    SELECT least(private.add_months(v_from, -1), coalesce(min(private.period_of(coalesce(cl.started_on, (cl.created_at AT TIME ZONE 'UTC')::date))), v_from))
      INTO v_hist_from FROM public.client cl WHERE cl.tenant_id = v_tenant AND NOT cl.is_internal;
    v_hist_from := greatest(v_hist_from, private.add_months(least(v_now, v_from), -120));
    v_per := v_hist_from;
    WHILE v_per <= greatest(v_to, v_now) LOOP
        v_hist := v_hist || jsonb_build_object(v_per::text, private.mrr_by_client(v_tenant, v_per, v_cur, v_base));
        v_per := private.add_months(v_per, 1);
    END LOOP;

    -- ------------------------------------------------------------------ meses
    v_per := v_from;
    WHILE v_per <= v_to LOOP
        v_prof := private.profitability(v_tenant, v_projects, v_per, v_cur, v_base);
        v_mrr := private.mrr(v_tenant, v_per, v_cur, v_base);
        v_td := private.profit_to_date(v_tenant, v_projects, v_per, v_cur, v_base, v_prof);
        v_miss := v_miss OR (v_prof ->> 'missing_fx')::boolean OR (v_mrr ->> 'missing_fx')::boolean
                  OR (private.mrr(v_tenant, private.add_months(v_per, -1), v_cur, v_base) ->> 'missing_fx')::boolean;
        -- movimientos de MRR contra el mes anterior, por cliente (agency.mrrMovements)
        v_now_map := v_hist -> v_per::text; v_prev_map := v_hist -> private.add_months(v_per, -1)::text;
        v_new := 0; v_exp := 0; v_con := 0; v_chu := 0;
        FOR k IN SELECT jsonb_object_keys(v_now_map) UNION SELECT jsonb_object_keys(v_prev_map) LOOP
            a := coalesce((v_prev_map ->> k)::bigint, 0); b := coalesce((v_now_map ->> k)::bigint, 0);
            IF a = 0 AND b <> 0 THEN v_new := v_new + b;
            ELSIF a <> 0 AND b = 0 THEN v_chu := v_chu + a;
            ELSIF b > a THEN v_exp := v_exp + b - a;
            ELSIF b < a THEN v_con := v_con + a - b; END IF;
        END LOOP;
        -- churn (agency.churn)
        SELECT count(*) FILTER (WHERE cl.started_on IS NOT NULL AND cl.started_on < v_per AND (cl.churned_on IS NULL OR cl.churned_on >= v_per)),
               count(*) FILTER (WHERE cl.churned_on IS NOT NULL AND cl.churned_on >= v_per AND cl.churned_on <= private.period_end(v_per))
          INTO v_at_start, v_lost FROM public.client cl WHERE cl.tenant_id = v_tenant AND NOT cl.is_internal;
        -- horas y realización (agency.realization: ingreso ÷ Σ round(minutos × bill_rate ÷ 60), convertido a la fecha de cada carga)
        SELECT coalesce(sum(e.minutes), 0), coalesce(sum(e.minutes) FILTER (WHERE e.billable), 0),
               coalesce(sum(private.convert(v_tenant, round(e.minutes * e.bill_rate_cents / 60.0), coalesce(e.rate_currency, v_base), v_cur, e.date, v_base)), 0),
               coalesce(bool_or(private.convert(v_tenant, round(e.minutes * e.bill_rate_cents / 60.0), coalesce(e.rate_currency, v_base), v_cur, e.date, v_base) IS NULL), false)
          INTO v_logged, v_billable, v_std, v_std_miss
          FROM public.time_entry e WHERE e.tenant_id = v_tenant AND e.project_id = ANY (v_projects) AND e.date >= v_per AND e.date < private.add_months(v_per, 1);
        v_miss := v_miss OR v_std_miss;
        v_months := v_months || jsonb_build_array(jsonb_build_object(
            'period', v_per, 'revenue_cents', v_prof -> 'revenue', 'cost_cents', v_prof -> 'cost', 'margin_cents', v_prof -> 'margin', 'margin_pct', v_prof -> 'margin_pct',
            'in_progress', v_td -> 'in_progress', 'revenue_to_date_cents', v_td -> 'revenue_to_date', 'margin_to_date_cents', v_td -> 'margin_to_date',
            'margin_to_date_pct', v_td -> 'margin_to_date_pct',
            'mrr_cents', v_mrr -> 'mrr', 'mrr_new_cents', v_new, 'mrr_expansion_cents', v_exp, 'mrr_contraction_cents', v_con, 'mrr_churned_cents', v_chu,
            'clients_start', v_at_start, 'clients_lost', v_lost, 'churn_pct', CASE WHEN v_at_start > 0 THEN v_lost::float8 / v_at_start * 100 END,
            'logged_minutes', v_logged, 'billable_minutes', v_billable,
            'realization_pct', CASE WHEN v_std <> 0 THEN (v_prof ->> 'revenue')::float8 / v_std * 100 END));
        v_per := private.add_months(v_per, 1);
    END LOOP;

    -- ------------------------------------------------------------------ clientes (reports.buildAgencyReports)
    FOR c IN SELECT cl.* FROM public.client cl WHERE cl.tenant_id = v_tenant AND NOT cl.is_internal ORDER BY cl.name, cl.id LOOP
        SELECT coalesce(array_agg(x.id), '{}') INTO v_cp FROM public.project x WHERE x.client_id = c.id;
        CONTINUE WHEN c.started_on IS NOT NULL AND private.period_of(c.started_on) > v_to;   -- todavía no era cliente
        CONTINUE WHEN c.churned_on IS NOT NULL AND c.churned_on < v_from;                    -- se fue antes del rango
        CONTINUE WHEN c.started_on IS NULL AND cardinality(v_cp) = 0;
        v_rev := 0; v_margin := 0; v_ltv := 0; v_months_active := 0; v_mrr_sum := 0; v_over := 0;
        -- ingreso y margen del rango
        v_per := v_from;
        WHILE v_per <= v_to LOOP
            r := private.profitability(v_tenant, v_cp, v_per, v_cur, v_base);
            v_miss := v_miss OR (r ->> 'missing_fx')::boolean;
            v_rev := v_rev + (r ->> 'revenue')::bigint; v_margin := v_margin + (r ->> 'margin')::bigint;
            v_per := private.add_months(v_per, 1);
        END LOOP;
        -- vida: de started_on a la baja (si ya fue) o a hoy. months_active = esos meses; LTV = Σ margen; avg_mrr = Σ MRR ÷ months_active
        IF c.started_on IS NOT NULL THEN
            v_first := private.period_of(c.started_on);
            v_last := private.period_of(CASE WHEN c.churned_on IS NOT NULL AND c.churned_on < v_today THEN c.churned_on ELSE v_today END);
            v_per := v_first;
            WHILE v_per <= v_last LOOP
                r := private.profitability(v_tenant, v_cp, v_per, v_cur, v_base);
                v_miss := v_miss OR (r ->> 'missing_fx')::boolean;
                v_ltv := v_ltv + (r ->> 'margin')::bigint;
                v_months_active := v_months_active + 1;
                v_mrr_sum := v_mrr_sum + coalesce((coalesce(v_hist -> v_per::text, private.mrr_by_client(v_tenant, v_per, v_cur, v_base)) ->> c.id::text)::bigint, 0);
                v_per := private.add_months(v_per, 1);
            END LOOP;
        END IF;
        -- sobreservicio del rango (hasta el mes actual): minutos por encima de los disponibles en cada mes de retainer + horas fuera de alcance
        FOR p IN SELECT x.* FROM public.project x WHERE x.client_id = c.id AND x.kind = 'retainer' LOOP
            v_per := v_from;
            WHILE v_per <= least(v_to, v_now) LOOP
                IF private.runs_in(p.start_on, p.end_on, v_per) THEN
                    r := private.retainer_period(p, v_per, v_today);
                    v_over := v_over + greatest(0, (r ->> 'used')::bigint - (r ->> 'available')::bigint);
                END IF;
                v_per := private.add_months(v_per, 1);
            END LOOP;
        END LOOP;
        v_over := v_over + coalesce((SELECT sum(e.minutes) FROM public.time_entry e JOIN public.task t ON t.id = e.task_id
                                      WHERE e.project_id = ANY (v_cp) AND t.out_of_scope AND e.date BETWEEN v_from AND v_end), 0);
        v_clients := v_clients || jsonb_build_array(jsonb_build_object(
            'client_id', c.id, 'name', c.name, 'status', c.status, 'started_on', c.started_on, 'months_active', v_months_active,
            'revenue_cents', v_rev, 'margin_cents', v_margin, 'margin_pct', CASE WHEN v_rev <> 0 THEN v_margin::float8 / v_rev * 100 END,
            'ltv_cents', v_ltv, 'avg_mrr_cents', CASE WHEN v_months_active > 0 THEN private.js_round(v_mrr_sum::float8 / v_months_active) ELSE 0 END,
            'overservice_minutes', v_over));
    END LOOP;
    SELECT coalesce(jsonb_agg(x ORDER BY (x ->> 'revenue_cents')::bigint DESC, x ->> 'name'), '[]'::jsonb) INTO v_clients FROM jsonb_array_elements(v_clients) x;

    -- ------------------------------------------------------------------ personas con horas en el rango (todas; las internas, no facturables)
    -- realized_cents: el ingreso de cada proyecto y mes repartido entre quienes cargaron horas facturables, según su valor estándar.
    WITH st AS (
        SELECT e.member_id, e.project_id, private.period_of(e.date) AS period,
               sum(coalesce(private.convert(v_tenant, round(e.minutes * e.bill_rate_cents / 60.0), coalesce(e.rate_currency, v_base), v_cur, e.date, v_base), 0))::float8 AS std
          FROM public.time_entry e
         WHERE e.tenant_id = v_tenant AND e.project_id = ANY (v_projects) AND e.billable AND e.date BETWEEN v_from AND v_end
         GROUP BY e.member_id, e.project_id, private.period_of(e.date)),
    tot AS (SELECT st.project_id, st.period, sum(st.std) AS total FROM st GROUP BY st.project_id, st.period HAVING sum(st.std) <> 0),
    rev AS (SELECT tot.project_id, tot.period, tot.total, private.revenue_for(x, tot.period) AS raw,
                   private.convert(v_tenant, private.revenue_for(x, tot.period), x.currency, v_cur, private.period_end(tot.period), v_base) AS conv
              FROM tot JOIN public.project x ON x.id = tot.project_id)
    SELECT coalesce(jsonb_object_agg(z.member_id::text, z.val), '{}'::jsonb), coalesce(bool_or(z.miss), false) OR v_miss INTO v_real, v_miss
      FROM (SELECT st.member_id, sum(coalesce(rev.conv, 0)::float8 * st.std / rev.total) AS val, bool_or(rev.raw <> 0 AND rev.conv IS NULL) AS miss
              FROM st JOIN rev ON rev.project_id = st.project_id AND rev.period = st.period
             GROUP BY st.member_id) z;
    SELECT coalesce(jsonb_agg(jsonb_build_object('member_id', z.id, 'name', z.name, 'logged_minutes', z.logged, 'billable_minutes', z.billable,
                                                 'cost_cents', z.cost, 'billable_value_cents', z.value,
                                                 'realized_cents', private.js_round(coalesce((v_real ->> z.id::text)::float8, 0)))
                              ORDER BY z.logged DESC, z.name, z.id), '[]'::jsonb),
           v_miss OR coalesce(bool_or(z.miss), false)
      INTO v_members, v_miss
      FROM (SELECT m.id, m.name,
                   sum(e.minutes)::bigint AS logged,
                   coalesce(sum(e.minutes) FILTER (WHERE e.billable), 0)::bigint AS billable,
                   coalesce(sum(private.convert(v_tenant, round(e.minutes * e.cost_rate_cents / 60.0), coalesce(e.rate_currency, v_base), v_cur, e.date, v_base)), 0)::bigint AS cost,
                   coalesce(sum(private.convert(v_tenant, round(e.minutes * e.bill_rate_cents / 60.0), coalesce(e.rate_currency, v_base), v_cur, e.date, v_base))
                            FILTER (WHERE e.billable), 0)::bigint AS value,
                   bool_or(private.convert(v_tenant, 1, coalesce(e.rate_currency, v_base), v_cur, e.date, v_base) IS NULL) AS miss
              FROM public.member m
              JOIN public.time_entry e ON e.member_id = m.id AND e.date BETWEEN v_from AND v_end
             WHERE m.tenant_id = v_tenant AND m.auth_user_id IS NOT NULL   -- (invitación pendiente: no cuenta)
             GROUP BY m.id, m.name) z;

    -- ------------------------------------------------------------------ pipeline (agency.pipelineStats con la cotización de hoy)
    -- Mensual y puntual separados (deal.value_kind). Los cerrados dentro del rango cuentan aunque estén archivados.
    FOR d IN SELECT x.* FROM public.deal x WHERE x.tenant_id = v_tenant ORDER BY x.created_at, x.id LOOP
        v := private.convert(v_tenant, d.value_cents, d.currency, v_cur, v_today, v_base);
        IF v IS NULL THEN v_miss := true; v := 0; END IF;
        IF d.archived_at IS NULL AND d.stage NOT IN ('won', 'lost') THEN
            v_open := v_open + 1;
            IF d.value_kind = 'one_off' THEN
                v_open_o := v_open_o + v; v_w_o := v_w_o + private.js_round(v::float8 * coalesce(d.probability, 0) / 100);
            ELSE
                v_open_m := v_open_m + v; v_w_m := v_w_m + private.js_round(v::float8 * coalesce(d.probability, 0) / 100);
            END IF;
        END IF;
        v_close := CASE WHEN d.stage = 'won' THEN (d.won_at AT TIME ZONE 'UTC')::date WHEN d.stage = 'lost' THEN (d.lost_at AT TIME ZONE 'UTC')::date END;
        IF v_close IS NOT NULL AND v_close BETWEEN v_from AND v_end THEN
            IF d.stage = 'won' THEN
                v_won := v_won + 1;
                IF d.value_kind = 'one_off' THEN v_won_o := v_won_o + v; ELSE v_won_m := v_won_m + v; END IF;
            ELSE v_lostn := v_lostn + 1; END IF;
            v_closed := v_closed + 1; v_days := v_days + (v_close - (d.created_at AT TIME ZONE 'UTC')::date);
        END IF;
    END LOOP;
    v_pipeline := jsonb_build_object('open_count', v_open, 'open_monthly_cents', v_open_m, 'open_one_off_cents', v_open_o,
        'weighted_monthly_cents', v_w_m, 'weighted_one_off_cents', v_w_o,
        'won_count', v_won, 'won_monthly_cents', v_won_m, 'won_one_off_cents', v_won_o, 'lost_count', v_lostn,
        'win_rate_pct', CASE WHEN v_closed > 0 THEN v_won::float8 / v_closed * 100 END,
        'avg_days_to_close', CASE WHEN v_closed > 0 THEN private.js_round(v_days::float8 / v_closed) END);

    RETURN jsonb_build_object('currency', v_cur, 'missing_fx', v_miss, 'months', v_months, 'clients', v_clients, 'members', v_members, 'pipeline', v_pipeline);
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

GRANT EXECUTE ON FUNCTION public.agency_metrics(date), public.agency_reports(date, date) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
