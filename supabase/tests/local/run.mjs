// Pruebas SQL locales de Growthfy: levanta un Postgres embebido (puerto libre al azar, carpeta temporal), aplica bootstrap.sql
// (lo mínimo de Supabase: roles y auth) y las migraciones, corre todas las supabase/tests/*.sql, prueba concurrencia real con dos
// conexiones, aplica las vueltas atrás, vuelve a aplicar las migraciones (idempotencia) y repite las pruebas. Siempre apaga Postgres.
//
//   cd supabase/tests/local && npm install      (una vez)
//   node supabase/tests/local/run.mjs           (desde la raíz del repo, o `npm test` acá)
//   ONLY=10_crm node supabase/tests/local/run.mjs   (solo las suites cuyo nombre contiene ONLY, sin concurrencia ni vueltas atrás: para iterar)
//
// Sale con código ≠ 0 si algo falla.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');             // carpeta supabase/
const MIGRATIONS = path.join(ROOT, 'migrations'), ROLLBACK = path.join(ROOT, 'rollback'), TESTS = path.join(ROOT, 'tests');
const FORBIDDEN = new Set([8097, 8092, 8098, 3773, 8410]);
const DB = 'growthfy_test';
const PHASE2 = '20261105';   // primera migración de Fase 2: antes se crea una agencia «vieja» para probar la actualización de sus roles

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.unref(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
let port; do { port = await freePort(); } while (FORBIDDEN.has(port));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'growthfy-pg-'));
const server = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port, persistent: false, onLog: () => {}, onError: () => {} });
const conn = (database = DB) => new pg.Client({ host: '127.0.0.1', port, user: 'postgres', password: 'postgres', database });

const summary = { suites: 0, checks: 0, steps: [], failed: null };
const files = dir => fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
const read = f => fs.readFileSync(f, 'utf8');
// `\ir archivo.sql` (incluir, como en psql) se reemplaza por el contenido del archivo.
const expand = (file) => read(file).replace(/^\\ir\s+(\S+)\s*$/gm, (_, f) => read(path.join(path.dirname(file), f)));

let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  try { await server.stop(); } catch (_) { /* ya estaba apagado */ }
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await stop(); process.exit(130); });

