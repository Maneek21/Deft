/**
 * A request in several steps does not stop at the first approval: the program
 * on the owner's computer is started again by each decision, with what was
 * asked and decided, and answers where the request was asked.
 *
 * The real channel, MCP and approval routes, with a stand-in for Claude Code.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-decision-continues-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { PassThrough } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { agentChannelEvents } from '@deft/db/schema';
import {
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, createPersonalCliHandler, DeftAgentBridgeClient, DeftAgentBridgeWorker,
  NOTHING_LEFT, PERSONAL_PROGRAM_CAPABILITY, type AgentChannelEvent, type SpawnLike,
} from '../../../packages/agent-bridge/src/index.js';
import { getAgentChannelPrincipal, issueAgentChannelToken, publishAgentChannelEvent } from '../src/lib/agent-channel.js';
import { loadAgentEventDecision, type AgentEventDecision } from '../src/lib/agent-channel-conversation.js';
import { shutdownAppRunRuntime } from '../src/lib/app-run-runtime.js';
import { closeDb, db } from '../src/lib/db.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { REQUEST_HEADER } from '../src/lib/mcp-tools/room-reads.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentRoutes } from '../src/routes/agent.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let ws: Workspace;
let maya: string, sam: string, project: string, assignedTask: string;
let agent: Awaited<ReturnType<Workspace['agent']>>;
let channelToken = '', mcpToken = '';

const outside = new Hono();
outside.route('/api/agent-channel/v1', agentChannelRoutes);
outside.route('/api/mcp/v1', mcpServerV1Routes);
const fetchImpl = ((url: string, init: RequestInit) => outside.request(url.replace(/^https?:\/\/[^/]+/, ''), init)) as unknown as typeof fetch;

/** One start of the program: what it was told, and the tools it had. */
type Run = {
  prompt: string;
  /** The delivery its tool calls name. */
  request: string;
  call: (tool: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;
};

/** The window on Maya's computer. `program` stands in for Claude Code and returns what it prints. */
function openWindow(program: (run: Run) => Promise<string>, pollLimit = 1) {
  const runs: Run[] = [];
  const errors: string[] = [];
  let working = 0, mostAtOnce = 0;
  const spawnImpl = ((_command: string, args: readonly string[]) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
    const config = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1]!, 'utf8')) as { mcpServers: { deft: { headers: Record<string, string> } } };
    const request = config.mcpServers.deft.headers['X-Deft-Channel-Event']!;
    let ended = false;
    const end = (code: number | null, answer = '') => {
      if (ended) return;
      ended = true;
      working -= 1;
      stdout.end(answer);
      stderr.end();
      setImmediate(() => child.emit('close', code));
    };
    Object.assign(child, { stdin, stdout, stderr, killed: false, exitCode: null, signalCode: null, kill: () => { end(null); return true; } });
    let prompt = '';
    stdin.on('data', (chunk) => { prompt += String(chunk); });
    stdin.on('end', () => {
      const run: Run = { prompt, request, call: (tool, given) => callTool(tool, given, request) };
      runs.push(run);
      working += 1;
      mostAtOnce = Math.max(mostAtOnce, working);
      program(run).then((answer) => end(0, answer), (error) => { errors.push(String(error)); end(1); });
    });
    return child;
  }) as unknown as SpawnLike;
  const client = new DeftAgentBridgeClient({
    channelUrl: 'http://deft.test/api/agent-channel/v1', channelToken, workerId: `window-${randomUUID()}`,
    capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, PERSONAL_PROGRAM_CAPABILITY], fetchImpl,
  });
  const worker = new DeftAgentBridgeWorker({
    client, pollLimit, replyMaxAttempts: 1,
    handler: createPersonalCliHandler({
      kind: 'claude-code', ownerUserId: maya, employeeName: 'Claude', platform: 'linux', spawnImpl, onNotice: () => {},
      mcpUrl: 'http://127.0.0.1/api/mcp/v1', mcpToken,
    }),
  });
  return {
    runs, errors,
    get mostAtOnce() { return mostAtOnce; },
    open: () => client.connect({ programState: 'ready' }),
    /** Takes work until none is left. */
    work: async (signal?: AbortSignal) => {
      for (let turn = 0; turn < 10; turn += 1) if (await worker.runOnce(signal) === 0) return;
      assert.fail('the program never runs out of work');
    },
    once: (signal?: AbortSignal) => worker.runOnce(signal),
  };
}

