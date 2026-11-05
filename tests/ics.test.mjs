// Parser ICS de la Edge Function calendar-events (supabase/functions/calendar-events/ics.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, expandEvents, eventsInRange, parseLine, parseDateValue, parseDuration, parseRrule, unfold, unescapeText, zonedToUtc, resolveZone, checkIcsUrl }
  from '../supabase/functions/calendar-events/ics.js';

const BA = 'America/Argentina/Buenos_Aires';
const cal = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//ES', ...events.flat(), 'END:VCALENDAR'].join('\r\n');
const ev = (props) => ['BEGIN:VEVENT', ...props, 'END:VEVENT'];
const range = (text, from, to, tz = BA) => eventsInRange(text, { from, to, tz });
const brief = list => list.map(e => `${e.date} ${e.start.slice(11, 16)} ${e.minutes} ${e.title}`);

test('líneas plegadas, texto escapado y parámetros entre comillas', () => {
  assert.equal(unfold('SUMMARY:Reunión con\r\n  Panadería López'), 'SUMMARY:Reunión con Panadería López');
  assert.equal(unescapeText('Uno\\, dos\\; tres\\nCuatro \\\\'), 'Uno, dos; tres\nCuatro \\');
  assert.deepEqual(parseLine('DTSTART;TZID="America/Argentina/Buenos_Aires":20261102T100000'),
    { name: 'DTSTART', params: { TZID: 'America/Argentina/Buenos_Aires' }, value: '20261102T100000' });
  assert.deepEqual(parseLine('ATTENDEE;CN="Pérez: Carlos";ROLE=REQ:mailto:c@x.com').params, { CN: 'Pérez: Carlos', ROLE: 'REQ' });
});

test('fechas, duraciones y reglas', () => {
  assert.deepEqual(parseDateValue('20261102T100000Z'), { y: 2026, m: 11, d: 2, h: 10, mi: 0, s: 0, utc: true, allDay: false, tzid: null });
  assert.equal(parseDateValue('20261102', { VALUE: 'DATE' }).allDay, true);
  assert.equal(parseDateValue('basura'), null);
  assert.equal(parseDuration('PT1H30M'), 90 * 60000);
  assert.equal(parseDuration('P1D'), 864e5);
  assert.equal(parseDuration('-PT15M'), -15 * 60000);
  assert.equal(parseDuration('X'), null);
  assert.deepEqual(parseRrule('FREQ=WEEKLY;BYDAY=FR,MO,1TU;INTERVAL=2;COUNT=5'), { freq: 'WEEKLY', interval: 2, count: 5, until: null, byday: [0, 1, 4], unsupported: false });
  assert.equal(parseRrule('FREQ=MONTHLY;BYMONTHDAY=3').freq, 'OTHER');
});

test('zonas: IANA, Windows (Outlook), desfase del VTIMEZONE y cambio de horario', () => {
  assert.equal(new Date(zonedToUtc({ y: 2026, m: 11, d: 2, h: 10, mi: 0, s: 0 }, BA)).toISOString(), '2026-11-02T13:00:00.000Z');
  // Madrid: horario de verano en julio (+2) e invierno en noviembre (+1)
  assert.equal(new Date(zonedToUtc({ y: 2026, m: 7, d: 1, h: 10, mi: 0, s: 0 }, 'Europe/Madrid')).toISOString(), '2026-07-01T08:00:00.000Z');
  assert.equal(new Date(zonedToUtc({ y: 2026, m: 11, d: 2, h: 10, mi: 0, s: 0 }, 'Europe/Madrid')).toISOString(), '2026-11-02T09:00:00.000Z');
  assert.deepEqual(resolveZone('Argentina Standard Time', {}, 'UTC'), { tz: BA });
  assert.deepEqual(resolveZone('/mozilla.org/20050126_1/America/New_York', {}, 'UTC'), { tz: 'America/New_York' });
  assert.deepEqual(resolveZone('Zona Rara', { 'Zona Rara': -180 }, 'UTC'), { offset: -180 });
  assert.deepEqual(resolveZone('Otra', {}, BA), { tz: BA });
});

