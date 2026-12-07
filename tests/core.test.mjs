// node --test tests/  — utilidades compartidas de js/core.js (errores de la base y de las Edge Functions).
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= {};
globalThis.location ??= { search: '?demo', hash: '' };
const C = await import('../js/core.js');

const fnErr = (status, body) => ({ message: 'Edge Function returned a non-2xx status code', context: { status, json: async () => { if (body === undefined) throw new Error('sin cuerpo'); return body; } } });

test('functionError: el texto de la función gana; sin texto y con 404, cómo desplegarla; si no, null', async () => {
  assert.deepEqual(await C.functionError(fnErr(400, { error: 'El CUIT no es válido' }), 'arca'), { message: 'El CUIT no es válido', status: 400 });
  assert.deepEqual(await C.functionError(fnErr(404, { error: 'La factura no existe' }), 'arca'), { message: 'La factura no existe', status: 404 });
  assert.match((await C.functionError(fnErr(404), 'notify')).message, /Falta desplegar la función notify/);
  assert.deepEqual(await C.functionError(fnErr(500), 'notify'), { message: null, status: 500 });
});

test('isDenied e isMissing: una sola lista de códigos', () => {
  assert.ok(C.isDenied({ code: '42501' }));
  assert.ok(C.isDenied({ message: 'new row violates row-level security policy' }));
  assert.ok(!C.isDenied({ code: '23514', message: 'regla' }));
  for (const code of C.MISSING_CODES) assert.ok(C.isMissing({ code }));
  assert.ok(!C.isMissing({ code: '23505' }));
});

test('pick y pickCols', () => {
  assert.deepEqual(C.pick({ a: 1, b: 2 }, ['a', 'c']), { a: 1 });
  assert.deepEqual(C.pickCols({ a: 1 }, ['a', 'c']), { a: 1, c: null });
});

test('la versión de Alpine se fija en un solo lugar (js/alpine.js)', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const walk = d => readdirSync(d).flatMap(f => { const p = d + '/' + f; return statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') ? [p] : []; });
  const root = new URL('../js', import.meta.url).pathname;
  const pinned = walk(root).filter(p => readFileSync(p, 'utf8').includes('alpinejs@')).map(p => p.slice(root.length + 1));
  assert.deepEqual(pinned, ['alpine.js']);
});

test('tabFromKey: flechas con vuelta, Inicio y Fin', () => {
  const ids = ['a', 'b', 'c'];
  assert.equal(C.tabFromKey('ArrowRight', ids, 'c'), 'a');
  assert.equal(C.tabFromKey('ArrowLeft', ids, 'a'), 'c');
  assert.equal(C.tabFromKey('Home', ids, 'b'), 'a');
  assert.equal(C.tabFromKey('End', ids, 'a'), 'c');
  assert.equal(C.tabFromKey('x', ids, 'a'), null);
});

test('toCents: parseo decimal exacto sin error binario IEEE-754 (1.005 → 101) y formato es-AR', () => {
  assert.equal(C.toCents(1.005), 101);
  assert.equal(C.toCents('1,005'), 101);
  assert.equal(C.toCents(35.855), 3586);
  assert.equal(C.toCents(2.675), 268);
  assert.equal(C.toCents('0.005'), 1);
  assert.equal(C.toCents(5e-3), 1);
  assert.equal(C.toCents('9.000'), 900000);
  assert.equal(C.toCents('1.234,56'), 123456);
  assert.equal(C.toCents(-1.0051), -101);
  assert.equal(C.toCents(''), null);
  assert.equal(C.toCents('abc'), null);
});

test('functionError: ningún módulo lanza new Error(await functionError(...)) con [object Object]', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const walk = d => readdirSync(d).flatMap(f => { const p = d + '/' + f; return statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') ? [p] : []; });
  const root = new URL('../js', import.meta.url).pathname;
  for (const file of walk(root)) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /new\s+Error\(\s*await\s+functionError\b/, `${file} no debe pasar el objeto de functionError directo a Error()`);
  }
});
