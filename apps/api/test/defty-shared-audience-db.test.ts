/**
 * FIX158: Defty reads with the asker's access, but answers to an audience:
 * everyone who can read the conversation. Found live on release 157: in a
 * public room the owner asked Defty about a project and its threaded reply
 * named a restricted task; a member and a guest read that reply, and both get
 * 404 on the task itself.
 *
 * In a conversation others can read (a room, a thread in a room, a group DM,
 * a DM between two people) Defty uses only records every reader can see, and
 * says when it left something out. A 1:1 DM with Defty behaves as before.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { runAgentQuery } from '../src/lib/agent-runner.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { handleAgentReply, resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { compileDeftyActionDraft } from '../src/lib/agent-action-proposals.js';
import { deftyConversationAudience, projectsNamedIn, taskAudience, SHARED_CONVERSATION_REFUSAL } from '../src/lib/defty-audience.js';
import { messageRoutes } from '../src/routes/messages.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const run = randomUUID().replace(/-/g, '').slice(0, 8);
const org = randomUUID();
const owner = randomUUID(), mia = randomUUID(), gus = randomUUID(), agentUser = randomUUID(), employee = randomUUID();
const project = randomUUID(), otherProject = randomUUID();
const prefix = `LQ${run.slice(0, 3).toUpperCase()}`;
const openTitle = `Open roadmap zq${run}`;
const restrictedTitle = `Salary bands zq${run}`;
const restrictedKey = `${prefix}-2`;
const openTask = randomUUID(), restrictedTask = randomUUID();
const publicRoom = randomUUID(), privateRoom = randomUUID(), groupDm = randomUUID(), deftyDm = randomUUID();
const humanDm = randomUUID(), agentRoom = randomUUID(), secretRoom = randomUUID();
const secretMessage = `zqsecretmsg${run}`;
const privateNote = randomUUID();
const ownerDrive = randomUUID();
const noteCanary = `zqnote${run}`;
const wikiCanary = `zqwiki${run}`;
const calendarCanary = `zqcalendar${run}`;
/** The fixed line Defty adds when it held something back. */
const LEFT_OUT = 'Some items were left out because not everyone here can see them.';

let client: pg.Client | undefined;
let unavailable: string | undefined;
let ready = false;
let deftyUser = '';

const people: Array<[string, string, 'owner' | 'member' | 'guest']> = [
  [owner, 'Olu Owner', 'owner'],
  [mia, 'Mia Member', 'member'],
  [gus, 'Gus Guest', 'guest'],
];

async function q(text: string, values: unknown[] = []) {
  return client!.query(text, values);
}

async function room(id: string, type: string, name: string, members: string[]) {
  await q('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [id, org, name, type, owner]);
  for (const userId of members) {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [id, userId]);
  }
}

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [org, 'Audience Org', `audience-${run}`]);
  for (const [id, name, role] of people) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, 'human', false)`, [id, `${role}-${run}@audience.test`, name]);
    await q('INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3)', [org, id, role]);
  }
  // A BYOA agent employee; the agent test limits it to the other project.
  await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Ada Agent', 'agent', true)`, [agentUser, `agent-${run}@audience.test`]);
  await q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'member')`, [org, agentUser]);
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, max_daily_actions,
      daily_action_count, created_by, is_active, is_deleted, project_ids)
    VALUES ($1, $2, $3, 'Ada Agent', $4, 'custom', 'test', 'standard', 50, 0, $5, true, false, $6::text[])`,
  [employee, org, agentUser, `ada-${run}`, owner, []]);
  deftyUser = await ensureDeftyMembership(org);

  await room(publicRoom, 'public', `open-${run}`, [owner, mia, gus, deftyUser]);
  await room(privateRoom, 'private', `closed-${run}`, [owner, mia, deftyUser]);
  await room(groupDm, 'group_dm', `group-${run}`, [owner, mia, deftyUser]);
  await room(deftyDm, 'dm', `defty-dm-${run}`, [owner, deftyUser]);
  await room(humanDm, 'dm', `human-dm-${run}`, [owner, mia, deftyUser]);
  await room(agentRoom, 'private', `agents-${run}`, [owner, agentUser, deftyUser]);
  await room(secretRoom, 'private', `secret-${run}`, [owner, mia]);

  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, $3, $4, null, 10), ($5, $2, $6, $7, null, 10)`,
    [project, org, `Launch pilot ${run}`, prefix, otherProject, `Other ${run}`, `LR${run.slice(0, 3).toUpperCase()}`]);
  // The project is linked to the public room, so the guest there sees its open tasks.
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)', [project, publicRoom]);
  const restricted = JSON.stringify({ visibility: 'restricted', visible_user_ids: [] });
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, description, created_by, assignee_id, metadata, status, priority)
    VALUES ($1, $2, $3, 1, $4, 'open work', $5, $6, null, 'todo', 'p2'),
           ($7, $2, $3, 2, $8, 'pay review', $5, null, $9::jsonb, 'todo', 'p1')`,
  [openTask, org, project, openTitle, owner, mia, restrictedTask, restrictedTitle, restricted]);

  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
    [org, secretRoom, owner, `The ${secretMessage} plan zq${run}`]);
  // On the drives branch notes are documents (F15, the #629 merge): the owner's
  // private note is a document in their own My drive, which nobody else opens.
  await q(`INSERT INTO drives (id, org_id, name, kind, owner_user_id, created_by) VALUES ($1, $2, 'My drive', 'personal', $3, $3)`,
    [ownerDrive, org, owner]);
  await q(`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role, added_by)
    VALUES (gen_random_uuid()::text, $1, $2, 'user', $3, 'full', $3)`, [org, ownerDrive, owner]);
  const noteJson = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', attrs: { id: `zq-note-${run}` }, content: [{ type: 'text', text: noteCanary }] }] });
  await q(`INSERT INTO documents (id, org_id, drive_id, title, content_json, content_text, size_bytes, created_by)
    VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
  [privateNote, org, ownerDrive, `Owner note zq${run}`, noteJson, noteCanary, Buffer.byteLength(noteJson), owner]);
  await q(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content)
    VALUES (gen_random_uuid()::text, $1, 'user', $2, 'concept', $3, $4, $5)`,
  [org, owner, `Owner wiki zq${run}`, `owner-wiki-${run}`, `The owner's plan is ${wikiCanary}.`]);
  await q(`INSERT INTO events (id, org_id, user_id, source, event_type, external_id, title, timestamp, metadata)
    VALUES (gen_random_uuid()::text, $1, $2, 'native', 'calendar_event', $3, $3, now(), '{}'::jsonb)`, [org, owner, calendarCanary]);
  ready = true;
});

