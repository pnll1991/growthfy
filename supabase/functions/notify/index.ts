// Edge Function notify: manda los avisos de Growthfy por email (Resend) y WhatsApp (Cloud API de Meta, con plantillas aprobadas).
// La lógica (armar mensajes, decidir si se saltea, procesar un lote sin cortarse) vive en notify.js, probada con Node. Acá solo hay I/O.
//
// Dos maneras de llamarla (ver supabase/functions/README.md):
//   * pg_cron cada 15 minutos, con `Authorization: Bearer <NOTIFY_SECRET>`: encola lo programado (notify_enqueue_due), reclama lotes y envía.
//   * La app («Enviar prueba»), con el JWT de la persona y { "test": true }: encola la prueba con send_test_notification (como esa persona)
//     y envía solo esas filas. Responde { sent, skipped, failed, results }.
// Secretos: RESEND_API_KEY, NOTIFY_FROM, WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, NOTIFY_SECRET, APP_URL (opcionales: WHATSAPP_LANG, WHATSAPP_API_VERSION).
// Si falta una clave, cada envío de ese canal queda `skipped` con el motivo: nunca se rompe el lote.
// @ts-ignore: módulo JS sin tipos
import { processBatch } from './notify.js';

declare const Deno: {
    env: { get(name: string): string | undefined };
    serve(handler: (req: Request) => Response | Promise<Response>): unknown;
};

const URL_ = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '');
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const ANON = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const TIMEOUT = 15_000;
const MAX_BATCHES = 6;          // hasta 6 lotes de 50 por corrida (300 envíos cada 15 minutos)
const BATCH = 50;

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

async function safeEqualBearer(authHeader: string | null, secret: string | undefined): Promise<boolean> {
    const s = (secret ?? '').trim();
    if (!s || !authHeader) return false;
    const enc = new TextEncoder();
    const [ha, hb] = await Promise.all([
        crypto.subtle.digest('SHA-256', enc.encode(authHeader)),
        crypto.subtle.digest('SHA-256', enc.encode(`Bearer ${s}`)),
    ]);
    const a = new Uint8Array(ha), b = new Uint8Array(hb);
    let diff = a.length ^ b.length;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ (b[i] ?? 0);
    return diff === 0;
}

async function rpc(name: string, args: Record<string, unknown>, auth: string, key = SERVICE): Promise<unknown> {
    const r = await fetch(`${URL_}/rest/v1/rpc/${name}`, {
        method: 'POST', signal: AbortSignal.timeout(TIMEOUT),
        headers: { apikey: key, Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
    });
    const text = await r.text();
    const data = text ? JSON.parse(text) : null;
    if (!r.ok) throw Object.assign(new Error(data?.message || `Error ${r.status} en ${name}`), { status: r.status });
    return data;
}
const service = (name: string, args: Record<string, unknown> = {}) => rpc(name, args, `Bearer ${SERVICE}`);

function env() {
    const g = (k: string) => Deno.env.get(k) ?? '';
    return {
        RESEND_API_KEY: g('RESEND_API_KEY'), NOTIFY_FROM: g('NOTIFY_FROM'), WHATSAPP_TOKEN: g('WHATSAPP_TOKEN'),
        WHATSAPP_PHONE_NUMBER_ID: g('WHATSAPP_PHONE_NUMBER_ID'), WHATSAPP_LANG: g('WHATSAPP_LANG') || 'es_AR',
    };
}

async function sendEmail(m: { from: string; to: string; subject: string; html: string; text: string; idempotencyKey: string }) {
    const r = await fetch('https://api.resend.com/emails', {
        method: 'POST', signal: AbortSignal.timeout(TIMEOUT),
        headers: { Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY')}`, 'Content-Type': 'application/json', 'Idempotency-Key': m.idempotencyKey },
        body: JSON.stringify({ from: m.from, to: [m.to], subject: m.subject, html: m.html, text: m.text }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Resend ${r.status}: ${d?.message || d?.name || 'error'}`);
    return { id: d?.id };
}

async function sendWhatsApp(m: { to: string; body: unknown }) {
    const ver = Deno.env.get('WHATSAPP_API_VERSION') || 'v21.0';
    const r = await fetch(`https://graph.facebook.com/${ver}/${Deno.env.get('WHATSAPP_PHONE_NUMBER_ID')}/messages`, {
        method: 'POST', signal: AbortSignal.timeout(TIMEOUT),
        headers: { Authorization: `Bearer ${Deno.env.get('WHATSAPP_TOKEN')}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(m.body),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`WhatsApp ${r.status}: ${d?.error?.message || 'error'}`);
    return { id: d?.messages?.[0]?.id };
}

const deps = () => ({
    env: env(), appUrl: Deno.env.get('APP_URL') ?? '', sendEmail, sendWhatsApp,
    mark: (id: string, status: string, error: string | null, providerId: string | null) =>
        service('notify_mark', { p_id: id, p_status: status, p_error: error, p_provider_id: providerId }),
});

Deno.serve(async (req: Request) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);
    if (!URL_ || !SERVICE) return json({ error: 'El servidor no está configurado.' }, 500);
    const auth = req.headers.get('Authorization') ?? '';
    const secret = Deno.env.get('NOTIFY_SECRET');
    let body: Record<string, unknown> = {};
    try { body = await req.json(); } catch { /* el cron manda el cuerpo vacío */ }

    try {
        // 1) El cron: lo programado y la cola.
        if (await safeEqualBearer(auth || null, secret)) {
            // Si encolar lo programado falla, igual se vacía la cola (respuestas del cliente, menciones…).
            let due: unknown;
            try { due = await service('notify_enqueue_due', {}); } catch (e) { due = { error: (e as Error).message }; }
            const total = { sent: 0, skipped: 0, failed: 0 };
            for (let i = 0; i < MAX_BATCHES; i++) {
                const items = (await service('notify_claim', { p_limit: BATCH })) as unknown[];
                if (!items?.length) break;
                const r = await processBatch(items, deps());
                total.sent += r.sent; total.skipped += r.skipped; total.failed += r.failed;
                if (items.length < BATCH) break;
            }
            return json({ due, ...total });
        }
        // 2) «Enviar prueba»: la persona con su sesión (PostgREST valida el JWT; send_test_notification valida la persona y el límite).
        if (body?.test === true && /^Bearer\s+\S+/.test(auth) && ANON) {
            let ids: string[];
            try { ids = (await rpc('send_test_notification', {}, auth, ANON)) as string[]; }
            catch (e) { return json({ error: (e as Error).message }, (e as { status?: number }).status === 401 ? 401 : 400); }
            const items = (await service('notify_claim', { p_limit: 10, p_ids: ids })) as unknown[];
            const r = await processBatch(items, deps());
            return json(r);
        }
        return json({ error: 'No autorizado.' }, 401);
    } catch (e) {
        return json({ error: (e as Error).message || 'Error' }, 500);
    }
});
