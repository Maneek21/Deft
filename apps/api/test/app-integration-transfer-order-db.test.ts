import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from '@deft/db/schema';
import { createAppIntegrationDestination } from '../src/lib/app-integration-destination.js';
import { appIntegrationDestinationPostgres } from '../src/lib/app-integration-destination-postgres.js';
import { appIntegrationTaskAdapter } from '../src/lib/app-integration-task.js';
import { appIntegrationSourceDigest, type AppIntegrationSourceCaller, type AppIntegrationSourceSnapshot } from '../src/lib/app-integration-source.js';
import type { AppRunTransaction } from '../src/lib/app-run-repository.js';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const otherOrg = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const outsider = randomUUID();
const guest = randomUUID();
const newcomer = randomUUID();
const inactive = randomUUID();
const room = randomUUID();
const archivedRoom = randomUUID();
const publicUnseatedRoom = randomUUID();
const foreignRoom = randomUUID();

const sourceIdentity = {
  installation_id: randomUUID(),
  account_ref: `acct_${run}`,
  store_key: 'items',
  ref: {
    resource_key: 'entry',
    record_id: randomUUID(),
    content_digest: `sha256:${'a'.repeat(64)}`,
  },
};

const targetMeta = {
  ...sourceIdentity,
  resource_binding_id: randomUUID(),
  projection_id: randomUUID(),
};

const checkpointId = randomUUID();

function makeCaller(userId: string): AppIntegrationSourceCaller {
  return { org_id: org, user_id: userId, kind: 'human', principal_id: randomUUID() };
}

function makeSnapshot(caller: AppIntegrationSourceCaller): AppIntegrationSourceSnapshot {
  return {
    caller,
    purpose: 'transfer',
    publication: {
      target: targetMeta,
      checkpoint_id: checkpointId,
      generation: 1,
      cursor_sequence: 1,
      projection_revision: 'r1',
      applied_sequence: 1,
      payload_digest: `sha256:${'b'.repeat(64)}`,
      observed_at: '2026-10-11T00:00:00Z',
      partial: true,
    },
    authority: { identity: `grant-${caller.user_id}`, expires_at: Date.now() + 300_000 },
    resource: { record_id: sourceIdentity.ref.record_id, content_digest: sourceIdentity.ref.content_digest },
    presentation: { plain_text: 'Observed source entry body' },
  } as AppIntegrationSourceSnapshot;
}

function makeService(
  connectionDb: ReturnType<typeof drizzle<typeof schema>>,
  hooks?: {
    afterAudience?: () => Promise<void>;
    afterVisibleResult?: () => Promise<void>;
  },
) {
  const pgPorts = appIntegrationDestinationPostgres({ task: appIntegrationTaskAdapter });
  return createAppIntegrationDestination<AppRunTransaction>({
    transaction: (fn) => connectionDb.transaction((tx) => fn(tx as unknown as AppRunTransaction)),
    source: {
      resolve: async () => targetMeta,
      read: async (caller) => makeSnapshot(caller),
      guard: async () => undefined,
    },
    ...pgPorts,
    audience: async (...args) => {
      const value = await pgPorts.audience(...args);
      if (hooks?.afterAudience) await hooks.afterAudience();
      return value;
    },
    visibleResult: async (tx, caller, result) => {
      await pgPorts.visibleResult(tx, caller, result);
      if (hooks?.afterVisibleResult) await hooks.afterVisibleResult();
    },
  });
}

let admin: pg.Client;
let conn1: pg.Client;
let conn2: pg.Client;
let db1: ReturnType<typeof drizzle<typeof schema>>;
let db2: ReturnType<typeof drizzle<typeof schema>>;

/** True when `query` fails with 55P03 (lock_not_available), proving another connection holds a conflicting row lock. */
async function probeLockBlocked(client: pg.Client, query: string, values: unknown[]): Promise<boolean> {
  try {
    await client.query('BEGIN');
    await client.query(query, values);
    await client.query('ROLLBACK');
    return false;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const code = (error as { code?: string; cause?: { code?: string } })?.code
      ?? (error as { cause?: { code?: string } })?.cause?.code;
    if (code === '55P03') return true;
    throw error;
  }
}

/** Resolves once one of these connections waits for a lock another one holds; rejects after 10 seconds. */
async function waitsForLock(...clients: pg.Client[]): Promise<void> {
  const pids = clients.map((client) => (client as unknown as { processID: number }).processID);
  for (let i = 0; i < 200; i += 1) {
    const { rows } = await admin.query('SELECT 1 FROM unnest($1::int[]) pid WHERE cardinality(pg_blocking_pids(pid)) > 0', [pids]);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('No connection waits for a lock');
}

/** Somebody new in the workspace and in the room. */
async function comesIn(client: pg.Client): Promise<void> {
  await client.query("INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $1 || '@test.local', 'New Member', 'human', false)", [newcomer]);
  await client.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)", [org, newcomer]);
  await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [room, newcomer]);
}
async function goesAgain(): Promise<void> {
  for (const table of ['space_members', 'org_members']) await admin.query(`DELETE FROM ${table} WHERE user_id = $1`, [newcomer]);
  await admin.query('DELETE FROM users WHERE id = $1', [newcomer]);
}

