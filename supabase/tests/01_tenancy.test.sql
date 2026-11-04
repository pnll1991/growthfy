-- Aislamiento entre agencias: A no lee ni escribe nada de B (RLS) y no puede colgar filas propias de filas de B (private.same_tenant).
-- psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/01_tenancy.test.sql   (NO en producción; termina en ROLLBACK)
BEGIN;
\ir _setup.sql

-- datos de B que A no tiene que ver
SELECT t.as_m('b1');
INSERT INTO public.task (project_id, title, assigned_to) VALUES (t.id('pb1'), 'Tarea de B', t.id('b1'));
INSERT INTO public.time_entry (project_id, date, minutes) VALUES (t.id('pb1'), '2026-11-10', 60);
INSERT INTO public.expense (client_id, description, amount_cents) VALUES (t.id('cb1'), 'Gasto de B', 1000);
INSERT INTO public.contact (client_id, name) VALUES (t.id('cb1'), 'Contacto de B');
INSERT INTO public.fx_rate (currency, on_date, rate) VALUES ('USD', '2026-11-01', 1500);
SELECT t.set_id('inv_b', public.invoice_from_period(t.id('pb1'), '2026-10-01'));

-- la dueña de A (todos los permisos) no ve nada de B
SELECT t.as_m('a1');
SELECT t.eq('A ve solo su agencia', t.cnt('SELECT 1 FROM public.tenant'), 1);
SELECT t.eq('A no ve la configuración de B', t.cnt($$SELECT 1 FROM public.tenant_settings WHERE tenant_id = '$$ || t.id('B') || $$'$$), 0);
SELECT t.eq('A no ve roles de B', t.cnt($$SELECT 1 FROM public.role WHERE tenant_id = '$$ || t.id('B') || $$'$$), 0);
SELECT t.eq('A no ve personas de B (member)', t.cnt($$SELECT 1 FROM public.member WHERE tenant_id = '$$ || t.id('B') || $$'$$), 0);
SELECT t.eq('A no ve personas de B (member_public)', t.cnt($$SELECT 1 FROM public.member_public WHERE tenant_id = '$$ || t.id('B') || $$'$$), 0);
SELECT t.eq('A no ve clientes de B', t.cnt($$SELECT 1 FROM public.client WHERE tenant_id = '$$ || t.id('B') || $$'$$), 0);
SELECT t.eq('A no ve contactos de B', t.cnt('SELECT 1 FROM public.contact'), 0);
SELECT t.eq('A no ve proyectos de B', t.cnt($$SELECT 1 FROM public.project WHERE id = '$$ || t.id('pb1') || $$'$$), 0);
SELECT t.eq('A no ve fees de B', t.cnt($$SELECT 1 FROM public.project_fee WHERE project_id = '$$ || t.id('pb1') || $$'$$), 0);
SELECT t.eq('A no ve tareas de B', t.cnt('SELECT 1 FROM public.task'), 0);
SELECT t.eq('A no ve horas de B', t.cnt('SELECT 1 FROM public.time_entry'), 0);
SELECT t.eq('A no ve gastos de B', t.cnt('SELECT 1 FROM public.expense'), 0);
SELECT t.eq('A no ve facturas de B', t.cnt('SELECT 1 FROM public.invoice'), 0);
SELECT t.eq('A no ve líneas de B', t.cnt('SELECT 1 FROM public.invoice_line'), 0);
SELECT t.eq('A no ve cotizaciones de B', t.cnt('SELECT 1 FROM public.fx_rate'), 0);
SELECT t.eq('A no ve onboarding de B', t.cnt($$SELECT 1 FROM public.onboarding_item WHERE client_id = '$$ || t.id('cb1') || $$'$$), 0);

-- escribir en B: invisible para UPDATE/DELETE, rechazado en INSERT
UPDATE public.client SET name = 'hackeado' WHERE id = t.id('cb1');
UPDATE public.tenant SET name = 'hackeado' WHERE id = t.id('B');
DELETE FROM public.contact WHERE client_id = t.id('cb1');
SELECT t.as_postgres();
SELECT t.eq('UPDATE de A no tocó el cliente de B', t.val($$SELECT name FROM public.client WHERE id = '$$ || t.id('cb1') || $$'$$), 'Cliente Sur');
SELECT t.eq('UPDATE de A no tocó la agencia B', t.val($$SELECT name FROM public.tenant WHERE id = '$$ || t.id('B') || $$'$$), 'Agencia Sur');
SELECT t.eq('DELETE de A no borró contactos de B', t.val($$SELECT count(*) FROM public.contact WHERE client_id = '$$ || t.id('cb1') || $$'$$), '1');
SELECT t.as_m('a1');
SELECT t.fails($$INSERT INTO public.client (tenant_id, name) VALUES ('$$ || t.id('B') || $$', 'Intruso')$$, 'row-level security', 'A no inserta clientes con tenant_id de B');
SELECT t.fails($$UPDATE public.client SET tenant_id = '$$ || t.id('B') || $$' WHERE id = '$$ || t.id('c1') || $$'$$, 'otra agencia|row-level security', 'A no mueve su cliente a B');

