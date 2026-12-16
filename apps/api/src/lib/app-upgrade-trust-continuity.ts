import type { CoreDatabaseTransaction } from './database-transaction.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, sql, inArray } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { AppConnectionProfileSchema, AppConnectionSessionScopeSchema, appConsentDeadline,
  AppDataConsentSnapshotSchema } from '@deft/app-kit/core';
import { appInstallations, appVersions, appResourceBindings, appRuntimeBindings,
  appRuntimeRegistrations, appOwnerConnectionAdmissions, appConnectionSessions, orgMembers, users, auditLog } from '@deft/db/schema';
import { appResourceObservationConsents } from '../../../../packages/db/src/resource-observation-schema.js';
import { appDataConsents } from '../../../../packages/db/src/app-data-schema.js';
import { ResourceObservationSnapshotSchema } from '../../../../packages/app-kit/src/resource-observation.js';
import { db } from './db.js';
import { AppError } from './app-errors.js';
import { digestAppGrantValue } from './app-grant-service.js';
import { readInstallationUpgradeTrust, currentInstallationUpgradeTrustRows, decodeInstallationUpgradeTrust } from './app-upgrade-trust-policy.js';
import { diffUpgradeAuthority, type UpgradeAuthorityDiff } from './app-upgrade-manifest-diff.js';
import { createAppAuthorityContentCache } from './app-authority-content-cache.js';
import { AppConnectionSessionRecordSchema, type AppConnectionSessionRecord } from './app-connection-session-service.js';
import { getAppConnectionSessionRegistry } from './app-connection-session-registry.js';
import { currentConsentContinuationSourceLocators } from './app-connection-current-locators.js';
import { currentAppConnectionReadAuthority } from './app-connection-session-authority.js';
import { appConnectionUpgradeSourceIsAvailable } from './app-connection-upgrade-fence.js';
import type { WebAuthorityGuard } from './app-resource-sync-web-authority.js';
import { REATTACH_PHASE_MS } from './app-connection-reattachment-deadline.js';
import { assertCurrentUpgradeRowPins } from './app-upgrade-row-pins.js';

export type UpgradeTx = CoreDatabaseTransaction;
const denied = () => new AppError('Automatic upgrade continuity requires review', 'APP_REVIEW_REQUIRED', 409);
export const UPGRADE_PROOF_ACTION = 'app.upgrade_continuity.authorized';
export const UPGRADE_ALIAS_ACTION = 'app.upgrade_continuity.registration';
const id = z.string().uuid(), digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const pin = z.strictObject({ id, digest });
const continuityPriorVersion = alias(appVersions, 'continuity_prior_version');
const continuityTargetVersion = alias(appVersions, 'continuity_target_version');
const continuityOwnerMember = alias(orgMembers, 'continuity_owner_member');
const continuityOperatorMember = alias(orgMembers, 'continuity_operator_member');
const continuityOwnerUser = alias(users, 'continuity_owner_user');
const continuityOperatorUser = alias(users, 'continuity_operator_user');
const continuingManifestDiff = createAppAuthorityContentCache<UpgradeAuthorityDiff>();
const validatedContinuitySource = createAppAuthorityContentCache<AppConnectionSessionRecord>();
export const UpgradeContinuityProofSchema = z.strictObject({ schema_version: z.literal('deft.app_upgrade_continuity.v1'),
  request_id: id, org_id: id, installation_id: id, prior_version_id: id, version_id: id, grant_id: id,
  lifecycle_epoch: z.number().int().nonnegative(), grant_epoch: z.number().int().nonnegative(), trust_revision: z.number().int().nonnegative(),
  owner_id: id, operator_id: id, owner_role: z.enum(['owner','admin','member']), operator_role: z.enum(['owner','admin','member']),
  source_session_id: id, source_revision: z.number().int().nonnegative(), source_scope: AppConnectionSessionScopeSchema,
  source_profile: AppConnectionProfileSchema, connection_protocol: z.enum(['v1','v2','credential_form.v1']), transport_digest: digest, source_binding: pin, source_registration: pin,
  source_admission: pin, source_actions: z.array(pin).max(8), source_observations: z.array(pin).max(1), source_data: z.array(pin).max(32),
  web_session_id: id, issuance_expires_at: z.iso.datetime() });
