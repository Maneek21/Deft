import { isDeepStrictEqual } from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {and,eq,isNull,sql} from 'drizzle-orm';
import {canonicalAppDataJson} from '@deft/app-kit/core';
import {AppIntegrationToolsDeclarationSchema,parseAppIntegrationToolDeclaredInput,type AppIntegrationToolDeclaration} from '../../../../packages/app-kit/src/app-integration-tools.js';
import type {AppIntegrationToolCaller} from './app-integration-tool-authority.js';

export type InstalledToolCaller={kind:'personal_mcp'|'defty';org_id:string;user_id:string;token_id?:string;employee_id?:string;conversation_id?:string};
export type InstalledToolSchema={name:string;description:string;inputSchema:Record<string,unknown>;annotations:{readOnlyHint:boolean}};
type Candidate={installation_id:string;account_ref:string;declaration:AppIntegrationToolDeclaration};
const unavailable=()=>Error('APP_INSTALLED_TOOL_UNAVAILABLE');
const writeOperations=new Set(['record_create','record_save','prepare_action','prepare_resource_action','prepare_record_mirror']);
export function installedToolIsWrite(declaration:AppIntegrationToolDeclaration){return declaration.data_operations.some(operation=>writeOperations.has(operation));}

/** The name is usable only for one current installation and one signed schema.
 * Multiple account rows inside that installation are selected by the declaration;
 * the existing execution gateway refuses ambiguous or missing account selectors. */
export function uniqueInstalledTools(candidates:readonly Candidate[],reserved:Iterable<string>=[]){
 const blocked=new Set(reserved),byName=new Map<string,Candidate[]>();
 for(const candidate of candidates){const name=candidate.declaration.key;if(blocked.has(name))continue;const group=byName.get(name)??[];group.push(candidate);byName.set(name,group);}
 return [...byName.values()].filter(group=>new Set(group.map(row=>row.installation_id)).size===1&&group.every(row=>canonicalAppDataJson(row.declaration)===canonicalAppDataJson(group[0]!.declaration)))
  .map(group=>group[0]!).sort((a,b)=>a.declaration.key.localeCompare(b.declaration.key));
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
 if(caller.kind==='personal_mcp'){
  if(!caller.token_id)throw unavailable();
  const [{db},{mcpTokens}]=await Promise.all([import('./db.js'),import('@deft/db/schema')]);
  const [token]=await db.select().from(mcpTokens).where(and(eq(mcpTokens.org_id,caller.org_id),eq(mcpTokens.user_id,caller.user_id),eq(mcpTokens.id,caller.token_id),eq(mcpTokens.principal_kind,'human'),isNull(mcpTokens.revoked_at)));
  if(!token||token.agent_employee_id)throw unavailable();
  return {kind:'personal_mcp',org_id:token.org_id,user_id:token.user_id,principal_id:token.id,authorization_version:token.app_run_authorization_version,access_expires_at:Date.now()+300000};
 }
 if(caller.kind!=='defty')throw unavailable();
 return {kind:'defty',org_id:caller.org_id,user_id:caller.user_id,principal_id:caller.user_id,employee_id:caller.employee_id,conversation_id:caller.conversation_id,access_expires_at:Date.now()+300000};
}

type Target = { installation_id:string; account_ref:string; store_key:string; operation:string };

