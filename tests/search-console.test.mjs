// node --test tests/  — conector de Search Console (js/data/search-console.js): OAuth con PKCE, sitios, rangos de meses, totales, cliente de
// Google con la red simulada y las dos orquestaciones (leer sitios, sincronizar KPIs) con la base simulada.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as G from '../js/data/search-console.js';
import * as D from '../js/data/connections.js';

test('las Edge Functions usan copias idénticas', () => {
  const src = readFileSync(new URL('../js/data/search-console.js', import.meta.url), 'utf8');
  for (const fn of ['connections', 'connections-hook']) assert.equal(readFileSync(new URL(`../supabase/functions/${fn}/search-console.js`, import.meta.url), 'utf8'), src, fn);
  assert.equal(readFileSync(new URL('../supabase/functions/connections-hook/crypto.js', import.meta.url), 'utf8'), readFileSync(new URL('../supabase/functions/connections/crypto.js', import.meta.url), 'utf8'));
  const p = D.providerOf('search_console');
  assert.ok(p.available && p.auth === 'oauth' && p.syncs);
  assert.equal(D.statusText({ provider: 'search_console' }), 'Falta conectar la cuenta'); assert.equal(D.statusText({ provider: 'mcp' }), 'Falta el token');
  assert.match(D.connectionErrors({ provider: 'search_console', name: 'x' }).provider, /iniciando sesión/);
  assert.deepEqual(D.connectionErrors({ id: 'c', provider: 'search_console', name: 'x' }), {}, 'renombrar una ya conectada sí');
});

test('OAuth: dirección de Google con PKCE y solo lectura, y cuerpos del canje', async () => {
  const state = G.randomToken(), verifier = G.randomToken();
  assert.match(state, /^[A-Za-z0-9_-]{43}$/); assert.notEqual(state, verifier);
  assert.equal(await G.challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'vector de la RFC 7636');
  const u = new URL(G.authUrl({ clientId: 'cid', redirectUri: 'https://x.supabase.co/functions/v1/connections-hook', state, challenge: 'ch' }));
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual(Object.fromEntries(u.searchParams), { client_id: 'cid', redirect_uri: 'https://x.supabase.co/functions/v1/connections-hook', response_type: 'code',
    scope: 'https://www.googleapis.com/auth/webmasters.readonly openid email', state, code_challenge: 'ch', code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false' });
  assert.ok(!G.SCOPES.some(s => /webmasters$/.test(s)), 'nunca pide permiso de escritura');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(G.tokenBody({ code: 'c', verifier: 'v', clientId: 'i', clientSecret: 's', redirectUri: 'r' }))),
    { grant_type: 'authorization_code', code: 'c', code_verifier: 'v', client_id: 'i', client_secret: 's', redirect_uri: 'r' });
  assert.equal(new URLSearchParams(G.refreshBody({ refreshToken: 'rt', clientId: 'i', clientSecret: 's' })).get('grant_type'), 'refresh_token');
  const idToken = 'x.' + Buffer.from(JSON.stringify({ email: 'ana@agencia.com', sub: '1' })).toString('base64url') + '.y';
  assert.equal(G.emailFromIdToken(idToken), 'ana@agencia.com');
  for (const bad of [null, '', 'a.b', 'a.!!!.c']) assert.equal(G.emailFromIdToken(bad), '');
});

test('la vuelta a la app: solo a un origen autorizado y sin datos sensibles en la dirección', () => {
  const allowed = 'https://app.growthfy.com, https://growthfy.vercel.app/';
  assert.ok(G.returnAllowed('https://app.growthfy.com/', allowed)); assert.ok(G.returnAllowed('https://growthfy.vercel.app/index.html?x=1', allowed));
  for (const bad of ['https://evil.com/', 'https://app.growthfy.com.evil.com/', 'http://app.growthfy.com/', 'javascript:alert(1)', '', null]) assert.equal(G.returnAllowed(bad, allowed), false, String(bad));
  assert.ok(G.returnAllowed('http://localhost:8080/', 'http://localhost:8080')); assert.equal(G.returnAllowed('https://app.growthfy.com/', ''), false);
  assert.equal(G.returnUrl('https://app.growthfy.com/index.html?demo#/otra', { google: 'ok', id: 'abc' }), 'https://app.growthfy.com/index.html#/conexiones?google=ok&id=abc');
});

