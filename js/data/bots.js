// Catálogo, chat compartido, flujos (rutinas), métricas y microVM (/workspace) de los Bots de la agencia.
// Todo pertenece a la agencia (tenant_id): todo el equipo conversa en el mismo hilo de cada bot,
// comparte sus flujos programados o por evento, ve los archivos que deja en /workspace y audita sus corridas.

export const BOTS_STORAGE_KEY = 'gf:demo:bots:v2';

/** Catálogo inicial de bots persistentes de la agencia sobre el stack de Vercel. */
export const BOT_CATALOG = [
  {
    id: 'bot-investigador',
    slug: 'investigador',
    name: 'Investigador',
    shape: 'shield',
    color: '#ea580c',
    active: true,
    role_id: 'r-ACCOUNT',
    model: 'anthropic/claude-sonnet-5.5',
    model_label: 'Claude Sonnet 5.5',
    runtime: 'Vercel Workflow + Sandbox microVM',
    uses_vm: true,
    trigger: 'Chat directo, flujos y alertas de Vigía',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Cruza KPIs, horas, entregables y cobranzas en su microVM con Python y archivos',
    summary_no_hours: 'Cruza KPIs, entregables y cobranzas en su microVM con Python y archivos',
    rail_kind: 'runs',
    rejected_7d: 9,
    rejected_reason: 'pidió costos internos o datos fuera del alcance de su rol.',
    quick_prompts: [
      'Revisá qué clientes están con margen en riesgo hoy y dejame el resumen en /workspace',
      'Armá un flujo todos los lunes 09:00 para detectar proyectos mensuales pasados de alcance',
      'Analizá la situación actual de FitBox Gimnasios y qué deberíamos cobrar aparte',
    ],
    tools: [
      { name: 'kpis_consultar', calls: 94, hours: false },
      { name: 'horas_resumir', calls: 68, hours: true },
      { name: 'sandbox_python', calls: 54, hours: false },
      { name: 'workspace_leer_escribir', calls: 47, hours: false },
      { name: 'entregables_estado', calls: 39, hours: false },
      { name: 'facturas_vencidas', calls: 21, hours: false },
    ],
  },
  {
    id: 'bot-coordinador',
    slug: 'coordinador',
    name: 'Coordinador',
    shape: 'hex',
    color: '#2563eb',
    active: true,
    role_id: 'r-OPS',
    model: 'openai/gpt-6.1-terra',
    model_label: 'GPT-6.1 Terra',
    runtime: 'Vercel Workflow · Router durable',
    uses_vm: true,
    trigger: 'Chat del equipo, Vercel Queues y @menciones',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Recibe pedidos por chat, reparte trabajo a otros bots y coordina con el equipo',
    summary_no_hours: 'Recibe pedidos por chat, reparte trabajo a otros bots y coordina con el equipo',
    rail_kind: 'messages',
    messages_7d: 108,
    failed_7d: 0,
    rejected_7d: 0,
    rejected_reason: '',
    quick_prompts: [
      'Repartí las tareas urgentes o vencidas de esta semana y avisame qué necesita OK humano',
      'Creá un flujo cuando se apruebe una tarea para derivarla al especialista que corresponda',
      '¿Qué pendientes tenemos frenados esperando al cliente hoy?',
    ],
    tools: [
      { name: 'tarea_leer', calls: 112, hours: false },
      { name: 'bot_derivar', calls: 86, hours: false },
      { name: 'comentario_mencionar', calls: 49, hours: false },
      { name: 'aprobacion_pedir', calls: 19, hours: false },
      { name: 'memoria_consultar', calls: 15, hours: false },
    ],
  },
  {
    id: 'bot-vigia',
    slug: 'vigia',
    name: 'Vigía',
    shape: 'circle',
    color: '#16a34a',
    active: true,
    role_id: 'r-VIEWER',
    model: 'anthropic/claude-haiku-5.5',
    model_label: 'Claude Haiku 5.5',
    runtime: 'Vercel Cron + Queues · cada 15 min',
    uses_vm: false,
    trigger: 'Flujos por horario, webhooks y consultas rápidas',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Monitorea consumo del mes, facturas vencidas y desvíos en Google y Meta',
    summary_no_hours: 'Monitorea ritmo de entregas, facturas vencidas y desvíos en Google y Meta',
    rail_kind: 'checks',
    checks_7d: 28,
    alerts_7d: 7,
    rejected_7d: 3,
    rejected_reason: 'intentó leer cuentas publicitarias todavía no vinculadas a un cliente.',
    quick_prompts: [
      'Hacé un barrido ahora mismo de facturas vencidas y ajustes de fee pendientes',
      'Armá un flujo todos los días a las 08:30 que revise si cayó algún conector de Google o Meta',
      '¿Qué clientes tienen entregas o aprobaciones atrasadas hoy?',
    ],
    tools: [
      { name: 'proyectos_ritmo', calls: 140, hours: false },
      { name: 'horas_consumo_mes', calls: 112, hours: true },
      { name: 'kpis_variacion', calls: 84, hours: false },
      { name: 'cobranzas_atrasadas', calls: 56, hours: false },
      { name: 'contenidos_frenados', calls: 42, hours: false },
    ],
  },
  {
    id: 'bot-clasificador',
    slug: 'clasificador',
    name: 'Clasificador',
    shape: 'clover',
    color: '#db2777',
    active: true,
    role_id: 'r-OPS',
    model: 'google/gemini-2.5-flash-lite',
    model_label: 'Gemini 2.5 Flash-Lite',
    runtime: 'Vercel Queues · baja latencia',
    uses_vm: false,
    trigger: 'Al crear tarea o por consulta en el chat',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Revisa briefs nuevos, detecta datos faltantes y frena pedidos fuera de alcance',
    summary_no_hours: 'Revisa briefs nuevos, detecta datos faltantes y frena pedidos fuera de alcance',
    rail_kind: 'fast',
    rejected_7d: 2,
    rejected_reason: 'pidió montos de propuestas sin permiso comercial.',
    quick_prompts: [
      'Revisá las tareas abiertas de FitBox Gimnasios y decime cuáles están fuera de alcance',
      'Armá un flujo cada vez que entre una tarea nueva para validar que el brief esté completo',
    ],
    tools: [
      { name: 'brief_validar', calls: 64, hours: false },
      { name: 'alcance_comparar', calls: 58, hours: false },
      { name: 'entregables_pactados', calls: 47, hours: false },
      { name: 'prioridad_sugerir', calls: 39, hours: false },
    ],
  },
  {
    id: 'bot-redactor',
    slug: 'redactor',
    name: 'Redactor',
    shape: 'cloud',
    color: '#0d9488',
    active: true,
    role_id: 'r-SPECIALIST',
    model: 'anthropic/claude-sonnet-5.5',
    model_label: 'Claude Sonnet 5.5',
    runtime: 'Vercel Workflow + Sandbox microVM',
    uses_vm: true,
    trigger: 'Chat creativo, tareas asignadas y cierres de mes',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Escribe grillas, anuncios, guiones y reportes mensuales en /workspace',
    summary_no_hours: 'Escribe grillas, anuncios, guiones y reportes mensuales en /workspace',
    rail_kind: 'runs',
    rejected_7d: 4,
    rejected_reason: 'intentó publicar directo sin pasar por revisión del equipo.',
    quick_prompts: [
      'Armá un borrador de resumen mensual para Clínica Sonrisa y guardalo en /workspace',
      'Creá 3 ganchos de anuncios para Nómade Hostels pensando en temporada alta',
      'Armá un flujo el día 28 de cada mes para dejar listos los reportes narrativos de todos los clientes',
    ],
    tools: [
      { name: 'guia_marca_leer', calls: 52, hours: false },
      { name: 'workspace_leer_escribir', calls: 44, hours: false },
      { name: 'catalogo_productos', calls: 38, hours: false },
      { name: 'pieza_borrador_crear', calls: 31, hours: false },
      { name: 'comentario_dejar', calls: 27, hours: false },
    ],
  },
  // ---- Apagados de fábrica (se prenden con un clic para toda la agencia)
  {
    id: 'bot-planificador',
    slug: 'planificador',
    name: 'Planificador',
    shape: 'cube',
    color: '#7c3aed',
    active: false,
    role_id: 'r-OPS',
    model: 'anthropic/claude-sonnet-5.5',
    model_label: 'Claude Sonnet 5.5',
    runtime: 'Vercel Workflow · planificación',
    uses_vm: true,
    trigger: 'Al ganar propuesta o por pedido en su chat',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Parte un proyecto u onboarding en fases y tareas semanales',
    summary_no_hours: 'Parte un proyecto u onboarding en fases y tareas semanales',
    rail_kind: 'runs',
    rejected_7d: 0,
    rejected_reason: '',
    quick_prompts: [
      'Desarmá el onboarding pendiente de TechNova en tareas concretas para esta semana',
    ],
    tools: [
      { name: 'onboarding_listar', calls: 0, hours: false },
      { name: 'capacidad_consultar', calls: 0, hours: true },
      { name: 'tareas_proponer_lote', calls: 0, hours: false },
    ],
  },
  {
    id: 'bot-revisor',
    slug: 'revisor',
    name: 'Revisor',
    shape: 'diamond',
    color: '#4f46e5',
    active: false,
    role_id: 'r-SPECIALIST',
    model: 'openai/gpt-6.1-terra',
    model_label: 'GPT-6.1 Terra',
    runtime: 'Vercel Workflow · control de calidad',
    uses_vm: false,
    trigger: 'Antes de pasar contenido al cliente',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Revisa lo que armó Redactor contra el brief y la guía de marca',
    summary_no_hours: 'Revisa lo que armó Redactor contra el brief y la guía de marca',
    rail_kind: 'runs',
    rejected_7d: 0,
    rejected_reason: '',
    quick_prompts: [
      'Revisá todas las piezas en revisión interna contra la guía de marca de cada cliente',
    ],
    tools: [
      { name: 'pieza_leer', calls: 0, hours: false },
      { name: 'guia_marca_leer', calls: 0, hours: false },
      { name: 'cambios_sugerir', calls: 0, hours: false },
    ],
  },
  {
    id: 'bot-qa',
    slug: 'auditor-web',
    name: 'Auditor Web',
    shape: 'ring',
    color: '#0284c7',
    active: false,
    role_id: 'r-VIEWER',
    model: 'google/gemini-3.8-flash',
    model_label: 'Gemini 3.8 Flash',
    runtime: 'Vercel Sandbox · Firecracker + Playwright',
    uses_vm: true,
    trigger: 'Antes de lanzar campaña y cada lunes',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Prueba landings, formularios y píxeles con Playwright en la microVM',
    summary_no_hours: 'Prueba landings, formularios y píxeles con Playwright en la microVM',
    rail_kind: 'runs',
    rejected_7d: 0,
    rejected_reason: '',
    quick_prompts: [
      'Abrí la landing de Clínica Sonrisa con Playwright y verificá que dispare el evento de turno',
    ],
    tools: [
      { name: 'sandbox_abrir_url', calls: 0, hours: false },
      { name: 'pixel_verificar', calls: 0, hours: false },
      { name: 'formulario_probar', calls: 0, hours: false },
    ],
  },
  {
    id: 'bot-cuentas',
    slug: 'ejecutivo',
    name: 'Ejecutivo',
    shape: 'arch',
    color: '#d97706',
    active: false,
    role_id: 'r-ACCOUNT',
    model: 'anthropic/claude-sonnet-5.5',
    model_label: 'Claude Sonnet 5.5',
    runtime: 'Vercel Workflow · con aprobación humana',
    uses_vm: true,
    trigger: 'Viernes 16:00 y por pedido en el chat',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Prepara minutas, seguimientos de propuestas y resúmenes semanales',
    summary_no_hours: 'Prepara minutas, seguimientos de propuestas y resúmenes semanales',
    rail_kind: 'runs',
    rejected_7d: 0,
    rejected_reason: '',
    quick_prompts: [
      'Prepará el mensaje de estado semanal para cada cliente activo sin enviarlo',
    ],
    tools: [
      { name: 'actividad_cliente_leer', calls: 0, hours: false },
      { name: 'propuestas_vistas', calls: 0, hours: false },
      { name: 'borrador_mensaje', calls: 0, hours: false },
    ],
  },
  {
    id: 'bot-pauta',
    slug: 'pauta',
    name: 'Analista de Pauta',
    shape: 'tri',
    color: '#0891b2',
    active: false,
    role_id: 'r-SPECIALIST',
    model: 'xai/grok-4.7',
    model_label: 'Grok 4.7',
    runtime: 'Vercel Workflow + Sandbox microVM',
    uses_vm: true,
    trigger: 'Sincronización diaria Google y Meta',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Detecta fatiga creativa y subas de costo por resultado en anuncios',
    summary_no_hours: 'Detecta fatiga creativa y subas de costo por resultado en anuncios',
    rail_kind: 'runs',
    rejected_7d: 0,
    rejected_reason: '',
    quick_prompts: [
      'Compará inversión y costo por conversión del mes en Clínica Sonrisa y Nómade Hostels',
    ],
    tools: [
      { name: 'meta_ads_kpis', calls: 0, hours: false },
      { name: 'google_ads_kpis', calls: 0, hours: false },
      { name: 'creativos_comparar', calls: 0, hours: false },
    ],
  },
  {
    id: 'bot-director',
    slug: 'director',
    name: 'Director Operativo',
    shape: 'prism',
    color: '#475569',
    active: false,
    role_id: 'r-FINANCE',
    model: 'anthropic/claude-opus-5.5',
    model_label: 'Claude Opus 5.5',
    runtime: 'Vercel Cron + Sandbox microVM',
    uses_vm: true,
    trigger: 'Cierre semanal de la agencia',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: 'Propone mejoras al margen, ajustes de fee y procesos cada semana',
    summary_no_hours: 'Propone mejoras al margen, ajustes de fee y procesos cada semana',
    rail_kind: 'runs',
    rejected_7d: 0,
    rejected_reason: '',
    quick_prompts: [
      'Armá el diagnóstico ejecutivo de rentabilidad y cuellos de botella de la agencia',
    ],
    tools: [
      { name: 'agencia_metricas', calls: 0, hours: false },
      { name: 'ajustes_pendientes', calls: 0, hours: false },
      { name: 'margen_por_cliente', calls: 0, hours: true },
    ],
  },
];

