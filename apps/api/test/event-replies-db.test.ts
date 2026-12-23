// People on a Deft event say yes, maybe or no, in the inbox or in the event.
// Who is told, once; who may answer; what the organizer sees; and that an edit
// and answers at the same moment lose nothing.
//
// Run:
//   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/event-replies-db.test.ts
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { calendarRoutes } from '../src/routes/calendar.js';
import { eventRoutes } from '../src/routes/events.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { authMiddleware } from '../src/middleware/auth.js';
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
const at = (hours: number) => new Date(Math.floor(Date.now() / 60_000) * 60_000 + hours * HOUR).toISOString();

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
