-- Vuelta atrás de 20261222000200_fee_inline.sql: se quita el disparador que hace del UPDATE de la ficha una corrección del fee (y que pide
-- proyectos:fees para cambiar la moneda, el fee o el precio) y correct_project_fee vuelve a la versión de 20261221000100_fee_correction (sin
-- `invoices` ni `currency` en la respuesta); el registro pierde la moneda de cada valor y las filas de cambio de moneda (field 'currency'), y su
-- disparador vuelve a la versión de 20261221000100. Los valores corregidos quedan como están. Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regclass('public.project') IS NULL THEN RETURN; END IF;
    DROP TRIGGER IF EXISTS b_project_money_edit ON public.project;
    DROP FUNCTION IF EXISTS private.project_money_edit();
    DROP FUNCTION IF EXISTS private.fee_billed_count(uuid, date, date, boolean);
    IF to_regclass('public.project_fee_correction') IS NULL THEN RETURN; END IF;
    DELETE FROM public.project_fee_correction WHERE field = 'currency';
    ALTER TABLE public.project_fee_correction DROP COLUMN IF EXISTS old_currency, DROP COLUMN IF EXISTS new_currency;
    ALTER TABLE public.project_fee_correction DROP CONSTRAINT IF EXISTS project_fee_correction_field_check;
    ALTER TABLE public.project_fee_correction ADD CONSTRAINT project_fee_correction_field_check CHECK (field IN ('fee_cents', 'hourly_rate_cents'));
    DROP TRIGGER IF EXISTS z_project_fee_correction_log ON public.project;
    EXECUTE $f$
CREATE OR REPLACE FUNCTION private.log_fee_correction() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_note text := nullif(btrim(coalesce(current_setting('growthfy.fee_note', true), '')), ''); v_by uuid := private.current_member();
BEGIN
    IF TG_TABLE_NAME = 'project_fee' THEN
        IF NEW.fee_cents IS DISTINCT FROM OLD.fee_cents THEN
            INSERT INTO public.project_fee_correction (tenant_id, project_id, fee_id, field, effective_on, old_cents, new_cents, note, member_id)
            VALUES (NEW.tenant_id, NEW.project_id, NEW.id, 'fee_cents', NEW.effective_on, OLD.fee_cents, NEW.fee_cents, left(v_note, 200), v_by);
        END IF;
    ELSIF NEW.kind = 'one_off' AND OLD.kind = 'one_off' THEN
        IF NEW.fee_cents IS DISTINCT FROM OLD.fee_cents THEN
            INSERT INTO public.project_fee_correction (tenant_id, project_id, field, old_cents, new_cents, note, member_id)
            VALUES (NEW.tenant_id, NEW.id, 'fee_cents', OLD.fee_cents, NEW.fee_cents, left(v_note, 200), v_by);
        END IF;
        IF NEW.hourly_rate_cents IS DISTINCT FROM OLD.hourly_rate_cents THEN
            INSERT INTO public.project_fee_correction (tenant_id, project_id, field, old_cents, new_cents, note, member_id)
            VALUES (NEW.tenant_id, NEW.id, 'hourly_rate_cents', OLD.hourly_rate_cents, NEW.hourly_rate_cents, left(v_note, 200), v_by);
        END IF;
    END IF;
    RETURN NULL;
END $$;
$f$;
    CREATE TRIGGER z_project_fee_correction_log AFTER UPDATE OF fee_cents, hourly_rate_cents ON public.project
        FOR EACH ROW EXECUTE FUNCTION private.log_fee_correction();
    EXECUTE $f$
