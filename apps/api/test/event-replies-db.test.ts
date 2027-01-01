// People on a Deft event say yes, maybe or no, in the inbox or in the event.
// Who is told, once; who may answer; what the organizer sees; and that an edit
// and answers at the same moment lose nothing.
//
// Run:
//   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/event-replies-db.test.ts
import { before, beforeEach, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { calendarRoutes } from '../src/routes/calendar.js';
import { eventRoutes } from '../src/routes/events.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { env } from '../src/lib/env.js';
import { sendAttentionDelivery } from '../src/lib/web-push.js';
import { humanCalendarEventCancel, humanCalendarEventUpdate, humanCalendarGet, type HumanToolContext } from '../src/lib/mcp-tools/human.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID();
const olivia = randomUUID(), adam = randomUUID(), mia = randomUUID(), noah = randomUUID(), gus = randomUUID();
const dee = randomUUID(), gone = randomUUID(), else_ = randomUUID(), bot = randomUUID(), quiet = randomUUID();
const people: Array<[string, string, string | null, boolean, 'human' | 'agent']> = [
  [olivia, 'Olivia', 'owner', true, 'human'],
  [adam, 'Adam', 'admin', true, 'human'],
  [mia, 'Mia', 'member', true, 'human'],
  [noah, 'Noah', 'member', true, 'human'],
  [gus, 'Gus', 'guest', true, 'human'],
  [dee, 'Dee', 'member', false, 'human'],
  [gone, 'Gone', null, true, 'human'],
  [else_, 'Elsewhere', null, true, 'human'],
  [bot, 'Helper', 'member', true, 'agent'],
  [quiet, 'Quiet', 'member', true, 'human'],
];
const emailOf = (id: string) => `evr-${run}-${id}@test.local`;
const roleOf = (id: string) => people.find(([p]) => p === id)![2] ?? 'member';
const HOUR = 3600_000;
const currentMinute = () => Math.floor(Date.now() / 60_000) * 60_000;
let testMinute = currentMinute();
const at = (hours: number) => new Date(testMinute + hours * HOUR).toISOString();
beforeEach(() => {
  testMinute = currentMinute();
});

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Replies', $2), ($3, 'Elsewhere', $4)`, [org, `evr-${run}`, otherOrg, `evr-other-${run}`]);
  for (const [id, name, role, active, kind] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash, timezone) VALUES ($1, $2, $3, $4, $5, 'hash', 'Asia/Kolkata')`,
      [id, emailOf(id), name, kind, kind === 'agent']);
    if (role) await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [org, id, role, active]);
  }
  for (const id of [else_, mia]) await c.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'member')`, [otherOrg, id]);
  await c.query(`UPDATE users SET notification_preferences = '{"channels":{"calendar":false}}'::jsonb WHERE id = $1`, [quiet]);
  await c.query(`UPDATE users SET notification_preferences = '{"push":{"enabled":true,"calendar":true}}'::jsonb WHERE id = ANY($1::text[])`, [[adam, noah]]);
});

after(async () => {
  const ids = people.map(([id]) => id);
  for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'native_create_requests', 'events', 'org_members']) {
    await c.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  }
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [ids]);
  await c.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, otherOrg]]);
  await c.end();
});

async function call(viewer: string, method: string, path: string, body?: unknown, orgId = org, headers: Record<string, string> = {}) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user', { id: viewer, org_id: orgId, email: emailOf(viewer), sid: 's', role: roleOf(viewer) } as never);
    await next();
  });
  app.route('/api/events', eventRoutes);
  app.route('/api/calendar', calendarRoutes);
  app.route('/api/attention', attentionRoutes);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

