-- Growthfy · Fase 2, portal del cliente (docs/DATA-MODEL.md → «Seguridad del portal» y «Portal: forma de portal_get»).
-- portal_get(p_token) y portal_act(p_token, p_action, p_payload) son LAS ÚNICAS funciones con EXECUTE para `anon`.
--
--  * SECURITY DEFINER con search_path vacío: la persona del link no tiene sesión; todo lo que leen y escriben sale del link.
--  * El link se busca por token exacto (índice único). Desconocido, revocado, vencido o con el cliente archivado → el mismo error genérico
--    («Este link no existe o ya no está disponible.»): no se puede distinguir un token que existió de uno inventado.
--  * portal_get suma view_count / last_viewed_at (y marca la propuesta como vista, o vencida si pasó valid_until).
--  * portal_act: 30 acciones por hora por link (private.portal_action), payload validado (objeto, ≤ 8 KB, nombre ≤ 120, comentario ≤ 2000)
--    y solo toca la propuesta del link o piezas del cliente del link.
--  * Nunca devuelven costos, tarifas, márgenes, horas por persona, notas internas ni datos de otros clientes: cada campo está elegido a mano.
--  * Misma forma, mismas reglas y mismos textos que la demo (js/portal/model.js → buildPortal / validateAction, js/portal/demo.js).
-- Vuelta atrás: rollback/20261105000600_portal_drop.sql.

BEGIN;

CREATE OR REPLACE FUNCTION private.portal_link(p_token text) RETURNS public.share_link
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_l public.share_link;
BEGIN
    IF p_token IS NOT NULL AND length(p_token) BETWEEN 32 AND 100 AND p_token ~ '^[A-Za-z0-9_-]+$' THEN
        SELECT * INTO v_l FROM public.share_link l WHERE l.token = p_token;
    END IF;
    IF v_l.id IS NULL OR v_l.revoked_at IS NOT NULL OR (v_l.expires_at IS NOT NULL AND v_l.expires_at <= now())
       OR (v_l.kind <> 'proposal' AND NOT EXISTS (SELECT 1 FROM public.client c WHERE c.id = v_l.client_id AND c.archived_at IS NULL AND NOT c.is_internal))
       OR (v_l.kind = 'proposal' AND NOT EXISTS (SELECT 1 FROM public.proposal p WHERE p.id = v_l.proposal_id)) THEN
        RAISE EXCEPTION 'Este link no existe o ya no está disponible.' USING ERRCODE = 'P0002';
    END IF;
    RETURN v_l;
END $$;

-- ¿La pieza se muestra en el portal? (esperando al cliente o con cambios pedidos; aprobadas / programadas / publicadas de −30 a +60 días)
CREATE OR REPLACE FUNCTION private.portal_content_visible(c public.content_item, p_today date) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT c.status IN ('client_review', 'changes_requested')
        OR (c.status IN ('approved', 'scheduled', 'published') AND c.publish_on BETWEEN p_today - 30 AND p_today + 60)
$$;

-- Lo que ve el cliente (forma exacta del contrato). Cada campo está elegido: nada de costos, tarifas, márgenes ni personas.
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
        'agency', (SELECT jsonb_build_object('name', t.name, 'logo_url', t.logo_url, 'legal_name', v_set.legal_name, 'cuit', v_set.cuit)
                     FROM public.tenant t WHERE t.id = v_tenant),
        'client', v_client);

    IF p_link.kind = 'proposal' THEN
        v_out := v_out || jsonb_build_object('proposal', jsonb_build_object(
            'id', v_p.id, 'number', v_p.number, 'title', v_p.title,
            'status', CASE WHEN v_p.status IN ('sent', 'viewed') AND v_p.valid_until < v_today THEN 'expired' ELSE v_p.status END, 'currency', v_p.currency, 'valid_until', v_p.valid_until,
            'intro', v_p.intro, 'terms', v_p.terms, 'tax_pct', v_p.tax_pct, 'monthly_cents', v_p.monthly_cents, 'one_off_cents', v_p.one_off_cents,
            'items', (SELECT coalesce(jsonb_agg(jsonb_build_object('kind', i.kind, 'title', i.title, 'description', i.description, 'quantity', i.quantity,
                                 'unit_cents', i.unit_cents, 'amount_cents', i.amount_cents, 'hours_minutes', i.hours_minutes, 'duration_months', i.duration_months)
                                 ORDER BY i.position, i.created_at, i.id), '[]'::jsonb)
                        FROM public.proposal_item i WHERE i.proposal_id = v_p.id),
            'accepted_at', v_p.accepted_at, 'accepted_by_name', v_p.accepted_by_name));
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
                      WHERE k.tenant_id = v_tenant AND k.client_id = p_link.client_id AND k.period >= private.add_months(v_period, -6) AND k.period < v_period));
    END IF;
    RETURN v_out;
END $$;

