import { createInterface } from 'node:readline';

import { registerHooks } from 'node:module';
import { quota } from './quota.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { finishBatch, validateCatalog, walkCatalogs } from '../../../../scripts/headless-bench/verify.mjs';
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

// Wrap only the route's principal resolver. Keep the original implementation and DB.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '../lib/mcp-token.js' && context.parentURL &&
        new URL(context.parentURL).pathname.endsWith('/routes/mcp-server-v1.ts')) {
      return { url:new URL('./auth-boundary.mjs',import.meta.url).href, shortCircuit:true };
    }
    return next(specifier,context);
  },
});

let phase = 'startup';
async function send(data) {
  await new Promise((resolve,reject)=>process.stdout.write('\n@bench '+JSON.stringify(data)+'\n',
    error=>error?reject(error):resolve()));
}
async function run() {
  const privateFile = dir + '/local.json';
  const registry = dir + '/registry.json';
  const local = mode === 'seed' ? null : JSON.parse(readFileSync(privateFile,'utf8'));
  if (local) {
    env.DEFT_APP_RUN_KEYRINGS = local.keyrings;
    if (local.count) env.DEFT_APP_CONNECTION_HTTP_CONFIG = registry;
  }
  const { profiles, seed, credentials, prepareBlock, employee, historical } = await import('./fixture.mjs');
  const { closeDb } = await import('../../src/lib/db.ts');
  const fixture = dir + '/fixture.json';
  if (mode === 'seed') {
    phase = 'fixtures';
    const ids = await seed(role);
    writeFileSync(fixture, JSON.stringify(ids));
    phase = 'contributions';
    const { contributions } = await import('./contributions.mjs');
    const count = profiles[role].apps;
    const tokens = await contributions(ids,count,registry);
    phase = 'gateway-fixtures';
    const gateways = await historical(ids);
    // Private disposable runner storage only. Never included in results.
    writeFileSync(privateFile,JSON.stringify({count,tokens,gateways,keyrings:env.DEFT_APP_RUN_KEYRINGS}),{mode:0o600});
    return closeDb();
  }
  let cpu = null;
  if (mode !== 'quick') {
    phase = 'quota';
    cpu = quota(mode);
    await send({cpu});
    if (!cpu.valid) throw Error('CPU quota');
  }
  phase = 'fixture-read';
  const ids = JSON.parse(readFileSync(fixture, 'utf8'));
  phase = 'credentials';
  const tokens = Object.assign(await credentials(ids, round),local.tokens);
  phase = 'loader';
  const { measure } = await import('./observe.mjs');
  const { mcpTokenVerificationCacheForTests:cache } = await import('../../src/lib/mcp-token.ts');
  const { mcpServerV1Routes } = await import('../../src/routes/mcp-server-v1.ts');
  const app = new Hono().route('/api/mcp/v1', mcpServerV1Routes);
  Object.assign(tokens,local.gateways);
  tokens.gatewayMiss = randomBytes(32).toString('base64url');
  const receipts = new Map();
  const commands = createInterface({input:process.stdin,crlfDelay:Infinity});
  await send({ready:true});
  const input=commands[Symbol.asyncIterator]();
  for (;;) {
    const {done,value:line}=await input.next();
    if (done) break;
    const {id,op,profile,requests,reset,prepare,deadline} = JSON.parse(line);
    if (op==='finish') {
      phase='effects';
      await verifyEffects(ids,receipts,role==='guest'?0:mode==='quick'?1:401*round);
      await closeDb();
      await send({id,complete:true});
      return;
    }
    if (op==='permissions') {
      phase='access';
      const { verifyAccess,verifyPrivate } = await import('./access.mjs');
      const probes=[];
      const save=probe=>probes.push(probe);
      // Pause at both edges so setup and web controls cannot enter RPC counts.
      async function boundary(probe,edge) {
        await send({id,probe,edge});
        const ack=JSON.parse((await input.next()).value);
        if (ack.id!==id || ack.probe!==probe || ack.edge!==edge) throw Error('Permission boundary');
      }
      async function around(probe,work) {
        await boundary(probe,'start');
        const result=await work();
        await boundary(probe,'end');
        return result;
      }
      const checks=await verifyAccess(app,ids,tokens,save,around);
      phase='private';
      Object.assign(checks,await verifyPrivate(app,save,around));
      tokens.employee=await employee(ids);
      await send({id,probes,checks});
      continue;
    }
    phase='requests';
    const expires=performance.now()+deadline;
    if (reset) cache.clear();
    if (prepare) await prepareBlock(ids.org_id,tokens,profile);
    const before = cache.stats();
    const pages=await finishBatch(id,requests,async req=>{
      const first=await measure(app,tokens[profile],req,deadline);
      const group=req.method==='tools/list' && profile!=='gatewayMiss'
        ? (await walkCatalogs([first],(_,cursor,left)=>measure(app,tokens[profile],{...req,params:{cursor}},left),expires))[0]
        : [first];
      return group;
    },send,(group,index)=>{
      const req=requests[index];
      const first=group[0];
      if (req.method==='tools/list' && profile!=='gatewayMiss' && first.status===200) validateCatalog(group);
      if (req.params.name==='task_create') {
        const payload=JSON.parse(JSON.parse(first.wire).result.content[0].text);
        receipts.set(req.params.arguments.title,{id:payload.id,number:payload.number});
      }
    });
    const after = cache.stats();
    await send({id,pages,comparisons:{gateway:after.gateway_compares-before.gateway_compares,
      prefix:after.prefix_compares-before.prefix_compares}});
  }
  throw Error('Incomplete session');
}

async function verifyEffects(ids,receipts,writes) {
  const { db } = await import('../../src/lib/db.ts');
  const { tasks } = await import('@deft/db/schema');
  const { and, eq, like } = await import('drizzle-orm');
  const rows = await db.select().from(tasks)
    .where(and(eq(tasks.org_id, ids.org_id),like(tasks.title,'Shipment %')));
  rows.sort((a,b)=>a.number-b.number);
  if (rows.some((row,i)=>row.number !== ids.firstWrite+i) || rows.length !== writes || new Set(rows.map(row => row.title)).size !== writes ||
      rows.some(row => row.project_id !== ids.project_id || row.created_by !== ids.user_id || row.is_deleted ||
        row.assignee_id !== null || row.status !== 'backlog' || row.priority !== 'p2') ||
      ![...receipts].every(([title,{id,number}]) => id && rows.some(row =>
        row.title === title && row.id === id && row.number === number))) {
    throw Error('Wrong write effect');
  }
}

run().then(()=>process.exit(0),async error=>{
  const code = error?.code==='BENCH_TIMEOUT' ? 67 : ['EROFS','EACCES'].includes(error?.code) ? 70 : {startup:51,fixtures:52,contributions:53,'gateway-fixtures':54,quota:55,
    'fixture-read':56,credentials:57,loader:58,access:59,private:60,effects:61,requests:62}[phase] ?? 63;
  if (mode!=='seed') await send({failure:code}).catch(()=>{});
  process.exit(code);
});