CREATE OR REPLACE FUNCTION public.correct_project_fee(p_project_id uuid, p_fee_cents bigint, p_fee_id uuid DEFAULT NULL, p_note text DEFAULT NULL,
                                           p_dry_run boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('proyectos:manage', 'No tenés permiso para corregir fees.');
    v_p public.project; v_f public.project_fee; v_cur date; v_next date; v_from date; v_old bigint; v_field text; v_billed int;
    v_note text := nullif(btrim(coalesce(p_note, '')), '');
BEGIN
    IF NOT private.has_perm('proyectos:fees') THEN RAISE EXCEPTION 'No tenés permiso para ver ni corregir fees.' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM public.project WHERE id = p_project_id AND tenant_id = v_tenant FOR UPDATE;
    v_p := private.project_row(p_project_id);
    IF v_p.id IS NULL THEN RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.archived_at IS NOT NULL THEN RAISE EXCEPTION 'El proyecto está archivado: restauralo para corregir el fee.' USING ERRCODE = '23514'; END IF;
    IF p_fee_cents IS NULL OR p_fee_cents < 0 THEN RAISE EXCEPTION 'El fee tiene que ser un importe de 0 o más.' USING ERRCODE = '22023'; END IF;
    IF length(v_note) > 200 THEN RAISE EXCEPTION 'La nota puede tener hasta 200 caracteres.' USING ERRCODE = '22023'; END IF;
    v_cur := greatest(private.period_of(private.tenant_today(v_tenant)), private.period_of(v_p.start_on));

    IF v_p.kind = 'retainer' THEN
        v_field := 'fee_cents';
        IF p_fee_id IS NOT NULL THEN
            SELECT * INTO v_f FROM public.project_fee WHERE id = p_fee_id AND project_id = v_p.id;
            IF v_f.id IS NULL THEN RAISE EXCEPTION 'Ese tramo del fee no es de este proyecto.' USING ERRCODE = 'P0002'; END IF;
        ELSE   -- el tramo vigente (o, si el retainer todavía no empezó, el primero)
            SELECT * INTO v_f FROM public.project_fee WHERE project_id = v_p.id AND effective_on <= v_cur ORDER BY effective_on DESC LIMIT 1;
            IF v_f.id IS NULL THEN SELECT * INTO v_f FROM public.project_fee WHERE project_id = v_p.id ORDER BY effective_on LIMIT 1; END IF;
        END IF;
        IF v_f.id IS NULL THEN   -- un mensual sin historial (no debería pasar: lo crea c_project_first_fee): se crea el tramo de alta
            v_f.effective_on := private.period_of(v_p.start_on); v_f.fee_cents := v_p.fee_cents;
            IF NOT p_dry_run THEN
                INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason)
                VALUES (v_tenant, v_p.id, v_f.effective_on, v_p.fee_cents, 'alta') RETURNING * INTO v_f;
            END IF;
        END IF;
        v_old := v_f.fee_cents; v_from := v_f.effective_on;
        SELECT min(effective_on) INTO v_next FROM public.project_fee WHERE project_id = v_p.id AND effective_on > v_from;
    ELSE
        v_field := CASE WHEN v_p.pricing = 'fixed' THEN 'fee_cents' ELSE 'hourly_rate_cents' END;
        v_old := CASE WHEN v_field = 'fee_cents' THEN v_p.fee_cents ELSE v_p.hourly_rate_cents END;
        v_from := v_p.start_on;
    END IF;
    v_billed := coalesce(private.fee_billed_count(v_p.id, v_from, v_next), 0);

    IF NOT p_dry_run THEN
        IF p_fee_cents = v_old THEN
            RAISE EXCEPTION '%', CASE WHEN v_field = 'hourly_rate_cents' THEN 'La tarifa nueva es igual a la actual.' ELSE 'El fee nuevo es igual al actual.' END USING ERRCODE = '23514';
        END IF;
        PERFORM set_config('growthfy.fee_note', coalesce(v_note, ''), true);
        IF v_p.kind = 'retainer' THEN
            UPDATE public.project_fee SET fee_cents = p_fee_cents WHERE id = v_f.id;
            UPDATE public.project SET fee_cents = private.fee_for(id, v_cur) WHERE id = v_p.id;   -- el vigente, como al crear
        ELSIF v_field = 'fee_cents' THEN
            UPDATE public.project SET fee_cents = p_fee_cents WHERE id = v_p.id;
        ELSE
            UPDATE public.project SET hourly_rate_cents = p_fee_cents WHERE id = v_p.id;
        END IF;
        PERFORM set_config('growthfy.fee_note', '', true);
    END IF;

    RETURN jsonb_build_object('project_id', v_p.id, 'kind', v_p.kind, 'field', v_field, 'fee_id', v_f.id, 'from', v_from,
        'to', CASE WHEN v_next IS NULL THEN NULL ELSE private.add_months(v_next, -1) END, 'old_cents', v_old, 'new_cents', p_fee_cents,
        'billed', v_billed, 'dry_run', p_dry_run);
END $$;
$f$;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
