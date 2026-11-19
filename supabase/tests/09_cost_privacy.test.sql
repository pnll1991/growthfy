-- Privacidad de costos (time_entry sin tarifas legibles para authenticated) y project_usage (horas de todo el equipo; labor_cents solo con
-- finanzas:view), sobre la fixture de _fixture_metrics.sql. Costos/hora: a1 12.000, a2 9.000, a3 6.000, a6 4.500 ARS.
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql

-- columnas de tarifas: nadie las lee directo (ni la dueña); las demás sí
SELECT t.as_m('a3');
SELECT t.fails('SELECT cost_rate_cents FROM public.time_entry', 'permission denied', 'especialista no lee cost_rate_cents');
SELECT t.fails('SELECT bill_rate_cents FROM public.time_entry', 'permission denied', 'especialista no lee bill_rate_cents');
SELECT t.fails('SELECT * FROM public.time_entry', 'permission denied', 'select * sobre time_entry falla (hay que pedir columnas)');
SELECT t.eq('las demás columnas se leen (sus horas)', t.cnt('SELECT id, member_id, project_id, task_id, date, minutes, billable, note, rate_currency, invoice_id FROM public.time_entry'), 3);
INSERT INTO public.time_entry (project_id, date, minutes, note) VALUES (t.id('p1'), '2026-11-11', 15, 'carga sin tarifas');
UPDATE public.time_entry SET minutes = 20 WHERE note = 'carga sin tarifas';
SELECT t.eq('cargar y editar sigue andando', t.cnt('SELECT 1 FROM public.time_entry WHERE minutes = 20'), 1);
DELETE FROM public.time_entry WHERE note = 'carga sin tarifas';
SELECT t.as_m('a1');
SELECT t.fails('SELECT cost_rate_cents FROM public.time_entry', 'permission denied', 'tampoco la dueña lee la tarifa suelta');
SELECT t.ok(NOT has_column_privilege('authenticated', 'public.time_entry', 'cost_rate_cents', 'SELECT')
            AND NOT has_column_privilege('authenticated', 'public.time_entry', 'bill_rate_cents', 'SELECT')
            AND has_column_privilege('authenticated', 'public.time_entry', 'minutes', 'SELECT'), 'privilegios de columna');
SELECT t.ok(NOT has_column_privilege('authenticated', 'public.member_public', 'bill_rate_cents', 'UPDATE')
            AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('member_public', 'invoice', 'invoice_line', 'payment', 'project', 'task')
                              AND column_name LIKE 'cost%'), 'ninguna otra tabla o vista legible expone costos/hora');
SELECT t.as_m('a2');
SELECT t.eq('account (sin finanzas) no lee member, ni su fila (20261218000200_own_rates)', t.cnt('SELECT 1 FROM public.member WHERE cost_rate_cents IS NOT NULL'), 0);

-- project_usage para la especialista: totales de todo el equipo, sin costos
SELECT t.as_m('a3');
CREATE TEMP TABLE u_spec AS SELECT x AS j FROM public.project_usage('2026-11-01', '2026-11-30') x;
SELECT t.eq('una fila por (proyecto, tarea, persona, mes, moneda)', (SELECT count(*)::int FROM u_spec), 5);
SELECT t.eq('minutos de todo el equipo (aunque solo vea las suyas)', (SELECT sum((j ->> 'minutes')::int) FROM u_spec), 1470::bigint);
SELECT t.eq('minutos facturables (internas no, 30 min de p4 no)', (SELECT sum((j ->> 'billable_minutes')::int) FROM u_spec), 1320::bigint);
SELECT t.ok((SELECT bool_and(j -> 'labor_cents' = 'null'::jsonb) FROM u_spec), 'sin finanzas:view, labor_cents es null');
SELECT t.ok((SELECT bool_and(j ?& ARRAY['project_id', 'task_id', 'member_id', 'period', 'minutes', 'billable_minutes', 'labor_cents', 'rate_currency']) FROM u_spec), 'claves del contrato');
SELECT t.eq('p4: 120 min, 90 facturables', (SELECT (j ->> 'minutes') || '/' || (j ->> 'billable_minutes') || '/' || (j ->> 'period') FROM u_spec WHERE j ->> 'project_id' = t.id('p4')::text), '120/90/2026-11-01');
SELECT t.eq('filtro por proyectos', t.cnt($$SELECT * FROM public.project_usage('2026-10-01', '2026-11-30', ARRAY['$$ || t.id('p1') || $$']::uuid[])$$), 2);

