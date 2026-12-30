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
// before the app. What other places say about the app stays: messages with the
// sources of an answer, documents, tasks, the history of agents and the audit log.
// That history, their plans too, keeps no value of a record: only what was done,
// and to which one.
import { isDeepStrictEqual } from 'node:util';
import { auditLog, agentActions, agentPlans, messages } from '@deft/db/schema';
import { and, eq, isNotNull, sql, type SQL } from 'drizzle-orm';
import { endedModuleProposalParams } from './agent-actions.js';
import { holdPlan, NEUTRAL_STEP_ERROR, neutralPlanTitle, neutralStepDescription, planWithDocumentReferences } from './agent-plans.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { moduleToolParamsForHistory, planStepsForHistory, sanitizeAgentBlocksForStorage, sanitizeAgentToolCallsForStorage } from './module-agent-history.js';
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

/** The actions of the app's workspace whose param `key` is `prefix` and a record of the app. The id stands alone on its side, so that its index finds the record. */
const namesItsRecord = (app: DeletedApp, key: string, prefix: string): SQL => sql`(starts_with(${agentActions.params}->>${key}, ${prefix}) AND EXISTS (SELECT 1 FROM module_records record
  WHERE record.org_id = ${app.org_id} AND record.installation_id = ${app.id} AND record.id = substr(${agentActions.params}->>${key}, ${prefix.length + 1}::int)))`;

/**
 * The agent proposals of the app that still hold rows or values, brought to
 * the form that history keeps, an import also without the name of its file. One that had not ended has expired.
 */
