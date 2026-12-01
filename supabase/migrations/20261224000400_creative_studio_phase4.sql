-- Growthfy · Estudio Creativo IA — Fase 4 (Publicación directa en redes y Meta Ads, docs/DATA-MODEL.md):
--  * Nueva tabla `publish_job`: auditoría e historial de publicaciones directas en Instagram / Facebook y campañas creadas en Meta Ads.
--  * RLS por tenant_id: lectura con contenidos:view, escritura con contenidos:manage.
-- Vuelta atrás: rollback/20261224000400_creative_studio_phase4_drop.sql.

BEGIN;

CREATE TABLE public.publish_job (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id        uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    content_item_id  uuid REFERENCES public.content_item(id) ON DELETE SET NULL,
    connection_id    uuid REFERENCES public.connection(id) ON DELETE SET NULL,
    target           text NOT NULL CONSTRAINT publish_job_target_check CHECK (target IN (
        'instagram_post', 'instagram_carousel', 'instagram_reel', 'facebook_post', 'meta_ad_campaign'
    )),
    status           text NOT NULL DEFAULT 'queued' CONSTRAINT publish_job_status_check CHECK (status IN (
        'queued', 'published', 'scheduled', 'paused', 'error'
    )),
    external_id      text CONSTRAINT publish_job_ext_id_len CHECK (length(external_id) <= 120),
    external_url     text CONSTRAINT publish_job_ext_url_https CHECK (external_url IS NULL OR private.https_url(external_url)),
    payload          jsonb NOT NULL DEFAULT '{}'::jsonb CONSTRAINT publish_job_payload_obj CHECK (jsonb_typeof(payload) = 'object'),
    error            text CONSTRAINT publish_job_error_len CHECK (length(error) <= 1000),
    created_by       uuid REFERENCES public.member(id) ON DELETE SET NULL,
    published_at     timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX publish_job_tenant_client_idx ON public.publish_job (tenant_id, client_id, created_at DESC);
CREATE INDEX publish_job_item_idx ON public.publish_job (content_item_id) WHERE content_item_id IS NOT NULL;

CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.publish_job
    FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'content_item_id:content_item', 'connection_id:connection', 'created_by:member');
CREATE TRIGGER b_touch_updated_at BEFORE UPDATE ON public.publish_job
    FOR EACH ROW EXECUTE FUNCTION private.creative_touch_updated_at();

ALTER TABLE public.publish_job ENABLE ROW LEVEL SECURITY;

CREATE POLICY publish_job_read ON public.publish_job FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:view')));
CREATE POLICY publish_job_insert ON public.publish_job FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY publish_job_update ON public.publish_job FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY publish_job_delete ON public.publish_job FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));

REVOKE ALL ON public.publish_job FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.publish_job FROM anon';
    END IF;
END $$;
REVOKE ALL ON public.publish_job FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.publish_job TO authenticated;
GRANT ALL ON public.publish_job TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
