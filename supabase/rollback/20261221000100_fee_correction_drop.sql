-- Vuelta atrás de 20261221000100_fee_correction.sql: se quitan correct_project_fee, el registro de correcciones (project_fee_correction y sus
-- disparadores) y apply_fee_adjustment vuelve a la versión de 20261218000100_no_money (pisa un tramo del mismo mes o anterior). Los valores ya
-- corregidos quedan como están. Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regclass('public.project') IS NULL THEN RETURN; END IF;
    DROP FUNCTION IF EXISTS public.correct_project_fee(uuid, bigint, uuid, text, boolean);
    DROP FUNCTION IF EXISTS private.fee_billed_count(uuid, date, date);
    DROP TRIGGER IF EXISTS z_project_fee_correction_log ON public.project;
    IF to_regclass('public.project_fee') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_project_fee_correction_log ON public.project_fee; END IF;
    DROP FUNCTION IF EXISTS private.log_fee_correction();
    DROP TABLE IF EXISTS public.project_fee_correction;
    EXECUTE $f$
CREATE OR REPLACE FUNCTION public.apply_fee_adjustment(p_project_id uuid, p_effective_on date, p_fee_cents bigint, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('proyectos:manage', 'No tenés permiso para ajustar fees.');
    v_p public.project; v_eff date := private.period_of(p_effective_on);
BEGIN
    PERFORM 1 FROM public.project WHERE id = p_project_id AND tenant_id = v_tenant FOR UPDATE;
    v_p := private.project_row(p_project_id);
    IF v_p.id IS NULL THEN RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.kind <> 'retainer' THEN RAISE EXCEPTION 'Solo los retainers tienen fee mensual.' USING ERRCODE = '23514'; END IF;
    IF v_eff IS NULL THEN RAISE EXCEPTION 'Elegí desde qué mes vale el fee nuevo.' USING ERRCODE = '22023'; END IF;
    IF p_fee_cents IS NULL OR p_fee_cents < 0 THEN RAISE EXCEPTION 'El fee tiene que ser un importe de 0 o más.' USING ERRCODE = '22023'; END IF;
    IF v_eff < private.period_of(v_p.start_on) THEN RAISE EXCEPTION 'El ajuste no puede ser anterior al inicio del retainer.' USING ERRCODE = '23514'; END IF;
    INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason)
    VALUES (v_tenant, v_p.id, v_eff, p_fee_cents, coalesce(nullif(btrim(p_reason), ''), 'ajuste'))
    ON CONFLICT (project_id, effective_on) DO UPDATE SET fee_cents = EXCLUDED.fee_cents, reason = EXCLUDED.reason;
    UPDATE public.project
       SET fee_cents = private.fee_for(v_p.id, private.period_of(private.tenant_today(v_tenant))),
           next_adjust_on = CASE WHEN v_p.adjust_every_months IS NOT NULL THEN private.add_months(v_eff, v_p.adjust_every_months) ELSE v_p.next_adjust_on END
     WHERE id = v_p.id;
END $$;
$f$;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
