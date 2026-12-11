import test from 'node:test';
import assert from 'node:assert/strict';
import { viewLoader } from '../js/views.js';
import { routes } from '../js/routes.js';

const page = { id: 'clients', template: '/views/clients.html' };
test('dos accesos simultáneos montan la misma pantalla una sola vez y esperan a que esté lista', async () => {
  let calls = 0, mounted = 0, ready = false, finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const load = viewLoader(async (mod, html) => {
    assert.equal(mod.id, page.id); assert.equal(html, '<section/>');
    mounted++;
    await wait;
    ready = true;
  }, async url => { calls++; assert.equal(url, page.template); return new Response('<section/>'); });
  const first = load(page), second = load(page);
  assert.equal(first, second);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  finish();
  await second;
  assert.equal(ready, true);
  await load(page);
  assert.equal(calls, 1);
  assert.equal(mounted, 1);
});

test('fallo de red, HTTP o HTML incorrecto afectan solo a una ruta y siempre se puede reintentar', async () => {
  const failed = [new Error('offline'), new Response('falla', { status: 503 }), new Response('<!doctype html><html>'), new Response(' ')];
  const mounted = [];
  const load = viewLoader(m => mounted.push(m.id), async url => {
    if (url === page.template || !failed.length) return new Response('<section/>');
    const result = failed.shift();
    if (result instanceof Error) throw result;
    return result;
  });
  const content = { id: 'content', template: '/views/content.html' };
  while (failed.length) {
    await assert.rejects(load(content));
    await load(page);
    assert.deepEqual(mounted, ['clients']);
  }
  await load(content);
  assert.deepEqual(mounted, ['clients', 'content']);
});

test('un controlador que falla con la plantilla en vuelo solo vuelve a montarse al reintentar', async () => {
  let finish, attempts = 0;
  const late = new Promise(resolve => { finish = resolve; });
  const mounted = [];
  const load = viewLoader((_, html, root) => mounted.push([html, root]),
    () => attempts ? new Response('actual') : late, async () => {
      if (++attempts === 1) throw new Error('Sin conexión');
      return 'controlador';
    });
  await assert.rejects(load(page), /Sin conexión/);
  await load(page);
  finish(new Response('vieja'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(mounted, [['actual', 'controlador']]);
  assert.equal(attempts, 2);
});

test('cada ruta es única y Bots se limita a la demo', async () => {
  globalThis.window = { APP_CONFIG: {} };
  globalThis.location = { hash: '', search: '' };
  const { modules } = await import('../js/core.js');
  assert.equal(modules.some(m => m.id === 'bots'), false);
  assert.equal(modules.length, routes.length - 1);
  assert.equal(new Set(modules.filter(m => m.path).map(m => m.path)).size, modules.filter(m => m.path).length);
  assert.ok(modules.every(m => !m.component), 'la sesión todavía no tiene que importar módulos');
  await import('../js/modules/bots.js');
  assert.equal(modules.some(m => m.id === 'bots'), false);
});
