# Bots de la agencia en Growthfy · Arquitectura sobre el stack de Vercel

**Estado al 11 de diciembre de 2026.** Esta es una propuesta de arquitectura. El prototipo está disponible únicamente en la demo. Simula las ejecuciones en el navegador, sin infraestructura remota ni archivos reales. La aplicación con sesión usa Equipo para administrar agentes, permisos, tokens y avisos. Tareas usa los registros de `task_ai_run`. Una asignación por sí sola no confirma que el agente comenzó a trabajar. Los servicios y endpoints de la propuesta requieren implementación y pruebas de aislamiento antes de habilitarse.

Prototipo UI interactivo ya montado:
- Vista: `views/bots.html` (`Ahora · Bots · Trabajo · Semana` + paneles de corrida, configuración y máquina virtual `/workspace`)
- Lógica y API: `js/modules/bots.js` y `js/data/bots.js`
- Estilos: `ui/modules/bots.css`
- Integración con Tareas y Equipo: `js/modules/tasks.js`, `views/tasks.html`, `js/modules/team.js`, `views/team.html`

---

## 1. Principios de producto

1. **Cada bot es un compañero conversacional como Grok Bot, compartido por toda la agencia (`tenant_id`).**
   Al abrir cualquier bot en `#/bots`, el centro de trabajo es un **Chat persistente compartido** donde cualquier integrante del equipo le pide tareas puntuales, le adjunta contexto de un cliente o le dice en lenguaje natural *«armame un flujo todos los lunes a las 9 para revisar esto»*. Todo el equipo lee el mismo hilo, ve quién pidió cada cosa y abre los archivos generados.
2. **Flujos (rutinas) en lenguaje natural, igual que las Routines de Grok Bot.**
   Cada bot tiene su pestaña **Flujos** (`public.bot_flow`): instrucciones en español disparadas por horario (**Vercel Cron**), por eventos internos de Growthfy (**Webhooks → Vercel Queues**, como `task.created`, `task.approved`, `invoice.overdue`) o a pedido con un clic. Se pueden crear desde el formulario o pidiéndoselo directamente al bot en el chat (`flujo_guardar`), y cada ejecución deja su entrega en el mismo chat del bot y en `/workspace`.
3. **Plantel extensible (`+ Nuevo bot`) + observabilidad operativa.**
   Además de los especialistas de fábrica (`Investigador`, `Coordinador`, `Vigía`, `Clasificador`, `Redactor`, `Planificador`, `Revisor`, `Auditor Web`, `Ejecutivo`, `Analista de Pauta`, `Director Operativo`), la agencia puede crear bots propios a medida. Y en **Métricas y corridas**, **Ahora**, **Trabajo** y **Semana** mantiene toda la auditoría de tiempos, tokens, herramientas, rechazos y cadenas `Pasó por`.
4. **Una computadora real y persistente por agencia (`Vercel Sandbox` + `Vercel Drives`).**
   Cada agencia tiene su propia **microVM Linux Firecracker** con un disco persistente **Vercel Drive** montado en `/workspace`, donde los bots corren Python, Node o Playwright y dejan entregables reales que todo el equipo inspecciona desde Growthfy.
5. **Misma seguridad en la base y supervisión humana.**
   Cada bot es un `member` (`kind = 'ai'`, `ai_owner_id = NULL`) con rol RBAC acotado y alcance de clientes (`scope_clients`). La clave `service_role` jamás entra a la microVM (solo un token efímero `gf_ses_`), y ningún bot pasa tareas a `Terminada` ni publica sin revisión humana.

---

## 2. Mapa completo del stack de Vercel + Supabase

