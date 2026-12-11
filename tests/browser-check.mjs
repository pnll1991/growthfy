// Revisión en navegador real, sin dependencias: levanta server.mjs en un puerto libre, abre Chrome headless (CDP por WebSocket,
// Node ≥ 22), carga la demo en una ruta, espera, corre una expresión y muestra errores de consola y excepciones. Lo apaga todo al final.
//
//   node tests/browser-check.mjs '#/clientes'                         → errores de consola + texto visible de la página
//   node tests/browser-check.mjs '#/clientes' 'Alpine.store("app").page'   → además, el valor de la expresión (puede ser async)
//   node tests/browser-check.mjs '#/clientes' --shot /tmp/clientes.png     → además, una captura
//   WIDTH=375 node tests/browser-check.mjs '#/horas'                  → ancho de pantalla (móvil)
//   MEDIA=print node tests/browser-check.mjs …  --shot x.png           → captura con los estilos de impresión (después de la expresión)
//   PAGE='/portal.html?demo' node tests/browser-check.mjs '#t=<token>'   → otra página (el portal público del cliente)
//
// Sale con código 1 si hubo excepciones de JS o errores de consola.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shotIdx = args.indexOf('--shot'), shot = shotIdx >= 0 ? args.splice(shotIdx, 2)[1] : null;
const [route = '', expr = ''] = args;
const WIDTH = Number(process.env.WIDTH) || 1280, HEIGHT = Number(process.env.HEIGHT) || 900, WAIT = Number(process.env.WAIT) || 2500;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';

const freePort = () => new Promise((res, rej) => { const s = createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const procs = [], profile = mkdtempSync(path.join(tmpdir(), 'gf-chrome-'));
const cleanup = () => { for (const p of procs) try { p.kill('SIGKILL'); } catch {} try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on('exit', cleanup);

const appPort = await freePort(), cdpPort = await freePort();
const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env: { ...process.env, PORT: String(appPort), QUIET: '1', SUPABASE_URL: '', SUPABASE_ANON_KEY: '' }, stdio: 'ignore' });
procs.push(server);
for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${appPort}/healthz`)).ok) break; } catch {} await sleep(100); }

const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--disable-extensions', `--window-size=${WIDTH},${HEIGHT}`, 'about:blank'], { stdio: 'ignore' });
procs.push(chrome);
let target;
for (let i = 0; i < 80 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(t => t.type === 'page'); } catch {} if (!target) await sleep(100); }
if (!target) { console.error('No arrancó Chrome headless'); process.exit(2); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const pending = new Map(), errors = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; errors.push('EXCEPCIÓN: ' + (d.exception?.description || d.text) + (d.url ? ` (${d.url}:${d.lineNumber + 1})` : '')); }
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(m.params.type)) errors.push('console.error: ' + m.params.args.map(a => a.value ?? a.description ?? '').join(' '));
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'warning') errors.push('console.warn: ' + m.params.args.map(a => a.value ?? a.description ?? '').join(' '));
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/favicon/.test(m.params.entry.url || '')) errors.push('log: ' + m.params.entry.text + (m.params.entry.url ? ' ' + m.params.entry.url : ''));
};
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });

await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: WIDTH < 700 });
const PAGE = process.env.PAGE || '/?demo';
await send('Page.navigate', { url: `http://127.0.0.1:${appPort}${PAGE}${route}` });
await sleep(WAIT);

const evaluate = async expression => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  // Runtime.evaluate puede devolver la excepción sin emitir Runtime.exceptionThrown.
  const failure = r.result?.exceptionDetails;
  if (failure || r.error) {
    errors.push('Falló la evaluación en Chrome: ' + (failure?.exception?.description || failure?.text || r.error?.message));
    return null;
  }
  return r.result?.result?.value;
};
const page = await evaluate(`(window.Alpine?.store('app') ? { view: Alpine.store('app').view, page: Alpine.store('app').page, text: (document.querySelector('[data-module="' + Alpine.store('app').page + '"]')?.innerText || '') }
  : { view: 'página', page: location.pathname, text: document.body.innerText || '' })`).then(p => (p && p.text ? { ...p, text: p.text.replace(/\n{2,}/g, '\n').slice(0, 3000) } : p));
console.log('— página:', page?.page, '· vista:', page?.view);
console.log(page?.text || '(sin texto)');
if (expr) { console.log('\n— expresión:'); console.log(JSON.stringify(await evaluate(`(async () => (${expr}))()`), null, 2)); }
if (shot && process.env.MEDIA) await send('Emulation.setEmulatedMedia', { media: process.env.MEDIA });
if (shot) { const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); writeFileSync(shot, Buffer.from(r.result.data, 'base64')); console.log('\n— captura:', shot); }
console.log(errors.length ? '\n— ERRORES:\n' + errors.join('\n') : '\n— sin errores de consola');
ws.close(); cleanup();
process.exit(errors.some(e => !e.startsWith('console.warn')) ? 1 : 0);
