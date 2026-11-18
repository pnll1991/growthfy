// «Que la haga la IA» (20261212000100_task_ai): reglas y cronómetro de js/data/task-ai.js, que la app, la demo y la base digan lo mismo
// (estados, etiquetas y mensajes) y que la vista tenga el botón, el diálogo y la insignia.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const AI = await import('../js/data/task-ai.js');
const SQL0 = readFileSync(new URL('../supabase/migrations/20261212000100_task_ai.sql', import.meta.url), 'utf8');
// la regla del brief vive en 20261213000100 (título + descripción); el resto, en 20261212000100
const BRIEF_SQL = readFileSync(new URL('../supabase/migrations/20261213000100_task_ai_brief.sql', import.meta.url), 'utf8');
const SQL = SQL0 + BRIEF_SQL;
const HTML = readFileSync(new URL('../views/tasks.html', import.meta.url), 'utf8');
const JS = readFileSync(new URL('../js/modules/tasks.js', import.meta.url), 'utf8');
const ICONS = readFileSync(new URL('../ui/icons.svg', import.meta.url), 'utf8');

test('los mismos estados y etiquetas en la base y en la app', () => {
  const check = SQL.match(/task_ai_run_status_check CHECK \(status IN \(([^)]*)\)\)/)[1].match(/'([a-z_]+)'/g).map(s => s.slice(1, -1));
  assert.deepEqual(check, Object.keys(AI.AI_STATUS));
  const labels = Object.fromEntries([...SQL.match(/FUNCTION private\.task_ai_status_label[\s\S]*?\$\$([\s\S]*?)\$\$/)[1].matchAll(/WHEN '([a-z_]+)' THEN '([^']+)'/g)].map(m => [m[1], m[2]]));
  assert.deepEqual(labels, AI.AI_STATUS);
  assert.deepEqual(AI.ACTIVE, ['queued', 'working']);
  assert.match(SQL, /task_ai_run_active_idx ON public\.task_ai_run \(task_id\) WHERE status IN \('queued', 'working'\)/);
});

test('los mismos mensajes que request_task_ai / cancel_task_ai', () => {
  for (const k of ['noManage', 'noCancel', 'done', 'brief', 'busy', 'nothing']) assert.ok(SQL.includes(`'${AI.MSG[k]}'`), k);
  assert.ok(SQL.includes(`< ${AI.MIN_BRIEF} THEN`), 'el mismo mínimo de brief');
});

test('requestBlock: permiso, guardada, terminada, brief y uno activo', () => {
  const t = { id: 't1', status: 'pending', description: 'Brief suficiente para la IA, de verdad.' };
  assert.equal(AI.requestBlock(t, [], true), '');
  assert.equal(AI.requestBlock(t, [], false), AI.MSG.noManage);
  assert.equal(AI.requestBlock({ ...t, id: null }, []), 'Guardá la tarea primero.');
  assert.equal(AI.requestBlock({ ...t, status: 'done' }, []), AI.MSG.done);
  assert.equal(AI.requestBlock({ ...t, title: 'Video', description: '   corto   ' }, []), AI.MSG.brief, 'título y descripción cortos');
  assert.equal(AI.requestBlock({ ...t, title: 'Subir y hacer anuncio con las imágenes que mandó Mariano', description: null }, []), '', 'sin descripción pero con un título que dice qué hacer: sí');
  assert.ok(BRIEF_SQL.includes("coalesce(v_t.title, '') || ' ' || coalesce(v_t.description, '')"), 'la base cuenta título + descripción');
  assert.equal(AI.requestBlock(t, [{ task_id: 't1', status: 'working' }]), AI.MSG.busy);
  assert.equal(AI.requestBlock(t, [{ task_id: 't1', status: 'done' }, { task_id: 't2', status: 'queued' }]), '', 'uno terminado o de otra tarea no bloquea');
});

test('aiTimes: en cola, trabajando, total y de pedido a «Terminada» (como assistant.ai_run_json)', () => {
  const run = { requested_at: '2026-11-12T13:00:00.000Z', started_at: '2026-11-12T13:05:00.000Z', finished_at: '2026-11-12T13:50:00.000Z' };
  assert.deepEqual(AI.aiTimes(run, '2026-11-12T15:00:00.000Z'), { live: false, queue: 300, work: 2700, total: 3000, toDone: 7200 });
  const now = Date.parse('2026-11-12T13:10:00.000Z');
  assert.deepEqual(AI.aiTimes({ requested_at: run.requested_at, started_at: null, finished_at: null }, null, now), { live: true, queue: 600, work: null, total: 600, toDone: null });
  assert.deepEqual(AI.aiTimes({ ...run, finished_at: null }, null, now), { live: true, queue: 300, work: 300, total: 600, toDone: null });
  assert.equal(AI.aiTimes(run, '2026-11-11T10:00:00.000Z').toDone, null, 'terminada antes del pedido: no cuenta');
  assert.equal(AI.aiTimes(null), null);
});

