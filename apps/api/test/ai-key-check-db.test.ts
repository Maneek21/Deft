import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, afterEach, before, beforeEach, mock } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';

import { aiKeyCheckDeps } from '../src/lib/ai-key-check.js';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { getOrgAIConfig } from '../src/lib/org-ai-config.js';
import { orgRoutes } from '../src/routes/org.js';
import { handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Saving an AI key asks its provider first, and a key refused later is named
// in Defty's reply and in Settings, AI. The keys here are made up, and no
// request leaves this machine: every provider is answered by a stand-in.

const url = safeTestDatabaseUrl();
const skip = { skip: !url };
const orgId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const KEY = 'sk-made-up-openai-0001';
const OTHER_KEY = 'sk-made-up-openai-0002';
const OPENAI_REFUSED = 'OpenAI did not accept this key. Check it and try again.';
const REFUSED_REPLY = "This workspace's OpenAI key was refused. An owner or admin can fix it in Settings, AI.";
const realCheckFetch = aiKeyCheckDeps.fetch;
const savedHosted = process.env.DEFT_HOSTED;
const envKeys = env as unknown as Record<string, unknown>;
const ENV_NAMES = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'];
const savedEnvKeys = ENV_NAMES.map((name) => envKeys[name]);

let client: pg.Client;
let asked: string[] = [];
let logged: unknown[] = [];

/** Each provider's answer to the check, by host. */
function providerSays(answers: Record<string, number | 'down'>) {
  aiKeyCheckDeps.fetch = (async (input: string) => {
    const host = new URL(input).host;
    asked.push(host);
    const status = answers[host] ?? 200;
    if (status === 'down') throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }), { status });
  }) as typeof fetch;
}
const OPENAI = 'api.openai.com';
const ANTHROPIC = 'api.anthropic.com';

