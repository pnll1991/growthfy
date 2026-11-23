# Backoffice del producto

Panel para el equipo de Growthfy (no para las agencias): cómo va el producto, qué agencias hay y cuánto usan, a quién escribirle, de dónde llegan las visitas y qué reportan las personas.
Se abre en **`/admin`** (`admin.html`), aparte de la app; con `/admin.html?demo` se ve con datos ficticios, sin base.

## Quién entra

Solo las cuentas de `app_developer` (la misma lista de la consola de desarrollo). La base lo valida en cada función `bo_*` y en la RLS de `bug_report` / `app_log`; la pantalla solo lo refleja.
La sesión es la del producto: si ya estás adentro de la app con una cuenta del equipo, entrás directo. Una cuenta que no es del equipo ve «No tenés acceso».

Alta del primer administrador (una vez, como `postgres`): `INSERT INTO public.app_developer (email) VALUES ('tu-email@ejemplo.com');`. Después se suman y se sacan desde **Administradores** (nadie puede sacarse a sí mismo).

## Secciones

| Sección | Qué muestra |
|---|---|
| **Resumen** | «Para mirar hoy» (reportes sin atender, errores de 24 h, agencias que dejaron de entrar, agencias nuevas sin clientes, cuentas sin confirmar o sin agencia); agencias, usuarios activos (30 d / 7 d / 24 h), cuentas creadas, visitantes, reportes abiertos y errores; gráficos diarios; últimas agencias; salud de las agencias; asistente de IA. Período de 7, 30 o 90 días con variación contra el período anterior |
| **Agencias** | Todas las agencias: dueño, estado, personas, clientes, facturas, último ingreso, alta y reportes abiertos. Buscar, filtrar por estado, ordenar, exportar a CSV. La ficha trae uso (total y 30 días), datos fiscales, personas con su último ingreso, reportes y una **nota interna** |
| **Usuarios y correos** | Todas las cuentas con agencia, rol, alta y último ingreso; filtros (dueños, email sin confirmar, sin agencia, nunca ingresaron, administradores); **copiar correos** y exportar a CSV |
| **Visitas** | Visitantes únicos, visitas, quiénes volvieron, serie diaria, embudo visita → cuenta → email confirmado → agencia, pantallas más vistas, orígenes, campañas UTM y dispositivos |
| **Reportes de error** | Lo que llega del botón «Reportar un error»: estado, nota interna, errores adjuntos y contexto técnico |
| **Registro de errores** | `app_log`: errores de JavaScript y mensajes de error de todas las agencias (30 días) |
| **Administradores** | Quién puede entrar al backoffice |

### Estado de una agencia

Se calcula con el último ingreso de cualquiera de sus personas (`js/admin/model.js`, `agencyStatus`): **Nueva** (creada hace ≤ 7 días), **Activa** (ingresó hace ≤ 14), **En riesgo** (≤ 45), **Inactiva** (más) y **Sin ingresos** (nadie volvió a entrar).
«Activo» se mide con `auth.users.last_sign_in_at`: cuenta cuando la persona inicia sesión (contraseña o enlace), no cuando una sesión abierta se renueva. Para actividad más fina (por ejemplo, última acción dentro de la app) habría que registrar un «visto por última vez».

## Visitas y privacidad

`js/track.js` llama a `track_visit` (la única función nueva con `EXECUTE` para `anon`) al llegar al ingreso o alta, al crear la agencia y en cada pantalla de la app. Guarda: un id aleatorio por navegador (`localStorage`, `gf:vid`), la pantalla (el nombre del módulo, sin parámetros), el **dominio** de origen, las UTM de la primera visita y el tipo de dispositivo.
**No** guarda IP, ni user agent, ni cookies, ni datos de la persona. Respeta «No rastrear» (DNT). Límites: 120 visitas por visitante por hora y 1.500 por minuto en total; se borra lo que tiene más de 400 días. La función nunca falla: si algo no sirve, descarta la visita. Si usás un banner de consentimiento, llamalo antes de `trackVisit`.
El portal público del cliente (`portal.html`) no registra visitas.

Para medir campañas, agregá `?utm_source=…&utm_medium=…&utm_campaign=…` a los links que compartas.

## Base de datos

Migración `20261113000100_backoffice.sql` (vuelta atrás: `rollback/20261113000100_backoffice_drop.sql`, borra las visitas y las notas):

- Tablas `site_visit` y `tenant_note` (RLS activa, sin privilegios para `anon` ni `authenticated`).
- `track_visit(...)`: anon + authenticated. El resto, solo `authenticated` y con `is_app_developer()` verificado adentro: `bo_overview(días)`, `bo_agencies()`, `bo_agency(id)`, `bo_set_note(id, nota)`, `bo_users()`, `bo_traffic(días)`, `bo_admins()`, `bo_add_admin(email)`, `bo_remove_admin(email)`.
- Tests: `supabase/tests/26_backoffice.test.sql` (acceso, anon, límites de visitas, métricas, notas, administradores) y las listas de exposición de `08_security_dev.test.sql`; `tests/admin.test.mjs` cubre la lógica pura del panel.

Las agencias grandes no paginan: `bo_agencies` y `bo_users` devuelven hasta 5.000 y 20.000 filas y el filtrado se hace en el navegador. Si el producto crece más, pasar a paginación en la base.

## Archivos

```
admin.html              la página (menú, secciones, paneles laterales)
ui/admin.css            marco, KPIs y gráficos (el resto sale de las capas compartidas de ui/ y Basecoat)
js/admin/main.js        componente de Alpine: sesión, carga por sección, filtros, exportaciones
js/admin/model.js       funciones puras: estado de agencia, filtros, orden, geometría de gráficos, CSV
js/admin/demo.js        datos ficticios con la forma de las funciones bo_* (?demo)
js/track.js             registro de visitas (lo engancha js/main.js)
```
