-- Datos del emisor para la hoja impresa (Ingresos Brutos e inicio de actividades): se guardan y se leen por los mismos caminos y con los
-- mismos permisos que la razón social y el CUIT, en la agencia y en cada entidad facturadora.
BEGIN;
\ir _setup.sql

-- ---------------------------------------------------------------- la agencia (tenant_settings)
SELECT t.as_m('a1');
UPDATE public.tenant_settings SET legal_name = 'Agencia Norte SRL', gross_income = 'Convenio Multilateral 901-123456-7', activity_start = '2019-03-01';
SELECT t.eq('la dueña guarda Ingresos Brutos de la agencia', t.val($$SELECT gross_income FROM public.tenant_settings$$), 'Convenio Multilateral 901-123456-7');
SELECT t.eq('la dueña guarda el inicio de actividades de la agencia', t.val($$SELECT activity_start::text FROM public.tenant_settings$$), '2019-03-01');
SELECT t.eq('current_context trae Ingresos Brutos', public.current_context() -> 'settings' ->> 'gross_income', 'Convenio Multilateral 901-123456-7');
SELECT t.eq('current_context trae el inicio de actividades', public.current_context() -> 'settings' ->> 'activity_start', '2019-03-01');
SELECT t.fails($$UPDATE public.tenant_settings SET gross_income = repeat('x', 41)$$, 'settings_gross_income_len', 'Ingresos Brutos de la agencia: hasta 40 caracteres');
SELECT t.fails($$UPDATE public.tenant_settings SET gross_income = '   '$$, 'settings_gross_income_len', 'Ingresos Brutos de la agencia: vacío no, va NULL');
SELECT t.fails($$UPDATE public.tenant_settings SET activity_start = '1850-01-01'$$, 'settings_activity_start_check', 'inicio de actividades de la agencia: fecha imposible');
UPDATE public.tenant_settings SET gross_income = repeat('x', 40);
SELECT t.eq('40 caracteres entran', t.val($$SELECT length(gross_income)::text FROM public.tenant_settings$$), '40');
UPDATE public.tenant_settings SET gross_income = 'Exento';

-- finanzas gestiona la facturación pero no configura la agencia: lee los datos (como la razón social) y no los cambia
SELECT t.as_m('a4');
SELECT t.eq('finanzas lee los datos fiscales de la agencia', t.val($$SELECT gross_income || ' · ' || activity_start::text || ' · ' || legal_name FROM public.tenant_settings$$), 'Exento · 2019-03-01 · Agencia Norte SRL');
UPDATE public.tenant_settings SET gross_income = 'Pisado', activity_start = '2001-01-01', legal_name = 'Pisada';
SELECT t.eq('finanzas no cambia los datos fiscales de la agencia', t.sval($$SELECT gross_income || ' · ' || activity_start::text || ' · ' || legal_name FROM public.tenant_settings WHERE tenant_id = t.id('A')$$), 'Exento · 2019-03-01 · Agencia Norte SRL');
SELECT t.as_m('a5');
UPDATE public.tenant_settings SET gross_income = 'Pisado', activity_start = '2001-01-01';
SELECT t.eq('solo lectura no cambia los datos fiscales de la agencia', t.sval($$SELECT gross_income || ' · ' || activity_start::text FROM public.tenant_settings WHERE tenant_id = t.id('A')$$), 'Exento · 2019-03-01');

-- ---------------------------------------------------------------- las entidades facturadoras (billing_entity)
SELECT t.as_m('a1');
INSERT INTO public.billing_entity (name, legal_name, cuit, tax_condition, gross_income, activity_start) VALUES ('Norte SRL', 'Norte Comunicación SRL', '30712345671', 'RI', '901-765432-1', '2021-08-15');
SELECT t.eq('la dueña crea una entidad con sus datos', t.val($$SELECT gross_income || ' · ' || activity_start::text FROM public.billing_entity$$), '901-765432-1 · 2021-08-15');
SELECT t.fails($$UPDATE public.billing_entity SET gross_income = repeat('x', 41)$$, 'billing_entity_gross_income_len', 'Ingresos Brutos de la entidad: hasta 40 caracteres');
SELECT t.fails($$INSERT INTO public.billing_entity (name, gross_income) VALUES ('Vacía', '')$$, 'billing_entity_gross_income_len', 'Ingresos Brutos de la entidad: vacío no, va NULL');
SELECT t.fails($$UPDATE public.billing_entity SET activity_start = '1850-01-01'$$, 'billing_entity_activity_start_check', 'inicio de actividades de la entidad: fecha imposible');

