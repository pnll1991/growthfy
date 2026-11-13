-- Vuelta atrás de 20261129000100_assistant_deliverables.sql: el asistente vuelve a los catálogos anteriores, sin herramientas de entregables. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS assistant.t_create_deliverable(jsonb);
DROP FUNCTION IF EXISTS assistant.t_set_deliverable_done(jsonb);
DROP FUNCTION IF EXISTS assistant.resolve_deliverable(text, uuid);
DROP FUNCTION IF EXISTS assistant.t_list_deliverables(jsonb);
DO $$ BEGIN
    IF to_regprocedure('assistant.catalog_read_base()') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS assistant.catalog_read();
        ALTER FUNCTION assistant.catalog_read_base() RENAME TO catalog_read;
    END IF;
    IF to_regprocedure('assistant.catalog_write_base()') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS assistant.catalog_write();
        ALTER FUNCTION assistant.catalog_write_base() RENAME TO catalog_write;
    END IF;
    IF to_regprocedure('private.deliverable_progress(public.project, date, date)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION private.deliverable_progress(public.project, date, date) FROM authenticated;
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
