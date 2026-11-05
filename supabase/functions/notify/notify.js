// Lógica pura de la Edge Function notify (sin I/O, probada con Node: tests/notify.test.mjs).
// Arma los mensajes (email HTML/texto y plantillas de WhatsApp), decide si un envío se saltea (y por qué) y procesa un lote sin que un error
// corte a los demás. Las reglas de a quién y cuándo las aplica la base (notify_enqueue_due); acá llega cada fila ya reclamada por notify_claim:
//   { id, kind, channel, payload, attempts, member: { name, email, whatsapp_to, active }, agency: { name, logo_url, timezone, locale }, channel_enabled }
// Nunca se hardcodea la marca: el remitente y el encabezado llevan el nombre de la agencia.

export const KIND_LABELS = {
  timesheet_reminder: 'Recordatorio de horas', weekly_digest: 'Resumen semanal', client_reply: 'Respuestas del cliente',
  mention: 'Menciones', timesheet: 'Aprobación de horas', test: 'Prueba',
};
export const KINDS = ['timesheet_reminder', 'weekly_digest', 'client_reply', 'mention', 'timesheet'];

/**
 * Plantillas de WhatsApp (categoría «Utilidad», idioma es_AR). Los mensajes que inicia la empresa EXIGEN una plantilla aprobada por Meta:
 * el texto de cada una está en supabase/functions/README.md y tiene que coincidir con `body` (las variables son {{1}}, {{2}}…).
 */
export const WA_TEMPLATES = {
  timesheet_reminder: { name: 'growthfy_horas_recordatorio', body: 'Hola {{1}}, en {{2}} te faltan cargar {{3}} de {{4}}. Cargalas acá: {{5}}' },
  weekly_digest: { name: 'growthfy_resumen_semanal', body: 'Hola {{1}}, este es el resumen semanal de {{2}}: {{3}}. Mirá el detalle acá: {{4}}' },
  client_reply: { name: 'growthfy_respuesta_cliente', body: 'Hola {{1}}, {{2}}. Lo ves en {{3}}: {{4}}' },
  mention: { name: 'growthfy_mencion', body: 'Hola {{1}}, {{2}} te mencionó en {{3}}: «{{4}}». Respondé acá: {{5}}' },
  timesheet: { name: 'growthfy_horas_aprobacion', body: 'Hola {{1}}, {{2}}. Lo ves en {{3}}: {{4}}' },
  test: { name: 'growthfy_prueba', body: 'Hola {{1}}, esta es una prueba de los avisos de {{2}}. Si te llegó, WhatsApp está bien configurado.' },
};

// ---------------------------------------------------------------- formatos (STYLE-GUIDE §2)
const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sept', 'oct', 'nov', 'dic'];
const ymd = d => String(d || '').slice(0, 10).split('-').map(Number);
/** «2 – 8 nov», «28 oct – 3 nov». */
export function weekRange(from, to) {
  const [, m1, d1] = ymd(from), [, m2, d2] = ymd(to);
  if (!m1 || !m2) return '';
  return m1 === m2 ? `${d1} – ${d2} ${MONTHS[m2 - 1]}` : `${d1} ${MONTHS[m1 - 1]} – ${d2} ${MONTHS[m2 - 1]}`;
}
/** Minutos → «12,5 h». */
export function hoursText(min) {
  const h = Math.round(((Number(min) || 0) / 60) * 10) / 10;
  return String(h).replace('.', ',') + ' h';
}
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/** Variable de plantilla de WhatsApp: sin saltos de línea ni tabs, sin más de 3 espacios seguidos, hasta 1024 caracteres y nunca vacía. */
export function waParam(s, max = 1024) {
  const t = String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
  return (t.length > max ? t.slice(0, max - 1) + '…' : t) || '-';
}
/** Link a una pantalla de la app («#/horas»). Solo rutas internas: nada que venga de afuera arma una URL arbitraria. */
export function appLink(appUrl, path) {
  const base = String(appUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) return '';
  const p = /^#\/[a-z-]*$/.test(String(path || '')) ? path : '#/inicio';
  return `${base}/${p}`;
}
const firstName = n => String(n || '').trim().split(/\s+/)[0] || '';
const plural = (n, one, other) => `${n} ${n === 1 ? one : other}`;

