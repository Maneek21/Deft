import { and, eq, inArray, sql } from 'drizzle-orm';
import { orgMembers, projects, tasks, users } from '@deft/db/schema';
import type { db } from './db.js';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';
import type { OrgRole } from './task-permissions.js';
import { visibleTaskSql } from './task-visibility.js';

type FullTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Tx = Pick<FullTx, 'select'>;

/** What a write asks again about a task that it holds. */
export type OpenTask = { created_by: string; assignee_id: string | null; project_deleted: boolean; role: OrgRole };

/** Holds the person's account until the write ends. Before any task, as a removal holds them (membership-guard.ts). */
export async function holdAccount(tx: Tx, userId: string): Promise<void> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('key share');
}

/** Holds all given accounts in ascending ID order until the write ends. */
export async function holdAccounts(tx: Tx, userIds: ReadonlyArray<string | null | undefined>): Promise<void> {
  const ids = [...new Set(userIds.filter((id): id is string => typeof id === 'string' && id.length > 0))].sort();
  if (ids.length === 0) return;
  if (ids.length === 1) {
    await holdAccount(tx, ids[0]!);
    return;
  }
  await tx.select({ id: users.id }).from(users).where(inArray(users.id, ids)).orderBy(users.id).for('key share');
}

export class MissingHeldAccountError extends Error {
  constructor(readonly accountIds: readonly string[]) {
    super('MISSING_HELD_ACCOUNT');
    this.name = 'MissingHeldAccountError';
  }
}

export function isMissingHeldAccountError(err: unknown): err is MissingHeldAccountError {
  return err instanceof MissingHeldAccountError;
}

/**
 * Runs a transaction after holding all known accounts in ascending ID order.
 * If after locking rows the callback discovers an account that was not held,
 * calling `needAccounts([...])` rolls the transaction back and restarts with
 * the expanded sorted account set.
 */
export async function runWithHeldAccounts<T, TxLike extends Tx = FullTx>(
  runTx: <R>(fn: (tx: TxLike) => Promise<R>) => Promise<R>,
  initialAccountIds: ReadonlyArray<string | null | undefined>,
  fn: (tx: TxLike, held: ReadonlySet<string>, needAccounts: (ids: ReadonlyArray<string | null | undefined>) => never) => Promise<T>,
  options?: { maxAttempts?: number; beforeHold?: (tx: TxLike) => Promise<boolean>; abortedResult?: T },
): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? 5;
  const accounts = new Set(initialAccountIds.filter((id): id is string => typeof id === 'string' && id.length > 0));
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const held: ReadonlySet<string> = new Set(accounts);
    const needAccounts = (ids: ReadonlyArray<string | null | undefined>): never => {
      const missing = ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && !held.has(id));
      throw new MissingHeldAccountError(missing);
    };
    try {
      return await runTx(async (tx) => {
        if (options?.beforeHold && !(await options.beforeHold(tx))) {
          return options.abortedResult as T;
        }
        await holdAccounts(tx, [...held]);
        return fn(tx, held, needAccounts);
      });
    } catch (err) {
      if (isMissingHeldAccountError(err) && err.accountIds.length > 0 && attempt + 1 < maxAttempts) {
        for (const id of err.accountIds) accounts.add(id);
        continue;
      }
      throw err;
    }
  }
  throw new Error('Could not stabilize held accounts');
}

/**
 * Which of these tasks are there and open to this person now. For a write that holds the account and then the tasks: it
 * asked before it began, and a task may have been deleted or closed to them, or they may have been removed, while it
 * waited. An agent without a membership of its own reads as it does elsewhere (`fullWorkspaceViewSql`).
 */
export async function tasksStillOpen(tx: Tx, orgId: string, userId: string, taskIds: readonly string[]): Promise<Map<string, OpenTask>> {
  if (taskIds.length === 0) return new Map();
  const rows = await tx.select({
    id: tasks.id, created_by: tasks.created_by, assignee_id: tasks.assignee_id, project_deleted: projects.is_deleted, role: orgMembers.role,
  })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    .leftJoin(orgMembers, and(eq(orgMembers.org_id, tasks.org_id), eq(orgMembers.user_id, userId)))
    .where(and(
      inArray(tasks.id, [...taskIds]), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false),
      sql`COALESCE(${orgMembers.is_active}, ${fullWorkspaceViewSql(userId, sql`${orgId}`)})`,
      visibleTaskSql(userId),
    ));
  return new Map(rows.map(({ id, ...task }) => [id, task]));
}
