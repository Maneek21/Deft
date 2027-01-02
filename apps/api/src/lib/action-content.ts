import { sql, type SQL } from 'drizzle-orm';
import { agentActions } from '@deft/db/schema';
import { ensureFallbackActionApprovers, mayTriggerFallbackAssignment, withFallbackSnapshot, type WriteTx } from './action-fallback-approvers.js';
import { withAgentsTold } from './agent-action-people.js';
import { reviewsActionSql } from './agent-action-review-gate.js';
import { ONE_SNAPSHOT, readActionRuleScope } from './agent-action-rule-scope.js';
import { db } from './db.js';
import { actionContentStateSql, ordinarilyToldSql } from './module-action-visibility.js';

/*
 * Which actions a person is told in full (`actionContentVisibleSql`,
 * module-action-visibility.ts), asked of the actions a list has read, in
 * statements of its own: a connection keeps the memory its largest statement
 * took to plan, and one statement with every check takes the sum of them. The
 * first plans only the checks these actions need (`ActionRuleScope`), and who
 * decides a pending action is asked only of those that turn on it.
 */

type Viewer = { id: string; org_id: string; role?: string | null };
type Tx = Pick<typeof db, 'select' | 'execute'>;
/**
 * `reviewed`: the caller read these actions, all of them pending, under the
 * check of the approve and reject routes, so it is not asked again.
 * `assignFallback`: when true on `listWithContent`, eligible unassigned pending
 * actions whose original asker left are assigned to all active human owners and
 * admins before content visibility is evaluated, preserving one coherent snapshot.
 */
type Options = { reviewed?: boolean; assignFallback?: boolean };

/** Whether the viewer is told each action in full, and the stored version of the row it was asked of. */
export type ActionContentAnswers = ReadonlyMap<string, { visible: boolean; version: string }>;

/** The stored version of an action's row. */
export const actionRowVersion = () => sql<string>`agent_actions.xmin::text`;

/** The answers for each of `readerIds`, people of one workspace and role, on the snapshot of `tx` (`ONE_SNAPSHOT`). */
async function answersByReader(
  tx: Tx, readers: { org_id: string; role?: string | null }, readerIds: readonly string[], actionIds: readonly string[], options: Options = {},
  previewPairs?: readonly { reader_id: string; id: string }[],
): Promise<Map<string, Map<string, { visible: boolean; version: string }>>> {
  const answers = new Map(readerIds.map((id) => [id, new Map<string, { visible: boolean; version: string }>()]));
  if (answers.size === 0 || actionIds.length === 0) return answers;
  const among = (ids: Iterable<string>) => sql`${agentActions.org_id} = ${readers.org_id} AND ${agentActions.id} = ANY(${sql.param([...new Set(ids)])}::text[])`;
  const scope = await readActionRuleScope(tx, sql`FROM ${agentActions} WHERE ${among(actionIds)}`);
  if (!scope) return answers;
  // One reader is named directly, several are rows of the statement.
  const reader: string | SQL = answers.size === 1 ? readerIds[0]! : sql.raw('content_reader.user_id');
  let from = answers.size === 1 ? sql`${agentActions}`
    : sql`${agentActions} CROSS JOIN unnest(${sql.param([...answers.keys()])}::text[]) AS content_reader(user_id)`;
  type Asked = { reader_id: string; id: string };
  if (previewPairs) {
    // Delivery can mix several readers of the same item. Keep the pairs
    // together and ask the expensive requester rule only for unresolved ones.
    const pairs = (items: readonly Asked[]) => sql`${agentActions}
      JOIN unnest(${sql.param(items.map((item) => item.id))}::text[],
                  ${sql.param(items.map((item) => item.reader_id))}::text[])
        AS content_reader(action_id, user_id) ON content_reader.action_id = ${agentActions.id}`;
    const ordinary = await tx.execute(sql`SELECT ${reader}::text AS reader_id, ${agentActions.id} AS id,
        ${actionRowVersion()} AS version, ${ordinarilyToldSql(readers.role ?? undefined, reader, readers.org_id, scope)} AS visible
      FROM ${pairs(previewPairs)} WHERE ${among(actionIds)}`);
    const unresolved: Asked[] = [];
    for (const row of ordinary.rows as Array<Asked & { visible: boolean | null; version: string }>) {
      if (row.visible === true) answers.get(row.reader_id)!.set(row.id, { visible: true, version: row.version });
      else if (row.visible === false) unresolved.push(row);
    }
    if (!unresolved.length) return answers;
    from = pairs(unresolved);
  }
  const { rows } = await tx.execute(sql`SELECT ${reader}::text AS reader_id, ${agentActions.id} AS id, ${actionRowVersion()} AS version,
      ${actionContentStateSql(readers.role ?? undefined, reader, readers.org_id, scope)} AS state
    FROM ${from} WHERE ${among(actionIds)}`) as unknown as { rows: Array<Asked & { version: string; state: 'told' | 'decides' | null }> };
  const pending = rows.filter((row) => row.state === 'decides');
  const { rows: decided } = pending.length === 0 || options.reviewed ? { rows: pending }
    : await tx.execute(sql`SELECT ${reader}::text AS reader_id, ${agentActions.id} AS id FROM ${from}
      WHERE ${among(pending.map((row) => row.id))} AND ${agentActions.approval_status} = 'pending' AND ${reviewsActionSql(reader, scope.gate)}`) as unknown as { rows: Asked[] };
  const decides = new Set(decided.map((row) => `${row.reader_id} ${row.id}`));
  for (const { reader_id: readerId, id, version, state } of rows) {
    answers.get(readerId)!.set(id, { visible: state === 'told' || (state === 'decides' && decides.has(`${readerId} ${id}`)), version });
  }
  return answers;
}

