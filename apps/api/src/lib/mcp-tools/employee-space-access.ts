import { and, eq, or } from 'drizzle-orm';
import { agentEmployees, spaceMembers, spaces } from '@deft/db/schema';
import { db } from '../db.js';
import { canonicalDeftyEmployeeCondition } from '../defty-identity.js';

type Executor = Pick<typeof db, 'select'>;

/**
 * Public spaces are visible across the org. Private and DM spaces require the
 * employee's shadow user to be an explicit member.
 *
 * Pass a transaction as `executor` to read inside it. With `lock`, the space
 * row is read FOR SHARE, so archiving the space, or adding, changing or
 * removing a membership in it, waits until that transaction ends.
 */
export async function employeeCanAccessSpace(
  employeeId: string,
  orgId: string,
  spaceId: string,
  options: { executor?: Executor; lock?: boolean } = {},
): Promise<boolean> {
  const executor = options.executor ?? db;
  const spaceQuery = executor
    .select({ type: spaces.type })
    .from(spaces)
    .where(
      and(
        eq(spaces.id, spaceId),
        eq(spaces.org_id, orgId),
        eq(spaces.is_archived, false),
      ),
    )
    .limit(1);
  const [space] = options.lock ? await spaceQuery.for('share') : await spaceQuery;

  if (!space) return false;
  if (space.type === 'public') return true;

  const [employee] = await executor
    .select({ user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(
      and(
        eq(agentEmployees.id, employeeId),
        eq(agentEmployees.org_id, orgId),
        eq(agentEmployees.is_active, true),
        // The canonical Defty system employee is soft-hidden (is_deleted=true)
        // by design; it is admitted on the same membership rule below. Any
        // other deleted employee stays denied.
        or(eq(agentEmployees.is_deleted, false), canonicalDeftyEmployeeCondition()),
      ),
    )
    .limit(1);
  if (!employee) return false;

  // Read without a row lock even with `lock`: every membership change takes
  // the space row FOR UPDATE (trigger app_private_defty_participant_guard), so
  // the space lock above already orders it, and a removal locks the membership
  // row before the space row, so locking it here as well could deadlock.
  const [membership] = await executor
    .select({ id: spaceMembers.id })
    .from(spaceMembers)
    .where(
      and(
        eq(spaceMembers.space_id, spaceId),
        eq(spaceMembers.user_id, employee.user_id),
      ),
    )
    .limit(1);

  return Boolean(membership);
}
