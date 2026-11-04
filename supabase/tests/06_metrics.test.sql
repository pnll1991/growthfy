-- agency_metrics sobre la fixture de _fixture_metrics.sql. Valores calculados a mano con las reglas de js/data/agency.js
-- (y verificados corriendo agency.js con los mismos datos). Montos en centavos de USD; USD = 1250 ARS en noviembre, 1000 en octubre.
--
-- Ingreso de noviembre: p1 fee 120.000 ARS = 9.600 · p2 USD 150.000 · p3 fijo 90.000 ARS ÷ 3 meses = 30.000 ARS = 2.400 ·
--   p4 90 min facturables × 20.000 ARS/h = 30.000 ARS = 2.400 (los 30 min no facturables no suman) · p5 retainer cancelado que corre
--   hasta el 05/11 = 50.000 ARS = 4.000 (revenueFor solo excluye paused) · interno excluido            → 168.400
-- Costo: horas 300+300 min × 6.000 = 60.000 ARS = 4.800 · 450 × 4.500 = 33.750 ARS = 2.700 · 120 × 4.500 = 9.000 ARS = 720 ·
--   180 × 9.000 = 27.000 ARS = 2.160 → 10.380; gastos: freelancer 15.000 ARS = 1.200 + herramienta de Cliente Dos USD 20 = 2.000
--   (la pauta pass-through, el gasto de octubre y el de la agencia no cuentan) → 3.200                  → 13.580
-- Margen 154.820 · margen % 91,9358… · MRR (agency.retainerCounts: el cancelado cuenta en los meses que corrió, hasta su end_on 05/11):
--   p1 9.600 + p2 150.000 + p5 50.000 ARS = 4.000 → 163.600 · octubre 10.000 + 150.000 + 5.000 = 165.000.
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql

SELECT t.as_m('a4');   -- finanzas:view
CREATE TEMP TABLE m AS SELECT public.agency_metrics('2026-11-20') AS j;
GRANT SELECT ON m TO authenticated;

SELECT t.eq('mes normalizado y moneda de reporte', (SELECT j ->> 'month' || '/' || (j ->> 'currency') || '/' || (j ->> 'missing_fx') FROM m), '2026-11-01/USD/true');   -- (septiembre, en la serie de 12 meses, no tiene cotización para el retainer en ARS: como el front, missing_fx)
SELECT t.eq('MRR del mes (con el retainer cancelado que corrió hasta el 05/11)', (SELECT (j ->> 'mrr_cents')::bigint FROM m), 163600::bigint);
SELECT t.eq('MRR del mes anterior (cotización de octubre)', (SELECT (j ->> 'mrr_prev_cents')::bigint FROM m), 165000::bigint);
SELECT t.eq('retainers que cuentan en el MRR (incluido el cancelado de este mes)', (SELECT (j ->> 'active_retainers')::int FROM m), 3);
SELECT t.eq('clientes activos (sin onboarding, bajas ni interno)', (SELECT (j ->> 'active_clients')::int FROM m), 3);
SELECT t.eq('ingreso reconocido', (SELECT (j ->> 'revenue_cents')::bigint FROM m), 168400::bigint);
SELECT t.eq('costo de entrega', (SELECT (j ->> 'cost_cents')::bigint FROM m), 13580::bigint);
SELECT t.eq('margen', (SELECT (j ->> 'margin_cents')::bigint FROM m), 154820::bigint);
SELECT t.ok((SELECT abs((j ->> 'margin_pct')::float8 - 91.93586698337293) < 1e-9 FROM m), 'margen % (91,9358…)');
-- cobranzas: X 121.000 ARS − 50.000 = 71.000 ARS = 5.680 (vencida); Y USD 1.500 − 500 = 100.000; cobros del mes 50.000 ARS = 4.000 + 50.000
SELECT t.eq('por cobrar', (SELECT (j ->> 'receivable_cents')::bigint FROM m), 105680::bigint);
SELECT t.eq('vencido', (SELECT (j ->> 'overdue_cents')::bigint FROM m), 5680::bigint);
SELECT t.eq('cobrado en el mes', (SELECT (j ->> 'collected_cents')::bigint FROM m), 54000::bigint);
-- utilización: 14/10 → 12/11 = 22 días hábiles; capacidad 7.920 + 4 × 10.560 + 5.280 = 55.440; cargados 1.470; facturables 1.320 (interno no)
SELECT t.ok((SELECT abs((j ->> 'utilization_pct')::float8 - 1470.0 / 55440 * 100) < 1e-9 FROM m), 'utilización (1.470 / 55.440)');
SELECT t.ok((SELECT abs((j ->> 'billable_pct')::float8 - 1320.0 / 55440 * 100) < 1e-9 FROM m), 'billable % (1.320 / 55.440: las horas internas no son facturables)');
SELECT t.eq('churn: 1 baja de 5 clientes activos al inicio del mes', (SELECT (j ->> 'churn_pct')::float8 FROM m), 20::float8);
SELECT t.eq('serie de MRR de 12 meses (septiembre sin cotización ARS no suma p1)',
    (SELECT string_agg((x ->> 'period') || '=' || (x ->> 'mrr_cents'), ',' ORDER BY x ->> 'period') FROM m, jsonb_array_elements(j -> 'mrr_series') x),
    '2025-12-01=0,2026-01-01=0,2026-02-01=0,2026-03-01=0,2026-04-01=0,2026-05-01=0,2026-06-01=150000,2026-07-01=150000,2026-08-01=150000,2026-09-01=150000,2026-10-01=165000,2026-11-01=163600');
