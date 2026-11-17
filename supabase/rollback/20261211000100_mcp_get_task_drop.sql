-- Vuelta atrás de 20261211000100_mcp_get_task.sql: sin get_task en el MCP, list_tasks sin created_by / created_at / description_excerpt_text y
-- task.created sin detail.created_by (los task.created que ya están en la outbox no se tocan). No borra datos.
-- Se puede repetir; si no está aplicada, no hace nada.
BEGIN;
DO $rb$ BEGIN
    IF to_regprocedure('assistant.catalog_read_pre_get_task()') IS NOT NULL THEN
        DROP FUNCTION assistant.catalog_read();
        ALTER FUNCTION assistant.catalog_read_pre_get_task() RENAME TO catalog_read;
    END IF;
    IF to_regprocedure('assistant.t_list_tasks_pre_get_task(jsonb)') IS NOT NULL THEN
        DROP FUNCTION assistant.t_list_tasks(jsonb);
        ALTER FUNCTION assistant.t_list_tasks_pre_get_task(jsonb) RENAME TO t_list_tasks;
    END IF;
    DROP FUNCTION IF EXISTS assistant.t_get_task(jsonb);
    DROP FUNCTION IF EXISTS assistant.long_text(text);
END $rb$;

-- task.created como en 20261207000100_webhooks.sql (detail vacío)
DO $rb$ BEGIN
    IF to_regprocedure('private.webhook_task_created()') IS NOT NULL THEN
        EXECUTE $f$
CREATE OR REPLACE FUNCTION private.webhook_task_created() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task;
BEGIN
    SELECT * INTO v_t FROM public.task WHERE id = NEW.id;
    IF v_t.id IS NULL OR private.webhook_is_seed('task', v_t.id) THEN RETURN NULL; END IF;
    PERFORM private.webhook_task_emit(v_t, 'task.created', '{}'::jsonb, 'task.created:' || v_t.id, v_t.created_at, true);
    RETURN NULL;
END $$;
$f$;
    END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
