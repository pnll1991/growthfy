-- Growthfy · Eliminar oportunidades y propuestas con reglas en la base (docs/DATA-MODEL.md → «Eliminar oportunidades y propuestas»).
-- Hasta ahora una oportunidad no se podía eliminar desde la app (solo archivar), aunque la RLS dejaba un DELETE directo con crm:manage, y una
-- propuesta se borraba con un DELETE directo solo si era borrador. Mismo patrón que delete_client (20261220000100_client_delete):
--   * Oportunidad: solo por public.delete_deal(p_id, p_confirm). Pide crm:manage + agencia:manage (dueño o dirección), archivada o no.
--     No se borra si está ganada (se convirtió en cliente o en proyectos y cuenta en las ventas de Reportes): se archiva.
--     Se borra con ella: su actividad sin cliente, sus propuestas no aceptadas (con ítems y links compartidos).
--     Queda: la actividad que también es de un cliente (en su historial) y las propuestas aceptadas (sin oportunidad: son la constancia de lo
--     que el cliente aceptó y de dónde salieron sus proyectos).
--   * Propuesta: solo por public.delete_proposal(p_id, p_confirm). Un borrador lo borra quien tiene crm:manage (como hasta ahora); una enviada,
--     vista, rechazada o vencida, solo dueño o dirección. Una aceptada no se borra (generó cliente y proyectos). Se borra con ella: ítems y links
--     compartidos (el link que tiene el cliente deja de funcionar). Las versiones que salieron de ella quedan, como propuestas sueltas.
--   * p_confirm: el título escrito por la persona (sin distinguir mayúsculas). Solo hace falta si se borra algo más que la fila y sus ítems
--     (actividad, propuestas, links): confirm_required en la vista previa.
--   * public.deal_delete_preview(p_id) / public.proposal_delete_preview(p_id): los conteos, para mostrarlos antes de confirmar.
--   * Un DELETE directo sobre deal o proposal desde la API falla siempre (42501). La IA (MCP) no tiene herramienta para borrar ninguna de las dos.
--   * No hay archivos adjuntos: ni oportunidades ni propuestas guardan archivos en Storage.
-- Vuelta atrás: rollback/20261223000100_deal_proposal_delete_drop.sql.

BEGIN;

-- ---------- DELETE directo cerrado
-- Borrar una oportunidad pasa siempre por public.delete_deal (permiso, confirmación y lo que se lleva); nunca directo desde la API.
-- Va en su propio disparador, sin SECURITY DEFINER (deal_bd lo es), para que private.client_write() vea quién llama: las RPC SECURITY DEFINER
-- (delete_deal, remove_sample_data) y service_role pasan.
CREATE FUNCTION private.deal_guard_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF private.client_write() THEN
        RAISE EXCEPTION 'Las oportunidades se eliminan desde su ficha, con confirmación (delete_deal). Si ya se ganó, archivala.' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
END $$;
CREATE TRIGGER a_deal_guard_delete BEFORE DELETE ON public.deal FOR EACH ROW EXECUTE FUNCTION private.deal_guard_delete();

