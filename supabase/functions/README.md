# Edge Functions de Growthfy

| Función | Qué hace | Quién la llama |
|---|---|---|
| `arca` | Factura electrónica: emite en ARCA (WSAA + WSFEv1), nota de crédito al anular, certificados cifrados por emisor | Facturación (`js/modules/invoices.js`), quien tiene `facturacion:manage` (o `agencia:manage` para configurar) |
| `fx-sync` | Baja las cotizaciones del día (dolarapi.com: BNA, MEP, EUR, BRL) y las guarda en `fx_rate` de cada agencia con tipos de cambio automáticos | `pg_cron`, con la clave de servicio |
| `invite-member` | Invita a una persona por email: crea su cuenta de Supabase Auth y su fila en `member` juntas (si falla la fila, borra la cuenta) | Módulo Equipo (`js/modules/team.js`), quien tiene `equipo:manage` |

## Desplegar `invite-member`

```bash
supabase functions deploy invite-member --project-ref <ref> --use-api     # sin Docker; verify_jwt queda activo
```

No necesita secretos propios: Supabase le inyecta `SUPABASE_URL`, `SUPABASE_ANON_KEY` y `SUPABASE_SERVICE_ROLE_KEY` (la de servicio nunca llega al navegador).

`POST { email, name, role_id, title?, redirect_to? }` con el JWT de quien invita. Verifica con `current_context` (la sesión de quien invita, las mismas
reglas que la RLS) que sea una persona activa con `equipo:manage`, que el rol sea de su agencia y que el email no esté en el equipo. Responde
`{ member, invited: true }` o `{ error }` con 400/401/403/409/500. La capacidad semanal inicial sale de `tenant_settings.weekly_hours_default`.

La invitación sale por el SMTP del proyecto (configurar uno propio para uso real) y `redirect_to` tiene que estar en
*Authentication → URL Configuration → Redirect URLs*. Una cuenta de auth pertenece a una sola agencia: si el email ya tiene cuenta, responde 409.

## Desplegar `fx-sync` (tipos de cambio automáticos)

```bash
supabase secrets set FX_SYNC_SECRET=$(openssl rand -hex 32) --project-ref <ref>
supabase functions deploy fx-sync --project-ref <ref> --use-api --no-verify-jwt   # la función verifica ella misma el secreto
```

Se programa una vez por día hábil con pg_cron y pg_net (extensiones de Supabase); el mismo secreto se guarda en Vault. Las 12:30 UTC son las 9:30 en Argentina:

```sql
create extension if not exists pg_cron; create extension if not exists pg_net;
select vault.create_secret('<el mismo FX_SYNC_SECRET>', 'fx_sync_secret');
select cron.schedule('fx-sync', '30 12 * * 1-5', $$
  select net.http_post(
    url := 'https://<ref>.supabase.co/functions/v1/fx-sync',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'fx_sync_secret'))
  ) $$);
```

Cada agencia elige la fuente en Configuración → Monedas y tipos de cambio (BNA, MEP o manual; por defecto BNA). Solo se guardan las monedas que la agencia usa
y nunca se pisa una cotización cargada a mano ese día. Si la API no responde, queda la última cotización y el aviso de «cotización vieja» sigue funcionando.

## Desplegar `arca` (factura electrónica)

Emite comprobantes en ARCA (WSAA + WSFEv1), guarda certificados cifrados y hace la nota de crédito al anular. Detalle en [docs/ARCA.md](../../docs/ARCA.md).

```bash
supabase secrets set ARCA_SECRET_KEY=$(openssl rand -base64 32) --project-ref <ref>   # clave AES-256 para cifrar certificados y tickets
supabase functions deploy arca --project-ref <ref> --use-api                           # verify_jwt queda activo (la llama la persona)
```

- `ARCA_SECRET_KEY` no se guarda en la base ni en el repo. Si se pierde o se cambia, los certificados guardados ya no se pueden leer: cada agencia
  tiene que volver a cargarlos (o generar otro CSR).
- `POST { action, … }` con el JWT de la persona: `test`, `csr`, `save_certificate`, `clear_credentials` (con `agencia:manage` o `facturacion:manage`)
  y `emit`, `credit_note` (con `facturacion:manage`). Quién llama sale de `current_context` con su sesión; después todo pasa por `arca_service` con la
  clave de servicio, que valida de nuevo la agencia. Un rechazo de ARCA vuelve como `{ doc }` con `status: 'rejected'` y el detalle (no es un error HTTP).
- Importa `node-forge@1.3.1` por esm.sh (firma CMS del TRA, CSR y lectura del certificado). Los endpoints de ARCA están en `arca.js` (`ENDPOINTS`).
- **Homologación**: elegir «Homologación» en la configuración del emisor, descargar el CSR, pedir el certificado en WSASS (autoservicio de
  homologación, con clave fiscal), asociarle `wsfe`, subirlo y «Probar conexión». Los CAE de homologación no tienen validez fiscal.
- **Producción**: cambiar el ambiente (borra el certificado de prueba), generar otro CSR, pedir el certificado en «Administración de Certificados
  Digitales», asociar `wsfe` en «Administrador de Relaciones de Clave Fiscal» y dar de alta en ARCA un punto de venta «Factura electrónica - Web
  Services» (es el que se carga en Growthfy).
- Pruebas: `node --test tests/arca.test.mjs` (armado de la solicitud, XML, respuestas, reintento, QR, cifrado) y `supabase/tests/34_arca.test.sql`.
