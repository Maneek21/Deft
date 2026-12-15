/**
 * W2-AI-001: who may write which memory scope.
 *
 * Org memory (the org-scope wiki, decisions included) is team-wide: a guest
 * never writes it. Guests may still write their own (user) and space-scoped
 * pages. The API refuses the write with this rule and the web app hides the
 * action with the same rule, so the two cannot drift apart.
 */

/** True when `role` is a guest's. */
export function isGuestRole(role: string | null | undefined): boolean {
  return role === 'guest';
}

/** True when a viewer with `role` may create, edit, delete or reverse memory in `scope`. */
export function canWriteMemoryScope(role: string | null | undefined, scope: string | null | undefined): boolean {
  return !(scope === 'org' && isGuestRole(role));
}
