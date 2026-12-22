import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { publishAgentChannelEvent } from '../src/lib/agent-channel.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import { HIDDEN_PERSON_NAME } from '../src/lib/document-versions.js';
import { requestHumanApproval } from '../src/lib/mcp-tools/cooperative.js';
import { executeTaskUpdate, sendMessage, taskCreate, taskUpdate } from '../src/lib/mcp-tools/writes.js';
import { wikiCreate } from '../src/lib/mcp-tools/wiki-create.js';
import { employeeDocumentCreate } from '../src/lib/mcp-tools/documents.js';
import { agentRoutes } from '../src/routes/agent.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let fx: DrivesFixture;
let ctx: ToolContext;
const project = randomUUID();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const get = async (user: string, path: string) => {
  const response = await fx.request(user, 'GET', path);
  assert.equal(response.status, 200, path);
  return response.json() as Promise<any>;
};

before(async () => {
  if (options.skip) return;
  fx = await setupDrivesFixture('proposal-conversation', { routes: [
    { path: '/api/tasks', app: taskRoutes }, { path: '/api/agent', app: agentRoutes },
  ] });
  const [agent] = (await q('SELECT id, slug FROM agent_employees WHERE user_id = $1 AND org_id = $2', [fx.people.agentUser, fx.orgId])).rows;
  ctx = { org_id: fx.orgId, employee_id: agent.id, employee_slug: agent.slug, trust_level: 'conservative' };
  await q("INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Launch', 'LCH', $3)", [project, fx.orgId, fx.people.member]);
});

