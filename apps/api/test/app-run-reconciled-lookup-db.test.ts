/**
 * The app-run maintenance job's lookup for a Run's "reconciled" Inbox event
 * (lib/app-run-maintenance-attention.ts findReconciledRunEvent) is bounded by
 * the people holding an Inbox item of that Run, read first:
 *
 * - it finds what the previous lookup (the workspace's events, by source event)
 *   found, for one person, for several people, and nothing when nobody got a
 *   notice or nobody got the reconciled one, and never another workspace's;
 * - the people are read first (by the items' source) and the events
 *   statement holds them, so it is an equality lookup on
 *   attention_event_source_unique (org_id, user_id, source_event_id,
 *   event_type), not a scan of the workspace's events.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/app-run-reconciled-lookup-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { attentionEvents } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { findReconciledRunEvent, reconciledRunEventQuery, reconciledRunRecipients } from '../src/lib/app-run-maintenance-attention.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const otherOrg = randomUUID();
const people = { a: randomUUID(), b: randomUUID(), c: randomUUID() };
const runs = { one: randomUUID(), several: randomUUID(), nobody: randomUUID(), notReconciled: randomUUID(), otherOrgOnly: randomUUID() };
const created: { orgs: string[]; users: string[] } = { orgs: [], users: [] };
let client: pg.Client | undefined;

const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function notice(org: string, userId: string, runId: string, kind: string) {
  const itemId = randomUUID();
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,state,dedupe_key,source_type,source_id,source_event_id,title,last_event_at)
    VALUES($1,$2,$3,$4,'updates','open_unseen',$5,'app_run',$6,$7,'App Run',now())`,
  [itemId, org, userId, `app_run_${kind}`, `app-run:${kind}:${runId}`, runId, `app-run:${runId}:${kind}`]);
  await q(`INSERT INTO attention_events(id,org_id,attention_item_id,user_id,event_type,source_event_id,payload)
    VALUES($1,$2,$3,$4,'source_event',$5,$6)`,
  [randomUUID(), org, itemId, userId, `app-run:${runId}:${kind}`, JSON.stringify({ source_type: 'app_run', source_id: runId })]);
}

/** The lookup as it was before (the workspace's events, by source event and type), every row. */
async function previousRows(org: string, runId: string) {
  const rows = await db.select({ id: attentionEvents.id }).from(attentionEvents).where(and(
    eq(attentionEvents.org_id, org), eq(attentionEvents.source_event_id, `app-run:${runId}:reconciled`),
    eq(attentionEvents.event_type, 'source_event')));
  return rows.map((row) => row.id).sort();
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  for (const [org, name] of [[orgId, 'Run lookup'], [otherOrg, 'Run lookup other']]) {
    await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, name, `run-lookup-${org}`]);
    created.orgs.push(org!);
  }
  for (const [name, id] of Object.entries(people)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    created.users.push(id);
    for (const org of [orgId, otherOrg]) await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), org, id]);
  }
  // One person got the reconciled notice.
  await notice(orgId, people.a, runs.one, 'failure');
  await notice(orgId, people.a, runs.one, 'reconciled');
  // Several people hold items of the Run; two of them got the reconciled notice.
  await notice(orgId, people.a, runs.several, 'unknown_outcome');
  await notice(orgId, people.b, runs.several, 'reconciled');
  await notice(orgId, people.c, runs.several, 'reconciled');
  // Items of the Run, but nobody got the reconciled one.
  await notice(orgId, people.b, runs.notReconciled, 'failure');
  // Another workspace's reconciled notice for a Run id this workspace never had.
  await notice(otherOrg, people.a, runs.otherOrgOnly, 'reconciled');
  // The workspace's other Inbox events, so its slice of the index is the size of a real one: with a few
  // dozen rows a scan of the whole slice costs the planner the same as one lookup per person.
  for (const person of Object.values(people)) {
    const itemId = randomUUID();
    await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,state,dedupe_key,source_type,source_id,title,last_event_at)
      VALUES($1,$2,$3,'test','updates','open_seen',$1,'calendar',$1,'Busy',now())`, [itemId, orgId, person]);
    await q(`INSERT INTO attention_events(id,org_id,attention_item_id,user_id,event_type,source_event_id,payload)
      SELECT gen_random_uuid()::text,$1,$2,$3,'source_event','busy:'||$2||':'||g,'{}'::jsonb FROM generate_series(1,5000) g`,
    [orgId, itemId, person]);
  }
  await q('ANALYZE attention_events');
});

after(async () => {
  if (client) {
    for (const org of created.orgs) {
      await q('DELETE FROM attention_events WHERE org_id=$1', [org]);
      await q('DELETE FROM attention_items WHERE org_id=$1', [org]);
      await q('DELETE FROM org_members WHERE org_id=$1', [org]);
    }
    if (created.users.length) await q('DELETE FROM users WHERE id = ANY($1)', [created.users]);
    if (created.orgs.length) await q('DELETE FROM orgs WHERE id = ANY($1)', [created.orgs]);
    await client.end();
  }
  await closeDb();
});

test('the bounded lookup finds what the previous lookup found: one person, several people, nobody', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const cases: Array<[string, string, string, number]> = [
    ['one person', orgId, runs.one, 1],
    ['several people', orgId, runs.several, 2],
    ['nobody got a notice', orgId, runs.nobody, 0],
    ['notices, but not the reconciled one', orgId, runs.notReconciled, 0],
    ['another workspace\'s notice', orgId, runs.otherOrgOnly, 0],
    ['that workspace itself', otherOrg, runs.otherOrgOnly, 1],
  ];
  for (const [name, org, runId, expected] of cases) {
    const before = await previousRows(org, runId);
    assert.equal(before.length, expected, `${name}: the fixture`);
    const found = await findReconciledRunEvent(db, org, runId);
    assert.equal(Boolean(found), expected > 0, `${name}: found exactly when the previous lookup found`);
    if (found) assert.ok(before.includes(found.id), `${name}: a row the previous lookup found`);
  }
});

async function plan(text: string, params: unknown[]) {
  // No sequential or bitmap scans, so a tiny test table shows which index and conditions
  // the statement lets each side use; the plan on a full-size copy is shown by EXPLAIN there.
  await q('BEGIN');
  try {
    for (const setting of ['enable_seqscan', 'enable_bitmapscan']) await q(`SET LOCAL ${setting} = off`);
    const { rows } = await q(`EXPLAIN (FORMAT JSON) ${text}`, params);
    const nodes: Array<Record<string, unknown>> = [];
    const walk = (node: Record<string, unknown>) => {
      nodes.push(node);
      for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
    };
    walk((rows[0]!['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
    return nodes;
  } finally {
    await q('ROLLBACK');
  }
}

test('the events statement holds the people: an equality lookup on attention_event_source_unique', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const recipients = await reconciledRunRecipients(db, orgId, runs.several);
  assert.deepEqual([...recipients].sort(), [people.a, people.b, people.c].sort(), 'everyone holding an item of the Run');
  assert.deepEqual(await reconciledRunRecipients(db, orgId, runs.nobody), [], 'nobody got a notice: no events lookup at all');

  const { sql: text, params } = reconciledRunEventQuery(db, orgId, runs.several, recipients).toSQL();
  const events = (await plan(text, params)).filter((node) => node['Relation Name'] === 'attention_events');
  assert.equal(events.length, 1);
  const [scan] = events;
  assert.equal(scan!['Index Name'], 'attention_event_source_unique', JSON.stringify(scan));
  const cond = String(scan!['Index Cond'] ?? '');
  for (const column of ['org_id', 'user_id', 'source_event_id', 'event_type']) {
    assert.match(cond, new RegExp(`\\b${column}\\b`), `the index condition holds ${column}: ${cond}`);
  }
});
