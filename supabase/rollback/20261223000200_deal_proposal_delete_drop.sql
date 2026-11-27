-- Vuelta atrás de 20261223000200_deal_proposal_delete.sql: se quitan delete_deal, deal_delete_preview, delete_proposal y proposal_delete_preview;
-- vuelve el DELETE directo (oportunidades con crm:manage por la RLS; propuestas solo en borrador). Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regclass('public.deal') IS NULL THEN RETURN; END IF;
    DROP TRIGGER IF EXISTS a_deal_guard_delete ON public.deal;
    DROP FUNCTION IF EXISTS private.deal_guard_delete();
    DROP FUNCTION IF EXISTS public.delete_deal(uuid, text);
    DROP FUNCTION IF EXISTS public.deal_delete_preview(uuid);
    DROP FUNCTION IF EXISTS private.deal_delete_impact(uuid, uuid);
    DROP FUNCTION IF EXISTS public.delete_proposal(uuid, text);
    DROP FUNCTION IF EXISTS public.proposal_delete_preview(uuid);
    DROP FUNCTION IF EXISTS private.proposal_delete_impact(uuid, uuid);
    DROP FUNCTION IF EXISTS private.require_proposal_delete(uuid);
    DROP FUNCTION IF EXISTS private.require_crm_admin(text);
    DROP FUNCTION IF EXISTS private.proposal_accepted(public.proposal);
    EXECUTE $f$
CREATE OR REPLACE FUNCTION private.proposal_biud() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'draft' AND private.client_write() THEN
            RAISE EXCEPTION 'Solo se pueden borrar propuestas en borrador.' USING ERRCODE = '23514';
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
$f$;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