// Per request only. Never share a result with another caller or a later list.
export async function checkAccounts<T extends Target, R>(inputs: T[], check: (input:T) => Promise<R>) {
  const keys = inputs.map(row => JSON.stringify([row.installation_id,row.account_ref,row.store_key,row.operation]));
  const queue = new Map(inputs.map((row,i) => [keys[i]!,row] as const)).entries();
  const results = new Map<string,R>();
  async function worker() {
    for (const [key,row] of queue) {
      try { results.set(key,await check(row)); }
      catch { /* A failed live check never falls back to previous access. */ }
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

async function candidatesFor(actor:AppIntegrationToolCaller, requested?: string, reserved: Iterable<string> = []) {
  const [{db},{getAppIntegrationDataGateway}] = await Promise.all([import('./db.js'),import('./app-integration-runtime-gateway.js')]);
  const blocked = new Set(reserved);
  // Read installation, exact effective snapshot, membership and grant together.
  // Re-read after live gateway checks so a concurrent change discards the fill.
  const current = () => db.execute(sql`
    SELECT g.org_id, g.owner_user_id, g.principal_id, g.principal_kind, g.id, g.revision, g.installation_id, g.account_ref, g.store_key, g.operations,
      g.resource_binding_id, i.lifecycle_epoch, i.grant_epoch, i.active_version_id, i.active_grant_snapshot_id,
      m.role, m.app_run_authorization_version AS membership_revision, t.scopes,
      v.manifest->'integration_tools' AS tools, s.canonical_snapshot->'integration_tools' AS approved
    FROM app_integration_principal_grants g
    JOIN app_installations i ON i.org_id=g.org_id AND i.id=g.installation_id
    JOIN app_versions v ON v.org_id=i.org_id AND v.id=i.active_version_id
    JOIN app_grant_snapshots s ON s.org_id=i.org_id AND s.id=i.active_grant_snapshot_id
      AND s.app_installation_id=i.id AND s.app_version_id=v.id AND s.snapshot_kind='effective'
    JOIN org_members m ON m.org_id=g.org_id AND m.user_id=g.owner_user_id AND m.is_active
    LEFT JOIN mcp_tokens t ON t.org_id=g.org_id AND t.user_id=g.owner_user_id AND t.id=g.principal_id
      AND t.revoked_at IS NULL AND t.principal_kind='human' AND t.agent_employee_id IS NULL
    WHERE g.org_id=${actor.org_id} AND g.owner_user_id=${actor.user_id} AND g.principal_kind=${actor.kind}
      AND g.principal_id=${actor.principal_id} AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
      AND i.state='active' AND (${actor.kind} <> 'personal_mcp' OR t.app_run_authorization_version=${actor.authorization_version ?? null})
    ORDER BY g.id`);
  const {rows} = await current();
  const pending = rows.flatMap(row => {
    const { tools, approved, ...revision } = row;
    return catalogDeclarations(revision, tools,approved)
      .filter(d => (!requested || requested === d.key) && !blocked.has(d.key) && d.visibility === 'delegated_tools'
        && d.store_key === row.store_key && Array.isArray(row.operations) && row.operations.includes(d.operation))
      .map(declaration => ({ installation_id:String(row.installation_id), account_ref:String(row.account_ref),
        store_key:declaration.store_key, operation:declaration.operation, row, declaration }));
  });
  if (!pending.length) return [];
  const gateway = getAppIntegrationDataGateway();
  const accounts = !requested && actor.kind === 'personal_mcp'
    ? await gateway.toolAccounts(actor,pending.map(({installation_id,account_ref,store_key,operation}) => ({installation_id,account_ref,store_key,operation})))
    : await checkAccounts(pending, ({installation_id,account_ref,store_key,operation}) =>
      gateway.toolAccount(actor,{installation_id,account_ref,store_key},operation));
  if (!isDeepStrictEqual(rows,(await current()).rows)) throw unavailable();
  const candidates:Candidate[] = [];
  pending.forEach(({installation_id,account_ref,row,declaration},index) => {
    const account = accounts[index];
    const grant = account?.delegated_grant;
    if (!account || !grant || account.expires_at <= Date.now() || account.scope.org_id !== actor.org_id
      || account.scope.installation_id !== installation_id || account.scope.app_version_id !== row.active_version_id
      || account.scope.grant_snapshot_id !== row.active_grant_snapshot_id
      || account.scope.resource_binding_id !== row.resource_binding_id
      || grant.id !== row.id || grant.revision !== row.revision) return;
    candidates.push({installation_id,account_ref,declaration});
  });
  return candidates;
}

export async function installedToolSchemas(caller:InstalledToolCaller,reserved:Iterable<string>=[]):Promise<InstalledToolSchema[]>{
 const actor=await actorFor(caller);
 return uniqueInstalledTools(await candidatesFor(actor, undefined, reserved),reserved).map(({declaration})=>({name:declaration.key,description:declaration.description,inputSchema:declaration.input_schema,annotations:{readOnlyHint:!installedToolIsWrite(declaration)}}));
}

export async function resolveInstalledTool(name: string, caller: InstalledToolCaller, reserved: Iterable<string>) {
 const actor = await actorFor(caller);
 const match = uniqueInstalledTools(await candidatesFor(actor, name, reserved), reserved).find(row => row.declaration.key === name);
 if (!match) return undefined;
 const { installation_id, declaration } = match;
 return async (raw: unknown) => {
 const input = parseAppIntegrationToolDeclaredInput(declaration, raw);
 const {executeIntegrationTool}=await import('./app-integration-tool-runtime.js');
 return executeIntegrationTool(actor,{schema_version:'deft.app_integration_tool.v1',installation_id,request_id:installedToolRequestId(actor,declaration,input),tool_key:name,input});
 };
}

export async function executeInstalledTool(name:string,raw:unknown,caller:InstalledToolCaller){
 const execute = await resolveInstalledTool(name, caller, []);
 if (!execute) throw unavailable();
 return execute(raw);
}
