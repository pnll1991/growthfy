// node --test tests/  — Reportes: la demo arma la misma forma que agency_reports(p_from, p_to) (docs/DATA-MODEL.md → «Reportes»).
// js/modules/reports.js importa core.js, que lee window/location al cargar: se simulan antes del import (modo demo, sin Supabase).
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '' };
const R = await import('../js/modules/reports.js');
const X = await import('../js/data/text.js');
const { demoDb, demoToday } = await import('../js/demo/db.js');
const A = await import('../js/data/agency.js');

const today = demoToday(), cur = A.periodOf(today);
const opts = { today, base: demoDb.settings.currency, currency: demoDb.settings.report_currency };
const { from, to } = R.rangeFor('12m', today);
const rep = R.buildAgencyReports(demoDb, from, to, opts);
const keys = o => Object.keys(o).sort();
const isInt = v => Number.isInteger(v);
const isPct = v => v === null || (typeof v === 'number' && Number.isFinite(v));

const MONTH_KEYS = ['period', 'missing_rates', 'revenue_cents', 'cost_cents', 'margin_cents', 'margin_pct', 'mrr_cents', 'mrr_new_cents', 'mrr_expansion_cents', 'mrr_contraction_cents',
  'mrr_churned_cents', 'clients_start', 'clients_lost', 'churn_pct', 'logged_minutes', 'billable_minutes', 'realization_pct',
  'in_progress', 'revenue_to_date_cents', 'margin_to_date_cents', 'margin_to_date_pct'];
const CLIENT_KEYS = ['client_id', 'name', 'status', 'started_on', 'months_active', 'revenue_cents', 'margin_cents', 'revenue_to_date_cents', 'margin_to_date_cents', 'margin_pct', 'ltv_cents', 'avg_mrr_cents', 'overservice_minutes'];
// realized_cents: campo extra (pedido en el reporte para docs/DATA-MODEL.md) con el ingreso atribuido a cada persona.
const MEMBER_KEYS = ['member_id', 'name', 'logged_minutes', 'billable_minutes', 'cost_cents', 'billable_value_cents', 'realized_cents'];
// Mensual y puntual separados: open_cents, weighted_cents y won_cents ya no existen.
const PIPE_KEYS = ['open_count', 'open_monthly_cents', 'open_one_off_cents', 'weighted_monthly_cents', 'weighted_one_off_cents', 'won_count', 'won_monthly_cents', 'won_one_off_cents',
  'lost_count', 'win_rate_pct', 'avg_days_to_close'];

test('rangos: 6 y 12 meses, año en curso y personalizado', () => {
  assert.deepEqual(R.rangeFor('6m', today), { from: A.addMonths(cur, -5), to: cur });
  assert.deepEqual(R.rangeFor('12m', today), { from: A.addMonths(cur, -11), to: cur });
  assert.deepEqual(R.rangeFor('ytd', today), { from: cur.slice(0, 4) + '-01-01', to: cur });
  assert.deepEqual(R.rangeFor('custom', '2026-11-03', { from: '2026-09', to: '2026-03' }), { from: '2026-03-01', to: '2026-09-01' });
  assert.deepEqual(R.rangeFor('custom', '2026-11-03', { from: '2026-10', to: '2027-04' }), { from: '2026-10-01', to: '2026-11-01' }, 'no pasa del mes actual');
  const long = R.rangeFor('custom', '2026-11-03', { from: '2020-01', to: '2026-11' });
  assert.equal(A.monthsBetween(long.from, long.to) + 1, R.MAX_RANGE_MONTHS);
});

