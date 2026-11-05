-- Importador: lotes por permiso, filas creadas con la RLS y los disparadores de siempre (snapshots de tarifas, totales, cobros),
-- facturas históricas con número externo sin tocar la numeración interna, deshacer (todo o nada, se niega si algo ya se usó) y aislamiento.
BEGIN;
\ir _setup.sql

-- ---------------------------------------------------------------- permisos para abrir un lote
SELECT t.as_m('a3');
SELECT t.fails($$SELECT public.import_begin('clients', 'x.csv')$$, 'No tenés permiso para importar clientes', 'la especialista no importa clientes');
SELECT t.fails($$SELECT public.import_begin('invoices', 'x.csv')$$, 'No tenés permiso para importar facturas', 'la especialista no importa facturas');
SELECT t.fails($$SELECT public.import_begin('otra', 'x.csv')$$, 'Tipo de importación desconocido', 'tipo desconocido');
SELECT t.set_id('bt3', public.import_begin('time', 'mis-horas.csv'));
SELECT t.ok(t.id('bt3') IS NOT NULL, 'la especialista importa sus propias horas (horas:own)');
SELECT t.as_m('a5');
SELECT t.fails($$SELECT public.import_begin('time', 'x.csv')$$, 'No tenés permiso para importar horas', 'solo lectura no importa nada');
SELECT t.fails($$INSERT INTO public.import_batch (kind) VALUES ('clients')$$, 'permission denied', 'nadie escribe import_batch directo');

-- ---------------------------------------------------------------- clientes (con contacto) y proyectos
SELECT t.as_m('a2');
SELECT t.set_id('bc', public.import_begin('clients', 'clientes.csv'));
SELECT t.set_id('cli_x', ((public.import_rows(t.id('bc'), 'client', $$[
    {"_line": 2, "name": "Importada SA", "cuit": "30712345671", "tax_condition": "RI", "currency": "ARS", "status": "active",
     "contact": {"name": "Marta", "email": "marta@importada.test", "phone": "+54 11 5555"}},
    {"_line": 3, "name": "Otra Importada", "tax_condition": "CF", "currency": "USD"}]$$::jsonb) -> 'ids') ->> 0)::uuid);
SELECT t.eq('se crearon los dos clientes', t.cnt($$SELECT 1 FROM public.client WHERE name IN ('Importada SA', 'Otra Importada')$$), 2);
SELECT t.eq('con su contacto principal', t.cnt(format($$SELECT 1 FROM public.contact WHERE client_id = %L AND is_primary$$, t.id('cli_x'))), 1);
SELECT t.eq('el onboarding se crea como siempre', t.cnt(format($$SELECT 1 FROM public.onboarding_item WHERE client_id = %L$$, t.id('cli_x'))) > 0, true);
SELECT t.eq('el lote cuenta lo creado', (SELECT counts FROM public.import_batch WHERE id = t.id('bc')), '{"client": 2, "contact": 1}'::jsonb);
SELECT t.fails(format($$SELECT public.import_rows(%L, 'client', '[{"_line": 7, "name": "Mal CUIT", "cuit": "30712345672"}]')$$, t.id('bc')),
    'Fila 7: El CUIT no es válido', 'el error dice la fila y viene de la base');
SELECT t.eq('una tanda con error no deja nada', t.cnt($$SELECT 1 FROM public.client WHERE name = 'Mal CUIT'$$), 0);
SELECT t.fails(format($$SELECT public.import_rows(%L, 'time_entry', '[]')$$, t.id('bc')), 'no importa ese tipo', 'un lote de clientes no carga horas');
SELECT t.fails($$INSERT INTO public.import_row (tenant_id, batch_id, entity, entity_id) VALUES (t.id('A'), t.id('bc'), 'client', t.id('c1'))$$, 'permission denied',
    'nadie registra filas a mano en un lote');
SELECT t.as_postgres();
UPDATE public.client SET created_at = now() - interval '1 day' WHERE id = t.id('c1');   -- en la fixture se creó en esta misma transacción
SELECT t.as_m('a2');
SELECT t.fails(format($$SELECT private.import_track(%L, 'client', ARRAY[%L]::uuid[])$$, t.id('bc'), t.id('c1')), 'Solo se registran filas creadas',
    'no se puede «adoptar» un cliente viejo para borrarlo al deshacer');

