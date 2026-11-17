// Webhooks de punta a punta SIN Docker: Postgres embebido (puerto libre, carpeta temporal) + migraciones reales + la lógica real de la Edge
// Function (supabase/functions/webhook-dispatch/webhook.js) con un adaptador que llama las RPC como service_role (igual que PostgREST con la
// service key) + el receptor local (scripts/webhook-receiver.mjs) por HTTP en 127.0.0.1. Cada escritura se CONFIRMA de verdad: así corre el
// disparador diferido de task.created al hacer COMMIT. Nunca toca un Supabase remoto ni receptores públicos.
//   node supabase/tests/local/webhook-e2e.mjs        (requiere `npm install` en supabase/tests/local)
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { processBatch, configured } from '../../functions/webhook-dispatch/webhook.js';
import { startReceiver } from '../../../scripts/webhook-receiver.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPA = path.resolve(HERE, '../..');
const read = (f) => fs.readFileSync(f, 'utf8');
const FORBIDDEN = new Set([8097, 8092, 8098, 3773, 8410]);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
let port; do { port = await freePort(); } while (FORBIDDEN.has(port));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'growthfy-wh-'));
const server = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port, persistent: false, onLog: () => {}, onError: () => {} });
let c, checks = 0;
const receivers = [];
const ok = (label) => { checks++; console.log('  ok  ' + label); };
async function stop() {
  for (const r of receivers) await new Promise((res) => r.server.close(res));
  await c?.end().catch(() => {});
  try { await server.stop(); } catch { /* ya apagado */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await stop(); process.exit(130); });

// Una transacción corta con el rol y la sesión indicados (como PostgREST).
async function as(role, sub, fn) {
  await c.query('BEGIN');
  try {
    await c.query("SELECT set_config('role', $1, true), set_config('request.jwt.claims', $2, true)", [role, JSON.stringify(sub ? { sub, role } : { role })]);
    const r = await fn();
    await c.query('COMMIT');
    return r;
  } catch (e) { await c.query('ROLLBACK'); throw e; }
}
const service = (sql, vals = []) => as('service_role', null, async () => (await c.query(sql, vals)).rows);
const OWNER = 'eeeeeeee-0000-4000-8000-000000000001';
const owner = (sql, vals = []) => as('authenticated', OWNER, async () => (await c.query(sql, vals)).rows);

// Lo mismo que hace index.ts en cada corrida (sin Deno): encolar lo programado, reclamar lotes, POST, marcar, purgar.
async function dispatch(env) {
  if (!configured(env)) return { skipped: 'not_configured' };
  const total = { enqueued: 0, delivered: 0, retried: 0, dead: 0 };
  const due = (await service('SELECT public.webhook_enqueue_due() AS r'))[0].r;
  total.enqueued = Object.values(due).reduce((a, n) => a + n, 0);
  const send = async (q) => { const r = await fetch(q.url, { method: q.method, headers: q.headers, body: q.body, redirect: 'manual', signal: AbortSignal.timeout(10_000) }); await r.text(); return { status: r.status }; };
  const mark = async (id, okk, code, error) => (await service('SELECT public.webhook_mark($1, $2, $3, $4) AS r', [id, okk, code, error]))[0].r;
  for (let i = 0; i < 6; i++) {
    const items = (await service('SELECT j FROM public.webhook_claim(50) j')).map((x) => x.j);
    if (!items.length) break;
    const r = await processBatch(items, { env, send, mark });
    total.delivered += r.delivered; total.retried += r.retried; total.dead += r.dead;
    if (r.aborted || items.length < 50) break;
  }
  await service('SELECT public.webhook_purge()');
  return total;
}
const queueReady = () => c.query(`UPDATE private.webhook_event SET next_attempt_at = now() - interval '1 second' WHERE status = 'queued'`);
const quiet = () => {};

