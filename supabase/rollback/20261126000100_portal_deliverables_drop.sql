-- Vuelta atrás de 20261126000100_portal_deliverables.sql: portal_payload vuelve a la versión anterior (con horas siempre, sin entregables). Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regprocedure('private.portal_payload_base(public.share_link)') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.portal_payload(public.share_link);
        ALTER FUNCTION private.portal_payload_base(public.share_link) RENAME TO portal_payload;
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.portal_deliverables(uuid, date);
NOTIFY pgrst, 'reload schema';
COMMIT;
