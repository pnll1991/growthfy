-- Semanas de horas: enviar, aprobar, rechazar, reabrir, cierre automático y bloqueo de time_entry (mismos textos que js/data/timesheets.js);
-- alertas timesheet_review / timesheet_rejected; dirección iCal de cada persona (solo la ve ella).
BEGIN;
\ir _setup.sql

SELECT t.eq('por defecto: pregunta las horas al terminar, sin cierre ni aprobación',
    t.sval($$SELECT ask_hours_on_done || '/' || coalesce(timesheet_lock_days::text, 'null') || '/' || timesheet_approval FROM public.tenant_settings WHERE tenant_id = '$$ || t.id('A') || $$'$$),
    'true/null/false');
SELECT t.as_m('a1');
UPDATE public.tenant_settings SET timesheet_approval = true WHERE tenant_id = t.id('A');
SELECT t.as_m('a5');
UPDATE public.tenant_settings SET timesheet_approval = false WHERE tenant_id = t.id('A');
SELECT t.eq('solo lectura no cambia la configuración', t.sval($$SELECT timesheet_approval FROM public.tenant_settings WHERE tenant_id = '$$ || t.id('A') || $$'$$), 'true');
SELECT t.fails($$SELECT public.submit_timesheet('2026-11-02')$$, 'No tenés permiso para cargar horas', 'sin horas:own no envía semanas');

-- ---------------------------------------------------------------- enviar
SELECT t.as_m('a3');
INSERT INTO public.time_entry (member_id, project_id, date, minutes, note) VALUES
    (t.id('a3'), t.id('p1'), '2026-11-02', 60, 'lunes'), (t.id('a3'), t.id('p1'), '2026-11-04', 120, 'miércoles'), (t.id('a3'), t.id('p1'), '2026-11-10', 30, 'esta semana');
SELECT t.set_id('e_mon', (SELECT id FROM public.time_entry WHERE note = 'lunes'));
SELECT t.set_id('e_now', (SELECT id FROM public.time_entry WHERE note = 'esta semana'));
SELECT t.fails($$SELECT public.submit_timesheet('2026-11-03')$$, 'tiene que empezar un lunes', 'la semana empieza un lunes');
SELECT t.fails($$SELECT public.submit_timesheet('2026-11-16')$$, 'todavía no empezó', 'no se envía una semana futura');
SELECT t.set_id('ts', (SELECT id FROM public.submit_timesheet('2026-11-02')));
SELECT t.eq('enviada', t.val($$SELECT status FROM public.timesheet WHERE id = '$$ || t.id('ts') || $$'$$), 'submitted');
SELECT t.fails($$SELECT public.submit_timesheet('2026-11-02')$$, 'Esta semana ya está enviada', 'no se envía dos veces');
SELECT t.fails($$INSERT INTO public.time_entry (member_id, project_id, date, minutes) VALUES ('$$ || t.id('a3') || $$', '$$ || t.id('p1') || $$', '2026-11-05', 30)$$,
    '^La semana del 2/11 ya está enviada: no se pueden cargar, cambiar ni borrar horas. Para corregirla, retirá el envío.$', 'enviada: no se cargan horas');
