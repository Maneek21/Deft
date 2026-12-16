/**
 * W2-AI-001: who may write which memory scope.
 *
 * Org memory (the org-scope wiki, decisions included) is team-wide: a guest
 * never writes it. Guests may still write their own (user) and space-scoped
 * pages. The API refuses the write with this rule and the web app hides the
 * action with the same rule, so the two cannot drift apart.
 */

/**
 * True when `role` is a guest's, for this rule only (a null or unknown role is
 * not a guest here). Not exported: people-visibility-sql.ts has an
 * `isGuestRole` of its own that treats any role but owner, admin and member as
 * a guest, and one name with two meanings invites the wrong import.
 */
function isGuestMemoryRole(role: string | null | undefined): boolean {
  return role === 'guest';
}

/** True when a viewer with `role` may create, edit, delete or reverse memory in `scope`. */
export function canWriteMemoryScope(role: string | null | undefined, scope: string | null | undefined): boolean {
  return !(scope === 'org' && isGuestMemoryRole(role));
}
