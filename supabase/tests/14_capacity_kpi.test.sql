-- Capacidad (allocation: semana desde un lunes, 0–10080 minutos, única por persona/proyecto/semana; ver con equipo:view o la propia, planificar
-- con capacidad:manage) y KPIs por cliente (kpi_snapshot: período día 1, único por cliente/mes/canal; ver con clientes:view, cargar con
-- clientes:manage). Aislamiento entre agencias.
BEGIN;
\ir _setup.sql

SELECT t.as_m('b1');
INSERT INTO public.allocation (member_id, project_id, week_start, minutes) VALUES (t.id('b1'), t.id('pb1'), '2026-11-09', 600);
INSERT INTO public.kpi_snapshot (client_id, period, channel, spend_cents) VALUES (t.id('cb1'), '2026-10-01', 'meta', 1);

-- ---------------------------------------------------------------- capacidad
SELECT t.as_m('a2');   -- account: capacidad:manage
INSERT INTO public.allocation (member_id, project_id, week_start, minutes, note) VALUES
    (t.id('a3'), t.id('p1'), '2026-11-09', 1800, '  foco en Cliente Uno '), (t.id('a6'), t.id('p1'), '2026-11-09', 600, NULL), (t.id('a2'), t.id('p1'), '2026-11-16', 0, NULL);
SELECT t.eq('se planifica por semana (nota sin espacios)', t.val($$SELECT note FROM public.allocation WHERE member_id = '$$ || t.id('a3') || $$'$$), 'foco en Cliente Uno');
SELECT t.fails($$INSERT INTO public.allocation (member_id, project_id, week_start, minutes) VALUES ('$$ || t.id('a3') || $$', '$$ || t.id('p1') || $$', '2026-11-10', 60)$$,
    'tiene que empezar un lunes', 'la semana empieza un lunes');
SELECT t.fails($$INSERT INTO public.allocation (member_id, project_id, week_start, minutes) VALUES ('$$ || t.id('a3') || $$', '$$ || t.id('p1') || $$', '2026-11-23', 10081)$$,
    'van de 0 a 168', 'más de 168 h en una semana');
SELECT t.fails($$INSERT INTO public.allocation (member_id, project_id, week_start, minutes) VALUES ('$$ || t.id('a3') || $$', '$$ || t.id('p1') || $$', '2026-11-09', 60)$$,
    'allocation_uniq', 'una fila por persona, proyecto y semana');
SELECT t.fails($$INSERT INTO public.allocation (member_id, project_id, week_start, minutes) VALUES ('$$ || t.id('a3') || $$', '$$ || t.id('pb1') || $$', '2026-11-23', 60)$$,
    'El proyecto no existe en esta agencia', 'proyecto de B');
SELECT t.fails($$INSERT INTO public.allocation (member_id, project_id, week_start, minutes) VALUES ('$$ || t.id('b1') || $$', '$$ || t.id('p1') || $$', '2026-11-23', 60)$$,
    'La persona no existe en esta agencia', 'persona de B');
SELECT t.eq('A no ve la planificación de B', t.cnt('SELECT 1 FROM public.allocation'), 3);
UPDATE public.allocation SET minutes = 2000 WHERE member_id = t.id('a3');
SELECT t.eq('capacidad:manage edita', t.val($$SELECT minutes FROM public.allocation WHERE member_id = '$$ || t.id('a3') || $$'$$), '2000');

SELECT t.as_m('a3');   -- especialista: equipo:view, sin capacidad:manage
SELECT t.eq('con equipo:view ve la planificación de todos', t.cnt('SELECT 1 FROM public.allocation'), 3);
SELECT t.fails($$INSERT INTO public.allocation (member_id, project_id, week_start, minutes) VALUES ('$$ || t.id('a3') || $$', '$$ || t.id('p1') || $$', '2026-11-30', 60)$$,
    'row-level security', 'sin capacidad:manage no planifica (ni la propia)');
