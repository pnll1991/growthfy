-- Growthfy · Estudio Creativo IA — Fase 2 (Estudio Visual, docs/DATA-MODEL.md):
--  * Bucket opcional de Supabase Storage `creative-assets` (con políticas por tenant_id).
--  * Nueva tabla `client_creative_asset` (biblioteca de activos: personas/avatares, lugares, outfits, moodboards, referencias).
--  * Nueva tabla `creative_pack` (carruseles visuales slide-by-slide y packs de Ads TOFU/MOFU/BOFU, con toggle `break_brand_aesthetic`).
--  * Extiende `creative_job.kind` con `generate_carousel_visual` y `generate_ad_pack`.
-- Vuelta atrás: rollback/20261224000200_creative_studio_phase2_drop.sql.

BEGIN;

-- ============================================================================================================ 1. Extender creative_job.kind
ALTER TABLE public.creative_job
    DROP CONSTRAINT IF EXISTS creative_job_kind_check,
    ADD CONSTRAINT creative_job_kind_check CHECK (kind IN (
        'research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose',
        'generate_carousel_visual', 'generate_ad_pack'
    ));

-- ============================================================================================================ 2. Biblioteca de activos creativos
CREATE TABLE public.creative_asset (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id    uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    kind         text NOT NULL CONSTRAINT creative_asset_kind_check CHECK (kind IN ('persona', 'place', 'outfit', 'moodboard', 'product_ref')),
    name         text NOT NULL CONSTRAINT creative_asset_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 160),
    description  text CONSTRAINT creative_asset_desc_len CHECK (length(description) <= 2000),
    storage_path text CONSTRAINT creative_asset_path_len CHECK (length(storage_path) <= 500),
    image_url    text CONSTRAINT creative_asset_img_https CHECK (image_url IS NULL OR private.https_url(image_url)),
    tags         jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT creative_asset_tags_arr CHECK (jsonb_typeof(tags) = 'array'),
    active       boolean NOT NULL DEFAULT true,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX creative_asset_tenant_client_idx ON public.creative_asset (tenant_id, client_id, kind);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.creative_asset FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client');
CREATE TRIGGER b_touch_updated_at BEFORE UPDATE ON public.creative_asset FOR EACH ROW EXECUTE FUNCTION private.creative_touch_updated_at();

-- ============================================================================================================ 3. Packs visuales (Carruseles slide-by-slide y Ads TOFU/MOFU/BOFU)
CREATE TABLE public.creative_pack (
    id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id              uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id              uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    product_id             uuid REFERENCES public.client_product(id) ON DELETE SET NULL,
    audience_id            uuid REFERENCES public.client_audience(id) ON DELETE SET NULL,
    idea_id                uuid REFERENCES public.content_idea(id) ON DELETE SET NULL,
    kind                   text NOT NULL CONSTRAINT creative_pack_kind_check CHECK (kind IN ('carousel_visual', 'ad_pack')),
    title                  text NOT NULL CONSTRAINT creative_pack_title_len CHECK (length(btrim(title)) BETWEEN 1 AND 240),
    funnel_stage           text NOT NULL DEFAULT 'all' CONSTRAINT creative_pack_funnel_check CHECK (funnel_stage IN ('all', 'tofu', 'mofu', 'bofu')),
    break_brand_aesthetic  boolean NOT NULL DEFAULT false,
    aspect_ratio           text NOT NULL DEFAULT '4:5' CONSTRAINT creative_pack_ratio_check CHECK (aspect_ratio IN ('1:1', '4:5', '9:16', '16:9')),
    asset_ids              jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT creative_pack_assets_arr CHECK (jsonb_typeof(asset_ids) = 'array'),
    items                  jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT creative_pack_items_arr CHECK (jsonb_typeof(items) = 'array'),
    created_by             uuid REFERENCES public.member(id) ON DELETE SET NULL,
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX creative_pack_tenant_client_idx ON public.creative_pack (tenant_id, client_id, created_at DESC);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.creative_pack FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'product_id:client_product', 'audience_id:client_audience', 'idea_id:content_idea', 'created_by:member');
CREATE TRIGGER b_touch_updated_at BEFORE UPDATE ON public.creative_pack FOR EACH ROW EXECUTE FUNCTION private.creative_touch_updated_at();

-- ============================================================================================================ 4. RLS y privilegios
ALTER TABLE public.creative_asset ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.creative_pack  ENABLE ROW LEVEL SECURITY;

-- creative_asset: lectura con clientes:view o contenidos:view; escritura con clientes:manage o contenidos:manage
CREATE POLICY creative_asset_read ON public.creative_asset FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_view_strategy()));
CREATE POLICY creative_asset_insert ON public.creative_asset FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY creative_asset_update ON public.creative_asset FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY creative_asset_delete ON public.creative_asset FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));

-- creative_pack: lectura con contenidos:view; escritura con contenidos:manage
CREATE POLICY creative_pack_read ON public.creative_pack FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:view')));
CREATE POLICY creative_pack_insert ON public.creative_pack FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY creative_pack_update ON public.creative_pack FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY creative_pack_delete ON public.creative_pack FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));

REVOKE ALL ON public.creative_asset, public.creative_pack FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.creative_asset, public.creative_pack FROM anon';
    END IF;
END $$;
REVOKE ALL ON public.creative_asset, public.creative_pack FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.creative_asset, public.creative_pack TO authenticated;
GRANT ALL ON public.creative_asset, public.creative_pack TO service_role;

-- ============================================================================================================ 5. Bucket de Supabase Storage (solo si storage existe)
DO $$ BEGIN
    IF to_regclass('storage.buckets') IS NOT NULL THEN
        INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
        VALUES ('creative-assets', 'creative-assets', false, 10485760, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml'])
        ON CONFLICT (id) DO NOTHING;

        IF to_regclass('storage.objects') IS NOT NULL THEN
            DROP POLICY IF EXISTS creative_assets_storage_read ON storage.objects;
            CREATE POLICY creative_assets_storage_read ON storage.objects FOR SELECT TO authenticated
                USING (bucket_id = 'creative-assets'
                       AND split_part(name, '/', 1) = (SELECT private.current_tenant())::text
                       AND (SELECT private.can_view_strategy()));

            DROP POLICY IF EXISTS creative_assets_storage_write ON storage.objects;
            CREATE POLICY creative_assets_storage_write ON storage.objects FOR INSERT TO authenticated
                WITH CHECK (bucket_id = 'creative-assets'
                            AND split_part(name, '/', 1) = (SELECT private.current_tenant())::text
                            AND (SELECT private.can_edit_strategy()));

            DROP POLICY IF EXISTS creative_assets_storage_delete ON storage.objects;
            CREATE POLICY creative_assets_storage_delete ON storage.objects FOR DELETE TO authenticated
                USING (bucket_id = 'creative-assets'
                       AND split_part(name, '/', 1) = (SELECT private.current_tenant())::text
                       AND (SELECT private.can_edit_strategy()));
        END IF;
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