after(async () => {
  if (ready && client) {
    await q('DELETE FROM job_queue WHERE org_id = $1', [org]).catch(() => {});
    await q('DELETE FROM events WHERE org_id = $1', [org]);
    await q('DELETE FROM agent_actions WHERE org_id = $1', [org]);
    await q('DELETE FROM messages WHERE org_id = $1', [org]);
    await q('DELETE FROM wiki_pages WHERE org_id = $1', [org]);
    await q('DELETE FROM documents WHERE org_id = $1', [org]);
    await q('DELETE FROM drive_members WHERE org_id = $1', [org]);
    await q('DELETE FROM drives WHERE org_id = $1', [org]);
    await q('DELETE FROM tasks WHERE org_id = $1', [org]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)', [org]);
    await q('DELETE FROM projects WHERE org_id = $1', [org]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [org]);
    await q('DELETE FROM spaces WHERE org_id = $1', [org]);
    await q('DELETE FROM agent_employees WHERE org_id = $1', [org]);
    await q('DELETE FROM org_members WHERE org_id = $1', [org]);
    await q('DELETE FROM orgs WHERE id = $1', [org]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[owner, mia, gus, agentUser]]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

const text = (value: unknown) => JSON.stringify(value) ?? '';
const leaksRestricted = (value: string) => value.includes(restrictedTitle) || value.includes(restrictedKey) || value.includes(restrictedTask);

function readerApp(viewer: string) {
  const role = people.find(([id]) => id === viewer)![2];
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    // A guest's session claims 'member': only org_members makes them a guest.
    ctx.set('user', { id: viewer, org_id: org, email: `${role}-${run}@audience.test`, sid: 's', role: role === 'guest' ? 'member' : role } as never);
    await next();
  });
  hono.route('/api/messages', messageRoutes);
  hono.route('/api/tasks', taskRoutes);
  return hono;
}

/** What `viewer` reads in the thread under `rootId`, through the API. */
async function threadAs(viewer: string, rootId: string): Promise<{ status: number; body: string }> {
  const res = await readerApp(viewer).request(`/api/messages/${rootId}/thread`);
  return { status: res.status, body: await res.text() };
}

/**
 * Runs Defty's reply for `content` in `spaceId` with a provider stand-in that
 * calls `toolName` once and then repeats every tool result word for word, as a
 * model summarising its reads would. Returns every provider request body.
 */
async function deftyReply(t: any, input: { spaceId: string; content: string; toolName: string; toolInput: Record<string, unknown>; parentId?: string;
  /** Calls made one per round, in order, before the model answers; defaults to the one call above. */
  toolCalls?: Array<{ name: string; input: Record<string, unknown> }>;
  /** Only to prove that a call to a tool that was not offered is still refused. */
  callsUnofferedTools?: boolean;
  /** Model rounds allowed; a sequence of n calls needs n + 1 for the model to answer. */
  maxIterations?: number }) {
  const sequence = input.toolCalls ?? [{ name: input.toolName, input: input.toolInput }];
  const triggerId = randomUUID();
  await q('INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES ($1, $2, $3, $4, $5, $6)',
    [triggerId, org, input.spaceId, owner, input.content, input.parentId ?? null]);
  const keys = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_URL'] as const;
  const savedEnv = Object.fromEntries(keys.map((key) => [key, env[key]]));
  const savedProcess = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const configured = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: 'test', OPENROUTER_API_KEY: '', OLLAMA_URL: '' };
  Object.assign(env, configured); Object.assign(process.env, configured);
  const bodies: string[] = [];
  /** Every text the embedding provider was asked for, in order. */
  const embedded: string[] = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (address: unknown, init?: RequestInit) => {
    if (String(address).includes('/embeddings')) embedded.push(JSON.parse(String(init?.body)).input);
    if (String(address).includes('/embeddings')) return Response.json({ data: [{ embedding: Array(1536).fill(0) }] });
    const body = typeof init?.body === 'string' ? init.body : '';
    bodies.push(body);
    let parsed: any = {};
    try { parsed = JSON.parse(body); } catch { parsed = {}; }
    const items: any[] = Array.isArray(parsed.input) ? parsed.input : [];
    const outputs = items.filter((item) => item?.type === 'function_call_output').map((item) => String(item.output));
    const next = sequence[outputs.length];
    const offersTool = Boolean(next) && Array.isArray(parsed.tools) && parsed.tools.some((tool: any) => tool?.name === next!.name);
    const reply = (words: string) => Response.json({ status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: words }] }], usage: { input_tokens: 1, output_tokens: 1 } });
    if (offersTool || (next && input.callsUnofferedTools)) {
      return Response.json({ status: 'completed', output: [{ type: 'function_call', name: next!.name, call_id: `call-${randomUUID()}`,
        arguments: JSON.stringify(next!.input) }], usage: { input_tokens: 1, output_tokens: 1 } });
    }
    if (outputs.length > 0) return reply(`Here is what I found: ${outputs.join('\n')}`);
    return reply('ok');
  });
  try {
    const runQuery = ((params: Parameters<typeof runAgentQuery>[0]) => runAgentQuery({ ...params, skipVerification: true, maxIterations: input.maxIterations ?? 2 })) as any;
    await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 1, data: {
      orgId: org, spaceId: input.spaceId, messageId: triggerId, userId: owner, orgName: 'Audience Org', content: input.content,
      ...(input.parentId ? { parentId: input.parentId } : {}),
    } } as any, { io: null, runQuery } as any);
  } finally {
    fetchMock.mock.restore();
    Object.assign(env, savedEnv);
    for (const key of keys) {
      if (savedProcess[key] === undefined) delete process.env[key];
      else process.env[key] = savedProcess[key];
    }
  }
  const replies = (await q(`SELECT id, content, parent_id FROM messages WHERE org_id = $1 AND space_id = $2 AND user_id = $3
      AND created_at >= (SELECT created_at FROM messages WHERE id = $4) ORDER BY created_at`, [org, input.spaceId, deftyUser, triggerId])).rows;
  return { triggerId, bodies, replies, embedded };
}

