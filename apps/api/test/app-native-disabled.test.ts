import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { z } from 'zod';
import { AppError } from '../src/lib/app-errors.js';

// Exercise the staging guards without loading any database, runtime or configuration.
function unused() { throw new Error('Unexpected dependency after disabled feature guard'); }
function stub(name: string, names: string[], exports: Record<string, unknown> = {}) {
  mock.module('../src/lib/' + name + '.ts', {
    namedExports: { ...Object.fromEntries(names.map(key => [key, unused])), ...exports },
  });
}
stub('db', [], { db: { transaction: unused } });
stub('env', [], { isAppNativeCalendarEnabled: () => false });
stub('app-runtime-channel', [], { appRuntimeChannelEnabled: () => false });
stub('module-service', ['announceExpiredModuleActions', 'assertCurrentModuleManagerWithExecutor', 'expirePendingModuleActions', 'installModuleFromManifestWithExecutor',
  'invalidateModuleCatalogCaches', 'moduleIdentityReservation']);
stub('app-grant-service', ['insertRequestedAppGrantSnapshotWithExecutor', 'digestAppGrantValue']);
stub('app-connected-contract', ['isConnectedAppProtocolVersion']);
stub('app-attachment-authority', ['assertAttachmentManifestAdmission', 'assertAttachmentCompositionActionsEnabled',
  'attachmentFinalAuthorityIsCurrent']);
stub('app-native-final-authority', ['nativeFinalAuthorityIsCurrent']);
stub('app-run-live-authorization', [], { PostgresAppRunLiveAuthorization: class {} });
stub('app-public-service', ['publicEndpointReviewDigest']);
stub('app-public-availability', ['validatePublicAvailabilityPolicy']);
stub('app-public-budgets', ['publicEndpointBudget', 'PUBLIC_APP_BUDGET_CEILINGS']);
stub('app-public-hmac', ['sealPublicHmacSecret', 'publicAuthenticationPolicy']);
stub('app-public-native-mapping', ['validatePublicNativeMapping']);
stub('app-public-control-contract', [], { PublicCancellationPolicySchema: z.never() });
mock.module('../src/socket.ts', { namedExports: { getIO: unused } });
mock.module('@deft/app-kit/core', { namedExports: {
  verifyDeftAppPackageJson: async () => ({ package: {
    manifest: { id: 'example.calendar', schema_version: '6', modules: [], compatibility: { app_protocol: '6' } },
  } }),
  isDeftAppProtocolOperationSupported: () => true,
  parseRuntimeAppManifest: unused, parseNativeAppManifest: unused, PublicActionDeclarationSchema: z.never(),
  NativePublicActionDeclarationSchema: z.never(), PublicBudgetPolicySchema: z.never(), PublicHmacPolicySchema: z.never(),
} });

const { stageAppPackage } = await import('../src/lib/app-service.js');
const { stagePublicEndpoint } = await import('../src/lib/app-public-management.js');
const manager = { kind: 'human', role: 'owner', source: 'ui', actor_id: 'owner', org_id: 'workspace' } as const;
const endpoint = {
  installation_id: 'installation', public_action_key: 'availability', approver_user_id: 'owner',
  public_label: 'Availability', max_body_bytes: 512, expected_app_version_id: 'version',
  expected_grant_snapshot_id: 'grant', expected_lifecycle_epoch: 1, expected_grant_epoch: 1,
};
const disabled = (status: number, message: string) => (error: unknown) => {
  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'APP_FEATURE_DISABLED');
  assert.equal(error.message, message);
  assert.equal(error.status, status);
  return true;
};

test('disabled Native Calendar package staging returns 404', async () => {
  await assert.rejects(stageAppPackage(manager, '{}'), disabled(404, 'Native Calendar unavailable'));
});

test('disabled Native Calendar endpoint staging returns 404', async () => {
  await assert.rejects(stagePublicEndpoint(manager, { ...endpoint, binding_target: {
    schema_version: 'deft.app_public_binding_target.v2', kind: 'native', native_binding_id: 'binding',
  } }), disabled(404, 'Native Calendar unavailable'));
});

test('disabled runtime endpoint staging still returns 503', async () => {
  await assert.rejects(stagePublicEndpoint(manager, { ...endpoint, runtime_binding_id: 'binding' }),
    disabled(503, 'App Runtime unavailable'));
});
