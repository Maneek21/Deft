// A meeting prep is written from messages and tasks. Its text, in the brief and
// in the copy in its notice, is given while its reader can read every one of
// them, on every way that hands it out; the stored rows stay as they are.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, mock, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

let duringSynthesis: (() => Promise<void>) | null = null;
const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig,
  // No model configured: the prep is made of its sources, without a model call.
  resolveReasonProvider: async () => {
    await duringSynthesis?.();
    return { provider: 'anthropic', model: 'test-model', apiKey: '' };
  },
} });
// What happens around the making of a notice.
let beforeNotice: (() => Promise<void>) | null = null;
let afterNotice: (() => Promise<void>) | null = null;
const actualPolicy = await import('../src/lib/notification-policy.js');
mock.module(new URL('../src/lib/notification-policy.ts', import.meta.url).href, { namedExports: {
  ...actualPolicy,
  createNotificationIfAllowed: async (...args: Parameters<typeof actualPolicy.createNotificationIfAllowed>) => {
    await beforeNotice?.();
    const notice = await actualPolicy.createNotificationIfAllowed(...args);
    await afterNotice?.();
    return notice;
  },
} });
const { closeDb, db } = await import('../src/lib/db.js');
const { generateMeetingPrep } = await import('../src/lib/meeting-prep-automation.js');
const { MEETING_PREP_UNAVAILABLE, readablePrepSources, withoutUnreadablePreps } = await import('../src/lib/meeting-prep-access.js');
const { syncNotificationToAttention } = await import('../src/lib/attention.js');
const { emitVisibleNotifications } = await import('../src/lib/notification-delivery.js');
const { getIO, setupSocket } = await import('../src/socket.js');
const triage = await import('../src/lib/mcp-tools/human/domains/triage.js');
const routes = new Hono();
routes.route('/api/calendar', (await import('../src/routes/calendar.js')).calendarRoutes);
routes.route('/api/notifications', (await import('../src/routes/notifications.js')).notificationRoutes);
routes.route('/api/inbox', (await import('../src/routes/inbox.js')).inboxRoutes);
routes.route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes);

// What is sent live, by its person.
const emitted: Array<{ userId: string; event: string; data: any }> = [];
setupSocket(createServer());
mock.method(getIO()!, 'to', (room: string) => ({
  emit: (event: string, data: unknown) => { emitted.push({ userId: room.split(':').at(-1)!, event, data }); },
}));

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID();
const ana = randomUUID();
const roles = ['member', 'guest'] as const;
type Role = typeof roles[number];
let client: pg.Client;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [org, 'Prep sources']);
  await person(ana, 'Ana', 'owner');
});

after(async () => {
  if (!skip) {
    for (const table of ['attention_events', 'attention_items', 'notifications', 'meeting_briefs', 'automation_runs', 'events', 'tasks', 'messages']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id=$1)', [org]);
    await q('DELETE FROM projects WHERE org_id=$1', [org]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
    await q('DELETE FROM spaces WHERE org_id=$1', [org]);
    const { rows } = await q('DELETE FROM org_members WHERE org_id=$1 RETURNING user_id', [org]);
    await q('DELETE FROM users WHERE id=ANY($1)', [rows.map((row) => row.user_id)]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await client.end();
  }
  await closeDb();
});

async function person(id: string, name: string, role: string) {
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@prep.test',$2,'human',false)", [id, name]);
  await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), org, id, role]);
}

type Meeting = Awaited<ReturnType<typeof meetingOf>>;
let made = 0;