test('eventos simples: UTC, TZID, flotante, DURATION; ignora todo el día, cancelados y alarmas', () => {
  const text = cal(
    ev(['UID:a', 'SUMMARY:Reunión con Panadería López', 'DTSTART:20261102T140000Z', 'DTEND:20261102T150000Z']),
    ev(['UID:b', 'SUMMARY:Revisión FitBox', 'DTSTART;TZID=America/Argentina/Buenos_Aires:20261103T110000', 'DURATION:PT45M',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Recordatorio', 'TRIGGER:-PT10M', 'END:VALARM']),
    ev(['UID:c', 'SUMMARY:Flotante', 'DTSTART:20261104T090000', 'DTEND:20261104T093000']),
    ev(['UID:d', 'SUMMARY:Feriado', 'DTSTART;VALUE=DATE:20261105', 'DTEND;VALUE=DATE:20261106']),
    ev(['UID:e', 'SUMMARY:Cancelada', 'STATUS:CANCELLED', 'DTSTART:20261105T140000Z', 'DTEND:20261105T150000Z']),
    ev(['UID:f', 'SUMMARY:Sin duración', 'DTSTART:20261105T140000Z']),
    ev(['UID:g', 'SUMMARY:Fuera de rango', 'DTSTART:20261112T140000Z', 'DTEND:20261112T150000Z']),
  );
  assert.deepEqual(brief(range(text, '2026-11-02', '2026-11-08')), [
    '2026-11-02 14:00 60 Reunión con Panadería López',
    '2026-11-03 14:00 45 Revisión FitBox',
    '2026-11-04 12:00 30 Flotante',            // sin zona: hora de la agencia
  ]);
  const [first] = range(text, '2026-11-02', '2026-11-02');
  assert.deepEqual(Object.keys(first), ['uid', 'title', 'date', 'start', 'end', 'minutes']);
});

test('el día es el de la agencia, no el de UTC', () => {
  const text = cal(ev(['UID:n', 'SUMMARY:Noche', 'DTSTART:20261103T013000Z', 'DTEND:20261103T023000Z']));   // 22:30 del 2/11 en Buenos Aires
  assert.equal(range(text, '2026-11-02', '2026-11-02')[0].date, '2026-11-02');
  assert.equal(range(text, '2026-11-03', '2026-11-03').length, 0);
});

test('RRULE semanal con BYDAY, COUNT y EXDATE', () => {
  const text = cal(ev(['UID:w', 'SUMMARY:Daily', 'DTSTART;TZID=America/Argentina/Buenos_Aires:20261102T093000', 'DTEND;TZID=America/Argentina/Buenos_Aires:20261102T094500',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5', 'EXDATE;TZID=America/Argentina/Buenos_Aires:20261104T093000']));
  // 2/11 lun, 4/11 mié (excluido, pero cuenta para COUNT), 6/11 vie, 9/11 lun, 11/11 mié → 5 y corta
  assert.deepEqual(range(text, '2026-11-01', '2026-11-30').map(e => e.date), ['2026-11-02', '2026-11-06', '2026-11-09', '2026-11-11']);
  assert.ok(range(text, '2026-11-01', '2026-11-30').every(e => e.minutes === 15 && e.start.slice(11, 16) === '12:30'));
});

test('RRULE diaria con INTERVAL y UNTIL, y quincenal sin BYDAY', () => {
  const daily = cal(ev(['UID:d', 'SUMMARY:Cada dos días', 'DTSTART:20261102T120000Z', 'DTEND:20261102T130000Z', 'RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261108T120000Z']));
  assert.deepEqual(range(daily, '2026-11-01', '2026-11-30').map(e => e.date), ['2026-11-02', '2026-11-04', '2026-11-06', '2026-11-08']);
  const untilDate = cal(ev(['UID:u', 'SUMMARY:Hasta el 4', 'DTSTART:20261102T120000Z', 'DTEND:20261102T130000Z', 'RRULE:FREQ=DAILY;UNTIL=20261104']));
  assert.deepEqual(range(untilDate, '2026-11-01', '2026-11-30').map(e => e.date), ['2026-11-02', '2026-11-03', '2026-11-04']);
  const biweekly = cal(ev(['UID:b', 'SUMMARY:Quincenal', 'DTSTART:20261103T150000Z', 'DTEND:20261103T160000Z', 'RRULE:FREQ=WEEKLY;INTERVAL=2']));
  assert.deepEqual(range(biweekly, '2026-11-01', '2026-12-05').map(e => e.date), ['2026-11-03', '2026-11-17', '2026-12-01']);
  const daysOnly = cal(ev(['UID:x', 'SUMMARY:Días hábiles', 'DTSTART:20261106T120000Z', 'DTEND:20261106T123000Z', 'RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=3']));
  assert.deepEqual(range(daysOnly, '2026-11-01', '2026-11-30').map(e => e.date), ['2026-11-06', '2026-11-09', '2026-11-10']);
});

test('una repetición que empezó hace meses aparece en la semana pedida, con el horario de verano de su zona', () => {
  const text = cal(ev(['UID:m', 'SUMMARY:Standup Madrid', 'DTSTART;TZID=Europe/Madrid:20260105T100000', 'DTEND;TZID=Europe/Madrid:20260105T101500', 'RRULE:FREQ=WEEKLY;BYDAY=MO']));
  const jul = range(text, '2026-07-06', '2026-07-12', 'Europe/Madrid'), nov = range(text, '2026-11-02', '2026-11-08', 'Europe/Madrid');
  assert.equal(jul.length, 1); assert.equal(jul[0].start, '2026-07-06T08:00:00.000Z');
  assert.equal(nov.length, 1); assert.equal(nov[0].start, '2026-11-02T09:00:00.000Z');
});

test('RECURRENCE-ID: la instancia movida reemplaza a la original', () => {
  const text = cal(
    ev(['UID:r', 'SUMMARY:Semanal', 'DTSTART:20261102T140000Z', 'DTEND:20261102T150000Z', 'RRULE:FREQ=WEEKLY;COUNT=3']),
    ev(['UID:r', 'SUMMARY:Semanal (movida)', 'RECURRENCE-ID:20261109T140000Z', 'DTSTART:20261110T180000Z', 'DTEND:20261110T190000Z']),
  );
  assert.deepEqual(brief(range(text, '2026-11-01', '2026-11-30')), ['2026-11-02 14:00 60 Semanal', '2026-11-10 18:00 60 Semanal (movida)', '2026-11-16 14:00 60 Semanal']);
});

test('lo que no se soporta no rompe: mensual queda con su primera fecha; Outlook con zona de Windows', () => {
  const text = cal(
    ['BEGIN:VTIMEZONE', 'TZID:Argentina Standard Time', 'BEGIN:STANDARD', 'DTSTART:16010101T000000', 'TZOFFSETFROM:-0300', 'TZOFFSETTO:-0300', 'END:STANDARD', 'END:VTIMEZONE'],
    ev(['UID:o', 'SUMMARY:Llamada con Clínica Sonrisa', 'DTSTART;TZID=Argentina Standard Time:20261104T100000', 'DTEND;TZID=Argentina Standard Time:20261104T103000']),
    ev(['UID:mo', 'SUMMARY:Mensual', 'DTSTART:20261103T120000Z', 'DTEND:20261103T130000Z', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=3']),
    ev(['UID:z', 'SUMMARY:Zona inventada', 'DTSTART;TZID=Mi Zona:20261105T100000', 'DTEND;TZID=Mi Zona:20261105T110000']),
    ['BEGIN:VTIMEZONE', 'TZID:Mi Zona', 'BEGIN:STANDARD', 'TZOFFSETTO:-0500', 'END:STANDARD', 'BEGIN:DAYLIGHT', 'TZOFFSETTO:-0400', 'END:DAYLIGHT', 'END:VTIMEZONE'],
    ['BEGIN:VEVENT', 'SUMMARY:Rota', 'DTSTART:esto-no-es-fecha', 'END:VEVENT'],
    ['LINEA SIN DOS PUNTOS'],
  );
  assert.deepEqual(brief(range(text, '2026-11-01', '2026-11-30')), [
    '2026-11-03 12:00 60 Mensual',
    '2026-11-04 13:00 30 Llamada con Clínica Sonrisa',
    '2026-11-05 15:00 60 Zona inventada',
  ]);
  assert.deepEqual(parseIcs('').events, []);
  assert.deepEqual(expandEvents(parseIcs('nada que ver'), { from: '2026-11-01', to: '2026-11-02', tz: BA }), []);
});

test('dirección del calendario: solo https públicas', () => {
  assert.equal(checkIcsUrl('webcal://calendar.google.com/calendar/ical/x/basic.ics').url, 'https://calendar.google.com/calendar/ical/x/basic.ics');
  assert.ok(checkIcsUrl('https://outlook.office365.com/owa/calendar/a/b/reachcalendar.ics').url);
  for (const bad of ['http://calendar.google.com/x.ics', 'https://localhost/x.ics', 'https://127.0.0.1/x.ics', 'https://[::1]/x.ics', 'https://intranet/x.ics',
    'https://user:pass@cal.example.com/x.ics', 'https://cal.example.com:8443/x.ics', 'https://svc.internal/x.ics', 'ftp://cal.example.com/x.ics', 'no es una url'])
    assert.ok(checkIcsUrl(bad).error, bad);
});
