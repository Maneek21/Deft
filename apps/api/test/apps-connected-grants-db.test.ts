import './fixtures/app-run-enabled-env.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { and, count, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT,
  canonicalAppPrivateInterfaceIdentity,
} from '@deft/app-kit';
import {
  APP_RUN_CONTRACT_VERSIONS,
  CAPABILITY_CONTRACT_VERSIONS,
  RESOURCE_CONTRACT_VERSIONS,
  createCapabilityProviderDiscoverySnapshot,
} from '@deft/shared';
import {
  agentActions,
  appActionBindings,
  appAutomationDefinitions,
  appDependencyLocks,
  appGrantSnapshots,
  appInstallations,
  appModuleBindings,
  appRunReceipts,
  appRuns,
  appVersions,
  capabilityProviderSnapshots,
  mcpConnections,
  mcpTokens,
  mcpToolOverrides,
  moduleRecords,
  moduleVersions,
  oauthAccessTokens,
  orgMembers,
  orgs,
  resourceRelationEdges,
  resourceRelationSets,
  users,
} from '@deft/db/schema';
import { AppError } from '../src/lib/app-errors.js';
import { AppActionService } from '../src/lib/app-action-service.js';
import { CapabilityService } from '../src/lib/capability-service.js';
import {
  createReviewedAppAutomationDefinition,
  pauseAppAutomationDefinition,
  persistAppAutomationFire,
  prepareAppAutomationDefinitionReview,
  resumeAppAutomationDefinition,
  revokeAppAutomationDefinition,
} from '../src/lib/app-automation-definition-service.js';
import {
  claimAppAutomationFireWithExecutor,
  postgresAppAutomationVerificationReadPort,
  recoverExpiredAppAutomationFireClaimWithExecutor,
  settleFailedAppAutomationFireClaimWithExecutor,
  terminalizeAppAutomationFireDefinitionIneligibleWithExecutor,
} from '../src/lib/app-automation-repository.js';
import { PostgresAppRunAuthorizer } from '../src/lib/app-run-authorization.js';
import { PostgresAppRunLiveAuthorization } from '../src/lib/app-run-live-authorization.js';
import { AppRunPreparedInputService } from '../src/lib/app-run-prepared-input.js';
import { PostgresAppRunRepository } from '../src/lib/app-run-repository.js';
import { AppRunSecretRepository } from '../src/lib/app-run-secret-repository.js';
import { AppRunSecretService } from '../src/lib/app-run-secrets.js';
import { AppRunService } from '../src/lib/app-run-service.js';
import { listManagedAppAutomations } from '../src/lib/app-automation-management-service.js';
import { closeDb, db } from '../src/lib/db.js';
import { runAppAutomationFire, runAppAutomationScan } from '../src/lib/app-automation-runtime.js';
import { completeJob, dequeueJob, ensureCronJob, QUEUE_NAMES } from '../src/lib/queues.js';
import { APP_AUTOMATION_SCAN_CRON } from '../src/lib/app-automation-scan-progress.js';
import { _processDequeuedJobForTest } from '../src/workers/index.js';
import { handleAppRunAttempt } from '../src/lib/app-run-worker-handler.js';
import { getAppRunRuntime, shutdownAppRunRuntime } from '../src/lib/app-run-runtime.js';
import { ModuleError } from '../src/lib/module-errors.js';
import {
  activateAppInstallation,
  disableAppInstallation,
  enableAppInstallation,
  refuseAppUninstall,
  stageAppPackage,
  stageAppUpgrade,
} from '../src/lib/app-service.js';
import {
  activateConnectedAppInstallation,
  activateConnectedAppUpgrade,
  prepareConnectedAppUpgradeReview,
  type ConnectedAppActivationRequest,
  type AppReviewCapabilityPort,
  getConnectedAppGrantManagement,
  inspectConnectedAppHealth,
  prepareConnectedAppReview,
} from '../src/lib/app-review-service.js';
import { digestAppGrantValue } from '../src/lib/app-grant-service.js';
import {
  createModuleRecord,
  humanModuleActor,
  readModuleRecordScalarFields,
} from '../src/lib/module-service.js';
import { replaceResourceRelation } from '../src/lib/resource-relation-service.js';
import { mcpConnectionRoutes } from '../src/routes/mcp-connections.js';
import { appRoutes } from '../src/routes/apps.js';
import {
  buildPhase5ConnectedAppPackage,
  buildPhase5ConnectedPredecessorAppPackage,
  buildPhase5DependencyAppPackage,
  buildTrackAAutomatedConnectedAppPackage,
} from './fixtures/phase5-connected-app-package.js';
import { databaseCompleteAppRunTestKeyringFixture } from './fixtures/app-run-test-keyrings.js';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL
  ?? (process.env.CI === 'true' ? process.env.DATABASE_URL : undefined);
// Capacity uses fixed organization IDs and global row-count assertions. Require
// its explicitly assigned fresh synthetic database before any fixture writes.
if (process.env.DEFT_PREVIEW_CAPACITY_PROOF === 'true'
  && (DATABASE_URL !== process.env.DATABASE_URL
    || !/^postgresql:\/\/gate_g_test@127\.0\.0\.1:55435\/gate_g_20260926_capacity_test(?:_v[0-9]+)?$/.test(DATABASE_URL ?? ''))) {
  throw new Error('A05 capacity proof requires matching URLs for the assigned fresh synthetic capacity database');
}
if (!DATABASE_URL) throw new Error('Connected App grant DB tests require DEFT_TEST_DATABASE_URL');
if (process.env.CI !== 'true' && !/(?:test|ci|acceptance|phase5)/i.test(new URL(DATABASE_URL).pathname)) {
  throw new Error('Connected App grant DB tests require an explicitly disposable database');
}

const TEST_GENERATION = randomUUID();
const ORG_ID = randomUUID();
const OTHER_ORG_ID = randomUUID();
const USER_ID = randomUUID();
const OTHER_USER_ID = randomUUID();

function moduleRef(installationId: string, resourceType: string, resourceId: string) {
  return {
    schema_version: RESOURCE_CONTRACT_VERSIONS.ref,
    provider: { kind: 'module' as const, provider_instance_id: installationId },
    resource_type: resourceType,
    resource_id: resourceId,
  };
}

async function activateReviewedConnectedUpgrade(actor: ReturnType<typeof humanModuleActor>, installationId: string,
  request: ConnectedAppActivationRequest, capability: AppReviewCapabilityPort,
  options?: { failBeforePointerSwap?: boolean }) {
  const [prior] = await db.select().from(appInstallations).where(and(
    eq(appInstallations.org_id, actor.org_id), eq(appInstallations.id, installationId),
  ));
  assert.ok(prior?.active_version_id);
  const upgrade = { ...request, schema_version: 'deft.connected_app_upgrade_request.v1' as const,
    prior_app_version_id: prior.active_version_id, pending_work_policy: 'supersede_pending_work' as const };
  const review = await prepareConnectedAppUpgradeReview(actor, installationId, upgrade, capability);
  return activateConnectedAppUpgrade(actor, installationId, { ...upgrade,
    expected_upgrade_review_digest: review.upgrade_review_digest }, capability, options);
}

async function relationPersistenceSnapshot(
  orgId: string,
  sourceInstallationId: string,
  sourceRecordId: string,
) {
  const [relation] = await db.select({
    set_id: resourceRelationSets.id,
    revision: resourceRelationSets.revision,
    edge_id: resourceRelationEdges.id,
    target_provider_kind: resourceRelationEdges.target_provider_kind,
    target_provider_instance_id: resourceRelationEdges.target_provider_instance_id,
    target_resource_type: resourceRelationEdges.target_resource_type,
    target_resource_id: resourceRelationEdges.target_resource_id,
    position: resourceRelationEdges.position,
  }).from(resourceRelationSets).innerJoin(resourceRelationEdges, and(
    eq(resourceRelationEdges.org_id, resourceRelationSets.org_id),
    eq(resourceRelationEdges.relation_set_id, resourceRelationSets.id),
    eq(resourceRelationEdges.is_deleted, false),
  )).where(and(
    eq(resourceRelationSets.org_id, orgId),
    eq(resourceRelationSets.source_provider_kind, 'module'),
    eq(resourceRelationSets.source_provider_instance_id, sourceInstallationId),
    eq(resourceRelationSets.source_resource_type, 'campaigns'),
    eq(resourceRelationSets.source_resource_id, sourceRecordId),
    eq(resourceRelationSets.relation_key, 'contacts'),
  ));
  assert.ok(relation);
  return relation;
}

async function sandboxReviewCapability(orgId: string, connectionId: string) {
  const snapshot = await createCapabilityProviderDiscoverySnapshot({
    adapter_contract_version: CAPABILITY_CONTRACT_VERSIONS.mcp_adapter,
    provider: { org_id: orgId, provider_kind: 'mcp', provider_instance_id: connectionId },
    captured_at: '2026-08-31T12:00:00.000Z',
    operations: [{
      identity: {
        provider: { org_id: orgId, provider_kind: 'mcp', provider_instance_id: connectionId },
        operation_name: 'send_email',
      },
      title: 'Send sandbox email',
      description: 'Accept one deterministic sandbox email without network egress.',
      input_schema: SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT.input_schema,
      output_schema: SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT.output_schema,
    }],
  });
  let discoveryCalls = 0;
  const capability = {
    discover: async () => {
      discoveryCalls += 1;
      return {
        provider_kind: 'mcp' as const,
        tools: [{
          name: 'mcp__reviewed__send_email',
          originalName: 'send_email',
          description: 'Send sandbox email',
          inputSchema: SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT.input_schema,
          outputSchema: SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT.output_schema,
          connectionId,
          connectionSlug: 'reviewed',
          isWrite: true,
          approvalTier: 'full-review' as const,
          rawTool: { name: 'send_email' },
        }],
        snapshot,
      };
    },
  };
  return { snapshot, capability, discoveryCalls: () => discoveryCalls };
}

before(async () => {
  await db.insert(orgs).values([
    { id: ORG_ID, name: 'Connected Apps', slug: `phase5-connected-${TEST_GENERATION}` },
    { id: OTHER_ORG_ID, name: 'Other Connected Apps', slug: `phase5-other-${TEST_GENERATION}` },
  ]).onConflictDoNothing();
  await db.insert(users).values([
    {
      id: USER_ID,
      email: `phase5-connected-${TEST_GENERATION}@example.test`,
      name: 'Connected Apps owner',
    },
    {
      id: OTHER_USER_ID,
      email: `phase5-other-${TEST_GENERATION}@example.test`,
      name: 'Other Connected Apps owner',
    },
  ]).onConflictDoNothing();
  await db.insert(orgMembers).values([
    { id: randomUUID(), org_id: ORG_ID, user_id: USER_ID, role: 'owner', is_active: true },
    { id: randomUUID(), org_id: OTHER_ORG_ID, user_id: OTHER_USER_ID, role: 'owner', is_active: true },
  ]).onConflictDoUpdate({
    target: [orgMembers.org_id, orgMembers.user_id],
    set: { role: 'owner', is_active: true },
  });
});

after(async () => closeDb());

