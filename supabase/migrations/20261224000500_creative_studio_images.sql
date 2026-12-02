-- Growthfy · Estudio Creativo IA — Generación real de imágenes (Gemini / OpenAI → Supabase Storage `creative-assets`).
-- Extiende creative_job.kind con `generate_visual_image`.
-- Vuelta atrás: rollback/20261224000500_creative_studio_images_drop.sql.

BEGIN;

ALTER TABLE public.creative_job
    DROP CONSTRAINT IF EXISTS creative_job_kind_check,
    ADD CONSTRAINT creative_job_kind_check CHECK (kind IN (
        'research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose',
        'generate_carousel_visual', 'generate_ad_pack',
        'analyze_ad', 'clone_ad',
        'generate_visual_image'
    ));

NOTIFY pgrst, 'reload schema';

COMMIT;
