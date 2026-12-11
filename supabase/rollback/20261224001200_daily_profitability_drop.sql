-- Retirar antes el cliente web que llama a agency_profitability. No modifica datos.
BEGIN;
DROP FUNCTION IF EXISTS public.agency_profitability(date, date, uuid, uuid);
DO $rb$
DECLARE
    old_pair constant text := $q$'revenue_cents', v_prof -> 'revenue'$q$;
    new_pair constant text := $q$'missing_rates', v_prof -> 'missing_rates', 'revenue_cents', v_prof -> 'revenue'$q$;
    fn regprocedure; def text; pair record;
BEGIN
    IF to_regprocedure('private.profitability_pre_daily_fx(uuid, uuid[], date, text, text)') IS NULL THEN RETURN; END IF;
    FOREACH fn IN ARRAY ARRAY[to_regprocedure('private.agency_metrics_pre_owners(date)'), to_regprocedure('public.agency_reports(date,date)')] LOOP
        CONTINUE WHEN fn IS NULL;
        def := pg_get_functiondef(fn);
        IF position(new_pair IN def) > 0 THEN EXECUTE replace(def, new_pair, old_pair); END IF;
    END LOOP;
    fn := to_regprocedure('public.agency_reports(date,date)');
    IF fn IS NOT NULL THEN
        def := pg_get_functiondef(fn);
        -- El resultado completo del mes se conserva. La tabla y el CSV muestran los montos a la fecha.
        FOR pair IN SELECT * FROM (VALUES
            ('v_rev bigint; v_margin bigint;', ' v_deferred bigint;'),
            ('v_rev := 0; v_margin := 0;', ' v_deferred := 0;'),
        ($q$v_rev := v_rev + (r ->> 'revenue')::bigint;$q$, $q$
            IF v_per = v_now THEN
                v_deferred := (r ->> 'revenue')::bigint -
                    (private.profit_to_date(v_tenant, v_cp, v_per, v_cur, v_base, r) ->> 'revenue_to_date')::bigint;
            END IF;$q$),
            ($q$'ltv_cents', v_ltv,$q$, $q$ 'revenue_to_date_cents', v_rev - v_deferred, 'margin_to_date_cents', v_margin - v_deferred,$q$)
        ) AS changes(anchor, addition) LOOP
            def := replace(def, pair.anchor || pair.addition, pair.anchor);
        END LOOP;
        EXECUTE def;
    END IF;
    DROP FUNCTION IF EXISTS private.profitability(uuid, uuid[], date, text, text, boolean);
    ALTER FUNCTION private.profitability_pre_daily_fx(uuid, uuid[], date, text, text) RENAME TO profitability;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
