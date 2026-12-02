-- Growthfy · Estudio Creativo IA — Formatos visuales ampliados (Post, Carrusel, Historias y Anuncios, docs/DATA-MODEL.md):
--  * Extiende `creative_pack.kind` con `'post_pack'` y `'story_pack'` (además de `'carousel_visual'`, `'ad_pack'`, `'ad_clone'`).
--  * Extiende `creative_job.kind` con `'generate_post_pack'` y `'generate_story_pack'`.
--  * Extiende `publish_job.target` con `'instagram_story'` para publicación directa de historias.
-- Vuelta atrás: rollback/20261224000600_creative_studio_formats_drop.sql.

BEGIN;

ALTER TABLE public.creative_pack
    DROP CONSTRAINT IF EXISTS creative_pack_kind_check,
    ADD CONSTRAINT creative_pack_kind_check CHECK (kind IN (
        'carousel_visual', 'ad_pack', 'ad_clone', 'post_pack', 'story_pack'
    ));

ALTER TABLE public.creative_job
    DROP CONSTRAINT IF EXISTS creative_job_kind_check,
    ADD CONSTRAINT creative_job_kind_check CHECK (kind IN (
        'research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose',
        'generate_carousel_visual', 'generate_ad_pack', 'generate_post_pack', 'generate_story_pack',
        'analyze_ad', 'clone_ad',
        'generate_visual_image'
    ));

ALTER TABLE public.publish_job
    DROP CONSTRAINT IF EXISTS publish_job_target_check,
    ADD CONSTRAINT publish_job_target_check CHECK (target IN (
        'instagram_post', 'instagram_carousel', 'instagram_reel', 'instagram_story', 'facebook_post', 'meta_ad_campaign'
    ));

NOTIFY pgrst, 'reload schema';

COMMIT;
