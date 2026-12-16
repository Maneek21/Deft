import {toolCommand} from './app-integration-tool-authority.js';
import {AppError} from './app-errors.js';
import {appConsentDeadline,appConsentExpiryValid} from '@deft/app-kit/core';
import { and, eq, inArray, sql, asc } from 'drizzle-orm';
import {
  appResourceBindings, appRuntimeRegistrations, appRuntimeSessions,
  capabilityProviderSnapshots, orgMembers, users,
} from '@deft/db/schema';
import { attachmentFinalAuthorityIsCurrent } from './app-attachment-authority.js';
import { assertOwnerConnectionRegistration,type CurrentOwnerConnectionBindingFacts } from './app-owner-connection-authority.js';
import type { AppConnectionSessionRegistry } from './app-connection-session-registry.js';
import { CapabilityProviderDiscoverySnapshotSchema } from '@deft/shared';
import type { AppRunTransaction } from './app-run-repository.js';
import { APP_RESOURCE_SYNC_HOST_POLICY } from './app-resource-sync-policy.js';
import { loadReviewedAttachmentSyncDescriptor } from './app-attachment-sync-reviewed.js';
import { createAttachmentSyncDiscoverySnapshot, createLegacyPrePdfAttachmentSyncDiscoverySnapshot } from './app-attachment-sync-discovery.js';
import { digestAppGrantValue } from './app-grant-service.js';
import { validAttachmentSyncBindingContent } from './app-attachment-sync-content.js';
import { createAsyncAppAuthorityContentCache } from './app-authority-content-cache.js';

type Registration = typeof appRuntimeRegistrations.$inferSelect;
type Binding = typeof appResourceBindings.$inferSelect;
type Session = typeof appRuntimeSessions.$inferSelect;
type ProviderSnapshot = typeof capabilityProviderSnapshots.$inferSelect;
type Reviewed = Awaited<ReturnType<typeof loadReviewedAttachmentSyncDescriptor>>;

export type LiveAttachmentSyncBindingAuthority = Readonly<Reviewed & {
  connection_profile_required: boolean;
  owner_connection_admission?: Awaited<ReturnType<typeof assertOwnerConnectionRegistration>>;
  registration: Registration;
  binding: Binding;
  provider_snapshot: ProviderSnapshot;
  checked_at: Date;
}>;
export type LiveAttachmentSyncAuthority = Readonly<LiveAttachmentSyncBindingAuthority & { session: Session }>;

type BindingLocator = Readonly<{ org_id: string; resource_binding_id: string; clock: () => Date;
  binding_lock?: 'update';
  /** Private read-only point-fact batching; issuance/setup defaults stay unchanged. */
  batch_owner_connection_facts?:true;
  /** A failed tool lookup cannot establish that another name is unique. */
  strict_tool_read?:true;
  strict_tool_read_started_at?:number;
  onConnectionRegistry?: (registry: AppConnectionSessionRegistry) => void;
  prelocked_participant_ids?: readonly string[] }>;
type SessionLocator = Readonly<{ org_id: string; session_id: string;
  token_hash: string; clock: () => Date; resume?: Readonly<{ graceMs: number }> }>;

/** Participant kinds are read after waits without taking users locks after the
 * established member/App locks. Callers supply IDs from locked authority rows. */
export async function attachmentSyncParticipantsAreHuman(tx: AppRunTransaction,
  ownerUserId: string, operatorUserId: string): Promise<boolean> {
  const ids = [...new Set([ownerUserId, operatorUserId])];
  const rows = await toolCommand(tx).select({ id: users.id, kind: users.kind, is_agent: users.is_agent }).from(users).where(inArray(users.id, ids));
  return ids.every(id => rows.some(row => row.id === id && row.kind === 'human' && row.is_agent === false));
}

function currentTime(clock: () => Date): Date | null {
  const checked = clock();
  return checked instanceof Date && Number.isFinite(checked.getTime()) ? checked : null;
}

