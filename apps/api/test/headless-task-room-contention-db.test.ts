import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@deft/db/schema';
import { closeDb } from '../src/lib/db.js';
import { HumanTaskBundleRefusal, prepareHumanTaskBundle } from '../src/lib/task-bundle.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(closeDb);

type Change = 'remove assignee' | 'remove guest' | 'marker' | 'post';
type Order = 'commit' | 'rollback' | 'removal first' | 'inversion';
type Actor = 'guest' | 'guest with source' | 'member with source' | 'member without source';
const rollback = new Error('intentional bundle rollback');
const lockMs = 5000;
const statementMs = 8000;

function outcome(error: unknown): string {
  if (error === rollback) return 'rollback';
  if (error instanceof HumanTaskBundleRefusal) return error.message;
  for (let depth = 0; depth < 6 && error instanceof Error; depth++) {
    if ('code' in error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) return error.code;
    error = error.cause;
  }
  return 'unexpected failure';
}

// Attach both handlers immediately. Neither side can reject unobserved during the blocker probe.
async function measure(work: () => Promise<void>) {
  const start = performance.now();
  try {
    await work();
    return { result: 'commit', ms: performance.now() - start };
  } catch (error) {
    return { result: outcome(error), ms: performance.now() - start };
  }
}

async function contend(t: TestContext, change: Change, order: Order, actor: Actor) {
  const url = safeTestDatabaseUrl();
  if (!url) throw new Error('Room contention requires a disposable test database');
  const fixture = await setupDrivesFixture('task-room');
  const { client: peer, orgId, people, spaces } = fixture;
  const writer = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  const projectId = randomUUID(), source = randomUUID(), post = randomUUID();
  const guest = actor.startsWith('guest');
  const hasSource = actor.endsWith('with source');
  const removing = change.startsWith('remove');
  const target = change === 'remove guest' ? people.guest : people.member;
  const author = guest ? people.guest : people.member;
  const counts = { writer: 0, peer: 0, probes: 0, unrelated: 0 };
  let peerTx = false;
  let mutation: ReturnType<typeof measure> | undefined;
  let write: ReturnType<typeof measure> | undefined;
  try {
    await writer.connect();
    const database = drizzle(writer, { schema });
    const configure = async (client: pg.Client) => {
      await client.query(`SET statement_timeout = '${statementMs}ms'`);
      await client.query(`SET lock_timeout = '${lockMs}ms'`);
      await client.query('SET jit = off');
      return Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    };
    const writerPid = await configure(writer), peerPid = await configure(peer);
    const triggers = (await peer.query(`SELECT tgname FROM pg_trigger WHERE tgenabled IN ('O','A')
      AND ((tgrelid='space_members'::regclass AND tgname='app_private_defty_participant_guard')
        OR (tgrelid='messages'::regclass AND tgname='app_private_defty_message_guard'))`)).rowCount;
    await peer.query("INSERT INTO projects(id,org_id,name,prefix) VALUES ($1,$2,'Garden','GRD')", [projectId, orgId]);
    await peer.query('INSERT INTO project_spaces(id,project_id,space_id) VALUES ($1,$2,$3)', [randomUUID(), projectId, spaces.team]);
    await peer.query("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES ($1,$2,$3,$4,'Source')",
      [source, orgId, spaces.team, people.member2]);
    const save = await prepareHumanTaskBundle({
      orgId, projectId, projectPrefix: 'GRD', createdBy: author, title: 'Room witness',
      sourceMessageId: hasSource ? source : undefined, assigneeId: guest ? people.member : undefined,
    });
    const snapshot = async () => (await peer.query(`
      SELECT task_counter AS counter,
        (SELECT count(*)::int FROM tasks WHERE org_id=$1) AS tasks,
        (SELECT count(*)::int FROM tasks WHERE org_id=$1 AND project_id=$2 AND number=1 AND created_by=$3
          AND assignee_id IS NOT DISTINCT FROM $4::text AND source_message_id IS NOT DISTINCT FROM $5::text) AS matched,
        (SELECT count(*)::int FROM task_activity WHERE org_id=$1) AS activity,
        (SELECT count(*)::int FROM task_activity a JOIN tasks t ON t.id=a.task_id
          WHERE a.org_id=$1 AND t.project_id=$2 AND a.action='created' AND a.user_id=$3) AS created,
        (SELECT count(*)::int FROM native_create_requests WHERE org_id=$1) AS receipts,
        (SELECT count(*)::int FROM notifications WHERE org_id=$1) AS notices,
        EXISTS(SELECT 1 FROM space_members WHERE space_id=$6 AND user_id=$7) AS member,
        EXISTS(SELECT 1 FROM space_members WHERE space_id=$6 AND user_id=$7 AND last_read_at IS NOT NULL) AS marked,
        EXISTS(SELECT 1 FROM messages WHERE org_id=$1 AND id=$8 AND space_id=$6) AS posted
      FROM projects WHERE org_id=$1 AND id=$2`,
      [orgId, projectId, author, guest ? people.member : null, hasSource ? source : null, spaces.team, target, post])).rows[0];
    const initial = await snapshot();
    let blocked = false, armed = false, sourceLocked = false, resumed = false;
    let sourceMs = 0, waitMs = 0, unrelatedMs = 0, unrelatedRows = 0, changedRows = 0;
    const original = writer.query;
    const observe = async (holder: pg.Client, waitingPid: number) => {
      const until = performance.now() + 1500;
      do {
        counts.probes++;
        const check = await holder.query('SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [waitingPid]);
        if (check.rows[0].blocked) { blocked = true; return; }
        await delay(10);
      } while (performance.now() < until);
      throw new Error('Expected blocker was not observed');
    };
    const changeRoom = async () => {
      counts.peer++;
      const result = removing
        ? await peer.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [spaces.team, target])
        : change === 'marker'
          ? await peer.query('UPDATE space_members SET last_read_at=now() WHERE space_id=$1 AND user_id=$2', [spaces.team, target])
          : await peer.query("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES ($1,$2,$3,$4,'Peer')",
              [post, orgId, spaces.team, people.member2]);
      changedRows = result.rowCount ?? 0;
    };
    // The fixture connection is the competitor. Query the lock graph from the
    // holder while its transaction is paused, without a third database lease.
    const startPeer = async () => {
      const start = performance.now();
      counts.unrelated++;
      unrelatedRows = (await peer.query('UPDATE space_members SET last_read_at=now() WHERE space_id=$1 AND user_id=$2',
        [spaces.other, people.member2])).rowCount ?? 0;
      unrelatedMs = performance.now() - start;
      mutation = measure(changeRoom);
      if (actor === 'member without source') await mutation;
      else await observe(writer, peerPid);
    };
    const hook = t.mock.method(writer, 'query', function(this: pg.Client, ...args: unknown[]) {
      const sql = typeof args[0] === 'string' ? args[0] : (args[0] as {text: string}).text;
      if (!sql.includes('pg_blocking_pids')) counts.writer++;
      const run = () => Reflect.apply(original, this, args);
      if (order === 'inversion' && armed && sql.includes('shared_person') && sql.includes('FOR KEY SHARE')) {
        armed = false;
        return startPeer().then(async () => {
          resumed = true;
          const start = performance.now();
          try { return await run(); } finally { waitMs = performance.now() - start; }
        });
      }
      if (sql.includes('from "messages"') && sql.includes('for share')) {
        const start = performance.now();
        return Promise.resolve(run()).then(rows => {
          sourceLocked = true;
          armed = order === 'inversion';
          return rows;
        }).finally(() => { sourceMs = performance.now() - start; });
      }
      return run();
    });

    const runBundle = () => database.transaction(async tx => {
      await save(tx);
      if (order === 'commit' || order === 'rollback') await startPeer();
      if (order === 'rollback') throw rollback;
    });
    if (order === 'removal first') {
      counts.peer++;
      await peer.query('BEGIN');
      peerTx = true;
      mutation = measure(async () => {
        try {
          await changeRoom();
          write = measure(runBundle);
          await observe(peer, writerPid);
          counts.peer++;
          await peer.query('COMMIT');
          peerTx = false;
        } finally {
          if (peerTx) {
            counts.peer++;
            await peer.query('ROLLBACK');
            peerTx = false;
          }
        }
      });
      await mutation;
    } else {
      write = measure(runBundle);
    }
    const bundle = await write;
    const other = await mutation;
    const raceCounts = { ...counts };
    hook.mock.restore();
    const final = await snapshot();
    const verify = await measure(() => database.transaction(async tx => {
      await save(tx);
      throw rollback;
    }));
    const checked = await snapshot();
    const victim = bundle?.result === '40P01' ? 'writer' : other?.result === '40P01' ? 'peer' : null;
    // No IDs, payloads, SQL text, driver diagnostics or credentials in TAP.
    t.diagnostic(JSON.stringify({ actor, order, change, distinct: writerPid !== peerPid, triggers, raceCounts, blocked, sourceLocked,
      resumed, victim, bundle, other, sourceMs, assigneeWaitMs: waitMs, unrelatedMs, unrelatedRows, changedRows, verify,
      initial, final, checked, lockMs, statementMs }));
    assert.equal(triggers, 2);
    assert.notEqual(writerPid, peerPid);
    assert.ok(bundle && other, 'both sides must execute');
    assert.equal(blocked, actor !== 'member without source');
    assert.equal(sourceLocked, hasSource);
    assert.equal(resumed, order === 'inversion');
    if (order !== 'removal first') {
      assert.equal(unrelatedRows, 1);
      assert.ok(unrelatedMs < lockMs);
    }
    const saved = bundle.result === 'commit' ? 1 : 0;
    const removed = removing && other.result === 'commit';
    assert.deepEqual(initial, { counter: 0, tasks: 0, matched: 0, activity: 0, created: 0, receipts: 0,
      notices: 0, member: true, marked: false, posted: false });
    assert.deepEqual(final, { ...initial, counter: saved, tasks: saved, matched: saved, activity: saved, created: saved,
      member: !removed, marked: change === 'marker', posted: change === 'post' });
    assert.deepEqual(checked, final);
    const denied = change === 'remove guest'
      ? (saved ? 'Source message not found or not visible' : 'task_create: project not found')
      : 'task_create: invalid assignee';
    assert.equal(verify.result, removed ? denied : 'rollback');
    assert.equal(victim, null, 'room contention deadlocked');
    assert.equal(other.result, 'commit');
    assert.equal(changedRows, 1);
    assert.equal(bundle.result, order === 'rollback' ? 'rollback' :
      order === 'removal first' || order === 'inversion' ? denied : 'commit');
    assert.ok(bundle.ms < statementMs && other.ms < statementMs && verify.ms < statementMs);
    assert.ok(sourceMs < lockMs && waitMs < lockMs && (order === 'removal first' ? bundle.ms : other.ms) < lockMs);
  } finally {
    try {
      if (peerTx) await peer.query('ROLLBACK');
      await Promise.all([mutation, write]);
    } finally {
      try {
        await writer.end();
      } finally {
        try {
          await peer.query('DELETE FROM task_activity WHERE org_id=$1', [orgId]);
          await peer.query('DELETE FROM tasks WHERE org_id=$1', [orgId]);
          await peer.query('DELETE FROM project_spaces WHERE project_id=$1', [projectId]);
          await peer.query('DELETE FROM projects WHERE org_id=$1', [orgId]);
          await peer.query('DELETE FROM messages WHERE org_id=$1', [orgId]);
        } finally { await fixture.teardown(); }
      }
    }
  }
}

for (const order of ['commit', 'rollback'] as const) {
  test(`TD guest bundle ${order} releases assignee deletion`, t => contend(t, 'remove assignee', order, 'guest'));
  test(`TD guest source bundle ${order} releases guest deletion`, t => contend(t, 'remove guest', order, 'guest with source'));
  for (const change of ['marker', 'post'] as const) {
    for (const actor of ['guest', 'member with source', 'member without source'] as const) {
      test(`TD ${actor} bundle ${order} and concurrent ${change}`, t => contend(t, change, order, actor));
    }
  }
}

test('TD committed assignee removal precedes guest source bundle', t =>
  contend(t, 'remove assignee', 'removal first', 'guest with source'));
test('TD source room and assignee removal lock inversion', t =>
  contend(t, 'remove assignee', 'inversion', 'guest with source'));
