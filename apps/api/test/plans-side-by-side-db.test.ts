/**
 * Plans that change records of apps at the same moment.
 *
 * A plan holds an advisory lock, and so a connection of the small advisory
 * pool, for as long as it runs; each step that changes a record of an app
 * takes a lock of its own inside it. That inner lock must not need a second
 * connection of the pool: two plans at once each held one and waited for the
 * other's for ever, and everything else that uses the pool waited with them.
 *
 * Every wait here ends after 20 seconds, and the connections of a standstill
 * are then ended, so a regression fails these tests instead of hanging them.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/plans-side-by-side-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test as nodeTest } from 'node:test';
import pg from 'pg';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { closeDb } from '../src/lib/db.js';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { executePlan, type PlanEvent } from '../src/lib/agent-plans.js';
import { createModuleRecord, humanModuleActor, installBundledModule, updateModuleInstallation } from '../src/lib/module-service.js';
import { MODULE_MCP_WRITE_TOOLS } from '../src/lib/mcp-tools/modules.js';
import { deliverNativeMention, nativeContentHash, publishNativeMentions } from '../src/lib/native-mentions.js';
import { agentMayChangeRecords } from './fixtures/agent-may-change-records.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const databaseUrl = safeTestDatabaseUrl();
const test = databaseUrl ? nodeTest : nodeTest.skip;
const LIMIT_MS = 20_000;
const mentionsBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;

let client: pg.Client;
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;
let manifestDigest = '';

before(async () => {
  if (!databaseUrl) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  f = await createNativeMentionFixture();
  // An agent that changes records without asking first.
  await client.query(`UPDATE agent_employees SET trust_level = 'standard' WHERE id = $1`, [f.employeeId]);
  await agentMayChangeRecords(f.orgId, f.employeeId);
  const owner = humanModuleActor({ orgId: f.orgId, userId: f.ownerId, role: 'owner' });
  manifestDigest = (await installBundledModule(owner, 'contacts')).manifest_digest;
  await updateModuleInstallation(owner, 'contacts', { agent_access: 'write' });
});

after(async () => {
  if (!databaseUrl) return;
  if (mentionsBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = mentionsBefore;
  try {
    if (f) {
      for (const table of ['agent_plans', 'attention_events', 'attention_items', 'action_receipts', 'module_mutation_receipts',
        'agent_action_approvers', 'agent_actions', 'module_record_relations', 'module_records', 'module_versions',
        'module_installations', 'native_mention_deliveries', 'cross_references', 'audit_log']) {
        await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [f.orgId]);
      }
      await cleanupNativeMentionFixture(f);
    }
  } finally {
    await client.end();
    await closeDb();
  }
});

/** Every work's outcome, or a failure once they stood still for 20 seconds (and then their connections are ended). */
async function allWithin<T>(works: Array<Promise<T>>, label: string): Promise<T[]> {
  const settled = Promise.allSettled(works);
  let timer: NodeJS.Timeout | undefined;
  const stood = await Promise.race([
    settled.then(() => false),
    new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), LIMIT_MS); }),
  ]);
  clearTimeout(timer);
  if (stood) {
    // Works still in the pool's queue take the freed connections next, so once is not enough.
    const ending = setInterval(() => { void endAdvisoryConnections().catch(() => undefined); }, 100);
    await Promise.race([settled, new Promise((resolve) => { setTimeout(resolve, 5_000); })]);
    clearInterval(ending);
    assert.fail(`${label}: not all finished within ${LIMIT_MS} ms`);
  }
  return (await settled).map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

const endAdvisoryConnections = () => client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
  WHERE datname = current_database() AND application_name = 'deft-advisory'`);

/** Advisory locks kept by the pool's connections now: none once all work is done. */
async function locksHeld(): Promise<number> {
  return (await client.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid)
    WHERE l.locktype = 'advisory' AND a.datname = current_database() AND a.application_name = 'deft-advisory'`)).rows[0].n;
}

const recordParams = (name: string) => ({
  module_id: 'com.deft.contacts', collection_key: 'contacts', data: { name }, relations: {},
  expected_manifest_digest: manifestDigest, idempotency_key: `side-${name.replaceAll(' ', '-')}`,
});
type Step = { id: string; tool: string; params: Record<string, unknown>; depends_on?: string[] };
const createStep = (name: string): Step => ({ id: 'write', tool: 'module_record_create', params: recordParams(name) });

async function plan(steps: Step[]): Promise<string> {
  const id = randomUUID();
  await client.query(`INSERT INTO agent_plans (id, org_id, user_id, title, steps, status, current_step, context)
    VALUES ($1, $2, $3, 'Side by side', $4::jsonb, 'approved', 0, '{}'::jsonb)`,
  [id, f.orgId, f.ownerId, JSON.stringify(steps.map((step) => ({ description: step.id, status: 'pending', ...step })))]);
  return id;
}

async function run(planId: string): Promise<PlanEvent[]> {
  const events: PlanEvent[] = [];
  await executePlan(planId, f.orgId, f.ownerId, (event) => events.push(event));
  return events;
}

const planRow = async (id: string) => (await client.query('SELECT status, error, steps FROM agent_plans WHERE id = $1', [id])).rows[0];
const recordsNamed = async (names: string[]) => (await client.query(
  `SELECT data->>'name' AS name FROM module_records WHERE org_id = $1 AND is_deleted = false AND data->>'name' = ANY($2::text[]) ORDER BY 1`,
  [f.orgId, names])).rows.map((row) => row.name);