after(async () => {
  if (!fx) return;
  for (const table of ['action_receipts', 'agent_actions', 'agent_channel_events', 'attention_events', 'attention_items',
    'notifications', 'job_queue', 'task_activity', 'task_comments', 'tasks', 'projects', 'wiki_ops_log', 'wiki_pages']) {
    await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
  }
  await q('DELETE FROM messages WHERE org_id = $1 AND parent_id IS NOT NULL', [fx.orgId]);
  await q('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
  await fx.teardown();
  await closeDb();
});

async function assignment(number: number) {
  const taskId = randomUUID();
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by)
    VALUES ($1, $2, $3, $4, 'Two ideas', $5, $6)`, [taskId, fx.orgId, project, number, fx.people.agentUser, fx.people.member]);
  const { event } = await publishAgentChannelEvent({
    orgId: fx.orgId, employeeId: ctx.employee_id, kind: 'task.assigned', sourceKind: 'task', sourceId: taskId,
    actorUserId: fx.people.member, idempotencyKey: randomUUID(), payload: { task_id: taskId },
  });
  assert.ok(event);
  return { taskId, context: { ...ctx, channel_event_id: event.id } };
}

test('the assignment reply is the only comment, even if the agent tries a separate write first', options, async () => {
  const { taskId, context } = await assignment(1);
  const args = { caller_employee_slug: ctx.employee_slug, task_id: taskId, patch: { comment: 'Two names' } };
  for (const trust_level of ['conservative', 'autonomous'] as const) {
    const result = await taskUpdate(args, { ...context, trust_level });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /final reply/);
  }
  const separateApproval = await requestHumanApproval({
    action: 'add_task_comment', summary: 'Post the answer', params: { task_id: taskId, comment: args.patch.comment },
  }, context);
  assert.equal(separateApproval.isError, true);
  assert.match(separateApproval.content[0]!.text, /final reply/);
  const posted = await executeTaskUpdate(args, context);
  assert.ok(!posted.isError, posted.content[0]?.text);
  assert.deepEqual((await q('SELECT content FROM task_comments WHERE task_id = $1', [taskId])).rows, [{ content: 'Two names' }]);
  assert.equal((await q("SELECT id FROM agent_actions WHERE channel_event_id = $1 AND approval_status = 'pending'", [context.channel_event_id])).rowCount, 0);
  const other = await assignment(2);
  const separate = await taskUpdate({ ...args, task_id: other.taskId }, context);
  assert.ok(!separate.isError, separate.content[0]?.text);
  assert.equal((await q("SELECT id FROM agent_actions WHERE channel_event_id = $1 AND approval_status = 'pending'", [context.channel_event_id])).rowCount, 1);
});

test('a finished reply with another change awaiting approval still needs attention', options, async () => {
  const { taskId, context } = await assignment(3);
  const proposed = await taskUpdate({ caller_employee_slug: ctx.employee_slug, task_id: taskId, patch: { priority: 'p1' } }, context);
  assert.ok(!proposed.isError, proposed.content[0]?.text);
  await q("UPDATE agent_channel_events SET status = 'completed', work_outcome = 'completed' WHERE id = $1", [context.channel_event_id]);
  const read = () => get(fx.people.member, `/api/tasks/${taskId}`);
  const pending = await read();
  assert.equal(pending.agent_progress.status, 'approval_pending');
  assert.equal(pending.agent_progress.step_description, 'Waiting for approval.');
  assert.equal(pending.agent_outcome, null);
  await q("UPDATE agent_actions SET approval_status = 'rejected' WHERE channel_event_id = $1", [context.channel_event_id]);
  assert.equal((await read()).agent_outcome.business_outcome, 'completed', 'a different task still has a proposal');
});

test('Knowledge and document approvals follow the chat request without making it a citation', options, async () => {
  const root = randomUUID(), question = randomUUID();
  const { member, member2 } = fx.people;
  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES
    ($1, $3, $4, $5, 'Launch', NULL), ($2, $3, $4, $5, 'Write it up', $1)`, [root, question, fx.orgId, fx.spaces.team, member]);
  const { event } = await publishAgentChannelEvent({
    orgId: fx.orgId, employeeId: ctx.employee_id, kind: 'message.created', sourceKind: 'message', sourceId: question,
    actorUserId: member, spaceId: fx.spaces.team, threadId: root, payload: { author_role: 'member' },
    idempotencyKey: `message:${question}:employee:${ctx.employee_id}`,
  });
  assert.ok(event);
  const handling = { ...ctx, channel_event_id: event.id, token_id: randomUUID(), scopes: ['write:workspace'] };
  const page = await wikiCreate({ caller_employee_slug: ctx.employee_slug, title: 'Short plan', content: 'Three points' }, handling);
  assert.ok(!page.isError, page.content[0]?.text);
  const document = await employeeDocumentCreate({ title: 'Long plan', markdown: 'All the details' }, handling);
  assert.ok(!document.isError, document.content[0]?.text);
  const uncited = await wikiCreate({ caller_employee_slug: ctx.employee_slug, title: 'Unrelated page', content: 'Other work' }, ctx);
  assert.ok(!uncited.isError, uncited.content[0]?.text);
  const cards = (as: string, space = fx.spaces.team) => get(as, `/api/agent/actions/pending-by-space?space_id=${space}`);
  const mine = await cards(member);
  assert.deepEqual(mine.map((card: { action: string }) => card.action).sort(), ['create_document', 'wiki_create']);
  assert.ok(mine.every((card: { message_id: string }) => card.message_id === question));
  assert.deepEqual(await cards(member2), [], 'another room member is not the reviewer');
  assert.deepEqual(await cards(member, fx.spaces.other), []);
  assert.equal((await q('SELECT id FROM agent_actions WHERE channel_event_id = $1 AND message_id IS NOT NULL', [event.id])).rowCount, 0);
  await q('UPDATE messages SET is_deleted = true WHERE id = $1', [question]);
  assert.deepEqual(await cards(member), [], 'the source is no longer readable');
});

// ── What stays in the room once somebody decided ──

type Line = {
  id: string; message_id: string; action: string; params: Record<string, unknown>; approval_status: string; error: string | null;
  content_redacted?: true; user_id?: string;
  receipt: { approved_by_name: string | null; dismissed_by_name: string | null; dismissed_at: string | null; executed_at: string | null; can_undo: boolean };
};
const settled = (as: string, space = fx.spaces.team, query = ''): Promise<Line[]> => get(as, `/api/agent/actions/settled-by-space?space_id=${space}${query}`);
const lineOf = async (as: string, id: string, space = fx.spaces.team) => (await settled(as, space)).find((row) => row.id === id);

