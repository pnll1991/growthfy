-- Factura electrónica de ARCA: configuración por emisor (sin credenciales visibles), arca_service solo para service_role, emisión con
-- reintento sin duplicar (número pedido guardado), CAE protegido, anulación con nota de crédito y aislamiento entre agencias.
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
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO service_role;
CREATE FUNCTION t.svc(p_action text, p_args jsonb, p_tenant text DEFAULT 'A') RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.arca_service(p_action, t.id(p_tenant), p_args) $$;
GRANT EXECUTE ON FUNCTION t.svc(text, jsonb, text) TO service_role;
-- Factura emitida para c1 (RI, ARS): ARS 100.000 + IVA 21 %.
CREATE FUNCTION t.issued(p_k text, p_type text DEFAULT 'A') RETURNS uuid LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO public.invoice (id, client_id, currency, fiscal_type, tax_pct) VALUES (t.set_id(p_k, gen_random_uuid()), t.id('c1'), 'ARS', p_type, 21);
    INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents) VALUES (t.id(p_k), 'Fee noviembre', 1, 10000000);
    PERFORM public.issue_invoice(t.id(p_k));
    RETURN t.id(p_k);
END $$;
GRANT EXECUTE ON FUNCTION t.issued(text, text) TO authenticated;

SELECT t.as_m('a1');
UPDATE public.tenant_settings SET tax_condition = 'RI', cuit = '30712345671', legal_name = 'Agencia Norte SRL';

-- ---------------------------------------------------------------- configuración
INSERT INTO public.arca_config (point_of_sale) VALUES (3);
SELECT t.eq('la dueña configura ARCA para la agencia (homologación por defecto)', t.val($$SELECT environment || '/' || point_of_sale || '/' || provider FROM public.arca_config$$), 'homologacion/3/wsfe');
SELECT t.set_id('cfg', (SELECT id FROM public.arca_config));
SELECT t.fails($$INSERT INTO public.arca_config (point_of_sale) VALUES (4)$$, 'arca_config_issuer_uniq', 'una sola configuración por emisor');
SELECT t.fails($$INSERT INTO public.arca_config (billing_entity_id, point_of_sale) VALUES (NULL, 0)$$, 'arca_config_pos_check|arca_config_issuer_uniq', 'punto de venta entre 1 y 99998');
SELECT t.fails($$UPDATE public.arca_config SET credentials_set_at = now()$$, 'permission denied', 'el navegador no marca el certificado como cargado');
SELECT t.fails($$UPDATE public.arca_config SET last_test_ok = true$$, 'permission denied', 'el navegador no inventa una prueba exitosa');
SELECT t.fails($$SELECT * FROM private.arca_credential$$, 'permission denied', 'el navegador no lee credenciales');
SELECT t.fails($$SELECT * FROM private.arca_ticket$$, 'permission denied', 'el navegador no lee tickets de WSAA');
SELECT t.fails($$SELECT public.arca_service('config', '$$ || t.id('A') || $$', '{}')$$, 'permission denied', 'authenticated no llama arca_service');
SELECT t.fails($$INSERT INTO public.arca_document (tenant_id, invoice_id, kind, status, environment) VALUES ('$$ || t.id('A') || $$', '$$ || t.id('c1') || $$', 'invoice', 'authorized', 'produccion')$$,
    'permission denied', 'el navegador no escribe comprobantes de ARCA');

SELECT t.as_m('a4');
SELECT t.eq('finanzas ve la configuración', t.cnt($$SELECT 1 FROM public.arca_config$$), 1);
SELECT t.as_m('a3');
SELECT t.eq('la especialista no ve la configuración', t.cnt($$SELECT 1 FROM public.arca_config$$), 0);
SELECT t.as_m('a5');
SELECT t.fails($$INSERT INTO public.arca_config (point_of_sale) VALUES (9)$$, 'row-level security', 'solo lectura no configura ARCA');
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve la configuración', t.cnt($$SELECT 1 FROM public.arca_config$$), 0);
SELECT t.as_anon();
SELECT t.fails($$SELECT * FROM public.arca_config$$, 'permission denied', 'anon no lee la configuración');
SELECT t.fails($$SELECT public.arca_service('config', NULL, '{}')$$, 'permission denied', 'anon no llama arca_service');

SELECT t.as_postgres();
SELECT t.eq('arca_service: solo service_role tiene EXECUTE', (SELECT string_agg(r, ',' ORDER BY r) FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
    WHERE has_function_privilege(r, 'public.arca_service(text, uuid, jsonb)', 'EXECUTE')), 'service_role');