export const GATEWAY_MODELS = [
  { id: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5 · rápido y económico' },
  { id: 'google/gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite · triaje instantáneo' },
  { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash · multimodal equilibrado' },
  { id: 'openai/gpt-6.1-terra', label: 'GPT-6.1 Terra · coordinación y revisión' },
  { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5 · análisis y redacción' },
  { id: 'xai/grok-4.7', label: 'Grok 4.7 · investigación y pauta' },
  { id: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5 · dirección profunda' },
];

export const BOT_SHAPES = [
  { id: 'shield', label: 'Escudo', color: '#ea580c' },
  { id: 'hex', label: 'Hexágono', color: '#2563eb' },
  { id: 'circle', label: 'Círculo', color: '#16a34a' },
  { id: 'clover', label: 'Trébol', color: '#db2777' },
  { id: 'cloud', label: 'Nube', color: '#0d9488' },
  { id: 'cube', label: 'Cubo', color: '#7c3aed' },
  { id: 'tri', label: 'Prisma', color: '#0891b2' },
];

export const FLOW_TRIGGERS = [
  { id: 'cron_daily', kind: 'cron', label: 'Todos los días · 08:30 (Vercel Cron)' },
  { id: 'cron_monday', kind: 'cron', label: 'Cada lunes · 09:00 (Vercel Cron)' },
  { id: 'cron_friday', kind: 'cron', label: 'Cada viernes · 16:00 (Vercel Cron)' },
  { id: 'cron_monthly', kind: 'cron', label: 'Día 28 de cada mes · 09:00 (Vercel Cron)' },
  { id: 'ev_task_created', kind: 'event', label: 'Al crearse una tarea (webhook task.created)' },
  { id: 'ev_task_approved', kind: 'event', label: 'Al aprobarse una tarea (webhook task.approved)' },
  { id: 'ev_invoice_overdue', kind: 'event', label: 'Al vencer una factura (webhook invoice.overdue)' },
  { id: 'manual', kind: 'manual', label: 'A pedido desde el chat o botón' },
];

/** Flujos (rutinas estilo Grok Bot) preconfigurados y compartidos por toda la agencia. */
export function buildInitialBotFlows() {
  return [
    {
      id: 'fl-1',
      bot_id: 'bot-investigador',
      name: 'Diagnóstico semanal de alcance y margen',
      trigger_id: 'cron_monday',
      trigger_label: 'Cada lunes · 09:00 (Vercel Cron)',
      active: true,
      last_run_label: 'Hoy 19:14',
      runs_count: 7,
      instructions: 'Revisá todos los clientes activos buscando tareas fuera de alcance, consumo elevado o ajustes de fee vencidos. Cruzá con los KPIs del último mes en Python y guardá el informe en /workspace/agencia/diagnostico-semanal.md.',
      created_by: 'Sofía Ibarra',
    },
    {
      id: 'fl-2',
      bot_id: 'bot-investigador',
      name: 'Investigar desvío cuando avisa Vigía',
      trigger_id: 'manual',
      trigger_label: 'Encadenado desde Vigía / Coordinador',
      active: true,
      last_run_label: 'Hoy 20:51',
      runs_count: 5,
      instructions: 'Cuando Vigía detecte una suba de CPA mayor al 20 % o caída de conversiones en GA4, revisá qué cambió en tareas, creatividades y landing del cliente y dejá la causa probable en el chat y en la tarea.',
      created_by: 'Tomás Herrera',
    },
    {
      id: 'fl-3',
      bot_id: 'bot-coordinador',
      name: 'Ruteo de tareas aprobadas al plantel',
      trigger_id: 'ev_task_approved',
      trigger_label: 'Al aprobarse una tarea (webhook task.approved)',
      active: true,
      last_run_label: 'Hoy 16:12',
      runs_count: 19,
      instructions: 'Leé el brief de la tarea aprobada. Si pide redacción o piezas, pasásela a Redactor con la guía de marca; si pide diagnóstico de métricas, a Investigador. Si falta material, preguntale al responsable en un comentario.',
      created_by: 'Sofía Ibarra',
    },
    {
      id: 'fl-4',
      bot_id: 'bot-vigia',
      name: 'Control diario de cobranzas, ajustes y ritmo',
      trigger_id: 'cron_daily',
      trigger_label: 'Todos los días · 08:30 (Vercel Cron)',
      active: true,
      last_run_label: 'Hoy 08:30',
      runs_count: 28,
      instructions: 'Chequeá facturas vencidas (respetando criterios de memoria por cliente), fechas de ajuste por IPC o dólar superadas y proyectos mensuales que consumen más rápido que el calendario.',
      created_by: 'Martina Sosa',
    },
    {
      id: 'fl-5',
      bot_id: 'bot-clasificador',
      name: 'Filtro anti fuera de alcance en pedidos nuevos',
      trigger_id: 'ev_task_created',
      trigger_label: 'Al crearse una tarea (webhook task.created)',
      active: true,
      last_run_label: 'Hoy 19:58',
      runs_count: 14,
      instructions: 'Compará toda tarea nueva contra los entregables pactados del proyecto mensual. Si excede lo contratado o le faltan datos esenciales al brief, pausá para aprobación humana antes de asignarla.',
      created_by: 'Tomás Herrera',
    },
    {
      id: 'fl-6',
      bot_id: 'bot-redactor',
      name: 'Borradores de reporte narrativo de fin de mes',
      trigger_id: 'cron_monthly',
      trigger_label: 'Día 28 de cada mes · 09:00 (Vercel Cron)',
      active: true,
      last_run_label: 'Hace 8 d',
      runs_count: 4,
      instructions: 'Para cada cliente activo, uní los KPIs sincronizados de Google/Meta con los entregables completados del mes y dejá el borrador en /workspace/clientes/<cliente>/reporte-mes.md para revisión del Account.',
      created_by: 'Camila Ortiz',
    },
  ];
}

/** Conversaciones compartidas iniciales por bot: todo el equipo lee y escribe en el mismo hilo. */
export function buildInitialBotMessages() {
  return [
    // Hilo de Investigador
    {
      id: 'msg-1',
      bot_id: 'bot-investigador',
      role: 'user',
      author_id: 'm2',
      author_name: 'Tomás Herrera',
      time_label: '19:10',
      client_name: 'FitBox Gimnasios',
      body: 'Investigador, fijate por qué se nos cayó tanto la rentabilidad de FitBox este mes y dejame argumentos claros para la reunión de renovación.',
      tools_used: [],
      file_path: null,
      flow_created: null,
    },
    {
      id: 'msg-2',
      bot_id: 'bot-investigador',
      role: 'bot',
      author_id: 'bot-investigador',
      author_name: 'Investigador',
      time_label: '19:14',
      client_name: 'FitBox Gimnasios',
      body: 'Revisé los movimientos del mes de FitBox Gimnasios cruzando tareas, entregas y presupuesto mensual en Python:\n\n• Se absorbieron 3 pedidos fuera de la grilla pactada: las 4 piezas extra del Día del Padre, el banner web pedido por WhatsApp y el video institucional nuevo.\n• Eso explica una caída de 11 puntos en el margen del mes.\n• Dejé el desglose completo listo para presentar en la renovación dentro de /workspace.',
      tools_used: ['tareas_fuera_alcance', 'entregables_estado', 'sandbox_python', 'workspace_leer_escribir'],
      file_path: '/workspace/clientes/fitbox/diagnostico-alcance.md',
      flow_created: null,
    },
    {
      id: 'msg-3',
      bot_id: 'bot-investigador',
      role: 'user',
      author_id: 'm1',
      author_name: 'Sofía Ibarra',
      time_label: '19:22',
      client_name: null,
      body: 'Buenísimo. Dejá armado un flujo todos los lunes a las 9 para que hagas este mismo cruce sobre todos los clientes activos sin que tengamos que acordarnos.',
      tools_used: [],
      file_path: null,
      flow_created: null,
    },
    {
      id: 'msg-4',
      bot_id: 'bot-investigador',
      role: 'bot',
      author_id: 'bot-investigador',
      author_name: 'Investigador',
      time_label: '19:22',
      client_name: null,
      body: 'Listo, Sofía. Creé y activé el flujo «Diagnóstico semanal de alcance y margen» para todos los lunes a las 09:00 en Vercel Cron. Cualquier persona del equipo puede editarlo o correrlo a mano desde la pestaña Flujos.',
      tools_used: ['flujo_guardar'],
      file_path: null,
      flow_created: 'Diagnóstico semanal de alcance y margen',
    },
    // Hilo de Coordinador
    {
      id: 'msg-5',
      bot_id: 'bot-coordinador',
      role: 'user',
      author_id: 'm5',
      author_name: 'Camila Ortiz',
      time_label: '16:08',
      client_name: 'Panadería López',
      body: 'Coordinador, necesito que Redactor arme las variantes de anuncios de fin de semana para las medialunas de Panadería López usando las fotos de Ana.',
      tools_used: [],
      file_path: null,
      flow_created: null,
    },
    {
      id: 'msg-6',
      bot_id: 'bot-coordinador',
      role: 'bot',
      author_id: 'bot-coordinador',
      author_name: 'Coordinador',
      time_label: '16:12',
      client_name: 'Panadería López',
      body: 'Hecho: validé el brief con Clasificador y se lo pasé a Redactor con los activos de Villa Urquiza. Ya dejó las 3 variantes TOFU/MOFU/BOFU en /workspace y pasó la tarea a «En revisión».',
      tools_used: ['tarea_leer', 'bot_derivar', 'comentario_mencionar'],
      file_path: '/workspace/clientes/panaderia-lopez/pack-medialunas-finde.md',
      flow_created: null,
    },
    // Hilo de Vigía
    {
      id: 'msg-7',
      bot_id: 'bot-vigia',
      role: 'bot',
      author_id: 'bot-vigia',
      author_name: 'Vigía',
      time_label: '17:40',
      client_name: 'Vinos del Sur',
      body: 'Aviso automático del barrido vespertino:\n• Vinos del Sur combina factura vencida con el ajuste trimestral en USD vencido hace 4 días.\n• Clínica Sonrisa subió +24 % el costo por consulta en Google Ads (ya le abrí investigación a Investigador).',
      tools_used: ['cobranzas_atrasadas', 'proyectos_ritmo', 'kpis_variacion'],
      file_path: null,
      flow_created: null,
    },
    // Hilo de Clasificador
    {
      id: 'msg-8',
      bot_id: 'bot-clasificador',
      role: 'bot',
      author_id: 'bot-clasificador',
      author_name: 'Clasificador',
      time_label: '19:58',
      client_name: 'FitBox Gimnasios',
      body: 'Frené preventivamente el pedido «Video institucional + banner web» de FitBox Gimnasios porque no figura dentro de los entregables mensuales pactados. Quedó esperando confirmación de ustedes en la pestaña «Ahora».',
      tools_used: ['brief_validar', 'alcance_comparar', 'entregables_pactados'],
      file_path: null,
      flow_created: null,
    },
    // Hilo de Redactor
    {
      id: 'msg-9',
      bot_id: 'bot-redactor',
      role: 'user',
      author_id: 'm2',
      author_name: 'Tomás Herrera',
      time_label: '11:15',
      client_name: 'Estudio Pérez',
      body: 'Armame una minuta ejecutiva para Carlos de Estudio Pérez mostrando el avance del sitio nuevo y separando bien la tercera ronda de cambios.',
      tools_used: [],
      file_path: null,
      flow_created: null,
    },
    {
      id: 'msg-10',
      bot_id: 'bot-redactor',
      role: 'bot',
      author_id: 'bot-redactor',
      author_name: 'Redactor',
      time_label: '11:20',
      client_name: 'Estudio Pérez',
      body: 'Lista la minuta ejecutiva para Estudio Pérez: destaca arquitectura aprobada, avance de páginas internas y aclara con tacto comercial que la tercera ronda en home excede lo incluido. Quedó guardada en /workspace para tu revisión.',
      tools_used: ['guia_marca_leer', 'workspace_leer_escribir', 'comentario_dejar'],
      file_path: '/workspace/agencia/PLAYBOOK.md',
      flow_created: null,
    },
  ];
}

function addIsoDays(ymd, delta) {
  const [y, m, d] = String(ymd || '2026-12-06').split('-').map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 12) - 1, (d || 6) + delta));
  return dt.toISOString().slice(0, 10);
}

/** Corridas iniciales de la demo: vinculadas a clientes y proyectos reales de Impulso Digital. */
export function buildInitialBotRuns(today = '2026-12-06') {
  const iso = (daysOffset, hhmm) => `${addIsoDays(today, daysOffset)}T${hhmm}:00.000Z`;
  return [
    {
      id: 'br-live-1',
      bot_id: 'bot-investigador',
      chain: ['bot-vigia', 'bot-coordinador', 'bot-investigador'],
      status: 'running',
      retries: 0,
      title: 'Suba de costo por consulta en Clínica Sonrisa',
      subtitle: 'Desvío de CPA +24 % en Google Ads · cruzando landing y creatividades',
      subtitle_no_hours: 'Desvío de CPA +24 % en Google Ads · cruzando landing y creatividades',
      client_id: 'c2',
      client_name: 'Clínica Sonrisa',
      project_id: 'p2',
      task_id: null,
      started_at: iso(0, '20:51'),
      time_label: '20:51',
      duration_sec: 142,
      tokens: 94000,
      cost_usd_cents: 29,
      triggered_by: 'Vigía · barrido automático',
      output: 'Leyendo conversiones de GA4 y comparando contra la campaña de implantes de la semana pasada…',
      steps: [
        { bot_id: 'bot-vigia', label: 'Detectó +24 % en costo por turno en los últimos 3 días', status: 'done', sec: 9, tokens: 8200, model: 'Haiku 5.5' },
        { bot_id: 'bot-coordinador', label: 'Abrió investigación y asignó contexto de Clínica Sonrisa', status: 'done', sec: 6, tokens: 5800, model: 'GPT-6.1 Terra' },
        { bot_id: 'bot-investigador', label: 'Cruzando eventos de GA4 con entregas de la landing nueva en la microVM', status: 'running', sec: 127, tokens: 80000, model: 'Sonnet 5.5' },
      ],
      rejected_calls: [],
    },
    {
      id: 'br-wait-1',
      bot_id: 'bot-clasificador',
      chain: ['bot-clasificador', 'bot-coordinador'],
      status: 'waiting_approval',
      retries: 0,
      title: 'Pedido fuera de alcance en FitBox Gimnasios',
      subtitle: 'Video institucional + banner web superan el alcance mensual (+42 % de consumo)',
      subtitle_no_hours: 'Video institucional + banner web no están en los entregables pactados del mes',
      client_id: 'c4',
      client_name: 'FitBox Gimnasios',
      project_id: 'p5',
      task_id: 't19',
      started_at: iso(0, '19:58'),
      time_label: '19:58',
      duration_sec: 18,
      tokens: 31000,
      cost_usd_cents: 6,
      triggered_by: 'Flujo: Filtro anti fuera de alcance',
      approval_prompt: '¿Querés marcarlo como adicional presupuestable y dejarle el borrador a Tomás para cotizarlo?',
      output: 'Workflow pausado en Vercel sin consumir cómputo hasta que alguien del equipo confirme.',
      steps: [
        { bot_id: 'bot-clasificador', label: 'Comparó el pedido contra los entregables mensuales de FitBox', status: 'done', sec: 11, tokens: 19000, model: 'Gemini Flash-Lite' },
        { bot_id: 'bot-coordinador', label: 'Pausó la corrida esperando decisión del equipo (human-in-the-loop)', status: 'waiting_approval', sec: 7, tokens: 12000, model: 'GPT-6.1 Terra' },
      ],
      rejected_calls: [],
    },
    {
      id: 'br-1',
      bot_id: 'bot-investigador',
      chain: ['bot-vigia', 'bot-coordinador', 'bot-investigador'],
      status: 'done',
      retries: 1,
      title: 'Caída de margen en FitBox Gimnasios',
      subtitle: 'Pedido por chat de Tomás Herrera · 3 entregas fuera de alcance en 14 días',
      subtitle_no_hours: 'Pedido por chat de Tomás Herrera · 3 entregas extra fuera de lo pactado',
      client_id: 'c4',
      client_name: 'FitBox Gimnasios',
      project_id: 'p5',
      task_id: 't20',
      started_at: iso(0, '19:14'),
      time_label: '19:14',
      duration_sec: 187,
      tokens: 164000,
      cost_usd_cents: 52,
      triggered_by: 'Chat · Tomás Herrera',
      output: 'El proyecto mensual cayó 11 puntos de margen por las 4 piezas del Día del Padre, el banner web por WhatsApp y la tercera ronda de ajustes. Dejé el detalle en /workspace/clientes/fitbox/diagnostico-alcance.md.',
      steps: [
        { bot_id: 'bot-vigia', label: 'Aportó métricas previas de ritmo mensual en FitBox Gimnasios', status: 'done', sec: 8, tokens: 7400, model: 'Haiku 5.5' },
        { bot_id: 'bot-coordinador', label: 'Consolidó tareas abiertas y comentarios recientes', status: 'done', sec: 5, tokens: 6100, model: 'GPT-6.1 Terra' },
        { bot_id: 'bot-investigador', label: 'Reintento automático en AI Gateway tras 429; ejecutó análisis en Python', status: 'done', sec: 174, tokens: 150500, model: 'Sonnet 5.5', retried: true },
      ],
      rejected_calls: [
        { tool: 'sueldos_equipo_leer', reason: 'Permiso denegado (finanzas:view restringido para este rol).' },
      ],
    },
    {
      id: 'br-2',
      bot_id: 'bot-investigador',
      chain: ['bot-vigia', 'bot-investigador'],
      status: 'done',
      retries: 0,
      title: 'Riesgo de atraso y ajuste pendiente en Vinos del Sur',
      subtitle: 'Factura vencida + ajuste trimestral en USD vencido hace 4 días',
      subtitle_no_hours: 'Factura vencida + ajuste trimestral en USD vencido hace 4 días',
      client_id: 'c6',
      client_name: 'Vinos del Sur',
      project_id: 'p7',
      task_id: null,
      started_at: iso(0, '17:40'),
      time_label: '17:40',
      duration_sec: 186,
      tokens: 186000,
      cost_usd_cents: 58,
      triggered_by: 'Flujo: Control diario de cobranzas',
      output: 'Vinos del Sur acumula factura vencida (suelen pagar a 45 días según memoria del equipo) y tiene vencido el ajuste trimestral en dólares de «Ads + email marketing». Conviene actualizar el fee antes de emitir el próximo período.',
      steps: [
        { bot_id: 'bot-vigia', label: 'Detectó combinación de saldo vencido y fecha de ajuste superada', status: 'done', sec: 10, tokens: 9000, model: 'Haiku 5.5' },
        { bot_id: 'bot-investigador', label: 'Revisó historial de pagos, notas de cliente y cláusula de ajuste', status: 'done', sec: 176, tokens: 177000, model: 'Sonnet 5.5' },
      ],
      rejected_calls: [],
    },
    {
      id: 'br-3',
      bot_id: 'bot-redactor',
      chain: ['bot-clasificador', 'bot-coordinador', 'bot-redactor'],
      status: 'done',
      retries: 1,
      title: 'Pack fin de semana · Medialunas por WhatsApp',
      subtitle: 'Pedido por chat de Camila Ortiz · 3 variantes y secuencia de historias',
      subtitle_no_hours: 'Pedido por chat de Camila Ortiz · 3 variantes y secuencia de historias',
      client_id: 'c1',
      client_name: 'Panadería López',
      project_id: 'p1',
      task_id: 't2',
      started_at: iso(0, '16:12'),
      time_label: '16:12',
      duration_sec: 163,
      tokens: 152000,
      cost_usd_cents: 47,
      triggered_by: 'Chat · Camila Ortiz',
      output: 'Armé el pack TOFU/MOFU/BOFU respetando la guía de marca de Panadería López y dejé el archivo en /workspace/clientes/panaderia-lopez/pack-medialunas-finde.md.',
      steps: [
        { bot_id: 'bot-clasificador', label: 'Validó brief, formato y producto «Docena de medialunas»', status: 'done', sec: 9, tokens: 14000, model: 'Gemini Flash-Lite' },
        { bot_id: 'bot-coordinador', label: 'Enrutó a Redactor con guía de marca y activos de Villa Urquiza', status: 'done', sec: 6, tokens: 8000, model: 'GPT-6.1 Terra' },
        { bot_id: 'bot-redactor', label: 'Generó copys y guion visual en /workspace (2.º intento tras validar tono)', status: 'done', sec: 148, tokens: 130000, model: 'Sonnet 5.5', retried: true },
      ],
      rejected_calls: [
        { tool: 'meta_publicar_directo', reason: 'Bloqueado: los bots dejan en revisión; publica una persona.' },
      ],
    },
    {
      id: 'br-4',
      bot_id: 'bot-investigador',
      chain: ['bot-coordinador', 'bot-investigador'],
      status: 'done',
      retries: 0,
      title: 'Onboarding frenado en TechNova',
      subtitle: 'Día 18 de onboarding · faltan accesos a Google Ads, Meta BM y LinkedIn',
      subtitle_no_hours: 'Día 18 de onboarding · faltan accesos a Google Ads, Meta BM y LinkedIn',
      client_id: 'c7',
      client_name: 'TechNova',
      project_id: 'p8',
      task_id: null,
      started_at: iso(-1, '18:25'),
      time_label: 'Ayer 18:25',
      duration_sec: 243,
      tokens: 172000,
      cost_usd_cents: 54,
      triggered_by: 'Chat · Sofía Ibarra',
      output: 'TechNova completó solo 3 de los 8 pasos de onboarding. Sin los accesos de Google Ads y LinkedIn Ads pedidos hace 15 días no se puede activar el objetivo de 300 demos/mes.',
      steps: [
        { bot_id: 'bot-coordinador', label: 'Recibió consulta del equipo sobre TechNova', status: 'done', sec: 7, tokens: 6500, model: 'GPT-6.1 Terra' },
        { bot_id: 'bot-investigador', label: 'Cruzó checklist de onboarding, accesos pendientes y proyecto B2B', status: 'done', sec: 236, tokens: 165500, model: 'Sonnet 5.5' },
      ],
      rejected_calls: [],
    },
    {
      id: 'br-5',
      bot_id: 'bot-vigia',
      chain: ['bot-vigia', 'bot-coordinador'],
      status: 'done',
      retries: 0,
      title: 'Temporada alta en Nómade Hostels',
      subtitle: 'Recordatorio operativo: ajuste de pauta previsto para el 15 del mes',
      subtitle_no_hours: 'Recordatorio operativo: ajuste de pauta previsto para el 15 del mes',
      client_id: 'c3',
      client_name: 'Nómade Hostels',
      project_id: 'p4',
      task_id: 't12',
      started_at: iso(-1, '15:10'),
      time_label: 'Ayer 15:10',
      duration_sec: 44,
      tokens: 38000,
      cost_usd_cents: 5,
      triggered_by: 'Flujo: Control diario de cobranzas',
      output: 'Verificó que los creativos para temporada alta estén en curso y avisó a Valentina sobre el pendiente de GA4 con el desarrollador web.',
      steps: [
        { bot_id: 'bot-vigia', label: 'Detectó hito próximo en notas de cliente y estado de acceso GA4', status: 'done', sec: 29, tokens: 26000, model: 'Haiku 5.5' },
        { bot_id: 'bot-coordinador', label: 'Dejó aviso contextual para el equipo de cuentas y pauta', status: 'done', sec: 15, tokens: 12000, model: 'GPT-6.1 Terra' },
      ],
      rejected_calls: [],
    },
    {
      id: 'br-6',
      bot_id: 'bot-investigador',
      chain: ['bot-vigia', 'bot-coordinador', 'bot-investigador'],
      status: 'done',
      retries: 0,
      title: 'Auditoría de conversiones GA4 · Clínica Sonrisa',
      subtitle: 'Tarea urgente vencida hace 2 días · formulario de turnos',
      subtitle_no_hours: 'Tarea urgente vencida hace 2 días · formulario de turnos',
      client_id: 'c2',
      client_name: 'Clínica Sonrisa',
      project_id: 'p2',
      task_id: 't7',
      started_at: iso(-2, '14:52'),
      time_label: 'Hace 2 d',
      duration_sec: 370,
      tokens: 214000,
      cost_usd_cents: 66,
      triggered_by: 'Webhook task.overdue',
      output: 'El evento generate_lead dejó de disparar en móvil tras el último cambio en la página de agradecimiento. Dejé los pasos exactos en /workspace/clientes/clinica-sonrisa/ga4-auditoria-turnos.json.',
      steps: [
        { bot_id: 'bot-vigia', label: 'Capturó webhook task.overdue en tarea urgente', status: 'done', sec: 6, tokens: 5200, model: 'Haiku 5.5' },
        { bot_id: 'bot-coordinador', label: 'Priorizó diagnóstico técnico con Investigador', status: 'done', sec: 8, tokens: 7800, model: 'GPT-6.1 Terra' },
        { bot_id: 'bot-investigador', label: 'Analizó series de sesiones vs eventos clave en propiedad G-SONRISA01', status: 'done', sec: 356, tokens: 201000, model: 'Sonnet 5.5' },
      ],
      rejected_calls: [],
    },
  ];
}

/** Estado de la microVM compartida de la agencia (Vercel Sandbox + Vercel Drive persistente). */
export function buildInitialSandboxWorkspace() {
  return {
    vm_id: 'sbx-impulso-ar1',
    image: 'growthfy/agency-vm:2026.12 (Ubuntu · Node 22 · Python 3.13 · Playwright Chromium)',
    drive_id: 'drv-impulso-workspace',
    mount_path: '/workspace',
    disk_used_mb: 1840,
    disk_limit_mb: 10240,
    boot_ms: 680,
    files: [
      {
        id: 'wf-1',
        path: '/workspace/agencia/PLAYBOOK.md',
        bot_id: 'bot-coordinador',
        client_name: 'Toda la agencia',
        updated_label: 'Hoy 19:15',
        size_kb: 14,
        preview: '# Playbook operativo · Impulso Digital\n- Ningún bot pasa tareas a «Terminada» ni publica sin revisión humana.\n- Todo pedido fuera de la grilla pactada se etiqueta antes de consumir capacidad.\n- En reportes mensuales unir siempre métricas con entregables cumplidos.',
      },
      {
        id: 'wf-2',
        path: '/workspace/clientes/fitbox/diagnostico-alcance.md',
        bot_id: 'bot-investigador',
        client_name: 'FitBox Gimnasios',
        updated_label: 'Hoy 19:14',
        size_kb: 28,
        preview: '# FitBox Gimnasios · Diagnóstico de margen\n- 3 pedidos fuera de alcance detectados en los últimos 14 días (Día del Padre, banner web, video).\n- Impacto estimado: -11 puntos en el margen del mes.\n- Recomendación lista para Tomás: llevar anexo de piezas adicionales a la reunión de renovación.',
      },
      {
        id: 'wf-3',
        path: '/workspace/clientes/clinica-sonrisa/ga4-auditoria-turnos.json',
        bot_id: 'bot-investigador',
        client_name: 'Clínica Sonrisa',
        updated_label: 'Hoy 20:51',
        size_kb: 42,
        preview: '{\n  "propiedad": "G-SONRISA01",\n  "campaña": "Implantes · Búsqueda",\n  "hallazgo": "El evento generate_lead cayó en mobile tras el cambio en /gracias-turno",\n  "accion_sugerida": "Revalidar trigger de GTM en vista móvil con Auditor Web"\n}',
      },
      {
        id: 'wf-4',
        path: '/workspace/clientes/panaderia-lopez/pack-medialunas-finde.md',
        bot_id: 'bot-redactor',
        client_name: 'Panadería López',
        updated_label: 'Hoy 16:12',
        size_kb: 19,
        preview: '# Pack Fin de Semana · Panadería López\n- Variante TOFU: «¿Llegás a las 10:30 y ya no quedan medialunas calientes?»\n- Variante MOFU: Manteca 100 % real · receta familiar de 40 años en Villa Urquiza.\n- Variante BOFU: Reservá tu docena por WhatsApp y retirala sin fila.',
      },
    ],
  };
}

/** Memoria persistente compartida por toda la agencia. */
export function buildInitialBotMemory(today = '2026-12-06') {
  return [
    { id: 'bm-1', bot_id: 'bot-investigador', client_id: 'c4', client_name: 'FitBox Gimnasios', author_name: 'Tomás Herrera', created_at: `${today}T14:20:00.000Z`,
      note: 'Cualquier pieza fuera de la grilla mensual (cartelería, institucionales o banners web) se marca fuera de alcance antes de arrancar.' },
    { id: 'bm-2', bot_id: 'bot-vigia', client_id: 'c6', client_name: 'Vinos del Sur', author_name: 'Martina Sosa', created_at: `${today}T11:05:00.000Z`,
      note: 'Tesorería paga a 45 días reales aunque el comprobante venza a los 15: escalar como crítica recién a partir del día 30 o si se junta con ajuste vencido.' },
    { id: 'bm-3', bot_id: 'bot-redactor', client_id: 'c1', client_name: 'Panadería López', author_name: 'Camila Ortiz', created_at: `${today}T09:40:00.000Z`,
      note: 'Destacar siempre manteca 100 % real, horneado desde las 5 AM en Villa Urquiza y reserva rápida por WhatsApp sin fila.' },
    { id: 'bm-4', bot_id: 'bot-coordinador', client_id: null, client_name: 'Toda la agencia', author_name: 'Sofía Ibarra', created_at: `${today}T08:15:00.000Z`,
      note: 'Ningún bot pasa tareas a «Terminada» ni envía nada directo al cliente: dejan el resultado en «En revisión» para que lo apruebe el equipo.' },
  ];
}

/** Convierte el catálogo en filas `member` (`kind = 'ai'`) compartidas para toda la agencia (`ai_owner_id: null`). */
export function buildAgencyBotMembers(tenantId = 'demo', createdAt = '2026-02-01T12:00:00.000Z') {
  return BOT_CATALOG.map(b => ({
    tenant_id: tenantId,
    id: b.id,
    auth_user_id: 'ai-' + b.slug,
    name: b.name,
    email: `bot-${b.slug}@bots.growthfy.invalid`,
    role_id: b.role_id,
    grants: [],
    denies: [],
    title: 'Bot de la agencia · ' + b.model_label,
    cost_rate_cents: 0,
    bill_rate_cents: 0,
    rate_currency: 'ARS',
    weekly_capacity_minutes: 0,
    active: b.active,
    is_owner: false,
    kind: 'ai',
    ai_owner_id: null,
    bot_slug: b.slug,
    bot_shape: b.shape,
    bot_color: b.color,
    created_at: createdAt,
    tokens: [],
    endpoint: null,
  }));
}

// ---------------------------------------------------------------- funciones puras de formato, chat, flujos y métricas

export function median(values) {
  const nums = (values || []).map(Number).filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : Math.round((nums[mid - 1] + nums[mid]) / 2);
}

export function fmtBotDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60), rem = s % 60;
  if (m < 60) return rem ? `${m} min ${rem} s` : `${m} min`;
  const h = Math.floor(m / 60), rm = m % 60;
  return rm ? `${h} h ${rm} min` : `${h} h`;
}