CREATE OR REPLACE FUNCTION private.proposal_biud() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- Borrar una propuesta pasa siempre por public.delete_proposal o public.delete_deal; nunca directo desde la API.
        IF private.client_write() THEN
            RAISE EXCEPTION 'Las propuestas se eliminan desde su ficha, con confirmación (delete_proposal).' USING ERRCODE = '42501';
        END IF;
        RETURN OLD;
    END IF;
    NEW.title := btrim(NEW.title);
    IF NEW.client_id IS NULL AND NEW.deal_id IS NOT NULL THEN NEW.client_id := private.deal_client(NEW.deal_id); END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.number := private.next_proposal_number(NEW.tenant_id);
        IF private.client_write() THEN
            NEW.status := 'draft'; NEW.sent_at := NULL; NEW.viewed_at := NULL; NEW.accepted_at := NULL; NEW.rejected_at := NULL;
            NEW.accepted_by_name := NULL; NEW.accepted_by_email := NULL; NEW.reject_reason := NULL; NEW.reject_reason_code := NULL; NEW.changes_requested_at := NULL; NEW.duplicated_from := NULL; NEW.superseded_at := NULL; NEW.converted_at := NULL;
        END IF;
        NEW.monthly_cents := 0; NEW.one_off_cents := 0;
        RETURN NEW;
    END IF;
    IF private.client_write() THEN
        IF NEW.status IS DISTINCT FROM OLD.status OR NEW.number IS DISTINCT FROM OLD.number THEN
            RAISE EXCEPTION 'El estado y el número de una propuesta cambian solo al enviarla, aceptarla o rechazarla.' USING ERRCODE = '42501';
        END IF;
        IF OLD.status <> 'draft' AND (NEW.title, NEW.intro, NEW.terms, NEW.tax_pct, NEW.currency, NEW.deal_id, NEW.client_id)
                                     IS DISTINCT FROM (OLD.title, OLD.intro, OLD.terms, OLD.tax_pct, OLD.currency, OLD.deal_id, OLD.client_id) THEN
            RAISE EXCEPTION 'La propuesta ya se envió: duplicala para hacer una versión nueva.' USING ERRCODE = '23514';
        END IF;
        NEW.sent_at := OLD.sent_at; NEW.viewed_at := OLD.viewed_at; NEW.accepted_at := OLD.accepted_at; NEW.rejected_at := OLD.rejected_at;
        NEW.accepted_by_name := OLD.accepted_by_name; NEW.accepted_by_email := OLD.accepted_by_email;
        NEW.reject_reason := OLD.reject_reason; NEW.reject_reason_code := OLD.reject_reason_code; NEW.changes_requested_at := OLD.changes_requested_at; NEW.duplicated_from := OLD.duplicated_from; NEW.superseded_at := OLD.superseded_at; NEW.converted_at := OLD.converted_at;
    END IF;
    NEW.monthly_cents := private.proposal_sum(NEW.id, 'retainer');
    NEW.one_off_cents := private.proposal_sum(NEW.id, 'one_off');
    RETURN NEW;
END $$;

-- ¿Quien llama es dueño o dirección para lo comercial? (crm:manage + agencia:manage). Devuelve la agencia.
CREATE FUNCTION private.require_crm_admin(p_msg text) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require();
BEGIN
    IF NOT (private.has_perm('crm:manage') AND private.has_perm('agencia:manage')) THEN RAISE EXCEPTION '%', p_msg USING ERRCODE = '42501'; END IF;
    RETURN v_tenant;
END $$;

-- ¿La propuesta ya fue aceptada? (también si se convirtió en cliente y proyectos)
CREATE FUNCTION private.proposal_accepted(p public.proposal) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT p.status = 'accepted' OR p.converted_at IS NOT NULL $$;

