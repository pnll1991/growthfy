// MCP de punta a punta: Postgres embebido (puerto libre, carpeta temporal) + migraciones reales + handleMcp con un adaptador `rpc`
// que ejecuta `SELECT public.<fn>(...)` como rol anon (igual que PostgREST con la clave anónima). Luego corre scripts/mcp-smoke.mjs
// contra un servidor http local (puerto al azar) que envuelve handleMcp.
//   node supabase/tests/local/mcp-e2e.mjs        (requiere `npm install` en supabase/tests/local)
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { handleMcp } from '../../functions/mcp/handler.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPA = path.resolve(HERE, '../..');
const REPO = path.resolve(SUPA, '..');
const read = (f) => fs.readFileSync(f, 'utf8');
const FORBIDDEN = new Set([8097, 8092, 8098, 3773, 8410]);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
let port; do { port = await freePort(); } while (FORBIDDEN.has(port));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'growthfy-mcp-'));
const server = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port, persistent: false, onLog: () => {}, onError: () => {} });
const conn = (database) => new pg.Client({ host: '127.0.0.1', port, user: 'postgres', password: 'postgres', database });

let httpServer, c, checks = 0;
const ok = (label) => { checks++; console.log('  ok  ' + label); };
async function stop() {
    await new Promise((r) => (httpServer ? httpServer.close(r) : r()));
    await c?.end().catch(() => {});
    try { await server.stop(); } catch { /* ya apagado */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await stop(); process.exit(130); });

