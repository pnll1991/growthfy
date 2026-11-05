-- Vuelta atrás de 20261118000100_import.sql: se pierde el registro de importaciones (ya no se pueden deshacer) y el número externo de las
-- facturas importadas. La regla «emitida ⇒ tiene número» vuelve como NOT VALID: las facturas históricas que ya estaban quedan como están. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.undo_import(uuid);
DROP FUNCTION IF EXISTS public.import_rows(uuid, text, jsonb);
DROP FUNCTION IF EXISTS public.import_begin(text, text);
DROP FUNCTION IF EXISTS private.import_row_error(int, text, text);
DROP FUNCTION IF EXISTS private.import_close(uuid);
DROP FUNCTION IF EXISTS private.import_blocker(uuid);
DROP FUNCTION IF EXISTS private.import_ids(uuid, text);
DROP FUNCTION IF EXISTS private.import_undoable(uuid);
DROP FUNCTION IF EXISTS private.import_track(uuid, text, uuid[]);
DROP FUNCTION IF EXISTS private.import_own_batch(uuid);
DROP FUNCTION IF EXISTS private.import_open(text, text);
DROP TABLE IF EXISTS public.import_row;
DROP TABLE IF EXISTS public.import_batch;
DROP FUNCTION IF EXISTS private.import_manage_ok(text);
DROP FUNCTION IF EXISTS private.import_kind_ok(text);
DO $$ BEGIN
    IF to_regclass('public.invoice') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS b_invoice_external_guard ON public.invoice;
        DROP INDEX IF EXISTS public.invoice_tenant_external_uniq;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'invoice' AND column_name = 'external_number') THEN
            ALTER TABLE public.invoice DROP CONSTRAINT IF EXISTS invoice_number_when_issued;
            ALTER TABLE public.invoice DROP COLUMN external_number;
            ALTER TABLE public.invoice ADD CONSTRAINT invoice_number_when_issued
                CHECK (status = 'draft' OR (number IS NOT NULL AND issue_date IS NOT NULL AND fx_rate IS NOT NULL)) NOT VALID;
        END IF;
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.invoice_external_guard();
NOTIFY pgrst, 'reload schema';
COMMIT;
