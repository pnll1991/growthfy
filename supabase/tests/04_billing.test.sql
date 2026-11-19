-- Facturación y cobros: totales por disparador, numeración correlativa, emitir/anular, cobros idempotentes y sin pasar el saldo,
-- facturar un período del retainer una sola vez, re-facturar gastos, ajustes de fee y retainer_periods.
-- (La concurrencia real con dos conexiones está en tests/local/run.mjs.)
BEGIN;
\ir _setup.sql

SELECT t.as_m('a1');
UPDATE public.tenant_settings SET tax_condition = 'RI', cuit = '30712345671';
INSERT INTO public.fx_rate (currency, on_date, rate, source) VALUES ('USD', '2026-11-01', 1450, 'BNA');

SELECT t.as_m('a4');   -- finanzas: facturacion:*
-- ---------------------------------------------------------------- borrador y totales
INSERT INTO public.invoice (id, client_id, currency, tax_pct, status, number, total_cents)
VALUES (t.set_id('i1', gen_random_uuid()), t.id('c1'), 'ARS', 21, 'paid', 99, 1);
SELECT t.eq('se crea siempre como borrador sin número', t.val($$SELECT status || '/' || coalesce(number::text, '-') || '/' || total_cents FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), 'draft/-/0');
INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents, amount_cents) VALUES (t.id('i1'), 'Diseño', 2.5, 1000033, 1);
INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents) VALUES (t.id('i1'), 'Extra', 1, 50000);
-- 2,5 × 10.000,33 = 25.000,825 → 2.500.083 (redondeo); + 50.000 = 2.550.083; IVA 21 % = 535.517,43 → 535.517
SELECT t.eq('subtotal, IVA y total desde las líneas', t.val($$SELECT subtotal_cents || '/' || tax_cents || '/' || total_cents FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), '2550083/535517/3085600');
UPDATE public.invoice SET tax_pct = 0 WHERE id = t.id('i1');
SELECT t.eq('cambiar el IVA recalcula', t.val($$SELECT total_cents FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), '2550083');
UPDATE public.invoice SET total_cents = 1, paid_cents = 999 WHERE id = t.id('i1');
SELECT t.eq('los totales y lo cobrado no se escriben a mano', t.val($$SELECT total_cents || '/' || paid_cents FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), '2550083/0');
SELECT t.fails($$UPDATE public.invoice SET status = 'issued' WHERE id = '$$ || t.id('i1') || $$'$$, 'cambian solo al emitirla', 'el estado no se cambia a mano');
SELECT t.fails($$UPDATE public.invoice SET number = 7 WHERE id = '$$ || t.id('i1') || $$'$$, 'cambian solo al emitirla', 'el número no se cambia a mano');

-- ---------------------------------------------------------------- emitir
INSERT INTO public.invoice (id, client_id, currency) VALUES (t.set_id('i_empty', gen_random_uuid()), t.id('c1'), 'ARS');
SELECT t.fails($$SELECT public.issue_invoice('$$ || t.id('i_empty') || $$')$$, 'no tiene líneas', 'no se emite una factura sin líneas');
SELECT t.eq('primera emitida: N° 1', (public.issue_invoice(t.id('i1'))).number, 1);
SELECT t.eq('fecha de hoy, vence a 15 días, cambio 1 (moneda base)',
    t.val($$SELECT issue_date || '/' || due_date || '/' || fx_rate::numeric(10,2) FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), '2026-11-12/2026-11-27/1.00');
SELECT t.fails($$SELECT public.issue_invoice('$$ || t.id('i1') || $$')$$, 'ya está emitida \(N° 1\)', 'no se emite dos veces');
INSERT INTO public.invoice (id, client_id, currency, tax_pct, issue_date) VALUES (t.set_id('i_usd', gen_random_uuid()), t.id('c1'), 'USD', 0, '2026-11-05');
INSERT INTO public.invoice_line (invoice_id, description, unit_cents) VALUES (t.id('i_usd'), 'Fee USD', 120000);
SELECT t.eq('segunda emitida: N° 2', (public.issue_invoice(t.id('i_usd'))).number, 2);
SELECT t.eq('tipo de cambio de la fecha de emisión', t.val($$SELECT fx_rate::numeric(10,2) || '/' || due_date FROM public.invoice WHERE id = '$$ || t.id('i_usd') || $$'$$), '1450.00/2026-11-20');
INSERT INTO public.invoice (id, client_id, currency, tax_pct) VALUES (t.set_id('i_eur', gen_random_uuid()), t.id('c1'), 'EUR', 0);
INSERT INTO public.invoice_line (invoice_id, description, unit_cents) VALUES (t.id('i_eur'), 'Fee EUR', 1000);
SELECT t.fails($$SELECT public.issue_invoice('$$ || t.id('i_eur') || $$')$$, 'Falta el tipo de cambio de EUR al 12/11/2026', 'sin cotización no emite');
UPDATE public.invoice SET fx_rate = 1600 WHERE id = t.id('i_eur');
SELECT t.eq('con el cambio cargado a mano sí emite: N° 3 (sin huecos)', (public.issue_invoice(t.id('i_eur'))).number, 3);
SELECT t.eq('números únicos y correlativos', t.val('SELECT string_agg(number::text, '','' ORDER BY number) FROM public.invoice WHERE number IS NOT NULL'), '1,2,3');

