import { isDeepStrictEqual } from 'node:util';
import {AppError} from './app-errors.js';
import {createHash,randomUUID} from 'node:crypto';
import {and,eq,isNull,sql} from 'drizzle-orm';
import {canonicalAppDataJson} from '@deft/app-kit/core';
import {AppIntegrationToolsDeclarationSchema,parseAppIntegrationToolDeclaredInput,type AppIntegrationToolDeclaration} from '../../../../packages/app-kit/src/app-integration-tools.js';
import type {VerifiedToolExecution,InstalledProgress} from './app-integration-tool-runtime.js';
import type {AppIntegrationToolCaller} from './app-integration-tool-authority.js';
import type {IntegrationToolMetadata} from './app-integration-tool-journal.js';
import type {AppRunTransaction} from './app-run-repository.js';
import type {directDeployment} from './headless-platform-deployment.js';
type Deployment=Awaited<ReturnType<typeof directDeployment>>;

export type InstalledToolCaller={kind:'personal_mcp'|'defty';org_id:string;user_id:string;token_id?:string;employee_id?:string;conversation_id?:string};
export type InstalledToolSchema={name:string;description:string;inputSchema:Record<string,unknown>;annotations:{readOnlyHint:boolean}};
type Candidate={installation_id:string;account_ref:string;declaration:AppIntegrationToolDeclaration};
type Availability={installation:string;reason:'registry_unavailable'};
export class InstalledRegistryUnavailable extends Error {
  constructor(){super('APP_REGISTRY_UNAVAILABLE');}
}
function infrastructureFailure(error:unknown){
  const cause=error instanceof Error&&error.cause instanceof Error?error.cause:error;
  return error instanceof AppError&&error.status===503&&error.code==='APP_CONNECTION_PROFILE_UNAVAILABLE'
    ||cause instanceof Error&&'severity' in cause&&typeof cause.severity==='string'&&'code' in cause
      &&['08000','08003','08006','53300','57014','57P01'].includes(String(cause.code));
}
const unavailable=()=>Error('APP_INSTALLED_TOOL_UNAVAILABLE');
const writeOperations=new Set(['record_create','record_save','prepare_action','prepare_resource_action','prepare_record_mirror']);
export function installedToolIsWrite(declaration:AppIntegrationToolDeclaration){return declaration.data_operations.some(operation=>writeOperations.has(operation));}

// A shared schema is presentation only. Never expose a representative account.
function sameDeclaration(group:readonly Candidate[]){
 const first=group[0]!;
 return group.every(row=>row.installation_id===first.installation_id&&isDeepStrictEqual(row.declaration,first.declaration));
}
function compatible(group:readonly Candidate[]){
 const first=group[0]!;
 return new Set(group.map(row=>row.account_ref)).size===group.length
   && sameDeclaration(group)
   && (group.length===1||!!first.declaration.account_input_key||
     (first.declaration.mode==='catalog'&&!installedToolIsWrite(first.declaration)));
}
export function uniqueInstalledTools(candidates:readonly Candidate[],reserved:Iterable<string>=[],kind:InstalledToolCaller['kind']='personal_mcp'){
 const blocked=new Set(reserved),byName=new Map<string,Candidate[]>();
 for(const candidate of candidates){const name=candidate.declaration.key;if(blocked.has(name))continue;const group=byName.get(name)??[];group.push(candidate);byName.set(name,group);}
 return [...byName.values()].filter(kind==='defty'?sameDeclaration:compatible)
  .map(([first])=>({installation_id:first!.installation_id,declaration:first!.declaration})).sort((a,b)=>a.declaration.key.localeCompare(b.declaration.key));
}

/** Preserve the previous deterministic input identity for lost-ACK retries.
 * Installation/account are additionally immutable journal target pins; a hash
 * collision with another target is refused by executeIntegrationTool, not rebound. */
