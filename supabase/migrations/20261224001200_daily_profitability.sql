-- La rentabilidad se calcula con el costo y la cotización de cada registro.
-- Los agregados mensuales de project_usage sirven para consumo, no para convertir costos.
BEGIN;

-- Conservar el cálculo anterior solo para la reversión. Inicio y Reportes siguen
-- llamando con cinco argumentos. Una ficha de proyecto excluye los gastos sin proyecto.
ALTER FUNCTION private.profitability(uuid, uuid[], date, text, text) RENAME TO profitability_pre_daily_fx;
CREATE FUNCTION private.profitability(p_tenant uuid, p_projects uuid[], p_period date, p_currency text, p_base text,
    p_project_only boolean DEFAULT false) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    WITH projects AS MATERIALIZED (
        SELECT x.client_id, x.currency, private.revenue_for(x, p_period) AS amount
        FROM public.project x WHERE x.tenant_id = p_tenant AND x.id = ANY(p_projects)
    ), items (kind, amount, currency, day, minutes) AS (
        -- El ingreso se reconoce por proyecto al cierre de cada mes.
        SELECT 'revenue', p.amount, p.currency, private.period_end(p_period), 0 FROM projects p WHERE p.amount <> 0
        UNION ALL
        SELECT 'labor', round(e.minutes::numeric * coalesce(e.cost_rate_cents, 0) / 60), coalesce(e.rate_currency, p_base), e.date, e.minutes
        FROM public.time_entry e
        WHERE e.tenant_id = p_tenant AND e.project_id = ANY(p_projects)
          AND e.date >= p_period AND e.date < private.add_months(p_period, 1)
        UNION ALL
        SELECT 'expenses', x.amount_cents, x.currency, x.date, 0 FROM public.expense x
        WHERE x.tenant_id = p_tenant AND NOT x.pass_through AND x.date >= p_period AND x.date < private.add_months(p_period, 1)
          AND (x.project_id = ANY(p_projects) OR
              (NOT p_project_only AND x.project_id IS NULL AND x.client_id IN (SELECT client_id FROM projects)))
    ), priced AS MATERIALIZED (
        SELECT kind, currency, day, minutes, private.convert(p_tenant, amount, currency, p_currency, day, p_base) AS cents FROM items
    ), missing AS (
        SELECT DISTINCT p.day AS date, r.currency FROM priced p
        CROSS JOIN LATERAL (VALUES (p.currency), (p_currency)) r(currency)
        WHERE p.cents IS NULL AND private.rate_on(p_tenant, r.currency, p.day, p_base) IS NULL
    ), totals AS (
        SELECT coalesce(sum(cents) FILTER (WHERE kind = 'revenue'), 0)::bigint AS revenue,
               coalesce(sum(cents) FILTER (WHERE kind = 'labor'), 0)::bigint AS labor,
               coalesce(sum(cents) FILTER (WHERE kind = 'expenses'), 0)::bigint AS expenses,
               coalesce(sum(minutes), 0) AS minutes, coalesce(bool_or(cents IS NULL), false) AS missing_fx,
               coalesce(bool_or(currency <> p_currency), false) AS converted
        FROM priced
    )
    SELECT to_jsonb(t) || jsonb_build_object('cost', labor + expenses, 'margin', revenue - labor - expenses,
        'margin_pct', CASE WHEN revenue <> 0 THEN (revenue - labor - expenses)::float8 / revenue * 100 END,
        'effective_rate', CASE WHEN minutes > 0 THEN round(revenue::numeric * 60 / minutes) END,
        'missing_rates', coalesce((SELECT jsonb_agg(m ORDER BY m.date, m.currency) FROM missing m), '[]'::jsonb))
    FROM totals t
