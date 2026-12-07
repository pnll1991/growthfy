-- Growthfy · Endurecimiento de seguridad (auditoría P0/P1):
--  * GF-01: Constraints CHECK anti-traversal y aislamiento por tenant/cliente en creative_asset.storage_path y ad_reference.storage_path.
--  * GF-05: Quita image/svg+xml del bucket creative-assets y agrega política FOR UPDATE en storage.objects por tenant.
--  * GF-08: Cuota por hora anti-Denial-of-Wallet en creative_job (private.check_creative_rate_limit / public.check_creative_rate_limit).
--  * GF-09: Exige email_confirmed_at IS NOT NULL en public.is_app_developer().
-- Vuelta atrás: rollback/20261224000800_security_hardening_drop.sql.

BEGIN;

-- ============================================================================================================ 1. GF-01: Aislamiento de rutas de Storage
UPDATE public.creative_asset
   SET storage_path = NULL
 WHERE storage_path IS NOT NULL
   AND NOT (
       storage_path !~ '(^|/)\.\.(/|$)'
       AND split_part(storage_path, '/', 1) = tenant_id::text
       AND split_part(storage_path, '/', 2) = client_id::text
   );

ALTER TABLE public.creative_asset
    DROP CONSTRAINT IF EXISTS creative_asset_storage_path_tenant_check,
    ADD CONSTRAINT creative_asset_storage_path_tenant_check CHECK (
        storage_path IS NULL OR (
            storage_path !~ '(^|/)\.\.(/|$)'
            AND split_part(storage_path, '/', 1) = tenant_id::text
            AND split_part(storage_path, '/', 2) = client_id::text
        )
    );

UPDATE public.ad_reference
   SET storage_path = NULL
 WHERE storage_path IS NOT NULL
   AND NOT (
       storage_path !~ '(^|/)\.\.(/|$)'
       AND split_part(storage_path, '/', 1) = tenant_id::text
   );

ALTER TABLE public.ad_reference
    DROP CONSTRAINT IF EXISTS ad_reference_storage_path_tenant_check,
    ADD CONSTRAINT ad_reference_storage_path_tenant_check CHECK (
        storage_path IS NULL OR (
            storage_path !~ '(^|/)\.\.(/|$)'
            AND split_part(storage_path, '/', 1) = tenant_id::text
        )
    );

-- ============================================================================================================ 2. GF-05: Storage creative-assets (sin SVG + política UPDATE)
DO $$ BEGIN
    IF to_regclass('storage.buckets') IS NOT NULL THEN
        UPDATE storage.buckets
           SET allowed_mime_types = array_remove(
                   coalesce(allowed_mime_types, ARRAY['image/jpeg', 'image/png', 'image/webp']),
                   'image/svg+xml'
               )
         WHERE id = 'creative-assets';
    END IF;

    IF to_regclass('storage.objects') IS NOT NULL THEN
        DROP POLICY IF EXISTS creative_assets_storage_update ON storage.objects;
        IF to_regprocedure('storage.foldername(text)') IS NOT NULL THEN
            EXECUTE $pol$
                CREATE POLICY creative_assets_storage_update ON storage.objects FOR UPDATE TO authenticated
                    USING (
                        bucket_id = 'creative-assets'
                        AND name !~ '(^|/)\.\.(/|$)'
                        AND (storage.foldername(name))[1] = (SELECT private.current_tenant())::text
                        AND (SELECT private.can_edit_strategy())
                    )
                    WITH CHECK (
                        bucket_id = 'creative-assets'
                        AND name !~ '(^|/)\.\.(/|$)'
                        AND (storage.foldername(name))[1] = (SELECT private.current_tenant())::text
                        AND (SELECT private.can_edit_strategy())
                    )
            $pol$;
        ELSE
            EXECUTE $pol$
                CREATE POLICY creative_assets_storage_update ON storage.objects FOR UPDATE TO authenticated
                    USING (
                        bucket_id = 'creative-assets'
                        AND name !~ '(^|/)\.\.(/|$)'
                        AND split_part(name, '/', 1) = (SELECT private.current_tenant())::text
                        AND (SELECT private.can_edit_strategy())
                    )
                    WITH CHECK (
                        bucket_id = 'creative-assets'
                        AND name !~ '(^|/)\.\.(/|$)'
                        AND split_part(name, '/', 1) = (SELECT private.current_tenant())::text
                        AND (SELECT private.can_edit_strategy())
                    )
            $pol$;
        END IF;
    END IF;
