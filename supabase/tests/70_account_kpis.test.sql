-- Cada medición corresponde a una cuenta, aunque tenga dos vías de acceso.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.connect(k text, p text, ext text, cl text DEFAULT 'c1', agency text DEFAULT 'A') RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO public.connection (tenant_id, id, name, provider) VALUES (t.id(agency), t.set_id(k, gen_random_uuid()), k, p);
    INSERT INTO public.connection_account (tenant_id, connection_id, external_id, client_id)
        VALUES (t.id(agency), t.id(k), ext, t.id(cl));
END $$;
CREATE FUNCTION t.revision(k text) RETURNS text LANGUAGE sql AS $$
    SELECT public.connection_service('sync_targets', t.id('A'), jsonb_build_object('connection_id', t.id(k))) ->> 'sync_revision'
$$;
CREATE FUNCTION t.put(k text, ext text, amount int, currency text DEFAULT 'USD', month text DEFAULT '2026-11-01',
                      cl text DEFAULT 'c1', agency text DEFAULT 'A', rev text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.connection_service('put_kpis', t.id(agency), jsonb_build_object(
        'connection_id', t.id(k), 'sync_revision', coalesce(rev, public.connection_service('sync_targets', t.id(agency),
            jsonb_build_object('connection_id', t.id(k))) ->> 'sync_revision'),
        'rows', jsonb_build_array(jsonb_build_object('external_id', ext, 'client_id', t.id(cl), 'period', month,
            'currency', currency, 'spend_cents', amount, 'revenue_cents', amount * 2, 'impressions', amount * 4,
            'clicks', amount / 2, 'leads', amount / 10, 'sessions', amount * 3, 'conversions', amount / 4))))
$$;
CREATE FUNCTION t.kpi(ch text, m date DEFAULT '2026-11-01', cl text DEFAULT 'c1') RETURNS public.kpi_snapshot LANGUAGE sql AS $$
    SELECT * FROM public.kpi_snapshot WHERE client_id = t.id(cl) AND channel = ch AND period = m
$$;

SELECT t.connect('ma', 'meta_ads', 'act_1');
SELECT t.connect('mb', 'meta_ads', 'act_2');
SELECT t.connect('mc', 'meta_ads', 'act_1');
SELECT t.connect('ms', 'meta_ads', 'act_1', 'cb1', 'B');
INSERT INTO public.kpi_snapshot (tenant_id, client_id, period, channel, spend_cents, currency, source)
    VALUES (t.id('A'), t.id('c1'), '2026-11-01', 'meta', 175, 'USD', 'meta_ads');
SELECT t.eq('primera sincronización espera a la segunda cuenta', t.put('ma','act_1',100) ->> 'pending', '1');
SELECT t.eq('mientras falta una observación no se pierde la serie anterior', (t.kpi('meta')).spend_cents, 175);
SELECT t.eq('la segunda cuenta completa el mes', t.put('mb','act_2',200) ->> 'written', '1');
SELECT t.eq('A + B', (t.kpi('meta')).spend_cents, 300);
SELECT t.put('ma','act_1',100);
SELECT t.put('mc','act_1',100);
SELECT t.eq('A → B → A y una tercera conexión a A cuentan solo dos cuentas',
    (SELECT concat_ws('/', spend_cents, revenue_cents, clicks, impressions, leads, conversions, currency, source) FROM t.kpi('meta')),
    '300/600/150/1200/30/75/USD/meta_ads');
SELECT t.eq('cada cuenta tiene una sola observación por mes', (SELECT count(*) FROM private.kpi_observation), 2);
SELECT t.put('mb','act_2',200,'USD','2026-10-05');
SELECT t.put('ma','act_1',100,'USD','2026-10-01');
SELECT t.eq('B → A da el mismo total y normaliza el período', (t.kpi('meta','2026-10-01')).spend_cents, 300);

SELECT t.eq('se informa que hay monedas distintas', t.put('mb','act_2',200,'ARS') ->> 'mixed_currency', '1');
SELECT t.ok((SELECT spend_cents IS NULL AND revenue_cents IS NULL AND currency = 'ARS' AND clicks = 150 FROM t.kpi('meta')),
    'las monedas distintas no se suman, las cantidades sí');
SELECT t.eq('se conserva el desglose original en su moneda',
    (SELECT string_agg(currency||'='||spend_cents, ',' ORDER BY currency) FROM private.kpi_observation WHERE period = '2026-11-01'), 'ARS=200,USD=100');
SELECT t.put('mb','act_2',0,NULL);
SELECT t.eq('sin actividad ni moneda no invalida la cuenta activa', (t.kpi('meta')).spend_cents, 100);
SELECT t.put('mb','act_2',200,NULL);
SELECT t.ok((t.kpi('meta')).spend_cents IS NULL, 'un importe sin moneda no se asume en la moneda de la otra cuenta');
SELECT t.put('mb','act_2',200);
SELECT t.eq('corregir la moneda no duplica la cuenta', (t.kpi('meta')).spend_cents, 300);
DO $$
DECLARE early text := t.revision('ma'); late text := t.revision('mc');
BEGIN
    PERFORM t.put('mc','act_1',110,rev=>late);
    PERFORM t.put('ma','act_1',90,rev=>early);
    PERFORM t.put('mc','act_1',15,rev=>late);
    PERFORM t.eq('ni una lectura vieja ni la misma revisión pueden pisar una más nueva', (t.kpi('meta')).spend_cents, 310);
END $$;
SELECT t.eq('no se acepta una cuenta ajena a la conexión', t.put('ma','act_2',1) ->> 'assignment_conflict', 'true');
SELECT t.eq('no se acepta otra agencia como cliente', t.put('ma','act_1',1,cl=>'cb1') ->> 'assignment_conflict', 'true');
SELECT t.fails($$SELECT t.put('ma','act_1',1,agency=>'B')$$, 'La conexión no existe', 'no se puede usar otra agencia');
SELECT t.put('ms','act_1',450,cl=>'cb1',agency=>'B');
SELECT t.eq('la misma cuenta en otra agencia es independiente', (t.kpi('meta','2026-11-01','cb1')).spend_cents, 450);
SELECT t.eq('ninguna de las operaciones anteriores tocó la agencia original', (t.kpi('meta')).spend_cents, 310);

SELECT t.as_m('a1');
SELECT t.fails('SELECT * FROM private.kpi_observation', 'permission denied', 'las observaciones no se exponen al navegador');
SELECT t.fails($$SELECT public.connection_service('sync_targets', t.id('A'))$$, 'permission denied', 'la operación sigue siendo de servidor');
UPDATE public.kpi_snapshot SET spend_cents = 999 WHERE client_id = t.id('c1') AND period = '2026-11-01';
SELECT t.as_postgres();
SELECT t.eq('la edición manual prevalece', t.put('mb','act_2',500) ->> 'skipped_manual', '1');
SELECT t.eq('se conserva el total manual', (t.kpi('meta')).spend_cents, 999);
DELETE FROM public.kpi_snapshot WHERE client_id = t.id('c1') AND period = '2026-11-01';
SELECT t.put('ma','act_1',100);
SELECT t.eq('al quitar el manual se recupera la última lectura de cada cuenta', (t.kpi('meta')).spend_cents, 600);

-- Varias cuentas en un solo envío. El contrato anterior no puede reemplazar el detalle.
INSERT INTO public.connection_account (tenant_id, connection_id, external_id, client_id)
    VALUES (t.id('A'), t.id('ma'), 'act_2', t.id('c1'));
SELECT t.eq('dos cuentas y una fila repetida escriben un único mes', public.connection_service('put_kpis', t.id('A'),
    jsonb_build_object('connection_id', t.id('ma'), 'sync_revision', t.revision('ma'), 'rows', (
        SELECT jsonb_agg(jsonb_build_object('external_id', ext, 'client_id', t.id('c1'), 'period', '2026-09-01',
            'currency', 'USD', 'spend_cents', spend)) FROM (VALUES ('act_1',100),('act_2',200),('act_1',100)) x(ext, spend)
    ))) ->> 'written', '1');
SELECT t.eq('la fila repetida no duplica el importe', (t.kpi('meta','2026-09-01')).spend_cents, 300);
SELECT t.fails($$SELECT public.connection_service('put_kpis', t.id('A'), jsonb_build_object('connection_id', t.id('ma'),
    'rows', jsonb_build_array(jsonb_build_object('client_id', t.id('c1'), 'period', '2026-09-01', 'spend_cents', 10))))$$,
    'Actualizá el conector', 'un conector anterior no puede pisar el mes consolidado');

SELECT t.connect('ad1', 'google_ads', '123@999');
SELECT t.connect('ad2', 'google_ads', '123');
SELECT t.connect('ad3', 'google_ads', '456');
SELECT t.put('ad1','123@999',20);
SELECT t.put('ad2','123',20);
SELECT t.put('ad3','456',30);
SELECT t.eq('Google Ads cuenta el acceso directo y el de administradora una sola vez', (t.kpi('google')).spend_cents, 50);
SELECT t.eq('en Google Ads no se importan campos de otros proveedores', (t.kpi('google')).leads, NULL::integer);
SELECT t.connect('ga1', 'ga4', 'properties/11');
SELECT t.connect('ga2', 'ga4', 'properties/22');
SELECT t.put('ga1','properties/11',20);
SELECT t.put('ga2','properties/22',30);
SELECT t.eq('GA4 suma sesiones, ventas e ingresos',
    (SELECT concat_ws('/', sessions, conversions, revenue_cents) FROM t.kpi('web')), '150/12/100');
SELECT t.put('ga2','properties/22',40,'EUR');
SELECT t.ok((SELECT revenue_cents IS NULL AND sessions = 180 AND clicks IS NULL FROM t.kpi('web')), 'GA4 no mezcla monedas ni carga clics');
SELECT t.connect('sc1', 'search_console', 'sc-domain:uno.com');
SELECT t.connect('sc2', 'search_console', 'sc-domain:dos.com');
SELECT t.put('sc1','sc-domain:uno.com',100);
SELECT t.put('sc2','sc-domain:dos.com',50,'EUR');
SELECT t.ok((SELECT clicks = 75 AND impressions = 600 AND spend_cents IS NULL AND currency = 'ARS' FROM t.kpi('seo')),
    'Search Console suma clics e impresiones, sin importes');

INSERT INTO public.client (id, tenant_id, name, currency, status, owner_id, started_on)
    VALUES (t.set_id('c2', gen_random_uuid()), t.id('A'), 'Cliente Dos', 'ARS', 'active', t.id('a2'), '2026-09-01');
UPDATE public.connection_account SET client_id = t.id('c2') WHERE connection_id = t.id('mc');
SELECT t.eq('una cuenta en dos clientes exige resolver la asignación', t.put('mc','act_1',80,cl=>'c2') ->> 'assignment_conflict', 'true');
DELETE FROM public.connection WHERE id = t.id('ma');
SELECT t.eq('quitar la conexión conserva la serie guardada', (t.kpi('meta')).spend_cents, 600);
SELECT t.put('mc','act_1',100,cl=>'c2');
SELECT t.eq('la reasignación descuenta el mes de la cuenta original', (t.kpi('meta')).spend_cents, 500);
SELECT t.eq('y transfiere solo ese mes al nuevo cliente', (t.kpi('meta','2026-11-01','c2')).spend_cents, 100);
SELECT t.eq('otros meses no se mueven sin una nueva lectura', (t.kpi('meta','2026-10-01')).spend_cents, 300);

ROLLBACK;
