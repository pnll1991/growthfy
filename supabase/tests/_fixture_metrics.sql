-- Fixture de métricas y alertas (se incluye después de _setup.sql; hoy = 2026-11-12, mes = 2026-11).
-- Los valores esperados están calculados a mano con las reglas de js/data/agency.js y js/data/alerts.js (ver 06_metrics y 07_alerts).
--  Agencia A: base ARS, reporte USD. USD = 1000 ARS desde 2026-10-01 y 1250 desde 2026-11-01. Condición fiscal RI.
--  c1 Cliente Uno (activo desde 09-01): p1 retainer ARS, 20 h, rollover next_month, fee 100.000 → 120.000 desde noviembre.
--  c2 Cliente Dos (USD, activo desde 06-01): p2 retainer USD 1.500, 10 h, rollover capped 1 h, fin 2026-12-01, ajuste usd el 2026-11-20, dueño a2.
--  c3 Cliente Tres (activo desde 10-15): p3 puntual fijo ARS 90.000 (15/10 → 20/12, 3 meses), presupuesto 3 h, dueño a3;
--                                       p4 puntual por hora ARS 20.000/h.
--  c4 Cliente Cuatro (desde 03-01, baja el 2026-11-05): p5 retainer cancelado ARS 50.000 hasta 2026-11-05.
--  c5 Cliente Cinco (onboarding desde 11-01, sin proyectos) · c6 Cliente Seis (onboarding desde 10-20, dueño a2).
SELECT t.as_postgres();
UPDATE public.tenant_settings SET tax_condition = 'RI' WHERE tenant_id = t.id('A');
INSERT INTO public.fx_rate (tenant_id, currency, on_date, rate) VALUES (t.id('A'), 'USD', '2026-10-01', 1000), (t.id('A'), 'USD', '2026-11-01', 1250);

UPDATE public.project SET rollover = 'next_month' WHERE id = t.id('p1');
INSERT INTO public.client (id, tenant_id, name, tax_condition, currency, status, owner_id, started_on, churned_on) VALUES
    (t.set_id('c2', gen_random_uuid()), t.id('A'), 'Cliente Dos', 'EXTERIOR', 'USD', 'active', t.id('a2'), '2026-06-01', NULL),
    (t.set_id('c3', gen_random_uuid()), t.id('A'), 'Cliente Tres', 'RI', 'ARS', 'active', t.id('a2'), '2026-10-15', NULL),
    (t.set_id('c4', gen_random_uuid()), t.id('A'), 'Cliente Cuatro', 'MONO', 'ARS', 'churned', t.id('a2'), '2026-03-01', '2026-11-05'),
    (t.set_id('c5', gen_random_uuid()), t.id('A'), 'Cliente Cinco', 'RI', 'ARS', 'onboarding', t.id('a2'), '2026-11-01', NULL),
    (t.set_id('c6', gen_random_uuid()), t.id('A'), 'Cliente Seis', 'RI', 'ARS', 'onboarding', t.id('a2'), '2026-10-20', NULL);
INSERT INTO public.project (id, tenant_id, client_id, name, kind, status, currency, fee_cents, pricing, hourly_rate_cents, hours_budget_minutes,
                            rollover, rollover_cap_minutes, adjust_index, next_adjust_on, start_on, end_on, owner_id) VALUES
    (t.set_id('p2', gen_random_uuid()), t.id('A'), t.id('c2'), 'Retainer Dos', 'retainer', 'active', 'USD', 150000, 'fixed', NULL, 600, 'capped', 60, 'usd', '2026-11-20', '2026-06-01', '2026-12-01', t.id('a2')),
    (t.set_id('p3', gen_random_uuid()), t.id('A'), t.id('c3'), 'Diseño web', 'one_off', 'active', 'ARS', 9000000, 'fixed', NULL, 180, 'none', NULL, 'none', NULL, '2026-10-15', '2026-12-20', t.id('a3')),
    (t.set_id('p4', gen_random_uuid()), t.id('A'), t.id('c3'), 'Soporte por hora', 'one_off', 'active', 'ARS', 0, 'hourly', 2000000, NULL, 'none', NULL, 'none', NULL, '2026-11-01', NULL, t.id('a2')),
    (t.set_id('p5', gen_random_uuid()), t.id('A'), t.id('c4'), 'Retainer Cuatro', 'retainer', 'cancelled', 'ARS', 5000000, 'fixed', NULL, 900, 'none', NULL, 'none', NULL, '2026-03-01', '2026-11-05', t.id('a2'));