const on = (...ids: string[]) => ({ attendees: ids.map((id) => ({ email: emailOf(id), name: people.find(([p]) => p === id)![1] })) });
async function makeEvent(attendees: string[], options: { start?: number; end?: number; title?: string; organizer?: string } = {}) {
  const res = await call(options.organizer ?? olivia, 'POST', '/api/events', {
    title: options.title ?? 'Planning', start: at(options.start ?? 24), end: at(options.end ?? (options.start ?? 24) + 1), metadata: on(...attendees),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id as string;
}
const reply = (viewer: string, id: string, response: unknown, orgId = org) => call(viewer, 'POST', `/api/events/${id}/reply`, { response }, orgId);
const edit = (id: string, body: unknown, viewer = olivia) => call(viewer, 'PATCH', `/api/events/${id}`, body);
const items = async (viewer: string, event: string) => (await c.query(
  `SELECT * FROM attention_items WHERE org_id = $1 AND user_id = $2 AND source_type = 'calendar' AND source_id = $3`, [org, viewer, event])).rows;
/** The viewer's only notice about the event. */
async function item(viewer: string, event: string) {
  const rows = await items(viewer, event);
  assert.equal(rows.length, 1, `${people.find(([p]) => p === viewer)![1]} has ${rows.length} notices`);
  return rows[0];
}
const told = async (event: string) => {
  const rows = (await c.query(`SELECT user_id FROM attention_items WHERE org_id = $1 AND source_type = 'calendar' AND source_id = $2`, [org, event])).rows;
  return people.filter(([id]) => rows.some((row) => row.user_id === id)).map(([, name]) => name);
};
const stored = async (event: string) => {
  const list = (await c.query(`SELECT metadata FROM events WHERE id = $1`, [event])).rows[0].metadata.attendees as Array<{ email: string; responseStatus?: string }>;
  return Object.fromEntries(list.map((a) => [people.find(([id]) => emailOf(id) === a.email.toLowerCase())?.[1] ?? a.email, a.responseStatus ?? null]));
};
const mcp = (viewer: string): HumanToolContext => ({ org_id: org, user_id: viewer, role: roleOf(viewer) as HumanToolContext['role'], scopes: ['read:calendar', 'write:calendar'] });

test('members and guests put on an event are told once, with its title and time; nobody else is', async () => {
  const id = await makeEvent([olivia, adam, mia, gus, dee, gone, else_, bot, quiet]);
  assert.deepEqual(await told(id), ['Adam', 'Mia', 'Gus']);
  const notice = await item(mia, id);
  assert.equal(notice.title, 'Invitation: Planning');
  assert.equal(notice.lane, 'needs_you');
  assert.match(notice.body, /\d{1,2}:\d{2}/);
  assert.equal(notice.metadata.start, (await c.query(`SELECT metadata FROM events WHERE id = $1`, [id])).rows[0].metadata.start);
  assert.match(notice.link, new RegExp(`^/calendar\\?view=day&date=\\d{4}-\\d{2}-\\d{2}&event=${id}$`));
  // A guest does not see the calendar event, so the notice opens nothing.
  assert.equal((await item(gus, id)).link, null);
  // Saving again, with the same people and time, tells nobody again.
  const [row] = (await c.query(`SELECT metadata FROM events WHERE id = $1`, [id])).rows;
  await edit(id, { title: 'Planning', start: row.metadata.start, end: row.metadata.end, metadata: on(olivia, adam, mia, gus) });
  assert.equal((await item(mia, id)).version, notice.version);
});

test('a repeated create tells people once', async () => {
  const body = { title: 'Twice', start: at(30), end: at(31), metadata: on(mia) };
  const first = await call(olivia, 'POST', '/api/events', body, org, { 'Idempotency-Key': `evr-${run}` });
  const again = await call(olivia, 'POST', '/api/events', body, org, { 'Idempotency-Key': `evr-${run}` });
  assert.equal(first.body.id, again.body.id);
  assert.equal((await item(mia, first.body.id)).version, 1);
});

test('somebody added later is told; the people already on it are not', async () => {
  const id = await makeEvent([mia]);
  const { version } = await item(mia, id);
  await edit(id, { metadata: on(mia, noah) });
  assert.equal((await item(noah, id)).title, 'Invitation: Planning');
  assert.equal((await item(mia, id)).version, version);
});

test('an answer is stored, closes the notice, and can be changed later', async () => {
  const id = await makeEvent([mia, gus]);
  const yes = await reply(mia, id, 'accepted');
  assert.deepEqual([yes.status, yes.body], [200, { response: 'accepted' }]);
  let notice = await item(mia, id);
  assert.equal(notice.state, 'resolved');
  assert.equal(notice.metadata.reply, 'accepted');
  assert.equal((await reply(mia, id, 'tentative')).status, 200);
  assert.equal((await reply(gus, id, 'declined')).status, 200, 'a guest answers too');
  assert.deepEqual(await stored(id), { Mia: 'tentative', Gus: 'declined' });
  notice = await item(mia, id);
  assert.equal(notice.metadata.reply, 'tentative');
  assert.equal(notice.state, 'resolved');
});

test('an answer is one of three words', async () => {
  const id = await makeEvent([mia]);
  for (const response of ['needsAction', 'yes', '', null, 3, { a: 1 }]) {
    const res = await reply(mia, id, response);
    assert.deepEqual([res.status, res.body.code], [400, 'VALIDATION_ERROR']);
  }
  const extra = await call(mia, 'POST', `/api/events/${id}/reply`, { response: 'accepted', user_id: noah });
  assert.equal(extra.status, 400);
  assert.deepEqual(await stored(id), { Mia: null });
});

test('only an active member or guest on the event answers, for themselves', async () => {
  const id = await makeEvent([mia, dee, gone, bot, else_]);
  for (const [viewer, orgId] of [[adam, org], [noah, org], [gus, org], [dee, org], [gone, org], [bot, org], [else_, otherOrg], [mia, otherOrg]] as const) {
    const res = await reply(viewer, id, 'accepted', orgId);
    assert.deepEqual([res.status, res.body.code], [404, 'NOT_FOUND'], people.find(([p]) => p === viewer)![1]);
  }
  const own = await reply(olivia, id, 'accepted');
  assert.deepEqual([own.status, own.body.code], [409, 'ORGANIZER']);
  assert.deepEqual(Object.values(await stored(id)), [null, null, null, null, null]);
});

test('an agent\'s key and no key are refused', async () => {
  const id = await makeEvent([bot]);
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/events', eventRoutes);
  for (const headers of [{}, { authorization: 'Bearer deft_ak_not_a_session' }]) {
    const res = await app.request(`/api/events/${id}/reply`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"response":"accepted"}' });
    assert.equal(res.status, 401);
  }
});

test('the organizer has one notice, kept up to date with every answer', async () => {
  const id = await makeEvent([mia, noah, gus]);
  await reply(mia, id, 'accepted');
  let notice = await item(olivia, id);
  assert.equal(notice.title, 'Replies: Planning');
  assert.equal(notice.lane, 'updates');
  assert.equal(notice.body, 'Going: Mia');
  await reply(noah, id, 'accepted');
  await reply(gus, id, 'declined');
  notice = await item(olivia, id);
  assert.equal(notice.body, 'Going: Mia, Noah. Declined: Gus');
  assert.equal(notice.event_count, 1);
  const { version } = notice;
  await reply(gus, id, 'declined');
  assert.equal((await item(olivia, id)).version, version, 'the same answer again changes nothing');
  await reply(gus, id, 'tentative');
  assert.equal((await item(olivia, id)).body, 'Going: Mia, Noah. Maybe: Gus');
});

test('a new time is told to everybody on the event, and earlier answers stay', async () => {
  const id = await makeEvent([mia, noah, gus]);
  await reply(mia, id, 'accepted');
  await reply(gus, id, 'declined');
  const start = at(48), end = at(49);
  assert.equal((await edit(id, { start, end })).status, 200);
  for (const viewer of [mia, noah, gus]) {
    const notice = await item(viewer, id);
    assert.equal(notice.title, 'New time: Planning');
    assert.equal(notice.state, 'open_unseen');
    assert.equal(notice.metadata.start, start);
  }
  assert.equal((await item(mia, id)).metadata.reply, 'accepted');
  assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: null, Gus: 'declined' });
  // The same answer once more closes it.
  await reply(mia, id, 'accepted');
  assert.equal((await item(mia, id)).state, 'resolved');
});

