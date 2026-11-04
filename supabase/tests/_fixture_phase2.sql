-- Fixture de Fase 2 (se incluye después de _setup.sql y _fixture_metrics.sql; hoy = 2026-11-12, jueves; semana actual = lunes 2026-11-09).
-- Los valores esperados de 15_reports y 16_alerts_phase2 salen de correr js/data/agency.js y js/data/alerts.js con estos mismos datos.
--  Oportunidades (A): d1 Andes Outdoor (proposal, USD 1.800/mes, dueño a2, creada 20/10, cierre previsto 10/11, sin actividad)
--                     d2 Inmobiliaria Norte (lead, ARS 700.000, sin dueño, creada 05/11) · d3 upsell de Cliente Uno (qualified, ARS 300.000, dueño a3,
--                     creada 01/10, actividad 01/11) · d4 TechNova ganada el 20/10 (USD 2.500, creada 15/09) · d5 Café Sur perdida el 02/11
--                     (USD 3.000, creada 01/10) · d6 vieja ganada en febrero y archivada.
--  Propuestas: pr1 de d1 vista el 07/11, válida hasta el 14/11 · pr2 a Cliente Dos sin oportunidad, enviada, venció el 10/11.
--  Contenidos: ci1 Cliente Uno esperando al cliente desde el 05/11 (a3, se publica el 13/11) · ci2 Cliente Uno con cambios pedidos (a6)
--              · ci3 Cliente Tres en producción sin asignar (se tenía que publicar el 10/11) · ci4 Cliente Uno aprobada (hoy).
--  Capacidad: a3 2.700 min la semana del 09/11 (capacidad 2.400) · a6 2.500 la del 16/11 · a2 justo 2.400.
SELECT t.as_postgres();
INSERT INTO public.deal (id, tenant_id, title, client_id, company_name, source, stage, value_cents, currency, value_kind, expected_close_on, owner_id,
                         won_at, lost_at, lost_reason, archived_at, created_at) VALUES
    (t.set_id('d1', gen_random_uuid()), t.id('A'), 'Retainer de performance', NULL, 'Andes Outdoor', 'referral', 'proposal', 180000, 'USD', 'monthly', '2026-11-10', t.id('a2'),
     NULL, NULL, NULL, NULL, '2026-10-20 13:00+00'),
    (t.set_id('d2', gen_random_uuid()), t.id('A'), 'SEO y contenidos', NULL, 'Inmobiliaria Norte', 'event', 'lead', 70000000, 'ARS', 'monthly', NULL, NULL,
     NULL, NULL, NULL, NULL, '2026-11-05 13:00+00'),
    (t.set_id('d3', gen_random_uuid()), t.id('A'), 'Sumar TikTok', t.id('c1'), NULL, 'other', 'qualified', 30000000, 'ARS', 'monthly', NULL, t.id('a3'),
     NULL, NULL, NULL, NULL, '2026-10-01 13:00+00'),
    (t.set_id('d4', gen_random_uuid()), t.id('A'), 'Paid acquisition B2B', NULL, 'TechNova', 'partner', 'won', 250000, 'USD', 'monthly', NULL, t.id('a2'),
     '2026-10-20 15:00+00', NULL, NULL, NULL, '2026-09-15 13:00+00'),
    (t.set_id('d5', gen_random_uuid()), t.id('A'), 'Rediseño de marca', NULL, 'Café Sur', 'referral', 'lost', 300000, 'USD', 'one_off', NULL, t.id('a2'),
     NULL, '2026-11-02 15:00+00', 'precio', NULL, '2026-10-01 13:00+00'),
    (t.set_id('d6', gen_random_uuid()), t.id('A'), 'Google Ads viejo', NULL, 'Veterinaria', 'web', 'won', 100000, 'ARS', 'monthly', NULL, t.id('a2'),
     '2026-02-01 15:00+00', NULL, NULL, '2026-03-01 15:00+00', '2026-01-01 13:00+00');
INSERT INTO public.activity (tenant_id, deal_id, author_id, kind, body, happened_at) VALUES
    (t.id('A'), t.id('d3'), t.id('a3'), 'call', 'Quieren probar TikTok en verano.', '2026-11-01 15:00+00');