test('Protocol v1 staging writes one requested snapshot and no executable authority', async () => {
  const actor = humanModuleActor({ orgId: ORG_ID, userId: USER_ID, role: 'owner' });
  const built = await buildPhase5ConnectedAppPackage();
  const staged = await stageAppPackage(actor, built.json);

  assert.equal(staged.state, 'staged');
  assert.equal(staged.manifest.compatibility.app_protocol, '1');
  const [installation] = await db.select().from(appInstallations).where(and(
    eq(appInstallations.org_id, ORG_ID),
    eq(appInstallations.id, staged.id),
  ));
  const [version] = await db.select().from(appVersions).where(and(
    eq(appVersions.org_id, ORG_ID),
    eq(appVersions.installation_id, staged.id),
  ));
  assert.ok(installation);
  assert.ok(version?.requested_grant_snapshot_id);
  assert.equal(installation.active_grant_snapshot_id, null);
  assert.equal(installation.active_grant_snapshot_kind, null);
  assert.equal(installation.grant_epoch, 0);

  const snapshots = await db.select().from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, ORG_ID),
    eq(appGrantSnapshots.app_version_id, version.id),
  ));
  assert.equal(snapshots.length, 1);
  const requested = snapshots[0]!;
  assert.equal(requested.id, version.requested_grant_snapshot_id);
  assert.equal(requested.snapshot_kind, 'requested');
  assert.equal(requested.app_id, built.package.manifest.id);
  assert.equal(requested.app_version, built.package.manifest.version);
  assert.equal(requested.manifest_digest, built.package.manifest_digest);
  assert.equal(requested.package_digest, built.digest);
  assert.match(requested.snapshot_digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(requested.reviewed_by_actor_type, null);
  assert.equal(requested.reviewed_by_actor_id, null);
  assert.equal(requested.reviewed_at, null);
  assert.equal(requested.classification.executable, false);
  assert.equal(requested.classification.provider_access, false);

  const zeroAuthorityCounts = {
    dependency_locks: (await db.select({ value: count() }).from(appDependencyLocks)
      .where(eq(appDependencyLocks.org_id, ORG_ID)))[0]?.value,
    action_bindings: (await db.select({ value: count() }).from(appActionBindings)
      .where(eq(appActionBindings.org_id, ORG_ID)))[0]?.value,
    app_runs: (await db.select({ value: count() }).from(appRuns)
      .where(eq(appRuns.org_id, ORG_ID)))[0]?.value,
    provider_snapshots: (await db.select({ value: count() }).from(capabilityProviderSnapshots)
      .where(eq(capabilityProviderSnapshots.org_id, ORG_ID)))[0]?.value,
    mcp_connections: (await db.select({ value: count() }).from(mcpConnections)
      .where(eq(mcpConnections.org_id, ORG_ID)))[0]?.value,
    mcp_tokens: (await db.select({ value: count() }).from(mcpTokens)
      .where(eq(mcpTokens.org_id, ORG_ID)))[0]?.value,
    oauth_tokens: (await db.select({ value: count() }).from(oauthAccessTokens)
      .where(eq(oauthAccessTokens.org_id, ORG_ID)))[0]?.value,
    approvals: (await db.select({ value: count() }).from(agentActions)
      .where(eq(agentActions.org_id, ORG_ID)))[0]?.value,
  };
  assert.deepEqual(zeroAuthorityCounts, {
    dependency_locks: 0,
    action_bindings: 0,
    app_runs: 0,
    provider_snapshots: 0,
    mcp_connections: 0,
    mcp_tokens: 0,
    oauth_tokens: 0,
    approvals: 0,
  });
  await assert.rejects(
    () => activateAppInstallation(actor, staged.id, staged.package_digest),
    (error: unknown) => error instanceof AppError
      && error.code === 'APP_REVIEW_REQUIRED'
      && error.status === 409,
  );
  const [afterRejection] = await db.select().from(appInstallations).where(eq(appInstallations.id, staged.id));
  assert.equal(afterRejection?.state, 'staged');
  assert.equal(afterRejection?.active_version_id, null);
  assert.equal(afterRejection?.active_grant_snapshot_id, null);
  assert.equal((await db.select({ value: count() }).from(appActionBindings)
    .where(eq(appActionBindings.org_id, ORG_ID)))[0]?.value, 0);
  assert.equal((await db.select({ value: count() }).from(appRuns)
    .where(eq(appRuns.org_id, ORG_ID)))[0]?.value, 0);
  await assert.rejects(
    db.insert(appGrantSnapshots).values({
      ...requested,
      id: randomUUID(),
      org_id: OTHER_ORG_ID,
      created_at: new Date(),
    }),
    (error: any) => error?.cause?.code === '23503'
      && error?.cause?.constraint === 'app_grant_snapshots_app_installation_fk',
  );
  await assert.rejects(
    db.update(appGrantSnapshots)
      .set({ classification: { ...requested.classification, executable: true } })
      .where(eq(appGrantSnapshots.id, requested.id)),
    (error: any) => error?.cause?.code === '55000'
      && error?.cause?.message === 'APP_FOUNDATION_APPEND_ONLY',
  );

  const effectiveValues = (
    id: string,
    reviewerId: string,
    supersedesSnapshotId: string | null = null,
  ) => ({
    ...requested,
    id,
    snapshot_kind: 'effective' as const,
    requested_snapshot_id: requested.id,
    supersedes_snapshot_id: supersedesSnapshotId,
    classification: { ...requested.classification, authority_state: 'effective' },
    canonical_snapshot: { ...requested.canonical_snapshot, snapshot_kind: 'effective' },
    snapshot_digest: `sha256:${'3'.repeat(64)}`,
    reviewed_by_actor_type: 'human',
    reviewed_by_actor_id: reviewerId,
    reviewed_at: new Date(),
    created_at: new Date(),
  });

  await assert.rejects(
    db.insert(appGrantSnapshots).values(effectiveValues(randomUUID(), OTHER_USER_ID)),
    (error: any) => error?.cause?.code === '23514'
      && error?.cause?.message === 'APP_GRANT_REVIEWER_NOT_AUTHORIZED',
  );
  const selfSupersedingId = randomUUID();
  await assert.rejects(
    db.insert(appGrantSnapshots).values(effectiveValues(
      selfSupersedingId,
      USER_ID,
      selfSupersedingId,
    )),
    (error: any) => error?.cause?.code === '23514'
      && error?.cause?.constraint === 'app_grant_snapshots_supersedes_self_check',
  );

  const effectiveId = randomUUID();
  await db.insert(appGrantSnapshots).values(effectiveValues(effectiveId, USER_ID));
  const [effective] = await db.select().from(appGrantSnapshots)
    .where(eq(appGrantSnapshots.id, effectiveId));
  assert.ok(effective);
  await assert.rejects(
    db.insert(appGrantSnapshots).values(effectiveValues(randomUUID(), USER_ID)),
    (error: any) => error?.cause?.code === '23505'
      && error?.cause?.constraint === 'app_grant_snapshots_one_root_unique',
  );

  const dependencyBuilt = await buildPhase5DependencyAppPackage();
  const dependencyStaged = await stageAppPackage(actor, dependencyBuilt.json);
  const dependency = await activateAppInstallation(
    actor,
    dependencyStaged.id,
    dependencyStaged.package_digest,
  );
  const [dependencyVersion] = await db.select().from(appVersions).where(and(
    eq(appVersions.org_id, ORG_ID),
    eq(appVersions.id, dependency.active_version_id!),
  ));
  assert.ok(dependencyVersion);

  const dependencyLockId = randomUUID();
  await db.insert(appDependencyLocks).values({
    id: dependencyLockId,
    org_id: ORG_ID,
    app_installation_id: staged.id,
    app_version_id: version.id,
    grant_snapshot_id: effective.id,
    grant_snapshot_kind: 'effective',
    dependency_key: 'contacts_app',
    required_app_id: dependency.app_id,
    required_version: dependencyVersion.version,
    dependency_installation_id: dependency.id,
    dependency_version_id: dependencyVersion.id,
    dependency_manifest_digest: dependencyVersion.manifest_digest,
    dependency_package_digest: dependencyVersion.package_digest,
    dependency_lifecycle_epoch: dependency.lifecycle_epoch,
    ownership: 'preexisting',
    canonical_lock: { dependency_key: 'contacts_app', ownership: 'preexisting' },
    lock_digest: `sha256:${'4'.repeat(64)}`,
  });
  const [dependencyLock] = await db.select().from(appDependencyLocks)
    .where(eq(appDependencyLocks.id, dependencyLockId));
  assert.ok(dependencyLock);

  await assert.rejects(
    db.insert(appDependencyLocks).values({
      ...dependencyLock,
      id: randomUUID(),
      created_at: new Date(),
    }),
    (error: any) => error?.cause?.code === '23505',
  );
  await assert.rejects(
    db.insert(appDependencyLocks).values({
      ...dependencyLock,
      id: randomUUID(),
      dependency_key: 'contacts_alias',
      created_at: new Date(),
    }),
    (error: any) => error?.cause?.code === '23505'
      && error?.cause?.constraint === 'app_dependency_locks_grant_installation_unique',
  );
  await assert.rejects(
    db.insert(appDependencyLocks).values({
      ...dependencyLock,
      id: randomUUID(),
      org_id: OTHER_ORG_ID,
      created_at: new Date(),
    }),
    (error: any) => error?.cause?.code === '23503',
  );

  const connectionId = randomUUID();
  const providerSnapshotId = randomUUID();
  await db.insert(mcpConnections).values({
    id: connectionId,
    org_id: ORG_ID,
    name: 'Phase 5 sandbox mail',
    slug: `phase5-sandbox-mail-${TEST_GENERATION}`,
    server_url: 'https://sandbox-mail.example.test/mcp',
    transport: 'streamable-http',
    auth_type: 'none',
    is_active: true,
    app_run_authorization_version: 1,
    created_by: USER_ID,
  });
  await db.insert(capabilityProviderSnapshots).values({
    id: providerSnapshotId,
    org_id: ORG_ID,
    provider_kind: 'mcp',
    provider_instance_id: connectionId,
    adapter_contract_version: 'deft.capability_provider.v1',
    snapshot_digest: `sha256:${'5'.repeat(64)}`,
    safe_snapshot: { operations: ['sandbox_email_send'] },
    captured_at: new Date(),
  });

  const actionBindingId = randomUUID();
  await db.insert(appActionBindings).values({
    id: actionBindingId,
    org_id: ORG_ID,
    app_installation_id: staged.id,
    app_version_id: version.id,
    grant_snapshot_id: effective.id,
    grant_snapshot_kind: 'effective',
    action_key: 'send_campaign_email',
    capability_requirement_key: 'send_email',
    connector_requirement_key: 'mail_provider',
    interface_identity: canonicalAppPrivateInterfaceIdentity({
      organization_id: ORG_ID,
      app_lineage_id: staged.id,
      interface_key: 'sandbox_email_send',
      interface_version: '1',
    }),
    provider_kind: 'mcp',
    mcp_connection_id: connectionId,
    provider_snapshot_id: providerSnapshotId,
    operation_name: 'sandbox_email_send',
    operation_schema_digest: `sha256:${'6'.repeat(64)}`,
    connector_authorization_version: 1,
    risk_class: 'external_write',
    review_requirement: 'always',
    review_scope: 'per_invocation',
    egress_class: 'email',
    retry_class: 'idempotent_with_key',
    retention_class: 'standard',
    automation_eligibility: 'forbidden',
    provider_idempotency_key_required: true,
    canonical_binding: { action_key: 'send_campaign_email' },
    binding_digest: `sha256:${'7'.repeat(64)}`,
  });
  const [actionBinding] = await db.select().from(appActionBindings)
    .where(eq(appActionBindings.id, actionBindingId));
  assert.ok(actionBinding);
  await assert.rejects(
    db.update(appModuleBindings).set({ module_id: 'community.deft.rewritten' }).where(and(
      eq(appModuleBindings.org_id, ORG_ID),
      eq(appModuleBindings.app_installation_id, dependency.id),
    )),
    (error: any) => error?.cause?.code === '55000'
      && error?.cause?.message === 'APP_MODULE_BINDING_APPEND_ONLY',
  );
  await assert.rejects(
    db.delete(appModuleBindings).where(and(
      eq(appModuleBindings.org_id, ORG_ID),
      eq(appModuleBindings.app_installation_id, dependency.id),
    )),
    (error: any) => error?.cause?.code === '55000'
      && error?.cause?.message === 'APP_MODULE_BINDING_APPEND_ONLY',
  );

  await assert.rejects(
    db.insert(appActionBindings).values({
      ...actionBinding,
      id: randomUUID(),
      action_key: 'wrong_lineage_action',
      interface_identity: canonicalAppPrivateInterfaceIdentity({
        organization_id: OTHER_ORG_ID,
        app_lineage_id: staged.id,
        interface_key: 'sandbox_email_send',
        interface_version: '1',
      }),
      created_at: new Date(),
    }),
    (error: any) => error?.cause?.code === '23514'
      && error?.cause?.constraint === 'app_action_bindings_interface_check',
  );
  await assert.rejects(
    db.insert(appActionBindings).values({
      ...actionBinding,
      id: randomUUID(),
      org_id: OTHER_ORG_ID,
      action_key: 'cross_tenant_action',
      interface_identity: canonicalAppPrivateInterfaceIdentity({
        organization_id: OTHER_ORG_ID,
        app_lineage_id: staged.id,
        interface_key: 'sandbox_email_send',
        interface_version: '1',
      }),
      created_at: new Date(),
    }),
    (error: any) => error?.cause?.code === '23503',
  );
  await assert.rejects(
    db.update(appDependencyLocks)
      .set({ canonical_lock: { changed: true } })
      .where(eq(appDependencyLocks.id, dependencyLock.id)),
    (error: any) => error?.cause?.code === '55000'
      && error?.cause?.message === 'APP_FOUNDATION_APPEND_ONLY',
  );
  await assert.rejects(
    db.update(appActionBindings)
      .set({ operation_name: 'changed_operation' })
      .where(eq(appActionBindings.id, actionBinding.id)),
    (error: any) => error?.cause?.code === '55000'
      && error?.cause?.message === 'APP_FOUNDATION_APPEND_ONLY',
  );

  const routeApp = new Hono();
  routeApp.use('*', async (context, next) => {
    context.set('user', {
      id: USER_ID,
      org_id: ORG_ID,
      email: `phase5-connected-${TEST_GENERATION}@example.test`,
      name: 'Connected Apps owner',
      role: 'owner',
    });
    await next();
  });
  routeApp.route('/api/mcp-connections', mcpConnectionRoutes);
  const deleteResponse = await routeApp.request(
    `/api/mcp-connections/${connectionId}`,
    { method: 'DELETE' },
  );
  assert.equal(deleteResponse.status, 409);
  assert.equal((await deleteResponse.json() as { code: string }).code, 'CONNECTION_IN_USE');
  assert.equal((await db.select().from(mcpConnections)
    .where(eq(mcpConnections.id, connectionId))).length, 1);

  const unboundConnectionId = randomUUID();
  await db.insert(mcpConnections).values({
    id: unboundConnectionId,
    org_id: ORG_ID,
    name: 'Phase 5 unbound connector',
    slug: `phase5-unbound-${TEST_GENERATION}`,
    server_url: 'https://unbound.example.test/mcp',
    transport: 'streamable-http',
    auth_type: 'none',
    is_active: true,
    created_by: USER_ID,
  });
  const unboundDeleteResponse = await routeApp.request(
    `/api/mcp-connections/${unboundConnectionId}`,
    { method: 'DELETE' },
  );
  assert.equal(unboundDeleteResponse.status, 200);
  assert.equal((await db.select().from(mcpConnections)
    .where(eq(mcpConnections.id, unboundConnectionId))).length, 0);
});

