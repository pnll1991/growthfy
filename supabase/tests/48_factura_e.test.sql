-- Factura E con WSFEX (20261206000100_factura_e.sql): datos del cliente del exterior, punto de venta de exportación, begin con tipos 19 y 21
-- en ese punto de venta, y las facturas A/B/C siguen por el punto de venta de siempre.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.as_service() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM set_config('role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
END $$;
GRANT EXECUTE ON FUNCTION t.as_service() TO authenticated, anon, service_role;
GRANT USAGE ON SCHEMA t TO service_role;
GRANT SELECT ON t.ids TO service_role;
CREATE FUNCTION t.svc(p_action text, p_args jsonb, p_tenant text DEFAULT 'A') RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.arca_service(p_action, t.id(p_tenant), p_args) $$;
CREATE FUNCTION t.issued(p_k text, p_type text, p_client text) RETURNS uuid LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO public.invoice (id, client_id, currency, fiscal_type, tax_pct) VALUES (t.set_id(p_k, gen_random_uuid()), t.id(p_client), 'ARS', p_type, CASE WHEN p_type = 'E' THEN 0 ELSE 21 END);
    INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents) VALUES (t.id(p_k), 'Fee noviembre', 1, 10000000);
    PERFORM public.issue_invoice(t.id(p_k));
    RETURN t.id(p_k);
END $$;
CREATE FUNCTION t.docs(p_inv text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT coalesce(string_agg(kind || ':' || status || ':' || cbte_tipo || ':' || point_of_sale || ':' || coalesce(cbte_nro::text, '-'), ',' ORDER BY kind DESC), '(nada)') FROM public.arca_document WHERE invoice_id = t.id(p_inv) $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon, service_role;

-- ---------------------------------------------------------------- datos del cliente del exterior
SELECT t.as_m('a1');
UPDATE public.tenant_settings SET tax_condition = 'RI', cuit = '30712345671', legal_name = 'Agencia Norte SRL';
INSERT INTO public.client (id, name, country, tax_condition, currency, status, address, foreign_tax_id)
VALUES (t.set_id('c2', gen_random_uuid()), 'Acme Inc.', 'US', 'EXTERIOR', 'ARS', 'active', '350 Fifth Ave, New York, NY', '12-3456789');
SELECT t.eq('la ficha guarda domicilio e identificación tributaria', t.val($$SELECT address || ' | ' || foreign_tax_id FROM public.client WHERE id = '$$ || t.id('c2') || $$'$$), '350 Fifth Ave, New York, NY | 12-3456789');
SELECT t.fails($$UPDATE public.client SET foreign_tax_id = repeat('9', 21) WHERE id = '$$ || t.id('c2') || $$'$$, 'client_foreign_tax_id_len', 'la identificación tributaria tiene hasta 20 caracteres');
SELECT t.fails($$UPDATE public.client SET address = repeat('x', 301) WHERE id = '$$ || t.id('c2') || $$'$$, 'client_address_len', 'el domicilio tiene hasta 300 caracteres');
SELECT t.fails($$UPDATE public.client SET address = '  ' WHERE id = '$$ || t.id('c2') || $$'$$, 'client_address_len', 'un domicilio en blanco no se guarda');
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve esos datos', t.cnt($$SELECT 1 FROM public.client WHERE address IS NOT NULL$$), 0);

-- ---------------------------------------------------------------- punto de venta de exportación
SELECT t.as_m('a1');
INSERT INTO public.arca_config (point_of_sale) VALUES (3);
SELECT t.set_id('cfg', (SELECT id FROM public.arca_config));
SELECT t.fails($$UPDATE public.arca_config SET export_point_of_sale = 0$$, 'arca_config_export_pos_check', 'punto de venta de exportación entre 1 y 99998');
SELECT t.fails($$UPDATE public.arca_config SET export_point_of_sale = 3$$, 'arca_config_pos_distinct', 'no puede ser el mismo punto de venta de las facturas A, B y C');
SELECT t.as_service();
SELECT t.svc('set_certificate', jsonb_build_object('config_id', t.id('cfg'), 'cert_enc', 'v1:cert', 'key_enc', 'v1:clave', 'cert_expires_at', '2028-11-01T12:00:00Z', 'cert_subject', 'CN=x'));
SELECT t.svc('test_result', jsonb_build_object('config_id', t.id('cfg'), 'ok', true, 'message', 'Conexión correcta.'));
SELECT t.as_m('a1');
SELECT t.issued('ie', 'E', 'c2');
SELECT t.issued('ia', 'A', 'c1');
SELECT t.as_service();
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('ie')))$$, 'punto de venta de exportación', 'sin punto de venta de exportación no se emite la Factura E');
SELECT t.as_m('a1');
UPDATE public.arca_config SET export_point_of_sale = 7;
SELECT t.eq('cargar el punto de venta de exportación borra la última prueba (hay que probar de nuevo)', t.val($$SELECT export_point_of_sale || '/' || coalesce(last_test_ok::text, 'sin probar') || '/' || (credentials_set_at IS NOT NULL) FROM public.arca_config$$), '7/sin probar/true');
SELECT t.as_m('a4');
SELECT t.eq('finanzas ve el punto de venta de exportación', t.val($$SELECT export_point_of_sale::text FROM public.arca_config$$), '7');
SELECT t.as_m('a5');
UPDATE public.arca_config SET export_point_of_sale = 8;
SELECT t.as_m('a1');
SELECT t.eq('solo lectura no lo cambia', t.val($$SELECT export_point_of_sale::text FROM public.arca_config$$), '7');

