-- Invitaciones pendientes de verdad: la invitación crea la cuenta de auth y carga member.auth_user_id en el acto, así que «sin auth_user_id»
-- no sirve para saber quién todavía no entró. Esta función mira auth.users (que el navegador no puede leer) y devuelve las personas
-- de la agencia de la sesión que nunca confirmaron ni iniciaron sesión. Solo ids: no expone nada de auth.users.
CREATE FUNCTION public.team_pending_invites() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT m.id FROM public.member m
      LEFT JOIN auth.users u ON u.id = m.auth_user_id
     WHERE m.tenant_id = private.current_tenant()
       AND (m.auth_user_id IS NULL OR (u.email_confirmed_at IS NULL AND u.last_sign_in_at IS NULL))
$$;
REVOKE ALL ON FUNCTION public.team_pending_invites() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.team_pending_invites() FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.team_pending_invites() TO authenticated'; END IF;
END $$;
NOTIFY pgrst, 'reload schema';
