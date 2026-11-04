-- Growthfy · Fase 2, RPC (docs/DATA-MODEL.md → «Funciones nuevas»): comercial (move_deal, win_deal, send_proposal, accept_proposal,
-- reject_proposal, duplicate_proposal), contenidos (set_content_status) y links privados (create_share_link, revoke_share_link).
--
-- SECURITY INVOKER (aplican la RLS de quien llama) salvo win_deal, accept_proposal y reject_proposal: crean el cliente (con su contacto) y los
-- proyectos aunque quien acepta tenga crm:manage sin proyectos:manage, y es la misma lógica que usa el portal (private.client_from_deal,
-- private.convert_proposal, private.reject_proposal, que reciben la agencia). Las tres DEFINER exigen crm:manage adentro (win_deal además
-- clientes:manage si crea el cliente). Reglas puras de referencia: js/data/proposals.js (newClientFromDeal, buildConversion) y js/modules/crm.js.
-- Ninguna se le concede a anon ni a PUBLIC.
-- Vuelta atrás: rollback/20261105000200_phase2_rpc_drop.sql.

BEGIN;

-- ============================================================================================================ ayudantes
-- Fin del día `d` en la zona horaria de la agencia (vencimiento de un link de propuesta = valid_until).
CREATE OR REPLACE FUNCTION private.end_of_day(p_tenant uuid, p_d date) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT CASE WHEN p_d IS NULL THEN NULL
                ELSE (p_d + time '23:59:59') AT TIME ZONE coalesce((SELECT s.timezone FROM public.tenant_settings s WHERE s.tenant_id = p_tenant), 'America/Argentina/Buenos_Aires') END
