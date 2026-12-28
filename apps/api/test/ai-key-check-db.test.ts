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
async function askDeftyMessage(content: string) {
  const spaceId = randomUUID();
  const messageId = randomUUID();
  await client.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'public',$4)", [spaceId, orgId, `room-${spaceId}`, ownerId]);
  await client.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, ownerId]);
  await client.query('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [messageId, orgId, spaceId, ownerId, content]);
  await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 1, data: { orgId, spaceId, messageId, userId: ownerId, orgName: 'Made-up studio', content } } as any, { io: null } as any);
  const { rows } = await client.query('SELECT id, content, metadata FROM messages WHERE org_id=$1 AND space_id=$2 AND user_id<>$3', [orgId, spaceId, ownerId]);
  assert.equal(rows.length, 1, 'Defty replied once');
  return rows[0];
}
async function askDefty(content: string): Promise<string> {
  return (await askDeftyMessage(content)).content;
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
  providerSays({ [OPENAI]: 401 });
  const res = await put({ api_keys: { openai: KEY } });
  assert.deepEqual([res.status, res.body.error, res.body.code], [400, OPENAI_REFUSED, 'AI_KEY_REFUSED']);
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
  for (const answer of ['down', 403, 429, 402, 500, 503] as const) {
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

test('runtime restrictions on permissions or model access do not ask for a replacement or mark the key', skip, async () => {
  await put({ api_keys: { openai: KEY } });
  let body: unknown;
  let status = 403;
  modelAnswers(() => answerWith(status, body));
  for (const [code, message] of [
    [401, 'Missing scopes: operation.a'],
    [403, 'Missing scopes: api.responses.write'],
    [403, 'You have insufficient permissions for this operation.'],
    [403, 'Project does not have access to model test'],
    [403, 'The selected model is not allowed for your project'],
  ] as const) {
    status = code;
    body = { error: { message } };
    const reply = await askDefty('@Defty hello');
    assert.match(reply, /did not return a usable response/);
    assert.doesNotMatch(reply, /refused|replace|Settings, AI/i);
    assert.deepEqual((await settings()).refused_keys, []);
    assert.deepEqual(await keys(), { openai: KEY });
  }
  body = REFUSAL;
  assert.equal(await askDefty('@Defty hello'), REFUSED_REPLY);
  assert.deepEqual((await settings()).refused_keys, ['openai']);
});

// Observe the real background clear, including its no-op path for a replaced key.
function observeClear() {
  const clear = mock.method(aiKeyCheckDeps, 'clearRefusedWorkspaceKey');
  return async () => {
    assert.equal(clear.mock.callCount(), 1);
    const call = clear.mock.calls[0]!;
    assert.ok(call.arguments[0] === orgId && call.arguments[1] === 'openai' && call.arguments[2]?.id);
    assert.ok(call.result instanceof Promise);
    await within(call.result, 'the badge check settling');
  };
}

test('a key that works again is no longer shown as refused', skip, async () => {
  await put({ api_keys: { openai: KEY } });
  let accepted = false;
  modelAnswers(() => accepted ? answerWith(200, HELLO) : answerWith(401, REFUSAL));
  assert.equal(await askDefty('@Defty hello'), REFUSED_REPLY);
  assert.deepEqual((await settings()).refused_keys, ['openai']);
  const settled = observeClear();
  accepted = true;
  assert.match(await askDefty('@Defty hello'), /Hello\. How can I help\?/);
  await settled();
  assert.deepEqual((await settings()).refused_keys, []);
});

test('a refusal whose body breaks off still keeps everything saved before it', skip, async () => {
  await put({ api_keys: { openai: KEY } });
  const before = await stored();
  aiKeyCheckDeps.fetch = (async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":'));
      controller.error(new TypeError('terminated'));
    },
  }), { status: 401 })) as typeof fetch;
  const res = await put({ api_keys: { openai: OTHER_KEY }, ai_models: { reason: { provider: 'openai', model: 'gpt-5.6-sol' } } });
  assert.deepEqual([res.status, res.body.error, res.body.code], [400, OPENAI_REFUSED, 'AI_KEY_REFUSED']);
  assert.deepEqual(await stored(), before);
});

