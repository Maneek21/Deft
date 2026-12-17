/**
 * GET /api/search with its reads overlapped, without a database: every select
 * the app sends is answered here (PgSelectBase is stubbed at the point it
 * would ask the pool), and the embedding provider is a stubbed `fetch` with a
 * delay the test controls. No network call and no database connection is made.
 *
 * Covers:
 *   - the query embedding is asked for only after every check of the route has
 *     passed, only when retrieveContext would ask for it, with the same text,
 *     exactly once, and is dropped cleanly when the request fails;
 *   - the embedding's own database read (the workspace's settings) ends before
 *     the provider's round trip starts, and the other groups read meanwhile;
 *   - at most two reads at once, one when the query is too short to search;
 *   - retrieveContext's notes, memory and modules branches do not wait for the
 *     embedding; wiki, decisions and tasks do, and use its vector;
 *   - the wiki/decision audience check is read with the rows, applied at the
 *     merge as before (no separate statement), and a page that fails it leaves
 *     nothing behind: not in the answer, not in the logs;
 *   - boundedReads never runs more than its size;
 *   - the module adapter's resolveMany answers exactly what resolve() answers
 *     for each ref, with one installation read per module and one reference
 *     read per installation and record type.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/speed-search.test.ts
 */
import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';

// The provider key is read when the environment module loads: set it first.
// Every request to the provider goes to the stubbed fetch below.
process.env.OPENAI_API_KEY = 'sk-speed-search-unit-only';

const { Hono } = await import('hono');
const { getTableName } = await import('drizzle-orm');
const { PgSelectBase } = await import('drizzle-orm/pg-core');
const { db } = await import('../src/lib/db.js');
const { searchRoutes, boundedReads } = await import('../src/routes/search.js');
const {
  retrieveContextWithDiagnostics,
  startContextEmbedding,
  contextQuerySearches,
} = await import('../src/lib/retrieve-context.js');
const { ModuleResourceProviderAdapter, moduleResourceProviderAdapter, resourceAuthorizationService } = await import('../src/lib/resource-provider-adapters.js');
const { resolveCandidates } = await import('../src/lib/resource-search-service.js');
const { isResourceAuthorizationError } = await import('../src/lib/resource-authorization.js');
const { ModuleError } = await import('../src/lib/module-errors.js');
const { humanModuleActor } = await import('../src/lib/module-service.js');

const MARKER = 'obsidianquasar7741';
const DIMS = 1536;
const VECTOR = Array.from({ length: DIMS }, (_, index) => (index === 0 ? 0.123456 : 0.001));
const VECTOR_PREFIX = '[0.123456,0.001,';

// ─── The stubbed database ────────────────────────────────────────────────────

type Read = { table: string; sql: string; params: unknown[]; startedAt: number; endedAt?: number };
let reads: Read[] = [];
let inFlight = 0;
let peak = 0;
let readDelayMs = 0;
let answer: (read: Read) => unknown[] | Promise<unknown[]> = () => [];
const now = () => performance.now();
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function serve(read: Read, rows: () => unknown[] | Promise<unknown[]>): Promise<unknown[]> {
  reads.push(read);
  inFlight += 1;
  peak = Math.max(peak, inFlight);
  try {
    if (readDelayMs > 0) await pause(readDelayMs);
    return await rows();
  } finally {
    inFlight -= 1;
    read.endedAt = now();
  }
}

const selectProto = PgSelectBase.prototype as unknown as { _prepare: (name?: string) => unknown };
const realPrepare = selectProto._prepare;
selectProto._prepare = function (this: { toSQL(): { sql: string; params: unknown[] }; config: { table: Parameters<typeof getTableName>[0] } }) {
  const builder = this;
  return {
    execute: () => {
      const query = builder.toSQL();
      const read: Read = { table: getTableName(builder.config.table), sql: query.sql, params: query.params, startedAt: now() };
      return serve(read, () => answer(read));
    },
  };
};
const realExecute = db.execute.bind(db);
(db as unknown as { execute: (query: unknown) => Promise<unknown> }).execute = async () => {
  const read: Read = { table: '(statement)', sql: '', params: [], startedAt: now() };
  return { rows: await serve(read, () => []) };
};

// ─── The stubbed provider ────────────────────────────────────────────────────

