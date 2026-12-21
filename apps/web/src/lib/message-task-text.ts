import { nativeMentionChipsToTokens, nativeMentionKey, nativeMentionTextRefs, nativeMentionTokensToText, type NativeMentionRef } from '@deft/shared';
import { taskDescriptionHtml } from '@deft/shared/rich-text';
import { htmlToText } from './strip-html';

/**
 * A chat message as the words of a new task: no markup, its line breaks kept, and each mention by the name that `label`
 * gives. Files stay with the message, which the task links to.
 */
export async function messageTaskText(content: string, label: (ref: NativeMentionRef) => Promise<string | null | undefined>): Promise<{ title: string; text: string }> {
  // `<@id|Name>` is how older messages and agents mention a person.
  const written = nativeMentionChipsToTokens(content).replace(/<@[^|>]*\|([^>]+)>/g, '@$1').replace(/<@[^>]*>|\[\[file:[^\]]+\]\]/g, '');
  const plain = htmlToText(taskDescriptionHtml(written), { blockSeparator: '\n' });
  const names = new Map(await Promise.all(nativeMentionTextRefs(plain).map(async (ref) => [nativeMentionKey(ref), await label(ref).catch(() => null)] as const)));
  const text = nativeMentionTokensToText(plain, (ref) => names.get(nativeMentionKey(ref))).split('\n').map((line) => line.trim()).filter(Boolean).join('\n');

  let title = text.replace(/\*\*|__|~~|`|^#+\s/gm, '').replace(/\s+/g, ' ').trim();
  const sentenceEnd = title.search(/[.!?](\s|$)/);
  if (sentenceEnd > 0 && sentenceEnd < 80) title = title.slice(0, sentenceEnd + 1);
  else if (title.length > 80) title = `${title.slice(0, title.lastIndexOf(' ', 80)) || title.slice(0, 80)}...`;
  return { title: title || 'New task', text };
}