// ---------------------------------------------------------------- contenido de cada aviso (asunto, párrafos, lista, botón)
const REPLY_VERB = {
  content_approved: (p) => `${p.who} aprobó «${p.title}»`,
  content_changes: (p) => `${p.who} pidió cambios en «${p.title}»`,
  content_comment: (p) => `${p.who} comentó «${p.title}»`,
  proposal_accepted: (p) => `${p.who} aceptó la propuesta ${p.title}`,
  proposal_rejected: (p) => `${p.who} rechazó la propuesta ${p.title}`,
  proposal_changes: (p) => `${p.who} pidió cambios en la propuesta ${p.title}`,
  strategy_approved: (p) => `${p.who} aprobó la estrategia`,
  strategy_comment: (p) => `${p.who} comentó la estrategia`,
};
const SECTIONS = [
  { key: 'billing', title: 'Facturación', rules: ['invoice_overdue', 'period_unbilled'] },
  { key: 'burn', title: 'Consumo de horas', rules: ['burn_over', 'burn_warn', 'budget_over'] },
  { key: 'contracts', title: 'Contratos por vencer', rules: ['contract_ending'] },
];
/** Secciones del resumen semanal: [{ title, lines: [{ text, detail, severity }] }] (sin secciones vacías). */
export function digestSections(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const out = SECTIONS.map(s => ({ title: s.title, lines: items.filter(i => s.rules.includes(i.rule)).map(i => ({ text: i.title, detail: i.detail || '', severity: i.severity })) }));
  const risk = Array.isArray(payload?.clients_at_risk) ? payload.clients_at_risk : [];
  out.push({ title: 'Clientes en riesgo', lines: risk.map(c => ({ text: c.name, detail: 'Marcado «En riesgo» en su ficha', severity: 'warning' })) });
  return out.filter(s => s.lines.length);
}
/** Resumen en una línea: «2 facturas vencidas, 1 proyecto que se pasó y 1 cliente en riesgo». */
export function digestSummary(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [], n = r => items.filter(i => r.includes(i.rule)).length;
  const parts = [];
  const inv = n(['invoice_overdue']), unb = n(['period_unbilled']), over = n(['burn_over', 'budget_over']), warn = n(['burn_warn']), ctr = n(['contract_ending']);
  const risk = (payload?.clients_at_risk || []).length;
  if (inv) parts.push(plural(inv, 'factura vencida', 'facturas vencidas'));
  if (unb) parts.push(plural(unb, 'mes sin facturar', 'meses sin facturar'));
  if (over) parts.push(plural(over, 'proyecto que se pasó', 'proyectos que se pasaron'));
  if (warn) parts.push(plural(warn, 'proyecto que consume rápido', 'proyectos que consumen rápido'));
  if (ctr) parts.push(plural(ctr, 'contrato por vencer', 'contratos por vencer'));
  if (risk) parts.push(plural(risk, 'cliente en riesgo', 'clientes en riesgo'));
  if (!parts.length) return 'nada pendiente';
  return parts.length === 1 ? parts[0] : parts.slice(0, -1).join(', ') + ' y ' + parts[parts.length - 1];
}
const TIMESHEET_TEXT = {
  submitted: p => `${p.who || 'Alguien del equipo'} envió sus horas de ${weekRange(p.week_from, p.week_to)} para aprobar`,
  approved: p => `${p.who || 'Te'} aprobó tus horas de ${weekRange(p.week_from, p.week_to)}`,
  returned: p => `${p.who || 'Te'} devolvió tus horas de ${weekRange(p.week_from, p.week_to)} para corregir`,
};

/**
 * Lo que dice un aviso, independiente del canal: { subject, intro, paragraphs[], sections[], cta, path, line } (`line` = la frase de WhatsApp).
 * ctx: { agency, name } (nombre de la agencia y de la persona).
 */
