import { formatMessageTime } from './time';

export type QuotedMessage = {
  userName: string;
  content: string;
};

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
    escapeHtmlText(quote.content),
    '</blockquote>',
  ].join('');
}
