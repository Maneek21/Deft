// Deleting an app and bringing it back. A deleted app keeps its row and its records until they are erased; until then
// `is_deleted` hides it everywhere. Nothing here reads the stored app file beyond its name, so an app whose file
// cannot be read can be deleted and brought back, too.
import { and, desc, eq, sql } from 'drizzle-orm';
import { appCanonicalClaims, appModuleBindings, appPublicEndpoints, auditLog, moduleInstallations, moduleVersions, orgMembers, users } from '@deft/db/schema';
import type { ModuleActor } from '@deft/shared/modules';
import { restartReminders } from './app-date-reminder-marks.js';
import { APP_REMINDER_ACTION } from './app-reminder-action.js';
import { db } from './db.js';
import { ModuleError } from './module-errors.js';
import {
  acquireModuleInstallLocks, announceExpiredModuleActions, assertCurrentModuleManagerWithExecutor, emitModuleChange,
  expirePendingModuleActions, invalidateModuleCatalogCaches, storedModuleName, untitledRecordName, type ModuleDbExecutor,
} from './module-service.js';

/** How long a deleted app can be brought back at least; then the daily clean-up erases it (lib/deleted-app-erase.ts). */
export const KEPT_HOURS = 720;

type Installation = typeof moduleInstallations.$inferSelect;
type Blocked = { code: 'MODULE_OWNED_BY_PACKAGE' | 'MODULE_HAS_PUBLIC_FORM'; message: string };
export type DeletedApp = { id: string; name: string; slug: string; deleted_at: string; deleted_by: { id: string; name: string } | null; erase_on: string };
export type AppDeletionCounts = { records: number; archived_records: number; linked_tasks: number; links_from_other_apps: number; reminders: number; waiting_requests: number };

const notFound = () => new ModuleError('App not found', 'MODULE_NOT_FOUND', 404);
const activeVersion = and(eq(moduleVersions.org_id, moduleInstallations.org_id), eq(moduleVersions.installation_id, moduleInstallations.id), eq(moduleVersions.is_active, true));
const oneOf = (actor: ModuleActor, id: string) => and(eq(moduleInstallations.org_id, actor.org_id), eq(moduleInstallations.id, id));

/** Holds the app as an install and an update do: the person's membership, the id and the slug, then the row. */
async function lockInstallation(tx: ModuleDbExecutor, actor: ModuleActor, id: string, isDeleted: boolean): Promise<Installation> {
  await assertCurrentModuleManagerWithExecutor(tx, actor);
  // An app never changes its id or slug, so they are read before the lock on them.
  const [known] = await tx.select({ module_id: moduleInstallations.module_id, slug: moduleInstallations.slug })
    .from(moduleInstallations).where(oneOf(actor, id)).limit(1);
  if (!known) throw notFound();
  await acquireModuleInstallLocks(tx, actor.org_id, known.module_id, known.slug);
  const [installation] = await tx.select().from(moduleInstallations)
    .where(and(oneOf(actor, id), eq(moduleInstallations.is_deleted, isDeleted))).limit(1).for('update');
  if (!installation) throw notFound();
  return installation;
}

async function activeVersionOf(executor: ModuleDbExecutor, installation: Installation): Promise<{ id: string | null; name: string }> {
  const [version] = await executor.select({ id: moduleVersions.id, manifest: moduleVersions.manifest }).from(moduleVersions).where(and(
    eq(moduleVersions.org_id, installation.org_id), eq(moduleVersions.installation_id, installation.id), eq(moduleVersions.is_active, true))).limit(1);
  return { id: version?.id ?? null, name: storedModuleName(version?.manifest, installation.slug) };
}