-- emitida: líneas y datos fijos; fiscales, notas y vencimiento editables
SELECT t.fails($$INSERT INTO public.invoice_line (invoice_id, description, unit_cents) VALUES ('$$ || t.id('i1') || $$', 'x', 1)$$, 'sus líneas no se pueden cambiar', 'no se agregan líneas a una emitida');
SELECT t.fails($$UPDATE public.invoice_line SET unit_cents = 1 WHERE invoice_id = '$$ || t.id('i1') || $$'$$, 'sus líneas no se pueden cambiar', 'no se cambian líneas de una emitida');
SELECT t.fails($$UPDATE public.invoice SET currency = 'USD' WHERE id = '$$ || t.id('i1') || $$'$$, 'solo se pueden cambiar los datos fiscales', 'no se cambia la moneda de una emitida');
UPDATE public.invoice SET fiscal_type = 'A', fiscal_number = '0003-00001234', cae = '74123456789012', notes = 'Enviada por mail' WHERE id = t.id('i1');
SELECT t.eq('datos fiscales editables en una emitida', t.val($$SELECT fiscal_number FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), '0003-00001234');
SELECT t.fails($$DELETE FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$, 'Solo se pueden borrar borradores', 'una emitida no se borra');
DELETE FROM public.invoice WHERE id = t.id('i_empty');
SELECT t.eq('un borrador sí se borra', t.cnt($$SELECT 1 FROM public.invoice WHERE id = '$$ || t.id('i_empty') || $$'$$), 0);

-- ---------------------------------------------------------------- cobros
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i1') || $$', '2026-11-12', 100, NULL, 'transfer', NULL, NULL, NULL)$$, 'Falta la clave de idempotencia', 'el cobro necesita clave');
SELECT t.set_id('pay1', (public.record_payment(t.id('i1'), '2026-11-12', 1000000, NULL, 'transfer', 'TRF 123', NULL, t.u(9001))).id);
SELECT t.eq('cobro parcial: sigue emitida con saldo', t.val($$SELECT status || '/' || paid_cents || '/' || coalesce(paid_at::text, '-') FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), 'issued/1000000/-');
SELECT t.eq('repetir la misma clave devuelve el mismo cobro', (public.record_payment(t.id('i1'), '2026-11-12', 1000000, NULL, 'transfer', 'TRF 123', NULL, t.u(9001))).id, t.id('pay1'));
SELECT t.eq('y no duplica', t.cnt($$SELECT 1 FROM public.payment WHERE invoice_id = '$$ || t.id('i1') || $$'$$), 1);
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i_usd') || $$', NULL, 100, NULL, 'cash', NULL, NULL, '$$ || t.u(9001) || $$')$$, 'ya se usó para otro cobro', 'misma clave en otra factura');
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i1') || $$', NULL, 1550084, NULL, 'cash', NULL, NULL, gen_random_uuid())$$, 'supera el saldo de la factura \(saldo: 15\.500,83 ARS\)', 'no se cobra más que el saldo');
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i1') || $$', NULL, 0, NULL, 'cash', NULL, NULL, gen_random_uuid())$$, 'mayor a cero', 'cobro de cero');
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i1') || $$', NULL, 10, NULL, 'bitcoin', NULL, NULL, gen_random_uuid())$$, 'Medio de cobro inválido', 'medio de cobro desconocido');
SELECT t.fails($$INSERT INTO public.payment (invoice_id, amount_cents) VALUES ('$$ || t.id('i1') || $$', 99999999)$$, 'supera el saldo', 'tampoco con INSERT directo');
SELECT t.fails($$UPDATE public.payment SET amount_cents = 1$$, 'permission denied|no se editan', 'los cobros no se editan');
SELECT t.set_id('pay2', (public.record_payment(t.id('i1'), '2026-11-13', 1550083, NULL, 'mercadopago', NULL, 'saldo', t.u(9002))).id);
SELECT t.eq('cobrada completa: paid con paid_at', t.val($$SELECT status || '/' || paid_cents || '/' || (paid_at IS NOT NULL) FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), 'paid/2550083/true');
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i1') || $$', NULL, 1, NULL, 'cash', NULL, NULL, gen_random_uuid())$$, 'ya está cobrada', 'no se cobra una factura pagada');
SELECT t.eq('el cobro hereda la moneda y el cambio de la factura', t.val($$SELECT currency || '/' || fx_rate::numeric(10,2) FROM public.payment WHERE id = '$$ || t.id('pay2') || $$'$$), 'ARS/1.00');
SELECT t.fails($$SELECT public.void_invoice('$$ || t.id('i1') || $$', 'cliente se arrepintió')$$, 'tiene cobros', 'no se anula con cobros');
SELECT public.delete_payment(t.id('pay2'));
SELECT t.eq('borrar un cobro la vuelve a emitida', t.val($$SELECT status || '/' || paid_cents || '/' || coalesce(paid_at::text, '-') FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), 'issued/1000000/-');
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i_usd') || $$', '2026-11-12', 1000, 0, 'cash', NULL, NULL, gen_random_uuid())$$, 'tipo de cambio tiene que ser mayor a cero', 'tipo de cambio inválido');
SELECT t.eq('cobro en USD con cambio del día', (public.record_payment(t.id('i_usd'), '2026-11-12', 20000, NULL, 'transfer', NULL, NULL, gen_random_uuid())).fx_rate::numeric(10,2), 1450.00::numeric(10,2));
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i1') || $$', NULL, 1, NULL, 'cash', NULL, NULL, gen_random_uuid())$$, 'No tenés permiso para registrar cobros', 'account no registra cobros');
SELECT t.fails($$SELECT public.delete_payment('$$ || t.id('pay1') || $$')$$, 'No tenés permiso para borrar cobros', 'account no borra cobros');

