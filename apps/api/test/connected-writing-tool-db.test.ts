/**
 * Connected writing from the outside: what an app is told, who may ask, the
 * one step before the question, its limits, and that nothing of its words is
 * kept. The AI provider is made up and runs on this machine.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/connected-writing-tool-db.test.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test, { after, before, beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { workspaceWritingProvider } from '../src/lib/connected-writing.js';
import { closeDb } from '../src/lib/db.js';
import { encrypt } from '../src/lib/encryption.js';
import { env } from '../src/lib/env.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { keyHashing } from '../src/lib/password-hashing.js';
import { getDayBoundaries } from '../src/lib/task-dates.js';
import { createWritingWorkspace, untilItWaits } from './fixtures/connected-writing-workspace.js';
import { madeUpAnswer, madeUpProvider } from './fixtures/made-up-ai-provider.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const TEXT = 'Zebra crossing at the Quince office, can we meet?';
const WISH = 'Say yes and propose Umbrella Friday';
const ANSWER = 'Friday at the Yuzu bar suits me.';
const PRIVATE = /Zebra|Quince|Umbrella|Yuzu/u;

type Workspace = Awaited<ReturnType<typeof createWritingWorkspace>>;
type Provider = Awaited<ReturnType<typeof madeUpProvider>>;
let app: any, house: Workspace, other: Workspace, provider: Provider;
let owner: string, member: string, guest: string, token: string;
const logged: string[] = [];
const consoles = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };

/** Points the workspace at the made-up provider, as an OpenAI address of its own. */
const useProvider = (at: Workspace = house, baseUrl = provider.baseUrl, key = 'workspace-key') =>
  at.configure({ keys: { openai: key }, reason: { provider: 'openai', model: 'made-up-model', baseUrl } });
const offer = async (as = token, at: Workspace = house) => (await at.call(as, 'platform_context')).body.defty_writing as { provider: string; to: string } | undefined;
const question = async (change: Record<string, unknown> = {}) => ({ request: randomUUID(), to: (await offer())!.to, wish: WISH, text: TEXT, ...change });
const write = async (as = token, change: Record<string, unknown> = {}, at: Workspace = house) => at.call(as, 'defty_write', await question(change));
/** Rows as if this many questions had been asked at `asked`, and had ended. */
const asked = (count: number, userId: string, at: string | Date = new Date(), outcome: string | null = 'written') => house.run(sql`
  INSERT INTO connected_writing_questions (org_id, id, user_id, client_id, asked_at, run_until, ended_at, outcome, tokens_in, tokens_out)
  SELECT ${house.orgId}, gen_random_uuid(), ${userId}, 'x', ${new Date(at)}, ${new Date(at)}::timestamptz + interval '60 seconds', ${outcome ? new Date(at) : null}, ${outcome}, 10, 5 FROM generate_series(1, ${count})`);

