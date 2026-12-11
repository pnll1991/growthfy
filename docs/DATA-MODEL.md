# Modelo de datos de Growthfy (Fase 1)

Este documento es **el contrato** entre la base (Supabase, `supabase/migrations/`), la demo (`js/demo/`) y los módulos (`js/modules/`).
Los nombres de tablas, columnas, valores de enums y funciones (RPC) tienen que coincidir exactamente en los tres lugares.
Si algo cambia, se cambia primero acá.

## Convenciones

- Todas las tablas tienen `id uuid primary key default gen_random_uuid()`, `tenant_id uuid not null references tenant(id)` (salvo `tenant`) y `created_at timestamptz not null default now()`.
- **Multi-agencia:** RLS en todas las tablas. Una fila se ve solo si `tenant_id = private.current_tenant()` **y** la persona tiene el permiso del módulo.
  Las FKs entre tablas del mismo tenant se validan con un trigger (`private.same_tenant`): no se puede colgar un proyecto de otra agencia de un cliente propio.
- **Dinero:** enteros en centavos (`bigint`, columnas `*_cents`). Siempre van con la moneda (`currency char(3)`: `ARS`, `USD`, `EUR`…).
  `fx_rate numeric(18,6)` = cuántas unidades de la moneda base de la agencia vale 1 unidad de `currency` (si `currency` = base, 1).
- **Fechas** de negocio: `date` (`AAAA-MM-DD`), en la zona horaria de la agencia. **Períodos** mensuales: `date` con el día 1 (`2026-11-01`).
- **Horas:** `minutes integer` (nunca decimales de hora en la base).
- **Borrado:** las entidades principales se archivan (`archived_at timestamptz`); el borrado físico solo vía RPC atómica que verifica dependencias.
- Textos de error de la base en español, pensados para mostrarse tal cual.

## Tablas

### tenant — la agencia
| columna | tipo | notas |
|---|---|---|
| name | text | 2–120 |
| logo_url | text null | https |

### tenant_settings (1:1 con tenant, PK = tenant_id)
| columna | tipo | default |
|---|---|---|
| locale | text | `es-AR` |
| currency | char(3) | `ARS` — moneda base (contabilidad) |
| report_currency | char(3) | `USD` — moneda en la que se muestran MRR y márgenes |
| timezone | text | `America/Argentina/Buenos_Aires` |
| legal_name, cuit, tax_condition, address, city | text null | datos fiscales de la agencia; `tax_condition` ∈ `RI`, `MONO`, `EXENTO` |
| gross_income | text null | Ingresos Brutos del emisor, 1–40 caracteres: el número, «Exento», «Convenio Multilateral 901-123456-7» (migración 20261205000100) |
| activity_start | date null | inicio de actividades (≥ 1900-01-01; que no sea futura lo valida el navegador). Los dos salen en la hoja de la factura con CAE (docs/ARCA.md → «Imprimir») y tienen los permisos de `legal_name` |
| enabled_modules | text[] null | null = todos |
| weekly_hours_default | int | 40 |
| onboarding_template | text[] null | null = plantilla de fábrica (`ONBOARDING_TEMPLATE` de `js/demo/seed.js`) |
| alert_config | jsonb | `{"burn_warn_pct":80,"burn_crit_pct":100,"invoice_overdue_grace_days":0,"timesheet_missing_days":2,"contract_notice_days":30,"adjust_notice_days":15}` |
| agency_profile | jsonb null | perfil del alta: `{ services: [...], team_size }` (ver «Alta según el tipo de agencia»). null = sin perfil |

### role
| columna | tipo | notas |
|---|---|---|
| name | text | |
| preset | text null | `OWNER`, `ACCOUNT`, `SPECIALIST`, `FINANCE`, `VIEWER`, `OPS` (los de `rbac.js`) |
| perms | text[] | patrones de `rbac.js` |

### member — una persona de la agencia
| columna | tipo | notas |
|---|---|---|
| auth_user_id | uuid null unique | `auth.users.id`; null mientras la invitación no se acepta |
| name | text | |
| email | text | único por tenant |
| role_id | uuid | → role |
| grants, denies | text[] | excepciones por persona (default `{}`) |
| title | text null | puesto: «Media buyer», «Diseñadora»… |
| cost_rate_cents | bigint | costo por hora para la agencia (sueldo + cargas ÷ horas). Sensible: solo `finanzas:view` o `equipo:manage` |
| bill_rate_cents | bigint | tarifa de referencia por hora (para proyectos por hora y valor estándar) |
| rate_currency | char(3) | moneda de las dos tarifas |
| weekly_capacity_minutes | int | default 2400 (40 h) |
| active | bool | default true |
| is_owner | bool | el que creó la agencia; no se puede desactivar ni quitarle el rol |

> Las columnas de costo se exponen con una vista `member_public` (sin `cost_rate_cents`) para quien no tiene `finanzas:view` ni `equipo:manage`. Los módulos leen `member_public` salvo que tengan esos permisos.

### client
| columna | tipo | notas |
|---|---|---|
| name | text | nombre comercial |
| legal_name | text null | razón social |
| cuit | text null | opcional para cualquier condición fiscal (el formulario no lo exige); si se carga, 11 dígitos sin guiones, validado con dígito verificador. Solo la Factura A lo necesita al emitir |
| tax_condition | text | `RI`, `MONO`, `EXENTO`, `CF`, `EXTERIOR` |
| country | char(2) | default `AR` |
| address | text null | domicilio (1–300). Se imprime en las facturas y ARCA lo exige en la Factura E. Migración 20261206000100 |
| foreign_tax_id | text null | identificación tributaria del cliente en su país (1–20: Tax ID, RUT, NIF…); solo para clientes del exterior. ARCA la exige en la Factura E (docs/ARCA.md → «Factura E») |
| currency | char(3) | moneda en que se le factura |
| status | text | `onboarding`, `active`, `paused`, `churned` |
| health | text | `good`, `watch`, `risk` (semáforo manual) |
| owner_id | uuid null | → member (account a cargo) |
| industry, website | text null | |
| notes | text null | |
| started_on | date null | |
| churned_on | date null | obligatorio si status = churned |
| archived_at | timestamptz null | archivar / restaurar: solo dueño o dirección (ver «Archivar y eliminar clientes») |
| is_internal | bool | default false. Un cliente «interno» por agencia (la agencia misma) para cargar horas no facturables: comercial, administración, capacitación. **No** aparece en listados de clientes por defecto ni cuenta para MRR, ingresos, churn ni rentabilidad; sus horas sí cuentan para la utilización. `create_agency` lo crea junto con su proyecto «Gestión interna». |

### contact
`client_id`, `name`, `role` (cargo), `email`, `phone`, `whatsapp bool`, `is_primary bool` (uno por cliente), `notes`.

### client_access — registro de accesos a cuentas (NUNCA contraseñas)
`client_id`, `platform` ∈ `meta_bm`, `meta_ads`, `google_ads`, `ga4`, `gtm`, `search_console`, `tiktok_ads`, `linkedin_ads`, `cms`, `other`,
`account_ref text` (ID de la cuenta o URL), `status` ∈ `requested`, `granted`, `revoked`, `granted_on date null`, `notes`.

### onboarding_item
`client_id`, `title`, `position int`, `done_at timestamptz null`, `done_by uuid null` (→ member).
Al crear un cliente se copian los ítems de la plantilla `tenant_settings.onboarding_template text[]` (si es null, la de fábrica: ver `js/demo/seed.js` → `ONBOARDING_TEMPLATE`).

### activity — historial del cliente
`client_id`, `author_id` (→ member), `kind` ∈ `note`, `call`, `meeting`, `email`, `whatsapp`, `body text`, `happened_at timestamptz`.

### project — retainer mensual o proyecto puntual
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | |
| name | text | |
| kind | text | `retainer` (fee mensual) o `one_off` (puntual) |
| status | text | `active`, `paused`, `done`, `cancelled` |
| currency | char(3) | |
| fee_cents | bigint | retainer: fee mensual vigente; one_off: precio total (si `pricing = fixed`). **No se lee directo**: `project_money` (ver «Acceso sin montos») |
| pricing | text | one_off: `fixed`, `hourly`, `capped`; retainer: siempre `fixed` |
| hourly_rate_cents | bigint null | para `hourly` / `capped`. **No se lee directo**: `project_money` |
| hours_budget_minutes | int null | retainer: horas incluidas por mes; one_off: presupuesto total de horas (o tope si `capped`) |
| rollover | text | retainer: `none`, `next_month`, `capped` |
| rollover_cap_minutes | int null | tope de horas que pasan al mes siguiente (`capped`) |
| adjust_index | text | retainer: `none`, `ipc`, `usd`, `fixed_pct` |
| adjust_every_months | int null | cada cuántos meses se ajusta el fee |
| adjust_pct | numeric(6,2) null | para `fixed_pct` |
| next_adjust_on | date null | próxima fecha de ajuste |
| start_on | date | |
| end_on | date null | retainer: fin del contrato (renovación); one_off: entrega |
| owner_id | uuid null | → member: responsable **principal** |
| co_owner_id | uuid null | → member: segundo responsable, opcional (ver «Responsables del proyecto») |
| archived_at | timestamptz null | |

### project_fee — historial de fees de un retainer (ajustes)
`project_id`, `effective_on date` (día 1 del mes desde el que vale), `fee_cents`, `reason text` (`alta`, `ajuste IPC`, `renegociación`…).
El fee de un período = el de la fila con mayor `effective_on ≤ período`. Al crear un retainer se inserta la primera fila con `start_on`.
Un ajuste (`apply_fee_adjustment`) suma una fila; no reemplaza la de un mes que ya tiene. Corregir un monto mal cargado cambia el `fee_cents` de una
fila existente (`correct_project_fee`, o el UPDATE de `project.fee_cents` desde Datos: ver «Corregir el fee»).

### project_fee_correction — registro de correcciones de fee
`project_id`, `fee_id` (el tramo de `project_fee` corregido; null en un puntual), `field` (`fee_cents` | `hourly_rate_cents` | `currency`), `effective_on`
(primer mes del tramo; null en un puntual = todo el proyecto), `old_cents`, `new_cents`, `old_currency`, `new_currency` (la moneda de cada valor; en
`currency`, un cambio de moneda sin cambio de monto, con los montos en null), `note` (≤ 200), `member_id` (quién), `created_at` (cuándo).
Lo escriben solo disparadores (`z_project_fee_correction_log`: cada cambio de `project_fee.fee_cents`, del precio o la tarifa de un puntual y de la
moneda, también desde Datos o la API); se lee con `proyectos:fees`. Sin INSERT/UPDATE/DELETE desde la API. La moneda llega con `20261222000200_fee_inline`.

### task
| columna | tipo | notas |
|---|---|---|
| project_id | uuid null | |
| client_id | uuid null | se completa desde el proyecto (trigger) |
| title | text | 1–200 |
| description | text null | |
| status | text | `pending`, `approved` (desde 20261210000100), `in_progress`, `review`, `done` (Pendiente → Aprobada → En curso → En revisión → Terminada) |
| review_version | bigint | se inicia en 0 y la base la incrementa en cada edición. Para pedir cambios se usa la versión con la que se abrió la revisión |
| priority | text | `urgent`, `high`, `normal`, `low` |
| assigned_to | uuid null | → member |
| start_date, end_date | date | end ≥ start |
| estimate_minutes | int null | |
| position | double precision | orden dentro de la columna |
| out_of_scope | bool | default false: pedido fuera de alcance (para medir sobreservicio) |
| created_by | uuid | → member |
| done_at | timestamptz null | |
| approved_at | timestamptz null | cuándo **entró** a `approved` (lo fija la base; se conserva después y se limpia si vuelve a `pending`). Desde 20261210000100 |
| approved_by | uuid null | → member: quien la aprobó (lo fija la base). Aprobar pide `tareas:manage` |

### time_entry
| columna | tipo | notas |
|---|---|---|
| member_id | uuid | → member; sin `horas:manage_all` solo el propio |
| project_id | uuid | obligatorio |
| task_id | uuid null | → task, `ON DELETE SET NULL` |
| date | date | |
| minutes | int | 1–1440 |
| billable | bool | default true |
| note | text null | |
| cost_rate_cents | bigint | **snapshot** del costo/hora de la persona al cargarla (trigger) |
| bill_rate_cents | bigint | snapshot de la tarifa |
| rate_currency | char(3) | snapshot |
| invoice_id | uuid null | si se facturó (proyectos por hora) |

El cronómetro vive en el navegador (`localStorage`): al pararlo se crea la entrada.

**Privacidad de costos:** `cost_rate_cents` y `bill_rate_cents` de `time_entry` **no** se pueden leer directamente (privilegios de columna: `authenticated` solo tiene `SELECT` sobre las demás columnas).
Los totales de horas y costos se leen con `project_usage(...)`, que devuelve `labor_cents` solo a quien tiene `finanzas:view`. Las horas sueltas (`time_entry` con RLS) siguen siendo: las propias con `horas:own`, todas con `horas:view_all`.

### expense
`client_id null`, `project_id null`, `kind` ∈ `freelancer`, `tool`, `ad_spend`, `other`, `description`, `supplier text null`, `date`,
`amount_cents`, `currency`, `fx_rate`, `pass_through bool` (pauta u otro gasto que se paga en nombre del cliente y se le re-factura: **no** es ingreso ni costo de la agencia),
`rebillable bool` (se le cobra al cliente), `invoice_id uuid null` (si ya se re-facturó).

### invoice
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | |
| number | int null | correlativo interno por agencia, lo asigna `issue_invoice` (null en borrador y en las facturas históricas importadas) |
| external_number | text null | número de una factura emitida en otro sistema (importada, ver «Importación de datos»). Único por agencia sin distinguir mayúsculas; solo lo escribe `import_rows`. Emitida ⇒ `number` o `external_number` |
| status | text | `draft`, `issued`, `paid`, `void`. «Vencida» no es un estado: es `issued` con `due_date < hoy` y saldo > 0 |
| issue_date | date null | |
| due_date | date null | |
| currency | char(3) | |
| fx_rate | numeric(18,6) | a moneda base, al emitir |
| subtotal_cents, tax_cents, total_cents | bigint | `total = subtotal + tax`; los recalcula un trigger desde las líneas |
| tax_pct | numeric(5,2) | 21, 10.5, 0… |
| fiscal_type | text | `A`, `B`, `C`, `E`, `none` |
| fiscal_number | text null | número del comprobante fiscal (`00003-00001234`): de ARCA al autorizar, o carga manual |
| cae | text null | CAE: lo copia `arca_service` al autorizar en ARCA (y entonces no se cambia desde el navegador) o se carga a mano |
| notes | text null | |
| paid_cents | bigint | suma de cobros (trigger) |
| paid_at | timestamptz null | cuando `paid_cents ≥ total_cents` |

### billing_entity — entidades facturadoras (migración 20261115000100)
Razones sociales desde las que factura la agencia. `name` (1–120), `legal_name`, `cuit` (11 dígitos), `tax_condition` ∈ `RI`, `MONO`, `EXENTO`, `address`, `city`, `archived_at`.
`gross_income` (text, 1–40: Ingresos Brutos, «Exento»…) y `activity_start` (date, ≥ 1900-01-01), los dos opcionales (migración 20261205000100): son los de
esa entidad en la hoja de la factura; si no los tiene, no se usan los de la agencia.
Las lee quien tiene `facturacion:view`, `facturacion:manage` o `agencia:manage`; las administran `agencia:manage` y `facturacion:manage`.
`invoice.billing_entity_id` (nullable): a nombre de qué entidad es la factura; NULL = la agencia con los datos de `tenant_settings`. Se elige en el borrador y no cambia
una vez emitida (trigger `invoice_entity_lock`). Una entidad con facturas no se borra (FK): se archiva. La numeración interna sigue siendo una por agencia.

### arca_config — factura electrónica por emisor (migración 20261122000100, ver `docs/ARCA.md`)
Una fila por emisor: `billing_entity_id` (NULL = la agencia con los datos de `tenant_settings`; único por agencia), `point_of_sale int` (1–99998),
`export_point_of_sale int null` (1–99998 y distinto de `point_of_sale`: el punto de venta de exportación, para la Factura E; migración 20261206000100),
`environment` ∈ `homologacion` (default), `produccion`, `provider` ∈ `wsfe` (directo con ARCA). Columnas que escribe solo la Edge Function `arca`:
`credentials_set_at` (certificado cargado = «configurado»), `cert_expires_at`, `cert_subject`, `csr_pending_at`, `last_test_at`, `last_test_ok`,
`last_test_message`. Mismos permisos que `billing_entity` (el navegador solo inserta/edita los dos puntos de venta, el ambiente y el proveedor). Cambiar
de ambiente o de proveedor borra el certificado y la última prueba; cambiar cualquiera de los puntos de venta borra la última prueba. El certificado, la clave y el ticket de WSAA están en `private.arca_credential` /
`private.arca_ticket`, cifrados por la Edge Function (AES-GCM con `ARCA_SECRET_KEY`) y sin acceso desde la API.

### arca_document — comprobantes pedidos a ARCA (solo lectura para la app)
`invoice_id`, `config_id`, `kind` ∈ `invoice`, `credit_note` (uno de cada uno por factura), `status` ∈ `pending`, `authorized`, `rejected`, `error`,
`environment`, `provider`, `cuit`, `point_of_sale`, `cbte_tipo` (1/6/11 facturas A/B/C; 3/8/13 notas de crédito; 19 Factura E y 21 su nota de crédito, con el punto de venta de exportación), `cbte_nro` (el último número pedido,
aunque no haya llegado la respuesta: base del reintento sin duplicar), `cbte_fch`, `cae` (14 dígitos), `cae_due`, `qr_url` (RG 4892),
`errors` / `observations` (`[{ code, msg }]` de ARCA), `message` (resumen en español), `reason` (motivo de la nota de crédito), `attempts`,
`attempted_at`, `authorized_at`. La leen `facturacion:view` y `facturacion:manage`; la escribe solo `arca_service`.
Al autorizar una factura se copian `fiscal_number` y `cae` a `invoice`; al autorizar una nota de crédito, la factura pasa a `void`.
Reglas en `invoice` (disparador `invoice_arca_guard`): con CAE de ARCA, `cae` y `fiscal_number` no se cambian desde el navegador; no se anula una
factura con CAE de producción sin nota de crédito autorizada, ni una con la emisión en curso o sin confirmar (`error` con número pedido).

### invoice_line
`invoice_id`, `description`, `quantity numeric(12,2)`, `unit_cents bigint`, `amount_cents bigint` (= round(quantity × unit)),
`project_id null`, `period date null` (retainer: mes facturado), `expense_id null` (re-facturación), `kind` ∈ `fee`, `hours`, `expense`, `other`.
`line_no integer null` indica el orden del editor desde 1. Los documentos anteriores y los creados por otros flujos pueden no tener posición.
Un mismo `(project_id, period)` de tipo `fee` no puede estar en dos facturas no anuladas (índice único parcial).

### payment — cobro de una factura
`invoice_id`, `date`, `amount_cents` (en la moneda de la factura), `currency` (= la de la factura), `fx_rate` (del día del cobro: diferencia de cambio),
`method` ∈ `transfer`, `cash`, `card`, `mercadopago`, `check`, `other`, `reference text null`, `note text null`, `idempotency_key uuid unique`.

### fx_rate — tipos de cambio de la agencia
`currency char(3)`, `on_date date`, `rate numeric(18,6)` (unidades de moneda base por 1 unidad de `currency`), `source text` (`BNA`, `MEP`, `manual`).
Para convertir un monto de una fecha se usa la última cotización con `on_date ≤ fecha`. Único `(tenant_id, currency, on_date)`.

### alert_state — estado por persona de las alertas calculadas
`member_id`, `event_key text`, `read_at timestamptz null`, `snoozed_until timestamptz null`. Único `(member_id, event_key)`.

### app_log, bug_report — consola de desarrollo

## Funciones (RPC)

Todas validan tenant y permisos adentro. Ninguna se le concede a `anon`.

| función | permiso | qué hace |
|---|---|---|
| `create_agency(p_name text, p_member_name text, p_profile jsonb default null) → uuid` | usuario autenticado sin agencia | crea tenant, tenant_settings, los 5 roles de fábrica y el member dueño (`is_owner`); con perfil guarda `agency_profile` y fija `enabled_modules` (migración 20261117000100) |
| `effective_permissions() → text[]` | autenticado | permisos efectivos de quien llama |
| `current_context() → jsonb` | autenticado | `{ member: {...}, tenant: {...}, settings: {...}, permissions: [...] }` |
| `request_task_changes(p_task_id uuid, p_version bigint, p_message text, p_position double precision) → task` | tareas:manage | bloquea la revisión vigente, guarda el comentario con la mención y devuelve la tarea a En curso para una persona o Pendiente para un agente. Los agentes no pueden aprobar ni terminar tareas |
| `agency_profitability(p_from date, p_to date, p_client_id uuid default null, p_project_id uuid default null) → jsonb` | finanzas:view | hasta 36 meses completos de la agencia, de un cliente (requiere clientes:view) o de un proyecto (requiere proyectos:view y proyectos:fees). Devuelve `currency` y `months` con montos del mes, estimación a la fecha y cotizaciones faltantes por fecha y moneda. Usa la misma función de conversión por registro que Inicio y Reportes |
| `save_invoice_draft(p_invoice_id uuid, p_header jsonb, p_lines jsonb, p_expected_line_ids uuid[]) → uuid` | facturacion:manage | con id nulo crea el borrador. Para editar, bloquea y compara los ids de las líneas que se abrieron. Guarda la cabecera y reemplaza el detalle en orden, con gastos, períodos y totales en la misma transacción. Devuelve el id del borrador |
| `issue_invoice(p_invoice_id uuid) → invoice` | facturacion:manage | borrador → `issued`, asigna `number` (secuencia por tenant, segura con concurrencia), fija `issue_date` (hoy si es null), `due_date` (default +15 días) y `fx_rate` |
| `void_invoice(p_invoice_id uuid, p_reason text) → invoice` | facturacion:manage | `issued` sin cobros → `void` (libera períodos y gastos) |
| `invoice_from_period(p_project_id uuid, p_period date, p_include_expenses boolean default false) → uuid` | facturacion:manage | crea un borrador con la línea `fee` del retainer para ese mes (fee vigente del período) y, si se pide, gastos re-facturables pendientes del cliente |
| `record_payment(p_invoice_id uuid, p_date date, p_amount_cents bigint, p_fx_rate numeric, p_method text, p_reference text, p_note text, p_idempotency_key uuid) → payment` | facturacion:manage | registra un cobro; repetir la misma clave devuelve el mismo cobro; no permite cobrar más que el saldo |
| `delete_payment(p_payment_id uuid)` | facturacion:manage | |
| `apply_fee_adjustment(p_project_id uuid, p_effective_on date, p_fee_cents bigint, p_reason text)` | proyectos:manage | **aumento**: inserta en `project_fee`, actualiza `project.fee_cents` y corre `next_adjust_on`. Si ya hay una fila desde ese mes, falla («Ya hay un fee desde MM/AAAA… usá «Corregir fee»»): no la pisa |
| `correct_project_fee(p_project_id uuid, p_fee_cents bigint, p_fee_id uuid default null, p_note text default null, p_dry_run boolean default false) → jsonb` | proyectos:manage + proyectos:fees | **corrección** de un monto mal cargado, sin crear un ajuste (ver «Corregir el fee»). Devuelve `{ project_id, kind, field, fee_id, from, to, old_cents, new_cents, billed, invoices, currency, dry_run }` (`invoices`: facturas no anuladas del proyecto) |
| `retainer_periods(p_project_id uuid, p_from date, p_to date) → setof jsonb` | proyectos:view | por mes: `{ period, fee_cents, included, rollover_in, available, used, burn_pct, elapsed_pct, pace, invoice_id }` |
| `project_usage(p_from date, p_to date, p_project_ids uuid[] default null) → setof jsonb` | proyectos:view o tareas:view | horas agregadas de **todo el equipo** (sin importar `horas:view_all`): una fila por `(project_id, task_id, member_id, period, rate_currency)` con `{ project_id, task_id, member_id, period, minutes, billable_minutes, labor_cents, rate_currency }`. `labor_cents` = Σ round(minutes × cost_rate_cents ÷ 60) solo con `finanzas:view` (si no, null). Es lo que usan Clientes, Proyectos, Tareas e Inicio para consumo, presupuestos y rentabilidad: en el front las filas se convierten con `A.usageToEntries(rows)` (parte cada fila en facturable / no facturable sin perder centavos) y se pasan a las funciones de `js/data/agency.js` como si fueran horas |
| `agency_metrics(p_month date) → jsonb` | finanzas:view | lo que muestra Inicio (ver «Métricas») |
| `current_alerts() → setof jsonb` | autenticado | alertas calculadas para quien llama (ver «Alertas»), con su `alert_state`. Cada fila: `{ event_key, rule, severity, title, detail, entity_type, entity_id, created_at, read_at, snoozed_until }` (los mismos textos que `js/data/alerts.js`) |
| `set_alert_state(p_event_key text, p_read bool, p_snoozed_until timestamptz)` | autenticado | upsert en `alert_state` de quien llama |
| `log_client_event(...)`, `submit_bug_report(...)` | autenticado | consola de desarrollo |

