import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import pg from 'pg';
import { normalizeCompiledToolCalls } from '../src/lib/agent-action-proposals.js';
import { closeDb } from '../src/lib/db.js';
import { handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { SEPARATOR_VARIANTS } from './fixtures/read-question-corpus.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A read question gets the runner's answer, never the write compiler's text.
// Writes, including question-shaped ones, still compile. Stubbed runner and
// compiler; `writeIntent` forces the compile path where a test needs it.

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
const NO_WRITE = /write action/i;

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
async function turn(content: string, deps: { runQuery?: any; compileDraft?: any; writeIntent?: (content: string) => boolean }) {
  const spaceId = await space();
  const triggerId = await message(spaceId, content, new Date());
  let compileCalls = 0;
  const compileDraft = deps.compileDraft ?? failCompile;
  await handleAgentReply(job(spaceId, triggerId, content), {
    runQuery: deps.runQuery ?? (async () => result(ANSWER)),
    compileDraft: (async (input: any) => { compileCalls += 1; return compileDraft(input); }) as any,
    ...(deps.writeIntent ? { writeIntent: deps.writeIntent } : {}),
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
for (const content of [`@Defty ${EXACT}`, ...SEPARATOR_VARIANTS]) {
  test(`a read question is answered without the write compiler: ${content}`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { reply, compileCalls } = await turn(content, {});
    assert.equal(compileCalls, 0);
    assert.equal(reply.content, ANSWER);
    assert.equal(reply.metadata.defty_pending, undefined);
    assert.equal(reply.metadata.pending_actions, undefined);
  });
}

// (c) and (d): read questions full of change words get no card, no
// destination question and no pending draft (no deterministic fallback either).
for (const content of [
  '@Defty When is the close date for the MKT-18 task?',
  '@Defty Did anyone mark MKT-18 done on the status page?',
  '@Defty Who moved MKT-18 to in review on the board, and when did the status change?',
  '@Defty Why did someone update MKT-18?',
  '@Defty What was the canary share in the rollout page?',
  '@Defty Where is the post about the release in the channel?',
  '@Defty Did the post in #ops mention the close date?',
]) {
  test(`a read question with change words gets the plain answer: ${content}`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { reply, compileCalls } = await turn(content, {});
    assert.equal(compileCalls, 0);
    assert.equal(reply.content, ANSWER, 'no destination or write question replaces the answer');
    assert.equal(reply.metadata.pending_actions, undefined, 'no fallback card');
    assert.equal(reply.metadata.defty_pending, undefined);
  });
}

// (e) D, post-run recovery compile: the compile path is forced and the stub
// compiler returns zero candidates with each no-write text.
for (const noWrite of NO_WRITE_TEXTS) {
  test(`D: the exact question compiled to no candidate keeps the runner answer (${noWrite.slice(0, 28)}…)`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { reply, compileCalls } = await turn(`@Defty ${EXACT}`, {
      writeIntent: () => true,
      compileDraft: async () => ({ actions: [], clarification: noWrite, summary: noWrite, metrics }),
    });
    assert.equal(compileCalls, 1, 'the forced compile path ran');
    assert.equal(reply.content, ANSWER);
    assert.doesNotMatch(reply.content, NO_WRITE);
    assert.equal(reply.metadata.defty_pending, undefined);
    assert.equal(reply.metadata.pending_actions, undefined);
  });
}

test('D: zero candidates with warnings sends neither the warnings nor a pending draft', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const { reply, compileCalls } = await turn(`@Defty ${EXACT}`, {
    writeIntent: () => true,
    compileDraft: async () => ({ actions: [], warnings: ['Which channel did you mean: #ops or #ops-alerts?'], metrics }),
  });
  assert.equal(compileCalls, 1);
  assert.equal(reply.content, ANSWER);
  assert.equal(reply.metadata.proposal_preparation_warnings, undefined);
  assert.equal(reply.metadata.defty_pending, undefined);
});

