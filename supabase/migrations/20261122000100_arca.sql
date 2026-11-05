-- Growthfy · factura electrónica de ARCA (ex AFIP) integrada. Ver docs/ARCA.md.
--
--   * public.arca_config   : cómo emite cada emisor en ARCA. Una fila por entidad facturadora (billing_entity_id) o para la agencia
--                            (billing_entity_id NULL = los datos fiscales de Configuración). Punto de venta, ambiente (homologación /
--                            producción) y proveedor. El navegador solo ve si hay certificado («configurado / no configurado»), nunca el certificado.
--   * private.arca_credential, private.arca_ticket : certificado, clave privada y ticket de acceso de WSAA, CIFRADOS por la Edge Function
--                            `arca` (AES-GCM con el secreto ARCA_SECRET_KEY, que no está en la base). Sin acceso desde la API.
--   * public.arca_document : cada comprobante pedido a ARCA (la factura y, si se anula, su nota de crédito): estado, número fiscal,
--                            CAE, vencimiento del CAE, datos del QR, errores y observaciones. Solo lectura para la app; lo escribe la Edge Function.
--   * public.arca_service(p_action, p_tenant, p_args) : la única puerta de la Edge Function (solo service_role). La Edge Function valida
--                            antes, con la sesión de la persona (current_context), que tenga facturacion:manage en esa agencia.
--   * private.invoice_arca_guard : el CAE y el número fiscal que vinieron de ARCA no se tocan desde el navegador, y una factura con CAE de
--                            producción no se anula sin nota de crédito.
-- Vuelta atrás: rollback/20261122000100_arca_drop.sql.

BEGIN;

-- ---------------------------------------------------------------- configuración por emisor
CREATE TABLE public.arca_config (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id          uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    billing_entity_id  uuid REFERENCES public.billing_entity(id) ON DELETE CASCADE,
    point_of_sale      integer NOT NULL CONSTRAINT arca_config_pos_check CHECK (point_of_sale BETWEEN 1 AND 99998),
    environment        text NOT NULL DEFAULT 'homologacion' CONSTRAINT arca_config_env_check CHECK (environment IN ('homologacion', 'produccion')),
    provider           text NOT NULL DEFAULT 'wsfe' CONSTRAINT arca_config_provider_check CHECK (provider IN ('wsfe')),
    -- lo escribe solo la Edge Function (arca_service)
    credentials_set_at timestamptz,
    cert_expires_at    timestamptz,
    cert_subject       text,
    csr_pending_at     timestamptz,
    last_test_at       timestamptz,
    last_test_ok       boolean,
    last_test_message  text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX arca_config_issuer_uniq ON public.arca_config (tenant_id, coalesce(billing_entity_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.arca_config FOR EACH ROW EXECUTE FUNCTION private.same_tenant('billing_entity_id:billing_entity');

CREATE TABLE private.arca_credential (
    config_id       uuid PRIMARY KEY REFERENCES public.arca_config(id) ON DELETE CASCADE,
    cert_enc        text,
    key_enc         text,
    pending_key_enc text,
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE private.arca_ticket (
    config_id  uuid NOT NULL REFERENCES public.arca_config(id) ON DELETE CASCADE,
    service    text NOT NULL,
    token_enc  text NOT NULL,
    sign_enc   text NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (config_id, service)
);
ALTER TABLE private.arca_credential ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.arca_ticket ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.arca_credential, private.arca_ticket FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON private.arca_credential, private.arca_ticket FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON private.arca_credential, private.arca_ticket FROM authenticated'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'REVOKE ALL ON private.arca_credential, private.arca_ticket FROM service_role'; END IF;
END $$;

-- Cambiar de ambiente invalida el certificado (el de homologación y el de producción son distintos) y la última prueba.
CREATE FUNCTION private.arca_config_bu() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF NEW.environment IS DISTINCT FROM OLD.environment OR NEW.provider IS DISTINCT FROM OLD.provider THEN
        DELETE FROM private.arca_credential WHERE config_id = OLD.id;
        DELETE FROM private.arca_ticket WHERE config_id = OLD.id;
        NEW.credentials_set_at := NULL; NEW.cert_expires_at := NULL; NEW.cert_subject := NULL; NEW.csr_pending_at := NULL;
    END IF;
    IF NEW.environment IS DISTINCT FROM OLD.environment OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.point_of_sale IS DISTINCT FROM OLD.point_of_sale THEN
        NEW.last_test_at := NULL; NEW.last_test_ok := NULL; NEW.last_test_message := NULL;
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.arca_config_bu() FROM PUBLIC;
CREATE TRIGGER b_arca_config_bu BEFORE UPDATE ON public.arca_config FOR EACH ROW EXECUTE FUNCTION private.arca_config_bu();

ALTER TABLE public.arca_config ENABLE ROW LEVEL SECURITY;
-- Mismas reglas que billing_entity: la ven quienes ven facturas o configuran la agencia; la cambian quienes configuran o gestionan la facturación.
CREATE POLICY arca_config_read ON public.arca_config FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('facturacion:view')) OR (SELECT private.has_perm('agencia:manage')) OR (SELECT private.has_perm('facturacion:manage'))));
CREATE POLICY arca_config_write ON public.arca_config FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('agencia:manage')) OR (SELECT private.has_perm('facturacion:manage'))))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('agencia:manage')) OR (SELECT private.has_perm('facturacion:manage'))));
REVOKE ALL ON public.arca_config FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.arca_config FROM anon'; END IF;
END $$;
REVOKE ALL ON public.arca_config FROM authenticated;
-- Las columnas del certificado y de la prueba las escribe solo la Edge Function.
GRANT SELECT, DELETE ON public.arca_config TO authenticated;
GRANT INSERT (billing_entity_id, point_of_sale, environment, provider) ON public.arca_config TO authenticated;
GRANT UPDATE (point_of_sale, environment, provider) ON public.arca_config TO authenticated;

