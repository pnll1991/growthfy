// Proveedor «wsfe»: habla directo con ARCA (WSAA para el ticket de acceso + WSFEv1 para los comprobantes), con el certificado X.509 de cada CUIT.
// Cualquier otro proveedor (por ejemplo AfipSDK) implementa la misma interfaz `ArcaProvider` y se elige en arca_config.provider.
import forge from 'https://esm.sh/node-forge@1.3.1';
import * as R from './arca.js';

export type Ticket = { token: string; sign: string; expires_at: string | null };
export type Credentials = { cert: string; key: string; ticket?: Ticket | null };
export type Query = ReturnType<typeof R.parseQuery>;
export type CaeResult = ReturnType<typeof R.parseCae>;

/** Lo que tiene que saber hacer un proveedor de ARCA. `onTicket` guarda (cifrado) un ticket nuevo para no pedir otro en 12 horas. */
export interface ArcaProvider {
  name: string;
  /** Prueba de conexión: estado del servicio y último número del punto de venta. */
  test(pos: number, tipo: number): Promise<{ ok: boolean; message: string; last?: number }>;
  lastAuthorized(pos: number, tipo: number): Promise<number>;
  query(pos: number, tipo: number, nro: number): Promise<Query>;
  authorize(cab: Record<string, unknown>, det: Record<string, unknown>): Promise<CaeResult>;
  /** Solo exportación: nombre que ARCA le da hoy a un código de país de destino ('' si no existe). */
  countryName?(code: number): Promise<string>;
}

const TIMEOUT = 25_000;
async function post(url: string, action: string, body: string): Promise<string> {
  let r: Response;
  try {
    r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${action}"` }, body, signal: AbortSignal.timeout(TIMEOUT) });
  } catch (e) {
    const err = new Error(/timed? ?out|abort/i.test(String(e)) ? 'ARCA no respondió a tiempo.' : 'No se pudo conectar con ARCA: ' + (e as Error).message);
    (err as Error & { network: boolean }).network = true;
    throw err;
  }
  const text = await r.text();
  if (!r.ok && !/<(\w+:)?Envelope/.test(text)) throw Object.assign(new Error(`ARCA respondió ${r.status}.`), { network: true });
  return text;
}

/** CMS (PKCS#7 SignedData con el contenido adentro) del TRA, firmado con SHA-256: lo que pide loginCms. */
export function signTra(tra: string, certPem: string, keyPem: string): string {
  const cert = forge.pki.certificateFromPem(certPem);
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(tra, 'utf8');
  p7.addCertificate(cert);
  p7.addSigner({
    key: forge.pki.privateKeyFromPem(keyPem), certificate: cert, digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [{ type: forge.pki.oids.contentType, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() as unknown as string }],
  });
  p7.sign();
  return forge.util.encode64(forge.asn1.toDer(p7.toAsn1()).getBytes());
}

/** Ticket de acceso de WSAA para un servicio («wsfe», «wsfex»): usa el guardado si sigue vigente; si no, firma un pedido nuevo y lo guarda. */
function ticketSource(service: string, wsaaUrl: string, cuit: string, creds: Credentials, onTicket: (t: Ticket) => Promise<void>) {
  let ticket: Ticket | null = creds.ticket && creds.ticket.expires_at && Date.parse(creds.ticket.expires_at) > Date.now() + 5 * 60e3 ? creds.ticket : null;
  return async function auth() {
    if (!ticket) {
      const cms = signTra(R.traXml(service, Date.now()), creds.cert, creds.key);
      const res = R.parseLogin(await post(wsaaUrl, '', R.loginCmsXml(cms)));
      if ('error' in res && res.error) throw new Error('ARCA (WSAA) no dio acceso: ' + res.error + (R.hintFor(res.error) ? ' ' + R.hintFor(res.error) : ''));
      ticket = res as Ticket;
      await onTicket(ticket);
    }
    return { token: ticket.token, sign: ticket.sign, cuit };
  };
}
type Failure = { errors?: { code: number; msg: string }[]; fault?: string | null };
/** Lanza si ARCA respondió con un error (`ignore`: códigos que no son una falla). */
function failIf(r: Failure, ignore: number[] = []) {
  if (r.fault) throw new Error('ARCA respondió con un error: ' + r.fault);
  const errs = (r.errors || []).filter(e => !ignore.includes(e.code));
  if (errs.length) throw new Error('ARCA: ' + errs.map(e => `${e.code} — ${e.msg}`).join(' · ') + (R.hintFor(errs[0].msg) ? ' ' + R.hintFor(errs[0].msg) : ''));
}

