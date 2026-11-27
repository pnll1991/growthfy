-- Growthfy · dos responsables por proyecto (docs/DATA-MODEL.md → «Responsables del proyecto»).
-- Pedido: «que un proyecto pueda tener dos responsables». Hasta acá había uno solo (project.owner_id).
--   * project.co_owner_id: el segundo responsable, opcional. owner_id sigue siendo el responsable PRINCIPAL (el de siempre: no se migra ni se
--     pierde nada, cada proyecto conserva el suyo). El principal es el que se muestra primero y el que usa lo que necesita una sola persona.
--     Dos columnas y no una tabla aparte: la interfaz pide dos, se editan con el mismo UPDATE del proyecto (misma RLS: module_update con
--     proyectos:manage, igual que cualquier otro dato del proyecto) y todo lo que ya leía owner_id sigue andando. Para más de dos haría
--     falta una tabla project_owner; hoy no.
--   * Reglas en la base (disparador a_project_owners): sin principal, el segundo pasa a ser el principal; la misma persona dos veces queda una
--     sola vez. Si se borra la persona principal (member ON DELETE SET NULL), el segundo pasa a principal. Las dos tienen que ser de la agencia
--     (a_same_tenant, ahora también con co_owner_id). CHECK project_co_owner_check por si algo se saltea el disparador.
--   * Donde «ser responsable» cambia algo, cuenta cualquiera de los dos:
--       - alertas de proyecto (private.current_alerts_base: consumo, tope, contrato, ajuste de fee) y de entregables atrasados
--         (private.current_alerts_pre_ai);
--       - marcar entregables (set_deliverable_done: proyectos:manage o responsable);
--       - el resumen semanal por email / WhatsApp (private.notify_digest_for: «mis» proyectos);
--       - Inicio: agency_metrics suma co_owner_id a cada retainer para el filtro «míos» (envoltorio sobre la versión anterior, que queda como
--         private.agency_metrics_pre_owners);
--       - importar proyectos: import_rows acepta co_owner_id (envoltorio; la anterior queda como private.import_rows_pre_owners);
--       - MCP: create_project acepta `co_owner` (además de `owner`, que sigue siendo el principal; quien manda uno solo no cambia nada) y
--         get_client_overview y create_project devuelven `owners` (principal primero).
--     No hay RLS «ve sus proyectos»: ver proyectos depende de proyectos:view, no de ser responsable.
-- Vuelta atrás: rollback/20261222000100_project_owners_drop.sql (borra los segundos responsables; el principal queda).

BEGIN;

-- ============================================================================================================ columna y reglas
ALTER TABLE public.project ADD COLUMN co_owner_id uuid REFERENCES public.member(id) ON DELETE SET NULL;
COMMENT ON COLUMN public.project.owner_id IS 'Responsable principal del proyecto.';
COMMENT ON COLUMN public.project.co_owner_id IS 'Segundo responsable (opcional). Nunca el mismo que owner_id ni sin owner_id (disparador a_project_owners).';

CREATE FUNCTION private.project_owners() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.owner_id IS NULL AND NEW.co_owner_id IS NOT NULL THEN NEW.owner_id := NEW.co_owner_id; NEW.co_owner_id := NULL; END IF;
    IF NEW.co_owner_id = NEW.owner_id THEN NEW.co_owner_id := NULL; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER a_project_owners BEFORE INSERT OR UPDATE OF owner_id, co_owner_id ON public.project FOR EACH ROW EXECUTE FUNCTION private.project_owners();

ALTER TABLE public.project ADD CONSTRAINT project_co_owner_check CHECK (co_owner_id IS NULL OR (owner_id IS NOT NULL AND co_owner_id <> owner_id));

DROP TRIGGER a_same_tenant ON public.project;
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.project FOR EACH ROW
    EXECUTE FUNCTION private.same_tenant('client_id:client', 'owner_id:member', 'co_owner_id:member');

