-- Comentarios de tareas: quién ve, comenta, edita y borra; autor y menciones los fija la base; alerta task_mention (mismos textos que
-- js/data/alerts.js) y el orden de current_alerts con las alertas nuevas al final de su severidad.
BEGIN;
\ir _setup.sql

SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, assigned_to) VALUES
    (t.set_id('tk1', gen_random_uuid()), t.id('p1'), 'Piezas de noviembre', t.id('a3')),
    (t.set_id('tk2', gen_random_uuid()), t.id('p1'), 'Reporte mensual', t.id('a4'));

-- ---------------------------------------------------------------- comentar
SELECT t.as_m('a3');
INSERT INTO public.task_comment (task_id, author_id, body, mentions)
VALUES (t.id('tk1'), t.id('a1'), E'  @Ana Dueña @Beto Account  ¿lo vemos mañana?\n', ARRAY[t.id('a1'), t.id('a2'), t.id('a1'), NULL]);
SELECT t.set_id('cm1', (SELECT id FROM public.task_comment));
SELECT t.eq('autor = quien escribe; texto sin bordes; menciones sin repetir',
    t.val($$SELECT (author_id = '$$ || t.id('a3') || $$') || '|' || body || '|' || array_to_string(mentions, ',') FROM public.task_comment$$),
    'true|@Ana Dueña @Beto Account  ¿lo vemos mañana?|' || t.id('a1') || ',' || t.id('a2'));
SELECT t.fails($$INSERT INTO public.task_comment (task_id, body) VALUES ('$$ || t.id('tk1') || $$', '   ')$$, 'Escribí el comentario', 'comentario vacío');
SELECT t.fails($$INSERT INTO public.task_comment (task_id, body) VALUES ('$$ || t.id('tk1') || $$', repeat('a', 4001))$$, 'hasta 4000 caracteres', 'hasta 4000 caracteres');
SELECT t.fails($$INSERT INTO public.task_comment (task_id, body, mentions) VALUES ('$$ || t.id('tk1') || $$', 'hola', ARRAY['$$ || t.id('b1') || $$']::uuid[])$$,
    'Solo podés mencionar a personas activas', 'no se menciona a alguien de otra agencia');
SELECT t.as_postgres();
UPDATE public.member SET active = false WHERE id = t.id('a6');
SELECT t.as_m('a3');
SELECT t.fails($$INSERT INTO public.task_comment (task_id, body, mentions) VALUES ('$$ || t.id('tk1') || $$', 'hola', ARRAY['$$ || t.id('a6') || $$']::uuid[])$$,
    'Solo podés mencionar a personas activas', 'no se menciona a una persona inactiva');
SELECT t.fails($$INSERT INTO public.task_comment (task_id, body, mentions) VALUES ('$$ || t.id('tk1') || $$', 'hola', (SELECT array_agg(gen_random_uuid()) FROM generate_series(1, 21)))$$,
    'hasta 20 personas', 'hasta 20 menciones');
INSERT INTO public.task_comment (task_id, body) VALUES (t.id('tk2'), 'Lo reviso yo');
SELECT t.eq('la especialista (tareas:view) comenta una tarea ajena', t.cnt($$SELECT 1 FROM public.task_comment WHERE body = 'Lo reviso yo'$$), 1);

-- ---------------------------------------------------------------- quién ve
SELECT t.as_m('a4');   -- finanzas: sin tareas:view, solo la tarea que tiene asignada
SELECT t.eq('sin tareas:view ve solo los comentarios de sus tareas', t.cnt('SELECT 1 FROM public.task_comment'), 1);
SELECT t.fails($$INSERT INTO public.task_comment (task_id, body) VALUES ('$$ || t.id('tk1') || $$', 'intruso')$$, 'row-level security', 'no comenta una tarea que no ve');
INSERT INTO public.task_comment (task_id, body) VALUES (t.id('tk2'), 'Gracias');
SELECT t.as_m('a5');
SELECT t.eq('solo lectura (tareas:view) ve todos', t.cnt('SELECT 1 FROM public.task_comment'), 3);
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve nada', t.cnt('SELECT 1 FROM public.task_comment'), 0);
SELECT t.fails($$INSERT INTO public.task_comment (task_id, body) VALUES ('$$ || t.id('tk1') || $$', 'hola')$$, 'row-level|no existe|otra agencia', 'otra agencia no comenta');