-- ---------------------------------------------------------------- anular
SELECT t.as_m('a4');
SELECT public.delete_payment(t.id('pay1'));
SELECT t.fails($$SELECT public.void_invoice('$$ || t.id('i1') || $$', '')$$, 'motivo', 'anular pide motivo');
SELECT t.eq('anulada con el motivo en las notas', (public.void_invoice(t.id('i1'), 'Error en el importe')).notes, E'Enviada por mail\nAnulada: Error en el importe');
SELECT t.fails($$SELECT public.void_invoice('$$ || t.id('i1') || $$', 'otra vez')$$, 'ya está anulada', 'no se anula dos veces');
SELECT t.fails($$SELECT public.record_payment('$$ || t.id('i1') || $$', NULL, 1, NULL, 'cash', NULL, NULL, gen_random_uuid())$$, 'Solo se registran cobros de facturas emitidas', 'no se cobra una anulada');
INSERT INTO public.invoice (id, client_id) VALUES (t.set_id('i_draft', gen_random_uuid()), t.id('c1'));
SELECT t.fails($$SELECT public.void_invoice('$$ || t.id('i_draft') || $$', 'no va')$$, 'Un borrador no se anula', 'un borrador no se anula');

-- ---------------------------------------------------------------- facturar un período del retainer
SELECT t.set_id('f_oct', public.invoice_from_period(t.id('p1'), '2026-10-15'));
SELECT t.eq('borrador del fee de octubre: tipo A con 21 % (agencia RI → cliente RI)',
    t.val($$SELECT i.status || '/' || i.fiscal_type || '/' || i.tax_pct::int || '/' || l.kind || '/' || l.period || '/' || l.amount_cents || '/' || l.description
            FROM public.invoice i JOIN public.invoice_line l ON l.invoice_id = i.id WHERE i.id = '$$ || t.id('f_oct') || $$'$$),
    'draft/A/21/fee/2026-10-01/10000000/Fee de octubre 2026 · Retainer Uno');
SELECT t.fails($$SELECT public.invoice_from_period('$$ || t.id('p1') || $$', '2026-10-01')$$, 'El fee de octubre 2026 de «Retainer Uno» ya está en un borrador', 'el mismo período no se factura dos veces (borrador)');
SELECT t.fails($$INSERT INTO public.invoice_line (invoice_id, description, unit_cents, kind, project_id, period) VALUES ('$$ || t.id('i_draft') || $$', 'fee', 1, 'fee', '$$ || t.id('p1') || $$', '2026-10-01')$$,
               'ya está en un borrador', 'ni agregando la línea a mano en otra factura');