/** The one tool a shared conversation offers in place of the lookups refused there. */
const ASK_TOOL = 'ask_in_direct_message';
const offeredIn = (body: string): string[] => (JSON.parse(body).tools ?? []).map((offered: any) => String(offered.name));

/** Defty posted only the fixed refusal: no sources, not the room's own messages either, and no private data. */
async function assertFixedRefusal(result: Awaited<ReturnType<typeof deftyReply>>) {
  assert.equal(result.replies.length, 1);
  // The room-context check can independently hold something back and append
  // #629's existing, fixed footer. Neither form names a record.
  assert.ok([SHARED_CONVERSATION_REFUSAL, `${SHARED_CONVERSATION_REFUSAL}\n\n_${LEFT_OUT}_`].includes(result.replies[0].content),
    `only the fixed refusal and optional existing footer are posted: ${result.replies[0].content}`);
  const [stored] = (await q('SELECT metadata FROM messages WHERE id = $1', [result.replies[0].id])).rows;
  assert.equal(stored.metadata?.citations, undefined, 'a refusal shows no sources: it read nothing');
  for (const seen of [...result.bodies, JSON.stringify(stored.metadata)]) {
    for (const secret of [restrictedTitle, secretMessage, noteCanary, calendarCanary]) assert.ok(!seen.includes(secret), `${secret} is not shown`);
  }
}

const tool = (name: string, params: Record<string, unknown>, conversationId?: string) =>
  executeToolCall(name, params, org, owner, conversationId);

/** Runs `work` with an embedding provider that answers with `vector`, or fails without one; returns every text it was asked for. */
async function withEmbeddings<T>(t: any, vector: number[] | null, work: () => Promise<T>): Promise<{ value: T; embedded: string[] }> {
  const savedKey = env.OPENAI_API_KEY;
  const embedded: string[] = [];
  Object.assign(env, { OPENAI_API_KEY: 'test' });
  const fetchMock = t.mock.method(globalThis, 'fetch', async (address: unknown, init?: RequestInit) => {
    assert.ok(String(address).includes('/embeddings'));
    embedded.push(JSON.parse(String(init?.body)).input);
    return vector ? Response.json({ data: [{ embedding: vector }] }) : new Response('unavailable', { status: 503 });
  });
  try {
    return { value: await work(), embedded };
  } finally {
    fetchMock.mock.restore();
    Object.assign(env, { OPENAI_API_KEY: savedKey });
  }
}

