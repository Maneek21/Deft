import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A read question gets the normal answer, never the write compiler's
// "no write needed / what write action?" text. Stubbed runner and compiler.

const url = safeTestDatabaseUrl();
const orgId = randomUUID(), ownerId = randomUUID(), peerId = randomUUID();
let client: pg.Client | undefined;
let unavailable: string | undefined;
let ready = false;
const suffix = randomUUID();
const metrics = { model: 'stub', tokens_in: 0, tokens_out: 0, duration_ms: 0 };
const result = (text: string, pendingActions: any[] = []) => ({ text, pendingActions, executedActions: [], citations: [], assistantBlocks: [], model: 'stub', tokensIn: 0, tokensOut: 0 });
const ANSWER = 'The canary share was 5 percent, per the rollout page.';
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
  ready = true;
});

after(async () => {
  if (ready && client) {
    await client.query('DELETE FROM agent_actions WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]);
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
async function latestReply(spaceId: string) {
  return (await client!.query('SELECT content, metadata FROM messages WHERE space_id=$1 AND user_id NOT IN ($2,$3) ORDER BY created_at DESC LIMIT 1', [spaceId, ownerId, peerId])).rows[0];
}

test('the exact read question is answered on the normal path and never compiled as a write', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const spaceId = await space();
  const content = '@Defty According to Beacon field log QM13, what was the canary share? Cite the source page.';
  const triggerId = await message(spaceId, content, new Date());
  let compileCalls = 0;
  await handleAgentReply(job(spaceId, triggerId, content), {
    runQuery: (async () => result(ANSWER)) as any,
    compileDraft: (async () => { compileCalls += 1; return { actions: [], clarification: NO_WRITE_TEXTS[0], metrics }; }) as any,
  } as any);
  const reply = await latestReply(spaceId);
  assert.equal(reply.content, ANSWER);
  assert.equal(compileCalls, 0);
  assert.equal(reply.metadata.defty_pending, undefined);
});

for (const noWrite of NO_WRITE_TEXTS) {
  test(`safety net: a write-path compile that finds no write keeps the runner answer (${noWrite.slice(0, 24)}…)`, { skip: !url }, async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    const spaceId = await space();
    // Still write intent by wording, so the recovery compiler runs.
    const content = '@Defty Link this decision to the launch notes.';
    const triggerId = await message(spaceId, content, new Date());
    let compileCalls = 0;
    await handleAgentReply(job(spaceId, triggerId, content), {
      runQuery: (async () => result(ANSWER)) as any,
      compileDraft: (async () => { compileCalls += 1; return { actions: [], clarification: noWrite, summary: noWrite, metrics }; }) as any,
    } as any);
    const reply = await latestReply(spaceId);
    assert.equal(compileCalls, 1);
    assert.equal(reply.content, ANSWER);
    assert.equal(reply.metadata.defty_pending, undefined, 'a no-write outcome leaves no pending draft');
  });
}

test('safety net: an answer to a pending draft that compiles to no write runs the normal reasoning path', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const spaceId = await space();
  const now = Date.now();
  const content = '@Defty make a task for the rollback script';
  const requestId = await message(spaceId, content, new Date(now - 5000));
  await handleAgentReply(job(spaceId, requestId, content), {
    runQuery: (async () => result('Which project?', [{ action: 'create_task', params: { title: 'Write rollback script' }, approval_tier: 'quick' }])) as any,
  });
  const question = await latestReply(spaceId);
  assert.ok(question.metadata.defty_pending, 'the first turn leaves a pending draft');
  const asked = (await client!.query('SELECT created_at FROM messages WHERE space_id=$1 AND user_id NOT IN ($2,$3) ORDER BY created_at DESC LIMIT 1', [spaceId, ownerId, peerId])).rows[0];
  const followUp = 'According to Beacon field log QM13, what was the canary share? Cite the source page.';
  const answerId = await message(spaceId, followUp, new Date(new Date(asked.created_at).getTime() + 1000), requestId);
  let runnerCalls = 0;
  await handleAgentReply(job(spaceId, answerId, followUp, requestId), {
    runQuery: (async () => { runnerCalls += 1; return result(ANSWER); }) as any,
    compileDraft: (async (input: any) => {
      assert.ok(input.pendingDraft, 'the pending draft is compiled first');
      return { actions: [], clarification: NO_WRITE_TEXTS[1], summary: NO_WRITE_TEXTS[1], metrics };
    }) as any,
  } as any);
  const reply = await latestReply(spaceId);
  assert.equal(runnerCalls, 1, 'the normal reasoning path ran');
  assert.equal(reply.content, ANSWER);
  assert.doesNotMatch(reply.content, /write action/i);
});

test('a real target clarification from the pending draft is still the reply', { skip: !url }, async (t) => {
  if (!ready) { t.skip(unavailable); return; }
  const spaceId = await space();
  const now = Date.now();
  // Write intent by wording (a #channel), so the compiler runs; it asks which channel.
  const content = '@Defty post the launch summary to #ops';
  const requestId = await message(spaceId, content, new Date(now - 5000));
  await handleAgentReply(job(spaceId, requestId, content), {
    runQuery: (async () => result('Which channel?')) as any,
    compileDraft: (async () => ({ actions: [], clarification: 'Which channel did you mean: #ops or #ops-alerts?', metrics })) as any,
  } as any);
  const first = await latestReply(spaceId);
  assert.equal(first.content, 'Which channel did you mean: #ops or #ops-alerts?');
  assert.ok(first.metadata.defty_pending, 'a real target question keeps its pending draft');
  const asked = (await client!.query('SELECT created_at FROM messages WHERE space_id=$1 AND user_id NOT IN ($2,$3) ORDER BY created_at DESC LIMIT 1', [spaceId, ownerId, peerId])).rows[0];
  const answerId = await message(spaceId, 'the ops one', new Date(new Date(asked.created_at).getTime() + 1000), requestId);
  await handleAgentReply(job(spaceId, answerId, 'the ops one', requestId), {
    runQuery: (async () => { throw new Error('a target clarification answers without the runner'); }) as any,
    compileDraft: (async () => ({ actions: [], clarification: 'Which channel did you mean: #ops or #ops-alerts?', metrics })) as any,
  } as any);
  const second = await latestReply(spaceId);
  assert.equal(second.content, 'Which channel did you mean: #ops or #ops-alerts?');
});
