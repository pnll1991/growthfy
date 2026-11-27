-- Growthfy · el fee y la moneda se editan en Datos y se guardan con «Guardar» (docs/DATA-MODEL.md → «Corregir el fee»).
-- Pedido: «Corregir fee» (20261221000100) era incómodo: una ventana aparte, deshabilitada con cambios sin guardar, y con la moneda fija; en un
-- mensual el fee de Datos estaba bloqueado, así que cambiar la moneda y el fee de un proyecto mal cargado (p. ej. ARS 1.500 que eran USD 1.500)
-- llevaba dos pasos y la moneda no aparecía en la corrección. La base aceptaba el cambio de moneda (con RLS de proyectos:manage): el bloqueo
-- estaba en la app. Esta migración hace que el UPDATE de la ficha (el mismo que manda «Guardar» por PostgREST) sea la corrección:
--   * mensual: si fee_cents cambia a un valor que no sale de los tramos (no es el recálculo que hacen apply_fee_adjustment y
--     correct_project_fee), se corrige el tramo vigente de project_fee como en correct_project_fee (sin crear un ajuste; las facturas ya hechas
--     no cambian; queda en project_fee_correction por el disparador de 20261221000100) y fee_cents queda en el vigente.
--   * cambiar la moneda, el fee de un mensual o el precio / la tarifa de un puntual pide proyectos:fees además de proyectos:manage (RLS), y el
--     proyecto sin archivar. Las facturas ya hechas quedan en su moneda (invoice.currency es de la factura); rige para lo que viene.
--   * project_fee_correction guarda la moneda de cada valor (old_currency / new_currency) y también un cambio de moneda solo (field 'currency'),
--     así el registro no muestra el monto anterior en la moneda nueva.
--   * correct_project_fee devuelve además `invoices`: facturas no anuladas con líneas del proyecto (para avisar que quedan en la moneda anterior).
-- Vuelta atrás: rollback/20261222000200_fee_inline_drop.sql (los valores corregidos quedan).

BEGIN;

-- ============================================================================================================ registro: con la moneda
ALTER TABLE public.project_fee_correction ADD COLUMN old_currency char(3), ADD COLUMN new_currency char(3);
ALTER TABLE public.project_fee_correction DROP CONSTRAINT project_fee_correction_field_check,
    ADD CONSTRAINT project_fee_correction_field_check CHECK (field IN ('fee_cents', 'hourly_rate_cents', 'currency'));

-- Como en 20261221000100, más la moneda: un tramo toma la del proyecto (si la moneda cambia en el mismo guardado, project_money_edit corrige
-- new_currency); un puntual, la de antes y la de después; un cambio de moneda sin cambio de monto queda como field 'currency'.
CREATE OR REPLACE FUNCTION private.log_fee_correction() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_note text := nullif(btrim(coalesce(current_setting('growthfy.fee_note', true), '')), ''); v_by uuid := private.current_member(); v_cur text;
BEGIN
    IF TG_TABLE_NAME = 'project_fee' THEN
        IF NEW.fee_cents IS DISTINCT FROM OLD.fee_cents THEN
            SELECT currency INTO v_cur FROM public.project WHERE id = NEW.project_id;
            INSERT INTO public.project_fee_correction (tenant_id, project_id, fee_id, field, effective_on, old_cents, new_cents, note, member_id, old_currency, new_currency)
            VALUES (NEW.tenant_id, NEW.project_id, NEW.id, 'fee_cents', NEW.effective_on, OLD.fee_cents, NEW.fee_cents, left(v_note, 200), v_by, v_cur, v_cur);
        END IF;
        RETURN NULL;
    END IF;
    IF NEW.kind = 'one_off' AND OLD.kind = 'one_off' THEN
        IF NEW.fee_cents IS DISTINCT FROM OLD.fee_cents THEN
            INSERT INTO public.project_fee_correction (tenant_id, project_id, field, old_cents, new_cents, note, member_id, old_currency, new_currency)
            VALUES (NEW.tenant_id, NEW.id, 'fee_cents', OLD.fee_cents, NEW.fee_cents, left(v_note, 200), v_by, OLD.currency, NEW.currency);
        END IF;
        IF NEW.hourly_rate_cents IS DISTINCT FROM OLD.hourly_rate_cents THEN
            INSERT INTO public.project_fee_correction (tenant_id, project_id, field, old_cents, new_cents, note, member_id, old_currency, new_currency)
            VALUES (NEW.tenant_id, NEW.id, 'hourly_rate_cents', OLD.hourly_rate_cents, NEW.hourly_rate_cents, left(v_note, 200), v_by, OLD.currency, NEW.currency);
        END IF;
    END IF;
    IF NEW.currency IS DISTINCT FROM OLD.currency AND (NEW.fee_cents, NEW.hourly_rate_cents) IS NOT DISTINCT FROM (OLD.fee_cents, OLD.hourly_rate_cents) THEN
        INSERT INTO public.project_fee_correction (tenant_id, project_id, field, note, member_id, old_currency, new_currency)
        VALUES (NEW.tenant_id, NEW.id, 'currency', left(v_note, 200), v_by, OLD.currency, NEW.currency);
    END IF;
    RETURN NULL;
END $$;
DROP TRIGGER z_project_fee_correction_log ON public.project;
CREATE TRIGGER z_project_fee_correction_log AFTER UPDATE OF fee_cents, hourly_rate_cents, currency ON public.project
    FOR EACH ROW EXECUTE FUNCTION private.log_fee_correction();