test('D: an auxiliary-led question without "?" compiles, and zero candidates keep the answer', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  // Write intent by wording and not a question to the gate, so it compiles.
  const { reply, compileCalls } = await turn('@Defty Did anyone update MKT-18 on the status page', {
    compileDraft: async () => ({ actions: [], clarification: NO_WRITE_TEXTS[0], metrics }),
  });
  assert.equal(compileCalls, 1);
  assert.equal(reply.content, ANSWER);
  assert.equal(reply.metadata.defty_pending, undefined);
});

test('D: the second compile site (after the run) keeps the runner answer too', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  // No write intent, so no recovery compile; the runner's approval wording
  // sends the turn to the later compile site instead.
  const text = 'The canary share was 5 percent; nothing is queued for approval.';
  const { reply, compileCalls } = await turn('@Defty Tell me the canary share from the QM13 log.', {
    runQuery: async () => result(text),
    compileDraft: async () => ({ actions: [], clarification: NO_WRITE_TEXTS[0], summary: NO_WRITE_TEXTS[1], metrics }),
  });
  assert.equal(compileCalls, 1);
  assert.equal(reply.content, text);
  assert.equal(reply.metadata.defty_pending, undefined);
});

// Condition 5: the runner sees the whole message, so a missed command can
// still become a proposal on a runner turn.
for (const [label, writeIntent] of [['gate-read turn', undefined], ['forced compile path', () => true]] as const) {
  test(`a pending action from the runner on a ${label} shows its card`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const title = `Runner card ${label}`;
    const { reply, compileCalls } = await turn(`@Defty ${EXACT}`, {
      ...(writeIntent ? { writeIntent } : {}),
      runQuery: async () => result('I drafted a task for review.', [{ action: 'create_task', params: { title, project_name: 'Alpha' }, approval_tier: 'quick' }]),
    });
    assert.equal(compileCalls, 0, 'a runner proposal needs no recovery compile');
    assert.equal((await proposals(title)).length, 1);
    assert.ok(reply.metadata.pending_actions?.length);
  });
}

test('a real write gets its target question and keeps its pending draft', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const spaceId = await space();
  const content = '@Defty post the launch summary to #ops';
  const requestId = await message(spaceId, content, new Date(Date.now() - 5000));
  const clarification = 'Which channel did you mean: #ops or #ops-alerts?';
  await handleAgentReply(job(spaceId, requestId, content), {
    runQuery: (async () => result('Which channel?')) as any,
    compileDraft: (async () => ({ actions: [], clarification, metrics })) as any,
  } as any);
  const first = await latestReply(spaceId);
  assert.equal(first.content, clarification, 'a command clause keeps the zero-candidate clarification');
  assert.ok(first.metadata.defty_pending);
  const answerId = await message(spaceId, 'the ops one', new Date(new Date(first.created_at).getTime() + 1000), requestId);
  await handleAgentReply(job(spaceId, answerId, 'the ops one', requestId), {
    runQuery: (async () => { throw new Error('a target clarification answers without the runner'); }) as any,
    compileDraft: (async () => ({ actions: [], clarification, metrics })) as any,
  } as any);
  assert.equal((await latestReply(spaceId)).content, clarification);
});

// (e)/(f) B: a read question answering a pending draft that compiles to no
// candidate. The runner answers the question itself, the old draft is closed
// and nothing new is saved.
for (const noWrite of NO_WRITE_TEXTS) {
  test(`B: a read question on an open draft is answered as itself (${noWrite.slice(0, 28)}…)`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const draft = await openDraft();
    let runnerInput: any;
    let compileCalls = 0;
    const { reply, old } = await answerDraft(draft, EXACT, {
      runQuery: (async (input: any) => { runnerInput = input; return result(ANSWER); }) as any,
      compileDraft: (async (input: any) => {
        compileCalls += 1;
        assert.ok(input.pendingDraft, 'the open draft is compiled first');
        return { actions: [], clarification: noWrite, summary: noWrite, metrics };
      }) as any,
    });
    assert.equal(compileCalls, 1);
    assert.equal(runnerInput.content, EXACT, 'the runner gets the current question alone');
    assert.doesNotMatch(runnerInput.content, /Clarification answer/);
    assert.ok(!runnerInput.untrustedContextSections.some((section: string) => /Continue the original draft/.test(section)));
    assert.equal(reply.content, ANSWER);
    assert.equal(reply.metadata.defty_pending, undefined, 'no successor draft');
    assert.ok(old.metadata.defty_pending_resolved_at, 'the old draft is closed');
  });
}

