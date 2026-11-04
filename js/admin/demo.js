// Backoffice en modo demo (admin.html?demo): datos ficticios con la misma forma que devuelven las funciones bo_* de la base.
// Determinístico (mismo generador y misma semilla): las capturas y las pruebas siempre ven lo mismo.
const DAY = 864e5, HOUR = 36e5;
const delay = (ms = 120) => new Promise(r => setTimeout(r, ms));
const clone = v => JSON.parse(JSON.stringify(v));
const iso = ms => new Date(ms).toISOString();
const ago = (days, hours = 0) => iso(Date.now() - days * DAY - hours * HOUR);
const day = ms => new Date(ms).toISOString().slice(0, 10);

let seed = 20261113;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const pick = a => a[Math.floor(rnd() * a.length)];
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

const AGENCIES = [
  ['Impulso Digital', 'Martina Cosa', 'martina@impulso.digital', 148, 0, 9, 24, 31, 18, 1840, 6],
  ['Norte Growth', 'Julián Paz', 'julian@nortegrowth.com', 96, 1, 6, 17, 22, 12, 960, 3],
  ['Océano Ads', 'Nicolás Ferrer', 'nico@oceanoads.com', 84, 24, 4, 11, 12, 7, 410, 0],
  ['Tándem Marketing', 'Sofía Ibarra', 'sofia@tandem.mkt', 61, 2, 5, 14, 19, 9, 780, 2],
  ['Brújula Studio', 'Camila Duarte', 'cami@brujula.studio', 52, 6, 3, 8, 9, 5, 230, 1],
  ['Faro Performance', 'Diego Sosa', 'diego@faroperformance.com', 44, 19, 2, 5, 6, 3, 120, 0],
  ['Pampa Creativa', 'Lucía Benítez', 'lucia@pampacreativa.com', 38, 70, 2, 4, 3, 0, 60, 0],
  ['Kilo Growth', 'Tomás Rivas', 'tomas@kilogrowth.io', 29, 3, 3, 6, 8, 4, 210, 0],
  ['Mate & Media', 'Agustina Roldán', 'agus@mateymedia.com', 21, 1, 2, 3, 2, 0, 18, 0],
  ['Ventana Digital', 'Pablo Núñez', 'pablo@ventanadigital.com.ar', 17, 12, 1, 2, 1, 0, 9, 0],
  ['Hélice Ads', 'Rocío Vera', 'rocio@heliceads.com', 12, 11, 2, 3, 2, 1, 40, 1],
  ['Cuarzo Agencia', 'Esteban Gil', 'esteban@cuarzo.agency', 6, 0, 1, 0, 0, 0, 0, 0],
  ['Delta Social', 'Mariana Oro', 'mariana@deltasocial.com', 3, 2, 1, 1, 0, 0, 2, 0],
  ['Lienzo Lab', 'Franco Blanco', 'franco@lienzo.lab', 1, 0, 1, 0, 0, 0, 0, 0],
].map(([name, owner, email, createdAgo, loginAgo, members, clients, projects, invoices, entries, bugs], i) => ({
  id: 'ag' + (i + 1), name, created_at: ago(createdAgo, int(0, 20)), currency: 'ARS', timezone: 'America/Argentina/Buenos_Aires',
  owner_name: owner, owner_email: email, members, invited_pending: i % 4 === 1 ? 1 : 0, clients, projects, invoices, time_entries: entries,
  last_login_at: loginAgo === 70 ? ago(70) : ago(loginAgo, int(0, 10)), active_members_30d: loginAgo > 30 ? 0 : Math.max(1, Math.ceil(members * 0.7)),
  open_bugs: bugs, ai_calls_30d: i < 4 ? int(20, 300) : 0, modules_on: 0, has_note: i === 2 || i === 5,
}));

