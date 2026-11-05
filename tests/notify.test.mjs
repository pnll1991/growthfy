// Notificaciones fuera de la app: catálogo y reglas (js/data/notify.js) y armado / envío de mensajes (supabase/functions/notify/notify.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as N from '../js/data/notify.js';
import * as F from '../supabase/functions/notify/notify.js';

const MIGRATION = readFileSync(new URL('../supabase/migrations/20261116000100_notifications.sql', import.meta.url), 'utf8');
const README = readFileSync(new URL('../supabase/functions/README.md', import.meta.url), 'utf8');

test('los tipos de aviso son los mismos en la base, la app y la función', () => {
  const sql = MIGRATION.match(/notify_kinds\(\) RETURNS text\[\][\s\S]*?ARRAY\[([^\]]+)\]/)[1].match(/'([a-z_]+)'/g).map(s => s.slice(1, -1));
  assert.deepEqual(N.KIND_KEYS, sql);
  assert.deepEqual(F.KINDS, sql);
  for (const k of [...sql, 'test']) {
    assert.ok(F.KIND_LABELS[k], 'falta el texto de ' + k);
    assert.ok(F.WA_TEMPLATES[k], 'falta la plantilla de WhatsApp de ' + k);
  }
});

test('cada plantilla de WhatsApp está documentada con el mismo texto y la cantidad justa de variables', () => {
  for (const [kind, t] of Object.entries(F.WA_TEMPLATES)) {
    assert.ok(README.includes('`' + t.name + '`'), 'falta documentar ' + t.name);
    assert.ok(README.includes(t.body), 'el texto de ' + t.name + ' no coincide con el README');
    const vars = [...new Set(t.body.match(/\{\{\d+\}\}/g))].length;
    const item = { kind, channel: 'whatsapp', payload: { missing: 60, week_from: '2026-11-09', week_to: '2026-11-13' }, member: { name: 'Ana Pérez' }, agency: { name: 'Norte' } };
    assert.equal(F.buildWhatsApp(item, { appUrl: 'https://app.test' }).params.length, vars, 'variables de ' + t.name);
  }
});

test('recordatorio de horas: misma regla que Inicio y la semana anterior los lunes', () => {
  // viernes 13/11: 5 días hábiles, capacidad 40 h
  assert.deepEqual(N.timesheetGap(2400, 2400, '2026-11-13'), { from: '2026-11-09', to: '2026-11-13', closing: false, expected: 2400, logged: 2400, missing: 0, remind: false });
  assert.equal(N.timesheetGap(2400, 2380, '2026-11-13').remind, false, '20 minutos no es «te faltan»');
  assert.equal(N.timesheetGap(2400, 2360, '2026-11-13').remind, true);
  // miércoles: 3 días
  assert.equal(N.timesheetGap(2400, 0, '2026-11-11').expected, 1440);
  // lunes: la semana anterior completa
  const mon = N.timesheetGap(1800, 600, '2026-11-16');
  assert.deepEqual([mon.from, mon.to, mon.closing, mon.expected, mon.missing], ['2026-11-09', '2026-11-15', true, 1800, 1200]);
  assert.equal(N.remindable({ active: true, auth_user_id: 'u', weekly_capacity_minutes: 2400 }, ['horas:own']), true);
  assert.equal(N.remindable({ active: true, auth_user_id: null, weekly_capacity_minutes: 2400 }, ['horas:own']), false, 'invitación pendiente');
  assert.equal(N.remindable({ active: false, auth_user_id: 'u', weekly_capacity_minutes: 2400 }, ['horas:own']), false, 'inactiva');
  assert.equal(N.remindable({ active: true, auth_user_id: 'u', weekly_capacity_minutes: 2400 }, []), false, 'sin permiso de horas');
  assert.equal(N.digestAudience(['finanzas:view'], false), true);
  assert.equal(N.digestAudience(['clientes:view'], true), true);
  assert.equal(N.digestAudience(['clientes:view'], false), false);
});

