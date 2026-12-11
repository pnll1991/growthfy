-- La reserva se confirma antes de hablar con Meta. Ningún bloqueo cruza la red.
BEGIN;
ALTER TABLE public.publish_job
    DROP CONSTRAINT publish_job_status_check,
    ADD CONSTRAINT publish_job_status_check CHECK (status IN ('queued','scheduled','sending','uncertain','published','paused','error')),
    ADD COLUMN intent_hash text,
    ADD COLUMN item_revision text,
    ADD COLUMN reconciled_by uuid REFERENCES public.member(id) ON DELETE SET NULL,
    ADD COLUMN reconciled_at timestamptz;
CREATE UNIQUE INDEX publish_job_intent ON public.publish_job (tenant_id, intent_hash)
    WHERE intent_hash IS NOT NULL AND status <> 'error';
CREATE UNIQUE INDEX publish_job_sending_item ON public.publish_job (content_item_id)
    WHERE content_item_id IS NOT NULL AND target <> 'meta_ad_campaign' AND status IN ('sending','uncertain');
-- El historial es comprobante del envío. El navegador lo lee por RLS, nunca lo reescribe.
REVOKE INSERT, UPDATE, DELETE ON public.publish_job FROM authenticated;

CREATE FUNCTION public.reserve_meta_publish(p_tenant uuid, p_member uuid, p_client uuid, p_connection uuid,
    p_item uuid, p_target text, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    j public.publish_job;
    c public.content_item;
    v_send boolean := false;
    v_revision text;
    -- Dos conexiones con la misma cuenta remota representan el mismo destino.
    v_key text := private.token_hash(jsonb_build_array(p_client, p_item, p_target, p_payload)::text);
BEGIN
    IF NOT EXISTS (SELECT FROM public.member WHERE id = p_member AND tenant_id = p_tenant AND active)
       OR NOT ('contenidos:manage' = ANY(private.member_perms(p_member))) THEN
        RAISE EXCEPTION 'No tenés permiso para publicar contenidos.' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM public.client WHERE id = p_client AND tenant_id = p_tenant AND NOT is_internal)
       OR NOT EXISTS (SELECT FROM public.connection WHERE id = p_connection AND tenant_id = p_tenant AND provider = 'meta_ads') THEN
        RAISE EXCEPTION 'Revisá el cliente y la conexión de Meta.' USING ERRCODE = '23514';
    END IF;
    IF p_item IS NOT NULL THEN
        SELECT * INTO c FROM public.content_item WHERE id = p_item AND tenant_id = p_tenant AND client_id = p_client FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'La pieza no pertenece a este cliente.' USING ERRCODE = '23514'; END IF;
        v_revision := private.token_hash(jsonb_build_array(c.copy, c.asset_url, c.asset_urls, c.title, c.format, c.channel)::text);
    END IF;

    SELECT * INTO j FROM public.publish_job WHERE tenant_id = p_tenant AND intent_hash = v_key AND status <> 'error';
    IF NOT FOUND THEN
        IF p_item IS NOT NULL AND p_target <> 'meta_ad_campaign' THEN
            IF c.status NOT IN ('approved','scheduled') THEN
                RAISE EXCEPTION 'Solo se pueden publicar piezas aprobadas o programadas.' USING ERRCODE = '23514';
            END IF;
            IF EXISTS (SELECT FROM public.publish_job WHERE content_item_id = p_item AND target <> 'meta_ad_campaign'
                       AND status IN ('sending','uncertain')) THEN
                RAISE EXCEPTION 'Esta pieza ya tiene un envío en curso. Revisá el historial de Meta.' USING ERRCODE = '23514';
            END IF;
        END IF;
        INSERT INTO public.publish_job(tenant_id, client_id, content_item_id, connection_id, target, payload, created_by,
                                       status, intent_hash, item_revision)
        VALUES (p_tenant, p_client, p_item, p_connection, p_target, p_payload, p_member, 'sending', v_key, v_revision)
        ON CONFLICT (tenant_id, intent_hash) WHERE intent_hash IS NOT NULL AND status <> 'error'
        DO NOTHING RETURNING * INTO j;
        v_send := FOUND;
        IF NOT v_send THEN
            SELECT * INTO STRICT j FROM public.publish_job WHERE tenant_id = p_tenant AND intent_hash = v_key AND status <> 'error';
        END IF;
    END IF;
    RETURN jsonb_build_object('send', v_send, 'job', j, 'item', CASE WHEN p_target <> 'meta_ad_campaign' THEN c END);
END $$;

