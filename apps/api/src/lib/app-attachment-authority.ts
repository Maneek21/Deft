import {toolCommand} from './app-integration-tool-authority.js';
import { and, eq, inArray, getTableColumns } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { AppDigestSchema, type DeftAppManifestV7 } from '@deft/app-kit/core';
import { parseAppAuthorityManifest } from './app-authority-manifest.js';
import { appInstallations, appVersions, appGrantSnapshots, users } from '@deft/db/schema';
import type { AppRunTransaction } from './app-run-repository.js';
import type { WebAuthorityGuard } from './app-resource-sync-web-authority.js';
import { AppError } from './app-errors.js';
import { isAppAttachmentBrokerEnabled, isAppV5RuntimeActionsEnabled } from './env.js';
import { buildRequestedAppGrantProjection, digestAppGrantValue } from './app-grant-service.js';
import { runtimeActionDescriptors } from './app-runtime-review.js';
import { createAppAuthorityContentCache } from './app-authority-content-cache.js';

const { package: _package, ...attachmentAuthorityVersionColumns } = getTableColumns(appVersions);
const attachmentEffectiveGrant = alias(appGrantSnapshots, 'attachment_effective_grant');
const attachmentRequestedGrant = alias(appGrantSnapshots, 'attachment_requested_grant');
const reconstructAttachmentAuthority = createAppAuthorityContentCache<{ manifest: DeftAppManifestV7; composition: boolean }>();

export const attachmentStale = () => new AppError('Attachment authority changed or is unavailable', 'APP_STALE', 409);
export function assertAttachmentBrokerEnabled(): void {
  if (!isAppAttachmentBrokerEnabled()) throw new AppError('Attachment broker unavailable', 'APP_FEATURE_DISABLED', 503);
}
export function assertAttachmentManifestAdmission(manifest: DeftAppManifestV7, composition = false): void {
  assertAttachmentBrokerEnabled();
  if (manifest.native_actions.length || manifest.public_actions.length
    || (!composition && (manifest.runtime_actions.length || manifest.experiences.length || manifest.private_capabilities.length || manifest.private_state?.length || manifest.record_stores?.length))) {
    throw new AppError('Protocol7 action and Experience planes are not yet supported', 'APP_PROTOCOL_UNSUPPORTED', 409);
  }
}
export function assertAttachmentCompositionActionsEnabled(manifest: DeftAppManifestV7): void {
  if (manifest.runtime_actions.length && !isAppV5RuntimeActionsEnabled()) {
    throw new AppError('Protocol7 Runtime actions unavailable', 'APP_FEATURE_DISABLED', 503);
  }
}
export const ATTACHMENT_APP_EFFECTIVE_CLASSIFICATION = Object.freeze({
  authority_state: 'effective', executable: false, provider_access: false,
  runtime_binding_review_required: true, resource_binding_consent_required: true,
  attachment_policy_review_required: true,
});
export function buildAttachmentAppReviewedAuthority(manifest: DeftAppManifestV7, pins: {
  lineage_key: string; package_digest: string; manifest_digest: string;
}, composition = false) {
  assertAttachmentManifestAdmission(manifest, composition);
  return { schema: composition ? 'deft.app_blob_grant.v2' as const : 'deft.app_blob_grant.v1' as const, ...pins,
    sync_descriptors: manifest.sync_descriptors.map(descriptor => ({ ...descriptor, descriptor_digest: digestAppGrantValue(descriptor) })),
    ...(manifest.private_state ? { private_state: manifest.private_state } : {}),
    ...(manifest.owner_connections ? { owner_connections: manifest.owner_connections } : {}),
    ...(manifest.record_stores ? { record_stores: manifest.record_stores } : {}),
    ...(manifest.integration_tools ? { integration_tools: manifest.integration_tools } : {}),
    modules: manifest.modules, runtime_actions: composition ? runtimeActionDescriptors(manifest) : [],
    native_actions: [], public_actions: [], experiences: composition ? manifest.experiences : [],
    host_policy: { encrypted_custody: true, current_parent_required: true, provider_url_fetch: false,
      irrecoverable_host_purge: true, owner_only: true, stage_ceiling_seconds: 3600 } };
}
export type AttachmentManagementOptions = Readonly<{ strict_tool_read?:boolean; strict_tool_read_started_at?:number; guard?: WebAuthorityGuard;
  clock?: () => Date; expires_at?: readonly Date[]; signal?: AbortSignal; composition?: boolean }>;

