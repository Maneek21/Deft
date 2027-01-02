import {appConsentDeadline} from '@deft/app-kit/core';
import {and,eq} from 'drizzle-orm';
import {isDeepStrictEqual} from 'node:util';
import {AppDataConsentSnapshotSchema} from '@deft/app-kit/core';
import {appDataConsents,appVersions,appGrantSnapshots} from '@deft/db/schema';
import {AppError} from './app-errors.js';
import {appDataDigest} from './app-data-authority.js';
import {parseAppAuthorityManifest} from './app-authority-manifest.js';
import {resourceObservationBindingAuthority,loadObservationConnection} from './app-resource-observation-authority.js';
import type {AppRunTransaction} from './app-run-repository.js';
import type {AppLocalJobSnapshot} from '../../../../packages/app-kit/src/local-job.js';
import type {AppConnectionSessionScope} from '@deft/app-kit/core';
export const localJobDenied=()=>new AppError('Local job authority ended','APP_ACCESS_DENIED',403);
/** Reuses only the live resource/connected-account readers. Observation
 * consent, channel credential, human SID and effect grants are not reused. */
export async function currentLocalJobConnection(tx:AppRunTransaction,scope:AppConnectionSessionScope,pins:{session_id:string;runtime_session_ref:string;account_ref:string},clock=()=>new Date()){
 const authority=await resourceObservationBindingAuthority(tx,scope.org_id,scope.resource_binding_id,clock),connection=await loadObservationConnection(tx,authority,pins.session_id);
 if(!isDeepStrictEqual(connection.scope,scope)||connection.runtime_session_ref!==pins.runtime_session_ref||connection.account!.account_ref!==pins.account_ref)throw localJobDenied();return connection;
}
export type LocalJobScheduleContext={
 connection:Awaited<ReturnType<typeof currentLocalJobConnection>>;
 receiptCustodyGeneration:number|null;
 stores:ReturnType<typeof parseAppAuthorityManifest>['record_stores'];
 policy:NonNullable<ReturnType<typeof parseAppAuthorityManifest>['owner_connections']>[number]|undefined;
 consents:Map<string,{row:typeof appDataConsents.$inferSelect;proof:ReturnType<typeof AppDataConsentSnapshotSchema.parse>}|null>;
};
export async function loadLocalJobScheduleContext(tx:AppRunTransaction,scope:AppConnectionSessionScope,pins:{session_id:string;runtime_session_ref:string;account_ref:string},clock=()=>new Date()):Promise<LocalJobScheduleContext>{
 const connection=await currentLocalJobConnection(tx,scope,pins,clock),receipt=connection.connection_receipt??connection.credential_repair?.receipt??connection.upgrade?.receipt??connection.reattachment?.receipt;
 const [version]=await tx.select().from(appVersions).where(and(eq(appVersions.org_id,scope.org_id),eq(appVersions.id,scope.app_version_id))).limit(1);
 const [grant]=await tx.select().from(appGrantSnapshots).where(and(eq(appGrantSnapshots.org_id,scope.org_id),eq(appGrantSnapshots.id,scope.grant_snapshot_id))).limit(1);
 if(!version||!grant)throw localJobDenied();
 const manifest=parseAppAuthorityManifest(version.manifest,{org_id:scope.org_id,app_version_id:scope.app_version_id});
 const stores=manifest.record_stores??[];
 if(!isDeepStrictEqual(stores,(grant.canonical_snapshot as {record_stores?:unknown}).record_stores??[]))throw localJobDenied();
 const policy=manifest.owner_connections?.find(row=>row.resource_key===scope.resource_key&&row.provider_profile_key===connection.profile.key&&row.runtime_requirement_key===connection.profile.runtime_requirement_key);
 return {connection,receiptCustodyGeneration:receipt?receipt.custody_generation:null,stores,policy,consents:new Map()};
}
export async function assertLocalJobScheduleForContext(tx:AppRunTransaction,ctx:LocalJobScheduleContext,snapshot:AppLocalJobSnapshot,clock=()=>new Date()){
 if(ctx.receiptCustodyGeneration!==null&&ctx.receiptCustodyGeneration!==snapshot.job.custody_generation)throw localJobDenied();
 if(!isDeepStrictEqual(ctx.connection.scope,snapshot.scope)||ctx.connection.runtime_session_ref!==snapshot.connection.runtime_session_ref||ctx.connection.account!.account_ref!==snapshot.connection.account_ref)throw localJobDenied();
 const store=ctx.stores?.find(row=>row.key===snapshot.store_key),policy=ctx.policy;
 if(!store||!policy||store.resource_key!==snapshot.scope.resource_key||store.runtime_requirement_key!==ctx.connection.profile.runtime_requirement_key
  ||!store.local_job_operations?.some(row=>row.key===snapshot.operation_key&&row.local_only===true)||appDataDigest(store)!==snapshot.record_authority.data_policy_digest)throw localJobDenied();
 const consentId=snapshot.record_authority.consent_id;
 let cached=ctx.consents.get(consentId);
 if(cached===undefined){
  const rows=await tx.select().from(appDataConsents).where(and(eq(appDataConsents.org_id,snapshot.scope.org_id),eq(appDataConsents.owner_user_id,snapshot.scope.owner_user_id),eq(appDataConsents.consent_id,consentId),eq(appDataConsents.state,'active'))).limit(2).for('share');
  cached=rows.length===1?{row:rows[0]!,proof:AppDataConsentSnapshotSchema.parse(rows[0]!.snapshot)}:null;
  ctx.consents.set(consentId,cached);
 }
 if(!cached)throw localJobDenied();
 const {row,proof}=cached,now=clock().getTime();
 if(!Number.isFinite(now)||row.consent_digest!==snapshot.record_authority.consent_digest||appDataDigest(proof)!==row.consent_digest||appConsentDeadline(row.expires_at,proof.consent_lifetime)<=now
  ||(row.expires_at?.toISOString()??null)!==snapshot.record_authority.consent_expires_at||proof.consent_lifetime!==snapshot.record_authority.consent_lifetime||!isDeepStrictEqual(proof.scope,snapshot.scope)||!isDeepStrictEqual(proof.store,store)
  ||proof.connection.session_id!==snapshot.connection.session_id||proof.connection.runtime_session_ref!==snapshot.connection.runtime_session_ref||proof.connection.account_ref!==snapshot.connection.account_ref
  ||(proof.consent_lifetime==='until_revoked'?policy.allow_until_revoked!==true:appConsentDeadline(row.expires_at,proof.consent_lifetime)>row.created_at.getTime()+policy.max_consent_seconds*1000)||Date.parse(snapshot.job.expires_at)>Math.min(appConsentDeadline(row.expires_at,proof.consent_lifetime),appConsentDeadline(snapshot.scope.consent_expires_at, snapshot.scope.consent_lifetime))||Date.parse(snapshot.job.expires_at)<=now)throw localJobDenied();
 return Math.min(appConsentDeadline(row.expires_at,proof.consent_lifetime),appConsentDeadline(snapshot.scope.consent_expires_at, snapshot.scope.consent_lifetime),Date.parse(snapshot.job.expires_at));
}
export async function currentLocalJobSchedule(tx:AppRunTransaction,snapshot:AppLocalJobSnapshot,clock=()=>new Date()){
 const ctx=await loadLocalJobScheduleContext(tx,snapshot.scope,snapshot.connection,clock);
 return assertLocalJobScheduleForContext(tx,ctx,snapshot,clock);
}