/** A person with a meeting with Ana in 20 minutes, a room and a project they share with her, and what she wrote there. */
async function meetingOf(role: Role, type = 'private') {
  const [reader, room, base, project, message, task, event] = Array.from({ length: 7 }, () => randomUUID()) as [string, string, string, string, string, string, string];
  const [said, titled] = [`greenhouse-${message.slice(0, 8)}`, `Repaint-${task.slice(0, 8)}`];
  await person(reader, 'Ben', role);
  for (const [space, name, kind] of [[room, 'Garden', type], [base, 'Base', 'private']]) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [space, org, name, kind, ana]);
    for (const user of [reader, ana]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, user]);
  }
  await q('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)', [project, org, 'Shed', `P${made += 1}`]);
  await q('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)', [randomUUID(), project, base]);
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [message, org, room, ana, `Order the ${said}.`]);
  await q("INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by) VALUES($1,$2,$3,1,$4,'todo',$5,$5)", [task, org, project, titled, ana]);
  await q(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
    VALUES($1,$2,$3,'ics','calendar_event',$1,'Weekly',$4,$5::jsonb)`,
  [event, org, reader, new Date(Date.now() + 20 * 60_000).toISOString().replace('Z', ''), JSON.stringify({ attendees: [{ email: `${ana}@prep.test` }] })]);
  return { role, reader, room, base, project, message, task, event, said, titled };
}

const mine = (m: Meeting) => emitted.filter(({ userId }) => userId === m.reader);
const names = (m: Meeting, value: unknown) => [m.said, m.titled].filter((word) => JSON.stringify(value).includes(word));

/** Every way the prep's text is handed out: the rows about it, by name. */
async function read(m: Meeting): Promise<Record<string, any[]>> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: m.reader, org_id: org, email: `${m.reader}@prep.test`, role: m.role } as any);
    await next();
  });
  app.route('/', routes);
  const call = async (path: string, method = 'GET') => {
    const res = await app.request(path, { method });
    assert.equal(res.status, 200, path);
    return await res.json() as any;
  };
  const ctx = { org_id: org, user_id: m.reader, role: m.role, scopes: ['read:workspace', 'write:workspace'] } as any;
  const tool = async (result: Promise<any>) => {
    const { isError, content } = await result;
    assert.ok(!isError, content[0].text);
    return JSON.parse(content[0].text);
  };
  const [notice] = (await q('SELECT id FROM notifications WHERE user_id=$1', [m.reader])).rows;
  const [item] = (await q('SELECT id FROM attention_items WHERE user_id=$1', [m.reader])).rows;
  const list = await call('/api/notifications');
  const inbox = await call('/api/inbox?include_read=1&kind=system');
  const attention = await call('/api/attention?state=open_unseen,open_seen');
  emitted.length = 0;
  if (notice) await emitVisibleNotifications([{ id: notice.id, org_id: org, user_id: m.reader }]);
  return {
    briefs: (await call(`/api/calendar/briefs?event_ids=${m.event}`)).briefs,
    notifications: list.notifications,
    inbox: inbox.items,
    attention: attention.items,
    'the live notice': mine(m).map(({ data }) => data),
    'the inbox of a connected assistant': await tool(triage.humanInboxList({ unread_only: false }, ctx)),
    'the attention list of a connected assistant': (await tool(triage.humanAttentionList({}, ctx))).items,
    ...(notice ? { 'one notice': [await tool(triage.humanInboxGet({ notification_id: notice.id }, ctx))] } : {}),
    ...(item ? {
      'one attention item': [(await call(`/api/attention/${item.id}`)).item],
      'one attention item of a connected assistant': [await tool(triage.humanAttentionGet({ attention_id: item.id }, ctx))],
    } : {}),
    counts: [list.unread_count, inbox.unread_count, attention.counts],
  };
}

const ways = 10;
const isRows = ([way]: [string, any[]]) => way !== 'counts';

/** The text is on every way. */
function shown(m: Meeting, seen: Record<string, any[]>) {
  const rows = Object.entries(seen).filter(isRows);
  assert.equal(rows.length, ways);
  for (const [way, found] of rows) {
    assert.equal(found.length, 1, way);
    assert.deepEqual(names(m, found), [m.said, m.titled], way);
  }
}

/** A row whose text is held back: without it, and without the list of its sources. */
function withoutText(row: any) {
  const held = { ...row, body: MEETING_PREP_UNAVAILABLE };
  if (row.metadata) {
    held.metadata = { ...row.metadata };
    delete held.metadata.prep_sources;
  }
  return held;
}

/** The text is on no notice: each says so under the title it had, and names no sources. */
function heldBack(m: Meeting, seen: Record<string, any[]>, before?: Record<string, any[]>) {
  const { briefs: _briefs, counts, ...notices } = seen;
  assert.equal(Object.keys(notices).length, ways - 1);
  for (const [way, found] of Object.entries(notices)) {
    assert.deepEqual(names(m, found), [], way);
    assert.deepEqual(found.map((row) => [row.title, row.body]), [['Meeting prep: Weekly', MEETING_PREP_UNAVAILABLE]], way);
    assert.doesNotMatch(JSON.stringify(found), /prep_sources/, way);
    if (before) assert.deepEqual(found, before[way]!.map(withoutText), `${way}: nothing else changed`);
  }
  if (before) assert.deepEqual(counts, before.counts, 'the counts are the same');
}

/** The text is on none: the brief is not listed either. */
function hidden(m: Meeting, seen: Record<string, any[]>, before?: Record<string, any[]>) {
  assert.deepEqual(seen.briefs, []);
  heldBack(m, seen, before);
}

type Change = { hide: (m: Meeting) => Promise<unknown>; show?: (m: Meeting) => Promise<unknown>; only?: Role };
const changes: Record<string, Change> = {
  'a room is not visible to the reader': {
    hide: (m) => q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [m.room, m.reader]),
    show: (m) => q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), m.room, m.reader]),
  },
  'a message is deleted': { hide: (m) => q('UPDATE messages SET is_deleted=true WHERE id=$1', [m.message]) },
  'a task is not visible to the reader': {
    hide: (m) => q(`UPDATE tasks SET metadata='{"visibility":"restricted"}'::jsonb WHERE id=$1`, [m.task]),
    show: (m) => q(`UPDATE tasks SET metadata='{"visibility":"org"}'::jsonb WHERE id=$1`, [m.task]),
  },
  'a task is deleted': { hide: (m) => q('UPDATE tasks SET is_deleted=true WHERE id=$1', [m.task]) },
  'a project is not visible to the reader': {
    hide: (m) => q('DELETE FROM project_spaces WHERE project_id=$1', [m.project]),
    show: (m) => q('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)', [randomUUID(), m.project, m.base]),
    only: 'guest',
  },
};

const room = changes['a room is not visible to the reader'] as Required<Change>;

for (const [name, { hide, show, only }] of Object.entries(changes)) for (const role of only ? [only] : roles) {
  test(`${name}: the prep follows, on every way (role ${roles.indexOf(role) + 1})`, { skip }, async () => {
    const m = await meetingOf(role);
    await generateMeetingPrep(m.event);
    const live = mine(m).filter(({ event }) => ['notification:new', 'meeting-brief:new', 'attention:new'].includes(event));
    assert.deepEqual(live.map(({ event }) => event).sort(), ['attention:new', 'meeting-brief:new', 'notification:new']);
    for (const { event, data } of live) assert.deepEqual(names(m, data), [m.said, m.titled], event);
    const before = await read(m);
    shown(m, before);
    await hide(m);
    hidden(m, await read(m), before);
    if (!show) return;
    await show(m);
    assert.deepEqual(await read(m), before);
  });
}

/** What the two ways to mark the reader's notice as read answer. */
async function markedRead(m: Meeting) {
  const { rows: [notice] } = await q('SELECT id FROM notifications WHERE user_id=$1', [m.reader]);
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: m.reader, org_id: org, email: '', role: m.role } as any); await next(); });
  app.route('/', routes);
  const res = await app.request(`/api/notifications/${notice.id}/read`, { method: 'PATCH' });
  assert.equal(res.status, 200);
  const marked = await triage.humanInboxMarkRead({ notification_id: notice.id, idempotency_key: randomUUID() },
    { org_id: org, user_id: m.reader, role: m.role, scopes: ['read:workspace', 'write:workspace'] } as any);
  assert.ok(!marked.isError, marked.content[0]!.text);
  return [await res.json() as any, JSON.parse(marked.content[0]!.text).notification]
    .map(({ body, is_read, metadata }) => [body, is_read, 'prep_sources' in metadata]);
}

test('marking a prep’s notice as read answers without its text', { skip }, async () => {
  const m = await meetingOf('guest');
  await generateMeetingPrep(m.event);
  await room.hide(m);
  const answer = [MEETING_PREP_UNAVAILABLE, true, false];
  assert.deepEqual(await markedRead(m), [answer, answer]);
});

/** The notice as it was before it carried its own sources. */
const withoutOwnSources = async (m: Meeting) => {
  for (const table of ['notifications', 'attention_items']) await q(`UPDATE ${table} SET metadata = metadata - 'prep_sources' WHERE user_id=$1`, [m.reader]);
};

for (const again of [false, true]) test(`a notice that names no sources, of a run that ${again ? 'began again after it: it is unavailable' : 'began once: it has those of the run'}`, { skip }, async () => {
  const m = await meetingOf('member');
  await generateMeetingPrep(m.event);
  await withoutOwnSources(m);
  const before = await read(m);
  shown(m, before);
  if (again) {
    await q('UPDATE automation_runs SET started_at=NULL WHERE user_id=$1', [m.reader]);
    heldBack(m, await read(m), before);
    // It ended with other sources, those of a later text.
    await q("UPDATE meeting_briefs SET brief_text='Weekly' WHERE user_id=$1", [m.reader]);
    await q("UPDATE automation_runs SET started_at=$3, output=jsonb_set(output, '{evidence}', $2::jsonb) WHERE user_id=$1",
      [m.reader, JSON.stringify([{ source_id: `event:${m.event}` }]), new Date().toISOString()]);
  }
  const check = async () => { if (again) heldBack(m, await read(m)); else shown(m, await read(m)); };
  await check();
  // The attention item is made from the notice later than all of this.
  await q('DELETE FROM attention_items WHERE user_id=$1', [m.reader]);
  await read(m);
  await check();
});

test('a notice that names no sources and not when it was made is unavailable', { skip }, async () => {
  const m = await meetingOf('member');
  await generateMeetingPrep(m.event);
  await withoutOwnSources(m);
  shown(m, await read(m));
  for (const policy of [{ evaluated_at: 'today' }, { evaluated_at: null }, {}, null, undefined]) {
    for (const table of ['notifications', 'attention_items']) {
      await q(`UPDATE ${table} SET metadata = (metadata - 'delivery_policy') || $2::jsonb WHERE user_id=$1`, [m.reader, JSON.stringify({ delivery_policy: policy })]);
    }
    heldBack(m, await read(m));
  }
});

test('a prep whose sources are not known is not shown', { skip }, async () => {
  const m = await meetingOf('member');
  await generateMeetingPrep(m.event);
  await withoutOwnSources(m);
  shown(m, await read(m));
  const { rows: [run] } = await q('SELECT id, output FROM automation_runs WHERE user_id=$1', [m.reader]);
  const evidence = run.output.evidence as Array<{ source_id: string }>;
  const without = ({ evidence: _evidence, ...output }: Record<string, unknown>) => output;
  for (const output of [null, {}, without(run.output), ...[[], {}, 'none', [null], [...evidence, {}], [...evidence, { source_id: 7 }],
    [...evidence, { source_id: 'message:' }], [...evidence, { source_id: 'note:1' }], [...evidence, { source_id: `message:${randomUUID()}` }]]
    .map((list) => ({ ...run.output, evidence: list }))]) {
    await q('UPDATE automation_runs SET output=$2::jsonb WHERE id=$1', [run.id, output === null ? null : JSON.stringify(output)]);
    hidden(m, await read(m));
  }
  await q('UPDATE automation_runs SET output=$2::jsonb WHERE id=$1', [run.id, JSON.stringify(run.output)]);
  shown(m, await read(m));
  // The run of another person, of another workspace, of another kind.
  const { rows: [notice] } = await q('SELECT * FROM notifications WHERE user_id=$1', [m.reader]);
  for (const other of [{ user_id: ana }, { org_id: randomUUID() }]) {
    assert.equal((await withoutUnreadablePreps([{ ...notice, ...other }]))[0]!.body, MEETING_PREP_UNAVAILABLE);
  }
  await q("UPDATE automation_runs SET kind='standup' WHERE id=$1", [run.id]);
  assert.equal((await withoutUnreadablePreps([notice]))[0]!.body, MEETING_PREP_UNAVAILABLE);
  await q('DELETE FROM automation_runs WHERE id=$1', [run.id]);
  hidden(m, await read(m));
});

for (const role of roles) test(`a source is not visible to the reader when the prep is ready: nothing is sent (role ${roles.indexOf(role) + 1})`, { skip }, async () => {
  const m = await meetingOf(role);
  emitted.length = 0;
  duringSynthesis = async () => { await room.hide(m); };
  try { await generateMeetingPrep(m.event); } finally { duringSynthesis = null; }
  assert.deepEqual(mine(m), []);
  assert.equal((await q('SELECT 1 FROM notifications WHERE user_id=$1', [m.reader])).rowCount, 0);
  assert.equal((await q('SELECT 1 FROM attention_items WHERE user_id=$1', [m.reader])).rowCount, 0);
  assert.deepEqual((await read(m)).briefs, []);
  await room.show(m);
  assert.deepEqual(names(m, (await read(m)).briefs), [m.said, m.titled]);
});

const live = (m: Meeting) => mine(m).filter(({ event }) => event === 'notification:new' || event === 'meeting-brief:new');

for (const role of roles) test(`a source is not visible to the reader once the notice is made: neither live event has the text (role ${roles.indexOf(role) + 1})`, { skip }, async () => {
  const m = await meetingOf(role);
  emitted.length = 0;
  afterNotice = async () => { await room.hide(m); };
  try { await generateMeetingPrep(m.event); } finally { afterNotice = null; }
  assert.deepEqual(live(m), []);
  hidden(m, await read(m));
});

test('a prep with only its meeting is shown, and sent to active members only', { skip }, async () => {
  const m = await meetingOf('member');
  await q("UPDATE events SET metadata='{}'::jsonb WHERE id=$1", [m.event]);
  await generateMeetingPrep(m.event);
  assert.equal(live(m).length, 2);
  await room.hide(m);
  const seen = await read(m);
  assert.equal(seen.briefs!.length, 1);
  assert.match(seen.notifications![0].body, /Weekly/);

  const other = await meetingOf('member');
  await q("UPDATE events SET metadata='{}'::jsonb WHERE id=$1", [other.event]);
  emitted.length = 0;
  afterNotice = async () => { await q('UPDATE org_members SET is_active=false WHERE user_id=$1', [other.reader]); };
  try { await generateMeetingPrep(other.event); } finally { afterNotice = null; }
  assert.deepEqual(live(other), []);

  // It ends just before the notice is made, for a prep with only its meeting and for one with more: there is none.
  for (const metadata of [{}, { attendees: [{ email: `${ana}@prep.test` }] }]) {
    const last = await meetingOf('member');
    await q('UPDATE events SET metadata=$2::jsonb WHERE id=$1', [last.event, JSON.stringify(metadata)]);
    emitted.length = 0;
    beforeNotice = async () => { await q('UPDATE org_members SET is_active=false WHERE user_id=$1', [last.reader]); };
    try { await generateMeetingPrep(last.event); } finally { beforeNotice = null; }
    assert.deepEqual([mine(last), (await q('SELECT 1 FROM notifications WHERE user_id=$1', [last.reader])).rowCount], [[], 0]);
  }
});

/** Runs `body` while no run of the reader can be marked as delivered. */
async function failingAtTheEnd(m: Meeting, body: () => Promise<unknown>) {
  const fail = `prep_sources_${m.reader.replaceAll('-', '')}`;
  await q(`CREATE FUNCTION ${fail}() RETURNS trigger AS $$ BEGIN
    IF NEW.user_id = '${m.reader}' AND NEW.status = 'delivered' THEN RAISE EXCEPTION 'not now'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await q(`CREATE TRIGGER ${fail} BEFORE UPDATE ON automation_runs FOR EACH ROW EXECUTE FUNCTION ${fail}()`);
  try { await assert.rejects(body()); } finally {
    await q(`DROP TRIGGER ${fail} ON automation_runs`);
    await q(`DROP FUNCTION ${fail}()`);
  }
}

