-- Vuelta atrás de 20261114000100_fx_auto.sql: quita la función de sincronización y la fuente automática. Las cotizaciones ya guardadas quedan. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.fx_sync(jsonb, date);
ALTER TABLE IF EXISTS public.tenant_settings DROP COLUMN IF EXISTS fx_auto_source;
NOTIFY pgrst, 'reload schema';
COMMIT;