test('other changes tell nobody, and the notices show the new title', async () => {
  const id = await makeEvent([mia, noah]);
  await reply(mia, id, 'accepted');
  const [before, organizer] = [await item(noah, id), await item(olivia, id)];
  await edit(id, { title: 'Roadmap', description: 'Agenda', location: 'Room 2' });
  const after = await item(noah, id);
  assert.equal(after.title, 'Invitation: Roadmap');
  assert.deepEqual([after.state, after.last_event_at], [before.state, before.last_event_at]);
  assert.equal((await item(mia, id)).state, 'resolved');
  const kept = await item(olivia, id);
  assert.deepEqual([kept.title, kept.state, kept.last_event_at], ['Replies: Roadmap', organizer.state, organizer.last_event_at]);
});

test('events in the past tell nobody and take no answer', async () => {
  const id = await makeEvent([mia], { start: -3 });
  assert.deepEqual(await told(id), []);
  await edit(id, { start: at(-5), end: at(-4), metadata: on(mia, noah) });
  assert.deepEqual(await told(id), []);
  const res = await reply(mia, id, 'accepted');
  assert.deepEqual([res.status, res.body.code], [409, 'EVENT_PAST']);
  await call(olivia, 'DELETE', `/api/events/${id}`);
  assert.deepEqual(await told(id), []);
});

test('a deleted event is told once to those who had not said no', async () => {
  const id = await makeEvent([mia, noah, gus]);
  await reply(mia, id, 'accepted');
  await reply(noah, id, 'declined');
  assert.equal((await call(olivia, 'DELETE', `/api/events/${id}`)).status, 200);
  assert.deepEqual(await told(id), ['Mia', 'Gus']);
  for (const viewer of [mia, gus]) {
    const notice = await item(viewer, id);
    assert.deepEqual([notice.title, notice.lane, notice.state, notice.link], ['Cancelled: Planning', 'updates', 'open_unseen', null]);
  }
  assert.equal((await call(olivia, 'DELETE', `/api/events/${id}`)).status, 404);
  assert.equal((await item(mia, id)).metadata.notice, 'cancelled');
  assert.equal((await reply(mia, id, 'accepted')).status, 404);
});

test('an edit keeps every answer, and somebody taken off loses the event and its notice', async () => {
  const id = await makeEvent([mia, noah]);
  await reply(mia, id, 'accepted');
  await reply(noah, id, 'tentative');
  // The form sends names and addresses only, here with another case.
  await edit(id, { metadata: { attendees: [{ email: emailOf(mia).toUpperCase(), name: 'Mia', responseStatus: 'declined' }] } });
  assert.deepEqual(await stored(id), { Mia: 'accepted' });
  assert.deepEqual(await items(noah, id), []);
  assert.equal((await reply(noah, id, 'accepted')).status, 404);
  assert.equal((await item(olivia, id)).body, 'Going: Mia');
  // Put back, they are asked again.
  await edit(id, { metadata: on(mia, noah) });
  assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: null });
  assert.equal((await item(noah, id)).title, 'Invitation: Planning');
  // Nobody who answered is left: the organizer's notice goes too.
  await edit(id, { metadata: on(noah) });
  assert.deepEqual(await items(olivia, id), []);
});

test('two answers and an edit at the same moment keep all three', async () => {
  for (let round = 0; round < 8; round++) {
    const id = await makeEvent([mia, noah]);
    const done = await Promise.all([
      reply(mia, id, 'accepted'), edit(id, { title: `Round ${round}`, metadata: on(mia, noah) }), reply(noah, id, 'declined'),
    ]);
    assert.deepEqual(done.map((r) => r.status), [200, 200, 200]);
    assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: 'declined' });
    assert.equal((await item(olivia, id)).body, 'Going: Mia. Declined: Noah');
    assert.equal((await item(olivia, id)).title, `Replies: Round ${round}`);
  }
});

