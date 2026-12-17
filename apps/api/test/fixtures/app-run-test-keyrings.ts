import { createHash } from 'node:crypto';
import {
  appRunReceipts,
  appRunSecretPayloads,
  appRuns,
} from '@deft/db/schema';
import { APP_RUN_CONTRACT_VERSIONS, APP_RUN_LIMITS } from '@deft/shared';
import { db } from '../../src/lib/db.js';
import {
  APP_RUN_KEY_PURPOSES,
  parseEnvironmentAppRunKeyrings,
  type AppRunKeyPurpose,
  type AppRunKeyReference,
} from '../../src/lib/app-run-keyrings.js';

function key(seed: string, purpose: string, keyId: string): string {
  return createHash('sha256').update(`${seed}:${purpose}:${keyId}`).digest('base64');
}

type KeyringDocument = { schema_version: string }
  & Record<AppRunKeyPurpose, { current: string; keys: Record<string, string> }>;

/**
 * Every key version the App Run guards inventory in the shared disposable
 * database. The runtime refuses to start, and a submission refuses to run,
 * while any retained row references a key version its keyring lacks. Rows a
 * previous test file left behind stay referenced, so this reads the same
 * inventories the runtime and the attachment runtime read at startup: Runs,
 * secret payloads, receipts, resource sync, private state, Host custody and
 * attachment stages. The modules load on call, after the test has set its
 * feature switches.
 */
export async function sharedDatabaseAppRunKeyReferences(): Promise<readonly AppRunKeyReference[]> {
  const [
    { listAppResourceSyncKeyReferences },
    { listAppPrivateStateKeyReferences },
    { listHostCustodyKeyReferences },
    { hostCustodyInventoryProviders },
    { listAppAttachmentKeyReferences },
  ] = await Promise.all([
    import('../../src/lib/app-resource-sync-key-references.js'),
    import('../../src/lib/app-private-state-key-references.js'),
    import('../../src/lib/host-custody-inventory.js'),
    import('../../src/lib/host-custody-providers.js'),
    import('../../src/lib/app-attachment-key-references.js'),
  ]);
  const [fingerprintRows, encryptionRows, signingRows] = await Promise.all([
    db.select({
      idempotency: appRuns.idempotency_key_version,
      input: appRuns.input_fingerprint_key_version,
    }).from(appRuns),
    db.selectDistinct({ keyId: appRunSecretPayloads.key_version }).from(appRunSecretPayloads),
    db.selectDistinct({ keyId: appRunReceipts.signing_key_version }).from(appRunReceipts),
  ]);
  return [
    ...fingerprintRows.flatMap((row) => [row.idempotency, row.input])
      .map((key_id) => ({ purpose: 'fingerprint' as const, key_id })),
    ...encryptionRows.map((row) => ({ purpose: 'run_encryption' as const, key_id: row.keyId })),
    ...signingRows.map((row) => ({ purpose: 'receipt_signing' as const, key_id: row.keyId })),
    ...await listAppResourceSyncKeyReferences(),
    ...await listAppPrivateStateKeyReferences(),
    ...await db.transaction((tx) => listHostCustodyKeyReferences(tx, hostCustodyInventoryProviders)),
    ...await db.transaction((tx) => listAppAttachmentKeyReferences(tx)),
  ];
}

/**
 * Returns the test's own keyring document with every key version the shared
 * database still references added under it. The test's own current keys and
 * bytes stay as they are; an added version gets deterministic bytes from the
 * seed. The guards only check that a referenced version is held, so a test
 * no longer depends on which files ran before it on the same database.
 */
export async function appRunKeyringsCoveringSharedDatabase(document: string, seed: string): Promise<string> {
  const parsed = JSON.parse(document) as KeyringDocument;
  const references = await sharedDatabaseAppRunKeyReferences();
  for (const purpose of APP_RUN_KEY_PURPOSES) {
    const keys = { ...parsed[purpose].keys };
    for (const reference of references) {
      if (reference.purpose === purpose && !Object.prototype.hasOwnProperty.call(keys, reference.key_id)) {
        keys[reference.key_id] = key(seed, purpose, reference.key_id);
      }
    }
    if (Object.keys(keys).length > APP_RUN_LIMITS.keyring_entries) {
      throw new Error(`The test database references ${Object.keys(keys).length} ${purpose} key versions, more than one `
        + `keyring holds (${APP_RUN_LIMITS.keyring_entries}). Run this file on a database of its own.`);
    }
    parsed[purpose] = { current: parsed[purpose].current, keys };
  }
  return JSON.stringify(parsed);
}

/**
 * Builds deterministic test keyrings containing every key ID referenced by
 * the shared disposable database. This satisfies the global retirement guard
 * without making focused tests depend on file order or another test's org.
 */
export async function databaseCompleteAppRunTestKeyringFixture(seed: string) {
  const ring = (purpose: AppRunKeyPurpose, current: string) => ({ current, keys: { [current]: key(seed, purpose, current) } });
  const environment = await appRunKeyringsCoveringSharedDatabase(JSON.stringify({
    schema_version: APP_RUN_CONTRACT_VERSIONS.keyring,
    run_encryption: ring('run_encryption', 'enc-v1'),
    receipt_signing: ring('receipt_signing', 'sig-v1'),
    fingerprint: ring('fingerprint', 'fp-v1'),
  }), seed);
  return { environment, keys: parseEnvironmentAppRunKeyrings(environment) };
}

export async function databaseCompleteAppRunTestKeyrings(seed: string) {
  return (await databaseCompleteAppRunTestKeyringFixture(seed)).keys;
}
