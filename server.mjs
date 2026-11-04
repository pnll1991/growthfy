// Servidor de desarrollo de Growthfy, sin dependencias (http, fs, path de Node).
// Sirve index.html, ui/, assets/, js/ y views/; genera /config.js desde variables de entorno (o .env); cualquier otra ruta
// es una ruta de la app y devuelve index.html. Toda la lógica de negocio vive en Supabase (o en js/demo/ con ?demo).
//
// Uso: node server.mjs        (PORT=8410 por defecto, HOST=127.0.0.1)
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, PUBLIC_DIRS, PUBLIC_FILES, loadEnvFile, configJs, securityHeaders } from './lib/site.mjs';

loadEnvFile();
const PORT = Number(process.env.PORT) || 8410;
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json; charset=utf-8',
};

const safeDecode = p => { try { return decodeURIComponent(p); } catch { return p; } };
let headers = securityHeaders();
const send = (res, status, body, type, extra = {}) => {
  res.writeHead(status, { ...headers, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', ...extra });
  res.end(body);
};

/** Ruta pública dentro de ROOT, o null (fuera de las carpetas públicas, con «..», con archivos ocultos). */
function publicFile(pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return null; }
  if (rel.includes('\0')) return null;
  const file = path.resolve(ROOT, '.' + path.posix.normalize(rel));
  const inside = path.relative(ROOT, file);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
  const parts = inside.split(path.sep);
  if (parts.some(p => p.startsWith('.'))) return null;
  if (parts.length === 1 ? !PUBLIC_FILES.includes(parts[0]) : !PUBLIC_DIRS.includes(parts[0])) return null;
  return file;
}

async function serveFile(req, res, file) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
  res.writeHead(200, { ...headers, 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': info.size, 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).on('error', () => res.destroy()).pipe(res);
  return true;
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  res.on('finish', () => { if (process.env.QUIET !== '1') console.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - t0}ms`); });
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Método no permitido', 'text/plain; charset=utf-8', { Allow: 'GET, HEAD' });
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/config.js') return send(res, 200, configJs(), MIME['.js']);
    if (pathname === '/healthz') return send(res, 200, JSON.stringify({ ok: true, service: 'growthfy' }), MIME['.json']);
    const file = publicFile(pathname === '/' ? '/index.html' : pathname === '/admin' ? '/admin.html' : pathname);
    if (file && await serveFile(req, res, file)) return;
    // Un archivo pedido con extensión (o algo oculto como /.git o /.env) que no es público es un 404; el resto son rutas de la app: index.html.
    if ((path.extname(pathname) && pathname !== '/index.html') || /(^|\/)\./.test(safeDecode(pathname))) return send(res, 404, 'No encontrado', 'text/plain; charset=utf-8');
    headers = securityHeaders(await readFile(path.join(ROOT, 'index.html'), 'utf8'));   // por si cambió el script en línea
    await serveFile(req, res, path.join(ROOT, 'index.html'));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, 'Error interno', 'text/plain; charset=utf-8'); else res.destroy();
  }
});

server.listen(PORT, HOST, () => console.log(`Growthfy en http://${HOST}:${PORT}  (demo: http://${HOST}:${PORT}/?demo)`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
