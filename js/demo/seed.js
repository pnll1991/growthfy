// Datos ficticios de la demo: una agencia («Impulso Digital») con equipo, clientes, retainers, proyectos, horas, gastos,
// facturas y cobros. Todo se arma relativo a `today`, así la demo siempre se ve «al día». Es determinístico (mismo rng):
// cada carga muestra lo mismo. Las columnas son las de docs/DATA-MODEL.md.
import * as A from '../data/agency.js';
import { PRESETS } from '../rbac.js';
import { BOT_CATALOG, buildAgencyBotMembers, buildInitialBotRuns, buildInitialBotMemory, buildInitialBotFlows, buildInitialBotMessages, buildInitialSandboxWorkspace } from '../data/bots.js';

export const TENANT_ID = 'demo';
export const ONBOARDING_TEMPLATE = [
  'Kickoff con el cliente', 'Contrato y propuesta firmados', 'Accesos a Meta Business Manager', 'Accesos a Google Ads y GA4',
  'Brief de marca y manual de estilo', 'Objetivos y KPIs acordados', 'Grupo de WhatsApp / canal de comunicación', 'Primer reporte agendado',
];

const MONTHS_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export function rng(seed = 7) {
  let s = seed; const next = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return { next, pick: a => a[Math.floor(next() * a.length)], int: (a, b) => a + Math.floor(next() * (b - a + 1)) };
}

const ARS = n => Math.round(n * 100);   // pesos → centavos
const USD = n => Math.round(n * 100);
const H = h => Math.round(h * 60);      // horas → minutos

