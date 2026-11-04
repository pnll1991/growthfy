-- Growthfy · Versiones de propuesta (docs/DATA-MODEL.md → «Versiones de propuesta»).
--  * proposal.duplicated_from (la propuesta que se duplicó) y proposal.superseded_at (reemplazada por una versión nueva); los fija solo la base.
--  * duplicate_proposal guarda duplicated_from; send_proposal(id, p_supersede_original = false) marca la original (enviada / vista) como reemplazada y
--    revoca sus links, sin cambiar su estado.
--  * portal_get: la propuesta trae `superseded`; portal_act sobre una reemplazada falla. current_alerts: una reemplazada no avisa vencimiento, vista ni cambios.
-- Va última: deja los GRANT de anon sobre portal_get / portal_act.
-- Vuelta atrás: rollback/20261109000100_proposal_versions_drop.sql.

BEGIN;

ALTER TABLE public.proposal ADD COLUMN duplicated_from uuid REFERENCES public.proposal(id) ON DELETE SET NULL, ADD COLUMN superseded_at timestamptz;
CREATE INDEX proposal_duplicated_from_idx ON public.proposal (duplicated_from) WHERE duplicated_from IS NOT NULL;
DROP TRIGGER a_same_tenant ON public.proposal;
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.proposal FOR EACH ROW EXECUTE FUNCTION private.same_tenant('deal_id:deal', 'client_id:client', 'duplicated_from:proposal');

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

DROP FUNCTION IF EXISTS public.send_proposal(uuid);

CREATE OR REPLACE FUNCTION public.send_proposal(p_proposal_id uuid, p_supersede_original boolean DEFAULT false) RETURNS public.share_link
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('crm:manage', 'No tenés permiso para enviar propuestas.');
    v_p public.proposal; v_link public.share_link; v_orig public.proposal; v_today date := private.tenant_today(v_tenant);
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
    -- nueva versión: la original (enviada o vista) queda reemplazada y se desactivan sus links; su estado no cambia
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
     WHERE l.proposal_id = v_p.id AND l.kind = 'proposal' AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now())
     ORDER BY l.created_at DESC LIMIT 1;
    IF NOT FOUND THEN
        INSERT INTO public.share_link (tenant_id, kind, proposal_id, label, expires_at)
        VALUES (v_tenant, 'proposal', v_p.id, left('Propuesta #' || v_p.number || ' · ' || v_p.title, 120), private.end_of_day(v_tenant, v_p.valid_until))
        RETURNING * INTO v_link;
    END IF;
    RETURN v_link;
END $$;

