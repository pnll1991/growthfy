# Edge Functions de Growthfy

| Función | Qué hace | Quién la llama |
|---|---|---|
| `fx-sync` | Baja las cotizaciones del día (dolarapi.com: BNA, MEP, EUR, BRL) y las guarda en `fx_rate` de cada agencia con tipos de cambio automáticos | `pg_cron`, con la clave de servicio |
| `calendar-events` | Eventos del calendario de la persona (Google Calendar, Outlook…) para «Del calendario» y «Proponer mi semana» en Horas | Módulo Horas (`js/modules/time.js`), con el JWT de la persona |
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

## Desplegar `calendar-events` (horas desde el calendario)

```bash
supabase functions deploy calendar-events --project-ref <ref> --use-api     # verify_jwt queda activo: solo personas con sesión
```

No necesita secretos propios (usa `SUPABASE_URL` y `SUPABASE_ANON_KEY`). `POST { from, to }` (hasta 42 días) con el JWT de la persona → `{ configured, events: [{ uid, title, date, start, end, minutes }] }`
o `{ error }` (400/401/502, en español).

Seguridad:
- La dirección iCal es una **llave** del calendario de la persona: se guarda en `member_calendar` con RLS de **solo la persona** (ni la dirección ni `equipo:manage` la leen).
  La función la lee **con la sesión de quien llama** (clave anónima + su JWT), nunca con la de servicio, así que no puede leer la de otra persona. No se devuelve ni se escribe en los logs.
- Para no servir de puente a la red interna (SSRF), `checkIcsUrl` (`ics.js`) solo acepta `https` (o `webcal`) a nombres públicos: sin IPs, `localhost`, `.local`/`.internal`/`.lan`,
  usuario/contraseña ni otro puerto; cada redirección se vuelve a validar (hasta 3). Tope de 5 MB y 10 s por descarga.
- El parser (`ics.js`) es puro y está probado con Node (`tests/ics.test.mjs`): eventos con hora, `TZID` (IANA y nombres de Windows de Outlook), repeticiones diarias y semanales
  (`INTERVAL`, `COUNT`, `UNTIL`, `BYDAY`), `EXDATE` y `RECURRENCE-ID`. Ignora eventos de todo el día y cancelados; lo que no entiende (repeticiones mensuales) queda con su primera fecha.
- Dónde encuentra cada persona su dirección: Google Calendar → Configuración → (su calendario) → Integrar el calendario → «Dirección secreta en formato iCal»;
  Outlook → Configuración → Calendario → Calendarios compartidos → Publicar un calendario → vínculo ICS. Si la comparte por error, la regenera desde su calendario.

