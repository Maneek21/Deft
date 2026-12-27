import type { CoreDatabaseTransaction } from './database-transaction.js';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  appDependencyLocks,
  appInstallations,
  appModuleBindings,
  appVersions,
  auditLog,
  moduleInstallations,
  users,
  appNativeBindings,
} from '@deft/db/schema';
import {
  isDeftAppProtocolOperationSupported,
  verifyDeftAppPackageJson,
  type DeftAppProtocolOperation,
  type DeftAppManifest,
  type DeftAppManifestV0,
  type DeftAppPackage,
  type DeftAppPackageV0,
} from '@deft/app-kit/core';
import {
  isFirstPartyReservedId,
  parseSupportedDeftModuleManifest as parseDeftModuleManifest,
  type ModuleActor,
} from '@deft/shared/modules';
import {
  cleanIssueText,
  formatManifestError,
  type ReadableIssueOptions,
} from '@deft/shared/module-issues';
import { db } from './db.js';
import { getIO } from '../socket.js';
import {
  announceExpiredModuleActions,
  expirePendingModuleActions,
  assertCurrentModuleManagerWithExecutor,
  installModuleFromManifestWithExecutor,
  invalidateModuleCatalogCaches,
  moduleIdentityReservation,
  type ModuleLifecyclePostCommit,
} from './module-service.js';
import { AppError } from './app-errors.js';
import { insertRequestedAppGrantSnapshotWithExecutor } from './app-grant-service.js';
import { isConnectedAppProtocolVersion } from './app-connected-contract.js';
import type { RuntimeAppReviewOptions } from './app-runtime-review.js';
import { isAppNativeCalendarEnabled } from './env.js';
import { assertAttachmentManifestAdmission, assertAttachmentCompositionActionsEnabled, attachmentFinalAuthorityIsCurrent } from './app-attachment-authority.js';
import { restartReminders } from './app-date-reminder-marks.js';
import type { WebAuthorityGuard } from './app-resource-sync-web-authority.js';
import { nativeFinalAuthorityIsCurrent } from './app-native-final-authority.js';

type AppExecutor = Pick<typeof db, 'select' | 'insert' | 'update' | 'execute'>;
type Installation = typeof appInstallations.$inferSelect;
type Version = typeof appVersions.$inferSelect;

export type InspectedAppPackage = {
  manifest: DeftAppManifest;
  manifest_digest: string;
  package_digest: string;
  canonical_package_json: string;
  package: DeftAppPackage;
  permissions: [];
};

export type AppInstallationView = {
  id: string;
  version_id: string;
  app_id: string;
  name: string;
  version: string;
  state: 'staged' | 'active' | 'disabled' | 'failed';
  lifecycle_epoch: number;
  grant_epoch: number;
  active_version_id: string | null;
  package_digest: string;
  manifest_digest: string;
  manifest: DeftAppManifest;
  created_at: string;
  updated_at: string;
};

function assertHumanManager(actor: ModuleActor): asserts actor is Extract<ModuleActor, { kind: 'human' }> {
  if (actor.kind !== 'human' || (actor.role !== 'owner' && actor.role !== 'admin')) {
    throw new AppError('Only workspace owners and admins can manage Apps', 'APP_ACCESS_DENIED', 403);
  }
}

