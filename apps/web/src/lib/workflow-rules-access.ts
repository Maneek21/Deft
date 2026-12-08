/**
 * Who is offered the Task rules write controls (New task rule, Active/Paused,
 * Delete): an owner or admin only. A rule acts on every task in the
 * workspace, so the API refuses everyone else's rule writes
 * (routes/workflows.ts, requireOrgAdmin). Nothing is offered until the role is
 * known.
 */
export function canWriteWorkflowRules(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

/** What someone who reads the Task rules page but cannot change a rule is told. */
export const WORKFLOW_RULES_READ_ONLY_REASON = 'Only workspace owners and admins can create, change or delete task rules.';

/**
 * The line a member or a guest reads in place of the write controls. Nothing
 * for an owner or admin, and nothing while the role is not known yet.
 */
export function workflowRulesReadOnlyReason(role: string | null | undefined): string | null {
  if (!role || canWriteWorkflowRules(role)) return null;
  return WORKFLOW_RULES_READ_ONLY_REASON;
}
