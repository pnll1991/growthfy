-- Tipos de cambio automáticos: fx_sync guarda las cotizaciones del día solo para las agencias con fuente activa, solo de las monedas que usan,
-- nunca pisa una cotización manual y solo lo puede llamar service_role.
BEGIN;
\ir _setup.sql

SELECT t.as_postgres();
INSERT INTO public.client (tenant_id, name, currency) VALUES (t.id('A'), 'Cliente en USD', 'USD');
UPDATE public.tenant_settings SET report_currency = 'USD' WHERE tenant_id IN (t.id('A'), t.id('B'));
UPDATE public.tenant_settings SET fx_auto_source = 'MEP' WHERE tenant_id = t.id('A');
UPDATE public.tenant_settings SET fx_auto_source = NULL WHERE tenant_id = t.id('B');

-- ---------------------------------------------------------------- permisos
SELECT t.as_m('a1');
SELECT t.fails($$SELECT public.fx_sync('{"USD":{"BNA":1500}}', '2026-11-12')$$, 'permission denied', 'una persona de agencia no llama a fx_sync');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.fx_sync('{"USD":{"BNA":1500}}', '2026-11-12')$$, 'permission denied', 'anon tampoco');

-- ---------------------------------------------------------------- sincronización
SELECT t.as_postgres();
SELECT t.eq('guarda solo USD (la usan clientes y el reporte): EUR no se usa', public.fx_sync('{"USD":{"BNA":1570,"MEP":1588.6},"EUR":{"BNA":1739.4}}', '2026-11-12'), 1);
SELECT t.eq('la agencia A con MEP guarda el MEP',
    t.val($$SELECT rate || '/' || source FROM public.fx_rate WHERE tenant_id = '$$ || t.id('A') || $$' AND currency = 'USD' AND on_date = '2026-11-12'$$), '1588.600000/MEP');
SELECT t.eq('la agencia B (apagado) no recibe nada', t.cnt($$SELECT 1 FROM public.fx_rate WHERE tenant_id = '$$ || t.id('B') || $$'$$), 0);

-- Segunda corrida el mismo día: actualiza la automática.
SELECT t.eq('actualiza la cotización automática del día', public.fx_sync('{"USD":{"BNA":1570,"MEP":1600}}', '2026-11-12'), 1);
SELECT t.eq('quedó la nueva', t.val($$SELECT rate FROM public.fx_rate WHERE tenant_id = '$$ || t.id('A') || $$' AND currency = 'USD' AND on_date = '2026-11-12'$$), '1600.000000');

-- Una manual no se pisa.
UPDATE public.fx_rate SET source = 'manual', rate = 1234 WHERE tenant_id = t.id('A') AND currency = 'USD' AND on_date = '2026-11-12';
SELECT t.eq('no pisa una cotización manual', public.fx_sync('{"USD":{"BNA":1570,"MEP":1700}}', '2026-11-12'), 0);
SELECT t.eq('la manual sigue igual', t.val($$SELECT rate || '/' || source FROM public.fx_rate WHERE tenant_id = '$$ || t.id('A') || $$' AND currency = 'USD' AND on_date = '2026-11-12'$$), '1234.000000/manual');

-- Sin la fuente elegida usa BNA; entrada rara se ignora.
UPDATE public.tenant_settings SET fx_auto_source = 'MEP' WHERE tenant_id = t.id('A');
SELECT t.eq('si la fuente no tiene la moneda usa BNA', public.fx_sync('{"USD":{"BNA":1580}}', '2026-11-13'), 1);
SELECT t.eq('y lo marca BNA', t.val($$SELECT source FROM public.fx_rate WHERE tenant_id = '$$ || t.id('A') || $$' AND on_date = '2026-11-13'$$), 'BNA');
SELECT t.eq('cotización inválida no guarda', public.fx_sync('{"USD":{"BNA":0},"XXX":5}', '2026-11-14'), 0);
SELECT t.fails($$SELECT public.fx_sync('[1]', '2026-11-12')$$, 'Cotizaciones inválidas', 'el formato tiene que ser un objeto');

ROLLBACK;
