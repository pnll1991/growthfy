// node --test tests/  — conector de Meta Ads (js/data/meta-ads.js): inicio de sesión, cuentas publicitarias, totales sin contar dos veces,
// suma por cliente sin mezclar monedas, errores por código, cliente con la red simulada, renovación del acceso y orquestaciones con su «driver».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import * as G from '../js/data/search-console.js';
import * as M from '../js/data/meta-ads.js';
import * as D from '../js/data/connections.js';

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('copias idénticas en las Edge Functions, catálogo e inicio de sesión', () => {
  for (const f of ['meta-ads.js', 'search-console.js']) for (const fn of ['connections', 'connections-hook'])
    assert.equal(readFileSync(new URL(`../supabase/functions/${fn}/${f}`, import.meta.url), 'utf8'), readFileSync(new URL('../js/data/' + f, import.meta.url), 'utf8'), fn + '/' + f);
  const p = D.providerOf('meta_ads');
  assert.ok(p.available && p.auth === 'oauth' && p.syncs);
  assert.deepEqual(D.PROVIDERS.filter(x => !x.available), [], 'todo el catálogo se puede conectar');
  assert.deepEqual(M.META_SCOPES, ['ads_read'], 'solo lectura');
  const u = new URL(M.metaAuthUrl({ appId: '123', redirectUri: 'https://x.supabase.co/functions/v1/connections-hook', state: 's'.repeat(43) }));
  assert.equal(u.origin + u.pathname, 'https://www.facebook.com/v27.0/dialog/oauth');
  assert.deepEqual(Object.fromEntries(u.searchParams), { client_id: '123', redirect_uri: 'https://x.supabase.co/functions/v1/connections-hook', state: 's'.repeat(43), response_type: 'code', scope: 'ads_read' });
  assert.equal(M.metaApi(), 'https://graph.facebook.com/v27.0');
  assert.equal(M.metaApi('v28.0'), 'https://graph.facebook.com/v28.0');
  assert.equal(M.metaApi('v28.0/../x'), 'https://graph.facebook.com/v27.0', 'una versión rara no arma otra dirección');
  const migration = readFileSync(new URL('../supabase/migrations/20261204000100_meta_ads.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes("ARRAY['search_console', 'ga4', 'google_ads', 'meta_ads']"));
});

test('publicar en Facebook e Instagram no concede acceso a campañas y la configuración solo la elige el servidor', () => {
  const args = { appId: '123', redirectUri: 'https://x.supabase.co/functions/v1/connections-hook', state: 's'.repeat(43) };
  const params = flags => new URL(M.metaAuthUrl({ ...args, ...flags })).searchParams;
  const organic = params({ write: true });
  assert.deepEqual(organic.get('scope').split(','), M.META_PUBLISH_SCOPES);
  assert.equal(organic.get('auth_type'), 'rerequest');
  assert.equal(organic.get('scope').includes('ads_management'), false);
  assert.equal(params({ campaigns: true }).get('scope'), 'ads_read');
  assert.deepEqual(params({ write: true, campaigns: true }).get('scope').split(','), [...M.META_PUBLISH_SCOPES, 'ads_management']);
  assert.equal(params({ write: true }).get('scope'), organic.get('scope'));
  const server = readFileSync(new URL('../supabase/functions/connections/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /body\.(write|campaigns)\b/);
  assert.match(server, /META_ENABLE_PUBLISH/);
  assert.match(server, /META_ENABLE_CAMPAIGNS/);
});

test('vencimiento y prueba del secreto de la app', async () => {
  assert.equal(M.expiryOf(5183944, Date.parse('2026-11-13T00:00:00Z')), '2027-01-11T23:59:04.000Z');
  for (const bad of [0, -1, 'x', null, undefined]) assert.equal(M.expiryOf(bad), null, String(bad));
  assert.equal(await M.appSecretProof('token-1', 'secreto'), createHmac('sha256', 'secreto').update('token-1').digest('hex'));
});

test('cuentas publicitarias: con su id, sin repetidos y las cerradas avisadas', () => {
  const pages = [{ data: [{ account_id: '222', name: 'Tienda', account_status: 1 }, { account_id: '111', name: 'Clínica', account_status: 101 }, { account_id: 'abc', name: 'rota' }, null] },
    { data: [{ account_id: '333', name: '' }, { account_id: '222', name: 'Repetida' }] }];
  assert.deepEqual(M.adAccountsFrom(pages), [{ external_id: 'act_111', name: 'Clínica · 111 (cerrada)' }, { external_id: 'act_333', name: 'Cuenta 333' }, { external_id: 'act_222', name: 'Tienda · 222' }]);
  assert.deepEqual(M.adAccountsFrom({}), []);
  assert.ok(M.isAdAccount('act_123') && !M.isAdAccount('123') && !M.isAdAccount('act_1/insights') && !M.isAdAccount('act_') && !M.isAdAccount('../me'));
});

test('totales: clics en el enlace, y cada compra o lead se cuenta una sola vez', () => {
  assert.deepEqual(M.insightsParams('2026-10-01', '2026-10-31'), { level: 'account', fields: 'spend,impressions,inline_link_clicks,actions,action_values,account_currency',
    time_range: '{"since":"2026-10-01","until":"2026-10-31"}' });
  assert.throws(() => M.insightsParams('2026-10-01', 'ayer'), /rango de fechas/);
  const row = { spend: '5339.505', impressions: '361324', inline_link_clicks: '4120', clicks: '9000', account_currency: 'USD',
    actions: [{ action_type: 'link_click', value: '4120' }, { action_type: 'offsite_conversion.fb_pixel_purchase', value: '38' }, { action_type: 'purchase', value: '40' }, { action_type: 'omni_purchase', value: '41' },
      { action_type: 'offsite_conversion.fb_pixel_lead', value: '9' }, { action_type: 'lead', value: '12' }],
    action_values: [{ action_type: 'purchase', value: '900' }, { action_type: 'omni_purchase', value: '1234.567' }] };
  assert.deepEqual(M.totalsFromInsights({ data: [row] }), { spend_cents: 533951, impressions: 361324, clicks: 4120, leads: 12, conversions: 41, revenue_cents: 123457, currency: 'USD' });
  const pixelOnly = { ...row, actions: [{ action_type: 'offsite_conversion.fb_pixel_purchase', value: '38' }, { action_type: 'offsite_conversion.fb_pixel_lead', value: '9' }], action_values: [{ action_type: 'offsite_conversion.fb_pixel_purchase', value: '10' }] };
  assert.deepEqual([M.totalsFromInsights({ data: [pixelOnly] }).conversions, M.totalsFromInsights({ data: [pixelOnly] }).leads, M.totalsFromInsights({ data: [pixelOnly] }).revenue_cents], [38, 9, 1000], 'sin el total, la parte que haya');
  assert.equal(M.totalsFromInsights({ data: [{ impressions: '10', inline_link_clicks: '50' }] }).clicks, 10, 'los clics nunca superan las impresiones');
  const zero = { spend_cents: 0, impressions: 0, clicks: 0, leads: 0, conversions: 0, revenue_cents: 0, currency: null };
  assert.deepEqual(M.totalsFromInsights({ data: [] }), zero, 'una cuenta sin actividad');
  assert.deepEqual(M.totalsFromInsights(null), zero);
  assert.deepEqual(M.totalsFromInsights({ data: [{ spend: 'x', impressions: -3, account_currency: 'pesos' }] }), zero);
});

test('suma por cliente y mes sin mezclar monedas', () => {
  const r = (client_id, spend_cents, currency) => ({ client_id, period: '2026-10-01', spend_cents, impressions: 100, clicks: 10, leads: 2, conversions: 1, revenue_cents: spend_cents * 2, currency });
  assert.deepEqual(M.mergeMeta([r('b', 500, 'USD'), r('a', 300, 'ARS'), r('a', 200, 'ARS')]), [
    { client_id: 'a', period: '2026-10-01', spend_cents: 500, impressions: 200, clicks: 20, leads: 4, conversions: 2, revenue_cents: 1000, currency: 'ARS' },
    { client_id: 'b', period: '2026-10-01', spend_cents: 500, impressions: 100, clicks: 10, leads: 2, conversions: 1, revenue_cents: 1000, currency: 'USD' }]);
  assert.deepEqual(M.mergeMeta([r('a', 300, 'ARS'), r('a', 200, 'USD')]), [{ client_id: 'a', period: '2026-10-01', spend_cents: null, impressions: 200, clicks: 20, leads: 4, conversions: 2, revenue_cents: null, currency: null }]);
  const idle = { client_id: 'a', period: '2026-10-01', spend_cents: 0, impressions: 0, clicks: 0, leads: 0, conversions: 0, revenue_cents: 0, currency: null };
  assert.equal(M.mergeMeta([r('a', 300, 'ARS'), idle])[0].currency, 'ARS', 'una cuenta sin actividad no cuenta como otra moneda');
  assert.deepEqual(M.mergeMeta([idle]), [idle]);
});

test('errores de Meta: por código y sin dejar salir su texto', () => {
  const e = (code, status = 400, sub) => M.metaFailure(status, { message: 'secreto de la cuenta', type: 'OAuthException', code, error_subcode: sub });
  for (const [code, sub] of [[190, 463], [190, 460], [190, undefined], [102, undefined]]) assert.ok(e(code, 400, sub).reauth && e(code, 400, sub).message === M.META_REAUTH_TEXT, String(code));
  assert.ok(M.metaFailure(401, null).reauth);
  for (const code of [10, 200, 294]) assert.match(e(code).message, /no dio permiso/);
  for (const code of [4, 17, 613, 80000, 80004]) assert.match(e(code).message, /demasiadas consultas/);
  assert.match(e(100).message, /no encontró esa cuenta/);
  assert.match(e(2, 500).message, /no respondió bien/);
  assert.equal(e(368).message, 'Meta respondió con un error (368).');
  assert.equal(M.metaFailure(400, null).message, 'Meta respondió con un error.');
  for (const code of [190, 200, 17, 100, 368]) assert.ok(!/secreto/.test(e(code).message) && e(code).expected);
});

test('cliente: canje del código por un acceso largo, cuentas paginadas y totales, siempre con la prueba del secreto', async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url); calls.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), auth: init.headers?.Authorization || '' });
    if (u.pathname.endsWith('/oauth/access_token')) return u.searchParams.get('grant_type') ? res(200, { access_token: 'LARGO', token_type: 'bearer', expires_in: 5183944 }) : res(200, { access_token: 'corto', expires_in: 3600 });
    if (u.pathname.endsWith('/me')) return res(200, { id: '99', name: 'Ana Norte' });
    if (u.pathname.endsWith('/me/adaccounts')) return u.searchParams.get('after')
      ? res(200, { data: [{ account_id: '222', name: 'Tienda' }], paging: { cursors: { after: 'fin' } } })
      : res(200, { data: [{ account_id: '111', name: 'Clínica' }], paging: { cursors: { after: 'c1' }, next: 'https://graph.facebook.com/otra' } });
    if (u.pathname.endsWith('/act_111/insights')) return res(200, { data: [{ spend: '100.5', impressions: '1000', inline_link_clicks: '50', account_currency: 'ARS', actions: [{ action_type: 'lead', value: '3' }] }] });
    return res(400, { error: { message: 'no', code: 100 } });
  };
  const c = M.createMetaClient({ fetch, appId: 'APP', appSecret: 'SECRETO' });
  const got = await c.exchange('codigo', 'https://r/hook');
  assert.deepEqual([got.token, got.label, typeof got.expiresAt], ['LARGO', 'Ana Norte', 'string']);
  assert.deepEqual(calls.map(k => k.path), ['/v27.0/oauth/access_token', '/v27.0/oauth/access_token', '/v27.0/me']);
  assert.deepEqual(calls[0].q, { client_id: 'APP', redirect_uri: 'https://r/hook', client_secret: 'SECRETO', code: 'codigo' });
  assert.deepEqual(calls[1].q, { grant_type: 'fb_exchange_token', client_id: 'APP', client_secret: 'SECRETO', fb_exchange_token: 'corto' });
  const proof = createHmac('sha256', 'SECRETO').update('LARGO').digest('hex');
  assert.deepEqual([calls[2].auth, calls[2].q.appsecret_proof], ['Bearer LARGO', proof]);
  assert.ok(!('access_token' in calls[2].q), 'el acceso no viaja en la dirección');

  calls.length = 0;
  assert.equal(await c.accessToken('LARGO'), 'LARGO');
  assert.deepEqual(await c.metaAccounts('LARGO'), [{ external_id: 'act_111', name: 'Clínica · 111' }, { external_id: 'act_222', name: 'Tienda · 222' }]);
  assert.deepEqual(calls.map(k => k.q.after || ''), ['', 'c1'], 'sigue el cursor, no la dirección que manda Meta');
  calls.length = 0;
  assert.deepEqual(await c.metaTotals('LARGO', 'act_111', '2026-10-01', '2026-10-31'), { spend_cents: 10050, impressions: 1000, clicks: 50, leads: 3, conversions: 0, revenue_cents: 0, currency: 'ARS' });
  assert.deepEqual([calls[0].path, calls[0].q.level, calls[0].q.time_range, calls[0].q.appsecret_proof], ['/v27.0/act_111/insights', 'account', '{"since":"2026-10-01","until":"2026-10-31"}', proof]);
  await assert.rejects(c.metaTotals('LARGO', 'act_1/../me', '2026-10-01', '2026-10-31'), /no es válida/);
  assert.equal(calls.length, 1, 'un identificador raro no sale a la red');
  await assert.rejects(c.metaTotals('LARGO', 'act_999', '2026-10-01', '2026-10-31'), /no encontró esa cuenta/);
  // un error que llega con estado 200 también es un error; un acceso vencido pide reconectar
  await assert.rejects(M.createMetaClient({ fetch: async () => res(200, { error: { code: 190, error_subcode: 463 } }), appId: 'a', appSecret: 's' }).metaAccounts('t'), e => e.reauth === true);
  await assert.rejects(M.createMetaClient({ fetch: async () => { throw new Error('red'); }, appId: 'a', appSecret: 's' }).metaAccounts('t'), /No se pudo llegar a Meta/);
});

