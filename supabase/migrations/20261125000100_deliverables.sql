-- Growthfy · entregables y «sin horas» (docs/DATA-MODEL.md → «Entregables»):
--   * project_deliverable: lo pactado por proyecto (mensual: cantidad por mes; puntual: cantidad total).
--   * deliverable_log: lo entregado por entregable y mes. Se escribe con set_deliverable_done (proyectos:manage o la persona responsable del proyecto).
--   * private.deliverable_progress = agency.deliverableProgress (mismo avance, tiempo transcurrido y ritmo).
--   * current_alerts: suma la regla deliverables_behind y, si la agencia apagó el módulo Horas (tenant_settings.enabled_modules sin 'time'),
--     deja afuera las reglas que dependen de horas cargadas (alerts.HOURS_RULES).
--   * private.modules_for_profile: Horas deja de ser un módulo base; una agencia nueva con perfil arranca sin él (se prende en Configuración).
--     Las agencias que ya existen no cambian.
-- Vuelta atrás: rollback/20261125000100_deliverables_drop.sql.

BEGIN;

CREATE TABLE public.project_deliverable (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES public.project(id) ON DELETE CASCADE,
    name       text NOT NULL CONSTRAINT project_deliverable_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 120),
    quantity   integer NOT NULL DEFAULT 1 CONSTRAINT project_deliverable_quantity_check CHECK (quantity BETWEEN 1 AND 9999),
    position   integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_deliverable_project_idx ON public.project_deliverable (project_id, position);
CREATE INDEX project_deliverable_tenant_idx ON public.project_deliverable (tenant_id);

CREATE TABLE public.deliverable_log (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    deliverable_id uuid NOT NULL REFERENCES public.project_deliverable(id) ON DELETE CASCADE,
    period         date NOT NULL CONSTRAINT deliverable_log_first_day CHECK (extract(day FROM period) = 1),
    done           integer NOT NULL CONSTRAINT deliverable_log_done_check CHECK (done BETWEEN 1 AND 99999),
    updated_by     uuid REFERENCES public.member(id) ON DELETE SET NULL,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT deliverable_log_uniq UNIQUE (deliverable_id, period)
);
CREATE INDEX deliverable_log_tenant_idx ON public.deliverable_log (tenant_id, period);

CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.project_deliverable FOR EACH ROW EXECUTE FUNCTION private.same_tenant('project_id:project');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.deliverable_log FOR EACH ROW EXECUTE FUNCTION private.same_tenant('deliverable_id:project_deliverable', 'updated_by:member');

ALTER TABLE public.project_deliverable ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deliverable_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY module_read ON public.project_deliverable FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('proyectos:view')));
CREATE POLICY module_insert ON public.project_deliverable FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('proyectos:manage')));
CREATE POLICY module_update ON public.project_deliverable FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('proyectos:manage'))) WITH CHECK (tenant_id = (SELECT private.current_tenant()));
CREATE POLICY module_delete ON public.project_deliverable FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('proyectos:manage')));
-- Lo entregado se lee con proyectos:view y se escribe solo con set_deliverable_done.
CREATE POLICY module_read ON public.deliverable_log FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('proyectos:view')));

REVOKE ALL ON public.project_deliverable, public.deliverable_log FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.project_deliverable, public.deliverable_log FROM anon';
    END IF;
END $$;
REVOKE ALL ON public.project_deliverable, public.deliverable_log FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.project_deliverable TO authenticated;
GRANT SELECT ON public.deliverable_log TO authenticated;
GRANT ALL ON public.project_deliverable, public.deliverable_log TO service_role;