test('forma exacta de agency_reports', () => {
  assert.deepEqual(keys(rep), ['clients', 'currency', 'members', 'missing_fx', 'months', 'pipeline']);
  assert.equal(rep.currency, 'USD');
  assert.equal(typeof rep.missing_fx, 'boolean');
  assert.equal(rep.missing_fx, false, 'la demo tiene todas las cotizaciones');
  assert.equal(rep.months.length, 12);
  assert.deepEqual(rep.months.map(m => m.period), A.periodsBetween(from, to));
  for (const m of rep.months) {
    assert.deepEqual(keys(m), [...MONTH_KEYS].sort());
    for (const k of MONTH_KEYS.filter(k => k.endsWith('_cents') || k.endsWith('_minutes') || k.startsWith('clients_'))) assert.ok(isInt(m[k]), `${m.period} ${k} entero: ${m[k]}`);
    for (const k of ['mrr_new_cents', 'mrr_expansion_cents', 'mrr_contraction_cents', 'mrr_churned_cents']) assert.ok(m[k] >= 0, `${k} positivo`);
    for (const k of ['margin_pct', 'churn_pct', 'realization_pct', 'margin_to_date_pct']) assert.ok(isPct(m[k]), k);
    assert.equal(typeof m.in_progress, 'boolean');
    assert.equal(m.margin_cents, m.revenue_cents - m.cost_cents);
    assert.ok(m.billable_minutes <= m.logged_minutes);
  }
  assert.ok(rep.clients.length > 0);
  for (const c of rep.clients) {
    assert.deepEqual(keys(c), [...CLIENT_KEYS].sort());
    for (const k of ['months_active', 'revenue_cents', 'margin_cents', 'ltv_cents', 'avg_mrr_cents', 'overservice_minutes']) assert.ok(isInt(c[k]), `${c.name} ${k}`);
    assert.ok(isPct(c.margin_pct));
  }
  for (const m of rep.members) { assert.deepEqual(keys(m), [...MEMBER_KEYS].sort()); for (const k of MEMBER_KEYS.slice(2)) assert.ok(isInt(m[k]), `${m.name} ${k}`); }
  assert.deepEqual(keys(rep.pipeline), [...PIPE_KEYS].sort());
});

test('mes en curso: ingreso y margen «a la fecha» (A.profitabilityToDate); los cerrados no cambian', () => {
  const live = rep.months.filter(m => m.in_progress);
  assert.deepEqual(live.map(m => m.period), [cur], 'solo el mes actual está en curso');
  for (const m of rep.months.filter(m => !m.in_progress)) {
    assert.equal(m.revenue_to_date_cents, m.revenue_cents); assert.equal(m.margin_to_date_cents, m.margin_cents); assert.equal(m.margin_to_date_pct, m.margin_pct);
  }
  const m = live[0];
  assert.ok(m.revenue_to_date_cents < m.revenue_cents, 'el fee fijo se prorratea por los días transcurridos');
  assert.equal(m.margin_to_date_cents, m.revenue_to_date_cents - m.cost_cents);
  assert.equal(m.margin_cents, m.revenue_cents - m.cost_cents, 'revenue/margin siguen siendo el mes completo');
  assert.ok(m.margin_to_date_pct < m.margin_pct, 'a la fecha el margen % es menor que el del mes entero (el costo ya está, el fee no)');
});

test('Σ movimientos de MRR = MRR(m) − MRR(m−1), mes a mes (exacto: los dos lados convierten con la cotización del cierre de cada mes)', () => {
  const ctx = { rates: demoDb.fx_rate, base: opts.base, fees: demoDb.project_fee, today };
  const internal = new Set(demoDb.clients.filter(c => c.is_internal).map(c => c.id));
  const projects = demoDb.projects.filter(p => !internal.has(p.client_id));
  let prev = A.mrr(projects, A.addMonths(from, -1), 'USD', ctx).mrr;
  let sawMovement = false;
  for (const m of rep.months) {
    const net = m.mrr_new_cents + m.mrr_expansion_cents - m.mrr_contraction_cents - m.mrr_churned_cents;
    assert.equal(m.mrr_cents - prev, net, `${m.period}: ${m.mrr_cents} − ${prev} ≠ ${net}`);
    if (net) sawMovement = true;
    prev = m.mrr_cents;
  }
  assert.ok(sawMovement, 'la demo tiene altas, ajustes y bajas');
  // Moda Urbana (ARS, cancelado) se fue: hay un mes con churned > 0 y, por la suba del dólar, contracción de retainers en ARS
  assert.ok(rep.months.some(m => m.mrr_churned_cents > 0), 'churned');
  assert.ok(rep.months.some(m => m.mrr_contraction_cents > 0), 'contracción por tipo de cambio');
  assert.ok(rep.months.some(m => m.mrr_new_cents > 0), 'nuevo (TechNova)');
});