-- finanzas (facturacion:manage) edita la entidad, igual que su razón social
SELECT t.as_m('a4');
UPDATE public.billing_entity SET gross_income = 'Exento', activity_start = '2020-02-02', legal_name = 'Norte Comunicación S.R.L.';
SELECT t.eq('finanzas edita los datos de la entidad', t.val($$SELECT gross_income || ' · ' || activity_start::text || ' · ' || legal_name FROM public.billing_entity$$), 'Exento · 2020-02-02 · Norte Comunicación S.R.L.');
UPDATE public.billing_entity SET gross_income = NULL, activity_start = NULL;
SELECT t.eq('los dos datos son opcionales', t.cnt($$SELECT 1 FROM public.billing_entity WHERE gross_income IS NULL AND activity_start IS NULL$$), 1);
UPDATE public.billing_entity SET gross_income = 'Exento', activity_start = '2020-02-02';

-- la account ve facturas (facturacion:view) pero no las gestiona: lee la entidad y no la cambia
SELECT t.as_m('a2');
SELECT t.eq('quien ve facturas lee los datos de la entidad', t.val($$SELECT gross_income || ' · ' || activity_start::text FROM public.billing_entity$$), 'Exento · 2020-02-02');
UPDATE public.billing_entity SET gross_income = 'Pisado', activity_start = '2001-01-01';
SELECT t.eq('quien solo ve facturas no cambia los datos de la entidad', t.sval($$SELECT gross_income || ' · ' || activity_start::text FROM public.billing_entity$$), 'Exento · 2020-02-02');

-- solo lectura: ni ve ni crea entidades
SELECT t.as_m('a5');
SELECT t.eq('solo lectura no ve las entidades', t.cnt($$SELECT 1 FROM public.billing_entity$$), 0);
SELECT t.fails($$INSERT INTO public.billing_entity (name, gross_income, activity_start) VALUES ('Intrusa', 'Exento', '2020-01-01')$$, 'row-level security', 'solo lectura no crea entidades con datos fiscales');

-- ---------------------------------------------------------------- otra agencia y sin sesión
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve las entidades de la primera', t.cnt($$SELECT 1 FROM public.billing_entity$$), 0);
SELECT t.eq('otra agencia solo ve su propia configuración', t.cnt($$SELECT 1 FROM public.tenant_settings$$), 1);
SELECT t.eq('otra agencia no ve los datos fiscales de la primera', t.cnt($$SELECT 1 FROM public.tenant_settings WHERE gross_income IS NOT NULL OR activity_start IS NOT NULL$$), 0);
UPDATE public.tenant_settings SET gross_income = 'De Sur', activity_start = '2010-10-10';
UPDATE public.billing_entity SET gross_income = 'De Sur';
SELECT t.eq('otra agencia no pisa los datos de la primera', t.sval($$SELECT s.gross_income || ' · ' || e.gross_income FROM public.tenant_settings s, public.billing_entity e WHERE s.tenant_id = t.id('A')$$), 'Exento · Exento');
SELECT t.eq('current_context de la otra agencia trae solo lo suyo', public.current_context() -> 'settings' ->> 'gross_income', 'De Sur');

SELECT t.as_anon();
SELECT t.fails($$SELECT gross_income, activity_start FROM public.tenant_settings$$, 'permission denied', 'sin sesión no se leen los datos fiscales de la agencia');
SELECT t.fails($$SELECT gross_income, activity_start FROM public.billing_entity$$, 'permission denied', 'sin sesión no se leen los datos fiscales de las entidades');

ROLLBACK;