SELECT public.issue_invoice(t.id('f_oct'));
SELECT t.fails($$SELECT public.invoice_from_period('$$ || t.id('p1') || $$', '2026-10-01')$$, 'ya está facturado \(factura N° 4\)', 'el período facturado no se repite (emitida)');
SELECT public.void_invoice(t.id('f_oct'), 'Se refactura');
SELECT t.ok(public.invoice_from_period(t.id('p1'), '2026-10-01') IS NOT NULL, 'anular libera el período: se puede volver a facturar');
SELECT t.fails($$SELECT public.invoice_from_period('$$ || t.id('p1') || $$', '2026-08-01')$$, 'no corre en agosto 2026', 'mes antes del inicio del retainer');
SELECT t.fails($$SELECT public.invoice_from_period('$$ || t.id('p_internal_A') || $$', '2026-11-01')$$, 'Solo los retainers', 'un proyecto puntual no se factura por mes');
SELECT t.as_m('a3');
SELECT t.fails($$SELECT public.invoice_from_period('$$ || t.id('p1') || $$', '2026-11-01')$$, 'No tenés permiso para crear facturas', 'especialista no factura');

-- ---------------------------------------------------------------- gastos re-facturables
SELECT t.as_m('a4');
INSERT INTO public.expense (id, client_id, project_id, kind, description, supplier, date, amount_cents, currency, pass_through, rebillable)
VALUES (t.set_id('x_ads', gen_random_uuid()), t.id('c1'), t.id('p1'), 'ad_spend', 'Pauta Meta noviembre', 'Meta', '2026-11-05', 30000000, 'ARS', true, true),
       (t.set_id('x_usd', gen_random_uuid()), t.id('c1'), NULL, 'tool', 'Licencia en USD', NULL, '2026-11-05', 5000, 'USD', false, true),
       (t.set_id('x_no', gen_random_uuid()), t.id('c1'), NULL, 'tool', 'No re-facturable', NULL, '2026-11-05', 7000, 'ARS', false, false);
SELECT t.eq('el gasto toma el cliente de su proyecto', t.val($$SELECT client_id FROM public.expense WHERE id = '$$ || t.id('x_ads') || $$'$$), t.id('c1')::text);
SELECT t.set_id('f_nov', public.invoice_from_period(t.id('p1'), '2026-11-01', true));
SELECT t.eq('el borrador suma el gasto re-facturable en la misma moneda (no el de USD ni el no re-facturable)',
    t.val($$SELECT count(*) || '/' || sum(amount_cents) FROM public.invoice_line WHERE invoice_id = '$$ || t.id('f_nov') || $$'$$), '2/40000000');
SELECT t.eq('el gasto queda marcado con la factura', t.val($$SELECT invoice_id FROM public.expense WHERE id = '$$ || t.id('x_ads') || $$'$$), t.id('f_nov')::text);
SELECT t.fails($$UPDATE public.expense SET amount_cents = 1 WHERE id = '$$ || t.id('x_ads') || $$'$$, 'ya se re-facturó', 'un gasto re-facturado no se edita');
SELECT t.fails($$INSERT INTO public.invoice_line (invoice_id, description, unit_cents, kind, expense_id) VALUES ('$$ || t.id('i_draft') || $$', 'pauta', 1, 'expense', '$$ || t.id('x_ads') || $$')$$,
               'ya está en otra factura', 'un gasto va en una sola factura');
SELECT t.fails($$UPDATE public.expense SET invoice_id = '$$ || t.id('i_draft') || $$' WHERE id = '$$ || t.id('x_usd') || $$'$$, 'agregándolo a una factura', 'invoice_id del gasto no se escribe a mano');
DELETE FROM public.invoice_line WHERE invoice_id = t.id('f_nov') AND kind = 'expense';
SELECT t.ok(t.val($$SELECT invoice_id IS NULL FROM public.expense WHERE id = '$$ || t.id('x_ads') || $$'$$)::boolean, 'quitar la línea libera el gasto');
SELECT t.eq('y el total baja', t.val($$SELECT subtotal_cents FROM public.invoice WHERE id = '$$ || t.id('f_nov') || $$'$$), '10000000');

