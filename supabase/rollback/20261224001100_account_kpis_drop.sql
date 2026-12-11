-- Conservar los totales de kpi_snapshot. Se pierde el detalle por cuenta y
-- se deberán volver a sincronizar las conexiones si se reaplica la migración.
BEGIN;
DO $$
BEGIN
    IF to_regprocedure('private.connection_service(text,uuid,jsonb)') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS public.connection_service(text, uuid, jsonb);
        ALTER FUNCTION private.connection_service(text, uuid, jsonb) SET SCHEMA public;
        GRANT EXECUTE ON FUNCTION public.connection_service(text, uuid, jsonb) TO service_role;
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.kpi_account_key(text, text);
DROP SEQUENCE IF EXISTS private.kpi_sync_revision;
DROP TABLE IF EXISTS private.kpi_observation;
NOTIFY pgrst, 'reload schema';
COMMIT;
