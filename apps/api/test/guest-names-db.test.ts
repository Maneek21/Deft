// The names of teams, @groups, tags and task labels a guest is given
// (lib/guest-names.ts): only those of their own rooms. A tag or a label shows
// when it is on something they can see, a team when they are in it, lead it or
// are in its room, a group when they are in it. One they may not see is, by id,
// the same as one that does not exist. Owners, admins, members and agents get
// every name, as before.
//
// The guest's session and tokens claim role 'member': only the org_members
// row makes them a guest.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { teams } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { teamVisibleToAudienceSql, type DeftyAudience } from '../src/lib/defty-audience.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { humanTeamContext, humanTeamGet, humanTeamList, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { resolveNativeTeamDisplay } from '../src/lib/native-directory-projections.js';
import { checkTaskImport } from '../src/lib/task-imports.js';
import { queryTaskViewRows } from '../src/lib/task-views.js';
import { DATASETS } from '../src/lib/workspace-export/export.js';
import { groupRoutes } from '../src/routes/groups.js';
import { searchRoutes } from '../src/routes/search.js';
import { tagRoutes } from '../src/routes/tags.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { teamRoutes } from '../src/routes/teams.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const owner = randomUUID(), member = randomUUID(), guest = randomUUID(), agent = randomUUID();
const people: Array<[string, string, string, 'human' | 'agent']> = [
  [owner, 'Olive', 'owner', 'human'], [member, 'Mo', 'member', 'human'], [guest, 'Gus', 'guest', 'human'], [agent, 'Lou', 'member', 'agent'],
];
const roomA = randomUUID(), roomB = randomUUID();
const projectA = randomUUID(), projectB = randomUUID();
const letters = run.replace(/[^a-f]/g, '').toUpperCase().padEnd(3, 'Q').slice(0, 3);
const taskA = randomUUID(), taskB = randomUUID(), deletedTaskA = randomUUID();
const messageA = randomUUID(), messageA2 = randomUUID(), messageB = randomUUID();

/** Every name a guest may not have starts with `hidden`; no answer to a guest holds it. */
const hidden = `zqhide${run}`, seen = `zqsee${run}`;
const id = () => randomUUID();
const L = { a: id(), both: id(), b: id(), deleted: id(), unused: id() };
const labelNames: Record<keyof typeof L, string> = {
  a: `${seen} label a`, both: `${seen} label both`, b: `${hidden} label b`, deleted: `${hidden} label of a deleted task`, unused: `${hidden} label unused`,
};
const G = { a: id(), task: id(), both: id(), b: id(), unused: id() };
const tagNames: Record<keyof typeof G, string> = {
  a: `${seen}-tag-a`, task: `${seen}-tag-task`, both: `${seen}-tag-both`, b: `${hidden}-tag-b`, unused: `${hidden}-tag-unused`,
};
const T = { room: id(), mine: id(), led: id(), other: id(), noRoom: id(), privateHere: id() };
const teamNames: Record<keyof typeof T, string> = {
  room: `${seen} team of the room`, mine: `${seen} team with the guest`, led: `${seen} team the guest leads`,
  other: `${hidden} team of another room`, noRoom: `${hidden} team without a room`, privateHere: `${hidden} private team of the room`,
};
const U = { mine: id(), staff: id(), other: id() };
const groupNames: Record<keyof typeof U, string> = {
  mine: `${seen} group`, staff: `${hidden} group with someone of the room`, other: `${hidden} group of others`,
};
const handle = (name: string) => name.replaceAll(' ', '-');
const keysOf = <K extends string>(ids: Record<K, string>, rows: Array<{ id: string }>) =>
  (Object.keys(ids) as K[]).filter((key) => rows.some((row) => row.id === ids[key])).sort();

