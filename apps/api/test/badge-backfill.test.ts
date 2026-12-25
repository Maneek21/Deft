/**
 * How often a read of the Inbox badge's number runs the back-fill
 * (ensureAttentionBackfillForBadge, lib/attention.ts).
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { _forgetBadgeBackfillsForTest, BADGE_BACKFILL_MS, ensureAttentionBackfillForBadge } from '../src/lib/attention.js';

const viewer = { orgId: 'org', userId: 'person', role: 'member' };
let runs: Array<typeof viewer>;
const backfill = async (params: typeof viewer) => { runs.push(params); };
beforeEach(() => { runs = []; _forgetBadgeBackfillsForTest(); });

test('once a minute for each person in each workspace', async () => {
  for (const now of [1_000, 1_001, 1_000 + BADGE_BACKFILL_MS - 1]) await ensureAttentionBackfillForBadge(viewer, backfill, now);
  assert.equal(runs.length, 1);
  await ensureAttentionBackfillForBadge({ ...viewer, userId: 'other' }, backfill, 1_002);
  await ensureAttentionBackfillForBadge({ ...viewer, orgId: 'other' }, backfill, 1_002);
  assert.equal(runs.length, 3);
  await ensureAttentionBackfillForBadge(viewer, backfill, 1_000 + BADGE_BACKFILL_MS);
  assert.equal(runs.length, 4);
});

test('a changed role runs it at once, and so does changing back', async () => {
  for (const role of ['member', 'admin', 'admin', 'member']) await ensureAttentionBackfillForBadge({ ...viewer, role }, backfill, 1_000);
  assert.deepEqual(runs.map((run) => run.role), ['member', 'admin', 'member']);
});

test('reads at the same moment wait for one run', async () => {
  let finish!: () => void;
  const slow = (params: typeof viewer) => { runs.push(params); return new Promise<void>((resolve) => { finish = resolve; }); };
  let done = 0;
  const reads = [1_000, 1_000, 1_000 + 2 * BADGE_BACKFILL_MS].map((now) => ensureAttentionBackfillForBadge(viewer, slow, now).then(() => { done += 1; }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([runs.length, done], [1, 0]);
  finish();
  await Promise.all(reads);
  assert.equal(done, 3);
});

test('a failed run fails its reads and is not remembered', async () => {
  const failing = async () => { throw new Error('no database'); };
  const results = await Promise.allSettled([1, 2].map(() => ensureAttentionBackfillForBadge(viewer, failing, 1_000)));
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected']);
  await ensureAttentionBackfillForBadge(viewer, backfill, 1_001);
  assert.equal(runs.length, 1);
});

test('the store has a largest size and lets the oldest go', async () => {
  for (let i = 0; i < 5_010; i += 1) await ensureAttentionBackfillForBadge({ ...viewer, userId: `p${i}` }, backfill, 1_000);
  runs = [];
  await ensureAttentionBackfillForBadge({ ...viewer, userId: 'p5009' }, backfill, 1_001);
  assert.equal(runs.length, 0);
  await ensureAttentionBackfillForBadge({ ...viewer, userId: 'p0' }, backfill, 1_001);
  assert.equal(runs.length, 1);
  assert.equal(_forgetBadgeBackfillsForTest(), 5_000);
});
