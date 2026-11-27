// node --test tests/  — sin deriva entre js/rbac.js y la base: el catálogo public.rbac_permission (códigos, módulos, textos y orden)
// y los roles de fábrica que crea public.create_agency (nombres y permisos) tienen que ser exactamente CATALOG y PRESETS.
// Las migraciones se leen en orden y gana la última definición (una migración posterior vuelve a cargar el catálogo o a definir create_agency).
// Además, las reglas de rbac.effective que replica private.effective_perms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG, PRESETS, MODULE_LABELS, effective, matches, validPattern } from '../js/rbac.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'migrations');
const sql = fs.readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort().map(f => fs.readFileSync(path.join(MIGRATIONS, f), 'utf8')).join('\n');
const unq = s => s.replace(/''/g, "'");
/** Última coincidencia de `re` (con bandera g) en todas las migraciones: la definición vigente. */
const last = re => { const all = [...sql.matchAll(re)]; return all.length ? all[all.length - 1] : null; };

function catalogFromSql() {
  const block = last(/INSERT INTO public\.rbac_permission \(code, module, label, sort\) VALUES([\s\S]*?);/g);
  assert.ok(block, 'no se encontró el INSERT de public.rbac_permission en supabase/migrations');
  const rows = [...block[1].matchAll(/\('([a-z_]+:[a-z_]+)', '([a-z_]+)', '((?:[^']|'')*)', (\d+)\)/g)].map(m => ({ code: m[1], module: m[2], label: unq(m[3]), sort: Number(m[4]) }));
  return rows.sort((a, b) => a.sort - b.sort);
}
function presetsFromSql() {
  const fn = last(/CREATE (?:OR REPLACE )?FUNCTION public\.create_agency[\s\S]*?\$\$;/g);
  assert.ok(fn, 'no se encontró public.create_agency en supabase/migrations');
  const out = {};
  for (const m of fn[0].matchAll(/\(v_tenant, '((?:[^']|'')*)', '([A-Z]+)', ARRAY\[([^\]]*)\]\)/g))
    out[m[2]] = [unq(m[1]), [...m[3].matchAll(/'([^']*)'/g)].map(x => x[1])];
  return out;
}

test('catálogo: mismos códigos, módulos, textos y orden que CATALOG', () => {
  const db = catalogFromSql();
  assert.deepEqual(db.map(r => r.code), CATALOG.map(c => c.code), 'códigos / orden');
  assert.deepEqual(db.map(r => r.module), CATALOG.map(c => c.module), 'módulos');
  assert.deepEqual(db.map(r => r.label), CATALOG.map(c => c.label), 'textos');
  assert.deepEqual(db.map(r => r.sort), db.map((_, i) => i + 1), 'sort correlativo desde 1');
  for (const r of db) assert.ok(r.module in MODULE_LABELS, 'módulo sin etiqueta en MODULE_LABELS: ' + r.module);
});

test('create_agency crea exactamente los PRESETS de rbac.js', () => {
  const db = presetsFromSql();
  assert.deepEqual(Object.keys(db).sort(), Object.keys(PRESETS).sort(), 'presets');
  for (const [k, [name, perms]] of Object.entries(PRESETS)) {
    assert.equal(db[k][0], name, 'nombre del rol ' + k);
    assert.deepEqual(db[k][1], perms, 'permisos del rol ' + k);
    for (const p of perms) assert.ok(validPattern(p), `patrón inválido en ${k}: ${p}`);
  }
});

test('el CHECK de enums de la base acepta los presets', () => {
  const check = last(/preset IN \(([^)]*)\)/g);
  assert.ok(check, 'no se encontró el CHECK de role.preset');
  assert.deepEqual([...check[1].matchAll(/'([A-Z]+)'/g)].map(m => m[1]).sort(), Object.keys(PRESETS).sort());
});

test('reglas de effective (las que replica private.effective_perms)', () => {
  assert.ok(matches('*', 'gastos:view') && matches('gastos:*', 'gastos:manage') && !matches('gastos:*', 'facturacion:view'));
  assert.deepEqual(effective({ role: ['horas:view_all'] }), ['horas:own', 'horas:view_all'], 'view_all incluye own');
  assert.deepEqual(effective({ role: ['horas:view_all'], denies: ['horas:own'] }), ['horas:view_all'], 'deny own');
  assert.deepEqual(effective({ role: ['horas:view_all'], denies: ['horas:view_all'] }), [], 'deny view_all quita el own implícito');
  assert.deepEqual(effective({ role: ['facturacion:*'], denies: ['facturacion:manage'] }), ['facturacion:view'], 'gana deny');
  assert.equal(effective({ role: ['*'] }).length, CATALOG.length);
  assert.deepEqual(effective({ role: PRESETS.FINANCE[1] }),
    ['crm:view', 'clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'horas:own', 'horas:view_all', 'gastos:view', 'gastos:manage', 'facturacion:view', 'facturacion:manage', 'finanzas:view', 'equipo:view'],
    'FINANCE (lo mismo que verifica supabase/tests/02_permissions.test.sql)');
  // proyectos:manage incluye proyectos:fees (como private.effective_perms)
  assert.deepEqual(effective({ role: ['proyectos:manage'] }), ['proyectos:edit', 'proyectos:manage', 'proyectos:fees'], 'manage incluye edit y fees');
  assert.deepEqual(effective({ role: ['proyectos:manage'], denies: ['proyectos:fees'] }), ['proyectos:edit', 'proyectos:manage'], 'deny fees');
  assert.deepEqual(effective({ role: ['proyectos:manage'], denies: ['proyectos:edit'] }), ['proyectos:manage', 'proyectos:fees'], 'deny edit');
  assert.deepEqual(effective({ role: ['proyectos:*'], denies: ['proyectos:manage'] }), ['proyectos:view', 'proyectos:edit', 'proyectos:fees'], 'deny manage: edit y fees por comodín');
  assert.deepEqual(effective({ role: ['proyectos:view', 'proyectos:edit'] }), ['proyectos:view', 'proyectos:edit'], 'edit no da fees ni manage');
  // clientes:manage incluye clientes:portal (el link del portal)
  assert.deepEqual(effective({ role: ['clientes:manage'] }), ['clientes:manage', 'clientes:portal'], 'manage incluye portal');
  assert.deepEqual(effective({ role: ['clientes:manage'], denies: ['clientes:portal'] }), ['clientes:manage'], 'deny portal');
  assert.deepEqual(effective({ role: ['clientes:view', 'clientes:portal'] }), ['clientes:view', 'clientes:portal'], 'portal no da manage');
  assert.deepEqual(effective({ role: ['proyectos:view', 'proyectos:manage'], denies: ['proyectos:manage'] }), ['proyectos:view'], 'deny manage quita el fees implícito');
});

test('rol «Operaciones y contenido»: nada económico', () => {
  const perms = effective({ role: PRESETS.OPS[1] });
  assert.deepEqual(perms, ['clientes:view', 'clientes:portal', 'proyectos:view', 'proyectos:edit', 'tareas:view', 'tareas:manage', 'contenidos:view', 'contenidos:manage', 'horas:own', 'equipo:view', 'ia:manage', 'conexiones:manage'],
    'lo mismo que verifica supabase/tests/57_no_money.test.sql');
  for (const p of ['proyectos:fees', 'proyectos:manage', 'reportes:view', 'finanzas:view', 'facturacion:view', 'gastos:view', 'crm:view', 'equipo:manage', 'horas:view_all']) assert.ok(!perms.includes(p), 'no tiene ' + p);
});