describe('FIX158 Defty answers to its audience', { skip: !url }, () => {
  for (const [surface, spaceId, threaded] of [
    ['public room', publicRoom, false], ['thread', publicRoom, true],
    ['private room', privateRoom, false], ['group DM', groupDm, false],
  ] as const) {
    for (const [label, content] of [
      ['calendar', "@Defty what's on my calendar this week?"],
      ['team workload', '@Defty show me the team workload'],
    ] as const) {
      test(`FIX159 ${surface}: a ${label} question gets the safe DM refusal, with no sources`, async (t) => {
        if (!ready) { t.skip(unavailable); return; }
        const parentId = threaded ? randomUUID() : undefined;
        if (parentId) await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1,$2,$3,$4,$5)',
          [parentId, org, spaceId, owner, 'Question thread']);
        // One of the room's own messages is given to the model with the question.
        await q('INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5)',
          [org, spaceId, mia, `Earlier note zqchip${run}`, parentId ?? null]);
        const result = await deftyReply(t, { spaceId, content, toolName: ASK_TOOL, toolInput: {}, parentId });
        assert.ok(result.bodies.some((body) => body.includes('SHARED_CONVERSATION_READ_UNAVAILABLE')), 'the call was made and refused');
        await assertFixedRefusal(result);
      });
    }
  }
  // A model may still name a lookup it was not offered: the gate refuses it.
  for (const [toolName, content] of [
    ['check_calendar', "@Defty what's on my calendar this week?"],
    ['get_team_workload', '@Defty show me the team workload'],
  ] as const) {
    test(`FIX159 public room: ${toolName}, called although it is not offered, is still refused`, async (t) => {
      if (!ready) { t.skip(unavailable); return; }
      const result = await deftyReply(t, { spaceId: publicRoom, content, toolName, toolInput: {}, callsUnofferedTools: true });
      assert.ok(!offeredIn(result.bodies[0]!).includes(toolName), 'it was not offered');
      assert.ok(result.bodies.some((body) => body.includes('SHARED_CONVERSATION_READ_UNAVAILABLE')), 'the call was made and refused');
      await assertFixedRefusal(result);
    });
  }
  for (const toolName of ['check_calendar', 'get_team_workload']) {
    test(`FIX159 1:1 DM: ${toolName} still answers normally`, async (t) => {
      if (!ready) { t.skip(unavailable); return; }
      const result = await deftyReply(t, { spaceId: deftyDm, content: '@Defty show my calendar and team workload', toolName, toolInput: {} });
      assert.equal(result.replies.length, 1);
      assert.match(result.replies[0].content, /Here is what I found/);
      if (toolName === 'check_calendar') assert.ok(result.replies[0].content.includes(calendarCanary), 'their own calendar is read');
      assert.ok(!offeredIn(result.bodies[0]!).includes(ASK_TOOL), 'nothing is left out here, so there is nothing to ask elsewhere');
      assert.ok(!result.replies[0].content.includes(SHARED_CONVERSATION_REFUSAL));
      assert.ok(!result.replies[0].content.includes('I could not verify'));
    });
  }
  test('direct message without an App: a request for a contact record is answered from the empty search', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const result = await deftyReply(t, { spaceId: deftyDm, content: '@Defty Find the contact record for Acme', toolName: 'module_record_search',
      toolInput: { query: 'Acme' } });
    assert.equal(result.replies.length, 1);
    assert.match(result.replies[0].content, /Here is what I found/);
    assert.ok(!result.replies[0].content.includes('I could not verify'), result.replies[0].content);
  });
  test('FIX159 a real failed room lookup keeps the generic fallback', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const result = await deftyReply(t, { spaceId: privateRoom, content: '@Defty read my note', toolName: 'read_note', toolInput: {} });
    assert.match(result.replies[0]?.content, /I could not verify the workspace facts and approval requirements/);
  });
  test('public room: the reply a member and a guest read names no restricted task, and says something was left out', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    // Someone named the restricted task in the room earlier: the room context must not resolve it either.
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)',
      [org, publicRoom, owner, `Reminder: ${restrictedKey} is due Friday`]);
    const { triggerId, bodies, replies } = await deftyReply(t, {
      spaceId: publicRoom, content: `@Defty summarize Launch pilot ${run}`,
      toolName: 'search_tasks', toolInput: { project_name: `Launch pilot ${run}` },
    });
    assert.equal(replies.length, 1, 'Defty replied once');
    assert.equal(replies[0].parent_id, triggerId, 'in a room the reply is threaded off the question');
    for (const viewer of [mia, gus]) {
      const who = viewer === mia ? 'member' : 'guest';
      const task = await readerApp(viewer).request(`/api/tasks/${restrictedTask}`);
      assert.equal(task.status, 404, `the ${who} cannot open the restricted task itself`);
      const read = await threadAs(viewer, triggerId);
      assert.equal(read.status, 200, `the ${who} can read the thread`);
      assert.ok(!leaksRestricted(read.body), `the ${who} must not read the restricted task through Defty's reply`);
      assert.ok(read.body.includes(openTitle), 'tasks everyone here can see are still answered');
      assert.ok(read.body.includes(LEFT_OUT), 'the reply says something was left out');
    }
    assert.ok(!bodies.some((body) => body.includes(restrictedTitle)), 'the model is never shown the restricted task in a shared room');
  });

  test('thread in a room: a threaded question is answered to the room\'s readers', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const rootId = randomUUID();
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
      [rootId, org, publicRoom, mia, 'How is the pilot going?']);
    const { bodies, replies } = await deftyReply(t, {
      spaceId: publicRoom, parentId: rootId, content: `@Defty what is open in Launch pilot ${run}?`,
      toolName: 'search_tasks', toolInput: { query: `zq${run}` },
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].parent_id, rootId, 'the reply stays in the thread');
    assert.ok(!bodies.some((body) => body.includes(restrictedTitle)));
    const read = await threadAs(gus, rootId);
    assert.equal(read.status, 200);
    assert.ok(!leaksRestricted(read.body), 'the guest must not read the restricted task in the thread');
    assert.ok(read.body.includes(openTitle));
  });

  test('private room, group DM and a DM between two people are shared: the restricted task is held back', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    for (const [label, conversation] of [['private room', privateRoom], ['group DM', groupDm], ['DM with a person', humanDm]] as const) {
      const search = await tool('search_tasks', { query: `zq${run}` }, conversation);
      assert.ok(!leaksRestricted(text(search)), `${label}: search_tasks must not return the restricted task`);
      assert.ok(text(search).includes(openTitle), `${label}: an open task is still found`);
      const detail = await tool('get_task_detail', { task_identifier: restrictedKey }, conversation);
      assert.ok(!text(detail).includes(restrictedTitle), `${label}: get_task_detail must not name the restricted task`);
      const progress = await tool('get_project_progress', { project_name: `Launch pilot ${run}` }, conversation);
      assert.ok(!leaksRestricted(text(progress)), `${label}: project progress must not name the restricted task`);
      assert.equal((progress.result as any)?.total_tasks ?? (progress.result as any)?.total, 1, `${label}: counts include only what everyone can see`);
    }
  });

  test('a 1:1 DM with Defty behaves exactly as today: the asker sees their restricted task', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const search = await tool('search_tasks', { query: `zq${run}` }, deftyDm);
    assert.ok(text(search).includes(restrictedTitle), 'the asker alone reads their own restricted task');
    const detail = await tool('get_task_detail', { task_identifier: restrictedKey }, deftyDm);
    assert.ok(text(detail).includes(restrictedTitle));
    const workload = await tool('get_team_workload', {}, deftyDm);
    assert.ok(!text(workload).includes('SHARED_CONVERSATION'), 'no tool is refused in a private DM');
    const { replies } = await deftyReply(t, {
      spaceId: deftyDm, content: `@Defty what is in Launch pilot ${run}?`, toolName: 'search_tasks', toolInput: { query: `zq${run}` },
    });
    assert.equal(replies.length, 1);
    assert.ok(replies[0].content.includes(restrictedTitle), 'the DM answer still names the asker\'s restricted task');
    assert.ok(!replies[0].content.includes(LEFT_OUT), 'nothing is left out in a private DM');
  });

  test('a member-owned agent keeps its project limit in private rooms', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const unscoped = await tool('search_tasks', { query: `zq${run}` }, agentRoom);
    assert.ok(!leaksRestricted(text(unscoped)), 'the restricted task is held back from the agent');
    assert.ok(text(unscoped).includes(openTitle), 'an agent with no project limit sees the open task');
    // Limited to the other project, the agent cannot see even the open task.
    await q('UPDATE agent_employees SET project_ids = $2::text[] WHERE id = $1', [employee, [otherProject]]);
    try {
      const scoped = await tool('search_tasks', { query: `zq${run}` }, agentRoom);
      assert.ok(!text(scoped).includes(openTitle), 'a task outside the agent\'s project scope is held back');
      // Joining an open public room does not impose the agent's project limit on people there.
      await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [publicRoom, agentUser]);
      const publicScoped = await tool('search_tasks', { query: `zq${run}` }, publicRoom);
      assert.ok(text(publicScoped).includes(openTitle), 'the project limit belongs to the agent');
      assert.ok(!leaksRestricted(text(publicScoped)), 'the people in the room still count');
      // A paused employee reads nothing now: its agent is not a reader, and
      // with only the asker reading, the room answers as a private DM does.
      await q('UPDATE agent_employees SET is_active = false WHERE id = $1', [employee]);
      const paused = await tool('search_tasks', { query: `zq${run}` }, publicRoom);
      assert.ok(text(paused).includes(openTitle), 'a paused agent is not a reader of the public room');
      assert.ok(!leaksRestricted(text(paused)), 'the public room is still shared: the restricted task stays held back');
      const alone = await tool('search_tasks', { query: `zq${run}` }, agentRoom);
      assert.ok(text(alone).includes(restrictedTitle), 'with the agent paused, the asker is the only reader');
    } finally {
      await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [publicRoom, agentUser]);
      await q('UPDATE agent_employees SET project_ids = $2::text[], is_active = true WHERE id = $1', [employee, []]);
    }
  });

  test('messages, notes and wiki: only what every reader can open', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const messages = await tool('search_messages', { query: secretMessage }, publicRoom);
    assert.ok(!text(messages).includes(secretMessage), 'a message from a room not everyone here can read is held back');
    const dmMessages = await tool('search_messages', { query: secretMessage }, deftyDm);
    assert.ok(text(dmMessages).includes(secretMessage), 'in the asker\'s own DM it is found');
    const notes = await tool('search_notes', { query: noteCanary }, publicRoom);
    assert.ok(!text(notes).includes(noteCanary), 'the asker\'s private note is held back');
    // The documents rule holds it (the #629 merge): the list says that something was left out, and the left-out signal.
    assert.deepEqual(notes.result, { notes: [], count: 0, some_left_out: true });
    assert.deepEqual(notes.withheldDocuments, [{ type: 'document', id: privateNote }]);
    assert.equal(notes.withheld, true);
    const note = await tool('read_note', { note_id: privateNote }, publicRoom);
    assert.ok(!text(note).includes(noteCanary));
    assert.equal(note.withheld, true);
    const wiki = await tool('wiki_search', { query: wikiCanary }, publicRoom);
    assert.ok(!text(wiki).includes(wikiCanary), 'the asker\'s own wiki page is held back');
    const dmNote = await tool('read_note', { note_id: privateNote }, deftyDm);
    assert.ok(text(dmNote).includes(noteCanary), 'in the asker\'s own DM the note is read');
  });

  test('review: a room name only the asker can read is not listed in a shared conversation', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const roomA = randomUUID(), roomB = randomUUID();
    await room(roomA, 'private', `payroll-a-${run}`, [owner]);
    await room(roomB, 'private', `payroll-b-${run}`, [owner]);
    const shared = await tool('search_messages', { query: 'x', space_name: 'payroll' }, publicRoom);
    assert.ok(!text(shared).includes(`payroll-a-${run}`) && !text(shared).includes(roomA), 'no private room name or id in a room others read');
    const own = await tool('search_messages', { query: 'x', space_name: 'payroll' }, deftyDm);
    assert.ok(text(own).includes(`payroll-a-${run}`), "in the asker's own DM the rooms are still listed");
    const audience = await deftyConversationAudience(org, publicRoom, owner);
    const draft = [{ action: 'post_message', params: { space_name: 'payroll', content: 'hi' } }];
    const held = await resolvePendingActionTargets(org, owner, publicRoom, draft, '', audience);
    assert.ok(!held.warnings.join(' ').includes(`payroll-a-${run}`), 'the post-target warning names no private room');
    assert.match(held.warnings.join(' '), /not everyone here can see/);
    // A partial name never completes to a room not every reader can read.
    const solo = randomUUID();
    await room(solo, 'private', `eng-leadership-comp-${run}`, [owner]);
    const partial = [{ action: 'post_message', params: { space_name: `eng-leadership-comp`, content: 'hi' } }];
    const sharedPartial = await resolvePendingActionTargets(org, owner, publicRoom, partial, '', audience);
    assert.equal(sharedPartial.actions.length, 0, 'no card for a partial name of a private room');
    assert.ok(!sharedPartial.warnings.join(' ').includes(`eng-leadership-comp-${run}`), 'its full name is not shown');
    const ownPartial = await resolvePendingActionTargets(org, owner, deftyDm, partial, '');
    assert.equal(ownPartial.actions[0]?.params.space_id, solo, "in the asker's own DM it still resolves");
  });

  test('review: the action compiler offers only projects every agent reader may see', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await q('UPDATE agent_employees SET project_ids = $2::text[] WHERE id = $1', [employee, [otherProject]]);
    const keys = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_URL'] as const;
    const savedEnv = Object.fromEntries(keys.map((key) => [key, env[key]]));
    const savedProcess = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const configured = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: 'test', OPENROUTER_API_KEY: '', OLLAMA_URL: '' };
    Object.assign(env, configured); Object.assign(process.env, configured);
    const bodies: string[] = [];
    const fetchMock = t.mock.method(globalThis, 'fetch', async (_address: unknown, init?: RequestInit) => {
      bodies.push(typeof init?.body === 'string' ? init.body : '');
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }],
        usage: { input_tokens: 1, output_tokens: 1 } });
    });
    try {
      const audience = await deftyConversationAudience(org, agentRoom, owner);
      await compileDeftyActionDraft({ orgId: org, requesterId: owner, sourceSpaceId: agentRoom, audience,
        promptContent: 'create a task to review the budget', sourceMessageId: randomUUID() }).catch(() => undefined);
      // A project hint worked out with the asker's access is dropped when it names a project out of scope.
      await compileDeftyActionDraft({ orgId: org, requesterId: owner, sourceSpaceId: agentRoom, audience,
        projectNameHint: `Launch pilot ${run}`,
        promptContent: 'create a task to review the budget', sourceMessageId: randomUUID() }).catch(() => undefined);
    } finally {
      fetchMock.mock.restore();
      Object.assign(env, savedEnv);
      for (const key of keys) {
        if (savedProcess[key] === undefined) delete process.env[key];
        else process.env[key] = savedProcess[key];
      }
      await q('UPDATE agent_employees SET project_ids = $2::text[] WHERE id = $1', [employee, []]);
    }
    assert.ok(bodies.length > 0, 'the compiler asked the provider');
    assert.ok(!bodies.some((body) => body.includes(`Launch pilot ${run}`)), "a project outside the agent reader's scope is not offered");
    assert.ok(bodies.some((body) => body.includes(`Other ${run}`)), 'a project inside it is');
  });

  test('review: what the automatic wiki lookup and the room context leave out is said', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    // The owner's own wiki page matches the question; no tool is called.
    const wiki = await deftyReply(t, { spaceId: privateRoom, content: `@Defty what is ${wikiCanary}?`, toolName: 'no_such_tool', toolInput: {} });
    assert.ok(!wiki.bodies.some((body) => body.includes(`plan is ${wikiCanary}`)), 'the page never reaches the model in a shared room');
    assert.ok(wiki.replies[0]?.content.includes(LEFT_OUT), 'the reply says something was left out');
    // The restricted task is named by key in the room; the room context does not resolve it.
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)',
      [org, groupDm, owner, `Remember ${restrictedKey} before Friday`]);
    const pack = await deftyReply(t, { spaceId: groupDm, content: '@Defty hello there', toolName: 'no_such_tool', toolInput: {} });
    assert.ok(!pack.bodies.some((body) => body.includes(restrictedTitle)));
    assert.ok(pack.replies[0]?.content.includes(LEFT_OUT), 'the reply says the room context left something out');
    const dm = await deftyReply(t, { spaceId: deftyDm, content: `@Defty what is ${wikiCanary}?`, toolName: 'no_such_tool', toolInput: {} });
    assert.ok(!dm.replies[0]?.content.includes(LEFT_OUT), 'nothing is left out in a private DM');
  });

  test('an unrelated agent without a membership cannot restrict a public room, even with a guest owner', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const bo = randomUUID(), boEmployee = randomUUID();
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Bo Agent', 'agent', true)`, [bo, `bo-${run}@audience.test`]);
    await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, max_daily_actions,
        daily_action_count, created_by, is_active, is_deleted, project_ids)
      VALUES ($1, $2, $3, 'Bo Agent', $4, 'custom', 'test', 'standard', 50, 0, $5, true, false, $6::text[])`,
    [boEmployee, org, bo, `bo-${run}`, owner, [otherProject]]);
    try {
      const search = await tool('search_tasks', { query: `zq${run}` }, publicRoom);
      assert.ok(text(search).includes(openTitle));
      await q('UPDATE agent_employees SET created_by = $2 WHERE id = $1', [boEmployee, gus]);
      const result = await tool('search_tasks', { query: `zq${run}` }, publicRoom);
      assert.ok(text(result).includes(openTitle), 'the guest can see the open task');
      assert.ok(!leaksRestricted(text(result)), 'the guest still limits the answer');
    } finally {
      await q('DELETE FROM agent_employees WHERE id = $1', [boEmployee]);
      await q('DELETE FROM users WHERE id = $1', [bo]);
    }
  });

  test('only the task audience checks who owns the agents on a shared account', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const clone = randomUUID();
    const check = async (counts: boolean) => {
      const room = await deftyConversationAudience(org, publicRoom, owner);
      const task = await taskAudience(org, openTask, owner);
      assert.equal(room.readerIds.includes(agentUser), false);
      assert.equal(task.readerIds.includes(agentUser), counts);
      assert.ok(room.readerIds.includes(gus) && task.readerIds.includes(gus), 'the guest with access still counts');
    };
    try {
      await check(false);
      await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by)
        VALUES ($1, $2, $3, 'Clone', $4, 'custom', 'test', $5)`, [clone, org, agentUser, `clone-${run}`, gus]);
      await check(true);
      await q('UPDATE agent_employees SET created_by = $2 WHERE id = $1', [clone, mia]);
      await check(false);
      await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, mia]);
      await check(true);
      await q('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [org, mia]);
      await q(`UPDATE agent_employees SET heartbeat_overrides = '{"owner_left":true}' WHERE id = $1`, [clone]);
      await check(true);
    } finally {
      await q('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [org, mia]);
      await q('DELETE FROM agent_employees WHERE id = $1', [clone]);
    }
  });

  test('an agent assigned a restricted task still counts there', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await q('UPDATE tasks SET assignee_id = $2 WHERE id = $1', [restrictedTask, agentUser]);
    try {
      const audience = await taskAudience(org, restrictedTask, owner);
      assert.deepEqual(audience.readerIds, [owner, agentUser].sort());
    } finally {
      await q('UPDATE tasks SET assignee_id = NULL WHERE id = $1', [restrictedTask]);
    }
  });

  // 169: a refused tool no longer ends the turn. Its refusal goes back to the
  // model as a tool error and the turn goes on with the reads every reader
  // may see; the fixed refusal is the reply only when nothing was read.
  test('169 blockers: a lookup not offered here, then a task read: the room gets the answer, held to every reader', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { triggerId, bodies, replies } = await deftyReply(t, {
      spaceId: publicRoom, content: `@Defty what is blocking Launch pilot ${run}, and who can unblock it?`, toolName: ASK_TOOL, toolInput: {},
      toolCalls: [{ name: ASK_TOOL, input: {} }, { name: 'search_tasks', input: { project_name: `Launch pilot ${run}` } }], maxIterations: 3,
    });
    assert.equal(replies.length, 1, 'Defty replied once');
    assert.ok(!replies[0].content.includes(SHARED_CONVERSATION_REFUSAL), 'not the fixed refusal');
    assert.ok(replies[0].content.includes(openTitle), 'the allowed read answered');
    assert.ok(replies[0].content.includes(LEFT_OUT), 'what not every reader can see was left out, and said');
    for (const viewer of [mia, gus]) {
      const read = await threadAs(viewer, triggerId);
      assert.equal(read.status, 200);
      assert.ok(!leaksRestricted(read.body), 'no reader reads the restricted task through the reply');
    }
    assert.ok(!bodies.some((body) => body.includes(restrictedTitle)), 'the model is never shown the restricted task');
    const refusedOutput = bodies.map((body) => body).find((body) => body.includes('SHARED_CONVERSATION_READ_UNAVAILABLE'));
    assert.ok(refusedOutput, 'the refusal went back to the model as the tool result');
    assert.match(refusedOutput!, /Nothing was read/);
    assert.match(refusedOutput!, /search_tasks/, 'it names the tools that can be used here');
    assert.ok(!replies[0].content.includes(ASK_TOOL), 'the refusal does not name the stand-in tool');
  });

  test('169 CI summary: a lookup not offered here, then this room\'s messages: Defty answers', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const ciPost = `CI build zqci${run} passed on main`;
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)',
      [org, publicRoom, mia, ciPost]);
    const { replies } = await deftyReply(t, {
      spaceId: publicRoom, content: '@Defty sum up what CI posted here today', toolName: ASK_TOOL, toolInput: {},
      toolCalls: [{ name: ASK_TOOL, input: {} }, { name: 'search_messages', input: { query: `zqci${run}` } }], maxIterations: 3,
    });
    assert.equal(replies.length, 1);
    assert.ok(!replies[0].content.includes(SHARED_CONVERSATION_REFUSAL), 'not the fixed refusal');
    assert.ok(replies[0].content.includes(`zqci${run}`), 'the room\'s own messages answered');
    assert.ok(!replies[0].content.includes(secretMessage), 'nothing from a room the readers cannot read');
  });

  test('169 only refused tools: the fixed refusal, with no source chips', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)',
      [org, publicRoom, mia, `Earlier note zqchip${run}`]);
    await assertFixedRefusal(await deftyReply(t, {
      spaceId: publicRoom, content: '@Defty who can unblock the status page?', toolName: ASK_TOOL, toolInput: {},
      toolCalls: [{ name: ASK_TOOL, input: {} }, { name: ASK_TOOL, input: {} }],
    }));
  });

  test('project names and short codes need enough context to identify the project', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const audience = await deftyConversationAudience(org, publicRoom, owner);
    const phoenix = randomUUID(), partners = randomUUID();
    try {
      await q(`INSERT INTO projects (id,org_id,name,prefix,lead_id) VALUES
        ($1,$3,'Phoenix','PHX',$4),($2,$3,'Partner Relations','PR',$4)`, [phoenix, partners, org, owner]);
      for (const term of ['Phoenix', 'project phoenix', 'project: phoenix', 'pHoEnIx project', 'PHX-12', 'phx-12',
        'project phx', 'PHX project', 'project PR', 'project: PHX', 'project:phx', 'partner RELATIONS']) {
        assert.equal((await projectsNamedIn(audience, `What is open in ${term}?`)).length, 1, term);
      }
      for (const term of ['open PR tasks', 'phx', 'PR-12a', 'projects PR', 'superphoenix',
        'What about phoenix?', 'Is PHOENIX open?', 'Phoenix is a city.', 'Any news? Phoenix is a city.']) {
        assert.deepEqual(await projectsNamedIn(audience, term), [], term);
      }
      await q("UPDATE projects SET name='Launch' WHERE id=$1", [phoenix]);
      assert.deepEqual(await projectsNamedIn(audience, 'When do we launch the blog post?'), []);
      assert.deepEqual(await projectsNamedIn(audience, 'Launch the blog post'), []);
      assert.equal((await projectsNamedIn(audience, 'What is due in Launch?')).length, 1);
      await q("UPDATE projects SET name='Alpha42' WHERE id=$1", [phoenix]);
      assert.equal((await projectsNamedIn(audience, 'alpha42 tasks')).length, 1);
    } finally {
      await q('DELETE FROM projects WHERE id IN ($1,$2)', [phoenix, partners]);
    }
  });

  test('asked in a room about a project not everyone there can see: Defty says so and offers a direct message', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const otherTitle = `Rename the direct message zqother${run}`;
    // Gus is a guest in this room. Link only the other project so it is the
    // only one whose tasks a lookup here could bring back for everyone.
    await q('UPDATE project_spaces SET project_id = $1 WHERE project_id = $2 AND space_id = $3', [otherProject, project, publicRoom]);
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status, priority)
      VALUES (gen_random_uuid()::text, $1, $2, 1, $3, $4, $4, 'todo', 'p2')`, [org, otherProject, otherTitle, owner]);
    const refusal = 'I can only use what everyone here can see. For more, ask me in a direct message.';
    const name = `Launch pilot ${run}`;
    try {
      for (const [question, , toolName, toolInput] of [
        [`@Defty what are my tasks in ${name}?`, name, 'list_my_tasks', {}],
        [`@Defty what are my tasks in ${name.toLowerCase()}?`, name.toLowerCase(), 'search_tasks', {}],
        [`@Defty how is project ${prefix} going?`, prefix, 'get_project_progress', { project_name: `Other ${run}` }],
        [`@Defty who has ${prefix}-1?`, prefix, 'get_task_detail', { task_identifier: `${prefix}-1` }],
      ] as Array<[string, string, string, Record<string, unknown>]>) {
        const { replies, bodies } = await deftyReply(t, { spaceId: publicRoom, content: question, toolName, toolInput });
        assert.equal(replies.length, 1, question);
        assert.ok([refusal, `${refusal}\n\n_${LEFT_OUT}_`].includes(replies[0].content), `${question} -> ${replies[0].content}`);
        assert.ok(!bodies.some((body) => body.includes(otherTitle)), 'another project\'s tasks are not looked up in its place');
      }

      // Both projects named: the one everyone can see is answered, the other is said.
      const both = await deftyReply(t, { spaceId: publicRoom, content: `@Defty compare ${name} and Other ${run}`, toolName: 'search_tasks', toolInput: { project_name: `Other ${run}` } });
      assert.equal(both.replies.length, 1);
      assert.ok(both.replies[0].content.includes(otherTitle), both.replies[0].content);
      assert.ok(both.replies[0].content.includes(refusal), both.replies[0].content);

      // The other project alone, and the first one in a direct message, are answered as before.
      const shown = await deftyReply(t, { spaceId: publicRoom, content: `@Defty what is open in Other ${run}?`, toolName: 'search_tasks', toolInput: { project_name: `Other ${run}` } });
      assert.ok(shown.replies[0].content.includes(otherTitle), shown.replies[0].content);
      assert.ok(!shown.replies[0].content.includes("I can only use what everyone here can see."), shown.replies[0].content);
      const alone = await deftyReply(t, { spaceId: deftyDm, content: `@Defty what are my tasks in ${name}?`, toolName: 'search_tasks', toolInput: { project_name: name } });
      assert.ok(alone.replies[0].content.includes(openTitle), alone.replies[0].content);
      assert.ok(!alone.replies[0].content.includes("I can only use what everyone here can see."), alone.replies[0].content);
    } finally {
      await q('UPDATE project_spaces SET project_id = $1 WHERE project_id = $2 AND space_id = $3', [project, otherProject, publicRoom]);
      await q('DELETE FROM tasks WHERE project_id = $1', [otherProject]);
    }
  });

  test('a project everyone in the room can see is answered as before', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { replies } = await deftyReply(t, { spaceId: publicRoom, content: `@Defty what is open in Launch pilot ${run}?`, toolName: 'search_tasks', toolInput: { project_name: `Launch pilot ${run}` } });
    assert.ok(replies[0].content.includes(openTitle), replies[0].content);
    assert.ok(!replies[0].content.includes("I can only use what everyone here can see."), replies[0].content);
  });

  test('one lookup in a shared conversation asks for its query embedding once', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const near = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0));
    const far = Array.from({ length: 1536 }, (_, index) => (index === 1 ? 1 : 0));
    const word = `zqembed${run}`;
    // A guest reads the public room, so company pages are looked up in the private one.
    // Two company pages with the same words: only the vector puts the second first.
    const pages = [[`far-${run}`, far, 'org', null], [`near-${run}`, near, 'org', null], [`own-${run}`, near, 'user', owner]] as const;
    for (const [slug, vector, scope, userId] of pages) {
      await q(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, embedding)
        VALUES (gen_random_uuid()::text, $1, $2, $3, 'concept', 'Embedding page', $4, $5, $6::vector)`,
      [org, scope, userId, slug, `${word} ${scope}scope`, JSON.stringify(vector)]);
    }
    const slugs = (response: { result: any }) => response.result.pages.map((page: any) => page.slug);
    try {
      const search = { query: `zq${run}` };
      const tasks = await withEmbeddings(t, near, () => tool('search_tasks', search, publicRoom));
      assert.deepEqual(tasks.embedded, [search.query], 'search_tasks asks once');
      assert.deepEqual((tasks.value.result as any[]).map((row) => row.id), [openTask]);
      assert.equal(tasks.value.withheld, true, 'the restricted task is still said to be left out');

      const wiki = await withEmbeddings(t, near, () => tool('wiki_search', { query: word }, privateRoom));
      assert.deepEqual(wiki.embedded, [word], 'wiki_search asks once');
      assert.deepEqual(slugs(wiki.value), [`near-${run}`, `far-${run}`], 'ranked by the vector, the own page held back');
      assert.equal(wiki.value.withheld, true);

      const failedTasks = await withEmbeddings(t, null, () => tool('search_tasks', search, publicRoom));
      assert.deepEqual(failedTasks.embedded, [search.query], 'a failed request is not repeated for the comparison');
      assert.deepEqual(failedTasks.value, tasks.value, 'both reads fall back to the word search');
      const failedWiki = await withEmbeddings(t, null, () => tool('wiki_search', { query: word }, privateRoom));
      assert.deepEqual(failedWiki.embedded, [word]);
      assert.deepEqual(slugs(failedWiki.value).sort(), [`far-${run}`, `near-${run}`]);
      assert.equal(failedWiki.value.withheld, true);

      await q('DELETE FROM wiki_pages WHERE org_id = $1 AND slug = $2', [org, `own-${run}`]);
      const all = await withEmbeddings(t, near, () => tool('wiki_search', { query: word }, privateRoom));
      assert.deepEqual(slugs(all.value), [`near-${run}`, `far-${run}`]);
      assert.equal(all.value.withheld, undefined, 'both reads rank by the same vector: nothing looks left out');

      const none = await withEmbeddings(t, near, async () => {
        await tool('search_tasks', { status: 'todo' }, publicRoom);
        await tool('wiki_search', { query: '!!' }, publicRoom);
      });
      assert.deepEqual(none.embedded, [], 'a lookup that needs no embedding asks for none');
    } finally {
      await q('DELETE FROM wiki_pages WHERE org_id = $1 AND slug = ANY($2::text[])', [org, pages.map(([slug]) => slug)]);
    }
  });

  test('another query in the same turn, or the same one again, asks for its own embedding', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const first = { query: `zq${run}` }, second = { query: `roadmap zq${run}` };
    const { embedded, replies } = await deftyReply(t, {
      spaceId: publicRoom, content: '@Defty what is open?', toolName: 'search_tasks', toolInput: {}, maxIterations: 4,
      toolCalls: [{ name: 'search_tasks', input: first }, { name: 'wiki_search', input: second }, { name: 'search_tasks', input: first }],
    });
    assert.deepEqual(embedded.filter((asked) => asked.includes(run)), [first.query, second.query, first.query], 'nothing is kept between lookups');
    assert.ok(replies[0].content.includes(openTitle) && replies[0].content.includes(LEFT_OUT));
  });

  test('every other read tool is refused in a shared conversation with "ask me in a DM"', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    for (const name of ['get_team_workload', 'get_user_activity', 'recall', 'check_calendar', 'search_decisions', 'module_list', 'wiki_suggest_update', ASK_TOOL]) {
      const refused = await tool(name, {}, publicRoom);
      assert.equal((refused.result as any)?.code, 'SHARED_CONVERSATION_READ_UNAVAILABLE', `${name} is refused in a shared room`);
      assert.equal(refused.sharedConversationRefused, true, 'only the audience gate marks a shared refusal');
      assert.match(String((refused.result as any)?.error), /direct message/i);
    }
  });
});
