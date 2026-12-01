-- Vuelta atrás de 20261224000200_creative_studio_phase2.sql: elimina creative_pack, creative_asset y políticas del bucket creative-assets.
BEGIN;

DO $$ BEGIN
    IF to_regclass('storage.objects') IS NOT NULL THEN
        DROP POLICY IF EXISTS creative_assets_storage_delete ON storage.objects;
        DROP POLICY IF EXISTS creative_assets_storage_write ON storage.objects;
        DROP POLICY IF EXISTS creative_assets_storage_read ON storage.objects;
    END IF;
END $$;

DROP TABLE IF EXISTS public.creative_pack, public.creative_asset CASCADE;

DO $$ BEGIN
    IF to_regclass('public.creative_job') IS NOT NULL THEN
        DELETE FROM public.creative_job WHERE kind IN ('generate_carousel_visual', 'generate_ad_pack');
        ALTER TABLE public.creative_job
            DROP CONSTRAINT IF EXISTS creative_job_kind_check,
            ADD CONSTRAINT creative_job_kind_check CHECK (kind IN ('research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose'));
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