SELECT t.set_id('bp', public.import_begin('projects', 'proyectos.csv'));
SELECT t.set_id('prj_x', ((public.import_rows(t.id('bp'), 'project', format($$[
    {"_line": 2, "client_id": "%s", "name": "Fee importado", "kind": "retainer", "currency": "ARS", "fee_cents": 30000000, "hours_budget_minutes": 1200, "start_on": "2026-06-01"},
    {"_line": 3, "client_id": "%s", "name": "Puntual importado", "kind": "one_off", "pricing": "hourly", "hourly_rate_cents": 2000000, "currency": "ARS", "start_on": "2026-08-01"}]$$,
    t.id('cli_x'), t.id('cli_x'))::jsonb) -> 'ids') ->> 0)::uuid);
SELECT t.eq('el mensual tiene su primer fee (disparador de siempre)', t.cnt(format($$SELECT 1 FROM public.project_fee WHERE project_id = %L AND effective_on = '2026-06-01'$$, t.id('prj_x'))), 1);
SELECT t.as_m('a4');
SELECT t.fails($$SELECT public.import_begin('projects', 'p.csv')$$, 'No tenés permiso para importar proyectos', 'finanzas no importa proyectos');

-- ---------------------------------------------------------------- horas: snapshots y propias / ajenas
SELECT t.as_m('a3');
SELECT t.fails(format($$SELECT public.import_rows(%L, 'time_entry', '[{"_line": 4, "member_id": "%s", "project_id": "%s", "date": "2026-11-02", "minutes": 60}]')$$,
    t.id('bt3'), t.id('a6'), t.id('p1')), 'Fila 4: no tenés permiso para crear este registro', 'con horas:own no se importan horas de otra persona');
SELECT public.import_rows(t.id('bt3'), 'time_entry', format($$[{"_line": 2, "project_id": "%s", "date": "2026-11-02", "minutes": 90, "note": "Grilla"}]$$, t.id('p1'))::jsonb);
SELECT t.as_postgres();
SELECT t.eq('la hora importada toma el snapshot de tarifas de la persona', (SELECT cost_rate_cents FROM public.time_entry WHERE note = 'Grilla'), 600000::bigint);
SELECT t.as_m('a1');
SELECT t.set_id('bt', public.import_begin('time', 'harvest.csv'));
SELECT public.import_rows(t.id('bt'), 'time_entry', format($$[
    {"_line": 2, "member_id": "%s", "project_id": "%s", "date": "2026-10-05", "minutes": 120, "billable": true},
    {"_line": 3, "member_id": "%s", "project_id": "%s", "date": "2026-10-06", "minutes": 45, "billable": false}]$$, t.id('a6'), t.id('prj_x'), t.id('a2'), t.id('prj_x'))::jsonb);
SELECT t.eq('la dueña importa horas de otras personas', t.cnt(format($$SELECT 1 FROM public.time_entry WHERE project_id = %L$$, t.id('prj_x'))), 2);
SELECT t.fails(format($$SELECT public.import_rows(%L, 'time_entry', '[{"_line": 9, "project_id": "%s", "date": "2026-10-05", "minutes": 2000}]')$$, t.id('bt'), t.id('p1')),
    'Fila 9: hay un dato fuera de rango', 'más de 24 h en un día: la base lo frena con un mensaje de fila');

