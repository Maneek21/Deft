/**
 * An embedding request has a time limit: short when a person waits for a
 * search (which then ranks by text only), longer in background jobs (which
 * fail and are retried). The connection is closed when it fires. The provider
 * here is a local server that never finishes its answer.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/embed-timeout-db.test.ts
 */
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { jobQueue, orgMembers, orgs, projects, tasks, users, wikiPages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { encrypt } from '../src/lib/encryption.js';
import { embed, embedQuiet, EMBED_BACKGROUND_TIMEOUT_MS, EMBED_WAITING_TIMEOUT_MS } from '../src/lib/embed.js';
import { dequeueJob, enqueue, QUEUE_NAMES } from '../src/lib/queues.js';
import { retrieveContext } from '../src/lib/retrieve-context.js';
import { handleEmbedContent } from '../src/workers/handlers/embed-content.js';
import { _processDequeuedJobForTest } from '../src/workers/index.js';

const orgId = crypto.randomUUID();
const userId = crypto.randomUUID();
let server: Server;
let requests = 0;
let mode: 'silent' | 'half' | 'half-error' | 'answer' = 'silent';
const oldHosted = process.env.DEFT_HOSTED;

/** Connections that carried a request and are still open. */
const carrying = new Set<Socket>();

async function connectionsClosed(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (carrying.size === 0) return;
    await delay(10);
  }
  assert.fail('the connection of the request is still open');
}

/** While `run` runs, the background time limit passes a hundred times faster; every other timer keeps its time. */
async function withFastBackgroundLimit<T>(run: () => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  const faster = mock.method(globalThis, 'setTimeout', ((work: () => void, ms?: number, ...rest: unknown[]) =>
    real(work, ms === EMBED_BACKGROUND_TIMEOUT_MS ? ms / 100 : ms, ...rest)) as typeof setTimeout);
  try {
    return await run();
  } finally {
    faster.mock.restore();
  }
}

async function sourceId(source: 'wiki_page' | 'task'): Promise<string> {
  if (source === 'wiki_page') return (await db.select({ id: wikiPages.id }).from(wikiPages).where(eq(wikiPages.org_id, orgId)).limit(1))[0]!.id;
  const [project] = await db.insert(projects).values({ org_id: orgId, name: 'Quasar', prefix: 'QSR', created_by: userId } as never).returning({ id: projects.id });
  const [task] = await db.insert(tasks).values({ org_id: orgId, project_id: project!.id, number: 1, title: 'Quasar rota', created_by: userId } as never).returning({ id: tasks.id });
  return task!.id;
}

