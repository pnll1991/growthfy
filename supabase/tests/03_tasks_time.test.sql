-- Tareas (quién ve y quién edita qué) y horas (snapshot de tarifas, propias/ajenas, facturadas inmutables).
BEGIN;
\ir _setup.sql

-- ---------------------------------------------------------------- tareas
SELECT t.as_m('a2');   -- account: tareas:manage
INSERT INTO public.task (id, project_id, title, assigned_to, start_date, end_date)
VALUES (t.set_id('tk1', gen_random_uuid()), t.id('p1'), '  Piezas de noviembre ', t.id('a3'), '2026-11-01', '2026-11-20'),
       (t.set_id('tk2', gen_random_uuid()), t.id('p1'), 'Reporte', t.id('a6'), NULL, NULL);
SELECT t.eq('client_id sale del proyecto', t.val($$SELECT client_id FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$), t.id('c1')::text);
SELECT t.eq('título sin espacios de más', t.val($$SELECT title FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$), 'Piezas de noviembre');
SELECT t.eq('created_by = quien la crea', t.val($$SELECT created_by FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$), t.id('a2')::text);
SELECT t.fails($$INSERT INTO public.task (title, start_date, end_date) VALUES ('Fechas', '2026-11-10', '2026-11-01')$$, 'fin no puede ser anterior', 'fin antes que inicio');
INSERT INTO public.task (title, project_id, client_id) VALUES ('Cliente forzado', t.id('p1'), t.id('internal_A'));
SELECT t.eq('el client_id enviado se reemplaza por el del proyecto', t.val('SELECT client_id FROM public.task WHERE title = ''Cliente forzado'''), t.id('c1')::text);

-- sin tareas:view, solo las asignadas
SELECT t.as_m('a1');
UPDATE public.member SET denies = ARRAY['tareas:view'] WHERE id = t.id('a3');
SELECT t.as_m('a3');
SELECT t.eq('sin tareas:view ve solo las suyas', t.cnt('SELECT 1 FROM public.task'), 1);
-- quien la tiene asignada mueve estado/orden; nada más
UPDATE public.task SET status = 'done', position = 3 WHERE id = t.id('tk1');
SELECT t.ok(t.val($$SELECT done_at IS NOT NULL FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$)::boolean, 'al pasar a done se completa done_at');
SELECT t.fails($$UPDATE public.task SET title = 'Otro título' WHERE id = '$$ || t.id('tk1') || $$'$$, 'Solo podés cambiar el estado y el orden', 'asignada no cambia el título');
SELECT t.fails($$UPDATE public.task SET assigned_to = '$$ || t.id('a6') || $$' WHERE id = '$$ || t.id('tk1') || $$'$$, 'Solo podés cambiar el estado y el orden|row-level security', 'asignada no reasigna');
UPDATE public.task SET status = 'in_progress' WHERE id = t.id('tk1');
SELECT t.ok(t.val($$SELECT done_at IS NULL FROM public.task WHERE id = '$$ || t.id('tk1') || $$'$$)::boolean, 'al salir de done se limpia done_at');
UPDATE public.task SET status = 'done' WHERE id = t.id('tk2');
SELECT t.as_postgres();
SELECT t.eq('no edita tareas ajenas', t.val($$SELECT status FROM public.task WHERE id = '$$ || t.id('tk2') || $$'$$), 'pending');
SELECT t.as_m('a3');
DELETE FROM public.task WHERE id = t.id('tk1');
SELECT t.eq('asignada no borra la tarea', t.cnt('SELECT 1 FROM public.task'), 1);
-- tareas:manage edita cualquier campo
SELECT t.as_m('a2');
UPDATE public.task SET title = 'Reporte mensual', assigned_to = t.id('a3') WHERE id = t.id('tk2');
SELECT t.eq('tareas:manage edita y reasigna', t.val($$SELECT title || '/' || assigned_to FROM public.task WHERE id = '$$ || t.id('tk2') || $$'$$), 'Reporte mensual/' || t.id('a3'));
-- solo lectura (tareas:view, sin manage) no edita aunque la vea
SELECT t.as_m('a5');
UPDATE public.task SET status = 'review' WHERE id = t.id('tk2');
SELECT t.as_postgres();
SELECT t.eq('solo lectura no mueve tareas ajenas', t.val($$SELECT status FROM public.task WHERE id = '$$ || t.id('tk2') || $$'$$), 'pending');

-- ---------------------------------------------------------------- horas
SELECT t.as_m('a3');
INSERT INTO public.time_entry (id, project_id, task_id, date, minutes, cost_rate_cents, bill_rate_cents, rate_currency)
VALUES (t.set_id('te1', gen_random_uuid()), t.id('p1'), t.id('tk2'), '2026-11-10', 90, 1, 1, 'USD');
SELECT t.as_postgres();
SELECT t.eq('snapshot de tarifas desde la persona (lo enviado se ignora)',
    t.val($$SELECT cost_rate_cents || '/' || bill_rate_cents || '/' || rate_currency FROM public.time_entry WHERE id = '$$ || t.id('te1') || $$'$$), '600000/2000000/ARS');
