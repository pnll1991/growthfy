-- Facturar a nombre de distintas entidades: cada agencia ve y administra solo las suyas, la factura puede llevar una entidad y,
-- una vez emitida, no se cambia.
BEGIN;
\ir _setup.sql

SELECT t.as_m('a1');
INSERT INTO public.billing_entity (name, legal_name, cuit, tax_condition) VALUES ('Norte SRL', 'Norte Comunicación SRL', '30712345671', 'RI');
SELECT t.eq('la dueña crea una entidad', t.cnt($$SELECT 1 FROM public.billing_entity$$), 1);
SELECT t.fails($$INSERT INTO public.billing_entity (name, cuit) VALUES ('Mala', '123')$$, 'billing_entity_cuit_check', 'el CUIT son 11 dígitos');
SELECT t.fails($$INSERT INTO public.billing_entity (name) VALUES ('  ')$$, 'billing_entity_name_len', 'el nombre no puede estar vacío');

SELECT t.as_m('a5');
SELECT t.eq('solo lectura no ve las entidades (no tiene facturación)', t.cnt($$SELECT 1 FROM public.billing_entity$$), 0);
SELECT t.fails($$INSERT INTO public.billing_entity (name) VALUES ('Intrusa')$$, 'row-level security', 'solo lectura no crea entidades');

SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve las entidades de la primera', t.cnt($$SELECT 1 FROM public.billing_entity$$), 0);

SELECT t.as_postgres();
SELECT t.set_id('e1', (SELECT id FROM public.billing_entity LIMIT 1));
SELECT t.as_m('a1');
INSERT INTO public.invoice (client_id, billing_entity_id, currency, fiscal_type, tax_pct) VALUES (t.id('c1'), t.id('e1'), 'ARS', 'A', 21);
SELECT t.eq('un borrador lleva la entidad', t.cnt($$SELECT 1 FROM public.invoice WHERE billing_entity_id IS NOT NULL$$), 1);
SELECT t.fails($$DELETE FROM public.billing_entity$$, 'foreign key|violates', 'una entidad con facturas no se borra');

SELECT t.as_m('b1');
SELECT t.fails(format($$INSERT INTO public.invoice (client_id, billing_entity_id, currency) VALUES (%L, %L, 'ARS')$$, t.id('c1'), t.id('e1')), 'no existe|row-level', 'no se factura con la entidad de otra agencia');

ROLLBACK;