test('an answer and a delete at the same moment leave no open question', async () => {
  for (let round = 0; round < 5; round++) {
    const id = await makeEvent([mia]);
    const [answered, deleted] = await Promise.all([reply(mia, id, 'declined'), call(olivia, 'DELETE', `/api/events/${id}`)]);
    assert.equal(deleted.status, 200);
    assert.ok([200, 404].includes(answered.status));
    assert.deepEqual((await items(mia, id)).map((row) => row.metadata.notice), answered.status === 200 ? [] : ['cancelled']);
    assert.deepEqual(await items(olivia, id), []);
  }
});

test('the calendar says who can answer, and the organizer sees each answer', async () => {
  const id = await makeEvent([olivia, mia]);
  await reply(mia, id, 'accepted');
  const read = async (viewer: string) => (await call(viewer, 'GET', `/api/calendar?from=${at(0)}&to=${at(72)}`)).body.events.find((e: any) => e.id === id);
  assert.equal((await read(mia)).viewer_can_reply, true);
  const own = await read(olivia);
  assert.equal(own.viewer_can_reply, false);
  // The organizer on their own list is going.
  assert.deepEqual(own.metadata.attendees.map((a: any) => a.responseStatus), ['accepted', 'accepted']);
  assert.equal(await read(noah), undefined);
  assert.equal(await read(gus), undefined);
});

test('imported events and events made by an app take no answer and tell nobody', async () => {
  const insert = async (source: string, extra: Record<string, unknown>) => {
    const id = randomUUID();
    await c.query(`INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata) VALUES ($1, $2, $3, 'calendar_event', 'Imported', $4::timestamptz AT TIME ZONE 'UTC', $5, $6)`,
      [id, org, source, at(24), olivia, JSON.stringify({ start: at(24), end: at(25), attendees: [{ email: emailOf(mia) }], ...extra })]);
    return id;
  };
  for (const id of [await insert('ics', {}), await insert('google_calendar', {}), await insert('native', { app_integration_invitation: {} }), await insert('native', { email_invitation: {} })]) {
    assert.equal((await reply(mia, id, 'accepted')).status, 404);
  }
  assert.equal((await reply(mia, await insert('native', { status: 'canceled' }), 'accepted')).status, 404);
  const invitation = await insert('native', { email_invitation_response: 'accepted' });
  await edit(invitation, { start: at(50), end: at(51), metadata: on(mia, noah) });
  assert.deepEqual(await told(invitation), []);
  // Made by an app: on the calendar of the people on it, with no question.
  const made = await insert('native', {});
  await c.query(`INSERT INTO native_create_requests (id, org_id, user_id, operation, request_hash, resource_id) VALUES ($1, $2, $3, 'app-native:calendar.events.create.v1', 'h', $4)`, [randomUUID(), org, olivia, made]);
  const refused = await reply(mia, made, 'accepted');
  assert.deepEqual([refused.status, refused.body.code], [409, 'CANNOT_REPLY']);
  await edit(made, { start: at(26), end: at(27) });
  assert.deepEqual(await told(made), []);
  const listed = (await call(mia, 'GET', `/api/calendar?from=${at(0)}&to=${at(72)}`)).body.events.find((e: any) => e.id === made);
  assert.equal(listed.viewer_can_reply, false);
});

test('an event older than this, with no answers stored, can be answered', async () => {
  const id = await makeEvent([mia]);
  await c.query(`DELETE FROM attention_items WHERE source_id = $1`, [id]);
  await edit(id, { title: 'Still old' });
  assert.deepEqual(await told(id), []);
  assert.equal((await reply(mia, id, 'accepted')).status, 200);
  assert.deepEqual(await told(id), ['Olivia']);
});

test('people outside the workspace stay on the list as they are', async () => {
  const id = await makeEvent([mia]);
  const outside = `outside-${run}@example.test`;
  await edit(id, { metadata: { attendees: [{ email: emailOf(mia), name: 'Mia' }, { email: outside, name: 'Out' }] } });
  assert.deepEqual(await stored(id), { Mia: null, [outside]: null });
  assert.deepEqual(await told(id), ['Mia']);
});

test('a guest who makes an event only tells people they share a room with', async () => {
  const id = await makeEvent([mia, noah], { organizer: gus });
  assert.deepEqual(await told(id), []);
  const room = randomUUID();
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`, [room, org, `evr-${run}`, olivia]);
  for (const id of [gus, mia]) await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, id]);
  try {
    assert.deepEqual(await told(await makeEvent([mia, noah], { organizer: gus })), ['Mia']);
  } finally {
    await c.query(`DELETE FROM space_members WHERE space_id = $1`, [room]);
    await c.query(`DELETE FROM spaces WHERE id = $1`, [room]);
  }
});

test('a change made through the person\'s connected assistant keeps answers and tells people the same way', async () => {
  const id = await makeEvent([mia, noah]);
  const [answered, changed] = await Promise.all([reply(mia, id, 'accepted'), humanCalendarEventUpdate({ event_id: id, title: 'Moved', start: at(60), end: at(61) }, mcp(olivia))]);
  assert.equal(answered.status, 200);
  assert.notEqual(changed.isError, true);
  assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: null });
  assert.equal((await item(noah, id)).title, 'New time: Moved');
  assert.equal((await humanCalendarEventUpdate({ event_id: id, title: 'No' }, mcp(mia))).isError, true);
  assert.equal((await humanCalendarGet({ event_id: id }, mcp(gus))).isError, true);
  await humanCalendarEventCancel({ event_id: id }, mcp(olivia));
  assert.equal((await item(noah, id)).title, 'Cancelled: Moved');
});

test('the inbox gives each person their own notices only', async () => {
  const id = await makeEvent([mia]);
  const list = async (viewer: string, orgId = org) => ((await call(viewer, 'GET', '/api/attention?state=open&limit=100', undefined, orgId)).body.items as any[]).filter((i) => i.source_id === id).map((i) => i.kind);
  assert.deepEqual(await list(mia), ['event_invite']);
  assert.deepEqual(await list(mia, otherOrg), []);
  assert.deepEqual(await list(noah), []);
  await reply(mia, id, 'accepted');
  assert.deepEqual(await list(mia), []);
  assert.deepEqual(await list(olivia), ['event_replies']);
});

/** A room both are in, for as long as `work` runs. */
async function sharingARoom<T>(members: string[], type: 'public' | 'private', work: (room: string) => Promise<T>): Promise<T> {
  const room = randomUUID();
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)`, [room, org, `evr-room-${room.slice(0, 6)}`, type, olivia]);
  for (const id of members) await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, id]);
  try {
    return await work(room);
  } finally {
    await c.query(`DELETE FROM space_members WHERE space_id = $1`, [room]);
    await c.query(`DELETE FROM spaces WHERE id = $1`, [room]);
  }
}