-- ---------- oportunidades
-- Qué pasa si se borra la oportunidad: lo que lo impide (blockers), lo que se borra con ella (deletes) y lo que queda sin ella (unlinks).
-- Cuenta todas las filas de la agencia aunque quien llama no vea ese módulo (por eso es interna y la llaman dos RPC que validan el permiso).
CREATE FUNCTION private.deal_delete_impact(p_tenant uuid, p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_d public.deal; v_props uuid[]; v_acts int; v_links int; v_items int;
BEGIN
    SELECT * INTO v_d FROM public.deal WHERE id = p_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'La oportunidad no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    SELECT coalesce(array_agg(p.id), '{}') INTO v_props FROM public.proposal p WHERE p.deal_id = p_id AND NOT private.proposal_accepted(p);
    SELECT count(*) INTO v_acts FROM public.activity a WHERE a.deal_id = p_id AND a.client_id IS NULL;
    SELECT count(*) INTO v_links FROM public.share_link l WHERE l.proposal_id = ANY (v_props);
    SELECT count(*) INTO v_items FROM public.proposal_item i WHERE i.proposal_id = ANY (v_props);
    RETURN jsonb_build_object(
        'deal', jsonb_build_object('id', v_d.id, 'title', v_d.title, 'stage', v_d.stage, 'archived', v_d.archived_at IS NOT NULL),
        'can_delete', v_d.stage <> 'won',
        'blockers', jsonb_build_object('won', (v_d.stage = 'won')::int),
        'deletes', jsonb_build_object('activities', v_acts, 'proposals', cardinality(v_props), 'proposal_items', v_items, 'share_links', v_links),
        'unlinks', jsonb_build_object(
            'client_activities', (SELECT count(*) FROM public.activity a WHERE a.deal_id = p_id AND a.client_id IS NOT NULL),
            'accepted_proposals', (SELECT count(*) FROM public.proposal p WHERE p.deal_id = p_id AND private.proposal_accepted(p))),
        'confirm_required', v_acts + cardinality(v_props) + v_links > 0);
END $$;

CREATE FUNCTION public.deal_delete_preview(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN private.deal_delete_impact(private.require_crm_admin('Solo la dirección de la agencia puede eliminar oportunidades.'), p_id);
END $$;

-- Borra la oportunidad y lo que depende de ella, todo o nada. p_confirm: el título escrito por la persona (si confirm_required).
CREATE FUNCTION public.delete_deal(p_id uuid, p_confirm text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require_crm_admin('Solo la dirección de la agencia puede eliminar oportunidades.');
    v_d public.deal; v_imp jsonb;
BEGIN
    SELECT * INTO v_d FROM public.deal WHERE id = p_id AND tenant_id = v_tenant FOR UPDATE;
    v_imp := private.deal_delete_impact(v_tenant, p_id);   -- también valida que exista
    IF NOT (v_imp ->> 'can_delete')::boolean THEN
        RAISE EXCEPTION 'No se puede eliminar «%»: ya se ganó (se convirtió en cliente o en proyectos y cuenta en las ventas). Archivala para sacarla del pipeline sin perder ese historial.', v_d.title
            USING ERRCODE = '23503';
    END IF;
    IF (v_imp ->> 'confirm_required')::boolean AND lower(btrim(coalesce(p_confirm, ''))) <> lower(btrim(v_d.title)) THEN
        RAISE EXCEPTION 'Para eliminarla, escribí el nombre de la oportunidad tal cual: «%».', v_d.title USING ERRCODE = '22023';
    END IF;
    DELETE FROM public.proposal p WHERE p.deal_id = p_id AND NOT private.proposal_accepted(p);   -- con ítems y links; las aceptadas quedan sin oportunidad
    DELETE FROM public.deal WHERE id = p_id;   -- deal_bd se lleva la actividad sin cliente; la del cliente queda en su historial
    RETURN v_imp || jsonb_build_object('deleted', true);
END $$;

-- ---------- propuestas
CREATE FUNCTION private.proposal_delete_impact(p_tenant uuid, p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_p public.proposal; v_links int;
BEGIN
    SELECT * INTO v_p FROM public.proposal WHERE id = p_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    SELECT count(*) INTO v_links FROM public.share_link l WHERE l.proposal_id = p_id;
    RETURN jsonb_build_object(
        'proposal', jsonb_build_object('id', v_p.id, 'number', v_p.number, 'title', v_p.title, 'status', v_p.status, 'deal_id', v_p.deal_id),
        'can_delete', NOT private.proposal_accepted(v_p),
        'blockers', jsonb_build_object('accepted', private.proposal_accepted(v_p)::int),
        'deletes', jsonb_build_object('items', (SELECT count(*) FROM public.proposal_item i WHERE i.proposal_id = p_id), 'share_links', v_links),
        'unlinks', jsonb_build_object('versions', (SELECT count(*) FROM public.proposal x WHERE x.duplicated_from = p_id)),
        'needs_admin', v_p.status <> 'draft',
        'confirm_required', v_links > 0);
END $$;

-- Un borrador: crm:manage. Lo demás: crm:manage + agencia:manage. Devuelve la agencia.
CREATE FUNCTION private.require_proposal_delete(p_id uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('crm:manage', 'No tenés permiso para eliminar propuestas.'); v_status text;
BEGIN
    SELECT p.status INTO v_status FROM public.proposal p WHERE p.id = p_id AND p.tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_status <> 'draft' AND NOT private.has_perm('agencia:manage') THEN
        RAISE EXCEPTION 'Solo la dirección de la agencia puede eliminar una propuesta que ya se envió. Un borrador lo puede eliminar quien gestiona oportunidades.' USING ERRCODE = '42501';
    END IF;
    RETURN v_tenant;
END $$;

CREATE FUNCTION public.proposal_delete_preview(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN private.proposal_delete_impact(private.require_proposal_delete(p_id), p_id);
END $$;

CREATE FUNCTION public.delete_proposal(p_id uuid, p_confirm text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid; v_p public.proposal; v_imp jsonb;
BEGIN
    v_tenant := private.require_proposal_delete(p_id);   -- valida permiso, agencia y que exista
    SELECT * INTO v_p FROM public.proposal WHERE id = p_id AND tenant_id = v_tenant FOR UPDATE;
    v_imp := private.proposal_delete_impact(v_tenant, p_id);
    IF NOT (v_imp ->> 'can_delete')::boolean THEN
        RAISE EXCEPTION 'No se puede eliminar la propuesta #% «%»: el cliente la aceptó y de ahí salieron sus proyectos. Queda como constancia de lo aceptado.', v_p.number, v_p.title
            USING ERRCODE = '23503';
    END IF;
    IF (v_imp ->> 'confirm_required')::boolean AND lower(btrim(coalesce(p_confirm, ''))) <> lower(btrim(v_p.title)) THEN
        RAISE EXCEPTION 'Para eliminarla, escribí el título de la propuesta tal cual: «%».', v_p.title USING ERRCODE = '22023';
    END IF;
    DELETE FROM public.proposal WHERE id = p_id;   -- se lleva ítems y links; las versiones que salieron de ella quedan sueltas
    RETURN v_imp || jsonb_build_object('deleted', true);
END $$;

-- ---------- privilegios
REVOKE ALL ON FUNCTION private.deal_guard_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.require_crm_admin(text), private.proposal_accepted(public.proposal), private.deal_delete_impact(uuid, uuid), private.proposal_delete_impact(uuid, uuid),
    private.require_proposal_delete(uuid), public.deal_delete_preview(uuid), public.delete_deal(uuid, text), public.proposal_delete_preview(uuid), public.delete_proposal(uuid, text) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.require_crm_admin(text), private.proposal_accepted(public.proposal), private.deal_delete_impact(uuid, uuid), private.proposal_delete_impact(uuid, uuid),
            private.require_proposal_delete(uuid), public.deal_delete_preview(uuid), public.delete_deal(uuid, text), public.proposal_delete_preview(uuid), public.delete_proposal(uuid, text) FROM anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION private.require_crm_admin(text), private.proposal_accepted(public.proposal), private.require_proposal_delete(uuid),
    public.deal_delete_preview(uuid), public.delete_deal(uuid, text), public.proposal_delete_preview(uuid), public.delete_proposal(uuid, text) TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION private.require_crm_admin(text), private.proposal_accepted(public.proposal), private.deal_delete_impact(uuid, uuid), private.proposal_delete_impact(uuid, uuid),
            private.require_proposal_delete(uuid), public.deal_delete_preview(uuid), public.delete_deal(uuid, text), public.proposal_delete_preview(uuid), public.delete_proposal(uuid, text) TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