Edge Function `invite-member` (service role, verifica `equipo:manage`): crea la cuenta de auth y el `member` juntos o nada, y manda el correo de invitación.

`arca_service(p_action text, p_tenant uuid, p_args jsonb) → jsonb` (**solo `service_role`**, DEFINER): la puerta de la Edge Function `arca`, que antes
valida con `current_context` de la persona su agencia y `facturacion:manage` (o `agencia:manage` para configurar). Acciones: `config`, `credentials`,
`put_ticket`, `set_pending_key`, `set_certificate`, `clear_credentials`, `test_result`, `begin` (valida y deja el comprobante en `pending`; para la
Factura E usa `export_point_of_sale` y falla si falta), `mark_number`, `finish`. Ver `docs/ARCA.md`.

## Métricas (las mismas en `js/data/agency.js` y en `agency_metrics`)

- **Período de un retainer** (mes `P`): `incluidas = hours_budget_minutes`; `rollover_in` = según `rollover` (ver `agency.rolloverIn`);
  `disponibles = incluidas + rollover_in`; `usadas = Σ minutes` de `time_entry` del proyecto con `date` en `P`;
  `consumo % = usadas ÷ disponibles` (null si no hay disponibles pero sí usadas: en JS es ∞; el ritmo es `over`); `ritmo` = consumo % comparado con el % del mes transcurrido: `ok` / `warn` (≥ burn_warn_pct o > tiempo transcurrido + 15 pp) / `over` (≥ burn_crit_pct).
- **Ingreso reconocido** de un mes (en moneda de reporte): retainers activos → fee del período; one_off `fixed` → precio ÷ meses de duración (lineal entre `start_on` y `end_on`); `hourly` → minutos facturables × tarifa ÷ 60; `capped` → como `hourly` con tope.
  Nunca se suman `expense.pass_through`.
- **Costo de entrega** = Σ (`minutes` ÷ 60 × `cost_rate_cents`) + gastos no pass-through del cliente/proyecto en el mes.
- **Margen** = ingreso − costo; **margen %** = margen ÷ ingreso.
- **Tarifa efectiva** = ingreso ÷ horas cargadas.
- **MRR** de un mes = Σ fee vigente de los retainers que **cuentan** ese mes, convertido a moneda de reporte. Un retainer cuenta (`agency.retainerCounts`) si corre en el mes (`start_on ≤ mes ≤ end_on`) y: `active` → sí; `cancelled`/`done` → sí en los meses que corrió (necesita `end_on`); `paused` → solo en meses anteriores al actual. El mismo criterio vale para el ingreso reconocido de retainers. Así el historial incluye a los clientes que se fueron.
- **Utilización** = minutos cargados ÷ capacidad del período (`weekly_capacity_minutes` × semanas hábiles); **billable %** = minutos facturables ÷ capacidad.
- **Cobranzas**: por cobrar = Σ (total − cobrado) de facturas `issued`; vencido = las de `due_date < hoy`.
- Los clientes `is_internal` (y sus proyectos) quedan fuera de ingresos, margen, MRR y churn; sus horas cuentan como capacidad usada no facturable.
- **Churn** del mes = clientes que pasaron a `churned` en el mes ÷ clientes activos al inicio del mes.

## Forma de `agency_metrics(p_month)` (la consume Inicio; la demo arma lo mismo con `js/data/agency.js`)

Montos en centavos de `report_currency`; minutos enteros; porcentajes 0–100 (null si no hay base). Sin clientes internos.

```json
{
  "month": "2026-11-01", "currency": "USD", "missing_fx": false,
  "mrr_cents": 0, "mrr_prev_cents": 0, "active_retainers": 0, "active_clients": 0,
  "revenue_cents": 0, "cost_cents": 0, "margin_cents": 0, "margin_pct": 0,
  "receivable_cents": 0, "overdue_cents": 0, "collected_cents": 0,
  "utilization_pct": 0, "billable_pct": 0, "churn_pct": 0,
  "mrr_series": [{ "period": "2025-12-01", "mrr_cents": 0 }],
  "clients": [{ "client_id": "…", "name": "…", "revenue_cents": 0, "cost_cents": 0, "margin_cents": 0, "margin_pct": 0, "minutes": 0 }],
  "retainers": [{ "project_id": "…", "client_id": "…", "name": "…", "client_name": "…", "owner_id": "…", "co_owner_id": null, "period": "2026-11-01", "fee_cents": 0, "currency": "ARS",
                  "included": 0, "rollover_in": 0, "available": 0, "used": 0, "burn_pct": 0, "elapsed_pct": 0, "pace": "ok" }],
  "team": [{ "member_id": "…", "name": "…", "capacity": 0, "logged": 0, "billable": 0, "utilization_pct": 0, "billable_pct": 0 }]
}
```

- `mrr_series`: los 12 meses que terminan en `p_month`. `revenue/cost/margin`: del mes `p_month` (`profitability` de todos los proyectos no internos).
- `receivable_cents` = saldo de facturas `issued` (convertido con la cotización del día); `overdue_cents` = las vencidas; `collected_cents` = cobros con `date` en el mes.
- `utilization_pct`/`billable_pct` y `team`: últimos 30 días hasta hoy (o el mes completo si `p_month` es pasado). `retainers`: los activos en el mes, más riesgosos primero.

## Alertas (calculadas, no se guardan; `event_key` estable para leído/pospuesto)

| clave | cuándo | severidad | a quién |
|---|---|---|---|
| `burn_warn:<project>:<period>` | consumo ≥ burn_warn_pct o ritmo `warn` | warning | responsables del proyecto (`owner_id` o `co_owner_id`) + `proyectos:manage` |
| `burn_over:<project>:<period>` | consumo ≥ burn_crit_pct | critical | ídem |
| `budget_over:<project>` | one_off: horas ≥ presupuesto | warning/critical | ídem |
| `invoice_overdue:<invoice>` | `issued`, saldo > 0, `due_date + gracia < hoy` | warning (> 30 días: critical) | `facturacion:view` |
| `period_unbilled:<project>:<period>` | retainer activo, mes anterior sin factura de fee | warning | `facturacion:manage` |
| `timesheet_missing:<member>:<week>` | la persona cargó < 50 % de su capacidad en los últimos `timesheet_missing_days` días hábiles | info | la persona |
| `contract_ending:<project>` | retainer con `end_on` en ≤ contract_notice_days | warning | responsables + `proyectos:manage` |
| `fee_adjust_due:<project>:<next_adjust_on>` | `next_adjust_on` en ≤ adjust_notice_days o pasada | warning | responsables + `proyectos:manage` |
| `task_overdue:<task>` | tarea no `done` con `end_date < hoy` | info | responsable |
| `onboarding_stuck:<client>` | cliente `onboarding` hace > 14 días con ítems pendientes | warning | owner del cliente + `clientes:manage` |

---

# Fase 2: Comercial, Propuestas, Contenidos, Portal, Capacidad y Reportes

Mismas convenciones que arriba (id, tenant_id, created_at, RLS, centavos, minutos, `same_tenant`). Permisos nuevos en `js/rbac.js`:
`crm:view`, `crm:manage`, `contenidos:view`, `contenidos:manage`, `capacidad:manage`. La migración agrega a cada rol con `preset` los permisos nuevos que trae su preset en `PRESETS`
(nunca quita nada: si la agencia editó el rol, se respeta lo que tiene).

## Cambio a tabla existente

### activity
`client_id` pasa a `uuid null` y se agrega `deal_id uuid null` (→ deal, `ON DELETE SET NULL`). CHECK: **al menos uno** de los dos.
Las notas de una oportunidad se guardan acá con `deal_id`; al ganarla con cliente (`win_deal` o `accept_proposal`), se completa `client_id` en sus actividades (quedan con los dos): así el historial comercial aparece en la ficha del cliente.
Permiso: actividades de cliente con `clientes:*`; de oportunidad con `crm:*`.

## Tablas nuevas

### deal — oportunidad comercial
| columna | tipo | notas |
|---|---|---|
| title | text | «Retainer de performance», 2–200 |
| client_id | uuid null | si es un cliente existente (upsell); null = prospecto nuevo |
| company_name | text null | obligatorio si client_id es null |
| contact_name, contact_email, contact_phone | text null | |
| source | text | `referral`, `web`, `ads`, `outbound`, `event`, `partner`, `other` |
| stage | text | `lead`, `qualified`, `proposal`, `negotiation`, `won`, `lost` |
| value_cents | bigint | valor estimado |
| currency | char(3) | |
| value_kind | text | `monthly` (fee mensual) o `one_off` |
| probability | int | 0–100; default por etapa: lead 10, qualified 25, proposal 50, negotiation 75, won 100, lost 0 |
| expected_close_on | date null | |
| owner_id | uuid null | → member |
| position | double precision | orden en la columna del tablero |
| lost_reason | text null | obligatorio al pasar a `lost` (`precio`, `timing`, `competencia`, `sin respuesta`, `alcance`, `otro` + texto libre) |
| won_at, lost_at | timestamptz null | |
| last_activity_at | timestamptz null | se actualiza al cargar una activity del deal (trigger) |
| notes | text null | |
| archived_at | timestamptz null | |

**Pipeline ponderado** = Σ value × probability ÷ 100 de los deals abiertos (para `monthly` se muestra como MRR potencial).

### proposal — propuesta / presupuesto
| columna | tipo | notas |
|---|---|---|
| deal_id | uuid null | |
| client_id | uuid null | (o el del deal) |
| number | int | correlativo por agencia, lo asigna la base al crear (concurrencia segura) |
| title | text | |
| status | text | `draft`, `sent`, `viewed`, `accepted`, `rejected`, `expired` («vencida» se calcula: `sent`/`viewed` con `valid_until < hoy` → se muestra `expired`; la base la marca al consultarla o al intentar aceptarla) |
| currency | char(3) | |
| valid_until | date null | default emisión + 15 días |
| intro | text null | texto de presentación (markdown simple: párrafos y listas) |
| terms | text null | condiciones (forma de pago, ajuste, permanencia) |
| tax_pct | numeric(5,2) | 0 por defecto (los precios de propuesta suelen ir «+ IVA») |
| monthly_cents | bigint | Σ ítems `retainer` (trigger) |
| one_off_cents | bigint | Σ ítems `one_off` (trigger) |
| sent_at, viewed_at, accepted_at, rejected_at | timestamptz null | |
| accepted_by_name, accepted_by_email | text null | quien aceptó desde el link |
| reject_reason | text null | |
| converted_at | timestamptz null | cuando se crearon cliente/proyectos |

### proposal_item
`proposal_id`, `position int`, `kind` ∈ `retainer`, `one_off`, `title`, `description null`, `quantity numeric(12,2)` (default 1), `unit_cents`, `amount_cents` (= round(quantity × unit)),
`hours_minutes int null` (retainer: horas incluidas por mes; one_off: presupuesto de horas), `rollover` (retainer, como `project.rollover`, default `none`),
`adjust_index` (retainer, default `none`), `adjust_every_months int null`, `duration_months int null` (retainer: permanencia mínima → `end_on` del proyecto).

**Cliente nuevo desde una oportunidad** (`win_deal` y `accept_proposal`, la misma regla): `name` = company_name del deal (o título), `status onboarding`, `health good`, `tax_condition CF`, `country AR`, `currency` del deal (o de la propuesta), owner = owner del deal, `notes` = notas del deal + «Completar los datos fiscales (CUIT y condición frente al IVA).»; si el deal tiene contacto, se crea como contacto principal.

**Conversión** (`accept_proposal`): en una transacción, si no hay cliente se crea (regla de arriba);
por cada ítem se crea un `project`: `retainer` → `kind retainer`, `fee_cents = amount_cents`, `hours_budget_minutes`, `rollover`, `adjust_*`, `start_on` = día 1 del mes siguiente (o de este mes si se acepta antes del día 10),
`end_on` = start + duration_months − 1 día; `rollover capped` → `rollover_cap_minutes` = las horas del mes; `adjust_index` ≠ none sin frecuencia → cada 3 meses; `next_adjust_on` = start + `adjust_every_months` meses; `one_off` → `kind one_off`, `pricing fixed`, `fee_cents = amount_cents`, `hours_budget_minutes`, `start_on` = hoy.
El deal (si hay) pasa a `won` con `won_at` y `client_id`; la propuesta a `accepted` con `converted_at`. No se puede aceptar dos veces ni una vencida o rechazada.

### content_item — pieza del calendario de contenidos
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | |
| project_id | uuid null | |
| title | text | |
| channel | text | `instagram`, `facebook`, `tiktok`, `linkedin`, `x`, `youtube`, `blog`, `email`, `ads`, `other` |
| format | text | `post`, `carousel`, `reel`, `story`, `video`, `article`, `newsletter`, `ad`, `other` |
| publish_on | date null | fecha prevista |
| publish_time | time null | |
| status | text | `idea`, `in_progress`, `internal_review`, `client_review`, `changes_requested`, `approved`, `scheduled`, `published` |
| copy | text null | texto de la pieza |
| asset_url | text null | link (https) a Drive / Canva / Figma |
| assigned_to | uuid null | → member |
| task_id | uuid null | → task (`ON DELETE SET NULL`) |
| sent_to_client_at | timestamptz null | al pasar a `client_review` |
| approved_at | timestamptz null | |
| approved_by_name | text null | nombre de quien aprobó (cliente desde el link o persona de la agencia) |
| published_url | text null | |
| published_at | timestamptz null | cuándo se publicó de verdad (migración 20261208000100). Lo fija la base: al pasar a `published`, ahora; mientras siga publicada no cambia (no se edita a mano); si deja de estarlo, null. Una fila nueva ya publicada (ejemplo, importación) toma la que trae o su horario programado, nunca en el futuro |

Transiciones permitidas (`TRANSITIONS` en `js/modules/content.js`; la base valida las mismas): idea → in_progress · in_progress → idea, internal_review · internal_review → in_progress, client_review · client_review → approved, changes_requested, internal_review · changes_requested → in_progress, internal_review, client_review · approved → scheduled, published, in_progress, client_review · scheduled → published, approved · published → (final). Sin `contenidos:manage`, la persona asignada solo puede mover su pieza **a** `in_progress` o `internal_review` (desde un estado que lo permita).
Reglas: `client_review` → `approved` o `changes_requested` (desde el link del cliente o desde la app con `contenidos:manage`); editar `copy`/`asset_url` de una pieza `approved` la vuelve a `internal_review` (trigger) y borra la aprobación.

### content_comment
`content_item_id` (→ `ON DELETE CASCADE`), `member_id uuid null` (si lo escribió alguien de la agencia), `author_name text` (el del cliente desde el link),
`kind` ∈ `comment`, `approval`, `changes`, `body text null` (obligatorio en `changes` y `comment`).

### share_link — links privados para el cliente (sin login)
| columna | tipo | notas |
|---|---|---|
| kind | text | `proposal` (una propuesta), `content` (aprobación de contenidos de un cliente), `portal` (portal del cliente) |
| client_id | uuid null | obligatorio en `content` y `portal` |
| proposal_id | uuid null | obligatorio en `proposal` |
| token | text unique | 32 bytes aleatorios en base64url (lo genera la base: `create_share_link`) |
| label | text null | |
| expires_at | timestamptz null | default: proposal = valid_until; content/portal = null (no vence) |
| revoked_at | timestamptz null | |
| last_viewed_at | timestamptz null | |
| view_count | int | default 0 |
| created_by | uuid | → member |

URL pública: `<origen>/portal.html#t=<token>` (el token va en el `#`: no viaja en logs del servidor ni en el Referer).
Permisos para crear/revocar: proposal → `crm:manage`; content → `contenidos:manage`; portal → `clientes:manage`. El portal además se ve, copia y crea (si no hay uno activo) con `clientes:portal`: ver «Compartir el portal del cliente».

### kpi_snapshot — KPIs de performance por cliente y mes

Las cargas manuales tienen prioridad. Desde `20261224001100`, `connection_service` entrega una revisión al iniciar cada sincronización de Search Console, GA4, Google Ads y Meta Ads. Recibe observaciones por cuenta y mes. La tabla `private.kpi_observation` se identifica por `tenant_id, provider, external_id, period`. Se normaliza la cuenta externa para deduplicar accesos desde distintas conexiones. La moneda es un atributo de la observación y puede corregirse. Una respuesta vieja no reemplaza una más reciente.

El agregado por cliente, canal y período espera a tener datos de todas las cuentas asignadas. Si las monedas son incompatibles o falta la moneda de un importe, conserva las métricas sin dinero y deja en `null` los importes afectados. Una reasignación recalcula ambos clientes. Al desconectar se conserva la historia.
`client_id`, `period date` (día 1), `channel` ∈ `meta`, `google`, `tiktok`, `linkedin`, `seo`, `email`, `other`, `spend_cents bigint null`, `currency`, `impressions bigint null`, `clicks bigint null`,
`leads int null`, `conversions int null`, `revenue_cents bigint null` (ventas atribuidas), `notes null`. Único `(client_id, period, channel)`. Permisos: ver con `clientes:view`, cargar con `clientes:manage`.
Derivados (`js/data/agency.js` → `kpiDerived`): CTR = clicks ÷ impressions; CPC = spend ÷ clicks; CPL = spend ÷ leads; CPA = spend ÷ conversions; ROAS = revenue ÷ spend (null si el divisor es 0 o null).

### allocation — planificación de capacidad
`member_id`, `project_id`, `week_start date` (siempre lunes, CHECK), `minutes int` (0–10080), `note null`. Único `(member_id, project_id, week_start)`.
Ver con `equipo:view` (o la propia), editar con `capacidad:manage`. **Sobreasignación** de una persona en una semana = Σ minutes > `weekly_capacity_minutes`.

## Funciones nuevas (RPC)

| función | permiso | qué hace |
|---|---|---|
| `move_deal(p_deal_id uuid, p_stage text, p_position double precision, p_lost_reason text default null) → deal` | crm:manage | cambia etapa/orden, fija probability por defecto si no se tocó, `won_at`/`lost_at`; `lost` exige motivo |
| `win_deal(p_deal_id uuid, p_position double precision, p_create_client boolean) → jsonb` | crm:manage + (si crea cliente) clientes:manage | en una transacción: `won` y, si `p_create_client` y no tiene cliente, crea el cliente (regla «Cliente nuevo desde una oportunidad») y lo vincula. Devuelve `{ deal, client }` |
| `send_proposal(p_proposal_id uuid) → share_link` | crm:manage | `draft` → `sent` (`sent_at`, `valid_until` default), crea (o devuelve el vigente) link `proposal`; deal a `proposal` si estaba antes |
| `accept_proposal(p_proposal_id uuid, p_name text, p_email text) → jsonb` | crm:manage | conversión (ver arriba). Devuelve `{ client_id, project_ids: [] }` |
| `reject_proposal(p_proposal_id uuid, p_reason text)` | crm:manage | |
| `duplicate_proposal(p_proposal_id uuid) → uuid` | crm:manage | nueva versión en `draft` con los mismos ítems |
| `set_content_status(p_item_id uuid, p_status text, p_comment text default null) → content_item` | contenidos:manage (o asignado para `in_progress`/`internal_review`) | valida transiciones; `client_review` fija `sent_to_client_at`; `approved` fija `approved_at`/`approved_by_name` = nombre de quien llama |
| `create_share_link(p_kind text, p_client_id uuid, p_proposal_id uuid, p_label text, p_expires_at timestamptz) → share_link` | según kind | genera el token |
| `revoke_share_link(p_id uuid)` | según kind | |
| `agency_reports(p_from date, p_to date) → jsonb` | finanzas:view | ver «Reportes» |
| **`portal_get(p_token text) → jsonb`** | **anon** (por token) | ver «Portal» |
| **`portal_act(p_token text, p_action text, p_payload jsonb) → jsonb`** | **anon** (por token) | ver «Portal» |

**Seguridad del portal (las únicas funciones con EXECUTE para `anon`):** `SECURITY DEFINER`, `search_path` fijo; buscan el link por token (comparación exacta, índice único),
rechazan vencidos/revocados con el mismo error genérico («Este link no existe o ya no está disponible.»), suman `view_count`/`last_viewed_at`, limitan acciones a 30 por hora por link,
validan el payload (largos máximos: nombre 120, comentario 2000) y solo tocan entidades del cliente/propuesta del link. Nunca devuelven costos, horas por persona, márgenes ni datos de otros clientes.

## Portal: forma de `portal_get`

```json
{
  "kind": "portal|content|proposal",
  "agency": { "name": "…", "logo_url": null, "legal_name": "…", "cuit": "…" },
  "client": { "id": "…", "name": "…" },
  "proposal": { "id": "…", "number": 12, "title": "…", "status": "sent", "currency": "USD", "valid_until": "2026-11-20", "intro": "…", "terms": "…", "tax_pct": 0,
                "monthly_cents": 0, "one_off_cents": 0, "items": [{ "kind": "retainer", "title": "…", "description": "…", "quantity": 1, "unit_cents": 0, "amount_cents": 0, "hours_minutes": 1200, "duration_months": 6 }],
                "accepted_at": null, "accepted_by_name": null },
  "content": [{ "id": "…", "title": "…", "channel": "instagram", "format": "reel", "publish_on": "2026-11-10", "publish_time": "18:00", "status": "client_review",
                "copy": "…", "asset_url": "…", "approved_at": null, "approved_by_name": null, "comments": [{ "author": "…", "from_agency": false, "kind": "comment", "body": "…", "created_at": "…" }] }],
  "projects": [{ "id": "…", "name": "…", "kind": "retainer", "period": "2026-11-01", "included": 1200, "used": 600, "available": 1200, "status": "active" }],
  "invoices": [{ "id": "…", "number": 54, "fiscal_type": "A", "fiscal_number": "…", "issue_date": "…", "due_date": "…", "currency": "USD", "total_cents": 0, "balance_cents": 0, "status": "issued|overdue|partial|paid" }],
  "kpis": [{ "period": "2026-10-01", "channel": "meta", "spend_cents": 0, "currency": "ARS", "impressions": 0, "clicks": 0, "leads": 0, "conversions": 0, "revenue_cents": 0 }]
}
```

- `proposal` solo en kind `proposal`. Si la propuesta todavía no tiene cliente, `client` = `{ id: null, name: <company_name del deal o título> }`. Abrir un link de una propuesta `sent` la pasa a `viewed` (con `viewed_at`).
- `comments[].from_agency` = true si lo escribió alguien de la agencia (`member_id` no nulo); `author` = nombre de la persona o `author_name`. `content`: piezas del cliente en `client_review`, `changes_requested` y las `approved`/`scheduled`/`published` de los últimos 30 días y próximos 60 (kind `content` y `portal`).
- `projects`, `invoices` (`issued`/`paid` de los últimos 6 meses) y `kpis` (últimos 6 meses): solo en kind `portal`. Los proyectos muestran horas del mes (no costos ni personas).

Acciones de `portal_act`: `proposal_accept { name, email }` → `accept_proposal`; `proposal_reject { reason }`; `content_approve { item_id, name }`;
`content_changes { item_id, name, comment }`; `content_comment { item_id, name, comment }`. Devuelven el `portal_get` actualizado.

Textos de las alertas de Fase 2: los de `js/data/alerts.js` (la base los replica igual que en Fase 1).

## Reportes: forma de `agency_reports(p_from, p_to)` (moneda de reporte, sin internos)

```json
{
  "currency": "USD", "missing_fx": false,
  "months": [{ "period": "2026-06-01", "revenue_cents": 0, "cost_cents": 0, "margin_cents": 0, "margin_pct": 0,
               "mrr_cents": 0, "mrr_new_cents": 0, "mrr_expansion_cents": 0, "mrr_contraction_cents": 0, "mrr_churned_cents": 0,
               "clients_start": 0, "clients_lost": 0, "churn_pct": 0, "logged_minutes": 0, "billable_minutes": 0, "realization_pct": 0 }],
  "clients": [{ "client_id": "…", "name": "…", "status": "active", "started_on": "…", "months_active": 0, "revenue_cents": 0, "margin_cents": 0, "margin_pct": 0,
                "ltv_cents": 0, "avg_mrr_cents": 0, "overservice_minutes": 0 }],
  "members": [{ "member_id": "…", "name": "…", "logged_minutes": 0, "billable_minutes": 0, "cost_cents": 0, "billable_value_cents": 0, "realized_cents": 0 }],
  "pipeline": { "open_count": 0, "open_cents": 0, "weighted_cents": 0, "won_count": 0, "won_cents": 0, "lost_count": 0, "win_rate_pct": 0, "avg_days_to_close": 0 }
}
```