before(async () => {
  if (skip) return;
  await c.connect();
  const q = (text: string, values: unknown[]) => c.query(text, values);
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Guest Names', $2)`, [org, `guest-names-${run}`]);
  for (const [person, name, role, kind] of people) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, $4, $5, 'hash')`,
      [person, `gn-${run}-${person}@test.local`, `${name} ${run}`, kind, kind === 'agent']);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [org, person, role]);
  }
  for (const [room, name] of [[roomA, 'room a'], [roomB, 'room b']]) {
    await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`, [room, org, `gn ${name}`, owner]);
  }
  for (const [room, person] of [[roomA, guest], [roomA, member], [roomB, member], [roomB, owner]]) {
    await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, person]);
  }
  for (const [project, room, prefix] of [[projectA, roomA, `A${letters}`], [projectB, roomB, `B${letters}`]]) {
    await q(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, $3, $4, 100)`, [project, org, `gn ${prefix}`, prefix]);
    await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
  }
  for (const [task, project, number, isDeleted] of [[taskA, projectA, 1, false], [taskB, projectB, 1, false], [deletedTaskA, projectA, 2, true]] as const) {
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, is_deleted) VALUES ($1, $2, $3, $4, 'gn task', $5, 'todo', $6)`,
      [task, org, project, number, member, isDeleted]);
  }
  for (const [message, room] of [[messageA, roomA], [messageA2, roomA], [messageB, roomB]]) {
    await q(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'gn message')`, [message, org, room, member]);
  }
  for (const key of Object.keys(L) as Array<keyof typeof L>) {
    await q(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, $3, '#112233')`, [L[key], org, labelNames[key]]);
  }
  for (const [task, label] of [[taskA, L.a], [taskA, L.both], [taskB, L.both], [taskB, L.b], [deletedTaskA, L.deleted]]) {
    await q(`INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2)`, [task, label]);
  }
  for (const key of Object.keys(G) as Array<keyof typeof G>) {
    await q(`INSERT INTO tags (id, org_id, name, color, created_at) VALUES ($1, $2, $3, '#445566', now() - interval '30 days')`, [G[key], org, tagNames[key]]);
  }
  for (const [tag, type, entity] of [[G.a, 'message', messageA], [G.task, 'task', taskA], [G.both, 'message', messageA], [G.both, 'message', messageB],
    [G.b, 'message', messageB], [G.b, 'task', taskB], [G.b, 'task', deletedTaskA]]) {
    await q(`INSERT INTO entity_tags (id, org_id, tag_id, entity_type, entity_id) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [org, tag, type, entity]);
  }
  const team = (key: keyof typeof T, room: string | null, visibility: string, lead: string | null = null) => q(
    `INSERT INTO teams (id, org_id, name, handle, description, visibility, default_space_id, lead_user_id, created_by) VALUES ($1, $2, $3, $4, $3, $5, $6, $7, $8)`,
    [T[key], org, teamNames[key], handle(teamNames[key]), visibility, room, lead, owner]);
  await team('room', roomA, 'org');
  await team('mine', null, 'private');
  await team('led', roomB, 'org', guest);
  await team('other', roomB, 'org');
  await team('noRoom', null, 'org');
  await team('privateHere', roomA, 'private');
  for (const [key, person] of [['mine', guest], ['mine', member], ['other', member], ['privateHere', member]] as const) {
    await q(`INSERT INTO team_members (id, org_id, team_id, user_id) VALUES (gen_random_uuid()::text, $1, $2, $3)`, [org, T[key], person]);
  }
  for (const key of Object.keys(U) as Array<keyof typeof U>) {
    await q(`INSERT INTO user_groups (id, org_id, name, handle, description, created_by) VALUES ($1, $2, $3, $4, $3, $5)`,
      [U[key], org, groupNames[key], handle(groupNames[key]), owner]);
  }
  for (const [key, person] of [['mine', guest], ['mine', member], ['staff', member], ['other', owner]] as const) {
    await q(`INSERT INTO user_group_members (id, group_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [U[key], person]);
  }
});

after(async () => {
  if (skip) return;
  for (const text of [
    'DELETE FROM job_queue WHERE org_id = $1', 'DELETE FROM notifications WHERE org_id = $1', 'DELETE FROM task_activity WHERE org_id = $1',
    'DELETE FROM agent_actions WHERE org_id = $1', 'DELETE FROM audit_log WHERE org_id = $1',
    'DELETE FROM entity_tags WHERE org_id = $1', 'DELETE FROM tags WHERE org_id = $1',
    'DELETE FROM task_labels WHERE label_id IN (SELECT id FROM labels WHERE org_id = $1)', 'DELETE FROM labels WHERE org_id = $1',
    'DELETE FROM team_members WHERE org_id = $1', 'DELETE FROM teams WHERE org_id = $1',
    'DELETE FROM user_group_members WHERE group_id IN (SELECT id FROM user_groups WHERE org_id = $1)', 'DELETE FROM user_groups WHERE org_id = $1',
    'DELETE FROM tasks WHERE org_id = $1', 'DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)',
    'DELETE FROM projects WHERE org_id = $1', 'DELETE FROM messages WHERE org_id = $1',
    'DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', 'DELETE FROM spaces WHERE org_id = $1',
    'DELETE FROM org_members WHERE org_id = $1',
  ]) await c.query(text, [org]).catch(() => {});
  await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [people.map(([person]) => person)]).catch(() => {});
  await c.query('DELETE FROM orgs WHERE id = $1', [org]).catch(() => {});
  await c.end();
  await closeDb();
});