const validatedProviderSnapshots=createAsyncAppAuthorityContentCache<true>();
const invalidProviderProof=Symbol('invalid-provider-discovery-proof');
async function validProviderSnapshot(row: ProviderSnapshot, registration: Registration,
  binding: Binding, descriptor: Reviewed['descriptor'], closureLegacyPrePdf: boolean, reviewed:Reviewed): Promise<boolean> {
  const evidence={snapshot:{id:row.id,org_id:row.org_id,provider_kind:row.provider_kind,
    provider_instance_id:row.provider_instance_id,adapter_contract_version:row.adapter_contract_version,
    safe_snapshot:row.safe_snapshot,snapshot_digest:row.snapshot_digest,captured_at:row.captured_at.toISOString()},
    registration:{id:registration.id,owner_connection_admission_id:registration.owner_connection_admission_id,runtime_epoch:registration.runtime_epoch},
    binding:{org_id:binding.org_id,provider_snapshot_id:binding.provider_snapshot_id},descriptor,closureLegacyPrePdf,
    pins:{installation_id:reviewed.installation.id,app_version_id:reviewed.version.id,grant_snapshot_id:reviewed.grant.id,
      grant_snapshot_digest:reviewed.grant.snapshot_digest,lifecycle_epoch:reviewed.installation.lifecycle_epoch,grant_epoch:reviewed.installation.grant_epoch}};
  try{
    return await validatedProviderSnapshots({org_id:binding.org_id,app_version_id:reviewed.version.id},evidence,async()=>{
      if(!await reconstructProviderSnapshot(row,registration,binding,descriptor,closureLegacyPrePdf))throw invalidProviderProof;
      return true;
    });
  }catch(error){if(error===invalidProviderProof)return false;throw error;}
}

export async function verifyAttachmentProviderSnapshot(args:Parameters<typeof validProviderSnapshot>,strictToolRead:boolean){
  const valid=await validProviderSnapshot(...args);
  if(!valid&&strictToolRead)throw new AppError('Provider proof unavailable','APP_STALE',409);
  return valid;
}

/** Immutable discovery-schema proof only. Every live row, current admission,
 * membership, epoch and deadline check remains outside this content cache. */
async function reconstructProviderSnapshot(row: ProviderSnapshot, registration: Registration,
  binding: Binding, descriptor: Reviewed['descriptor'], closureLegacyPrePdf: boolean): Promise<boolean> {
  if (row.org_id !== binding.org_id || row.id !== binding.provider_snapshot_id
    || row.provider_kind !== 'app_runtime' || row.provider_instance_id !== registration.id
    || row.adapter_contract_version !== 'deft.app_runtime_channel.v3') return false;
  const parsed = CapabilityProviderDiscoverySnapshotSchema.safeParse(row.safe_snapshot);
  if (!parsed.success || parsed.data.snapshot_digest !== row.snapshot_digest
    || parsed.data.provider.org_id !== binding.org_id
    || parsed.data.provider.provider_kind !== 'app_runtime'
    || parsed.data.provider.provider_instance_id !== registration.id
    || parsed.data.adapter_contract_version !== 'deft.app_runtime_channel.v3'
    || new Date(parsed.data.captured_at).getTime() !== row.captured_at.getTime()) return false;
  const expected = await createAttachmentSyncDiscoverySnapshot({ org_id: binding.org_id,
    registration_id: registration.id, descriptor, captured_at: row.captured_at });
  if (expected.snapshot_digest === row.snapshot_digest
    && digestAppGrantValue(expected) === digestAppGrantValue(parsed.data)) return true;
  if (!closureLegacyPrePdf || registration.owner_connection_admission_id !== null) return false;
  const legacy = await createLegacyPrePdfAttachmentSyncDiscoverySnapshot({ org_id: binding.org_id,
    registration_id: registration.id, descriptor, captured_at: row.captured_at });
  return legacy.snapshot_digest === row.snapshot_digest
    && digestAppGrantValue(legacy) === digestAppGrantValue(parsed.data);
}

/** Caller owns any Run lock. All mutable human rows are locked before App,
 * then registration and binding; this reader does not create authority. */
export async function loadLiveAttachmentSyncBindingAuthority(tx: AppRunTransaction,
  input: BindingLocator): Promise<LiveAttachmentSyncBindingAuthority | null> {
  return loadAttachmentSyncBindingAuthority(tx, input, false);
}

