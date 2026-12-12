/**
 * Edges of "a look at the seats confirms the limit first", written from its
 * specification: what counts as not confirmed since the start, sharing a fetch
 * with the start and with an invite, refused statements, and who may cause a
 * fetch. Own workspace and own cell; no request leaves this machine.
 *
 * Run: pnpm --filter @deft/api test test/seat-limit-edges-db.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPrivateKey, sign } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import { eq, inArray, sql } from 'drizzle-orm';
import { invites, orgMembers, orgs, spaceMembers, users } from '@deft/db/schema';
import { seatStatements } from '@deft/db/seat-statements';
import { ensureTwoStepTables } from './fixtures/two-step-tables.js';
import { db } from '../src/lib/db.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import {
  _resetSeatProcessStateForTest,
  countSeatsInUse,
  getSeatStatus,
  refreshSeatStatement,
  seatFetchDeps,
} from '../src/lib/seat-limit.js';

const s = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const CELL = `cell-edges-${s}`;
const orgId = crypto.randomUUID();
const ownerId = crypto.randomUUID();
const createdUserIds = new Set<string>([ownerId]);

// Published test key from the deft-seat-v1 vectors; never trusted outside tests.
const vectors = JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures/seat-statement-v1.json'), 'utf8')) as {
  keys: { signing: { private_key: string; public_key: string } };
};
const signingKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(vectors.keys.signing.private_key, 'base64url')]),
  format: 'der',
  type: 'pkcs8',
});

let version = 1;
let statementSeats = 1000;
let fetchCalls = 0;
let nowMs = Date.now();
/** What the control plane answers; null is the normal signed statement. */
let controlPlane: (() => Response | Promise<Response>) | null = null;

function statementToken(cell = CELL): string {
  const issued = Math.floor(nowMs / 1000) - 10;
  const payload = `{"cell_id":"${cell}","seats":${statementSeats},"version":${version},"issued_at":${issued},"expires_at":${issued + 3600}}`;
  const input = `deft-seat-v1.${Buffer.from(payload, 'ascii').toString('base64url')}`;
  return `${input}.${sign(null, Buffer.from(input, 'ascii'), signingKey).toString('base64url')}`;
}
const answer = (token: string, status = 200) => new Response(JSON.stringify({ statement: token }), { status });
const unreachable = () => Promise.reject(new Error('control plane unreachable'));

const realFetch = seatFetchDeps.fetch;
const realNow = seatFetchDeps.now;
const savedEnv = { ...process.env };

function hostedEnv() {
  process.env.DEFT_HOSTED = 'true';
  process.env.DEFT_CELL_ID = CELL;
  process.env.DEFT_SEAT_PUBLIC_KEYS = vectors.keys.signing.public_key;
  process.env.DEFT_SEAT_STATEMENT_URL = 'https://control.test.invalid/v1/seat-statement';
  process.env.DEFT_SEAT_FETCH_TOKEN = 'test-fetch-token';
}

/** A statement accepted and stored, after which the process restarts. */
async function restartedWithStored(seats = 1000) {
  statementSeats = seats;
  version += 1;
  assert.equal((await refreshSeatStatement()).ok, true, 'the statement to store is accepted');
  _resetSeatProcessStateForTest();
  fetchCalls = 0;
}
const storedRow = async () => (await db.select().from(seatStatements).where(eq(seatStatements.cell_id, CELL)))[0];

const app = new Hono();
let actingUserId = ownerId;
app.use('*', async (c, next) => {
  c.set('user' as never, { id: actingUserId, email: `acting-${s}@test.local`, org_id: orgId } as never);
  await next();
});