test('B: a read question with "share in the page" on an open draft gets no channel question and no new draft', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const draft = await openDraft();
  const question = 'What was the canary share in the rollout page?';
  const { reply, old } = await answerDraft(draft, question, {
    runQuery: (async (input: any) => { assert.equal(input.content, question); return result(ANSWER); }) as any,
    compileDraft: (async () => ({ actions: [], clarification: NO_WRITE_TEXTS[1], summary: NO_WRITE_TEXTS[1], metrics })) as any,
  });
  assert.equal(reply.content, ANSWER);
  assert.equal(reply.metadata.defty_pending, undefined);
  assert.ok(old.metadata.defty_pending_resolved_at);
});

// Condition 4: short answers stay on the base path and continue the draft.
for (const answer of ['#ops', 'tomorrow at 9', 'the Marketing project', '#ops?', 'the Marketing project?', 'tomorrow at 9?', 'Alpha?', 'Alpha or Beta?']) {
  test(`B: the short answer "${answer}" continues the open draft`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const draft = await openDraft();
    const clarification = 'Which project should hold the task: Alpha or Beta?';
    const { reply } = await answerDraft(draft, answer, {
      runQuery: (async () => { throw new Error('a draft answer compiles without the runner'); }) as any,
      compileDraft: (async (input: any) => {
        assert.equal(input.pendingDraft.answer, answer);
        return { actions: [], clarification, metrics };
      }) as any,
    });
    assert.equal(reply.content, clarification, 'the zero-candidate clarification is still sent');
    assert.ok(reply.metadata.defty_pending, 'the draft continues');
    assert.equal(reply.metadata.defty_pending.request_text, 'make a task for the rollback script');
  });
}

// ---- Round 3 ----

test('N1: "Could you open tickets…" compiles, as at base', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const title = 'Ticket per failed rollout';
  const { reply, compileCalls } = await turn('@Defty Could you open tickets for each failed rollout?', {
    runQuery: async () => result('Here is what I found about the failed rollouts.'), compileDraft: createTask(title),
  });
  assert.equal(compileCalls, 1);
  assert.equal((await proposals(title)).length, 1);
  assert.ok(reply.metadata.pending_actions?.length);
});

// N2: a noun list and a reported action are reads, on the gate and under D.
for (const content of ['@Defty What are the status and label of this task?', '@Defty Did Sam review and close MKT-18?',
  '@Defty What are the status, label, and link on the launch page?', '@Defty What is the share and record on the rollout page?']) {
  for (const forced of [false, true]) {
    test(`N2: ${content} gets the runner answer${forced ? ' (forced compile, D)' : ''}`, { skip: !url }, async (t) => {
      if (!ready) { t.skip(unavailable); return; }
      const before = (await statusCards()).length;
      const { reply, compileCalls } = await turn(content, {
        ...(forced ? { writeIntent: () => true } : {}),
        compileDraft: async () => ({ actions: [], clarification: NO_WRITE_TEXTS[0], summary: NO_WRITE_TEXTS[1], metrics }),
      });
      assert.equal(compileCalls, forced ? 1 : 0);
      assert.equal(reply.content, ANSWER);
      assert.equal(reply.metadata.defty_pending, undefined);
      assert.equal(reply.metadata.pending_actions, undefined);
      assert.equal((await statusCards()).length, before, 'no status card');
    });
  }
}

