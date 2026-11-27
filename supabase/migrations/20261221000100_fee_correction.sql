-- Growthfy · corregir el fee de un proyecto (docs/DATA-MODEL.md → «Corregir el fee»).
-- Pedido: «cargué mal el monto y no lo puedo corregir». En un mensual el fee de Datos está bloqueado y «Ajustes de fee» sirve para AUMENTOS
-- desde un mes en adelante (la app rechaza el mes de origen y sugiere el mes siguiente al último tramo); la base, en cambio, pisaba en silencio
-- el tramo de ese mes si se le pedía (ON CONFLICT DO UPDATE), sin dejar registro y llamándolo «ajuste». Esta migración separa las dos cosas:
--   * correct_project_fee(proyecto, fee, tramo?, nota?, dry_run?)  CORRIGE un error: cambia el valor de un tramo existente de project_fee
--     (por defecto el vigente) o el precio / tarifa de un puntual, sin crear un ajuste. Rige para todo ese tramo (mensual: desde su mes hasta el
--     mes antes del ajuste siguiente; puntual: todo el proyecto). Las facturas ya hechas NO se tocan (sus líneas guardan el importe); los meses
--     sin facturar, la rentabilidad, el MRR y lo que se facture después salen del valor corregido, como al crear. Con dry_run solo dice qué
--     cambiaría (desde / hasta, valor anterior y cuántos meses o facturas ya tienen factura). Pide proyectos:manage y proyectos:fees.
--   * apply_fee_adjustment (AUMENTO) deja de pisar tramos: si ya hay un fee desde ese mes, lo rechaza y manda a «Corregir fee» (antes lo
--     reemplazaba en silencio y lo llamaba ajuste). Un ajuste en un mes sin tramo, aunque haya otros después, sigue valiendo.
--   * project_fee_correction: registro de cada cambio de valor (quién, cuándo, anterior, nuevo, desde cuándo, nota). Lo escriben disparadores,
--     así queda registrado también un cambio de precio de un puntual desde Datos o por la API. Se lee con proyectos:fees.
-- Vuelta atrás: rollback/20261221000100_fee_correction_drop.sql (borra el registro de correcciones; los valores corregidos quedan).

BEGIN;

-- ============================================================================================================ registro
CREATE TABLE public.project_fee_correction (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    project_id   uuid NOT NULL REFERENCES public.project(id) ON DELETE CASCADE,
    fee_id       uuid REFERENCES public.project_fee(id) ON DELETE SET NULL,
    field        text NOT NULL CONSTRAINT project_fee_correction_field_check CHECK (field IN ('fee_cents', 'hourly_rate_cents')),
    effective_on date,                       -- mensual: primer mes del tramo corregido; puntual: NULL (todo el proyecto)
    old_cents    bigint,
    new_cents    bigint,
    note         text CONSTRAINT project_fee_correction_note_len CHECK (note IS NULL OR length(note) <= 200),
    member_id    uuid REFERENCES public.member(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX project_fee_correction_project_idx ON public.project_fee_correction (project_id, created_at DESC);
ALTER TABLE public.project_fee_correction ENABLE ROW LEVEL SECURITY;
CREATE POLICY fee_correction_read ON public.project_fee_correction FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('proyectos:fees')));
REVOKE ALL ON public.project_fee_correction FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.project_fee_correction FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT ALL ON public.project_fee_correction TO service_role'; END IF;
END $$;
REVOKE ALL ON public.project_fee_correction FROM authenticated;
GRANT SELECT ON public.project_fee_correction TO authenticated;

-- Cada cambio de valor de un tramo (project_fee) o del precio / tarifa de un puntual queda registrado. En un mensual, project.fee_cents es el
-- fee vigente que recalculan las funciones (no es un dato propio): no se registra ahí.
CREATE FUNCTION private.log_fee_correction() RETURNS trigger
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
CREATE TRIGGER z_project_fee_correction_log AFTER UPDATE OF fee_cents ON public.project_fee
    FOR EACH ROW EXECUTE FUNCTION private.log_fee_correction();
CREATE TRIGGER z_project_fee_correction_log AFTER UPDATE OF fee_cents, hourly_rate_cents ON public.project
    FOR EACH ROW EXECUTE FUNCTION private.log_fee_correction();

-- Meses (mensual, del tramo [p_from, p_next)) o facturas (puntual) que ya tienen factura no anulada. Lee private.billed_period e invoice sin RLS.
CREATE FUNCTION private.fee_billed_count(p_project uuid, p_from date, p_next date) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT CASE WHEN p.kind = 'retainer' THEN
        (SELECT count(*)::int FROM private.billed_period b JOIN public.invoice i ON i.id = b.invoice_id
          WHERE b.project_id = p.id AND i.status <> 'void' AND b.period >= p_from AND (p_next IS NULL OR b.period < p_next))
    ELSE
        (SELECT count(DISTINCT l.invoice_id)::int FROM public.invoice_line l JOIN public.invoice i ON i.id = l.invoice_id
          WHERE l.project_id = p.id AND i.status <> 'void')
    END
      FROM public.project p WHERE p.id = p_project AND p.tenant_id = private.current_tenant()
$$;

-- ============================================================================================================ corregir
CREATE FUNCTION public.correct_project_fee(p_project_id uuid, p_fee_cents bigint, p_fee_id uuid DEFAULT NULL, p_note text DEFAULT NULL,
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

-- ============================================================================================================ aumentos: sin pisar tramos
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
    IF EXISTS (SELECT 1 FROM public.project_fee WHERE project_id = v_p.id AND effective_on = v_eff) THEN
        RAISE EXCEPTION 'Ya hay un fee desde %: un ajuste empieza en un mes sin fee. Para arreglar un monto mal cargado, usá «Corregir fee».',
            to_char(v_eff, 'MM/YYYY') USING ERRCODE = '23514';
    END IF;
    INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason)
    VALUES (v_tenant, v_p.id, v_eff, p_fee_cents, coalesce(nullif(btrim(p_reason), ''), 'ajuste'));
    UPDATE public.project
       SET fee_cents = private.fee_for(v_p.id, private.period_of(private.tenant_today(v_tenant))),
           next_adjust_on = CASE WHEN v_p.adjust_every_months IS NOT NULL THEN private.add_months(v_eff, v_p.adjust_every_months) ELSE v_p.next_adjust_on END
     WHERE id = v_p.id;
END $$;

-- ============================================================================================================ permisos
REVOKE ALL ON FUNCTION public.correct_project_fee(uuid, bigint, uuid, text, boolean), private.fee_billed_count(uuid, date, date), private.log_fee_correction() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.correct_project_fee(uuid, bigint, uuid, text, boolean), private.fee_billed_count(uuid, date, date) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.correct_project_fee(uuid, bigint, uuid, text, boolean), private.fee_billed_count(uuid, date, date) TO service_role';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.correct_project_fee(uuid, bigint, uuid, text, boolean), private.fee_billed_count(uuid, date, date) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
