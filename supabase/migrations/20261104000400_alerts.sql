-- Growthfy · current_alerts(): las alertas calculadas para quien llama, con las mismas reglas y los mismos textos que js/data/alerts.js
-- (computeAlerts), y su estado (alert_state: leída / pospuesta). No se guardan: se recalculan; event_key es estable.
-- Cada fila: { event_key, rule, severity, title, detail, entity_type, entity_id, created_at, read_at, snoozed_until }, más graves primero.
--
-- SECURITY DEFINER: las reglas miran horas, facturas y tareas de toda la agencia (como la demo); el público de cada regla se filtra
-- con los permisos de quien llama (proyectos:manage, facturacion:view, facturacion:manage, clientes:manage, dueño/responsable).
-- Vuelta atrás: rollback/20261104000400_alerts_drop.sql.

BEGIN;

-- 90 → «1:30» (agency.fmtDuration)
CREATE OR REPLACE FUNCTION private.fmt_duration(p_min numeric) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE WHEN m < 0 THEN '-' ELSE '' END || (abs(m) / 60)::text || ':' || lpad((abs(m) % 60)::text, 2, '0')
      FROM (SELECT floor(coalesce(p_min, 0) + 0.5)::bigint AS m) x
$$;
-- Math.round de JS (mitad hacia +∞)
CREATE OR REPLACE FUNCTION private.js_round(x double precision) RETURNS bigint
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT floor(x + 0.5)::bigint $$;
-- 1234.5 → «1.234,50» (toLocaleString('es-AR') con 2 decimales)
CREATE OR REPLACE FUNCTION private.fmt_money_ar(p_cents bigint) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT translate(to_char(coalesce(p_cents, 0) / 100.0, 'FM999,999,999,999,990.00'), ',.', '.,') $$;
CREATE OR REPLACE FUNCTION private.days_word(n bigint) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT n::text || CASE WHEN n = 1 THEN ' día' ELSE ' días' END $$;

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
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.current_alerts() TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