test('renovación del acceso: solo cuando falta poco, y nunca corta la sincronización', async () => {
  const now = Date.parse('2026-11-13T00:00:00Z'), day = 86400000, iso = d => new Date(now + d * day).toISOString();
  const run = async (expiresIn, extend = async () => ({ token: 'NUEVO', expiresAt: iso(60) })) => {
    const log = [];
    const svc = async (a, args) => { log.push([a, args]); return a === 'get' ? { token_enc: 'box', connection: { secret_expires_at: expiresIn == null ? null : iso(expiresIn) } } : {}; };
    const ok = await M.renewAccess({ svc, decrypt: async b => 'viejo:' + b, encrypt: async t => 'enc:' + t, meta: { extend: async t => { log.push(['extend', t]); return extend(t); } } }, now);
    return [ok, log.filter(l => l[0] !== 'get')];
  };
  assert.deepEqual(await run(45), [false, []], 'falta mucho: no se toca');
  assert.deepEqual(await run(null), [false, []], 'sin vencimiento');
  assert.deepEqual(await run(-1), [false, []], 'ya venció: Meta no cambia un acceso vencido');
  assert.deepEqual(await run(20), [true, [['extend', 'viejo:box'], ['renew_secret', { token_enc: 'enc:NUEVO', expires_at: iso(60) }]]]);
  assert.deepEqual((await run(20, async () => ({ token: 'IGUAL', expiresAt: iso(20) })))[0], false, 'si Meta devuelve el mismo vencimiento, no se guarda');
  assert.deepEqual((await run(20, async () => { throw new Error('x'); }))[0], false, 'si falla, sigue con el que tiene');
});