test('cuándo: ventana de 2 horas en la hora local y próximo envío', () => {
  const fri = N.localParts('2026-11-13T19:30:00Z', 'America/Argentina/Buenos_Aires');
  assert.deepEqual(fri, { date: '2026-11-13', time: '16:30', dow: 5 });
  assert.equal(N.isSlotDue({ dow: 5, time: '16:00' }, fri), true);
  assert.equal(N.isSlotDue({ dow: 5, time: '17:00' }, fri), false, 'todavía no');
  assert.equal(N.isSlotDue({ dow: 5, time: '14:00' }, fri), false, 'pasaron más de 2 horas');
  assert.equal(N.isSlotDue({ dow: 1, time: '16:00' }, fri), false, 'otro día');
  assert.deepEqual(N.nextSlot(N.DEFAULT_SLOTS, { date: '2026-11-12', time: '10:00', dow: 4 }), { dow: 5, time: '16:00', days: 1 });
  assert.deepEqual(N.nextSlot(N.DEFAULT_SLOTS, fri), { dow: 1, time: '09:00', days: 3 });
  assert.equal(N.slotText({ dow: 1, time: '09:00', days: 3 }), 'el lunes a las 9:00');
  assert.equal(N.slotText({ dow: 5, time: '16:00', days: 1 }), 'mañana a las 16:00');
  assert.equal(N.slotsText(N.DEFAULT_SLOTS), 'viernes 16:00 y lunes 9:00');
});

test('preferencias y configuración: validación y valores por defecto', () => {
  assert.deepEqual(N.prefWithDefaults(null).email_kinds, N.KIND_KEYS);
  assert.deepEqual(N.prefWithDefaults(null).whatsapp_kinds, []);
  assert.equal(N.normalizeWhatsapp('+54 9 11 2233-4455'), '+5491122334455');
  assert.equal(N.normalizeWhatsapp('0054 9 11 2233 4455'), '+5491122334455');
  assert.equal(N.normalizeWhatsapp('12'), '');
  assert.match(N.prefErrors({ whatsapp_number: '12' }).whatsapp_number, /código de país/);
  assert.match(N.prefErrors({ whatsapp_opt_in: true }).whatsapp_number, /escribí tu número/);
  assert.match(N.prefErrors({ whatsapp_kinds: ['mention'], whatsapp_number: '+5491122334455' }).whatsapp_opt_in, /aceptás/);
  assert.deepEqual(N.prefErrors({ whatsapp_kinds: ['mention'], whatsapp_number: '+5491122334455', whatsapp_opt_in: true }), {});
  assert.deepEqual(N.settingsErrors(N.settingsWithDefaults(null)), {});
  assert.match(N.settingsErrors({ ...N.settingsWithDefaults(null), reminder_slots: [{ dow: 5, time: '25:00' }] }).slots, /día y una hora/);
  assert.match(N.settingsErrors({ ...N.settingsWithDefaults(null), reminder_slots: [{ dow: 5, time: '16:00' }, { dow: 5, time: '16:00' }] }).slots, /dos recordatorios/);
  assert.deepEqual(N.channelsFor('mention', null, null), ['email']);
  assert.deepEqual(N.channelsFor('mention', { whatsapp_enabled: true }, { whatsapp_kinds: ['mention'], whatsapp_number: '+5491122334455', whatsapp_opt_in: true }), ['email', 'whatsapp']);
  assert.deepEqual(N.channelsFor('mention', { whatsapp_enabled: true }, { whatsapp_kinds: ['mention'], whatsapp_number: '+5491122334455', whatsapp_opt_in: false }), ['email'], 'sin opt-in no hay WhatsApp');
  assert.deepEqual(N.channelsFor('test', { email_enabled: false }, { email_kinds: [] }), [], 'la prueba respeta los canales de la agencia');
});

const base = { member: { name: 'Ana Pérez', email: 'ana@norte.test', active: true, whatsapp_to: '+5491155556666' }, agency: { name: 'Agencia Norte', logo_url: null }, channel_enabled: true };