/** Why an app cannot be deleted, or null. */
async function whyBlocked(executor: ModuleDbExecutor, { org_id, id }: Installation): Promise<Blocked | null> {
  const [binding] = await executor.select({ id: appModuleBindings.id }).from(appModuleBindings)
    .where(and(eq(appModuleBindings.org_id, org_id), eq(appModuleBindings.module_installation_id, id))).limit(1);
  if (binding) return { code: 'MODULE_OWNED_BY_PACKAGE', message: 'This app belongs to an App package, so it can’t be deleted on its own. You can turn off the package in Settings > Apps.' };
  const [endpoint] = await executor.select({ id: appPublicEndpoints.id }).from(appPublicEndpoints)
    .where(and(eq(appPublicEndpoints.org_id, org_id), eq(appPublicEndpoints.module_installation_id, id))).limit(1);
  const [claim] = endpoint ? [endpoint] : await executor.select({ id: appCanonicalClaims.id }).from(appCanonicalClaims)
    .where(and(eq(appCanonicalClaims.org_id, org_id), eq(appCanonicalClaims.provider_instance_id, id))).limit(1);
  if (claim) return { code: 'MODULE_HAS_PUBLIC_FORM', message: 'This app has a public form or answers that came in through one, so it can’t be deleted. You can turn it off instead.' };
  return null;
}

/** What goes with the app: numbers only. */
async function countsOf(executor: ModuleDbExecutor, { org_id, id, module_id }: Installation): Promise<AppDeletionCounts> {
  const { rows } = await executor.execute(sql`WITH own AS (SELECT id, is_deleted FROM module_records WHERE org_id = ${org_id} AND installation_id = ${id})
    SELECT
      (SELECT count(*) FROM own WHERE NOT is_deleted)::int AS records,
      (SELECT count(*) FROM own WHERE is_deleted)::int AS archived_records,
      (SELECT count(DISTINCT task.id) FROM own JOIN cross_references edge ON edge.org_id = ${org_id} AND edge.source_type = 'module_record'
        AND edge.source_id = 'module_record:' || own.id AND edge.target_type = 'task'
        JOIN tasks task ON task.id = edge.target_id AND task.org_id = ${org_id} AND NOT task.is_deleted)::int AS linked_tasks,
      (SELECT count(*) FROM resource_relation_edges edge
        JOIN resource_relation_sets link ON link.id = edge.relation_set_id AND link.org_id = edge.org_id
        JOIN module_installations other ON other.id = link.source_provider_instance_id AND other.org_id = link.org_id AND NOT other.is_deleted
        JOIN module_records source ON source.id = link.source_resource_id AND source.org_id = link.org_id AND source.installation_id = other.id AND NOT source.is_deleted
        WHERE edge.org_id = ${org_id} AND edge.target_provider_kind = 'module' AND edge.target_provider_instance_id = ${id} AND NOT edge.is_deleted
          AND link.source_provider_kind = 'module' AND link.source_provider_instance_id <> ${id})::int AS links_from_other_apps,
      (SELECT count(*) FROM app_date_reminders WHERE org_id = ${org_id} AND installation_id = ${id})::int AS reminders,
      -- The cards that expirePendingModuleActions closes for a deleted app.
      (SELECT count(*) FROM agent_actions waiting WHERE waiting.org_id = ${org_id} AND waiting.approval_status = 'pending' AND CASE
        WHEN waiting.action IN ('module_record_create', 'module_record_bulk_create', ${APP_REMINDER_ACTION}) THEN waiting.params ->> 'module_id' = ${module_id}
        WHEN waiting.action IN ('module_record_update', 'module_record_archive') THEN waiting.params ->> 'record_id' IN (SELECT id FROM own)
        WHEN waiting.action IN ('module_record_task_link', 'module_record_task_unlink') THEN waiting.params ->> 'resource_id' IN (SELECT 'module_record:' || id FROM own)
        ELSE false END)::int AS waiting_requests`);
  return rows[0] as AppDeletionCounts;
}