test('fmtDuration y fmtClock', () => {
  assert.equal(AI.fmtDuration(45), '45 s');
  assert.equal(AI.fmtDuration(12 * 60 + 30), '12 min');
  assert.equal(AI.fmtDuration(80 * 60), '1 h 20 min');
  assert.equal(AI.fmtDuration(3600), '1 h');
  assert.equal(AI.fmtDuration(51 * 3600), '2 d 3 h');
  assert.equal(AI.fmtDuration(null), '');
  assert.equal(AI.fmtClock(65), '1:05');
  assert.equal(AI.fmtClock(3725), '1:02:05');
});

test('latestRun / latestByTask / averageTotal', () => {
  const runs = [
    { id: 'a', task_id: 't1', status: 'done', requested_at: '2026-11-10T10:00:00.000Z', finished_at: '2026-11-10T11:00:00.000Z' },
    { id: 'b', task_id: 't1', status: 'working', requested_at: '2026-11-11T10:00:00.000Z', finished_at: null },
    { id: 'c', task_id: 't2', status: 'done', requested_at: '2026-11-09T10:00:00.000Z', finished_at: '2026-11-09T10:30:00.000Z' },
  ];
  assert.equal(AI.latestRun(runs, 't1').id, 'b');
  assert.equal(AI.latestRun(runs, 'zz'), null);
  assert.deepEqual(Object.fromEntries(Object.entries(AI.latestByTask(runs)).map(([k, v]) => [k, v.id])), { t1: 'b', t2: 'c' });
  assert.equal(AI.averageTotal(runs), 2700, 'promedio de los terminados: (3600 + 1800) / 2');
  const tie = [{ id: 'z', task_id: 't9', status: 'canceled', requested_at: '2026-11-12T10:00:00.000Z' }, { id: 'a', task_id: 't9', status: 'queued', requested_at: '2026-11-12T10:00:00.000Z' }];
  assert.equal(AI.latestRun(tie, 't9').id, 'a', 'a igual horario, manda el activo (como en la base)');
});

test('la vista (20261215000100): «Dársela a mi Grok», lo que está haciendo, cronómetro desde el tablero, escribirle e insignia', () => {
  assert.match(HTML, /@click="giveToMyGrok\(\)"/);
  assert.match(HTML, /'Dársela a ' \+/);
  assert.match(HTML, /x-text="aiLine"/);
  assert.match(HTML, /Hasta «En revisión»/);
  assert.match(HTML, /Hasta «Terminada»/);
  assert.match(HTML, /class="ai-clock tnum"/);
  assert.match(HTML, /@click="replyAi\(\)"/);
  assert.match(HTML, /aiBadge\(t\)/);
  assert.doesNotMatch(HTML, /x-ref="aiConfirm"|openAiConfirm|confirmAi/, 'sin el diálogo de pedido: se la das asignándosela');
  assert.match(ICONS, /<symbol id="sparkles"/);
  assert.doesNotMatch(JS, /request_task_ai|cancel_task_ai/, 'la app ya no usa los pedidos: asigna');
  assert.match(JS, /saveDraft\(\{ keepOpen: true \}\)/);
  assert.match(JS, /mentions: \[a\.id\]/, 'escribirle = un comentario que lo menciona');
});

test('el panel de la tarea se actualiza solo: Realtime de comentarios, tarea y cronómetro (20261216000100) + respaldo cada 10 s, sin borrar lo que se escribe', () => {
  assert.match(JS, /table: 'task_comment', filter: 'task_id=eq\.' \+ taskId/);
  assert.match(JS, /table: 'task', filter: 'id=eq\.' \+ taskId/);
  assert.match(JS, /table: 'task_ai_run', filter: 'task_id=eq\.' \+ taskId/);
  assert.match(JS, /\+\+n % 10 === 0/, 'respaldo cada 10 s');
  assert.match(JS, /db\.channel\('tablero-' \+ tid\)/, 'el tablero también en vivo (las tarjetas cambian de columna solas)');
  assert.match(JS, /table: 'task', filter: 'tenant_id=eq\.' \+ tid/);
  assert.match(JS, /async refreshComments\(/);
  assert.match(HTML, /unwatchTask\(\)/, 'al cerrar el panel se corta la suscripción');
  const SQLRT = readFileSync(new URL('../supabase/migrations/20261216000100_realtime_tasks.sql', import.meta.url), 'utf8');
  assert.match(SQLRT, /ALTER PUBLICATION supabase_realtime ADD TABLE public\.%I/);
  for (const t of ['task_comment', 'task', 'task_ai_run']) assert.ok(SQLRT.includes(`'${t}'`), t);
});
