import { createHash } from 'node:crypto';
import { alias } from 'drizzle-orm/pg-core';
import { createAsyncAppAuthorityContentCache } from './app-authority-content-cache.js';
import {
  and,
  ilike,
  DrizzleQueryError,
  asc,
  desc,
  eq,
  gt,
  inArray,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import {
  auditLog,
  agentActions,
  agentEmployees,
  appModuleBindings,
  moduleInstallations,
  moduleMutationReceipts,
  moduleRecordRelations,
  moduleRecords,
  moduleRecordMerges,
  crossReferences,
  tasks,
  projects,
  moduleSavedViews,
  moduleVersions,
  orgMembers,
  resourceRelationEdges,
  resourceRelationSets,
  users,
} from '@deft/db/schema';
import {
  MODULE_LIMITS,
  ModuleActorSchema,
  ModuleRecordRestoreRequestSchema,
  ModuleArchiveListRequestSchema,
  ModuleDuplicateListRequestSchema,
  ModuleMergePreviewRequestSchema,
  ModuleMergeHistoryRequestSchema,
  ModuleMergeCommitRequestSchema,
  type ModuleMergePreviewRequest,
  ModuleImportPreviewRequestSchema,
  ModuleImportCommitRequestSchema,
  validateModuleRecordData,
  type ModuleImportPreviewRequest,
  ModuleRecordSummaryRequestSchema,
  ModuleRelatedLatestResponseSchema,
  ModuleFieldKeySchema,
  ModuleManifestDigestSchema,
  ModuleMutationResultSchema,
  ModuleRelationPatchSchema,
  ModuleSavedViewConfigSchema,
  ModuleRecordValidationError,
  canonicalSupportedModuleManifestJson,
  describeVersionNotHigher,
  getModuleOperationInputJsonSchema,
  isFirstPartyReservedId,
  isModuleRelativeDatePeriod,
  digestSupportedModuleManifest as digestModuleManifest,
  formatModuleRecordResourceId,
  parseSupportedDeftModuleManifest as parseDeftModuleManifest,
  parseModuleRecordResourceId,
  parseModuleRecordData,
  projectModuleRecordDisplayTitle,
  projectModuleRecordSearch,
  projectModuleRecordSearchWithoutManifest,
  moduleCollectionTitleFieldKey,
  validateModuleFieldValue,
  namedModuleOptions,
  type DeftModuleManifest as DeftModuleManifestV1,
  type ModuleActor,
  type ModuleRecord,
  type ModuleRecordFieldValue,
  type ModuleRecordArchiveRequest,
  type ModuleRecordCreateRequest,
  type ModuleRecordData,
  type ModuleRecordSearchRequest,
  type ModuleRecordQueryRequest,
  type ModuleRecordSummaryRequest,
  type ModuleRecordUpdateRequest,
  type ModuleSearchHit,
  type ModuleSavedView,
  type ModuleSavedViewConfig,
  type ModuleSavedViewCreateRequest,
  type ModuleSavedViewUpdateRequest,
  type ModuleRecordReference,
  type ModuleRelationGroup,
  type ModuleMemberGroup,
  type ModuleSummary,
  type ModuleFieldV2 as ModuleField,
  type ModuleMutationResult,
  type ModuleOperationName,
} from '@deft/shared/modules';
import {
  ModuleResourceRefV1Schema,
  type ModuleResourceRefV1,
} from '@deft/shared/resources';
import { db } from './db.js';
import { getIO } from '../socket.js';
import { getBundledModule, listBundledModules } from './bundled-modules.js';
import { cleanIssueLabel, describeRecordIssue, limitIssueLines } from '@deft/shared/module-issues';
import { isModuleError, ModuleError } from './module-errors.js';
import { assertBaseReadAccess, assertBaseWriteAccess, assertInstallationAccess, assertNotGuestLookup, assertRecordNotClosedToAgent, isAdmin, isAgentCaller } from './module-access-policy.js';
import { planModuleRecordMerge } from './module-merge-plan.js';
import { carryReminderMarks, restartReminders } from './app-date-reminder-marks.js';
import { APP_REMINDER_ACTION } from './app-reminder-action.js';
import { isGuestRole } from './people-visibility-sql.js';
import { visibleTaskCondition } from './task-visibility.js';
import { isAgentToolDisabled, stoppedAgentMessage } from './agent-tool-policy.js';
import { mayChangeRecords, NO_RECORD_CHANGES } from './agent-document-access.js';
import { logId } from './log-metadata.js';
import {
  markWorkIntentConvertedForAction,
  markWorkIntentsExpiredForActions,
} from './work-intents.js';

type AccessMode = 'read' | 'write';
type ModuleMutationOperation = 'create' | 'update' | 'archive';
export type ModuleMutationActionName =
  | 'module_record_create'
  | 'module_record_update'
  | 'module_record_archive';
export type ModuleAgentWriteActionName =
  | ModuleMutationActionName
  | 'module_record_task_link'
  | 'module_record_task_unlink';
export type ModuleDbExecutor = Pick<typeof db, 'select' | 'insert' | 'update' | 'execute'>;
type DbExecutor = ModuleDbExecutor;

type InstallationRow = typeof moduleInstallations.$inferSelect;
type VersionRow = typeof moduleVersions.$inferSelect;
type RecordRow = typeof moduleRecords.$inferSelect;
type RelationRow = typeof moduleRecordRelations.$inferSelect;
type SavedViewRow = typeof moduleSavedViews.$inferSelect;

type InstallationVersionRow = {
  installation: InstallationRow;
  version: VersionRow;
  manifest?: DeftModuleManifestV1 | null;
};

export type ModuleLifecyclePostCommit = {
  emit: () => void;
  invalidate: () => Promise<void>;
};

export type ModuleLifecycleTransactionResult = {
  row: InstallationVersionRow;
  manifest: DeftModuleManifestV1;
  postCommit: ModuleLifecyclePostCommit;
};

export type ModuleInstallationView = {
  id: string;
  slug: string;
  module_id: string;
  owning_app_installation_id: string | null;
  source: string;
  enabled: boolean;
  agent_access: 'none' | 'read' | 'write';
  active_version_id: string;
  manifest_digest: string;
  manifest: DeftModuleManifestV1;
  created_at: string;
  updated_at: string;
};

/** An app left out of the list because its stored file cannot be used: only what its installation row says. */
export type UnreadableModuleView = Pick<ModuleInstallationView, 'id' | 'slug' | 'module_id' | 'source' | 'enabled'>;

export type BundledModuleView = {
  slug: string;
  module_id: string;
  name: string;
  description?: string;
  icon?: string;
  version: string;
  installed: boolean;
  installed_version?: string;
  update_available: boolean;
  /** For owners and admins: the deleted installation of this app that can still be brought back. */
  recently_deleted?: { id: string };
};

export type ModuleRecordPage = {
  /** Every record that fits, on this page or not. Only counted for an agent's tool. */
  total?: number;
  records: ModuleRecord[];
  next_cursor: string | null;
};

function validatedActor(value: ModuleActor): ModuleActor {
  return ModuleActorSchema.parse(value);
}

function actorMetadata(actor: ModuleActor): { type: string; id: string } {
  return { type: actor.kind, id: actor.actor_id };
}

function assertLifecycleAccess(actor: ModuleActor): void {
  assertBaseWriteAccess(actor);
  if (!isAdmin(actor)) {
    throw new ModuleError('Only workspace owners and admins can manage apps', 'MODULE_ACCESS_DENIED', 403);
  }
}

/**
 * Lifecycle authority is re-read under a row lock inside the mutation
 * transaction. The role carried by an authenticated request is a useful
 * preflight only: it may be stale by the time an uploaded manifest has been
 * parsed or an installation lock becomes available.
 *
 * Keep this as the first row lock taken by every human lifecycle mutation.
 * Role changes then serialize before installation and record locks instead of
 * leaving a demotion/disable TOCTOU window.
 * Informational readers can explicitly use a shared lock: they retain the same
 * revocation fence without serializing compatible current-authority readers.
 */
export async function assertCurrentModuleManagerWithExecutor(
  executor: DbExecutor,
  actor: ModuleActor,
  membershipLock: 'update' | 'share' = 'update',
): Promise<void> {
  assertLifecycleAccess(actor);
  if (actor.kind !== 'human') {
    throw new ModuleError(
      'Only workspace owners and admins can manage apps',
      'MODULE_ACCESS_DENIED',
      403,
    );
  }

  const [membership] = await executor
    .select({
      id: orgMembers.id,
      role: orgMembers.role,
      is_active: orgMembers.is_active,
    })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.org_id, actor.org_id),
      eq(orgMembers.user_id, actor.actor_id),
    ))
    .limit(1)
    .for(membershipLock);

  if (
    !membership
    || !membership.is_active
    || (membership.role !== 'owner' && membership.role !== 'admin')
  ) {
    throw new ModuleError(
      'Only active workspace owners and admins can manage apps',
      'MODULE_ACCESS_DENIED',
      403,
    );
  }
}

/**
 * Revalidate an employee actor under a row lock in the mutation transaction.
 * Adapter checks are intentionally insufficient here: an admin can pause,
 * delete, mark unhealthy, or disable a tool after adapter preflight but before
 * ModuleService reaches its write. Holding this row through commit gives that
 * policy change and the mutation a single, deterministic order.
 */
export async function assertAgentModuleMutationPolicyWithExecutor(
  executor: DbExecutor,
  actor: ModuleActor,
  operation: ModuleAgentWriteActionName,
): Promise<{ trustLevel: 'conservative' | 'standard' | 'autonomous' } | null> {
  if (actor.kind !== 'agent_employee') return null;

  const [employee] = await executor
    .select({
      id: agentEmployees.id,
      org_id: agentEmployees.org_id,
      trust_level: agentEmployees.trust_level,
      disabled_tools: agentEmployees.disabled_tools,
      unhealthy: agentEmployees.unhealthy,
      unhealthy_reason: agentEmployees.unhealthy_reason,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
      runtime_kind: agentEmployees.runtime_kind,
    })
    .from(agentEmployees)
    .where(eq(agentEmployees.id, actor.actor_id))
    .limit(1)
    .for('update');

  const operational = employee
    && employee.org_id === actor.org_id
    && employee.is_active
    && (!employee.is_deleted || employee.runtime_kind === 'defty_system');
  if (!operational) {
    throw new ModuleError(
      'Agent employee is inactive, deleted, or outside this organization',
      'MODULE_ACCESS_DENIED',
      403,
    );
  }
  if (employee.unhealthy) {
    throw new ModuleError(
      stoppedAgentMessage(employee.unhealthy_reason),
      'MODULE_ACCESS_DENIED',
      403,
    );
  }

  if (isAgentToolDisabled(employee.disabled_tools, operation)) {
    throw new ModuleError(
      `Tool '${operation}' is disabled for this agent employee`,
      'MODULE_ACCESS_DENIED',
      403,
    );
  }
  // The tool asked this of the key it was called with. Asked again here, a plan step and a proposal that waited
  // follow what the agent's keys allow now.
  if (!await mayChangeRecords(executor, actor.org_id, actor.actor_id)) {
    throw new ModuleError(NO_RECORD_CHANGES, 'MODULE_SCOPE_REQUIRED', 403);
  }
  return { trustLevel: employee.trust_level as 'conservative' | 'standard' | 'autonomous' };
}

/** What an app is called where its stored file is not checked: the name in it when that can be shown and typed, else the slug. */
export function storedModuleName(manifest: unknown, slug: string): string {
  const name = manifest && typeof manifest === 'object' ? (manifest as Record<string, unknown>).name : undefined;
  const text = typeof name === 'string' ? name.trim() : '';
  return text && text.length <= 200 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) ? text : slug;
}

/** What an approval card calls a record that has no title, or whose app was deleted. */
export const untitledRecordName = (recordId: string): string => `App record ${recordId.slice(0, 8)}`;

function installationJoinCondition() {
  return and(
    eq(moduleVersions.org_id, moduleInstallations.org_id),
    eq(moduleVersions.installation_id, moduleInstallations.id),
    eq(moduleVersions.is_active, true),
  );
}

/** The errors verifyManifest threw. Each keeps its own type, which the callers' answers depend on. */
const unreadableAppFileErrors = new WeakSet<object>();

/** Whether this very error says that a stored app file cannot be read or does not match its digest. */
export function isUnreadableAppFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && unreadableAppFileErrors.has(error);
}

const verifiedModuleManifestCache = createAsyncAppAuthorityContentCache<DeftModuleManifestV1>({
  maxEntries: 64,
  maxBytes: 16 * 1024 * 1024,
});

/** It asks the database nothing, so no database error is ever marked as an unreadable file. */
export async function verifyManifest(version: VersionRow): Promise<DeftModuleManifestV1> {
  try {
    return await verifiedModuleManifestCache(
      { org_id: version.org_id, app_version_id: version.id },
      { id: version.id, manifest: version.manifest, manifest_digest: version.manifest_digest },
      async () => {
        const manifest = parseDeftModuleManifest(version.manifest);
        const computed = await digestModuleManifest(manifest);
        if (computed !== version.manifest_digest) {
          throw new Error(`Module manifest digest mismatch for version ${version.id}`);
        }
        return manifest;
      },
    );
  } catch (error) {
    if (typeof error === 'object' && error !== null) unreadableAppFileErrors.add(error);
    throw error;
  }
}

/** Installations already reported as having an unreadable stored app file. */
const unreadableAppFilesReported = new Set<string>();

/** Says once per installation, never with the file itself, that its stored
 * app file could not be used: its records are named from their data and are
 * left out of search results until the app is updated. */
function reportUnreadableAppFile(installationId: string): void {
  if (unreadableAppFilesReported.has(installationId)) return;
  unreadableAppFilesReported.add(installationId);
  console.warn(`[modules] the stored app file of installation ${logId(installationId)} could not be used; `
    + 'its records are named from their data and left out of search until the app is updated');
}

/** The stored app file, or null, said once in the log, when it cannot be read or does not match its digest. It asks
 * the database nothing, so a database error is never taken for a damaged file. */
async function readableManifest(version: VersionRow): Promise<DeftModuleManifestV1 | null> {
  const manifest = await verifyManifest(version).catch(() => null);
  if (!manifest) reportUnreadableAppFile(version.installation_id);
  return manifest;
}

/** Gives records saved with an empty search title their default title once
 * (moduleCollectionTitleFieldKey), keeping revision and last edit; skips one
 * an edit or App update saved meanwhile. A record whose app's stored file
 * cannot be read is named from its data (projectModuleRecordSearchWithoutManifest).
 * Returns how many it updated. */
export async function backfillDefaultModuleRecordSearch(batchSize = 500): Promise<number> {
  const manifests = new Map<string, DeftModuleManifestV1 | null>();
  let afterId = '';
  let updated = 0;
  for (;;) {
    const rows = await db.select({ record: moduleRecords, version: moduleVersions })
      .from(moduleRecords)
      .innerJoin(moduleInstallations, and(
        eq(moduleInstallations.org_id, moduleRecords.org_id),
        eq(moduleInstallations.id, moduleRecords.installation_id),
      ))
      .innerJoin(moduleVersions, installationJoinCondition())
      .where(and(eq(moduleRecords.search_title, ''), gt(moduleRecords.id, afterId)))
      .orderBy(asc(moduleRecords.id))
      .limit(batchSize);
    if (rows.length === 0) return updated;
    for (const { record, version } of rows) {
      // A record not yet checked against the active version is left to the App update that does.
      if (record.validated_version_id !== version.id) continue;
      if (!manifests.has(version.id)) manifests.set(version.id, await verifyManifest(version).catch(() => null));
      const manifest = manifests.get(version.id);
      let projection: ReturnType<typeof projectModuleRecordSearch> = null;
      try {
        if (manifest) {
          projection = projectModuleRecordSearch(manifest, record.collection_key, record.data);
        } else {
          reportUnreadableAppFile(version.installation_id);
          projection = projectModuleRecordSearchWithoutManifest(record.data);
        }
      } catch {
        // A record the active version no longer fits keeps its empty title until it is edited.
      }
      if (!projection?.title) continue;
      const saved = await db.update(moduleRecords).set({
        search_title: projection.title,
        search_subtitle: projection.subtitle,
        search_text: projection.text,
        updated_at: record.updated_at,
      }).where(and(
        eq(moduleRecords.org_id, record.org_id),
        eq(moduleRecords.id, record.id),
        eq(moduleRecords.revision, record.revision),
        eq(moduleRecords.validated_version_id, version.id),
        eq(moduleRecords.search_title, ''),
      )).returning({ id: moduleRecords.id });
      updated += saved.length;
    }
    afterId = rows[rows.length - 1]!.record.id;
  }
}

async function findInstallation(
  executor: DbExecutor,
  actor: ModuleActor,
  identifier: { slug?: string; moduleId?: string; installationId?: string },
  mode: AccessMode,
  options?: { allowDisabledForAdmin?: boolean; lock?: boolean; allowUnusableStoredFile?: boolean },
): Promise<InstallationVersionRow & { manifest: DeftModuleManifestV1 | null }> {
  assertNotGuestLookup(actor);
  // An app update replaces the stored file, so it is the way to repair one that can no longer be used: the update
  // path asks to go on past it (and treats it as declaring nothing), and an export only leaves its names out. Every
  // other caller still refuses it.
  const checkStoredFile = async (version: VersionRow, installationId: string): Promise<DeftModuleManifestV1 | null> => {
    if (!options?.allowUnusableStoredFile) {
      return verifyManifest(version);
    }
    return verifyManifest(version).catch(() => {
      reportUnreadableAppFile(installationId);
      return null;
    });
  };
  const identityConditions: SQL[] = [];
  if (identifier.slug) identityConditions.push(eq(moduleInstallations.slug, identifier.slug));
  if (identifier.moduleId) identityConditions.push(eq(moduleInstallations.module_id, identifier.moduleId));
  if (identifier.installationId) identityConditions.push(eq(moduleInstallations.id, identifier.installationId));
  if (identityConditions.length !== 1) throw new Error('Exactly one app identifier is required');

  if (options?.lock) {
    // Lock the stable installation identity before reading its active version.
    // A joined SELECT ... FOR UPDATE can take its snapshot before a concurrent
    // upgrade commits, then re-check the old version as inactive without being
    // able to see the newly inserted active version and falsely return 404.
    let installationQuery = executor
      .select()
      .from(moduleInstallations)
      .where(and(
        eq(moduleInstallations.org_id, actor.org_id),
        eq(moduleInstallations.is_deleted, false),
        identityConditions[0],
      ))
      .limit(1);
    if ('for' in installationQuery) {
      installationQuery = (installationQuery as typeof installationQuery & {
        for: (strength: 'update') => typeof installationQuery;
      }).for('update');
    }
    const [installation] = await installationQuery;
    if (!installation) throw new ModuleError('App not found', 'MODULE_NOT_FOUND', 404);
    if (identifier.installationId) assertRecordNotClosedToAgent(actor, installation);
    assertInstallationAccess(actor, installation, mode, options);

    const [version] = await executor
      .select()
      .from(moduleVersions)
      .where(and(
        eq(moduleVersions.org_id, actor.org_id),
        eq(moduleVersions.installation_id, installation.id),
        eq(moduleVersions.is_active, true),
      ))
      .limit(1);
    if (!version) throw new ModuleError('App has no active version', 'MODULE_NOT_FOUND', 404);
    const manifest = await checkStoredFile(version, installation.id);
    return { installation, version, manifest };
  }

  let query = executor
    .select({ installation: moduleInstallations, version: moduleVersions })
    .from(moduleInstallations)
    .innerJoin(moduleVersions, installationJoinCondition())
    .where(and(
      eq(moduleInstallations.org_id, actor.org_id),
      eq(moduleInstallations.is_deleted, false),
      identityConditions[0],
    ))
    .limit(1);

  const [row] = await query;
  if (!row) throw new ModuleError('App not found', 'MODULE_NOT_FOUND', 404);
  // Only the installation of a record already found is asked for by its own id.
  if (identifier.installationId) assertRecordNotClosedToAgent(actor, row.installation);
  assertInstallationAccess(actor, row.installation, mode, options);
  const manifest = await checkStoredFile(row.version, row.installation.id);
  return { ...row, manifest };
}

function toIso(value: Date): string {
  return value.toISOString();
}

function compareSemver(left: string, right: string): number {
  const parse = (value: string) => {
    const withoutBuild = value.split('+', 1)[0]!;
    const prereleaseStart = withoutBuild.indexOf('-');
    const core = prereleaseStart === -1 ? withoutBuild : withoutBuild.slice(0, prereleaseStart);
    const prerelease = prereleaseStart === -1 ? undefined : withoutBuild.slice(prereleaseStart + 1);
    return {
      core: core!.split('.').map(Number),
      prerelease: prerelease?.split('.') ?? [],
    };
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

function toInstallationView(
  row: InstallationVersionRow,
  manifest: DeftModuleManifestV1,
  owningAppInstallationId: string | null,
): ModuleInstallationView {
  return {
    id: row.installation.id,
    slug: row.installation.slug,
    module_id: row.installation.module_id,
    owning_app_installation_id: owningAppInstallationId,
    source: row.installation.source,
    enabled: row.installation.is_enabled,
    agent_access: row.installation.agent_access,
    active_version_id: row.version.id,
    manifest_digest: row.version.manifest_digest,
    manifest,
    created_at: toIso(row.installation.created_at),
    updated_at: toIso(row.installation.updated_at),
  };
}

async function owningAppsByModuleInstallation(
  executor: Pick<typeof db, 'select'>,
  orgId: string,
  installationIds: readonly string[],
): Promise<Map<string, string>> {
  if (installationIds.length === 0) return new Map();
  const bindings = await executor.select({
    module_installation_id: appModuleBindings.module_installation_id,
    app_installation_id: appModuleBindings.app_installation_id,
  }).from(appModuleBindings).where(and(
    eq(appModuleBindings.org_id, orgId),
    inArray(appModuleBindings.module_installation_id, [...installationIds]),
  ));
  return new Map(bindings.map((binding) => [
    binding.module_installation_id,
    binding.app_installation_id,
  ]));
}

/**
 * Canonical module write-access preflight for integrations that persist
 * generic edges around a module record. Keeping this in ModuleService means
 * every module-backed write shares enabled/guest/MCP-scope/agent-access
 * semantics, while the caller can hold the installation lock through its own
 * transaction.
 */
export async function requireModuleInstallationWriteAccessWithExecutor(
  executor: ModuleDbExecutor,
  actorValue: ModuleActor,
  identifier: { slug?: string; moduleId?: string; installationId?: string },
  options?: { allowDisabledForAdmin?: boolean },
): Promise<ModuleInstallationView> {
  const actor = validatedActor(actorValue);
  const row = await findInstallation(executor, actor, identifier, 'write', { ...options, lock: true });
  const owners = await owningAppsByModuleInstallation(executor, actor.org_id, [row.installation.id]);
  return toInstallationView(
    row,
    await verifyManifest(row.version),
    owners.get(row.installation.id) ?? null,
  );
}

function recordDigest(data: ModuleRecordData): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(stableValue(data))).digest('hex')}`;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableValue(item)]),
    );
  }
  return value;
}

export function moduleMutationInputDigest(
  operation: ModuleMutationOperation,
  value: Record<string, unknown>,
): string {
  const { idempotency_key: _idempotencyKey, ...withoutKey } = value;
  const canonical = operation === 'update'
    ? {
        ...withoutKey,
        patch: withoutKey.patch ?? {},
        unset_fields: withoutKey.unset_fields ?? [],
        relations: withoutKey.relations ?? {},
      }
    : operation === 'create'
      ? (() => {
          const { relations, ...legacyCompatible } = withoutKey;
          return relations
            && typeof relations === 'object'
            && Object.keys(relations as Record<string, unknown>).length > 0
            ? { ...legacyCompatible, relations }
            : legacyCompatible;
        })()
      : withoutKey;
  return `sha256:${createHash('sha256').update(JSON.stringify(stableValue(canonical))).digest('hex')}`;
}

export function moduleIdempotencyDigest(actorValue: ModuleActor, rawKey: string): string {
  const actor = validatedActor(actorValue);
  return `sha256:${createHash('sha256')
    .update(`${actor.org_id}\u0000${actor.kind}\u0000${actor.actor_id}\u0000${rawKey}`)
    .digest('hex')}`;
}

function toRecord(
  row: RecordRow,
  installation: InstallationRow,
  version: VersionRow,
): ModuleRecord {
  return {
    resource_id: formatModuleRecordResourceId(row.id),
    id: row.id,
    installation_id: installation.id,
    module_id: installation.module_id,
    collection_key: row.collection_key,
    manifest_digest: version.manifest_digest,
    data: row.data as ModuleRecordData,
    relations: [],
    members: [],
    revision: row.revision,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    archived_at: row.deleted_at ? toIso(row.deleted_at) : null,
  };
}

export function toModuleMutationResult(
  record: ModuleRecord,
  options: { replayed: boolean; changedFields: string[] },
): ModuleMutationResult {
  return {
    resource_id: record.resource_id,
    record_id: record.id,
    installation_id: record.installation_id,
    module_id: record.module_id,
    collection_key: record.collection_key,
    manifest_digest: record.manifest_digest,
    revision: record.revision,
    archived: record.archived_at !== null,
    changed_fields: [...new Set(options.changedFields)].sort(),
    replayed: options.replayed,
  };
}

export async function insertAudit(
  executor: DbExecutor,
  actor: ModuleActor,
  values: {
    action: string;
    entityType: 'module_installation' | 'module_record';
    entityId: string;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const identity = actorMetadata(actor);
  const actorProvenance = {
    source: actor.source,
    ...('action_id' in actor && actor.action_id ? { action_id: actor.action_id } : {}),
    ...('conversation_id' in actor && actor.conversation_id
      ? { conversation_id: actor.conversation_id }
      : {}),
  };
  await executor.insert(auditLog).values({
    org_id: actor.org_id,
    actor_type: identity.type,
    actor_id: identity.id,
    action: values.action,
    entity_type: values.entityType,
    entity_id: values.entityId,
    before_state: values.before ?? null,
    after_state: values.after ?? null,
    metadata: { ...actorProvenance, ...(values.metadata ?? {}) },
  });
}

export function emitModuleChange(orgId: string, payload: Record<string, unknown>): void {
  getIO()?.to(`org-members:${orgId}`).emit('module:changed', payload);
}

export function emitRecordChange(orgId: string, payload: Record<string, unknown>): void {
  getIO()?.to(`org-members:${orgId}`).emit('module:record:changed', payload);
}

export async function invalidateModuleCatalogCaches(orgId: string): Promise<void> {
  try {
    const employees = await db
      .select({ id: agentEmployees.id })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.org_id, orgId),
        eq(agentEmployees.is_deleted, false),
      ));
    const { invalidatePlatformContextCacheFor } = await import('./mcp-tools/context.js');
    for (const employee of employees) invalidatePlatformContextCacheFor(employee.id);
  } catch (error) {
    console.warn('[modules] failed to invalidate agent catalog caches:');
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { offset?: unknown };
    if (!Number.isInteger(parsed.offset) || Number(parsed.offset) < 0 || Number(parsed.offset) > 1_000_000) {
      throw new Error('invalid offset');
    }
    return Number(parsed.offset);
  } catch {
    throw new ModuleError('Invalid page cursor', 'MODULE_VALIDATION_ERROR', 400);
  }
}

const MISFIT_TITLES_NAMED = 5;
const MISFIT_DETAIL_LIMIT = 20;

type MisfitGroup = { collection: string; field: string; code: string; count: number; titles: string[] };
type MisfitDetail = {
  record_id: string;
  collection_key: string;
  title: string;
  problems: Array<{ field: string | null; code: string }>;
};

function misfitProblem(code: string): string {
  switch (code) {
    case 'required': return 'now required, but empty in';
    case 'unknown_field': return 'removed, but still has a value in';
    case 'invalid_value': return 'has a value the new version does not allow in';
    case 'invalid_type': return 'has a value of a different type in';
    case 'record_too_large': return 'too large in';
    default: return 'does not fit in';
  }
}

/** "Dana" and "Sam"; "Dana", "Sam" and 3 more; or "7 records" once the names run out. */
function describeMisfitRecords(titles: string[], count: number): string {
  const quoted = titles.map((title) => `"${title}"`);
  if (quoted.length === 0) return `${count} ${count === 1 ? 'record' : 'records'}`;
  const rest = count - quoted.length;
  if (rest > 0) return `${quoted.join(', ')} and ${rest} more`;
  if (quoted.length === 1) return quoted[0]!;
  return `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
}

/**
 * Collects the records an upgrade would refuse, as it checks them, so the
 * refusal can name them. Work per record is constant: each group keeps a
 * count and at most five titles, and at most 20 records are kept in detail.
 */
class RecordMisfits {
  count = 0;
  private readonly groups = new Map<string, MisfitGroup>();
  private readonly details: MisfitDetail[] = [];
  private readonly previous: DeftModuleManifestV1 | null;

  constructor(previousValue: unknown, private readonly next: DeftModuleManifestV1) {
    let previous: DeftModuleManifestV1 | null = null;
    try {
      previous = parseDeftModuleManifest(previousValue);
    } catch {
      previous = null;
    }
    this.previous = previous;
  }

  add(record: { id: string; collection_key: string; data: unknown }, error: ModuleRecordValidationError): void {
    this.count += 1;
    const nextCollection = this.next.collections.find((item) => item.key === record.collection_key);
    const previousCollection = this.previous?.collections.find((item) => item.key === record.collection_key);
    const title = misfitTitle(previousCollection ?? nextCollection, record.data, record.id);
    const collectionName = cleanIssueLabel(nextCollection?.name ?? previousCollection?.name ?? record.collection_key)
      ?? record.collection_key;
    for (const issue of error.issues) {
      const key = `${record.collection_key}|${issue.field ?? ''}|${issue.code}`;
      let group = this.groups.get(key);
      if (!group) {
        const field = issue.field
          ? (nextCollection?.fields.find((item) => item.key === issue.field)
            ?? previousCollection?.fields.find((item) => item.key === issue.field))?.label ?? issue.field
          : 'Record';
        group = { collection: collectionName, field: cleanIssueLabel(field) ?? 'Record', code: issue.code, count: 0, titles: [] };
        this.groups.set(key, group);
      }
      group.count += 1;
      if (group.titles.length < MISFIT_TITLES_NAMED) group.titles.push(title);
    }
    if (this.details.length < MISFIT_DETAIL_LIMIT) {
      this.details.push({
        record_id: record.id,
        collection_key: record.collection_key,
        title,
        problems: error.issues.map((issue) => ({ field: issue.field, code: issue.code })),
      });
    }
  }