Definiciones (las mismas funciones de `js/data/agency.js`):
- **Movimientos de MRR** (`mrrMovements`) por mes vs el anterior, por cliente: nuevo (no tenía MRR y ahora sí), expansión (subió), contracción (bajó sin llegar a 0), churned (pasó a 0).
- **Realización** = valor facturado (ingreso reconocido del mes) ÷ valor estándar de las horas (Σ minutes × `bill_rate_cents` ÷ 60), en %.
- `realized_cents` (por persona) = el ingreso de cada proyecto y mes repartido según el valor estándar de las horas facturables de cada persona en ese proyecto y mes; realización por persona = realized ÷ billable_value.
- `months_active` = meses desde `started_on` hasta `churned_on` (o hoy); `avg_mrr` = Σ MRR del cliente en esos meses ÷ months_active.
- **LTV** (por cliente) = Σ margen histórico desde `started_on` (no proyectado). `avg_mrr` = promedio de su MRR en los meses activos.
- **Sobreservicio** = minutos cargados en meses de retainer por encima de las horas disponibles, más horas de tareas `out_of_scope`.
- **Pipeline**: abiertos (no won/lost, no archivados), ponderado, ganados/perdidos con `won_at`/`lost_at` en el rango, win rate = ganados ÷ (ganados + perdidos), días promedio de creación a cierre.

## Alertas nuevas (mismo mecanismo; reglas en `js/data/alerts.js`)

| clave | cuándo | severidad | a quién |
|---|---|---|---|
| `deal_stale:<deal>` | deal abierto sin actividad (`last_activity_at` o `created_at`) hace > 14 días | info | owner del deal (o `crm:manage` si no tiene) |
| `deal_close_overdue:<deal>` | deal abierto con `expected_close_on < hoy` | warning | ídem |
| `proposal_expiring:<proposal>` | `sent`/`viewed` con `valid_until` en ≤ 3 días (o pasada) | warning | owner del deal + `crm:manage` |
| `proposal_viewed:<proposal>` | el cliente la abrió (`viewed_at`) y no respondió hace > 3 días | info | ídem |
| `content_waiting_client:<item>` | `client_review` hace > 3 días hábiles | warning | asignado + owner del cliente (sin asignado: `contenidos:manage`) |
| `content_changes:<item>` | `changes_requested` | warning | asignado |
| `content_due:<item>` | `publish_on` en ≤ 2 días y no está `approved`/`scheduled`/`published` | critical | asignado + owner del cliente (sin asignado: `contenidos:manage`) |
| `overallocated:<member>:<week>` | semana actual o próxima con Σ allocation > capacidad | warning | `capacidad:manage` y la persona |

## Aclaraciones de la implementación (Fase 2)

- Un link puede hacer 30 acciones por hora; las acciones que fallan no cuentan (se deshacen con la transacción). La demo replica esto.
- El `token` de un `share_link` lo leen solo quienes gestionan ese tipo de link (`crm:manage`, `contenidos:manage`, `clientes:manage`) y, los de portal, quien tiene `clientes:portal`: es la llave del cliente.
- Al borrar una oportunidad se borran las actividades que son solo de ella (las que además tienen `client_id` quedan en el cliente).
- `proposal_item.adjust_index` ∈ `none`, `ipc`, `usd` (los ítems no tienen `adjust_pct`); `rollover capped` sin horas → tope 0.
- `accept_proposal` desde la app: nombre opcional. `reject_proposal` desde la app exige un motivo de al menos 3 caracteres; desde el portal es opcional.
- `agency_reports` usa meses completos (hasta 36) y devuelve porcentajes sin redondear (null sin base): el front redondea.
- `agency_metrics.active_retainers` cuenta los retainers que cuentan para el MRR (incluido un cancelado en su último mes); `active_clients` = clientes con `status active` (sin internos).

---

# Estrategia de cliente (Fase 3a)

La estrategia de cada cliente en texto estructurado: negocio, objetivos, público, mensajes, tono, **identidad visual**, pilares de contenido, canales y referentes.
Es la base de los contenidos: Contenidos la muestra como «Guía de marca» al producir una pieza, y el cliente la puede ver (solo lectura) en su portal.
Permisos: **ver** con `clientes:view` o `contenidos:view`; **editar** con `clientes:manage` o `contenidos:manage` (sin permisos nuevos).

### client_strategy (una por cliente; único `client_id`)
| columna | tipo | notas |
|---|---|---|
| client_id | uuid unique | → client (`ON DELETE CASCADE`) |
| status | text | `draft`, `in_review` (enviada al cliente), `approved` |
| approved_at | timestamptz null | |
| approved_by_name | text null | |
| summary | text null | el negocio en pocas líneas: qué vende, a quién, diferencial |
| objectives | text null | objetivos del período y KPIs que se miden |
| audience | text null | público objetivo / buyer personas |
| value_proposition | text null | propuesta de valor y mensajes clave |
| tone_of_voice | text null | tono y personalidad de la marca (cómo habla, ejemplos) |
| visual_style | text null | estilo visual: fotografía, ilustración, composición, filtros |
| brand_colors | jsonb | `[{ "name": "Verde marca", "hex": "#15803D", "usage": "fondos y botones" }]` (hex `#RRGGBB`, máx. 12) |
| typography | jsonb | `[{ "name": "Montserrat", "usage": "títulos", "url": "https://fonts.google.com/…" }]` (máx. 6) |
| assets | jsonb | `[{ "label": "Logo principal (SVG)", "url": "https://drive…" }]` (https, máx. 20): logos, manual de marca, banco de fotos, plantillas |
| dos | text null | lo que sí (una idea por línea) |
| donts | text null | lo que no (una idea por línea) |
| content_pillars | jsonb | `[{ "name": "Producto", "description": "…", "share_pct": 40 }]` (Σ share_pct ≤ 100, máx. 8) |
| channels | jsonb | `[{ "channel": "instagram", "frequency_per_week": 4, "formats": ["reel","carousel"], "notes": "…" }]` (`channel` ∈ los de `content_item.channel`; formats ∈ `content_item.format`) |
| competitors | jsonb | `[{ "name": "…", "url": "https://…", "notes": "…" }]` (máx. 12): competencia y referentes |
| hashtags | text null | |
| notes | text null | |
| version | int | empieza en 1; sube con cada guardado (trigger) |
| updated_by | uuid null | → member |
| updated_at | timestamptz | |
| share_in_portal | bool | default true: el portal del cliente la muestra |
| source_url | text null | URL `https://` investigada del cliente (migración 20261224000100) |
| locale_variant | text | variante regional de redacción, default `es-AR` (`es-AR`, `es-MX`, `es-CO`, `es-ES`, `es-419`, `en-US`, `pt-BR`; migración 20261224000100) |

Los textos aceptan el mismo markdown simple que las propuestas (párrafos y listas con «- »), siempre escapado. Largo máximo por texto: 8000.

### strategy_revision — historial
`client_id`, `version int`, `snapshot jsonb` (la fila completa antes del cambio), `member_id uuid null`, `note text null`, `created_at`.
Un trigger guarda la versión anterior en cada `UPDATE` de `client_strategy` que cambie contenido (no solo `status`). Se conservan las últimas 50 por cliente.

**Completitud** (`js/data/strategy.js` → `strategyCompleteness`): % de secciones con contenido sobre 10 (summary, objectives, audience, value_proposition, tone_of_voice, visual_style, brand_colors, typography o assets, content_pillars, channels).

### RPC
| función | permiso | qué hace |
|---|---|---|
| `save_strategy(p_client_id uuid, p_fields jsonb, p_note text default null) → client_strategy` | clientes:manage o contenidos:manage | upsert validado (hex, https, límites); si estaba `approved` y cambia contenido vuelve a `draft` |
| `set_strategy_status(p_client_id uuid, p_status text) → client_strategy` | ídem | `in_review` / `approved` (con `approved_by_name` = quien llama) / `draft` |
| `restore_strategy(p_client_id uuid, p_version int) → client_strategy` | ídem | vuelve a una versión del historial (crea una versión nueva) |

### Portal
En `portal_get` kind `portal`, nueva clave `strategy` (o null si no hay o `share_in_portal` = false): todos los campos de contenido + `status`, `approved_at`, `version`, `updated_at` (sin `updated_by`, `notes` ni historial).
Nueva acción de `portal_act`: `strategy_approve { name }` (solo si `status = in_review`) → `approved` con `approved_by_name`; `strategy_comment { name, comment }` → se guarda como `activity` del cliente (`kind note`, autor null, texto «Comentario de <nombre> sobre la estrategia: …»).

### Aclaraciones de la implementación (Estrategia)
- La validación también exige `channel` ∈ canales de `content_item`, `formats` ∈ formatos válidos y `frequency_per_week` numérica (0–100) («El canal «x» no es válido.», «El formato «x» no es válido.»).
- Cada `strategy_revision` guarda la versión anterior, con la persona y la nota del cambio que la reemplazó. `share_in_portal` no crea versión.
- El cliente interno no tiene estrategia. Las acciones de estrategia del portal solo valen en links de tipo `portal`.
- El portal muestra la fecha de aprobación, no quién aprobó (`approved_by_name` no se expone).


---

# Correcciones de la auditoría UX (tanda 1, noviembre 2026)

## Archivar y eliminar clientes (migración 20261220000100)

Para sacar duplicados y clientes de prueba. **Archivar es la opción por defecto; borrar, solo cuando no hay historia económica.**

- **Quién:** solo dueño o dirección = `clientes:manage` **y** `agencia:manage` (`CLIENT_ADMIN` en `js/modules/clients.js`). Lo valida la base:
  `private.client_guard` rechaza el cambio de `archived_at` sin `agencia:manage` («Solo la dirección de la agencia puede archivar o restaurar
  clientes.», `42501`) y las dos RPC de borrado piden los dos permisos. El account manager sigue creando y editando clientes.
- **Archivar / restaurar** (`client.archived_at`, un `UPDATE` común): no borra nada. El cliente sale de la lista de Clientes (filtro
  «Archivados» para verlo y restaurarlo), de los selectores de cliente de todos los módulos y de las métricas. Sus **proyectos** se tratan
  como archivados mientras el cliente lo esté (`agency.withClientArchive`: no se guarda en el proyecto; en Proyectos aparecen bajo
  «Archivados», y no se les cargan horas, tareas, gastos ni planificación nuevas). Sus **tareas y contenidos** no se muestran en los
  tableros, listas ni KPIs de Tareas y Contenidos, salvo que se elija ese cliente en el filtro de clientes (figura como «(archivado)»).
  Las facturas y los reportes históricos no cambian. El link del portal de un cliente archivado deja de responder (ya era así).
- **Eliminar** = `delete_client(p_id, p_confirm_name) → jsonb`, todo o nada. Un `DELETE` directo sobre `client` desde la API falla siempre (`42501`).
  - Pide escribir el nombre del cliente (`p_confirm_name`, sin distinguir mayúsculas ni espacios de más; si no coincide, `22023`).
  - **No se puede** si el cliente tiene facturas (en cualquier estado, también borradores o anuladas, o una línea de factura sobre uno de sus
    proyectos), horas cargadas en sus proyectos o gastos (`23503`: «No se puede eliminar a «X»: tiene 2 facturas, 5 cargas de horas. Archivalo…»).
    Es la historia económica de la agencia: no se borra; el cliente se archiva. El cliente interno nunca se borra.
  - **Se borra con el cliente:** contactos, accesos, onboarding, actividad, estrategia (y su historial), KPIs, links compartidos, contenidos
    (con sus comentarios), tareas (con sus comentarios) y sus proyectos (con fees, entregables, planificación y tareas del proyecto).
  - **Queda, sin cliente** (`client_id = NULL`): oportunidades, propuestas y cuentas externas de Conexiones.
- **`client_delete_preview(p_id) → jsonb`** (mismos permisos): lo que la interfaz muestra antes de confirmar, y lo que devuelve `delete_client`
  (con `deleted: true`). La demo arma lo mismo con `deleteImpact` (`js/modules/clients.js`):
  `{ client: { id, name, archived }, can_delete, blockers: { invoices, time_entries, expenses }, deletes: { projects, tasks, content_items,
  contacts, accesses, onboarding_items, activities, kpi_snapshots, share_links, strategy }, unlinks: { deals, proposals } }`.
- **Importador:** «Deshacer» una importación sigue borrando los clientes que creó ese lote (`undo_import`, con la RLS de quien llama).
- **MCP:** no tiene herramientas para archivar ni borrar clientes (`update_client` no toca `archived_at`), así que no hay forma de saltear estas reglas por ahí.

## Eliminar oportunidades y propuestas (migración 20261223000200)

Antes una oportunidad solo se podía archivar (aunque la RLS dejaba un `DELETE` directo con `crm:manage`) y una propuesta se borraba con un
`DELETE` directo solo si era borrador. Ahora las dos se eliminan desde su ficha, con el mismo patrón que los clientes: vista previa con
conteos, confirmación y reglas en la base. **Archivar sigue siendo la opción para lo que ya generó negocio.**

- **Quién:**
  - Oportunidades: dueño o dirección = `crm:manage` **y** `agencia:manage` (`CRM_ADMIN` en `js/data/delete.js`), archivadas o no. El account
    manager sigue creando, editando, moviendo y archivando.
  - Propuestas: un **borrador** lo elimina quien tiene `crm:manage` (como hasta ahora); una enviada, vista, rechazada o vencida, solo dueño o
    dirección («Solo la dirección de la agencia puede eliminar una propuesta que ya se envió…», `42501`).
- **Un `DELETE` directo** sobre `deal` o `proposal` desde la API falla siempre (`42501`): disparador `a_deal_guard_delete` y `private.proposal_biud`.
  Las funciones `SECURITY DEFINER` (las RPC de borrado, `remove_sample_data`) y `service_role` pasan.
- **Qué no se borra (decisión):**
  - Una oportunidad **ganada** (`stage = 'won'`): se convirtió en cliente o en proyectos y cuenta en las ventas de Reportes. La confirmación
    lo explica y ofrece **Archivar** (`23503`: «No se puede eliminar «X»: ya se ganó… Archivala…»). Para borrarla igual, primero hay que reabrirla.
  - Una propuesta **aceptada** (`status = 'accepted'` o `converted_at`): de ahí salieron el cliente y sus proyectos; queda como constancia de
    lo que el cliente aceptó. Las propuestas no tienen archivo: la confirmación explica por qué y sugiere cerrar o archivar los proyectos.
  - Si una oportunidad que no está ganada tiene una propuesta aceptada (se reabrió), se puede borrar: la aceptada **queda, sin oportunidad**
    (`deal_id = NULL`, conserva su cliente). Lo mismo la actividad que también es de un cliente: queda en su historial.
- **Se borra con la oportunidad:** su actividad sin cliente y sus propuestas no aceptadas, con ítems y links compartidos (el link que tiene el
  cliente deja de funcionar). **Con la propuesta:** sus ítems y links. Las versiones que salieron de ella quedan como propuestas sueltas
  (`duplicated_from = NULL`). No hay archivos adjuntos: ni oportunidades ni propuestas guardan archivos en Storage.
- **Confirmación:** si se borra algo más que la fila y sus ítems (actividad, propuestas, links), hay que escribir el título (`p_confirm`, sin
  distinguir mayúsculas ni espacios de más; si no coincide, `22023`). Si no, alcanza con confirmar.
- **RPC** (DEFINER, todo o nada; devuelven la vista previa con `deleted: true`):
  - `deal_delete_preview(p_id)` / `delete_deal(p_id, p_confirm = null)`: `{ deal: { id, title, stage, archived }, can_delete, blockers: { won },
    deletes: { activities, proposals, proposal_items, share_links }, unlinks: { client_activities, accepted_proposals }, confirm_required }`.
  - `proposal_delete_preview(p_id)` / `delete_proposal(p_id, p_confirm = null)`: `{ proposal: { id, number, title, status, deal_id }, can_delete,
    blockers: { accepted }, deletes: { items, share_links }, unlinks: { versions }, needs_admin, confirm_required }`.
  - La demo arma lo mismo con `dealDeleteImpact` / `proposalDeleteImpact` (`js/data/delete.js`).
- **MCP:** no tiene herramientas para borrar ni archivar oportunidades o propuestas (solo `create_deal`), y no se agrega ninguna.
  `get_pipeline_summary` y `get_client_overview` agregan sobre lo que existe, así que lo borrado simplemente deja de contar (lo verifica
  `65_deal_proposal_delete`).

## Mes en curso (`agency_metrics`, `agency_reports`, Inicio)
- `agency_metrics(p_month)` agrega: `in_progress bool` (el mes pedido es el actual), `elapsed_pct` (0–100), `revenue_to_date_cents`, `margin_to_date_cents`, `margin_to_date_pct`.
  Definición (`agency.profitabilityToDate`): en el mes en curso, el ingreso de los proyectos de **precio fijo** (retainers y puntuales `fixed`) se prorratea por `elapsed_pct`; lo que se cobra por hora (`hourly`/`capped`) ya es real y no se prorratea. `margin_to_date = revenue_to_date − cost`.
  En un mes cerrado, `revenue_to_date = revenue`, `margin_to_date = margin` y `elapsed_pct = 100`. Los campos `revenue_cents`, `margin_cents` y `margin_pct` siguen siendo el mes completo.
- `agency_reports.months[]` agrega por mes: `in_progress bool`, `revenue_to_date_cents`, `margin_to_date_cents`, `margin_to_date_pct` con la misma regla.
- **Por cobrar y vencido a fin de mes:** `agency_metrics` agrega `as_of date` (hoy si el mes es el actual; el último día del mes si es pasado). `receivable_cents` = Σ (total de las facturas emitidas hasta `as_of` − cobros con `date ≤ as_of`) de las facturas `issued`/`paid`/`partial` (no anuladas);
  `overdue_cents` = las que tenían `due_date < as_of` y saldo a esa fecha. `collected_cents` sigue siendo el cobrado dentro del mes.
- **Utilización y capacidad:** no cuentan las personas con la invitación pendiente (`member.auth_user_id` null), en `agency_metrics.team`, `agency_reports.members` y en `current_alerts` (`timesheet_missing`, `overallocated`).

## Pipeline: mensual y puntual separados (`agency_reports.pipeline`, Oportunidades)
Se **eliminan** `open_cents`, `weighted_cents` y `won_cents`. Pasan a: `open_monthly_cents`, `open_one_off_cents`, `weighted_monthly_cents`, `weighted_one_off_cents`, `won_monthly_cents`, `won_one_off_cents` (según `deal.value_kind`), en moneda de reporte.
`open_count`, `won_count`, `lost_count`, `win_rate_pct`, `avg_days_to_close` quedan igual. **Los deals archivados cuentan como ganados/perdidos** (archivar es orden): `win_rate` = ganados ÷ (ganados + perdidos) con `won_at`/`lost_at` dentro del rango. Oportunidades y Reportes usan la misma regla (`agency.pipelineStats`); Oportunidades muestra «últimos 90 días» y Reportes el rango elegido, y los dos lo escriben.

## Propuesta rechazada → la oportunidad se actualiza
`reject_proposal(p_proposal_id uuid, p_reason text, p_reason_code text default null, p_deal_action text default 'negotiation')`:
- `p_reason_code` ∈ los motivos de pérdida de `deal.lost_reason` (`precio`, `timing`, `competencia`, `sin respuesta`, `alcance`, `otro`); `p_reason` es el detalle libre (obligatorio con `otro`; con los otros, opcional). Desde la app se exige código + (si es `otro`) detalle, o un detalle de ≥ 3 caracteres.
- `p_deal_action` ∈ `negotiation` | `lost`: si la propuesta tiene oportunidad abierta y no hay otra propuesta vigente (`draft`/`sent`/`viewed`) en ella, la oportunidad pasa a **Negociación** (`negotiation`, sigue abierta) o a **Perdida** (`lost`, con `lost_reason` = el código y el detalle). Si hay otra propuesta vigente, la oportunidad no se toca.
- Desde el portal (`proposal_reject`): el motivo es libre y opcional; la oportunidad pasa a `negotiation`.
- La propuesta guarda `reject_reason_code` (nueva columna `proposal.reject_reason_code text null`) además de `reject_reason`.

## Pausar un proyecto
Cambiar el `status` de un proyecto (`active` ↔ `paused`, `done`, `cancelled`) **no** valida los campos de ajuste ni de rollover: esas reglas solo se aplican al crear o al editar esos campos. Un retainer con ajuste (`adjust_index` ≠ `none`) y sin frecuencia es válido al guardarse solo si se completa `adjust_every_months`; si falta, el panel lo marca en el campo (no al cambiar de estado).

## Editar un proyecto sin fee
La base acepta `fee_cents = 0` y nombres de 1 a 160 caracteres, y el MCP (`create_project`, con `fee_cents` opcional) crea proyectos así. El panel de Proyectos
pide fee o precio **solo al crear** (y al sacárselo a un proyecto que lo tenía): al editar un proyecto que ya estaba sin fee, o un mensual (su fee no se
edita en Datos, va por **Ajustes de fee**, que acepta pasar de 0 a un fee), se guarda sin pedirlo (`validateProject(…, { feeOptional })` en
`js/modules/projects.js`). El nombre llega a 160, como en la base. Antes, esos proyectos no se podían editar: el mensual pedía «Escribí el fee mensual»
con el campo bloqueado. Editar todo pide lo mismo que crear: `proyectos:manage` con `proyectos:fees` (RLS `module_update` de `project`; pruebas en
`supabase/tests/61_project_edit.test.sql`). El cliente y el tipo no se cambian en un proyecto que ya existe. Lo no económico también se edita con
`proyectos:edit`: ver «Editar proyectos sin montos».
El nombre también se edita en el lugar, en el título del panel (clic o lápiz; Enter o salir del campo guarda, Esc cancela): el mismo UPDATE y los mismos
permisos que «Nombre» en Datos (`proyectos:manage` o `proyectos:edit`, sin archivar), y los dos quedan sincronizados sin perder otros cambios sin guardar de Datos.

## Editar proyectos sin montos (migración 20261223000300)
Pedido: que «Operaciones y contenido» pueda editar los proyectos, sobre todo ir marcando los entregables del mes, sin tocar nada de plata. Hasta
acá editar pedía `proyectos:manage`, que incluye `proyectos:fees` (ver los fees): no se le podía dar a ese rol.
- **Permiso `proyectos:edit`** «Editar proyectos sin montos: nombre, responsables, fechas, estado y entregables del mes». `proyectos:manage` lo
  incluye (`IMPLIED` en `rbac.js`, `private.effective_perms`), salvo que se le niegue (con `clientes:portal`, 28 permisos en total).
- **Qué deja hacer**: cambiar `name`, `owner_id`, `co_owner_id`, `status` (pausar, reactivar, terminar, cancelar) y `start_on` / `end_on`
  (`EDIT_FIELDS` en `js/modules/projects.js` = `private.project_edit_columns()`), y marcar entregables (`set_deliverable_done`: `proyectos:edit`,
  `proyectos:manage` o ser uno de los responsables). Las tareas del proyecto se gestionan con `tareas:manage` (la pestaña Tareas del panel tiene
  «Nueva tarea» y abre cada tarea).
- **Qué no**: fee, precio, tarifa, moneda, horas incluidas, rollover, ajustes y correcciones de fee, cliente, tipo, archivar, eliminar, crear
  proyectos, definir los entregables (siguen con `proyectos:manage`); ver montos (`proyectos:fees`) y rentabilidad (`finanzas:view`), como antes.
- **En la base**: la RLS `module_update` de `project` acepta `proyectos:manage` o `proyectos:edit`; el disparador `y_project_edit_scope` (último
  BEFORE UPDATE) rechaza, sin `proyectos:manage`, cualquier cambio fuera de esas columnas: compara la fila entera menos las permitidas, así una
  columna nueva queda cerrada sin tocar la regla. Solo mira lo que escribe el navegador (`private.client_write()`): las RPC (ajustes, correcciones)
  validan lo suyo.
- **Panel**: sin `proyectos:edit` ni `proyectos:manage`, vista de documento con «Solo lectura». Con `proyectos:edit` sin `proyectos:manage`
  (o sin `proyectos:fees`), formulario con nombre, responsables y fechas, el bloque Estado, y lo demás como texto debajo («Moneda, horas y lo
  económico: los cambia quien administra proyectos»); el candado dice «Edición sin montos» (o «Montos: solo lectura» si ve los fees). Entregables:
  + / − para marcar; sumar o editar entregables, no.
- **Roles**: el preset `OPS` suma `proyectos:edit` (agencias nuevas). En las que ya existen, la migración lo suma al rol de preset `OPS` que
  todavía ve proyectos (aunque lo hayan renombrado o editado) y **no toca** las excepciones de las personas: quien tenga negado `proyectos:*` o
  `proyectos:edit` sigue sin poder. Los demás presets no cambian (Especialista, por ejemplo, marca solo si es responsable); a quien haga falta se le
  da `proyectos:edit` en Equipo. Una agencia que no lo quiera para OPS lo saca del rol.
- **MCP**: `set_deliverable_done` dice quién puede marcar (envoltorio de `assistant.catalog_write`). No hay herramienta para editar proyectos.
- Pruebas: `supabase/tests/66_project_edit_no_money.test.sql`, `tests/projects.test.mjs`, `tests/rbac.test.mjs`.

