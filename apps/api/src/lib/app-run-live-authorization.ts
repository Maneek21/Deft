import {type AppConsentLifetime} from '@deft/app-kit/core';
import { captureRuntimeAgent } from './app-experience-human-action-agent-capture.js';
import { loadRuntimeOwnerTarget,loadConsentContinuationOwnerTarget } from './app-runtime-owner-target.js';
import { assertOwnerConnectionRegistration } from './app-owner-connection-authority.js';
import { humanActionReleaseIsCurrent } from './app-experience-human-action-live.js';
import { actionBatchReleaseIsCurrent } from './app-action-batch-live.js';
import { createHash } from 'node:crypto';
import { isAppV5RuntimeActionsEnabled, isAppAttachmentBrokerEnabled, isAppOwnerConnectionsEnabled } from './env.js';
import type { z } from 'zod';
import {
  APP_RUN_CONTRACT_VERSIONS,
  AppRunAuthorizationSnapshotSchema,
  AppRunSafePreviewSchema,
  CapabilityProviderDiscoverySnapshotSchema,
  ModuleResourceRefV1Schema,
  RESOURCE_CONTRACT_VERSIONS,
  canonicalCapabilityJson,
  type AppRunActor,
  type AppRunAuthorizationSnapshot,
  type AppRunPolicySnapshot,
  type AppRunSubmission,
  type ModuleResourceRefV1,
} from '@deft/shared';
import {
  REVIEWED_AUTOMATION_POLICY,
  canonicalAppPrivateInterfaceIdentity,
  DeftAppManifestV1Schema,
  DeftAppManifestV2Schema,
  PublicActionDeclarationSchema,
  RuntimeObjectSchema,
  parseRuntimeAppManifest, parseNativeAppManifest,
  parseRuntimeObjectInput,
} from '@deft/app-kit/core';
import {
  agentEmployees,
  appActionBindings,
  appAutomationDefinitions,
  appAutomationFires,
  appDependencyLocks,
  appGrantSnapshots,
  appInstallations,
  appModuleBindings,
  appRuntimeBindings,
  appRuntimeRegistrations,
  appCanonicalClaims,
  appPublicEndpoints,
  appPublicIngress,
  appRuns,
  appVersions,
  capabilityProviderSnapshots,
  mcpConnections,
  mcpTokens,
  mcpToolOverrides,
  moduleInstallations,
  moduleRecords,
  moduleVersions,
  oauthAccessTokens,
  orgMembers,
  resourceRelationEdges,
  resourceRelationSets,
} from '@deft/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from './db.js';
import { personalWorkAllowedSql } from './agent-personal-work.js';
import { currentDailyUsage, nextDailyCount, nextDailyCost, nextResetAt } from './agent-daily-limit.js';
import { readModuleDirectResourceRelations } from './module-direct-resource-relations.js';
import type {
  AppRunExecutionAuthorizer,
  AppRunReadAuthorityRef,
} from './app-run-authorization.js';
import type {
  AppRunSafeView,
  AppRunTransaction,
} from './app-run-repository.js';
import { canonicalMcpToolName, isMcpToolEnabled } from './mcp-tool-identity.js';
import { isAgentToolDisabled } from './agent-tool-policy.js';
import { digestAppGrantValue } from './app-grant-service.js';
import { isConnectedAppProtocolVersion } from './app-connected-contract.js';
import {
  APP_RUN_APP_AUTHORITY_KINDS,
  AppRunCallerSurfaceSchema,
  appRelationAuthorityId,
  appResourceAuthorityId,
  projectPreparedAppAuthorityRefs,
  type AppRunPreparedAuthorityVector,
  type AppRunPreparedAuthorityVectorV1,
  type AppRunPreparedAuthorityVectorV2,
} from './app-run-prepared-input.js';
import { APP_AUTOMATION_POLICY_DIGEST, digestAppAutomationFireIdentity } from './app-automation-definition-service.js';
import { loadReviewedRuntimeAction } from './app-runtime-review.js';
import { APP_RUNTIME_CHANNEL_VERSION } from './app-runtime-contract.js';
import { publicEndpointReviewDigest } from './app-public-service.js';

import { captureReviewedNativeInTransaction, captureReviewedPublicNativeInTransaction } from './app-native-run-authorization.js';

const HOST_POLICY_VERSION = 'deft.app_run.host_policy.v1';
const APP_MCP_INVOKE_SCOPES = Object.freeze(['read:modules', 'invoke:apps'] as const);

type AuthorityRef = AppRunAuthorizationSnapshot['authority_refs'][number];
export type AppRunTokenAuthority = Readonly<{
  token_kind: 'mcp' | 'oauth';
  token_id: string;
}>;

export type AppRunTokenScopeAuthorization = Readonly<{
  org_id: string;
  authenticated_subject: AppRunActor;
  required_token_scopes: readonly string[];
  token_authorities: readonly AppRunTokenAuthority[];
}>;

type TokenScopeCheckInput = Readonly<{
  org_id: string;
  authenticated_subject: AppRunActor;
  required_token_scopes?: readonly string[];
}>;

export type AppRunAuthorizationCapture = Readonly<{
  org_id: string;
  authenticated_subject: AppRunActor;
  execution_actor: AppRunActor;
  provider_instance_id: string;
  provider_snapshot_id: string;
  operation_name: string;
  policy: AppRunPolicySnapshot;
  required_token_scopes?: readonly string[];
  token_authorities?: readonly AppRunTokenAuthority[];
  /** Host-only automation preparation. External callers never control this
   * input; the AppAction automation seam opts in after validating a claimed
   * fire and the exact approved definition. */
  allow_automation_execution?: boolean;
}>;

type InternalRunAuthorization = Readonly<{
  authorization_snapshot: Record<string, unknown>;
  provider_snapshot_id: string;
  origin_app_installation_id: string | null;
  origin_app_version_id: string | null;
  origin_app_binding_key: string | null;
  origin_runtime_binding_id: string | null;
  origin_native_binding_id: string | null;
  origin_public_endpoint_id: string | null;
  origin_public_ingress_id: string | null;
  origin_app_grant_snapshot_id: string | null;
  origin_app_automation_definition_id: string | null;
  origin_app_automation_fire_id: string | null;
  safe_preview: Record<string, unknown>;
  budget_reserved_at: Date | null;
  budget_reserved_count: number | null;
  budget_limit_at_reservation: number | null;
}>;

type AppVectorCaptureInput = Readonly<{
  org_id: string;
  initiating_actor: AppRunActor;
  execution_actor: AppRunActor;
  installation_id: string;
  app_version_id: string;
  binding_key: string;
  grant_snapshot_id: string;
  provider_instance_id: string;
  provider_snapshot_id: string;
  provider_snapshot_digest: string;
  operation_name: string;
  policy: AppRunPolicySnapshot;
  base_authorization: AppRunAuthorizationSnapshot;
  caller_surface: z.infer<typeof AppRunCallerSurfaceSchema>;
  automation_lineage?: Readonly<{
    definition_id: string;
    fire_id: string;
    expected_run_id?: string;
  }>;
  resource_refs: readonly ModuleResourceRefV1[];
  relation_refs: readonly Readonly<{
    source_ref: ModuleResourceRefV1;
    relation_key: string;
    selected_ref: ModuleResourceRefV1;
  }>[];
}>;

export type AppRunPreparedAppVerification = Readonly<{
  submission: AppRunSubmission;
  authority_vector: AppRunPreparedAuthorityVector;
}>;

const APP_AUTHORITY_KINDS = new Set<string>(APP_RUN_APP_AUTHORITY_KINDS);

function isAppAuthorityRef(ref: AuthorityRef): boolean {
  return APP_AUTHORITY_KINDS.has(ref.authority_kind);
}

function actorMatchesSurface(
  actor: AppRunActor,
  surface: z.infer<typeof AppRunCallerSurfaceSchema>,
  hasToken: boolean,
): boolean {
  if (surface === 'automation') return actor.actor_type === 'automation' && !hasToken;
  if (surface === 'human:ui' || surface === 'defty') {
    return actor.actor_type === 'human' && !hasToken;
  }
  if (surface === 'human:mcp') return actor.actor_type === 'human' && hasToken;
  if (surface === 'agent_employee:runtime') {
    return actor.actor_type === 'agent_employee' && !hasToken;
  }
  return actor.actor_type === 'agent_employee' && hasToken;
}

function authorityVersion(domain: string, value: unknown): string {
  return `sha256:${createHash('sha256')
    .update(`deft.app_run.authority.v1\0${domain}\0`)
    .update(canonicalCapabilityJson(value))
    .digest('hex')}`;
}

function actorIdentity(actor: AppRunActor): string {
  switch (actor.actor_type) {
    case 'human': return actor.user_id;
    case 'agent_employee': return actor.agent_employee_id;
    case 'system': return actor.system_id;
    case 'automation': return actor.automation_id;
    case 'app_public': return actor.ingress_id;
  }
}

function runActor(
  type: AppRunSafeView['execution_actor_type'] | AppRunSafeView['initiating_actor_type'],
  id: string,
  automationUserId?: string,
): AppRunActor {
  switch (type) {
    case 'human': return { actor_type: 'human', user_id: id };
    case 'agent_employee': return { actor_type: 'agent_employee', agent_employee_id: id };
    case 'system': return { actor_type: 'system', system_id: id };
    case 'automation': return {
      actor_type: 'automation',
      automation_id: id,
      ...(automationUserId ? { user_id: automationUserId } : {}),
    };
    case 'app_public': throw new Error('Public actor requires reviewed ingress ancestry');
  }
}

function sameAuthorityRefs(
  left: readonly AuthorityRef[],
  right: readonly AuthorityRef[],
): boolean {
  const encode = (ref: AuthorityRef) => `${ref.authority_kind}\0${ref.authority_id}\0${ref.version}`;
  if (left.length !== right.length) return false;
  const expected = new Set(right.map(encode));
  return left.every((ref) => expected.has(encode(ref)));
}

function automationRunPolicyMatches(policy: AppRunPolicySnapshot): boolean {
  return policy.risk_class === REVIEWED_AUTOMATION_POLICY.base_host_policy.risk_class
    && policy.review_requirement === REVIEWED_AUTOMATION_POLICY.base_host_policy.review_requirement
    && policy.review_scope === REVIEWED_AUTOMATION_POLICY.review_scope
    && policy.retry_class === REVIEWED_AUTOMATION_POLICY.base_host_policy.retry_class;
}

/**
 * Host-owned authorization snapshot builder and live verifier for governed
 * Runs. Callers receive only opaque versions; live rows remain authoritative.
 */
export class PostgresAppRunLiveAuthorization implements AppRunExecutionAuthorizer {
  private readonly preparedBatchCaptures=new WeakMap<AppRunTransaction,{
    key:string;expires_at:number;signal?:AbortSignal;participants:string[];
    capture?:Awaited<ReturnType<PostgresAppRunLiveAuthorization['captureReviewedRuntimeFreshInTransaction']>>;
  }>();
  /** Server-only lexical reuse of the exact authority rows already locked by
   * this transaction. No nomination or reuse survives the callback/commit. */
  async withPreparedResourceBatchCapture<T>(tx:AppRunTransaction,input:{org_id:string;user_id:string;runtime_binding_id:string;expires_at:number},run:()=>Promise<T>,signal?:AbortSignal):Promise<T>{
    if(this.preparedBatchCaptures.has(tx)||!Number.isFinite(input.expires_at)||input.expires_at<=Date.now())throw new Error('APP_RUN_AUTHORIZATION_STALE');
    signal?.throwIfAborted();
    const people=await tx.execute(sql<{id:string;kind:string;is_agent:boolean}>`SELECT u.id,u.kind,u.is_agent FROM users u
      WHERE u.id=${input.user_id} OR u.id=(SELECT registration.operator_user_id FROM app_runtime_bindings binding JOIN app_runtime_registrations registration ON registration.org_id=binding.org_id AND registration.id=binding.runtime_registration_id WHERE binding.org_id=${input.org_id} AND binding.id=${input.runtime_binding_id}) ORDER BY u.id FOR SHARE`);
    const rows=people.rows as {id:string;kind:string;is_agent:boolean}[];const participants=rows.map(person=>person.id);if(!participants.includes(input.user_id)||rows.some(person=>person.kind!=='human'||person.is_agent!==false))throw new Error('APP_RUN_AUTHORIZATION_STALE');
    this.preparedBatchCaptures.set(tx,{key:JSON.stringify([input.org_id,input.user_id,input.runtime_binding_id]),expires_at:input.expires_at,signal,participants});
    try{return await run();}finally{this.preparedBatchCaptures.delete(tx);}
  }
  async captureReviewedRuntimeInTransaction(tx:AppRunTransaction,input:Readonly<{org_id:string;user_id:string;runtime_binding_id:string}>){
    const scope=this.preparedBatchCaptures.get(tx);
    if(!scope)return this.captureReviewedRuntimeFreshInTransaction(tx,input);
    scope.signal?.throwIfAborted();
    if(scope.key!==JSON.stringify([input.org_id,input.user_id,input.runtime_binding_id])||scope.expires_at<=Date.now())throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const capture=scope.capture??await this.captureReviewedRuntimeFreshInTransaction(tx,input);
    if(!scope.participants.includes(capture.operator_user_id)||!isAppV5RuntimeActionsEnabled()||!isAppAttachmentBrokerEnabled()
      ||capture.registration.owner_connection_admission_id&&!isAppOwnerConnectionsEnabled()
      ||capture.owner_target_consent_expires_at&&capture.owner_target_consent_expires_at.getTime()<=Date.now())throw new Error('APP_RUN_AUTHORIZATION_STALE');
    scope.capture=capture;return capture;
  }