before(async () => {
  if (skip) return;
  for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) console[name] = (...args: unknown[]) => { logged.push(args.map((arg) => (arg instanceof Error ? `${arg.stack} ${String(arg.cause)}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); };
  ({ app } = await import('../src/index.js') as any);
  provider = await madeUpProvider('openai');
  house = await createWritingWorkspace(app, 'Harbor Lane');
  other = await createWritingWorkspace(app, 'North Pier');
  owner = await house.person('Ines Ward', 'owner');
  member = await house.person('Tomas Reed', 'member');
  guest = await house.person('Noor Vale', 'guest');
  ({ token } = await house.connect(member));
});

beforeEach(async () => {
  if (skip) return;
  provider.asked.length = 0;
  provider.answer = () => madeUpAnswer('openai', ANSWER);
  await house.run(sql`DELETE FROM connected_writing_questions WHERE org_id IN (${house.orgId}, ${other.orgId})`);
  await house.run(sql`UPDATE orgs SET timezone = 'UTC' WHERE id = ${house.orgId}`);
  await house.run(sql`UPDATE org_members SET role = 'member', is_active = true WHERE user_id = ${member}`);
  delete process.env.DEFT_HOSTED;
  await useProvider();
  await house.turn(true);
});

after(async () => {
  delete process.env.DEFT_HOSTED;
  Object.assign(console, consoles);
  if (!skip) { await other.drop(); await house.drop(); await provider.close(); }
  await closeDb();
});

test('an app of a member is told where a text would go; a guest, a key made by hand and an agent are not', { skip }, async () => {
  assert.deepEqual(Object.keys((await offer())!), ['provider', 'to']);
  assert.equal((await offer())!.provider, 'another address your workspace chose');
  assert.ok(!JSON.stringify(await offer()).includes('127.0.0.1'), 'the address is not told');

  const byHand = (await issuePersonalMcpToken({ orgId: house.orgId, userId: member, name: 'By hand', scopes: ['read:workspace', 'ask:defty'], createdBy: owner })).raw;
  const ofGuest = (await house.connect(guest)).token;
  const without = (await house.connect(owner, ['read:workspace'])).token;
  assert.ok(await offer(without), 'the field needs no permission to ask: the app asks for that next');
  for (const [who, as] of [['by hand', byHand], ['guest', ofGuest]] as const) {
    assert.equal(await offer(as), undefined, who);
    assert.ok(!(await house.tools(as)).includes('defty_write'), who);
    assert.ok(!JSON.stringify((await house.call(as, 'workspace_capabilities')).body).includes('defty_write'), who);
  }
  assert.ok((await house.tools(token)).includes('defty_write'));
  assert.ok(!(await house.tools(without)).includes('defty_write'));
  assert.ok(!JSON.stringify((await house.call(without, 'workspace_capabilities')).body).includes('defty_write'));

  const { to } = (await offer())!;
  assert.deepEqual([(await house.call(byHand, 'defty_write', await question({ to }))).code, provider.asked.length], ['NOT_FOR_YOU', 0]);
  assert.equal((await house.call(ofGuest, 'defty_write', await question({ to }))).code, 'insufficient_scope');
  assert.equal((await house.call(without, 'defty_write', await question({ to }), 'legacy')).code, 'insufficient_scope');

  const key = `deft_agent_${randomUUID()}`, robin = await house.agent('Robin', owner);
  await house.run(sql`UPDATE agent_employees SET mcp_token_hash = ${await keyHashing.hash(key, 4)} WHERE id = ${robin.id}`);
  assert.ok(!(await house.tools(key)).includes('defty_write'));
  assert.match((await house.call(key, 'defty_write', await question({ to }))).body, /Unknown tool/);
  assert.equal(await offer(key), undefined);

  for (const off of [() => house.turn(false), () => house.run(sql`DELETE FROM workspace_connected_writing WHERE org_id = ${house.orgId}`)]) {
    await off();
    assert.equal(await offer(), undefined);
    assert.ok(!(await house.tools(token)).includes('defty_write'));
    const said = await house.call(token, 'defty_write', { request: randomUUID(), to, wish: WISH, text: TEXT });
    assert.deepEqual([said.isError, said.code, said.structured.code], [true, 'OFF', 'OFF']);
    assert.match(said.body.error, /An owner or admin can turn it on/);
  }
  await house.turn(true);
  process.env.DEFT_HOSTED = 'true';
  assert.equal(await offer(), undefined);
  assert.equal((await house.call(token, 'defty_write', { request: randomUUID(), to, wish: WISH, text: TEXT })).code, 'OFF');
  assert.equal(provider.asked.length, 0);
});

test('a question is answered over both ways in, with one row and none of its words', { skip }, async () => {
  for (const way of ['jsonrpc', 'legacy'] as const) {
    const sent = await question();
    assert.deepEqual((await house.call(token, 'defty_write', sent, way)).body, { text: ANSWER });
    const row = (await house.questions()).find((each) => each.id === sent.request);
    assert.deepEqual([row.user_id, row.outcome, row.tokens_in, row.tokens_out, row.runs_for], [member, 'written', 120, 30, 60]);
    assert.ok(row.ended_at);
  }
  assert.equal(provider.asked[0]!.headers.authorization, 'Bearer workspace-key');
  const kept = await house.run(sql`SELECT metadata FROM oauth_audit_events WHERE org_id = ${house.orgId} AND metadata->>'tool_name' = 'defty_write'`);
  assert.ok(kept.rows.length > 0);
  assert.doesNotMatch(JSON.stringify([await house.questions(), kept.rows]), PRIVATE);
});

test('what does not fit is refused before anything is asked or counted', { skip }, async () => {
  for (const change of [{ request: 'one' }, { to: '' }, { wish: '' }, { wish: '  ' }, { wish: 'x'.repeat(2_001) }, { text: '' }, { text: 'x'.repeat(20_001) }, { text: 'क'.repeat(10_001) }, { model: 'x' }]) {
    const said = await write(token, change);
    assert.deepEqual([said.isError, said.code], [true, 'VALIDATION_ERROR'], JSON.stringify(change).slice(0, 40));
  }
  assert.deepEqual([provider.asked.length, (await house.questions()).length], [0, 0]);
  // The most of each, and an emoji is one sign.
  assert.equal((await write(token, { wish: 'x'.repeat(2_000), text: 'y'.repeat(20_000) })).isError, false);
  assert.equal((await write(token, { wish: '🙂'.repeat(2_000), text: 'y'.repeat(20_000) })).isError, false);
});

test('the same question never reaches a provider twice: at once, after an answer and after an error', { skip }, async () => {
  const sent = await question();
  const both = await Promise.all([house.call(token, 'defty_write', sent), house.call(token, 'defty_write', sent, 'legacy')]);
  assert.deepEqual(both.map((said) => said.code ?? 'written').sort(), ['ASKED_ALREADY', 'written']);
  assert.equal((await house.call(token, 'defty_write', sent)).code, 'ASKED_ALREADY');
  // By somebody else too.
  assert.equal((await house.call((await house.connect(owner)).token, 'defty_write', sent)).code, 'ASKED_ALREADY');
  assert.equal(provider.asked.length, 1);

  provider.answer = (_req, res) => { res.writeHead(402); res.end(`No credit for: ${TEXT}`); };
  const failing = await question();
  const said = await house.call(token, 'defty_write', failing);
  assert.deepEqual([said.code, said.body.status], ['PROVIDER_REFUSED', 402]);
  assert.doesNotMatch(JSON.stringify(said), PRIVATE);
  assert.equal((await house.call(token, 'defty_write', failing)).code, 'ASKED_ALREADY');
  assert.equal(provider.asked.length, 2);
  assert.equal((await house.questions()).at(-1).outcome, 'PROVIDER_REFUSED', 'it counts');
});

test('20 questions at once from one person: one is asked. From ten people: four', { skip }, async () => {
  const { to } = (await offer())!;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  provider.answer = async () => { await held; return madeUpAnswer('openai', ANSWER); };
  const ask = (as: string) => house.call(as, 'defty_write', { request: randomUUID(), to, wish: WISH, text: TEXT });
  /** Every refusal is there before the provider answers. */
  const race = async (calls: Promise<{ code?: string; body: any }>[], answered: number) => {
    let refused = 0;
    const counted = new Promise<void>((resolve) => { for (const call of calls) void call.then((said) => { if (said.code && ++refused === calls.length - answered) resolve(); }); });
    await counted;
    assert.equal(provider.asked.length, answered);
    release();
    return Promise.all(calls);
  };
  const one = await race(Array.from({ length: 20 }, () => ask(token)), 1);
  assert.deepEqual(one.filter((said) => said.code).map((said) => [said.code, said.body.whose]), Array.from({ length: 19 }, () => ['BUSY', 'person']));

  provider.asked.length = 0;
  const heldAgain = new Promise<void>((resolve) => { release = resolve; });
  provider.answer = async () => { await heldAgain; return madeUpAnswer('openai', ANSWER); };
  const tokens = await Promise.all(Array.from({ length: 10 }, async (_, i) => (await house.connect(await house.person(`Person ${i}`))).token));
  const ten = await race(tokens.flatMap((as) => [ask(as), ask(as)]), 4);
  assert.equal(ten.filter((said) => !said.code).length, 4);
  assert.ok(ten.filter((said) => said.code).every((said) => said.code === 'BUSY'));
  assert.ok(ten.some((said) => said.body.whose === 'workspace'));
});

test('40 a day for a person and 200 for the workspace, on its own calendar', { skip }, async () => {
  await asked(39, member);
  assert.equal((await write()).isError, false);
  const mine = await write();
  assert.deepEqual([mine.code, mine.body.whose, mine.body.new_day_at], ['DAY_USED_UP', 'person', getDayBoundaries('UTC').end.toISOString()]);
  await asked(159, owner);
  const colleague = (await house.connect(await house.person('Mara Lind'))).token;
  assert.equal((await write(colleague)).isError, false, 'the 200th');
  const ours = await write(colleague);
  assert.deepEqual([ours.code, ours.body.whose], ['DAY_USED_UP', 'workspace']);
  // Another workspace has its own.
  await useProvider(other);
  await other.turn(true);
  const elsewhere = (await other.connect(await other.person('Sven Holt'))).token;
  const { to } = (await offer(elsewhere, other))!;
  assert.equal((await other.call(elsewhere, 'defty_write', { request: randomUUID(), to, wish: WISH, text: TEXT })).isError, false);
  assert.equal(provider.asked.length, 3);
});

test('the zone of the workspace changed in the middle of a day: today is worked out from when each question was asked', { skip }, async () => {
  // Two zones whose days began at different moments, whatever the time is now.
  const zones = ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'UTC'].map((zone) => ({ zone, start: getDayBoundaries(zone).start.getTime() })).sort((a, b) => a.start - b.start);
  const early = zones[0]!, late = zones.at(-1)!;
  assert.notEqual(early.start, late.start);
  await asked(40, member, new Date(late.start - 60_000));
  for (const [{ zone }, code] of [[early, 'DAY_USED_UP'], [late, undefined], [early, 'DAY_USED_UP']] as const) {
    await house.run(sql`UPDATE orgs SET timezone = ${zone} WHERE id = ${house.orgId}`);
    const said = await write();
    assert.equal(said.code, code, zone);
    if (code) assert.equal(said.body.new_day_at, getDayBoundaries(zone).end.toISOString());
  }
});

test('running ones count whatever their day, and rows older than 60 days go with the first question of a new day', { skip }, async () => {
  await asked(1, owner, new Date(Date.now() - 59 * 86_400_000));
  await asked(3, owner, new Date(Date.now() - 61 * 86_400_000));
  await asked(1, member, new Date(Date.now() - 30_000), null);
  assert.equal((await write()).code, 'BUSY');
  assert.equal((await house.questions()).length, 5, 'only a question that is taken deletes');
  await house.run(sql`UPDATE connected_writing_questions SET ended_at = now(), outcome = 'NO_ANSWER' WHERE ended_at IS NULL`);
  // When that one was asked yesterday, this is the first of today.
  await house.run(sql`UPDATE connected_writing_questions SET asked_at = asked_at - interval '1 day' WHERE asked_at > now() - interval '1 hour'`);
  assert.equal((await write()).isError, false);
  assert.equal((await house.questions()).length, 3);
  await asked(1, owner, new Date(Date.now() - 61 * 86_400_000));
  assert.equal((await write()).isError, false);
  assert.equal((await house.questions()).length, 5, 'not again on the same day');
});

test('a server that is killed: its question ends by itself, and is never asked again', { skip }, async () => {
  provider.answer = () => new Promise(() => undefined);
  const { to } = (await offer())!;
  const request = randomUUID();
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/connected-writing-child.ts', import.meta.url)), house.orgId, member, request, to], { stdio: 'ignore', env: process.env });
  try {
    await provider.until(1);
  } finally {
    const gone = once(child, 'exit');
    child.kill('SIGKILL');
    await gone;
  }
  const [row] = await house.questions();
  assert.deepEqual([row.id, row.ended_at, row.outcome], [request, null, null]);
  assert.equal((await write()).code, 'BUSY');
  await house.run(sql`UPDATE connected_writing_questions SET asked_at = asked_at - interval '60 seconds', run_until = run_until - interval '60 seconds' WHERE id = ${request}`);
  provider.answer = () => madeUpAnswer('openai', ANSWER);
  assert.equal((await house.call(token, 'defty_write', { request, to, wish: WISH, text: TEXT })).code, 'ASKED_ALREADY');
  assert.equal((await write()).isError, false);
  assert.equal(provider.asked.length, 2);
});

test('an app that ends its request ends the question', { skip }, async () => {
  const server = serve({ fetch: app.fetch, port: 0 });
  await once(server, 'listening');
  try {
    for (const path of ['/api/mcp/v1', '/api/mcp/v1/tools/call']) {
      await house.run(sql`DELETE FROM connected_writing_questions WHERE org_id = ${house.orgId}`);
      provider.asked.length = 0;
      let closed = () => {};
      const providerLeft = new Promise<void>((resolve) => { closed = resolve; });
      provider.answer = (_req, res) => { res.on('close', closed); return new Promise(() => undefined); };
      const params = { name: 'defty_write', arguments: await question() };
      const stop = new AbortController();
      const asking = fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: stop.signal,
        body: JSON.stringify(path.endsWith('v1') ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params } : params),
      });
      await provider.until(1);
      stop.abort();
      await assert.rejects(asking);
      await providerLeft;
      let row;
      do { [row] = await house.questions(); } while (!row.ended_at);
      assert.equal(row.outcome, 'NO_ANSWER');
    }
  } finally {
    (server as any).closeAllConnections();
    server.close();
  }
});

test('whoever changes while the question waits for its lock counts as they are then', { skip }, async () => {
  const change = new pg.Client({ connectionString: url! });
  await change.connect();
  try {
    for (const [name, statement, words, code] of [
      ['a member becomes a guest', `UPDATE org_members SET role = 'guest' WHERE user_id = '${member}'`, 'from "org_members"', 'NOT_FOR_YOU'],
      ['a member is removed', `UPDATE org_members SET is_active = false WHERE user_id = '${member}'`, 'from "org_members"', 'NOT_FOR_YOU'],
      ['it is turned off', `UPDATE workspace_connected_writing SET enabled = false WHERE org_id = '${house.orgId}'`, 'from "workspace_connected_writing"', 'OFF'],
      ['the provider goes', `UPDATE orgs SET ai_config = '{}' WHERE id = '${house.orgId}'`, 'from "orgs"', 'NO_PROVIDER'],
    ] as const) {
      const sent = await question();
      await change.query('BEGIN');
      await change.query(statement);
      const said = house.call(token, 'defty_write', sent);
      await untilItWaits(house.run, words);
      await change.query('COMMIT');
      assert.equal((await said).code, code, name);
      await house.run(sql`UPDATE org_members SET role = 'member', is_active = true WHERE user_id = ${member}`);
      await house.turn(true);
      await useProvider();
    }
    assert.deepEqual([provider.asked.length, (await house.questions()).length], [0, 0]);
    // A removed member does not get in at all.
    const { to } = (await offer())!;
    await house.run(sql`UPDATE org_members SET is_active = false WHERE user_id = ${member}`);
    assert.equal((await house.call(token, 'defty_write', { request: randomUUID(), to, wish: WISH, text: TEXT })).status, 403);
  } finally {
    await change.end();
  }
});

test('a provider that changed since the person saw its name gets nothing', { skip }, async () => {
  // The mark needs none of the keys that App Runs have.
  assert.equal(process.env.DEFT_APP_RUN_KEYRINGS, undefined);
  const second = await madeUpProvider('openai');
  try {
    const seen = await question();
    await useProvider(house, second.baseUrl);
    assert.equal((await offer())!.provider, 'another address your workspace chose', 'the same name');
    assert.equal((await house.call(token, 'defty_write', seen)).code, 'PROVIDER_CHANGED');
    assert.deepEqual([provider.asked.length, second.asked.length, (await house.questions()).length], [0, 0, 0]);
    assert.equal((await write()).isError, false);
    assert.equal(second.asked.length, 1);
    // The mark of another workspace for the same place does not count here.
    await useProvider(other, second.baseUrl);
    await other.turn(true);
    const elsewhere = (await other.connect(await other.person('Lea Brandt'))).token;
    assert.equal((await write(token, { to: (await offer(elsewhere, other))!.to })).code, 'PROVIDER_CHANGED');
  } finally {
    await second.close();
  }
});

test('the mark says that the place is another, not that the key is, and gives no address away', { skip }, () => {
  const mark = (config: object, orgId = 'org-1') => { const found = workspaceWritingProvider(orgId, config); assert.ok(found.ok); return found; };
  const at = (baseUrl: string | undefined, key = 'k', provider = 'openai') => ({ api_keys: { [provider]: encrypt(key) }, ai_models: { reason: { provider, model: 'm', ...(baseUrl ? { baseUrl } : {}) } } });
  const one = mark(at('https://one.example/v1'));
  assert.equal(mark(at('https://one.example/v1/', 'a new key')).to, one.to);
  assert.notEqual(mark(at('https://two.example/v1')).to, one.to);
  assert.notEqual(mark(at('https://one.example/v1'), 'org-2').to, one.to);
  assert.match(one.to, /^[\w-]{43}$/);
  assert.equal(one.name, 'another address your workspace chose');
  assert.equal(mark(at(undefined)).name, 'OpenAI');
  assert.equal(mark(at('https://api.openai.com:443/v1/')).to, mark(at(undefined)).to);
  assert.equal(mark(at(undefined, 'k', 'anthropic')).name, 'Anthropic');
  assert.equal(mark(at('https://api.anthropic.com', 'k', 'anthropic')).name, 'Anthropic');
  assert.equal(mark(at('https://openrouter.ai/api/v1', 'k', 'openrouter')).name, 'OpenRouter');
  assert.equal(mark({ ollama_url: 'http://10.0.0.7:11434', ai_models: { reason: { provider: 'ollama', model: 'm' } } }).name, 'the Ollama server your workspace chose');
});

test('a key, an address, a token and headers only in the environment are never used', { skip }, async () => {
  const names = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_URL'] as const;
  const before = Object.fromEntries(names.map((name) => [name, (env as any)[name]])), real = { ...process.env };
  try {
    for (const name of names) (env as any)[name] = name === 'OLLAMA_URL' ? provider.url : 'key-of-the-server';
    Object.assign(process.env, { OLLAMA_URL: provider.url, ANTHROPIC_BASE_URL: provider.url, ANTHROPIC_AUTH_TOKEN: 'token-of-the-server' });
    const own = encrypt('own');
    for (const config of [
      null, {}, { ai_models: { reason: { provider: 'openai', model: 'm' } } }, { ai_models: { reason: { provider: 'anthropic', model: 'm' } } },
      { ai_models: { reason: { provider: 'openrouter', model: 'm' } } }, { ai_models: { reason: { provider: 'ollama', model: 'm' } } },
      // A key for another provider than the one that is chosen.
      { api_keys: { openai: own }, ai_models: { reason: { provider: 'anthropic', model: 'm' } } },
      { api_keys: { openai: own }, ai_models: { reason: { provider: 'ollama', model: 'm' } } },
      // Not readable, or an address that is not allowed.
      { api_keys: { openai: 'not:readable:here' }, ai_models: { reason: { provider: 'openai', model: 'm' } } },
      ...['https://name:word@one.example/v1', 'https://one.example/v1?key=1', 'ftp://one.example', 'nowhere', 5].map((baseUrl) => ({ api_keys: { openai: own }, ai_models: { reason: { provider: 'openai', model: 'm', baseUrl } } })),
      'words', 5, [], { api_keys: 5, ai_models: 5 }, { ai_models: { reason: 'openai' } },
    ]) assert.deepEqual(workspaceWritingProvider('org', config), { ok: false, headers: false }, JSON.stringify(config));

    process.env.ANTHROPIC_CUSTOM_HEADERS = 'x-of-the-server: 1';
    const anthropic = { api_keys: { anthropic: own }, ai_models: { reason: { provider: 'anthropic', model: 'm' } } };
    assert.deepEqual(workspaceWritingProvider('org', anthropic), { ok: false, headers: true });
    assert.equal(workspaceWritingProvider('org', { api_keys: { openai: own } }).ok, true, 'the others have none of it');
    delete process.env.ANTHROPIC_CUSTOM_HEADERS;
    assert.equal(workspaceWritingProvider('org', anthropic).ok, true);

    await house.configure({ reason: { provider: 'openai', model: 'm' } });
    assert.equal(await offer(), undefined);
    assert.equal((await house.call(token, 'defty_write', { request: randomUUID(), to: 'x', wish: WISH, text: TEXT })).code, 'NO_PROVIDER');
    assert.equal(provider.asked.length, 0);
  } finally {
    Object.assign(env, before);
    for (const name of ['OLLAMA_URL', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS']) if (real[name] === undefined) delete process.env[name]; else process.env[name] = real[name];
  }
});

test('each provider of the workspace answers through the tool, and Ollama only when the text fits', { skip }, async () => {
  for (const kind of ['anthropic', 'openai-responses', 'ollama'] as const) {
    const own = await madeUpProvider(kind);
    try {
      const name = kind === 'openai-responses' ? 'openai' as const : kind;
      await house.configure(kind === 'ollama' ? { ollama_url: own.baseUrl, reason: { provider: 'ollama', model: 'llama3.1' } }
        : { keys: { [name]: 'workspace-key' }, reason: { provider: name, model: kind === 'anthropic' ? 'claude-opus-5-6' : 'gpt-6.1-sol', baseUrl: own.baseUrl, reasoning_effort: 'max' } });
      assert.deepEqual((await write()).body, { text: 'Friday suits me.' }, kind);
      if (kind !== 'ollama') continue;
      own.model = { ...own.model, model_info: { 'general.architecture': 'llama', 'llama.context_length': 2_048 } };
      const said = await write();
      assert.deepEqual([said.code, said.body.why, said.body.status], ['PROVIDER_REFUSED', 'too_long', undefined]);
      assert.match(said.body.error, /too long for the model of your workspace/);
      assert.equal(own.asked.length, 1);
    } finally {
      await own.close();
    }
  }
});

test('the log has the names and numbers of what went wrong, and none of the words', { skip }, async () => {
  provider.answer = (_req, res, sent) => { res.writeHead(500); res.end(`Broken by ${JSON.stringify(sent.body)}`); };
  await write();
  provider.answer = (_req, res, sent) => { res.setHeader('content-type', 'application/json'); res.end(`Not JSON: ${JSON.stringify(sent.body)}`); };
  assert.equal((await write()).code, 'NOT_WRITTEN');
  assert.ok(logged.some((line) => line.includes('[connected-writing] PROVIDER_REFUSED 500')));
  assert.ok(logged.some((line) => line.includes('[connected-writing] NOT_WRITTEN')));
  assert.doesNotMatch(logged.join('\n'), PRIVATE);
  assert.doesNotMatch(logged.join('\n'), /workspace-key|key-of-the-server/);
});
