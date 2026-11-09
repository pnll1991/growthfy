// Horas con menos fricción (js/data/timesheets.js): semanas bloqueadas, sugerencia de proyecto, «Proponer mi semana» y menciones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mondayOf, dayMonth, ddmm, weekLock, weekLockMessage, sheetState, alertSnippet, norm, suggestProject, roundTo, ceilTo, proposeWeek,
  mentionQuery, mentionMatches, insertMention, mentionsIn, splitMentions } from '../js/data/timesheets.js';

test('lunes de la semana y formatos de fecha', () => {
  assert.equal(mondayOf('2026-11-12'), '2026-11-09');
  assert.equal(mondayOf('2026-11-09'), '2026-11-09');
  assert.equal(mondayOf('2026-11-15'), '2026-11-09');
  assert.equal(dayMonth('2026-11-02'), '2/11');
  assert.equal(ddmm('2026-11-02'), '02/11');
});

test('semana bloqueada: enviada, aprobada, cerrada por días y rechazada (como private.week_lock_msg)', () => {
  const today = '2026-11-12';
  assert.equal(weekLock({ status: 'approved', week: '2026-11-09', today }), 'approved');
  assert.equal(weekLock({ status: 'submitted', week: '2026-11-09', today }), 'submitted');
  assert.equal(weekLock({ status: null, week: '2026-11-02', today, lockDays: null }), null);
  assert.equal(weekLock({ status: null, week: '2026-11-02', today, lockDays: 3 }), 'closed');   // domingo 8 + 3 = 11 < 12
  assert.equal(weekLock({ status: null, week: '2026-11-02', today, lockDays: 4 }), null);       // 8 + 4 = 12: todavía no
  assert.equal(weekLock({ status: 'rejected', week: '2026-11-02', today, lockDays: 0 }), null);  // rechazada: se puede corregir
  assert.equal(weekLockMessage('submitted', '2026-11-02'), 'La semana del 2/11 ya está enviada: no se pueden cargar, cambiar ni borrar horas. Para corregirla, retirá el envío.');
  assert.equal(weekLockMessage('approved', '2026-11-02'), 'La semana del 2/11 ya está aprobada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedile a quien aprueba las horas que la reabra.');
  assert.equal(weekLockMessage('closed', '2026-11-02'), 'La semana del 2/11 ya está cerrada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedíselo a quien administra las horas.');
  assert.equal(weekLockMessage(null, '2026-11-02'), '');
  assert.equal(sheetState(null, { week: '2026-11-09', today }), 'open');
  assert.equal(sheetState({ status: 'rejected' }, { week: '2026-11-09', today }), 'rejected');
  assert.equal(sheetState(null, { week: '2026-11-02', today, lockDays: 0 }), 'closed');
});

test('detalle de una alerta: una línea de hasta 140 caracteres', () => {
  assert.equal(alertSnippet('  Hola\n\n  mundo  '), 'Hola mundo');
  const long = alertSnippet('x'.repeat(200));
  assert.equal([...long].length, 140); assert.ok(long.endsWith('…'));
  assert.equal([...alertSnippet('😀'.repeat(150))].length, 140);
  assert.equal(alertSnippet(null), '');
});

const clients = [
  { id: 'c0', name: 'Impulso Digital (interno)', is_internal: true }, { id: 'c1', name: 'Panadería López' }, { id: 'c4', name: 'FitBox Gimnasios' },
  { id: 'c5', name: 'Estudio Pérez' }, { id: 'c9', name: 'Vieja SA', archived_at: '2026-01-01' },
];
const projects = [
  { id: 'p0', client_id: 'c0', name: 'Gestión interna', kind: 'one_off', status: 'active' },
  { id: 'p1', client_id: 'c1', name: 'Social + Ads', kind: 'retainer', status: 'active' },
  { id: 'p10', client_id: 'c1', name: 'Sesión de fotos de productos', kind: 'one_off', status: 'active' },
  { id: 'p5', client_id: 'c4', name: 'Contenido mensual', kind: 'retainer', status: 'paused' },
  { id: 'p5b', client_id: 'c4', name: 'Landing de verano', kind: 'one_off', status: 'active' },
  { id: 'p6', client_id: 'c5', name: 'Sitio web nuevo', kind: 'one_off', status: 'cancelled' },
  { id: 'p9', client_id: 'c9', name: 'Algo', kind: 'retainer', status: 'active' },
];