-- ---------------------------------------------------------------- certificado (lo guarda la Edge Function, cifrado)
SELECT t.as_service();
SELECT t.eq('config devuelve el emisor con el CUIT de Configuración', t.svc('config', jsonb_build_object('config_id', t.id('cfg'))) #>> '{issuer,cuit}', '30712345671');
SELECT t.fails($$SELECT t.svc('config', jsonb_build_object('config_id', t.id('cfg')), 'B')$$, 'no existe', 'otra agencia no usa la configuración');
SELECT t.svc('set_pending_key', jsonb_build_object('config_id', t.id('cfg'), 'key_enc', 'v1:clave-pendiente'));
SELECT t.svc('set_certificate', jsonb_build_object('config_id', t.id('cfg'), 'cert_enc', 'v1:cert', 'key_enc', 'v1:clave-pendiente', 'used_pending', true,
    'cert_expires_at', '2028-11-01T12:00:00Z', 'cert_subject', 'CN=growthfy, serialNumber=CUIT 30712345671'));
SELECT t.eq('credenciales: cifradas y sin clave pendiente', (SELECT t.svc('credentials', jsonb_build_object('config_id', t.id('cfg'))) ->> 'cert_enc') || '/' ||
    coalesce(t.svc('credentials', jsonb_build_object('config_id', t.id('cfg'))) ->> 'pending_key_enc', '-'), 'v1:cert/-');
SELECT t.svc('put_ticket', jsonb_build_object('config_id', t.id('cfg'), 'service', 'wsfe', 'token_enc', 'v1:t', 'sign_enc', 'v1:s', 'expires_at', '2026-11-12T23:00:00Z'));
SELECT t.svc('test_result', jsonb_build_object('config_id', t.id('cfg'), 'ok', true, 'message', 'Conexión correcta. Último comprobante: 0'));
SELECT t.as_m('a1');
SELECT t.eq('la app ve «configurado» y la prueba, nunca el certificado', t.val($$SELECT (credentials_set_at IS NOT NULL)::text || '/' || last_test_ok || '/' || cert_expires_at::date FROM public.arca_config$$), 'true/true/2028-11-01');

-- ---------------------------------------------------------------- emitir: validaciones
INSERT INTO public.invoice (id, client_id, currency, fiscal_type) VALUES (t.set_id('draft', gen_random_uuid()), t.id('c1'), 'ARS', 'A');
SELECT t.issued('i1');
SELECT t.issued('i_e', 'E');
SELECT t.issued('i_manual');
UPDATE public.invoice SET cae = '12345678901234', fiscal_number = '0003-00000099' WHERE id = t.id('i_manual');

SELECT t.as_service();
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('draft')))$$, 'Primero emití la factura', 'un borrador no se emite en ARCA');
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('i_e')))$$, 'punto de venta de exportación', 'la Factura E pide su propio punto de venta');
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('i_manual')))$$, 'CAE cargado a mano', 'con CAE manual no se emite de nuevo');
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('i1')), 'B')$$, 'no existe', 'otra agencia no emite facturas de la primera');

-- ---------------------------------------------------------------- emitir: error que pudo llegar a ARCA y reintento
SELECT t.set_id('doc1', (t.svc('begin', jsonb_build_object('invoice_id', t.id('i1'))) #>> '{doc,id}')::uuid);
SELECT t.eq('begin deja el comprobante en emisión (Factura A = tipo 1, punto de venta 3)',
    t.sval($$SELECT status || '/' || cbte_tipo || '/' || point_of_sale || '/' || attempts || '/' || environment FROM public.arca_document$$), 'pending/1/3/1/homologacion');
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('i1')))$$, 'ya se está emitiendo', 'dos emisiones a la vez no');
SELECT t.svc('mark_number', jsonb_build_object('doc_id', t.id('doc1'), 'cbte_nro', 5, 'cbte_fch', '2026-11-12'));
SELECT t.svc('finish', jsonb_build_object('doc_id', t.id('doc1'), 'status', 'error', 'message', 'ARCA no respondió a tiempo.'));
SELECT t.eq('el error guarda el número pedido', t.sval($$SELECT status || '/' || cbte_nro FROM public.arca_document$$), 'error/5');

SELECT t.as_m('a1');
SELECT t.fails($$SELECT public.void_invoice('$$ || t.id('i1') || $$', 'error de carga')$$, 'sin confirmar', 'no se anula una emisión sin confirmar');
SELECT t.as_m('a5');
SELECT t.eq('solo lectura no ve comprobantes de ARCA', t.cnt($$SELECT 1 FROM public.arca_document$$), 0);
SELECT t.as_m('a4');
SELECT t.eq('finanzas ve el comprobante con su error', t.val($$SELECT status || ': ' || message FROM public.arca_document$$), 'error: ARCA no respondió a tiempo.');

