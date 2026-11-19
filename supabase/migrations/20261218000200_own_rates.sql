-- Growthfy · las tarifas propias tampoco (docs/DATA-MODEL.md → «Acceso sin montos»). Equipo ya decía «los costos y tarifas por hora los ven
-- solo quienes administran», pero la base le dejaba a cada persona leer los suyos (su fila de member y current_context). Ahora:
--   * member (la tabla, con cost_rate_cents y bill_rate_cents) se lee solo con finanzas:view o equipo:manage; el resto lee member_public, también
--     para su propia fila (sin costo y, desde 20261218000100, sin tarifa de venta).
--   * current_context lee la fila propia con private.member_row y no devuelve cost_rate_cents ni bill_rate_cents sin esos permisos.
-- Las horas siguen tomando la tarifa vigente de cada persona (el disparador de time_entry usa private.member_row).
-- Vuelta atrás: rollback/20261218000200_own_rates_drop.sql.

BEGIN;

DROP POLICY member_read ON public.member;
CREATE POLICY member_read ON public.member FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('finanzas:view')) OR (SELECT private.has_perm('equipo:manage'))));

CREATE OR REPLACE FUNCTION public.current_context() RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_me uuid := private.current_member(); v_member jsonb; v_tenant uuid;
BEGIN
    IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Tenés que iniciar sesión.' USING ERRCODE = '42501'; END IF;
    IF v_me IS NULL THEN
        IF (SELECT m.active FROM private.member_by_auth(auth.uid()) m) IS FALSE THEN
            RAISE EXCEPTION 'Tu usuario está desactivado en la agencia. Pedile a quien la administra que lo reactive.' USING ERRCODE = '42501';
        END IF;
        RETURN jsonb_build_object('member', NULL, 'tenant', NULL, 'settings', NULL, 'permissions', '[]'::jsonb);
    END IF;
    -- la fila propia por private.member_row (member ya no se lee entera sin finanzas:view ni equipo:manage) y sin las tarifas si no las ve
    SELECT (to_jsonb(m) - CASE WHEN private.has_perm('finanzas:view') OR private.has_perm('equipo:manage') THEN '{}'::text[]
                               ELSE ARRAY['cost_rate_cents', 'bill_rate_cents'] END) || jsonb_build_object('role_name', r.name), m.tenant_id
      INTO v_member, v_tenant
      FROM private.member_row(v_me) m JOIN public.role r ON r.id = m.role_id WHERE m.id = v_me;
    RETURN jsonb_build_object(
        'member', v_member,
        'tenant', (SELECT to_jsonb(t) FROM public.tenant t WHERE t.id = v_tenant),
        'settings', (SELECT to_jsonb(s) FROM public.tenant_settings s WHERE s.tenant_id = v_tenant),
        'permissions', to_jsonb(private.my_perms()));
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