async function callTool(name: string, args: Record<string, unknown>, request: string) {
  const response = await outside.request('/api/mcp/v1', {
    method: 'POST',
    headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json', [REQUEST_HEADER]: request },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.json() as { error?: unknown; result?: { isError?: boolean; content?: Array<{ text: string }> } };
  return { isError: Boolean(body.error) || body.result?.isError === true, text: body.result?.content?.[0]?.text ?? JSON.stringify(body) };
}

async function decide(action: string, decision: 'approve' | 'reject', reason?: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: maya, email: 'maya@test.invalid', name: 'Maya', sid: randomUUID(), org_id: ws.orgId, role: 'owner' } as never);
    await next();
  });
  app.route('/agent', agentRoutes);
  const response = await app.request(`/agent/actions/${action}/${decision}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(reason === undefined ? {} : { reason }),
  });
  assert.equal(response.status, 200, `${decision}: ${await response.clone().text()}`);
}

const rows = async <T>(query: Parameters<Workspace['run']>[0]) => (await ws.run(query)).rows as T[];
const waiting = () => rows<{ id: string; title: string; channel_event_id: string }>(sql`SELECT id, params->>'title' AS title, channel_event_id
  FROM agent_actions WHERE org_id = ${ws.orgId} AND approval_status = 'pending' AND action = 'task_create' ORDER BY created_at, id`);
const decisions = () => rows<{ id: string; status: string; work_outcome: string | null }>(sql`SELECT id, status, work_outcome
  FROM agent_channel_events WHERE org_id = ${ws.orgId} AND kind = 'approval.resolved' ORDER BY created_at, id`);
const posted = (room: string) => rows<{ content: string; parent_id: string | null }>(sql`SELECT content, parent_id FROM messages
  WHERE space_id = ${room} AND user_id = ${agent.userId} AND coalesce(metadata->>'kind', '') <> 'system_note' ORDER BY created_at, id`);
const linesIn = async (room: string) => (await rows<{ content: string }>(sql`SELECT content FROM messages
  WHERE space_id = ${room} AND is_deleted = false AND metadata->>'kind' = 'system_note'`)).map((row) => row.content);

const createTask = (title: string) => ({ project_id: project, title });

/** Maya asks in a room or a direct message. */
async function ask(room: string, content: string, direct = false, parent: string | null = null) {
  const message = await ws.say(room, maya, content, parent);
  await handleAgentEmployeeMessage({ data: { messageId: message, spaceId: room, orgId: ws.orgId, employeeId: agent.id, isDM: direct } } as never);
  return message;
}

/** A proposal for `event`, as the agent's tools store one. */
async function proposal(event: string | null, params: Record<string, unknown> = {}, extra: { action?: string; plan?: string } = {}) {
  const id = randomUUID();
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, channel_event_id, plan_id)
    VALUES (${id}, ${ws.orgId}, ${agent.userId}, ${agent.id}, 'mcp', ${extra.action ?? 'task_create'},
      ${JSON.stringify({ ...createTask('Order fruit'), ...params })}::jsonb, 'quick', ${event}, ${extra.plan ?? null})`);
  return id;
}

const eventOf = async (source: string) => (await rows<{ id: string }>(sql`SELECT id FROM agent_channel_events
  WHERE org_id = ${ws.orgId} AND source_id = ${source} AND kind <> 'approval.resolved'`))[0]!.id;

/** Closes the request's own delivery, as after a finished first run. */
const settle = (event: string) => ws.run(sql`UPDATE agent_channel_events SET status = 'completed', claim_token = NULL WHERE id = ${event}`);

