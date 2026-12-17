import { AppRunAttemptRunner } from './app-run-attempt-runner.js';
import { PostgresAppRunApprovalResolver, postgresAppRunApprovalAdapter } from './app-run-approval-adapter.js';
import { PostgresAppRunAttentionProjector } from './app-run-attention.js';
import { PostgresAppRunAuthorizer } from './app-run-authorization.js';
import { AppRunError } from './app-run-errors.js';
import { assertAppRunReferencedKeysAvailable, parseEnvironmentAppRunKeyrings,
  type EnvironmentAppRunKeyProvider } from './app-run-keyrings.js';
import { listAppPrivateStateKeyReferences } from './app-private-state-key-references.js';
import { AppPrivateFileCustody } from './app-private-file-custody.js';
import { listAppResourceSyncKeyReferences } from './app-resource-sync-key-references.js';
import { listHostCustodyKeyReferences } from './host-custody-inventory.js';
import { hostCustodyInventoryProviders } from './host-custody-providers.js';
import { privateSearchDatabase } from './app-resource-private-search-db.js';
import { PostgresAppRunLiveAuthorization } from './app-run-live-authorization.js';
import {
  AppRunOperationsService,
  postgresAppRunReadOperationsAuthorizer,
} from './app-run-operations.js';
import { PinnedMcpAppRunProviderExecutor } from './app-run-provider-executor.js';
import { PostgresAppRunReceiptReader, PostgresAppRunReceiptWriter } from './app-run-receipts.js';
import { PostgresAppRunRepository } from './app-run-repository.js';
import { postgresAppRunAttemptQueue } from './app-run-scheduler.js';
import { AppRunSecretRepository } from './app-run-secret-repository.js';
import { AppRunSecretService } from './app-run-secrets.js';
import { AppRunPreparedInputService } from './app-run-prepared-input.js';
import { AppRunService } from './app-run-service.js';
import { AppRuntimeChannel } from './app-runtime-channel.js';
import { AppResourceSyncChannel } from './app-resource-sync-channel.js';
import { AppResourceSyncSecretService } from './app-resource-sync-secrets.js';
import { AppResourceSyncStore } from './app-resource-sync-store.js';
import { AppResourceSyncAdmissionService } from './app-resource-sync-admission.js';
import {
  APP_AUTOMATIONS_ENABLED,
  APP_RUN_APP_ORIGIN_ENABLED,
  APP_RUNS_ENABLED,
  isAppResourceSyncChannelEnabled,
} from './env.js';

export type AppRunRuntime = Readonly<{
  keys: EnvironmentAppRunKeyProvider;
  repository: PostgresAppRunRepository;
  secretRepository: AppRunSecretRepository;
  inputPreparation: AppRunPreparedInputService;
  liveAuthorization: PostgresAppRunLiveAuthorization;
  service: AppRunService;
  attemptRunner: AppRunAttemptRunner;
  runtimeChannel: AppRuntimeChannel;
  resourceSyncChannel: AppResourceSyncChannel;
  resourceSyncAdmission: AppResourceSyncAdmissionService;
  approvalResolver: PostgresAppRunApprovalResolver;
  receiptReader: PostgresAppRunReceiptReader;
  operations: AppRunOperationsService;
}>;

let runtimePromise: Promise<AppRunRuntime> | null = null;
let ready: AppRunRuntime | undefined;

/** Transaction callers cannot start or wait for pool-backed key inventories. */
export function readyAppRunRuntime() {
  return APP_RUNS_ENABLED ? ready : undefined;
}

