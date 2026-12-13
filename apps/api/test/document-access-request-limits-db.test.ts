// Asking for access to a document (POST /api/documents/:id/access-requests):
// each person may ask only so many times a minute, counted before anything
// about the document is read, and a 202 never comes back faster for a
// document that doesn't exist than for one that does.
process.env.DEFT_ACCESS_REQUEST_RATE_LIMIT_PER_MINUTE = '4';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture | undefined;
let minimumMs = 0;

before(async () => {
  if (!url) return;
  // Imported here, after the limit is set: it is read once, when the module loads.
  const routes = await import('../src/routes/document-access-requests.js') as Record<string, any>;
  minimumMs = routes.ACCESS_REQUEST_ANSWER_MS ?? 0;
  fx = await setupDrivesFixture('access-request-limits', {
    routes: [{ path: '/api/documents/:id/access-requests', app: routes.documentAccessRequestRoutes }],
  });
});

after(async () => {
  try {
    await fx?.teardown();
  } finally {
    await closeDb();
  }
});

async function ask(userId: string, document: string) {
  const started = performance.now();
  const response = await fx!.request(userId, 'POST', `/api/documents/${document}/access-requests`, { role: 'view' });
  return { status: response.status, body: await response.json() as Record<string, any>, ms: performance.now() - started };
}
async function realDocument() {
  const drive = await fx!.insertDrive({ kind: 'private', name: 'Harbour drive' });
  return fx!.insertDocument({ driveId: drive, title: 'Harbour plan' });
}

test('after four tries in a minute the next is refused, whether the document exists or not; someone else can still ask', async (t) => {
  if (!fx) return t.skip(SKIP);
  const document = await realDocument();
  const [triesReal, triesMissing, other] = [await fx.addPerson(), await fx.addPerson(), await fx.addPerson()];
  const refusals: unknown[] = [];
  for (const [person, target] of [[triesReal, () => document], [triesMissing, () => randomUUID()]] as const) {
    for (let i = 1; i <= 4; i++) assert.equal((await ask(person, target())).status, 202, `try ${i}`);
    const refused = await ask(person, target());
    assert.equal(refused.status, 429);
    refusals.push(refused.body);
  }
  assert.deepEqual(refusals[0], refusals[1]);
  assert.deepEqual(refusals[0], { error: 'You have asked for access too many times. Try again in a minute.', code: 'RATE_LIMITED' });
  assert.equal((await ask(other, document)).status, 202);
});

test('the limit counts only asking: the reviewers\' list is not refused', async (t) => {
  if (!fx) return t.skip(SKIP);
  const document = await realDocument();
  const person = await fx.addPerson();
  for (let i = 0; i < 6; i++) {
    const response = await fx.request(person, 'GET', `/api/documents/${document}/access-requests`);
    assert.equal(response.status, 404);
  }
});

test('a 202 takes the same least time for a missing document as for a real one', async (t) => {
  if (!fx) return t.skip(SKIP);
  assert.ok(minimumMs >= 200, 'the route states its least answer time');
  const document = await realDocument();
  for (const target of [document, randomUUID()]) {
    const answer = await ask(await fx.addPerson(), target);
    assert.equal(answer.status, 202);
    // Timers may fire a millisecond or two early.
    assert.ok(answer.ms >= minimumMs - 5, `${target === document ? 'real' : 'missing'}: ${Math.round(answer.ms)} ms`);
  }
});
