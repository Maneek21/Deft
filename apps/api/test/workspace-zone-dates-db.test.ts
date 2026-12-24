/**
 * Dates Defty writes: a due day said in words is the asker's, the heading of
 * a knowledge update and the day of an agent's findings are the workspace's.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/workspace-zone-dates-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const answer = 'The findings of this run, at some length. '.repeat(5);
const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  createAgentMessage: async () => ({ content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }),
} });
const actualConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualConfig,
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
} });

const { closeDb } = await import('../src/lib/db.js');
const { runAgentQuery } = await import('../src/lib/agent-runner.js');
const { queueDeftyKnowledgeCapture } = await import('../src/lib/defty-capture.js');
const { ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { calendarDayInZone } = await import('../src/lib/task-dates.js');
const { handleAgentReply } = await import('../src/workers/handlers/agent-reply.js');

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID(), person = randomUUID(), space = randomUUID(), project = randomUUID();
/** One of these has another date than UTC at any moment. */
const AWAY = calendarDayInZone('Pacific/Kiritimati') === calendarDayInZone('UTC') ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
let c: pg.Client;

const message = async (content: string) => {
  const id = randomUUID();
  await c.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [id, org, space, person, content]);
  return id;
};
const zones = async (workspace: string, own: string) => {
  await c.query('UPDATE orgs SET timezone = $2 WHERE id = $1', [org, workspace]);
  await c.query('UPDATE users SET timezone = $2 WHERE id = $1', [person, own]);
};

before(async () => {
  if (skip) return;
  c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Acorn', $1)`, [org]);
  await c.query(`INSERT INTO users (id, email, name) VALUES ($1, $1 || '@zone.test', 'Priya')`, [person]);
  await c.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'owner')`, [randomUUID(), org, person]);
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'general', 'public', $3)`, [space, org, person]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Packing', $3, $4)`, [project, org, `Z${randomUUID().slice(0, 6).toUpperCase()}`, person]);
  for (const id of [person, await ensureDeftyMembership(org)]) await c.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [randomUUID(), space, id]);
});
after(async () => {
  await c?.end();
  await closeDb();
});

test('a due day said in words is a day where the person who asked is', { skip }, async () => {
  for (const [workspace, own] of [['UTC', AWAY], [AWAY, 'UTC']] as const) {
    await zones(workspace, own);
    const content = '@Defty create a task called "Pack crates" in the Packing project due today';
    const messageId = await message(content);
    await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId: org, spaceId: space, messageId, userId: person, content } }, {
      io: null,
      compileDraft: async () => null as any,
      runQuery: async () => ({
        text: 'I can draft that.', pendingActions: [], executedActions: [], assistantBlocks: [], citations: [], model: 'test-model', tokensIn: 1, tokensOut: 1, withheld: false,
        metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 1 },
      }) as any,
    });
    const { rows } = await c.query(`SELECT params->>'due_date' AS due FROM agent_actions WHERE org_id = $1 AND action = 'create_task' ORDER BY created_at DESC LIMIT 1`, [org]);
    assert.equal(rows[0]?.due, calendarDayInZone(AWAY), `workspace ${workspace}, person ${own}`);
  }
});

test('a knowledge update is dated in the workspace’s zone', { skip }, async () => {
  await zones(AWAY, 'Europe/Paris');
  await c.query(`INSERT INTO wiki_pages (id, org_id, user_id, slug, title, content, summary, type, scope) VALUES ($1, $2, $3, 'crate-schedule', 'Crate schedule', 'Crates leave on Monday.', 'Crates', 'decision', 'org')`, [randomUUID(), org, person]);
  const text = 'Update knowledge: Crate schedule moves to Friday at 3pm.';
  const result = await queueDeftyKnowledgeCapture({
    orgId: org, sourceUserId: person, spaceId: space, messageId: await message(text), content: text, rawContent: text, title: 'Crate schedule',
    wikiType: 'decision', captureKind: 'decision_candidate', preferUpdate: true, autoApprove: false,
  });
  assert.equal(result.queued, true, result.skippedReason);
  const { rows } = await c.query(`SELECT proposed_params->'patch'->>'content' AS content FROM work_intents WHERE org_id = $1`, [org]);
  assert.match(rows[0].content, new RegExp(`\\n## Update ${calendarDayInZone(AWAY)}\\n`));
});

test('an agent’s findings are kept under the workspace’s day', { skip }, async () => {
  await zones(AWAY, 'Europe/Paris');
  const employee = randomUUID();
  await c.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, created_by) VALUES ($1, $2, $3, 'Robin', $1, 'custom', 'x', true, $3)`, [employee, org, person]);
  await runAgentQuery({ orgId: org, orgName: 'Acorn', userId: person, agentEmployeeId: employee, mode: 'chat_mention', skipVerification: true, toolPolicy: 'none', systemPromptOverride: 'Answer.', content: 'What did you find?' } as any);
  const { rows } = await c.query('SELECT key FROM agent_memory WHERE org_id = $1', [org]);
  assert.deepEqual(rows, [{ key: `findings:${calendarDayInZone(AWAY)}` }]);
});
