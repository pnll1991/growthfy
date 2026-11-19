-- Vuelta atrás de 20261218000200_own_rates.sql: cada persona vuelve a leer su fila de member (con sus tarifas) y current_context las devuelve. Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regclass('public.member') IS NULL THEN RETURN; END IF;
    DROP POLICY IF EXISTS member_read ON public.member;
    EXECUTE $f$
CREATE POLICY member_read ON public.member FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('finanzas:view')) OR (SELECT private.has_perm('equipo:manage')) OR auth_user_id = (SELECT auth.uid())));
$f$;
    EXECUTE $f$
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
    SELECT to_jsonb(m) || jsonb_build_object('role_name', r.name), m.tenant_id INTO v_member, v_tenant
      FROM public.member m JOIN public.role r ON r.id = m.role_id WHERE m.id = v_me;
    RETURN jsonb_build_object(
        'member', v_member,
        'tenant', (SELECT to_jsonb(t) FROM public.tenant t WHERE t.id = v_tenant),
        'settings', (SELECT to_jsonb(s) FROM public.tenant_settings s WHERE s.tenant_id = v_tenant),
        'permissions', to_jsonb(private.my_perms()));
END $$;
$f$;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