const briefOf = async (m: Meeting) => names(m, (await read(m)).briefs);
const noticesOf = async (m: Meeting) => (await read(m)).notifications!.map((notice) => names(m, notice)).sort();

test('a second attempt: its brief has its own sources, and the notice of the first keeps the first', { skip }, async () => {
  const m = await meetingOf('member');
  await failingAtTheEnd(m, () => generateMeetingPrep(m.event));
  shown(m, await read(m));
  await room.hide(m);
  hidden(m, await read(m));
  const again = await generateMeetingPrep(m.event);
  assert.equal(again.run?.status, 'delivered');
  assert.deepEqual(names(m, again.brief!.brief_text), [m.titled]);
  assert.deepEqual(await briefOf(m), [m.titled]);
  assert.deepEqual(await noticesOf(m), [[]]);
  await room.show(m);
  assert.deepEqual(await noticesOf(m), [[m.said, m.titled]]);
});

test('a second attempt where the notice names no sources: the notice is unavailable, the brief has its own', { skip }, async () => {
  for (const known of [true, false]) {
    const m = await meetingOf('member');
    await failingAtTheEnd(m, () => generateMeetingPrep(m.event));
    await withoutOwnSources(m);
    if (!known) await q(`UPDATE automation_runs SET output='{"citations":[]}'::jsonb WHERE user_id=$1`, [m.reader]);
    await room.hide(m);
    await generateMeetingPrep(m.event);
    assert.deepEqual([await briefOf(m), await noticesOf(m)], [[m.titled], [[]]]);
    await room.show(m);
    assert.deepEqual([await briefOf(m), await noticesOf(m)], [[m.titled], [[]]]);
  }
});