SELECT t.fails($$UPDATE public.time_entry SET minutes = 90 WHERE id = '$$ || t.id('e_mon') || $$'$$, 'ya está enviada', 'enviada: no se cambian');
SELECT t.fails($$DELETE FROM public.time_entry WHERE id = '$$ || t.id('e_mon') || $$'$$, 'ya está enviada', 'enviada: no se borran');
SELECT t.fails($$UPDATE public.time_entry SET date = '2026-11-03' WHERE id = '$$ || t.id('e_now') || $$'$$, 'La semana del 2/11 ya está enviada', 'no se mueve una hora a una semana enviada');
UPDATE public.time_entry SET minutes = 45 WHERE id = t.id('e_now');
SELECT t.eq('la semana abierta se edita', t.val($$SELECT minutes FROM public.time_entry WHERE id = '$$ || t.id('e_now') || $$'$$), '45');
SELECT t.eq('la persona no tiene alerta para aprobar', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' IN ('timesheet_review', 'timesheet_rejected')), 0);

-- ---------------------------------------------------------------- quién ve y quién aprueba
SELECT t.as_m('a6');
SELECT t.eq('otra especialista no ve semanas ajenas', t.cnt('SELECT 1 FROM public.timesheet'), 0);
SELECT t.fails($$SELECT public.reopen_timesheet('2026-11-02', '$$ || t.id('a3') || $$')$$, 'reabrir la semana de otra persona', 'no reabre semanas ajenas');
SELECT t.as_m('a2');
SELECT t.eq('account (horas:view_all) ve la semana', t.cnt('SELECT 1 FROM public.timesheet'), 1);
SELECT t.fails($$SELECT public.review_timesheet('$$ || t.id('ts') || $$', true)$$, 'No tenés permiso para aprobar horas', 'sin horas:manage_all no aprueba');
SELECT t.eq('account no recibe la alerta para aprobar', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'timesheet_review'), 0);
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve la semana', t.cnt('SELECT 1 FROM public.timesheet'), 0);
SELECT t.fails($$SELECT public.review_timesheet('$$ || t.id('ts') || $$', true)$$, 'No existe o no tenés acceso', 'otra agencia no la aprueba');
SELECT t.eq('week_lock_msg no responde por personas de otra agencia', private.week_lock_msg(t.id('a3'), '2026-11-02'), NULL);

SELECT t.as_m('a1');
SELECT t.eq('alerta para aprobar (clave, regla, texto, entidad)',
    (SELECT (a ->> 'event_key') || '|' || (a ->> 'severity') || '|' || (a ->> 'title') || '|' || (a ->> 'detail') || '|' || (a ->> 'entity_type') || '|' || (a ->> 'entity_id')
       FROM public.current_alerts() a WHERE a ->> 'rule' = 'timesheet_review'),
    'timesheet_review:' || t.id('ts') || ':' || t.sval($$SELECT floor(extract(epoch FROM submitted_at))::bigint FROM public.timesheet WHERE id = '$$ || t.id('ts') || $$'$$)
      || '|info|Caro Especialista envió sus horas de la semana del 02/11|3:00 h para aprobar|timesheet|' || t.id('ts'));
INSERT INTO public.time_entry (member_id, project_id, date, minutes, note) VALUES (t.id('a3'), t.id('p1'), '2026-11-06', 15, 'corrección de la dueña');
SELECT t.eq('horas:manage_all carga en una semana enviada', t.cnt($$SELECT 1 FROM public.time_entry WHERE note = 'corrección de la dueña'$$), 1);
SELECT t.fails($$SELECT public.review_timesheet('$$ || t.id('ts') || $$', false)$$, 'por qué la rechazás', 'rechazar exige una nota');
SELECT t.fails($$SELECT public.review_timesheet('$$ || t.id('ts') || $$', false, ' no ')$$, 'por qué la rechazás', 'la nota tiene al menos 3 caracteres');
SELECT t.fails($$SELECT public.review_timesheet('$$ || t.id('ts') || $$', false, repeat('x', 1001))$$, 'hasta 1000 caracteres', 'la nota tiene hasta 1000');
SELECT t.eq('rechazada', (SELECT status || '/' || review_note || '/' || (reviewed_by = t.id('a1')) FROM public.review_timesheet(t.id('ts'), false, '  Falta el cliente del miércoles  ')),
    'rejected/Falta el cliente del miércoles/true');
SELECT t.fails($$SELECT public.review_timesheet('$$ || t.id('ts') || $$', true)$$, 'no está esperando aprobación', 'una rechazada no se aprueba');
SELECT t.eq('después de rechazar ya no hay nada para aprobar', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'timesheet_review'), 0);

SELECT t.as_m('a3');
SELECT t.eq('alerta de semana rechazada', (SELECT (a ->> 'severity') || '|' || (a ->> 'title') || '|' || (a ->> 'detail') || '|' || (a ->> 'entity_type')
       FROM public.current_alerts() a WHERE a ->> 'rule' = 'timesheet_rejected'),
    'warning|Te rechazaron las horas de la semana del 02/11|Falta el cliente del miércoles|timesheet');