  /** One plain line per record type, field and problem, naming five records in all. */
  error(): ModuleError {
    let budget = MISFIT_TITLES_NAMED;
    const lines = [...this.groups.values()].map((group) => {
      const shown = group.titles.slice(0, budget);
      budget -= shown.length;
      // A record type the new version removed: its records have nowhere to go.
      if (group.code === 'invalid_collection') {
        const records = describeMisfitRecords(shown, group.count);
        const held = shown.length === 0 ? records : `the ${group.count === 1 ? 'record' : 'records'} ${records}`;
        return `${group.collection}: record type removed, but it still holds ${held}`;
      }
      return `${group.collection} → ${group.field}: ${misfitProblem(group.code)} ${describeMisfitRecords(shown, group.count)}`;
    });
    const readable = limitIssueLines(lines);
    return new ModuleError(readable.join('\n'), 'MODULE_VALIDATION_ERROR', 400, {
      lines: readable,
      record_count: this.count,
      records: this.details,
    });
  }
}

function misfitTitle(
  collection: DeftModuleManifestV1['collections'][number] | undefined,
  data: unknown,
  recordId: string,
): string {
  const key = collection ? moduleCollectionTitleFieldKey(collection) : undefined;
  const value = key && data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : undefined;
  const text = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return cleanIssueLabel(text, 60) ?? `Record ${recordId.slice(0, 8)}`;
}

function validationError(error: ModuleRecordValidationError): ModuleError {
  return new ModuleError(
    'The record data is invalid',
    'MODULE_VALIDATION_ERROR',
    400,
    { issues: error.issues },
  );
}

async function acquireMutationKeyLock(
  executor: DbExecutor,
  actor: ModuleActor,
  operation: ModuleMutationOperation,
  idempotencyKey: string,
): Promise<void> {
  const lockKey = `${operation}:${moduleIdempotencyDigest(actor, idempotencyKey)}`;
  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
}

export async function acquireModuleInstallLocks(
  executor: DbExecutor,
  orgId: string,
  moduleId: string,
  slug: string,
): Promise<void> {
  const lockKeys = [
    `module-install:id:${orgId}:${moduleId}`,
    `module-install:slug:${orgId}:${slug}`,
  ].sort();
  for (const lockKey of lockKeys) {
    await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  }
}

async function findMutationReplay(
  executor: DbExecutor,
  actor: ModuleActor,
  operation: ModuleMutationOperation,
  idempotencyKey: string,
  inputDigest: string,
  expectedInstallationId?: string,
): Promise<ModuleMutationResult | null> {
  assertNotGuestLookup(actor);
  const [receipt] = await executor
    .select()
    .from(moduleMutationReceipts)
    .where(and(
      eq(moduleMutationReceipts.org_id, actor.org_id),
      eq(moduleMutationReceipts.actor_type, actor.kind),
      eq(moduleMutationReceipts.actor_id, actor.actor_id),
      eq(moduleMutationReceipts.operation, operation),
      eq(moduleMutationReceipts.idempotency_key, moduleIdempotencyDigest(actor, idempotencyKey)),
    ))
    .limit(1);
  if (!receipt) return null;
  if (receipt.input_digest !== inputDigest) {
    throw new ModuleError(
      'Idempotency key was already used for a different app record change',
      'MODULE_IDEMPOTENCY_CONFLICT',
      409,
    );
  }
  if (expectedInstallationId && receipt.installation_id !== expectedInstallationId) {
    throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  }

  const [record] = await executor
    .select({
      id: moduleRecords.id,
      installation_id: moduleRecords.installation_id,
      collection_key: moduleRecords.collection_key,
    })
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.id, receipt.record_id),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.installation_id, receipt.installation_id),
    ))
    .limit(1);
  if (!record) throw new Error(`Mutation receipt ${receipt.id} references a missing record`);
  const installation = await findInstallation(
    executor,
    actor,
    { installationId: receipt.installation_id },
    'write',
    { lock: true },
  );
  return {
    resource_id: formatModuleRecordResourceId(record.id),
    record_id: record.id,
    installation_id: record.installation_id,
    module_id: installation.installation.module_id,
    collection_key: record.collection_key,
    manifest_digest: receipt.result_manifest_digest as ModuleMutationResult['manifest_digest'],
    revision: receipt.result_revision,
    archived: receipt.result_archived,
    changed_fields: receipt.changed_fields,
    replayed: true,
  };
}

async function assertMutationIdempotencyAvailable(
  executor: DbExecutor,
  actor: ModuleActor,
  operation: ModuleMutationOperation,
  input: { idempotency_key?: string },
): Promise<void> {
  assertNotGuestLookup(actor);
  if (!input.idempotency_key) return;
  const [receipt] = await executor
    .select({ input_digest: moduleMutationReceipts.input_digest })
    .from(moduleMutationReceipts)
    .where(and(
      eq(moduleMutationReceipts.org_id, actor.org_id),
      eq(moduleMutationReceipts.actor_type, actor.kind),
      eq(moduleMutationReceipts.actor_id, actor.actor_id),
      eq(moduleMutationReceipts.operation, operation),
      eq(
        moduleMutationReceipts.idempotency_key,
        moduleIdempotencyDigest(actor, input.idempotency_key),
      ),
    ))
    .limit(1);
  if (receipt && receipt.input_digest !== moduleMutationInputDigest(operation, input as Record<string, unknown>)) {
    throw new ModuleError(
      'Idempotency key was already used for a different app record change',
      'MODULE_IDEMPOTENCY_CONFLICT',
      409,
    );
  }
}

async function insertMutationReceipt(
  executor: DbExecutor,
  actor: ModuleActor,
  values: {
    operation: ModuleMutationOperation;
    idempotencyKey?: string;
    inputDigest?: string;
    record: ModuleRecord;
    changedFields: string[];
  },
): Promise<void> {
  if (!values.idempotencyKey || !values.inputDigest) return;
  await executor.insert(moduleMutationReceipts).values({
    org_id: actor.org_id,
    installation_id: values.record.installation_id,
    agent_action_id: 'action_id' in actor ? (actor.action_id ?? null) : null,
    actor_type: actor.kind,
    actor_id: actor.actor_id,
    operation: values.operation,
    idempotency_key: moduleIdempotencyDigest(actor, values.idempotencyKey),
    input_digest: values.inputDigest,
    record_id: values.record.id,
    result_revision: values.record.revision,
    result_manifest_digest: values.record.manifest_digest,
    result_archived: values.record.archived_at !== null,
    changed_fields: [...new Set(values.changedFields)].sort(),
  });
}

/**
 * Recover a mutation that committed atomically in ModuleService even if the
 * process died before its broader agent_actions row was stamped. This lookup
 * deliberately bypasses current module/employee policy: it never performs a
 * write, and only reports an already-committed PII-free outcome.
 */
type RecoveredModuleMutation = {
  mutation: ModuleMutationResult;
  idempotencyDigest: string;
  inputDigest: string;
};

async function recoverModuleMutationByAgentActionIdWith(
  executor: DbExecutor,
  orgId: string,
  actionId: string,
): Promise<RecoveredModuleMutation | null> {
  const [row] = await executor
    .select({
      receipt: moduleMutationReceipts,
      module_id: moduleInstallations.module_id,
      collection_key: moduleRecords.collection_key,
    })
    .from(moduleMutationReceipts)
    .innerJoin(moduleRecords, and(
      eq(moduleRecords.org_id, moduleMutationReceipts.org_id),
      eq(moduleRecords.installation_id, moduleMutationReceipts.installation_id),
      eq(moduleRecords.id, moduleMutationReceipts.record_id),
    ))
    .innerJoin(moduleInstallations, and(
      eq(moduleInstallations.org_id, moduleMutationReceipts.org_id),
      eq(moduleInstallations.id, moduleMutationReceipts.installation_id),
    ))
    .where(and(
      eq(moduleMutationReceipts.org_id, orgId),
      eq(moduleMutationReceipts.agent_action_id, actionId),
    ))
    .limit(1);
  if (!row) return null;
  return {
    mutation: ModuleMutationResultSchema.parse({
      resource_id: formatModuleRecordResourceId(row.receipt.record_id),
      record_id: row.receipt.record_id,
      installation_id: row.receipt.installation_id,
      module_id: row.module_id,
      collection_key: row.collection_key,
      manifest_digest: row.receipt.result_manifest_digest,
      revision: row.receipt.result_revision,
      archived: row.receipt.result_archived,
      changed_fields: row.receipt.changed_fields,
      replayed: true,
    }),
    idempotencyDigest: row.receipt.idempotency_key,
    inputDigest: row.receipt.input_digest,
  };
}

export async function recoverModuleMutationByAgentActionId(
  orgId: string,
  actionId: string,
): Promise<RecoveredModuleMutation | null> {
  return recoverModuleMutationByAgentActionIdWith(db, orgId, actionId);
}

function parseRecordData(
  manifest: DeftModuleManifestV1,
  collectionKey: string,
  data: unknown,
  /** An agent's tool reads the refusal: it is told where a member id comes from. */
  options: { forAgent?: boolean } = {},
): ModuleRecordData {
  try {
    return parseModuleRecordData(manifest, collectionKey, data);
  } catch (error) {
    if (!(error instanceof ModuleRecordValidationError)) throw error;
    if (!options.forAgent) throw validationError(error);
    const people = new Set(collectionFor(manifest, collectionKey).fields.flatMap((field) => field.type === 'member' ? [field.key] : []));
    throw validationError(new ModuleRecordValidationError(error.issues.map((issue) => issue.field !== null && people.has(issue.field)
      ? { ...issue, message: `${issue.message}. ${WHERE_A_MEMBER_ID_COMES_FROM}` } : issue)));
  }
}

const WHERE_A_MEMBER_ID_COMES_FROM = 'A person field takes a member id from member_list, not a name.';

async function assertMemberFieldsValid(
  executor: DbExecutor,
  orgId: string,
  manifest: DeftModuleManifestV1,
  collectionKey: string,
  data: ModuleRecordData,
  /**
   * For a record already stored (an App update re-checks them all; an edit
   * checks the one record): the people each member field already named, by
   * field key. A person who has left keeps their inactive membership row and
   * may stay named in that same field, as history. A new or moved reference
   * still needs an active member, and anyone never a member of this workspace
   * is still refused. A guest is kept the same way and can't be newly chosen
   * (an AI employee can). `keptGuestIdsByField` keeps guests alone, for a
   * merge. `appUpdate` words the refusal for an App update.
   */
  options: {
    keptMemberIdsByField?: ReadonlyMap<string, ReadonlySet<string>>;
    keptGuestIdsByField?: ReadonlyMap<string, ReadonlySet<string>>;
    appUpdate?: boolean;
    /** An agent's tool reads the refusal: it is told where a member id comes from. */
    forAgent?: boolean;
  } = {},
): Promise<void> {
  const references: Array<{ id: string; fieldKey: string }> = [];
  for (const field of collectionFor(manifest, collectionKey).fields) {
    if (field.type !== 'member') continue;
    const value = data[field.key];
    if (typeof value === 'string') references.push({ id: value, fieldKey: field.key });
    if (Array.isArray(value)) value.forEach((id) => references.push({ id, fieldKey: field.key }));
  }
  if (references.length === 0) return;

  const requested = [...new Set(references.map((reference) => reference.id))];
  const members = await executor
    .select({ user_id: orgMembers.user_id, is_active: orgMembers.is_active, role: orgMembers.role })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.org_id, orgId),
      inArray(orgMembers.user_id, requested),
    ));
  const guestIds = new Set(members.filter((member) => member.is_active && isGuestRole(member.role)).map((member) => member.user_id));
  const choosableIds = new Set(members.filter((member) => member.is_active && !guestIds.has(member.user_id)).map((member) => member.user_id));
  const memberIds = new Set(members.map((member) => member.user_id));
  const problems = references.filter(({ id, fieldKey }) => !choosableIds.has(id)
    && !(memberIds.has(id) && options.keptMemberIdsByField?.get(fieldKey)?.has(id))
    && !(guestIds.has(id) && options.keptGuestIdsByField?.get(fieldKey)?.has(id)));
  if (problems.length === 0) return;

  // Name a person only when they are, or were, a member of THIS workspace; any
  // other id is "someone who isn't in this workspace", never a name.
  const namedIds = [...new Set(problems.map(({ id }) => id).filter((id) => memberIds.has(id)))];
  const nameRows = namedIds.length > 0
    ? await executor.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, namedIds))
    : [];
  const names = new Map(nameRows.map((row) => [row.id, cleanIssueLabel(row.name) ?? 'a former member']));
  const sentences: string[] = [];
  for (const field of collectionFor(manifest, collectionKey).fields) {
    const ids = [...new Set(problems.filter(({ fieldKey }) => fieldKey === field.key).map(({ id }) => id))];
    if (ids.length === 0) continue;
    const label = cleanIssueLabel(field.label);
    const subject = label ? `The "${label}" field` : 'A person field';
    const departed = ids.filter((id) => memberIds.has(id) && !guestIds.has(id)).map((id) => names.get(id) ?? 'a former member');
    const guests = ids.filter((id) => guestIds.has(id)).map((id) => names.get(id) ?? 'someone');
    const outside = ids.filter((id) => !memberIds.has(id)).length;
    if (departed.length > 0) {
      sentences.push(`${subject} names ${joinNames(departed)}, who ${departed.length === 1 ? 'is no longer an active member' : 'are no longer active members'}.`);
    }
    if (guests.length > 0) {
      sentences.push(`${subject} names ${joinNames(guests)}, who ${guests.length === 1 ? 'is a guest' : 'are guests'}. Guests can't be chosen here.`);
    }
    if (outside > 0) {
      sentences.push(`${subject} names ${outside === 1 ? 'someone who isn\'t' : `${outside} people who aren't`} in this workspace.`);
    }
  }
  if (options.forAgent && problems.some(({ id }) => !memberIds.has(id))) {
    sentences.push(WHERE_A_MEMBER_ID_COMES_FROM);
  }
  sentences.push(options.appUpdate
    ? 'Clear or replace them in those records, then update the App again.'
    : 'Clear or replace them to save.');
  throw new ModuleError(
    sentences.join(' '),
    'MODULE_VALIDATION_ERROR',
    400,
    {
      invalid_member_ids: [...new Set(problems.map(({ id }) => id))].sort(),
      invalid_member_fields: [...new Set(problems.map(({ fieldKey }) => fieldKey))].sort(),
    },
  );
}

/** "A", "A and B", "A, B and C". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The people each member field of a stored record named under `manifest`, by
 * field key. With no readable previous version, nothing counts as kept.
 */
function storedMemberIdsByField(
  manifest: DeftModuleManifestV1 | null,
  collectionKey: string,
  storedData: unknown,
): Map<string, Set<string>> {
  const kept = new Map<string, Set<string>>();
  if (!manifest) return kept;
  const data = storedData && typeof storedData === 'object' && !Array.isArray(storedData)
    ? storedData as Record<string, unknown>
    : {};
  const collection = manifest.collections.find((candidate) => candidate.key === collectionKey);
  for (const field of collection?.fields ?? []) {
    if (field.type !== 'member') continue;
    const value = data[field.key];
    const ids = (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === 'string');
    if (ids.length > 0) kept.set(field.key, new Set(ids));
  }
  return kept;
}

type PreparedRelationReplacements = {
  fields: Array<Extract<ModuleField, { type: 'relation' }>>;
  currentByField: Map<string, RelationRow[]>;
  targetsById: Map<string, RecordRow>;
};

async function prepareRelationReplacements(
  executor: DbExecutor,
  actor: ModuleActor,
  source: Pick<RecordRow, 'id' | 'installation_id' | 'collection_key'>,
  manifest: DeftModuleManifestV1,
  replacements: Record<string, string[]>,
  options?: { lock?: boolean },
): Promise<PreparedRelationReplacements> {
  const fields: Array<Extract<ModuleField, { type: 'relation' }>> = [];
  for (const [fieldKey, targetIds] of Object.entries(replacements)) {
    const field = fieldFor(manifest, source.collection_key, fieldKey);
    if (field.type !== 'relation') {
      throw new ModuleError('Field is not a relation', 'MODULE_RELATION_NOT_FOUND', 404);
    }
    if (!field.multiple && targetIds.length > 1) {
      throw new ModuleError('This relation accepts only one record', 'MODULE_VALIDATION_ERROR', 400);
    }
    fields.push(field);
  }
  if (fields.length === 0) {
    return { fields, currentByField: new Map(), targetsById: new Map() };
  }

  const allTargetIds = [...new Set(Object.values(replacements).flat())];
  const targets = allTargetIds.length === 0
    ? []
    : await executor
      .select()
      .from(moduleRecords)
      .where(and(
        eq(moduleRecords.org_id, actor.org_id),
        eq(moduleRecords.installation_id, source.installation_id),
        eq(moduleRecords.is_deleted, false),
        inArray(moduleRecords.id, allTargetIds),
      ));
  const targetsById = new Map(targets.map((target) => [target.id, target]));
  for (const field of fields) {
    const invalid = replacements[field.key]!.filter((id) => (
      targetsById.get(id)?.collection_key !== field.target_collection
    ));
    if (invalid.length > 0) {
      throw new ModuleError(
        'Links must point to active records of the declared record type',
        'MODULE_VALIDATION_ERROR',
        400,
        { invalid_record_ids: invalid, invalid_relation_field: field.key },
      );
    }
  }

  const currentQuery = executor
    .select()
    .from(moduleRecordRelations)
    .where(and(
      eq(moduleRecordRelations.org_id, actor.org_id),
      eq(moduleRecordRelations.installation_id, source.installation_id),
      eq(moduleRecordRelations.source_record_id, source.id),
      inArray(moduleRecordRelations.field_key, fields.map((field) => field.key)),
      eq(moduleRecordRelations.is_deleted, false),
    ));
  const current = options?.lock ? await currentQuery.for('update') : await currentQuery;
  const currentByField = new Map<string, RelationRow[]>();
  for (const field of fields) currentByField.set(field.key, []);
  for (const edge of current) currentByField.get(edge.field_key)?.push(edge);
  for (const edges of currentByField.values()) edges.sort((left, right) => left.position - right.position);
  return { fields, currentByField, targetsById };
}

async function applyPreparedRelationReplacements(
  executor: DbExecutor,
  actor: ModuleActor,
  source: Pick<RecordRow, 'id' | 'installation_id' | 'collection_key'>,
  replacements: Record<string, string[]>,
  prepared: PreparedRelationReplacements,
): Promise<void> {
  const identity = actorMetadata(actor);
  const now = new Date();
  for (const field of prepared.fields) {
    const targetIds = replacements[field.key]!;
    const current = prepared.currentByField.get(field.key) ?? [];
    const desired = new Set(targetIds);
    const removed = current.filter((edge) => !desired.has(edge.target_record_id));
    if (removed.length > 0) {
      await executor
        .update(moduleRecordRelations)
        .set({
          is_deleted: true,
          deleted_at: now,
          deleted_by_actor_type: identity.type,
          deleted_by_actor_id: identity.id,
          updated_by_actor_type: identity.type,
          updated_by_actor_id: identity.id,
        })
        .where(and(
          eq(moduleRecordRelations.org_id, actor.org_id),
          eq(moduleRecordRelations.installation_id, source.installation_id),
          inArray(moduleRecordRelations.id, removed.map((edge) => edge.id)),
        ));
    }
    const currentByTarget = new Map(current.map((edge) => [edge.target_record_id, edge]));
    for (const [position, targetId] of targetIds.entries()) {
      const existing = currentByTarget.get(targetId);
      if (existing) {
        await executor
          .update(moduleRecordRelations)
          .set({
            position,
            updated_by_actor_type: identity.type,
            updated_by_actor_id: identity.id,
          })
          .where(and(
            eq(moduleRecordRelations.id, existing.id),
            eq(moduleRecordRelations.org_id, actor.org_id),
            eq(moduleRecordRelations.installation_id, source.installation_id),
          ));
      } else {
        await executor.insert(moduleRecordRelations).values({
          org_id: actor.org_id,
          installation_id: source.installation_id,
          field_key: field.key,
          source_record_id: source.id,
          target_record_id: targetId,
          position,
          created_by_actor_type: identity.type,
          created_by_actor_id: identity.id,
          updated_by_actor_type: identity.type,
          updated_by_actor_id: identity.id,
        });
      }
    }
  }
}

function preparedRelationIds(prepared: PreparedRelationReplacements): Record<string, string[]> {
  return Object.fromEntries(prepared.fields.map((field) => [
    field.key,
    (prepared.currentByField.get(field.key) ?? []).map((edge) => edge.target_record_id),
  ]));
}

function moduleValueDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex')}`;
}

function assertExpectedManifest(version: VersionRow, expected: string): void {
  if (version.manifest_digest !== expected) {
    throw new ModuleError(
      'The app changed. Refresh and review its current fields before writing.',
      'MODULE_MANIFEST_STALE',
      409,
      { current_manifest_digest: version.manifest_digest },
    );
  }
}

export function sanitizeModuleActionParamsForHistory(
  action: string,
  value: unknown,
): Record<string, unknown> {
  const params = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const scrubbed: Record<string, unknown> = {};
  for (const key of ['module_id', 'collection_key', 'record_id', 'expected_manifest_digest']) {
    if (typeof params[key] === 'string') scrubbed[key] = params[key];
  }
  if (typeof params.expected_revision === 'number') {
    scrubbed.expected_revision = params.expected_revision;
  }
  const changedFields = new Set<string>();
  if (action === 'module_record_create' && params.data && typeof params.data === 'object') {
    Object.keys(params.data as Record<string, unknown>).forEach((key) => changedFields.add(key));
  }
  if (action === 'module_record_update') {
    if (params.patch && typeof params.patch === 'object') {
      Object.keys(params.patch as Record<string, unknown>).forEach((key) => changedFields.add(key));
    }
    if (Array.isArray(params.unset_fields)) {
      params.unset_fields
        .filter((key): key is string => typeof key === 'string')
        .forEach((key) => changedFields.add(key));
    }
    if (params.relations && typeof params.relations === 'object' && !Array.isArray(params.relations)) {
      Object.keys(params.relations as Record<string, unknown>).forEach((key) => changedFields.add(key));
    }
  }
  scrubbed.changed_fields = [...changedFields].sort();
  return scrubbed;
}

/** Closes the proposals that wait for an app. After the commit: `announceExpiredModuleActions`. */
export async function expirePendingModuleActions(
  executor: DbExecutor,
  orgId: string,
  installation: InstallationRow,
  cause: 'app_disabled' | 'app_deleted' | 'agent_writes_revoked',
): Promise<Array<{
  id: string;
  action: string;
  params: Record<string, unknown>;
  userId: string;
  employeeId: string | null;
  approverId: string | null;
  decision: 'approved' | 'auto_executed' | 'expired';
  result: ModuleMutationResult | null;
  reason: string;
  /** A person's own bulk import, proposed with their personal MCP access. */
  proposedByPerson: boolean;
}>> {
  const pending = await executor
    .select({
      id: agentActions.id,
      action: agentActions.action,
      params: agentActions.params,
      user_id: agentActions.user_id,
      agent_employee_id: agentActions.agent_employee_id,
      source: agentActions.source,
      approval_status: agentActions.approval_status,
      approved_by_user_id: agentActions.approved_by_user_id,
    })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, orgId),
      or(
        eq(agentActions.approval_status, 'pending'),
        and(
          eq(agentActions.approval_status, 'approved'),
          sql`${agentActions.executed_at} IS NULL`,
          sql`${agentActions.action} <> 'module_record_bulk_create'`,
        ),
      ),
      inArray(agentActions.action, [
        'module_record_create',
        'module_record_bulk_create',
        'module_record_update',
        'module_record_archive',
        APP_REMINDER_ACTION,
        // A link between a record and a task waits only while it is pending: an approved one is ended by whoever carries it out.
        ...(cause === 'agent_writes_revoked' ? [] : ['module_record_task_link', 'module_record_task_unlink']),
      ]),
      or(
        eq(agentActions.approval_status, 'pending'),
        notInArray(agentActions.action, ['module_record_task_link', 'module_record_task_unlink']),
      ),
    ));
  if (pending.length === 0) return [];

  const reason = cause === 'app_deleted' ? 'The app was deleted before this action was reviewed'
    : cause === 'app_disabled'
    ? 'The app was turned off before this action was reviewed'
    : 'Write access to this app was turned off before this action was reviewed';
  const { endedModuleProposalParams, isModuleTaskLinkWriteAction } = await import('./agent-actions.js');
  const targetRecordId = (action: { action: string; params: unknown }): string | null => {
    const params = action.params as Record<string, unknown>;
    if (!isModuleTaskLinkWriteAction(action.action)) return typeof params.record_id === 'string' ? params.record_id : null;
    try {
      return parseModuleRecordResourceId(params.resource_id as string);
    } catch {
      return null;
    }
  };
  const targetRecordIds = pending
    .map(targetRecordId)
    .filter((id): id is string => id !== null);
  const ownedRecordIds = targetRecordIds.length > 0
    ? new Set((await executor
      .select({ id: moduleRecords.id })
      .from(moduleRecords)
      .where(and(
        eq(moduleRecords.org_id, orgId),
        eq(moduleRecords.installation_id, installation.id),
        inArray(moduleRecords.id, targetRecordIds),
      ))).map((record) => record.id))
    : new Set<string>();

  const expiredActions: Array<{
    id: string;
    action: string;
    params: Record<string, unknown>;
    userId: string;
    employeeId: string | null;
    approverId: string | null;
    decision: 'approved' | 'auto_executed' | 'expired';
    result: ModuleMutationResult | null;
    reason: string;
    proposedByPerson: boolean;
  }> = [];
  const { hasHumanMcpBulkProvenance } = await import('./module-record-bulk-create.js');
  for (const action of pending) {
    const params = action.params as Record<string, unknown>;
    const recordId = targetRecordId(action);
    const belongsToInstallation = action.action === 'module_record_create'
      || action.action === 'module_record_bulk_create'
      || action.action === APP_REMINDER_ACTION
      ? params.module_id === installation.module_id
      : recordId !== null && ownedRecordIds.has(recordId);
    if (!belongsToInstallation) continue;
    const proposedByPerson = hasHumanMcpBulkProvenance(action);
    if (cause === 'agent_writes_revoked' && proposedByPerson) continue;

    // A batch keeps the digest of its key, the action it retries and whose import it was, so the same call hears how
    // it ended, and so does a link to a task. What else is kept of a batch is said below.
    const ended = endedModuleProposalParams({ ...action, org_id: orgId });
    // A reminder's proposal holds no record values: it stays as it was shown.
    const terminalParams: Record<string, unknown> = action.action === APP_REMINDER_ACTION ? { ...params }
      : action.action === 'module_record_bulk_create'
      ? {
        ...ended,
        module_id: params.module_id,
        module_name: params.module_name,
        collection_key: params.collection_key,
        collection_name: params.collection_name,
        expected_manifest_digest: params.expected_manifest_digest,
        source_file_name: params.source_file_name,
        row_count: Array.isArray(params.rows) ? params.rows.length : params.row_count,
        changed_fields: Array.isArray(params.rows)
          ? [...new Set(params.rows.flatMap((row) => {
            if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
            const data = (row as Record<string, unknown>).data;
            return data && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data) : [];
          }))].sort()
          : params.changed_fields,
        // One whose rows are gone already keeps the digest that `ended` kept.
        ...(Array.isArray(params.rows) && params.rows.length > 0 ? { input_digest: `sha256:${createHash('sha256').update(JSON.stringify(stableValue({
          module_id: params.module_id,
          collection_key: params.collection_key,
          expected_manifest_digest: params.expected_manifest_digest,
          rows: params.rows,
        }))).digest('hex')}` } : {}),
      }
      : ended ?? sanitizeModuleActionParamsForHistory(action.action, params);
    if (!ended && action.action !== APP_REMINDER_ACTION && typeof params.idempotency_key === 'string') {
      const digestActor = action.agent_employee_id
        ? employeeModuleActor({
          orgId,
          employeeId: action.agent_employee_id,
          trustLevel: 'conservative',
          source: 'mcp',
        })
        : deftyModuleActor({
          orgId,
          userId: action.user_id,
          role: 'member',
        });
      terminalParams.idempotency_digest = moduleIdempotencyDigest(digestActor, params.idempotency_key);
      terminalParams.input_digest = moduleMutationInputDigest(
        action.action === 'module_record_create' ? 'create'
          : action.action === 'module_record_update' ? 'update'
            : 'archive',
        params,
      );
    }

    // A module mutation and installation lifecycle change both hold the same
    // installation row lock. At this point an approved/unexecuted action is
    // therefore unambiguous: either its transaction committed a durable
    // mutation receipt, or it did not. Reconcile the former truthfully and
    // expire the latter without retaining proposal values.
    if (action.approval_status === 'approved') {
      const committed = await recoverModuleMutationByAgentActionIdWith(
        executor,
        orgId,
        action.id,
      );
      if (committed) {
        terminalParams.idempotency_digest = committed.idempotencyDigest;
        terminalParams.input_digest = committed.inputDigest;
        const [recovered] = await executor
          .update(agentActions)
          .set({
            result: committed.mutation,
            after_state: committed.mutation,
            error: null,
            params: terminalParams,
            executed_at: new Date(),
          })
          .where(and(
            eq(agentActions.id, action.id),
            eq(agentActions.org_id, orgId),
            eq(agentActions.approval_status, 'approved'),
            sql`${agentActions.executed_at} IS NULL`,
          ))
          .returning({ id: agentActions.id });
        if (recovered) {
          await markWorkIntentConvertedForAction({
            actionId: recovered.id,
            orgId,
            actionParams: params,
            result: committed.mutation,
            convertedBy: action.approved_by_user_id ?? action.user_id,
          }, executor);
          expiredActions.push({
            id: recovered.id,
            action: action.action,
            params: terminalParams,
            userId: action.user_id,
            employeeId: action.agent_employee_id,
            approverId: action.approved_by_user_id,
            decision: action.approved_by_user_id ? 'approved' : 'auto_executed',
            result: committed.mutation,
            reason: 'Recovered an app record change that was already saved when access was turned off',
            proposedByPerson,
          });
        }
        continue;
      }
    }
    const [expired] = await executor
      .update(agentActions)
      .set({
        approval_status: 'expired',
        error: reason,
        params: terminalParams,
        executed_at: new Date(),
      })
      .where(and(
        eq(agentActions.id, action.id),
        eq(agentActions.org_id, orgId),
        or(
          eq(agentActions.approval_status, 'pending'),
          isModuleTaskLinkWriteAction(action.action) ? undefined : and(
            eq(agentActions.approval_status, 'approved'),
            sql`${agentActions.executed_at} IS NULL`,
          ),
        ),
      ))
      .returning({ id: agentActions.id });
    if (expired) {
      await markWorkIntentsExpiredForActions({
        orgId,
        actions: [{ id: expired.id, params }],
        reason,
      }, executor);
      expiredActions.push({
        id: expired.id,
        action: action.action,
        params: terminalParams,
        userId: action.user_id,
        employeeId: action.agent_employee_id,
        approverId: action.approved_by_user_id,
        decision: 'expired',
        result: null,
        reason,
        proposedByPerson,
      });
    }
  }
  return expiredActions;
}

