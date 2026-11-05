-- Vuelta atrás de 20261116000100_notifications.sql: se pierden las preferencias, la configuración y la cola de notificaciones. Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regclass('public.content_comment') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_notify_reply ON public.content_comment; END IF;
    IF to_regclass('public.proposal') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_notify_reply ON public.proposal; END IF;
    IF to_regclass('public.client_strategy') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_notify_reply ON public.client_strategy; END IF;
    IF to_regclass('public.activity') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_notify_reply ON public.activity; END IF;
END $$;
DROP FUNCTION IF EXISTS public.send_test_notification();
DROP FUNCTION IF EXISTS public.notify_mark(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.notify_claim(integer, uuid[]);
DROP FUNCTION IF EXISTS public.notify_enqueue_due(timestamptz);
DROP FUNCTION IF EXISTS private.notify_strategy_comment();
DROP FUNCTION IF EXISTS private.notify_strategy();
DROP FUNCTION IF EXISTS private.notify_proposal();
DROP FUNCTION IF EXISTS private.notify_content_comment();
DROP FUNCTION IF EXISTS private.notify_reply(uuid, uuid[], jsonb, text);
DROP TABLE IF EXISTS public.notify_outbox;
DROP TABLE IF EXISTS public.notify_pref;
DROP TABLE IF EXISTS public.notify_settings;
DO $$ BEGIN
    IF to_regtype('public.member') IS NOT NULL THEN
        EXECUTE 'DROP FUNCTION IF EXISTS private.notify_digest_for(public.member)';
        EXECUTE 'DROP FUNCTION IF EXISTS private.notify_week_gap(public.member, date)';
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.notify_in_window(text, timestamp);
DROP FUNCTION IF EXISTS private.enqueue_notification_safe(uuid, text, jsonb, text);
DROP FUNCTION IF EXISTS private.enqueue_notification(uuid, text, jsonb, text);
DROP FUNCTION IF EXISTS private.notify_settings_touch();
DROP FUNCTION IF EXISTS private.notify_pref_guard();
DROP FUNCTION IF EXISTS private.notify_valid_slots(jsonb);
DROP FUNCTION IF EXISTS private.notify_kinds();
NOTIFY pgrst, 'reload schema';
COMMIT;
