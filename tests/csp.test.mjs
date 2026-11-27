// La CSP de producción (vercel.json) autoriza los scripts en línea por hash: si se toca el script (p. ej. el del tema en
// index.html) y no se regenera vercel.json con `node build.mjs --write-vercel`, el navegador lo bloquea (parpadeo del tema).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ROOT, PUBLIC_FILES, csp } from '../lib/site.mjs';

const vercel = JSON.parse(readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const vercelCsp = vercel.headers.find(h => h.source === '/(.*)').headers.find(h => h.key === 'Content-Security-Policy').value;
const scriptSrc = vercelCsp.split(';').map(s => s.trim()).find(s => s.startsWith('script-src ')).split(/\s+/);
const pages = PUBLIC_FILES.filter(f => f.endsWith('.html'));

// Extracción propia (no la de lib/site.mjs), para que un error ahí no se tape solo.
const inlineScripts = html => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
  .filter(([, attrs, body]) => !/\bsrc\s*=/i.test(attrs) && body.trim())
  .map(([, , body]) => body);
const hash = body => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;

test('cada script en línea de las páginas servidas está autorizado por hash en la CSP de vercel.json', () => {
  assert.ok(pages.includes('index.html'));
  let n = 0;
  for (const f of pages) {
    for (const body of inlineScripts(readFileSync(path.join(ROOT, f), 'utf8'))) {
      n++;
      assert.ok(scriptSrc.includes(hash(body)), `${f}: el script en línea ${hash(body)} no está en la CSP de vercel.json. Corré: node build.mjs --write-vercel`);
    }
  }
  assert.ok(n >= 1, 'index.html tiene el script del tema en línea');
});

test('la CSP de vercel.json no autoriza hashes viejos y coincide con la que arma lib/site.mjs', () => {
  const expected = new Set(pages.flatMap(f => inlineScripts(readFileSync(path.join(ROOT, f), 'utf8')).map(hash)));
  assert.deepEqual(scriptSrc.filter(s => s.startsWith("'sha256-")).sort(), [...expected].sort());
  assert.equal(vercelCsp, csp(), 'vercel.json desactualizado: node build.mjs --write-vercel');
});