$$;
REVOKE ALL ON FUNCTION private.profitability(uuid, uuid[], date, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.profitability(uuid, uuid[], date, text, text, boolean) TO service_role;

-- Exponer las fechas que ya calculó la misma consulta, sin repetirla ni cambiar
-- la lógica de los otros indicadores. Ambas definiciones son de 20261107000100.
DO $mig$
DECLARE
    old_pair constant text := $q$'revenue_cents', v_prof -> 'revenue'$q$;
    new_pair constant text := $q$'missing_rates', v_prof -> 'missing_rates', 'revenue_cents', v_prof -> 'revenue'$q$;
    fn regprocedure; def text; pair record;
BEGIN
    FOREACH fn IN ARRAY ARRAY['private.agency_metrics_pre_owners(date)'::regprocedure, 'public.agency_reports(date,date)'::regprocedure] LOOP
        def := pg_get_functiondef(fn);
        IF position(old_pair IN def) = 0 THEN RAISE EXCEPTION 'La estructura de rentabilidad de % cambió', fn; END IF;
        EXECUTE replace(def, old_pair, new_pair);
    END LOOP;
    fn := 'public.agency_reports(date,date)'::regprocedure;
    def := pg_get_functiondef(fn);
    -- El resultado completo del mes se conserva. La tabla y el CSV muestran los montos a la fecha.
    FOR pair IN SELECT * FROM (VALUES
        ('v_rev bigint; v_margin bigint;', ' v_deferred bigint;'),
        ('v_rev := 0; v_margin := 0;', ' v_deferred := 0;'),
        ($q$v_rev := v_rev + (r ->> 'revenue')::bigint;$q$, $q$
            IF v_per = v_now THEN
                v_deferred := (r ->> 'revenue')::bigint -
                    (private.profit_to_date(v_tenant, v_cp, v_per, v_cur, v_base, r) ->> 'revenue_to_date')::bigint;
            END IF;$q$),
        ($q$'ltv_cents', v_ltv,$q$, $q$ 'revenue_to_date_cents', v_rev - v_deferred, 'margin_to_date_cents', v_margin - v_deferred,$q$)
    ) AS changes(anchor, addition) LOOP
        IF position(pair.anchor IN def) = 0 THEN RAISE EXCEPTION 'Cambió el cálculo por cliente de %', fn; END IF;
        def := replace(def, pair.anchor, pair.anchor || pair.addition);
    END LOOP;
    EXECUTE def;
END $mig$;

-- Una ficha recibe importes agregados. No se exponen los costos individuales de las personas.
CREATE FUNCTION public.agency_profitability(p_from date, p_to date, p_client_id uuid DEFAULT NULL, p_project_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('finanzas:view', 'No tenés permiso para ver la rentabilidad.');
    s public.tenant_settings := private.settings_of(v_tenant);
    ids uuid[]; per date := private.period_of(p_from); last_per date := private.period_of(p_to);
    prof jsonb; months jsonb := '[]'::jsonb;
BEGIN
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR last_per > private.add_months(per, 35) THEN
        RAISE EXCEPTION 'Elegí un rango de fechas válido de hasta 36 meses.' USING ERRCODE = '22023';
    END IF;
    IF p_client_id IS NOT NULL AND p_project_id IS NOT NULL THEN
        RAISE EXCEPTION 'Elegí un cliente o un proyecto.' USING ERRCODE = '22023';
    END IF;
    IF p_project_id IS NOT NULL AND NOT (private.has_perm('proyectos:view') AND private.has_perm('proyectos:fees')) THEN
        RAISE EXCEPTION 'No tenés permiso para ver los montos del proyecto.' USING ERRCODE = '42501';
    END IF;
    IF p_client_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.client c WHERE c.id = p_client_id
            AND c.tenant_id = v_tenant AND NOT c.is_internal AND private.has_perm('clientes:view')) THEN
        RAISE EXCEPTION 'El cliente no existe o no tenés acceso.' USING ERRCODE = 'P0002';
    END IF;
    SELECT coalesce(array_agg(p.id), '{}') INTO ids
      FROM public.project p JOIN public.client c ON c.id = p.client_id AND c.tenant_id = v_tenant
     WHERE p.tenant_id = v_tenant AND NOT c.is_internal AND (p_client_id IS NULL OR p.client_id = p_client_id)
       AND (p_project_id IS NULL OR p.id = p_project_id);
    IF p_project_id IS NOT NULL AND cardinality(ids) = 0 THEN
        RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002';
    END IF;
    WHILE per <= last_per LOOP
        prof := private.profitability(v_tenant, ids, per, s.report_currency, s.currency, p_project_id IS NOT NULL);
        months := months || jsonb_build_array(jsonb_build_object('period', per) || prof ||
            private.profit_to_date(v_tenant, ids, per, s.report_currency, s.currency, prof));
        per := private.add_months(per, 1);
    END LOOP;
    RETURN jsonb_build_object('currency', s.report_currency, 'months', months);
END $$;

REVOKE ALL ON FUNCTION public.agency_profitability(date, date, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agency_profitability(date, date, uuid, uuid) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