type ProviderCall = { input: string; startedAt: number; endedAt?: number };
let providerCalls: ProviderCall[] = [];
let providerDelayMs = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
  if (!href.endsWith('/embeddings')) throw new Error('unexpected network call in a unit test');
  const call: ProviderCall = { input: JSON.parse(String(init?.body)).input, startedAt: now() };
  providerCalls.push(call);
  if (providerDelayMs > 0) await pause(providerDelayMs);
  call.endedAt = now();
  return new Response(JSON.stringify({ data: [{ embedding: VECTOR }] }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

// Every log line, to check that no restricted text reaches one.
const logged: string[] = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info };
for (const level of ['log', 'warn', 'error', 'info'] as const) {
  console[level] = (...args: unknown[]) => {
    logged.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  };
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
process.on('unhandledRejection', onUnhandled);

beforeEach(() => {
  reads = [];
  inFlight = 0;
  peak = 0;
  readDelayMs = 0;
  answer = () => [];
  providerCalls = [];
  providerDelayMs = 0;
  logged.length = 0;
  unhandled.length = 0;
});

afterEach(async () => {
  // A rejection nobody handled is reported on a later turn.
  await pause(5);
  assert.deepEqual(unhandled, [], 'no unhandled rejection');
});

after(() => {
  selectProto._prepare = realPrepare;
  (db as unknown as { execute: typeof realExecute }).execute = realExecute;
  globalThis.fetch = realFetch;
  Object.assign(console, realConsole);
  process.off('unhandledRejection', onUnhandled);
});

const USER = { id: 'speed-user', org_id: 'speed-org', role: 'member', email: 'speed-user@example.test' };

function app() {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', USER as never);
    await next();
  });
  hono.route('/api/search', searchRoutes);
  return hono;
}

const settingsReads = () => reads.filter((read) => read.table === 'orgs');
/** The wiki text fallback (ILIKE on the query's words); it ranks by text, not by vector. */
const isTextFallback = (read: Read) => read.params.some((param) => typeof param === 'string' && /^%.*%$/.test(param));

// ─── (a) The early embedding ─────────────────────────────────────────────────

test('no embedding is asked for on a path where the route asks for none', async () => {
  const cases: Array<[string, number]> = [
    ['/api/search?q=', 200],
    ['/api/search', 200],
    [`/api/search?q=${encodeURIComponent('\u0000')}`, 400],
    [`/api/search?q=${encodeURIComponent('plan\u0000')}`, 400],
    ['/api/search?q=plan&date_from=not-a-date', 400],
    ['/api/search?q=plan&date_to=31%2F02%2Fnever', 400],
    ['/api/search?q=a', 200],
    ['/api/search?q=!!!', 200],
    [`/api/search?q=${encodeURIComponent('a ! ?')}`, 200],
  ];
  for (const [path, status] of cases) {
    reads = [];
    providerCalls = [];
    const response = await app().request(path);
    assert.equal(response.status, status, path);
    assert.equal(providerCalls.length, 0, `${path}: no provider call`);
    assert.equal(settingsReads().length, 0, `${path}: not even the workspace's embedding settings are read`);
  }
});

test('a refused request reads nothing at all', async () => {
  for (const path of ['/api/search?q=', `/api/search?q=${encodeURIComponent('x\u0000')}`, '/api/search?q=plan&date_from=never']) {
    reads = [];
    await app().request(path);
    assert.deepEqual(reads.map((read) => read.table), [], path);
  }
});

test('a searchable query asks for its embedding exactly once, with the text retrieveContext embeds', async () => {
  const q = '  Quarterly   roadmap\tplan!  ';
  const response = await app().request(`/api/search?q=${encodeURIComponent(q)}`);
  assert.equal(response.status, 200);
  assert.equal(providerCalls.length, 1, 'one provider call, never two');
  assert.equal(providerCalls[0]!.input, 'Quarterly roadmap plan!', 'whitespace-normalised, as cleanQuery forFTS');
  assert.equal(settingsReads().length, 1, 'the workspace settings are read once');
  assert.ok(settingsReads()[0]!.params.includes(USER.org_id), 'for the caller\'s workspace');
  // The two ranked reads (wiki, decisions); the text fallback and the decision
  // word recall that follow an empty answer rank by words, as before.
  const ranked = reads.filter((read) => read.table === 'wiki_pages' && read.sql.includes('<=>'));
  assert.equal(ranked.length, 2, 'the wiki and decision reads');
  for (const read of ranked) {
    assert.ok(read.params.some((param) => typeof param === 'string' && param.startsWith(VECTOR_PREFIX)), 'ranked by the embedding');
  }
});

