-- Barrido sin montos (20261218000100_no_money): con datos de todo tipo (facturas, cobros, gastos, horas con tarifas, oportunidades, propuestas,
-- fees y ajustes), alguien con el rol «Operaciones y contenido» no lee ningún monto de la agencia por ningún lado: ni en las tablas y vistas que
-- puede leer (cada columna con pinta de monto), ni en las RPC de lectura, ni en ninguna herramienta del MCP. Los KPIs de marketing de los
-- clientes (kpi_snapshot: inversión publicitaria y ventas atribuidas) y los tipos de cambio quedan fuera a propósito: no son plata de la agencia.
-- Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql
\ir _fixture_phase2.sql

CREATE TABLE t.leak (src text, detail text);
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.leak, t.tok TO anon, authenticated, service_role;
-- Claves con pinta de monto que tienen un número distinto de 0 en un JSON (a cualquier profundidad)
CREATE FUNCTION t.money_in(j jsonb) RETURNS text LANGUAGE sql AS $$
    SELECT string_agg(DISTINCT kv.key || '=' || kv.value::text, ', ')
      FROM jsonb_path_query(coalesce(j, '{}'::jsonb), 'strict $.** ? (@.type() == "object")') o(obj)
     CROSS JOIN LATERAL jsonb_each(o.obj) kv
     WHERE kv.key ~* '(cents|amount|price|^fee|_fee|balance|mrr|margin|revenue|^cost|cost_rate|bill_rate|hourly_rate|labor|profit|receivable|collected|realization)'
       AND kv.key !~* '(minutes|_pct$|currency)'
       AND jsonb_typeof(kv.value) = 'number' AND kv.value::text NOT IN ('0', '0.0')
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- Olga: operaciones y contenido (con tarifas propias cargadas, como cualquiera del equipo)
INSERT INTO auth.users (id, email) VALUES (t.u(107), 'olga@norte.test');
INSERT INTO public.member (tenant_id, auth_user_id, name, email, role_id, title, cost_rate_cents, bill_rate_cents, rate_currency, weekly_capacity_minutes)
VALUES (t.id('A'), t.u(107), 'Olga Operaciones', 'olga@norte.test', t.id('role_OPS'), 'Contenido', 400000, 1800000, 'ARS', 2400);
SELECT t.set_id('a7', (SELECT id FROM public.member WHERE auth_user_id = t.u(107)));
SELECT t.set_id('uid_a7', t.u(107));
-- un puntual por hora (tarifa por hora) y horas de Olga en p1
INSERT INTO public.project (tenant_id, client_id, name, kind, currency, fee_cents, pricing, hourly_rate_cents, hours_budget_minutes, start_on, owner_id)
VALUES (t.id('A'), t.id('c1'), 'Landing por hora', 'one_off', 'ARS', 0, 'hourly', 2500000, 600, '2026-10-01', t.id('a7'));
INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes, billable) VALUES (t.id('A'), t.id('a7'), t.id('p1'), '2026-11-10', 120, true);
SELECT t.ok((SELECT count(*) FROM public.invoice WHERE tenant_id = t.id('A')) > 0 AND (SELECT count(*) FROM public.expense WHERE tenant_id = t.id('A')) > 0
            AND (SELECT count(*) FROM public.deal WHERE tenant_id = t.id('A')) > 0 AND (SELECT count(*) FROM public.project_fee WHERE tenant_id = t.id('A')) > 0,
            'hay facturas, gastos, oportunidades y fees para filtrar');

-- ================================================================= tablas y vistas: cada columna con pinta de monto que pueda leer
SELECT t.as_m('a7');
DO $$
DECLARE r record; n bigint;
BEGIN
    FOR r IN SELECT x.tab, x.col FROM (
               SELECT cl.oid, cl.relname::text AS tab, a.attname::text AS col, a.attnum
                 FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace AND ns.nspname = 'public'
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = cl.oid AND a.attnum > 0 AND NOT a.attisdropped
                WHERE cl.relkind IN ('r', 'v', 'p')
                  AND a.attname ~* '(cents|amount|price|fee|balance|mrr|margin|revenue|cost|rate|total|profit)'
                  AND a.attname !~* '(minutes|_pct$|currency|rollover)'
                  AND cl.relname NOT IN ('kpi_snapshot', 'fx_rate', 'rbac_permission')) x
              WHERE has_table_privilege(x.oid, 'SELECT') AND has_column_privilege(x.oid, x.attnum, 'SELECT')
              ORDER BY 1, 2 LOOP
        BEGIN
            EXECUTE format('SELECT count(*) FROM public.%I WHERE %I IS NOT NULL AND %I::text NOT IN (''0'', ''0.00'')', r.tab, r.col, r.col) INTO n;
            IF n > 0 THEN INSERT INTO t.leak VALUES ('tabla ' || r.tab, r.col || ' (' || n || ' filas)'); END IF;
        EXCEPTION WHEN insufficient_privilege THEN NULL;   -- RLS o privilegio: no lo lee, que es lo que se busca
        END;
    END LOOP;
