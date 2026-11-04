-- Vuelta atrás de 20261105000100_phase2_schema.sql: borra las tablas de Fase 2 (¡y sus datos!), las actividades de oportunidades,
-- vuelve activity a «solo de cliente», quita los permisos nuevos de roles y personas, vuelve el catálogo de Fase 1 (orden incluido) y
-- create_agency con los presets de Fase 1. Aplicar antes las vueltas atrás posteriores (orden inverso). Se puede repetir sin errores.
BEGIN;
DO $rb$
DECLARE v_new text[] := ARRAY['crm:view', 'crm:manage', 'contenidos:view', 'contenidos:manage', 'capacidad:manage', 'crm:*', 'contenidos:*', 'capacidad:*'];
BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP TABLE IF EXISTS private.portal_action, private.proposal_counter;
    END IF;
    DROP TABLE IF EXISTS public.allocation, public.kpi_snapshot, public.share_link, public.content_comment, public.content_item, public.proposal_item, public.proposal CASCADE;

    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'activity' AND column_name = 'deal_id') THEN
        DELETE FROM public.activity WHERE deal_id IS NOT NULL AND client_id IS NULL;
        DROP TRIGGER IF EXISTS c_activity_deal_touch ON public.activity;
        DROP POLICY IF EXISTS activity_read ON public.activity;
        DROP POLICY IF EXISTS activity_insert ON public.activity;
        DROP POLICY IF EXISTS activity_update ON public.activity;
        DROP POLICY IF EXISTS activity_delete ON public.activity;
        CREATE POLICY module_read ON public.activity FOR SELECT TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('clientes:view')));
        CREATE POLICY module_insert ON public.activity FOR INSERT TO authenticated WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('clientes:manage')));
        CREATE POLICY module_update ON public.activity FOR UPDATE TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('clientes:manage'))) WITH CHECK (tenant_id = (SELECT private.current_tenant()));
        CREATE POLICY module_delete ON public.activity FOR DELETE TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('clientes:manage')));
        DROP TRIGGER IF EXISTS a_same_tenant ON public.activity;
        CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.activity FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'author_id:member');
        ALTER TABLE public.activity DROP CONSTRAINT IF EXISTS activity_one_parent;
        ALTER TABLE public.activity DROP COLUMN deal_id;
        ALTER TABLE public.activity ALTER COLUMN client_id SET NOT NULL;
    END IF;
    DROP TABLE IF EXISTS public.deal CASCADE;

    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.activity_deal_touch();
        DROP FUNCTION IF EXISTS private.deal_biu();
        DROP FUNCTION IF EXISTS private.deal_bd();
        DROP FUNCTION IF EXISTS private.proposal_biud();
        DROP FUNCTION IF EXISTS private.proposal_item_biud();
        DROP FUNCTION IF EXISTS private.proposal_item_aiud();
        DROP FUNCTION IF EXISTS private.content_item_biu();
        DROP FUNCTION IF EXISTS private.content_comment_bi();
        DROP FUNCTION IF EXISTS private.share_link_biu();
        DROP FUNCTION IF EXISTS private.kpi_snapshot_normalize();
        DROP FUNCTION IF EXISTS private.allocation_biu();
        DROP FUNCTION IF EXISTS private.next_proposal_number(uuid);
        DROP FUNCTION IF EXISTS private.client_is_internal(uuid);
        DROP FUNCTION IF EXISTS private.proposal_sum(uuid, text);
        DROP FUNCTION IF EXISTS private.deal_client(uuid);
        DROP FUNCTION IF EXISTS private.share_perm(text, text);
        DROP FUNCTION IF EXISTS private.new_token();
        DROP FUNCTION IF EXISTS private.stage_probability(text);
    END IF;

    IF to_regclass('public.role') IS NOT NULL THEN
        UPDATE public.role SET perms = ARRAY(SELECT p FROM unnest(perms) WITH ORDINALITY AS x(p, o) WHERE NOT p = ANY (v_new) ORDER BY o) WHERE perms && v_new;
        UPDATE public.member SET grants = ARRAY(SELECT p FROM unnest(grants) WITH ORDINALITY AS x(p, o) WHERE NOT p = ANY (v_new) ORDER BY o),
                                 denies = ARRAY(SELECT p FROM unnest(denies) WITH ORDINALITY AS x(p, o) WHERE NOT p = ANY (v_new) ORDER BY o)
         WHERE grants && v_new OR denies && v_new;
    END IF;
    IF to_regclass('public.rbac_permission') IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM public.rbac_permission WHERE code = 'crm:view') THEN
        DELETE FROM public.rbac_permission WHERE code = ANY (v_new);
        UPDATE public.rbac_permission SET sort = sort + 1000;
        UPDATE public.rbac_permission r SET sort = x.sort
          FROM (VALUES ('clientes:view', 1), ('clientes:manage', 2), ('proyectos:view', 3), ('proyectos:manage', 4), ('tareas:view', 5), ('tareas:manage', 6),
                       ('horas:own', 7), ('horas:view_all', 8), ('horas:manage_all', 9), ('gastos:view', 10), ('gastos:manage', 11), ('facturacion:view', 12),
                       ('facturacion:manage', 13), ('finanzas:view', 14), ('equipo:view', 15), ('equipo:manage', 16), ('agencia:manage', 17)) AS x(code, sort)
         WHERE r.code = x.code;
      END IF;
    END IF;
    IF to_regprocedure('public.create_agency(text, text)') IS NOT NULL THEN
        EXECUTE $fn$CREATE OR REPLACE FUNCTION public.create_agency(p_name text, p_member_name text) RETURNS uuid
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
    -- Roles de fábrica: los mismos nombres y permisos que PRESETS en js/rbac.js (lo verifica tests/rbac.test.mjs).
    INSERT INTO public.role (tenant_id, name, preset, perms) VALUES
        (v_tenant, 'Dueño / Dirección', 'OWNER', ARRAY['*']),
        (v_tenant, 'Account manager', 'ACCOUNT', ARRAY['clientes:*', 'proyectos:*', 'tareas:*', 'horas:view_all', 'gastos:view', 'facturacion:view', 'equipo:view']),
        (v_tenant, 'Especialista', 'SPECIALIST', ARRAY['clientes:view', 'proyectos:view', 'tareas:view', 'horas:own', 'equipo:view']),
        (v_tenant, 'Administración y finanzas', 'FINANCE', ARRAY['clientes:view', 'proyectos:view', 'horas:view_all', 'gastos:*', 'facturacion:*', 'finanzas:view', 'equipo:view']),
        (v_tenant, 'Solo lectura', 'VIEWER', ARRAY['clientes:view', 'proyectos:view', 'tareas:view', 'equipo:view']);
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
END $$;$fn$;
    END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
