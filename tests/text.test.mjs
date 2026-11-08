// node --test tests/  — texto compartido por la app, el portal y el backoffice (js/data/text.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../js/data/text.js';

test('esc: escapa los cinco caracteres de HTML y tolera null', () => {
  assert.equal(T.esc(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  assert.equal(T.esc(null), '');
  assert.equal(T.esc(0), '0');
});
