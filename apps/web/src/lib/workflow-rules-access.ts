/**
 * Who is offered the Task rules write controls (New task rule, Active/Paused,
 * Delete). Everyone but a guest: the API refuses a guest's rule writes
 * (routes/workflows.ts) and members keep theirs. Nothing is offered until the
 * role is known.
 */
export function canWriteWorkflowRules(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}
