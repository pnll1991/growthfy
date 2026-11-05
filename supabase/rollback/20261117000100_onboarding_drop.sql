-- Vuelta atrás de 20261117000100_onboarding.sql: se pierden el perfil de cada agencia, las preferencias de interfaz y el registro de qué datos
-- son de ejemplo (los datos de ejemplo quedan como datos comunes). create_agency vuelve a la versión de dos parámetros. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.remove_sample_data(boolean);
DROP FUNCTION IF EXISTS public.load_sample_data();
DROP FUNCTION IF EXISTS public.set_ui_pref(text, jsonb);
DROP FUNCTION IF EXISTS private.sample_track(uuid, text, uuid[]);
DROP FUNCTION IF EXISTS private.sample_label(text, int);
DROP TABLE IF EXISTS public.sample_record;
DROP TABLE IF EXISTS public.member_ui_pref;
DO $$ BEGIN
    IF to_regclass('public.tenant_settings') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS b_settings_profile_normalize ON public.tenant_settings;
        ALTER TABLE public.tenant_settings DROP COLUMN IF EXISTS agency_profile;
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.settings_profile_normalize();

-- create_agency de 20261105000100_phase2_schema.sql (dos parámetros), solo si la tabla de roles todavía existe.
DROP FUNCTION IF EXISTS public.create_agency(text, text, jsonb);
DO $do$ BEGIN
    IF to_regclass('public.role') IS NULL OR to_regprocedure('public.create_agency(text, text)') IS NOT NULL THEN RETURN; END IF;
    EXECUTE $fn$
CREATE FUNCTION public.create_agency(p_name text, p_member_name text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
    v_member_name text := btrim(regexp_replace(coalesce(p_member_name, ''), '\s+', ' ', 'g'));
    v_email text; v_tenant uuid; v_owner_role uuid; v_member uuid; v_client uuid; v_today date;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Tenés que iniciar sesión para crear una agencia.' USING ERRCODE = '42501'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('create_agency:' || v_uid::text, 0));
    IF EXISTS (SELECT 1 FROM public.member m WHERE m.auth_user_id = v_uid) THEN
        RAISE EXCEPTION 'Tu cuenta ya es parte de una agencia.' USING ERRCODE = '23505';
    END IF;
    IF length(v_name) NOT BETWEEN 2 AND 120 THEN RAISE EXCEPTION 'El nombre de la agencia necesita entre 2 y 120 caracteres.' USING ERRCODE = '22023'; END IF;
    IF length(v_member_name) NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'Tu nombre necesita entre 2 y 100 caracteres.' USING ERRCODE = '22023'; END IF;
    SELECT lower(u.email) INTO v_email FROM auth.users u WHERE u.id = v_uid;
    IF v_email IS NULL THEN RAISE EXCEPTION 'Tu cuenta no tiene email.' USING ERRCODE = '22023'; END IF;

    INSERT INTO public.tenant (name) VALUES (v_name) RETURNING id INTO v_tenant;
    INSERT INTO public.tenant_settings (tenant_id) VALUES (v_tenant);
    v_today := private.tenant_today(v_tenant);
    INSERT INTO public.role (tenant_id, name, preset, perms) VALUES
        (v_tenant, 'Dueño / Dirección', 'OWNER', ARRAY['*']),
        (v_tenant, 'Account manager', 'ACCOUNT', ARRAY['crm:*', 'clientes:*', 'proyectos:*', 'tareas:*', 'contenidos:*', 'horas:view_all', 'capacidad:manage', 'gastos:view', 'facturacion:view', 'equipo:view']),
        (v_tenant, 'Especialista', 'SPECIALIST', ARRAY['clientes:view', 'proyectos:view', 'tareas:view', 'contenidos:*', 'horas:own', 'equipo:view']),
        (v_tenant, 'Administración y finanzas', 'FINANCE', ARRAY['crm:view', 'clientes:view', 'proyectos:view', 'horas:view_all', 'gastos:*', 'facturacion:*', 'finanzas:view', 'equipo:view']),
        (v_tenant, 'Solo lectura', 'VIEWER', ARRAY['crm:view', 'clientes:view', 'proyectos:view', 'tareas:view', 'contenidos:view', 'equipo:view']);
    SELECT id INTO v_owner_role FROM public.role WHERE tenant_id = v_tenant AND preset = 'OWNER';
    INSERT INTO public.member (tenant_id, auth_user_id, name, email, role_id, is_owner)
    VALUES (v_tenant, v_uid, v_member_name, v_email, v_owner_role, true) RETURNING id INTO v_member;
    INSERT INTO public.client (tenant_id, name, tax_condition, country, currency, status, health, owner_id, industry, started_on, is_internal, notes)
    VALUES (v_tenant, left(v_name || ' (interno)', 160), 'RI', 'AR', 'ARS', 'active', 'good', v_member, 'Agencia', v_today, true,
            'Horas internas: comercial, administración, capacitación y marketing propio. No cuenta como ingreso ni en el MRR.')
    RETURNING id INTO v_client;
    INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, pricing, start_on, owner_id)
    VALUES (v_tenant, v_client, 'Gestión interna', 'one_off', 'active', 'ARS', 0, 'fixed', v_today, v_member);
    RETURN v_tenant;
END $$;
$fn$;
    EXECUTE 'REVOKE ALL ON FUNCTION public.create_agency(text, text) FROM PUBLIC';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.create_agency(text, text) FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.create_agency(text, text) TO authenticated'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.create_agency(text, text) TO service_role'; END IF;
END $do$;

DROP FUNCTION IF EXISTS private.modules_for_profile(jsonb);
DROP FUNCTION IF EXISTS private.normalize_agency_profile(jsonb);
NOTIFY pgrst, 'reload schema';
COMMIT;