try {
  await server.initialise(); await server.start();
  const admin = new pg.Client({ host: '127.0.0.1', port, user: 'postgres', password: 'postgres', database: 'postgres' });
  await admin.connect(); await admin.query('CREATE DATABASE growthfy_wh'); await admin.end();
  c = new pg.Client({ host: '127.0.0.1', port, user: 'postgres', password: 'postgres', database: 'growthfy_wh' });
  await c.connect(); c.on('notice', () => {});
  await c.query(read(path.join(HERE, 'bootstrap.sql')));
  for (const m of fs.readdirSync(path.join(SUPA, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) await c.query(read(path.join(SUPA, 'migrations', m)));
  ok('bootstrap y migraciones aplicadas');

  await c.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'duena@e2e.test')`, [OWNER]);
  await owner(`SELECT public.create_agency('Agencia E2E', 'Dora Dueña')`);
  const [{ id: client }] = await owner(`INSERT INTO public.client (name, status, currency) VALUES ('Marca E2E', 'active', 'ARS') RETURNING id`);
  const [{ id: project }] = await owner(`INSERT INTO public.project (client_id, name, kind, currency, fee_cents, start_on) VALUES ($1, 'Retainer E2E', 'retainer', 'ARS', 100000, current_date) RETURNING id`, [client]);

  const good = await startReceiver({ port: 0, host: '127.0.0.1', auth: 'Bearer test-key', hmac: '', fail: '' }, quiet); receivers.push(good);
  const ENV = { WATCH_WEBHOOK_URL: `http://127.0.0.1:${good.port}/hook`, WATCH_WEBHOOK_AUTH: 'Bearer test-key', APP_URL: 'http://127.0.0.1:5173' };

  // 0) sin configurar: no reclama nada
  const [{ id: t0 }] = await owner(`INSERT INTO public.task (project_id, title) VALUES ($1, 'Tarea previa') RETURNING id`, [project]);
  assert.deepEqual(await dispatch({ ...ENV, WATCH_WEBHOOK_AUTH: '' }), { skipped: 'not_configured' });
  assert.equal((await c.query(`SELECT max(attempts)::int AS n FROM private.webhook_event`)).rows[0].n, 0);
  ok('sin WATCH_WEBHOOK_AUTH responde skipped y no reclama (los eventos esperan)');
  await dispatch(ENV); good.events.length = 0;

  // 1) crear y editar una tarea (cada una en su transacción confirmada) → task.created y task.updated
  const [{ id: tk }] = await owner(`INSERT INTO public.task (project_id, title, description, end_date) VALUES ($1, 'Grilla E2E', 'texto privado', current_date + 5) RETURNING id`, [project]);
  await owner(`UPDATE public.task SET status = 'in_progress' WHERE id = $1`, [tk]);
  const r1 = await dispatch(ENV);
  assert.equal(r1.delivered, 2);
  assert.deepEqual(good.events.map((e) => e.event_type), ['task.created', 'task.updated']);
  assert.equal(good.events[0].url, `http://127.0.0.1:5173/#/tareas/${tk}`);
  assert.equal(good.events[0].tenant.name, 'Agencia E2E');
  assert.equal(good.events[0].client.name, 'Marca E2E');
  assert.equal(good.events[0].actor.name, 'Dora Dueña');
  assert.deepEqual(good.events[1].detail, { changes: { status: { from: 'pending', to: 'in_progress' } } });
  assert.ok(!JSON.stringify(good.events).includes('texto privado'));
  assert.equal(good.events[0]._headers.event, 'task.created');
  assert.equal(good.events[0]._headers.id, good.events[0].id);
  assert.equal((await c.query(`SELECT count(*)::int AS n FROM private.webhook_event WHERE status = 'delivered'`)).rows[0].n, 3);
  ok('crear y editar una tarea: el receptor recibe task.created (al confirmar) y task.updated, con url a la tarea y sin la descripción');

  // 2) datos de ejemplo cargados desde Inicio: ningún task.created
  good.events.length = 0;
  await owner('SELECT public.load_sample_data()');
  const r2 = await dispatch(ENV);
  assert.equal(good.events.filter((e) => e.event_type === 'task.created').length, 0, JSON.stringify(good.events.map((e) => e.event_type)));
  assert.equal(r2.delivered, good.events.length);
  ok(`load_sample_data confirmado: ningún task.created (llegaron ${good.events.length} eventos de otro tipo)`);

  // 3) key equivocada: 401, intentos en aumento y dead al sexto, sin la key en la fila
  const wrong = { ...ENV, WATCH_WEBHOOK_AUTH: 'Bearer otra-key-equivocada' };
  await owner(`UPDATE public.task SET status = 'review' WHERE id = $1`, [tk]);
  const seen = [];
  for (let i = 1; i <= 6; i++) {
    await queueReady();
    const r = await dispatch(wrong);
    const row = (await c.query(`SELECT attempts, status, last_status_code, last_error FROM private.webhook_event WHERE payload #>> '{detail,changes,status,to}' = 'review'`)).rows[0];
    seen.push(`${row.attempts}:${row.status}`);
    assert.equal(row.last_status_code, 401);
    assert.equal(row.last_error, 'Autorización rechazada (401)');
    assert.ok(!JSON.stringify(r).includes('equivocada'), 'la respuesta no tiene la key');
  }
  assert.deepEqual(seen, ['1:queued', '2:queued', '3:queued', '4:queued', '5:queued', '6:dead']);
  assert.equal((await c.query(`SELECT count(*)::int AS n FROM private.webhook_event WHERE last_error ~ 'otra-key|test-key' OR payload::text ~ 'otra-key|test-key'`)).rows[0].n, 0);
  ok('key equivocada: 401 con intentos 1…5 en cola y dead al sexto; la key nunca queda en la base ni en la respuesta');

  // 4) receptor caído: se acumulan, la corrida corta, y al volver se entrega todo
  const down = await startReceiver({ port: 0, host: '127.0.0.1', auth: 'Bearer test-key', hmac: '', fail: 'down' }, quiet); receivers.push(down);
  const downEnv = { ...ENV, WATCH_WEBHOOK_URL: `http://127.0.0.1:${down.port}/hook` };
  for (const s of ['pending', 'in_progress', 'review', 'pending', 'in_progress']) await owner(`UPDATE public.task SET status = $2 WHERE id = $1`, [tk, s]);
  const d1 = await dispatch(downEnv);
  assert.equal(d1.delivered, 0); assert.equal(d1.retried, 5);
  await queueReady();
  await dispatch(downEnv);
  const pend = (await c.query(`SELECT count(*)::int AS n, min(attempts)::int AS a FROM private.webhook_event WHERE status = 'queued'`)).rows[0];
  assert.deepEqual(pend, { n: 5, a: 2 });
  ok('receptor caído: dos corridas, la corrida corta tras 3 fallos de red y los 5 eventos siguen en cola');
  good.events.length = 0;
  await queueReady();
  const d3 = await dispatch(ENV);
  assert.equal(d3.delivered, 5);
  assert.deepEqual(good.events.map((e) => e.detail.changes.status.to), ['pending', 'in_progress', 'review', 'pending', 'in_progress'], 'se drenan por occurred_at');
  ok('al volver el receptor: los 5 delivered, en orden');

  // 5) duplicado: un envío que llegó pero cuya respuesta se perdió vuelve a salir con el mismo id
  await c.query(`UPDATE private.webhook_event SET status = 'queued', delivered_at = NULL, next_attempt_at = now() - interval '1 second'
                  WHERE id = (SELECT id FROM private.webhook_event WHERE status = 'delivered' ORDER BY occurred_at DESC LIMIT 1)`);
  await dispatch(ENV);
  assert.equal(good.events.at(-1)._duplicate, true);
  assert.equal(good.events.filter((e) => e.id === good.events.at(-1).id).length, 2);
  ok('reenvío del mismo evento: el receptor lo marca duplicado (mismo id)');

  // 6) HMAC opcional
  const signed = await startReceiver({ port: 0, host: '127.0.0.1', auth: 'Bearer test-key', hmac: 'firma-local', fail: '' }, quiet); receivers.push(signed);
  await owner(`UPDATE public.task SET end_date = current_date + 9 WHERE id = $1`, [tk]);
  const h = await dispatch({ ...ENV, WATCH_WEBHOOK_URL: `http://127.0.0.1:${signed.port}/hook`, WATCH_WEBHOOK_HMAC_SECRET: 'firma-local' });
  assert.equal(h.delivered, 1); assert.ok(signed.events[0]._headers.signed);
  ok('con WATCH_WEBHOOK_HMAC_SECRET el receptor verifica la firma');

  // 7) vencida: una sola vez aunque corra el cron varias veces
  await owner(`UPDATE public.task SET end_date = current_date - 2, start_date = NULL WHERE id = $1`, [t0]);
  good.events.length = 0;
  await dispatch(ENV); await dispatch(ENV); await dispatch(ENV);
  assert.deepEqual(good.events.map((e) => e.event_type).sort(), ['task.overdue', 'task.updated']);
  assert.equal(good.events.find((e) => e.event_type === 'task.overdue').detail.days_overdue, 2);
  ok('tarea vencida: un solo task.overdue en tres corridas');

  // 8) task.approved (20261210000100): pasar a «Aprobada» en una transacción confirmada → firmado, con el brief; volver a guardarla no avisa;
  //    crearla aprobada avisa al confirmar
  const signed2 = await startReceiver({ port: 0, host: '127.0.0.1', auth: 'Bearer test-key', hmac: 'firma-local', fail: '' }, quiet); receivers.push(signed2);
  const SIGNED = { ...ENV, WATCH_WEBHOOK_URL: `http://127.0.0.1:${signed2.port}/hook`, WATCH_WEBHOOK_HMAC_SECRET: 'firma-local' };
  const [{ id: ta }] = await owner(`INSERT INTO public.task (project_id, title, description, priority, end_date) VALUES ($1, 'Landing E2E', 'Brief E2E: 3 secciones', 'high', current_date + 3) RETURNING id`, [project]);
  await dispatch(SIGNED); signed2.events.length = 0;
  await owner(`UPDATE public.task SET status = 'approved' WHERE id = $1`, [ta]);
  await owner(`UPDATE public.task SET status = 'approved', title = 'Landing E2E (v2)' WHERE id = $1`, [ta]);
  await owner(`INSERT INTO public.task (project_id, title, status) VALUES ($1, 'Creada aprobada E2E', 'approved')`, [project]);
  await dispatch(SIGNED);
  const ap = signed2.events.filter((e) => e.event_type === 'task.approved');
  assert.deepEqual(ap.map((e) => e.entity.name), ['Landing E2E', 'Creada aprobada E2E'], 'uno por aprobación; volver a guardarla no avisa');
  assert.ok(ap.every((e) => e._headers.signed && e._headers.event === 'task.approved'), 'firmados, con X-Growthfy-Event');
  assert.equal(ap[0].url, `http://127.0.0.1:5173/#/tareas/${ta}`);
  assert.equal(ap[0].detail.description, 'Brief E2E: 3 secciones');
  assert.equal(ap[0].detail.approved_by.name, 'Dora Dueña');
  assert.equal(ap[0].detail.project.name, 'Retainer E2E');
  assert.ok(!('path' in ap[0]), 'sale con url, sin la ruta');
  ok('task.approved de punta a punta: firmado, con url, brief y quién aprobó; uno por transición y también al crearla aprobada');

  console.log(`\nWEBHOOKS E2E OK: ${checks} verificaciones.`);
} catch (e) {
  process.exitCode = 1;
  console.log('\nFALLÓ: ' + (e?.stack || e));
} finally {
  await stop();
}
