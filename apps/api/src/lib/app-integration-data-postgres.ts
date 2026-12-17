import {currentIntegrationPolicyAuthority,type AppIntegrationPolicyAuthority} from './app-integration-policy-authority.js';
export type {AppIntegrationPolicyAuthority} from './app-integration-policy-authority.js';
import {currentAppConnectionReadAuthority} from './app-connection-session-authority.js';
import {appConnectionUpgradeSourceIsAvailable} from './app-connection-upgrade-fence.js';
import {and,eq,sql} from 'drizzle-orm';
import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {AppConnectionActionConsentSchema,appConsentDeadline,AppDataRuntimeAuthorityRequestSchema,type AppDataRuntimeRequest} from '@deft/app-kit/core';
import {appConnectionSessions,orgMembers,users} from '@deft/db/schema';
import {db} from './db.js';
import {currentConnectionSessionLocators} from './app-connection-current-locators.js';
import {AppError} from './app-errors.js';
import {currentCatalogStores,currentAppDataAuthority,appDataDenied,appDataDigest} from './app-data-authority.js';
import {APP_INTEGRATION_TOOL_OPERATIONS,type AppIntegrationToolOperation} from '../../../../packages/app-kit/src/app-integration-tools.js';
import {connectionRegistryFence,getAppConnectionSessionRegistry} from './app-connection-session-registry.js';
import type {LiveAttachmentSyncBindingAuthority} from './app-attachment-sync-authority.js';
import {toolCommand,withToolDeadline,withRegistryGeneration,boundToolRead,checkToolReadStart,AppIntegrationToolDenied,currentAppIntegrationToolPrincipal,type AppIntegrationToolCaller} from './app-integration-tool-authority.js';
import {createAppIntegrationDataGateway,type AppIntegrationInvocation,type AppIntegrationAccountScope} from './app-integration-data-gateway.js';
import type {AppIntegrationSourceCaller} from './app-integration-source.js';
import type {AppIntegrationSourcePurpose} from '../../../../packages/app-kit/src/app-integration-source.js';
import type {AppRunTransaction} from './app-run-repository.js';
const ambiguous=()=>new AppError('Account selection is ambiguous','APP_STALE',409);
export function isAppIntegrationAccountDenied(error:unknown){
 return error instanceof AppError&&error.code==='APP_ACCESS_DENIED'&&error.status===403;
}
/** Compare row versions at two READ COMMITTED boundaries. These observations
 * can only invalidate a fill. They never replace admission or supply rights.
 * Include absent/retained carriers too: a new successor can invalidate a
 * previously unique session without updating that session. */
