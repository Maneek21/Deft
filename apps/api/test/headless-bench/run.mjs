import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { catalogPages } from '../../../../scripts/headless-bench/verify.mjs';
import { Hono } from 'hono';

const [mode, role, dir] = process.argv.slice(2);
const round = Number(process.argv[5]);
const env = process.env;
const address = new URL(env.DATABASE_URL);
if (env.GITHUB_ACTIONS !== 'true' || env.DEFT_TEST_DATABASE_URL !== env.DATABASE_URL ||
    address.hostname !== '127.0.0.1' || address.port !== '5432' || address.search ||
    !/^\/bench_(seed|base|head)_test$/.test(address.pathname) ||
    !['seed', 'quick', 'small', 'large'].includes(mode)) throw Error('Disposable CI database required');

const key = current => ({ current, keys: { [current]: randomBytes(32).toString('base64') } });
Object.assign(env, {
  DEFT_APP_PRIVATE_STATE_ENABLED:'true', DEFT_APP_ATTACHMENT_BROKER_ENABLED:'true',
  DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED:'true', DEFT_APP_OWNER_CONNECTIONS_ENABLED:'true',
  DEFT_APP_EXPERIENCE_RESOURCE_EXPOSURE_ENABLED:'true', DEFT_PUBLIC_URL:'https://host.example',
  DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED:'true', DEFT_APP_PRIVATE_SHARING_ENABLED:'true', DEFT_APP_PRIVATE_MCP_ENABLED:'true',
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
  let cpu = null;
  if (mode !== 'quick') {
    phase = 'quota';
    const [quota, period] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(' ').map(Number);
    cpu = { quota, period };
    if (quota / period !== (mode === 'small' ? 0.0625 : 0.25)) throw Error('CPU quota');
  }
  const ids = JSON.parse(readFileSync(fixture, 'utf8'));
  phase = 'credentials';
  const tokens = await credentials(ids, round);
  const { measure } = await import('./observe.mjs');
  const { mcpServerV1Routes } = await import('../../src/routes/mcp-server-v1.ts');
  const app = new Hono().route('/api/mcp/v1', mcpServerV1Routes);
  const save = row => appendFileSync(dir + '/samples.ndjson', JSON.stringify(row) + '\n');
  if (round === 1) save({ role, size: profiles[role], mode, cpu,
    boundary:'Hono route through response body, database outside CPU quota' });
  const startSerial = (round - 1) * 401;
  let serial = startSerial;
  const receipts = new Map();
  const catalog = (profile = 'legacy') => ({ name: 'tools/list', profile,
    kind: ['personal', 'employee','unrelated','contributed'].includes(profile) ? 'legacy' : profile });
  const point = { name: 'task_get', kind: 'point', args: () => ({ task_id: ids.task_id }) };
  const list = limit => ({ name: 'list_my_tasks', kind: 'list', args: () => ({ limit }) });
  const search = { name: 'search', kind: 'search', args: () => ({ query: 'Parcel update', limit: 5 }) };
  const write = { name: 'task_create', kind: 'write', args: () => ({
    project_id: ids.project_id, title: 'Shipment ' + ++serial, idempotency_key: 'shipment-' + serial,
  }) };
  const digest = { name: 'attention_digest', kind: 'search', args: () => ({ limit: 5 }) };
  const document = { name: 'document_get', kind: 'document', args: () => ({ document_id: ids.document_id }) };
  const critical = [catalog(), point, list(20), search, digest];
  if (role !== 'guest') critical.push(document, write);

  async function batch(tool, stage, concurrency = 1) {
    const { name, kind, profile = 'legacy' } = tool;
    const requests = Array.from({length:concurrency}, () => ({
      jsonrpc:'2.0', id:1, method:tool.args ? 'tools/call' : 'tools/list',
      params:tool.args ? { name, arguments:tool.args() } : {},
    }));
    // No response logging, projection, parsing or disk activity while a sibling is timed.
    const results = await Promise.all(requests.map(req => measure(app,tokens[profile],req)));
    const all = results.map(first => [first]);
    if (!tool.args) {
      for (const [i,first] of results.entries()) {
        if (first.timedOut || first.status !== 200) continue;
        try {
          all[i] = await catalogPages(cursor => cursor === undefined ? first :
            measure(app,tokens[profile],{...requests[i],params:{cursor}}));
        } catch {
          save({ stage,name,kind,profile,concurrency,round,request:requests[i],pages:[first] });
          throw Error('Catalog incomplete');
        }
      }
    }
    for (const [i,pages] of all.entries()) {
      const request = requests[i];
      save({ stage,name,kind,profile,concurrency,round,request,pages });
      if (pages.some(p => p.timedOut)) throw Error('Timeout');
      if (tool === write) {
        const payload = JSON.parse(JSON.parse(pages[0].wire).result.content[0].text);
        receipts.set(request.params.arguments.title, { id:payload.id, number:payload.number });
      }
    }
  }
  phase = 'checks';
  if (round === 1) {
    await batch(catalog(), 'cold');
    for (const profile of Object.keys(tokens)) await batch(catalog(profile),'catalog');
    for (const n of [1,20,50]) await batch(list(n),'growth');
  }
  for (const tool of critical) {
    phase = tool.name;
    await batch(tool,'warmup');
    if (mode === 'quick') continue;
    for (const concurrency of [1,4]) {
      for (let i = 0; i < 200; i += concurrency) await batch(tool,'warm',concurrency);
    }
  }
  const last = mode === 'quick' || round === 3;
  let checks;
  if (last) {
    phase = 'access';
    const { verifyAccess, verifyPrivate } = await import('./access.mjs');
    checks = await verifyAccess(app,ids,tokens);
    if (mode === 'quick') {
      phase = 'contributions';
      const { contributions } = await import('./contributions.mjs');
      Object.assign(tokens, await contributions(ids, profiles[role].apps, dir + '/registry.json'));
      await batch(catalog('unrelated'),'catalog');
      await batch(catalog('contributed'),'catalog');
      phase = 'private';
      Object.assign(checks, await verifyPrivate(app));
    }
    phase = 'employee';
    tokens.employee = await employee(ids);
    await batch(catalog('employee'),'catalog');
  }
  phase = 'effects';
  const { db } = await import('../../src/lib/db.ts');
  const { tasks } = await import('@deft/db/schema');
  const { and, eq, like } = await import('drizzle-orm');
  const rows = await db.select().from(tasks)
    .where(and(eq(tasks.org_id, ids.org_id),like(tasks.title,'Shipment %')));
  const writes = role === 'guest' ? 0 : serial;
  if (rows.length !== writes || new Set(rows.map(row => row.title)).size !== writes ||
      rows.some(row => row.project_id !== ids.project_id || row.created_by !== ids.user_id || row.is_deleted ||
        row.assignee_id !== null || row.status !== 'backlog' || row.priority !== 'p2') ||
      ![...receipts].every(([title,{id,number}]) => id && rows.some(row =>
        row.title === title && row.id === id && row.number === number))) {
    throw Error('Wrong write effect');
  }
  await closeDb();
  if (last) save({complete:true,writes,checks});
}

run().then(() => process.exit(0), error => {
  const code = /^[A-Z0-9_]{2,48}$/.test(error?.code) ? error.code : 'CHECK_FAILED';
  writeFileSync(dir + '/failure.txt', phase + ' ' + code + '\n');
  process.exit(1);
});
