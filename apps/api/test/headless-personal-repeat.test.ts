import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { ModuleActorSchema } from '@deft/shared/modules';
import pg from 'pg';
import { db } from '../src/lib/db.js';

// Exercise the real digest, advisory lock, receipt selection and result parser.
// The repository and access decisions are inert. Persistence and real access
// loss are checked separately in module-task-write-parity-db.test.ts.
test('personal link and unlink reauthorize the original task before returning a stored result', async t => {
  const actor = ModuleActorSchema.parse({kind:'human',actor_id:'owner',org_id:'org',role:'owner',
    source:'mcp',scopes:['write:tasks','write:modules']});
  assert.equal(actor.kind,'human');
  const client = 'personal-token:fixture';
  const input = {resource_id:'module_record:record',task_identifier:'GRD-1',idempotency_key:'operation'};
  const calls:string[] = [];
  let visible = true;
  const denied = new Error('access lost');
  const ports = {
    async resolveTaskIdentifier(identifier:string, org:string) {
      assert.deepEqual([identifier,org],['GRD-1','org']);
      calls.push('resolve');
      return 'canonical';
    },
    async preflightModuleRecordTaskMutationWithExecutor(tx:unknown, principal:unknown, task:string, record:string) {
      assert.equal(tx,db);
      assert.equal(principal,actor);
      assert.deepEqual([task,record],['canonical',input.resource_id]);
      calls.push('authorize');
      if (!visible) throw denied;
    },
    async linkModuleRecordToTask() { calls.push('link'); return {link:{edge_id:'edge'},created:true}; },
    async unlinkModuleRecordFromTask() { calls.push('unlink'); return {removed:true}; },
  };
  Object.assign(globalThis,{personalRepeatPorts:ports});
  const hook = registerHooks({resolve(specifier,context,next) {
    if (context.parentURL?.endsWith('/module-task-write-operation.ts') &&
        (specifier === './agent-actions.js' || specifier === './module-task-links.js')) {
      const source = 'export class ModuleTaskLinkError extends Error {}; export const {' +
        Object.keys(ports).join(',') + '} = globalThis.personalRepeatPorts;';
      return {shortCircuit:true,url:'data:text/javascript,' + encodeURIComponent(source)};
    }
    return next(specifier,context);
  }});
  t.after(() => { hook.deregister(); Reflect.deleteProperty(globalThis,'personalRepeatPorts'); });
  const {executeHumanModuleTaskWrite:write} = await import('../src/lib/module-task-write-operation.js');
  const receipts = new Map<string,unknown>();
  let digest = '', current = '';
  t.mock.method(db,'transaction',async (fn:(tx:typeof db)=>Promise<unknown>) => fn(db));
  t.mock.method(pg.Pool.prototype,'query',async ({text}:{text:string}, values:unknown[]) => {
    if (text.includes('pg_advisory_xact_lock')) {
      assert.deepEqual(values,['human-module-task:' + digest]);
      calls.push('lock');
    } else if (text.includes('from "oauth_audit_events"')) {
      assert.deepEqual(values.slice(0,4),['org','owner',client,'mcp_idempotency_result']);
      assert.deepEqual(values.slice(4),[current,digest,1]);
      calls.push('lookup');
      return {rows:receipts.has(digest) ? [[receipts.get(digest)]] : []};
    } else {
      assert.match(text,/insert into "oauth_audit_events"/);
      const record = JSON.parse(String(values[5]));
      assert.equal(record.idempotency_digest,digest);
      assert.equal(receipts.has(digest),false);
      receipts.set(digest,record);
      calls.push('save');
    }
    return {rows:[]};
  });
  for (const operation of ['module_record_task_link','module_record_task_unlink'] as const) {
    current = operation;
    const link = operation === 'module_record_task_link';
    digest = createHash('sha256').update(JSON.stringify(['org','owner',client,operation,input.idempotency_key])).digest('hex');
    const invoke = () => write(operation,actor,input,client);
    const first = await invoke();
    assert.deepEqual(first,{resource_id:input.resource_id,task_id:'canonical',
      ...(link ? {created:true,edge_id:'edge'} : {removed:true})});
    assert.deepEqual(calls.splice(0),['lock','lookup','resolve','authorize',link ? 'link' : 'unlink','save']);
    assert.deepEqual(await invoke(),first);
    assert.deepEqual(calls.splice(0),['lock','lookup','authorize']);
    await assert.rejects(write(operation,actor,{...input,task_identifier:'GRD-2'},client),
      {code:'MODULE_IDEMPOTENCY_CONFLICT'});
    assert.deepEqual(calls.splice(0),['lock','lookup']);
    visible = false;
    await assert.rejects(invoke(),error => error === denied);
    assert.deepEqual(calls.splice(0),['lock','lookup','authorize']);
    visible = true;
    await assert.rejects(write(operation,{...actor,scopes:['write:modules']},input,client),
      {code:'MODULE_SCOPE_REQUIRED'});
    assert.deepEqual(calls,[]);
    assert.equal(receipts.size,link ? 1 : 2);
  }
});