UPDATE public.allocation SET minutes = 1 WHERE member_id = t.id('a3');
SELECT t.as_postgres();
UPDATE public.member SET denies = ARRAY['equipo:view'] WHERE id = t.id('a6');
SELECT t.eq('el UPDATE de la especialista no pasó', t.val($$SELECT minutes FROM public.allocation WHERE member_id = '$$ || t.id('a3') || $$'$$), '2000');
SELECT t.as_m('a6');
SELECT t.eq('sin equipo:view, solo la propia', t.val('SELECT string_agg(minutes::text, '','') FROM public.allocation'), '600');
SELECT t.as_m('a4');   -- finanzas: sin capacidad:manage
DELETE FROM public.allocation;
SELECT t.as_postgres();
SELECT t.eq('finanzas no borra la planificación', t.cnt($$SELECT 1 FROM public.allocation WHERE tenant_id = '$$ || t.id('A') || $$'$$), 3);

-- ---------------------------------------------------------------- KPIs
SELECT t.as_m('a2');   -- clientes:manage
INSERT INTO public.kpi_snapshot (client_id, period, channel, spend_cents, currency, impressions, clicks, leads, conversions, revenue_cents, notes) VALUES
    (t.id('c1'), '2026-10-17', 'meta', 380000, 'ARS', 120000, 2100, 60, 12, 1500000, '  campaña de primavera ');
SELECT t.eq('período normalizado al día 1 y nota sin espacios', t.val('SELECT period || ''/'' || notes FROM public.kpi_snapshot'), '2026-10-01/campaña de primavera');
SELECT t.fails($$INSERT INTO public.kpi_snapshot (client_id, period, channel) VALUES ('$$ || t.id('c1') || $$', '2026-10-05', 'meta')$$, 'kpi_snapshot_uniq', 'uno por cliente, mes y canal');
SELECT t.fails($$INSERT INTO public.kpi_snapshot (client_id, period, channel) VALUES ('$$ || t.id('c1') || $$', '2026-10-01', 'snapchat')$$, 'kpi_channel_check', 'canal inválido');
SELECT t.fails($$INSERT INTO public.kpi_snapshot (client_id, period, channel, clicks) VALUES ('$$ || t.id('c1') || $$', '2026-09-01', 'google', -1)$$, 'kpi_clicks_check', 'sin negativos');
SELECT t.fails($$INSERT INTO public.kpi_snapshot (client_id, period, channel, impressions, clicks) VALUES ('$$ || t.id('c1') || $$', '2026-08-01', 'meta', 100, 101)$$, 'kpi_clicks_le_impressions', 'más clics que impresiones');
SELECT t.fails($$INSERT INTO public.kpi_snapshot (client_id, period, channel, clicks, conversions) VALUES ('$$ || t.id('c1') || $$', '2026-08-01', 'meta', 10, 11)$$, 'kpi_conversions_le_clicks', 'más conversiones que clics');
INSERT INTO public.kpi_snapshot (client_id, period, channel, clicks, conversions) VALUES (t.id('c1'), '2026-08-01', 'email', NULL, 50), (t.id('c1'), '2026-08-01', 'seo', 10, 10);
INSERT INTO public.kpi_snapshot (client_id, period, channel, impressions, clicks) VALUES (t.id('c1'), '2026-08-01', 'google', 5, NULL);
SELECT t.eq('con un valor sin cargar no se compara; iguales valen', t.cnt($$SELECT 1 FROM public.kpi_snapshot WHERE period = '2026-08-01'$$), 3);
SELECT t.fails($$INSERT INTO public.kpi_snapshot (client_id, period, channel) VALUES ('$$ || t.id('cb1') || $$', '2026-10-01', 'google')$$, 'El cliente no existe en esta agencia', 'KPI de A para cliente de B');
SELECT t.eq('A no ve KPIs de B', t.cnt($$SELECT 1 FROM public.kpi_snapshot WHERE period = '2026-10-01'$$), 1);
SELECT t.as_m('a3');   -- reportes:view (20261218000400_reports_perm)
SELECT t.eq('reportes:view lee KPIs', t.cnt('SELECT 1 FROM public.kpi_snapshot'), 4);
SELECT t.fails($$INSERT INTO public.kpi_snapshot (client_id, period, channel) VALUES ('$$ || t.id('c1') || $$', '2026-09-01', 'google')$$, 'row-level security', 'sin clientes:manage no carga KPIs');
SELECT t.as_postgres();
UPDATE public.member SET denies = ARRAY['reportes:view'] WHERE id = t.id('a5');
SELECT t.as_m('a5');
SELECT t.eq('sin reportes:view no ve KPIs (aunque vea clientes)', t.cnt('SELECT 1 FROM public.kpi_snapshot'), 0);

ROLLBACK;