-- ---------------------------------------------------------------- comprobantes pedidos a ARCA
CREATE TABLE public.arca_document (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    invoice_id    uuid NOT NULL REFERENCES public.invoice(id) ON DELETE CASCADE,
    config_id     uuid REFERENCES public.arca_config(id) ON DELETE SET NULL,
    kind          text NOT NULL CONSTRAINT arca_document_kind_check CHECK (kind IN ('invoice', 'credit_note')),
    status        text NOT NULL CONSTRAINT arca_document_status_check CHECK (status IN ('pending', 'authorized', 'rejected', 'error')),
    environment   text NOT NULL CONSTRAINT arca_document_env_check CHECK (environment IN ('homologacion', 'produccion')),
    provider      text NOT NULL DEFAULT 'wsfe',
    cuit          text CONSTRAINT arca_document_cuit_check CHECK (cuit IS NULL OR cuit ~ '^[0-9]{11}$'),
    point_of_sale integer,
    cbte_tipo     integer,
    cbte_nro      bigint,                     -- el último número pedido (aunque no haya llegado la respuesta): base del reintento sin duplicar
    cbte_fch      date,
    cae           text CONSTRAINT arca_document_cae_check CHECK (cae IS NULL OR cae ~ '^[0-9]{14}$'),
    cae_due       date,
    qr_url        text,
    errors        jsonb NOT NULL DEFAULT '[]'::jsonb,
    observations  jsonb NOT NULL DEFAULT '[]'::jsonb,
    message       text,
    reason        text,
    attempts      integer NOT NULL DEFAULT 0,
    attempted_at  timestamptz,
    authorized_at timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT arca_document_one_per_kind UNIQUE (invoice_id, kind),
    CONSTRAINT arca_document_authorized_has_cae CHECK (status <> 'authorized' OR (cae IS NOT NULL AND cbte_nro IS NOT NULL))
);
CREATE INDEX arca_document_tenant_idx ON public.arca_document (tenant_id, status);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.arca_document FOR EACH ROW EXECUTE FUNCTION private.same_tenant('invoice_id:invoice', 'config_id:arca_config');
ALTER TABLE public.arca_document ENABLE ROW LEVEL SECURITY;
CREATE POLICY arca_document_read ON public.arca_document FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('facturacion:view')) OR (SELECT private.has_perm('facturacion:manage'))));
REVOKE ALL ON public.arca_document FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.arca_document FROM anon'; END IF;
END $$;
REVOKE ALL ON public.arca_document FROM authenticated;
GRANT SELECT ON public.arca_document TO authenticated;