/** How often the event is in the viewer's inbox and in its counts, and whether a waiting browser alert about it would leave. */
async function reach(viewer: string, id: string) {
  const [{ id: itemId, version }] = await items(viewer, id);
  const before = Object.assign({}, { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, VAPID_SUBJECT: env.VAPID_SUBJECT });
  // Set, so that a delivery is worked on; there is no device, so nothing is ever sent.
  Object.assign(env, { VAPID_PUBLIC_KEY: 'x', VAPID_PRIVATE_KEY: 'x', VAPID_SUBJECT: 'mailto:x@example.test' });
  const delivery = randomUUID();
  try {
    await c.query(`UPDATE attention_items SET state = 'open_unseen' WHERE id = $1`, [itemId]);
    await c.query(`INSERT INTO attention_deliveries (id, org_id, attention_item_id, user_id, channel, status, delivery_version, next_attempt_at) VALUES ($1, $2, $3, $4, 'web_push', 'queued', $5, now())`, [delivery, org, itemId, viewer, version]);
    const counts = (await call(viewer, 'GET', '/api/attention?count_only=1')).body.counts;
    const push = await sendAttentionDelivery(delivery) as { reason?: string };
    await c.query(`UPDATE attention_items SET state = 'open_unseen', version = $2 WHERE id = $1`, [itemId, version]);
    const listed = ((await call(viewer, 'GET', '/api/attention?state=open&limit=100')).body.items as any[]).some((one) => one.source_id === id);
    return { listed, counted: counts.needs_you.count + counts.updates.count, push: push.reason };
  } finally {
    Object.assign(env, before);
    await c.query(`DELETE FROM attention_deliveries WHERE id = $1`, [delivery]);
  }
}

test('a notice about an event is read, counted and sent only while its reader is active here and still on the event', async () => {
  await c.query(`DELETE FROM attention_items WHERE org_id = $1`, [org]);
  const id = await makeEvent([noah]);
  assert.deepEqual(await reach(noah, id), { listed: true, counted: 1, push: 'no_devices' });
  const hidden = { listed: false, counted: 0, push: 'source_access_revoked' };
  await c.query(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [org, noah]);
  try {
    assert.deepEqual(await reach(noah, id), hidden, 'no longer in the workspace');
  } finally {
    await c.query(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [org, noah]);
  }
  await c.query(`UPDATE users SET email = $2 WHERE id = $1`, [noah, `moved-${emailOf(noah)}`]);
  try {
    assert.deepEqual(await reach(noah, id), hidden, 'the address on the event is no longer theirs');
  } finally {
    await c.query(`UPDATE users SET email = $2 WHERE id = $1`, [noah, emailOf(noah)]);
  }
  assert.equal((await reach(noah, id)).listed, true);
  // Without its event an invitation goes; a cancellation stays.
  await call(olivia, 'DELETE', `/api/events/${id}`);
  assert.deepEqual(await reach(noah, id), { listed: true, counted: 1, push: 'no_devices' });
  await c.query(`UPDATE attention_items SET metadata = metadata || '{"notice":"invite"}' WHERE source_id = $1`, [id]);
  assert.deepEqual(await reach(noah, id), hidden);
});

test('the answers are read only by who organizes the event now', async () => {
  await c.query(`DELETE FROM attention_items WHERE org_id = $1`, [org]);
  const id = await makeEvent([mia], { organizer: adam });
  await reply(mia, id, 'accepted');
  assert.equal((await reach(adam, id)).listed, true);
  await c.query(`UPDATE events SET user_id = $2 WHERE id = $1`, [id, olivia]);
  assert.deepEqual(await reach(adam, id), { listed: false, counted: 0, push: 'source_access_revoked' });
});