```
┌─────────────────────────────────────────────────────────────────────────────────────┐
│                          GROWTHFY FRONTEND (`dist/` en Vercel)                      │
│   `#/bots` (Ahora · Bots · Trabajo · Semana · VM `/workspace`) + `#/tareas`         │
└───────────────────┬──────────────────────────────────────────────▲──────────────────┘
                    │ POST /api/bots/*                             │ Supabase Realtime
                    ▼                                              │ (`bot_run`, `member`)
┌──────────────────────────────────────────────────────────────────┴──────────────────┐
│                     RUNTIME EN LA RAÍZ DEL REPO (`/api/bots/*`)                     │
│                                                                                     │
│  1. Vercel Queues (`@vercel/queue`) + Vercel Cron                                   │
│     • Recibe eventos de `webhook-dispatch` (dedupe por `X-Growthfy-Event-Id`)       │
│     • Dispara barridos programados de `Vigía` y cierres semanales                   │
│                                                                                     │
│  2. Vercel Workflows (`workflow` + `@ai-sdk/workflow` · `WorkflowAgent`)            │
│     • Orquesta corridas durables de minutos, horas o días (`"use workflow"`)        │
│     • Encadena especialistas (`Vigía → Coordinador → Investigador`)                 │
│     • Suspende sin costo esperando OK humano (`waiting_approval` / `@bot`)          │
│                                                                                     │
│  3. Vercel AI SDK + Vercel AI Gateway                                               │
│     • Ruteo multi-modelo (Haiku / Flash-Lite / GPT-6.1 / Sonnet 5.5 / Grok 4.7)     │
│     • Failover automático («Respondido al 2.º intento»), caché y tope por agencia   │
│                                                                                     │
│  4. Vercel Sandbox (`@vercel/sandbox`) + Vercel Drives (`/workspace`)               │
│     • 1 microVM Firecracker aislada por agencia + disco persistente Vercel Drive    │
│     • Snapshot dorado VHS (Node 22 + Python 3.13 + Playwright Chromium → < 1 s)     │
│     • Hiberna sola al terminar el paso; conserva `/workspace/clientes/<slug>/...`   │
└─────────────────────────────────────────┬───────────────────────────────────────────┘
                                          │ Token corto del bot (`gf_ses_...`)
                                          ▼
┌─────────────────────────────────────────────────────────────────────────────────────┐
│                        SUPABASE (Postgres + RLS + MCP RPCs)                         │
│  `member (kind='ai')` · `bot_config` · `bot_sandbox` · `bot_run` · `bot_memory`     │
│  `assistant_call` (aplica RLS + `scope_clients` + escribe `ai_audit`)               │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Por qué la máquina virtual (`Vercel Sandbox` + `Vercel Drives`) es clave

Igual que Grok Bot tiene su propia computadora persistente, en el stack de Vercel eso lo resuelven **dos piezas nativas combinadas**:

### 3.1. Aislamiento real por agencia (Firecracker microVM)
- Cada agencia (`tenant_id`) corre en su propia **microVM Firecracker** con kernel Linux dedicado (`@vercel/sandbox`), nunca compartiendo proceso ni sistema de archivos con otra agencia.
- Políticas de red de salida controladas: acceso habilitado al endpoint MCP de Growthfy, y para bots como `Auditor Web` salida HTTP/HTTPS auditada hacia los dominios declarados en `client.website`.

### 3.2. Persistencia real entre corridas y entre bots (`Vercel Drives` + Snapshots VHS)
- **Snapshot dorado del producto (`growthfy-agency-base`):** imagen pre-armada con Ubuntu, Node 22, Python 3.13 (`pandas`, `matplotlib`, `weasyprint`, `openpyxl`), Playwright + Chromium y el cliente CLI interno `gf-mcp`. Gracias a la compresión **VHS (Vercel Hive Snapshot)**, despertar una microVM con Chromium incluido tarda **menos de 1 segundo** (evitando los ~30 s de instalar paquetes en frío).
- **Disco persistente por agencia (`Vercel Drive` montado en `/workspace`):**
  ```
  /workspace/
  ├── agencia/
  │   ├── PLAYBOOK.md              # Reglas operativas compartidas del equipo
  │   └── plantillas/              # Plantillas de reportes e informes de la agencia
  └── clientes/
      ├── fitbox-gimnasios/
      │   ├── guia-marca.md        # Sincronizada desde Estrategia
      │   ├── diagnostico-alcance.md
      │   └── exports/             # CSVs, gráficos y borradores de entregas
      └── clinica-sonrisa/
          ├── ga4-auditoria-turnos.json
          └── capturas/            # Capturas de Playwright hechas por Auditor Web
  ```
- **Ciclo de vida económico (hibernación automática):**
  1. **Pasos livianos sin VM** (`Clasificador` validando un brief en 8 s o `Vigía` leyendo métricas SQL): corren directo en **Vercel Fluid Compute** dentro del step del Workflow, sin levantar la microVM.
  2. **Pasos con computadora** (`Investigador` corriendo análisis en Python, `Redactor` armando entregables largos en `/workspace`, `Auditor Web` abriendo una landing con Playwright): el step reanuda la microVM de la agencia con su `Vercel Drive` adjunto, ejecuta los comandos bash/Python/Playwright, vuelca los archivos actualizados y al cerrar el step la microVM **hiberna automáticamente** (cero gasto de CPU mientras nadie la usa).

---

## 4. Estructura en la raíz del repositorio

Siguiendo la decisión de alojar todo directo en la raíz sin romper el sitio estático actual (`dist/`):

```
growthfy/
├── api/
│   └── bots/
│       ├── chat.ts             # Chat compartido (AI SDK streamText + tool flujo_guardar + Sandbox)
│       ├── run-flow.ts         # Ejecuta un flujo (rutina) a pedido y publica el resultado en el chat
│       ├── webhook.ts          # Recibe POST de Supabase webhook-dispatch → dispara flujos por evento
│       ├── cron-flows.ts       # Vercel Cron → dispara los flujos programados activos de cada agencia
│       ├── approve.ts          # Reanuda o cancela un Workflow pausado (human-in-the-loop)
│       └── workspace-file.ts   # Lee metadatos/preview de /workspace para el drawer de VM
├── workflows/
│   ├── coordinator.ts          # "use workflow": ruteo y encadenamiento (Pasó por)
│   ├── specialists.ts          # Definición de WorkflowAgent por especialista + tools
│   └── steps/
│       ├── growthfy-mcp.ts     # "use step": emite gf_ses_ corto y llama assistant_call
│       └── agency-sandbox.ts   # "use step": despierta @vercel/sandbox + Drive /workspace
├── build.mjs                   # Sigue armando dist/ para el front sin cambios
├── package.json                # Suma ai, @ai-sdk/workflow, workflow, @vercel/sandbox, @vercel/queue
└── vercel.json                 # Mantiene dist/, cabeceras CSP y suma crons + queues
```

### Paquetes en `package.json` raíz
El front (`index.html`, `js/*`, `views/*`, `ui/*`) **sigue sin bundler ni dependencias en el navegador** (`build.mjs` solo copia `PUBLIC_DIRS` y `PUBLIC_FILES` a `dist/`, así que `node_modules` nunca va al cliente). Las dependencias de `package.json` las empaqueta Vercel exclusivamente para `/api/bots/*` y `/workflows/*`:

```json
{
  "dependencies": {
    "ai": "^6.0.0",
    "@ai-sdk/workflow": "^1.0.0",
    "workflow": "^5.8.0",
    "@vercel/sandbox": "^1.0.0",
    "@vercel/queue": "^1.0.0",
    "@supabase/supabase-js": "^2.118.0",
    "zod": "^4.0.0"
  }
}
```

### Ejemplo de step con la microVM persistente (`workflows/steps/agency-sandbox.ts`)

```ts
import { Sandbox } from '@vercel/sandbox';

export async function runInAgencyVm(opts: {
  tenantId: string;
  driveId: string;
  snapshotId: string;
  sessionToken: string;
  command: string[];
}) {
  "use step";

  const sandbox = await Sandbox.create({
    snapshot: opts.snapshotId, // Snapshot dorado VHS (< 1 s de arranque)
    drives: [{ id: opts.driveId, mountPath: '/workspace' }],
    timeout: 300_000,
    env: {
      // Token efímero con el rol RBAC del bot, nunca service_role
      GROWTHFY_MCP_TOKEN: opts.sessionToken,
    },
  });

  try {
    const proc = await sandbox.runCommand({
      cmd: opts.command[0],
      args: opts.command.slice(1),
      cwd: '/workspace',
    });
    return {
      exitCode: proc.exitCode,
      stdout: (await proc.stdout()).slice(0, 32_000),
      stderr: (await proc.stderr()).slice(0, 8_000),
    };
  } finally {
    await sandbox.stop(); // Persiste cambios en el Drive y vuelve a hibernar
  }
}
```

---

## 5. Modelo de datos en Supabase (próxima migración)

Reutiliza `public.member` (`kind = 'ai'`, `ai_owner_id = NULL`), `public.ai_audit` y `public.task_ai_run`, sumando cuatro tablas aisladas por `tenant_id` con RLS:

1. **`public.bot_config`**
   - `id uuid PK` (= `member.id` del bot en esa agencia), `tenant_id uuid`, `slug text` (`investigador`, `coordinador`, `vigia`, `clasificador`, `redactor`, `planificador`, `revisor`, `auditor-web`, `ejecutivo`, `pauta`, `director`), `shape text`, `color text`, `model text` (ID en Vercel AI Gateway), `uses_vm boolean`, `scope_mode text` (`all_active` | `selected`), `scope_clients uuid[]`, `monthly_token_cap bigint`.
   - Se siembra automáticamente en `create_agency` (5 prendidos de bajo riesgo + 6 apagados listos para activar).
2. **`public.bot_sandbox`**
   - `tenant_id uuid PK`, `drive_id text`, `base_snapshot_id text`, `status text` (`hibernated` | `running`), `disk_used_mb int`, `workspace_index jsonb` (metadatos de archivos recientes en `/workspace` para mostrar en la UI sin despertar la VM), `updated_at timestamptz`.
3. **`public.bot_run` y `public.bot_run_step`**
   - `id uuid PK`, `tenant_id uuid`, `bot_id uuid`, `workflow_run_id text` (ID en Vercel Workflows), `chain uuid[]` (`Pasó por`), `status text` (`running` | `waiting_approval` | `done` | `failed` | `canceled`), `retries int`, `title text`, `subtitle text`, `client_id uuid`, `project_id uuid`, `task_id uuid`, `approval_prompt text`, `output text`, `duration_sec int`, `input_tokens int`, `output_tokens int`, `cost_usd_cents int`, `started_at timestamptz`, `finished_at timestamptz`.
   - Publicada en `supabase_realtime` para que la pestaña `#/bots` actualice sola a todo el equipo.
4. **`public.bot_flow` (rutinas persistentes de cada bot)**
   - `id uuid PK`, `tenant_id uuid`, `bot_id uuid`, `name text`, `trigger_kind text` (`cron` | `event` | `manual`), `cron_expr text null`, `event_type text null` (`task.created`, `task.approved`, `invoice.overdue`, etc.), `instructions text`, `active boolean`, `runs_count int`, `last_run_at timestamptz`, `created_by uuid`.
   - Expuesta también como herramienta `flujo_guardar` en el bucle del **Vercel AI SDK**, de modo que cuando alguien escribe en el chat *«armá un flujo cada viernes para revisar entregas»*, el propio bot inserta el flujo y confirma en el hilo.
5. **`public.bot_message` (hilo de chat compartido por toda la agencia)**
   - `id uuid PK`, `tenant_id uuid`, `bot_id uuid`, `role text` (`user` | `bot`), `author_id uuid` (persona o bot), `client_id uuid null`, `body text`, `tools_used text[]`, `workspace_path text null`, `flow_id uuid null`, `run_id uuid null`, `created_at timestamptz`.
   - Publicada en `supabase_realtime` junto con **UI Message Streams** del AI SDK para que cualquier persona del equipo vea en vivo tanto lo que escribe otro compañero como los pasos y respuestas del bot.
6. **`public.bot_memory`**
   - `id uuid PK`, `tenant_id uuid`, `bot_id uuid null` (`null` = vale para todo el plantel), `client_id uuid null` (`null` = toda la agencia), `note text`, `created_by uuid`, `created_at timestamptz`.
   - Se sincroniza además en `/workspace/agencia/PLAYBOOK.md` y `/workspace/clientes/<slug>/MEMORIA.md` al iniciar una corrida.

### Refuerzo de seguridad: alcance por cliente en `assistant_call`
Cuando `assistant_call` detecta que el portador del token es un bot con `bot_config.scope_mode = 'selected'`, fija `set_config('growthfy.allowed_clients', ...)` en la transacción local; cualquier lectura de otro cliente devuelve `forbidden` y suma al contador de **«lecturas rechazadas: pidió datos fuera del alcance de su rol»**.

---

## 6. Costos estimados por agencia (modelos + microVM)

Combinando ruteo en **Vercel AI Gateway** + **hibernación de Vercel Sandbox**:

| Componente | Uso típico mensual (agencia de 15 clientes) | Costo estimado / mes |
|---|---|---|
| **Modelos livianos** (`Vigía` en Haiku 5.5 + `Clasificador` en Flash-Lite) | ~1.200 chequeos/triajes cortos sin despertar VM | US$ 0,90 – 1,50 |
| **Modelos potentes** (`Investigador`, `Redactor`, `Coordinador` en Sonnet 5.5 / GPT-6.1) | ~180 corridas profundas con caché de prompt | US$ 4,50 – 7,50 |
| **Vercel Sandbox + Drive (`/workspace`)** | ~6 a 10 horas efectivas de CPU activa al mes (hibernada el 98 % del tiempo) + 2–5 GB de Drive | US$ 1,50 – 3,50 |
| **Vercel Workflows + Queues + Fluid Compute** | Orquestación de pasos y webhooks | Incluido / < US$ 1,00 |
| **Total costo infraestructura por agencia** | | **~US$ 7 a US$ 13 / mes** |

Esto permite incluir los **5 bots base** con un tope mensual sano en el abono de Growthfy (monitoreado en `#/bots → Semana`) y ofrecer mayor cupo de corridas intensivas / `Auditor Web` / `Director Operativo` como expansión de plan.

---

## 7. Secuencia de implementación de producción

1. **Fase 1 (hecha en este prototipo):** UI unificada en `#/bots` (`Ahora · Bots · Trabajo · Semana` + inspector de VM `/workspace`), retiro de agentes externos de `Equipo`, asignación compartida en `Tareas` y persistencia para todo el equipo en `?demo`.
2. **Fase 2 (migración SQL):** crear `bot_config`, `bot_sandbox`, `bot_run`, `bot_run_step`, `bot_memory`, `bots_agency_snapshot()` y el filtro de `scope_clients` en `assistant_call`, con su test SQL (`supabase/tests/67_bots.test.sql`).
3. **Fase 3 (runtime en Vercel sin VM):** sumar dependencias en `package.json`, crear `/api/bots/webhook.ts`, `/api/bots/trigger.ts`, `/api/bots/approve.ts` y los primeros `WorkflowAgent` (`Vigía`, `Clasificador`, `Coordinador`, `Investigador`) conectados a **Vercel AI Gateway** y **Vercel Queues**, apuntando `WATCH_WEBHOOK_URL` de Supabase a `https://<dominio>/api/bots/webhook`.
4. **Fase 4 (microVM en Vercel Sandbox + Drive):** publicar el snapshot dorado `growthfy-agency-base` con Node/Python/Playwright, aprovisionar el `Vercel Drive` `/workspace` al activar el primer paso con VM de cada agencia y encender `Redactor` con archivos reales y `Auditor Web` con Playwright.
