// Edge Function webhook-dispatch: manda los eventos de Growthfy a «Growthfy Watch» (un solo receptor para todas las agencias).
// La lógica (armar el POST, firmar, clasificar la respuesta, procesar un lote sin cortarse) vive en webhook.js, probada con Node. Acá solo hay I/O.
//
// La llama pg_cron cada minuto con `Authorization: Bearer <WEBHOOK_DISPATCH_SECRET>` (ver supabase/functions/README.md):
//   1) webhook_enqueue_due: tareas y facturas vencidas, posteos no publicados;  2) hasta 6 lotes de webhook_claim;
//   3) POST de cada evento (timeout 10 s);  4) webhook_mark de cada uno.  Al final webhook_purge.  Responde { enqueued, delivered, retried, dead }.
// Secretos: WATCH_WEBHOOK_URL, WATCH_WEBHOOK_AUTH (el valor COMPLETO del header Authorization, tal cual lo da el panel), APP_URL,
// WEBHOOK_DISPATCH_SECRET y opcional WATCH_WEBHOOK_HMAC_SECRET.
// La key nunca se loguea ni va en la respuesta. Los avisos para un agente de IA con rutina propia van a esa rutina (su key se guarda cifrada en la
// base y se descifra acá con CONNECTIONS_SECRET_KEY, el mismo secreto de la función connections).
// @ts-ignore: módulo JS sin tipos
import { processBatch, configured, resolveDests } from './webhook.js';
// @ts-ignore: módulo JS sin tipos
import { decrypt } from './crypto.js';
// @ts-ignore: módulo JS sin tipos
import { endpointError, isPrivateHost } from '../connections/connections.js';

declare const Deno: {
    env: { get(name: string): string | undefined };
    resolveDns(query: string, recordType: 'A' | 'AAAA'): Promise<string[]>;
    serve(handler: (req: Request) => Response | Promise<Response>): unknown;
};

const URL_ = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '');
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const RPC_TIMEOUT = 15_000;
const SEND_TIMEOUT = 10_000;
const MAX_BATCHES = 6;          // hasta 6 lotes de 50 por corrida
const BATCH = 50;
const BUDGET_MS = 100_000;      // no se empieza otro lote pasados 100 s (la corrida siguiente sigue)

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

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

function isPrivateIp(ip: string): boolean {
    const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    if (!s) return true;
    if (s.includes(':')) {
        if (s === '::1' || s === '::') return true;
        if (s.startsWith('fc') || s.startsWith('fd') || /^fe[89ab][0-9a-f]?:/i.test(s) || s.startsWith('ff')) return true;
        if (s.startsWith('100:') || s.startsWith('2001:db8:')) return true;
        if (s.startsWith('::ffff:') || /^(?:0{1,4}:){5}ffff:/i.test(s)) return true;
        return false;
    }
    return isPrivateHost(s);
}

async function assertSafeWebhookTarget(rawUrl: string): Promise<void> {
    const err = endpointError(rawUrl);
    if (err) throw new Error(err);
    const u = new URL(rawUrl);
    const dnsChecks = await Promise.all((['A', 'AAAA'] as const).map(async (type) => {
        try {
            const ips = await Deno.resolveDns(u.hostname, type);
            for (const ip of ips) {
                if (isPrivateIp(ip)) throw new Error('Destino privado bloqueado por seguridad.');
            }
            return ips.length > 0;
        } catch (e) {
            if ((e as Error).message.includes('bloqueado por seguridad')) throw e;
            return false;
        }
    }));
    if (!dnsChecks.some(Boolean)) throw new Error('No se pudo resolver el dominio del webhook.');
}

async function service(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const r = await fetch(`${URL_}/rest/v1/rpc/${name}`, {
        method: 'POST', signal: AbortSignal.timeout(RPC_TIMEOUT),
        headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
    });
    const text = await r.text();
    const data = text ? JSON.parse(text) : null;
    if (!r.ok) throw new Error(data?.message || `Error ${r.status} en ${name}`);
    return data;
}

function env() {
    const g = (k: string) => (Deno.env.get(k) ?? '').trim();
    return {
        WATCH_WEBHOOK_URL: g('WATCH_WEBHOOK_URL'), WATCH_WEBHOOK_AUTH: g('WATCH_WEBHOOK_AUTH'), APP_URL: g('APP_URL'),
        WATCH_WEBHOOK_HMAC_SECRET: g('WATCH_WEBHOOK_HMAC_SECRET'),
    };
}

// El POST al receptor. Valida destino público anti-SSRF, sin seguir redirecciones y sin leer el cuerpo de la respuesta.
async function send(req: { url: string; method: string; headers: Record<string, string>; body: string }) {
    await assertSafeWebhookTarget(req.url);
    const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT) });
    await r.body?.cancel().catch(() => {});
    return { status: r.status };
}

Deno.serve(async (req: Request) => {
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);
    if (!URL_ || !SERVICE) return json({ error: 'El servidor no está configurado.' }, 500);
    if (!(await safeEqualBearer(req.headers.get('Authorization'), Deno.env.get('WEBHOOK_DISPATCH_SECRET')))) {
        return json({ error: 'No autorizado.' }, 401);
    }

    const e = env();
    const globalCfg = configured(e);

    const t0 = Date.now();
    const total = { enqueued: 0, delivered: 0, retried: 0, dead: 0 };
    try {
        if (globalCfg) {
            // Si encolar lo programado falla, igual se vacía la cola.
            try {
                const due = (await service('webhook_enqueue_due', {})) as Record<string, number>;
                total.enqueued = Object.values(due || {}).reduce((a, n) => a + (Number(n) || 0), 0);
            } catch (_) { /* se reintenta en la corrida siguiente */ }
        }
        const deps = {
            env: e, send,
            mark: (id: string, ok: boolean, code: number | null, error: string | null) =>
                service('webhook_mark', { p_id: id, p_ok: ok, p_status_code: code, p_error: error }),
        };
        let sawWork = false;
        for (let i = 0; i < MAX_BATCHES && Date.now() - t0 < BUDGET_MS; i++) {
            const items = (await service('webhook_claim', { p_limit: BATCH })) as Array<Record<string, any>>;
            if (!items?.length) break;
            if (!globalCfg && items.every(it => !it?.dest?.url)) {
                if (items.length < BATCH) break;
                continue;
            }
            sawWork = true;
            const key = Deno.env.get('CONNECTIONS_SECRET_KEY') ?? '';
            const ready = await resolveDests(items, (box: string) => (key ? decrypt(box, key) : Promise.reject(new Error('sin clave'))));
            const r = await processBatch(ready, deps);
            total.delivered += r.delivered; total.retried += r.retried; total.dead += r.dead;
            if (r.aborted || items.length < BATCH) break;
        }
        if (!globalCfg && !sawWork) return json({ skipped: 'not_configured' });
        try { await service('webhook_purge', {}); } catch (_) { /* la próxima */ }
        return json(total);
    } catch (err) {
        // Solo el mensaje de la base (nunca headers ni la key).
        return json({ ...total, error: (err as Error).message || 'Error' }, 500);
    }
});