const NOTES = { ag3: { note: 'Bajó el uso desde que se fue su account. Escribirle a Nico para ofrecer una demo del asistente de IA.', updated_at: ago(4), updated_by: 'paolo@growthfy.app' },
  ag6: { note: 'Pidieron factura electrónica propia. Priorizar en el roadmap de Q1.', updated_at: ago(9), updated_by: 'paolo@growthfy.app' } };

const ROLES = ['Dueño / Dirección', 'Account manager', 'Especialista', 'Administración y finanzas', 'Solo lectura'];
const NAMES = ['Ana Lugo', 'Beto Maidana', 'Carla Peña', 'Dante Ríos', 'Eva Montero', 'Fede Sala', 'Gaby Torres', 'Hugo Paz', 'Inés Cruz', 'Jorge Mena'];
const membersOf = a => {
  const out = [{ id: a.id + 'm0', name: a.owner_name, email: a.owner_email, role: ROLES[0], is_owner: true, active: true, pending: false, created_at: a.created_at,
    last_sign_in_at: a.last_login_at, confirmed: true }];
  for (let i = 1; i < a.members + a.invited_pending; i++) {
    const nm = NAMES[(i + a.id.length) % NAMES.length], pending = i >= a.members;
    out.push({ id: a.id + 'm' + i, name: nm, email: nm.split(' ')[0].toLowerCase() + '@' + a.owner_email.split('@')[1], role: ROLES[1 + (i % 4)], is_owner: false, active: true, pending,
      created_at: iso(new Date(a.created_at).getTime() + i * DAY), last_sign_in_at: pending ? null : iso(new Date(a.last_login_at).getTime() - i * 2 * DAY), confirmed: !pending });
  }
  return out;
};

const reports = () => [
  { id: 'b1', created_at: ago(0, 1), updated_at: ago(0, 1), reporter_name: 'Martina Cosa', reporter_email: 'martina@impulso.digital', tenant_name: 'Impulso Digital', tenant_id: 'ag1', page: 'invoices', status: 'new', dev_note: null,
    message: 'Quise registrar el cobro de la factura de TechNova y me salió «No se pudo guardar». Lo intenté dos veces.',
    context: { url: '/#/facturacion', module: 'Facturación', role: 'Dueño / Dirección', ua: 'Mozilla/5.0 (Android 14) Chrome/141', viewport: '412×915', online: true,
      errors: [{ at: ago(0, 1), level: 'warn', source: 'toast', message: 'No se pudo guardar: el cobro supera el saldo de la factura', page: 'invoices' }] } },
  { id: 'b2', created_at: ago(1, 3), updated_at: ago(0, 6), reporter_name: 'Julián Paz', reporter_email: 'julian@nortegrowth.com', tenant_name: 'Norte Growth', tenant_id: 'ag2', page: 'proposals', status: 'in_progress',
    dev_note: 'Se reproduce con propuestas de más de 12 ítems.', message: 'El PDF de la propuesta de Paid acquisition sale cortado en la segunda página.', context: { url: '/#/propuestas', module: 'Propuestas', viewport: '1440×900', errors: [] } },
  { id: 'b3', created_at: ago(2), updated_at: ago(2), reporter_name: 'Sofía Ibarra', reporter_email: 'sofia@tandem.mkt', tenant_name: 'Tándem Marketing', tenant_id: 'ag4', page: 'time', status: 'new', dev_note: null,
    message: 'El cronómetro sigue corriendo después de parar. Lo vi en la pastilla de arriba.', context: { url: '/#/horas', module: 'Horas', viewport: '1280×720', errors: [] } },
  { id: 'b4', created_at: ago(6), updated_at: ago(5), reporter_name: 'Diego Sosa', reporter_email: 'diego@faroperformance.com', tenant_name: 'Faro Performance', tenant_id: 'ag6', page: 'time', status: 'resolved',
    dev_note: 'Arreglado: el filtro «Mis horas» no se limpiaba al cambiar de persona.', message: 'En Horas no me aparecen las mías.', context: { url: '/#/horas', errors: [] } },
  { id: 'b5', created_at: ago(11), updated_at: ago(10), reporter_name: 'Rocío Vera', reporter_email: 'rocio@heliceads.com', tenant_name: 'Hélice Ads', tenant_id: 'ag11', page: 'clients', status: 'discarded',
    dev_note: 'Era el bloqueador de anuncios del navegador.', message: 'No carga el logo de mi cliente.', context: { url: '/#/clientes', errors: [] } },
];
const logs = () => [
  { id: 6, created_at: ago(0, 1), level: 'warn', source: 'toast', message: 'No se pudo guardar: el cobro supera el saldo de la factura', page: 'invoices', user_name: 'Martina Cosa', tenant_name: 'Impulso Digital', auth_user_id: 'u1', detail: { url: '/#/facturacion' } },
  { id: 5, created_at: ago(0, 3), level: 'error', source: 'js', message: "TypeError: Cannot read properties of undefined (reading 'name')", page: 'proposals', user_name: 'Julián Paz', tenant_name: 'Norte Growth', auth_user_id: 'u2',
    detail: { file: '/js/modules/proposals.js', line: 211, col: 34, stack: "TypeError: Cannot read properties of undefined (reading 'name')\n    at proposalPage.pdfRows (proposals.js:211:34)" } },
  { id: 4, created_at: ago(0, 9), level: 'error', source: 'promise', message: 'Failed to fetch', page: 'time', user_name: 'Sofía Ibarra', tenant_name: 'Tándem Marketing', auth_user_id: 'u3', detail: { code: null } },
  { id: 3, created_at: ago(1, 5), level: 'warn', source: 'resource', message: 'No cargó https://example.com/logo.png', page: 'agency', user_name: 'Camila Duarte', tenant_name: 'Brújula Studio', auth_user_id: 'u4', detail: {} },
  { id: 2, created_at: ago(2), level: 'info', source: 'js', message: 'Sesión renovada', page: '', user_name: 'Tomás Rivas', tenant_name: 'Kilo Growth', auth_user_id: 'u5', detail: {} },
];

