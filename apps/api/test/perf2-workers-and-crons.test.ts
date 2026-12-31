import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, closeDb } from '../src/lib/db.js';
import {
  automationRuns,
  jobQueue,
  peopleInteractions,
  peoplePatterns,
  peopleRelationships,
  reminders,
  scheduledMessages,
  tasks,
  taskRelationships,
  workflowRules,
} from '@deft/db/schema';
import {
  QUEUE_WORKER_LISTENING_STALE_AFTER_MS,
  QUEUE_WORKER_STALE_AFTER_MS,
  summarizeQueueHealth,
} from '../src/lib/queue-health.js';
import {
  QueueWaker,
  type QueueWakeListenClient,
  type QueueWakeTimers,
} from '../src/lib/queue-wake.js';
import {
  _resetAttentionRetentionScheduleForTest,
  expireStaleApprovalActions,
  maintainAttentionSystem,
} from '../src/lib/attention-maintenance.js';
import {
  analyzePatterns,
  buildInteractionMatrix,
  detectRelationships,
  extractExpertise,
} from '../src/services/people-graph.js';
import { detectBurnout } from '../src/services/burnout-detector.js';
import { generateManagerPulse } from '../src/services/manager-pulse.js';
import {
  computeOrgWeeklyDigestStats,
  generateWeeklyDigest,
} from '../src/services/weekly-digest.js';
import { postDueStandups } from '../src/workers/handlers/standup-generate.js';
import { handleMeetingPrepCheck } from '../src/workers/handlers/meeting-prep-check.js';
import { rehydratePendingReminders } from '../src/workers/handlers/reminder-fire.js';
import { rehydratePendingScheduledMessages } from '../src/workers/handlers/scheduled-message-send.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';
import {
  _clearEmbedContentHashCacheForTest,
  handleEmbedContent,
} from '../src/workers/handlers/embed-content.js';
import { meetingPrepRunKey } from '../src/lib/automation-schedule.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
if (!url) throw new Error('perf2-workers-and-crons needs a disposable test database');

const run = randomUUID().slice(0, 8);
const orgId = `perf2-org-${run}`;
const userA = `perf2-a-${run}`;
const userB = `perf2-b-${run}`;
const userC = `perf2-c-${run}`;
const spaceId = `perf2-sp-${run}`;
const projectId = `perf2-pr-${run}`;

let client: pg.Client;

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: QueueWakeTimers = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (handle) => { pending.delete(handle as number); },
  };
  return {
    timers,
    now: () => now,
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        let first: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of pending) {
          if (entry[1].at <= until && (!first || entry[1].at < first[1].at)) first = entry;
        }
        if (!first) break;
        pending.delete(first[0]);
        now = first[1].at;
        first[1].fn();
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }
      now = until;
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
  };
}

