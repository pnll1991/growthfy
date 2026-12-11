BEGIN;
DROP FUNCTION IF EXISTS public.save_invoice_draft(uuid, jsonb, jsonb, uuid[]);
ALTER TABLE IF EXISTS public.invoice_line DROP COLUMN IF EXISTS line_no;
DO $$ BEGIN
    IF to_regclass('public.expense') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS c_expense_invoice_guard ON public.expense;
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.expense_invoice_guard();
NOTIFY pgrst, 'reload schema';
COMMIT;
