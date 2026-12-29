import { createHash } from 'node:crypto';

/** A synthetic keyring for DEFT_APP_RUN_KEYRINGS. */
export function syntheticKeyrings(label: string) {
  const ring = (id: string) => ({ current: id, keys: { [id]: createHash('sha256').update(`${label}:${id}`).digest('base64') } });
  return JSON.stringify({ schema_version: 'deft.app_run_keyring.v1',
    run_encryption: ring('enc'), receipt_signing: ring('sign'), fingerprint: ring('fp') });
}

/** The real services of saved private records. Set the feature flags and the keyring before calling. */
export async function createResourceSyncServices() {
  const [keyrings, repositories, secretsModule, inputsModule, syncModule, admissionModule, runnerModule, providerModule,
    attemptQueue, channelModule, storeModule, receiptModule] = await Promise.all([
    import('../../src/lib/app-run-keyrings.js'), import('../../src/lib/app-run-repository.js'),
    import('../../src/lib/app-run-secrets.js'), import('../../src/lib/app-run-secret-repository.js'),
    import('../../src/lib/app-resource-sync-secrets.js'), import('../../src/lib/app-resource-sync-admission.js'),
    import('../../src/lib/app-run-attempt-runner.js'), import('../../src/lib/app-run-provider-executor.js'),
    import('../../src/lib/app-run-scheduler.js'), import('../../src/lib/app-resource-sync-channel.js'),
    import('../../src/lib/app-resource-sync-store.js'), import('../../src/lib/app-run-receipts.js'),
  ]);
  const keys = keyrings.parseEnvironmentAppRunKeyrings(process.env.DEFT_APP_RUN_KEYRINGS);
  const clock = () => new Date();
  const repository = new repositories.PostgresAppRunRepository();
  const secrets = new secretsModule.AppRunSecretService(keys);
  const inputs = new inputsModule.AppRunSecretRepository(secrets);
  const syncSecrets = new syncModule.AppResourceSyncSecretService(keys);
  const runner = new runnerModule.AppRunAttemptRunner(repository, inputs, secrets,
    new providerModule.PinnedMcpAppRunProviderExecutor(), undefined, clock, 60_000, 20_000,
    new receiptModule.PostgresAppRunReceiptWriter(secrets, inputs), undefined,
    attemptQueue.postgresAppRunAttemptQueue, new storeModule.AppResourceSyncStore(syncSecrets, inputs));
  return { keys, clock, admission: new admissionModule.AppResourceSyncAdmissionService(repository, inputs, secrets, syncSecrets, runner, clock, () => true),
    channel: new channelModule.AppResourceSyncChannel(runner) };
}