// Every answer a guest gets is kept for the last test.
const answers: Array<[string, string]> = [];

async function call(viewer: string, path: string, method = 'GET', body?: unknown) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    const role = viewer === guest ? 'member' : people.find(([person]) => person === viewer)![2];
    ctx.set('user', { id: viewer, org_id: org, email: `gn-${run}-${viewer}@test.local`, sid: 's', role } as never);
    await next();
  });
  app.route('/api/groups', groupRoutes);
  app.route('/api/search', searchRoutes);
  app.route('/api/tags', tagRoutes);
  app.route('/api/tasks', taskRoutes);
  app.route('/api/teams', teamRoutes);
  const response = await app.request(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const text = await response.text();
  if (viewer === guest) answers.push([`${method} ${path}`, text]);
  return { status: response.status, body: (text ? JSON.parse(text) : null) as any };
}
/** The same request for something that does not exist: the answer a hidden one must give too. */
async function sameAsMissing(path: (id: string) => string, hiddenId: string, method = 'GET', body?: unknown) {
  const [there, missing] = [await call(guest, path(hiddenId), method, body), await call(guest, path(randomUUID()), method, body)];
  assert.equal(missing.status, 404, path(':missing'));
  assert.deepEqual(there, missing, path(hiddenId));
}
const mcp = (viewer: string): HumanToolContext => ({
  org_id: org, user_id: viewer, role: viewer === guest ? 'member' : people.find(([person]) => person === viewer)![2],
  scopes: ['read:workspace', 'read:tasks', 'read:messages', 'read:wiki', 'write:tasks'],
} as unknown as HumanToolContext);
const textOf = (result: unknown) => JSON.stringify(result);

test('teams: a guest gets the teams they are in or lead and those of their rooms', { skip }, async () => {
  assert.deepEqual(keysOf(T, (await call(guest, '/api/teams')).body), ['led', 'mine', 'room']);
  for (const path of [(team: string) => `/api/teams/${team}`, (team: string) => `/api/teams/${team}/dashboard`]) {
    for (const key of ['other', 'noRoom', 'privateHere'] as const) await sameAsMissing(path, T[key]);
    for (const key of ['led', 'mine', 'room'] as const) assert.equal((await call(guest, path(T[key]))).status, 200, key);
  }
  assert.deepEqual(keysOf(T, (await call(member, '/api/teams')).body), ['led', 'mine', 'noRoom', 'other', 'privateHere', 'room']);
  assert.equal((await call(member, `/api/teams/${T.noRoom}`)).status, 200);
  assert.equal((await call(owner, '/api/teams')).body.length, 6);
});