/** What the program is handed with the decision on `action`. */
async function handed(action: string): Promise<AgentEventDecision | null> {
  const [event] = await db.select().from(agentChannelEvents).where(sql`${agentChannelEvents.idempotency_key} LIKE ${`approval.resolved:${action}:%`}`);
  assert.ok(event, 'the decision is told to the agent');
  return loadAgentEventDecision(event, (await getAgentChannelPrincipal(agent.id, ws.orgId))!);
}

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Steps after a decision');
  maya = await ws.person('Maya', 'owner');
  sam = await ws.person('Sam', 'member');
  const task = await ws.task(maya);
  project = (await rows<{ project_id: string }>(sql`SELECT project_id FROM tasks WHERE id = ${task}`))[0]!.project_id;
  agent = await ws.agent('Claude', maya);
  // Before the agent makes tasks of its own, which take the next numbers.
  assignedTask = await ws.task(maya, { assigneeId: agent.userId });
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'claude_code', trust_level = 'conservative', max_daily_actions = 500 WHERE id = ${agent.id}`);
  channelToken = (await issueAgentChannelToken({ orgId: ws.orgId, employeeId: agent.id, employeeName: 'Claude', createdBy: maya })).raw;
  mcpToken = (await issueScopedEmployeeMcpToken({
    orgId: ws.orgId, employeeId: agent.id, createdBy: maya, resourceScopes: ['read:workspace', 'write:workspace'], bcryptRounds: 4,
  })).raw;
});

beforeEach(async () => {
  if (options.skip) return;
  for (const table of ['action_receipts', 'agent_channel_delivery_attempts', 'agent_action_approvers', 'agent_actions', 'agent_channel_events', 'agent_channel_connections']) {
    await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
  }
});

after(async () => {
  if (ws) await ws.drop();
  await shutdownAppRunRuntime();
  await closeDb();
});

test('a request in several steps goes on after every approval and ends without a word', options, async () => {
  const room = await ws.room('private', [maya, sam, agent.userId]);
  await ws.say(room, sam, 'The shop opens on Monday.');
  const desk = openWindow(async (run) => {
    if (run.prompt.includes('Event: message.created')) {
      const made = await run.call('task_create', createTask('Order fruit'));
      assert.equal(made.isError, false, made.text);
      return 'I proposed the first task. The label task comes after it.';
    }
    if (run.prompt.includes('Order fruit') && !run.prompt.includes('"title":"Print labels"')) {
      const made = await run.call('task_create', createTask('Print labels'));
      assert.equal(made.isError, false, made.text);
      return 'The first task is there. I proposed the second one.';
    }
    return NOTHING_LEFT;
  });
  await desk.open();

  const question = await ask(room, '<p>@claude make a task <b>Order fruit</b>. When it is there, make <b>Print labels</b>.</p>');
  await desk.work();
  const [first] = await waiting();
  assert.equal(first?.title, 'Order fruit');

  await ws.say(room, sam, 'Do not forget the apples.', question);
  await decide(first!.id, 'approve');
  await desk.work();
  assert.equal(desk.runs.length, 2, 'the approval starts it again');
  const second = desk.runs[1]!;
  const [decision] = await decisions();
  assert.equal(second.request, decision!.id);
  for (const text of [
    `Event: approval.resolved | Source: message | Work item: ${decision!.id}`,
    'Your owner approved your proposal, and it was carried out.',
    '> Maya: @claude make a task Order fruit. When it is there, make Print labels.',
    '> You: I proposed the first task. The label task comes after it.',
    '> Sam: Do not forget the apples.',
    '"title":"Order fruit"',
    '"task_id":"',
  ]) assert.ok(second.prompt.includes(text), `${text}\n\nmissing in\n\n${second.prompt}`);
  assert.ok(!second.prompt.includes('The shop opens on Monday.'), 'only the thread of the request is read');

  const [next, ...more] = await waiting();
  assert.deepEqual([next?.title, next?.channel_event_id, more.length], ['Print labels', decision!.id, 0]);
  await decide(next!.id, 'approve');
  await desk.work();
  assert.equal(desk.runs.length, 3);
  assert.match(desk.runs[2]!.prompt, /> Maya: @claude make a task Order fruit/, 'the first request, two decisions back');
  assert.match(desk.runs[2]!.prompt, /Your other steps for this request, oldest first:\n> task_create "Order fruit": done \{.*"task_id":"/);

  assert.deepEqual(await posted(room), [
    { content: 'I proposed the first task. The label task comes after it.', parent_id: question },
    { content: 'The first task is there. I proposed the second one.', parent_id: question },
  ], 'nothing left to do is not posted');
  assert.deepEqual((await decisions()).map((row) => [row.status, row.work_outcome]), [['completed', 'completed'], ['completed', 'completed']]);
  assert.deepEqual(await linesIn(room), [], 'no line about waiting or working is left behind');
  assert.deepEqual(desk.errors, []);
  await desk.work();
  assert.equal(desk.runs.length, 3, 'a decision is told once');
});

test('after a rejection the agent knows, with the reason, and answers in the same thread', options, async () => {
  const room = await ws.room('private', [maya, agent.userId]);
  const question = await ask(room, '@claude make a task Order fruit');
  await settle(await eventOf(question));
  const step = await proposal(await eventOf(question));
  await decide(step, 'reject', 'Call it Order apples');
  const desk = openWindow(async () => 'Then I will call it Order apples.');
  await desk.open();
  await desk.work();
  assert.equal(desk.runs.length, 1);
  assert.ok(desk.runs[0]!.prompt.includes('Your owner rejected your proposal, so it was not carried out.'));
  assert.ok(desk.runs[0]!.prompt.includes('Reason:\n> Call it Order apples'), desk.runs[0]!.prompt);
  assert.deepEqual(await posted(room), [{ content: 'Then I will call it Order apples.', parent_id: question }]);
});

test('the agent hears a decision also when the database stopped the telling once', options, async () => {
  const room = await ws.room('private', [maya, agent.userId]);
  const event = await eventOf(await ask(room, '@claude make a task Order fruit'));
  await settle(event);
  const name = `stop_once_${randomUUID().replaceAll('-', '')}`;
  await ws.run(sql.raw(`CREATE SEQUENCE ${name}`));
  // A sequence keeps its count when the step is taken back.
  await ws.run(sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF nextval('${name}') % 2 = 1 THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END IF; RETURN NEW; END $$`));
  await ws.run(sql.raw(`CREATE TRIGGER ${name} BEFORE INSERT ON agent_channel_events FOR EACH ROW
    WHEN (NEW.org_id = '${ws.orgId}' AND NEW.kind = 'approval.resolved') EXECUTE FUNCTION ${name}()`));
  try {
    for (const decision of ['approve', 'reject'] as const) await decide(await proposal(event), decision);
  } finally {
    await ws.run(sql.raw(`DROP TRIGGER ${name} ON agent_channel_events`));
    await ws.run(sql.raw(`DROP FUNCTION ${name}()`));
    await ws.run(sql.raw(`DROP SEQUENCE ${name}`));
  }
  assert.equal((await decisions()).length, 2);
});

