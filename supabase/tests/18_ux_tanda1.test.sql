-- Correcciones de la auditoría UX (tanda 1): mes en curso (ingreso y margen «a hoy»), por cobrar y vencido a fin de mes (as_of), pipeline mensual / puntual
-- (los cerrados cuentan aunque estén archivados), invitaciones pendientes fuera de la capacidad, rechazo de propuestas que actualiza la oportunidad
-- (app y portal), pausar un proyecto sin revalidar ajuste ni rollover, y fee_adjust_due que no avisa si el ajuste ya está en project_fee.
-- (la fixture de Fase 2 suma 60 minutos fuera de alcance de Caro el 11/11: costo de noviembre 14.060.)
-- Valores esperados: agency.profitabilityToDate, agency.pipelineStats y agency.utilization sobre estos mismos datos. Hoy = 2026-11-12 (40 % del mes).
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql
\ir _fixture_phase2.sql

CREATE FUNCTION t.r1(x jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN x IS NULL OR x = 'null'::jsonb THEN 'null' ELSE trim_scale(round((x #>> '{}')::numeric, 1))::text END $$;
GRANT EXECUTE ON FUNCTION t.r1(jsonb) TO authenticated;

-- ---------------------------------------------------------------- agency_metrics: mes en curso
SELECT t.as_m('a4');   -- finanzas:view
CREATE TEMP TABLE m AS SELECT public.agency_metrics('2026-11-20') AS j;
CREATE TEMP TABLE m_oct AS SELECT public.agency_metrics('2026-10-01') AS j;
CREATE TEMP TABLE m_sep AS SELECT public.agency_metrics('2026-09-01') AS j;
GRANT SELECT ON m, m_oct, m_sep TO authenticated;
SELECT t.eq('noviembre (en curso): 40 % del mes, ingreso a hoy = fijos × 40 % + lo que se cobra por hora entero (166.000 × 0,4 + 2.400)',
    (SELECT concat_ws('/', j ->> 'in_progress', j ->> 'elapsed_pct', j ->> 'revenue_cents', j ->> 'revenue_to_date_cents', j ->> 'cost_cents', j ->> 'margin_cents',
                      j ->> 'margin_to_date_cents', t.r1(j -> 'margin_pct'), t.r1(j -> 'margin_to_date_pct')) FROM m),
    'true/40/168400/68800/14060/154340/54740/91.7/79.6');
SELECT t.eq('rentabilidad por cliente a hoy (ingreso / margen / % a hoy), igual que home.js',
    (SELECT string_agg((x ->> 'name') || '=' || (x ->> 'revenue_to_date_cents') || '/' || (x ->> 'margin_to_date_cents') || '/' || t.r1(x -> 'margin_to_date_pct'), ',' ORDER BY o)
       FROM m, jsonb_array_elements(j -> 'clients') WITH ORDINALITY z(x, o)),
    'Cliente Dos=60000/55300/92.2,Cliente Uno=3840/-1440/-37.5,Cliente Tres=3360/-720/-21.4,Cliente Cuatro=1600/1600/100');
SELECT t.eq('octubre (cerrado): a hoy = mes completo, elapsed 100',
    (SELECT concat_ws('/', j ->> 'in_progress', j ->> 'elapsed_pct', j ->> 'revenue_cents', j ->> 'revenue_to_date_cents', j ->> 'margin_to_date_cents', t.r1(j -> 'margin_to_date_pct')) FROM m_oct),
    'false/100/168000/168000/153950/91.6');
SELECT t.eq('septiembre (sin costos): margen a hoy 100 %', (SELECT concat_ws('/', j ->> 'revenue_to_date_cents', t.r1(j -> 'margin_to_date_pct')) FROM m_sep), '150000/100');
SELECT t.eq('un mes futuro no está en curso', (SELECT (public.agency_metrics('2026-12-01') ->> 'in_progress') || '/' || (public.agency_metrics('2026-12-01') ->> 'elapsed_pct')), 'false/100');

-- as_of y por cobrar / vencido a esa fecha
SELECT t.eq('as_of: hoy en el mes actual, fin de mes en los pasados', (SELECT (m.j ->> 'as_of') || '/' || (o.j ->> 'as_of') || '/' || (s.j ->> 'as_of') FROM m, m_oct o, m_sep s), '2026-11-12/2026-10-31/2026-09-30');
SELECT t.eq('noviembre: por cobrar y vencido a hoy (como siempre)', (SELECT (j ->> 'receivable_cents') || '/' || (j ->> 'overdue_cents') || '/' || (j ->> 'collected_cents') FROM m), '105680/5680/54000');
SELECT t.eq('octubre: la factura X (emitida el 20/10, vencida el 25/10) estaba entera a fin de mes (el cobro es del 02/11); la Y no existía',
    (SELECT (j ->> 'receivable_cents') || '/' || (j ->> 'overdue_cents') || '/' || (j ->> 'collected_cents') FROM m_oct), '12100/12100/0');
SELECT t.eq('septiembre: nada emitido todavía', (SELECT (j ->> 'receivable_cents') || '/' || (j ->> 'overdue_cents') FROM m_sep), '0/0');
-- una factura emitida suma; anulada, no
SELECT t.set_id('i2', public.invoice_from_period(t.id('p2'), '2026-10-01'));
SELECT public.issue_invoice(t.id('i2'));
SELECT t.eq('una factura emitida hoy suma al por cobrar de noviembre (USD 1.500)', (public.agency_metrics('2026-11-01') ->> 'receivable_cents'), '255680');
SELECT t.eq('y no a octubre (se emitió después)', (public.agency_metrics('2026-10-01') ->> 'receivable_cents'), '12100');
SELECT public.void_invoice(t.id('i2'), 'prueba de anulación');
SELECT t.eq('anulada, deja de contar', (public.agency_metrics('2026-11-01') ->> 'receivable_cents'), '105680');
SELECT t.ok((SELECT j ?& ARRAY['as_of', 'in_progress', 'elapsed_pct', 'revenue_to_date_cents', 'margin_to_date_cents', 'margin_to_date_pct'] FROM m), 'claves nuevas de agency_metrics');

-- invitación pendiente: no cuenta para la capacidad ni la utilización (Eva, 1.200 min por semana)
SELECT t.as_postgres();
UPDATE public.member SET auth_user_id = NULL WHERE id = t.id('a5');
SELECT t.as_m('a4');
CREATE TEMP TABLE mp AS SELECT public.agency_metrics('2026-11-20') AS j;
GRANT SELECT ON mp TO authenticated;
SELECT t.eq('equipo sin la persona con la invitación pendiente', (SELECT jsonb_array_length(j -> 'team') FROM mp), 5);
SELECT t.ok((SELECT abs((j ->> 'utilization_pct')::float8 - 1530.0 / 50160 * 100) < 1e-9 AND abs((j ->> 'billable_pct')::float8 - 1320.0 / 50160 * 100) < 1e-9 FROM mp),
    'utilización sobre la capacidad de quienes ya entraron (55.440 − 5.280 = 50.160)');

-- ---------------------------------------------------------------- agency_reports
SELECT t.as_postgres();
INSERT INTO public.deal (tenant_id, title, company_name, stage, value_cents, currency, value_kind, owner_id, created_at, won_at, lost_at, lost_reason, archived_at) VALUES
    (t.id('A'), 'Sesión de fotos', 'Foto SA', 'lead', 10000000, 'ARS', 'one_off', t.id('a2'), '2026-11-08 13:00+00', NULL, NULL, NULL, NULL),
    (t.id('A'), 'Archivada y ganada', 'Win SA', 'won', 100000, 'USD', 'monthly', t.id('a2'), '2026-10-05 13:00+00', '2026-10-25 15:00+00', NULL, NULL, '2026-11-01 15:00+00'),
    (t.id('A'), 'Archivada y perdida', 'Loss SA', 'lost', 50000, 'USD', 'one_off', t.id('a2'), '2026-10-20 13:00+00', NULL, '2026-11-03 15:00+00', 'precio', '2026-11-04 15:00+00'),
    (t.id('A'), 'Archivada y abierta', 'Open SA', 'negotiation', 99999, 'USD', 'monthly', t.id('a2'), '2026-10-01 13:00+00', NULL, NULL, NULL, '2026-11-04 15:00+00'),
    (t.id('A'), 'Puntual ganado', 'Uno SA', 'won', 400000, 'USD', 'one_off', t.id('a2'), '2026-10-02 13:00+00', '2026-10-28 15:00+00', NULL, NULL, NULL);
SELECT t.as_m('a4');
CREATE TEMP TABLE r AS SELECT public.agency_reports('2026-10-15', '2026-11-12') AS j;
GRANT SELECT ON r TO authenticated;
SELECT t.eq('meses: en curso + ingreso, margen y % a hoy (el mes completo sigue igual)',
    (SELECT string_agg(concat_ws('/', x ->> 'period', x ->> 'in_progress', x ->> 'revenue_cents', x ->> 'revenue_to_date_cents', x ->> 'margin_cents', x ->> 'margin_to_date_cents',
                                 t.r1(x -> 'margin_pct'), t.r1(x -> 'margin_to_date_pct')), E'\n' ORDER BY o)
       FROM r, jsonb_array_elements(j -> 'months') WITH ORDINALITY z(x, o)),
    '2026-10-01/false/168000/168000/153950/153950/91.6/91.6' || E'\n' || '2026-11-01/true/168400/68800/154340/54740/91.7/79.6');
SELECT t.eq('pipeline: mensual y puntual separados; los cerrados cuentan aunque estén archivados (ganada y perdida archivadas); los archivados abiertos no',
    (SELECT concat_ws('/', x ->> 'open_count', x ->> 'open_monthly_cents', x ->> 'open_one_off_cents', x ->> 'weighted_monthly_cents', x ->> 'weighted_one_off_cents',
                      x ->> 'won_count', x ->> 'won_monthly_cents', x ->> 'won_one_off_cents', x ->> 'lost_count', t.r1(x -> 'win_rate_pct'), x ->> 'avg_days_to_close')
       FROM r, LATERAL (SELECT j -> 'pipeline' AS x) y),
    '4/260000/8000/101600/800/3/350000/400000/2/60/25');
SELECT t.eq('pipeline: sin open_cents / weighted_cents / won_cents', (SELECT string_agg(k, ',' ORDER BY k) FROM r, jsonb_object_keys(j -> 'pipeline') k),
    'avg_days_to_close,lost_count,open_count,open_monthly_cents,open_one_off_cents,weighted_monthly_cents,weighted_one_off_cents,win_rate_pct,won_count,won_monthly_cents,won_one_off_cents');
SELECT t.eq('personas del reporte (con horas en el rango)', (SELECT jsonb_array_length(j -> 'members') FROM r), 4);
SELECT t.as_postgres();
UPDATE public.member SET auth_user_id = NULL WHERE id = t.id('a6');
SELECT t.as_m('a4');
SELECT t.eq('con la invitación pendiente (Fede) deja de aparecer en las personas del reporte',
    (SELECT string_agg(x ->> 'name', ',' ORDER BY x ->> 'name') FROM jsonb_array_elements(public.agency_reports('2026-10-15', '2026-11-12') -> 'members') x), 'Ana Dueña,Beto Account,Caro Especialista');

-- ---------------------------------------------------------------- alertas: overallocated y fee_adjust_due
SELECT t.as_m('a1');
SELECT t.eq('overallocated: Fede (invitación pendiente) ya no; Caro sí',
    (SELECT string_agg(a ->> 'event_key', ',' ORDER BY a ->> 'event_key') FROM public.current_alerts() a WHERE a ->> 'rule' = 'overallocated'), 'overallocated:' || t.id('a3') || ':2026-11-09');
SELECT t.eq('fee_adjust_due de Retainer Dos (ajuste el 20/11, en 8 días)', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'fee_adjust_due'), 1);
SELECT t.as_postgres();
INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason) VALUES (t.id('A'), t.id('p2'), '2026-10-01', 160000, 'ajuste anterior');
SELECT t.as_m('a1');
SELECT t.eq('un ajuste de un mes anterior al del próximo ajuste no lo apaga', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'fee_adjust_due'), 1);
SELECT t.as_postgres();
INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason) VALUES (t.id('A'), t.id('p2'), '2026-11-01', 170000, 'ajuste USD');
SELECT t.as_m('a1');
SELECT t.eq('con una fila de project_fee del mes del ajuste (o posterior) ya no avisa', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'fee_adjust_due'), 0);

