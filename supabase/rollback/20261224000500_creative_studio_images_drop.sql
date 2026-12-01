-- Vuelta atrás de 20261224000500_creative_studio_images.sql.
BEGIN;

DO $$ BEGIN
    IF to_regclass('public.creative_job') IS NOT NULL THEN
        DELETE FROM public.creative_job WHERE kind = 'generate_visual_image';
        ALTER TABLE public.creative_job
            DROP CONSTRAINT IF EXISTS creative_job_kind_check,
            ADD CONSTRAINT creative_job_kind_check CHECK (kind IN (
                'research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose',
                'generate_carousel_visual', 'generate_ad_pack',
                'analyze_ad', 'clone_ad'
            ));
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
