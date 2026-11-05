-- Vuelta atrás de 20261119000100_timesheets.sql: borra las semanas enviadas/aprobadas, las direcciones de calendario y la configuración
-- de horas de cada agencia (las horas no se tocan). Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regclass('public.time_entry') IS NOT NULL THEN DROP TRIGGER IF EXISTS c_time_entry_week_lock ON public.time_entry; END IF;
    IF to_regclass('public.tenant_settings') IS NOT NULL THEN
        ALTER TABLE public.tenant_settings DROP COLUMN IF EXISTS ask_hours_on_done, DROP COLUMN IF EXISTS timesheet_lock_days, DROP COLUMN IF EXISTS timesheet_approval;
    END IF;
END $$;
DROP FUNCTION IF EXISTS public.submit_timesheet(date);
DROP FUNCTION IF EXISTS public.reopen_timesheet(date, uuid);
DROP FUNCTION IF EXISTS public.review_timesheet(uuid, boolean, text);
DROP FUNCTION IF EXISTS private.time_entry_week_lock();
DROP FUNCTION IF EXISTS private.week_lock_msg(uuid, date);
DROP FUNCTION IF EXISTS private.day_month(date);
DROP FUNCTION IF EXISTS private.week_of(date);
DROP TABLE IF EXISTS public.member_calendar;
DROP FUNCTION IF EXISTS private.member_calendar_biu();
DROP TABLE IF EXISTS public.timesheet;
NOTIFY pgrst, 'reload schema';
COMMIT;