export function humanModuleActor(input: {
  orgId: string;
  userId: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  source?: 'ui' | 'rest' | 'mcp';
  scopes?: string[];
}): ModuleActor {
  return ModuleActorSchema.parse({
    kind: 'human',
    org_id: input.orgId,
    actor_id: input.userId,
    role: input.role,
    source: input.source ?? 'rest',
    scopes: input.scopes ?? [],
  });
}

export function deftyModuleActor(input: {
  orgId: string;
  userId: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  conversationId?: string;
  actionId?: string;
}): ModuleActor {
  return ModuleActorSchema.parse({
    kind: 'defty',
    org_id: input.orgId,
    actor_id: input.userId,
    role: input.role,
    source: 'defty',
    ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
    ...(input.actionId ? { action_id: input.actionId } : {}),
  });
}

export function employeeModuleActor(input: {
  orgId: string;
  employeeId: string;
  trustLevel: 'conservative' | 'standard' | 'autonomous';
  source?: 'mcp' | 'runtime';
  scopes?: string[];
  actionId?: string;
}): ModuleActor {
  return ModuleActorSchema.parse({
    kind: 'agent_employee',
    org_id: input.orgId,
    actor_id: input.employeeId,
    trust_level: input.trustLevel,
    source: input.source ?? 'mcp',
    scopes: input.scopes ?? [],
    ...(input.actionId ? { action_id: input.actionId } : {}),
  });
}

export async function listModuleInstallations(
  actorValue: ModuleActor,
  options?: { includeDisabled?: boolean },
): Promise<ModuleInstallationView[]> {
  return (await listModuleInstallationsAndUnreadable(actorValue, options)).modules;
}

/** The list, and with `includeDisabled`, so for owners and admins only, the apps left out of it because their stored
 * file cannot be used. */
export async function listModuleInstallationsAndUnreadable(
  actorValue: ModuleActor,
  options?: { includeDisabled?: boolean },
): Promise<{ modules: ModuleInstallationView[]; unreadable: UnreadableModuleView[] }> {
  const actor = validatedActor(actorValue);
  assertBaseReadAccess(actor);
  const includeDisabled = options?.includeDisabled === true && isAdmin(actor);

  const conditions: SQL[] = [
    eq(moduleInstallations.org_id, actor.org_id),
    eq(moduleInstallations.is_deleted, false),
  ];
  if (!includeDisabled) conditions.push(eq(moduleInstallations.is_enabled, true));
  if (actor.kind === 'defty' || actor.kind === 'agent_employee') {
    conditions.push(inArray(moduleInstallations.agent_access, ['read', 'write']));
  }

  const rows = await db
    .select({ installation: moduleInstallations, version: moduleVersions })
    .from(moduleInstallations)
    .innerJoin(moduleVersions, installationJoinCondition())
    .where(and(...conditions))
    .orderBy(asc(moduleInstallations.slug));

  const owners = await owningAppsByModuleInstallation(
    db,
    actor.org_id,
    rows.map((row) => row.installation.id),
  );
  const modules: ModuleInstallationView[] = [];
  const unreadable: UnreadableModuleView[] = [];
  const manifests = await Promise.all(rows.map((row) => readableManifest(row.version)));
  rows.forEach((row, index) => {
    const manifest = manifests[index], { installation } = row;
    if (manifest) modules.push(toInstallationView(row, manifest, owners.get(installation.id) ?? null));
    else if (includeDisabled) {
      unreadable.push({ id: installation.id, slug: installation.slug, module_id: installation.module_id,
        source: installation.source, enabled: installation.is_enabled });
    }
  });
  return { modules, unreadable };
}

export async function listModuleSummaries(actorValue: ModuleActor): Promise<ModuleSummary[]> {
  const actor = validatedActor(actorValue);
  const rows = await listModuleInstallations(actor);
  return rows.map((row) => ({
    installation_id: row.id,
    module_id: row.module_id,
    slug: row.slug,
    version: row.manifest.version,
    manifest_digest: row.manifest_digest,
    name: row.manifest.name,
    ...(row.manifest.description ? { description: row.manifest.description } : {}),
    ...(row.manifest.icon ? { icon: row.manifest.icon } : {}),
    enabled: row.enabled,
    collections: row.manifest.collections.map((collection) => ({
      key: collection.key,
      name: collection.name,
      ...(collection.singular_name ? { singular_name: collection.singular_name } : {}),
    })),
  }));
}

export async function listModuleNavigation(actorValue: ModuleActor): Promise<Array<{
  installation_id: string;
  module_id: string;
  slug: string;
  name: string;
  icon?: string;
  default_collection: string;
  default_view?: string;
  collections: Array<{
    key: string;
    name: string;
    singular_name?: string;
    views: Array<{ key: string; name: string; type: string }>;
  }>;
}>> {
  const modules = await listModuleInstallations(actorValue);
  return modules.map((module) => {
    const defaultCollection = module.manifest.navigation?.default_collection
      ?? module.manifest.collections[0]!.key;
    const collection = module.manifest.collections.find((item) => item.key === defaultCollection)!;
    const defaultView = module.manifest.navigation?.default_view ?? collection.views?.[0]?.key;
    return {
      installation_id: module.id,
      module_id: module.module_id,
      slug: module.slug,
      name: module.manifest.name,
      ...(module.manifest.icon ? { icon: module.manifest.icon } : {}),
      default_collection: defaultCollection,
      ...(defaultView ? { default_view: defaultView } : {}),
      collections: module.manifest.collections.map((item) => ({
        key: item.key,
        name: item.name,
        ...(item.singular_name ? { singular_name: item.singular_name } : {}),
        views: (item.views ?? []).map((view) => ({
          key: view.key,
          name: view.name,
          type: view.type,
        })),
      })),
    };
  });
}

export async function listBundledModuleViews(actorValue: ModuleActor): Promise<BundledModuleView[]> {
  const actor = validatedActor(actorValue);
  assertBaseReadAccess(actor);
  const installed = await db
    .select({
      module_id: moduleInstallations.module_id,
      source: moduleInstallations.source,
      version: moduleVersions.version,
    })
    .from(moduleInstallations)
    .innerJoin(moduleVersions, installationJoinCondition())
    .where(and(
      eq(moduleInstallations.org_id, actor.org_id),
      eq(moduleInstallations.is_deleted, false),
    ));
  const installedById = new Map(installed.map((row) => [row.module_id, row]));
  const deleted = !isAdmin(actor) ? [] : await db
    .select({ id: moduleInstallations.id, module_id: moduleInstallations.module_id, slug: moduleInstallations.slug })
    .from(moduleInstallations)
    .where(and(eq(moduleInstallations.org_id, actor.org_id), eq(moduleInstallations.is_deleted, true)));
  return listBundledModules().map((manifest) => {
    const current = installedById.get(manifest.id);
    const recentlyDeleted = deleted.find((row) => row.module_id === manifest.id || row.slug === manifest.slug);
    return {
      slug: manifest.slug,
      module_id: manifest.id,
      name: manifest.name,
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(manifest.icon ? { icon: manifest.icon } : {}),
      version: manifest.version,
      installed: current !== undefined,
      ...(current ? { installed_version: current.version } : {}),
      update_available: current?.source === 'bundled'
        && compareSemver(current.version, manifest.version) < 0,
      ...(recentlyDeleted ? { recently_deleted: { id: recentlyDeleted.id } } : {}),
    };
  });
}

export async function getModuleInstallation(
  actorValue: ModuleActor,
  identifier: { slug?: string; moduleId?: string },
  options?: { allowDisabledForAdmin?: boolean },
): Promise<ModuleInstallationView> {
  const actor = validatedActor(actorValue);
  const row = await findInstallation(db, actor, identifier, 'read', options);
  const owners = await owningAppsByModuleInstallation(db, actor.org_id, [row.installation.id]);
  return toInstallationView(
    row,
    await verifyManifest(row.version),
    owners.get(row.installation.id) ?? null,
  );
}

/**
 * Gate the generic audit endpoint through the same live module boundary as
 * module reads. Audit rows are not an alternate existence oracle: record
 * activity requires a current, non-archived record in an enabled installation;
 * disabled installation control-plane history is available only to an active
 * request actor carrying owner/admin authority (the route is read-only, so the
 * normal authentication membership refresh remains the source for that role).
 */
export async function assertModuleAuditReadAccess(
  actorValue: ModuleActor,
  entityType: 'module_installation' | 'module_record',
  entityId: string,
): Promise<void> {
  const actor = validatedActor(actorValue);
  assertNotGuestLookup(actor);
  if (entityType === 'module_installation') {
    await findInstallation(
      db,
      actor,
      { installationId: entityId },
      'read',
      { allowDisabledForAdmin: true },
    );
    return;
  }

  let recordId: string;
  try {
    recordId = parseModuleRecordResourceId(entityId);
  } catch {
    throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  }
  const [record] = await db
    .select({ installation_id: moduleRecords.installation_id })
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.id, recordId),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.is_deleted, false),
    ))
    .limit(1);
  if (!record) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  await findInstallation(
    db,
    actor,
    { installationId: record.installation_id },
    'read',
  );
}

function moduleFieldExample(
  field: Exclude<ModuleField, { type: 'relation' } | { type: 'resource_ref' }>,
): unknown {
  switch (field.type) {
    case 'text':
    case 'long_text':
      return `${field.key}_example`;
    case 'email':
      return `${field.key}@example.com`;
    case 'url':
      return 'https://example.com';
    case 'date':
      return '2026-01-01';
    case 'datetime':
      return '2026-01-01T00:00:00Z';
    case 'number':
      return 1;
    case 'boolean':
      return true;
    case 'single_select':
      return field.options[0]!.value;
    case 'multi_select':
      return [field.options[0]!.value];
    case 'member':
      return field.multiple ? ['member_id'] : 'member_id';
    case 'tags':
      return ['example'];
  }
}

export async function getModuleSchema(
  actorValue: ModuleActor,
  moduleId: string,
): Promise<{
  installation_id: string;
  enabled: boolean;
  manifest_digest: string;
  manifest: DeftModuleManifestV1;
  operation_contracts: {
    module_record_create: { input_schema: Record<string, unknown> };
    module_record_update: { input_schema: Record<string, unknown> };
  };
  collection_contracts: Array<{
    collection_key: string;
    relation_fields: Array<{
      field_key: string;
      target_collection: string;
      cardinality: 'one' | 'many';
      required: boolean;
      request_value_shape: 'record_id[]';
    }>;
    examples: {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
  }>;
}> {
  const actor = validatedActor(actorValue);
  const row = await findInstallation(db, actor, { moduleId }, 'read');
  const manifest = await verifyManifest(row.version);
  return {
    installation_id: row.installation.id,
    enabled: row.installation.is_enabled,
    manifest_digest: row.version.manifest_digest,
    manifest,
    operation_contracts: {
      module_record_create: {
        input_schema: getModuleOperationInputJsonSchema('module_record_create', {
          require_write_idempotency: true,
        }),
      },
      module_record_update: {
        input_schema: getModuleOperationInputJsonSchema('module_record_update', {
          require_write_idempotency: true,
        }),
      },
    },
    collection_contracts: manifest.collections.map((collection) => {
      const fields = collection.fields as ModuleField[];
      const relationFields = fields.filter(
        (field): field is Extract<ModuleField, { type: 'relation' }> => field.type === 'relation',
      );
      const scalarFields = fields.filter(
        (field): field is Exclude<ModuleField, { type: 'relation' } | { type: 'resource_ref' }> => (
          field.type !== 'relation' && field.type !== 'resource_ref'
        ),
      );
      const requiredScalarFields = scalarFields.filter((field) => field.required);
      const exampleScalarFields = requiredScalarFields.length > 0
        ? requiredScalarFields
        : scalarFields.slice(0, 1);
      const data = Object.fromEntries(
        exampleScalarFields.map((field) => [field.key, moduleFieldExample(field)]),
      );
      const relations = Object.fromEntries(relationFields.map((field) => [
        field.key,
        field.multiple
          ? [`${field.key}_record_id_1`, `${field.key}_record_id_2`]
          : [`${field.key}_record_id`],
      ]));
      const updateField = scalarFields[0];
      return {
        collection_key: collection.key,
        relation_fields: relationFields.map((field) => ({
          field_key: field.key,
          target_collection: field.target_collection,
          cardinality: field.multiple ? 'many' as const : 'one' as const,
          required: field.required,
          request_value_shape: 'record_id[]' as const,
        })),
        examples: {
          create: {
            module_id: manifest.id,
            collection_key: collection.key,
            data,
            relations,
            expected_manifest_digest: row.version.manifest_digest,
            idempotency_key: `create:${collection.key}:stable-intent-key`,
          },
          update: {
            record_id: `${collection.key}_record_id`,
            patch: updateField ? { [updateField.key]: moduleFieldExample(updateField) } : {},
            unset_fields: [],
            relations,
            expected_revision: 1,
            expected_manifest_digest: row.version.manifest_digest,
            idempotency_key: `update:${collection.key}:stable-intent-key`,
          },
        },
      };
    }),
  };
}

/**
 * Why a module identity cannot be installed from an upload, or null. Bundled
 * modules own their slug and id, and the com.deft / io.deft id namespaces are
 * kept for apps made by Deft. A workspace cannot uninstall, so an upload that
 * took one of these would block the real app there for good.
 */
export function moduleIdentityReservation(
  identity: { id: string; slug: string },
  options: { allowExactBundledCopy?: boolean } = {},
): string | null {
  // A first-party App (such as Contacts CRM) may carry a shipped bundled
  // manifest unchanged. Only an exact copy passes: same slug, id and content.
  if (options.allowExactBundledCopy && isExactBundledCopy(identity)) return null;
  for (const bundled of listBundledModules()) {
    if (bundled.slug === identity.slug) {
      return `The slug "${identity.slug}" belongs to ${bundled.name}, an app that ships with Deft. Choose another slug and id.`;
    }
    if (bundled.id === identity.id) {
      return `The id "${identity.id}" belongs to ${bundled.name}, an app that ships with Deft. Choose another id.`;
    }
  }
  if (isFirstPartyReservedId(identity.id)) {
    return `Ids that start with com.deft. or io.deft. are kept for apps made by Deft. Choose another id, such as com.example.${identity.slug}.`;
  }
  return null;
}

function isExactBundledCopy(identity: { id: string; slug: string }): boolean {
  const bundled = getBundledModule(identity.slug);
  if (!bundled || bundled.id !== identity.id) return false;
  try {
    return canonicalSupportedModuleManifestJson(identity) === canonicalSupportedModuleManifestJson(bundled);
  } catch {
    return false;
  }
}

export function assertModuleIdentityNotReserved(
  identity: { id: string; slug: string },
  options: { allowExactBundledCopy?: boolean } = {},
): void {
  const reason = moduleIdentityReservation(identity, options);
  if (reason) throw new ModuleError(reason, 'MODULE_IDENTITY_RESERVED', 409);
}

/**
 * Transaction-composable Module install primitive. The caller owns commit and
 * must run the returned effects only after a successful commit. This is the
 * boundary used by App activation to avoid nested, independently committed
 * Module state.
 */
export async function installModuleFromManifestWithExecutor(
  executor: DbExecutor,
  actorValue: ModuleActor,
  manifestValue: unknown,
  options: { source: 'bundled' | 'sideloaded' | 'registry' },
): Promise<ModuleLifecycleTransactionResult> {
  const actor = validatedActor(actorValue);
  assertLifecycleAccess(actor);
  const manifest = parseDeftModuleManifest(manifestValue);
  // Only the bundled catalog may install a bundled or first-party identity.
  // An App may carry an exact copy of a shipped bundled manifest; the plain
  // sideload route checks strictly before it gets here.
  if (options.source !== 'bundled') assertModuleIdentityNotReserved(manifest, { allowExactBundledCopy: true });
  const digest = await digestModuleManifest(manifest);
  const identity = actorMetadata(actor);

    await assertCurrentModuleManagerWithExecutor(executor, actor);
    await acquireModuleInstallLocks(executor, actor.org_id, manifest.id, manifest.slug);
    const [existing] = await executor
      .select({ id: moduleInstallations.id, slug: moduleInstallations.slug, is_deleted: moduleInstallations.is_deleted, manifest: moduleVersions.manifest })
      .from(moduleInstallations)
      .leftJoin(moduleVersions, installationJoinCondition())
      .where(and(
        eq(moduleInstallations.org_id, actor.org_id),
        or(eq(moduleInstallations.module_id, manifest.id), eq(moduleInstallations.slug, manifest.slug)),
      ))
      .orderBy(asc(moduleInstallations.is_deleted))
      .limit(1);
    if (existing?.is_deleted) {
      const name = storedModuleName(existing.manifest, existing.slug);
      throw new ModuleError(
        `"${name}" has the same id or slug and was deleted recently. Bring it back in Settings > Apps > Recently deleted.`,
        'MODULE_RECENTLY_DELETED',
        409,
        { id: existing.id, name },
      );
    }
    if (existing) {
      throw new ModuleError('An app with this id or slug is already installed', 'MODULE_ALREADY_INSTALLED', 409);
    }

    const [installation] = await executor.insert(moduleInstallations).values({
      org_id: actor.org_id,
      module_id: manifest.id,
      slug: manifest.slug,
      source: options.source,
      is_enabled: true,
      disabled_at: null,
      agent_access: 'none',
      installed_by_user_id: actor.kind === 'human' ? actor.actor_id : null,
      installed_by_actor_type: identity.type,
      installed_by_actor_id: identity.id,
      updated_by_actor_type: identity.type,
      updated_by_actor_id: identity.id,
    }).returning();
    if (!installation) throw new Error('Module installation insert returned no row');

    const now = new Date();
    const [version] = await executor.insert(moduleVersions).values({
      org_id: actor.org_id,
      installation_id: installation.id,
      version: manifest.version,
      manifest,
      manifest_digest: digest,
      is_active: true,
      activated_at: now,
      created_by_actor_type: identity.type,
      created_by_actor_id: identity.id,
    }).returning();
    if (!version) throw new Error('Module version insert returned no row');

    await insertAudit(executor, actor, {
      action: 'module.install',
      entityType: 'module_installation',
      entityId: installation.id,
      after: {
        module_id: manifest.id,
        slug: manifest.slug,
        version: manifest.version,
        manifest_digest: digest,
        source: options.source,
        enabled: true,
        agent_access: 'none',
      },
    });
    const row = { installation, version };
    return {
      row,
      manifest,
      postCommit: {
        emit: () => emitModuleChange(actor.org_id, {
          change: 'installed',
          installation_id: installation.id,
          module_id: installation.module_id,
          slug: installation.slug,
          active_version_id: version.id,
          manifest_digest: version.manifest_digest,
        }),
        invalidate: () => invalidateModuleCatalogCaches(actor.org_id),
      },
    };
}

async function assertModuleLifecycleNotOwnedByApp(
  executor: DbExecutor,
  orgId: string,
  installationId: string,
): Promise<void> {
  const [binding] = await executor.select({ id: appModuleBindings.id }).from(appModuleBindings).where(and(
    eq(appModuleBindings.org_id, orgId),
    eq(appModuleBindings.module_installation_id, installationId),
  )).limit(1);
  if (binding) {
    throw new ModuleError(
      'This app was installed by an App package; manage it from Settings → Apps',
      'MODULE_ACCESS_DENIED',
      403,
    );
  }
}

/** Without a search block, records are named and found by a title field
 * (moduleCollectionTitleFieldKey). The collections, in an update that still
 * has no search block, whose title would move to another field: a new "Name"
 * field, or a new first field. */
function movedDefaultTitleFields(current: DeftModuleManifestV1, next: DeftModuleManifestV1) {
  return next.collections.flatMap((nextCollection) => {
    const currentCollection = current.collections.find((item) => item.key === nextCollection.key);
    if (!currentCollection || currentCollection.search || nextCollection.search) return [];
    const from = moduleCollectionTitleFieldKey(currentCollection);
    const to = moduleCollectionTitleFieldKey(nextCollection);
    return from === to ? [] : [{ key: nextCollection.key, from, to,
      hint: `Keep ${from} as their title: add new fields after it, under a key and label other than "title" or "name".` }];
  });
}

/** An App-owned update keeps stored titles, so it may not move the title. */
function assertDefaultTitleFieldsKept(current: DeftModuleManifestV1, next: DeftModuleManifestV1): void {
  const [moved] = movedDefaultTitleFields(current, next);
  if (moved) {
    throw new ModuleError(
      `An App update cannot change the field that names ${moved.key} records (${moved.from} to ${moved.to}). ${moved.hint}`,
      'MODULE_VALIDATION_ERROR',
      409,
    );
  }
}

/** An uploaded App's update gives every record its title again, so it may
 * move the title, but not leave a record that had a name without one. With
 * the current file unreadable (null), every record that has a name (stored,
 * or from its data) must keep one. */
function assertRecordsKeepDefaultTitles(
  current: DeftModuleManifestV1 | null,
  next: DeftModuleManifestV1,
  records: ReadonlyArray<{ row: RecordRow; projection: ReturnType<typeof projectModuleRecordSearch> }>,
): void {
  if (!current) {
    const unnamed = new Map<string, number>();
    for (const { row, projection } of records) {
      if (projection?.title) continue;
      if (!row.search_title && !projectModuleRecordSearchWithoutManifest(row.data)?.title) continue;
      unnamed.set(row.collection_key, (unnamed.get(row.collection_key) ?? 0) + 1);
    }
    const [first] = unnamed;
    if (first) {
      throw new ModuleError(
        `This update would leave ${first[1]} ${first[0]} record(s) without a name: the field that names them in this `
          + 'version is empty for them. Name them by a field they fill in.',
        'MODULE_VALIDATION_ERROR',
        409,
      );
    }
    return;
  }
  // Named under the current file (its stored title may await the backfill).
  const named = (row: RecordRow) => {
    try {
      return Boolean(projectModuleRecordSearch(current, row.collection_key, row.data)?.title);
    } catch {
      return Boolean(row.search_title);
    }
  };
  for (const moved of movedDefaultTitleFields(current, next)) {
    const unnamed = records.filter((record) => record.row.collection_key === moved.key
      && !record.projection?.title && named(record.row)).length;
    if (unnamed > 0) {
      throw new ModuleError(
        `This update would leave ${unnamed} ${moved.key} record(s) without a name: their title would move from ${moved.from} `
          + `to ${moved.to}, which they leave empty. ${moved.hint}`,
        'MODULE_VALIDATION_ERROR',
        409,
      );
    }
  }
}

function assertStrictlyAdditiveAppModuleUpgrade(
  current: DeftModuleManifestV1,
  next: DeftModuleManifestV1,
): void {
  assertDefaultTitleFieldsKept(current, next);
  const equal = (left: unknown, right: unknown) => (
    JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right))
  );
  for (const currentCollection of current.collections) {
    const nextCollection = next.collections.find((item) => item.key === currentCollection.key);
    if (!nextCollection) {
      throw new ModuleError(
        `An App update cannot remove the record type ${currentCollection.key}`,
        'MODULE_VALIDATION_ERROR',
        409,
      );
    }
    if (!equal(currentCollection.search, nextCollection.search)) {
      throw new ModuleError(
        `An App update cannot change how ${currentCollection.key} is searched`,
        'MODULE_VALIDATION_ERROR',
        409,
      );
    }
    const currentFieldKeys = new Set(currentCollection.fields.map((field) => field.key));
    for (const currentField of currentCollection.fields) {
      const nextField = nextCollection.fields.find((item) => item.key === currentField.key);
      if (!nextField || !equal(currentField, nextField)) {
        throw new ModuleError(
          `An App update cannot change the existing field ${currentCollection.key}.${currentField.key}`,
          'MODULE_VALIDATION_ERROR',
          409,
        );
      }
    }
    for (const added of nextCollection.fields.filter((field) => !currentFieldKeys.has(field.key))) {
      if (added.required || ('default' in added && added.default !== undefined)) {
        throw new ModuleError(
          `The new field ${nextCollection.key}.${added.key} must be optional and have no default in an App update`,
          'MODULE_VALIDATION_ERROR',
          409,
        );
      }
    }
  }
  const currentCollectionKeys = new Set(current.collections.map((collection) => collection.key));
  for (const addedCollection of next.collections.filter((item) => !currentCollectionKeys.has(item.key))) {
    for (const field of addedCollection.fields) {
      if (field.required || ('default' in field && field.default !== undefined)) {
        throw new ModuleError(
          `The new record type ${addedCollection.key} may only have optional fields without defaults in an App update`,
          'MODULE_VALIDATION_ERROR',
          409,
        );
      }
    }
  }
}

/**
 * Transaction-composable upgrade for App-owned Modules. Loop 3 intentionally
 * accepts only strictly additive schemas: every existing field and search
 * projection remains byte-equivalent, while new fields are optional and have
 * no default. Existing records, saved views, and relation endpoints therefore
 * remain valid without an independently committed migration.
 */
export async function upgradeAppOwnedModuleAdditivelyWithExecutor(
  executor: ModuleDbExecutor,
  actorValue: ModuleActor,
  input: {
    app_installation_id: string;
    module_installation_id: string;
    expected_active_manifest_digest: string;
    manifest: unknown;
  },
): Promise<ModuleLifecycleTransactionResult> {
  const actor = validatedActor(actorValue);
  assertLifecycleAccess(actor);
  const expectedDigest = ModuleManifestDigestSchema.parse(input.expected_active_manifest_digest);
  const manifest = parseDeftModuleManifest(input.manifest);
  const digest = await digestModuleManifest(manifest);
  const identity = actorMetadata(actor);

  await assertCurrentModuleManagerWithExecutor(executor, actor);
  await acquireModuleInstallLocks(executor, actor.org_id, manifest.id, manifest.slug);
  const [current] = await executor.select({ installation: moduleInstallations, version: moduleVersions })
    .from(moduleInstallations)
    .innerJoin(moduleVersions, and(
      eq(moduleVersions.org_id, moduleInstallations.org_id),
      eq(moduleVersions.installation_id, moduleInstallations.id),
      eq(moduleVersions.is_active, true),
    ))
    .where(and(
      eq(moduleInstallations.org_id, actor.org_id),
      eq(moduleInstallations.id, input.module_installation_id),
      eq(moduleInstallations.is_deleted, false),
    ))
    .limit(1)
    .for('update');
  if (!current) throw new ModuleError('The app this App installed was not found', 'MODULE_NOT_FOUND', 404);
  const [owner] = await executor.select({ app_installation_id: appModuleBindings.app_installation_id })
    .from(appModuleBindings)
    .where(and(
      eq(appModuleBindings.org_id, actor.org_id),
      eq(appModuleBindings.module_installation_id, current.installation.id),
    ))
    .limit(1);
  if (!owner || owner.app_installation_id !== input.app_installation_id) {
    throw new ModuleError('This app belongs to a different App', 'MODULE_ACCESS_DENIED', 403);
  }
  if (
    current.installation.source !== 'sideloaded'
    || current.installation.module_id !== manifest.id
    || current.installation.slug !== manifest.slug
  ) {
    throw new ModuleError('The app file id or slug changed', 'MODULE_IDENTITY_MISMATCH', 409);
  }
  if (current.version.manifest_digest !== expectedDigest) {
    throw new ModuleError(
      'The app changed before activation',
      'MODULE_MANIFEST_STALE',
      409,
      { current_manifest_digest: current.version.manifest_digest },
    );
  }
  if (compareSemver(current.version.version, manifest.version) >= 0) {
    throw new ModuleError(
      describeVersionNotHigher(current.version.version, manifest.version),
      'MODULE_UPDATE_NOT_AVAILABLE',
      409,
    );
  }
  const currentManifest = parseDeftModuleManifest(current.version.manifest);
  assertStrictlyAdditiveAppModuleUpgrade(currentManifest, manifest);

  const now = new Date();
  const [version] = await executor.insert(moduleVersions).values({
    org_id: actor.org_id,
    installation_id: current.installation.id,
    version: manifest.version,
    manifest,
    manifest_digest: digest,
    is_active: false,
    activated_at: null,
    created_by_actor_type: identity.type,
    created_by_actor_id: identity.id,
  }).returning();
  if (!version) throw new Error('App Module version insert returned no row');
  const records = await executor.select({ id: moduleRecords.id, updated_at: moduleRecords.updated_at })
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.installation_id, current.installation.id),
    ))
    .for('update');
  for (const record of records) {
    await executor.update(moduleRecords).set({
      validated_version_id: version.id,
      updated_at: record.updated_at,
    }).where(and(
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.installation_id, current.installation.id),
      eq(moduleRecords.id, record.id),
    ));
  }
  await executor.update(moduleVersions).set({ is_active: false }).where(and(
    eq(moduleVersions.org_id, actor.org_id),
    eq(moduleVersions.installation_id, current.installation.id),
    eq(moduleVersions.id, current.version.id),
    eq(moduleVersions.is_active, true),
  ));
  const [activeVersion] = await executor.update(moduleVersions).set({
    is_active: true,
    activated_at: now,
  }).where(and(
    eq(moduleVersions.org_id, actor.org_id),
    eq(moduleVersions.installation_id, current.installation.id),
    eq(moduleVersions.id, version.id),
    eq(moduleVersions.is_active, false),
  )).returning();
  await restartReminders(executor, actor.org_id, current.installation.id);
  const [installation] = await executor.update(moduleInstallations).set({
    is_enabled: true,
    disabled_at: null,
    updated_by_actor_type: identity.type,
    updated_by_actor_id: identity.id,
  }).where(and(
    eq(moduleInstallations.org_id, actor.org_id),
    eq(moduleInstallations.id, current.installation.id),
  )).returning();
  if (!activeVersion || !installation) throw new Error('App Module activation returned no row');
  await insertAudit(executor, actor, {
    action: 'module.update',
    entityType: 'module_installation',
    entityId: installation.id,
    before: { version: current.version.version, manifest_digest: current.version.manifest_digest },
    after: { version: activeVersion.version, manifest_digest: activeVersion.manifest_digest },
    metadata: {
      app_installation_id: input.app_installation_id,
      compatibility: 'strictly_additive',
      records_repointed: records.length,
    },
  });
  return {
    row: { installation, version: activeVersion },
    manifest,
    postCommit: {
      emit: () => emitModuleChange(actor.org_id, {
        change: 'updated',
        installation_id: installation.id,
        module_id: installation.module_id,
        slug: installation.slug,
        active_version_id: activeVersion.id,
        manifest_digest: activeVersion.manifest_digest,
        version: activeVersion.version,
      }),
      invalidate: () => invalidateModuleCatalogCaches(actor.org_id),
    },
  };
}