test('email del recordatorio de horas: asunto, texto, link y marca de la agencia', () => {
  const m = F.buildEmail({ ...base, id: 'o1', kind: 'timesheet_reminder', channel: 'email',
    payload: { week_from: '2026-11-09', week_to: '2026-11-13', expected: 2400, logged: 1650, missing: 750, closing: false, path: '#/horas' } }, { appUrl: 'https://app.test/' });
  assert.equal(m.subject, 'Te faltan 12,5 h de esta semana en Agencia Norte');
  assert.match(m.text, /^Hola Ana:/);
  assert.match(m.text, /Esta semana \(9 – 13 nov\) cargaste 27,5 h de las 40 h esperadas: te faltan 12,5 h\./);
  assert.match(m.text, /Cargar horas: https:\/\/app\.test\/#\/horas/);
  assert.match(m.html, /<strong[^>]*>Agencia Norte<\/strong>/);
  assert.doesNotMatch(m.html + m.text, /growthfy/i, 'nunca la marca del producto');
  const mon = F.buildEmail({ ...base, kind: 'timesheet_reminder', channel: 'email', payload: { week_from: '2026-10-26', week_to: '2026-11-01', expected: 2400, logged: 0, missing: 2400, closing: true } }, {});
  assert.equal(mon.subject, 'Te faltan 40 h de la semana pasada en Agencia Norte');
  assert.match(mon.text, /La semana pasada \(26 oct – 1 nov\)/);
  assert.doesNotMatch(mon.text, /https?:/, 'sin APP_URL no hay link');
});

test('email: escapa lo que viene de los datos y solo enlaza pantallas internas', () => {
  const m = F.buildEmail({ ...base, kind: 'client_reply', channel: 'email', agency: { name: 'A <b>&</b>', logo_url: 'https://cdn.test/logo.png' },
    payload: { event: 'content_changes', who: '<script>x</script>', client: 'Cliente Uno', title: 'Reel', comment: 'Otro "color"', path: 'javascript:alert(1)' } }, { appUrl: 'https://app.test' });
  assert.doesNotMatch(m.html, /<script>/);
  assert.match(m.html, /&lt;script&gt;/);
  assert.match(m.html, /<img src="https:\/\/cdn\.test\/logo\.png" alt="A &lt;b&gt;&amp;&lt;\/b&gt;"/);
  assert.match(m.html, /href="https:\/\/app\.test\/#\/inicio"/, 'una ruta rara cae en Inicio');
  assert.equal(F.appLink('ftp://x', '#/horas'), '');
});

test('respuestas del cliente: una frase por evento', () => {
  const s = (event, extra = {}) => F.compose('client_reply', { event, who: 'Laura', client: 'Cliente Uno', title: 'Reel de noviembre', ...extra }).subject;
  assert.equal(s('content_approved'), 'Laura aprobó «Reel de noviembre» (Cliente Uno)');
  assert.equal(s('content_changes'), 'Laura pidió cambios en «Reel de noviembre» (Cliente Uno)');
  assert.equal(s('proposal_accepted', { who: 'Lucía', client: 'Acme', title: '#3 Performance' }), 'Lucía aceptó la propuesta #3 Performance (Acme)');
  assert.equal(s('proposal_changes', { who: 'Acme', client: 'Acme', title: '#3 Performance' }), 'Acme pidió cambios en la propuesta #3 Performance');
  assert.equal(s('strategy_approved'), 'Laura aprobó la estrategia (Cliente Uno)');
  assert.equal(s('strategy_comment'), 'Laura comentó la estrategia (Cliente Uno)');
});

test('resumen semanal: secciones y una línea para WhatsApp', () => {
  const payload = { scope: 'mine', items: [
    { rule: 'invoice_overdue', severity: 'warning', title: 'Factura 12 de Cliente Uno vencida hace 5 días', detail: 'Saldo 1.000,00 ARS' },
    { rule: 'burn_over', severity: 'critical', title: '«Retainer Uno» superó las horas del mes', detail: '' },
    { rule: 'burn_warn', severity: 'warning', title: '«Otro» consume horas más rápido de lo previsto', detail: '' },
  ], clients_at_risk: [{ id: 'c1', name: 'Cliente Uno' }] };
  assert.deepEqual(F.digestSections(payload).map(s => s.title + ':' + s.lines.length), ['Facturación:1', 'Consumo de horas:2', 'Clientes en riesgo:1']);
  assert.equal(F.digestSummary(payload), '1 factura vencida, 1 proyecto que se pasó, 1 proyecto que consume rápido y 1 cliente en riesgo');
  const m = F.buildEmail({ ...base, kind: 'weekly_digest', channel: 'email', payload }, { appUrl: 'https://app.test' });
  assert.match(m.subject, /^Resumen semanal de Agencia Norte: 1 factura vencida/);
  assert.match(m.text, /clientes y proyectos que tenés a cargo/);
  assert.match(m.text, /Clientes en riesgo\n- Cliente Uno/);
  const w = F.buildWhatsApp({ ...base, kind: 'weekly_digest', channel: 'whatsapp', payload }, { appUrl: 'https://app.test' });
  assert.deepEqual(w, { template: 'growthfy_resumen_semanal', language: 'es_AR', params: ['Ana', 'Agencia Norte', F.digestSummary(payload), 'https://app.test/#/inicio'] });
});

test('WhatsApp: variables limpias y cuerpo de la Cloud API', () => {
  assert.equal(F.waParam('hola\n\nmundo\t     y'), 'hola mundo   y');
  assert.equal(F.waParam(''), '-');
  assert.equal(F.waParam('x'.repeat(2000)).length, 1024);
  const msg = F.buildWhatsApp({ ...base, kind: 'mention', channel: 'whatsapp', payload: { who: 'Caro', where: 'Diseñar landing', comment: 'Mirá esto\n@Ana', path: '#/tareas' } }, { appUrl: 'https://app.test' });
  assert.deepEqual(F.whatsappRequest('+5491155556666', msg), {
    messaging_product: 'whatsapp', to: '5491155556666', type: 'template',
    template: { name: 'growthfy_mencion', language: { code: 'es_AR' }, components: [{ type: 'body', parameters: ['Ana', 'Caro', 'Diseñar landing', 'Mirá esto @Ana', 'https://app.test/#/tareas'].map(text => ({ type: 'text', text })) }] },
  });
  assert.equal(F.fromAddress('avisos@mail.test', 'Agencia "Norte"'), '"Agencia Norte" <avisos@mail.test>');
  assert.equal(F.fromAddress('Otra <avisos@mail.test>', 'Norte'), 'Otra <avisos@mail.test>');
});

test('se saltea con el motivo cuando falta una clave, un dato o el canal', () => {
  const env = { RESEND_API_KEY: 'k', NOTIFY_FROM: 'a@b.co', WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1' };
  assert.equal(F.skipReason({ ...base, channel: 'email' }, env), null);
  assert.equal(F.skipReason({ ...base, channel: 'email' }, { ...env, RESEND_API_KEY: '' }), 'Falta configurar RESEND_API_KEY.');
  assert.equal(F.skipReason({ ...base, channel: 'whatsapp' }, { ...env, WHATSAPP_TOKEN: '' }), 'Falta configurar WHATSAPP_TOKEN.');
  assert.equal(F.skipReason({ ...base, channel: 'whatsapp', member: { ...base.member, whatsapp_to: null } }, env), 'La persona no tiene WhatsApp con consentimiento.');
  assert.equal(F.skipReason({ ...base, channel: 'email', channel_enabled: false }, env), 'La agencia apagó los avisos por email.');
  assert.match(F.skipReason({ ...base, channel: 'email', member: { ...base.member, active: false } }, env), /inactiva/);
});

test('un lote nunca se corta: envía, saltea y marca fallas una por una', async () => {
  const marks = [], sent = [];
  const items = [
    { ...base, id: 'a', kind: 'test', channel: 'email', payload: {} },
    { ...base, id: 'b', kind: 'test', channel: 'whatsapp', payload: {} },
    { ...base, id: 'c', kind: 'mention', channel: 'email', payload: { who: 'Caro' }, member: { ...base.member, email: 'boom@x.co' } },
    { ...base, id: 'd', kind: 'mention', channel: 'email', payload: {} },
  ];
  const r = await F.processBatch(items, {
    env: { RESEND_API_KEY: 'k', NOTIFY_FROM: 'avisos@x.co' }, appUrl: 'https://app.test',
    sendEmail: async m => { if (m.to === 'boom@x.co') throw new Error('Resend 500: caído'); sent.push(m); return { id: 're_' + m.idempotencyKey }; },
    sendWhatsApp: async () => { throw new Error('no debería llamarse'); },
    mark: async (id, status, error, provider) => { marks.push([id, status, error, provider]); if (id === 'd') throw new Error('red'); return status === 'failed' ? 'queued' : status; },
  });
  assert.deepEqual([r.sent, r.skipped, r.failed], [2, 1, 1]);
  assert.deepEqual(marks.map(m => m.slice(0, 2)), [['a', 'sent'], ['b', 'skipped'], ['c', 'failed'], ['d', 'sent']]);
  assert.equal(marks[1][2], 'Falta configurar WHATSAPP_TOKEN.');
  assert.equal(marks[2][2], 'Resend 500: caído');
  assert.equal(marks[0][3], 're_a');
  assert.equal(sent[0].from, '"Agencia Norte" <avisos@x.co>');
  assert.equal(r.results.find(x => x.id === 'c').status, 'queued', 'devuelve el estado final (se reintenta)');
  assert.match(r.results.find(x => x.id === 'd').error, /no se pudo marcar/);
});
