/**
 * What Defty sends to the model with each request: the instructions, in an
 * order the provider's prompt cache can reuse, and the tools offered.
 *
 * The provider's HTTP call is a stub; the runner and the database are real.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/defty-request-content-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import pg from 'pg';

const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig,
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
} });
const { runAgentQuery } = await import('../src/lib/agent-runner.js');
const { closeDb } = await import('../src/lib/db.js');

type Step = { tools?: string[]; text?: string };
type Sent = { system: Array<{ text: string; cache_control?: unknown }>; tools: Array<{ name: string }>; messages: any[] };
let script: Step[] = [];
let sent: Sent[] = [];
mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  const step = script[sent.length - 1] ?? { text: 'Done.' };
  return Response.json({
    id: 'reply', type: 'message', role: 'assistant', model: 'test-model', usage: { input_tokens: 1, output_tokens: 1 },
    content: step.tools
      ? step.tools.map((name, i) => ({ type: 'tool_use', id: `call-${sent.length}-${i}`, name, input: {} }))
      : [{ type: 'text', text: step.text }],
    stop_reason: step.tools ? 'tool_use' : 'end_turn',
  });
});

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), asker = randomUUID();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@request-content.test',$1)`, [asker]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, asker]);
});

after(async () => {
  await c.query('DELETE FROM module_installations WHERE org_id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM org_members WHERE org_id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=$1', [asker]).catch(() => undefined);
  await c.end();
  await closeDb();
});

async function ask(content: string, steps: Step[], place: 'room' | 'dm') {
  script = steps;
  sent = [];
  const shared = place === 'room';
  return runAgentQuery({
    orgId: org, orgName: 'Request content', userId: asker, content, mode: 'chat_mention', skipVerification: true, conversationId: place,
    audience: { orgId: org, conversationId: place, askerId: asker, shared,
      readerIds: shared ? [asker, 'reader'] : [asker], narrowReaderIds: [], agentProjectScopes: [] },
    spaceContext: { type: shared ? 'public' : 'dm', name: place },
  });
}

const offered = (request = sent[0]!) => request.tools.map((tool) => tool.name);

for (const place of ['room', 'dm'] as const) {
  test(`${place}: the current time comes last, after the part marked for the prompt cache`, async () => {
    await ask('Hello there', [{ text: 'Hello.' }], place);
    const first = sent[0]!.system;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ask('Hello there', [{ text: 'Hello.' }], place);
    const second = sent[0]!.system;
    assert.equal(first.length, 2);
    assert.ok(first[0]!.cache_control, 'the marker ends the stable part');
    assert.equal(first[1]!.cache_control, undefined);
    assert.equal(first[0]!.text, second[0]!.text, 'the stable part is the same on the next turn');
    assert.match(first[1]!.text, /^\nCurrent time: \S+Z\. User\/workspace timezone: \S+\. Resolve relative dates and times in this timezone unless the user explicitly supplies another one\.$/);
    assert.notEqual(first[1]!.text, second[1]!.text);
  });
}