export async function installModuleFromManifest(
  actorValue: ModuleActor,
  manifestValue: unknown,
  options: { source: 'bundled' | 'sideloaded' | 'registry' },
): Promise<ModuleInstallationView> {
  const created = await db.transaction((tx) =>
    installModuleFromManifestWithExecutor(tx, actorValue, manifestValue, options));
  created.postCommit.emit();
  await created.postCommit.invalidate();
  return toInstallationView(created.row, created.manifest, null);
}

export async function installBundledModule(
  actorValue: ModuleActor,
  slug: string,
): Promise<ModuleInstallationView> {
  assertNotGuestLookup(actorValue);
  const manifest = getBundledModule(slug);
  if (!manifest) throw new ModuleError('Bundled app not found', 'MODULE_NOT_FOUND', 404);
  return installModuleFromManifest(actorValue, manifest, { source: 'bundled' });
}

type ModuleUpgradeOptions = {
  source: 'bundled' | 'sideloaded' | 'registry';
  expected_active_manifest_digest?: string;
};

/** The installation that an update is for, and its file before, as the update's own transaction read them. The file is null when it cannot be read. */
type ReplacedModule = { id: string; manifest: DeftModuleManifestV1 | null };

/** Thrown at the end of a checked update, so that its transaction is taken back. */
class ModuleUpgradeCheckPassed extends Error {
  constructor(readonly replaced: ReplacedModule) { super(); }
}

/**
 * One Check at a time in this server process: a Check of a big app holds one of
 * the few connections for ordinary requests, and locks the app's records.
 */
let upgradeCheckRunning = false;

/**
 * Check in the app editor: the very update that Save makes, always taken back.
 * It throws what the update would throw, and returns when the update would be
 * saved, with what it would replace. It keeps nothing and sends no live signal.
 */
export async function checkModuleInstallationUpgrade(
  actor: ModuleActor,
  routeSlug: string,
  manifest: unknown,
  options: ModuleUpgradeOptions,
): Promise<ReplacedModule> {
  // Before the transaction, so that whoever has to wait takes no connection and no lock.
  if (upgradeCheckRunning) {
    throw new ModuleError('Another check is running. Try again in a few seconds.', 'MODULE_CHECK_BUSY', 429);
  }
  upgradeCheckRunning = true;
  try {
    await replaceModuleManifest(actor, routeSlug, manifest, { ...options, check_only: true });
    throw new Error('A checked update was not taken back');
  } catch (error) {
    if (!(error instanceof ModuleUpgradeCheckPassed)) throw error;
    return error.replaced;
  } finally {
    upgradeCheckRunning = false;
  }
}

export async function upgradeModuleInstallationToManifest(
  actor: ModuleActor,
  routeSlug: string,
  manifest: unknown,
  options: ModuleUpgradeOptions,
): Promise<ModuleInstallationView> {
  return (await replaceModuleManifest(actor, routeSlug, manifest, options)).module;
}

/** The update, with what it replaced. */
export async function replaceModuleManifest(
  actorValue: ModuleActor,
  routeSlug: string,
  manifestValue: unknown,
  options: ModuleUpgradeOptions & { check_only?: boolean },
): Promise<{ module: ModuleInstallationView; replaced: ReplacedModule }> {
  const actor = validatedActor(actorValue);
  assertLifecycleAccess(actor);
  if (options.source === 'sideloaded' && !options.expected_active_manifest_digest) {
    throw new ModuleError(
      'The current app file digest is required to update an uploaded app',
      'MODULE_MANIFEST_INVALID',
      400,
    );
  }
  const expectedActiveDigest = options.expected_active_manifest_digest
    ? ModuleManifestDigestSchema.parse(options.expected_active_manifest_digest)
    : undefined;
  const manifest = parseDeftModuleManifest(manifestValue);
  if (routeSlug !== manifest.slug) {
    throw new ModuleError(
      'The slug in the address must match the app file slug, which cannot change',
      'MODULE_IDENTITY_MISMATCH',
      409,
    );
  }
  const digest = await digestModuleManifest(manifest);
  const identity = actorMetadata(actor);

  const updated = await db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    await acquireModuleInstallLocks(tx, actor.org_id, manifest.id, manifest.slug);
    const current = await findInstallation(
      tx,
      actor,
      { slug: routeSlug },
      'read',
      { allowDisabledForAdmin: true, lock: true, allowUnusableStoredFile: true },
    );
    await assertModuleLifecycleNotOwnedByApp(tx, actor.org_id, current.installation.id);
    // The version being replaced, checked against its digest. Unusable, it declares nothing: it keeps no one in
    // member fields and no search block, so the checks below stay strict.
    const previousManifest = await verifyManifest(current.version).catch(() => null);
    if (
      current.installation.source !== options.source
      || current.installation.module_id !== manifest.id
      || current.installation.slug !== manifest.slug
    ) {
      throw new ModuleError(
        'The app file id, slug or source does not match the installed app',
        'MODULE_IDENTITY_MISMATCH',
        409,
      );
    }

    if (
      expectedActiveDigest
      && current.version.manifest_digest !== expectedActiveDigest
    ) {
      throw new ModuleError(
        'The app changed before the update started. Refresh and try again.',
        'MODULE_MANIFEST_STALE',
        409,
        { current_manifest_digest: current.version.manifest_digest },
      );
    }

    if (current.version.version === manifest.version) {
      if (current.version.manifest_digest !== digest) {
        if (options.source !== 'bundled') {
          throw new ModuleError(
            describeVersionNotHigher(current.version.version, manifest.version),
            'MODULE_UPDATE_NOT_AVAILABLE',
            409,
          );
        }
        throw new Error(
          `The app file ${manifest.id}@${manifest.version} changed without a new version number`,
        );
      }
      throw new ModuleError(
        options.source === 'bundled'
          ? 'No newer version of this app is available'
          : describeVersionNotHigher(current.version.version, manifest.version),
        'MODULE_UPDATE_NOT_AVAILABLE',
        409,
      );
    }
    if (compareSemver(current.version.version, manifest.version) >= 0) {
      throw new ModuleError(
        describeVersionNotHigher(current.version.version, manifest.version),
        'MODULE_UPDATE_NOT_AVAILABLE',
        409,
      );
    }

    const records = await tx
      .select()
      .from(moduleRecords)
      .where(and(
        eq(moduleRecords.org_id, actor.org_id),
        eq(moduleRecords.installation_id, current.installation.id),
      ))
      .for('update');
    const validatedRecords: Array<{
      row: RecordRow;
      data: ModuleRecordData;
      projection: ReturnType<typeof projectModuleRecordSearch>;
    }> = [];
    // Check every record before refusing, so the refusal can name the
    // records that do not fit the new version, not just the first field.
    // Pass 1 checks every record's data against the new version and collects
    // the ones that do not fit. Pass 2, only when all fit, checks member
    // fields, so a member problem never hides the list of misfits.
    const misfits = new RecordMisfits(previousManifest, manifest);
    const parsedRecords: Array<{ row: RecordRow; data: ModuleRecordData }> = [];
    for (const record of records) {
      try {
        parsedRecords.push({ row: record, data: parseModuleRecordData(manifest, record.collection_key, record.data) });
      } catch (error) {
        if (!(error instanceof ModuleRecordValidationError)) throw error;
        misfits.add(record, error);
      }
    }
    if (misfits.count > 0) throw misfits.error();
    for (const { row, data } of parsedRecords) {
      // Stored records may still name people who have left, in the member
      // field that already named them (AUDIT 014).
      await assertMemberFieldsValid(tx, actor.org_id, manifest, row.collection_key, data, {
        keptMemberIdsByField: storedMemberIdsByField(previousManifest, row.collection_key, row.data),
        appUpdate: true,
      });
      validatedRecords.push({
        row,
        data,
        projection: projectModuleRecordSearch(manifest, row.collection_key, data),
      });
    }
    assertRecordsKeepDefaultTitles(previousManifest, manifest, validatedRecords);

    const activeRelations = await tx
      .select()
      .from(moduleRecordRelations)
      .where(and(
        eq(moduleRecordRelations.org_id, actor.org_id),
        eq(moduleRecordRelations.installation_id, current.installation.id),
        eq(moduleRecordRelations.is_deleted, false),
      ))
      .for('update');
    const recordById = new Map(records.map((record) => [record.id, record]));
    const relationCount = new Map<string, number>();
    for (const relation of activeRelations) {
      const source = recordById.get(relation.source_record_id);
      const target = recordById.get(relation.target_record_id);
      if (!source || !target) throw new Error(`Link ${relation.id} points to a missing record`);
      const field = fieldFor(manifest, source.collection_key, relation.field_key);
      if (field.type !== 'relation' || field.target_collection !== target.collection_key) {
        throw new ModuleError(
          `Existing links in ${relation.field_key} do not fit version ${manifest.version} of the app`,
          'MODULE_VALIDATION_ERROR',
          409,
          { source_record_id: source.id, target_record_id: target.id },
        );
      }
      const key = `${source.id}\u0000${field.key}`;
      const count = (relationCount.get(key) ?? 0) + 1;
      relationCount.set(key, count);
      if (!field.multiple && count > 1) {
        throw new ModuleError(
          `Some records link ${field.key} to more than one record, but the new app file allows only one`,
          'MODULE_VALIDATION_ERROR',
          409,
          { source_record_id: source.id },
        );
      }
    }

    const resourceRelationSetsForModule = await tx
      .select()
      .from(resourceRelationSets)
      .where(and(
        eq(resourceRelationSets.org_id, actor.org_id),
        eq(resourceRelationSets.source_provider_kind, 'module'),
        eq(resourceRelationSets.source_provider_instance_id, current.installation.id),
      ))
      .for('update');
    const resourceSetIds = resourceRelationSetsForModule.map((set) => set.id);
    const resourceEdges = resourceSetIds.length === 0
      ? []
      : await tx
        .select()
        .from(resourceRelationEdges)
        .where(and(
          eq(resourceRelationEdges.org_id, actor.org_id),
          inArray(resourceRelationEdges.relation_set_id, resourceSetIds),
          eq(resourceRelationEdges.is_deleted, false),
        ))
        .for('update');
    const resourceEdgesBySet = new Map<string, typeof resourceEdges>();
    for (const edge of resourceEdges) {
      const group = resourceEdgesBySet.get(edge.relation_set_id);
      if (group) group.push(edge);
      else resourceEdgesBySet.set(edge.relation_set_id, [edge]);
    }
    const targetInstallationIds = [...new Set(resourceEdges
      .filter((edge) => edge.target_provider_kind === 'module')
      .map((edge) => edge.target_provider_instance_id))];
    const targetInstallations = targetInstallationIds.length === 0
      ? []
      : await tx
        .select({ id: moduleInstallations.id, module_id: moduleInstallations.module_id })
        .from(moduleInstallations)
        .where(and(
          eq(moduleInstallations.org_id, actor.org_id),
          inArray(moduleInstallations.id, targetInstallationIds),
        ));
    const targetModuleByInstallation = new Map(
      targetInstallations.map((installation) => [installation.id, installation.module_id]),
    );
    for (const set of resourceRelationSetsForModule) {
      const source = recordById.get(set.source_resource_id);
      const collection = source && manifest.collections.find(
        (candidate) => candidate.key === source.collection_key,
      );
      const field = (collection?.fields as ModuleField[] | undefined)?.find(
        (candidate) => candidate.key === set.relation_key,
      );
      const edges = resourceEdgesBySet.get(set.id) ?? [];
      if (!source || !field || field.type !== 'resource_ref') {
        throw new ModuleError(
          `Existing links in ${set.relation_key} do not fit version ${manifest.version} of the app`,
          'MODULE_VALIDATION_ERROR',
          409,
        );
      }
      if (!field.multiple && edges.length > 1) {
        throw new ModuleError(
          `Some records link ${field.key} to more than one record, but the new app file allows only one`,
          'MODULE_VALIDATION_ERROR',
          409,
        );
      }
      for (const edge of edges) {
        if (
          edge.target_provider_kind !== 'module'
          || edge.target_resource_type !== field.target.resource_type
          || targetModuleByInstallation.get(edge.target_provider_instance_id) !== field.target.module_id
        ) {
          throw new ModuleError(
            `Existing resource relation ${field.key} has an incompatible target interface`,
            'MODULE_VALIDATION_ERROR',
            409,
          );
        }
      }
    }

    const savedViews = await tx
      .select()
      .from(moduleSavedViews)
      .where(and(
        eq(moduleSavedViews.org_id, actor.org_id),
        eq(moduleSavedViews.installation_id, current.installation.id),
        eq(moduleSavedViews.is_deleted, false),
      ))
      .for('update');
    for (const savedView of savedViews) {
      const config = ModuleSavedViewConfigSchema.parse(savedView.config);
      try {
        validateSavedViewConfig(manifest, savedView.collection_key, config);
      } catch (error) {
        if (!(error instanceof ModuleError)) throw error;
        // Saved views are personal: only their owner is told the name.
        const view = savedView.owner_user_id === actor.actor_id
          ? `Your saved view "${cleanIssueLabel(savedView.name) ?? savedView.id}"`
          : 'A view that another member saved';
        throw new ModuleError(
          `${view} does not fit version ${manifest.version} of the app: ${error.message}`,
          error.code,
          error.status,
        );
      }
    }

    const now = new Date();
    const [version] = await tx.insert(moduleVersions).values({
      org_id: actor.org_id,
      installation_id: current.installation.id,
      version: manifest.version,
      manifest,
      manifest_digest: digest,
      is_active: false,
      activated_at: null,
      created_by_actor_type: identity.type,
      created_by_actor_id: identity.id,
    }).returning();
    if (!version) throw new Error('Module version insert returned no row');

    for (const validated of validatedRecords) {
      await tx
        .update(moduleRecords)
        .set({
          data: validated.data,
          validated_version_id: version.id,
          search_title: validated.projection?.title ?? '',
          search_subtitle: validated.projection?.subtitle ?? null,
          search_text: validated.projection?.text ?? '',
          // Schema revalidation is not a user record edit.
          updated_at: validated.row.updated_at,
        })
        .where(and(
          eq(moduleRecords.id, validated.row.id),
          eq(moduleRecords.org_id, actor.org_id),
          eq(moduleRecords.installation_id, current.installation.id),
        ));
    }

    await tx
      .update(moduleVersions)
      .set({ is_active: false })
      .where(and(
        eq(moduleVersions.id, current.version.id),
        eq(moduleVersions.org_id, actor.org_id),
        eq(moduleVersions.installation_id, current.installation.id),
        eq(moduleVersions.is_active, true),
      ));
    const [activated] = await tx
      .update(moduleVersions)
      .set({ is_active: true, activated_at: now })
      .where(and(
        eq(moduleVersions.id, version.id),
        eq(moduleVersions.org_id, actor.org_id),
        eq(moduleVersions.installation_id, current.installation.id),
        eq(moduleVersions.is_active, false),
      ))
      .returning();
    if (!activated) throw new Error('Module version activation returned no row');

    const [installation] = await tx
      .update(moduleInstallations)
      .set({
        updated_by_actor_type: identity.type,
        updated_by_actor_id: identity.id,
      })
      .where(and(
        eq(moduleInstallations.id, current.installation.id),
        eq(moduleInstallations.org_id, actor.org_id),
      ))
      .returning();
    if (!installation) throw new Error('Module installation update returned no row');

    await insertAudit(tx, actor, {
      action: 'module.update',
      entityType: 'module_installation',
      entityId: installation.id,
      before: {
        version: current.version.version,
        manifest_digest: current.version.manifest_digest,
      },
      after: { version: manifest.version, manifest_digest: digest },
      metadata: {
        records_revalidated: records.length,
        relations_revalidated: activeRelations.length,
        saved_views_revalidated: savedViews.length,
      },
    });
    const replaced: ReplacedModule = { id: installation.id, manifest: previousManifest };
    if (options.check_only) throw new ModuleUpgradeCheckPassed(replaced);
    return { installation, version: activated, replaced };
  });

  emitModuleChange(actor.org_id, {
    change: 'updated',
    installation_id: updated.installation.id,
    module_id: updated.installation.module_id,
    slug: updated.installation.slug,
    active_version_id: updated.version.id,
    manifest_digest: updated.version.manifest_digest,
    version: updated.version.version,
  });
  await invalidateModuleCatalogCaches(actor.org_id);
  return { module: toInstallationView(updated, manifest, null), replaced: updated.replaced };
}

export async function updateBundledModule(
  actorValue: ModuleActor,
  slug: string,
): ReturnType<typeof replaceModuleManifest> {
  assertNotGuestLookup(actorValue);
  const manifest = getBundledModule(slug);
  if (!manifest) throw new ModuleError('Bundled app not found', 'MODULE_NOT_FOUND', 404);
  return replaceModuleManifest(actorValue, slug, manifest, { source: 'bundled' });
}

/** After the commit: the closed proposals leave the Inbox, each with its receipt. */
export async function announceExpiredModuleActions(
  actor: ModuleActor,
  expiredActions: Awaited<ReturnType<typeof expirePendingModuleActions>>,
): Promise<void> {
  if (expiredActions.length === 0) return;
  const { resolveAttentionBySource } = await import('./attention.js');
  const { generateReceipt } = await import('./receipts.js');
  const lifecycleActorUserId = actor.kind === 'human' ? actor.actor_id : undefined;
  await Promise.all(expiredActions.flatMap((expired) => [
    resolveAttentionBySource({
      orgId: actor.org_id,
      sourceType: 'agent_action',
      sourceId: expired.id,
      resolution: 'module_access_revoked',
      actorUserId: lifecycleActorUserId,
    }),
    generateReceipt({
      actionId: expired.id,
      orgId: actor.org_id,
      employeeId: expired.employeeId,
      proposer: expired.proposedByPerson ? 'user' : expired.employeeId ? 'employee' : 'defty',
      proposerId: expired.employeeId ?? expired.userId,
      approverId: expired.decision === 'approved'
        ? expired.approverId
        : expired.decision === 'auto_executed'
          ? null
          : lifecycleActorUserId ?? null,
      decision: expired.decision,
      decisionReason: expired.reason,
      actionName: expired.action,
      actionParams: expired.params,
      resultJson: expired.result,
    }),
  ]));
}

export async function updateModuleInstallation(
  actorValue: ModuleActor,
  slug: string,
  changes: { enabled?: boolean; agent_access?: 'none' | 'read' | 'write' },
): Promise<ModuleInstallationView> {
  const actor = validatedActor(actorValue);
  assertNotGuestLookup(actor);
  assertLifecycleAccess(actor);
  if (changes.enabled === undefined && changes.agent_access === undefined) {
    throw new ModuleError('No app setting was provided', 'MODULE_VALIDATION_ERROR', 400);
  }
  const identity = actorMetadata(actor);

  const updated = await db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    const row = await findInstallation(
      tx,
      actor,
      { slug },
      'read',
      { allowDisabledForAdmin: true, lock: true },
    );
    // The App owns enable/disable and version lifecycle, but agent_access is a
    // host-admin policy outside declarative App authority and remains locally
    // configurable for App-owned Modules.
    if (changes.enabled !== undefined) {
      await assertModuleLifecycleNotOwnedByApp(tx, actor.org_id, row.installation.id);
    }
    const nextEnabled = changes.enabled ?? row.installation.is_enabled;
    const nextAgentAccess = changes.agent_access ?? row.installation.agent_access;
    if (nextEnabled) await restartReminders(tx, actor.org_id, row.installation.id);
    const [installation] = await tx
      .update(moduleInstallations)
      .set({
        is_enabled: nextEnabled,
        disabled_at: nextEnabled ? null : (row.installation.disabled_at ?? new Date()),
        agent_access: nextAgentAccess,
        updated_by_actor_type: identity.type,
        updated_by_actor_id: identity.id,
      })
      .where(and(
        eq(moduleInstallations.id, row.installation.id),
        eq(moduleInstallations.org_id, actor.org_id),
      ))
      .returning();
    if (!installation) throw new Error('Module update returned no row');

    await insertAudit(tx, actor, {
      action: 'module.configure',
      entityType: 'module_installation',
      entityId: installation.id,
      before: {
        enabled: row.installation.is_enabled,
        agent_access: row.installation.agent_access,
      },
      after: { enabled: nextEnabled, agent_access: nextAgentAccess },
      metadata: { changed_fields: Object.keys(changes).sort() },
    });
    const disabledNow = row.installation.is_enabled && !nextEnabled;
    const agentWriteAccessRevoked = row.installation.agent_access === 'write'
      && nextAgentAccess !== 'write';
    const expiredActions = disabledNow || agentWriteAccessRevoked
      ? await expirePendingModuleActions(
        tx,
        actor.org_id,
        installation,
        disabledNow ? 'app_disabled' : 'agent_writes_revoked',
      )
      : [];
    const owners = await owningAppsByModuleInstallation(tx, actor.org_id, [installation.id]);
    return {
      installation,
      version: row.version,
      expiredActions,
      owningAppInstallationId: owners.get(installation.id) ?? null,
    };
  });

  const manifest = await verifyManifest(updated.version);
  emitModuleChange(actor.org_id, {
    change: 'configured',
    installation_id: updated.installation.id,
    module_id: updated.installation.module_id,
    slug: updated.installation.slug,
    enabled: updated.installation.is_enabled,
    agent_access: updated.installation.agent_access,
    active_version_id: updated.version.id,
    manifest_digest: updated.version.manifest_digest,
  });
  await invalidateModuleCatalogCaches(actor.org_id);
  await announceExpiredModuleActions(actor, updated.expiredActions);
  return toInstallationView(updated, manifest, updated.owningAppInstallationId);
}

/**
 * Validate an agent proposal against the same live module boundary used at
 * execution time, without inserting an action, audit row, or module record.
 * Execution still repeats every check to close the approval-time TOCTOU gap.
 */
export async function preflightModuleMutation(
  actorValue: ModuleActor,
  operation: Extract<
    ModuleOperationName,
    'module_record_create' | 'module_record_update' | 'module_record_archive'
  >,
  input: ModuleRecordCreateRequest | ModuleRecordUpdateRequest | ModuleRecordArchiveRequest,
): Promise<void> {
  return preflightModuleMutationWithExecutor(db, actorValue, operation, input, false);
}

/** Transaction-aware proposal validation. When `lockInstallation` is true,
 * the caller must keep the transaction open through the corresponding action
 * insert. This gives install disable/write-revoke the same serialization point
 * as record mutations and prevents a proposal from appearing after a revoke
 * scan has completed. */
export async function preflightModuleMutationWithExecutor(
  executor: ModuleDbExecutor,
  actorValue: ModuleActor,
  operation: Extract<
    ModuleOperationName,
    'module_record_create' | 'module_record_update' | 'module_record_archive'
  >,
  input: ModuleRecordCreateRequest | ModuleRecordUpdateRequest | ModuleRecordArchiveRequest,
  lockInstallation = true,
): Promise<void> {
  const actor = validatedActor(actorValue);
  if (operation === 'module_record_create') {
    const createInput = input as ModuleRecordCreateRequest;
    const installation = await findInstallation(
      executor,
      actor,
      { moduleId: createInput.module_id },
      'write',
      { lock: lockInstallation },
    );
    assertExpectedManifest(installation.version, createInput.expected_manifest_digest);
    const manifest = await verifyManifest(installation.version);
    const data = parseRecordData(manifest, createInput.collection_key, createInput.data, { forAgent: isAgentCaller(actor) });
    const relations = ModuleRelationPatchSchema.parse(createInput.relations ?? {});
    await assertMemberFieldsValid(executor, actor.org_id, manifest, createInput.collection_key, data, { forAgent: isAgentCaller(actor) });
    await prepareRelationReplacements(
      executor,
      actor,
      {
        id: '__module_create_preflight__',
        installation_id: installation.installation.id,
        collection_key: createInput.collection_key,
      },
      manifest,
      relations,
    );
    await assertMutationIdempotencyAvailable(executor, actor, 'create', createInput);
    return;
  }

  const recordInput = input as ModuleRecordUpdateRequest | ModuleRecordArchiveRequest;
  assertNotGuestLookup(actor);
  const [current] = await executor
    .select()
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.id, recordInput.record_id),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.is_deleted, false),
    ))
    .limit(1);
  if (!current) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);

  const installation = await findInstallation(
    executor,
    actor,
    { installationId: current.installation_id },
    'write',
    { lock: lockInstallation },
  );
  assertExpectedManifest(installation.version, recordInput.expected_manifest_digest);
  if (current.revision !== recordInput.expected_revision) {
    throw new ModuleError(
      'The record changed since it was read',
      'MODULE_REVISION_CONFLICT',
      409,
      { current_revision: current.revision },
    );
  }

  if (operation === 'module_record_update') {
    const updateInput = input as ModuleRecordUpdateRequest;
    const relations = ModuleRelationPatchSchema.parse(updateInput.relations ?? {});
    const merged: Record<string, unknown> = {
      ...(current.data as Record<string, unknown>),
      ...(updateInput.patch ?? {}),
    };
    for (const field of updateInput.unset_fields ?? []) delete merged[field];
    const manifest = await verifyManifest(installation.version);
    const data = parseRecordData(manifest, current.collection_key, merged, { forAgent: isAgentCaller(actor) });
    // An edit keeps a person who has left in the field that already named them.
    await assertMemberFieldsValid(executor, actor.org_id, manifest, current.collection_key, data, {
      forAgent: isAgentCaller(actor),
      keptMemberIdsByField: storedMemberIdsByField(manifest, current.collection_key, current.data),
    });
    await prepareRelationReplacements(executor, actor, current, manifest, relations);
  }
  await assertMutationIdempotencyAvailable(
    executor,
    actor,
    operation === 'module_record_update' ? 'update' : 'archive',
    recordInput,
  );
}

/** Native create inside a caller-owned transaction; caller emits only after commit. */
async function createModuleRecordWithExecutor(
  tx: ModuleDbExecutor,
  actorValue: ModuleActor,
  input: ModuleRecordCreateRequest,
  inputDigest = moduleMutationInputDigest('create', input as Record<string, unknown>),
): Promise<{ record: ModuleRecord | null; mutation: ModuleMutationResult }> {
  const actor = validatedActor(actorValue);
  const identity = actorMetadata(actor);

    await acquireMutationKeyLock(tx, actor, 'create', input.idempotency_key);
    const replay = await findMutationReplay(
      tx,
      actor,
      'create',
      input.idempotency_key,
      inputDigest,
    );
    if (replay) return { record: null, mutation: replay };
    await assertAgentModuleMutationPolicyWithExecutor(tx, actor, 'module_record_create');

    const installation = await findInstallation(
      tx,
      actor,
      { moduleId: input.module_id },
      'write',
      { lock: true },
    );
    assertExpectedManifest(installation.version, input.expected_manifest_digest);
    const manifest = await verifyManifest(installation.version);
    const data = parseRecordData(manifest, input.collection_key, input.data, { forAgent: isAgentCaller(actor) });
    const relationReplacements = ModuleRelationPatchSchema.parse(input.relations ?? {});
    await assertMemberFieldsValid(tx, actor.org_id, manifest, input.collection_key, data, { forAgent: isAgentCaller(actor) });

    let projection: ReturnType<typeof projectModuleRecordSearch>;
    try {
      projection = projectModuleRecordSearch(manifest, input.collection_key, data);
    } catch (error) {
      if (error instanceof ModuleRecordValidationError) throw validationError(error);
      throw error;
    }
    const [created] = await tx.insert(moduleRecords).values({
      org_id: actor.org_id,
      installation_id: installation.installation.id,
      collection_key: input.collection_key,
      validated_version_id: installation.version.id,
      data,
      revision: 1,
      create_idempotency_key: moduleIdempotencyDigest(actor, input.idempotency_key),
      search_title: projection?.title ?? '',
      search_subtitle: projection?.subtitle ?? null,
      search_text: projection?.text ?? '',
      created_by_actor_type: identity.type,
      created_by_actor_id: identity.id,
      updated_by_actor_type: identity.type,
      updated_by_actor_id: identity.id,
    }).returning();
    if (!created) throw new Error('Module record insert returned no row');

    const preparedRelations = await prepareRelationReplacements(
      tx,
      actor,
      created,
      manifest,
      relationReplacements,
      { lock: true },
    );
    await applyPreparedRelationReplacements(
      tx,
      actor,
      created,
      relationReplacements,
      preparedRelations,
    );

    const record = toRecord(created, installation.installation, installation.version);
    const relationFields = Object.keys(relationReplacements).sort();
    const changedFields = [...new Set([...Object.keys(data), ...relationFields])].sort();
    await insertAudit(tx, actor, {
      action: 'module_record.create',
      entityType: 'module_record',
      entityId: record.resource_id,
      after: {
        installation_id: installation.installation.id,
        collection_key: created.collection_key,
        revision: created.revision,
        manifest_digest: installation.version.manifest_digest,
        data_digest: recordDigest(data),
        ...(relationFields.length > 0
          ? { relations_digest: moduleValueDigest(relationReplacements) }
          : {}),
      },
      metadata: {
        changed_fields: changedFields,
        ...(relationFields.length > 0 ? { relation_fields: relationFields } : {}),
      },
    });
    await insertMutationReceipt(tx, actor, {
      operation: 'create',
      idempotencyKey: input.idempotency_key,
      inputDigest,
      record,
      changedFields,
    });
    return {
      record,
      mutation: toModuleMutationResult(record, { replayed: false, changedFields }),
    };
}

