-- Avisos por email/WhatsApp de @menciones en tareas y de semanas de horas (20261120000100_notify_hooks): a quién, con qué datos,
-- sin duplicar y respetando quién ve la tarea.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.outbox(p_where text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r text;
BEGIN
    EXECUTE 'SELECT coalesce(string_agg(m.name || ''|'' || o.kind || ''|'' || coalesce(o.payload->>''event'', '''') || ''|'' || coalesce(o.payload->>''who'', ''''), '','' ORDER BY m.name), '''')
               FROM public.notify_outbox o JOIN public.member m ON m.id = o.member_id
              WHERE o.channel = ''email'' AND (' || p_where || ')' INTO r;
    RETURN r;
END $$;

SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, assigned_to) VALUES
    (t.set_id('tk1', gen_random_uuid()), t.id('p1'), 'Piezas de noviembre', t.id('a3')),
    (t.set_id('tk2', gen_random_uuid()), t.id('p1'), 'Reporte mensual', t.id('a4'));

-- ---------------------------------------------------------------- @menciones
SELECT t.as_m('a3');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk1'), '@Ana Dueña @Beto Account ¿lo vemos?', ARRAY[t.id('a1'), t.id('a2'), t.id('a3')]);
SELECT t.set_id('cm1', (SELECT id FROM public.task_comment WHERE task_id = t.id('tk1')));
SELECT t.eq('avisa a cada mencionada que ve la tarea, nunca a quien escribe',
    t.outbox($$o.kind = 'mention'$$), 'Ana Dueña|mention||Caro Especialista,Beto Account|mention||Caro Especialista');
SELECT t.eq('el aviso lleva la tarea, el texto y la pantalla',
    t.sval($$SELECT (payload->>'where') || '/' || (payload->>'comment') || '/' || (payload->>'path') FROM public.notify_outbox
             WHERE kind = 'mention' AND channel = 'email' AND member_id = '$$ || t.id('a1') || $$'$$),
    'Piezas de noviembre/@Ana Dueña @Beto Account ¿lo vemos?/#/tareas');

-- a4 (finanzas) no tiene tareas:view ni tk1 asignada: no le llega aviso de esa tarea (aunque la mencionen)
SELECT t.as_m('a2');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk1'), 'Dani, mirá esto', ARRAY[t.id('a4')]);
SELECT t.eq('sin ver la tarea no hay aviso', t.outbox($$o.kind = 'mention' AND o.member_id = '$$ || t.id('a4') || $$'$$), '');
-- …pero sí en la tarea que tiene asignada
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk2'), 'Dani, ¿cómo va?', ARRAY[t.id('a4')]);
SELECT t.eq('con la tarea asignada sí', t.outbox($$o.kind = 'mention' AND o.member_id = '$$ || t.id('a4') || $$'$$), 'Dani Finanzas|mention||Beto Account');

-- editar el comentario: solo avisa a quien se suma, nunca de nuevo a quien ya estaba
SELECT t.as_m('a3');
UPDATE public.task_comment SET mentions = ARRAY[t.id('a1'), t.id('a2'), t.id('a6')], body = 'ahora con Fede' WHERE id = t.id('cm1');
SELECT t.eq('al editar, avisa solo a la nueva', t.sval($$SELECT count(*) FROM public.notify_outbox WHERE kind = 'mention' AND channel = 'email' AND payload->>'comment' = 'ahora con Fede'$$), '1');
SELECT t.eq('sin duplicados por persona y comentario',
    t.sval($$SELECT count(*) FROM public.notify_outbox WHERE kind = 'mention' AND channel = 'email' AND dedupe_key LIKE 'mention:$$ || t.id('cm1') || $$:%'$$), '3');

-- quien desactivó las menciones por email no las recibe
SELECT t.as_m('a6');
INSERT INTO public.notify_pref (member_id, email_kinds) VALUES (t.id('a6'), ARRAY['timesheet_reminder']);
SELECT t.as_m('a3');
INSERT INTO public.task_comment (task_id, body, mentions) VALUES (t.id('tk1'), 'Fede otra vez', ARRAY[t.id('a6')]);
SELECT t.eq('respeta las preferencias', t.sval($$SELECT count(*) FROM public.notify_outbox WHERE kind = 'mention' AND payload->>'comment' = 'Fede otra vez'$$), '0');

-- ---------------------------------------------------------------- semanas de horas
-- sin aprobación exigida, enviar no avisa a nadie
SELECT t.as_m('a3');
SELECT t.set_id('ts', (SELECT id FROM public.submit_timesheet('2026-11-02')));
SELECT t.eq('sin aprobación exigida no hay aviso de envío', t.outbox($$o.kind = 'timesheet'$$), '');
SELECT public.reopen_timesheet('2026-11-02');

SELECT t.as_m('a1');
UPDATE public.tenant_settings SET timesheet_approval = true WHERE tenant_id = t.id('A');
SELECT t.as_m('a3');
SELECT t.set_id('ts', (SELECT id FROM public.submit_timesheet('2026-11-02')));
SELECT t.eq('enviada: avisa a quien aprueba (horas:manage_all), no a quien la envía',
    t.outbox($$o.kind = 'timesheet'$$), 'Ana Dueña|timesheet|submitted|Caro Especialista');

SELECT t.as_m('a1');
SELECT public.review_timesheet(t.id('ts'), false, 'Falta el miércoles');
SELECT t.eq('devuelta: avisa a la persona con la nota',
    t.sval($$SELECT (payload->>'event') || '/' || (payload->>'who') || '/' || (payload->>'comment') || '/' || (payload->>'week_from') || '/' || (payload->>'week_to')
             FROM public.notify_outbox WHERE kind = 'timesheet' AND channel = 'email' AND member_id = '$$ || t.id('a3') || $$'$$),
    'returned/Ana Dueña/Falta el miércoles/2026-11-02/2026-11-08');

SELECT t.as_m('a3');
SELECT public.submit_timesheet('2026-11-02');
SELECT t.as_m('a1');
SELECT public.review_timesheet(t.id('ts'), true);
SELECT t.eq('aprobada: avisa a la persona',
    t.sval($$SELECT count(*) FROM public.notify_outbox WHERE kind = 'timesheet' AND channel = 'email' AND member_id = '$$ || t.id('a3') || $$' AND payload->>'event' = 'approved'$$), '1');
-- la clave del aviso de envío lleva submitted_at: dentro de esta transacción now() no cambia, así que el reenvío cae en la misma clave y no duplica
-- (en la app cada envío es otra transacción y vuelve a avisar)
SELECT t.eq('el mismo envío no avisa dos veces a quien aprueba',
    t.sval($$SELECT count(*) FROM public.notify_outbox WHERE kind = 'timesheet' AND channel = 'email' AND member_id = '$$ || t.id('a1') || $$'$$), '1');

-- ---------------------------------------------------------------- aislamiento y seguridad
SELECT t.as_m('b1');
SELECT t.eq('la otra agencia no recibe nada', t.cnt('SELECT 1 FROM public.notify_outbox'), 0);
SELECT t.eq('los disparadores no se pueden llamar desde la API',
    (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'private' AND p.proname IN ('task_comment_notify', 'timesheet_notify')
        AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE'))), 0);

ROLLBACK;