test('teams: a guest who leads one can’t find out by it about others, people, rooms or agents', { skip }, async () => {
  const change = (body: object) => call(guest, `/api/teams/${T.led}`, 'PATCH', body);
  // A handle that is taken and one that is free answer alike; the team's own one is no change.
  assert.deepEqual(await change({ handle: handle(teamNames.other) }), await change({ handle: `${seen}-free` }));
  assert.equal((await change({ handle: `${seen}-free` })).status, 403);
  const own = await change({ handle: handle(teamNames.led), color: '#123456' });
  assert.deepEqual([own.status, own.body.color], [200, '#123456']);
  const unknown = randomUUID();
  for (const [what, there] of [['lead_user_id', owner], ['default_space_id', roomB]] as const) {
    const answer = await change({ [what]: there });
    assert.deepEqual(answer, await change({ [what]: unknown }), what);
    assert.equal(answer.status, 400, what);
  }
  const add = (user_id: string) => call(guest, `/api/teams/${T.led}/members`, 'POST', { user_id });
  assert.deepEqual(await add(owner), await add(unknown));
  const link = (resource_type: string, resource_id: string) => call(guest, `/api/teams/${T.led}/resources`, 'POST', { resource_type, resource_id });
  assert.deepEqual(await link('space', roomB), await link('space', unknown));
  assert.equal((await link('space', roomB)).status, 400);
  // No answer names who made the team or leads another one.
  for (const answer of [own, await call(guest, `/api/teams/${T.led}/archive`, 'POST'), await change({ is_archived: false })]) {
    assert.deepEqual([answer.status, answer.body.created_by, answer.body.lead_user_id], [200, null, guest]);
  }
  const lou = randomUUID(), feed = randomUUID(), hers = randomUUID();
  const q = (text: string, values: unknown[]) => c.query(text, values);
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_active, created_by) VALUES ($1, $2, $3, 'gn agent', $4, 'custom', 'x', true, $5)`,
    [lou, org, agent, `gn-${run}`, owner]);
  for (const [id, person] of [[feed, owner], [hers, guest]]) {
    await q(`INSERT INTO ics_subscriptions (id, org_id, user_id, ics_url, label) VALUES ($1, $2, $3, 'https://calendar.example.test/x.ics', 'x')`, [id, org, person]);
  }
  try {
    for (const [type, there] of [['agent_employee', lou], ['calendar_feed', feed], ['project', projectB]] as const) {
      const answer = await link(type, there);
      assert.deepEqual(answer, await link(type, unknown), type);
      assert.equal(answer.status, 400, type);
    }
    // What is theirs works: a person and a room they share, their own feed.
    assert.equal((await add(member)).status, 201);
    assert.equal((await link('space', roomA)).status, 201);
    assert.equal((await link('calendar_feed', hers)).status, 201);
    // The owner puts in what the guest is not told of: they can't find, change or take out any of it.
    for (const person of [owner, agent]) await q(`INSERT INTO team_members (id, org_id, team_id, user_id) VALUES (gen_random_uuid()::text, $1, $2, $3)`, [org, T.led, person]);
    const linked = [['agent_employee', lou], ['calendar_feed', feed], ['project', projectB]] as const;
    for (const [type, there] of linked) {
      await q(`INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label, created_by) VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6)`,
        [org, T.led, type, there, `${hidden} linked`, owner]);
    }
    await q(`UPDATE team_resources SET created_by = $2 WHERE team_id = $1 AND resource_id = $3`, [T.led, owner, roomA]);
    const page = await call(guest, `/api/teams/${T.led}`);
    assert.deepEqual(page.body.resources.map((one: any) => [one.resource_id, one.created_by]).sort(), [[roomA, null], [hers, guest]].sort());
    assert.deepEqual(page.body.summary.resources_by_type, { space: 1, calendar_feed: 1 });
    assert.equal((await link('space', roomA)).body.created_by, null, 'linked already, by somebody they are not told of');
    const inAssistant = textOf(await humanTeamGet({ team_id: T.led }, mcp(guest))) + textOf(await humanTeamContext({ team_id: T.led }, mcp(guest)));
    for (const id of [lou, feed, projectB, 'gn agent']) assert.equal(inAssistant.includes(id), false, id);
    for (const [method, body] of [['PATCH', { role: 'member' }], ['DELETE', undefined]] as const) {
      const person = (id: string) => call(guest, `/api/teams/${T.led}/members/${id}`, method, body);
      for (const there of [owner, agent]) assert.deepEqual(await person(there), await person(unknown), method);
      assert.equal((await person(unknown)).status, 404);
      assert.equal((await person(member)).status, 200, `${method}, somebody they see`);
    }
    for (const [type, there] of linked) {
      const take = (id: string) => call(guest, `/api/teams/${T.led}/resources/${type}/${id}`, 'DELETE');
      assert.deepEqual(await take(there), await take(unknown), type);
    }
    // The owner and the agent. The guest leads it by name only: an edit that names no lead puts nobody in.
    assert.equal((await q('SELECT count(*)::int AS n FROM team_members WHERE team_id = $1', [T.led])).rows[0].n, 2);
    assert.equal((await q('SELECT count(*)::int AS n FROM team_resources WHERE team_id = $1', [T.led])).rows[0].n, 5);
    // The owner sees all of it, and takes it out.
    const forOwner = await call(owner, `/api/teams/${T.led}`);
    assert.deepEqual([forOwner.body.resources.length, forOwner.body.members.length], [5, 2]);
    for (const [type, there] of linked) assert.equal((await call(owner, `/api/teams/${T.led}/resources/${type}/${there}`, 'DELETE')).status, 200, type);
  } finally {
    await q('DELETE FROM team_members WHERE team_id = $1', [T.led]);
    await q('DELETE FROM team_resources WHERE team_id = $1', [T.led]);
    await q('DELETE FROM ics_subscriptions WHERE org_id = $1', [org]);
    await q('DELETE FROM agent_employees WHERE id = $1', [lou]);
    await q('UPDATE teams SET is_archived = false, lead_user_id = $2 WHERE id = $1', [T.led, guest]);
  }
  // An owner can still link a private room they belong to (unjoined private rooms require membership).
  const byOwner = await call(owner, `/api/teams/${T.other}/resources`, 'POST', { resource_type: 'space', resource_id: roomB });
  assert.equal(byOwner.status, 201);
  await c.query('DELETE FROM team_resources WHERE team_id = $1', [T.other]);
});

test('teams: a guest who is in a team and not in its room is not given the room’s id', { skip }, async () => {
  const roomOf = async (viewer: string) => {
    const listed = (await call(viewer, '/api/teams')).body as Array<{ id: string; default_space_id: string | null }>;
    const one = async (team: string) => (await call(viewer, `/api/teams/${team}`)).body.team.default_space_id;
    return [listed.find((team) => team.id === T.led)!.default_space_id, await one(T.led), listed.find((team) => team.id === T.room)!.default_space_id, await one(T.room)];
  };
  assert.deepEqual(await roomOf(guest), [null, null, roomA, roomA]);
  assert.deepEqual(await roomOf(member), [roomB, roomB, roomA, roomA]);
  assert.equal((await call(guest, `/api/teams/${T.led}`, 'PATCH', { color: '#654321' })).body.default_space_id, null);
  const inAssistant = async (viewer: string) => textOf(await humanTeamList({ include_archived: true, limit: 100 }, mcp(viewer)))
    + textOf(await humanTeamGet({ team_id: T.led }, mcp(viewer))) + textOf(await humanTeamContext({ team_id: T.led }, mcp(viewer)));
  const forGuest = await inAssistant(guest);
  answers.push(['team tools', forGuest]);
  assert.deepEqual([forGuest.includes(roomA), forGuest.includes(roomB)], [true, false]);
  assert.ok((await inAssistant(member)).includes(roomB));
});

test('teams: a guest’s own AI app and the native cards follow the same rule', { skip }, async () => {
  const list = textOf(await humanTeamList({ include_archived: true, limit: 100 }, mcp(guest)));
  answers.push(['team_list', list]);
  for (const key of ['led', 'mine', 'room'] as const) assert.ok(list.includes(T[key]), key);
  for (const key of ['other', 'noRoom', 'privateHere'] as const) {
    for (const read of [humanTeamGet, humanTeamContext]) {
      const shown = textOf(await read({ team_id: T[key] }, mcp(guest)));
      assert.ok(!shown.includes(hidden) && !shown.includes(handle(teamNames[key])), `${read.name} ${key}`);
    }
    assert.equal(await resolveNativeTeamDisplay({ org_id: org, user_id: guest } as never, T[key]), null, key);
  }
  assert.equal((await resolveNativeTeamDisplay({ org_id: org, user_id: guest } as never, T.room))?.label, teamNames.room);
  const forMember = textOf(await humanTeamList({ include_archived: true, limit: 100 }, mcp(member)));
  for (const team of Object.values(T)) assert.ok(forMember.includes(team));
  assert.equal((await resolveNativeTeamDisplay({ org_id: org, user_id: member } as never, T.noRoom))?.label, teamNames.noRoom);
});

test('teams: in a room with a guest an agent names only teams the guest gets too', { skip }, async () => {
  const shown = async (readerIds: string[], narrowReaderIds: string[]) => keysOf(T, await db.select({ id: teams.id }).from(teams).where(and(
    eq(teams.org_id, org), teamVisibleToAudienceSql({
      orgId: org, conversationId: roomA, askerId: member, shared: true, readerIds, narrowReaderIds, agentProjectScopes: [],
    } as DeftyAudience))));
  assert.deepEqual(await shown([member, guest], [guest]), ['mine', 'room', 'led'].sort());
  assert.deepEqual(await shown([member, agent], [agent]), ['led', 'noRoom', 'other', 'room']);
});

test('groups: a guest gets the groups they are in, not one that someone of their room is in', { skip }, async () => {
  assert.deepEqual(keysOf(U, (await call(guest, '/api/groups')).body), ['mine']);
  assert.equal((await call(guest, `/api/groups/${U.mine}`)).status, 200);
  for (const key of ['staff', 'other'] as const) await sameAsMissing((group) => `/api/groups/${group}`, U[key]);
  assert.deepEqual(keysOf(U, (await call(member, '/api/groups')).body), ['mine', 'other', 'staff']);
  assert.equal((await call(member, `/api/groups/${U.other}`)).status, 200);
});

test('tags: a guest gets the tags on what they can see, in the list and in every search', { skip }, async () => {
  const list = (await call(guest, '/api/tags')).body as Array<{ id: string; count: number }>;
  assert.deepEqual(keysOf(G, list), ['a', 'both', 'task']);
  assert.equal(list.find((tag) => tag.id === G.both)!.count, 1);
  for (const text of [seen, hidden, '-tag-']) {
    const expected = text === hidden ? [] : ['a', 'both', 'task'];
    assert.deepEqual(keysOf(G, (await call(guest, `/api/tags/search?q=${text}`)).body), expected, text);
    assert.deepEqual(keysOf(G, (await call(guest, `/api/search?q=${encodeURIComponent(`#${text}`)}`)).body.tags), expected, text);
  }
  assert.deepEqual((await call(guest, `/api/tags/${G.b}/entities`)).body, (await call(guest, `/api/tags/${randomUUID()}/entities`)).body);
  assert.deepEqual(keysOf(G, (await call(member, '/api/tags')).body), ['a', 'b', 'both', 'task', 'unused']);
  assert.deepEqual(keysOf(G, (await call(member, `/api/search?q=${encodeURIComponent(`#${hidden}`)}`)).body.tags), ['b', 'unused']);
  assert.deepEqual(keysOf(G, (await call(member, `/api/tags/search?q=${hidden}`)).body), ['b', 'unused']);
});

test('tags: a guest’s search finds theirs among many others, by name and by no other order', { skip }, async () => {
  const search = async (text: string) => ((await call(guest, `/api/search?q=${encodeURIComponent(`#${text}`)}`)).body.tags as Array<{ name: string }>).map((tag) => tag.name);
  const many = `${seen}-many`, names = ['f', 'e', 'd', 'c', 'b', 'a'].map((letter) => `${many}-${letter}`);
  try {
    // Six the guest is not told of are made first; the one they see comes last.
    for (const name of names) await c.query('INSERT INTO tags (id, org_id, name) VALUES (gen_random_uuid()::text, $1, $2)', [org, name]);
    assert.deepEqual(await search(many), []);
    const show = (name: string) => c.query(`INSERT INTO entity_tags (id, org_id, tag_id, entity_type, entity_id)
      SELECT gen_random_uuid()::text, $1, id, 'message', $3 FROM tags WHERE org_id = $1 AND name = $2`, [org, name, messageA]);
    await show(names[0]!);
    assert.deepEqual(await search(many), [names[0]]);
    for (const name of names.slice(1)) await show(name);
    assert.deepEqual(await search(many), [...names].reverse().slice(0, 5), 'the first five by name, whichever was made first');
    // A sign that stands for "anything" in a pattern is only itself.
    for (const text of ['%', '_', '\\']) assert.deepEqual(await search(`${many}${text}`), [], text);
  } finally {
    await c.query('DELETE FROM entity_tags WHERE org_id = $1 AND tag_id IN (SELECT id FROM tags WHERE org_id = $1 AND name LIKE $2)', [org, `${many}-%`]);
    await c.query('DELETE FROM tags WHERE org_id = $1 AND name LIKE $2', [org, `${many}-%`]);
  }
});

test('tags: a guest’s search does the same work whether the text is the name of a hidden tag or of none', { skip }, async () => {
  const pool = db.$client;
  const plain = pool.query;
  const asked: string[] = [];
  const statements = async (viewer: string, path: string) => {
    asked.length = 0;
    const answer = await call(viewer, path);
    assert.equal(answer.status, 200, path);
    // The other parts of a search differ by the words of the text; none of them reads a tag's name.
    return asked.filter((one) => /(?:from|join) "?(?:entity_)?tags\b/i.test(one)).sort();
  };
  // Each statement with how many values it was given; the text itself is one of them.
  pool.query = function (this: typeof pool, ...args: any[]) {
    const [statement, values] = args;
    asked.push(`${typeof statement === 'string' ? statement : statement.text} (${(values ?? statement.values ?? []).length})`);
    return (plain as any).apply(this, args);
  } as typeof pool.query;
  try {
    for (const path of [(text: string) => `/api/tags/search?q=${text}`, (text: string) => `/api/search?q=${encodeURIComponent(`#${text}`)}`]) {
      const none = await statements(guest, path(`${run}-no-such-tag`));
      assert.ok(none.length > 0, 'the statements are seen');
      for (const text of [tagNames.b, tagNames.unused, hidden, tagNames.a]) assert.deepEqual(await statements(guest, path(text)), none, text);
    }
  } finally {
    pool.query = plain;
  }
});

test('labels: a saved view answers a guest alike for a hidden label and one that is not there', { skip }, async () => {
  const rows = (viewer: string, label_ids: string[]) => queryTaskViewRows(org, viewer, {
    v: 1, project_id: null, filters: { label_ids }, sort: { by: 'priority', dir: 'asc' }, columns: ['status'], limit: 50,
  } as never);
  const names = async (viewer: string, label_ids: string[]) => (await rows(viewer, label_ids)).map((row) => row.id);
  assert.deepEqual(await names(guest, [L.a]), [taskA]);
  for (const label of [L.b, L.deleted, L.unused]) {
    assert.deepEqual(await names(guest, [label]), await names(guest, [randomUUID()]), label);
    assert.deepEqual(await names(guest, [L.a, label]), await names(guest, [L.a, randomUUID()]), label);
  }
  assert.deepEqual(await names(member, [L.b]), [taskB]);
});

test('labels: a guest gets the labels on tasks they can see', { skip }, async () => {
  assert.deepEqual(keysOf(L, (await call(guest, '/api/tasks/labels')).body), ['a', 'both']);
  assert.deepEqual(keysOf(L, (await call(member, '/api/tasks/labels')).body), ['a', 'b', 'both', 'deleted', 'unused']);
  const dataset = DATASETS.find((entry) => entry.path === 'data/labels.jsonl')!;
  const exported = async (user_id: string, role: 'member' | 'guest') => (await db.execute(dataset.query({ orgId: org, scope: { kind: 'member', user_id, role } }))).rows as Array<{ id: string }>;
  assert.deepEqual(keysOf(L, await exported(guest, 'guest')), ['a', 'both']);
  assert.equal((await exported(member, 'member')).length, 5);
});

test('labels: a hidden one can’t be put on a task by its id, in any way', { skip }, async () => {
  for (const key of ['b', 'deleted'] as const) {
    const answersTo = async (label: string) => [
      await call(guest, `/api/tasks/${taskA}/labels`, 'POST', { label_id: label }),
      await call(guest, `/api/tasks/${taskA}`, 'PATCH', { label_ids: [L.a, L.both, label] }),
      await call(guest, '/api/tasks/bulk', 'PATCH', { task_ids: [taskA], updates: { add_label_ids: [label] } }),
      await call(guest, '/api/tasks/bulk', 'PATCH', { task_ids: [taskA], updates: { remove_label_ids: [label] } }),
    ];
    const there = await answersTo(L[key]);
    assert.deepEqual(there.map((answer) => answer.status), [404, 400, 400, 400], key);
    assert.deepEqual(there, await answersTo(randomUUID()), key);
  }
  const { rows } = await c.query('SELECT label_id FROM task_labels WHERE task_id = $1', [taskA]);
  assert.deepEqual(rows.map((row) => row.label_id).sort(), [L.a, L.both].sort());
});

test('labels: a guest still makes a label and puts it on their task', { skip }, async () => {
  const made = await call(guest, '/api/tasks/labels', 'POST', { name: `${seen} label made`, color: '#010203' });
  assert.equal(made.status, 201);
  assert.ok((await call(guest, `/api/tasks/${taskA}/labels`, 'POST', { label_id: made.body.id })).status < 300);
  assert.ok((await call(guest, '/api/tasks/labels')).body.some((label: { id: string }) => label.id === made.body.id));
  assert.equal((await call(guest, `/api/tasks/${taskA}/labels/${made.body.id}`, 'DELETE')).status, 200);
});

test('labels: Defty puts a label on a guest’s task by its name without giving one away', { skip }, async () => {
  const add = (user: string, label_name: string) => executeActionDirect('add_label', { task_identifier: taskA, label_name }, org, user, null, 'auto');
  const onTask = async () => (await c.query('SELECT l.id, l.name FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = $1', [taskA])).rows as Array<{ id: string; name: string }>;
  const start = await onTask();
  try {
    // A name is a name, not a pattern: neither for a guest nor for a member.
    for (const user of [guest, member]) {
      const pattern = await add(user, `%${hidden}%`);
      assert.ok(pattern.success, pattern.error ?? '');
      assert.ok(!(await onTask()).some((label) => (Object.values(L) as string[]).includes(label.id) && !start.some((row) => row.id === label.id)), user);
    }
    // The name of a hidden label makes the guest one of their own.
    assert.ok((await add(guest, labelNames.b)).success);
    assert.ok(!(await onTask()).some((label) => label.id === L.b));
    assert.ok((await add(member, labelNames.b)).success);
    assert.ok((await onTask()).some((label) => label.id === L.b), 'a member gets the label there is');
  } finally {
    await c.query('DELETE FROM task_labels WHERE task_id = $1 AND NOT label_id = ANY($2::text[])', [taskA, start.map((row) => row.id)]);
    await c.query('DELETE FROM labels WHERE org_id = $1 AND NOT id = ANY($2::text[])', [org, Object.values(L)]);
  }
});

test('labels: an import by a guest does not say that a hidden label exists', { skip }, async () => {
  const file = Buffer.from(`Title,Labels\r\nImported,"${labelNames.b}"\r\n`);
  const newLabels = async (userId: string) => (await checkTaskImport({ orgId: org, userId }, file, { project_id: projectA, columns: ['title', 'labels'] })).counts.new_labels;
  assert.equal(await newLabels(guest), 1, 'told as a new label');
  assert.equal(await newLabels(member), 0, 'a member’s import uses the one there is');
});

test('tags: a hidden one answers a guest only who gives its name, and the answer does not say it was there', { skip }, async () => {
  const put = { entity_type: 'message', entity_id: messageA2 };
  await sameAsMissing((tag) => `/api/tags/${tag}/apply`, G.b, 'POST', put);
  await sameAsMissing((tag) => `/api/tags/${tag}/apply`, G.b, 'POST', { ...put, name: `${seen}-other` });
  const fresh = `${seen}-tag-new`;
  const made = await call(guest, '/api/tags', 'POST', { name: fresh, color: '#010203' });
  const again = await call(guest, '/api/tags', 'POST', { name: tagNames.b, color: '#010203' });
  answers.pop(); // it says the name the guest gave
  assert.deepEqual([again.status, Object.keys(again.body).sort(), again.body.color], [made.status, Object.keys(made.body).sort(), made.body.color]);
  assert.equal(again.body.id, G.b);
  const unlike = (tag: { id: string; name: string }) => ({ ...tag, id: '', name: '' });
  try {
    // By their ids alone the new one and the one that was there answer alike.
    await sameAsMissing((tag) => `/api/tags/${tag}/apply`, made.body.id, 'POST', put);
    for (const tag of [made.body, again.body]) {
      assert.equal((await call(guest, `/api/tags/${tag.id}/apply`, 'POST', { ...put, name: tag.name })).status, 200, tag.name);
      answers.pop(); // it has the id the guest gave
    }
    assert.ok((await c.query('SELECT 1 FROM entity_tags WHERE tag_id = $1 AND entity_id = $2', [G.b, messageA2])).rowCount);
    // Now that both are on the guest's message, no list says which was there: not by colour, not by age.
    for (const path of ['/api/tags', `/api/tags/entity/message/${messageA2}`, '/api/tags/search?q=-tag-', `/api/search?q=${encodeURIComponent('#-tag-')}`]) {
      const { body } = await call(guest, path);
      answers.pop(); // it has the name the guest gave
      const rows = (Array.isArray(body) ? body : body.tags) as Array<{ id: string; name: string }>;
      const [one, other] = [made.body.id, G.b].map((tag) => rows.find((row) => row.id === tag)!);
      assert.ok(one && other, path);
      assert.deepEqual(unlike(one!), unlike(other!), path);
    }
  } finally {
    await c.query('DELETE FROM entity_tags WHERE org_id = $1 AND entity_id = $2', [org, messageA2]);
    await c.query('DELETE FROM tags WHERE org_id = $1 AND name = $2', [org, fresh]);
  }
  const forMember = await call(member, '/api/tags', 'POST', { name: tagNames.b, color: '#010203' });
  assert.deepEqual([forMember.status, forMember.body.id, forMember.body.color], [200, G.b, '#445566']);
  assert.equal((await call(member, `/api/tags/${G.b}/apply`, 'POST', put)).status, 200);
  await c.query('DELETE FROM entity_tags WHERE org_id = $1 AND entity_id = $2', [org, messageA2]);
});

test('no answer to a guest held a name or an id of a hidden one', { skip }, () => {
  assert.ok(answers.length > 40);
  const hiddenIds = [L.b, L.deleted, L.unused, G.b, G.unused, T.other, T.noRoom, T.privateHere, U.staff, U.other, roomB];
  for (const [label, text] of answers) {
    assert.ok(!text.includes(hidden), `${label}: ${text.slice(0, 300)}`);
    for (const hiddenId of hiddenIds) assert.ok(!text.includes(hiddenId), `${label} has the id ${hiddenId}`);
  }
});

test('when the guest leaves the room, its names are gone too', { skip }, async () => {
  await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [roomA, guest]);
  try {
    assert.deepEqual(keysOf(T, (await call(guest, '/api/teams')).body), ['led', 'mine']);
    assert.deepEqual((await call(guest, '/api/tags')).body, []);
    assert.deepEqual((await call(guest, '/api/tasks/labels')).body, []);
    assert.deepEqual((await call(guest, `/api/search?q=${encodeURIComponent(`#${seen}`)}`)).body.tags, []);
  } finally {
    await c.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [roomA, guest]);
  }
});