test('Protocol v2 review and automation lifecycle converge on one governed Run', async (t) => {
  const capacityMode = process.env.DEFT_PREVIEW_CAPACITY_PROOF === 'true';
  const orgId = capacityMode ? '00000000-0000-4000-8000-000000000001' : randomUUID();
  const userId = randomUUID();
  const providerRoot = resolve(import.meta.dirname, '..', '..', '..', 'examples', 'app-platform-sandbox-email-provider');
  const providerOutboxRoot = await mkdtemp(resolve(tmpdir(), 'deft-track-a-outbox-'));
  const providerOutbox = resolve(providerOutboxRoot, 'effects.jsonl');
  const providerEffectCheckpoint = resolve(providerOutboxRoot, 'after-effect.json');
  const providerEnvironment = {
    selfHosted: process.env.DEFT_SELF_HOSTED,
    unsafeStdio: process.env.DEFT_MCP_ENABLE_UNSAFE_STDIO,
    allowlist: process.env.MCP_STDIO_ALLOWED_COMMANDS,
  };
  t.after(async () => {
    if (providerEnvironment.selfHosted === undefined) delete process.env.DEFT_SELF_HOSTED;
    else process.env.DEFT_SELF_HOSTED = providerEnvironment.selfHosted;
    if (providerEnvironment.unsafeStdio === undefined) delete process.env.DEFT_MCP_ENABLE_UNSAFE_STDIO;
    else process.env.DEFT_MCP_ENABLE_UNSAFE_STDIO = providerEnvironment.unsafeStdio;
    if (providerEnvironment.allowlist === undefined) delete process.env.MCP_STDIO_ALLOWED_COMMANDS;
    else process.env.MCP_STDIO_ALLOWED_COMMANDS = providerEnvironment.allowlist;
    if (!process.env.DEFT_TRACK_A_BOOTSTRAP_STATE_FILE) {
      await rm(providerOutboxRoot, { recursive: true, force: true });
    }
  });
  process.env.DEFT_SELF_HOSTED = 'true';
  process.env.DEFT_MCP_ENABLE_UNSAFE_STDIO = 'true';
  process.env.MCP_STDIO_ALLOWED_COMMANDS = process.execPath;
  await db.insert(orgs).values({
    id: orgId,
    name: 'Protocol v2 lifecycle',
    slug: `track-a-v2-${randomUUID()}`,
  });
  await db.insert(users).values({
    id: userId,
    email: `track-a-v2-${randomUUID()}@example.test`,
    name: 'Protocol v2 owner',
  });
  await db.insert(orgMembers).values({
    id: randomUUID(),
    org_id: orgId,
    user_id: userId,
    role: 'owner',
    is_active: true,
  });
  const actor = humanModuleActor({ orgId, userId, role: 'owner' });

  const dependencyBuilt = await buildPhase5DependencyAppPackage();
  const dependencyStaged = await stageAppPackage(actor, dependencyBuilt.json);
  await activateAppInstallation(
    actor,
    dependencyStaged.id,
    dependencyStaged.package_digest,
  );

  const built = await buildTrackAAutomatedConnectedAppPackage();
  const staged = await stageAppPackage(actor, built.json);
  assert.equal(staged.state, 'staged');
  assert.equal(staged.manifest.compatibility.app_protocol, '2');
  assert.equal(staged.active_version_id, null);

  const [version] = await db.select().from(appVersions).where(and(
    eq(appVersions.org_id, orgId),
    eq(appVersions.id, staged.version_id),
  ));
  const [requested] = await db.select().from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, orgId),
    eq(appGrantSnapshots.id, version!.requested_grant_snapshot_id!),
  ));
  assert.ok(version);
  assert.ok(requested);
  assert.equal(version.protocol_version, '2');
  assert.equal(requested.classification.executable, false);
  assert.equal(requested.classification.provider_access, false);
  assert.deepEqual(
    (requested.canonical_snapshot as any).requirements.automation_requests,
    built.package.manifest.automation_requests,
  );
  assert.equal((await db.select({ value: count() }).from(appRuns).where(
    eq(appRuns.org_id, orgId),
  ))[0]?.value, 0);
  await assert.rejects(
    activateAppInstallation(actor, staged.id, staged.package_digest),
    (error: unknown) => error instanceof AppError && error.code === 'APP_REVIEW_REQUIRED',
  );

  const connectionId = randomUUID();
  await db.insert(mcpConnections).values({
    id: connectionId,
    org_id: orgId,
    name: 'Protocol v2 sandbox mail',
    slug: `track-a-v2-mail-${randomUUID()}`,
    server_url: null,
    transport: 'stdio',
    stdio_command: process.execPath,
    stdio_args: [resolve(providerRoot, 'server.mjs'), '--outbox-file', providerOutbox,
      ...(process.env.DEFT_TRACK_A_BOOTSTRAP_STATE_FILE
        ? ['--pause-after-effect-file', providerEffectCheckpoint] : [])],
    auth_type: 'none',
    is_active: true,
    created_by: userId,
  });
  const capability = new CapabilityService();
  const request = {
    app_version_id: version.id,
    expected_package_digest: version.package_digest,
    expected_requested_snapshot_digest: requested.snapshot_digest,
    expected_lifecycle_epoch: staged.lifecycle_epoch,
    expected_grant_epoch: staged.grant_epoch,
    connector_selections: [{
      connector_requirement_key: 'mail_provider',
      mcp_connection_id: connectionId,
    }],
  };
  const management = await getConnectedAppGrantManagement(actor, staged.id);
  assert.equal(management.review_target?.protocol_version, '2');
  assert.deepEqual(
    (management.review_target?.requested_authority as any)?.requirements.automation_requests,
    built.package.manifest.automation_requests,
  );
  const review = await prepareConnectedAppReview(actor, staged.id, request, capability);
  await activateConnectedAppInstallation(actor, staged.id, {
    ...request,
    expected_review_digest: review.review_digest,
    accept_host_policy: true,
  }, capability);

  const [active] = await db.select().from(appInstallations).where(and(
    eq(appInstallations.org_id, orgId),
    eq(appInstallations.id, staged.id),
  ));
  const [effective] = await db.select().from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, orgId),
    eq(appGrantSnapshots.id, active!.active_grant_snapshot_id!),
  ));
  assert.equal(active?.state, 'active');
  assert.equal(active?.active_version_id, version.id);
  assert.equal((effective?.canonical_snapshot as any).app.protocol_version, '2');
  assert.equal((await db.select({ value: count() }).from(appRuns).where(
    eq(appRuns.org_id, orgId),
  ))[0]?.value, 0);

  const [campaignBinding] = await db.select({ binding: appModuleBindings, version: moduleVersions })
    .from(appModuleBindings)
    .innerJoin(moduleVersions, and(
      eq(moduleVersions.org_id, appModuleBindings.org_id),
      eq(moduleVersions.installation_id, appModuleBindings.module_installation_id),
      eq(moduleVersions.id, appModuleBindings.module_version_id),
    ))
    .where(and(
      eq(appModuleBindings.org_id, orgId),
      eq(appModuleBindings.app_installation_id, staged.id),
      eq(appModuleBindings.app_version_id, version.id),
    ));
  const [contactBinding] = await db.select({ binding: appModuleBindings, version: moduleVersions })
    .from(appModuleBindings)
    .innerJoin(moduleVersions, and(
      eq(moduleVersions.org_id, appModuleBindings.org_id),
      eq(moduleVersions.installation_id, appModuleBindings.module_installation_id),
      eq(moduleVersions.id, appModuleBindings.module_version_id),
    ))
    .where(and(
      eq(appModuleBindings.org_id, orgId),
      eq(appModuleBindings.app_installation_id, dependencyStaged.id),
    ));
  assert.ok(campaignBinding);
  assert.ok(contactBinding);
  const contact = await createModuleRecord(actor, {
    module_id: 'org.deft.reference.resource-contacts',
    collection_key: 'contacts',
    data: { name: 'Automation contact', email: 'automation@example.test' },
    relations: {},
    expected_manifest_digest: contactBinding.version.manifest_digest,
    idempotency_key: `track-a-contact-${randomUUID()}`,
  });
  const campaign = await createModuleRecord(actor, {
    module_id: 'org.deft.reference.resource-campaigns',
    collection_key: 'campaigns',
    data: {
      name: 'Automation campaign',
      subject: 'Track A proof',
      body: 'One bounded daily action.',
      status: 'ready',
    },
    relations: {},
    expected_manifest_digest: campaignBinding.version.manifest_digest,
    idempotency_key: `track-a-campaign-${randomUUID()}`,
  });
  assert.ok(contact.record);
  assert.ok(campaign.record);
  const placementRef = moduleRef(
    campaignBinding.binding.module_installation_id,
    'campaigns',
    campaign.record.id,
  );
  const selectedRef = moduleRef(
    contactBinding.binding.module_installation_id,
    'contacts',
    contact.record.id,
  );
  const relation = await replaceResourceRelation(actor, {
    schema_version: RESOURCE_CONTRACT_VERSIONS.relation,
    source: placementRef,
    relation_key: 'contacts',
    refs: [selectedRef],
    expected_revision: 0,
    idempotency_key: `track-a-relation-${randomUUID()}`,
  });
  const [actionBinding] = await db.select().from(appActionBindings).where(and(
    eq(appActionBindings.org_id, orgId),
    eq(appActionBindings.app_installation_id, staged.id),
    eq(appActionBindings.app_version_id, version.id),
    eq(appActionBindings.action_key, 'send_campaign_email'),
  ));
  assert.ok(actionBinding);
  const approvedAt = new Date();
  const scheduleBase = Math.floor(approvedAt.getTime() / 60_000) * 60_000;
  const createDefinition = async (
    minuteOffset: number,
    maxOrgRunsPerUtcDay = 100,
    createdAt = approvedAt,
    validitySeconds = 24 * 60 * 60,
  ) => {
    const scheduledAt = new Date(scheduleBase + minuteOffset * 60_000);
    const input = {
      app_installation_id: staged.id,
      app_version_id: version.id,
      action_binding_id: actionBinding.id,
      automation_request_key: 'daily_campaign_send',
      placement: {
        resource_ref: placementRef,
        revision: String(campaign.record.revision),
        content_digest: digestAppGrantValue(campaign.record.data),
      },
      selected: {
        resource_ref: selectedRef,
        revision: String(contact.record.revision),
        content_digest: digestAppGrantValue(contact.record.data),
      },
      local_time: scheduledAt.toISOString().slice(11, 16),
      timezone: 'UTC',
      validity_seconds: validitySeconds,
      max_org_runs_per_utc_day: maxOrgRunsPerUtcDay,
      max_pending_org_fires: 25,
    } as const;
    const review = await prepareAppAutomationDefinitionReview(actor, input);
    const definition = await createReviewedAppAutomationDefinition(actor, {
      ...input,
      expected_review_digest: review.review_digest,
      accept_code_owned_policy: true,
    }, { now: () => createdAt });
    return { definition, scheduledAt };
  };
  const persistFire = ({ definition, scheduledAt }: Awaited<ReturnType<typeof createDefinition>>) => (
    persistAppAutomationFire({
      organization_id: orgId,
      definition_id: definition.id,
      expected_epoch: definition.definition_epoch,
      logical_local_date: scheduledAt.toISOString().slice(0, 10),
      resolution: { kind: 'resolved' as const, resolved_at_utc: scheduledAt },
    }, { now: () => new Date(scheduledAt.getTime() + 60_000) })
  );

  const primary = process.env.DEFT_TRACK_A_BOOTSTRAP_STATE_FILE
    ? await createDefinition(1, 100, approvedAt, 3 * 24 * 60 * 60)
    : await createDefinition(1);
  const definition = primary.definition;
  assert.equal(definition.state, 'active');
  assert.equal(definition.interface_identity, actionBinding.interface_identity);
  assert.equal(definition.selected_relation_revision, relation.revision);
  assert.equal(definition.approver_authorization_version, 1);
  assert.equal((definition.authorization_vector as any).organization_id, orgId);
  assert.equal((definition.authorization_vector as any).approver.user_id, userId);
  assert.equal((definition.authorization_vector as any).relation.revision, relation.revision);
  if (process.env.DEFT_TRACK_A_BOOTSTRAP_STATE_FILE) {
    await writeFile(process.env.DEFT_TRACK_A_BOOTSTRAP_STATE_FILE, JSON.stringify({
      org_id: orgId, owner_user_id: userId,
      app_installation_id: staged.id, definition_id: definition.id,
      connection_id: connectionId,
      definition_epoch: definition.definition_epoch,
      scheduled_at: primary.scheduledAt.toISOString(),
      provider_outbox: providerOutbox,
      provider_effect_checkpoint: providerEffectCheckpoint,
    }), { flag: 'wx' });
    await (await import('@deft/mcp')).mcpClientManager.disconnect(connectionId);
    return;
  }

  const newerDefinitions = await Promise.all(Array.from({ length: 100 }, async (_value, index) => {
    const createdAt = new Date(approvedAt.getTime() + index + 1);
    const created = await createDefinition(10 + index, 100, createdAt);
    return pauseAppAutomationDefinition(actor, {
      definition_id: created.definition.id,
      expected_epoch: created.definition.definition_epoch,
    });
  }));
  assert.equal(newerDefinitions.length, 100);
  const managedIds: string[] = [];
  let managementCursor: string | undefined;
  do {
    const management = await listManagedAppAutomations(actor, staged.id, {
      cursor: managementCursor,
      limit: 50,
    }, new Date(approvedAt.getTime() + 1));
    managedIds.push(...management.definitions.map((item) => item.id));
    managementCursor = management.next_cursor ?? undefined;
  } while (managementCursor);
  assert.ok(managedIds.includes(definition.id), 'older active automation stays discoverable after 100 newer paused definitions');
  assert.equal(new Set(managedIds).size, managedIds.length, 'management cursor pages do not duplicate definitions');

  if (capacityMode) {
    await t.test('A05 capacity mode pages 402 definitions across two organizations within frozen bounds', async (capacity) => {
    capacity.after(async () => (await import('@deft/mcp')).mcpClientManager.disconnect(connectionId));
    const currentDue = await Promise.all(Array.from({ length: 23 }, (_value, index) => (
      createDefinition(1, 100, new Date(approvedAt.getTime() + index + 1))
    )));
    const historical = await createDefinition(
      1,
      100,
      new Date(approvedAt.getTime() - 29 * 24 * 60 * 60 * 1_000),
      30 * 24 * 60 * 60,
    );
    const future = await Promise.all(Array.from({ length: 76 }, (_value, index) => (
      createDefinition(600, 100, new Date(approvedAt.getTime() + 100 + index))
    )));
    assert.equal(1 + currentDue.length + 1 + future.length, 101);

    const orgB = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const userB = randomUUID();
    await db.insert(orgs).values({ id: orgB, name: 'Capacity org B', slug: `capacity-b-${randomUUID()}` });
    await db.insert(users).values({ id: userB, email: `capacity-b-${randomUUID()}@example.test`, name: 'Capacity B owner' });
    await db.insert(orgMembers).values({
      id: randomUUID(), org_id: orgB, user_id: userB, role: 'owner', is_active: true,
    });
    const actorB = humanModuleActor({ orgId: orgB, userId: userB, role: 'owner' });
    const dependencyB = await stageAppPackage(actorB, dependencyBuilt.json);
    await activateAppInstallation(actorB, dependencyB.id, dependencyB.package_digest);
    const stagedB = await stageAppPackage(actorB, built.json);
    const [versionB] = await db.select().from(appVersions).where(and(
      eq(appVersions.org_id, orgB), eq(appVersions.id, stagedB.version_id),
    ));
    const [requestedB] = await db.select().from(appGrantSnapshots).where(and(
      eq(appGrantSnapshots.org_id, orgB), eq(appGrantSnapshots.id, versionB!.requested_grant_snapshot_id!),
    ));
    const connectionB = randomUUID();
    capacity.after(async () => (await import('@deft/mcp')).mcpClientManager.disconnect(connectionB));
    await db.insert(mcpConnections).values({
      id: connectionB,
      org_id: orgB,
      name: 'Capacity B sandbox mail',
      slug: `capacity-b-mail-${randomUUID()}`,
      server_url: null,
      transport: 'stdio',
      stdio_command: process.execPath,
      stdio_args: [resolve(providerRoot, 'server.mjs'), '--outbox-file', providerOutbox],
      auth_type: 'none',
      is_active: true,
      created_by: userB,
    });
    const requestB = {
      app_version_id: versionB!.id,
      expected_package_digest: versionB!.package_digest,
      expected_requested_snapshot_digest: requestedB!.snapshot_digest,
      expected_lifecycle_epoch: stagedB.lifecycle_epoch,
      expected_grant_epoch: stagedB.grant_epoch,
      connector_selections: [{ connector_requirement_key: 'mail_provider', mcp_connection_id: connectionB }],
    };
    const reviewB = await prepareConnectedAppReview(actorB, stagedB.id, requestB, capability);
    await activateConnectedAppInstallation(actorB, stagedB.id, {
      ...requestB, expected_review_digest: reviewB.review_digest, accept_host_policy: true,
    }, capability);
    const [campaignBindingB] = await db.select({ binding: appModuleBindings, version: moduleVersions })
      .from(appModuleBindings).innerJoin(moduleVersions, and(
        eq(moduleVersions.org_id, appModuleBindings.org_id),
        eq(moduleVersions.installation_id, appModuleBindings.module_installation_id),
        eq(moduleVersions.id, appModuleBindings.module_version_id),
      )).where(and(
        eq(appModuleBindings.org_id, orgB),
        eq(appModuleBindings.app_installation_id, stagedB.id),
        eq(appModuleBindings.app_version_id, versionB!.id),
      ));
    const [contactBindingB] = await db.select({ binding: appModuleBindings, version: moduleVersions })
      .from(appModuleBindings).innerJoin(moduleVersions, and(
        eq(moduleVersions.org_id, appModuleBindings.org_id),
        eq(moduleVersions.installation_id, appModuleBindings.module_installation_id),
        eq(moduleVersions.id, appModuleBindings.module_version_id),
      )).where(and(
        eq(appModuleBindings.org_id, orgB), eq(appModuleBindings.app_installation_id, dependencyB.id),
      ));
    const contactB = await createModuleRecord(actorB, {
      module_id: 'org.deft.reference.resource-contacts', collection_key: 'contacts',
      data: { name: 'Capacity contact', email: 'capacity@example.test' }, relations: {},
      expected_manifest_digest: contactBindingB!.version.manifest_digest,
      idempotency_key: `capacity-contact-${randomUUID()}`,
    });
    const campaignB = await createModuleRecord(actorB, {
      module_id: 'org.deft.reference.resource-campaigns', collection_key: 'campaigns',
      data: { name: 'Capacity campaign', subject: 'Capacity', body: 'Bounded.', status: 'ready' }, relations: {},
      expected_manifest_digest: campaignBindingB!.version.manifest_digest,
      idempotency_key: `capacity-campaign-${randomUUID()}`,
    });
    const placementB = moduleRef(campaignBindingB!.binding.module_installation_id, 'campaigns', campaignB.record!.id);
    const selectedB = moduleRef(contactBindingB!.binding.module_installation_id, 'contacts', contactB.record!.id);
    const relationB = await replaceResourceRelation(actorB, {
      schema_version: RESOURCE_CONTRACT_VERSIONS.relation, source: placementB, relation_key: 'contacts',
      refs: [selectedB], expected_revision: 0, idempotency_key: `capacity-relation-${randomUUID()}`,
    });
    const [actionB] = await db.select().from(appActionBindings).where(and(
      eq(appActionBindings.org_id, orgB), eq(appActionBindings.app_installation_id, stagedB.id),
      eq(appActionBindings.app_version_id, versionB!.id), eq(appActionBindings.action_key, 'send_campaign_email'),
    ));
    const createDefinitionB = async (minuteOffset: number, createdAt = approvedAt, validitySeconds = 86_400) => {
      const scheduledAt = new Date(scheduleBase + minuteOffset * 60_000);
      const input = {
        app_installation_id: stagedB.id, app_version_id: versionB!.id, action_binding_id: actionB!.id,
        automation_request_key: 'daily_campaign_send',
        placement: { resource_ref: placementB, revision: String(campaignB.record!.revision), content_digest: digestAppGrantValue(campaignB.record!.data) },
        selected: { resource_ref: selectedB, revision: String(contactB.record!.revision), content_digest: digestAppGrantValue(contactB.record!.data) },
        local_time: scheduledAt.toISOString().slice(11, 16), timezone: 'UTC', validity_seconds: validitySeconds,
        max_org_runs_per_utc_day: 100, max_pending_org_fires: 25,
      } as const;
      const reviewed = await prepareAppAutomationDefinitionReview(actorB, input);
      return createReviewedAppAutomationDefinition(actorB, {
        ...input, expected_review_digest: reviewed.review_digest, accept_code_owned_policy: true,
      }, { now: () => createdAt });
    };
    const activeB = await Promise.all([
      ...Array.from({ length: 24 }, (_value, index) => createDefinitionB(1, new Date(approvedAt.getTime() + index + 1))),
      createDefinitionB(1, new Date(approvedAt.getTime() - 29 * 86_400_000), 30 * 86_400),
      ...Array.from({ length: 76 }, (_value, index) => createDefinitionB(600, new Date(approvedAt.getTime() + 100 + index))),
    ]);
    const pausedB = await Promise.all(Array.from({ length: 100 }, async (_value, index) => {
      const item = await createDefinitionB(10 + index, new Date(approvedAt.getTime() + index + 1));
      return pauseAppAutomationDefinition(actorB, { definition_id: item.id, expected_epoch: item.definition_epoch });
    }));
    assert.equal(activeB.length, 101);
    assert.equal(pausedB.length, 100);

    const querySamples: number[] = [];
    let capacityCursor: string | undefined;
    let managedCount = 0;
    do {
      const started = performance.now();
      const page = await listManagedAppAutomations(actorB, stagedB.id, { cursor: capacityCursor, limit: 50 });
      querySamples.push(performance.now() - started);
      managedCount += page.definitions.length;
      capacityCursor = page.next_cursor ?? undefined;
    } while (capacityCursor);
    assert.equal(managedCount, 201);
    const managementP95 = [...querySamples].sort((a, b) => a - b)[
      Math.max(Math.ceil(querySamples.length * 0.95) - 1, 0)
    ]!;
    console.log('PREVIEW_MANAGEMENT_QUERY_RESULT', JSON.stringify({
      definitions: managedCount,
      pages: querySamples.length,
      p95_ms: managementP95,
    }));
    const scanStarted = performance.now();
    const scanAt = new Date(scheduleBase + 2 * 60_000);
    await ensureCronJob(QUEUE_NAMES.SCHEDULED_JOBS, 'app-automation-scan', APP_AUTOMATION_SCAN_CRON, {}, 0);
    let workerSlices = 0;
    for (; workerSlices < 8; workerSlices++) {
      const scanJob = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { jobName: 'app-automation-scan' });
      if (!scanJob) break;
      await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, scanJob, {
        resolveHandler: async () => async job => runAppAutomationScan(scanAt, job.signal,
          { id: job.id, lockToken: job.lockToken! }),
      });
    }
    assert.ok(workerSlices < 8, 'leased scanner completes the two-lane pass');
    const scanMs = performance.now() - scanStarted;
    const p95 = managementP95;
    assert.equal((await db.select({ value: count() }).from(appAutomationDefinitions).where(
      eq(appAutomationDefinitions.state, 'active'),
    ))[0]?.value, 202);
    assert.ok(p95 <= 250, `management query p95 ${p95}ms exceeds 250ms`);
    assert.ok(scanMs <= 45_000, `full scan ${scanMs}ms exceeds 45s`);
    let orgBJob: Awaited<ReturnType<typeof dequeueJob>> = null;
    for (let index = 0; index < 100; index += 1) {
      const candidate = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { lockedBy: 'capacity-proof' });
      if (!candidate) break;
      if (candidate.name === 'app-automation-fire' && candidate.data.organization_id === orgB) {
        orgBJob = candidate;
        break;
      }
      await completeJob(candidate.id, candidate.lockToken);
    }
    assert.ok(orgBJob, 'Org B due fire is durably enqueued');
    assert.ok(scanMs <= 15_000, `Org B fire persistence/enqueue ${scanMs}ms exceeds 15s`);
    console.log('PREVIEW_CAPACITY_RESULT', JSON.stringify({
      total: 402,
      active: 202,
      leased_worker_slices: workerSlices,
      management_query_p95_ms: p95,
      full_scan_ms: scanMs,
      org_b_persist_enqueue_ms_max: scanMs,
      org_b_fire_id: orgBJob.data.fire_id,
    }));
    });
    return;
  }

  const [fire, duplicateFire] = await Promise.all([
    persistFire(primary),
    persistFire(primary),
  ]);
  assert.equal(duplicateFire.id, fire.id);
  const claimAt = new Date(primary.scheduledAt.getTime() + 60_000);
  const leaseExpiresAt = new Date(primary.scheduledAt.getTime() + 10 * 60_000);
  await shutdownAppRunRuntime();
  const keyringFixture = await databaseCompleteAppRunTestKeyringFixture('loop5-lifecycle');
  const keys = keyringFixture.keys;
  const initialKeyringEnvironment = process.env.DEFT_APP_RUN_KEYRINGS;
  process.env.DEFT_APP_RUN_KEYRINGS = keyringFixture.environment;
  t.after(async () => {
    await shutdownAppRunRuntime();
    keys.destroy();
    if (initialKeyringEnvironment === undefined) delete process.env.DEFT_APP_RUN_KEYRINGS;
    else process.env.DEFT_APP_RUN_KEYRINGS = initialKeyringEnvironment;
  });
  const secrets = new AppRunSecretService(keys);
  const preparedInputs = new AppRunPreparedInputService(secrets);
  const repository = new PostgresAppRunRepository();
  const secretRepository = new AppRunSecretRepository(secrets);
  const liveAuthorization = new PostgresAppRunLiveAuthorization(() => true);
  const runService = new AppRunService(
    repository,
    secretRepository,
    secrets,
    keys,
    new PostgresAppRunAuthorizer(),
    () => claimAt,
    undefined,
    undefined,
    undefined,
    undefined,
    preparedInputs,
    liveAuthorization,
    () => true,
    () => true,
  );
  const automationActions = new AppActionService(
    capability,
    liveAuthorization,
    preparedInputs,
    { read: readModuleRecordScalarFields },
    {
      submitPreparedApp: (context, candidate) => runService.submitPreparedApp(context, candidate),
    },
    undefined,
    undefined,
    postgresAppAutomationVerificationReadPort,
    () => true,
  );
  const exactAutomation = {
    organization_id: orgId,
    definition_id: definition.id,
    fire_id: fire.id,
  };
  await automationActions.preflightApprovedAutomation(exactAutomation);
  const wrongEpochClaim = await db.transaction((tx) => claimAppAutomationFireWithExecutor(tx, {
    organization_id: orgId,
    definition_id: definition.id,
    fire_id: fire.id,
    expected_epoch: definition.definition_epoch + 1,
    claim_owner: 'track-a-test',
    claim_token: randomUUID(),
    claimed_at: claimAt,
    lease_expires_at: leaseExpiresAt,
  }));
  assert.equal(wrongEpochClaim, null);
  const claimTokens = [randomUUID(), randomUUID()] as const;
  const concurrentClaims = await Promise.all(claimTokens.map((claimToken, index) => (
    db.transaction((tx) => claimAppAutomationFireWithExecutor(tx, {
      organization_id: orgId,
      definition_id: definition.id,
      fire_id: fire.id,
      expected_epoch: definition.definition_epoch,
      claim_owner: `track-a-worker-${index + 1}`,
      claim_token: claimToken,
      claimed_at: claimAt,
      lease_expires_at: leaseExpiresAt,
    }))
  )));
  const claimed = concurrentClaims.find((value) => value !== null) ?? null;
  const firstClaimToken = claimed?.claim_token;
  assert.equal(concurrentClaims.filter((value) => value !== null).length, 1);
  assert.equal(claimed?.state, 'claimed');
  assert.equal(claimed?.attempt_count, 1);
  assert.ok(firstClaimToken);
  const runCountBefore = (await db.select({ value: count() }).from(appRuns).where(
    eq(appRuns.org_id, orgId),
  ))[0]?.value ?? 0;
  const createdRun = await automationActions.invokeApprovedAutomation({
    ...exactAutomation,
    claim_token: firstClaimToken,
  });
  assert.equal(createdRun.contract_version, APP_RUN_CONTRACT_VERSIONS.run);
  assert.equal(createdRun.origin_kind, 'app');
  assert.equal(createdRun.execution_actor_type, 'automation');
  assert.equal(createdRun.execution_actor_id, definition.id);
  assert.equal(createdRun.root_run_id, createdRun.id);
  assert.equal(createdRun.parent_run_id, null);
  assert.equal(createdRun.depth, 0);
  assert.equal(createdRun.risk_class, actionBinding.risk_class);
  assert.equal(createdRun.review_requirement, actionBinding.review_requirement);
  assert.equal(createdRun.review_scope, 'approved_automation_definition');
  assert.equal(createdRun.retry_class, actionBinding.retry_class);
  assert.equal(createdRun.execution_release_kind, 'approved_automation_definition');
  const [persistedRun] = await db.select().from(appRuns).where(and(
    eq(appRuns.org_id, orgId),
    eq(appRuns.id, createdRun.id),
  ));
  assert.equal(persistedRun?.origin_app_binding_key, actionBinding.action_key);
  assert.equal(persistedRun?.origin_app_grant_snapshot_id, effective?.id);
  assert.equal(persistedRun?.origin_app_automation_definition_id, definition.id);
  assert.equal(persistedRun?.origin_app_automation_fire_id, fire.id);
  const runCreatedVerification = await postgresAppAutomationVerificationReadPort.load(
    exactAutomation,
  );
  assert.equal(runCreatedVerification?.fire.state, 'run_created');
  assert.equal(runCreatedVerification?.fire.app_run_id, createdRun.id);
  const replayedRun = await automationActions.invokeApprovedAutomation({
    ...exactAutomation,
    claim_token: firstClaimToken,
  });
  assert.equal(replayedRun.id, createdRun.id);
  assert.equal((await db.select({ value: count() }).from(appRuns).where(
    eq(appRuns.org_id, orgId),
  ))[0]?.value, runCountBefore + 1);

  // Production path: actual discovery/review above pins this stdio provider;
  // the scanner owns the fire ledger, the durable queues own delivery, and
  // the generic App Run handler owns the only provider call.
  const scannerCase = await createDefinition(10);
  const scannerNow = new Date(scannerCase.scheduledAt.getTime() + 60_000);
  await runAppAutomationScan(scannerNow);
  await runAppAutomationScan(scannerNow);
  const fireJob = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, {
    lockedBy: 'track-a-due-flow',
    orgId,
    jobName: 'app-automation-fire',
    dataMatch: { key: 'definition_id', value: scannerCase.definition.id },
  });
  assert.ok(fireJob);
  assert.equal(fireJob.name, 'app-automation-fire');
  assert.equal(fireJob.data.definition_id, scannerCase.definition.id);
  await runAppAutomationFire({
    id: fireJob.id,
    name: fireJob.name,
    data: fireJob.data,
    attempts: fireJob.attempts,
    leaseExpiresAt: fireJob.lockExpiresAt,
  }, scannerNow);
  await runAppAutomationFire({
    id: `${fireJob.id}:duplicate`,
    name: fireJob.name,
    data: fireJob.data,
    attempts: fireJob.attempts + 1,
    leaseExpiresAt: fireJob.lockExpiresAt,
  }, scannerNow);
  const scannedFire = await postgresAppAutomationVerificationReadPort.load({
    organization_id: orgId,
    definition_id: scannerCase.definition.id,
    fire_id: String(fireJob.data.fire_id),
  });
  assert.equal(scannedFire?.fire.state, 'run_created');
  assert.ok(scannedFire?.fire.app_run_id);
  let attemptJob = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, {
    lockedBy: 'track-a-due-attempt',
    orgId,
    jobName: 'app-run-attempt',
    dataMatch: { key: 'runId', value: scannedFire!.fire.app_run_id! },
  });
  if (!attemptJob) {
    const runtime = await getAppRunRuntime();
    const preparedAttempt = await runtime.attemptRunner.prepareAttempt(orgId, scannedFire!.fire.app_run_id!);
    assert.ok(preparedAttempt, 'production runtime can schedule the released automation Run');
    attemptJob = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, {
      lockedBy: 'track-a-due-attempt-rearm',
      orgId,
      jobName: 'app-run-attempt',
      dataMatch: { key: 'runId', value: scannedFire!.fire.app_run_id! },
    });
  }
  assert.ok(attemptJob);
  assert.equal(attemptJob.name, 'app-run-attempt');
  await handleAppRunAttempt({
    id: attemptJob.id,
    name: attemptJob.name,
    data: attemptJob.data,
    attempts: attemptJob.attempts,
    leaseExpiresAt: attemptJob.lockExpiresAt,
  });
  await handleAppRunAttempt({
    id: `${attemptJob.id}:duplicate`,
    name: attemptJob.name,
    data: attemptJob.data,
    attempts: attemptJob.attempts + 1,
    leaseExpiresAt: attemptJob.lockExpiresAt,
  });
  const effects = (await readFile(providerOutbox, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(effects.length, 1, 'duplicate scanner and worker delivery creates one durable provider effect');
  assert.equal((await db.select({ value: count() }).from(appRunReceipts).where(and(
    eq(appRunReceipts.org_id, orgId),
    eq(appRunReceipts.run_id, scannedFire!.fire.app_run_id!),
  )))[0]?.value, 1, 'generic worker writes the durable receipt');

  const revokedCase = await createDefinition(11);
  const revokedNow = new Date(revokedCase.scheduledAt.getTime() + 60_000);
  await runAppAutomationScan(revokedNow);
  const revokedFireJob = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, {
    lockedBy: 'track-a-revoked-fire',
    orgId,
    jobName: 'app-automation-fire',
    dataMatch: { key: 'definition_id', value: revokedCase.definition.id },
  });
  assert.ok(revokedFireJob);
  await runAppAutomationFire({
    id: revokedFireJob.id,
    name: revokedFireJob.name,
    data: revokedFireJob.data,
    attempts: revokedFireJob.attempts,
    leaseExpiresAt: revokedFireJob.lockExpiresAt,
  }, revokedNow);
  const revokedFire = await postgresAppAutomationVerificationReadPort.load({
    organization_id: orgId,
    definition_id: revokedCase.definition.id,
    fire_id: String(revokedFireJob.data.fire_id),
  });
  assert.ok(revokedFire?.fire.app_run_id);
  const revokedAttemptJob = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, {
    lockedBy: 'track-a-revoked-attempt',
    orgId,
    jobName: 'app-run-attempt',
    dataMatch: { key: 'runId', value: revokedFire!.fire.app_run_id! },
  });
  assert.ok(revokedAttemptJob);
  await revokeAppAutomationDefinition(actor, {
    definition_id: revokedCase.definition.id,
    expected_epoch: revokedCase.definition.definition_epoch,
  });
  await handleAppRunAttempt({
    id: revokedAttemptJob.id,
    name: revokedAttemptJob.name,
    data: revokedAttemptJob.data,
    attempts: revokedAttemptJob.attempts,
    leaseExpiresAt: revokedAttemptJob.lockExpiresAt,
  });
  assert.equal((await readFile(providerOutbox, 'utf8')).trim().split('\n').length, 1,
    'revocation before delivery creates no provider effect');
  assert.equal((await db.select({ value: count() }).from(appRunReceipts).where(and(
    eq(appRunReceipts.org_id, orgId),
    eq(appRunReceipts.run_id, revokedFire!.fire.app_run_id!),
  )))[0]?.value, 0, 'revocation before delivery writes no receipt');

  const budgetLimited = await createDefinition(1, 1);
  const budgetFire = await persistFire(budgetLimited);
  assert.equal(await db.transaction((tx) => claimAppAutomationFireWithExecutor(tx, {
    organization_id: orgId,
    definition_id: budgetLimited.definition.id,
    fire_id: budgetFire.id,
    expected_epoch: budgetLimited.definition.definition_epoch,
    claim_owner: 'track-a-budget-worker',
    claim_token: randomUUID(),
    claimed_at: new Date(budgetLimited.scheduledAt.getTime() + 60_000),
    lease_expires_at: new Date(budgetLimited.scheduledAt.getTime() + 10 * 60_000),
  })), null);

  const retryCase = await createDefinition(3);
  const retryFire = await persistFire(retryCase);
  const retryClaimAt = new Date(retryCase.scheduledAt.getTime() + 60_000);
  const retryDefinition = retryCase.definition;
  const retryFirstClaimToken = randomUUID();
  const retryClaimed = await db.transaction((tx) => claimAppAutomationFireWithExecutor(tx, {
    organization_id: orgId,
    definition_id: retryDefinition.id,
    fire_id: retryFire.id,
    expected_epoch: retryDefinition.definition_epoch,
    claim_owner: 'track-a-recovery-worker',
    claim_token: retryFirstClaimToken,
    claimed_at: retryClaimAt,
    lease_expires_at: new Date(retryClaimAt.getTime() + 60_000),
  }));
  assert.equal(retryClaimed?.state, 'claimed');
  assert.equal(await db.transaction((tx) => recoverExpiredAppAutomationFireClaimWithExecutor(tx, {
    organization_id: orgId,
    definition_id: retryDefinition.id,
    fire_id: retryFire.id,
    expected_epoch: retryDefinition.definition_epoch,
    expected_claim_token: 'wrong-token',
    recovered_at: new Date(retryClaimAt.getTime() + 61_000),
  })), null);
  const recovered = await db.transaction((tx) => recoverExpiredAppAutomationFireClaimWithExecutor(tx, {
    organization_id: orgId,
    definition_id: retryDefinition.id,
    fire_id: retryFire.id,
    expected_epoch: retryDefinition.definition_epoch,
    expected_claim_token: retryFirstClaimToken,
    recovered_at: new Date(retryClaimAt.getTime() + 61_000),
  }));
  assert.equal(recovered?.state, 'pending');
  const secondClaimToken = randomUUID();
  const secondClaim = await db.transaction((tx) => claimAppAutomationFireWithExecutor(tx, {
    organization_id: orgId,
    definition_id: retryDefinition.id,
    fire_id: retryFire.id,
    expected_epoch: retryDefinition.definition_epoch,
    claim_owner: 'track-a-test-retry',
    claim_token: secondClaimToken,
    claimed_at: new Date(retryClaimAt.getTime() + 62_000),
    lease_expires_at: new Date(retryClaimAt.getTime() + 122_000),
  }));
  assert.equal(secondClaim?.attempt_count, 2);
  const released = await db.transaction((tx) => settleFailedAppAutomationFireClaimWithExecutor(tx, {
    organization_id: orgId,
    definition_id: retryDefinition.id,
    fire_id: retryFire.id,
    expected_epoch: retryDefinition.definition_epoch,
    expected_claim_token: secondClaimToken,
    failed_at: new Date(retryClaimAt.getTime() + 63_000),
  }));
  assert.equal(released?.state, 'pending');
  const thirdClaimToken = randomUUID();
  const thirdClaim = await db.transaction((tx) => claimAppAutomationFireWithExecutor(tx, {
    organization_id: orgId,
    definition_id: retryDefinition.id,
    fire_id: retryFire.id,
    expected_epoch: retryDefinition.definition_epoch,
    claim_owner: 'track-a-test-final-retry',
    claim_token: thirdClaimToken,
    claimed_at: new Date(retryClaimAt.getTime() + 64_000),
    lease_expires_at: new Date(retryClaimAt.getTime() + 124_000),
  }));
  assert.equal(thirdClaim?.attempt_count, 3);
  const deadLettered = await db.transaction((tx) => (
    recoverExpiredAppAutomationFireClaimWithExecutor(tx, {
      organization_id: orgId,
      definition_id: retryDefinition.id,
      fire_id: retryFire.id,
      expected_epoch: retryDefinition.definition_epoch,
      expected_claim_token: thirdClaimToken,
      recovered_at: new Date(retryClaimAt.getTime() + 125_000),
    })
  ));
  assert.equal(deadLettered?.state, 'dead_letter');
  assert.equal(deadLettered?.terminal_reason, 'attempts_exhausted');
  const verification = await postgresAppAutomationVerificationReadPort.load({
    organization_id: orgId,
    definition_id: retryDefinition.id,
    fire_id: retryFire.id,
  });
  assert.equal(verification?.approver.role, 'owner');
  assert.equal(verification?.approver.authorization_version, 1);
  assert.equal(verification?.definition.definition_digest, retryDefinition.definition_digest);
  assert.equal(verification?.fire.fire_identity, retryFire.fire_identity);
  assert.equal(await postgresAppAutomationVerificationReadPort.load({
    organization_id: OTHER_ORG_ID,
    definition_id: retryDefinition.id,
    fire_id: retryFire.id,
  }), null);

  const paused = await pauseAppAutomationDefinition(actor, {
    definition_id: retryDefinition.id,
    expected_epoch: retryDefinition.definition_epoch,
  });
  const resumed = await resumeAppAutomationDefinition(actor, {
    definition_id: retryDefinition.id,
    expected_epoch: paused.definition_epoch,
  });
  const revokedDefinition = await revokeAppAutomationDefinition(actor, {
    definition_id: retryDefinition.id,
    expected_epoch: resumed.definition_epoch,
  });
  assert.equal(revokedDefinition.state, 'revoked');
  assert.equal(revokedDefinition.definition_epoch, retryDefinition.definition_epoch + 3);

  const pauseRace = await createDefinition(4);
  const pauseRaceFire = await persistFire(pauseRace);
  const pauseRaceExact = {
    organization_id: orgId,
    definition_id: pauseRace.definition.id,
    fire_id: pauseRaceFire.id,
  };
  await automationActions.preflightApprovedAutomation(pauseRaceExact);
  const pauseRaceToken = randomUUID();
  const pauseRaceClaim = await db.transaction((tx) => claimAppAutomationFireWithExecutor(tx, {
    ...pauseRaceExact,
    expected_epoch: pauseRace.definition.definition_epoch,
    claim_owner: 'track-a-pause-race-worker',
    claim_token: pauseRaceToken,
    claimed_at: new Date(pauseRace.scheduledAt.getTime() + 60_000),
    lease_expires_at: new Date(pauseRace.scheduledAt.getTime() + 10 * 60_000),
  }));
  assert.equal(pauseRaceClaim?.state, 'claimed');
  await pauseAppAutomationDefinition(actor, {
    definition_id: pauseRace.definition.id,
    expected_epoch: pauseRace.definition.definition_epoch,
  });
  await assert.rejects(
    automationActions.invokeApprovedAutomation({
      ...pauseRaceExact,
      claim_token: pauseRaceToken,
    }),
    (error: unknown) => error instanceof AppError && error.code === 'APP_STALE',
  );
  const pauseRaceTerminal = await db.transaction((tx) => (
    terminalizeAppAutomationFireDefinitionIneligibleWithExecutor(tx, {
      ...pauseRaceExact,
      expected_epoch: pauseRace.definition.definition_epoch,
      expected_state: 'claimed',
      expected_claim_token: pauseRaceToken,
      terminal_at: new Date(),
    })
  ));
  assert.equal(pauseRaceTerminal?.state, 'skipped');
  assert.equal(pauseRaceTerminal?.terminal_reason, 'definition_ineligible');

  const appKillRace = await createDefinition(5);
  const appKillFire = await persistFire(appKillRace);
  const appKillExact = {
    organization_id: orgId,
    definition_id: appKillRace.definition.id,
    fire_id: appKillFire.id,
  };
  await automationActions.preflightApprovedAutomation(appKillExact);
  const appKillToken = randomUUID();
  const appKillClaim = await db.transaction((tx) => claimAppAutomationFireWithExecutor(tx, {
    ...appKillExact,
    expected_epoch: appKillRace.definition.definition_epoch,
    claim_owner: 'track-a-app-kill-worker',
    claim_token: appKillToken,
    claimed_at: new Date(appKillRace.scheduledAt.getTime() + 60_000),
    lease_expires_at: new Date(appKillRace.scheduledAt.getTime() + 10 * 60_000),
  }));
  assert.equal(appKillClaim?.state, 'claimed');

  const disabled = await disableAppInstallation(actor, staged.id, active!.lifecycle_epoch);
  assert.equal(disabled.state, 'disabled');
  await assert.rejects(
    automationActions.invokeApprovedAutomation({
      ...appKillExact,
      claim_token: appKillToken,
    }),
    (error: unknown) => error instanceof AppError
      && (error.code === 'APP_ACTION_UNAVAILABLE' || error.code === 'APP_DISABLED' || error.code === 'APP_STALE'),
  );
  const appKillTerminal = await db.transaction((tx) => (
    terminalizeAppAutomationFireDefinitionIneligibleWithExecutor(tx, {
      ...appKillExact,
      expected_epoch: appKillRace.definition.definition_epoch,
      expected_state: 'claimed',
      expected_claim_token: appKillToken,
      terminal_at: new Date(),
    })
  ));
  assert.equal(appKillTerminal?.state, 'skipped');
  await assert.rejects(
    enableAppInstallation(actor, staged.id, disabled.lifecycle_epoch),
    (error: unknown) => error instanceof AppError && error.code === 'APP_REVIEW_REQUIRED',
  );
});

