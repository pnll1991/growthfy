// node --test tests/  — conector de GA4 (js/data/ga4.js): propiedades, reporte de totales, suma por cliente sin mezclar monedas, cliente con
// la red simulada y las orquestaciones compartidas con Search Console usando el «driver» de GA4.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as G from '../js/data/search-console.js';
import * as A from '../js/data/ga4.js';
import * as D from '../js/data/connections.js';

test('copias idénticas en las Edge Functions y catálogo', () => {
  for (const f of ['ga4.js', 'search-console.js']) for (const fn of ['connections', 'connections-hook'])
    assert.equal(readFileSync(new URL(`../supabase/functions/${fn}/${f}`, import.meta.url), 'utf8'), readFileSync(new URL('../js/data/' + f, import.meta.url), 'utf8'), fn + '/' + f);
  const p = D.providerOf('ga4');
  assert.ok(p.available && p.auth === 'oauth' && p.syncs);
  assert.deepEqual(Object.keys(A.GOOGLE_PROVIDERS), ['search_console', 'ga4', 'google_ads']);
  assert.ok(A.GA4_SCOPES.includes('https://www.googleapis.com/auth/analytics.readonly') && !A.GA4_SCOPES.some(s => /analytics(\.edit)?$/.test(s)), 'solo lectura');
  const u = new URL(G.authUrl({ clientId: 'c', redirectUri: 'https://r', state: 's', challenge: 'ch', scopes: A.GOOGLE_PROVIDERS.ga4.scopes }));
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/analytics.readonly openid email');
  const migration = readFileSync(new URL('../supabase/migrations/20261202000100_ga4.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes("ARRAY['search_console', 'ga4']"), 'la base acepta los mismos proveedores de Google');
});

test('propiedades de la cuenta', () => {
  const one = { accountSummaries: [{ displayName: 'Agencia', propertySummaries: [{ property: 'properties/222', displayName: 'Tienda' }, { property: 'properties/111', displayName: 'Sitio' },
    { property: 'accounts/9', displayName: 'no es propiedad' }, { property: 'properties/abc' }, null] }] };
  assert.deepEqual(A.propertiesFrom(one), [{ external_id: 'properties/111', name: 'Sitio' }, { external_id: 'properties/222', name: 'Tienda' }]);
  const two = [one, { accountSummaries: [{ displayName: 'Cliente X', propertySummaries: [{ property: 'properties/333', displayName: 'Sitio' }] }, { displayName: 'Vacía' }] }];
  assert.deepEqual(A.propertiesFrom(two).map(p => p.name), ['Sitio (Agencia)', 'Sitio (Cliente X)', 'Tienda (Agencia)'], 'con varias cuentas, el nombre dice de cuál es');
  assert.deepEqual(A.propertiesFrom({}), []);
  assert.ok(A.isProperty('properties/123') && !A.isProperty('properties/123/x') && !A.isProperty('../accounts/1') && !A.isProperty(''));
});

test('reporte de totales: por nombre de métrica, con la fila de totales o la única fila', () => {
  assert.deepEqual(A.reportQuery('2026-10-01', '2026-10-31'), { dateRanges: [{ startDate: '2026-10-01', endDate: '2026-10-31' }],
    metrics: [{ name: 'sessions' }, { name: 'keyEvents' }, { name: 'totalRevenue' }], metricAggregations: ['TOTAL'] });
  const headers = [{ name: 'totalRevenue' }, { name: 'sessions' }, { name: 'keyEvents' }];
  const row = { metricValues: [{ value: '12345.678' }, { value: '5200' }, { value: '140.4' }] };
  const want = { sessions: 5200, conversions: 140, revenue_cents: 1234568, currency: 'USD' };
  assert.deepEqual(A.totalsFromReport({ metricHeaders: headers, totals: [row], rows: [], metadata: { currencyCode: 'USD' } }), want);
  assert.deepEqual(A.totalsFromReport({ metricHeaders: headers, rows: [row], metadata: { currencyCode: 'USD' } }), want);
  assert.deepEqual(A.totalsFromReport({ metricHeaders: headers, rows: [row] }), { sessions: 5200, conversions: 140, revenue_cents: null, currency: null }, 'sin moneda no hay ingresos');
  assert.deepEqual(A.totalsFromReport({ metricHeaders: headers, rowCount: 0, metadata: { currencyCode: 'ARS' } }), { sessions: 0, conversions: 0, revenue_cents: 0, currency: 'ARS' });
  assert.deepEqual(A.totalsFromReport(null), { sessions: 0, conversions: 0, revenue_cents: null, currency: null });
});

test('suma por cliente y mes sin mezclar monedas', () => {
  const r = (client_id, sessions, conversions, revenue_cents, currency, period = '2026-10-01') => ({ client_id, period, sessions, conversions, revenue_cents, currency });
  assert.deepEqual(A.mergeGa4([r('b', 1, 1, 100, 'USD'), r('a', 10, 2, 500, 'USD'), r('a', 5, 1, 250, 'USD'), r('a', 7, 0, 0, 'USD', '2026-11-01')]), [
    r('a', 15, 3, 750, 'USD'), r('a', 7, 0, 0, 'USD', '2026-11-01'), r('b', 1, 1, 100, 'USD')]);
  assert.deepEqual(A.mergeGa4([r('a', 10, 2, 500, 'USD'), r('a', 5, 1, 250, 'ARS')]), [r('a', 15, 3, null, null)], 'monedas distintas: sesiones y eventos se suman, ingresos no');
  assert.deepEqual(A.mergeGa4([r('a', 10, 2, null, null), r('a', 5, 1, 250, 'ARS')]), [r('a', 15, 3, null, null)]);
});

// ---------------------------------------------------------------- Google simulado
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
function fake(over = {}) {
  const seen = [];
  const fetch = async (url, init = {}) => {
    seen.push({ url, init });
    if (url === G.TOKEN_URL) return res(200, { access_token: 'at-1' });
    if (url.startsWith(A.ADMIN_API + '/accountSummaries')) return (over.summaries || (u => res(200, u.includes('pageToken=p2')
      ? { accountSummaries: [{ displayName: 'Dos', propertySummaries: [{ property: 'properties/222', displayName: 'Tienda' }] }] }
      : { accountSummaries: [{ displayName: 'Uno', propertySummaries: [{ property: 'properties/111', displayName: 'Sitio' }] }], nextPageToken: 'p2' })))(url);
    const m = url.match(/\/(properties\/\d+):runReport$/);
    if (m) { const q = JSON.parse(init.body); return (over.report || (() => res(200, { metricHeaders: A.METRICS.map(name => ({ name })), totals: [{ metricValues: [{ value: '100' }, { value: '4' }, { value: '10.5' }] }], metadata: { currencyCode: 'USD' } })))(m[1], q); }
    return res(404, {});
  };
  return { seen, google: { ...G.createGoogleClient({ fetch, clientId: 'c', clientSecret: 's' }), ...A.createGa4Client({ fetch }) } };
}
function db({ token = 'v1:caja', accounts = [{ external_id: 'properties/111', client_id: 'c1' }] } = {}) {
  const calls = [];
  const svc = async (action, args) => { calls.push([action, args]); if (action === 'get' || action === 'sync_targets') return { connection: { id: 'k' }, token_enc: token, accounts }; if (action === 'put_kpis') return { written: args.rows.length, skipped_manual: 0 }; return { connection: { id: 'k', ...args } }; };
  return { calls, svc, decrypt: async box => 'rt:' + box };
}

test('cliente de GA4: propiedades paginadas y reporte; una propiedad inválida no sale a la red', async () => {
  const f = fake();
  assert.deepEqual(await f.google.properties('at'), [{ external_id: 'properties/111', name: 'Sitio (Uno)' }, { external_id: 'properties/222', name: 'Tienda (Dos)' }]);
  assert.equal(f.seen.length, 2); assert.equal(f.seen[0].init.headers.Authorization, 'Bearer at');
  assert.deepEqual(await f.google.report('at', 'properties/111', '2026-10-01', '2026-10-31'), { sessions: 100, conversions: 4, revenue_cents: 1050, currency: 'USD' });
  assert.equal(f.seen.at(-1).url, A.DATA_API + '/properties/111:runReport');
  const before = f.seen.length;
  await assert.rejects(f.google.report('at', 'properties/1/../../x', 'a', 'b'), e => e instanceof G.GoogleError && /no es válida/.test(e.message));
  assert.equal(f.seen.length, before);
  await assert.rejects(fake({ report: () => res(403, {}) }).google.report('at', 'properties/1', 'a', 'b'), /no dio permiso/);
});

test('las orquestaciones compartidas, con el driver de GA4: propiedades como cuentas y KPIs del canal web', async () => {
  const d = db(), f = fake();
  const r = await G.refreshSites({ svc: d.svc, decrypt: d.decrypt, google: f.google }, A.GA4_DRIVER);
  assert.deepEqual([r.ok, r.message, r.sites], [true, 'Conectó con Google: 2 propiedades.', 2]);
  assert.deepEqual(d.calls.find(c => c[0] === 'put_accounts')[1].accounts.map(a => a.external_id), ['properties/111', 'properties/222']);

  const d2 = db({ accounts: [{ external_id: 'properties/111', client_id: 'c1' }, { external_id: 'properties/222', client_id: 'c1' }] });
  const r2 = await G.syncConnection({ svc: d2.svc, decrypt: d2.decrypt, google: f.google }, { today: '2026-11-12', months: 1 }, A.GA4_DRIVER);
  assert.deepEqual([r2.ok, r2.message], [true, '2 propiedades · 2 meses guardados']);
  assert.deepEqual(d2.calls.find(c => c[0] === 'put_kpis')[1].rows, [
    { client_id: 'c1', period: '2026-10-01', sessions: 200, conversions: 8, revenue_cents: 2100, currency: 'USD' },
    { client_id: 'c1', period: '2026-11-01', sessions: 200, conversions: 8, revenue_cents: 2100, currency: 'USD' }]);

  const d3 = db({ accounts: [] });
  assert.match((await G.syncConnection({ svc: d3.svc, decrypt: d3.decrypt, google: f.google }, { today: '2026-11-12', months: 1 }, A.GA4_DRIVER)).message, /Asigná al menos una propiedad a un cliente/);
  const d4 = db({ accounts: [{ external_id: 'properties/111', client_id: 'c1' }, { external_id: 'properties/222', client_id: 'c2' }] });
  const r4 = await G.syncConnection({ svc: d4.svc, decrypt: d4.decrypt, google: fake({ report: p => (p === 'properties/222' ? res(403, {}) : res(200, { metricHeaders: [{ name: 'sessions' }], rows: [{ metricValues: [{ value: '7' }] }] })) }).google },
    { today: '2026-11-12', months: 0 }, A.GA4_DRIVER);
  assert.match(r4.message, /^1 propiedad · 1 mes guardado · 1 propiedad falló: Google no dio permiso/);
  // Search Console sigue igual por defecto
  assert.match((await G.syncConnection({ svc: db({ accounts: [] }).svc, decrypt: d.decrypt, google: f.google }, { today: '2026-11-12', months: 1 })).message, /Asigná al menos un sitio/);
});