async function catalogFence(reader:Pick<AppRunTransaction,'execute'>,actor:AppIntegrationSourceCaller,ids:string[],keys:AppIntegrationAccountScope[],actionId?:string){
 const deployment=await connectionRegistryFence();
 const {org_id:org,user_id:owner}=actor;
 const rows=await toolCommand(reader).execute(sql`WITH catalog_bindings AS (
   SELECT id,runtime_registration_id,provider_snapshot_id,xmin::text AS version
   FROM app_resource_bindings WHERE org_id=${org} AND owner_user_id=${owner} AND state='active'
     AND app_installation_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
  ), installs AS (
   SELECT id,active_version_id,xmin::text AS version FROM app_installations
   WHERE org_id=${org} AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
  ), action_binding AS (
   SELECT id,runtime_registration_id,provider_snapshot_id,xmin::text AS version
   FROM app_runtime_bindings WHERE org_id=${org} AND id=${actionId??null}
    AND app_installation_id IN (SELECT id FROM installs)
  ), eligible_aliases AS (
   -- Match the registry's active-version join before narrowing to this owner.
   -- Count an audit row once even when the registration has multiple bindings.
   SELECT a.org_id,a.id,a.entity_id,a.xmin::text AS version,
     CASE WHEN octet_length(a.metadata::text)<=4096 THEN a.metadata END AS metadata
   FROM audit_log a
   WHERE a.org_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(deployment.orgs)}::jsonb)) AND a.actor_type='system' AND a.entity_type='app_runtime_registration'
     AND a.action='app.upgrade_continuity.registration' AND EXISTS (
       SELECT 1 FROM app_resource_bindings b JOIN app_installations i
         ON i.org_id=b.org_id AND i.id=b.app_installation_id AND i.active_version_id=b.app_version_id
       WHERE b.org_id=a.org_id AND b.runtime_registration_id=a.entity_id AND b.state='active'
     ) ORDER BY a.id LIMIT 257
  ), aliases AS (
   SELECT * FROM eligible_aliases WHERE org_id=${org}
  ), proofs AS (
   SELECT p.* FROM aliases a CROSS JOIN LATERAL (
    SELECT id,metadata,xmin::text AS version FROM audit_log
    WHERE org_id=${org} AND actor_type='system' AND entity_type='app_connection_session'
      AND entity_id=a.metadata->>'proof_id' AND action='app.upgrade_continuity.authorized' LIMIT 2
   ) p WHERE a.metadata->>'registration_id' IN (SELECT runtime_registration_id FROM catalog_bindings)
  ), action_pins AS (
   SELECT DISTINCT pin->>'id' AS id FROM proofs CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN jsonb_typeof(metadata->'source_actions')='array' THEN
       CASE WHEN jsonb_array_length(metadata->'source_actions')<=8 THEN metadata->'source_actions' END END
   ) pin
  ), sources AS (
   SELECT session_id,record->>'state' AS state,xmin::text AS version FROM app_connection_sessions
   WHERE org_id=${org} AND owner_user_id=${owner} AND (
     record->'scope'->>'installation_id' IN (SELECT id FROM installs) AND record->>'state'='connected'
     OR record->'scope'->>'resource_binding_id' IN (SELECT id FROM catalog_bindings)
     OR session_id IN (SELECT metadata->>'source_session_id' FROM proofs))
  ), registrations AS (
   SELECT id,operator_user_id,owner_connection_admission_id,xmin::text AS version
   FROM app_runtime_registrations WHERE org_id=${org} AND id IN (SELECT runtime_registration_id FROM catalog_bindings UNION SELECT runtime_registration_id FROM action_binding UNION SELECT metadata->'source_registration'->>'id' FROM proofs)
  ), participants AS (
   SELECT ${owner}::text AS id UNION SELECT operator_user_id FROM registrations UNION SELECT metadata->>'operator_id' FROM proofs
  ), versions AS (
   SELECT 'active_binding' AS kind,id,version FROM catalog_bindings
   UNION ALL SELECT 'eligibility',count(*)::text,'overflow' FROM eligible_aliases HAVING count(*)>256
   UNION ALL SELECT 'action_binding',id,version FROM action_binding
   UNION ALL SELECT 'action_registration',id,version FROM registrations WHERE id IN (SELECT runtime_registration_id FROM action_binding)
   UNION ALL SELECT 'action_provider',id,xmin::text FROM capability_provider_snapshots
    WHERE org_id=${org} AND id IN (SELECT provider_snapshot_id FROM action_binding)
   UNION ALL SELECT 'source_binding',id,xmin::text FROM app_resource_bindings
     WHERE org_id=${org} AND id IN (SELECT metadata->'source_binding'->>'id' FROM proofs)
   UNION ALL SELECT 'registration',id,version FROM registrations
   UNION ALL SELECT 'admission',id,xmin::text FROM app_owner_connection_admissions
     WHERE org_id=${org} AND id IN (SELECT owner_connection_admission_id FROM registrations UNION SELECT metadata->'source_admission'->>'id' FROM proofs)
   UNION ALL SELECT 'provider',id,xmin::text FROM capability_provider_snapshots
     WHERE org_id=${org} AND id IN (SELECT provider_snapshot_id FROM catalog_bindings)
   UNION ALL SELECT 'member',user_id,xmin::text FROM org_members WHERE org_id=${org} AND user_id IN (SELECT id FROM participants)
   UNION ALL SELECT 'user',id,jsonb_build_array(kind,is_agent)::text FROM users WHERE id IN (SELECT id FROM participants)
   UNION ALL SELECT 'credential',id,jsonb_build_array(app_run_authorization_version,revoked_at,principal_kind,agent_employee_id,scopes)::text
     FROM mcp_tokens WHERE org_id=${org} AND user_id=${owner} AND id=${actor.principal_id}
   ${actor.kind==='defty'?sql`UNION ALL SELECT 'employee',id,xmin::text FROM agent_employees
      WHERE org_id=${org} AND id=${actor.employee_id??null}
     UNION ALL SELECT 'space',id,xmin::text FROM spaces WHERE org_id=${org} AND id=${actor.conversation_id??null}
     UNION ALL SELECT 'participant',m.id,jsonb_build_array(m.user_id,u.kind,u.is_agent)::text
      FROM space_members m JOIN spaces s ON s.id=m.space_id JOIN users u ON u.id=m.user_id
      WHERE s.org_id=${org} AND s.id=${actor.conversation_id??null}`:sql.empty()}
   UNION ALL SELECT CASE WHEN state='connected' THEN 'connected' ELSE 'session' END,session_id,version FROM sources
   -- A successor can name a source even when its own installation differs.
   UNION ALL SELECT 'successor',session_id,xmin::text FROM app_connection_sessions
     WHERE org_id=${org} AND owner_user_id=${owner} AND (
       record->'upgrade'->'source'->>'session_id' IN (SELECT session_id FROM sources)
       OR record->'credential_repair'->'source'->>'session_id' IN (SELECT session_id FROM sources)
       OR record->'restore'->'source'->>'session_id' IN (SELECT session_id FROM sources))
   UNION ALL SELECT 'form',session_id,xmin::text FROM app_connection_forms
     WHERE org_id=${org} AND owner_user_id=${owner} AND (session_id IN (SELECT session_id FROM sources)
       OR record->'source'->>'session_id' IN (SELECT session_id FROM sources))
   UNION ALL SELECT 'continuation',session_id,xmin::text FROM app_connection_consent_continuations
     WHERE org_id=${org} AND (resource_binding_id IN (SELECT id FROM catalog_bindings)
       OR owner_user_id=${owner} AND (session_id IN (SELECT session_id FROM sources) OR source_session_id IN (SELECT session_id FROM sources)))
   UNION ALL SELECT 'grant',id::text,xmin::text FROM app_integration_principal_grants
     WHERE org_id=${org} AND owner_user_id=${owner} AND principal_id=${actor.principal_id} AND principal_kind=${actor.kind}
       AND revoked_at IS NULL AND (installation_id,account_ref,store_key) IN
       (SELECT * FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS requested(installation_id text,account_ref text,store_key text))
   UNION ALL SELECT 'version',id,xmin::text FROM app_versions WHERE org_id=${org}
     AND id IN (SELECT active_version_id FROM installs UNION SELECT metadata->>'prior_version_id' FROM proofs)
   UNION ALL SELECT 'snapshot',id,xmin::text FROM app_grant_snapshots WHERE org_id=${org}
     AND app_installation_id IN (SELECT id FROM installs) AND app_version_id IN (SELECT active_version_id FROM installs)
   UNION ALL SELECT 'runtime_binding',id,xmin::text FROM app_runtime_bindings WHERE org_id=${org}
     AND app_installation_id IN (SELECT id FROM installs) AND app_version_id IN (SELECT active_version_id FROM installs)
   UNION ALL SELECT 'source_action',p.id,coalesce(b.xmin::text,'absent')
     FROM action_pins p LEFT JOIN app_runtime_bindings b ON b.org_id=${org} AND b.id=p.id
   UNION ALL SELECT CASE WHEN org_id=${org} THEN 'alias' ELSE 'foreign_alias' END,
     id,jsonb_build_array(version,metadata,org_id,entity_id)::text FROM eligible_aliases
   UNION ALL SELECT 'registry_proof',id,version FROM proofs
   UNION ALL SELECT 'registry_trust',id,xmin::text FROM audit_log WHERE org_id=${org}
     AND actor_type='human' AND entity_type='app_installation' AND entity_id IN (SELECT id FROM installs)
     AND action='app.upgrade_continuity_trust_changed'
   UNION ALL SELECT 'installation',id,version FROM installs
  ) SELECT kind,id,version FROM versions ORDER BY kind,id,version`);
 const unavailable=()=>new AppError('Connection registry not verified','APP_CONNECTION_PROFILE_UNAVAILABLE',503);
 if(rows.rows.some(row=>row.kind==='eligibility'&&Number(row.id)>256))throw unavailable();
 const aliases=rows.rows.filter(row=>row.kind==='alias'||row.kind==='foreign_alias');
 if(aliases.length>256)throw unavailable();
 if(aliases.length){
  const {UpgradeRegistrationAliasSchema}=await import('./app-upgrade-trust-registry.js');
  const seen=new Set<string>();
  for(const row of aliases){
   const [,metadata,auditOrg,registration]=JSON.parse(String(row.version));
   const alias=UpgradeRegistrationAliasSchema.safeParse(metadata);
   if(!alias.success||alias.data.org_id!==auditOrg||alias.data.registration_id!==registration
      ||(row.kind==='alias')!==(auditOrg===org))throw unavailable();
   const key=JSON.stringify([auditOrg,alias.data.registration_id,alias.data.runtime_epoch]);
   if(seen.has(key))throw unavailable();
   seen.add(key);
  }
 }
 if((await connectionRegistryFence()).generation!==deployment.generation)throw changed();
 return [...rows.rows.filter(row=>row.kind!=='eligibility'&&row.kind!=='foreign_alias'),{kind:'deployment',id:'registry',version:deployment.generation}];
}
const callerSchema=z.strictObject({org_id:z.string().min(1),user_id:z.string().min(1),kind:z.enum(['human','defty','personal_mcp','capture_policy','notification_policy']),
 principal_id:z.string().min(1),access_expires_at:z.number().finite().optional(),authorization_version:z.number().int().positive().optional(),
 conversation_id:z.string().min(1).optional(),employee_id:z.string().min(1).optional(),
 capture_delivery:z.strictObject({job_id:z.string().min(1),lock_token:z.string().min(1),policy_revision:z.number().int().positive()}).optional(),
 notification_delivery:z.strictObject({job_id:z.string().min(1),lock_token:z.string().min(1),policy_revision:z.number().int().positive()}).optional()});