test('sin clientes internos; los pausados siguen retainerCounts (pasado sí, mes actual no)', () => {
  assert.ok(!rep.clients.some(c => c.client_id === 'c0'));
  const data = { ...demoDb, projects: demoDb.projects.map(p => (p.id === 'p4' ? { ...p, status: 'paused' } : p)) };
  const r2 = R.buildAgencyReports(data, from, to, opts);
  const last = r2.months.at(-1), prevM = r2.months.at(-2), base = rep.months.at(-1);
  assert.ok(last.mrr_cents < base.mrr_cents, 'el pausado no cuenta este mes');
  assert.equal(prevM.mrr_cents, rep.months.at(-2).mrr_cents, 'pero sí en los meses anteriores');
  assert.ok(last.mrr_churned_cents >= 150000, 'pausar se ve como churned');
});

test('clientes: LTV histórico, meses activos, MRR promedio y sobreservicio', () => {
  const c8 = rep.clients.find(c => c.client_id === 'c8');
  assert.ok(c8, 'Moda Urbana aparece (se fue dentro del rango)');
  assert.equal(c8.status, 'churned');
  assert.equal(c8.months_active, A.monthsBetween(A.periodOf(c8.started_on), A.periodOf(demoDb.clients.find(c => c.id === 'c8').churned_on)) + 1);
  const c4 = rep.clients.find(c => c.client_id === 'c4');
  assert.ok(c4.overservice_minutes > 0, 'FitBox se pasa de horas');
  assert.ok(rep.clients.every(c => c.avg_mrr_cents >= 0));
  // LTV no depende del rango elegido
  const short = R.buildAgencyReports(demoDb, cur, cur, opts);
  const c1a = rep.clients.find(c => c.client_id === 'c1'), c1b = short.clients.find(c => c.client_id === 'c1');
  assert.equal(c1a.ltv_cents, c1b.ltv_cents);
  assert.ok(c1b.revenue_cents < c1a.revenue_cents);
});

test('equipo y realización', () => {
  const m6 = rep.members.find(m => m.member_id === 'm6');
  assert.ok(m6 && m6.billable_minutes === 0, 'administración: solo horas internas');
  assert.ok(rep.members.every(m => m.billable_minutes <= m.logged_minutes));
  const realized = A.sum(rep.members, m => m.realized_cents), revenue = A.sum(rep.months, m => m.revenue_cents);
  assert.ok(realized <= revenue + rep.members.length && realized > revenue * 0.5, `ingreso repartido ${realized} de ${revenue}`);
  const past = rep.months.at(-2);
  assert.ok(past.realization_pct > 0);
});