// rpc como PostgREST con la clave anónima: una transacción corta con rol anon.
const rpc = async (name, args = {}) => {
    const keys = Object.keys(args);
    const sql = `SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}${k === 'p_args' ? '::jsonb' : '::text'}`).join(', ')}) AS r`;
    const vals = keys.map((k) => (k === 'p_args' ? JSON.stringify(args[k]) : args[k]));
    await c.query('BEGIN');
    try {
        await c.query("SELECT set_config('role', 'anon', true), set_config('request.jwt.claims', '{\"role\":\"anon\"}', true), set_config('growthfy.today', '2026-11-12', true)");
        const r = (await c.query(sql, vals)).rows[0].r;
        await c.query('COMMIT');
        return r;
    } catch (e) { await c.query('ROLLBACK'); throw e; }
};
const logs = [];
const ctx = { rpc, now: Date.now, log: (e, d) => logs.push([e, d]) };
let n = 0;
const mcp = async (token, method, params) => {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const r = await handleMcp({ method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) }, ctx);
    return { ...r, json: r.body ? JSON.parse(r.body) : null };
};
const call = (token, name, args = {}) => mcp(token, 'tools/call', { name, arguments: args });

async function mintToken(uidN, label, write = false) {
    await c.query('BEGIN');
    await c.query("SELECT set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: `00000000-0000-0000-0000-${String(uidN).padStart(12, '0')}`, role: 'authenticated' })]);
    const r = (await c.query('SELECT public.create_assistant_token($1, 90, $2) AS r', [label, write])).rows[0].r;
    await c.query('COMMIT');
    return r;
}

let code = 0;
try {
    await server.initialise(); await server.start();
    const admin = conn('postgres'); await admin.connect(); await admin.query('CREATE DATABASE growthfy_mcp'); await admin.end();
    c = conn('growthfy_mcp'); await c.connect(); c.on('error', () => {}); c.on('notice', () => {});
    await c.query(read(path.join(HERE, 'bootstrap.sql')));
    for (const m of fs.readdirSync(path.join(SUPA, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) await c.query(read(path.join(SUPA, 'migrations', m)));
    // Fixture compartida de las suites SQL, pero confirmada (no en una transacción que se deshace).
    await c.query(read(path.join(SUPA, 'tests/_setup.sql')));
    await c.query("SELECT t.as_postgres()");
    console.log(`Postgres embebido en 127.0.0.1:${port}; migraciones y fixture listos`);

    const owner = await mintToken(101, 'Dueña');       // a1 OWNER (Agencia Norte), solo lectura
    const ownerW = await mintToken(101, 'Dueña (escritura)', true);
    const spec = await mintToken(103, 'Especialista'); // a3 SPECIALIST
    const south = await mintToken(201, 'Sur');         // b1 dueño de la Agencia Sur
    assert.match(owner.token, /^gf_pat_[A-Za-z0-9_-]{43}$/);

    // 1) catálogo
    const list = await mcp(owner.token, 'tools/list');
    assert.equal(list.json.result.tools.length, 30);
    const tl = list.json.result.tools;
    assert.ok(tl.every((t) => t.inputSchema.type === 'object' && !('x-max-bytes' in t.inputSchema)));
    assert.equal(tl.filter((t) => t.annotations.readOnlyHint).length, 15);
    assert.equal(tl.filter((t) => !t.annotations.readOnlyHint && t.annotations.destructiveHint === false).length, 13);
    assert.deepEqual(tl.filter((t) => t.annotations.destructiveHint === true).map((t) => t.name), ['delete_task', 'delete_tasks']);
    ok('tools/list devuelve las 30 herramientas con esquema (15 de lectura con readOnlyHint, 13 de escritura sin destructiveHint y las 2 que borran con destructiveHint)');
    assert.equal((await mcp(null, 'tools/list')).status, 401);
    ok('tools/list sin token: 401');

    // 2) permisos
    const own = await call(owner.token, 'get_agency_summary');
    assert.equal(own.status, 200); assert.ok(!own.json.result.isError, own.body);
    assert.ok(own.json.result.structuredContent);
    ok('el token de la dueña obtiene get_agency_summary');
    const sp = await call(spec.token, 'get_agency_summary');
    assert.equal(sp.json.result.isError, true);
    assert.match(sp.json.result.content[0].text, /^No tenés permiso/);
    ok('el token de la especialista recibe isError (forbidden) en get_agency_summary');
    const day = await call(spec.token, 'get_my_day');
    assert.ok(!day.json.result.isError, day.body);
    ok('la especialista sí obtiene get_my_day');

    // 2b) escritura de punta a punta: HTTP → handler → PostgREST simulado → assistant_call
    const ro = await call(owner.token, 'create_client', { name: 'Cliente por IA' });
    assert.equal(ro.status, 200); assert.equal(ro.json.result.isError, true);
    assert.equal(ro.json.result.structuredContent.error.code, 'write_not_allowed');
    ok('un token de solo lectura no escribe: write_not_allowed (200 con isError, no 401)');
    const made = await call(ownerW.token, 'create_client', { name: 'Cliente por IA', currency: 'ARS' });
    assert.ok(!made.json.result.isError, made.body);
    const newId = made.json.result.structuredContent.client.id;
    assert.match(newId, /^[0-9a-f-]{36}$/);
    const proj = await call(ownerW.token, 'create_project', { client: newId, name: 'Retainer por IA', kind: 'retainer', fee_cents: 5000000, hours_budget_minutes: 600, start_on: '2026-11-01' });
    assert.ok(!proj.json.result.isError, proj.body);
    const hrs = await call(ownerW.token, 'log_hours', { project: 'Retainer por IA', minutes: 90, date: '2026-11-10', note: 'Prueba' });
    assert.ok(!hrs.json.result.isError, hrs.body);
    const inv = await call(ownerW.token, 'create_retainer_invoice', { project: 'Retainer por IA', month: '2026-11' });
    assert.ok(!inv.json.result.isError, inv.body);
    assert.equal(inv.json.result.structuredContent.invoice.status, 'draft');
    const seen = await call(ownerW.token, 'search_clients', { q: 'por IA' });
    assert.ok(JSON.stringify(seen.json.result.structuredContent).includes('Cliente por IA'));
    const south2 = await call(south.token, 'search_clients', { q: 'por IA' });
    assert.ok(!JSON.stringify(south2.json.result.structuredContent).includes('Cliente por IA'));
    ok('crear cliente, retainer, horas y borrador de factura por MCP; se ve al buscar y la otra agencia no lo ve');
    const dupe = await call(ownerW.token, 'create_client', { name: 'cliente por ia' });
    assert.equal(dupe.json.result.structuredContent.error.code, 'conflict');
    const spw = await mintToken(103, 'Especialista (escritura)', true);
    const forb = await call(spw.token, 'create_client', { name: 'No debería existir' });
    assert.equal(forb.json.result.structuredContent.error.code, 'forbidden');
    ok('duplicado: conflict; la especialista con token de escritura sigue sin poder crear clientes: forbidden');

    // 2c) detalle de una tarea: create_task → list_tasks (created_by, extracto) → get_task (brief completo); la otra agencia no la ve
    const brief = 'Brief: anuncio para Meta.\nFormato: 1080x1350, 3 variantes.\nCTA: «Reservá tu mesa».';
    const tk = await call(ownerW.token, 'create_task', { title: 'Anuncio del Bodegón', project: 'Retainer por IA', description: brief, priority: 'high' });
    assert.ok(!tk.json.result.isError, tk.body);
    const lt = await call(owner.token, 'list_tasks', { client: 'Cliente por IA' });
    const row = lt.json.result.structuredContent.tasks.find((t) => t.title_text === 'Anuncio del Bodegón');
    assert.ok(row && row.created_by?.name && row.created_at && row.description_excerpt_text.startsWith('Brief: anuncio para Meta. Formato'), lt.body);
    const gt = await call(owner.token, 'get_task', { task_id: row.id });
    assert.ok(!gt.json.result.isError, gt.body);
    const det = gt.json.result.structuredContent.task;
    assert.equal(det.description_text, brief);
    assert.equal(det.client.name, 'Cliente por IA');
    assert.equal(det.created_by.id, row.created_by.id);
    assert.equal((await call(owner.token, 'get_task', { title: 'anuncio del bodegón' })).json.result.structuredContent.task.id, row.id);
    const gs = await call(south.token, 'get_task', { task_id: row.id });
    assert.equal(gs.json.result.structuredContent.error.code, 'not_found');
    ok('get_task por id y por título devuelve el brief completo y quién la creó; list_tasks trae created_by y el extracto; otra agencia: not_found');

    // 2d) Grok como compañero: un agente de IA (con su token) al que se le asigna la tarea; la mueve como una persona y comenta con su nombre
    await c.query('BEGIN');
    await c.query("SELECT set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: '00000000-0000-0000-0000-000000000101', role: 'authenticated' })]);
    const roleAcc = (await c.query("SELECT id FROM public.role WHERE preset = 'ACCOUNT' AND tenant_id = private.current_tenant()")).rows[0].id;
    const agentId = (await c.query("SELECT public.create_ai_agent('Grok de Ana', private.current_member(), $1) ->> 'id' AS id", [roleAcc])).rows[0].id;
    const agentTok = (await c.query('SELECT public.create_ai_agent_token($1) ->> \'token\' AS t', [agentId])).rows[0].t;
    await c.query('COMMIT');
    const asg = await call(ownerW.token, 'update_task', { task_id: row.id, assignee: 'Grok de Ana' });
    assert.ok(!asg.json.result.isError, asg.body);
    assert.equal(asg.json.result.structuredContent.task.assignee.name, 'Grok de Ana');
    assert.equal(asg.json.result.structuredContent.ai.status, 'queued');
    const w1 = await call(agentTok, 'update_task', { task_id: row.id, status: 'in_progress', note: 'Armando las variantes' });
    assert.ok(!w1.json.result.isError, w1.body);
    assert.equal(w1.json.result.structuredContent.ai.status, 'working');
    const cm = await call(agentTok, 'add_task_comment', { task_id: row.id, body: 'Listas las 3 variantes: https://drive.example.com/x' });
    assert.equal(cm.json.result.structuredContent.comment.author.name, 'Grok de Ana');
    const d1 = await call(agentTok, 'update_task', { task_id: row.id, status: 'review' });
    assert.equal(d1.json.result.structuredContent.task.status, 'review');
    assert.equal(d1.json.result.structuredContent.ai.status, 'done');
    assert.equal(typeof d1.json.result.structuredContent.ai.total_seconds, 'number');
    const g2 = (await call(owner.token, 'get_task', { task_id: row.id })).json.result.structuredContent;
    assert.equal(g2.ai.last.status, 'done'); assert.equal(g2.comments_total, 1); assert.equal(g2.comments[0].from_ai, true);
    assert.equal((await call(owner.token, 'update_task', { task_id: row.id, status: 'done' })).json.result.structuredContent.error.code, 'write_not_allowed');
    ok('Grok como compañero: se le asigna, la mueve (En curso → En revisión), comenta con su nombre y el cronómetro sale del tablero; un token de solo lectura no escribe');

    // 2e) borrar tareas: solo con escritura y tareas:manage, nunca un agente de IA ni otra agencia; vista previa, confirmación y resumen de lo borrado
    const sc = async (tok, tool, args) => (await call(tok, tool, args)).json.result.structuredContent;
    const dtl = (await mcp(ownerW.token, 'tools/list', {})).json.result.tools;
    assert.deepEqual(dtl.find(x => x.name === 'delete_task').annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    assert.equal(dtl.find(x => x.name === 'update_task').annotations.destructiveHint, false);
    assert.equal((await sc(owner.token, 'delete_task', { task_id: row.id })).error.code, 'write_not_allowed');
    assert.equal((await sc(agentTok, 'delete_task', { task_id: row.id })).error.code, 'forbidden');
    const pv = await sc(ownerW.token, 'delete_tasks', { task_ids: [row.id] });
    assert.equal(pv.dry_run, true); assert.equal(pv.deleted, false); assert.equal(pv.matched, 1);
    assert.equal(pv.tasks[0].comments, 1); assert.equal(pv.tasks[0].ai_runs >= 1, true);
    assert.equal((await sc(ownerW.token, 'delete_tasks', { task_ids: [row.id], confirm: true, expected_count: 2 })).error.code, 'invalid_args');
    assert.equal((await sc(owner.token, 'get_task', { task_id: row.id })).task.id, row.id, 'la vista previa y el conteo equivocado no borran');
    const del = await sc(ownerW.token, 'delete_task', { task_id: row.id });
    assert.equal(del.deleted, true); assert.equal(del.task.id, row.id); assert.equal(del.task.title_text, 'Anuncio del Bodegón'); assert.equal(del.task.comments, 1);
    assert.equal((await sc(owner.token, 'get_task', { task_id: row.id })).error.code, 'not_found');
    assert.equal((await c.query('SELECT count(*)::int AS n FROM public.task_comment WHERE task_id = $1', [row.id])).rows[0].n, 0);
    ok('borrar tareas: un token de solo lectura y un agente de IA no pueden; vista previa sin borrar; delete_task devuelve qué se fue y la tarea ya no existe');

    // 3) argumentos inválidos y herramienta desconocida: resultado isError, no error de protocolo
    const bad = await call(owner.token, 'get_hours', { from: 'x' });
    assert.equal(bad.json.result.isError, true);
    assert.equal((await call(owner.token, 'drop_database')).json.result.isError, true);
    ok('argumentos inválidos y herramienta desconocida: isError');

    // 4) aislamiento entre agencias
    const cl = await call(south.token, 'search_clients', { q: 'Cliente' });
    const names = JSON.stringify(cl.json.result.structuredContent);
    assert.ok(names.includes('Cliente Sur') && !names.includes('Cliente Uno'), names);
    const cl2 = await call(owner.token, 'search_clients', { q: 'Cliente' });
    assert.ok(JSON.stringify(cl2.json.result.structuredContent).includes('Cliente Uno') && !JSON.stringify(cl2.json.result.structuredContent).includes('Cliente Sur'));
    ok('aislamiento: cada token solo ve los clientes de su agencia');

    // 5) revocación: 401 invalid_token
    await c.query('BEGIN');
    await c.query("SELECT set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: '00000000-0000-0000-0000-000000000103', role: 'authenticated' })]);
    await c.query('SELECT public.revoke_assistant_token($1)', [spec.id]);
    await c.query('COMMIT');
    const rev = await call(spec.token, 'get_my_day');
    assert.equal(rev.status, 401);
    assert.match(rev.headers['WWW-Authenticate'], /invalid_token/);
    ok('token revocado: 401 con invalid_token');
    const fake = await call('gf_pat_' + 'Z'.repeat(43), 'get_my_day');
    assert.equal(fake.status, 401);
    ok('token inexistente: 401 con invalid_token');

    // 6) auditoría
    const aud = (await c.query(`SELECT tool, ok, error_code FROM public.ai_audit ORDER BY created_at, id`)).rows;
    assert.ok(aud.some((a) => a.tool === 'get_agency_summary' && a.ok));
    assert.ok(aud.some((a) => a.tool === 'get_agency_summary' && !a.ok && a.error_code === 'forbidden'));
    assert.ok(aud.some((a) => a.tool === 'get_my_day' && a.ok));
    ok(`ai_audit registra las llamadas (${aud.length} filas, también las rechazadas)`);

    // 7) el token no aparece en los logs
    assert.ok(!JSON.stringify(logs).includes(owner.token) && !JSON.stringify(logs).includes(spec.token));
    ok('ningún token en los logs');

    // 8) mcp-smoke.mjs contra un servidor http local con el mismo handler y el adaptador pg
    httpServer = http.createServer(async (req, res) => {
        const chunks = []; for await (const ch of req) chunks.push(ch);
        const out = await handleMcp({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }, ctx);
        res.writeHead(out.status, out.headers); res.end(out.body);
    });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${httpServer.address().port}/mcp`;
    const smoke = (args) => new Promise((resolve) => {
        import('node:child_process').then(({ execFile }) => execFile('node', [path.join(REPO, 'scripts/mcp-smoke.mjs'), url, ...args], (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
    });
    const s1 = await smoke([owner.token, 'get_my_day']);
    assert.equal(s1.code, 0, s1.stdout + s1.stderr);
    assert.match(s1.stdout, /tools\/list OK: 30/);
    assert.ok(!s1.stdout.includes(owner.token));
    ok('scripts/mcp-smoke.mjs corre completo contra el servidor local (initialize, tools/list, tools/call)');
    const s2 = await smoke(['gf_pat_' + 'Q'.repeat(43), 'get_my_day']);
    assert.notEqual(s2.code, 0);
    ok('scripts/mcp-smoke.mjs sale con error con un token inválido');

    console.log(`\nMCP E2E OK: ${checks} verificaciones.`);
} catch (e) {
    code = 1;
    console.log(`\nMCP E2E FALLÓ: ${e.message}`);
    if (e.stack) console.log(e.stack.split('\n').slice(1, 4).join('\n'));
} finally {
    await stop();
}
process.exitCode = code;