const targetSchema=z.strictObject({installation_id:z.string().min(1),account_ref:z.string().min(1).max(512),store_key:z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u)});
const operationSchema=z.enum(APP_INTEGRATION_TOOL_OPERATIONS);
const listingTargetSchema=targetSchema.extend({operation:operationSchema});
const actionSchema=z.strictObject({action_key:z.string().min(1),action_binding_id:z.string().min(1)}).optional();
const scalarTargetSchema=targetSchema.extend({resource_binding_id:z.string().min(1).optional()});
const changed=()=>new AppError('Tool authority changed','APP_STALE',409);
const compare=(x:string,y:string)=>x<y?-1:x>y?1:0;
const catalogFailures=new WeakSet<Error>();
export function isIntegrationCatalogFailure(error:unknown){
 return error instanceof Error&&catalogFailures.has(error);
}

type CatalogTarget=AppIntegrationAccountScope & {operation:AppIntegrationToolOperation};
type DenialPin={session:string;revision:number;binding:string;expires:number;grant?:{id:string;revision:number}};
// Only the exact completed read can explain an empty slot. Keep proofs off
// the wire and out of the scalar and positional return values.
const catalogDenials=new WeakMap<object,{
 caller:AppIntegrationToolCaller;actor:z.infer<typeof callerSchema>;input:readonly CatalogTarget[];
 targets:CatalogTarget[];pins:Map<number,DenialPin>;versions:Map<unknown,unknown>;
}>();
export function catalogDenialDeadline(result:readonly unknown[],index:number,caller:AppIntegrationToolCaller,
 input:readonly CatalogTarget[],target:CatalogTarget,row:Record<string,unknown>){
 const proof=catalogDenials.get(result),pin=proof?.pins.get(index);
 const slot=Object.getOwnPropertyDescriptor(result,index);
 if(!proof||!pin||!slot||!('value' in slot)||slot.value!==undefined||result.length!==proof.targets.length
  ||proof.caller!==caller||proof.input!==input||!isDeepStrictEqual(proof.actor,caller)
  ||!isDeepStrictEqual(proof.targets[index],target)||!isDeepStrictEqual(input[index],target)
  ||!(pin.expires>Date.now())||pin.binding!==row.resource_binding_id
  ||typeof row.id!=='string'||!row.id||typeof row.grant_revision!=='string'||!row.grant_revision
  ||proof.versions.get(row.id)!==row.grant_revision
  ||(pin.grant&&(pin.grant.id!==row.id||pin.grant.revision!==row.revision))
  ||!Array.isArray(row.sessions)||!row.sessions.some(s=>Array.isArray(s)&&s[0]===pin.session&&s[1]===pin.revision
    &&s[2]===target.account_ref&&s[3]===pin.binding&&s[4]==='connected'))return undefined;
 return pin.expires;
}
function catalogFailure(error:unknown){
 let reason='unavailable';
 for(let i=0;i<6&&error instanceof Error;i++){
  const code='code' in error?error.code:undefined;
  if(code==='55P03'){reason='lock_timeout';break;}
  if(code==='57014'){reason='statement_timeout';break;}
  if(code==='APP_STALE'){reason='stale';break;}
  error=error.cause;
 }
 const failure=new Error('APP_INTEGRATION_CATALOG_UNAVAILABLE',{cause:new Error(reason)});
 catalogFailures.add(failure);
 return failure;
}
const metadataSchema=z.strictObject({caller:callerSchema,target:targetSchema,authority:AppDataRuntimeAuthorityRequestSchema});
/** Public caller extraction is Host-owned. These metadata fields are never
 * accepted in an App/Runtime request and contain no bearer or input content. */