/** `asker` asks the agent in `space`: the message, and the context the agent works in while it answers. */
async function asked(space: string, asker: string, content = 'Two tasks please') {
  const question = randomUUID();
  await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [question, fx.orgId, space, asker, content]);
  const { event } = await publishAgentChannelEvent({
    orgId: fx.orgId, employeeId: ctx.employee_id, kind: 'message.created', sourceKind: 'message', sourceId: question,
    actorUserId: asker, spaceId: space, threadId: question, payload: { author_role: 'member' },
    idempotencyKey: `message:${question}:employee:${ctx.employee_id}`,
  });
  assert.ok(event);
  return { question, handling: { ...ctx, channel_event_id: event.id, token_id: randomUUID(), scopes: ['write:workspace'] } as ToolContext };
}
/** The agent proposes a task while it answers, and names the message only when `cites`. */
async function proposes({ question, handling }: Awaited<ReturnType<typeof asked>>, title: string, cites = false) {
  const made = await taskCreate({ caller_employee_slug: ctx.employee_slug!, title, project_id: project, ...(cites ? { source_message_id: question } : {}) }, handling);
  assert.ok(!made.isError, made.content[0]?.text);
  const { rows } = await q(`SELECT id, message_id FROM agent_actions WHERE org_id = $1 AND params->>'title' = $2`, [fx.orgId, title]);
  assert.deepEqual(rows.map((row) => row.message_id), [cites ? question : null]);
  return rows[0].id as string;
}
async function decide(as: string, id: string, decision: 'approve' | 'reject', body: object = {}) {
  const response = await fx.request(as, 'POST', `/api/agent/actions/${id}/${decision}`, body);
  assert.equal(response.status, 200, await response.clone().text());
}
/** A private room with the agent, the member and the guest. Member2 is not in it. */
async function privateRoom() {
  const id = randomUUID();
  await q("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'quiet', 'private', $3)", [id, fx.orgId, fx.people.member]);
  for (const user of [fx.people.member, fx.people.guest, fx.people.agentUser]) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  return id;
}

test('a receipt stays under the question also when the proposal named no message, for those who read one that did', options, async () => {
  const { member, member2, guest, admin } = fx.people;
  const quiet = await privateRoom();
  for (const [space, readers, others] of [[fx.spaces.team, [member, member2, guest], []], [quiet, [member, guest], [member2, admin]]] as const) {
    const work = await asked(space, member);
    const named = await proposes(work, `Named in ${space}`, true);
    const unnamed = await proposes(work, `Unnamed in ${space}`);
    for (const id of [named, unnamed]) {
      assert.equal((await get(member, `/api/agent/actions/pending-by-space?space_id=${space}`)).find((card: Line) => card.id === id)?.message_id, work.question);
      await decide(member, id, 'approve');
    }
    for (const reader of readers) {
      const [one, other] = [await lineOf(reader, named, space), await lineOf(reader, unnamed, space)];
      assert.ok(one, 'the proposal that names its message has a receipt today');
      assert.ok(other, 'and so has the other');
      assert.equal(other.message_id, work.question);
      assert.equal(other.receipt.approved_by_name, one.receipt.approved_by_name);
      // The same fields, shown or hidden alike.
      assert.deepEqual(Object.keys(other).sort(), Object.keys(one).sort());
      assert.equal(other.content_redacted, one.content_redacted);
      assert.equal(JSON.stringify(other).includes('Unnamed in'), JSON.stringify(one).includes('Named in'));
    }
    for (const outsider of others) assert.deepEqual(await settled(outsider, space), [], 'not for someone who cannot read the room');
    const elsewhere = space === quiet ? fx.spaces.team : quiet;
    assert.equal(await lineOf(member, unnamed, elsewhere), undefined, 'and in no other room');
  }
});