-- project se lee por columnas desde 20261218000100_no_money (sin fee_cents ni hourly_rate_cents): la nueva también.
GRANT SELECT (co_owner_id) ON public.project TO authenticated;

-- ============================================================================================================ alertas
-- Mismo cuerpo que 20261218000300_fee_alert.sql; la audiencia de las alertas de proyecto suma al segundo responsable.
CREATE OR REPLACE FUNCTION private.current_alerts_base() RETURNS SETOF jsonb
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
    FOR p IN SELECT x AS prj, x.id, x.name, x.kind, x.owner_id, x.co_owner_id, x.start_on, x.end_on, x.hours_budget_minutes, x.adjust_index, x.next_adjust_on,
                    c.name AS cname, (x.owner_id = v_me OR x.co_owner_id = v_me OR 'proyectos:manage' = ANY (v_perms)) AS audience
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
        IF p.kind = 'retainer' AND p.adjust_index <> 'none' AND p.next_adjust_on IS NOT NULL AND p.audience AND 'proyectos:fees' = ANY (v_perms)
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

-- Mismo cuerpo que 20261125000100_deliverables.sql (renombrada a private.current_alerts_pre_ai en 20261214000100); entregables atrasados
-- también para el segundo responsable.
CREATE OR REPLACE FUNCTION private.current_alerts_pre_ai() RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_perms text[] := private.my_perms();
    v_set public.tenant_settings := private.settings_of(v_tenant);
    v_today date := private.tenant_today(v_tenant);
    v_period date := private.period_of(private.tenant_today(v_tenant));
    v_hours boolean;
    v_out jsonb[] := '{}';
    p record; d jsonb; v_monthly boolean;
BEGIN
    v_hours := v_set.enabled_modules IS NULL OR 'time' = ANY (v_set.enabled_modules);
    FOR p IN SELECT x AS prj, x.id, x.name, x.kind, x.start_on, x.end_on, c.name AS cname
               FROM public.project x JOIN public.client c ON c.id = x.client_id
              WHERE x.tenant_id = v_tenant AND x.archived_at IS NULL AND NOT c.is_internal AND x.status = 'active'
                AND (x.owner_id = v_me OR x.co_owner_id = v_me OR 'proyectos:manage' = ANY (v_perms))
                AND EXISTS (SELECT 1 FROM public.project_deliverable pd WHERE pd.project_id = x.id)
              ORDER BY x.created_at, x.id LOOP
        v_monthly := p.kind = 'retainer';
        CONTINUE WHEN NOT (CASE WHEN v_monthly THEN private.runs_in(p.start_on, p.end_on, v_period) ELSE p.end_on IS NOT NULL END);
        d := private.deliverable_progress(p.prj, v_period, v_today);
        IF d ->> 'pace' = 'behind' AND (d ->> 'elapsed_pct')::float8 >= 50 THEN
            v_out := v_out || jsonb_build_object('event_key', 'deliverables_behind:' || p.id || ':' || CASE WHEN v_monthly THEN v_period::text ELSE 'total' END,
                'rule', 'deliverables_behind', 'severity', 'warning',
                'title', '«' || p.name || '» viene atrasado con los entregables',
                'detail', p.cname || ' · ' || (d ->> 'done') || chr(160) || 'de' || chr(160) || (d ->> 'planned') || ' · ' || CASE WHEN v_monthly THEN 'mes' ELSE 'plazo' END
                          || ' al' || chr(160) || private.js_round((d ->> 'elapsed_pct')::float8) || chr(160) || '%',
                'entity_type', 'project', 'entity_id', p.id);
        END IF;
    END LOOP;

    RETURN QUERY
        SELECT x.j FROM (
            SELECT b.j, 0 AS src, b.ord FROM private.current_alerts_hours() WITH ORDINALITY AS b(j, ord)
             WHERE v_hours OR NOT (b.j ->> 'rule' = ANY (ARRAY['burn_warn', 'burn_over', 'budget_over', 'timesheet_missing', 'timesheet_review', 'timesheet_rejected']))
            UNION ALL
            SELECT a.j || jsonb_build_object('created_at', v_today, 'read_at', s.read_at, 'snoozed_until', s.snoozed_until), 1, a.ord
              FROM unnest(v_out) WITH ORDINALITY AS a(j, ord)
              LEFT JOIN public.alert_state s ON s.member_id = v_me AND s.event_key = a.j ->> 'event_key'
        ) x
        ORDER BY CASE x.j ->> 'severity' WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, x.src, x.ord;
