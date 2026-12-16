import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import pg from 'pg';
import { normalizeCompiledToolCalls } from '../src/lib/agent-action-proposals.js';
import { closeDb } from '../src/lib/db.js';
import { handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { CITATION_VARIANTS } from './fixtures/read-question-base-pinned.js';
import { SEPARATOR_VARIANTS } from './fixtures/read-question-corpus.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Round 5: only a citation read question ("According to …, what …? Cite the source page.")
// skips the write compiler and gets the runner's answer. Every other message keeps base
// 85688a3d3's behaviour: compiles, fallback cards, discussion synthesis and open drafts.
// Stubbed runner and compiler.

const url = safeTestDatabaseUrl();
const orgId = randomUUID(), ownerId = randomUUID(), peerId = randomUUID();
let client: pg.Client | undefined;
let unavailable: string | undefined;
let ready = false;
const suffix = randomUUID();
const metrics = { model: 'stub', tokens_in: 0, tokens_out: 0, duration_ms: 0 };
const result = (text: string, pendingActions: any[] = []) => ({ text, pendingActions, executedActions: [], citations: [], assistantBlocks: [], model: 'stub', tokensIn: 0, tokensOut: 0 });
const ANSWER = 'The canary share was 5 percent, per the rollout page.';
const EXACT = 'According to Beacon field log QM13, what was the canary share? Cite the source page.';
const NO_WRITE_TEXTS = [
  'Could you clarify what write action, if any, you want me to take?',
  'No write action is needed for this read-only question.',
];

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Read questions', `read-questions-${suffix}`]);
  for (const [id, name] of [[ownerId, 'Owner One'], [peerId, 'Peer Two']]) {
    await client.query('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,\'human\',false)', [id, `${id}@example.test`, name]);
    await client.query('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,\'owner\')', [randomUUID(), orgId, id]);
  }
  for (const [name, prefix] of [['Alpha', 'ALP'], ['Beta', 'BET']]) {
    await client.query('INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,$3,$4,$5)', [randomUUID(), orgId, name, prefix, ownerId]);
  }
  // A real, visible task MKT-18 for the status-card cases.
  const marketingId = randomUUID();
  await client.query('INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,$3,$4,$5)', [marketingId, orgId, 'Marketing', 'MKT', ownerId]);
  await client.query('INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by,metadata) VALUES($1,$2,$3,18,$4,\'in_progress\',$5,$5,\'{}\')', [randomUUID(), orgId, marketingId, 'Launch checklist', ownerId]);
  ready = true;
});

after(async () => {
  if (ready && client) {
    await client.query('DELETE FROM agent_actions WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM tasks WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM projects WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [[ownerId, peerId]]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

async function space() {
  const id = randomUUID();
  await client!.query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,\'public\',$4)', [id, orgId, `room-${id}`, ownerId]);
  for (const userId of [ownerId, peerId]) await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, userId]);
  return id;
}
async function message(spaceId: string, content: string, time: Date, parentId: string | null = null) {
  const id = randomUUID();
  await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at,parent_id) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, orgId, spaceId, ownerId, content, time, parentId]);
  return id;
}
function job(spaceId: string, messageId: string, content: string, parentId?: string) {
  return { id: randomUUID(), name: 'agent-reply', attempts: 1, data: { orgId, spaceId, messageId, parentId, userId: ownerId, orgName: 'Read questions', content } };
}
async function replies(spaceId: string) {
  return (await client!.query('SELECT id, content, metadata, created_at FROM messages WHERE space_id=$1 AND user_id NOT IN ($2,$3) ORDER BY created_at DESC', [spaceId, ownerId, peerId])).rows;
}
async function latestReply(spaceId: string) {
  return (await replies(spaceId))[0];
}
async function proposals(title: string) {
  return (await client!.query('SELECT approval_status FROM agent_actions WHERE org_id=$1 AND action=\'create_task\' AND params->>\'title\'=$2', [orgId, title])).rows;
}
async function statusCards() {
  return (await client!.query('SELECT params FROM agent_actions WHERE org_id=$1 AND action=\'update_task_status\' ORDER BY created_at', [orgId])).rows;
}
const failCompile = (async () => { throw new Error('a gate-read question never reaches the write compiler'); }) as any;

