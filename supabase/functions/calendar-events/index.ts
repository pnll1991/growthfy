// Edge Function calendar-events: eventos del calendario de la persona (Google Calendar, Outlook…) para cargar horas desde Horas → Semana.
//
// POST { from: 'AAAA-MM-DD', to: 'AAAA-MM-DD' } con el JWT de la persona (verify_jwt activo). Hasta 42 días.
// Lee su dirección secreta iCal de public.member_calendar CON SU SESIÓN (RLS: solo la persona la ve), baja el ICS del lado del servidor
// y devuelve los eventos con hora del rango, en la zona horaria de la agencia:
//   200 { configured: false, events: [] }                      sin dirección cargada
//   200 { configured: true, events: [{ uid, title, date, start, end, minutes }] }
//   400 / 401 / 502 { error }                                  textos en español para mostrar tal cual
// La dirección nunca se devuelve ni se escribe en los logs. El parser es ./ics.js (puro, probado con Node: tests/ics.test.mjs).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
// @ts-ignore: módulo JS sin tipos
import { checkIcsUrl, eventsInRange } from './ics.js';

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Response | Promise<Response>): unknown };

const MAX_BYTES = 5 * 1024 * 1024, MAX_DAYS = 42, MAX_REDIRECTS = 3, TIMEOUT_MS = 10_000;
const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z'));

/** Baja el ICS validando cada salto (sin redirecciones a direcciones internas) y con tope de tamaño. */
async function download(url: string): Promise<string> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const ok = checkIcsUrl(current);
        if (ok.error) throw new Error('bad_url');
        const res = await fetch(ok.url, { redirect: 'manual', headers: { Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1', 'User-Agent': 'Growthfy-Calendar/1.0' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { current = new URL(res.headers.get('location')!, ok.url).toString(); continue; }
        if (!res.ok || !res.body) throw new Error('http_' + res.status);
        const reader = res.body.getReader(), chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_BYTES) { await reader.cancel(); throw new Error('too_big'); }
            chunks.push(value);
        }
        const all = new Uint8Array(size); let off = 0;
        for (const c of chunks) { all.set(c, off); off += c.byteLength; }
        const text = new TextDecoder().decode(all);
        if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('not_ics');
        return text;
    }
    throw new Error('redirects');
}

Deno.serve(async (req: Request) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
    const url = Deno.env.get('SUPABASE_URL'), anon = Deno.env.get('SUPABASE_ANON_KEY');
    if (!url || !anon) return json({ error: 'El servidor no está configurado.' }, 500);
    const auth = req.headers.get('Authorization') || '';
    if (!/^Bearer\s+\S+/.test(auth)) return json({ error: 'Tenés que iniciar sesión.' }, 401);

    let body: { from?: unknown; to?: unknown } = {};
    try { body = await req.json(); } catch { return json({ error: 'Falta el rango de fechas.' }, 400); }
    const { from, to } = body;
    if (!isDate(from) || !isDate(to) || (from as string) > (to as string)) return json({ error: 'El rango de fechas no es válido.' }, 400);
    if ((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 864e5 > MAX_DAYS) return json({ error: `El rango puede ser de hasta ${MAX_DAYS} días.` }, 400);

    // Todo con la sesión de la persona: la RLS decide qué ve.
    const db = createClient(url, anon, { global: { headers: { Authorization: auth } }, auth: { persistSession: false, autoRefreshToken: false } });
    const ctx = await db.rpc('current_context');
    if (ctx.error || !ctx.data?.member) return json({ error: 'Tenés que iniciar sesión.' }, 401);
    const tz = ctx.data.settings?.timezone || 'America/Argentina/Buenos_Aires';
    const row = await db.from('member_calendar').select('ics_url').eq('member_id', ctx.data.member.id).maybeSingle();
    if (row.error) return json({ error: 'No se pudo leer la configuración del calendario.' }, 500);
    if (!row.data?.ics_url) return json({ configured: false, events: [] });

    try {
        const text = await download(row.data.ics_url);
        return json({ configured: true, events: eventsInRange(text, { from, to, tz }) });
    } catch (e) {
        const code = e instanceof Error ? e.message : 'error';
        console.log(JSON.stringify({ at: new Date().toISOString(), event: 'calendar_fetch_failed', code }));   // sin la dirección
        const msg = code === 'too_big' ? 'El calendario es demasiado grande (más de 5 MB).'
            : code === 'not_ics' ? 'La dirección no devuelve un calendario iCal. Revisá que sea la «dirección secreta en formato iCal».'
            : code === 'bad_url' ? 'La dirección del calendario no es válida.'
            : 'No se pudo leer tu calendario. Revisá la dirección o probá de nuevo en un rato.';
        return json({ error: msg }, 502);
    }
});