SELECT t.as_service();
SELECT t.eq('el reintento conserva el número pedido (para buscarlo en ARCA) y trae líneas y cliente para armar la solicitud',
    (SELECT (r #>> '{doc,cbte_nro}') || '/' || (r #>> '{doc,attempts}') || '/' || jsonb_array_length(r -> 'lines') || '/' || (r #>> '{client,cuit}')
       FROM (SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('i1'))) AS r) q), '5/2/1/30712345671');
SELECT t.svc('finish', jsonb_build_object('doc_id', t.id('doc1'), 'status', 'authorized', 'cbte_nro', 5, 'cae', '76543210987654', 'cae_due', '2026-11-22',
    'qr_url', 'https://www.afip.gob.ar/fe/qr/?p=e30=', 'observations', '[{"code": 10063, "msg": "Observación de prueba"}]'::jsonb));
SELECT t.eq('autorizada: el CAE y el número fiscal pasan a la factura', t.sval($$SELECT cae || '/' || fiscal_number FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), '76543210987654/00003-00000005');
SELECT t.eq('autorizada: guarda vencimiento, QR y observaciones', t.sval($$SELECT cae_due || '/' || (qr_url IS NOT NULL) || '/' || jsonb_array_length(observations) FROM public.arca_document WHERE id = '$$ || t.id('doc1') || $$'$$), '2026-11-22/true/1');
SELECT t.eq('pedir de nuevo una autorizada no duplica (devuelve la misma)', t.svc('begin', jsonb_build_object('invoice_id', t.id('i1'))) ->> 'already', 'true');
SELECT t.fails($$SELECT t.svc('finish', jsonb_build_object('doc_id', t.id('doc1'), 'status', 'nada'))$$, 'Estado inválido', 'estado inválido');

SELECT t.as_m('a1');
SELECT t.fails($$UPDATE public.invoice SET cae = '11111111111111' WHERE id = '$$ || t.id('i1') || $$'$$, 'no se cambian', 'el CAE de ARCA no se cambia a mano');
SELECT t.fails($$UPDATE public.invoice SET fiscal_number = '1-1' WHERE id = '$$ || t.id('i1') || $$'$$, 'no se cambian', 'el número fiscal de ARCA no se cambia a mano');
UPDATE public.invoice SET notes = 'Gracias' WHERE id = t.id('i1');
SELECT t.eq('las notas sí se cambian', t.val($$SELECT notes FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), 'Gracias');

-- ---------------------------------------------------------------- producción: el cambio de ambiente invalida el certificado
UPDATE public.arca_config SET environment = 'produccion';
SELECT t.eq('cambiar de ambiente borra el certificado y la prueba', t.val($$SELECT coalesce(credentials_set_at::text, 'sin') || '/' || coalesce(last_test_ok::text, 'sin') FROM public.arca_config$$), 'sin/sin');
SELECT t.as_service();
SELECT t.eq('y las credenciales guardadas', coalesce(t.svc('credentials', jsonb_build_object('config_id', t.id('cfg'))) ->> 'cert_enc', 'sin'), 'sin');
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('i1')))$$, 'Falta el certificado', 'sin certificado no se emite');
SELECT t.svc('set_certificate', jsonb_build_object('config_id', t.id('cfg'), 'cert_enc', 'v1:cert-prod', 'key_enc', 'v1:key-prod', 'cert_expires_at', '2028-11-01T12:00:00Z'));