test('the embedding round trip overlaps the other reads, holding no database read while it waits', async () => {
  readDelayMs = 4;
  providerDelayMs = 80;
  const started = now();
  const response = await app().request('/api/search?q=roadmap');
  const wall = now() - started;
  assert.equal(response.status, 200);
  assert.equal(providerCalls.length, 1);
  const call = providerCalls[0]!;
  const [settings] = settingsReads();
  assert.ok(settings!.endedAt! <= call.startedAt, 'the settings read is over before the round trip starts');
  const during = reads.filter((read) => read.table !== 'orgs' && read.startedAt < call.endedAt! && read.endedAt! > call.startedAt);
  const groups = new Set(during.map((read) => read.table));
  for (const table of ['spaces', 'tasks', 'tags', 'documents', 'module_records', '(statement)']) {
    assert.ok(groups.has(table), `${table} is read during the round trip`);
  }
  assert.ok(!reads.some((read) => read.table === 'wiki_pages' && read.startedAt < call.endedAt!), 'the ranked reads wait for the vector');
  assert.ok(peak <= 2, `at most two reads at once (saw ${peak})`);
  // One after another it would take the round trip plus every read; overlapped it takes less.
  const sequential = (call.endedAt! - call.startedAt) + reads.reduce((sum, read) => sum + (read.endedAt! - read.startedAt), 0);
  assert.ok(wall < sequential, `overlapped: ${wall.toFixed(1)} ms < ${sequential.toFixed(1)} ms`);
});

test('a query too short to search reads one at a time, as before', async () => {
  readDelayMs = 3;
  for (const q of ['a', '!!!', 'A-']) {
    peak = 0;
    reads = [];
    const response = await app().request(`/api/search?q=${encodeURIComponent(q)}`);
    assert.equal(response.status, 200);
    assert.equal(contextQuerySearches(q), false);
    assert.equal(peak, 1, `${q}: one read at a time`);
    assert.ok(reads.length >= 6, `${q}: the groups were read`);
  }
});

test('a searchable query reads two at a time at most, and does use two', async () => {
  readDelayMs = 3;
  await app().request('/api/search?q=roadmap');
  assert.equal(peak, 2);
});

test('a failed group fails the request as before; the started embedding is dropped cleanly', async () => {
  providerDelayMs = 30;
  answer = (read) => {
    if (read.table === 'spaces') throw new Error('spaces read failed');
    return [];
  };
  const response = await app().request('/api/search?q=roadmap');
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Search failed', code: 'INTERNAL_ERROR' });
  assert.equal(providerCalls.length, 1, 'the embedding had started; it is not asked for again');
  assert.ok(inFlight === 0, 'every read is over before the answer goes out');
  assert.ok(logged.every((line) => !line.includes('spaces read failed')), 'the error text is not logged');
});

test('a handle that fails is dropped without an unhandled rejection', async () => {
  const handle = startContextEmbedding({ query: 'roadmap', org_id: 'speed-org', types: ['wiki'], hybrid: true });
  assert.ok(handle);
  await handle.vector;
  // And one made to fail outright, never awaited:
  const failing = Promise.reject(new Error('provider gone'));
  failing.catch(() => undefined);
  const result = await retrieveContextWithDiagnostics({
    query: 'roadmap', org_id: 'speed-org', user_id: 'speed-user', types: ['notes'],
    embedding: { query: 'roadmap', org_id: 'speed-org', vector: failing },
  });
  assert.deepEqual(result.results, [], 'notes alone never waits for the vector');
});

test('startContextEmbedding asks for nothing where retrieveContext would not', () => {
  assert.equal(startContextEmbedding({ query: 'a', org_id: 'o' }), null);
  assert.equal(startContextEmbedding({ query: '!!!', org_id: 'o' }), null);
  assert.equal(startContextEmbedding({ query: 'roadmap', org_id: 'o', hybrid: false }), null);
  assert.equal(startContextEmbedding({ query: 'roadmap', org_id: 'o', types: ['notes', 'memory', 'modules'] }), null);
  assert.equal(providerCalls.length, 0);
});

