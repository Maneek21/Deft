/**
 * An agent someone may not use. The lists that offer agents say whom to ask,
 * and so does one line to the sender alone after a message, a comment or an
 * assignment the agent will not act on: the same words everywhere, naming the
 * agent's owner only to someone who may see them, and nobody else who may use
 * the agent.
 *
 *   pnpm --filter @deft/api test test/agent-access-hint-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import type { ToolResult } from '../src/lib/mcp-tools/types.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';

let fx: DrivesFixture;
let closeDb: () => Promise<void>;
let dana = '';
let omar = '';
let gus = '';
/** Dana's private agent. */
let robin = '';
/** The admin's private agent. Gus shares a room with it and none with the admin. */
let scout = '';
/** Everyone may use it. */
let open = '';
let robinEmployee = '';
let project = '';
let dm = '';
const ROBIN = 'Robin won’t respond. Ask Dana for access.';
/** The same agent on Dana's own Claude Code. There is no access to ask for. */
const PERSONAL = 'Robin answers only Dana.';
const NOT_GIVEN = { error: PERSONAL, code: 'FORBIDDEN', reason: 'invoke_not_allowed' };

const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const call = async (as: string, method: string, path: string, body?: unknown) => {
  const response = await fx.request(as, method, path, body);
  return { status: response.status, json: await response.json() as any };
};
const at = (id: string) => nativeMentionToken(nativeMentionRef('person', id));
const events = async () => Number((await q('SELECT count(*) AS n FROM agent_channel_events WHERE org_id = $1', [fx.orgId])).rows[0].n)
  + Number((await q(`SELECT count(*) AS n FROM job_queue WHERE org_id = $1 AND name LIKE 'agent-employee-%'`, [fx.orgId])).rows[0].n);

/** Robin runs on Dana's own Claude Code while the check runs, and is the shared agent again after it. */
async function whilePersonal(check: () => Promise<void>) {
  const { rows: [shared] } = await q('SELECT runtime_kind, heartbeat_overrides FROM agent_employees WHERE id = $1', [robinEmployee]);
  await q(`UPDATE agent_employees SET runtime_kind = 'claude_code', heartbeat_overrides = '{"access_policy":{"preset":"private"}}' WHERE id = $1`, [robinEmployee]);
  try {
    await check();
  } finally {
    await q('DELETE FROM agent_channel_connections WHERE agent_employee_id = $1', [robinEmployee]);
    await q('UPDATE agent_employees SET runtime_kind = $2, heartbeat_overrides = $3 WHERE id = $1',
      [robinEmployee, shared.runtime_kind, JSON.stringify(shared.heartbeat_overrides)]);
  }
}

before(async () => {
  if (options.skip) return;
  const [{ messageRoutes }, { taskRoutes }, { projectRoutes }, { memberRoutes }, { nativeMentionRoutes }, { documentCommentRoutes }] = await Promise.all([
    import('../src/routes/messages.js'), import('../src/routes/tasks.js'), import('../src/routes/projects.js'),
    import('../src/routes/members.js'), import('../src/routes/native-mentions.js'), import('../src/routes/document-comments.js'),
  ]);
  ({ closeDb } = await import('../src/lib/db.js'));
  fx = await setupDrivesFixture('access-hint', { routes: [
    { path: '/api/messages', app: messageRoutes }, { path: '/api/tasks', app: taskRoutes }, { path: '/api/projects', app: projectRoutes },
    { path: '/api/members', app: memberRoutes }, { path: '/api/native-mentions', app: nativeMentionRoutes },
    { path: '/api/documents/:id/comments', app: documentCommentRoutes },
  ] });
  ({ member: dana, member2: omar, guest: gus, agentUser: open } = fx.people);
  for (const [id, name] of [[dana, 'Dana'], [omar, 'Omar'], [gus, 'Gus'], [fx.people.admin, 'Alex'], [open, 'Ember']]) {
    await q('UPDATE users SET name = $2 WHERE id = $1', [id, name]);
  }
  await q(`UPDATE agent_employees SET name = 'Ember', slug = 'ember' WHERE user_id = $1`, [open]);
  const agent = async (name: string, owner: string) => {
    const employee = randomUUID();
    const user = await fx.addPerson({ kind: 'agent', agentEmployeeId: employee });
    await q('UPDATE users SET name = $2 WHERE id = $1', [user, name]);
    await q('UPDATE agent_employees SET name = $2, slug = $3, created_by = $4, heartbeat_overrides = $5 WHERE id = $1',
      [employee, name, name.toLowerCase(), owner, JSON.stringify({ access_policy: { preset: 'private', allowed_user_ids: [fx.people.owner], allowed_team_ids: [] } })]);
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, user]);
    return { user, employee };
  };
  ({ user: robin, employee: robinEmployee } = await agent('Robin', dana));
  ({ user: scout } = await agent('Scout', fx.people.admin));
  dm = randomUUID();
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'dm', 'dm', $3)`, [dm, fx.orgId, omar]);
  for (const user of [omar, robin]) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), dm, user]);
  project = randomUUID();
  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Launch', 'LCH', $3)`, [project, fx.orgId, dana]);
});