before(async () => {
  delete process.env.DEFT_HOSTED;
  server = createServer((req, res) => {
    requests += 1;
    const { socket } = req;
    carrying.add(socket);
    socket.once('close', () => carrying.delete(socket));
    if (mode === 'silent') return;
    res.writeHead(mode === 'half-error' ? 500 : 200, { 'content-type': 'application/json' });
    if (mode === 'answer') res.end(JSON.stringify({ data: [{ embedding: Array(1536).fill(0.1) }] }));
    else res.write('{"data":[');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await db.insert(users).values({ id: userId, name: 'Embed Reader', email: `${userId}@embed.test` });
  await db.insert(orgs).values({ id: orgId, name: 'Embed', slug: `embed-${orgId}`,
    ai_config: { embed: { provider: 'openai', base_url: `http://127.0.0.1:${port}/v1` } } } as never);
  await db.insert(orgMembers).values({ org_id: orgId, user_id: userId, role: 'member' } as never);
  await db.insert(wikiPages).values({ org_id: orgId, title: 'Quasar handbook', slug: `quasar-${orgId}`,
    type: 'concept', scope: 'org', summary: 'How the quasar rota works', content: 'The quasar rota changes on Mondays.' } as never);
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await db.delete(jobQueue).where(eq(jobQueue.org_id, orgId));
  await db.delete(tasks).where(eq(tasks.org_id, orgId));
  await db.delete(projects).where(eq(projects.org_id, orgId));
  await db.delete(wikiPages).where(eq(wikiPages.org_id, orgId));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(orgs).where(eq(orgs.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
  if (oldHosted !== undefined) process.env.DEFT_HOSTED = oldHosted;
  await closeDb();
});

test('a person waits at most about five seconds, a background job longer', () => {
  assert.equal(EMBED_WAITING_TIMEOUT_MS, 5_000);
  assert.ok(EMBED_BACKGROUND_TIMEOUT_MS > EMBED_WAITING_TIMEOUT_MS);
  assert.ok(EMBED_BACKGROUND_TIMEOUT_MS < 120_000, 'shorter than the job timeout, so the job is retried');
});

for (const stalled of ['silent', 'half', 'half-error'] as const) {
  test(`a request that stalls (${stalled}) fails at its limit and closes its connection`, { timeout: 20_000 }, async () => {
    mode = stalled;
    const started = performance.now();
    requests = 0;
    await assert.rejects(embed('quasar', orgId, { timeoutMs: 300 }), /timed out after 300 ms/);
    assert.ok(performance.now() - started < 2_000);
    assert.equal(requests, 1);
    await connectionsClosed();
  });
}

test('a search falls back to text ranking after about five seconds when the provider never answers', { timeout: 20_000 }, async () => {
  const [stored] = await db.select({ ai_config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId));
  await db.update(orgs).set({ ai_config: { api_keys: { openai: encrypt('embed-test-key') } } } as never).where(eq(orgs.id, orgId));
  const asked: string[] = [];
  const silent = mock.method(globalThis, 'fetch', ((url: string, init: RequestInit) => {
    asked.push(url);
    return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  }) as typeof fetch);
  try {
    const started = performance.now();
    const found = await retrieveContext({ query: 'quasar rota', org_id: orgId, user_id: userId, types: ['wiki'] });
    const took = performance.now() - started;
    assert.deepEqual(asked, ['https://api.openai.com/v1/embeddings']);
    assert.ok(took >= 4_500 && took < 8_000, `took ${Math.round(took)} ms`);
    assert.ok(JSON.stringify(found).includes('Quasar handbook'));
  } finally {
    silent.mock.restore();
    await db.update(orgs).set({ ai_config: stored!.ai_config } as never).where(eq(orgs.id, orgId));
  }
});

test('a search gives a server of your own the longer time, then falls back too', { timeout: 20_000 }, async () => {
  mode = 'silent';
  requests = 0;
  const started = performance.now();
  const found = await withFastBackgroundLimit(() => retrieveContext({ query: 'quasar rota', org_id: orgId, user_id: userId, types: ['wiki'] }));
  assert.equal(requests, 1);
  assert.ok(performance.now() - started < 4_000, 'the longer limit, made fast here, and not the five seconds');
  assert.ok(JSON.stringify(found).includes('Quasar handbook'));
  await connectionsClosed();
});

test('a caller that gives up stops the request at once, with its own reason', { timeout: 20_000 }, async () => {
  mode = 'silent';
  requests = 0;
  const caller = new AbortController();
  const asked = embed('quasar', orgId, { timeoutMs: 10_000, signal: caller.signal });
  const outcome = assert.rejects(asked, /the job lost its lease/);
  for (let i = 0; i < 200 && requests === 0; i += 1) await delay(10);
  const started = performance.now();
  caller.abort(new Error('the job lost its lease'));
  await outcome;
  assert.ok(performance.now() - started < 1_000);
  await connectionsClosed();
  // The time limit still holds beside a caller's signal, and says what it was.
  await assert.rejects(embed('quasar', orgId, { timeoutMs: 200, signal: new AbortController().signal }), /timed out after 200 ms/);
});

for (const source of ['wiki_page', 'task'] as const) {
  test(`an embed-content job that is cancelled stops its request (${source})`, { timeout: 20_000 }, async () => {
    mode = 'silent';
    requests = 0;
    const id = await sourceId(source);
    const job = new AbortController();
    const outcome = assert.rejects(handleEmbedContent({ id: 'j', name: 'embed-content', attempts: 1, signal: job.signal,
      data: { source_type: source, source_id: id } }), /cancelled/);
    for (let i = 0; i < 200 && requests === 0; i += 1) await delay(10);
    assert.equal(requests, 1);
    const started = performance.now();
    job.abort(new Error('cancelled'));
    await outcome;
    assert.ok(performance.now() - started < 1_000);
    await connectionsClosed();
  });
}

test('an embed-content job whose request times out is retried, not failed for good', { timeout: 20_000 }, async () => {
  mode = 'silent';
  const id = await sourceId('wiki_page');
  await enqueue(QUEUE_NAMES.AGENT_JOBS, 'embed-content', { source_type: 'wiki_page', source_id: id }, { orgId });
  const claimed = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId, jobName: 'embed-content' });
  assert.ok(claimed);
  await withFastBackgroundLimit(() => _processDequeuedJobForTest(QUEUE_NAMES.AGENT_JOBS, claimed));
  const { rows } = await db.execute(sql`SELECT status, attempts, error, run_at > now() AS later FROM job_queue WHERE id = ${claimed.id}`);
  assert.deepEqual(rows[0], { status: 'pending', attempts: 1, error: `Embedding openai timed out after ${EMBED_BACKGROUND_TIMEOUT_MS} ms`, later: true });
  await connectionsClosed();

  // The next attempt succeeds.
  mode = 'answer';
  await db.execute(sql`UPDATE job_queue SET run_at = now() WHERE id = ${claimed.id}`);
  const again = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId, jobName: 'embed-content' });
  assert.equal(again?.id, claimed.id);
  await _processDequeuedJobForTest(QUEUE_NAMES.AGENT_JOBS, again);
  const [done] = await db.select({ status: jobQueue.status }).from(jobQueue).where(eq(jobQueue.id, claimed.id));
  assert.equal(done?.status, 'completed');
});

test('an answer in time is used', async () => {
  mode = 'answer';
  assert.equal((await embedQuiet('quasar', orgId))?.length, 1536);
  assert.equal((await embed('quasar', orgId))?.length, 1536);
});
