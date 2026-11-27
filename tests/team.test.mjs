// node --test tests/  — reglas puras de Equipo (js/modules/team.js) y Configuración (js/modules/agency.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';

// core.js lee window/location al importarse: se simula un navegador mínimo en modo demo (sin Supabase).
globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', origin: 'http://localhost' };
const { teamProblem, withMember, withRole, memberFieldsProblem, permsProblem, togglePerm } = await import('../js/modules/team.js');
const { settingsProblem, settingsErrors, issuerDataErrors, alertProblem, fxProblem, parseRate, latestRates, ALERT_DEFAULTS } = await import('../js/modules/agency.js');
const { CODES } = await import('../js/rbac.js');

const roles = [
  { id: 'r-OWNER', perms: ['*'] },
  { id: 'r-ACC', perms: ['clientes:*', 'equipo:view'] },
  { id: 'r-ADM', perms: ['equipo:*'] },
];
const m = (id, role_id, extra = {}) => ({ id, role_id, grants: [], denies: [], active: true, is_owner: false, ...extra });
const state = { roles, members: [m('m1', 'r-OWNER', { is_owner: true }), m('m2', 'r-ACC'), m('m3', 'r-ADM')] };

test('equipo: quien creó la agencia no se desactiva ni pierde el «*»', () => {
  assert.match(teamProblem(state, withMember(state, 'm1', { active: false }), 'm3'), /desactivar/);
  assert.match(teamProblem(state, withMember(state, 'm1', { role_id: 'r-ADM' }), 'm3'), /«\*»/);
  assert.match(teamProblem(state, withRole(state, 'r-OWNER', { perms: CODES }), 'm3'), /«\*»/, 'la lista completa no reemplaza al comodín');
  assert.equal(teamProblem(state, withMember(state, 'm2', { active: false }), 'm1'), '');
});

test('equipo: nadie se quita a sí mismo equipo:manage', () => {
  assert.match(teamProblem(state, withMember(state, 'm3', { denies: ['equipo:manage'] }), 'm3'), /vos mismo/);
  assert.match(teamProblem(state, withMember(state, 'm3', { role_id: 'r-ACC' }), 'm3'), /vos mismo/);
  assert.match(teamProblem(state, withRole(state, 'r-ADM', { perms: ['equipo:view'] }), 'm3'), /vos mismo/);
  assert.equal(teamProblem(state, withMember(state, 'm3', { role_id: 'r-ACC' }), 'm1'), '', 'otra persona sí puede cambiarle el rol');
});

test('equipo: siempre queda alguien activo que administre el equipo', () => {
  const two = { roles, members: [m('m1', 'r-ADM'), m('m2', 'r-ACC')] };
  assert.match(teamProblem(two, withMember(two, 'm1', { active: false }), 'm2'), /al menos una persona/);
  assert.match(teamProblem(two, withRole(two, 'r-ADM', { perms: ['equipo:view'] }), 'm2'), /al menos una persona/);
  const g = withMember(two, 'm2', { grants: ['equipo:manage'] });
  assert.equal(teamProblem(two, withMember(g, 'm1', { active: false }), 'm2'), '');
});

test('equipo: validación de datos y permisos', () => {
  assert.equal(memberFieldsProblem({ weekly_capacity_minutes: 2400, cost_rate_cents: 100, bill_rate_cents: 0, rate_currency: 'ARS' }), '');
  assert.match(memberFieldsProblem({ weekly_capacity_minutes: 81 * 60 }), /80 horas/);
  assert.match(memberFieldsProblem({ cost_rate_cents: -1 }), /0 o más/);
  assert.match(memberFieldsProblem({ grants: ['tareas:view'], denies: ['tareas:view'] }), /a la vez/);
  assert.match(permsProblem(['clientes:*', 'nada:view']), /desconocido: nada:view/);
  assert.equal(permsProblem(['*', 'horas:*', 'equipo:manage']), '');
});

test('equipo: apagar un permiso que venía por un comodín lo reemplaza por la lista', () => {
  assert.deepEqual(togglePerm(['clientes:view'], 'clientes:manage'), ['clientes:view', 'clientes:manage']);
  assert.deepEqual(togglePerm(['clientes:*', 'equipo:view'], 'clientes:manage'), ['clientes:view', 'clientes:portal', 'equipo:view']);
  const all = togglePerm(['*'], 'agencia:manage');
  assert.equal(all.length, CODES.length - 1); assert.ok(!all.includes('agencia:manage') && !all.includes('*'));
});