export type UpgradeContinuityProof = z.infer<typeof UpgradeContinuityProofSchema>;
type ContinuityMember = { id: string | null; role: string | null; active: boolean | null; kind: string | null; agent: boolean | null };
/** Private current-query handoff only. Every row is decoded by its original
 * Drizzle table codec, including all Date fields used by complete rowDigest.
 * This is never serialized or retained as authority across invocations. */
declare const databaseContentFingerprint: unique symbol;
/** Constructed only by the registry's actual PostgreSQL SHA-256 projection. */
export type AppContinuityDatabaseContentFingerprint = string & { readonly [databaseContentFingerprint]: true };
export type ReadOnlyContinuityFacts = {
  installation: Pick<typeof appInstallations.$inferSelect, 'id' | 'org_id' | 'state' | 'active_version_id' | 'active_grant_snapshot_id' | 'lifecycle_epoch' | 'grant_epoch'> | null;
  prior: Pick<typeof appVersions.$inferSelect, 'id' | 'manifest'> | null;
  target: Pick<typeof appVersions.$inferSelect, 'id' | 'manifest'> | null;
  source: Pick<typeof appConnectionSessions.$inferSelect, 'org_id' | 'owner_user_id' | 'session_id' | 'record'> | null;
  binding: typeof appResourceBindings.$inferSelect | null;
  registration: typeof appRuntimeRegistrations.$inferSelect | null;
  admission: typeof appOwnerConnectionAdmissions.$inferSelect | null;
  trust: { after_state: unknown } | null;
  owner: ContinuityMember | null; operator: ContinuityMember | null;
};
export const rowDigest = (row: unknown) => digestAppGrantValue(JSON.parse(JSON.stringify(row)));
export type CapturedUpgradeApproval = { source: AppConnectionSessionRecord; web_session_id: string; binding: typeof appResourceBindings.$inferSelect;
  registration: typeof appRuntimeRegistrations.$inferSelect; admission: typeof appOwnerConnectionAdmissions.$inferSelect;
  actions: (typeof appRuntimeBindings.$inferSelect)[]; observations: (typeof appResourceObservationConsents.$inferSelect)[];
  data: (typeof appDataConsents.$inferSelect)[]; owner_role: 'owner'|'admin'|'member'; operator_role: 'owner'|'admin'|'member'; transport_digest: string; connection_protocol: 'v1'|'v2'|'credential_form.v1' };

/** Lock all nominated participants before the installation, matching revocation's
 * member -> installation order. Late new nominations are left for manual review. */