-- fee de noviembre del retainer p1 (ajuste)
SELECT t.as_m('a1');
SELECT public.apply_fee_adjustment(t.id('p1'), '2026-11-01', 12000000, 'ajuste IPC');
SELECT t.as_postgres();

-- horas (snapshot del costo de cada persona: a1 12.000, a2 9.000, a3 6.000, a6 4.500 ARS/h)
INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes, billable) VALUES
    (t.id('A'), t.id('a3'), t.id('p1'), '2026-10-08', 900, true),
    (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-03', 300, true),
    (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-10', 300, true),
    (t.id('A'), t.id('a6'), t.id('p2'), '2026-10-10', 540, true),
    (t.id('A'), t.id('a6'), t.id('p2'), '2026-11-04', 450, true),
    (t.id('A'), t.id('a6'), t.id('p4'), '2026-11-05', 90, true),
    (t.id('A'), t.id('a6'), t.id('p4'), '2026-11-06', 30, false),
    (t.id('A'), t.id('a1'), t.id('p_internal_A'), '2026-11-11', 120, true),
    (t.id('A'), t.id('a2'), t.id('p3'), '2026-11-09', 180, true);

-- gastos
INSERT INTO public.expense (tenant_id, client_id, project_id, kind, description, date, amount_cents, currency, pass_through) VALUES
    (t.id('A'), t.id('c3'), t.id('p3'), 'freelancer', 'Diseñador freelance', '2026-11-08', 1500000, 'ARS', false),
    (t.id('A'), t.id('c1'), t.id('p1'), 'ad_spend', 'Pauta Meta (pass-through)', '2026-11-02', 50000000, 'ARS', true),
    (t.id('A'), t.id('c2'), NULL, 'tool', 'Herramienta del cliente', '2026-11-03', 2000, 'USD', false),
    (t.id('A'), t.id('c3'), t.id('p3'), 'freelancer', 'Octubre (otro mes)', '2026-10-20', 999999, 'ARS', false),
    (t.id('A'), NULL, NULL, 'tool', 'Suscripción de la agencia', '2026-11-01', 100000, 'ARS', false);

-- facturas: X = fee de octubre de p1 (A, 21 %), vencida el 25/10, cobrada en parte; Y = USD 1.500 a Cliente Dos, al día, cobrada en parte
SELECT t.as_m('a4');
SELECT t.set_id('invX', public.invoice_from_period(t.id('p1'), '2026-10-01'));
UPDATE public.invoice SET issue_date = '2026-10-20', due_date = '2026-10-25' WHERE id = t.id('invX');
SELECT public.issue_invoice(t.id('invX'));
SELECT public.record_payment(t.id('invX'), '2026-11-02', 5000000, NULL, 'transfer', NULL, NULL, gen_random_uuid());
INSERT INTO public.invoice (id, client_id, currency, tax_pct, issue_date, due_date) VALUES (t.set_id('invY', gen_random_uuid()), t.id('c2'), 'USD', 0, '2026-11-10', '2026-11-25');
INSERT INTO public.invoice_line (invoice_id, description, unit_cents) VALUES (t.id('invY'), 'Servicios de noviembre', 150000);
SELECT public.issue_invoice(t.id('invY'));
SELECT public.record_payment(t.id('invY'), '2026-11-11', 50000, NULL, 'transfer', NULL, NULL, gen_random_uuid());

-- tareas de la dueña: una vencida y otra vencida pero hecha
SELECT t.as_postgres();
INSERT INTO public.task (id, tenant_id, project_id, title, assigned_to, end_date, status) VALUES
    (t.set_id('tk_over', gen_random_uuid()), t.id('A'), t.id('p1'), 'Revisar propuesta', t.id('a1'), '2026-11-10', 'pending'),
    (t.set_id('tk_done', gen_random_uuid()), t.id('A'), t.id('p1'), 'Ya hecha', t.id('a1'), '2026-11-01', 'done');
