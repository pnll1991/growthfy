-- Vuelta atrás de 20261115000100_billing_entity.sql: las facturas vuelven a ser de la agencia (se pierde a qué entidad pertenecía cada una). Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regclass('public.invoice') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS b_invoice_entity_lock ON public.invoice;
        DROP TRIGGER IF EXISTS a_same_tenant ON public.invoice;
        CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client');
        ALTER TABLE public.invoice DROP COLUMN IF EXISTS billing_entity_id;
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.invoice_entity_lock();
DROP TABLE IF EXISTS public.billing_entity;
NOTIFY pgrst, 'reload schema';
COMMIT;
