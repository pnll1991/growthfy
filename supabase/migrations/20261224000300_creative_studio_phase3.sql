-- Growthfy · Estudio Creativo IA — Fase 3 (Clonador de Anuncios + Biblioteca por rubro, docs/DATA-MODEL.md):
--  * Nueva tabla `ad_reference` (anuncios ganadores subidos o curados por rubro con análisis multimodal JSONB).
--  * Extiende `creative_pack` con `kind = 'ad_clone'` y `reference_id` (FK opcional a `ad_reference`).
--  * Extiende `creative_job.kind` con `analyze_ad` y `clone_ad`.
-- Vuelta atrás: rollback/20261224000300_creative_studio_phase3_drop.sql.

BEGIN;

-- ============================================================================================================ 1. Extender creative_job.kind
ALTER TABLE public.creative_job
    DROP CONSTRAINT IF EXISTS creative_job_kind_check,
    ADD CONSTRAINT creative_job_kind_check CHECK (kind IN (
        'research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose',
        'generate_carousel_visual', 'generate_ad_pack',
        'analyze_ad', 'clone_ad'
    ));

-- ============================================================================================================ 2. Biblioteca de anuncios ganadores por rubro
CREATE TABLE public.ad_reference (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id     uuid REFERENCES public.client(id) ON DELETE SET NULL,
    industry      text NOT NULL DEFAULT 'otro' CONSTRAINT ad_reference_industry_len CHECK (length(btrim(industry)) BETWEEN 1 AND 40),
    source        text NOT NULL DEFAULT 'upload' CONSTRAINT ad_reference_source_check CHECK (source IN ('upload', 'meta_library', 'url', 'curated')),
    source_url    text CONSTRAINT ad_reference_source_url_https CHECK (source_url IS NULL OR private.https_url(source_url)),
    brand_name    text NOT NULL CONSTRAINT ad_reference_brand_len CHECK (length(btrim(brand_name)) BETWEEN 1 AND 120),
    title         text NOT NULL CONSTRAINT ad_reference_title_len CHECK (length(btrim(title)) BETWEEN 1 AND 200),
    format        text NOT NULL DEFAULT 'image' CONSTRAINT ad_reference_format_check CHECK (format IN ('image', 'carousel', 'video')),
    funnel_stage  text NOT NULL DEFAULT 'tofu' CONSTRAINT ad_reference_funnel_check CHECK (funnel_stage IN ('tofu', 'mofu', 'bofu')),
    image_url     text CONSTRAINT ad_reference_image_https CHECK (image_url IS NULL OR private.https_url(image_url)),
    storage_path  text CONSTRAINT ad_reference_path_len CHECK (length(storage_path) <= 500),
    ad_copy       text CONSTRAINT ad_reference_copy_len CHECK (length(ad_copy) <= 4000),
    analysis      jsonb NOT NULL DEFAULT '{}'::jsonb CONSTRAINT ad_reference_analysis_obj CHECK (jsonb_typeof(analysis) = 'object'),
    tags          jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT ad_reference_tags_arr CHECK (jsonb_typeof(tags) = 'array'),
    created_by    uuid REFERENCES public.member(id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ad_reference_tenant_industry_idx ON public.ad_reference (tenant_id, industry, created_at DESC);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.ad_reference FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'created_by:member');
CREATE TRIGGER b_touch_updated_at BEFORE UPDATE ON public.ad_reference FOR EACH ROW EXECUTE FUNCTION private.creative_touch_updated_at();

-- ============================================================================================================ 3. Extender creative_pack con ad_clone + reference_id
ALTER TABLE public.creative_pack
    DROP CONSTRAINT IF EXISTS creative_pack_kind_check,
    ADD CONSTRAINT creative_pack_kind_check CHECK (kind IN ('carousel_visual', 'ad_pack', 'ad_clone')),
    ADD COLUMN IF NOT EXISTS reference_id uuid REFERENCES public.ad_reference(id) ON DELETE SET NULL;

DROP TRIGGER IF EXISTS a_same_tenant ON public.creative_pack;
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.creative_pack
    FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'product_id:client_product', 'audience_id:client_audience', 'idea_id:content_idea', 'reference_id:ad_reference', 'created_by:member');

-- ============================================================================================================ 4. RLS y privilegios
ALTER TABLE public.ad_reference ENABLE ROW LEVEL SECURITY;

CREATE POLICY ad_reference_read ON public.ad_reference FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:view')));
CREATE POLICY ad_reference_insert ON public.ad_reference FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY ad_reference_update ON public.ad_reference FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY ad_reference_delete ON public.ad_reference FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));

REVOKE ALL ON public.ad_reference FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.ad_reference FROM anon';
    END IF;
END $$;
REVOKE ALL ON public.ad_reference FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ad_reference TO authenticated;
GRANT ALL ON public.ad_reference TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
