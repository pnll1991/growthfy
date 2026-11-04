-- current_alerts y set_alert_state sobre la fixture de _fixture_metrics.sql. Mismas reglas, claves y textos que js/data/alerts.js
-- (verificados corriendo computeAlerts con los mismos datos). Hoy = 2026-11-12 (jueves).
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql

-- clave con los ids reales de la fixture (en alerts.js son los ids de la demo)
CREATE FUNCTION t.k(p text) RETURNS text LANGUAGE sql STABLE AS $$
    SELECT replace(replace(replace(replace(replace(replace(replace(p, '{p2}', t.id('p2')::text), '{p3}', t.id('p3')::text), '{invX}', t.id('invX')::text),
           '{c6}', t.id('c6')::text), '{tk}', t.id('tk_over')::text), '{a1}', t.id('a1')::text), '{a3}', t.id('a3')::text)
$$;
CREATE FUNCTION t.alerts_text() RETURNS text LANGUAGE sql AS $$
    SELECT string_agg(concat_ws(' | ', a ->> 'severity', a ->> 'event_key', a ->> 'title', a ->> 'detail'), E'\n' ORDER BY ord)
      FROM public.current_alerts() WITH ORDINALITY AS z(a, ord)
$$;

-- la dueña (todos los permisos)
SELECT t.as_m('a1');
SELECT t.eq('alertas de la dueña: reglas, claves y textos de alerts.js, más graves primero', t.alerts_text(), t.k(concat_ws(E'\n',
    'critical | budget_over:{p3} | «Diseño web» pasó el presupuesto de horas | Cliente Tres · 3:00 de 3:00 h (100 %)',
    'warning | burn_warn:{p2}:2026-11-01 | «Retainer Dos» consume horas más rápido de lo previsto | Cliente Dos · 7:30 de 11:00 h (68 %) con el 40 % del mes',
    'warning | contract_ending:{p2} | El contrato de «Retainer Dos» vence en 19 días | Cliente Dos · hay que renovarlo o cerrarlo',
    'warning | fee_adjust_due:{p2}:2026-11-20 | Toca ajustar el fee de «Retainer Dos» | Cliente Dos · en 8 días',
    'warning | period_unbilled:{p2}:2026-10-01 | Falta facturar el fee de octubre de «Retainer Dos» | Cliente Dos',
    'warning | invoice_overdue:{invX} | Factura 1 de Cliente Uno vencida hace 18 días | Saldo 71.000,00 ARS',
    'warning | onboarding_stuck:{c6} | Onboarding de Cliente Seis demorado | 23 días y 8 pasos pendientes',
    'info | task_overdue:{tk} | Tarea vencida: Revisar propuesta | Venció hace 2 días',
    'info | timesheet_missing:{a1}:2026-11-11 | Te faltan cargar horas | Cargaste 2:00 h en los últimos 2 días hábiles')));
SELECT t.ok((SELECT bool_and(a ?& ARRAY['event_key', 'rule', 'severity', 'title', 'detail', 'entity_type', 'entity_id', 'created_at', 'read_at', 'snoozed_until']
                             AND a ->> 'created_at' = '2026-11-12') FROM public.current_alerts() a), 'cada fila tiene las claves del contrato');
SELECT t.eq('entidad de cada alerta', (SELECT string_agg((a ->> 'rule') || '=' || (a ->> 'entity_type'), ',' ORDER BY a ->> 'rule') FROM public.current_alerts() a),
    'budget_over=project,burn_warn=project,contract_ending=project,fee_adjust_due=project,invoice_overdue=invoice,onboarding_stuck=client,period_unbilled=project,task_overdue=task,timesheet_missing=time');

-- especialista dueña de p3: solo lo suyo
SELECT t.as_m('a3');
SELECT t.eq('alertas de la especialista', t.alerts_text(), t.k(concat_ws(E'\n',
    'critical | budget_over:{p3} | «Diseño web» pasó el presupuesto de horas | Cliente Tres · 3:00 de 3:00 h (100 %)',
    'info | timesheet_missing:{a3}:2026-11-11 | Te faltan cargar horas | Cargaste 5:00 h en los últimos 2 días hábiles')));