async function createAppRunRuntime(): Promise<AppRunRuntime> {
  const keys = parseEnvironmentAppRunKeyrings(process.env.DEFT_APP_RUN_KEYRINGS);
  const secrets = new AppRunSecretService(keys);
  const repository = new PostgresAppRunRepository();
  const secretRepository = new AppRunSecretRepository(secrets);
  const resourceSyncSecrets = new AppResourceSyncSecretService(keys);
  const resourceSyncStore = new AppResourceSyncStore(resourceSyncSecrets, secretRepository);
  const inputPreparation = new AppRunPreparedInputService(secrets);
  const liveAuthorization = new PostgresAppRunLiveAuthorization(() => APP_AUTOMATIONS_ENABLED);
  const accessAuthorization = new PostgresAppRunAuthorizer();
  const receipts = new PostgresAppRunReceiptWriter(secrets, secretRepository);
  const receiptReader = new PostgresAppRunReceiptReader(secrets);
  const attention = new PostgresAppRunAttentionProjector();
  const clock = () => new Date();
  const attemptRunner = new AppRunAttemptRunner(
    repository,
    secretRepository,
    secrets,
    new PinnedMcpAppRunProviderExecutor(),
    liveAuthorization,
    clock,
    60_000,
    20_000,
    receipts,
    attention,
    postgresAppRunAttemptQueue,
    resourceSyncStore,
    'resource_v2',
    new AppPrivateFileCustody(keys),
    resourceSyncSecrets,
  );
  const service = new AppRunService(
    repository,
    secretRepository,
    secrets,
    keys,
    accessAuthorization,
    clock,
    postgresAppRunApprovalAdapter,
    receipts,
    attention,
    attemptRunner,
    inputPreparation,
    liveAuthorization,
    () => APP_RUN_APP_ORIGIN_ENABLED,
    () => APP_AUTOMATIONS_ENABLED,
  );
  const runtimeChannel = new AppRuntimeChannel(attemptRunner);
  const resourceSyncChannel = new AppResourceSyncChannel(attemptRunner);
  const resourceSyncAdmission = new AppResourceSyncAdmissionService(repository,
    secretRepository, secrets, resourceSyncSecrets, attemptRunner, clock,
    isAppResourceSyncChannelEnabled);
  const approvalResolver = new PostgresAppRunApprovalResolver(
    repository,
    liveAuthorization,
    clock,
    receipts,
    attention,
    attemptRunner,
  );
  const operations = new AppRunOperationsService(
    repository,
    postgresAppRunReadOperationsAuthorizer,
    receipts,
    attention,
    clock,
  );

  try {
    await service.assertReferencedKeysAvailable();
    // Resource projections survive individual Runs and revoked bindings.
    // Inventory their keys once at bootstrap, outside the submission hot path.
    assertAppRunReferencedKeysAvailable(keys, await listAppResourceSyncKeyReferences());
    assertAppRunReferencedKeysAvailable(keys, await listAppPrivateStateKeyReferences());
    // Permanent encrypted history retains keys even after its grant ends.
    // Preserve the previous combined bootstrap allowance for the two storage
    // owners. A failure in either inventory aborts the complete result.
    assertAppRunReferencedKeysAvailable(keys, await privateSearchDatabase().transaction(
      tx => listHostCustodyKeyReferences(tx, hostCustodyInventoryProviders),
      AbortSignal.timeout(6000), performance.now() + 6000));
  } catch (error) {
    keys.destroy();
    throw error;
  }

  return Object.freeze({
    keys,
    repository,
    secretRepository,
    inputPreparation,
    liveAuthorization,
    service,
    attemptRunner,
    runtimeChannel,
    resourceSyncChannel,
    resourceSyncAdmission,
    approvalResolver,
    receiptReader,
    operations,
  });
}

/** One process-wide composition root. The exact flag is checked again at the
 * call boundary so imports alone cannot activate governed execution. */
export async function getAppRunRuntime(): Promise<AppRunRuntime> {
  if (!APP_RUNS_ENABLED) throw new AppRunError('APP_RUNS_DISABLED');
  if (!runtimePromise) {
    const pending = createAppRunRuntime();
    runtimePromise = pending;
    pending.then(runtime => {
      if (runtimePromise === pending) ready = runtime;
    }, () => {
      if (runtimePromise === pending) runtimePromise = null;
    });
  }
  return runtimePromise;
}

export async function shutdownAppRunRuntime(): Promise<void> {
  ready = undefined;
  const pending = runtimePromise;
  runtimePromise = null;
  await (await import('./app-attachment-runtime.js')).shutdownAppAttachmentRuntime();
  await (await import('./app-native-execution-db.js')).closeNativeExecutionDatabase();
  await (await import('./app-resource-sync-claim-db.js')).closeResourceSyncClaimDatabase();
  if (!pending) return;
  try {
    const runtime = await pending;
    runtime.keys.destroy();
  } catch {
    // A failed composition already destroys any parsed key material.
  }
}