export function installedToolRequestId(actor:AppIntegrationToolCaller,declaration:AppIntegrationToolDeclaration,input:Record<string,unknown>){
 if(!installedToolIsWrite(declaration))return randomUUID();
 const identity={org_id:actor.org_id,user_id:actor.user_id,principal_kind:actor.kind,principal_id:actor.principal_id};
 const bytes=createHash('sha256').update(canonicalAppDataJson({identity,name:declaration.key,input})).digest();bytes[6]=(bytes[6]!&15)|64;bytes[8]=(bytes[8]!&63)|128;const h=bytes.subarray(0,16).toString('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}

async function actorFor(caller:InstalledToolCaller):Promise<AppIntegrationToolCaller>{
 if(!caller.org_id||!caller.user_id)throw unavailable();
 if(caller.kind==='personal_mcp'){
  if(!caller.token_id)throw unavailable();
  const [{db},{mcpTokens}]=await Promise.all([import('./db.js'),import('@deft/db/schema')]);
  const [token]=await db.select().from(mcpTokens).where(and(eq(mcpTokens.org_id,caller.org_id),eq(mcpTokens.user_id,caller.user_id),eq(mcpTokens.id,caller.token_id),eq(mcpTokens.principal_kind,'human'),isNull(mcpTokens.revoked_at)));
  if(!token||!token.user_id||token.agent_employee_id)throw unavailable();
  return {kind:'personal_mcp',org_id:token.org_id,user_id:token.user_id,principal_id:token.id,authorization_version:token.app_run_authorization_version,access_expires_at:Date.now()+300000};
 }
 if(caller.kind!=='defty'||!caller.employee_id||!caller.conversation_id)throw unavailable();
 return {kind:'defty',org_id:caller.org_id,user_id:caller.user_id,principal_id:caller.user_id,employee_id:caller.employee_id,conversation_id:caller.conversation_id,access_expires_at:Date.now()+300000};
}

type Target = { action_key?:string; resource_binding_id?:string; installation_id:string; account_ref:string; store_key:string; operation:string };

// Per request only. Never share a result with another caller or a later list.
export async function checkAccounts<T extends Target, R>(inputs: T[], check: (input:T) => Promise<R>) {
  const keys = inputs.map(row => JSON.stringify([row.installation_id,row.account_ref,row.store_key,row.operation,row.resource_binding_id,row.action_key]));
  const queue = new Map(inputs.map((row,i) => [keys[i]!,row] as const)).entries();
  const results = new Map<string,R>();
  async function worker() {
    for (const [key,row] of queue) {
      // No pinned error proves a denial specific to this target.
      // In particular, APP_ACCESS_DENIED also means overflow or caller denial.
      results.set(key,await check(row));
    }
  }
  await Promise.all([worker(),worker(),worker()]);
  return keys.map(key => results.get(key));
}

// Only parsed, immutable manifest data is reusable. The key includes content,
// not just IDs. A fill is synchronous, so it cannot complete after invalidation.
const manifests = new Map<string, AppIntegrationToolDeclaration[]>();
let retainedBytes = 0;
export function catalogDeclarations(revision: unknown, raw: unknown, approved: unknown) {
  const bytes = JSON.stringify([revision,raw,approved]);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const cached = manifests.get(digest);
  if (cached) return structuredClone(cached);
  const parsed = AppIntegrationToolsDeclarationSchema.safeParse(raw);
  if (!parsed.success || !isDeepStrictEqual(parsed.data,approved)) return [];
  const size = Buffer.byteLength(bytes);
  if (size <= 256 * 1024) {
    if (manifests.size >= 256 || retainedBytes + size > 4 * 1024 * 1024) {
      manifests.clear();
      retainedBytes = 0;
    }
    manifests.set(digest,structuredClone(parsed.data));
    retainedBytes += size;
  }
  return parsed.data;
}

// The original attempt is already locked. Acquire the exact positive group
// without waiting on a revoker, then compare a new statement snapshot. A
// concurrent UPDATE of any of these rows must wait until our COMMIT.
async function lockDecisionRows(tx:Pick<AppRunTransaction,'execute'>,actor:AppIntegrationToolCaller,ids:string[]){
  if(actor.kind!=='personal_mcp'||!ids.length)throw unavailable();
  const locked=await tx.execute(sql`WITH member_lock AS MATERIALIZED (
      SELECT org_id,user_id FROM org_members WHERE org_id=${actor.org_id} AND user_id=${actor.user_id}
        AND is_active AND role<>'guest' FOR SHARE NOWAIT
    ), grant_lock AS MATERIALIZED (
      SELECT g.* FROM member_lock m JOIN app_integration_principal_grants g
        ON g.org_id=m.org_id AND g.owner_user_id=m.user_id
      WHERE g.principal_id=${actor.principal_id} AND g.principal_kind='personal_mcp'
        AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp() AND g.id=ANY(${sql.param(ids)}::uuid[])
      ORDER BY g.id FOR SHARE OF g NOWAIT
    )
    SELECT g.id,
    ARRAY(SELECT q.session_id FROM app_connection_sessions q
      WHERE q.org_id=c.org_id AND q.owner_user_id=c.owner_user_id
        AND (q.record->'scope'->>'resource_binding_id'=b.id OR q.record->'upgrade'->'source'->>'session_id'=c.session_id)
      ORDER BY q.session_id FOR SHARE NOWAIT) AS custody,
    ARRAY(SELECT f.session_id FROM app_connection_forms f
      WHERE f.org_id=c.org_id AND f.owner_user_id=c.owner_user_id
        AND (f.session_id=c.session_id OR f.record->'source'->>'session_id'=c.session_id) ORDER BY f.session_id FOR SHARE NOWAIT) AS forms,
    ARRAY(SELECT k.session_id FROM app_connection_consent_continuations k
      WHERE k.org_id=c.org_id AND k.owner_user_id=c.owner_user_id
        AND (k.session_id=c.session_id OR k.source_session_id=c.session_id) ORDER BY k.session_id FOR SHARE NOWAIT) AS continuations,
    ARRAY(SELECT rb.id FROM app_runtime_bindings rb WHERE rb.org_id=g.org_id AND rb.app_installation_id=i.id
      AND (rb.runtime_registration_id=r.id OR rb.owner_resource_binding_id=b.id) ORDER BY rb.id FOR SHARE NOWAIT) AS runtime
    FROM grant_lock g
    JOIN users u ON u.id=g.owner_user_id
    JOIN mcp_tokens t ON t.org_id=g.org_id AND t.id=g.principal_id AND t.user_id=g.owner_user_id AND t.revoked_at IS NULL
    JOIN app_installations i ON i.org_id=g.org_id AND i.id=g.installation_id
    JOIN app_versions v ON v.org_id=i.org_id AND v.id=i.active_version_id
    JOIN app_grant_snapshots s ON s.org_id=i.org_id AND s.id=i.active_grant_snapshot_id
    JOIN app_resource_bindings b ON b.org_id=g.org_id AND b.id=g.resource_binding_id AND b.owner_user_id=g.owner_user_id
    JOIN app_runtime_registrations r ON r.org_id=b.org_id AND r.id=b.runtime_registration_id
    JOIN app_owner_connection_admissions a ON a.org_id=r.org_id AND a.id=r.owner_connection_admission_id
    JOIN org_members op ON op.org_id=r.org_id AND op.user_id=r.operator_user_id
    JOIN users operator_user ON operator_user.id=op.user_id
    JOIN capability_provider_snapshots p ON p.org_id=b.org_id AND p.id=b.provider_snapshot_id
    JOIN app_connection_sessions c ON c.org_id=g.org_id AND c.owner_user_id=g.owner_user_id
      AND c.record->'scope'->>'installation_id'=i.id AND c.record->'scope'->>'resource_binding_id'=b.id
      AND c.record->'account'->>'account_ref'=g.account_ref AND c.record->>'state'='connected'
    ORDER BY g.id FOR SHARE OF u,t,i,v,s,b,r,a,op,operator_user,p,c NOWAIT`);
  if(!isDeepStrictEqual(locked.rows.map(row=>String(row.id)).sort(),ids.sort()))throw unavailable();
}

type RegisterDisclosure = (check:()=>Promise<void>)=>void;
async function candidatesFor(actor:AppIntegrationToolCaller, requested?: string, reserved: Iterable<string> = [],notices=new Set<string>(),register?:RegisterDisclosure) {
  const [{db},{getAppIntegrationDataGateway}] = await Promise.all([import('./db.js'),import('./app-integration-runtime-gateway.js')]);
  const blocked = new Set(reserved);
  // Read installation, exact effective snapshot, membership and grant together.
  // Re-read after live gateway checks so a concurrent change discards the fill.
  const current = (executor:Pick<AppRunTransaction,'execute'>=db) => executor.execute(sql`
    WITH custody AS MATERIALIZED (
      SELECT c.record->'scope'->>'installation_id' AS installation_id,
        jsonb_agg(jsonb_build_array(c.session_id,c.revision,c.record->'account'->>'account_ref',
          c.record->'scope'->>'resource_binding_id',c.record->>'state',c.xmin::text) ORDER BY c.session_id) AS sessions
      FROM app_connection_sessions c
      WHERE c.org_id=${actor.org_id} AND c.owner_user_id=${actor.user_id} AND c.record->>'state'='connected'
      GROUP BY c.record->'scope'->>'installation_id'
    ), owner_apps AS MATERIALIZED (
      SELECT DISTINCT installation_id FROM app_integration_principal_grants
      WHERE org_id=${actor.org_id} AND owner_user_id=${actor.user_id}
        AND principal_kind=${actor.kind} AND principal_id=${actor.principal_id}
    ), owner_bindings AS MATERIALIZED (
      SELECT id,xmin::text AS revision,runtime_registration_id,provider_snapshot_id FROM app_resource_bindings
      WHERE org_id=${actor.org_id} AND owner_user_id=${actor.user_id} AND app_installation_id IN (SELECT installation_id FROM owner_apps)
    ), registrations AS MATERIALIZED (
      SELECT id,xmin::text AS revision,operator_user_id,owner_connection_admission_id FROM app_runtime_registrations
      WHERE org_id=${actor.org_id} AND id IN (SELECT runtime_registration_id FROM owner_bindings)
    ), revisions AS (
      SELECT 'binding' AS kind,id::text,revision FROM owner_bindings
      UNION ALL SELECT 'registration',id::text,revision FROM registrations
      UNION ALL SELECT 'admission',id::text,xmin::text FROM app_owner_connection_admissions
        WHERE org_id=${actor.org_id} AND id IN (SELECT owner_connection_admission_id FROM registrations)
      UNION ALL SELECT 'provider',id::text,xmin::text FROM capability_provider_snapshots
        WHERE org_id=${actor.org_id} AND id IN (SELECT provider_snapshot_id FROM owner_bindings)
      UNION ALL SELECT 'operator',user_id::text,xmin::text FROM org_members
        WHERE org_id=${actor.org_id} AND user_id IN (SELECT operator_user_id FROM registrations)
      UNION ALL SELECT 'identity',id::text,jsonb_build_array(kind,is_agent)::text FROM users
        WHERE id IN (SELECT operator_user_id FROM registrations)
      UNION ALL SELECT 'version',id::text,xmin::text FROM app_versions
        WHERE org_id=${actor.org_id} AND installation_id IN (SELECT installation_id FROM owner_apps)
      UNION ALL SELECT 'snapshot',id::text,xmin::text FROM app_grant_snapshots
        WHERE org_id=${actor.org_id} AND app_installation_id IN (SELECT installation_id FROM owner_apps)
      UNION ALL SELECT 'runtime',id::text,xmin::text FROM app_runtime_bindings
        WHERE org_id=${actor.org_id} AND app_installation_id IN (SELECT installation_id FROM owner_apps)
      UNION ALL SELECT 'grant',id::text,xmin::text FROM app_integration_principal_grants
        WHERE org_id=${actor.org_id} AND owner_user_id=${actor.user_id}
          AND principal_kind=${actor.kind} AND principal_id=${actor.principal_id}
      UNION ALL SELECT 'registry',id::text,xmin::text FROM audit_log WHERE org_id=${actor.org_id}
        AND action IN ('app.upgrade_continuity.registration','app.upgrade_continuity.authorized','app.upgrade_continuity_trust_changed')
      UNION ALL SELECT 'session',session_id::text,xmin::text FROM app_connection_sessions
        WHERE org_id=${actor.org_id} AND owner_user_id=${actor.user_id}
      UNION ALL SELECT 'form',session_id::text,jsonb_build_array(revision,xmin::text)::text FROM app_connection_forms
        WHERE org_id=${actor.org_id} AND owner_user_id=${actor.user_id}
      UNION ALL SELECT 'continuation',session_id::text,jsonb_build_array(revision,xmin::text)::text FROM app_connection_consent_continuations
        WHERE org_id=${actor.org_id} AND owner_user_id=${actor.user_id}
    ), fingerprints AS (
      SELECT encode(sha256(convert_to(jsonb_build_array(kind,id,revision)::text,'UTF8')),'hex') AS digest
      FROM revisions
    ), changes AS MATERIALIZED (
      SELECT
        -- Fixed aggregate state. Include every row, even superseded proof and custody.
        (SELECT jsonb_build_array(count(*),
          sum(('x'||substr(digest,1,16))::bit(64)::bigint),
          sum(('x'||substr(digest,17,16))::bit(64)::bigint),
          sum(('x'||substr(digest,33,16))::bit(64)::bigint),
          sum(('x'||substr(digest,49,16))::bit(64)::bigint))::text FROM fingerprints) AS versions,
        ${actor.kind==='defty'?sql`(
          SELECT jsonb_agg(jsonb_build_array(e.xmin::text,sp.xmin::text,sm.xmin::text,participant.id,
              participant.kind,participant.is_agent) ORDER BY participant.id)
          FROM agent_employees e JOIN spaces sp ON sp.org_id=e.org_id AND sp.id=${actor.conversation_id}
            AND sp.type='dm' AND NOT sp.is_archived
          JOIN space_members sm ON sm.space_id=sp.id JOIN users participant ON participant.id=sm.user_id
          WHERE e.org_id=${actor.org_id} AND e.id=${actor.employee_id} AND e.is_active
            AND e.slug='defty-system' AND e.runtime_kind='defty_system' AND e.is_byoa=false
          HAVING count(*)=2 AND bool_or(participant.id=${actor.user_id} AND participant.kind='human')
            AND bool_or(participant.id=e.user_id AND participant.kind='agent' AND participant.is_agent)
        )`:sql`true`} AS caller_state
    )
    SELECT (b.id IS NOT NULL AND (b.consent_lifetime='until_revoked' OR b.consent_expires_at>clock_timestamp()) AND r.id IS NOT NULL AND a.id IS NOT NULL AND op.user_id IS NOT NULL
      AND r.state='active' AND a.state='active' AND a.revoked_at IS NULL
      AND r.app_installation_id=i.id AND a.app_installation_id=i.id AND a.app_version_id=i.active_version_id
      AND r.app_version_id=i.active_version_id AND r.grant_snapshot_id=i.active_grant_snapshot_id
      AND a.grant_snapshot_id=i.active_grant_snapshot_id AND a.operator_user_id=r.operator_user_id
      AND operator_user.id IS NOT NULL AND p.id IS NOT NULL AND c.sessions IS NOT NULL) AS evidence_present,
      c.sessions,
      r.id AS registration_id,r.runtime_epoch,
      a.snapshot->>'connection_profile_digest' AS reviewed_profile,
      a.snapshot->>'connection_transport_digest' AS reviewed_transport,
      CASE WHEN row_number() OVER (ORDER BY g.id)=1 THEN to_jsonb(changes) END AS authority_versions,
      i.xmin::text AS installation_revision,g.xmin::text AS grant_revision,m.xmin::text AS member_revision,
      b.xmin::text AS binding_revision,r.xmin::text AS registration_revision,a.xmin::text AS admission_revision,
      p.xmin::text AS provider_revision,op.xmin::text AS operator_revision, u.kind,u.is_agent,operator_user.is_agent AS operator_agent, operator_user.kind AS operator_kind,
      g.org_id, g.owner_user_id, g.principal_id, g.principal_kind, g.id, g.revision, g.installation_id, g.account_ref, g.store_key, g.operations,
      g.resource_binding_id, i.lifecycle_epoch, i.grant_epoch, i.active_version_id, i.active_grant_snapshot_id,
      m.role, m.app_run_authorization_version AS membership_revision, t.scopes,t.app_run_authorization_version,
      v.manifest->'integration_tools' AS tools, s.canonical_snapshot->'integration_tools' AS approved
    FROM app_integration_principal_grants g
    JOIN app_installations i ON i.org_id=g.org_id AND i.id=g.installation_id
    JOIN app_versions v ON v.org_id=i.org_id AND v.id=i.active_version_id
    JOIN app_grant_snapshots s ON s.org_id=i.org_id AND s.id=i.active_grant_snapshot_id
      AND s.app_installation_id=i.id AND s.app_version_id=v.id AND s.snapshot_kind='effective'
    JOIN org_members m ON m.org_id=g.org_id AND m.user_id=g.owner_user_id AND m.is_active
    JOIN users u ON u.id=m.user_id AND u.kind='human'
    LEFT JOIN app_resource_bindings b ON b.org_id=g.org_id AND b.owner_user_id=g.owner_user_id
      AND b.id=g.resource_binding_id AND b.app_installation_id=i.id AND b.state='active'
      AND b.app_version_id=i.active_version_id AND b.grant_snapshot_id=i.active_grant_snapshot_id
    LEFT JOIN app_runtime_registrations r ON r.org_id=b.org_id AND r.id=b.runtime_registration_id
    LEFT JOIN app_owner_connection_admissions a ON a.org_id=r.org_id AND a.id=r.owner_connection_admission_id
    LEFT JOIN org_members op ON op.org_id=r.org_id AND op.user_id=r.operator_user_id AND op.is_active
    LEFT JOIN users operator_user ON operator_user.id=op.user_id
    LEFT JOIN capability_provider_snapshots p ON p.org_id=b.org_id AND p.id=b.provider_snapshot_id
    LEFT JOIN custody c ON c.installation_id=g.installation_id
    CROSS JOIN changes
    LEFT JOIN mcp_tokens t ON t.org_id=g.org_id AND t.user_id=g.owner_user_id AND t.id=g.principal_id
      AND t.revoked_at IS NULL AND t.principal_kind='human' AND t.agent_employee_id IS NULL
    WHERE g.org_id=${actor.org_id} AND g.owner_user_id=${actor.user_id} AND g.principal_kind=${actor.kind}
      AND g.principal_id=${actor.principal_id} AND g.revoked_at IS NULL AND g.expires_at>statement_timestamp()
      AND (b.id IS NULL OR b.consent_lifetime='until_revoked' OR b.consent_expires_at IS NULL OR b.consent_expires_at>statement_timestamp())
      AND changes.caller_state IS NOT NULL AND m.role<>'guest' AND i.state='active' AND i.active_grant_snapshot_kind='effective' AND (${actor.kind} <> 'personal_mcp' OR t.app_run_authorization_version=${actor.authorization_version ?? null})
    ORDER BY g.id`);
  const listing = !requested && actor.kind === 'personal_mcp';
  const {rows} = await current();
  const declared = rows.flatMap(row => {
    const {tools,approved,org_id,installation_id,active_version_id,active_grant_snapshot_id} = row;
    return catalogDeclarations([org_id,installation_id,active_version_id,active_grant_snapshot_id],tools,approved)
      .filter(d => (!requested || requested === d.key) && !blocked.has(d.key) && d.visibility === 'delegated_tools'
        && !(listing&&d.data_operations.includes('prepare_record_mirror'))
        && d.store_key === row.store_key && Array.isArray(row.operations) && row.operations.includes(d.operation))
      .map(declaration => ({ installation_id:String(row.installation_id), account_ref:String(row.account_ref),
        action_key:declaration.action_key, resource_binding_id:String(row.resource_binding_id), store_key:declaration.store_key, operation:declaration.operation, row, declaration }));
  });
  // Only owner-scoped active grants with an effective signed declaration,
  // live caller and one connected binding can establish visible candidates.
  const pending=declared.filter(({row,account_ref,resource_binding_id})=>{
    if(row.evidence_present!==true||!Array.isArray(row.sessions))return false;
    const matches=row.sessions.filter(entry=>Array.isArray(entry)&&entry[2]===account_ref
      && entry[3]===resource_binding_id&&entry[4]==='connected');
    return matches.length===1;
  });
  if(actor.kind!=='defty'&&pending.length!==declared.length)throw unavailable();
  if (!pending.length) return [];
  const gateway = getAppIntegrationDataGateway();
  type Account=Awaited<ReturnType<typeof gateway.toolAccount>>|Awaited<ReturnType<typeof gateway.toolAccounts>>[number];
  type Decision={kind:'verified';account:Account}|{kind:'denied';deadline:number}|{kind:'unavailable'}|{kind:'unknown';error:unknown};
  const failed=(error:unknown):Decision=>infrastructureFailure(error)?{kind:'unavailable'}:{kind:'unknown',error};
  async function batch(){
    const {catalogDenialDeadline,isIntegrationCatalogFailure}=await import('./app-integration-data-postgres.js');
    const input=pending.map(({installation_id,account_ref,store_key,operation}) => ({installation_id,account_ref,store_key,operation}));
    try{
      const accounts=await gateway.toolAccounts(actor,input);
      if(!Array.isArray(accounts)||accounts.length!==pending.length)throw unavailable();
      return pending.map((item,index):Decision=>{
        if(!Object.hasOwn(accounts,index))throw unavailable();
        const account=accounts[index];
        if(account)return {kind:'verified',account};
        if(account===undefined){
          const {installation_id,account_ref,store_key,operation,row}=item;
          const deadline=catalogDenialDeadline(accounts,index,actor,input,{installation_id,account_ref,store_key,operation},row);
          if(deadline!==undefined)return {kind:'denied',deadline};
        }
        return {kind:'unknown',error:unavailable()};
      });
    }catch(error){
      if(isIntegrationCatalogFailure(error))throw error;
      // A whole-batch failure has no positional attribution.
      if(new Set(pending.map(item=>item.installation_id)).size!==1)throw unavailable();
      return pending.map(()=>failed(error));
    }
  }
  const decisions=listing?await batch():await checkAccounts(pending, async ({installation_id,account_ref,store_key,operation,resource_binding_id,declaration}):Promise<Decision> => {
    try{
      const action=requested && actor.kind==='personal_mcp' && declaration.action_key && !declaration.data_operations.includes('prepare_record_mirror')
        ? await (await import('./app-integration-tool-runtime.js')).actionBinding(actor,{installation_id,resource_binding_id},declaration)
        : undefined;
      const account=await gateway.toolAccount(actor,{installation_id,account_ref,store_key},operation,undefined,action);
      if (!account) throw unavailable();
      return {kind:'verified',account};
    }catch(error){return failed(error);}
  });
  let deployment:Deployment|undefined;
  let failure:unknown;
  if(listing&&decisions.some(d=>d?.kind==='verified')){
    try{deployment=await (await import('./headless-platform-deployment.js')).directDeployment();}
    catch(error){failure=error||unavailable();}
  }
  // Compare the complete live snapshot after all account work, including lock waits.
  // No standalone share lock is assumed to survive its statement.
  if (decisions.length!==pending.length || !isDeepStrictEqual(rows,(await current()).rows)) throw unavailable();
  try{
    if(failure)throw failure;
    deployment?.verify();
  }catch(error){
    const {DirectDeploymentError}=await import('./headless-platform-deployment.js');
    if(error instanceof DirectDeploymentError){
      if(error.kind==='temporary')throw new InstalledRegistryUnavailable();
      if(error.kind==='invalid')return [];
    }
    throw unavailable();
  }
  const recheck=async(tx?:Pick<AppRunTransaction,'execute'>)=>{
    if(tx)await lockDecisionRows(tx,actor,[...new Set(pending.map(item=>String(item.row.id)))]);
    if(!isDeepStrictEqual(rows,(await current(tx)).rows)||earliestExpiry<=Date.now())throw unavailable();
  };
  let earliestExpiry=actor.access_expires_at;
  const candidates:(Candidate & {pin:Omit<VerifiedToolExecution,'report'>;supports:(deployment:Deployment)=>boolean;deadline:()=>number})[] = [];
  const outages:Candidate[]=[];
  const unsupported=new Set<string>();
  pending.forEach(({installation_id,account_ref,row,declaration},index) => {
    const decision=decisions[index];
    if(!decision)throw unavailable();
    if(decision.kind==='denied'){
      earliestExpiry=Math.min(earliestExpiry,decision.deadline);
      return;
    }
    if(decision.kind==='unavailable'){
      outages.push({installation_id,account_ref,declaration});
      notices.add(installation_id);
      if(actor.kind==='personal_mcp'&&!listing)throw new InstalledRegistryUnavailable();
      return;
    }
    if(decision.kind==='unknown'){
      if(actor.kind==='personal_mcp')throw decision.error;
      return;
    }
    const account = decision.account;
    const grant = account?.delegated_grant;
    // A bare undefined may hide a timeout or caller-wide failure.
    const invalid=()=>{if(actor.kind!=='defty')throw unavailable();};
    if (!account || !grant || !account.scope) return invalid();
    if (typeof account.identity!=='string'||!account.identity) return invalid();
    const connection=account.connection;
    if (!Number.isFinite(account.expires_at) || account.expires_at <= Date.now() || account.scope.org_id !== actor.org_id
      || account.scope.installation_id !== installation_id || account.scope.app_version_id !== row.active_version_id
      || (row.lifecycle_epoch!==undefined && account.scope.lifecycle_epoch!==row.lifecycle_epoch)
      || (row.grant_epoch!==undefined && account.scope.grant_epoch!==row.grant_epoch)
      || account.scope.grant_snapshot_id !== row.active_grant_snapshot_id
      || account.scope.resource_binding_id !== row.resource_binding_id
      || grant.id !== row.id || grant.revision !== row.revision || !connection?.session_id
      || !Number.isSafeInteger(connection.session_revision) || connection.session_revision<0
      || ('account_ref' in connection && connection.account_ref!==account_ref) || !Array.isArray(row.sessions)
      || !row.sessions.some(entry=>Array.isArray(entry)&&entry[0]===connection.session_id
        && entry[1]===connection.session_revision && entry[2]===account_ref
        && entry[3]===row.resource_binding_id && entry[4]==='connected')) return invalid();
    earliestExpiry=Math.min(earliestExpiry,account.expires_at);
    const scope=structuredClone(account.scope);
    const supports=(snapshot:Deployment)=>row.registration_id===scope.runtime_registration_id&&row.runtime_epoch===scope.runtime_epoch
      &&row.reviewed_profile===scope.profile_digest&&snapshot.supports(scope,row.reviewed_transport);
    if(deployment&&!supports(deployment))unsupported.add(declaration.key);
    const target={installation_id,account_ref,store_key:declaration.store_key,resource_binding_id:String(row.resource_binding_id)};
    const verify:VerifiedToolExecution['recheck']=async(tx,digest)=>{
      if(digest!==undefined&&(!digest||row.reviewed_transport!==digest||row.reviewed_profile!==account.scope.profile_digest
        ||row.registration_id!==account.scope.runtime_registration_id||row.runtime_epoch!==account.scope.runtime_epoch))throw unavailable();
      await recheck(tx);
    };
    const pin={target,declaration,recheck:verify,identity:account.identity,scope,
      connection:structuredClone(connection),grant:structuredClone(grant)};
    candidates.push({installation_id,account_ref,declaration,pin,supports,deadline:()=>earliestExpiry});
  });
  const groups=new Map<string,typeof candidates>();
  for(const item of candidates){
    const group=groups.get(item.declaration.key)??[];
    group.push(item);
    groups.set(item.declaration.key,group);
  }
  const valid=[...groups.values()].filter(group=>{
    const name=group[0]!.declaration.key;
    if(actor.kind==='defty')return sameDeclaration([...group,...outages.filter(item=>item.declaration.key===name)]);
    return !unsupported.has(name)&&compatible(group);
  }).flat();
  if(requested && valid.length!==candidates.length){
    if(actor.kind==='personal_mcp')throw unavailable();
    throw Error('APP_INSTALLED_TOOL_AMBIGUOUS');
  }
  if(!Number.isFinite(earliestExpiry)||earliestExpiry<=Date.now())throw unavailable();
  if(listing && valid.length && !notices.size && deployment){
    const snapshot=deployment;
    register?.(async()=>{
      await recheck();
      snapshot.verify();
      if(earliestExpiry<=Date.now())throw unavailable();
    });
  }
  // An unattributed omission must never make a personal tool appear unique.
  return listing&&notices.size?[]:valid;
}

// A callback has no discovery closure. Verify the persisted target against the
// entire current name group, including competitors from other installations.
export async function assertInstalledContinuation(metadata:IntegrationToolMetadata){
 const {caller,target,envelope}=metadata;
 if(caller.kind!=='personal_mcp')return;
 const {integrationDigest}=await import('./app-integration-tool-journal.js');
 const current=await candidatesFor(caller,envelope.tool_key);
 const match=current.find(({pin})=>isDeepStrictEqual(pin.target,target)
     &&isDeepStrictEqual(pin.scope,envelope.scope)&&isDeepStrictEqual(pin.connection,envelope.connection)
     &&isDeepStrictEqual(pin.grant,metadata.grant)&&pin.identity===metadata.authority_identity
     &&integrationDigest(pin.declaration)===metadata.declaration_digest);
 if(!match||metadata.authority_expires_at<=Date.now()||Date.parse(envelope.expires_at)<=Date.now())throw unavailable();
 return match.pin.recheck;
}

export async function discoverInstalledTools(caller:InstalledToolCaller,reserved:Iterable<string>=[],register?:RegisterDisclosure){
 const actor=await actorFor(caller);
 const notices=new Set<string>(),blocked=new Set(reserved);
 const tools=uniqueInstalledTools(await candidatesFor(actor, undefined, blocked,notices,register),blocked,caller.kind)
   .filter(({declaration})=>actor.kind!=='personal_mcp'||!declaration.data_operations.includes('prepare_record_mirror'))
   .map(({declaration})=>({name:declaration.key,description:declaration.description,inputSchema:declaration.input_schema,annotations:{readOnlyHint:!installedToolIsWrite(declaration)}}));
 return {tools,unavailable:[...notices].sort().map((installation):Availability=>({installation,reason:'registry_unavailable'}))};
}

export async function installedToolSchemas(caller:InstalledToolCaller,reserved:Iterable<string>=[],register?:RegisterDisclosure):Promise<InstalledToolSchema[]>{
 const result=await discoverInstalledTools(caller,reserved,register);
 if(caller.kind==='personal_mcp'&&result.unavailable.length)throw new InstalledRegistryUnavailable();
 return result.tools;
}

export async function resolveInstalledTool(name: string, caller: InstalledToolCaller, reserved: Iterable<string>, registerDisclosure?:RegisterDisclosure) {
 const actor = await actorFor(caller);
 const matches=await candidatesFor(actor,name,reserved);
 if(!matches.length)return undefined;
 const {declaration}=matches[0]!;
 async function verifyDisclosure(){
   const deployment=await (await import('./headless-platform-deployment.js')).directDeployment();
   if(!matches.every(candidate=>candidate.supports(deployment)))throw unavailable();
   const check=async()=>{
     await matches[0]!.pin.recheck();
     deployment.verify();
     if(matches[0]!.deadline()<=Date.now())throw unavailable();
   };
   await check();
   registerDisclosure?.(check);
 }
 return async (raw:unknown,report:(event:InstalledProgress & {reference?:string})=>void=()=>{})=>{
   if(actor.kind==='defty'){
     const input=parseAppIntegrationToolDeclaredInput(declaration,raw);
     const key=declaration.account_input_key;
     if(declaration.mode!=='catalog'&&(!key||matches.filter(item=>item.account_ref===input[key]).length!==1))
       throw Error('APP_INTEGRATION_TOOL_ACCESS_DENIED');
     const {executeIntegrationTool}=await import('./app-integration-tool-runtime.js');
     return executeIntegrationTool(actor,{schema_version:'deft.app_integration_tool.v1',installation_id:matches[0]!.installation_id,
       request_id:installedToolRequestId(actor,declaration,input),tool_key:name,input});
   }
   if(declaration.data_operations.includes('prepare_record_mirror')){
     await verifyDisclosure();
     report({phase:'validation',outcome:'refused',message:'Record mirror nomination is not available over MCP yet. No action was attempted.'});
     throw unavailable();
   }
   const key=declaration.account_input_key;
   const selector=key&&raw&&typeof raw==='object'&&Object.hasOwn(raw,key)?Reflect.get(raw,key):undefined;
   const selected=matches.filter(candidate=>candidate.account_ref===selector);
   if(declaration.mode!=='catalog'&&selected.length!==1){
     await verifyDisclosure();
     const choices=matches.map(row=>row.account_ref).sort();
     const message='VALIDATION_ERROR: Set '+key+' to one of '+JSON.stringify(choices)+'. No action was attempted.';
     report({phase:'validation',outcome:'refused',message});
     throw Error('VALIDATION_ERROR');
   }
   let input: ReturnType<typeof parseAppIntegrationToolDeclaredInput>;
   try {
     input=parseAppIntegrationToolDeclaredInput(declaration,raw);
     if(Buffer.byteLength(canonicalAppDataJson(input))>512*1024)throw unavailable();
     if(declaration.source_input_key){
       const value=input[declaration.source_input_key],ids=Array.isArray(value)?value:[value];
       if(!ids.length||ids.length>25||ids.some(id=>typeof id!=='string'||!id.trim())||new Set(ids).size!==ids.length)throw unavailable();
     }
     if(declaration.mode==='status'&&!Object.keys(declaration.status_input_pins??{}).every(k=>input[k]!==undefined))throw unavailable();
   }
   catch {
     await verifyDisclosure();
     report({phase:'validation',outcome:'refused',message:'VALIDATION_ERROR: Check the tool input. No action was attempted.'});
     throw Error('VALIDATION_ERROR');
   }
   if(declaration.mode==='catalog'){
     await verifyDisclosure();
     report({phase:'catalog',outcome:'ok'});
     return {accounts:matches.map(({pin:{target:{installation_id,account_ref,store_key}}})=>({installation_id,account_ref,store_key}))};
   }
   const candidate=selected[0]!;
   const {executeIntegrationTool}=await import('./app-integration-tool-runtime.js');
   const request_id=installedToolRequestId(actor,declaration,input);
   const execution={...candidate.pin,registerDisclosure,report:(event:InstalledProgress)=>report(event.phase==='dispatch'||event.phase==='replay'
       ? {...event,reference:request_id}:event)};
   return executeIntegrationTool(actor,{schema_version:'deft.app_integration_tool.v1',installation_id:candidate.installation_id,
     request_id,tool_key:name,input},undefined,execution);
 };
}

export async function executeInstalledTool(name:string,raw:unknown,caller:InstalledToolCaller){
 const execute = await resolveInstalledTool(name, caller, []);
 if (!execute) throw unavailable();
 return execute(raw);
}
