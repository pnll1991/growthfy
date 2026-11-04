-- Growthfy · privacidad de costos (docs/DATA-MODEL.md → time_entry «Privacidad de costos») y project_usage.
--  * authenticated ya no lee time_entry.cost_rate_cents ni bill_rate_cents: SELECT por columna sobre todas las demás. INSERT/UPDATE/DELETE
--    siguen igual (el front nunca manda las tarifas: las fija el disparador). Un select('*') sobre time_entry falla: hay que pedir columnas.
--  * project_usage(p_from, p_to, p_project_ids): horas agregadas de TODO el equipo (sin importar horas:view_all) por proyecto, tarea, persona,
--    mes y moneda; labor_cents solo con finanzas:view. SECURITY DEFINER con verificación de agencia y permiso adentro y search_path vacío.
-- agency_metrics, retainer_periods y current_alerts ya son SECURITY DEFINER (leen las tarifas con los permisos del dueño).
-- Vuelta atrás: rollback/20261104000600_cost_privacy_drop.sql.

BEGIN;

REVOKE SELECT ON public.time_entry FROM authenticated;
GRANT SELECT (id, tenant_id, member_id, project_id, task_id, date, minutes, billable, note, rate_currency, invoice_id, created_at)
    ON public.time_entry TO authenticated;

CREATE OR REPLACE FUNCTION public.project_usage(p_from date, p_to date, p_project_ids uuid[] DEFAULT NULL) RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_fin boolean := private.has_perm('finanzas:view');
BEGIN
    IF NOT (private.has_perm('proyectos:view') OR private.has_perm('tareas:view')) THEN
        RAISE EXCEPTION 'No tenés permiso para ver el consumo de horas de los proyectos.' USING ERRCODE = '42501';
    END IF;
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN RAISE EXCEPTION 'Elegí un rango de fechas válido.' USING ERRCODE = '22023'; END IF;
    IF p_to > private.add_months(p_from, 120) THEN RAISE EXCEPTION 'El rango puede tener hasta 10 años.' USING ERRCODE = '22023'; END IF;
    RETURN QUERY
        SELECT jsonb_build_object('project_id', e.project_id, 'task_id', e.task_id, 'member_id', e.member_id,
                   'period', private.period_of(e.date), 'minutes', sum(e.minutes)::bigint,
                   'billable_minutes', coalesce(sum(e.minutes) FILTER (WHERE e.billable), 0)::bigint,
                   'labor_cents', CASE WHEN v_fin THEN sum(round(e.minutes * e.cost_rate_cents / 60.0))::bigint END,
                   'rate_currency', e.rate_currency)
          FROM public.time_entry e
         WHERE e.tenant_id = v_tenant AND e.date BETWEEN p_from AND p_to
           AND (p_project_ids IS NULL OR e.project_id = ANY (p_project_ids))
         GROUP BY e.project_id, e.task_id, e.member_id, private.period_of(e.date), e.rate_currency
         ORDER BY private.period_of(e.date), e.project_id, e.task_id NULLS FIRST, e.member_id, e.rate_currency;
END $$;
REVOKE ALL ON FUNCTION public.project_usage(date, date, uuid[]) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.project_usage(date, date, uuid[]) FROM anon'; END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.project_usage(date, date, uuid[]) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