after(async () => {
  if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
  if (!fx) return;
  for (const table of ['agent_channel_events', 'agent_actions', 'document_comment_replies', 'document_comments', 'attention_events', 'attention_items',
    'notifications', 'job_queue', 'native_reference_states', 'native_create_requests', 'task_activity', 'task_comments', 'tasks', 'projects', 'messages']) {
    await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]).catch(() => undefined);
  }
  await fx.teardown();
  await closeDb();
});

test('the list of people and the mention search say whom to ask, only for an agent this person may not use', options, async () => {
  const hints = async (as: string) => {
    const members = (await call(as, 'GET', '/api/members')).json as Array<Record<string, any>>;
    const agent = members.find((member) => member.id === scout)!;
    assert.equal(agent.owner_left, as === fx.people.owner ? false : undefined);
    assert.equal(agent.owner_name, as === gus ? null : 'Alex', 'an owner hidden from a guest is still here');
    const found = (await call(as, 'GET', '/api/native-mentions/search?q=')).json.items as Array<Record<string, any>>;
    const listed = Object.fromEntries([robin, scout, open].map((id) => [id, members.find((member) => member.id === id)?.agent_ask_for_access]));
    const searched = Object.fromEntries([robin, scout, open].map((id) => [id, found.find((item) => item.ref.resource_id === id)?.ask_for_access]));
    assert.deepEqual(searched, listed, 'both lists say the same');
    assert.doesNotMatch(JSON.stringify([members, found]), /access_policy|allowed_user_ids/, 'who may use it is not told');
    return listed;
  };
  assert.deepEqual(await hints(omar), { [robin]: 'Ask Dana for access', [scout]: 'Ask Alex for access', [open]: undefined });
  assert.deepEqual(await hints(dana), { [robin]: undefined, [scout]: 'Ask Alex for access', [open]: undefined });
  assert.deepEqual(await hints(gus), { [robin]: 'Ask Dana for access', [scout]: 'Ask an admin for access', [open]: undefined },
    'a guest who shares no room with the owner is not given their name');
  await q("UPDATE org_members SET role='guest' WHERE org_id=$1 AND user_id=$2", [fx.orgId, dana]);
  try {
    assert.equal((await hints(omar))[robin], 'Ask an admin for access', 'a creator demoted to guest cannot grant access');
  } finally {
    await q("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2", [fx.orgId, dana]);
  }
  assert.deepEqual(await hints(fx.people.owner), { [robin]: undefined, [scout]: undefined, [open]: undefined }, 'a person allowed by name');
});

test('a guest or inactive creator is never named as someone who can grant access', options, async () => {
  try {
    for (const [role, active] of [['guest', true], ['member', false]]) {
      await q('UPDATE org_members SET role = $3, is_active = $4 WHERE org_id = $1 AND user_id = $2', [fx.orgId, dana, role, active]);
      const members = (await call(omar, 'GET', '/api/members')).json;
      const found = (await call(omar, 'GET', '/api/native-mentions/search?q=Robin')).json.items;
      assert.equal(members.find((item: { id: string }) => item.id === robin)?.agent_ask_for_access, 'Ask an admin for access');
      assert.equal(found[0]?.ask_for_access, 'Ask an admin for access');
    }
  } finally {
    await q("UPDATE org_members SET role = 'member', is_active = true WHERE org_id = $1 AND user_id = $2", [fx.orgId, dana]);
  }
});

