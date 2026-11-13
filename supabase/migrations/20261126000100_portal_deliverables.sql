-- Growthfy · el portal del cliente sin horas (docs/DATA-MODEL.md → «Entregables»):
--   * portal_get / portal_act (private.portal_payload) suman `agency.hours_enabled` y, por proyecto, `deliverables`
--     ({ planned, done, pct, items: [{ name, quantity, done }] }; null si el proyecto no tiene entregables).
--   * Si la agencia apagó el módulo Horas, el cliente no recibe horas: `included`, `used` y `available` de cada proyecto van en null,
--     igual que `hours_minutes` y `rollover` de los ítems de una propuesta.
-- La versión anterior queda como private.portal_payload_base; la nueva la envuelve (misma regla que js/portal/model.js → buildPortal).
-- Vuelta atrás: rollback/20261126000100_portal_deliverables_drop.sql.

BEGIN;

-- Entregables de un proyecto para el cliente: mensual, lo entregado en el mes; puntual, lo entregado hasta el mes. Sin ritmo ni personas.
CREATE FUNCTION private.portal_deliverables(p_project uuid, p_period date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT CASE WHEN count(*) = 0 THEN NULL ELSE jsonb_build_object(
               'planned', sum(d.quantity), 'done', sum(x.done), 'pct', sum(least(x.done, d.quantity))::float8 / sum(d.quantity) * 100,
               'items', jsonb_agg(jsonb_build_object('name', d.name, 'quantity', d.quantity, 'done', x.done) ORDER BY d.position, d.name, d.id)) END
      FROM public.project_deliverable d JOIN public.project p ON p.id = d.project_id
      CROSS JOIN LATERAL (SELECT coalesce(sum(l.done), 0)::bigint AS done FROM public.deliverable_log l
                           WHERE l.deliverable_id = d.id AND CASE WHEN p.kind = 'retainer' THEN l.period = p_period ELSE l.period <= p_period END) x
     WHERE d.project_id = p_project
$$;

ALTER FUNCTION private.portal_payload(public.share_link) RENAME TO portal_payload_base;

CREATE FUNCTION private.portal_payload(p_link public.share_link) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    j jsonb := private.portal_payload_base(p_link);
    v_set public.tenant_settings := private.settings_of(p_link.tenant_id);
    v_hours boolean;
    v_period date := private.period_of(private.tenant_today(p_link.tenant_id));
BEGIN
    v_hours := v_set.enabled_modules IS NULL OR 'time' = ANY (v_set.enabled_modules);
    j := jsonb_set(j, '{agency,hours_enabled}', to_jsonb(v_hours));
    IF jsonb_typeof(j -> 'projects') = 'array' THEN
        j := jsonb_set(j, '{projects}', (
            SELECT coalesce(jsonb_agg((CASE WHEN v_hours THEN e.pr ELSE e.pr || '{"included":null,"used":null,"available":null}'::jsonb END)
                                      || jsonb_build_object('deliverables', private.portal_deliverables((e.pr ->> 'id')::uuid, v_period)) ORDER BY e.ord), '[]'::jsonb)
              FROM jsonb_array_elements(j -> 'projects') WITH ORDINALITY AS e(pr, ord)));
    END IF;
    IF NOT v_hours AND jsonb_typeof(j #> '{proposal,items}') = 'array' THEN
        j := jsonb_set(j, '{proposal,items}', (
            SELECT coalesce(jsonb_agg(e.it || '{"hours_minutes":null}'::jsonb || CASE WHEN e.it ? 'rollover' THEN '{"rollover":null}'::jsonb ELSE '{}'::jsonb END ORDER BY e.ord), '[]'::jsonb)
              FROM jsonb_array_elements(j #> '{proposal,items}') WITH ORDINALITY AS e(it, ord)));
    END IF;
    RETURN j;
END $$;

REVOKE ALL ON FUNCTION private.portal_payload(public.share_link), private.portal_payload_base(public.share_link), private.portal_deliverables(uuid, date) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.portal_payload(public.share_link), private.portal_payload_base(public.share_link), private.portal_deliverables(uuid, date) FROM anon, authenticated';
    END IF;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
