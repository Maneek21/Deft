/**
 * What an idle, connected tab costs the database for the two keys the badge
 * keeps: the Needs-you count and the pending approvals queue. The same rows are
 * read for the same idle half hour, at the old cadence (every 15 seconds) and
 * the new one (every 90). Requests, statements and returned rows gate; database
 * time per request is printed for information only.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/speed-inbox-idle-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const run = randomUUID().replace(/-/g, '').slice(0, 10);
const orgId = `speed-idle-org-${run}`;
const viewer = `speed-idle-viewer-${run}`;
const IDLE_SECONDS = 30 * 60;
const OLD_SECONDS = 15;
const NEW_SECONDS = 90;
let client: pg.Client | undefined;
let seeded = false;
const app = new Hono();

const q = (text: string, values: unknown[] = []) => client!.query(text, values);
const hook = (name: string) => readFileSync(new URL(`../../web/src/hooks/${name}.ts`, import.meta.url), 'utf8');

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Speed idle', orgId]);
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Speed viewer','human',false)", [viewer, `${viewer}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), orgId, viewer]);
  for (let i = 0; i < 20; i += 1) {
    await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,metadata,is_read)
      VALUES($1,$2,$3,'system',$4,'idle','{}',false)`, [randomUUID(), orgId, viewer, `Idle ${i}`]);
  }
  for (let i = 0; i < 5; i += 1) {
    await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source)
      VALUES($1,$2,$3,'create_task',$4,'quick','pending','mention')`, [randomUUID(), orgId, viewer, JSON.stringify({ title: `Idle ${i}` })]);
  }
  app.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: orgId, email: `${viewer}@example.test`, role: 'member' } as never);
    await next();
  });
  app.route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes);
  app.route('/api/agent', (await import('../src/routes/agent.js')).agentRoutes);
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'agent_action_approvers', 'agent_actions', 'notifications', 'org_members']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=$1', [viewer]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

type Cost = { requests: number; statements: number; rows: number; dbMs: number[] };

/** `requests` reads of `path`, counting what each sends to Postgres and gets back. */
async function read(path: string, requests: number): Promise<Cost> {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  const cost: Cost = { requests, statements: 0, rows: 0, dbMs: [] };
  let spent = 0;
  proto.query = function (this: unknown, ...args: unknown[]) {
    if (this === client) return original.apply(this, args);
    cost.statements += 1;
    const started = performance.now();
    const done = (result: unknown) => {
      spent += performance.now() - started;
      cost.rows += (result as { rows?: unknown[] } | undefined)?.rows?.length ?? 0;
    };
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      args[args.length - 1] = (error: unknown, result: unknown) => { done(result); last(error, result); };
      return original.apply(this, args);
    }
    return (original.apply(this, args) as Promise<unknown>).then((result) => { done(result); return result; });
  };
  try {
    for (let i = 0; i < requests; i += 1) {
      spent = 0;
      const response = await app.request(path);
      assert.equal(response.status, 200, await response.clone().text());
      cost.dbMs.push(spent);
    }
  } finally {
    proto.query = original;
  }
  return cost;
}

const percentile = (values: number[], share: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * share) - 1]!.toFixed(2);

for (const [name, path] of [['count', '/api/attention?lane=needs_you&limit=1&count_only=1'], ['approvals', '/api/agent/actions/pending']] as const) {
  test(`an idle half hour reads at least 80% less for the ${name} key`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    assert.match(hook('use-inbox-count'), /LIVE_FALLBACK_MS = 90_000;/);
    assert.match(hook('use-pending-approvals'), /latest === null \? 0 : 90_000/);
    // The first read creates the items; an idle tab is long past it.
    await read(path, 1);
    const before = await read(path, IDLE_SECONDS / OLD_SECONDS);
    const after = await read(path, IDLE_SECONDS / NEW_SECONDS);
    for (const key of ['requests', 'statements', 'rows'] as const) {
      assert.ok(before[key] > 0, `${key} were counted`);
      assert.ok(after[key] <= before[key] * 0.2, `${key}: ${before[key]} before, ${after[key]} after`);
      t.diagnostic(`${name} ${key}: ${before[key]} -> ${after[key]}`);
    }
    for (const [label, cost] of [['old', before], ['new', after]] as const) {
      t.diagnostic(`${name} ${label}: database ms per request p50 ${percentile(cost.dbMs, 0.5)}, p95 ${percentile(cost.dbMs, 0.95)}`);
    }
  });
}