/** A task that waits for approval with a link to a record of the app can still be made. Its card no longer names the record. */
async function unnameLinkedRecords(tx: ModuleDbExecutor, { org_id, id }: Installation): Promise<void> {
  const { rows } = await tx.execute<{ id: string; record_id: string }>(sql`SELECT waiting.id, record.id AS record_id FROM agent_actions waiting
    JOIN module_records record ON record.org_id = ${org_id} AND record.installation_id = ${id} AND record.id = substr(waiting.params ->> 'link_record', length('module_record:') + 1)
    WHERE waiting.org_id = ${org_id} AND waiting.approval_status = 'pending' AND waiting.action = 'create_task'
      AND starts_with(waiting.params ->> 'link_record', 'module_record:') AND waiting.params ? 'link_record_title' FOR UPDATE OF waiting`);
  for (const waiting of rows) {
    await tx.execute(sql`UPDATE agent_actions SET params = jsonb_set(params, '{link_record_title}', to_jsonb(${untitledRecordName(waiting.record_id)}::text))
      WHERE org_id = ${org_id} AND id = ${waiting.id}`);
  }
}

async function insertAppAudit(tx: ModuleDbExecutor, actor: ModuleActor, action: 'app.delete' | 'app.restore', id: string, after: Record<string, unknown>): Promise<void> {
  // GET /api/audit shows entries of this type to owners and admins in the general list, and not those of a
  // `module_installation`, which it shows only for an app that is still there.
  await tx.insert(auditLog).values({ org_id: actor.org_id, actor_type: actor.kind, actor_id: actor.actor_id, action,
    entity_type: 'app_installation', entity_id: id, before_state: null, after_state: after, metadata: { source: actor.source } });
}

/** The apps that can be brought back, newest first, or the one with this id. */
async function deletedApps(executor: ModuleDbExecutor, orgId: string, id?: string): Promise<DeletedApp[]> {
  const rows = await executor.select({ installation: moduleInstallations, manifest: moduleVersions.manifest, user_id: users.id, user_name: users.name })
    .from(moduleInstallations)
    .leftJoin(moduleVersions, activeVersion)
    .leftJoin(orgMembers, and(eq(moduleInstallations.deleted_by_actor_type, 'human'), eq(orgMembers.org_id, moduleInstallations.org_id),
      eq(orgMembers.user_id, moduleInstallations.deleted_by_actor_id)))
    .leftJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(moduleInstallations.org_id, orgId), eq(moduleInstallations.is_deleted, true), id === undefined ? undefined : eq(moduleInstallations.id, id)))
    .orderBy(desc(moduleInstallations.deleted_at), desc(moduleInstallations.id));
  return rows.map(({ installation, manifest, user_id, user_name }) => ({
    id: installation.id,
    name: storedModuleName(manifest, installation.slug),
    slug: installation.slug,
    deleted_at: installation.deleted_at!.toISOString(),
    deleted_by: user_id === null ? null : { id: user_id, name: user_name ?? '' },
    erase_on: new Date(installation.deleted_at!.getTime() + KEPT_HOURS * 3_600_000).toISOString(),
  }));
}

export async function listDeletedApps(actor: ModuleActor): Promise<DeletedApp[]> {
  await assertCurrentModuleManagerWithExecutor(db, actor, 'share');
  return deletedApps(db, actor.org_id);
}

/** What the question before a deletion says. */
export async function getAppDeletion(actor: ModuleActor, id: string) {
  await assertCurrentModuleManagerWithExecutor(db, actor, 'share');
  const [installation] = await db.select().from(moduleInstallations).where(and(oneOf(actor, id), eq(moduleInstallations.is_deleted, false))).limit(1);
  if (!installation) throw notFound();
  const [version, counts, blocked] = await Promise.all([activeVersionOf(db, installation), countsOf(db, installation), whyBlocked(db, installation)]);
  return { app: { id, name: version.name, slug: installation.slug, active_version_id: version.id, enabled: installation.is_enabled }, counts, blocked };
}