-- finanzas: facturación (vencidas y meses sin facturar) y sus horas
SELECT t.as_m('a4');
SELECT t.eq('alertas de finanzas', (SELECT string_agg(a ->> 'rule', ',' ORDER BY ord) FROM public.current_alerts() WITH ORDINALITY z(a, ord)), 'period_unbilled,invoice_overdue,timesheet_missing');
SELECT t.as_m('a5');
SELECT t.eq('solo lectura: solo sus horas', (SELECT string_agg(a ->> 'rule', ',') FROM public.current_alerts() a), 'timesheet_missing');

-- leída / pospuesta, por persona
SELECT t.as_m('a1');
SELECT public.set_alert_state(t.k('invoice_overdue:{invX}'), true, '2026-11-13 09:00+00');
SELECT t.eq('leída y pospuesta', (SELECT (a ->> 'read_at' IS NOT NULL) || '/' || (a ->> 'snoozed_until')::timestamptz FROM public.current_alerts() a WHERE a ->> 'rule' = 'invoice_overdue'),
    'true/' || '2026-11-13 09:00+00'::timestamptz);
SELECT public.set_alert_state(t.k('invoice_overdue:{invX}'), false, NULL);
SELECT t.eq('marcar como no leída', (SELECT (a ->> 'read_at') IS NULL AND (a ->> 'snoozed_until') IS NULL FROM public.current_alerts() a WHERE a ->> 'rule' = 'invoice_overdue'), true);
SELECT public.set_alert_state(t.k('invoice_overdue:{invX}'), true, NULL);
SELECT t.eq('una fila por persona y clave (upsert)', t.cnt('SELECT 1 FROM public.alert_state'), 1);
SELECT t.as_m('a4');
SELECT t.eq('el estado es de cada persona', (SELECT (a ->> 'read_at') IS NULL FROM public.current_alerts() a WHERE a ->> 'rule' = 'invoice_overdue'), true);
SELECT t.eq('nadie ve el estado de alertas de otros', t.cnt('SELECT 1 FROM public.alert_state'), 0);
SELECT t.fails('SELECT public.set_alert_state(''x'', true, NULL)', 'Clave de alerta inválida', 'clave inválida');

-- las alertas se resuelven solas: cargar horas, terminar la tarea, cobrar la factura, facturar el período
SELECT t.as_m('a1');
INSERT INTO public.time_entry (project_id, date, minutes) VALUES (t.id('p_internal_A'), '2026-11-10', 300);
UPDATE public.task SET status = 'done' WHERE id = t.id('tk_over');
SELECT public.record_payment(t.id('invX'), '2026-11-12', 7100000, NULL, 'transfer', NULL, NULL, gen_random_uuid());
SELECT public.invoice_from_period(t.id('p2'), '2026-10-01');
UPDATE public.project SET next_adjust_on = '2027-02-20' WHERE id = t.id('p2');
SELECT t.eq('después de resolver: quedan las demás', (SELECT string_agg(a ->> 'rule', ',' ORDER BY ord) FROM public.current_alerts() WITH ORDINALITY z(a, ord)),
    'budget_over,burn_warn,contract_ending,onboarding_stuck');
-- configuración de la agencia: umbrales propios
UPDATE public.tenant_settings SET alert_config = alert_config || '{"burn_warn_pct": 60, "burn_crit_pct": 65, "contract_notice_days": 10}';
SELECT t.eq('con burn_crit_pct 65 el 68 % es crítico y el contrato a 19 días ya no avisa',
    (SELECT string_agg((a ->> 'severity') || ':' || (a ->> 'event_key'), ',' ORDER BY a ->> 'event_key') FROM public.current_alerts() a),
    t.k('critical:budget_over:{p3},critical:burn_over:{p2}:2026-11-01,warning:onboarding_stuck:{c6}'));

ROLLBACK;