async function main() {
  await server.initialise();
  await server.start();
  const admin = conn('postgres'); await admin.connect();
  await admin.query(`CREATE DATABASE ${DB}`); await admin.end();
  const c = conn(); await c.connect(); c.on('error', () => {});
  main.client = c;
  let checks = 0;
  c.on('notice', n => { if (/^ok\b/.test(n.message)) { checks++; summary.checks++; if (process.env.VERBOSE) console.log('    ' + n.message); } else if (!/skipping$|^drop cascades/.test(n.message)) console.log('    ' + n.message); });
  const step = async (label, fn) => {
    const t0 = Date.now(); checks = 0;
    try { await fn(); } catch (e) {
      e.step = label; throw e;
    }
    const line = `  ok  ${label}${checks ? ` (${checks} verificaciones)` : ''} · ${Date.now() - t0} ms`;
    console.log(line); summary.steps.push(line);
  };
  const applyAll = async (tag = '', legacy = false) => {
    for (const m of files(MIGRATIONS)) {
      if (legacy && m.startsWith(PHASE2) && !legacy.done) { legacy.done = true; await step('agencia creada antes de Fase 2 (roles de fábrica viejos)', () => legacyAgency(c)); }
      await step(`migración${tag}: ${m}`, () => c.query(read(path.join(MIGRATIONS, m))));
    }
    if (legacy) await step('la migración de Fase 2 sumó los permisos nuevos a los roles con preset (sin quitar nada)', () => legacyCheck(c));
  };
  const suites = async (tag = '') => {
    for (const t of files(TESTS).filter(f => !f.startsWith('_') && (!process.env.ONLY || f.includes(process.env.ONLY)))) {
      await step(`pruebas${tag}: ${t}`, () => c.query(expand(path.join(TESTS, t))));
      summary.suites++;
    }
  };

  console.log(`Postgres embebido en 127.0.0.1:${port} (${dataDir})`);
  await step('bootstrap (roles y auth de Supabase)', () => c.query(read(path.join(HERE, 'bootstrap.sql'))));
  await applyAll('', {});
  await suites();
  if (process.env.ONLY) { await c.end(); return; }
  await step('concurrencia real (dos conexiones)', () => concurrency());

  // Vuelta atrás: cada rollback en orden inverso, y tiene que quedar limpio.
  for (const r of files(ROLLBACK).reverse()) await step(`vuelta atrás: ${r}`, () => c.query(read(path.join(ROLLBACK, r))));
  await step('vuelta atrás limpia', async () => {
    const left = (await c.query(`SELECT string_agg(table_schema || '.' || table_name, ', ') AS t FROM information_schema.tables
                                 WHERE table_schema IN ('public', 'private')`)).rows[0].t;
    if (left) throw new Error('quedaron tablas después de la vuelta atrás: ' + left);
    const fns = (await c.query(`SELECT string_agg(p.oid::regprocedure::text, ', ') AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                                WHERE n.nspname IN ('public', 'private')`)).rows[0].f;
    if (fns) throw new Error('quedaron funciones después de la vuelta atrás: ' + fns);
    if ((await c.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'private'`)).rows[0].n) throw new Error('quedó el esquema private');
  });
  for (const r of files(ROLLBACK).reverse()) await step(`vuelta atrás repetida: ${r}`, () => c.query(read(path.join(ROLLBACK, r))));
  await applyAll(' (otra vez)');
  await suites(' (después de volver a aplicar)');
  await c.end();
}

// Una agencia creada con los roles de Fase 1 (y uno editado a mano) antes de aplicar Fase 2: después tienen que tener lo nuevo de su preset.
const LEGACY_UID = 'cccccccc-0000-0000-0000-0000000000f1';
async function legacyAgency(c) {
  await c.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'vieja@example.com')`, [LEGACY_UID]);
  await c.query('BEGIN');
  await c.query("SELECT set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: LEGACY_UID, role: 'authenticated' })]);
  await c.query(`SELECT public.create_agency('Agencia Vieja', 'Vera Vieja')`);
  await c.query('COMMIT');
  // la agencia le había sacado tareas:view al rol de solo lectura y le había sumado gastos:view al de especialista
  await c.query(`UPDATE public.role r SET perms = array_remove(perms, 'tareas:view') FROM public.member m WHERE m.auth_user_id = $1 AND r.tenant_id = m.tenant_id AND r.preset = 'VIEWER'`, [LEGACY_UID]);
  await c.query(`UPDATE public.role r SET perms = perms || ARRAY['gastos:view'] FROM public.member m WHERE m.auth_user_id = $1 AND r.tenant_id = m.tenant_id AND r.preset = 'SPECIALIST'`, [LEGACY_UID]);
}
async function legacyCheck(c) {
  try {
    const rows = (await c.query(`SELECT r.preset, array_to_string(r.perms, ',') AS perms FROM public.role r JOIN public.member m ON m.tenant_id = r.tenant_id
                                  WHERE m.auth_user_id = $1 ORDER BY r.preset`, [LEGACY_UID])).rows;
    const got = Object.fromEntries(rows.map(r => [r.preset, r.perms]));
    const want = {
      ACCOUNT: 'clientes:*,proyectos:*,tareas:*,horas:view_all,gastos:view,facturacion:view,equipo:view,crm:*,contenidos:*,capacidad:manage,reportes:view',
      FINANCE: 'clientes:view,proyectos:view,horas:view_all,gastos:*,facturacion:*,finanzas:view,equipo:view,crm:view,proyectos:fees,reportes:view',
      OWNER: '*',
      SPECIALIST: 'clientes:view,proyectos:view,tareas:view,horas:own,equipo:view,gastos:view,contenidos:*,proyectos:fees,reportes:view',
      VIEWER: 'clientes:view,proyectos:view,equipo:view,crm:view,contenidos:view,proyectos:fees,reportes:view',
      // 20261218000100_no_money: el rol nuevo, y quien veía proyectos o clientes sigue viendo los fees (proyectos:fees);
      // 20261218000400_reports_perm: quien veía clientes sigue viendo Reportes (reportes:view), menos OPS
      // 20261223000300_project_edit: el rol OPS suma proyectos:edit y clientes:portal (al final: no se reordena lo que había)
      OPS: 'clientes:view,proyectos:view,tareas:*,contenidos:*,horas:own,equipo:view,ia:manage,conexiones:manage,proyectos:edit,clientes:portal',
    };
    for (const k of Object.keys(want)) if (got[k] !== want[k]) throw new Error(`rol ${k} de la agencia vieja: esperaba ${want[k]} y fue ${got[k]}`);
    console.log('    ok  roles de una agencia previa: suman crm/contenidos/capacidad según su preset, proyectos:fees y el rol OPS, y conservan lo que la agencia editó');
    summary.checks += 1;
  } finally {
    await c.query(`DELETE FROM public.tenant WHERE id = (SELECT tenant_id FROM public.member WHERE auth_user_id = $1)`, [LEGACY_UID]);
    await c.query('DELETE FROM auth.users WHERE id = $1', [LEGACY_UID]);
  }
}

// Dos sesiones a la vez sobre datos confirmados (no se pueden probar dentro de una sola transacción): numeración de facturas,
// cobros, propuestas, gastos en borradores y credenciales que alimentan el mismo KPI. Limpia lo que crea.
async function concurrency() {
  const a = conn(), b = conn(), s = conn();
  await Promise.all([a.connect(), b.connect(), s.connect()]);
  const uid = 'cccccccc-0000-0000-0000-000000000001';
  const as = async (cl) => { await cl.query("SELECT set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, role: 'authenticated' })]); };
  let tenant;
  try {
    await s.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'concurrencia@example.com')`, [uid]);
    await s.query('BEGIN'); await as(s);
    tenant = (await s.query(`SELECT public.create_agency('Concurrencia SA', 'Ana Dueña') AS t`)).rows[0].t;
    const client = (await s.query(`INSERT INTO public.client (name, status, currency) VALUES ('Cliente C', 'active', 'ARS') RETURNING id`)).rows[0].id;
    const inv = [];
    for (let i = 0; i < 3; i++) {
      const id = (await s.query(`INSERT INTO public.invoice (client_id, currency, tax_pct) VALUES ($1, 'ARS', 0) RETURNING id`, [client])).rows[0].id;
      await s.query(`INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents) VALUES ($1, 'Servicio', 1, 100000)`, [id]);
      inv.push(id);
    }
    await s.query('COMMIT');

    // 1) dos emisiones a la vez: la segunda espera a la primera y toma el número siguiente.
    await a.query('BEGIN'); await as(a); await b.query('BEGIN'); await as(b);
    const n1 = (await a.query('SELECT number FROM public.issue_invoice($1)', [inv[0]])).rows[0].number;
    const pending = b.query('SELECT number FROM public.issue_invoice($1)', [inv[1]]);
    await new Promise(r => setTimeout(r, 300));
    const locked = (await s.query(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)).rows[0].n;
    if (!locked) throw new Error('la segunda emisión no esperó a la primera (no hay bloqueo)');
    await a.query('COMMIT');
    const n2 = (await pending).rows[0].number; await b.query('COMMIT');
    if (!(n1 === 1 && n2 === 2)) throw new Error(`numeración concurrente: esperaba 1 y 2, fue ${n1} y ${n2}`);
    console.log('    ok  emisiones simultáneas: N° 1 y N° 2, la segunda esperó el bloqueo');

    // 2) mismo cobro dos veces a la vez (doble clic en dos pestañas): un solo cobro.
    const key = 'cccccccc-0000-0000-0000-0000000000aa';
    await a.query('BEGIN'); await as(a); await b.query('BEGIN'); await as(b);
    const p1 = (await a.query(`SELECT id FROM public.record_payment($1, NULL, 40000, NULL, 'transfer', NULL, NULL, $2)`, [inv[0], key])).rows[0].id;
    const pb = b.query(`SELECT id FROM public.record_payment($1, NULL, 40000, NULL, 'transfer', NULL, NULL, $2)`, [inv[0], key]);
    await new Promise(r => setTimeout(r, 300));
    await a.query('COMMIT');
    const p2 = (await pb).rows[0].id; await b.query('COMMIT');
    const count = (await s.query('SELECT count(*)::int AS n, sum(amount_cents)::int AS t FROM public.payment WHERE invoice_id = $1', [inv[0]])).rows[0];
    if (p1 !== p2 || count.n !== 1 || count.t !== 40000) throw new Error(`idempotencia concurrente: ${p1} / ${p2}, ${count.n} cobros`);
    console.log('    ok  mismo cobro en dos sesiones a la vez: un solo cobro, las dos reciben el mismo id');

    // 3) dos cobros distintos que juntos pasan el saldo (60.000 de 60.000 restante): el segundo falla.
    await a.query('BEGIN'); await as(a); await b.query('BEGIN'); await as(b);
    await a.query(`SELECT public.record_payment($1, NULL, 50000, NULL, 'cash', NULL, NULL, gen_random_uuid())`, [inv[0]]);
    const pc = b.query(`SELECT public.record_payment($1, NULL, 50000, NULL, 'cash', NULL, NULL, gen_random_uuid())`, [inv[0]]).then(() => null, e => e);
    await new Promise(r => setTimeout(r, 300));
    await a.query('COMMIT');
    const err = await pc; await b.query('ROLLBACK');
    if (!err || !/supera el saldo/.test(err.message)) throw new Error('dos cobros simultáneos pasaron el saldo: ' + (err?.message || 'sin error'));
    const st = (await s.query('SELECT paid_cents, status FROM public.invoice WHERE id = $1', [inv[0]])).rows[0];
    if (Number(st.paid_cents) !== 90000 || st.status !== 'issued') throw new Error('saldo después de los cobros: ' + JSON.stringify(st));
    console.log('    ok  dos cobros simultáneos que juntos pasan el saldo: el segundo falla («supera el saldo»)');

    // 4) dos propuestas creadas a la vez: la segunda espera el contador y toma el número siguiente.
    await a.query('BEGIN'); await as(a); await b.query('BEGIN'); await as(b);
    const q1 = (await a.query(`INSERT INTO public.proposal (title, currency) VALUES ('Propuesta A', 'ARS') RETURNING number`)).rows[0].number;
    const pq = b.query(`INSERT INTO public.proposal (title, currency) VALUES ('Propuesta B', 'ARS') RETURNING number`);
    await new Promise(r => setTimeout(r, 300));
    const waiting = (await s.query(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)).rows[0].n;
    if (!waiting) throw new Error('la segunda propuesta no esperó a la primera (no hay bloqueo)');
    await a.query('COMMIT');
    const q2 = (await pq).rows[0].number; await b.query('COMMIT');
    if (!(q1 === 1 && q2 === 2)) throw new Error(`numeración concurrente de propuestas: esperaba 1 y 2, fue ${q1} y ${q2}`);
    console.log('    ok  propuestas simultáneas: N° 1 y N° 2, la segunda esperó el bloqueo');
    // Dos borradores distintos toman el mismo gasto antes de que se confirme el primero.
    await a.query('BEGIN'); await as(a); await b.query('BEGIN'); await as(b);
    const expense = (await s.query(`INSERT INTO public.expense (tenant_id, client_id, description, amount_cents, rebillable)
      VALUES ($1, $2, 'Pauta del mes', 4000, true) RETURNING id`, [tenant, client])).rows[0].id;
    const draft = cl => cl.query("SELECT public.save_invoice_draft(NULL, $1, $2, '{}') AS id", [
      { client_id: client, currency: 'ARS', tax_pct: 0, fiscal_type: 'none' },
      JSON.stringify([{ description: 'Pauta', kind: 'expense', expense_id: expense, quantity: 1, unit_cents: 4000 }]),
    ]);
    const first = (await draft(a)).rows[0].id;
    const other = draft(b).then(() => null, e => e);
    const waitsForFirst = async () => {
      for (let i = 0; i < 100; i++) {
        if ((await s.query('SELECT $1::int = ANY(pg_blocking_pids($2)) AS waiting', [a.processID, b.processID])).rows[0].waiting) return true;
        await new Promise(r => setTimeout(r, 20));
      }
      return false;
    };
    const blocked = await waitsForFirst();
    await a.query('COMMIT');
    const conflict = await other; await b.query('ROLLBACK');
    if (!blocked || conflict?.code !== '23505' || !/otra factura/.test(conflict.message)) throw new Error('el segundo borrador no esperó o no detectó el gasto ocupado');
    const linked = (await s.query('SELECT invoice_id FROM public.invoice_line WHERE expense_id = $1', [expense])).rows;
    if (linked.length !== 1 || linked[0].invoice_id !== first) throw new Error('el gasto quedó duplicado o cambió de factura');
    console.log('    ok  un solo borrador pudo tomar el mismo gasto');

    // Dos credenciales distintas de la misma agencia sincronizan el mismo cliente y mes.
    const credentials = (await s.query(`INSERT INTO public.connection (tenant_id, provider, name)
      VALUES ($1, 'meta_ads', 'Meta A'), ($1, 'meta_ads', 'Meta B') RETURNING id`, [tenant])).rows;
    for (const [i, c] of credentials.entries()) {
      await s.query(`INSERT INTO public.connection_account (tenant_id, connection_id, external_id, client_id)
        VALUES ($1, $2, $3, $4)`, [tenant, c.id, 'act_' + i, client]);
    }
    const sync = (cl, i) => cl.query("SELECT public.connection_service('put_kpis', $1, $2) AS result",
      [tenant, { connection_id: credentials[i].id, rows: [{ client_id: client, external_id: 'act_' + i,
        period: '2026-11-01', spend_cents: (i + 1) * 10000, currency: 'USD' }] }]);
    for (const cl of [a, b]) await cl.query('BEGIN; SET LOCAL ROLE service_role');
    await sync(a, 0);
    const next = sync(b, 1).then(() => null, e => e);
    const kpiWait = await waitsForFirst();
    await a.query('COMMIT');
    const kpiError = await next;
    if (kpiError) throw kpiError;
    await b.query('COMMIT');
    const ads = (await s.query(`SELECT spend_cents, currency FROM public.kpi_snapshot
      WHERE client_id = $1 AND channel = 'meta' AND period = '2026-11-01'`, [client])).rows;
    if (!kpiWait || ads.length !== 1 || ads[0].currency !== 'USD' || Number(ads[0].spend_cents) !== 30000)
      throw new Error('el KPI concurrente perdió una cuenta o se duplicó: ' + JSON.stringify(ads));
    console.log('    ok  dos sincronizaciones simultáneas conservaron las dos cuentas en el mismo total');
    summary.checks += 6;
  } finally {
    for (const cl of [a, b]) await cl.query('ROLLBACK').catch(() => {});
    if (tenant) await s.query('DELETE FROM public.tenant WHERE id = $1', [tenant]);
    await s.query('DELETE FROM auth.users WHERE id = $1', [uid]);
    await Promise.all([a.end(), b.end(), s.end()]);
  }
}

let code = 0;
try {
  await main();
  console.log(`\nTODAS LAS PRUEBAS PASARON: ${summary.suites} suites, ${summary.checks} verificaciones, ${summary.steps.length} pasos.`);
} catch (e) {
  code = 1;
  console.log(`\nFALLÓ${e.step ? ' en «' + e.step + '»' : ''}: ${e.message}${e.where ? '\n  en: ' + e.where.split('\n')[0] : ''}${e.position ? ' (posición ' + e.position + ')' : ''}`);
  console.log(`Pasaron ${summary.steps.length} pasos y ${summary.checks} verificaciones antes del error.`);
} finally {
  await main.client?.end().catch(() => {});
  await stop();
}
process.exitCode = code;
