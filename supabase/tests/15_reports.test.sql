-- agency_reports('2026-10-01', '2026-11-30') sobre _fixture_metrics + _fixture_phase2. Los valores esperados salen de correr
-- buildAgencyReports (js/modules/reports.js, con agency.js) con los mismos datos; los porcentajes se comparan con un decimal (r1 del front).
-- Incluye el retainer cancelado de Cliente Cuatro (corre hasta el 05/11): cuenta en el MRR de octubre y noviembre (agency.retainerCounts),
-- su baja es contracción y no churn de MRR en noviembre, y su cliente es el churn del mes.
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql
\ir _fixture_phase2.sql

CREATE FUNCTION t.r1(x jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN x IS NULL OR x = 'null'::jsonb THEN 'null' ELSE trim_scale(round((x #>> '{}')::numeric, 1))::text END $$;
GRANT EXECUTE ON FUNCTION t.r1(jsonb) TO authenticated;
SELECT t.as_m('a4');   -- finanzas:view
CREATE TEMP TABLE r AS SELECT public.agency_reports('2026-10-15', '2026-11-12') AS j;
GRANT SELECT ON r TO authenticated;

SELECT t.eq('forma: claves de primer nivel', (SELECT string_agg(k, ',' ORDER BY k) FROM r, jsonb_object_keys(j) k), 'clients,currency,members,missing_fx,months,pipeline');
SELECT t.eq('moneda de reporte; falta la cotización de septiembre (MRR del mes anterior al rango, historia)', (SELECT (j ->> 'currency') || '/' || (j ->> 'missing_fx') FROM r), 'USD/true');
SELECT t.eq('meses (rango en meses completos): ingreso/costo/margen/margen %/MRR/nuevo/expansión/contracción/churned/clientes al inicio/bajas/churn %/horas/facturables/realización %',
    (SELECT string_agg(concat_ws('/', x ->> 'period', x ->> 'revenue_cents', x ->> 'cost_cents', x ->> 'margin_cents', t.r1(x -> 'margin_pct'), x ->> 'mrr_cents', x ->> 'mrr_new_cents',
                                 x ->> 'mrr_expansion_cents', x ->> 'mrr_contraction_cents', x ->> 'mrr_churned_cents', x ->> 'clients_start', x ->> 'clients_lost', t.r1(x -> 'churn_pct'),
                                 x ->> 'logged_minutes', x ->> 'billable_minutes', t.r1(x -> 'realization_pct')), E'\n' ORDER BY o)
       FROM r, jsonb_array_elements(j -> 'months') WITH ORDINALITY z(x, o)),
    '2026-10-01/168000/14050/153950/91.6/165000/15000/0/0/0/3/0/0/1440/1440/386.2' || E'\n' ||
    '2026-11-01/168400/14060/154340/91.7/163600/0/0/1400/0/5/1/20/1410/1320/481.1');
SELECT t.eq('clientes (mayor ingreso primero): estado/meses activos/ingreso/margen/margen %/LTV/MRR promedio/sobreservicio',
    (SELECT string_agg(concat_ws('/', x ->> 'name', x ->> 'status', x ->> 'months_active', x ->> 'revenue_cents', x ->> 'margin_cents', t.r1(x -> 'margin_pct'), x ->> 'ltv_cents',
                                 x ->> 'avg_mrr_cents', x ->> 'overservice_minutes'), E'\n' ORDER BY o)
       FROM r, jsonb_array_elements(j -> 'clients') WITH ORDINALITY z(x, o)),
    concat_ws(E'\n', 'Cliente Dos/active/6/300000/291250/97.1/891250/150000/0', 'Cliente Uno/active/3/19600/5320/27.1/5320/6533/60',
                     'Cliente Cuatro/churned/9/9000/9000/100/9000/1000/0', 'Cliente Tres/active/2/7800/2720/34.9/2720/0/0',
                     'Cliente Cinco/onboarding/1/0/0/null/0/0/0', 'Cliente Seis/onboarding/2/0/0/null/0/0/0'));
SELECT t.ok((SELECT bool_and(x ?& ARRAY['client_id', 'name', 'status', 'started_on', 'months_active', 'revenue_cents', 'margin_cents', 'margin_pct', 'ltv_cents', 'avg_mrr_cents', 'overservice_minutes'])
               FROM r, jsonb_array_elements(j -> 'clients') x), 'cada cliente con las claves del contrato');
SELECT t.eq('personas con horas en el rango (más horas primero): cargadas/facturables/costo/valor estándar/realizado',
    (SELECT string_agg(concat_ws('/', x ->> 'name', x ->> 'logged_minutes', x ->> 'billable_minutes', x ->> 'cost_cents', x ->> 'billable_value_cents', x ->> 'realized_cents'), E'\n' ORDER BY o)
       FROM r, jsonb_array_elements(j -> 'members') WITH ORDINALITY z(x, o)),
    concat_ws(E'\n', 'Caro Especialista/1560/1500/14280/46000/19600', 'Fede Diseño/1110/1080/7470/24300/302400', 'Beto Account/180/180/2160/6000/2400', 'Ana Dueña/120/0/1920/0/0'));
SELECT t.eq('pipeline: abiertos / valor mensual y puntual / ponderado / ganados / valor ganado / perdidos / win rate / días al cierre (mensual y puntual separados)',
    (SELECT concat_ws('/', x ->> 'open_count', x ->> 'open_monthly_cents', x ->> 'open_one_off_cents', x ->> 'weighted_monthly_cents', x ->> 'weighted_one_off_cents',
                      x ->> 'won_count', x ->> 'won_monthly_cents', x ->> 'won_one_off_cents', x ->> 'lost_count', t.r1(x -> 'win_rate_pct'), x ->> 'avg_days_to_close')
       FROM r, LATERAL (SELECT j -> 'pipeline' AS x) y), '3/260000/0/101600/0/1/250000/0/1/50/34');

-- sin internos: el cliente interno no aparece y sus horas solo cuentan para la persona
SELECT t.eq('el cliente interno no aparece', (SELECT count(*)::int FROM r, jsonb_array_elements(j -> 'clients') x WHERE x ->> 'client_id' = t.id('internal_A')::text), 0);

-- validaciones y permisos
SELECT t.fails($$SELECT public.agency_reports('2026-11-01', '2026-10-01')$$, 'rango de fechas válido', 'rango invertido');
SELECT t.fails($$SELECT public.agency_reports('2023-01-01', '2026-11-01')$$, 'hasta 36 meses', 'rango demasiado largo');
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.agency_reports('2026-10-01', '2026-11-30')$$, 'No tenés permiso para ver los reportes', 'sin finanzas:view no hay reportes');
SELECT t.as_m('b1');
SELECT t.eq('B no ve nada de A en sus reportes', (SELECT jsonb_array_length(j -> 'clients') || '/' || (j #>> '{pipeline,open_count}') FROM (SELECT public.agency_reports('2026-10-01', '2026-11-30') AS j) x), '1/0');

ROLLBACK;