export function fmtBotTokens(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 1_000_000) {
    const m = (v / 1_000_000).toFixed(2).replace('.', ',').replace(/,00$/, '');
    return `${m} ${v >= 1_995_000 || m !== '1' ? 'millones' : 'millón'}`;
  }
  if (v >= 1000) return `${Math.round(v / 1000)} mil`;
  return String(v);
}

export function toolsForBot(bot, { hoursOn = true } = {}) {
  const list = (bot?.tools || []).filter(t => hoursOn || !t.hours);
  const max = Math.max(1, ...list.map(t => t.calls || 0));
  return list.map(t => ({ ...t, pct: t.calls ? Math.max(3, Math.round((t.calls / max) * 100)) : 0 }));
}

export function botSummaryText(bot, { hoursOn = true } = {}) {
  if (!bot) return '';
  return (!hoursOn && bot.summary_no_hours) ? bot.summary_no_hours : bot.summary;
}

export function runSubtitleText(run, { hoursOn = true } = {}) {
  if (!run) return '';
  return (!hoursOn && run.subtitle_no_hours) ? run.subtitle_no_hours : run.subtitle;
}

export function runsOfBot(runs, botId) {
  return (runs || []).filter(r => r.bot_id === botId || (r.chain || []).includes(botId));
}

export function computeBotStats(bot, runs) {
  const mine = runsOfBot(runs, bot?.id);
  const finished = mine.filter(r => r.status === 'done');
  const failed = mine.filter(r => r.status === 'failed');
  const durations = finished.map(r => r.duration_sec);
  const tokensList = mine.map(r => r.tokens || 0);
  const totalTokens = tokensList.reduce((a, b) => a + b, 0);
  const retriedOk = finished.filter(r => (r.retries || 0) > 0).length;
  const totalRetries = mine.reduce((a, r) => a + (r.retries || 0), 0);
  return {
    total: mine.length,
    done: finished.length,
    failed: failed.length,
    running: mine.filter(r => r.status === 'running').length,
    waiting: mine.filter(r => r.status === 'waiting_approval').length,
    medianSec: median(durations),
    maxSec: durations.length ? Math.max(...durations) : 0,
    totalTokens,
    medianTokens: median(tokensList),
    retries: totalRetries,
    retriedOk,
    lastRun: mine[0] || null,
  };
}

