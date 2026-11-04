-- Vuelta atrás de 20261105000600_portal.sql: quita portal_get / portal_act y sus ayudantes. Se puede repetir sin errores.
BEGIN;
DROP FUNCTION IF EXISTS public.portal_act(text, text, jsonb);
DROP FUNCTION IF EXISTS public.portal_get(text);
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        IF to_regclass('public.share_link') IS NOT NULL THEN DROP FUNCTION IF EXISTS private.portal_payload(public.share_link); END IF;
        IF to_regclass('public.content_item') IS NOT NULL THEN DROP FUNCTION IF EXISTS private.portal_content_visible(public.content_item, date); END IF;
        DROP FUNCTION IF EXISTS private.portal_link(text);
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