/** IDs come from the complete participant rows already locked/revalidated.
 * SID executes last; no new membership or user locks follow App/custody locks. */
export async function attachmentFinalAuthorityIsCurrent(tx: AppRunTransaction,
  participants: readonly string[], options: AttachmentManagementOptions = {}): Promise<boolean> {
  const started=options.strict_tool_read_started_at??Date.now();
  await options.guard?.(tx);
  const ids = [...new Set(participants)];
  const humans = await toolCommand(tx).select({ id: users.id, kind: users.kind, is_agent: users.is_agent }).from(users).where(inArray(users.id, ids));
  const now = (options.clock ?? (() => new Date()))();
  const webDeadline = options.guard?.current_web_session_expires_at();
  const changed=(deadline:Date)=>!Number.isFinite(deadline.getTime())||deadline.getTime()>started&&deadline<=now;
  if(options.strict_tool_read&&(!Number.isFinite(started)||!Number.isFinite(now.getTime())
    ||(webDeadline&&changed(webDeadline))||options.expires_at?.some(changed))){
    throw new AppError('Tool authority expired during review','APP_STALE',409);
  }
  return Number.isFinite(now.getTime()) && ids.every(id => humans.some(row => row.id === id && row.kind === 'human' && row.is_agent === false))
    && isAppAttachmentBrokerEnabled() && !options.signal?.aborted && (!webDeadline || webDeadline > now)
    && (options.expires_at ?? []).every(deadline => Number.isFinite(deadline.getTime()) && deadline > now);
}

/** App/version/requested/effective bytes remain independently reconstructable;
 * this reader never accepts a native6 or Runtime3–5 grant as attachment rights. */
