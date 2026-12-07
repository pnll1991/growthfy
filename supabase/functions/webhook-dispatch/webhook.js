// Lógica pura de la Edge Function webhook-dispatch (sin I/O, probada con Node: tests/webhook.test.mjs).
// Arma cada POST hacia «Growthfy Watch» (headers, URL absoluta del evento, firma HMAC opcional), clasifica la respuesta según la tabla de
// reintentos (docs/WEBHOOKS.md) y procesa un lote sin que un error corte a los demás. Qué se avisa y cuándo lo decide la base
// (20261207000100_webhooks.sql); acá llega cada fila ya reclamada por webhook_claim: { id, event_type, payload, attempts }.
//
// La sender key (WATCH_WEBHOOK_AUTH) va SOLO en el header Authorization del POST: nunca en un resultado, un error ni un log.
// Agentes de IA (20261214000100_ai_agents): un evento dirigido a un agente que tiene su propia rutina trae `dest: { agent_id, url, auth_enc }`;
// resolveDests descifra la key (CONNECTIONS_SECRET_KEY) y el POST va a esa rutina con esa key en lugar de a Growthfy Watch.

/** Link a una pantalla de la app: «#/tareas» o «#/tareas/<uuid>». Solo rutas internas: nada que venga de afuera arma una URL arbitraria. */
export function appLink(appUrl, path) {
  const base = String(appUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) return '';
  const p = /^#\/[a-z-]+(\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/.test(String(path || '')) ? path : '#/inicio';
  return `${base}/${p}`;
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

/** HMAC-SHA256(secret, "<t>.<body>") en hex (WebCrypto: igual en Deno y en Node). */
export async function sign(secret, t, body) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${body}`)));
}

/** El cuerpo que recibe el receptor: el payload de la base con `url` absoluta en lugar de `path`. */
export function eventBody(event, appUrl) {
  const { path, ...rest } = event?.payload || {};
  return { ...rest, url: appLink(appUrl, path) || null };
}

/** El valor del header aunque se haya guardado la línea entera («Authorization: Bearer …» → «Bearer …»). */
export const authValue = v => String(v ?? '').trim().replace(/^["']|["']$/g, '').replace(/^authorization\s*:\s*/i, '').trim();

/**
 * Arma el POST. `env`: { WATCH_WEBHOOK_URL, WATCH_WEBHOOK_AUTH, APP_URL, WATCH_WEBHOOK_HMAC_SECRET? }. `now` (ms) solo para las pruebas.
 * Authorization va tal cual lo da el panel de la rutina (sin agregarle «Bearer»).
 */
export async function buildRequest(event, env, now = Date.now()) {
  const body = JSON.stringify(eventBody(event, env.APP_URL));
  const dest = event?.dest?.url && event?.dest?.auth ? event.dest : null;   // la rutina del agente, si tiene
  const headers = {
    'Content-Type': 'application/json',
    Authorization: authValue(dest ? dest.auth : env.WATCH_WEBHOOK_AUTH),
    'X-Growthfy-Event': String(event?.event_type || event?.payload?.event_type || ''),
    'X-Growthfy-Event-Id': String(event?.id || event?.payload?.id || ''),
  };
  if (!dest?.url && !event?.dest?.url && env.WATCH_WEBHOOK_HMAC_SECRET) {
    const t = Math.floor(now / 1000);
    headers['X-Growthfy-Signature'] = `t=${t},v1=${await sign(env.WATCH_WEBHOOK_HMAC_SECRET, t, body)}`;
  }
  return { url: dest ? dest.url : env.WATCH_WEBHOOK_URL, method: 'POST', headers, body };
}

/**
 * Descifra la key de la rutina de cada evento dirigido a un agente. `decrypt(caja)` → texto. Si no se puede (clave cambiada, caja rota), el evento
 * queda con `dest.error` y no se manda a ningún lado (vuelve con backoff): nunca cae a Growthfy Watch con datos que eran para otro.
 */
export async function resolveDests(items, decrypt) {
  const out = [];
  for (const ev of Array.isArray(items) ? items : []) {
    if (!ev?.dest?.auth_enc) { out.push(ev); continue; }
    const { auth_enc, ...rest } = ev.dest;
    try { out.push({ ...ev, dest: { ...rest, auth: String(await decrypt(auth_enc)) } }); }
    catch { out.push({ ...ev, dest: { ...rest, error: 'No se pudo leer la key de la rutina del agente' } }); }
  }
  return out;
}

/** ¿Está todo lo necesario para enviar? Sin URL o sin la key no se reclama nada (los eventos esperan). */
export const configured = env => /^https?:\/\/\S+$/.test(String(env?.WATCH_WEBHOOK_URL || '')) && !!String(env?.WATCH_WEBHOOK_AUTH || '').trim();

/** Intentos máximos según la respuesta (igual que private.webhook_max_attempts). `status` null = sin respuesta (red o timeout). */
export function maxAttempts(status) {
  if (status == null || status === 0 || status === 408 || status === 429 || (status >= 500 && status <= 599)) return 20;
  if (status === 401 || status === 403) return 6;
  return 3;
}

/** delivered (2xx) · retry · dead, según la respuesta y el intento (1 = el primero). */
export function classify(status, attempts = 1) {
  if (status >= 200 && status <= 299) return 'delivered';
  return attempts >= maxAttempts(status) ? 'dead' : 'retry';
}

/** Backoff antes del próximo intento (minutos, sin el azar que suma la base): min(2^intentos, 60). */
export const backoffMinutes = attempts => Math.min(2 ** Math.max(1, attempts), 60);

/** Texto del error para guardar: genérico, sin el cuerpo de la respuesta ni la key. */
export function errorText(status, err) {
  if (status === 401 || status === 403) return `Autorización rechazada (${status})`;
  if (status == null) return err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'Sin respuesta del receptor (timeout)' : 'Sin respuesta del receptor (error de red)';
  return `HTTP ${status}`;
}

/** Borra cualquier aparición de los secretos en un texto (por si un error de la plataforma los repitiera). */
export function redact(text, secrets = []) {
  let s = String(text ?? '');
  for (const k of secrets) if (k && String(k).length >= 4) s = s.split(String(k)).join('[oculto]');
  return s;
}

/**
 * Procesa un lote reclamado. deps: { env, send(req) → { status }, mark(id, ok, statusCode, error) → estado final, now?() }.
 *   * Un error en un evento (o al marcarlo) nunca corta a los demás.
 *   * Si los 3 primeros envíos fallan por red, el receptor está caído: corta y marca el resto como sin respuesta (vuelven con backoff).
 * Devuelve { delivered, retried, dead, aborted, results: [{ id, event_type, status, outcome }] }: nunca la key ni headers.
 */
export async function processBatch(items, deps) {
  const out = { delivered: 0, retried: 0, dead: 0, aborted: false, results: [] };
  const list = Array.isArray(items) ? items : [];
  const secrets = [deps.env?.WATCH_WEBHOOK_AUTH, deps.env?.WATCH_WEBHOOK_HMAC_SECRET, ...list.map(ev => ev?.dest?.auth)];
  const hasGlobal = configured(deps.env);
  let tried = 0, netFails = 0;
  for (const ev of list) {
    let status = null, error = null;
    const toAgent = Boolean(ev?.dest?.error || (ev?.dest?.url && ev?.dest?.auth));
    if (ev?.dest?.error) {
      error = ev.dest.error;
    } else if (!toAgent && !hasGlobal) {
      error = 'Growthfy Watch no está configurado';
    } else if (out.aborted && !toAgent) {
      error = 'Sin respuesta del receptor (corrida cortada)';
    } else {
      if (!toAgent) tried++;   // la rutina de un agente caída no corta los envíos a Growthfy Watch
      try {
        const res = await deps.send(await buildRequest(ev, deps.env, deps.now?.()));
        status = Number(res?.status) || null;
        if (status == null && !toAgent) netFails++;
      } catch (e) {
        if (!toAgent) netFails++;
        error = errorText(null, e);
      }
      if (status != null) error = (status >= 200 && status <= 299) ? null : errorText(status);
      else error ||= errorText(null);
      if (!toAgent && tried === 3 && netFails === 3) out.aborted = true;
    }
    let outcome;
    try {
      const st = await deps.mark(ev.id, status != null && status >= 200 && status <= 299, status, redact(error, secrets));
      outcome = st === 'delivered' ? 'delivered' : st === 'dead' ? 'dead' : 'retry';
    } catch (e) {
      outcome = 'retry';   // no se pudo marcar: queda reclamado y vuelve cuando vence el bloqueo
      error = redact('No se pudo marcar: ' + (e?.message || 'error'), secrets);
    }
    if (outcome === 'delivered') out.delivered++; else if (outcome === 'dead') out.dead++; else out.retried++;
    out.results.push({ id: ev.id, event_type: ev.event_type, status, outcome });
  }
  return out;
}