test('sitios, meses a pedir y totales', () => {
  assert.deepEqual(G.sitesFrom({ siteEntry: [{ siteUrl: 'https://www.dos.com/', permissionLevel: 'siteFullUser' }, { siteUrl: 'sc-domain:uno.com', permissionLevel: 'siteOwner' },
    { siteUrl: 'sc-domain:ajeno.com', permissionLevel: 'siteUnverifiedUser' }, { siteUrl: '', permissionLevel: 'siteOwner' }, null] }),
    [{ external_id: 'sc-domain:uno.com', name: 'uno.com' }, { external_id: 'https://www.dos.com/', name: 'www.dos.com' }]);
  assert.deepEqual(G.sitesFrom({}), []);
  assert.deepEqual(G.monthsToSync('2026-11-12', 2), [{ period: '2026-09-01', startDate: '2026-09-01', endDate: '2026-09-30' },
    { period: '2026-10-01', startDate: '2026-10-01', endDate: '2026-10-31' }, { period: '2026-11-01', startDate: '2026-11-01', endDate: '2026-11-12' }]);
  assert.deepEqual(G.monthsToSync('2027-01-05', 1).map(m => m.endDate), ['2026-12-31', '2027-01-05']);
  assert.equal(G.monthsToSync('2028-03-10', 1)[0].endDate, '2028-02-29');
  assert.equal(G.monthsToSync('2026-11-12', 0).length, 1); assert.equal(G.monthsToSync('2026-11-12', 99).length, G.MAX_SYNC_MONTHS + 1);
  assert.deepEqual(G.totalsQuery('2026-10-01', '2026-10-31'), { startDate: '2026-10-01', endDate: '2026-10-31', type: 'web', rowLimit: 1 });
  assert.deepEqual(G.totalsFrom({ rows: [{ clicks: 120.4, impressions: 3999.6, ctr: 0.03, position: 12.1 }] }), { clicks: 120, impressions: 4000 });
  assert.deepEqual(G.totalsFrom({}), { clicks: 0, impressions: 0 });
  assert.deepEqual(G.totalsFrom({ rows: [{ clicks: 9, impressions: 5 }] }), { clicks: 5, impressions: 5 }, 'los clics no superan las impresiones (regla de kpi_snapshot)');
  assert.deepEqual(G.mergeKpis([{ client_id: 'b', period: '2026-10-01', clicks: 1, impressions: 2 }, { client_id: 'a', period: '2026-10-01', clicks: 10, impressions: 20 }, { client_id: 'a', period: '2026-10-01', clicks: 5, impressions: 7 }]),
    [{ client_id: 'a', period: '2026-10-01', clicks: 15, impressions: 27 }, { client_id: 'b', period: '2026-10-01', clicks: 1, impressions: 2 }]);
});

// ---------------------------------------------------------------- Google simulado
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
function fakeGoogle(over = {}) {
  const seen = [];
  const fetch = async (url, init = {}) => {
    seen.push({ url, init });
    if (url === G.TOKEN_URL) { const b = new URLSearchParams(init.body); return (over.token || (() => res(200, b.get('grant_type') === 'refresh_token' ? { access_token: 'at-1' } : { refresh_token: 'rt-1', access_token: 'at-0', id_token: 'x.' + Buffer.from('{"email":"ana@agencia.com"}').toString('base64url') + '.y' })))(b); }
    if (url === G.API + '/sites') return (over.sites || (() => res(200, { siteEntry: [{ siteUrl: 'sc-domain:uno.com', permissionLevel: 'siteOwner' }, { siteUrl: 'sc-domain:dos.com', permissionLevel: 'siteOwner' }] })))();
    const m = url.match(/\/sites\/(.+)\/searchAnalytics\/query$/);
    if (m) { const site = decodeURIComponent(m[1]), q = JSON.parse(init.body); return (over.query || (() => res(200, { rows: [{ clicks: Number(q.startDate.slice(5, 7)), impressions: 100 }] })))(site, q, init); }
    return res(404, {});
  };
  return { seen, client: G.createGoogleClient({ fetch, clientId: 'cid', clientSecret: 'csecret' }) };
}

