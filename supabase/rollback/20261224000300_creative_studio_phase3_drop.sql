-- Vuelta atrás de 20261224000300_creative_studio_phase3.sql: elimina ad_reference y revierte creative_pack y creative_job a Fase 2.
BEGIN;

DO $$ BEGIN
    IF to_regclass('public.creative_pack') IS NOT NULL THEN
        DELETE FROM public.creative_pack WHERE kind = 'ad_clone';
        DROP TRIGGER IF EXISTS a_same_tenant ON public.creative_pack;
        ALTER TABLE public.creative_pack
            DROP COLUMN IF EXISTS reference_id,
            DROP CONSTRAINT IF EXISTS creative_pack_kind_check,
            ADD CONSTRAINT creative_pack_kind_check CHECK (kind IN ('carousel_visual', 'ad_pack'));
        CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.creative_pack
            FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'product_id:client_product', 'audience_id:client_audience', 'idea_id:content_idea', 'created_by:member');
    END IF;
END $$;

DROP TABLE IF EXISTS public.ad_reference CASCADE;

DO $$ BEGIN
    IF to_regclass('public.creative_job') IS NOT NULL THEN
        DELETE FROM public.creative_job WHERE kind IN ('analyze_ad', 'clone_ad');
        ALTER TABLE public.creative_job
            DROP CONSTRAINT IF EXISTS creative_job_kind_check,
            ADD CONSTRAINT creative_job_kind_check CHECK (kind IN (
                'research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose',
                'generate_carousel_visual', 'generate_ad_pack'
            ));
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