export async function createModuleRecord(
  actorValue: ModuleActor,
  input: ModuleRecordCreateRequest,
): Promise<{ record: ModuleRecord | null; replayed: boolean; mutation: ModuleMutationResult }> {
  const actor = validatedActor(actorValue);
  const outcome = await db.transaction((tx) => createModuleRecordWithExecutor(tx, actor, input));

  if (outcome.record) {
    emitRecordChange(actor.org_id, {
      change: 'created',
      installation_id: outcome.record.installation_id,
      module_id: outcome.record.module_id,
      record_id: outcome.record.id,
      collection_key: outcome.record.collection_key,
      revision: outcome.record.revision,
    });
  }
  return { ...outcome, replayed: outcome.mutation.replayed };
}

/**
 * Resolve only the immutable installation identity before taking row locks.
 * Record update/archive then lock in the canonical order:
 * employee (when applicable) -> installation -> record(s).
 *
 * The record is selected again under `FOR UPDATE` after the installation lock;
 * this first read never authorizes a mutation and cannot be used as the
 * revision/data snapshot.
 */
async function locateModuleRecordInstallation(
  executor: DbExecutor,
  actor: ModuleActor,
  recordId: string,
  expectedInstallationId?: string,
): Promise<string> {
  assertNotGuestLookup(actor);
  const [locator] = await executor
    .select({ installation_id: moduleRecords.installation_id })
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.id, recordId),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.is_deleted, false),
    ))
    .limit(1);
  if (!locator || (expectedInstallationId && locator.installation_id !== expectedInstallationId)) {
    throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  }
  return locator.installation_id;
}

export async function updateModuleRecord(
  actorValue: ModuleActor,
  input: ModuleRecordUpdateRequest,
  options?: { expectedInstallationId?: string },
): Promise<{ record: ModuleRecord | null; replayed: boolean; mutation: ModuleMutationResult }> {
  const actor = validatedActor(actorValue);
  const identity = actorMetadata(actor);
  const patch = input.patch ?? {};
  const unsetFields = input.unset_fields ?? [];
  const relationReplacements = ModuleRelationPatchSchema.parse(input.relations ?? {});
  const inputDigest = input.idempotency_key
    ? moduleMutationInputDigest('update', input as Record<string, unknown>)
    : undefined;

  const outcome = await db.transaction(async (tx) => {
    if (input.idempotency_key && inputDigest) {
      await acquireMutationKeyLock(tx, actor, 'update', input.idempotency_key);
      const replay = await findMutationReplay(
        tx,
        actor,
        'update',
        input.idempotency_key,
        inputDigest,
        options?.expectedInstallationId,
      );
      if (replay) return { record: null, mutation: replay };
    }
    await assertAgentModuleMutationPolicyWithExecutor(tx, actor, 'module_record_update');
    const installationId = await locateModuleRecordInstallation(
      tx,
      actor,
      input.record_id,
      options?.expectedInstallationId,
    );
    const installation = await findInstallation(
      tx,
      actor,
      { installationId },
      'write',
      { lock: true },
    );
    const [current] = await tx
      .select()
      .from(moduleRecords)
      .where(and(
        eq(moduleRecords.id, input.record_id),
        eq(moduleRecords.org_id, actor.org_id),
        eq(moduleRecords.installation_id, installation.installation.id),
        eq(moduleRecords.is_deleted, false),
      ))
      .limit(1)
      .for('update');
    if (!current) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    assertExpectedManifest(installation.version, input.expected_manifest_digest);
    if (current.revision !== input.expected_revision) {
      throw new ModuleError(
        'The record changed since it was read',
        'MODULE_REVISION_CONFLICT',
        409,
        { current_revision: current.revision },
      );
    }

    const merged: Record<string, unknown> = { ...(current.data as Record<string, unknown>), ...patch };
    for (const field of unsetFields) delete merged[field];
    const manifest = await verifyManifest(installation.version);
    const data = parseRecordData(manifest, current.collection_key, merged, { forAgent: isAgentCaller(actor) });
    // An edit keeps a person who has left in the field that already named them.
    await assertMemberFieldsValid(tx, actor.org_id, manifest, current.collection_key, data, {
      forAgent: isAgentCaller(actor),
      keptMemberIdsByField: storedMemberIdsByField(manifest, current.collection_key, current.data),
    });
    const preparedRelations = await prepareRelationReplacements(
      tx,
      actor,
      current,
      manifest,
      relationReplacements,
      { lock: true },
    );
    const priorRelationIds = preparedRelationIds(preparedRelations);
    let projection: ReturnType<typeof projectModuleRecordSearch>;
    try {
      projection = projectModuleRecordSearch(manifest, current.collection_key, data);
    } catch (error) {
      if (error instanceof ModuleRecordValidationError) throw validationError(error);
      throw error;
    }

    const [next] = await tx
      .update(moduleRecords)
      .set({
        data,
        validated_version_id: installation.version.id,
        revision: sql`${moduleRecords.revision} + 1`,
        search_title: projection?.title ?? '',
        search_subtitle: projection?.subtitle ?? null,
        search_text: projection?.text ?? '',
        updated_by_actor_type: identity.type,
        updated_by_actor_id: identity.id,
      })
      .where(and(
        eq(moduleRecords.id, current.id),
        eq(moduleRecords.org_id, actor.org_id),
        eq(moduleRecords.installation_id, installation.installation.id),
        eq(moduleRecords.revision, input.expected_revision),
        eq(moduleRecords.is_deleted, false),
      ))
      .returning();
    if (!next) {
      throw new ModuleError('The record changed since it was read', 'MODULE_REVISION_CONFLICT', 409);
    }

    await applyPreparedRelationReplacements(
      tx,
      actor,
      current,
      relationReplacements,
      preparedRelations,
    );

    const relationFields = Object.keys(relationReplacements).sort();
    const changedFields = [...new Set([
      ...Object.keys(patch),
      ...unsetFields,
      ...relationFields,
    ])].sort();
    const record = toRecord(next, installation.installation, installation.version);
    await insertAudit(tx, actor, {
      action: 'module_record.update',
      entityType: 'module_record',
      entityId: record.resource_id,
      before: {
        revision: current.revision,
        data_digest: recordDigest(current.data as ModuleRecordData),
        ...(relationFields.length > 0
          ? { relations_digest: moduleValueDigest(priorRelationIds) }
          : {}),
      },
      after: {
        revision: next.revision,
        manifest_digest: installation.version.manifest_digest,
        data_digest: recordDigest(data),
        ...(relationFields.length > 0
          ? { relations_digest: moduleValueDigest(relationReplacements) }
          : {}),
      },
      metadata: {
        changed_fields: changedFields,
        unset_fields: [...unsetFields].sort(),
        relation_fields: relationFields,
      },
    });
    await insertMutationReceipt(tx, actor, {
      operation: 'update',
      idempotencyKey: input.idempotency_key,
      inputDigest,
      record,
      changedFields,
    });
    return {
      record,
      mutation: toModuleMutationResult(record, { replayed: false, changedFields }),
    };
  });

  if (outcome.record) {
    emitRecordChange(actor.org_id, {
      change: 'updated',
      installation_id: outcome.record.installation_id,
      module_id: outcome.record.module_id,
      record_id: outcome.record.id,
      collection_key: outcome.record.collection_key,
      revision: outcome.record.revision,
    });
  }
  return { ...outcome, replayed: outcome.mutation.replayed };
}

export async function archiveModuleRecord(
  actorValue: ModuleActor,
  input: ModuleRecordArchiveRequest,
  options?: { expectedInstallationId?: string },
): Promise<{ record: ModuleRecord | null; replayed: boolean; mutation: ModuleMutationResult }> {
  const actor = validatedActor(actorValue);
  const identity = actorMetadata(actor);
  const inputDigest = input.idempotency_key
    ? moduleMutationInputDigest('archive', input as Record<string, unknown>)
    : undefined;

  const outcome = await db.transaction(async (tx) => {
    if (input.idempotency_key && inputDigest) {
      await acquireMutationKeyLock(tx, actor, 'archive', input.idempotency_key);
      const replay = await findMutationReplay(
        tx,
        actor,
        'archive',
        input.idempotency_key,
        inputDigest,
        options?.expectedInstallationId,
      );
      if (replay) return { record: null, mutation: replay };
    }
    await assertAgentModuleMutationPolicyWithExecutor(tx, actor, 'module_record_archive');
    const installationId = await locateModuleRecordInstallation(
      tx,
      actor,
      input.record_id,
      options?.expectedInstallationId,
    );
    const installation = await findInstallation(
      tx,
      actor,
      { installationId },
      'write',
      { lock: true },
    );
    const [current] = await tx
      .select()
      .from(moduleRecords)
      .where(and(
        eq(moduleRecords.id, input.record_id),
        eq(moduleRecords.org_id, actor.org_id),
        eq(moduleRecords.installation_id, installation.installation.id),
      ))
      .limit(1)
      .for('update');
    if (!current) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    if (current.is_deleted) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    assertExpectedManifest(installation.version, input.expected_manifest_digest);
    if (current.revision !== input.expected_revision) {
      throw new ModuleError(
        'The record changed since it was read',
        'MODULE_REVISION_CONFLICT',
        409,
        { current_revision: current.revision },
      );
    }

    const now = new Date();
    const [next] = await tx
      .update(moduleRecords)
      .set({
        is_deleted: true,
        deleted_at: now,
        deleted_by_actor_type: identity.type,
        deleted_by_actor_id: identity.id,
        updated_by_actor_type: identity.type,
        updated_by_actor_id: identity.id,
        revision: sql`${moduleRecords.revision} + 1`,
      })
      .where(and(
        eq(moduleRecords.id, current.id),
        eq(moduleRecords.org_id, actor.org_id),
        eq(moduleRecords.installation_id, installation.installation.id),
        eq(moduleRecords.revision, input.expected_revision),
        eq(moduleRecords.is_deleted, false),
      ))
      .returning();
    if (!next) {
      throw new ModuleError('The record changed since it was read', 'MODULE_REVISION_CONFLICT', 409);
    }

    const record = toRecord(next, installation.installation, installation.version);
    await insertAudit(tx, actor, {
      action: 'module_record.archive',
      entityType: 'module_record',
      entityId: record.resource_id,
      before: { revision: current.revision, archived: false },
      after: { revision: next.revision, archived: true, manifest_digest: installation.version.manifest_digest },
      metadata: { destructive: true },
    });
    await insertMutationReceipt(tx, actor, {
      operation: 'archive',
      idempotencyKey: input.idempotency_key,
      inputDigest,
      record,
      changedFields: [],
    });
    return {
      record,
      mutation: toModuleMutationResult(record, { replayed: false, changedFields: [] }),
    };
  });

  if (outcome.record) {
    emitRecordChange(actor.org_id, {
      change: 'archived',
      installation_id: outcome.record.installation_id,
      module_id: outcome.record.module_id,
      record_id: outcome.record.id,
      collection_key: outcome.record.collection_key,
      revision: outcome.record.revision,
    });
  }
  return { ...outcome, replayed: outcome.mutation.replayed };
}

export async function getModuleRecord(
  actorValue: ModuleActor,
  recordId: string,
): Promise<ModuleRecord> {
  const actor = validatedActor(actorValue);
  assertNotGuestLookup(actor);
  const [row] = await db
    .select()
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.id, recordId),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.is_deleted, false),
    ))
    .limit(1);
  if (!row) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  const installation = await findInstallation(
    db,
    actor,
    { installationId: row.installation_id },
    'read',
  );
  const activeManifest = installation.manifest ?? await verifyManifest(installation.version);
  let validatedVersion: VersionRow;
  if (row.validated_version_id === installation.version.id) {
    validatedVersion = installation.version;
  } else {
    const [found] = await db
      .select()
      .from(moduleVersions)
      .where(and(
        eq(moduleVersions.id, row.validated_version_id),
        eq(moduleVersions.org_id, actor.org_id),
        eq(moduleVersions.installation_id, installation.installation.id),
      ))
      .limit(1);
    if (!found) throw new Error(`Validated app version ${row.validated_version_id} is missing`);
    await verifyManifest(found);
    validatedVersion = found;
  }
  const [record] = await resolveModuleRecordFields(
    db,
    actor,
    [toRecord(row, installation.installation, validatedVersion)],
    activeManifest,
  );
  if (!record) throw new Error(`Record ${row.id} could not be found`);
  return record;
}

export type ModuleRecordIdentity = Readonly<{
  id: string;
  installation_id: string;
  module_id: string;
  slug: string;
  collection_key: string;
}>;

/** Lightweight identity + read-authorization check for callers that only need
 * installation_id/module_id/slug/collection_key without relation or member joins. */
export async function getModuleRecordIdentity(
  actorValue: ModuleActor,
  recordId: string,
): Promise<ModuleRecordIdentity> {
  const actor = validatedActor(actorValue);
  assertNotGuestLookup(actor);
  const [row] = await db
    .select({
      id: moduleRecords.id,
      installation_id: moduleRecords.installation_id,
      validated_version_id: moduleRecords.validated_version_id,
      collection_key: moduleRecords.collection_key,
    })
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.id, recordId),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.is_deleted, false),
    ))
    .limit(1);
  if (!row) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  const installation = await findInstallation(
    db,
    actor,
    { installationId: row.installation_id },
    'read',
  );
  const activeManifest = installation.manifest ?? await verifyManifest(installation.version);
  if (row.validated_version_id !== installation.version.id) {
    const [validatedVersion] = await db
      .select()
      .from(moduleVersions)
      .where(and(
        eq(moduleVersions.id, row.validated_version_id),
        eq(moduleVersions.org_id, actor.org_id),
        eq(moduleVersions.installation_id, installation.installation.id),
      ))
      .limit(1);
    if (!validatedVersion) throw new Error(`Validated app version ${row.validated_version_id} is missing`);
    await verifyManifest(validatedVersion);
  }
  collectionFor(activeManifest, row.collection_key);
  return {
    id: row.id,
    installation_id: installation.installation.id,
    module_id: installation.installation.module_id,
    slug: installation.installation.slug,
    collection_key: row.collection_key,
  };
}

export type ModuleRecordProjection = Readonly<{
  id: string;
  installation_id: string;
  module_id: string;
  slug: string;
  collection_key: string;
  label: string;
  revision: number;
  updated_at: string;
}>;

export type ModuleRecordProjectionLookup =
  | Readonly<{ ok: true; projection: ModuleRecordProjection }>
  | Readonly<{ ok: false; error: unknown }>;

/** Lightweight batched projection for ResourceAuthorization/Module adapter.
 * Performs the exact same org, deletion, installation, agent-access, manifest,
 * validated-version, and collection checks as getModuleRecord + getInstallation +
 * listModuleRecordReferences, without triple module_records fetches or discarded
 * relation/member joins. */
export async function getModuleRecordProjections(
  actorValue: ModuleActor,
  recordIds: readonly string[],
): Promise<ModuleRecordProjectionLookup[]> {
  if (recordIds.length === 0) return [];
  const actor = validatedActor(actorValue);
  assertNotGuestLookup(actor);
  const ids = [...new Set(recordIds)];
  const answers = new Map<string, ModuleRecordProjectionLookup>();
  const fail = (id: string, error: unknown) => {
    answers.set(id, { ok: false, error });
  };
  const verified = new Map<string, Promise<DeftModuleManifestV1>>();
  const manifestOf = (version: VersionRow) => {
    let manifest = verified.get(version.id);
    if (!manifest) {
      manifest = verifyManifest(version);
      manifest.catch(() => undefined);
      verified.set(version.id, manifest);
    }
    return manifest;
  };

  const rows = await db
    .select({
      id: moduleRecords.id,
      installation_id: moduleRecords.installation_id,
      validated_version_id: moduleRecords.validated_version_id,
      collection_key: moduleRecords.collection_key,
      data: moduleRecords.data,
      search_title: moduleRecords.search_title,
      search_subtitle: moduleRecords.search_subtitle,
      revision: moduleRecords.revision,
      updated_at: moduleRecords.updated_at,
    })
    .from(moduleRecords)
    .where(and(
      inArray(moduleRecords.id, ids),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.is_deleted, false),
    ));
  const rowById = new Map(rows.map((row) => [row.id, row]));

  const installationIds = [...new Set(rows.map((row) => row.installation_id))];
  const installationRows = installationIds.length === 0 ? [] : await db
    .select({ installation: moduleInstallations, version: moduleVersions })
    .from(moduleInstallations)
    .innerJoin(moduleVersions, installationJoinCondition())
    .where(and(
      eq(moduleInstallations.org_id, actor.org_id),
      eq(moduleInstallations.is_deleted, false),
      inArray(moduleInstallations.id, installationIds),
    ));
  const installationById = new Map<string, InstallationVersionRow>();
  for (const row of installationRows) {
    if (!installationById.has(row.installation.id)) installationById.set(row.installation.id, row);
  }
  const readableInstallation = async (installationId: string): Promise<{ row: InstallationVersionRow; manifest: DeftModuleManifestV1 }> => {
    const row = installationById.get(installationId);
    if (!row) throw new ModuleError('App not found', 'MODULE_NOT_FOUND', 404);
    assertRecordNotClosedToAgent(actor, row.installation);
    assertInstallationAccess(actor, row.installation, 'read', undefined);
    const manifest = await manifestOf(row.version);
    return { row, manifest };
  };

  type ProjectedRow = typeof rows[number];
  const found: Array<{ row: ProjectedRow; installation: InstallationVersionRow; manifest: DeftModuleManifestV1 }> = [];
  for (const id of ids) {
    const row = rowById.get(id);
    if (!row) {
      fail(id, new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404));
      continue;
    }
    try {
      const resolved = await readableInstallation(row.installation_id);
      found.push({ row, installation: resolved.row, manifest: resolved.manifest });
    } catch (error) {
      fail(id, error);
    }
  }

  const missingVersionIds = [...new Set(
    found
      .filter(({ row, installation }) => row.validated_version_id !== installation.version.id)
      .map(({ row }) => row.validated_version_id),
  )];
  const versions = missingVersionIds.length === 0 ? [] : await db
    .select()
    .from(moduleVersions)
    .where(and(
      inArray(moduleVersions.id, missingVersionIds),
      eq(moduleVersions.org_id, actor.org_id),
    ));
  const versionByKey = new Map(versions.map((version) => [`${version.installation_id}\0${version.id}`, version]));

  for (const { row, installation, manifest } of found) {
    try {
      if (row.validated_version_id !== installation.version.id) {
        const validatedVersion = versionByKey.get(`${installation.installation.id}\0${row.validated_version_id}`);
        if (!validatedVersion) throw new Error(`Validated app version ${row.validated_version_id} is missing`);
        await manifestOf(validatedVersion);
      }
      collectionFor(manifest, row.collection_key);
      const ref = referenceFor(row, manifest);
      answers.set(row.id, {
        ok: true,
        projection: {
          id: row.id,
          installation_id: installation.installation.id,
          module_id: installation.installation.module_id,
          slug: installation.installation.slug,
          collection_key: row.collection_key,
          label: ref.label,
          revision: row.revision,
          updated_at: toIso(row.updated_at),
        },
      });
    } catch (error) {
      fail(row.id, error);
    }
  }

  return recordIds.map((id) => answers.get(id)!);
}

/** One answer of getModuleRecords: what getModuleRecord returns for that id, or the error it throws. */
export type ModuleRecordLookup =
  | Readonly<{ ok: true; record: ModuleRecord }>
  | Readonly<{ ok: false; error: unknown }>;

/**
 * getModuleRecord for several records of one actor: one answer per id, in the
 * order asked (a repeated id gets the same answer). Every record passes the
 * checks getModuleRecord makes, in the same order (guest lookup, the record in
 * this workspace and not archived, its installation found, readable by this
 * actor, turned on and with a usable stored file, its validated version and
 * both files verified, its record type in the active file), and its answer is
 * the record getModuleRecord returns or the error it throws. Only the reads
 * are shared: one for the records, one for their installations with their
 * active versions, one for their validated versions, and one relation and
 * member read per installation. A read that fails is thrown, as
 * getModuleRecord throws it. Nothing is kept after the call.
 */
export async function getModuleRecords(
  actorValue: ModuleActor,
  recordIds: readonly string[],
): Promise<ModuleRecordLookup[]> {
  if (recordIds.length === 0) return [];
  const actor = validatedActor(actorValue);
  assertNotGuestLookup(actor);
  const ids = [...new Set(recordIds)];
  const answers = new Map<string, ModuleRecordLookup>();
  const fail = (id: string, error: unknown) => {
    answers.set(id, { ok: false, error });
  };
  // A stored file is verified once per version in this call; getModuleRecord
  // verifies the same files, with the same outcome, each time it is asked.
  const verified = new Map<string, Promise<DeftModuleManifestV1>>();
  const manifestOf = (version: VersionRow) => {
    let manifest = verified.get(version.id);
    if (!manifest) {
      manifest = verifyManifest(version);
      manifest.catch(() => undefined);
      verified.set(version.id, manifest);
    }
    return manifest;
  };

  const rows = await db
    .select()
    .from(moduleRecords)
    .where(and(
      inArray(moduleRecords.id, ids),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.is_deleted, false),
    ));
  const rowById = new Map(rows.map((row) => [row.id, row]));

  // findInstallation(db, actor, { installationId }, 'read') for each record's installation, from one read.
  const installationIds = [...new Set(rows.map((row) => row.installation_id))];
  const installationRows = installationIds.length === 0 ? [] : await db
    .select({ installation: moduleInstallations, version: moduleVersions })
    .from(moduleInstallations)
    .innerJoin(moduleVersions, installationJoinCondition())
    .where(and(
      eq(moduleInstallations.org_id, actor.org_id),
      eq(moduleInstallations.is_deleted, false),
      inArray(moduleInstallations.id, installationIds),
    ));
  const installationById = new Map<string, InstallationVersionRow>();
  for (const row of installationRows) {
    if (!installationById.has(row.installation.id)) installationById.set(row.installation.id, row);
  }
  const readableInstallation = async (installationId: string): Promise<InstallationVersionRow> => {
    const row = installationById.get(installationId);
    if (!row) throw new ModuleError('App not found', 'MODULE_NOT_FOUND', 404);
    assertRecordNotClosedToAgent(actor, row.installation);
    assertInstallationAccess(actor, row.installation, 'read', undefined);
    await manifestOf(row.version);
    return row;
  };

  const found: Array<{ row: RecordRow; installation: InstallationVersionRow }> = [];
  for (const id of ids) {
    const row = rowById.get(id);
    if (!row) {
      fail(id, new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404));
      continue;
    }
    try {
      found.push({ row, installation: await readableInstallation(row.installation_id) });
    } catch (error) {
      fail(id, error);
    }
  }

  const versionIds = [...new Set(found.map(({ row }) => row.validated_version_id))];
  const versions = versionIds.length === 0 ? [] : await db
    .select()
    .from(moduleVersions)
    .where(and(
      inArray(moduleVersions.id, versionIds),
      eq(moduleVersions.org_id, actor.org_id),
    ));

  const byInstallation = new Map<string, { manifest: DeftModuleManifestV1; entries: Array<{ id: string; record: ModuleRecord }> }>();
  for (const { row, installation } of found) {
    try {
      const validatedVersion = versions.find((version) => (
        version.id === row.validated_version_id && version.installation_id === installation.installation.id
      ));
      if (!validatedVersion) throw new Error(`Validated app version ${row.validated_version_id} is missing`);
      await manifestOf(validatedVersion);
      const activeManifest = await manifestOf(installation.version);
      // resolveModuleRecordFields refuses a record type the active file does not declare.
      collectionFor(activeManifest, row.collection_key);
      const group = byInstallation.get(installation.installation.id)
        ?? { manifest: activeManifest, entries: [] };
      group.entries.push({ id: row.id, record: toRecord(row, installation.installation, validatedVersion) });
      byInstallation.set(installation.installation.id, group);
    } catch (error) {
      fail(row.id, error);
    }
  }

  for (const group of byInstallation.values()) {
    const records = await resolveModuleRecordFields(db, actor, group.entries.map((entry) => entry.record), group.manifest);
    group.entries.forEach((entry, index) => {
      const record = records[index];
      answers.set(entry.id, record
        ? { ok: true, record }
        : { ok: false, error: new Error(`Record ${entry.id} could not be found`) });
    });
  }
  return recordIds.map((id) => answers.get(id)!);
}

export type ModuleScalarFieldReadResult = Readonly<{
  ref: ModuleResourceRefV1;
  fields: Readonly<Record<string, ModuleRecordFieldValue>>;
  revision: number;
  active_manifest_digest: string;
  validated_manifest_digest: string;
  updated_at: string;
}>;

/**
 * Narrow internal field materialization for trusted App preparation callers.
 * The ResourceRef supplies identity only; ModuleService remains responsible
 * for tenant, installation, manifest, and record authorization.
 */
export async function readModuleRecordScalarFields(
  actorValue: ModuleActor,
  refValue: ModuleResourceRefV1,
  fieldKeysValue: readonly string[],
): Promise<ModuleScalarFieldReadResult> {
  const actor = validatedActor(actorValue);
  const parsedRef = ModuleResourceRefV1Schema.safeParse(refValue);
  if (!parsedRef.success) {
    throw new ModuleError('Invalid app record reference', 'MODULE_VALIDATION_ERROR', 400);
  }
  if (
    !Array.isArray(fieldKeysValue)
    || fieldKeysValue.length === 0
    || fieldKeysValue.length > MODULE_LIMITS.fields_per_collection
  ) {
    throw new ModuleError(
      `Between 1 and ${MODULE_LIMITS.fields_per_collection} app fields are required`,
      'MODULE_VALIDATION_ERROR',
      400,
    );
  }
  const fieldKeys: string[] = [];
  for (const fieldKeyValue of fieldKeysValue) {
    const parsedFieldKey = ModuleFieldKeySchema.safeParse(fieldKeyValue);
    if (!parsedFieldKey.success) {
      throw new ModuleError('Invalid field key', 'MODULE_VALIDATION_ERROR', 400);
    }
    fieldKeys.push(parsedFieldKey.data);
  }
  if (new Set(fieldKeys).size !== fieldKeys.length) {
    throw new ModuleError(
      'Requested fields must be unique',
      'MODULE_VALIDATION_ERROR',
      400,
    );
  }

  const ref = parsedRef.data;
  return db.transaction(async (tx) => {
    const installation = await findInstallation(
      tx,
      actor,
      { installationId: ref.provider.provider_instance_id },
      'read',
      { lock: true },
    );
    const activeManifest = await verifyManifest(installation.version);
    const activeCollection = activeManifest.collections.find(
      (candidate) => candidate.key === ref.resource_type,
    );
    if (!activeCollection) {
      throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    }

    const [record] = await tx
      .select()
      .from(moduleRecords)
      .where(and(
        eq(moduleRecords.org_id, actor.org_id),
        eq(moduleRecords.installation_id, installation.installation.id),
        eq(moduleRecords.collection_key, ref.resource_type),
        eq(moduleRecords.id, ref.resource_id),
        eq(moduleRecords.is_deleted, false),
      ))
      .limit(1);
    if (!record) {
      throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    }

    const [validatedVersion] = await tx
      .select()
      .from(moduleVersions)
      .where(and(
        eq(moduleVersions.id, record.validated_version_id),
        eq(moduleVersions.org_id, actor.org_id),
        eq(moduleVersions.installation_id, installation.installation.id),
      ))
      .limit(1);
    if (!validatedVersion) {
      throw new Error(`Validated app version ${record.validated_version_id} is missing`);
    }
    const validatedManifest = await verifyManifest(validatedVersion);
    const validatedCollection = validatedManifest.collections.find(
      (candidate) => candidate.key === ref.resource_type,
    );
    if (!validatedCollection) {
      throw new Error(
        `Validated app version ${validatedVersion.id} is missing record type ${ref.resource_type}`,
      );
    }

    const fields: Record<string, ModuleRecordFieldValue> = {};
    for (const fieldKey of fieldKeys) {
      const activeField = activeCollection.fields.find((candidate) => candidate.key === fieldKey);
      const validatedField = validatedCollection.fields.find(
        (candidate) => candidate.key === fieldKey,
      );
      if (!activeField || !validatedField) {
        throw new ModuleError(
          `Unknown field: ${fieldKey}`,
          'MODULE_VALIDATION_ERROR',
          400,
        );
      }
      if (
        activeField.type === 'relation'
        || activeField.type === 'resource_ref'
        || activeField.type === 'member'
        || validatedField.type === 'relation'
        || validatedField.type === 'resource_ref'
        || validatedField.type === 'member'
      ) {
        throw new ModuleError(
          `Field cannot be read as one value: ${fieldKey}`,
          'MODULE_VALIDATION_ERROR',
          400,
        );
      }
      if (!Object.prototype.hasOwnProperty.call(record.data, fieldKey)) {
        throw new ModuleError(
          `Field is empty: ${fieldKey}`,
          'MODULE_VALIDATION_ERROR',
          400,
        );
      }
      const value = (record.data as ModuleRecordData)[fieldKey];
      const validatedIssue = validateModuleFieldValue(validatedField, value);
      const activeIssue = validateModuleFieldValue(activeField, value);
      if (validatedIssue || activeIssue || value === undefined) {
        throw new ModuleError(
          `Field value is invalid: ${fieldKey}`,
          'MODULE_VALIDATION_ERROR',
          400,
        );
      }
      fields[fieldKey] = Array.isArray(value) ? [...value] : value;
    }

    return {
      ref,
      fields,
      revision: record.revision,
      active_manifest_digest: installation.version.manifest_digest,
      validated_manifest_digest: validatedVersion.manifest_digest,
      updated_at: toIso(record.updated_at),
    };
  });
}