async function endProposals(tx: Tx, app: DeletedApp, moduleId: string): Promise<number> {
  const recordOf = (key: string, prefix: string) => namesItsRecord(app, key, prefix);
  // A task made or asked for with a link to a record keeps the record's title beside it. Only that title goes.
  await tx.execute(sql`UPDATE agent_actions SET params = params - 'link_record_title',
      result = CASE WHEN result #>> '{linked_record,title}' IS NULL THEN result ELSE result #- '{linked_record,title}' END
    WHERE ${agentActions.org_id} = ${app.org_id} AND ${agentActions.action} = 'create_task' AND ${recordOf('link_record', 'module_record:')}
      AND (${agentActions.params} ? 'link_record_title' OR ${agentActions.result} #>> '{linked_record,title}' IS NOT NULL)`);
  const changesTheApp = sql`CASE
      WHEN ${agentActions.action} IN ('module_record_create', 'module_record_bulk_create') THEN ${agentActions.params}->>'module_id' = ${moduleId}
      WHEN ${agentActions.action} IN ('module_record_update', 'module_record_archive') THEN ${recordOf('record_id', '')}
      WHEN ${agentActions.action} IN ('module_record_task_link', 'module_record_task_unlink') THEN ${recordOf('resource_id', 'module_record:')}
      ELSE false END`;
  const rows = await tx.select().from(agentActions).where(and(
    eq(agentActions.org_id, app.org_id),
    changesTheApp,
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
  // By these a change that an agent sends a second time is known. A new app with the same id gets its own answer.
  await tx.execute(sql`UPDATE agent_actions SET params = params - 'idempotency_digest' - 'input_digest'
    WHERE ${agentActions.org_id} = ${app.org_id} AND ${changesTheApp} AND ${agentActions.params} ?| ARRAY['idempotency_digest', 'input_digest']`);
  return rows.length;
}

const PLAN_LOST_ITS_APP_ERROR = 'An app that this plan used was deleted.';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const withoutError = (kept: Record<string, unknown>) => typeof kept.error === 'string' ? { ...kept, error: NEUTRAL_STEP_ERROR } : kept;

/** An error can name what a step was about, so only that there was one is kept. A step that found nothing says so in its result, as an error or a message. */
const withoutErrors = (steps: unknown): unknown => !Array.isArray(steps) ? steps : steps.map((step: unknown) => {
  if (!isRecord(step) || !isRecord(step.result)) return isRecord(step) ? withoutError(step) : step;
  const { message, ...result } = step.result;
  // This one is the same for every call.
  const says = result.status === 'module_result_redacted' && message !== undefined ? { message } : {};
  return { ...withoutError(step), result: { ...withoutError(result), ...says } };
});

/** Whether a step calls a tool of apps, names an app, links to a record or has a condition, also inside a step that makes a plan. */
const useApps = (steps: unknown): boolean => Array.isArray(steps) && steps.some((step: unknown) => isRecord(step) && ((typeof step.tool === 'string' && step.tool.startsWith('module_')) || isRecord(step.condition)
  || (isRecord(step.params) && (Boolean(step.params.module_id || step.params.link_record) || useApps(step.params.steps)))));

/** A plan that another plan made, and the plans in its steps, without the texts and params that its maker gave them: it can have put there what it read. */
const inNeutralWords = (kept: unknown): { title: string; description: null; steps: unknown[] } => {
  const steps: unknown[] = Array.isArray(kept) ? kept : [];
  return {
    title: neutralPlanTitle(steps),
    description: null,
    steps: steps.map((step, index) => !isRecord(step) ? null : {
      ...step,
      description: neutralStepDescription(index, step.tool),
      params: step.tool === 'create_plan' ? inNeutralWords(isRecord(step.params) ? step.params.steps : null) : moduleToolParamsForHistory(step.tool, step.params) ?? {},
    }),
  };
};

/**
 * Takes the values of all app records out of the plans that used the app, and ends those that had not ended. A plan
 * used it when a step names the app or a version of it, or when its steps or results hold the id of the app or of a
 * record of it. On purpose the whole plan, not only its steps in this app: they refer to each other, and a read of one
 * app names records of others. A plan that such a plan made need not name the app, and what its maker read can stand in
 * a condition or in a step for another app. With such a place it is treated the same, and without one it stays as it is.
 * Its title, descriptions and params can hold it too. It belongs to the same person as its maker.
 */
async function clearPlans(tx: Tx, app: DeletedApp, moduleId: string): Promise<{ count: number; conversations: string[] }> {
  const using = async (which: SQL) => (await tx.execute<{ id: string }>(sql`
    WITH plan AS MATERIALIZED (SELECT id, steps, concat(steps::text, ' ', context::text) AS words FROM agent_plans
      WHERE org_id = ${app.org_id} AND ${which} AND (steps::text LIKE '%"module\\_%' OR steps::text LIKE '%"link\\_record%' OR context::text LIKE '%"module\\_%'))
    SELECT id FROM plan WHERE strpos(words, ${app.id}) > 0
      OR jsonb_path_exists(steps, '$.**.params ? (@.module_id == $module || @.expected_manifest_digest == $versions[*])', jsonb_build_object('module', ${moduleId}::text,
        'versions', (SELECT jsonb_agg(manifest_digest) FROM module_versions WHERE org_id = ${app.org_id} AND installation_id = ${app.id})))
    UNION SELECT plan.id FROM plan CROSS JOIN LATERAL regexp_matches(plan.words, ${UUID}, 'g') AS named(ids)
      JOIN module_records record ON record.id = named.ids[1] AND record.org_id = ${app.org_id} AND record.installation_id = ${app.id}`)).rows;
  const conversations = new Set<string>();
  const cleared = new Map<string, { user_id: string; steps: unknown }>();
  const made = new Set<string>();
  const madeFor = (userId: string, planId: string) => `${userId} ${planId}`;
  const ids = new Set((await using(sql`true`)).map(({ id }) => id));
  // It grows while it is read: a plan that was made comes after its maker.
  for (const id of ids) {
    // The app then stays deleted as it is, and the next daily run tries again.
    if (!await holdPlan(tx, app.org_id, id)) throw new Error('A plan that used the app is being carried out');
    const itself = and(eq(agentPlans.id, id), eq(agentPlans.org_id, app.org_id))!;
    const [plan] = await tx.select().from(agentPlans).where(itself).for('update');
    // It may have been edited until it was locked.
    const usesApp = plan !== undefined && (await using(itself)).length > 0;
    if (!plan || !(usesApp || made.has(madeFor(plan.user_id, id)))) continue;
    // Also in the context: there the result stays when its step was edited away.
    for (const entry of [plan.steps, plan.context].flatMap((kept) => Object.values(kept ?? {}))) {
      const planId = entry?.result?.plan_id;
      if (typeof planId !== 'string' || made.has(madeFor(plan.user_id, planId))) continue;
      made.add(madeFor(plan.user_id, planId));
      // Again, when it was passed over before.
      if (!cleared.has(planId)) ids.delete(planId);
      ids.add(planId);
    }
    // One that an earlier erase ended has lost the step that told of an app.
    if (!usesApp && plan.error !== PLAN_LOST_ITS_APP_ERROR && !useApps(plan.steps) && isDeepStrictEqual(planStepsForHistory(plan.steps, true), plan.steps)) continue;
    if (plan.conversation_id) conversations.add(plan.conversation_id);
    const ended = plan.status === 'completed' || plan.status === 'failed';
    // A plan that ends keeps no literal text of a document either.
    const steps = withoutErrors(planStepsForHistory(ended ? plan.steps : planWithDocumentReferences({ steps: plan.steps }, { freeText: true }).steps, true));
    cleared.set(id, { user_id: plan.user_id, steps });
    await tx.update(agentPlans).set({
      steps,
      // What is an object there is a second copy of a step's result.
      ...(plan.context === null ? {} : { context: Object.fromEntries(Object.entries(plan.context as object).filter(([, entry]) => entry === null || typeof entry !== 'object')) }),
      ...(ended ? { error: plan.error && plan.error !== PLAN_LOST_ITS_APP_ERROR ? NEUTRAL_STEP_ERROR : plan.error, updated_at: sql`${agentPlans.updated_at}` }
        : { status: 'failed' as const, error: PLAN_LOST_ITS_APP_ERROR, updated_at: new Date() }),
    }).where(itself);
  }
  // Only now, because a plan can have come before the one that made it.
  for (const [id, { user_id, steps }] of cleared) {
    if (!made.has(madeFor(user_id, id))) continue;
    await tx.update(agentPlans).set({ ...inNeutralWords(steps), updated_at: sql`${agentPlans.updated_at}` })
      .where(and(eq(agentPlans.id, id), eq(agentPlans.org_id, app.org_id)));
  }
  return { count: cleared.size, conversations: [...conversations] };
}

/**
 * Brings older messages to the form in which calls are stored today: the calls that made a plan, in the conversations
 * of these plans and of the tasks made for a record of the app, and the results of those tasks. A conversation can be
 * a busy channel, so its other messages are not read.
 */
async function clearMessages(tx: Tx, app: DeletedApp, ofPlans: string[]): Promise<void> {
  const tasks = await tx.select({ conversation_id: agentActions.conversation_id, tool_use_id: agentActions.tool_use_id }).from(agentActions)
    .where(and(eq(agentActions.org_id, app.org_id), eq(agentActions.action, 'create_task'), isNotNull(agentActions.conversation_id), namesItsRecord(app, 'link_record', 'module_record:')));
  const ofTasks = [...new Set(tasks.map((task) => task.conversation_id!))];
  const calls = new Set(tasks.flatMap((task) => task.tool_use_id ? [task.tool_use_id] : []));
  const oneOf = (values: string[]) => sql`ANY(${sql.param(values)}::text[])`;
  const find = (which: SQL) => tx.select({ id: messages.id, metadata: messages.metadata }).from(messages).where(and(eq(messages.org_id, app.org_id), which)).for('update');
  const found = [
    // The first condition is that of message_agent_reply_usage_idx, written out.
    ...await find(sql`${messages.metadata} -> 'is_agent_reply' = 'true'::jsonb AND ${messages.space_id} = ${oneOf([...new Set([...ofPlans, ...ofTasks])])}
      AND (${messages.metadata}->'agent_blocks' @> '[{"type":"tool_use","name":"create_plan"}]' OR ${messages.metadata}->'tool_calls' @> '[{"tool":"create_plan"}]')`),
    // The message after an approval has no words of its own, which is known without reading its metadata.
    ...await find(sql`${messages.space_id} = ${oneOf(ofTasks)} AND ${messages.content} = '' AND ${messages.metadata} #>> '{agent_blocks,0,tool_use_id}' = ${oneOf([...calls])}`),
  ];
  for (const { id, metadata: stored } of found) {
    const metadata = stored as Record<string, any>;
    // One by one: the results of other tools stay as they are. Each with a name of its own: some AI services call the first call of every answer the same.
    const each = (key: string, its: (entry: any) => boolean, form: (list: unknown[]) => unknown) => Array.isArray(metadata[key])
      ? { [key]: metadata[key].map((entry: unknown) => its(entry) ? (form([entry]) as unknown[])[0] : entry) } : {};
    const next = {
      ...metadata,
      ...each('agent_blocks', (block) => block?.name === 'create_plan' || calls.has(block?.tool_use_id),
        (list) => sanitizeAgentBlocksForStorage(list, new Map([[(list[0] as any).tool_use_id, 'create_task']]))),
      ...each('tool_calls', (call) => call?.tool === 'create_plan', sanitizeAgentToolCallsForStorage),
    };
    if (!isDeepStrictEqual(next, metadata)) await tx.update(messages).set({ metadata: next, updated_at: sql`${messages.updated_at}` })
      .where(and(eq(messages.id, id), eq(messages.org_id, app.org_id)));
  }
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

    const actionsEnded = await endProposals(tx, app, found.module_id);
    const plans = await clearPlans(tx, app, found.module_id);
    await clearMessages(tx, app, plans.conversations);
    const counts: Record<string, number> = { agent_actions_ended: actionsEnded, agent_plans_cleared: plans.count };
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