/**
 * Proveedor «wsfex»: comprobantes de exportación (Factura E y su nota de crédito) con WSFEXv1. Mismo certificado que wsfe, pero otro ticket de
 * WSAA (servicio «wsfex», que hay que asociar al certificado en ARCA) y otro punto de venta («Comprobantes de Exportación - Web Services»).
 */
export function wsfexProvider(env: 'homologacion' | 'produccion', cuit: string, creds: Credentials, onTicket: (t: Ticket) => Promise<void>): ArcaProvider {
  const urls = R.ENDPOINTS[env], auth = ticketSource('wsfex', urls.wsaa, cuit, creds, onTicket);
  const call = async (method: string, xml: string) => post(urls.wsfex, R.fexAction(method), xml);
  return {
    name: 'wsfex',
    async lastAuthorized(pos, tipo) {
      const r = R.parseFexLast(await call('FEXGetLast_CMP', R.fexLastXml(await auth(), pos, tipo)));
      failIf(r); return r.nro;
    },
    async query(pos, tipo, nro) {
      // 1020 = «Comprobante inexistente»: para el reintento eso es «no es nuestro». Cualquier otro error corta: si se lo tomara como
      // «no existe», el reintento pediría otro número y podría duplicar el comprobante.
      const r = R.parseFexQuery(await call('FEXGetCMP', R.fexQueryXml(await auth(), pos, tipo, nro)));
      failIf(r, [1020]); return r as unknown as Query;
    },
    async authorize(_cab, det) { return R.parseFexAuthorize(await call('FEXAuthorize', R.fexAuthorizeXml(await auth(), det))) as unknown as CaeResult; },
    async countryName(code) {
      const r = R.parseFexCountries(await call('FEXGetPARAM_DST_pais', R.fexCountriesXml(await auth())));
      failIf(r); return r.countries.get(code) || '';
    },
    async test(pos, tipo) {
      const d = R.parseFexDummy(await call('FEXDummy', R.fexDummyXml()));
      if (d.fault || d.app !== 'OK' || d.db !== 'OK' || d.auth !== 'OK') return { ok: false, message: 'El servicio de factura de exportación de ARCA no está disponible ahora. Probá más tarde.' };
      const last = await this.lastAuthorized(pos, tipo);
      return { ok: true, last, message: '' };
    },
  };
}

export function wsfeProvider(env: 'homologacion' | 'produccion', cuit: string, creds: Credentials, onTicket: (t: Ticket) => Promise<void>): ArcaProvider {
  const urls = R.ENDPOINTS[env], auth = ticketSource('wsfe', urls.wsaa, cuit, creds, onTicket);
  const call = async (method: string, xml: string) => post(urls.wsfe, R.feAction(method), xml);
  const NO_DATA = [602];   // «no existen datos»: no es una falla

  return {
    name: 'wsfe',
    async lastAuthorized(pos, tipo) {
      const r = R.parseLast(await call('FECompUltimoAutorizado', R.lastXml(await auth(), pos, tipo)));
      failIf(r, NO_DATA); return r.nro;
    },
    async query(pos, tipo, nro) {
      const r = R.parseQuery(await call('FECompConsultar', R.queryXml(await auth(), pos, tipo, nro)));
      failIf(r, NO_DATA); return r;
    },
    async authorize(cab, det) { return R.parseCae(await call('FECAESolicitar', R.caeRequestXml(await auth(), cab, det))); },
    async test(pos, tipo) {
      const d = R.parseDummy(await call('FEDummy', R.dummyXml()));
      if (d.fault || d.app !== 'OK' || d.db !== 'OK' || d.auth !== 'OK') return { ok: false, message: 'El servicio de factura electrónica de ARCA no está disponible ahora. Probá más tarde.' };
      const last = await this.lastAuthorized(pos, tipo);
      return { ok: true, last, message: '' };
    },
  };
}