/** The answers for one viewer, on the snapshot of `tx` (`ONE_SNAPSHOT`). An action outside the viewer's workspace has none. */
export async function readActionContentAnswers(tx: Tx, viewer: Viewer, actionIds: readonly string[], options?: Options): Promise<ActionContentAnswers> {
  return (await answersByReader(tx, viewer, [viewer.id], actionIds, options)).get(viewer.id)!;
}

const told = (answers: ActionContentAnswers) => new Set([...answers].filter(([, answer]) => answer.visible).map(([id]) => id));

/** Which of these actions each of `readerIds`, people of one workspace and role, is told in full. */
export async function contentVisibleByReader(
  readers: { org_id: string; role?: string | null }, readerIds: readonly string[], actionIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  if (actionIds.length === 0) return new Map(readerIds.map((id) => [id, new Set()]));
  const answers = await db.transaction((tx) => answersByReader(tx, readers, readerIds, actionIds), ONE_SNAPSHOT);
  return new Map([...answers].map(([id, of]) => [id, told(of)]));
}

/** Resolve only the requested Attention previews, never the cross product. */
export async function previewContentByReader(
  readers: { org_id: string; role?: string }, pairs: readonly { reader_id: string; id: string }[],
): Promise<Map<string, Set<string>>> {
  if (!pairs.length) return new Map();
  const unique = [...new Map(pairs.map((p) => [JSON.stringify([p.reader_id, p.id]), p])).values()];
  const answers = await db.transaction((tx) => answersByReader(tx, readers, unique.map((p) => p.reader_id),
    unique.map((p) => p.id), {}, unique), ONE_SNAPSHOT);
  return new Map([...answers].map(([id, of]) => [id, told(of)]));
}

/** Which of these actions the viewer is told in full. */
export async function contentVisibleActionIds(viewer: Viewer, actionIds: readonly string[], options?: Options): Promise<Set<string>> {
  if (actionIds.length === 0) return new Set();
  return told(await db.transaction((tx) => readActionContentAnswers(tx, viewer, actionIds, options), ONE_SNAPSHOT));
}

/**
 * Each action with `content_visible`, for `redactActionContent`, and of its
 * agent what the viewer is told (`withAgentsTold`). An action the check does
 * not name is held back.
 */
export async function withContentVisible<T extends { id: string }>(
  viewer: Viewer, rows: readonly T[], options?: Options,
): Promise<Array<T & { content_visible: boolean }>> {
  const visible = await contentVisibleActionIds(viewer, rows.map((row) => row.id), options);
  return (await withAgentsTold(viewer, rows)).map((row) => ({ ...row, content_visible: visible.has(row.id) }));
}

/**
 * The actions `list` reads, as `withContentVisible` gives them, and the
 * answers, for `withApprovalReviewFacts`. All on one snapshot, so each answer
 * is about the row as it was listed.
 */
export async function listWithContent<T extends { id: string; fallback_candidate?: boolean }>(
  viewer: Viewer, list: (tx: Tx) => Promise<readonly T[]>, options?: Options,
): Promise<{ rows: Array<T & { content_visible: boolean }>; answers: ActionContentAnswers }> {
  const assign = options?.assignFallback && mayTriggerFallbackAssignment(viewer);
  const read = async (tx: WriteTx, allowAssignment = false) => {
    const rows = await list(tx);
    if (allowAssignment) await ensureFallbackActionApprovers(viewer, rows.filter((row) => row.fallback_candidate !== false).map((row) => row.id), tx);
    const answers = await readActionContentAnswers(tx, viewer, rows.map((row) => row.id), options);
    const told = await withAgentsTold(viewer, rows, tx);
    return { rows: told.map((row) => ({ ...row, content_visible: answers.get(row.id)?.visible === true })), answers };
  };
  return assign ? withFallbackSnapshot(read) : db.transaction(read, ONE_SNAPSHOT);
}