test('the answer to a direct message goes to the direct message, and in a thread to that thread', options, async () => {
  const direct = await ws.room('dm', [maya, agent.userId]);
  const desk = openWindow(async () => 'Next step.');
  await desk.open();
  for (const parent of [null, await ws.say(direct, maya, 'An older message')]) {
    const question = await ask(direct, 'make a task Order fruit', true, parent);
    await settle(await eventOf(question));
    await decide(await proposal(await eventOf(question)), 'approve');
    await desk.work();
    assert.deepEqual((await posted(direct)).at(-1), { content: 'Next step.', parent_id: parent });
  }
  assert.equal(desk.runs.length, 2);
});

test('the answer to a task goes to the task, and to a document comment under that comment', options, async () => {
  const desk = openWindow(async () => 'Next step.');
  await desk.open();
  const task = assignedTask;
  await ws.run(sql`UPDATE tasks SET description = 'Three ideas, then add the best one.' WHERE id = ${task}`);
  const comment = randomUUID();
  await ws.run(sql`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES (${comment}, ${ws.orgId}, ${task}, ${maya}, '@claude and a colour')`);
  const { documentId, commentId } = await ws.commentedDocument(maya, [maya, agent.userId]);
  const asked = {
    'task.assigned': { sourceKind: 'task', sourceId: task, payload: { task_id: task, title: 'Pick a name' } },
    'task.commented': { sourceKind: 'task', sourceId: task, payload: { task_id: task, comment_id: comment, content: '@claude and a colour' } },
    // An approved edit moves what the comment was about. The answer still goes there.
    'document.commented': { sourceKind: 'document_comment', sourceId: commentId, payload: {
      document_id: documentId, comment_id: commentId, reply_id: null, text: 'shorter please', block_id: 'gone', anchor_quote: 'changed since', document_revision: 1 } },
  } as const;
  const expected = {
    'task.assigned': '> Task: Pick a name\n> Task ID: ' + task + '\n> Maya assigned this task to you.\n> Three ideas, then add the best one.',
    'task.commented': '> Task: Pick a name\n> Task ID: ' + task + '\n> Maya: @claude and a colour',
    'document.commented': `> Document: Name ideas\n> Document ID: ${documentId}\n> Comment ID: ${commentId}\n> Maya: shorter please`,
  };
  for (const kind of ['task.assigned', 'task.commented', 'document.commented'] as const) {
    const { event } = await publishAgentChannelEvent({
      orgId: ws.orgId, employeeId: agent.id, kind, ...asked[kind], actorUserId: maya, idempotencyKey: `test:${randomUUID()}`,
    });
    await settle(event!.id);
    await decide(await proposal(event!.id), 'approve');
    await desk.work();
    assert.ok(desk.runs.at(-1)!.prompt.includes(expected[kind]), desk.runs.at(-1)!.prompt);
  }
  assert.equal(desk.runs.length, 3);
  assert.equal((await rows(sql`SELECT id FROM task_comments WHERE task_id = ${task} AND user_id = ${agent.userId} AND content LIKE '%Next step.%'`)).length, 2);
  assert.deepEqual(await rows(sql`SELECT body_text FROM document_comment_replies WHERE comment_id = ${commentId}`), [{ body_text: 'Next step.' }]);
  assert.deepEqual((await decisions()).map((row) => row.status), ['completed', 'completed', 'completed']);
});