test('explicit connected review activates atomically, rejects stale CAS, and re-reviews after revocation', async () => {
  const actor = humanModuleActor({ orgId: OTHER_ORG_ID, userId: OTHER_USER_ID, role: 'owner' });
  const dependencyBuilt = await buildPhase5DependencyAppPackage();
  const dependencyStaged = await stageAppPackage(actor, dependencyBuilt.json);
  const dependency = await activateAppInstallation(
    actor,
    dependencyStaged.id,
    dependencyStaged.package_digest,
  );

  const connectedBuilt = await buildPhase5ConnectedAppPackage();
  const staged = await stageAppPackage(actor, connectedBuilt.json);
  const [version] = await db.select().from(appVersions).where(and(
    eq(appVersions.org_id, OTHER_ORG_ID),
    eq(appVersions.id, staged.version_id),
  ));
  const [requested] = await db.select().from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, OTHER_ORG_ID),
    eq(appGrantSnapshots.id, version!.requested_grant_snapshot_id!),
  ));
  assert.ok(version);
  assert.ok(requested);

  const connectionId = randomUUID();
  await db.insert(mcpConnections).values({
    id: connectionId,
    org_id: OTHER_ORG_ID,
    name: 'Reviewed sandbox mail',
    slug: `phase5-reviewed-${TEST_GENERATION}`,
    server_url: 'https://reviewed-sandbox.example.test/mcp',
    transport: 'streamable-http',
    auth_type: 'none',
    is_active: true,
    created_by: OTHER_USER_ID,
  });
  const reviewProvider = await sandboxReviewCapability(OTHER_ORG_ID, connectionId);
  const { snapshot, capability } = reviewProvider;
  const [beforeOverride] = await db.select().from(mcpConnections).where(eq(mcpConnections.id, connectionId));
  await assert.rejects(
    db.insert(mcpToolOverrides).values({
      id: randomUUID(),
      org_id: ORG_ID,
      mcp_connection_id: connectionId,
      tool_name: 'send_email',
      is_disabled: false,
    }),
    (error: any) => error?.cause?.code === '23503'
      && error?.cause?.constraint === 'mcp_tool_overrides_org_connection_fk',
  );
  const overrideId = randomUUID();
  await db.insert(mcpToolOverrides).values({
    id: overrideId,
    org_id: OTHER_ORG_ID,
    mcp_connection_id: connectionId,
    tool_name: 'send_email',
    is_disabled: false,
  });
  await db.delete(mcpToolOverrides).where(eq(mcpToolOverrides.id, overrideId));
  const [afterOverride] = await db.select().from(mcpConnections).where(eq(mcpConnections.id, connectionId));
  assert.equal(
    afterOverride?.app_run_authorization_version,
    beforeOverride!.app_run_authorization_version + 2,
  );
  const baseRequest = {
    app_version_id: version.id,
    expected_package_digest: version.package_digest,
    expected_requested_snapshot_digest: requested.snapshot_digest,
    expected_lifecycle_epoch: staged.lifecycle_epoch,
    expected_grant_epoch: staged.grant_epoch,
    connector_selections: [{
      connector_requirement_key: 'mail_provider',
      mcp_connection_id: connectionId,
    }],
  };
  const legacyDisabledOverrideId = randomUUID();
  await db.insert(mcpToolOverrides).values({
    id: legacyDisabledOverrideId,
    org_id: OTHER_ORG_ID,
    mcp_connection_id: connectionId,
    tool_name: 'mcp__legacy_mail__send_email',
    is_disabled: true,
  });
  await assert.rejects(
    prepareConnectedAppReview(actor, staged.id, baseRequest, capability),
    (error: unknown) => error instanceof AppError && error.code === 'APP_PROVIDER_UNAVAILABLE',
  );
  const legacyDisabledManagement = await getConnectedAppGrantManagement(actor, staged.id);
  const legacyCandidate = legacyDisabledManagement.review_target?.connector_requirements[0]?.candidates
    .find((candidate) => candidate.id === connectionId);
  assert.equal(legacyCandidate?.status, 'operation_disabled');
  assert.equal(legacyCandidate?.eligible_for_review, false);
  await db.delete(mcpToolOverrides).where(eq(mcpToolOverrides.id, legacyDisabledOverrideId));
  const disabledDependency = await disableAppInstallation(
    actor,
    dependency.id,
    dependency.lifecycle_epoch,
  );
  await assert.rejects(
    prepareConnectedAppReview(actor, staged.id, baseRequest, capability),
    (error: unknown) => error instanceof AppError && error.code === 'APP_DEPENDENCY_UNHEALTHY',
  );
  const reenabledDependency = await enableAppInstallation(
    actor,
    dependency.id,
    disabledDependency.lifecycle_epoch,
  );
  const firstReview = await prepareConnectedAppReview(actor, staged.id, baseRequest, capability);
  assert.equal(firstReview.permission_diff.kind, 'initial');
  assert.equal(firstReview.action_bindings[0]?.operation_name, 'send_email');
  assert.equal((await db.select({ value: count() }).from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, OTHER_ORG_ID),
    eq(appGrantSnapshots.snapshot_kind, 'effective'),
  )))[0]?.value, 0);

  const driftedDependency = await disableAppInstallation(
    actor,
    dependency.id,
    reenabledDependency.lifecycle_epoch,
  );
  await assert.rejects(
    activateConnectedAppInstallation(actor, staged.id, {
      ...baseRequest,
      expected_review_digest: firstReview.review_digest,
      accept_host_policy: true,
    }, capability),
    (error: unknown) => error instanceof AppError && error.code === 'APP_DEPENDENCY_UNHEALTHY',
  );
  const restoredDependency = await enableAppInstallation(
    actor,
    dependency.id,
    driftedDependency.lifecycle_epoch,
  );

  await db.update(mcpConnections).set({ is_active: false }).where(and(
    eq(mcpConnections.org_id, OTHER_ORG_ID),
    eq(mcpConnections.id, connectionId),
  ));
  await assert.rejects(
    activateConnectedAppInstallation(actor, staged.id, {
      ...baseRequest,
      expected_review_digest: firstReview.review_digest,
      accept_host_policy: true,
    }, capability),
    (error: unknown) => error instanceof AppError && error.code === 'APP_PROVIDER_UNAVAILABLE',
  );
  const [afterDrift] = await db.select().from(appInstallations).where(eq(appInstallations.id, staged.id));
  assert.equal(afterDrift?.state, 'staged');
  assert.equal(afterDrift?.active_grant_snapshot_id, null);
  assert.equal((await db.select({ value: count() }).from(appActionBindings).where(
    eq(appActionBindings.app_installation_id, staged.id),
  ))[0]?.value, 0);

  await db.update(mcpConnections).set({ is_active: true }).where(and(
    eq(mcpConnections.org_id, OTHER_ORG_ID),
    eq(mcpConnections.id, connectionId),
  ));
  const [restoredConnection] = await db.select().from(mcpConnections).where(eq(mcpConnections.id, connectionId));
  const restoredRequest = { ...baseRequest };
  const restoredReview = await prepareConnectedAppReview(actor, staged.id, restoredRequest, capability);
  assert.notEqual(
    restoredReview.action_bindings[0]?.connector_authorization_version,
    firstReview.action_bindings[0]?.connector_authorization_version,
  );
  const concurrent = await Promise.allSettled([
    activateConnectedAppInstallation(actor, staged.id, {
      ...restoredRequest,
      expected_review_digest: restoredReview.review_digest,
      accept_host_policy: true,
    }, capability),
    activateConnectedAppInstallation(actor, staged.id, {
      ...restoredRequest,
      expected_review_digest: restoredReview.review_digest,
      accept_host_policy: true,
    }, capability),
  ]);
  assert.equal(concurrent.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(concurrent.filter((item) => item.status === 'rejected').length, 1);
  assert.ok(concurrent.some((item) => item.status === 'rejected'
    && item.reason instanceof AppError
    && item.reason.code === 'APP_STALE'));

  const [active] = await db.select().from(appInstallations).where(eq(appInstallations.id, staged.id));
  assert.equal(active?.state, 'active');
  assert.ok(active?.active_grant_snapshot_id);
  assert.equal(active?.grant_epoch, 1);
  await assert.rejects(
    db.update(appInstallations).set({
      active_grant_snapshot_id: null,
      active_grant_snapshot_kind: null,
    }).where(eq(appInstallations.id, staged.id)),
    (error: any) => error?.cause?.code === '23514'
      && error?.cause?.message === 'APP_GRANT_EPOCH_MISMATCH',
  );
  await assert.rejects(
    db.update(appInstallations).set({
      state: 'disabled',
      disabled_at: new Date(),
    }).where(eq(appInstallations.id, staged.id)),
    (error: any) => error?.cause?.code === '23514'
      && error?.cause?.message === 'APP_LIFECYCLE_EPOCH_MISMATCH',
  );
  const [binding] = await db.select().from(appActionBindings).where(and(
    eq(appActionBindings.org_id, OTHER_ORG_ID),
    eq(appActionBindings.app_installation_id, staged.id),
    eq(appActionBindings.grant_snapshot_id, active!.active_grant_snapshot_id!),
  ));
  assert.equal(binding?.operation_name, 'send_email');
  assert.equal(binding?.provider_snapshot_id.length > 0, true);
  assert.equal((await db.select({ value: count() }).from(appRuns).where(
    eq(appRuns.org_id, OTHER_ORG_ID),
  ))[0]?.value, 0);
  const management = await getConnectedAppGrantManagement(actor, staged.id);
  assert.equal(management.installation.active_grant_snapshot_id, active!.active_grant_snapshot_id);
  assert.equal(management.compatibility.app_kit.package, '@deft/app-kit');
  assert.equal(management.compatibility.protocol_flows['1'].install_mode, 'stage_only');
  assert.equal(management.review_target, null);
  assert.equal(management.snapshots.filter((item) => item.snapshot_kind === 'effective').length, 1);
  assert.equal(management.dependencies.length, 1);
  assert.equal(management.dependencies[0]?.grant_snapshot_id, active!.active_grant_snapshot_id);
  assert.equal(management.action_bindings[0]?.operation_name, 'send_email');
  assert.equal(management.action_bindings[0]?.grant_snapshot_id, active!.active_grant_snapshot_id);
  assert.deepEqual(management.recent_runs, []);
  const managementJson = JSON.stringify(management);
  for (const forbidden of ['server_url', 'access_token', 'refresh_token', 'reviewed_by_actor_id', 'provider_snapshot_id']) {
    assert.equal(managementJson.includes(forbidden), false, `management projection leaked ${forbidden}`);
  }
  const healthy = await inspectConnectedAppHealth(
    actor,
    staged.id,
    { refresh_provider_schemas: true },
    capability,
  );
  assert.equal(healthy.status, 'healthy');
  const driftedSnapshot = await createCapabilityProviderDiscoverySnapshot({
    adapter_contract_version: CAPABILITY_CONTRACT_VERSIONS.mcp_adapter,
    provider: snapshot.provider,
    captured_at: '2026-08-31T12:05:00.000Z',
    operations: [{
      identity: snapshot.operations[0]!.identity,
      title: 'Send sandbox email',
      description: 'Changed provider contract.',
      input_schema: {
        ...SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT.input_schema,
        properties: {
          ...SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT.input_schema.properties,
          campaign_tag: { type: 'string' },
        },
      },
      output_schema: SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT.output_schema,
    }],
  });
  const driftedHealth = await inspectConnectedAppHealth(
    actor,
    staged.id,
    { refresh_provider_schemas: true },
    { discover: async () => ({ ...await capability.discover(), snapshot: driftedSnapshot }) },
  );
  assert.equal(driftedHealth.status, 'unhealthy');
  assert.equal(driftedHealth.issues.some((issue) => issue.code === 'APP_PROVIDER_SCHEMA_DRIFT'), true);

  const disabled = await disableAppInstallation(actor, staged.id, active!.lifecycle_epoch);
  assert.equal(disabled.state, 'disabled');
  assert.equal(disabled.grant_epoch, 2);
  const [revoked] = await db.select().from(appInstallations).where(eq(appInstallations.id, staged.id));
  assert.equal(revoked?.active_grant_snapshot_id, null);
  await assert.rejects(
    enableAppInstallation(actor, staged.id, revoked!.lifecycle_epoch),
    (error: unknown) => error instanceof AppError && error.code === 'APP_REVIEW_REQUIRED',
  );
  const disabledManagement = await getConnectedAppGrantManagement(actor, staged.id);
  assert.equal(disabledManagement.review_target?.activation_kind, 'reenable');
  assert.equal(disabledManagement.review_target?.app_version_id, active!.active_version_id);
  assert.equal(disabledManagement.review_target?.readiness.dependencies_ready, true);
  assert.equal(disabledManagement.review_target?.connector_requirements[0]?.current_binding?.configured, true);
  assert.equal(disabledManagement.installation.lifecycle_epoch, revoked!.lifecycle_epoch);
  assert.equal(disabledManagement.installation.grant_epoch, revoked!.grant_epoch);

  const reactivationRequest = {
    ...restoredRequest,
    expected_lifecycle_epoch: revoked!.lifecycle_epoch,
    expected_grant_epoch: revoked!.grant_epoch,
  };
  const reactivationReview = await prepareConnectedAppReview(
    actor,
    staged.id,
    reactivationRequest,
    capability,
  );
  assert.equal(reactivationReview.permission_diff.kind, 'unchanged');
  const reactivated = await activateConnectedAppInstallation(actor, staged.id, {
    ...reactivationRequest,
    expected_review_digest: reactivationReview.review_digest,
    accept_host_policy: false,
    allow_identical_carry_forward: true,
  }, capability);
  assert.equal(reactivated.permission_diff.carry_forward_eligible, true);
  const [afterReactivation] = await db.select().from(appInstallations).where(eq(appInstallations.id, staged.id));
  assert.equal(afterReactivation?.state, 'active');
  assert.equal(afterReactivation?.grant_epoch, 3);
  const effective = await db.select().from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, OTHER_ORG_ID),
    eq(appGrantSnapshots.app_installation_id, staged.id),
    eq(appGrantSnapshots.snapshot_kind, 'effective'),
  ));
  assert.equal(effective.length, 2);
  assert.equal(effective.some((item) => item.supersedes_snapshot_id === active!.active_grant_snapshot_id), true);
  const historicalLocks = await db.select().from(appDependencyLocks).where(and(
    eq(appDependencyLocks.org_id, OTHER_ORG_ID),
    eq(appDependencyLocks.app_installation_id, staged.id),
    eq(appDependencyLocks.dependency_installation_id, dependency.id),
  ));
  assert.equal(historicalLocks.length, 2);

  const dependencyRefusal: unknown = await refuseAppUninstall(
    actor,
    dependency.id,
    restoredDependency.lifecycle_epoch,
  ).catch((error: unknown) => error);
  assert.ok(dependencyRefusal instanceof AppError);
  assert.equal(dependencyRefusal.code, 'APP_DEPENDENCY_IN_USE');
  assert.deepEqual(dependencyRefusal.details, {
    dependents: [{
      installation_id: staged.id,
      app_id: 'org.deft.reference.resource-campaigns-app',
      state: 'active',
    }],
    cascaded: false,
  });

  const routeApp = new Hono();
  routeApp.use('*', async (context, next) => {
    context.set('user', {
      id: OTHER_USER_ID,
      org_id: OTHER_ORG_ID,
      email: `phase5-other-${TEST_GENERATION}@example.test`,
      name: 'Other Connected Apps owner',
      role: 'owner',
    });
    await next();
  });
  routeApp.route('/api/apps', appRoutes);
  const dependencyResponse = await routeApp.request(`/api/apps/${dependency.id}/uninstall`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expected_lifecycle_epoch: restoredDependency.lifecycle_epoch }),
  });
  assert.equal(dependencyResponse.status, 409);
  assert.deepEqual(await dependencyResponse.json(), {
    error: 'App cannot be uninstalled while another App depends on it',
    code: 'APP_DEPENDENCY_IN_USE',
    details: dependencyRefusal.details,
  });

  const staleResponse = await routeApp.request(`/api/apps/${dependency.id}/uninstall`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expected_lifecycle_epoch: restoredDependency.lifecycle_epoch + 1 }),
  });
  assert.equal(staleResponse.status, 409);
  assert.deepEqual(await staleResponse.json(), {
    error: 'App lifecycle changed',
    code: 'APP_STALE',
  });

  await db.update(orgMembers).set({ role: 'member' }).where(and(
    eq(orgMembers.org_id, OTHER_ORG_ID),
    eq(orgMembers.user_id, OTHER_USER_ID),
  ));
  try {
    await assert.rejects(
      getConnectedAppGrantManagement(actor, staged.id),
      (error: unknown) => error instanceof ModuleError && error.code === 'MODULE_ACCESS_DENIED',
    );
    await assert.rejects(
      inspectConnectedAppHealth(actor, staged.id, { refresh_provider_schemas: false }),
      (error: unknown) => error instanceof ModuleError && error.code === 'MODULE_ACCESS_DENIED',
    );
    const accessResponse = await routeApp.request(`/api/apps/${dependency.id}/uninstall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected_lifecycle_epoch: restoredDependency.lifecycle_epoch }),
    });
    assert.equal(accessResponse.status, 403);
    assert.deepEqual(await accessResponse.json(), {
      error: 'Only active workspace owners and admins can manage Apps',
      code: 'APP_ACCESS_DENIED',
    });
  } finally {
    await db.update(orgMembers).set({ role: 'owner' }).where(and(
      eq(orgMembers.org_id, OTHER_ORG_ID),
      eq(orgMembers.user_id, OTHER_USER_ID),
    ));
  }
  assert.equal(reviewProvider.discoveryCalls() >= 5, true);
  assert.equal(restoredConnection?.is_active, true);
});

test('reviewed v0-to-v1 upgrade atomically preserves App pointers, Module data, and rollback', async () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  await db.insert(orgs).values({
    id: orgId,
    name: 'Connected upgrade',
    slug: `phase5-upgrade-${randomUUID()}`,
  });
  await db.insert(users).values({
    id: userId,
    email: `phase5-upgrade-${randomUUID()}@example.test`,
    name: 'Connected upgrade owner',
  });
  await db.insert(orgMembers).values({
    id: randomUUID(),
    org_id: orgId,
    user_id: userId,
    role: 'owner',
    is_active: true,
  });
  const actor = humanModuleActor({ orgId, userId, role: 'owner' });

  const dependencyBuilt = await buildPhase5DependencyAppPackage();
  const dependencyStaged = await stageAppPackage(actor, dependencyBuilt.json);
  const dependency = await activateAppInstallation(
    actor,
    dependencyStaged.id,
    dependencyStaged.package_digest,
  );
  const [dependencyBinding] = await db.select({ binding: appModuleBindings, version: moduleVersions })
    .from(appModuleBindings)
    .innerJoin(moduleVersions, and(
      eq(moduleVersions.org_id, appModuleBindings.org_id),
      eq(moduleVersions.installation_id, appModuleBindings.module_installation_id),
      eq(moduleVersions.id, appModuleBindings.module_version_id),
    ))
    .where(and(
      eq(appModuleBindings.org_id, orgId),
      eq(appModuleBindings.app_installation_id, dependency.id),
      eq(appModuleBindings.app_version_id, dependency.active_version_id!),
    ));
  assert.ok(dependencyBinding);
  const contact = await createModuleRecord(actor, {
    module_id: 'org.deft.reference.resource-contacts',
    collection_key: 'contacts',
    data: { name: 'Ada Lovelace', email: 'ada@example.test' },
    relations: {},
    expected_manifest_digest: dependencyBinding.version.manifest_digest,
    idempotency_key: 'phase5-upgrade-preserved-contact',
  });
  assert.ok(contact.record);
  const predecessorBuilt = await buildPhase5ConnectedPredecessorAppPackage();
  const predecessorStaged = await stageAppPackage(actor, predecessorBuilt.json);
  const predecessor = await activateAppInstallation(
    actor,
    predecessorStaged.id,
    predecessorStaged.package_digest,
  );
  const [priorBinding] = await db.select({ binding: appModuleBindings, version: moduleVersions })
    .from(appModuleBindings)
    .innerJoin(moduleVersions, and(
      eq(moduleVersions.org_id, appModuleBindings.org_id),
      eq(moduleVersions.installation_id, appModuleBindings.module_installation_id),
      eq(moduleVersions.id, appModuleBindings.module_version_id),
    ))
    .where(and(
      eq(appModuleBindings.org_id, orgId),
      eq(appModuleBindings.app_installation_id, predecessor.id),
      eq(appModuleBindings.app_version_id, predecessor.active_version_id!),
    ));
  assert.ok(priorBinding);
  const created = await createModuleRecord(actor, {
    module_id: 'org.deft.reference.resource-campaigns',
    collection_key: 'campaigns',
    data: { name: 'Preserve this campaign', subject: 'Preserve this campaign', status: 'draft' },
    relations: {},
    expected_manifest_digest: priorBinding.version.manifest_digest,
    idempotency_key: 'phase5-upgrade-preserved-record',
  });
  assert.ok(created.record);
  const campaignRef = moduleRef(
    priorBinding.binding.module_installation_id,
    'campaigns',
    created.record.id,
  );
  const contactRef = moduleRef(
    dependencyBinding.binding.module_installation_id,
    'contacts',
    contact.record!.id,
  );
  const linked = await replaceResourceRelation(actor, {
    schema_version: RESOURCE_CONTRACT_VERSIONS.relation,
    source: campaignRef,
    relation_key: 'contacts',
    refs: [contactRef],
    expected_revision: 0,
    idempotency_key: 'phase5-upgrade-preserved-relation',
  });
  assert.equal(linked.revision, 1);
  const relationBeforeUpgrade = await relationPersistenceSnapshot(
    orgId,
    priorBinding.binding.module_installation_id,
    created.record.id,
  );
  assert.equal(relationBeforeUpgrade.revision, 1);
  assert.equal(relationBeforeUpgrade.target_resource_id, contact.record!.id);

  const olderUpgradeBuilt = await buildPhase5ConnectedAppPackage();
  const olderUpgrade = await stageAppUpgrade(
    actor,
    predecessor.id,
    olderUpgradeBuilt.json,
    predecessor.lifecycle_epoch,
  );
  const [olderUpgradeVersion] = await db.select().from(appVersions).where(and(
    eq(appVersions.org_id, orgId),
    eq(appVersions.id, olderUpgrade.version_id),
  ));
  const [olderUpgradeRequest] = await db.select().from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, orgId),
    eq(appGrantSnapshots.id, olderUpgradeVersion!.requested_grant_snapshot_id!),
  ));
  assert.ok(olderUpgradeVersion);
  assert.ok(olderUpgradeRequest);

  const upgradeBuilt = await buildPhase5ConnectedAppPackage({ app_version: '3.0.1' });
  const upgrade = await stageAppUpgrade(
    actor,
    predecessor.id,
    upgradeBuilt.json,
    predecessor.lifecycle_epoch,
  );
  const [upgradeVersion] = await db.select().from(appVersions).where(and(
    eq(appVersions.org_id, orgId),
    eq(appVersions.id, upgrade.version_id),
  ));
  const [upgradeRequest] = await db.select().from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, orgId),
    eq(appGrantSnapshots.id, upgradeVersion!.requested_grant_snapshot_id!),
  ));
  assert.ok(upgradeVersion);
  assert.ok(upgradeRequest);
  const stagedUpgradeManagement = await getConnectedAppGrantManagement(actor, predecessor.id);
  assert.equal(stagedUpgradeManagement.installation.active_version_id, predecessor.active_version_id);
  assert.equal(stagedUpgradeManagement.review_target?.activation_kind, 'upgrade');
  assert.equal(stagedUpgradeManagement.review_target?.app_version_id, upgradeVersion.id);
  assert.equal(stagedUpgradeManagement.review_target?.package_digest, upgradeVersion.package_digest);
  assert.equal(stagedUpgradeManagement.review_target?.requested_snapshot_digest, upgradeRequest.snapshot_digest);
  assert.equal(stagedUpgradeManagement.review_target?.provenance_trust, 'local_unsigned');
  assert.equal(stagedUpgradeManagement.review_target?.dependency_requirements[0]?.status, 'ready');
  assert.equal(stagedUpgradeManagement.review_target?.missing_binding_keys.includes('mail_provider'), true);
  const connectionId = randomUUID();
  await db.insert(mcpConnections).values({
    id: connectionId,
    org_id: orgId,
    name: 'Upgrade sandbox mail',
    slug: `phase5-upgrade-mail-${randomUUID()}`,
    server_url: 'https://upgrade-sandbox.example.test/mcp',
    transport: 'streamable-http',
    auth_type: 'none',
    is_active: true,
    created_by: userId,
  });
  const reviewProvider = await sandboxReviewCapability(orgId, connectionId);
  const olderReviewRequest = {
    app_version_id: olderUpgradeVersion.id,
    expected_package_digest: olderUpgradeVersion.package_digest,
    expected_requested_snapshot_digest: olderUpgradeRequest.snapshot_digest,
    expected_lifecycle_epoch: predecessor.lifecycle_epoch,
    expected_grant_epoch: predecessor.grant_epoch,
    connector_selections: [{
      connector_requirement_key: 'mail_provider',
      mcp_connection_id: connectionId,
    }],
  };
  const discoveryCallsBeforeOlderTarget = reviewProvider.discoveryCalls();
  await assert.rejects(
    prepareConnectedAppReview(actor, predecessor.id, olderReviewRequest, reviewProvider.capability),
    (error: unknown) => error instanceof AppError && error.code === 'APP_STALE',
  );
  assert.equal(reviewProvider.discoveryCalls(), discoveryCallsBeforeOlderTarget);
  const reviewRequest = {
    app_version_id: upgradeVersion.id,
    expected_package_digest: upgradeVersion.package_digest,
    expected_requested_snapshot_digest: upgradeRequest.snapshot_digest,
    expected_lifecycle_epoch: predecessor.lifecycle_epoch,
    expected_grant_epoch: predecessor.grant_epoch,
    connector_selections: [{
      connector_requirement_key: 'mail_provider',
      mcp_connection_id: connectionId,
    }],
  };
  const review = await prepareConnectedAppReview(
    actor,
    predecessor.id,
    reviewRequest,
    reviewProvider.capability,
  );
  const discoveryCallsBeforeDemotion = reviewProvider.discoveryCalls();
  await db.update(orgMembers).set({ role: 'member' }).where(and(
    eq(orgMembers.org_id, orgId),
    eq(orgMembers.user_id, userId),
  ));
  try {
    await assert.rejects(
      activateReviewedConnectedUpgrade(actor, predecessor.id, {
        ...reviewRequest,
        expected_review_digest: review.review_digest,
        accept_host_policy: true,
      }, reviewProvider.capability),
      (error: unknown) => error instanceof ModuleError && error.code === 'MODULE_ACCESS_DENIED',
    );
    assert.equal(reviewProvider.discoveryCalls(), discoveryCallsBeforeDemotion);
  } finally {
    await db.update(orgMembers).set({ role: 'owner' }).where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.user_id, userId),
    ));
  }
  await assert.rejects(
    activateReviewedConnectedUpgrade(actor, predecessor.id, {
      ...reviewRequest,
      expected_review_digest: review.review_digest,
      accept_host_policy: true,
    }, reviewProvider.capability, { failBeforePointerSwap: true }),
    /Injected connected App activation failure/,
  );
  const [afterFailure] = await db.select().from(appInstallations).where(and(
    eq(appInstallations.org_id, orgId),
    eq(appInstallations.id, predecessor.id),
  ));
  const [moduleAfterFailure] = await db.select().from(moduleVersions).where(and(
    eq(moduleVersions.org_id, orgId),
    eq(moduleVersions.installation_id, priorBinding.binding.module_installation_id),
    eq(moduleVersions.is_active, true),
  ));
  const [recordAfterFailure] = await db.select().from(moduleRecords).where(and(
    eq(moduleRecords.org_id, orgId),
    eq(moduleRecords.id, created.record!.id),
  ));
  assert.equal(afterFailure?.active_version_id, predecessor.active_version_id);
  assert.equal(afterFailure?.active_grant_snapshot_id, null);
  assert.equal(afterFailure?.lifecycle_epoch, predecessor.lifecycle_epoch);
  assert.equal(moduleAfterFailure?.id, priorBinding.version.id);
  assert.equal(recordAfterFailure?.validated_version_id, priorBinding.version.id);
  assert.deepEqual(recordAfterFailure?.data, {
    name: 'Preserve this campaign',
    subject: 'Preserve this campaign',
    status: 'draft',
  });
  assert.deepEqual(
    await relationPersistenceSnapshot(
      orgId,
      priorBinding.binding.module_installation_id,
      created.record!.id,
    ),
    relationBeforeUpgrade,
  );
  assert.equal((await db.select({ value: count() }).from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, orgId),
    eq(appGrantSnapshots.app_version_id, upgradeVersion.id),
    eq(appGrantSnapshots.snapshot_kind, 'effective'),
  )))[0]?.value, 0);

  await activateReviewedConnectedUpgrade(actor, predecessor.id, {
    ...reviewRequest,
    expected_review_digest: review.review_digest,
    accept_host_policy: true,
  }, reviewProvider.capability);
  const [afterUpgrade] = await db.select().from(appInstallations).where(and(
    eq(appInstallations.org_id, orgId),
    eq(appInstallations.id, predecessor.id),
  ));
  const [oldVersion] = await db.select().from(appVersions).where(and(
    eq(appVersions.org_id, orgId),
    eq(appVersions.id, predecessor.active_version_id!),
  ));
  const [newModule] = await db.select().from(moduleVersions).where(and(
    eq(moduleVersions.org_id, orgId),
    eq(moduleVersions.installation_id, priorBinding.binding.module_installation_id),
    eq(moduleVersions.is_active, true),
  ));
  const [preservedRecord] = await db.select().from(moduleRecords).where(and(
    eq(moduleRecords.org_id, orgId),
    eq(moduleRecords.id, created.record!.id),
  ));
  assert.equal(afterUpgrade?.active_version_id, upgradeVersion.id);
  assert.ok(afterUpgrade?.active_grant_snapshot_id);
  assert.equal(afterUpgrade?.lifecycle_epoch, predecessor.lifecycle_epoch + 1);
  assert.equal(afterUpgrade?.grant_epoch, predecessor.grant_epoch + 1);
  assert.equal(oldVersion?.state, 'superseded');
  await assert.rejects(
    db.update(appVersions).set({ state: 'active', superseded_at: null }).where(and(
      eq(appVersions.org_id, orgId),
      eq(appVersions.id, oldVersion!.id),
    )),
    (error: any) => error?.cause?.code === '55000'
      && error?.cause?.message === 'APP_VERSION_INVALID_TRANSITION',
  );
  assert.equal(newModule?.version, '3.0.0');
  assert.equal(preservedRecord?.validated_version_id, newModule?.id);
  assert.deepEqual(preservedRecord?.data, {
    name: 'Preserve this campaign',
    subject: 'Preserve this campaign',
    status: 'draft',
  });
  assert.deepEqual(
    await relationPersistenceSnapshot(
      orgId,
      priorBinding.binding.module_installation_id,
      created.record!.id,
    ),
    relationBeforeUpgrade,
  );
  const bindings = await db.select().from(appModuleBindings).where(and(
    eq(appModuleBindings.org_id, orgId),
    eq(appModuleBindings.app_installation_id, predecessor.id),
    eq(appModuleBindings.module_installation_id, priorBinding.binding.module_installation_id),
  ));
  assert.equal(bindings.length, 2);
  assert.deepEqual(new Set(bindings.map((item) => item.app_version_id)), new Set([
    predecessor.active_version_id!,
    upgradeVersion.id,
  ]));

  const snapshotGraph = async () => {
    const installations = await db.select().from(appInstallations).where(and(
      eq(appInstallations.org_id, orgId),
      inArray(appInstallations.id, [dependency.id, predecessor.id]),
    )).orderBy(appInstallations.id);
    const records = await db.select().from(moduleRecords).where(and(
      eq(moduleRecords.org_id, orgId),
      inArray(moduleRecords.id, [contact.record!.id, created.record!.id]),
    )).orderBy(moduleRecords.id);
    const dependencyLocks = await db.select().from(appDependencyLocks).where(and(
      eq(appDependencyLocks.org_id, orgId),
      eq(appDependencyLocks.app_installation_id, predecessor.id),
    )).orderBy(appDependencyLocks.app_version_id, appDependencyLocks.dependency_installation_id);
    return {
      installations,
      records,
      dependencyLocks,
      relation: await relationPersistenceSnapshot(
        orgId,
        priorBinding.binding.module_installation_id,
        created.record!.id,
      ),
    };
  };
  const graphBeforeUninstallRefusals = await snapshotGraph();
  assert.equal(graphBeforeUninstallRefusals.dependencyLocks.length, 1);
  assert.equal(
    graphBeforeUninstallRefusals.dependencyLocks[0]?.dependency_installation_id,
    dependency.id,
  );

  const dependencyRefusal: unknown = await refuseAppUninstall(
    actor,
    dependency.id,
    dependency.lifecycle_epoch,
  ).catch((error: unknown) => error);
  assert.ok(dependencyRefusal instanceof AppError);
  assert.equal(dependencyRefusal.code, 'APP_DEPENDENCY_IN_USE');
  assert.deepEqual(dependencyRefusal.details, {
    dependents: [{
      installation_id: predecessor.id,
      app_id: 'org.deft.reference.resource-campaigns-app',
      state: 'active',
    }],
    cascaded: false,
  });
  assert.deepEqual(await snapshotGraph(), graphBeforeUninstallRefusals);

  const retentionRefusal: unknown = await refuseAppUninstall(
    actor,
    predecessor.id,
    afterUpgrade!.lifecycle_epoch,
  ).catch((error: unknown) => error);
  assert.ok(retentionRefusal instanceof AppError);
  assert.equal(retentionRefusal.code, 'APP_UNINSTALL_REQUIRES_RETENTION_DECISION');
  assert.deepEqual(retentionRefusal.details, { cascaded: false, data_preserved: true });
  assert.deepEqual(await snapshotGraph(), graphBeforeUninstallRefusals);

  const upgradeRouteApp = new Hono();
  upgradeRouteApp.use('*', async (context, next) => {
    context.set('user', {
      id: userId,
      org_id: orgId,
      email: 'connected-upgrade@example.test',
      name: 'Connected upgrade owner',
      role: 'owner',
    });
    await next();
  });
  upgradeRouteApp.route('/api/apps', appRoutes);

  const emptyUninstallResponse = await upgradeRouteApp.request(`/api/apps/${predecessor.id}/uninstall`, {
    method: 'POST',
  });
  assert.equal(emptyUninstallResponse.status, 400);
  assert.equal((await emptyUninstallResponse.json()).code, 'VALIDATION_ERROR');
  assert.deepEqual(await snapshotGraph(), graphBeforeUninstallRefusals);

  const retentionResponse = await upgradeRouteApp.request(`/api/apps/${predecessor.id}/uninstall`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expected_lifecycle_epoch: afterUpgrade!.lifecycle_epoch }),
  });
  assert.equal(retentionResponse.status, 409);
  assert.deepEqual(await retentionResponse.json(), {
    error: 'App uninstall requires an explicit export and retention decision',
    code: 'APP_UNINSTALL_REQUIRES_RETENTION_DECISION',
    details: { cascaded: false, data_preserved: true },
  });
  assert.deepEqual(await snapshotGraph(), graphBeforeUninstallRefusals);

  const identicalBuilt = await buildPhase5ConnectedAppPackage({ app_version: '3.0.2' });
  const identical = await stageAppUpgrade(
    actor,
    predecessor.id,
    identicalBuilt.json,
    afterUpgrade!.lifecycle_epoch,
  );
  const [identicalVersion] = await db.select().from(appVersions).where(eq(appVersions.id, identical.version_id));
  const [identicalRequest] = await db.select().from(appGrantSnapshots).where(
    eq(appGrantSnapshots.id, identicalVersion!.requested_grant_snapshot_id!),
  );
  const identicalReviewRequest = {
    ...reviewRequest,
    app_version_id: identicalVersion!.id,
    expected_package_digest: identicalVersion!.package_digest,
    expected_requested_snapshot_digest: identicalRequest!.snapshot_digest,
    expected_lifecycle_epoch: afterUpgrade!.lifecycle_epoch,
    expected_grant_epoch: afterUpgrade!.grant_epoch,
  };
  const identicalReview = await prepareConnectedAppReview(
    actor,
    predecessor.id,
    identicalReviewRequest,
    reviewProvider.capability,
  );
  assert.equal(identicalReview.permission_diff.kind, 'unchanged');
  assert.equal(identicalReview.permission_diff.carry_forward_eligible, true);
  await activateReviewedConnectedUpgrade(actor, predecessor.id, {
    ...identicalReviewRequest,
    expected_review_digest: identicalReview.review_digest,
    accept_host_policy: false,
    allow_identical_carry_forward: true,
  }, reviewProvider.capability);
  const [afterCarry] = await db.select().from(appInstallations).where(eq(appInstallations.id, predecessor.id));
  assert.equal(afterCarry?.active_version_id, identicalVersion!.id);
  assert.equal(afterCarry?.grant_epoch, afterUpgrade!.grant_epoch + 1);

  const widenedBuilt = await buildPhase5ConnectedAppPackage({
    app_version: '3.1.0',
    module_version: '3.1.0',
    add_campaign_code: true,
  });
  const widened = await stageAppUpgrade(
    actor,
    predecessor.id,
    widenedBuilt.json,
    afterCarry!.lifecycle_epoch,
  );
  const [widenedVersion] = await db.select().from(appVersions).where(eq(appVersions.id, widened.version_id));
  const [widenedRequest] = await db.select().from(appGrantSnapshots).where(
    eq(appGrantSnapshots.id, widenedVersion!.requested_grant_snapshot_id!),
  );
  const widenedReviewRequest = {
    ...reviewRequest,
    app_version_id: widenedVersion!.id,
    expected_package_digest: widenedVersion!.package_digest,
    expected_requested_snapshot_digest: widenedRequest!.snapshot_digest,
    expected_lifecycle_epoch: afterCarry!.lifecycle_epoch,
    expected_grant_epoch: afterCarry!.grant_epoch,
  };
  const widenedReview = await prepareConnectedAppReview(
    actor,
    predecessor.id,
    widenedReviewRequest,
    reviewProvider.capability,
  );
  assert.equal(widenedReview.permission_diff.kind, 'widening_or_incompatible');
  assert.deepEqual(widenedReview.permission_diff.changed_atoms, ['resources', 'included_modules']);
  assert.equal(widenedReview.permission_diff.carry_forward_eligible, false);
  await assert.rejects(
    activateReviewedConnectedUpgrade(actor, predecessor.id, {
      ...widenedReviewRequest,
      expected_review_digest: widenedReview.review_digest,
      accept_host_policy: false,
      allow_identical_carry_forward: true,
    }, reviewProvider.capability),
    (error: unknown) => error instanceof AppError && error.code === 'APP_REVIEW_REQUIRED',
  );
  const [afterWideningRejection] = await db.select().from(appInstallations).where(
    eq(appInstallations.id, predecessor.id),
  );
  assert.equal(afterWideningRejection?.active_version_id, identicalVersion!.id);
  assert.equal(afterWideningRejection?.grant_epoch, afterCarry!.grant_epoch);
  assert.equal((await db.select({ value: count() }).from(appGrantSnapshots).where(and(
    eq(appGrantSnapshots.org_id, orgId),
    eq(appGrantSnapshots.app_version_id, widenedVersion!.id),
    eq(appGrantSnapshots.snapshot_kind, 'effective'),
  )))[0]?.value, 0);
});