-- ---------------------------------------------------------------- ajustes de fee
SELECT t.as_m('a2');   -- proyectos:manage
UPDATE public.project SET adjust_index = 'ipc', adjust_every_months = 3, next_adjust_on = '2026-12-01' WHERE id = t.id('p1');
SELECT public.apply_fee_adjustment(t.id('p1'), '2026-12-10', 11500000, 'ajuste IPC');
SELECT t.eq('ajuste futuro: fila en project_fee desde el día 1', t.val($$SELECT effective_on || '/' || fee_cents || '/' || reason FROM public.project_fee WHERE project_id = '$$ || t.id('p1') || $$' ORDER BY effective_on DESC LIMIT 1$$), '2026-12-01/11500000/ajuste IPC');
SELECT t.eq('fee vigente hoy sin cambios y próximo ajuste corrido 3 meses', t.val($$SELECT (SELECT m.fee_cents FROM public.project_money(ARRAY[p.id]) m) || '/' || next_adjust_on FROM public.project p WHERE id = '$$ || t.id('p1') || $$'$$), '10000000/2027-03-01');
SELECT public.apply_fee_adjustment(t.id('p1'), '2026-11-01', 10800000, 'renegociación');
SELECT t.eq('ajuste desde este mes: cambia el fee vigente', t.val($$SELECT (SELECT m.fee_cents FROM public.project_money(ARRAY[p.id]) m) FROM public.project p WHERE id = '$$ || t.id('p1') || $$'$$), '10800000');
SELECT t.eq('historial: alta, noviembre y diciembre', t.val($$SELECT string_agg(effective_on || '=' || fee_cents, ',' ORDER BY effective_on) FROM public.project_fee WHERE project_id = '$$ || t.id('p1') || $$'$$),
    '2026-09-01=10000000,2026-11-01=10800000,2026-12-01=11500000');
SELECT t.fails($$SELECT public.apply_fee_adjustment('$$ || t.id('p1') || $$', '2026-07-01', 1, 'x')$$, 'anterior al inicio', 'ajuste antes del inicio');
SELECT t.fails($$SELECT public.apply_fee_adjustment('$$ || t.id('p_internal_A') || $$', '2026-12-01', 1, 'x')$$, 'Solo los retainers', 'ajuste de un puntual');
SELECT t.fails($$SELECT public.apply_fee_adjustment('$$ || t.id('p1') || $$', '2026-12-01', -1, 'x')$$, 'importe de 0 o más', 'fee negativo');
SELECT t.as_m('a4');
SELECT t.fails($$SELECT public.apply_fee_adjustment('$$ || t.id('p1') || $$', '2026-12-01', 1, 'x')$$, 'No tenés permiso para ajustar fees', 'finanzas no ajusta fees');
SELECT t.set_id('f_dec', public.invoice_from_period(t.id('p1'), '2026-12-01'));
SELECT t.eq('la factura de diciembre usa el fee vigente de diciembre', t.val($$SELECT subtotal_cents FROM public.invoice WHERE id = '$$ || t.id('f_dec') || $$'$$), '11500000');

-- ---------------------------------------------------------------- retainer_periods
SELECT t.as_m('a1');
UPDATE public.project SET rollover = 'next_month' WHERE id = t.id('p1');
INSERT INTO public.time_entry (member_id, project_id, date, minutes) VALUES
    (t.id('a3'), t.id('p1'), '2026-10-06', 600), (t.id('a6'), t.id('p1'), '2026-10-07', 300),
    (t.id('a3'), t.id('p1'), '2026-11-03', 400), (t.id('a6'), t.id('p1'), '2026-11-04', 300);
SELECT t.as_m('a3');   -- especialista: proyectos:view; ve solo sus horas pero el consumo cuenta las de todos
SELECT t.eq('retainer_periods: un mes por fila', t.cnt($$SELECT * FROM public.retainer_periods('$$ || t.id('p1') || $$', '2026-09-01', '2026-12-01')$$), 4);
SELECT t.eq('noviembre: rollover de octubre (1200 − 900), usadas de todo el equipo, fee y factura',
    t.val($$SELECT r ->> 'included' || '/' || (r ->> 'rollover_in') || '/' || (r ->> 'available') || '/' || (r ->> 'used') || '/' || (r ->> 'fee_cents') || '/' || (r ->> 'pace') || '/' || (r ->> 'invoice_id')
            FROM public.retainer_periods('$$ || t.id('p1') || $$', '2026-11-01', '2026-11-30') r$$),
    '1200/300/1500/700/10800000/ok/' || t.id('f_nov'));
SELECT t.eq('octubre: facturado por la factura nueva (la anulada no cuenta)',
    t.val($$SELECT (r ->> 'invoice_id') IS NOT NULL AND (r ->> 'invoice_id') <> '$$ || t.id('f_oct') || $$' FROM public.retainer_periods('$$ || t.id('p1') || $$', '2026-10-01', '2026-10-01') r$$), 'true');

ROLLBACK;