test('a decision on a document comment still arrives when document reading is turned off', options, async () => {
  const { documentId, commentId } = await ws.commentedDocument(maya, [maya, agent.userId]);
  const desk = openWindow(async () => NOTHING_LEFT);
  await desk.open();
  const { event } = await publishAgentChannelEvent({
    orgId: ws.orgId, employeeId: agent.id, kind: 'document.commented', sourceKind: 'document_comment', sourceId: commentId, actorUserId: maya,
    payload: { document_id: documentId, comment_id: commentId, text: 'shorter please' }, idempotencyKey: `test:${randomUUID()}`,
  });
  await settle(event!.id);
  await decide(await proposal(event!.id), 'approve');
  const limited = randomUUID();
  await ws.run(sql`INSERT INTO mcp_tokens(id, org_id, agent_employee_id, principal_kind, name, token_hash, token_prefix, scopes, created_by)
    VALUES (${limited}, ${ws.orgId}, ${agent.id}, 'agent', 'Test', ${limited}, 'limited', '{}'::text[], ${maya})`);
  try {
    await desk.work();
    assert.equal(desk.runs.length, 1);
    const prompt = desk.runs[0]!.prompt;
    assert.ok(prompt.includes(commentId));
    assert.ok(prompt.includes(documentId));
    assert.match(prompt, /Maya: shorter please/);
    assert.doesNotMatch(prompt, /Name ideas/);
    assert.match(prompt, /no access to documents/i);
  } finally {
    await ws.run(sql`DELETE FROM mcp_tokens WHERE org_id = ${ws.orgId} AND id = ${limited}`);
  }
});