-- Lo que ve el cliente con su link. Suma una visita; una propuesta enviada pasa a vista (o a vencida si pasó valid_until).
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
         WHERE id = v_l.proposal_id AND status IN ('sent', 'viewed') AND (status = 'sent' OR valid_until < v_today);
    END IF;
    RETURN private.portal_payload(v_l);
END $$;

-- Acciones del cliente desde su link: proposal_accept { name, email }, proposal_reject { reason }, content_approve { item_id, name },
-- content_changes { item_id, name, comment }, content_comment { item_id, name, comment }. Devuelve el portal_get actualizado (sin sumar visita).
-- Orden y textos de js/portal/demo.js: link → límite de acciones → payload (model.validateAction) → reglas de la propuesta / pieza.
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
    v_c public.content_item; v_pr public.proposal; v_st text;
BEGIN
    -- límite: 30 acciones por hora por link (la fila del link serializa a dos acciones simultáneas)
    PERFORM 1 FROM public.share_link WHERE id = v_l.id FOR UPDATE;
    DELETE FROM private.portal_action WHERE link_id = v_l.id AND at < clock_timestamp() - interval '1 hour';
    IF (SELECT count(*) FROM private.portal_action a WHERE a.link_id = v_l.id AND a.at >= clock_timestamp() - interval '1 hour') >= 30 THEN
        RAISE EXCEPTION 'Hiciste muchas acciones seguidas. Esperá un rato y volvé a intentar.' USING ERRCODE = '54000';
    END IF;

    -- payload (model.validateAction)
    IF p_action IS NULL OR p_action NOT IN ('proposal_accept', 'proposal_reject', 'content_approve', 'content_changes', 'content_comment') THEN
        RAISE EXCEPTION 'Esa acción no existe.' USING ERRCODE = '22023';
    END IF;
    IF (p_action LIKE 'proposal_%') <> (v_l.kind = 'proposal') THEN
        RAISE EXCEPTION 'Esta acción no está disponible en este link.' USING ERRCODE = '22023';
    END IF;
    IF p_action <> 'proposal_reject' AND v_name = '' THEN RAISE EXCEPTION 'Escribí tu nombre.' USING ERRCODE = '22023'; END IF;
    IF length(v_name) > 120 THEN RAISE EXCEPTION 'El nombre puede tener hasta 120 caracteres.' USING ERRCODE = '22023'; END IF;
    IF p_action = 'proposal_accept' AND (v_email = '' OR length(v_email) > 200 OR v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$') THEN
        RAISE EXCEPTION 'Revisá el email: tiene que ser como nombre@empresa.com.' USING ERRCODE = '22023';
    END IF;
    IF p_action = 'proposal_reject' AND length(v_reason) > 2000 THEN RAISE EXCEPTION 'El motivo puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    IF p_action LIKE 'content_%' THEN
        IF v_item_txt = '' THEN RAISE EXCEPTION 'Falta la pieza.' USING ERRCODE = '22023'; END IF;
        IF p_action <> 'content_approve' AND v_comment = '' THEN
            RAISE EXCEPTION '%', CASE WHEN p_action = 'content_changes' THEN 'Contanos qué cambiarías.' ELSE 'Escribí tu comentario.' END USING ERRCODE = '22023';
        END IF;
        IF length(v_comment) > 2000 THEN RAISE EXCEPTION 'El comentario puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    END IF;
    INSERT INTO private.portal_action (link_id, action) VALUES (v_l.id, p_action);

    IF p_action LIKE 'proposal_%' THEN
        -- (model.proposalActionError)
        SELECT * INTO v_pr FROM public.proposal WHERE id = v_l.proposal_id FOR UPDATE;
        v_st := CASE WHEN v_pr.status IN ('sent', 'viewed') AND v_pr.valid_until < v_today THEN 'expired' ELSE v_pr.status END;
        IF v_st = 'accepted' THEN RAISE EXCEPTION 'Esta propuesta ya fue aceptada.' USING ERRCODE = '23514'; END IF;
        IF v_st = 'rejected' THEN RAISE EXCEPTION 'Esta propuesta ya fue respondida.' USING ERRCODE = '23514'; END IF;
        IF v_st = 'expired' THEN RAISE EXCEPTION 'Esta propuesta venció: pedile a la agencia una nueva.' USING ERRCODE = '23514'; END IF;
        IF v_st NOT IN ('sent', 'viewed') THEN RAISE EXCEPTION 'Esta propuesta todavía no está lista.' USING ERRCODE = '23514'; END IF;
        IF p_action = 'proposal_accept' THEN
            PERFORM private.convert_proposal(v_l.tenant_id, v_l.proposal_id, v_name, v_email);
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

DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
-- Las dos únicas funciones con EXECUTE para anon (el cliente sin sesión); authenticated también (una persona de la agencia abriendo el link).
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) TO anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