test('a mention uses the active agent when an older, inactive agent shares the account', options, async () => {
  const current = randomUUID();
  await q('UPDATE agent_employees SET is_active = false WHERE org_id = $1 AND id = $2', [fx.orgId, robinEmployee]);
  try {
    await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_active, created_by)
      VALUES ($1, $2, $3, 'New Robin', 'new-robin', 'custom', 'Test', true, $4)`, [current, fx.orgId, robin, dana]);
    const found = (await call(omar, 'POST', '/api/native-mentions/resolve', { refs: [nativeMentionRef('person', robin)] })).json.items[0];
    assert.equal(found.state, 'available');
    assert.equal(found.ask_for_access, undefined);
  } finally {
    await q('DELETE FROM agent_employees WHERE org_id = $1 AND id = $2', [fx.orgId, current]);
    await q('UPDATE agent_employees SET is_active = true WHERE org_id = $1 AND id = $2', [fx.orgId, robinEmployee]);
  }
});

test('a paused agent keeps its name where it was mentioned, for those who may see it, and a removed one does not', options, async () => {
  const resolve = async (as: string, agent: string) => (await call(as, 'POST', '/api/native-mentions/resolve', { refs: [nativeMentionRef('person', agent)] })).json.items[0];
  const inTeam = async (seated: boolean) => seated
    ? q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, robin])
    : q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [fx.spaces.team, robin]);
  const active = [await resolve(omar, robin), await resolve(dana, robin), await resolve(gus, robin)];
  try {
    await q('UPDATE agent_employees SET is_active = false WHERE id = $1', [robinEmployee]);
    assert.deepEqual([await resolve(omar, robin), await resolve(dana, robin), await resolve(gus, robin)], active, 'the same as before the pause');
    assert.equal(active[0].label, 'Robin');
    const offered = (await call(omar, 'GET', '/api/native-mentions/search?q=Robin')).json.items;
    assert.deepEqual(offered, [], 'it is still not offered for a new mention');
    await inTeam(false);
    assert.equal((await resolve(gus, robin)).state, 'unavailable', 'a guest who shares no room with it');
    await inTeam(true);
    await q('UPDATE agent_employees SET is_deleted = true WHERE id = $1', [robinEmployee]);
    assert.deepEqual(await resolve(omar, robin), { ref: nativeMentionRef('person', robin), state: 'unavailable' });
  } finally {
    await q('UPDATE agent_employees SET is_active = true, is_deleted = false WHERE id = $1', [robinEmployee]);
  }
});

test('a mention already written says it for its reader, so nobody is offered to request work from it', options, async () => {
  const resolve = async (as: string) => (await call(as, 'POST', '/api/native-mentions/resolve', { refs: [nativeMentionRef('person', robin)] })).json.items[0];
  assert.equal((await resolve(omar)).ask_for_access, 'Ask Dana for access');
  assert.equal('ask_for_access' in await resolve(dana), false);
});

test("someone's own Claude, and an agent their own program runs: it answers only them, and nobody is sent to ask", options, () => whilePersonal(async () => {
  const said = async (as: string, agent: string) => (await call(as, 'POST', `/api/messages/${fx.spaces.team}`, { content: `${at(agent)} can you check this?` })).json.agent_access_notice;
  const listed = async (as: string, agent: string) => {
    const member = ((await call(as, 'GET', '/api/members')).json as any[]).find((row) => row.id === agent);
    const found = ((await call(as, 'GET', '/api/native-mentions/search?q=')).json.items as any[]).find((item) => item.ref.resource_id === agent);
    assert.equal(found?.ask_for_access, member.agent_ask_for_access, 'both lists say the same');
    return [member.agent_can_invoke, member.agent_ask_for_access];
  };
  assert.deepEqual(await listed(omar, robin), [false, 'Answers only Dana']);
  assert.equal(await said(omar, robin), 'Robin answers only Dana.');
  assert.deepEqual(await listed(dana, robin), [true, undefined]);

  await q(`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"workspace"}}' WHERE id = $1`, [robinEmployee]);
  assert.deepEqual(await listed(omar, robin), [false, 'Answers only Dana']);

  // On a shared runtime, the program on Dana's computer still refuses all but Dana.
  await q(`UPDATE agent_employees SET runtime_kind = 'custom_mcp' WHERE id = $1`, [robinEmployee]);
  assert.deepEqual(await listed(omar, robin), [true, undefined]);
  await q(`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, protocol_version, status, last_seen_at, metadata)
    VALUES ($1, $2, $3, 'claude_code', '2', 'connected', now(), $4)`,
  [randomUUID(), fx.orgId, robinEmployee, JSON.stringify({ worker_id: 'w', runtime_capabilities: ['personal_program_v1'] })]);
  assert.deepEqual(await listed(omar, robin), [false, 'Answers only Dana']);
  const heard = await events();
  assert.equal(await said(omar, robin), 'Robin answers only Dana.');
  assert.equal(await events(), heard, 'and it is not sent the message');
  const task = (await call(omar, 'POST', '/api/tasks', { title: 'Ask another person', project_id: project })).json;
  const added = await call(omar, 'POST', `/api/tasks/${task.id}/assignees`, { user_id: robin });
  assert.equal(added.status, 403, JSON.stringify(added.json));
  assert.equal(added.json.error, 'Robin answers only Dana.');
  assert.equal((await q('SELECT 1 FROM task_assignees WHERE task_id=$1 AND user_id=$2', [task.id, robin])).rowCount, 0);
  assert.deepEqual(await listed(dana, robin), [true, undefined]);
}));

