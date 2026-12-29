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
// documents, tasks, the history of agents and the audit log. That history, their
// plans too, keeps no value of a record: only what was done, and to which one.
import { auditLog, agentActions, agentPlans, messages } from '@deft/db/schema';
import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { endedModuleProposalParams } from './agent-actions.js';
import { resolveStepReferences } from './agent-plans.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { moduleToolParamsForHistory, moduleToolResultForHistory } from './module-agent-history.js';
import { KEPT_HOURS } from './module-deletion.js';
import { sanitizeModuleActionParamsForHistory, storedModuleName } from './module-service.js';
import { markWorkIntentsExpiredForActions } from './work-intents.js';

type Tx = CoreDatabaseTransaction;
export type DeletedApp = { id: string; org_id: string };

const LOCK_TIMEOUT_MS = 5_000;
/** With 20,000 records the longest statement takes under a second. */
const STATEMENT_TIMEOUT_MS = 20_000;
const SETS_AT_ONCE = 20;

/** Deleted long enough ago, by the database's clock. Times are stored as UTC wall time. */
const isDue: SQL = sql`app.is_deleted AND app.deleted_at <= (now() AT TIME ZONE 'UTC') - ${`${KEPT_HOURS} hours`}::interval`;

/** The deleted apps whose time is over, in random order: one that fails holds up no other for good. */
export async function dueDeletedApps(): Promise<DeletedApp[]> {
  return (await db.execute<DeletedApp>(sql`SELECT app.id, app.org_id FROM module_installations app WHERE ${isDue} ORDER BY random()`)).rows;
}

/**
 * The agent proposals of the app that still hold rows or values, brought to
 * the form that history keeps, an import also without the name of its file. One that had not ended has expired.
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
    sql`${agentActions.params} ?| ARRAY['rows', 'data', 'patch', 'unset_fields', 'relations', 'idempotency_key', 'source_file_name']`,
  )).for('update');
  const reason = 'The app was deleted before this action was carried out';
  for (const row of rows) {
    const open = row.approval_status === 'pending' || (row.approval_status === 'approved' && !row.executed_at);
    // The name of an imported file is a person's words about what was in it.
    const { source_file_name: _file, ...params } = endedModuleProposalParams(row) ?? sanitizeModuleActionParamsForHistory(row.action, row.params);
    await tx.update(agentActions).set({
      params,
      ...(open ? { approval_status: 'expired' as const, error: reason, executed_at: new Date() } : {}),
    }).where(and(eq(agentActions.id, row.id), eq(agentActions.org_id, app.org_id)));
    if (open) await markWorkIntentsExpiredForActions({ orgId: app.org_id, actions: [{ id: row.id, params: row.params }], reason }, tx);
  }
  return rows.length;
}

type Json = Record<string, any>;
const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const stepKey = (step: Json) => JSON.stringify([step.id, step.tool, step.params]);

/**
 * Takes the values of the app's records out of plans: the params of its
 * steps, their results and the copy of a result in `context`, and the same
 * steps in the create_plan calls of the plan's conversation. A step is the
 * app's when it names the app or a record of it, also by a reference to an
 * earlier step. A search in all apps loses its hits in this one. Every other
 * step, and all else of a plan or a message, stays: of a task made with a link
 * to a record of the app only that record's title goes. In the sources of an
 * answer, the title of the app's record becomes the name of its list.
 */
