-- Entregables (20261125000100_deliverables.sql): permisos y aislamiento de project_deliverable / deliverable_log, set_deliverable_done,
-- avance (private.deliverable_progress = agency.deliverableProgress), alerta deliverables_behind y alertas sin el módulo Horas. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

-- Puntual de Caro (especialista, sin proyectos:manage): 1/10 → 30/11, hoy va el 70 % del plazo.
SELECT t.as_postgres();
INSERT INTO public.project (id, tenant_id, client_id, name, kind, currency, fee_cents, start_on, end_on, owner_id)
VALUES (t.set_id('px', gen_random_uuid()), t.id('A'), t.id('c1'), 'Sitio Uno', 'one_off', 'ARS', 5000000, '2026-10-01', '2026-11-30', t.id('a3'));

-- ---------------------------------------------------------------- lo pactado: proyectos:manage
SELECT t.as_m('a1');
INSERT INTO public.project_deliverable (id, project_id, name, quantity, position) VALUES
    (t.set_id('d1', gen_random_uuid()), t.id('p1'), 'Posteos', 12, 0), (t.set_id('d2', gen_random_uuid()), t.id('p1'), 'Reporte mensual', 1, 1),
    (t.set_id('dx', gen_random_uuid()), t.id('px'), 'Páginas', 10, 0);
SELECT t.eq('la dueña carga los entregables', t.cnt($$SELECT 1 FROM public.project_deliverable$$), 3);
SELECT t.fails($$INSERT INTO public.project_deliverable (project_id, name, quantity) VALUES (t.id('p1'), 'Cero', 0)$$, 'project_deliverable_quantity_check', 'la cantidad pactada es de 1 o más');
SELECT t.fails($$INSERT INTO public.project_deliverable (project_id, name) VALUES (t.id('p1'), '  ')$$, 'project_deliverable_name_len', 'el entregable lleva nombre');
SELECT t.fails($$INSERT INTO public.project_deliverable (project_id, name) VALUES (t.id('pb1'), 'Ajeno')$$, '.', 'no se cuelga de un proyecto de otra agencia');
SELECT t.fails($$INSERT INTO public.deliverable_log (deliverable_id, period, done) VALUES (t.id('d1'), '2026-11-01', 3)$$, 'permission denied', 'lo entregado no se escribe directo en la tabla');

SELECT t.as_m('a3');
SELECT t.eq('la especialista ve lo pactado', t.cnt($$SELECT 1 FROM public.project_deliverable$$), 3);
SELECT t.fails($$INSERT INTO public.project_deliverable (project_id, name) VALUES (t.id('px'), 'Extra')$$, 'row-level security', 'sin proyectos:manage no cambia lo pactado');
SELECT t.fails($$SELECT public.set_deliverable_done(t.id('d1'), '2026-11-01', 3)$$, 'No tenés permiso para marcar entregables', 'no marca entregables de un proyecto ajeno');
SELECT t.eq('la responsable del proyecto marca lo entregado', public.set_deliverable_done(t.id('dx'), '2026-10-15', 2), 2);
SELECT t.eq('el mes se guarda como día 1', (SELECT period FROM public.deliverable_log WHERE deliverable_id = t.id('dx')), '2026-10-01'::date);

SELECT t.as_m('a2');
SELECT t.eq('quien gestiona proyectos marca cualquiera', public.set_deliverable_done(t.id('d1'), '2026-11-12', 9), 9);
SELECT t.eq('volver a marcar reemplaza', public.set_deliverable_done(t.id('d1'), '2026-11-01', 6), 6);
SELECT t.eq('una sola fila por entregable y mes', t.cnt($$SELECT 1 FROM public.deliverable_log WHERE deliverable_id = t.id('d1')$$), 1);
SELECT t.eq('octubre completo', public.set_deliverable_done(t.id('d1'), '2026-10-01', 14), 14);
SELECT t.fails($$SELECT public.set_deliverable_done(t.id('d1'), '2026-11-01', -1)$$, 'entre 0 y 99.999', 'no acepta negativos');
SELECT t.fails($$SELECT public.set_deliverable_done(t.id('d1'), NULL, 1)$$, 'Elegí el mes', 'pide el mes');
SELECT t.eq('cero borra la fila', public.set_deliverable_done(t.id('d2'), '2026-11-01', 1) + public.set_deliverable_done(t.id('d2'), '2026-11-01', 0)
    + t.cnt($$SELECT 1 FROM public.deliverable_log WHERE deliverable_id = t.id('d2')$$), 1);

SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve entregables', t.cnt($$SELECT 1 FROM public.project_deliverable$$) + t.cnt($$SELECT 1 FROM public.deliverable_log$$), 0);
SELECT t.fails($$SELECT public.set_deliverable_done(t.id('d1'), '2026-11-01', 1)$$, 'no existe o no tenés acceso', 'otra agencia no marca entregables');

-- ---------------------------------------------------------------- avance (mismos números que agency.deliverableProgress)
SELECT t.as_postgres();
CREATE FUNCTION t.prog(p_k text, p_period date) RETURNS text LANGUAGE sql AS $$
    SELECT (d ->> 'planned') || '/' || (d ->> 'done') || '/' || round((d ->> 'pct')::numeric, 2) || '/' || coalesce(round((d ->> 'elapsed_pct')::numeric)::text, '-') || '/' || coalesce(d ->> 'pace', '-')
      FROM (SELECT private.deliverable_progress(p, p_period, '2026-11-12') AS d FROM public.project p WHERE p.id = t.id(p_k)) x $$;
SELECT t.eq('mensual, mes en curso: 6 de 13 con el mes al 40 %', t.prog('p1', '2026-11-01'), '13/6/46.15/40/ok');
SELECT t.eq('mensual, mes cerrado: pasarse en uno no tapa el que falta', t.prog('p1', '2026-10-01'), '13/14/92.31/100/ok');
SELECT t.eq('mensual, mes sin entregas', t.prog('p1', '2026-09-01'), '13/0/0.00/100/behind');
SELECT t.eq('puntual: suma lo entregado hasta el mes, contra el plazo', t.prog('px', '2026-11-01'), '10/2/20.00/70/behind');
SELECT t.eq('sin entregables no hay ritmo', t.prog('p_internal_A', '2026-11-01'), '0/0/0.00/-/-');

-- ---------------------------------------------------------------- alertas
CREATE FUNCTION t.rules() RETURNS text LANGUAGE sql AS $$ SELECT coalesce(string_agg(a ->> 'rule', ',' ORDER BY a ->> 'rule'), '') FROM public.current_alerts() a $$;
GRANT EXECUTE ON FUNCTION t.rules() TO authenticated;
SELECT t.as_m('a3');
SELECT t.eq('la responsable recibe el aviso de entregables atrasados',
    (SELECT (a ->> 'event_key') || '|' || (a ->> 'severity') || '|' || (a ->> 'title') || '|' || replace(a ->> 'detail', chr(160), ' ') || '|' || (a ->> 'entity_type') || '|' || (a ->> 'created_at')
       FROM public.current_alerts() a WHERE a ->> 'rule' = 'deliverables_behind'),
    'deliverables_behind:' || t.id('px') || ':total|warning|«Sitio Uno» viene atrasado con los entregables|Cliente Uno · 2 de 10 · plazo al 70 %|project|2026-11-12');
SELECT t.eq('con Horas encendido siguen las alertas de horas', t.rules(), 'deliverables_behind,timesheet_missing');
SELECT t.as_m('a5');
SELECT t.eq('quien no es responsable ni gestiona proyectos no la recibe', t.rules(), 'timesheet_missing');
SELECT t.as_m('a1');
SELECT t.ok(t.rules() ~ 'deliverables_behind' AND t.rules() ~ 'timesheet_missing', 'la dueña ve las dos');
SELECT public.set_alert_state('deliverables_behind:' || t.id('px') || ':total', true, NULL);
SELECT t.ok((SELECT a ->> 'read_at' IS NOT NULL FROM public.current_alerts() a WHERE a ->> 'rule' = 'deliverables_behind'), 'se marca como leída');

SELECT t.as_postgres();
UPDATE public.tenant_settings SET enabled_modules = ARRAY['home', 'clients', 'projects', 'tasks', 'invoices', 'expenses', 'team', 'agency'] WHERE tenant_id = t.id('A');
SELECT t.as_m('a3');
SELECT t.eq('sin el módulo Horas no salen las alertas de horas', t.rules(), 'deliverables_behind');
SELECT t.as_m('a5');
SELECT t.eq('sin Horas, quien solo tenía avisos de horas no tiene ninguno', t.rules(), '');
SELECT t.as_m('a3');
SELECT public.set_deliverable_done(t.id('dx'), '2026-11-01', 4);
SELECT t.eq('al ponerse al día (6 de 10 con el plazo al 70 %) deja de avisar', t.rules(), '');

ROLLBACK;
