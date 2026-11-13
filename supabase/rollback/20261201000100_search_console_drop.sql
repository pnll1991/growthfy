-- Vuelta atrás de 20261201000100_search_console.sql: saca el conector de Search Console (las conexiones de ese tipo se borran; los KPIs ya
-- guardados quedan, sin la marca de origen) y connection_service vuelve a la versión anterior. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.connection_sync_list();
DROP FUNCTION IF EXISTS public.connection_oauth_take(text);
DROP TABLE IF EXISTS private.connection_oauth_state;
DO $do$ BEGIN
    IF to_regclass('public.kpi_snapshot') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS c_kpi_snapshot_source ON public.kpi_snapshot;
        ALTER TABLE public.kpi_snapshot DROP COLUMN IF EXISTS source, DROP COLUMN IF EXISTS synced_at;
    END IF;
    IF to_regclass('public.connection') IS NOT NULL THEN
        DELETE FROM public.connection WHERE provider = 'search_console';
        ALTER TABLE public.connection DROP COLUMN IF EXISTS account_label, DROP COLUMN IF EXISTS last_sync_at, DROP COLUMN IF EXISTS last_sync_ok, DROP COLUMN IF EXISTS last_sync_message;
        EXECUTE $fn$
CREATE OR REPLACE FUNCTION public.connection_service(p_action text, p_tenant uuid, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    a jsonb := coalesce(p_args, '{}'::jsonb);
    v_c public.connection;
BEGIN
    IF p_tenant IS NULL OR NOT EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = p_tenant) THEN
        RAISE EXCEPTION 'La agencia no existe.' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_c FROM public.connection WHERE id = (a ->> 'connection_id')::uuid AND tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'La conexión no existe.' USING ERRCODE = 'P0002'; END IF;

    IF p_action = 'get' THEN
        RETURN jsonb_build_object('connection', to_jsonb(v_c), 'token_enc', (SELECT s.token_enc FROM private.connection_secret s WHERE s.connection_id = v_c.id));
    ELSIF p_action = 'set_secret' THEN
        IF coalesce(a ->> 'token_enc', '') = '' THEN RAISE EXCEPTION 'Falta el token.' USING ERRCODE = '23514'; END IF;
        INSERT INTO private.connection_secret (connection_id, token_enc) VALUES (v_c.id, a ->> 'token_enc')
        ON CONFLICT (connection_id) DO UPDATE SET token_enc = EXCLUDED.token_enc, updated_at = now();
        UPDATE public.connection SET secret_set_at = now(), secret_hint = left(a ->> 'hint', 12), last_check_at = NULL, last_check_ok = NULL, last_check_message = NULL
         WHERE id = v_c.id RETURNING * INTO v_c;
        RETURN jsonb_build_object('connection', to_jsonb(v_c));
    ELSIF p_action = 'set_check' THEN
        UPDATE public.connection SET last_check_at = now(), last_check_ok = coalesce((a ->> 'ok')::boolean, false), last_check_message = left(a ->> 'message', 400),
               tools = CASE WHEN jsonb_typeof(a -> 'tools') = 'array' THEN a -> 'tools' ELSE tools END
         WHERE id = v_c.id RETURNING * INTO v_c;
        RETURN jsonb_build_object('connection', to_jsonb(v_c));
    END IF;
    RAISE EXCEPTION 'Acción desconocida.' USING ERRCODE = '22023';
END $$;
        $fn$;
    END IF;
END $do$;
DROP FUNCTION IF EXISTS private.kpi_snapshot_source();
NOTIFY pgrst, 'reload schema';
COMMIT;
