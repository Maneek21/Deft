import { canWriteMemoryScope } from '@deft/shared';

/**
 * The scope a new Knowledge page starts in: company (org) memory when this
 * person may write it, otherwise their own. A guest never writes org memory
 * (W2-AI-001, the rule the API enforces); `space` needs a channel the create
 * form does not ask for, so it is never the starting choice.
 */
export function defaultWikiScope(role: string | null | undefined): 'org' | 'user' {
  return canWriteMemoryScope(role, 'org') ? 'org' : 'user';
}