function appFor(id: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id, org_id: orgId, role: 'owner', email: `${id}@example.test`, name: id } as never);
    await next();
  });
  app.route('/api/org', orgRoutes);
  return app;
}
async function put(body: unknown, id = ownerId) {
  const res = await appFor(id).request('/api/org/ai-config', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  for (const key of [KEY, OTHER_KEY]) assert.equal(text.includes(key), false, 'no answer carries a key');
  return { status: res.status, body: JSON.parse(text) };
}
const settings = async () => (await appFor(ownerId).request('/api/org/ai-config')).json() as Promise<any>;
const stored = async () => (await client.query('SELECT ai_config FROM orgs WHERE id=$1', [orgId])).rows[0].ai_config;
const keys = async () => (await getOrgAIConfig(orgId)).api_keys;

/** The whole path a message takes: the worker, the runner and the provider call, up to the stored reply. */
async function askDefty(content: string): Promise<string> {
  const spaceId = randomUUID();
  const messageId = randomUUID();
  await client.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'public',$4)", [spaceId, orgId, `room-${spaceId}`, ownerId]);
  await client.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, ownerId]);
  await client.query('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [messageId, orgId, spaceId, ownerId, content]);
  await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 1, data: { orgId, spaceId, messageId, userId: ownerId, orgName: 'Made-up studio', content } } as any, { io: null } as any);
  const { rows } = await client.query('SELECT content FROM messages WHERE space_id=$1 AND user_id<>$2', [spaceId, ownerId]);
  assert.equal(rows.length, 1, 'Defty replied once');
  return rows[0].content;
}
/** What the model provider answers when Defty calls it. */
function modelSays(status: number, body: unknown) {
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
}
const REFUSAL = { error: { message: `Incorrect API key provided: ${KEY}`, code: 'invalid_api_key' } };
const HELLO = { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello. How can I help?' }] }], usage: { input_tokens: 1, output_tokens: 1 } };

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Made-up studio', `ai-key-${orgId}`]);
  for (const [id, role] of [[ownerId, 'owner'], [memberId, 'member']]) {
    await client.query("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, `Made-up ${role}`]);
    await client.query('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, role]);
  }
});

beforeEach(async () => {
  asked = [];
  logged = [];
  process.env.DEFT_HOSTED = 'true';
  for (const name of ENV_NAMES) envKeys[name] = '';
  for (const level of ['log', 'info', 'warn', 'error'] as const) mock.method(console, level, (...args: unknown[]) => { logged.push(...args); });
  providerSays({});
  if (client) await client.query(`UPDATE orgs SET ai_config='{}'::jsonb WHERE id=$1`, [orgId]);
});

afterEach(() => {
  mock.restoreAll();
  const text = logged.map((line) => (line instanceof Error ? `${line.message}\n${line.stack}` : JSON.stringify(line) ?? String(line))).join('\n');
  for (const key of [KEY, OTHER_KEY]) assert.equal(text.includes(key), false, 'no log line carries a key');
});

after(async () => {
  aiKeyCheckDeps.fetch = realCheckFetch;
  if (savedHosted === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = savedHosted;
  ENV_NAMES.forEach((name, index) => { envKeys[name] = savedEnvKeys[index]; });
  await client?.end();
  await closeDb();
});

test('a key its provider does not accept is not saved, and the answer says which one', skip, async () => {
  for (const status of [401, 403]) {
    providerSays({ [OPENAI]: status });
    const res = await put({ api_keys: { openai: KEY } });
    assert.deepEqual([res.status, res.body.error, res.body.code], [400, OPENAI_REFUSED, 'AI_KEY_REFUSED']);
  }
  assert.deepEqual(await stored(), {});
});

test('one refused key refuses the whole request, and a working key already saved stays', skip, async () => {
  assert.equal((await put({ api_keys: { openai: KEY } })).status, 200);
  providerSays({ [ANTHROPIC]: 401 });
  const before = await stored();
  const res = await put({ api_keys: { openai: OTHER_KEY, anthropic: 'sk-ant-made-up' }, ai_models: { reason: { provider: 'anthropic', model: 'claude-sonnet-5-5' } } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /^Anthropic did not accept this key/);
  assert.deepEqual(await stored(), before);
});

test('a provider that cannot answer never stops a save, and the answer says the key was not checked', skip, async () => {
  for (const answer of ['down', 429, 402, 500, 503] as const) {
    providerSays({ [OPENAI]: answer });
    const res = await put({ api_keys: { openai: KEY } });
    assert.equal(res.status, 200, String(answer));
    assert.match(res.body.key_notice, /^Your OpenAI key is saved, but it could not be checked yet\./, String(answer));
    assert.deepEqual(await keys(), { openai: KEY }, String(answer));
    await put({ api_keys: { openai: '' } });
  }
});

test('an accepted key saves with nothing to add; clearing one and other settings ask nobody', skip, async () => {
  const res = await put({ api_keys: { openai: KEY } });
  assert.deepEqual([res.status, res.body.key_notice, res.body.refused_keys], [200, null, []]);
  assert.deepEqual(asked, [OPENAI]);
  asked = [];
  assert.equal((await put({ ai_models: { reason: { provider: 'openai', model: 'gpt-5.6-sol' } } })).status, 200);
  assert.equal((await put({ api_keys: { openai: '' } })).status, 200);
  assert.deepEqual(asked, []);
  assert.deepEqual(await keys(), {});
});

test('someone who may not change AI settings cannot use the check', skip, async () => {
  assert.equal((await put({ api_keys: { openai: KEY } }, memberId)).status, 403);
  assert.deepEqual(asked, []);
});

test('self-hosted: a key for a server of their own is not sent to the standard provider', skip, async () => {
  delete process.env.DEFT_HOSTED;
  providerSays({ [OPENAI]: 401 });
  const route = { provider: 'openai', model: 'local-model', baseUrl: 'http://models.example.test/v1' };
  // In one request, and with the address saved before the key.
  for (const body of [{ api_keys: { openai: KEY }, ai_models: { reason: route } }, { api_keys: { openai: OTHER_KEY } }]) {
    const res = await put(body);
    assert.equal(res.status, 200);
    assert.match(res.body.key_notice, /^Your OpenAI key is saved, but it could not be checked yet\./, 'the answer says it was not checked');
  }
  assert.deepEqual(asked, []);
  // With the address gone the standard provider is the one that decides, and the answer says what to do.
  const res = await put({ api_keys: { openai: KEY }, ai_models: { reason: null } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /^OpenAI did not accept this key\. Check it and try again\. If it is for a server of your own/);
  assert.deepEqual(asked, [OPENAI]);
  assert.deepEqual(await keys(), { openai: OTHER_KEY });
});

test('a saved key refused later: Defty names it, Settings shows it, and a new key clears it', skip, async () => {
  await put({ api_keys: { openai: KEY } });
  modelSays(401, REFUSAL);
  assert.equal(await askDefty('@Defty hello'), REFUSED_REPLY);
  assert.equal(await askDefty('@Defty create a task to order the new badges'), REFUSED_REPLY, 'a request to change something hears the same');
  assert.deepEqual((await settings()).refused_keys, ['openai']);
  assert.deepEqual(await keys(), { openai: KEY }, 'the key itself is untouched');
  assert.equal(JSON.stringify(await stored()).includes(KEY), false);

  const replaced = await put({ api_keys: { openai: OTHER_KEY } });
  assert.deepEqual(replaced.body.refused_keys, []);
  assert.deepEqual((await settings()).refused_keys, []);
});

test('a key that works again is no longer shown as refused', skip, async () => {
  await put({ api_keys: { openai: KEY } });
  modelSays(401, REFUSAL);
  await askDefty('@Defty hello');
  assert.deepEqual((await settings()).refused_keys, ['openai']);
  mock.restoreAll();
  modelSays(200, HELLO);
  assert.match(await askDefty('@Defty hello'), /Hello\. How can I help\?/);
  for (let tries = 0; tries < 40 && (await settings()).refused_keys.length > 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual((await settings()).refused_keys, []);
});

test('other failures, and a key that came with the install, keep the general reply', skip, async () => {
  await put({ api_keys: { openai: KEY } });
  for (const status of [429, 500]) {
    modelSays(status, { error: { message: 'try later' } });
    assert.match(await askDefty('@Defty hello'), /did not return a usable response/, String(status));
    mock.restoreAll();
  }
  assert.deepEqual((await settings()).refused_keys, []);
  await put({ api_keys: { openai: '' } });
  envKeys.OPENAI_API_KEY = OTHER_KEY;
  modelSays(401, REFUSAL);
  assert.match(await askDefty('@Defty hello'), /did not return a usable response/);
  assert.deepEqual((await settings()).refused_keys, []);
});