test('N3: "Can you transition MKT-18 to done?" with a prose runner gives the status card', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const { reply } = await turn('@Defty Can you transition MKT-18 to done?', { runQuery: async () => result('Sure, looking at MKT-18.') });
  const cards = await statusCards();
  assert.equal(cards.length, before + 1, 'one status card');
  assert.equal(cards.at(-1).params.new_status, 'done');
  assert.ok(reply.metadata.pending_actions?.length);
});

test('N4: "Have Sam update the status page." keeps a zero-candidate target question and its draft', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const question = 'Which page should Sam update?';
  const { reply, compileCalls } = await turn('@Defty Have Sam update the status page.', {
    runQuery: async () => result('Sam can update it.'),
    compileDraft: async () => ({ actions: [], clarification: question, metrics }),
  });
  assert.equal(compileCalls, 1);
  assert.equal(reply.content, question);
  assert.ok(reply.metadata.defty_pending, 'the draft is saved');
});

test('N6: "Close MKT-18" with an empty compile still gets the status card', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const { reply, compileCalls } = await turn('@Defty Close MKT-18', {
    runQuery: async () => result('Let me look at MKT-18.'),
    compileDraft: async () => ({ actions: [], metrics }),
  });
  assert.equal(compileCalls, 1);
  const cards = await statusCards();
  assert.equal(cards.length, before + 1, 'one status card');
  assert.equal(cards.at(-1).params.new_status, 'done');
  assert.ok(reply.metadata.pending_actions?.length);
});

test('N6: a genuine compiler question on "Close MKT-18" still wins over the status fallback', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const question = 'Should MKT-18 move to done or to cancelled?';
  const { reply } = await turn('@Defty Close MKT-18', {
    runQuery: async () => result('Let me look at MKT-18.'),
    compileDraft: async () => ({ actions: [], clarification: question, metrics }),
  });
  assert.equal((await statusCards()).length, before);
  assert.equal(reply.content, question);
  assert.ok(reply.metadata.defty_pending);
});

test('Opus N1: "Any chance you could close MKT-18?" with a prose runner gives the status card', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const { reply } = await turn('@Defty Any chance you could close MKT-18?', {
    runQuery: async () => result('Looking at MKT-18.'),
    compileDraft: async () => ({ actions: [], metrics }),
  });
  assert.equal((await statusCards()).length, before + 1);
  assert.ok(reply.metadata.pending_actions?.length);
});

test('Opus N3: a runner claim of a queued card that does not exist is not sent under D', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const claim = 'I drafted the task and it is ready for your approval.';
  const { reply, compileCalls } = await turn('@Defty Tell me the canary share from the QM13 log.', {
    runQuery: async () => result(claim),
    compileDraft: async () => ({ actions: [], metrics }),
  });
  assert.equal(compileCalls, 1);
  assert.notEqual(reply.content, claim);
  assert.match(reply.content, /could not create a valid approval card/i);
  assert.equal(reply.metadata.pending_actions, undefined);
});

test('F5: a quoted request in a thread is answered as a read, not as a discussion-task command', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const spaceId = await space();
  const now = Date.now();
  const rootId = await message(spaceId, 'We should fix the login bug before the launch.', new Date(now - 9000));
  await message(spaceId, 'Agreed, Peer can take the login fix this week.', new Date(now - 8000), rootId);
  const content = "@Defty What does 'please create a task for QA' mean on this page?";
  const questionId = await message(spaceId, content, new Date(now - 1000), rootId);
  let runnerInput: any;
  let compileCalls = 0;
  await handleAgentReply(job(spaceId, questionId, content, rootId), {
    runQuery: (async (input: any) => { runnerInput = input; return result(ANSWER); }) as any,
    compileDraft: (async () => { compileCalls += 1; return { actions: [], metrics }; }) as any,
  } as any);
  const reply = await latestReply(spaceId);
  assert.equal(compileCalls, 0);
  assert.doesNotMatch(runnerInput.content, /synthesize the surrounding discussion/i, 'no discussion-task prompt');
  assert.equal(reply.content, ANSWER);
  assert.equal(reply.metadata.pending_actions, undefined, 'no task synthesis');
  assert.equal(reply.metadata.defty_pending, undefined);
});

