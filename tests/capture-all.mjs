// Capturas de todas las pantallas (estado principal) en claro y oscuro a 1280 px y en claro a 390 px, con un solo servidor y un solo Chrome headless.
// Sirve para revisar regresiones visuales cuando se toca CSS compartido (ui/theme.css, ui/app.css, ui/refine.css).
//
//   node tests/capture-all.mjs /tmp/capturas                 → todas las pantallas
//   node tests/capture-all.mjs /tmp/capturas inicio clientes → solo esas
//
// Deja <dir>/<pantalla>/{light,dark,mobile}.png y <dir>/errors.json (errores de consola por pantalla). Sale con 1 si hubo errores de JS.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCREENS = [
  ['inicio', '/?demo', '#/inicio'], ['clientes', '/?demo', '#/clientes'], ['proyectos', '/?demo', '#/proyectos'], ['tareas', '/?demo', '#/tareas'],
  ['horas', '/?demo', '#/horas'], ['facturacion', '/?demo', '#/facturacion'], ['gastos', '/?demo', '#/gastos'], ['equipo', '/?demo', '#/equipo'],
  ['agencia', '/?demo', '#/agencia'], ['comercial', '/?demo', '#/comercial'], ['propuestas', '/?demo', '#/propuestas'], ['contenidos', '/?demo', '#/contenidos'],
  ['capacidad', '/?demo', '#/capacidad'], ['reportes', '/?demo', '#/reportes'], ['estrategia', '/?demo', '#/estrategia'], ['importar', '/?demo', '#/importar'],
  ['portal', '/portal.html?demo', '#t=demo-portal-4-k7Qx2pLm9VnR4sTz'], ['admin', '/admin.html?demo', ''],
  ['oauth', '/oauth-consent.html?demo&response_type=code&client_id=gfc_demo&redirect_uri=https%3A%2F%2Fexample.com%2Fcallback%3Ffrom%3Dgrok&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=xyz&scope=read', ''], ['login', '/', ''],
];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [outDir = path.join(tmpdir(), 'gf-capturas'), ...only] = process.argv.slice(2);
const list = only.length ? SCREENS.filter(s => only.includes(s[0])) : SCREENS;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome', WAIT = Number(process.env.WAIT) || 2500;

const freePort = () => new Promise((res, rej) => { const s = createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const procs = [], profile = mkdtempSync(path.join(tmpdir(), 'gf-chrome-'));
const cleanup = () => { for (const p of procs) try { p.kill('SIGKILL'); } catch {} try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on('exit', cleanup);

const appPort = await freePort(), cdpPort = await freePort();
procs.push(spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env: { ...process.env, PORT: String(appPort), QUIET: '1', SUPABASE_URL: '', SUPABASE_ANON_KEY: '' }, stdio: 'ignore' }));
for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${appPort}/healthz`)).ok) break; } catch {} await sleep(100); }
procs.push(spawn(CHROME, ['--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--disable-extensions', '--window-size=1280,1400', 'about:blank'], { stdio: 'ignore' }));
let target;
for (let i = 0; i < 80 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(t => t.type === 'page'); } catch {} if (!target) await sleep(100); }
if (!target) { console.error('No arrancó Chrome headless'); process.exit(2); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0, errors = [];
const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') errors.push('EXCEPCIÓN: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('console.error: ' + m.params.args.map(a => a.value ?? a.description ?? '').join(' '));
};
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable'); await send('Page.enable');

const shot = async file => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(file, Buffer.from(r.result.data, 'base64')); };
const load = async (url, width, height) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });
  await send('Page.navigate', { url: 'about:blank' }); await sleep(100);
  await send('Page.navigate', { url }); await sleep(WAIT);
};
const report = {};
for (const [name, page, hash] of list) {
  const dir = path.join(outDir, name); mkdirSync(dir, { recursive: true });
  const url = `http://127.0.0.1:${appPort}${page}${hash}`;
  errors = [];
  await load(url, 1280, 1400); await shot(path.join(dir, 'light.png'));
  await send('Runtime.evaluate', { expression: 'document.documentElement.classList.add("dark")' }); await sleep(400); await shot(path.join(dir, 'dark.png'));
  await send('Runtime.evaluate', { expression: 'document.documentElement.classList.remove("dark")' });
  await load(url, 390, 1600); await shot(path.join(dir, 'mobile.png'));
  report[name] = errors.filter(e => !/favicon/.test(e));
  console.log(`${name.padEnd(12)} ${report[name].length ? '✗ ' + report[name].length + ' errores' : 'ok'}`);
}
writeFileSync(path.join(outDir, 'errors.json'), JSON.stringify(report, null, 2));
ws.close(); cleanup();
process.exit(Object.values(report).some(e => e.some(x => x.startsWith('EXCEPCIÓN'))) ? 1 : 0);