END $$;

-- ============================================================================================================ 3. GF-09: is_app_developer exige email confirmado
CREATE OR REPLACE FUNCTION public.is_app_developer() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT auth.uid() IS NOT NULL AND EXISTS (
        SELECT 1
          FROM auth.users u
          JOIN public.app_developer d ON d.email = lower(u.email)
         WHERE u.id = auth.uid()
           AND u.email_confirmed_at IS NOT NULL
    )
$$;

-- ============================================================================================================ 4. GF-08: Cuota IA por agencia (anti-Denial-of-Wallet)
CREATE OR REPLACE FUNCTION private.check_creative_rate_limit(p_tenant_id uuid, p_max_per_hour integer DEFAULT 120)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_limit  integer := greatest(1, coalesce(p_max_per_hour, 120));
    v_recent integer;
BEGIN
    IF p_tenant_id IS NULL THEN
        RAISE EXCEPTION 'Falta identificar la agencia.' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('creative_rate:' || p_tenant_id::text, 0));
    SELECT count(*)::integer INTO v_recent
      FROM public.creative_job
     WHERE tenant_id = p_tenant_id
       AND created_at > now() - interval '1 hour';
    IF v_recent >= v_limit THEN
        RAISE EXCEPTION 'Alcanzaste el límite de % generaciones de IA por hora en tu agencia. Esperá unos minutos antes de seguir.', v_limit
            USING ERRCODE = '54000';
    END IF;
    RETURN v_recent;
END $$;

CREATE OR REPLACE FUNCTION public.check_creative_rate_limit(p_tenant_id uuid, p_max_per_hour integer DEFAULT 120)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
    SELECT private.check_creative_rate_limit(p_tenant_id, p_max_per_hour)
$$;

-- ============================================================================================================ 5. Consistencia de reloj en share_link de propuestas (growthfy.today)
CREATE OR REPLACE FUNCTION private.portal_link(p_token text) RETURNS public.share_link
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_l   public.share_link;
    v_now timestamptz;
BEGIN
    IF p_token IS NOT NULL AND length(p_token) BETWEEN 32 AND 100 AND p_token ~ '^[A-Za-z0-9_-]+$' THEN
        SELECT * INTO v_l FROM public.share_link l WHERE l.token = p_token;
    END IF;
    v_now := CASE
        WHEN v_l.kind = 'proposal' AND nullif(current_setting('growthfy.today', true), '') IS NOT NULL
            THEN ((current_setting('growthfy.today', true)::date + time '12:00') AT TIME ZONE 'America/Argentina/Buenos_Aires')
        ELSE now()
    END;
    IF v_l.id IS NULL OR v_l.revoked_at IS NOT NULL OR (v_l.expires_at IS NOT NULL AND v_l.expires_at <= v_now)
       OR (v_l.kind <> 'proposal' AND NOT EXISTS (SELECT 1 FROM public.client c WHERE c.id = v_l.client_id AND c.archived_at IS NULL AND NOT c.is_internal))
       OR (v_l.kind = 'proposal' AND NOT EXISTS (SELECT 1 FROM public.proposal p WHERE p.id = v_l.proposal_id)) THEN
        RAISE EXCEPTION 'Este link no existe o ya no está disponible.' USING ERRCODE = 'P0002';
    END IF;
    RETURN v_l;
END $$;

CREATE OR REPLACE FUNCTION public.send_proposal(p_proposal_id uuid, p_supersede_original boolean DEFAULT false) RETURNS public.share_link
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('crm:manage', 'No tenés permiso para enviar propuestas.');
    v_p public.proposal; v_link public.share_link; v_orig public.proposal; v_today date := private.tenant_today(v_tenant);
    v_now timestamptz := CASE
        WHEN nullif(current_setting('growthfy.today', true), '') IS NOT NULL
            THEN ((current_setting('growthfy.today', true)::date + time '12:00') AT TIME ZONE 'America/Argentina/Buenos_Aires')
        ELSE now()
    END;