test('orquestaciones con el driver de Meta: los mensajes nombran a Meta', async () => {
  const log = [], meta = { accessToken: async t => t, metaAccounts: async () => [{ external_id: 'act_1', name: 'Uno · 1' }, { external_id: 'act_2', name: 'Dos · 2' }],
    metaTotals: async (_t, id) => { if (id === 'act_9') throw new G.GoogleError(M.META_REAUTH_TEXT, { reauth: true }); return { spend_cents: 1000, impressions: 100, clicks: 10, leads: 1, conversions: 0, revenue_cents: 0, currency: 'ARS' }; } };
  const svcWith = (accounts, token = 'box') => async (action, args) => {
    log.push([action, args]);
    if (action === 'get') return { token_enc: token };
    if (action === 'sync_targets') return { token_enc: token, accounts };
    if (action === 'put_kpis') return { written: args.rows.length, skipped_manual: 0 };
    return { connection: { id: 'cn' } };
  };
  const decrypt = async b => b;
  assert.equal((await G.refreshSites({ svc: svcWith([]), decrypt, google: meta }, M.META_DRIVER)).message, 'Conectó con Meta: 2 cuentas publicitarias.');
  assert.equal((await G.refreshSites({ svc: svcWith([], null), decrypt, google: meta }, M.META_DRIVER)).message, 'Falta conectar la cuenta de Meta.');
  assert.equal((await G.syncConnection({ svc: svcWith([]), decrypt, google: meta }, { today: '2026-11-13', months: 0 }, M.META_DRIVER)).message, 'Asigná al menos una cuenta publicitaria a un cliente para traer sus datos.');
  log.length = 0;
  const s = await G.syncConnection({ svc: svcWith([{ external_id: 'act_1', client_id: 'a' }, { external_id: 'act_2', client_id: 'a' }]), decrypt, google: meta }, { today: '2026-11-13', months: 1 }, M.META_DRIVER);
  assert.deepEqual([s.ok, s.message], [true, '2 cuentas publicitarias · 2 meses guardados']);
  assert.deepEqual(log.find(l => l[0] === 'put_kpis')[1].rows.map(r => [r.client_id, r.period, r.spend_cents, r.leads, r.currency]), [['a', '2026-10-01', 2000, 2, 'ARS'], ['a', '2026-11-01', 2000, 2, 'ARS']]);
  const gone = await G.syncConnection({ svc: svcWith([{ external_id: 'act_9', client_id: 'a' }]), decrypt, google: meta }, { today: '2026-11-13', months: 0 }, M.META_DRIVER);
  assert.deepEqual([gone.ok, gone.message], [false, M.META_REAUTH_TEXT], 'un acceso vencido corta y pide reconectar');
  // los servicios de Google siguen diciendo Google
  assert.equal((await G.refreshSites({ svc: svcWith([], null), decrypt, google: meta })).message, 'Falta conectar la cuenta de Google.');
});