UPDATE public.member SET cost_rate_cents = 700000 WHERE id = t.id('a3');
SELECT t.as_m('a3');
UPDATE public.time_entry SET minutes = 100, cost_rate_cents = 5 WHERE id = t.id('te1');
SELECT t.as_postgres();
SELECT t.eq('editar no cambia el snapshot aunque cambie el costo de la persona',
    t.val($$SELECT minutes || '/' || cost_rate_cents FROM public.time_entry WHERE id = '$$ || t.id('te1') || $$'$$), '100/600000');
INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes) VALUES (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-11', 30);
SELECT t.eq('las horas nuevas toman el costo nuevo', t.val($$SELECT cost_rate_cents FROM public.time_entry WHERE date = '2026-11-11'$$), '700000');
SELECT t.as_m('a3');
SELECT t.fails($$INSERT INTO public.time_entry (project_id, minutes) VALUES ('$$ || t.id('p1') || $$', 0)$$, 'time_entry_minutes_check', 'minutos entre 1 y 1440');
SELECT t.fails($$INSERT INTO public.time_entry (project_id, minutes) VALUES ('$$ || t.id('p1') || $$', 1441)$$, 'time_entry_minutes_check', 'no más de 24 h por entrada');
SELECT t.fails($$INSERT INTO public.time_entry (project_id, task_id, minutes) VALUES ('$$ || t.id('p_internal_A') || $$', '$$ || t.id('tk2') || $$', 30)$$, 'La tarea es de otro proyecto', 'tarea de otro proyecto');
SELECT t.fails($$UPDATE public.time_entry SET member_id = '$$ || t.id('a6') || $$' WHERE id = '$$ || t.id('te1') || $$'$$, 'row-level security|Solo podés marcar', 'no pasa sus horas a otra persona');
SELECT t.fails($$UPDATE public.time_entry SET invoice_id = gen_random_uuid() WHERE id = '$$ || t.id('te1') || $$'$$, 'No tenés permiso para marcar horas como facturadas|no existe', 'especialista no marca horas como facturadas');
-- horas:manage_all edita las de cualquiera (con su snapshot)
SELECT t.as_m('a1');
INSERT INTO public.time_entry (member_id, project_id, date, minutes) VALUES (t.id('a6'), t.id('p1'), '2026-11-09', 60);
SELECT t.eq('manage_all carga horas de otra persona con el costo de esa persona', t.sval($$SELECT cost_rate_cents FROM public.time_entry WHERE date = '2026-11-09'$$), '450000');

-- facturadas: inmutables
SELECT t.as_m('a4');
INSERT INTO public.invoice (id, client_id, currency, tax_pct) VALUES (t.set_id('inv_h', gen_random_uuid()), t.id('c1'), 'ARS', 0);
INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents, kind, project_id) VALUES (t.id('inv_h'), 'Horas', 1.5, 2000000, 'hours', t.id('p1'));
UPDATE public.time_entry SET invoice_id = t.id('inv_h') WHERE id = t.id('te1');
SELECT t.eq('finanzas marca horas como facturadas', t.val($$SELECT invoice_id FROM public.time_entry WHERE id = '$$ || t.id('te1') || $$'$$), t.id('inv_h')::text);
SELECT public.issue_invoice(t.id('inv_h'));
SELECT t.as_m('a3');
SELECT t.fails($$UPDATE public.time_entry SET minutes = 10 WHERE id = '$$ || t.id('te1') || $$'$$, 'ya se facturaron \(factura N° 1\)', 'horas facturadas no se editan');
SELECT t.fails($$DELETE FROM public.time_entry WHERE id = '$$ || t.id('te1') || $$'$$, 'ya se facturaron', 'horas facturadas no se borran');
SELECT t.as_m('a1');
SELECT t.fails($$UPDATE public.time_entry SET billable = false WHERE id = '$$ || t.id('te1') || $$'$$, 'ya se facturaron', 'ni con horas:manage_all');
SELECT t.as_m('a4');
SELECT t.fails($$UPDATE public.time_entry SET invoice_id = NULL WHERE id = '$$ || t.id('te1') || $$'$$, 'ya se facturaron', 'con la factura emitida no se desmarcan');
SELECT public.void_invoice(t.id('inv_h'), 'error de carga');
SELECT t.as_postgres();
SELECT t.ok(t.val($$SELECT invoice_id IS NULL FROM public.time_entry WHERE id = '$$ || t.id('te1') || $$'$$)::boolean, 'anular la factura libera las horas');
SELECT t.as_m('a3');
UPDATE public.time_entry SET minutes = 80 WHERE id = t.id('te1');
SELECT t.eq('liberadas se pueden editar otra vez', t.val($$SELECT minutes FROM public.time_entry WHERE id = '$$ || t.id('te1') || $$'$$), '80');

ROLLBACK;