test('a message in a room or a direct message: the sender is told, nobody else, and the agent hears nothing', options, async () => {
  const before = await events();
  const inRoom = await call(omar, 'POST', `/api/messages/${fx.spaces.team}`, { content: `${at(robin)} can you check this?` });
  assert.equal(inRoom.status, 201, JSON.stringify(inRoom.json));
  assert.equal(inRoom.json.agent_access_notice, ROBIN);
  const direct = await call(omar, 'POST', `/api/messages/${dm}`, { content: 'Are you there?' });
  assert.equal(direct.json.agent_access_notice, ROBIN);
  const typed = await call(omar, 'POST', `/api/messages/${fx.spaces.team}`, { content: '@robin please' });
  assert.equal(typed.json.agent_access_notice, ROBIN, 'typed, not picked');
  assert.equal(await events(), before, 'the agent was not told');
  const read = await call(dana, 'GET', `/api/messages/${fx.spaces.team}`);
  assert.doesNotMatch(JSON.stringify(read.json), /won’t respond|agent_access_notice/, 'nobody else reads the line');

  const both = await call(gus, 'POST', `/api/messages/${fx.spaces.team}`, { content: `${at(robin)} ${at(scout)} hello` });
  assert.deepEqual(both.json.agent_access_notice.split(/(?<=access\.) /).sort(), [ROBIN, 'Scout won’t respond. Ask an admin for access.']);

  const allowed = await call(omar, 'POST', `/api/messages/${fx.spaces.team}`, { content: `${at(open)} can you check this?` });
  assert.equal('agent_access_notice' in allowed.json, false, 'nothing to say about an agent they may use');
  assert.equal(await events(), before + 1);
});

test('a task comment and a document comment say the same line', options, async () => {
  const task = (await call(omar, 'POST', '/api/tasks', { title: 'Book the room', project_id: project })).json;
  const before = await events();
  const comment = await call(omar, 'POST', `/api/tasks/${task.id}/comments`, { content: `${at(robin)} what do you think?` });
  assert.equal(comment.status, 201, JSON.stringify(comment.json));
  assert.equal(comment.json.agent_access_notice, ROBIN);
  assert.equal('agent_access_notice' in (await call(omar, 'POST', `/api/tasks/${task.id}/comments`, { content: 'No agent here.' })).json, false);

  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Plan', json: {
    type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'hint-a' }, content: [{ type: 'text', text: 'One.' }] }],
  } });
  const body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'See ' }, { type: 'nativeMention', attrs: { kind: 'person', id: robin } }] }] };
  const thread = await call(omar, 'POST', `/api/documents/${document}/comments`, { block_id: 'hint-a', body_json: body });
  assert.equal(thread.status, 201, JSON.stringify(thread.json));
  assert.equal(thread.json.agent_access_notice, ROBIN);
  const reply = await call(omar, 'POST', `/api/documents/${document}/comments/${thread.json.id}/replies`, { body_json: body });
  assert.equal(reply.json.agent_access_notice, ROBIN);
  assert.equal(await events(), before);
  assert.doesNotMatch(JSON.stringify((await call(dana, 'GET', `/api/documents/${document}/comments`)).json), /won’t respond/);
});

test('an agent asked in a comment on a document it cannot open: the writer is told how to help it, and it hears the next one once it can', options, async () => {
  // Open to everyone in the workspace, which is its people.
  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Launch', json: {
    type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'hint-b' }, content: [{ type: 'text', text: 'One.' }] }],
  } });
  const body = (...agents: string[]) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Make this friendlier ' },
    ...agents.map((id) => ({ type: 'nativeMention', attrs: { kind: 'person', id } }))] }] });
  const EMBER = 'Ember can’t open this yet. An agent opens a document only when it is shared with the agent itself, even when everyone in the workspace can open it. Share it with Ember, then ask again.';
  const before = await events();
  const thread = await call(omar, 'POST', `/api/documents/${document}/comments`, { block_id: 'hint-b', body_json: body(open) });
  assert.equal(thread.status, 201, JSON.stringify(thread.json));
  assert.equal(thread.json.agent_access_notice, EMBER);
  const replies = `/api/documents/${document}/comments/${thread.json.id}/replies`;
  assert.equal((await call(omar, 'POST', replies, { body_json: body(open) })).json.agent_access_notice, EMBER);
  assert.equal((await call(omar, 'POST', replies, { body_json: body() })).json.agent_access_notice, EMBER, 'a reply that names nobody goes on with Ember, which still cannot read it');
  assert.deepEqual((await call(omar, 'POST', replies, { body_json: body(open, robin) })).json.agent_access_notice.split(/(?<=\.) (?=Ember can|Robin)/).sort(), [EMBER, ROBIN],
    'an agent they may not use: whom to ask, not to share it');
  const plain = await call(omar, 'POST', `/api/documents/${document}/comments`, { block_id: 'hint-b', body_json: body() });
  assert.equal(plain.status, 201, JSON.stringify(plain.json));
  assert.equal('agent_access_notice' in plain.json, false, 'nobody was asked');
  assert.equal(await events(), before, 'neither was told');
  assert.doesNotMatch(JSON.stringify((await call(dana, 'GET', `/api/documents/${document}/comments`)).json), /can’t open/, 'nobody else reads the line');

  await fx.share(document, { user: open }, 'edit');
  const heard = await call(omar, 'POST', replies, { body_json: body(open) });
  assert.equal('agent_access_notice' in heard.json, false, JSON.stringify(heard.json));
  assert.equal(await events(), before + 1);
});