/** Separate closure-only entrance for reviewed pre58 legacy registrations.
 * Runtime delivery and attachment custody never use the historical schema. */
export async function loadAttachmentSyncClosureBindingAuthority(tx: AppRunTransaction,
  input: BindingLocator): Promise<LiveAttachmentSyncBindingAuthority | null> {
  return loadAttachmentSyncBindingAuthority(tx, input, true);
}

/** Identity evidence for independent owner consent. Never an operational
 * reader: callers must separately attest fresh SID, policy bounds and review. */
export async function loadConsentContinuationBindingIdentity(tx: AppRunTransaction,input: BindingLocator){
  return loadAttachmentSyncBindingAuthority(tx,input,false,true);
}

/** A false content result conflates malformed evidence and internal failure.
 * In a tool lookup neither can prove that a sibling name is unique. */
export async function verifyAttachmentBindingContent(input:Parameters<typeof validAttachmentSyncBindingContent>[0],strictToolRead:boolean){
  const valid=await validAttachmentSyncBindingContent(input);
  if(!valid&&strictToolRead)throw new AppError('Binding proof unavailable','APP_STALE',409);
  return valid;
}

function failedBindingRead(input:BindingLocator,error:unknown){
  if(error instanceof AppError&&(error.code==='APP_CONNECTION_PROFILE_UNAVAILABLE'||error.details?.reason==='registry_changed'))throw error;
  if(input.strict_tool_read&&!(error instanceof AppError&&error.code==='APP_ACCESS_DENIED'&&error.status===403))throw error;
  return null;
}

