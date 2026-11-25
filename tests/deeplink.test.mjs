// Links directos «#/<pantalla>/<uuid>» (los arman los avisos de Growthfy Watch): el parser, que el shell abra la entidad con el método del
// módulo y limpie el hash, y que cada ruta que arma la base exista como pantalla.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { deepLink } from '../js/data/deeplink.js';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const ID = '0b6c1c9e-1111-4222-8333-944455556666';

test('deepLink: solo «#/<pantalla>/<uuid>»', () => {
  assert.deepEqual(deepLink('#/tareas/' + ID), { path: 'tareas', id: ID });
  assert.deepEqual(deepLink('#/contenidos/' + ID.toUpperCase()), { path: 'contenidos', id: ID });
  assert.deepEqual(deepLink('#/facturacion/' + ID + '?x=1'), { path: 'facturacion', id: ID });
  for (const h of ['', '#/tareas', '#/tareas/', '#/tareas/123', '#/tareas/' + ID + '/otra', '#//' + ID, 'tareas']) assert.equal(deepLink(h), null, h);
});

test('el shell abre la entidad con el método del módulo (TARGETS de alerts.js) y deja el hash en la pantalla', () => {
  const sh = read('js/shell.js');
  assert.match(read('js/alerts.js'), /export const TARGETS = \{/);
  assert.match(sh, /import \{ TARGETS \} from '\.\/alerts\.js';/);
  assert.match(sh, /this\.page = next;\s+this\.openDeepLink\(\);/, 'en cada fixRoute (al entrar y en hashchange)');
  assert.match(sh, /history\.replaceState\(null, '', '#\/' \+ \(modules\.find\(x => x\.id === this\.page\)\?\.path \|\| link\.path\)\)/);
  assert.match(sh, /instanceOf\(m\.id\)\?\.\[t\.method\]\?\.\(link\.id\)/);
});

test('cada ruta que arman los webhooks es una pantalla de la app con su método para abrir la entidad', () => {
  const paths = new Map();
  for (const f of readdirSync(new URL('../js/modules/', import.meta.url))) {
    const m = read('js/modules/' + f).match(/id: '([a-z]+)',(?: dataName: '[A-Za-z]+',)? path: '([a-z-]+)'/);
    if (m) paths.set(m[2], m[1]);
  }
  const sql = read('supabase/migrations/20261207000100_webhooks.sql');
  const used = [...new Set([...sql.matchAll(/'#\/([a-z-]+)/g)].map(x => x[1]))].sort();
  assert.deepEqual(used, ['conexiones', 'contenidos', 'dev', 'facturacion', 'tareas']);
  for (const p of used) assert.ok(paths.has(p), 'no existe la pantalla #/' + p);
  const alerts = read('js/alerts.js');
  for (const [p, method] of [['tareas', 'openTask'], ['contenidos', 'openItem'], ['facturacion', 'openInvoice']]) {
    assert.match(alerts, new RegExp(`module: '${paths.get(p)}', method: '${method}'`));
    assert.match(read(`js/modules/${{ tasks: 'tasks', content: 'content', invoices: 'invoices' }[paths.get(p)]}.js`), new RegExp(`async ${method}\\(`));
  }
});

// El editor de Estrategia vive en «#/estrategia/<cliente>» (openStrategy lo escribe así). En producción el id es un UUID: si Estrategia no
// tuviera su método en TARGETS, el shell limpiaba el hash a «#/estrategia» sin abrir nada (al recargar o con un link pegado).
test('«#/estrategia/<uuid>» abre el editor de ese cliente: Estrategia tiene su método en TARGETS', () => {
  assert.deepEqual(deepLink('#/estrategia/' + ID), { path: 'estrategia', id: ID });
  assert.match(read('js/alerts.js'), /strategy: \{ module: 'strategy', method: 'openStrategy'/);
  const st = read('js/modules/strategy.js');
  assert.match(st, /async openStrategy\(/);
  assert.match(st, /history\.replaceState\(null, '', '#\/estrategia\/' \+ encodeURIComponent\(client_id\)\)/);
  assert.match(st, /addEventListener\('hashchange'/, 'con la pantalla abierta, un hash nuevo (ids de la demo) también abre el editor');
});