CREATE OR REPLACE FUNCTION public.duplicate_proposal(p_proposal_id uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('crm:manage', 'No tenés permiso para crear propuestas.'); v_p public.proposal; v_id uuid;
BEGIN
    SELECT * INTO v_p FROM public.proposal WHERE id = p_proposal_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    PERFORM private.rpc(true);   -- (duplicated_from lo fija la base, no el navegador)
    INSERT INTO public.proposal (tenant_id, deal_id, client_id, title, currency, intro, terms, tax_pct, duplicated_from, superseded_at, changes_requested_at)
    VALUES (v_tenant, v_p.deal_id, v_p.client_id, v_p.title, v_p.currency, v_p.intro, v_p.terms, v_p.tax_pct, v_p.id, NULL, NULL) RETURNING id INTO v_id;
    PERFORM private.rpc(false);
    INSERT INTO public.proposal_item (tenant_id, proposal_id, position, kind, title, description, quantity, unit_cents, hours_minutes, rollover, adjust_index,
                                      adjust_every_months, duration_months)
    SELECT v_tenant, v_id, i.position, i.kind, i.title, i.description, i.quantity, i.unit_cents, i.hours_minutes, i.rollover, i.adjust_index,
           i.adjust_every_months, i.duration_months
      FROM public.proposal_item i WHERE i.proposal_id = v_p.id ORDER BY i.position, i.created_at, i.id;
    RETURN v_id;
END $$;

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
        IF v_p.superseded_at IS NOT NULL THEN RAISE EXCEPTION 'La propuesta fue reemplazada por una versión nueva: compartí la nueva.' USING ERRCODE = '23514'; END IF;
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

CREATE OR REPLACE FUNCTION private.portal_payload(p_link public.share_link) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := p_link.tenant_id;
    v_today date := private.tenant_today(p_link.tenant_id);
    v_period date := private.period_of(private.tenant_today(p_link.tenant_id));
    v_set public.tenant_settings := private.settings_of(p_link.tenant_id);
    v_out jsonb; v_p public.proposal; v_client jsonb;
BEGIN
    IF p_link.kind = 'proposal' THEN
        v_p := private.proposal_row(p_link.proposal_id);
        -- sin cliente todavía: { id: null, name: company_name del deal o título de la propuesta }
        SELECT jsonb_build_object('id', c.id, 'name', coalesce(c.name, nullif(d.company_name, ''), v_p.title)) INTO v_client
          FROM (SELECT 1) one
          LEFT JOIN public.deal d ON d.id = v_p.deal_id
          LEFT JOIN public.client c ON c.id = coalesce(v_p.client_id, d.client_id);
    ELSE
        v_client := (SELECT jsonb_build_object('id', c.id, 'name', c.name) FROM public.client c WHERE c.id = p_link.client_id);
    END IF;
    v_out := jsonb_build_object('kind', p_link.kind,
        'agency', (SELECT jsonb_build_object('name', t.name, 'logo_url', t.logo_url, 'legal_name', v_set.legal_name, 'cuit', v_set.cuit,
                                 'contact_email', v_set.contact_email, 'contact_phone', v_set.contact_phone, 'contact_whatsapp', v_set.contact_whatsapp,
                                 'website', v_set.website, 'payment_instructions', v_set.payment_instructions, 'payment_link', v_set.payment_link,
                                 'document_footer', v_set.document_footer)
                     FROM public.tenant t WHERE t.id = v_tenant),
        'client', v_client);

    IF p_link.kind = 'proposal' THEN
        v_out := v_out || jsonb_build_object('proposal', jsonb_build_object(
            'id', v_p.id, 'number', v_p.number, 'title', v_p.title,
            'status', CASE WHEN v_p.status IN ('sent', 'viewed') AND v_p.valid_until < v_today THEN 'expired' ELSE v_p.status END, 'currency', v_p.currency, 'valid_until', v_p.valid_until,
            'intro', v_p.intro, 'terms', v_p.terms, 'tax_pct', v_p.tax_pct, 'monthly_cents', v_p.monthly_cents, 'one_off_cents', v_p.one_off_cents,
            'items', (SELECT coalesce(jsonb_agg(jsonb_build_object('kind', i.kind, 'title', i.title, 'description', i.description, 'quantity', i.quantity,
                                 'unit_cents', i.unit_cents, 'amount_cents', i.amount_cents, 'hours_minutes', i.hours_minutes, 'duration_months', i.duration_months,
                                 'rollover', i.rollover, 'adjust_index', i.adjust_index, 'adjust_every_months', i.adjust_every_months)
                                 ORDER BY i.position, i.created_at, i.id), '[]'::jsonb)
                        FROM public.proposal_item i WHERE i.proposal_id = v_p.id),
            'accepted_at', v_p.accepted_at, 'accepted_by_name', v_p.accepted_by_name, 'accepted_by_email', v_p.accepted_by_email,
            'changes_requested_at', v_p.changes_requested_at, 'superseded', v_p.superseded_at IS NOT NULL));
    END IF;

    IF p_link.kind IN ('content', 'portal') THEN
        v_out := v_out || jsonb_build_object('content', (
            SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'title', c.title, 'channel', c.channel, 'format', c.format, 'publish_on', c.publish_on,
                       'publish_time', to_char(c.publish_time, 'HH24:MI'), 'status', c.status, 'copy', c.copy, 'asset_url', c.asset_url,
                       'approved_at', c.approved_at, 'approved_by_name', c.approved_by_name,
                       'comments', (SELECT coalesce(jsonb_agg(jsonb_build_object('author', coalesce(m.name, k.author_name), 'from_agency', k.member_id IS NOT NULL,
                                                                                 'kind', k.kind, 'body', k.body, 'created_at', k.created_at)
                                                     ORDER BY k.created_at, k.id), '[]'::jsonb)
                                      FROM public.content_comment k LEFT JOIN public.member m ON m.id = k.member_id WHERE k.content_item_id = c.id))
                       ORDER BY c.publish_on NULLS LAST, c.publish_time NULLS FIRST, c.created_at, c.id), '[]'::jsonb)
              FROM public.content_item c
             WHERE c.tenant_id = v_tenant AND c.client_id = p_link.client_id AND private.portal_content_visible(c, v_today)));
    END IF;

    IF p_link.kind = 'portal' THEN
        v_out := v_out || jsonb_build_object(
            'projects', (SELECT coalesce(jsonb_agg(z.j ORDER BY z.kind DESC, z.name, z.id), '[]'::jsonb) FROM (
                SELECT p.kind, p.name, p.id,
                       CASE WHEN p.kind = 'retainer' THEN
                           (SELECT jsonb_build_object('id', p.id, 'name', p.name, 'kind', p.kind, 'period', v_period, 'included', r -> 'included', 'used', r -> 'used',
                                                      'available', r -> 'available', 'status', p.status)
                              FROM private.retainer_period(p, v_period, v_today) AS x(r))
                       ELSE jsonb_build_object('id', p.id, 'name', p.name, 'kind', p.kind, 'period', NULL, 'included', coalesce(p.hours_budget_minutes, 0),
                                               'used', (SELECT coalesce(sum(e.minutes), 0) FROM public.time_entry e WHERE e.project_id = p.id),
                                               'available', coalesce(p.hours_budget_minutes, 0), 'status', p.status) END AS j
                  FROM public.project p
                 WHERE p.tenant_id = v_tenant AND p.client_id = p_link.client_id AND p.status = 'active' AND p.archived_at IS NULL
                   AND (p.kind <> 'retainer' OR private.runs_in(p.start_on, p.end_on, v_period))) z),
            'invoices', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'number', i.number, 'fiscal_type', i.fiscal_type, 'fiscal_number', i.fiscal_number,
                                 'issue_date', i.issue_date, 'due_date', i.due_date, 'currency', i.currency, 'total_cents', i.total_cents,
                                 'balance_cents', greatest(0, i.total_cents - i.paid_cents),
                                 'subtotal_cents', i.subtotal_cents, 'tax_pct', i.tax_pct, 'tax_cents', i.tax_cents, 'paid_at', i.paid_at,
                                 'lines', (SELECT coalesce(jsonb_agg(jsonb_build_object('description', l.description, 'quantity', l.quantity, 'unit_cents', l.unit_cents,
                                                                                        'amount_cents', l.amount_cents) ORDER BY l.created_at, l.id), '[]'::jsonb)
                                             FROM public.invoice_line l WHERE l.invoice_id = i.id),
                                 'status', CASE WHEN i.status = 'paid' OR i.total_cents <= i.paid_cents THEN 'paid'
                                                WHEN i.due_date IS NOT NULL AND i.due_date < v_today THEN 'overdue'
                                                WHEN i.paid_cents > 0 THEN 'partial' ELSE 'issued' END)
                                 ORDER BY i.issue_date DESC, i.number DESC), '[]'::jsonb)
                           FROM public.invoice i
                          WHERE i.tenant_id = v_tenant AND i.client_id = p_link.client_id AND i.status IN ('issued', 'paid')
                            AND i.issue_date >= private.add_months(v_period, -6)),
            'kpis', (SELECT coalesce(jsonb_agg(jsonb_build_object('period', k.period, 'channel', k.channel, 'spend_cents', k.spend_cents, 'currency', k.currency,
                             'impressions', k.impressions, 'clicks', k.clicks, 'leads', k.leads, 'conversions', k.conversions, 'revenue_cents', k.revenue_cents)
                             ORDER BY k.period, k.channel), '[]'::jsonb)
                       FROM public.kpi_snapshot k
                      WHERE k.tenant_id = v_tenant AND k.client_id = p_link.client_id AND k.period >= private.add_months(v_period, -6) AND k.period < v_period),
            -- estrategia (solo lectura): contenido + estado; nunca updated_by, notes ni historial. null si no hay o no se comparte.
            'strategy', (SELECT jsonb_build_object('summary', s.summary, 'objectives', s.objectives, 'audience', s.audience, 'value_proposition', s.value_proposition,
                                 'tone_of_voice', s.tone_of_voice, 'visual_style', s.visual_style, 'brand_colors', s.brand_colors, 'typography', s.typography,
                                 'assets', s.assets, 'dos', s.dos, 'donts', s.donts, 'content_pillars', s.content_pillars, 'channels', s.channels,
                                 'competitors', s.competitors, 'hashtags', s.hashtags, 'status', s.status, 'approved_at', s.approved_at,
                                 'version', s.version, 'updated_at', s.updated_at)
                           FROM public.client_strategy s
                          WHERE s.tenant_id = v_tenant AND s.client_id = p_link.client_id AND s.share_in_portal));
    END IF;
    RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION public.portal_get(p_token text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_l public.share_link := private.portal_link(p_token); v_today date;
BEGIN
    UPDATE public.share_link SET view_count = view_count + 1, last_viewed_at = now() WHERE id = v_l.id RETURNING * INTO v_l;
    IF v_l.kind = 'proposal' THEN
        v_today := private.tenant_today(v_l.tenant_id);
        UPDATE public.proposal
           SET status = CASE WHEN valid_until < v_today THEN 'expired' ELSE 'viewed' END,
               viewed_at = CASE WHEN valid_until < v_today THEN viewed_at ELSE coalesce(viewed_at, now()) END
         WHERE id = v_l.proposal_id AND superseded_at IS NULL AND status IN ('sent', 'viewed') AND (status = 'sent' OR valid_until < v_today);
    END IF;
    RETURN private.portal_payload(v_l);
END $$;

CREATE OR REPLACE FUNCTION public.portal_act(p_token text, p_action text, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_l public.share_link := private.portal_link(p_token);
    v_today date := private.tenant_today(v_l.tenant_id);
    v_p jsonb := CASE WHEN jsonb_typeof(p_payload) = 'object' AND octet_length(p_payload::text) <= 8000 THEN p_payload ELSE '{}'::jsonb END;
    v_name text := btrim(coalesce(v_p ->> 'name', ''));
    v_email text := lower(btrim(coalesce(v_p ->> 'email', '')));
    v_comment text := btrim(coalesce(v_p ->> 'comment', ''));
    v_reason text := btrim(coalesce(v_p ->> 'reason', ''));
    v_item_txt text := btrim(coalesce(v_p ->> 'item_id', ''));
    v_c public.content_item; v_pr public.proposal; v_st text; v_s public.client_strategy;
BEGIN
    -- límite: 30 acciones por hora por link (la fila del link serializa a dos acciones simultáneas)
    PERFORM 1 FROM public.share_link WHERE id = v_l.id FOR UPDATE;
    DELETE FROM private.portal_action WHERE link_id = v_l.id AND at < clock_timestamp() - interval '1 hour';
    IF (SELECT count(*) FROM private.portal_action a WHERE a.link_id = v_l.id AND a.at >= clock_timestamp() - interval '1 hour') >= 30 THEN
        RAISE EXCEPTION 'Hiciste muchas acciones seguidas. Esperá un rato y volvé a intentar.' USING ERRCODE = '54000';
    END IF;

    -- payload (model.validateAction)
    IF p_action IS NULL OR p_action NOT IN ('proposal_accept', 'proposal_reject', 'content_approve', 'content_changes', 'content_comment',
                                            'strategy_approve', 'strategy_comment', 'proposal_changes') THEN
        RAISE EXCEPTION 'Esa acción no existe.' USING ERRCODE = '22023';
    END IF;
    IF (p_action LIKE 'proposal_%') <> (v_l.kind = 'proposal') OR (p_action LIKE 'strategy_%' AND v_l.kind <> 'portal') THEN
        RAISE EXCEPTION 'Esta acción no está disponible en este link.' USING ERRCODE = '22023';
    END IF;
    IF p_action NOT IN ('proposal_reject', 'proposal_changes') AND v_name = '' THEN RAISE EXCEPTION 'Escribí tu nombre.' USING ERRCODE = '22023'; END IF;
    IF length(v_name) > 120 THEN RAISE EXCEPTION 'El nombre puede tener hasta 120 caracteres.' USING ERRCODE = '22023'; END IF;
    IF p_action = 'proposal_accept' AND (v_email = '' OR length(v_email) > 200 OR v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$') THEN
        RAISE EXCEPTION 'Revisá el email: tiene que ser como nombre@empresa.com.' USING ERRCODE = '22023';
    END IF;
    IF p_action = 'proposal_changes' THEN
        IF length(v_comment) < 3 THEN RAISE EXCEPTION 'Contanos qué cambiarías (al menos 3 letras).' USING ERRCODE = '22023'; END IF;
        IF length(v_comment) > 2000 THEN RAISE EXCEPTION 'El comentario puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    END IF;
    IF p_action = 'proposal_reject' AND length(v_reason) > 2000 THEN RAISE EXCEPTION 'El motivo puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    IF p_action LIKE 'content_%' THEN
        IF v_item_txt = '' THEN RAISE EXCEPTION 'Falta la pieza.' USING ERRCODE = '22023'; END IF;
        IF p_action <> 'content_approve' AND v_comment = '' THEN
            RAISE EXCEPTION '%', CASE WHEN p_action = 'content_changes' THEN 'Contanos qué cambiarías.' ELSE 'Escribí tu comentario.' END USING ERRCODE = '22023';
        END IF;
        IF length(v_comment) > 2000 THEN RAISE EXCEPTION 'El comentario puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    END IF;
    IF p_action = 'strategy_comment' THEN
        IF v_comment = '' THEN RAISE EXCEPTION 'Escribí tu comentario.' USING ERRCODE = '22023'; END IF;
        IF length(v_comment) > 2000 THEN RAISE EXCEPTION 'El comentario puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    END IF;
    INSERT INTO private.portal_action (link_id, action) VALUES (v_l.id, p_action);

    IF p_action LIKE 'strategy_%' THEN
        SELECT * INTO v_s FROM public.client_strategy s WHERE s.tenant_id = v_l.tenant_id AND s.client_id = v_l.client_id AND s.share_in_portal FOR UPDATE;
        IF v_s.id IS NULL THEN RAISE EXCEPTION 'No encontramos la estrategia. Recargá la página.' USING ERRCODE = 'P0002'; END IF;
        IF p_action = 'strategy_approve' THEN
            IF v_s.status <> 'in_review' THEN RAISE EXCEPTION 'La estrategia no está esperando tu aprobación.' USING ERRCODE = '23514'; END IF;
            UPDATE public.client_strategy SET status = 'approved', approved_at = now(), approved_by_name = v_name WHERE id = v_s.id;
        ELSE
            INSERT INTO public.activity (tenant_id, client_id, author_id, kind, body)
            VALUES (v_l.tenant_id, v_l.client_id, NULL, 'note', 'Comentario de ' || v_name || ' sobre la estrategia: ' || v_comment);
        END IF;
        RETURN private.portal_payload((SELECT l FROM public.share_link l WHERE l.id = v_l.id));
    END IF;

    IF p_action LIKE 'proposal_%' THEN
        -- (model.proposalActionError)
        SELECT * INTO v_pr FROM public.proposal WHERE id = v_l.proposal_id FOR UPDATE;
        IF v_pr.superseded_at IS NOT NULL THEN RAISE EXCEPTION 'Esta propuesta fue reemplazada: pedile el link nuevo a la agencia.' USING ERRCODE = '23514'; END IF;
        v_st := CASE WHEN v_pr.status IN ('sent', 'viewed') AND v_pr.valid_until < v_today THEN 'expired' ELSE v_pr.status END;
        IF v_st = 'accepted' THEN RAISE EXCEPTION 'Esta propuesta ya fue aceptada.' USING ERRCODE = '23514'; END IF;
        IF v_st = 'rejected' THEN RAISE EXCEPTION 'Esta propuesta ya fue respondida.' USING ERRCODE = '23514'; END IF;
        IF v_st = 'expired' THEN RAISE EXCEPTION 'Esta propuesta venció: pedile a la agencia una nueva.' USING ERRCODE = '23514'; END IF;
        IF v_st NOT IN ('sent', 'viewed') THEN RAISE EXCEPTION 'Esta propuesta todavía no está lista.' USING ERRCODE = '23514'; END IF;
        IF p_action = 'proposal_accept' THEN
            PERFORM private.convert_proposal(v_l.tenant_id, v_l.proposal_id, v_name, v_email);
        ELSIF p_action = 'proposal_changes' THEN
            -- pide cambios sin rechazar: queda vista, con la marca, y una nota en la oportunidad
            UPDATE public.proposal SET status = 'viewed', viewed_at = coalesce(viewed_at, now()), changes_requested_at = now() WHERE id = v_pr.id;
            IF v_pr.deal_id IS NOT NULL THEN
                INSERT INTO public.activity (tenant_id, deal_id, author_id, kind, body)
                VALUES (v_l.tenant_id, v_pr.deal_id, NULL, 'note', 'Pidió cambios en la propuesta #' || v_pr.number || ': ' || v_comment);
            END IF;
        ELSE
            PERFORM private.reject_proposal(v_l.tenant_id, v_l.proposal_id, nullif(v_reason, ''), false);
        END IF;
    ELSE
        IF v_item_txt ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            SELECT * INTO v_c FROM public.content_item c
             WHERE c.id = v_item_txt::uuid AND c.tenant_id = v_l.tenant_id AND c.client_id = v_l.client_id FOR UPDATE;
        END IF;
        IF v_c.id IS NULL OR NOT private.portal_content_visible(v_c, v_today) THEN
            RAISE EXCEPTION 'No encontramos esa pieza. Recargá la página.' USING ERRCODE = 'P0002';
        END IF;
        IF p_action <> 'content_comment' AND v_c.status <> 'client_review' THEN
            RAISE EXCEPTION 'Esta pieza ya no está esperando tu revisión.' USING ERRCODE = '23514';
        END IF;
        IF p_action = 'content_approve' THEN
            UPDATE public.content_item SET status = 'approved', approved_at = now(), approved_by_name = v_name WHERE id = v_c.id;
        ELSIF p_action = 'content_changes' THEN
            UPDATE public.content_item SET status = 'changes_requested', approved_at = NULL, approved_by_name = NULL WHERE id = v_c.id;
        END IF;
        INSERT INTO public.content_comment (tenant_id, content_item_id, member_id, author_name, kind, body)
        VALUES (v_l.tenant_id, v_c.id, NULL, v_name,
                CASE p_action WHEN 'content_approve' THEN 'approval' WHEN 'content_changes' THEN 'changes' ELSE 'comment' END, nullif(v_comment, ''));
    END IF;
    RETURN private.portal_payload((SELECT l FROM public.share_link l WHERE l.id = v_l.id));
END $$;

CREATE OR REPLACE FUNCTION public.current_alerts() RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_perms text[] := private.my_perms();
    v_set public.tenant_settings := private.settings_of(v_tenant);
    v_cfg jsonb := '{"burn_warn_pct":80,"burn_crit_pct":100,"invoice_overdue_grace_days":0,"timesheet_missing_days":2,"contract_notice_days":30,"adjust_notice_days":15}'::jsonb
                   || coalesce(v_set.alert_config, '{}'::jsonb);
    v_warn numeric := (v_cfg ->> 'burn_warn_pct')::numeric;
    v_crit numeric := (v_cfg ->> 'burn_crit_pct')::numeric;
    v_today date := private.tenant_today(v_tenant);
    v_period date := private.period_of(private.tenant_today(v_tenant));
    v_prev date := private.add_months(private.period_of(private.tenant_today(v_tenant)), -1);
    v_out jsonb[] := '{}';
    p record; r jsonb; v_detail text; v_days int; v_used bigint; v_budget bigint; v_burn float8; v_pace text; v_burn_txt text;
    inv record; tk record; cl record; v_m public.member; v_wdays date[] := '{}'; v_d date; v_n int; v_logged bigint; v_pending int; v_since int;
    dl record; pa record; pr record; ci record; ov record; v_week date;
BEGIN
    -- proyectos activos, no archivados, no internos
    FOR p IN SELECT x AS prj, x.id, x.name, x.kind, x.owner_id, x.start_on, x.end_on, x.hours_budget_minutes, x.adjust_index, x.next_adjust_on,
                    c.name AS cname, (x.owner_id = v_me OR 'proyectos:manage' = ANY (v_perms)) AS audience
               FROM public.project x JOIN public.client c ON c.id = x.client_id
              WHERE x.tenant_id = v_tenant AND x.archived_at IS NULL AND NOT c.is_internal AND x.status = 'active'
              ORDER BY x.created_at, x.id LOOP
        IF p.kind = 'retainer' AND private.runs_in(p.start_on, p.end_on, v_period) AND p.audience THEN
            r := private.retainer_period(p.prj, v_period, v_today, v_warn, v_crit);
            v_burn_txt := CASE WHEN r -> 'burn_pct' = 'null'::jsonb THEN 'Infinity' ELSE private.js_round((r ->> 'burn_pct')::float8)::text END;
            v_detail := p.cname || ' · ' || private.fmt_duration((r ->> 'used')::numeric) || ' de ' || private.fmt_duration((r ->> 'available')::numeric)
                        || ' h (' || v_burn_txt || ' %) con el ' || private.js_round((r ->> 'elapsed_pct')::float8) || ' % del mes';
            IF r ->> 'pace' = 'over' THEN
                v_out := v_out || jsonb_build_object('event_key', 'burn_over:' || p.id || ':' || v_period, 'rule', 'burn_over', 'severity', 'critical',
                    'title', '«' || p.name || '» superó las horas del mes', 'detail', v_detail, 'entity_type', 'project', 'entity_id', p.id);
            ELSIF r ->> 'pace' = 'warn' THEN
                v_out := v_out || jsonb_build_object('event_key', 'burn_warn:' || p.id || ':' || v_period, 'rule', 'burn_warn', 'severity', 'warning',
                    'title', '«' || p.name || '» consume horas más rápido de lo previsto', 'detail', v_detail, 'entity_type', 'project', 'entity_id', p.id);
            END IF;
        END IF;
        IF p.kind = 'one_off' AND coalesce(p.hours_budget_minutes, 0) > 0 AND p.audience THEN
            SELECT coalesce(sum(e.minutes), 0) INTO v_used FROM public.time_entry e WHERE e.project_id = p.id;
            v_budget := p.hours_budget_minutes;
            v_burn := v_used::float8 / v_budget * 100;
            v_pace := CASE WHEN v_burn >= v_crit THEN 'over' WHEN v_burn >= v_warn THEN 'warn' ELSE 'ok' END;
            IF v_pace <> 'ok' THEN
                v_out := v_out || jsonb_build_object('event_key', 'budget_over:' || p.id, 'rule', 'budget_over',
                    'severity', CASE WHEN v_pace = 'over' THEN 'critical' ELSE 'warning' END,
                    'title', CASE WHEN v_pace = 'over' THEN '«' || p.name || '» pasó el presupuesto de horas' ELSE '«' || p.name || '» está cerca del presupuesto de horas' END,
                    'detail', p.cname || ' · ' || private.fmt_duration(v_used) || ' de ' || private.fmt_duration(v_budget) || ' h (' || private.js_round(v_burn) || ' %)',
                    'entity_type', 'project', 'entity_id', p.id);
            END IF;
        END IF;
        IF p.kind = 'retainer' AND p.end_on IS NOT NULL AND p.audience THEN
            v_days := p.end_on - v_today;
            IF v_days >= 0 AND v_days <= (v_cfg ->> 'contract_notice_days')::int THEN
                v_out := v_out || jsonb_build_object('event_key', 'contract_ending:' || p.id, 'rule', 'contract_ending', 'severity', 'warning',
                    'title', 'El contrato de «' || p.name || '» vence en ' || private.days_word(v_days),
                    'detail', p.cname || ' · hay que renovarlo o cerrarlo', 'entity_type', 'project', 'entity_id', p.id);
            END IF;
        END IF;
        IF p.kind = 'retainer' AND p.adjust_index <> 'none' AND p.next_adjust_on IS NOT NULL AND p.audience
           AND NOT EXISTS (SELECT 1 FROM public.project_fee pf WHERE pf.project_id = p.id AND pf.effective_on >= private.period_of(p.next_adjust_on)) THEN   -- (el ajuste de ese mes ya se aplicó)
            v_days := p.next_adjust_on - v_today;
            IF v_days <= (v_cfg ->> 'adjust_notice_days')::int THEN
                v_out := v_out || jsonb_build_object('event_key', 'fee_adjust_due:' || p.id || ':' || p.next_adjust_on, 'rule', 'fee_adjust_due', 'severity', 'warning',
                    'title', CASE WHEN v_days < 0 THEN 'El ajuste del fee de «' || p.name || '» está atrasado' ELSE 'Toca ajustar el fee de «' || p.name || '»' END,
                    'detail', p.cname || ' · ' || CASE WHEN v_days < 0 THEN 'debía aplicarse hace ' || -v_days || ' días' WHEN v_days = 0 THEN 'hoy' ELSE 'en ' || v_days || ' días' END,
                    'entity_type', 'project', 'entity_id', p.id);
            END IF;
        END IF;
        -- mes anterior sin factura del fee
        IF p.kind = 'retainer' AND 'facturacion:manage' = ANY (v_perms) AND private.runs_in(p.start_on, p.end_on, v_prev)
           AND private.period_of(p.start_on) <= v_prev AND private.billed_invoice(p.id, v_prev) IS NULL THEN
            v_out := v_out || jsonb_build_object('event_key', 'period_unbilled:' || p.id || ':' || v_prev, 'rule', 'period_unbilled', 'severity', 'warning',
                'title', 'Falta facturar el fee de ' || private.month_name(v_prev) || ' de «' || p.name || '»', 'detail', p.cname,
                'entity_type', 'project', 'entity_id', p.id);
        END IF;
    END LOOP;

    -- facturas vencidas (emitidas, con saldo, due_date + gracia < hoy)
    IF 'facturacion:view' = ANY (v_perms) THEN
        FOR inv IN SELECT i.id, i.number, i.currency, i.due_date, i.total_cents - i.paid_cents AS bal, c.name AS cname
                     FROM public.invoice i LEFT JOIN public.client c ON c.id = i.client_id
                    WHERE i.tenant_id = v_tenant AND i.status = 'issued' AND i.total_cents > i.paid_cents AND i.due_date IS NOT NULL
                      AND i.due_date + (v_cfg ->> 'invoice_overdue_grace_days')::int < v_today
                    ORDER BY i.created_at, i.id LOOP
            v_days := CASE WHEN inv.due_date < v_today THEN v_today - inv.due_date ELSE 0 END;
            v_out := v_out || jsonb_build_object('event_key', 'invoice_overdue:' || inv.id, 'rule', 'invoice_overdue',
                'severity', CASE WHEN v_days > 30 THEN 'critical' ELSE 'warning' END,
                'title', regexp_replace('Factura ' || coalesce(inv.number::text, '') || ' de ' || coalesce(inv.cname, '') || ' vencida hace ' || private.days_word(v_days), '\s+', ' ', 'g'),
                'detail', 'Saldo ' || private.fmt_money_ar(inv.bal) || ' ' || inv.currency, 'entity_type', 'invoice', 'entity_id', inv.id);
        END LOOP;
    END IF;

    -- tareas vencidas de quien llama
    FOR tk IN SELECT x.id, x.title, x.end_date FROM public.task x
               WHERE x.tenant_id = v_tenant AND x.status <> 'done' AND x.assigned_to = v_me AND x.end_date IS NOT NULL AND x.end_date < v_today
               ORDER BY x.created_at, x.id LOOP
        v_out := v_out || jsonb_build_object('event_key', 'task_overdue:' || tk.id, 'rule', 'task_overdue', 'severity', 'info',
            'title', 'Tarea vencida: ' || tk.title, 'detail', 'Venció hace ' || private.days_word(v_today - tk.end_date), 'entity_type', 'task', 'entity_id', tk.id);
    END LOOP;

    -- horas sin cargar: < 50 % de la capacidad en los últimos N días hábiles (sin contar hoy)
    v_m := private.member_row(v_me);
    v_n := (v_cfg ->> 'timesheet_missing_days')::int;
    IF v_m.active AND v_m.auth_user_id IS NOT NULL AND v_m.weekly_capacity_minutes > 0 AND v_n > 0 THEN
        v_d := v_today - 1;
        WHILE coalesce(array_length(v_wdays, 1), 0) < v_n LOOP
            IF extract(isodow FROM v_d) < 6 THEN v_wdays := v_wdays || v_d; END IF;
            v_d := v_d - 1;
        END LOOP;
        SELECT coalesce(sum(e.minutes), 0) INTO v_logged FROM public.time_entry e WHERE e.member_id = v_me AND e.date = ANY (v_wdays);
        IF v_logged < (v_m.weekly_capacity_minutes::numeric / 5) * v_n * 0.5 THEN
            v_out := v_out || jsonb_build_object('event_key', 'timesheet_missing:' || v_me || ':' || v_wdays[1], 'rule', 'timesheet_missing', 'severity', 'info',
                'title', 'Te faltan cargar horas', 'detail', 'Cargaste ' || private.fmt_duration(v_logged) || ' h en los últimos ' || v_n || ' días hábiles',
                'entity_type', 'time', 'entity_id', v_me);
        END IF;
    END IF;

    -- onboarding demorado (> 14 días con pasos pendientes): responsable del cliente o clientes:manage
    FOR cl IN SELECT c.id, c.name, c.started_on, c.created_at FROM public.client c
               WHERE c.tenant_id = v_tenant AND c.status = 'onboarding' AND NOT c.is_internal AND (c.owner_id = v_me OR 'clientes:manage' = ANY (v_perms))
               ORDER BY c.created_at, c.id LOOP
        v_since := v_today - coalesce(cl.started_on, (cl.created_at AT TIME ZONE 'UTC')::date);
        SELECT count(*) INTO v_pending FROM public.onboarding_item o WHERE o.client_id = cl.id AND o.done_at IS NULL;
        IF v_since > 14 AND v_pending > 0 THEN
            v_out := v_out || jsonb_build_object('event_key', 'onboarding_stuck:' || cl.id, 'rule', 'onboarding_stuck', 'severity', 'warning',
                'title', 'Onboarding de ' || cl.name || ' demorado',
                'detail', v_since || ' días y ' || v_pending || CASE WHEN v_pending = 1 THEN ' paso pendiente' ELSE ' pasos pendientes' END,
                'entity_type', 'client', 'entity_id', cl.id);
        END IF;
    END LOOP;

    -- ---------------------------------------------------------------- Fase 2: comercial
    IF 'crm:view' = ANY (v_perms) THEN
        FOR dl IN SELECT x.id, x.title, x.owner_id, x.expected_close_on, x.last_activity_at, x.created_at,
                         coalesce(nullif(x.company_name, ''), (SELECT c.name FROM public.client c WHERE c.id = x.client_id), '') AS who
                    FROM public.deal x
                   WHERE x.tenant_id = v_tenant AND x.archived_at IS NULL AND x.stage NOT IN ('won', 'lost')
                     AND (CASE WHEN x.owner_id IS NOT NULL THEN x.owner_id = v_me ELSE 'crm:manage' = ANY (v_perms) END)
                   ORDER BY x.created_at, x.id LOOP
            v_days := v_today - (coalesce(dl.last_activity_at, dl.created_at) AT TIME ZONE 'UTC')::date;
            IF v_days > 14 THEN
                v_out := v_out || jsonb_build_object('event_key', 'deal_stale:' || dl.id, 'rule', 'deal_stale', 'severity', 'info',
                    'title', 'Sin seguimiento: ' || dl.title, 'detail', dl.who || ' · ' || v_days || ' días sin actividad', 'entity_type', 'deal', 'entity_id', dl.id);
            END IF;
            IF dl.expected_close_on IS NOT NULL AND dl.expected_close_on < v_today THEN
                v_out := v_out || jsonb_build_object('event_key', 'deal_close_overdue:' || dl.id, 'rule', 'deal_close_overdue', 'severity', 'warning',
                    'title', 'Pasó la fecha de cierre de «' || dl.title || '»', 'detail', dl.who || ' · era el ' || to_char(dl.expected_close_on, 'DD/MM/YYYY'),
                    'entity_type', 'deal', 'entity_id', dl.id);
            END IF;
        END LOOP;
        -- el cliente respondió desde el portal (aceptó o pidió cambios): la agencia se entera acá
        FOR pa IN SELECT x.id, x.number, x.status, x.accepted_at, x.accepted_by_name, x.converted_at, x.changes_requested_at, x.superseded_at,
                         coalesce(nullif(d.company_name, ''), (SELECT c.name FROM public.client c WHERE c.id = x.client_id), '') AS who
                    FROM public.proposal x LEFT JOIN public.deal d ON d.id = x.deal_id
                   WHERE x.tenant_id = v_tenant AND ((d.id IS NOT NULL AND d.owner_id = v_me) OR 'crm:manage' = ANY (v_perms))
                   ORDER BY x.created_at, x.id LOOP
            IF pa.status = 'accepted' AND pa.accepted_at IS NOT NULL AND v_today - (pa.accepted_at AT TIME ZONE 'UTC')::date <= 7 THEN
                v_out := v_out || jsonb_build_object('event_key', 'proposal_accepted:' || pa.id, 'rule', 'proposal_accepted', 'severity', 'info',
                    'title', coalesce(nullif(pa.who, ''), nullif(pa.accepted_by_name, ''), 'Un cliente') || ' aceptó la propuesta #' || pa.number,
                    'detail', 'Aceptada por ' || coalesce(nullif(pa.accepted_by_name, ''), 'el cliente')
                              || CASE WHEN pa.converted_at IS NOT NULL THEN ' · ya se crearon el cliente y los proyectos' ELSE '' END,
                    'entity_type', 'proposal', 'entity_id', pa.id);
            END IF;
            IF pa.status IN ('sent', 'viewed') AND pa.changes_requested_at IS NOT NULL AND pa.superseded_at IS NULL THEN
                v_out := v_out || jsonb_build_object('event_key', 'proposal_changes:' || pa.id, 'rule', 'proposal_changes', 'severity', 'warning',
                    'title', coalesce(nullif(pa.who, ''), 'El cliente') || ' pidió cambios en la propuesta #' || pa.number,
                    'detail', 'Leé el comentario en la oportunidad y mandale una versión nueva', 'entity_type', 'proposal', 'entity_id', pa.id);
            END IF;
        END LOOP;
        FOR pr IN SELECT x.id, x.number, x.title, x.status, x.valid_until, x.viewed_at,
                         coalesce(nullif(d.company_name, ''), (SELECT c.name FROM public.client c WHERE c.id = x.client_id), '') AS who
                    FROM public.proposal x LEFT JOIN public.deal d ON d.id = x.deal_id
                   WHERE x.tenant_id = v_tenant AND x.status IN ('sent', 'viewed') AND x.superseded_at IS NULL
                     AND ((d.id IS NOT NULL AND d.owner_id = v_me) OR 'crm:manage' = ANY (v_perms))
                   ORDER BY x.created_at, x.id LOOP
            IF pr.valid_until IS NOT NULL THEN
                v_days := pr.valid_until - v_today;
                IF v_days <= 3 THEN
                    v_out := v_out || jsonb_build_object('event_key', 'proposal_expiring:' || pr.id, 'rule', 'proposal_expiring', 'severity', 'warning',
                        'title', CASE WHEN v_days < 0 THEN 'Venció la propuesta #' || pr.number || ': ' || pr.title
                                      ELSE 'La propuesta #' || pr.number || ' vence ' || CASE WHEN v_days = 0 THEN 'hoy' ELSE 'en ' || private.days_word(v_days) END END,
                        'detail', pr.who, 'entity_type', 'proposal', 'entity_id', pr.id);
                END IF;
            END IF;
            IF pr.status = 'viewed' AND pr.viewed_at IS NOT NULL THEN
                v_days := v_today - (pr.viewed_at AT TIME ZONE 'UTC')::date;
                IF v_days > 3 THEN
                    v_out := v_out || jsonb_build_object('event_key', 'proposal_viewed:' || pr.id, 'rule', 'proposal_viewed', 'severity', 'info',
                        'title', coalesce(nullif(pr.who, ''), 'El cliente') || ' vio la propuesta #' || pr.number || ' y no respondió',
                        'detail', 'La abrió hace ' || v_days || ' días: buen momento para llamar', 'entity_type', 'proposal', 'entity_id', pr.id);
                END IF;
            END IF;
        END LOOP;
    END IF;

    -- ---------------------------------------------------------------- Fase 2: contenidos
    IF 'contenidos:view' = ANY (v_perms) THEN
        FOR ci IN SELECT x.id, x.title, x.status, x.publish_on, x.assigned_to, x.sent_to_client_at, coalesce(c.name, '') AS cname,
                         (x.assigned_to = v_me OR c.owner_id = v_me OR (x.assigned_to IS NULL AND 'contenidos:manage' = ANY (v_perms))) AS audience
                    FROM public.content_item x LEFT JOIN public.client c ON c.id = x.client_id
                   WHERE x.tenant_id = v_tenant
                   ORDER BY x.created_at, x.id LOOP
            IF ci.status = 'client_review' AND ci.audience AND ci.sent_to_client_at IS NOT NULL THEN
                v_days := private.workdays((ci.sent_to_client_at AT TIME ZONE 'UTC')::date + 1, v_today);
                IF v_days > 3 THEN
                    v_out := v_out || jsonb_build_object('event_key', 'content_waiting_client:' || ci.id, 'rule', 'content_waiting_client', 'severity', 'warning',
                        'title', ci.cname || ' no respondió «' || ci.title || '»', 'detail', 'Esperando aprobación hace ' || v_days || ' días hábiles',
                        'entity_type', 'content', 'entity_id', ci.id);
                END IF;
            END IF;
            IF ci.status = 'changes_requested' AND ci.assigned_to = v_me THEN
                v_out := v_out || jsonb_build_object('event_key', 'content_changes:' || ci.id, 'rule', 'content_changes', 'severity', 'warning',
                    'title', ci.cname || ' pidió cambios en «' || ci.title || '»', 'detail', 'Revisá los comentarios y volvé a enviarla',
                    'entity_type', 'content', 'entity_id', ci.id);
            END IF;
            IF ci.publish_on IS NOT NULL AND ci.audience AND ci.status NOT IN ('approved', 'scheduled', 'published') THEN
                v_days := ci.publish_on - v_today;
                IF v_days <= 2 THEN
                    v_out := v_out || jsonb_build_object('event_key', 'content_due:' || ci.id, 'rule', 'content_due', 'severity', 'critical',
                        'title', CASE WHEN v_days < 0 THEN '«' || ci.title || '» se tenía que publicar hace ' || private.days_word(-v_days)
                                      ELSE '«' || ci.title || '» se publica ' || CASE v_days WHEN 0 THEN 'hoy' WHEN 1 THEN 'mañana' ELSE 'en 2 días' END || ' y no está aprobada' END,
                        'detail', ci.cname || ' · ' || CASE WHEN ci.status = 'client_review' THEN 'esperando al cliente' ELSE 'todavía en producción' END,
                        'entity_type', 'content', 'entity_id', ci.id);
                END IF;
            END IF;
        END LOOP;
    END IF;

    -- ---------------------------------------------------------------- Fase 2: capacidad (semana actual y la próxima)
    IF EXISTS (SELECT 1 FROM public.allocation a WHERE a.tenant_id = v_tenant) THEN
        v_week := v_today - (extract(isodow FROM v_today)::int - 1);
        FOR ov IN SELECT m.id, m.name, w.week, m.weekly_capacity_minutes AS capacity,
                         coalesce((SELECT sum(a.minutes) FROM public.allocation a WHERE a.member_id = m.id AND a.week_start = w.week), 0) AS planned
                    FROM public.member m CROSS JOIN LATERAL (VALUES (v_week, 0), (v_week + 7, 1)) AS w(week, ord)
                   WHERE m.tenant_id = v_tenant AND m.active AND m.auth_user_id IS NOT NULL AND ('capacidad:manage' = ANY (v_perms) OR m.id = v_me)
                   ORDER BY m.created_at, m.name, m.id, w.ord LOOP
            IF ov.planned > ov.capacity THEN
                v_out := v_out || jsonb_build_object('event_key', 'overallocated:' || ov.id || ':' || ov.week, 'rule', 'overallocated', 'severity', 'warning',
                    'title', CASE WHEN ov.id = v_me THEN 'Tenés más horas planificadas que tu capacidad' ELSE ov.name || ' tiene más horas planificadas que su capacidad' END,
                    'detail', 'Semana del ' || to_char(ov.week, 'DD/MM') || ': ' || private.fmt_duration(ov.planned) || ' de ' || private.fmt_duration(ov.capacity) || ' h',
                    'entity_type', 'capacity', 'entity_id', ov.id);
            END IF;
        END LOOP;
    END IF;

    RETURN QUERY
        SELECT a.j || jsonb_build_object('created_at', v_today, 'read_at', s.read_at, 'snoozed_until', s.snoozed_until)
          FROM unnest(v_out) WITH ORDINALITY AS a(j, ord)
          LEFT JOIN public.alert_state s ON s.member_id = v_me AND s.event_key = a.j ->> 'event_key'
         ORDER BY CASE a.j ->> 'severity' WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, a.ord;
END $$;

DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f'
                AND NOT (n.nspname = 'public' AND p.proname IN ('portal_get', 'portal_act')) LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.send_proposal(uuid, boolean), public.duplicate_proposal(uuid), public.create_share_link(text, uuid, uuid, text, timestamptz),
    public.current_alerts() TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
-- Va última: deja los GRANT de anon sobre el portal.
REVOKE ALL ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) TO anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