export type ModuleRelationEndpoint = Readonly<{
  ref: ModuleResourceRefV1;
  installation: ModuleInstallationView;
  record: Readonly<{
    id: string;
    collection_key: string;
    revision: number;
    label: string;
    updated_at: Date;
  }>;
}>;

/**
 * Transaction-local authorization and locking for generic relation writes.
 * Callers must acquire endpoints in deterministic order. ModuleService remains
 * the sole owner of Module access, lifecycle, manifest, and record policy.
 */
export async function resolveModuleRelationEndpointWithExecutor(
  executor: ModuleDbExecutor,
  actorValue: ModuleActor,
  ref: ModuleResourceRefV1,
  mode: 'read' | 'write',
): Promise<ModuleRelationEndpoint> {
  const actor = validatedActor(actorValue);
  const row = await findInstallation(
    executor,
    actor,
    { installationId: ref.provider.provider_instance_id },
    mode,
    { lock: true },
  );
  const manifest = await verifyManifest(row.version);
  const collection = manifest.collections.find((item) => item.key === ref.resource_type);
  if (!collection) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);

  let recordQuery = executor
    .select()
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.installation_id, row.installation.id),
      eq(moduleRecords.id, ref.resource_id),
      eq(moduleRecords.collection_key, ref.resource_type),
      eq(moduleRecords.is_deleted, false),
    ))
    .limit(1);
  if ('for' in recordQuery) {
    recordQuery = (recordQuery as typeof recordQuery & {
      for: (strength: 'update') => typeof recordQuery;
    }).for('update');
  }
  const [record] = await recordQuery;
  if (!record) throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  return {
    ref,
    installation: toInstallationView(
      row,
      manifest,
      (await owningAppsByModuleInstallation(executor, actor.org_id, [row.installation.id]))
        .get(row.installation.id) ?? null,
    ),
    record: {
      id: record.id,
      collection_key: record.collection_key,
      revision: record.revision,
      label: record.search_title || projectModuleRecordDisplayTitle(manifest, record.collection_key, record.data) || record.id,
      updated_at: record.updated_at,
    },
  };
}

function collectionFor(
  manifest: DeftModuleManifestV1,
  collectionKey: string,
): DeftModuleManifestV1['collections'][number] {
  const collection = manifest.collections.find((candidate) => candidate.key === collectionKey);
  if (!collection) {
    throw new ModuleError(
      `Unknown record type: ${collectionKey}`,
      'MODULE_VALIDATION_ERROR',
      400,
    );
  }
  return collection;
}

function fieldFor(
  manifest: DeftModuleManifestV1,
  collectionKey: string,
  fieldKey: string,
): ModuleField {
  const field = collectionFor(manifest, collectionKey).fields.find((candidate) => candidate.key === fieldKey);
  if (!field) {
    throw new ModuleError(
      `Unknown field: ${fieldKey}`,
      'MODULE_VALIDATION_ERROR',
      400,
    );
  }
  return field;
}

function jsonText(fieldKey: string): SQL<string> {
  return sql<string>`${moduleRecords.data} ->> ${fieldKey}`;
}

function jsonValue(fieldKey: string): SQL<unknown> {
  return sql`${moduleRecords.data} -> ${fieldKey}`;
}

function moduleValidationError(message: string): never {
  throw new ModuleError(message, 'MODULE_VALIDATION_ERROR', 400);
}

function assertValidModuleFilterValue(
  field: ModuleField,
  value: unknown,
  operator: ModuleRecordQueryRequest['filters'][number]['operator'],
): void {
  const issue = validateModuleFieldValue(field, value);
  if (issue) moduleValidationError(`${operator} value for ${field.key}: ${issue.message}`);
}

function assertModuleFilterCompatibility(
  field: ModuleField,
  filter: ModuleRecordQueryRequest['filters'][number],
): void {
  if (field.type === 'relation' || field.type === 'resource_ref') {
    moduleValidationError('Reference fields must be queried through the relation endpoint');
  }
  if (filter.operator === 'date_relative') {
    if (field.type !== 'date') moduleValidationError('date_relative requires a date field');
    if (!isModuleRelativeDatePeriod(filter.value)) moduleValidationError('Invalid relative date period');
    return;
  }
  if (filter.operator === 'is_empty') {
    if (typeof filter.value !== 'boolean') moduleValidationError('is_empty requires a boolean value');
    return;
  }
  if (filter.operator === 'eq' || filter.operator === 'neq') {
    assertValidModuleFilterValue(field, filter.value, filter.operator);
    return;
  }

  if (filter.operator === 'contains') {
    if (typeof filter.value !== 'string') {
      moduleValidationError('contains requires a string value');
    }
    if (field.type === 'multi_select') {
      if (!field.options.some((option) => option.value === filter.value)) {
        moduleValidationError(`contains value for ${field.key} must match a declared option: ${namedModuleOptions(field.options)}`);
      }
      return;
    }
    if (field.type === 'tags') {
      assertValidModuleFilterValue(field, [filter.value], filter.operator);
      return;
    }
    if (field.type === 'member' && field.multiple) {
      assertValidModuleFilterValue(field, [filter.value], filter.operator);
      return;
    }
    if (!['text', 'long_text', 'email', 'url'].includes(field.type)) {
      moduleValidationError('contains is only valid for text or multi-select fields');
    }
    return;
  }

  if (filter.operator === 'in') {
    if (!Array.isArray(filter.value) || !filter.value.every((item) => typeof item === 'string')) {
      moduleValidationError('in requires an array of string values');
    }
    if (![
      'text',
      'long_text',
      'email',
      'url',
      'date',
      'datetime',
      'single_select',
      'multi_select',
      'member',
      'tags',
    ].includes(field.type)) {
      moduleValidationError('in is not valid for this field type');
    }
    if (field.type === 'tags' || (field.type === 'member' && field.multiple)) {
      assertValidModuleFilterValue(field, filter.value, filter.operator);
      return;
    }
    for (const item of filter.value) {
      if (field.type === 'multi_select') {
        if (!field.options.some((option) => option.value === item)) {
          moduleValidationError(`in value for ${field.key} must match a declared option: ${namedModuleOptions(field.options)}`);
        }
      } else {
        assertValidModuleFilterValue(field, item, filter.operator);
      }
    }
    return;
  }

  if (!['number', 'date', 'datetime'].includes(field.type)) {
    moduleValidationError(`${filter.operator} is only valid for number/date fields`);
  }
  assertValidModuleFilterValue(field, filter.value, filter.operator);
}

function isJsonArrayModuleField(field: ModuleField): boolean {
  return field.type === 'multi_select'
    || field.type === 'tags'
    || (field.type === 'member' && field.multiple);
}

function typedModuleFieldExpression(field: ModuleField): SQL {
  const textExpression = jsonText(field.key);
  switch (field.type) {
    case 'number': return sql`(${textExpression})::double precision`;
    case 'boolean': return sql`(${textExpression})::boolean`;
    case 'date': return sql`(${textExpression})::date`;
    case 'datetime': return sql`(${textExpression})::timestamptz`;
    default: return textExpression;
  }
}

function typedModuleFilterValue(field: ModuleField, value: string | number | boolean): SQL {
  switch (field.type) {
    case 'number': return sql`${value}::double precision`;
    case 'boolean': return sql`${value}::boolean`;
    case 'date': return sql`${value}::date`;
    case 'datetime': return sql`${value}::timestamptz`;
    default: return sql`${value}`;
  }
}

export function escapeModuleLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function literalModuleIlike(expression: SQLWrapper, value: string): SQL {
  return sql`${expression} ILIKE ${`%${escapeModuleLikeLiteral(value)}%`} ESCAPE '\\'`;
}

function moduleQuerySearchCondition(value: string, collection?: DeftModuleManifestV1['collections'][number]): SQL {
  const titleContains = literalModuleIlike(moduleRecords.search_title, value);
  const subtitleContains = literalModuleIlike(moduleRecords.search_subtitle, value);
  const tsQuery = sql`websearch_to_tsquery('simple'::regconfig, ${value})`;
  const relations = collection?.fields.flatMap((field) => field.type === 'relation' ? [{ key: field.key, targetCollection: field.target_collection }] : []) ?? [];
  const target = alias(moduleRecords, 'search_relation_target');
  const edge = alias(moduleRecordRelations, 'search_relation_edge');
  const relatedTitle = relations.length ? sql`EXISTS (${db.select({ id: target.id }).from(edge).innerJoin(target, and(
    eq(target.id, edge.target_record_id),
    eq(target.org_id, edge.org_id),
    eq(target.installation_id, edge.installation_id),
    eq(target.is_deleted, false),
  )).where(and(
    eq(edge.org_id, moduleRecords.org_id),
    eq(edge.installation_id, moduleRecords.installation_id),
    eq(edge.source_record_id, moduleRecords.id),
    eq(edge.is_deleted, false),
    or(...relations.map((field) => and(eq(edge.field_key, field.key), eq(target.collection_key, field.targetCollection)))),
    literalModuleIlike(target.search_title, value),
  ))})` : undefined;
  return or(
    sql`${moduleRecords.search_vector} @@ ${tsQuery}`,
    titleContains,
    subtitleContains,
    relatedTitle,
  )!;
}

function moduleFilterCondition(
  manifest: DeftModuleManifestV1,
  collectionKey: string,
  filter: ModuleRecordQueryRequest['filters'][number],
  today?: string,
): SQL {
  const field = fieldFor(manifest, collectionKey, filter.field);
  assertModuleFilterCompatibility(field, filter);
  const valueExpression = jsonValue(field.key);
  if (filter.operator === 'date_relative') {
    if (!today) moduleValidationError('Relative date filters require an explicit calendar day');
    assertValidModuleFilterValue(field, today, filter.operator);
    const date = typedModuleFieldExpression(field);
    const anchor = sql`${today}::date`;
    if (filter.value === 'past') return sql`${date} < ${anchor}`;
    if (filter.value === 'today') return sql`${date} = ${anchor}`;
    return sql`(${date} >= ${anchor} AND ${date} < ${anchor} + ${filter.value === 'next_30_days' ? 30 : 7}::integer)`;
  }
  if (filter.operator === 'is_empty') {
    const empty = sql`(${valueExpression} IS NULL OR ${valueExpression} IN ('null'::jsonb, '""'::jsonb, '[]'::jsonb))`;
    return filter.value ? empty : sql`NOT ${empty}`;
  }

  if (filter.operator === 'eq' || filter.operator === 'neq') {
    const comparison = isJsonArrayModuleField(field)
      ? sql`${valueExpression} = ${JSON.stringify(filter.value)}::jsonb`
      : sql`${typedModuleFieldExpression(field)} = ${typedModuleFilterValue(
          field,
          filter.value as string | number | boolean,
        )}`;
    return filter.operator === 'eq' ? comparison : sql`NOT (${comparison})`;
  }

  if (filter.operator === 'contains') {
    if (isJsonArrayModuleField(field)) {
      return sql`${valueExpression} @> jsonb_build_array(${filter.value as string}::text)`;
    }
    return literalModuleIlike(jsonText(field.key), filter.value as string);
  }

  if (filter.operator === 'in') {
    const values = filter.value as string[];
    if (values.length === 0) return sql`false`;
    if (isJsonArrayModuleField(field)) {
      return or(...values.map((item) => sql`${valueExpression} @> jsonb_build_array(${item}::text)`))!;
    }
    return sql`${typedModuleFieldExpression(field)} IN (${sql.join(
      values.map((item) => typedModuleFilterValue(field, item)),
      sql`, `,
    )})`;
  }

  const left = typedModuleFieldExpression(field);
  const right = typedModuleFilterValue(field, filter.value as string | number);
  switch (filter.operator) {
    case 'gt': return sql`${left} > ${right}`;
    case 'gte': return sql`${left} >= ${right}`;
    case 'lt': return sql`${left} < ${right}`;
    case 'lte': return sql`${left} <= ${right}`;
    default: throw new ModuleError('Unsupported filter operator', 'MODULE_VALIDATION_ERROR', 400);
  }
}

function moduleSortExpression(
  manifest: DeftModuleManifestV1,
  collectionKey: string,
  sort: ModuleRecordQueryRequest['sort'],
): SQL {
  if (!sort || sort.field === 'updated_at') return sql`${moduleRecords.updated_at}`;
  if (sort.field === 'created_at') return sql`${moduleRecords.created_at}`;
  const field = fieldFor(manifest, collectionKey, sort.field);
  if (field.type === 'multi_select') {
    throw new ModuleError('Cannot sort by a multi-select field', 'MODULE_VALIDATION_ERROR', 400);
  }
  if (isJsonArrayModuleField(field) || field.type === 'relation' || field.type === 'resource_ref') {
    throw new ModuleError('Cannot sort by an array or relation field', 'MODULE_VALIDATION_ERROR', 400);
  }
  return typedModuleFieldExpression(field);
}

/**
 * What an agent's tool checks before it filters, because "no records" reads as a finished answer: a person is a
 * member of this workspace, now or before, by id. A link is not filtered here, and the refusal names the tool for it.
 */
async function assertAgentFilters(orgId: string, manifest: DeftModuleManifestV1, input: ModuleListQuery): Promise<void> {
  const people: string[] = [];
  for (const filter of input.filters) {
    const field = fieldFor(manifest, input.collection_key, filter.field);
    if (field.type === 'relation') {
      moduleValidationError(`${field.key} is a link and cannot be filtered here. Use module_record_incoming with the record it links to`);
    }
    if (field.type === 'resource_ref') {
      moduleValidationError(`${field.key} links to records of another app and cannot be filtered. Read the records and look at their links`);
    }
    if (field.type === 'member' && filter.operator !== 'is_empty') {
      people.push(...[filter.value].flat().filter((value): value is string => typeof value === 'string'));
    }
  }
  if (people.length === 0) return;
  const known = new Set((await db.select({ id: orgMembers.user_id }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), inArray(orgMembers.user_id, people)))).map((member) => member.id));
  const stranger = people.find((id) => !known.has(id));
  if (stranger !== undefined) {
    moduleValidationError(`${stranger.slice(0, 80)} is not a member id; take it from member_list`);
  }
}

function validateSavedViewConfig(
  manifest: DeftModuleManifestV1,
  collectionKey: string,
  config: ModuleSavedViewConfig,
): void {
  const collection = collectionFor(manifest, collectionKey);
  const fieldByKey = new Map(collection.fields.map((field) => [field.key, field]));
  for (const fieldKey of config.fields) fieldFor(manifest, collectionKey, fieldKey);
  for (const filter of config.filters) assertModuleFilterCompatibility(
    fieldFor(manifest, collectionKey, filter.field),
    filter,
  );
  if (config.sort) moduleSortExpression(manifest, collectionKey, config.sort);

  if (config.type === 'board') {
    const field = fieldByKey.get(config.group_by);
    if (config.summary && (field?.type !== 'single_select'
      || fieldByKey.get(config.summary.value_field)?.type !== 'number'
      || fieldByKey.get(config.summary.unit_field)?.type !== 'single_select')) {
      moduleValidationError('Summary requires a number value and single-select group and unit fields');
    }
    if (!field || !['single_select', 'member', 'tags'].includes(field.type)) {
      moduleValidationError('Board group_by must reference a select, member, or tags field');
    }
  }
  if (config.type === 'timeline') {
    for (const fieldKey of [config.start_field, ...(config.end_field ? [config.end_field] : [])]) {
      const field = fieldByKey.get(fieldKey);
      if (!field || (field.type !== 'date' && field.type !== 'datetime')) {
        moduleValidationError(`Timeline field must reference a date or datetime: ${fieldKey}`);
      }
    }
  }
}

export const _moduleQueryCompilerForTest = Object.freeze({
  filterCondition: moduleFilterCondition,
  searchCondition: moduleQuerySearchCondition,
  sortExpression: moduleSortExpression,
});

export async function summarizeModuleRecords(actorValue: ModuleActor, inputValue: ModuleRecordSummaryRequest) {
  const input = ModuleRecordSummaryRequestSchema.parse(inputValue);
  const actor = validatedActor(actorValue);
  const installation = await findInstallation(db, actor, { moduleId: input.module_id }, 'read');
  const manifest = await verifyManifest(installation.version);
  const valueField = fieldFor(manifest, input.collection_key, input.value_field);
  const groupField = fieldFor(manifest, input.collection_key, input.group_field);
  const unitField = input.unit_field ? fieldFor(manifest, input.collection_key, input.unit_field) : undefined;
  if (valueField.type !== 'number' || groupField.type !== 'single_select' || (unitField && unitField.type !== 'single_select')) {
    throw new ModuleError('Summaries require a number value and single-select group/unit fields', 'MODULE_VALIDATION_ERROR', 400);
  }
  const group = jsonText(groupField.key);
  const unit = unitField ? jsonText(unitField.key) : sql`NULL::text`;
  const amount = sql`(${jsonText(valueField.key)})::numeric`;
  const rows = await db.select({
    group: sql<string | null>`${group}`,
    unit: sql<string | null>`${unit}`,
    record_count: sql<string>`count(*)::text`,
    valued_count: sql<string>`count(${amount})::text`,
    total: sql<string | null>`sum(${amount})::text`,
  }).from(moduleRecords).where(and(
    eq(moduleRecords.org_id, actor.org_id),
    eq(moduleRecords.installation_id, installation.installation.id),
    eq(moduleRecords.collection_key, input.collection_key),
    eq(moduleRecords.is_deleted, false),
    ...(input.search ? [moduleQuerySearchCondition(input.search, collectionFor(manifest, input.collection_key))] : []),
    ...input.filters.map((filter) => moduleFilterCondition(manifest, input.collection_key, filter, input.today)),
  )).groupBy(sql`1`, sql`2`).orderBy(sql`1`, sql`2`).limit(1001);
  if (rows.length > 1000) throw new ModuleError('Too many summary groups; narrow the filters', 'MODULE_VALIDATION_ERROR', 400);
  return {
    manifest_digest: installation.version.manifest_digest,
    groups: rows.map((row) => ({ ...row, total: unitField && row.unit === null ? null : row.total })),
  };
}

/** Which records a list shows, and in which order: for its pages and for its export. */
function moduleListSql(
  actor: ModuleActor,
  installationId: string,
  manifest: DeftModuleManifestV1,
  input: ModuleListQuery,
  options: { forAgent?: boolean } = {},
): { where: SQL | undefined; orderBy: SQL[] } {
  const collection = collectionFor(manifest, input.collection_key);
  // An agent reads page after page. In the order of the last change, an edit between two pages would hide a record.
  const sort = input.sort ?? (options.forAgent ? { field: 'created_at' as const, direction: 'desc' as const } : undefined);
  const direction = sort?.direction === 'asc' ? asc : desc;
  const value = moduleSortExpression(manifest, input.collection_key, sort);
  // Empty values come last in both directions. The two times of the record itself are never empty.
  const first = !sort || sort.field === 'created_at' || sort.field === 'updated_at'
    ? direction(value)
    : sql`${direction(['number', 'boolean', 'date', 'datetime'].includes(fieldFor(manifest, input.collection_key, sort.field).type)
      ? value : sql`NULLIF(${value}, '')`)} NULLS LAST`;
  return {
    where: and(
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.installation_id, installationId),
      eq(moduleRecords.collection_key, input.collection_key),
      eq(moduleRecords.is_deleted, false),
      ...(input.search ? [moduleQuerySearchCondition(input.search, collection)] : []),
      ...input.filters.map((filter) => moduleFilterCondition(manifest, input.collection_key, filter, input.today)),
    ),
    orderBy: [first, direction(moduleRecords.id)],
  };
}

export type ModuleListQuery = Omit<ModuleRecordQueryRequest, 'limit' | 'cursor'>;
/** One question to Postgres holds at most 65,535 values, and the records of one page can link to more than that. */
const EXPORT_IDS_AT_ONCE = 30_000;

async function askInParts<T>(ids: string[], atOnce: number, ask: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const answers: T[][] = [];
  for (let start = 0; start < ids.length; start += atOnce) answers.push(await ask(ids.slice(start, start + atOnce)));
  return answers.flat();
}

export type ModuleListExportRow = { record: ModuleRecord; resourceLabels: Map<string, string[]> };

/**
 * A whole list for its export (lib/module-csv-export.ts), with the checks and the order of queryModuleRecords, which
 * asks for one page. `ids` holds one more than `maximum` when there are more.
 */
export async function readModuleListForExport(executor: ModuleDbExecutor, actorValue: ModuleActor, input: ModuleListQuery, maximum: number) {
  const actor = validatedActor(actorValue);
  const { installation, version } = await findInstallation(executor, actor, { moduleId: input.module_id }, 'read');
  const manifest = await verifyManifest(version);
  const { where, orderBy } = moduleListSql(actor, installation.id, manifest, input);
  const found = await executor.select({ id: moduleRecords.id }).from(moduleRecords).where(where).orderBy(...orderBy).limit(maximum + 1);
  return {
    installationId: installation.id,
    collection: collectionFor(manifest, input.collection_key),
    ids: found.map((row) => row.id),
    async rows(ids: string[]): Promise<ModuleListExportRow[]> {
      const rows = await executor
        .select({ record: moduleRecords, version: moduleVersions })
        .from(moduleRecords)
        .innerJoin(moduleVersions, and(
          eq(moduleVersions.org_id, moduleRecords.org_id),
          eq(moduleVersions.installation_id, moduleRecords.installation_id),
          eq(moduleVersions.id, moduleRecords.validated_version_id),
        ))
        .where(and(eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installation.id), inArray(moduleRecords.id, ids)));
      await Promise.all([...new Map(rows.map((row) => [row.version.id, row.version])).values()].map(verifyManifest));
      const byId = new Map(rows.map((row) => [row.record.id, row]));
      const records = await resolveModuleRecordFields(executor, actor, ids.map((id) => {
        const row = byId.get(id)!;
        return toRecord(row.record, installation, row.version);
      }), manifest, EXPORT_IDS_AT_ONCE);
      const linksToOtherApps = (collectionFor(manifest, input.collection_key).fields as ModuleField[]).some((field) => field.type === 'resource_ref');
      const labels = linksToOtherApps
        ? await resourceLabelsByRecord(executor, actor, installation.id, input.collection_key, ids)
        : new Map<string, Map<string, string[]>>();
      return records.map((record) => ({ record, resourceLabels: labels.get(record.id) ?? new Map() }));
    },
  };
}

/**
 * The names behind the links to records of other apps, by record and field. Each other app is read as the caller may
 * read it. As on the record's page, those that are gone or out of reach are one "Not available", with no name and no
 * number.
 */
async function resourceLabelsByRecord(
  executor: ModuleDbExecutor,
  actor: ModuleActor,
  installationId: string,
  collectionKey: string,
  recordIds: string[],
): Promise<Map<string, Map<string, string[]>>> {
  const edges = await executor
    .select({
      source: resourceRelationSets.source_resource_id,
      field: resourceRelationSets.relation_key,
      provider: resourceRelationEdges.target_provider_kind,
      installation: resourceRelationEdges.target_provider_instance_id,
      type: resourceRelationEdges.target_resource_type,
      target: resourceRelationEdges.target_resource_id,
    })
    .from(resourceRelationSets)
    .innerJoin(resourceRelationEdges, and(
      eq(resourceRelationEdges.org_id, resourceRelationSets.org_id),
      eq(resourceRelationEdges.relation_set_id, resourceRelationSets.id),
      eq(resourceRelationEdges.is_deleted, false),
    ))
    .where(and(
      eq(resourceRelationSets.org_id, actor.org_id),
      eq(resourceRelationSets.source_provider_kind, 'module'),
      eq(resourceRelationSets.source_provider_instance_id, installationId),
      eq(resourceRelationSets.source_resource_type, collectionKey),
      inArray(resourceRelationSets.source_resource_id, recordIds),
    ))
    .orderBy(asc(resourceRelationEdges.position), asc(resourceRelationEdges.id));
  const names = new Map<string, string>();
  const linked = edges.filter((edge) => edge.provider === 'module');
  for (const target of new Set(linked.map((edge) => edge.installation))) {
    let manifest: DeftModuleManifestV1 | null;
    try {
      manifest = await readableManifest((await findInstallation(executor, actor, { installationId: target }, 'read', { allowUnusableStoredFile: true })).version);
    } catch (error) {
      if (isModuleError(error)) continue;
      throw error;
    }
    if (!manifest) continue;
    const targetIds = [...new Set(linked.filter((edge) => edge.installation === target).map((edge) => edge.target))];
    const rows = await askInParts(targetIds, EXPORT_IDS_AT_ONCE, (part) => executor.select().from(moduleRecords).where(and(
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.installation_id, target),
      eq(moduleRecords.is_deleted, false),
      inArray(moduleRecords.id, part),
    )));
    for (const row of rows) names.set(`${target}\0${row.collection_key}\0${row.id}`, referenceFor(row, manifest).label);
  }
  const labels = new Map<string, Map<string, string[]>>();
  const closed = new Set<string[]>();
  for (const edge of edges) {
    const fields = labels.get(edge.source) ?? new Map<string, string[]>();
    labels.set(edge.source, fields);
    const own = fields.get(edge.field) ?? [];
    fields.set(edge.field, own);
    const name = names.get(`${edge.installation}\0${edge.type}\0${edge.target}`);
    if (name === undefined) closed.add(own);
    else own.push(name);
  }
  for (const own of closed) own.push('Not available');
  return labels;
}

export async function queryModuleRecords(
  actorValue: ModuleActor,
  input: ModuleRecordQueryRequest,
  /** `forAgent`: an agent's tool asks. It gets the total, an order that edits do not change, and no silent "none". */
  options: { forAgent?: boolean } = {},
): Promise<ModuleRecordPage> {
  const actor = validatedActor(actorValue);
  const installation = await findInstallation(db, actor, { moduleId: input.module_id }, 'read');
  const manifest = installation.manifest ?? await verifyManifest(installation.version);
  if (options.forAgent) await assertAgentFilters(actor.org_id, manifest, input);
  const { where, orderBy } = moduleListSql(actor, installation.installation.id, manifest, input, options);
  const offset = decodeCursor(input.cursor);
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);

  const versionOfRecord = and(
    eq(moduleVersions.org_id, moduleRecords.org_id),
    eq(moduleVersions.installation_id, moduleRecords.installation_id),
    eq(moduleVersions.id, moduleRecords.validated_version_id),
  );
  const [rows, counted] = await Promise.all([
    db
      .select({ record: moduleRecords, version: moduleVersions })
      .from(moduleRecords)
      .innerJoin(moduleVersions, versionOfRecord)
      .where(where)
      .orderBy(...orderBy)
      .limit(limit + 1)
      .offset(offset),
    options.forAgent
      ? db.select({ total: sql<number>`count(*)::int` }).from(moduleRecords).where(where)
      : [],
  ]);

  const hasMore = rows.length > limit;
  const selected = rows.slice(0, limit);
  await Promise.all([...new Map(selected.map((row) => [row.version.id, row.version])).values()].map(verifyManifest));
  const records = await resolveModuleRecordFields(
    db,
    actor,
    selected.map((row) => toRecord(row.record, installation.installation, row.version)),
    manifest,
  );
  return {
    records,
    next_cursor: hasMore ? encodeCursor(offset + limit) : null,
    ...(counted[0] ? { total: counted[0].total } : {}),
  };
}

export async function listModuleRecords(
  actorValue: ModuleActor,
  input: {
    module_id: string;
    collection_key: string;
    limit?: number;
    cursor?: string;
  },
): Promise<ModuleRecordPage> {
  return queryModuleRecords(actorValue, {
    module_id: input.module_id,
    collection_key: input.collection_key,
    filters: [],
    limit: input.limit ?? 25,
    ...(input.cursor ? { cursor: input.cursor } : {}),
  });
}

function assertPersonalViewActor(actor: ModuleActor, mode: AccessMode): asserts actor is Extract<ModuleActor, { kind: 'human' }> {
  assertNotGuestLookup(actor);
  if (mode === 'write') assertBaseWriteAccess(actor);
  else assertBaseReadAccess(actor);
  if (actor.kind !== 'human') {
    throw new ModuleError('Saved views belong to individual workspace members', 'MODULE_ACCESS_DENIED', 403);
  }
}