test('the hint about an agent that cannot open a document stays on the thread while it is true, for the writer alone', options, async () => {
  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Menu', json: {
    type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'hint-c' }, content: [{ type: 'text', text: 'One.' }] }],
  } });
  const path = `/api/documents/${document}/comments`;
  const body = (...agents: string[]) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Shorter please ' },
    ...agents.map((id) => ({ type: 'nativeMention', attrs: { kind: 'person', id } }))] }] });
  const hintsOf = async (reader: string) => ((await call(reader, 'GET', path)).json as any[]).map((thread) => thread.agents_cannot_open?.map((agent: any) => [agent.user_id, agent.name]));
  const { id } = (await call(omar, 'POST', path, { block_id: 'hint-c', body_json: body() })).json;
  assert.deepEqual(await hintsOf(omar), [undefined]);

  // The name of the agent comes into the comment later. An agent the writer may not use is no matter of sharing.
  const edited = await call(omar, 'PATCH', `${path}/${id}`, { body_json: body(open, robin) });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.match(edited.json.agent_access_notice, /Ember can’t open this yet\. An agent opens a document only when it is shared with the agent itself/);
  assert.deepEqual(await hintsOf(omar), [[[open, 'Ember']]]);
  assert.deepEqual(await hintsOf(omar), [[[open, 'Ember']]], 'also when the page is read again');
  assert.deepEqual(await hintsOf(dana), [undefined], 'nobody else reads it');

  await call(omar, 'PATCH', `${path}/${id}`, { resolved: true });
  assert.deepEqual(await hintsOf(omar), [undefined], 'a resolved thread asks for nothing');
  await call(omar, 'PATCH', `${path}/${id}`, { resolved: false });
  assert.deepEqual(await hintsOf(omar), [[[open, 'Ember']]]);
  await fx.share(document, { user: open }, 'comment');
  assert.deepEqual(await hintsOf(omar), [undefined], 'gone once it is shared');
});

test('task delivery notices name only agents the person can see', options, async () => {
  const { taskDispatchNotice } = await import('../src/lib/agent-access-hint.js');
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [fx.spaces.team, robin]);
  try {
    for (const reason of ['posting_only', 'project_not_allowed', 'enqueue_failed'] as const) {
      const notice = (assignedBy: string) => taskDispatchNotice({ queued: false, reason }, {
        orgId: fx.orgId, assignedBy, assigneeUserId: robin,
      });
      assert.match((await notice(gus))!.message, /^This agent /);
      assert.match((await notice(omar))!.message, /^Robin /);
      if (reason === 'enqueue_failed') assert.equal((await notice(omar))!.message, 'Robin could not be told about this task. Try again.');
    }
  } finally {
    await q('INSERT INTO space_members (id,space_id,user_id) VALUES ($1,$2,$3)', [randomUUID(), fx.spaces.team, robin]);
  }
});