test('sugerencia de proyecto desde el título de un evento', () => {
  assert.equal(norm('  Reunión con PANADERÍA López! '), 'reunion con panaderia lopez');
  assert.deepEqual(suggestProject('Reunión con Panadería López', projects, clients), { project_id: 'p1', by: 'client' });     // su mensual activo
  assert.deepEqual(suggestProject('Fotos: sesión de fotos de productos (López)', projects, clients), { project_id: 'p10', by: 'project' });
  assert.deepEqual(suggestProject('Revisión de campaña FitBox', projects, clients), { project_id: 'p5b', by: 'client' });     // por una palabra distintiva; el activo antes que el pausado
  assert.equal(suggestProject('Daily del equipo', projects, clients), null);
  assert.equal(suggestProject('Gestión interna', projects, clients), null);          // el interno no se sugiere
  assert.equal(suggestProject('Llamada con Estudio Pérez', projects, clients), null);   // su único proyecto está cancelado
  assert.equal(suggestProject('Algo con Vieja SA', projects, clients), null);          // cliente archivado
  assert.equal(suggestProject('', projects, clients), null);
});

test('proponer mi semana: calendario, patrón de la semana anterior y tareas en curso', () => {
  const week = '2026-11-09', today = '2026-11-12';   // lun 9 a jue 12
  const entries = [{ date: '2026-11-09', project_id: 'p1', minutes: 300 }];   // el lunes ya tiene horas
  const events = [
    { uid: 'e1', date: '2026-11-10', title: 'Reunión con Panadería López', minutes: 50, project_id: 'p1' },
    { uid: 'e2', date: '2026-11-10', title: 'Daily', minutes: 15, project_id: null },          // sin proyecto: no se usa
    { uid: 'e3', date: '2026-11-13', title: 'Futuro', minutes: 60, project_id: 'p1' },         // viernes: todavía no pasó
  ];
  const lastWeek = [
    { date: '2026-11-03', project_id: 'p5b', task_id: 't9', minutes: 360 }, { date: '2026-11-03', project_id: 'p10', task_id: null, minutes: 240 },
    { date: '2026-11-04', project_id: 'p6', minutes: 120 },   // proyecto que ya no acepta horas
  ];
  const tasks = [{ id: 'tA', project_id: 'p1' }, { id: 'tB', project_id: 'p10' }];
  const loggable = id => id !== 'p6';
  const out = proposeWeek({ week, today, entries, events, tasks, lastWeek, dailyMinutes: 480, loggable });
  const rows = out.map(r => `${r.date} ${r.source} ${r.project_id}/${r.task_id || '-'} ${r.minutes}`);
  assert.deepEqual(rows, [
    '2026-11-10 calendar p1/- 60',          // 50 min → 1:00 (múltiplos de 15)
    '2026-11-10 pattern p5b/t9 255',        // quedan 420; el martes pasado hubo 600 → escalado ×0,7
    '2026-11-10 pattern p10/- 165',
    '2026-11-11 task p1/tA 240',            // el miércoles pasado solo hubo un proyecto cerrado: reparte entre tareas en curso
    '2026-11-11 task p10/tB 240',
    '2026-11-12 task p1/tA 240',
    '2026-11-12 task p10/tB 240',
  ]);
  assert.equal(out[0].note, 'Reunión con Panadería López');
  assert.ok(out.every(r => r.minutes % 15 === 0));
  assert.ok(A_sumByDay(out, '2026-11-10') <= 480);
  assert.deepEqual(proposeWeek({ week, today, entries, events: [], tasks: [], lastWeek: [], dailyMinutes: 480 }), []);   // sin fuentes no inventa
  assert.equal(roundTo(50), 45); assert.equal(ceilTo(50), 60); assert.equal(ceilTo(20), 30); assert.equal(roundTo(53), 60); assert.equal(roundTo(5), 15);
});
const A_sumByDay = (list, d) => list.filter(r => r.date === d).reduce((n, r) => n + r.minutes, 0);

test('proponer mi semana: el fin de semana no se propone y un día lleno de reuniones no se completa', () => {
  const out = proposeWeek({ week: '2026-11-09', today: '2026-11-15', events: [{ date: '2026-11-14', title: 'Sábado', minutes: 60, project_id: 'p1' },
    { date: '2026-11-13', title: 'Workshop', minutes: 470, project_id: 'p1' }], tasks: [{ id: 't', project_id: 'p1' }], dailyMinutes: 480 });
  assert.ok(!out.some(r => r.date === '2026-11-14'));
  assert.deepEqual(out.filter(r => r.date === '2026-11-13').map(r => r.source + ' ' + r.minutes), ['calendar 480']);
});

