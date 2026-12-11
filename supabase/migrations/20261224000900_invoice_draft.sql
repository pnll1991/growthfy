-- Un guardado del editor incluye la cabecera, el detalle y los vínculos que
-- mantienen los triggers de invoice_line. Cualquier error revierte el conjunto.
BEGIN;

-- Las líneas de una transacción comparten created_at. Los borradores anteriores
-- conservan su orden de lectura hasta que se vuelvan a guardar en el editor.
ALTER TABLE public.invoice_line ADD COLUMN line_no integer CHECK (line_no > 0);

-- Dos facturas distintas pueden intentar tomar el mismo gasto. El UPDATE del
-- trigger invoice_line_aiud ya tiene el bloqueo de la fila y ve su último valor.
-- Se permite liberarlo (al quitar la línea, anular o borrar el borrador).
CREATE FUNCTION private.expense_invoice_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF OLD.invoice_id IS NOT NULL AND NEW.invoice_id IS NOT NULL AND OLD.invoice_id <> NEW.invoice_id THEN
        RAISE EXCEPTION 'El gasto ya está en otra factura.' USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.expense_invoice_guard() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER c_expense_invoice_guard BEFORE UPDATE OF invoice_id ON public.expense
    FOR EACH ROW EXECUTE FUNCTION private.expense_invoice_guard();

CREATE FUNCTION public.save_invoice_draft(p_invoice_id uuid, p_header jsonb, p_lines jsonb, p_expected_line_ids uuid[])
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('facturacion:manage', 'No tenés permiso para facturar.');
    v_id uuid := p_invoice_id;
    h record;
BEGIN
    IF jsonb_typeof(p_header) IS DISTINCT FROM 'object' OR jsonb_typeof(p_lines) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Falta la cabecera o el detalle del borrador.' USING ERRCODE = '22023';
    END IF;
    -- Solo los campos editables. Los importes, el estado y la agencia no vienen del formulario.
    SELECT * INTO h FROM jsonb_to_record(p_header) AS x(
        client_id uuid, billing_entity_id uuid, currency text, fiscal_type text, tax_pct numeric,
        issue_date date, due_date date, notes text, fiscal_number text, cae text);
    IF v_id IS NULL THEN
        INSERT INTO public.invoice (tenant_id, client_id, billing_entity_id, currency, fiscal_type, tax_pct,
                                    issue_date, due_date, notes, fiscal_number, cae)
        VALUES (v_tenant, h.client_id, h.billing_entity_id, h.currency, h.fiscal_type, h.tax_pct,
                h.issue_date, h.due_date, h.notes, h.fiscal_number, h.cae)
        RETURNING id INTO v_id;
    ELSE
        PERFORM 1 FROM public.invoice WHERE id = v_id AND tenant_id = v_tenant AND status = 'draft' FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'El borrador ya no está disponible. Actualizá Facturación.' USING ERRCODE = 'P0002';
        END IF;
        -- Cada reemplazo genera nuevos ids. Una pestaña vieja o una lectura
        -- parcial no debe borrar líneas que la persona nunca vio.
        IF p_expected_line_ids IS NULL OR
           ARRAY(SELECT id FROM public.invoice_line WHERE invoice_id = v_id ORDER BY id)
           IS DISTINCT FROM ARRAY(SELECT unnest(p_expected_line_ids) ORDER BY 1) THEN
            RAISE EXCEPTION 'El detalle cambió o se cargó incompleto. Actualizá Facturación y volvé a abrir el borrador.' USING ERRCODE = '23514';
        END IF;
        UPDATE public.invoice SET client_id = h.client_id, billing_entity_id = h.billing_entity_id,
            fx_rate = CASE WHEN currency = h.currency THEN fx_rate END, currency = h.currency,
            fiscal_type = h.fiscal_type, tax_pct = h.tax_pct, issue_date = h.issue_date, due_date = h.due_date,
            notes = h.notes, fiscal_number = h.fiscal_number, cae = h.cae
        WHERE id = v_id AND tenant_id = v_tenant;
        DELETE FROM public.invoice_line WHERE invoice_id = v_id AND tenant_id = v_tenant;
    END IF;

    IF EXISTS (
        SELECT 1 FROM jsonb_to_recordset(p_lines) AS l(expense_id uuid, quantity numeric, unit_cents bigint, kind text)
        LEFT JOIN public.expense e ON e.id = l.expense_id AND e.tenant_id = v_tenant
        WHERE l.expense_id IS NOT NULL
        GROUP BY l.expense_id
        HAVING count(*) > 1 OR NOT bool_and(e.id IS NOT NULL AND e.rebillable AND e.client_id IS NOT DISTINCT FROM h.client_id
            AND e.currency = h.currency AND l.kind = 'expense' AND l.quantity = 1 AND l.unit_cents = e.amount_cents)
    ) THEN
        RAISE EXCEPTION 'Revisá los gastos. Cada uno debe corresponder al cliente, la moneda y el importe original y aparecer una sola vez.' USING ERRCODE = '23514';
    END IF;
    INSERT INTO public.invoice_line (tenant_id, invoice_id, description, quantity, unit_cents, project_id, period, expense_id, kind, line_no)
    SELECT v_tenant, v_id, l.description, l.quantity, l.unit_cents, l.project_id, l.period, l.expense_id, l.kind, x.n
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS x(item, n)
    CROSS JOIN LATERAL jsonb_to_record(x.item) AS l(description text, quantity numeric, unit_cents bigint, project_id uuid,
                                                    period date, expense_id uuid, kind text);
    RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION public.save_invoice_draft(uuid, jsonb, jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_invoice_draft(uuid, jsonb, jsonb, uuid[]) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
