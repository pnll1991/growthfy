-- Vuelta atrás de 20261205000100_invoice_issuer_data.sql: saca Ingresos Brutos e inicio de actividades de la agencia y de las entidades
-- facturadoras (los valores cargados se pierden). La hoja impresa vuelve a salir sin esos datos. Se puede repetir.
BEGIN;
DO $do$ BEGIN
    IF to_regclass('public.tenant_settings') IS NOT NULL THEN
        ALTER TABLE public.tenant_settings DROP COLUMN IF EXISTS gross_income, DROP COLUMN IF EXISTS activity_start;
    END IF;
    IF to_regclass('public.billing_entity') IS NOT NULL THEN
        ALTER TABLE public.billing_entity DROP COLUMN IF EXISTS gross_income, DROP COLUMN IF EXISTS activity_start;
    END IF;
END $do$;
NOTIFY pgrst, 'reload schema';
COMMIT;