-- Avance de los entregables de un proyecto en un período (agency.deliverableProgress): { planned, done, pct, elapsed_pct, pace }.
CREATE FUNCTION private.deliverable_progress(p public.project, p_period date, p_today date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_planned bigint; v_done bigint; v_capped bigint; v_pct float8; v_el float8; v_pace text;
BEGIN
    SELECT coalesce(sum(d.quantity), 0), coalesce(sum(x.done), 0), coalesce(sum(least(x.done, d.quantity)), 0)
      INTO v_planned, v_done, v_capped
      FROM public.project_deliverable d
      CROSS JOIN LATERAL (SELECT coalesce(sum(l.done), 0)::bigint AS done FROM public.deliverable_log l
                           WHERE l.deliverable_id = d.id AND CASE WHEN p.kind = 'retainer' THEN l.period = p_period ELSE l.period <= p_period END) x
     WHERE d.project_id = p.id;
    v_pct := CASE WHEN v_planned > 0 THEN v_capped::float8 / v_planned * 100 ELSE 0 END;
    IF p.kind = 'retainer' THEN
        v_el := private.elapsed_share(p_period, coalesce(p_today, private.period_end(p_period))) * 100;
    ELSIF p.end_on IS NOT NULL AND p_today IS NOT NULL THEN
        v_el := greatest(0, least(100, (p_today - p.start_on + 1)::float8 / (p.end_on - p.start_on + 1) * 100));
    END IF;
    v_pace := CASE WHEN v_planned = 0 THEN NULL WHEN v_pct >= 100 THEN 'done' WHEN v_el IS NOT NULL AND v_pct < v_el - 25 THEN 'behind' ELSE 'ok' END;
    RETURN jsonb_build_object('planned', v_planned, 'done', v_done, 'pct', v_pct, 'elapsed_pct', v_el, 'pace', v_pace);
END $$;

-- Marca cuántas unidades de un entregable se entregaron en un mes (0 borra la fila). Devuelve lo que quedó guardado.
CREATE FUNCTION public.set_deliverable_done(p_deliverable_id uuid, p_period date, p_done integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_owner uuid; v_found boolean; v_period date;
BEGIN
    SELECT true, pr.owner_id INTO v_found, v_owner
      FROM public.project_deliverable d JOIN public.project pr ON pr.id = d.project_id
     WHERE d.id = p_deliverable_id AND d.tenant_id = v_tenant;
    IF v_found IS NOT TRUE THEN RAISE EXCEPTION 'El entregable no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF NOT (private.has_perm('proyectos:manage') OR v_owner IS NOT DISTINCT FROM v_me) THEN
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

-- Alertas: la versión anterior queda como private.current_alerts_hours; la nueva filtra las reglas de horas y suma los entregables atrasados.
ALTER FUNCTION public.current_alerts() RENAME TO current_alerts_hours;
ALTER FUNCTION public.current_alerts_hours() SET SCHEMA private;

CREATE FUNCTION public.current_alerts() RETURNS SETOF jsonb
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
                AND (x.owner_id = v_me OR 'proyectos:manage' = ANY (v_perms))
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

-- Misma regla que modulesForProfile (js/data/onboarding.js): Horas pasa a ser opcional y ningún perfil lo enciende.
CREATE OR REPLACE FUNCTION private.modules_for_profile(p jsonb) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
    v jsonb := private.normalize_agency_profile(p);
    v_s text[]; v_t text; v_rec text[] := '{}';
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    v_s := ARRAY(SELECT jsonb_array_elements_text(v -> 'services'));
    v_t := v ->> 'team_size';
    IF 'content' = ANY (v_s) THEN v_rec := v_rec || ARRAY['content', 'strategy']; END IF;
    IF 'branding' = ANY (v_s) THEN v_rec := v_rec || ARRAY['strategy', 'content']; END IF;
    IF 'consulting' = ANY (v_s) THEN v_rec := v_rec || ARRAY['strategy', 'proposals', 'reports']; END IF;
    IF 'ads' = ANY (v_s) OR 'seo' = ANY (v_s) THEN v_rec := v_rec || ARRAY['reports']; END IF;
    IF 'web' = ANY (v_s) THEN v_rec := v_rec || ARRAY['proposals']; END IF;
    IF v_t = '4-10' THEN v_rec := v_rec || ARRAY['capacity']; END IF;
    IF v_t IN ('11-30', '30+') THEN v_rec := v_rec || ARRAY['capacity', 'crm', 'proposals', 'reports']; END IF;
    RETURN ARRAY['home', 'clients', 'projects', 'tasks', 'invoices', 'expenses', 'team', 'agency', 'assistant', 'import']
        || ARRAY(SELECT m.id FROM unnest(ARRAY['time', 'crm', 'proposals', 'content', 'strategy', 'capacity', 'reports']) WITH ORDINALITY AS m(id, o)
                  WHERE m.id = ANY (v_rec) ORDER BY m.o);
END $$;

REVOKE ALL ON FUNCTION private.current_alerts_hours(), private.deliverable_progress(public.project, date, date), private.modules_for_profile(jsonb),
    public.set_deliverable_done(uuid, date, integer), public.current_alerts() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.current_alerts_hours(), private.deliverable_progress(public.project, date, date),
                 public.set_deliverable_done(uuid, date, integer), public.current_alerts() FROM anon';
    END IF;
END $$;
REVOKE ALL ON FUNCTION private.current_alerts_hours() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.current_alerts(), public.set_deliverable_done(uuid, date, integer) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
