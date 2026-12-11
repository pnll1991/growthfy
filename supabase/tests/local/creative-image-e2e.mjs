// node supabase/tests/local/creative-image-e2e.mjs (Node 22.15+ y dependencias locales)
// Edge Function real con PostgreSQL embebido. Transporte PostgREST local, proveedor y Storage en memoria.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'growthfy-creative-'));
const port = await new Promise(resolve => {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1', () => { const n = socket.address().port; socket.close(() => resolve(n)); });
});
const config = { user: 'postgres', password: 'postgres', port };
const server = new EmbeddedPostgres({ databaseDir: temp, ...config, persistent: false, onLog: () => {}, onError: () => {} });
const pool = new pg.Pool({ ...config, host: '127.0.0.1', database: 'postgres' });
// pool.end() retira los clientes antes de que termine de cerrarse cada socket.
const closed = [];
pool.on('connect', db => closed.push(new Promise(resolve => db.once('end', resolve))));

async function query(asService, sql, values = []) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '3s'");
    await db.query(asService ? 'SET LOCAL ROLE service_role' : "SELECT t.as_m('a1')");
    const { rows } = await db.query(sql, values);
    await db.query('COMMIT');
    return rows[0];
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}

const files = new Map(), removed = [];
const bucket = {
  upload(key, bytes, options) {
    assert.equal(options.upsert, false);
    assert.equal(files.has(key), false);
    files.set(key, Buffer.from(bytes).toString());
    return {};
  },
  createSignedUrl(key) {
    assert.ok(files.has(key));
    return { data: { signedUrl: 'https://storage.invalid/' + key } };
  },
  remove(keys) {
    for (const key of keys) { removed.push(files.get(key)); files.delete(key); }
    return {};
  },
};

const identifier = name => { assert.match(name, /^[a-z_]+$/); return name; };
globalThis.creativeTestClient = (_, key) => {
  const service = key === 'service';
  return {
    async rpc(name, args = {}) {
      assert.ok(service ? ['creative_image', 'check_creative_rate_limit'].includes(name) : name === 'current_context');
      const params = Object.keys(args).map((k, i) => `${identifier(k)} => $${i + 1}`).join(', ');
      try { return await query(service, `SELECT to_jsonb(public.${name}(${params})) AS data`, Object.values(args)); }
      catch (error) { return { error }; }
    },
    from(table) {
      assert.equal(service, true);
      if (table === 'creative_job') return {
        insert: row => query(true, `INSERT INTO public.creative_job (${Object.keys(row).map(identifier).join(', ')})
          VALUES (${Object.keys(row).map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`, Object.values(row)),
      };
      assert.ok(['client', 'client_strategy'].includes(table));
      const filters = {};
      let columns;
      const builder = {
        select(names) { columns = names === '*' ? '*' : names.split(',').map(k => identifier(k.trim())).join(', '); return builder; },
        eq(k, val) { filters[identifier(k)] = val; return builder; },
        async maybeSingle() {
          const where = Object.keys(filters).map((k, i) => `${k} = $${i + 1}`).join(' AND ');
          return { data: await query(true, `SELECT ${columns} FROM public.${table} WHERE ${where}`, Object.values(filters)) };
        },
      };
      return builder;
    },
    storage: { from(name) { assert.equal(service, true); assert.equal(name, 'creative-assets'); return bucket; } },
  };
};
const env = { SUPABASE_URL: 'https://db.invalid', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'service',
  CREATIVE_AI_PROVIDER: 'openai', CREATIVE_AI_API_KEY: 'simulada' };
let handler;
globalThis.Deno = { env: { get: key => env[key] }, serve: fn => { handler = fn; } };
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'https://esm.sh/@supabase/supabase-js@2')
      return { shortCircuit: true, url: 'data:text/javascript,export const createClient = globalThis.creativeTestClient' };
    return next(specifier, context);
  },
});