export async function loadReviewedAttachmentApp(tx: Pick<AppRunTransaction, 'select'>, orgId: string, installationId: string) {
  assertAttachmentBrokerEnabled();
  const [installation] = await toolCommand(tx).select().from(appInstallations).where(and(eq(appInstallations.org_id, orgId),
    eq(appInstallations.id, installationId))).limit(1).for('share');
  if (!installation || installation.state !== 'active' || !installation.active_version_id
    || installation.active_grant_snapshot_kind !== 'effective' || !installation.active_grant_snapshot_id) throw attachmentStale();
  // Installation is locked first, as before; this second statement retains the
  // version lock and reads both exact immutable grant rows with typed decoding.
  const [rows] = await toolCommand(tx).select({ version: attachmentAuthorityVersionColumns,
    grant: attachmentEffectiveGrant, requested: attachmentRequestedGrant }).from(appVersions)
    .leftJoin(attachmentEffectiveGrant, and(eq(attachmentEffectiveGrant.org_id, orgId),
      eq(attachmentEffectiveGrant.id, installation.active_grant_snapshot_id),
      eq(attachmentEffectiveGrant.app_installation_id, installationId),
      eq(attachmentEffectiveGrant.app_version_id, appVersions.id), eq(attachmentEffectiveGrant.snapshot_kind, 'effective')))
    .leftJoin(attachmentRequestedGrant, and(eq(attachmentRequestedGrant.org_id, orgId),
      eq(attachmentRequestedGrant.id, appVersions.requested_grant_snapshot_id),
      eq(attachmentRequestedGrant.app_installation_id, installationId),
      eq(attachmentRequestedGrant.app_version_id, appVersions.id), eq(attachmentRequestedGrant.snapshot_kind, 'requested')))
    .where(and(eq(appVersions.org_id, orgId),
    eq(appVersions.id, installation.active_version_id), eq(appVersions.installation_id, installationId),
    eq(appVersions.protocol_version, '7'), eq(appVersions.state, 'active'))).limit(1).for('share', { of: appVersions });
  const { version, grant, requested } = rows ?? {};
  if (!version || !grant || !requested) throw attachmentStale();
  // Every row above is fresh. Cache only pure reconstruction of exactly these
  // consumed JSON facts, with org/version and current epochs in the key. SQL
  // timestamps are not reconstruction inputs; private JSON is never coerced.
  const { manifest, composition } = reconstructAttachmentAuthority({ org_id: orgId, app_version_id: version.id }, {
    installation: { id: installation.id, app_id: installation.app_id, lineage_key: installation.lineage_key,
      active_version_id: installation.active_version_id, active_grant_snapshot_id: installation.active_grant_snapshot_id,
      active_grant_snapshot_kind: installation.active_grant_snapshot_kind,
      lifecycle_epoch: installation.lifecycle_epoch ?? null, grant_epoch: installation.grant_epoch ?? null },
    version: { id: version.id, org_id: version.org_id, installation_id: version.installation_id,
      version: version.version, state: version.state, protocol_version: version.protocol_version,
      manifest: version.manifest, manifest_digest: version.manifest_digest, package_digest: version.package_digest,
      requested_grant_snapshot_id: version.requested_grant_snapshot_id },
    grant: { id: grant.id, org_id: grant.org_id, app_installation_id: grant.app_installation_id,
      app_version_id: grant.app_version_id, snapshot_kind: grant.snapshot_kind, app_id: grant.app_id,
      app_version: grant.app_version, manifest_digest: grant.manifest_digest, package_digest: grant.package_digest,
      requested_snapshot_id: grant.requested_snapshot_id, snapshot_digest: grant.snapshot_digest,
      canonical_snapshot: grant.canonical_snapshot, classification: grant.classification, resource_rights: grant.resource_rights },
    requested: { id: requested.id, org_id: requested.org_id, app_installation_id: requested.app_installation_id,
      app_version_id: requested.app_version_id, snapshot_kind: requested.snapshot_kind,
      snapshot_digest: requested.snapshot_digest, canonical_snapshot: requested.canonical_snapshot },
  }, () => {
    const manifest = parseAppAuthorityManifest(version.manifest, { org_id: orgId, app_version_id: version.id });
    if (grant.requested_snapshot_id !== requested.id || manifest.id !== installation.app_id
      || manifest.version !== version.version || digestAppGrantValue(manifest) !== version.manifest_digest
      || grant.manifest_digest !== version.manifest_digest || grant.package_digest !== version.package_digest
      || grant.app_id !== installation.app_id || grant.app_version !== version.version) throw attachmentStale();
    const composition = grant.canonical_snapshot.schema === 'deft.app_blob_grant.v2';
    if (!composition && grant.canonical_snapshot.schema !== 'deft.app_blob_grant.v1') throw attachmentStale();
    assertAttachmentManifestAdmission(manifest, composition);
    const projection = buildRequestedAppGrantProjection({ organization_id: orgId, app_installation_id: installationId,
      app_version_id: version.id, manifest, manifest_digest: version.manifest_digest, package_digest: version.package_digest });
    const digest = AppDigestSchema.safeParse(grant.canonical_snapshot.review_digest);
    if (!digest.success || requested.snapshot_digest !== projection.snapshot_digest
      || digestAppGrantValue(requested.canonical_snapshot) !== projection.snapshot_digest
      || grant.resource_rights.length || digestAppGrantValue(grant.classification) !== digestAppGrantValue(ATTACHMENT_APP_EFFECTIVE_CLASSIFICATION)) throw attachmentStale();
    const authority = buildAttachmentAppReviewedAuthority(manifest, { lineage_key: installation.lineage_key,
      package_digest: version.package_digest, manifest_digest: version.manifest_digest }, composition);
    const canonical = { ...authority, organization_id: orgId, app_installation_id: installationId,
      app_version_id: version.id, requested_snapshot_id: requested.id, requested_snapshot_digest: requested.snapshot_digest,
      classification: ATTACHMENT_APP_EFFECTIVE_CLASSIFICATION, review_digest: digest.data };
    if (digestAppGrantValue(canonical) !== grant.snapshot_digest || digestAppGrantValue(grant.canonical_snapshot) !== grant.snapshot_digest) throw attachmentStale();
    return { manifest, composition };
  });
  // Feature/admission state is never cached with immutable reconstruction.
  assertAttachmentManifestAdmission(manifest, composition);
  return { installation, version, grant, requested, manifest, composition };
}