async function clearPlansAndAnswers(tx: Tx, app: DeletedApp, moduleId: string): Promise<number> {
  const plans = await tx.select({ id: agentPlans.id, conversation_id: agentPlans.conversation_id, steps: agentPlans.steps, context: agentPlans.context })
    .from(agentPlans).where(and(eq(agentPlans.org_id, app.org_id), sql`${agentPlans.steps}::text LIKE '%"module\\_%'`)).for('update');
  const records = new Set((await tx.execute<{ id: string }>(sql`SELECT id FROM module_records WHERE org_id = ${app.org_id} AND installation_id = ${app.id}`)).rows.map(({ id }) => id));
  /** The app's steps as the plans held them, for the calls that made the plans: a call keeps no results to look a reference up in. */
  const itsSteps = new Set<string>();

  const isItsHit = (hit: unknown) => isJson(hit) && hit.installation_id === app.id;
  const withoutItsHits = (result: Json) => ({ ...result, items: result.items.filter((hit: unknown) => !isItsHit(hit)) });
  const linksItsRecord = (result: unknown): result is Json => isJson(result) && isJson(result.linked_record) && 'title' in result.linked_record
    && records.has(String(result.linked_record.resource_id).replace(/^module_record:/, ''));
  const withoutLinkedTitle = (result: unknown) => {
    if (!linksItsRecord(result)) return result;
    const { title: _title, ...linked } = result.linked_record;
    return { ...result, linked_record: linked };
  };

  /** The steps without the app's values, and by step id what is left of a result; the same array when nothing had to go. */
  const cleared = (steps: unknown[], context: Json): { steps: unknown[]; results: Map<string, (result: any) => unknown> } => {
    const ids = new Set<string>(), results = new Map<string, (result: any) => unknown>();
    let changed = false;
    const next = steps.map((step) => {
      if (!isJson(step) || !isJson(step.params)) return step;
      if (step.tool === 'create_plan' && Array.isArray(step.params.steps)) {
        const inner = cleared(step.params.steps, context).steps;
        if (inner === step.params.steps) return step;
        changed = true;
        return { ...step, params: { ...step.params, steps: inner } };
      }
      if (step.tool === 'module_record_search' && step.params.module_id === undefined) {
        if (!Array.isArray(step.result?.items) || !step.result.items.some(isItsHit)) return step;
        changed = true;
        results.set(String(step.id), withoutItsHits);
        return { ...step, result: withoutItsHits(step.result) };
      }
      if (step.tool === 'create_task') {
        if (!linksItsRecord(step.result)) return step;
        changed = true;
        results.set(String(step.id), withoutLinkedTitle);
        return { ...step, result: withoutLinkedTitle(step.result) };
      }
      const params = moduleToolParamsForHistory(step.tool, step.params);
      if (!params) return step;
      const named = resolveStepReferences(step.params, context);
      const target = [step.params.record_id, step.params.resource_id].find((value) => typeof value === 'string') as string | undefined;
      const from = target?.match(/\$step\.([^.]+)\.result\./)?.[1];
      const recordId = [named.record_id, named.resource_id].find((value) => typeof value === 'string')?.replace(/^module_record:/, '');
      const its = named.module_id === moduleId || (recordId !== undefined && records.has(recordId)) || itsSteps.has(stepKey(step))
        // The earlier step has no result here: a record it found or made is of its own app, unless it looks for links from others.
        || (from !== undefined && (recordId === undefined || recordId.includes('$step.')) && ids.has(from)
          && !steps.some((other) => isJson(other) && other.id === from && other.tool === 'module_record_incoming'));
      if (!its) return step;
      changed = true;
      ids.add(String(step.id));
      results.set(String(step.id), (result) => moduleToolResultForHistory(step.tool, result));
      itsSteps.add(stepKey(step));
      return { ...step, params, ...(step.result === undefined ? {} : { result: moduleToolResultForHistory(step.tool, step.result) }) };
    });
    return { steps: changed ? next : steps, results };
  };

  const conversations = new Set<string>();
  let count = 0;
  for (const plan of plans) {
    if (!Array.isArray(plan.steps)) continue;
    const context = isJson(plan.context) ? plan.context : {};
    const { steps, results } = cleared(plan.steps, context);
    if (steps === plan.steps) continue;
    count += 1;
    if (plan.conversation_id) conversations.add(plan.conversation_id);
    const left = Object.fromEntries(Object.entries(context).map(([key, entry]) => [key,
      results.has(key) && isJson(entry) ? { ...entry, result: results.get(key)!(entry.result) } : entry]));
    await tx.update(agentPlans).set({ steps, ...(plan.context === null ? {} : { context: left }), updated_at: sql`${agentPlans.updated_at}` })
      .where(and(eq(agentPlans.id, plan.id), eq(agentPlans.org_id, app.org_id)));
  }

  // Answers of an agent have an index of their own (message_agent_reply_usage_idx), so not every message is read. A call
  // that made no plan stands in one of them too.
  const kept = await tx.select({ id: messages.id, metadata: messages.metadata }).from(messages).where(and(
    eq(messages.org_id, app.org_id),
    or(sql`${messages.metadata}->'is_agent_reply' = 'true'::jsonb`, inArray(messages.space_id, [...conversations])),
    sql`(${messages.metadata}->'agent_blocks' @> '[{"type":"tool_use","name":"create_plan"}]' OR ${messages.metadata}->'tool_calls' @> '[{"tool":"create_plan"}]'
      OR ${messages.metadata}->'citations' @> '[{"type":"module_record"}]')`,
  )).for('update');
  for (const message of kept) {
    const metadata = message.metadata as Json;
    let changed = false;
    const without = (list: unknown, name: string, input: string) => !Array.isArray(list) ? list : list.map((call) => {
      if (!isJson(call) || call[name] !== 'create_plan' || !Array.isArray(call[input]?.steps)) return call;
      const { steps } = cleared(call[input].steps, {});
      if (steps === call[input].steps) return call;
      changed = true;
      return { ...call, [input]: { ...call[input], steps } };
    });
    const untitled = (list: unknown) => !Array.isArray(list) ? list : list.map((source) => {
      if (!isJson(source) || source.type !== 'module_record') return source;
      if (source.ref?.provider?.provider_instance_id !== app.id && !records.has(String(source.id).replace(/^module_record:/, ''))) return source;
      changed = true;
      return { ...source, title: source.ref?.resource_type ?? 'record' };
    });
    const next = {
      ...metadata,
      ...('agent_blocks' in metadata ? { agent_blocks: without(metadata.agent_blocks, 'name', 'input') } : {}),
      ...('tool_calls' in metadata ? { tool_calls: without(metadata.tool_calls, 'tool', 'params') } : {}),
      ...('citations' in metadata ? { citations: untitled(metadata.citations) } : {}),
    };
    if (changed) await tx.update(messages).set({ metadata: next, updated_at: sql`${messages.updated_at}` })
      .where(and(eq(messages.id, message.id), eq(messages.org_id, app.org_id)));
  }
  return count;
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
    const name = storedModuleName(version, found.slug);

    const counts: Record<string, number> = { agent_actions_ended: await endProposals(tx, app, found.module_id), agent_plans_cleared: await clearPlansAndAnswers(tx, app, found.module_id) };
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
