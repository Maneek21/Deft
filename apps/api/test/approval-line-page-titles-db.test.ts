/**
 * The line posted in a room after an approval says what was done with a
 * Knowledge page, not its title or slug, and names a task, project or room
 * only when everybody in the room can open it. Checked on what a guest of the room
 * gets: the room, the thread, the live events and their notifications.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/approval-line-page-titles-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, mock, test } from 'node:test';
import { actionsNamedToAll, isOwnChat } from '../src/lib/approval-line-names.js';
import { closeDb, db } from '../src/lib/db.js';
import { deftyConversationAudience } from '../src/lib/defty-audience.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { FAIL_APPROVAL_FINAL_MARKER, TEST_FAILURE_SWITCHES_SETTING } from '../src/lib/test-failure-switches.js';
import { wikiProposalTargetValues } from '../src/lib/wiki-proposal-target.js';
import { agentRoutes } from '../src/routes/agent.js';
import { messageRoutes } from '../src/routes/messages.js';
import { getIO, setupSocket } from '../src/socket.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;
let deftyId: string;
let teamName: string;
/** What is sent live, and to whom. */
const emitted: Array<{ to: string; event: string; data: unknown }> = [];

const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const text = (value: unknown) => JSON.stringify(value) ?? '';

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('approval-line', { routes: [{ path: '/api/agent', app: agentRoutes }, { path: '/api/messages', app: messageRoutes }] });
  deftyId = await ensureDeftyMembership(fx.orgId);
  teamName = (await q('SELECT name FROM spaces WHERE id = $1', [fx.spaces.team])).rows[0].name;
  if (!getIO()) setupSocket(createServer());
  const send = (to: string) => ({ emit: (event: string, data: unknown) => { emitted.push({ to, event, data }); return true; } });
  mock.method(getIO()!, 'to', send);
  // A message with run details goes to each connected person on their own: here the guest is connected.
  const own = `org-user:${fx.orgId}:${fx.people.guest}`;
  mock.method(getIO()!, 'in', () => ({ fetchSockets: async () => [{ rooms: new Set([own]), ...send(own) }] }));
});

