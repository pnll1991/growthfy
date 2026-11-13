// Edge Function arca: factura electrónica de ARCA (ex AFIP). Ver docs/ARCA.md y supabase/functions/README.md.
//
// POST { action, ... } con el JWT de la persona (verify_jwt = true). Quién llama, su agencia y sus permisos salen de current_context con SU
// sesión (como invite-member); después todo pasa por public.arca_service con la clave de servicio, que vuelve a validar la agencia.
//   test              { config_id }                        → { ok, message }            (agencia:manage o facturacion:manage); con punto de venta de exportación prueba también WSFEX
//   csr               { config_id }                        → { csr }                    genera la clave en el servidor y devuelve el pedido de certificado
//   save_certificate  { config_id, cert, key? }            → { ok, expires_at }          sin `key` usa la del último CSR
//   clear_credentials { config_id }                        → { ok }
//   emit              { invoice_id }                       → { doc }                    (facturacion:manage) pide el CAE de una factura emitida (A, B, C por WSFEv1; E por WSFEXv1)
//   credit_note       { invoice_id, reason }               → { doc }                    (facturacion:manage) nota de crédito que la anula
// Errores: 400/401/403/409/500 { error } (textos en español para mostrar tal cual). Un rechazo de ARCA no es un error HTTP: vuelve en doc.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import * as R from './arca.js';
import { decrypt, encrypt } from './crypto.js';
import { checkCertificate, newCsr, wsfeProvider, wsfexProvider, type ArcaProvider, type Ticket } from './wsfe.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONFIG_ACTIONS = ['test', 'csr', 'save_certificate', 'clear_credentials'];
type Json = Record<string, any>;

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);
  const url = Deno.env.get('SUPABASE_URL'), anon = Deno.env.get('SUPABASE_ANON_KEY'), service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const secret = Deno.env.get('ARCA_SECRET_KEY');
  if (!url || !anon || !service) return json({ error: 'El servidor no está configurado.' }, 500);
  if (!secret) return json({ error: 'Falta configurar ARCA_SECRET_KEY en la función arca (ver supabase/functions/README.md).' }, 500);

  const authH = req.headers.get('Authorization');
  if (!authH) return json({ error: 'No autorizado.' }, 401);
  const caller = createClient(url, anon, { global: { headers: { Authorization: authH } }, auth: { persistSession: false } });
  const { data: ctx, error: ctxError } = await caller.rpc('current_context');
  if (ctxError) return json({ error: ctxError.message }, 403);
  const tenant: string | undefined = ctx?.member?.tenant_id;
  const perms: string[] = ctx?.permissions ?? [];
  if (!tenant) return json({ error: 'No autorizado.' }, 401);

  let body: Json;
  try { body = await req.json(); } catch { return json({ error: 'El cuerpo no es un JSON válido.' }, 400); }
  const action = String(body.action || '');
  const isConfig = CONFIG_ACTIONS.includes(action);
  if (!isConfig && !['emit', 'credit_note'].includes(action)) return json({ error: 'Acción desconocida.' }, 400);
  if (isConfig ? !(perms.includes('agencia:manage') || perms.includes('facturacion:manage')) : !perms.includes('facturacion:manage'))
    return json({ error: isConfig ? 'No tenés permiso para configurar ARCA.' : 'No tenés permiso para facturar.' }, 403);

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const svc = async (a: string, args: Json) => {
    const { data, error } = await admin.rpc('arca_service', { p_action: a, p_tenant: tenant, p_args: args });
    if (error) throw Object.assign(new Error(error.message), { code: error.code, business: true });
    return data as Json;
  };

  /** Proveedor con las credenciales descifradas de una configuración. `service`: «wsfe» (A, B, C) o «wsfex» (exportación); cada uno tiene su ticket. */
  async function providerFor(cfg: Json, issuer: Json, service: 'wsfe' | 'wsfex' = 'wsfe'): Promise<ArcaProvider> {
    const c = await svc('credentials', { config_id: cfg.id });
    if (!c.cert_enc || !c.key_enc) throw Object.assign(new Error(`Falta el certificado de ARCA de «${issuer.name || 'la agencia'}».`), { business: true });
    const t = c.tickets?.[service];
    const ticket = t ? { token: await decrypt(t.token_enc, secret!), sign: await decrypt(t.sign_enc, secret!), expires_at: t.expires_at } : null;
    const creds = { cert: await decrypt(c.cert_enc, secret!), key: await decrypt(c.key_enc, secret!), ticket };
    const save = async (tk: Ticket) => {
      await svc('put_ticket', { config_id: cfg.id, service, token_enc: await encrypt(tk.token, secret!), sign_enc: await encrypt(tk.sign, secret!),
        expires_at: tk.expires_at || new Date(Date.now() + 11 * 3600e3).toISOString() });
    };
    if (cfg.provider === 'wsfe') return (service === 'wsfex' ? wsfexProvider : wsfeProvider)(cfg.environment, String(issuer.cuit), creds, save);
    throw new Error('Proveedor de ARCA desconocido: ' + cfg.provider);
  }

  try {
    // ------------------------------------------------------------ configuración
    if (isConfig) {
      if (!UUID.test(String(body.config_id || ''))) return json({ error: 'Falta la configuración.' }, 400);
      const { config: cfg, issuer } = await svc('config', { config_id: body.config_id });
      const cuit = String(issuer?.cuit || '');
      const who = issuer?.name || 'la agencia';
      if (action !== 'clear_credentials' && !R.validCuit(cuit)) return json({ error: `Falta el CUIT de «${who}» (o no es válido): cargalo en sus datos fiscales.` }, 409);

      if (action === 'clear_credentials') { await svc('clear_credentials', { config_id: cfg.id }); return json({ ok: true }); }
      if (action === 'csr') {
        const { csr, keyPem } = await newCsr(cuit, String(issuer.name || ''), 'growthfy' + cfg.point_of_sale);
        await svc('set_pending_key', { config_id: cfg.id, key_enc: await encrypt(keyPem, secret) });
        return json({ csr, filename: `growthfy-${cuit}.csr` });
      }
      if (action === 'save_certificate') {
        let keyPem = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : '';
        let usedPending = false;
        if (!keyPem) {
          const c = await svc('credentials', { config_id: cfg.id });
          if (!c.pending_key_enc) return json({ error: 'Primero generá el pedido de certificado (CSR) o subí también la clave privada.' }, 409);
          keyPem = await decrypt(c.pending_key_enc, secret); usedPending = true;
        }
        if (/ENCRYPTED/.test(keyPem)) return json({ error: 'La clave privada tiene contraseña: exportala sin contraseña (PEM).' }, 400);
        const chk = checkCertificate(String(body.cert || ''), keyPem, cuit);
        if (chk.error) return json({ error: chk.error }, 400);
        await svc('set_certificate', { config_id: cfg.id, cert_enc: await encrypt(chk.certPem!, secret), key_enc: await encrypt(keyPem, secret), used_pending: usedPending,
          cert_expires_at: chk.expires_at, cert_subject: chk.subject });
        return json({ ok: true, expires_at: chk.expires_at });
      }
      // test
      const tipo = issuer.tax_condition === 'RI' ? 1 : 11;
      let result: { ok: boolean; message: string };
      try {
        const p = await providerFor(cfg, issuer);
        const r = await p.test(cfg.point_of_sale, tipo);
        result = r.ok ? { ok: true, message: `Conexión correcta con ARCA (${cfg.environment === 'produccion' ? 'producción' : 'homologación'}). Último ${R.CBTE_NAME[tipo]} del punto de venta ${cfg.point_of_sale}: ${r.last || 'ninguno'}.` } : r;
        // Con punto de venta de exportación, también se prueba WSFEX (otro servicio asociado al certificado y otro punto de venta)
        if (result.ok && cfg.export_point_of_sale) {
          try {
            const x = await (await providerFor(cfg, issuer, 'wsfex')).test(cfg.export_point_of_sale, 19);
            result = x.ok ? { ok: true, message: `${result.message} Exportación: última Factura E del punto de venta ${cfg.export_point_of_sale}: ${x.last || 'ninguna'}.` } : x;
          } catch (e) { result = { ok: false, message: 'Factura E (exportación): ' + (e as Error).message }; }
        }
      } catch (e) { result = { ok: false, message: (e as Error).message }; }
      await svc('test_result', { config_id: cfg.id, ok: result.ok, message: result.message });
      return json(result);
    }

    // ------------------------------------------------------------ emitir factura o nota de crédito
    if (!UUID.test(String(body.invoice_id || ''))) return json({ error: 'Falta la factura.' }, 400);
    const kind = action === 'credit_note' ? 'credit_note' : 'invoice';
    let b: Json;
    try { b = await svc('begin', { invoice_id: body.invoice_id, kind, reason: body.reason ?? null }); }
    catch (e) { return json({ error: (e as Error).message }, (e as Json).code === '42501' ? 403 : (e as Json).code === 'P0002' ? 404 : 409); }
    if (b.already) return json({ doc: b.doc });
    const doc = b.doc, cfg = b.config, issuer = b.issuer;
    const finish = async (args: Json) => json({ doc: (await svc('finish', { doc_id: doc.id, ...args })).doc });
    const input = { kind, invoice: b.invoice, lines: b.lines, client: b.client, issuer, base_currency: b.base_currency, today: b.today,
      point_of_sale: doc.point_of_sale, original: b.original };

    const pre: Json = R.buildRequest({ ...input, cbte_nro: 1 });
    if (pre.error) return finish({ status: 'error', message: pre.error });
    try {
      const isExport = pre.cab.export === true;
      const p = await providerFor(cfg, issuer, isExport ? 'wsfex' : 'wsfe');
      const tipo = pre.cab.CbteTipo, pos = doc.point_of_sale;
      if (isExport && p.countryName) {
        // El código de país sale de una tabla fija: antes de pedir el CAE se confirma con ARCA que ese código sigue siendo ese país.
        const name = await p.countryName(pre.summary.country_code);
        if (!R.sameCountry(pre.summary.country, name))
          return finish({ status: 'error', message: `ARCA no reconoce el país de destino como Growthfy lo esperaba (código ${pre.summary.country_code}: esperaba «${pre.summary.country}» y ARCA dice «${name || 'no existe'}»). No se pidió el CAE: emití esta factura en ARCA y cargá el CAE a mano.` });
      }
      const last = await p.lastAuthorized(pos, tipo);
      let plan = R.planNumber(last, doc.cbte_nro);
      if (plan.action === 'query') {
        // El número que pedimos la vez anterior ya está usado: ¿es nuestro comprobante (se perdió la respuesta) o de otro?
        const q = await p.query(pos, tipo, plan.nro);
        const mine = (R.buildRequest({ ...input, cbte_nro: plan.nro }) as Json).det;
        if (isExport ? R.sameExportDocument(q, mine) : R.sameDocument(q, { ...mine, CbteFch: R.ymd(doc.cbte_fch || pre.summary.date) })) {
          return finish({ status: 'authorized', cbte_nro: plan.nro, cbte_fch: q.cbte_fch, cae: q.cae, cae_due: q.cae_due,
            qr_url: R.qrUrl(R.qrPayload({ ...pre.summary, date: q.cbte_fch, cuit: issuer.cuit, point_of_sale: pos, cbte_tipo: tipo, cbte_nro: plan.nro, cae: q.cae })),
            message: 'Autorizada por ARCA (recuperada: la respuesta anterior no había llegado).' });
        }
        plan = { action: 'request', nro: last + 1 };
      }
      const { cab, det, summary } = R.buildRequest({ ...input, cbte_nro: plan.nro }) as Json;
      await svc('mark_number', { doc_id: doc.id, cbte_nro: plan.nro, cbte_fch: summary.date });
      const res = await p.authorize(cab, det);
      if (res.result === 'A' && res.cae) {
        return finish({ status: 'authorized', cbte_nro: res.cbte_nro || plan.nro, cbte_fch: res.cbte_fch || summary.date, cae: res.cae, cae_due: res.cae_due,
          observations: res.observations, message: R.resultMessage(res),
          qr_url: R.qrUrl(R.qrPayload({ ...summary, date: res.cbte_fch || summary.date, cuit: issuer.cuit, point_of_sale: pos, cbte_tipo: tipo, cbte_nro: res.cbte_nro || plan.nro, cae: res.cae })) });
      }
      if (res.fault) return finish({ status: 'error', message: R.resultMessage(res) });
      return finish({ status: 'rejected', errors: res.errors, observations: res.observations, message: R.resultMessage(res) });
    } catch (e) {
      const msg = (e as Error).message;
      return finish({ status: 'error', message: msg + ((e as Json).network ? ' Reintentá: antes de pedir otro número, Growthfy se fija en ARCA si este quedó autorizado.' : '') });
    }
  } catch (e) {
    return json({ error: (e as Error).message || 'No se pudo completar la operación con ARCA.' }, (e as Json).business ? 409 : 500);
  }
});