-- ============================================================================================================ guardar desde Datos
CREATE FUNCTION private.project_money_edit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_money boolean := NEW.currency IS DISTINCT FROM OLD.currency;
    v_today date; v_cur date; v_f public.project_fee;
BEGIN
    IF NEW.kind = 'retainer' AND NEW.fee_cents IS DISTINCT FROM OLD.fee_cents THEN
        v_today := private.period_of(private.tenant_today(NEW.tenant_id));
        v_cur := greatest(v_today, private.period_of(NEW.start_on));
        -- El recálculo del fee vigente (apply_fee_adjustment, correct_project_fee) ya coincide con los tramos: no es una edición.
        IF NEW.fee_cents IS DISTINCT FROM private.fee_for(NEW.id, v_today) AND NEW.fee_cents IS DISTINCT FROM private.fee_for(NEW.id, v_cur) THEN
            v_money := true;
            -- el tramo vigente (o, si el retainer todavía no empezó, el primero): las mismas reglas que correct_project_fee
            SELECT * INTO v_f FROM public.project_fee WHERE project_id = NEW.id AND effective_on <= v_cur ORDER BY effective_on DESC LIMIT 1;
            IF v_f.id IS NULL THEN SELECT * INTO v_f FROM public.project_fee WHERE project_id = NEW.id ORDER BY effective_on LIMIT 1; END IF;
            IF v_f.id IS NULL THEN
                INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason)
                VALUES (NEW.tenant_id, NEW.id, private.period_of(NEW.start_on), NEW.fee_cents, 'alta');
            ELSE
                UPDATE public.project_fee SET fee_cents = NEW.fee_cents WHERE id = v_f.id;   -- lo registra z_project_fee_correction_log
                IF NEW.currency IS DISTINCT FROM OLD.currency THEN   -- el registro tomó la moneda de antes: el valor nuevo va en la nueva
                    UPDATE public.project_fee_correction SET new_currency = NEW.currency
                     WHERE id = (SELECT id FROM public.project_fee_correction WHERE fee_id = v_f.id ORDER BY created_at DESC LIMIT 1);
                END IF;
            END IF;
            NEW.fee_cents := private.fee_for(NEW.id, v_cur);
        END IF;
    ELSIF NEW.kind = 'one_off' AND (NEW.fee_cents, NEW.hourly_rate_cents) IS DISTINCT FROM (OLD.fee_cents, OLD.hourly_rate_cents) THEN
        v_money := true;
    END IF;
    -- Quien llama desde la app o la API (rol authenticated; en una función SECURITY DEFINER current_user es el dueño, pero el GUC role
    -- sigue siendo el de la sesión). Las RPC que marcan growthfy.rpc y el service_role no pasan por acá.
    IF v_money AND coalesce(current_setting('role', true), '') IN ('authenticated', 'anon') AND coalesce(current_setting('growthfy.rpc', true), '') <> 'on' THEN
        IF NOT private.has_perm('proyectos:fees') THEN
            RAISE EXCEPTION '%', CASE WHEN NEW.currency IS DISTINCT FROM OLD.currency THEN 'No tenés permiso para cambiar la moneda del proyecto.'
                                      ELSE 'No tenés permiso para ver ni corregir fees.' END USING ERRCODE = '42501';
        END IF;
        IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NOT NULL THEN
            RAISE EXCEPTION 'El proyecto está archivado: restauralo para corregir el fee o la moneda.' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
-- después de b_project_guard (que normaliza tipo y modalidad), antes del registro (AFTER)
CREATE TRIGGER b_project_money_edit BEFORE UPDATE OF fee_cents, hourly_rate_cents, currency ON public.project
    FOR EACH ROW EXECUTE FUNCTION private.project_money_edit();

-- ============================================================================================================ vista previa con facturas
CREATE OR REPLACE FUNCTION public.correct_project_fee(p_project_id uuid, p_fee_cents bigint, p_fee_id uuid DEFAULT NULL, p_note text DEFAULT NULL,
                                                      p_dry_run boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('proyectos:manage', 'No tenés permiso para corregir fees.');
    v_p public.project; v_f public.project_fee; v_cur date; v_next date; v_from date; v_old bigint; v_field text; v_billed int; v_invoices int;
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
    v_invoices := coalesce(private.fee_billed_count(v_p.id, NULL, NULL, true), 0);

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
        'billed', v_billed, 'invoices', v_invoices, 'currency', v_p.currency, 'dry_run', p_dry_run);
END $$;

-- Facturas no anuladas con líneas del proyecto (todas, sea mensual o puntual): las que quedan en la moneda anterior si se cambia.
CREATE FUNCTION private.fee_billed_count(p_project uuid, p_from date, p_next date, p_all boolean) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT CASE WHEN p_all THEN
        (SELECT count(DISTINCT l.invoice_id)::int FROM public.invoice_line l JOIN public.invoice i ON i.id = l.invoice_id
          WHERE l.project_id = p.id AND i.status <> 'void')
    ELSE private.fee_billed_count(p_project, p_from, p_next) END
      FROM public.project p WHERE p.id = p_project AND p.tenant_id = private.current_tenant()
$$;

-- ============================================================================================================ permisos
REVOKE ALL ON FUNCTION private.project_money_edit(), private.fee_billed_count(uuid, date, date, boolean) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.fee_billed_count(uuid, date, date, boolean) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION private.fee_billed_count(uuid, date, date, boolean) TO service_role';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION private.fee_billed_count(uuid, date, date, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