-- ---------------------------------------------------------------- facturas históricas
SELECT t.as_m('a4');
SELECT t.eq('el contador de facturas antes', (SELECT coalesce(max(number), 0) FROM public.invoice), 0);
SELECT t.set_id('bi', public.import_begin('invoices', 'facturas.csv'));
SELECT t.set_id('inv_paid', ((public.import_rows(t.id('bi'), 'invoice', format($$[
    {"_line": 2, "client_id": "%s", "external_number": "A-0001-00000123", "currency": "ARS", "issue_date": "2026-09-05", "due_date": "2026-09-20", "tax_pct": 21,
     "fiscal_type": "A", "fiscal_number": "0001-00000123", "lines": [{"description": "Fee septiembre", "quantity": 1, "unit_cents": 45000000}],
     "total_cents": 54450000, "paid_cents": 54450000, "paid_on": "2026-09-18"},
    {"_line": 3, "client_id": "%s", "external_number": "A-0001-00000124", "currency": "ARS", "issue_date": "2026-10-05", "tax_pct": 21,
     "lines": [{"description": "Fee octubre", "quantity": 1, "unit_cents": 45000000}], "paid_cents": 10000000, "paid_on": "2026-10-10"}]$$, t.id('cli_x'), t.id('cli_x'))::jsonb) -> 'ids') ->> 0)::uuid);
SELECT t.eq('la cobrada queda cobrada, con total desde las líneas', (SELECT status || ' ' || total_cents || ' ' || paid_cents FROM public.invoice WHERE id = t.id('inv_paid')), 'paid 54450000 54450000');
SELECT t.eq('no toma número interno', (SELECT number FROM public.invoice WHERE id = t.id('inv_paid')), NULL::int);
SELECT t.eq('la parcial queda emitida con su saldo y vencimiento a 15 días', (SELECT status || ' ' || paid_cents || ' ' || due_date FROM public.invoice WHERE external_number = 'A-0001-00000124'),
    'issued 10000000 2026-10-20');
