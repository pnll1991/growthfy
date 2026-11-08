// node --test tests/  — pantalla de autorización OAuth: funciones puras de js/oauth/model.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../js/oauth/model.js';

const CH = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const base = { response_type: 'code', client_id: 'gfc_abc123', redirect_uri: 'cursor://anysphere.cursor-mcp/oauth/callback', code_challenge: CH, code_challenge_method: 'S256', state: 'xyz', scope: 'read', resource: 'https://abc.supabase.co/functions/v1/mcp' };
const qs = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null)).toString();

test('pedido válido: se lee entero y state/resource son opcionales', () => {
  const r = M.parseRequest('?' + qs(base));
  assert.equal(r.ok, true);
  assert.deepEqual(r.req, { client_id: 'gfc_abc123', redirect_uri: base.redirect_uri, code_challenge: CH, state: 'xyz', scope: 'read', resource: base.resource });
  const min = M.parseRequest(qs({ ...base, state: null, scope: null, resource: null }));
  assert.equal(min.ok, true);
  assert.equal(min.req.state, null); assert.equal(min.req.resource, null); assert.equal(min.req.scope, 'read');
});

test('pedido inválido: cada parámetro obligatorio, uno por uno', () => {
  const bad = {
    response_type: ['token', null, ''], client_id: [null, '', 'a b', 'x'.repeat(201)],
    redirect_uri: [null, '', 'javascript:alert(1)', 'data:text/html,hola', 'file:///etc/passwd', '/relativa', 'https://a.com/cb#frag', 'http://evil.com/cb', 'https://u:p@a.com/cb', 'not a url'],
    code_challenge: [null, 'corto', CH + 'x', CH.replace('E', '+')], code_challenge_method: [null, 'plain', 's256'],
    scope: ['write', 'read write', 'admin'], resource: ['javascript:alert(1)', 'ftp://x'],
  };
  for (const [k, vals] of Object.entries(bad)) for (const v of vals) {
    const r = M.parseRequest(qs({ ...base, [k]: v }));
    assert.equal(r.ok, false, `${k}=${v}`);
    assert.ok(r.errors[k] && r.firstError, `${k}=${v}`);
  }
  assert.equal(M.parseRequest('').ok, false);
  assert.equal(M.parseRequest(qs({ ...base, state: 's'.repeat(2001) })).ok, false);
});

test('redirecciones seguras: https, localhost y esquemas propios; nunca javascript:/data:', () => {
  for (const u of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:8080/cb', 'http://127.0.0.1/cb?x=1', 'cursor://anysphere.cursor-mcp/oauth/callback', 'vscode://x.y/cb']) assert.equal(M.isSafeRedirect(u), true, u);
  for (const u of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'data:text/html,x', 'file:///x', 'vbscript:x', 'blob:https://a.com/x', 'http://example.com/cb', 'https://a.com/cb#x', '', null, undefined, 'https://a.com/\ncb']) assert.equal(M.isSafeRedirect(u), false, String(u));
});

test('redirectHost: el host que se muestra bien grande', () => {
  assert.equal(M.redirectHost('https://claude.ai/api/mcp/auth_callback').label, 'claude.ai');
  assert.equal(M.redirectHost('http://localhost:6274/oauth/callback').label, 'localhost:6274');
  const c = M.redirectHost('cursor://anysphere.cursor-mcp/oauth/callback');
  assert.equal(c.label, 'cursor://anysphere.cursor-mcp'); assert.equal(c.custom, true); assert.equal(c.scheme, 'cursor');
  assert.equal(M.redirectHost('https://app.ejemplo.com:8443/x').host, 'app.ejemplo.com:8443');
  assert.equal(M.redirectHost('').label, '');
});

test('buildRedirect: code + state codificado, respeta una query existente y el esquema propio', () => {
  assert.equal(M.buildRedirect('https://a.com/cb', { code: 'abc', state: 'xyz' }), 'https://a.com/cb?code=abc&state=xyz');
  assert.equal(M.buildRedirect('https://a.com/cb?from=grok', { code: 'abc', state: 'xyz' }), 'https://a.com/cb?from=grok&code=abc&state=xyz');
  assert.equal(M.buildRedirect(base.redirect_uri, { code: 'c', state: 's' }), 'cursor://anysphere.cursor-mcp/oauth/callback?code=c&state=s');
  // state con caracteres especiales: vuelve idéntico al decodificarlo
  const state = 'a&b=c d/ñ?#+%=é😀';
  const url = M.buildRedirect('https://a.com/cb?x=1', { code: 'C+/=', state });
  const q = new URL(url).searchParams;
  assert.equal(q.get('state'), state); assert.equal(q.get('code'), 'C+/='); assert.equal(q.get('x'), '1');
  assert.ok(!url.slice(url.indexOf('?')).includes(' ') && !url.includes('#'));
  // cancelar
  assert.equal(M.buildRedirect('https://a.com/cb', { error: 'access_denied', state: 'xyz' }), 'https://a.com/cb?error=access_denied&state=xyz');
  assert.equal(M.buildRedirect('https://a.com/cb', { error: 'access_denied' }), 'https://a.com/cb?error=access_denied');
  assert.equal(M.buildRedirect('https://a.com/cb', { code: 'abc', state: null }), 'https://a.com/cb?code=abc');
});

test('checkClient: la aplicación existe y la dirección está registrada exacta', () => {
  const info = { client_name: 'Grok Bot', redirect_uris: [base.redirect_uri, 'https://a.com/cb'] };
  assert.deepEqual(M.checkClient(info, base.redirect_uri), { ok: true, name: 'Grok Bot' });
  assert.equal(M.checkClient(null, base.redirect_uri).reason, 'unknown_client');
  assert.equal(M.checkClient({ redirect_uris: [] }, base.redirect_uri).reason, 'unknown_client');
  assert.equal(M.checkClient(info, base.redirect_uri + '/').reason, 'bad_redirect', 'coincidencia exacta');
  assert.equal(M.checkClient(info, 'https://a.com/CB').reason, 'bad_redirect');
  // registrada pero peligrosa: igual se rechaza
  const evil = { client_name: 'X', redirect_uris: ['javascript:alert(1)', 'data:text/html,x'] };
  assert.equal(M.checkClient(evil, 'javascript:alert(1)').ok, false);
  assert.equal(M.checkClient(evil, 'data:text/html,x').ok, false);
  assert.equal(M.checkClient({ client_name: 'X' }, 'https://a.com/cb').ok, false);
});

test('mensajes y validación del ingreso', () => {
  assert.ok(M.loginErrors({ email: '', password: '' }).email && M.loginErrors({ email: 'a@b.co', password: '' }).password);
  assert.deepEqual(M.loginErrors({ email: ' a@b.co ', password: 'x' }), {});
  assert.match(M.authMessage({ message: 'Invalid login credentials' }), /no son correctos/);
  assert.match(M.authMessage(new Error('Failed to fetch')), /conexión/);
  assert.match(M.approveMessage({ message: 'invalid_client' }), /ya no es válido/);
  assert.match(M.approveMessage({ code: 'PGRST202', message: 'x' }), /migración/);
  assert.match(M.approveMessage({ message: 'raro' }), /No se pudo autorizar/);
});

test('approveMessage: «falta la migración» con la misma lista de códigos que el resto de la app', () => {
  for (const code of ['PGRST202', '42883', 'PGRST205', '42P01']) assert.match(M.approveMessage({ code, message: '' }), /falta la migración/);
});