// ---------------------------------------------------------------- certificados
const SERIAL_OID = '2.5.4.5';
/** Clave RSA 2048 nueva (WebCrypto, rápido) y el pedido de certificado (CSR) para subir a ARCA. */
export async function newCsr(cuit: string, org: string, alias: string): Promise<{ csr: string; keyPem: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const pk8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  let bin = ''; for (const b of pk8) bin += String.fromCharCode(b);
  const keyPem = '-----BEGIN PRIVATE KEY-----\n' + btoa(bin).replace(/.{64}/g, '$&\n').replace(/\n?$/, '\n') + '-----END PRIVATE KEY-----\n';
  const key = forge.pki.privateKeyFromPem(keyPem) as forge.pki.rsa.PrivateKey;
  const csr = forge.pki.createCertificationRequest();
  csr.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  csr.setSubject([{ name: 'countryName', value: 'AR' }, { name: 'organizationName', value: org.slice(0, 60) || 'Growthfy' },
    { name: 'commonName', value: alias }, { type: SERIAL_OID, value: 'CUIT ' + cuit }]);   // serialNumber (forge lo llama «serialName»)
  csr.sign(key, forge.md.sha256.create());
  return { csr: forge.pki.certificationRequestToPem(csr), keyPem };
}

/** Lee un certificado (PEM o DER en base64) y verifica CUIT, vigencia y que corresponda a la clave. Devuelve { error } o los datos. */
export function checkCertificate(certText: string, keyPem: string, cuit: string): { error?: string; certPem?: string; expires_at?: string; subject?: string } {
  let cert: forge.pki.Certificate;
  const t = String(certText || '').trim();
  try {
    cert = t.startsWith('-----BEGIN') ? forge.pki.certificateFromPem(t) : forge.pki.certificateFromAsn1(forge.asn1.fromDer(forge.util.decode64(t.replace(/\s+/g, ''))));
  } catch { return { error: 'El archivo no es un certificado válido (.crt o .pem que descargaste de ARCA).' }; }
  const serial = String(cert.subject.attributes.find((a: { type: string }) => a.type === SERIAL_OID)?.value || '');
  if (!serial.replace(/\D/g, '').includes(cuit)) return { error: `El certificado es de otro CUIT (${serial || 'sin CUIT'}): tiene que ser de ${cuit}.` };
  if (cert.validity.notAfter.getTime() < Date.now()) return { error: 'El certificado está vencido: generá uno nuevo en ARCA.' };
  let key: forge.pki.rsa.PrivateKey;
  try { key = forge.pki.privateKeyFromPem(keyPem) as forge.pki.rsa.PrivateKey; }
  catch { return { error: 'La clave privada no es válida (tiene que ser PEM sin contraseña).' }; }
  const pub = cert.publicKey as forge.pki.rsa.PublicKey;
  if (!pub.n || pub.n.compareTo(key.n) !== 0) return { error: 'El certificado no corresponde a la clave: subí el certificado que ARCA generó con ese pedido (CSR).' };
  const subject = cert.subject.attributes.map((a: { shortName?: string; name?: string; value: unknown }) => `${a.type === SERIAL_OID ? 'serialNumber' : a.shortName || a.name}=${a.value}`).join(', ');
  return { certPem: forge.pki.certificateToPem(cert), expires_at: cert.validity.notAfter.toISOString(), subject };
}