test('menciones: qué se escribe después de @, insertar y leer', () => {
  assert.deepEqual(mentionQuery('Hola @Sof', 9), { start: 5, query: 'Sof' });
  assert.deepEqual(mentionQuery('@', 1), { start: 0, query: '' });
  assert.equal(mentionQuery('correo@dominio', 14), null);          // @ pegado a una palabra: no es mención
  assert.equal(mentionQuery('Hola @Sof\nchau', 14), null);
  assert.equal(mentionQuery('sin arroba', 5), null);
  const people = [{ id: 'm1', name: 'Sofía Ibarra' }, { id: 'm2', name: 'Tomás Herrera' }, { id: 'm5', name: 'Camila Ortiz' }];
  assert.deepEqual(mentionMatches('sofi', people).map(m => m.id), ['m1']);
  assert.deepEqual(mentionMatches('herr', people).map(m => m.id), ['m2']);   // por el apellido
  assert.equal(mentionMatches('', people).length, 3);
  const r = insertMention('Hola @Sof, ¿podés?', 5, 9, 'Sofía Ibarra');
  assert.deepEqual(r, { text: 'Hola @Sofía Ibarra , ¿podés?', caret: 19 });
  assert.deepEqual(mentionsIn('@Sofía Ibarra y @Tomás Herrera', [people[1], people[0], people[0]]), ['m2', 'm1']);
  assert.deepEqual(mentionsIn('ya no está', people), []);
  assert.deepEqual(splitMentions('Hola @Sofía Ibarra, mirá esto (correo@x.com)', people), [
    { text: 'Hola ', mention: false }, { text: '@Sofía Ibarra', mention: true }, { text: ', mirá esto (correo@x.com)', mention: false }]);
});

test('alertas nuevas (mismas claves, textos y orden que current_alerts: 32_timesheets y 33_task_comments)', async () => {
  const { computeAlerts } = await import('../js/data/alerts.js');
  const today = '2026-11-12';
  const data = {
    settings: { timesheet_approval: true },
    members: [{ id: 'a1', name: 'Ana Dueña', weekly_capacity_minutes: 0 }, { id: 'a3', name: 'Caro Especialista', weekly_capacity_minutes: 0 }, { id: 'a4', name: 'Dani Finanzas', weekly_capacity_minutes: 0 }],
    time_entry: [{ member_id: 'a3', date: '2026-11-02', minutes: 60 }, { member_id: 'a3', date: '2026-11-04', minutes: 120 }, { member_id: 'a3', date: '2026-11-10', minutes: 45 }],
    timesheet: [
      { id: 'ts1', member_id: 'a3', week_start: '2026-11-02', status: 'submitted', submitted_at: '2026-11-12T13:00:00Z' },
      { id: 'ts2', member_id: 'a1', week_start: '2026-11-02', status: 'submitted', submitted_at: '2026-11-12T13:00:00Z' },      // la suya: no se la pide
      { id: 'ts3', member_id: 'a3', week_start: '2026-10-26', status: 'rejected', submitted_at: '2026-11-01T10:00:00Z', reviewed_at: '2026-11-02T10:00:00Z', review_note: '  Falta el cliente\n del miércoles ' },
    ],
    task: [{ id: 'tk1', title: 'Piezas de noviembre', assigned_to: 'a3', status: 'pending' }, { id: 'tk2', title: 'Reporte', assigned_to: 'a3', status: 'pending' }],
    task_comment: [
      { id: 'c1', task_id: 'tk1', author_id: 'a3', body: '@Ana Dueña ¿lo vemos mañana?', mentions: ['a1', 'a4'], created_at: '2026-11-05T12:00:00Z' },   // 7 días: todavía
      { id: 'c2', task_id: 'tk1', author_id: 'a3', body: 'viejo', mentions: ['a1'], created_at: '2026-11-04T12:00:00Z' },                            // 8 días: no
      { id: 'c3', task_id: 'tk2', author_id: 'a1', body: 'mío', mentions: ['a1'], created_at: '2026-11-11T12:00:00Z' },                                // propio: no
    ],
  };
  const owner = computeAlerts(data, { id: 'a1', permissions: ['horas:manage_all', 'horas:view_all', 'horas:own', 'tareas:view'] }, { today });
  assert.deepEqual(owner.map(a => [a.event_key, a.severity, a.title, a.detail, a.entity_type, a.entity_id]), [
    ['timesheet_review:ts1:' + Date.parse('2026-11-12T13:00:00Z') / 1000, 'info', 'Caro Especialista envió sus horas de la semana del 02/11', '3\u00a0h para aprobar', 'timesheet', 'ts1'],
    ['task_mention:c1', 'info', 'Caro Especialista te mencionó en «Piezas de noviembre»', '@Ana Dueña ¿lo vemos mañana?', 'task', 'tk1'],
  ]);
  const caro = computeAlerts(data, { id: 'a3', permissions: ['horas:own', 'tareas:view'] }, { today });
  assert.deepEqual(caro.map(a => [a.rule, a.severity, a.title, a.detail]), [['timesheet_rejected', 'warning', 'Te rechazaron las horas de la semana del 26/10', 'Falta el cliente del miércoles']]);
  // sin ver la tarea (sin tareas:view y sin tenerla asignada) no hay aviso de mención; sin aprobación activa, nada para aprobar
  assert.equal(computeAlerts(data, { id: 'a4', permissions: [] }, { today }).length, 0);
  assert.equal(computeAlerts({ ...data, settings: {} }, { id: 'a1', permissions: ['horas:manage_all', 'tareas:view'] }, { today }).filter(a => a.rule === 'timesheet_review').length, 0);
});