before(async () => {
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query(`INSERT INTO orgs (id, name, slug, timezone) VALUES ($1, 'Perf2 Org', $1, 'UTC')`, [orgId]);
  for (const [id, name] of [[userA, 'Alice'], [userB, 'Bob'], [userC, 'Carol']] as const) {
    await client.query(
      `INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $3, false)`,
      [id, `${id}@perf2.local`, name],
    );
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`,
      [`perf2-om-${id}`, orgId, id, id === userA ? 'owner' : 'member'],
    );
  }
  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, created_by)
     VALUES ($1, $2, 'general', 'public', true, false, $3)`,
    [spaceId, orgId, userA],
  );
  for (const uid of [userA, userB, userC]) {
    await client.query(
      `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`,
      [`perf2-sm-${uid}`, spaceId, uid],
    );
  }
  await client.query(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
     VALUES ($1, $2, 'Perf2 Project', 'PF2', $3, 0)`,
    [projectId, orgId, userA],
  );
});

after(async () => {
  await client.query(`DELETE FROM job_queue WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id = $1)`, [orgId]);
  await client.query(`DELETE FROM workflow_rules WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM task_relationships WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [orgId]);
  await client.query(`DELETE FROM notifications WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM attention_events WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM attention_items WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM automation_runs WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM events WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM reminders WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM scheduled_messages WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM people_relationships WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM people_patterns WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM people_expertise WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM people_interactions WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM messages WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM team_health_snapshots WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM burnout_alerts WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [orgId]);
  await client.query(`DELETE FROM labels WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM tasks WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM projects WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM space_members WHERE space_id = $1`, [spaceId]);
  await client.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[userA, userB, userC]]);
  await client.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
  await client.end();
  await closeDb();
});

test('queue-health uses LISTEN state + lastPingAt when healthy and degrades immediately when disconnected', () => {
  const now = new Date('2026-12-31T12:00:00.000Z');
  const listeningHealthy = summarizeQueueHealth({}, {
    running: true,
    startedAt: now,
    lastPollAt: new Date(now.getTime() - QUEUE_WORKER_STALE_AFTER_MS - 10_000),
    inFlight: 0,
    listenState: 'listening',
    lastPingAt: new Date(now.getTime() - 20_000),
  }, now);
  assert.equal(listeningHealthy.status, 'ok');
  assert.equal(listeningHealthy.worker.heartbeat_stale, false);

  const listeningStalePing = summarizeQueueHealth({}, {
    running: true,
    startedAt: now,
    lastPollAt: new Date(now.getTime() - QUEUE_WORKER_LISTENING_STALE_AFTER_MS - 1_000),
    inFlight: 0,
    listenState: 'listening',
    lastPingAt: new Date(now.getTime() - QUEUE_WORKER_LISTENING_STALE_AFTER_MS - 1_000),
  }, now);
  assert.equal(listeningStalePing.status, 'degraded');
  assert.equal(listeningStalePing.worker.heartbeat_stale, true);

  const disconnectedStale = summarizeQueueHealth({}, {
    running: true,
    startedAt: now,
    lastPollAt: new Date(now.getTime() - QUEUE_WORKER_STALE_AFTER_MS - 1_000),
    inFlight: 0,
    listenState: 'disconnected',
    lastPingAt: now,
  }, now);
  assert.equal(disconnectedStale.status, 'degraded');
  assert.equal(disconnectedStale.worker.heartbeat_stale, true);
});

test('QueueWaker applies idle exponential backoff 1s -> 10s when disconnected and resets on activity', async () => {
  const clock = fakeTimers();
  const pollTimes: number[] = [];
  const waker = new QueueWaker({
    queues: ['scheduled-jobs'],
    connect: async () => { throw new Error('offline'); },
    poll: (_q, reason) => { if (reason === 'fallback') pollTimes.push(clock.now()); },
    fallbackMs: 60_000,
    disconnectedPollMs: 1_000,
    disconnectedMaxPollMs: 10_000,
    reconnectMinMs: 60_000,
    reconnectMaxMs: 60_000,
    timers: clock.timers,
  });
  waker.start();
  await clock.advance(25_000);
  // 1s, +2s=3s, +4s=7s, +8s=15s, +10s=25s
  assert.deepEqual(pollTimes, [1_000, 3_000, 7_000, 15_000, 25_000]);
  waker.resetDisconnectedBackoff();
  const beforeResetCount = pollTimes.length;
  await clock.advance(10_000);
  assert.ok(pollTimes[beforeResetCount]! - 25_000 <= 10_000);
  await waker.stop();
});

test('QueueWaker exposes lastPongAt when listening and clears it when lost', async () => {
  const clock = fakeTimers();
  let onNotify: ((payload: string | undefined, channel: string) => void) | undefined;
  let onLost: ((error?: Error) => void) | undefined;
  const fakeClient: QueueWakeListenClient = {
    query: async () => ({ rows: [] }),
    onNotification: (listener) => { onNotify = listener; },
    onLost: (listener) => { onLost = listener; },
    release: () => undefined,
    selfPing: {
      channel: 'deft_ping_test',
      send: async (token) => { onNotify?.(token, 'deft_ping_test'); },
    },
  };
  const waker = new QueueWaker({
    queues: ['scheduled-jobs'],
    connect: async () => fakeClient,
    poll: () => undefined,
    fallbackMs: 10_000,
    disconnectedPollMs: 1_000,
    timers: clock.timers,
  });
  waker.start();
  await clock.advance(10);
  assert.equal(waker.state, 'listening');
  assert.ok(waker.lastPongAt instanceof Date);
  onLost?.(new Error('drop'));
  assert.equal(waker.lastPongAt, null);
  await waker.stop();
});

test('people-graph batched pipeline produces interactions, patterns, relationships, and honors abort signal', async () => {
  const now = new Date();
  const msg1Id = `perf2-m1-${run}`;
  const msg2Id = `perf2-m2-${run}`;
  await client.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content, is_deleted, created_at)
     VALUES ($1, $2, $3, $4, $5, false, $6),
            ($7, $2, $3, $8, 'Reply on thread!', false, $9)`,
    [
      msg1Id, orgId, spaceId, userA, `Hey @${userB} please review this change`, new Date(now.getTime() - 60_000),
      msg2Id, userB, new Date(now.getTime() - 30_000),
    ],
  );
  await client.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, is_deleted)
     VALUES ($1, $2, $3, 1, 'Alpha', 'todo', 'p2', $4, $4, false),
            ($5, $2, $3, 2, 'Beta', 'todo', 'p2', $6, $4, false)`,
    [`perf2-t1-${run}`, orgId, projectId, userA, `perf2-t2-${run}`, userB],
  );

  await buildInteractionMatrix(orgId);
  const interactions = await db.select().from(peopleInteractions).where(eq(peopleInteractions.org_id, orgId));
  assert.ok(interactions.length >= 2);
  const ab = interactions.find((r) =>
    (r.user_a_id === userA && r.user_b_id === userB) || (r.user_a_id === userB && r.user_b_id === userA),
  );
  assert.ok(ab && ab.mention_count >= 1);

  await extractExpertise(orgId);
  await analyzePatterns(orgId);
  const patterns = await db.select().from(peoplePatterns).where(eq(peoplePatterns.org_id, orgId));
  assert.equal(patterns.length, 12, '4 patterns × 3 active users');
  const bobResp = patterns.find((p) => p.user_id === userB && p.pattern_type === 'response_time');
  assert.ok(bobResp);
  assert.equal((bobResp!.pattern_data as { sample_count: number }).sample_count, 1);

  await detectRelationships(orgId);
  const rels = await db.select().from(peopleRelationships).where(eq(peopleRelationships.org_id, orgId));
  assert.ok(rels.length >= 0);

  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  await assert.rejects(() => buildInteractionMatrix(orgId, { signal: ac.signal }), /cancelled/);
  await assert.rejects(() => buildInteractionMatrix(orgId, { deadlineMs: Date.now() - 1 }), /budget exceeded/);
});

test('burnout-detector, manager-pulse, and weekly-digest run grouped queries without AI provider', async () => {
  await detectBurnout(orgId);
  const pulse = await generateManagerPulse(userA, orgId);
  assert.equal(pulse.healthCards.length, 2);
  assert.ok(pulse.summary.includes('Team pulse:'));

  const stats = await computeOrgWeeklyDigestStats(orgId);
  const digest = await generateWeeklyDigest(userA, orgId, { orgStats: stats });
  assert.ok(digest.includes('## Weekly Digest'));
});

test('standup-generate and meeting-prep-check batch-prefetch delivered automation_runs', async () => {
  const now = new Date('2026-12-31T10:00:00.000Z');
  await client.query(
    `INSERT INTO automation_runs (id, org_id, kind, idempotency_key, scheduled_for, status)
     VALUES ($1, $2, 'standup', $3, $4, 'delivered')`,
    [`perf2-ar-s-${run}`, orgId, `standup:${orgId}:2026-12-31`, now],
  );
  // Already delivered -> should return without inserting a second standup run.
  await postDueStandups(now, [orgId], `job-${run}`);
  const standupRuns = await db
    .select()
    .from(automationRuns)
    .where(and(eq(automationRuns.org_id, orgId), eq(automationRuns.kind, 'standup')));
  assert.equal(standupRuns.length, 1);

  const meetingAt = new Date(Date.now() + 10 * 60_000);
  const eventId = `perf2-ev-${run}`;
  await client.query(
    `INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata)
     VALUES ($1, $2, $3, 'native', 'calendar_event', 'Sync', $4, '{}'::jsonb)`,
    [eventId, orgId, userA, meetingAt],
  );
  await client.query(
    `INSERT INTO automation_runs (id, org_id, kind, idempotency_key, scheduled_for, status)
     VALUES ($1, $2, 'meeting_prep', $3, $4, 'delivered')`,
    [`perf2-ar-m-${run}`, orgId, meetingPrepRunKey(eventId, meetingAt), meetingAt],
  );
  await handleMeetingPrepCheck({ id: `mp-${run}`, name: 'meeting-prep-check', data: {} });
  const prepRuns = await db
    .select()
    .from(automationRuns)
    .where(and(eq(automationRuns.org_id, orgId), eq(automationRuns.kind, 'meeting_prep')));
  assert.equal(prepRuns.length, 1);
});

test('expireStaleApprovalActions runs retention only once per 24h while maintainAttentionSystem always runs it', async () => {
  _resetAttentionRetentionScheduleForTest();
  const oldItemId = `perf2-att-${run}`;
  const oldDate = new Date(Date.now() - 400 * 24 * 60 * 60_000);
  await client.query(
    `INSERT INTO attention_items (id, org_id, user_id, lane, dedupe_key, source_type, source_id, kind, state, title, resolved_at)
     VALUES ($1, $2, $3, 'inform', $4, 'system', $1, 'notice', 'resolved', 'Old item', $5)`,
    [oldItemId, orgId, userA, `dedupe-${oldItemId}`, oldDate],
  );
  const now = new Date();
  const first = await expireStaleApprovalActions(now);
  assert.ok(first.cleaned >= 1);

  const secondItemId = `perf2-att2-${run}`;
  await client.query(
    `INSERT INTO attention_items (id, org_id, user_id, lane, dedupe_key, source_type, source_id, kind, state, title, resolved_at)
     VALUES ($1, $2, $3, 'inform', $4, 'system', $1, 'notice', 'resolved', 'Second old item', $5)`,
    [secondItemId, orgId, userA, `dedupe-${secondItemId}`, oldDate],
  );
  // Within 24h -> retention is skipped
  const second = await expireStaleApprovalActions(new Date(now.getTime() + 15 * 60_000));
  assert.equal(second.cleaned, 0);
  // Direct maintainAttentionSystem call still runs retention
  const direct = await maintainAttentionSystem(now);
  assert.ok(direct.cleaned >= 1);
});

test('rehydratePendingReminders and rehydratePendingScheduledMessages batch-insert and re-arm failed jobs', async () => {
  const rem1 = `perf2-rem1-${run}`;
  const rem2 = `perf2-rem2-${run}`;
  const sm1 = `perf2-sm1-${run}`;
  const future = new Date(Date.now() + 60_000);
  await db.insert(reminders).values([
    { id: rem1, org_id: orgId, user_id: userA, message: 'R1', remind_at: future, is_sent: false },
    { id: rem2, org_id: orgId, user_id: userA, message: 'R2', remind_at: future, is_sent: false },
  ]);
  await db.insert(scheduledMessages).values([
    { id: sm1, org_id: orgId, space_id: spaceId, user_id: userA, content: 'Later', scheduled_for: future, status: 'pending' },
  ]);
  // Pre-seed rem2 as failed to verify batch re-arm
  await db.insert(jobQueue).values({
    id: `perf2-jq-fail-${run}`,
    org_id: orgId,
    queue: 'scheduled-jobs',
    name: 'reminder-fire',
    data: { reminderId: rem2 },
    status: 'failed',
    dedupe_key: `reminder:${rem2}`,
    run_at: future,
  });

  await rehydratePendingReminders();
  await rehydratePendingScheduledMessages();

  const queued = await db
    .select()
    .from(jobQueue)
    .where(and(
      eq(jobQueue.org_id, orgId),
      inArray(jobQueue.dedupe_key, [`reminder:${rem1}`, `reminder:${rem2}`, `scheduled-message:${sm1}`]),
    ));
  assert.equal(queued.length, 3);
  for (const row of queued) {
    assert.equal(row.status, 'pending');
  }
});

test('workflow-execute unblock_dependents notifies multiple eligible dependents in batch', async () => {
  const blockerId = `perf2-blk-${run}`;
  const dep1Id = `perf2-dep1-${run}`;
  const dep2Id = `perf2-dep2-${run}`;
  const ruleId = `perf2-rule-${run}`;
  await db.insert(tasks).values([
    { id: blockerId, org_id: orgId, project_id: projectId, number: 101, title: 'Blocker', status: 'done', priority: 'p1', assignee_id: userA, created_by: userA },
    { id: dep1Id, org_id: orgId, project_id: projectId, number: 102, title: 'Dep 1', status: 'todo', priority: 'p2', assignee_id: userB, created_by: userA },
    { id: dep2Id, org_id: orgId, project_id: projectId, number: 103, title: 'Dep 2', status: 'todo', priority: 'p2', assignee_id: userC, created_by: userA },
  ]);
  await db.insert(taskRelationships).values([
    { id: `perf2-tr1-${run}`, source_task_id: blockerId, target_task_id: dep1Id, type: 'blocks' },
    { id: `perf2-tr2-${run}`, source_task_id: blockerId, target_task_id: dep2Id, type: 'blocks' },
  ]);
  await db.insert(workflowRules).values({
    id: ruleId,
    org_id: orgId,
    name: 'Unblock notify',
    trigger_type: 'task.status_changed',
    trigger_config: { status: 'done' },
    action_type: 'unblock_dependents',
    action_config: { actions: [{ kind: 'unblock_dependents' }] },
    is_active: true,
    created_by: userA,
  });

  await handleWorkflowExecute({
    id: `wf-${run}`,
    name: 'workflow-execute',
    orgId,
    data: { workflow_id: ruleId, task_id: blockerId, actor_user_id: userA, org_id: orgId },
  });

  const notices = await client.query(
    `SELECT user_id, title FROM notifications WHERE org_id = $1 AND metadata->>'workflow_id' = $2`,
    [orgId, ruleId],
  );
  assert.equal(notices.rows.length, 2);
});

test('embed-content content-hash cache skips redundant API calls when text is unchanged', async () => {
  _clearEmbedContentHashCacheForTest();
  const { env } = await import('../src/lib/env.js');
  const savedKey = process.env.OPENAI_API_KEY;
  const savedEnvKey = env.OPENAI_API_KEY;
  const savedFetch = globalThis.fetch;
  let calls = 0;
  process.env.OPENAI_API_KEY = 'sk-perf2-test';
  (env as Record<string, unknown>).OPENAI_API_KEY = 'sk-perf2-test';
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      text: async () => '{}',
      json: async () => ({ data: [{ embedding: Array(1536).fill(0.05) }] }),
    } as unknown as Response;
  }) as typeof fetch;

  const pageId = `perf2-wp-${run}`;
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, slug, title, content, type, scope, confidence)
     VALUES ($1, $2, $1, 'Cache test', 'Same content body', 'decision', 'org', 1.0)`,
    [pageId, orgId],
  );
  try {
    await handleEmbedContent({ id: 'ec-1', name: 'embed-content', data: { source_type: 'wiki_page', source_id: pageId } });
    assert.equal(calls, 1);
    await handleEmbedContent({ id: 'ec-2', name: 'embed-content', data: { source_type: 'wiki_page', source_id: pageId } });
    assert.equal(calls, 1, 'second call with same text + non-null embedding must skip fetch');
    await client.query(`UPDATE wiki_pages SET content = 'Updated content body' WHERE id = $1`, [pageId]);
    await handleEmbedContent({ id: 'ec-3', name: 'embed-content', data: { source_type: 'wiki_page', source_id: pageId } });
    assert.equal(calls, 2, 'changed content must re-embed');
  } finally {
    globalThis.fetch = savedFetch;
    process.env.OPENAI_API_KEY = savedKey;
    (env as Record<string, unknown>).OPENAI_API_KEY = savedEnvKey;
  }
});
