-- Portal del cliente sin horas (20261126000100_portal_deliverables.sql): hours_enabled, entregables por proyecto y horas ocultas con el módulo apagado.
-- Hoy = 2026-11-12. Mismos números que tests/portal.test.mjs espera de buildPortal.
BEGIN;
\ir _setup.sql

SELECT t.as_postgres();
INSERT INTO public.project (id, tenant_id, client_id, name, kind, currency, fee_cents, hours_budget_minutes, start_on, end_on, owner_id)
VALUES (t.set_id('px', gen_random_uuid()), t.id('A'), t.id('c1'), 'Sitio Uno', 'one_off', 'ARS', 5000000, 600, '2026-10-01', '2026-11-30', t.id('a3'));
INSERT INTO public.project_deliverable (id, tenant_id, project_id, name, quantity, position) VALUES
    (t.set_id('d1', gen_random_uuid()), t.id('A'), t.id('p1'), 'Posteos', 12, 0), (t.set_id('d2', gen_random_uuid()), t.id('A'), t.id('p1'), 'Reporte mensual', 1, 1);
INSERT INTO public.deliverable_log (tenant_id, deliverable_id, period, done) VALUES (t.id('A'), t.id('d1'), '2026-11-01', 6), (t.id('A'), t.id('d1'), '2026-10-01', 14);
INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes) VALUES (t.id('A'), t.id('a3'), t.id('p1'), '2026-11-03', 300);
INSERT INTO public.share_link (id, tenant_id, kind, client_id) VALUES (t.set_id('l1', gen_random_uuid()), t.id('A'), 'portal', t.id('c1'));
CREATE TABLE t.g (k text PRIMARY KEY, j jsonb);
GRANT ALL ON t.g TO anon, authenticated;
CREATE FUNCTION t.token() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT token FROM public.share_link WHERE id = t.id('l1') $$;
CREATE FUNCTION t.proj(p_k text, p_name text) RETURNS jsonb LANGUAGE sql AS $$
    SELECT x FROM t.g, jsonb_array_elements(j -> 'projects') x WHERE k = p_k AND x ->> 'name' = p_name $$;
GRANT EXECUTE ON FUNCTION t.token(), t.proj(text, text) TO anon, authenticated;

-- ---------------------------------------------------------------- con Horas (todas las agencias de antes): horas como siempre + entregables
SELECT t.as_anon();
INSERT INTO t.g SELECT 'on', public.portal_get(t.token());
SELECT t.eq('la agencia usa horas', (SELECT j #>> '{agency,hours_enabled}' FROM t.g WHERE k = 'on'), 'true');
SELECT t.eq('claves de un proyecto', (SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(t.proj('on', 'Retainer Uno')) k), 'available,deliverables,id,included,kind,name,period,status,used');
SELECT t.eq('las horas siguen', (SELECT (x ->> 'included') || '/' || (x ->> 'used') FROM t.proj('on', 'Retainer Uno') x), '1200/300');
SELECT t.eq('entregables del mes: pactado, entregado y avance con tope', (SELECT (d ->> 'planned') || '/' || (d ->> 'done') || '/' || round((d ->> 'pct')::numeric, 2)
    FROM (SELECT t.proj('on', 'Retainer Uno') -> 'deliverables' AS d) x), '13/6/46.15');
SELECT t.eq('detalle por entregable, en orden, sin personas ni ritmo', (SELECT t.proj('on', 'Retainer Uno') #>> '{deliverables,items}'),
    '[{"done": 6, "name": "Posteos", "quantity": 12}, {"done": 0, "name": "Reporte mensual", "quantity": 1}]');
SELECT t.eq('un proyecto sin entregables: null', (SELECT jsonb_typeof(t.proj('on', 'Sitio Uno') -> 'deliverables')), 'null');

-- ---------------------------------------------------------------- sin Horas: el cliente no recibe horas
SELECT t.as_postgres();
UPDATE public.tenant_settings SET enabled_modules = ARRAY['home', 'clients', 'projects', 'tasks', 'invoices', 'expenses', 'team', 'agency'] WHERE tenant_id = t.id('A');
SELECT t.as_anon();
INSERT INTO t.g SELECT 'off', public.portal_get(t.token());
SELECT t.eq('la agencia no usa horas', (SELECT j #>> '{agency,hours_enabled}' FROM t.g WHERE k = 'off'), 'false');
SELECT t.eq('las horas van en null (las claves se conservan)', (SELECT string_agg(k || '=' || jsonb_typeof(x -> k), ',' ORDER BY k)
    FROM (SELECT t.proj('off', 'Retainer Uno') AS x) y, unnest(ARRAY['available', 'included', 'used']) k), 'available=null,included=null,used=null');
SELECT t.eq('los entregables siguen', (SELECT t.proj('off', 'Retainer Uno') #>> '{deliverables,done}'), '6');

ROLLBACK;