INSERT INTO public.proposal (id, tenant_id, deal_id, client_id, title, status, currency, valid_until, sent_at, viewed_at, created_at) VALUES
    (t.set_id('pr1', gen_random_uuid()), t.id('A'), t.id('d1'), NULL, 'Performance para Andes Outdoor', 'viewed', 'USD', '2026-11-14',
     '2026-11-06 12:00+00', '2026-11-07 12:00+00', '2026-11-06 11:00+00'),
    (t.set_id('pr2', gen_random_uuid()), t.id('A'), NULL, t.id('c2'), 'Ampliación de Cliente Dos', 'sent', 'USD', '2026-11-10',
     '2026-10-27 12:00+00', NULL, '2026-10-27 11:00+00');
INSERT INTO public.proposal_item (tenant_id, proposal_id, position, kind, title, quantity, unit_cents, hours_minutes, rollover, duration_months) VALUES
    (t.id('A'), t.id('pr1'), 0, 'retainer', 'Performance Google + Meta', 1, 150000, 2400, 'next_month', 3),
    (t.id('A'), t.id('pr1'), 1, 'one_off', 'Setup y auditoría inicial', 1, 90000, 960, 'none', NULL),
    (t.id('A'), t.id('pr2'), 0, 'retainer', 'Más horas', 1, 50000, 300, 'none', NULL);

INSERT INTO public.content_item (id, tenant_id, client_id, title, channel, format, publish_on, publish_time, status, copy, asset_url, assigned_to,
                                 sent_to_client_at, approved_at, approved_by_name, created_at) VALUES
    (t.set_id('ci1', gen_random_uuid()), t.id('A'), t.id('c1'), 'Pan dulce: preventa', 'instagram', 'post', '2026-11-13', '18:00', 'client_review',
     'Ya podés reservar tu pan dulce.', 'https://drive.example.com/a', t.id('a3'), '2026-11-05 13:00+00', NULL, NULL, '2026-11-01 12:00+00'),
    (t.set_id('ci2', gen_random_uuid()), t.id('A'), t.id('c1'), 'Video receta: budín', 'tiktok', 'video', '2026-11-20', NULL, 'changes_requested',
     'Receta del budín.', NULL, t.id('a6'), '2026-11-06 13:00+00', NULL, NULL, '2026-11-02 12:00+00'),
    (t.set_id('ci3', gen_random_uuid()), t.id('A'), t.id('c3'), 'Reel: amanecer', 'instagram', 'reel', '2026-11-10', NULL, 'in_progress',
     NULL, NULL, NULL, NULL, NULL, NULL, '2026-11-03 12:00+00'),
    (t.set_id('ci4', gen_random_uuid()), t.id('A'), t.id('c1'), 'Promo medialunas', 'instagram', 'carousel', '2026-11-12', '09:00', 'approved',
     '¡Volvieron las medialunas!', 'https://drive.example.com/b', t.id('a3'), '2026-11-04 13:00+00', '2026-11-06 13:00+00', 'Ana López', '2026-10-30 12:00+00');

INSERT INTO public.allocation (tenant_id, member_id, project_id, week_start, minutes) VALUES
    (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-09', 1800), (t.id('A'), t.id('a3'), t.id('p2'), '2026-11-09', 900),
    (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-16', 600),
    (t.id('A'), t.id('a6'), t.id('p2'), '2026-11-16', 2500),
    (t.id('A'), t.id('a2'), t.id('p3'), '2026-11-09', 2400);

-- tarea fuera de alcance con horas (sobreservicio de Cliente Uno en noviembre)
INSERT INTO public.task (id, tenant_id, project_id, title, assigned_to, out_of_scope) VALUES
    (t.set_id('tk_oos', gen_random_uuid()), t.id('A'), t.id('p1'), 'Pedido fuera de alcance', t.id('a3'), true);
INSERT INTO public.time_entry (tenant_id, member_id, project_id, task_id, date, minutes, billable) VALUES
    (t.id('A'), t.id('a3'), t.id('p1'), t.id('tk_oos'), '2026-11-11', 60, false);