-- Solo la Edge Function puede confirmar el resultado. Repetir la confirmación jamás vuelve a publicar.
CREATE FUNCTION public.resolve_meta_publish(p_tenant uuid, p_client uuid, p_member uuid, p_job uuid, p_outcome text,
    p_external_id text DEFAULT NULL, p_url text DEFAULT NULL, p_error text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    j public.publish_job;
    c public.content_item;
    v_manual boolean := p_outcome IN ('verified','absent');
    v_status text;
    v_note text;
BEGIN
    SELECT * INTO j FROM public.publish_job WHERE id = p_job AND tenant_id = p_tenant AND client_id = p_client
        AND intent_hash IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'No se encontró el envío.' USING ERRCODE = 'P0002'; END IF;
    IF v_manual THEN
        IF NOT EXISTS (SELECT FROM public.member WHERE id = p_member AND tenant_id = p_tenant AND active)
           OR NOT ('contenidos:manage' = ANY(private.member_perms(p_member))) THEN
            RAISE EXCEPTION 'No tenés permiso para conciliar este envío.' USING ERRCODE = '42501';
        END IF;
        IF (j.status = 'sending' OR (j.status = 'uncertain' AND p_outcome = 'absent' AND j.external_id IS NULL))
           AND j.created_at > now() - interval '3 minutes' THEN
            RAISE EXCEPTION 'El envío está en curso. Esperá tres minutos y revisá el historial.' USING ERRCODE = '23514';
        END IF;
    END IF;
    IF j.target <> 'meta_ad_campaign' AND j.content_item_id IS NOT NULL THEN
        SELECT * INTO c FROM public.content_item WHERE id = j.content_item_id AND tenant_id = p_tenant AND client_id = p_client FOR UPDATE;
    END IF;
    IF j.status NOT IN ('sending','uncertain') THEN
        RETURN jsonb_build_object('job', j, 'item', c);
    END IF;

    IF p_outcome IN ('rejected','absent') THEN
        IF j.external_id IS NOT NULL OR (p_outcome = 'rejected' AND j.status <> 'sending') THEN
            RAISE EXCEPTION 'El envío ya tiene un resultado. Revisá Meta antes de continuar.' USING ERRCODE = '23514';
        END IF;
        v_status := 'error';
        v_note := CASE WHEN v_manual THEN 'Ausencia confirmada en Meta. Se puede volver a enviar.' ELSE left(p_error, 1000) END;
    ELSIF p_outcome = 'uncertain' THEN
        v_status := 'uncertain';
        v_note := 'No se pudo confirmar el resultado. Revisá Meta antes de volver a enviar.';
    ELSIF p_outcome IN ('remote','verified') THEN
        IF j.external_id IS NOT NULL AND p_external_id IS DISTINCT FROM j.external_id THEN
            RAISE EXCEPTION 'El identificador no coincide con la respuesta de Meta.' USING ERRCODE = '23514';
        END IF;
        IF coalesce(p_external_id, '') !~ '^[0-9]{1,40}(_[0-9]{1,40})?$' THEN
            RAISE EXCEPTION 'Revisá el identificador de Meta.' USING ERRCODE = '23514';
        END IF;
        IF p_url IS NULL THEN
            IF j.target = 'facebook_post' THEN
                p_url := 'https://www.facebook.com/' || p_external_id;
            ELSIF j.target = 'meta_ad_campaign' AND j.payload ->> 'ad_account_id' ~ '^act_[0-9]+$' THEN
                p_url := 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act='
                    || substr(j.payload ->> 'ad_account_id', 5) || '&selected_campaign_ids=' || p_external_id;
            END IF;
        END IF;
        v_status := CASE WHEN j.target = 'meta_ad_campaign' AND j.payload ->> 'initial_status' = 'PAUSED' THEN 'paused' ELSE 'published' END;
        IF j.target <> 'meta_ad_campaign' AND j.content_item_id IS NOT NULL THEN
            IF c.status IN ('approved','scheduled') AND j.item_revision =
                private.token_hash(jsonb_build_array(c.copy, c.asset_url, c.asset_urls, c.title, c.format, c.channel)::text) THEN
                BEGIN
                    UPDATE public.content_item SET status = 'published', published_url = coalesce(j.external_url, p_url)
                     WHERE id = c.id RETURNING * INTO c;
                EXCEPTION WHEN OTHERS THEN
                    -- Conservar el comprobante de Meta aunque una restricción local impida aplicar la transición.
                    v_status := 'uncertain';
                    v_note := 'Meta confirmó el envío. Falta sincronizar la pieza del calendario.';
                END;
            ELSIF c.status IS DISTINCT FROM 'published' THEN
                v_status := CASE WHEN v_manual THEN 'published' ELSE 'uncertain' END;
                v_note := 'Se publicó una versión anterior. La pieza actual conserva sus cambios.';
            END IF;
        END IF;
    ELSE
        RAISE EXCEPTION 'Resultado de envío inválido.' USING ERRCODE = '22023';
    END IF;
    UPDATE public.publish_job
       SET status = v_status, error = v_note, external_id = coalesce(external_id, p_external_id),
           external_url = coalesce(external_url, p_url), published_at = CASE WHEN v_status = 'published' THEN now() END,
           reconciled_by = CASE WHEN v_manual THEN p_member ELSE reconciled_by END,
           reconciled_at = CASE WHEN v_manual THEN now() ELSE reconciled_at END
     WHERE id = p_job RETURNING * INTO j;
    RETURN jsonb_build_object('job', j, 'item', c);
END $$;
REVOKE ALL ON FUNCTION public.reserve_meta_publish(uuid,uuid,uuid,uuid,uuid,text,jsonb),
    public.resolve_meta_publish(uuid,uuid,uuid,uuid,text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_meta_publish(uuid,uuid,uuid,uuid,uuid,text,jsonb),
    public.resolve_meta_publish(uuid,uuid,uuid,uuid,text,text,text,text) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