after(async () => {
  if (skip) return;
  mock.restoreAll();
  if (fx) {
    for (const table of ['action_receipts', 'agent_action_approvers', 'agent_actions', 'attention_events', 'attention_items', 'notifications', 'job_queue',
      'wiki_ops_log', 'wiki_pages', 'task_activity', 'tasks']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)', [fx.orgId]);
    await q('DELETE FROM projects WHERE org_id = $1', [fx.orgId]);
    await q('DELETE FROM messages WHERE org_id = $1 AND parent_id IS NOT NULL', [fx.orgId]);
    await q('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

/**
 * A room with a guest, or the member's own chat with Defty (`dm`), and Defty's message in it proposing `actions` for the member.
 * `people`: who is in it instead. `by`: whose message it is, such as the member's own that Defty made a proposal of.
 */
async function propose(actions: Array<{ action: string; params: Record<string, unknown> }>, type: 'private' | 'dm' | 'group_dm' = 'private',
  { people, by = deftyId }: { people?: string[]; by?: string } = {}) {
  const { member, guest } = fx.people;
  const room = randomUUID();
  await q('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [room, fx.orgId, `line-${room.slice(0, 6)}`, type, fx.people.owner]);
  for (const user of people ?? (type === 'dm' ? [member, deftyId] : [member, guest, deftyId])) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), room, user]);
  const source = randomUUID();
  await q('INSERT INTO messages (id, org_id, space_id, user_id, content, metadata) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
    [source, fx.orgId, room, by, 'I can do this once you approve it.', JSON.stringify(by === deftyId ? { is_agent_reply: true } : {})]);
  const ids: string[] = [];
  for (const { action, params } of actions) {
    const id = randomUUID();
    const { before_state } = await wikiProposalTargetValues(action, params, fx.orgId, member);
    await q(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, tool_use_id, source, action, params, approval_tier, approval_status, before_state)
      VALUES ($1, $2, $3, $4, $5, $6, 'chat', $7, $8::jsonb, 'quick', 'pending', $9::jsonb)`,
    [id, fx.orgId, member, room, source, `toolu_${id}`, action, JSON.stringify(params), before_state ? JSON.stringify(before_state) : null]);
    ids.push(id);
  }
  return { room, source, ids };
}

/** The line posted for `source`. */
async function lineOf(source: string): Promise<string> {
  const { rows } = await q(`SELECT content FROM messages WHERE org_id = $1 AND metadata->>'approval_confirmation_for_message_id' = $2`, [fx.orgId, source]);
  assert.equal(rows.length, 1);
  return rows[0].content;
}

/** Everything the guest gets of the room: its messages, the thread, what was sent live, and their notifications. */
async function guestGets(room: string, source: string): Promise<Record<string, string>> {
  const { guest } = fx.people;
  const read = async (path: string) => {
    const response = await fx.request(guest, 'GET', path);
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
    return response.text();
  };
  const rooms = new Set([`space:${room}`, `org:${fx.orgId}`, `org-user:${fx.orgId}:${guest}`, `user:${guest}`]);
  // The workspace's task events are cut down on their way out, after this (socket.ts, routeOrgAudiencePacket).
  const live = emitted.filter((sent) => rooms.has(sent.to) && !(sent.to.startsWith('org:') && sent.event.startsWith('task:')));
  assert.ok(live.some((sent) => sent.event === 'message:new'), 'the line is sent live');
  const { rows: notes } = await q('SELECT * FROM notifications WHERE org_id = $1 AND user_id = $2', [fx.orgId, guest]);
  const { rows: items } = await q('SELECT * FROM attention_items WHERE org_id = $1 AND user_id = $2', [fx.orgId, guest]);
  return { room: await read(`/api/messages/${room}`), thread: await read(`/api/messages/${source}/thread`), live: text(live), notifications: text([notes, items]) };
}

const approve = (id: string) => fx.request(fx.people.member, 'POST', `/api/agent/actions/${id}/approve`, {});
const errorOf = async (id: string) => (await q('SELECT error FROM agent_actions WHERE id = $1', [id])).rows[0].error as string | null;

test('the line for each approved page action names no title or slug, in anything the guest gets', { skip }, async () => {
  emitted.length = 0;
  const word = `pgdone${run}`;
  const note = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `Note ${word}`,
    json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }] } });
  const { room, source, ids } = await propose([
    { action: 'wiki_write', params: { title: `Page ${word}`, content: 'Body', type: 'fact' } },
    { action: 'add_knowledge', params: { title: `Item ${word}`, content: 'Body', type: 'note', space_name: teamName } },
    { action: 'note_to_wiki', params: { note_id: note, type: 'fact' } },
  ]);
  for (const id of ids) {
    const response = await approve(id);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(await errorOf(id), null);
  }
  const { rows: pages } = await q('SELECT title, slug FROM wiki_pages WHERE org_id = $1 AND title LIKE $2', [fx.orgId, `%${word}`]);
  assert.equal(pages.length, 3, 'all three pages were written');
  assert.equal(await lineOf(source), ['Done - completed 3 approved actions.', '- Created a wiki page.', '- Saved the item to knowledge.',
    '- Published the document to Knowledge for the whole workspace.'].join('\n'));
  const got = await guestGets(room, source);
  assert.ok(got.thread.includes('Created a wiki page.'), 'the guest reads the line');
  for (const [where, value] of Object.entries(got)) assert.ok(!value.includes(word), `${where} gives the guest no title or slug`);
});

test('the line for declined page actions names no title or slug either', { skip }, async () => {
  emitted.length = 0;
  const word = `pgdeclined${run}`;
  const { room, source, ids } = await propose([
    { action: 'wiki_write', params: { title: `Page ${word}`, content: 'Body', type: 'fact' } },
    { action: 'add_knowledge', params: { title: `Item ${word}`, content: 'Body', type: 'note', space_name: teamName } },
    { action: 'note_to_wiki', params: { note_id: randomUUID(), title: `Note ${word}`, type: 'fact' } },
  ]);
  for (const id of ids) {
    const response = await fx.request(fx.people.member, 'POST', `/api/agent/actions/${id}/reject`, {});
    assert.equal(response.status, 200, await response.clone().text());
  }
  assert.equal(await lineOf(source), ['Done - rejected 3 proposed actions.', '- wiki write.', '- add knowledge.', '- note to wiki.'].join('\n'));
  for (const [where, value] of Object.entries(await guestGets(room, source))) assert.ok(!value.includes(word), `${where} gives the guest no title or slug`);
});

test('the line for page actions that did not complete names no title or slug either', { skip }, async (t) => {
  emitted.length = 0;
  const word = `pgfail${run}`;
  // Ends each of them for good: one that can be tried again waits, and posts no line.
  process.env[TEST_FAILURE_SWITCHES_SETTING] = 'on';
  t.after(() => { delete process.env[TEST_FAILURE_SWITCHES_SETTING]; });
  const content = FAIL_APPROVAL_FINAL_MARKER;
  const { room, source, ids } = await propose([
    { action: 'wiki_write', params: { title: `Page ${word}`, content, type: 'fact' } },
    { action: 'add_knowledge', params: { title: `Item ${word}`, content, type: 'note', space_name: teamName } },
    { action: 'note_to_wiki', params: { note_id: randomUUID(), title: `Note ${word}`, content, type: 'fact' } },
  ]);
  for (const id of ids) {
    await approve(id);
    assert.ok(await errorOf(id), 'it did not complete');
  }
  assert.equal(await lineOf(source), ['Failed - 3 approved actions did not complete.', '- Wiki write did not complete.', '- Add knowledge did not complete.',
    '- Note to wiki did not complete.'].join('\n'));
  for (const [where, value] of Object.entries(await guestGets(room, source))) assert.ok(!value.includes(word), `${where} gives the guest no title or slug`);
});

test('the member\'s own chat with Defty names each page, and a reminder at the member\'s own time; a group chat names no page', { skip }, async () => {
  await q("UPDATE users SET timezone = 'Asia/Kolkata' WHERE id = $1", [fx.people.member]);
  const remindAt = `${new Date().getUTCFullYear() + 1}-12-23T12:33:53Z`;
  const shown = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }).format(new Date(remindAt));
  for (const type of ['dm', 'group_dm'] as const) {
    const word = `pg${type}${run}`;
    const { source, ids } = await propose([
      { action: 'wiki_write', params: { title: `Page ${word}`, content: 'Body', type: 'fact' } },
      { action: 'create_reminder', params: { content: 'Call the pier', remind_at: remindAt } },
      { action: 'wiki_write', params: { title: `Declined ${word}`, content: 'Body', type: 'fact' } },
    ], type);
    for (const id of ids.slice(0, 2)) assert.equal((await approve(id)).status, 200);
    assert.equal((await fx.request(fx.people.member, 'POST', `/api/agent/actions/${ids[2]}/reject`, {})).status, 200);
    const line = await lineOf(source);
    assert.equal(line.includes(`Created the wiki page "Page ${word}".`), type === 'dm', line);
    assert.equal(line.includes(`Declined ${word}`), type === 'dm', line);
    assert.ok(line.includes(`${shown}, 6:03 PM GMT+5:30`), line);
  }
  await q('DELETE FROM reminders WHERE org_id = $1', [fx.orgId]);
});

test('the line names a task or a room only when everybody in the room can open it', { skip }, async () => {
  const { member, guest, owner } = fx.people;
  const [open, closed] = [randomUUID(), randomUUID()];
  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $3, 'Harbour', 'HRB', $4, 1), ($2, $3, 'Lantern', 'LNT', $4, 1)`, [open, closed, fx.orgId, owner]);
  const [known, deck] = [randomUUID(), randomUUID()];
  for (const [id, project] of [[known, closed], [deck, open]]) {
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status) VALUES ($1, $2, $3, 1, 'Known', $4, 'todo')`, [id, fx.orgId, project, owner]);
  }
  const { rows: [{ name: person }] } = await q('SELECT name FROM users WHERE id = $1', [owner]);
  const secret = randomUUID();
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'lamp-room', 'private', $3)`, [secret, fx.orgId, owner]);
  for (const user of [member, deftyId]) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), secret, user]);
  const word = `tsk${run}`;
  const proposals = [
    { action: 'create_task', params: { title: `Paint ${word}`, project_name: 'Harbour', resolved_project_id: open } },
    { action: 'create_task', params: { title: `Oil ${word}`, project_name: 'Lantern', resolved_project_id: closed } },
    { action: 'update_task_status', params: { task_identifier: 'LNT-1', resolved_task_id: known, new_status: 'in_progress' } },
    { action: 'post_message', params: { content: 'Hello', space_name: 'lamp-room', resolved_space_id: secret } },
    { action: 'assign_task', params: { task_identifier: 'HRB-1', resolved_task_id: deck, assignee_name: person } },
    // An app may be closed to a member too.
    { action: 'module_record_archive', params: { module_id: 'deals', resource_id: `record-${word}`, title: `Deal ${word}` } },
    // A card from before a project was kept with it.
    { action: 'create_task', params: { title: `Old ${word}`, project_name: 'Lantern' } },
    // Its room was given by id, and the name beside it is another one's.
    { action: 'post_message', params: { content: 'Hello', space_name: `cellar-${word}`, resolved_space_id: fx.spaces.team } },
    { action: 'create_reminder', params: { title: `Remind ${word}`, message: 'Hello', remind_at: '2099-01-01T09:00:00Z' } },
  ];
  // Two members, no guest: all that every member can open, and no app, reminder or card without its project.
  const team = (await propose([], 'private', { people: [member, owner, deftyId] })).room;
  const asked = proposals.map((proposal, i) => ({ id: String(i), ...proposal, approval_status: 'rejected', result: null }));
  assert.deepEqual([...await actionsNamedToAll(db, await deftyConversationAudience(fx.orgId, team, member), asked)], ['0', '1', '2', '4']);
  for (const withGuest of [true, false]) for (const decision of ['approve', 'reject']) {
    emitted.length = 0;
    const { room, source, ids } = await propose(proposals);
    await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), open, room]);
    if (!withGuest) await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [room, guest]);
    await q(`UPDATE agent_actions SET approval_status = 'rejected' WHERE id IN ($1, $2)`, [ids[5], ids[8]]);
    // The old card is only dismissed.
    for (const id of [...ids.slice(0, 5), ids[7]!, ...(decision === 'approve' ? [] : [ids[6]!])]) {
      const response = await fx.request(member, 'POST', `/api/agent/actions/${id}/${decision}`, {});
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(await errorOf(id), null);
    }
    if (decision === 'approve') assert.equal((await fx.request(member, 'POST', `/api/agent/actions/${ids[6]}/reject`, {})).status, 200);
    const line = await lineOf(source);
    const lines = line.split('\n').slice(1).map((one) => one.replace(/(HRB|LNT)-\d+: /, '$1-N: '));
    const old = withGuest ? '- create task.' : `- create task "Old ${word}".`;
    const record = withGuest ? '- module record archive.' : `- module record archive "Deal ${word}".`;
    const reminder = withGuest ? '- create reminder.' : `- create reminder "Remind ${word}".`;
    assert.deepEqual(lines, decision === 'approve' ? [
      `- Created HRB-N: Paint ${word}.`,
      withGuest ? '- Created the task.' : `- Created LNT-N: Oil ${word}.`,
      withGuest ? '- Changed the status of the task.' : '- LNT-1 is now in progress.',
      withGuest ? '- Posted the message.' : '- Posted the message in #lamp-room.',
      withGuest ? '- Assigned the task.' : `- Assigned HRB-1 to ${person}.`,
      `- Posted the message in #${teamName}.`, 'Rejected 3 proposed actions.', record, old, reminder,
    ] : [
      `- create task "Paint ${word}".`,
      withGuest ? '- create task.' : `- create task "Oil ${word}".`,
      withGuest ? '- update task status.' : '- update task status "LNT-1".',
      '- post message.', withGuest ? '- assign task.' : '- assign task "HRB-1".', record, old, '- post message.', reminder,
    ], `${decision}, ${withGuest ? 'with' : 'without'} the guest`);
    if (withGuest) for (const [where, value] of Object.entries(await guestGets(room, source))) {
      for (const hidden of ['LNT', `Oil ${word}`, `Old ${word}`, 'lamp-room', `Deal ${word}`, `record-${word}`]) assert.ok(!value.includes(hidden), `${where} gives the guest no ${hidden}`);
    }
    if (withGuest && decision === 'approve') {
      // An answer that holds no name of the room: the one that was asked for has to be the same room's.
      const posted = (space_name: string) => ({ id: space_name, action: 'post_message', approval_status: 'approved', params: { space_name, resolved_space_id: fx.spaces.team }, result: { space_id: fx.spaces.team } });
      const audience = await deftyConversationAudience(fx.orgId, room, member);
      assert.deepEqual([...await actionsNamedToAll(db, audience, [posted(`#${teamName}`), posted('lamp-room')])], [`#${teamName}`]);
    }
  }
});

