-- Vuelta atrás de 20261122000100_arca.sql: se pierden la configuración de ARCA, los certificados guardados y el registro de comprobantes
-- pedidos a ARCA. El CAE y el número fiscal que ya se copiaron a cada factura (invoice.cae, invoice.fiscal_number) quedan. Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regclass('public.invoice') IS NOT NULL THEN DROP TRIGGER IF EXISTS c_invoice_arca_guard ON public.invoice; END IF;
END $$;
DROP FUNCTION IF EXISTS public.arca_service(text, uuid, jsonb);
DROP FUNCTION IF EXISTS private.arca_issuer(uuid, uuid);
DROP FUNCTION IF EXISTS private.invoice_arca_guard();
DROP FUNCTION IF EXISTS private.arca_invoice_state(uuid);
DROP TABLE IF EXISTS public.arca_document;
DROP TABLE IF EXISTS private.arca_ticket;
DROP TABLE IF EXISTS private.arca_credential;
DROP TABLE IF EXISTS public.arca_config;
DROP FUNCTION IF EXISTS private.arca_config_bu();
NOTIFY pgrst, 'reload schema';
COMMIT;