-- ---------------------------------------------------------------- pausar un proyecto
-- Un retainer que quedó con rollover capped sin tope (lo dejamos así saltando el disparador, como un dato viejo) se pausa sin revalidar nada;
-- tocar esos campos sí vuelve a validar.
SELECT t.as_postgres();
ALTER TABLE public.project DISABLE TRIGGER b_project_guard;
ALTER TABLE public.project DROP CONSTRAINT project_rollover_cap_required;
ALTER TABLE public.project DROP CONSTRAINT project_adjust_pct_required;
UPDATE public.project SET rollover = 'capped', rollover_cap_minutes = NULL, adjust_index = 'fixed_pct', adjust_pct = NULL WHERE id = t.id('p1');
ALTER TABLE public.project ENABLE TRIGGER b_project_guard;
SELECT t.as_m('a2');
UPDATE public.project SET status = 'paused' WHERE id = t.id('p1');
SELECT t.eq('pausar no valida ajuste ni rollover', t.val($$SELECT status FROM public.project WHERE id = '$$ || t.id('p1') || $$'$$), 'paused');
UPDATE public.project SET status = 'active', name = 'Retainer Uno (reactivado)' WHERE id = t.id('p1');
SELECT t.eq('ni reactivar ni cambiar el nombre', t.val($$SELECT status || '/' || name FROM public.project WHERE id = '$$ || t.id('p1') || $$'$$), 'active/Retainer Uno (reactivado)');
UPDATE public.project SET status = 'cancelled' WHERE id = t.id('p1');
SELECT t.eq('ni cancelar', t.val($$SELECT status FROM public.project WHERE id = '$$ || t.id('p1') || $$'$$), 'cancelled');
UPDATE public.project SET rollover = 'none', adjust_index = 'none' WHERE id = t.id('p1');
SELECT t.fails($$UPDATE public.project SET rollover = 'capped' WHERE id = '$$ || t.id('p1') || $$'$$, 'Indicá el tope de horas', 'tocar el rollover sí valida el tope');
SELECT t.fails($$UPDATE public.project SET adjust_index = 'fixed_pct' WHERE id = '$$ || t.id('p1') || $$'$$, 'Indicá el porcentaje de ajuste', 'tocar el ajuste sí valida el porcentaje');
SELECT t.fails($$INSERT INTO public.project (client_id, name, kind, rollover) VALUES ('$$ || t.id('c1') || $$', 'Nuevo', 'retainer', 'capped')$$, 'Indicá el tope de horas', 'al crear se valida todo');

ROLLBACK;