async function loadAttachmentSyncBindingAuthority(tx: AppRunTransaction,
  input: BindingLocator, closureLegacyPrePdf: boolean, continuationIdentityOnly=false): Promise<LiveAttachmentSyncBindingAuthority | null> {
  const started=input.strict_tool_read_started_at??Date.now();
  const [locator] = await toolCommand(tx).select({
    owner_user_id: appResourceBindings.owner_user_id,
    registration_id: appResourceBindings.runtime_registration_id,
    installation_id: appResourceBindings.app_installation_id,
    resource_key: appResourceBindings.resource_key,
    operator_user_id: appRuntimeRegistrations.operator_user_id,
    registration_installation_id: appRuntimeRegistrations.app_installation_id,
  }).from(appResourceBindings).innerJoin(appRuntimeRegistrations, and(
    eq(appRuntimeRegistrations.org_id, appResourceBindings.org_id),
    eq(appRuntimeRegistrations.id, appResourceBindings.runtime_registration_id)))
    .where(and(eq(appResourceBindings.org_id, input.org_id),
      eq(appResourceBindings.id, input.resource_binding_id))).limit(1);
  if (!locator || locator.registration_installation_id !== locator.installation_id) return null;
  const participantIds = [...new Set([locator.owner_user_id, locator.operator_user_id])].sort();
  if (input.prelocked_participant_ids) {
    // Composite readers already hold their full participant set before App.
    // A changed locator must fail rather than introduce a later member lock.
    if (participantIds.some(id => !input.prelocked_participant_ids!.includes(id))) return null;
  } else {
    // The same sorted member -> App lock order, acquired as one scoped set.
    // Human-kind reads remain a separate post-wait statement; users are never locked.
    await toolCommand(tx).select({ id: orgMembers.id }).from(orgMembers).where(and(
      eq(orgMembers.org_id, input.org_id), inArray(orgMembers.user_id, participantIds)))
      .orderBy(asc(orgMembers.user_id)).for('share');
  }
  const members = await toolCommand(tx).select({ user_id: orgMembers.user_id, is_active: orgMembers.is_active,
    role: orgMembers.role, kind: users.kind, is_agent: users.is_agent })
    .from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id)).where(and(
      eq(orgMembers.org_id, input.org_id), inArray(orgMembers.user_id, participantIds)));
  const owner = members.find(member => member.user_id === locator.owner_user_id);
  const operator = members.find(member => member.user_id === locator.operator_user_id);
  if (!owner?.is_active || (owner.kind !== 'human' || owner.is_agent !== false) || !['owner', 'admin', 'member'].includes(owner.role)
    || !operator?.is_active || (operator.kind !== 'human' || operator.is_agent !== false) || operator.role === 'guest') return null;
  let reviewed: Reviewed;
  try { reviewed = await loadReviewedAttachmentSyncDescriptor(tx, input.org_id,
    locator.installation_id, locator.resource_key); }
  catch(error){return failedBindingRead(input,error);}
  // Fetch the rows in the same registration -> binding lock order. PostgreSQL
  // returns the current row after each lock wait; later identity comparisons
  // still reject any changed locator, version, grant, owner or epoch.
  const [registration] = await toolCommand(tx).select().from(appRuntimeRegistrations).where(and(
    eq(appRuntimeRegistrations.org_id, input.org_id), eq(appRuntimeRegistrations.id, locator.registration_id)))
    .limit(1).for('share');
  const [binding] = await toolCommand(tx).select().from(appResourceBindings).where(and(
    eq(appResourceBindings.org_id, input.org_id), eq(appResourceBindings.id, input.resource_binding_id)))
    .limit(1).for(input.binding_lock === 'update' ? 'update' : 'share');
  if(input.strict_tool_read&&!continuationIdentityOnly&&binding
    &&!appConsentExpiryValid(binding.consent_expires_at,binding.consent_lifetime??undefined))
    throw new AppError('Invalid consent deadline','APP_STALE',409);
  const batchOwnerFacts=input.batch_owner_connection_facts===true&&!continuationIdentityOnly&&!!registration?.owner_connection_admission_id&&!!binding;
  if(!continuationIdentityOnly&&!batchOwnerFacts){
    const pending=await toolCommand(tx).execute(sql`SELECT session_id FROM app_connection_consent_continuations WHERE org_id=${input.org_id} AND resource_binding_id=${input.resource_binding_id} AND record->'activation_started'='true'::jsonb AND record->>'state'<>'connected' LIMIT 1`);
    if(pending.rows.length){
      if(input.strict_tool_read)throw new AppError('Connection transition pending','APP_STALE',409);
      return null;
    }
  }
  let ownerAdmission,currentFacts:CurrentOwnerConnectionBindingFacts|undefined;
  if (registration?.owner_connection_admission_id) {
    try { ownerAdmission = await assertOwnerConnectionRegistration(tx, registration, { owner_user_id: locator.owner_user_id,
      resource_key: locator.resource_key, lockedReviewed: reviewed, strictToolRead:input.strict_tool_read, onConnectionRegistry: input.onConnectionRegistry,
      ...(batchOwnerFacts?{currentBindingRead:{binding:binding!,strictToolRead:input.strict_tool_read,onFacts:(facts:CurrentOwnerConnectionBindingFacts)=>{currentFacts=facts;}}}:{}) }); }
    catch(error){return failedBindingRead(input,error);}
  } else if (owner.role === 'member') return null;
  if (!registration || !binding || registration.state !== 'active' || registration.runtime_epoch < 1
    || registration.contract_version !== 'deft.app_runtime_channel.v3'
    || registration.operator_user_id !== locator.operator_user_id
    || registration.reviewed_by_user_id !== locator.owner_user_id
    || registration.app_installation_id !== reviewed.installation.id
    || registration.app_version_id !== reviewed.version.id
    || registration.grant_snapshot_id !== reviewed.grant.id
    || binding.state !== 'active' || binding.runtime_registration_id !== registration.id
    || binding.registration_contract_version !== registration.contract_version
    || binding.app_installation_id !== reviewed.installation.id
    || binding.app_version_id !== reviewed.version.id
    || binding.grant_snapshot_id !== reviewed.grant.id
    || binding.owner_user_id !== locator.owner_user_id
    || binding.reviewed_by_user_id !== locator.owner_user_id
    || binding.owner_scope !== 'private_user'
    || binding.resource_key !== reviewed.descriptor.key
    || binding.resource_family !== reviewed.descriptor.resource_type
    || binding.descriptor_digest !== reviewed.descriptor_digest
    || binding.provider_kind !== 'app_runtime'
    || binding.provider_instance_id !== registration.id
    || binding.operation_name !== `sync_${binding.resource_key}`
    || binding.interface_identity !== `deft.resource_sync.v3:${input.org_id.toLowerCase()}:${reviewed.installation.id.toLowerCase()}:${binding.resource_key}`
    || binding.risk_class !== APP_RESOURCE_SYNC_HOST_POLICY.risk_class
    || binding.review_requirement !== APP_RESOURCE_SYNC_HOST_POLICY.review_requirement
    || binding.review_scope !== APP_RESOURCE_SYNC_HOST_POLICY.review_scope
    || binding.retry_class !== APP_RESOURCE_SYNC_HOST_POLICY.retry_class
    || binding.retention_class !== APP_RESOURCE_SYNC_HOST_POLICY.retention_class
    || !binding.reviewed_at||!appConsentExpiryValid(binding.consent_expires_at,binding.consent_lifetime??undefined)
    || appConsentDeadline(binding.consent_expires_at,binding.consent_lifetime??undefined)<=binding.reviewed_at.getTime()
    || binding.consent_lifetime==='until_revoked'&&ownerAdmission?.policy.allow_until_revoked!==true) return null;
  if(!await verifyAttachmentBindingContent({org_id:input.org_id,operator_user_id:registration.operator_user_id,
    binding,reviewed,...(ownerAdmission?{owner_connection_admission:ownerAdmission.reference}:{})},input.strict_tool_read===true))return null;
  let providerSnapshot:ProviderSnapshot|undefined;
  if(batchOwnerFacts){
    if(!currentFacts||currentFacts.org_id!==input.org_id||currentFacts.owner_user_id!==binding.owner_user_id
      ||currentFacts.operator_user_id!==registration.operator_user_id||currentFacts.resource_binding_id!==binding.id
      ||currentFacts.runtime_registration_id!==registration.id)return null;
    providerSnapshot=currentFacts.provider_snapshot;
  }else [providerSnapshot] = await toolCommand(tx).select().from(capabilityProviderSnapshots).where(and(
    eq(capabilityProviderSnapshots.org_id, input.org_id),eq(capabilityProviderSnapshots.id, binding.provider_snapshot_id))).limit(1);
  if (!providerSnapshot) return null;
  try { if (!await verifyAttachmentProviderSnapshot([providerSnapshot, registration, binding,
    reviewed.descriptor, closureLegacyPrePdf, reviewed],input.strict_tool_read===true)) return null; }
  catch(error){return failedBindingRead(input,error);}
  // The final helper below performs this same participant-kind read after the
  // provider proof. No wait or effect separates these adjacent final predicates.
  const checkedAt = currentTime(input.clock);
  if(input.strict_tool_read&&!continuationIdentityOnly&&(!checkedAt||!Number.isFinite(started)
    ||binding.consent_expires_at&&(!Number.isFinite(binding.consent_expires_at.getTime())
      ||binding.consent_expires_at.getTime()>started&&binding.consent_expires_at<=checkedAt)))
    throw new AppError('Binding expired during review','APP_STALE',409);
  if (!checkedAt || !continuationIdentityOnly && appConsentDeadline(binding.consent_expires_at,binding.consent_lifetime??undefined)<=checkedAt.getTime()
    || !await attachmentFinalAuthorityIsCurrent(tx, [binding.owner_user_id, registration.operator_user_id], { clock: input.clock, strict_tool_read:input.strict_tool_read, strict_tool_read_started_at:started, expires_at: continuationIdentityOnly||binding.consent_lifetime==='until_revoked' ? [] : [binding.consent_expires_at!] })) return null;
  return Object.freeze({ ...reviewed, registration, binding, provider_snapshot: providerSnapshot,
    owner_connection_admission: ownerAdmission,
    connection_profile_required: ownerAdmission?.snapshot.connection_profile !== undefined,
    checked_at: checkedAt });
}