-- ---------------------------------------------------------------- emitir la Factura E
SELECT t.as_service();
SELECT t.eq('begin entrega el cliente con domicilio, identificación y país', (t.svc('begin', jsonb_build_object('invoice_id', t.id('ie'))) -> 'client')::text,
    '{"cuit": null, "name": "Acme Inc.", "address": "350 Fifth Ave, New York, NY", "country": "US", "legal_name": null, "tax_condition": "EXTERIOR", "foreign_tax_id": "12-3456789"}');
SELECT t.eq('la Factura E es tipo 19 en el punto de venta de exportación', t.docs('ie'), 'invoice:pending:19:7:-');
SELECT t.set_id('de', (SELECT id FROM public.arca_document WHERE invoice_id = t.id('ie')));
SELECT t.svc('mark_number', jsonb_build_object('doc_id', t.id('de'), 'cbte_nro', 12, 'cbte_fch', private.tenant_today(t.id('A'))));
SELECT t.svc('finish', jsonb_build_object('doc_id', t.id('de'), 'status', 'authorized', 'cbte_nro', 12, 'cbte_fch', private.tenant_today(t.id('A')), 'cae', '76451234567890', 'cae_due', '2026-12-01',
    'qr_url', 'https://www.afip.gob.ar/fe/qr/?p=x', 'message', 'Autorizada por ARCA.'));
SELECT t.as_m('a1');
SELECT t.eq('la factura queda con el número fiscal del punto de venta de exportación y su CAE', t.val($$SELECT fiscal_number || '/' || cae FROM public.invoice WHERE id = '$$ || t.id('ie') || $$'$$), '00007-00000012/76451234567890');

-- la Factura A sigue por el punto de venta de siempre
SELECT t.as_service();
SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('ia')));
SELECT t.eq('la Factura A es tipo 1 en el punto de venta 3', t.docs('ia'), 'invoice:pending:1:3:-');
SELECT t.svc('finish', jsonb_build_object('doc_id', (SELECT id FROM public.arca_document WHERE invoice_id = t.id('ia')), 'status', 'rejected', 'message', 'rechazo de prueba'));

-- ---------------------------------------------------------------- nota de crédito E: tipo 21, mismo punto de venta que la factura
SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('ie'), 'kind', 'credit_note', 'reason', 'error de carga'));
SELECT t.eq('la nota de crédito E es tipo 21 en el punto de venta de la factura', t.docs('ie'), 'invoice:authorized:19:7:12,credit_note:pending:21:7:-');

-- anular no depende de que el punto de venta de exportación siga cargado
SELECT t.svc('finish', jsonb_build_object('doc_id', (SELECT id FROM public.arca_document WHERE invoice_id = t.id('ie') AND kind = 'credit_note'), 'status', 'rejected', 'message', 'rechazo de prueba'));
SELECT t.as_m('a1');
UPDATE public.arca_config SET export_point_of_sale = NULL;
SELECT t.as_service();
SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('ie'), 'kind', 'credit_note', 'reason', 'error de carga'));
SELECT t.eq('la nota de crédito se puede pedir aunque ya no esté el punto de venta de exportación', t.docs('ie'), 'invoice:authorized:19:7:12,credit_note:pending:21:7:-');

ROLLBACK;