/** Runs `body` while every connection of the app is in `zone`; the ones it had before and after are closed. */
async function inZone(zone: string, body: () => Promise<void>) {
  const pool = db.$client;
  const renew = async () => {
    const clients = await Promise.all(Array.from({ length: pool.totalCount }, () => pool.connect()));
    clients.forEach((connection) => connection.release(true));
  };
  const set = (connection: { query(text: string): Promise<unknown> }) => { void connection.query(`SET TIME ZONE '${zone}'`); };
  pool.on('connect', set);
  try { await renew(); await body(); } finally { pool.off('connect', set); await renew(); }
}

const [west, east] = ['America/Los_Angeles', 'Asia/Kolkata'];
for (const [written, now] of [[west, west], [east, east], [west, east], [east, west]] as const) test(`a notice that names no sources follows its run when the database was in ${written} and is in ${now}`, { skip }, async () => {
  const m = await meetingOf('member');
  await inZone(written, () => failingAtTheEnd(m, () => generateMeetingPrep(m.event)));
  await withoutOwnSources(m);
  await inZone(now, async () => {
    assert.equal((await db.execute(sql`SELECT current_setting('TimeZone') AS zone`)).rows[0]!.zone, now);
    const before = await read(m);
    shown(m, before);
    // The same run again, after the notice, with other sources.
    await room.hide(m);
    await generateMeetingPrep(m.event);
    heldBack(m, await read(m), before);
  });
});