export async function upgradeContinuityParticipants(orgId: string, installationId: string, managerId: string) {
  const policy = await db.transaction(tx => readInstallationUpgradeTrust(tx, orgId, installationId));
  if (!policy.trusted) return null;
  const rows = await db.select({ owner: appResourceBindings.owner_user_id, operator: appRuntimeRegistrations.operator_user_id })
    .from(appResourceBindings).innerJoin(appRuntimeRegistrations, and(eq(appRuntimeRegistrations.org_id, appResourceBindings.org_id),
      eq(appRuntimeRegistrations.id, appResourceBindings.runtime_registration_id)))
    .where(and(eq(appResourceBindings.org_id, orgId), eq(appResourceBindings.app_installation_id, installationId),
      eq(appResourceBindings.state, 'active'), eq(appRuntimeRegistrations.state, 'active'))).limit(257);
  if (rows.length > 256) return null;
  return [...new Set([managerId, ...rows.flatMap(row => [row.owner, row.operator])])].sort();
}
export async function captureUpgradeApprovals(tx: UpgradeTx, orgId: string, installationId: string, priorVersion: string,
  participants: readonly string[], guard: WebAuthorityGuard): Promise<CapturedUpgradeApproval[]> {
  const resources = await tx.select().from(appResourceBindings).where(and(eq(appResourceBindings.org_id, orgId),
    eq(appResourceBindings.app_installation_id, installationId), eq(appResourceBindings.app_version_id, priorVersion),
    eq(appResourceBindings.state, 'active'))).orderBy(appResourceBindings.id).limit(257);
  if (resources.length > 256) throw denied();
  const output: CapturedUpgradeApproval[] = [];
  for (const binding of resources) {
    if (!participants.includes(binding.owner_user_id) || appConsentDeadline(binding.consent_expires_at, binding.consent_lifetime ?? undefined) <= Date.now()) continue;
    const sources = await currentConsentContinuationSourceLocators(tx,
      { org_id: orgId, user_id: binding.owner_user_id }, binding).limit(2);
    if (sources.length !== 1) continue;
    const stored = sources[0]!, source = AppConnectionSessionRecordSchema.parse(stored.record);
    if (source.scope.app_version_id !== priorVersion || !await appConnectionUpgradeSourceIsAvailable(tx, { org_id: orgId,
      owner_user_id: binding.owner_user_id, session_id: source.session_id })) continue;
    try {
      const current = await currentAppConnectionReadAuthority({ org_id: orgId, user_id: binding.owner_user_id, access_expires_at: Date.now() + 300000 },
        { installation_id: installationId, target_key: binding.target_key }, guard, undefined, tx, undefined, undefined, true);
      if (!isDeepStrictEqual(current.scope, source.scope) || !isDeepStrictEqual(current.profile, source.profile)
        || !isDeepStrictEqual((current.action_consents ?? []).map(a => a.action_key), (source.action_consents ?? []).map(a => a.action_key))) throw new AppError('Upgrade evidence changed','APP_STALE',409);
      const [registration] = await tx.select().from(appRuntimeRegistrations).where(and(eq(appRuntimeRegistrations.org_id, orgId),
        eq(appRuntimeRegistrations.id, binding.runtime_registration_id))).limit(1);
      if (!registration?.owner_connection_admission_id || !participants.includes(registration.operator_user_id)) continue;
      const [admission] = await tx.select().from(appOwnerConnectionAdmissions).where(and(eq(appOwnerConnectionAdmissions.org_id, orgId),
        eq(appOwnerConnectionAdmissions.id, registration.owner_connection_admission_id))).limit(1);
      if (!admission || !('connection_transport_digest' in admission.snapshot)) continue;
      const members = await tx.select({ id: orgMembers.user_id, role: orgMembers.role }).from(orgMembers).where(and(eq(orgMembers.org_id, orgId),
        inArray(orgMembers.user_id, [binding.owner_user_id, registration.operator_user_id]), eq(orgMembers.is_active, true)));
      const ownerRole = members.find(m => m.id === binding.owner_user_id)?.role, operatorRole = members.find(m => m.id === registration.operator_user_id)?.role;
      if (!ownerRole || !operatorRole || ownerRole === 'guest' || operatorRole === 'guest') continue;
      const actions = current.action_consents?.length ? await tx.select().from(appRuntimeBindings).where(and(eq(appRuntimeBindings.org_id, orgId),
        inArray(appRuntimeBindings.id, current.action_consents.map(a => a.action_binding_id)), eq(appRuntimeBindings.state, 'active'))) : [];
      const observations = await tx.select().from(appResourceObservationConsents).where(and(eq(appResourceObservationConsents.org_id, orgId),
        eq(appResourceObservationConsents.resource_binding_id, binding.id), eq(appResourceObservationConsents.state, 'active'))).limit(2);
      const liveObservations = observations.filter(row => { const snapshot = ResourceObservationSnapshotSchema.parse(row.snapshot);
        return isDeepStrictEqual(snapshot.scope, source.scope) && snapshot.connection.session_id === source.session_id
          && row.consent_digest === digestAppGrantValue(snapshot) && appConsentDeadline(row.expires_at, snapshot.consent_lifetime) > Date.now(); });
      if (liveObservations.length > 1) throw denied();
      const data = await tx.select().from(appDataConsents).where(and(eq(appDataConsents.org_id, orgId),
        eq(appDataConsents.connection_session_id, source.session_id), eq(appDataConsents.state, 'active'))).limit(33);
      if (data.length > 32) throw denied();
      const liveData = data.filter(row => { const snapshot = AppDataConsentSnapshotSchema.parse(row.snapshot);
        return isDeepStrictEqual(snapshot.scope, source.scope) && row.consent_digest === digestAppGrantValue(snapshot)
          && appConsentDeadline(row.expires_at, snapshot.consent_lifetime) > Date.now(); });
      output.push({ source, web_session_id: stored.web_session_id, binding, registration, admission, actions,
        observations: liveObservations, data: liveData, owner_role: ownerRole as CapturedUpgradeApproval['owner_role'],
        operator_role: operatorRole as CapturedUpgradeApproval['operator_role'], transport_digest: String(admission.snapshot.connection_transport_digest),
        connection_protocol: (await getAppConnectionSessionRegistry(tx)).protocol(source.scope, source.profile) });
    } catch (error) {
      if (error instanceof AppError && ((error.code === 'APP_ACCESS_DENIED' && error.status === 403)
        || (error.code === 'APP_REVIEW_REQUIRED' && error.status === 409))) continue;
      if (error instanceof z.ZodError || error instanceof SyntaxError) {
        const malformed = new AppError('Upgrade not nominated. Correct invalid authority evidence before retrying.',
          'APP_CONNECTION_PROFILE_UNAVAILABLE', 503, { retryable: false, outcome: 'not_nominated', reason: 'invalid_evidence' });
        throw Object.defineProperty(malformed, 'cause', { value: error });
      }
      if (error instanceof AppError && error.code === 'APP_RUNTIME_UNAVAILABLE' && error.status === 503) {
        const unavailable = new AppError('Upgrade not nominated. Retry the same review when the runtime is available.',
          'APP_RUNTIME_UNAVAILABLE', 503, { retryable: true, outcome: 'not_nominated', reason: 'runtime_unavailable' });
        throw Object.defineProperty(unavailable, 'cause', { value: error });
      }
      // The caller owns the upgrade transaction. Abort before it can publish
      // a partial approval list. No owner or installation identifiers escape.
      const outcome = new AppError('Upgrade not nominated. Retry the same review after registry verification is available.',
        'APP_CONNECTION_PROFILE_UNAVAILABLE', 503,
        { retryable: true, outcome: 'not_nominated', reason: 'registry_unavailable' });
      throw Object.defineProperty(outcome, 'cause', { value: error });
    }
  }
  return output;
}
export function continuityProof(captured: CapturedUpgradeApproval, installation: typeof appInstallations.$inferSelect, trustRevision: number) {
  const source = captured.source;
  return UpgradeContinuityProofSchema.parse({ schema_version: 'deft.app_upgrade_continuity.v1', request_id: randomUUID(),
    org_id: installation.org_id, installation_id: installation.id, prior_version_id: source.scope.app_version_id, version_id: installation.active_version_id,
    grant_id: installation.active_grant_snapshot_id, lifecycle_epoch: installation.lifecycle_epoch, grant_epoch: installation.grant_epoch, trust_revision: trustRevision,
    owner_id: source.scope.owner_user_id, operator_id: source.scope.operator_user_id, owner_role: captured.owner_role, operator_role: captured.operator_role,
    source_session_id: source.session_id, source_revision: source.revision, source_scope: source.scope, source_profile: source.profile, connection_protocol: captured.connection_protocol,
    transport_digest: captured.transport_digest, source_binding: { id: captured.binding.id, digest: rowDigest(captured.binding) },
    source_registration: { id: captured.registration.id, digest: rowDigest(captured.registration) }, source_admission: { id: captured.admission.id, digest: rowDigest(captured.admission) },
    source_actions: captured.actions.map(row => ({ id: row.id, digest: rowDigest(row) })),
    source_observations: captured.observations.map(row => ({ id: row.consent_id, digest: rowDigest(row) })),
    source_data: captured.data.map(row => ({ id: row.consent_id, digest: rowDigest(row) })), web_session_id: captured.web_session_id,
    issuance_expires_at: new Date(Math.min(Date.now() + 300000, appConsentDeadline(source.scope.consent_expires_at, source.scope.consent_lifetime))).toISOString() });
}
export async function readContinuityProof(tx: UpgradeTx, orgId: string, requestId: string) {
  const rows = await tx.select({ metadata: auditLog.metadata }).from(auditLog).where(and(eq(auditLog.org_id, orgId),
    eq(auditLog.action, UPGRADE_PROOF_ACTION), eq(auditLog.actor_type, 'system'), eq(auditLog.entity_type, 'app_connection_session'), eq(auditLog.entity_id, requestId))).limit(2);
  if (rows.length !== 1) throw denied();
  return UpgradeContinuityProofSchema.parse(rows[0]!.metadata);
}
/** Validate continuing source approvals, not a historical browser login. Every
 * row pin is reread, so revoke/expiry/role/config changes cannot be resurrected. */