export function botRailMeta(bot, runs, flows = []) {
  if (!bot?.active) return bot?.summary || '';
  const st = computeBotStats(bot, runs);
  const myFlows = (flows || []).filter(f => f.bot_id === bot.id && f.active).length;
  if (bot.rail_kind === 'messages') {
    const msgs = (bot.messages_7d || 0) + st.total;
    return `${msgs} mensajes · ${myFlows} ${myFlows === 1 ? 'flujo' : 'flujos'}`;
  }
  if (bot.rail_kind === 'checks') {
    return `${bot.checks_7d || st.total} chequeos · ${bot.alerts_7d || 0} alertas`;
  }
  if (bot.rail_kind === 'fast') {
    return `${st.total} corridas · mediana ${fmtBotDuration(st.medianSec || 11)}`;
  }
  return `${st.total} ${st.total === 1 ? 'corrida' : 'corridas'} · ${myFlows} ${myFlows === 1 ? 'flujo activo' : 'flujos activos'}`;
}

export function computeWeeklySummary(bots, runs, { hoursOn = true, budgetUsdCents = 1500 } = {}) {
  const all = runs || [];
  const done = all.filter(r => r.status === 'done');
  const totalTokens = all.reduce((a, r) => a + (r.tokens || 0), 0);
  const costUsdCents = all.reduce((a, r) => a + (r.cost_usd_cents || 0), 0);
  const rejected = (bots || []).reduce((a, b) => a + (b.rejected_7d || 0), 0);
  const savedMinutes = done.reduce((a, r) => a + (r.duration_sec >= 90 ? 25 : 10), 0);
  const byClientMap = new Map();
  for (const r of all) {
    if (!r.client_id) continue;
    const prev = byClientMap.get(r.client_id) || { client_id: r.client_id, client_name: r.client_name, runs: 0, tokens: 0, alerts: 0 };
    prev.runs += 1;
    prev.tokens += r.tokens || 0;
    if ((r.chain || []).includes('bot-vigia') || r.status === 'waiting_approval') prev.alerts += 1;
    byClientMap.set(r.client_id, prev);
  }
  const byClient = [...byClientMap.values()].sort((a, b) => b.runs - a.runs || b.tokens - a.tokens);
  return {
    runsCount: all.length,
    doneCount: done.length,
    activeBotsCount: (bots || []).filter(b => b.active).length,
    totalBotsCount: (bots || []).length,
    totalTokens,
    costUsdCents,
    budgetUsdCents,
    budgetPct: budgetUsdCents > 0 ? Math.min(100, Math.round((costUsdCents / budgetUsdCents) * 100)) : 0,
    rejectedTotal: rejected,
    savedMinutes: hoursOn ? savedMinutes : null,
    deliverablesAssisted: done.length,
    byClient,
  };
}