test('a private room with one reader names only tasks they can open when another requester has left', { skip }, async () => {
  const { member, owner } = fx.people;
  const project = randomUUID();
  await q("INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'Sail', 'SAL', $3, 2)", [project, fx.orgId, owner]);
  const tasks = [randomUUID(), randomUUID()];
  for (const [index, id] of tasks.entries()) {
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, metadata)
      VALUES ($1, $2, $3, $4, 'Sail', $5, 'todo', $6)`, [id, fx.orgId, project, index + 1, owner, index ? { visibility: 'restricted', visible_user_ids: [owner] } : {}]);
  }
  const { room, source, ids } = await propose(tasks.map((id, index) => ({
    action: 'set_priority', params: { task_identifier: `SAL-${index + 1}`, resolved_task_id: id, priority: 'p1' },
  })), 'private', { people: [member, owner, deftyId] });
  await q("UPDATE agent_actions SET user_id=$2, created_at=created_at + interval '1 second' WHERE id=$1", [ids[1], owner]);
  assert.equal((await fx.request(owner, 'POST', `/api/agent/actions/${ids[1]}/reject`, {})).status, 200);
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, owner]);
  assert.equal((await fx.request(member, 'POST', `/api/agent/actions/${ids[0]}/reject`, {})).status, 200);
  assert.deepEqual((await lineOf(source)).split('\n').slice(1), ['- set priority "SAL-1".', '- set priority.']);
});

test('a declined or failed change of a task is said with the task when everybody can open it', { skip }, async () => {
  const { member, owner } = fx.people;
  const changes = ['set_priority', 'add_label'].flatMap((action) => ['QRY', 'VLT'].map((prefix) => ({ action, prefix })));
  const made: Record<string, { project: string; task: string }> = {};
  for (const prefix of ['QRY', 'VLT']) {
    made[prefix] = { project: randomUUID(), task: randomUUID() };
    await q('INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, $3, $3, $4, 1)', [made[prefix]!.project, fx.orgId, prefix, owner]);
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status) VALUES ($1, $2, $3, 1, 'Known', $4, 'todo')`, [made[prefix]!.task, fx.orgId, made[prefix]!.project, owner]);
  }
  const { room, source, ids } = await propose(changes.map(({ action, prefix }) => ({ action, params: { task_identifier: `${prefix}-1`, resolved_task_id: made[prefix]!.task, priority: 'p1', label_name: 'Later' } })));
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), made.QRY!.project, room]);
  for (const id of ids) assert.equal((await fx.request(member, 'POST', `/api/agent/actions/${id}/reject`, {})).status, 200);
  assert.deepEqual((await lineOf(source)).split('\n').slice(1), ['- set priority "QRY-1".', '- set priority.', '- add label "QRY-1".', '- add label.']);
  const failed = changes.map(({ action, prefix }, at) => ({ id: ids[at]!, action, approval_status: 'approved', params: { task_identifier: `${prefix}-1` }, result: null, error: 'It did not work' }));
  assert.deepEqual([...await actionsNamedToAll(db, await deftyConversationAudience(fx.orgId, room, member), failed)], [ids[0], ids[2]]);
});