test('pipeline y comercial por mes, motivo y origen', () => {
  const p = rep.pipeline;
  assert.ok(p.open_count >= 6 && p.weighted_monthly_cents <= p.open_monthly_cents && p.weighted_one_off_cents <= p.open_one_off_cents);
  assert.ok(p.open_monthly_cents > 0 && p.open_one_off_cents > 0, 'mensual y puntual por separado, nunca sumados');
  for (const k of ['open_cents', 'weighted_cents', 'won_cents']) assert.equal(k in p, false, k + ' ya no existe');
  assert.equal(p.won_count, 2); assert.equal(p.lost_count, 2);
  assert.equal(p.win_rate_pct, 50);
  const dd = R.dealBreakdowns(demoDb.deal, from, to, 'USD', { rates: demoDb.fx_rate, base: 'ARS', today });
  assert.equal(A.sum(dd.months, m => m.won_count), 2);
  assert.equal(A.sum(dd.months, m => m.lost_count), 2);
  assert.deepEqual(dd.reasons.map(r => r.reason).sort(), ['precio', 'sin respuesta']);
  assert.ok(dd.months.every(m => 'won_monthly_cents' in m && 'won_one_off_cents' in m && !('won_cents' in m)));
  assert.equal(A.sum(dd.months, m => m.won_monthly_cents), p.won_monthly_cents, 'misma cifra que el resumen');
  // los cerrados cuentan aunque estén archivados
  const arch = [{ id: 'a', stage: 'won', won_at: today + 'T10:00:00Z', created_at: today + 'T09:00:00Z', archived_at: today + 'T11:00:00Z', value_cents: 100, currency: 'USD', value_kind: 'one_off', source: 'web' }];
  const ps = A.pipelineStats(arch, 'USD', { from, to: A.periodEnd(to), today });
  assert.equal(ps.won_count, 1); assert.equal(ps.won_one_off_cents, 100); assert.equal(ps.won_monthly_cents, 0);
  assert.ok(dd.sources.length >= 4 && dd.sources.every(s => s.count >= s.won_count + s.lost_count));
  assert.equal(R.lostReasonKey('competencia: eligieron a X'), 'competencia');
  assert.equal(R.lostReasonKey('Sin respuesta'), 'sin respuesta');
  assert.equal(R.lostReasonKey('cualquier cosa'), 'otro');
});

test('KPIs: derivados por fila, totales convertidos y series', () => {
  const snaps = demoDb.kpi_snapshot.filter(k => k.client_id === 'c2');
  const kr = R.kpiReport(snaps, { currency: 'ARS', rates: demoDb.fx_rate, base: 'ARS' });
  assert.equal(kr.periods.length, 6);
  assert.deepEqual(kr.channels, ['meta', 'google']);
  const p = kr.periods[0];
  assert.ok(p.period > kr.periods[1].period, 'más reciente primero');
  assert.equal(p.total.spend_cents, A.sum(p.rows, r => r.spend_cents));
  assert.equal(p.total.cpl_cents, p.total.spend_cents / p.total.leads);
  assert.equal(p.rows[0].ctr_pct, (p.rows[0].clicks / p.rows[0].impressions) * 100);
  assert.equal(kr.series.length, 6); assert.ok(kr.series[0].period < kr.series[5].period);
  const only = R.kpiReport(snaps, { currency: 'ARS', channel: 'google' });
  assert.ok(only.periods.every(x => x.rows.every(r => r.channel === 'google')));
  // moneda distinta: se convierte con la cotización del cierre del mes
  const usd = [{ client_id: 'x', period: '2026-05-01', channel: 'meta', currency: 'USD', spend_cents: 10000, clicks: 10, impressions: null, leads: null, conversions: null, revenue_cents: null }];
  const conv = R.kpiReport(usd, { currency: 'ARS', rates: [{ currency: 'USD', on_date: '2026-05-01', rate: 1000 }], base: 'ARS' });
  assert.equal(conv.total.spend_cents, 10000000); assert.equal(conv.periods[0].rows[0].cpc_cents, 1000, 'la fila queda en su moneda');
  const miss = R.kpiReport(usd, { currency: 'ARS', rates: [], base: 'ARS' });
  assert.equal(miss.missing_fx, true); assert.equal(miss.total.spend_cents, null);
});