UPDATE public.time_entry SET note = 'lunes · Cliente Uno' WHERE id = t.id('e_mon');
SELECT t.eq('rechazada: se puede corregir', t.cnt($$SELECT 1 FROM public.time_entry WHERE note = 'lunes · Cliente Uno'$$), 1);
SELECT t.eq('reenviar limpia la revisión', (SELECT status || '/' || coalesce(review_note, '-') || '/' || coalesce(reviewed_by::text, '-') FROM public.submit_timesheet('2026-11-02')), 'submitted/-/-');
SELECT t.eq('al reenviar desaparece la alerta de rechazo', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'timesheet_rejected'), 0);

SELECT t.as_m('a1');
SELECT t.eq('aprobada', (SELECT status FROM public.review_timesheet(t.id('ts'), true)), 'approved');
SELECT t.as_m('a3');
SELECT t.fails($$DELETE FROM public.time_entry WHERE id = '$$ || t.id('e_mon') || $$'$$,
    '^La semana del 2/11 ya está aprobada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedile a quien aprueba las horas que la reabra.$', 'aprobada: no se borran');
SELECT t.fails($$SELECT public.reopen_timesheet('2026-11-02')$$, 'ya está aprobada', 'la persona no reabre una semana aprobada');
SELECT t.fails($$SELECT public.submit_timesheet('2026-11-02')$$, 'Esta semana ya está aprobada', 'una aprobada no se reenvía');

-- borrar una tarea deja task_id en null aunque la semana esté aprobada (no es un cambio de horas)
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, assigned_to) VALUES (t.set_id('tk', gen_random_uuid()), t.id('p1'), 'Tarea con horas', t.id('a3'));
SELECT t.as_postgres();
SELECT set_config('growthfy.rpc', 'on', true);
UPDATE public.time_entry SET task_id = t.id('tk') WHERE id = t.id('e_mon');
SELECT set_config('growthfy.rpc', '', true);
SELECT t.as_m('a2');
DELETE FROM public.task WHERE id = t.id('tk');
SELECT t.eq('la tarea se borra y la hora queda sin tarea', t.sval($$SELECT coalesce(task_id::text, 'null') FROM public.time_entry WHERE id = '$$ || t.id('e_mon') || $$'$$), 'null');

-- ---------------------------------------------------------------- reabrir
SELECT t.as_m('a1');
SELECT public.reopen_timesheet('2026-11-02', t.id('a3'));
SELECT t.eq('horas:manage_all reabre una aprobada', t.sval($$SELECT count(*)::int FROM public.timesheet WHERE member_id = '$$ || t.id('a3') || $$'$$), '0');
SELECT t.fails($$SELECT public.reopen_timesheet('2026-11-02', '$$ || t.id('a3') || $$')$$, 'no está enviada', 'reabrir una semana abierta');
SELECT t.as_m('a3');
UPDATE public.time_entry SET minutes = 75 WHERE id = t.id('e_mon');
SELECT t.eq('reabierta: se edita', t.val($$SELECT minutes FROM public.time_entry WHERE id = '$$ || t.id('e_mon') || $$'$$), '75');
SELECT public.submit_timesheet('2026-11-09');
SELECT public.reopen_timesheet('2026-11-09');
SELECT t.eq('la persona retira su envío', t.cnt('SELECT 1 FROM public.timesheet'), 0);

-- ---------------------------------------------------------------- cierre automático (hoy = jueves 12/11)
SELECT t.as_m('a1');
UPDATE public.tenant_settings SET timesheet_lock_days = 3 WHERE tenant_id = t.id('A');
SELECT t.fails($$UPDATE public.tenant_settings SET timesheet_lock_days = 61 WHERE tenant_id = '$$ || t.id('A') || $$'$$, 'settings_timesheet_lock_days', 'el cierre va de 0 a 60 días');
SELECT t.as_m('a3');
SELECT t.fails($$INSERT INTO public.time_entry (member_id, project_id, date, minutes) VALUES ('$$ || t.id('a3') || $$', '$$ || t.id('p1') || $$', '2026-11-03', 30)$$,
    '^La semana del 2/11 ya está cerrada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedíselo a quien administra las horas.$', 'domingo 8/11 + 3 días < hoy: cerrada');