test('an event a guest organizes is on the calendar of those who share a room with them, who also answer it', async () => {
  const id = await makeEvent([mia, noah], { organizer: gus });
  const canReply = async (viewer: string) => (await call(viewer, 'GET', `/api/calendar?from=${at(0)}&to=${at(72)}`)).body.events.find((e: any) => e.id === id)?.viewer_can_reply;
  assert.equal(await canReply(mia), undefined, 'not on the calendar');
  assert.equal((await call(mia, 'GET', `/api/calendar/events/${id}`)).status, 404);
  const refused = await reply(mia, id, 'accepted');
  const stranger = await reply(adam, id, 'accepted');
  assert.deepEqual([refused.status, refused.body], [stranger.status, stranger.body]);
  assert.equal(refused.status, 404);
  assert.deepEqual(await stored(id), { Mia: null, Noah: null });
  assert.deepEqual(await items(gus, id), []);
  await sharingARoom([gus, mia], 'private', async () => {
    assert.equal(await canReply(mia), true);
    assert.equal(await canReply(noah), undefined);
    assert.equal((await reply(mia, id, 'accepted')).status, 200);
    assert.equal((await reply(noah, id, 'accepted')).status, 404);
  });
  assert.equal(await canReply(mia), false, 'still on the calendar, without buttons');
  assert.equal(await canReply(noah), undefined);
  // Who organizes it reads and changes it as before.
  assert.equal((await call(gus, 'GET', `/api/calendar/events/${id}`)).status, 200);
  assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: null });
  assert.equal((await edit(id, { title: 'Planning again' }, gus)).status, 200);
});

test('without a shared room the event stays with who was invited or said yes or maybe, and goes from who declined', async () => {
  const listed = async (viewer: string, id: string) => {
    const inList = (await call(viewer, 'GET', `/api/calendar?from=${at(-72)}&to=${at(72)}`)).body.events.some((e: any) => e.id === id);
    assert.equal((await call(viewer, 'GET', `/api/calendar/events/${id}`)).status, inList ? 200 : 404);
    return inList;
  };
  let id = '', past = '';
  await sharingARoom([gus, adam, mia, noah, quiet], 'private', async () => {
    id = await makeEvent([adam, mia, noah, quiet], { organizer: gus });
    past = await makeEvent([mia], { organizer: gus, start: 1 });
    await reply(adam, id, 'tentative');
    await reply(noah, id, 'declined');
    for (const viewer of [adam, mia, noah, quiet]) assert.equal(await listed(viewer, id), true);
  });
  await c.query(`UPDATE events SET timestamp = timestamp - interval '2 days', metadata = metadata || jsonb_build_object('start', $2::text, 'end', $3::text) WHERE id = $1`, [past, at(-47), at(-46)]);
  assert.deepEqual([await listed(adam, id), await listed(mia, id), await listed(noah, id)], [true, true, false], 'maybe, invited, declined');
  assert.equal(await listed(quiet, id), false, 'neither invited nor answered');
  // Without an invitation of theirs, a yes or a maybe keeps the event by itself.
  assert.deepEqual(await items(quiet, id), []);
  for (const [answer, stays] of [['accepted', true], ['tentative', true], ['declined', false]] as const) {
    await sharingARoom([gus, quiet], 'private', async () => assert.equal((await reply(quiet, id, answer)).status, 200));
    assert.equal(await listed(quiet, id), stays, answer);
  }
  assert.equal(await listed(mia, past), true, 'a meeting that is over stays');
  // Taken off the event, it is on their calendar no more.
  await edit(id, { metadata: on(mia) }, gus);
  assert.deepEqual([await listed(adam, id), await listed(mia, id)], [false, true]);
  // An event of a member is on the calendar of everybody on it.
  assert.equal(await listed(mia, await makeEvent([mia], { organizer: olivia })), true);
});

test('people who were never told get an invitation when a past event moves ahead', async () => {
  const id = await makeEvent([mia, noah], { start: -3 });
  assert.deepEqual(await told(id), []);
  await edit(id, { start: at(30), end: at(31) });
  assert.equal((await item(mia, id)).title, 'Invitation: Planning');
  assert.equal((await item(noah, id)).metadata.notice, 'invite');
  await edit(id, { start: at(32), end: at(33) });
  assert.equal((await item(mia, id)).title, 'New time: Planning');
  // An answer given in the calendar says that they knew.
  const known = await makeEvent([mia]);
  await reply(mia, known, 'accepted');
  await c.query(`DELETE FROM attention_items WHERE source_id = $1`, [known]);
  await edit(known, { start: at(30), end: at(31) });
  assert.equal((await item(mia, known)).title, 'New time: Planning');
});

test('the same address twice on one event is one person', async () => {
  const twice = (id: string) => [{ email: emailOf(id), name: 'Mia' }, { email: emailOf(id).toUpperCase(), name: 'Mia again' }];
  const made = await call(olivia, 'POST', '/api/events', { title: 'Twice', start: at(24), end: at(25), metadata: { attendees: twice(mia) } });
  assert.deepEqual(made.body.metadata.attendees, [{ email: emailOf(mia), displayName: 'Mia' }]);
  const id = await makeEvent([noah]);
  const changed = await edit(id, { metadata: { attendees: twice(mia) } });
  assert.equal(changed.body.metadata.attendees.length, 1);
  // One stored twice before is named once.
  await c.query(`UPDATE events SET metadata = jsonb_set(metadata, '{attendees}', $2::jsonb) WHERE id = $1`, [id, JSON.stringify(twice(mia).map(({ name, email }) => ({ displayName: name, email })))]);
  await reply(mia, id, 'accepted');
  assert.equal((await item(olivia, id)).body, 'Going: Mia');
});