test('a receipt keeps what was written from a reader of the room who cannot open it', options, async () => {
  const { member, guest } = fx.people;
  const quiet = await privateRoom();
  const work = await asked(quiet, member, 'Save the plan');
  const made = await wikiCreate({ caller_employee_slug: ctx.employee_slug, title: 'Quiet plan', content: 'Only for the team' }, work.handling);
  assert.ok(!made.isError, made.content[0]?.text);
  const { rows: [page] } = await q("SELECT id FROM agent_actions WHERE channel_event_id = $1 AND action = 'wiki_create'", [work.handling.channel_event_id]);
  const tasks = [await proposes(work, 'Quiet task'), await proposes(work, 'Quiet named task', true)];
  for (const id of [page.id, ...tasks]) await decide(member, id, 'approve');
  const { rows: [saved] } = await q("SELECT id FROM wiki_pages WHERE org_id = $1 AND title = 'Quiet plan'", [fx.orgId]);
  assert.ok(saved, 'the page was saved');
  const seesPage = (await q("SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2", [fx.orgId, guest])).rows[0].role;
  assert.equal(seesPage, 'guest');
  const seated = randomUUID();
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [seated, quiet, fx.people.member2]);
  for (const id of [page.id, ...tasks]) {
    const hidden = await lineOf(guest, id, quiet);
    assert.ok(hidden, 'the guest reads that something was done');
    assert.equal(hidden.receipt.approved_by_name, 'member');
    assert.equal(hidden.content_redacted, true);
    assert.doesNotMatch(JSON.stringify(hidden), /Only for the team|Quiet plan|quiet-plan|Quiet task|Quiet named/);
    for (const reader of [member, fx.people.member2]) {
      const shown = await lineOf(reader, id, quiet);
      assert.equal(shown?.content_redacted, undefined, 'who can open it reads all of it');
      assert.match(JSON.stringify(shown), /Only for the team|Quiet task|Quiet named/);
    }
  }
  // The same rows in the other lists a guest can ask for.
  for (const path of ['/api/agent/actions/recent?limit=50', '/api/agent/actions?limit=50']) {
    assert.doesNotMatch(JSON.stringify(await get(guest, path)), /Only for the team|Quiet task|Quiet named/, path);
  }
  // A task the guest works on is one they may read about.
  await q("UPDATE tasks SET assignee_id = $1 WHERE org_id = $2 AND title = 'Quiet task'", [guest, fx.orgId]);
  assert.match(JSON.stringify(await lineOf(guest, tasks[0]!, quiet)), /Quiet task/);
});

test('what an agent did by itself without naming the message still has no receipt in the room', options, async () => {
  const { question, handling } = await asked(fx.spaces.team, fx.people.member);
  const trusted = { ...handling, trust_level: 'autonomous' as const };
  const alone = await taskCreate({ caller_employee_slug: ctx.employee_slug!, title: 'By itself', project_id: project }, trusted);
  assert.ok(!alone.isError, alone.content[0]?.text);
  const answer = await sendMessage({ caller_employee_slug: ctx.employee_slug!, target: { thread_id: question }, content: 'Done' } as never, trusted);
  assert.ok(!answer.isError, answer.content[0]?.text);
  const { rows } = await q("SELECT id FROM agent_actions WHERE channel_event_id = $1 AND approval_status = 'approved'", [handling.channel_event_id]);
  assert.equal(rows.length, 2);
  const listed = (await settled(fx.people.member)).map((row) => row.id);
  for (const { id } of rows) assert.equal(listed.includes(id), false);
});

test('a dismissed proposal leaves one line in its place: by whom, without the reason, and its content only for those who had it', options, async () => {
  const { member, member2, guest, admin } = fx.people;
  const quiet = await privateRoom();
  for (const [space, others] of [[fx.spaces.team, [member2, guest]], [quiet, [guest]]] as const) for (const cites of [true, false]) {
    const work = await asked(space, member);
    const title = `Dismissed ${cites} in ${space}`;
    const id = await proposes(work, title, cites);
    for (const reader of [member, ...others]) assert.equal(await lineOf(reader, id, space), undefined, 'nothing is said while it waits');
    await decide(member, id, 'reject', { reason: 'Too expensive for us' });
    const mine = await lineOf(member, id, space);
    assert.ok(mine, 'the person who asked and decided');
    assert.deepEqual([mine.message_id, mine.approval_status, mine.params.title, mine.error], [work.question, 'rejected', title, null]);
    assert.deepEqual([mine.receipt.dismissed_by_name, mine.receipt.approved_by_name, mine.receipt.executed_at, mine.receipt.can_undo], ['member', null, null, false]);
    assert.ok(Math.abs(Date.parse(mine.receipt.dismissed_at!) - Date.now()) < 60_000);
    for (const reader of others) {
      const line = await lineOf(reader, id, space);
      assert.ok(line, 'a reader of the room, who would read its receipt had it been approved');
      assert.equal(line.receipt.dismissed_by_name, 'member');
      assert.equal(line.content_redacted, true, 'they never had the proposal');
      assert.equal(JSON.stringify(line).includes(title), false);
    }
    for (const reader of [member, ...others]) assert.doesNotMatch(JSON.stringify(await settled(reader, space)), /Too expensive/);
    if (space === quiet) for (const outsider of [member2, admin]) assert.deepEqual(await settled(outsider, space), []);
  }
});