END $$;

-- ============================================================================================================ entregables
-- Mismo cuerpo que 20261125000100_deliverables.sql: marca quien gestiona proyectos o cualquiera de los dos responsables.
CREATE OR REPLACE FUNCTION public.set_deliverable_done(p_deliverable_id uuid, p_period date, p_done integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_owner uuid; v_co uuid; v_found boolean; v_period date;
BEGIN
    SELECT true, pr.owner_id, pr.co_owner_id INTO v_found, v_owner, v_co
      FROM public.project_deliverable d JOIN public.project pr ON pr.id = d.project_id
     WHERE d.id = p_deliverable_id AND d.tenant_id = v_tenant;
    IF v_found IS NOT TRUE THEN RAISE EXCEPTION 'El entregable no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF NOT (private.has_perm('proyectos:manage') OR v_owner IS NOT DISTINCT FROM v_me OR (v_co IS NOT NULL AND v_co = v_me)) THEN
        RAISE EXCEPTION 'No tenés permiso para marcar entregables de este proyecto.' USING ERRCODE = '42501';
    END IF;
    IF p_period IS NULL THEN RAISE EXCEPTION 'Elegí el mes.' USING ERRCODE = '23514'; END IF;
    IF p_done IS NULL OR p_done < 0 OR p_done > 99999 THEN RAISE EXCEPTION 'La cantidad entregada tiene que ser un número entre 0 y 99.999.' USING ERRCODE = '23514'; END IF;
    v_period := private.period_of(p_period);
    IF p_done = 0 THEN
        DELETE FROM public.deliverable_log WHERE deliverable_id = p_deliverable_id AND period = v_period;
        RETURN 0;
    END IF;
    INSERT INTO public.deliverable_log (tenant_id, deliverable_id, period, done, updated_by)
         VALUES (v_tenant, p_deliverable_id, v_period, p_done, v_me)
    ON CONFLICT (deliverable_id, period) DO UPDATE SET done = EXCLUDED.done, updated_by = EXCLUDED.updated_by, updated_at = now();
    RETURN p_done;
END $$;

-- ============================================================================================================ resumen semanal
-- Mismo cuerpo que 20261116000100_notifications.sql: «mis» proyectos son también aquellos donde la persona es el segundo responsable.
CREATE OR REPLACE FUNCTION private.notify_digest_for(p_member public.member) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_perms text[] := private.member_perms(p_member.id);
    v_fin boolean := 'finanzas:view' = ANY (private.member_perms(p_member.id));
    v_prev_claims text := coalesce(current_setting('request.jwt.claims', true), '');
    v_items jsonb := '[]'::jsonb; v_risk jsonb; a jsonb; v_ok boolean;
    v_rules text[] := ARRAY['invoice_overdue', 'period_unbilled', 'burn_over', 'burn_warn', 'budget_over', 'contract_ending'];
BEGIN
    IF NOT v_fin AND NOT EXISTS (SELECT 1 FROM public.client c WHERE c.owner_id = p_member.id AND c.archived_at IS NULL AND NOT c.is_internal AND c.status <> 'churned')
       AND NOT EXISTS (SELECT 1 FROM public.project x WHERE (x.owner_id = p_member.id OR x.co_owner_id = p_member.id) AND x.archived_at IS NULL AND x.status IN ('active', 'paused')) THEN
        RETURN NULL;
    END IF;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', p_member.auth_user_id, 'role', 'authenticated')::text, true);
    BEGIN
        FOR a IN SELECT j FROM public.current_alerts() j
                  WHERE j ->> 'rule' = ANY (v_rules) AND (j ->> 'snoozed_until' IS NULL OR (j ->> 'snoozed_until')::timestamptz <= now()) LOOP
            v_ok := v_fin;
            IF NOT v_ok THEN
                v_ok := CASE a ->> 'entity_type'
                    WHEN 'project' THEN EXISTS (SELECT 1 FROM public.project x JOIN public.client c ON c.id = x.client_id
                                                 WHERE x.id = (a ->> 'entity_id')::uuid AND (x.owner_id = p_member.id OR x.co_owner_id = p_member.id OR c.owner_id = p_member.id))
                    WHEN 'invoice' THEN EXISTS (SELECT 1 FROM public.invoice i JOIN public.client c ON c.id = i.client_id
                                                 WHERE i.id = (a ->> 'entity_id')::uuid AND c.owner_id = p_member.id)
                    WHEN 'client' THEN EXISTS (SELECT 1 FROM public.client c WHERE c.id = (a ->> 'entity_id')::uuid AND c.owner_id = p_member.id)
                    ELSE false END;
            END IF;
            IF v_ok AND jsonb_array_length(v_items) < 40 THEN
                v_items := v_items || jsonb_build_array(jsonb_build_object('rule', a ->> 'rule', 'severity', a ->> 'severity', 'title', a ->> 'title',
                                                                           'detail', a ->> 'detail', 'entity_type', a ->> 'entity_type', 'entity_id', a ->> 'entity_id'));
            END IF;
        END LOOP;
    EXCEPTION WHEN OTHERS THEN
        PERFORM set_config('request.jwt.claims', v_prev_claims, true);
        RAISE WARNING 'notify: no se pudo armar el resumen de %: %', p_member.id, SQLERRM;
        RETURN NULL;
    END;
    PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) ORDER BY c.name), '[]'::jsonb) INTO v_risk
      FROM public.client c
     WHERE c.tenant_id = p_member.tenant_id AND c.health = 'risk' AND c.archived_at IS NULL AND NOT c.is_internal AND c.status <> 'churned'
       AND (v_fin OR c.owner_id = p_member.id);
    IF jsonb_array_length(v_items) = 0 AND jsonb_array_length(v_risk) = 0 THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('items', v_items, 'clients_at_risk', v_risk, 'scope', CASE WHEN v_fin THEN 'agency' ELSE 'mine' END);