SELECT t.fails(format($$SELECT public.import_rows(%L, 'invoice', '[{"_line": 5, "client_id": "%s", "external_number": "a-0001-00000123", "issue_date": "2026-09-05",
    "lines": [{"unit_cents": 100}]}]')$$, t.id('bi'), t.id('cli_x')), 'Fila 5: esa factura ya se importó', 'el número externo no se repite (sin distinguir mayúsculas)');
SELECT t.fails(format($$SELECT public.import_rows(%L, 'invoice', '[{"_line": 6, "client_id": "%s", "external_number": "X-1", "currency": "USD", "issue_date": "2020-01-05",
    "lines": [{"unit_cents": 100}]}]')$$, t.id('bi'), t.id('cli_x')), 'Fila 6: falta el tipo de cambio de USD al 05/01/2020', 'factura en otra moneda sin cotización');
SELECT t.fails(format($$SELECT public.import_rows(%L, 'invoice', '[{"_line": 8, "client_id": "%s", "external_number": "X-2", "issue_date": "2026-01-05", "tax_pct": 21,
    "lines": [{"unit_cents": 10000}], "total_cents": 99999}]')$$, t.id('bi'), t.id('cli_x')), 'Fila 8: el total no cierra', 'el total de la planilla tiene que coincidir');
SELECT t.fails(format($$UPDATE public.invoice SET external_number = 'TRUCHO' WHERE id = %L$$, t.id('inv_paid')), 'se carga solo al importarla', 'el número externo no se edita a mano');
SELECT t.fails(format($$UPDATE public.invoice SET status = 'draft' WHERE id = %L$$, t.id('inv_paid')), 'cambian solo al emitirla', 'una factura importada no vuelve a borrador a mano');
-- emitir una factura nueva después de importar sigue la numeración: N° 1
INSERT INTO public.invoice (client_id, currency, tax_pct) VALUES (t.id('c1'), 'ARS', 0);
SELECT t.set_id('inv_new', (SELECT id FROM public.invoice WHERE number IS NULL AND external_number IS NULL AND client_id = t.id('c1')));
INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents) VALUES (t.id('inv_new'), 'Algo', 1, 1000);
SELECT t.eq('la numeración interna no cambia: la primera emitida es la N° 1', (public.issue_invoice(t.id('inv_new'))).number, 1);

-- ---------------------------------------------------------------- deshacer
SELECT t.as_m('a3');
SELECT t.fails(format($$SELECT public.undo_import(%L)$$, t.id('bi')), 'no existe o no tenés acceso', 'la especialista no ve un lote de facturas');
SELECT t.eq('la especialista ve solo su lote', t.cnt('SELECT 1 FROM public.import_batch'), 1);
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve los lotes', t.cnt('SELECT 1 FROM public.import_batch'), 0);
SELECT t.fails(format($$SELECT public.undo_import(%L)$$, t.id('bc')), 'no existe o no tenés acceso', 'otra agencia no deshace');
SELECT t.fails(format($$SELECT public.import_rows(%L, 'client', '[{"name": "Intrusa"}]')$$, t.id('bc')), 'no existe o no es tuya', 'otra agencia no agrega filas');

-- clientes con datos nuevos colgando (proyectos de otro lote): no se deshace
SELECT t.as_m('a2');
SELECT t.fails(format($$SELECT public.undo_import(%L)$$, t.id('bc')), 'No se puede deshacer: el cliente «Importada SA» ya tiene datos nuevos', 'cliente con datos nuevos');
-- proyecto con horas de otro lote: no se deshace
SELECT t.fails(format($$SELECT public.undo_import(%L)$$, t.id('bp')), 'el proyecto «Fee importado» ya tiene datos nuevos', 'proyecto con horas cargadas');

-- factura importada con un cobro nuevo: no se deshace
SELECT t.as_m('a4');
SELECT public.record_payment((SELECT id FROM public.invoice WHERE external_number = 'A-0001-00000124'), '2026-11-01', 1000, NULL, 'transfer', NULL, NULL, gen_random_uuid());
SELECT t.fails(format($$SELECT public.undo_import(%L)$$, t.id('bi')), 'tiene cobros cargados después', 'factura con cobros nuevos');
DELETE FROM public.payment WHERE amount_cents = 1000;

-- horas facturadas: no se deshace
SELECT t.as_m('a1');
INSERT INTO public.invoice (client_id, currency, tax_pct) VALUES (t.id('cli_x'), 'ARS', 0);
SELECT t.set_id('inv_h', (SELECT id FROM public.invoice WHERE client_id = t.id('cli_x') AND external_number IS NULL));
UPDATE public.time_entry SET invoice_id = t.id('inv_h') WHERE project_id = t.id('prj_x') AND minutes = 120;
SELECT t.fails(format($$SELECT public.undo_import(%L)$$, t.id('bt')), 'las horas del 05/10/2026 ya están facturadas', 'horas facturadas');
UPDATE public.time_entry SET invoice_id = NULL WHERE project_id = t.id('prj_x');
DELETE FROM public.invoice WHERE id = t.id('inv_h');

-- sin permiso para borrar todo: todo o nada
SELECT t.as_m('a3');
SELECT t.eq('la especialista deshace su propio lote de horas', (public.undo_import(t.id('bt3')) -> 'deleted' ->> 'time_entry')::int, 1);
SELECT t.fails(format($$SELECT public.undo_import(%L)$$, t.id('bt3')), 'ya se deshizo', 'no se deshace dos veces');
SELECT t.fails(format($$SELECT public.import_rows(%L, 'time_entry', '[]')$$, t.id('bt3')), 'ya se deshizo', 'un lote deshecho no suma filas');

-- en orden: horas → proyectos → facturas → clientes
SELECT t.as_m('a1');
SELECT t.eq('se deshacen las horas', (public.undo_import(t.id('bt')) -> 'deleted' ->> 'time_entry')::int, 2);
SELECT t.eq('se deshacen los proyectos', (public.undo_import(t.id('bp')) -> 'deleted' ->> 'project')::int, 2);
SELECT t.eq('se deshacen las facturas históricas con sus cobros', public.undo_import(t.id('bi')) -> 'deleted', '{"payment": 2, "invoice": 2}'::jsonb);
SELECT t.eq('la factura interna N° 1 sigue ahí', t.cnt('SELECT 1 FROM public.invoice WHERE number = 1'), 1);
SELECT t.eq('se deshacen los clientes con su contacto', public.undo_import(t.id('bc')) -> 'deleted', '{"client": 2, "contact": 1}'::jsonb);
SELECT t.eq('no queda nada de lo importado', t.cnt($$SELECT 1 FROM public.client WHERE name IN ('Importada SA', 'Otra Importada')$$), 0);
SELECT t.eq('el lote queda marcado', (SELECT undone_at IS NOT NULL FROM public.import_batch WHERE id = t.id('bc')), true);

ROLLBACK;