before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: url! });
  conn1 = new pg.Client({ connectionString: url! });
  conn2 = new pg.Client({ connectionString: url! });
  await Promise.all([admin.connect(), conn1.connect(), conn2.connect()]);
  await Promise.all([admin.query('SET jit = off'), conn1.query('SET jit = off'), conn2.query('SET jit = off')]);
  db1 = drizzle(conn1, { schema });
  db2 = drizzle(conn2, { schema });

  await admin.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Transfer Order', $2), ($3, 'Other Org', $4)`,
    [org, `transfer-order-${run}`, otherOrg, `transfer-other-${run}`]);

  const people: Array<[string, string, string, boolean]> = [
    [alice, 'Alice Member', 'member', true],
    [bob, 'Bob Member', 'member', true],
    [outsider, 'Oscar Outsider', 'member', true],
    [guest, 'Gus Guest', 'guest', true],
    [inactive, 'Ina Inactive', 'member', false],
  ];
  for (const [id, name, role, isActive] of people) {
    await admin.query(
      `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`,
      [id, `to-${run}-${id}@test.local`, `${name} ${run}`],
    );
    await admin.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
      [org, id, role, isActive],
    );
  }

  await admin.query(
    `INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES
      ($1, $5, 'transfer room', 'private', false, $7),
      ($2, $5, 'archived transfer room', 'private', true, $7),
      ($3, $5, 'public unseated room', 'public', false, $7),
      ($4, $6, 'foreign transfer room', 'private', false, $7)`,
    [room, archivedRoom, publicUnseatedRoom, foreignRoom, org, otherOrg, alice],
  );

  for (const [spaceId, userId] of [
    [room, alice], [room, bob], [room, guest], [room, inactive],
    [archivedRoom, alice],
    [publicUnseatedRoom, bob],
  ]) {
    await admin.query(
      `INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`,
      [spaceId, userId],
    );
  }
});

