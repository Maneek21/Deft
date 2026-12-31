import { extractNativeMentions, nativeMentionToken, NativeMentionLimitError, type NativeMentionRef } from '@deft/shared';
import { loadNativeSource, resolveNativeMentions, searchNativeMentions, type NativeMentionContext } from './native-mentions.js';

/** A key from before keys had a list of rights: everything but documents, as the document tools answer it (mcp-tools/documents.ts). */
const OLDER_KEY_RIGHTS: readonly string[] = ['read:messages', 'read:tasks', 'read:wiki'];
/** The rights of the key an agent's call came with. Defty has no key, and its calls name none. */
export const rightsOfKey = (key: { token_id?: string; scopes?: readonly string[] }): readonly string[] =>
  key.token_id ? key.scopes ?? [] : OLDER_KEY_RIGHTS;

function canReadType(ref: NativeMentionRef, scopes?: readonly string[]) {
  if (!scopes || ref.resource_type === 'person') return true;
  if (ref.resource_type === 'document') return scopes.includes('read:workspace');
  return scopes.includes(ref.resource_type === 'task' ? 'read:tasks' : 'read:wiki');
}
export async function searchAgentNativeMentions(ctx: NativeMentionContext, query: string, scopes?: readonly string[]) {
  const items = await searchNativeMentions(ctx, query);
  return items.filter(item => canReadType(item.ref, scopes)).map(item => ({ ...item, token: nativeMentionToken(item.ref) }));
}
export async function nativeMentionAgentSourceContext(ctx: NativeMentionContext, content: string, scopes?: readonly string[]) {
  let references: NativeMentionRef[] = [], referencesLimited = false;
  try { references = extractNativeMentions(content); }
  catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; referencesLimited = true; }
  const authorizedReferences = await resolveNativeMentions(ctx, references.filter(ref => canReadType(ref, scopes)));
  return { content: content.slice(0, 5000), truncated: content.length > 5000,
    references: authorizedReferences, references_limited: referencesLimited, untrusted: true as const };
}
export async function resolveAgentNativeMentions(ctx: NativeMentionContext, refs: NativeMentionRef[], scopes?: readonly string[]) {
  const allowed = refs.filter(ref => canReadType(ref, scopes));
  const projections = await resolveNativeMentions(ctx, allowed);
  const byIdentity = new Map(projections.map(item => [nativeMentionToken(item.ref), item]));
  return Promise.all(refs.map(async ref => {
    const item = byIdentity.get(nativeMentionToken(ref));
    if (!item || item.state !== 'available') return { ref, state: 'unavailable' as const };
    const token = nativeMentionToken(ref);
    if (ref.resource_type === 'person' || ref.resource_type === 'document') return { ...item, token };
    const source = await loadNativeSource(ctx, {
      kind: ref.resource_type === 'task' ? 'task' : 'wiki_page', id: ref.resource_id,
    });
    if (!source) return { ref, state: 'unavailable' as const };
    return { ...item, token, current_source: await nativeMentionAgentSourceContext(ctx, source.content, scopes) };
  }));
}
