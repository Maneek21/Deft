/**
 * The quiet-discussion capture reads the episode classifier's answer whatever
 * model gave it (170, lib/model-json.ts): an answer with a line before it, a
 * fence and a thinking block still decides the capture. The model's title is
 * one the keyword fallback never makes, so the page proves which path ran:
 * reading the answer only as bare or fenced JSON falls back and fails this.
 * An answer with no valid kind or confidence (an empty object) leaves the
 * keyword fallback deciding, and the capture says so: not the model.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/chat-knowledge-batch-any-model-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const MODEL_TITLE = 'Frankfurt probe is the uptime reference (model title)';
const EPISODE_SYSTEM = /You classify settled workspace chat episodes/;
const episodeOrgs: Array<string | undefined> = [];
/** What the model answers: the wrapped classification, or an empty object. */
let answer: 'wrapped' | 'empty' = 'wrapped';

// Only the episode classifier gets an answer; any other model call fails, so its caller takes its own fallback.
const actualLlm = await import('../src/lib/llm.js');
mock.module(new URL('../src/lib/llm.ts', import.meta.url).href, {
  namedExports: {
    ...actualLlm,
    llm: async (request: { system?: string; orgId?: string }) => {
      if (!EPISODE_SYSTEM.test(request.system ?? '')) throw new Error('no model in this test');
      episodeOrgs.push(request.orgId);
      if (answer === 'empty') return { text: '{}', model: 'any-model-1' };
      return {
        text: [
          '<think>The episode records which probe the public numbers come from.</think>',
          'Here is the classification:',
          '```json',
          JSON.stringify({
            kind: 'durable_knowledge', confidence: 0.93, wikiType: 'decision', title: MODEL_TITLE,
            summary: 'Public uptime numbers come from the Frankfurt probe.', content: 'Public uptime numbers come from the Frankfurt probe; the other regions only alert.', reason: 'a settled decision',
          }),
          '```',
          'Let me know if you need more.',
        ].join('\n'),
        model: 'any-model-1',
      };
    },
  },
});
const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, {
  namedExports: { ...actualAiConfig, hasAnyAIProvider: async () => true, getOrgAIConfig: async () => ({}) },
});

const { closeDb } = await import('../src/lib/db.js');
const { handleChatKnowledgeBatch } = await import('../src/workers/handlers/chat-knowledge-batch.js');
const { setupDrivesFixture } = await import('./fixtures/drives-fixture.js');

const skip = !safeTestDatabaseUrl();
let fx: Awaited<ReturnType<typeof setupDrivesFixture>>;
/** A public channel of its own for the empty-answer case (the scan reads public channels only, unless Defty is in one). */
const quiet = randomUUID();

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('batch-any-model', { routes: [] });
});

after(async () => {
  if (skip) return;
  if (fx) {
    // Rows that point at another go first: a receipt at its action, an ops log entry at its page.
    for (const table of ['action_receipts', 'agent_actions', 'work_intents', 'wiki_citations', 'wiki_ops_log', 'wiki_pages', 'message_classifications', 'messages']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    }
    await fx.client.query('DELETE FROM space_members WHERE space_id = $1', [quiet]);
    await fx.client.query('DELETE FROM spaces WHERE id = $1', [quiet]);
    await fx.teardown();
  }
  await closeDb();
});

test('a wrapped episode answer decides the capture: the model\'s own title, not the keyword fallback\'s', { skip }, async () => {
  const ids: string[] = [];
  for (const [i, [user, text]] of ([
    [fx.people.member, 'Which probe region do we use for the public uptime numbers?'],
    [fx.people.member2, 'We decided the Frankfurt probe is the canonical source of truth for the public uptime numbers. Virginia and Singapore only raise alerts.'],
  ] as const).entries()) {
    const id = randomUUID();
    await fx.client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES ($1, $2, $3, $4, $5, now() - make_interval(secs => $6))`,
      [id, fx.orgId, fx.spaces.team, user, text, 120 - i * 30]);
    ids.push(id);
  }

  await handleChatKnowledgeBatch({ name: 'chat-knowledge-batch', data: { orgId: fx.orgId, spaceId: fx.spaces.team, lookbackMs: 60 * 60 * 1000, quietMs: 0 } } as any);

  assert.ok(episodeOrgs.length > 0, 'the episode classifier asked the model');
  for (const id of episodeOrgs) assert.equal(id, fx.orgId);
  const { rows } = await fx.client.query(`SELECT title, metadata FROM work_intents WHERE org_id = $1 AND source_message_id = ANY($2::text[])`, [fx.orgId, ids]);
  assert.equal(rows.length, 1, 'one capture from the episode');
  assert.equal(rows[0].title, MODEL_TITLE);
  assert.equal(rows[0].metadata.episode_confidence, 0.93, 'the model\'s confidence, not the fallback\'s');
  // The capture says which model decided it, so a proof can tell it from the keyword fallback.
  assert.equal(rows[0].metadata.episode_classified_by, 'model');
  assert.equal(rows[0].metadata.episode_model, 'any-model-1');
});

test('an empty answer decides nothing: the keyword fallback captures, and the capture does not credit the model', { skip }, async () => {
  answer = 'empty';
  episodeOrgs.length = 0;
  await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'public', $4)", [quiet, fx.orgId, `release-${quiet.slice(0, 8)}`, fx.people.member]);
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), quiet, fx.people.member2]);
  const ids: string[] = [];
  for (const [i, [user, text]] of ([
    [fx.people.member2, 'Which day do we freeze the release branch?'],
    [fx.people.member2, 'We decided the release branch freezes every Tuesday at noon. Fixes after that wait for the next train.'],
  ] as const).entries()) {
    const id = randomUUID();
    await fx.client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES ($1, $2, $3, $4, $5, now() - make_interval(secs => $6))`,
      [id, fx.orgId, quiet, user, text, 120 - i * 30]);
    ids.push(id);
  }

  await handleChatKnowledgeBatch({ name: 'chat-knowledge-batch', data: { orgId: fx.orgId, spaceId: quiet, lookbackMs: 60 * 60 * 1000, quietMs: 0 } } as any);

  assert.ok(episodeOrgs.length > 0, 'the model was asked');
  for (const id of episodeOrgs) assert.equal(id, fx.orgId);
  const { rows } = await fx.client.query(`SELECT title, metadata FROM work_intents WHERE org_id = $1 AND source_message_id = ANY($2::text[])`, [fx.orgId, ids]);
  assert.equal(rows.length, 1, 'the keyword fallback still captures the durable episode');
  assert.notEqual(rows[0].title, MODEL_TITLE);
  assert.equal(rows[0].metadata.episode_classified_by, 'keywords', 'an answer with no kind or confidence is not the model\'s decision');
  assert.equal(rows[0].metadata.episode_model, null);
});
