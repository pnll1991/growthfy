-- Vuelta atrás de 20261209000100_mcp_limits.sql: los topes del MCP vuelven a 600 por hora (token de solo lectura), 120 por hora (token con
-- escritura), 60 escrituras por hora y 10000 por día por agencia, y el mensaje del tope de escrituras vuelve a decir «máximo 60 por hora».
-- No borra nada. Se puede repetir; si no está aplicada (o ya se volvió atrás 20261208000100), no hace nada.
BEGIN;
DO $rb$
DECLARE
    v_old constant text := $q$'Demasiados cambios seguidos (máximo 60 por hora). Probá de nuevo más tarde.'$q$;
    v_new constant text := $q$format('Demasiados cambios seguidos (máximo %s por hora). Probá de nuevo más tarde.', assistant.rate_limits() ->> 'writes_per_hour')$q$;
    v_fn regprocedure; v_def text; v_w text;
BEGIN
    IF to_regprocedure('assistant.rate_limits()') IS NULL THEN RETURN; END IF;   -- ya se volvió atrás 20261208000100 (o nunca se aplicó)
    EXECUTE $q$SELECT assistant.rate_limits() ->> 'writes_per_hour'$q$ INTO v_w;     -- dinámico: el esquema assistant puede no existir
    IF v_w IS DISTINCT FROM '1000' THEN RETURN; END IF;
    CREATE OR REPLACE FUNCTION assistant.rate_limits() RETURNS jsonb
    LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
        SELECT '{"read_token_per_hour": 600, "write_token_per_hour": 120, "writes_per_hour": 60, "tenant_per_day": 10000}'::jsonb
    $f$;
    FOREACH v_fn IN ARRAY ARRAY[to_regprocedure('assistant.gate_begin(text, text, jsonb)'), to_regprocedure('public.assistant_external_begin(text, text, jsonb)')] LOOP
        CONTINUE WHEN v_fn IS NULL;
        v_def := pg_get_functiondef(v_fn);
        IF position(v_new IN v_def) > 0 THEN EXECUTE replace(v_def, v_new, v_old); END IF;
    END LOOP;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