test('formulario de KPIs: dinero con A.toCents, conteos enteros, no negativos', () => {
  const base = { client_id: 'c1', month: '2026-10', channel: 'meta', currency: 'ARS', spend: '1.250,50', impressions: '120.000', clicks: '3400', leads: '', conversions: '12', revenue: '', notes: ' ok ' };
  const { row } = R.parseKpiDraft(base);
  assert.deepEqual(row, { client_id: 'c1', period: '2026-10-01', channel: 'meta', currency: 'ARS', spend_cents: 125050, revenue_cents: null, impressions: 120000, clicks: 3400,
    sessions: null, leads: null, conversions: 12, notes: 'ok' });
  assert.equal(R.kpiRowError(row), null);
  assert.match(R.parseKpiDraft({ ...base, spend: '-5' }).error, /negativa/);
  assert.match(R.parseKpiDraft({ ...base, clicks: '3,5' }).error, /entero/);
  assert.match(R.parseKpiDraft({ ...base, leads: '-1' }).error, /entero/);
  // más clics que impresiones / más conversiones que clics: error en el campo
  const over = R.parseKpiDraft({ ...base, impressions: '10', clicks: '50' });
  assert.match(over.error, /más clics/); assert.equal(over.field, 'clicks');
  assert.deepEqual(Object.keys(R.kpiDraftErrors({ ...base, impressions: '10', clicks: '50', conversions: '60' })), ['clicks', 'conversions']);
  assert.deepEqual(R.kpiDraftErrors({ ...base, impressions: '', clicks: '50' }), {}, 'sin impresiones cargadas no hay con qué comparar');
  assert.equal(R.parseKpiDraft({ ...base, spend: '-5' }).field, 'spend');
  assert.match(R.parseKpiDraft({ ...base, month: '' }).error, /mes/);
  assert.match(R.parseKpiDraft({ ...base, channel: 'myspace' }).error, /canal/);
  assert.match(R.parseKpiDraft({ ...base, spend: '', impressions: '', clicks: '', conversions: '' }).error, /al menos un dato/);
  assert.equal(R.parseCount('12.500'), 12500); assert.ok(Number.isNaN(R.parseCount('1e3')));
  assert.match(R.kpiRowError({ ...row, clicks: 1.5 }), /enteros/);
});