// Cada llamada se libera explícitamente. El orden de retorno no depende de temporizadores.
let waiting;
const prompts = [];
globalThis.fetch = async (url, init) => {
  prompts.push(JSON.parse(init.body).prompt);
  assert.equal(url, 'https://api.openai.com/v1/images/generations');
  const call = waiting;
  waiting = null;
  assert.ok(call, 'llamada inesperada al proveedor');
  call.started.resolve();
  const bytes = await call.release.promise;
  return Response.json({ data: [{ b64_json: Buffer.from(bytes).toString('base64') }] });
};

try {
  await server.initialise(); await server.start();
  await pool.query(read('tests/local/bootstrap.sql'));
  for (const file of fs.readdirSync(path.join(root, 'migrations')).filter(f => f.endsWith('.sql')).sort())
    await pool.query(read('migrations/' + file));
  await pool.query(read('tests/_setup.sql'));
  await import('../../functions/creative-studio/index.ts');
  const pack = await query(false, `INSERT INTO public.creative_pack(client_id, kind, title, items, created_by)
    VALUES (t.id('c1'),'post_pack','Visuales','[{"headline":"Inicial"},{"headline":"Otra"}]',t.id('a1')) RETURNING *`);
  const item = pack.items[0], current = async () => (await query(false,
    'SELECT items FROM public.creative_pack WHERE id = $1', [pack.id])).items;
  const edit = headline => query(false, 'SELECT public.patch_creative_pack_item($1,0,$2)', [pack.id, { headline }]);
  const invoke = async edit_version => {
    const res = await handler(new Request('https://local.invalid', { method: 'POST', headers: { Authorization: 'Bearer test' },
      body: JSON.stringify({ action: 'generate_visual_image', client_id: pack.client_id, pack_id: pack.id,
        item_id: item.item_id, edit_version, item_patch: { headline: 'Texto sin guardar' } }) }));
    return { status: res.status, body: await res.json() };
  };
  const start = async version => {
    const call = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    waiting = call;
    const done = invoke(version);
    await Promise.race([call.started.promise, done.then(response => { throw new Error('Falló antes de generar ' + JSON.stringify(response)); })]);
    return bytes => { call.release.resolve(bytes); return done; };
  };

  await edit('Versión guardada');
  const stale = await invoke(0);
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.match(stale.body.error, /lámina cambió/);
  assert.equal(prompts.length, 0);
  assert.equal(files.size, 0);
  console.log('ok Una edición desactualizada se rechaza antes de llamar al proveedor.');

  const finish = await start(1);
  assert.match(prompts[0], /Versión guardada/);
  assert.doesNotMatch(prompts[0], /Texto sin guardar/);
  await edit('Corrección en paralelo');
  const first = await finish('primera');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const [corrected, other] = await current();
  assert.deepEqual(first.body.pack.items[0], corrected);
  assert.equal(corrected.headline, 'Corrección en paralelo');
  assert.equal(corrected.edit_version, 2);
  assert.equal(files.get(corrected.storage_path), 'primera');
  assert.deepEqual(other, pack.items[1]);
  console.log('ok La imagen se adjunta sin restaurar el texto previo ni tocar otra lámina.');

  const older = await start(2), newer = await start(2);
  const latest = await newer('última');
  assert.equal(latest.status, 200, JSON.stringify(latest.body));
  const late = await older('descartada');
  assert.equal(late.status, 409, JSON.stringify(late.body));
  assert.match(late.body.error, /más reciente/);
  const [saved] = await current();
  assert.deepEqual(saved, latest.body.pack.items[0]);
  assert.equal(saved.image_committed, 3);
  assert.equal(saved.image_url, latest.body.image_url);
  assert.equal(files.get(saved.storage_path), 'última');
  assert.deepEqual(removed, ['descartada']);
  assert.equal(prompts.length, 3);
  assert.equal((await query(true, "SELECT count(*)::int n FROM public.creative_job WHERE status='done'")).n, 2);
  console.log('ok Al terminar en orden inverso gana la última solicitud y solo se elimina el archivo descartado.');
} finally {
  hooks.deregister();
  await pool.end(); await Promise.all(closed); await server.stop().catch(() => {});
  fs.rmSync(temp, { recursive: true, force: true });
}