test('M9: a B turn whose runner proposal fails target resolution saves no successor draft', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const draft = await openDraft();
  const { reply, old } = await answerDraft(draft, EXACT, {
    // The same project-less task as the open draft: with several projects it cannot resolve.
    runQuery: (async () => result(ANSWER, [{ action: 'create_task', params: { title: 'Write rollback script' }, approval_tier: 'quick' }])) as any,
    compileDraft: (async () => ({ actions: [], clarification: NO_WRITE_TEXTS[0], metrics })) as any,
  });
  assert.equal(reply.metadata.pending_actions, undefined, 'the proposal did not resolve');
  assert.equal(reply.metadata.defty_pending, undefined, 'no successor draft');
  assert.ok(old.metadata.defty_pending_resolved_at, 'the old draft is closed');
});

// ---- Round 4 ----

test('R4.1: "Could you get Sam to close MKT-18?" with a prose runner and an empty compile gives the status card', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const { reply, compileCalls } = await turn('@Defty Could you get Sam to close MKT-18?', {
    runQuery: async () => result('Looking at MKT-18.'),
    compileDraft: async () => ({ actions: [], metrics }),
  });
  assert.equal(compileCalls, 1);
  const cards = await statusCards();
  assert.equal(cards.length, before + 1, 'one status card');
  assert.equal(cards.at(-1).params.new_status, 'done');
  assert.ok(reply.metadata.pending_actions?.length);
});

for (const content of ['@Defty Have the status update emails gone out?', '@Defty Have the owners set the close date on the renewal task?']) {
  test(`R4.2: ${content} never compiles`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { reply, compileCalls } = await turn(content, {});
    assert.equal(compileCalls, 0);
    assert.equal(reply.content, ANSWER);
    assert.equal(reply.metadata.defty_pending, undefined);
  });
}

test('R4.3: a list question followed by an object-taking command keeps its compiler question and draft', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const question = 'Which overdue tasks should get the reminder comment?';
  const { reply, compileCalls } = await turn('@Defty Which tasks are overdue, and comment on each one with a reminder?', {
    runQuery: async () => result('Two tasks are overdue.'),
    compileDraft: async () => ({ actions: [], clarification: question, metrics }),
  });
  assert.equal(compileCalls, 1);
  assert.equal(reply.content, question);
  assert.ok(reply.metadata.defty_pending, 'the draft is saved');
});

test('R4.3: an addressed, conditional "Defty, close MKT-18" after a reported question gives the status card', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const { compileCalls } = await turn('@Defty Did Sam approve the release, and if so, Defty, close MKT-18?', {
    runQuery: async () => result('Sam approved it.'),
    compileDraft: async () => ({ actions: [], metrics }),
  });
  assert.equal(compileCalls, 1);
  assert.equal((await statusCards()).length, before + 1);
});

test('R4.4: "Did you say you could close MKT-18?" is answered with no card', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const { reply, compileCalls } = await turn('@Defty Did you say you could close MKT-18?', {
    runQuery: async () => result('Yes, I said I could close it once QA signs off.'),
  });
  assert.equal(compileCalls, 0);
  assert.equal((await statusCards()).length, before, 'no status card');
  assert.equal(reply.metadata.pending_actions, undefined);
  assert.equal(reply.metadata.defty_pending, undefined);
});

test('R4.5: a polite read request on an open draft is answered as itself (B)', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const draft = await openDraft();
  const question = 'Could you check the log for the canary share on the status page?';
  const { reply, old } = await answerDraft(draft, question, {
    runQuery: (async (input: any) => { assert.equal(input.content, question); return result(ANSWER); }) as any,
    compileDraft: (async () => ({ actions: [], clarification: NO_WRITE_TEXTS[0], metrics })) as any,
  });
  assert.equal(reply.content, ANSWER);
  assert.equal(reply.metadata.defty_pending, undefined);
  assert.ok(old.metadata.defty_pending_resolved_at);
});