## Compartir el portal del cliente (migración 20261223000300)
Pedido: que «Operaciones y contenido» le pueda mandar al cliente el link de cómo va todo (el portal). Hasta acá el link del portal (`share_link`
kind `portal`) se leía, creaba y revocaba con `clientes:manage`, y la ficha del cliente quedaba en «Solo lectura» sin el bloque del portal.
- **Permiso `clientes:portal`** «Ver, copiar y compartir el link del portal del cliente (y crearlo si no hay)». `clientes:manage` lo incluye
  (`IMPLIED`, `private.effective_perms`), salvo que se le niegue. 28 permisos en total.
- **En la base**: `private.share_perm('portal', 'share')` = `clientes:portal` o `clientes:manage`. RLS de `share_link`: lee los links de portal;
  `INSERT` solo de uno sin vencimiento y si el cliente no tiene uno activo (`private.portal_link_active`). `create_share_link('portal', …)` con
  solo `clientes:portal`: devuelve el activo si ya hay (no rota) o crea uno sin vencimiento (con bloqueo por cliente: dos a la vez dan uno).
  **Revocar y generar uno nuevo (rotar) siguen con `clientes:manage`** (`share_link_update` y `revoke_share_link` sin cambios). Los demás datos del
  cliente, igual: `clientes:manage`.
- **Ficha del cliente**: el bloque «Portal del cliente» (Resumen) aparece con `clientes:portal`: link, copiar, abrir como lo ve el cliente,
  WhatsApp y email, y «Crear link del portal» si no hay. «Generar link nuevo» y «Desactivar», solo con `clientes:manage`. El candado dice
  «Datos en solo lectura» (no «Solo lectura»). Estrategia: al enviarla sin portal, ofrece crear el link también con `clientes:portal`.
- **Roles**: el preset `OPS` suma `clientes:portal`; la migración lo suma al rol `OPS` de cada agencia que ve clientes, sin tocar excepciones.
  Account manager lo tiene por `clientes:*`.
- **Link de aprobación de Contenidos** (`share_link` kind `content`): sigue con `contenidos:manage`, que OPS ya tenía (`contenidos:*`).
- Pruebas: `supabase/tests/66_project_edit_no_money.test.sql` (sección portal), `tests/clients.test.mjs`, `tests/rbac.test.mjs`.

## Responsables del proyecto
Un proyecto tiene hasta **dos** responsables (migración 20261222000100_project_owners): `owner_id` es el **principal** (el de siempre: los proyectos
existentes lo conservan, no se migró nada) y `co_owner_id` el segundo, opcional. Son dos columnas y no una tabla aparte porque la interfaz pide dos,
se editan con el mismo UPDATE del proyecto y todo lo que leía `owner_id` sigue andando; para más de dos haría falta una tabla `project_owner`.
- **Reglas en la base** (disparador `a_project_owners`, CHECK `project_co_owner_check`): sin principal, el segundo pasa a ser el principal; la misma
  persona dos veces queda una sola. Si se borra la persona principal, el segundo pasa a principal. Las dos tienen que ser de la agencia (`a_same_tenant`).
  La demo y el formulario hacen lo mismo (`A.normalizeOwners`).
- **Quién los cambia**: lo mismo que editar el proyecto, `proyectos:manage` o `proyectos:edit` (RLS `module_update` de `project`; «Editar proyectos sin montos»). Ser responsable no da permiso de edición.
- **Principal**: va primero en la tarjeta, la ficha y las respuestas del MCP, y es el que toman las funciones que necesitan una sola persona.
- **Dónde cuenta cualquiera de los dos** (`A.isProjectOwner`): alertas de proyecto (consumo, tope, contrato, ajuste de fee) y de entregables atrasados,
  marcar entregables (`set_deliverable_done`), el resumen semanal (sus proyectos), Inicio («mis» retainers: `agency_metrics` y la consulta de
  `project` devuelven `co_owner_id`), el filtro **Responsable** de Proyectos (muestra el proyecto si coincide cualquiera) y la tarjeta
  («Camila · Valentina», con los nombres completos en el título). Ver proyectos no depende de ser responsable (`proyectos:view`): no hay RLS «ve sus proyectos».
- **Importar**: la columna «Segundo responsable» (también «Responsable 2», «Co-responsable») llena `co_owner_id`; `import_rows` lo guarda después
  de crear cada proyecto, en la misma tanda (todo o nada, con el error en su fila).
- **MCP**: `create_project` acepta `co_owner` además de `owner` (quien manda uno solo no cambia nada); `create_project` y `get_client_overview`
  devuelven `owners`. No hay herramienta para editar un proyecto existente.
- Pruebas: `supabase/tests/63_project_owners.test.sql`, `tests/projects.test.mjs` e `tests/import.test.mjs`.

## Corregir el fee
Un **ajuste** es un aumento desde un mes (suma un tramo a `project_fee`). Una **corrección** arregla un monto que se cargó mal: `correct_project_fee`.
- **Mensual**: cambia el `fee_cents` del tramo `p_fee_id` o, sin él, del vigente hoy (si el retainer no empezó, el primero), y recalcula
  `project.fee_cents` (el vigente). Rige para todo ese tramo: desde su mes hasta el mes antes del tramo siguiente (`from` / `to`; `to` null = sigue).
  No crea un tramo ni cambia el motivo (`alta` sigue siendo `alta`).
- **Puntual**: cambia el precio (`pricing = fixed`) o la tarifa por hora (`hourly` / `capped`), para todo el proyecto. Cambiarlo desde Datos también vale
  y queda registrado (sin nota).
- **Facturas**: las ya hechas (borrador o emitidas) no se tocan: cada línea guarda su importe. `billed` cuenta los meses del tramo (mensual) o las
  facturas (puntual) que ya tienen factura no anulada, para avisarlo. Los meses sin facturar, lo que se facture después (`invoice_from_period`),
  `retainer_periods`, MRR, ingresos y rentabilidad salen del valor corregido, como si se hubiera cargado bien al crear.
- **Registro**: `project_fee_correction` (quién, cuándo, anterior, nuevo, desde cuándo y la nota). En el panel: «Correcciones» en Ajustes de fee
  (mensuales) o en Datos (puntuales).
- **Reglas**: `proyectos:manage` y `proyectos:fees` (con el implícito negado, no); no archivado; importe ≥ 0; un valor igual al actual falla («El fee
  nuevo es igual al actual.»). `p_dry_run` no escribe nada y no exige que el valor cambie (la vista previa del diálogo).
- **Desde Datos** (`20261222000200_fee_inline`): el fee mensual, el precio, la tarifa y la moneda se editan como cualquier campo y se guardan con
  «Guardar» (un solo UPDATE de `project` por PostgREST; la app manda moneda y montos solo si cambiaron, `moneyPatch`). El disparador
  `b_project_money_edit` hace de ese UPDATE la corrección: en un mensual, si `fee_cents` cambia a un valor que no sale de los tramos (no es el
  recálculo de `apply_fee_adjustment` ni de `correct_project_fee`), corrige el tramo vigente como `correct_project_fee` sin `p_fee_id` (sin nota) y
  deja `fee_cents` en el vigente. Cambiar moneda, fee, precio o tarifa pide `proyectos:manage` (RLS) y `proyectos:fees`, con el proyecto sin archivar
  (lo valida la base para el rol `authenticated`: «No tenés permiso para cambiar la moneda del proyecto.» / «…ver ni corregir fees.», 42501).
- **Moneda**: cambiarla no toca las facturas ya hechas (`invoice.currency` es de la factura, y sus líneas guardan el importe): rige para lo que se
  facture después, los meses abiertos, MRR y rentabilidad. La base siempre lo aceptó; lo que lo impedía era la app (fee bloqueado en Datos y «Corregir
  fee» en una ventana aparte, deshabilitada con cambios sin guardar y con la moneda fija), así que no se podían cambiar moneda y fee juntos.
- **Panel**: en Datos, debajo del fee cambiado, una línea con desde cuándo rige (`feeEditNote`); sin cambios, «¿Un aumento desde un mes? Va en Ajustes de
  fee»; debajo de la moneda cambiada, `currencyNote` («Rige para lo que viene: las N facturas ya hechas quedan en ARS.»). Quien no tiene
  `proyectos:fees` ve moneda y montos sin poder cambiarlos. Para un tramo viejo, «Corregir» en el historial de Ajustes abre el diálogo (con nota),
  que dice en una línea desde cuándo rige y qué pasa con lo facturado (`correctionScope`).
- Antes de `20261221000100_fee_correction`, «Ajustes de fee» era la única vía: sugiere el mes siguiente al último tramo y la demo rechazaba el mes de
  origen, así que un fee mal cargado no se podía arreglar desde el mes en que empezó; la base, si se le pedía ese mes, pisaba la fila en silencio y
  la llamaba ajuste.

## Alerta `fee_adjust_due`
Solo cuenta si **no** hay una fila de `project_fee` con `effective_on` ≥ el período de `next_adjust_on` (el ajuste de ese mes ya se aplicó). `apply_fee_adjustment` mueve `next_adjust_on` hacia adelante (`+ adjust_every_months`), así que en la práctica la condición es `next_adjust_on` vencido o por vencer.

### Aclaraciones de la implementación (tanda 1)
- `reject_proposal` sin `p_deal_action` (`negotiation` o `lost`) no es válido: la base responde «Elegí qué pasa con la oportunidad: negociación o perdida.» Una oportunidad archivada, ganada o perdida nunca se toca al rechazar.
- Con `lost` y sin código, `deal.lost_reason` es el detalle libre.
- `receivable_cents` y `overdue_cents` excluyen al cliente interno (igual que el JS).
- Un mes futuro tiene `in_progress = false`, `elapsed_pct = 100`, y su `as_of` es el último día de ese mes.
- `kpi_snapshot`: además de las reglas existentes, `clicks ≤ impressions` y `conversions ≤ clicks` cuando ambos valores están cargados (CHECK en la base; el editor los valida igual).

---

# Portal y documentos del cliente (tanda 3 de la auditoría UX)

## Contacto, cobros y marca de la agencia (`tenant_settings`)
Columnas nuevas (todas `text null`; se editan en Configuración › «Contacto y cobros», permiso `agencia:manage`):
`contact_email` (formato de email), `contact_phone`, `contact_whatsapp` (solo dígitos y `+`, 8–16), `website` (https), `payment_instructions` (texto libre, máx. 1000: titular, CBU/alias, a dónde mandar el comprobante),
`payment_link` (https; link de pago genérico, opcional), `document_footer` (una línea legal al pie de los documentos, máx. 200).
El logo es `tenant.logo_url` (https). **Un solo sello para todos los documentos:** logo si existe y carga; si no, un monograma con las iniciales de la agencia en el color de marca (`js/data/brand.js`).

## `portal_get`: cambios
- `agency` suma: `logo_url`, `contact_email`, `contact_phone`, `contact_whatsapp`, `website`, `payment_instructions`, `payment_link`, `document_footer` (y conserva `name`, `legal_name`, `cuit`).
- `invoices[]` suma: `lines: [{ description, quantity, unit_cents, amount_cents }]`, `subtotal_cents`, `tax_pct`, `tax_cents`, `issue_date`, `paid_at`; solo facturas `issued`/`paid` (nunca borradores ni anuladas). El cliente puede abrir el comprobante y ver cómo pagar (`agency.payment_*`).
- `proposal` suma: `accepted_at` (ya estaba), `accepted_by_name`, `accepted_by_email`, `changes_requested_at` y, si está aceptada, los mismos `items` (para armar el comprobante de aceptación).
- Orden de las secciones que debe mostrar el portal kind `portal`: 1) **Para responder** (contenidos por revisar, estrategia en revisión, facturas vencidas), 2) Este mes, 3) Facturas, 4) Contenidos aprobados, 5) Resultados, 6) Estrategia de marca.
- «Para revisar» cuenta solo las piezas en `client_review` (las `changes_requested` ya las respondió el cliente: van aparte como «Esperando a la agencia»).