/** Detecta si un mensaje en el chat le está pidiendo al bot dejar armado un flujo/rutina recurrente o por evento. */
export function detectFlowIntent(text) {
  const s = String(text || '').trim();
  if (!/\b(flujo|rutina|cada\s+(lunes|martes|mi[eé]rcoles|jueves|viernes|semana|mes|d[ií]a)|todos\s+los\s+(d[ií]as|lunes|viernes|meses)|cuando\s+(entre|se\s+cree|se\s+apruebe|venza)|autom[aá]tic)/i.test(s)) {
    return null;
  }
  let trigger = FLOW_TRIGGERS[1]; // Cada lunes · 09:00
  if (/todos\s+los\s+d[ií]as|diario|cada\s+ma[ñn]ana|08:30/i.test(s)) trigger = FLOW_TRIGGERS[0];
  else if (/viernes/i.test(s)) trigger = FLOW_TRIGGERS[2];
  else if (/mes\b|d[ií]a\s+28|mensual/i.test(s)) trigger = FLOW_TRIGGERS[3];
  else if (/apruebe/i.test(s)) trigger = FLOW_TRIGGERS[5];
  else if (/tarea\s+nueva|cree\s+una\s+tarea|entre\s+una\s+tarea/i.test(s)) trigger = FLOW_TRIGGERS[4];
  else if (/factura|venza/i.test(s)) trigger = FLOW_TRIGGERS[6];

  const clean = s
    .replace(/^(arm[aá](me)?|cre[aá](me)?|dej[aá](me)?|configur[aá])\s+(un\s+)?(flujo|rutina)\s*(para\s+que|que)?\s*/i, '')
    .trim();
  const shortTitle = clean ? (clean.charAt(0).toUpperCase() + clean.slice(1)).slice(0, 68) : 'Flujo operativo automático';
  return {
    name: shortTitle,
    trigger_id: trigger.id,
    trigger_label: trigger.label,
    instructions: s,
  };
}

