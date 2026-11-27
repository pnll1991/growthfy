-- Vuelta atrás de 20261219000100_mcp_delete_tasks.sql: el MCP deja de ofrecer delete_task / delete_tasks y borrar una tarea ya no le avisa
-- task.ai_canceled al agente que la tenía. Las claves content_item.task_id / time_entry.task_id quedan en ON DELETE SET NULL (como en el
-- esquema de siempre). No devuelve las tareas que se hayan borrado. Se puede repetir; si no está aplicada, no hace nada.
BEGIN;
DO $rb$ BEGIN
    IF to_regprocedure('assistant.catalog_write_pre_delete_tasks()') IS NOT NULL THEN
        DROP FUNCTION assistant.catalog_write();
        ALTER FUNCTION assistant.catalog_write_pre_delete_tasks() RENAME TO catalog_write;
    END IF;
    DROP FUNCTION IF EXISTS assistant.t_delete_task(jsonb);
    DROP FUNCTION IF EXISTS assistant.t_delete_tasks(jsonb);
    DROP FUNCTION IF EXISTS assistant.delete_tasks_run(uuid[], boolean);
    DROP FUNCTION IF EXISTS assistant.delete_tasks_guard();
    DROP FUNCTION IF EXISTS private.task_delete_links(uuid[]);
    DROP TRIGGER IF EXISTS z_task_deleted_ai ON public.task;
    DROP FUNCTION IF EXISTS private.task_deleted_ai();
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