async function acquireAppLock(executor: AppExecutor, orgId: string, key: string): Promise<void> {
  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`app:${orgId}:${key}`}, 0))`);
}

async function insertAppAudit(
  executor: AppExecutor,
  actor: Extract<ModuleActor, { kind: 'human' }>,
  action: string,
  installationId: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
): Promise<void> {
  await executor.insert(auditLog).values({
    org_id: actor.org_id,
    actor_type: actor.kind,
    actor_id: actor.actor_id,
    action,
    entity_type: 'app_installation',
    entity_id: installationId,
    before_state: before,
    after_state: after,
    metadata: { source: actor.source },
  });
}

function view(installation: Installation, version: Version): AppInstallationView {
  const manifest = version.manifest as DeftAppManifest;
  return {
    id: installation.id,
    version_id: version.id,
    app_id: installation.app_id,
    name: manifest.name,
    version: version.version,
    state: installation.state,
    lifecycle_epoch: installation.lifecycle_epoch,
    grant_epoch: installation.grant_epoch,
    active_version_id: installation.active_version_id,
    package_digest: version.package_digest,
    manifest_digest: version.manifest_digest,
    manifest,
    created_at: installation.created_at.toISOString(),
    updated_at: installation.updated_at.toISOString(),
  };
}

function emitAppChange(orgId: string, payload: Record<string, unknown>): void {
  getIO()?.to(`org-members:${orgId}`).emit('app:changed', payload);
}

export function compareAppSemver(left: string, right: string): number {
  const parse = (value: string) => {
    const withoutBuild = value.split('+', 1)[0]!;
    const dash = withoutBuild.indexOf('-');
    const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
    const prerelease = dash === -1 ? [] : withoutBuild.slice(dash + 1).split('.');
    return { core: core.split('.').map(Number), prerelease };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const aPart = a.prerelease[index];
    const bPart = b.prerelease[index];
    if (aPart === undefined || bPart === undefined) return aPart === undefined ? -1 : 1;
    if (aPart === bPart) continue;
    const aNumeric = /^\d+$/.test(aPart);
    const bNumeric = /^\d+$/.test(bPart);
    if (aNumeric && bNumeric) return Number(aPart) < Number(bPart) ? -1 : 1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aPart < bPart ? -1 : 1;
  }
  return 0;
}

function assertAppProtocolOperationSupported(
  protocol: string,
  operation: DeftAppProtocolOperation,
): void {
  if (isDeftAppProtocolOperationSupported(protocol, operation)) return;
  throw new AppError(
    `App Protocol v${protocol} does not support ${operation} on this host`,
    'APP_PROTOCOL_UNSUPPORTED',
    409,
  );
}

/**
 * Validator output becomes at most three plain lines that name the path.
 * Raw validator JSON never reaches the response.
 */
function invalidAppPackage(error: unknown, options: ReadableIssueOptions = {}): AppError {
  const readable = formatManifestError(error, {
    subject: 'App package',
    fallback: 'App package is not valid',
    // A package has no "$schema" link; an app file inside it may (see moduleArtifactRefusal).
    schemaKeyAllowed: false,
    ...options,
  });
  return new AppError(readable.message, 'APP_INVALID_PACKAGE', 400, {
    issues: readable.issues,
    lines: readable.lines,
  });
}

/**
 * App Kit reports an invalid module artifact with its own issue shape
 * (artifact_path, field_path, reason). Re-check that artifact with the shared
 * parser so the person gets the same path-naming lines as a module upload,
 * prefixed with the file inside the package. Null when that does not apply.
 */
function moduleArtifactRefusal(packageJson: string, error: unknown): AppError | null {
  const raw = parseJsonOrUndefined(packageJson) as { artifacts?: unknown; manifest?: { modules?: unknown } } | undefined;
  const artifacts = Array.isArray(raw?.artifacts) ? raw.artifacts as Array<{ path?: unknown; content?: unknown }> : [];
  // The module files App Kit named in its issues first, then every module file
  // the package lists, so a broken inner file is named even when App Kit
  // reports it some other way (such as a JSON syntax error).
  const issues = error && typeof error === 'object' ? (error as { issues?: unknown }).issues : undefined;
  const named = (Array.isArray(issues) ? issues : [])
    .map((issue) => (issue && typeof issue === 'object' ? (issue as { artifact_path?: unknown }).artifact_path : undefined));
  const listed = (Array.isArray(raw?.manifest?.modules) ? raw.manifest.modules : [])
    .map((reference) => (reference && typeof reference === 'object' ? (reference as { manifest_path?: unknown }).manifest_path : undefined));
  const paths = [...new Set([...named, ...listed].filter((path): path is string => typeof path === 'string'))].slice(0, 16);
  for (const path of paths) {
    const artifact = artifacts.find((item) => item?.path === path);
    if (!artifact || typeof artifact.content !== 'string') continue;
    const prefix = `App file ${cleanIssueText(path, 80)}`;
    let input: unknown;
    try {
      input = JSON.parse(artifact.content) as unknown;
    } catch (syntaxError) {
      return invalidAppPackage(new Error('The app file is not valid JSON', { cause: syntaxError }), {
        source: artifact.content,
        prefix,
      });
    }
    try {
      parseDeftModuleManifest(input);
    } catch (moduleError) {
      return invalidAppPackage(moduleError, { input, source: artifact.content, prefix, schemaKeyAllowed: true });
    }
  }
  return null;
}

function parseJsonOrUndefined(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

export async function inspectAppPackageJson(value: string): Promise<InspectedAppPackage> {
  let verified: Awaited<ReturnType<typeof verifyDeftAppPackageJson>>;
  try {
    verified = await verifyDeftAppPackageJson(value);
  } catch (error) {
    throw moduleArtifactRefusal(value, error)
      ?? invalidAppPackage(error, { input: parseJsonOrUndefined(value), source: value });
  }
  const protocol = verified.package.manifest.compatibility.app_protocol;
  assertAppProtocolOperationSupported(protocol, 'inspect');
  const packageValue = verified.package;
  for (const reference of packageValue.manifest.modules) {
    const artifact = packageValue.artifacts.find((item) => item.path === reference.manifest_path);
    if (!artifact) {
      throw invalidAppPackage(new Error(`Missing app file ${cleanIssueText(reference.manifest_path, 80)}`));
    }
    let moduleManifest: ReturnType<typeof parseDeftModuleManifest>;
    try {
      moduleManifest = parseDeftModuleManifest(JSON.parse(artifact.content) as unknown);
    } catch (error) {
      throw invalidAppPackage(error, {
        input: parseJsonOrUndefined(artifact.content),
        source: artifact.content,
        prefix: `App file ${artifact.path}`,
      });
    }
    const collections = new Set(moduleManifest.collections.map((collection) => collection.key));
    for (const item of verified.package.manifest.navigation.filter((nav) => nav.module_id === reference.module_id)) {
      if (!collections.has(item.collection_key)) {
        throw invalidAppPackage(new Error(
          `Navigation names an unknown record type ${cleanIssueText(item.collection_key, 60)}`,
        ));
      }
    }
  }
  return {
    manifest: packageValue.manifest,
    manifest_digest: packageValue.manifest_digest,
    package_digest: verified.digest,
    canonical_package_json: verified.json,
    package: packageValue,
    permissions: [],
  };
}

/**
 * A new App may not take an id kept for apps made by Deft (com.deft.*,
 * io.deft.*), and none of its modules may take a bundled module's slug or id
 * or a first-party module id. Installs cannot be removed, so either would
 * block the real app in this workspace for good.
 *
 * Carrying a shipped bundled manifest unchanged is refused too: activating
 * such an App would install bundled Contacts as App-owned (blocking the
 * one-click install and every later bundled update) or adopt an installed
 * Contacts (moving its ownership and on/off switch to the App).
 *
 * Two separate first-party exemptions, each as narrow as it can be:
 * - `firstPartyAppId`: the App may use a com.deft.* / io.deft.* id. Only
 *   Email's reviewed Protocol 7 entry (a P7 package with id io.deft.email) and
 *   host-set `firstPartyPackage` get it.
 * - `bundledCopies`: the App may carry a shipped bundled manifest unchanged.
 *   Only host-set `firstPartyPackage` gets it (no HTTP route sets that);
 *   Email carries no modules, so its entry never needs it.
 * Customer uploads, the plain stage route and the developer install path get
 * neither.
 */
export type AppIdentityTrust = { firstPartyAppId: boolean; bundledCopies: boolean };

export function assertAppIdentityNotReserved(
  inspected: Pick<InspectedAppPackage, 'manifest' | 'package'>,
  trust: AppIdentityTrust,
): void {
  if (!trust.firstPartyAppId && isFirstPartyReservedId(inspected.manifest.id)) {
    throw new AppError(
      'App ids that start with com.deft. or io.deft. are kept for apps made by Deft. Choose another id, such as com.example.my-app.',
      'MODULE_IDENTITY_RESERVED',
      409,
    );
  }
  assertIncludedModulesNotReserved(inspected, trust);
}

/**
 * The reviewed attachment entry trusts only the Email App's own shape: a
 * Protocol 7 package with id io.deft.email. Any other package on that route
 * (another id, or another protocol) gets no first-party exemption.
 */
function isReviewedEmailEntry(inspected: Pick<InspectedAppPackage, 'manifest'>, attachmentEntry: boolean): boolean {
  return attachmentEntry
    && inspected.manifest.schema_version === '7'
    && inspected.manifest.id === FIRST_PARTY_EMAIL_APP_ID;
}

const FIRST_PARTY_EMAIL_APP_ID = 'io.deft.email';

export function appIdentityTrust(
  inspected: Pick<InspectedAppPackage, 'manifest'>,
  options: { firstPartyPackage?: boolean; attachmentEntry?: boolean },
): AppIdentityTrust {
  const host = options.firstPartyPackage === true;
  return {
    firstPartyAppId: host || isReviewedEmailEntry(inspected, options.attachmentEntry === true),
    bundledCopies: host,
  };
}

function assertIncludedModulesNotReserved(
  inspected: Pick<InspectedAppPackage, 'manifest' | 'package'>,
  trust: Pick<AppIdentityTrust, 'bundledCopies'>,
): void {
  for (const reference of inspected.manifest.modules) {
    const artifact = inspected.package.artifacts.find((item) => item.path === reference.manifest_path);
    if (!artifact) continue;
    const moduleManifest = parseDeftModuleManifest(JSON.parse(artifact.content) as unknown);
    const reason = moduleIdentityReservation(moduleManifest, { allowExactBundledCopy: trust.bundledCopies });
    if (reason) throw new AppError(reason, 'MODULE_IDENTITY_RESERVED', 409);
  }
}

export async function stageAppPackage(
  actor: ModuleActor,
  packageJson: string,
  options: { guard?: (tx: CoreDatabaseTransaction) => Promise<void>;
    attachmentStage?: boolean; attachmentComposition?: boolean;
    /** Host-only: a first-party package the host stages itself. No HTTP route sets this. */
    firstPartyPackage?: boolean } = {},
): Promise<AppInstallationView> {
  assertHumanManager(actor);
  const inspected = await inspectAppPackageJson(packageJson);
  assertAppIdentityNotReserved(inspected, appIdentityTrust(inspected, {
    firstPartyPackage: options.firstPartyPackage,
    attachmentEntry: options.attachmentStage,
  }));
  if (inspected.manifest.schema_version === '7') {
    if (options.attachmentStage !== true) throw new AppError('Attachment staging requires its reviewed host entry point', 'APP_PROTOCOL_UNSUPPORTED', 409);
    assertAttachmentManifestAdmission(inspected.manifest, options.attachmentComposition === true);
    if (options.attachmentComposition) assertAttachmentCompositionActionsEnabled(inspected.manifest);
  }
  if (inspected.manifest.schema_version === '6' && !isAppNativeCalendarEnabled()) {
    throw new AppError('Native Calendar unavailable', 'APP_FEATURE_DISABLED', 404);
  }
  assertAppProtocolOperationSupported(inspected.manifest.compatibility.app_protocol, 'stage');
  const identity = { type: actor.kind, id: actor.actor_id };
  const storedPackage = JSON.parse(inspected.canonical_package_json) as Record<string, unknown>;
  const created = await db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    await acquireAppLock(tx, actor.org_id, inspected.manifest.id);
    const [existing] = await tx.select({ id: appInstallations.id }).from(appInstallations).where(and(
      eq(appInstallations.org_id, actor.org_id),
      eq(appInstallations.app_id, inspected.manifest.id),
    )).limit(1);
    if (existing) throw new AppError('App is already installed', 'APP_ALREADY_INSTALLED', 409);

    const installationId = randomUUID();
    const versionId = randomUUID();
    const requestedGrantSnapshotId = randomUUID();
    const [installation] = await tx.insert(appInstallations).values({
      id: installationId,
      org_id: actor.org_id,
      app_id: inspected.manifest.id,
      lineage_key: `local:${inspected.manifest.id}`,
      lineage_authority_type: 'local_user',
      lineage_authority_id: actor.actor_id,
      state: 'staged',
      active_version_id: null,
      lifecycle_epoch: 0,
      installed_by_user_id: actor.actor_id,
      installed_by_actor_type: identity.type,
      installed_by_actor_id: identity.id,
      updated_by_actor_type: identity.type,
      updated_by_actor_id: identity.id,
    }).returning();
    if (!installation) throw new Error('App installation insert returned no row');
    const [version] = await tx.insert(appVersions).values({
      id: versionId,
      org_id: actor.org_id,
      installation_id: installation.id,
      version: inspected.manifest.version,
      protocol_version: inspected.manifest.compatibility.app_protocol,
      manifest: inspected.manifest,
      manifest_digest: inspected.manifest_digest,
      package_digest: inspected.package_digest,
      package: storedPackage,
      requested_grant_snapshot_id: requestedGrantSnapshotId,
      provenance: inspected.manifest.provenance ?? null,
      state: 'staged',
      created_by_actor_type: identity.type,
      created_by_actor_id: identity.id,
    }).returning();
    if (!version) throw new Error('App version insert returned no row');
    await insertRequestedAppGrantSnapshotWithExecutor(tx, {
      id: requestedGrantSnapshotId,
      organization_id: actor.org_id,
      app_installation_id: installation.id,
      app_version_id: version.id,
      manifest: inspected.manifest,
      manifest_digest: inspected.manifest_digest,
      package_digest: inspected.package_digest,
    });
    await insertAppAudit(tx, actor, 'app.stage', installation.id, null, {
      app_id: installation.app_id,
      version: version.version,
      package_digest: version.package_digest,
      permissions: [],
    });
    if (inspected.manifest.schema_version === '7') {
      await options.guard?.(tx);
      const expiry = (options.guard as Partial<WebAuthorityGuard> | undefined)?.current_web_session_expires_at?.();
      if (!await attachmentFinalAuthorityIsCurrent(tx, [actor.actor_id], { expires_at: expiry ? [expiry] : [] })) {
        throw new AppError('Current attachment manager authority required', 'APP_ACCESS_DENIED', 403);
      }
      assertAttachmentManifestAdmission(inspected.manifest, options.attachmentComposition === true);
      if (options.attachmentComposition) assertAttachmentCompositionActionsEnabled(inspected.manifest);
    }
    if (inspected.manifest.schema_version === '6') {
      if (!await nativeFinalAuthorityIsCurrent(tx, [actor.actor_id], { guard: options.guard })) {
        throw new AppError('Current native manager authority required', 'APP_ACCESS_DENIED', 403);
      }
    }
    return { installation, version };
  });
  emitAppChange(actor.org_id, { change: 'staged', installation_id: created.installation.id });
  return view(created.installation, created.version);
}

export async function stageAppUpgrade(
  actor: ModuleActor,
  installationId: string,
  packageJson: string,
  expectedLifecycleEpoch: number,
  options: RuntimeAppReviewOptions & { runtimeUpgrade?: boolean; nativeUpgrade?: boolean; attachmentCompositionUpgrade?: boolean;
    /** Host-only: a first-party package the host stages itself. No HTTP route sets this. */
    firstPartyPackage?: boolean } = {},
): Promise<AppInstallationView> {
  assertHumanManager(actor);
  const inspected = await inspectAppPackageJson(packageJson);
  assertAppProtocolOperationSupported(inspected.manifest.compatibility.app_protocol, 'stage');
  const runtimeUpgrade = options.runtimeUpgrade === true
    && ['3', '4', '5'].includes(inspected.manifest.compatibility.app_protocol);
  const nativeUpgrade = options.nativeUpgrade === true && inspected.manifest.compatibility.app_protocol === '6';
  const attachmentUpgrade = options.attachmentCompositionUpgrade === true && inspected.manifest.compatibility.app_protocol === '7';
  if (!isConnectedAppProtocolVersion(inspected.manifest.compatibility.app_protocol) && !runtimeUpgrade && !nativeUpgrade && !attachmentUpgrade) {
    throw new AppError('Connected App upgrades require App Protocol v1 or v2', 'APP_PROTOCOL_UNSUPPORTED', 409);
  }
  const storedPackage = JSON.parse(inspected.canonical_package_json) as Record<string, unknown>;
  const staged = await db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    await acquireAppLock(tx, actor.org_id, installationId);
    const [installation] = await tx.select().from(appInstallations).where(and(
      eq(appInstallations.org_id, actor.org_id),
      eq(appInstallations.id, installationId),
    )).limit(1).for('update');
    if (!installation || !installation.active_version_id) {
      throw new AppError('Active App installation not found', 'APP_NOT_FOUND', 404);
    }
    if (!['active', 'disabled'].includes(installation.state)) {
      throw new AppError('Only an installed App can stage an upgrade', 'APP_STATE_CONFLICT', 409);
    }
    if (installation.lifecycle_epoch !== expectedLifecycleEpoch) {
      throw new AppError('App lifecycle changed', 'APP_STALE', 409);
    }
    if (installation.app_id !== inspected.manifest.id) {
      throw new AppError('Upgrade App identity does not match the installation', 'APP_INVALID_PACKAGE', 409);
    }
    // An update may keep the apps it already owns, but may not add a bundled
    // or first-party one unless it is a first-party package (see
    // assertAppIdentityNotReserved).
    // Every upgrade path, the attachment one included, is checked; only a
    // host-staged first-party package may add a bundled copy.
    if (options.firstPartyPackage !== true) {
      const owned = new Set((await tx.select({ module_id: appModuleBindings.module_id }).from(appModuleBindings).where(and(
        eq(appModuleBindings.org_id, actor.org_id),
        eq(appModuleBindings.app_installation_id, installation.id),
      ))).map((row) => row.module_id));
      assertIncludedModulesNotReserved({
        manifest: { ...inspected.manifest, modules: inspected.manifest.modules.filter((reference) => !owned.has(reference.module_id)) },
        package: inspected.package,
      }, { bundledCopies: false });
    }
    const [activeVersion] = await tx.select().from(appVersions).where(and(
      eq(appVersions.org_id, actor.org_id),
      eq(appVersions.installation_id, installation.id),
      eq(appVersions.id, installation.active_version_id),
      eq(appVersions.state, 'active'),
    )).limit(1).for('update');
    if (!activeVersion) throw new AppError('Active App version not found', 'APP_STATE_CONFLICT', 409);
    if ((runtimeUpgrade || nativeUpgrade || attachmentUpgrade) && (installation.state !== 'active'
      || activeVersion.protocol_version !== inspected.manifest.compatibility.app_protocol)) {
      throw new AppError('Runtime upgrades require an active App using the same protocol', 'APP_PROTOCOL_UNSUPPORTED', 409);
    }
    if (runtimeUpgrade) options.assertAdmission?.(inspected.manifest as Parameters<NonNullable<RuntimeAppReviewOptions['assertAdmission']>>[0]);
    if (attachmentUpgrade) {
      const { loadReviewedAttachmentApp, assertAttachmentManifestAdmission, assertAttachmentCompositionActionsEnabled } = await import('./app-attachment-authority.js');
      const { parseAttachmentAppManifest } = await import('@deft/app-kit/core');
      const current = await loadReviewedAttachmentApp(tx, actor.org_id, installationId);
      if (!current.composition || current.version.id !== activeVersion.id) throw new AppError('Reviewed composition upgrade required', 'APP_PROTOCOL_UNSUPPORTED', 409);
      const manifest = parseAttachmentAppManifest(inspected.manifest);
      assertAttachmentManifestAdmission(manifest, true); assertAttachmentCompositionActionsEnabled(manifest);
    }
    if (compareAppSemver(activeVersion.version, inspected.manifest.version) >= 0) {
      throw new AppError('App upgrade must use a strictly newer semantic version', 'APP_INVALID_PACKAGE', 409);
    }
    const versionId = randomUUID();
    const requestedGrantSnapshotId = randomUUID();
    const [version] = await tx.insert(appVersions).values({
      id: versionId,
      org_id: actor.org_id,
      installation_id: installation.id,
      version: inspected.manifest.version,
      protocol_version: inspected.manifest.compatibility.app_protocol,
      manifest: inspected.manifest,
      manifest_digest: inspected.manifest_digest,
      package_digest: inspected.package_digest,
      package: storedPackage,
      requested_grant_snapshot_id: requestedGrantSnapshotId,
      provenance: inspected.manifest.provenance ?? null,
      state: 'staged',
      created_by_actor_type: actor.kind,
      created_by_actor_id: actor.actor_id,
    }).returning();
    if (!version) throw new Error('App upgrade version insert returned no row');
    await insertRequestedAppGrantSnapshotWithExecutor(tx, {
      id: requestedGrantSnapshotId,
      organization_id: actor.org_id,
      app_installation_id: installation.id,
      app_version_id: version.id,
      manifest: inspected.manifest,
      manifest_digest: inspected.manifest_digest,
      package_digest: inspected.package_digest,
    });
    await insertAppAudit(tx, actor, 'app.upgrade.stage', installation.id, {
      active_version_id: installation.active_version_id,
      lifecycle_epoch: installation.lifecycle_epoch,
    }, {
      staged_version_id: version.id,
      version: version.version,
      package_digest: version.package_digest,
    });
    if (attachmentUpgrade) {
      const { attachmentFinalAuthorityIsCurrent } = await import('./app-attachment-authority.js');
      const guard = options.guard as WebAuthorityGuard | undefined;
      if (typeof guard?.current_web_session_expires_at !== 'function'
        || !await attachmentFinalAuthorityIsCurrent(tx, [actor.actor_id], { guard })) {
        throw new AppError('Current composition manager authority required', 'APP_ACCESS_DENIED', 403);
      }
    } else if (nativeUpgrade) {
      if (!await nativeFinalAuthorityIsCurrent(tx, [actor.actor_id], { guard: options.guard })) {
        throw new AppError('Current native manager authority required', 'APP_ACCESS_DENIED', 403);
      }
    } else await options.guard?.(tx);
    if (runtimeUpgrade) {
      const [human] = await tx.select({ kind: users.kind }).from(users).where(eq(users.id, actor.actor_id)).limit(1);
      if (human?.kind !== 'human') throw new AppError('Current human manager required', 'APP_ACCESS_DENIED', 403);
      options.assertAdmission?.(inspected.manifest as Parameters<NonNullable<RuntimeAppReviewOptions['assertAdmission']>>[0]);
    }
    return { installation, version };
  });
  emitAppChange(actor.org_id, {
    change: 'upgrade_staged',
    installation_id: staged.installation.id,
    version_id: staged.version.id,
  });
  return view(staged.installation, staged.version);
}

export async function activateAppInstallation(
  actor: ModuleActor,
  installationId: string,
  expectedPackageDigest: string,
  testHooks?: { failAfterModulePreparation?: boolean },
): Promise<AppInstallationView> {
  assertHumanManager(actor);
  const postCommit: ModuleLifecyclePostCommit[] = [];
  const activated = await db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    await acquireAppLock(tx, actor.org_id, installationId);
    const [installation] = await tx.select().from(appInstallations).where(and(
      eq(appInstallations.org_id, actor.org_id),
      eq(appInstallations.id, installationId),
    )).limit(1).for('update');
    if (!installation) throw new AppError('App installation not found', 'APP_NOT_FOUND', 404);
    if (installation.state !== 'staged' || installation.active_version_id) {
      throw new AppError('Only a staged App can be activated', 'APP_STATE_CONFLICT', 409);
    }
    const [version] = await tx.select().from(appVersions).where(and(
      eq(appVersions.org_id, actor.org_id),
      eq(appVersions.installation_id, installation.id),
      eq(appVersions.package_digest, expectedPackageDigest),
      eq(appVersions.state, 'staged'),
    )).limit(1).for('update');
    if (!version) throw new AppError('The staged App package changed', 'APP_STALE', 409);
    assertAppProtocolOperationSupported(version.protocol_version, 'activate');
    if (version.protocol_version !== '0') {
      throw new AppError(
        'Connected Apps require explicit review and connector binding before activation',
        'APP_REVIEW_REQUIRED',
        409,
      );
    }
    const packageValue = version.package as unknown as DeftAppPackageV0;
    for (const reference of [...packageValue.manifest.modules].sort((a, b) => a.module_id.localeCompare(b.module_id))) {
      const artifact = packageValue.artifacts.find((item) => item.path === reference.manifest_path);
      if (!artifact) throw new AppError('Staged App artifact is missing', 'APP_INVALID_PACKAGE', 409);
      const installed = await installModuleFromManifestWithExecutor(
        tx,
        actor,
        JSON.parse(artifact.content) as unknown,
        { source: 'sideloaded' },
      );
      postCommit.push(installed.postCommit);
      await tx.insert(appModuleBindings).values({
        org_id: actor.org_id,
        app_installation_id: installation.id,
        app_version_id: version.id,
        module_installation_id: installed.row.installation.id,
        module_version_id: installed.row.version.id,
        module_id: reference.module_id,
        ownership: 'app',
      });
    }
    if (testHooks?.failAfterModulePreparation) throw new Error('Injected App activation failure');
    const now = new Date();
    const [activeVersion] = await tx.update(appVersions).set({ state: 'active', activated_at: now }).where(and(
      eq(appVersions.org_id, actor.org_id), eq(appVersions.installation_id, installation.id), eq(appVersions.id, version.id),
    )).returning();
    const [activeInstallation] = await tx.update(appInstallations).set({
      state: 'active',
      active_version_id: version.id,
      lifecycle_epoch: sql`${appInstallations.lifecycle_epoch} + 1`,
      disabled_at: null,
      updated_by_actor_type: actor.kind,
      updated_by_actor_id: actor.actor_id,
    }).where(and(eq(appInstallations.org_id, actor.org_id), eq(appInstallations.id, installation.id))).returning();
    if (!activeVersion || !activeInstallation) throw new Error('App activation update returned no row');
    await insertAppAudit(tx, actor, 'app.activate', installation.id, { state: 'staged' }, {
      state: 'active', package_digest: version.package_digest, lifecycle_epoch: activeInstallation.lifecycle_epoch,
    });
    return { installation: activeInstallation, version: activeVersion };
  });
  for (const effect of postCommit) effect.emit();
  await Promise.all(postCommit.map((effect) => effect.invalidate()));
  emitAppChange(actor.org_id, { change: 'activated', installation_id: activated.installation.id });
  return view(activated.installation, activated.version);
}

export async function disableAppInstallation(
  actor: ModuleActor,
  installationId: string,
  expectedLifecycleEpoch: number,
): Promise<AppInstallationView> {
  assertHumanManager(actor);
  const disabled = await db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    await acquireAppLock(tx, actor.org_id, installationId);
    const [installation] = await tx.select().from(appInstallations).where(and(
      eq(appInstallations.org_id, actor.org_id), eq(appInstallations.id, installationId),
    )).limit(1).for('update');
    if (!installation || !installation.active_version_id) throw new AppError('App installation not found', 'APP_NOT_FOUND', 404);
    if (installation.state !== 'active') throw new AppError('Only an active App can be disabled', 'APP_STATE_CONFLICT', 409);
    if (installation.lifecycle_epoch !== expectedLifecycleEpoch) throw new AppError('App lifecycle changed', 'APP_STALE', 409);
    const [version] = await tx.select().from(appVersions).where(and(
      eq(appVersions.org_id, actor.org_id), eq(appVersions.id, installation.active_version_id),
    )).limit(1);
    if (!version) throw new Error('App disable active version returned no row');
    const bindings = await tx.select().from(appModuleBindings).where(and(
      eq(appModuleBindings.org_id, actor.org_id),
      eq(appModuleBindings.app_installation_id, installation.id),
      eq(appModuleBindings.app_version_id, installation.active_version_id),
    ));
    const now = new Date();
    const expiredActions: Awaited<ReturnType<typeof expirePendingModuleActions>> = [];
    // In the order in which proposals hold several apps.
    for (const binding of bindings.sort((a, b) => a.module_id.localeCompare(b.module_id))) {
      const [off] = await tx.update(moduleInstallations).set({
        is_enabled: false,
        disabled_at: now,
        updated_by_actor_type: actor.kind,
        updated_by_actor_id: actor.actor_id,
      }).where(and(
        eq(moduleInstallations.org_id, actor.org_id),
        eq(moduleInstallations.id, binding.module_installation_id),
      )).returning();
      if (off) expiredActions.push(...await expirePendingModuleActions(tx, actor.org_id, off, 'app_disabled'));
    }
    if (version.protocol_version === '6') await tx.update(appNativeBindings).set({ state: 'revoked' }).where(and(
      eq(appNativeBindings.org_id, actor.org_id), eq(appNativeBindings.app_installation_id, installation.id),
      inArray(appNativeBindings.state, ['staged', 'active'])));
    const [updated] = await tx.update(appInstallations).set({
      state: 'disabled',
      lifecycle_epoch: sql`${appInstallations.lifecycle_epoch} + 1`,
      ...(version.protocol_version !== '0' ? {
        active_grant_snapshot_id: null,
        active_grant_snapshot_kind: null,
        grant_epoch: sql`${appInstallations.grant_epoch} + 1`,
      } : {}),
      disabled_at: now,
      updated_by_actor_type: actor.kind,
      updated_by_actor_id: actor.actor_id,
    }).where(and(eq(appInstallations.org_id, actor.org_id), eq(appInstallations.id, installation.id))).returning();
    if (!updated || !version) throw new Error('App disable update returned no row');
    await insertAppAudit(tx, actor, 'app.disable', installation.id, { state: 'active' }, {
      state: 'disabled',
      lifecycle_epoch: updated.lifecycle_epoch,
      grant_epoch: updated.grant_epoch,
      grant_revoked: version.protocol_version !== '0',
      data_preserved: true,
    });
    return { installation: updated, version, bindings, expiredActions };
  });
  for (const binding of disabled.bindings) {
    getIO()?.to(`org-members:${actor.org_id}`).emit('module:changed', {
      change: 'configured',
      installation_id: binding.module_installation_id,
      module_id: binding.module_id,
      enabled: false,
    });
  }
  await invalidateModuleCatalogCaches(actor.org_id);
  await announceExpiredModuleActions(actor, disabled.expiredActions);
  emitAppChange(actor.org_id, { change: 'disabled', installation_id: disabled.installation.id });
  return view(disabled.installation, disabled.version);
}

export async function enableAppInstallation(
  actor: ModuleActor,
  installationId: string,
  expectedLifecycleEpoch: number,
): Promise<AppInstallationView> {
  assertHumanManager(actor);
  const enabled = await db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    await acquireAppLock(tx, actor.org_id, installationId);
    const [installation] = await tx.select().from(appInstallations).where(and(
      eq(appInstallations.org_id, actor.org_id), eq(appInstallations.id, installationId),
    )).limit(1).for('update');
    if (!installation || !installation.active_version_id) throw new AppError('App installation not found', 'APP_NOT_FOUND', 404);
    if (installation.state !== 'disabled') throw new AppError('Only a disabled App can be enabled', 'APP_STATE_CONFLICT', 409);
    if (installation.lifecycle_epoch !== expectedLifecycleEpoch) throw new AppError('App lifecycle changed', 'APP_STALE', 409);
    const [version] = await tx.select().from(appVersions).where(and(
      eq(appVersions.org_id, actor.org_id), eq(appVersions.id, installation.active_version_id),
    )).limit(1);
    if (!version) throw new Error('App enable active version returned no row');
    if (version.protocol_version !== '0') {
      throw new AppError(
        'Connected Apps require a fresh review before re-enabling',
        'APP_REVIEW_REQUIRED',
        409,
      );
    }
    const bindings = await tx.select().from(appModuleBindings).where(and(
      eq(appModuleBindings.org_id, actor.org_id),
      eq(appModuleBindings.app_installation_id, installation.id),
      eq(appModuleBindings.app_version_id, installation.active_version_id),
    ));
    for (const binding of bindings) {
      await restartReminders(tx, actor.org_id, binding.module_installation_id);
      await tx.update(moduleInstallations).set({
        is_enabled: true,
        disabled_at: null,
        updated_by_actor_type: actor.kind,
        updated_by_actor_id: actor.actor_id,
      }).where(and(
        eq(moduleInstallations.org_id, actor.org_id),
        eq(moduleInstallations.id, binding.module_installation_id),
      ));
    }
    const [updated] = await tx.update(appInstallations).set({
      state: 'active',
      lifecycle_epoch: sql`${appInstallations.lifecycle_epoch} + 1`,
      disabled_at: null,
      updated_by_actor_type: actor.kind,
      updated_by_actor_id: actor.actor_id,
    }).where(and(eq(appInstallations.org_id, actor.org_id), eq(appInstallations.id, installation.id))).returning();
    if (!updated || !version) throw new Error('App enable update returned no row');
    await insertAppAudit(tx, actor, 'app.enable', installation.id, { state: 'disabled' }, {
      state: 'active', lifecycle_epoch: updated.lifecycle_epoch, data_preserved: true,
    });
    return { installation: updated, version, bindings };
  });
  for (const binding of enabled.bindings) {
    getIO()?.to(`org-members:${actor.org_id}`).emit('module:changed', {
      change: 'configured',
      installation_id: binding.module_installation_id,
      module_id: binding.module_id,
      enabled: true,
    });
  }
  await invalidateModuleCatalogCaches(actor.org_id);
  emitAppChange(actor.org_id, { change: 'enabled', installation_id: enabled.installation.id });
  return view(enabled.installation, enabled.version);
}

/**
 * Phase 5 deliberately has no destructive App uninstall. This explicit
 * refusal distinguishes a live dependency from the still-unresolved export /
 * retention decision and guarantees that neither case can cascade silently.
 */
export async function refuseAppUninstall(
  actor: ModuleActor,
  installationId: string,
  expectedLifecycleEpoch: number,
): Promise<never> {
  assertHumanManager(actor);
  return db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    await acquireAppLock(tx, actor.org_id, installationId);
    const [installation] = await tx.select().from(appInstallations).where(and(
      eq(appInstallations.org_id, actor.org_id),
      eq(appInstallations.id, installationId),
    )).limit(1).for('update');
    if (!installation) throw new AppError('App installation not found', 'APP_NOT_FOUND', 404);
    if (installation.lifecycle_epoch !== expectedLifecycleEpoch) {
      throw new AppError('App lifecycle changed', 'APP_STALE', 409);
    }

    const dependents = await tx.select({
      installation_id: appInstallations.id,
      app_id: appInstallations.app_id,
      state: appInstallations.state,
    }).from(appDependencyLocks).innerJoin(appInstallations, and(
      eq(appInstallations.org_id, appDependencyLocks.org_id),
      eq(appInstallations.id, appDependencyLocks.app_installation_id),
      eq(appInstallations.active_version_id, appDependencyLocks.app_version_id),
    )).where(and(
      eq(appDependencyLocks.org_id, actor.org_id),
      eq(appDependencyLocks.dependency_installation_id, installation.id),
      inArray(appInstallations.state, ['active', 'disabled']),
    )).orderBy(asc(appInstallations.app_id), asc(appInstallations.id));
    const uniqueDependents = [...new Map(
      dependents.map((dependent) => [dependent.installation_id, dependent]),
    ).values()];
    if (uniqueDependents.length > 0) {
      throw new AppError(
        'App cannot be uninstalled while another App depends on it',
        'APP_DEPENDENCY_IN_USE',
        409,
        {
          dependents: uniqueDependents.map((dependent) => ({
            installation_id: dependent.installation_id,
            app_id: dependent.app_id,
            state: dependent.state,
          })),
          cascaded: false,
        },
      );
    }
    throw new AppError(
      'App uninstall requires an explicit export and retention decision',
      'APP_UNINSTALL_REQUIRES_RETENTION_DECISION',
      409,
      { cascaded: false, data_preserved: true },
    );
  });
}

export async function listAppInstallations(actor: ModuleActor): Promise<AppInstallationView[]> {
  if (actor.kind !== 'human' || actor.role === 'guest') throw new AppError('Apps are unavailable', 'APP_ACCESS_DENIED', 403);
  const installations = await db.select().from(appInstallations)
    .where(eq(appInstallations.org_id, actor.org_id))
    .orderBy(asc(appInstallations.app_id));
  const versions = await db.select().from(appVersions)
    .where(eq(appVersions.org_id, actor.org_id))
    .orderBy(desc(appVersions.created_at), desc(appVersions.id));
  return installations.flatMap((installation) => {
    const candidates = versions.filter((version) => version.installation_id === installation.id);
    const selected = installation.active_version_id
      ? candidates.find((version) => version.id === installation.active_version_id)
      : candidates.find((version) => version.state === 'staged');
    return selected ? [view(installation, selected)] : [];
  });
}

export async function getAppInstallation(actor: ModuleActor, installationId: string): Promise<AppInstallationView> {
  const rows = await listAppInstallations(actor);
  const found = rows.find((row) => row.id === installationId);
  if (!found) throw new AppError('App installation not found', 'APP_NOT_FOUND', 404);
  return found;
}

export async function listActiveAppNavigation(actor: ModuleActor) {
  if (actor.kind === 'human' && actor.role === 'guest') return [];
  const rows = await db.select({
    installation: appInstallations,
    version: appVersions,
    binding: appModuleBindings,
    moduleInstallation: moduleInstallations,
  })
    .from(appInstallations)
    .innerJoin(appVersions, and(
      eq(appVersions.org_id, appInstallations.org_id),
      eq(appVersions.installation_id, appInstallations.id),
      eq(appVersions.id, appInstallations.active_version_id),
      eq(appVersions.state, 'active'),
    ))
    .innerJoin(appModuleBindings, and(
      eq(appModuleBindings.org_id, appInstallations.org_id),
      eq(appModuleBindings.app_installation_id, appInstallations.id),
      eq(appModuleBindings.app_version_id, appVersions.id),
    ))
    .innerJoin(moduleInstallations, and(
      eq(moduleInstallations.org_id, appModuleBindings.org_id),
      eq(moduleInstallations.id, appModuleBindings.module_installation_id),
      eq(moduleInstallations.is_enabled, true),
    ))
    .where(and(eq(appInstallations.org_id, actor.org_id), eq(appInstallations.state, 'active')))
    .orderBy(asc(appInstallations.app_id));
  return rows.flatMap(({ installation, version, binding, moduleInstallation }) => {
    if (!isDeftAppProtocolOperationSupported(version.protocol_version, 'route')) return [];
    const manifest = version.manifest as DeftAppManifestV0;
    return manifest.navigation.filter((item) => item.module_id === binding.module_id).map((item, navigationOrder) => ({
      app_installation_id: installation.id,
      app_id: installation.app_id,
      app_name: manifest.name,
      module_slug: moduleInstallation.slug,
      ...item,
      navigation_order: navigationOrder,
    }));
  });
}
