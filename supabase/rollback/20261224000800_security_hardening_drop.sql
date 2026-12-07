-- Rollback de 20261224000800_security_hardening.sql (idempotente).

BEGIN;

DO $do$ BEGIN
    -- 1. Quitar funciones de cuota IA
    DROP FUNCTION IF EXISTS public.check_creative_rate_limit(uuid, integer);
    DROP FUNCTION IF EXISTS private.check_creative_rate_limit(uuid, integer);

    -- 2. Restaurar is_app_developer previo si la consola de desarrollo existe
    IF to_regclass('public.app_developer') IS NOT NULL THEN
        EXECUTE $fn$
            CREATE OR REPLACE FUNCTION public.is_app_developer() RETURNS boolean
            LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
                SELECT auth.uid() IS NOT NULL AND EXISTS (
                    SELECT 1 FROM auth.users u JOIN public.app_developer d ON d.email = lower(u.email) WHERE u.id = auth.uid())
            $$
        $fn$;
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_app_developer() FROM PUBLIC';
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE 'REVOKE ALL ON FUNCTION public.is_app_developer() FROM anon';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_app_developer() TO authenticated';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_app_developer() TO service_role';
        END IF;
    END IF;

    -- 3. Quitar política UPDATE y restaurar MIME types si storage existe
    IF to_regclass('storage.objects') IS NOT NULL THEN
        DROP POLICY IF EXISTS creative_assets_storage_update ON storage.objects;
    END IF;
    IF to_regclass('storage.buckets') IS NOT NULL THEN
        UPDATE storage.buckets
           SET allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']
         WHERE id = 'creative-assets';
    END IF;

    -- 4. Quitar constraints de storage_path si las tablas existen
    IF to_regclass('public.creative_asset') IS NOT NULL THEN
        ALTER TABLE public.creative_asset DROP CONSTRAINT IF EXISTS creative_asset_storage_path_tenant_check;
    END IF;
    IF to_regclass('public.ad_reference') IS NOT NULL THEN
        ALTER TABLE public.ad_reference DROP CONSTRAINT IF EXISTS ad_reference_storage_path_tenant_check;
    END IF;
END $do$;

NOTIFY pgrst, 'reload schema';

COMMIT;