function toSavedView(
  row: SavedViewRow,
  moduleId: string,
): ModuleSavedView {
  return {
    id: row.id,
    installation_id: row.installation_id,
    module_id: moduleId,
    collection_key: row.collection_key,
    owner_user_id: row.owner_user_id,
    name: row.name,
    config: ModuleSavedViewConfigSchema.parse(row.config),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

export async function listModuleSavedViews(
  actorValue: ModuleActor,
  slug: string,
  collectionKey?: string,
): Promise<ModuleSavedView[]> {
  const actor = validatedActor(actorValue);
  assertPersonalViewActor(actor, 'read');
  const installation = await findInstallation(db, actor, { slug }, 'read');
  const manifest = await verifyManifest(installation.version);
  if (collectionKey) collectionFor(manifest, collectionKey);
  const conditions: SQL[] = [
    eq(moduleSavedViews.org_id, actor.org_id),
    eq(moduleSavedViews.installation_id, installation.installation.id),
    eq(moduleSavedViews.owner_user_id, actor.actor_id),
    eq(moduleSavedViews.is_deleted, false),
  ];
  if (collectionKey) conditions.push(eq(moduleSavedViews.collection_key, collectionKey));
  const rows = await db
    .select()
    .from(moduleSavedViews)
    .where(and(...conditions))
    .orderBy(asc(moduleSavedViews.name), asc(moduleSavedViews.id));
  return rows.map((row) => toSavedView(row, installation.installation.module_id));
}

function isSavedViewNameConflict(error: unknown): boolean {
  const databaseError = error instanceof DrizzleQueryError ? error.cause : error;
  return typeof databaseError === 'object' && databaseError !== null
    && 'code' in databaseError && databaseError.code === '23505'
    && 'constraint' in databaseError
    && databaseError.constraint === 'module_saved_views_active_name_unique';
}

export async function createModuleSavedView(
  actorValue: ModuleActor,
  slug: string,
  input: ModuleSavedViewCreateRequest,
): Promise<ModuleSavedView> {
  const actor = validatedActor(actorValue);
  assertPersonalViewActor(actor, 'write');
  const config = ModuleSavedViewConfigSchema.parse(input.config);
  try {
    return await db.transaction(async (tx) => {
      // Upgrade takes the same installation lock before locking/revalidating
      // saved views. Holding it through validation + insert prevents a view
      // validated against the old manifest from appearing after that scan.
      const installation = await findInstallation(
        tx,
        actor,
        { slug },
        'read',
        { lock: true },
      );
      validateSavedViewConfig(
        await verifyManifest(installation.version),
        input.collection_key,
        config,
      );
      const [row] = await tx.insert(moduleSavedViews).values({
        org_id: actor.org_id,
        installation_id: installation.installation.id,
        collection_key: input.collection_key,
        owner_user_id: actor.actor_id,
        name: input.name,
        view_type: config.type,
        config,
      }).returning();
      if (!row) throw new Error('Module saved view insert returned no row');
      return toSavedView(row, installation.installation.module_id);
    });
  } catch (error) {
    if (isSavedViewNameConflict(error)) {
      throw new ModuleError(
        'A saved view with this name already exists for this record type',
        'MODULE_SAVED_VIEW_CONFLICT',
        409,
      );
    }
    throw error;
  }
}

export async function updateModuleSavedView(
  actorValue: ModuleActor,
  slug: string,
  viewId: string,
  input: ModuleSavedViewUpdateRequest,
): Promise<ModuleSavedView> {
  const actor = validatedActor(actorValue);
  assertPersonalViewActor(actor, 'write');
  try {
    return await db.transaction(async (tx) => {
      const installation = await findInstallation(
        tx,
        actor,
        { slug },
        'read',
        { lock: true },
      );
      const [current] = await tx
        .select()
        .from(moduleSavedViews)
        .where(and(
          eq(moduleSavedViews.id, viewId),
          eq(moduleSavedViews.org_id, actor.org_id),
          eq(moduleSavedViews.installation_id, installation.installation.id),
          eq(moduleSavedViews.owner_user_id, actor.actor_id),
          eq(moduleSavedViews.is_deleted, false),
        ))
        .limit(1)
        .for('update');
      if (!current) {
        throw new ModuleError('Saved view not found', 'MODULE_SAVED_VIEW_NOT_FOUND', 404);
      }
      const config = input.config
        ? ModuleSavedViewConfigSchema.parse(input.config)
        : ModuleSavedViewConfigSchema.parse(current.config);
      validateSavedViewConfig(
        await verifyManifest(installation.version),
        current.collection_key,
        config,
      );
      const [row] = await tx
        .update(moduleSavedViews)
        .set({
          name: input.name ?? current.name,
          view_type: config.type,
          config,
        })
        .where(and(
          eq(moduleSavedViews.id, current.id),
          eq(moduleSavedViews.org_id, actor.org_id),
          eq(moduleSavedViews.owner_user_id, actor.actor_id),
          eq(moduleSavedViews.is_deleted, false),
        ))
        .returning();
      if (!row) throw new ModuleError('Saved view not found', 'MODULE_SAVED_VIEW_NOT_FOUND', 404);
      return toSavedView(row, installation.installation.module_id);
    });
  } catch (error) {
    if (isSavedViewNameConflict(error)) {
      throw new ModuleError(
        'A saved view with this name already exists for this record type',
        'MODULE_SAVED_VIEW_CONFLICT',
        409,
      );
    }
    throw error;
  }
}

export async function deleteModuleSavedView(
  actorValue: ModuleActor,
  slug: string,
  viewId: string,
): Promise<void> {
  const actor = validatedActor(actorValue);
  assertPersonalViewActor(actor, 'write');
  const deleted = await db.transaction(async (tx) => {
    const installation = await findInstallation(
      tx,
      actor,
      { slug },
      'read',
      { lock: true },
    );
    const [row] = await tx
      .update(moduleSavedViews)
      .set({ is_deleted: true, deleted_at: new Date() })
      .where(and(
        eq(moduleSavedViews.id, viewId),
        eq(moduleSavedViews.org_id, actor.org_id),
        eq(moduleSavedViews.installation_id, installation.installation.id),
        eq(moduleSavedViews.owner_user_id, actor.actor_id),
        eq(moduleSavedViews.is_deleted, false),
      ))
      .returning({ id: moduleSavedViews.id });
    return row;
  });
  if (!deleted) throw new ModuleError('Saved view not found', 'MODULE_SAVED_VIEW_NOT_FOUND', 404);
}

async function moduleRecordForRelation(
  executor: DbExecutor,
  actor: ModuleActor,
  recordId: string,
  expectedInstallationId?: string,
): Promise<RecordRow> {
  assertNotGuestLookup(actor);
  const [record] = await executor
    .select()
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.id, recordId),
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.is_deleted, false),
    ))
    .limit(1);
  if (!record || (expectedInstallationId && record.installation_id !== expectedInstallationId)) {
    throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
  }
  return record;
}

function referenceFor(
  row: Pick<RecordRow, 'id' | 'collection_key' | 'search_title' | 'search_subtitle' | 'data'>,
  manifest: DeftModuleManifestV1,
): ModuleRecordReference {
  return {
    id: row.id,
    collection_key: row.collection_key,
    label: row.search_title || projectModuleRecordDisplayTitle(manifest, row.collection_key, row.data) || row.id,
    ...(row.search_subtitle ? { subtitle: row.search_subtitle } : {}),
  };
}

async function resolveModuleRecordFields(
  executor: DbExecutor,
  actor: ModuleActor,
  records: ModuleRecord[],
  manifest: DeftModuleManifestV1,
  /** How many linked records or people one question asks for. */
  idsAtOnce = Infinity,
): Promise<ModuleRecord[]> {
  if (records.length === 0) return [];
  const recordIds = records.map((record) => record.id);
  const installationId = records[0]!.installation_id;
  if (records.some((record) => record.installation_id !== installationId)) {
    throw new Error('Record pages must belong to one app');
  }

  const edges = await executor
    .select()
    .from(moduleRecordRelations)
    .where(and(
      eq(moduleRecordRelations.org_id, actor.org_id),
      eq(moduleRecordRelations.installation_id, installationId),
      inArray(moduleRecordRelations.source_record_id, recordIds),
      eq(moduleRecordRelations.is_deleted, false),
    ))
    .orderBy(asc(moduleRecordRelations.field_key), asc(moduleRecordRelations.position));
  const targetIds = [...new Set(edges.map((edge) => edge.target_record_id))];
  const targets = await askInParts(targetIds, idsAtOnce, (part) => executor
    .select()
    .from(moduleRecords)
    .where(and(
      eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.installation_id, installationId),
      eq(moduleRecords.is_deleted, false),
      inArray(moduleRecords.id, part),
    )));
  const targetById = new Map(targets.map((target) => [target.id, target]));
  const edgesBySourceField = new Map<string, RelationRow[]>();
  for (const edge of edges) {
    const key = `${edge.source_record_id}\u0000${edge.field_key}`;
    const group = edgesBySourceField.get(key);
    if (group) group.push(edge);
    else edgesBySourceField.set(key, [edge]);
  }

  const memberIds = new Set<string>();
  for (const record of records) {
    const collection = collectionFor(manifest, record.collection_key);
    for (const field of collection.fields) {
      if (field.type !== 'member') continue;
      const value = record.data[field.key];
      if (typeof value === 'string') memberIds.add(value);
      if (Array.isArray(value)) value.forEach((id) => memberIds.add(id));
    }
  }
  const memberRows = await askInParts([...memberIds], idsAtOnce, (part) => executor
    .select({ id: users.id, name: users.name })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(
      eq(orgMembers.org_id, actor.org_id),
      eq(orgMembers.is_active, true),
      inArray(orgMembers.user_id, part),
    )));
  const memberLabelById = new Map(memberRows.map((member) => [
    member.id,
    member.name.trim().slice(0, 500) || member.id,
  ]));

  return records.map((record) => {
    const collection = collectionFor(manifest, record.collection_key);
    const fields = collection.fields as ModuleField[];
    const relations: ModuleRelationGroup[] = fields
      .filter((field): field is Extract<ModuleField, { type: 'relation' }> => field.type === 'relation')
      .map((field) => ({
        field_key: field.key,
        records: (edgesBySourceField.get(`${record.id}\u0000${field.key}`) ?? [])
          .map((edge) => targetById.get(edge.target_record_id))
          .filter((target): target is RecordRow => (
            target !== undefined && target.collection_key === field.target_collection
          ))
          .map((target) => referenceFor(target, manifest)),
      }));
    const members: ModuleMemberGroup[] = fields
      .filter((field): field is Extract<ModuleField, { type: 'member' }> => field.type === 'member')
      .map((field) => {
        const raw = record.data[field.key];
        const ids = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
        return {
          field_key: field.key,
          members: ids.flatMap((id) => {
            const label = memberLabelById.get(id);
            return label ? [{ id, label }] : [];
          }),
        };
      });
    return { ...record, relations, members };
  });
}

export async function listModuleRecordReferences(
  actorValue: ModuleActor,
  slug: string,
  collectionKey: string,
  ids?: string[],
  /** Without ids: only records whose name contains `search`, at most `limit` of them. */
  page: { search?: string; limit?: number } = {},
): Promise<ModuleRecordReference[]> {
  const actor = validatedActor(actorValue);
  const installation = await findInstallation(db, actor, { slug }, 'read');
  const manifest = installation.manifest ?? await verifyManifest(installation.version);
  collectionFor(manifest, collectionKey);
  if (ids && ids.length === 0) return [];
  const conditions: SQL[] = [
    eq(moduleRecords.org_id, actor.org_id),
    eq(moduleRecords.installation_id, installation.installation.id),
    eq(moduleRecords.collection_key, collectionKey),
    eq(moduleRecords.is_deleted, false),
  ];
  if (ids) conditions.push(inArray(moduleRecords.id, ids));
  else if (page.search) conditions.push(literalModuleIlike(moduleRecords.search_title, page.search));
  const rows = await db
    .select()
    .from(moduleRecords)
    .where(and(...conditions))
    .orderBy(asc(moduleRecords.search_title), asc(moduleRecords.id))
    .limit(ids ? Math.min(ids.length, 100) : page.limit ?? 100);
  return rows.map((row) => referenceFor(row, manifest));
}

export async function getModuleRecordRelations(
  actorValue: ModuleActor,
  recordId: string,
  options?: { expectedInstallationId?: string },
): Promise<ModuleRelationGroup[]> {
  const actor = validatedActor(actorValue);
  const source = await moduleRecordForRelation(db, actor, recordId, options?.expectedInstallationId);
  const installation = await findInstallation(
    db,
    actor,
    { installationId: source.installation_id },
    'read',
  );
  const manifest = await verifyManifest(installation.version);
  const fields = collectionFor(manifest, source.collection_key).fields.filter(
    (field): field is Extract<ModuleField, { type: 'relation' }> => field.type === 'relation',
  );
  const edges = await db
    .select()
    .from(moduleRecordRelations)
    .where(and(
      eq(moduleRecordRelations.org_id, actor.org_id),
      eq(moduleRecordRelations.installation_id, source.installation_id),
      eq(moduleRecordRelations.source_record_id, source.id),
      eq(moduleRecordRelations.is_deleted, false),
    ))
    .orderBy(asc(moduleRecordRelations.field_key), asc(moduleRecordRelations.position));
  const targetIds = [...new Set(edges.map((edge) => edge.target_record_id))];
  const targets = targetIds.length === 0
    ? []
    : await db
      .select()
      .from(moduleRecords)
      .where(and(
        eq(moduleRecords.org_id, actor.org_id),
        eq(moduleRecords.installation_id, source.installation_id),
        eq(moduleRecords.is_deleted, false),
        inArray(moduleRecords.id, targetIds),
      ));
  const targetById = new Map(targets.map((target) => [target.id, target]));
  return fields.map((field) => ({
    field_key: field.key,
    records: edges
      .filter((edge) => edge.field_key === field.key)
      .map((edge) => targetById.get(edge.target_record_id))
      .filter((record): record is RecordRow => record !== undefined)
      .map((record) => referenceFor(record, manifest)),
  }));
}

/** Latest qualifying direct relation, read from live records rather than a denormalized timestamp. */
export async function getModuleRelatedLatest(actorValue: ModuleActor, recordId: string, expectedInstallationId: string) {
  const actor = validatedActor(actorValue);
  const target = await moduleRecordForRelation(db, actor, recordId, expectedInstallationId);
  const installation = await findInstallation(db, actor, { installationId: target.installation_id }, 'read');
  const manifest = await verifyManifest(installation.version);
  const definitions = collectionFor(manifest, target.collection_key).latest_related ?? [];
  const summaries = await Promise.all(definitions.map(async (definition) => {
    const source = collectionFor(manifest, definition.source_collection);
    const dateField = fieldFor(manifest, source.key, definition.date_field);
    const date = typedModuleFieldExpression(dateField);
    const [latest] = await db.select({ record: moduleRecords }).from(moduleRecordRelations)
      .innerJoin(moduleRecords, and(
        eq(moduleRecords.id, moduleRecordRelations.source_record_id),
        eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, target.installation_id),
        eq(moduleRecords.collection_key, source.key), eq(moduleRecords.is_deleted, false),
      ))
      .where(and(
        eq(moduleRecordRelations.org_id, actor.org_id), eq(moduleRecordRelations.installation_id, target.installation_id),
        eq(moduleRecordRelations.target_record_id, target.id), eq(moduleRecordRelations.field_key, definition.relation_field),
        eq(moduleRecordRelations.is_deleted, false), sql`${date} <= now()`,
        ...(definition.where ?? []).map((match) => moduleFilterCondition(manifest, source.key, { field: match.field, operator: 'in', value: match.values })),
      ))
      .orderBy(sql`${date} desc nulls last`, asc(moduleRecords.id)).limit(1);
    return { key: definition.key, label: definition.label, ...(definition.description ? { description: definition.description } : {}), date_type: dateField.type,
      latest: latest ? { record: referenceFor(latest.record, manifest), date: latest.record.data[dateField.key] } : null };
  }));
  return ModuleRelatedLatestResponseSchema.parse({ summaries });
}

/** Read the inverse of one declared same-Module relation, without scanning the client cache. */
export async function listIncomingModuleRecords(
  actorValue: ModuleActor,
  recordId: string,
  input: {
    expectedInstallationId: string;
    collection_key: string;
    field_key: string;
    date_field?: string;
    limit?: number;
    cursor?: string;
  },
): Promise<ModuleRecordPage> {
  const actor = validatedActor(actorValue);
  const target = await moduleRecordForRelation(db, actor, recordId, input.expectedInstallationId);
  const installation = await findInstallation(db, actor, { installationId: target.installation_id }, 'read');
  const manifest = await verifyManifest(installation.version);
  const collection = collectionFor(manifest, input.collection_key);
  const field = collection.fields.find((candidate) => candidate.key === input.field_key);
  if (field?.type !== 'relation' || field.target_collection !== target.collection_key) {
    throw new ModuleError('This field does not link to the requested record type', 'MODULE_VALIDATION_ERROR', 400);
  }
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const offset = decodeCursor(input.cursor);
  const dateField = input.date_field ? collection.fields.find((candidate) => candidate.key === input.date_field) : null;
  if (input.date_field && (!dateField || !['date', 'datetime'].includes(dateField.type))) {
    throw new ModuleError('History ordering requires a date or datetime field', 'MODULE_VALIDATION_ERROR', 400);
  }
  const ordering = dateField
    ? [sql`${typedModuleFieldExpression(dateField)} desc nulls last`, asc(moduleRecords.id)]
    : [asc(moduleRecords.search_title), asc(moduleRecords.id)];
  const rows = await db
    .select({ record: moduleRecords, version: moduleVersions })
    .from(moduleRecordRelations)
    .innerJoin(moduleRecords, and(
      eq(moduleRecords.id, moduleRecordRelations.source_record_id),
      eq(moduleRecords.org_id, moduleRecordRelations.org_id),
      eq(moduleRecords.installation_id, moduleRecordRelations.installation_id),
    ))
    .innerJoin(moduleVersions, and(
      eq(moduleVersions.id, moduleRecords.validated_version_id),
      eq(moduleVersions.org_id, moduleRecords.org_id),
      eq(moduleVersions.installation_id, moduleRecords.installation_id),
    ))
    .where(and(
      eq(moduleRecordRelations.org_id, actor.org_id),
      eq(moduleRecordRelations.installation_id, target.installation_id),
      eq(moduleRecordRelations.target_record_id, target.id),
      eq(moduleRecordRelations.field_key, field.key),
      eq(moduleRecordRelations.is_deleted, false),
      eq(moduleRecords.collection_key, collection.key),
      eq(moduleRecords.is_deleted, false),
    ))
    .orderBy(...ordering)
    .limit(limit + 1)
    .offset(offset);
  const selected = rows.slice(0, limit);
  await Promise.all([...new Map(selected.map((row) => [row.version.id, row.version])).values()].map(verifyManifest));
  const records = await resolveModuleRecordFields(db, actor, selected.map((row) => (
    toRecord(row.record, installation.installation, row.version)
  )), manifest);
  return { records, next_cursor: rows.length > limit ? encodeCursor(offset + limit) : null };
}

export type IncomingModuleLink = {
  id: string;
  title: string;
  app_name: string;
  record_type: string;
  field_label: string;
  href: string;
};

/**
 * What links to this record through a `resource_ref` field of another app the
 * actor may read. An app that is turned off, removed or closed to the actor is
 * left out in the query itself, so neither a page nor its cursor counts it.
 */
export async function listIncomingModuleLinks(
  actorValue: ModuleActor,
  recordId: string,
  input: { expectedInstallationId: string; limit?: number; cursor?: string },
): Promise<{ links: IncomingModuleLink[]; next_cursor: string | null }> {
  const actor = validatedActor(actorValue);
  const target = await moduleRecordForRelation(db, actor, recordId, input.expectedInstallationId);
  const { installation: targetInstallation } = await findInstallation(db, actor, { installationId: target.installation_id }, 'read');
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const page = (size: number, offset: number) => db
    .select({ id: resourceRelationEdges.id, fieldKey: resourceRelationSets.relation_key, record: moduleRecords, installation: moduleInstallations, version: moduleVersions })
    .from(resourceRelationEdges)
    .innerJoin(resourceRelationSets, and(
      eq(resourceRelationSets.id, resourceRelationEdges.relation_set_id),
      eq(resourceRelationSets.org_id, resourceRelationEdges.org_id),
      eq(resourceRelationSets.source_provider_kind, 'module'),
    ))
    .innerJoin(moduleRecords, and(
      eq(moduleRecords.id, resourceRelationSets.source_resource_id),
      eq(moduleRecords.org_id, resourceRelationSets.org_id),
      eq(moduleRecords.installation_id, resourceRelationSets.source_provider_instance_id),
      eq(moduleRecords.collection_key, resourceRelationSets.source_resource_type),
      ne(moduleRecords.installation_id, target.installation_id),
      eq(moduleRecords.is_deleted, false),
    ))
    .innerJoin(moduleInstallations, and(
      eq(moduleInstallations.id, moduleRecords.installation_id),
      eq(moduleInstallations.org_id, moduleRecords.org_id),
      eq(moduleInstallations.is_deleted, false),
      eq(moduleInstallations.is_enabled, true),
    ))
    .innerJoin(moduleVersions, installationJoinCondition())
    .where(and(
      eq(resourceRelationEdges.org_id, actor.org_id),
      eq(resourceRelationEdges.target_provider_kind, 'module'),
      eq(resourceRelationEdges.target_provider_instance_id, target.installation_id),
      eq(resourceRelationEdges.target_resource_type, target.collection_key),
      eq(resourceRelationEdges.target_resource_id, target.id),
      eq(resourceRelationEdges.is_deleted, false),
      ...(actor.kind === 'defty' || actor.kind === 'agent_employee' ? [inArray(moduleInstallations.agent_access, ['read', 'write'])] : []),
    ))
    .orderBy(asc(moduleInstallations.slug), asc(moduleRecords.search_title), asc(moduleRecords.id), asc(resourceRelationSets.relation_key), asc(resourceRelationEdges.id))
    .limit(size + 1)
    .offset(offset);

  // As in the search over all apps: one app whose stored file cannot be used is left out, and never fails the others.
  const manifests = new Map<string, DeftModuleManifestV1 | null>();
  const links: IncomingModuleLink[] = [];
  let offset = decodeCursor(input.cursor);
  let more = true;
  // A page of which nothing may be shown is passed over: an answer without links is also the last one.
  while (more && links.length === 0) {
    const rows = await page(limit, offset);
    for (const row of rows.slice(0, limit)) {
      assertInstallationAccess(actor, row.installation, 'read');
      if (!manifests.has(row.version.id)) {
        const manifest = await verifyManifest(row.version).catch(() => null);
        if (!manifest) reportUnreadableAppFile(row.installation.id);
        manifests.set(row.version.id, manifest);
      }
      const manifest = manifests.get(row.version.id);
      const collection = manifest?.collections.find((candidate) => candidate.key === row.record.collection_key);
      const field = (collection?.fields as ModuleField[] | undefined)?.find((candidate) => candidate.key === row.fieldKey);
      if (!manifest || !collection || field?.type !== 'resource_ref'
        || field.target.module_id !== targetInstallation.module_id || field.target.resource_type !== target.collection_key) continue;
      links.push({
        id: row.id,
        title: referenceFor(row.record, manifest).label,
        app_name: manifest.name,
        record_type: collection.singular_name ?? collection.name,
        field_label: field.label,
        href: `/modules/${encodeURIComponent(row.installation.slug)}/${encodeURIComponent(collection.key)}/${encodeURIComponent(row.record.id)}`,
      });
    }
    more = rows.length > limit;
    offset += limit;
  }
  return { links, next_cursor: more ? encodeCursor(offset) : null };
}

export async function replaceModuleRecordRelations(
  actorValue: ModuleActor,
  recordId: string,
  fieldKey: string,
  targetRecordIds: string[],
  options: {
    expectedInstallationId?: string;
    expectedRevision: number;
    expectedManifestDigest: string;
    idempotencyKey: string;
  },
): Promise<ModuleRelationGroup> {
  const actor = validatedActor(actorValue);
  if (actor.kind !== 'human') {
    throw new ModuleError(
      'Use module_record_update to replace relations from an agent runtime',
      'MODULE_ACCESS_DENIED',
      403,
    );
  }
  await updateModuleRecord(actor, {
    record_id: recordId,
    patch: {},
    unset_fields: [],
    relations: { [fieldKey]: targetRecordIds },
    expected_revision: options.expectedRevision,
    expected_manifest_digest: options.expectedManifestDigest,
    idempotency_key: options.idempotencyKey,
  }, {
    expectedInstallationId: options.expectedInstallationId,
  });
  const relations = await getModuleRecordRelations(actor, recordId, {
    expectedInstallationId: options.expectedInstallationId,
  });
  const group = relations.find((candidate) => candidate.field_key === fieldKey);
  if (!group) throw new ModuleError('Field is not a relation', 'MODULE_RELATION_NOT_FOUND', 404);
  return group;
}

export async function searchModuleRecords(
  actorValue: ModuleActor,
  input: ModuleRecordSearchRequest,
): Promise<{ items: ModuleSearchHit[]; next_cursor: string | null }> {
  const actor = validatedActor(actorValue);
  assertBaseReadAccess(actor);
  const offset = decodeCursor(input.cursor);
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const titleContains = literalModuleIlike(moduleRecords.search_title, input.query);
  const subtitleContains = literalModuleIlike(moduleRecords.search_subtitle, input.query);
  const tsQuery = sql`websearch_to_tsquery('simple'::regconfig, ${input.query})`;
  const rank = sql<number>`GREATEST(
    ts_rank_cd(${moduleRecords.search_vector}, ${tsQuery}),
    CASE WHEN ${titleContains} THEN 0.75 ELSE 0 END,
    CASE WHEN ${subtitleContains} THEN 0.55 ELSE 0 END
  )`;
  const conditions: SQL[] = [
    eq(moduleRecords.org_id, actor.org_id),
    eq(moduleRecords.is_deleted, false),
    eq(moduleInstallations.is_deleted, false),
    eq(moduleInstallations.is_enabled, true),
    or(
      sql`${moduleRecords.search_vector} @@ ${tsQuery}`,
      titleContains,
      subtitleContains,
    )!,
  ];
  if (input.module_id) conditions.push(eq(moduleInstallations.module_id, input.module_id));
  if (input.collection_key) conditions.push(eq(moduleRecords.collection_key, input.collection_key));
  if (actor.kind === 'defty' || actor.kind === 'agent_employee') {
    conditions.push(inArray(moduleInstallations.agent_access, ['read', 'write']));
  }

  const rows = await db
    .select({
      record: moduleRecords,
      installation: moduleInstallations,
      version: moduleVersions,
      score: rank,
    })
    .from(moduleRecords)
    .innerJoin(moduleInstallations, and(
      eq(moduleInstallations.org_id, moduleRecords.org_id),
      eq(moduleInstallations.id, moduleRecords.installation_id),
    ))
    .innerJoin(moduleVersions, installationJoinCondition())
    .where(and(...conditions))
    .orderBy(desc(rank), desc(moduleRecords.updated_at), desc(moduleRecords.id))
    .limit(limit + 1)
    .offset(offset);

  const hasMore = rows.length > limit;
  const selected = rows.slice(0, limit);
  // An app whose stored file cannot be used leaves its records out: they cannot be opened until the app is updated,
  // and one app's file never fails the search for the others.
  const manifests = new Map<string, DeftModuleManifestV1 | null>();
  for (const row of selected) {
    if (manifests.has(row.version.id)) continue;
    const manifest = await verifyManifest(row.version).catch(() => null);
    if (!manifest) reportUnreadableAppFile(row.installation.id);
    manifests.set(row.version.id, manifest);
  }

  const items: ModuleSearchHit[] = [];
  for (const row of selected) {
    const manifest = manifests.get(row.version.id);
    if (!manifest) continue;
    const collection = manifest.collections.find((candidate) => candidate.key === row.record.collection_key);
    if (!collection) continue;
    const snippet = row.record.search_text
      ? row.record.search_text.slice(0, 280)
      : row.record.search_subtitle;
    items.push({
      resource_id: formatModuleRecordResourceId(row.record.id),
      record_id: row.record.id,
      installation_id: row.installation.id,
      module_id: row.installation.module_id,
      module_slug: row.installation.slug,
      module_name: manifest.name,
      collection_key: collection.key,
      collection_name: collection.name,
      title: row.record.search_title || projectModuleRecordDisplayTitle(manifest, row.record.collection_key, row.record.data) || row.record.id,
      subtitle: row.record.search_subtitle,
      snippet: snippet || null,
      url: `/modules/${encodeURIComponent(row.installation.slug)}/${encodeURIComponent(collection.key)}/${encodeURIComponent(row.record.id)}`,
      score: Number(row.score),
      updated_at: toIso(row.record.updated_at),
    });
  }

  return {
    items,
    next_cursor: hasMore ? encodeCursor(offset + limit) : null,
  };
}


type ImportMatch = { id: string; label: string; revision: number; archived: boolean };
type ImportRow = { index: number; data: ModuleRecordData; state: 'new' | 'existing' | 'duplicate_in_file' | 'invalid'; issues: string[]; matches: ImportMatch[] };

function importCreateInput(input: ModuleImportPreviewRequest, index: number, batchKey: string): ModuleRecordCreateRequest {
  return { module_id: input.module_id, collection_key: input.collection_key, data: input.rows[index]!, relations: {},
    expected_manifest_digest: input.expected_manifest_digest,
    idempotency_key: `import-${createHash('sha256').update(batchKey).digest('hex')}-${index}` };
}
function importRowDigest(input: ModuleImportPreviewRequest, index: number): string {
  return moduleValueDigest({ import: input, row: index });
}

