// node supabase/tests/local/meta-publish-e2e.mjs   (Node 22.15+ y dependencias de este directorio)
// Se carga index.ts sin cambiarlo. Sustituimos el transporte de Supabase y toda la red de Meta.
// Las reservas y confirmaciones usan sesiones de PostgreSQL como service_role y COMMIT reales.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { encrypt, randomKey } from '../../functions/connections/crypto.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'growthfy-meta-'));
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
const one = async (...args) => (await pool.query(...args)).rows[0];

const env = { SUPABASE_URL: 'https://db.invalid', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'service',
  META_APP_SECRET: 'test', META_ENABLE_PUBLISH: 'true', CONNECTIONS_SECRET_KEY: randomKey() };
const token = await encrypt('simulado', env.CONNECTIONS_SECRET_KEY);
let handler;
globalThis.Deno = { env: { get: key => env[key] }, serve: fn => { handler = fn; } };
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'https://esm.sh/@supabase/supabase-js@2')
      return { shortCircuit: true, url: 'data:text/javascript,export const createClient = () => globalThis.metaTestAdapter' };
    return next(specifier, context);
  },
});

let timeout = false, facebook = 0, instagram = 0, campaigns = 0;
globalThis.fetch = async url => {
  const route = new URL(url).pathname;
  if (route.endsWith('/feed')) {
    const { n } = await one("SELECT count(*)::int n FROM public.publish_job WHERE status = 'sending'");
    assert.equal(n, 1, 'la reserva ya es visible desde otra sesión');
    facebook++;
    if (timeout) throw new Error('timeout');
    return Response.json({ id: '10_22' });
  }
  if (route.endsWith('/media')) return Response.json({ id: '66' });
  if (route.endsWith('/media_publish')) { instagram++; return Response.json({ id: '33' }); }
  if (route.endsWith('/33')) return Response.json({ permalink: 'https://www.instagram.com/p/example' });
  if (route.endsWith('/campaigns')) { campaigns++; return Response.json({ id: '441' }); }
  throw new Error('Ruta inesperada de Meta.');
};

async function serviceRpc(name, args) {
  assert.ok(['reserve_meta_publish', 'resolve_meta_publish'].includes(name));
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE service_role');
    const params = Object.keys(args).map((k, i) => `${k} => $${i + 1}`).join(', ');
    const result = await db.query(`SELECT public.${name}(${params}) AS data`, Object.values(args));
    await db.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    await db.query('ROLLBACK');
    return { error };
  } finally { db.release(); }
}

try {
  await server.initialise(); await server.start();
  await pool.query(read('tests/local/bootstrap.sql'));
  for (const file of fs.readdirSync(path.join(root, 'migrations')).filter(f => f.endsWith('.sql')).sort())
    await pool.query(read('migrations/' + file));
  await pool.query(read('tests/_setup.sql'));
  const ctx = await one("SELECT t.id('A') tenant_id, t.id('c1') client_id, t.id('a1') id");
  const conn = await one("INSERT INTO public.connection(tenant_id,name,provider) VALUES($1,'Meta','meta_ads') RETURNING id", [ctx.tenant_id]);
  const post = await one("INSERT INTO public.content_item(tenant_id,client_id,title,status) VALUES($1,$2,'Fotos','approved') RETURNING *", [ctx.tenant_id, ctx.client_id]);
  globalThis.metaTestAdapter = {
    from(table) {
      const data = { connection_account: [{ external_id: 'act_4', client_id: ctx.client_id }],
        client: { id: ctx.client_id, is_internal: false }, content_item: post }[table];
      const builder = { select: () => builder, eq: () => builder, maybeSingle: () => builder, data };
      return builder;
    },
    rpc(name, args) {
      if (name === 'current_context') return { data: { member: ctx, permissions: ['contenidos:manage'] } };
      if (name === 'connection_service') return { data: { token_enc: token, connection: { provider: 'meta_ads' } } };
      return serviceRpc(name, args);
    },
  };
  await import('../../functions/meta-publish/index.ts');
  const invoke = async args => {
    const res = await handler(new Request('https://local.invalid', { method: 'POST', headers: { Authorization: 'Bearer test' },
      body: JSON.stringify({ client_id: ctx.client_id, connection_id: conn.id, ...args }) }));
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  };

  const fb = { action: 'publish_social', content_item_id: post.id, target: 'facebook_post', caption: 'Oferta', page_id: '10' };
  await pool.query(`CREATE FUNCTION t.break_post() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falla'; END $$;
    CREATE TRIGGER do_fail BEFORE UPDATE ON public.content_item FOR EACH ROW EXECUTE FUNCTION t.break_post()`);
  const first = await invoke(fb);
  assert.equal(first.job.status, 'uncertain'); assert.equal(first.job.external_id, '10_22');
  await pool.query('DROP TRIGGER do_fail ON public.content_item');
  const second = await invoke(fb), replay = await invoke(fb);
  assert.equal(second.job.id, first.job.id); assert.equal(second.item.status, 'published');
  assert.equal(second.item.published_url, second.job.external_url);
  assert.equal(replay.job.id, first.job.id); assert.equal(facebook, 1);
  console.log('ok Facebook reparó el registro sin volver a enviar.');

  const ig = { action: 'publish_social', target: 'instagram_carousel', caption: 'Colección', ig_user_id: '15',
    media_urls: ['https://images.example.com/one.jpg', 'https://images.example.com/two.jpg'] };
  const pair = await Promise.all([invoke(ig), invoke(ig)]);
  assert.equal(pair[0].job.id, pair[1].job.id); assert.equal(instagram, 1);
  assert.equal((await invoke(ig)).job.external_url, 'https://www.instagram.com/p/example');
  console.log('ok Dos pedidos simultáneos publicaron un único carrusel.');

  const campaign = { action: 'create_campaign', ad_account_id: 'act_4', campaign_name: 'Nueva', daily_budget_cents: 500 };
  const ads = await Promise.all([invoke(campaign), invoke(campaign)]);
  assert.equal(ads[0].job.id, ads[1].job.id); assert.equal(campaigns, 1);
  assert.equal((await invoke(campaign)).job.status, 'paused');
  console.log('ok Dos pedidos simultáneos crearon una única campaña en pausa.');

  timeout = true;
  const unlinked = { ...fb, content_item_id: null, caption: 'Duda' };
  const unknown = await invoke(unlinked);
  assert.equal(unknown.job.status, 'uncertain'); await invoke(unlinked); assert.equal(facebook, 2);
  const fixed = await invoke({ action: 'reconcile', job_id: unknown.job.id, confirmed: true, outcome: 'verified', external_id: '10_44' });
  assert.equal(fixed.job.status, 'published'); assert.equal(fixed.job.reconciled_by, ctx.id);
  await invoke(unlinked); assert.equal(facebook, 2);
  console.log('ok Respuesta perdida, conciliación manual y reintento sin otro envío.');
} finally {
  hooks.deregister();
  await pool.end(); await Promise.all(closed); await server.stop().catch(() => {});
  fs.rmSync(temp, { recursive: true, force: true });
}
