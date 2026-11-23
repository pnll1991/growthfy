// Smoke test del servidor (sin dependencias): levanta server.mjs en un puerto libre, revisa estáticos, config.js,
// la ruta de la app, las cabeceras de seguridad y que no se pueda salir de las carpetas públicas. Después lo apaga.
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise((resolve, reject) => {
  const s = createServer(); s.unref(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const rawGet = (port, p) => new Promise((resolve, reject) => {
  const req = httpRequest({ host: '127.0.0.1', port, path: p }, res => { let body = ''; res.on('data', d => (body += d)); res.on('end', () => resolve({ status: res.statusCode, body })); });
  req.on('error', reject); req.end();
});

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok   ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${e.message}`); }
}

const port = await freePort(), base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', QUIET: '1', SUPABASE_URL: '', SUPABASE_ANON_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'],
});
let log = ''; child.stdout.on('data', d => (log += d)); child.stderr.on('data', d => (log += d));

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }

  await check('GET / → index con Basecoat 1.1.0, Alpine y CSP', async () => {
    const r = await fetch(base + '/');
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(html.includes('basecoat-css@1.1.0/dist/basecoat.cdn.min.css'));
    assert.ok(html.includes('basecoat-css@1.1.0/dist/js/all.min.js'));
    assert.match(r.headers.get('content-security-policy') || '', /script-src 'self' 'unsafe-eval' 'sha256-/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
  });
  await check('/admin y /admin.html → backoffice (noindex, con la CSP)', async () => {
    for (const p of ['/admin', '/admin.html']) {
      const r = await fetch(base + p), html = await r.text();
      assert.equal(r.status, 200, p); assert.match(html, /<title>Backoffice · Growthfy<\/title>/); assert.match(html, /name="robots" content="noindex, nofollow"/);
      assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/); assert.equal(r.headers.get('x-frame-options'), 'DENY');
    }
    for (const p of ['/js/admin/main.js', '/js/admin/model.js', '/js/admin/demo.js', '/js/theme.js', '/js/track.js', '/ui/admin.css']) assert.equal((await fetch(base + p)).status, 200, p);
  });
  await check('/config.js con la configuración pública', async () => {
    const r = await fetch(base + '/config.js'), t = await r.text();
    assert.equal(r.status, 200); assert.match(t, /window\.APP_CONFIG = /); assert.match(t, /"APP_NAME":"Growthfy"/);
    assert.ok(!/service_role/.test(t));
  });
  await check('rutas de la app → index.html', async () => {
    for (const p of ['/clientes', '/?demo', '/algo/mas']) { const r = await fetch(base + p); assert.equal(r.status, 200, p); assert.match(await r.text(), /<title>Growthfy<\/title>/); }
  });
  await check('estáticos con su tipo', async () => {
    for (const [p, t] of [['/js/main.js', /javascript/], ['/ui/components.css', /text\/css/], ['/ui/icons.svg', /image\/svg/], ['/views/home.html', /text\/html/], ['/assets/manifest.webmanifest', /manifest/]]) {
      const r = await fetch(base + p); assert.equal(r.status, 200, p); assert.match(r.headers.get('content-type'), t, p);
    }
  });
  await check('archivos privados y path traversal bloqueados', async () => {
    for (const p of ['/server.mjs', '/lib/site.mjs', '/package.json', '/supabase/migrations/x.sql', '/.git/HEAD', '/.env', '/../package.json', '/js/../server.mjs', '/%2e%2e/%2e%2e/etc/passwd', '/..%2f..%2fetc%2fpasswd', '/docs/DATA-MODEL.md']) {
      // 404/400/403, o la app misma (la URL normaliza «%2e%2e» y queda una ruta de la app): nunca el archivo pedido.
      const { status, body } = await rawGet(port, p);
      assert.ok([400, 403, 404].includes(status) || (status === 200 && body.includes('<title>Growthfy</title>')), `${p} devolvió ${status}`);
    }
  });
  await check('módulos y vistas registrados en main.js existen', async () => {
    const main = await (await fetch(base + '/js/main.js')).text();
    for (const [, mod] of main.matchAll(/import '\.\/modules\/([a-z]+)\.js'/g)) {
      assert.equal((await fetch(`${base}/js/modules/${mod}.js`)).status, 200, mod);
      assert.equal((await fetch(`${base}/views/${mod}.html`)).status, 200, mod + '.html');
    }
  });
} finally {
  child.kill('SIGTERM');
  await new Promise(r => { if (child.exitCode !== null) return r(); const t = setTimeout(() => { child.kill('SIGKILL'); r(); }, 2000); child.on('exit', () => { clearTimeout(t); r(); }); });
}
const failed = results.filter(x => !x).length;
console.log(failed ? `\nsmoke: ${failed} fallaron\n--- log ---\n${log}` : `\nsmoke: ${results.length} ok`);
process.exit(failed ? 1 : 0);