test('retrieveContext uses a given handle only for its own query and workspace', async () => {
  const vector = Promise.resolve(VECTOR);
  await retrieveContextWithDiagnostics({
    query: 'roadmap', org_id: 'speed-org', user_id: 'speed-user', types: ['wiki'],
    embedding: { query: 'roadmap', org_id: 'speed-org', vector },
  });
  assert.equal(providerCalls.length, 0, 'the handle is used');
  await retrieveContextWithDiagnostics({
    query: 'roadmap', org_id: 'speed-org', user_id: 'speed-user', types: ['wiki'],
    embedding: { query: 'another query', org_id: 'speed-org', vector },
  });
  assert.equal(providerCalls.length, 1, 'a handle for another query is ignored');
  await retrieveContextWithDiagnostics({
    query: 'roadmap', org_id: 'speed-org', user_id: 'speed-user', types: ['wiki'],
    embedding: { query: 'roadmap', org_id: 'another-org', vector },
  });
  assert.equal(providerCalls.length, 2, 'a handle for another workspace is ignored');
});

// ─── (c) retrieveContext ─────────────────────────────────────────────────────

test('notes, memory and modules do not wait for the embedding; wiki, decisions and tasks do and use its vector', async () => {
  let release!: (vector: number[] | null) => void;
  const vector = new Promise<number[] | null>((resolve) => { release = resolve; });
  answer = (read) => (read.table === 'org_members' ? [{ role: 'member' }] : []);
  const pending = retrieveContextWithDiagnostics({
    query: 'roadmap', org_id: 'speed-org', user_id: 'speed-user',
    embedding: { query: 'roadmap', org_id: 'speed-org', vector },
  });
  await pause(30);
  const early = new Set(reads.map((read) => read.table));
  for (const table of ['documents', 'agent_memory', 'org_members', 'module_records']) {
    assert.ok(early.has(table), `${table} was read before the embedding is in`);
  }
  assert.ok(!early.has('wiki_pages') && !early.has('tasks'), 'nothing ranked by vector has started');
  assert.equal(inFlight, 0, 'the early branches finished without waiting');
  release(VECTOR);
  const result = await pending;
  assert.deepEqual(result.results, []);
  const ranked = reads.filter((read) => (read.table === 'wiki_pages' || read.table === 'tasks') && !isTextFallback(read));
  assert.deepEqual(ranked.map((read) => read.table).sort(), ['tasks', 'wiki_pages', 'wiki_pages']);
  assert.equal(reads.filter((read) => read.table === 'wiki_pages' && isTextFallback(read)).length, 1, 'and the wiki text fallback, after them');
  for (const read of ranked) {
    assert.ok(read.params.some((param) => typeof param === 'string' && param.startsWith(VECTOR_PREFIX)), `${read.table} uses the vector`);
  }
  assert.equal(providerCalls.length, 0);
});

test('without a handle retrieveContext asks for the embedding itself, once', async () => {
  await retrieveContextWithDiagnostics({ query: 'roadmap  plan', org_id: 'speed-org', user_id: 'speed-user', types: ['wiki', 'decisions', 'tasks', 'notes'] });
  assert.deepEqual(providerCalls.map((call) => call.input), ['roadmap plan']);
});

function wikiRow(id: string, permitted: boolean, extra: Record<string, unknown> = {}) {
  return {
    id, title: permitted ? `Allowed ${id}` : `Restricted ${MARKER} ${id}`, slug: id, summary: permitted ? null : `${MARKER} summary`,
    content: permitted ? `roadmap ${id}` : `roadmap ${MARKER}`, scope: 'org', confidence: 1, type: 'page',
    space_id: null, origin_space_id: null, origin_message_id: null, created_via: permitted ? 'user' : 'email_knowledge_auto',
    version: 1, updated_at: new Date('2026-01-01T00:00:00Z'), matched_space_id: null, agent_employee_id: null,
    rawScore: 0.5, permitted, ...extra,
  };
}