-- la autorizada en homologación (prueba) se vuelve a emitir de verdad: se descarta el comprobante de prueba
SELECT t.eq('una de homologación se reemite en producción', t.svc('begin', jsonb_build_object('invoice_id', t.id('i1'))) #>> '{doc,environment}', 'produccion');
SELECT t.eq('el CAE de prueba se borra de la factura', t.sval($$SELECT coalesce(cae, 'sin') FROM public.invoice WHERE id = '$$ || t.id('i1') || $$'$$), 'sin');
SELECT t.svc('finish', jsonb_build_object('doc_id', (SELECT id FROM public.arca_document WHERE invoice_id = t.id('i1')), 'status', 'rejected',
    'errors', '[{"code": 10015, "msg": "Doc. inválido"}]'::jsonb, 'message', 'ARCA rechazó el comprobante.'));
SELECT t.eq('un rechazo no consume número', t.sval($$SELECT status || '/' || coalesce(cbte_nro::text, '-') FROM public.arca_document WHERE invoice_id = '$$ || t.id('i1') || $$'$$), 'rejected/-');
SELECT t.as_m('a1');
SELECT t.eq('rechazada por ARCA: se puede anular', (public.void_invoice(t.id('i1'), 'Se rehace')).status, 'void');

-- ---------------------------------------------------------------- nota de crédito
SELECT t.issued('i2', 'B');
SELECT t.as_service();
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('i2'), 'kind', 'credit_note', 'reason', 'error'))$$, 'no tiene CAE', 'sin CAE no hay nota de crédito');
SELECT t.set_id('doc2', (t.svc('begin', jsonb_build_object('invoice_id', t.id('i2'))) #>> '{doc,id}')::uuid);
SELECT t.eq('Factura B = tipo 6', t.sval($$SELECT cbte_tipo::text FROM public.arca_document WHERE id = '$$ || t.id('doc2') || $$'$$), '6');
SELECT t.svc('mark_number', jsonb_build_object('doc_id', t.id('doc2'), 'cbte_nro', 1, 'cbte_fch', '2026-11-12'));
SELECT t.svc('finish', jsonb_build_object('doc_id', t.id('doc2'), 'status', 'authorized', 'cbte_nro', 1, 'cae', '76543210987655', 'cae_due', '2026-11-22'));
SELECT t.as_m('a1');
SELECT t.fails($$SELECT public.void_invoice('$$ || t.id('i2') || $$', 'error de carga')$$, 'nota de crédito', 'con CAE de producción no se anula sin nota de crédito');
SELECT t.as_service();
SELECT t.fails($$SELECT t.svc('begin', jsonb_build_object('invoice_id', t.id('i2'), 'kind', 'credit_note', 'reason', ''))$$, 'motivo', 'la nota de crédito pide motivo');
SELECT t.set_id('nc2', (t.svc('begin', jsonb_build_object('invoice_id', t.id('i2'), 'kind', 'credit_note', 'reason', 'Importe equivocado')) #>> '{doc,id}')::uuid);
SELECT t.eq('nota de crédito B = tipo 8, con la factura original', t.sval($$SELECT cbte_tipo || '/' || reason FROM public.arca_document WHERE id = '$$ || t.id('nc2') || $$'$$), '8/Importe equivocado');
SELECT t.svc('mark_number', jsonb_build_object('doc_id', t.id('nc2'), 'cbte_nro', 1, 'cbte_fch', '2026-11-12'));
SELECT t.svc('finish', jsonb_build_object('doc_id', t.id('nc2'), 'status', 'authorized', 'cbte_nro', 1, 'cae', '76543210987656', 'cae_due', '2026-11-22'));
SELECT t.eq('la nota de crédito autorizada anula la factura', t.sval($$SELECT status || '/' || (notes LIKE '%nota de crédito 00003-00000001%') FROM public.invoice WHERE id = '$$ || t.id('i2') || $$'$$), 'void/true');

-- ---------------------------------------------------------------- entidad facturadora: su propia configuración; borrar la configuración borra el certificado
SELECT t.as_m('a1');
INSERT INTO public.billing_entity (id, name, cuit, tax_condition) VALUES (t.set_id('ent', gen_random_uuid()), 'Mono Ana', '20123456786', 'MONO');
INSERT INTO public.arca_config (billing_entity_id, point_of_sale) VALUES (t.id('ent'), 1);
SELECT t.eq('cada emisor tiene su configuración', t.cnt($$SELECT 1 FROM public.arca_config$$), 2);
SELECT t.as_m('b1');
SELECT t.fails(format($$INSERT INTO public.arca_config (billing_entity_id, point_of_sale) VALUES (%L, 2)$$, t.id('ent')), 'no existe|row-level', 'no se configura la entidad de otra agencia');
SELECT t.as_service();
SELECT t.eq('el emisor de la entidad usa su CUIT', t.svc('config', jsonb_build_object('config_id', (SELECT id FROM public.arca_config WHERE billing_entity_id = t.id('ent')))) #>> '{issuer,cuit}', '20123456786');
SELECT t.as_m('a1');
DELETE FROM public.arca_config WHERE billing_entity_id IS NULL;
SELECT t.as_postgres();
SELECT t.eq('borrar la configuración borra credenciales y tickets', (SELECT count(*)::int FROM private.arca_credential) + (SELECT count(*)::int FROM private.arca_ticket), 0);

ROLLBACK;
