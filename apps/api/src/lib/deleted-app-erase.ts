// Erases one deleted app for good: its row, its versions, its records and what
// hangs on them, in one transaction. The daily job that picks the apps is
// workers/handlers/deleted-app-erase.ts.
//
// Only the emptied sets of its links (resource_relation_sets) go afterwards, in
// small parts: for each one PostgreSQL reads all links and receipts to see that
// none is left. They hold no value of a record.
//
// Every statement names the workspace and the app; a record's id alone is
// never enough. The order follows the RESTRICT rules of packages/db: what
// points at a record goes before the record, records before versions, versions
// before the app. What other places say about the app stays: messages,
// documents, tasks, the history of agents and the audit log.
import { auditLog, agentActions } from '@deft/db/schema';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { endedModuleProposalParams } from './agent-actions.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { sanitizeModuleActionParamsForHistory } from './module-service.js';
import { markWorkIntentsExpiredForActions } from './work-intents.js';

type Tx = CoreDatabaseTransaction;
export type DeletedApp = { id: string; org_id: string };

/** How long a deleted app can be brought back. */
const KEEP_HOURS = 720;
const LOCK_TIMEOUT_MS = 5_000;
/** With 20,000 records the longest statement takes under a second. */
const STATEMENT_TIMEOUT_MS = 20_000;
const SETS_AT_ONCE = 20;

/** Deleted long enough ago, by the database's clock. Times are stored as UTC wall time. */
const isDue: SQL = sql`app.is_deleted AND app.deleted_at <= (now() AT TIME ZONE 'UTC') - ${`${KEEP_HOURS} hours`}::interval`;

/** The deleted apps whose time is over, in random order: one that fails holds up no other for good. */
export async function dueDeletedApps(): Promise<DeletedApp[]> {
  return (await db.execute<DeletedApp>(sql`SELECT app.id, app.org_id FROM module_installations app WHERE ${isDue} ORDER BY random()`)).rows;
}

/**
 * The agent proposals of the app that still hold rows or values, brought to
 * the form that history keeps. One that had not ended has expired.
 */
async function endProposals(tx: Tx, app: DeletedApp, moduleId: string): Promise<number> {
  // The id stands alone on its side, so that its index finds the record.
  const recordOf = (key: string, prefix: string) => sql`(starts_with(${agentActions.params}->>${key}, ${prefix}) AND EXISTS (SELECT 1 FROM module_records record
    WHERE record.org_id = ${app.org_id} AND record.installation_id = ${app.id} AND record.id = substr(${agentActions.params}->>${key}, ${prefix.length + 1}::int)))`;
  // A task made or asked for with a link to a record keeps the record's title beside it. Only that title goes.
  await tx.execute(sql`UPDATE agent_actions SET params = params - 'link_record_title',
      result = CASE WHEN result #>> '{linked_record,title}' IS NULL THEN result ELSE result #- '{linked_record,title}' END
    WHERE ${agentActions.org_id} = ${app.org_id} AND ${agentActions.action} = 'create_task' AND ${recordOf('link_record', 'module_record:')}
      AND (${agentActions.params} ? 'link_record_title' OR ${agentActions.result} #>> '{linked_record,title}' IS NOT NULL)`);
  const rows = await tx.select().from(agentActions).where(and(
    eq(agentActions.org_id, app.org_id),
    sql`CASE
      WHEN ${agentActions.action} IN ('module_record_create', 'module_record_bulk_create') THEN ${agentActions.params}->>'module_id' = ${moduleId}
      WHEN ${agentActions.action} IN ('module_record_update', 'module_record_archive') THEN ${recordOf('record_id', '')}
      WHEN ${agentActions.action} IN ('module_record_task_link', 'module_record_task_unlink') THEN ${recordOf('resource_id', 'module_record:')}
      ELSE false END`,
    sql`${agentActions.params} ?| ARRAY['rows', 'data', 'patch', 'unset_fields', 'relations', 'idempotency_key']`,
  )).for('update');
  const reason = 'The app was deleted before this action was carried out';
  for (const row of rows) {
    const open = row.approval_status === 'pending' || (row.approval_status === 'approved' && !row.executed_at);
    await tx.update(agentActions).set({
      params: endedModuleProposalParams(row) ?? sanitizeModuleActionParamsForHistory(row.action, row.params),
      ...(open ? { approval_status: 'expired' as const, error: reason, executed_at: new Date() } : {}),
    }).where(and(eq(agentActions.id, row.id), eq(agentActions.org_id, app.org_id)));
    if (open) await markWorkIntentsExpiredForActions({ orgId: app.org_id, actions: [{ id: row.id, params: row.params }], reason }, tx);
  }
  return rows.length;
}

