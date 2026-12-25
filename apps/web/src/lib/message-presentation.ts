import { NativeMentionKindSchema, nativeMentionChipsToTokens, nativeMentionPlaceholder, type NativeMentionKind } from '@deft/shared/native-mentions';
import { stripHtml } from './strip-html';
import { formatMessageTime } from './time';

const QUOTED_LENGTH = 200;
const REFERENCE = new RegExp(`\\[\\[deft:(${NativeMentionKindSchema.options.join('|')}):([A-Za-z0-9][A-Za-z0-9._:-]{0,255})\\]\\]`);

/** `content`: plain words. A person, task or page named in them is its token: each reader's page asks for the name itself. */
export type QuotedMessage = {
  userName: string;
  content: string;
};

export type QuotePart = string | { kind: NativeMentionKind; id: string };

/** The words of a quote and what is named among them, in the order written. */
export function quoteParts(content: string): QuotePart[] {
  const pieces = content.split(REFERENCE);
  return pieces.flatMap((piece, i): QuotePart[] => (
    i % 3 === 0 ? (piece ? [piece] : []) : i % 3 === 1 ? [{ kind: piece as NativeMentionKind, id: pieces[i + 1]! }] : []
  ));
}

/** The start of a message, as a quote keeps it. */
export function quoteText(content: string): string {
  let room = QUOTED_LENGTH;
  let text = '';
  for (const part of quoteParts(stripHtml(nativeMentionChipsToTokens(content)))) {
    const shown = typeof part === 'string' ? part.slice(0, room) : nativeMentionPlaceholder(part.kind);
    if (room < shown.length || room <= 0) break;
    text += typeof part === 'string' ? shown : `[[deft:${part.kind}:${part.id}]]`;
    room -= shown.length;
  }
  return text;
}

function escapeHtmlText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return character;
    }
  });
}

/**
 * Only server-authored metadata may opt a chat row into system presentation.
 * User IDs, display names, glyphs, and message content are all user-controlled.
 */
export function isTrustedSystemMessage(metadata: unknown): boolean {
  return Boolean(
    metadata
    && typeof metadata === 'object'
    && !Array.isArray(metadata)
    && (metadata as Record<string, unknown>).kind === 'system_note',
  );
}

/** The same saved notice is read in different time zones. Older notes keep their fallback wording. */
export function localDeliveryTime(content: string, metadata: unknown): string {
  if (!isTrustedSystemMessage(metadata)) return content;
  const note = metadata as Record<string, unknown>;
  if (note.delivery_state !== 'limit' || typeof note.delivery_reset_at !== 'string') return content;
  const phrase = 'after the daily reset';
  const at = content.lastIndexOf(phrase);
  if (at < 0) return content;
  try {
    return content.slice(0, at) + 'at ' + formatMessageTime(note.delivery_reset_at) + content.slice(at + phrase.length);
  } catch {
    return content;
  }
}

/**
 * Serialize a quote from a fixed structure. Every user-controlled text node is
 * escaped before it is placed in markup.
 */
export function serializeQuotedMessage(quote: QuotedMessage): string {
  return [
    // A soft panel (.deft-quote, and .message-content blockquote where it is shown), never a bar on one edge.
    '<blockquote class="deft-quote" style="margin:0 0 8px 0">',
    '<strong>',
    escapeHtmlText(quote.userName),
    '</strong><br/>',
    // Inside a quote a reference tells nobody again.
    ...quoteParts(quote.content).map((part) => (typeof part === 'string' ? escapeHtmlText(part)
      : `<span data-deft-ref-kind="${part.kind}" data-deft-ref-id="${part.id}">${nativeMentionPlaceholder(part.kind)}</span>`)),
    '</blockquote>',
  ].join('');
}