-- ---------------------------------------------------------------- editar y borrar
SELECT t.as_m('a2');
UPDATE public.task_comment SET body = 'editado por otro' WHERE id = t.id('cm1');
SELECT t.eq('no se edita un comentario ajeno', t.sval($$SELECT body FROM public.task_comment WHERE id = '$$ || t.id('cm1') || $$'$$), '@Ana Dueña @Beto Account  ¿lo vemos mañana?');
SELECT t.as_m('a3');
SELECT t.fails($$UPDATE public.task_comment SET task_id = '$$ || t.id('tk2') || $$' WHERE id = '$$ || t.id('cm1') || $$'$$, 'permission denied', 'no se pasa a otra tarea');
UPDATE public.task_comment SET body = '@Ana Dueña ¿lo vemos mañana a las 10?', mentions = ARRAY[t.id('a1')] WHERE id = t.id('cm1');
SELECT t.eq('quien lo escribió lo edita (y queda marcado)', t.val($$SELECT (edited_at IS NOT NULL) || '|' || cardinality(mentions) FROM public.task_comment WHERE id = '$$ || t.id('cm1') || $$'$$), 'true|1');
SELECT t.as_m('a5');
DELETE FROM public.task_comment WHERE body = 'Lo reviso yo';
SELECT t.eq('solo lectura no borra comentarios ajenos', t.sval($$SELECT count(*)::int FROM public.task_comment WHERE body = 'Lo reviso yo'$$), '1');
SELECT t.as_m('a2');
DELETE FROM public.task_comment WHERE body = 'Lo reviso yo';
SELECT t.eq('tareas:manage borra cualquiera', t.sval($$SELECT count(*)::int FROM public.task_comment WHERE body = 'Lo reviso yo'$$), '0');

-- ---------------------------------------------------------------- alertas de mención
SELECT t.as_m('a3');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES
    (t.id('tk1'), E'@Beto Account mirá esto:\n' || repeat('detalle largo ', 20), ARRAY[t.id('a2')]),
    (t.id('tk2'), '@Eva Lectura vos no ves esta tarea… sí la ves (tareas:view)', ARRAY[t.id('a5')]);
SELECT t.as_m('a2');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk1'), '@Dani Finanzas fijate', ARRAY[t.id('a4')]);
SELECT t.as_m('a1');
SELECT t.eq('alerta de mención (clave, severidad, textos, entidad)',
    (SELECT (a ->> 'event_key') || '|' || (a ->> 'severity') || '|' || (a ->> 'title') || '|' || (a ->> 'detail') || '|' || (a ->> 'entity_type') || '|' || (a ->> 'entity_id')
       FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'),
    'task_mention:' || t.id('cm1') || '|info|Caro Especialista te mencionó en «Piezas de noviembre»|@Ana Dueña ¿lo vemos mañana a las 10?|task|' || t.id('tk1'));
SELECT t.as_m('a2');
SELECT t.eq('el detalle es una línea de hasta 140 caracteres',
    (SELECT char_length(a ->> 'detail') || '|' || left(a ->> 'detail', 34) || '|' || right(a ->> 'detail', 1) FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'),
    '140|@Beto Account mirá esto: detalle l|…');
SELECT t.eq('quien escribe no recibe su propia mención', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'
       AND a ->> 'title' LIKE 'Beto%'), 0);
SELECT t.as_m('a4');
SELECT t.eq('sin ver la tarea no hay aviso', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'), 0);
SELECT t.as_m('a5');
SELECT t.eq('solo lectura con tareas:view sí recibe el aviso', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'), 1);
SELECT t.eq('las alertas nuevas van al final de su severidad',
    (SELECT a ->> 'rule' FROM public.current_alerts() WITH ORDINALITY z(a, o) ORDER BY o DESC LIMIT 1), 'task_mention');
SELECT public.set_alert_state('task_mention:' || (SELECT id FROM public.task_comment WHERE mentions = ARRAY[t.id('a5')]), true, NULL);
SELECT t.eq('se marca como leída', (SELECT (a ->> 'read_at' IS NOT NULL)::text FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'), 'true');

-- más de 7 días: ya no avisa
SELECT t.as_postgres();
SET LOCAL session_replication_role = replica;
UPDATE public.task_comment SET created_at = '2026-11-04 12:00+00' WHERE id = t.id('cm1');
SET LOCAL session_replication_role = origin;
SELECT t.as_m('a1');
SELECT t.eq('a los 8 días la mención ya no avisa', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'), 0);
SELECT t.as_postgres();
SET LOCAL session_replication_role = replica;
UPDATE public.task_comment SET created_at = '2026-11-05 12:00+00' WHERE id = t.id('cm1');
SET LOCAL session_replication_role = origin;
SELECT t.as_m('a1');
SELECT t.eq('a los 7 días todavía avisa', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_mention'), 1);

-- borrar la tarea borra su hilo
SELECT t.as_m('a2');
DELETE FROM public.task WHERE id = t.id('tk1');
SELECT t.eq('al borrar la tarea se borran sus comentarios', t.sval($$SELECT count(*)::int FROM public.task_comment WHERE task_id = '$$ || t.id('tk1') || $$'$$), '0');

ROLLBACK;
