-- Growthfy · facturar a nombre de distintas entidades.
--
-- Una agencia puede facturar desde más de una razón social (una SRL, un monotributista, una sociedad del exterior…).
--   * public.billing_entity : las entidades facturadoras de la agencia (nombre, razón social, CUIT, condición fiscal, domicilio).
--   * public.invoice.billing_entity_id : a nombre de qué entidad es la factura. NULL = la agencia con los datos de Configuración (comportamiento de siempre).
--     Se elige en el borrador y no cambia una vez emitida. Una entidad con facturas no se borra: se archiva.
-- La numeración interna sigue siendo una sola por agencia.
-- Vuelta atrás: rollback/20261115000100_billing_entity_drop.sql.

BEGIN;

CREATE TABLE public.billing_entity (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    name          text NOT NULL CONSTRAINT billing_entity_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 120),
    legal_name    text CONSTRAINT billing_entity_legal_len CHECK (legal_name IS NULL OR length(legal_name) <= 200),
    cuit          text CONSTRAINT billing_entity_cuit_check CHECK (cuit IS NULL OR cuit ~ '^[0-9]{11}$'),
    tax_condition text CONSTRAINT billing_entity_tax_check CHECK (tax_condition IN ('RI', 'MONO', 'EXENTO', 'CF', 'EXTERIOR')),
    address       text CONSTRAINT billing_entity_address_len CHECK (address IS NULL OR length(address) <= 200),
    city          text CONSTRAINT billing_entity_city_len CHECK (city IS NULL OR length(city) <= 100),
    archived_at   timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_entity_tenant_idx ON public.billing_entity (tenant_id, archived_at);

ALTER TABLE public.invoice ADD COLUMN billing_entity_id uuid REFERENCES public.billing_entity(id);
CREATE INDEX invoice_entity_idx ON public.invoice (billing_entity_id) WHERE billing_entity_id IS NOT NULL;

CREATE TRIGGER a_same_tenant BEFORE UPDATE ON public.billing_entity FOR EACH ROW EXECUTE FUNCTION private.same_tenant();
DROP TRIGGER a_same_tenant ON public.invoice;
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'billing_entity_id:billing_entity');

-- La entidad de una factura emitida no se cambia (para corregirla: anular y hacer otra).
CREATE FUNCTION private.invoice_entity_lock() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF OLD.status <> 'draft' AND NEW.billing_entity_id IS DISTINCT FROM OLD.billing_entity_id THEN
        RAISE EXCEPTION 'La factura ya está emitida: no se puede cambiar la entidad facturadora.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.invoice_entity_lock() FROM PUBLIC;
CREATE TRIGGER b_invoice_entity_lock BEFORE UPDATE OF billing_entity_id ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.invoice_entity_lock();

ALTER TABLE public.billing_entity ENABLE ROW LEVEL SECURITY;
-- Las leen quienes ven facturas o configuran la agencia; las administran quienes configuran la agencia o gestionan la facturación.
CREATE POLICY billing_entity_read ON public.billing_entity FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('facturacion:view')) OR (SELECT private.has_perm('agencia:manage')) OR (SELECT private.has_perm('facturacion:manage'))));
CREATE POLICY billing_entity_write ON public.billing_entity FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('agencia:manage')) OR (SELECT private.has_perm('facturacion:manage'))))
    WITH CHECK (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('agencia:manage')) OR (SELECT private.has_perm('facturacion:manage'))));

REVOKE ALL ON public.billing_entity FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.billing_entity FROM anon'; END IF;
END $$;
REVOKE ALL ON public.billing_entity FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.billing_entity TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