export function compose(kind, payload = {}, ctx = {}) {
  const agency = ctx.agency || 'tu agencia', name = firstName(ctx.name || payload.name), p = payload || {};
  const hi = name ? `Hola ${name}:` : 'Hola:';
  switch (kind) {
    case 'timesheet_reminder': {
      const range = weekRange(p.week_from, p.week_to), missing = hoursText(p.missing), when = p.closing ? 'la semana pasada' : 'esta semana';
      return { subject: `Te faltan ${missing} de ${when} en ${agency}`, intro: hi,
        paragraphs: [`${when[0].toUpperCase() + when.slice(1)} (${range}) cargaste ${hoursText(p.logged)} de las ${hoursText(p.expected)} esperadas: te faltan ${missing}.`,
          'Cargarlas a tiempo es lo que permite saber cuánto consume y cuánto rinde cada proyecto.'],
        sections: [], cta: 'Cargar horas', path: p.path || '#/horas', line: `${missing} de ${when} (${range})` };
    }
    case 'weekly_digest': {
      const sections = digestSections(p), summary = digestSummary(p);
      return { subject: `Resumen semanal de ${agency}: ${summary}`, intro: hi,
        paragraphs: [p.scope === 'mine' ? 'Esto es lo que necesita atención en los clientes y proyectos que tenés a cargo:' : 'Esto es lo que necesita atención esta semana:'],
        sections, cta: 'Abrir Inicio', path: p.path || '#/inicio', line: summary };
    }
    case 'client_reply': {
      const verb = (REPLY_VERB[p.event] || (x => `${x.who} respondió «${x.title}»`))({ who: p.who || 'El cliente', title: p.title || '' });
      const sentence = verb + (p.client && !verb.includes(p.client) && p.who !== p.client ? ` (${p.client})` : '');
      return { subject: sentence, intro: hi, paragraphs: [sentence + '.', ...(p.comment ? [`«${p.comment}»`] : [])],
        sections: [], cta: 'Ver en la app', path: p.path || '#/inicio', line: sentence };
    }
    case 'mention':
      return { subject: `${p.who || 'Alguien'} te mencionó en «${p.where || 'un comentario'}»`, intro: hi,
        paragraphs: [`${p.who || 'Alguien'} te mencionó en «${p.where || 'un comentario'}»:`, ...(p.comment ? [`«${p.comment}»`] : [])],
        sections: [], cta: 'Responder', path: p.path || '#/tareas', line: p.comment || '' };
    case 'timesheet': {
      const t = (TIMESHEET_TEXT[p.event] || (x => `Hay novedades en las horas de ${weekRange(x.week_from, x.week_to)}`))(p);
      return { subject: t, intro: hi, paragraphs: [t + '.', ...(p.comment ? [`«${p.comment}»`] : [])], sections: [], cta: 'Ver horas', path: p.path || '#/horas', line: t };
    }
    case 'test':
      return { subject: `Prueba de avisos de ${agency}`, intro: hi,
        paragraphs: [`Esta es una prueba de los avisos de ${agency}. Si la estás leyendo, los avisos por email te llegan bien.`],
        sections: [], cta: 'Abrir la app', path: p.path || '#/inicio', line: '' };
    default:
      return { subject: `Aviso de ${agency}`, intro: hi, paragraphs: [], sections: [], cta: 'Abrir la app', path: '#/inicio', line: '' };
  }
}