$$;
CREATE OR REPLACE FUNCTION private.client_in_tenant(p_id uuid, p_tenant uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (SELECT 1 FROM public.client c WHERE c.id = p_id AND c.tenant_id = p_tenant AND NOT c.is_internal AND c.archived_at IS NULL)
$$;
CREATE OR REPLACE FUNCTION private.content_status_label(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE p WHEN 'idea' THEN 'Idea' WHEN 'in_progress' THEN 'En producción' WHEN 'internal_review' THEN 'Revisión interna'
                  WHEN 'client_review' THEN 'Esperando al cliente' WHEN 'changes_requested' THEN 'Cambios pedidos' WHEN 'approved' THEN 'Aprobado'
                  WHEN 'scheduled' THEN 'Programado' WHEN 'published' THEN 'Publicado' ELSE p END
$$;
-- Transiciones válidas del calendario de contenidos (TRANSITIONS de js/modules/content.js).
CREATE OR REPLACE FUNCTION private.content_can_move(p_from text, p_to text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT p_to = ANY (CASE p_from
        WHEN 'idea' THEN ARRAY['in_progress']
        WHEN 'in_progress' THEN ARRAY['idea', 'internal_review']
        WHEN 'internal_review' THEN ARRAY['in_progress', 'client_review']
        WHEN 'client_review' THEN ARRAY['approved', 'changes_requested', 'internal_review']
        WHEN 'changes_requested' THEN ARRAY['in_progress', 'internal_review', 'client_review']
        WHEN 'approved' THEN ARRAY['scheduled', 'published', 'in_progress', 'client_review']
        WHEN 'scheduled' THEN ARRAY['published', 'approved']
        ELSE ARRAY[]::text[] END)
$$;

-- ============================================================================================================ comercial
-- Cambia etapa y orden en el tablero. La probabilidad por defecto, won_at / lost_at y el motivo obligatorio los resuelve el disparador.
CREATE OR REPLACE FUNCTION public.move_deal(p_deal_id uuid, p_stage text, p_position double precision, p_lost_reason text DEFAULT NULL) RETURNS public.deal
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('crm:manage', 'No tenés permiso para mover oportunidades.');
    v_d public.deal; v_reason text := nullif(btrim(coalesce(p_lost_reason, '')), '');
BEGIN
    IF p_stage IS NULL OR p_stage NOT IN ('lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost') THEN
        RAISE EXCEPTION 'Elegí una etapa válida.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_d FROM public.deal WHERE id = p_deal_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_d.archived_at IS NOT NULL THEN RAISE EXCEPTION 'La oportunidad está archivada: restaurala para moverla.' USING ERRCODE = '23514'; END IF;
    IF p_stage = 'lost' AND v_reason IS NULL THEN
        RAISE EXCEPTION 'Para marcarla como perdida indicá el motivo.' USING ERRCODE = '23514';
    END IF;
    IF length(v_reason) > 500 THEN RAISE EXCEPTION 'El motivo puede tener hasta 500 caracteres.' USING ERRCODE = '22023'; END IF;
    UPDATE public.deal
       SET stage = p_stage, position = coalesce(p_position, position),
           lost_reason = CASE WHEN p_stage = 'lost' THEN coalesce(v_reason, lost_reason) END
     WHERE id = v_d.id RETURNING * INTO v_d;
    RETURN v_d;
END $$;

-- Cliente nuevo desde una oportunidad (proposals.newClientFromDeal; la usan win_deal y accept_proposal): onboarding, salud buena, CF, AR,
-- moneda del deal (o la que se indique), responsable = el del deal, notas del deal + el aviso de datos fiscales; el contacto del deal pasa a
-- ser el contacto principal. Devuelve el id del cliente.
CREATE OR REPLACE FUNCTION private.client_from_deal(p_tenant uuid, p_deal public.deal, p_currency text, p_fallback_name text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid; v_name text := left(btrim(coalesce(nullif(btrim(p_deal.company_name), ''), nullif(btrim(p_deal.title), ''), p_fallback_name, '')), 120);
BEGIN
    IF length(v_name) = 0 THEN RAISE EXCEPTION 'Falta el nombre de la empresa para crear el cliente.' USING ERRCODE = '23514'; END IF;
    INSERT INTO public.client (tenant_id, name, tax_condition, country, currency, status, health, owner_id, started_on, notes)
    VALUES (p_tenant, v_name, 'CF', 'AR', coalesce(p_currency, p_deal.currency, 'ARS'), 'onboarding', 'good', p_deal.owner_id, private.tenant_today(p_tenant),
            concat_ws(E'\n', nullif(btrim(p_deal.notes), ''), 'Completar los datos fiscales (CUIT y condición frente al IVA).'))
    RETURNING id INTO v_id;
    IF nullif(btrim(p_deal.contact_name), '') IS NOT NULL THEN
        INSERT INTO public.contact (tenant_id, client_id, name, email, phone, whatsapp, is_primary)
        VALUES (p_tenant, v_id, btrim(p_deal.contact_name), p_deal.contact_email, p_deal.contact_phone, p_deal.contact_phone IS NOT NULL, true);
    END IF;
    RETURN v_id;
END $$;

-- Ganar una oportunidad en una transacción: etapa won (probabilidad 100, won_at) y, si p_create_client y no tiene cliente, el cliente nuevo
-- (regla de arriba) vinculado. Con cliente, sus actividades completan client_id (el historial comercial aparece en la ficha del cliente).
CREATE OR REPLACE FUNCTION public.win_deal(p_deal_id uuid, p_position double precision, p_create_client boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('crm:manage', 'No tenés permiso para mover oportunidades.'); v_d public.deal; v_client uuid;
BEGIN
    SELECT * INTO v_d FROM public.deal WHERE id = p_deal_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_d.archived_at IS NOT NULL THEN RAISE EXCEPTION 'La oportunidad está archivada: restaurala para moverla.' USING ERRCODE = '23514'; END IF;
    v_client := v_d.client_id;
    IF coalesce(p_create_client, false) AND v_client IS NULL THEN
        IF NOT private.has_perm('clientes:manage') THEN
            RAISE EXCEPTION 'No tenés permiso para crear clientes: pedile a quien administra la agencia «Crear y editar clientes».' USING ERRCODE = '42501';
        END IF;
        v_client := private.client_from_deal(v_tenant, v_d, v_d.currency, NULL);
    END IF;
    UPDATE public.deal SET stage = 'won', probability = 100, position = coalesce(p_position, position), client_id = v_client
     WHERE id = v_d.id RETURNING * INTO v_d;
    IF v_client IS NOT NULL THEN
        UPDATE public.activity SET client_id = v_client WHERE deal_id = v_d.id AND client_id IS NULL;
    END IF;
    RETURN jsonb_build_object('deal', to_jsonb(v_d), 'client', (SELECT to_jsonb(c) FROM public.client c WHERE c.id = v_client));
END $$;

-- Borrador → enviada (sent_at, valid_until = hoy + 15 si no tiene) y link `proposal` (el vigente, o uno nuevo que vence con la propuesta).
-- La oportunidad pasa a `proposal` si estaba en lead o qualified. Reenviar una enviada devuelve su link.
CREATE OR REPLACE FUNCTION public.send_proposal(p_proposal_id uuid) RETURNS public.share_link
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('crm:manage', 'No tenés permiso para enviar propuestas.');
    v_p public.proposal; v_link public.share_link; v_today date := private.tenant_today(v_tenant);
BEGIN
    SELECT * INTO v_p FROM public.proposal WHERE id = p_proposal_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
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
    SELECT * INTO v_link FROM public.share_link l
     WHERE l.proposal_id = v_p.id AND l.kind = 'proposal' AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now())
     ORDER BY l.created_at DESC LIMIT 1;
    IF NOT FOUND THEN
        INSERT INTO public.share_link (tenant_id, kind, proposal_id, label, expires_at)
        VALUES (v_tenant, 'proposal', v_p.id, left('Propuesta #' || v_p.number || ' · ' || v_p.title, 120), private.end_of_day(v_tenant, v_p.valid_until))
        RETURNING * INTO v_link;
    END IF;
    RETURN v_link;
END $$;

-- Conversión de una propuesta aceptada (la usan accept_proposal y el portal). En una transacción: cliente (si no hay), un proyecto por ítem,
-- la oportunidad ganada (con el cliente y sus actividades copiadas al historial del cliente) y la propuesta aceptada.
-- start_on de los retainers: día 1 del mes siguiente, o de este mes si se acepta antes del día 10; end_on = start + duration_months − 1 día.
CREATE OR REPLACE FUNCTION private.convert_proposal(p_tenant uuid, p_proposal_id uuid, p_name text, p_email text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_name text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
    v_email text := nullif(lower(btrim(coalesce(p_email, ''))), '');
    v_today date := private.tenant_today(p_tenant);
    v_p public.proposal; v_d public.deal; v_client uuid; v_start date; v_ids uuid[] := '{}'; v_id uuid; it record; v_every int;
BEGIN
    IF p_tenant IS NULL THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF length(v_name) > 120 THEN RAISE EXCEPTION 'El nombre puede tener hasta 120 caracteres.' USING ERRCODE = '22023'; END IF;
    IF v_email IS NOT NULL AND (length(v_email) > 200 OR v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$') THEN
        RAISE EXCEPTION 'Revisá el email: tiene que ser como nombre@empresa.com.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_p FROM public.proposal WHERE id = p_proposal_id AND tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    -- (proposals.acceptError)
    IF v_p.status = 'accepted' OR v_p.converted_at IS NOT NULL THEN RAISE EXCEPTION 'Esta propuesta ya fue aceptada.' USING ERRCODE = '23514'; END IF;
    IF v_p.status = 'rejected' THEN RAISE EXCEPTION 'La propuesta fue rechazada: duplicala para mandar una versión nueva.' USING ERRCODE = '23514'; END IF;
    IF v_p.status = 'expired' OR (v_p.status IN ('sent', 'viewed') AND v_p.valid_until < v_today) THEN
        RAISE EXCEPTION 'La propuesta está vencida: duplicala con una fecha nueva.' USING ERRCODE = '23514';
    END IF;
    IF v_p.status = 'draft' THEN RAISE EXCEPTION 'Primero enviá la propuesta: un borrador no se puede aceptar ni rechazar.' USING ERRCODE = '23514'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.proposal_item i WHERE i.proposal_id = v_p.id) THEN
        RAISE EXCEPTION 'La propuesta no tiene ítems: no hay nada para convertir en proyectos.' USING ERRCODE = '23514';
    END IF;
    IF v_p.deal_id IS NOT NULL THEN SELECT * INTO v_d FROM public.deal WHERE id = v_p.deal_id FOR UPDATE; END IF;

    v_client := coalesce(v_p.client_id, v_d.client_id);
    IF v_client IS NULL THEN v_client := private.client_from_deal(p_tenant, v_d, v_p.currency, v_p.title); END IF;

    v_start := CASE WHEN extract(day FROM v_today) < 10 THEN private.period_of(v_today) ELSE private.add_months(private.period_of(v_today), 1) END;
    FOR it IN SELECT * FROM public.proposal_item i WHERE i.proposal_id = v_p.id ORDER BY i.position, i.created_at, i.id LOOP
        IF it.kind = 'retainer' THEN
            v_every := CASE WHEN it.adjust_index <> 'none' THEN coalesce(it.adjust_every_months, 3) END;
            INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, pricing, hours_budget_minutes, rollover, rollover_cap_minutes,
                                        adjust_index, adjust_every_months, next_adjust_on, start_on, end_on, owner_id)
            VALUES (p_tenant, v_client, left(btrim(it.title), 120), 'retainer', 'active', v_p.currency, it.amount_cents, 'fixed', it.hours_minutes, it.rollover,
                    CASE WHEN it.rollover = 'capped' THEN coalesce(it.hours_minutes, 0) END,
                    it.adjust_index, v_every, CASE WHEN v_every IS NOT NULL THEN private.add_months(v_start, v_every) END,
                    v_start, CASE WHEN it.duration_months IS NOT NULL THEN private.add_months(v_start, it.duration_months) - 1 END, v_d.owner_id)
            RETURNING id INTO v_id;
        ELSE
            INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, pricing, hours_budget_minutes, start_on, owner_id)
            VALUES (p_tenant, v_client, left(btrim(it.title), 120), 'one_off', 'active', v_p.currency, it.amount_cents, 'fixed', it.hours_minutes, v_today, v_d.owner_id)
            RETURNING id INTO v_id;
        END IF;
        v_ids := v_ids || v_id;
    END LOOP;

    IF v_d.id IS NOT NULL THEN
        UPDATE public.deal SET stage = 'won', probability = 100, client_id = v_client WHERE id = v_d.id;
        UPDATE public.activity SET client_id = v_client WHERE deal_id = v_d.id AND client_id IS NULL;
    END IF;
    UPDATE public.proposal SET status = 'accepted', accepted_at = now(), accepted_by_name = v_name, accepted_by_email = v_email, converted_at = now(), client_id = v_client
     WHERE id = v_p.id;
    RETURN jsonb_build_object('client_id', v_client, 'project_ids', to_jsonb(v_ids));
END $$;

-- Rechazo (proposals.rejectError). Desde la app el motivo es obligatorio (≥ 3 caracteres); desde el portal es opcional.
CREATE OR REPLACE FUNCTION private.reject_proposal(p_tenant uuid, p_proposal_id uuid, p_reason text, p_require_reason boolean DEFAULT true) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_p public.proposal; v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
BEGIN
    SELECT * INTO v_p FROM public.proposal WHERE id = p_proposal_id AND tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.status = 'accepted' THEN RAISE EXCEPTION 'Esta propuesta ya fue aceptada.' USING ERRCODE = '23514'; END IF;
    IF v_p.status = 'rejected' THEN RAISE EXCEPTION 'La propuesta ya está marcada como rechazada.' USING ERRCODE = '23514'; END IF;
    IF v_p.status = 'draft' THEN RAISE EXCEPTION 'Primero enviá la propuesta: un borrador no se puede aceptar ni rechazar.' USING ERRCODE = '23514'; END IF;
    IF p_require_reason AND coalesce(length(v_reason), 0) < 3 THEN
        RAISE EXCEPTION 'Escribí el motivo del rechazo (al menos 3 caracteres).' USING ERRCODE = '22023';
    END IF;
    IF length(v_reason) > 2000 THEN RAISE EXCEPTION 'El motivo puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    UPDATE public.proposal SET status = 'rejected', rejected_at = now(), reject_reason = v_reason WHERE id = v_p.id;
END $$;

CREATE OR REPLACE FUNCTION public.accept_proposal(p_proposal_id uuid, p_name text, p_email text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('crm:manage', 'No tenés permiso para aceptar propuestas.');
BEGIN
    RETURN private.convert_proposal(v_tenant, p_proposal_id, p_name, p_email);
END $$;

CREATE OR REPLACE FUNCTION public.reject_proposal(p_proposal_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('crm:manage', 'No tenés permiso para rechazar propuestas.');
BEGIN
    PERFORM private.reject_proposal(v_tenant, p_proposal_id, p_reason, true);
END $$;

-- Nueva versión en borrador con los mismos datos e ítems (número nuevo; la validez se fija al enviarla).
CREATE OR REPLACE FUNCTION public.duplicate_proposal(p_proposal_id uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('crm:manage', 'No tenés permiso para crear propuestas.'); v_p public.proposal; v_id uuid;
BEGIN
    SELECT * INTO v_p FROM public.proposal WHERE id = p_proposal_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    INSERT INTO public.proposal (tenant_id, deal_id, client_id, title, currency, intro, terms, tax_pct)
    VALUES (v_tenant, v_p.deal_id, v_p.client_id, v_p.title, v_p.currency, v_p.intro, v_p.terms, v_p.tax_pct) RETURNING id INTO v_id;
    INSERT INTO public.proposal_item (tenant_id, proposal_id, position, kind, title, description, quantity, unit_cents, hours_minutes, rollover, adjust_index,
                                      adjust_every_months, duration_months)
    SELECT v_tenant, v_id, i.position, i.kind, i.title, i.description, i.quantity, i.unit_cents, i.hours_minutes, i.rollover, i.adjust_index,
           i.adjust_every_months, i.duration_months
      FROM public.proposal_item i WHERE i.proposal_id = v_p.id ORDER BY i.position, i.created_at, i.id;
    RETURN v_id;
END $$;

-- ============================================================================================================ contenidos
-- Cambia el estado de una pieza (transiciones válidas). contenidos:manage puede todo; quien la tiene asignada, pasarla a in_progress o
-- internal_review. client_review fija sent_to_client_at; approved fija approved_at y approved_by_name (nombre de quien llama).
-- p_comment (opcional; obligatorio para changes_requested) queda como comentario (changes / approval / comment).
CREATE OR REPLACE FUNCTION public.set_content_status(p_item_id uuid, p_status text, p_comment text DEFAULT NULL) RETURNS public.content_item
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_c public.content_item; v_comment text := nullif(btrim(coalesce(p_comment, '')), '');
    v_approved boolean;
BEGIN
    IF p_status IS NULL OR p_status NOT IN ('idea', 'in_progress', 'internal_review', 'client_review', 'changes_requested', 'approved', 'scheduled', 'published') THEN
        RAISE EXCEPTION 'Estado de contenido inválido.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_c FROM public.content_item WHERE id = p_item_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    -- (content.statusError) sin contenidos:manage, la persona asignada solo la mueve a in_progress o internal_review
    IF NOT private.has_perm('contenidos:manage') AND NOT (v_c.assigned_to = v_me AND p_status IN ('in_progress', 'internal_review')) THEN
        RAISE EXCEPTION 'No tenés permiso para editar este contenido.' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_c FROM public.content_item WHERE id = v_c.id FOR UPDATE;
    IF NOT private.content_can_move(v_c.status, p_status) THEN
        RAISE EXCEPTION 'No se puede pasar de «%» a «%».', private.content_status_label(v_c.status), private.content_status_label(p_status) USING ERRCODE = '23514';
    END IF;
    IF length(v_comment) > 2000 THEN RAISE EXCEPTION 'El comentario puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    IF p_status = 'changes_requested' AND v_comment IS NULL THEN RAISE EXCEPTION 'Contá qué cambios hay que hacer.' USING ERRCODE = '22023'; END IF;
    v_approved := v_c.status IN ('approved', 'scheduled', 'published');
    PERFORM private.rpc(true);
    UPDATE public.content_item
       SET status = p_status,
           sent_to_client_at = CASE WHEN p_status = 'client_review' THEN now() ELSE sent_to_client_at END,
           approved_at = CASE WHEN p_status IN ('approved', 'scheduled', 'published') THEN CASE WHEN v_approved THEN approved_at ELSE now() END END,
           approved_by_name = CASE WHEN p_status IN ('approved', 'scheduled', 'published')
                                   THEN CASE WHEN v_approved THEN approved_by_name ELSE (private.member_row(v_me)).name END END
     WHERE id = v_c.id RETURNING * INTO v_c;
    PERFORM private.rpc(false);
    IF v_comment IS NOT NULL THEN
        INSERT INTO public.content_comment (tenant_id, content_item_id, member_id, author_name, kind, body)
        VALUES (v_tenant, v_c.id, v_me, '-', CASE p_status WHEN 'changes_requested' THEN 'changes' WHEN 'approved' THEN 'approval' ELSE 'comment' END, v_comment);
    END IF;
    RETURN v_c;
END $$;

-- ============================================================================================================ links privados
-- Genera un link (token de la base). proposal → crm:manage (propuesta ya enviada; vence con valid_until si no se indica otra cosa);
-- content → contenidos:manage; portal → clientes:manage (cliente de la agencia, no interno).
CREATE OR REPLACE FUNCTION public.create_share_link(p_kind text, p_client_id uuid, p_proposal_id uuid, p_label text, p_expires_at timestamptz) RETURNS public.share_link
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_p public.proposal; v_link public.share_link; v_label text := nullif(btrim(coalesce(p_label, '')), '');
BEGIN
    IF p_kind IS NULL OR p_kind NOT IN ('proposal', 'content', 'portal') THEN RAISE EXCEPTION 'Tipo de link inválido.' USING ERRCODE = '22023'; END IF;
    IF NOT private.share_perm(p_kind, 'manage') THEN RAISE EXCEPTION 'No tenés permiso para crear este tipo de link.' USING ERRCODE = '42501'; END IF;
    IF length(v_label) > 120 THEN RAISE EXCEPTION 'La etiqueta puede tener hasta 120 caracteres.' USING ERRCODE = '22023'; END IF;
    IF p_expires_at IS NOT NULL AND p_expires_at <= now() THEN RAISE EXCEPTION 'El vencimiento del link tiene que ser futuro.' USING ERRCODE = '22023'; END IF;
    IF p_kind = 'proposal' THEN
        SELECT * INTO v_p FROM public.proposal WHERE id = p_proposal_id AND tenant_id = v_tenant;
        IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
        IF v_p.status = 'draft' THEN RAISE EXCEPTION 'Primero enviá la propuesta.' USING ERRCODE = '23514'; END IF;
        INSERT INTO public.share_link (tenant_id, kind, proposal_id, label, expires_at)
        VALUES (v_tenant, 'proposal', v_p.id, v_label, coalesce(p_expires_at, private.end_of_day(v_tenant, v_p.valid_until)))
        RETURNING * INTO v_link;
    ELSE
        IF p_proposal_id IS NOT NULL THEN RAISE EXCEPTION 'Un link de contenidos o de portal no lleva propuesta.' USING ERRCODE = '22023'; END IF;
        IF p_client_id IS NULL OR NOT private.client_in_tenant(p_client_id, v_tenant) THEN
            RAISE EXCEPTION 'El cliente no existe o no tenés acceso.' USING ERRCODE = 'P0002';
        END IF;
        INSERT INTO public.share_link (tenant_id, kind, client_id, label, expires_at)
        VALUES (v_tenant, p_kind, p_client_id, v_label, p_expires_at)
        RETURNING * INTO v_link;
    END IF;
    RETURN v_link;
END $$;

CREATE OR REPLACE FUNCTION public.revoke_share_link(p_id uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_link public.share_link;
BEGIN
    SELECT * INTO v_link FROM public.share_link WHERE id = p_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'El link no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.share_perm(v_link.kind, 'manage') THEN RAISE EXCEPTION 'No tenés permiso para revocar este link.' USING ERRCODE = '42501'; END IF;
    UPDATE public.share_link SET revoked_at = coalesce(revoked_at, now()) WHERE id = v_link.id;
END $$;

-- ============================================================================================================ permisos
DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.move_deal(uuid, text, double precision, text), public.win_deal(uuid, double precision, boolean), public.send_proposal(uuid), public.accept_proposal(uuid, text, text),
    public.reject_proposal(uuid, text), public.duplicate_proposal(uuid), public.set_content_status(uuid, text, text),
    public.create_share_link(text, uuid, uuid, text, timestamptz), public.revoke_share_link(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.end_of_day(uuid, date), private.client_in_tenant(uuid, uuid), private.content_status_label(text),
    private.content_can_move(text, text) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