test('two runs that name one brief: it is shown when the sources of both are', { skip }, async () => {
  const m = await meetingOf('member');
  await room.hide(m);
  await generateMeetingPrep(m.event);
  await room.show(m);
  await q("UPDATE events SET timestamp = timestamp + interval '5 minutes' WHERE id=$1", [m.event]);
  await generateMeetingPrep(m.event);
  // As it was stored before a brief had one writer.
  await q('UPDATE automation_runs SET result_entity_id=(SELECT id FROM meeting_briefs WHERE user_id=$1) WHERE user_id=$1', [m.reader]);
  const { rows: runs } = await q('SELECT id, output FROM automation_runs WHERE user_id=$1 ORDER BY scheduled_for', [m.reader]);
  assert.equal(runs.length, 2);
  for (const latest of runs) {
    await q("UPDATE automation_runs SET updated_at = now() - CASE WHEN id=$2 THEN interval '0' ELSE interval '1 hour' END WHERE user_id=$1", [m.reader, latest.id]);
    assert.deepEqual(await briefOf(m), [m.said, m.titled]);
    await room.hide(m);
    assert.deepEqual(await briefOf(m), []);
    await room.show(m);
    for (const { id, output } of runs) for (const evidence of [undefined, [], [null]]) {
      await q('UPDATE automation_runs SET output=$2::jsonb WHERE id=$1', [id, JSON.stringify({ ...output, evidence })]);
      assert.deepEqual(await briefOf(m), []);
      await q('UPDATE automation_runs SET output=$2::jsonb WHERE id=$1', [id, JSON.stringify(output)]);
    }
  }
});

test('a meeting that was moved: its brief has the sources of the run that wrote it', { skip }, async () => {
  const m = await meetingOf('member');
  const move = (minutes: number) => q("UPDATE events SET timestamp = timestamp + $2 * interval '1 minute' WHERE id=$1", [m.event, minutes]);
  await room.hide(m);
  await failingAtTheEnd(m, () => generateMeetingPrep(m.event));
  await room.show(m);
  await move(5);
  await generateMeetingPrep(m.event);
  assert.deepEqual(await briefOf(m), [m.said, m.titled]);
  assert.deepEqual(await noticesOf(m), [[m.titled], [m.said, m.titled]]);

  // The first run again: while it works, and after it stopped before writing.
  await move(-5);
  await room.hide(m);
  let meanwhile: unknown;
  duringSynthesis = async () => { meanwhile = await briefOf(m); throw new Error('not now'); };
  try { await assert.rejects(generateMeetingPrep(m.event), /not now/); } finally { duringSynthesis = null; }
  assert.deepEqual([meanwhile, await briefOf(m)], [[], []]);
  assert.deepEqual(await noticesOf(m), [[], [m.titled]]);
  await room.show(m);
  assert.deepEqual(await briefOf(m), [m.said, m.titled]);
  // And when it writes the brief itself.
  await room.hide(m);
  await generateMeetingPrep(m.event);
  assert.deepEqual(await briefOf(m), [m.titled]);
});