// ---------------------------------------------------------------- email
const SEV_COLOR = { critical: '#b91c1c', warning: '#b45309', info: '#1d4ed8' };
/** Email: { subject, html, text }. HTML simple y sobrio (tablas e inline styles para que se vea bien en cualquier cliente). */
export function buildEmail(item, ctx = {}) {
  const agency = item?.agency?.name || 'tu agencia';
  const c = compose(item?.kind, item?.payload, { agency, name: item?.member?.name });
  const href = appLink(ctx.appUrl, c.path);
  const logo = /^https:\/\/\S+$/.test(item?.agency?.logo_url || '') ? item.agency.logo_url : '';
  const head = logo
    ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(agency)}" height="32" style="height:32px;max-width:200px;display:block">`
    : `<strong style="font-size:16px;color:#111827">${escapeHtml(agency)}</strong>`;
  const paras = c.paragraphs.map(t => `<p style="margin:0 0 12px">${escapeHtml(t)}</p>`).join('');
  const secs = c.sections.map(s => `<h3 style="margin:20px 0 8px;font-size:14px;color:#111827">${escapeHtml(s.title)}</h3>`
    + `<ul style="margin:0;padding:0 0 0 18px">${s.lines.map(l => `<li style="margin:0 0 6px"><span style="color:${SEV_COLOR[l.severity] || '#374151'}">${escapeHtml(l.text)}</span>`
      + (l.detail ? `<br><span style="color:#6b7280;font-size:13px">${escapeHtml(l.detail)}</span>` : '') + '</li>').join('')}</ul>`).join('');
  const btn = href ? `<p style="margin:24px 0 0"><a href="${escapeHtml(href)}" style="background:#111827;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:6px;display:inline-block;font-weight:600">${escapeHtml(c.cta)}</a></p>` : '';
  const foot = item?.kind === 'test'
    ? `Este aviso lo pediste vos desde Notificaciones.`
    : `Te llega porque tenés activado «${KIND_LABELS[item?.kind] || 'este aviso'}». Lo cambiás en la app: menú de tu usuario → Notificaciones.`;
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(c.subject)}</title></head>`
    + `<body style="margin:0;padding:0;background:#f3f4f6"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 12px"><tr><td align="center">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px">`
    + `<tr><td style="padding:20px 24px;border-bottom:1px solid #e5e7eb">${head}</td></tr>`
    + `<tr><td style="padding:24px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#374151">`
    + `<p style="margin:0 0 12px">${escapeHtml(c.intro)}</p>${paras}${secs}${btn}</td></tr>`
    + `<tr><td style="padding:16px 24px;border-top:1px solid #e5e7eb;font-family:Helvetica,Arial,sans-serif;font-size:12px;color:#6b7280">${escapeHtml(foot)}</td></tr>`
    + `</table></td></tr></table></body></html>`;
  const text = [c.intro, '', ...c.paragraphs,
    ...c.sections.flatMap(s => ['', s.title, ...s.lines.map(l => `- ${l.text}${l.detail ? ` (${l.detail})` : ''}`)]),
    ...(href ? ['', `${c.cta}: ${href}`] : []), '', foot].join('\n');
  return { subject: c.subject, html, text };
}
/** Remitente con el nombre de la agencia: NOTIFY_FROM puede ser «avisos@dominio» o «Nombre <avisos@dominio>» (en ese caso se respeta). */
export function fromAddress(notifyFrom, agency) {
  const f = String(notifyFrom || '').trim();
  if (!f || /</.test(f)) return f;
  const name = String(agency || '').replace(/["<>\r\n]/g, '').trim();
  return name ? `"${name}" <${f}>` : f;
}

// ---------------------------------------------------------------- WhatsApp
/** Mensaje de plantilla: { template, language, params } (params en el orden {{1}}, {{2}}…). */
export function buildWhatsApp(item, ctx = {}) {
  const agency = item?.agency?.name || 'tu agencia', p = item?.payload || {}, name = firstName(item?.member?.name) || 'equipo';
  const c = compose(item?.kind, p, { agency, name: item?.member?.name });
  const href = appLink(ctx.appUrl, c.path) || '-';
  const t = WA_TEMPLATES[item?.kind] || WA_TEMPLATES.test;
  const params = {
    timesheet_reminder: () => [name, agency, hoursText(p.missing), p.closing ? `la semana pasada (${weekRange(p.week_from, p.week_to)})` : `esta semana (${weekRange(p.week_from, p.week_to)})`, href],
    weekly_digest: () => [name, agency, c.line, href],
    client_reply: () => [name, c.line, agency, href],
    mention: () => [name, p.who || 'Alguien', p.where || 'un comentario', p.comment || '', href],
    timesheet: () => [name, c.line, agency, href],
    test: () => [name, agency],
  }[item?.kind] || (() => [name, agency]);
  return { template: t.name, language: ctx.language || 'es_AR', params: params().map(x => waParam(x)) };
}
/** Cuerpo de la llamada a la Cloud API de Meta (POST /{phone_number_id}/messages). */
export function whatsappRequest(to, msg) {
  return {
    messaging_product: 'whatsapp', to: String(to || '').replace(/^\+/, ''), type: 'template',
    template: { name: msg.template, language: { code: msg.language }, components: msg.params.length ? [{ type: 'body', parameters: msg.params.map(text => ({ type: 'text', text })) }] : [] },
  };
}

// ---------------------------------------------------------------- decidir y procesar
/** null si se puede enviar; si no, el motivo (queda en last_error con status skipped). env: las variables de entorno de la función. */
export function skipReason(item, env = {}) {
  if (!item?.member?.active) return 'La persona está inactiva o con la invitación pendiente.';
  if (!item.channel_enabled) return item.channel === 'whatsapp' ? 'La agencia apagó los avisos por WhatsApp.' : 'La agencia apagó los avisos por email.';
  if (item.channel === 'email') {
    if (!env.RESEND_API_KEY) return 'Falta configurar RESEND_API_KEY.';
    if (!env.NOTIFY_FROM) return 'Falta configurar NOTIFY_FROM.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item.member.email || '')) return 'La persona no tiene un email válido.';
    return null;
  }
  if (item.channel === 'whatsapp') {
    if (!env.WHATSAPP_TOKEN) return 'Falta configurar WHATSAPP_TOKEN.';
    if (!env.WHATSAPP_PHONE_NUMBER_ID) return 'Falta configurar WHATSAPP_PHONE_NUMBER_ID.';
    if (!item.member.whatsapp_to) return 'La persona no tiene WhatsApp con consentimiento.';
    return null;
  }
  return 'Canal desconocido.';
}

/**
 * Procesa un lote ya reclamado. Nunca lanza: cada envío se marca por separado (sent / skipped / failed) y un error no corta a los demás.
 * deps: { env, appUrl, sendEmail({ from, to, subject, html, text, idempotencyKey }) → { id }, sendWhatsApp({ to, body }) → { id },
 *         mark(id, status, error, providerId) }
 * Devuelve { sent, skipped, failed, results: [{ id, status, error? }] }.
 */
export async function processBatch(items, deps) {
  const out = { sent: 0, skipped: 0, failed: 0, results: [] };
  for (const item of items || []) {
    let status, error = null, providerId = null;
    try {
      const why = skipReason(item, deps.env || {});
      if (why) { status = 'skipped'; error = why; }
      else if (item.channel === 'email') {
        const m = buildEmail(item, { appUrl: deps.appUrl });
        const r = await deps.sendEmail({ from: fromAddress(deps.env.NOTIFY_FROM, item.agency?.name), to: item.member.email, subject: m.subject, html: m.html, text: m.text, idempotencyKey: item.id });
        status = 'sent'; providerId = r?.id || null;
      } else {
        const m = buildWhatsApp(item, { appUrl: deps.appUrl, language: deps.env.WHATSAPP_LANG });
        const r = await deps.sendWhatsApp({ to: item.member.whatsapp_to, body: whatsappRequest(item.member.whatsapp_to, m) });
        status = 'sent'; providerId = r?.id || null;
      }
    } catch (e) { status = 'failed'; error = String(e?.message || e).slice(0, 500); }
    let final = status;
    try { final = (await deps.mark(item.id, status, error, providerId)) || status; }
    catch (e) { error = (error ? error + ' · ' : '') + 'no se pudo marcar: ' + String(e?.message || e); }
    out[status] += 1;
    out.results.push({ id: item.id, status: final, ...(error ? { error } : {}) });
  }
  return out;
}