function slugify(s) {
  return String(s || 'general').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'general';
}

/** Construye la respuesta contextual del bot en la demo leyendo datos reales de `demoDb` y escribiendo en `/workspace`. */
export function executeDemoChatTurn(demoDb, { botId, text, clientId, authorId, authorName, hoursOn = true }) {
  ensureDemoBots(demoDb);
  const bot = demoDb.bots_catalog.find(b => b.id === botId);
  if (!bot) return null;

  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const allClients = (demoDb.clients || []).filter(c => !c.is_internal && !c.archived_at && c.status !== 'churned');
  const matchedClient = (clientId && allClients.find(c => c.id === clientId))
    || allClients.find(c => new RegExp(c.name.split(' ')[0], 'i').test(text))
    || null;

  const userMsg = {
    id: 'msg-u-' + Date.now(),
    bot_id: bot.id,
    role: 'user',
    author_id: authorId || 'm1',
    author_name: authorName || 'Equipo',
    time_label: hhmm,
    client_name: matchedClient?.name || null,
    body: text.trim(),
    tools_used: [],
    file_path: null,
    flow_created: null,
  };
  demoDb.bot_messages.push(userMsg);

  // 1) ¿Pidió armar un flujo / rutina?
  const flowSpec = detectFlowIntent(text);
  if (flowSpec) {
    const newFlow = {
      id: 'fl-' + Date.now(),
      bot_id: bot.id,
      name: flowSpec.name,
      trigger_id: flowSpec.trigger_id,
      trigger_label: flowSpec.trigger_label,
      active: true,
      last_run_label: 'Recién creado',
      runs_count: 0,
      instructions: flowSpec.instructions,
      created_by: authorName || 'Equipo',
    };
    demoDb.bot_flows.unshift(newFlow);
    const botMsg = {
      id: 'msg-b-' + (Date.now() + 1),
      bot_id: bot.id,
      role: 'bot',
      author_id: bot.id,
      author_name: bot.name,
      time_label: hhmm,
      client_name: matchedClient?.name || null,
      body: `Listo: dejé activo el flujo «${newFlow.name}» (${newFlow.trigger_label}).\n\nYa es visible para todo el equipo en la pestaña Flujos de ${bot.name}: pueden correrlo ahora mismo a mano, pausarlo o ajustar sus instrucciones cuando quieran.`,
      tools_used: ['flujo_guardar', 'memoria_consultar'],
      file_path: null,
      flow_created: newFlow.name,
    };
    demoDb.bot_messages.push(botMsg);
    saveDemoBotsState(demoDb);
    return { userMsg, botMsg, flow: newFlow, run: null };
  }

  // 2) Pedido de trabajo real → inspecciona datos de la agencia/cliente, escribe en /workspace y registra la corrida
  const tasks = (demoDb.task || []).filter(t => t.status !== 'done' && (!matchedClient || t.client_id === matchedClient.id));
  const oosTasks = tasks.filter(t => t.out_of_scope);
  const riskClients = allClients.filter(c => c.health === 'risk' || c.health === 'watch');
  const folder = matchedClient ? `clientes/${slugify(matchedClient.name)}` : 'agencia';
  const fileSlug = slugify(text.split(/\s+/).slice(0, 4).join('-'));
  const filePath = `/workspace/${folder}/${fileSlug || 'entrega'}.md`;

  let replyBody = '';
  let filePreview = '';
  const toolsUsed = bot.uses_vm
    ? [bot.tools?.[0]?.name || 'kpis_consultar', 'sandbox_python', 'workspace_leer_escribir']
    : [bot.tools?.[0]?.name || 'tarea_leer', bot.tools?.[1]?.name || 'proyectos_ritmo'];

  if (matchedClient) {
    const projs = (demoDb.projects || []).filter(p => p.client_id === matchedClient.id && p.status === 'active');
    replyBody = `Trabajé sobre ${matchedClient.name} (${projs.length || 1} ${projs.length === 1 ? 'proyecto activo' : 'proyectos activos'}, ${tasks.length} tareas abiertas${oosTasks.length ? `, ${oosTasks.length} marcadas fuera de alcance` : ''}):\n\n` +
      `• Estado operativo: salud «${matchedClient.health === 'risk' ? 'En riesgo' : matchedClient.health === 'watch' ? 'Atención' : 'Bien'}».\n` +
      (oosTasks.length ? `• Atención comercial: ${oosTasks.map(t => '«' + t.title + '»').slice(0, 2).join(' y ')} exceden el alcance pactado.\n` : '• Todas las entregas abiertas están dentro del alcance pactado.\n') +
      (bot.uses_vm ? `• Guardé el documento completo en ${filePath} dentro de la microVM compartida.` : '• Dejé el resultado registrado en el historial compartido del equipo.');
    filePreview = `# ${matchedClient.name} · Trabajo de ${bot.name}\nPedido por: ${authorName || 'Equipo'} (${hhmm})\n\n## Hallazgos\n- Proyectos activos: ${projs.map(p => p.name).join(', ') || 'General'}\n- Tareas abiertas: ${tasks.length}\n- Fuera de alcance: ${oosTasks.length}\n\n## Próximo paso sugerido\nRevisar con el responsable de cuenta antes de pasar a cliente.`;
  } else {
    replyBody = `Ejecuté el pedido sobre toda la agencia (${allClients.length} clientes activos, ${tasks.length} tareas en curso):\n\n` +
      `• Clientes para mirar hoy: ${riskClients.map(c => c.name).join(', ') || 'ninguno en riesgo crítico'}.\n` +
      `• Tareas abiertas fuera de alcance detectadas: ${oosTasks.length}.\n` +
      (bot.uses_vm ? `• Dejé el archivo consolidado en ${filePath} para todo el equipo.` : '• Quedó registrado en las corridas de la agencia.');
    filePreview = `# Resumen operativo · ${bot.name}\nPedido por: ${authorName || 'Equipo'} (${hhmm})\n\n- Clientes en seguimiento: ${riskClients.map(c => c.name).join(', ')}\n- Tareas abiertas analizadas: ${tasks.length}\n- Pedidos fuera de alcance: ${oosTasks.length}\n${!hoursOn ? '- Medición activa por entregables pactados.\n' : ''}`;
  }

  if (bot.uses_vm && demoDb.bot_sandbox?.files) {
    demoDb.bot_sandbox.files.unshift({
      id: 'wf-' + Date.now(),
      path: filePath,
      bot_id: bot.id,
      client_name: matchedClient?.name || 'Toda la agencia',
      updated_label: `Hoy ${hhmm}`,
      size_kb: 16,
      preview: filePreview,
    });
    demoDb.bot_sandbox.disk_used_mb += 1;
  }

  const chain = bot.id === 'bot-coordinador' ? ['bot-coordinador'] : ['bot-coordinador', bot.id];
  const run = {
    id: 'br-chat-' + Date.now(),
    bot_id: bot.id,
    chain,
    status: 'done',
    retries: 0,
    title: text.trim().slice(0, 72),
    subtitle: `Pedido en el chat por ${authorName || 'el equipo'}` + (matchedClient ? ` · ${matchedClient.name}` : ''),
    subtitle_no_hours: `Pedido en el chat por ${authorName || 'el equipo'}` + (matchedClient ? ` · ${matchedClient.name}` : ''),
    client_id: matchedClient?.id || null,
    client_name: matchedClient?.name || 'Toda la agencia',
    project_id: null,
    task_id: null,
    started_at: now.toISOString(),
    time_label: hhmm,
    duration_sec: bot.uses_vm ? 38 : 12,
    tokens: bot.uses_vm ? 64000 : 21000,
    cost_usd_cents: bot.uses_vm ? 19 : 4,
    triggered_by: `Chat · ${authorName || 'Equipo'}`,
    output: replyBody,
    steps: chain.map(id => {
      const sb = demoDb.bots_catalog.find(x => x.id === id) || bot;
      return {
        bot_id: id,
        label: id === 'bot-coordinador' && bot.id !== 'bot-coordinador'
          ? `Preparó el contexto de ${matchedClient?.name || 'la agencia'} desde el chat`
          : `Ejecutó el trabajo y actualizó ${bot.uses_vm ? filePath : 'el tablero'}`,
        status: 'done',
        sec: id === 'bot-coordinador' && bot.id !== 'bot-coordinador' ? 5 : (bot.uses_vm ? 33 : 12),
        tokens: id === 'bot-coordinador' && bot.id !== 'bot-coordinador' ? 6000 : (bot.uses_vm ? 58000 : 21000),
        model: sb.model_label,
      };
    }),
    rejected_calls: [],
  };
  demoDb.bot_runs.unshift(run);
  if (bot.tools?.[0]) bot.tools[0].calls += 1;

  const botMsg = {
    id: 'msg-b-' + (Date.now() + 2),
    bot_id: bot.id,
    role: 'bot',
    author_id: bot.id,
    author_name: bot.name,
    time_label: hhmm,
    client_name: matchedClient?.name || null,
    body: replyBody,
    tools_used: toolsUsed,
    file_path: bot.uses_vm ? filePath : null,
    flow_created: null,
  };
  demoDb.bot_messages.push(botMsg);
  saveDemoBotsState(demoDb);
  return { userMsg, botMsg, flow: null, run };
}

