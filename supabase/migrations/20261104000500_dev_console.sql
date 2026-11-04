-- Growthfy · consola de desarrollo: reportes de error de las personas (bug_report) y registro de errores de la app (app_log).
--
-- Cualquier persona con sesión puede ENVIAR un reporte o un log, solo con estas funciones (nunca con INSERT directo).
-- Solo las cuentas de app_developer (por email de Supabase Auth) los LEEN y cambian su estado, de TODAS las agencias: la consola es del
-- producto, no de una agencia. Agregar un desarrollador (CLI o SQL Editor): INSERT INTO public.app_developer (email) VALUES ('alguien@ejemplo.com');
-- Las funciones son SECURITY DEFINER (escriben tablas sin permisos de escritura para authenticated) con search_path vacío y verificaciones adentro.
-- Vuelta atrás: rollback/20261104000500_dev_console_drop.sql.

BEGIN;

CREATE TABLE public.app_developer (
    email      text PRIMARY KEY CHECK (email = lower(btrim(email))),
    created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.app_developer ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.is_app_developer() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT auth.uid() IS NOT NULL AND EXISTS (
        SELECT 1 FROM auth.users u JOIN public.app_developer d ON d.email = lower(u.email) WHERE u.id = auth.uid())
$$;

-- Nombre, email y agencia se guardan como eran al reportar: la consola los muestra aunque la persona cambie o se borre.
CREATE TABLE public.bug_report (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    auth_user_id   uuid,
    member_id      uuid,
    tenant_id      uuid,
    reporter_name  text,
    reporter_email text,
    tenant_name    text,
    message        text NOT NULL CHECK (length(message) BETWEEN 5 AND 4000),
    page           text CHECK (length(page) <= 200),
    context        jsonb NOT NULL DEFAULT '{}'::jsonb,
    status         text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_progress', 'resolved', 'discarded')),
    dev_note       text CHECK (length(dev_note) <= 4000)
);
CREATE INDEX bug_report_created_idx ON public.bug_report (created_at DESC);
CREATE INDEX bug_report_status_idx ON public.bug_report (status, created_at DESC);
CREATE INDEX bug_report_user_idx ON public.bug_report (auth_user_id, created_at DESC);
ALTER TABLE public.bug_report ENABLE ROW LEVEL SECURITY;
CREATE POLICY dev_read ON public.bug_report FOR SELECT TO authenticated USING ((SELECT public.is_app_developer()));

CREATE TABLE public.app_log (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at   timestamptz NOT NULL DEFAULT now(),
    level        text NOT NULL CHECK (level IN ('error', 'warn', 'info')),
    source       text NOT NULL CHECK (source ~ '^[a-z_]{2,20}$'),
    message      text NOT NULL CHECK (length(message) <= 2000),
    page         text CHECK (length(page) <= 200),
    detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
    auth_user_id uuid,
    tenant_id    uuid,
    user_name    text,
    tenant_name  text
);
CREATE INDEX app_log_created_idx ON public.app_log (created_at DESC);
CREATE INDEX app_log_user_idx ON public.app_log (auth_user_id, created_at DESC);
ALTER TABLE public.app_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY dev_read ON public.app_log FOR SELECT TO authenticated USING ((SELECT public.is_app_developer()));

REVOKE ALL ON public.app_developer, public.bug_report, public.app_log FROM PUBLIC, authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.app_developer, public.bug_report, public.app_log FROM anon'; END IF;
END $$;
GRANT SELECT ON public.bug_report, public.app_log TO authenticated;
GRANT ALL ON public.app_developer, public.bug_report, public.app_log TO service_role;

-- Enviar un reporte: hasta 10 por hora por persona; el contexto se limita a 32 kB.
CREATE OR REPLACE FUNCTION public.submit_bug_report(p_message text, p_page text DEFAULT NULL, p_context jsonb DEFAULT '{}'::jsonb) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_msg text := btrim(coalesce(p_message, ''));
    v_ctx jsonb := coalesce(p_context, '{}'::jsonb);
    v_user record;
    v_id uuid;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Tenés que iniciar sesión para reportar un error.' USING ERRCODE = '42501'; END IF;
    IF length(v_msg) < 5 THEN RAISE EXCEPTION 'Contanos un poco más: al menos 5 caracteres.' USING ERRCODE = '22023'; END IF;
    IF length(v_msg) > 4000 THEN RAISE EXCEPTION 'El mensaje es demasiado largo (máximo 4000 caracteres).' USING ERRCODE = '22023'; END IF;
    IF jsonb_typeof(v_ctx) <> 'object' OR pg_column_size(v_ctx) > 32768 THEN v_ctx := jsonb_build_object('note', 'contexto descartado: formato o tamaño inválido'); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('bug_report:' || v_uid::text, 0));
    IF (SELECT count(*) FROM public.bug_report WHERE auth_user_id = v_uid AND created_at > now() - interval '1 hour') >= 10 THEN
        RAISE EXCEPTION 'Enviaste muchos reportes seguidos. Probá de nuevo en un rato.' USING ERRCODE = '54000';
    END IF;
    SELECT m.id, m.name, m.tenant_id, t.name AS tenant_name, au.email INTO v_user
      FROM auth.users au
      LEFT JOIN public.member m ON m.auth_user_id = au.id
      LEFT JOIN public.tenant t ON t.id = m.tenant_id
     WHERE au.id = v_uid LIMIT 1;
    INSERT INTO public.bug_report (auth_user_id, member_id, tenant_id, reporter_name, reporter_email, tenant_name, message, page, context)
    VALUES (v_uid, v_user.id, v_user.tenant_id, v_user.name, v_user.email, v_user.tenant_name, v_msg, left(nullif(btrim(p_page), ''), 200), v_ctx)
    RETURNING id INTO v_id;
    RETURN v_id;
