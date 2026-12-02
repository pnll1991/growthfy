-- Vuelta atrás de 20261224000600_creative_studio_formats.sql.
BEGIN;

DO $$ BEGIN
    IF to_regclass('public.creative_pack') IS NOT NULL THEN
        DELETE FROM public.creative_pack WHERE kind IN ('post_pack', 'story_pack');
        ALTER TABLE public.creative_pack
            DROP CONSTRAINT IF EXISTS creative_pack_kind_check,
            ADD CONSTRAINT creative_pack_kind_check CHECK (kind IN ('carousel_visual', 'ad_pack', 'ad_clone'));
    END IF;

    IF to_regclass('public.creative_job') IS NOT NULL THEN
        DELETE FROM public.creative_job WHERE kind IN ('generate_post_pack', 'generate_story_pack');
        ALTER TABLE public.creative_job
            DROP CONSTRAINT IF EXISTS creative_job_kind_check,
            ADD CONSTRAINT creative_job_kind_check CHECK (kind IN (
                'research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose',
                'generate_carousel_visual', 'generate_ad_pack',
                'analyze_ad', 'clone_ad',
                'generate_visual_image'
            ));
    END IF;

    IF to_regclass('public.publish_job') IS NOT NULL THEN
        DELETE FROM public.publish_job WHERE target = 'instagram_story';
        ALTER TABLE public.publish_job
            DROP CONSTRAINT IF EXISTS publish_job_target_check,
            ADD CONSTRAINT publish_job_target_check CHECK (target IN (
                'instagram_post', 'instagram_carousel', 'instagram_reel', 'facebook_post', 'meta_ad_campaign'
            ));
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
