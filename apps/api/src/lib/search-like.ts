/**
 * `value` for a LIKE or ILIKE pattern, matching itself: LIKE's wildcards
 * (`%`, `_`) and its escape character (`\`, PostgreSQL's default) each get a
 * `\` before them. The caller adds any wildcards of its own around it.
 */
export function escapeSearchLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}
