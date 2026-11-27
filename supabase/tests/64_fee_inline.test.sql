-- Fee y moneda desde Datos (20261222000200_fee_inline): el UPDATE de la ficha (el que manda «Guardar» por PostgREST) corrige el tramo vigente
-- de un mensual sin crear un ajuste y lo registra; cambiar la moneda, el fee o el precio pide proyectos:manage (RLS) y proyectos:fees, con el
-- proyecto sin archivar; las facturas ya hechas no cambian de moneda ni de importe. Los recálculos de apply_fee_adjustment y
-- correct_project_fee no cuentan como edición. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql
CREATE FUNCTION t.fee(p uuid) RETURNS text LANGUAGE sql AS $$ SELECT (SELECT m.fee_cents FROM public.project_money(ARRAY[p]) m)::text $$;
CREATE FUNCTION t.tramos(p uuid) RETURNS text LANGUAGE sql AS $$
    SELECT string_agg(effective_on || '=' || fee_cents || '/' || reason, ',' ORDER BY effective_on) FROM public.project_fee WHERE project_id = p $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated;

-- p1: retainer ARS de 100.000 desde septiembre (tramo «alta»); septiembre ya facturado.
SELECT t.as_m('a1');   -- dueño
SELECT t.set_id('f_sep', public.invoice_from_period(t.id('p1'), '2026-09-01'));

-- ================================================================= vista previa: facturas y moneda
SELECT t.eq('vista previa: un mes facturado, una factura, moneda ARS',
    (SELECT (r ->> 'billed') || '|' || (r ->> 'invoices') || '|' || (r ->> 'currency') FROM public.correct_project_fee(t.id('p1'), 1, NULL, NULL, true) r), '1|1|ARS');

-- ================================================================= mensual: fee y moneda con un solo UPDATE (como Guardar)
UPDATE public.project SET name = 'Social + Ads', currency = 'USD', fee_cents = 150000 WHERE id = t.id('p1');
SELECT t.eq('la moneda cambia', t.val($$SELECT currency FROM public.project WHERE id = '$$ || t.id('p1') || $$'$$), 'USD');
SELECT t.eq('el tramo vigente (alta) toma el fee nuevo, sin crear un ajuste', t.tramos(t.id('p1')), '2026-09-01=150000/alta');
SELECT t.eq('fee vigente', t.fee(t.id('p1')), '150000');
SELECT t.eq('queda registrado (quién, anterior y nuevo con su moneda, desde)',
    t.val($$SELECT old_cents || ' ' || old_currency || '>' || new_cents || ' ' || new_currency || '|' || effective_on || '|' || (member_id = '$$ || t.id('a1') || $$') FROM public.project_fee_correction WHERE project_id = '$$ || t.id('p1') || $$'$$),
    '10000000 ARS>150000 USD|2026-09-01|true');
SELECT t.eq('la factura de septiembre sigue en ARS y con su importe',
    t.val($$SELECT i.currency || '|' || l.unit_cents FROM public.invoice i JOIN public.invoice_line l ON l.invoice_id = i.id WHERE i.id = '$$ || t.id('f_sep') || $$'$$), 'ARS|10000000');
SELECT t.eq('retainer_periods: octubre con el fee nuevo', t.val($$SELECT r ->> 'fee_cents' FROM public.retainer_periods('$$ || t.id('p1') || $$', '2026-10-01', '2026-10-01') r$$), '150000');
SELECT t.set_id('f_oct', public.invoice_from_period(t.id('p1'), '2026-10-01'));
SELECT t.eq('lo que se factura después sale en USD con el fee nuevo',
    t.val($$SELECT i.currency || '|' || l.unit_cents FROM public.invoice i JOIN public.invoice_line l ON l.invoice_id = i.id WHERE i.id = '$$ || t.id('f_oct') || $$'$$), 'USD|150000');
UPDATE public.project SET name = 'Social + Ads (sin cambiar el fee)', fee_cents = 150000 WHERE id = t.id('p1');
SELECT t.eq('mandar el mismo fee no registra nada', t.cnt($$SELECT 1 FROM public.project_fee_correction WHERE project_id = '$$ || t.id('p1') || $$'$$), 1);

-- ================================================================= los recálculos no son ediciones
SELECT public.apply_fee_adjustment(t.id('p1'), '2026-12-01', 160000, 'ajuste');
SELECT t.eq('un ajuste suma su tramo y no corrige el vigente', t.tramos(t.id('p1')), '2026-09-01=150000/alta,2026-12-01=160000/ajuste');
SELECT t.eq('ni se registra como corrección', t.cnt($$SELECT 1 FROM public.project_fee_correction WHERE project_id = '$$ || t.id('p1') || $$'$$), 1);
SELECT public.correct_project_fee(t.id('p1'), 170000, (SELECT id FROM public.project_fee WHERE project_id = t.id('p1') AND effective_on = '2026-12-01'), 'era 170');
SELECT t.eq('corregir un tramo del historial no toca el vigente', t.tramos(t.id('p1')), '2026-09-01=150000/alta,2026-12-01=170000/ajuste');
SELECT t.eq('fee vigente igual', t.fee(t.id('p1')), '150000');
UPDATE public.project SET fee_cents = 155000 WHERE id = t.id('p1');
SELECT t.eq('desde Datos se corrige el vigente (noviembre), no el de diciembre', t.tramos(t.id('p1')), '2026-09-01=155000/alta,2026-12-01=170000/ajuste');