/** V3 token/hash and stored target are disjoint from the v1 action channel. */
export async function loadLiveAttachmentSyncAuthority(tx: AppRunTransaction,
  input: SessionLocator): Promise<LiveAttachmentSyncAuthority | null> {
  const [locator] = await toolCommand(tx).select({ resource_binding_id: appRuntimeSessions.resource_binding_id,
    runtime_registration_id: appRuntimeSessions.runtime_registration_id,
    operator_user_id: appRuntimeSessions.operator_user_id,
    audience: appRuntimeSessions.audience, runtime_binding_id: appRuntimeSessions.runtime_binding_id })
    .from(appRuntimeSessions).where(and(eq(appRuntimeSessions.org_id, input.org_id),
      eq(appRuntimeSessions.id, input.session_id), eq(appRuntimeSessions.token_hash, input.token_hash)))
    .limit(1);
  if (!locator || locator.audience !== 'app_resource_sync'
    || locator.runtime_binding_id !== null || !locator.resource_binding_id) return null;
  const bindingAuthority = await loadLiveAttachmentSyncBindingAuthority(tx, {
    org_id: input.org_id, resource_binding_id: locator.resource_binding_id, clock: input.clock,batch_owner_connection_facts:true,
  });
  if (!bindingAuthority || bindingAuthority.registration.id !== locator.runtime_registration_id
    || bindingAuthority.registration.operator_user_id !== locator.operator_user_id) return null;
  await toolCommand(tx).execute(sql`SELECT id FROM app_runtime_sessions WHERE org_id = ${input.org_id}
    AND id = ${input.session_id} FOR UPDATE`);
  const [session] = await toolCommand(tx).select().from(appRuntimeSessions).where(and(
    eq(appRuntimeSessions.org_id, input.org_id), eq(appRuntimeSessions.id, input.session_id),
    eq(appRuntimeSessions.token_hash, input.token_hash))).limit(1);
  if (!await attachmentSyncParticipantsAreHuman(tx, bindingAuthority.binding.owner_user_id,
    bindingAuthority.registration.operator_user_id)) return null;
  const checkedAt = currentTime(input.clock);
  const expired = !!session && !!checkedAt && session.expires_at <= checkedAt;
  // Same grace-window resume as the v1 action channel: a lapsed until_revoked
  // lease may resume only within the window, with every other predicate intact.
  let resuming = false;
  if (input.resume?.graceMs !== undefined && session && checkedAt
    && session.renewal_lifetime === 'until_revoked' && expired) {
    resuming = (await import('./app-runtime-renewal.js')).runtimeSessionResumable(session.expires_at, checkedAt, input.resume.graceMs);
  }
  if (!session || !checkedAt || session.audience !== 'app_resource_sync'
    || session.runtime_binding_id !== null
    || session.resource_binding_id !== bindingAuthority.binding.id
    || session.runtime_registration_id !== bindingAuthority.registration.id
    || session.operator_user_id !== bindingAuthority.registration.operator_user_id
    || session.runtime_epoch !== bindingAuthority.registration.runtime_epoch
    || session.lifecycle_epoch !== bindingAuthority.installation.lifecycle_epoch
    || session.grant_epoch !== bindingAuthority.installation.grant_epoch
    || session.revoked_at || (expired && !resuming)
    || appConsentDeadline(bindingAuthority.binding.consent_expires_at,bindingAuthority.binding.consent_lifetime??undefined)<=checkedAt.getTime()) return null;
  if(session.renewal_lifetime==='until_revoked'){
    if(session.renewable_until!==null||!session.renewal_web_session_id||!session.renewal_operator_role||bindingAuthority.binding.consent_lifetime!=='until_revoked')return null;
    const {runtimeRenewalPersistentPrincipal}=await import('./app-runtime-renewal.js');
    if(!await runtimeRenewalPersistentPrincipal(tx,{org_id:input.org_id,operator_user_id:session.operator_user_id,role:session.renewal_operator_role}))return null;
  }
  if (!await attachmentFinalAuthorityIsCurrent(tx, [bindingAuthority.binding.owner_user_id, bindingAuthority.registration.operator_user_id],
    { clock: input.clock, expires_at: [...(resuming?[]:[session.expires_at]), ...(bindingAuthority.binding.consent_expires_at?[bindingAuthority.binding.consent_expires_at]:[])] })) return null;
  return Object.freeze({ ...bindingAuthority, session, checked_at: checkedAt });
}
