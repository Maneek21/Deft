// The meeting link of a Deft event: an https address, or a channel. Which ones
// are stored, that a page that sends none keeps it, and who is told the
// channel's name.
//
// Run:
//   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/event-meeting-link-db.test.ts
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { calendarRoutes } from '../src/routes/calendar.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { eventRoutes } from '../src/routes/events.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { humanCalendarEventUpdate, humanCalendarGet, humanCalendarList, humanEventsQuery, humanFetch, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { humanAttentionDigest } from '../src/lib/mcp-tools/human/domains/triage.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID();
const olivia = randomUUID(), adam = randomUUID(), mia = randomUUID(), gus = randomUUID(), gone = randomUUID();
const people: Array<[string, string, string, boolean]> = [[olivia, 'Olivia', 'owner', true], [adam, 'Adam', 'admin', true], [mia, 'Mia', 'member', true], [gus, 'Gus', 'guest', true], [gone, 'Gone', 'member', false]];
const open = randomUUID(), secret = randomUUID(), archived = randomUUID(), dm = randomUUID(), elsewhere = randomUUID();
const emailOf = (id: string) => `eml-${run}-${id}@test.local`;
const at = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Links', $2), ($3, 'Elsewhere', $4)`, [org, `eml-${run}`, otherOrg, `eml-other-${run}`]);
  for (const [id, name, role, active] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, password_hash, timezone) VALUES ($1, $2, $3, 'human', 'hash', 'UTC')`, [id, emailOf(id), name]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [org, id, role, active]);
  }
  for (const [id, workspace, name, type, isArchived] of [[open, org, 'design', 'public', false], [secret, org, 'merger', 'private', false],
    [archived, org, 'old', 'public', true], [dm, org, 'dm', 'dm', false], [elsewhere, otherOrg, 'theirs', 'public', false]] as const) {
    await c.query(`INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES ($1, $2, $3, $4, $5, $6)`, [id, workspace, name, type, isArchived, olivia]);
    if (id !== elsewhere) await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [id, olivia]);
  }
});

after(async () => {
  for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'events']) await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id = ANY($1::text[])`, [[open, secret, archived, dm]]);
  await c.query(`DELETE FROM spaces WHERE id = ANY($1::text[])`, [[open, secret, archived, dm, elsewhere]]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [people.map(([id]) => id)]);
  await c.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, otherOrg]]);
  await c.end();
});

async function call(viewer: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user', { id: viewer, org_id: org, email: emailOf(viewer), sid: 's', role: people.find(([id]) => id === viewer)![2] } as never);
    await next();
  });
  app.route('/api/events', eventRoutes);
  app.route('/api/calendar', calendarRoutes);
  app.route('/api/dashboard', dashboardRoutes);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const create = (meeting_link: unknown, viewer = olivia) => call(viewer, 'POST', '/api/events', {
  title: 'Sync', start: at(24), end: at(25), meeting_link, metadata: { attendees: [adam, mia, gus, gone].map((id) => ({ email: emailOf(id) })) },
});
const linkOf = async (id: string) => (await c.query(`SELECT metadata FROM events WHERE id = $1`, [id])).rows[0].metadata.hangoutLink;
const edit = (id: string, body: unknown, viewer = olivia) => call(viewer, 'PATCH', `/api/events/${id}`, body);
const read = async (viewer: string, id: string) => (await call(viewer, 'GET', `/api/calendar?from=${at(0)}&to=${at(72)}`)).body.events.find((e: any) => e.id === id);

test('an https address is stored, up to 2,000 characters', async () => {
  const link = 'https://meet.google.com/abc-defg-hij';
  const res = await create({ url: `  ${link} ` });
  assert.equal(res.status, 201);
  assert.equal(await linkOf(res.body.id), link);
  const long = `https://example.test/${'a'.repeat(2000 - 21)}`;
  assert.equal((await create({ url: long })).status, 201);
  for (const url of [`${long}a`, 'http://meet.google.com/a', 'javascript:alert(1)', 'data:text/html,x', 'meet.google.com/a', '', '/chat?space=1', 'https://', 'https://meet.google.com@evil.test/', 'https://a b.test/', 'https://x.test/\nfoo', 7]) {
    const refused = await create({ url });
    assert.deepEqual([refused.status, refused.body.code], [400, 'VALIDATION_ERROR'], String(url).slice(0, 60));
  }
  assert.equal((await create({ url: link, space_id: open })).status, 400);
  assert.equal((await create('https://meet.google.com/abc')).status, 400);
});

test('a page that sends no link keeps it; an empty one takes it off', async () => {
  const id = (await create({ url: 'https://zoom.us/j/1' })).body.id;
  assert.equal((await edit(id, { title: 'Old page', start: at(26), end: at(27), location: 'Room', metadata: { attendees: [] } })).status, 200);
  assert.equal(await linkOf(id), 'https://zoom.us/j/1');
  assert.equal((await edit(id, { meeting_link: { url: 'http://zoom.us/j/1' } })).status, 400);
  assert.equal(await linkOf(id), 'https://zoom.us/j/1');
  assert.equal((await edit(id, { meeting_link: null })).status, 200);
  assert.equal(await linkOf(id), null);
});

