import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';

const [mode, role, dir] = process.argv.slice(2);
const env = process.env;
const address = new URL(env.DATABASE_URL);
if (env.GITHUB_ACTIONS !== 'true' || env.DEFT_TEST_DATABASE_URL !== env.DATABASE_URL ||
    address.hostname !== '127.0.0.1' || address.port !== '5432' || address.search ||
    !/^\/bench_(seed|base|head)_test$/.test(address.pathname) ||
    !['seed', 'quick', 'small', 'large'].includes(mode)) throw Error('Disposable CI database required');

const key = current => ({ current, keys: { [current]: randomBytes(32).toString('base64') } });
Object.assign(env, {
  DEFT_APPS_ENABLED: 'true', DEFT_APP_RUNS_ENABLED: 'true', DEFT_APP_RUN_APP_ORIGIN_ENABLED: 'true',
  DEFT_APP_RUNTIME_CHANNEL_ENABLED: 'true',
  DEFT_APP_RUN_KEYRINGS: JSON.stringify({ schema_version: 'deft.app_run_keyring.v1',
    run_encryption: key('enc-v1'), receipt_signing: key('sig-v1'), fingerprint: key('fp-v1') }),
});
globalThis.fetch = async () => { throw Error('No outgoing requests'); };

let phase = 'startup';
async function run() {
  const { profiles, seed, credentials, employee } = await import('./fixture.mjs');
  const { closeDb } = await import('../../src/lib/db.ts');
  const fixture = dir + '/fixture.json';
  if (mode === 'seed') {
    phase = 'fixtures';
    writeFileSync(fixture, JSON.stringify(await seed(role)));
    return closeDb();
  }
  if (mode !== 'quick') {
    phase = 'quota';
    const [quota, period] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(' ').map(Number);
    if (quota / period !== (mode === 'small' ? 0.0625 : 0.25)) throw Error('CPU quota');
  }
  const ids = JSON.parse(readFileSync(fixture, 'utf8'));
  phase = 'credentials';
  const tokens = await credentials(ids);
  const { measure } = await import('./observe.mjs');
  const { mcpServerV1Routes } = await import('../../src/routes/mcp-server-v1.ts');
  const app = new Hono().route('/api/mcp/v1', mcpServerV1Routes);
  const save = row => appendFileSync(dir + '/samples.ndjson', JSON.stringify(row) + '\n');
  save({ role, size: profiles[role], mode });
  let serial = 0;
  const catalog = (profile = 'legacy') => ({ name: 'tools/list', profile,
    kind: ['personal', 'employee'].includes(profile) ? 'legacy' : profile });
  const point = { name: 'task_get', kind: 'point', args: () => ({ task_id: ids.task_id }) };
  const list = limit => ({ name: 'list_my_tasks', kind: 'list', args: () => ({ limit }) });
  const search = { name: 'search', kind: 'search', args: () => ({ query: 'Parcel', limit: 5 }) };
  const write = { name: 'task_create', kind: 'write', args: () => ({
    project_id: ids.project_id, title: 'Shipment ' + ++serial, idempotency_key: 'shipment-' + serial,
  }) };
  const digest = { name: 'attention_digest', kind: 'search', args: () => ({ limit: 5 }) };
  const document = { name: 'document_get', kind: 'document', args: () => ({ document_id: ids.document_id }) };
  const critical = [catalog(), point, list(20), search, digest];
  if (role !== 'guest') critical.push(document, write);
  async function sample(tool, stage, concurrency = 1, round = 0) {
    const { name, kind, profile = 'legacy' } = tool;
    const request = { jsonrpc: '2.0', id: 1, method: tool.args ? 'tools/call' : 'tools/list',
      params: tool.args ? { name, arguments: tool.args() } : {} };
    const result = await measure(app, tokens[profile], request);
    save({ stage, name, kind, profile, concurrency, round, request, ...result });
    if (result.timedOut) throw Error('Request timeout');
  }
  phase = 'checks';
  await sample(catalog(), 'cold');
  for (const profile of Object.keys(tokens)) await sample(catalog(profile), 'catalog');
  for (const n of [1, 20, 50]) await sample(list(n), 'growth');
  for (const tool of critical) {
    phase = tool.name;
    await sample(tool, 'warmup');
    if (mode === 'quick') continue;
    for (const concurrency of [1, 4]) {
      for (let round = 1; round <= 3; round++) {
        for (let i = 0; i < 200; i += concurrency) {
          await Promise.all(Array.from({ length: concurrency }, () => sample(tool, 'warm', concurrency, round)));
        }
      }
    }
  }
  // Keep the employee credential out of the OAuth-only timing population.
  phase = 'employee';
  tokens.employee = await employee(ids);
  await sample(catalog('employee'), 'catalog');
  phase = 'effects';
  if (serial) {
    const { db } = await import('../../src/lib/db.ts');
    const { tasks } = await import('@deft/db/schema');
    const { and, eq, like } = await import('drizzle-orm');
    const rows = await db.select({ title: tasks.title }).from(tasks)
      .where(and(eq(tasks.org_id, ids.org_id), eq(tasks.project_id, ids.project_id), like(tasks.title, 'Shipment %')));
    if (rows.length !== serial || new Set(rows.map(row => row.title)).size !== serial) throw Error('Write count');
  }
  await closeDb();
  save({ complete: true, writes: serial });
}

run().then(() => process.exit(0), () => {
  writeFileSync(dir + '/failure.txt', phase);
  process.exit(1);
});
