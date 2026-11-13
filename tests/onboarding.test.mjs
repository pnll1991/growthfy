// Alta según el tipo de agencia: regla perfil → módulos (js/data/onboarding.js) y paridad con la misma regla en SQL.
// La tabla de casos vive en supabase/tests/30_onboarding.test.sql (entre CASOS-INICIO y CASOS-FIN): allá se verifica contra
// private.modules_for_profile / private.normalize_agency_profile, acá contra modulesForProfile / normalizeProfile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SERVICES, TEAM_SIZES, BASE_MODULES, PHASE2_MODULES, MODULE_INFO, normalizeProfile, modulesForProfile, recommendedModules, profileText }
  from '../js/data/onboarding.js';

const sqlTest = fs.readFileSync(new URL('../supabase/tests/30_onboarding.test.sql', import.meta.url), 'utf8');
const migration = fs.readFileSync(new URL('../supabase/migrations/20261117000100_onboarding.sql', import.meta.url), 'utf8');
// La regla de módulos vigente (Horas opcional, Conexiones base) la redefine la última migración que la toca.
const modulesMigration = fs.readFileSync(new URL('../supabase/migrations/20261127000100_connections.sql', import.meta.url), 'utf8');

/** Lee las filas (profile, modules, normalized) del test SQL. */
function sqlCases() {
  const block = sqlTest.split('-- CASOS-INICIO')[1].split('-- CASOS-FIN')[0];
  const lit = s => (s.trim() === 'NULL' ? null : s.trim().slice(1, -1).replace(/''/g, "'"));
  return block.split('\n').map(l => l.trim()).filter(l => l.startsWith('(')).map(l => {
    const m = l.match(/^\((NULL|'(?:[^']|'')*'), (NULL|'[^']*'), (NULL|'(?:[^']|'')*')\),?$/);
    assert.ok(m, 'fila de caso ilegible: ' + l);
    const arr = lit(m[2]);
    return { profile: lit(m[1]) == null ? null : JSON.parse(lit(m[1])), modules: arr == null ? null : arr.replace(/[{}]/g, '').split(','),
      normalized: lit(m[3]) == null ? null : JSON.parse(lit(m[3])) };
  });
}

test('paridad con SQL: los mismos casos dan lo mismo en JS', () => {
  const cases = sqlCases();
  assert.equal(cases.length, 22);
  for (const c of cases) {
    assert.deepEqual(modulesForProfile(c.profile), c.modules, 'módulos de ' + JSON.stringify(c.profile));
    assert.deepEqual(normalizeProfile(c.profile), c.normalized, 'perfil limpio de ' + JSON.stringify(c.profile));
  }
});

test('el SQL usa los mismos catálogos', () => {
  const ids = a => a.map(x => `'${x.id ?? x}'`).join(', ');
  assert.ok(migration.includes(`ARRAY[${ids(SERVICES)}]`), 'servicios');
  assert.ok(migration.includes(`IN (${ids(TEAM_SIZES)})`), 'tamaños');
  assert.ok(modulesMigration.includes(`ARRAY[${ids(BASE_MODULES)}]`), 'módulos base');
  assert.ok(modulesMigration.includes(`unnest(ARRAY[${ids(PHASE2_MODULES)}])`), 'módulos opcionales');
  assert.ok(!BASE_MODULES.includes('time') && PHASE2_MODULES.includes('time'), 'Horas es opcional');
});

test('sin perfil, el comportamiento de siempre', () => {
  for (const p of [null, undefined, {}, [], 'x', { services: [] }, { services: ['otra'], team_size: '5' }]) assert.equal(modulesForProfile(p), null);
});

test('Fase 2 arranca apagada salvo que el perfil la justifique', () => {
  const solo = modulesForProfile({ team_size: '1-3' });
  for (const id of PHASE2_MODULES) assert.ok(!solo.includes(id), id + ' apagado para un equipo chico sin servicios');
  for (const id of ['home', 'team', 'agency']) assert.ok(solo.includes(id), id + ' siempre');
  const contenido = modulesForProfile({ services: ['content'] });
  assert.ok(contenido.includes('content') && contenido.includes('strategy') && !contenido.includes('crm'));
  assert.ok(modulesForProfile({ team_size: '4-10' }).includes('capacity'), '4+ personas → capacidad');
  assert.ok(modulesForProfile({ team_size: '30+' }).includes('crm'), 'agencia grande → oportunidades');
  assert.ok(!modulesForProfile({ team_size: '1-3', services: ['seo'] }).includes('capacity'));
});

test('recomendados con motivo, y textos', () => {
  const r = recommendedModules({ services: ['content', 'ads'], team_size: '4-10' });
  assert.deepEqual(Object.keys(r).sort(), ['capacity', 'content', 'reports', 'strategy']);
  assert.equal(r.content, 'Hacés contenido y redes');
  assert.deepEqual(recommendedModules(null), {});
  assert.equal(profileText({ services: ['seo', 'content'], team_size: '4-10' }), 'Contenido y redes, SEO · 4 a 10 personas');
  assert.equal(profileText(null), '');
  for (const id of [...BASE_MODULES, ...PHASE2_MODULES]) assert.ok(MODULE_INFO[id], 'falta la línea de ' + id);
  // Horas es opcional: solo su propia línea (y la de importar, entre paréntesis) nombra las horas, y deja claro qué pasa sin él
  assert.match(MODULE_INFO.time, /^Opcional: .*Sin Horas los proyectos se miden por fee y entregables\.$/);
  assert.match(MODULE_INFO.projects, /fee, entregables y ajustes/);
  for (const id of ['home', 'projects', 'team']) assert.ok(!/horas?\b/i.test(MODULE_INFO[id]), id + ' no da por sentado que se cargan horas');
});