test('a task that was not made is named only when everybody can open the tasks of its project', { skip }, async () => {
  const { member, guest, owner } = fx.people;
  const [mast, theirs] = [randomUUID(), randomUUID()];
  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'Mast', 'MST', $3, 1)`, [mast, fx.orgId, owner]);
  // The guest has one task in it, and no more of the project.
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status) VALUES ($1, $2, $3, 1, 'Theirs', $4, $5, 'todo')`, [theirs, fx.orgId, mast, owner, guest]);
  const word = `mst${run}`;
  const card = (title: string, more = {}) => ({ action: 'create_task', params: { title: `${title} ${word}`, project_name: 'Mast', resolved_project_id: mast, ...more } });
  const { room, source, ids } = await propose([card('Tar'), card('Reef'), { action: 'update_task_status', params: { task_identifier: 'MST-1', resolved_task_id: theirs, new_status: 'done' } }]);
  assert.equal((await approve(ids[0]!)).status, 200);
  assert.equal(await errorOf(ids[0]!), null);
  for (const id of ids.slice(1)) assert.equal((await fx.request(member, 'POST', `/api/agent/actions/${id}/reject`, {})).status, 200);
  assert.deepEqual((await lineOf(source)).split('\n').filter((line) => line.startsWith('- ')), ['- create task.', '- update task status "MST-1".']);
  for (const [where, value] of Object.entries(await guestGets(room, source))) for (const title of ['Tar', 'Reef']) assert.ok(!value.includes(`${title} ${word}`), `${where}: ${title}`);

  const audience = await deftyConversationAudience(fx.orgId, room, member);
  const tried = (id: string, result: unknown, error: string | null) => ({ id, ...card(id), approval_status: 'approved', result, error });
  assert.deepEqual([...await actionsNamedToAll(db, audience, [
    tried('failed', null, 'It did not work'), tried('made for the guest', { task_id: theirs }, null), tried('without a word of what was made', {}, null),
    tried('failed with a task to its name', { task_id: theirs }, 'It did not work'),
    { ...tried('of a task, for no project', null, 'It did not work'), params: { title: word, source_task_id: theirs } },
    { ...tried('of no task', {}, null), action: 'set_due_date' },
  ])], ['made for the guest']);
  // Theirs to lead: they open every task of it.
  await q('UPDATE projects SET lead_id = $2 WHERE id = $1', [mast, guest]);
  assert.deepEqual([...await actionsNamedToAll(db, audience, [tried('failed', null, 'It did not work')])], ['failed']);
});