async function moduleImportPreviewWithExecutor(executor: ModuleDbExecutor, actor: ModuleActor,
  input: ModuleImportPreviewRequest, ignoredIds: ReadonlySet<string> = new Set(), lock = false) {
  if (actor.kind !== 'human') throw new ModuleError('Import requires a workspace member', 'MODULE_ACCESS_DENIED', 403);
  const installation = await findInstallation(executor, actor, { moduleId: input.module_id }, 'write', { lock });
  assertExpectedManifest(installation.version, input.expected_manifest_digest);
  const manifest = await verifyManifest(installation.version);
  const collection = collectionFor(manifest, input.collection_key);
  const matchField = collection.fields.find((field) => field.key === input.match_field);
  if (!matchField || !['text', 'email', 'phone'].includes(matchField.type)) {
    throw new ModuleError('Choose a text or email field for duplicate matching', 'MODULE_VALIDATION_ERROR', 400);
  }
  const rows: ImportRow[] = input.rows.map((raw, index) => {
    const result = validateModuleRecordData(manifest, collection.key, raw);
    const issues = result.success ? [] : result.issues.map((issue) => describeRecordIssue(
      collection.fields.find((field) => field.key === issue.field), issue, issue.field ? raw[issue.field] : undefined));
    for (const field of collection.fields) {
      if (raw[field.key] !== undefined && field.type === 'member') issues.push(`${field.label} can’t be imported. Set it on the record after the import.`);
    }
    const data = result.success ? result.data : raw;
    const key = data[input.match_field];
    // Not a second reason beside "is required".
    if ((typeof key !== 'string' || !key.trim()) && !(matchField.required && !key)) issues.push(`${matchField.label} needs a value in every row, because it is used to find duplicates.`);
    return { index, data, issues, state: issues.length ? 'invalid' : 'new', matches: [] };
  });
  const keys = [...new Set(rows.filter((row) => row.state !== 'invalid').map((row) => String(row.data[input.match_field]).trim().toLowerCase()))];
  const keyExpression = sql<string>`lower(btrim(${moduleRecords.data} ->> ${input.match_field}))`;
  const matches = keys.length ? await executor.select({ id: moduleRecords.id, label: moduleRecords.search_title,
    data: moduleRecords.data, revision: moduleRecords.revision, archived: moduleRecords.is_deleted, key: keyExpression }).from(moduleRecords).where(and(
      eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installation.installation.id),
      eq(moduleRecords.collection_key, collection.key), inArray(keyExpression, keys),
    )).orderBy(asc(moduleRecords.id)).limit(1001) : [];
  if (matches.length > 1000) throw new ModuleError('Too many matching records; choose a more specific match field or a smaller batch', 'MODULE_VALIDATION_ERROR', 400);
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.state === 'invalid') continue;
    const key = String(row.data[input.match_field]).trim().toLowerCase();
    row.matches = matches.filter((match) => match.key === key && !ignoredIds.has(match.id)).map(({ key: _key, label, data, ...match }) => ({
      ...match,
      label: label || projectModuleRecordDisplayTitle(manifest, collection.key, data) || match.id,
    }));
    row.state = row.matches.length ? 'existing' : seen.has(key) ? 'duplicate_in_file' : 'new';
    seen.add(key);
  }
  const preview = { rows, new_count: rows.filter((row) => row.state === 'new').length,
    skipped_count: rows.filter((row) => row.state === 'existing' || row.state === 'duplicate_in_file').length,
    invalid_count: rows.filter((row) => row.state === 'invalid').length };
  return { ...preview, preview_digest: moduleValueDigest({ installation_id: installation.installation.id, input, rows }) };
}

export async function previewModuleImport(actorValue: ModuleActor, inputValue: unknown) {
  const actor = validatedActor(actorValue);
  return moduleImportPreviewWithExecutor(db, actor, ModuleImportPreviewRequestSchema.parse(inputValue));
}

export async function commitModuleImport(actorValue: ModuleActor, inputValue: unknown) {
  const actor = validatedActor(actorValue);
  const request = ModuleImportCommitRequestSchema.parse(inputValue);
  const { expected_preview_digest, idempotency_key, ...input } = request;
  const committed = await db.transaction(async (tx) => {
    // Keep native mutation-key -> installation lock order, including concurrent retries.
    for (let index = 0; index < input.rows.length; index++) {
      await acquireMutationKeyLock(tx, actor, 'create', importCreateInput(input, index, idempotency_key).idempotency_key);
    }
    // Same serialization point as native create/update/archive; no import-only race window.
    await findInstallation(tx, actor, { moduleId: input.module_id }, 'write', { lock: true });
    const recovered = new Map<number, ModuleMutationResult>();
    for (let index = 0; index < input.rows.length; index++) {
      const createInput = importCreateInput(input, index, idempotency_key);
      const replay = await findMutationReplay(tx, actor, 'create', createInput.idempotency_key, importRowDigest(input, index));
      if (replay) recovered.set(index, replay);
    }
    const preview = await moduleImportPreviewWithExecutor(tx, actor, input, new Set([...recovered.values()].map((item) => item.record_id)));
    if (preview.preview_digest !== expected_preview_digest) throw new ModuleError('Import matches changed. Review a fresh preview before importing.', 'MODULE_REVISION_CONFLICT', 409);
    if (preview.invalid_count) throw new ModuleError('Repair invalid rows before importing', 'MODULE_VALIDATION_ERROR', 400);
    const results: Array<{ index: number; record_id: string; replayed: boolean }> = [];
    const records: ModuleRecord[] = [];
    for (const row of preview.rows) {
      if (row.state !== 'new') continue;
      const replay = recovered.get(row.index);
      if (replay) { results.push({ index: row.index, record_id: replay.record_id, replayed: true }); continue; }
      const outcome = await createModuleRecordWithExecutor(tx, actor, importCreateInput(input, row.index, idempotency_key), importRowDigest(input, row.index));
      results.push({ index: row.index, record_id: outcome.mutation.record_id, replayed: outcome.mutation.replayed });
      if (outcome.record) records.push(outcome.record);
    }
    return { results, records, skipped_count: preview.skipped_count };
  });
  for (const record of committed.records) emitRecordChange(actor.org_id, { change: 'created', installation_id: record.installation_id,
    module_id: record.module_id, record_id: record.id, collection_key: record.collection_key, revision: record.revision });
  return { results: committed.results, skipped_count: committed.skipped_count };
}


/**
 * The names of the people whom these stored values name in the record type's
 * person fields, somebody who has left included. Only for people of this
 * workspace, now or before: any other id gets no name.
 */
async function namedPeople(executor: DbExecutor, orgId: string, manifest: DeftModuleManifestV1, collectionKey: string, stored: unknown[]): Promise<Array<{ id: string; label: string }>> {
  const ids = [...new Set(stored.flatMap((data) => [...storedMemberIdsByField(manifest, collectionKey, data).values()].flatMap((named) => [...named])))];
  if (ids.length === 0) return [];
  const rows = await executor.select({ id: users.id, name: users.name }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), inArray(orgMembers.user_id, ids)));
  return rows.flatMap((row) => row.name.trim() ? [{ id: row.id, label: row.name.trim().slice(0, 500) }] : []);
}

export async function listArchivedModuleRecords(actorValue: ModuleActor, installationId: string, inputValue: unknown) {
  const actor = validatedActor(actorValue);
  if (actor.kind !== 'human') throw new ModuleError('Archive access requires a workspace member', 'MODULE_ACCESS_DENIED', 403);
  const input = ModuleArchiveListRequestSchema.parse(inputValue);
  const installation = await findInstallation(db, actor, { installationId }, 'write');
  const manifest = await verifyManifest(installation.version);
  collectionFor(manifest, input.collection_key);
  const rows = await db.select().from(moduleRecords).where(and(
    eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installationId),
    eq(moduleRecords.collection_key, input.collection_key), eq(moduleRecords.is_deleted, true),
    ...(input.search ? [ilike(moduleRecords.search_title, `%${escapeModuleLikeLiteral(input.search)}%`)] : []),
  )).orderBy(desc(moduleRecords.deleted_at), desc(moduleRecords.id)).offset(input.offset).limit(input.limit + 1);
  return { members: await namedPeople(db, actor.org_id, manifest, input.collection_key, rows.slice(0, input.limit).map((row) => row.data)),
    records: rows.slice(0, input.limit).map((row) => ({ id: row.id, collection_key: row.collection_key,
    label: row.search_title || projectModuleRecordDisplayTitle(manifest, row.collection_key, row.data) || row.id,
    subtitle: row.search_subtitle, data: row.data,
    revision: row.revision, archived_at: row.deleted_at?.toISOString() ?? null })),
    next_offset: rows.length > input.limit ? input.offset + input.limit : null };
}

export async function restoreModuleRecord(actorValue: ModuleActor, installationId: string, inputValue: unknown) {
  const actor = validatedActor(actorValue);
  if (actor.kind !== 'human') throw new ModuleError('Restore requires a workspace member', 'MODULE_ACCESS_DENIED', 403);
  const input = ModuleRecordRestoreRequestSchema.parse(inputValue);
  const identity = actorMetadata(actor);
  const inputDigest = moduleValueDigest({ operation: 'restore', installation_id: installationId, input });
  const outcome = await db.transaction(async (tx) => {
    await acquireMutationKeyLock(tx, actor, 'update', input.idempotency_key);
    const replay = await findMutationReplay(tx, actor, 'update', input.idempotency_key, inputDigest, installationId);
    if (replay) return { record: null, mutation: replay };
    const installation = await findInstallation(tx, actor, { installationId }, 'write', { lock: true });
    assertExpectedManifest(installation.version, input.expected_manifest_digest);
    const manifest = await verifyManifest(installation.version);
    const [current] = await tx.select().from(moduleRecords).where(and(eq(moduleRecords.org_id, actor.org_id),
      eq(moduleRecords.installation_id, installationId), eq(moduleRecords.id, input.record_id))).limit(1).for('update');
    if (!current) throw new ModuleError('Archived record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    if (current.revision !== input.expected_revision || !current.is_deleted) {
      throw new ModuleError('This archive entry changed. Refresh the archive before restoring.', 'MODULE_REVISION_CONFLICT', 409);
    }
    // Validate visibility under the current manifest without changing historical data/defaults.
    parseRecordData(manifest, current.collection_key, current.data);
    const [validated] = await tx.select().from(moduleVersions).where(and(eq(moduleVersions.org_id, actor.org_id),
      eq(moduleVersions.installation_id, installationId), eq(moduleVersions.id, current.validated_version_id))).limit(1);
    if (!validated) throw new Error('Archived record validated version is missing');
    await verifyManifest(validated);
    const [next] = await tx.update(moduleRecords).set({ is_deleted: false, deleted_at: null,
      deleted_by_actor_type: null, deleted_by_actor_id: null, updated_by_actor_type: identity.type,
      updated_by_actor_id: identity.id, revision: sql`${moduleRecords.revision} + 1`,
    }).where(and(eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installationId),
      eq(moduleRecords.id, current.id), eq(moduleRecords.revision, input.expected_revision), eq(moduleRecords.is_deleted, true))).returning();
    if (!next) throw new ModuleError('This archive entry changed. Refresh and try again.', 'MODULE_REVISION_CONFLICT', 409);
    const record = toRecord(next, installation.installation, validated);
    await insertAudit(tx, actor, { action: 'module_record.restore', entityType: 'module_record', entityId: record.resource_id,
      before: { archived: true, revision: current.revision }, after: { archived: false, revision: next.revision },
      metadata: { data_preserved: true, relations_preserved: true, active_manifest_digest: installation.version.manifest_digest } });
    await insertMutationReceipt(tx, actor, { operation: 'update', idempotencyKey: input.idempotency_key,
      inputDigest, record, changedFields: [] });
    return { record, mutation: toModuleMutationResult(record, { replayed: false, changedFields: [] }) };
  });
  if (outcome.record) emitRecordChange(actor.org_id, { change: 'updated', installation_id: installationId,
    module_id: outcome.record.module_id, record_id: outcome.record.id, collection_key: outcome.record.collection_key,
    revision: outcome.record.revision });
  return { ...outcome, replayed: outcome.mutation.replayed };
}


export async function listModuleDuplicateCandidates(actorValue: ModuleActor, installationId: string, inputValue: unknown) {
  const actor = validatedActor(actorValue);
  if (actor.kind !== 'human') throw new ModuleError('Duplicate review requires a workspace member', 'MODULE_ACCESS_DENIED', 403);
  const input = ModuleDuplicateListRequestSchema.parse(inputValue);
  const installation = await findInstallation(db, actor, { installationId }, 'write');
  const manifest = await verifyManifest(installation.version);
  const collection = collectionFor(manifest, input.collection_key);
  const field = collection.fields.find((item) => item.key === input.match_field);
  if (!field || !['text', 'email', 'phone'].includes(field.type)) {
    throw new ModuleError('Choose a text, email or phone field for duplicate review', 'MODULE_VALIDATION_ERROR', 400);
  }
  const key = sql<string>`lower(btrim(${moduleRecords.data} ->> ${field.key}))`;
  const conditions = [eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installationId),
    eq(moduleRecords.collection_key, collection.key), eq(moduleRecords.is_deleted, false),
    sql`jsonb_typeof(${moduleRecords.data} -> ${field.key}) = 'string'`, sql`${key} <> ''`,
    ...(input.search ? [ilike(key, `%${escapeModuleLikeLiteral(input.search)}%`)] : []),
    ...(input.match_value !== undefined ? [eq(key, input.match_value)] : []),
  ];
  // One snapshot keeps group counts and their record pages consistent during concurrent edits.
  return db.transaction(async (tx) => {
    const grouped = await tx.select({ value: key, count: sql<number>`count(*)::int` }).from(moduleRecords)
      .where(and(...conditions)).groupBy(sql`1`).having(sql`count(*) > 1`).orderBy(sql`1 asc`)
      .offset(input.match_value === undefined ? input.offset : 0).limit(input.limit + 1);
    const groups = [];
    for (const group of grouped.slice(0, input.limit)) {
      const recordOffset = input.match_value === undefined ? 0 : input.record_offset;
      const rows = await tx.select().from(moduleRecords).where(and(...conditions, eq(key, group.value)))
        .orderBy(asc(moduleRecords.id)).offset(recordOffset).limit(11);
      groups.push({ value: group.value, count: group.count,
        records: rows.slice(0, 10).map((row) => ({ id: row.id,
          label: row.search_title || projectModuleRecordDisplayTitle(manifest, row.collection_key, row.data) || row.id,
          subtitle: row.search_subtitle, revision: row.revision, data: row.data })),
        record_offset: recordOffset, next_record_offset: rows.length > 10 ? recordOffset + 10 : null });
    }
    const members = await namedPeople(tx, actor.org_id, manifest, collection.key, groups.flatMap((group) => group.records.map((row) => row.data)));
    return { groups, members, next_offset: grouped.length > input.limit ? input.offset + input.limit : null };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}


async function mergeTaskEdges(executor: DbExecutor, actor: ModuleActor, ids: string[]) {
  const refs = ids.map(formatModuleRecordResourceId);
  const edges = await executor.select().from(crossReferences).where(and(eq(crossReferences.org_id, actor.org_id),
    or(and(eq(crossReferences.source_type, 'module_record'), inArray(crossReferences.source_id, refs)),
      and(eq(crossReferences.target_type, 'module_record'), inArray(crossReferences.target_id, refs))))).orderBy(asc(crossReferences.id)).limit(201);
  if (edges.length > 200 || edges.some((edge) => edge.source_type !== 'module_record' || edge.target_type !== 'task')) {
    throw new ModuleError('These records have references that require separate review before merging', 'MODULE_VALIDATION_ERROR', 400);
  }
  const taskIds = [...new Set(edges.map((edge) => edge.target_id))].sort();
  if (taskIds.length > 100) throw new ModuleError('Merged record would exceed the task-link limit', 'MODULE_VALIDATION_ERROR', 400);
  return { edges, taskIds };
}

async function authorizeMergeTasks(executor: DbExecutor, actor: ModuleActor, taskIds: string[], lock: boolean) {
  for (const taskId of taskIds) {
    const query = executor.select({ id: tasks.id }).from(tasks).innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, actor.org_id)))
      .where(and(eq(tasks.id, taskId), eq(tasks.org_id, actor.org_id), eq(tasks.is_deleted, false), eq(projects.is_deleted, false), visibleTaskCondition(actor.actor_id))).limit(1);
    const rows = lock ? await query.for('update') : await query;
    if (!rows.length) throw new ModuleError('Merge unavailable: a linked task is inaccessible. Ask a teammate with access to review the records.', 'MODULE_ACCESS_DENIED', 403);
  }
}

async function moduleMergeSnapshot(executor: DbExecutor, actor: ModuleActor, installationId: string, input: ModuleMergePreviewRequest, lock = false, lockedTaskIds?: Set<string>) {
  if (actor.kind !== 'human') throw new ModuleError('Merge requires a workspace member', 'MODULE_ACCESS_DENIED', 403);
  const installation = await findInstallation(executor, actor, { installationId }, 'write', { lock });
  assertExpectedManifest(installation.version, input.expected_manifest_digest);
  const manifest = await verifyManifest(installation.version);
  const ids = [input.source_record_id, input.target_record_id];
  if (ids[0] === ids[1]) throw new ModuleError('Choose two different records', 'MODULE_VALIDATION_ERROR', 400);
  const query = executor.select().from(moduleRecords).where(and(eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installationId),
    inArray(moduleRecords.id, ids), eq(moduleRecords.is_deleted, false))).orderBy(asc(moduleRecords.id));
  const records = lock ? await query.for('update') : await query;
  const source = records.find((row) => row.id === input.source_record_id), target = records.find((row) => row.id === input.target_record_id);
  if (!source || !target) throw new ModuleError('Merge records not found', 'MODULE_RECORD_NOT_FOUND', 404);
  if (source.collection_key !== target.collection_key) throw new ModuleError('Records to merge must be of the same record type', 'MODULE_VALIDATION_ERROR', 400);
  const collection = collectionFor(manifest, source.collection_key);
  // Cross-provider relations have their own versioned authority; do not silently move or hide them.
  const externalTargets = await executor.select({ id: resourceRelationEdges.id }).from(resourceRelationEdges).where(and(
    eq(resourceRelationEdges.org_id, actor.org_id), eq(resourceRelationEdges.target_provider_kind, 'module'),
    eq(resourceRelationEdges.target_provider_instance_id, installationId), inArray(resourceRelationEdges.target_resource_id, ids), eq(resourceRelationEdges.is_deleted, false))).limit(1);
  const externalSources = await executor.select({ id: resourceRelationSets.id }).from(resourceRelationSets)
    .innerJoin(resourceRelationEdges, and(eq(resourceRelationEdges.org_id, actor.org_id), eq(resourceRelationEdges.relation_set_id, resourceRelationSets.id), eq(resourceRelationEdges.is_deleted, false)))
    .where(and(eq(resourceRelationSets.org_id, actor.org_id), eq(resourceRelationSets.source_provider_kind, 'module'),
      eq(resourceRelationSets.source_provider_instance_id, installationId), inArray(resourceRelationSets.source_resource_id, ids))).limit(1);
  if (externalTargets.length || externalSources.length) throw new ModuleError('Review and reassign connected resource references before merging these records', 'MODULE_VALIDATION_ERROR', 400);
  const edges = await executor.select().from(moduleRecordRelations).where(and(eq(moduleRecordRelations.org_id, actor.org_id),
    eq(moduleRecordRelations.installation_id, installationId), eq(moduleRecordRelations.is_deleted, false),
    or(inArray(moduleRecordRelations.source_record_id, ids), inArray(moduleRecordRelations.target_record_id, ids)))).orderBy(asc(moduleRecordRelations.id)).limit(501);
  if (edges.length > 500) throw new ModuleError('Too many linked records for one merge; resolve links in smaller groups first', 'MODULE_VALIDATION_ERROR', 400);
  const taskContext = await mergeTaskEdges(executor, actor, ids);
  if (lockedTaskIds && taskContext.taskIds.some((id) => !lockedTaskIds.has(id))) throw new ModuleError('Linked tasks changed. Review the merge again.', 'MODULE_REVISION_CONFLICT', 409);
  await authorizeMergeTasks(executor, actor, taskContext.taskIds, false);
  const plan = planModuleRecordMerge({ id: source.id, data: source.data as ModuleRecordData }, { id: target.id, data: target.data as ModuleRecordData }, collection.fields, edges, input);
  const data = parseRecordData(manifest, collection.key, plan.data);
  // A guest either record already names in a field stays there.
  const keptGuestIdsByField = storedMemberIdsByField(manifest, collection.key, source.data);
  for (const [fieldKey, memberIds] of storedMemberIdsByField(manifest, collection.key, target.data)) {
    keptGuestIdsByField.set(fieldKey, new Set([...keptGuestIdsByField.get(fieldKey) ?? [], ...memberIds]));
  }
  await assertMemberFieldsValid(executor, actor.org_id, manifest, collection.key, data, { keptGuestIdsByField });
  // Include archived endpoints so retained relationships remain recoverable, without making them live.
  const relatedIds = [...new Set(edges.flatMap((edge) => [edge.source_record_id, edge.target_record_id]))];
  const related = relatedIds.length ? await executor.select().from(moduleRecords).where(and(eq(moduleRecords.org_id, actor.org_id),
    eq(moduleRecords.installation_id, installationId), inArray(moduleRecords.id, relatedIds))).orderBy(asc(moduleRecords.id)) : [];
  const byId = new Map([...related, source, target].map((row) => [row.id, row]));
  for (const edge of edges) {
    const from = byId.get(edge.source_record_id), to = byId.get(edge.target_record_id);
    const field = from && collectionFor(manifest, from.collection_key).fields.find((item) => item.key === edge.field_key);
    if (!from || !to || field?.type !== 'relation' || field.target_collection !== to.collection_key) {
      throw new ModuleError('A kept link does not fit the current app file. Resolve it before merging.', 'MODULE_VALIDATION_ERROR', 400);
    }
  }
  const preview = {
    source: { ...referenceFor(source, manifest), data: source.data, revision: source.revision },
    target: { ...referenceFor(target, manifest), data: target.data, revision: target.revision },
    conflicts: plan.conflicts, ready: plan.ready, merged_data: data,
    members: await namedPeople(executor, actor.org_id, manifest, collection.key, [source.data, target.data]),
    related_records: related.map((record) => referenceFor(record, manifest)),
    relations: Object.entries(plan.relations).map(([field_key, targets]) => ({ field_key, records: targets.map((id) => ({ ...referenceFor(byId.get(id)!, manifest), archived: byId.get(id)!.is_deleted })) })),
    incoming_record_count: plan.affected_record_ids.filter((id) => id !== target.id).length, task_count: taskContext.taskIds.length,
    preview_digest: moduleValueDigest({ installationId, input, records, edges, related, task_edges: taskContext.edges, data, plan }),
  };
  return { installation, manifest, source, target, edges, taskContext, plan, data, preview };
}

export async function previewModuleMerge(actorValue: ModuleActor, installationId: string, inputValue: unknown) {
  const actor = validatedActor(actorValue), input = ModuleMergePreviewRequestSchema.parse(inputValue);
  return db.transaction(async (tx) => (await moduleMergeSnapshot(tx, actor, installationId, input)).preview,
    { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

export async function commitModuleMerge(actorValue: ModuleActor, installationId: string, inputValue: unknown) {
  const actor = validatedActor(actorValue);
  if (actor.kind !== 'human') throw new ModuleError('Merge requires a workspace member', 'MODULE_ACCESS_DENIED', 403);
  const { expected_preview_digest, idempotency_key, ...input } = ModuleMergeCommitRequestSchema.parse(inputValue);
  const digest = moduleValueDigest({ operation: 'merge', installationId, input, expected_preview_digest });
  const identity = actorMetadata(actor);
  const outcome = await db.transaction(async (tx) => {
    await acquireMutationKeyLock(tx, actor, 'update', idempotency_key);
    const replay = await findMutationReplay(tx, actor, 'update', idempotency_key, digest, installationId);
    if (replay) return { mutation: replay, changed: [] as RecordRow[] };
    // Reject unauthorized installation access before looking up any linked work; take locks later.
    await findInstallation(tx, actor, { installationId }, 'write');
    // Native task-link mutations lock task/project before installation. Never invert that order.
    const initialTasks = await mergeTaskEdges(tx, actor, [input.source_record_id, input.target_record_id]);
    await authorizeMergeTasks(tx, actor, initialTasks.taskIds, true);
    const snapshot = await moduleMergeSnapshot(tx, actor, installationId, input, true, new Set(initialTasks.taskIds));
    if (snapshot.preview.preview_digest !== expected_preview_digest) throw new ModuleError('Records or links changed. Review a fresh merge preview.', 'MODULE_REVISION_CONFLICT', 409);
    if (!snapshot.plan.ready) throw new ModuleError('Choose the retained value for every conflict before merging', 'MODULE_VALIDATION_ERROR', 400);
    const { source, target, plan, data, installation } = snapshot;
    const [history] = await tx.insert(moduleRecordMerges).values({ org_id: actor.org_id, installation_id: installationId,
      source_record_id: source.id, target_record_id: target.id, source_revision: source.revision, target_revision: target.revision,
      source_data: source.data as Record<string, unknown>, target_data: target.data as Record<string, unknown>,
      link_snapshot: { relations: snapshot.edges, task_edges: snapshot.taskContext.edges }, choices: input, created_by: actor.actor_id }).returning({ id: moduleRecordMerges.id });
    const now = new Date();
    if (plan.remove_edge_ids.length) await tx.update(moduleRecordRelations).set({ is_deleted: true, deleted_at: now,
      deleted_by_actor_type: identity.type, deleted_by_actor_id: identity.id, updated_by_actor_type: identity.type, updated_by_actor_id: identity.id })
      .where(and(eq(moduleRecordRelations.org_id, actor.org_id), eq(moduleRecordRelations.installation_id, installationId), inArray(moduleRecordRelations.id, plan.remove_edge_ids)));
    for (const edge of plan.add_edges) await tx.insert(moduleRecordRelations).values({ ...edge, org_id: actor.org_id, installation_id: installationId,
      created_by_actor_type: identity.type, created_by_actor_id: identity.id, updated_by_actor_type: identity.type, updated_by_actor_id: identity.id });
    for (const edge of plan.reposition_edges) await tx.update(moduleRecordRelations).set({ position: edge.position, updated_by_actor_type: identity.type, updated_by_actor_id: identity.id })
      .where(and(eq(moduleRecordRelations.org_id, actor.org_id), eq(moduleRecordRelations.installation_id, installationId), eq(moduleRecordRelations.id, edge.id)));
    for (const edge of snapshot.taskContext.edges.filter((edge) => edge.source_id === formatModuleRecordResourceId(source.id))) {
      await tx.insert(crossReferences).values({ org_id: actor.org_id, source_type: 'module_record', source_id: formatModuleRecordResourceId(target.id),
        target_type: 'task', target_id: edge.target_id, context: edge.context, created_by: actor.actor_id }).onConflictDoNothing();
    }
    const projection = projectModuleRecordSearch(snapshot.manifest, target.collection_key, data);
    const [survivor] = await tx.update(moduleRecords).set({ data, validated_version_id: installation.version.id,
      search_title: projection?.title ?? '', search_subtitle: projection?.subtitle ?? null, search_text: projection?.text ?? '',
      revision: sql`${moduleRecords.revision} + 1`, updated_by_actor_type: identity.type, updated_by_actor_id: identity.id })
      .where(and(eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installationId), eq(moduleRecords.id, target.id))).returning();
    const [absorbed] = await tx.update(moduleRecords).set({ is_deleted: true, deleted_at: now, deleted_by_actor_type: identity.type,
      deleted_by_actor_id: identity.id, revision: sql`${moduleRecords.revision} + 1`, updated_by_actor_type: identity.type, updated_by_actor_id: identity.id })
      .where(and(eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installationId), eq(moduleRecords.id, source.id))).returning();
    // Whoever was told about the absorbed record's date is not told again about the kept one.
    await carryReminderMarks(tx, { orgId: actor.org_id, installationId, from: source.id, to: target.id });
    const incomingIds = plan.affected_record_ids.filter((id) => id !== target.id && id !== source.id);
    const incoming = incomingIds.length ? await tx.update(moduleRecords).set({ revision: sql`${moduleRecords.revision} + 1`, updated_by_actor_type: identity.type, updated_by_actor_id: identity.id })
      .where(and(eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installationId), inArray(moduleRecords.id, incomingIds))).returning() : [];
    const record = toRecord(survivor!, installation.installation, installation.version);
    await insertAudit(tx, actor, { action: 'module_record.merge', entityType: 'module_record', entityId: record.resource_id,
      before: { revision: target.revision }, after: { revision: record.revision }, metadata: { merge_id: history!.id, source_record_id: source.id,
        changed_fields: Object.keys(data), incoming_record_count: incoming.length, task_count: snapshot.taskContext.taskIds.length } });
    await insertAudit(tx, actor, { action: 'module_record.archive', entityType: 'module_record', entityId: formatModuleRecordResourceId(source.id),
      before: { archived: false, revision: source.revision }, after: { archived: true, revision: absorbed!.revision }, metadata: { merge_id: history!.id, target_record_id: target.id } });
    await insertMutationReceipt(tx, actor, { operation: 'update', idempotencyKey: idempotency_key, inputDigest: digest, record, changedFields: Object.keys(data) });
    return { mutation: toModuleMutationResult(record, { replayed: false, changedFields: Object.keys(data) }), changed: [survivor!, absorbed!, ...incoming] };
  });
  for (const record of outcome.changed) emitRecordChange(actor.org_id, { change: record.is_deleted ? 'archived' : 'updated', installation_id: installationId,
    module_id: outcome.mutation.module_id, record_id: record.id, collection_key: record.collection_key, revision: record.revision });
  return { mutation: outcome.mutation, replayed: outcome.mutation.replayed };
}

export async function listModuleMergeHistory(actorValue: ModuleActor, installationId: string, recordId: string, inputValue: unknown = {}) {
  const input = ModuleMergeHistoryRequestSchema.parse(inputValue);
  const actor = validatedActor(actorValue);
  if (actor.kind !== 'human') throw new ModuleError('Merge history requires a workspace member', 'MODULE_ACCESS_DENIED', 403);
  const installation = await findInstallation(db, actor, { installationId }, 'write');
  const manifest = await verifyManifest(installation.version);
  const rows = await db.select({ id: moduleRecordMerges.id, source_record_id: moduleRecordMerges.source_record_id,
    target_record_id: moduleRecordMerges.target_record_id, source_data: moduleRecordMerges.source_data,
    target_data: moduleRecordMerges.target_data, created_at: moduleRecordMerges.created_at }).from(moduleRecordMerges).where(and(eq(moduleRecordMerges.org_id, actor.org_id),
      eq(moduleRecordMerges.installation_id, installationId), or(eq(moduleRecordMerges.source_record_id, recordId), eq(moduleRecordMerges.target_record_id, recordId))))
      .orderBy(desc(moduleRecordMerges.created_at), desc(moduleRecordMerges.id)).offset(input.offset).limit(26);
  // Task context and IDs deliberately stay out of this response; live task endpoints enforce current visibility.
  const shown = rows.slice(0, 25);
  // Both records of a merge are of the same record type.
  const [record] = shown.length === 0 ? [] : await db.select({ collection_key: moduleRecords.collection_key }).from(moduleRecords).where(and(
    eq(moduleRecords.org_id, actor.org_id), eq(moduleRecords.installation_id, installationId), eq(moduleRecords.id, recordId))).limit(1);
  const members = record ? await namedPeople(db, actor.org_id, manifest, record.collection_key, shown.flatMap((row) => [row.source_data, row.target_data])) : [];
  return { merges: shown, members, next_offset: rows.length > 25 ? input.offset + 25 : null };
}
