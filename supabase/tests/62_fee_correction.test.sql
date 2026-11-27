-- Corregir el fee (20261221000100_fee_correction): correct_project_fee cambia el valor de un tramo (mensual) o el precio / tarifa (puntual)
-- sin crear un ajuste, no toca facturas ya hechas, recalcula el fee vigente y lo deja registrado en project_fee_correction (quién, cuándo,
-- anterior, nuevo, nota). apply_fee_adjustment ya no pisa un tramo existente. Pide proyectos:manage y proyectos:fees. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql
CREATE FUNCTION t.fee(p uuid) RETURNS text LANGUAGE sql AS $$ SELECT (SELECT m.fee_cents FROM public.project_money(ARRAY[p]) m)::text $$;
CREATE FUNCTION t.tramos(p uuid) RETURNS text LANGUAGE sql AS $$
    SELECT string_agg(effective_on || '=' || fee_cents || '/' || reason, ',' ORDER BY effective_on) FROM public.project_fee WHERE project_id = p $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated;

-- p1: retainer de 100.000 desde septiembre (tramo «alta»); septiembre ya facturado.
SELECT t.as_m('a1');
SELECT t.set_id('f_sep', public.invoice_from_period(t.id('p1'), '2026-09-01'));
SELECT t.set_id('fee_alta', (SELECT id FROM public.project_fee WHERE project_id = t.id('p1') AND reason = 'alta'));

-- ================================================================= vista previa
SELECT t.eq('vista previa: desde el inicio del tramo, sin fin, valor anterior y un mes ya facturado',
    (SELECT r ->> 'from' || '|' || coalesce(r ->> 'to', '-') || '|' || (r ->> 'old_cents') || '|' || (r ->> 'billed') || '|' || (r ->> 'field')
       FROM public.correct_project_fee(t.id('p1'), 12000000, NULL, NULL, true) r),
    '2026-09-01|-|10000000|1|fee_cents');
SELECT t.eq('la vista previa no cambia nada', t.fee(t.id('p1')), '10000000');
SELECT t.eq('ni registra', t.cnt('SELECT 1 FROM public.project_fee_correction'), 0);

-- ================================================================= corregir un mensual
SELECT public.correct_project_fee(t.id('p1'), 12000000, NULL, 'Se cargó 100.000 y era 120.000');
SELECT t.eq('el tramo de alta pasa a 120.000 (sigue siendo el alta: no es un ajuste)', t.tramos(t.id('p1')), '2026-09-01=12000000/alta');
SELECT t.eq('fee vigente recalculado', t.fee(t.id('p1')), '12000000');
SELECT t.eq('retainer_periods: octubre con el fee corregido', t.val($$SELECT r ->> 'fee_cents' FROM public.retainer_periods('$$ || t.id('p1') || $$', '2026-10-01', '2026-10-01') r$$), '12000000');
SELECT t.eq('la factura de septiembre no cambia', t.val($$SELECT unit_cents FROM public.invoice_line WHERE invoice_id = '$$ || t.id('f_sep') || $$'$$), '10000000');
SELECT t.set_id('f_oct', public.invoice_from_period(t.id('p1'), '2026-10-01'));
SELECT t.eq('octubre se factura con el corregido', t.val($$SELECT unit_cents FROM public.invoice_line WHERE invoice_id = '$$ || t.id('f_oct') || $$'$$), '12000000');
SELECT t.eq('registro: quién, tramo, desde, anterior, nuevo y nota',
    t.val($$SELECT (member_id = '$$ || t.id('a1') || $$') || '|' || (fee_id = '$$ || t.id('fee_alta') || $$') || '|' || effective_on || '|' || field || '|' || old_cents || '|' || new_cents || '|' || note
             FROM public.project_fee_correction WHERE project_id = '$$ || t.id('p1') || $$'$$),
    'true|true|2026-09-01|fee_cents|10000000|12000000|Se cargó 100.000 y era 120.000');
SELECT t.fails($$SELECT public.correct_project_fee('$$ || t.id('p1') || $$', 12000000)$$, 'igual al actual', 'mismo valor: no hay nada que corregir');
SELECT t.fails($$SELECT public.correct_project_fee('$$ || t.id('p1') || $$', -1)$$, 'importe de 0 o más', 'negativo');
SELECT t.fails($$SELECT public.correct_project_fee('$$ || t.id('p1') || $$', 1, '$$ || t.id('p1') || $$')$$, 'no es de este proyecto', 'tramo de otro lado');

-- ================================================================= ajustes: no pisan tramos; corregir un tramo puntual
SELECT t.fails($$SELECT public.apply_fee_adjustment('$$ || t.id('p1') || $$', '2026-09-01', 15000000, 'x')$$, 'Ya hay un fee desde 09/2026.*Corregir fee', 'un ajuste no pisa el tramo de alta');
SELECT public.apply_fee_adjustment(t.id('p1'), '2027-01-01', 13000000, 'ajuste IPC');
SELECT public.apply_fee_adjustment(t.id('p1'), '2026-12-01', 12500000, 'renegociación');   -- un mes sin tramo, aunque haya uno después
SELECT t.eq('tramos: alta, diciembre y enero', t.tramos(t.id('p1')), '2026-09-01=12000000/alta,2026-12-01=12500000/renegociación,2027-01-01=13000000/ajuste IPC');
SELECT t.eq('sin tramo elegido corrige el vigente (alta), que termina en noviembre',
    (SELECT r ->> 'from' || '|' || (r ->> 'to') FROM public.correct_project_fee(t.id('p1'), 1, NULL, NULL, true) r), '2026-09-01|2026-11-01');