test('the audience check is read with each wiki and decision row and applied at the merge, with no separate statement', async () => {
  answer = (read) => {
    if (read.table !== 'wiki_pages') return [];
    if (read.params.includes('decision')) {
      return [
        { ...wikiRow('d-denied', false), rawScore: 0.9 },
        { ...wikiRow('d-allowed', true), rawScore: 0.4 },
      ];
    }
    // Five rows fill the limit, so no text fallback runs, as before: the
    // restricted rows are counted where they always were.
    return [wikiRow('w1', true), wikiRow('w2', false), wikiRow('w3', true), wikiRow('w4', false), wikiRow('w5', false)];
  };
  const result = await retrieveContextWithDiagnostics({
    query: 'roadmap', org_id: 'speed-org', user_id: 'speed-user', types: ['wiki', 'decisions'], limit: 5,
    conversation_id: 'shared-room',
  });
  assert.deepEqual(result.results.map((row) => row.source_id).sort(), ['d-allowed', 'w1', 'w3']);
  const wikiReads = reads.filter((read) => read.table === 'wiki_pages');
  assert.equal(wikiReads.length, 2, 'the wiki read and the decision read; no fallback and no separate audience statement');
  for (const read of wikiReads) {
    assert.match(read.sql, /coalesce\(\(/, 'the audience is a column of the row');
    assert.ok(read.params.includes('shared-room'), 'for the conversation asked about');
  }
  assert.ok(!JSON.stringify(result).includes(MARKER), 'no restricted text in the answer');
  assert.ok(logged.every((line) => !line.includes(MARKER)), 'no restricted text in a log line');
});

test('a short wiki answer still runs the text fallback, counting restricted rows as before', async () => {
  answer = (read) => {
    if (read.table !== 'wiki_pages') return [];
    if (isTextFallback(read)) return [wikiRow('f1', true, { rawScore: undefined }), wikiRow('f2', false, { rawScore: undefined })];
    if (read.params.includes('decision')) return [];
    return [wikiRow('w1', true), wikiRow('w2', false)];
  };
  const result = await retrieveContextWithDiagnostics({
    query: 'roadmap', org_id: 'speed-org', user_id: 'speed-user', types: ['wiki', 'decisions'], limit: 5,
  });
  const wikiReads = reads.filter((read) => read.table === 'wiki_pages');
  assert.equal(wikiReads.length, 3, 'two found of five: the text fallback runs for the other three');
  const fallback = wikiReads.find(isTextFallback)!;
  assert.ok(fallback.params.includes(3), 'asks for limit - 2 = 3: the restricted row was counted');
  assert.deepEqual(result.results.map((row) => row.source_id).sort(), ['f1', 'w1']);
  assert.ok(!JSON.stringify(result).includes(MARKER));
});

// ─── (b) boundedReads ────────────────────────────────────────────────────────

test('boundedReads never runs more than its size, keeps order and frees a turn on failure', async () => {
  for (const size of [1, 2]) {
    const run = boundedReads(size);
    let running = 0;
    let most = 0;
    const started: number[] = [];
    const work = Array.from({ length: 12 }, (_, index) => run(async () => {
      started.push(index);
      running += 1;
      most = Math.max(most, running);
      await pause(1 + (index % 3));
      running -= 1;
      if (index === 4) throw new Error('read failed');
      return index;
    }));
    const settled = await Promise.allSettled(work);
    assert.equal(most, size, `size ${size}`);
    assert.deepEqual(started, Array.from({ length: 12 }, (_, index) => index), 'in the order asked');
    assert.equal(settled.filter((one) => one.status === 'rejected').length, 1);
    assert.deepEqual(
      settled.flatMap((one) => (one.status === 'fulfilled' ? [one.value] : [])),
      [0, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11],
    );
    // The failed read gave its turn back: the runner still works.
    assert.equal(await run(async () => 'after'), 'after');
  }
});

// ─── (d) Batched module owner resolution ─────────────────────────────────────

const actor = humanModuleActor({ orgId: 'speed-org', userId: 'speed-user', role: 'member', source: 'rest' });
const context = { org_id: 'speed-org', actor };
const UPDATED = '2026-02-03T04:05:06.000Z';

type FakeRecord = { id: string; installation_id: string; module_id: string; collection_key: string; revision: number; updated_at: string };
type World = {
  records: Record<string, FakeRecord | Error>;
  installations: Record<string, { id: string; slug: string } | Error>;
  references: Record<string, (ids: string[]) => Array<{ id: string; collection_key: string; label: string }> | Error>;
};

function fakeOwner(world: World, batched: boolean) {
  const calls = { getRecord: 0, getRecords: 0, getInstallation: [] as string[], listReferences: [] as string[] };
  const one = (id: string) => {
    const record = world.records[id];
    if (!record) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    if (record instanceof Error) throw record;
    return record;
  };
  const owner = {
    async getRecord(_actor: unknown, id: string) {
      calls.getRecord += 1;
      return one(id) as never;
    },
    ...(batched ? {
      async getRecords(_actor: unknown, ids: readonly string[]) {
        calls.getRecords += 1;
        return ids.map((id) => {
          try {
            return { ok: true as const, record: one(id) as never };
          } catch (error) {
            return { ok: false as const, error };
          }
        });
      },
    } : {}),
    async getInstallation(_actor: unknown, identifier: { moduleId?: string }) {
      calls.getInstallation.push(identifier.moduleId!);
      const installation = world.installations[identifier.moduleId!];
      if (!installation) throw new ModuleError('App not found', 'MODULE_NOT_FOUND', 404);
      if (installation instanceof Error) throw installation;
      return installation as never;
    },
    async listReferences(_actor: unknown, slug: string, collectionKey: string, ids?: string[]) {
      calls.listReferences.push(`${slug}/${collectionKey}:${ids!.join(',')}`);
      const list = world.references[`${slug}/${collectionKey}`];
      if (!list) throw new ModuleError(`Unknown record type: ${collectionKey}`, 'MODULE_VALIDATION_ERROR', 400);
      const value = list(ids!);
      if (value instanceof Error) throw value;
      return value as never;
    },
  };
  return { owner, calls };
}

const refOf = (installation: string, collection: string, id: string) => ({
  schema_version: 'deft.resource_ref.v1' as const,
  provider: { kind: 'module' as const, provider_instance_id: installation },
  resource_type: collection,
  resource_id: id,
});

const record = (id: string, installation: string, module: string, collection: string): FakeRecord => ({
  id, installation_id: installation, module_id: module, collection_key: collection, revision: 3, updated_at: UPDATED,
});

const listing = (labels: Record<string, string>, collection: string) => (ids: string[]) => ids
  .filter((id) => labels[id] !== undefined)
  .map((id) => ({ id, collection_key: collection, label: labels[id]! }));

/** Every case at once: allowed, two groups, every refusal, mismatches. */
function mixedWorld(): { world: World; refs: ReturnType<typeof refOf>[] } {
  const world: World = {
    records: {
      r1: record('r1', 'inst-a', 'mod-a', 'boats'),
      r2: record('r2', 'inst-a', 'mod-a', 'boats'),
      r3: record('r3', 'inst-a', 'mod-a', 'crew'),
      r5: new ModuleError('This app is turned off', 'MODULE_DISABLED', 409),
      r6: new ModuleError('Agent access is not turned on for this app', 'MODULE_ACCESS_DENIED', 403),
      r7: record('r7', 'inst-other', 'mod-a', 'boats'),
      r8: record('r8', 'inst-a', 'mod-a', 'crew'),
      r9: record('r9', 'inst-c', 'mod-c', 'logs'),
      r10: record('r10', 'inst-a', 'mod-a', 'boats'),
      r11: record('r11', 'inst-b', 'mod-b', 'notes'),
      r12: record('r12', 'inst-d', 'mod-d', 'items'),
      r13: new ModuleError('Missing MCP scope: read:modules', 'MODULE_SCOPE_REQUIRED', 403),
    },
    installations: {
      'mod-a': { id: 'inst-a', slug: 'alpha' },
      'mod-b': { id: 'inst-b', slug: 'beta' },
      'mod-c': { id: 'inst-c-moved', slug: 'gamma' },
      'mod-d': new ModuleError('This app is turned off', 'MODULE_DISABLED', 409),
    },
    references: {
      'alpha/boats': listing({ r1: '  First   boat ', r2: 'Second\u0007boat' }, 'boats'),
      'alpha/crew': listing({ r3: 'Crew one', r8: 'Crew two' }, 'crew'),
      'beta/notes': listing({ r11: 'A note' }, 'notes'),
    },
  };
  const refs = [
    refOf('inst-a', 'boats', 'r1'), // allowed
    refOf('inst-a', 'boats', 'r2'), // allowed, same group
    refOf('inst-a', 'crew', 'r3'), // allowed, another record type
    refOf('inst-a', 'boats', 'r4'), // not found
    refOf('inst-a', 'boats', 'r5'), // turned off
    refOf('inst-a', 'boats', 'r6'), // denied
    refOf('inst-a', 'boats', 'r7'), // record in another installation
    refOf('inst-a', 'boats', 'r8'), // record of another type
    refOf('inst-c', 'logs', 'r9'), // installation answers with another id
    refOf('inst-a', 'boats', 'r10'), // not in the references
    refOf('inst-b', 'notes', 'r11'), // allowed, another app
    refOf('inst-d', 'items', 'r12'), // app turned off at the installation read
    refOf('inst-a', 'boats', 'r13'), // scope missing
    refOf('inst-a', 'boats', 'r1'), // a repeat
  ];
  return { world, refs };
}

const shape = (outcome: { ok: true; projection: unknown } | { ok: false; error: unknown }) => {
  if (outcome.ok) return { ok: true, projection: outcome.projection };
  const error = outcome.error as Error & { code?: string; status?: number };
  return { ok: false, name: error.name, code: error.code, status: error.status, message: error.message };
};

async function oneByOne(adapter: InstanceType<typeof ModuleResourceProviderAdapter>, refs: ReturnType<typeof refOf>[]) {
  const outcomes = [];
  for (const ref of refs) {
    try {
      outcomes.push({ ok: true as const, projection: await adapter.resolve({ context, ref }) });
    } catch (error) {
      outcomes.push({ ok: false as const, error });
    }
  }
  return outcomes;
}

test('resolveMany answers exactly what resolve() answers for every ref, reading once per group', async () => {
  const { world, refs } = mixedWorld();
  const single = fakeOwner(world, false);
  const batch = fakeOwner(world, true);
  const before = (await oneByOne(new ModuleResourceProviderAdapter(single.owner as never), refs)).map(shape);
  const batched = (await new ModuleResourceProviderAdapter(batch.owner as never).resolveMany(context, refs)).map(shape);
  assert.deepEqual(batched, before);
  assert.deepEqual(batched.map((one) => (one.ok ? 'ok' : one.code)), [
    'ok', 'ok', 'ok', 'RESOURCE_NOT_FOUND', 'RESOURCE_UNAVAILABLE', 'RESOURCE_ACCESS_DENIED', 'RESOURCE_NOT_FOUND',
    'RESOURCE_NOT_FOUND', 'RESOURCE_NOT_FOUND', 'RESOURCE_NOT_FOUND', 'ok', 'RESOURCE_UNAVAILABLE', 'RESOURCE_ACCESS_DENIED', 'ok',
  ]);
  assert.equal(batch.calls.getRecords, 1, 'the records are read together');
  assert.equal(batch.calls.getRecord, 0);
  assert.deepEqual(batch.calls.getInstallation, ['mod-a', 'mod-c', 'mod-b', 'mod-d'], 'one installation read per module');
  assert.deepEqual(batch.calls.listReferences, ['alpha/boats:r1,r2,r10', 'alpha/crew:r3', 'beta/notes:r11'], 'one reference read per installation and type');
  assert.equal(single.calls.getInstallation.length, 8, 'resolve() reads the installation once per ref that reaches it');
  assert.equal(single.calls.listReferences.length, 6, 'and the references once per ref');
});

test('resolveMany without getRecords asks getRecord for each ref, and still answers the same', async () => {
  const { world, refs } = mixedWorld();
  const batch = fakeOwner(world, false);
  const before = (await oneByOne(new ModuleResourceProviderAdapter(fakeOwner(world, false).owner as never), refs)).map(shape);
  const batched = (await new ModuleResourceProviderAdapter(batch.owner as never).resolveMany(context, refs)).map(shape);
  assert.deepEqual(batched, before);
  assert.equal(batch.calls.getRecord, refs.length);
});

test('provider failures answer as resolve() does: a raw error, a mapped module error, a failed shared read', async () => {
  const cases: Array<[string, World]> = [
    ['a record read that fails', { ...mixedWorld().world, records: { ...mixedWorld().world.records, r2: new Error('connection reset') } }],
    ['a record type the app does not declare', { ...mixedWorld().world, references: { 'beta/notes': listing({ r11: 'A note' }, 'notes') } }],
    ['an unreadable stored file', { ...mixedWorld().world, installations: { ...mixedWorld().world.installations, 'mod-b': new Error('Module manifest digest mismatch for version v1') } }],
    ['a references read that fails', { ...mixedWorld().world, references: { ...mixedWorld().world.references, 'alpha/crew': () => new Error('statement timeout') } }],
  ];
  for (const [label, world] of cases) {
    const { refs } = mixedWorld();
    const before = (await oneByOne(new ModuleResourceProviderAdapter(fakeOwner(world, false).owner as never), refs)).map(shape);
    const batched = (await new ModuleResourceProviderAdapter(fakeOwner(world, true).owner as never).resolveMany(context, refs)).map(shape);
    assert.deepEqual(batched, before, label);
  }
  // A shared records read that fails is what every resolve() would have thrown first.
  const { world, refs } = mixedWorld();
  const failing = fakeOwner(world, true);
  (failing.owner as { getRecords: unknown }).getRecords = async () => { throw new Error('pool exhausted'); };
  const batched = (await new ModuleResourceProviderAdapter(failing.owner as never).resolveMany(context, refs)).map(shape);
  assert.ok(batched.every((one) => !one.ok && one.message === 'pool exhausted'));
  assert.deepEqual(failing.calls.getInstallation, [], 'nothing more is read');
});

test('a context for another workspace is refused for every ref, as resolve() refuses it', async () => {
  const { world, refs } = mixedWorld();
  const otherContext = { org_id: 'another-org', actor };
  const adapter = new ModuleResourceProviderAdapter(fakeOwner(world, true).owner as never);
  const batched = (await adapter.resolveMany(otherContext, refs)).map(shape);
  const before = [];
  for (const ref of refs) {
    try {
      before.push(shape({ ok: true, projection: await adapter.resolve({ context: otherContext, ref }) }));
    } catch (error) {
      before.push(shape({ ok: false, error }));
    }
  }
  assert.deepEqual(batched, before);
  assert.ok(batched.every((one) => !one.ok && one.code === 'RESOURCE_CONTEXT_INVALID'));
});

/** The search's loop before: resourceAuthorizationService.resolve per candidate, in order. */
async function searchLoopBefore(refs: unknown[]) {
  const items: Array<{ index: number; label: string }> = [];
  for (const [index, ref] of refs.entries()) {
    try {
      const projection = await resourceAuthorizationService.resolve(context, ref);
      items.push({ index, label: projection.label });
    } catch (error) {
      if (!isResourceAuthorizationError(error) || error.code === 'RESOURCE_PROVIDER_FAILURE') return { threw: (error as Error).message, code: (error as { code?: string }).code };
    }
  }
  return { items };
}

async function searchLoopNow(refs: unknown[]) {
  const outcomes = await resolveCandidates(context, refs);
  const items: Array<{ index: number; label: string }> = [];
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.ok) {
      items.push({ index, label: outcome.projection.label });
      continue;
    }
    const error = outcome.error;
    if (!isResourceAuthorizationError(error) || error.code === 'RESOURCE_PROVIDER_FAILURE') return { threw: (error as Error).message, code: (error as { code?: string }).code };
  }
  return { items };
}