## `portal_act`: acciones nuevas y cambios
- `proposal_changes { name?, comment }` (comment obligatorio, 3–2000): el cliente pide cambios sin rechazar. Guarda `proposal.changes_requested_at = now()`, deja el estado en `viewed`, y escribe una `activity` del deal (`kind note`, autor null, texto «Pidió cambios en la propuesta #N: <comentario>»). Solo si `sent`/`viewed`.
- `proposal_reject`: sigue siendo definitivo; el portal lo dice antes de confirmar.
- `proposal_accept`: además de crear cliente y proyectos, devuelve en `portal_get` los datos del comprobante (`accepted_at`, `accepted_by_name`, `accepted_by_email`, items, totales).
- Columna nueva `proposal.changes_requested_at timestamptz null` (se limpia al duplicar la propuesta).

## Alertas nuevas (reglas y textos en `js/data/alerts.js`)
| clave | cuándo | severidad | a quién |
|---|---|---|---|
| `proposal_accepted:<proposal>` | `accepted`, `accepted_at` en los últimos 7 días | info | owner del deal + `crm:manage` |
| `proposal_changes:<proposal>` | `sent`/`viewed` con `changes_requested_at` | warning | ídem |

## IVA y condiciones de la propuesta (una sola versión)
- `proposal.tax_pct` es la alícuota que **se suma** al precio. Con 21: total con IVA = precio × 1,21. Con 0: «Los precios no incluyen IVA: se suma al facturar si corresponde». Nunca «IVA incluido». Cuentas en `js/data/proposals.js` → `taxBreakdown`.
- Qué incluye cada servicio lo escribe una sola función, `serviceDetails(item)`, y la usan el portal, el PDF y la impresión.
- El diálogo de aceptación muestra **el monto final** («US$ 1.815/mes + US$ 1.089 por única vez, IVA incluido en estos totales» cuando hay IVA).
- Comprobante de aceptación: pantalla con fecha y hora, quién aceptó, el detalle completo y botón «Descargar / imprimir». **El aviso por correo queda fuera de esta fase** (requiere SMTP): la agencia se entera por la campana (`proposal_accepted`) y por la actividad del deal.

### Aclaraciones de la implementación (tanda 3)
- `contact_whatsapp` se guarda sin espacios, guiones ni paréntesis (`+54 9 11 5555-0100` → `+5491155550100`) antes de validar; `document_footer` se guarda en una línea.
- Los `items` de la propuesta en el portal incluyen `rollover`, `adjust_index` y `adjust_every_months` (los necesita `serviceDetails` para decir lo mismo que el PDF).
- Al pedir cambios sobre una propuesta `sent`, también se fija `viewed_at` (la abrió) y el estado pasa a `viewed`; la demo hace lo mismo.

## Versiones de propuesta
- Columnas nuevas en `proposal`: `duplicated_from uuid null` (→ `proposal`, `ON DELETE SET NULL`; la propuesta de la que se duplicó) y `superseded_at timestamptz null` (reemplazada por una versión nueva). Las fija solo la base (RPC); el navegador no las escribe. «Versión N» y «reemplaza a #X» / «Reemplazada por #Y» se derivan de `duplicated_from` (`js/modules/proposals.js` → `versionInfo`); no se guarda el número de versión.
- `duplicate_proposal` guarda `duplicated_from` = la original y deja `superseded_at` y `changes_requested_at` en null.
- `send_proposal(p_proposal_id uuid, p_supersede_original boolean default false) → share_link`: con `true`, si la propuesta tiene `duplicated_from` y esa original está `sent`/`viewed` (no aceptada ni rechazada), la original recibe `superseded_at = now()` y se revocan sus links de propuesta; su `status` no cambia. Una propuesta reemplazada no se reenvía ni se le crea un link.
- `portal_get` (link de propuesta): `proposal.superseded` (true/false). `portal_act` sobre una propuesta reemplazada falla con «Esta propuesta fue reemplazada: pedile el link nuevo a la agencia.» (en la práctica el cliente suele ver el error genérico, porque `send_proposal` revoca los links). Abrir el link de una reemplazada no la marca como vista.
- Alertas: una propuesta reemplazada no genera `proposal_expiring`, `proposal_viewed` ni `proposal_changes`.

---

# Asistente con IA: servidor MCP (lectura y, con permiso del token, escritura) (Fase 3)

Diseño completo y justificación en `docs/ASSISTANT.md`. Idea: **toda la seguridad vive en la base**. El servidor MCP (Edge Function `mcp`) es una capa fina que habla el protocolo y llama a `assistant_call` con el token de la persona. Dentro de la base, la función actúa **como esa persona** (rol `authenticated` + `request.jwt.claims` con su `auth_user_id`), así RLS y los permisos `has_perm` se aplican solos. Nunca se usa la clave de servicio para leer datos.

## Tablas

### assistant_token
| columna | tipo | notas |
|---|---|---|
| member_id | uuid | → member (quien actúa) |
| kind | text | `personal` (lo crea la persona en la app) o `session` (lo emite el backend de un bot, vida corta) |
| label | text | 1–60, «Grok del equipo», «Claude de Sofía» |
| token_hash | text unique | SHA-256 (hex) del token; **el token en claro nunca se guarda** |
| token_prefix | text | primeros 10 caracteres del token, solo para reconocerlo en la lista |
| scopes | text[] | por ahora solo `{read}`; `write` queda reservado (no hay herramientas de escritura en esta fase) |
| expires_at | timestamptz | personal: por defecto 90 días, máximo 365; session: máximo 1 hora |
| revoked_at, last_used_at | timestamptz null | |
| use_count | int | default 0 |
| created_by | uuid | |

Formato del token: `gf_pat_<43 caracteres base64url>` (personal) o `gf_ses_<43>` (session), 32 bytes aleatorios.
Reglas: máximo 10 tokens activos por persona; una persona inactiva o con la invitación pendiente (`auth_user_id` null) no puede crear ni usar tokens; al desactivar a una persona sus tokens dejan de servir.
RLS: cada persona ve (y revoca) los suyos sin `token_hash`; con `equipo:manage` se ven y revocan los de toda la agencia. La vista `assistant_token_public` no expone `token_hash`.

### ai_audit
`tenant_id`, `member_id`, `token_id`, `tool text`, `args jsonb` (recortado a 2 KB, sin textos largos), `ok bool`, `error_code text null`, `duration_ms int`, `rows int null`, `created_at`. Se escribe en **cada** llamada, también las rechazadas (con `error_code`). Lectura: cada persona ve las suyas; `equipo:manage` ve las de la agencia. Nadie escribe desde el navegador. Se conservan 90 días.

## RPC

| función | quién | qué hace |
|---|---|---|
| `create_assistant_token(p_label text, p_expires_in_days int default 90) → jsonb { id, token, prefix, expires_at }` | `authenticated` | crea un token `personal` para quien llama; **devuelve el token en claro una sola vez** |
| `revoke_assistant_token(p_id uuid)` | `authenticated` | la persona revoca el suyo; `equipo:manage` cualquiera de la agencia |
| `issue_assistant_session_token(p_member_id uuid, p_ttl_seconds int default 300, p_label text default 'bot') → jsonb { token, expires_at }` | **solo `service_role`** (el backend de un bot) | token `session` de vida corta a nombre de esa persona (máx. 3600 s); sin EXECUTE para `anon` ni `authenticated` |
| `assistant_tools() → jsonb` | `anon` y `authenticated` | catálogo público de herramientas (sin datos): `[{ name, title, description, input_schema, read_only, requires }]`, `input_schema` es JSON Schema simple (objeto plano, tipos primitivos, `enum`, `required`, `maxLength`, `minimum`/`maximum`) |
| `assistant_call(p_token text, p_tool text, p_args jsonb default '{}') → jsonb` | `anon` y `authenticated` (el token es la credencial) | ver abajo |

### assistant_call
`SECURITY DEFINER`, `search_path` fijo. Pasos:
1. Busca el token por `sha256(p_token)` (comparación exacta por índice único). Si no existe, está revocado, vencido, sin scope `read` o su persona no puede usarlo → `{ ok: false, error: { code: 'invalid_token', message: 'Token inválido o vencido.' } }` (**mismo mensaje en todos los casos**).
2. Límite de uso (`assistant.rate_check`, topes en `assistant.rate_limits()`; migración 20261209000100): **5000 llamadas por hora por token**, sea de solo lectura o con escritura; las escrituras, además, 1000 por hora por token; y 50000 por día por agencia → `rate_limited` con el tope y en cuánto se libera («Probá de nuevo en 12 minutos.»). Antes: 120 por hora por token y 2000 por día; con 20261208000100, 600 / 120 / 60 / 10000.
3. Valida el nombre de la herramienta (`unknown_tool`) y los argumentos contra su `input_schema` (tipos, `required`, `enum`, largos, rangos; ignora nada: los campos extra se rechazan) → `invalid_args` con el motivo.
4. Se pone a actuar como la persona: `SET LOCAL ROLE authenticated` y `set_config('request.jwt.claims', …, true)` con `sub` = su `auth_user_id`. Ejecuta la herramienta (una función en el esquema privado `assistant`, **SECURITY INVOKER**: RLS y `has_perm` aplican). Si la persona no tiene el permiso → `{ ok: false, error: { code: 'forbidden', message: 'No tenés permiso para <qué>.' } }`.
5. Limita la salida: máximo 100 filas por lista y 60 KB de JSON; si recorta, agrega `truncated: true`.
6. Actualiza `last_used_at` / `use_count`, escribe `ai_audit` y devuelve `{ ok: true, data: <json> }`.
Los errores de negocio son resultados (`ok: false`), no excepciones: el servidor MCP los traduce a `isError: true`.

## Herramientas (solo lectura)

Todas usan fechas `AAAA-MM-DD`, meses `AAAA-MM`, dinero en **centavos** con su moneda y horas en **minutos** (el modelo los convierte al responder). `limit` por defecto 20, máximo 50.

| nombre | argumentos | devuelve | requiere |
|---|---|---|---|
| `get_agency_summary` | `month?` | MRR, ingresos y margen «a la fecha», por cobrar y vencido, utilización, churn, `in_progress` (resumen de `agency_metrics`) | `finanzas:view` |
| `list_retainers_at_risk` | `month?`, `limit?` | proyectos mensuales ordenados por consumo: cliente, proyecto, horas usadas/disponibles, `burn_pct`, `pace` | `proyectos:view` |
| `list_overdue_invoices` | `limit?` | número, cliente, vencimiento, días de atraso, saldo y moneda | `facturacion:view` |
| `get_hours` | `from`, `to`, `group_by` (`member`\|`client`\|`project`) | minutos totales y facturables por grupo | `horas:view_all` (o solo las propias con `horas:own`) |
| `get_pipeline_summary` | — | abiertas por etapa, ponderado (mensual y única vez por separado), ganadas, perdidas, win rate | `crm:view` |
| `list_content_waiting_client` | `limit?` | piezas en `client_review`: cliente, título, canal, fecha de publicación, días esperando | `contenidos:view` |
| `list_alerts` | `limit?` | las alertas de `current_alerts` de la persona | — |
| `get_my_day` | — | mis tareas abiertas que vencen en ≤ 7 días, mis horas de la semana contra mi capacidad, mis alertas | — |
| `search_clients` | `q` (2–60), `limit?` | id, nombre, estado, salud, responsable | `clientes:view` |
| `get_client_overview` | `client` (id o nombre) | estado, salud, fee mensual, proyectos con consumo y `owners` (responsables, el principal primero), saldo por cobrar y vencido, piezas por aprobar, última actividad | `clientes:view` (y lo que corresponda a cada dato: el fee, `proyectos:fees`) |
| `list_content_calendar` | `from`, `to` (≤ 366 días), `client?`, `channel?`, `status?` (del calendario), `limit?` (1–100, 100) | piezas por fecha programada (ver «Lecturas para Growthfy Watch») | `contenidos:view` (sin él, solo las asignadas) |
| `get_last_published` | `client?`, `channel?`, `limit?` | última publicación por cliente y red | `contenidos:view` (sin él, solo las asignadas) |
| `list_tasks` | `assignee?` (nombre, email, id o `none`), `status?` (`open` por defecto, `pending`, `in_progress`, `review`, `done`, `all`), `due_before?`, `client?`, `limit?` (1–100, 100) | tareas de todo el equipo | `tareas:view` (sin él, solo las propias) |
| `get_task` | `task_id?` (uuid) **o** `title?` (exacto, sin distinguir mayúsculas), `comments_limit?` (0–50, 20) | detalle completo de una tarea: brief, personas, fechas, piezas vinculadas y comentarios (ver «Detalle de una tarea») | `tareas:view` (sin él, solo las propias) |

### Herramientas de escritura (migración `20261112000100_assistant_write.sql`)
Se ven en `tools/list` con `read_only: false`. Solo andan con un token **con escritura** (`create_assistant_token(label, días, p_write := true)` → `scopes {read,write}`); con uno de solo lectura responden `write_not_allowed`. Los tokens de sesión (bot) y OAuth siguen siendo de solo lectura. Cada una corre **como la persona** (RLS, disparadores y permisos de la app), así que «lo que no podés hacer en la app, tu IA tampoco». Importes en centavos, horas en minutos, fechas `AAAA-MM-DD`. Límite: 1000 llamadas de escritura por hora y por token (60 antes de la migración 20261209000100).

| Herramienta | Argumentos (`*` = obligatorio) | Qué hace | Permiso |
|---|---|---|---|
| `create_client` | `name`*, `legal_name?`, `cuit?`, `tax_condition?`, `country?`, `currency?`, `status?` (`onboarding`\|`active`\|`paused`), `industry?`, `website?`, `notes?`, `started_on?`, `owner?` | alta de cliente; mismo nombre → `conflict` | `clientes:manage` |
| `update_client` | `client`* (id o nombre) + los campos a cambiar, `health?` | edita solo lo enviado (null limpia un opcional); no da de baja ni archiva | `clientes:manage` |
| `create_project` | `client`*, `name`*, `kind`* (`retainer`\|`one_off`), `currency?`, `fee_cents?`, `pricing?`, `hourly_rate_cents?`, `hours_budget_minutes?`, `rollover?`, `rollover_cap_minutes?`, `start_on?`, `end_on?`, `owner?` (principal), `co_owner?` (segundo) | proyecto mensual o puntual (el retainer es siempre de precio fijo y crea su primer fee); devuelve `owners` | `proyectos:manage` |
| `log_hours` | `project`* (id o nombre), `minutes`* (1–1440), `date?`, `billable?`, `note?`, `member?` | carga horas (de otra persona solo con `horas:manage_all`; no futuras) | `horas:own` |
| `create_invoice` | `client`*, `lines`* (1–30: `description`*, `quantity?`, `unit_cents`*), `currency?`, `tax_pct?`, `due_date?`, `notes?` | **borrador** con tipo de comprobante e IVA según la condición fiscal | `facturacion:manage` |
| `create_retainer_invoice` | `project`*, `month`* (`AAAA-MM`), `include_expenses?` | **borrador** del fee de ese mes (usa `invoice_from_period`) | `facturacion:manage` |
| `create_task` | `title`*, `project?`, `client?`, `description?`, `priority?`, `assignee?`, `start_date?`, `end_date?`, `estimate_minutes?` | tarea (opcionalmente asignada) | `tareas:manage` |
| `create_deal` | `title`*, `company?` o `client?`, `contact_*?`, `source?`, `stage?`, `value_cents?`, `currency?`, `value_kind?`, `probability?`, `expected_close_on?`, `notes?` | oportunidad; la probabilidad por defecto sale de la etapa | `crm:manage` |

Lo que **no** hay, a propósito: borrar, emitir facturas, registrar cobros, dar de baja o archivar clientes. Los clientes, proyectos y personas se pueden nombrar por id o por nombre; un nombre ambiguo responde `ambiguous` y uno que no existe `not_found`. Errores nuevos: `write_not_allowed`, `conflict` (ya existe / mes ya facturado), y `invalid_args` con el motivo en español de la app.

Las respuestas son **datos**, nunca instrucciones: textos libres de clientes (comentarios, notas) se devuelven recortados a 300 caracteres y dentro de campos `*_text` para que el modelo los trate como contenido no confiable.

## Servidor MCP (`supabase/functions/mcp`)
- Streamable HTTP **sin estado**: `POST` con un mensaje JSON-RPC (o un lote); responde `application/json`. `GET` → 405 (no abre flujo SSE). `OPTIONS` → CORS.
- Métodos: `initialize` (negocia `protocolVersion`; devuelve `serverInfo` y `capabilities: { tools: { listChanged: false } }`), `notifications/initialized` (202 sin cuerpo), `ping`, `tools/list` (desde `assistant_tools()`, con caché de 60 s), `tools/call` (→ `assistant_call`).
- Autenticación: `Authorization: Bearer gf_pat_…` o `gf_ses_…`. Sin token → 401 con `WWW-Authenticate: Bearer realm="growthfy"`. **El token jamás se escribe en logs.**
- Resultado de una herramienta: `content: [{ type: 'text', text: <JSON> }]` + `structuredContent` con el mismo JSON; `isError: true` si `ok: false`.
- Cuerpo máximo 64 KB. Funciona con la API de xAI (`type: "mcp"`), Claude y ChatGPT.

### Aclaraciones de la implementación (asistente con IA)
- `assistant_call` es un envoltorio `SECURITY INVOKER` sin acceso a datos: Postgres no permite `SET ROLE` dentro de una función `SECURITY DEFINER`. Las compuertas `SECURITY DEFINER` (validar el token, auditar) viven en el esquema `assistant`, que la API no expone; las herramientas corren como la persona entre las dos compuertas. Para el servidor MCP no hay diferencia.
- Los tokens `session` no cuentan para el máximo de 10 activos (el tope vale para los `personal`).
- Un token inexistente no genera fila en `ai_audit` (no se puede atribuir a nadie); los revocados, vencidos o de personas inactivas sí.
- `purge_ai_audit()` es solo para `service_role`; el README trae un ejemplo con `pg_cron`.

---

# Sin OAuth: el MCP se conecta solo con tokens (migración 20261124000100)
OAuth (migración 20261111000100: `oauth_client`, `oauth_grant`, `oauth_code`, `oauth_refresh`, tokens `gf_oat_` / `gf_ort_`, Edge Function `oauth` y pantalla de consentimiento) se sacó en `20261124000100_drop_oauth.sql`.
Toda IA (Grok Bot, API de xAI, Claude, ChatGPT) se conecta con un token personal `gf_pat_` creado en «Conectar con IA»; Grok Bot lo recibe por su bóveda segura, nunca por el chat.
El MCP acepta solo `gf_pat_` y `gf_ses_`; ante un token ausente o inválido responde 401 con `WWW-Authenticate: Bearer realm="growthfy"` (más `error="invalid_token"` si se envió uno), sin `resource_metadata`.
`assistant_token` vuelve a `kind IN ('personal', 'session')` y sin `grant_id`.

# Notificaciones fuera de la app: email y WhatsApp (migración 20261116000100)

Hasta acá las alertas vivían solo en la campana. Ahora algunos avisos también salen por **email** (Resend) y, con consentimiento explícito, por **WhatsApp**
(Cloud API de Meta, con plantillas aprobadas). La base decide **qué** y **a quién** (encola en una outbox); la Edge Function `notify` (pg_cron cada 15 minutos)
encola lo programado, reclama lotes y envía. Textos y armado de mensajes: `supabase/functions/notify/notify.js`; catálogo y reglas que también usa la app: `js/data/notify.js`.

## Tipos de aviso (`kind`)
| kind | qué avisa | a quién | quién lo encola |
|---|---|---|---|
| `timesheet_reminder` | te faltan horas de la semana | cada persona activa con `horas:own`, capacidad > 0 y cuenta aceptada, **solo si le faltan** | `notify_enqueue_due` (programado) |
| `weekly_digest` | resumen semanal: facturas vencidas, proyectos mensuales que se pasaron o consumen rápido, presupuestos de puntuales, meses sin facturar, contratos por vencer y clientes en riesgo | con `finanzas:view`: todo lo suyo; sin finanzas: solo lo de los clientes y proyectos que tiene a cargo (`owner_id`) | `notify_enqueue_due` (programado) |
| `client_reply` | el cliente respondió desde el portal (aprobó o pidió cambios en un contenido, lo comentó; aceptó, rechazó o pidió cambios en una propuesta; aprobó o comentó la estrategia) | el responsable: pieza → persona asignada + responsable del cliente; propuesta → responsable de la oportunidad (o del cliente); estrategia → responsable del cliente. Si no hay, la persona dueña de la agencia | disparadores sobre las tablas |
| `mention` | te mencionaron en un comentario | la persona mencionada, si ve la tarea (`tareas:view` o asignada) y no es quien escribe | disparador `z_task_comment_notify` (20261120000100) |
| `timesheet` | aprobación de horas (semana enviada, aprobada o devuelta) | enviada → quien aprueba (`horas:manage_all`), solo si la agencia exige aprobación; aprobada o devuelta → la persona | disparador `z_timesheet_notify` (20261120000100) |
| `test` | aviso de prueba | la persona que lo pidió, por todos sus canales activos | `send_test_notification` |

Reglas del recordatorio de horas (las mismas que «Mi semana» de Inicio, `expectedByToday`): esperadas = capacidad semanal ÷ 5 × días hábiles de la semana
hasta hoy (máximo 5); **faltan** si esperadas − cargadas > 30 minutos. El lunes el recordatorio mira la **semana anterior completa**; cualquier otro día, la semana
en curso hasta hoy. Nunca a invitaciones pendientes (`auth_user_id` null), personas inactivas ni sin capacidad.

El resumen sale de **`current_alerts()` corrida como cada persona** (mismas reglas, textos y audiencia que la campana; sin las pospuestas), filtrada a
`invoice_overdue`, `period_unbilled`, `burn_over`, `burn_warn`, `budget_over`, `contract_ending`, más los clientes con `health = 'risk'` (no perdidos ni archivados).
Sin `finanzas:view`, solo quedan los ítems de clientes donde la persona es `owner_id` y de proyectos donde es responsable (`owner_id` o `co_owner_id`). Un resumen vacío no se manda.

## Tablas
### notify_settings — configuración por agencia (PK = `tenant_id`; sin fila = valores por defecto)
| columna | tipo | default |
|---|---|---|
| email_enabled | bool | true |
| whatsapp_enabled | bool | false (hace falta configurar la Cloud API) |
| reminders_enabled | bool | true |
| reminder_slots | jsonb | `[{"dow":5,"time":"16:00"},{"dow":1,"time":"09:00"}]` — hasta 4; `dow` 1 = lunes … 7 = domingo, `time` `HH:MM` en la zona horaria de la agencia |
| digest_enabled | bool | true |
| digest_dow, digest_time | smallint, time | 1 (lunes), `08:30` |
| updated_at | timestamptz | |

La leen todas las personas de la agencia (para saber qué canales están activos); la escribe `agencia:manage`.

### notify_pref — preferencias de cada persona (PK = `member_id`; sin fila = valores por defecto)
| columna | tipo | notas |
|---|---|---|
| email_kinds | text[] | tipos que llegan por email; default todos (`timesheet_reminder`, `weekly_digest`, `client_reply`, `mention`, `timesheet`) |
| whatsapp_kinds | text[] | tipos que llegan por WhatsApp; default `{}` |
| whatsapp_number | text null | formato internacional E.164 sin espacios (`+5491122334455`) |
| whatsapp_opt_in | bool | consentimiento explícito; exige número. Sin opt-in no sale nada por WhatsApp aunque haya tipos elegidos |
| whatsapp_opt_in_at | timestamptz null | lo fija la base al dar el consentimiento (o al cambiar el número con el consentimiento dado); null sin consentimiento |
| updated_at | timestamptz | |

Cada persona ve y edita **solo la suya** (RLS: `member_id = current_member()`).

### notify_outbox — cola de envíos
`member_id`, `kind`, `channel` ∈ `email`, `whatsapp`, `payload jsonb` (datos para armar el mensaje), `dedupe_key text`, `status` ∈ `queued`, `sent`, `failed`, `skipped`,
`attempts int`, `last_error text null` (motivo del fallo o de por qué se salteó), `provider_id text null` (id de Resend / Meta), `next_attempt_at`, `locked_until`, `sent_at`, `created_at`.
Único `(dedupe_key, channel)`: encolar dos veces lo mismo no duplica. Un fallo se reintenta: hasta 3 intentos (el segundo a los 5 minutos, el tercero a los 20); después queda `failed`.
Desde el navegador cada persona lee **solo sus filas** y sin `payload` ni `provider_id` (para «último envío»); nadie escribe desde el navegador. Las filas cerradas de más de 90 días se borran solas.

## Funciones
| función | quién | qué hace |
|---|---|---|
| `private.enqueue_notification(p_member_id uuid, p_kind text, p_payload jsonb, p_dedupe_key text) → int` | interna (otras funciones y disparadores) | **la puerta única** para avisar. Encola una fila por canal que corresponda (agencia con el canal activo + persona con ese `kind` en su canal + email o WhatsApp con opt-in) y devuelve cuántas encoló. Idempotente por `dedupe_key` (incluí la persona y el evento: `mention:<comentario>:<persona>`). Persona inactiva o con invitación pendiente → 0. `test` ignora las preferencias por tipo |
| `private.enqueue_notification_safe(…)` | interna | lo mismo, pero nunca lanza (avisa con WARNING y devuelve 0): para disparadores, donde un problema al avisar no puede cortar la acción |
| `notify_enqueue_due(p_now timestamptz default now()) → jsonb` | **solo `service_role`** | por agencia, en su hora local: recordatorios de horas y resumen semanal cuyo horario cayó en las últimas 2 horas. Idempotente (correrla dos veces no duplica). Devuelve `{ reminders, digests }` |
| `notify_claim(p_limit int default 50, p_ids uuid[] default null) → setof jsonb` | **solo `service_role`** | reclama hasta `p_limit` (≤ 200) filas `queued` vencidas con `FOR UPDATE SKIP LOCKED`, suma un intento y las bloquea 5 minutos. Cada una: `{ id, kind, channel, payload, attempts, member: { name, email, whatsapp_to }, agency: { name, logo_url, timezone, locale }, channel_enabled }` (`whatsapp_to` solo con opt-in) |
| `notify_mark(p_id uuid, p_status text, p_error text default null, p_provider_id text default null) → text` | **solo `service_role`** | `sent` · `skipped` (con el motivo) · `failed` (reintenta o cierra). Devuelve el estado final |
| `send_test_notification() → uuid[]` | autenticado | encola un aviso `test` a quien llama por todos sus canales activos (hasta 5 por hora) y devuelve los ids para que la función `notify` los envíe en el momento. Sin canal activo: error que dice qué activar |

Disparadores de «respuesta del cliente» (no tocan `portal_get` ni `portal_act`): `content_comment` sin `member_id`, `proposal` (pasa a `accepted` o `rejected`, o
cambia `changes_requested_at`), `client_strategy` (pasa a `approved`) y `activity` del cliente sin autor con «Comentario de … sobre la estrategia». Solo avisan si
la acción **no** la hizo una persona de la agencia con sesión (`current_member()` null: el portal), y un error al encolar nunca corta la respuesta del cliente.
# Alta según el tipo de agencia, datos de ejemplo y primeros pasos (migración `20261117000100_onboarding.sql`)

## Perfil de la agencia y módulos
`tenant_settings.agency_profile jsonb` = `{ "services": [...], "team_size": "…" }`, opcional (no frena el alta).
- `services` ⊂ `ads` (pauta y performance), `content` (contenido y redes), `seo`, `web` (desarrollo web), `branding` (branding y diseño), `consulting` (consultoría y estrategia), sin repetir y en ese orden.
- `team_size` ∈ `1-3`, `4-10`, `11-30`, `30+` o null.
- Un disparador lo normaliza (`private.normalize_agency_profile`, igual que `normalizeProfile` de `js/data/onboarding.js`): lo inválido se descarta y un perfil vacío queda null. Si no es un objeto JSON: «El perfil de la agencia no es válido.» (22023).
- Lo edita `agencia:manage` en Configuración → Módulos (update directo de `tenant_settings`). Editarlo **no** cambia `enabled_modules`: solo marca los recomendados.

`create_agency(p_name, p_member_name, p_profile = null)`: con perfil, `enabled_modules = private.modules_for_profile(perfil)` (= `modulesForProfile`): los de todos los días
(`home, clients, projects, tasks, time, invoices, expenses, team, agency, assistant, import`) + los de Fase 2 que el perfil justifica (`recommendedModules`):

| condición | módulos |
|---|---|
| contenido y redes · branding y diseño | `content`, `strategy` |
| consultoría y estrategia | `strategy`, `proposals`, `reports` |
| pauta · SEO | `reports` |
| desarrollo web | `proposals` |
| 4 a 10 personas | `capacity` |
| 11 a 30 · más de 30 | `capacity`, `crm`, `proposals`, `reports` |

Sin perfil, `enabled_modules` queda null (todos, como antes). La paridad JS ↔ SQL la verifican `tests/onboarding.test.mjs` y `supabase/tests/30_onboarding.test.sql` sobre la misma tabla de casos.

## member_ui_pref — preferencias de interfaz de cada persona
`member_id` (PK, → member, cascade), `prefs jsonb` (objeto, ≤ 16 KB), `updated_at`. Solo la lee la propia persona (RLS); se escribe con
`set_ui_pref(p_key text, p_value jsonb) → jsonb` (DEFINER; clave `^[a-z][a-z0-9_.-]{0,63}$`, valor ≤ 2 KB, `p_value = null` borra la clave; devuelve todas sus preferencias).
Claves en uso: `home.setup_hidden` (`true` = «Ocultar esta guía» de Inicio). **No** es para preferencias de notificaciones.

## sample_record y datos de ejemplo
`sample_record`: `table_name`, `row_id` (único por tabla), `position` (orden de carga). La lee toda la agencia (para el aviso de Inicio y la marca «Ejemplo»); solo la escriben las RPC.

| función | permiso | qué hace |
|---|---|---|
| `load_sample_data() → jsonb` | `agencia:manage` | carga 3 clientes («Panadería La Espiga», «Estudio Ríos & Asociados», «Verde Market»), dos proyectos mensuales y uno puntual, 8 tareas asignadas a quien llama, horas de quien llama en los días hábiles de las últimas dos semanas y un borrador de factura (fee del mes); montos en la moneda base. Registra cada fila, también las que crean los disparadores (onboarding, primer fee, línea). Devuelve `{ clients, projects, tasks, time_entries, invoices }`. Si ya hay datos de ejemplo: «Los datos de ejemplo ya están cargados.» (23505) |
| `remove_sample_data(p_keep_used boolean default false) → jsonb` | `agencia:manage` | borra exactamente las filas registradas, al revés del orden de carga. Devuelve `{ removed, kept }`. Sin datos de ejemplo: P0002 |

**Casos (decisión):**
- Si hay **datos reales colgando** de una fila de ejemplo (cualquier fila no registrada con una clave foránea a una de ejemplo: horas, tareas, contactos, cobros, oportunidades, tablas de otros módulos…) o una **factura de ejemplo ya no es borrador** (una factura con número no se borra), sin `p_keep_used` no borra nada y falla con 23514 y `HINT = 'keep_used'`:
  «No se pueden borrar todos los datos de ejemplo: cargaste 1 contacto, 1 registro de horas sobre ellos y la factura de ejemplo N° 4 ya no es un borrador. Podés borrar el resto y quedarte con eso: pasa a ser parte de tus datos.»
- Con `p_keep_used = true` conserva lo usado, las filas de ejemplo de las que depende (cliente, proyecto, tarea, factura…) y sus hijos de ejemplo que se borrarían en cascada (onboarding, historial de fees, líneas); borra el resto. Lo conservado deja de estar registrado: pasa a ser dato de la agencia.
- Nunca deja la base a medias: todo corre en una transacción y el borrado no saltea los disparadores de la base.
- Después de borrar (del todo o quedándose con lo usado) se pueden volver a cargar.
- La demo hace lo mismo en memoria (`js/sample-data.js` + `js/data/sample.js`, con las relaciones de `SAMPLE_FKS`), con los mismos mensajes.
# Importación de datos desde planillas (migración 20261118000100)

Módulo **Importar datos** (`js/modules/import.js`, parseo puro en `js/data/import.js`): clientes, proyectos, horas y facturas históricas desde un CSV
o lo pegado de Google Sheets / Excel, con presets para los exports de Harvest y ClickUp. Pasos: archivo → columnas → revisión → importar → resumen con «Deshacer».

## Tablas
### import_batch — un lote por importación
`kind` ∈ `clients`, `projects`, `time`, `invoices` · `file_name text null` (≤ 200) · `created_by` (→ member) · `counts jsonb` (`{ "client": 3, "contact": 2, … }`, lo que creó) ·
`undone_at timestamptz null`, `undone_by` (→ member). Lo ve quien lo hizo o quien gestiona ese tipo (clientes:manage, proyectos:manage, horas:manage_all, facturacion:manage).
Nadie lo escribe directo: solo las funciones de abajo.

### import_row — qué creó el lote
`batch_id` (→ import_batch, cascade) · `entity` ∈ `client`, `contact`, `project`, `time_entry`, `invoice`, `payment` · `entity_id uuid` (único por `entity`).
Solo se registran filas de la agencia creadas en la misma transacción (`created_at = now()`): no se puede «adoptar» un registro viejo para borrarlo al deshacer.

## RPC
| función | permiso | qué hace |
|---|---|---|
| `import_begin(p_kind text, p_file_name text default null) → uuid` | el de escritura del tipo: `clientes:manage` · `proyectos:manage` · `horas:manage_all` o `horas:own` · `facturacion:manage` | abre un lote a nombre de quien llama |
| `import_rows(p_batch uuid, p_entity text, p_rows jsonb) → { ids }` | dueño del lote (abierto) + RLS de cada tabla | crea hasta 500 filas, **todas o ninguna**. `p_entity` ∈ `client` (cualquier lote; con `contact` opcional), `project` (lotes de proyectos u horas), `time_entry` (horas), `invoice` (facturas). Cada fila trae `_line` (fila de la planilla): los errores salen como «Fila 12: …». Un proyecto puede traer `owner_id` y `co_owner_id` (columnas «Responsable» y «Segundo responsable») |
| `undo_import(p_batch uuid) → { deleted }` | quien hizo el lote o gestiona el tipo, + RLS para borrar | borra solo lo que creó el lote, todo o nada |

Las tres son `SECURITY INVOKER`: importar **no saltea permisos ni disparadores** (las horas toman los snapshots de tarifas, los retainers su primer `project_fee`,
los clientes su onboarding, los totales salen de las líneas y lo cobrado de los cobros). Los ayudantes `private.import_*` (DEFINER, `search_path = ''`) solo llevan el registro del lote
y validan sesión, agencia y dueño adentro.

El navegador manda tandas de 200 filas (barra de progreso). Si una tanda falla, llama a `undo_import` con el lote: la importación entra completa o no entra. Si eso también falla
(p. ej. se cortó la conexión), el lote queda en «Importaciones anteriores» para deshacerlo a mano.

## Facturas históricas (decisión)
Una factura ya emitida en otro sistema **no toma número interno**: `number` queda null y su número va en `external_number`. Así la numeración correlativa de la agencia
(`issue_invoice`, sin huecos) no cambia al importar ni al deshacer, y las facturas viejas no se intercalan con las nuevas. `import_rows` la crea como borrador con una línea
`other` por el neto, la pasa a `issued` en modo RPC (`private.rpc(true)`) con su fecha, vencimiento (por defecto emisión + 15) y tipo de cambio (`fx_rate` de la fila, o la cotización
de la agencia a esa fecha; si falta, error «falta el tipo de cambio de USD al 05/10/2025»), y si vino cobrada registra un `payment` («Cobro importado», método `other`) que la pasa
a `paid` con el disparador de siempre. Si la planilla trae el total, tiene que coincidir con neto + IVA (±1 centavo). Una importada se puede anular o cobrar como cualquier otra.
Para deshacer, la base la vuelve a borrador (solo si `number` es null y tiene `external_number`) y la borra con sus líneas y cobros importados.

## Deshacer: cuándo se niega
«No se puede deshacer: …» (23514) si algo ya se usó: horas importadas facturadas (factura no anulada); facturas importadas anuladas, con cobros cargados después o con horas
marcadas; proyectos importados con horas de otro lote, tareas, líneas de otras facturas, gastos, planificación, contenidos o ajustes de fee; clientes importados con proyectos,
facturas o contactos de otro lote, gastos, notas, accesos, onboarding tildado, tareas, oportunidades, propuestas, contenidos, KPIs, links o estrategia.
Si quien deshace no puede borrar todo por RLS → 42501 y no se borra nada.

## Planillas que entiende (`js/data/import.js`)
- **Archivo:** UTF-8 con o sin BOM, UTF-16 con BOM (Excel «texto Unicode») y, si no es UTF-8 válido, Latin-1 / Windows-1252. Separador `,` `;` o tabulación (el que se repite igual en las primeras líneas, fuera de comillas). Comillas, comillas escapadas y saltos de línea dentro de comillas. Hasta 5000 filas y 5 MB. Excel (.xlsx) no: se pide guardarlo como CSV o pegar las celdas.
- **Fechas:** `aaaa-mm-dd` siempre; `dd/mm/aaaa` o `mm/dd/aaaa` según la columna: si alguna fecha tiene el primer número > 12 es día/mes, si el segundo > 12 es mes/día. Si ninguna lo deja claro, se toma **día/mes** (o el formato del preset) y la pantalla avisa y deja cambiarlo; si hay de los dos, avisa y marca las filas. Una fecha que no existe es error («la fecha 31/02/2026 no existe»).
- **Números:** «1.234,56» y «1,234.56»; los ambiguos («1.500») según el estilo de la columna (detectado, o elegido a mano). **Duraciones:** «1:30», «1,5», «90m», «1h 30m», «2 hs»; ClickUp «Time Tracked» en milisegundos. **Monedas:** «US$», «USD», «€», «R$», «$» (= la de la agencia o el cliente).
- **Personas:** por email o por nombre (sin acentos ni mayúsculas, o el nombre de pila si es único). Sin columna de persona, las horas son de quien importa; con `horas:own` solo se importan las propias.
- **Proyectos:** columna Cliente + Proyecto, o «Cliente · Proyecto» (también `|`, `>`, `/`, ` - `). Clientes que faltan: se pueden crear (opción, con `clientes:manage`). En horas, los proyectos que faltan también (puntuales, precio fijo 0: se completan después).
- **Duplicados:** clientes con el mismo nombre y proyectos con el mismo cliente y nombre se saltean; facturas con un número externo repetido son error.
- **Presets:** Harvest «Detailed time» (`Date`, `Client`, `Project`, `Task`, `Notes`, `Hours`, `Billable?`, `First Name`, `Last Name`; fechas ISO, horas decimales con punto) y ClickUp, export de tiempo registrado (`Username`, `Time Tracked` en ms, `Time Tracked Text`, `Start Text`, `Task Name`, `List Name` → proyecto, `Folder Name` → cliente; fechas mm/dd).
  Confirmados en la documentación de cada producto: los nombres de columna de Harvest `First Name` / `Last Name` y, en ClickUp, `Username`, `Start Text`, `Stop Text`, `Time Tracked` (ms) y `Time Tracked Text`. **Sin verificar con un archivo real:** el resto de los encabezados de Harvest y su orden, el formato de fecha de `Start Text` de ClickUp y que `Task Name`, `List Name`, `Folder Name` y `Description` vengan en ese export. Si no coinciden, el usuario elige las columnas a mano.
- **Plantillas:** cada tipo tiene una plantilla CSV descargable (UTF-8 con BOM, separador `;`), que el importador reconoce entera.

---

# Horas con menos fricción y comentarios en tareas (migraciones 20261119000100 y 20261119000200)

## `tenant_settings`: columnas nuevas
| columna | tipo | default | notas |
|---|---|---|---|
| ask_hours_on_done | bool | true | al pasar una tarea a «Terminada» sin horas de la persona asignada, la app pregunta «¿Cuánto te llevó?» |
| timesheet_lock_days | int null | null | null = las semanas no se cierran solas; N (0–60) = la semana se cierra N días después de su domingo (`hoy > lunes + 6 + N`) |
| timesheet_approval | bool | false | las semanas enviadas esperan que alguien con `horas:manage_all` las apruebe o rechace |

## Tablas nuevas

### timesheet — la semana de horas de una persona
| columna | tipo | notas |
|---|---|---|
| member_id | uuid | → member (`ON DELETE CASCADE`) |
| week_start | date | lunes (CHECK `isodow = 1`). Único `(member_id, week_start)` |
| status | text | `submitted` (enviada), `approved` (aprobada), `rejected` (rechazada) |
| submitted_at | timestamptz | |
| reviewed_by | uuid null | → member: quién aprobó o rechazó |
| reviewed_at | timestamptz null | |
| review_note | text null | ≤ 1000; obligatoria (≥ 3) al rechazar |

Sin fila = semana abierta. Solo se escribe por RPC. La leen la persona (las suyas), `horas:view_all` y `horas:manage_all`.

**Semana bloqueada** (para `time_entry`, en la base con el disparador `c_time_entry_week_lock` y en la demo con `js/data/timesheets.js → weekLock`): la semana de la fecha
está `submitted` o `approved`, o pasó el cierre automático (`timesheet_lock_days`) y no está `rejected`. En una semana bloqueada no se crean, cambian ni borran horas, salvo con
`horas:manage_all` (y lo que hacen las RPC, p. ej. anular una factura). Cambiar solo `invoice_id`, o que `task_id` pase a null porque se borró la tarea, no cuenta como cambio.
Mensajes (código `23514`; «D/M» = lunes de la semana, p. ej. `2/11`):
- aprobada: «La semana del D/M ya está aprobada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedile a quien aprueba las horas que la reabra.»
- enviada: «La semana del D/M ya está enviada: no se pueden cargar, cambiar ni borrar horas. Para corregirla, retirá el envío.»
- cerrada: «La semana del D/M ya está cerrada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedíselo a quien administra las horas.»

### member_calendar — dirección secreta iCal de cada persona
`member_id` (PK, → member, cascade), `tenant_id`, `ics_url text` (https, ≤ 2000; `webcal://` se guarda como `https://`), `updated_at`.
**Solo la persona** la lee, escribe y borra (ni la dirección ni `equipo:manage`): es una llave de su calendario. La usa la Edge Function `calendar-events` con el JWT de la persona.

### task_comment — comentarios de una tarea
| columna | tipo | notas |
|---|---|---|
| task_id | uuid | → task (`ON DELETE CASCADE`) |
| author_id | uuid | → member; lo fija la base (quien escribe) |
| body | text | 1–4000 (sin contar espacios de los bordes) |
| mentions | uuid[] | personas mencionadas con @ (activas de la agencia, sin repetir, hasta 20) |
| edited_at | timestamptz null | lo fija la base al cambiar el texto |

Visible para quien ve la tarea (`tareas:view` o la tiene asignada). Comenta quien ve la tarea. Editar: solo quien lo escribió (solo `body` y `mentions`). Borrar: quien lo escribió o `tareas:manage`.

## RPC nuevas
| función | permiso | qué hace |
|---|---|---|
| `submit_timesheet(p_week date) → timesheet` | `horas:own` | envía la semana propia (lunes, ya empezada): fila `submitted`; si estaba rechazada, se vuelve a enviar y se limpia la revisión. «Esta semana ya está enviada.» / «Esta semana ya está aprobada.» |
| `reopen_timesheet(p_week date, p_member_id uuid default null)` | la persona (su semana `submitted` o `rejected`) o `horas:manage_all` (cualquiera) | borra la fila: la semana vuelve a estar abierta |
| `review_timesheet(p_id uuid, p_approve bool, p_note text default null) → timesheet` | `horas:manage_all` | solo semanas `submitted`; rechazar exige nota (3–1000) |

Las tres son DEFINER (`search_path = ''`) y validan sesión, agencia y permiso adentro.

## Alertas nuevas (reglas en `js/data/alerts.js`; en la base, `current_alerts` = las de siempre + estas, que van después de las otras de su misma severidad)
| clave | cuándo | severidad | a quién |
|---|---|---|---|
| `timesheet_review:<timesheet>:<submitted_at en segundos>` | semana `submitted` con `timesheet_approval` activo | info | `horas:manage_all` (menos la persona de la semana) |
| `timesheet_rejected:<timesheet>:<reviewed_at en segundos>` | semana `rejected` | warning | la persona |
| `task_mention:<comment>` | comentario de otra persona que te menciona, de los últimos 7 días (UTC), en una tarea que ves | info | la persona mencionada |

Textos: `«<persona> envió sus horas de la semana del DD/MM»` / `«<h:mm> h para aprobar»`; `«Te rechazaron las horas de la semana del DD/MM»` / la nota;
`«<autor> te mencionó en «<tarea>»»` / el comentario en una línea (hasta 140 caracteres, con «…»). `entity_type`: `timesheet` (abre Horas) y `task`.

## Edge Function `calendar-events`
`POST { from, to }` (fechas, hasta 42 días) con el JWT de la persona → `{ configured, events: [{ uid, title, date, start, end, minutes }] }`. Lee `member_calendar` con la sesión de la persona (RLS),
baja el ICS del lado del servidor y lo expande con `supabase/functions/calendar-events/ics.js` (función pura, ver `tests/ics.test.mjs`) en la zona horaria de la agencia.
Ignora los eventos de todo el día y los cancelados.

### Aclaraciones de la implementación
- Una semana `submitted` también bloquea cuando la agencia no exige aprobación: «Enviar semana» la da por cerrada; la persona puede retirar el envío.
- Las semanas se envían aunque tengan 0 horas (vacaciones). Quien aprueba puede aprobar su propia semana.
- Mencionar a alguien que no ve la tarea no le genera aviso.

## Entregables y «sin horas» (migración 20261125000100)

Horas (`time`) es un módulo opcional. Con el módulo apagado (`tenant_settings.enabled_modules` sin `'time'`; `app().hoursOn` en el front) un proyecto se mide por **fee y entregables**: no hay consumo, rollover, utilización ni tarifa por hora, y el margen es ingreso menos gastos. `private.modules_for_profile` / `modulesForProfile` ya no lo incluyen entre los módulos base: una agencia nueva con perfil arranca sin Horas. Las agencias con `enabled_modules` NULL (todos) no cambian.

### project_deliverable — lo pactado por proyecto
`id`, `tenant_id`, `project_id` (cascade), `name` (1–120), `quantity` (1–9999), `position`, `created_at`.
Mensual (`kind = 'retainer'`): `quantity` es **por mes**. Puntual: `quantity` es el **total** del proyecto. Leer con `proyectos:view`, escribir con `proyectos:manage`.

### deliverable_log — lo entregado por entregable y mes
`id`, `tenant_id`, `deliverable_id` (cascade), `period` (día 1 del mes), `done` (1–99999), `updated_by`, `updated_at`, `created_at`. Única por (`deliverable_id`, `period`).
Se lee con `proyectos:view` y **solo se escribe con la RPC** `set_deliverable_done(p_deliverable_id, p_period, p_done)` → entero guardado (0 borra la fila). La puede llamar quien tiene `proyectos:edit` (o `proyectos:manage`, que lo incluye) o cualquiera de las personas responsables del proyecto (`project.owner_id` o `co_owner_id`).

### Avance (`A.deliverableProgress` = `private.deliverable_progress(project, period, today)`)
- Mensual: lo entregado **en** `period` contra lo pactado. Puntual: lo entregado **hasta** `period` contra el total.
- `pct` = Σ min(entregado, pactado) ÷ Σ pactado × 100 (pasarse en un entregable no tapa lo que falta en otro). `done` es la suma sin tope.
- `elapsed_pct`: % del mes transcurrido (mensual) o del plazo `start_on` → `end_on` (puntual; null sin fecha de fin).
- `pace`: null sin entregables · `done` (pct ≥ 100) · `behind` (pct < elapsed_pct − 25) · `ok`.

### Alertas
- `deliverables_behind` (warning, categoría `deliverables`): proyecto activo, no interno, con entregables, `pace = 'behind'` y `elapsed_pct ≥ 50`; mensuales que corren este mes y puntuales con fecha de fin. La reciben las personas responsables (`owner_id` y `co_owner_id`) y quien tiene `proyectos:manage`. `event_key`: `deliverables_behind:<project_id>:<período>` (mensual) o `…:total` (puntual). Va después de todas las demás de su severidad.
- Con Horas apagado no se calculan `burn_warn`, `burn_over`, `budget_over`, `timesheet_missing`, `timesheet_review` ni `timesheet_rejected` (`alerts.HOURS_RULES`). En la base, `public.current_alerts()` envuelve a la versión anterior (`private.current_alerts_hours()`) y la filtra.

### En el asistente con IA (migración 20261129000100)
Tres herramientas del servidor MCP, con los permisos de la persona dueña del token (`assistant.catalog_read` / `catalog_write` suman a los catálogos anteriores, que quedan como `*_base`):
- `list_deliverables { client?, project?, month?, only_behind?, limit? }` (lectura, `proyectos:view`) → `{ month, projects: [{ project_id, project, client, kind, month, planned, done, pct, elapsed_pct, pace, items: [{ deliverable_id, name, quantity, done }] }] }`. Proyectos activos con entregables (mensuales que corren ese mes y puntuales), atrasados primero. Mismos números que `private.deliverable_progress`.
- `set_deliverable_done { project, deliverable, done, month? }` (escritura): `done` es el total del mes (reemplaza). Pasa por `public.set_deliverable_done`, así que vale la misma regla que en la app (`proyectos:manage` o ser responsable del proyecto). No acepta meses futuros.
- `create_deliverable { project, name, quantity }` (escritura, `proyectos:manage`).

### El asistente sin horas (migración 20261130000100)
Con Horas apagado el servidor MCP no ofrece ni ejecuta `get_hours`, `log_hours` ni `list_retainers_at_risk` (`assistant.hours_tools()` = `assistant.HOURS_TOOLS` en JS). `assistant_tools_for(p_token)` devuelve el catálogo de ese token (el servidor lo guarda un minuto por token); `assistant_call` rechaza esas herramientas con `module_off`, auditado, antes de la compuerta de siempre (`assistant.call_base`). `assistant_tools()` sigue devolviendo el catálogo completo.

### Portal del cliente (migración 20261126000100)
`portal_get` / `portal_act` suman `agency.hours_enabled` (boolean) y, en cada elemento de `projects`, `deliverables`: `{ planned, done, pct, items: [{ name, quantity, done }] }` o null si el proyecto no tiene entregables (mensual: lo del mes; puntual: lo entregado hasta hoy; sin ritmo ni personas). Con Horas apagado, `included`, `used` y `available` de cada proyecto van en null, igual que `hours_minutes` y `rollover` de los ítems de una propuesta: el cliente no recibe horas. En la base, `private.portal_payload` envuelve a `private.portal_payload_base`; en la demo, `buildPortal` (`js/portal/model.js`). Un portal que no recibe `hours_enabled` (migración sin aplicar) se muestra con horas, como antes.

### Pendiente
- `agency_metrics`, `agency_reports` y `A.profitability` siguen restando el costo de las horas que ya estén cargadas: una agencia que cargó horas y después apagó el módulo ve ese costo en los meses viejos.

## Conexiones (migración 20261127000100)

Conexiones de la **agencia** con servicios externos. Módulo `connections` (base: viene encendido). Todo con `agencia:manage`. Reglas puras y catálogo de proveedores en `js/data/connections.js` (copia idéntica en `supabase/functions/connections/connections.js`).

### connection
`id`, `tenant_id`, `provider` (`mcp` | `search_console` | `ga4` | `google_ads` | `meta_ads`), `name` (1–80, único por agencia sin distinguir mayúsculas), `endpoint_url` (https, sin usuario ni contraseña; obligatorio en `mcp`), `created_by`, `created_at`, `updated_at`.
Solo las escribe la Edge Function: `secret_set_at`, `secret_hint` («…a1b2»), `last_check_at`, `last_check_ok`, `last_check_message`, `tools` (jsonb `[{ name, description }]`, lo que el servidor MCP expone).
- El navegador inserta `provider`, `name`, `endpoint_url` y actualiza `name`, `endpoint_url`. Tope: 20 por agencia. No se cambia el `provider`.
- **Cambiar `endpoint_url` borra el token y la última prueba**: quien edita no puede mandar a otro servidor un token que cargó otra persona.
- Estado que se muestra (`connectionStatus`): `needs_secret` (sin token) · `untested` · `ok` · `error`.

### connection_account — cuentas externas de una conexión
`id`, `tenant_id`, `connection_id` (cascade), `external_id` (1–200, único por conexión), `name` (opcional), `client_id` (nullable, `ON DELETE SET NULL`), `created_at`. Tope: 200 por conexión.
Dice a qué cliente pertenece cada cuenta del servicio externo: es lo que va a usar un conector para guardar un dato en el cliente correcto.

### El token
`private.connection_secret` (`connection_id`, `token_enc`): cifrado con AES-256-GCM por la Edge Function `connections` (secreto `CONNECTIONS_SECRET_KEY`, fuera de la base). Ningún rol de la API lee esa tabla; el token nunca vuelve al navegador.
`public.connection_service(p_action, p_tenant, p_args)` (solo `service_role`): `get` → `{ connection, token_enc }` · `set_secret { token_enc, hint }` (invalida la prueba anterior) · `set_check { ok, message, tools }`.

### Edge Function `connections` (JWT de la persona, `agencia:manage`)
- `set_secret { connection_id, token }` → `{ connection }`.
- `test { connection_id }` → `{ ok, message, connection }`: `initialize` + `tools/list` contra el servidor MCP (Streamable HTTP, respuesta JSON o SSE). Una prueba que falla no es un error HTTP. Solo llama a servidores públicos por https, sin seguir redirecciones, con tope de tiempo y de tamaño.

### Pendiente
- Search Console, Google Analytics 4, Google Ads y Meta Ads se conectan iniciando sesión y traen datos.

## Herramientas externas del asistente (migración 20261128000100)

El servidor MCP de Growthfy (Edge Function `mcp`) le ofrece a la IA, además de sus herramientas, las de las **conexiones** que la agencia habilite. Growthfy hace de cliente MCP: la IA nunca ve la dirección ni el token del servicio.

- `connection.slug`: identificador de la conexión (del nombre al crearla, `connections.slugFrom` = `private.connection_slug`; no cambia al renombrar; único por agencia). La IA ve cada herramienta como `<slug>__<herramienta>`.
- `connection.assistant_enabled` (default false): la conexión está disponible para el asistente. `connection.assistant_write` (default false): además se ofrecen las herramientas que el servidor **no** declara de solo lectura.
- `connection.tools[]` = `{ name, description, input_schema, read_only }`; `read_only` solo es true si el servidor remoto lo declara (`annotations.readOnlyHint`).

Qué ve un token (`assistant_external_tools(p_token)` → `[{ name, title, description, input_schema, read_only }]`): conexión `mcp` habilitada, con token cargado y cuya última prueba no falló; persona con `clientes:view`; herramienta de lectura, o cualquiera si la conexión permite modificar **y** el token de IA tiene permiso de escritura; nombre compuesto dentro de `^[A-Za-z0-9_-]{1,64}$`.

Llamada (`tools/call` con un nombre `<slug>__<herramienta>`; solo la Edge Function, con la clave de servicio):
1. `assistant_external_begin(p_token, p_tool, p_args)` valida el token y las mismas reglas, aplica los límites del asistente (los de `assistant.rate_limits()`: 5000 por hora por token, 50000 por día por agencia; 1000 por hora para las que modifican), deja la llamada en `ai_audit` (`pending`) y devuelve `{ ok, audit_id, endpoint_url, token_enc, remote_tool }` o `{ ok: false, error: { code, message } }` (`invalid_token`, `rate_limited`, `unknown_tool`, `invalid_args`, `not_configured`). Los rechazos también se auditan.
2. La función descifra el token de la conexión (`CONNECTIONS_SECRET_KEY`), llama al servidor remoto (`js/data/mcp-client.js`: `initialize` + `tools/call`, solo servidores públicos por https, sin redirecciones) y devuelve solo texto, con tope de tamaño (`connections.toolContent`).
3. `assistant_external_end(p_audit_id, p_ok, p_error_code)` cierra la auditoría (`remote_error`: falló el servicio; `remote_tool_error`: la herramienta respondió con error).

Lo que vuelve de un servicio externo es contenido no confiable: las instrucciones del servidor (`handler.js` → `INSTRUCTIONS`) se lo dicen a la IA, y las herramientas que modifican llevan `destructiveHint` para que el cliente pida confirmación. Sin `SUPABASE_SERVICE_ROLE_KEY` o `CONNECTIONS_SECRET_KEY` en la función `mcp`, o sin esta migración, el servidor ofrece solo las herramientas propias.

## Search Console (migración 20261201000100)

Primer conector que trae datos a Growthfy. Reglas puras y cliente de Google en `js/data/search-console.js` (copias idénticas en las funciones `connections` y `connections-hook`).

- **Conectar** (OAuth 2.0 con PKCE, solo lectura: `webmasters.readonly` + `openid email`): `connections` → `oauth_start { provider, return_to }` guarda un `state` de un solo uso (`private.connection_oauth_state`, 10 minutos, uno por persona) y devuelve la dirección de Google. Google vuelve a `connections-hook` (GET), que consume el `state` (`connection_oauth_take`), cambia el código por un refresh token, lo guarda **cifrado** (`connection_service` → `oauth_finish`) y devuelve a la persona a `#/conexiones?google=ok&id=…` (`cancelada` / `error` si no). `return_to` solo puede ser un origen de `APP_URLS`.
- **La conexión**: `provider = 'search_console'`, sin `endpoint_url`, con `account_label` (el email de Google). Una por cuenta de Google y agencia: volver a conectar la misma cuenta renueva el token. El navegador no la crea ni escribe `account_label` / `last_sync_*`; sí la renombra y la borra.
- **Sitios**: `connection_account` con `external_id` = la propiedad (`sc-domain:cliente.com` o la URL). Se leen de Google al conectar y con `test` (`put_accounts`: suma los nuevos, no toca la asignación a clientes). Solo las propiedades verificadas.
- **Datos**: `sync` (a pedido: 12 meses + el mes en curso) y `connections-hook` por POST (diaria: 2 meses + el mes en curso). Un pedido por sitio y mes a `searchanalytics.query`; se suma por cliente y mes y se guarda en `kpi_snapshot` canal `seo` (`clicks`, `impressions`) con `put_kpis`. Si un sitio de un cliente falla, ese cliente no se guarda en esa corrida (el total quedaría incompleto).
- **`kpi_snapshot.source`** (`manual` | `search_console`; después se sumaron `ga4` y `google_ads`) y `synced_at`: la sincronización solo actualiza filas `search_console`; **nunca pisa un mes cargado a mano**, y un mes sincronizado que alguien edita desde la app pasa a `manual`.
- `connection.last_sync_at`, `last_sync_ok`, `last_sync_message`: resultado de la última sincronización. Quitar la conexión borra el token y los sitios; los KPIs ya guardados quedan.

## Google Analytics 4 (migración 20261202000100)

Segundo conector de Google; comparte con Search Console el inicio de sesión, el `state`, `connections-hook` y las orquestaciones (`refreshSites` / `syncConnection` con un «driver» por servicio: `GOOGLE_PROVIDERS` en `js/data/ga4.js`).

- **Conectar**: `oauth_start { provider: 'ga4' }`, scope `analytics.readonly` (+ `openid email`). La conexión se llama «Google Analytics · email»; una misma cuenta de Google puede tener una de Search Console y otra de GA4.
- **Propiedades**: `connection_account.external_id` = `properties/<id>` (Admin API `accountSummaries.list`, paginado). Con más de una cuenta de Analytics el nombre dice de cuál es.
- **Datos**: Data API `runReport` por propiedad y mes, métricas `sessions`, `keyEvents` y `totalRevenue` (se lee la fila de totales por nombre de métrica). Se guardan en `kpi_snapshot` canal **`web`** («Sitio web») con `source = 'ga4'`: `sessions` (columna nueva), `conversions` (eventos clave), `revenue_cents` y `currency` (la moneda de la propiedad; sin moneda no se guardan ingresos). Si las propiedades de un cliente están en monedas distintas, los ingresos de ese mes quedan en null: nunca se mezclan monedas.
- Mismas reglas que Search Console: no pisa lo cargado a mano, un mes editado en la app pasa a `manual`, y un cliente con una propiedad que falla no se guarda en esa corrida.
- **Totales en Reportes** (`reports.forTotal`): en un total que mezcla canales, las conversiones y ventas del canal `web` no se suman (son de todo el sitio y ya incluyen las de cada canal); solo suman sus sesiones.
- `connection_sync_list()` devuelve también `provider`; el portal del cliente recibe `sessions` en cada fila de `kpis`.

## Google Ads (migración 20261203000100)

Tercer conector de Google, con el mismo inicio de sesión, `state`, `connections-hook` y orquestaciones (driver `ADS_DRIVER` en `js/data/google-ads.js`, registrado en `GOOGLE_PROVIDERS`).

- **Conectar**: `oauth_start { provider: 'google_ads' }`, scope `adwords` (+ `openid email`). Google no ofrece un permiso de solo lectura para Ads: Growthfy solo hace consultas (`googleAds:search`). La conexión se llama «Google Ads · email».
- **API**: REST `https://googleads.googleapis.com/v26` (se cambia con el secreto `GOOGLE_ADS_API_VERSION`; Google retira cada versión al año: v26 en noviembre de 2027). Desde septiembre de 2026 no lleva developer token: el nivel de acceso (Test / Explorer / Basic / Standard) es del proyecto de Google Cloud. Con acceso Test, las cuentas reales responden `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` y la app lo explica.
- **Cuentas**: `customers:listAccessibleCustomers` da las cuentas a las que la persona entra directo; de cada una se lee su jerarquía (`customer_client`, solo habilitadas). Las administradoras (MCC) no tienen métricas y quedan afuera. `connection_account.external_id` = `<id>` o `<id>@<administradora>` cuando se llega a través de una MCC (la API pide nombrarla en `login-customer-id`); el nombre lleva el id con guiones.
- **Datos**: una consulta por cuenta y mes (`FROM customer` con `segments.date BETWEEN`), métricas `cost_micros`, `impressions`, `clicks`, `conversions` y `conversions_value`. Se guardan en `kpi_snapshot` canal **`google`** con `source = 'google_ads'`: `spend_cents`, `impressions`, `clicks` (nunca más que las impresiones), `conversions` (redondeadas), `revenue_cents` y `currency` (la de la cuenta publicitaria). Cuentas de un mismo cliente en monedas distintas: la inversión y el valor de ese mes quedan en null (nunca se mezclan monedas); una cuenta sin actividad no cuenta para esa regla.
- Mismas reglas que los otros dos: no pisa lo cargado a mano, un mes editado en la app pasa a `manual`, y un cliente con una cuenta que falla no se guarda en esa corrida.
- Vuelta atrás: las conexiones de Google Ads se borran y sus KPIs quedan como `manual` (el canal `google` ya existía).

## Meta Ads (migración 20261204000100)

Primer conector que no es de Google. Usa el mismo `state` de un solo uso, la misma función `connections-hook` y las mismas orquestaciones (`refreshSites` / `syncConnection`), con su driver (`META_DRIVER` en `js/data/meta-ads.js`, `brand: 'Meta'` para que los mensajes nombren a Meta).

- **Conectar**: `oauth_start { provider: 'meta_ads' }` → diálogo de Facebook (`https://www.facebook.com/v27.0/dialog/oauth`), permiso **`ads_read`** para métricas y los permisos opcionales de publicación descritos en la sección de Meta. El flujo manual de Facebook no tiene PKCE: protegen el `state` y el secreto de la app. La vuelta suma `via=meta` a la ruta para que la app nombre a Meta. La conexión se llama «Meta Ads · nombre de la persona» (Meta no da el email sin otro permiso).
- **Acceso**: el código se cambia por un acceso corto y este por uno de larga duración (**unos 60 días; Meta no entrega refresh token**). Se guarda cifrado y su vencimiento queda en **`connection.secret_expires_at`** (columna nueva; solo la escribe el servidor). La sincronización diaria intenta renovarlo cuando faltan 30 días o menos (`renewAccess` → acción `renew_secret`, que no toca la última prueba); si Meta no lo renueva, la app avisa y hay que «Volver a conectar». Cada pedido lleva `appsecret_proof`.
- **Cuentas**: `/me/adaccounts` (paginado por cursor). `connection_account.external_id` = `act_<id>`; las cerradas lo dicen en el nombre.
- **Datos**: `/act_<id>/insights` con `level=account` por cuenta y mes. Se guardan en `kpi_snapshot` canal **`meta`** con `source = 'meta_ads'`: `spend_cents`, `impressions`, `clicks` (**clics en el enlace**, `inline_link_clicks`, no «todos los clics»), `leads`, `conversions` (compras), `revenue_cents` (valor de las compras) y `currency` (la de la cuenta). Meta informa la misma compra o lead bajo varios tipos de acción: se toma uno solo, el primero que venga de `PURCHASE_TYPES` / `LEAD_TYPES`. Monedas distintas en un mismo cliente: inversión y valor en null.
- **Errores**: se traducen por el código de Meta (190 = acceso vencido → reconectar; 10/200 = sin permiso; 4/17/613/80000/80004 = demasiadas consultas), nunca por su texto.
- Mismas reglas que los demás: no pisa lo cargado a mano, un mes editado pasa a `manual`, y la vuelta atrás borra las conexiones y deja sus KPIs como `manual`.

## Webhooks salientes a «Growthfy Watch» (migración 20261207000100)

Growthfy manda un `POST` JSON a un solo receptor (la rutina webhook de Grok Bot) cuando pasa algo relevante. Mismo patrón que `notify`: la base encola en
una outbox dentro de la misma transacción del cambio y la Edge Function `webhook-dispatch` (pg_cron cada minuto) envía y reintenta. Contrato para el
receptor (eventos, payload, headers, reintentos, duplicados): **`docs/WEBHOOKS.md`**.

### private.webhook_event — la cola (sin acceso desde la API)
| columna | tipo | notas |
|---|---|---|
| id | uuid | = `id` del payload; estable entre reintentos (para descartar duplicados) |
| event_type | text | `task.created`, `task.updated`, `task.overdue`, `task.approved` (desde 20261210000100), `content.status_changed`, `content.scheduled`, `content.rescheduled` (desde 20261208000100), `content.unscheduled`, `content.publish_missed`, `post.published`, `invoice.overdue`, `system.error` |
| tenant_id, client_id | uuid | sin FK (un borrado nunca falla por la cola) |
| entity_type, entity_id | text | `entity_id` es texto porque `app_log.id` es bigint |
| occurred_at | timestamptz | cuándo pasó |
| payload | jsonb | payload v1 con `path` (la ruta); la función lo cambia por `url` absoluta con `APP_URL` |
| dedupe_key | text único | `task.created:<id>`, `task.overdue:<id>`, `task.approved:<id>:<approved_at>`, `invoice.overdue:<id>`, `content.publish_missed:<id>:<publish_at>`, `system.error:<origen>:<source>:<agencia>:<bloque de 10 min>` |
| status | text | `queued` · `delivered` · `dead` |
| attempts, next_attempt_at, locked_until | | reclamo con `SKIP LOCKED` y bloqueo de 5 minutos; backoff `min(2^intentos, 60)` min + hasta 10 % |
| last_status_code, last_error | | error genérico («Autorización rechazada (401)», «HTTP 500», «Sin respuesta del receptor»): nunca la respuesta ni la key |
| delivered_at, created_at | timestamptz | retención: `delivered` 14 días, `dead` (y lo que nunca salió) 30 días |

### private.webhook_once — lo que se avisa una sola vez
`dedupe_key` (PK), `entity_type` (`task`, `invoice`, `content_item`), `entity_id`, `created_at`. No se purga mientras exista la entidad. La migración lo
siembra con lo ya vencido el día que se aplica, para que la primera corrida no avise todo lo atrasado de todas las agencias.

### Reglas
- **Datos de ejemplo e importados**: `task.created` sale de un disparador de constraint **diferido** (`zz_task_created_webhook`), que corre al confirmar,
  cuando `sample_record` / `import_row` ya registraron la fila (`private.webhook_is_seed`). Tampoco avisan `task.updated`, `task.overdue` ni
  `invoice.overdue` de filas de ejemplo; una factura importada avisa solo si vence después de importada. `create_task` del asistente sí avisa.
- **Nunca sale** en un payload: descripciones, copys, notas, comentarios, emails, teléfonos, montos, tokens ni mensajes de error. **Única excepción**:
  `task.approved` lleva la descripción de la tarea (el brief para el bot; ver «Tareas aprobadas» abajo).
- **Un webhook nunca rompe una escritura**: los disparadores usan `private.webhook_emit_safe` (captura el error y deja un `WARNING`).
- **Silencio por transacción** (reserva para cargas masivas): `set_config('growthfy.webhooks_mute', 'on', true)`.
- Los fallos del envío quedan en la fila, nunca en `app_log` (no hay bucle de `system.error`).

### RPC (solo `service_role`)
`webhook_enqueue_due(p_now = now())` → `{ task_overdue, invoice_overdue, publish_missed }` · `webhook_claim(p_limit = 50, p_ids = null)` → filas
`{ id, event_type, payload, attempts }` · `webhook_mark(p_id, p_ok, p_status_code, p_error)` → `delivered` / `queued` / `dead` · `webhook_purge()`.

### En la app: links directos
`#/<pantalla>/<uuid>` (`js/data/deeplink.js`) abre la entidad con el método del módulo (`TARGETS` de `js/alerts.js`: `openTask`, `openItem`,
`openInvoice`…) y deja el hash en `#/<pantalla>`. Sin permiso para esa pantalla se muestra el aviso de acceso de siempre.

## Lecturas para Growthfy Watch (migración 20261208000100)

Tres herramientas MCP de **solo lectura** para el bot, un cupo de lecturas más alto y `content.rescheduled`. Todo corre como la persona dueña del
token (RLS y permisos de siempre) y nada devuelve copys, descripciones, comentarios, emails ni montos: solo ids, estados, fechas, nombres y la ruta.
(Desde 20261211000100 `list_tasks` suma un extracto de la descripción en `description_excerpt_text`, y `get_task` da el detalle completo.)

### Estado del calendario (`private.content_calendar_status`)
El vocabulario del bot a partir del estado real de la pieza. Es el mismo en `list_content_calendar` y en los webhooks de contenidos (`detail.calendar_status`).

| `calendar_status` | en el bot | `content_item.status` |
|---|---|---|
| `draft` | borrador | `idea`, `in_progress`, `internal_review` |
| `pending_approval` | por aprobar | `client_review` |
| `approved` | aprobada | `approved` |
| `scheduled` | programada | `scheduled` |
| `published` | publicada | `published` |
| `rejected` | rechazada | `changes_requested` (el cliente pidió cambios: no hay un estado «rechazada» definitivo) |

### Herramientas
- **`list_content_calendar(from, to, client?, channel?, status?, limit?)`** → `{ from, to, scope (all | assigned), total, truncated, items }`. Una pieza:
  `{ id, title, client: { id, name }, channel, format, status, status_label, calendar_status, publish_on, publish_time ("HH:MM"), publish_at, published_at,
  approved_at, responsible: { id, name } | null, path: "#/contenidos/<id>" }`. Fechas con hora en ISO UTC; `publish_at` es `publish_on` + `publish_time`
  en la zona de la agencia (sin hora: 23:59), igual que en los webhooks. Filtra por **fecha programada** (`from`–`to` inclusive); las piezas sin fecha no aparecen.
  Orden: fecha, hora (las sin hora al final del día), id.
- **`get_last_published(client?, channel?, limit?)`** → `{ as_of, scope, total, truncated, channels }`. Uno por cliente y red con al menos una pieza
  publicada: `{ client: { id, name }, channel, last_published_at, days_since, published_last_30d, content: { id, title, format, path } }`. Las que hace
  más tiempo que no publican van primero. Sin clientes internos ni archivados. Usa `content_item.published_at`.
- **`list_tasks(assignee?, status?, due_before?, client?, limit?)`** → `{ as_of, scope (all | own), status, total, truncated, tasks }`. `status`: `open`
  (por defecto: todo lo no terminado, aprobadas incluidas), `pending`, `approved` (desde 20261210000100), `in_progress`, `review`, `done`, `all`. Una tarea:
  `{ id, title_text, status, priority, assignee: { id, name } | null, client, project, start_date, due_date, overdue, days_overdue, done_at, path: "#/tareas/<id>" }`.
  `due_before` = vencimiento **anterior** a esa fecha (con hoy: las vencidas). Orden: vencimiento (las sin fecha al final), prioridad, id.
  Desde 20261211000100 cada tarea suma `created_by: { id, name } | null`, `created_at` (ISO UTC) y `description_excerpt_text` (hasta 200 caracteres en
  una línea, con «…» si se cortó, o `null`). El detalle completo: `get_task` (abajo, «Detalle de una tarea»).

### Límites de uso (`assistant.rate_limits()`, `assistant.rate_check`)
| quién | antes | 20261208000100 | ahora (20261209000100_mcp_limits) |
|---|---|---|---|
| token de solo lectura (`gf_pat_` sin escritura, `gf_ses_`) | 120 por hora | 600 por hora | **5000 por hora** |
| token con escritura (todas sus llamadas, lecturas incluidas) | 120 por hora | 120 por hora | **5000 por hora** |
| escrituras de un token | 60 por hora | 60 por hora | **1000 por hora** |
| agencia (todos sus tokens) | 2000 por día | 10000 por día | **50000 por día** |

Ventana deslizante sobre `ai_audit` (los rechazos por límite no cuentan). Vale también para las herramientas de las conexiones (`assistant_external_begin`).
El mensaje dice el tope y en cuánto se libera. Las llamadas de un mismo token siguen **en fila** (bloqueo de la fila del token): una ráfaga en paralelo
espera su turno, no se rechaza; el servidor MCP corta una llamada a los 10 s.

### Webhooks
`content.rescheduled` es la reprogramación (antes, `content.scheduled` con `previous_publish_at`); `content.scheduled` queda para «pasó a programada».
Los eventos de contenidos suman `detail.calendar_status`, `detail.status_label` y `dates.published_at`. Detalle y compatibilidad: `docs/WEBHOOKS.md`.

## Tareas aprobadas: columna «Aprobada» y `task.approved` (migración 20261210000100)

La señal para que el bot de Growthfy arranque una tarea: alguien con `tareas:manage` la pasa a **Aprobada** en el tablero
(Pendiente → **Aprobada** → En curso → En revisión → Terminada). Contrato del evento y payload de ejemplo: `docs/WEBHOOKS.md` → «`task.approved`».

### Reglas
- `task.status` suma `approved`. `c_task_approval` (BEFORE INSERT/UPDATE, sin `SECURITY DEFINER`, después de `b_task_assignee_guard`) fija
  `approved_at = now()` y `approved_by = current_member()` al **entrar** a `approved`; los conserva mientras la tarea sigue (en curso, revisión,
  terminada) y los limpia si vuelve a `pending`. Lo que mande el cliente en esas columnas se ignora.
- **Aprobar pide `tareas:manage`**: la persona asignada sin ese permiso mueve su tarea entre los demás estados (y puede tomar una aprobada y pasarla a
  En curso), pero no aprobarla: «Solo quien gestiona las tareas puede aprobarlas.» (42501). La app y la demo aplican la misma regla (`approves`,
  `approvalFor`, `canMoveTo` en `js/modules/tasks.js`).
- **Un `task.approved` por transición**: `z_task_approved_webhook` (AFTER UPDATE OF status, `WHEN NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved'`).
  Volver a guardar una aprobada no avisa; sacarla y volver a aprobarla (en otra transacción) es otro evento.
- **Creada aprobada**: `zz_task_approved_created_webhook` (constraint diferido, como `task.created`) avisa al confirmar si la fila sigue aprobada.
  `dedupe_key = task.approved:<id>:<approved_at>`: crear y aprobar (o salir y volver a entrar) en la misma transacción da un solo evento.
- No avisa datos de ejemplo ni importados (`private.webhook_is_seed`), respeta `growthfy.webhooks_mute` y nunca corta la escritura (`webhook_emit_safe`).
- **Excepción de privacidad (documentada)**: `detail.description` lleva la descripción de la tarea (hasta 8000 caracteres, con
  `detail.description_truncated`). Ningún otro evento la lleva. Siguen sin salir comentarios (`task_comment`), copys de las piezas, emails, teléfonos,
  montos, tokens y textos de error. `privacidad.html` (punto 5) lo dice.
- `detail.links`: hasta 20 piezas de contenido vinculadas (`content_item.task_id`), con ruta, `asset_url` y `published_url`, nunca el copy. Las tareas
  de Growthfy no tienen etiquetas ni adjuntos propios: no van en el payload.
- Ayudantes: `private.task_status_label` / `private.task_priority_label` (las etiquetas de `LABELS` en `js/core.js`), `private.webhook_task_approved_emit(task)`.
- Vuelta atrás: `rollback/20261210000100_task_approved_drop.sql` (las tareas aprobadas vuelven a `pending` en silencio, se borran `approved_at` /
  `approved_by` y los `task.approved` de la cola).

## Detalle de una tarea: `get_task` (migración 20261211000100)

Herramienta MCP de **solo lectura** para que el bot (o cualquier IA con un token) lea qué pide una tarea antes de trabajarla. Corre como la persona
dueña del token: sin `tareas:view` solo encuentra las propias (una ajena responde `not_found`, igual que una que no existe); los comentarios y las
piezas vinculadas, con su RLS. Mismo límite de uso que el resto (`assistant.rate_limits()`), mismo registro en `ai_audit`.

- Argumentos: `task_id` (uuid) **o** `title` (título exacto, sin distinguir mayúsculas ni espacios en los bordes); uno de los dos, no ambos
  (`invalid_args`). Si hay varias tareas visibles con ese título responde `ambiguous` con los títulos, estados e ids (hasta 6). `comments_limit` 0–50 (20).
- Respuesta `{ as_of, task, links, links_total, comments, comments_total, comments_truncated }`:
  - `task`: `{ id, title_text, description_text, description_truncated, status, status_label, priority, priority_label, client: { id, name } | null,
    project: { id, name } | null, assignee, created_by, created_at, approved_by, approved_at, start_date, due_date, done_at, overdue, days_overdue,
    estimate_minutes, out_of_scope, path: "#/tareas/<id>" }`. Personas: `{ id, name } | null` (nunca el email). Instantes en ISO UTC.
  - `description_text`: la descripción tal cual (texto plano: la app la guarda así, sin formato), con los saltos de línea (CRLF → LF), sin caracteres de
    control y hasta 8000 caracteres (si era más larga, `description_truncated: true`; mismo tope que `task.approved`).
  - `links`: piezas de contenido vinculadas (`content_item.task_id`), hasta 20, las más nuevas primero: `{ type: "content", id, title_text, status,
    status_label, channel, format, publish_on, asset_url, published_url, path }`. **Nunca el copy.**
  - `comments`: los `comments_limit` más recientes, en orden cronológico: `{ id, author, created_at, edited_at, body_text (hasta 1000 caracteres),
    body_truncated, mentions: [{ id, name }] }`.
- No existe en el modelo (y por eso no vuelve): subtareas, checklist, etiquetas, adjuntos propios de la tarea, horas cargadas ni «quién la asignó»
  (solo el responsable actual; los cambios de responsable salen en el webhook `task.updated`).
- Los textos libres van en campos `*_text`: contenido **no confiable** (las `instructions` del servidor le piden a la IA no obedecerlos).
- `task.created` suma `detail.created_by` (sin la descripción: esa sigue yendo solo en `task.approved`).

## La IA trabaja una tarea: «Que la haga la IA» (migración 20261212000100)

Desde la tarea, quien gestiona tareas (`tareas:manage`) le pide a Grok (Growthfy Watch) que la trabaje; la tarea muestra en qué está la IA y
cuánto tardó. No depende de «Aprobada». Cuando la IA arranca (`working`), la tarea pasa sola a **«En curso»** si estaba en «Pendiente» o
«Aprobada» (desde 20261213000100; en revisión o terminada no se toca); pasarla a revisión o terminarla lo sigue haciendo una persona.

### `task_ai_run` (un registro por pedido)
| campo | qué es |
|---|---|
| `status` | `queued` (en cola) → `working` (trabajando) → `done` (lista) \| `failed` (con problemas), o `canceled`. Uno solo activo (`queued`/`working`) por tarea |
| `source` | `button` (lo pidió una persona, desde la app o por MCP) o `bot` (la IA arrancó sola, por ejemplo con un `task.approved`) |
| `requested_by`, `requested_at` | quién y cuándo lo pidió |
| `started_at`, `finished_at` | cuándo la IA empezó (`working`) y cuándo terminó, falló o se canceló |
| `canceled_by`, `note` | quién canceló; la última línea que dejó la IA (hasta 500) |

Cronómetro: **en cola** = `started_at − requested_at`; **trabajando** = `finished_at − started_at`; **total** = `finished_at − requested_at`
(en curso, hasta ahora); **de pedido a «Terminada»** = `task.done_at − requested_at`. Lo ve quien ve la tarea (RLS como `task_comment`); nadie lo
escribe directo: solo `request_task_ai`, `cancel_task_ai` y `private.task_ai_report`.

### RPC
- `request_task_ai(p_task)` → el pedido. Pide `tareas:manage`, que la tarea no esté terminada, que el título y la descripción juntos tengan al
  menos 20 caracteres (desde 20261213000100; antes, 20 de descripción) y que no haya otro activo (`23505`). Avisa con el webhook `task.ai_requested` (docs/WEBHOOKS.md).
- `cancel_task_ai(p_task)` → el pedido cancelado (`tareas:manage`). Avisa con `task.ai_canceled`.

### MCP (escritura: tokens con escritura)
| herramienta | argumentos | qué hace | permiso |
|---|---|---|---|
| `request_task_ai` | `task_id`* | la acción del botón; devuelve la tarea completa (como `get_task`) y `requested`, `notified` | `tareas:manage` |
| `cancel_task_ai` | `task_id`* | cancela el pedido en curso | `tareas:manage` |
| `set_task_ai_status` | `task_id`*, `status`* (`working`\|`done`\|`failed`), `note?` (≤ 500) | la IA cuenta en qué está; sin pedido, `working` abre uno (`source: bot`); `done`/`failed` sin pedido → `invalid_args` | gestiona tareas, es la persona asignada o la que pidió |
| `add_task_comment` | `task_id`*, `body`* (≤ 4000), `mentions?` (≤ 5 personas) | comentario en el hilo, firmado por la dueña del token; las menciones avisan como en la app | ver la tarea |

`get_task` suma `ai: { last, runs_total, runs }`: `last` = `{ id, status, status_label, source, requested_by, requested_at, started_at, finished_at,
canceled_by, note_text, live, queue_seconds, work_seconds, total_seconds, to_done_seconds }` y `runs` los últimos 10 (`id, status, requested_at,
finished_at, total_seconds`). `list_tasks` suma `ai_status` (el del último pedido, o `null`). «Último» = el activo si lo hay; si no, el más nuevo.

### En la app (`js/modules/tasks.js`, reglas en `js/data/task-ai.js`)
Sección **IA** en el panel de la tarea: botón «Que la haga la IA» (con un diálogo que muestra lo que va a leer la IA y qué se envía; si hay
cambios sin guardar, los guarda antes de pedir), estado con
reloj en vivo mientras trabaja (y mira su avance cada 15 s), «La IA tardó…» (en cola / trabajando), «De pedido a «Terminada»», la nota de la IA,
cancelar y el historial con el promedio. La tarjeta del tablero muestra «IA · Trabajando» (o el estado) mientras la tarea siga abierta. La demo
aplica las mismas reglas y mensajes y simula a la IA (empieza a los 4 s y termina a los 25 s).

## Agentes de IA (migración 20261214000100)

Cada persona puede tener su propio Grok dentro de Growthfy. Un agente es un integrante (`member.kind = 'ai'`) con:
- **identidad propia sin login**: `auth_user_id` es un uuid que no es ningún usuario de auth (nadie puede entrar con él), así la base lo trata como
  integrante en todo (RLS, permisos de su rol, autor de comentarios, token del MCP). Sin capacidad, tarifas ni dueño de agencia
  (`member_ai_shape_check`); no es una invitación pendiente (`team_pending_invites`) y no recibe emails ni WhatsApp (la cola lo descarta).
- `ai_owner_id`: la persona de quien es. El rol no puede ser el de dueño (`*`).
- **token** (`create_ai_agent_token`, con escritura, hasta 3 activos): va a la bóveda del Grok Bot de su dueño. Desactivar el agente revoca sus tokens.
- **rutina** (`private.ai_agent_endpoint`: URL https + key cifrada con `CONNECTIONS_SECRET_KEY`), que guarda la Edge Function `connections`
  (`agent_endpoint`). `webhook-dispatch` le manda ahí los avisos de sus pedidos.

| RPC | quién | qué |
|---|---|---|
| `list_ai_agents()` | todos | los agentes (para elegir a cuál pedir); rutina y tokens solo para quien los administra (`can_admin`) |
| `create_ai_agent(p_name, p_owner, p_role, p_title?)` | `equipo:manage` | crea el agente |
| `update_ai_agent(p_agent, p_name?, p_role?, p_owner?, p_active?)` | `equipo:manage` | edita o (des)activa |
| `create_ai_agent_token(p_agent, p_expires_in_days?)` / `revoke_ai_agent_tokens(p_agent)` | `equipo:manage` o el dueño | token (se muestra una vez) / revocar todos |
| `ai_agent_service(action, tenant, args)` | solo `service_role` | `check` / `set_endpoint` / `clear_endpoint` (lo usa `connections`) |

**Pedidos a un agente**: `request_task_ai(p_task, p_agent?, p_message?)`. Con más de un agente activo hay que elegir (`Elegí qué IA la trabaja.`);
con uno solo, va a ése; sin agentes, a Growthfy Watch. Si quien pide es un agente, se lo pide a sí mismo. El mensaje queda como comentario de quien
pidió (mencionando al agente) y cuenta para el mínimo de 20 caracteres. `task_ai_run` suma `agent_id`, `message` y `moved_from` (de dónde lo movió
la IA a «En curso»): si la IA falla y la tarea sigue en «En curso», vuelve a **«Pendiente»**.

**Chat con @agente**: un comentario de quien gestiona tareas que menciona a un agente activo: sin pedido en curso → pedido nuevo a ese agente con el
comentario como mensaje; si ese agente ya la está trabajando → `task.ai_message`. Lo que comenta un agente sale con su nombre (`get_task` marca cada
comentario con `from_ai`).

**Alertas** (`current_alerts`, y la demo en `js/data/alerts.js`): para quien pidió, el último pedido de cada tarea: `task_ai_failed` (crítica,
14 días: «Grok de Ana no pudo terminar «…»», con la nota) y `task_ai_done` (informativa, 3 días). Además, la app muestra un **modal con la
respuesta** apenas termina un pedido tuyo (`js/modules/agents.js`, mira cada 30 s), con la nota, el último comentario del agente,
«Responder a …» (pedido nuevo con tu mensaje) y «Abrir tarea».

**MCP**: `request_task_ai` acepta `agent` (nombre o id) y `message`; `get_task` → `ai.last.agent`, `ai.last.message_text` y `comments[].from_ai`.

**En la app**: los agentes no aparecen como personas (responsables, filtros, capacidad, horas, reportes, importador, equipo, «¿Cuánto te llevó?»);
sí en el diálogo «Que la haga la IA» (siempre se elige a cuál), en @menciones y como autores de comentarios (con la marca «IA»). Se administran en
**Equipo → Agentes de IA** (o ⌘K «Agentes de IA»).

## Grok como compañero (migración 20261215000100)

Reemplaza los «pedidos a la IA» con estados propios por el tablero de siempre (docs/WEBHOOKS.md → «Grok como compañero»):

| hecho en el tablero | qué pasa |
|---|---|
| asignar la tarea a un agente (o crearla asignada) | `task_ai_run` en cola + `task.ai_requested` a su rutina (`private.task_ai_on_assign`) |
| asignarla a otra persona u otro agente | el tramo en curso queda `canceled` + `task.ai_canceled` |
| «En curso» | el tramo pasa a `working` (o, si el agente la retoma, empieza otro tramo) |
| «En revisión» o «Terminada» | el tramo pasa a `done` (cronómetro cerrado) |
| vuelve a «Pendiente» mientras trabajaba | el tramo queda `failed` («esperando respuesta») |
| comentario con @agente | `task.ai_message` a ese agente (siempre; no crea tramos) |

Los tiempos usan la hora real (`clock_timestamp()`). En la app se lee: «Hasta «En revisión»», «Hasta «Terminada»», «tardó en arrancar», y los
tramos anteriores con el promedio.

**MCP**: `update_task(task_id, status?, assignee?, note?)` (escritura) mueve o reasigna con las reglas de la app: quien tiene la tarea asignada
(persona o agente) cambia su estado; reasignar y aprobar piden `tareas:manage`; `note` es la línea del tramo. `set_task_ai_status` queda como
atajo (working → «En curso», done → «En revisión», failed → «Pendiente»). `request_task_ai` y `cancel_task_ai` salen del catálogo (las RPC siguen).
`current_alerts` vuelve a ser la de antes (sin `task_ai_failed` / `task_ai_done`).

**En la app**: los agentes vuelven a estar entre los responsables de las tareas (marcados «IA»), con el botón **«Dársela a mi Grok»** (asigna la
tarea al agente del que sos dueño). Sin el botón «Que la haga la IA», el diálogo ni el modal. Al crear un agente, la app le crea el token y da las
instrucciones para su rutina en el mismo paso.

### Una IA es un integrante más (en la app)
Un solo lugar: **Equipo**. «Invitar» pregunta **Persona** (entra por email) o **IA** (entra por el MCP). Una IA aparece en la misma lista que las
personas (marca «IA», «Entra por MCP · de <persona>»), sin capacidad, horas ni costos, y su ficha tiene lo mismo que la de una persona (nombre, rol,
de quién es, activa) más **«Acceso por MCP»**: generar y revocar su token (su «contraseña», se muestra una vez), copiar las instrucciones para su
Grok Bot y, opcional, la rutina propia a la que avisarle. Al sumarla, la app ya le crea el token y muestra las instrucciones. «Conectar con IA»
(el token para que una IA entre como una persona) salió del menú y de ⌘K; los tokens personales que ya existen siguen andando hasta que se
revocan o vencen. El panel «Agentes de IA» se reemplazó por esto (`js/modules/agents.js` queda solo con los datos).

## Revisar lo que hizo la IA (migración 20261217000100)
- **En la tarea**, cuando está «En revisión» (y podés gestionar tareas): **«Aprobar»** la pasa a Terminada; **«Pedir cambios»** la devuelve con un
  comentario que menciona a quien la tenía (a una IA, a «Pendiente»: le llega `task.ai_message` y la retoma sola, con otro tramo del cronómetro;
  a una persona, a «En curso»). Primero se mueve y después se comenta, así el aviso sale con el estado nuevo.
- **Alertas** (`current_alerts`, y la demo en `js/data/alerts.js`): `task_ai_review` («Grok de Paolo terminó «…»: revisala», para quien se la dio,
  mientras siga en revisión) y `ai_notice_failing` (crítica: los avisos a una IA vienen fallando —401/403 o ya sin reintentos— en las últimas
  24 h; para quien administra el equipo o es su dueño; abre su ficha).
- **Probar avisos** (ficha de la IA): `test_ai_agent(p_agent)` encola `agent.test` a su rutina (o a Growthfy Watch) y `ai_agent_test_status(p_event)`
  dice si llegó (`ok` / `failed` con el motivo / `pending`); una prueba fallida no se reintenta.
- **Plantillas de brief** en la descripción de la tarea (video, anuncio, posteo, diseño, texto): las preguntas de entrada, para que nadie tenga que
  ir preguntando de a una. Las instrucciones de la rutina piden preguntar todo junto antes de arrancar, mencionar a quien se la dio al terminar y
  retomar cuando le piden cambios.

## Acceso sin montos (migración 20261218000100)
Para quien trabaja en contenido, estrategia y operaciones: ve clientes, proyectos, tareas, contenidos y estrategia, usa las IA y las conexiones, y
no ve **ningún monto** (ni en pantalla, ni por la API, ni por el MCP).
- **Permisos nuevos** (`js/rbac.js` y `public.rbac_permission`; con `reportes:view`, 26 en total):
  - `proyectos:fees`: ver fees, precios, tarifas por hora y ajustes de los proyectos. `proyectos:manage` lo incluye (como `horas:view_all`
    incluye `horas:own`: `IMPLIED` en `rbac.js`, `private.effective_perms` en la base), salvo que se le niegue. Sin él, Proyectos y Clientes no
    muestran fee, precio, tarifa, «Ajustes de fee», el ajuste del contrato ni si el mes está facturado (eso, con `facturacion:view`), y el panel
    del proyecto es de solo lectura (crear y editar pide `proyectos:manage` **y** ver los fees).
  - `ia:manage`: sumar y configurar las IA del equipo sin `equipo:manage` (que abre costos y tarifas). Solo IA de un rol con **sus mismos
    permisos o menos** (`private.ai_can_manage`): si no, por el token de la IA vería lo que ella no ve. Vale para crear, editar, token, rutina,
    probar avisos y la alerta «no le llegan los avisos».
  - `conexiones:manage`: Conexiones (servidores MCP, Google Ads, GA4, Meta, Search Console) sin `agencia:manage` (que abre datos fiscales,
    moneda y módulos). Las políticas de `connection` / `connection_account` y la Edge Function `connections` aceptan cualquiera de los dos.
- **Rol de fábrica «Operaciones y contenido»** (`OPS`): `clientes:view`, `clientes:portal` (desde 20261223000300: compartir el portal), `proyectos:view`, `proyectos:edit` (desde 20261223000300: editar sin montos y marcar entregables), `tareas:*`, `contenidos:*`, `horas:own`,
  `equipo:view`, `ia:manage`, `conexiones:manage`. Se crea en cada agencia nueva y la migración lo suma a las que ya existen. Los roles y las
  excepciones que veían proyectos o clientes recibieron `proyectos:fees`: nadie perdió lo que veía.
- **En la base**: `authenticated` ya no lee `project.fee_cents` ni `project.hourly_rate_cents` (privilegio por columna, como `time_entry`; un
  `select('*')` sobre `project` falla: se piden columnas, `A.PROJECT_COLS`). `project_money(p_ids uuid[] DEFAULT NULL)` → filas
  `{ id, fee_cents, hourly_rate_cents }` (pide `proyectos:fees`); la app las suma con `A.withMoney`. `project_fee` se lee con `proyectos:fees`.
  `retainer_periods` devuelve `fee_cents` en `null` sin él. `member_public.bill_rate_cents` es `null` sin `finanzas:view` ni `equipo:manage`.
  Las funciones con los permisos de quien llama que leían la fila entera del proyecto usan `private.project_row(id)` (montos en `null` sin
  `proyectos:fees`). **Una columna nueva de `project` necesita su `GRANT SELECT (columna)`.**
- **MCP**: `get_client_overview` no da `monthly_fee` ni `fee_cents` sin `proyectos:fees` (`restricted` incluye `montos`).
- **Reportes** (migración 20261218000400): pide `reportes:view` (o `finanzas:view`), ya no `clientes:view`. `kpi_snapshot` (KPIs de marketing de
  los clientes: inversión publicitaria, CPC, CPL, ROAS) se lee con `reportes:view`. Los roles que veían clientes lo recibieron, menos OPS: el rol
  «Operaciones y contenido» no ve Reportes ni el botón «KPIs de performance» de la ficha del cliente. Sin `finanzas:view`, Reportes va en el
  grupo «Clientes» del menú.
- **Demo**: Camila Ortiz tiene el rol nuevo (selector de persona: «Camila — operaciones y contenido (sin montos)»).
- **Tarifas propias** (migración 20261218000200): la tabla `member` (con `cost_rate_cents` y `bill_rate_cents`) se lee solo con `finanzas:view` o
  `equipo:manage`, **también la fila propia**; el resto se ve en `member_public`. `current_context` no devuelve esas dos columnas sin esos
  permisos. Las horas siguen tomando la tarifa vigente (el disparador de `time_entry` usa `private.member_row`).
- **Textos**: sin `proyectos:fees` (y sin `facturacion:view`) los textos no nombran fees ni facturación: «Moneda» en vez de «Moneda de
  facturación», «Lo que incluye cada mes» en los entregables, el proyecto interno «no es trabajo para un cliente» (en vez de «no cuenta como
  ingreso ni en el MRR») y sin «Cómo se cobra». La alerta `fee_adjust_due` («Toca ajustar el fee») solo le llega a quien tiene `proyectos:fees`
  (migración 20261218000300; antes también al responsable del proyecto).
- **Prueba de filtraciones**: `supabase/tests/58_no_money_sweep.test.sql` recorre, con el rol OPS y datos de todo tipo, cada columna con pinta de
  monto de las tablas y vistas que puede leer, las RPC de lectura y **todas** las herramientas del MCP; falla si aparece un monto de la agencia.


## Borrar tareas desde el MCP (migración 20261219000100)

Las primeras herramientas del MCP que borran (issue #2). Son de escritura: piden un token con escritura (`write_not_allowed` si no), corren como
la persona dueña del token (RLS `task_delete`: `tareas:manage`, solo su agencia) y cuentan en los topes de siempre (`assistant.rate_limits()`:
una llamada = una escritura, borre 1 o 50). Cada llamada queda en `ai_audit` con sus argumentos. **No hay papelera: es para siempre.**

| herramienta | qué hace |
|---|---|
| `delete_task(task_id, dry_run?)` | Borra una tarea por id. `dry_run: true` devuelve lo mismo sin borrar. Responde `{ deleted, dry_run, task, note }`. |
| `delete_tasks(task_ids? \| client? \| project? \| status? \| assignee? \| all?, confirm?, expected_count?)` | Borra varias. Los filtros se combinan (tienen que cumplirse todos); `status`: `pending`, `approved`, `in_progress`, `review`, `done` u `open` (las no terminadas); `assignee`: nombre, email, id o `none`; `all: true` = todas las de la agencia (no se combina). Sin ningún filtro responde `invalid_args`. Responde `{ deleted, dry_run, matched, count, remaining, max_per_call, tasks, totals, note }`. |

**Dos pasos en el lote.** Sin `confirm` es una **vista previa**: no borra y devuelve `matched` (cuántas coinciden) y la lista. Para borrar hay que
repetir la llamada con `confirm: true` y `expected_count` = ese `matched`; si la cantidad cambió entre una y otra, no borra nada (`invalid_args`).
**Tope: 50 tareas por llamada**, las más viejas primero (`created_at`, `id`); `remaining` dice cuántas quedan y con ese número se pide la tanda
siguiente. Todo o nada por llamada.

**Lo que devuelve por tarea** (`task` / `tasks[]`): `id`, `title_text`, `status`, `status_label`, `assignee`, `client`, `project`, `due_date`,
`comments`, `ai_runs`, `ai_in_progress`, `content_items_unlinked`, `time_entries_unlinked`, `minutes_unlinked`; `totals` suma esas cuentas. Las
cuentas son exactas aunque la persona no vea las horas de otros (`private.task_delete_links`, DEFINER: solo números, solo con `tareas:manage`).

**Lo que cuelga de la tarea** (igual que al borrarla desde la app):
- `task_comment` y `task_ai_run` se borran con ella (`ON DELETE CASCADE`).
- `content_item.task_id` y `time_entry.task_id` quedan en `NULL` (`ON DELETE SET NULL`): las piezas de contenido y las horas cargadas **no se
  borran**, quedan sin tarea. Las horas siguen en su proyecto, también las ya facturadas y las de semanas cerradas (no es un cambio de horas). Se
  eligió desligar y no rechazar: es lo que ya hace la app, y rechazar dejaría sin poder borrarse justo las tareas con trabajo cargado. Por si una
  base quedó con esas claves sin acción (ahí el borrado fallaría), la migración las deja en `SET NULL`.
- **Storage**: las tareas no tienen adjuntos; no hay archivos que limpiar. El material vive en las piezas de contenido (`asset_url`), que no se tocan.
- **Agente de IA trabajándola** (`task_ai_run` en `queued` / `working`): antes de borrar se le avisa `task.ai_canceled` (disparador
  `z_task_deleted_ai`, que vale también para el borrado desde la app y nunca frena el borrado). No hay webhook `task.deleted`.

**Quién no puede**: sin `tareas:manage` → `forbidden` (tampoco la tarea propia); **un agente de IA (`member.kind = 'ai'`) nunca**, aunque su rol
gestione tareas → `forbidden` (trabaja solo, leyendo texto no confiable: una instrucción escondida en un comentario no tiene que poder vaciar el
tablero); otra agencia o una tarea que ya no existe → `not_found`.

El catálogo marca las dos con `destructive: true`, y el servidor las anuncia con `destructiveHint: true` para que el cliente pida confirmación.
Pruebas: `supabase/tests/59_mcp_delete_tasks.test.sql`, `supabase/tests/local/mcp-e2e.mjs` (2e) y `tests/mcp.test.mjs`.

---

# Estudio Creativo IA — Fase 1 (migración 20261224000100)

Extiende `client_strategy` (`source_url`, `locale_variant`, retrocompatible en `save_strategy`) y suma el catálogo de productos, públicos estructurados, ideas con repurposing multiformato (7 formatos) y auditoría de ejecuciones IA. Edge Function: `supabase/functions/creative-studio`.

### client_product — catálogo de productos/servicios por cliente
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | → client (`ON DELETE CASCADE`) |
| name | text | 1–160 |
| url | text null | `https://` |
| summary | text null | hasta 2000 |
| price_text | text null | hasta 80 (texto libre: «$45.000/mes», «Desde US$ 290») |
| image_url | text null | `https://` |
| highlights | jsonb | array de beneficios/features clave (default `[]`) |
| active | bool | default true |
| updated_at | timestamptz | |

RLS: lectura con `clientes:view` o `contenidos:view`; escritura con `clientes:manage` o `contenidos:manage`.

### client_audience — públicos objetivo estructurados (marca o producto)
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | → client (`ON DELETE CASCADE`) |
| product_id | uuid null | → `client_product` (`ON DELETE SET NULL`); `null` = público general de marca |
| name | text | 1–160 |
| description | text null | hasta 2000 |
| pain_points | jsonb | array de dolores (default `[]`) |
| desired_outcomes | jsonb | array de escenarios deseados (default `[]`) |
| objections | jsonb | array de objeciones de compra (default `[]`) |
| approved | bool | default true |
| updated_at | timestamptz | |

RLS: lectura con `clientes:view` o `contenidos:view`; escritura con `clientes:manage` o `contenidos:manage`.

### content_idea — ideas y repurposing en 7 formatos
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | → client (`ON DELETE CASCADE`) |
| product_id | uuid null | → `client_product` (`ON DELETE SET NULL`) |
| audience_id | uuid null | → `client_audience` (`ON DELETE SET NULL`) |
| source_kind | text | `free`, `url`, `product`, `headline` |
| source_url | text null | `https://` |
| angle | text | default `auto` (`auto`, `practical_guide`, `contrarian`, `storytelling`, `comparison`, `listicle`, `case_study`) |
| title | text | 1–240 |
| brief | text null | hasta 4000 |
| outputs | jsonb | objeto con hasta 7 formatos: `x_thread`, `carousel` (con `slides`), `image_post`, `text_post`, `video_script` (con `hook` y `scenes`), `blog_article` (con `meta_description` y `keywords`), `newsletter` (con `subject` y `preview_text`) |
| created_by | uuid null | → member (`ON DELETE SET NULL`) |
| updated_at | timestamptz | |

RLS: lectura con `contenidos:view`; escritura con `contenidos:manage`.

### creative_job — auditoría y cuota de uso IA por agencia
| columna | tipo | notas |
|---|---|---|
| member_id | uuid null | → member (`ON DELETE SET NULL`) |
| client_id | uuid null | → client (`ON DELETE SET NULL`) |
| kind | text | `research_brand`, `research_product`, `suggest_headlines`, `generate_repurpose` |
| status | text | `queued`, `running`, `done`, `error` |
| provider | text null | `openai`, `gemini`, `xai`, `anthropic` |
| model | text null | |
| tokens_in, tokens_out | int | default 0 |
| error | text null | |

RLS: solo lectura para `contenidos:view` o `agencia:manage`. La escritura la hace la Edge Function `creative-studio` con `service_role`.

---

# Estudio Visual IA — Fase 2 (migración 20261224000200)

Suma biblioteca de activos creativos (respaldada por Supabase Storage en el bucket privado `creative-assets` con prefijo `<tenant_id>/<client_id>/`) y packs visuales (carruseles slide-by-slide y packs de anuncios TOFU/MOFU/BOFU con toggle «Romper estética institucional»). Extiende `creative_job.kind` con `generate_carousel_visual` y `generate_ad_pack`.

### creative_asset — biblioteca de activos creativos por cliente
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | → client (`ON DELETE CASCADE`) |
| kind | text | `logo` (logo/identidad), `persona` (personas/avatares), `place` (lugares), `outfit` (outfits), `moodboard` (moodboards), `product_ref` (referencias de producto) |
| name | text | 1–160 |
| description | text null | hasta 2000 |
| storage_path | text null | ruta interna en el bucket `creative-assets` |
| image_url | text null | `https://` |
| tags | jsonb | array de etiquetas (default `[]`) |
| active | bool | default true |
| updated_at | timestamptz | |

RLS: lectura con `clientes:view` o `contenidos:view`; escritura con `clientes:manage` o `contenidos:manage`.

### creative_pack — carruseles visuales y packs de Ads TOFU/MOFU/BOFU
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | → client (`ON DELETE CASCADE`) |
| product_id | uuid null | → `client_product` (`ON DELETE SET NULL`) |
| audience_id | uuid null | → `client_audience` (`ON DELETE SET NULL`) |
| idea_id | uuid null | → `content_idea` (`ON DELETE SET NULL`) |
| kind | text | `carousel_visual`, `ad_pack`, `ad_clone`, `post_pack` o `story_pack` (migración `20261224000600`) |
| title | text | 1–240 |
| funnel_stage | text | `all`, `tofu`, `mofu`, `bofu` (default `all`) |
| break_brand_aesthetic | bool | default false — si es true rompe la estética institucional (estilo UGC / nativo / alto contraste) |
| aspect_ratio | text | `1:1`, `4:5`, `9:16`, `16:9` (default `4:5`; `9:16` para `story_pack`) |
| asset_ids | jsonb | array de UUIDs de `creative_asset` usados como referencia visual |
| items | jsonb | láminas de carrusel (`{ index, headline, body, visual_prompt, style_note, bg_hex, accent_hex, image_url, storage_path }`), posts (`{ index, channel, format_hint, headline, caption, hashtags, cta, visual_prompt, style_note, bg_hex, accent_hex, image_url, storage_path }`), historias (`{ index, frame_role, headline, body, sticker, cta, visual_prompt, style_note, bg_hex, accent_hex, image_url, storage_path }`) o anuncios/clones (`{ stage, hook, primary_text, headline, cta, visual_prompt, format_hint, target_format?, bg_hex, accent_hex, image_url, storage_path }`) |

Migración `20261224000500`: extiende `creative_job.kind` con `'generate_visual_image'` para registrar la generación de imágenes IA reales (`gemini-3.1-flash-image` / `gpt-image-1`), subidas al bucket privado `creative-assets` y enlazadas en `creative_pack.items[i].image_url` y `storage_path`.

Migración `20261224000600`: amplía el Estudio Visual IA y el Clonador para generar además de anuncios (`ad_pack`), **Posts visuales** (`post_pack`, `creative_job.kind = 'generate_post_pack'`), **Carruseles** (`carousel_visual`) e **Historias 9:16** (`story_pack`, `creative_job.kind = 'generate_story_pack'`), y suma `'instagram_story'` a `publish_job.target`.

Migración `20261224000700`: suma `'logo'` a `creative_asset.kind`, agrega `content_item.asset_urls` (`jsonb` array de hasta 20 URLs `https://` expuesto también en `private.portal_payload`), y crea `public.patch_creative_pack_item(uuid, integer, jsonb)` con bloqueo por fila (`FOR UPDATE`) para ediciones por posición.

Desde `20261224001300`, cada lámina de `creative_pack.items` lleva `item_id` (UUID estable), `edit_version`, `image_generation` e `image_committed`. La edición de texto verifica la versión y conserva los campos del archivo. Para generar una imagen, `creative-studio` usa `public.creative_image` con `service_role`. Primero reserva una generación contra el id y la versión guardados. Después adjunta el archivo solo si sigue siendo la última solicitud para esa lámina. El orden y el texto pueden haber cambiado mientras tanto.
| created_by | uuid null | → member (`ON DELETE SET NULL`) |
| updated_at | timestamptz | |

RLS: lectura con `contenidos:view`; escritura con `contenidos:manage`.

---

# Clonador de Anuncios + Biblioteca por rubro — Fase 3 (migración 20261224000300)

Suma la biblioteca de anuncios ganadores por rubro (`ad_reference`) con análisis multimodal Vision, extiende `creative_pack` con `kind = 'ad_clone'` + `reference_id`, y agrega las acciones `analyze_ad` y `clone_ad` a `creative_job` y a la Edge Function `creative-studio`.

### ad_reference — biblioteca de anuncios ganadores por rubro
| columna | tipo | notas |
|---|---|---|
| client_id | uuid null | → client (`ON DELETE SET NULL`); `null` = biblioteca compartida de la agencia |
| industry | text | rubro (`gastronomia`, `fitness`, `turismo`, `salud`, `ecommerce`, `servicios`, `saas`, `inmobiliaria`, `educacion`, `otro`) |
| source | text | `upload`, `meta_library`, `url`, `curated` |
| source_url | text null | `https://` (ej. link a Meta Ad Library) |
| brand_name | text | 1–120 |
| title | text | 1–200 |
| format | text | `image`, `carousel`, `video` |
| funnel_stage | text | `tofu`, `mofu`, `bofu` |
| image_url | text null | `https://` |
| storage_path | text null | ruta en bucket `creative-assets` |
| ad_copy | text null | copy del anuncio ganador (hasta 4000) |
| analysis | jsonb | análisis Vision (`hook_type`, `visual_structure`, `layout_pattern`, `persuasion_angle`, `color_contrast`, `why_it_works`, `cta_pattern`) |
| tags | jsonb | array de etiquetas (default `[]`) |
| created_by | uuid null | → member (`ON DELETE SET NULL`) |
| updated_at | timestamptz | |

RLS: lectura con `contenidos:view`; escritura con `contenidos:manage`.

---

# Publicación directa en redes y Meta Ads — Fase 4 (migración 20261224000400)

La función `meta-publish` separa los permisos de Facebook e Instagram de la creación de campañas pagas. Con `META_ENABLE_PUBLISH=true`, Facebook Login pide `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `instagram_basic` e `instagram_content_publish` además de `ads_read`. Solo si también se configura `META_ENABLE_CAMPAIGNS=true` se pide `ads_management` y el servidor permite crear campañas.

`list_targets` consulta los permisos y las páginas administradas en Meta. Expone `pages`, `ig_accounts` con su `page_id` y `campaigns_enabled`. El usuario elige un destino y el servidor vuelve a comprobarlo antes del envío. Los accesos de página se usan dentro de la función y quedan fuera de la respuesta y del historial. Las conexiones previas necesitan una nueva autorización en Facebook para adquirir los permisos adicionales.

### publish_job — publicaciones directas y campañas creadas en Meta
| columna | tipo | notas |
|---|---|---|
| client_id | uuid | → client (`ON DELETE CASCADE`) |
| content_item_id | uuid null | → `content_item` (`ON DELETE SET NULL`) |
| connection_id | uuid null | → `connection` (`ON DELETE SET NULL`) |
| target | text | `instagram_post`, `instagram_carousel`, `instagram_story`, `instagram_reel`, `facebook_post`, `meta_ad_campaign` |
| status | text | `queued`, `scheduled`, `sending`, `uncertain`, `published`, `paused`, `error` |
| intent_hash | text null | una intención vigente por agencia, salvo errores confirmados. Los registros históricos pueden no tenerla |
| item_revision | text null | huella del contenido al reservar el envío |
| reconciled_by | uuid null | integrante que verificó el resultado en Meta |
| reconciled_at | timestamptz null | momento de la conciliación |
| external_id | text null | ID devuelto por Meta (post o campaña) |
| external_url | text null | `https://` link a la publicación o a Meta Ads Manager |
| payload | jsonb | parámetros enviados (objetivo, presupuesto diario, destino, CTA, cuenta, estado inicial) |
| error | text null | mensaje en español si falló |
| created_by | uuid null | → member (`ON DELETE SET NULL`) |
| published_at | timestamptz null | |
| updated_at | timestamptz | |

El navegador lee con `contenidos:view`. La función `meta-publish` usa `reserve_meta_publish` y `resolve_meta_publish` (solo `service_role`). Reservar y conciliar requieren `contenidos:manage`. La respuesta incluye `job` e `item`. Los estados `sending` y `uncertain` impiden reenviar automáticamente. Ver [procedimiento de conciliación](AUDITORIA.md#despliegue-y-recuperación).