test('one event is read by its id, by the people who see it on the calendar', async () => {
  const id = await makeEvent([olivia, mia, gus], { start: 24 * 60 });
  const one = (viewer: string, orgId = org) => call(viewer, 'GET', `/api/calendar/events/${id}`, undefined, orgId);
  const mine = await one(mia);
  assert.equal(mine.status, 200);
  const day = (await call(mia, 'GET', `/api/calendar?from=${at(24 * 60)}&to=${at(24 * 60 + 1)}`)).body.events.find((e: any) => e.id === id);
  assert.deepEqual(mine.body.event, day);
  assert.equal(mine.body.event.viewer_can_reply, true);
  assert.equal((await one(olivia)).body.event.viewer_is_owner, true);
  for (const [viewer, orgId] of [[noah, org], [gus, org], [dee, org], [else_, otherOrg], [mia, otherOrg]] as const) {
    const refused = await one(viewer, orgId);
    assert.deepEqual([refused.status, refused.body.code], [404, 'NOT_FOUND'], people.find(([p]) => p === viewer)![1]);
  }
});

test('a guest\'s own notice has the way into the meeting, read at that moment', async () => {
  const url = 'https://meet.google.com/abc-defg-hij';
  const meetingOf = async (viewer: string, id: string) => {
    const [stored] = await items(viewer, id);
    assert.doesNotMatch(JSON.stringify(stored), /meet\.google|\/chat\?space/, 'the notice itself does not hold it');
    const listed = ((await call(viewer, 'GET', '/api/attention?state=all&limit=100')).body.items as any[]).find((one) => one.source_id === id);
    const single = await call(viewer, 'GET', `/api/attention/${stored.id}`);
    assert.deepEqual(single.body?.item?.meeting, listed?.meeting);
    return listed?.meeting;
  };
  const id = await makeEvent([mia, gus]);
  assert.equal(await meetingOf(gus, id), undefined);
  await edit(id, { meeting_link: { url } });
  assert.deepEqual(await meetingOf(gus, id), { url });
  assert.equal(await meetingOf(mia, id), undefined, 'a member opens it from the calendar');
  await reply(gus, id, 'accepted');
  assert.deepEqual(await meetingOf(gus, id), { url }, 'also after the answer');
  await sharingARoom([olivia], 'private', async (room) => {
    await edit(id, { meeting_link: { space_id: room } });
    assert.equal(await meetingOf(gus, id), undefined, 'a channel the guest is not in');
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, gus]);
    assert.deepEqual(await meetingOf(gus, id), { channel: { id: room, name: `evr-room-${room.slice(0, 6)}` } });
  });
  await sharingARoom([olivia], 'public', async (room) => {
    await edit(id, { meeting_link: { space_id: room } });
    assert.equal(await meetingOf(gus, id), undefined, 'a public channel the guest is not in');
  });
  await edit(id, { meeting_link: { url } });
  await c.query(`UPDATE events SET metadata = metadata || jsonb_build_object('start', $2::text, 'end', $3::text) WHERE id = $1`, [id, at(-2), at(-1)]);
  assert.equal(await meetingOf(gus, id), undefined, 'over');
  await c.query(`UPDATE events SET metadata = metadata || jsonb_build_object('start', $2::text, 'end', $3::text, 'hangoutLink', 'javascript:alert(1)') WHERE id = $1`, [id, at(2), at(3)]);
  assert.equal(await meetingOf(gus, id), undefined, 'not a web address');
  await edit(id, { meeting_link: { url } });
  await call(olivia, 'DELETE', `/api/events/${id}`);
  assert.equal(await meetingOf(gus, id), undefined, 'cancelled');
});

// ─── Events that repeat, and reminders ────────────────────────────────────

const weekly = { frequency: 'weekly', timezone: 'UTC' };