export async function assertContinuityProof(tx: UpgradeTx, proof: UpgradeContinuityProof, current = true, issuance = true,
  readOnlyFacts?: { rows: ReadOnlyContinuityFacts;
    /** Internal registry handoff only: actual DB fingerprint of these exact
     * decoded facts, compared afresh by the registry on every invocation. */
    content_fingerprint?: AppContinuityDatabaseContentFingerprint; actions: readonly (typeof appRuntimeBindings.$inferSelect)[] }) {
  if (readOnlyFacts) {
    if (issuance || !current) throw denied();
    const { rows, actions } = readOnlyFacts;
    if (rows.installation?.id !== proof.installation_id || rows.installation.org_id !== proof.org_id
      || rows.source?.org_id !== proof.org_id || rows.source.owner_user_id !== proof.owner_id || rows.source.session_id !== proof.source_session_id
      || [rows.binding, rows.registration, rows.admission, ...actions].some(row => !row || row.org_id !== proof.org_id)) throw denied();
  }
  if (issuance && Date.parse(proof.issuance_expires_at) <= Date.now()) throw denied();
  if (issuance) {
    for (const userId of [...new Set([proof.owner_id, proof.operator_id])].sort())
      await tx.execute(sql`SELECT id FROM org_members WHERE org_id=${proof.org_id} AND user_id=${userId} FOR SHARE`);
    await tx.execute(sql`SELECT id FROM app_installations WHERE org_id=${proof.org_id} AND id=${proof.installation_id} FOR SHARE`);
  }
  // Unlocked current point reads share one statement, retaining every original
  // scoped predicate, current negative fact, and full row/Date decoding for
  // digest-bound evidence. The action pin set has its own bounded statement.
  // Issuance retains its existing reads/share-lock order. The registry may
  // supply decoded content only behind a fresh actual DB fingerprint; no
  // allowed result or transaction survives the invocation. Versions contribute
  // only IDs/manifests, never unread packages.
  const currentTrust = currentInstallationUpgradeTrustRows(tx, proof.org_id, proof.installation_id).as('continuity_current_trust');
  const [queriedRows] = issuance || readOnlyFacts ? [] : await tx.select({ installation: appInstallations,
    prior: { id: continuityPriorVersion.id, manifest: continuityPriorVersion.manifest },
    target: { id: continuityTargetVersion.id, manifest: continuityTargetVersion.manifest }, source: appConnectionSessions,
    binding: appResourceBindings, registration: appRuntimeRegistrations, admission: appOwnerConnectionAdmissions,
    trust: { after_state: currentTrust.after_state },
    owner: { id: continuityOwnerMember.user_id, role: continuityOwnerMember.role, active: continuityOwnerMember.is_active,
      kind: continuityOwnerUser.kind, agent: continuityOwnerUser.is_agent },
    operator: { id: continuityOperatorMember.user_id, role: continuityOperatorMember.role, active: continuityOperatorMember.is_active,
      kind: continuityOperatorUser.kind, agent: continuityOperatorUser.is_agent } })
    .from(appInstallations)
    .leftJoin(continuityPriorVersion, and(eq(continuityPriorVersion.org_id, proof.org_id),
      eq(continuityPriorVersion.installation_id, proof.installation_id), eq(continuityPriorVersion.id, proof.prior_version_id)))
    .leftJoin(continuityTargetVersion, and(eq(continuityTargetVersion.org_id, proof.org_id),
      eq(continuityTargetVersion.installation_id, proof.installation_id), eq(continuityTargetVersion.id, proof.version_id)))
    .leftJoin(appConnectionSessions, and(eq(appConnectionSessions.org_id, proof.org_id),
      eq(appConnectionSessions.owner_user_id, proof.owner_id), eq(appConnectionSessions.session_id, proof.source_session_id)))
    .leftJoin(appResourceBindings, and(eq(appResourceBindings.org_id, proof.org_id), eq(appResourceBindings.id, proof.source_binding.id)))
    .leftJoin(appRuntimeRegistrations, and(eq(appRuntimeRegistrations.org_id, proof.org_id), eq(appRuntimeRegistrations.id, proof.source_registration.id)))
    .leftJoin(appOwnerConnectionAdmissions, and(eq(appOwnerConnectionAdmissions.org_id, proof.org_id), eq(appOwnerConnectionAdmissions.id, proof.source_admission.id)))
    .leftJoin(currentTrust, sql`true`)
    .leftJoin(continuityOwnerMember, and(eq(continuityOwnerMember.org_id, proof.org_id), eq(continuityOwnerMember.user_id, proof.owner_id)))
    .leftJoin(continuityOwnerUser, eq(continuityOwnerUser.id, continuityOwnerMember.user_id))
    .leftJoin(continuityOperatorMember, and(eq(continuityOperatorMember.org_id, proof.org_id), eq(continuityOperatorMember.user_id, proof.operator_id)))
    .leftJoin(continuityOperatorUser, eq(continuityOperatorUser.id, continuityOperatorMember.user_id))
    .where(and(eq(appInstallations.org_id, proof.org_id), eq(appInstallations.id, proof.installation_id))).limit(1);
  const currentRows = readOnlyFacts?.rows ?? queriedRows;
  const installation = issuance ? (await tx.select().from(appInstallations).where(and(eq(appInstallations.org_id, proof.org_id),
    eq(appInstallations.id, proof.installation_id))).limit(1))[0] : currentRows?.installation;
  if (!installation || installation.state !== 'active' || (current && (installation.active_version_id !== proof.version_id
    || installation.active_grant_snapshot_id !== proof.grant_id || installation.lifecycle_epoch !== proof.lifecycle_epoch || installation.grant_epoch !== proof.grant_epoch))) throw denied();
  const trust = issuance ? await readInstallationUpgradeTrust(tx, proof.org_id, proof.installation_id)
    : decodeInstallationUpgradeTrust(currentRows?.trust);
  const versions = issuance ? await tx.select().from(appVersions).where(and(eq(appVersions.org_id, proof.org_id), eq(appVersions.installation_id, proof.installation_id),
    inArray(appVersions.id, [proof.prior_version_id, proof.version_id]))) : [currentRows?.prior, currentRows?.target].filter(row => row != null);
  const prior = versions.find(v => v.id === proof.prior_version_id), target = versions.find(v => v.id === proof.version_id);
  if (!prior || !target || !trust.trusted || trust.revision !== proof.trust_revision) throw denied();
  // Only the pure exact-manifest comparison is reusable. Trust, current version,
  // grant/epochs, source approvals, complete row pins and membership are always
  // reread below/above; the retained proof never becomes current authority.
  const manifestDiff = continuingManifestDiff({ org_id: proof.org_id, app_version_id: proof.version_id }, {
    prior_version_id: proof.prior_version_id, grant_id: proof.grant_id, lifecycle_epoch: installation.lifecycle_epoch,
    grant_epoch: installation.grant_epoch, trust_revision: trust.revision,
    ...(readOnlyFacts?.content_fingerprint ? { database_content_fingerprint: readOnlyFacts.content_fingerprint }
      : { prior: prior.manifest, target: target.manifest }),
  }, () => diffUpgradeAuthority(prior.manifest, target.manifest));
  if (manifestDiff.requires_review) throw denied();
  const sourceRow = issuance ? (await tx.select().from(appConnectionSessions).where(and(eq(appConnectionSessions.org_id, proof.org_id),
    eq(appConnectionSessions.owner_user_id, proof.owner_id), eq(appConnectionSessions.session_id, proof.source_session_id))).limit(1))[0] : currentRows?.source;
  const source = sourceRow && validatedContinuitySource({ org_id: proof.org_id, app_version_id: proof.version_id }, {
    prior_version_id: proof.prior_version_id, grant_id: proof.grant_id, lifecycle_epoch: installation.lifecycle_epoch,
    grant_epoch: installation.grant_epoch, trust_revision: trust.revision,
    ...(readOnlyFacts?.content_fingerprint ? { database_content_fingerprint: readOnlyFacts.content_fingerprint } : { source: sourceRow.record }),
  }, () => AppConnectionSessionRecordSchema.parse(sourceRow.record));
  if (!source || source.state !== 'connected' || source.revision !== proof.source_revision || !isDeepStrictEqual(source.scope, proof.source_scope)
    || !isDeepStrictEqual(source.profile, proof.source_profile) || appConsentDeadline(source.scope.consent_expires_at, source.scope.consent_lifetime) <= Date.now()) throw denied();
  const check = async (table: any, field: any, pins: readonly { id: string; digest: string }[], rows?: any[]) => {
    await assertCurrentUpgradeRowPins<any>({ pins, issuance, id: row => row[field.name], digest: rowDigest, denied,
      read: async (ids, share) => {
        if (rows !== undefined) return rows;
        const query = tx.select().from(table).where(and(eq(table.org_id, proof.org_id),
          ids.length === 1 ? eq(field, ids[0]!) : inArray(field, [...ids]))).limit(ids.length);
        return share ? query.for('share') : query;
      } });
  };
  await check(appResourceBindings, appResourceBindings.id, [proof.source_binding], issuance ? undefined : currentRows?.binding ? [currentRows.binding] : []);
  await check(appRuntimeRegistrations, appRuntimeRegistrations.id, [proof.source_registration], issuance ? undefined : currentRows?.registration ? [currentRows.registration] : []);
  await check(appOwnerConnectionAdmissions, appOwnerConnectionAdmissions.id, [proof.source_admission], issuance ? undefined : currentRows?.admission ? [currentRows.admission] : []);
  await check(appRuntimeBindings, appRuntimeBindings.id, proof.source_actions, readOnlyFacts ? [...readOnlyFacts.actions] : undefined);
  if (issuance) {
    await check(appResourceObservationConsents, appResourceObservationConsents.consent_id, proof.source_observations);
    await check(appDataConsents, appDataConsents.consent_id, proof.source_data);
  }
  const members = issuance ? await tx.select({ id: orgMembers.user_id, role: orgMembers.role, active: orgMembers.is_active, kind: users.kind, agent: users.is_agent })
    .from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id)).where(and(eq(orgMembers.org_id, proof.org_id), inArray(orgMembers.user_id, [proof.owner_id, proof.operator_id])))
    : [currentRows?.owner, currentRows?.operator].filter(member => member != null);
  if (![[proof.owner_id, proof.owner_role], [proof.operator_id, proof.operator_role]].every(([id, role]) => members.some(m => m.id === id
    && m.role === role && m.active && m.kind === 'human' && !m.agent))) throw denied();
  return { installation, source, prior, target };
}
export function continuityGuard(proof: UpgradeContinuityProof): WebAuthorityGuard {
  return Object.assign(async (tx: UpgradeTx) => { await assertContinuityProof(tx, proof); },
    { current_web_session_expires_at: () => new Date(proof.issuance_expires_at) });
}
export async function retainedContinuityGuard(orgId: string, sessionId: string, readOnlyStatus = false): Promise<WebAuthorityGuard | null> {
  return db.transaction(async tx => {
    const rows = await tx.select({ metadata: auditLog.metadata }).from(auditLog).where(and(eq(auditLog.org_id, orgId), eq(auditLog.action, UPGRADE_PROOF_ACTION),
      eq(auditLog.entity_id, sessionId), eq(auditLog.actor_type, 'system'))).limit(2);
    if (!rows.length) return null;
    if (rows.length !== 1) throw denied();
    const proof = UpgradeContinuityProofSchema.parse(rows[0]!.metadata);
    if (proof.request_id !== sessionId || proof.org_id !== orgId) throw denied();
    if (!readOnlyStatus) {
      await assertContinuityProof(tx, proof); return continuityGuard(proof);
    }
    // A lost acknowledgement remains queryable after issuance expires. This is
    // status authority only: the validated runtime operation cannot prepare or
    // activate custody, and current trust, source approvals and roles still win.
    await assertContinuityProof(tx, proof, true, false);
    const deadline = Math.min(Date.now() + REATTACH_PHASE_MS,
      appConsentDeadline(proof.source_scope.consent_expires_at, proof.source_scope.consent_lifetime));
    return Object.assign(async (currentTx: UpgradeTx) => {
      if (Date.now() >= deadline) throw denied();
      await assertContinuityProof(currentTx, proof, true, false);
      if (Date.now() >= deadline) throw denied();
    }, { current_web_session_expires_at: () => new Date(deadline) });
  });
}
