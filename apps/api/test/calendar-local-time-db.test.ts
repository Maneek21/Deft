// The calendar tools of a person's AI app read a time without an offset on that
// person's clock (their profile, then the workspace, then UTC), never on the
// server's, and answer with the local time and its zone. An agent employee's
// events_query reads it on the workspace's clock.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { eventWhen, localIso, readCalendarTime, readEventTime } from '../src/lib/calendar-local-time.js';
import { closeDb } from '../src/lib/db.js';
import { eventsQuery } from '../src/lib/mcp-tools/events.js';
import { platformContext } from '../src/lib/mcp-tools/context.js';
import { calendarTools, humanCalendarAvailability, humanCalendarEventCreate, humanCalendarEventUpdate, humanCalendarGet, humanCalendarList, humanEventsQuery } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { humanPlatformContext } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { buildHumanToolSchemas } from '../src/lib/mcp-tools/human/schemas.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import { toolSchemas } from '../src/lib/mcp-tools/index.js';
import type { ToolResult } from '../src/lib/mcp-tools/types.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const serverZone = process.env.TZ;
// A server far from everyone in this file: its clock must never show.
process.env.TZ = 'Pacific/Auckland';

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;

before(async () => { if (!options.skip) ws = await createAgentAccessWorkspace('Clocks'); });
after(async () => {
  if (ws) {
    for (const table of ['oauth_audit_events', 'events']) await ws.run(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
  await closeDb();
  if (serverZone === undefined) delete process.env.TZ; else process.env.TZ = serverZone;
});

async function someone(zone: string | null): Promise<HumanToolContext> {
  const id = await ws.person('Asha', 'member');
  await ws.run(sql`UPDATE users SET timezone = ${zone} WHERE id = ${id}`);
  return { org_id: ws.orgId, user_id: id, role: 'member', client_id: randomUUID(), scopes: ['read:workspace', 'read:calendar', 'write:calendar'] };
}
const workspaceZone = (zone: string) => ws.run(sql`UPDATE orgs SET timezone = ${zone} WHERE id = ${ws.orgId}`);

function answer(result: ToolResult) {
  assert.ok(!result.isError, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text);
}
const make = async (ctx: HumanToolContext, start: string, end: string, more: Record<string, unknown> = {}) =>
  answer(await humanCalendarEventCreate({ title: 'Review', start, end, ...more }, ctx));
/** What the calendar shows: the stored start and end, and the column the calendar sorts by. */
const times = ({ event }: any) => {
  assert.equal(event.timestamp, event.metadata.start);
  return [event.metadata.start, event.metadata.end];
};
const busy = async (ctx: HumanToolContext, from: string, until: string) =>
  answer(await humanCalendarAvailability({ from, until }, ctx)).busy.map((row: any) => row.title);

test('a time without an offset is on the clock of the profile, and an exact time stays exact', options, async () => {
  const asha = await someone('Asia/Kolkata');
  const local = await make(asha, '2026-12-25T10:00', '2026-12-25T11:00:00');
  assert.deepEqual(times(local), ['2026-12-25T04:30:00.000Z', '2026-12-25T05:30:00.000Z']);
  assert.equal(local.when.text, 'Fri, 25 Dec 2026, 10:00 to 11:00 (Asia/Kolkata)');
  assert.equal(local.when.start, '2026-12-25T10:00:00+05:30');
  assert.equal(local.when.time_zone_source, 'profile');
  assert.match(local.invitations, /cannot invite/);

  for (const [start, end] of [['2026-12-25T04:30:00Z', '2026-12-25T05:30:00Z'], ['2026-12-25T10:00:00+05:30', '2026-12-25T07:30+02:00']] as const) {
    assert.deepEqual(times(await make(asha, start, end)), ['2026-12-25T04:30:00.000Z', '2026-12-25T05:30:00.000Z'], start);
  }
  for (const wrong of ['2026-02-30T10:00', 'Dec 25, 2026 10:00', '12/25/2026 10:00', 'tomorrow']) {
    const refused = await humanCalendarEventCreate({ title: 'Review', start: wrong, end: '2027-01-01T10:00' }, asha);
    assert.equal(refused.isError, true, wrong);
    assert.match(refused.content[0]!.text, /valid ISO timestamp/);
  }
});

const read = (value: string, zone = 'Asia/Kolkata') => readCalendarTime(value, zone)?.instant.toISOString() ?? null;

test('the ways a time can be written', () => {
  for (const [written, exact] of [
    ['2026-12-25 10:00', '2026-12-25T04:30:00.000Z'],
    ['2026-12-25t10:00:30', '2026-12-25T04:30:30.000Z'],
    ['2026-12-25T10:00:00.250', '2026-12-25T04:30:00.250Z'],
    ['2026-12-25', '2026-12-24T18:30:00.000Z'],
    ['2026-12-25T04:30z', '2026-12-25T04:30:00.000Z'],
    ['2026-12-25 04:30:00.5Z', '2026-12-25T04:30:00.500Z'],
    ['Fri, 25 Dec 2026 04:30:00 GMT', '2026-12-25T04:30:00.000Z'],
    ['2026-12-31T24:00Z', '2027-01-01T00:00:00.000Z'],
    ['2028-02-29T10:00Z', '2028-02-29T10:00:00.000Z'],
    ['10:00', null], ['10:00Z', null], ['', null],
  ] as const) assert.equal(read(written), exact, written);
  assert.equal(read('2026-12-25T10:00', 'America/St_Johns'), '2026-12-25T13:30:00.000Z');
  assert.equal(read('2026-07-01T10:00', 'America/St_Johns'), '2026-07-01T12:30:00.000Z');
  assert.equal(localIso(new Date('2026-12-25T13:30:00Z'), 'America/St_Johns'), '2026-12-25T10:00:00-03:30');
});

test('a time has a day that exists and a year from 1000 to 9999', options, async () => {
  for (const wrong of ['2026-02-30T10:00', '2026-02-30T10:00Z', '2026-02-30 10:00+05:30', '2027-02-29T10:00:00Z', '2026-04-31T24:00Z', 'Mon, 30 Feb 2026 10:00:00 GMT',
    '0026-12-25', '0026-12-25T10:00', '0026-12-25T10:00Z', '0999-12-31T10:00Z', '12026-12-25T10:00Z', '+012026-12-25T10:00Z']) {
    assert.equal(read(wrong), null, wrong);
  }
  assert.equal(read('1000-01-01T00:00', 'UTC'), '1000-01-01T00:00:00.000Z');
  assert.equal(read('9999-12-31T23:59', 'UTC'), '9999-12-31T23:59:00.000Z');
  // The year is in the range on the reader's clock and in UTC.
  assert.equal(read('9999-12-31T23:00', 'America/New_York'), null);
  assert.equal(read('9999-12-31T23:00Z', 'Asia/Kolkata'), null);
  assert.equal(readEventTime('9999-12-31T10:00', 'UTC', 'end', true), null);

  const asha = await someone('Asia/Kolkata');
  for (const start of ['0026-12-25T10:00', '12026-12-25T10:00Z', '2026-02-30T10:00Z']) {
    const refused = await humanCalendarEventCreate({ title: 'Review', start, end: '2027-01-01T10:00' }, asha);
    assert.equal(refused.isError, true, start);
    assert.match(refused.content[0]!.text, /start must be a valid ISO timestamp/);
    assert.equal((await humanCalendarList({ from: start, until: '2027-01-01' }, asha)).isError, true, start);
  }
  assert.equal(eventWhen({ timestamp: new Date('+012026-12-25T10:00:00Z') }, { time_zone: 'UTC', time_zone_source: 'default' }), null);
});

test('an unknown or empty zone is read as UTC', () => {
  for (const zone of ['', 'Not/AZone', undefined as unknown as string]) {
    assert.equal(readCalendarTime('2026-12-25T10:00', zone)!.instant.toISOString(), '2026-12-25T10:00:00.000Z', String(zone));
    assert.equal(readEventTime('2026-12-25T10:00', zone, 'start', false)!.toISOString(), '2026-12-25T10:00:00.000Z');
    assert.equal(localIso(new Date('2026-12-25T10:00:00Z'), zone), '2026-12-25T10:00:00+00:00');
    const when = eventWhen({ timestamp: new Date('2026-12-25T10:00:00Z') }, { time_zone: zone, time_zone_source: 'profile' })!;
    assert.equal(when.text, 'Fri, 25 Dec 2026, 10:00 (UTC)');
    assert.deepEqual([when.start, when.time_zone, when.time_zone_source], ['2026-12-25T10:00:00+00:00', 'UTC', 'default']);
  }
});

test('a new start without an end keeps the end, and is refused after it', options, async () => {
  const asha = await someone('Asia/Kolkata');
  const made = await make(asha, '2026-12-25T10:00', '2026-12-25T11:00');
  const change = (start: string) => humanCalendarEventUpdate({ event_id: made.event.id, start }, asha);
  const earlier = answer(await change('2026-12-25T09:15'));
  assert.deepEqual(times(earlier), ['2026-12-25T03:45:00.000Z', '2026-12-25T05:30:00.000Z']);
  assert.equal(earlier.when.text, 'Fri, 25 Dec 2026, 09:15 to 11:00 (Asia/Kolkata)');
  for (const late of ['2026-12-25T11:00', '2026-12-25T12:00']) {
    const refused = await change(late);
    assert.equal(refused.isError, true, late);
    assert.match(refused.content[0]!.text, /end must be after start/);
  }
  assert.equal(answer(await humanCalendarGet({ event_id: made.event.id }, asha)).when.text, earlier.when.text);
});

test('an event that has only its own time reads the same in the list, in free time and alone', options, async () => {
  const asha = await someone('Asia/Kolkata');
  await ws.run(sql`INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, 'google_calendar', 'calendar_event', 'Call', '2026-12-25 04:30:00', ${asha.user_id}, '{}'::jsonb)`);
  const [row] = answer(await humanCalendarList({ from: '2026-12-25', until: '2026-12-26' }, asha));
  const [free] = answer(await humanCalendarAvailability({ from: '2026-12-25', until: '2026-12-26' }, asha)).busy;
  const alone = answer(await humanCalendarGet({ event_id: row.id }, asha));
  for (const when of [row.when, free.when, alone.when]) assert.equal(when.text, 'Fri, 25 Dec 2026, 10:00 (Asia/Kolkata)');
  assert.deepEqual([row.timestamp, free.start, free.end], Array(3).fill('2026-12-25T04:30:00.000Z'));
  assert.deepEqual(row, alone);
});

test('a changed time is on the same clock, and a change of only the title does not move the event', options, async () => {
  const asha = await someone('Asia/Kolkata');
  const made = await make(asha, '2026-12-25T10:00', '2026-12-25T11:00');
  const edit = async (fields: Record<string, unknown>) => answer(await humanCalendarEventUpdate({ event_id: made.event.id, ...fields }, asha));
  const renamed = await edit({ title: 'Plan' });
  assert.deepEqual([renamed.event.title, ...times(renamed)], ['Plan', ...times(made)]);
  assert.equal(renamed.when.text, made.when.text);
  const longer = await edit({ end: '2026-12-25T12:15' });
  assert.deepEqual(times(longer), ['2026-12-25T04:30:00.000Z', '2026-12-25T06:45:00.000Z']);
  const moved = await edit({ start: '2026-12-26T09:00', end: '2026-12-26T09:30' });
  assert.deepEqual(times(moved), ['2026-12-26T03:30:00.000Z', '2026-12-26T04:00:00.000Z']);
  // A new zone in the profile changes how it reads, not when it is.
  await ws.run(sql`UPDATE users SET timezone = 'Europe/Paris' WHERE id = ${asha.user_id}`);
  const again = await edit({ title: 'Plan 2' });
  assert.deepEqual(times(again), times(moved));
  assert.equal(again.when.text, 'Sat, 26 Dec 2026, 04:30 to 05:00 (Europe/Paris)');
});

test('free time is asked for on the same clock', options, async () => {
  const asha = await someone('Asia/Kolkata');
  await make(asha, '2026-12-25T10:00', '2026-12-25T11:00');
  assert.deepEqual(await busy(asha, '2026-12-25T09:30', '2026-12-25T10:30'), ['Review']);
  assert.deepEqual(await busy(asha, '2026-12-25T04:00', '2026-12-25T09:30'), []);
  assert.deepEqual(await busy(asha, '2026-12-25T04:00Z', '2026-12-25T05:00Z'), ['Review']);
  const day = answer(await humanCalendarAvailability({ from: '2026-12-25', until: '2026-12-26' }, asha));
  assert.deepEqual([day.range.from, day.range.until, day.range.time_zone], ['2026-12-25T00:00:00+05:30', '2026-12-26T00:00:00+05:30', 'Asia/Kolkata']);
  assert.equal(day.busy[0].when.text, 'Fri, 25 Dec 2026, 10:00 to 11:00 (Asia/Kolkata)');
  const [listed] = answer(await humanCalendarList({ from: '2026-12-25', until: '2026-12-26' }, asha));
  assert.equal(listed.when.start, '2026-12-25T10:00:00+05:30');
  assert.equal(answer(await humanCalendarGet({ event_id: listed.id }, asha)).when.text, day.busy[0].when.text);
  assert.equal((await humanCalendarAvailability({ from: '2026-12-26', until: '2026-12-25' }, asha)).isError, true);
});

test('what has begun and lasts into the time asked for is in it', options, async () => {
  const ana = await someone('America/New_York');
  const titles = async (from: string, until: string) => {
    const listed = answer(await humanCalendarList({ from, until }, ana)).map((row: any) => row.title);
    assert.deepEqual(await busy(ana, from, until), listed, 'free time and the list agree');
    return listed;
  };
  // Over the night of the clock change, and for three days.
  await make(ana, '2027-03-13T23:00', '2027-03-14T04:00', { title: 'Night shift' });
  await make(ana, '2027-03-12T10:00', '2027-03-15T16:00', { title: 'Fair' });
  await make(ana, '2027-03-13', '2027-03-15', { title: 'Trip', all_day: true });
  await series(ana.user_id, 'Late call', '2027-03-08T04:30:00.000Z', '2027-03-08T06:00:00.000Z', 'America/New_York');
  assert.deepEqual(await titles('2027-03-14T03:30', '2027-03-14T05:00'), ['Fair', 'Trip', 'Night shift']);
  assert.deepEqual(await titles('2027-03-14T04:00', '2027-03-14T05:00'), ['Fair', 'Trip'], 'one that ends at the start of the time is not in it');
  // The same moment, exactly: still the 14th there, already the 15th in UTC.
  assert.deepEqual(await titles('2027-03-15T02:00:00Z', '2027-03-15T03:00:00Z'), ['Fair', 'Trip']);
  // Sunday 23:30 to Monday 01:00, on its second date.
  assert.deepEqual(await titles('2027-03-15T00:30', '2027-03-15T02:00'), ['Fair', 'Late call']);
  assert.deepEqual(await titles('2027-03-15T16:00', '2027-03-15T17:00'), []);
  assert.deepEqual(await titles('2027-03-12T08:00', '2027-03-12T09:00'), []);
});

test('free time is not cut short at 200 events, and a cut that is needed is said', options, async () => {
  const ana = await someone('UTC');
  const many = (count: number, from: string) => ws.run(sql`INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata)
    SELECT gen_random_uuid()::text, ${ws.orgId}, 'ics', 'calendar_event', 'Slot ' || n, at, ${ana.user_id},
      jsonb_build_object('start', to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'end', to_char(at + interval '5 minutes', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    FROM generate_series(1, ${count}::int) n, LATERAL (SELECT ${from}::timestamp + n * interval '10 minutes' AS at) slot`);
  await many(300, '2028-05-01T00:00:00');
  const all = answer(await humanCalendarAvailability({ from: '2028-05-01', until: '2028-06-01' }, ana));
  assert.deepEqual([all.busy.length, all.busy.at(-1).title, 'complete_until' in all], [300, 'Slot 300', false]);
  await many(800, '2028-05-10T00:00:00');
  const cut = answer(await humanCalendarAvailability({ from: '2028-05-01', until: '2028-06-01' }, ana));
  assert.deepEqual([cut.busy.length, cut.complete_until], [900, localIso(new Date(cut.busy.at(-1).start), 'UTC')]);
});

test('across a clock change the hour stays the hour that was said', options, async () => {
  const ana = await someone('America/New_York');
  assert.equal(times(await make(ana, '2027-03-12T09:00', '2027-03-12T10:00'))[0], '2027-03-12T14:00:00.000Z');
  assert.equal(times(await make(ana, '2027-03-15T09:00', '2027-03-15T10:00'))[0], '2027-03-15T13:00:00.000Z');
  // Over the night the clock skips 02:00 to 03:00.
  const night = await make(ana, '2027-03-13T23:00', '2027-03-14T04:00');
  assert.deepEqual(times(night), ['2027-03-14T04:00:00.000Z', '2027-03-14T08:00:00.000Z']);
  assert.equal(night.when.text, 'Sat, 13 Mar 2027, 23:00 to Sun, 14 Mar 2027, 04:00 (America/New_York)');
  // A skipped time is the later side, a repeated one its first.
  assert.equal((await make(ana, '2027-03-14T02:30', '2027-03-14T05:00')).when.start, '2027-03-14T03:30:00-04:00');
  assert.equal((await make(ana, '2027-11-07T01:30', '2027-11-07T03:00')).when.start, '2027-11-07T01:30:00-04:00');
});

test('an event over midnight ends the next day', options, async () => {
  const asha = await someone('Asia/Kolkata');
  const late = await make(asha, '2026-12-31T23:00', '2027-01-01T01:00');
  assert.deepEqual(times(late), ['2026-12-31T17:30:00.000Z', '2026-12-31T19:30:00.000Z']);
  assert.equal(late.when.text, 'Thu, 31 Dec 2026, 23:00 to Fri, 1 Jan 2027, 01:00 (Asia/Kolkata)');
  assert.deepEqual(await busy(asha, '2026-12-31', '2027-01-01'), ['Review']);
});

test('the context tool reads the clock once', options, async (t) => {
  const ctx = await someone('Pacific/Kiritimati');
  // Midnight there falls between any two looks at the clock.
  const start = Date.parse('2026-12-25T09:59:59.999Z');
  let reads = 0;
  const RealDate = Date;
  class TickingDate extends RealDate {
    constructor(...args: any[]) { if (args.length) super(...(args as [any])); else super(start + (reads++ % 2)); }
  }
  globalThis.Date = TickingDate as DateConstructor;
  t.after(() => { globalThis.Date = RealDate; });
  const context = answer(await humanPlatformContext({}, ctx));
  globalThis.Date = RealDate;
  assert.equal(context.date, new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Kiritimati' }).format(new Date(context.generated_at)));
});

test('an all-day event keeps its date in every zone', options, async () => {
  for (const zone of ['America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Kiritimati']) {
    const ctx = await someone(zone);
    for (const [start, end] of [['2026-12-25', '2026-12-26'], ['2026-12-25T00:00', '2026-12-25T23:59:59'], ['2026-12-25T00:00:00Z', '2026-12-26T00:00:00Z']] as const) {
      const made = await make(ctx, start, end, { title: `Holiday ${start}`, all_day: true });
      assert.deepEqual(times(made), ['2026-12-25T00:00:00.000Z', '2026-12-26T00:00:00.000Z'], `${zone} ${start}`);
      assert.equal(made.when.text, 'Fri, 25 Dec 2026, all day');
    }
    assert.equal((await busy(ctx, '2026-12-25', '2026-12-26')).length, 3, zone);
    assert.equal((await busy(ctx, '2026-12-25T14:00', '2026-12-25T15:00')).length, 3, zone);
    for (const other of [['2026-12-24', '2026-12-25'], ['2026-12-26', '2026-12-27']] as const) assert.deepEqual(await busy(ctx, ...other), [], `${zone} ${other[0]}`);
    const trip = await make(ctx, '2026-12-28', '2026-12-31', { title: 'Trip', all_day: true });
    assert.equal(trip.when.text, 'Mon, 28 Dec 2026 to Wed, 30 Dec 2026, all day');
    const later = answer(await humanCalendarEventUpdate({ event_id: trip.event.id, end: '2027-01-01' }, ctx));
    assert.deepEqual(times(later), ['2026-12-28T00:00:00.000Z', '2027-01-01T00:00:00.000Z']);
  }
});

test('each date of a repeating event is found at its local hour on both sides of a clock change', options, async () => {
  const ana = await someone('America/New_York');
  // As a subscribed calendar stores a weekly 09:00: one row for each date.
  for (const start of ['2027-03-08T14:00:00.000Z', '2027-03-15T13:00:00.000Z']) {
    const end = new Date(Date.parse(start) + 30 * 60_000).toISOString();
    await ws.run(sql`INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata)
      VALUES (${randomUUID()}, ${ws.orgId}, 'ics', 'calendar_event', 'Weekly', ${start}::timestamp, ${ana.user_id}, ${JSON.stringify({ start, end, all_day: false })}::jsonb)`);
  }
  for (const day of ['2027-03-08', '2027-03-15']) {
    const { busy: found } = answer(await humanCalendarAvailability({ from: `${day}T08:59`, until: `${day}T09:01` }, ana));
    assert.equal(found.length, 1, day);
    assert.match(found[0].when.text, /, 09:00 to 09:30 \(America\/New_York\)$/);
  }
});

/** An event that repeats, as Deft stores it: one row with its first date. */
const series = async (userId: string, title: string, start: string, end: string, zone: string, allDay = false) => {
  const id = randomUUID();
  const metadata = { start, end, allDay, attendees: [], repeat: { frequency: 'weekly', timezone: zone, until: null, count: 4, skipped: [] } };
  await ws.run(sql`INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata)
    VALUES (${id}, ${ws.orgId}, 'native', 'calendar_event', ${title}, ${start}::timestamp, ${userId}, ${JSON.stringify(metadata)}::jsonb)`);
  return id;
};
const datesOf = (rows: any[]) => rows.map((row) => [row.title, row.event_date, row.when.text]);

test('an event that repeats in Deft: each date is found, read and changed on the same clock', options, async () => {
  const ana = await someone('America/New_York');
  const weekly = await series(ana.user_id, 'Weekly', '2027-03-08T14:00:00.000Z', '2027-03-08T14:30:00.000Z', 'America/New_York');
  await series(ana.user_id, 'Cleaning', '2027-03-09T00:00:00.000Z', '2027-03-10T00:00:00.000Z', 'America/New_York', true);
  const list = async (from: string, until: string) => datesOf(answer(await humanCalendarList({ from, until }, ana)));
  // 09:00 on both sides of the clock change, asked for to the minute.
  assert.deepEqual(await list('2027-03-08T08:59', '2027-03-08T09:01'), [['Weekly', '2027-03-08', 'Mon, 8 Mar 2027, 09:00 to 09:30 (America/New_York)']]);
  assert.deepEqual(await list('2027-03-15T08:59', '2027-03-15T09:01'), [['Weekly', '2027-03-15', 'Mon, 15 Mar 2027, 09:00 to 09:30 (America/New_York)']]);
  assert.deepEqual(await list('2027-03-15T09:30', '2027-03-15T10:00'), []);
  assert.deepEqual(await list('2027-03-15T09:29', '2027-03-15T10:00'), [['Weekly', '2027-03-15', 'Mon, 15 Mar 2027, 09:00 to 09:30 (America/New_York)']], 'it has begun and lasts into the time');
  // An all-day date is on its date, not on the evening before.
  assert.deepEqual(await list('2027-03-15T12:00', '2027-03-16'), []);
  assert.deepEqual(await list('2027-03-16T14:00', '2027-03-16T15:00'), [['Cleaning', '2027-03-16', 'Tue, 16 Mar 2027, all day']]);
  assert.deepEqual(await busy(ana, '2027-03-15', '2027-03-17'), ['Weekly', 'Cleaning']);

  const got = answer(await humanCalendarGet({ event_id: weekly }, ana));
  assert.equal(got.when.text, 'Mon, 8 Mar 2027, 09:00 to 09:30 (America/New_York)');
  assert.deepEqual([got.next_date.date, got.next_date.when.text], ['2027-03-08', got.when.text]);
  const moved = answer(await humanCalendarEventUpdate({ event_id: weekly, all_dates: true, start: '2027-03-08T10:00', end: '2027-03-08T10:30' }, ana));
  assert.equal(moved.event.metadata.start, '2027-03-08T15:00:00.000Z');
  assert.equal(moved.next_date.when.start, '2027-03-08T10:00:00-05:00');
  assert.match(moved.invitations, /cannot invite/);
  assert.deepEqual(await list('2027-03-15T09:59', '2027-03-15T10:01'), [['Weekly', '2027-03-15', 'Mon, 15 Mar 2027, 10:00 to 10:30 (America/New_York)']]);
});

test('without a zone in the profile the workspace decides, then UTC, and the answer says which', options, async () => {
  try {
    await workspaceZone('Asia/Tokyo');
    for (const none of [null, 'UTC', 'Not/AZone']) {
      const kenji = await someone(none);
      const made = await make(kenji, '2026-12-25T10:00', '2026-12-25T11:00');
      assert.equal(times(made)[0], '2026-12-25T01:00:00.000Z', String(none));
      assert.deepEqual([made.when.time_zone, made.when.time_zone_source], ['Asia/Tokyo', 'workspace']);
      assert.match(made.when.time_zone_note, /workspace time zone/);
    }
  } finally {
    await workspaceZone('UTC');
  }
  const nobody = await make(await someone(null), '2026-12-25T10:00', '2026-12-25T11:00');
  assert.equal(times(nobody)[0], '2026-12-25T10:00:00.000Z');
  assert.deepEqual([nobody.when.time_zone, nobody.when.time_zone_source], ['UTC', 'default']);
  assert.match(nobody.when.time_zone_note, /UTC was used/);
});

test('the context tool gives the zone and today there', options, async () => {
  for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
    const context = answer(await humanPlatformContext({}, await someone(zone)));
    assert.deepEqual([context.time_zone, context.time_zone_source], [zone, 'profile']);
    assert.equal(context.date, new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(context.generated_at)));
  }
});

test('the tools say how a time is read, and that they cannot invite', () => {
  const text = (name: string) => JSON.stringify(calendarTools.find((tool) => tool.name === name)!.schema!());
  for (const name of ['calendar_event_create', 'calendar_event_update', 'calendar_availability', 'calendar_list']) {
    assert.match(text(name), /without an offset[^"]*time zone of the person's Deft profile/i, name);
  }
  for (const name of ['calendar_event_create', 'calendar_event_update', 'calendar_availability', 'calendar_list']) {
    assert.match(text(name), /without a zone there, the workspace's is used, then UTC/i, name);
  }
  assert.match(text('calendar_get'), /local time in when/);
  for (const name of ['calendar_list', 'calendar_get', 'calendar_availability', 'calendar_event_update']) assert.match(text(name), /repeat/, name);
  for (const name of ['calendar_event_create', 'calendar_event_update']) assert.match(text(name), /cannot invite people/, name);
});

test("a person's events_query says what it does: the nearest events, up to a limit", options, async () => {
  const [tool] = buildHumanToolSchemas(toolSchemas as any).filter((schema) => schema.name === 'events_query') as any[];
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['limit']);
  assert.match(tool.description, /nearest to now, latest first/);
  assert.match(tool.description, /no filter/);
  assert.match(tool.description, /calendar_list/);
  const agents = toolSchemas.find((schema) => schema.name === 'events_query') as any;
  assert.ok(agents.inputSchema.properties.since && agents.inputSchema.properties.until, 'an agent still has its filters');

  const asha = await someone('Asia/Kolkata');
  const day = 86_400_000;
  for (const [title, away] of [['Far', 40], ['Next', 1], ['Before', -2]] as const) {
    await ws.run(sql`INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata)
      VALUES (${randomUUID()}, ${ws.orgId}, 'ics', 'calendar_event', ${title}, ${new Date(Date.now() + away * day).toISOString()}::timestamp, ${asha.user_id}, '{}'::jsonb)`);
  }
  assert.deepEqual(answer(await humanEventsQuery({ limit: 2 }, asha)).map((row: any) => row.title), ['Next', 'Before']);
});

test('an agent asks for events on the clock its context names', options, async () => {
  const owner = await ws.person('Mara', 'owner');
  const helper = await ws.agent('Helper', owner);
  const ctx = { org_id: ws.orgId, employee_id: helper.id, employee_slug: 'helper', trust_level: 'autonomous', scopes: [] } as any;
  await ws.run(sql`INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata) VALUES
    (${randomUUID()}, ${ws.orgId}, 'native', 'calendar_event', 'Call', '2026-12-25 04:30:00', ${helper.userId}, '{}'::jsonb),
    (${randomUUID()}, ${ws.orgId}, 'ics', 'calendar_event', 'Holiday', '2026-12-25 00:00:00', ${helper.userId}, '{"all_day":true}'::jsonb)`);
  await series(helper.userId, 'Weekly', '2027-01-04T04:30:00.000Z', '2027-01-04T05:00:00.000Z', 'Asia/Kolkata');
  await series(helper.userId, 'Day off', '2027-01-05T00:00:00.000Z', '2027-01-06T00:00:00.000Z', 'Asia/Kolkata', true);
  const found = async (since: string, until: string) =>
    answer(await eventsQuery({ caller_employee_slug: 'helper', since, until }, ctx)).map((row: any) => row.title);
  try {
    await workspaceZone('Asia/Kolkata');
    assert.equal(answer(await platformContext({ caller_employee_slug: 'helper' }, ctx)).time_zone, 'Asia/Kolkata');
    assert.deepEqual(await found('2026-12-25T09:59', '2026-12-25T10:01'), ['Call', 'Holiday']);
    assert.deepEqual(await found('2026-12-25T04:29:00Z', '2026-12-25T04:31:00Z'), ['Call', 'Holiday']);
    assert.deepEqual(await found('2026-12-24', '2026-12-25'), []);
    // One date for both, without an hour: the all-day events of that date.
    assert.deepEqual(await found('2026-12-25', '2026-12-25'), ['Holiday']);
    assert.deepEqual(await found('2026-12-24', '2026-12-24'), []);
    // The dates of events that repeat, on the same clock.
    assert.deepEqual(await found('2027-01-11T09:59', '2027-01-11T10:01'), ['Weekly']);
    assert.deepEqual(await found('2027-01-11T10:01', '2027-01-12'), []);
    assert.deepEqual(await found('2027-01-12', '2027-01-12'), ['Day off']);
  } finally {
    await workspaceZone('UTC');
  }
});

test('an all-day event is on its day of the clock, single or repeating, however the time is written', options, async () => {
  // Two days that end at midnight there, and the evening and the night around it. New York changes its clock on 14 March and 7 November 2027.
  for (const [zone, days] of [
    ['Asia/Kolkata', [['2027-03-16', '+05:30', '+05:30']]],
    ['America/New_York', [['2027-03-16', '-04:00', '-04:00'], ['2027-03-14', '-05:00', '-04:00'], ['2027-11-07', '-04:00', '-05:00']]],
  ] as const) for (const [day, night, evening] of days) {
    const next = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
    const ctx = await someone(zone);
    await make(ctx, day, next, { title: 'Single', all_day: true });
    await series(ctx.user_id, 'Repeating', `${day}T00:00:00.000Z`, `${next}T00:00:00.000Z`, zone, true);
    const found = async (from: string, until: string) => {
      const titles = answer(await humanCalendarList({ from, until }, ctx)).map((row: any) => row.title).sort();
      assert.deepEqual((await busy(ctx, from, until)).sort(), titles, 'free time and the list agree');
      return titles;
    };
    const both = ['Repeating', 'Single'];
    const before = new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10);
    for (const [from, until, wanted] of [
      [`${day}T00:30${night}`, `${day}T01:30${night}`, both],
      [`${day}T21:00${evening}`, `${day}T22:00${evening}`, both],
      [`${before}T21:00${night}`, `${before}T22:00${night}`, []],
      [`${before}T21:00${night}`, `${day}T00:00${night}`, []],
      [`${before}T21:00${night}`, `${day}T00:01${night}`, both],
      [`${next}T00:00${evening}`, `${next}T01:00${evening}`, []],
    ] as const) {
      const label = `${zone} ${from} ${until}`;
      const exact = (time: string) => new Date(time).toISOString();
      const local = (time: string) => time.slice(0, 16);
      assert.deepEqual(await found(from, until), wanted, `${label}, offset`);
      assert.deepEqual(await found(exact(from), exact(until)), wanted, `${label}, Z`);
      assert.deepEqual(await found(local(from), local(until)), wanted, `${label}, local`);
      assert.deepEqual(await found(local(from), exact(until)), wanted, `${label}, local and Z`);
    }
    assert.deepEqual(await found(day, next), both, `${zone} ${day}`);
    assert.deepEqual(await found(before, day), [], `${zone} ${before}`);
    assert.deepEqual(await found(`${before}T21:00${night}`, day), [], `${zone} until ${day}`);
    assert.deepEqual(await found(`${day}T21:00${evening}`, next), both, `${zone} until ${next}`);
  }
  // In Havana the clock goes from midnight to 01:00 on 14 March, and from 01:00 back to midnight on 7 November.
  const ana = await someone('America/Havana');
  for (const day of ['2027-03-14', '2027-11-07']) await make(ana, day, day.replace('14', '15').replace('07', '08'), { title: day, all_day: true });
  assert.deepEqual(await busy(ana, '2027-03-14T04:00:00Z', '2027-03-14T05:00:00Z'), []);
  assert.deepEqual(await busy(ana, '2027-03-14T04:00:00Z', '2027-03-14T05:01:00Z'), ['2027-03-14']);
  assert.deepEqual(await busy(ana, '2027-11-07T04:30:00Z', '2027-11-07T05:00:00Z'), ['2027-11-07']);
});

test('without an end the time asked for ends in 30 days, on the clock of the person', options, async (t) => {
  // 30 days on it is 01:00 on the 16th in Kolkata, and 22:00 on the 15th in New York.
  for (const [zone, now, wanted] of [
    ['Asia/Kolkata', '2027-02-13T19:30:00.000Z', ['Repeating', 'Single']],
    ['America/New_York', '2027-02-14T02:00:00.000Z', []],
  ] as const) {
    const ctx = await someone(zone);
    await make(ctx, '2027-03-16', '2027-03-17', { title: 'Single', all_day: true });
    await series(ctx.user_id, 'Repeating', '2027-03-16T00:00:00.000Z', '2027-03-17T00:00:00.000Z', zone, true);
    t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
    try {
      assert.deepEqual(answer(await humanCalendarList({}, ctx)).map((row: any) => row.title).sort(), wanted, zone);
      assert.deepEqual(answer(await humanCalendarList({ from: '2027-03-01' }, ctx)).map((row: any) => row.title).sort(), wanted, zone);
    } finally {
      t.mock.timers.reset();
    }
  }
});

test('an agent finds an all-day event by its day, single or repeating, however the time is written', options, async () => {
  const owner = await ws.person('Mara', 'owner');
  const helper = await ws.agent('Scout', owner);
  const ctx = { org_id: ws.orgId, employee_id: helper.id, employee_slug: 'scout', trust_level: 'autonomous', scopes: [] } as any;
  await ws.run(sql`INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, 'ics', 'calendar_event', 'Single', '2027-03-16 00:00:00', ${helper.userId}, '{"all_day":true}'::jsonb)`);
  await series(helper.userId, 'Repeating', '2027-03-16T00:00:00.000Z', '2027-03-17T00:00:00.000Z', 'UTC', true);
  const found = async (since?: string, until?: string) =>
    answer(await eventsQuery({ caller_employee_slug: 'scout', since, until }, ctx)).filter((row: any) => !row.event_date || row.event_date === '2027-03-16').map((row: any) => row.title).sort();
  const both = ['Repeating', 'Single'];
  try {
    for (const [zone, offset] of [['Asia/Kolkata', '+05:30'], ['America/New_York', '-04:00']] as const) {
      await workspaceZone(zone);
      for (const [since, until, wanted] of [
        ['2027-03-16T01:00', '2027-03-16T03:00', both], ['2027-03-16T21:00', '2027-03-16T22:00', both],
        ['2027-03-15T21:00', '2027-03-15T22:00', []], ['2027-03-17T01:00', '2027-03-17T02:00', []],
        ['2027-03-16T21:00', undefined, both], ['2027-03-17T00:00', undefined, []],
        [undefined, '2027-03-15T21:00', []], [undefined, '2027-03-16T01:00', both],
        ['2027-03-16T00:00', '2027-03-16T00:00', both],
        // An end before the start is no time at all.
        ['2027-03-16T03:00', '2027-03-15T03:00', []],
        ['2027-03-16T22:00', '2027-03-16T10:00', []],
      ] as const) {
        const exact = (time?: string) => time && new Date(time + offset).toISOString();
        assert.deepEqual(await found(since, until), wanted, `${zone} ${since} ${until}, local`);
        assert.deepEqual(await found(exact(since), exact(until)), wanted, `${zone} ${since} ${until}, Z`);
      }
    }
  } finally {
    await workspaceZone('UTC');
  }
});