-- FKs del mismo tenant: no se cuelga nada propio de filas de B
SELECT t.fails($$INSERT INTO public.project (client_id, name, kind) VALUES ('$$ || t.id('cb1') || $$', 'P', 'one_off')$$, 'El cliente no existe en esta agencia', 'proyecto de A con cliente de B');
SELECT t.fails($$INSERT INTO public.task (project_id, title) VALUES ('$$ || t.id('pb1') || $$', 'x')$$, 'El proyecto no existe en esta agencia', 'tarea de A en proyecto de B');
SELECT t.fails($$INSERT INTO public.task (title, assigned_to) VALUES ('x', '$$ || t.id('b1') || $$')$$, 'La persona no existe en esta agencia', 'tarea de A asignada a persona de B');
SELECT t.fails($$INSERT INTO public.time_entry (project_id, minutes) VALUES ('$$ || t.id('pb1') || $$', 30)$$, 'El proyecto no existe en esta agencia', 'horas de A en proyecto de B');
SELECT t.fails($$UPDATE public.client SET owner_id = '$$ || t.id('b1') || $$' WHERE id = '$$ || t.id('c1') || $$'$$, 'La persona no existe en esta agencia', 'responsable de B en cliente de A');
SELECT t.fails($$INSERT INTO public.invoice (client_id) VALUES ('$$ || t.id('cb1') || $$')$$, 'El cliente no existe en esta agencia', 'factura de A a cliente de B');
SELECT t.fails($$INSERT INTO public.invoice_line (invoice_id, description, unit_cents) VALUES ('$$ || t.id('inv_b') || $$', 'x', 1)$$, 'La factura no existe en esta agencia', 'línea de A en factura de B');
SELECT t.fails($$UPDATE public.member SET role_id = (SELECT id FROM public.role WHERE tenant_id = '$$ || t.id('B') || $$' LIMIT 1) WHERE id = '$$ || t.id('a2') || $$'$$,
               'El rol no existe en esta agencia|violates', 'persona de A con rol de B');
SELECT t.fails($$INSERT INTO public.alert_state (member_id, event_key) VALUES ('$$ || t.id('b1') || $$', 'x:y')$$, 'row-level security|no existe', 'estado de alerta para persona de B');
-- el guardia también vale para quien escribe sin RLS (p. ej. la service_role): la referencia tiene que ser de la misma agencia
SELECT t.as_postgres();
SELECT t.fails($$INSERT INTO public.project (tenant_id, client_id, name, kind) VALUES ('$$ || t.id('A') || $$', '$$ || t.id('cb1') || $$', 'P', 'one_off')$$,
               'El cliente no existe en esta agencia', 'el guardia de FK vale también sin RLS');

-- RPC con ids de otra agencia
SELECT t.as_m('a1');
SELECT t.fails($$SELECT public.issue_invoice('$$ || t.id('inv_b') || $$')$$, 'no existe o no tenés acceso', 'issue_invoice con factura de B');
SELECT t.fails($$SELECT public.invoice_from_period('$$ || t.id('pb1') || $$', '2026-11-01')$$, 'no existe o no tenés acceso', 'invoice_from_period con proyecto de B');
SELECT t.fails($$SELECT public.apply_fee_adjustment('$$ || t.id('pb1') || $$', '2026-12-01', 1, 'x')$$, 'no existe o no tenés acceso', 'apply_fee_adjustment con proyecto de B');
SELECT t.fails($$SELECT * FROM public.retainer_periods('$$ || t.id('pb1') || $$', '2026-10-01', '2026-11-01')$$, 'no existe o no tenés acceso', 'retainer_periods con proyecto de B');
SELECT t.ok(NOT EXISTS (SELECT 1 FROM public.current_alerts() a WHERE a ->> 'entity_id' IN (t.id('pb1')::text, t.id('inv_b')::text)), 'current_alerts de A no trae nada de B');
INSERT INTO public.fx_rate (currency, on_date, rate) VALUES ('USD', '2026-10-01', 1000);
SELECT t.eq('A carga su cotización aunque B tenga una igual (único por agencia)', t.cnt('SELECT 1 FROM public.fx_rate'), 1);
SELECT t.eq('agency_metrics de A no cuenta el retainer de B', (public.agency_metrics('2026-11-01') ->> 'active_retainers')::int, 1);

-- sin agencia: no ve nada
SELECT t.as_m('free');
SELECT t.eq('cuenta sin agencia no ve tenants', t.cnt('SELECT 1 FROM public.tenant'), 0);
SELECT t.eq('cuenta sin agencia no ve clientes', t.cnt('SELECT 1 FROM public.client'), 0);
SELECT t.eq('cuenta sin agencia no ve member_public', t.cnt('SELECT 1 FROM public.member_public'), 0);
SELECT t.fails('SELECT public.agency_metrics(''2026-11-01'')', 'no pertenece a ninguna agencia', 'cuenta sin agencia no llama RPC de agencia');

ROLLBACK;