/** Each Defty call to the model, answered by what `answer` returns for the key it carries and the request it sends. */
function modelAnswers(answer: (key: string, request: any, address: string) => Response | Promise<Response>) {
  mock.method(globalThis, 'fetch', async (address: unknown, init?: RequestInit) => {
    if (String(address).includes('/embeddings')) return Response.json({ data: [{ embedding: Array(1536).fill(0) }] });
    const key = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '').replace(/^Bearer /, '');
    let request: any = {};
    try { request = JSON.parse(typeof init?.body === 'string' ? init.body : '{}'); } catch { request = {}; }
    return answer(key, request, String(address));
  });
}
const answerWith = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not happen`)), 15_000); })])
    .finally(() => clearTimeout(timer));
}

async function lateSuccess(change: 'unchanged' | 're-saved' | 'replaced') {
  await put({ api_keys: { openai: KEY } });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let oldKeyAsked!: () => void;
  const oldKeyWaiting = new Promise<void>((resolve) => { oldKeyAsked = resolve; });
  let holdNext = false;
  modelAnswers(async (key, _request, address) => {
    if (key === OTHER_KEY) return answerWith(401, REFUSAL);
    if (key !== KEY || !address.endsWith('/responses')) return answerWith(200, HELLO);
    if (!holdNext) return answerWith(401, REFUSAL);
    holdNext = false;
    oldKeyAsked();
    await released;
    return answerWith(200, HELLO);
  });
  // The earlier request may already have a warning it would normally clear.
  if (change !== 'replaced') assert.equal(await askDefty('@Defty hello'), REFUSED_REPLY);
  const current = change === 'replaced' ? OTHER_KEY : KEY;
  const settled = observeClear();
  holdNext = true;
  const late = askDefty('@Defty hello');
  try {
    await within(oldKeyWaiting, 'the first reply asking the model');
    if (change !== 'unchanged') assert.equal((await put({ api_keys: { openai: current } })).status, 200);
    assert.equal(await askDefty('@Defty hello'), REFUSED_REPLY);
    assert.deepEqual((await settings()).refused_keys, ['openai']);
  } finally {
    release();
  }
  assert.match(await within(late, 'the first reply'), /Hello\. How can I help\?/);
  await settled();
  assert.deepEqual((await settings()).refused_keys, ['openai'], 'the newer refusal is still shown');
  assert.deepEqual(await keys(), { openai: current });
}

for (const change of ['unchanged', 're-saved', 'replaced'] as const) {
  test(`a late success leaves the newer refusal when the setting is ${change}`, skip, () => lateSuccess(change));
}

async function proposeTasks(titles: string[], followUpStatus: 200 | 401) {
  await put({ api_keys: { openai: KEY } });
  const projectId = randomUUID();
  const projectName = `Made-up launch ${projectId.slice(0, 6)}`;
  await client.query('INSERT INTO projects(id,org_id,name,prefix,lead_id,task_counter) VALUES($1,$2,$3,$4,null,0)', [projectId, orgId, projectName, 'MK' + titles.length + followUpStatus]);
  let followUpCalls = 0;
  modelAnswers((_key, request) => {
    const items: any[] = Array.isArray(request.input) ? request.input : [];
    if (items.some((item) => item?.type === 'function_call_output')) {
      followUpCalls++;
      return answerWith(followUpStatus, followUpStatus === 401 ? REFUSAL : HELLO);
    }
    if (Array.isArray(request.tools) && request.tools.some((tool: any) => tool?.name === 'create_task')) {
      const output = titles.map((title, i) => ({ type: 'function_call', name: 'create_task', call_id: `call-${projectId}-${i}`,
        arguments: JSON.stringify({ title, project_name: projectName }) }));
      return answerWith(200, { status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1 } });
    }
    return answerWith(200, HELLO);
  });
  const request = titles.length === 1 ? `a task "${titles[0]}"` : `four tasks "${titles.join('", "')}"`;
  const settled = observeClear();
  const message = await askDeftyMessage(`@Defty create ${request} in ${projectName}`);
  await settled();
  assert.equal(followUpCalls, 1);
  const drafted = await client.query("SELECT params->>'title' AS title FROM agent_actions WHERE org_id=$1 AND message_id=$2", [orgId, message.id]);
  return { projectName, reply: message.content as string, metadata: message.metadata, drafted: drafted.rows.map((row) => row.title) };
}

test('a refusal after a change was drafted keeps the draft and says what to do about the key', skip, async () => {
  const title = 'Order the new badges';
  const { projectName, reply, metadata, drafted } = await proposeTasks([title], 401);
  assert.ok(reply.includes(`Drafted for approval: create "${title}" in ${projectName}.`), reply);
  assert.ok(reply.includes(REFUSED_REPLY), reply);
  assert.equal(reply.split(REFUSED_REPLY).length, 2, 'the refusal is said once');
  assert.equal(reply.split('Drafted for approval').length, 2, 'the draft is described once');
  assert.deepEqual((metadata.pending_actions ?? []).map((action: { action: string }) => action.action), ['create_task'], 'one card');
  assert.deepEqual(drafted, [title], 'one drafted task, not two');
});

for (const status of [401, 200] as const) {
  test(`four proposals still ask for a narrower request after a ${status}, with key guidance only for a refusal`, skip, async () => {
    const { reply, metadata, drafted } = await proposeTasks(['Order badges', 'Print signs', 'Book a room', 'Set up chairs'], status);
    assert.match(reply, /4 separate write actions\. Ask me for the top 3 first, then for the next ones\./);
    assert.match(reply, /narrower request/);
    assert.doesNotMatch(reply, /Drafted for approval/);
    assert.equal(reply.split(REFUSED_REPLY).length - 1, status === 401 ? 1 : 0);
    assert.equal(reply.split('Settings, AI').length - 1, status === 401 ? 1 : 0);
    const textBlocks = (metadata.agent_blocks ?? []).filter((block: { type: string }) => block.type === 'text');
    if (textBlocks.length) assert.equal(textBlocks.map((block: { text: string }) => block.text).join(''), reply);
    assert.deepEqual(metadata.pending_actions ?? [], []);
    assert.deepEqual(drafted, []);
    if (status === 401) assert.equal(metadata.defty_pending, undefined);
  });
}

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