SELECT public.correct_project_fee(t.id('p1'), 13500000, (SELECT id FROM public.project_fee WHERE project_id = t.id('p1') AND effective_on = '2027-01-01'));
SELECT t.eq('corregir el tramo de enero no toca los demás', t.tramos(t.id('p1')), '2026-09-01=12000000/alta,2026-12-01=12500000/renegociación,2027-01-01=13500000/ajuste IPC');
SELECT t.eq('ni el vigente de hoy', t.fee(t.id('p1')), '12000000');
SELECT t.eq('dos correcciones registradas (los ajustes no se registran como corrección)', t.cnt('SELECT 1 FROM public.project_fee_correction'), 2);

-- ================================================================= puntuales: precio y tarifa
INSERT INTO public.project (id, client_id, name, kind, currency, fee_cents, pricing, hourly_rate_cents, hours_budget_minutes, start_on)
VALUES (t.set_id('pf', gen_random_uuid()), t.id('c1'), 'Landing', 'one_off', 'ARS', 50000000, 'fixed', NULL, NULL, '2026-10-01'),
       (t.set_id('ph', gen_random_uuid()), t.id('c1'), 'Soporte', 'one_off', 'ARS', 0, 'hourly', 2000000, NULL, '2026-10-01');
SELECT t.eq('puntual: corrige el precio, para todo el proyecto',
    (SELECT r ->> 'field' || '|' || (r ->> 'from') || '|' || (r ->> 'old_cents') FROM public.correct_project_fee(t.id('pf'), 55000000, NULL, 'precio mal tipeado') r), 'fee_cents|2026-10-01|50000000');
SELECT t.eq('precio nuevo', t.fee(t.id('pf')), '55000000');
SELECT t.eq('por hora: corrige la tarifa', (SELECT r ->> 'field' FROM public.correct_project_fee(t.id('ph'), 2500000) r), 'hourly_rate_cents');
SELECT t.eq('tarifa nueva', t.val($$SELECT hourly_rate_cents FROM public.project_money(ARRAY['$$ || t.id('ph') || $$']::uuid[])$$), '2500000');
UPDATE public.project SET fee_cents = 56000000 WHERE id = t.id('pf');   -- desde Datos (la app): también queda registrado, sin nota
SELECT t.eq('registro del puntual: corrección y edición desde Datos',
    t.val($$SELECT string_agg(old_cents || '>' || new_cents || '/' || coalesce(note, '-'), ',' ORDER BY created_at) FROM public.project_fee_correction WHERE project_id = '$$ || t.id('pf') || $$'$$),
    '50000000>55000000/precio mal tipeado,55000000>56000000/-');

-- ================================================================= permisos
SELECT t.as_m('a2');   -- account: proyectos:* (manage incluye fees)
SELECT t.eq('account corrige', (SELECT r ->> 'new_cents' FROM public.correct_project_fee(t.id('pf'), 57000000) r), '57000000');
SELECT t.as_m('a3');   -- especialista: ve fees pero no gestiona
SELECT t.fails($$SELECT public.correct_project_fee('$$ || t.id('pf') || $$', 1)$$, 'No tenés permiso para corregir fees', 'especialista no corrige');
SELECT t.ok(t.cnt('SELECT 1 FROM public.project_fee_correction') >= 4, 'especialista (proyectos:fees) lee el registro');
SELECT t.fails($$INSERT INTO public.project_fee_correction (tenant_id, project_id, field) VALUES ('$$ || t.id('A') || $$', '$$ || t.id('pf') || $$', 'fee_cents')$$, 'permission denied', 'el registro no se escribe a mano');
SELECT t.as_m('a1');
UPDATE public.member SET denies = ARRAY['proyectos:fees'] WHERE id = t.id('a2');
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.correct_project_fee('$$ || t.id('pf') || $$', 1)$$, 'ver ni corregir fees', 'con proyectos:fees negado no corrige');
SELECT t.eq('ni lee el registro', t.cnt('SELECT 1 FROM public.project_fee_correction'), 0);
SELECT t.as_m('b1');
SELECT t.fails($$SELECT public.correct_project_fee('$$ || t.id('pf') || $$', 1)$$, 'no existe o no tenés acceso', 'otra agencia no corrige');
SELECT t.eq('ni ve el registro de otra agencia', t.cnt('SELECT 1 FROM public.project_fee_correction'), 0);
SELECT t.as_m('a1');
UPDATE public.project SET archived_at = now() WHERE id = t.id('pf');
SELECT t.fails($$SELECT public.correct_project_fee('$$ || t.id('pf') || $$', 1)$$, 'archivado', 'archivado: no se corrige');

ROLLBACK;