END $$;

-- ============================================================================================================ Inicio
-- agency_metrics (20261107000100_ux_reports) devuelve owner_id en cada retainer; el envoltorio suma co_owner_id (para «mis proyectos»).
ALTER FUNCTION public.agency_metrics(date) RENAME TO agency_metrics_pre_owners;
ALTER FUNCTION public.agency_metrics_pre_owners(date) SET SCHEMA private;
CREATE FUNCTION public.agency_metrics(p_month date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v jsonb := private.agency_metrics_pre_owners(p_month);
BEGIN
    IF jsonb_typeof(v -> 'retainers') <> 'array' THEN RETURN v; END IF;
    RETURN v || jsonb_build_object('retainers', (
        SELECT coalesce(jsonb_agg(r.j || jsonb_build_object('co_owner_id', p.co_owner_id) ORDER BY r.o), '[]'::jsonb)
          FROM jsonb_array_elements(v -> 'retainers') WITH ORDINALITY AS r(j, o)
          LEFT JOIN public.project p ON p.id = (r.j ->> 'project_id')::uuid));
END $$;

-- ============================================================================================================ importar
-- import_rows (20261118000100_import) no conoce co_owner_id: el envoltorio llama a la anterior (todo o nada, con sus errores por fila) y
-- después pone el segundo responsable de cada proyecto creado, en la misma transacción (misma RLS: importar proyectos pide proyectos:manage).
ALTER FUNCTION public.import_rows(uuid, text, jsonb) RENAME TO import_rows_pre_owners;
ALTER FUNCTION public.import_rows_pre_owners(uuid, text, jsonb) SET SCHEMA private;
CREATE FUNCTION public.import_rows(p_batch uuid, p_entity text, p_rows jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v jsonb := private.import_rows_pre_owners(p_batch, p_entity, p_rows); r record; v_state text; v_msg text;
BEGIN
    IF p_entity <> 'project' THEN RETURN v; END IF;
    FOR r IN SELECT x.row, (v -> 'ids' ->> (x.o - 1)::int)::uuid AS id, (x.row ->> '_line')::int AS line
               FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS x(row, o)
              WHERE nullif(x.row ->> 'co_owner_id', '') IS NOT NULL LOOP
        BEGIN
            UPDATE public.project SET co_owner_id = (r.row ->> 'co_owner_id')::uuid WHERE id = r.id;
        EXCEPTION WHEN OTHERS THEN
            GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
            RAISE EXCEPTION '%', private.import_row_error(r.line, v_state, v_msg) USING ERRCODE = v_state;
        END;
    END LOOP;
    RETURN v;
END $$;

-- ============================================================================================================ MCP
-- Nombres de los responsables de un proyecto, el principal primero (lo que devuelven las herramientas).
CREATE FUNCTION assistant.project_owners(p_owner uuid, p_co uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT coalesce(jsonb_agg(assistant.clip(m.name) ORDER BY o.pos), '[]'::jsonb)
      FROM unnest(ARRAY[p_owner, p_co]) WITH ORDINALITY AS o(id, pos) JOIN public.member_public m ON m.id = o.id
$$;

-- Mismo cuerpo que 20261218000100_no_money.sql + `owners` en cada proyecto.
CREATE OR REPLACE FUNCTION assistant.t_get_client_overview(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_q text := btrim(a ->> 'client'); v_like text; v_c public.client; v_n int; v_today date := assistant.today(); v_month date := private.period_of(assistant.today());
    v_restricted text[] := '{}'; v_money boolean := private.has_perm('proyectos:fees'); v_projects jsonb; v_fees jsonb; v_recv jsonb; v_content int; v_last jsonb; v_owner text;
BEGIN
    IF NOT private.has_perm('clientes:view') THEN PERFORM assistant.forbid('ver los clientes'); END IF;
    IF v_q = '' THEN RAISE EXCEPTION '«client» no puede estar vacío.' USING ERRCODE = '22023'; END IF;
    IF v_q ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT * INTO v_c FROM public.client WHERE id = v_q::uuid AND NOT is_internal;
    ELSE
        SELECT count(*) INTO v_n FROM public.client WHERE NOT is_internal AND lower(name) = lower(v_q);
        IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios clientes con ese nombre: usá el id (search_clients).' USING ERRCODE = 'AF409'; END IF;
        IF v_n = 1 THEN SELECT * INTO v_c FROM public.client WHERE NOT is_internal AND lower(name) = lower(v_q);
        ELSE
            v_like := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
            SELECT count(*) INTO v_n FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND name ILIKE '%' || v_like || '%' ESCAPE '\';
            IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios clientes que coinciden: usá el id (search_clients).' USING ERRCODE = 'AF409'; END IF;
            IF v_n = 1 THEN SELECT * INTO v_c FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND name ILIKE '%' || v_like || '%' ESCAPE '\'; END IF;
        END IF;
    END IF;
    IF v_c.id IS NULL THEN RAISE EXCEPTION 'No encontramos ese cliente.' USING ERRCODE = 'P0002'; END IF;
    SELECT name INTO v_owner FROM public.member_public WHERE id = v_c.owner_id;

    IF private.has_perm('proyectos:view') THEN
        SELECT coalesce(jsonb_agg(z.j ORDER BY z.kind DESC, z.name), '[]'::jsonb) INTO v_projects FROM (
            SELECT p.kind, p.name, jsonb_build_object('project_id', p.id, 'name', assistant.clip(p.name), 'kind', p.kind, 'status', p.status, 'owners', assistant.project_owners(p.owner_id, p.co_owner_id), 'currency', p.currency,
                       'fee_cents', CASE WHEN p.kind = 'retainer' AND v_money THEN private.project_fee_cents(p.id) END,
                       'month_used', r ->> 'used', 'month_available', r ->> 'available', 'burn_pct', round((r ->> 'burn_pct')::numeric, 1), 'pace', r ->> 'pace') AS j
              FROM public.project p
              LEFT JOIN LATERAL (SELECT x FROM public.retainer_periods(p.id, v_month, v_month) x WHERE p.kind = 'retainer' AND p.status = 'active' AND private.runs_in(p.start_on, p.end_on, v_month) LIMIT 1) rp(r) ON true
             WHERE p.client_id = v_c.id AND p.archived_at IS NULL) z;
        IF v_money THEN
            SELECT coalesce(jsonb_agg(jsonb_build_object('currency', f.currency, 'cents', f.s) ORDER BY f.currency), '[]'::jsonb) INTO v_fees
              FROM (SELECT currency, sum(private.project_fee_cents(id))::bigint AS s FROM public.project WHERE client_id = v_c.id AND kind = 'retainer' AND status = 'active' AND archived_at IS NULL GROUP BY currency) f;
        ELSE v_restricted := array_append(v_restricted, 'montos'::text); END IF;
    ELSE v_restricted := array_append(v_restricted, 'proyectos'::text); END IF;
    IF private.has_perm('facturacion:view') THEN
        SELECT coalesce(jsonb_agg(jsonb_build_object('currency', f.currency, 'receivable_cents', f.rec, 'overdue_cents', f.ov) ORDER BY f.currency), '[]'::jsonb) INTO v_recv
          FROM (SELECT i.currency, sum(i.total_cents - i.paid_cents)::bigint AS rec, coalesce(sum(i.total_cents - i.paid_cents) FILTER (WHERE i.due_date < v_today), 0)::bigint AS ov
                  FROM public.invoice i WHERE i.client_id = v_c.id AND i.status = 'issued' AND i.total_cents > i.paid_cents GROUP BY i.currency) f;
    ELSE v_restricted := array_append(v_restricted, 'facturacion'::text); END IF;
    IF private.has_perm('contenidos:view') THEN
        SELECT count(*) INTO v_content FROM public.content_item WHERE client_id = v_c.id AND status = 'client_review';
    ELSE v_restricted := array_append(v_restricted, 'contenidos'::text); END IF;
    SELECT jsonb_build_object('kind', x.kind, 'happened_at', x.happened_at, 'last_activity_text', assistant.clip(x.body)) INTO v_last
      FROM public.activity x WHERE x.client_id = v_c.id ORDER BY x.happened_at DESC LIMIT 1;
    RETURN jsonb_build_object('client', jsonb_build_object('id', v_c.id, 'name', assistant.clip(v_c.name), 'status', v_c.status, 'health', v_c.health, 'owner', assistant.clip(v_owner), 'started_on', v_c.started_on),
        'monthly_fee', v_fees, 'projects', v_projects, 'receivable', v_recv, 'content_waiting_client', v_content, 'last_activity', v_last, 'restricted', to_jsonb(v_restricted));
END $$;

-- Mismo cuerpo que 20261218000100_no_money.sql + `co_owner` (segundo responsable) y `owners` en la respuesta.
CREATE OR REPLACE FUNCTION assistant.t_create_project(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_id uuid; v_cid uuid; v_cur text; v_p public.project; v_kind text := a ->> 'kind';
BEGIN
    IF NOT private.has_perm('proyectos:manage') THEN PERFORM assistant.forbid('crear proyectos'); END IF;
    v_cid := assistant.resolve_client(a ->> 'client');
    SELECT currency INTO v_cur FROM public.client WHERE id = v_cid;
    INSERT INTO public.project (client_id, name, kind, currency, fee_cents, pricing, hourly_rate_cents, hours_budget_minutes, rollover, rollover_cap_minutes, start_on, end_on, owner_id, co_owner_id)
    VALUES (v_cid, btrim(a ->> 'name'), v_kind, upper(coalesce(a ->> 'currency', v_cur)), coalesce((a ->> 'fee_cents')::bigint, 0),
            CASE WHEN v_kind = 'retainer' THEN 'fixed' ELSE coalesce(a ->> 'pricing', 'fixed') END, (a ->> 'hourly_rate_cents')::bigint, (a ->> 'hours_budget_minutes')::int,
            coalesce(a ->> 'rollover', 'none'), (a ->> 'rollover_cap_minutes')::int, coalesce((a ->> 'start_on')::date, assistant.today()), (a ->> 'end_on')::date,
            assistant.resolve_member(a ->> 'owner'), assistant.resolve_member(a ->> 'co_owner'))
    RETURNING id INTO v_id;
    v_p := private.project_row(v_id);
    RETURN jsonb_build_object('created', true, 'project', jsonb_build_object('id', v_p.id, 'name', assistant.clip(v_p.name), 'client_id', v_p.client_id, 'kind', v_p.kind,
        'currency', v_p.currency, 'fee_cents', v_p.fee_cents, 'hours_budget_minutes', v_p.hours_budget_minutes, 'start_on', v_p.start_on, 'end_on', v_p.end_on,
        'owners', assistant.project_owners(v_p.owner_id, v_p.co_owner_id)));
END $$;

-- Catálogo: create_project suma `co_owner`; `owner` pasa a decir «principal».
ALTER FUNCTION assistant.catalog_write() RENAME TO catalog_write_pre_owners;
CREATE FUNCTION assistant.catalog_write() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_agg(CASE WHEN e ->> 'name' = 'create_project'
                          THEN jsonb_set(jsonb_set(e, '{input_schema,properties,owner,description}', '"Responsable principal: nombre, email o id."'),
                                         '{input_schema,properties,co_owner}',
                                         '{"type":"string","maxLength":120,"description":"Segundo responsable (opcional): nombre, email o id. Puede haber hasta dos; el de `owner` es el principal."}')
                          ELSE e END ORDER BY o)
      FROM jsonb_array_elements(assistant.catalog_write_pre_owners()) WITH ORDINALITY x(e, o)
$$;

-- ============================================================================================================ permisos
-- Las CREATE OR REPLACE conservan los suyos. Las nuevas:
REVOKE ALL ON FUNCTION private.project_owners(), public.agency_metrics(date), private.agency_metrics_pre_owners(date), public.import_rows(uuid, text, jsonb),
    private.import_rows_pre_owners(uuid, text, jsonb), assistant.project_owners(uuid, uuid), assistant.catalog_write(), assistant.catalog_write_pre_owners() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.project_owners(), public.agency_metrics(date), private.agency_metrics_pre_owners(date), public.import_rows(uuid, text, jsonb),
                 private.import_rows_pre_owners(uuid, text, jsonb), assistant.project_owners(uuid, uuid), assistant.catalog_write(), assistant.catalog_write_pre_owners() FROM anon';
    END IF;
END $$;
-- la anterior de agency_metrics solo la llama el envoltorio (SECURITY DEFINER); la de import_rows, el suyo (SECURITY INVOKER: quien importa)
REVOKE ALL ON FUNCTION private.agency_metrics_pre_owners(date) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.agency_metrics(date), public.import_rows(uuid, text, jsonb), private.import_rows_pre_owners(uuid, text, jsonb),
    assistant.project_owners(uuid, uuid), assistant.catalog_write() TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