for (const answer of ['What about #ops?', 'What about the Marketing project?', 'What about tomorrow at 9?']) {
  test(`R4.5: "${answer}" continues the open draft`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const draft = await openDraft();
    const clarification = 'Which project should hold the task: Alpha or Beta?';
    const { reply } = await answerDraft(draft, answer, {
      runQuery: (async () => { throw new Error('a draft answer compiles without the runner'); }) as any,
      compileDraft: (async (input: any) => { assert.equal(input.pendingDraft.answer, answer); return { actions: [], clarification, metrics }; }) as any,
    });
    assert.equal(reply.content, clarification);
    assert.ok(reply.metadata.defty_pending, 'the draft continues');
  });
}

test('R4.6: a page edit that mentions a close date gets no close card on an empty compile', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const before = (await statusCards()).length;
  const { compileCalls } = await turn('@Defty Update the wiki page with the close date for MKT-18.', {
    runQuery: async () => result('Let me look at the wiki page.'),
    compileDraft: async () => ({ actions: [], metrics }),
  });
  assert.equal(compileCalls, 1);
  assert.equal((await statusCards()).length, before, 'no close card');
});

for (const [label, text, sent] of [
  ['a claim of a prepared card', 'I drafted the task and it is ready for your approval.', false],
  ['a denied claim', 'The canary share was 5 percent; nothing is queued for approval.', true],
  ['a status answer', 'The release is ready for approval.', true],
] as const) {
  test(`R4.7: under D, ${label} is ${sent ? 'sent as is' : 'not sent'}`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const { reply, compileCalls } = await turn('@Defty Tell me the latest status update on the launch page.', {
      runQuery: async () => result(text),
      compileDraft: async () => ({ actions: [], metrics }),
    });
    assert.equal(compileCalls, 1);
    if (sent) assert.equal(reply.content, text);
    else assert.notEqual(reply.content, text);
    assert.equal(reply.metadata.pending_actions, undefined);
  });
}

test('R4.8: an unquoted read question about a task in a thread gets no discussion-task synthesis', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const spaceId = await space();
  const now = Date.now();
  const rootId = await message(spaceId, 'We should fix the login bug before the launch.', new Date(now - 9000));
  await message(spaceId, 'Agreed, Peer can take the login fix this week.', new Date(now - 8000), rootId);
  const content = '@Defty Why did Sam create a task in this thread?';
  const questionId = await message(spaceId, content, new Date(now - 1000), rootId);
  let runnerInput: any;
  let compileCalls = 0;
  await handleAgentReply(job(spaceId, questionId, content, rootId), {
    runQuery: (async (input: any) => { runnerInput = input; return result(ANSWER); }) as any,
    compileDraft: (async () => { compileCalls += 1; return { actions: [], metrics }; }) as any,
  } as any);
  const reply = await latestReply(spaceId);
  assert.equal(compileCalls, 0);
  assert.doesNotMatch(runnerInput.content, /synthesize the surrounding discussion/i, 'no discussion-task prompt');
  assert.equal(reply.content, ANSWER);
  assert.equal(reply.metadata.pending_actions, undefined, 'no task synthesis');
});

test('R4: a need statement after a question takes the create-task path, as at base', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const prose = 'The plan is to roll back on Friday.';
  const { reply, compileCalls } = await turn("@Defty What's the plan? We need a task for the rollback.", {
    runQuery: async () => result(prose),
  });
  // No change verb, so no compile; the create-task fallback asks for the project, word for word as at base.
  assert.equal(compileCalls, 0);
  assert.notEqual(reply.content, prose);
  assert.match(reply.content, /^I need one detail before I can create the approval card\.\nPlease include the target project/);
});