after(async () => {
  if (skip) return;
  const orgs = [org, otherOrg];
  const userIds = [alice, bob, outsider, guest, inactive, newcomer];
  for (const table of [
    'app_integration_destination_receipts',
    'task_activity',
    'tasks',
    'projects',
    'messages',
    'wiki_pages',
    'document_shares',
    'document_versions',
    'documents',
    'doc_folders',
    'drive_members',
    'drives',
  ]) {
    await admin.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
  }
  await admin.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))`, [orgs]);
  await admin.query(`DELETE FROM spaces WHERE org_id = ANY($1::text[])`, [orgs]);
  await admin.query(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [orgs]);
  await admin.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [userIds]);
  await admin.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [orgs]);
  await Promise.all([conn1.end(), conn2.end(), admin.end(), closeDb()]);
});

// Let both writers reach the first audience check, or let one proceed once the other waits for it.
function simultaneousTransfers() {
  let arrived = 0;
  let releaseBoth!: () => void;
  const bothArrived = new Promise<void>((resolve) => { releaseBoth = resolve; });
  const barrierOnce = () => {
    let used = false;
    return async () => {
      if (used) return;
      used = true;
      arrived += 1;
      if (arrived >= 2) {
        releaseBoth();
        return;
      }
      await Promise.race([bothArrived, waitsForLock(conn1, conn2)]);
    };
  };

  const serviceA = makeService(db1, { afterAudience: barrierOnce() });
  const serviceB = makeService(db2, { afterAudience: barrierOnce() });
  return [serviceA, serviceB] as const;
}

test('concurrent transfers into a project reserve distinct task numbers', { skip }, async () => {
  const project = randomUUID();
  await admin.query("INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'Transfers', 'TRN')", [project, org]);
  const input = {
    source: sourceIdentity, destination: { kind: 'task' as const, project_id: project },
    title: 'Follow up', mode: 'source_link' as const,
  };
  const a = makeCaller(alice);
  const b = makeCaller(bob);
  const reviewA = await makeService(db1).review(a, input);
  const reviewB = await makeService(db2).review(b, input);
  const [first, second] = simultaneousTransfers();
  const results = await Promise.allSettled([
    first.commit(a, { ...input, request_id: randomUUID(), review_digest: reviewA.review_digest }),
    second.commit(b, { ...input, request_id: randomUUID(), review_digest: reviewB.review_digest }),
  ]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const { rows } = await admin.query('SELECT number FROM tasks WHERE project_id = $1 ORDER BY number', [project]);
  assert.deepEqual(rows.map(row => row.number), [1, 2]);
});

test('two concurrent chat transfers into the same room on two connections both succeed', { skip }, async () => {
  const callerA = makeCaller(alice);
  const callerB = makeCaller(bob);
  const inputA = {
    source: sourceIdentity,
    destination: { kind: 'chat' as const, space_id: room },
    title: `Transfer A ${run}`,
    mode: 'excerpt' as const,
    excerpt: 'Observed source entry',
  };
  const inputB = {
    source: sourceIdentity,
    destination: { kind: 'chat' as const, space_id: room },
    title: `Transfer B ${run}`,
    mode: 'source_link' as const,
  };

  const reviewA = await makeService(db1).review(callerA, inputA);
  const reviewB = await makeService(db2).review(callerB, inputB);

  const [serviceA, serviceB] = simultaneousTransfers();
  const reqA = randomUUID();
  const reqB = randomUUID();
  const [resA, resB] = await Promise.all([
    serviceA.commit(callerA, { ...inputA, request_id: reqA, review_digest: reviewA.review_digest }),
    serviceB.commit(callerB, { ...inputB, request_id: reqB, review_digest: reviewB.review_digest }),
  ]);

  assert.equal(resA.destination_kind, 'chat');
  assert.equal(resB.destination_kind, 'chat');
  assert.equal(resA.replayed, false);
  assert.equal(resB.replayed, false);
  assert.notEqual(resA.destination_id, resB.destination_id);

  const { rows } = await admin.query(
    `SELECT id FROM messages WHERE org_id = $1 AND space_id = $2 AND id = ANY($3::text[])`,
    [org, room, [resA.destination_id, resB.destination_id]],
  );
  assert.equal(rows.length, 2);
});

test('a transfer holds its seat before it waits for the room, as a message does', { skip }, async () => {
  for (const destination of [
    { kind: 'chat' as const, space_id: room },
    { kind: 'knowledge' as const, space_id: room, type: 'fact' as const },
  ]) {
    await conn2.query('BEGIN');
    await conn2.query('SELECT id FROM spaces WHERE id = $1 FOR UPDATE', [room]);
    const review = makeService(db1).review(makeCaller(alice), {
      source: sourceIdentity, destination, title: `Order ${destination.kind} ${run}`, mode: 'source_link' as const,
    });
    try {
      await waitsForLock(conn1);
      assert.equal(
        await probeLockBlocked(admin, 'SELECT id FROM space_members WHERE space_id = $1 AND user_id = $2 FOR UPDATE NOWAIT', [room, alice]),
        true, `${destination.kind}: the seat is held while it waits`,
      );
    } finally {
      await conn2.query('ROLLBACK');
      await review.catch(() => undefined);
    }
    assert.equal((await review).audience.visibility, 'space');
  }
});

test('a person is taken out of a room with their agent while a transfer reads who is in it', { skip }, async () => {
  const [ownAgent, seat, agentSeat] = [randomUUID(), `~seat-${run}`, `!seat-${run}`];
  await admin.query("INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $1 || '@test.local', 'Own agent', 'agent', true)", [ownAgent]);
  await admin.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)", [org, ownAgent]);
  // The agent's seat comes first by its id and in the table.
  await admin.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [agentSeat, room, ownAgent]);
  await admin.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [seat, room, outsider]);
  try {
    await conn2.query('BEGIN');
    await conn2.query('SELECT id FROM space_members WHERE id = $1 FOR UPDATE', [seat]);
    const review = makeService(db1).review(makeCaller(alice), {
      source: sourceIdentity, destination: { kind: 'chat', space_id: room }, title: `Leaving ${run}`, mode: 'source_link',
    });
    try {
      await waitsForLock(conn1);
      const { rowCount } = await conn2.query('DELETE FROM space_members WHERE id = ANY($1::text[])', [[seat, agentSeat]]);
      assert.equal(rowCount, 2, 'the removal goes on to the agent without waiting');
      await conn2.query('COMMIT');
    } catch (error) {
      await conn2.query('ROLLBACK');
      await review.catch(() => undefined);
      throw error;
    }
    const { rows: [{ n }] } = await admin.query(`SELECT count(*)::int AS n FROM space_members sm JOIN org_members om ON om.user_id = sm.user_id
      AND om.org_id = $1 AND om.is_active WHERE sm.space_id = $2`, [org, room]);
    assert.equal((await review).audience.member_count, n, 'the preview counts who is still there');
  } finally {
    await admin.query('DELETE FROM space_members WHERE user_id = $1 OR id = $2', [ownAgent, seat]);
    await admin.query('DELETE FROM org_members WHERE user_id = $1', [ownAgent]);
    await admin.query('DELETE FROM users WHERE id = $1', [ownAgent]);
  }
});

test('who joins while a preview waits for the room is counted in it', { skip }, async () => {
  const input = { source: sourceIdentity, destination: { kind: 'chat' as const, space_id: room }, title: `Joining ${run}`, mode: 'source_link' as const };
  const before = (await makeService(db1).review(makeCaller(alice), input)).audience.member_count;
  try {
    await conn2.query('BEGIN');
    await conn2.query('SELECT id FROM spaces WHERE id = $1 FOR UPDATE', [room]);
    const review = makeService(db1).review(makeCaller(alice), input);
    try {
      await waitsForLock(conn1);
      // One of the workspace, and one who comes into the workspace at the same moment.
      await conn2.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [room, outsider]);
      await comesIn(conn2);
      await conn2.query('COMMIT');
    } catch (error) {
      await conn2.query('ROLLBACK');
      await review.catch(() => undefined);
      throw error;
    }
    assert.equal((await review).audience.member_count, before + 2);
  } finally {
    await admin.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [room, outsider]);
    await goesAgain();
  }
});

for (const [kind, destination] of [
  ['a chat', { kind: 'chat', space_id: room }],
  ['a document shared with a room', { kind: 'document', space_id: room }],
] as const) {
  test(`who came in while a transfer into ${kind} waited can be removed while it goes on`, { skip }, async () => {
    const caller = makeCaller(alice);
    const input = { source: sourceIdentity, destination, title: `Came in ${destination.kind} ${run}`, mode: 'source_link' as const };
    const request_id = randomUUID();
    const { review_digest } = await makeService(db1).review(caller, input);
    const sent = await makeService(db1).commit(caller, { ...input, request_id, review_digest });
    let leaving: Promise<unknown> | undefined;
    try {
      await conn2.query('BEGIN');
      await conn2.query('SELECT id FROM spaces WHERE id = $1 FOR UPDATE', [room]);
      // Asked again, a transfer reads who is there twice: at the start, and for what it made.
      let reads = 0;
      const replay = makeService(db1, {
        afterAudience: async () => {
          reads += 1;
          if (reads > 1) return;
          // A removal holds the membership, then the seat, and waits for the room.
          await conn2.query('BEGIN');
          await conn2.query('SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE', [org, newcomer]);
          leaving = conn2.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [room, newcomer]);
          leaving.catch(() => undefined);
          await waitsForLock(conn2);
        },
      }).statusWithSource(caller, request_id);
      try {
        await waitsForLock(conn1);
        await comesIn(conn2);
        await conn2.query('COMMIT');
      } catch (error) {
        await conn2.query('ROLLBACK');
        await replay.catch(() => undefined);
        throw error;
      }
      assert.equal((await replay).result.destination_id, sent.destination_id);
      await leaving;
    } finally {
      await leaving?.catch(() => undefined);
      await conn2.query('ROLLBACK');
      await goesAgain();
    }
  });
}

test('preview, replay, knowledge and document transfers lock the rows they read and keep access checks', { skip }, async () => {
  const callerA = makeCaller(alice);
  const callerGuest = makeCaller(guest);
  const callerOutsider = makeCaller(outsider);

  // Helper: run an operation on db1, pause at the chosen hook, run lock probes on conn2, then resume.
  async function whilePaused<T>(
    runOp: (pause: () => Promise<void>) => Promise<T>,
    probe: () => Promise<void>,
  ): Promise<T> {
    let signalPaused!: () => void;
    let releasePause!: () => void;
    const paused = new Promise<void>((resolve) => { signalPaused = resolve; });
    const resume = new Promise<void>((resolve) => { releasePause = resolve; });
    let fired = false;
    const op = runOp(async () => {
      if (fired) return;
      fired = true;
      signalPaused();
      await resume;
    });
    await Promise.race([paused, op]);
    assert.equal(fired, true, 'the operation came to the place where it is held');
    try {
      await probe();
    } finally {
      releasePause();
    }
    return op;
  }

  // 1. Chat preview holds membership (SHARE), seat (SHARE) and room (UPDATE).
  const chatInput = {
    source: sourceIdentity,
    destination: { kind: 'chat' as const, space_id: room },
    title: `Chat preview ${run}`,
    mode: 'source_link' as const,
  };
  const chatReview = await whilePaused(
    (pause) => makeService(db1, { afterAudience: pause }).review(callerA, chatInput),
    async () => {
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, [org, alice]), true, 'chat preview locks membership');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM space_members WHERE space_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, [room, alice]), true, 'chat preview locks seat');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM spaces WHERE id = $1 FOR SHARE NOWAIT`, [room]), true, 'chat preview locks room FOR UPDATE');
    },
  );

  // 2. Chat commit + replay (statusWithSource) holds membership, seat, room (UPDATE) and message (SHARE).
  const chatReq = randomUUID();
  const chatCreated = await makeService(db1).commit(callerA, { ...chatInput, request_id: chatReq, review_digest: chatReview.review_digest });
  const chatReplay = await whilePaused(
    (pause) => makeService(db1, { afterVisibleResult: pause }).statusWithSource(callerA, chatReq),
    async () => {
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, [org, alice]), true, 'chat replay locks membership');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM space_members WHERE space_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, [room, alice]), true, 'chat replay locks seat');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM spaces WHERE id = $1 FOR SHARE NOWAIT`, [room]), true, 'chat replay locks room FOR UPDATE');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM messages WHERE id = $1 FOR UPDATE NOWAIT`, [chatCreated.destination_id]), true, 'chat replay locks message');
    },
  );
  assert.equal(chatReplay.result.replayed, true);
  assert.equal(chatReplay.result.destination_id, chatCreated.destination_id);

  // 3. Knowledge preview holds membership, seat and room (FOR SHARE, not FOR UPDATE), leaves the account free, and commits + replays cleanly.
  const knowledgeInput = {
    source: sourceIdentity,
    destination: { kind: 'knowledge' as const, space_id: room, type: 'fact' as const },
    title: `Knowledge entry ${run}`,
    mode: 'source_link' as const,
  };
  const knowledgeReview = await whilePaused(
    (pause) => makeService(db1, { afterAudience: pause }).review(callerA, knowledgeInput),
    async () => {
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT`, [alice]), false, 'knowledge preview leaves the account free');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, [org, alice]), true, 'knowledge preview locks membership');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM space_members WHERE space_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, [room, alice]), true, 'knowledge preview locks seat');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM spaces WHERE id = $1 FOR UPDATE NOWAIT`, [room]), true, 'knowledge preview locks room FOR SHARE');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM spaces WHERE id = $1 FOR SHARE NOWAIT`, [room]), false, 'knowledge preview does not over-lock room FOR UPDATE');
    },
  );
  const knowledgeReq = randomUUID();
  const knowledgeCreated = await makeService(db1).commit(callerA, { ...knowledgeInput, request_id: knowledgeReq, review_digest: knowledgeReview.review_digest });
  assert.equal(knowledgeCreated.destination_kind, 'knowledge');
  const knowledgeReplay = await whilePaused(
    (pause) => makeService(db1, { afterVisibleResult: pause }).statusWithSource(callerA, knowledgeReq),
    async () => {
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM wiki_pages WHERE id = $1 FOR UPDATE NOWAIT`, [knowledgeCreated.destination_id]), true, 'knowledge replay locks wiki page');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM spaces WHERE id = $1 FOR UPDATE NOWAIT`, [room]), true, 'knowledge replay locks room');
    },
  );
  assert.equal(knowledgeReplay.result.replayed, true);

  // 4. Document (private and space) preview locks membership (+ seat + room for space), commits and replays.
  const privateDocInput = {
    source: sourceIdentity,
    destination: { kind: 'document' as const, space_id: null },
    title: `Private doc ${run}`,
    mode: 'source_link' as const,
  };
  const privateDocReview = await whilePaused(
    (pause) => makeService(db1, { afterAudience: pause }).review(callerA, privateDocInput),
    async () => {
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, [org, alice]), true, 'private doc preview locks membership');
    },
  );
  const privateDocReq = randomUUID();
  const privateDocCreated = await makeService(db1).commit(callerA, { ...privateDocInput, request_id: privateDocReq, review_digest: privateDocReview.review_digest });
  assert.equal(privateDocCreated.destination_kind, 'document');
  const privateDocReplay = await whilePaused(
    (pause) => makeService(db1, { afterVisibleResult: pause }).statusWithSource(callerA, privateDocReq),
    async () => {
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM documents WHERE id = $1 FOR UPDATE NOWAIT`, [privateDocCreated.destination_id]), true, 'document replay locks document');
    },
  );
  assert.equal(privateDocReplay.result.replayed, true);

  const spaceDocInput = {
    source: sourceIdentity,
    destination: { kind: 'document' as const, space_id: room },
    title: `Space doc ${run}`,
    mode: 'source_link' as const,
  };
  await whilePaused(
    (pause) => makeService(db1, { afterAudience: pause }).review(callerA, spaceDocInput),
    async () => {
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM space_members WHERE space_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, [room, alice]), true, 'space doc preview locks seat');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM spaces WHERE id = $1 FOR UPDATE NOWAIT`, [room]), true, 'space doc preview locks room FOR SHARE');
      assert.equal(await probeLockBlocked(conn2, `SELECT id FROM spaces WHERE id = $1 FOR SHARE NOWAIT`, [room]), false, 'space doc preview does not over-lock room FOR UPDATE');
    },
  );

  // 5. Org note audience excludes guests, and access denials remain intact on held rows.
  const orgNoteReview = await makeService(db1).review(callerA, {
    source: sourceIdentity,
    destination: { kind: 'note' as const, visibility: 'org' as const, space_id: null },
    title: `Org note ${run}`,
    mode: 'source_link' as const,
  });
  // Active non-guest members: alice, bob, outsider (guest and inactive excluded).
  assert.equal(orgNoteReview.audience.member_count, 3);

  const svc = makeService(db1);
  await assert.rejects(svc.review(callerGuest, chatInput), /APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED/, 'guest denied chat');
  await assert.rejects(svc.review(callerGuest, privateDocInput), /APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED/, 'guest denied document');
  await assert.rejects(svc.review(makeCaller(inactive), chatInput), /APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED/, 'inactive member denied chat');
  await assert.rejects(svc.review(callerOutsider, chatInput), /APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED/, 'non-member denied chat');
  await assert.rejects(svc.review(callerOutsider, knowledgeInput), /APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED/, 'non-member denied knowledge');
  await assert.rejects(svc.review(callerA, { ...chatInput, destination: { kind: 'chat', space_id: publicUnseatedRoom } }), /APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED/, 'unseated public room denied');
  await assert.rejects(svc.review(callerA, { ...chatInput, destination: { kind: 'chat', space_id: archivedRoom } }), /APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED/, 'archived room denied');
  await assert.rejects(svc.review(callerA, { ...chatInput, destination: { kind: 'chat', space_id: foreignRoom } }), /APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED/, 'other-org room denied');
});

test('public chat preview counts all workspace readers plus joined guests, refuses pre-update approvals, and detects new readers', { skip }, async () => {
  const callerB = makeCaller(bob);
  const svc = makeService(db1);
  const chatInput = {
    source: sourceIdentity,
    destination: { kind: 'chat' as const, space_id: publicUnseatedRoom },
    title: `Public chat ${run}`,
    mode: 'source_link' as const,
  };
  const knowledgeInput = {
    source: sourceIdentity,
    destination: { kind: 'knowledge' as const, space_id: publicUnseatedRoom, type: 'fact' as const },
    title: `Public knowledge ${run}`,
    mode: 'source_link' as const,
  };

  // Only bob joined publicUnseatedRoom, but alice, bob, and outsider are active non-guest members who can read it (3); guest is excluded until joining.
  const reviewBefore = await svc.review(callerB, chatInput);
  assert.equal(reviewBefore.audience.member_count, 3, 'public chat counts all active non-guest workspace members');
  // Knowledge scoped to a space is still read by space members only.
  const knowledgeReview = await svc.review(callerB, knowledgeInput);
  assert.equal(knowledgeReview.audience.member_count, 1, 'space-scoped knowledge counts joined space members only');

  // A waiting approval signed with the pre-update identity (joined space members only) is refused and writes nothing.
  const { rows: [spaceRow] } = await admin.query('SELECT id, name, is_archived AS archived FROM spaces WHERE id = $1', [publicUnseatedRoom]);
  const { rows: activeRows } = await admin.query(
    `SELECT sm.id, sm.user_id, sm.joined_at, om.app_run_authorization_version AS version
     FROM space_members sm JOIN org_members om ON om.org_id = $1 AND om.user_id = sm.user_id AND om.is_active = true
     WHERE sm.space_id = $2 ORDER BY sm.id`,
    [org, publicUnseatedRoom],
  );
  const snap = makeSnapshot(callerB);
  const legacyDigest = appIntegrationSourceDigest([
    'deft.app_integration_destination_review.v1',
    callerB.org_id, callerB.user_id, callerB.kind, callerB.principal_id,
    chatInput,
    { publication: snap.publication, authority_identity: snap.authority.identity, resource: snap.resource },
    { space: spaceRow, members: activeRows.map((m) => ({ ...m, joined_at: new Date(m.joined_at).toISOString() })) },
  ]);
  const { rows: [beforeLegacy] } = await admin.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM messages WHERE space_id = $1',
    [publicUnseatedRoom],
  );
  await assert.rejects(
    svc.commit(callerB, { ...chatInput, request_id: randomUUID(), review_digest: legacyDigest }),
    /APP_INTEGRATION_DESTINATION_REVIEW_CHANGED/,
    'waiting pre-update approval for a public room must be refused as changed',
  );
  const { rows: [afterLegacy] } = await admin.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM messages WHERE space_id = $1',
    [publicUnseatedRoom],
  );
  assert.equal(afterLegacy.count, beforeLegacy.count, 'refused pre-update public-room approval writes nothing');

  // A fresh approval for the public room goes through cleanly.
  const freshSent = await svc.commit(callerB, { ...chatInput, request_id: randomUUID(), review_digest: reviewBefore.review_digest });
  assert.equal(freshSent.destination_kind, 'chat');

  // Adding a guest to the public room raises the preview count from 3 to 4.
  await admin.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [publicUnseatedRoom, guest]);
  try {
    const withGuest = await svc.review(callerB, chatInput);
    assert.equal(withGuest.audience.member_count, 4, 'public chat includes a guest once joined');
    // A new active member joining the workspace invalidates a review taken before they arrived.
    await admin.query("INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $1 || '@test.local', 'New Reader', 'human', false)", [newcomer]);
    await admin.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)", [org, newcomer]);
    try {
      await assert.rejects(
        svc.commit(callerB, { ...chatInput, request_id: randomUUID(), review_digest: withGuest.review_digest }),
        /APP_INTEGRATION_DESTINATION_REVIEW_CHANGED/,
        'new workspace member reading the public room invalidates stale review',
      );
      const afterJoin = await svc.review(callerB, chatInput);
      assert.equal(afterJoin.audience.member_count, 5);
    } finally {
      await goesAgain();
    }
  } finally {
    await admin.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [publicUnseatedRoom, guest]);
  }
});

test('task preview counts only people who can see the task, excludes hidden guests, and keeps waiting pre-update approvals working', { skip }, async () => {
  const callerA = makeCaller(alice);
  const svc = makeService(db1);
  const projectId = randomUUID();
  const linkedRoom = randomUUID();
  const linkedGuest = randomUUID();
  await admin.query(
    `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`,
    [linkedGuest, `to-${run}-${linkedGuest}@test.local`, `Linked Guest ${run}`],
  );
  await admin.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'guest', true)`,
    [org, linkedGuest],
  );
  await admin.query(
    `INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES ($1, $2, 'project room', 'private', false, $3)`,
    [linkedRoom, org, alice],
  );
  await admin.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $1, $3)`,
    [linkedRoom, alice, linkedGuest],
  );
  await admin.query(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Preview Project', 'PRV', $3)`,
    [projectId, org, alice],
  );
  await admin.query(
    `INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`,
    [projectId, linkedRoom],
  );
  try {
    const taskInput = {
      source: sourceIdentity,
      destination: { kind: 'task' as const, project_id: projectId },
      title: `Preview task ${run}`,
      mode: 'source_link' as const,
      task_details: { status: 'todo' as const, priority: 'p2' as const, assignee_id: bob },
    };
    // Active org members: alice, bob, outsider (3 non-guests) + linkedGuest (in linkedRoom) + guest (cannot open task).
    const review = await svc.review(callerA, taskInput);
    assert.equal(review.audience.member_count, 4, 'task preview excludes guests who cannot open the task');

    // Assigning the task to the outside guest lets that guest see the task -> count rises to 5.
    const assignedReview = await svc.review(callerA, {
      ...taskInput,
      task_details: { ...taskInput.task_details, assignee_id: guest },
    });
    assert.equal(assignedReview.audience.member_count, 5, 'task preview includes a guest assigned to the task');

    // A waiting pre-update approval signed with all active org members still commits cleanly.
    const { rows: allActive } = await admin.query(
      `SELECT id, user_id, app_run_authorization_version AS version FROM org_members WHERE org_id = $1 AND is_active = true ORDER BY id`,
      [org],
    );
    const snap = makeSnapshot(callerA);
    const legacyDigest = appIntegrationSourceDigest([
      'deft.app_integration_destination_review.v1',
      callerA.org_id, callerA.user_id, callerA.kind, callerA.principal_id,
      taskInput,
      { publication: snap.publication, authority_identity: snap.authority.identity, resource: snap.resource },
      { project: { id: projectId, name: 'Preview Project', prefix: 'PRV', lead_id: alice }, members: allActive },
    ]);
    const legacyCreated = await svc.commit(callerA, { ...taskInput, request_id: randomUUID(), review_digest: legacyDigest });
    assert.equal(legacyCreated.destination_kind, 'task');

    // Adding the outside guest to the project's linked space changes who can see the task -> stale new review is denied.
    await admin.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [linkedRoom, guest]);
    await assert.rejects(
      svc.commit(callerA, { ...taskInput, request_id: randomUUID(), review_digest: review.review_digest }),
      /APP_INTEGRATION_DESTINATION_REVIEW_CHANGED/,
      'a guest gaining project access invalidates a stale task review',
    );
    const afterAccess = await svc.review(callerA, taskInput);
    assert.equal(afterAccess.audience.member_count, 5);
  } finally {
    await admin.query('DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)', [projectId]).catch(() => undefined);
    await admin.query('DELETE FROM tasks WHERE project_id = $1', [projectId]).catch(() => undefined);
    await admin.query('DELETE FROM project_spaces WHERE project_id = $1', [projectId]).catch(() => undefined);
    await admin.query('DELETE FROM projects WHERE id = $1', [projectId]).catch(() => undefined);
    await admin.query('DELETE FROM space_members WHERE space_id = $1', [linkedRoom]).catch(() => undefined);
    await admin.query('DELETE FROM spaces WHERE id = $1', [linkedRoom]).catch(() => undefined);
    await admin.query('DELETE FROM org_members WHERE user_id = $1', [linkedGuest]).catch(() => undefined);
    await admin.query('DELETE FROM users WHERE id = $1', [linkedGuest]).catch(() => undefined);
  }
});