test('what a guest asked for is decided by an admin, and both read who dismissed it', options, async () => {
  const { guest, admin, owner, member } = fx.people;
  const work = await asked(fx.spaces.team, guest);
  const id = await proposes(work, 'Asked by a guest');
  const card = (as: string) => get(as, `/api/agent/actions/pending-by-space?space_id=${fx.spaces.team}`).then((cards: Line[]) => cards.some((one) => one.id === id));
  assert.deepEqual([await card(guest), await card(admin)], [false, true]);
  await decide(admin, id, 'reject');
  for (const [reader, content] of [[guest, false], [member, false], [admin, true], [owner, true]] as const) {
    const line = await lineOf(reader, id);
    assert.equal(line?.message_id, work.question);
    assert.equal(JSON.stringify(line).includes('Asked by a guest'), content);
  }
  assert.equal((await lineOf(admin, id))?.receipt.dismissed_by_name, 'admin');
  // The guest shares no room with the admin, and reads no name.
  assert.equal((await lineOf(guest, id))?.receipt.dismissed_by_name, HIDDEN_PERSON_NAME);
});

test('dismissed proposals keep their time in the list, and what Deft itself cancelled is not one', options, async () => {
  const { member } = fx.people;
  const work = await asked(fx.spaces.team, member);
  const [first, second, cancelled] = [await proposes(work, 'First'), await proposes(work, 'Second'), await proposes(work, 'Cancelled')];
  await decide(member, first, 'reject');
  await decide(member, second, 'approve');
  await q("UPDATE agent_actions SET approval_status = 'rejected' WHERE id = $1", [cancelled]);
  const ids = (await settled(member)).map((row) => row.id);
  assert.equal(ids.includes(cancelled), false);
  assert.ok(ids.indexOf(second) >= 0 && ids.indexOf(second) < ids.indexOf(first), 'the newest first');
  await q("UPDATE agent_action_approvers SET decided_at = decided_at - interval '2 hours' WHERE action_id = $1", [first]);
  await q("UPDATE action_receipts SET signed_at = signed_at - interval '2 hours' WHERE action_id = $1", [first]);
  const recent = (await settled(member, fx.spaces.team, `&since=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}`)).map((row) => row.id);
  assert.deepEqual([recent.includes(second), recent.includes(first)], [true, false]);
  await q('UPDATE messages SET is_deleted = true WHERE id = $1', [work.question]);
  for (const id of [first, second]) assert.equal(await lineOf(member, id), undefined, 'the question is no longer readable');
});

test('"Done" is said in the thread where the request was asked, and in a direct message beside it', options, async () => {
  const { member, agentUser } = fx.people;
  const dm = randomUUID();
  await q("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'dm', 'dm', $3)", [dm, fx.orgId, member]);
  for (const user of [member, agentUser]) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), dm, user]);
  const done = async (question: string) => (await q(`SELECT parent_id, space_id FROM messages WHERE org_id = $1
    AND metadata->>'approval_confirmation_for_message_id' = $2`, [fx.orgId, question])).rows;
  for (const decision of ['approve', 'reject'] as const) {
    const room = await asked(fx.spaces.team, member);
    await decide(member, await proposes(room, `In the room, ${decision}`, true), decision);
    assert.deepEqual(await done(room.question), [{ parent_id: room.question, space_id: fx.spaces.team }]);
    const direct = await asked(dm, member);
    await decide(member, await proposes(direct, `Direct, ${decision}`, true), decision);
    assert.deepEqual(await done(direct.question), [{ parent_id: null, space_id: dm }]);
    const inThread = await asked(fx.spaces.team, member);
    await q('UPDATE messages SET parent_id = $2 WHERE id = $1', [inThread.question, room.question]);
    await decide(member, await proposes(inThread, `In the thread, ${decision}`, true), decision);
    assert.deepEqual(await done(inThread.question), [{ parent_id: room.question, space_id: fx.spaces.team }]);
  }
});