/** Crea un bot nuevo personalizado para toda la agencia. */
export function createCustomAgencyBot(demoDb, { name, summary, shape = 'cube', model = 'anthropic/claude-sonnet-5.5', role_id = 'r-OPS', uses_vm = true, authorName = 'Equipo' }) {
  ensureDemoBots(demoDb);
  const cleanName = String(name || '').trim();
  const slug = slugify(cleanName) + '-' + String(Date.now()).slice(-3);
  const id = 'bot-' + slug;
  const shapeInfo = BOT_SHAPES.find(s => s.id === shape) || BOT_SHAPES[0];
  const gm = GATEWAY_MODELS.find(m => m.id === model) || GATEWAY_MODELS[4];
  const modelLabel = gm.label.split(' · ')[0];
  const cleanSummary = String(summary || '').trim() || 'Especialista configurado a medida por la agencia';
  const bot = {
    id,
    slug,
    name: cleanName,
    shape: shapeInfo.id,
    color: shapeInfo.color,
    active: true,
    role_id,
    model: gm.id,
    model_label: modelLabel,
    runtime: uses_vm ? 'Vercel Workflow + Sandbox microVM' : 'Vercel Workflow · ligero',
    uses_vm: !!uses_vm,
    trigger: 'Chat del equipo y flujos asignados',
    scope_mode: 'all_active',
    scope_clients: [],
    summary: cleanSummary,
    summary_no_hours: cleanSummary,
    rail_kind: 'runs',
    rejected_7d: 0,
    rejected_reason: '',
    quick_prompts: [
      `Hacé un primer relevamiento según tu rol (${cleanName}) y guardalo en /workspace`,
      'Armá un flujo semanal todos los lunes 09:00 con este criterio',
    ],
    tools: [
      { name: 'tarea_leer', calls: 1, hours: false },
      ...(uses_vm ? [{ name: 'workspace_leer_escribir', calls: 1, hours: false }, { name: 'sandbox_python', calls: 0, hours: false }] : []),
    ],
  };
  demoDb.bots_catalog.unshift(bot);
  demoDb.bot_messages.push({
    id: 'msg-init-' + Date.now(),
    bot_id: id,
    role: 'bot',
    author_id: id,
    author_name: cleanName,
    time_label: 'Recién',
    client_name: null,
    body: `Hola equipo, ${authorName} me acaba de sumar al plantel de la agencia (${cleanSummary}). Pueden darme trabajo directo por acá o dejarme flujos programados en la pestaña Flujos.`,
    tools_used: [],
    file_path: null,
    flow_created: null,
  });
  syncBotMembers(demoDb);
  saveDemoBotsState(demoDb);
  return bot;
}

