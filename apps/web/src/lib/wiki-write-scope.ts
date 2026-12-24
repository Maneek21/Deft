import { canWriteMemoryScope } from '@deft/shared/memory-scope';

/**
 * The scopes the create form offers, in order. `space` is left out for
 * everyone until the form has a channel picker: it never sends `space_id`, so
 * the API refuses a space page from it every time (wiki.ts, "space_id is
 * required"). Of the rest, only what this person may write: a guest never
 * writes org memory (W2-AI-001, the rule the API enforces).
 */
export function newPageScopes(role: string | null | undefined): Array<'org' | 'user'> {
  return (['org', 'user'] as const).filter((scope) => canWriteMemoryScope(role, scope));
}

/**
 * The scope a new Knowledge page starts in: company (org) memory when this
 * person may write it, otherwise their own.
 */
export function defaultWikiScope(role: string | null | undefined): 'org' | 'user' {
  return canWriteMemoryScope(role, 'org') ? 'org' : 'user';
}