test('resolveCandidates gives the search exactly the items and failures of the one-by-one service', async () => {
  const adapter = moduleResourceProviderAdapter as unknown as { owner: unknown };
  const realOwner = adapter.owner;
  try {
    const worlds: Array<[string, World, unknown[]]> = [
      ['mixed', mixedWorld().world, mixedWorld().refs],
      ['a provider failure midway', { ...mixedWorld().world, records: { ...mixedWorld().world.records, r6: new Error('connection reset') } }, mixedWorld().refs],
      ['an invalid ref among them', mixedWorld().world, [mixedWorld().refs[0], { ...refOf('inst-a', 'Boats!', 'r1') }, mixedWorld().refs[2]]],
      ['labels made safe', {
        ...mixedWorld().world,
        references: { ...mixedWorld().world.references, 'alpha/boats': listing({ r1: '   ', r2: 'x'.repeat(250) }, 'boats') },
      }, mixedWorld().refs.slice(0, 2)],
      ['a projection that fails its own check', {
        ...mixedWorld().world,
        records: { ...mixedWorld().world.records, r2: { ...record('r2', 'inst-a', 'mod-a', 'boats'), updated_at: 'yesterday' } },
      }, mixedWorld().refs],
      ['none', mixedWorld().world, []],
    ];
    for (const [label, world, refs] of worlds) {
      adapter.owner = fakeOwner(world, false).owner;
      const before = await searchLoopBefore(refs);
      adapter.owner = fakeOwner(world, true).owner;
      const batched = await searchLoopNow(refs);
      assert.deepEqual(batched, before, label);
    }
  } finally {
    adapter.owner = realOwner;
  }
});