test('an agent that is not in the room: the sender alone is told, may add it, and it is never added for them', options, async () => {
  const room = async (type: string, people: string[]) => {
    const id = randomUUID();
    await q('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [id, fx.orgId, `outside-${type}`, type, dana]);
    for (const user of people) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
    return id;
  };
  const said = async (as: string, spaceId: string, content: string) => {
    const sent = await call(as, 'POST', `/api/messages/${spaceId}`, { content });
    assert.equal(sent.status, 201, JSON.stringify(sent.json));
    return sent.json;
  };
  const marked = async (as: string, spaceId?: string) => ((await call(as, 'GET', `/api/native-mentions/search?q=ember${spaceId ? `&space_id=${spaceId}` : ''}`)).json.items as any[])
    .find((item) => item.ref.resource_id === open)?.not_in_room;
  const before = await events();

  const closed = await room('private', [dana, omar]);
  assert.equal(await marked(dana, closed), true, 'the list says so before it is picked');
  const line = { user_id: open, message: 'Ember isn’t in this room, so it can’t see your message.', can_add: true };
  const root = await said(dana, closed, `${at(open)} can you check this?`);
  assert.deepEqual(root.agents_not_in_room, [line]);
  assert.deepEqual((await said(dana, closed, '@ember please')).agents_not_in_room, [line], 'typed, not picked');
  assert.equal(await events(), before, 'it hears nothing');
  assert.equal(Number((await q('SELECT count(*) AS n FROM space_members WHERE space_id = $1', [closed])).rows[0].n), 2);
  assert.doesNotMatch(JSON.stringify((await call(omar, 'GET', `/api/messages/${closed}`)).json), /isn’t in this room|agents_not_in_room/, 'nobody else reads it');

  const refused = await said(omar, closed, `${at(robin)} and you?`);
  assert.equal(refused.agent_access_notice, ROBIN, 'an agent they may not use: whom to ask, not how to add it');
  assert.equal('agents_not_in_room' in refused, false);

  const direct = await room('dm', [dana, omar]);
  assert.deepEqual((await said(dana, direct, `${at(open)} can you check this?`)).agents_not_in_room,
    [{ user_id: open, message: 'Ember isn’t in this conversation, so it can’t see your message.', can_add: false }]);

  assert.equal(await events(), before);
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), closed, open]);
  assert.equal(await marked(dana, closed), undefined);
  assert.equal('agents_not_in_room' in await said(dana, closed, `${at(open)} and now?`), false);
  assert.equal(await events(), before + 1);

  const everyone = await room('public', [dana]);
  assert.equal(await marked(dana, everyone), undefined, 'everyone sees a public room');
  assert.equal('agents_not_in_room' in await said(dana, everyone, `${at(open)} hello`), false);
  assert.equal(await marked(omar, await room('private', [dana])), undefined, 'and nothing is said about a room one is not in');
  assert.equal(await marked(dana), undefined);
});

test('a missing agent uses its current name in the picker and sender notice', options, async () => {
  const room = fx.spaces.other;
  await q("UPDATE agent_employees SET name = 'Firefly' WHERE user_id = $1", [open]);
  try {
    const sent = await call(omar, 'POST', `/api/messages/${room}`, { content: `${at(open)} hello` });
    assert.equal(sent.json.agents_not_in_room[0].message, 'Firefly isn’t in this room, so it can’t see your message.');
    const result = await call(omar, 'GET', `/api/native-mentions/search?q=firefly&space_id=${room}`);
    assert.equal(result.json.items.find((item: any) => item.ref.resource_id === open)?.label, 'Firefly');
  } finally {
    await q("UPDATE agent_employees SET name = 'Ember' WHERE user_id = $1", [open]);
  }
});

test('the picker calls a direct message a conversation and never flags a posting-only agent', options, async () => {
  const item = async (room: string) => (await call(omar, 'GET', `/api/native-mentions/search?q=ember&space_id=${room}`))
    .json.items.find((candidate: any) => candidate.ref.resource_id === open);
  const direct = await item(dm);
  assert.equal(direct.description, 'Not in this conversation');
  assert.equal(direct.not_in_room, undefined);
  await q("UPDATE agent_employees SET disabled_tools = ARRAY['deft:post-messages-only'] WHERE user_id = $1", [open]);
  try {
    assert.equal((await item(fx.spaces.other))?.not_in_room, undefined);
    assert.notEqual((await item(dm))?.description, 'Not in this conversation');
  } finally {
    await q('UPDATE agent_employees SET disabled_tools = NULL WHERE user_id = $1', [open]);
  }
});

test('an assignment says the same line however it is made', options, async () => {
  const made = await call(omar, 'POST', '/api/tasks', { title: 'Make it', project_id: project, assignee_id: robin });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.deepEqual(made.json.agent_dispatch_notice, { queued: false, reason: 'invoke_not_allowed', message: ROBIN });
  const inProject = await call(omar, 'POST', `/api/projects/${project}/tasks`, { title: 'Make it too', assignee_id: robin });
  assert.equal(inProject.json.agent_dispatch_notice?.message, ROBIN);
  const plain = (await call(omar, 'POST', '/api/tasks', { title: 'Nobody’s yet', project_id: project })).json;
  const moved = await call(omar, 'PATCH', `/api/tasks/${plain.id}`, { assignee_id: robin });
  assert.equal(moved.json.agent_dispatch_notice?.message, ROBIN);
  const free = (await call(omar, 'POST', '/api/tasks', { title: 'Free', project_id: project })).json;
  const bulk = await call(omar, 'PATCH', '/api/tasks/bulk', { task_ids: [free.id], updates: { assignee_id: robin } });
  assert.deepEqual(bulk.json.agent_dispatch_notices?.map((notice: any) => notice.message), [ROBIN], JSON.stringify(bulk.json));
});