test('a link does not hide the event from the people on it, and only its owner changes it', async () => {
  const id = (await create({ url: 'https://teams.microsoft.com/l/1' })).body.id;
  for (const viewer of [adam, mia]) assert.equal((await read(viewer, id)).metadata.hangoutLink, 'https://teams.microsoft.com/l/1');
  for (const viewer of [gus, gone]) assert.equal(await read(viewer, id), undefined);
  for (const viewer of [adam, mia, gus, gone]) assert.equal((await edit(id, { meeting_link: null }, viewer)).status, 404);
});

test('a channel can be the meeting place only for somebody who can open it', async () => {
  for (const space_id of [archived, dm, elsewhere, randomUUID()]) {
    const refused = await create({ space_id });
    assert.deepEqual([refused.status, refused.body.code], [400, 'CHANNEL_NOT_FOUND']);
  }
  for (const viewer of [adam, mia, gus, gone]) assert.equal((await create({ space_id: secret }, viewer)).status, 400);
  assert.equal((await create({ space_id: open }, gus)).status, 400);
  assert.equal((await create({ space_id: open }, mia)).status, 201);
  const id = (await create(undefined)).body.id;
  assert.equal((await edit(id, { meeting_link: { space_id: dm } })).body.code, 'CHANNEL_NOT_FOUND');
  assert.equal((await edit(id, { meeting_link: { space_id: secret } })).status, 200);
});

test('the channel\'s name reaches only somebody who can open it', async () => {
  const id = (await create({ space_id: secret })).body.id;
  assert.deepEqual((await read(olivia, id)).meeting_channel, { id: secret, name: 'merger' });
  for (const viewer of [adam, mia]) {
    const event = await read(viewer, id);
    assert.equal(event.meeting_channel, null);
    assert.doesNotMatch(JSON.stringify(event), /merger/);
  }
  const shared = (await create({ space_id: open })).body.id;
  assert.deepEqual((await read(mia, shared)).meeting_channel, { id: open, name: 'design' });
  // An owner who left the channel can still save the rest of the event.
  await c.query(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [secret, olivia]);
  assert.equal((await edit(id, { title: 'Renamed', meeting_link: { space_id: secret } })).status, 200);
  assert.equal((await read(olivia, id)).meeting_channel, null);
  await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [secret, olivia]);
});

test('an event with a web address, or none, names no channel', async () => {
  for (const link of [{ url: 'https://example.test/chat?space=1' }, undefined]) {
    assert.equal('meeting_channel' in await read(olivia, (await create(link)).body.id), false);
  }
});

test('every answer to somebody who can\'t open the channel leaves its link out', async () => {
  const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const made = await call(olivia, 'POST', '/api/events', { title: 'Closed door', start: soon(0), end: soon(2), meeting_link: { space_id: secret },
    metadata: { attendees: [olivia, adam].map((id) => ({ email: emailOf(id) })) } });
  const id = made.body.id as string;
  const tools = (viewer: string): HumanToolContext => ({ org_id: org, user_id: viewer, role: 'member', scopes: ['read:calendar', 'read:workspace', 'write:calendar'] });
  const said = async (viewer: string): Promise<Record<string, unknown>> => {
    const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0]!.text!);
    const mine = (rows: any[]) => rows.find((row) => row.id === id || row.title === 'Closed door');
    return {
      calendar: await read(viewer, id),
      one: (await call(viewer, 'GET', `/api/calendar/events/${id}`)).body.event,
      home: mine((await call(viewer, 'GET', '/api/dashboard')).body.calendar_events),
      list: mine(parse(await humanCalendarList({}, tools(viewer)))),
      get: parse(await humanCalendarGet({ event_id: id }, tools(viewer))),
      query: mine(parse(await humanEventsQuery({}, tools(viewer)))),
      fetch: parse(await humanFetch({ id: `event:${id}` }, tools(viewer))),
      digest: mine(parse(await humanAttentionDigest({}, tools(viewer))).upcoming_events),
      defty: mine((await executeToolCall('check_calendar', {}, org, viewer)).result as any[]),
    };
  };
  for (const [where, event] of Object.entries(await said(adam)) as Array<[string, any]>) {
    assert.ok(event, where);
    assert.doesNotMatch(JSON.stringify(event), new RegExp(`${secret}|merger`), where);
    assert.equal('hangoutLink' in event.metadata, false, where);
    assert.equal(event.meeting_channel, null, where);
  }
  for (const [where, event] of Object.entries(await said(olivia)) as Array<[string, any]>) {
    assert.deepEqual(event.meeting_channel, { id: secret, name: 'merger' }, where);
    assert.equal(event.metadata.hangoutLink, `/chat?space=${secret}`, where);
  }
  // Its owner, who left the channel, is answered the same way, and the event keeps it.
  await c.query(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [secret, olivia]);
  try {
    const changed = await edit(id, { description: 'Agenda' });
    const updated = JSON.parse((await humanCalendarEventUpdate({ event_id: id, location: 'Room 3' }, tools(olivia))).content[0]!.text!).event;
    for (const event of [changed.body, updated]) {
      assert.deepEqual([event.meeting_channel, 'hangoutLink' in event.metadata], [null, false]);
    }
    assert.equal(await linkOf(id), `/chat?space=${secret}`);
  } finally {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [secret, olivia]);
  }
});