BEGIN
    SELECT * INTO v_p FROM public.proposal WHERE id = p_proposal_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.superseded_at IS NOT NULL THEN RAISE EXCEPTION 'La propuesta fue reemplazada por una versión nueva: mandá la nueva.' USING ERRCODE = '23514'; END IF;
    IF v_p.status = 'accepted' THEN RAISE EXCEPTION 'La propuesta ya fue aceptada.' USING ERRCODE = '23514'; END IF;
    IF v_p.status = 'rejected' THEN RAISE EXCEPTION 'La propuesta fue rechazada: duplicala para mandar una versión nueva.' USING ERRCODE = '23514'; END IF;
    IF v_p.status = 'expired' OR (v_p.status IN ('sent', 'viewed') AND v_p.valid_until < v_today) THEN
        RAISE EXCEPTION 'La propuesta venció: duplicala para mandar una versión nueva.' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.proposal_item i WHERE i.proposal_id = v_p.id) THEN
        RAISE EXCEPTION 'La propuesta no tiene ítems: agregá al menos uno antes de enviarla.' USING ERRCODE = '23514';
    END IF;
    IF v_p.status = 'draft' THEN
        IF v_p.valid_until IS NOT NULL AND v_p.valid_until < v_today THEN
            RAISE EXCEPTION 'La fecha de validez ya pasó: elegí una nueva.' USING ERRCODE = '23514';
        END IF;
        PERFORM private.rpc(true);
        UPDATE public.proposal SET status = 'sent', sent_at = now(), valid_until = coalesce(valid_until, v_today + 15) WHERE id = v_p.id RETURNING * INTO v_p;
        PERFORM private.rpc(false);
        IF v_p.deal_id IS NOT NULL THEN
            UPDATE public.deal SET stage = 'proposal' WHERE id = v_p.deal_id AND stage IN ('lead', 'qualified');
        END IF;
    END IF;
    IF coalesce(p_supersede_original, false) AND v_p.duplicated_from IS NOT NULL THEN
        SELECT * INTO v_orig FROM public.proposal WHERE id = v_p.duplicated_from AND tenant_id = v_tenant FOR UPDATE;
        IF FOUND AND v_orig.status IN ('sent', 'viewed') AND v_orig.superseded_at IS NULL THEN
            PERFORM private.rpc(true);
            UPDATE public.proposal SET superseded_at = now() WHERE id = v_orig.id;
            PERFORM private.rpc(false);
            UPDATE public.share_link SET revoked_at = now() WHERE proposal_id = v_orig.id AND kind = 'proposal' AND revoked_at IS NULL;
        END IF;
    END IF;
    SELECT * INTO v_link FROM public.share_link l
     WHERE l.proposal_id = v_p.id AND l.kind = 'proposal' AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > v_now)
     ORDER BY l.created_at DESC LIMIT 1;
    IF NOT FOUND THEN
        INSERT INTO public.share_link (tenant_id, kind, proposal_id, label, expires_at)
        VALUES (v_tenant, 'proposal', v_p.id, left('Propuesta #' || v_p.number || ' · ' || v_p.title, 120), private.end_of_day(v_tenant, v_p.valid_until))
        RETURNING * INTO v_link;
    END IF;
    RETURN v_link;
END $$;

-- ============================================================================================================ 6. Privilegios
REVOKE ALL ON FUNCTION
    public.is_app_developer(),
    private.check_creative_rate_limit(uuid, integer),
    public.check_creative_rate_limit(uuid, integer),
    private.portal_link(text),
    public.send_proposal(uuid, boolean)
FROM PUBLIC;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_app_developer(), private.check_creative_rate_limit(uuid, integer), public.check_creative_rate_limit(uuid, integer), private.portal_link(text), public.send_proposal(uuid, boolean) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.check_creative_rate_limit(uuid, integer), public.check_creative_rate_limit(uuid, integer), private.portal_link(text) FROM authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_app_developer(), public.send_proposal(uuid, boolean) TO authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_app_developer(), private.check_creative_rate_limit(uuid, integer), public.check_creative_rate_limit(uuid, integer), private.portal_link(text), public.send_proposal(uuid, boolean) TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