test('the step after a decision on a document comment reaches what the request reached', options, async () => {
  const { documentId, commentId } = await ws.commentedDocument(maya, [maya, agent.userId]);
  const answers: Array<{ isError: boolean; text: string }> = [];
  const desk = openWindow(async (run) => {
    answers.push(await run.call('document_get', { document_id: documentId }), await run.call('task_create', createTask('Print labels')));
    return 'Next step.';
  });
  await desk.open();
  const { event } = await publishAgentChannelEvent({
    orgId: ws.orgId, employeeId: agent.id, kind: 'document.commented', sourceKind: 'document_comment', sourceId: commentId, actorUserId: maya,
    payload: { document_id: documentId, comment_id: commentId, text: 'order fruit, then print labels' }, idempotencyKey: `test:${randomUUID()}`,
  });
  await settle(event!.id);
  await decide(await proposal(event!.id), 'approve');
  await desk.work();
  assert.deepEqual(answers.map((answer) => answer.isError), [false, false], JSON.stringify(answers));
  assert.deepEqual((await waiting()).map((step) => step.title), ['Print labels']);
});

test('two decisions at once are taken one after the other, and the second sees the first', options, async () => {
  const room = await ws.room('private', [maya, agent.userId]);
  const event = await eventOf(await ask(room, '@claude make two tasks'));
  await settle(event);
  const steps = [await proposal(event, { title: 'Order fruit' }), await proposal(event, { title: 'Print labels' })];
  await Promise.all(steps.map((step) => decide(step, 'approve')));
  const desk = openWindow(async () => { await new Promise((done) => setTimeout(done, 100)); return NOTHING_LEFT; }, 5);
  await desk.open();
  await desk.work();
  assert.deepEqual([desk.runs.length, desk.mostAtOnce], [2, 1]);
  for (const run of desk.runs) assert.match(run.prompt, /Your other steps for this request, oldest first:\n> task_create "(Order fruit|Print labels)": done/);
  assert.deepEqual(await posted(room), []);
});

test('a decision made while the first run is still going waits for it', options, async () => {
  const room = await ws.room('private', [maya, agent.userId]);
  const desk = openWindow(async (run) => {
    if (!run.prompt.includes('Event: message.created')) return NOTHING_LEFT;
    await run.call('task_create', createTask('Order fruit'));
    await decide((await waiting())[0]!.id, 'approve');
    assert.equal(desk.runs.length, 1);
    return 'I proposed a task.';
  });
  await desk.open();
  await ask(room, '@claude make a task Order fruit');
  await desk.work();
  assert.deepEqual([desk.runs.length, desk.mostAtOnce, desk.errors], [2, 1, []]);
  assert.deepEqual((await posted(room)).map((row) => row.content), ['I proposed a task.']);
});

test('one decision starts one run, whatever happens to the connection, the window or the agent', options, async () => {
  const room = await ws.room('private', [maya, agent.userId]);
  const freed = () => ws.run(sql`UPDATE agent_channel_events SET lease_expires_at = now() - interval '1 minute' WHERE org_id = ${ws.orgId} AND kind = 'approval.resolved' AND claim_token IS NOT NULL`);
  const approved = async () => {
    const event = await eventOf(await ask(room, '@claude make a task Order fruit'));
    await settle(event);
    await decide(await proposal(event), 'approve');
  };
  const stopped = 'I could not finish this: I was stopped while going on after your decision. Mention me again if something is still open.';

  // Paused before its answer arrives: the answer is given after Resume, without another run.
  await approved();
  const paused = openWindow(async () => {
    await ws.run(sql`UPDATE agent_employees SET is_active = false WHERE id = ${agent.id}`);
    return 'Next step.';
  });
  await paused.open();
  await paused.once();
  assert.deepEqual(await posted(room), []);
  await ws.run(sql`UPDATE agent_employees SET is_active = true WHERE id = ${agent.id}`);
  await freed();
  await paused.work();
  assert.equal(paused.runs.length, 1);
  assert.deepEqual((await posted(room)).map((row) => row.content), ['Next step.']);

  // The window is closed in the middle. The next one says so and leaves it at that.
  await approved();
  const closing = new AbortController();
  const closed = openWindow(async () => { closing.abort(); return 'never heard'; });
  await closed.open();
  await closed.once(closing.signal);
  assert.equal(closed.runs.length, 1);
  await freed();
  const reopened = openWindow(async () => 'a second run');
  await reopened.open();
  await reopened.work();
  assert.equal(reopened.runs.length, 0);
  assert.deepEqual((await posted(room)).map((row) => row.content), ['Next step.', stopped]);
  assert.deepEqual((await decisions()).map((row) => row.status), ['completed', 'failed']);
});

