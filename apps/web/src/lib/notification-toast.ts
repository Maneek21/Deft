/**
 * In-app pop-ups for notifications that arrive while Deft is open (169): which arrivals pop up, what a pop-up says
 * and opens, and the stack of at most three. The (app) layout feeds it `notification:new`; the cards are
 * components/notification-toasts.tsx.
 *
 * The server only sends `notification:new` for a notification it made, after a channel's level, its mute and the
 * Inbox rules, so a muted channel or one set to "Nothing" never gets here. What is decided here is the alert part:
 * - Do Not Disturb holds the pop-up, as it holds the browser alert, unless the notification is critical (the
 *   server's own rule: api lib/web-push.ts sendAttentionDelivery, lib/attention.ts notificationPriority);
 * - never for this person's own message, and never for someone else's notification;
 * - not for a huddle, which has its own ring pop-up;
 * - not while the tab is hidden (the browser alert is for that), and not for a message in the room on screen.
 * The browser-alert switches and quiet hours are for browser and phone alerts; pop-ups, like the chat's own
 * toasts, do not follow them.
 */
import { attentionPreview } from './attention-preview';

/** How long a card stays before it fades, unless the pointer or keyboard focus is on it. */
export const NOTIFICATION_TOAST_MS = 6000;
/** Cards on screen at once; more collapse into "+N more". */
export const NOTIFICATION_TOAST_MAX = 3;
const TITLE_MAX = 120;
const BODY_MAX = 160;
/** The status Do Not Disturb sets (api lib/do-not-disturb.ts). */
const DO_NOT_DISTURB = 'Do Not Disturb';

/** `chat`: a chat message (a mention or a message), the only kind a phone's summary calls a message. */
export type NotificationToast = { id: string; title: string; body: string | null; href: string; chat?: boolean };
/** `moreNotChat`: how many of the "+N more" are not chat messages (a task, an approval, an alert). */
export type NotificationToastStack = { cards: NotificationToast[]; more: number; moreNotChat?: number };
export const EMPTY_NOTIFICATION_TOASTS: NotificationToastStack = Object.freeze({ cards: [], more: 0 }) as NotificationToastStack;

export type NotificationToastContext = {
  /** The signed-in person. */
  userId: string | null | undefined;
  doNotDisturb: boolean;
  /** Messages this person sent, as this page saw them arrive. */
  ownMessageIds: ReadonlySet<string>;
  /** The tab is shown (document.visibilityState is "visible"). */
  visible: boolean;
  /** The room whose messages are on screen, if any. */
  openRoomId: string | null;
  /**
   * Messages that arrived as top-level messages (not thread replies), as this page saw them arrive. A plain mention
   * names its message only in its link: one of these, in the room on screen, is already on screen.
   */
  topLevelMessageIds?: ReadonlySet<string>;
};