test('KPIs con sesiones (canal «Sitio web»): formulario, columnas, totales y CSV', () => {
  assert.ok(R.KPI_CHANNELS.includes('web'), 'el canal web se puede elegir');
  const empty = { client_id: 'c1', month: '2026-10', channel: 'web', currency: 'ARS', spend: '', impressions: '', clicks: '', sessions: '', leads: '', conversions: '', revenue: '', notes: '' };
  assert.match(R.parseKpiDraft(empty).error, /al menos un dato.*sesiones/);
  const { row } = R.parseKpiDraft({ ...empty, sessions: '12.500' });
  assert.equal(row.sessions, 12500, 'alcanza con las sesiones'); assert.equal(row.spend_cents, null); assert.equal(R.kpiRowError(row), null);
  assert.equal(R.parseKpiDraft({ ...empty, sessions: '0' }).row.sessions, 0);
  for (const bad of ['-3', '1,5', 'mil']) { const p = R.parseKpiDraft({ ...empty, sessions: bad }); assert.match(p.error, /sesiones.*entero/); assert.equal(p.field, 'sessions'); }
  assert.equal(R.parseKpiDraft({ ...empty, sessions: '80', conversions: '5', revenue: '1.000' }).row.conversions, 5, 'conversiones sin clics: no hay con qué comparar');
  assert.match(R.kpiRowError({ ...row, sessions: -1 }), /enteros/); assert.match(R.kpiRowError({ ...row, sessions: 1.5 }), /enteros/);

  const ga4 = { id: 'k-web', client_id: 'x', period: '2026-09-01', channel: 'web', currency: 'ARS', spend_cents: null, impressions: null, clicks: null, leads: null, sessions: 8000, conversions: 40,
    revenue_cents: 900000, notes: null, source: 'ga4', synced_at: '2026-10-02T09:30:00Z' };
  const meta = { id: 'k-meta', client_id: 'x', period: '2026-09-01', channel: 'meta', currency: 'ARS', spend_cents: 100000, impressions: 5000, clicks: 100, leads: 10, conversions: 2, revenue_cents: 300000, notes: 'promo' };
  const kr = R.kpiReport([ga4, meta], { currency: 'ARS' });
  assert.deepEqual(kr.channels, ['meta', 'web']);
  assert.deepEqual(kr.periods[0].rows.map(r => r.channel), ['meta', 'web'], 'en el orden de LABELS.kpiChannel');
  assert.equal(kr.total.sessions, 8000); assert.equal(kr.periods[0].total.sessions, 8000); assert.equal(kr.series[0].sessions, 8000);
  assert.equal(kr.total.conversions, 2, 'las conversiones del sitio no se suman a las de los canales'); assert.equal(kr.total.roas, 3, 'ni sus ventas: el ROAS es el de los canales');
  const web = kr.periods[0].rows[1];
  assert.equal(web.sessions, 8000); assert.equal(web.source, 'ga4', 'la fila conserva su origen');
  assert.deepEqual([web.ctr_pct, web.cpc_cents, web.cpl_cents, web.cpa_cents, web.roas], [null, null, null, null, null], 'sin inversión no hay derivados');

  // columnas: las vacías se ocultan; sin sesiones todo queda como antes
  const all = { impressions: true, clicks: true, ctr: true, cpc: true, sessions: true, leads: true, cpl: true, conversions: true, cpa: true, revenue: true, roas: true };
  assert.deepEqual(R.kpiColumns(kr.periods[0].rows), all);
  assert.deepEqual(R.kpiColumns(R.kpiReport([meta], { currency: 'ARS' }).periods[0].rows), { ...all, sessions: false });
  assert.deepEqual(R.kpiColumns(R.kpiReport([ga4], { currency: 'ARS' }).periods[0].rows),
    { impressions: false, clicks: false, ctr: false, cpc: false, sessions: true, leads: false, cpl: false, conversions: true, cpa: false, revenue: true, roas: false });
  assert.equal(R.kpiColumns(demoDb.kpi_snapshot.map(k => ({ ...k, ...A.kpiDerived(k) }))).sessions, false, 'la demo de siempre no tiene sesiones');

  // total del mes: solo lo que tiene dato
  const f = { money: c => '$' + c / 100, num: v => String(v), roas: v => v + '×' };
  assert.equal(R.kpiTotalText(kr.periods[0].total, f), '$1000 invertidos\u00a0· 8000 sesiones\u00a0· 10 leads\u00a0· 2 conversiones\u00a0· ROAS 3×');
  assert.equal(R.kpiTotalText(R.kpiReport([meta], { currency: 'ARS' }).total, f), '$1000 invertidos\u00a0· 10 leads\u00a0· 2 conversiones\u00a0· ROAS 3×', 'sin sesiones, el texto de siempre');
  assert.equal(R.kpiTotalText(R.kpiReport([ga4], { currency: 'ARS' }).total, f), '8000 sesiones\u00a0· 40 conversiones');

  const csv = R.kpiCsv(kr.periods[0].rows, { channelLabel: c => ({ meta: 'Meta Ads', web: 'Sitio web' })[c] });
  assert.deepEqual(csv.header, ['Mes', 'Canal', 'Moneda', 'Inversión', 'Impresiones', 'Clics', 'Sesiones', 'Leads', 'Conversiones', 'Ventas atribuidas', 'CTR %', 'CPC', 'CPL', 'CPA', 'ROAS', 'Nota']);
  assert.deepEqual(csv.rows[0], ['2026-09', 'Meta Ads', 'ARS', '1000,00', 5000, 100, '', 10, 2, '3000,00', '2', '10,00', '100,00', '500,00', '3', 'promo']);
  assert.deepEqual(csv.rows[1], ['2026-09', 'Sitio web', 'ARS', '', '', '', 8000, '', 40, '9000,00', '', '', '', '', '', '']);
  assert.ok(csv.rows.every(r => r.length === csv.header.length));
});

test('origen de los KPIs: insignia de las filas sincronizadas y columnas que faltan en la base', () => {
  assert.deepEqual(R.kpiOrigin({ source: 'ga4', synced_at: '2026-10-02T09:30:00Z' }), { source: 'ga4', label: 'Google Analytics', synced_at: '2026-10-02T09:30:00Z' });
  assert.deepEqual(R.kpiOrigin({ source: 'search_console' }), { source: 'search_console', label: 'Search Console', synced_at: null });
  for (const k of [{ source: 'manual', synced_at: null }, {}, { source: 'otro' }, null, undefined]) assert.equal(R.kpiOrigin(k), null);
  assert.ok(demoDb.kpi_snapshot.every(k => R.kpiOrigin(k) === null), 'las filas de la demo son manuales: sin insignia');
  assert.ok(R.isMissingColumn({ code: '42703' })); assert.ok(R.isMissingColumn({ code: 'PGRST204' }));
  for (const e of [{ code: '23505' }, { code: 'PGRST205' }, {}, null]) assert.ok(!R.isMissingColumn(e));
});