test('cliente de Google: canje, access token, sitios y totales; fallas con texto y sin datos de la cuenta', async () => {
  const g = fakeGoogle();
  assert.deepEqual(await g.client.exchange('code', 'verifier', 'https://r'), { refreshToken: 'rt-1', email: 'ana@agencia.com' });
  assert.equal(await g.client.accessToken('rt-1'), 'at-1');
  assert.equal((await g.client.sites('at-1')).length, 2);
  assert.deepEqual(await g.client.totals('at-1', 'sc-domain:uno.com', '2026-10-01', '2026-10-31'), { clicks: 10, impressions: 100 });
  const last = g.seen.at(-1);
  assert.equal(last.url, G.API + '/sites/sc-domain%3Auno.com/searchAnalytics/query'); assert.equal(last.init.headers.Authorization, 'Bearer at-1');
  const fails = async (p, re, reauth = false) => assert.rejects(p, e => (assert.ok(e instanceof G.GoogleError && e.expected), assert.match(e.message, re), assert.equal(e.reauth, reauth), true));
  await fails(fakeGoogle({ token: () => res(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked. ana@agencia.com' }) }).client.accessToken('rt'), /Volvé a conectar/, true);
  await fails(fakeGoogle({ token: () => res(200, { access_token: 'x' }) }).client.exchange('c', 'v', 'r'), /acceso permanente/);
  await fails(fakeGoogle({ sites: () => res(403, { error: { status: 'PERMISSION_DENIED', message: 'detalle interno' } }) }).client.sites('at'), /no dio permiso/);
  await fails(fakeGoogle({ query: () => res(429, {}) }).client.totals('at', 's', 'a', 'b'), /demasiadas consultas/);
  await fails(fakeGoogle({ sites: () => res(503, {}) }).client.sites('at'), /503/);
  await fails(G.createGoogleClient({ fetch: async () => { throw new Error('ECONNRESET rt-1'); } }).accessToken('rt-1'), /No se pudo llegar a Google/);
});

// ---------------------------------------------------------------- orquestación con la base simulada
function fakeDb({ token = 'v1:caja', accounts = [{ external_id: 'sc-domain:uno.com', client_id: 'c1' }] } = {}) {
  const calls = [];
  const svc = async (action, args) => {
    calls.push([action, args]);
    if (action === 'get' || action === 'sync_targets') return { connection: { id: 'k' }, token_enc: token, accounts };
    if (action === 'put_kpis') return { written: args.rows.length, skipped_manual: 0 };
    return { connection: { id: 'k', ...args } };
  };
  return { calls, svc, decrypt: async box => 'rt:' + box };
}

test('leer los sitios: quedan como cuentas y el resultado se anota como prueba', async () => {
  const db = fakeDb(), g = fakeGoogle();
  const r = await G.refreshSites({ svc: db.svc, decrypt: db.decrypt, google: g.client });
  assert.deepEqual([r.ok, r.message, r.sites], [true, 'Conectó con Google: 2 sitios.', 2]);
  assert.deepEqual(db.calls.map(c => c[0]), ['get', 'put_accounts', 'set_check']);
  assert.deepEqual(db.calls[1][1].accounts.map(a => a.external_id), ['sc-domain:dos.com', 'sc-domain:uno.com']);
  assert.equal(new URLSearchParams(g.seen[0].init.body).get('refresh_token'), 'rt:v1:caja');
  const bad = fakeDb();
  const rb = await G.refreshSites({ svc: bad.svc, decrypt: bad.decrypt, google: fakeGoogle({ token: () => res(400, { error: 'invalid_grant' }) }).client });
  assert.equal(rb.ok, false); assert.match(rb.message, /Volvé a conectar/);
  assert.deepEqual(bad.calls.map(c => c[0]), ['get', 'set_check'], 'si falla no toca las cuentas');
  assert.equal((await G.refreshSites({ ...fakeDb({ token: null }), google: g.client })).message, 'Falta conectar la cuenta de Google.');
});

test('sincronizar: un pedido por sitio y mes, suma por cliente, y un sitio que falla no deja totales a medias', async () => {
  const db = fakeDb({ accounts: [{ external_id: 'sc-domain:uno.com', client_id: 'c1' }, { external_id: 'sc-domain:uno-blog.com', client_id: 'c1' }, { external_id: 'sc-domain:dos.com', client_id: 'c2' }] });
  const g = fakeGoogle();
  const r = await G.syncConnection({ svc: db.svc, decrypt: db.decrypt, google: g.client }, { today: '2026-11-12', months: 1 });
  assert.deepEqual([r.ok, r.written, r.message], [true, 4, '3 sitios · 4 meses guardados']);
  assert.deepEqual(db.calls.find(c => c[0] === 'put_kpis')[1].rows, [
    { client_id: 'c1', period: '2026-10-01', clicks: 20, impressions: 200 }, { client_id: 'c1', period: '2026-11-01', clicks: 22, impressions: 200 },
    { client_id: 'c2', period: '2026-10-01', clicks: 10, impressions: 100 }, { client_id: 'c2', period: '2026-11-01', clicks: 11, impressions: 100 }]);
  assert.equal(g.seen.filter(s => /searchAnalytics/.test(s.url)).length, 6);
  assert.deepEqual(db.calls.at(-1), ['set_sync', { ok: true, message: '3 sitios · 4 meses guardados' }]);

  // falla un sitio de c1 en el segundo mes: c1 no se guarda (quedaría incompleto), c2 sí
  const db2 = fakeDb({ accounts: [{ external_id: 'sc-domain:uno.com', client_id: 'c1' }, { external_id: 'sc-domain:uno-blog.com', client_id: 'c1' }, { external_id: 'sc-domain:dos.com', client_id: 'c2' }] });
  const g2 = fakeGoogle({ query: (site, q) => (site === 'sc-domain:uno-blog.com' && q.startDate === '2026-11-01' ? res(403, {}) : res(200, { rows: [{ clicks: 1, impressions: 10 }] })) });
  const r2 = await G.syncConnection({ svc: db2.svc, decrypt: db2.decrypt, google: g2.client }, { today: '2026-11-12', months: 1 });
  assert.equal(r2.ok, true); assert.match(r2.message, /^2 sitios · 2 meses guardados · 1 sitio falló: Google no dio permiso/);
  assert.deepEqual(db2.calls.find(c => c[0] === 'put_kpis')[1].rows.map(x => x.client_id), ['c2', 'c2']);

  // acceso revocado: corta y pide reconectar; sin sitios asignados o sin cuenta: lo dice
  const db3 = fakeDb();
  const r3 = await G.syncConnection({ svc: db3.svc, decrypt: db3.decrypt, google: fakeGoogle({ query: () => res(401, {}) }).client }, { today: '2026-11-12', months: 1 });
  assert.deepEqual([r3.ok, r3.message], [false, G.REAUTH_TEXT]); assert.ok(!db3.calls.some(c => c[0] === 'put_kpis'));
  assert.match((await G.syncConnection({ ...fakeDb({ accounts: [] }), google: g.client }, { today: '2026-11-12', months: 1 })).message, /Asigná al menos un sitio/);
  assert.match((await G.syncConnection({ ...fakeDb({ token: null }), google: g.client }, { today: '2026-11-12', months: 1 })).message, /Falta conectar/);
  // lo cargado a mano que la base no tocó se informa
  const db4 = fakeDb(); const svc4 = async (a, x) => (a === 'put_kpis' ? { written: 1, skipped_manual: 1 } : db4.svc(a, x));
  assert.equal((await G.syncConnection({ svc: svc4, decrypt: db4.decrypt, google: g.client }, { today: '2026-11-12', months: 1 })).message, '1 sitio · 1 mes guardado · 1 mes cargado a mano no se tocó');
});
