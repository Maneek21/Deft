import { and, eq, notInArray, sql } from 'drizzle-orm';
import { messages, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { INBOX_THROUGH_DO_NOT_DISTURB } from './do-not-disturb.js';
import { toPlainText } from './plain-text.js';

/**
 * A keyword is matched as a whole word or phrase: not inside a longer word,
 * any letter case. A vowel sign or accent (\p{M}) is part of its word, so in
 * Hindi "क" is not found inside "किताब". Text and keywords are compared in one
 * Unicode form (NFC), so an accent matches however it was typed.
 */
const WORD = '[\\p{L}\\p{M}\\p{N}_]';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The person's saved keywords, from either place the settings page writes them. */
export function savedKeywords(preferences: unknown, legacy: readonly string[] | null | undefined): string[] {
  const fromPreferences = preferences && typeof preferences === 'object' && !Array.isArray(preferences)
    ? (preferences as { keywords?: unknown }).keywords : undefined;
  const list = Array.isArray(fromPreferences) ? fromPreferences : (legacy ?? []);
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const value of list) {
    if (typeof value !== 'string') continue;
    const keyword = value.replace(/\s+/g, ' ').trim();
    if (!keyword || seen.has(keyword.toLocaleLowerCase())) continue;
    seen.add(keyword.toLocaleLowerCase());
    keywords.push(keyword);
  }
  return keywords.slice(0, 30);
}