/** Another attempt of the same run, which counts as stopped. */
async function secondAttempt(m: Meeting) {
  await q("UPDATE automation_runs SET updated_at = updated_at - interval '20 minutes' WHERE user_id=$1", [m.reader]);
  assert.equal((await generateMeetingPrep(m.event)).alreadyExisted, false);
}

// The attempt that is held up reads its sources without the room, the other one with it; or the other way round.
for (const first of ['hide', 'show'] as const) {
  const second = first === 'hide' ? 'show' : 'hide';
  const words = (m: Meeting, step: 'hide' | 'show') => (step === 'show' ? [m.said, m.titled] : [m.titled]);

  test(`two attempts at once, one held up before it writes: every text has its own sources (${first} first)`, { skip }, async () => {
    const m = await meetingOf('member');
    await room.hide(m);
    if (first === 'show') await room.show(m);
    duringSynthesis = async () => { duringSynthesis = null; await room[second](m); await secondAttempt(m); };
    try { await generateMeetingPrep(m.event); } finally { duringSynthesis = null; }
    if (second === 'hide') await room.show(m);
    assert.deepEqual([await briefOf(m), await noticesOf(m)], [words(m, first), [words(m, second)]]);
    await room.hide(m);
    assert.deepEqual([await briefOf(m), await noticesOf(m)], [first === 'hide' ? [m.titled] : [], [second === 'hide' ? [m.titled] : []]]);
  });

  test(`two attempts at once, one held up after it wrote: every text has its own sources (${first} first)`, { skip }, async () => {
    const m = await meetingOf('member');
    await room.hide(m);
    if (first === 'show') await room.show(m);
    beforeNotice = async () => { beforeNotice = null; await room[second](m); await secondAttempt(m); };
    try { await generateMeetingPrep(m.event); } finally { beforeNotice = null; }
    if (second === 'hide') await room.show(m);
    assert.deepEqual(await briefOf(m), words(m, second));
    await room.hide(m);
    assert.deepEqual([await briefOf(m), await noticesOf(m)], [second === 'hide' ? [m.titled] : [], [[], [m.titled]]]);
  });
}

test('a prep notice from before runs is unavailable, and other notices about a meeting stay as they are', { skip }, async () => {
  // As v0.2.0-preview.1 wrote it (workers/handlers/meeting-prep-check.ts).
  const write = async (m: Meeting, title: string, metadata = {}, type = 'system') => {
    const { rows: [notice] } = await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link,metadata) VALUES($1,$2,$3,$4,$5,$6,'/dashboard',$7::jsonb) RETURNING *`,
      [randomUUID(), org, m.reader, type, title, `Ana in #Garden: ${m.said}, ${m.titled}`, JSON.stringify({ event_id: m.event,
        delivery_policy: { status: 'delivered', reason: 'allowed', channel: 'calendar', evaluated_at: new Date().toISOString() }, ...metadata })]);
    await syncNotificationToAttention(notice);
    return notice;
  };
  for (const metadata of [{}, { automation_run_id: null }]) {
    const m = await meetingOf('member');
    emitted.length = 0;
    await write(m, 'Meeting prep: Weekly', metadata);
    assert.deepEqual(names(m, mine(m)), []);
    hidden(m, await read(m));
    const answer = [MEETING_PREP_UNAVAILABLE, true, false];
    assert.deepEqual(await markedRead(m), [answer, answer]);
  }
  for (const [title, metadata, type] of [['Meeting moved: Weekly', {}, 'system'], ['About Meeting prep: Weekly', {}, 'system'],
    ['Meeting prep: Weekly', { event_id: null }, 'system'], ['Meeting prep: Weekly', {}, 'reminder']] as const) {
    const m = await meetingOf('member');
    const notice = await write(m, title, metadata, type);
    assert.equal((await withoutUnreadablePreps([notice]))[0], notice);
    const { notifications, attention } = await read(m);
    assert.deepEqual([names(m, notifications), names(m, attention)], [[m.said, m.titled], [m.said, m.titled]], `${title} ${type}`);
  }
});

test('one page for two readers: each row follows its own', { skip }, async () => {
  const [one, two] = [await meetingOf('member'), await meetingOf('guest')];
  await generateMeetingPrep(one.event);
  await generateMeetingPrep(two.event);
  await room.hide(one);
  const { rows } = await q('SELECT * FROM notifications WHERE user_id = ANY($1) ORDER BY user_id = $2 DESC', [[one.reader, two.reader], one.reader]);
  const [first, second] = await withoutUnreadablePreps(rows);
  assert.deepEqual([first!.body, second], [MEETING_PREP_UNAVAILABLE, rows[1]]);
  emitted.length = 0;
  assert.equal(await emitVisibleNotifications(rows.map(({ id, org_id, user_id }) => ({ id, org_id, user_id }))), 2);
  assert.deepEqual([names(one, mine(one)), names(two, mine(two))], [[], [two.said, two.titled]]);
});