-- Un mensual que todavía no empezó: se corrige el primer tramo.
INSERT INTO public.project (id, client_id, name, kind, currency, fee_cents, pricing, start_on)
VALUES (t.set_id('pn', gen_random_uuid()), t.id('c1'), 'Arranca en enero', 'retainer', 'ARS', 20000000, 'fixed', '2027-01-01');
UPDATE public.project SET fee_cents = 21000000, currency = 'EUR' WHERE id = t.id('pn');
SELECT t.eq('futuro: corrige el tramo de alta', t.tramos(t.id('pn')) || '|' || t.fee(t.id('pn')), '2027-01-01=21000000/alta|21000000');

-- ================================================================= puntual: precio y moneda
INSERT INTO public.project (id, client_id, name, kind, currency, fee_cents, pricing, start_on)
VALUES (t.set_id('pf', gen_random_uuid()), t.id('c1'), 'Landing', 'one_off', 'ARS', 50000000, 'fixed', '2026-10-01');
UPDATE public.project SET currency = 'USD', fee_cents = 500000 WHERE id = t.id('pf');
SELECT t.eq('puntual: precio y moneda', t.fee(t.id('pf')) || '|' || t.val($$SELECT currency FROM public.project WHERE id = '$$ || t.id('pf') || $$'$$), '500000|USD');
SELECT t.eq('registrado con la moneda', t.val($$SELECT old_cents || ' ' || old_currency || '>' || new_cents || ' ' || new_currency FROM public.project_fee_correction WHERE project_id = '$$ || t.id('pf') || $$'$$), '50000000 ARS>500000 USD');

-- ================================================================= permisos (validados en la base)
SELECT t.as_m('a2');   -- account: proyectos:* (incluye fees)
UPDATE public.project SET currency = 'ARS' WHERE id = t.id('pf');
SELECT t.eq('account cambia la moneda', t.val($$SELECT currency FROM public.project WHERE id = '$$ || t.id('pf') || $$'$$), 'ARS');
SELECT t.eq('un cambio de moneda solo también queda registrado',
    t.val($$SELECT field || '|' || old_currency || '>' || new_currency || '|' || coalesce(old_cents::text, '-') FROM public.project_fee_correction WHERE project_id = '$$ || t.id('pf') || $$' ORDER BY created_at DESC LIMIT 1$$), 'currency|USD>ARS|-');
SELECT t.as_m('a3');   -- especialista: proyectos:view y fees, sin manage → RLS: 0 filas
UPDATE public.project SET currency = 'BRL', fee_cents = 1 WHERE id = t.id('pf');
SELECT t.as_m('a1');
SELECT t.eq('especialista no cambia nada', t.val($$SELECT currency FROM public.project WHERE id = '$$ || t.id('pf') || $$'$$) || '|' || t.fee(t.id('pf')), 'ARS|500000');
UPDATE public.member SET denies = ARRAY['proyectos:fees'] WHERE id = t.id('a2');
SELECT t.as_m('a2');   -- proyectos:manage sin proyectos:fees
SELECT t.fails($$UPDATE public.project SET currency = 'BRL' WHERE id = '$$ || t.id('pf') || $$'$$, 'cambiar la moneda', 'sin proyectos:fees no cambia la moneda');
SELECT t.fails($$UPDATE public.project SET fee_cents = 1 WHERE id = '$$ || t.id('pf') || $$'$$, 'ver ni corregir fees', 'ni el precio de un puntual');
SELECT t.fails($$UPDATE public.project SET fee_cents = 1 WHERE id = '$$ || t.id('p1') || $$'$$, 'ver ni corregir fees', 'ni el fee de un mensual');
UPDATE public.project SET name = 'Landing (renombrada)' WHERE id = t.id('pf');
SELECT t.eq('pero edita lo demás', t.val($$SELECT name FROM public.project WHERE id = '$$ || t.id('pf') || $$'$$), 'Landing (renombrada)');
SELECT t.as_m('b1');   -- otra agencia: RLS
UPDATE public.project SET currency = 'BRL' WHERE id = t.id('pf');
SELECT t.as_m('a1');
SELECT t.eq('otra agencia no cambia nada', t.val($$SELECT currency FROM public.project WHERE id = '$$ || t.id('pf') || $$'$$), 'ARS');
UPDATE public.project SET archived_at = now() WHERE id = t.id('pf');
SELECT t.fails($$UPDATE public.project SET currency = 'USD' WHERE id = '$$ || t.id('pf') || $$'$$, 'archivado', 'archivado: no cambia la moneda');
UPDATE public.project SET archived_at = NULL, currency = 'USD' WHERE id = t.id('pf');
SELECT t.eq('al restaurarlo en el mismo guardado, sí', t.val($$SELECT currency FROM public.project WHERE id = '$$ || t.id('pf') || $$'$$), 'USD');

ROLLBACK;