/** One turn on a fresh room; returns the reply and how often the compiler ran. */
async function turn(content: string, deps: { runQuery?: any; compileDraft?: any }) {
  const spaceId = await space();
  const triggerId = await message(spaceId, content, new Date());
  let compileCalls = 0;
  const compileDraft = deps.compileDraft ?? failCompile;
  await handleAgentReply(job(spaceId, triggerId, content), {
    runQuery: deps.runQuery ?? (async () => result(ANSWER)),
    compileDraft: (async (input: any) => { compileCalls += 1; return compileDraft(input); }) as any,
  } as any);
  return { spaceId, reply: await latestReply(spaceId), compileCalls };
}

/** Opens a pending "Which project?" draft in a fresh room. */
async function openDraft() {
  const spaceId = await space();
  const content = '@Defty make a task for the rollback script';
  const requestId = await message(spaceId, content, new Date(Date.now() - 5000));
  await handleAgentReply(job(spaceId, requestId, content), {
    runQuery: (async () => result('Which project?', [{ action: 'create_task', params: { title: 'Write rollback script' }, approval_tier: 'quick' }])) as any,
  });
  const asked = await latestReply(spaceId);
  assert.ok(asked.metadata.defty_pending, 'the first turn leaves a pending draft');
  return { spaceId, requestId, asked };
}
async function answerDraft(draft: Awaited<ReturnType<typeof openDraft>>, answer: string, deps: { runQuery: any; compileDraft: any }) {
  const answerId = await message(draft.spaceId, answer, new Date(new Date(draft.asked.created_at).getTime() + 1000), draft.requestId);
  await handleAgentReply(job(draft.spaceId, answerId, answer, draft.requestId), deps);
  const all = await replies(draft.spaceId);
  const old = all.find((row) => row.id === draft.asked.id);
  return { reply: all[0], old };
}

const createTask = (title: string) => (async (input: any) => ({
  ...normalizeCompiledToolCalls([{ name: 'create_task', input: { title, project_name: 'Alpha' } }], input), metrics,
})) as any;

// (a) Question-shaped writes still compile and become cards.
for (const [index, content] of [
  '@Defty Could you check the log and create a task for the rollback?',
  "@Defty What's left? Then update status on the launch task.",
  '@Defty When the PR merges, close MKT-18 and post a note in #ops.',
].entries()) {
  test(`a question-shaped write still compiles and shows a card: ${content}`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const title = `Question write ${index}`;
    const { reply, compileCalls } = await turn(content, { runQuery: async () => result('Let me draft that.'), compileDraft: createTask(title) });
    assert.equal(compileCalls, 1);
    assert.equal((await proposals(title)).length, 1, 'the card exists');
    assert.ok(reply.metadata.pending_actions?.length, 'the reply carries the card');
  });
}

// The exact question and (b) its "@Defty," / "@Defty:" variants: the runner answers.
for (const content of [`@Defty ${EXACT}`, ...SEPARATOR_VARIANTS.slice(0, 2)]) {
  test(`a read question is answered without the write compiler: ${content}`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { reply, compileCalls } = await turn(content, {});
    assert.equal(compileCalls, 0);
    assert.equal(reply.content, ANSWER);
    assert.equal(reply.metadata.defty_pending, undefined);
    assert.equal(reply.metadata.pending_actions, undefined);
  });
}


// Every listed citation variant reaches the runner without the compiler.
for (const { text, from, keptReply } of CITATION_VARIANTS) {
  test(`a citation variant (${from}) skips the write compiler`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { reply, compileCalls } = await turn(text, {});
    assert.equal(compileCalls, 0);
    // Two variants also trip base's post-message or create-task check, whose clarification still answers.
    assert.equal(reply.content, keptReply ?? ANSWER);
    assert.equal(reply.metadata.pending_actions, undefined);
  });
}

