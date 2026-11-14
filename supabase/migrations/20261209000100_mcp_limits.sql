-- Growthfy · límites del MCP más altos (docs/DATA-MODEL.md → «Límites de uso»).
--   * Lecturas: 5000 llamadas por hora por token, tenga o no permiso de escritura (antes: 600 el de solo lectura y 120 el de escritura).
--     Así un bot con un token de escritura (Growthfy Watch) puede leer en ráfagas como uno de solo lectura.
--   * Escrituras: 1000 por hora por token (antes: 60). Siguen solo para tokens con escritura (write_not_allowed no cambia).
--   * Agencia: 50000 llamadas por día (antes: 10000).
-- Los topes viven en assistant.rate_limits() (20261208000100_mcp_watch_reads.sql), que lee assistant.rate_check y las dos compuertas. Las compuertas
-- (assistant.gate_begin y public.assistant_external_begin) tenían el «máximo 60 por hora» escrito en el mensaje: ahora sale de rate_limits().
-- Se reemplazan en su lugar (CREATE OR REPLACE: conservan dueño y permisos); no se crea ni se borra ninguna función ni ningún dato.
-- Vuelta atrás: rollback/20261209000100_mcp_limits_drop.sql (vuelve a 600 / 120 / 60 / 10000).

BEGIN;

CREATE OR REPLACE FUNCTION assistant.rate_limits() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT '{"read_token_per_hour": 5000, "write_token_per_hour": 5000, "writes_per_hour": 1000, "tenant_per_day": 50000}'::jsonb
$$;

-- El mensaje del tope de escrituras, con el número de rate_limits() en vez de un 60 fijo.
DO $mig$
DECLARE
    v_old constant text := $q$'Demasiados cambios seguidos (máximo 60 por hora). Probá de nuevo más tarde.'$q$;
    v_new constant text := $q$format('Demasiados cambios seguidos (máximo %s por hora). Probá de nuevo más tarde.', assistant.rate_limits() ->> 'writes_per_hour')$q$;
    v_fn regprocedure; v_def text;
BEGIN
    FOREACH v_fn IN ARRAY ARRAY['assistant.gate_begin(text, text, jsonb)'::regprocedure, 'public.assistant_external_begin(text, text, jsonb)'::regprocedure] LOOP
        v_def := pg_get_functiondef(v_fn);
        IF position(v_old IN v_def) = 0 THEN RAISE EXCEPTION 'mcp_limits: % no tiene el mensaje esperado del tope de escrituras', v_fn; END IF;
        EXECUTE replace(v_def, v_old, v_new);
    END LOOP;
END $mig$;

NOTIFY pgrst, 'reload schema';

COMMIT;