async function invite(name: string) {
  const res = await app.request('/api/members/invite', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${name}-${s}@test.local`, role: 'member' }),
  });
  const body = await res.json() as Record<string, unknown>;
  if (typeof body.user_id === 'string') createdUserIds.add(body.user_id);
  return { status: res.status, code: body.code };
}

async function addMember(role: 'member' | 'guest') {
  const id = crypto.randomUUID();
  createdUserIds.add(id);
  await db.insert(users).values({ id, email: `m-${id}@test.local`, name: 'Made-up person', kind: 'human' });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role, is_active: true });
  return id;
}

before(async () => {
  const exists = await db.execute(sql`SELECT to_regclass('public.seat_statements') IS NOT NULL AS present`);
  if (!(exists.rows[0] as { present: boolean }).present && process.env.CI !== 'true') {
    await db.execute(sql.raw(readFileSync(resolve(import.meta.dirname, '../../../packages/db/upgrades/0.3.0-preview.144-seat-statements.sql'), 'utf8')));
  }
  await ensureTwoStepTables((process.env.DEFT_TEST_DATABASE_URL ?? process.env.DATABASE_URL)!);
  await db.insert(orgs).values({ id: orgId, name: `Edge seats ${s}`, slug: `edge-seats-${s}` });
  await db.insert(users).values({ id: ownerId, email: `owner-${s}@test.local`, name: 'Made-up owner' });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: ownerId, role: 'owner' });
  const { memberRoutes } = await import('../src/routes/members.js');
  app.route('/api/members', memberRoutes);
  seatFetchDeps.now = () => nowMs;
  seatFetchDeps.fetch = async () => {
    fetchCalls += 1;
    return controlPlane ? controlPlane() : answer(statementToken());
  };
});

beforeEach(() => {
  hostedEnv();
  _resetSeatProcessStateForTest();
  actingUserId = ownerId;
  controlPlane = null;
  statementSeats = 1000;
  nowMs = Date.now();
  fetchCalls = 0;
});

after(async () => {
  seatFetchDeps.fetch = realFetch;
  seatFetchDeps.now = realNow;
  process.env = savedEnv;
  const ids = [...createdUserIds];
  await db.delete(seatStatements).where(eq(seatStatements.cell_id, CELL));
  await db.delete(invites).where(eq(invites.org_id, orgId));
  await db.delete(spaceMembers).where(inArray(spaceMembers.user_id, ids));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(users).where(inArray(users.id, ids));
  await db.delete(orgs).where(eq(orgs.id, orgId));
});

test('back after a long stop: a stored statement that expired meanwhile is confirmed on the first look', async () => {
  await restartedWithStored();
  nowMs += 2 * 3600 * 1000; // past the stored statement's expiry; nothing fetched since the start
  const status = await getSeatStatus(orgId);
  assert.deepEqual([status.growth_frozen, status.frozen_reason, status.seat_limit, fetchCalls], [false, null, 1000, 1]);
});

test('back with another signing key: a stored statement that no longer verifies is replaced on the first look', async () => {
  await restartedWithStored();
  await db.update(seatStatements).set({ token: 'deft-seat-v1.signed-by-a-retired-key.x' }).where(eq(seatStatements.cell_id, CELL));
  const status = await getSeatStatus(orgId);
  assert.deepEqual([status.growth_frozen, status.frozen_reason, status.seat_limit, fetchCalls], [false, null, 1000, 1]);
});

test('a look during the fetch at start waits for that one and starts no other', async () => {
  for (const reachable of [true, false]) {
    _resetSeatProcessStateForTest();
    fetchCalls = 0;
    version += 1;
    let release: () => void = () => {};
    const held = new Promise<void>((done) => { release = done; });
    controlPlane = async () => { await held; return reachable ? answer(statementToken()) : unreachable(); };
    const start = refreshSeatStatement();
    let answered = 0;
    const looks = [1, 2, 3].map(() => getSeatStatus(orgId).then((status) => { answered += 1; return status; }));
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(answered, 0, 'no look answers before the fetch is done');
    release();
    assert.equal((await start).ok, reachable);
    for (const status of await Promise.all(looks)) {
      assert.deepEqual([status.growth_frozen, status.frozen_reason], reachable ? [false, null] : [true, 'not_fetched_since_start']);
    }
    assert.equal(fetchCalls, 1);
  }
});

test('a statement that is refused, or no statement, leaves growth frozen and the stored one as it was', async () => {
  await restartedWithStored(700);
  const before = await storedRow();
  const answers: Array<[string, () => Response | Promise<Response>]> = [
    ['another cell', () => answer(statementToken(`${CELL}-other`))],
    ['an older version', () => { version -= 1; try { return answer(statementToken()); } finally { version += 1; } }],
    ['an error page', () => answer(statementToken(), 503)],
    ['not JSON', () => new Response('<html>sign in</html>')],
    ['far too much', () => new Response('x'.repeat(64 * 1024))],
  ];
  for (const [label, respond] of answers) {
    _resetSeatProcessStateForTest();
    fetchCalls = 0;
    controlPlane = respond;
    for (let look = 0; look < 2; look += 1) {
      const status = await getSeatStatus(orgId);
      assert.deepEqual([status.growth_frozen, status.frozen_reason, status.seat_limit], [true, 'not_fetched_since_start', 700], label);
    }
    assert.equal(fetchCalls, 1, `${label}: not asked again at once`);
    assert.deepEqual(await storedRow(), before, label);
  }
});

test('an invite gets its own try after a look that failed, and works when that one succeeds', async () => {
  controlPlane = unreachable;
  assert.equal((await getSeatStatus(orgId)).growth_frozen, true);
  controlPlane = null;
  version += 1;
  nowMs += 1_000;
  assert.equal((await invite('right-after-a-look')).status, 201);
  assert.equal(fetchCalls, 2);
});

test('looks and invites that keep failing stay spaced: one try each, then nobody asks until the time is up', async () => {
  controlPlane = unreachable;
  assert.equal((await getSeatStatus(orgId)).growth_frozen, true);
  nowMs += 1_000;
  assert.deepEqual(await invite('first'), { status: 409, code: 'SEAT_GROWTH_FROZEN' });
  assert.equal(fetchCalls, 2, 'the invite asked for itself');
  nowMs += 1_000;
  assert.deepEqual(await invite('second'), { status: 409, code: 'SEAT_GROWTH_FROZEN' });
  assert.equal((await getSeatStatus(orgId)).growth_frozen, true);
  assert.equal(fetchCalls, 2, 'another invite, or a look, right after does not');
  nowMs += 8_500; // past the spacing for the look, not yet for the invite
  assert.equal((await getSeatStatus(orgId)).growth_frozen, true);
  assert.equal(fetchCalls, 2, 'a look also waits for the last invite');
  controlPlane = null;
  version += 1;
  nowMs += 1_000;
  assert.equal((await getSeatStatus(orgId)).growth_frozen, false);
  assert.equal(fetchCalls, 3);
});

test('confirming on a look gives no seat away: a full workspace stays full', async () => {
  const inUse = await countSeatsInUse(db, orgId);
  statementSeats = inUse;
  version += 1;
  const status = await getSeatStatus(orgId);
  assert.deepEqual([status.growth_frozen, status.seat_limit, status.seats_in_use], [false, inUse, inUse]);
  assert.deepEqual(await invite('one-too-many'), { status: 409, code: 'SEAT_LIMIT_REACHED' });
  assert.equal(await countSeatsInUse(db, orgId), inUse);
});

test('someone who may not see the seats cannot cause a fetch', async () => {
  for (const role of ['member', 'guest'] as const) {
    actingUserId = await addMember(role);
    assert.equal((await app.request('/api/members/seats')).status, 403, role);
  }
  assert.equal(fetchCalls, 0);
});

test('no fetch on a look when hosted mode is off with its settings left behind, or on a paused start', async () => {
  await restartedWithStored();
  delete process.env.DEFT_HOSTED;
  const self = await getSeatStatus(orgId);
  assert.deepEqual([self.hosted, self.seat_limit, self.growth_frozen, self.frozen_reason], [false, null, false, null]);
  hostedEnv();
  _setPausedStartForTest(true);
  try {
    assert.equal((await getSeatStatus(orgId)).growth_frozen, true);
    nowMs += 2 * 3600 * 1000; // the stored statement has expired too
    assert.equal((await getSeatStatus(orgId)).growth_frozen, true);
  } finally {
    _setPausedStartForTest(false);
  }
  assert.equal(fetchCalls, 0);
});