-- ---------------------------------------------------------------- reglas sobre la factura
-- Estado ARCA de una factura, visto desde cualquier rol (lo usa el disparador, que corre como quien escribe).
CREATE FUNCTION private.arca_invoice_state(p_invoice uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'inv', (SELECT jsonb_build_object('status', d.status, 'environment', d.environment, 'cbte_nro', d.cbte_nro)
                  FROM public.arca_document d WHERE d.invoice_id = p_invoice AND d.kind = 'invoice'),
        'nc',  (SELECT d.status FROM public.arca_document d WHERE d.invoice_id = p_invoice AND d.kind = 'credit_note'))
$$;
REVOKE ALL ON FUNCTION private.arca_invoice_state(uuid) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION private.arca_invoice_state(uuid) TO authenticated'; END IF;
END $$;

CREATE FUNCTION private.invoice_arca_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v jsonb; v_inv jsonb;
BEGIN
    IF (NEW.cae, NEW.fiscal_number) IS NOT DISTINCT FROM (OLD.cae, OLD.fiscal_number) AND NOT (NEW.status = 'void' AND OLD.status <> 'void') THEN
        RETURN NEW;
    END IF;
    v := private.arca_invoice_state(OLD.id); v_inv := v -> 'inv';
    IF private.client_write() AND v_inv ->> 'status' = 'authorized' AND (NEW.cae, NEW.fiscal_number) IS DISTINCT FROM (OLD.cae, OLD.fiscal_number) THEN
        RAISE EXCEPTION 'La factura está emitida en ARCA: el CAE y el número fiscal no se cambian.' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'void' AND OLD.status <> 'void' THEN
        IF v_inv ->> 'status' = 'authorized' AND v_inv ->> 'environment' = 'produccion' AND coalesce(v ->> 'nc', '') <> 'authorized' THEN
            RAISE EXCEPTION 'La factura tiene CAE de ARCA: para anularla hay que emitir una nota de crédito («Anular con nota de crédito»).' USING ERRCODE = '23514';
        END IF;
        IF v_inv ->> 'status' = 'pending' OR (v_inv ->> 'status' = 'error' AND v_inv ->> 'cbte_nro' IS NOT NULL) THEN
            RAISE EXCEPTION 'La emisión en ARCA quedó sin confirmar: reintentala para saber si se autorizó antes de anular la factura.' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.invoice_arca_guard() FROM PUBLIC;
CREATE TRIGGER c_invoice_arca_guard BEFORE UPDATE ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.invoice_arca_guard();