END $$;

-- Registrar un error de la app. Nunca falla: si se pasa del límite (60 cada 10 minutos) o los datos no sirven, se descarta.
-- Borra de a poco lo que tiene más de 30 días.
CREATE OR REPLACE FUNCTION public.log_client_event(p_level text, p_source text, p_message text, p_page text DEFAULT NULL, p_detail jsonb DEFAULT '{}'::jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_detail jsonb := coalesce(p_detail, '{}'::jsonb);
    v_user record;
BEGIN
    IF v_uid IS NULL OR p_level NOT IN ('error', 'warn', 'info') OR coalesce(p_source, '') !~ '^[a-z_]{2,20}$' OR btrim(coalesce(p_message, '')) = '' THEN RETURN; END IF;
    IF (SELECT count(*) FROM public.app_log WHERE auth_user_id = v_uid AND created_at > now() - interval '10 minutes') >= 60 THEN RETURN; END IF;
    IF jsonb_typeof(v_detail) <> 'object' OR pg_column_size(v_detail) > 16384 THEN v_detail := jsonb_build_object('note', 'detalle descartado: formato o tamaño inválido'); END IF;
    SELECT m.name, m.tenant_id, t.name AS tenant_name INTO v_user
      FROM public.member m LEFT JOIN public.tenant t ON t.id = m.tenant_id
     WHERE m.auth_user_id = v_uid LIMIT 1;
    INSERT INTO public.app_log (level, source, message, page, detail, auth_user_id, tenant_id, user_name, tenant_name)
    VALUES (p_level, p_source, left(btrim(p_message), 2000), left(nullif(btrim(p_page), ''), 200), v_detail, v_uid, v_user.tenant_id, v_user.name, v_user.tenant_name);
    IF random() < 0.02 THEN DELETE FROM public.app_log WHERE created_at < now() - interval '30 days'; END IF;
END $$;

-- Solo desarrolladores: estado y nota de un reporte.
CREATE OR REPLACE FUNCTION public.dev_update_bug_report(p_id uuid, p_status text, p_note text DEFAULT NULL) RETURNS public.bug_report
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_row public.bug_report;
BEGIN
    IF NOT public.is_app_developer() THEN RAISE EXCEPTION 'Solo los desarrolladores pueden cambiar un reporte.' USING ERRCODE = '42501'; END IF;
    IF p_status NOT IN ('new', 'in_progress', 'resolved', 'discarded') THEN RAISE EXCEPTION 'Estado inválido: %', p_status USING ERRCODE = '22023'; END IF;
    UPDATE public.bug_report SET status = p_status, dev_note = left(nullif(btrim(p_note), ''), 4000), updated_at = now()
     WHERE id = p_id RETURNING * INTO v_row;
    IF v_row.id IS NULL THEN RAISE EXCEPTION 'El reporte no existe.' USING ERRCODE = 'P0002'; END IF;
    RETURN v_row;
END $$;

-- Solo desarrolladores: borrar los logs anteriores a p_before (o todos). Devuelve cuántos borró.
CREATE OR REPLACE FUNCTION public.dev_clear_logs(p_before timestamptz DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer;
BEGIN
    IF NOT public.is_app_developer() THEN RAISE EXCEPTION 'Solo los desarrolladores pueden borrar los logs.' USING ERRCODE = '42501'; END IF;
    DELETE FROM public.app_log WHERE p_before IS NULL OR created_at < p_before;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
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
GRANT EXECUTE ON FUNCTION public.is_app_developer(), public.submit_bug_report(text, text, jsonb), public.log_client_event(text, text, text, text, jsonb),
    public.dev_update_bug_report(uuid, text, text), public.dev_clear_logs(timestamptz) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
