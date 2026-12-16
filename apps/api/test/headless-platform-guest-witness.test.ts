import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { McpWriteError, throwTaskCreateWitnessFailure } from '../src/lib/mcp-intent.js';
import type { DbTransaction } from '../src/lib/db.js';
import { textResult } from '../src/lib/mcp-tools/types.js';

test('guest task_create witness refusals require the original rollback acknowledgement', async t => {
  const ctx = { org_id:'org', user_id:'actor', role:'guest' as const, scopes:['write:tasks'],
    principal_kind:'oauth' as const, client_id:'client', grant_id:'grant', token_id:'token' };
  const calls: string[] = [];
  let expires = Date.now() + 60_000;
  let mode = '';
  let acknowledge!: () => void;
  const rollbackPending = new Promise<void>(resolve => { acknowledge = resolve; });
  const client = {
    async query({text}: {text:string}) {
      const rows = (values: unknown[]) => ({ rows:values });
      if (text.includes('pg_try_advisory')) {
        calls.push('lock');
        return rows([{acquired:mode !== 'busy'}]);
      }
      if (text.includes('from "org_members"')) {
        calls.push('member');
        return rows([['guest']]);
      }
      if (text.includes('from "oauth_access_tokens"')) {
        calls.push('access');
        return rows([[ctx.scopes,ctx.scopes,new Date(expires).toISOString().slice(0,-1).replace('T',' ')]]);
      }
      if (text.includes('from "native_create_requests"')) {
        calls.push('lookup');
        return rows([]);
      }
      if (text.startsWith('insert into "native_create_requests"')) {
        calls.push('save');
        return rows([]);
      }
      calls.push(text);
      if (text === 'rollback' && mode === 'pending') await rollbackPending;
      if (text === 'rollback' && mode === 'lost rollback' || text === 'commit' && mode === 'lost commit') {
        throw new Error('private acknowledgement details');
      }
      if (text === 'select 1 /* project */' && mode === 'expired') {
        await Promise.resolve();
        t.mock.timers.tick(61_000);
        assert.ok(Date.now() > expires);
      }
      if (text === 'select 1 /* witness */') {
        throw Object.assign(new pg.DatabaseError('private target', 0, 'error'), {
          code: mode === 'other sql' ? '40001' : '55P03',
        });
      }
      return rows([]);
    },
  };
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  Object.assign(globalThis, { witnessDb:drizzle(client as unknown as pg.Client) });
  const hook = registerHooks({resolve(specifier, context, next) {
    const mocks:Record<string,string> = {
      './db.js':'export const db=globalThis.witnessDb',
      '../../db.js':'export const db=globalThis.witnessDb',
      '../../env.js':'export const env={JWT_SECRET:"offline"}',
      '../../public-url.js':'export const mcpResourceUrl=()=>"https://offline.invalid"',
      '../../mcp-token.js':'export class McpAuthError extends Error {}',
    };
    if (context.parentURL?.match(/\/(?:human\/idempotency|mcp-receipts)\.ts$/) && Object.hasOwn(mocks,specifier)) {
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mocks[specifier]!)};
    }
    return next(specifier,context);
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'witnessDb');});
  const {withIdempotency,runUnkeyedTaskCreate} = await import('../src/lib/mcp-tools/human/idempotency.js');
  let previous: unknown;
  let codeReads=0;
  async function effect(tx:DbTransaction):Promise<string> {
    await tx.execute(sql`select 1 /* project */`);
    if (mode === 'lost commit' || mode === 'success' || mode === 'project busy') return 'id';
    if (mode === 'effect busy') throw new McpWriteError('INTENT_BUSY');
    if (mode === 'changing code') throw Object.defineProperty(new McpWriteError('FORBIDDEN'),'code',{
      get:()=>++codeReads===1?'FORBIDDEN':'INTENT_BUSY',
    });
    if (mode === 'validation') throw new McpWriteError('VALIDATION_ERROR');
    if (mode === 'reused') throw previous;
    if (mode === 'forged') throw Object.assign(new McpWriteError('FORBIDDEN'), {code:'ATTEMPT_NOT_APPLIED'});
    if (mode === 'lookalike') throwTaskCreateWitnessFailure(tx,{cause:{code:'55P03'}});
    try { await tx.execute(sql`select 1 /* witness */`); }
    catch (error) {
      if (mode === 'unrelated') throw error;
      if (mode === 'wrong transaction') throwTaskCreateWitnessFailure(Object.create(tx),error);
      try { throwTaskCreateWitnessFailure(tx,error); }
      catch (signal) { previous=signal; throw signal; }
    }
    throw new Error('witness must fail');
  }
  function reset(scenario:string) {
    calls.length=0;
    mode=scenario;
    expires=Date.now()+60_000;
  }
  const busy = ():never => { throw new McpWriteError('INTENT_BUSY'); };
  const keyed = (tool='task_create') => withIdempotency(tool,{idempotency_key:'key'},ctx,async()=>assert.fail(),
    {transaction:{
      compatibility:mode==='history busy'?async()=>busy():'new',
      authorize:async()=>mode==='authorize busy'?busy():true,
      effect,
      project:async()=>mode==='project busy'?busy():textResult('ok'),
    }});
  const neutral = {
    ...textResult('ATTEMPT_NOT_APPLIED: This attempt made no change. Retry with the same input and reuse the key if supplied.',true),
    structuredContent:{code:'ATTEMPT_NOT_APPLIED',retryable:true},
  };
  const start=['begin','lock','member','access'];
  const wait=['select 1 /* project */','select 1 /* witness */','rollback'];
  for (const scenario of ['expired','current']) {
    reset(scenario);
    assert.deepEqual(await keyed(),neutral);
    assert.deepEqual(calls,[...start,'lookup',...wait]);
  }
  for (const scenario of ['reused','lost rollback','other sql','unrelated','lookalike','forged','lost commit','validation','busy','wrong tool','wrong transaction',
    'authorize busy','history busy','effect busy','project busy']) {
    reset(scenario);
    const result=await keyed(scenario==='wrong tool'?'task_update':'task_create');
    const code=scenario==='validation'?'VALIDATION_ERROR':scenario==='busy'?'INTENT_BUSY':'UNKNOWN_COMPLETION';
    assert.deepEqual(result,textResult(code+': '+new McpWriteError(code).message,true),scenario);
    assert.equal(calls.at(-1),'rollback');
    if (scenario==='busy') assert.deepEqual(calls,[...start,'rollback']);
    if (scenario==='lost commit') assert.deepEqual(calls.slice(-3),['save','commit','rollback']);
  }
  reset('pending');
  let settled = false;
  const pending = keyed().finally(()=>{settled=true;});
  await new Promise<void>(resolve=>setImmediate(resolve));
  try {
    assert.deepEqual(calls,[...start,'lookup',...wait]);
    assert.equal(settled,false);
  } finally { acknowledge(); }
  assert.deepEqual(await pending,neutral);
  const unkeyedUnknown={failure:{
    ...textResult('UNKEYED_COMPLETION_UNKNOWN: '+new McpWriteError('UNKEYED_COMPLETION_UNKNOWN').message,true),
    structuredContent:{code:'UNKEYED_COMPLETION_UNKNOWN'},
  }};
  for (const scenario of ['current','expired','lost rollback','lost commit','validation','success']) {
    reset(scenario);
    const run=()=>runUnkeyedTaskCreate(ctx,effect);
    if (scenario==='validation') {
      await assert.rejects(run,e=>e instanceof McpWriteError && e.code==='VALIDATION_ERROR');
      continue;
    }
    const result=await run();
    if (scenario==='success') {
      assert.deepEqual(result,{value:'id'});
      assert.deepEqual(calls,['begin','select 1 /* project */','commit']);
    } else if (scenario==='current' || scenario==='expired') {
      assert.deepEqual(result,{failure:neutral});
      assert.deepEqual(calls,['begin',...wait]);
    } else {
      assert.deepEqual(result,unkeyedUnknown);
    }
  }
  for (const role of ['guest','member','admin','owner'] as const) {
    reset('lost commit');
    assert.deepEqual(await runUnkeyedTaskCreate({...ctx,role},effect),unkeyedUnknown);
    assert.deepEqual(calls,['begin','select 1 /* project */','commit','rollback']);
  }
  reset('changing code');
  assert.deepEqual(await keyed(),textResult('FORBIDDEN: '+new McpWriteError('FORBIDDEN').message,true));
  assert.equal(codeReads,1);
});
