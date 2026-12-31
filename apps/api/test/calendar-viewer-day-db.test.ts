/**
 * The calendar's days are the viewer's: the browser's time zone, else the
 * person's own, else the workspace's. Defty reads "today" the same way.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/calendar-viewer-day-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { executeToolCall } from '../src/lib/agent-context.js';
import { closeDb } from '../src/lib/db.js';
import { calendarRoutes } from '../src/routes/calendar.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), india = randomUUID(), unset = randomUUID(), project = randomUUID();
const people = [india, unset];

// 10 December 2037 in Kolkata is 9 Dec 18:30Z to 10 Dec 18:30Z; in Los Angeles
// it is 10 Dec 08:00Z to 11 Dec 08:00Z.
const EVENTS: Record<string, string> = {
  'late on the 9th in both': '2037-12-09T18:29:00Z',
  'early on the 10th in India': '2037-12-09T19:00:00Z',
  'noon UTC on the 10th': '2037-12-10T12:00:00Z',
  'the 11th in India, the 10th in LA': '2037-12-10T19:00:00Z',
};
// All-day events are stored at midnight UTC of their date, whoever reads them.
const ALL_DAY: Record<string, string> = { 'all day on the 9th': '2037-12-09', 'all day on the 10th': '2037-12-10', 'all day on the 11th': '2037-12-11' };

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs(id,name,slug,timezone) VALUES($1,$1,$1,'America/Los_Angeles')`, [org]);
  for (const [id, tz] of [[india, 'Asia/Kolkata'], [unset, 'UTC']] as const) {
    await c.query(`INSERT INTO users(id,email,name,timezone) VALUES($1,$1||'@viewer-day.test',$1,$2)`, [id, tz]);
    await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, id]);
  }
  await c.query(`INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$1,'VDAY')`, [project, org]);
  for (const [n, person] of people.entries()) {
    for (const [title, at] of Object.entries(EVENTS)) {
      await c.query(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
        VALUES($1,$2,$3,'native','calendar_event',$1,$4,$5,'{}'::jsonb)`, [randomUUID(), org, person, title, at.replace('Z', '')]);
    }
    for (const [title, day] of Object.entries(ALL_DAY)) {
      await c.query(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
        VALUES($1,$2,$3,'ics','calendar_event',$1,$4,$5,'{"all_day":true}'::jsonb)`, [randomUUID(), org, person, title, day]);
    }
    for (const day of [9, 10, 11]) {
      await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by,due_date)
        VALUES($1,$2,$3,$4,$5,'todo',$6,$6,$7)`, [randomUUID(), org, project, n * 10 + day, `due ${day}`, person, `2037-12-${String(day).padStart(2, '0')}`]);
    }
  }
});

after(async () => {
  for (const table of ['events', 'tasks', 'projects', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [people]).catch(() => undefined);
  await c.end();
  await closeDb();
});

async function calendar(user: string, from: string, to: string, tz?: string) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user' as never, { id: user, org_id: org, email: `${user}@viewer-day.test`, role: 'member', sid: 's' } as never);
    await next();
  });
  app.route('/', calendarRoutes);
  const res = await app.request(`/?${new URLSearchParams({ from, to, ...(tz ? { tz } : {}) })}`);
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { events: Array<{ title: string }>; tasks: Array<{ title: string }> };
  return { events: body.events.map((row) => row.title).sort(), tasks: body.tasks.map((row) => row.title) };
}
const INDIA_10 = ['2037-12-09T18:30:00.000Z', '2037-12-10T18:29:59.999Z'] as const;
const LA_10 = ['2037-12-10T08:00:00.000Z', '2037-12-11T07:59:59.999Z'] as const;
const inIndia = { events: ['all day on the 10th', 'early on the 10th in India', 'noon UTC on the 10th'], tasks: ['due 10'] };
const inLa = { events: ['all day on the 10th', 'noon UTC on the 10th', 'the 11th in India, the 10th in LA'], tasks: ['due 10'] };

test('date-only and mixed endpoints keep the requested day in the viewer override', async () => {
  const day = '2037-12-10';
  assert.deepEqual(await calendar(india, day, day, 'America/Los_Angeles'), inLa);
  assert.deepEqual(await calendar(india, LA_10[1], day, 'America/Los_Angeles'), inLa);
  assert.deepEqual(await calendar(unset, day, INDIA_10[0], 'Asia/Kolkata'), inIndia);
});

test('an ICS span overlaps a later query exactly once and ends before its exclusive date', async () => {
  const end = '2027-03-15T00:00:00.000Z';
  for (const [title, start, source, metadata] of [
    ['trip', '2027-03-13', 'ics', { all_day: true, end }],
    ['long trip', '2026-12-10', 'ics', { all_day: true, end: '2027-03-15' }],
    ['single', '2027-03-13', 'ics', { all_day: true, end: '2027-03-14T00:00:00Z' }],
    ['no end', '2027-03-13', 'ics', { all_day: true, end: null }],
    ['bad date', '2027-03-13', 'ics', { all_day: true, end: '2027-04-31T00:00:00.000Z' }],
    ['bad end', '2027-03-13', 'ics', { all_day: true, end: 'unknown' }],
    ['timed', '2027-03-13 16:00', 'ics', { all_day: false, end }],
    ['native', '2027-03-13', 'native', { allDay: true, end }],
  ] as const) {
    await c.query(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
      VALUES($1,$2,$3,$4,'calendar_event',$1,$5,$6,$7)`, [randomUUID(), org, india, source, title, start, metadata]);
  }
  const day = (from: string, to = from) => calendar(india, from, to, 'America/Los_Angeles');
  const all = ['bad date', 'bad end', 'long trip', 'native', 'no end', 'single', 'timed', 'trip'];
  assert.deepEqual((await day('2027-03-13')).events, all);
  assert.deepEqual((await day('2027-03-13', '2027-03-14')).events, all);
  assert.deepEqual((await day('2027-03-14')).events, ['long trip', 'native', 'timed', 'trip']);
  assert.deepEqual((await day('2027-03-15')).events, []);
  assert.deepEqual((await calendar(unset, '2027-03-14', '2027-03-14')).events, []);
  const { result } = await executeToolCall('check_calendar', { date: '2027-03-14' }, org, india);
  assert.deepEqual((result as Array<{ title: string }>).map(row => row.title).sort(), ['long trip', 'native', 'timed', 'trip']);
});

test('an event that began earlier is on each day it lasts into, on the viewer\'s clock', async () => {
  // The clocks change in Los Angeles on 14 March 2038.
  for (const [title, start, end, more] of [
    ['over the clock change', '2038-03-13T18:00:00.000Z', '2038-03-16T17:00:00.000Z', {}],
    ['ends at midnight', '2038-03-14T01:00:00.000Z', '2038-03-14T08:00:00.000Z', {}],
    ['past midnight', '2038-03-14T07:00:00.000Z', '2038-03-14T09:00:00.000Z', {}],
    ['end not a time', '2038-03-13T18:00:00.000Z', 'later', {}],
    ['end before start', '2038-03-13T18:00:00.000Z', '2038-03-12T18:00:00.000Z', {}],
    // Each night from 23:00 to 01:00, twice, and once a month for three days.
    ['nightly', '2038-03-13T07:00:00.000Z', '2038-03-13T09:00:00.000Z', { repeat: { frequency: 'daily', timezone: 'America/Los_Angeles', until: null, count: 2, skipped: [] } }],
    ['monthly fair', '2038-02-14T00:00:00.000Z', '2038-02-17T00:00:00.000Z', { allDay: true, repeat: { frequency: 'monthly', timezone: 'UTC', until: '2038-03-14', count: null, skipped: [] } }],
  ] as const) {
    await c.query(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
      VALUES($1,$2,$3,'native','calendar_event',$1,$4,$5,$6)`, [randomUUID(), org, unset, title, start.replace('Z', ''), { start, end, ...more }]);
  }
  const day = async (date: string) => (await calendar(unset, date, date, 'America/Los_Angeles')).events;
  assert.deepEqual(await day('2038-03-12'), ['nightly']);
  assert.deepEqual(await day('2038-03-13'), ['end before start', 'end not a time', 'ends at midnight', 'nightly', 'nightly', 'over the clock change', 'past midnight']);
  assert.deepEqual(await day('2038-03-14'), ['monthly fair', 'nightly', 'over the clock change', 'past midnight']);
  assert.deepEqual(await day('2038-03-15'), ['monthly fair', 'over the clock change']);
  assert.deepEqual(await day('2038-03-16'), ['monthly fair', 'over the clock change']);
  assert.deepEqual(await day('2038-03-17'), []);
  // The same hours in India: the event past midnight is all on the 14th there.
  assert.deepEqual((await calendar(unset, '2038-03-13', '2038-03-13', 'Asia/Kolkata')).events.includes('past midnight'), false);
});

test('a person in India sees their own 10 December in a Los Angeles workspace', async () => {
  assert.deepEqual(await calendar(india, ...INDIA_10), inIndia);
});

test('a person without a time zone sees the workspace\'s day', async () => {
  assert.deepEqual(await calendar(unset, ...LA_10), inLa);
});

test('the browser\'s time zone comes first, and one that is not a time zone is ignored', async () => {
  assert.deepEqual(await calendar(india, ...LA_10, 'America/Los_Angeles'), inLa);
  assert.deepEqual(await calendar(unset, ...INDIA_10, 'Asia/Kolkata'), inIndia);
  assert.deepEqual(await calendar(india, ...INDIA_10, 'Not/A_Zone'), inIndia);
});

test('Defty reads a day on the calendar as the asker\'s', async () => {
  const day = async (user: string) => {
    const { result } = await executeToolCall('check_calendar', { date: '2037-12-10' }, org, user);
    return (result as Array<{ title: string }>).map((row) => row.title).sort();
  };
  assert.deepEqual(await day(india), inIndia.events);
  assert.deepEqual(await day(unset), inLa.events);
});

test('an event at 23:30 local time stays on its day when the next midnight is skipped', async () => {
  // Africa/Cairo springs forward from 00:00 to 01:00 on 2026-04-24 (22:00Z).
  // 23:30 local on 2026-04-23 (UTC+2) is 21:30Z.
  await c.query(
    `INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
     VALUES($1,$2,$3,'native','calendar_event',$1,'late night in Cairo','2026-04-23 21:30:00','{}'::jsonb)`,
    [randomUUID(), org, india],
  );
  assert.deepEqual((await calendar(india, '2026-04-23', '2026-04-23', 'Africa/Cairo')).events, ['late night in Cairo']);
  assert.deepEqual((await calendar(india, '2026-04-24', '2026-04-24', 'Africa/Cairo')).events, []);
});
