// Arma el sitio estático de Growthfy en dist/ para publicarlo en Vercel, Cloudflare Pages, Netlify o cualquier hosting de archivos.
//
//   SUPABASE_URL=… SUPABASE_ANON_KEY=… node build.mjs     → dist/ (con config.js y _headers para Cloudflare Pages / Netlify)
//   node build.mjs --demo                                   → dist/ sin Supabase (solo la demo: /?demo)
//   node build.mjs --write-vercel                           → regenera vercel.json con las cabeceras (hay que commitearlo)
//
// Solo claves públicas: la service_role nunca va acá.
import { cpSync, rmSync, mkdirSync, writeFileSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { ROOT, PUBLIC_DIRS, PUBLIC_FILES, loadEnvFile, configJs, securityHeaders, looksSecret } from './lib/site.mjs';

const DIST = path.join(ROOT, 'dist');
const args = new Set(process.argv.slice(2));

function vercelConfig() {
  const hdrs = Object.entries(securityHeaders()).map(([key, value]) => ({ key, value }));
  const revalidate = [{ key: 'Cache-Control', value: 'public, max-age=0, must-revalidate' }];
  return {
    $schema: 'https://openapi.vercel.sh/vercel.json',
    framework: null,   // sin framework: si no, Vercel toma server.mjs como servidor y no publica dist/
    buildCommand: 'node build.mjs',
    outputDirectory: 'dist',
    cleanUrls: false,
    // las ramas pr-assets/* solo guardan capturas de las PR: Vercel no las despliega (el resto sigue igual)
    git: { deploymentEnabled: { 'pr-assets/**': false } },
    rewrites: [{ source: '/admin', destination: '/admin.html' }],
    headers: [
      { source: '/(.*)', headers: hdrs },
      { source: '/config.js', headers: [{ key: 'Cache-Control', value: 'no-store' }] },
      ...['/index.html', '/js/:path*', '/views/:path*', '/ui/:path*'].map(source => ({ source, headers: revalidate })),
    ],
  };
}

if (args.has('--write-vercel')) {
  writeFileSync(path.join(ROOT, 'vercel.json'), JSON.stringify(vercelConfig(), null, 2) + '\n');
  console.log('vercel.json actualizado');
  process.exit(0);
}

loadEnvFile();
const demoOnly = args.has('--demo');
if (!demoOnly && (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY)) {
  console.error('Faltan SUPABASE_URL y SUPABASE_ANON_KEY (variables de entorno del hosting). Para publicar solo la demo: node build.mjs --demo');
  process.exit(1);
}
if (looksSecret(process.env.SUPABASE_ANON_KEY)) {
  console.error('SUPABASE_ANON_KEY parece una clave secreta: usá la clave pública (anon / publishable).');
  process.exit(1);
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST);
for (const f of PUBLIC_FILES) copyFileSync(path.join(ROOT, f), path.join(DIST, f));
for (const d of PUBLIC_DIRS) cpSync(path.join(ROOT, d), path.join(DIST, d), { recursive: true, filter: src => !/\.map$|\.DS_Store$/.test(src) });
writeFileSync(path.join(DIST, 'config.js'), configJs(demoOnly ? { ...process.env, SUPABASE_URL: '', SUPABASE_ANON_KEY: '' } : process.env));
const hdr = '/*\n' + Object.entries(securityHeaders()).map(([k, v]) => `  ${k}: ${v}\n`).join('') + '/config.js\n  Cache-Control: no-store\n';
writeFileSync(path.join(DIST, '_headers'), hdr);
writeFileSync(path.join(DIST, '_redirects'), '/admin /admin.html 200\n');   // Cloudflare Pages / Netlify: el backoffice se abre en /admin
const count = d => readdirSync(d).reduce((n, f) => n + (statSync(path.join(d, f)).isDirectory() ? count(path.join(d, f)) : 1), 0);
console.log(`dist/ listo: ${count(DIST)} archivos${demoOnly ? ' (solo demo)' : ', config para ' + process.env.SUPABASE_URL}`);