test('a personal agent is assigned by its owner alone, and everyone else gets one answer however they try', options, () => whilePersonal(async () => {
  const before = await events();
  const plain = (await call(omar, 'POST', '/api/tasks', { title: 'Not theirs to give', project_id: project })).json;
  for (const [method, path, body] of [
    ['POST', '/api/tasks', { title: 'Make it', project_id: project, assignee_id: robin }],
    ['POST', `/api/projects/${project}/tasks`, { title: 'Make it too', assignee_id: robin }],
    ['PATCH', `/api/tasks/${plain.id}`, { assignee_id: robin }],
    ['PATCH', '/api/tasks/bulk', { task_ids: [plain.id], updates: { assignee_id: robin } }],
    ['POST', `/api/tasks/${plain.id}/assignees`, { user_id: robin }],
  ] as const) {
    const refused = await call(omar, method, path, body);
    assert.equal(refused.status, 403, `${method} ${path}: ${JSON.stringify(refused.json)}`);
    assert.deepEqual(refused.json, NOT_GIVEN, `${method} ${path}`);
  }
  const { humanTaskCreate, humanTaskUpdate } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const create = { title: 'Check the plan', project_id: project };
  for (const refused of [
    await humanTaskCreate({ ...create, assignee_id: robin, idempotency_key: randomUUID() }, appUser(omar)),
    await humanTaskCreate({ ...create, subtasks: [{ title: 'Check the date', assignee_id: robin }], idempotency_key: randomUUID() }, appUser(omar)),
    await humanTaskUpdate({ task_id: plain.id, patch: { assignee_id: robin }, idempotency_key: randomUUID() }, appUser(omar)),
  ]) {
    assert.equal(refused.isError, true);
    assert.deepEqual(JSON.parse(refused.content[0]!.text), NOT_GIVEN);
  }
  assert.equal((await q('SELECT 1 FROM tasks WHERE id = $1 AND assignee_id IS NOT NULL', [plain.id])).rowCount, 0);
  assert.equal(await events(), before, 'and it is told nothing');
  const own = await call(dana, 'POST', '/api/tasks', { title: 'Mine', project_id: project, assignee_id: robin });
  assert.equal(own.status, 201, JSON.stringify(own.json));
  assert.equal(own.json.agent_dispatch_notice?.reason === 'invoke_not_allowed', false);
}));

const appUser = (id: string) => ({
  org_id: fx.orgId, user_id: id, role: id === gus ? 'guest' as const : 'member' as const,
  scopes: ['read:tasks', 'write:tasks'], token_id: id, principal_kind: 'human' as const,
});

function appResult(result: ToolResult) {
  assert.ok(!result.isError, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text);
}

test('a private task assignment notice goes only to the sender, including on a create retry', options, async () => {
  const { humanTaskGet } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const { humanFetch } = await import('../src/lib/mcp-tools/human/domains/search.js');
  const link = randomUUID();
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [link, project, fx.spaces.team]);
  try {
    for (const path of ['/api/tasks', `/api/projects/${project}/tasks`]) {
      const key = randomUUID();
      const metadata = { size: 'M' };
      const create = async () => {
        const result = await fx.request(omar, 'POST', path, {
          title: 'Check supplies', project_id: project, assignee_id: scout, metadata,
        }, { 'Idempotency-Key': key });
        assert.equal(result.status, 201);
        return await result.json() as any;
      };
      const made = await create();
      assert.equal(made.agent_dispatch_notice.message, 'Scout won’t respond. Ask Alex for access.');
      const [stored] = (await q('SELECT metadata FROM tasks WHERE org_id=$1 AND id=$2', [fx.orgId, made.id])).rows;
      assert.deepEqual(stored.metadata._agent_dispatch_notice, { queued: false, reason: 'invoke_not_allowed' });
      assert.ok(stored.metadata._agent_assignment_revision_id);
      // A task saved by an earlier version can still carry a name its next reader cannot see.
      await q(`UPDATE tasks SET metadata=jsonb_set(metadata, '{_agent_dispatch_notice,message}', to_jsonb($3::text))
        WHERE org_id=$1 AND id=$2`, [fx.orgId, made.id, 'Ask Previous Owner for access.']);
      const guest = await call(gus, 'GET', `/api/tasks/${made.id}`);
      assert.equal(guest.status, 200);
      assert.deepEqual(guest.json.metadata, metadata);
      assert.doesNotMatch(JSON.stringify(guest.json), /Alex|Previous Owner|agent_dispatch_notice/);
      await q('INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1,$2,$3)', [randomUUID(), made.id, gus]);
      const mine = await call(gus, 'GET', '/api/tasks/my');
      assert.deepEqual(mine.json.find((task: { id: string }) => task.id === made.id)?.metadata, metadata);
      assert.deepEqual(made.metadata, metadata);
      const replay = await create();
      assert.equal(replay.id, made.id);
      assert.deepEqual(replay.agent_dispatch_notice, made.agent_dispatch_notice);
      assert.deepEqual(replay.metadata, metadata);
      const read = appResult(await humanTaskGet({ task_id: made.id }, appUser(gus)));
      assert.deepEqual(read.task.metadata, metadata);
      const fetched = appResult(await humanFetch({ id: `task:${made.id}` }, appUser(gus)));
      assert.deepEqual(fetched.metadata, metadata);
      const stale = await call(dana, 'PATCH', `/api/tasks/${made.id}`, { priority: 'p1', expected_updated_at: new Date(0).toISOString() });
      assert.equal(stale.status, 409);
      assert.deepEqual(stale.json.current_task.metadata, metadata);
      const edited = await call(dana, 'PATCH', `/api/tasks/${made.id}`, { priority: 'p1' });
      assert.equal(edited.status, 200);
      assert.deepEqual(edited.json.metadata, metadata);
      assert.equal(edited.json.agent_dispatch_notice, undefined);
    }
  } finally {
    await q('DELETE FROM project_spaces WHERE id=$1', [link]);
  }
});

