-- current_alerts: reglas de Fase 2 (deal_stale, deal_close_overdue, proposal_expiring, proposal_viewed, content_waiting_client, content_changes,
-- content_due, overallocated) sobre _fixture_metrics + _fixture_phase2. Mismas claves, textos, severidad, audiencia y orden que js/data/alerts.js
-- (verificados corriendo computeAlerts con los mismos datos). Hoy = 2026-11-12 (jueves).
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql
\ir _fixture_phase2.sql

-- {d1}, {pr1}, {ci3}, {a3}… → ids reales
CREATE FUNCTION t.k(p text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE r record; v text := p;
BEGIN
    FOR r IN SELECT k, id FROM t.ids ORDER BY length(k) DESC LOOP v := replace(v, '{' || r.k || '}', r.id::text); END LOOP;
    RETURN v;
END $$;
CREATE FUNCTION t.p2() RETURNS text LANGUAGE sql AS $$
    SELECT string_agg(concat_ws(' | ', a ->> 'severity', a ->> 'event_key', a ->> 'title', a ->> 'detail'), E'\n' ORDER BY ord)
      FROM public.current_alerts() WITH ORDINALITY AS z(a, ord)
     WHERE a ->> 'rule' IN ('deal_stale', 'deal_close_overdue', 'proposal_expiring', 'proposal_viewed', 'content_waiting_client', 'content_changes', 'content_due', 'overallocated')
$$;
GRANT EXECUTE ON FUNCTION t.k(text), t.p2() TO authenticated;

SELECT t.as_m('a1');
SELECT t.eq('dueña: propuestas (crm:manage), pieza sin asignar y sobreasignación de todo el equipo', t.p2(), t.k(concat_ws(E'\n',
    'critical | content_due:{ci3} | «Reel: amanecer» se tenía que publicar hace 2 días | Cliente Tres · todavía en producción',
    'warning | proposal_expiring:{pr2} | Venció la propuesta #2: Ampliación de Cliente Dos | Cliente Dos',
    'warning | proposal_expiring:{pr1} | La propuesta #1 vence en 2 días | Andes Outdoor',
    'warning | overallocated:{a3}:2026-11-09 | Caro Especialista tiene más horas planificadas que su capacidad | Semana del 09/11: 45:00 de 40:00 h',
    'warning | overallocated:{a6}:2026-11-16 | Fede Diseño tiene más horas planificadas que su capacidad | Semana del 16/11: 41:40 de 40:00 h',
    'info | proposal_viewed:{pr1} | Andes Outdoor vio la propuesta #1 y no respondió | La abrió hace 5 días: buen momento para llamar')));
SELECT t.eq('entidades', (SELECT string_agg(DISTINCT (a ->> 'rule') || '=' || (a ->> 'entity_type'), ',') FROM public.current_alerts() a
                            WHERE a ->> 'rule' IN ('content_due', 'proposal_expiring', 'overallocated', 'proposal_viewed')),
    'content_due=content,overallocated=capacity,proposal_expiring=proposal,proposal_viewed=proposal');

SELECT t.as_m('a2');
SELECT t.eq('account: sus oportunidades, las propuestas, las piezas de sus clientes y la capacidad', t.p2(), t.k(concat_ws(E'\n',
    'critical | content_due:{ci1} | «Pan dulce: preventa» se publica mañana y no está aprobada | Cliente Uno · esperando al cliente',
    'critical | content_due:{ci3} | «Reel: amanecer» se tenía que publicar hace 2 días | Cliente Tres · todavía en producción',
    'warning | deal_close_overdue:{d1} | Pasó la fecha de cierre de «Retainer de performance» | Andes Outdoor · era el 10/11/2026',
    'warning | proposal_expiring:{pr2} | Venció la propuesta #2: Ampliación de Cliente Dos | Cliente Dos',
    'warning | proposal_expiring:{pr1} | La propuesta #1 vence en 2 días | Andes Outdoor',
    'warning | content_waiting_client:{ci1} | Cliente Uno no respondió «Pan dulce: preventa» | Esperando aprobación hace 5 días hábiles',
    'warning | overallocated:{a3}:2026-11-09 | Caro Especialista tiene más horas planificadas que su capacidad | Semana del 09/11: 45:00 de 40:00 h',
    'warning | overallocated:{a6}:2026-11-16 | Fede Diseño tiene más horas planificadas que su capacidad | Semana del 16/11: 41:40 de 40:00 h',
    'info | deal_stale:{d1} | Sin seguimiento: Retainer de performance | Andes Outdoor · 23 días sin actividad',
    'info | proposal_viewed:{pr1} | Andes Outdoor vio la propuesta #1 y no respondió | La abrió hace 5 días: buen momento para llamar')));

SELECT t.as_m('a3');
SELECT t.eq('especialista (sin crm): sus piezas, la sin asignar y su propia sobreasignación', t.p2(), t.k(concat_ws(E'\n',
    'critical | content_due:{ci1} | «Pan dulce: preventa» se publica mañana y no está aprobada | Cliente Uno · esperando al cliente',
    'critical | content_due:{ci3} | «Reel: amanecer» se tenía que publicar hace 2 días | Cliente Tres · todavía en producción',
    'warning | content_waiting_client:{ci1} | Cliente Uno no respondió «Pan dulce: preventa» | Esperando aprobación hace 5 días hábiles',
    'warning | overallocated:{a3}:2026-11-09 | Tenés más horas planificadas que tu capacidad | Semana del 09/11: 45:00 de 40:00 h')));
SELECT t.as_m('a6');
SELECT t.eq('diseñador: cambios pedidos en su pieza', t.p2(), t.k(concat_ws(E'\n',
    'critical | content_due:{ci3} | «Reel: amanecer» se tenía que publicar hace 2 días | Cliente Tres · todavía en producción',
    'warning | content_changes:{ci2} | Cliente Uno pidió cambios en «Video receta: budín» | Revisá los comentarios y volvé a enviarla',
    'warning | overallocated:{a6}:2026-11-16 | Tenés más horas planificadas que tu capacidad | Semana del 16/11: 41:40 de 40:00 h')));
SELECT t.as_m('a4');
SELECT t.eq('finanzas: ninguna de Fase 2', t.p2(), NULL);
SELECT t.as_m('a5');
SELECT t.eq('solo lectura: ninguna de Fase 2 (sin dueño ni gestión)', t.p2(), NULL);

-- se resuelven solas: una actividad en la oportunidad, la pieza aprobada, la propuesta respondida, la semana replanificada
SELECT t.as_m('a2');
INSERT INTO public.activity (deal_id, kind, body, happened_at) VALUES (t.id('d1'), 'call', 'Llamé', '2026-11-12 14:00+00');
UPDATE public.deal SET expected_close_on = '2026-11-30' WHERE id = t.id('d1');
SELECT public.set_content_status(t.id('ci1'), 'approved');
SELECT public.reject_proposal(t.id('pr1'), 'Eligieron otra agencia');
UPDATE public.allocation SET minutes = 1500 WHERE member_id = t.id('a3') AND week_start = '2026-11-09' AND project_id = t.id('p1');
SELECT t.eq('después de resolver: quedan la pieza atrasada, la propuesta vencida y la otra semana', t.p2(), t.k(concat_ws(E'\n',
    'critical | content_due:{ci3} | «Reel: amanecer» se tenía que publicar hace 2 días | Cliente Tres · todavía en producción',
    'warning | proposal_expiring:{pr2} | Venció la propuesta #2: Ampliación de Cliente Dos | Cliente Dos',
    'warning | overallocated:{a6}:2026-11-16 | Fede Diseño tiene más horas planificadas que su capacidad | Semana del 16/11: 41:40 de 40:00 h')));
SELECT public.set_alert_state(t.k('content_due:{ci3}'), true, NULL);
SELECT t.eq('leída: el estado es por persona (mismo mecanismo que Fase 1)',
    (SELECT (a ->> 'read_at' IS NOT NULL)::text FROM public.current_alerts() a WHERE a ->> 'rule' = 'content_due'), 'true');

ROLLBACK;