test('a task card counts the person a rule of the project hands the new task to', { skip }, async () => {
  const callerA = makeCaller(alice);
  const svc = makeService(db1);
  const [projectId, otherProject] = [randomUUID(), randomUUID()];
  for (const [id, prefix] of [[projectId, 'RCA'], [otherProject, 'RCB']]) {
    await admin.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)', [id, org, `Rules ${prefix}`, prefix, alice]);
  }
  const input = (assignee?: string) => ({
    source: sourceIdentity, destination: { kind: 'task' as const, project_id: projectId }, title: `Ruled task ${run}`, mode: 'source_link' as const,
    task_details: { status: 'todo' as const, priority: 'p2' as const, ...(assignee ? { assignee_id: assignee } : {}) },
  });
  const count = async (assignee?: string) => (await svc.review(callerA, input(assignee))).audience.member_count;
  /** A rule that hands a task to the guest; `project` null means every project. */
  const rule = async (trigger: string, { project = projectId as string | null, active = true, older = false, to = guest } = {}) => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO workflow_rules (id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
       VALUES ($1, $2, 'Hand on', $3, '{}'::jsonb, 'assign_to', $4::jsonb, $5, $6)`,
      [id, org, trigger, JSON.stringify(older ? { user_id: to } : { actions: [{ kind: 'add_comment', template: 'Hello' }, { kind: 'assign_to', user_id: to }] }), alice, active]);
    // One from before the settings has no row there.
    if (!older) await admin.query('INSERT INTO workflow_rule_settings (rule_id, org_id, project_id, saved_by) VALUES ($1, $2, $3, $4)', [id, org, project, alice]);
    return id;
  };
  const noRules = async () => {
    await admin.query('DELETE FROM workflow_rule_settings WHERE org_id = $1', [org]);
    await admin.query('DELETE FROM workflow_rules WHERE org_id = $1', [org]);
  };
  try {
    const [plain, forBob] = [await count(), await count(bob)];
    for (const [name, make, expected] of [
      ['when a task is made', () => rule('task.created'), [1, 1]],
      ['in every project', () => rule('task.created', { project: null }), [1, 1]],
      ['in the older form', () => rule('task.created', { older: true }), [1, 1]],
      ['when a task is given to somebody', () => rule('task.assigned'), [0, 1]],
      ['another project', () => rule('task.created', { project: otherProject }), [0, 0]],
      ['switched off', () => rule('task.created', { active: false }), [0, 0]],
      ['when the status changes', () => rule('task.status_changed'), [0, 0]],
      ['somebody who can open it anyway', () => rule('task.created', { to: outsider }), [0, 0]],
      ['somebody who is no longer active', () => rule('task.created', { to: inactive }), [0, 0]],
    ] as const) {
      await make();
      assert.deepEqual([await count() - plain, await count(bob) - forBob], expected, name);
      await noRules();
    }

    // A rule made after the card was read: it is read again before anything is made.
    const review = await svc.review(callerA, input());
    await rule('task.created');
    await assert.rejects(svc.commit(callerA, { ...input(), request_id: randomUUID(), review_digest: review.review_digest }), /APP_INTEGRATION_DESTINATION_REVIEW_CHANGED/);
    assert.equal((await admin.query('SELECT 1 FROM tasks WHERE project_id = $1', [projectId])).rowCount, 0);
    const again = await svc.review(callerA, input());
    const created = await svc.commit(callerA, { ...input(), request_id: randomUUID(), review_digest: again.review_digest });
    assert.equal(created.destination_kind, 'task');
  } finally {
    await noRules();
    await admin.query("DELETE FROM job_queue WHERE org_id = $1 AND name = 'workflow-execute'", [org]);
    for (const table of ['task_activity', 'tasks', 'projects']) await admin.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]).catch(() => undefined);
  }
});

test('reader-based and pre-update approval identities never collide for tasks or public rooms, and public rooms use the open-room label', { skip }, async () => {
  const callerA = makeCaller(alice);
  const callerB = makeCaller(bob);
  const svc = makeService(db1);
  const projectId = randomUUID();
  const linkedRoom = randomUUID();
  const extraGuest = randomUUID();
  await admin.query(
    `INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES ($1, $2, 'collision room', 'private', false, $3)`,
    [linkedRoom, org, alice],
  );
  await admin.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $1, $3)`,
    [linkedRoom, alice, guest],
  );
  await admin.query(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Collision Project', 'COL', $3)`,
    [projectId, org, alice],
  );
  await admin.query(
    `INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`,
    [projectId, linkedRoom],
  );
  try {
    // ── Task: readers == active org members at approval time (alice, bob, outsider, guest = 4) ──
    const taskInput = {
      source: sourceIdentity,
      destination: { kind: 'task' as const, project_id: projectId },
      title: `Disjoint task ${run}`,
      mode: 'source_link' as const,
      task_details: { status: 'todo' as const, priority: 'p2' as const, assignee_id: bob },
    };
    const newTaskReview = await svc.review(callerA, taskInput);
    assert.equal(newTaskReview.audience.member_count, 4);

    // Unchanged new approval commits cleanly.
    const unchangedNewTask = await svc.commit(callerA, { ...taskInput, request_id: randomUUID(), review_digest: newTaskReview.review_digest });
    assert.equal(unchangedNewTask.destination_kind, 'task');

    // Case 1 (task): new approval taken while all 4 members can read it; then guest loses the project but stays in the org.
    // Readers drop to 3 while org members remain 4 -> new approval MUST NOT match legacy_identity.
    await admin.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [linkedRoom, guest]);
    await assert.rejects(
      svc.commit(callerA, { ...taskInput, request_id: randomUUID(), review_digest: newTaskReview.review_digest }),
      /APP_INTEGRATION_DESTINATION_REVIEW_CHANGED/,
      'new task approval must not fall back to legacy org-members digest when a reader loses project access',
    );
    await admin.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [linkedRoom, guest]);

    // Case 2 (task): pre-update waiting approval covers all 4 org members; unchanged commits cleanly;
    // then a new guest joins the org without project access (org members = 5, readers still = 4) -> old approval MUST fail.
    const { rows: allFour } = await admin.query(
      `SELECT id, user_id, app_run_authorization_version AS version FROM org_members WHERE org_id = $1 AND is_active = true ORDER BY id`,
      [org],
    );
    const snapA = makeSnapshot(callerA);
    const legacyTaskDigest = appIntegrationSourceDigest([
      'deft.app_integration_destination_review.v1',
      callerA.org_id, callerA.user_id, callerA.kind, callerA.principal_id,
      taskInput,
      { publication: snapA.publication, authority_identity: snapA.authority.identity, resource: snapA.resource },
      { project: { id: projectId, name: 'Collision Project', prefix: 'COL', lead_id: alice }, members: allFour },
    ]);
    const unchangedOldTask = await svc.commit(callerA, { ...taskInput, request_id: randomUUID(), review_digest: legacyTaskDigest });
    assert.equal(unchangedOldTask.destination_kind, 'task');

    await admin.query("INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $1 || '@test.local', 'Extra Guest', 'human', false)", [extraGuest]);
    await admin.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'guest', true)", [org, extraGuest]);
    try {
      await assert.rejects(
        svc.commit(callerA, { ...taskInput, request_id: randomUUID(), review_digest: legacyTaskDigest }),
        /APP_INTEGRATION_DESTINATION_REVIEW_CHANGED/,
        'old task approval must not match current readers digest when org membership grows',
      );
    } finally {
      await admin.query('DELETE FROM org_members WHERE user_id = $1', [extraGuest]);
      await admin.query('DELETE FROM users WHERE id = $1', [extraGuest]);
    }

    // ── Public room label vs private room label, and both collision cases ──
    const privChatReview = await svc.review(callerA, {
      source: sourceIdentity,
      destination: { kind: 'chat' as const, space_id: room },
      title: `Private label ${run}`,
      mode: 'source_link' as const,
    });
    assert.equal(privChatReview.audience.label, 'transfer room members', 'private room keeps its label');

    // Seat alice and outsider in publicUnseatedRoom so joined members == readers == [alice, bob, outsider].
    await admin.query(
      'INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $1, $3)',
      [publicUnseatedRoom, alice, outsider],
    );
    try {
      const pubChatInput = {
        source: sourceIdentity,
        destination: { kind: 'chat' as const, space_id: publicUnseatedRoom },
        title: `Disjoint public chat ${run}`,
        mode: 'source_link' as const,
      };
      const newPubReview = await svc.review(callerB, pubChatInput);
      assert.equal(newPubReview.audience.label, 'Everyone who can open public unseated room', 'the card names the room');
      assert.equal(newPubReview.audience.member_count, 3);
      const unchangedNewPub = await svc.commit(callerB, { ...pubChatInput, request_id: randomUUID(), review_digest: newPubReview.review_digest });
      assert.equal(unchangedNewPub.destination_kind, 'chat');

      // Case 1 (public room): new approval taken while readers == joined members (3); a 4th non-guest joins the org (not the room).
      // Readers = 4 while joined members stay 3 -> new approval must fail.
      await admin.query("INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $1 || '@test.local', 'Org Reader', 'human', false)", [newcomer]);
      await admin.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)", [org, newcomer]);
      try {
        await assert.rejects(
          svc.commit(callerB, { ...pubChatInput, request_id: randomUUID(), review_digest: newPubReview.review_digest }),
          /APP_INTEGRATION_DESTINATION_REVIEW_CHANGED/,
          'new public-room approval must not match legacy joined-members digest when org readers grow',
        );
      } finally {
        await goesAgain();
      }

      // Case 2 (public room): even when every reader has joined the room, a pre-update waiting approval
      // signed with joined members is refused as changed and writes nothing.
      const { rows: [spaceRow] } = await admin.query('SELECT id, name, is_archived AS archived FROM spaces WHERE id = $1', [publicUnseatedRoom]);
      const { rows: joinedRows } = await admin.query(
        `SELECT sm.id, sm.user_id, sm.joined_at, om.app_run_authorization_version AS version
         FROM space_members sm JOIN org_members om ON om.org_id = $1 AND om.user_id = sm.user_id AND om.is_active = true
         WHERE sm.space_id = $2 ORDER BY sm.id`,
        [org, publicUnseatedRoom],
      );
      const snapB = makeSnapshot(callerB);
      const legacyPubDigest = appIntegrationSourceDigest([
        'deft.app_integration_destination_review.v1',
        callerB.org_id, callerB.user_id, callerB.kind, callerB.principal_id,
        pubChatInput,
        { publication: snapB.publication, authority_identity: snapB.authority.identity, resource: snapB.resource },
        { space: spaceRow, members: joinedRows.map((m) => ({ ...m, joined_at: new Date(m.joined_at).toISOString() })) },
      ]);
      const { rows: [beforeAllJoined] } = await admin.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM messages WHERE space_id = $1',
        [publicUnseatedRoom],
      );
      await assert.rejects(
        svc.commit(callerB, { ...pubChatInput, request_id: randomUUID(), review_digest: legacyPubDigest }),
        /APP_INTEGRATION_DESTINATION_REVIEW_CHANGED/,
        'pre-update public-room approval is refused even when every reader has joined',
      );
      const { rows: [afterAllJoined] } = await admin.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM messages WHERE space_id = $1',
        [publicUnseatedRoom],
      );
      assert.equal(afterAllJoined.count, beforeAllJoined.count, 'refused pre-update public-room approval writes nothing when all readers joined');
    } finally {
      await admin.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = ANY($2::text[])', [publicUnseatedRoom, [alice, outsider]]);
    }
  } finally {
    await admin.query('DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)', [projectId]).catch(() => undefined);
    await admin.query('DELETE FROM tasks WHERE project_id = $1', [projectId]).catch(() => undefined);
    await admin.query('DELETE FROM project_spaces WHERE project_id = $1', [projectId]).catch(() => undefined);
    await admin.query('DELETE FROM projects WHERE id = $1', [projectId]).catch(() => undefined);
    await admin.query('DELETE FROM space_members WHERE space_id = $1', [linkedRoom]).catch(() => undefined);
    await admin.query('DELETE FROM spaces WHERE id = $1', [linkedRoom]).catch(() => undefined);
  }
});