END $$;

-- ================================================================= RPC de lectura
DO $$
DECLARE v jsonb; v_m text;
BEGIN
    v := to_jsonb(public.current_context());
    IF t.money_in(v) IS NOT NULL THEN INSERT INTO t.leak VALUES ('current_context', t.money_in(v)); END IF;
    SELECT coalesce(jsonb_agg(a), '[]') INTO v FROM public.current_alerts() a;
    IF t.money_in(v) IS NOT NULL THEN INSERT INTO t.leak VALUES ('current_alerts', t.money_in(v)); END IF;
    IF EXISTS (SELECT 1 FROM public.current_alerts() a WHERE a::text ~ '(\$|ARS|USD) ?[0-9]') THEN
        INSERT INTO t.leak SELECT 'current_alerts (texto)', a ->> 'title' || ' · ' || (a ->> 'detail') FROM public.current_alerts() a WHERE a::text ~ '(\$|ARS|USD) ?[0-9]';
    END IF;
    v := public.list_ai_agents();
    IF t.money_in(v) IS NOT NULL THEN INSERT INTO t.leak VALUES ('list_ai_agents', t.money_in(v)); END IF;
    SELECT coalesce(jsonb_agg(r), '[]') INTO v FROM public.retainer_periods(t.id('p1'), '2026-09-01', '2026-11-01') r;
    IF t.money_in(v) IS NOT NULL THEN INSERT INTO t.leak VALUES ('retainer_periods', t.money_in(v)); END IF;
    SELECT coalesce(jsonb_agg(r), '[]') INTO v FROM public.project_usage('2026-01-01', '2026-12-31') r;
    IF t.money_in(v) IS NOT NULL THEN INSERT INTO t.leak VALUES ('project_usage', t.money_in(v)); END IF;
    BEGIN PERFORM public.agency_metrics('2026-11-01'); INSERT INTO t.leak VALUES ('agency_metrics', 'se pudo llamar');
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM public.agency_reports('2026-06-01', '2026-11-30'); INSERT INTO t.leak VALUES ('agency_reports', 'se pudo llamar');
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM public.project_money(); INSERT INTO t.leak VALUES ('project_money', 'se pudo llamar');
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

-- ================================================================= todas las herramientas del MCP
INSERT INTO t.tok VALUES ('a7', public.create_assistant_token('a7') ->> 'token');
SELECT t.as_anon();
DO $$
DECLARE v_tok text := (SELECT token FROM t.tok WHERE k = 'a7'); r record; v jsonb; v_args jsonb; n int := 0;
BEGIN
    FOR r IN SELECT e ->> 'name' AS name FROM jsonb_array_elements(public.assistant_tools_for(v_tok)) e ORDER BY 1 LOOP
        v_args := CASE r.name
            WHEN 'get_client_overview' THEN '{"client":"Cliente Uno"}'
            WHEN 'get_project' THEN jsonb_build_object('project', t.id('p1'))
            WHEN 'get_task' THEN '{}'
            WHEN 'list_deliverables' THEN '{}'
            ELSE '{}' END::jsonb;
        v := public.assistant_call(v_tok, r.name, v_args); n := n + 1;
        IF t.money_in(v -> 'data') IS NOT NULL THEN INSERT INTO t.leak VALUES ('MCP ' || r.name, t.money_in(v -> 'data')); END IF;
        IF r.name IN ('get_agency_summary', 'list_overdue_invoices', 'get_pipeline_summary') AND v ->> 'ok' = 'true' THEN
            INSERT INTO t.leak VALUES ('MCP ' || r.name, 'respondió (debería estar prohibida)');
        END IF;
    END LOOP;
    IF n < 20 THEN INSERT INTO t.leak VALUES ('MCP', 'solo se probaron ' || n || ' herramientas'); END IF;
END $$;

-- ================================================================= «Toca ajustar el fee»: solo para quien ve los fees
SELECT t.as_postgres();
UPDATE public.project SET owner_id = t.id('a7') WHERE id = t.id('p2');
SELECT t.as_m('a7');
SELECT t.eq('responsable sin proyectos:fees: sin fee_adjust_due', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'fee_adjust_due'), 0);
SELECT t.eq('pero sí las de horas o contrato de su proyecto', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'entity_id' = t.id('p2')::text) > 0, true);
SELECT t.as_m('a1');
SELECT t.eq('quien ve los fees la sigue recibiendo', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'rule' = 'fee_adjust_due'), 1);

-- ================================================================= resultado
SELECT t.as_postgres();
SELECT t.eq('rol sin montos: ningún monto de la agencia en tablas, RPC ni MCP',
    coalesce((SELECT string_agg(src || ': ' || detail, ' | ' ORDER BY src, detail) FROM t.leak), '(nada)'), '(nada)');

ROLLBACK;