  constructor(
    private readonly appAutomationsEnabled: () => boolean = () => false,
  ) {}

  async capture(input: AppRunAuthorizationCapture): Promise<AppRunAuthorizationSnapshot> {
    return db.transaction((tx) => this.#capture(tx, input));
  }

  /** Read-only preparation gate for future effects. It captures the same live
   * authority vector as Run submission and additionally rejects an already
   * exhausted employee budget without reserving or consuming a slot. */
  async captureForPreparation(
    input: AppRunAuthorizationCapture,
  ): Promise<AppRunAuthorizationSnapshot> {
    return db.transaction(async (tx) => {
      const snapshot = await this.#capture(tx, input);
      if (input.execution_actor.actor_type === 'agent_employee' && input.policy.risk_class !== 'read') {
        const [available] = await tx.select({ id: agentEmployees.id }).from(agentEmployees).where(and(
          eq(agentEmployees.org_id, input.org_id),
          eq(agentEmployees.id, input.execution_actor.agent_employee_id),
          eq(agentEmployees.is_active, true),
          eq(agentEmployees.is_deleted, false),
          eq(agentEmployees.unhealthy, false),
          sql`${currentDailyUsage.daily_action_count} < ${agentEmployees.max_daily_actions}`,
        )).limit(1);
        if (!available) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      }
      return snapshot;
    });
  }

  /** Host-only v3 Runtime capture. The public App Kit cannot assert these
   * pins: a reviewed binding and the live effective grant are required. */
  captureReviewedNativeInTransaction = captureReviewedNativeInTransaction;
  captureReviewedPublicNativeInTransaction = captureReviewedPublicNativeInTransaction;

  async captureReviewedRuntimeAgentInTransaction(tx: AppRunTransaction,input:{org_id:string;agent_employee_id:string;runtime_binding_id:string}) {
    return captureRuntimeAgent(tx,input,(executor,caller)=>this.captureReviewedRuntimeInTransaction(executor,caller));
  }

  async captureReviewedRuntimeForPreparation(input: Readonly<{
    org_id: string; user_id: string; runtime_binding_id: string;
  }>) {
    return db.transaction((tx) => this.captureReviewedRuntimeInTransaction(tx, input));
  }

  /** Fresh independent consent-only capture; no Run dispatch uses this entrance. */
  async captureConsentContinuationPurposes(tx:AppRunTransaction,input:{org_id:string;user_id:string;runtime_binding_id:string},expiry:Date|null,lifetime?:AppConsentLifetime){
    return this.captureReviewedRuntimeFreshInTransaction(tx,input,expiry,lifetime);
  }
  private async captureReviewedRuntimeFreshInTransaction(tx: AppRunTransaction, input: Readonly<{
    org_id: string; user_id: string; runtime_binding_id: string;
  }>, continuationExpiry?:Date|null,continuationLifetime?:AppConsentLifetime) {
    const [locator] = await tx.select({
      app_installation_id: appRuntimeBindings.app_installation_id,
      app_version_id: appRuntimeBindings.app_version_id,
      grant_snapshot_id: appRuntimeBindings.grant_snapshot_id,
      runtime_registration_id: appRuntimeBindings.runtime_registration_id,
      action_key: appRuntimeBindings.action_key,
      owner_resource_binding_id: appRuntimeBindings.owner_resource_binding_id,
    }).from(appRuntimeBindings).where(and(
      eq(appRuntimeBindings.org_id, input.org_id),
      eq(appRuntimeBindings.id, input.runtime_binding_id),
    )).limit(1);
    if (!locator) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const [registrationLocator] = await tx.select({
      operator_user_id: appRuntimeRegistrations.operator_user_id,
    }).from(appRuntimeRegistrations).where(and(
      eq(appRuntimeRegistrations.org_id, input.org_id),
      eq(appRuntimeRegistrations.id, locator.runtime_registration_id),
    )).limit(1);
    if (!registrationLocator) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const participants = [...new Set([input.user_id, registrationLocator.operator_user_id])].sort();
    for (const userId of [...new Set([input.user_id,
      registrationLocator.operator_user_id])].sort()) {
      await tx.execute(sql`SELECT id FROM org_members WHERE org_id = ${input.org_id}
        AND user_id = ${userId} FOR SHARE`);
    }
    const memberRef = await this.#membership(tx, input.org_id, input.user_id);
    const [member] = await tx.select({ role: orgMembers.role,
      is_active: orgMembers.is_active }).from(orgMembers).where(and(
        eq(orgMembers.org_id, input.org_id), eq(orgMembers.user_id, input.user_id),
      )).limit(1);
    if (!member?.is_active || member.role === 'guest') throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const [operator] = await tx.select({ is_active: orgMembers.is_active,
      role: orgMembers.role }).from(orgMembers).where(and(
        eq(orgMembers.org_id, input.org_id),
        eq(orgMembers.user_id, registrationLocator.operator_user_id),
      )).limit(1);
    if (!operator?.is_active || operator.role === 'guest') throw new Error('APP_RUN_AUTHORIZATION_STALE');
    await tx.execute(sql`SELECT id FROM app_installations WHERE org_id = ${input.org_id}
      AND id = ${locator.app_installation_id} FOR SHARE`);
    await tx.execute(sql`SELECT id FROM app_versions WHERE org_id = ${input.org_id}
      AND id = ${locator.app_version_id} FOR SHARE`);
    await tx.execute(sql`SELECT id FROM app_grant_snapshots WHERE org_id = ${input.org_id}
      AND id = ${locator.grant_snapshot_id} FOR SHARE`);
    await tx.execute(sql`SELECT id FROM app_runtime_registrations WHERE org_id = ${input.org_id}
      AND id = ${locator.runtime_registration_id} FOR SHARE`);
    await tx.execute(sql`SELECT id FROM app_runtime_bindings WHERE org_id = ${input.org_id}
      AND id = ${input.runtime_binding_id} FOR SHARE`);
    const reviewed = await loadReviewedRuntimeAction(tx, input.org_id,
      locator.app_installation_id, locator.action_key);
    const { installation, version, grant, action } = reviewed;
    const [registration] = await tx.select().from(appRuntimeRegistrations).where(and(
      eq(appRuntimeRegistrations.org_id, input.org_id),
      eq(appRuntimeRegistrations.id, locator.runtime_registration_id),
    )).limit(1);
    const [binding] = await tx.select().from(appRuntimeBindings).where(and(
      eq(appRuntimeBindings.org_id, input.org_id),
      eq(appRuntimeBindings.id, input.runtime_binding_id),
    )).limit(1);
    if (binding?.owner_resource_binding_id !== locator.owner_resource_binding_id) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    if (!registration || !binding || registration.state !== 'active'
      || registration.contract_version !== APP_RUNTIME_CHANNEL_VERSION
      || binding.state !== 'active'
      || installation.state !== 'active' || version.state !== 'active'
      || grant.snapshot_kind !== 'effective'
      || installation.active_version_id !== version.id
      || installation.active_grant_snapshot_id !== grant.id
      || binding.app_installation_id !== installation.id
      || binding.app_version_id !== version.id
      || binding.grant_snapshot_id !== grant.id
      || binding.runtime_registration_id !== registration.id
      || registration.app_installation_id !== installation.id
      || registration.app_version_id !== version.id
      || registration.grant_snapshot_id !== grant.id
      || registration.operator_user_id !== registrationLocator.operator_user_id
      || binding.action_key !== action.action_key
      || binding.operation_name !== action.operation_name
      || binding.provider_kind !== 'app_runtime'
      || binding.provider_instance_id !== registration.id
      || binding.interface_identity !== `deft.runtime.v1:${input.org_id.toLowerCase()}:${installation.id.toLowerCase()}:${action.action_key}`
      || binding.risk_class !== action.host_policy.risk_class
      || binding.review_requirement !== action.host_policy.review_requirement
      || binding.retry_class !== action.host_policy.retry_class
      || binding.retention_class !== action.host_policy.retention_class
      || action.host_policy.review_scope !== 'per_invocation'
      || grant.snapshot_digest !== digestAppGrantValue(grant.canonical_snapshot)) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const ownerTarget = binding.owner_resource_binding_id ? await (continuationExpiry!==undefined?((tx:AppRunTransaction,input:Parameters<typeof loadRuntimeOwnerTarget>[1])=>loadConsentContinuationOwnerTarget(tx,input,continuationExpiry,continuationLifetime)):loadRuntimeOwnerTarget)(tx, {
      org_id: input.org_id, owner_user_id: input.user_id, resource_binding_id: binding.owner_resource_binding_id,
      installation_id: installation.id, app_version_id: version.id, grant_snapshot_id: grant.id,
      operator_user_id: registration.operator_user_id, prelocked_participant_ids: participants,
    }) : null;
    if (registration.owner_connection_admission_id) {
      await assertOwnerConnectionRegistration(tx, registration, { owner_user_id: input.user_id, action_key: binding.action_key, lockedReviewed: reviewed });
      if (!ownerTarget || ownerTarget.registration.owner_connection_admission_id !== registration.owner_connection_admission_id
        || ownerTarget.registration.owner_connection_admission_digest !== registration.owner_connection_admission_digest
        || binding.reviewed_by_user_id !== input.user_id) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const [providerRow] = await tx.select().from(capabilityProviderSnapshots).where(and(
      eq(capabilityProviderSnapshots.org_id, input.org_id),
      eq(capabilityProviderSnapshots.id, binding.provider_snapshot_id),
      eq(capabilityProviderSnapshots.provider_kind, 'app_runtime'),
      eq(capabilityProviderSnapshots.provider_instance_id, registration.id),
    )).limit(1);
    if (!providerRow || providerRow.adapter_contract_version !== APP_RUNTIME_CHANNEL_VERSION) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const provider = CapabilityProviderDiscoverySnapshotSchema.parse(providerRow.safe_snapshot);
    const operation = provider.operations.find((item) => item.identity.operation_name === binding.operation_name);
    if (provider.snapshot_digest !== providerRow.snapshot_digest
      || provider.provider.org_id !== input.org_id
      || provider.provider.provider_kind !== 'app_runtime'
      || provider.provider.provider_instance_id !== registration.id
      || provider.operations.length !== 1 || !operation
      || digestAppGrantValue(operation.input_schema) !== digestAppGrantValue(action.input_schema)
      || digestAppGrantValue(operation.output_schema) !== digestAppGrantValue(action.output_schema)) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const refs: AuthorityRef[] = [
      memberRef,
      { authority_kind: 'app_surface', authority_id: 'human:ui',
        version: authorityVersion('app_surface', { surface: 'human:ui', provider_kind: 'app_runtime' }) },
      { authority_kind: 'app_installation', authority_id: installation.id,
        version: authorityVersion('app_installation', {
          lifecycle_epoch: installation.lifecycle_epoch, grant_epoch: installation.grant_epoch,
        }) },
      { authority_kind: 'app_version', authority_id: version.id,
        version: authorityVersion('app_version', {
          manifest_digest: version.manifest_digest, package_digest: version.package_digest,
        }) },
      { authority_kind: 'app_grant', authority_id: grant.id,
        version: authorityVersion('app_grant', { snapshot_digest: grant.snapshot_digest }) },
      { authority_kind: 'app_runtime_registration', authority_id: registration.id,
        version: authorityVersion('app_runtime_registration', {
          app_version_id: registration.app_version_id,
          grant_snapshot_id: registration.grant_snapshot_id,
          contract_version: registration.contract_version,
          operator_user_id: registration.operator_user_id,
          runtime_epoch: registration.runtime_epoch,
          state: registration.state,
        }) },
      { authority_kind: 'app_runtime_binding', authority_id: binding.id,
        version: authorityVersion('app_runtime_binding', {
          registration_id: registration.id,
          action_key: binding.action_key,
          contract_digest: action.contract_digest,
          provider_snapshot_id: binding.provider_snapshot_id,
          state: binding.state,
        }) },
      { authority_kind: 'provider_schema', authority_id: `${registration.id}:${binding.operation_name}`,
        version: authorityVersion('provider_schema', {
          snapshot_id: providerRow.id, snapshot_digest: providerRow.snapshot_digest,
          schema_digest: operation.schema_digest,
        }) },
      { authority_kind: 'policy', authority_id: `${registration.id}:${binding.operation_name}`,
        version: authorityVersion('policy', {
          host_policy_version: 'deft.app_runtime.host_policy.v1',
          policy: action.host_policy,
        }) },
    ];
    const authorization_snapshot = AppRunAuthorizationSnapshotSchema.parse({
      schema_version: APP_RUN_CONTRACT_VERSIONS.run,
      authenticated_subject: { actor_type: 'human', user_id: input.user_id },
      authority_refs: [...refs, ...(ownerTarget ? [{ authority_kind: 'app_binding' as const,
        authority_id: ownerTarget.binding.id, version: authorityVersion('app_binding', {
          target_key: ownerTarget.binding.target_key, owner: ownerTarget.binding.owner_user_id,
          descriptor_digest: ownerTarget.binding.descriptor_digest, state: ownerTarget.binding.state,
          consent_expires_at: ownerTarget.binding.consent_expires_at?.toISOString()??null,
          ...(ownerTarget.binding.consent_lifetime?{consent_lifetime:ownerTarget.binding.consent_lifetime}:{}),
          registration_id: ownerTarget.registration.id, runtime_epoch: ownerTarget.registration.runtime_epoch,
        }) }] : [])].sort((a, b) => `${a.authority_kind}\0${a.authority_id}`
        .localeCompare(`${b.authority_kind}\0${b.authority_id}`)),
    });
    if (version.protocol_version === '5' && !isAppV5RuntimeActionsEnabled()) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    if (version.protocol_version === '7' && (!isAppV5RuntimeActionsEnabled() || !isAppAttachmentBrokerEnabled())) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const lifetimePins:{owner_target_consent_expires_at?:Date;owner_target_consent_lifetime?:'until_revoked'}=ownerTarget?(ownerTarget.binding.consent_lifetime==='until_revoked'?{owner_target_consent_lifetime:'until_revoked'}:{owner_target_consent_expires_at:ownerTarget.binding.consent_expires_at!}):{};
    return Object.freeze({ authorization_snapshot, binding, registration, action, protocol_version:version.protocol_version,
      operator_user_id:registration.operator_user_id,
      ...lifetimePins,
      provider_snapshot_digest: providerRow.snapshot_digest,
      review_contract_digest: action.contract_digest,
      installation_lifecycle_epoch: installation.lifecycle_epoch,
      installation_grant_epoch: installation.grant_epoch });
  }

  /** Host-derived public principal for one persisted canonical claim. The
   * designated human is checked as approver, never substituted as initiator. */
  async captureReviewedPublicRuntimeInTransaction(tx: AppRunTransaction, input: Readonly<{
    org_id: string; endpoint_id: string; ingress_id: string;
  }>) {
    const [locator] = await tx.select({ approver_user_id: appPublicEndpoints.approver_user_id,
      runtime_binding_id: appPublicEndpoints.runtime_binding_id })
      .from(appPublicEndpoints).where(and(eq(appPublicEndpoints.org_id, input.org_id),
        eq(appPublicEndpoints.id, input.endpoint_id))).limit(1);
    if (!locator?.approver_user_id || !locator.runtime_binding_id) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    // Membership -> App -> Runtime binding precedes endpoint/Module/ingress.
    const runtime = await this.captureReviewedRuntimeInTransaction(tx, {
      org_id: input.org_id, user_id: locator.approver_user_id,
      runtime_binding_id: locator.runtime_binding_id,
    });
    const [endpoint] = await tx.select().from(appPublicEndpoints).where(and(
      eq(appPublicEndpoints.org_id, input.org_id), eq(appPublicEndpoints.id, input.endpoint_id),
    )).limit(1).for('share');
    if (!endpoint || endpoint.state !== 'enabled' || endpoint.approver_user_id !== locator.approver_user_id
      || endpoint.runtime_binding_id !== runtime.binding.id
      || endpoint.app_installation_id !== runtime.binding.app_installation_id
      || endpoint.app_version_id !== runtime.binding.app_version_id
      || endpoint.grant_snapshot_id !== runtime.binding.grant_snapshot_id
      || endpoint.installation_lifecycle_epoch !== runtime.installation_lifecycle_epoch
      || endpoint.installation_grant_epoch !== runtime.installation_grant_epoch
      || endpoint.review_digest !== publicEndpointReviewDigest(endpoint)
      || !endpoint.public_action_key || !endpoint.input_mapping || !endpoint.mapping_digest
      || endpoint.mapping_digest !== digestAppGrantValue(endpoint.input_mapping)) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const [version] = await tx.select({ manifest: appVersions.manifest,
      protocol_version: appVersions.protocol_version }).from(appVersions).where(and(
        eq(appVersions.org_id, input.org_id), eq(appVersions.id, endpoint.app_version_id),
      )).limit(1);
    if (!version || !['4', '6'].includes(version.protocol_version)) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const manifest = version.protocol_version === '6' ? parseNativeAppManifest(version.manifest) : parseRuntimeAppManifest(version.manifest);
    if (manifest.schema_version !== '4' && manifest.schema_version !== '6') throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const declaration = manifest.public_actions.find((item) => item.key === endpoint.public_action_key);
    if (!declaration) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const reviewed = PublicActionDeclarationSchema.parse(declaration);
    if (reviewed.action_key !== runtime.action.action_key
      || reviewed.collection_key !== endpoint.collection_key
      || canonicalCapabilityJson(reviewed.input_mapping) !== canonicalCapabilityJson(endpoint.input_mapping)) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const [module] = await tx.select().from(moduleInstallations).where(and(
      eq(moduleInstallations.org_id, input.org_id),
      eq(moduleInstallations.id, endpoint.module_installation_id),
    )).limit(1).for('share');
    const [moduleBinding] = await tx.select().from(appModuleBindings).where(and(
      eq(appModuleBindings.org_id, input.org_id),
      eq(appModuleBindings.app_installation_id, endpoint.app_installation_id),
      eq(appModuleBindings.app_version_id, endpoint.app_version_id),
      eq(appModuleBindings.module_installation_id, endpoint.module_installation_id),
      eq(appModuleBindings.module_id, reviewed.module_id),
    )).limit(1);
    if (!module || module.is_deleted || !module.is_enabled || module.module_id !== reviewed.module_id
      || !moduleBinding || moduleBinding.ownership !== 'app') throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const [moduleVersion] = await tx.select({ id: moduleVersions.id }).from(moduleVersions).where(and(
      eq(moduleVersions.org_id, input.org_id),
      eq(moduleVersions.installation_id, module.id),
      eq(moduleVersions.id, moduleBinding.module_version_id),
      eq(moduleVersions.is_active, true),
    )).limit(1);
    if (!moduleVersion) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const [ingress] = await tx.select().from(appPublicIngress).where(and(
      eq(appPublicIngress.org_id, input.org_id), eq(appPublicIngress.endpoint_id, endpoint.id),
      eq(appPublicIngress.id, input.ingress_id),
    )).limit(1).for('share');
    if (!ingress || ingress.endpoint_epoch !== endpoint.endpoint_epoch || ingress.state !== 'confirmed'
      || !['pending', 'run_created'].includes(ingress.follow_up_state)) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const [claim] = await tx.select().from(appCanonicalClaims).where(and(
      eq(appCanonicalClaims.org_id, input.org_id), eq(appCanonicalClaims.endpoint_id, endpoint.id),
      eq(appCanonicalClaims.ingress_id, ingress.id),
    )).limit(1).for('share');
    if (!claim || claim.released_at || claim.claim_kind !== 'exclusive'
      || claim.provider_kind !== 'module' || claim.provider_instance_id !== module.id
      || claim.resource_type !== endpoint.collection_key) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const projected: Record<string, string> = {};
    for (const [field, source] of Object.entries(reviewed.input_mapping)) {
      projected[field] = source === 'claim.claim_id' ? claim.id : claim.resource_id;
    }
    const publicInput = parseRuntimeObjectInput(RuntimeObjectSchema.parse(runtime.action.input_schema), projected);
    const refs: AuthorityRef[] = runtime.authorization_snapshot.authority_refs
      .filter((ref) => ref.authority_kind !== 'app_surface');
    refs.push(
      { authority_kind: 'app_surface', authority_id: 'public:ingress',
        version: authorityVersion('app_surface', { surface: 'public:ingress', provider_kind: 'app_runtime' }) },
      { authority_kind: 'app_public_endpoint', authority_id: endpoint.id,
        version: authorityVersion('app_public_endpoint', { review_digest: endpoint.review_digest,
          endpoint_epoch: endpoint.endpoint_epoch, module_version_id: moduleVersion.id }) },
      { authority_kind: 'app_public_ingress', authority_id: ingress.id,
        version: authorityVersion('app_public_ingress', { endpoint_epoch: ingress.endpoint_epoch,
          request_key_digest: ingress.request_key_digest, input_digest: ingress.input_digest }) },
      { authority_kind: 'app_public_claim', authority_id: claim.id,
        version: authorityVersion('app_public_claim', { provider_instance_id: claim.provider_instance_id,
          resource_type: claim.resource_type, resource_id: claim.resource_id,
          released_at: claim.released_at }) },
    );
    const authorization_snapshot = AppRunAuthorizationSnapshotSchema.parse({
      schema_version: APP_RUN_CONTRACT_VERSIONS.run,
      authenticated_subject: { actor_type: 'app_public', endpoint_id: endpoint.id, ingress_id: ingress.id },
      authority_refs: refs.sort((a, b) => `${a.authority_kind}\0${a.authority_id}`
        .localeCompare(`${b.authority_kind}\0${b.authority_id}`)),
    });
    return Object.freeze({ ...runtime, authorization_snapshot, endpoint, ingress, claim,
      public_input: publicInput });
  }

  /** Revalidate an exact MCP/OAuth token and its current scopes for actor-
   * scoped Run reads. This does not create or mutate Run authority. */
  async assertTokenScopes(input: AppRunTokenScopeAuthorization): Promise<AppRunReadAuthorityRef> {
    if (input.token_authorities.length !== 1) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    return db.transaction((tx) => this.#tokenAuthority(tx, input, input.token_authorities[0]!));
  }

  /** Trusted App submission verifier. The encrypted candidate supplies the
   * immutable prepared vector; every row is rederived in the Run insertion
   * transaction before an approval can be linked. */
  async capturePreparedAppInTransaction(
    tx: AppRunTransaction,
    input: AppRunPreparedAppVerification,
  ): Promise<AppRunAuthorizationSnapshot> {
    const { submission, authority_vector: prepared } = input;
    const isAutomation = prepared.schema_version === 'deft.app_action_authority.v2';
    if (isAutomation && !this.appAutomationsEnabled()) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    if (
      (prepared.schema_version !== 'deft.app_action_authority.v1' && !isAutomation)
      || submission.origin.origin_kind !== 'app'
      || !('binding_key' in submission.origin)
      || submission.org_id !== submission.operation.provider.org_id
      || submission.origin.installation_id !== prepared.installation.id
      || submission.origin.app_version_id !== prepared.app_version.id
      || submission.origin.binding_key !== prepared.binding.action_key
      || submission.origin.grant_snapshot_id !== prepared.grant.id
      || submission.operation.provider.provider_instance_id !== prepared.provider.connection_id
      || submission.operation.operation_name !== prepared.provider.operation_name
      || submission.provider_snapshot_digest !== prepared.provider.snapshot_digest
    ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    if (
      isAutomation
      && (
        prepared.caller_surface !== 'automation'
        || submission.initiating_actor.actor_type !== 'human'
        || submission.execution_actor.actor_type !== 'automation'
        || submission.execution_actor.automation_id !== prepared.automation.definition.id
        || submission.execution_actor.user_id !== prepared.automation.definition.approved_by_user_id
        || submission.initiating_actor.user_id !== prepared.automation.definition.approved_by_user_id
        || !automationRunPolicyMatches(submission.policy)
        || prepared.automation.policy.key !== REVIEWED_AUTOMATION_POLICY.key
        || prepared.automation.policy.version !== REVIEWED_AUTOMATION_POLICY.version
        || prepared.automation.policy.digest !== APP_AUTOMATION_POLICY_DIGEST
      )
    ) throw new Error('APP_RUN_AUTHORIZATION_STALE');

    const tokenAuthorities = prepared.run_authorization.authority_refs
      .filter((ref) => ref.authority_kind === 'token_scope')
      .map((ref) => ({ token_id: ref.authority_id }));
    const currentBase = await this.#capture(tx, {
      org_id: submission.org_id,
      authenticated_subject: submission.initiating_actor,
      execution_actor: submission.execution_actor,
      provider_instance_id: prepared.provider.connection_id,
      provider_snapshot_id: prepared.provider.snapshot_id,
      operation_name: prepared.provider.operation_name,
      policy: submission.policy,
      required_token_scopes: prepared.caller_surface.endsWith(':mcp') ? APP_MCP_INVOKE_SCOPES : [],
      token_authorities: await Promise.all(tokenAuthorities.map(async ({ token_id }) => ({
        token_id,
        token_kind: await this.#tokenKind(tx, submission.org_id, token_id),
      }))),
      ...(isAutomation ? { allow_automation_execution: true } : {}),
    });
    if (!sameAuthorityRefs(prepared.run_authorization.authority_refs, currentBase.authority_refs)) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const currentApp = await this.#captureAppVector(tx, {
      org_id: submission.org_id,
      initiating_actor: submission.initiating_actor,
      execution_actor: submission.execution_actor,
      installation_id: submission.origin.installation_id,
      app_version_id: submission.origin.app_version_id,
      binding_key: submission.origin.binding_key,
      grant_snapshot_id: submission.origin.grant_snapshot_id,
      provider_instance_id: submission.operation.provider.provider_instance_id,
      provider_snapshot_id: prepared.provider.snapshot_id,
      provider_snapshot_digest: submission.provider_snapshot_digest,
      operation_name: submission.operation.operation_name,
      policy: submission.policy,
      base_authorization: currentBase,
      caller_surface: prepared.caller_surface,
      resource_refs: prepared.resources.map((resource) => resource.ref),
      relation_refs: prepared.relations.map((relation) => ({
        source_ref: relation.source_ref,
        relation_key: relation.relation_key,
        selected_ref: relation.selected_ref,
      })),
      ...(isAutomation ? {
        automation_lineage: {
          definition_id: prepared.automation.definition.id,
          fire_id: prepared.automation.fire.id,
        },
      } : {}),
    });
    const preparedRefs = projectPreparedAppAuthorityRefs(prepared);
    const currentRefs = projectPreparedAppAuthorityRefs(currentApp);
    if (!sameAuthorityRefs(preparedRefs, currentRefs)) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    return AppRunAuthorizationSnapshotSchema.parse({
      ...currentBase,
      authority_refs: [...currentBase.authority_refs, ...currentRefs],
    });
  }