export function isDoNotDisturbStatus(statusText: string | null | undefined): boolean {
  return statusText === DO_NOT_DISTURB;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const cut = (value: string, max: number) => (value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`);

/** As the server reads it: the first of these keys with a value decides. */
function isCritical(metadata: Record<string, unknown>): boolean {
  for (const key of ['attention_priority', 'priority', 'urgency']) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim()) return value.trim() === 'critical';
  }
  return false;
}

/** An in-app path to open; anything else (another site, a script, nothing) opens the Inbox. */
export function notificationToastHref(link: unknown): string {
  if (typeof link !== 'string' || !link.startsWith('/') || link.startsWith('//') || link.startsWith('/\\')) return '/inbox';
  try {
    const base = 'https://deft.invalid';
    const parsed = new URL(link, base);
    if (parsed.origin !== base) return '/inbox';
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/inbox';
  }
}

/** A query value of a notification's link: the message it opens, its room, and the thread it opens it in. */
function linked(link: unknown, key: 'message' | 'space' | 'thread'): string | null {
  if (typeof link !== 'string') return null;
  try {
    return new URL(link, 'https://deft.invalid').searchParams.get(key) || null;
  } catch {
    return null;
  }
}

const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/**
 * The message a notification is about, where it says so: a room notice or thread reply names it in its metadata,
 * a native mention in its source. A plain chat mention names it only in its link, which opens that message.
 */
function namedMessage(metadata: Record<string, unknown>): string | null {
  const native = record(metadata.native_mention_source);
  return nonEmpty(metadata.message_id) ?? (native.kind === 'message' ? nonEmpty(native.id) : null);
}

/** The pop-up for an arriving notification, or null when it should not pop up. */
export function notificationToastFor(notification: unknown, context: NotificationToastContext): NotificationToast | null {
  if (!context.visible || !context.userId) return null;
  const value = record(notification);
  const id = typeof value.id === 'string' ? value.id : '';
  const title = text(value.title);
  if (!id || !title) return null;
  if (value.user_id !== context.userId) return null;
  if (value.type === 'huddle_started') return null;
  const metadata = record(value.metadata);
  const messageId = namedMessage(metadata);
  // A chat notice's link opens its message; another kind's (a reminder on a message, say) is not about a message
  // this person just sent.
  const chat = value.type === 'mention' || value.type === 'message';
  const ownId = messageId ?? (chat ? linked(value.link, 'message') : null);
  if (ownId && context.ownMessageIds.has(ownId)) return null;
  // The message itself is in the room on screen. A thread reply is not: its link opens a thread (thread=), or names
  // the parent rather than the reply. Only where the notification names its message: a link alone cannot tell.
  const spaceId = nonEmpty(metadata.space_id) ?? linked(value.link, 'space');
  if (context.openRoomId && spaceId === context.openRoomId && messageId && !linked(value.link, 'thread')
    && linked(value.link, 'message') === messageId) return null;
  // A chat notice that names its message only in its link (a plain mention): on screen when that message arrived
  // as a top-level message of the room on screen. A reply is not one, nor is a reminder (not a chat notice).
  const linkedMessage = linked(value.link, 'message');
  if (chat && !messageId && context.openRoomId && spaceId === context.openRoomId && linkedMessage && !linked(value.link, 'thread')
    && context.topLevelMessageIds?.has(linkedMessage)) return null;
  if (context.doNotDisturb && !isCritical(metadata)) return null;
  // A notice's body is stored as HTML (api lib/mention-preview-text.ts); shown as text, as the Inbox shows it.
  const body = attentionPreview(typeof value.body === 'string' ? value.body : null);
  return { id, title: cut(title, TITLE_MAX), body: body ? cut(body, BODY_MAX) : null, href: notificationToastHref(value.link), chat };
}

/** Newest first; past three, the oldest card leaves the screen and is counted in "+N more". */
export function addNotificationToast(stack: NotificationToastStack, toast: NotificationToast): NotificationToastStack {
  if (stack.cards.some((card) => card.id === toast.id)) return stack;
  const cards = [toast, ...stack.cards];
  const overflow = Math.max(0, cards.length - NOTIFICATION_TOAST_MAX);
  const moreNotChat = (stack.moreNotChat ?? 0) + cards.slice(NOTIFICATION_TOAST_MAX).filter((card) => !card.chat).length;
  return { cards: cards.slice(0, NOTIFICATION_TOAST_MAX), more: stack.more + overflow, ...(moreNotChat ? { moreNotChat } : {}) };
}

/** A card closed, opened or faded; the "+N more" count goes with the last card. */
export function dismissNotificationToast(stack: NotificationToastStack, id: string): NotificationToastStack {
  const cards = stack.cards.filter((card) => card.id !== id);
  if (cards.length === stack.cards.length) return stack;
  return cards.length === 0 ? EMPTY_NOTIFICATION_TOASTS : { cards, more: stack.more, ...(stack.moreNotChat ? { moreNotChat: stack.moreNotChat } : {}) };
}

/**
 * Below this width (a phone), one pop-up at a time (components/notification-toasts.tsx): a stack of them takes too much
 * of a small screen.
 */
export const NOTIFICATION_TOAST_PHONE_BELOW = 640;
/** Below this height (a phone on its side), one pop-up at a time too. */
export const NOTIFICATION_TOAST_SHORT_BELOW = 500;
/** The id of the one card that stands for several arrivals on a phone. */
export const NOTIFICATION_TOAST_SUMMARY_ID = 'notification-toast-summary';

/**
 * What a phone shows of the stack: nothing, the one card, or, for two or more, one card that says how many came and
 * opens the Inbox: "2 new messages" when every one of them is a chat message, else "2 new notifications" (a task,
 * an approval or an alert is not a message). The rest of the stack is kept as it is, for a wider screen.
 */
export function phoneNotificationToast(stack: NotificationToastStack): NotificationToast | null {
  const total = stack.cards.length + stack.more;
  if (total === 0) return null;
  if (total === 1 && stack.cards[0]) return stack.cards[0];
  const chat = stack.cards.every((card) => card.chat) && !stack.moreNotChat;
  return { id: NOTIFICATION_TOAST_SUMMARY_ID, title: `${total} new ${chat ? 'messages' : 'notifications'}`, body: null, href: '/inbox', chat };
}

/** Keeps the last `limit` ids: messages this person sent, notifications already shown. */
export function rememberRecent(ids: Set<string>, id: unknown, limit = 200): void {
  if (typeof id !== 'string' || !id) return;
  ids.delete(id);
  ids.add(id);
  while (ids.size > limit) ids.delete(ids.values().next().value as string);
}
