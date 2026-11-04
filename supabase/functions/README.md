# Edge Functions de Growthfy

| Función | Qué hace | Quién la llama |
|---|---|---|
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
