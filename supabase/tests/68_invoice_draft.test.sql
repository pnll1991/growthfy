-- Guardado del editor de facturas con dos agencias y los permisos reales.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.head(p_note text) RETURNS jsonb LANGUAGE sql AS $$
    SELECT jsonb_build_object('client_id', t.id('c1'), 'currency', 'ARS', 'tax_pct', 21, 'fiscal_type', 'A',
        'notes', p_note, 'status', 'paid', 'tenant_id', t.id('B'), 'total_cents', 1)
$$;
CREATE FUNCTION t.detail() RETURNS jsonb LANGUAGE sql AS $$
    SELECT jsonb_build_array(
        jsonb_build_object('description', 'Noviembre', 'quantity', 1, 'unit_cents', 10000, 'kind', 'fee',
                           'project_id', t.id('p1'), 'period', '2026-11-01'),
        jsonb_build_object('description', 'Diseño', 'quantity', 1, 'unit_cents', 4000, 'kind', 'expense',
                           'expense_id', t.id('x'), 'amount_cents', 1))
$$;
CREATE FUNCTION t.line_ids() RETURNS uuid[] LANGUAGE sql AS $$
    SELECT ARRAY(SELECT id FROM public.invoice_line WHERE invoice_id = t.id('draft') ORDER BY id DESC)
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated;

SELECT t.as_m('a4');
INSERT INTO public.expense (id, client_id, description, amount_cents, currency, rebillable)
VALUES (t.set_id('x', gen_random_uuid()), t.id('c1'), 'Diseño', 4000, 'ARS', true);
SELECT t.set_id('draft', public.save_invoice_draft(NULL, t.head('Original'), t.detail(), '{}'));
SELECT t.eq('el servidor decide estado, agencia y totales', (SELECT status || '/' || subtotal_cents || '/' || total_cents
    FROM public.invoice WHERE tenant_id = t.id('A') AND id = t.id('draft')), 'draft/14000/16940');
SELECT t.eq('el gasto queda vinculado', (SELECT invoice_id FROM public.expense WHERE id = t.id('x')), t.id('draft'));
SELECT t.eq('las posiciones se asignan según el orden del editor', (SELECT string_agg(line_no || '/' || description, ',' ORDER BY line_no)
    FROM public.invoice_line WHERE invoice_id = t.id('draft')), '1/Noviembre,2/Diseño');
SELECT t.set_id('line', (SELECT id FROM public.invoice_line WHERE expense_id = t.id('x')));
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Parcial'), '[]', '{}')$$,
    'detalle cambió', 'una lectura incompleta no borra las líneas');
-- El error ocurre al insertar el nuevo detalle, después de modificar cabecera y borrar las líneas previas.
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Falló'), t.detail() ||
    '[{"description":"Inválida","quantity":0,"unit_cents":5,"kind":"other"}]', t.line_ids())$$,
    'invoice_line_quantity_check', 'falla la última línea');
SELECT t.eq('se restauran cabecera y total', (SELECT notes || '/' || total_cents FROM public.invoice WHERE id = t.id('draft')), 'Original/16940');
SELECT t.eq('se conserva la línea original', (SELECT id FROM public.invoice_line WHERE expense_id = t.id('x')), t.id('line'));
SELECT t.eq('el gasto sigue vinculado', (SELECT invoice_id FROM public.expense WHERE id = t.id('x')), t.id('draft'));
SELECT t.fails($$SELECT public.invoice_from_period(t.id('p1'), '2026-11-01')$$, 'ya está en un borrador', 'el período sigue reservado');
SELECT t.fails($$SELECT public.save_invoice_draft(NULL, t.head('Duplicado'), t.detail() - 0, '{}')$$,
    'otra factura', 'el gasto no se vuelve a facturar');
SELECT t.eq('el alta fallida no deja otro borrador', (SELECT count(*) FROM public.invoice), 1);
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Repetido'), t.detail() || (t.detail() -> 1), t.line_ids())$$,
    'Revisá los gastos', 'un gasto no puede repetirse en la misma factura');
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Cambio') || '{"currency":"USD"}', t.detail(), t.line_ids())$$,
    'Revisá los gastos', 'el gasto conserva su moneda');
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Detalle ausente'), NULL, t.line_ids())$$,
    'Falta la cabecera o el detalle', 'un detalle ausente no se interpreta como vacío');

SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Sin permiso'), '[]', '{}')$$,
    'No tenés permiso', 'ver facturas no permite escribirlas');
SELECT t.as_m('b1');
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Otra agencia'), '[]', '{}')$$,
    'no está disponible', 'otra agencia no puede editar el borrador');

SELECT t.as_m('a4');
SELECT t.eq('editar conserva el id', public.save_invoice_draft(t.id('draft'), t.head('Nuevo'), t.detail() - 1, t.line_ids()), t.id('draft'));
SELECT t.eq('quitar el gasto lo libera', (SELECT invoice_id FROM public.expense WHERE id = t.id('x')), NULL::uuid);
SELECT t.eq('editar recalcula el total', (SELECT total_cents FROM public.invoice WHERE id = t.id('draft')), 12100);
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Viejo'), '[]', ARRAY[t.id('line')])$$,
    'detalle cambió', 'el mismo número de líneas con otros ids también indica una edición vieja');
SELECT public.save_invoice_draft(t.id('draft'), t.head('Vinculado'), t.detail(), t.line_ids());
DELETE FROM public.invoice WHERE id = t.id('draft') AND status = 'draft';
SELECT t.eq('borrar el borrador libera el gasto', (SELECT invoice_id FROM public.expense WHERE id = t.id('x')), NULL::uuid);
SELECT t.eq('borrar el borrador elimina sus líneas', cardinality(t.line_ids()), 0);

SELECT t.set_id('draft', public.save_invoice_draft(NULL, t.head('Sin cotización') || '{"currency":"EUR"}', t.detail() - 1, '{}'));
SELECT t.fails($$SELECT public.issue_invoice(t.id('draft'))$$, 'Falta el tipo de cambio', 'el editor no inventa una cotización de uno');
SELECT public.save_invoice_draft(t.id('draft'), t.head('Final'), t.detail() - 1, t.line_ids());
SELECT public.issue_invoice(t.id('draft'));
SELECT t.fails($$SELECT public.save_invoice_draft(t.id('draft'), t.head('Tarde'), '[]', t.line_ids())$$,
    'no está disponible', 'una factura ya emitida no se reemplaza');
ROLLBACK;