export async function deleteApp(actor: ModuleActor, id: string, input: { typed_name: string; active_version_id: string | null }): Promise<DeletedApp> {
  const { deleted, expiredActions } = await db.transaction(async (tx) => {
    const current = await lockInstallation(tx, actor, id, false);
    const version = await activeVersionOf(tx, current);
    if (version.id !== input.active_version_id) throw new ModuleError('The app was changed meanwhile. Look at it again before you delete it.', 'MODULE_CHANGED', 409);
    if (input.typed_name.trim().normalize('NFC') !== version.name.normalize('NFC')) throw new ModuleError('The name you typed is not the name of the app.', 'MODULE_DELETE_NAME_MISMATCH', 400);
    const blocked = await whyBlocked(tx, current);
    if (blocked) throw new ModuleError(blocked.message, blocked.code, 409);
    const counts = await countsOf(tx, current);
    // One instant for both: an app was on when it was deleted exactly if they are the same.
    const instant = sql`${(await tx.execute(sql`SELECT (clock_timestamp() AT TIME ZONE 'UTC')::text AS instant`)).rows[0]!.instant}::timestamp`;
    const [installation] = await tx.update(moduleInstallations).set({
      is_deleted: true, deleted_at: instant, deleted_by_actor_type: actor.kind, deleted_by_actor_id: actor.actor_id,
      is_enabled: false, disabled_at: sql`COALESCE(${moduleInstallations.disabled_at}, ${instant})`, agent_access: 'none',
      updated_by_actor_type: actor.kind, updated_by_actor_id: actor.actor_id,
    }).where(oneOf(actor, id)).returning();
    if (!installation) throw new Error('App deletion returned no row');
    const expired = await expirePendingModuleActions(tx, actor.org_id, installation, 'app_deleted');
    await unnameLinkedRecords(tx, installation);
    await insertAppAudit(tx, actor, 'app.delete', id, { name: version.name, slug: current.slug, ...counts });
    return { deleted: (await deletedApps(tx, actor.org_id, id))[0]!, expiredActions: expired };
  });
  // Without a slug, so that every open list looks again.
  emitModuleChange(actor.org_id, { change: 'deleted', installation_id: id });
  await invalidateModuleCatalogCaches(actor.org_id);
  await announceExpiredModuleActions(actor, expiredActions);
  return deleted;
}

/** Works as long as the row is there. An app that was off before it was deleted stays off. */
export async function restoreApp(actor: ModuleActor, id: string): Promise<{ id: string; slug: string; enabled: boolean }> {
  const restored = await db.transaction(async (tx) => {
    const current = await lockInstallation(tx, actor, id, true);
    // Compared in the database, which keeps more digits of a time than a Date does.
    const [{ was_on } = { was_on: false }] = await tx.select({ was_on: sql<boolean>`${moduleInstallations.disabled_at} = ${moduleInstallations.deleted_at}` })
      .from(moduleInstallations).where(oneOf(actor, id));
    // Before it is turned on: it does nothing for an app that is on.
    if (was_on) await restartReminders(tx, actor.org_id, id);
    const [installation] = await tx.update(moduleInstallations).set({
      is_deleted: false, deleted_at: null, deleted_by_actor_type: null, deleted_by_actor_id: null,
      ...(was_on ? { is_enabled: true, disabled_at: null } : {}),
      updated_by_actor_type: actor.kind, updated_by_actor_id: actor.actor_id,
    }).where(oneOf(actor, id)).returning();
    if (!installation) throw new Error('App restore returned no row');
    const { name } = await activeVersionOf(tx, current);
    const { waiting_requests: _none, ...counts } = await countsOf(tx, installation);
    await insertAppAudit(tx, actor, 'app.restore', id, { name, slug: installation.slug, enabled: installation.is_enabled, ...counts });
    return installation;
  });
  emitModuleChange(actor.org_id, { change: 'restored', installation_id: id });
  await invalidateModuleCatalogCaches(actor.org_id);
  return { id, slug: restored.slug, enabled: restored.is_enabled };
}