// ---- Base behaviour kept (confirm round 4 findings) ----

/** A thread with an actionable discussion; returns the runner's input for the command. */
async function threadCommand(content: string) {
  const spaceId = await space();
  const now = Date.now();
  const rootId = await message(spaceId, 'We should fix the login bug before the launch.', new Date(now - 9000));
  await message(spaceId, 'Agreed, Peer can take the login fix this week.', new Date(now - 8000), rootId);
  const commandId = await message(spaceId, content, new Date(now - 1000), rootId);
  let runnerInput: any;
  await handleAgentReply(job(spaceId, commandId, content, rootId), {
    runQuery: (async (input: any) => { runnerInput = input; return result('Here are the tasks from this thread.'); }) as any,
    compileDraft: (async () => ({ actions: [], metrics })) as any,
  } as any);
  return runnerInput;
}

for (const content of ['@Defty Could you turn this thread into tasks?', '@Defty Can you summarize this discussion into tasks?',
  '@Defty Can you turn the above into tickets?', '@Defty Can you summarize the conversation above into tasks for the launch team?']) {
  test(`discussion synthesis is kept, as at base: ${content}`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const runnerInput = await threadCommand(content);
    assert.match(runnerInput.content, /synthesize the surrounding discussion/i);
  });
}

for (const [index, content] of [
  '@Defty Not sure what broke but can we create a task for it?',
  "@Defty Here's what's left — can we create a task for it?",
  '@Defty Given what happened can we create a task for it?',
  "@Defty What's left on the launch page and could we create a task for it?",
].entries()) {
  test(`a write after an earlier question word compiles, as at base: ${content}`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const title = `Base write ${index}`;
    const { reply, compileCalls } = await turn(content, { runQuery: async () => result('Let me draft that.'), compileDraft: createTask(title) });
    assert.equal(compileCalls, 1);
    assert.equal((await proposals(title)).length, 1);
    assert.ok(reply.metadata.pending_actions?.length);
  });
}

for (const content of ['@Defty After what happened yesterday could we close MKT-18?', '@Defty Have the team close MKT-18?',
  '@Defty Have the team close MKT-18 before Friday?', '@Defty Please mark #MKT-18 done.']) {
  test(`the status card is kept, as at base: ${content}`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const before = (await statusCards()).length;
    const { reply } = await turn(content, {
      runQuery: async () => result('Looking at MKT-18.'),
      compileDraft: async () => ({ actions: [], metrics }),
    });
    const cards = await statusCards();
    assert.equal(cards.length, before + 1, 'one status card');
    assert.equal(cards.at(-1).params.new_status, 'done');
    assert.ok(reply.metadata.pending_actions?.length);
  });
}

test('a lookup with a task key is answered without the compiler, as at base', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const { reply, compileCalls } = await turn('@Defty Could you get me the link to MKT-18?', {
    compileDraft: async () => ({ actions: [], clarification: NO_WRITE_TEXTS[0], metrics }),
  });
  assert.equal(compileCalls, 0);
  assert.equal(reply.content, ANSWER);
  assert.equal(reply.metadata.defty_pending, undefined);
  assert.equal((await statusCards()).length, before);
});

for (const answer of ['Could you use the Marketing project?', 'What about #ops?', 'Alpha?', 'the Marketing project']) {
  test(`"${answer}" continues the open draft, as at base`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const draft = await openDraft();
    const clarification = 'What should the rollback task cover?';
    const { reply } = await answerDraft(draft, answer, {
      runQuery: (async () => { throw new Error('a draft answer compiles without the runner'); }) as any,
      compileDraft: (async (input: any) => { assert.equal(input.pendingDraft.answer, answer); return { actions: [], clarification, metrics }; }) as any,
    });
    assert.equal(reply.content, clarification);
    assert.ok(reply.metadata.defty_pending, 'the draft continues');
    assert.equal(reply.metadata.defty_pending.request_text, 'make a task for the rollback script');
  });
}
