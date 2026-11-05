-- Notificaciones fuera de la app: preferencias (cada persona solo la suya, opt-in de WhatsApp fechado por la base), configuración por agencia,
-- outbox (solo lectura de lo propio y sin el contenido), enqueue_notification idempotente, recordatorio de horas (solo a quien le faltan, nunca a
-- invitaciones pendientes ni inactivas), resumen semanal (current_alerts como cada persona; sin finanzas solo lo propio), claim / mark solo para
-- service_role, la prueba de la persona y los avisos de respuestas del cliente desde el portal. Hoy = 2026-11-12 (jueves).
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.as_service() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM set_config('role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
END $$;
GRANT EXECUTE ON FUNCTION t.as_service() TO authenticated, anon;
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT SELECT, INSERT ON t.tok TO anon, authenticated;
CREATE FUNCTION t.tk(p_k text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT token FROM t.tok WHERE k = p_k $$;
GRANT EXECUTE ON FUNCTION t.tk(text) TO anon, authenticated;
-- filas de la outbox de las agencias de prueba (como dueño de la base)
CREATE FUNCTION t.ob(p_where text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE r text;
BEGIN
    EXECUTE 'SELECT string_agg(k, '','' ORDER BY k) FROM (SELECT coalesce((SELECT i.k FROM t.ids i WHERE i.id = o.member_id AND i.k ~ ''^[ab][0-9]$''), ''?'') || '':'' || o.kind || '':'' || o.channel AS k
               FROM public.notify_outbox o WHERE o.tenant_id IN (t.id(''A''), t.id(''B'')) AND (' || p_where || ')) q' INTO r;
    RETURN r;
END $$;
GRANT EXECUTE ON FUNCTION t.ob(text) TO authenticated, anon;
GRANT USAGE ON SCHEMA t TO service_role;
GRANT SELECT ON t.ids, t.tok TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO service_role;

-- ---------------------------------------------------------------- preferencias: cada persona la suya
SELECT t.as_m('a3');
INSERT INTO public.notify_pref (member_id, email_kinds) VALUES (t.id('a3'), '{client_reply,timesheet_reminder,client_reply}');
SELECT t.eq('la persona guarda sus preferencias (sin repetidos)', t.val('SELECT array_to_string(email_kinds, '','') FROM public.notify_pref'), 'client_reply,timesheet_reminder');
SELECT t.fails(format($$INSERT INTO public.notify_pref (member_id) VALUES (%L)$$, t.id('a2')), 'row-level security', 'no crea las preferencias de otra persona');
SELECT t.fails($$UPDATE public.notify_pref SET whatsapp_opt_in = true$$, 'notify_pref_opt_in_number', 'el consentimiento de WhatsApp exige número');
SELECT t.fails($$UPDATE public.notify_pref SET whatsapp_number = '11 2233-4455'$$, 'notify_pref_whatsapp_number_check', 'el número va en formato internacional');
SELECT t.fails($$UPDATE public.notify_pref SET email_kinds = '{spam}'$$, 'notify_pref_email_kinds_check', 'solo tipos de aviso conocidos');
UPDATE public.notify_pref SET whatsapp_number = '+5491122334455', whatsapp_opt_in = true, whatsapp_opt_in_at = '2020-01-01';
SELECT t.ok((SELECT whatsapp_opt_in_at > '2025-01-01' FROM public.notify_pref), 'la fecha del consentimiento la pone la base');
UPDATE public.notify_pref SET whatsapp_opt_in = false;
SELECT t.ok((SELECT whatsapp_opt_in_at IS NULL FROM public.notify_pref), 'sin consentimiento no queda fecha');

SELECT t.as_m('a2');
INSERT INTO public.notify_pref (member_id, email_kinds, whatsapp_kinds, whatsapp_number, whatsapp_opt_in)
VALUES (t.id('a2'), '{weekly_digest,client_reply}', '{timesheet_reminder}', '+5491155556666', true);
SELECT t.eq('cada persona ve solo sus preferencias', t.cnt('SELECT 1 FROM public.notify_pref'), 1);
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve preferencias', t.cnt('SELECT 1 FROM public.notify_pref'), 0);

-- ---------------------------------------------------------------- configuración de la agencia
SELECT t.as_m('a3');
SELECT t.fails($$INSERT INTO public.notify_settings (whatsapp_enabled) VALUES (true)$$, 'row-level security', 'sin agencia:manage no se configura');
SELECT t.as_m('a1');
SELECT t.fails($$INSERT INTO public.notify_settings (reminder_slots) VALUES ('[{"dow":8,"time":"16:00"}]')$$, 'notify_settings_slots_check', 'día de la semana inválido');
SELECT t.fails($$INSERT INTO public.notify_settings (reminder_slots) VALUES ('[{"dow":5,"time":"25:00"}]')$$, 'notify_settings_slots_check', 'hora inválida');
INSERT INTO public.notify_settings (whatsapp_enabled) VALUES (true);
SELECT t.as_m('a3');
SELECT t.eq('todo el equipo lee la configuración', t.val('SELECT whatsapp_enabled::text FROM public.notify_settings'), 'true');
UPDATE public.notify_settings SET email_enabled = false;
SELECT t.eq('y no la cambia', t.val('SELECT email_enabled::text FROM public.notify_settings'), 'true');
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no la ve', t.cnt('SELECT 1 FROM public.notify_settings'), 0);

-- ---------------------------------------------------------------- enqueue_notification
SELECT t.as_postgres();
INSERT INTO public.member (tenant_id, auth_user_id, name, email, role_id, weekly_capacity_minutes)
VALUES (t.id('A'), NULL, 'Pía Pendiente', 'pia@norte.test', t.id('role_SPECIALIST'), 2400);
SELECT t.set_id('a7', (SELECT id FROM public.member WHERE email = 'pia@norte.test'));
SELECT t.fails($$SELECT private.enqueue_notification(t.id('a1'), 'spam', '{}', 'x')$$, 'Tipo de aviso desconocido', 'tipo desconocido');
SELECT t.fails($$SELECT private.enqueue_notification(t.id('a1'), 'mention', '{}', ' ')$$, 'Falta la clave', 'sin clave');
SELECT t.eq('mention llega por email por defecto', private.enqueue_notification(t.id('a1'), 'mention', '{"who":"Caro"}', 'mention:c1:a1'), 1);
SELECT t.eq('la misma clave no se encola dos veces', private.enqueue_notification(t.id('a1'), 'mention', '{"who":"Caro"}', 'mention:c1:a1'), 0);
SELECT t.eq('invitación pendiente: nada', private.enqueue_notification(t.id('a7'), 'mention', '{}', 'mention:c1:a7'), 0);
SELECT t.eq('la persona sacó ese tipo del email: nada', private.enqueue_notification(t.id('a3'), 'mention', '{}', 'mention:c1:a3'), 0);
SELECT t.eq('WhatsApp con opt-in y agencia con WhatsApp: un solo canal elegido', private.enqueue_notification(t.id('a2'), 'timesheet_reminder', '{}', 'tr:x:a2'), 1);
SELECT t.eq('por WhatsApp', t.ob($$o.dedupe_key = 'tr:x:a2'$$), 'a2:timesheet_reminder:whatsapp');
DELETE FROM public.notify_outbox;

-- ---------------------------------------------------------------- outbox desde el navegador
SELECT private.enqueue_notification(t.id('a3'), 'client_reply', '{"secret":"x"}', 'k:a3');
SELECT private.enqueue_notification(t.id('a1'), 'mention', '{}', 'k:a1');
SELECT t.as_m('a3');
SELECT t.eq('cada persona lee solo sus envíos', t.cnt('SELECT id, kind, channel, status, sent_at FROM public.notify_outbox'), 1);
SELECT t.fails('SELECT payload FROM public.notify_outbox', 'permission denied', 'sin el contenido del mensaje');
SELECT t.fails($$INSERT INTO public.notify_outbox (tenant_id, member_id, kind, channel, dedupe_key) VALUES (t.id('A'), t.id('a3'), 'test', 'email', 'z')$$, 'permission denied', 'nadie encola desde el navegador');
SELECT t.as_anon();
SELECT t.fails('SELECT id FROM public.notify_outbox', 'permission denied', 'anon no lee la outbox');
SELECT t.as_postgres();
DELETE FROM public.notify_outbox;

-- ---------------------------------------------------------------- service_role: solo él corre lo programado
SELECT t.as_m('a1');
SELECT t.fails('SELECT public.notify_enqueue_due()', 'permission denied', 'una persona no corre lo programado');
SELECT t.fails('SELECT * FROM public.notify_claim()', 'permission denied', 'ni reclama envíos');
SELECT t.fails($$SELECT public.notify_mark(gen_random_uuid(), 'sent')$$, 'permission denied', 'ni los marca');
SELECT t.as_anon();
SELECT t.fails('SELECT public.notify_enqueue_due()', 'permission denied', 'anon tampoco');

-- ---------------------------------------------------------------- recordatorio de horas
SELECT t.as_postgres();
UPDATE public.member SET active = false WHERE id = t.id('a6');
INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes)
SELECT t.id('A'), t.id('a3'), t.id('p1'), d, 600 FROM unnest(ARRAY['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']::date[]) d;
SELECT t.as_service();
SELECT public.notify_enqueue_due('2026-11-12 19:30+00');   -- jueves: no hay horario
SELECT t.eq('jueves a las 16:30: nada', t.ob('true'), NULL);
SELECT public.notify_enqueue_due('2026-11-13 18:30+00');   -- viernes 15:30 en Buenos Aires: todavía no
SELECT t.eq('viernes antes de las 16: nada', t.ob('true'), NULL);
SELECT public.notify_enqueue_due('2026-11-13 19:30+00');   -- viernes 16:30
SELECT t.eq('viernes 16:30: a quien le faltan horas (a3 cargó la semana; a5 sin horas, a6 inactiva y a7 pendiente no), por su canal',
    t.ob('true'), 'a1:timesheet_reminder:email,a2:timesheet_reminder:whatsapp,a4:timesheet_reminder:email,b1:timesheet_reminder:email');
SELECT t.eq('correrlo otra vez no duplica', (public.notify_enqueue_due('2026-11-13 20:15+00') ->> 'reminders')::int, 0);
SELECT t.eq('el payload trae la semana y cuánto falta (capacidad de a1: 30 h)',
    t.sval($$SELECT payload ->> 'week_from' || '/' || (payload ->> 'week_to') || '/' || (payload ->> 'expected') || '/' || (payload ->> 'missing') || '/' || (payload ->> 'path')
            FROM public.notify_outbox WHERE member_id = t.id('a1')$$), '2026-11-09/2026-11-13/1800/1800/#/horas');
SELECT public.notify_enqueue_due('2026-11-13 22:30+00');   -- viernes 19:30: pasó la ventana de 2 horas
SELECT t.eq('fuera de la ventana no encola', t.cnt($$SELECT 1 FROM public.notify_outbox WHERE kind = 'timesheet_reminder' AND tenant_id IN (t.id('A'), t.id('B'))$$), 4);
SELECT t.eq('la sesión queda como estaba', coalesce(current_setting('request.jwt.claims', true), ''), '{"role" : "service_role"}');

-- ---------------------------------------------------------------- lunes: semana anterior + resumen semanal
SELECT t.as_postgres();
DELETE FROM public.notify_outbox;
UPDATE public.client SET health = 'risk' WHERE id = t.id('c1');
SELECT t.as_service();
SELECT public.notify_enqueue_due('2026-11-16 12:15+00');   -- lunes 09:15
SELECT t.eq('lunes: recordatorio de la semana anterior y resumen (a3 sin nada a cargo y a5 solo lectura no lo reciben)',
    t.ob('true'), 'a1:timesheet_reminder:email,a1:weekly_digest:email,a2:timesheet_reminder:whatsapp,a2:weekly_digest:email,'
                  'a4:timesheet_reminder:email,a4:weekly_digest:email,b1:timesheet_reminder:email,b1:weekly_digest:email');
SELECT t.eq('el lunes mira la semana anterior completa',
    t.sval($$SELECT payload ->> 'week_from' || '/' || (payload ->> 'week_to') || '/' || (payload ->> 'closing') FROM public.notify_outbox WHERE member_id = t.id('a1') AND kind = 'timesheet_reminder'$$),
    '2026-11-09/2026-11-15/true');
SELECT t.eq('a2 (account, sin finanzas): solo lo suyo, con el cliente en riesgo',
    t.sval($$SELECT payload ->> 'scope' || '|' || (SELECT string_agg(DISTINCT i ->> 'rule', ',') FROM jsonb_array_elements(payload -> 'items') i) || '|' || (payload -> 'clients_at_risk' -> 0 ->> 'name')
            FROM public.notify_outbox WHERE member_id = t.id('a2') AND kind = 'weekly_digest'$$), 'mine|burn_over|Cliente Uno');
SELECT t.eq('a1 (dueña): toda la agencia, con las mismas reglas que la campana',
    t.sval($$SELECT payload ->> 'scope' || '|' || (SELECT string_agg(DISTINCT i ->> 'rule', ',' ORDER BY i ->> 'rule') FROM jsonb_array_elements(payload -> 'items') i)
            FROM public.notify_outbox WHERE member_id = t.id('a1') AND kind = 'weekly_digest'$$), 'agency|burn_over,period_unbilled');
SELECT t.eq('a4 (finanzas) no ve el consumo de horas (no es su audiencia en la campana)',
    t.sval($$SELECT (SELECT string_agg(DISTINCT i ->> 'rule', ',') FROM jsonb_array_elements(payload -> 'items') i) FROM public.notify_outbox WHERE member_id = t.id('a4') AND kind = 'weekly_digest'$$),
    'period_unbilled');
SELECT t.eq('el resumen tampoco se duplica', (public.notify_enqueue_due('2026-11-16 13:00+00') ->> 'digests')::int, 0);

-- la agencia apaga el resumen y los recordatorios
SELECT t.as_postgres();
DELETE FROM public.notify_outbox;
UPDATE public.notify_settings SET digest_enabled = false, reminders_enabled = false WHERE tenant_id = t.id('A');
SELECT t.as_service();
SELECT public.notify_enqueue_due('2026-11-23 12:15+00');
SELECT t.eq('apagado en la agencia A: solo le llega a B', t.ob('true'), 'b1:timesheet_reminder:email,b1:weekly_digest:email');

-- ---------------------------------------------------------------- reclamar y marcar
SELECT t.as_postgres();
UPDATE public.notify_settings SET digest_enabled = true, reminders_enabled = true WHERE tenant_id = t.id('A');
SELECT private.enqueue_notification(t.id('a1'), 'mention', '{}', 'm:1'), private.enqueue_notification(t.id('a2'), 'timesheet_reminder', '{}', 'm:2'),
       private.enqueue_notification(t.id('a4'), 'mention', '{}', 'm:3');
SELECT t.as_service();
CREATE TEMP TABLE got AS SELECT j FROM public.notify_claim(1, ARRAY(SELECT id FROM public.notify_outbox WHERE dedupe_key IN ('m:1', 'm:2'))) j;
INSERT INTO got SELECT j FROM public.notify_claim(5, ARRAY(SELECT id FROM public.notify_outbox WHERE dedupe_key IN ('m:1', 'm:2'))) j;
SELECT t.eq('reclama hasta el límite y lo reclamado no se repite', (SELECT count(DISTINCT j ->> 'id')::int FROM got), 2);
SELECT t.eq('con la persona, la agencia y el canal', (SELECT j -> 'agency' ->> 'name' || '/' || (j ->> 'attempts') || '/' || (j ->> 'channel_enabled') FROM got WHERE j -> 'member' ->> 'name' = 'Ana Dueña'),
    'Agencia Norte/1/true');
SELECT t.eq('el número de WhatsApp solo con opt-in', (SELECT j -> 'member' ->> 'whatsapp_to' FROM got WHERE j ->> 'channel' = 'whatsapp'), '+5491155556666');
SELECT t.eq('lo reclamado queda bloqueado', (SELECT count(*)::int FROM public.notify_claim(50, ARRAY(SELECT id FROM public.notify_outbox WHERE dedupe_key LIKE 'm:%'))), 1);
SELECT t.eq('enviado', public.notify_mark((SELECT (j ->> 'id')::uuid FROM got WHERE j ->> 'channel' = 'email'), 'sent', NULL, 're_123'), 'sent');
SELECT t.eq('falló: se reintenta', public.notify_mark((SELECT (j ->> 'id')::uuid FROM got WHERE j ->> 'channel' = 'whatsapp'), 'failed', 'timeout'), 'queued');
SELECT t.ok((SELECT next_attempt_at > now() AND locked_until IS NULL AND last_error = 'timeout' FROM public.notify_outbox WHERE dedupe_key = 'm:2'), 'reintento más tarde, con el error');
SELECT t.eq('todavía no toca reintentar', (SELECT count(*)::int FROM public.notify_claim(50, ARRAY(SELECT id FROM public.notify_outbox WHERE dedupe_key = 'm:2'))), 0);
UPDATE public.notify_outbox SET attempts = 3 WHERE dedupe_key = 'm:2';
SELECT t.eq('al tercer intento queda fallado', public.notify_mark((SELECT id FROM public.notify_outbox WHERE dedupe_key = 'm:2'), 'failed', 'timeout'), 'failed');
SELECT t.eq('salteado con el motivo', public.notify_mark((SELECT id FROM public.notify_outbox WHERE dedupe_key = 'm:3'), 'skipped', 'Falta RESEND_API_KEY'), 'skipped');
SELECT t.eq('uno cerrado no se vuelve a tocar', public.notify_mark((SELECT id FROM public.notify_outbox WHERE dedupe_key = 'm:3'), 'sent'), 'skipped');
SELECT t.fails($$SELECT public.notify_mark(gen_random_uuid(), 'sent')$$, 'No existe ese envío', 'envío desconocido');
SELECT t.fails($$SELECT public.notify_mark(gen_random_uuid(), 'perdido')$$, 'Estado inválido', 'estado inválido');
SELECT t.eq('quedó registrado', t.sval($$SELECT string_agg(dedupe_key || '=' || status || coalesce('/' || provider_id, ''), ',' ORDER BY dedupe_key) FROM public.notify_outbox WHERE dedupe_key LIKE 'm:%'$$),
    'm:1=sent/re_123,m:2=failed,m:3=skipped');

-- ---------------------------------------------------------------- enviar prueba
SELECT t.as_m('a2');
SELECT t.eq('la prueba sale por todos los canales activos de la persona', array_length(public.send_test_notification(), 1), 2);
SELECT public.send_test_notification(); SELECT public.send_test_notification(); SELECT public.send_test_notification(); SELECT public.send_test_notification();
SELECT t.fails('SELECT public.send_test_notification()', 'Ya mandaste 5 pruebas', 'hasta 5 por hora');
SELECT t.as_m('a1');
UPDATE public.notify_settings SET email_enabled = false, whatsapp_enabled = false;
SELECT t.as_m('a3');
SELECT t.fails('SELECT public.send_test_notification()', 'No tenés ningún canal activo', 'sin canal: dice qué activar');
SELECT t.as_m('a1');
UPDATE public.notify_settings SET email_enabled = true, whatsapp_enabled = true;

-- ---------------------------------------------------------------- respuestas del cliente (portal)
SELECT t.as_postgres();
DELETE FROM public.notify_outbox;
INSERT INTO public.content_item (id, tenant_id, client_id, title, status, publish_on, assigned_to)
VALUES (t.set_id('ci1', gen_random_uuid()), t.id('A'), t.id('c1'), 'Reel de noviembre', 'client_review', '2026-11-25', t.id('a3'));
INSERT INTO public.share_link (id, tenant_id, kind, client_id) VALUES (t.set_id('l_content', gen_random_uuid()), t.id('A'), 'content', t.id('c1')),
                                                                     (t.set_id('l_portal', gen_random_uuid()), t.id('A'), 'portal', t.id('c1'));
INSERT INTO t.tok SELECT replace(k, 'l_', ''), l.token FROM t.ids JOIN public.share_link l ON l.id = t.ids.id WHERE k LIKE 'l\_%';

SELECT t.as_anon();
SELECT public.portal_act(t.tk('content'), 'content_approve', jsonb_build_object('item_id', t.id('ci1'), 'name', 'Laura'));
SELECT t.as_postgres();
SELECT t.eq('aprobó un contenido: avisa a la persona asignada y al responsable del cliente', t.ob('true'), 'a2:client_reply:email,a3:client_reply:email');
SELECT t.eq('con quién y qué', t.sval($$SELECT payload ->> 'event' || '/' || (payload ->> 'who') || '/' || (payload ->> 'title') || '/' || (payload ->> 'client') FROM public.notify_outbox WHERE member_id = t.id('a3')$$),
    'content_approved/Laura/Reel de noviembre/Cliente Uno');
SELECT t.as_m('a3');
INSERT INTO public.content_comment (content_item_id, author_name, body) VALUES (t.id('ci1'), 'Caro', 'Listo, la programo');
SELECT t.as_postgres();
SELECT t.eq('un comentario de la agencia no avisa', t.sval('SELECT count(*)::text FROM public.notify_outbox'), '2');

-- propuesta: pide cambios y después acepta
SELECT t.as_m('a2');
INSERT INTO public.deal (id, title, company_name, value_cents, currency, owner_id) VALUES (t.set_id('d1', gen_random_uuid()), 'Performance Acme', 'Acme', 100000, 'ARS', t.id('a2'));
INSERT INTO public.proposal (id, deal_id, title, currency) VALUES (t.set_id('pr1', gen_random_uuid()), t.id('d1'), 'Performance para Acme', 'ARS');
INSERT INTO public.proposal_item (proposal_id, position, kind, title, quantity, unit_cents, amount_cents) VALUES (t.id('pr1'), 0, 'one_off', 'Setup', 1, 100000, 1);
INSERT INTO t.tok SELECT 'pr1', token FROM public.send_proposal(t.id('pr1'));
SELECT t.as_postgres();
DELETE FROM public.notify_outbox;
SELECT t.as_anon();
SELECT public.portal_act(t.tk('pr1'), 'proposal_changes', '{"comment": "Bajá el precio del setup"}');
SELECT public.portal_act(t.tk('pr1'), 'proposal_accept', '{"name": "Lucía", "email": "lucia@acme.test"}');
SELECT t.as_postgres();
SELECT t.eq('pidió cambios y aceptó: avisa al responsable de la oportunidad',
    t.sval($$SELECT string_agg(payload ->> 'event' || '/' || (payload ->> 'who'), ',' ORDER BY created_at, payload ->> 'event' DESC) FROM public.notify_outbox WHERE member_id = t.id('a2')$$),
    'proposal_changes/Acme,proposal_accepted/Lucía');

-- estrategia: aprobación y comentario desde el portal; la aprobación interna no avisa
SELECT t.as_m('a1');
SELECT public.save_strategy(t.id('c1'), '{"summary": "Crecer en Instagram", "share_in_portal": true}');
SELECT public.set_strategy_status(t.id('c1'), 'in_review');
SELECT t.as_postgres();
DELETE FROM public.notify_outbox;
SELECT t.as_anon();
SELECT public.portal_act(t.tk('portal'), 'strategy_approve', '{"name": "Laura"}');
SELECT public.portal_act(t.tk('portal'), 'strategy_comment', '{"name": "Laura", "comment": "Sumemos TikTok"}');
SELECT t.as_postgres();
SELECT t.eq('aprobó y comentó la estrategia: avisa al responsable del cliente',
    t.sval($$SELECT string_agg(payload ->> 'event' || '/' || (payload ->> 'who') || '/' || (payload ->> 'comment'), ',' ORDER BY payload ->> 'event') FROM public.notify_outbox WHERE member_id = t.id('a2')$$),
    'strategy_approved/Laura/,strategy_comment/Laura/Sumemos TikTok');
SELECT t.as_m('a1');
SELECT public.set_strategy_status(t.id('c1'), 'in_review');
SELECT public.set_strategy_status(t.id('c1'), 'approved');
SELECT t.as_postgres();
SELECT t.eq('aprobarla desde la agencia no avisa', t.sval('SELECT count(*)::text FROM public.notify_outbox'), '2');

-- sin responsable: le llega a la persona dueña de la agencia
UPDATE public.client SET owner_id = NULL WHERE id = t.id('c1');
UPDATE public.content_item SET assigned_to = NULL, status = 'client_review' WHERE id = t.id('ci1');
DELETE FROM public.notify_outbox;
SELECT t.as_anon();
SELECT public.portal_act(t.tk('content'), 'content_changes', jsonb_build_object('item_id', t.id('ci1'), 'name', 'Laura', 'comment', 'Otro color'));
SELECT t.as_postgres();
SELECT t.eq('sin responsable: la dueña', t.ob('true'), 'a1:client_reply:email');

ROLLBACK;