test('a public room and an archived room follow the rule of the room', { skip }, async () => {
  for (const [type, role, stays] of [['public', 'member', true], ['public', 'guest', false]] as const) {
    const m = await meetingOf(role, type);
    await generateMeetingPrep(m.event);
    shown(m, await read(m));
    await room.hide(m);
    if (stays) shown(m, await read(m)); else hidden(m, await read(m));
  }
  const m = await meetingOf('member', 'public');
  await generateMeetingPrep(m.event);
  await q('UPDATE spaces SET is_archived=true WHERE id=$1', [m.room]);
  shown(m, await read(m));
  await room.hide(m);
  hidden(m, await read(m));
});

for (const type of ['dm', 'group_dm', 'agent_conversation']) {
  test(`what was said in a ${type} room is not in the prep, nor among its sources`, { skip }, async () => {
    const m = await meetingOf('member', type);
    await generateMeetingPrep(m.event);
    const texts = await read(m);
    assert.deepEqual(names(m, texts), [m.titled]);
    assert.doesNotMatch(JSON.stringify(texts), new RegExp(m.message));
  });
}

test('other rows are the very same, without a query, and a page of notices takes three', { skip }, async () => {
  let queries = 0;
  const counting = new Proxy(db, { get: (target, key) => {
    if (key === 'select') queries += 1;
    return Reflect.get(target, key).bind(target);
  } }) as typeof db;
  const other = (metadata: unknown) => ({ org_id: org, user_id: ana, type: 'system', title: 'Text', body: 'Text', metadata });
  const plain = [other(null), other({}), other([]), other('x'), other({ event_id: '1' }), other({ automation_run_id: '1' }), other({ event_id: null, automation_run_id: '1' })];
  const same = await withoutUnreadablePreps(plain, counting);
  assert.equal(queries, 0);
  same.forEach((row, at) => assert.equal(row, plain[at]));

  const m = await meetingOf('guest');
  await generateMeetingPrep(m.event);
  const { rows: [notice] } = await q('SELECT * FROM notifications WHERE user_id=$1', [m.reader]);
  assert.deepEqual(notice.metadata.prep_sources.toSorted(), [`event:${m.event}`, `message:${m.message}`, `task:${m.task}`].sort());
  // Its own list alone counts, not its run.
  const own = (metadata: object) => ({ ...notice, metadata: { ...notice.metadata, ...metadata } });
  const page = [plain[0]!, ...Array.from({ length: 20 }, () => notice), own({ automation_run_id: randomUUID() })];
  (await withoutUnreadablePreps(page, counting)).forEach((row, at) => assert.equal(row, page[at]));
  assert.equal(queries, 3);
  for (const prep_sources of [null, [], [7], {}, ['note:1'], [`message:${randomUUID()}`]]) {
    assert.equal((await withoutUnreadablePreps([own({ prep_sources })]))[0]!.body, MEETING_PREP_UNAVAILABLE);
  }
  // One without a list: its run is read too.
  queries = 0;
  const { prep_sources: _own, ...metadata } = notice.metadata;
  const [byRun, unknown] = await withoutUnreadablePreps([{ ...notice, metadata }, { ...notice, metadata: { ...metadata, automation_run_id: randomUUID() } }], counting);
  assert.deepEqual([byRun!.body, unknown!.body, queries], [notice.body, MEETING_PREP_UNAVAILABLE, 4]);
  assert.deepEqual(await readablePrepSources(m.reader, org, [[`task:${m.task}`], null, [{ source_id: `event:${m.event}` }]]), [true, false, true]);

  // No list, no query.
  queries = 0;
  assert.deepEqual([await readablePrepSources(m.reader, org, [], counting), queries], [[], 0]);

  // A check that fails gives nothing.
  const broken = { select: () => { throw new Error('no connection'); } } as unknown as typeof db;
  await assert.rejects(withoutUnreadablePreps([notice], broken), /no connection/);
});

test('a guest organizer’s meeting brief gathers tasks and messages of those who share a room; a member gets both', { skip }, async () => {
  for (const role of ['guest', 'member'] as const) {
    const [organizer, known, stranger, sharedRoom, project, knownTask, strangerTask, event] = Array.from({ length: 8 }, () => randomUUID()) as [string, string, string, string, string, string, string, string];
    await person(organizer, `Org-${role}`, role);
    await person(known, 'Known', 'member');
    await person(stranger, 'Stranger', 'member');
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [sharedRoom, org, `Shared-${role}`, 'private', ana]);
    for (const user of [organizer, known]) {
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), sharedRoom, user]);
    }
    await q('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)', [project, org, `Proj-${role}`, `K${made += 1}`]);
    await q('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)', [randomUUID(), project, sharedRoom]);
    // An address is the same one however it is written.
    await q("UPDATE users SET email = $1 || '@Prep.Test' WHERE id = $1", [known]);
    const [knownMessage, strangerMessage] = [randomUUID(), randomUUID()];
    for (const [message, writer] of [[knownMessage, known], [strangerMessage, stranger]]) {
      await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [message, org, sharedRoom, writer, 'Q4 numbers are in']);
    }
    // Both tasks are in the organizer's project, so visibleTaskCondition allows both.
    await q("INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by) VALUES($1,$2,$3,1,'Alpha known task','todo',$4,$4)", [knownTask, org, project, known]);
    await q("INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by) VALUES($1,$2,$3,2,'Beta stranger task','todo',$4,$4)", [strangerTask, org, project, stranger]);
    await q(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
      VALUES($1,$2,$3,'ics','calendar_event',$1,'Q4',$4,$5::jsonb)`,
    [event, org, organizer, new Date(Date.now() + 20 * 60_000).toISOString().replace('Z', ''),
      JSON.stringify({ attendees: [{ email: `${known}@prep.test` }, { email: `${stranger}@prep.test` }] })]);

    const res = await generateMeetingPrep(event);
    assert.ok(res.run, `${role}: run created`);
    const { rows: [runRow] } = await q('SELECT output FROM automation_runs WHERE id = $1', [res.run!.id]);
    const evidence = (runRow.output?.evidence ?? []) as Array<{ source_id: string; text: string }>;
    const sources = new Set(evidence.map((item) => item.source_id));

    assert.equal(sources.has(`task:${knownTask}`), true, `${role}: known attendee task is in evidence`);
    assert.equal(sources.has(`task:${strangerTask}`), role === 'member', `${role}: stranger attendee task`);
    assert.equal(sources.has(`message:${knownMessage}`), true, `${role}: known attendee message`);
    assert.equal(sources.has(`message:${strangerMessage}`), role === 'member', `${role}: stranger attendee message`);
    const eventLine = evidence.find((item) => item.source_id === `event:${event}`)?.text ?? '';
    assert.ok(eventLine.includes(`${known}@prep.test`) && eventLine.includes(`${stranger}@prep.test`), `${role}: first line keeps organizer's attendees`);
  }
});

