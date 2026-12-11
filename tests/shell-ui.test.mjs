// Piezas compartidas del shell (tanda 4 de la auditoría UX): se verifican leyendo los archivos, sin navegador.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(path.join(ROOT, f), 'utf8');
const sharedCss = () => ['base', 'components', 'shell', 'patterns', 'states', 'responsive'].map(f => read(`ui/${f}.css`)).join('\n');

test('toasts: éxito, error e info tienen estilo propio', () => {
  const css = sharedCss();
  for (const c of ['success', 'error', 'info']) assert.match(css, new RegExp(`\\.toast\\[data-category="${c}"\\]`), c);
  assert.match(read('js/shell.js'), /category === 'error' \? 10000/, 'el error dura más');
});
test('estados vacíos: variantes never / filter / denied', () => {
  const css = sharedCss();
  for (const k of ['never', 'filter', 'denied']) assert.match(css, new RegExp(`\\.empty-state\\[data-kind="${k}"\\]`), k);
});
test('menú: los inventarios no llevan número y cada número dice qué cuenta', () => {
  const sh = read('js/shell.js');
  assert.match(sh, /clients: \{ hide: true \}, projects: \{ hide: true \}/);
  assert.match(sh, /invoices: \{ tone: 'alert'/);
  assert.match(read('index.html'), /:title="m\.countTitle"/);
});
test('pestañas de pantalla: un solo componente (.cl-tabs) en Bots, Equipo, Configuración y Consola', () => {
  for (const f of ['views/bots.html', 'views/team.html', 'views/agency.html', 'views/dev.html']) {
    const html = read(f);
    assert.match(html, /class="cl-tabs page-tabs" role="tablist"/, f);
    assert.doesNotMatch(html, /class="tabbar"/, f);
  }
});
test('menú de usuario: la opción elegida se marca', () => {
  assert.match(sharedCss(), /\[role="menuitemradio"\]\[aria-checked="true"\]::after/);
});