const series = (days, f) => Array.from({ length: days }, (_, i) => ({ d: day(Date.now() - (days - 1 - i) * DAY), n: f(i, days) }));
const wave = (base, amp, i) => Math.max(0, Math.round(base + Math.sin(i / 2.3) * amp + (rnd() - 0.4) * amp));

const state = { reports: reports(), logs: logs(), admins: [
  { email: 'paolo@growthfy.app', created_at: ago(200), has_account: true, last_sign_in_at: ago(0, 1), is_me: true },
  { email: 'soporte@growthfy.app', created_at: ago(40), has_account: true, last_sign_in_at: ago(3), is_me: false },
], notes: { ...NOTES } };

const lastLogins = () => AGENCIES.flatMap(membersOf).map(m => m.last_sign_in_at).filter(Boolean).map(t => Date.now() - new Date(t).getTime());
const activeWithin = d => lastLogins().filter(ms => ms < d * DAY).length;

export const demoApi = {
  async overview(days = 30) {
    await delay();
    const n = Math.max(7, Math.min(days, 365));
    const unconf = 3, accounts = AGENCIES.reduce((t, a) => t + a.members, 0) + unconf + 2;
    const ag = series(n, (i, N) => (i > N - 4 ? 0 : rnd() < 0.18 ? 1 : 0));
    ag[n - 1].n = 1; ag[n - 3].n = 2;
    return {
      generated_at: iso(Date.now()), days: n,
      totals: { agencies: AGENCIES.length, members: accounts - unconf - 2, invited_pending: 3, clients: AGENCIES.reduce((t, a) => t + a.clients, 0), projects: AGENCIES.reduce((t, a) => t + a.projects, 0),
        invoices: AGENCIES.reduce((t, a) => t + a.invoices, 0), accounts, accounts_unconfirmed: unconf, accounts_without_agency: 2 },
      growth: { agencies_7d: 3, agencies_period: ag.reduce((t, x) => t + x.n, 0), agencies_prev_period: n >= 30 ? 5 : 3, accounts_period: n >= 30 ? 21 : 9, accounts_prev_period: n >= 30 ? 15 : 7 },
      active: { dau: activeWithin(1) + 4, wau: activeWithin(7) + 9, mau: activeWithin(30) + 14, agencies_7d: AGENCIES.filter(a => Date.now() - new Date(a.last_login_at) < 7 * DAY).length,
        agencies_30d: AGENCIES.filter(a => Date.now() - new Date(a.last_login_at) < 30 * DAY).length },
      support: { bugs_new: state.reports.filter(r => r.status === 'new').length, bugs_in_progress: state.reports.filter(r => r.status === 'in_progress').length, bugs_period: 5,
        errors_24h: state.logs.filter(l => l.level === 'error' && Date.now() - new Date(l.created_at) < DAY).length, users_with_errors_24h: 2 },
      ai: { tokens_active: 9, agencies_using: 4, calls_period: 1240 },
      visits: { visits: 4200, visitors: 1730, prev_visitors: 1390 },
      series: { agencies: ag, accounts: series(n, (i) => wave(1, 1.6, i)), visitors: series(n, (i) => wave(52, 20, i)), active_users: series(n, (i) => wave(22, 8, i)) },
      recent_agencies: AGENCIES.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 8).map(a => ({ id: a.id, name: a.name, created_at: a.created_at, owner_name: a.owner_name, owner_email: a.owner_email })),
      recent_bugs: state.reports.filter(r => ['new', 'in_progress'].includes(r.status)).slice(0, 5).map(r => ({ id: r.id, created_at: r.created_at, status: r.status, message: r.message, reporter_name: r.reporter_name, tenant_name: r.tenant_name })),
    };
  },
  async agencies() { await delay(); return clone(AGENCIES).map(a => ({ ...a, has_note: !!state.notes[a.id] })); },
  async agency(id) {
    await delay(); const a = AGENCIES.find(x => x.id === id); if (!a) throw new Error('La agencia no existe.');
    return { id: a.id, name: a.name, created_at: a.created_at, logo_url: null,
      settings: { locale: 'es-AR', currency: 'ARS', report_currency: 'USD', timezone: a.timezone, legal_name: a.name + ' S.R.L.', cuit: '30-71234567-8', city: 'Buenos Aires', enabled_modules: null },
      note: state.notes[id] || null,
      counts: { clients: a.clients, projects: a.projects, tasks: a.projects * 12, time_entries: a.time_entries, invoices: a.invoices, expenses: a.invoices * 2, deals: a.clients, proposals: Math.round(a.clients / 2), contents: a.clients * 5, portal_links: a.clients },
      last30: { tasks: Math.round(a.projects * 5), time_entries: Math.round(a.time_entries / 3), invoices: Math.round(a.invoices / 4), clients: Math.min(a.clients, 2), ai_calls: a.ai_calls_30d, errors: a.open_bugs },
      members: membersOf(a), bugs: clone(state.reports).filter(r => r.tenant_id === id).map(r => ({ id: r.id, created_at: r.created_at, status: r.status, message: r.message.slice(0, 200), reporter_name: r.reporter_name })) };
  },
  async setNote(id, note) {
    await delay(); const t = (note || '').trim(); if (t.length > 4000) throw new Error('La nota es demasiado larga (máximo 4000 caracteres).');
    if (!t) { delete state.notes[id]; return null; }
    return (state.notes[id] = { note: t, updated_at: iso(Date.now()), updated_by: 'paolo@growthfy.app' });
  },
  async users() {
    await delay();
    const rows = AGENCIES.flatMap(a => membersOf(a).filter(m => !m.pending).map(m => ({ id: m.id, email: m.email, name: m.name, created_at: m.created_at, last_sign_in_at: m.last_sign_in_at, confirmed: true,
      tenant_id: a.id, tenant_name: a.name, role: m.role, is_owner: m.is_owner, active: true, is_admin: false })));
    rows.push({ id: 'x1', email: 'lauti@gmail.com', name: 'Lautaro', created_at: ago(5), last_sign_in_at: null, confirmed: false, tenant_id: null, tenant_name: null, role: null, is_owner: false, active: false, is_admin: false },
      { id: 'x2', email: 'vicky@hotmail.com', name: null, created_at: ago(2), last_sign_in_at: ago(2), confirmed: true, tenant_id: null, tenant_name: null, role: null, is_owner: false, active: false, is_admin: false },
      { id: 'x3', email: 'ro@agenciaro.com', name: 'Ro', created_at: ago(1), last_sign_in_at: null, confirmed: false, tenant_id: null, tenant_name: null, role: null, is_owner: false, active: false, is_admin: false });
    for (const r of rows) if (r.email === 'martina@impulso.digital') r.is_admin = true;
    return rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  },
  async traffic(days = 30) {
    await delay();
    const n = Math.max(7, Math.min(days, 365)), s = series(n, (i) => wave(52, 20, i));
    return { days: n, visits: 4200, visitors: 1730, returning: 410, signed_in_visitors: 380,
      funnel: { visitors: 1350, accounts: 21, confirmed: 17, agencies: 12 },
      series: s.map(x => ({ d: x.d, visits: Math.round(x.n * 2.4), visitors: x.n })),
      pages: [['(inicio)', 1520, 1210], ['clientes', 620, 190], ['inicio', 540, 170], ['horas', 410, 120], ['facturacion', 330, 95], ['proyectos', 280, 110], ['propuestas', 190, 70], ['oportunidades', 150, 52]].map(([path, visits, visitors]) => ({ path, visits, visitors })),
      referrers: [['(directo)', 1800, 700], ['www.google.com', 1140, 520], ['www.linkedin.com', 410, 190], ['t.co', 220, 120], ['www.instagram.com', 180, 95], ['chatgpt.com', 90, 60]].map(([referrer, visits, visitors]) => ({ referrer, visits, visitors })),
      campaigns: [['google', 'cpc', 'lanzamiento', 210], ['linkedin', 'social', 'founder-posts', 130], ['newsletter', 'email', 'octubre', 64]].map(([source, medium, campaign, visitors]) => ({ source, medium, campaign, visitors })),
      devices: [['desktop', 1050], ['mobile', 590], ['tablet', 90]].map(([device, visitors]) => ({ device, visitors })) };
  },
  async admins() { await delay(); return clone(state.admins); },
  async addAdmin(email) {
    await delay(); const e = (email || '').trim().toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error('Revisá el email.');
    if (!state.admins.some(a => a.email === e)) state.admins.push({ email: e, created_at: iso(Date.now()), has_account: false, last_sign_in_at: null, is_me: false });
  },
  async removeAdmin(email) {
    await delay(); if (state.admins.find(a => a.email === email)?.is_me) throw new Error('No podés sacarte a vos mismo. Pedile a otra persona del equipo que lo haga.');
    state.admins = state.admins.filter(a => a.email !== email);
  },
  async reports() { await delay(); return clone(state.reports); },
  async logs() { await delay(); return clone(state.logs); },
  async updateReport(id, status, note) {
    await delay(); const r = state.reports.find(x => x.id === id); if (!r) throw new Error('El reporte no existe.');
    Object.assign(r, { status, dev_note: (note || '').trim() || null, updated_at: iso(Date.now()) }); return clone(r);
  },
  async clearLogs(before) { await delay(); const keep = state.logs.filter(l => before && l.created_at >= before); const n = state.logs.length - keep.length; state.logs = keep; return n; },
};