test('a guest organizer in no room gets their own tasks into the brief when they are on the event themselves', { skip }, async () => {
  const [organizer, project, own, event] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string];
  await person(organizer, 'Alone', 'guest');
  await q('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)', [project, org, 'Alone', `K${made += 1}`]);
  await q("INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by) VALUES($1,$2,$3,1,'Own task','todo',$4,$5)", [own, org, project, organizer, ana]);
  await q(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
    VALUES($1,$2,$3,'ics','calendar_event',$1,'Q4',$4,$5::jsonb)`,
  [event, org, organizer, new Date(Date.now() + 20 * 60_000).toISOString().replace('Z', ''), JSON.stringify({ attendees: [{ email: `${organizer}@prep.test` }] })]);
  const { run } = await generateMeetingPrep(event);
  const { rows: [row] } = await q('SELECT output FROM automation_runs WHERE id = $1', [run!.id]);
  assert.ok((row.output.evidence as Array<{ source_id: string }>).some((item) => item.source_id === `task:${own}`));
});

test('a meeting brief turns chat HTML into plain text, names mentions for its reader, and cuts on whole characters', { skip }, async () => {
  const stranger = randomUUID();
  await person(stranger, 'HiddenColleague', 'member');
  const htmlMsg = `<p>Review <strong>Q&amp;A</strong> with [[deft:person:${ana}]] and [[deft:person:${stranger}]]</p>`;
  // 238 ASCII chars plus a 2-unit emoji (🚀) and trailing words inside HTML tags: a raw slice(0, 240) keeps <p> and splits inside markup/surrogates.
  const longHtmlMsg = `<p>${'a'.repeat(238)}🚀 trailing words <em>never shown</em></p>`;

  for (const role of ['guest', 'member'] as const) {
    const m = await meetingOf(role);
    const secondMsg = randomUUID();
    await q('UPDATE messages SET content = $1 WHERE id = $2', [htmlMsg, m.message]);
    await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [secondMsg, org, m.room, ana, longHtmlMsg]);

    const { brief, run } = await generateMeetingPrep(m.event);
    assert.ok(brief && run, `${role}: brief created`);
    const { rows: [runRow] } = await q('SELECT output FROM automation_runs WHERE id = $1', [run!.id]);
    const evidence = (runRow.output?.evidence ?? []) as Array<{ source_id: string; text: string }>;
    const firstText = evidence.find((item) => item.source_id === `message:${m.message}`)?.text ?? '';
    const longText = evidence.find((item) => item.source_id === `message:${secondMsg}`)?.text ?? '';

    assert.doesNotMatch(firstText, /<\/?(?:p|strong|em)\b|&amp;|\[\[deft:/, `${role}: no raw HTML or mention tokens`);
    assert.ok(firstText.includes('Review Q&A with @Ana and '), `${role}: plain text and visible mention (${firstText})`);
    if (role === 'guest') {
      assert.ok(firstText.includes('@Person'), `guest sees generic person label (${firstText})`);
      assert.ok(!firstText.includes('HiddenColleague'), `guest never sees hidden person name (${firstText})`);
    } else {
      assert.ok(firstText.includes('@HiddenColleague'), `member sees colleague name (${firstText})`);
    }

    assert.doesNotMatch(longText, /<\/?(?:p|em)\b/, `${role}: long message strips HTML before cutting`);
    const body = longText.slice(longText.indexOf(': ') + 2);
    assert.ok(body.endsWith('…'), `${role}: cut preview ends with ellipsis (${body.slice(-10)})`);
    assert.ok(Array.from(body).length <= 240, `${role}: cut preview respects 240 whole characters`);
    assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(body), false, `${role}: cut preview never leaves a lone surrogate`);
    assert.doesNotMatch(brief!.brief_text, /<\/?(?:p|strong|em)\b|\[\[deft:/, `${role}: rendered brief has no raw HTML or mention tokens`);
  }
});