test('a personal app reports the page’s private task notice for each assignment and reassignment', options, async () => {
  const { humanTaskCreate, humanTaskUpdate } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const ctx = appUser(omar);
  const before = await events();
  const made = appResult(await humanTaskCreate({
    title: 'Check the plan', project_id: project, assignee_id: robin,
    subtasks: [{ title: 'Check the date', assignee_id: scout }], idempotency_key: randomUUID(),
  }, ctx));
  assert.equal(made.assignee_id, robin);
  assert.deepEqual(made.agent_dispatch_notice, { queued: false, reason: 'invoke_not_allowed', message: ROBIN });
  assert.equal(made.subtasks[0].agent_dispatch_notice.message, 'Scout won’t respond. Ask Alex for access.');
  const assign = async (assignee_id: string) => appResult(await humanTaskUpdate({
    task_id: made.id, patch: { assignee_id }, idempotency_key: randomUUID(),
  }, ctx));
  const moved = await assign(scout);
  assert.equal(moved.assignee_id, scout);
  assert.deepEqual(moved.agent_dispatch_notice, made.subtasks[0].agent_dispatch_notice);
  assert.equal((await assign(scout)).agent_dispatch_notice, undefined);
  assert.equal((await assign(dana)).agent_dispatch_notice, undefined);
  assert.equal(await events(), before);
});

test('secondary assignees follow the same access rule and say whom to ask', options, async () => {
  const task = (await call(omar, 'POST', '/api/tasks', { title: 'Share the work', project_id: project })).json;
  const add = (user_id: string) => call(omar, 'POST', `/api/tasks/${task.id}/assignees`, { user_id });
  const absent = await add(randomUUID());
  assert.equal(absent.status, 400);
  assert.equal(absent.json.error, 'This person or agent can’t be assigned to this task.');
  const denied = await add(robin);
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  assert.equal(denied.json.error, ROBIN);
  assert.equal((await q('SELECT 1 FROM task_assignees WHERE task_id=$1 AND user_id=$2', [task.id, robin])).rowCount, 0);
  assert.equal((await add(dana)).status, 200);
  assert.equal((await add(open)).status, 200);
  await q('DELETE FROM task_assignees WHERE task_id=$1', [task.id]);
});

test('handing a task to an agent that will not take it is refused in plain words, not as a server error', options, async () => {
  const task = (await call(dana, 'POST', '/api/tasks', { title: 'Hand it over', project_id: project, assignee_id: robin })).json;
  const refused = await call(omar, 'POST', `/api/tasks/${task.id}/agent-handoff`);
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.deepEqual(refused.json, { error: ROBIN, code: 'FORBIDDEN', reason: 'invoke_not_allowed' });

  const other = randomUUID();
  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Other', 'OTH', $3)`, [other, fx.orgId, dana]);
  await q('UPDATE agent_employees SET project_ids = ARRAY[$2]::text[] WHERE id = $1', [robinEmployee, other]);
  const outside = await call(dana, 'POST', `/api/tasks/${task.id}/agent-handoff`);
  assert.equal(outside.status, 403, JSON.stringify(outside.json));
  assert.deepEqual(outside.json, { error: 'Robin won’t work on this task. It has no access to this project.', code: 'FORBIDDEN', reason: 'project_not_allowed' });
  await q('UPDATE agent_employees SET project_ids = NULL WHERE id = $1', [robinEmployee]);
  assert.equal((await call(dana, 'POST', `/api/tasks/${task.id}/agent-handoff`)).status, 200);
});