test('a direct chat of two people, or with an agent that proposed nothing, is no one\'s own chat; one\'s own message to Defty is', { skip }, async () => {
  const { member, guest, owner, agentUser } = fx.people;
  const [keel, other, second] = [randomUUID(), randomUUID(), randomUUID()];
  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $3, 'Keel', 'KEL', $4), ($2, $3, 'Oar', 'OAR', $4)`, [keel, other, fx.orgId, owner]);
  const proposals = (word: string) => ['Lay', 'Drop'].flatMap((title) => [
    { action: 'create_task', params: { title: `${title} ${word}`, project_name: 'Keel', resolved_project_id: keel } },
    { action: 'wiki_write', params: { title: `${title} page ${word}`, content: 'Body', type: 'fact' } },
  ]);
  const { rows: [{ project_ids: before }] } = await q('SELECT project_ids FROM agent_employees WHERE user_id = $1 AND org_id = $2', [agentUser, fx.orgId]);
  await q('UPDATE agent_employees SET project_ids = $3 WHERE user_id = $1 AND org_id = $2', [agentUser, fx.orgId, [other]]);
  try {
    for (const [who, people, own] of [['a guest', [member, guest], false], ['an agent', [member, agentUser], false], ['Defty', [member, deftyId], true]] as const) {
      emitted.length = 0;
      const word = `kel${who.replace(' ', '')}${run}`;
      const { room, source, ids } = await propose(proposals(word), 'dm', { people: [...people], by: member });
      for (const id of ids.slice(0, 2)) { assert.equal((await approve(id)).status, 200); assert.equal(await errorOf(id), null); }
      for (const id of ids.slice(2)) assert.equal((await fx.request(member, 'POST', `/api/agent/actions/${id}/reject`, {})).status, 200);
      const lines = (await lineOf(source)).replace(/KEL-\d+/, 'KEL-N').split('\n').filter((line) => line.startsWith('- '));
      assert.deepEqual(lines, own
        ? [`- Created KEL-N: Lay ${word}.`, `- Created the wiki page "Lay page ${word}".`, `- create task "Drop ${word}".`, `- wiki write "Drop page ${word}".`]
        : ['- Created the task.', '- Created a wiki page.', '- create task.', '- wiki write.'], who);
      if (who === 'a guest') for (const [where, value] of Object.entries(await guestGets(room, source))) assert.ok(!value.includes(word), `${where} gives the guest none of it`);
    }
    const chat = async (...people: string[]) => (await propose([], 'dm', { people, by: member })).room;
    const { rows: [{ id: first }] } = await q('SELECT id FROM agent_employees WHERE user_id = $1 AND org_id = $2', [agentUser, fx.orgId]);
    const row = (room: string, message: string, over: { user_id: string; source: string; agent_employee_id?: string; params?: unknown }) => ({ id: randomUUID(), org_id: fx.orgId, action: 'create_task',
      params: {}, message_id: message, agent_employee_id: null, conversation_id: room, channel_event_id: null, created_at: new Date(), ...over });
    // The member asked for all of it: an agent with a message that Deft handed to it, or Defty.
    const own = async (room: string, ...by: Array<string | null>) => {
      const message = randomUUID(), before = new Date(Date.now() - 60_000);
      await q('INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [message, fx.orgId, room, member, 'Please do', before]);
      for (const employee of new Set(by)) if (employee) await q(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, actor_user_id, kind, source_kind, source_id, space_id, idempotency_key, status, payload, created_at)
        VALUES ($1, $2, $3, $4, 'message.created', 'message', $5, $6, $7, 'completed', $8, $9)`,
      [randomUUID(), fx.orgId, employee, member, message, room, `message:${message}:employee:${employee}`, JSON.stringify({ author_role: 'member' }), before]);
      return isOwnChat(db, fx.orgId, room, by.map((employee) => row(room, message, employee
        ? { user_id: agentUser, source: 'mcp', agent_employee_id: employee } : { user_id: member, source: 'chat' })));
    };
    const unasked = (room: string) => isOwnChat(db, fx.orgId, room, [row(room, randomUUID(), { user_id: deftyId, source: 'defty_capture', params: { source_user_id: member } })]);
    const withAgent = await chat(member, agentUser);
    const alone = await chat(member, deftyId);
    assert.equal(await isOwnChat(db, fx.orgId, alone, [member, owner].map(user_id =>
      row(alone, randomUUID(), { user_id, source: 'chat' }))), false, 'the one person in the chat asked for only one of the two');
    assert.equal(await own(withAgent, first, first), true, 'the agent proposed all of it');
    assert.equal(await own(withAgent, first, null), false, 'Defty proposed one of them');
    assert.equal(await own(await chat(member, guest), first), false, 'two people');
    assert.equal(await own(await chat(member, guest, deftyId), null), false, 'two people and Defty');
    assert.equal(await own(await chat(member), null), true, 'nobody else is in it');
    assert.equal(await own(await chat(guest, deftyId), null), false, 'the one who asked has left');
    assert.equal(await own(await chat(guest, agentUser), first), false, 'the one who asked the agent has left');
    assert.equal(await own(await chat(guest), first), false, 'the agent that proposed it was never in it');
    assert.equal(await unasked(await chat(member, deftyId)), true, 'Defty proposed it of what the member wrote');
    assert.equal(await unasked(await chat(member)), true, 'and nobody else is in it');
    assert.equal(await unasked(await chat(guest, deftyId)), false, 'the one who wrote it has left');
    // Two agents can share one account: the other one reads it too, while it works.
    await q(`INSERT INTO agent_employees(id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_byoa, runtime_kind, created_by)
      VALUES($1, $2, $3, 'Second', $4, 'custom', 'Test.', 'conservative', true, true, 'custom_mcp', $5)`, [second, fx.orgId, agentUser, `second-${run}`, owner]);
    assert.equal(await own(withAgent, first), false, 'another agent of the same account');
    await q('UPDATE agent_employees SET is_active = false WHERE id = $1', [second]);
    assert.equal(await own(withAgent, first), true, 'the other one is off');
  } finally {
    await q('DELETE FROM agent_employees WHERE id = $1', [second]);
    await q('UPDATE agent_employees SET project_ids = $3 WHERE user_id = $1 AND org_id = $2', [agentUser, fx.orgId, before]);
  }
});