  async authorizeApproval(input: Readonly<{
    org_id: string;
    run: AppRunSafeView;
  }>): Promise<boolean> {
    try {
      return await db.transaction(async (tx) => {
        const internal = await this.#loadInternalRun(tx, input.org_id, input.run.id);
        return internal !== null && await this.#matchesLiveState(tx, input.run, internal);
      });
    } catch {
      return false;
    }
  }

  async authorizeApprovalInTransaction(
    tx: AppRunTransaction,
    run: AppRunSafeView,
    now: Date = new Date(),
  ): Promise<boolean> {
    // Approval is the execution release boundary. Reuse the prepare-stage
    // authorizer so an employee budget slot is reserved atomically before the
    // approval and attempt are committed; a later scheduler call can then only
    // observe that same reservation.
    return this.authorizeExecution({
      org_id: run.org_id,
      run,
      tx,
      stage: 'prepare',
      now,
    });
  }

  /**
   * What `authorizeApprovalInTransaction` would answer for this run now,
   * without reserving budget: the same live state and budget conditions, read
   * in a transaction that is always rolled back. Undefined when the read
   * itself could not run.
   */
  async authorizeApprovalRead(run: AppRunSafeView): Promise<boolean | undefined> {
    let authorized: boolean | undefined;
    try {
      await db.transaction(async (tx) => {
        authorized = await this.#authorizeRelease(tx, run, 'prepare', 'read');
        tx.rollback();
      });
    } catch {
      // The rollback above always lands here.
    }
    return authorized;
  }

