// Tests puros del módulo Bots (js/data/bots.js): plantel compartido, persistencia entre personas,
// métricas de corridas, adaptación sin el módulo Horas y estado de la microVM (/workspace).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BOT_CATALOG, fmtBotDuration, fmtBotTokens, median, toolsForBot, botSummaryText,
  computeBotStats, computeWeeklySummary, ensureDemoBots, applySavedBotsState, recordTaskBotRun, finishTaskBotRun,
  detectFlowIntent, executeDemoChatTurn, createCustomAgencyBot,
} from '../js/data/bots.js';
import { buildSeed } from '../js/demo/seed.js';

test('plantel inicial: 5 prendidos y 6 todavía apagados, todos compartidos (sin dueño individual)', () => {
  const on = BOT_CATALOG.filter(b => b.active);
  const off = BOT_CATALOG.filter(b => !b.active);
  assert.equal(on.length, 5);
  assert.equal(off.length, 6);
  const seed = buildSeed('2026-12-06');
  const aiMembers = seed.members.filter(m => m.kind === 'ai');
  assert.equal(aiMembers.length, 11);
  assert.ok(aiMembers.every(m => m.ai_owner_id === null), 'ningún bot pertenece a una sola persona');
});

test('formatos de duración, mediana y tokens estilo panel operativo', () => {
  assert.equal(fmtBotDuration(11), '11 s');
  assert.equal(fmtBotDuration(186), '3 min 6 s');
  assert.equal(fmtBotDuration(3720), '1 h 2 min');
  assert.equal(fmtBotTokens(150_000), '150 mil');
  assert.equal(fmtBotTokens(1_270_000), '1,27 millones');
  assert.equal(median([187, 186, 243, 370]), 215);
});

test('métricas por bot y adaptación con el módulo Horas apagado', () => {
  const seed = buildSeed('2026-12-06');
  const inv = seed.bots_catalog.find(b => b.id === 'bot-investigador');
  const st = computeBotStats(inv, seed.bot_runs);
  assert.ok(st.total >= 5);
  assert.ok(st.done >= 4);
  assert.equal(st.retries, 1);

  const toolsWithHours = toolsForBot(inv, { hoursOn: true });
  const toolsNoHours = toolsForBot(inv, { hoursOn: false });
  assert.ok(toolsWithHours.some(t => t.name === 'horas_resumir'));
  assert.ok(!toolsNoHours.some(t => t.name === 'horas_resumir'), 'sin Horas no muestra herramientas de horas');
  assert.ok(!/horas/i.test(botSummaryText(inv, { hoursOn: false })));

  const wkOn = computeWeeklySummary(seed.bots_catalog, seed.bot_runs, { hoursOn: true });
  const wkOff = computeWeeklySummary(seed.bots_catalog, seed.bot_runs, { hoursOn: false });
  assert.ok(wkOn.savedMinutes > 0);
  assert.equal(wkOff.savedMinutes, null);
});

test('persistencia compartida: prender un bot o asignarle una tarea actualiza a todo el equipo y a la VM', () => {
  const db = buildSeed('2026-12-06');
  const state = ensureDemoBots(db, '2026-12-06');
  assert.ok(state.sandbox?.files?.length >= 4, 'la microVM /workspace trae archivos compartidos');

  // Prender Planificador impacta en members (para que aparezca en Tareas para cualquier integrante)
  applySavedBotsState(db, { configs: [{ id: 'bot-planificador', active: true }] });
  assert.equal(db.members.find(m => m.id === 'bot-planificador')?.active, true);

  // Asignar una tarea desde Tareas registra y cierra la corrida en bot_runs
  const run = recordTaskBotRun(db, {
    task: { id: 't99', title: 'Landing promo verano', client_id: 'c3', project_id: 'p4', out_of_scope: false },
    botId: 'bot-planificador',
    actorName: 'Valentina Ruiz',
    clientName: 'Nómade Hostels',
    today: '2026-12-06',
  });
  assert.equal(run.status, 'running');
  finishTaskBotRun(db, 't99', 'Plan semanal armado en /workspace.');
  assert.equal(db.bot_runs.find(r => r.id === run.id)?.status, 'done');
});

test('chat estilo Grok Bot: darle trabajo escribe en /workspace, pedirle un flujo crea la rutina y se pueden crear bots nuevos', () => {
  const db = buildSeed('2026-12-06');
  ensureDemoBots(db, '2026-12-06');

  // 1) Darle trabajo puntual por chat sobre un cliente
  const filesBefore = db.bot_sandbox.files.length;
  const workTurn = executeDemoChatTurn(db, {
    botId: 'bot-investigador',
    text: 'Revisá el estado actual de FitBox Gimnasios y dejame el informe',
    clientId: 'c4',
    authorId: 'm2',
    authorName: 'Tomás Herrera',
    hoursOn: true,
  });
  assert.ok(workTurn.run, 'genera corrida auditada');
  assert.ok(workTurn.botMsg.file_path?.startsWith('/workspace/clientes/fitbox'), 'deja archivo en la carpeta del cliente en /workspace');
  assert.equal(db.bot_sandbox.files.length, filesBefore + 1);

  // 2) Pedirle en lenguaje natural que deje armado un flujo automático
  assert.ok(detectFlowIntent('Armá un flujo todos los viernes para revisar entregas pendientes'));
  const flowsBefore = db.bot_flows.length;
  const flowTurn = executeDemoChatTurn(db, {
    botId: 'bot-vigia',
    text: 'Armá un flujo todos los días a las 08:30 para revisar conectores de Google y Meta',
    clientId: null,
    authorId: 'm1',
    authorName: 'Sofía Ibarra',
    hoursOn: true,
  });
  assert.ok(flowTurn.flow, 'crea el flujo persistente desde el chat');
  assert.equal(db.bot_flows.length, flowsBefore + 1);
  assert.equal(flowTurn.botMsg.flow_created, flowTurn.flow.name);

  // 3) Crear un bot nuevo a medida para toda la agencia
  const custom = createCustomAgencyBot(db, {
    name: 'Especialista Mercado Libre',
    summary: 'Monitorea publicaciones, preguntas y campañas de Product Ads',
    shape: 'tri',
    model: 'xai/grok-4.7',
    role_id: 'r-OPS',
    uses_vm: true,
    authorName: 'Sofía Ibarra',
  });
  assert.ok(db.bots_catalog.some(b => b.id === custom.id));
  assert.ok(db.members.some(m => m.id === custom.id && m.kind === 'ai' && m.ai_owner_id === null));
});