-- finanzas: labor_cents = laborCost de agency.js (Σ minutos × costo ÷ 60, por entrada)
SELECT t.as_m('a4');
CREATE TEMP TABLE u_fin AS SELECT x AS j FROM public.project_usage('2026-11-01', '2026-11-30') x;
SELECT t.eq('labor total de noviembre (60.000 + 33.750 + 6.750 + 2.250 + 27.000 + 24.000 ARS)', (SELECT sum((j ->> 'labor_cents')::bigint) FROM u_fin), 15375000::numeric);
SELECT t.eq('labor de p1 (600 min × 6.000)', (SELECT (j ->> 'labor_cents')::bigint FROM u_fin WHERE j ->> 'project_id' = t.id('p1')::text), 6000000::bigint);
SELECT t.eq('labor de p4 (90 + 30 min × 4.500)', (SELECT (j ->> 'labor_cents')::bigint FROM u_fin WHERE j ->> 'project_id' = t.id('p4')::text), 900000::bigint);

-- permisos y validaciones
SELECT t.as_m('a1');
UPDATE public.member SET denies = ARRAY['proyectos:view', 'tareas:view'] WHERE id = t.id('a5');
SELECT t.as_m('a5');
SELECT t.fails('SELECT * FROM public.project_usage(''2026-11-01'', ''2026-11-30'')', 'No tenés permiso para ver el consumo', 'sin proyectos:view ni tareas:view no hay project_usage');
SELECT t.as_m('a3');
SELECT t.fails('SELECT * FROM public.project_usage(''2026-11-30'', ''2026-11-01'')', 'rango de fechas válido', 'rango invertido');
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve horas de A', t.cnt('SELECT * FROM public.project_usage(''2026-01-01'', ''2026-12-31'')'), 0);
SELECT t.as_anon();
SELECT t.fails('SELECT * FROM public.project_usage(''2026-11-01'', ''2026-11-30'')', 'permission denied', 'anon no ejecuta project_usage');

-- métricas, períodos y alertas siguen andando para su público
SELECT t.as_m('a4');
SELECT t.eq('agency_metrics: costo de entrega', (public.agency_metrics('2026-11-01') ->> 'cost_cents')::bigint, 13580::bigint);
SELECT t.as_m('a3');
SELECT t.eq('retainer_periods para la especialista', t.val($$SELECT r ->> 'used' FROM public.retainer_periods('$$ || t.id('p1') || $$', '2026-11-01', '2026-11-01') r$$), '600');
SELECT t.ok((SELECT count(*) > 0 FROM public.current_alerts()), 'current_alerts para la especialista');

-- time_entry.task_id: ON DELETE SET NULL
SELECT t.eq('FK task_id con ON DELETE SET NULL', (SELECT confdeltype::text FROM pg_constraint WHERE conrelid = 'public.time_entry'::regclass AND contype = 'f'
    AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.time_entry'::regclass AND attname = 'task_id')]), 'n');
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title) VALUES (t.set_id('tk_del', gen_random_uuid()), t.id('p1'), 'Se borra');
SELECT t.as_postgres();
UPDATE public.time_entry SET task_id = t.id('tk_del') WHERE date = '2026-11-03';
SELECT t.as_m('a2');
DELETE FROM public.task WHERE id = t.id('tk_del');
SELECT t.as_postgres();
SELECT t.eq('borrar la tarea deja las horas sin tarea', t.val($$SELECT (task_id IS NULL)::text || '/' || minutes FROM public.time_entry WHERE date = '2026-11-03'$$), 'true/300');

ROLLBACK;
