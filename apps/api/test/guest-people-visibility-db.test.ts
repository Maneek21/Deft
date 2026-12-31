// A guest sees only the people who share at least one space with them, and no
// email address but their own. Owners, admins and members are unchanged. A
// removed member is not found by people search, by anyone. (SFX1 item 1.)
//
// The guest's session and MCP token both claim role 'member': only the
// org_members row makes them a guest, so every check below proves the role is
// read from the database.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setupSocket } from '../src/socket.js';
import { peopleViewer } from '../src/lib/people-visibility.js';
import { memberRoutes } from '../src/routes/members.js';
import { searchRoutes } from '../src/routes/search.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { groupRoutes } from '../src/routes/groups.js';
import { teamRoutes } from '../src/routes/teams.js';
import { dailyNoteRoutes } from '../src/routes/daily-notes.js';
import { managerRoutes } from '../src/routes/manager.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { agentRoutes } from '../src/routes/agent.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { sendMessage } from '../src/lib/mcp-tools/writes.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { searchNativeMentions, resolveNativeMentions } from '../src/lib/native-mentions.js';
import { nativeMentionRef } from '@deft/shared';
import { memberList } from '../src/lib/mcp-tools/members.js';
import {
  humanAgentEmployeeGet,
  humanAgentEmployeeList,
  humanTaskUpdate,
  humanMemberGet,
  humanMemberList,
  humanMessagesRecent,
  humanPlatformContext,
  humanResolveMember,
  humanResolveTargets,
  humanSpaceGet,
  humanTaskGet,
  humanTeamGet,
  humanTeamList,
  humanTeamWorkload,
  type HumanToolContext,
} from '../src/lib/mcp-tools/human.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), sharer = randomUUID(), stranger = randomUUID();
const guest = randomUUID(), removed = randomUUID(), friend = randomUUID(), archivedPal = randomUUID();
const agentUser = randomUUID(), agentEmployee = randomUUID();
// An agent no guest shares a space with.
const hiddenAgentUser = randomUUID(), hiddenAgentEmployee = randomUUID();
const sharedRoom = randomUUID(), privateRoom = randomUUID(), strangerRoom = randomUUID();
const dmRoom = randomUUID(), archivedRoom = randomUUID(), otherOrgRoom = randomUUID();
const group = randomUUID(), team = randomUUID(), project = randomUUID(), task = randomUUID(), note = randomUUID();
const noteDrive = randomUUID(), noteDocument = randomUUID();
// [id, name, org role, active, kind]
const people: Array<[string, string, string, boolean, 'human' | 'agent']> = [
  [owner, 'Olive Owner', 'owner', true, 'human'],
  [admin, 'Ada Admin', 'admin', true, 'human'],
  [sharer, 'Sam Sharer', 'member', true, 'human'],
  [stranger, 'Stella Stranger', 'member', true, 'human'],
  [guest, 'Gus Guest', 'guest', true, 'human'],
  [removed, 'Remy Removed', 'member', false, 'human'],
  [friend, 'Stella Friend', 'member', true, 'human'],
  [archivedPal, 'Archie Pal', 'member', true, 'human'],
  [agentUser, 'Agatha Agent', 'guest', true, 'agent'],
  [hiddenAgentUser, 'Hector Agent', 'member', true, 'agent'],
];
const emailOf = (id: string) => `gpv-${run}-${id}@test.local`;
const nameOf = (id: string) => `${people.find(([pid]) => pid === id)![1]} ${run}`;

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Guest People', $2), ($3, 'Other Workspace', $4)`,
    [org, `guest-people-${run}`, otherOrg, `guest-people-other-${run}`]);
  for (const [id, , role, active, kind] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, $4, $5, 'hash')`,
      [id, emailOf(id), nameOf(id), kind, kind === 'agent']);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
      [org, id, role, active]);
  }
  // The agent is a BYOA employee an owner made a guest.
  await c.query(`INSERT INTO agent_employees (id, org_id, user_id, slug, name, system_prompt, is_byoa, trust_level, runtime_kind, role, created_by)
    VALUES ($1, $2, $3, $4, 'Agatha Agent', 'test', true, 'standard', 'custom_mcp', 'custom', $5)`, [agentEmployee, org, agentUser, `gpv-agent-${run}`, owner]);
  await c.query(`INSERT INTO agent_employees (id, org_id, user_id, slug, name, system_prompt, is_byoa, trust_level, runtime_kind, role, created_by)
    VALUES ($1, $2, $3, $4, 'Hector Agent', 'test', true, 'standard', 'custom_mcp', 'custom', $5)`, [hiddenAgentEmployee, org, hiddenAgentUser, `gpv-hidden-agent-${run}`, owner]);
  // In another workspace the guest and Stella share a room: that must not
  // make Stella visible to the guest here.
  for (const id of [guest, stranger]) {
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [otherOrg, id]);
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES
      ($1, $7, 'gpv shared', 'private', $8, false), ($2, $7, 'gpv owner room', 'private', $8, false),
      ($3, $7, 'gpv stranger room', 'public', $8, false), ($4, $7, 'gpv dm', 'dm', $9, false),
      ($5, $7, 'gpv archived', 'private', $8, true), ($6, $10, 'gpv elsewhere', 'private', $11, false)`,
  [sharedRoom, privateRoom, strangerRoom, dmRoom, archivedRoom, otherOrgRoom, org, owner, guest, otherOrg, stranger]);
  for (const [room, user] of [
    [sharedRoom, guest], [sharedRoom, admin], [sharedRoom, sharer], [sharedRoom, removed], [sharedRoom, agentUser],
    [privateRoom, owner], [privateRoom, stranger], [privateRoom, sharer],
    [strangerRoom, stranger], [strangerRoom, owner],
    [dmRoom, guest], [dmRoom, friend],
    [archivedRoom, guest], [archivedRoom, archivedPal],
    [otherOrgRoom, guest], [otherOrgRoom, stranger],
  ]) {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  }
  await c.query(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, 'gpv hello')`, [org, sharedRoom, sharer]);
  await c.query(`INSERT INTO user_groups (id, org_id, name, handle, created_by) VALUES ($1, $2, 'gpv group', $3, $4)`, [group, org, `gpv-${run}`, owner]);
  for (const user of [guest, sharer, stranger, owner]) {
    await c.query(`INSERT INTO user_group_members (id, group_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [group, user]);
  }
  await c.query(`INSERT INTO teams (id, org_id, name, handle, visibility, lead_user_id, created_by, default_space_id) VALUES ($1, $2, 'gpv team', $3, 'org', $4, $4, $5)`,
    [team, org, `gpv-team-${run}`, stranger, sharedRoom]);
  for (const [user, role] of [[stranger, 'lead'], [sharer, 'member']]) {
    await c.query(`INSERT INTO team_members (id, org_id, team_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [org, team, user, role]);
  }
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'gpv project', $3, $4)`, [project, org, `G${run.slice(0, 4).toUpperCase()}`, owner]);
  // The project belongs to the guest's room, so the guest sees its task (a
  // guest sees only the tasks of their projects: guest-task-visibility-db.test.ts).
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, sharedRoom]);
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id) VALUES ($1, $2, $3, 1, 'gpv task', $4, $5)`,
    [task, org, project, stranger, sharer]);
  await c.query(`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, 'gpv comment')`, [org, task, stranger]);
  await c.query(`INSERT INTO notes (id, org_id, user_id, title) VALUES ($1, $2, $3, 'gpv note')`, [note, org, guest]);
  await c.query(`INSERT INTO note_shares (id, note_id, shared_with_user_id, permission) VALUES (gen_random_uuid()::text, $1, $2, 'view')`, [note, sharer]);
  // The notes move (F14): the guest's note is a document in their My drive; the old share list points there (F15).
  await c.query(`INSERT INTO drives (id, org_id, name, kind, owner_user_id, created_by) VALUES ($1, $2, 'My drive', 'personal', $3, $3)`, [noteDrive, org, guest]);
  await c.query(`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'user', $3, 'full')`,
    [org, noteDrive, guest]);
  await c.query(`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by)
    VALUES ($1, $2, $3, 'gpv note', '{"type":"doc","content":[{"type":"paragraph"}]}'::jsonb, $4)`, [noteDocument, org, noteDrive, guest]);
  await c.query(`INSERT INTO note_document_map (id, org_id, source_type, source_id, target_type, target_id)
    VALUES (gen_random_uuid()::text, $1, 'note', $2, 'document', $3)`, [org, note, noteDocument]);
});

after(async () => {
  const all = people.map(([id]) => id);
  await c.query(`DELETE FROM oneone_preps WHERE org_id = $1`, [org]).catch(() => {});
  for (const table of ['note_document_map', 'document_shares', 'documents', 'drive_members', 'drives']) {
    await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]).catch(() => {});
  }
  await c.query(`DELETE FROM note_shares WHERE note_id = $1`, [note]);
  await c.query(`DELETE FROM notes WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM task_comments WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM task_activity WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM tasks WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM project_spaces WHERE project_id = $1`, [project]);
  await c.query(`DELETE FROM projects WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM team_members WHERE team_id = $1`, [team]);
  await c.query(`DELETE FROM teams WHERE id = $1`, [team]);
  await c.query(`DELETE FROM user_group_members WHERE group_id = $1`, [group]);
  await c.query(`DELETE FROM user_groups WHERE id = $1`, [group]);
  await c.query(`DELETE FROM messages WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))`, [[org, otherOrg]]);
  await c.query(`DELETE FROM spaces WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await c.query(`DELETE FROM agent_employees WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [all]);
  await c.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, otherOrg]]);
  await c.end();
});

// The session claims 'member' for the guest; only org_members says guest.
const sessionRole = (viewer: string) => (viewer === guest ? 'member' : people.find(([id]) => id === viewer)![2]);

function app(viewer: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    ctx.set('user', { id: viewer, org_id: org, email: emailOf(viewer), sid: 's', role: sessionRole(viewer) } as never);
    await next();
  });
  hono.route('/api/members', memberRoutes);
  hono.route('/api/search', searchRoutes);
  hono.route('/api/spaces', spaceRoutes);
  hono.route('/api/groups', groupRoutes);
  hono.route('/api/teams', teamRoutes);
  hono.route('/api/daily-notes', dailyNoteRoutes);
  hono.route('/api/manager', managerRoutes);
  hono.route('/api/tasks', taskRoutes);
  hono.route('/api/agent', agentRoutes);
  hono.route('/api/agent-employees', agentEmployeeRoutes);
  return hono;
}

async function call(viewer: string, path: string, init?: { method: string; body?: unknown }) {
  const res = await app(viewer).request(path, init ? {
    method: init.method,
    headers: { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  } : undefined);
  return { status: res.status, body: await res.json() as any };
}
const get = (viewer: string, path: string) => call(viewer, path);

const mcp = (viewer: string): HumanToolContext => ({
  org_id: org,
  user_id: viewer,
  role: sessionRole(viewer) as HumanToolContext['role'],
  scopes: ['read:workspace', 'read:tasks', 'read:messages'],
});
const parse = (result: { content: Array<{ text: string }>; isError?: boolean }) => JSON.parse(result.content[0]!.text);
// A person's id: `user_id` where a row has its own id (team and group members), else `id`.
const personId = (row: { id?: string; user_id?: string }) => row.user_id ?? row.id;
const known = new Set(people.map(([id]) => id));
const ids = (rows: Array<{ id?: string; user_id?: string }>) => rows.map(personId).filter((id): id is string => known.has(id!)).sort();
const sorted = (...list: string[]) => [...list].sort();

const GUEST_SEES = sorted(guest, admin, sharer, friend, archivedPal, agentUser);
const MEMBER_SEES = sorted(owner, admin, sharer, stranger, guest, friend, archivedPal, agentUser, hiddenAgentUser);

function assertGuestEmails(rows: Array<{ id?: string; user_id?: string; email?: string | null }>, self = guest) {
  for (const row of rows) {
    const id = personId(row);
    if (id === self) assert.equal(row.email, emailOf(self), 'the viewer sees their own email');
    else assert.equal(row.email, null, `no email for ${id}`);
  }
}

test('GET /api/members: a guest sees only people sharing a space (a room, a DM, an archived room), without emails', async () => {
  const res = await get(guest, '/api/members');
  assert.equal(res.status, 200);
  assert.deepEqual(ids(res.body), GUEST_SEES);
  assertGuestEmails(res.body);
  assert.equal(res.body.some((row: any) => row.id === stranger), false, 'a room shared in another workspace does not count');
});

test('GET /api/members: members and admins are unchanged', async () => {
  for (const viewer of [sharer, admin, owner]) {
    const res = await get(viewer, '/api/members');
    assert.equal(res.status, 200);
    assert.deepEqual(ids(res.body), MEMBER_SEES, viewer);
    for (const row of res.body.filter((r: any) => known.has(r.id))) assert.equal(row.email, emailOf(row.id));
  }
});

test('GET /api/members/directory: a guest sees only people sharing a space, without emails', async () => {
  const guestView = await get(guest, '/api/members/directory');
  assert.equal(guestView.status, 200);
  assert.deepEqual(ids(guestView.body.members), GUEST_SEES);
  assertGuestEmails(guestView.body.members);
  assert.deepEqual(guestView.body.invites, []);

  const memberView = await get(sharer, '/api/members/directory');
  assert.deepEqual(ids(memberView.body.members), MEMBER_SEES);
  const adminView = await get(admin, '/api/members/directory');
  assert.deepEqual(ids(adminView.body.members), sorted(...MEMBER_SEES, removed), 'admins still see removed members');
  assert.equal(adminView.body.members.find((m: any) => m.id === stranger).email, emailOf(stranger));

  // How many AI apps and keys someone has rises when they connect one, for whichever customer: a guest is told only their own.
  const keyCounts = (stats: object) => ['active_mcp_tokens', 'active_api_keys', 'active_oauth_grants'].filter((name) => name in stats).length;
  for (const member of guestView.body.members) assert.equal(keyCounts(member.stats), member.id === guest ? 3 : 0, member.name);
  for (const member of memberView.body.members) assert.equal(keyCounts(member.stats), 3, member.name);
  for (const [viewer, id, count] of [[guest, sharer, 0], [guest, guest, 3], [sharer, guest, 3]] as const) {
    assert.equal(keyCounts((await get(viewer, `/api/members/${id}/detail`)).body.member.stats), count);
  }
});

test('GET /api/members/:id and /:id/detail: a guest reaches only people sharing a space', async () => {
  const visible = await get(guest, `/api/members/${sharer}`);
  assert.equal(visible.status, 200);
  assert.equal(visible.body.email, null);
  assert.equal((await get(guest, `/api/members/${guest}`)).body.email, emailOf(guest));
  assert.equal((await get(guest, `/api/members/${friend}`)).status, 200, 'shared through a DM');
  assert.equal((await get(guest, `/api/members/${archivedPal}`)).status, 200, 'shared through an archived room');
  for (const hidden of [stranger, owner, removed, randomUUID()]) {
    const one = await get(guest, `/api/members/${hidden}`);
    assert.equal(one.status, 404, hidden);
    assert.deepEqual(one.body, { error: 'Member not found', code: 'NOT_FOUND' }, 'a hidden person answers like an unknown id');
    assert.equal((await get(guest, `/api/members/${hidden}/detail`)).status, 404, hidden);
  }

  const detail = await get(guest, `/api/members/${sharer}/detail`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.member.email, null);
  assert.deepEqual(detail.body.spaces.map((s: any) => s.id), [sharedRoom], 'only the spaces the guest shares');

  const memberView = await get(admin, `/api/members/${stranger}`);
  assert.equal(memberView.status, 200);
  assert.equal(memberView.body.email, emailOf(stranger));
  const memberDetail = await get(sharer, `/api/members/${stranger}/detail`);
  assert.equal(memberDetail.status, 200);
  assert.equal(memberDetail.body.member.email, emailOf(stranger));
  assert.equal(memberDetail.body.spaces.length, 2);
});

test('people search: removed members are absent for everyone; a guest finds only shared-space people by name', async () => {
  const search = async (viewer: string, q: string) => {
    const res = await get(viewer, `/api/search?q=${encodeURIComponent(q)}`);
    assert.equal(res.status, 200);
    return res.body.people as Array<{ id: string; email: string | null }>;
  };
  for (const viewer of [owner, admin, sharer, guest]) {
    assert.deepEqual(ids(await search(viewer, nameOf(removed))), [], `removed member hidden from ${viewer}`);
    assert.deepEqual(ids(await search(viewer, emailOf(removed))), [], `removed member email hidden from ${viewer}`);
  }
  assert.deepEqual(ids(await search(guest, nameOf(sharer))), [sharer]);
  assert.equal((await search(guest, nameOf(sharer)))[0]!.email, null);
  assert.deepEqual(ids(await search(guest, nameOf(stranger))), []);
  assert.deepEqual(ids(await search(guest, emailOf(sharer))), [], 'a guest cannot search by email');
  assert.deepEqual(ids(await search(sharer, nameOf(stranger))), [stranger]);
  const byEmail = await search(owner, emailOf(stranger));
  assert.deepEqual(ids(byEmail), [stranger]);
  assert.equal(byEmail[0]!.email, emailOf(stranger));
});

test('a guest cannot make a hidden person visible: DMs, room adds and note shares answer like an unknown id', async () => {
  const unknown = randomUUID();
  const dmHidden = await call(guest, '/api/spaces', { method: 'POST', body: { name: 'dm', type: 'dm', user_ids: [stranger] } });
  const dmUnknown = await call(guest, '/api/spaces', { method: 'POST', body: { name: 'dm', type: 'dm', user_ids: [unknown] } });
  assert.equal(dmHidden.status, 400);
  assert.deepEqual(dmHidden, dmUnknown);
  const groupHidden = await call(guest, '/api/spaces', { method: 'POST', body: { name: 'g', type: 'group_dm', user_ids: [sharer, stranger] } });
  assert.deepEqual(groupHidden, dmUnknown);
  assert.equal((await get(guest, `/api/members/${stranger}`)).status, 404, 'still hidden');

  const addHidden = await call(guest, `/api/spaces/${sharedRoom}/members`, { method: 'POST', body: { user_id: stranger } });
  const addUnknown = await call(guest, `/api/spaces/${sharedRoom}/members`, { method: 'POST', body: { user_id: unknown } });
  assert.equal(addHidden.status, 404);
  assert.deepEqual(addHidden, addUnknown);

  const shareHidden = await call(guest, `/api/daily-notes/${note}/shares`, { method: 'POST', body: { user_id: stranger } });
  const shareUnknown = await call(guest, `/api/daily-notes/${note}/shares`, { method: 'POST', body: { user_id: unknown } });
  // Sharing a note is gone (410, F15); the answer is the same whoever is named.
  assert.equal(shareHidden.status, 410);
  assert.deepEqual(shareHidden, shareUnknown);
  // The old share list lives on the document now (F15 fix round 1): it points the guest there and names nobody.
  const shares = await get(guest, `/api/daily-notes/${note}/shares`);
  assert.equal(shares.status, 410);
  assert.equal(shares.body.code, 'NOTES_MOVED');
  assert.equal(shares.body.document_id, noteDocument, 'the guest can open their own note\'s document');
  assert.ok(!JSON.stringify(shares.body).includes(nameOf(sharer)) && !JSON.stringify(shares.body).includes(nameOf(stranger)));

  // A member is unchanged: the DM with Stella is created.
  const memberDm = await call(sharer, '/api/spaces', { method: 'POST', body: { name: 'dm', type: 'dm', user_ids: [stranger] } });
  assert.equal(memberDm.status, 201);
  await c.query(`DELETE FROM space_members WHERE space_id = $1`, [memberDm.body.id]);
  await c.query(`DELETE FROM spaces WHERE id = $1`, [memberDm.body.id]);
});

test('space members, group members and team members follow the same rule', async () => {
  const room = await get(guest, `/api/spaces/${sharedRoom}/members`);
  assert.equal(room.status, 200);
  assertGuestEmails(room.body);
  const roomForAdmin = await get(admin, `/api/spaces/${sharedRoom}/members`);
  assert.equal(roomForAdmin.body.find((m: any) => m.id === sharer).email, emailOf(sharer));

  const groupForGuest = await get(guest, `/api/groups/${group}`);
  assert.equal(groupForGuest.status, 200);
  assert.deepEqual(ids(groupForGuest.body.members), sorted(guest, sharer));
  assertGuestEmails(groupForGuest.body.members);
  assert.deepEqual(ids((await get(sharer, `/api/groups/${group}`)).body.members), sorted(guest, sharer, stranger, owner));

  const teamForGuest = await get(guest, `/api/teams/${team}`);
  assert.equal(teamForGuest.status, 200);
  assert.equal(teamForGuest.body.lead, null, 'a lead the guest shares no space with is not shown');
  assert.equal(teamForGuest.body.team.lead_user_id, null, '... nor their id');
  assert.equal(teamForGuest.body.team.created_by, null);
  assert.deepEqual(ids(teamForGuest.body.members), [sharer]);
  assertGuestEmails(teamForGuest.body.members);
  const listed = (await get(guest, '/api/teams')).body.find((row: any) => row.id === team);
  assert.equal(listed.lead_user_id, null);
  const teamForMember = await get(sharer, `/api/teams/${team}`);
  assert.equal(teamForMember.body.lead.email, emailOf(stranger));
  assert.equal(teamForMember.body.team.lead_user_id, stranger);
  assert.deepEqual(ids(teamForMember.body.members), sorted(stranger, sharer));
});

test('MCP member_list, member_get and resolve_member follow the rule', async () => {
  const guestList = parse(await humanMemberList({}, mcp(guest)));
  assert.deepEqual(ids(guestList), GUEST_SEES);
  assertGuestEmails(guestList);
  assert.deepEqual(ids(parse(await humanMemberList({ query: emailOf(sharer) }, mcp(guest)))), [], 'no email matching for a guest');
  const listForMember = parse(await humanMemberList({}, mcp(sharer)));
  assert.deepEqual(ids(listForMember), MEMBER_SEES);
  assert.equal(listForMember.find((m: any) => m.id === stranger).email, emailOf(stranger));

  const got = parse(await humanMemberGet({ user_id: sharer }, mcp(guest)));
  assert.equal(got.id, sharer);
  assert.equal(got.email, null);
  assert.equal((await humanMemberGet({ user_id: stranger }, mcp(guest))).isError, true);
  assert.equal((await humanMemberGet({ email: emailOf(sharer) }, mcp(guest))).isError, true, 'no lookup by email for a guest');
  assert.equal(parse(await humanMemberGet({ email: emailOf(stranger) }, mcp(sharer))).id, stranger);

  const resolvedForGuest = parse(await humanResolveMember({ query: nameOf(stranger) }, mcp(guest)));
  assert.equal(JSON.stringify(resolvedForGuest).includes(stranger), false, 'the stranger is not a candidate');
  const sam = parse(await humanResolveMember({ query: nameOf(sharer) }, mcp(guest)));
  assert.equal(sam.selected.id, sharer);
  assert.equal(JSON.stringify(sam).includes(emailOf(sharer)), false);
  assert.equal(parse(await humanResolveMember({ query: nameOf(stranger) }, mcp(sharer))).selected.id, stranger);

  const targets = parse(await humanResolveTargets({ members: [nameOf(stranger)] }, mcp(guest)));
  assert.equal(JSON.stringify(targets).includes(stranger), false);
});

test('MCP platform_context, team tools, task_get and messages_recent follow the rule', async () => {
  const context = parse(await humanPlatformContext({}, mcp(guest)));
  assert.deepEqual(ids(context.teammates), GUEST_SEES);
  assertGuestEmails(context.teammates);

  const teamView = parse(await humanTeamGet({ team_id: team }, mcp(guest)));
  assert.deepEqual(ids(teamView.members), [sharer]);
  assertGuestEmails(teamView.members);
  assert.equal(teamView.team.lead_name, null);
  assert.equal(teamView.team.lead_user_id, null);
  const listed = parse(await humanTeamList({}, mcp(guest))).teams.find((row: any) => row.id === team);
  assert.equal(listed.lead_user_id, null);
  assert.deepEqual(ids(parse(await humanTeamGet({ team_id: team }, mcp(sharer))).members), sorted(stranger, sharer));

  const workload = parse(await humanTeamWorkload({}, mcp(guest)));
  assert.deepEqual(ids(workload.workload), sorted(guest, admin, sharer, friend, archivedPal));
  assert.deepEqual(ids(parse(await humanTeamWorkload({}, mcp(sharer))).workload),
    sorted(owner, admin, sharer, stranger, guest, friend, archivedPal));

  const taskView = parse(await humanTaskGet({ task_id: task }, mcp(guest)));
  assert.equal(taskView.task.assignee_email, null);
  assert.equal(taskView.task.created_by_email, null);
  assert.ok(taskView.recent_comments.length > 0);
  for (const comment of taskView.recent_comments) assert.equal(comment.user_email, null);
  assert.equal(parse(await humanTaskGet({ task_id: task }, mcp(sharer))).task.created_by_email, emailOf(stranger));

  const forGuest = parse(await humanMessagesRecent({ space_id: sharedRoom }, mcp(guest)));
  const message = forGuest.messages.find((m: any) => m.user_id === sharer);
  assert.ok(message, 'the guest reads the shared room');
  assert.equal(message.user_email, null);
  const forMember = parse(await humanMessagesRecent({ space_id: sharedRoom }, mcp(sharer)));
  assert.equal(forMember.messages.find((m: any) => m.user_id === sharer).user_email, emailOf(sharer));
});

test('MCP task_get leaves out a comment that is deleted', async () => {
  const read = async (person: string) => (parse(await humanTaskGet({ task_id: task }, mcp(person))).recent_comments as any[]).map((comment) => comment.content);
  const before = await read(sharer);
  await c.query(`INSERT INTO task_comments (id, org_id, task_id, user_id, content, is_deleted) VALUES (gen_random_uuid()::text, $1, $2, $3, 'gpv deleted comment', true)`, [org, task, stranger]);
  assert.ok(before.length > 0);
  for (const person of [sharer, guest]) assert.deepEqual(await read(person), before);
});

test('an agent employee an owner made a guest sees people as a guest does', async () => {
  const listed = parse(await memberList({ caller_employee_slug: `gpv-agent-${run}` }, {
    org_id: org, employee_id: agentEmployee, employee_slug: `gpv-agent-${run}`, trust_level: 'standard',
  } as never));
  assert.deepEqual(ids(listed), sorted(agentUser, guest, admin, sharer));
  assertGuestEmails(listed, agentUser);
});

test('native mentions: a guest finds and resolves only people sharing a space', async () => {
  const found = async (viewer: string, query: string) => (await searchNativeMentions({ orgId: org, userId: viewer }, query))
    .filter((p: any) => p.ref.resource_type === 'person' && p.state === 'available').map((p: any) => p.ref.resource_id);
  assert.deepEqual(await found(guest, `Stella`), [friend]);
  assert.deepEqual((await found(sharer, `Stella`)).sort(), sorted(friend, stranger));
  const [resolvedHidden] = await resolveNativeMentions({ orgId: org, userId: guest }, [nativeMentionRef('person', stranger)]);
  const [resolvedUnknown] = await resolveNativeMentions({ orgId: org, userId: guest }, [nativeMentionRef('person', randomUUID())]);
  assert.equal(resolvedHidden!.state, 'unavailable');
  assert.equal(resolvedUnknown!.state, 'unavailable');
});

test('Defty, asked by a guest: search_members filters before matching, and people analytics are refused', async () => {
  const forGuest = await executeToolCall('search_members', { query: nameOf(stranger) }, org, guest);
  assert.equal(forGuest.result.code, 'MEMBER_NOT_FOUND');
  assert.deepEqual(forGuest.result.matches, []);
  // Hidden "Stella Stranger" and visible "Stella Friend": the guest gets Stella Friend, not an ambiguity.
  const stella = await executeToolCall('search_members', { query: 'Stella' }, org, guest);
  assert.equal(stella.result.member.id, friend);
  assert.equal((await executeToolCall('search_members', { query: 'Stella' }, org, sharer)).result.code, 'MEMBER_AMBIGUOUS');
  assert.equal((await executeToolCall('search_members', { query: nameOf(stranger) }, org, sharer)).result.member.id, stranger);

  for (const tool of ['get_team_workload', 'get_user_activity', 'get_workload_balance', 'find_expert', 'get_team_dynamics',
    'get_team_performance', 'analyze_skills_gap', 'list_agent_employees', 'get_agent_economics']) {
    const refused = await executeToolCall(tool, { user_name: 'Stella', topic: 'launch' }, org, guest);
    assert.equal(refused.result.code, 'NOT_AVAILABLE_TO_GUESTS', tool);
  }
  const forMember = await executeToolCall('get_user_activity', { user_name: nameOf(stranger) }, org, sharer)
    .catch((error: unknown) => ({ result: { thrown: String(error) } as Record<string, unknown> }));
  assert.notEqual((forMember.result as { code?: string }).code, 'NOT_AVAILABLE_TO_GUESTS');
});

test('1:1 prep: a guest is refused the same way for any report; a report from another workspace is "member not found"', async () => {
  // Release 164 (006): 1:1 prep is for managers, so a guest gets Defty's
  // refusal before any report is looked up, and learns nothing about who exists.
  const fromGuest = await call(guest, '/api/manager/oneone-prep', { method: 'POST', body: { report_id: sharer } });
  assert.equal(fromGuest.status, 403);
  const fromGuestUnknown = await call(guest, '/api/manager/oneone-prep', { method: 'POST', body: { report_id: randomUUID() } });
  assert.deepEqual(fromGuest, fromGuestUnknown);
  const outsider = await call(admin, '/api/manager/oneone-prep', { method: 'POST', body: { report_id: randomUUID() } });
  assert.equal(outsider.status, 404);
});

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

test('presence: a guest is told only about people who share a space with them; members about everyone', async () => {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const tokens: Record<string, string> = { guest, sharer, stranger, owner };
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (token: string) => {
      const id = tokens[token];
      if (!id) throw new Error('unknown token');
      return { id, org_id: org, email: emailOf(id), sid: `gpv-${token}`, exp } as never;
    },
    // The role comes from org_members, as in production.
    requireMembership: async (_org: string, userId: string) => ({ role: people.find(([id]) => id === userId)![2] }) as never,
    getSpaceAccess: async () => undefined,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const clients: any[] = [];
  const open = async (token: string) => {
    const client = connectSocket(`http://127.0.0.1:${port}`, { auth: { token }, transports: ['websocket'], reconnection: false });
    clients.push(client);
    const events: Array<{ event: string; data: any }> = [];
    client.onAny((event: string, data: unknown) => events.push({ event, data }));
    const init = await new Promise<Array<{ user_id: string }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`presence:init timed out for ${token}`)), 5_000);
      client.once('presence:init', (value: Array<{ user_id: string }>) => { clearTimeout(timer); resolve(value); });
    });
    return { client, events, init };
  };
  const onlineSeen = (events: Array<{ event: string; data: any }>, id: string) =>
    events.some((e) => e.event === 'presence:update' && e.data?.user_id === id);
  try {
    const watchingGuest = await open('guest');
    const watchingMember = await open('owner');
    await open('sharer');
    await open('stranger');
    const deadline = Date.now() + 5_000;
    while (!(onlineSeen(watchingMember.events, sharer) && onlineSeen(watchingMember.events, stranger)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(onlineSeen(watchingMember.events, stranger), 'a member sees everyone come online');
    assert.ok(onlineSeen(watchingGuest.events, sharer), 'the guest sees a person they share a space with');
    assert.equal(onlineSeen(watchingGuest.events, stranger), false, 'the guest is not told about a hidden person');
    assert.equal(onlineSeen(watchingGuest.events, owner), false);

    const lateGuest = await open('guest');
    const listed = lateGuest.init.map((entry) => entry.user_id);
    assert.ok(listed.includes(sharer));
    assert.equal(listed.includes(stranger), false, 'presence:init omits hidden people');
    assert.equal(listed.includes(owner), false);
    const lateMember = await open('sharer');
    assert.ok(lateMember.init.map((entry) => entry.user_id).includes(stranger));
  } finally {
    for (const client of clients) client.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
});

test('a guest cannot assign a hidden person, or start a conversation with a hidden agent; the agent list follows the rule', async () => {
  const unknown = randomUUID();
  const assignHidden = await call(guest, `/api/tasks/${task}/assignees`, { method: 'POST', body: { user_id: stranger } });
  const assignUnknown = await call(guest, `/api/tasks/${task}/assignees`, { method: 'POST', body: { user_id: unknown } });
  assert.equal(assignHidden.status, 400);
  assert.deepEqual(assignHidden, assignUnknown);
  const patchHidden = await call(guest, `/api/tasks/${task}`, { method: 'PATCH', body: { assignee_id: stranger } });
  const patchUnknown = await call(guest, `/api/tasks/${task}`, { method: 'PATCH', body: { assignee_id: unknown } });
  assert.equal(patchHidden.status, 400);
  assert.deepEqual(patchHidden, patchUnknown);
  // The task's current assignee re-sent with an edit is no change, even when the guest cannot see them.
  await c.query(`UPDATE tasks SET assignee_id = $1 WHERE id = $2`, [stranger, task]);
  const keep = await call(guest, `/api/tasks/${task}`, { method: 'PATCH', body: { assignee_id: stranger, title: 'gpv task edited' } });
  assert.equal(keep.status, 200, 're-sending a hidden current assignee is not a reassignment');
  await c.query(`UPDATE tasks SET assignee_id = $1, title = 'gpv task' WHERE id = $2`, [sharer, task]);

  const talkHidden = await call(guest, '/api/agent/conversations', { method: 'POST', body: { agent_employee_id: hiddenAgentEmployee } });
  const talkUnknown = await call(guest, '/api/agent/conversations', { method: 'POST', body: { agent_employee_id: randomUUID() } });
  assert.equal(talkHidden.status, 404);
  assert.deepEqual(talkHidden, talkUnknown);

  const agentsForGuest = await get(guest, '/api/agent-employees');
  assert.equal(agentsForGuest.status, 200);
  const listedAgents = agentsForGuest.body.map((row: any) => row.id).filter((id: string) => [agentEmployee, hiddenAgentEmployee].includes(id));
  assert.deepEqual(listedAgents, [agentEmployee]);
  assert.equal((await get(guest, `/api/agent-employees/${hiddenAgentEmployee}`)).status, 404);
  const agentsForMember = (await get(sharer, '/api/agent-employees')).body.map((row: any) => row.id);
  assert.ok(agentsForMember.includes(hiddenAgentEmployee));
});

test('a guest gets an agent without where else it works and for whom, and no template saved from one', async () => {
  const elsewhere = [privateRoom, strangerRoom, project, stranger, team, owner, 'gpv secret'];
  await c.query(`UPDATE agent_employees SET space_ids = $2, project_ids = $3, mcp_connection_ids = $4, trigger_subscriptions = $4, connection_notes = 'gpv secret',
    heartbeat_config = '{"note":"gpv secret"}', heartbeat_overrides = $5 WHERE id = $1`,
  [agentEmployee, [sharedRoom, privateRoom], [project], ['gpv secret'], JSON.stringify({
    note: 'gpv secret', access_profile: { owner_user_id: owner, visibility: 'custom', allowed_user_ids: [stranger], allowed_team_ids: [team] },
  })]);
  const saved = `gpv saved template ${run}`, builtIn = `gpv built in ${run}`;
  for (const [name, of] of [[saved, org], [builtIn, null]]) {
    await c.query(`INSERT INTO agent_employee_templates (id, org_id, slug, name, version, role, description, soul_md, agents_md, user_md_template, tools_md, default_tools, model_recommendation)
      VALUES ($1, $2, $3, $4, '1.0.0', 'custom', 'gpv', '', '', '', '', '{}', 'x')`, [randomUUID(), of, `gpv-${randomUUID()}`, name]);
  }
  try {
    for (const path of ['/api/agent-employees', '/api/agent-employees?expand=stats', '/api/agent-employees?expand=sidebar', `/api/agent-employees/${agentEmployee}`]) {
      const seen = async (viewer: string) => {
        const { status, body } = await get(viewer, path);
        assert.equal(status, 200, path);
        return Array.isArray(body) ? body.find((row: any) => row.id === agentEmployee) : body;
      };
      const forGuest = await seen(guest);
      assert.equal(forGuest.name, 'Agatha Agent', path);
      for (const what of elsewhere) assert.ok(!JSON.stringify(forGuest).includes(what), `${path}: ${what}`);
      for (const count of ['invoke_summary', 'resource_summary']) assert.equal(count in (forGuest.access_profile ?? {}), false, `${path}: ${count}`);
      // How much it does, and when: mostly for others. Whether it is connected is shown.
      for (const field of ['daily_action_count', 'daily_action_reset_at', 'daily_cost_cents', 'last_work_outcome_at', 'updated_at', 'last_turn_at', 'recent_turn_count_24h', 'avg_latency_ms_24h']) {
        assert.equal(field in forGuest, false, `${path}: ${field}`);
      }
      assert.ok('last_mcp_call_at' in forGuest, path);
      const forMember = await seen(sharer);
      assert.deepEqual(forMember.space_ids, [sharedRoom, privateRoom], path);
      assert.equal(forMember.daily_action_count, 0, path);
      assert.ok(forMember.access_profile, path);
    }
    const templates = async (viewer: string) => (await get(viewer, '/api/agent-employees/templates')).body as Array<{ name: string }>;
    const [forGuest, forMember] = [await templates(guest), await templates(sharer)].map((list) => [saved, builtIn].filter((name) => list.some((row) => row.name === name)));
    assert.deepEqual([forGuest, forMember], [[builtIn], [saved, builtIn]]);
  } finally {
    await c.query('DELETE FROM agent_employee_templates WHERE name = ANY($1::text[])', [[saved, builtIn]]);
    await c.query(`UPDATE agent_employees SET space_ids = NULL, project_ids = NULL, mcp_connection_ids = NULL, trigger_subscriptions = NULL, connection_notes = NULL,
      heartbeat_config = NULL, heartbeat_overrides = NULL WHERE id = $1`, [agentEmployee]);
  }
});

test('a guest is told who an agent is and whether it works, and nothing of how it is set up or what was written about it', async () => {
  const words = 'gpv own words';
  await c.query(`UPDATE agent_employees SET expertise_description = $2, starter_prompts = ARRAY[$2], byoa_model_info = $2, unhealthy = true, unhealthy_reason = $2,
    certification_status = 'verified', heartbeat_enabled = true, last_mcp_call_at = '2026-01-02T10:00:00Z', last_heartbeat_at = '2026-01-02T11:00:00Z',
    last_verified_at = '2026-01-01T10:00:00Z' WHERE id = $1`, [agentEmployee, words]);
  await c.query(`INSERT INTO team_members (id, org_id, team_id, user_id) VALUES (gen_random_uuid()::text, $1, $2, $3)`, [org, team, agentUser]);
  await c.query(`INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, created_by) VALUES (gen_random_uuid()::text, $1, $2, 'agent_employee', $3, $4)`, [org, team, agentEmployee, owner]);
  const names = ['id', 'org_id', 'user_id', 'name', 'slug', 'avatar_url', 'role', 'job_title', 'runtime_kind', 'is_active', 'is_deleted', 'created_at', 'url',
    'personal_agent', 'management', 'access_profile', 'disabled_tools', 'pending_action_count'];
  const health = ['unhealthy', 'certification_status', 'channel_status', 'channel_has_error', 'last_mcp_call_at'];
  const others = (row: object, known: string[]) => Object.keys(row).filter((field) => !known.includes(field));
  try {
    const listed = (rows: any) => (Array.isArray(rows) ? rows.find((row: any) => row.id === agentEmployee) : rows);
    const inList = async (viewer: string) => [
      ...await Promise.all(['', '?expand=stats', '?expand=sidebar', `/${agentEmployee}`].map(async (path) => listed((await get(viewer, `/api/agent-employees${path}`)).body))),
      listed(parse(await humanAgentEmployeeList({ include_paused: true }, mcp(viewer)))), parse(await humanAgentEmployeeGet({ employee_id: agentEmployee }, mcp(viewer))),
    ];
    for (const [i, row] of (await inList(guest)).entries()) {
      assert.deepEqual(others(row, [...names, ...health]), [], `place ${i}`);
      assert.deepEqual(others(row.access_profile ?? {}, ['preset', 'owner_name']), [], `place ${i}`);
      assert.equal(JSON.stringify(row).includes(words), false, `place ${i}`);
      assert.deepEqual([row.name, row.unhealthy, row.certification_status], ['Agatha Agent', true, 'verified'], `place ${i}`);
    }
    // One time for all contact, the latest, where the row had more than one.
    for (const row of (await inList(guest)).slice(0, 4)) assert.equal(row.last_mcp_call_at, '2026-01-02T11:00:00.000Z');
    for (const row of await inList(sharer)) assert.equal(row.unhealthy_reason, words);
    // Of the tools switched off, only that it just posts.
    for (const [off, told] of [[[words], []], [[words, 'deft:post-messages-only'], ['deft:post-messages-only']]]) {
      await c.query('UPDATE agent_employees SET disabled_tools = $2 WHERE id = $1', [agentEmployee, off]);
      for (const [i, row] of (await inList(guest)).slice(0, 4).entries()) assert.deepEqual(row.disabled_tools, told, `place ${i}`);
      for (const row of (await inList(sharer)).slice(0, 4)) assert.deepEqual(row.disabled_tools, off);
    }
    await c.query('UPDATE agent_employees SET disabled_tools = NULL WHERE id = $1', [agentEmployee]);
    // Whom to name in a message: whether it is there now, not how it is woken.
    const toName = async (viewer: string) => (await get(viewer, '/api/members')).body.find((row: any) => row.id === agentUser);
    const [forGuest, forMember] = [await toName(guest), await toName(sharer)];
    assert.deepEqual([forGuest.agent_is_active, forGuest.agent_channel_connected, 'agent_wake_mode' in forGuest], [true, false, false]);
    assert.equal(typeof forMember.agent_wake_mode, 'string');

    // Beside people and in a team: who it is. How it is doing stands in the agent list.
    const besidePeople = async (viewer: string) => {
      const inTeam = parse(await humanTeamGet({ team_id: team }, mcp(viewer)));
      return [(await get(viewer, '/api/members/directory')).body.members.find((row: any) => row.id === agentUser)?.agent, (await get(viewer, `/api/members/${agentUser}/detail`)).body.member?.agent,
        inTeam.members.find((row: any) => row.user_id === agentUser)?.agent, inTeam.resources.find((row: any) => row.resource_id === agentEmployee)?.metadata];
    };
    for (const [i, agent] of (await besidePeople(guest)).entries()) {
      assert.ok(agent, `place ${i}`);
      assert.deepEqual(others(agent, names), [], `place ${i}`);
      assert.equal(agent.is_active, true, `place ${i}`);
    }
    for (const agent of await besidePeople(sharer)) assert.deepEqual([agent.trust_level, agent.unhealthy], ['standard', true]);

    // The answer to handing it a task.
    await c.query('UPDATE agent_employees SET unhealthy = false WHERE id = $1', [agentEmployee]);
    await c.query('UPDATE users SET agent_employee_id = $2 WHERE id = $1', [agentUser, agentEmployee]);
    await c.query('UPDATE tasks SET assignee_id = $2 WHERE id = $1', [task, agentUser]);
    const handed = await call(guest, `/api/tasks/${task}/agent-handoff`, { method: 'POST' });
    assert.equal(handed.status, 200, JSON.stringify(handed.body));
    assert.deepEqual(others(handed.body.employee, [...names, ...health]), []);
  } finally {
    await c.query('UPDATE tasks SET assignee_id = $2 WHERE id = $1', [task, sharer]);
    await c.query('UPDATE users SET agent_employee_id = NULL WHERE id = $1', [agentUser]);
    await c.query("DELETE FROM job_queue WHERE org_id = $1 AND name = 'agent-employee-task'", [org]);
    await c.query('DELETE FROM agent_actions WHERE org_id = $1 AND agent_employee_id = $2', [org, agentEmployee]);
    await c.query('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [team, agentUser]);
    await c.query('DELETE FROM team_resources WHERE team_id = $1 AND resource_id = $2', [team, agentEmployee]);
    await c.query(`UPDATE agent_employees SET expertise_description = NULL, starter_prompts = NULL, byoa_model_info = NULL, unhealthy = false, unhealthy_reason = NULL, disabled_tools = NULL,
      certification_status = 'draft', heartbeat_enabled = false, last_mcp_call_at = NULL, last_heartbeat_at = NULL, last_verified_at = NULL WHERE id = $1`, [agentEmployee]);
  }
});

test('whether an agent has a key is not for a guest; a deleted agent is answered to a guest like an unknown id', async () => {
  const row = async (viewer: string) => (await get(viewer, '/api/agent-employees?expand=stats')).body.find((one: any) => one.id === agentEmployee);
  const [forGuest, forMember] = [await row(guest), await row(sharer)];
  assert.equal(forMember.has_key, false);
  assert.ok('certification_status' in forGuest, 'the guest may use this agent');
  assert.equal('has_key' in forGuest, false);

  const unknown = await get(guest, `/api/agent-employees/${randomUUID()}`);
  assert.equal(unknown.status, 404);
  assert.equal((await get(guest, `/api/agent-employees/${agentEmployee}`)).status, 200);
  await c.query('UPDATE agent_employees SET is_active = false, is_deleted = true WHERE id = $1', [agentEmployee]);
  try {
    assert.deepEqual(await get(guest, `/api/agent-employees/${agentEmployee}`), unknown);
    for (const page of ['turns', 'turns/none/receipt', 'activity']) {
      assert.deepEqual(await get(guest, `/api/agent-employees/${agentEmployee}/${page}`), unknown, page);
    }
    for (const body of [{ name: 'Mine' }, { trust_level: 'autonomous' }]) {
      assert.deepEqual(await call(guest, `/api/agent-employees/${agentEmployee}`, { method: 'PATCH', body }), unknown, Object.keys(body)[0]);
    }
    for (const viewer of [guest, sharer]) {
      assert.deepEqual(ids(parse(await humanSpaceGet({ space_id: sharedRoom }, mcp(viewer))).members), sorted(guest, admin, sharer, removed), 'the people of a room, as the room shows them');
    }
    for (const viewer of [sharer, owner]) assert.equal((await get(viewer, `/api/agent-employees/${agentEmployee}`)).body.is_deleted, true, 'its pages say that it was removed');
  } finally {
    await c.query('UPDATE agent_employees SET is_active = true, is_deleted = false WHERE id = $1', [agentEmployee]);
  }
});

test('an agent comes with the name of the person who owns it, for whoever may see that person', async () => {
  const ownerSeenBy = async (viewer: string, path: string) => {
    const { body } = await get(viewer, path);
    return (Array.isArray(body) ? body.find((row: any) => row.id === agentEmployee) : body).access_profile.owner_name;
  };
  for (const path of ['/api/agent-employees', '/api/agent-employees?expand=stats', `/api/agent-employees/${agentEmployee}`]) {
    assert.equal(await ownerSeenBy(sharer, path), nameOf(owner), `${path}: a member`);
    assert.equal(await ownerSeenBy(guest, path), null, `${path}: a guest who shares no room with the owner`);
  }
  // Somebody who has left the workspace is not named as the owner.
  await c.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, owner]);
  try {
    assert.equal(await ownerSeenBy(sharer, `/api/agent-employees/${agentEmployee}`), null);
  } finally {
    await c.query('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [org, owner]);
  }
});

test('an agent an owner made a guest cannot message a hidden person: answered like an unknown id', async () => {
  const ctx = { org_id: org, employee_id: agentEmployee, employee_slug: `gpv-agent-${run}`, trust_level: 'standard' } as never;
  const hidden = await sendMessage({ content: 'hi', target: { user_id: stranger } } as never, ctx);
  const unknown = await sendMessage({ content: 'hi', target: { user_id: randomUUID() } } as never, ctx);
  assert.equal(hidden.isError, true);
  assert.deepEqual(hidden, unknown);
});

test('MCP task_update, agent_employee_list/get and idempotent replays follow the rule', async () => {
  const writer = (viewer: string): HumanToolContext => ({ ...mcp(viewer), scopes: ['read:workspace', 'read:tasks', 'write:tasks'] });
  const hidden = await humanTaskUpdate({ task_id: task, patch: { assignee_id: stranger } }, writer(guest));
  const unknown = await humanTaskUpdate({ task_id: task, patch: { assignee_id: randomUUID() } }, writer(guest));
  assert.equal(hidden.isError, true);
  assert.deepEqual(hidden, unknown);

  const agents = parse(await humanAgentEmployeeList({ include_paused: true }, mcp(guest))).map((row: any) => row.id);
  assert.ok(agents.includes(agentEmployee));
  assert.equal(agents.includes(hiddenAgentEmployee), false);
  assert.equal((await humanAgentEmployeeGet({ employee_id: hiddenAgentEmployee }, mcp(guest))).isError, true);
  assert.ok(parse(await humanAgentEmployeeList({ include_paused: true }, mcp(sharer))).some((row: any) => row.id === hiddenAgentEmployee));

  // How much an agent did today and may do, and when it worked, is for others than a guest of a room it is in.
  await c.query('UPDATE agent_employees SET daily_action_count = 7, max_daily_actions = 50, daily_action_reset_at = now(), last_work_outcome_at = now() WHERE id = $1', [agentEmployee]);
  const agentTold = async (viewer: string) => {
    const listed = parse(await humanAgentEmployeeList({ include_paused: true }, mcp(viewer))).find((row: any) => row.id === agentEmployee);
    const one = parse(await humanAgentEmployeeGet({ employee_id: agentEmployee }, mcp(viewer)));
    return { count: one.daily_action_count, limit: one.max_daily_actions, worked: [listed, one].map((row) => typeof row.last_work_outcome_at), names: [listed.name, one.name] };
  };
  const names = ['Agatha Agent', 'Agatha Agent'];
  assert.deepEqual(await agentTold(guest), { count: undefined, limit: undefined, worked: ['undefined', 'undefined'], names });
  for (const viewer of [sharer, admin, owner]) assert.deepEqual(await agentTold(viewer), { count: 7, limit: 50, worked: ['string', 'string'], names });

  // A result stored while Stella Friend was a member is not repeated to her as a guest.
  const key = `gpv-replay-${run}`;
  const first = await humanTaskUpdate({ task_id: task, patch: { priority: 'p1' }, idempotency_key: key }, writer(friend));
  assert.notEqual(first.isError, true, first.content[0]!.text);
  assert.ok(first.content[0]!.text.includes(task));
  await c.query(`UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2`, [org, friend]);
  try {
    const replayed = parse(await humanTaskUpdate({ task_id: task, patch: { priority: 'p1' }, idempotency_key: key }, writer(friend)));
    assert.equal(replayed.status, 'already_completed');
    assert.equal(JSON.stringify(replayed).includes(sharer), false, 'no stored assignee id is repeated');
  } finally {
    await c.query(`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, friend]);
  }
  // A guest's own replay is a receipt too: what they saw then may be hidden now.
  const guestKey = `gpv-guest-replay-${run}`;
  assert.notEqual((await humanTaskUpdate({ task_id: task, patch: { priority: 'p2' }, idempotency_key: guestKey }, writer(guest))).isError, true);
  assert.equal(parse(await humanTaskUpdate({ task_id: task, patch: { priority: 'p2' }, idempotency_key: guestKey }, writer(guest))).status, 'already_completed');
  // Re-sending only the current assignee over MCP is not refused and writes nothing at all.
  const before = (await c.query(`SELECT updated_at FROM tasks WHERE id = $1`, [task])).rows[0].updated_at.getTime();
  const unchanged = await humanTaskUpdate({ task_id: task, patch: { assignee_id: ` ${sharer} ` } }, writer(guest));
  assert.notEqual(unchanged.isError, true, unchanged.content[0]!.text);
  assert.equal((await c.query(`SELECT updated_at FROM tasks WHERE id = $1`, [task])).rows[0].updated_at.getTime(), before);
  await c.query(`UPDATE tasks SET priority = 'p2' WHERE id = $1`, [task]);
});

test('no membership row: a person gets the guest view; an agent employee keeps the view it had', async () => {
  const loneAgent = randomUUID(), loneEmployee = randomUUID(), lonePerson = randomUUID();
  await c.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'gpv lone agent'), ($3, $4, 'gpv lone person')`,
    [loneAgent, `gpv-lone-agent-${run}@test.local`, lonePerson, `gpv-lone-person-${run}@test.local`]);
  await c.query(`INSERT INTO agent_employees (id, org_id, user_id, slug, name, system_prompt, is_byoa, trust_level, runtime_kind, role, created_by)
    VALUES ($1, $2, $3, $4, 'gpv lone agent', 'test', true, 'standard', 'custom_mcp', 'custom', $5)`, [loneEmployee, org, loneAgent, `gpv-lone-${run}`, owner]);
  try {
    assert.equal((await peopleViewer(org, loneAgent)).guest, false, 'an agent employee of the workspace without a membership row');
    assert.equal((await peopleViewer(org, lonePerson)).guest, true, 'a person without a membership row');
    assert.equal((await peopleViewer(org, agentUser)).guest, true, 'an agent whose role is guest');
    assert.equal((await peopleViewer(org, sharer)).guest, false);
  } finally {
    await c.query(`DELETE FROM agent_employees WHERE id = $1`, [loneEmployee]);
    await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[loneAgent, lonePerson]]);
  }
});