test('configuración: CUIT, logo, monedas y umbrales', () => {
  const t = { name: 'Impulso', logo_url: null };
  const s = { cuit: '30716549875', tax_condition: 'RI', currency: 'ARS', report_currency: 'USD', locale: 'es-AR', timezone: 'UTC', weekly_hours_default: 40, alert_config: { ...ALERT_DEFAULTS }, onboarding_template: null, enabled_modules: null };
  assert.equal(settingsProblem(t, s), '');
  assert.match(settingsProblem(t, { ...s, cuit: '30716549872' }), /CUIT/);
  assert.equal(settingsProblem(t, { ...s, cuit: '30716549872' }, { prevCuit: '30716549872' }), '', 'el CUIT ya guardado no bloquea');
  assert.match(settingsProblem({ ...t, logo_url: 'http://x.com/a.png' }, s), /https/);
  assert.match(settingsProblem(t, { ...s, enabled_modules: ['home', 'clients'] }), /no se pueden apagar/);
  assert.match(settingsProblem(t, { ...s, onboarding_template: [] }), /al menos un paso/);
  // datos del emisor para la hoja de la factura: opcionales, Ingresos Brutos hasta 40 caracteres y el inicio de actividades no futuro
  const today = '2026-11-13';
  assert.equal(settingsProblem(t, { ...s, gross_income: 'Convenio Multilateral 901-123456-7', activity_start: '2019-03-01' }, { today }), '');
  assert.equal(settingsProblem(t, { ...s, gross_income: null, activity_start: null }, { today }), '');
  assert.equal(settingsProblem(t, { ...s, gross_income: 'x'.repeat(40), activity_start: today }, { today }), '');
  assert.match(settingsErrors(t, { ...s, gross_income: 'x'.repeat(41) }, { today }).gross_income, /40 caracteres/);
  assert.match(settingsErrors(t, { ...s, activity_start: '2026-11-14' }, { today }).activity_start, /futura/);
  assert.equal(settingsProblem(t, { ...s, activity_start: '2026-11-14' }), '', 'sin «hoy» no se compara');
  assert.match(issuerDataErrors({ activity_start: '2019-02-30x' }, today).activity_start, /no es válida/);
  assert.match(issuerDataErrors({ activity_start: '1850-01-01' }, today).activity_start, /no es válida/);
  assert.deepEqual(issuerDataErrors({}, today), {});
  assert.match(alertProblem({ ...ALERT_DEFAULTS, burn_warn_pct: 100 }), /menor/);
  assert.match(alertProblem({ ...ALERT_DEFAULTS, timesheet_missing_days: 0 }), /1 a 10/);
});

test('configuración: tipos de cambio', () => {
  assert.equal(parseRate('1.480,25'), 1480.25);
  assert.equal(parseRate('1480.25'), 1480.25);
  assert.equal(parseRate('0,001234'), 0.001234);
  assert.equal(parseRate('0'), null);
  const r = { currency: 'USD', on_date: '2026-11-03', rate: 1480, source: 'BNA' };
  assert.equal(fxProblem(r, 'ARS', '2026-11-03'), '');
  assert.match(fxProblem({ ...r, currency: 'ARS' }, 'ARS', '2026-11-03'), /moneda base/);
  assert.match(fxProblem({ ...r, on_date: '2026-11-04' }, 'ARS', '2026-11-03'), /futura/);
  const rates = [{ currency: 'USD', on_date: '2026-10-01', rate: 1 }, { currency: 'USD', on_date: '2026-11-01', rate: 2 }, { currency: 'USD', on_date: '2026-12-01', rate: 3 }];
  assert.equal(latestRates(rates, '2026-11-03').USD.rate, 2);
});

test('equipo sin el módulo Horas: el grupo de permisos de horas no se ofrece ni se cuenta', async () => {
  const { permGroups, countShown } = await import('../js/modules/team.js');
  const { GROUPS } = await import('../js/rbac.js');
  assert.equal(permGroups(GROUPS), GROUPS);
  assert.equal(permGroups(GROUPS, { hours: true }).length, GROUPS.length);
  const off = permGroups(GROUPS, { hours: false });
  assert.equal(off.length, GROUPS.length - 1);
  assert.ok(!off.some(g => g.module === 'horas') && off.some(g => g.module === 'capacidad'));
  // «N de M permisos» cuenta solo lo que se muestra: lo guardado de horas sigue en el rol, pero no suma
  const perms = ['horas:own', 'horas:view_all', 'equipo:view', 'clientes:view'];
  assert.equal(countShown(perms, GROUPS), 4);
  assert.equal(countShown(perms, off), 2);
  assert.equal(countShown(null, off), 0);
});