/** A repeating event of Olivia's whose first date was `weeksAgo` weeks ago, at its next date's time tomorrow. */
async function makeSeries(attendees: string[], repeat: Record<string, unknown> = {}, weeksAgo = 0) {
  const res = await call(olivia, 'POST', '/api/events', {
    title: 'Weekly', start: at(24 - weeksAgo * 7 * 24), end: at(25 - weeksAgo * 7 * 24), metadata: on(...attendees), repeat: { ...weekly, ...repeat },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id as string;
}
const dayOf = (hours: number) => at(hours).slice(0, 10);
const listed = async (viewer: string, id: string, hours = 24 * 10) => ((await call(viewer, 'GET', `/api/calendar?from=${encodeURIComponent(at(-24 * 30))}&to=${encodeURIComponent(at(hours))}&tz=UTC`)).body.events as any[]).filter((event) => event.id === id);

test('an event that repeats is answered once, for all its dates, until the last is over', async () => {
  const id = await makeSeries([mia, noah], {}, 3);
  const notice = await item(mia, id);
  // Its first date is over; the notice shows the next one and says how it repeats.
  assert.equal(notice.metadata.start, at(24));
  assert.deepEqual([notice.metadata.repeats, notice.metadata.over_at], ['weekly', null]);
  assert.match(notice.body, /, repeats weekly$/);
  assert.match(notice.link, new RegExp(`&event=${id}$`));
  const dates = await listed(mia, id);
  assert.equal(dates.length, 5);
  assert.deepEqual(new Set(dates.map((date) => date.viewer_can_reply)), new Set([true]));
  assert.equal((await reply(mia, id, 'accepted')).status, 200);
  for (const date of await listed(mia, id)) {
    assert.equal(date.metadata.attendees.find((one: any) => one.email === emailOf(mia)).responseStatus, 'accepted');
  }
  const one = await call(mia, 'GET', `/api/calendar/events/${id}`);
  assert.deepEqual([one.status, one.body.event.timestamp, one.body.event.event_date, one.body.event.viewer_can_reply], [200, at(24), dayOf(24), true]);
  // The answers of one with an end are over with its last date.
  const over = await makeSeries([mia], { count: 2 }, 3);
  assert.deepEqual([await told(over), (await reply(mia, over, 'accepted')).body.code], [[], 'EVENT_PAST']);
  const going = await makeSeries([mia], { count: 4 }, 3);
  assert.equal((await item(mia, going)).metadata.over_at, at(25));
  assert.equal((await reply(mia, going, 'declined')).status, 200);
  assert.deepEqual((await listed(mia, going)).map((date) => date.viewer_can_reply), [true, true, true, true]);
});

test('an edit of all dates keeps the answers and tells a new time; one deleted date changes neither answers nor who is asked', async () => {
  const id = await makeSeries([mia, noah]);
  assert.equal((await reply(mia, id, 'accepted')).status, 200);
  const [mias, noahs] = [await item(mia, id), await item(noah, id)];
  // A page from before events could repeat moves nothing and loses nothing.
  const older = await edit(id, { start: at(26), end: at(27), metadata: on(mia, noah) });
  assert.deepEqual([older.status, older.body.code], [409, 'REPEATING_EVENT']);
  assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: null });
  assert.equal((await item(noah, id)).version, noahs.version);

  // Only this date: the notices show the next one, and nobody is asked again.
  assert.equal((await call(olivia, 'DELETE', `/api/events/${id}?date=${dayOf(24)}`)).status, 200);
  assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: null });
  const [mia1, noah1] = [await item(mia, id), await item(noah, id)];
  assert.deepEqual([mia1.state, noah1.state, noah1.metadata.notice, noah1.metadata.start], [mias.state, noahs.state, 'invite', at(24 * 8)]);
  assert.equal((await listed(mia, id)).length, 1);

  const moved = await edit(id, { start: at(26), end: at(27), all_dates: true });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: null });
  assert.deepEqual([(await item(mia, id)).metadata.notice, (await item(mia, id)).metadata.reply], ['new_time', 'accepted']);
  // Another rhythm is another time too.
  assert.equal((await edit(id, { repeat: { frequency: 'daily' }, all_dates: true })).status, 200);
  assert.equal((await item(noah, id)).metadata.repeats, 'daily');
  assert.deepEqual(await stored(id), { Mia: 'accepted', Noah: null });

  assert.equal((await call(olivia, 'DELETE', `/api/events/${id}`)).body.code, 'REPEATING_EVENT');
  assert.equal((await call(olivia, 'DELETE', `/api/events/${id}?all_dates=true`)).status, 200);
  assert.deepEqual([(await item(mia, id)).metadata.notice, (await item(noah, id)).metadata.notice], ['cancelled', 'cancelled']);
});

test('the last date deleted cancels the event for the people on it', async () => {
  const id = await makeSeries([mia], { count: 1 });
  assert.equal((await call(olivia, 'DELETE', `/api/events/${id}?date=${dayOf(24)}`)).status, 200);
  assert.equal((await item(mia, id)).metadata.notice, 'cancelled');
});

test('a reminder on an event is only for people who still see it, whatever they answered', async () => {
  const id = await makeSeries([mia, noah]);
  for (const viewer of [olivia, mia, noah]) assert.equal((await call(viewer, 'PUT', `/api/events/${id}/reminder`, { minutes_before: 10 })).status, 200);
  assert.equal((await reply(mia, id, 'declined')).status, 200);
  const reminded = async () => (await c.query('SELECT user_id FROM event_reminders WHERE event_id = $1 AND remind_at IS NOT NULL', [id])).rows
    .map((row) => people.find(([p]) => p === row.user_id)![1]).sort();
  assert.deepEqual(await reminded(), ['Mia', 'Noah', 'Olivia']);
  assert.equal((await edit(id, { metadata: on(mia) })).status, 200);
  assert.deepEqual(await reminded(), ['Mia', 'Olivia']);
  assert.deepEqual(await stored(id), { Mia: 'declined' });
});

test('the channel an event that repeats meets in shows on every date, only to people who can open it', async () => {
  const room = randomUUID();
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'standup', 'private', $3)`, [room, org, olivia]);
  for (const user of [olivia, mia]) await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  try {
    const id = await makeSeries([mia, noah]);
    assert.equal((await edit(id, { meeting_link: { space_id: room } })).status, 200);
    for (const date of await listed(mia, id)) assert.equal(date.meeting_channel.name, 'standup');
    for (const date of await listed(noah, id)) assert.deepEqual([date.meeting_channel, date.metadata.hangoutLink], [null, undefined]);
    // A change without the link leaves it as it is.
    assert.equal((await edit(id, { start: at(26), end: at(27), all_dates: true })).status, 200);
    assert.equal((await listed(mia, id))[0].meeting_channel.name, 'standup');
  } finally {
    await c.query('DELETE FROM space_members WHERE space_id = $1', [room]);
    await c.query('DELETE FROM spaces WHERE id = $1', [room]);
  }
});
