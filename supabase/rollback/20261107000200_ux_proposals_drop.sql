-- Vuelta atrás de 20261107000200_ux_proposals.sql: vuelven reject_proposal (sin código ni efecto en la oportunidad), project_guard, proposal_biud y
-- current_alerts a sus versiones anteriores y se quita proposal.reject_reason_code. Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regclass('public.proposal') IS NOT NULL AND to_regnamespace('private') IS NOT NULL THEN
        EXECUTE $fn$CREATE OR REPLACE FUNCTION private.proposal_biud() RETURNS trigger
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
            NEW.accepted_by_name := NULL; NEW.accepted_by_email := NULL; NEW.reject_reason := NULL; NEW.converted_at := NULL;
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
        NEW.reject_reason := OLD.reject_reason; NEW.converted_at := OLD.converted_at;
    END IF;
    NEW.monthly_cents := private.proposal_sum(NEW.id, 'retainer');
    NEW.one_off_cents := private.proposal_sum(NEW.id, 'one_off');
    RETURN NEW;
END $$;$fn$;
        DROP FUNCTION IF EXISTS public.reject_proposal(uuid, text, text, text);
        DROP FUNCTION IF EXISTS private.reject_proposal(uuid, uuid, text, boolean, text, text);
        EXECUTE $fn$CREATE OR REPLACE FUNCTION private.reject_proposal(p_tenant uuid, p_proposal_id uuid, p_reason text, p_require_reason boolean DEFAULT true) RETURNS void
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
END $$;$fn$;
        EXECUTE $fn$CREATE OR REPLACE FUNCTION public.reject_proposal(p_proposal_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('crm:manage', 'No tenés permiso para rechazar propuestas.');
BEGIN
    PERFORM private.reject_proposal(v_tenant, p_proposal_id, p_reason, true);
END $$;$fn$;
        REVOKE ALL ON FUNCTION public.reject_proposal(uuid, text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.reject_proposal(uuid, text) TO authenticated, service_role;
        EXECUTE $fn$CREATE OR REPLACE FUNCTION private.project_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.kind = 'retainer' THEN
        NEW.pricing := 'fixed';
    ELSE
        NEW.rollover := 'none'; NEW.rollover_cap_minutes := NULL;
    END IF;
    IF NEW.end_on IS NOT NULL AND NEW.end_on < NEW.start_on THEN
        RAISE EXCEPTION 'La fecha de fin no puede ser anterior a la de inicio.' USING ERRCODE = '23514';
    END IF;
    IF NEW.rollover = 'capped' AND NEW.rollover_cap_minutes IS NULL THEN
        RAISE EXCEPTION 'Indicá el tope de horas que pasan al mes siguiente.' USING ERRCODE = '23514';
    END IF;
    IF NEW.adjust_index = 'fixed_pct' AND NEW.adjust_pct IS NULL THEN
        RAISE EXCEPTION 'Indicá el porcentaje de ajuste.' USING ERRCODE = '23514';
    END IF;
    IF NEW.pricing IN ('hourly', 'capped') AND NEW.hourly_rate_cents IS NULL THEN
        RAISE EXCEPTION 'Indicá la tarifa por hora del proyecto.' USING ERRCODE = '23514';
    END IF;
    IF NEW.pricing = 'capped' AND NEW.hours_budget_minutes IS NULL THEN
        RAISE EXCEPTION 'Indicá el tope de horas del proyecto.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;$fn$;
        EXECUTE $fn$CREATE OR REPLACE FUNCTION public.current_alerts() RETURNS SETOF jsonb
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
    dl record; pr record; ci record; ov record; v_week date;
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
        IF p.kind = 'retainer' AND p.adjust_index <> 'none' AND p.next_adjust_on IS NOT NULL AND p.audience THEN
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
    IF v_m.active AND v_m.weekly_capacity_minutes > 0 AND v_n > 0 THEN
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
        FOR pr IN SELECT x.id, x.number, x.title, x.status, x.valid_until, x.viewed_at,
                         coalesce(nullif(d.company_name, ''), (SELECT c.name FROM public.client c WHERE c.id = x.client_id), '') AS who
                    FROM public.proposal x LEFT JOIN public.deal d ON d.id = x.deal_id
                   WHERE x.tenant_id = v_tenant AND x.status IN ('sent', 'viewed')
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
                   WHERE m.tenant_id = v_tenant AND m.active AND ('capacidad:manage' = ANY (v_perms) OR m.id = v_me)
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
END $$;$fn$;
        ALTER TABLE public.proposal DROP COLUMN IF EXISTS reject_reason_code;
    END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