-- ---------------------------------------------------------------- la puerta de la Edge Function (solo service_role)
-- Datos del emisor: la entidad facturadora o, sin entidad, los datos fiscales de la agencia.
CREATE FUNCTION private.arca_issuer(p_tenant uuid, p_entity uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT CASE WHEN p_entity IS NULL THEN
        (SELECT jsonb_build_object('billing_entity_id', NULL, 'name', coalesce(s.legal_name, t.name), 'cuit', s.cuit, 'tax_condition', s.tax_condition)
           FROM public.tenant t LEFT JOIN public.tenant_settings s ON s.tenant_id = t.id WHERE t.id = p_tenant)
    ELSE
        (SELECT jsonb_build_object('billing_entity_id', e.id, 'name', coalesce(e.legal_name, e.name), 'cuit', e.cuit, 'tax_condition', e.tax_condition)
           FROM public.billing_entity e WHERE e.id = p_entity AND e.tenant_id = p_tenant)
    END
$$;
REVOKE ALL ON FUNCTION private.arca_issuer(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION public.arca_service(p_action text, p_tenant uuid, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    a jsonb := coalesce(p_args, '{}'::jsonb);
    v_cfg public.arca_config; v_inv public.invoice; v_doc public.arca_document; v_orig public.arca_document; v_cred private.arca_credential;
    v_issuer jsonb; v_kind text; v_reason text; v_tipo int; v_status text; v_label text; v_cur text;
BEGIN
    IF p_tenant IS NULL OR NOT EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = p_tenant) THEN
        RAISE EXCEPTION 'La agencia no existe.' USING ERRCODE = 'P0002';
    END IF;

    -- acciones sobre una configuración
    IF p_action IN ('config', 'credentials', 'put_ticket', 'set_pending_key', 'set_certificate', 'clear_credentials', 'test_result') THEN
        SELECT * INTO v_cfg FROM public.arca_config WHERE id = (a ->> 'config_id')::uuid AND tenant_id = p_tenant FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'La configuración de ARCA no existe.' USING ERRCODE = 'P0002'; END IF;
        IF p_action = 'config' THEN
            RETURN jsonb_build_object('config', to_jsonb(v_cfg), 'issuer', private.arca_issuer(p_tenant, v_cfg.billing_entity_id));
        ELSIF p_action = 'credentials' THEN
            SELECT * INTO v_cred FROM private.arca_credential WHERE config_id = v_cfg.id;
            RETURN jsonb_build_object('cert_enc', v_cred.cert_enc, 'key_enc', v_cred.key_enc, 'pending_key_enc', v_cred.pending_key_enc,
                'tickets', coalesce((SELECT jsonb_object_agg(k.service, jsonb_build_object('token_enc', k.token_enc, 'sign_enc', k.sign_enc, 'expires_at', k.expires_at))
                                       FROM private.arca_ticket k WHERE k.config_id = v_cfg.id), '{}'::jsonb));
        ELSIF p_action = 'put_ticket' THEN
            INSERT INTO private.arca_ticket (config_id, service, token_enc, sign_enc, expires_at)
            VALUES (v_cfg.id, a ->> 'service', a ->> 'token_enc', a ->> 'sign_enc', (a ->> 'expires_at')::timestamptz)
            ON CONFLICT (config_id, service) DO UPDATE SET token_enc = EXCLUDED.token_enc, sign_enc = EXCLUDED.sign_enc, expires_at = EXCLUDED.expires_at;
            RETURN jsonb_build_object('ok', true);
        ELSIF p_action = 'set_pending_key' THEN
            IF coalesce(a ->> 'key_enc', '') = '' THEN RAISE EXCEPTION 'Falta la clave.' USING ERRCODE = '22023'; END IF;
            INSERT INTO private.arca_credential (config_id, pending_key_enc) VALUES (v_cfg.id, a ->> 'key_enc')
            ON CONFLICT (config_id) DO UPDATE SET pending_key_enc = EXCLUDED.pending_key_enc, updated_at = now();
            UPDATE public.arca_config SET csr_pending_at = now() WHERE id = v_cfg.id;
            RETURN jsonb_build_object('ok', true);
        ELSIF p_action = 'set_certificate' THEN
            IF coalesce(a ->> 'cert_enc', '') = '' OR coalesce(a ->> 'key_enc', '') = '' THEN
                RAISE EXCEPTION 'Faltan el certificado o la clave.' USING ERRCODE = '22023';
            END IF;
            INSERT INTO private.arca_credential (config_id, cert_enc, key_enc) VALUES (v_cfg.id, a ->> 'cert_enc', a ->> 'key_enc')
            ON CONFLICT (config_id) DO UPDATE SET cert_enc = EXCLUDED.cert_enc, key_enc = EXCLUDED.key_enc,
                pending_key_enc = CASE WHEN coalesce((a ->> 'used_pending')::boolean, false) THEN NULL ELSE private.arca_credential.pending_key_enc END, updated_at = now();
            DELETE FROM private.arca_ticket WHERE config_id = v_cfg.id;
            UPDATE public.arca_config SET credentials_set_at = now(), cert_expires_at = (a ->> 'cert_expires_at')::timestamptz, cert_subject = left(a ->> 'cert_subject', 300),
                   csr_pending_at = CASE WHEN coalesce((a ->> 'used_pending')::boolean, false) THEN NULL ELSE csr_pending_at END,
                   last_test_at = NULL, last_test_ok = NULL, last_test_message = NULL
             WHERE id = v_cfg.id;
            RETURN jsonb_build_object('ok', true);
        ELSIF p_action = 'clear_credentials' THEN
            DELETE FROM private.arca_credential WHERE config_id = v_cfg.id;
            DELETE FROM private.arca_ticket WHERE config_id = v_cfg.id;
            UPDATE public.arca_config SET credentials_set_at = NULL, cert_expires_at = NULL, cert_subject = NULL, csr_pending_at = NULL,
                   last_test_at = NULL, last_test_ok = NULL, last_test_message = NULL WHERE id = v_cfg.id;
            RETURN jsonb_build_object('ok', true);
        ELSE -- test_result
            UPDATE public.arca_config SET last_test_at = now(), last_test_ok = coalesce((a ->> 'ok')::boolean, false), last_test_message = left(a ->> 'message', 500)
             WHERE id = v_cfg.id;
            RETURN jsonb_build_object('ok', true);
        END IF;
    END IF;

    -- empezar a emitir una factura (kind = invoice) o su nota de crédito (kind = credit_note)
    IF p_action = 'begin' THEN
        v_kind := coalesce(a ->> 'kind', 'invoice');
        IF v_kind NOT IN ('invoice', 'credit_note') THEN RAISE EXCEPTION 'Tipo de comprobante desconocido.' USING ERRCODE = '22023'; END IF;
        SELECT * INTO v_inv FROM public.invoice WHERE id = (a ->> 'invoice_id')::uuid AND tenant_id = p_tenant FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'La factura no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
        IF v_inv.fiscal_type = 'none' THEN RAISE EXCEPTION 'La factura es «Sin comprobante fiscal»: no se emite en ARCA.' USING ERRCODE = '23514'; END IF;
        IF v_inv.number IS NULL AND v_inv.external_number IS NOT NULL THEN
            RAISE EXCEPTION 'Es una factura importada de otro sistema (N° externo): ya tiene su comprobante fiscal y no se emite en ARCA desde Growthfy.' USING ERRCODE = '23514';
        END IF;
        IF v_inv.fiscal_type = 'E' THEN
            RAISE EXCEPTION 'La Factura E (exportación) se autoriza con otro servicio de ARCA (WSFEX) que Growthfy todavía no integra: emitila en ARCA y cargá el CAE a mano.' USING ERRCODE = '23514';
        END IF;
        IF v_inv.status = 'draft' THEN RAISE EXCEPTION 'Primero emití la factura en Growthfy: ARCA autoriza comprobantes con número y líneas ya fijos.' USING ERRCODE = '23514'; END IF;
        IF v_inv.status = 'void' THEN RAISE EXCEPTION 'La factura está anulada.' USING ERRCODE = '23514'; END IF;

        SELECT * INTO v_cfg FROM public.arca_config c
         WHERE c.tenant_id = p_tenant AND c.billing_entity_id IS NOT DISTINCT FROM v_inv.billing_entity_id;
        v_issuer := private.arca_issuer(p_tenant, v_inv.billing_entity_id);
        v_label := coalesce(v_issuer ->> 'name', 'la agencia');
        IF v_cfg.id IS NULL THEN
            RAISE EXCEPTION 'Configurá ARCA para «%» (punto de venta y certificado) antes de emitir.', v_label USING ERRCODE = '23514';
        END IF;
        IF v_cfg.credentials_set_at IS NULL THEN
            RAISE EXCEPTION 'Falta el certificado de ARCA de «%»: cargalo en Entidades facturadoras → ARCA.', v_label USING ERRCODE = '23514';
        END IF;

        SELECT * INTO v_orig FROM public.arca_document WHERE invoice_id = v_inv.id AND kind = 'invoice';
        IF v_kind = 'invoice' THEN
            v_doc := v_orig;
            IF v_doc.status = 'authorized' THEN
                IF NOT (v_doc.environment = 'homologacion' AND v_cfg.environment = 'produccion') THEN
                    RETURN jsonb_build_object('already', true, 'doc', to_jsonb(v_doc));
                END IF;
                -- autorizada en homologación (prueba) y ahora se emite de verdad: el comprobante de prueba se descarta
                PERFORM private.rpc(true);
                UPDATE public.invoice SET cae = NULL, fiscal_number = NULL WHERE id = v_inv.id RETURNING * INTO v_inv;
                PERFORM private.rpc(false);
                DELETE FROM public.arca_document WHERE id = v_doc.id;
                v_doc := NULL;
            ELSIF v_doc.id IS NULL AND (nullif(btrim(coalesce(v_inv.cae, '')), '') IS NOT NULL) THEN
                RAISE EXCEPTION 'La factura ya tiene un CAE cargado a mano. Si ya la emitiste en ARCA, no la emitas de nuevo; si ese CAE está mal, borralo y guardá antes de emitir.' USING ERRCODE = '23514';
            END IF;
            v_tipo := CASE v_inv.fiscal_type WHEN 'A' THEN 1 WHEN 'B' THEN 6 WHEN 'C' THEN 11 END;
        ELSE
            v_reason := btrim(coalesce(a ->> 'reason', ''));
            IF v_orig.status IS DISTINCT FROM 'authorized' THEN RAISE EXCEPTION 'La factura no tiene CAE de ARCA: anulala directamente.' USING ERRCODE = '23514'; END IF;
            IF v_inv.paid_cents > 0 THEN RAISE EXCEPTION 'La factura tiene cobros: borralos antes de anularla.' USING ERRCODE = '23514'; END IF;
            IF length(v_reason) < 3 THEN RAISE EXCEPTION 'Escribí el motivo de la anulación.' USING ERRCODE = '22023'; END IF;
            IF v_orig.environment <> v_cfg.environment THEN
                RAISE EXCEPTION 'La factura se autorizó en homologación (prueba) y ARCA ahora está en producción: anulala directamente, el CAE de prueba no tiene validez.' USING ERRCODE = '23514';
            END IF;
            SELECT * INTO v_doc FROM public.arca_document WHERE invoice_id = v_inv.id AND kind = 'credit_note';
            IF v_doc.status = 'authorized' THEN RETURN jsonb_build_object('already', true, 'doc', to_jsonb(v_doc)); END IF;
            v_tipo := CASE v_inv.fiscal_type WHEN 'A' THEN 3 WHEN 'B' THEN 8 WHEN 'C' THEN 13 END;
        END IF;

        IF v_doc.status = 'pending' AND v_doc.attempted_at > now() - interval '2 minutes' THEN
            RAISE EXCEPTION 'La factura ya se está emitiendo en ARCA. Esperá unos segundos y actualizá.' USING ERRCODE = '23514';
        END IF;
        IF EXISTS (SELECT 1 FROM public.arca_document d WHERE d.config_id = v_cfg.id AND d.status = 'pending' AND d.attempted_at > now() - interval '2 minutes'
                     AND d.id IS DISTINCT FROM v_doc.id) THEN
            RAISE EXCEPTION 'Otro comprobante se está emitiendo en ARCA con el mismo punto de venta. Probá de nuevo en unos segundos.' USING ERRCODE = '23514';
        END IF;

        IF v_doc.id IS NULL THEN
            INSERT INTO public.arca_document (tenant_id, invoice_id, config_id, kind, status, environment, provider, cuit, point_of_sale, cbte_tipo, reason, attempts, attempted_at)
            VALUES (p_tenant, v_inv.id, v_cfg.id, v_kind, 'pending', v_cfg.environment, v_cfg.provider, v_issuer ->> 'cuit',
                    CASE WHEN v_kind = 'credit_note' THEN v_orig.point_of_sale ELSE v_cfg.point_of_sale END, v_tipo, nullif(v_reason, ''), 1, now())
            RETURNING * INTO v_doc;
        ELSE
            -- Reintento: si el número que se pidió la vez anterior es de otro punto de venta o tipo, ya no sirve para buscarlo.
            UPDATE public.arca_document SET status = 'pending', config_id = v_cfg.id, environment = v_cfg.environment, provider = v_cfg.provider,
                   cuit = v_issuer ->> 'cuit', reason = coalesce(nullif(v_reason, ''), reason), attempts = attempts + 1, attempted_at = now(), updated_at = now(),
                   point_of_sale = CASE WHEN v_kind = 'credit_note' THEN v_orig.point_of_sale ELSE v_cfg.point_of_sale END, cbte_tipo = v_tipo,
                   cbte_nro = CASE WHEN point_of_sale = (CASE WHEN v_kind = 'credit_note' THEN v_orig.point_of_sale ELSE v_cfg.point_of_sale END)
                                    AND cbte_tipo = v_tipo AND environment = v_cfg.environment THEN cbte_nro END
             WHERE id = v_doc.id RETURNING * INTO v_doc;
        END IF;
        SELECT s.currency INTO v_cur FROM public.tenant_settings s WHERE s.tenant_id = p_tenant;
        RETURN jsonb_build_object(
            'doc', to_jsonb(v_doc), 'config', to_jsonb(v_cfg), 'issuer', v_issuer, 'base_currency', coalesce(v_cur, 'ARS'),
            'today', private.tenant_today(p_tenant),
            'invoice', to_jsonb(v_inv),
            'lines', coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.created_at) FROM public.invoice_line l WHERE l.invoice_id = v_inv.id), '[]'::jsonb),
            'client', (SELECT jsonb_build_object('name', c.name, 'legal_name', c.legal_name, 'cuit', c.cuit, 'tax_condition', c.tax_condition, 'country', c.country)
                         FROM public.client c WHERE c.id = v_inv.client_id),
            'original', CASE WHEN v_kind = 'credit_note' THEN to_jsonb(v_orig) END);
    END IF;

    -- antes de pedir el CAE: queda anotado qué número se pidió (si la respuesta se pierde, el reintento lo busca en ARCA)
    IF p_action = 'mark_number' THEN
        UPDATE public.arca_document SET cbte_nro = (a ->> 'cbte_nro')::bigint, cbte_fch = (a ->> 'cbte_fch')::date, updated_at = now()
         WHERE id = (a ->> 'doc_id')::uuid AND tenant_id = p_tenant AND status = 'pending' RETURNING * INTO v_doc;
        IF v_doc.id IS NULL THEN RAISE EXCEPTION 'El comprobante no está en emisión.' USING ERRCODE = '23514'; END IF;
        RETURN jsonb_build_object('doc', to_jsonb(v_doc));
    END IF;

    -- resultado: authorized (con CAE), rejected (ARCA lo rechazó) o error (no se pudo completar)
    IF p_action = 'finish' THEN
        v_status := a ->> 'status';
        IF v_status NOT IN ('authorized', 'rejected', 'error') THEN RAISE EXCEPTION 'Estado inválido.' USING ERRCODE = '22023'; END IF;
        SELECT * INTO v_doc FROM public.arca_document WHERE id = (a ->> 'doc_id')::uuid AND tenant_id = p_tenant FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'El comprobante no existe.' USING ERRCODE = 'P0002'; END IF;
        IF v_doc.status = 'authorized' THEN RETURN jsonb_build_object('doc', to_jsonb(v_doc)); END IF;
        -- Un rechazo de ARCA no consume número: el próximo intento empieza de cero. Un error puede haber llegado a ARCA: se guarda el número.
        UPDATE public.arca_document SET status = v_status, updated_at = now(),
               cbte_nro = CASE WHEN v_status = 'rejected' THEN NULL ELSE coalesce((a ->> 'cbte_nro')::bigint, cbte_nro) END,
               cbte_fch = coalesce((a ->> 'cbte_fch')::date, cbte_fch),
               cae = CASE WHEN v_status = 'authorized' THEN a ->> 'cae' END,
               cae_due = CASE WHEN v_status = 'authorized' THEN (a ->> 'cae_due')::date END,
               qr_url = CASE WHEN v_status = 'authorized' THEN a ->> 'qr_url' END,
               authorized_at = CASE WHEN v_status = 'authorized' THEN now() END,
               errors = coalesce(a -> 'errors', '[]'::jsonb), observations = coalesce(a -> 'observations', '[]'::jsonb),
               message = left(a ->> 'message', 1000)
         WHERE id = v_doc.id RETURNING * INTO v_doc;
        IF v_status = 'authorized' THEN
            v_label := lpad(v_doc.point_of_sale::text, 5, '0') || '-' || lpad(v_doc.cbte_nro::text, 8, '0');
            PERFORM private.rpc(true);
            IF v_doc.kind = 'invoice' THEN
                UPDATE public.invoice SET cae = v_doc.cae, fiscal_number = v_label WHERE id = v_doc.invoice_id;
            ELSE
                UPDATE public.invoice SET status = 'void',
                       notes = concat_ws(E'\n', nullif(notes, ''), 'Anulada con la nota de crédito ' || v_label || ' (CAE ' || v_doc.cae || '): ' || left(coalesce(v_doc.reason, ''), 500))
                 WHERE id = v_doc.invoice_id AND status <> 'void';
            END IF;
            PERFORM private.rpc(false);
        END IF;
        RETURN jsonb_build_object('doc', to_jsonb(v_doc));
    END IF;

    RAISE EXCEPTION 'Acción desconocida: %', p_action USING ERRCODE = '22023';
END $$;

REVOKE ALL ON FUNCTION public.arca_service(text, uuid, jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.arca_service(text, uuid, jsonb) FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.arca_service(text, uuid, jsonb) FROM authenticated'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.arca_service(text, uuid, jsonb) TO service_role'; END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