INSERT INTO public.time_entry (member_id, project_id, date, minutes) VALUES (t.id('a3'), t.id('p1'), '2026-11-11', 30);
SELECT t.eq('la semana en curso sigue abierta', t.cnt($$SELECT 1 FROM public.time_entry WHERE date = '2026-11-11'$$), 1);
SELECT t.as_m('a1');
UPDATE public.tenant_settings SET timesheet_lock_days = 4 WHERE tenant_id = t.id('A');
SELECT t.as_m('a3');
INSERT INTO public.time_entry (member_id, project_id, date, minutes, note) VALUES (t.id('a3'), t.id('p1'), '2026-11-03', 30, 'justo a tiempo');
SELECT t.eq('con 4 días todavía está abierta (8/11 + 4 = hoy)', t.cnt($$SELECT 1 FROM public.time_entry WHERE note = 'justo a tiempo'$$), 1);
SELECT t.as_m('a1');
UPDATE public.tenant_settings SET timesheet_lock_days = 0 WHERE tenant_id = t.id('A');
SELECT t.as_m('a3');
SELECT public.submit_timesheet('2026-11-02');
SELECT t.as_m('a1');
SELECT public.review_timesheet((SELECT id FROM public.timesheet WHERE member_id = t.id('a3') AND week_start = '2026-11-02'), false, 'Revisá el martes');
SELECT t.as_m('a3');
INSERT INTO public.time_entry (member_id, project_id, date, minutes, note) VALUES (t.id('a3'), t.id('p1'), '2026-11-03', 15, 'después del rechazo');
SELECT t.eq('una semana rechazada se corrige aunque haya pasado el cierre', t.cnt($$SELECT 1 FROM public.time_entry WHERE note = 'después del rechazo'$$), 1);

-- ---------------------------------------------------------------- calendario de cada persona
SELECT t.as_m('a3');
INSERT INTO public.member_calendar (member_id, ics_url) VALUES (t.id('a3'), '  webcal://calendar.google.com/calendar/ical/caro%40norte.test/private-abc123/basic.ics ');
SELECT t.eq('webcal:// se guarda como https://', t.val('SELECT ics_url FROM public.member_calendar'), 'https://calendar.google.com/calendar/ical/caro%40norte.test/private-abc123/basic.ics');
SELECT t.fails($$INSERT INTO public.member_calendar (member_id, ics_url) VALUES ('$$ || t.id('a2') || $$', 'https://outlook.office365.com/owa/calendar/x/reachcalendar.ics')$$,
    'row-level security', 'no se guarda la dirección de otra persona');
SELECT t.fails($$UPDATE public.member_calendar SET ics_url = 'http://ejemplo.com/cal.ics'$$, 'member_calendar_url', 'solo https');
UPDATE public.member_calendar SET ics_url = 'https://outlook.office365.com/owa/calendar/abc/def/reachcalendar.ics';
SELECT t.eq('la persona la cambia', t.cnt($$SELECT 1 FROM public.member_calendar WHERE ics_url LIKE 'https://outlook%'$$), 1);
SELECT t.as_m('a1');
SELECT t.eq('ni la dueña ve la dirección de otra persona', t.cnt('SELECT 1 FROM public.member_calendar'), 0);
UPDATE public.member_calendar SET ics_url = 'https://evil.example/x.ics';
DELETE FROM public.member_calendar;
SELECT t.eq('ni la cambia ni la borra', t.sval($$SELECT count(*)::int FROM public.member_calendar WHERE ics_url LIKE 'https://outlook%'$$), '1');
SELECT t.as_m('a3');
DELETE FROM public.member_calendar;
SELECT t.eq('la persona la borra', t.sval('SELECT count(*)::int FROM public.member_calendar'), '0');

ROLLBACK;
