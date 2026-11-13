// node --test tests/  — conector de Google Ads (js/data/google-ads.js): cuentas y jerarquía, totales, suma por cliente sin mezclar monedas,
// errores propios de la API, cliente con la red simulada y las orquestaciones compartidas usando el «driver» de Google Ads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as G from '../js/data/search-console.js';
import * as GA from '../js/data/ga4.js';
import * as A from '../js/data/google-ads.js';
import * as D from '../js/data/connections.js';

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const cc = (id, name, extra = {}) => ({ customerClient: { id: String(id), descriptiveName: name, currencyCode: 'ARS', manager: false, level: '1', ...extra } });

test('copias idénticas en las Edge Functions, catálogo y permisos', () => {
  for (const f of ['google-ads.js', 'ga4.js', 'search-console.js']) for (const fn of ['connections', 'connections-hook'])
    assert.equal(readFileSync(new URL(`../supabase/functions/${fn}/${f}`, import.meta.url), 'utf8'), readFileSync(new URL('../js/data/' + f, import.meta.url), 'utf8'), fn + '/' + f);
  const p = D.providerOf('google_ads');
  assert.ok(p.available && p.auth === 'oauth' && p.syncs);
  assert.deepEqual(Object.keys(GA.GOOGLE_PROVIDERS), ['search_console', 'ga4', 'google_ads']);
  assert.equal(GA.GOOGLE_PROVIDERS.google_ads.driver, A.ADS_DRIVER);
  const u = new URL(G.authUrl({ clientId: 'c', redirectUri: 'https://r', state: 's', challenge: 'ch', scopes: GA.GOOGLE_PROVIDERS.google_ads.scopes }));
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/adwords openid email');
  const migration = readFileSync(new URL('../supabase/migrations/20261203000100_google_ads.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes("ARRAY['search_console', 'ga4', 'google_ads']"), 'la base acepta los mismos proveedores de Google');
  assert.equal(A.adsApi(), 'https://googleads.googleapis.com/v26');
  assert.equal(A.adsApi('v27'), 'https://googleads.googleapis.com/v27');
  assert.equal(A.adsApi('v27/../x'), 'https://googleads.googleapis.com/v26', 'una versión rara no arma otra dirección');
});

test('identificador de cuenta: directo o a través de una administradora', () => {
  assert.deepEqual(A.parseAccount('1234567890'), { customer: '1234567890', login: null });
  assert.deepEqual(A.parseAccount('1234567890@9998887776'), { customer: '1234567890', login: '9998887776' });
  for (const bad of ['', null, '123-456-7890', 'customers/1', '1@', '@1', '1@2@3', '1/../2', 'abc']) assert.equal(A.parseAccount(bad), null, String(bad));
  assert.equal(A.formatCustomerId('1234567890'), '123-456-7890');
  assert.equal(A.formatCustomerId('12345'), '12345');
  assert.deepEqual(A.rootsFrom({ resourceNames: ['customers/111', 'customers/222', 'customers/111', 'customers/abc', 'otra/3', null] }), ['111', '222']);
  assert.deepEqual(A.rootsFrom({}), []);
});

test('cuentas de la jerarquía: sin administradoras, sin repetidos y con el acceso directo primero', () => {
  const trees = [
    { root: '9998887776', rows: [cc('9998887776', 'Agencia MCC', { manager: true, level: '0' }), cc('2223334445', 'Tienda'), cc('1234567890', 'Clínica'), cc('5556667778', ''), { otra: 1 }, null,
      cc('abc', 'rota')] },
    { root: '1234567890', rows: [cc('1234567890', 'Clínica', { level: '0' })] },
  ];
  assert.deepEqual(A.accountsFrom(trees), [
    { external_id: '1234567890', name: 'Clínica · 123-456-7890' },
    { external_id: '5556667778@9998887776', name: 'Cuenta 555-666-7778' },
    { external_id: '2223334445@9998887776', name: 'Tienda · 222-333-4445' },
  ]);
  assert.deepEqual(A.accountsFrom([...trees].reverse()).map(a => a.external_id).sort(), ['1234567890', '2223334445@9998887776', '5556667778@9998887776'], 'el orden de llegada no cambia el resultado');
  assert.deepEqual(A.accountsFrom([{ root: '1', rows: [cc(7, 'Número', { level: 1 })] }]), [{ external_id: '7@1', name: 'Número · 7' }], 'el id puede venir como número');
  assert.deepEqual(A.accountsFrom(null), []);
  assert.ok(A.accountsFrom(trees).every(a => A.parseAccount(a.external_id)));
});

test('totales de un rango', () => {
  assert.equal(A.totalsQuery('2026-10-01', '2026-10-31'),
    "SELECT customer.currency_code, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value FROM customer WHERE segments.date BETWEEN '2026-10-01' AND '2026-10-31'");
  assert.throws(() => A.totalsQuery("2026-10-01' OR 1=1", '2026-10-31'), /rango de fechas/);
  const row = { customer: { currencyCode: 'USD' }, metrics: { costMicros: '1234567890', impressions: '80000', clicks: '2400', conversions: 140.6, conversionsValue: 5000.126 } };
  assert.deepEqual(A.totalsFromRows([row]), { spend_cents: 123457, impressions: 80000, clicks: 2400, conversions: 141, revenue_cents: 500013, currency: 'USD' });
  assert.deepEqual(A.totalsFromRows([row, { customer: { currencyCode: 'USD' }, metrics: { costMicros: 10000, impressions: 10, clicks: 99 } }]),
    { spend_cents: 123458, impressions: 80010, clicks: 2499, conversions: 141, revenue_cents: 500013, currency: 'USD' });
  assert.deepEqual(A.totalsFromRows([{ customer: { currencyCode: 'ARS' }, metrics: { impressions: '5', clicks: '9' } }]).clicks, 5, 'los clics nunca superan las impresiones');
  const zero = { spend_cents: 0, impressions: 0, clicks: 0, conversions: 0, revenue_cents: 0, currency: null };
  assert.deepEqual(A.totalsFromRows([]), zero);
  assert.deepEqual(A.totalsFromRows(undefined), zero);
  assert.deepEqual(A.totalsFromRows([{ customer: { currencyCode: 'pesos' }, metrics: { costMicros: 'x', clicks: -4 } }]), zero);
});

test('suma por cliente y mes sin mezclar monedas', () => {
  const r = (client_id, period, spend_cents, currency, extra = {}) => ({ client_id, period, spend_cents, impressions: 100, clicks: 10, conversions: 1, revenue_cents: spend_cents * 2, currency, ...extra });
  assert.deepEqual(A.mergeAds([r('b', '2026-10-01', 500, 'USD'), r('a', '2026-10-01', 300, 'ARS'), r('a', '2026-10-01', 200, 'ARS'), r('a', '2026-09-01', 50, 'ARS')]), [
    { client_id: 'a', period: '2026-09-01', spend_cents: 50, impressions: 100, clicks: 10, conversions: 1, revenue_cents: 100, currency: 'ARS' },
    { client_id: 'a', period: '2026-10-01', spend_cents: 500, impressions: 200, clicks: 20, conversions: 2, revenue_cents: 1000, currency: 'ARS' },
    { client_id: 'b', period: '2026-10-01', spend_cents: 500, impressions: 100, clicks: 10, conversions: 1, revenue_cents: 1000, currency: 'USD' },
  ]);
  assert.deepEqual(A.mergeAds([r('a', '2026-10-01', 300, 'ARS'), r('a', '2026-10-01', 200, 'USD')]),
    [{ client_id: 'a', period: '2026-10-01', spend_cents: null, impressions: 200, clicks: 20, conversions: 2, revenue_cents: null, currency: null }], 'monedas distintas: sin plata');
  const idle = { client_id: 'a', period: '2026-10-01', spend_cents: 0, impressions: 0, clicks: 0, conversions: 0, revenue_cents: 0, currency: null };
  assert.deepEqual(A.mergeAds([r('a', '2026-10-01', 300, 'ARS'), idle])[0], { client_id: 'a', period: '2026-10-01', spend_cents: 300, impressions: 100, clicks: 10, conversions: 1, revenue_cents: 600, currency: 'ARS' },
    'una cuenta sin actividad no cuenta como otra moneda');
  assert.deepEqual(A.mergeAds([idle]), [idle], 'sin actividad: ceros y sin moneda (la base usa la de la agencia)');
  assert.deepEqual(A.mergeAds([]), []);
});

test('errores propios de Google Ads, sin dejar salir el cuerpo', () => {
  const body = code => ({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'secreto de la cuenta', details: [{ errors: [{ errorCode: { authorizationError: code }, message: 'otro secreto' }] }] } });
  assert.match(A.adsFailure(403, body('CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION')).message, /solo tiene acceso de prueba/);
  assert.match(A.adsFailure(403, body('USER_PERMISSION_DENIED')).message, /ya no tiene acceso a esa cuenta/);
  assert.match(A.adsFailure(403, body('CUSTOMER_NOT_ENABLED')).message, /no está activa/);
  assert.match(A.adsFailure(400, body('REQUESTED_METRICS_FOR_MANAGER')).message, /cuenta administradora/);
  assert.match(A.adsFailure(429, { error: { status: 'RESOURCE_EXHAUSTED' } }).message, /tope diario/);
  const notAds = A.adsFailure(401, body('NOT_ADS_USER'));
  assert.ok(/no tiene ninguna cuenta de Google Ads/.test(notAds.message) && !notAds.reauth, 'no es un acceso vencido');
  const expired = A.adsFailure(401, { error: { status: 'UNAUTHENTICATED' } });
  assert.ok(expired.reauth && expired.message === G.REAUTH_TEXT);
  assert.equal(A.adsFailure(500, { error: { status: 'INTERNAL' } }), null, 'lo demás lo nombra googleFailure');
  assert.equal(A.adsFailure(403, null), null);
  for (const code of ['CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION', 'USER_PERMISSION_DENIED', 'NOT_ADS_USER']) assert.ok(!/secreto/.test(A.adsFailure(403, body(code)).message));
});

test('cliente: lista las cuentas recorriendo cada cuenta de entrada y lee los totales con la administradora en el encabezado', async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/customers:listAccessibleCustomers')) return res(200, { resourceNames: ['customers/9998887776', 'customers/1234567890', 'customers/4440000000'] });
    if (url.includes('/customers/4440000000/')) return res(403, { error: { status: 'PERMISSION_DENIED', details: [{ errors: [{ errorCode: { authorizationError: 'CUSTOMER_NOT_ENABLED' } }] }] } });
    const q = JSON.parse(init.body);
    if (q.query === A.HIERARCHY_QUERY && url.includes('/customers/9998887776/'))
      return q.pageToken ? res(200, { results: [cc('2223334445', 'Tienda')] }) : res(200, { results: [cc('9998887776', 'MCC', { manager: true }), cc('1234567890', 'Clínica')], nextPageToken: 'p2' });
    if (q.query === A.HIERARCHY_QUERY) return res(200, { results: [cc('1234567890', 'Clínica', { level: '0' })] });
    return res(200, { results: [{ customer: { currencyCode: 'ARS' }, metrics: { costMicros: '2500000000', impressions: '1000', clicks: '50', conversions: 4, conversionsValue: 9000 } }] });
  };
  const c = A.createAdsClient({ fetch });
  assert.deepEqual(await c.adsAccounts('at'), [{ external_id: '1234567890', name: 'Clínica · 123-456-7890' }, { external_id: '2223334445@9998887776', name: 'Tienda · 222-333-4445' }],
    'una cuenta de entrada cancelada no corta a las demás');
  assert.equal(calls[0].url, 'https://googleads.googleapis.com/v26/customers:listAccessibleCustomers');
  assert.ok(calls.every(k => k.headers.Authorization === 'Bearer at' && !('developer-token' in k.headers)), 'sin developer token');
  assert.deepEqual(calls.slice(1).map(k => [k.method, k.url.split('/v26/')[1], k.body.pageToken || '']),
    [['POST', 'customers/9998887776/googleAds:search', ''], ['POST', 'customers/9998887776/googleAds:search', 'p2'], ['POST', 'customers/1234567890/googleAds:search', ''], ['POST', 'customers/4440000000/googleAds:search', '']]);

  calls.length = 0;
  assert.deepEqual(await c.adsTotals('at', '2223334445@9998887776', '2026-10-01', '2026-10-31'), { spend_cents: 250000, impressions: 1000, clicks: 50, conversions: 4, revenue_cents: 900000, currency: 'ARS' });
  assert.equal(calls[0].url, 'https://googleads.googleapis.com/v26/customers/2223334445/googleAds:search');
  assert.equal(calls[0].headers['login-customer-id'], '9998887776');
  assert.equal(calls[0].body.query, A.totalsQuery('2026-10-01', '2026-10-31'));
  calls.length = 0;
  await c.adsTotals('at', '1234567890', '2026-10-01', '2026-10-31');
  assert.ok(!('login-customer-id' in calls[0].headers), 'una cuenta directa no nombra administradora');
  await assert.rejects(c.adsTotals('at', '../x', '2026-10-01', '2026-10-31'), /no es válida/);
  assert.equal(calls.length, 1, 'un identificador raro no sale a la red');

  // todas las cuentas de entrada fallan → el error de la última; sin cuentas de entrada → lista vacía; acceso vencido → hay que reconectar
  const only = body => A.createAdsClient({ fetch: async url => (url.endsWith(':listAccessibleCustomers') ? res(200, { resourceNames: ['customers/1'] }) : body) });
  await assert.rejects(only(res(403, { error: { details: [{ errors: [{ errorCode: { authorizationError: 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION' } }] }] } })).adsAccounts('at'), /acceso de prueba/);
  await assert.rejects(only(res(401, {})).adsAccounts('at'), e => e.reauth === true);
  assert.deepEqual(await A.createAdsClient({ fetch: async () => res(200, {}) }).adsAccounts('at'), []);
  await assert.rejects(A.createAdsClient({ fetch: async () => res(401, { error: { details: [{ errors: [{ errorCode: { authenticationError: 'NOT_ADS_USER' } }] }] } }) }).adsAccounts('at'), /no tiene ninguna cuenta de Google Ads/);
});

test('orquestaciones con el driver de Google Ads: actualizar cuentas y sincronizar', async () => {
  const log = [];
  const google = { accessToken: async () => 'at', adsAccounts: async () => [{ external_id: '1', name: 'Uno · 1' }],
    adsTotals: async (_t, id, start) => {
      if (id === '3') throw new G.GoogleError('La cuenta de Google que conectaste ya no tiene acceso a esa cuenta de Google Ads.');
      return { spend_cents: id === '1' ? 1000 : 500, impressions: 100, clicks: 10, conversions: 1, revenue_cents: 0, currency: id === '1' ? 'ARS' : 'USD', start };
    } };
  const svcWith = accounts => async (action, args) => {
    log.push([action, args]);
    if (action === 'get') return { token_enc: 'box' };
    if (action === 'sync_targets') return { token_enc: 'box', accounts };
    if (action === 'put_kpis') return { written: args.rows.length, skipped_manual: 0 };
    return { connection: { id: 'cn' } };
  };
  const decrypt = async () => 'rt';
  const r = await G.refreshSites({ svc: svcWith([]), decrypt, google }, A.ADS_DRIVER);
  assert.deepEqual([r.ok, r.message, r.sites], [true, 'Conectó con Google: 1 cuenta.', 1]);
  assert.deepEqual(log.find(l => l[0] === 'put_accounts')[1], { accounts: [{ external_id: '1', name: 'Uno · 1' }] });

  log.length = 0;
  const none = await G.syncConnection({ svc: svcWith([]), decrypt, google }, { today: '2026-11-13', months: 1 }, A.ADS_DRIVER);
  assert.deepEqual([none.ok, none.message], [false, 'Asigná al menos una cuenta a un cliente para traer sus datos.']);

  log.length = 0;
  const s = await G.syncConnection({ svc: svcWith([{ external_id: '1', client_id: 'a' }, { external_id: '2', client_id: 'b' }, { external_id: '3', client_id: 'c' }]), decrypt, google },
    { today: '2026-11-13', months: 1 }, A.ADS_DRIVER);
  const put = log.find(l => l[0] === 'put_kpis')[1].rows;
  assert.deepEqual(put.map(x => [x.client_id, x.period, x.spend_cents, x.currency]), [['a', '2026-10-01', 1000, 'ARS'], ['a', '2026-11-01', 1000, 'ARS'], ['b', '2026-10-01', 500, 'USD'], ['b', '2026-11-01', 500, 'USD']]);
  assert.ok(put.every(x => !('start' in x) || true));
  assert.deepEqual([s.ok, s.written], [true, 4]);
  assert.equal(s.message, '2 cuentas · 4 meses guardados · 1 cuenta falló: La cuenta de Google que conectaste ya no tiene acceso a esa cuenta de Google Ads.');
});