export function createPostgresAppIntegrationDataGateway(options:{policyAuthority:AppIntegrationPolicyAuthority;notificationAuthority?:AppIntegrationPolicyAuthority}){
 type GrantRow={id:string;revision:number;operations:string[];expires_at:Date|string;resource_binding_id:string;store_key:string;installation_id:string;account_ref:string};
 const grantKey=(row:AppIntegrationAccountScope,binding:string)=>
  JSON.stringify([row.installation_id,row.account_ref,row.store_key,binding]);
 type Locator=Awaited<ReturnType<typeof currentConnectionSessionLocators>>[number];
 type CatalogGroup={
  custody?:DenialPin;
  started:number;
  keys:string[];
  candidates:Locator[];
  sessions:Map<string,Promise<{stores:Awaited<ReturnType<typeof currentCatalogStores>>;identity:string;expires:number}>>;
 };
 // Only an explicit negative decision can remove a candidate from collision
 // resolution. A failed read must invalidate the entire catalog, even if other
 // installations have already completed.
 async function toolAccounts(caller:AppIntegrationToolCaller,input:readonly CatalogTarget[]){
  const started=Date.now();
  const parsed=z.array(listingTargetSchema).safeParse(input);
  const principal=callerSchema.safeParse(caller);
  if(!parsed.success||!principal.success)throw catalogFailure(changed());
  const targets=parsed.data,actor=principal.data;
  if(actor.kind!=='personal_mcp')throw appDataDenied();
  // Listing projections cannot be passed to data or execution adapters.
  type Entry=Pick<Awaited<ReturnType<typeof account>>,'identity'|'scope'|'delegated_grant'|'expires_at'>&{
   connection:{session_id:string;session_revision:number};
  };
  const results=Array<Entry|undefined>(targets.length).fill(undefined);
  if(!targets.length)return results;
  if(actor.access_expires_at===undefined||!Number.isFinite(started))throw catalogFailure(changed());
  if(actor.access_expires_at<=started)return results;
  try{
   const ids=[...new Set(targets.map(t=>t.installation_id))].sort();
   // Never truncate locator branches or remove a colliding sibling on overflow.
   if(ids.length>256)throw ambiguous();
   const keys=[...new Map(targets.map(({installation_id,account_ref,store_key})=>{
    const key={installation_id,account_ref,store_key};
    return [JSON.stringify(key),key] as const;
   })).values()];
   const before=await catalogFence(db,actor,ids,keys);
   const connected=new Set(before.filter(row=>row.kind==='connected').map(row=>row.id));
   const bindings=new Set(before.filter(row=>row.kind==='active_binding').map(row=>row.id));
   // Each branch retains its own 17th-row overflow sentinel, including
   // unrelated accounts. No ordering or limit is applied to the union.
   const locate=(id:string)=>currentConnectionSessionLocators(toolCommand(db),actor,id).limit(17);
   function locatorQuery(){
    const first=locate(ids[0]!);
    if(ids.length===1)return first;
    let query=first.unionAll(locate(ids[1]!));
    for(const id of ids.slice(2))query=query.unionAll(locate(id));
    return query;
   }
   const candidates=new Map<string,Locator[]>(ids.map(id=>[id,[]]));
   for(const row of await locatorQuery()){
    const scope=row.session.record.scope as {installation_id:string};
    candidates.get(scope.installation_id)!.push(row);
   }
   const groups=new Map<string,CatalogGroup>();
   const pending=new Map<number,Awaited<ReturnType<typeof reviewAccount>>>();
   function group(target:CatalogTarget){
    const key=JSON.stringify([target.installation_id,target.account_ref]);
    if(!groups.has(key))groups.set(key,{started,keys:[],sessions:new Map(),candidates:candidates.get(target.installation_id)!});
    return groups.get(key)!;
   }
   const indices=targets.map((_,i)=>i).sort((a,b)=>{
    const x=targets[a]!,y=targets[b]!;
    return compare(x.installation_id,y.installation_id)||compare(x.account_ref,y.account_ref)
     ||compare(x.store_key,y.store_key)||compare(x.operation,y.operation)||a-b;
   });
   const pins=new Map<number,DenialPin>();
   function denied(index:number,error:unknown,grants?:Map<string,GrantRow[]>){
    if(!isAppIntegrationAccountDenied(error))throw error;
    if(error instanceof AppIntegrationToolDenied)return;
    const target=targets[index]!,pin=group(target).custody;
    if(!pin||!connected.has(pin.session)||!bindings.has(pin.binding))return;
    if(!grants){pins.set(index,pin);return;}
    const rows=grants.get(grantKey(target,pin.binding));
    if(rows?.length!==1||rows[0]!.operations.includes(target.operation))return;
    const grant=rows[0]!;
    pins.set(index,{...pin,grant:{id:grant.id,revision:grant.revision},
     expires:Math.min(pin.expires,new Date(grant.expires_at).getTime())});
   }
   for(const index of indices){
    const target=targets[index]!;
    group(target).keys.push(target.store_key);
   }
   for(const index of indices){
    const {operation,...target}=targets[index]!;
    try{pending.set(index,await reviewAccount(actor,target,'tool_read',undefined,{operation},group(targets[index]!)));}
    catch(error){denied(index,error);}
   }
   await toolCommand(db).transaction(async tx=>{
    await boundToolRead(tx,actor.access_expires_at,started);
    if(pending.size){
     const requested=new Map<string,AppIntegrationAccountScope>();
     for(const index of pending.keys()){
      const {installation_id,account_ref,store_key}=targets[index]!;
      requested.set(JSON.stringify([installation_id,account_ref,store_key]),{installation_id,account_ref,store_key});
     }
     const grants=await toolCommand(tx).execute(sql`SELECT g.id,g.revision,g.operations,g.expires_at,g.resource_binding_id,g.store_key,g.installation_id,g.account_ref
      FROM app_integration_principal_grants g
      WHERE g.org_id=${actor.org_id} AND g.owner_user_id=${actor.user_id}
        AND g.principal_kind=${actor.kind} AND g.principal_id=${actor.principal_id} AND g.revoked_at IS NULL
        AND (g.installation_id,g.account_ref,g.store_key) IN (
         SELECT installation_id,account_ref,store_key FROM jsonb_to_recordset(${JSON.stringify([...requested.values()])}::jsonb)
         AS requested(installation_id text,account_ref text,store_key text))
      ORDER BY g.installation_id COLLATE "C",g.id FOR SHARE OF g`);
     const byTarget=new Map<string,GrantRow[]>();
     for(const row of grants.rows as GrantRow[]){
      const key=grantKey(row,row.resource_binding_id);
      if(!byTarget.has(key))byTarget.set(key,[]);
      byTarget.get(key)!.push(row);
     }
     for(const [index,finish] of pending){
      try{
       const {identity,scope,connection,delegated_grant,expires_at}=await finish(byTarget);
       // Equal snapshots alone would miss a transient row absent at both ends.
       if(!connected.has(connection.session_id)||!bindings.has(scope.resource_binding_id))throw ambiguous();
       const {session_id,session_revision}=connection;
       results[index]={identity,scope,delegated_grant,expires_at,connection:{session_id,session_revision}};
      }
      catch(error){denied(index,error,byTarget);}
     }
    }
    if(!isDeepStrictEqual(before,await catalogFence(tx,actor,ids,keys)))throw changed();
   });
   if((await connectionRegistryFence()).generation!==before.at(-1)?.version)throw changed();
   const now=Date.now();
   if(!Number.isFinite(now)||actor.access_expires_at<=now||results.some(row=>row&&row.expires_at<=now))throw changed();
   if(pins.size){
    const versions=new Map(before.filter(row=>row.kind==='grant').map(row=>[row.id,row.version]));
    catalogDenials.set(results,{caller,actor,input,targets,pins,versions});
   }
   return results;
  }catch(error){throw catalogFailure(error);}
 }
 async function account(...args:Parameters<typeof reviewAccount>){
  return (await reviewAccount(...args))();
 }
 // A standalone tool lookup releases its connection locks before reading
 // the grant. Fresh observations can invalidate this admission, never supply
 // it. Also check negative decisions before dropping a colliding sibling.
 async function toolAccount(caller:AppIntegrationToolCaller,target:AppIntegrationAccountScope,operation:AppIntegrationToolOperation,
  tx?:AppRunTransaction,action?:{action_key:string;action_binding_id:string}){
  const parsedAction=actionSchema.safeParse(action);
  if(!parsedAction.success)throw changed();
  action=parsedAction.data;
  const tool={operation,...(action?{action}:{})};
  try {
   const started=Date.now();
   const actor=callerSchema.safeParse(caller),selection=scalarTargetSchema.safeParse(target);
   if(!actor.success||!selection.success||!operationSchema.safeParse(operation).success)throw changed();
   if(actor.data.kind!=='personal_mcp'&&actor.data.kind!=='defty')throw appDataDenied();
   checkToolReadStart(actor.data.access_expires_at,started);
   if(tx)await boundToolRead(tx,actor.data.access_expires_at,started,true);
   const {installation_id,account_ref,store_key}=selection.data;
   const observe=()=>catalogFence(tx??db,actor.data,[installation_id],[{installation_id,account_ref,store_key}],action?.action_binding_id);
   const before=await observe();
   const result=await account(actor.data,selection.data,'tool_read',tx,tool,undefined,{started,before})
    .catch((error:unknown)=>{
     if(error instanceof AppError&&isAppIntegrationAccountDenied(error))return error;
     throw error;
    });
   if(actor.data.access_expires_at<=Date.now())throw changed();
   if(!isDeepStrictEqual(before,await observe()))throw changed();
   const now=Date.now();
   if(!Number.isFinite(now)||actor.data.access_expires_at<=now)throw changed();
   if(result instanceof AppError)throw result;
   if(action&&(!before.some(row=>row.kind==='action_binding'&&row.id===action.action_binding_id)
     ||!before.some(row=>row.kind==='action_registration')||!before.some(row=>row.kind==='action_provider')))throw changed();
   if(result.expires_at<=now||!before.some(r=>r.kind==='connected'&&r.id===result.connection.session_id)
     ||!before.some(r=>r.kind==='active_binding'&&r.id===result.scope.resource_binding_id))throw changed();
   return result;
  } catch(error) {
   let cause=error;
   for(let depth=0;depth<8&&cause instanceof Error;depth++,cause=cause.cause){
    if(cause instanceof AppError&&cause.code==='APP_CONNECTION_PROFILE_UNAVAILABLE')throw cause;
    if('code' in cause&&['55P03','57014','40001','40P01'].includes(String(cause.code))){
     const failure=new AppError('Tool authority temporarily unavailable','APP_RUNTIME_UNAVAILABLE',503,{retryable:true});
     throw Object.defineProperty(failure,'cause',{value:error});
    }
   }
   throw error;
  }
 }
 async function reviewAccount(caller:AppIntegrationSourceCaller,target:AppIntegrationAccountScope,purpose:AppIntegrationSourcePurpose,tx?:AppRunTransaction,tool?:{operation:AppIntegrationToolOperation;action?:{action_key:string;action_binding_id:string}},batch?:CatalogGroup,observation?:{started:number;before:Awaited<ReturnType<typeof catalogFence>>},phase?:'journal'){
  const started=batch?.started??observation?.started??Date.now();
  const parsed=tool?scalarTargetSchema.safeParse(target):undefined;
  if(parsed&&!parsed.success)throw changed();
  const selection=parsed?.data;
  if(selection){
   target={installation_id:selection.installation_id,account_ref:selection.account_ref,store_key:selection.store_key};
   if(!operationSchema.safeParse(tool!.operation).success)throw changed();
  }
  const parsedCaller=callerSchema.safeParse(caller);
  if(!parsedCaller.success)throw tool?changed():parsedCaller.error;
  const actor=parsedCaller.data,owner={org_id:actor.org_id,user_id:actor.user_id};
  if((actor.kind==='capture_policy')!==(purpose==='knowledge_capture')||(actor.kind==='notification_policy')!==(purpose==='notification_projection'))throw appDataDenied();
  if(tool)checkToolReadStart(actor.access_expires_at,started);
  const candidates=batch?batch.candidates:await currentConnectionSessionLocators(toolCommand(tx??db),owner,target.installation_id).limit(17);
  if(candidates.length>16)throw tool?ambiguous():appDataDenied();
  const matches=candidates.filter(({session})=>{const row=session.record as {account?:{account_ref?:string}};return row.account?.account_ref===target.account_ref;});
  if(tool)matches.sort((a,b)=>compare(a.session.session_id,b.session.session_id));
  if(!matches.length)throw appDataDenied();
  // The ordinary reviewed account reader is reused with an actual principal
  // guard. A web session is required only for actual human browser callers.
  const access=actor.access_expires_at??Date.now()+30000;
  function sessionPrincipal(){
   let principalIdentity='',principalExpiry=access,lockedPersonal=false;
   // Capture the nomination before the first await. Multiple locators cannot
   // identify a unique session here, so keep the full principal path for them.
   const row=phase==='journal'&&!tool&&actor.kind==='personal_mcp'&&matches.length===1?matches[0]!.session:undefined;
   const record=row?.record as {session_id:string;revision:number;runtime_session_ref?:string;scope:unknown;account?:{account_ref:string}}|undefined;
   const pin=row&&record?.runtime_session_ref&&row.session_id===record.session_id?{
    session:row.session_id,revision:record.revision,runtime:record.runtime_session_ref,
    scope:structuredClone(record.scope),account:record.account?.account_ref
   }:undefined;
   let retain=!!pin;
   const guard=Object.assign(async(transaction:AppRunTransaction)=>{
    if(actor.kind==='capture_policy'||actor.kind==='notification_policy'){
     // Policy/job locks come after App/member/account locks below. Membership
     // and live binding authority are independently checked by the reader.
     const [member]=await toolCommand(transaction).select().from(orgMembers).where(and(eq(orgMembers.org_id,owner.org_id),eq(orgMembers.user_id,owner.user_id))).for('share');
     const [human]=await toolCommand(transaction).select({kind:users.kind}).from(users).where(eq(users.id,owner.user_id));
     if(!member?.is_active||member.role==='guest'||human?.kind!=='human')throw appDataDenied();return;
    }
    if(!Number.isFinite(actor.access_expires_at)||actor.kind==='personal_mcp'&&!actor.authorization_version)throw appDataDenied();
    // Only this candidate's read-only journal proof owns these two SHARE
    // locks. User kind is unlocked and time advances during every wait.
    if(lockedPersonal&&transaction===tx){
     const [human]=await toolCommand(transaction).select({kind:users.kind}).from(users).where(eq(users.id,owner.user_id));
     if(human?.kind!=='human'||!(principalExpiry>Date.now()))throw new AppIntegrationToolDenied();
     return;
    }
    const result=await currentAppIntegrationToolPrincipal(transaction,actor as AppIntegrationToolCaller,tool?started:undefined);
    lockedPersonal=retain&&transaction===tx;
    if(tool&&principalIdentity&&result.identity!==principalIdentity)throw changed();
    principalIdentity=result.identity;principalExpiry=Math.min(principalExpiry,result.expires_at);
   },{current_web_session_expires_at:()=>new Date(principalExpiry)});
   function liveGuard(stored:Locator['session'],review:Awaited<ReturnType<typeof currentAppDataAuthority>>){
    // The joint participant check reports only a boolean. Keep the independent
    // caller check so runtime callbacks retain the principal-specific refusal.
    if(!pin||stored!==row||stored.session_id!==pin.session||review.connection.session_id!==pin.session
     ||review.connection.session_revision!==pin.revision||review.connection.runtime_session_ref!==pin.runtime
     ||review.connection.account_ref!==pin.account
     ||review.scope.org_id!==owner.org_id||review.scope.owner_user_id!==owner.user_id
     ||!isDeepStrictEqual(review.scope,pin.scope))retain=lockedPersonal=false;
    return guard;
   }
   return {guard,liveGuard,get identity(){return principalIdentity;},get expiry(){return principalExpiry;}};
  }
  // Retained continuation sources can share the same account/App/grant while
  // carrying an obsolete consent scope. Count only independently current
  // authority; two genuinely current connections must still be ambiguous.
  const verified=[];
  for(const {session:stored}of matches){
   try{
    const principal=sessionPrincipal();
    const {guard}=principal;
    async function readSession(){
     try{
      const stores=await currentCatalogStores({...owner,access_expires_at:access},stored.session_id,batch!.keys,guard,started);
      return {stores,identity:principal.identity,expires:principal.expiry};
     }finally{
      // A missing locator or failed caller guard is never target-specific.
      const scope=stored.record.scope;
      if(batch&&matches.length===1&&principal.identity&&stored.record.state==='connected'
       &&Number.isSafeInteger(stored.revision)&&stored.revision>=0&&scope&&typeof scope==='object'
       &&'resource_binding_id' in scope&&typeof scope.resource_binding_id==='string'&&scope.resource_binding_id){
       batch.custody={session:stored.session_id,revision:stored.revision,binding:scope.resource_binding_id,expires:principal.expiry};
      }
     }
    }
    if(tool)toolCommand(tx);
    if(batch&&!batch.sessions.has(stored.session_id))batch.sessions.set(stored.session_id,readSession());
    const shared=await batch?.sessions.get(stored.session_id);
    let transportDigest:string|undefined;
    const reviewed=shared?shared.stores.get(target.store_key):await currentAppDataAuthority({...owner,access_expires_at:access},stored.session_id,target.store_key,guard,false,undefined,tool?.action??'none',!!tool,started,tx,digest=>{transportDigest=digest;});
    if(!reviewed)throw appDataDenied();
    const record=stored.record as {scope:{resource_binding_id:string};session_id:string;revision:number};
    if(tool&&(reviewed.scope.org_id!==owner.org_id||reviewed.scope.installation_id!==target.installation_id
     ||reviewed.connection.session_id!==stored.session_id))throw ambiguous();
    if(reviewed.connection.account_ref!==target.account_ref||reviewed.scope.resource_binding_id!==record.scope.resource_binding_id)throw appDataDenied();
    verified.push({stored,reviewed,principal,shared,transportDigest});
   }catch(error){
    if(error instanceof AppIntegrationToolDenied||!isAppIntegrationAccountDenied(error))throw error;
   }
  }
  if(tool&&verified.length>1)throw ambiguous();
  if(verified.length!==1)throw appDataDenied();const {stored,reviewed,principal,shared,transportDigest}=verified[0]!;
  if(selection?.resource_binding_id!==undefined&&selection.resource_binding_id!==reviewed.scope.resource_binding_id)throw changed();
  let actionDeadline=Infinity;
  if(tool?.action){
   const consents=reviewed.action_consents;
   const parsedConsent=AppConnectionActionConsentSchema.safeParse(consents?.[0]);
   if(consents?.length!==1||!parsedConsent.success)throw changed();
   const consent=parsedConsent.data;
   if(consent.action_key!==tool.action.action_key||consent.action_binding_id!==tool.action.action_binding_id
    ||consent.consent_id!==tool.action.action_binding_id)throw changed();
   actionDeadline=appConsentDeadline(consent.expires_at,consent.consent_lifetime);
   if(actionDeadline<=started)throw appDataDenied();
   if(actionDeadline<=Date.now())throw changed();
  }
  const {guard}=principal;
  if(tx){
   if(tool&&access<=Date.now())throw changed();
   let live:LiveAttachmentSyncBindingAuthority|undefined;
   const locked=await currentAppConnectionReadAuthority({...owner,access_expires_at:access},{installation_id:reviewed.scope.installation_id,target_key:reviewed.scope.target_key},principal.liveGuard(stored,reviewed),tool?.action??'none',tx,undefined,value=>{live=value;},!!tool,started);
   if(!isDeepStrictEqual(locked.scope,reviewed.scope)||!isDeepStrictEqual(locked.action_consents??[],reviewed.action_consents??[])
    ||!await appConnectionUpgradeSourceIsAvailable(tx,{org_id:owner.org_id,owner_user_id:owner.user_id,session_id:stored.session_id,purpose:'saved_read'}))throw tool?changed():appDataDenied();
   // This private handoff is the exact current reader result under this same
   // transaction's original locks. Every later boundary resolves independently.
   const [session]=await toolCommand(tx).select().from(appConnectionSessions).where(and(eq(appConnectionSessions.org_id,owner.org_id),eq(appConnectionSessions.owner_user_id,owner.user_id),eq(appConnectionSessions.session_id,stored.session_id))).for('share');
   if(!live||live.binding.owner_user_id!==owner.user_id||live.version.id!==reviewed.scope.app_version_id||live.grant.id!==reviewed.scope.grant_snapshot_id
    ||live.installation.lifecycle_epoch!==reviewed.scope.lifecycle_epoch||live.installation.grant_epoch!==reviewed.scope.grant_epoch
    ||!session||!isDeepStrictEqual(session.record,stored.record))throw tool?changed():appDataDenied();
   await guard(tx);
  }
  return async (grants?:ReadonlyMap<string,GrantRow[]>)=>{
   const principalIdentity=shared?.identity??principal.identity;
   const principalExpiry=shared?.expires??principal.expiry;
   let permission:{identity:string;expires_at:number};
   let delegated_grant:{id:string;revision:number;digest:string}|undefined;
   if(actor.kind==='capture_policy'||actor.kind==='notification_policy')permission=await currentIntegrationPolicyAuthority(options,actor,{...target,resource_binding_id:reviewed.scope.resource_binding_id},purpose,tx);
   else if(actor.kind==='human')permission={identity:principalIdentity,expires_at:principalExpiry};
   else{
    if(tx&&tool&&access<=Date.now())throw changed();
    // NOWAIT bounds row contention without changing the scalar autocommit
    // boundary. The caller-owned execution path keeps its original lock.
    const result=grants?{rows:grants.get(grantKey(target,reviewed.scope.resource_binding_id))??[]}:await toolCommand(tx??db).execute(sql`SELECT id, revision, operations, expires_at${observation?sql`,xmin::text AS version`:sql.empty()} FROM app_integration_principal_grants
     WHERE org_id=${owner.org_id} AND owner_user_id=${owner.user_id} AND installation_id=${target.installation_id}
     AND resource_binding_id=${reviewed.scope.resource_binding_id} AND account_ref=${target.account_ref} AND store_key=${target.store_key}
     AND principal_kind=${actor.kind} AND principal_id=${actor.principal_id} AND revoked_at IS NULL
     ${observation&&!tx?sql`ORDER BY id FOR SHARE NOWAIT`:sql`FOR SHARE`}`);
    const rows=result.rows as {id:string;revision:number;operations:string[];expires_at:Date|string;version?:string}[];
    if(observation&&rows.some(row=>!observation.before.some(r=>r.kind==='grant'&&r.id===row.id&&r.version===row.version)))throw changed();
    const operation=tool?.operation??'read';
    if(tool&&rows.length>1)throw ambiguous();
    if(rows.length!==1||!rows[0]!.operations.includes(operation))throw appDataDenied();
    const row=rows[0]!;
    const grantExpiry=new Date(row.expires_at);
    if(tool&&!Number.isFinite(grantExpiry.getTime()))throw changed();
    permission={identity:JSON.stringify([principalIdentity,row.id,row.revision,operation]),expires_at:Math.min(principalExpiry,grantExpiry.getTime())};
    if(tool)delegated_grant={id:row.id,revision:row.revision,digest:appDataDigest({kind:'independent_integration_tool_grant',id:row.id,revision:row.revision,principal:principalIdentity,
     target:{...target,resource_binding_id:reviewed.scope.resource_binding_id},operation,expires_at:grantExpiry.toISOString()})};
   }
   const expires_at=Math.min(actionDeadline,reviewed.expires_at,permission.expires_at);
   if(!permission.identity||!Number.isFinite(expires_at))throw tool?changed():appDataDenied();
   const now=Date.now();
   if(tool&&!Number.isFinite(now))throw changed();
   if(expires_at<=now)throw tool&&expires_at>started?changed():appDataDenied();
   if(tool&&!delegated_grant)throw appDataDenied();
   return {...reviewed,...(!tool&&transportDigest?{transport_digest:transportDigest}:{}),...(delegated_grant?{delegated_grant}:{}),authority:{consent_id:delegated_grant?.id??null,consent_digest:delegated_grant?.digest??null,data_policy_digest:reviewed.data_policy_digest},
    resource_binding_id:reviewed.scope.resource_binding_id,resource_key:reviewed.scope.resource_key,
    identity:JSON.stringify([permission.identity,reviewed.scope,reviewed.connection,reviewed.data_policy_digest,...(tool?[reviewed.action_consents??[]]:[])]),expires_at};
  };
 }
 type DataAccount=import('./app-integration-data-gateway.js').AppIntegrationCurrentAccount;
 async function reviewTransport(reviewed:DataAccount,tx?:AppRunTransaction){
  const registry=await withRegistryGeneration(()=>getAppConnectionSessionRegistry(tx));
  const proof=registry.dataTransportIdentity(reviewed.scope,reviewed.profile as Parameters<typeof registry.dataRuntime>[1]);
  if(!reviewed.transport_digest||proof.digest!==reviewed.transport_digest)throw staleTransport();
  return appDataDigest(proof);
 }
 const journal={
  async begin(row:AppIntegrationInvocation){const context=metadataSchema.parse({caller:row.caller,target:row.target,authority:row.context});
   if(Buffer.byteLength(JSON.stringify(context))>32768)throw appDataDenied();
   const result=await db.execute(sql`INSERT INTO app_integration_data_invocations(request_id,org_id,owner_user_id,installation_id,principal_kind,principal_id,purpose,
    authority_identity,authority_expires_at,operation,input_digest,context,state,revision,expires_at)
    VALUES(${row.context.request_id},${row.caller.org_id},${row.caller.user_id},${row.target.installation_id},${row.caller.kind},${row.caller.principal_id},${row.purpose},
    ${row.identity},${new Date(row.authority_expires_at)},${row.context.operation},${row.context.input_digest},${JSON.stringify(context)}::jsonb,'inflight',1,${new Date(row.context.expires_at)})
    ON CONFLICT(request_id) DO NOTHING RETURNING request_id`);return result.rows.length===1;},
  async read(id:string,tx?:AppRunTransaction):Promise<AppIntegrationInvocation|null>{
   const result=await (tx??db).execute(sql`SELECT * FROM app_integration_data_invocations WHERE request_id=${id} ${tx?sql`FOR SHARE`:sql.empty()}`);
   const row=result.rows[0] as {request_id:string;revision:number;context:unknown;authority_identity:string;authority_expires_at:Date|string;purpose:AppIntegrationSourcePurpose;state:AppIntegrationInvocation['state']}|undefined;
   if(!row||row.request_id!==id||row.revision!==1)return null;
   const context=metadataSchema.parse(row.context);return {caller:context.caller,target:context.target,purpose:row.purpose,
    identity:row.authority_identity,authority_expires_at:new Date(row.authority_expires_at).getTime(),context:context.authority,state:row.state};},
  // The immutable invocation cannot become terminal while we resolve the
  // current principal and successor. Release the lock before external I/O.
  async withProof<T>(id:string,work:(tx:AppRunTransaction,locked:AppIntegrationInvocation|null,review:(account:DataAccount)=>Promise<string>)=>Promise<T>):Promise<T>{
   // A waiting SELECT can see an unchanged invocation while other rows
   // change. Each later authority statement needs its own fresh snapshot.
   return db.transaction(async tx=>work(tx,await this.read(id,tx),current=>reviewTransport(current,tx)),
    {isolationLevel:'read committed'});
  },
  async finish(id:string,state:'completed'|'indeterminate',original:AppIntegrationInvocation,deadline:number){
   const context=JSON.stringify({caller:original.caller,target:original.target,authority:original.context});
   // Acquire ownership before evaluating the clock. An UPDATE predicate alone
   // can be evaluated before waiting on a competing row lock.
   const result=await db.execute(sql`WITH locked AS MATERIALIZED (
    SELECT request_id,expires_at,authority_expires_at FROM app_integration_data_invocations
    WHERE request_id=${id} AND org_id=${original.caller.org_id} AND state='inflight' AND revision=1
     AND authority_identity=${original.identity} AND purpose=${original.purpose} AND context=${context}::jsonb
     AND authority_expires_at=${new Date(original.authority_expires_at)} AND expires_at=${new Date(original.context.expires_at)}
    FOR UPDATE
   ) UPDATE app_integration_data_invocations AS invocation
    SET state=${state},revision=revision+1,updated_at=clock_timestamp()
    FROM locked WHERE invocation.request_id=locked.request_id
    ${state==='completed'?sql`AND clock_timestamp()<LEAST(locked.expires_at,locked.authority_expires_at,${new Date(deadline)}::timestamptz)`:sql.empty()}
    RETURNING invocation.request_id`);
   return result.rowCount===1&&result.rows.length===1&&result.rows[0]?.request_id===id;
  }
 };
 const staleTransport=()=>new AppError('Integration transport changed','APP_STALE',409);
 const gateway=createAppIntegrationDataGateway<AppRunTransaction>({journal,
  account:(caller,target,purpose,tx,phase)=>account(caller,target,purpose,tx,undefined,undefined,undefined,phase),
  async preauthenticate(scope,authorization){await (await import('./app-connection-session-registry.js')).preauthenticateAppConnectionTransport(scope,authorization);},
  reviewTransport,
  async authenticate(scope,authorization,pin){
   const registry=await withRegistryGeneration(()=>getAppConnectionSessionRegistry());
   registry.authenticate(scope,authorization);
   if(!pin||appDataDigest(registry.dataTransportIdentity(scope))!==pin)throw staleTransport();
  },
  async transport(resolve,request,signal,boundary){
   // A materialized account cannot establish authority after a journal wait.
   if(typeof resolve!=='function'||!boundary)throw staleTransport();
   let deadline=Date.parse(request.expires_at);
   const checkTime=()=>{if(!Number.isFinite(deadline)||!(deadline>Date.now()))throw staleTransport();signal.throwIfAborted();};
   checkTime();
   const runtime=await journal.withProof(request.request_id,async(tx,locked)=>{
    await boundary.check(locked);
    checkTime();
    const reviewed=await resolve(tx);
    deadline=Math.min(deadline,reviewed.expires_at);
    checkTime();
    const registry=await withRegistryGeneration(()=>getAppConnectionSessionRegistry(tx));
    checkTime();
    const profile=reviewed.profile as Parameters<typeof registry.dataRuntime>[1];
    const proof=registry.dataTransportIdentity(reviewed.scope,profile);
    if(proof.digest!==reviewed.transport_digest)throw staleTransport();
    boundary.verify(reviewed,appDataDigest(proof));
    return registry.dataRuntime(reviewed.scope,profile,()=>{checkTime();boundary.sending();});
   });
   checkTime();
   return runtime.request(request,signal);
  }
 });
 return Object.freeze({...gateway,
  mint:(...args:Parameters<typeof gateway.mint>)=>withRegistryGeneration(()=>gateway.mint(...args)),
  dispatch:(...args:Parameters<typeof gateway.dispatch>)=>withRegistryGeneration(()=>gateway.dispatch(...args)),
  callback:(...args:Parameters<typeof gateway.callback>)=>withRegistryGeneration(()=>gateway.callback(...args)),
  toolAccounts:(...args:Parameters<typeof toolAccounts>)=>withToolDeadline(args[0]?.access_expires_at,()=>withRegistryGeneration(()=>toolAccounts(...args))),
  toolAccount:(...args:Parameters<typeof toolAccount>)=>withToolDeadline(args[0]?.access_expires_at,()=>withRegistryGeneration(()=>toolAccount(...args))),
 });
}
