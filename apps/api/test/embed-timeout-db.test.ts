/**
 * An embedding request has a time limit: short when a person waits for a
 * search (which then ranks by text only), longer in background jobs (which
 * fail and are retried). The connection is closed when it fires. The provider
 * here is a local server that never finishes its answer.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/embed-timeout-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { orgMembers, orgs, users, wikiPages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { embed, embedQuiet, EMBED_BACKGROUND_TIMEOUT_MS, EMBED_WAITING_TIMEOUT_MS } from '../src/lib/embed.js';
import { retrieveContext } from '../src/lib/retrieve-context.js';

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

test('a search falls back to text ranking when the provider never answers', { timeout: 20_000 }, async () => {
  mode = 'silent';
  requests = 0;
  const started = performance.now();
  const found = await retrieveContext({ query: 'quasar rota', org_id: orgId, user_id: userId, types: ['wiki'] });
  const took = performance.now() - started;
  assert.equal(requests, 1);
  assert.ok(took >= 4_500 && took < 8_000, `took ${Math.round(took)} ms`);
  assert.ok(JSON.stringify(found).includes('Quasar handbook'));
  await connectionsClosed();
});

test('an answer in time is used', async () => {
  mode = 'answer';
  assert.equal((await embedQuiet('quasar', orgId))?.length, 1536);
  assert.equal((await embed('quasar', orgId))?.length, 1536);
});