  async authorizeDelivery(input: Readonly<{
    org_id: string;
    run: AppRunSafeView;
  }>): Promise<boolean> {
    try {
      return await db.transaction(async (tx) => {
        const internal = await this.#loadInternalRun(tx, input.org_id, input.run.id);
        return internal !== null && await this.#matchesLiveState(tx, input.run, internal);
      });
    } catch {
      return false;
    }
  }

  async authorizeExecution(input: Parameters<AppRunExecutionAuthorizer['authorizeExecution']>[0]): Promise<boolean> {
    if (input.org_id !== input.run?.org_id) return false;
    return this.#authorizeRelease(input.tx, input.run, input.stage, 'reserve', input.now);
  }

  /**
   * The live state and budget conditions of a release. `reserve` takes the
   * employee budget slot a first release needs; `read` only checks that the
   * slot is available, under the same condition.
   */
  async #authorizeRelease(
    tx: AppRunTransaction,
    run: AppRunSafeView,
    stage: Parameters<AppRunExecutionAuthorizer['authorizeExecution']>[0]['stage'],
    mode: 'reserve' | 'read',
    now: Date = new Date(),
  ): Promise<boolean> {
    try {
      const internal = await this.#loadInternalRun(tx, run.org_id, run.id);
      if (!internal || !await this.#matchesLiveState(tx, run, internal,stage==='prepare'?'prepared_resource_approval':undefined)) return false;

      // An approval can predate a takeover or a switch to a personal adapter.
      // Recheck the recorded decision before reserving budget and dispatching.
      if (run.execution_actor_type === 'agent_employee' && run.execution_release_kind === 'approved') {
        const approvedBy = sql`(select decision.approved_by_user_id from agent_actions decision
          where decision.org_id = ${run.org_id} and decision.app_run_id = ${run.id}
            and decision.action = 'app_run_invoke' and decision.approval_status = 'approved')`;
        const [allowed] = await tx.select({ id: agentEmployees.id }).from(agentEmployees).where(and(
          eq(agentEmployees.org_id, run.org_id), eq(agentEmployees.id, run.execution_actor_id),
          personalWorkAllowedSql({ kind: 'operator', orgId: run.org_id, employeeId: run.execution_actor_id, actor: approvedBy }),
        ));
        if (!allowed) return false;
      }
      const budgetEmployeeId = run.execution_actor_type === 'agent_employee'
        ? run.execution_actor_id
        : run.provider_kind === 'app_runtime' && run.initiating_actor_type === 'agent_employee'
          ? run.initiating_actor_id : null;
      const reservesEmployeeBudget = budgetEmployeeId !== null && run.risk_class !== 'read';
      if (!reservesEmployeeBudget) {
        return internal.budget_reserved_at === null
          && internal.budget_reserved_count === null
          && internal.budget_limit_at_reservation === null;
      }

      if (stage !== 'prepare') {
        return internal.budget_reserved_at !== null
          && internal.budget_reserved_count === 1
          && internal.budget_limit_at_reservation !== null;
      }
      if (internal.budget_reserved_at !== null) {
        return internal.budget_reserved_count === 1
          && internal.budget_limit_at_reservation !== null;
      }

      const budgetAvailable = and(
        eq(agentEmployees.org_id, run.org_id),
        eq(agentEmployees.id, budgetEmployeeId!),
        eq(agentEmployees.is_active, true),
        eq(agentEmployees.is_deleted, false),
        eq(agentEmployees.unhealthy, false),
        sql`${currentDailyUsage.daily_action_count} < ${agentEmployees.max_daily_actions}`,
      );
      if (mode === 'read') {
        const [available] = await tx.select({ id: agentEmployees.id }).from(agentEmployees)
          .where(budgetAvailable).limit(1);
        return Boolean(available);
      }
      const [reservation] = await tx
        .update(agentEmployees)
        .set({ daily_action_count: nextDailyCount, daily_cost_cents: nextDailyCost, daily_action_reset_at: nextResetAt })
        .where(budgetAvailable)
        .returning({
          count: agentEmployees.daily_action_count,
          limit: agentEmployees.max_daily_actions,
        });
      if (!reservation) return false;

      const [recorded] = await tx.update(appRuns).set({
        budget_reserved_at: now,
        budget_reserved_count: 1,
        budget_limit_at_reservation: reservation.limit,
        updated_at: now,
      }).where(and(
        eq(appRuns.org_id, run.org_id),
        eq(appRuns.id, run.id),
        isNull(appRuns.budget_reserved_at),
      )).returning({ id: appRuns.id });
      return Boolean(recorded);
    } catch {
      return false;
    }
  }

  async #loadInternalRun(
    tx: AppRunTransaction,
    orgId: string,
    runId: string,
  ): Promise<InternalRunAuthorization | null> {
    const [row] = await tx.select({
      authorization_snapshot: appRuns.authorization_snapshot,
      provider_snapshot_id: appRuns.provider_snapshot_id,
      origin_app_installation_id: appRuns.origin_app_installation_id,
      origin_app_version_id: appRuns.origin_app_version_id,
      origin_app_binding_key: appRuns.origin_app_binding_key,
      origin_runtime_binding_id: appRuns.origin_runtime_binding_id,
      origin_native_binding_id: appRuns.origin_native_binding_id,
      origin_public_endpoint_id: appRuns.origin_public_endpoint_id,
      origin_public_ingress_id: appRuns.origin_public_ingress_id,
      origin_app_grant_snapshot_id: appRuns.origin_app_grant_snapshot_id,
      origin_app_automation_definition_id: appRuns.origin_app_automation_definition_id,
      origin_app_automation_fire_id: appRuns.origin_app_automation_fire_id,
      safe_preview: appRuns.safe_preview,
      budget_reserved_at: appRuns.budget_reserved_at,
      budget_reserved_count: appRuns.budget_reserved_count,
      budget_limit_at_reservation: appRuns.budget_limit_at_reservation,
    }).from(appRuns).where(and(eq(appRuns.org_id, orgId), eq(appRuns.id, runId))).limit(1);
    return row ?? null;
  }

  async #matchesLiveState(
    tx: AppRunTransaction,
    run: AppRunSafeView,
    internal: InternalRunAuthorization,
    phase?: 'prepared_resource_approval',
  ): Promise<boolean> {
    if (!await humanActionReleaseIsCurrent(tx, run)) return false;
    let preparedResourceApprovalPhase=false;
    if(phase==='prepared_resource_approval'){
      const scope=this.preparedBatchCaptures.get(tx);
      if(scope){
        scope.signal?.throwIfAborted();
        if(scope.expires_at<=Date.now()||scope.key!==JSON.stringify([run.org_id,run.execution_actor_id,internal.origin_runtime_binding_id])
          ||run.state!=='pending_approval'||run.provider_kind!=='app_runtime'
          ||run.initiating_actor_type!=='human'||run.execution_actor_type!=='human'
          ||run.initiating_actor_id!==run.execution_actor_id)return false;
        preparedResourceApprovalPhase=true;
      }
    }
    if (!await actionBatchReleaseIsCurrent(tx, run,preparedResourceApprovalPhase)) return false;
    // Resource sync requires its own host-created intent and live consent.
    // The existing action authorization paths cannot authorize that scope.
    if (run.review_scope === 'reviewed_resource_sync') return false;
    if (run.provider_kind === 'native') {
      try {
        if (run.origin_kind !== 'app' || run.execution_actor_type !== 'human'
          || !internal.origin_native_binding_id || internal.origin_runtime_binding_id
          || internal.origin_app_binding_key || internal.origin_app_automation_definition_id
          || internal.origin_app_automation_fire_id) return false;
        let current = run.initiating_actor_type === 'app_public'
          && internal.origin_public_endpoint_id && internal.origin_public_ingress_id
          && run.initiating_actor_id === internal.origin_public_ingress_id
          ? await this.captureReviewedPublicNativeInTransaction(tx, { org_id: run.org_id,
            endpoint_id: internal.origin_public_endpoint_id, ingress_id: internal.origin_public_ingress_id })
          : run.initiating_actor_type === 'human' && run.initiating_actor_id === run.execution_actor_id
            && !internal.origin_public_endpoint_id && !internal.origin_public_ingress_id
            ? await this.captureReviewedNativeInTransaction(tx, { org_id: run.org_id,
              user_id: run.execution_actor_id, native_binding_id: internal.origin_native_binding_id }) : null;
        if (!current) return false;
        if (run.initiating_actor_type === 'human' && run.operation_name === 'calendar.events.cancel.v1') {
          const { appPublicCancellationSelections } = await import('@deft/db/schema');
          const [selection] = await tx.select({ cancellation_id: appPublicCancellationSelections.cancellation_id })
            .from(appPublicCancellationSelections).where(and(eq(appPublicCancellationSelections.org_id, run.org_id),
              eq(appPublicCancellationSelections.cancel_run_id, run.id))).limit(1);
          if (selection) {
            // Authorized use only: avoid the public-review/runtime startup cycle.
            const runtime = await (await import('./app-run-runtime.js')).getAppRunRuntime();
            const { AppRunSecretService } = await import('./app-run-secrets.js');
            const { decoratePublicCancellationCapture } = await import('./app-public-cancellation-authority.js');
            current = await decoratePublicCancellationCapture(tx, current,
              { cancellation_id: selection.cancellation_id, run_id: run.id },
              new AppRunSecretService(runtime.keys), runtime.secretRepository, new Date());
          }
        }
        const binding = current.binding;
        return binding.id === internal.origin_native_binding_id && binding.owner_user_id === run.execution_actor_id
          && binding.provider_instance_id === run.provider_instance_id && binding.operation_name === run.operation_name
          && binding.provider_snapshot_id === internal.provider_snapshot_id
          && binding.app_installation_id === internal.origin_app_installation_id
          && binding.app_version_id === internal.origin_app_version_id
          && binding.grant_snapshot_id === internal.origin_app_grant_snapshot_id
          && binding.risk_class === run.risk_class && binding.review_requirement === run.review_requirement
          && binding.review_scope === run.review_scope && binding.retry_class === run.retry_class
          && binding.retention_class === run.retention_class
          && sameAuthorityRefs(AppRunAuthorizationSnapshotSchema.parse(internal.authorization_snapshot).authority_refs,
            current.authorization_snapshot.authority_refs);
      } catch { return false; }
    }
    if (run.provider_kind === 'app_runtime') {
      try {
        if (run.origin_kind !== 'app' || run.execution_actor_type !== 'human'
          || !internal.origin_runtime_binding_id
          || internal.origin_app_binding_key !== null
          || internal.origin_app_automation_definition_id !== null
          || internal.origin_app_automation_fire_id !== null) return false;
        if (run.initiating_actor_type === 'app_public') {
          if (!internal.origin_public_endpoint_id || !internal.origin_public_ingress_id
            || run.initiating_actor_id !== internal.origin_public_ingress_id) return false;
          const current = await this.captureReviewedPublicRuntimeInTransaction(tx, {
            org_id: run.org_id, endpoint_id: internal.origin_public_endpoint_id,
            ingress_id: internal.origin_public_ingress_id,
          });
          const stored = AppRunAuthorizationSnapshotSchema.parse(internal.authorization_snapshot);
          return stored.authenticated_subject.actor_type === 'app_public'
            && stored.authenticated_subject.endpoint_id === current.endpoint.id
            && stored.authenticated_subject.ingress_id === current.ingress.id
            && run.execution_actor_id === current.endpoint.approver_user_id
            && internal.origin_app_installation_id === current.binding.app_installation_id
            && internal.origin_app_version_id === current.binding.app_version_id
            && internal.origin_app_grant_snapshot_id === current.binding.grant_snapshot_id
            && internal.origin_runtime_binding_id === current.binding.id
            && current.binding.provider_instance_id === run.provider_instance_id
            && current.binding.provider_snapshot_id === internal.provider_snapshot_id
            && current.binding.operation_name === run.operation_name
            && current.binding.risk_class === run.risk_class
            && current.binding.review_requirement === run.review_requirement
            && current.binding.retry_class === run.retry_class
            && current.binding.retention_class === run.retention_class
            && current.action.host_policy.review_scope === run.review_scope
            && sameAuthorityRefs(stored.authority_refs,
              current.authorization_snapshot.authority_refs);
        }
        if (!['human','agent_employee'].includes(run.initiating_actor_type)
          || run.execution_actor_type !== 'human'
          || (run.initiating_actor_type === 'human' && run.initiating_actor_id !== run.execution_actor_id)
          || internal.origin_public_endpoint_id !== null
          || internal.origin_public_ingress_id !== null) return false;
        const current = run.initiating_actor_type === 'agent_employee'
          ? await this.captureReviewedRuntimeAgentInTransaction(tx, {org_id:run.org_id,agent_employee_id:run.initiating_actor_id,runtime_binding_id:internal.origin_runtime_binding_id})
          : await this.captureReviewedRuntimeInTransaction(tx, {org_id:run.org_id,user_id:run.initiating_actor_id,runtime_binding_id:internal.origin_runtime_binding_id});
        if ('agent_owner_user_id' in current && current.agent_owner_user_id !== run.execution_actor_id) return false;
        return current.binding.provider_instance_id === run.provider_instance_id
          && current.binding.provider_snapshot_id === internal.provider_snapshot_id
          && current.binding.operation_name === run.operation_name
          && current.binding.risk_class === run.risk_class
          && current.binding.review_requirement === run.review_requirement
          && current.binding.retry_class === run.retry_class
          && current.binding.retention_class === run.retention_class
          && current.action.host_policy.review_scope === run.review_scope
          && internal.origin_app_installation_id === current.binding.app_installation_id
          && internal.origin_app_version_id === current.binding.app_version_id
          && internal.origin_app_grant_snapshot_id === current.binding.grant_snapshot_id
          && sameAuthorityRefs(AppRunAuthorizationSnapshotSchema.parse(
            internal.authorization_snapshot).authority_refs,
            current.authorization_snapshot.authority_refs);
      } catch { return false; }
    }
    const stored = AppRunAuthorizationSnapshotSchema.parse(internal.authorization_snapshot);
    if (
      stored.authenticated_subject.actor_type !== run.initiating_actor_type
      || actorIdentity(stored.authenticated_subject) !== run.initiating_actor_id
    ) return false;

    const storedBaseRefs = stored.authority_refs.filter((ref) => !isAppAuthorityRef(ref));
    const storedAppRefs = stored.authority_refs.filter(isAppAuthorityRef);
    const surfaceRef = storedAppRefs.find((ref) => ref.authority_kind === 'app_surface');
    const surface = surfaceRef ? AppRunCallerSurfaceSchema.parse(surfaceRef.authority_id) : null;
    if ((run.origin_kind === 'app') !== (surface !== null)) return false;
    const tokenAuthorities = storedBaseRefs
      .filter((ref) => ref.authority_kind === 'token_scope')
      .map((ref) => ({ token_id: ref.authority_id }));
    const isAutomation = surface === 'automation';
    if (isAutomation && !this.appAutomationsEnabled()) return false;
    const current = await this.#capture(tx, {
      org_id: run.org_id,
      authenticated_subject: stored.authenticated_subject,
      execution_actor: runActor(
        run.execution_actor_type,
        run.execution_actor_id,
        stored.authenticated_subject.actor_type === 'human'
          ? stored.authenticated_subject.user_id
          : undefined,
      ),
      provider_instance_id: run.provider_instance_id,
      provider_snapshot_id: internal.provider_snapshot_id,
      operation_name: run.operation_name,
      policy: {
        risk_class: run.risk_class,
        review_requirement: run.review_requirement,
        review_scope: run.review_scope,
        retry_class: run.retry_class,
      },
      required_token_scopes: surface?.endsWith(':mcp') ? APP_MCP_INVOKE_SCOPES : [],
      token_authorities: await Promise.all(tokenAuthorities.map(async ({ token_id }) => ({
        token_id,
        token_kind: await this.#tokenKind(tx, run.org_id, token_id),
      }))),
      ...(isAutomation ? { allow_automation_execution: true } : {}),
    });
    if (!sameAuthorityRefs(storedBaseRefs, current.authority_refs)) return false;
    if (!surface) return storedAppRefs.length === 0;
    const currentApp = await this.#captureAppVectorFromRun(
      tx,
      run,
      internal,
      current,
      surface,
      storedAppRefs,
    );
    return sameAuthorityRefs(storedAppRefs, projectPreparedAppAuthorityRefs(currentApp));
  }

  async #captureAppVectorFromRun(
    tx: AppRunTransaction,
    run: AppRunSafeView,
    internal: InternalRunAuthorization,
    baseAuthorization: AppRunAuthorizationSnapshot,
    callerSurface: z.infer<typeof AppRunCallerSurfaceSchema>,
    storedAppRefs: readonly AuthorityRef[],
  ): Promise<AppRunPreparedAuthorityVector> {
    if (run.review_scope === 'reviewed_resource_sync') {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    if (
      !internal.origin_app_installation_id
      || !internal.origin_app_version_id
      || !internal.origin_app_binding_key
      || !internal.origin_app_grant_snapshot_id
      || (callerSurface === 'automation' && (
        !internal.origin_app_automation_definition_id
        || !internal.origin_app_automation_fire_id
      ))
    ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const preview = AppRunSafePreviewSchema.parse(internal.safe_preview);
    const resourceRefs = preview.resource_refs.map((resource) => {
      const match = /^module:([^:]+):([^:]+)$/u.exec(resource.resource_kind);
      if (!match) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      return ModuleResourceRefV1Schema.parse({
        schema_version: RESOURCE_CONTRACT_VERSIONS.ref,
        provider: { kind: 'module', provider_instance_id: match[1] },
        resource_type: match[2],
        resource_id: resource.resource_id,
      });
    });
    if (resourceRefs.length < 2) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const relationRefs = await this.#relationRefsFromStored(
      tx,
      run.org_id,
      resourceRefs,
      storedAppRefs.filter((ref) => ref.authority_kind === 'relation'),
    );
    const [snapshot] = await tx.select({
      snapshot_digest: capabilityProviderSnapshots.snapshot_digest,
    }).from(capabilityProviderSnapshots).where(and(
      eq(capabilityProviderSnapshots.org_id, run.org_id),
      eq(capabilityProviderSnapshots.id, internal.provider_snapshot_id),
    )).limit(1);
    if (!snapshot) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    return this.#captureAppVector(tx, {
      org_id: run.org_id,
      initiating_actor: runActor(run.initiating_actor_type, run.initiating_actor_id),
      execution_actor: runActor(
        run.execution_actor_type,
        run.execution_actor_id,
        baseAuthorization.authenticated_subject.actor_type === 'human'
          ? baseAuthorization.authenticated_subject.user_id
          : undefined,
      ),
      installation_id: internal.origin_app_installation_id,
      app_version_id: internal.origin_app_version_id,
      binding_key: internal.origin_app_binding_key,
      grant_snapshot_id: internal.origin_app_grant_snapshot_id,
      provider_instance_id: run.provider_instance_id,
      provider_snapshot_id: internal.provider_snapshot_id,
      provider_snapshot_digest: snapshot.snapshot_digest,
      operation_name: run.operation_name,
      policy: {
        risk_class: run.risk_class,
        review_requirement: run.review_requirement,
        review_scope: run.review_scope,
        retry_class: run.retry_class,
      },
      base_authorization: baseAuthorization,
      caller_surface: callerSurface,
      resource_refs: resourceRefs,
      relation_refs: relationRefs,
      ...(callerSurface === 'automation' ? {
        automation_lineage: {
          definition_id: internal.origin_app_automation_definition_id ?? '',
          fire_id: internal.origin_app_automation_fire_id ?? '',
          expected_run_id: run.id,
        },
      } : {}),
    });
  }

  async #relationRefsFromStored(
    tx: AppRunTransaction,
    orgId: string,
    resources: readonly ModuleResourceRefV1[],
    stored: readonly AuthorityRef[],
  ): Promise<AppVectorCaptureInput['relation_refs']> {
    const source = resources[0]!;
    const targets = new Map(resources.slice(1).map((ref) => [appResourceAuthorityId(ref), ref]));
    const sets = await tx.select().from(resourceRelationSets).where(and(
      eq(resourceRelationSets.org_id, orgId),
      eq(resourceRelationSets.source_provider_kind, source.provider.kind),
      eq(resourceRelationSets.source_provider_instance_id, source.provider.provider_instance_id),
      eq(resourceRelationSets.source_resource_type, source.resource_type),
      eq(resourceRelationSets.source_resource_id, source.resource_id),
    ));
    const edges = await tx.select().from(resourceRelationEdges).where(and(
      eq(resourceRelationEdges.org_id, orgId),
      inArray(resourceRelationEdges.relation_set_id, sets.map((set) => set.id)),
      eq(resourceRelationEdges.is_deleted, false),
    ));
    const expectedIds = new Set(stored.map((ref) => ref.authority_id));
    const result: Array<AppVectorCaptureInput['relation_refs'][number]> = [];
    for (const set of sets) {
      for (const edge of edges.filter((candidate) => candidate.relation_set_id === set.id)) {
        const selected = ModuleResourceRefV1Schema.safeParse({
          schema_version: RESOURCE_CONTRACT_VERSIONS.ref,
          provider: {
            kind: edge.target_provider_kind,
            provider_instance_id: edge.target_provider_instance_id,
          },
          resource_type: edge.target_resource_type,
          resource_id: edge.target_resource_id,
        });
        if (!selected.success || !targets.has(appResourceAuthorityId(selected.data))) continue;
        const relation = {
          source_ref: source,
          relation_key: set.relation_key,
          selected_ref: selected.data,
        };
        if (expectedIds.has(appRelationAuthorityId(relation))) result.push(relation);
      }
    }
    const direct = await readModuleDirectResourceRelations(tx, orgId, source);
    for (const group of direct) {
      for (const selected of group.refs) {
        if (!targets.has(appResourceAuthorityId(selected))) continue;
        const relation = { source_ref: source, relation_key: group.relation_key, selected_ref: selected };
        if (expectedIds.has(appRelationAuthorityId(relation))) result.push(relation);
      }
    }
    if (result.length !== stored.length) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    return result;
  }

  async #captureAppVector(
    tx: AppRunTransaction,
    input: AppVectorCaptureInput,
  ): Promise<AppRunPreparedAuthorityVector> {
    const hasToken = input.base_authorization.authority_refs.some(
      (ref) => ref.authority_kind === 'token_scope',
    );
    const isAutomation = input.caller_surface === 'automation';
    if (isAutomation) {
      if (
        !this.appAutomationsEnabled()
        || !input.automation_lineage
        || hasToken
        || input.initiating_actor.actor_type !== 'human'
        || input.execution_actor.actor_type !== 'automation'
        || !automationRunPolicyMatches(input.policy)
      ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    } else if (
      !actorMatchesSurface(input.initiating_actor, input.caller_surface, hasToken)
      || !actorMatchesSurface(input.execution_actor, input.caller_surface, hasToken)
    ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    if (input.initiating_actor.actor_type === 'human') {
      const [member] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(and(
        eq(orgMembers.org_id, input.org_id),
        eq(orgMembers.user_id, input.initiating_actor.user_id),
        eq(orgMembers.is_active, true),
      )).limit(1);
      if (!member || member.role === 'guest') throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }

    const [installation] = await tx.select().from(appInstallations).where(and(
      eq(appInstallations.org_id, input.org_id),
      eq(appInstallations.id, input.installation_id),
      eq(appInstallations.state, 'active'),
      eq(appInstallations.active_version_id, input.app_version_id),
      eq(appInstallations.active_grant_snapshot_id, input.grant_snapshot_id),
      eq(appInstallations.active_grant_snapshot_kind, 'effective'),
    )).limit(1);
    const [version] = await tx.select().from(appVersions).where(and(
      eq(appVersions.org_id, input.org_id),
      eq(appVersions.installation_id, input.installation_id),
      eq(appVersions.id, input.app_version_id),
      eq(appVersions.state, 'active'),
    )).limit(1);
    const [grant] = await tx.select().from(appGrantSnapshots).where(and(
      eq(appGrantSnapshots.org_id, input.org_id),
      eq(appGrantSnapshots.app_installation_id, input.installation_id),
      eq(appGrantSnapshots.app_version_id, input.app_version_id),
      eq(appGrantSnapshots.id, input.grant_snapshot_id),
      eq(appGrantSnapshots.snapshot_kind, 'effective'),
    )).limit(1);
    const [binding] = await tx.select().from(appActionBindings).where(and(
      eq(appActionBindings.org_id, input.org_id),
      eq(appActionBindings.app_installation_id, input.installation_id),
      eq(appActionBindings.app_version_id, input.app_version_id),
      eq(appActionBindings.grant_snapshot_id, input.grant_snapshot_id),
      eq(appActionBindings.action_key, input.binding_key),
      eq(appActionBindings.provider_kind, 'mcp'),
      eq(appActionBindings.mcp_connection_id, input.provider_instance_id),
      eq(appActionBindings.provider_snapshot_id, input.provider_snapshot_id),
      eq(appActionBindings.operation_name, input.operation_name),
    )).limit(1);
    if (
      !installation
      || !version
      || !isConnectedAppProtocolVersion(version.protocol_version)
      || (isAutomation && version.protocol_version !== '2')
      || (!isAutomation && version.protocol_version === '2' && input.execution_actor.actor_type === 'automation')
      || !grant
      || !binding
    ) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    if (
      grant.snapshot_digest !== digestAppGrantValue(grant.canonical_snapshot)
      || grant.manifest_digest !== version.manifest_digest
      || grant.package_digest !== version.package_digest
      || binding.binding_digest !== digestAppGrantValue(binding.canonical_binding)
      || (!isAutomation && binding.risk_class !== input.policy.risk_class)
      || (!isAutomation && binding.review_requirement !== input.policy.review_requirement)
      || (!isAutomation && binding.review_scope !== input.policy.review_scope)
      || (!isAutomation && binding.retry_class !== input.policy.retry_class)
      || binding.retention_class !== 'standard'
      || binding.automation_eligibility !== 'forbidden'
      || binding.provider_idempotency_key_required !== true
    ) throw new Error('APP_RUN_AUTHORIZATION_STALE');

    const [providerSnapshot] = await tx.select().from(capabilityProviderSnapshots).where(and(
      eq(capabilityProviderSnapshots.org_id, input.org_id),
      eq(capabilityProviderSnapshots.id, input.provider_snapshot_id),
      eq(capabilityProviderSnapshots.provider_kind, 'mcp'),
      eq(capabilityProviderSnapshots.provider_instance_id, input.provider_instance_id),
      eq(capabilityProviderSnapshots.snapshot_digest, input.provider_snapshot_digest),
    )).limit(1);
    if (!providerSnapshot) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const snapshot = CapabilityProviderDiscoverySnapshotSchema.parse(providerSnapshot.safe_snapshot);
    const operation = snapshot.operations.find(
      (candidate) => candidate.identity.operation_name === input.operation_name,
    );
    if (
      snapshot.snapshot_digest !== providerSnapshot.snapshot_digest
      || !operation
      || operation.schema_digest !== binding.operation_schema_digest
    ) throw new Error('APP_RUN_AUTHORIZATION_STALE');

    const dependencyRows = await tx.select().from(appDependencyLocks).where(and(
      eq(appDependencyLocks.org_id, input.org_id),
      eq(appDependencyLocks.app_installation_id, input.installation_id),
      eq(appDependencyLocks.app_version_id, input.app_version_id),
      eq(appDependencyLocks.grant_snapshot_id, input.grant_snapshot_id),
      eq(appDependencyLocks.grant_snapshot_kind, 'effective'),
    ));
    const dependencies: AppRunPreparedAuthorityVectorV1['dependencies'][number][] = [];
    for (const dependency of dependencyRows) {
      const [current] = await tx.select().from(appInstallations).where(and(
        eq(appInstallations.org_id, input.org_id),
        eq(appInstallations.id, dependency.dependency_installation_id),
        eq(appInstallations.app_id, dependency.required_app_id),
        eq(appInstallations.state, 'active'),
        eq(appInstallations.active_version_id, dependency.dependency_version_id),
        eq(appInstallations.lifecycle_epoch, dependency.dependency_lifecycle_epoch),
      )).limit(1);
      const [dependencyVersion] = await tx.select().from(appVersions).where(and(
        eq(appVersions.org_id, input.org_id),
        eq(appVersions.installation_id, dependency.dependency_installation_id),
        eq(appVersions.id, dependency.dependency_version_id),
        eq(appVersions.manifest_digest, dependency.dependency_manifest_digest),
        eq(appVersions.package_digest, dependency.dependency_package_digest),
        eq(appVersions.state, 'active'),
      )).limit(1);
      if (
        !current
        || !dependencyVersion
        || dependency.lock_digest !== digestAppGrantValue(dependency.canonical_lock)
      ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      dependencies.push({
        dependency_key: dependency.dependency_key,
        installation_id: dependency.dependency_installation_id,
        version_id: dependency.dependency_version_id,
        lifecycle_epoch: dependency.dependency_lifecycle_epoch,
        lock_digest: dependency.lock_digest,
      });
    }
    dependencies.sort((left, right) => left.dependency_key.localeCompare(right.dependency_key));

    const manifest = version.protocol_version === '2'
      ? DeftAppManifestV2Schema.parse(version.manifest)
      : DeftAppManifestV1Schema.parse(version.manifest);
    const dependencyByKey = new Map(dependencyRows.map((row) => [row.dependency_key, row]));
    const resourceAncestry = new Set<string>();
    for (const requirement of manifest.resource_requirements) {
      const dependency = requirement.source.kind === 'dependency_module'
        ? dependencyByKey.get(requirement.source.dependency_key)
        : undefined;
      const ownerInstallationId = requirement.source.kind === 'included_module'
        ? installation.id
        : dependency?.dependency_installation_id;
      const ownerVersionId = requirement.source.kind === 'included_module'
        ? version.id
        : dependency?.dependency_version_id;
      if (!ownerInstallationId || !ownerVersionId) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      const [moduleBinding] = await tx.select({
        module_installation_id: appModuleBindings.module_installation_id,
        version: moduleVersions.version,
        is_active: moduleVersions.is_active,
      }).from(appModuleBindings).innerJoin(moduleVersions, and(
        eq(moduleVersions.org_id, appModuleBindings.org_id),
        eq(moduleVersions.installation_id, appModuleBindings.module_installation_id),
        eq(moduleVersions.id, appModuleBindings.module_version_id),
      )).where(and(
        eq(appModuleBindings.org_id, input.org_id),
        eq(appModuleBindings.app_installation_id, ownerInstallationId),
        eq(appModuleBindings.app_version_id, ownerVersionId),
        eq(appModuleBindings.module_id, requirement.source.module_id),
      )).limit(1);
      if (
        !moduleBinding
        || !moduleBinding.is_active
        || moduleBinding.version !== requirement.source.version
      ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      resourceAncestry.add(
        `${moduleBinding.module_installation_id}\0${requirement.resource_type}`,
      );
    }

    const resources: Array<AppRunPreparedAuthorityVectorV2['resources'][number]> = [];
    for (const ref of input.resource_refs) {
      if (!resourceAncestry.has(`${ref.provider.provider_instance_id}\0${ref.resource_type}`)) {
        throw new Error('APP_RUN_AUTHORIZATION_STALE');
      }
      const [moduleInstallation] = await tx.select().from(moduleInstallations).where(and(
        eq(moduleInstallations.org_id, input.org_id),
        eq(moduleInstallations.id, ref.provider.provider_instance_id),
        eq(moduleInstallations.is_enabled, true),
        eq(moduleInstallations.is_deleted, false),
      )).limit(1);
      const [activeVersion] = await tx.select().from(moduleVersions).where(and(
        eq(moduleVersions.org_id, input.org_id),
        eq(moduleVersions.installation_id, ref.provider.provider_instance_id),
        eq(moduleVersions.is_active, true),
      )).limit(1);
      const [record] = await tx.select().from(moduleRecords).where(and(
        eq(moduleRecords.org_id, input.org_id),
        eq(moduleRecords.installation_id, ref.provider.provider_instance_id),
        eq(moduleRecords.collection_key, ref.resource_type),
        eq(moduleRecords.id, ref.resource_id),
        eq(moduleRecords.is_deleted, false),
      )).limit(1);
      if (!moduleInstallation || !activeVersion || !record) {
        throw new Error('APP_RUN_AUTHORIZATION_STALE');
      }
      if (
        (input.caller_surface === 'defty' || input.caller_surface.startsWith('agent_employee:'))
        && moduleInstallation.agent_access === 'none'
      ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      const [validatedVersion] = await tx.select().from(moduleVersions).where(and(
        eq(moduleVersions.org_id, input.org_id),
        eq(moduleVersions.installation_id, ref.provider.provider_instance_id),
        eq(moduleVersions.id, record.validated_version_id),
      )).limit(1);
      if (!validatedVersion) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      resources.push({
        ref,
        revision: record.revision,
        active_manifest_digest: activeVersion.manifest_digest,
        validated_manifest_digest: validatedVersion.manifest_digest,
        updated_at: record.updated_at.toISOString(),
        content_digest: digestAppGrantValue(record.data),
      });
    }
    resources.sort((left, right) => appResourceAuthorityId(left.ref).localeCompare(
      appResourceAuthorityId(right.ref),
    ));

    const resourceIds = new Set(resources.map((resource) => appResourceAuthorityId(resource.ref)));
    const relations: AppRunPreparedAuthorityVectorV1['relations'][number][] = [];
    for (const relation of input.relation_refs) {
      if (
        !resourceIds.has(appResourceAuthorityId(relation.source_ref))
        || !resourceIds.has(appResourceAuthorityId(relation.selected_ref))
      ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      const direct = (await readModuleDirectResourceRelations(tx, input.org_id, relation.source_ref))
        .find((group) => group.relation_key === relation.relation_key);
      if (direct) {
        if (!direct.refs.some((ref) => appResourceAuthorityId(ref) === appResourceAuthorityId(relation.selected_ref))) {
          throw new Error('APP_RUN_AUTHORIZATION_STALE');
        }
        relations.push({ ...relation, revision: direct.revision });
        continue;
      }
      const [set] = await tx.select().from(resourceRelationSets).where(and(
        eq(resourceRelationSets.org_id, input.org_id),
        eq(resourceRelationSets.source_provider_kind, relation.source_ref.provider.kind),
        eq(resourceRelationSets.source_provider_instance_id, relation.source_ref.provider.provider_instance_id),
        eq(resourceRelationSets.source_resource_type, relation.source_ref.resource_type),
        eq(resourceRelationSets.source_resource_id, relation.source_ref.resource_id),
        eq(resourceRelationSets.relation_key, relation.relation_key),
      )).limit(1);
      if (!set) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      const [edge] = await tx.select({ id: resourceRelationEdges.id }).from(resourceRelationEdges).where(and(
        eq(resourceRelationEdges.org_id, input.org_id),
        eq(resourceRelationEdges.relation_set_id, set.id),
        eq(resourceRelationEdges.target_provider_kind, relation.selected_ref.provider.kind),
        eq(resourceRelationEdges.target_provider_instance_id, relation.selected_ref.provider.provider_instance_id),
        eq(resourceRelationEdges.target_resource_type, relation.selected_ref.resource_type),
        eq(resourceRelationEdges.target_resource_id, relation.selected_ref.resource_id),
        eq(resourceRelationEdges.is_deleted, false),
      )).limit(1);
      if (!edge) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      relations.push({ ...relation, revision: set.revision });
    }
    relations.sort((left, right) => appRelationAuthorityId(left).localeCompare(
      appRelationAuthorityId(right),
    ));

    const common = {
      schema_version: 'deft.app_action_authority.v1',
      caller_surface: input.caller_surface === 'automation' ? 'human:ui' : input.caller_surface,
      installation: {
        id: installation.id,
        lifecycle_epoch: installation.lifecycle_epoch,
        grant_epoch: installation.grant_epoch,
      },
      app_version: {
        id: version.id,
        manifest_digest: version.manifest_digest,
        package_digest: version.package_digest,
      },
      grant: { id: grant.id, snapshot_digest: grant.snapshot_digest },
      binding: {
        id: binding.id,
        action_key: binding.action_key,
        binding_digest: binding.binding_digest,
        connector_authorization_version: binding.connector_authorization_version,
      },
      dependencies,
      provider: {
        connection_id: binding.mcp_connection_id,
        snapshot_id: binding.provider_snapshot_id,
        snapshot_digest: providerSnapshot.snapshot_digest,
        operation_name: binding.operation_name,
        operation_schema_digest: binding.operation_schema_digest,
      },
      run_authorization: input.base_authorization,
      resources,
      relations,
    } satisfies AppRunPreparedAuthorityVectorV1;
    if (!isAutomation) {
      return {
        ...common,
        resources: common.resources.map(({ content_digest: _contentDigest, ...resource }) => resource),
      };
    }
    return this.#captureAutomationVector(tx, input, common);
  }

  async #captureAutomationVector(
    tx: AppRunTransaction,
    input: AppVectorCaptureInput,
    common: Omit<AppRunPreparedAuthorityVectorV1, 'resources'> & Readonly<{
      resources: readonly AppRunPreparedAuthorityVectorV2['resources'][number][];
    }>,
  ): Promise<AppRunPreparedAuthorityVectorV2> {
    const lineage = input.automation_lineage;
    if (!lineage || input.initiating_actor.actor_type !== 'human'
      || input.execution_actor.actor_type !== 'automation') {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const [[definition], [fire], [approver], [binding], [version]] = await Promise.all([
      tx.select().from(appAutomationDefinitions).where(and(
        eq(appAutomationDefinitions.org_id, input.org_id),
        eq(appAutomationDefinitions.id, lineage.definition_id),
      )).limit(1),
      tx.select().from(appAutomationFires).where(and(
        eq(appAutomationFires.org_id, input.org_id),
        eq(appAutomationFires.definition_id, lineage.definition_id),
        eq(appAutomationFires.id, lineage.fire_id),
      )).limit(1),
      tx.select().from(orgMembers).where(and(
        eq(orgMembers.org_id, input.org_id),
        eq(orgMembers.user_id, input.initiating_actor.user_id),
        eq(orgMembers.is_active, true),
      )).limit(1),
      tx.select().from(appActionBindings).where(and(
        eq(appActionBindings.org_id, input.org_id),
        eq(appActionBindings.id, common.binding.id),
      )).limit(1),
      tx.select().from(appVersions).where(and(
        eq(appVersions.org_id, input.org_id),
        eq(appVersions.id, common.app_version.id),
      )).limit(1),
    ]);
    if (!definition || !fire || !approver || !binding || !version) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const now = new Date();
    const placement = ModuleResourceRefV1Schema.parse(definition.placement_resource_ref);
    const selected = ModuleResourceRefV1Schema.parse(definition.selected_resource_ref);
    const placementEvidence = common.resources.find(
      (resource) => appResourceAuthorityId(resource.ref) === appResourceAuthorityId(placement),
    );
    const selectedEvidence = common.resources.find(
      (resource) => appResourceAuthorityId(resource.ref) === appResourceAuthorityId(selected),
    );
    const relation = common.relations.find((candidate) => (
      appResourceAuthorityId(candidate.source_ref) === appResourceAuthorityId(placement)
      && candidate.relation_key === definition.selected_relation_key
      && appResourceAuthorityId(candidate.selected_ref) === appResourceAuthorityId(selected)
    ));
    const manifest = DeftAppManifestV2Schema.parse(version.manifest);
    const request = manifest.automation_requests.find(
      (candidate) => candidate.key === definition.automation_request_key,
    );
    const expectedFireIdentity = digestAppAutomationFireIdentity({
      organization_id: input.org_id,
      definition_id: definition.id,
      definition_epoch: definition.definition_epoch,
      logical_local_date: fire.logical_local_date,
      local_time: fire.local_time,
      timezone: fire.timezone,
    });
    const fireStateMatches = lineage.expected_run_id
      ? fire.state === 'run_created' && fire.app_run_id === lineage.expected_run_id
      : (fire.state === 'claimed'
          && fire.app_run_id === null
          && fire.lease_expires_at !== null
          && fire.lease_expires_at > now)
        || (fire.state === 'run_created' && fire.app_run_id !== null);
    const expectedInterfaceIdentity = canonicalAppPrivateInterfaceIdentity({
      organization_id: input.org_id,
      app_lineage_id: definition.app_installation_id,
      interface_key: REVIEWED_AUTOMATION_POLICY.private_interface.key,
      interface_version: REVIEWED_AUTOMATION_POLICY.private_interface.version,
    });
    if (
      definition.state !== 'active'
      || definition.definition_epoch !== fire.definition_epoch
      || definition.valid_from > now
      || definition.valid_until <= now
      || definition.approved_by_user_id !== input.initiating_actor.user_id
      || input.execution_actor.automation_id !== definition.id
      || input.execution_actor.user_id !== definition.approved_by_user_id
      || (approver.role !== 'owner' && approver.role !== 'admin')
      || approver.app_run_authorization_version !== definition.approver_authorization_version
      || definition.app_installation_id !== common.installation.id
      || definition.app_version_id !== common.app_version.id
      || definition.app_manifest_digest !== common.app_version.manifest_digest
      || definition.app_package_digest !== common.app_version.package_digest
      || definition.grant_snapshot_id !== common.grant.id
      || definition.grant_snapshot_digest !== common.grant.snapshot_digest
      || definition.action_binding_id !== common.binding.id
      || definition.action_key !== common.binding.action_key
      || definition.binding_digest !== common.binding.binding_digest
      || definition.connector_authorization_version !== common.binding.connector_authorization_version
      || definition.mcp_connection_id !== common.provider.connection_id
      || definition.provider_snapshot_id !== common.provider.snapshot_id
      || definition.provider_snapshot_digest !== common.provider.snapshot_digest
      || definition.operation_name !== common.provider.operation_name
      || definition.operation_schema_digest !== common.provider.operation_schema_digest
      || definition.policy_version !== REVIEWED_AUTOMATION_POLICY.version
      || definition.policy_digest !== APP_AUTOMATION_POLICY_DIGEST
      || digestAppGrantValue(definition.authorization_vector) !== definition.authorization_digest
      || digestAppGrantValue(definition.canonical_definition) !== definition.definition_digest
      || binding.risk_class !== REVIEWED_AUTOMATION_POLICY.base_host_policy.risk_class
      || binding.review_requirement !== REVIEWED_AUTOMATION_POLICY.base_host_policy.review_requirement
      || binding.review_scope !== REVIEWED_AUTOMATION_POLICY.base_host_policy.review_scope
      || binding.retry_class !== REVIEWED_AUTOMATION_POLICY.base_host_policy.retry_class
      || binding.retention_class !== REVIEWED_AUTOMATION_POLICY.base_host_policy.retention_class
      || binding.automation_eligibility !== REVIEWED_AUTOMATION_POLICY.base_host_policy.automation_eligibility
      || binding.provider_idempotency_key_required
        !== REVIEWED_AUTOMATION_POLICY.base_host_policy.provider_idempotency_key_required
      || definition.interface_identity !== binding.interface_identity
      || definition.interface_identity !== expectedInterfaceIdentity
      || !request
      || request.action_key !== definition.action_key
      || digestAppGrantValue(request) !== definition.automation_request_digest
      || !placementEvidence
      || String(placementEvidence.revision) !== definition.placement_resource_revision
      || placementEvidence.content_digest !== definition.placement_content_digest
      || !selectedEvidence
      || String(selectedEvidence.revision) !== definition.selected_resource_revision
      || selectedEvidence.content_digest !== definition.selected_content_digest
      || !relation
      || relation.revision !== definition.selected_relation_revision
      || !fireStateMatches
      || fire.definition_epoch !== definition.definition_epoch
      || fire.local_time !== definition.local_time
      || fire.timezone !== definition.timezone
      || fire.resolved_at_utc === null
      || fire.fire_identity !== expectedFireIdentity
    ) throw new Error('APP_RUN_AUTHORIZATION_STALE');

    return {
      ...common,
      schema_version: 'deft.app_action_authority.v2',
      caller_surface: 'automation',
      resources: [...common.resources],
      automation: {
        request: {
          key: definition.automation_request_key,
          digest: definition.automation_request_digest,
        },
        definition: {
          id: definition.id,
          epoch: definition.definition_epoch,
          digest: definition.definition_digest,
          authorization_digest: definition.authorization_digest,
          approved_by_user_id: definition.approved_by_user_id,
          approved_at: definition.approved_at.toISOString(),
          valid_from: definition.valid_from.toISOString(),
          valid_until: definition.valid_until.toISOString(),
        },
        fire: {
          id: fire.id,
          identity: fire.fire_identity,
          logical_local_date: fire.logical_local_date,
          local_time: fire.local_time,
          timezone: fire.timezone,
          resolved_at_utc: fire.resolved_at_utc.toISOString(),
        },
        policy: {
          key: REVIEWED_AUTOMATION_POLICY.key,
          version: REVIEWED_AUTOMATION_POLICY.version,
          digest: APP_AUTOMATION_POLICY_DIGEST,
        },
        budgets: {
          max_actions_per_fire: 1,
          max_org_runs_per_utc_day: definition.max_org_runs_per_utc_day,
          max_pending_org_fires: definition.max_pending_org_fires,
        },
      },
    };
  }

  async #capture(
    tx: AppRunTransaction,
    input: AppRunAuthorizationCapture & Readonly<{ allow_automation_execution?: boolean }>,
  ): Promise<AppRunAuthorizationSnapshot> {
    const refs = new Map<string, AuthorityRef>();
    const add = (ref: AuthorityRef): void => {
      refs.set(`${ref.authority_kind}\0${ref.authority_id}`, ref);
    };

    const employees = new Map<string, typeof agentEmployees.$inferSelect>();
    const captureActor = async (actor: AppRunActor, reserveBudgetAuthority: boolean): Promise<void> => {
      if (actor.actor_type === 'system') {
        throw new Error('APP_RUN_AUTHORIZATION_STALE');
      }
      if (actor.actor_type === 'automation') {
        if (
          !input.allow_automation_execution
          || input.execution_actor.actor_type !== 'automation'
          || actor.automation_id !== input.execution_actor.automation_id
          || input.authenticated_subject.actor_type !== 'human'
          || actor.user_id !== input.authenticated_subject.user_id
          || !automationRunPolicyMatches(input.policy)
        ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
        return;
      }
      if (actor.actor_type === 'human') {
        add(await this.#membership(tx, input.org_id, actor.user_id));
        return;
      }
      if (actor.actor_type === 'app_public') throw new Error('APP_RUN_AUTHORIZATION_STALE');
      let employee = employees.get(actor.agent_employee_id);
      if (!employee) {
        employee = await this.#employee(tx, input.org_id, actor.agent_employee_id, input.authenticated_subject);
        employees.set(actor.agent_employee_id, employee);
        add(await this.#membership(tx, input.org_id, employee.user_id));
        add({
          authority_kind: 'employee_health',
          authority_id: employee.id,
          version: authorityVersion('employee_health', {
            id: employee.id,
            authority_version: employee.app_run_authorization_version,
          }),
        });
      }
      if (reserveBudgetAuthority) {
        add({
          authority_kind: 'employee_budget',
          authority_id: employee.id,
          version: authorityVersion('employee_budget', {
            id: employee.id,
            authority_version: employee.app_run_authorization_version,
          }),
        });
      }
    };

    await captureActor(input.authenticated_subject, false);
    await captureActor(
      input.execution_actor,
      input.execution_actor.actor_type === 'agent_employee' && input.policy.risk_class !== 'read',
    );

    const [connection] = await tx.select().from(mcpConnections).where(and(
      eq(mcpConnections.org_id, input.org_id),
      eq(mcpConnections.id, input.provider_instance_id),
      eq(mcpConnections.is_active, true),
    )).limit(1);
    if (!connection || !isMcpToolEnabled(connection.enabled_tools, connection.slug, input.operation_name)) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const overrideRows = await tx.select().from(mcpToolOverrides).where(and(
      eq(mcpToolOverrides.org_id, input.org_id),
      eq(mcpToolOverrides.mcp_connection_id, connection.id),
    ));
    const operationOverrides = overrideRows.filter(
      (row) => canonicalMcpToolName(row.tool_name) === input.operation_name,
    );
    if (operationOverrides.some((row) => row.is_disabled)) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    add({
      authority_kind: 'connector',
      authority_id: connection.id,
      version: authorityVersion('connector', {
        id: connection.id,
        authority_version: connection.app_run_authorization_version,
        overrides: operationOverrides
          .map((row) => ({
            id: row.id,
            authority_version: row.app_run_authorization_version,
          }))
          .sort((left, right) => left.id.localeCompare(right.id)),
      }),
    });

    if (input.execution_actor.actor_type === 'agent_employee') {
      const employee = employees.get(input.execution_actor.agent_employee_id)!;
      if (!(employee.mcp_connection_ids ?? []).includes(connection.id)) {
        throw new Error('APP_RUN_AUTHORIZATION_STALE');
      }
      if (isAgentToolDisabled(employee.disabled_tools, input.operation_name, {}, { source: 'external' })) {
        throw new Error('APP_RUN_AUTHORIZATION_STALE');
      }
      add({
        authority_kind: 'assignment',
        authority_id: `${employee.id}:${connection.id}`,
        version: authorityVersion('assignment', {
          employee_id: employee.id,
          connection_id: connection.id,
          employee_authority_version: employee.app_run_authorization_version,
          connector_authority_version: connection.app_run_authorization_version,
        }),
      });
    }

    const [snapshotRow] = await tx.select().from(capabilityProviderSnapshots).where(and(
      eq(capabilityProviderSnapshots.org_id, input.org_id),
      eq(capabilityProviderSnapshots.id, input.provider_snapshot_id),
      eq(capabilityProviderSnapshots.provider_kind, 'mcp'),
      eq(capabilityProviderSnapshots.provider_instance_id, connection.id),
    )).limit(1);
    if (!snapshotRow) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const snapshot = CapabilityProviderDiscoverySnapshotSchema.parse(snapshotRow.safe_snapshot);
    if (
      snapshot.snapshot_digest !== snapshotRow.snapshot_digest
      || snapshot.adapter_contract_version !== snapshotRow.adapter_contract_version
    ) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    const operation = snapshot.operations.find(
      (candidate) => candidate.identity.operation_name === input.operation_name,
    );
    if (!operation) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    add({
      authority_kind: 'provider_schema',
      authority_id: `${connection.id}:${input.operation_name}`,
      version: authorityVersion('provider_schema', {
        snapshot_id: snapshotRow.id,
        snapshot_digest: snapshotRow.snapshot_digest,
        adapter_contract_version: snapshotRow.adapter_contract_version,
        schema_digest: operation.schema_digest,
      }),
    });
    add({
      authority_kind: 'policy',
      authority_id: `${connection.id}:${input.operation_name}`,
      version: authorityVersion('policy', {
        host_policy_version: HOST_POLICY_VERSION,
        policy: input.policy,
      }),
    });

    for (const token of input.token_authorities ?? []) {
      add(await this.#tokenAuthority(tx, input, token));
    }

    return AppRunAuthorizationSnapshotSchema.parse({
      schema_version: APP_RUN_CONTRACT_VERSIONS.run,
      authenticated_subject: input.authenticated_subject,
      authority_refs: [...refs.values()].sort((left, right) => {
        const leftKey = `${left.authority_kind}\0${left.authority_id}`;
        const rightKey = `${right.authority_kind}\0${right.authority_id}`;
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      }),
    });
  }

  async #membership(tx: AppRunTransaction, orgId: string, userId: string): Promise<AuthorityRef> {
    const [membership] = await tx.select().from(orgMembers).where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.user_id, userId),
      eq(orgMembers.is_active, true),
    )).limit(1);
    if (!membership) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    return {
      authority_kind: 'membership',
      authority_id: userId,
      version: authorityVersion('membership', {
        id: membership.id,
        authority_version: membership.app_run_authorization_version,
      }),
    };
  }

  async #employee(tx: AppRunTransaction, orgId: string, employeeId: string, subject: AppRunActor) {
    // An employee may initiate its own call. On human and delegated calls,
    // recheck the initiator at capture and again before execution.
    const self = subject.actor_type === 'agent_employee' && subject.agent_employee_id === employeeId;
    const [employee] = await tx.select().from(agentEmployees).where(and(
      eq(agentEmployees.org_id, orgId),
      eq(agentEmployees.id, employeeId),
      eq(agentEmployees.is_active, true),
      eq(agentEmployees.is_deleted, false),
      eq(agentEmployees.unhealthy, false),
      self ? undefined : personalWorkAllowedSql({
        kind: 'operator', orgId, employeeId, actor: subject.actor_type === 'human' ? subject.user_id : null,
      }),
    )).limit(1);
    if (!employee) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    return employee;
  }

  async #tokenKind(
    tx: AppRunTransaction,
    orgId: string,
    tokenId: string,
  ): Promise<AppRunTokenAuthority['token_kind']> {
    const [mcp] = await tx.select({ id: mcpTokens.id }).from(mcpTokens).where(and(
      eq(mcpTokens.org_id, orgId), eq(mcpTokens.id, tokenId),
    )).limit(1);
    if (mcp) return 'mcp';
    const [oauth] = await tx.select({ id: oauthAccessTokens.id }).from(oauthAccessTokens).where(and(
      eq(oauthAccessTokens.org_id, orgId), eq(oauthAccessTokens.id, tokenId),
    )).limit(1);
    if (oauth) return 'oauth';
    throw new Error('APP_RUN_AUTHORIZATION_STALE');
  }

  async #tokenAuthority(
    tx: AppRunTransaction,
    input: TokenScopeCheckInput,
    token: AppRunTokenAuthority,
  ): Promise<AppRunReadAuthorityRef> {
    if (token.token_kind === 'mcp') {
      const [row] = await tx.select().from(mcpTokens).where(and(
        eq(mcpTokens.org_id, input.org_id),
        eq(mcpTokens.id, token.token_id),
        isNull(mcpTokens.revoked_at),
      )).limit(1);
      if (!row) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      if ((input.required_token_scopes ?? []).some((scope) => !row.scopes.includes(scope))) {
        throw new Error('APP_RUN_AUTHORIZATION_STALE');
      }
      const subjectMatches = input.authenticated_subject.actor_type === 'human'
        ? row.principal_kind === 'human' && row.user_id === input.authenticated_subject.user_id
        : input.authenticated_subject.actor_type === 'agent_employee'
          && row.principal_kind === 'agent'
          && row.agent_employee_id === input.authenticated_subject.agent_employee_id;
      if (!subjectMatches) throw new Error('APP_RUN_AUTHORIZATION_STALE');
      return {
        authority_kind: 'token_scope',
        authority_id: row.id,
        version: authorityVersion('mcp_token_scope', {
          id: row.id,
          authority_version: row.app_run_authorization_version,
        }),
      };
    }

    if (input.authenticated_subject.actor_type !== 'human') {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    const [row] = await tx.select().from(oauthAccessTokens).where(and(
      eq(oauthAccessTokens.org_id, input.org_id),
      eq(oauthAccessTokens.id, token.token_id),
      eq(oauthAccessTokens.user_id, input.authenticated_subject.user_id),
      isNull(oauthAccessTokens.revoked_at),
      sql`${oauthAccessTokens.expires_at} > now()`,
    )).limit(1);
    if (!row) throw new Error('APP_RUN_AUTHORIZATION_STALE');
    if ((input.required_token_scopes ?? []).some((scope) => !row.scopes.includes(scope))) {
      throw new Error('APP_RUN_AUTHORIZATION_STALE');
    }
    return {
      authority_kind: 'token_scope',
      authority_id: row.id,
      version: authorityVersion('oauth_token_scope', {
        id: row.id,
        authority_version: row.app_run_authorization_version,
      }),
    };
  }
}