// A mention in any of the forms a message stores it: its name is who was
// tagged, not a word anyone wrote, so it is no keyword. Each form's length is
// bounded, so a long run of broken mentions is read in linear time.
const LEGACY_MENTION = /<@[^|>\s]{1,80}\|[^>]{0,200}>|&lt;@[^|&\s]{1,80}\|[^\n]{0,200}?&gt;/g;
// A mention span (older `data-mention-uuid`, or the chat composer's `data-deft-ref-kind` chip).
const MENTION_SPAN = /<span\b[^>]{0,500}\bdata-(?:mention-uuid|deft-ref-kind)\b[^>]{0,500}>[^<]{0,200}<\/span>/gi;
const NATIVE_TOKEN = /\[\[deft:[a-z_]{1,20}:[^\]]{0,300}\]\]/g;
// A word written as `@word` is a tag (a group's handle, @here, a name), not a
// keyword. An email address (letters before the "@") stays text.
const AT_TAG = /(^|[^\p{L}\p{N}_.@])@[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu;
// An emoji's text or picture form (U+FE0E, U+FE0F) changes how it looks, not what it is.
const PRESENTATION = /[\uFE0E\uFE0F]/g;

/** The text a keyword is looked for in: the message as read, without markup or mentions. */
export function keywordSearchText(content: string): string {
  const withoutMentions = content.replace(LEGACY_MENTION, ' ').replace(MENTION_SPAN, ' ');
  return toPlainText(withoutMentions).replace(NATIVE_TOKEN, ' ').replace(AT_TAG, '$1 ').normalize('NFC');
}

/**
 * The message's text as the alert's Inbox row stores it: plain text (as the
 * room notice it replaces stores it), at most 200 characters, never half an
 * emoji, written as HTML text since the Inbox reads a body as HTML once.
 */
export function inboxText(content: string): string {
  const plain = toPlainText(content);
  let end = Math.min(plain.length, 200);
  if (end < plain.length && /[\uD800-\uDBFF]/.test(plain[end - 1] ?? '')) end -= 1;
  return plain.slice(0, end).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** One message's keyword patterns: each distinct keyword is compiled once, however many people saved it. */
export type KeywordPatterns = Map<string, RegExp | null>;

function keywordPattern(keyword: string, patterns: KeywordPatterns): RegExp | null {
  const key = keyword.normalize('NFC').replace(PRESENTATION, '').toLocaleLowerCase();
  let pattern = patterns.get(key);
  if (pattern === undefined) {
    const words = keyword.normalize('NFC').replace(PRESENTATION, '').trim().split(/\s+/).filter(Boolean).map(escapeRegExp);
    pattern = words.length === 0 ? null : new RegExp(`(?<!${WORD})${words.join('\\s+')}(?!${WORD})`, 'iu');
    patterns.set(key, pattern);
  }
  return pattern;
}

/** The first of `keywords` that `text` holds as a whole word or phrase, any letter case; null for none. */
export function matchedKeyword(text: string, keywords: readonly string[], patterns: KeywordPatterns = new Map()): string | null {
  const searched = text.normalize('NFC').replace(PRESENTATION, '');
  for (const keyword of keywords) {
    if (keywordPattern(keyword, patterns)?.test(searched)) return keyword;
  }
  return null;
}

/**
 * Keyword alerts (Settings → Profile → Keyword alerts): a new message in a
 * channel (a public or private room, or a thread reply in one) tells each
 * member of that room who saved a keyword the message holds, as a whole word,
 * any letter case. One alert per message, like a mention: needs-you in the
 * Inbox with the message's text, and a phone alert under the chat alert rules.
 *
 * Nobody hears about their own message, and nobody already told about this
 * message another way: anyone in `excludeUserIds` (the people @mentioned in
 * it) and, for a reply, the parent's author (who has their own notice). A
 * direct or group message tells everyone in it already, so it is skipped.
 * Only active human members of the room are told, so only people who can
 * read the message; the notification policy decides the rest as it does for
 * a mention: do-not-disturb, a muted room, chat alerts turned off.
 *
 * Returns everyone whose keyword matched, told or not, so the caller leaves
 * them out of the message's other notices: one alert per message.
 */
export async function notifyKeywordWatchers(input: {
  orgId: string;
  spaceId: string;
  messageId: string;
  parentId: string | null;
  senderId: string;
  senderName: string | null | undefined;
  content: string;
  excludeUserIds: Iterable<string>;
}): Promise<Set<string>> {
  const matched = new Set<string>();
  const [space] = await db.select({ type: spaces.type, name: spaces.name }).from(spaces)
    .where(and(eq(spaces.id, input.spaceId), eq(spaces.org_id, input.orgId))).limit(1);
  if (!space || (space.type !== 'public' && space.type !== 'private')) return matched;

  const excluded = new Set([input.senderId, ...input.excludeUserIds]);
  if (input.parentId) {
    const [parent] = await db.select({ user_id: messages.user_id }).from(messages)
      .where(and(eq(messages.id, input.parentId), eq(messages.org_id, input.orgId))).limit(1);
    if (parent) excluded.add(parent.user_id);
  }

  const watchers = await db.select({
    user_id: users.id,
    preferences: users.notification_preferences,
    legacy: users.notification_keywords,
  }).from(spaceMembers)
    .innerJoin(users, eq(users.id, spaceMembers.user_id))
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, input.orgId), eq(orgMembers.is_active, true)))
    .where(and(
      eq(spaceMembers.space_id, input.spaceId),
      eq(users.kind, 'human'),
      eq(users.is_agent, false),
      notInArray(users.id, [...excluded]),
      // Only people with keywords saved (savedKeywords' rule: a list in their
      // preferences wins, even empty; else the older field), so a large room
      // reads only its few watchers.
      sql`(CASE WHEN jsonb_typeof(${users.notification_preferences}->'keywords') = 'array'
        THEN jsonb_array_length(${users.notification_preferences}->'keywords') > 0
        ELSE coalesce(cardinality(${users.notification_keywords}), 0) > 0 END)`,
    ));
  if (watchers.length === 0) return matched;
  const text = keywordSearchText(input.content);
  const body = inboxText(input.content);
  const name = input.senderName || 'Someone';
  const link = input.parentId
    ? `/chat?space=${encodeURIComponent(input.spaceId)}&message=${encodeURIComponent(input.messageId)}&thread=${encodeURIComponent(input.parentId)}`
    : `/chat?space=${encodeURIComponent(input.spaceId)}&message=${encodeURIComponent(input.messageId)}`;
  const created = [];
  const patterns: KeywordPatterns = new Map();
  for (const watcher of watchers) {
    const keyword = matchedKeyword(text, savedKeywords(watcher.preferences, watcher.legacy), patterns);
    if (!keyword) continue;
    try {
      const notification = await createNotificationIfAllowed({
        org_id: input.orgId,
        user_id: watcher.user_id,
        type: 'mention',
        title: `${name} said "${keyword}" in #${space.name}`,
        body,
        link,
        metadata: {
          message_id: input.messageId,
          space_id: input.spaceId,
          keyword_alert: true,
          attention_dedupe_key: `mention:${input.messageId}`,
        },
        // Do Not Disturb as for a tag: the Inbox item is made, only the browser alert is held (do-not-disturb.ts).
        // Unlike a tag, a muted room stays silent.
      }, { channel: 'chat', spaceId: input.spaceId, isMention: true, ...INBOX_THROUGH_DO_NOT_DISTURB });
      // Told, or held back by their own settings: either way not told again by the room or thread notice.
      // An alert that failed to be made leaves them to that notice instead.
      matched.add(watcher.user_id);
      if (notification) created.push(notification);
    } catch {
      console.error('[keyword-alerts] a keyword alert could not be created');
    }
  }
  await emitVisibleNotifications(created).catch(() => console.error('[keyword-alerts] keyword alerts could not be sent'));
  return matched;
}
