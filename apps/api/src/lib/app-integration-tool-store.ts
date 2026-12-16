import {sql} from 'drizzle-orm';
import {isDeepStrictEqual} from 'node:util';
import {db} from './db.js';
import type {AppRunTransaction} from './app-run-repository.js';
import {IntegrationToolMetadataSchema,IntegrationPreparedLocatorSchema,type IntegrationToolJournalRow,type IntegrationToolMetadata,type IntegrationPreparedLocator} from './app-integration-tool-journal.js';
type Executor=Pick<AppRunTransaction,'execute'>;
type DecisionCheck=(tx:Executor)=>Promise<void>;

// The database form omits optional undefined properties. Compare the same
// representation that the insert serializes, including every persisted pin.
async function originalAttempt(tx:Executor,expected:IntegrationToolMetadata){
 const row=await readIntegrationTool(expected.envelope.request_id,tx,true,true,expected);
 return row?.state==='inflight'&&isDeepStrictEqual(row.metadata,JSON.parse(JSON.stringify(expected)));
}

async function boundedTransaction<T>(work:(tx:Executor)=>Promise<T>){
 return db.transaction(async tx=>{
  // pg_settings reports both in milliseconds. Zero disables the limit.
  // PostgreSQL LEAST ignores NULL, so a stricter existing cap always wins.
  await tx.execute(sql`SELECT set_config('lock_timeout',
    (SELECT least(nullif(setting::int,0),100)::text || 'ms' FROM pg_settings WHERE name='lock_timeout'),true),
    set_config('statement_timeout',
    (SELECT least(nullif(setting::int,0),750)::text || 'ms' FROM pg_settings WHERE name='statement_timeout'),true)`);
  return work(tx);
 });
}

// The check locks the member, grants and contributing authority FOR SHARE
// before comparing a fresh snapshot. Keep those locks and the original
// attempt through commit. The same order applies to terminal completion.
export async function decideIntegrationTool(expected:IntegrationToolMetadata,check:DecisionCheck){
 await boundedTransaction(async tx=>{
  if(!await originalAttempt(tx,expected))throw Error('APP_INTEGRATION_TOOL_JOURNAL_STALE');
  await check(tx);
  if(Math.min(expected.authority_expires_at,expected.caller.access_expires_at,Date.parse(expected.envelope.expires_at))<=Date.now())
   throw Error('APP_INTEGRATION_TOOL_JOURNAL_STALE');
 });
}
export function decodeIntegrationToolRow(raw:Record<string,unknown>):IntegrationToolJournalRow{
 const metadata=IntegrationToolMetadataSchema.parse(raw.context);
 if(!['inflight','completed','indeterminate'].includes(String(raw.state))||raw.request_id!==metadata.envelope.request_id||raw.org_id!==metadata.caller.org_id||raw.owner_user_id!==metadata.caller.user_id
  ||raw.authority_identity!==metadata.authority_identity||raw.input_digest!==metadata.input_digest)throw Error('APP_INTEGRATION_TOOL_JOURNAL_INVALID');
 return {metadata,state:raw.state as IntegrationToolJournalRow['state'],prepared:raw.prepared_locator===null?null:IntegrationPreparedLocatorSchema.parse(raw.prepared_locator),
  run_id:raw.accepted_run_id as string|null,run_input_digest:raw.accepted_input_digest as string|null,runtime_binding_id:raw.accepted_runtime_binding_id as string|null};
}
function attemptIdentity(expected?:IntegrationToolMetadata){
 return expected?sql`AND context=${JSON.stringify(expected)}::jsonb AND org_id=${expected.caller.org_id}
   AND owner_user_id=${expected.caller.user_id} AND principal_kind=${expected.caller.kind}
   AND principal_id=${expected.caller.principal_id} AND installation_id=${expected.target.installation_id}
   AND authority_identity=${expected.authority_identity} AND input_digest=${expected.input_digest}`:sql``;
}
export async function readIntegrationTool(id:string,tx:Executor=db,lock=false,originalOnly=false,expected?:IntegrationToolMetadata){
 const guard=originalOnly?sql`AND revision=1 AND state='inflight' AND prepared_locator IS NULL AND accepted_run_id IS NULL`:sql``;
 const locking=lock?(originalOnly?sql`FOR UPDATE NOWAIT`:sql`FOR UPDATE`):sql``;
 const result=await tx.execute(sql`SELECT * FROM app_integration_data_invocations WHERE request_id=${id} AND context->>'kind'='tool' ${guard} ${attemptIdentity(expected)} ${locking}`);
 return result.rows[0]?decodeIntegrationToolRow(result.rows[0]):null;
}
export async function beginIntegrationTool(raw:IntegrationToolMetadata){
 const m=IntegrationToolMetadataSchema.parse(raw);
 const result=await db.execute(sql`INSERT INTO app_integration_data_invocations(request_id,org_id,owner_user_id,installation_id,principal_kind,principal_id,purpose,authority_identity,authority_expires_at,operation,input_digest,context,state,revision,expires_at)
 VALUES(${m.envelope.request_id},${m.caller.org_id},${m.caller.user_id},${m.target.installation_id},${m.caller.kind},${m.caller.principal_id},${'tool_'+m.envelope.tool_operation},${m.authority_identity},${new Date(m.authority_expires_at)},${'tool:'+m.envelope.tool_key},${m.input_digest},${JSON.stringify(m)}::jsonb,'inflight',1,${new Date(m.envelope.expires_at)}) ON CONFLICT(request_id) DO NOTHING RETURNING request_id`);
 return result.rows.length===1;
}
export async function finishIntegrationTool(id:string,state:'completed'|'indeterminate',prepared:IntegrationPreparedLocator|null=null,expected?:IntegrationToolMetadata,check?:DecisionCheck){
 if(prepared)IntegrationPreparedLocatorSchema.parse(prepared);
 if(expected){
  if(id!==expected.envelope.request_id)throw Error('APP_INTEGRATION_TOOL_JOURNAL_STALE');
  return boundedTransaction(async tx=>{
   if(!await originalAttempt(tx,expected))throw Error('APP_INTEGRATION_TOOL_JOURNAL_STALE');
   if(state==='completed'){
    if(!check)throw Error('APP_INTEGRATION_TOOL_JOURNAL_STALE');
    await check(tx);
    if(Math.min(expected.authority_expires_at,expected.caller.access_expires_at,Date.parse(expected.envelope.expires_at))<=Date.now())
      throw Error('APP_INTEGRATION_TOOL_JOURNAL_STALE');
   }
   await finishAttempt(tx,id,state,prepared,expected);
  });
 }
 return finishAttempt(db,id,state,prepared);
}
async function finishAttempt(tx:Executor,id:string,state:'completed'|'indeterminate',prepared:IntegrationPreparedLocator|null,expected?:IntegrationToolMetadata){
 const match=expected?sql`AND revision=1 AND prepared_locator IS NULL AND accepted_run_id IS NULL
   ${state==='completed'?sql`AND authority_expires_at>clock_timestamp() AND expires_at>clock_timestamp()`:sql``}
   ${attemptIdentity(expected)}`:sql``;
 const result=await tx.execute(sql`UPDATE app_integration_data_invocations SET state=${state},prepared_locator=${prepared?JSON.stringify(prepared):null}::jsonb,revision=revision+1,updated_at=clock_timestamp() WHERE request_id=${id} AND state='inflight' AND context->>'kind'='tool' ${match} RETURNING request_id`);
 if(result.rows.length!==1)throw Error('APP_INTEGRATION_TOOL_JOURNAL_STALE');
}
