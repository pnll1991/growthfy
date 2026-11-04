-- Vuelta atrás de 20261104000100_baseline.sql: borra TODAS las tablas de Growthfy, sus datos, la vista member_public y el esquema private.
-- Aplicar antes las vueltas atrás de las migraciones posteriores (orden inverso). Se puede repetir sin errores.
-- ¡Destructivo! En producción, hacer un backup antes.
BEGIN;
DROP VIEW IF EXISTS public.member_public;
DROP TABLE IF EXISTS public.alert_state, public.fx_rate, public.payment, public.invoice_line, public.time_entry, public.expense, public.invoice,
    public.task, public.project_fee, public.project, public.activity, public.onboarding_item, public.client_access, public.contact, public.client,
    public.tenant_settings, public.member, public.role, public.tenant, public.rbac_permission CASCADE;
DROP SCHEMA IF EXISTS private CASCADE;
NOTIFY pgrst, 'reload schema';
COMMIT;