async function limitTimes(tx: Tx): Promise<void> {
  await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`));
  await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
}

/**
 * Erases the app if it is still deleted and its time is over. False when it
 * was brought back meanwhile, is gone already, or belongs to an App package.
 */
export async function eraseDeletedApp(app: DeletedApp): Promise<boolean> {
  return db.transaction(async (tx) => {
    await limitTimes(tx);
    const [found] = (await tx.execute<{ module_id: string; slug: string }>(sql`SELECT app.module_id, app.slug FROM module_installations app
      WHERE app.org_id = ${app.org_id} AND app.id = ${app.id} AND ${isDue} FOR UPDATE`)).rows;
    if (!found) return false;
    // Each its own statement, after the lock: it sees what was saved while this one waited.
    const [held] = (await tx.execute<{ held: boolean }>(sql`SELECT
      EXISTS (SELECT 1 FROM app_module_bindings WHERE org_id = ${app.org_id} AND module_installation_id = ${app.id})
      OR EXISTS (SELECT 1 FROM app_public_endpoints WHERE org_id = ${app.org_id} AND module_installation_id = ${app.id})
      OR EXISTS (SELECT 1 FROM app_canonical_claims WHERE org_id = ${app.org_id} AND provider_kind = 'module' AND provider_instance_id = ${app.id}) AS held`)).rows;
    if (held!.held) return false;
    const [version] = (await tx.execute<{ name: unknown }>(sql`SELECT manifest->'name' AS name FROM module_versions
      WHERE org_id = ${app.org_id} AND installation_id = ${app.id} ORDER BY is_active DESC, created_at DESC LIMIT 1`)).rows;
    const name = typeof version?.name === 'string' && version.name.trim() ? version.name.trim() : found.slug;

    const counts: Record<string, number> = { agent_actions_ended: await endProposals(tx, app, found.module_id) };
    const erase = async (table: string, which: SQL): Promise<number> => {
      const erased = (await tx.execute(sql`DELETE FROM ${sql.identifier(table)} gone WHERE gone.org_id = ${app.org_id} AND ${which}`)).rowCount ?? 0;
      counts[table] = (counts[table] ?? 0) + erased;
      return erased;
    };
    const ofApp = sql`gone.installation_id = ${app.id}`;
    const itsRecords = sql`(SELECT 'module_record:' || record.id FROM module_records record WHERE record.org_id = ${app.org_id} AND record.installation_id = ${app.id})`;
    const ofItsSets = sql`gone.relation_set_id IN (SELECT held.id FROM resource_relation_sets held
      WHERE held.org_id = ${app.org_id} AND held.source_provider_kind = 'module' AND held.source_provider_instance_id = ${app.id})`;

    await erase('attention_items', sql`gone.metadata->>'named_app_id' = ${app.id}`);
    await erase('notifications', sql`gone.metadata->>'named_app_id' = ${app.id}`);
    await erase('app_date_reminder_marks', ofApp);
    await erase('app_date_reminders', ofApp);
    await erase('cross_references', sql`gone.source_type = 'module_record' AND gone.source_id IN ${itsRecords}`);
    await erase('cross_references', sql`gone.target_type = 'module_record' AND gone.target_id IN ${itsRecords}`);
    await erase('resource_relation_receipts', ofItsSets);
    await erase('resource_relation_edges', ofItsSets);
    // Links of other apps to this one. Their sets, receipts and revisions stay as they are.
    await erase('resource_relation_edges', sql`gone.target_provider_kind = 'module' AND gone.target_provider_instance_id = ${app.id}`);
    for (const table of ['module_record_relations', 'module_saved_views', 'module_record_merges', 'module_mutation_receipts', 'module_records', 'module_versions']) await erase(table, ofApp);
    await erase('module_installations', sql`gone.id = ${app.id}`);

    // About the workspace, not 'module_installation': the general list of the audit log leaves those out.
    await tx.insert(auditLog).values({
      org_id: app.org_id, actor_type: 'system', actor_id: 'deleted-app-erase', action: 'app.erased', entity_type: 'org', entity_id: app.org_id,
      metadata: { name, slug: found.slug, counts },
    });
    return true;
  });
}

/** A set of links whose app is erased. A deleted app that is still there keeps its sets. */
const isLeftOver: SQL = sql`held.source_provider_kind = 'module' AND NOT EXISTS (SELECT 1 FROM module_installations app
  WHERE app.org_id = held.org_id AND app.id = held.source_provider_instance_id)`;

/**
 * Deletes the sets that erased apps left, each part in its own transaction, as
 * long as `goOn` says so. True when it stopped before the last part. In random
 * order: one that fails holds up no other for good.
 */
export async function eraseLeftOverSets(goOn: () => boolean): Promise<boolean> {
  const ids = (await db.execute<{ id: string }>(sql`SELECT held.id FROM resource_relation_sets held WHERE ${isLeftOver} ORDER BY random()`)).rows.map(({ id }) => id);
  for (let from = 0; from < ids.length; from += SETS_AT_ONCE) {
    if (!goOn()) return true;
    const part = sql.join(ids.slice(from, from + SETS_AT_ONCE).map((id) => sql`${id}`), sql`, `);
    await db.transaction(async (tx) => {
      await limitTimes(tx);
      // Another run at the same time has the ones that are locked.
      await tx.execute(sql`DELETE FROM resource_relation_sets gone WHERE gone.id IN (
        SELECT held.id FROM resource_relation_sets held WHERE held.id IN (${part}) AND ${isLeftOver} FOR UPDATE SKIP LOCKED)`);
    });
  }
  return false;
}