test('CSV con punto y coma y BOM; orden con null al final', () => {
  const csv = X.toCsv(['a', 'b'], [['x;y', '1,5'], [null, 'z"q']]);
  assert.ok(csv.startsWith('﻿a;b\r\n'));
  assert.ok(csv.includes('"x;y";1,5'));
  assert.ok(csv.includes(';"z""q"'));
  assert.equal(R.csvMoney(123456), '1234,56'); assert.equal(R.csvMoney(-5), '-0,05'); assert.equal(R.csvHours(90), '1,5');
  assert.deepEqual(R.sortBy([{ v: 2 }, { v: null }, { v: 5 }], 'v', -1).map(x => x.v), [5, 2, null]);
  assert.deepEqual(R.sortBy([{ v: 'b' }, { v: 'a' }], 'v', 1).map(x => x.v), ['a', 'b']);
});

test('sin el módulo Horas: no se ofrece «Equipo» y el CSV de clientes no lleva sobreservicio', () => {
  const all = { fin: true, sales: true, kpi: true };
  assert.deepEqual(R.reportTabIds(all), ['revenue', 'clients', 'team', 'sales', 'kpis']);
  assert.deepEqual(R.reportTabIds({ ...all, hours: false }), ['revenue', 'clients', 'sales', 'kpis']);
  assert.deepEqual(R.reportTabIds({ kpi: true, hours: false }), ['kpis']);
  assert.deepEqual(R.reportTabIds({ fin: true }), ['revenue', 'clients', 'team']);
  assert.deepEqual(R.reportTabIds(), []);

  const rows = [{ name: 'Acme', status: 'active', started_on: '2026-01-05', months_active: 11, revenue_cents: 123456, margin_cents: 100000, margin_pct: 81, ltv_cents: 900000, avg_mrr_cents: 50000, overservice_minutes: 90 }];
  const on = R.clientsCsv(rows, 'USD', { statusLabel: s => s.toUpperCase() });
  assert.equal(on.header.at(-1), 'Sobreservicio (h)'); assert.equal(on.header.length, 10);
  assert.deepEqual(on.rows[0], ['Acme', 'ACTIVE', '2026-01-05', 11, '1234,56', '1000,00', '81', '9000,00', '500,00', '1,5']);
  const off = R.clientsCsv(rows, 'USD', { hours: false });
  assert.equal(off.header.length, 9); assert.ok(!off.header.some(h => /sobreservicio|hora/i.test(h)));
  assert.equal(off.rows[0].length, 9); assert.equal(off.rows[0].at(-1), '500,00');
  assert.deepEqual(R.clientsCsv(null, 'USD', { hours: false }).rows, []);
});

test('totales que mezclan canales: del sitio (GA4) solo suman las sesiones', async () => {
  const { forTotal } = await import('../js/modules/reports.js');
  const A2 = await import('../js/data/agency.js');
  const meta = { channel: 'meta', spend_cents: 100000, conversions: 10, revenue_cents: 300000 }, web = { channel: 'web', sessions: 5000, conversions: 80, revenue_cents: 900000 };
  const mixed = A2.kpiSum(forTotal([meta, web]));
  assert.deepEqual([mixed.sessions, mixed.conversions, mixed.revenue_cents], [5000, 10, 300000]);
  assert.equal(A2.kpiDerived(mixed).roas, 3, 'el ROAS sale de las ventas atribuidas a los canales, no de las de todo el sitio');
  const only = A2.kpiSum(forTotal([web]));
  assert.deepEqual([only.sessions, only.conversions, only.revenue_cents], [5000, 80, 900000], 'si solo hay datos del sitio, se muestran');
  assert.equal(forTotal([meta])[0], meta);
});