async function assertPlansCreated(plans: string[], names: string[]) {
  for (const id of plans) {
    const row = await planRow(id);
    assert.equal(row.status, 'completed', JSON.stringify(row));
  }
  assert.deepEqual(await recordsNamed(names), [...names].sort());
  assert.equal(await locksHeld(), 0);
}

for (const count of [2, 4]) {
  test(`${count} plans that each create a record of an app at the same moment all finish`, async () => {
    const names = Array.from({ length: count }, () => `Together ${randomUUID()}`);
    const plans = await Promise.all(names.map((name) => plan([createStep(name)])));
    await allWithin(plans.map(run), `${count} plans`);
    await assertPlansCreated(plans, names);
  });
}

test('a mention and an agent\'s record change waiting beside two such plans finish too', async () => {
  const names = Array.from({ length: 3 }, () => `Beside ${randomUUID()}`);
  const plans = await Promise.all(names.slice(0, 2).map((name) => plan([createStep(name)])));

  const messageId = randomUUID();
  const content = `${nativeMentionToken(nativeMentionRef('person', f.samId))} look`;
  await client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [messageId, f.orgId, f.publicSpaceId, f.ownerId, content]);
  await publishNativeMentions({ orgId: f.orgId, userId: f.ownerId }, { kind: 'message', id: messageId }, nativeContentHash(content));
  const delivery = async () => (await client.query(
    'SELECT id, status FROM native_mention_deliveries WHERE org_id = $1 AND recipient_user_id = $2', [f.orgId, f.samId])).rows;
  const [pending] = await delivery();
  assert.equal(pending?.status, 'pending');

  const slug = (await client.query('SELECT slug FROM agent_employees WHERE id = $1', [f.employeeId])).rows[0].slug as string;
  const { relations: _none, ...agentParams } = recordParams(names[2]!);
  const results = await allWithin<unknown>([
    ...plans.map(run),
    deliverNativeMention(f.orgId, pending.id),
    MODULE_MCP_WRITE_TOOLS.module_record_create!({ ...agentParams, caller_employee_slug: slug },
      { org_id: f.orgId, employee_id: f.employeeId, employee_slug: slug, trust_level: 'standard' }),
  ], 'two plans, a mention and a record change');
  const change = results[3] as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(change.isError, true, change.content[0]?.text);
  assert.equal((await delivery())[0]?.status, 'delivered');
  await assertPlansCreated(plans, names);
});

test('two plans at once that ask for approval of a record change, their approvals at once, and the plans going on', async () => {
  const names = Array.from({ length: 2 }, () => `Reviewed ${randomUUID()}`);
  await client.query(`UPDATE orgs SET trust_level = 'conservative' WHERE id = $1`, [f.orgId]);
  try {
    const plans = await Promise.all(names.map((name) => plan([
      createStep(name), { id: 'after', tool: 'list_projects', params: {}, depends_on: ['write'] },
    ])));
    await allWithin(plans.map(run), 'two plans asking for approval');
    const { rows: waiting } = await client.query(
      `SELECT id, approval_status FROM agent_actions WHERE plan_id = ANY($1::text[]) ORDER BY id`, [plans]);
    assert.deepEqual(waiting.map((row) => row.approval_status), ['pending', 'pending']);
    assert.deepEqual(await recordsNamed(names), []);

    const decided = await allWithin(waiting.map((row) => approveAction(row.id, f.ownerId)), 'two approvals');
    assert.deepEqual(decided.map((result) => result.status), ['approved', 'approved']);
    assert.deepEqual(await recordsNamed(names), [...names].sort());

    await client.query(`UPDATE agent_plans SET status = 'approved' WHERE id = ANY($1::text[])`, [plans]);
    await allWithin(plans.map(run), 'two plans going on');
    await assertPlansCreated(plans, names);
  } finally {
    await client.query(`UPDATE orgs SET trust_level = 'standard' WHERE id = $1`, [f.orgId]);
  }
});

test('two plans at once that propose many records, and two that link a record to a task, all go on', async () => {
  const bulk = await Promise.all([0, 1].map((n) => plan([{ id: 'write', tool: 'module_record_bulk_create', params: {
    module_id: 'com.deft.contacts', collection_key: 'contacts', expected_manifest_digest: manifestDigest,
    rows: [{ data: { name: `Many ${n} ${randomUUID()}` } }], idempotency_key: `side-bulk-${randomUUID()}`,
  } }])));
  await allWithin(bulk.map(run), 'two bulk proposals');
  for (const id of bulk) {
    const row = await planRow(id);
    assert.equal(row.steps[0].status, 'waiting_approval', JSON.stringify(row));
  }

  const owner = humanModuleActor({ orgId: f.orgId, userId: f.ownerId, role: 'owner' });
  const links = await Promise.all([0, 1].map(async () => {
    const { relations: _none, ...input } = recordParams(`Linked ${randomUUID()}`);
    const created = await createModuleRecord(owner, input);
    return plan([{ id: 'write', tool: 'module_record_task_link', params: {
      resource_id: created.record!.resource_id, task_identifier: f.taskId, idempotency_key: `side-link-${randomUUID()}`,
    } }]);
  }));
  await allWithin(links.map(run), 'two task links');
  for (const id of links) {
    const row = await planRow(id);
    assert.equal(row.status, 'completed', JSON.stringify(row));
  }
  assert.equal(await locksHeld(), 0);
});