test('a decision nobody asked for in a conversation starts nothing', options, async () => {
  const room = await ws.room('private', [maya, agent.userId]);
  const event = await eventOf(await ask(room, '@claude make a task Order fruit'));
  await settle(event);
  const byItself = await proposal(null);
  const planStep = await proposal(event, {}, { plan: randomUUID() });
  for (const action of [byItself, planStep]) {
    await decide(action, 'approve');
    assert.equal(await handed(action), null);
  }
  const desk = openWindow(async () => 'unasked');
  await desk.open();
  await desk.work();
  assert.equal(desk.runs.length, 0);
  assert.deepEqual(await posted(room), []);
  assert.deepEqual((await decisions()).map((row) => row.work_outcome), ['completed', 'completed']);
});

test('the program is handed only what the agent may read, and nothing Deft added to the proposal', options, async () => {
  const room = await ws.room('private', [maya, sam, agent.userId]);
  const question = await ask(room, '@claude make a task Order fruit');
  const event = await eventOf(question);
  await settle(event);
  await ws.say(room, sam, 'before the decision', question);
  const step = await proposal(event, { __deft_internal: 'x', resolved_project_id: project, api_key: 'k' });
  await decide(step, 'approve');
  await ws.say(room, sam, 'after the decision', question);
  await ws.run(sql`UPDATE agent_actions SET result = ${JSON.stringify({ task_id: 't1', note: 'not an id', project: { id: 'p1' } })}::jsonb WHERE id = ${step}`);

  const decision = await handed(step);
  assert.deepEqual(decision?.proposal, {
    action: 'task_create', state: 'done', params: { title: 'Order fruit', project_id: project, api_key: '[redacted]' }, result: { task_id: 't1' }, reason: null,
  });
  assert.deepEqual(decision?.since.map((item) => item.text), ['before the decision']);
  assert.deepEqual(decision?.other_steps, []);
  assert.equal(decision?.started_before, false);

  await ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${agent.userId}`);
  assert.equal(await handed(step), null, 'nothing once the agent has lost the room');
  await ws.join(room, agent.userId);
  assert.ok(await handed(step));
  await ws.run(sql`UPDATE messages SET is_deleted = true WHERE id = ${question}`);
  assert.equal(await handed(step), null, 'nothing once the request was taken back');
});

test('an older program gets the event it knows', options, async () => {
  const room = await ws.room('private', [maya, agent.userId]);
  const event = await eventOf(await ask(room, '@claude make a task Order fruit'));
  await settle(event);
  await decide(await proposal(event), 'approve');
  const client = new DeftAgentBridgeClient({
    channelUrl: 'http://deft.test/api/agent-channel/v1', channelToken, workerId: 'older',
    capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, PERSONAL_PROGRAM_CAPABILITY], fetchImpl,
  });
  await client.connect({ programState: 'ready' });
  const { events } = await client.pollEvents({ limit: 5 });
  const [told] = events as [AgentChannelEvent];
  assert.equal(events.length, 1);
  assert.equal(told.conversation, null);
  assert.deepEqual(Object.keys(told.payload).sort(), ['action', 'action_id', 'decision', 'execution_status', 'reason', 'summary', 'task_id']);
  await client.ackEvent({ eventId: told.id, claimToken: told.claim_token!, state: 'completed' });
  assert.deepEqual(await db.select({ status: agentChannelEvents.status }).from(agentChannelEvents).where(eq(agentChannelEvents.id, told.id)), [{ status: 'completed' }]);
});