SELECT t.eq('rentabilidad por cliente (ingreso/costo/margen/minutos), mayor ingreso primero',
    (SELECT string_agg((x ->> 'name') || '=' || (x ->> 'revenue_cents') || '/' || (x ->> 'cost_cents') || '/' || (x ->> 'margin_cents') || '/' || (x ->> 'minutes'), ',' ORDER BY ord)
       FROM m, jsonb_array_elements(j -> 'clients') WITH ORDINALITY AS z(x, ord)),
    'Cliente Dos=150000/4700/145300/450,Cliente Uno=9600/4800/4800/600,Cliente Tres=4800/4080/720/300,Cliente Cuatro=4000/0/4000/0');
SELECT t.eq('margen % por cliente', (SELECT string_agg(round((x ->> 'margin_pct')::numeric, 4)::text, ',' ORDER BY ord) FROM m, jsonb_array_elements(j -> 'clients') WITH ORDINALITY AS z(x, ord)),
    '96.8667,50.0000,15.0000,100.0000');
-- retainers: p2 (68 % con el 40 % del mes → warn) antes que p1 (40 % → ok); rollover: p1 1200 − 900 = 300; p2 capped: 600 − 540 = 60
SELECT t.eq('retainers del mes, más riesgosos primero, con rollover',
    (SELECT string_agg(concat_ws('/', x ->> 'name', x ->> 'client_name', x ->> 'currency', x ->> 'fee_cents', x ->> 'included', x ->> 'rollover_in', x ->> 'available', x ->> 'used',
                                 round((x ->> 'burn_pct')::numeric, 2), round((x ->> 'elapsed_pct')::numeric, 2), x ->> 'pace'), ',' ORDER BY ord)
       FROM m, jsonb_array_elements(j -> 'retainers') WITH ORDINALITY AS z(x, ord)),
    'Retainer Dos/Cliente Dos/USD/150000/600/60/660/450/68.18/40.00/warn,Retainer Uno/Cliente Uno/ARS/12000000/1200/300/1500/600/40.00/40.00/ok');
SELECT t.ok((SELECT bool_and(x ? 'project_id' AND x ? 'client_id' AND x ? 'owner_id' AND x ? 'period') FROM m, jsonb_array_elements(j -> 'retainers') x), 'retainers con ids y período');
SELECT t.eq('equipo: capacidad / cargadas / facturables por persona',
    (SELECT string_agg((x ->> 'name') || '=' || (x ->> 'capacity') || '/' || (x ->> 'logged') || '/' || (x ->> 'billable'), ',' ORDER BY ord) FROM m, jsonb_array_elements(j -> 'team') WITH ORDINALITY AS z(x, ord)),
    'Ana Dueña=7920/120/0,Beto Account=10560/180/180,Caro Especialista=10560/600/600,Dani Finanzas=10560/0/0,Eva Lectura=5280/0/0,Fede Diseño=10560/570/540');
SELECT t.ok((SELECT abs((x ->> 'utilization_pct')::float8 - 570.0 / 10560 * 100) < 1e-9 FROM m, jsonb_array_elements(j -> 'team') x WHERE x ->> 'name' = 'Fede Diseño'), 'utilización por persona');
SELECT t.ok((SELECT j ?& ARRAY['month', 'currency', 'missing_fx', 'mrr_cents', 'mrr_prev_cents', 'active_retainers', 'active_clients', 'revenue_cents', 'cost_cents',
                               'margin_cents', 'margin_pct', 'receivable_cents', 'overdue_cents', 'collected_cents', 'utilization_pct', 'billable_pct', 'churn_pct',
                               'mrr_series', 'clients', 'retainers', 'team'] FROM m), 'todas las claves del contrato');

-- mes pasado: utilización del mes completo; octubre: p1 900/1200 (75 %, ok), p3 fijo 30.000 ARS = 3.000 (cotización de octubre)
CREATE TEMP TABLE m_oct AS SELECT public.agency_metrics('2026-10-01') AS j;
GRANT SELECT ON m_oct TO authenticated;
SELECT t.eq('octubre: ingreso (p1 10.000 + p2 150.000 + p3 3.000 + p5 5.000)', (SELECT (j ->> 'revenue_cents')::bigint FROM m_oct), 168000::bigint);
SELECT t.eq('octubre: equipo con el mes completo (22 días hábiles)', (SELECT (x ->> 'capacity')::int FROM m_oct, jsonb_array_elements(j -> 'team') x WHERE x ->> 'name' = 'Caro Especialista'), 10560);
SELECT t.eq('octubre: horas de Caro en el mes', (SELECT (x ->> 'logged')::int FROM m_oct, jsonb_array_elements(j -> 'team') x WHERE x ->> 'name' = 'Caro Especialista'), 900);
SELECT t.eq('octubre: churn sin bajas', (SELECT (j ->> 'churn_pct')::float8 FROM m_oct), 0::float8);

-- sin cotización: missing_fx y no se inventa la conversión
SELECT t.as_postgres();
DELETE FROM public.fx_rate WHERE tenant_id = t.id('A');
SELECT t.as_m('a4');
SELECT t.eq('sin cotizaciones: missing_fx', (public.agency_metrics('2026-11-01') ->> 'missing_fx')::boolean, true);
SELECT t.eq('sin cotizaciones: MRR solo con lo que ya está en USD', (public.agency_metrics('2026-11-01') ->> 'mrr_cents')::bigint, 150000::bigint);

-- permisos
SELECT t.as_m('a2');
SELECT t.fails('SELECT public.agency_metrics(''2026-11-01'')', 'No tenés permiso para ver las finanzas', 'sin finanzas:view no hay métricas');

ROLLBACK;
