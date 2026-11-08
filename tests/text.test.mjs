// node --test tests/  — texto compartido por la app, el portal y el backoffice (js/data/text.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../js/data/text.js';

test('esc: escapa los cinco caracteres de HTML y tolera null', () => {
  assert.equal(T.esc(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  assert.equal(T.esc(null), '');
  assert.equal(T.esc(0), '0');
});

test('toCsv: «;», comillas, saltos de línea (también \\r), BOM y filas sin encabezado aparte', () => {
  assert.equal(T.toCsv(['a', 'b'], [['x;y', 'r\rn'], [null, 3]]), '﻿a;b\r\n"x;y";"r\rn"\r\n;3\r\n');
  assert.equal(T.toCsv(null, [['h'], ['v']]), '﻿h\r\nv\r\n');
});

test('csvCell: neutraliza fórmulas en todos los CSV, pero no los números negativos', () => {
  assert.equal(T.csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(T.csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(T.csvCell('+54 9 11 5555-1234'), '+54 9 11 5555-1234');
  assert.equal(T.csvCell('-2+cmd|x'), "'-2+cmd|x");
  assert.equal(T.csvCell('-1500,50'), '-1500,50');
  assert.equal(T.csvCell('-0,05'), '-0,05');
  assert.equal(T.csvCell('a,b', ','), '"a,b"');
  assert.equal(T.csvCell('a,b'), 'a,b');
  assert.ok(T.toCsv(['Nota'], [['=1+1']]).includes("'=1+1"));
});

test('reportText: el mismo texto para copiar en la consola dev y en el backoffice', () => {
  const t = T.reportText({ id: 'r1', reporter_name: 'Ana', reporter_email: 'a@x.com', tenant_name: null, created_at: '2026-11-08T12:00:00Z', message: 'Se rompe', context: { a: 1 } });
  assert.match(t, /^Reporte r1\nAna <a@x\.com> · sin empresa\n.+\n\nSe rompe\n\nContexto:\n\{\n  "a": 1\n\}$/);
  const loop = {}; loop.self = loop;
  assert.equal(T.prettyJson(loop), '[object Object]');
});