export function buildSeed(today) {
  const r = rng(11);
  const cur = A.periodOf(today), mo = n => A.addMonths(cur, n), day = (p, d) => p.slice(0, 8) + String(Math.min(d, A.daysInPeriod(p))).padStart(2, '0');
  const ago = n => A.addDays(today, -n), ts = d => d + 'T12:00:00.000Z';
  let seq = 0; const id = p => `${p}${++seq}`;
  const base = { tenant_id: TENANT_ID };

  // ---------------------------------------------------------------- agencia
  const tenant = { id: TENANT_ID, name: 'Impulso Digital', logo_url: null, created_at: ts(mo(-10)) };
  const settings = {
    tenant_id: TENANT_ID, locale: 'es-AR', currency: 'ARS', report_currency: 'USD', fx_auto_source: 'BNA', timezone: 'America/Argentina/Buenos_Aires',
    legal_name: 'Impulso Digital S.R.L.', cuit: '30716549875', tax_condition: 'RI', address: 'Av. Corrientes 1234, piso 5', city: 'CABA',
    gross_income: 'Convenio Multilateral 901-716549-8', activity_start: '2019-03-01',   // datos del emisor en la hoja de la factura (RG 1415)
    contact_email: 'hola@impulso.digital', contact_phone: '+54 11 5555-0100', contact_whatsapp: '+54 9 11 5555-0100', website: 'https://impulso.digital',
    payment_instructions: 'Transferencia a Impulso Digital S.R.L. (CUIT 30-71654987-5)\nBanco Río · CBU 0720000000000012345678 · Alias: IMPULSO.DIGITAL\nEnviá el comprobante a hola@impulso.digital indicando el número de factura.', payment_link: null,
    document_footer: 'Impulso Digital S.R.L. · Av. Corrientes 1234, piso 5, CABA · CUIT 30-71654987-5',
    enabled_modules: null, weekly_hours_default: 40, onboarding_template: null, ask_hours_on_done: true, timesheet_lock_days: null, timesheet_approval: true,
    alert_config: { burn_warn_pct: 80, burn_crit_pct: 100, invoice_overdue_grace_days: 0, timesheet_missing_days: 2, contract_notice_days: 30, adjust_notice_days: 15 },
  };

  // ---------------------------------------------------------------- roles y equipo
  const roles = [
    { id: 'r-OWNER', preset: 'OWNER', name: 'Dueño / Dirección', perms: ['*'] },
    ...['ACCOUNT', 'SPECIALIST', 'FINANCE', 'VIEWER', 'OPS'].map(k => ({ id: 'r-' + k, preset: k, name: PRESETS[k][0], perms: [...PRESETS[k][1]] })),
  ].map(x => ({ ...base, created_at: tenant.created_at, ...x }));
  const m = (id, name, email, role_id, title, cost, bill, weeklyH = 40, extra = {}) => ({
    ...base, id, auth_user_id: 'auth-' + id, name, email, role_id, grants: [], denies: [], title, cost_rate_cents: ARS(cost), bill_rate_cents: ARS(bill),
    rate_currency: 'ARS', weekly_capacity_minutes: H(weeklyH), active: true, is_owner: false, created_at: tenant.created_at, ...extra,
  });
  const members = [
    m('m1', 'Sofía Ibarra', 'sofia@impulso.digital', 'r-OWNER', 'Directora', 22000, 45000, 30, { is_owner: true }),
    m('m2', 'Tomás Herrera', 'tomas@impulso.digital', 'r-ACCOUNT', 'Account manager', 15000, 35000),
    m('m3', 'Valentina Ruiz', 'valentina@impulso.digital', 'r-SPECIALIST', 'Media buyer', 13000, 32000, 40, { grants: ['horas:view_all'] }),
    m('m4', 'Lucas Benítez', 'lucas@impulso.digital', 'r-SPECIALIST', 'Diseñador', 11000, 28000),
    m('m5', 'Camila Ortiz', 'camila@impulso.digital', 'r-OPS', 'Social media manager', 9500, 25000),
    m('m6', 'Martina Sosa', 'martina@impulso.digital', 'r-FINANCE', 'Administración', 10000, 0, 30),
    m('m7', 'Diego Paz', 'diego@impulso.digital', 'r-SPECIALIST', 'SEO y desarrollo web', 12000, 30000, 20),
    m('m8', 'Julieta Romero', 'julieta@impulso.digital', 'r-SPECIALIST', 'Redactora', 9000, 22000, 40, { active: false }),
    m('m9', 'Bruno Acosta', 'bruno@impulso.digital', 'r-SPECIALIST', 'Diseñador junior', 7000, 18000, 40, { auth_user_id: null }),
  ];

  // ---------------------------------------------------------------- clientes
  const c = (id, name, legal_name, cuit, tax_condition, currency, status, health, owner_id, industry, started, extra = {}) => ({
    ...base, id, name, legal_name, cuit, tax_condition, country: 'AR', currency, status, health, owner_id, industry, website: null, notes: null, address: null, foreign_tax_id: null,
    started_on: started, churned_on: null, archived_at: null, is_internal: false, created_at: ts(started || ago(5)), ...extra,
  });
  const clients = [
    c('c0', 'Impulso Digital (interno)', null, null, 'RI', 'ARS', 'active', 'good', 'm1', 'Agencia', day(mo(-10), 1),
      { is_internal: true, notes: 'Horas internas: comercial, administración, capacitación y marketing propio. No cuenta como ingreso ni en el MRR.' }),
    c('c1', 'Panadería López', 'López Hnos. S.H.', '30712345671', 'MONO', 'ARS', 'active', 'good', 'm2', 'Gastronomía', day(mo(-9), 3), { website: 'https://panaderialopez.com.ar' }),
    c('c2', 'Clínica Sonrisa', 'Odontología Sonrisa S.A.', '30709876542', 'RI', 'ARS', 'active', 'watch', 'm2', 'Salud', day(mo(-8), 10), { website: 'https://clinicasonrisa.com.ar' }),
    c('c3', 'Nómade Hostels', 'Nómade Hostels S.A.S.', null, 'EXTERIOR', 'USD', 'active', 'good', 'm1', 'Turismo', day(mo(-7), 1), { country: 'UY', website: 'https://nomadehostels.com', address: 'Rambla República de México 6125, Montevideo', foreign_tax_id: '217654320018' }),
    c('c4', 'FitBox Gimnasios', 'FitBox S.R.L.', '30715558889', 'RI', 'ARS', 'active', 'risk', 'm2', 'Fitness', day(mo(-6), 15), { notes: 'Piden muchos cambios fuera del brief. Revisar alcance en la próxima renovación.' }),
    c('c5', 'Estudio Pérez', 'Pérez & Asociados', '20172543597', 'RI', 'USD', 'active', 'good', 'm2', 'Servicios profesionales', day(mo(-2), 5)),
    c('c6', 'Vinos del Sur', 'Bodegas del Sur S.A.', '30701112225', 'RI', 'USD', 'active', 'watch', 'm1', 'Bebidas', day(mo(-9), 20), { notes: 'Pagan a 45 días aunque la factura diga 15.' }),
    c('c7', 'TechNova', 'TechNova Inc.', null, 'EXTERIOR', 'USD', 'onboarding', 'good', 'm1', 'Software', ago(18), { country: 'US', website: 'https://technova.io', address: '548 Market Street, San Francisco, CA 94104', foreign_tax_id: '84-1234567' }),
    c('c8', 'Moda Urbana', 'Moda Urbana', '27304445551', 'MONO', 'ARS', 'churned', 'risk', 'm2', 'Indumentaria', day(mo(-9), 1), { churned_on: day(mo(-2), 28) }),
  ];

  const contacts = [
    ['c1', 'Roberto López', 'Dueño', 'roberto@panaderialopez.com.ar', '+54 9 11 5555-1234', true], ['c1', 'Ana López', 'Encargada de redes', null, '+54 9 11 5555-9876', false],
    ['c2', 'Dra. Paula Méndez', 'Directora', 'pmendez@clinicasonrisa.com.ar', '+54 9 11 4444-2222', true], ['c2', 'Germán Ríos', 'Marketing', 'grios@clinicasonrisa.com.ar', null, false],
    ['c3', 'Federico Silva', 'CEO', 'fede@nomadehostels.com', '+598 99 123 456', true],
    ['c4', 'Marcos Giménez', 'Socio gerente', 'marcos@fitbox.com.ar', '+54 9 351 555-0000', true],
    ['c5', 'Carlos Pérez', 'Socio', 'cperez@estudioperez.com.ar', '+54 9 11 3333-1111', true],
    ['c6', 'Laura Castro', 'Gerenta de marketing', 'lcastro@vinosdelsur.com', '+54 9 261 555-7777', true], ['c6', 'Pagos a proveedores', 'Tesorería', 'pagos@vinosdelsur.com', null, false],
    ['c7', 'Emily Carter', 'Head of Growth', 'emily@technova.io', null, true],
    ['c8', 'Sol Ferreyra', 'Dueña', 'sol@modaurbana.com', '+54 9 11 2222-0000', true],
  ].map(([client_id, name, role, email, phone, primary]) => ({ ...base, id: id('ct'), client_id, name, role, email, phone, whatsapp: !!phone, is_primary: primary, notes: null, created_at: ts(ago(200)) }));

  const acc = (client_id, platform, account_ref, status, granted_on = null, notes = null) => ({ ...base, id: id('ac'), client_id, platform, account_ref, status, granted_on, notes, created_at: ts(ago(150)) });
  const client_access = [
    acc('c1', 'meta_bm', 'BM 1029384756', 'granted', day(mo(-9), 5)), acc('c1', 'meta_ads', 'act_558812345', 'granted', day(mo(-9), 5)),
    acc('c2', 'meta_bm', 'BM 2233445566', 'granted', day(mo(-8), 12)), acc('c2', 'google_ads', '123-456-7890', 'granted', day(mo(-8), 12)), acc('c2', 'ga4', 'G-SONRISA01', 'granted', day(mo(-8), 14)),
    acc('c3', 'meta_ads', 'act_771100223', 'granted', day(mo(-7), 3)), acc('c3', 'ga4', 'G-NOMADE22', 'requested', null, 'Lo tiene el desarrollador de la web: insistir.'),
    acc('c4', 'meta_bm', 'BM 9988776655', 'granted', day(mo(-6), 16)), acc('c4', 'cms', 'https://fitbox.com.ar/wp-admin', 'granted', day(mo(-6), 16), 'Usuario «impulso» con rol editor.'),
    acc('c5', 'cms', 'https://estudioperez.com.ar', 'granted', day(mo(-2), 8)), acc('c5', 'search_console', 'estudioperez.com.ar', 'granted', day(mo(-2), 8)),
    acc('c6', 'meta_ads', 'act_330099887', 'granted', day(mo(-9), 22)), acc('c6', 'google_ads', '987-654-3210', 'granted', day(mo(-9), 22)),
    acc('c7', 'google_ads', null, 'requested'), acc('c7', 'meta_bm', null, 'requested'), acc('c7', 'linkedin_ads', null, 'requested'),
    acc('c8', 'meta_ads', 'act_112233445', 'revoked', day(mo(-9), 3), 'Se revocó al terminar el contrato.'),
  ];

  const onboarding_item = [];
  for (const cl of clients) ONBOARDING_TEMPLATE.forEach((title, i) => {
    const done = cl.id !== 'c7' || i < 3;
    onboarding_item.push({ ...base, id: id('ob'), client_id: cl.id, title, position: i, done_at: done ? ts(A.addDays(cl.started_on || ago(10), i + 1)) : null, done_by: done ? cl.owner_id : null, created_at: ts(cl.started_on || ago(18)) });
  });

  const activity = [
    ['c4', 'm2', 'meeting', 'Reunión mensual: quieren sumar TikTok sin cambiar el fee. Les expliqué que queda fuera del alcance actual.', 6],
    ['c4', 'm5', 'whatsapp', 'Pidieron 4 piezas extra para el Día del Padre (fuera de alcance, las marqué así en Tareas).', 3],
    ['c6', 'm6', 'email', 'Reclamo de pago de la factura vencida. Dicen que sale la semana próxima.', 4],
    ['c2', 'm2', 'call', 'Llamada de resultados: el costo por turno bajó 18 %. Contentos con la landing nueva.', 9],
    ['c7', 'm1', 'meeting', 'Kickoff con Emily. Objetivo: 300 demos por mes en Q1. Pendientes los accesos a Google Ads y LinkedIn.', 15],
    ['c3', 'm1', 'note', 'Temporada alta en diciembre: subir presupuesto de pauta desde el 15.', 12],
    ['c1', 'm5', 'whatsapp', 'Aprobaron el calendario de contenidos del mes.', 2],
  ].map(([client_id, author_id, kind, body, d]) => ({ ...base, id: id('act'), client_id, author_id, kind, body, happened_at: ts(ago(d)), created_at: ts(ago(d)) }));

  // ---------------------------------------------------------------- proyectos
  const P = (id, client_id, name, kind, extra) => ({
    ...base, id, client_id, name, kind, status: 'active', currency: 'ARS', fee_cents: 0, pricing: 'fixed', hourly_rate_cents: null, hours_budget_minutes: null,
    rollover: 'none', rollover_cap_minutes: null, adjust_index: 'none', adjust_every_months: null, adjust_pct: null, next_adjust_on: null,
    start_on: today, end_on: null, owner_id: 'm2', co_owner_id: null, archived_at: null, created_at: null, ...extra,
  });
  const projects = [
    P('p0', 'c0', 'Gestión interna', 'one_off', { start_on: day(mo(-10), 1), owner_id: 'm1' }),
    P('p1', 'c1', 'Social + Ads', 'retainer', { fee_cents: ARS(900000), hours_budget_minutes: H(32), start_on: day(mo(-9), 1), owner_id: 'm5', co_owner_id: 'm3',   // dos responsables
      adjust_index: 'ipc', adjust_every_months: 4, next_adjust_on: day(mo(2), 1) }),
    P('p2', 'c2', 'Performance Google + Meta', 'retainer', { fee_cents: ARS(1400000), hours_budget_minutes: H(45), start_on: day(mo(-8), 1),
      adjust_index: 'ipc', adjust_every_months: 3, next_adjust_on: A.addDays(today, 9), rollover: 'capped', rollover_cap_minutes: H(4) }),
    P('p3', 'c2', 'Landing de implantes', 'one_off', { fee_cents: ARS(650000), hours_budget_minutes: H(24), start_on: ago(32), end_on: A.addDays(today, 12), owner_id: 'm4' }),
    P('p4', 'c3', 'Growth paid social', 'retainer', { currency: 'USD', fee_cents: USD(1500), hours_budget_minutes: H(40), start_on: day(mo(-7), 1),
      rollover: 'next_month', owner_id: 'm3' }),
    P('p5', 'c4', 'Social + contenido', 'retainer', { fee_cents: ARS(1100000), hours_budget_minutes: H(36), start_on: day(mo(-6), 1),
      adjust_index: 'ipc', adjust_every_months: 3, next_adjust_on: day(mo(3), 1), end_on: A.addDays(today, 110) }),   // el ajuste de este mes ya está aplicado (ver project_fee)
    P('p6', 'c5', 'Sitio web nuevo', 'one_off', { currency: 'USD', fee_cents: USD(2400), hours_budget_minutes: H(60), start_on: day(mo(-2), 6), end_on: A.addDays(today, 18), owner_id: 'm7', co_owner_id: 'm4' }),
    P('p7', 'c6', 'Ads + email marketing', 'retainer', { currency: 'USD', fee_cents: USD(1200), hours_budget_minutes: H(24), start_on: day(mo(-9), 1),
      end_on: A.addDays(today, 21), adjust_index: 'usd', adjust_every_months: 3, next_adjust_on: ago(4), owner_id: 'm1' }),   // ajuste vencido de verdad: nunca se aplicó
    P('p8', 'c7', 'Paid acquisition B2B', 'retainer', { currency: 'USD', fee_cents: USD(2500), hours_budget_minutes: H(60), start_on: cur, owner_id: 'm1',
      rollover: 'capped', rollover_cap_minutes: H(8) }),
    P('p9', 'c8', 'Redes sociales', 'retainer', { status: 'cancelled', fee_cents: ARS(600000), hours_budget_minutes: H(15), start_on: day(mo(-9), 1), end_on: day(mo(-2), 28), owner_id: 'm5' }),
    P('p10', 'c1', 'Sesión de fotos de productos', 'one_off', { pricing: 'capped', hourly_rate_cents: ARS(28000), hours_budget_minutes: H(12), start_on: ago(20), end_on: A.addDays(today, 5), owner_id: 'm4' }),
    P('p11', 'c4', 'Auditoría SEO', 'one_off', { status: 'done', fee_cents: ARS(450000), hours_budget_minutes: H(14), start_on: day(mo(-5), 3), end_on: day(mo(-4), 20), owner_id: 'm7' }),
  ].map(p => ({ ...p, created_at: ts(p.start_on) }));

  // historial de fees (ajustes por IPC: +9 % / +8 %)
  const project_fee = [];
  const fee = (project_id, effective_on, fee_cents, reason) => project_fee.push({ ...base, id: id('pf'), project_id, effective_on, fee_cents, reason, created_at: ts(effective_on) });
  for (const p of projects.filter(x => x.kind === 'retainer')) {
    if (p.id === 'p1') { fee('p1', p.start_on, ARS(760000), 'alta'); fee('p1', mo(-5), ARS(830000), 'ajuste IPC'); fee('p1', mo(-1), p.fee_cents, 'ajuste IPC'); }
    else if (p.id === 'p2') { fee('p2', p.start_on, ARS(1180000), 'alta'); fee('p2', mo(-5), ARS(1290000), 'ajuste IPC'); fee('p2', mo(-2), p.fee_cents, 'ajuste IPC'); }
    else if (p.id === 'p5') { fee('p5', p.start_on, ARS(940000), 'alta'); fee('p5', mo(-3), ARS(1020000), 'ajuste IPC'); fee('p5', mo(0), p.fee_cents, 'ajuste IPC'); }
    else if (p.id === 'p4') { fee('p4', p.start_on, USD(1300), 'alta'); fee('p4', mo(-3), p.fee_cents, 'renegociación: se suma TikTok'); }
    else fee(p.id, A.periodOf(p.start_on), p.fee_cents, 'alta');
  }

  // ---------------------------------------------------------------- tipos de cambio (ARS por 1 USD / EUR), mensuales
  const fx_rate = [];
  for (let i = -10; i <= 0; i++) {
    const usd = Math.round(1180 * 1.022 ** (i + 10));
    fx_rate.push({ ...base, id: id('fx'), currency: 'USD', on_date: mo(i), rate: usd, source: 'BNA', created_at: ts(mo(i)) });
    fx_rate.push({ ...base, id: id('fx'), currency: 'EUR', on_date: mo(i), rate: Math.round(usd * 1.08), source: 'BNA', created_at: ts(mo(i)) });
  }

  // ---------------------------------------------------------------- horas
  // Por proyecto: quiénes trabajan y qué fracción de las horas incluidas usan cada mes (pasado y, prorrateado, el actual).
  const team = { p0: ['m1'], p1: ['m5', 'm4', 'm3'], p2: ['m3', 'm2', 'm4'], p3: ['m4', 'm7'], p4: ['m3', 'm5'], p5: ['m5', 'm4', 'm2'], p6: ['m7', 'm4'],
    p7: ['m3', 'm2'], p8: ['m3', 'm1', 'm2'], p9: ['m5'], p10: ['m4'], p11: ['m7'] };
  const usage = { p1: 0.92, p2: 0.9, p4: 0.82, p5: 1.12, p7: 0.85, p8: 0.7, p9: 0.95 };
  const thisMonth = { p2: 1.45, p5: 1.75, p1: 1.0, p4: 0.6, p7: 1.1, p8: 0.9 };   // multiplicador sobre el ritmo esperado del mes en curso
  const notes = { p1: ['Calendario de posteos', 'Diseño de piezas', 'Campaña de reconocimiento', 'Respuesta a comentarios'],
    p2: ['Optimización de campañas', 'Reporte mensual', 'Nuevos anuncios de búsqueda', 'Ajuste de audiencias'],
    p3: ['Wireframe', 'Diseño UI', 'Maquetado', 'Formulario y tracking'], p4: ['Creativos para Meta', 'Testeo A/B', 'Reporte semanal'],
    p5: ['Reels', 'Piezas extra (fuera de alcance)', 'Calendario', 'Fotos de clases'], p6: ['Arquitectura del sitio', 'Desarrollo', 'Contenido SEO', 'Ajustes del cliente'],
    p7: ['Email de lanzamiento', 'Segmentación', 'Campaña Google Shopping'], p8: ['Setup de cuentas', 'Estrategia de canales', 'Campañas LinkedIn'],
    p9: ['Posteos'], p10: ['Producción de fotos', 'Edición'], p11: ['Auditoría técnica', 'Informe'],
    p0: ['Reunión de equipo', 'Propuestas comerciales', 'Administración', 'Capacitación', 'Marketing de la agencia'] };
  // Piso de consumo del mes en curso (fracción de las horas disponibles), para que la demo muestre retainers en riesgo aunque el mes recién empiece.
  const floor = { p5: 1.55, p2: 1.0, p1: 0.15, p4: 0.12, p7: 0.18, p8: 0.12 };
  const workdayList = (from, to) => { const out = []; for (let d = A.dayNum(from); d <= A.dayNum(to); d++) { const w = new Date(d * 864e5).getUTCDay(); if (w && w !== 6) out.push(A.fromDayNum(d)); } return out; };
  const memberById = Object.fromEntries(members.map(x => [x.id, x]));
  const time_entry = [];
  const addMinutes = (p, from, to, total) => {
    const days = workdayList(from, to); if (!days.length || total <= 0) return;
    let left = Math.round(total / 15) * 15;
    while (left > 0) {
      const mins = Math.min(left, 15 * r.int(4, 16)), who = r.pick(team[p.id]), mem = memberById[who];
      time_entry.push({ ...base, id: id('te'), member_id: who, project_id: p.id, task_id: null, date: r.pick(days), minutes: mins, billable: r.next() > 0.07,
        note: r.pick(notes[p.id]), cost_rate_cents: mem.cost_rate_cents, bill_rate_cents: mem.bill_rate_cents, rate_currency: mem.rate_currency, invoice_id: null, created_at: null });
      left -= mins;
    }
  };
  for (const p of projects) {
    if (p.kind === 'retainer') {
      for (const per of A.periodsBetween(p.start_on, p.end_on && p.end_on < today ? p.end_on : today)) {
        const share = per === cur ? Math.max(floor[p.id] ?? 0, A.elapsedShare(cur, today) * (thisMonth[p.id] ?? 1) * (usage[p.id] ?? 0.85)) : (usage[p.id] ?? 0.85) * (0.9 + r.next() * 0.2);
        addMinutes(p, per < A.periodOf(p.start_on) ? p.start_on : per, per === cur ? today : A.periodEnd(per), p.hours_budget_minutes * share);
      }
    } else if (p.id === 'p0') {
      continue;
    } else {
      const ratio = { p3: 0.7, p6: 1.08, p10: 0.65, p11: 0.95 }[p.id] ?? 0.6;
      addMinutes(p, p.start_on, p.end_on && p.end_on < today ? p.end_on : today, p.hours_budget_minutes * ratio);
    }
  }
  // Horas internas (no facturables): completan el día de cada persona hasta ~70–90 % de su capacidad, en los últimos 6 meses.
  const internalShare = { m1: [0.45, 0.65], m2: [0.15, 0.3], m3: [0.05, 0.15], m4: [0.08, 0.2], m5: [0.08, 0.2], m6: [0.7, 0.9], m7: [0.05, 0.15] };
  for (const d of workdayList(mo(-6), today)) for (const [who, [a, b]] of Object.entries(internalShare)) {
    const mem = memberById[who], daily = mem.weekly_capacity_minutes / 5, mins = Math.round((daily * (a + r.next() * (b - a))) / 15) * 15;
    if (mins >= 15) time_entry.push({ ...base, id: id('te'), member_id: who, project_id: 'p0', task_id: null, date: d, minutes: mins, billable: false,
      note: r.pick(notes.p0), cost_rate_cents: mem.cost_rate_cents, bill_rate_cents: mem.bill_rate_cents, rate_currency: mem.rate_currency, invoice_id: null, created_at: null });
  }
  // Huecos a propósito: Lucas no cargó horas en los últimos 4 días hábiles (alerta «horas sin cargar»).
  const lucasGap = new Set(workdayList(ago(6), today).slice(-4));
  for (let i = time_entry.length - 1; i >= 0; i--) if (time_entry[i].member_id === 'm4' && lucasGap.has(time_entry[i].date)) time_entry.splice(i, 1);
  time_entry.sort((a, b) => a.date.localeCompare(b.date)).forEach(e => { e.created_at = ts(e.date); });

  // ---------------------------------------------------------------- tareas
  const task = [];
  const T = (project_id, title, status, assigned_to, startOff, endOff, priority = 'normal', extra = {}) => {
    const p = projects.find(x => x.id === project_id);
    task.push({ ...base, id: id('t'), project_id, client_id: p.client_id, title, description: null, status, priority, assigned_to,
      start_date: A.addDays(today, startOff), end_date: A.addDays(today, endOff), estimate_minutes: extra.estimate ?? null,
      position: task.length, out_of_scope: !!extra.oos, created_by: p.owner_id, done_at: status === 'done' ? ts(A.addDays(today, Math.min(endOff, 0))) : null, created_at: ts(A.addDays(today, startOff - 2)) });
  };
  T('p1', 'Calendario de contenidos del mes próximo', 'in_progress', 'm5', -3, 4, 'high', { estimate: H(4) });
  T('p1', 'Piezas para promo de medialunas', 'review', 'm4', -5, 1, 'normal', { estimate: H(3) });
  T('p1', 'Reporte mensual de redes', 'pending', 'm5', 2, 6);
  T('p1', 'Campaña de reconocimiento local', 'done', 'm3', -20, -12);
  T('p2', 'Nuevos anuncios de búsqueda: implantes', 'in_progress', 'm3', -4, 2, 'high', { estimate: H(5) });
  T('p2', 'Reporte de resultados del mes', 'pending', 'm2', 1, 5, 'normal', { estimate: H(2) });
  T('p2', 'Revisar conversiones de GA4', 'pending', 'm3', -6, -2, 'urgent');
  T('p2', 'Piezas para remarketing', 'done', 'm4', -15, -9);
  T('p3', 'Diseño UI de la landing', 'done', 'm4', -25, -14, 'high', { estimate: H(8) });
  T('p3', 'Maquetado y formulario', 'in_progress', 'm7', -8, 5, 'high', { estimate: H(8) });
  T('p3', 'Configurar eventos de conversión', 'pending', 'm7', 4, 10);
  T('p4', 'Creativos para temporada alta', 'in_progress', 'm3', -2, 8, 'high');
  T('p4', 'Test A/B de audiencias en Brasil', 'pending', 'm3', 3, 12);
  T('p4', 'Reels de los hostels', 'review', 'm5', -6, 0);
  T('p5', 'Reels de clases grupales', 'in_progress', 'm5', -5, 2);
  T('p5', 'Piezas extra Día del Padre', 'done', 'm4', -9, -4, 'urgent', { oos: true });
  T('p5', 'Banner para la web (pedido por WhatsApp)', 'in_progress', 'm4', -3, -1, 'high', { oos: true });
  T('p5', 'Video institucional (pedido nuevo)', 'pending', 'm5', 2, 15, 'normal', { oos: true });
  T('p5', 'Propuesta de nuevo alcance para la renovación', 'pending', 'm2', 0, 7, 'high');
  T('p6', 'Arquitectura y mapa del sitio', 'done', 'm7', -50, -40);
  T('p6', 'Desarrollo de páginas internas', 'in_progress', 'm7', -20, 3, 'high', { estimate: H(20) });
  T('p6', 'Cambios pedidos en la home (tercera ronda)', 'in_progress', 'm4', -4, -1, 'normal', { oos: true });
  T('p6', 'Migración de contenido del sitio viejo', 'pending', 'm7', 2, 12);
  T('p7', 'Newsletter de vinos de verano', 'pending', 'm3', 1, 6);
  T('p7', 'Propuesta de renovación del contrato', 'pending', 'm1', 0, 10, 'urgent');
  T('p7', 'Campaña Google Shopping', 'done', 'm3', -18, -8);
  T('p8', 'Setup de cuentas y píxeles', 'in_progress', 'm3', -10, 2, 'urgent', { estimate: H(6) });
  T('p8', 'Estrategia de canales Q1', 'review', 'm1', -8, 1, 'high');
  T('p8', 'Primeras campañas de LinkedIn', 'pending', 'm3', 3, 14);
  T('p10', 'Edición de fotos de productos', 'in_progress', 'm4', -6, 3);
  T('p11', 'Informe de auditoría SEO', 'done', 'm7', -140, -120);

  // ---------------------------------------------------------------- gastos
  const expense = [];
  const X = (date, kind, description, supplier, amount_cents, currency, extra = {}) => {
    const fx = A.rateOn(fx_rate, currency, date, 'ARS') ?? 1;
    expense.push({ ...base, id: id('x'), client_id: null, project_id: null, kind, description, supplier, date, amount_cents, currency, fx_rate: fx,
      pass_through: false, rebillable: false, invoice_id: null, created_at: ts(date), ...extra });
  };
  for (let i = -9; i <= 0; i++) {
    const p = mo(i), d = day(p, 5); if (d > today) continue;
    X(d, 'tool', 'Suscripción de diseño (equipo)', 'Canva', USD(65), 'USD');
    X(d, 'tool', 'Gestión de redes', 'Metricool', USD(45), 'USD');
    X(day(p, 7) > today ? today : day(p, 7), 'tool', 'Google Workspace', 'Google', USD(84), 'USD');
    X(day(p, 10) > today ? today : day(p, 10), 'ad_spend', 'Pauta Meta (tarjeta de la agencia)', 'Meta', ARS(380000 + i * 4000), 'ARS', { client_id: 'c1', project_id: 'p1', pass_through: true, rebillable: true });
    if (i >= -6) X(day(p, 12) > today ? today : day(p, 12), 'ad_spend', 'Pauta Meta', 'Meta', ARS(520000), 'ARS', { client_id: 'c4', project_id: 'p5', pass_through: true, rebillable: true });
  }
  X(ago(40), 'freelancer', 'Desarrollo de integraciones (freelance)', 'Martín Gil', USD(450), 'USD', { client_id: 'c5', project_id: 'p6' });
  X(ago(12), 'freelancer', 'Redacción de contenido SEO', 'Julieta Romero', ARS(180000), 'ARS', { client_id: 'c5', project_id: 'p6' });
  X(ago(25), 'freelancer', 'Fotógrafo', 'Estudio Luz', ARS(220000), 'ARS', { client_id: 'c1', project_id: 'p10', rebillable: true });
  X(ago(9), 'other', 'Banco de imágenes', 'Shutterstock', USD(29), 'USD', { client_id: 'c3', project_id: 'p4' });
  X(ago(3), 'freelancer', 'Edición de video (fuera de alcance)', 'Nico Vera', ARS(150000), 'ARS', { client_id: 'c4', project_id: 'p5' });

  // ---------------------------------------------------------------- facturas y cobros
  const invoice = [], invoice_line = [], payment = [];
  let number = 0;
  const fiscalFor = cl => cl.tax_condition === 'EXTERIOR' ? ['E', 0] : cl.tax_condition === 'RI' ? ['A', 21] : ['B', 21];
  const issue = (cl, issueDate, lines, { paid = 'full', draft = false, dueDays = 15, paidAfter = 10 } = {}) => {
    const [fiscal_type, tax_pct] = fiscalFor(cl), currency = lines[0].currency || cl.currency;
    const ls = lines.map(l => ({ ...base, id: id('il'), quantity: 1, kind: 'fee', project_id: null, period: null, expense_id: null, ...l, amount_cents: A.lineAmount(l.quantity ?? 1, l.unit_cents) }));
    const tot = A.invoiceTotals(ls, tax_pct), n = draft ? null : ++number;
    const inv = { ...base, id: id('inv'), client_id: cl.id, number: n, status: draft ? 'draft' : 'issued', issue_date: draft ? null : issueDate,
      due_date: draft ? null : A.addDays(issueDate, dueDays), currency, fx_rate: A.rateOn(fx_rate, currency, issueDate, 'ARS') ?? 1, tax_pct, ...tot,
      fiscal_type, fiscal_number: draft ? null : `0003-${String(1200 + n).padStart(8, '0')}`, cae: draft ? null : String(76000000000000 + n * 7919), notes: null,
      paid_cents: 0, paid_at: null, created_at: ts(issueDate) };
    for (const l of ls) { delete l.currency; l.invoice_id = inv.id; l.created_at = inv.created_at; invoice_line.push(l); }
    invoice.push(inv);
    if (!draft && paid !== 'none') {
      const amount = paid === 'full' ? inv.total_cents : Math.round(inv.total_cents * 0.4), date = A.addDays(issueDate, paidAfter);
      if (date <= today) {
        payment.push({ ...base, id: id('pay'), invoice_id: inv.id, date, amount_cents: amount, currency, fx_rate: A.rateOn(fx_rate, currency, date, 'ARS') ?? 1,
          method: currency === 'USD' ? 'transfer' : r.pick(['transfer', 'transfer', 'mercadopago']), reference: null, note: paid === 'partial' ? 'Pago a cuenta' : null, idempotency_key: id('k'), created_at: ts(date) });
        inv.paid_cents = amount; if (amount >= inv.total_cents) { inv.status = 'paid'; inv.paid_at = ts(date); }
      }
    }
    return inv;
  };
  const clientOf = Object.fromEntries(clients.map(x => [x.id, x]));
  for (const per of A.periodsBetween(mo(-9), cur)) for (const p of projects.filter(x => x.kind === 'retainer')) {
    if (!A.retainerRunsIn(p, per) || (p.end_on && p.end_on < per)) continue;
    if (p.id === 'p7' && per === mo(-1)) continue;               // mes anterior sin facturar (alerta)
    const issueDate = day(per, 1); if (issueDate > today) continue;
    const late = p.id === 'p7' && per === mo(-2), partial = p.id === 'p7' && per === mo(-3), fresh = per === cur;
    issue(clientOf[p.client_id], issueDate, [{ description: `${p.name} — ${MONTHS_ES[Number(per.slice(5, 7)) - 1]} ${per.slice(0, 4)}`, unit_cents: A.feeFor(p, per, project_fee), currency: p.currency, project_id: p.id, period: per, kind: 'fee' }],
      { paid: late ? 'none' : partial ? 'partial' : fresh ? (r.next() > 0.5 ? 'full' : 'none') : 'full', paidAfter: p.id === 'p7' ? 40 : r.int(3, 14) });
  }
  issue(clientOf.c5, projects.find(p => p.id === 'p6').start_on, [{ description: 'Sitio web nuevo — anticipo 50 %', unit_cents: USD(1200), currency: 'USD', project_id: 'p6', kind: 'other' }], { paidAfter: 5 });
  issue(clientOf.c4, A.addDays(projects.find(p => p.id === 'p11').end_on, 1), [{ description: 'Auditoría SEO', unit_cents: ARS(450000), currency: 'ARS', project_id: 'p11', kind: 'other' }], { paidAfter: 12 });
  issue(clientOf.c2, today, [{ description: 'Landing de implantes — anticipo', unit_cents: ARS(325000), currency: 'ARS', project_id: 'p3', kind: 'other' }], { draft: true });
  // re-facturación de pauta de Panadería López del mes pasado (borrador)
  const lopezAds = expense.filter(x => x.project_id === 'p1' && x.pass_through && A.periodOf(x.date) === mo(-1));
  if (lopezAds.length) {
    const inv = issue(clientOf.c1, today, lopezAds.map(x => ({ description: 'Re-facturación de pauta: ' + x.description, unit_cents: x.amount_cents, currency: 'ARS', expense_id: x.id, kind: 'expense' })), { draft: true });
    lopezAds.forEach(x => { x.invoice_id = inv.id; });
  }
  // Factura E (exportación) emitida hoy en Growthfy y todavía sin CAE: para probar «Emitir en ARCA» con el punto de venta de exportación
  const expoInv = issue(clientOf.c3, today, [{ description: 'Campaña de temporada alta: producción de anuncios', unit_cents: USD(600), currency: 'USD', project_id: 'p4', kind: 'other' }], { paid: 'none' });
  // numeración correlativa por fecha de emisión (como la asigna issue_invoice en la base)
  invoice.sort((a, b) => (a.issue_date || '9999').localeCompare(b.issue_date || '9999') || a.id.localeCompare(b.id));
  let n = 0;
  for (const inv of invoice) if (inv.number != null) { inv.number = ++n; inv.fiscal_number = `0003-${String(1200 + n).padStart(8, '0')}`; inv.cae = String(76000000000000 + n * 7919); }
  expoInv.fiscal_number = null; expoInv.cae = null;

  // ================================================================ Fase 2
  // ---------------------------------------------------------------- comercial: oportunidades
  const deal = [];
  const D = (title, extra) => { const x = { ...base, id: id('dl'), title, client_id: null, company_name: null, contact_name: null, contact_email: null, contact_phone: null,
    source: 'referral', stage: 'lead', value_cents: 0, currency: 'USD', value_kind: 'monthly', probability: 10, expected_close_on: null, owner_id: 'm1', position: deal.length,
    lost_reason: null, won_at: null, lost_at: null, last_activity_at: null, notes: null, archived_at: null, created_at: ts(ago(20)), ...extra };
    x.probability = extra.probability ?? A.STAGE_PROBABILITY[x.stage]; deal.push(x); return x; };
  const dSushi = D('Retainer de redes y pauta', { company_name: 'Sushi Club', contact_name: 'Martín Kato', contact_email: 'martin@sushiclub.com.ar', contact_phone: '+54 9 11 6666-1010',
    source: 'web', stage: 'qualified', value_cents: ARS(1200000), currency: 'ARS', expected_close_on: A.addDays(today, 20), owner_id: 'm2', created_at: ts(ago(12)), last_activity_at: ts(ago(3)) });
  const dAndes = D('Performance Google + Meta', { company_name: 'Andes Outdoor', contact_name: 'Lucía Bravo', contact_email: 'lucia@andesoutdoor.com', source: 'referral', stage: 'proposal',
    value_cents: USD(1800), expected_close_on: A.addDays(today, 7), owner_id: 'm1', created_at: ts(ago(26)), last_activity_at: ts(ago(5)) });
  D('Lanzamiento de app (campaña)', { company_name: 'PagoFácil Pro', contact_name: 'Ezequiel Mora', source: 'outbound', stage: 'negotiation', value_cents: USD(6500), value_kind: 'one_off',
    expected_close_on: A.addDays(today, -2), owner_id: 'm1', created_at: ts(ago(40)), last_activity_at: ts(ago(9)) });
  D('SEO + contenidos', { company_name: 'Inmobiliaria Norte', contact_name: 'Gabriela Ruiz', source: 'event', stage: 'lead', value_cents: ARS(700000), currency: 'ARS', owner_id: 'm2', created_at: ts(ago(19)) });
  D('Email marketing', { company_name: 'Librería Ateneo Sur', source: 'web', stage: 'lead', value_cents: ARS(450000), currency: 'ARS', owner_id: null, created_at: ts(ago(4)) });
  D('Sumar TikTok al retainer', { client_id: 'c1', source: 'other', stage: 'qualified', value_cents: ARS(300000), currency: 'ARS', owner_id: 'm5', created_at: ts(ago(8)), last_activity_at: ts(ago(8)),
    notes: 'Upsell: Panadería López quiere probar TikTok en verano.' });
  D('Paid acquisition B2B', { client_id: 'c7', company_name: 'TechNova', source: 'partner', stage: 'won', value_cents: USD(2500), owner_id: 'm1', created_at: ts(ago(45)), won_at: ts(ago(20)), last_activity_at: ts(ago(20)) });
  D('Rediseño de marca', { company_name: 'Café Martínez del Sur', source: 'referral', stage: 'lost', value_cents: USD(3000), value_kind: 'one_off', lost_reason: 'precio', owner_id: 'm1',
    created_at: ts(ago(60)), lost_at: ts(ago(30)), notes: 'Eligieron un freelancer más barato.' });
  D('Retainer social media', { company_name: 'Óptica Visión', source: 'ads', stage: 'lost', value_cents: ARS(800000), currency: 'ARS', lost_reason: 'sin respuesta', owner_id: 'm2', created_at: ts(ago(50)), lost_at: ts(ago(15)) });
  D('Google Ads', { company_name: 'Clínica Veterinaria Patitas', source: 'web', stage: 'won', value_cents: ARS(650000), currency: 'ARS', owner_id: 'm2', created_at: ts(ago(120)), won_at: ts(ago(95)), archived_at: ts(ago(90)) });
  for (const [dl, author, kind, body, d] of [[dSushi, 'm2', 'call', 'Primera llamada: quieren duplicar pedidos por delivery. Piden propuesta para el mes que viene.', 3],
    [dAndes, 'm1', 'meeting', 'Presentamos casos de outdoor. Les mandamos la propuesta por el link.', 5], [dAndes, 'm1', 'email', 'Preguntaron si se puede arrancar con 3 meses de permanencia.', 2]])
    activity.push({ ...base, id: id('act'), client_id: null, deal_id: dl.id, author_id: author, kind, body, happened_at: ts(ago(d)), created_at: ts(ago(d)) });
  for (const x of activity) if (!('deal_id' in x)) x.deal_id = null;

  // ---------------------------------------------------------------- propuestas
  const proposal = [], proposal_item = [];
  const PR = (number, extra, items) => {
    const pr = { ...base, id: id('prop'), deal_id: null, client_id: null, number, title: '', status: 'draft', currency: 'USD', valid_until: null, intro: null, terms: null, tax_pct: 0,
      monthly_cents: 0, one_off_cents: 0, sent_at: null, viewed_at: null, accepted_at: null, rejected_at: null, accepted_by_name: null, accepted_by_email: null, reject_reason: null, converted_at: null,
      created_at: ts(ago(10)), ...extra };
    items.forEach((it, i) => proposal_item.push({ ...base, id: id('pi'), proposal_id: pr.id, position: i, kind: 'retainer', title: '', description: null, quantity: 1, unit_cents: 0,
      hours_minutes: null, rollover: 'none', adjust_index: 'none', adjust_every_months: null, duration_months: null, created_at: pr.created_at, ...it,
      amount_cents: A.lineAmount(it.quantity ?? 1, it.unit_cents) }));
    Object.assign(pr, A.proposalTotals(proposal_item.filter(x => x.proposal_id === pr.id))); proposal.push(pr); return pr;
  };
  const terms = 'Precios en dólares, más IVA. Fee mensual por adelantado del 1 al 10 de cada mes. Ajuste trimestral. Permanencia mínima indicada en cada servicio; después, 30 días de preaviso.';
  PR(1, { deal_id: deal.find(d => d.company_name === 'TechNova').id, client_id: 'c7', title: 'Paid acquisition B2B para TechNova', status: 'accepted', valid_until: ago(25), intro: 'Propuesta para generar demos calificadas con LinkedIn y Google Ads.',
    terms, sent_at: ts(ago(35)), viewed_at: ts(ago(34)), accepted_at: ts(ago(20)), accepted_by_name: 'Emily Carter', accepted_by_email: 'emily@technova.io', converted_at: ts(ago(20)), created_at: ts(ago(36)) },
    [{ title: 'Paid acquisition B2B', description: 'LinkedIn Ads + Google Ads, landing y reporte semanal.', unit_cents: USD(2500), hours_minutes: H(60), rollover: 'capped', duration_months: 6 }]);
  const prAndes = PR(2, { deal_id: dAndes.id, title: 'Performance para Andes Outdoor', status: 'viewed', valid_until: A.addDays(today, 2),
    intro: 'Hola Lucía, como hablamos: estrategia de performance para la temporada de verano en Google y Meta.\n\n- Auditoría inicial de cuentas\n- Campañas de búsqueda y Shopping\n- Remarketing dinámico en Meta\n- Reporte quincenal',
    terms, sent_at: ts(ago(5)), viewed_at: ts(ago(4)), created_at: ts(ago(6)) },
    [{ title: 'Performance Google + Meta', description: 'Gestión de campañas, creativos y optimización.', unit_cents: USD(1500), hours_minutes: H(40), rollover: 'next_month', adjust_index: 'usd', duration_months: 3 },
     { title: 'Setup y auditoría inicial', kind: 'one_off', description: 'Píxel, conversiones, GA4 y estructura de cuentas.', unit_cents: USD(900), hours_minutes: H(16) }]);
  PR(3, { deal_id: dSushi.id, title: 'Redes y pauta para Sushi Club', status: 'draft', currency: 'ARS', intro: 'Propuesta para aumentar pedidos por delivery.', terms: terms.replace('en dólares', 'en pesos'), created_at: ts(ago(1)) },
    [{ title: 'Social + Ads', unit_cents: ARS(1100000), hours_minutes: H(30), adjust_index: 'ipc', adjust_every_months: 3, duration_months: 6 },
     { title: 'Sesión de fotos de platos', kind: 'one_off', unit_cents: ARS(350000), hours_minutes: H(10) }]);

  // ---------------------------------------------------------------- contenidos
  const content_item = [], content_comment = [];
  const CI = (client_id, title, channel, format, off, status, assigned_to, extra = {}) => {
    const ci = { ...base, id: id('ci'), client_id, project_id: projects.find(p => p.client_id === client_id && p.kind === 'retainer' && p.status === 'active')?.id || null, title, channel, format,
      publish_on: A.addDays(today, off), publish_time: '18:00', status, copy: null, asset_url: 'https://drive.google.com/drive/folders/demo', assigned_to, task_id: null,
      sent_to_client_at: ['client_review', 'changes_requested', 'approved', 'scheduled', 'published'].includes(status) ? ts(A.addDays(today, Math.min(off, 0) - 4)) : null,
      approved_at: ['approved', 'scheduled', 'published'].includes(status) ? ts(A.addDays(today, Math.min(off, 0) - 2)) : null,
      approved_by_name: ['approved', 'scheduled', 'published'].includes(status) ? 'Cliente' : null, published_url: status === 'published' ? 'https://instagram.com/p/demo' : null,
      created_at: ts(A.addDays(today, off - 10)), ...extra };
    content_item.push(ci); return ci;
  };
  const cc = (ci, kind, body, author_name, member_id = null, d = 1) => content_comment.push({ ...base, id: id('cc'), content_item_id: ci.id, member_id, author_name, kind, body, created_at: ts(ago(d)) });
  CI('c1', 'Promo medialunas de manteca', 'instagram', 'carousel', -6, 'published', 'm5', { copy: '¡Volvieron las medialunas de manteca! 🥐 Docena a precio especial toda la semana.', approved_by_name: 'Ana López' });
  CI('c1', 'Detrás de escena: el horno', 'instagram', 'reel', -2, 'published', 'm5', { approved_by_name: 'Ana López' });
  const lp1 = CI('c1', 'Pan dulce artesanal: preventa', 'instagram', 'post', 3, 'client_review', 'm5', { copy: 'Ya podés reservar tu pan dulce artesanal 🎄 Hecho con frutas abrillantadas y mucho amor. Reservas por WhatsApp.' });
  CI('c1', 'Historias: horarios de fin de año', 'instagram', 'story', 5, 'client_review', 'm5', { copy: 'Horarios especiales 24 y 31: 7 a 15 h.' });
  const lp2 = CI('c1', 'Video receta: budín de limón', 'tiktok', 'video', 8, 'changes_requested', 'm4', { copy: 'Receta del budín de limón de la abuela 🍋' });
  cc(lp2, 'changes', 'Usen el logo nuevo al final del video, por favor. Y que dure menos de 30 segundos.', 'Ana López', null, 1);
  CI('c1', 'Sorteo de una torta', 'instagram', 'post', 12, 'in_progress', 'm5');
  CI('c1', 'Ideas para enero', 'instagram', 'post', 30, 'idea', null);
  CI('c4', 'Reel: clase de funcional', 'instagram', 'reel', -1, 'scheduled', 'm5', { approved_by_name: 'Marcos Giménez' });
  const fb1 = CI('c4', 'Promo verano: 3 meses', 'instagram', 'carousel', 1, 'client_review', 'm5', { copy: 'Llegá al verano en forma 💪 3 meses al precio de 2. Solo noviembre.' });
  cc(fb1, 'comment', '¿Podemos poner el precio final en la placa?', 'Marcos Giménez', null, 2);
  cc(fb1, 'comment', 'Sí, lo sumamos en la segunda placa.', null, 'm5', 1);
  CI('c4', 'Anuncio: clase de prueba gratis', 'ads', 'ad', 2, 'internal_review', 'm4', { copy: 'Probá una clase gratis en FitBox. Reservá tu lugar.' });
  CI('c4', 'Testimonio de socia', 'instagram', 'reel', 6, 'in_progress', 'm5');
  CI('c4', 'Calendario de diciembre', 'instagram', 'post', 15, 'idea', null);
  CI('c3', 'Reel: amanecer en Cabo Polonio', 'instagram', 'reel', 4, 'client_review', 'm5', { copy: 'Despertarte así 🌅 Reservá tu cama en Nómade Cabo Polonio.' });
  CI('c3', 'Carrusel: 5 planes en Montevideo', 'instagram', 'carousel', 9, 'approved', 'm5', { approved_by_name: 'Federico Silva' });
  CI('c3', 'Anuncio temporada alta (Brasil)', 'ads', 'ad', 11, 'in_progress', 'm3');
  CI('c6', 'Newsletter: vinos para el verano', 'email', 'newsletter', 7, 'internal_review', 'm3', { copy: 'Cinco blancos y rosados para tomar bien frío este verano.' });
  CI('c2', 'Post: implantes en un día', 'facebook', 'post', 2, 'approved', 'm4', { approved_by_name: 'Germán Ríos' });

  // ---------------------------------------------------------------- links privados
  const share_link = [];
  const SL = (kind, extra) => share_link.push({ ...base, id: id('sl'), kind, client_id: null, proposal_id: null, token: 'demo-' + kind + '-' + (share_link.length + 1) + '-k7Qx2pLm9VnR4sTz',
    label: null, expires_at: null, revoked_at: null, last_viewed_at: null, view_count: 0, created_by: 'm1', created_at: ts(ago(5)), ...extra });
  SL('proposal', { proposal_id: prAndes.id, client_id: null, label: 'Propuesta Andes Outdoor', expires_at: prAndes.valid_until + 'T23:59:59.000Z', last_viewed_at: prAndes.viewed_at, view_count: 3 });
  SL('content', { client_id: 'c1', label: 'Aprobaciones de Panadería López', created_by: 'm5', last_viewed_at: ts(ago(1)), view_count: 12 });
  SL('content', { client_id: 'c4', label: 'Aprobaciones de FitBox', created_by: 'm5', last_viewed_at: ts(ago(2)), view_count: 7 });
  SL('portal', { client_id: 'c1', label: 'Portal de Panadería López', created_by: 'm2', last_viewed_at: ts(ago(6)), view_count: 4 });
  SL('portal', { client_id: 'c3', label: 'Portal de Nómade Hostels', created_by: 'm1', view_count: 0 });
  SL('portal', { client_id: 'c8', label: 'Portal de Moda Urbana', created_by: 'm2', revoked_at: ts(ago(60)), view_count: 9 });

  // ---------------------------------------------------------------- KPIs de performance (carga manual), 6 meses
  const kpi_snapshot = [];
  const K = (client_id, channel, currency, spend, ctr, cpc, cvr, ticket, leadsRate) => {
    for (let i = -6; i <= -1; i++) {
      const per = mo(i), grow = 1 + (i + 6) * 0.04 + (r.next() - 0.5) * 0.08;
      const spend_cents = Math.round(spend * grow * 100), clicks = Math.round(spend_cents / 100 / cpc), impressions = Math.round(clicks / ctr);
      const conversions = Math.round(clicks * cvr), leads = leadsRate ? Math.round(clicks * leadsRate) : null;
      kpi_snapshot.push({ ...base, id: id('kpi'), client_id, period: per, channel, spend_cents, currency, impressions, clicks, leads, conversions: ticket ? conversions : null,
        revenue_cents: ticket ? Math.round(conversions * ticket * 100) : null, notes: null, created_at: ts(A.addDays(A.addMonths(per, 1), 2)) });
    }
  };
  K('c1', 'meta', 'ARS', 380000, 0.018, 95, 0.03, 9000, null);
  K('c2', 'google', 'ARS', 900000, 0.06, 420, 0, 0, 0.09);
  K('c2', 'meta', 'ARS', 450000, 0.015, 180, 0, 0, 0.05);
  K('c3', 'meta', 'USD', 1400, 0.021, 0.45, 0.012, 120, null);
  K('c4', 'meta', 'ARS', 520000, 0.02, 110, 0, 0, 0.06);
  K('c6', 'google', 'USD', 2200, 0.045, 0.6, 0.02, 65, null);
  K('c6', 'email', 'USD', 0, 0.05, 1, 0.01, 65, null);
  kpi_snapshot.filter(k => k.channel === 'email').forEach(k => { k.spend_cents = null; k.impressions = 18000; k.clicks = 1400; k.conversions = 38; k.revenue_cents = USD(38 * 70); });

  // ---------------------------------------------------------------- capacidad: planificación de esta semana y las 5 próximas
  const allocation = [];
  const weeks = A.weeksFrom(today, 6);
  const plan = { m2: { p2: 6, p5: 5, p8: 5, p0: 12 }, m3: { p2: 14, p4: 12, p7: 8, p8: 10 }, m4: { p1: 8, p3: 10, p5: 9, p6: 8, p10: 4 }, m5: { p1: 14, p4: 6, p5: 14, p0: 4 },
    m7: { p3: 8, p6: 10, p0: 1 }, m1: { p8: 6, p7: 3, p0: 16 }, m6: { p0: 24 } };
  weeks.forEach((w, wi) => { for (const [mid, pr] of Object.entries(plan)) for (const [pid, h] of Object.entries(pr)) {
    const proj = projects.find(p => p.id === pid); if (proj.end_on && proj.end_on < w) continue;
    const hours = Math.max(0, Math.round((h * (wi < 2 ? 1 : 0.85 - wi * 0.05)) * 2) / 2);
    if (hours) allocation.push({ ...base, id: id('al'), member_id: mid, project_id: pid, week_start: w, minutes: H(hours), note: null, created_at: ts(ago(3)) });
  } });

  // ================================================================ Estrategia de cliente (Fase 3a)
  const client_strategy = [], strategy_revision = [];
  const ST = (client_id, f, { status = 'approved', version = 3, by = 'm5', approvedBy = null, d = 12 } = {}) => {
    const row = { ...base, id: id('st'), client_id, status, approved_at: status === 'approved' ? ts(ago(d)) : null, approved_by_name: status === 'approved' ? approvedBy : null,
      summary: null, objectives: null, audience: null, value_proposition: null, tone_of_voice: null, visual_style: null, dos: null, donts: null, hashtags: null, notes: null,
      brand_colors: [], typography: [], assets: [], content_pillars: [], channels: [], competitors: [], source_url: null, locale_variant: 'es-AR',
      version, updated_by: by, updated_at: ts(ago(d - 1)),
      share_in_portal: true, created_at: ts(ago(120)), ...f };
    client_strategy.push(row);
    // Versiones anteriores: cada una es la estrategia tal como estaba antes del cambio siguiente (menos completa), con la nota de ESE cambio.
    const EARLY = ['summary', 'objectives', 'audience'], MID = [...EARLY, 'value_proposition', 'tone_of_voice', 'visual_style', 'brand_colors', 'typography'];
    const CONTENT = ['summary', 'objectives', 'audience', 'value_proposition', 'tone_of_voice', 'visual_style', 'dos', 'donts', 'hashtags', 'notes', 'brand_colors', 'typography', 'assets', 'content_pillars', 'channels', 'competitors'];
    const NOTES = ['Se sumaron identidad visual y tono de voz', 'Ajustes después de la reunión mensual: pilares, canales y referentes'];
    for (let v = 1; v < version; v++) {
      const keep = new Set(v === 1 ? EARLY : MID), snap = { ...row, version: v, status: 'draft', approved_at: null, approved_by_name: null, updated_at: ts(ago(150 - v * 40)) };
      for (const k of CONTENT) if (!keep.has(k)) snap[k] = Array.isArray(row[k]) ? [] : null;
      strategy_revision.push({ ...base, id: id('sr'), client_id, version: v, snapshot: snap, member_id: by, note: NOTES[v - 1] || NOTES[1], created_at: ts(ago(150 - v * 40)) });
    }
    return row;
  };
  ST('c1', {
    summary: 'Panadería de barrio con 40 años en Villa Urquiza (CABA). Vende pan, facturas y tortas artesanales; el diferencial es la receta familiar y la manteca de primera calidad. Dos locales y pedidos por WhatsApp.',
    objectives: '- Aumentar pedidos por WhatsApp un 20 % en el trimestre\n- Llenar el local los fines de semana (promos de desayuno)\n- KPIs: mensajes recibidos, alcance local, ventas de tortas por encargo',
    audience: '- Familias del barrio (30–55 años) que compran el fin de semana\n- Oficinistas que pasan a la mañana\n- Personas que encargan tortas para cumpleaños',
    value_proposition: 'Lo artesanal de siempre, hecho todos los días. Mensajes: «recién horneado», «receta de la familia», «encargalo por WhatsApp».',
    tone_of_voice: 'Cercano, cálido y de barrio. Tuteo con voseo, frases cortas, emojis con moderación (🥐 🍰). Nunca solemne ni corporativo.\nEjemplo: «¡Volvieron las medialunas de manteca! Pasá a buscarlas calentitas.»',
    visual_style: 'Fotos reales del local y del producto, luz natural de la mañana, fondos de madera y harina. Primeros planos de texturas. Nada de bancos de imágenes.',
    brand_colors: [{ name: 'Marrón tostado', hex: '#7C4A21', usage: 'títulos y logo' }, { name: 'Crema', hex: '#F6EBD9', usage: 'fondos' }, { name: 'Rojo vintage', hex: '#B3261E', usage: 'promos y precios' }],
    typography: [{ name: 'Playfair Display', usage: 'títulos', url: 'https://fonts.google.com/specimen/Playfair+Display' }, { name: 'Lato', usage: 'textos', url: 'https://fonts.google.com/specimen/Lato' }],
    assets: [{ label: 'Logo (PNG y SVG)', url: 'https://drive.google.com/drive/folders/demo-lopez-logo' }, { label: 'Fotos de producto', url: 'https://drive.google.com/drive/folders/demo-lopez-fotos' },
      { label: 'Plantillas de Canva', url: 'https://www.canva.com/design/demo-lopez' }],
    dos: '- Mostrar las manos que amasan y el horno\n- Precios claros en las promos\n- Responder comentarios en menos de 2 horas',
    donts: '- Fotos de stock\n- Hablar de dietas o «culpa»\n- Usar el logo sobre fondos oscuros',
    content_pillars: [{ name: 'Producto del día', description: 'Lo que sale del horno hoy', share_pct: 40 }, { name: 'Detrás de escena', description: 'El equipo, la historia, el oficio', share_pct: 25 },
      { name: 'Promos', description: 'Ofertas de la semana y fechas especiales', share_pct: 25 }, { name: 'Comunidad', description: 'Clientes, barrio, sorteos', share_pct: 10 }],
    channels: [{ channel: 'instagram', frequency_per_week: 4, formats: ['post', 'reel', 'story'], notes: 'Historias todos los días a la mañana' }, { channel: 'tiktok', frequency_per_week: 1, formats: ['video'], notes: 'Prueba en verano' }],
    competitors: [{ name: 'Panadería La Argentina', url: 'https://instagram.com/demo-competidor', notes: 'Buenas fotos de producto, poca interacción' }],
    hashtags: '#PanaderíaLópez #VillaUrquiza #MedialunasDeManteca', notes: 'En diciembre el foco es el pan dulce y las tortas de fin de año.',
  }, { approvedBy: 'Ana López', version: 3 });
  ST('c4', {
    summary: 'Cadena de 3 gimnasios de funcional y musculación en Córdoba. Compite por precio con cadenas grandes; el diferencial son los grupos chicos y los coaches.',
    objectives: '- 120 socios nuevos por mes en temporada alta\n- Bajar la baja de socios (churn) por debajo del 6 % mensual\n- KPIs: leads de clase de prueba, costo por lead, altas',
    audience: '- Jóvenes de 20 a 35 que quieren entrenar en grupo\n- Adultos que vuelven a entrenar después de años',
    value_proposition: 'Entrenamiento guiado en grupos chicos: nunca entrenás solo. Mensaje central: «Probá una clase gratis».',
    tone_of_voice: 'Motivador y directo, con energía pero sin exagerar. Nada de «cuerpos perfectos».',
    visual_style: 'Videos cortos de clases reales, cámara en mano, colores saturados, textos grandes en pantalla.',
    brand_colors: [{ name: 'Naranja FitBox', hex: '#F97316', usage: 'principal' }, { name: 'Negro', hex: '#111111', usage: 'fondos' }],
    typography: [{ name: 'Bebas Neue', usage: 'títulos', url: 'https://fonts.google.com/specimen/Bebas+Neue' }],
    content_pillars: [{ name: 'Clases', description: 'Cómo se entrena', share_pct: 50 }, { name: 'Testimonios', description: 'Socios reales', share_pct: 30 }, { name: 'Promos', description: '', share_pct: 20 }],
    channels: [{ channel: 'instagram', frequency_per_week: 5, formats: ['reel', 'carousel'], notes: '' }, { channel: 'ads', frequency_per_week: 2, formats: ['ad'], notes: 'Campañas de clase de prueba' }],
    dos: '- Mostrar socios reales (con permiso)\n- Siempre una llamada a la acción', donts: '- Antes y después de cuerpos\n- Prometer resultados en días',
  }, { status: 'in_review', version: 2, d: 5 });
  ST('c3', {
    summary: 'Red de hostels en Uruguay (Montevideo, Punta del Diablo y Cabo Polonio) para viajeros jóvenes de Argentina y Brasil.',
    objectives: '- Ocupación del 85 % en temporada alta\n- Reservas directas (sin Booking) por encima del 40 %',
    audience: 'Viajeros de 20 a 35 años, mochileros y nómadas digitales de Argentina y del sur de Brasil.',
    tone_of_voice: 'Relajado, aventurero, bilingüe (español y portugués). Hablale a un amigo que está por viajar.',
    visual_style: 'Paisajes al amanecer y al atardecer, gente real en los espacios comunes, tonos cálidos.',
    brand_colors: [{ name: 'Azul océano', hex: '#0E7490', usage: 'principal' }, { name: 'Arena', hex: '#E7D7B5', usage: 'fondos' }],
    content_pillars: [{ name: 'Destinos', description: '', share_pct: 50 }, { name: 'Comunidad viajera', description: '', share_pct: 30 }, { name: 'Ofertas', description: '', share_pct: 20 }],
    channels: [{ channel: 'instagram', frequency_per_week: 3, formats: ['reel', 'carousel'], notes: 'Mitad en portugués' }],
  }, { approvedBy: 'Federico Silva', version: 2, by: 'm1', d: 40 });
  ST('c2', { summary: 'Clínica odontológica en Palermo con foco en implantes y estética dental.', objectives: 'Turnos de primera consulta de implantes.' },
    { status: 'draft', version: 1, by: 'm2', d: 3 });

  // ---------------------------------------------------------------- semanas de horas, comentarios de tareas y calendarios (ids fijos: no corren la secuencia)
  const thisMon = A.addDays(today, -((new Date(A.dayNum(today) * 864e5).getUTCDay() + 6) % 7)), lastMon = A.addDays(thisMon, -7);
  const sheet = (id_, member_id, week_start, status, extra = {}) => ({ ...base, id: id_, member_id, week_start, status, submitted_at: ts(A.addDays(week_start, 4)),
    reviewed_by: null, reviewed_at: null, review_note: null, created_at: ts(A.addDays(week_start, 4)), ...extra });
  const timesheet = [
    sheet('ts-1', 'm2', lastMon, 'submitted'),
    sheet('ts-2', 'm5', lastMon, 'submitted'),
    sheet('ts-3', 'm3', lastMon, 'rejected', { reviewed_by: 'm1', reviewed_at: ts(thisMon), review_note: 'Faltan las horas del jueves en Nómade Hostels. Cargalas y volvé a enviarla.' }),
    sheet('ts-4', 'm3', A.addDays(lastMon, -7), 'approved', { reviewed_by: 'm1', reviewed_at: ts(lastMon) }),
  ];
  const taskByTitle = t => task.find(x => x.title === t)?.id;
  const task_comment = [
    [taskByTitle('Estrategia de canales Q1'), 'm3', '@Sofía Ibarra dejé la propuesta de canales en la carpeta del cliente. ¿La revisás antes del jueves?', ['m1'], 1],
    [taskByTitle('Calendario de contenidos del mes próximo'), 'm2', 'Ojo: el cliente pidió sumar la promo de medialunas en la segunda semana.', [], 2],
    [taskByTitle('Calendario de contenidos del mes próximo'), 'm5', '@Tomás Herrera listo, ya la sumé al calendario.', ['m2'], 1],
  ].filter(c => c[0]).map(([task_id, author_id, body, mentions, d], i) => ({ ...base, id: 'tc-' + (i + 1), task_id, author_id, body, mentions, edited_at: null, created_at: ts(ago(d)) }));
  // pedidos a la IA («Que la haga la IA»): uno terminado de ejemplo, para que se vea el cronómetro (en cola 4 min, trabajando 1 h 36 min)
  const task_ai_run = [taskByTitle('Piezas para remarketing')].filter(Boolean).map((task_id, i) => ({ ...base, id: 'air-' + (i + 1), task_id, status: 'done', source: 'button',
    requested_by: 'm1', requested_at: ago(10) + 'T13:00:00.000Z', started_at: ago(10) + 'T13:04:00.000Z', finished_at: ago(10) + 'T14:40:00.000Z',
    canceled_by: null, note: 'Entregué 6 piezas de remarketing en la carpeta del cliente.', created_at: ago(10) + 'T13:00:00.000Z' }));
  const member_calendar = ['m1', 'm3'].map(mid => ({ ...base, member_id: mid, ics_url: `https://calendar.google.com/calendar/ical/${mid}%40impulso.digital/private-demo/basic.ics`, updated_at: ts(ago(30)), created_at: ts(ago(30)) }));

  // ---------------------------------------------------------------- entregables: lo pactado por proyecto y lo entregado por mes
  const project_deliverable = [], deliverable_log = [];
  const share = A.elapsedShare(cur, today);
  // [proyecto, [nombre, cantidad]…, ritmo]: ritmo 1 = al día con el mes; < 1 = atrasado
  [['p1', [['Posteos para redes', 12], ['Historias', 8], ['Reporte mensual', 1]], 1], ['p2', [['Campañas optimizadas', 4], ['Reporte de performance', 2]], 1.1],
    ['p4', [['Creatividades para ads', 10], ['Reporte mensual', 1]], 0.9], ['p5', [['Posteos para redes', 16], ['Reels', 4], ['Newsletter', 2]], 0.35],
    ['p7', [['Campañas de email', 4], ['Reporte mensual', 1]], 1], ['p8', [['Campañas activas', 3], ['Reporte quincenal', 2]], 1],
    ['p3', [['Diseño de la landing', 1], ['Secciones desarrolladas', 6], ['Ronda de ajustes', 2]], 0.9], ['p6', [['Páginas diseñadas', 8], ['Páginas desarrolladas', 8], ['Capacitación', 1]], 0.7],
  ].forEach(([project_id, list, rhythm]) => {
    const p = projects.find(x => x.id === project_id);
    list.forEach(([name, quantity], position) => {
      const d = { ...base, id: id('pd'), project_id, name, quantity, position, created_at: ts(p.start_on) };
      project_deliverable.push(d);
      const log = (period, done) => { if (done > 0) deliverable_log.push({ ...base, id: id('dl'), deliverable_id: d.id, period, done, updated_at: ts(period), created_at: ts(period) }); };
      if (p.kind === 'retainer') {
        for (const per of [mo(-2), mo(-1)]) if (A.periodOf(p.start_on) <= per) log(per, quantity);
        log(cur, Math.min(quantity, Math.floor(quantity * share * rhythm)));
      } else {
        const span = A.dayNum(p.end_on) - A.dayNum(p.start_on) + 1, gone = Math.min(1, (A.dayNum(today) - A.dayNum(p.start_on) + 1) / span);
        log(A.periodOf(p.start_on) < cur ? mo(-1) : cur, Math.min(quantity, Math.floor(quantity * gone * rhythm)));
      }
    });
  });

  // ---------------------------------------------------------------- conexiones: un servidor MCP ya probado y otro al que le falta el token
  const connection = [
    { ...base, id: 'cn1', provider: 'mcp', name: 'Meta Ads (oficial)', slug: 'meta_ads_oficial', assistant_enabled: true, assistant_write: false, endpoint_url: 'https://mcp.facebook.com/ads', created_by: 'm1', secret_set_at: ts(ago(12)), secret_hint: '…k9Qd',
      last_check_at: ts(ago(1)), last_check_ok: true, last_check_message: 'Conectó con Meta Ads: 4 herramientas.',
      tools: [{ name: 'list_ad_accounts', description: 'Cuentas publicitarias a las que tiene acceso el token.', input_schema: { type: 'object' }, read_only: true },
        { name: 'get_insights', description: 'Inversión, impresiones, clics y resultados de una cuenta en un rango de fechas.', read_only: true,
          input_schema: { type: 'object', properties: { account_id: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' } }, required: ['account_id'] } },
        { name: 'list_campaigns', description: 'Campañas de una cuenta con su estado y presupuesto.', input_schema: { type: 'object', properties: { account_id: { type: 'string' } } }, read_only: true },
        { name: 'update_campaign_status', description: 'Activa o pausa una campaña.', input_schema: { type: 'object', properties: { campaign_id: { type: 'string' }, status: { type: 'string' } } }, read_only: false }], created_at: ts(ago(12)), updated_at: ts(ago(1)) },
    { ...base, id: 'cn2', provider: 'mcp', name: 'Windsor.ai', slug: 'windsor_ai', assistant_enabled: false, assistant_write: false, endpoint_url: 'https://mcp.windsor.ai/mcp', created_by: 'm1', secret_set_at: null, secret_hint: null,
      last_check_at: null, last_check_ok: null, last_check_message: null, tools: [], created_at: ts(ago(2)), updated_at: ts(ago(2)) },
  ];
  connection.push({ ...base, id: 'cn3', provider: 'search_console', name: 'Search Console · analitica@impulso.digital', slug: 'search_console_a', assistant_enabled: false, assistant_write: false,
    endpoint_url: null, created_by: 'm1', account_label: 'analitica@impulso.digital', secret_set_at: ts(ago(20)), secret_hint: null,
    last_check_at: ts(ago(1)), last_check_ok: true, last_check_message: 'Conectó con Google: 3 sitios.', tools: [],
    last_sync_at: ts(ago(1)), last_sync_ok: true, last_sync_message: '2 sitios · 26 meses guardados', created_at: ts(ago(20)), updated_at: ts(ago(1)) });
  connection.push({ ...base, id: 'cn4', provider: 'ga4', name: 'Google Analytics · analitica@impulso.digital', slug: 'google_analytics', assistant_enabled: false, assistant_write: false,
    endpoint_url: null, created_by: 'm1', account_label: 'analitica@impulso.digital', secret_set_at: ts(ago(9)), secret_hint: null,
    last_check_at: ts(ago(1)), last_check_ok: true, last_check_message: 'Conectó con Google: 2 propiedades.', tools: [],
    last_sync_at: null, last_sync_ok: null, last_sync_message: null, created_at: ts(ago(9)), updated_at: ts(ago(1)) });
  const connection_account = [
    { ...base, id: 'ca1', connection_id: 'cn1', external_id: 'act_1029384756', name: 'Nómade Hostels', client_id: 'c3', created_at: ts(ago(11)) },
    { ...base, id: 'ca2', connection_id: 'cn1', external_id: 'act_5647382910', name: 'Clínica Sonrisa', client_id: 'c2', created_at: ts(ago(11)) },
    { ...base, id: 'ca3', connection_id: 'cn1', external_id: 'act_7788990011', name: 'Cuenta nueva', client_id: null, created_at: ts(ago(3)) },
    { ...base, id: 'ca4', connection_id: 'cn3', external_id: 'sc-domain:panaderialopez.com.ar', name: 'panaderialopez.com.ar', client_id: 'c1', created_at: ts(ago(20)) },
    { ...base, id: 'ca5', connection_id: 'cn3', external_id: 'https://www.clinicasonrisa.com.ar/', name: 'www.clinicasonrisa.com.ar', client_id: 'c2', created_at: ts(ago(20)) },
    { ...base, id: 'ca6', connection_id: 'cn3', external_id: 'sc-domain:fitboxgimnasios.com', name: 'fitboxgimnasios.com', client_id: null, created_at: ts(ago(20)) },
    { ...base, id: 'ca7', connection_id: 'cn4', external_id: 'properties/318204771', name: 'Nómade Hostels · Web', client_id: 'c3', created_at: ts(ago(9)) },
    { ...base, id: 'ca8', connection_id: 'cn4', external_id: 'properties/402118356', name: 'Vinos del Sur · Tienda', client_id: null, created_at: ts(ago(9)) },
  ];

  // Bots compartidos de la agencia (todo el equipo ve y trabaja con los mismos especialistas; no entran en horas ni capacidad).
  const agents = buildAgencyBotMembers(TENANT_ID, tenant.created_at);
  const bots_catalog = BOT_CATALOG.map(b => ({ ...b, tools: b.tools.map(t => ({ ...t })), scope_clients: [...(b.scope_clients || [])], quick_prompts: [...(b.quick_prompts || [])] }));
  const bot_runs = buildInitialBotRuns(today);
  const bot_memory = buildInitialBotMemory(today);
  const bot_flows = buildInitialBotFlows();
  const bot_messages = buildInitialBotMessages();
  const bot_sandbox = buildInitialSandboxWorkspace();
  for (const r of task_ai_run) r.agent_id = 'bot-redactor';
  return { tenant, settings, roles, members: [...members, ...agents], bots_catalog, bot_runs, bot_memory, bot_flows, bot_messages, bot_sandbox, clients, contacts, client_access, onboarding_item, activity, projects, project_fee, project_fee_correction: [], project_deliverable, deliverable_log, connection, connection_account, fx_rate,
    time_entry, task, expense, invoice, invoice_line, payment, billing_entity: [], timesheet, task_comment, task_ai_run, member_calendar,
    // ARCA (factura electrónica): la agencia ya configurada en homologación, así «Emitir en ARCA» se puede probar (simula el CAE)
    arca_config: [{ ...base, id: 'arca-cfg', billing_entity_id: null, point_of_sale: 3, export_point_of_sale: 4, environment: 'homologacion', provider: 'wsfe', credentials_set_at: ts(ago(20)),
      cert_expires_at: ts(A.addDays(today, 710)), cert_subject: 'C=AR, O=Impulso Digital S.R.L., CN=growthfy3, serialNumber=CUIT 30716549875', csr_pending_at: null,
      last_test_at: ts(ago(20)), last_test_ok: true, last_test_message: 'Conexión correcta con ARCA (homologación, simulada en la demo).', created_at: ts(ago(20)) }],
    arca_document: [],
    deal, proposal, proposal_item, content_item, content_comment, share_link, kpi_snapshot, allocation, client_strategy, strategy_revision,
    client_product: [
      { ...base, id: 'cp1', client_id: 'c1', name: 'Docena de medialunas de manteca', url: 'https://panaderialopez.com.ar/medialunas', summary: 'Receta familiar con manteca de primera calidad, horneadas cada mañana en Villa Urquiza.', price_text: '$8.400 / docena', image_url: null, highlights: ['Manteca 100 % real', 'Horneadas cada hora', 'Pedido rápido por WhatsApp'], active: true, created_at: ts(ago(30)), updated_at: ts(ago(10)) },
      { ...base, id: 'cp2', client_id: 'c1', name: 'Tortas artesanales por encargo', url: 'https://panaderialopez.com.ar/tortas', summary: 'Rogel, chocotorta, lemon pie y marquesa para cumpleaños y reuniones.', price_text: 'Desde $28.000', image_url: null, highlights: ['Rinden 12 a 16 porciones', 'Reserva con 48 h', 'Retiro en ambos locales'], active: true, created_at: ts(ago(28)), updated_at: ts(ago(8)) },
      { ...base, id: 'cp3', client_id: 'c4', name: 'Pase libre Funcional + Musculación', url: 'https://fitbox.com.ar/pase-libre', summary: 'Acceso a las 3 sedes en Córdoba con grupos reducidos y seguimiento de coach.', price_text: '$42.000 / mes', image_url: null, highlights: ['Grupos de hasta 12 personas', 'Primera clase gratis', 'App de turnos'], active: true, created_at: ts(ago(20)), updated_at: ts(ago(5)) },
    ],
    client_audience: [
      { ...base, id: 'aud1', client_id: 'c1', product_id: null, name: 'Familias del barrio (fin de semana)', description: 'Vecinos de 30 a 55 años que buscan facturas recién salidas del horno para compartir.', pain_points: ['Llegar tarde y que no queden medialunas calientes', 'Facturas industriales con margarina'], desired_outcomes: ['Desayuno cálido de domingo sin colas largas', 'Reservar por WhatsApp y retirar rápido'], objections: ['«¿Tienen stock si voy a las 10:30?»', '«¿Aceptan Mercado Pago?»'], approved: true, created_at: ts(ago(25)), updated_at: ts(ago(10)) },
      { ...base, id: 'aud2', client_id: 'c1', product_id: 'cp2', name: 'Anfitriones de cumpleaños y eventos', description: 'Personas que necesitan una torta rendidora y confiable sin arriesgarse con desconocidos.', pain_points: ['Tortas lindas por fuera pero secas por dentro', 'Falta de claridad con porciones y horarios de retiro'], desired_outcomes: ['Quedar excelente con los invitados', 'Confirmar sabor, tamaño y precio en 2 mensajes'], objections: ['«¿Con cuántos días de anticipación tengo que pedir?»', '«¿Hacen envío en el barrio?»'], approved: true, created_at: ts(ago(22)), updated_at: ts(ago(7)) },
      { ...base, id: 'aud3', client_id: 'c4', product_id: 'cp3', name: 'Adultos que retoman el entrenamiento', description: 'Personas de 28 a 45 años que dejaron el gimnasio por falta de seguimiento.', pain_points: ['Sentirse perdidos en gimnasios masivos', 'Lesionarse por mala técnica'], desired_outcomes: ['Entrenar guiados en un grupo con buena energía', 'Sostener el hábito 3 veces por semana'], objections: ['«Hace años que no entreno, ¿me voy a quedar atrás?»', '«¿Tengo que pagar matrícula anual?»'], approved: true, created_at: ts(ago(18)), updated_at: ts(ago(4)) },
    ],
    content_idea: [
      {
        ...base, id: 'ci-idea-1', client_id: 'c1', product_id: 'cp1', audience_id: 'aud1', source_kind: 'product', source_url: null, angle: 'storytelling',
        title: 'Por qué las medialunas de manteca salen mejor a las 7 de la mañana',
        brief: 'Mostrar el oficio real del horno y cómo reservar por WhatsApp para el fin de semana.',
        outputs: {
          x_thread: { channel: 'x', format: 'post', title: 'El secreto del horno a las 7 AM (Hilo X)', copy: 'Hilo sobre el horneado artesanal.', tweets: ['1/ ¿Notaste la diferencia entre una medialuna recién salida del horno y una de hace 4 horas? Te contamos qué pasa a las 5 AM en Panadería López. 🧵', '2/ Usamos manteca 100 % real y fermentación lenta: eso hace que la miga quede aireada y con aroma de verdad.', '3/ El truco del domingo: nos escribís por WhatsApp a las 8:30 y la retirás calentita sin hacer fila. #PanaderíaLópez'] },
          carousel: { channel: 'instagram', format: 'carousel', title: 'Del amasado al horno en 4 pasos', copy: 'Así nacen las medialunas de manteca de cada mañana en Villa Urquiza. 🥐\n\n¿Sos equipo manteca o equipo grasa? Te leemos abajo.\n\n#PanaderíaLópez #VillaUrquiza', slides: [{ headline: '5:00 AM en Villa Urquiza', body: 'Mientras el barrio duerme, arranca el primer horneado.', visual_note: 'Foto real del maestro panadero enharinando la mesada.' }, { headline: 'Manteca de verdad', body: 'Sin margarinas ni atajos: la receta familiar de 40 años.', visual_note: 'Primer plano del hojaldrado antes del horno.' }, { headline: 'Pedilas por WhatsApp', body: 'Reservá tu docena y pasá a retirarlas calentitas.', visual_note: 'Caja abierta con medialunas brillosas + número de WhatsApp.' }] },
          image_post: { channel: 'instagram', format: 'post', title: 'Recién salidas del horno', copy: 'Volvieron a salir calentitas. 🥐 Pasá por el local o encargá tu docena por WhatsApp antes de que vuelen.\n\n#PanaderíaLópez #MedialunasDeManteca', visual_note: 'Primer plano con luz natural de la mañana, vapor suave y fondo de madera.' },
          text_post: { channel: 'linkedin', format: 'post', title: '40 años sosteniendo una receta familiar sin recortar calidad', copy: 'En un mercado donde todo se estandariza, sostener la manteca de primera calidad y el horneado diario en Villa Urquiza es nuestra mayor ventaja.\n\nLa confianza del barrio se construye todos los días a las 7 de la mañana.' },
          video_script: { channel: 'tiktok', format: 'reel', title: 'ASMR de medialunas recién salidas del horno', copy: 'El sonido que te despierta un domingo en Villa Urquiza. 🥐 #PanaderíaLópez', hook: 'Escuchá cómo suena una medialuna recién salida del horno a las 7 AM.', scenes: [{ beat: '0-3s', spoken: 'Escuchá esto antes de seguir scrolleando.', visual: 'Plano detalle abriendo una medialuna tibia, sonido ambiente.' }, { beat: '3-12s', spoken: 'Desde las 5 AM amasamos con la receta familiar de hace 40 años.', visual: 'Cortes rápidos de horno, pincelado con almíbar y bandeja.' }, { beat: '12-20s', spoken: 'Encargá tu docena por WhatsApp y retirala sin fila.', visual: 'Entrega de la bolsa en mostrador con sonrisa.' }] },
          blog_article: { channel: 'blog', format: 'article', title: 'Cómo reconocer una medialuna de manteca artesanal', meta_description: 'Claves para distinguir una medialuna artesanal hecha con manteca real en Villa Urquiza.', keywords: ['medialunas de manteca', 'panadería artesanal', 'Villa Urquiza'], copy: '# Cómo reconocer una medialuna de manteca artesanal\n\nEl aroma, el brillo del almíbar y la textura de la miga cuentan toda la historia.\n\n## Tres señales simples\n- Olor suave a manteca, nunca aceitoso.\n- Miga tierna que se desarma en capas.\n- Base dorada pareja.' },
          newsletter: { channel: 'email', format: 'newsletter', title: 'Newsletter fin de semana en López', subject: '🥐 Tu docena del domingo, sin fila', preview_text: 'Encargá tus medialunas de manteca por WhatsApp y retiralas calentitas.', copy: 'Hola,\n\nEste domingo arrancamos a hornear a las 5 AM como siempre. Si querés asegurarte tus medialunas calentitas, escribinos por WhatsApp y las dejamos listas con tu nombre.\n\n¡Te esperamos en el local!\nPanadería López' },
        },
        created_by: 'm5', created_at: ts(ago(2)), updated_at: ts(ago(2)),
      },
    ],
    creative_job: [],
    creative_asset: [
      { ...base, id: 'ca-asset-1', client_id: 'c1', kind: 'persona', name: 'Ana · Maestra panadera', description: 'Sonrisa natural, delantal de lino crudo con el logo bordado, manos enharinadas en acción.', storage_path: null, image_url: null, tags: ['equipo', 'artesanal', 'cercanía'], active: true, created_at: ts(ago(20)), updated_at: ts(ago(5)) },
      { ...base, id: 'ca-asset-2', client_id: 'c1', kind: 'place', name: 'Mostrador de Villa Urquiza (luz 8 AM)', description: 'Luz cálida de mañana entrando por la vidriera, bandejas de madera y horno de fondo.', storage_path: null, image_url: null, tags: ['local', 'mañana', 'madera'], active: true, created_at: ts(ago(18)), updated_at: ts(ago(5)) },
      { ...base, id: 'ca-asset-3', client_id: 'c1', kind: 'moodboard', name: 'Texturas de hojaldre y café', description: 'Primeros planos cálidos, vapor suave, paleta tostado y crema sin filtros artificiales.', storage_path: null, image_url: null, tags: ['producto', 'cálido', 'sin stock'], active: true, created_at: ts(ago(15)), updated_at: ts(ago(4)) },
      { ...base, id: 'ca-asset-4', client_id: 'c4', kind: 'persona', name: 'Lucas · Coach de funcional', description: 'Energía real corrigiendo postura en grupo chico, remera negra FitBox.', storage_path: null, image_url: null, tags: ['coach', 'acción', 'real'], active: true, created_at: ts(ago(14)), updated_at: ts(ago(3)) },
      { ...base, id: 'ca-asset-5', client_id: 'c4', kind: 'outfit', name: 'Indumentaria entrenamiento FitBox', description: 'Remera negra con detalle naranja, look deportivo urbano sin poses de catálogo.', storage_path: null, image_url: null, tags: ['outfit', 'naranja', 'urbano'], active: true, created_at: ts(ago(12)), updated_at: ts(ago(3)) },
    ],
    creative_pack: [
      {
        ...base, id: 'cpk-1', client_id: 'c1', product_id: 'cp1', audience_id: 'aud1', idea_id: 'ci-idea-1',
        kind: 'ad_pack', title: 'Campaña Fin de Semana · Medialunas por WhatsApp', funnel_stage: 'all',
        break_brand_aesthetic: true, aspect_ratio: '4:5', asset_ids: ['ca-asset-1', 'ca-asset-2'],
        items: [
          { stage: 'tofu', format_hint: 'Captura nativa / UGC', hook: '¿Llegás a las 10:30 y ya no quedan medialunas calientes?', primary_text: 'En Panadería López horneamos cada hora y podés reservar tu docena por WhatsApp antes de salir de casa.', headline: 'Reservá tu docena sin hacer fila', cta: 'Pedir por WhatsApp', visual_prompt: 'Foto real tomada con teléfono del mostrador con bandejas recién salidas + nota adhesiva amarilla arriba.', bg_hex: '#FEF08A', accent_hex: '#111111', image_url: null },
          { stage: 'mofu', format_hint: 'Carrusel comparativo', hook: 'Margarina industrial vs. manteca de primera calidad.', primary_text: '40 años sosteniendo la receta familiar en Villa Urquiza. El aroma te avisa desde la esquina.', headline: 'Manteca 100 % real todos los días', cta: 'Ver menú', visual_prompt: 'Placa dividida comparando textura del hojaldrado con luz natural de la mañana.', bg_hex: '#111111', accent_hex: '#FACC15', image_url: null },
          { stage: 'bofu', format_hint: 'Oferta directa', hook: '«¿Tienen stock para el domingo?» — Sí, si la dejás reservada.', primary_text: 'Docena de medialunas de manteca a $8.400. Escribinos por WhatsApp y la retirás calentita con tu nombre.', headline: 'Docena de manteca · $8.400', cta: 'Reservar ahora', visual_prompt: 'Caja abierta de medialunas brillosas con burbuja de WhatsApp y precio claro en alto contraste.', bg_hex: '#FFEDD5', accent_hex: '#EA580C', image_url: null },
        ],
        created_by: 'm5', created_at: ts(ago(1)), updated_at: ts(ago(1)),
      },
      {
        ...base, id: 'cpk-2', client_id: 'c1', product_id: 'cp1', audience_id: 'aud1', idea_id: 'ci-idea-1',
        kind: 'story_pack', title: 'Historias de domingo: del horno a tu mesa', funnel_stage: 'all',
        break_brand_aesthetic: false, aspect_ratio: '9:16', asset_ids: ['ca-asset-1', 'ca-asset-2'],
        items: [
          { index: 1, frame_role: 'Gancho', headline: '7:00 AM en Villa Urquiza', body: 'Acaba de salir la primera tanda de medialunas de manteca.', sticker: 'Encuesta: ¿Manteca o grasa?', cta: 'Tocá para seguir →', visual_prompt: 'Historia vertical 9:16 con luz cálida de la mañana sobre bandejas recién horneadas, aire limpio arriba y abajo.', style_note: 'Zonas seguras limpias', bg_hex: '#18181B', accent_hex: '#15803D', image_url: null },
          { index: 2, frame_role: 'Detrás de escena', headline: '40 años de receta familiar', body: 'Manteca 100 % real y almíbar tibio antes de abrir la persiana.', sticker: 'Slider de emoji: 🥐', cta: 'Mirá el detalle', visual_prompt: 'Primer plano vertical 9:16 de Ana pincelando medialunas con almíbar en el mostrador.', style_note: 'Foto natural a sangre', bg_hex: '#F4F4F5', accent_hex: '#18181B', image_url: null },
          { index: 3, frame_role: 'Cierre / CTA', headline: 'Retirala sin hacer fila', body: 'Docena $8.400 · Dejanos tu pedido y la guardamos con tu nombre.', sticker: 'Sticker de link: Pedir por WhatsApp', cta: 'Respondé «DOCENA»', visual_prompt: 'Caja abierta lista para llevar con margen inferior despejado para sticker de link.', style_note: 'CTA en tercio inferior', bg_hex: '#15803D', accent_hex: '#FFFFFF', image_url: null },
        ],
        created_by: 'm5', created_at: ts(ago(1)), updated_at: ts(ago(1)),
      },
    ],
    ad_reference: [
      {
        ...base, id: 'adref-1', client_id: null, industry: 'gastronomia', source: 'curated', source_url: 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=AR&q=panaderia',
        brand_name: 'Masa Madre Club', title: 'Nota adhesiva: «El secreto de las 7 AM»', format: 'image', funnel_stage: 'tofu', image_url: null, storage_path: null,
        ad_copy: '¿Te cansaste de comprar facturas frías a las 10 AM? Reservá tu caja por WhatsApp y retirala recién salida del horno.',
        analysis: { hook_type: 'Pregunta de dolor cotidiano', visual_structure: 'Primer plano crudo con teléfono + nota amarilla arriba', layout_pattern: 'Gancho superior + producto protagonista + CTA WhatsApp', persuasion_angle: 'Inmediatez y frescura verificable', color_contrast: 'Amarillo sobre foto oscura del horno', why_it_works: 'Parece una historia de un amigo, no un anuncio tradicional.', cta_pattern: 'Pedido directo por WhatsApp' },
        tags: ['ugc', 'whatsapp', 'nota adhesiva'], created_by: 'm5', created_at: ts(ago(12)), updated_at: ts(ago(12)),
      },
      {
        ...base, id: 'adref-2', client_id: null, industry: 'fitness', source: 'curated', source_url: 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=AR&q=gimnasio',
        brand_name: 'Pulse Training', title: 'Split 50/50: Gimnasio masivo vs. Grupo chico', format: 'image', funnel_stage: 'mofu', image_url: null, storage_path: null,
        ad_copy: 'En un gimnasio común te dan una rutina impresa y te olvidan. Acá entrenás con coach en grupos de 10. Probá una clase sin cargo.',
        analysis: { hook_type: 'Comparativa Us vs. Them', visual_structure: 'Pantalla dividida con check verde y cruz roja', layout_pattern: '2 columnas comparativas + botón de clase gratis abajo', persuasion_angle: 'Contraste directo contra la mala experiencia previa', color_contrast: 'Alto contraste negro/blanco con acento naranja', why_it_works: 'Valida la frustración del público y elimina el riesgo con prueba gratis.', cta_pattern: 'Primera clase sin cargo' },
        tags: ['comparativa', 'clase gratis', 'mofu'], created_by: 'm5', created_at: ts(ago(10)), updated_at: ts(ago(10)),
      },
      {
        ...base, id: 'adref-3', client_id: null, industry: 'salud', source: 'curated', source_url: 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=AR&q=implantes',
        brand_name: 'Smile Studio', title: 'Burbuja de objeción: «¿Duele el implante?»', format: 'image', funnel_stage: 'bofu', image_url: null, storage_path: null,
        ad_copy: '«¿Duele hacerse un implante?» Te explicamos en 3 pasos cómo es el procedimiento indoloro y cómo agendar tu evaluación inicial.',
        analysis: { hook_type: 'Objeción textual en burbuja de chat', visual_structure: 'Retrato real de profesional sonriendo + burbuja de pregunta', layout_pattern: 'Pregunta arriba + respuesta de 3 bullets + turno abajo', persuasion_angle: 'Autoridad empática que desactiva el miedo', color_contrast: 'Fondo claro clínico con burbuja oscura legible', why_it_works: 'Responde la principal traba de compra antes de pedir el turno.', cta_pattern: 'Agendar evaluación' },
        tags: ['objecion', 'autoridad', 'bofu'], created_by: 'm2', created_at: ts(ago(8)), updated_at: ts(ago(8)),
      },
      {
        ...base, id: 'adref-4', client_id: null, industry: 'turismo', source: 'curated', source_url: 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=UY&q=hostel',
        brand_name: 'Costa Sur Hostels', title: 'Carrusel POV: «48 h sin intermediarios»', format: 'carousel', funnel_stage: 'tofu', image_url: null, storage_path: null,
        ad_copy: 'Reservando directo ahorrás la comisión y sumás desayuno incluido frente al mar. Mirá cómo se vive un fin de semana acá.',
        analysis: { hook_type: 'Beneficio económico + experiencia aspiracional', visual_structure: 'Foto real al atardecer con texto limpio centrado', layout_pattern: 'Titular emocional + beneficio directo + enlace de reserva', persuasion_angle: 'Ahorro inteligente + pertenencia', color_contrast: 'Texto blanco con sombra suave sobre cielo cálido', why_it_works: 'Combina deseo de viaje con argumento racional de reserva directa.', cta_pattern: 'Ver fechas disponibles' },
        tags: ['reserva directa', 'carrusel', 'tofu'], created_by: 'm1', created_at: ts(ago(6)), updated_at: ts(ago(6)),
      },
      {
        ...base, id: 'adref-5', client_id: null, industry: 'ecommerce', source: 'curated', source_url: 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=AR&q=tienda',
        brand_name: 'Norte Objetos', title: 'Unboxing + 3 razones con flechas', format: 'image', funnel_stage: 'mofu', image_url: null, storage_path: null,
        ad_copy: 'Por qué más de 1.400 clientes eligieron este pack este mes: envío en 24 h, cambio sin cargo y cuotas sin interés.',
        analysis: { hook_type: 'Prueba social numérica + diagrama de producto', visual_structure: 'Producto en el centro con 3 flechas señalando atributos', layout_pattern: 'Producto + 3 callouts cortos + sello de garantía', persuasion_angle: 'Prueba social y claridad de oferta', color_contrast: 'Fondo neutro cálido con flechas y texto negro', why_it_works: 'Se entiende toda la propuesta de valor en un vistazo.', cta_pattern: 'Comprar con envío rápido' },
        tags: ['callouts', 'prueba social', 'ecommerce'], created_by: 'm5', created_at: ts(ago(4)), updated_at: ts(ago(4)),
      },
      {
        ...base, id: 'adref-6', client_id: null, industry: 'servicios', source: 'curated', source_url: 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=AR&q=estudio',
        brand_name: 'Estudio Claro', title: 'Checklist de 3 errores costosos', format: 'image', funnel_stage: 'tofu', image_url: null, storage_path: null,
        ad_copy: 'Si facturás más de US$ 3.000/mes, revisá estos 3 puntos antes del cierre trimestral para no pagar de más.',
        analysis: { hook_type: 'Filtro de audiencia + alerta práctica', visual_structure: 'Estilo documento limpio con 3 casillas resaltadas', layout_pattern: 'Titular filtrante + lista de 3 ítems + llamada a diagnóstico', persuasion_angle: 'Aversión a la pérdida + autoridad', color_contrast: 'Papel blanco, tinta negra y resaltador suave', why_it_works: 'Califica al lead desde la primera línea.', cta_pattern: 'Pedir diagnóstico' },
        tags: ['b2b', 'checklist', 'servicios'], created_by: 'm1', created_at: ts(ago(3)), updated_at: ts(ago(3)),
      },
    ],
    publish_job: [],
  };
}