// ---------------------------------------------------------------- persistencia en la demo

function readSavedState() {
  try {
    if (!globalThis.localStorage) return null;
    const raw = globalThis.localStorage.getItem(BOTS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) { return null; }
}

export function saveDemoBotsState(demoDb) {
  try {
    if (!globalThis.localStorage || !demoDb?.bots_catalog) return;
    const payload = {
      catalog: demoDb.bots_catalog,
      runs: (demoDb.bot_runs || []).slice(0, 40),
      memory: (demoDb.bot_memory || []).slice(0, 40),
      flows: (demoDb.bot_flows || []).slice(0, 40),
      messages: (demoDb.bot_messages || []).slice(-80),
      sandbox: demoDb.bot_sandbox || null,
    };
    globalThis.localStorage.setItem(BOTS_STORAGE_KEY, JSON.stringify(payload));
  } catch (_) { /* sin almacenamiento: sigue en memoria compartida */ }
}

export function ensureDemoBots(demoDb, today = '2026-12-06') {
  if (!demoDb) return { bots: [], runs: [], memory: [], flows: [], messages: [], sandbox: null };
  if (!demoDb.bots_catalog) {
    demoDb.bots_catalog = BOT_CATALOG.map(b => ({ ...b, tools: b.tools.map(t => ({ ...t })), scope_clients: [...(b.scope_clients || [])], quick_prompts: [...(b.quick_prompts || [])] }));
    demoDb.bot_runs = buildInitialBotRuns(today);
    demoDb.bot_memory = buildInitialBotMemory(today);
    demoDb.bot_flows = buildInitialBotFlows();
    demoDb.bot_messages = buildInitialBotMessages();
    demoDb.bot_sandbox = buildInitialSandboxWorkspace();
    const saved = readSavedState();
    if (saved) applySavedBotsState(demoDb, saved);
  }
  if (!demoDb.bot_flows) demoDb.bot_flows = buildInitialBotFlows();
  if (!demoDb.bot_messages) demoDb.bot_messages = buildInitialBotMessages();
  if (!demoDb.bot_sandbox) demoDb.bot_sandbox = buildInitialSandboxWorkspace();
  syncBotMembers(demoDb);
  return {
    bots: demoDb.bots_catalog,
    runs: demoDb.bot_runs,
    memory: demoDb.bot_memory,
    flows: demoDb.bot_flows,
    messages: demoDb.bot_messages,
    sandbox: demoDb.bot_sandbox,
  };
}

export function applySavedBotsState(demoDb, saved) {
  if (!demoDb || !saved) return;
  if (Array.isArray(saved.catalog) && saved.catalog.length) {
    demoDb.bots_catalog = saved.catalog;
  } else if (Array.isArray(saved.configs) && demoDb.bots_catalog) {
    for (const cfg of saved.configs) {
      const b = demoDb.bots_catalog.find(x => x.id === cfg.id);
      if (!b) continue;
      b.active = !!cfg.active;
      if (cfg.role_id) b.role_id = cfg.role_id;
      if (cfg.model) b.model = cfg.model;
      if (cfg.model_label) b.model_label = cfg.model_label;
      if (cfg.scope_mode) b.scope_mode = cfg.scope_mode;
      if (Array.isArray(cfg.scope_clients)) b.scope_clients = cfg.scope_clients;
    }
  }
  if (Array.isArray(saved.runs) && saved.runs.length) demoDb.bot_runs = saved.runs;
  if (Array.isArray(saved.memory) && saved.memory.length) demoDb.bot_memory = saved.memory;
  if (Array.isArray(saved.flows) && saved.flows.length) demoDb.bot_flows = saved.flows;
  if (Array.isArray(saved.messages) && saved.messages.length) demoDb.bot_messages = saved.messages;
  if (saved.sandbox?.files) demoDb.bot_sandbox = saved.sandbox;
  syncBotMembers(demoDb);
}

export function syncBotMembers(demoDb) {
  if (!demoDb?.members || !demoDb?.bots_catalog) return;
  for (const b of demoDb.bots_catalog) {
    const m = demoDb.members.find(x => x.id === b.id);
    if (m) {
      m.name = b.name;
      m.active = !!b.active;
      m.role_id = b.role_id;
      m.ai_owner_id = null;
      m.title = 'Bot de la agencia · ' + b.model_label;
    } else {
      demoDb.members.push({
        tenant_id: demoDb.tenant?.id || 'demo', id: b.id, auth_user_id: 'ai-' + b.slug, name: b.name,
        email: `bot-${b.slug}@bots.growthfy.invalid`, role_id: b.role_id, grants: [], denies: [],
        title: 'Bot de la agencia · ' + b.model_label, cost_rate_cents: 0, bill_rate_cents: 0, rate_currency: 'ARS',
        weekly_capacity_minutes: 0, active: !!b.active, is_owner: false, kind: 'ai', ai_owner_id: null,
        bot_slug: b.slug, bot_shape: b.shape, bot_color: b.color, created_at: demoDb.tenant?.created_at || '2026-02-01T12:00:00.000Z',
        tokens: [], endpoint: null,
      });
    }
  }
}

export function recordTaskBotRun(demoDb, { task, botId, actorName, clientName, today }) {
  if (!demoDb || !task || !botId) return null;
  ensureDemoBots(demoDb, today);
  const bot = demoDb.bots_catalog.find(b => b.id === botId);
  if (!bot) return null;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const chain = botId === 'bot-coordinador' ? ['bot-coordinador'] : ['bot-coordinador', botId];
  const run = {
    id: 'br-task-' + Date.now(),
    bot_id: botId,
    chain,
    status: 'running',
    retries: 0,
    title: task.title,
    subtitle: `Tarea asignada por ${actorName || 'el equipo'}` + (task.out_of_scope ? ' · marcada fuera de alcance' : ''),
    subtitle_no_hours: `Tarea asignada por ${actorName || 'el equipo'}` + (task.out_of_scope ? ' · marcada fuera de alcance' : ''),
    client_id: task.client_id || null,
    client_name: clientName || 'Agencia',
    project_id: task.project_id || null,
    task_id: task.id,
    started_at: now.toISOString(),
    time_label: hhmm,
    duration_sec: 12,
    tokens: 18000,
    cost_usd_cents: 5,
    triggered_by: `${actorName || 'Equipo'} asignó la tarea`,
    output: `${bot.name} está leyendo el brief y los comentarios de la tarea…`,
    steps: [
      ...(botId !== 'bot-coordinador' ? [{ bot_id: 'bot-coordinador', label: `Recibió la asignación de ${actorName || 'equipo'} y preparó contexto`, status: 'done', sec: 4, tokens: 6000, model: 'GPT-6.1 Terra' }] : []),
      { bot_id: botId, label: `Trabajando «${task.title}»`, status: 'running', sec: 8, tokens: 12000, model: bot.model_label },
    ],
    rejected_calls: [],
  };
  demoDb.bot_runs.unshift(run);
  demoDb.bot_messages.push({
    id: 'msg-task-' + Date.now(),
    bot_id: botId,
    role: 'bot',
    author_id: botId,
    author_name: bot.name,
    time_label: hhmm,
    client_name: clientName || null,
    body: `${actorName || 'Alguien del equipo'} me asignó la tarea «${task.title}». Ya la pasé a mi cola y dejo el resultado en revisión apenas termine.`,
    tools_used: ['tarea_leer'],
    file_path: null,
    flow_created: null,
  });
  saveDemoBotsState(demoDb);
  return run;
}

export function finishTaskBotRun(demoDb, taskId, outputText) {
  if (!demoDb?.bot_runs) return;
  const run = demoDb.bot_runs.find(r => r.task_id === taskId && r.status === 'running');
  if (!run) return;
  run.status = 'done';
  run.duration_sec = Math.max(25, Math.round((Date.now() - Date.parse(run.started_at || '')) / 1000) || 26);
  run.tokens = 96000;
  run.cost_usd_cents = 28;
  run.output = outputText || 'Borrador listo en la tarea y pasada a «En revisión» para que la valide el equipo.';
  for (const s of run.steps || []) if (s.status === 'running') { s.status = 'done'; s.sec = Math.max(18, run.duration_sec - 4); s.tokens = 90000; }
  saveDemoBotsState(demoDb);
}
