import assert from 'node:assert/strict';
import test from 'node:test';
import { extractICSCalendarName, generateICS, parseICS } from '../src/lib/ics.js';

test('extractICSCalendarName returns a cleaned feed name', () => {
  const text = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'X-WR-CALNAME:Tomatoes\\, Launch\\; Ops',
    'END:VCALENDAR',
  ].join('\r\n');

  assert.equal(extractICSCalendarName(text), 'Tomatoes, Launch; Ops');
});

test('generateICS round-trips Deft tasks and native event URLs', () => {
  const calendar = generateICS(
    [
      {
        uid: 'task-1@deft',
        summary: '[task] Prepare tomato launch plan',
        description: 'Finalize the launch checklist.',
        start: new Date('2026-06-15T00:00:00Z'),
        all_day: true,
        url: 'http://localhost:3000/tasks?task=MAR-12',
      },
      {
        uid: 'native-event-1@deft',
        summary: 'Route capacity check',
        start: new Date('2026-06-15T14:00:00Z'),
        end: new Date('2026-06-15T14:30:00Z'),
        url: 'http://localhost:3000/calendar',
      },
    ],
    { name: 'Deft - Diego', description: 'Your tasks and synced events from Deft' },
  );

  assert.match(calendar, /X-WR-CALNAME:Deft - Diego/);
  assert.match(calendar, /URL:http:\/\/localhost:3000\/tasks\?task=MAR-12/);
  assert.match(calendar, /UID:native-event-1@deft/);

  const events = parseICS(calendar);
  assert.equal(events.length, 2);
  assert.equal(events[0]?.summary, '[task] Prepare tomato launch plan');
  assert.equal(events[1]?.summary, 'Route capacity check');
});

test('the place of an event is in the file and reads back the same, in every script', () => {
  const places = [
    'Room 2',
    'Café Müller; Hauptstraße 5, 10115 Berlin\\Mitte',
    'Line one\nLine two\r\nLine three\rLine four',
    `会議室 ${'東京都千代田区丸の内一丁目'.repeat(6)}`,
    `Party ${'👩‍👩‍👧🎉'.repeat(20)}`,
    'x'.repeat(66), 'x'.repeat(67), 'é'.repeat(33), 'é'.repeat(34),
  ];
  const file = generateICS(places.map((location, i) => ({
    uid: `event-${i}@deft`, summary: `Event ${i}`, start: new Date('2026-06-15T14:00:00Z'), end: new Date('2026-06-15T15:00:00Z'), location,
  })), { name: 'Deft' });
  assert.ok(file.includes('LOCATION:Café Müller\\; Hauptstraße 5\\, 10115 Berlin\\\\Mitte\r\n'));
  const lines = file.split('\r\n');
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line) <= 75, `${Buffer.byteLength(line)} bytes: ${line}`);
    assert.equal(line.isWellFormed(), true, 'no character is cut in two');
    assert.doesNotMatch(line, /[\r\n]/);
  }
  assert.ok(lines.includes(`LOCATION:${'x'.repeat(66)}`), 'a line of 75 bytes is not folded');
  assert.deepEqual(parseICS(file).map((event) => event.location), places.map((place) => place.replace(/\r\n?/g, '\n')));

  const without = generateICS([{ uid: 'a', summary: 'A', start: new Date('2026-06-15T14:00:00Z'), location: null }, { uid: 'b', summary: 'B', start: new Date('2026-06-15T14:00:00Z'), location: '' }], { name: 'Deft' });
  assert.doesNotMatch(without, /LOCATION/);
});
