BEGIN;
\ir _setup.sql

-- Una hora de ARS 150.000 cuesta USD 100 el día 7 y USD 150 el día 1.
SELECT t.as_postgres();
INSERT INTO public.fx_rate (tenant_id, currency, on_date, rate) VALUES
    (t.id('A'), 'USD', '2026-11-01', 1000), (t.id('A'), 'USD', '2026-11-07', 1500);
UPDATE public.member SET cost_rate_cents = 15000000 WHERE id = t.id('a3');
INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes, billable)
VALUES (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-07', 60, true);

SELECT t.as_m('a4');
CREATE TEMP TABLE same_month AS SELECT
    public.agency_metrics('2026-11-01') AS h,
    public.agency_reports('2026-11-01', '2026-11-12') AS rep,
    public.agency_profitability('2026-11-01', '2026-11-12', t.id('c1')) -> 'months' -> 0 AS c,
    public.agency_profitability('2026-11-01', '2026-11-12', NULL, t.id('p1')) -> 'months' -> 0 AS p;
SELECT t.eq('cuatro pantallas con el costo del día del trabajo', (SELECT concat_ws('/', h ->> 'cost_cents',
    rep #>> '{months,0,cost_cents}', c ->> 'cost', p ->> 'cost') FROM same_month), '10000/10000/10000/10000');
SELECT t.ok((SELECT h -> 'margin_to_date_cents' = rep #> '{months,0,margin_to_date_cents}' AND
    h -> 'margin_to_date_cents' = c -> 'margin_to_date' AND c -> 'margin_to_date' = p -> 'margin_to_date'
    AND rep #> '{clients,0,margin_to_date_cents}' = c -> 'margin_to_date'
    AND rep #> '{clients,0,revenue_to_date_cents}' = c -> 'revenue_to_date'
    AND p -> 'margin_to_date' <> p -> 'margin' FROM same_month), 'el ingreso a la fecha prorratea el fee en las cuatro pantallas');
SELECT t.eq('una cotización vigente no genera avisos de rentabilidad', (SELECT p -> 'missing_rates' FROM same_month), '[]'::jsonb);
SELECT t.eq('el rango empieza y termina en meses completos', (public.agency_profitability('2026-10-31', '2026-11-01', t.id('c1')) #>> '{months,0,period}'), '2026-10-01');

-- Dos importes de 800 centavos de ARS se redondean a un centavo de USD cada uno.
SELECT t.as_postgres();
UPDATE public.member SET cost_rate_cents = 800 WHERE id = t.id('a3');
INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes, billable) VALUES
    (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-08', 60, true),
    (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-08', 60, false),
    (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-02', 60, true);
INSERT INTO public.expense (tenant_id, client_id, project_id, description, amount_cents, currency, date, pass_through) VALUES
    (t.id('A'), t.id('c1'), t.id('p1'), 'Equipo externo', 10000, 'ARS', '2026-11-02', false),
    (t.id('A'), t.id('c1'), NULL, 'Gasto del cliente', 400, 'USD', '2026-11-03', false),
    (t.id('A'), t.id('c1'), t.id('p1'), 'Pauta', 600, 'USD', '2026-11-08', true);
SELECT t.as_m('a4');
SELECT t.eq('se convierte y redondea cada registro, también los no facturables', public.agency_profitability('2026-11-01', '2026-11-12', t.id('c1')) #>> '{months,0,labor}', '10003');
SELECT t.eq('el gasto sin proyecto solo cuenta para el cliente y la agencia', public.agency_profitability('2026-11-01', '2026-11-12', t.id('c1')) #>> '{months,0,expenses}', '410');
SELECT t.eq('el proyecto excluye el gasto sin proyecto y la pauta', public.agency_profitability('2026-11-01', '2026-11-12', NULL, t.id('p1')) #>> '{months,0,expenses}', '10');
SELECT t.eq('el total de agencia coincide con Inicio', public.agency_profitability('2026-11-01', '2026-11-12') #>> '{months,0,cost}', public.agency_metrics('2026-11-01') ->> 'cost_cents');

-- El cierre del mes tiene cotización, pero el día 2 no. Ni el gasto ni las horas pueden usar el cambio futuro.
SELECT t.as_postgres();
DELETE FROM public.fx_rate WHERE tenant_id = t.id('A') AND on_date = '2026-11-01';
SELECT t.as_m('a4');
CREATE TEMP TABLE fx AS SELECT '[{"currency":"USD","date":"2026-11-02"}]'::jsonb AS expected;
SELECT t.eq('Inicio indica el día y la moneda que faltan una sola vez', public.agency_metrics('2026-11-01') -> 'missing_rates', (SELECT expected FROM fx));
SELECT t.eq('Reportes identifica la fecha sin cotización', public.agency_reports('2026-11-01', '2026-11-12') #> '{months,0,missing_rates}', (SELECT expected FROM fx));
SELECT t.eq('Clientes identifica la fecha sin cotización', public.agency_profitability('2026-11-01', '2026-11-12', t.id('c1')) #> '{months,0,missing_rates}', (SELECT expected FROM fx));
SELECT t.eq('Proyectos identifica la fecha sin cotización', public.agency_profitability('2026-11-01', '2026-11-12', NULL, t.id('p1')) #> '{months,0,missing_rates}', (SELECT expected FROM fx));
SELECT t.eq('se omiten solo los importes afectados', public.agency_profitability('2026-11-01', '2026-11-12', NULL, t.id('p1')) #>> '{months,0,cost}', '10002');
SELECT t.fails($$SELECT public.agency_profitability('2026-01-01','2029-01-01')$$, '36 meses', 'rango acotado');
SELECT t.fails($$SELECT public.agency_profitability('2026-11-01','2026-11-30', t.id('c1'), t.id('p1'))$$, 'cliente o un proyecto', 'solo un alcance');
SELECT t.fails($$SELECT public.agency_profitability('2026-11-01','2026-11-30', t.id('cb1'))$$, 'no existe', 'otra agencia, cliente inaccesible');
SELECT t.fails($$SELECT public.agency_profitability('2026-11-01','2026-11-30', NULL, t.id('pb1'))$$, 'no existe', 'otra agencia, proyecto inaccesible');
SELECT t.fails($$SELECT public.agency_profitability('2026-11-01','2026-11-30', NULL, t.id('p_internal_A'))$$, 'no existe', 'el proyecto interno no entra en la rentabilidad');
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.agency_profitability('2026-11-01','2026-11-30')$$, 'permiso', 'sin finanzas no hay rentabilidad');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.agency_profitability('2026-11-01','2026-11-30')$$, 'permission denied', 'anónimo no puede consultar rentabilidad');
ROLLBACK;
