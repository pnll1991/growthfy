// Edge Function fx-sync: baja las cotizaciones del día de una API pública (dolarapi.com) y las guarda en cada agencia que tenga activados
// los tipos de cambio automáticos (tenant_settings.fx_auto_source), con public.fx_sync(). Nunca pisa una cotización cargada a mano.
//
// La llama pg_cron con el secreto FX_SYNC_SECRET (ver supabase/functions/README.md). POST sin cuerpo. Responde { date, rates, updated } o { error }.
// Fuentes: USD oficial = BNA, USD bolsa = MEP, EUR y BRL oficial (se guardan como BNA). La cotización es el precio de venta, en ARS.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const API = 'https://dolarapi.com/v1';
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

async function venta(path: string): Promise<number | null> {
    try {
        const r = await fetch(`${API}/${path}`, { signal: AbortSignal.timeout(10_000) });
        if (!r.ok) return null;
        const n = Number((await r.json()).venta);
        return Number.isFinite(n) && n > 0 ? n : null;
    } catch { return null; }
}

Deno.serve(async (req: Request) => {
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);
    const url = Deno.env.get('SUPABASE_URL');
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !service) return json({ error: 'El servidor no está configurado.' }, 500);
    // Solo el cron, con el secreto propio FX_SYNC_SECRET: un JWT de usuario no alcanza.
    if (!(await safeEqualBearer(req.headers.get('Authorization'), Deno.env.get('FX_SYNC_SECRET')))) return json({ error: 'No autorizado.' }, 401);

    const [usdBna, usdMep, eur, brl] = await Promise.all([
        venta('dolares/oficial'), venta('dolares/bolsa'), venta('cotizaciones/eur'), venta('cotizaciones/brl'),
    ]);
    const rates: Record<string, Record<string, number>> = {};
    const usd: Record<string, number> = {};
    if (usdBna) usd.BNA = usdBna;
    if (usdMep) usd.MEP = usdMep;
    if (Object.keys(usd).length) rates.USD = usd;
    if (eur) rates.EUR = { BNA: eur };
    if (brl) rates.BRL = { BNA: brl };
    if (!Object.keys(rates).length) return json({ error: 'La API de cotizaciones no respondió.' }, 502);

    // «Hoy» en Argentina, no en UTC.
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
    const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await admin.rpc('fx_sync', { p_rates: rates, p_date: date });
    if (error) return json({ error: error.message }, 500);
    return json({ date, rates, updated: data });
});
