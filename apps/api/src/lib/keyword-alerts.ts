import { and, eq, notInArray } from 'drizzle-orm';
import { messages, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { INBOX_THROUGH_DO_NOT_DISTURB } from './do-not-disturb.js';
import { toPlainText } from './plain-text.js';

/** A keyword is matched as a whole word or phrase: not inside a longer word, any letter case. */
const WORD = '[\\p{L}\\p{N}_]';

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

/** The text a keyword is looked for in: the message as read, without markup or mention tokens. */
export function keywordSearchText(content: string): string {
  return toPlainText(content).replace(/\[\[deft:[a-z_]+:[^\]]*\]\]/g, ' ');
}

/** The first of `keywords` that `text` holds as a whole word or phrase, any letter case; null for none. */
export function matchedKeyword(text: string, keywords: readonly string[]): string | null {
  for (const keyword of keywords) {
    const words = keyword.trim().split(/\s+/).filter(Boolean).map(escapeRegExp);
    if (words.length === 0) continue;
    const pattern = new RegExp(`(?<!${WORD})${words.join('\\s+')}(?!${WORD})`, 'iu');
    if (pattern.test(text)) return keyword;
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
    ));
  const text = keywordSearchText(input.content);
  const name = input.senderName || 'Someone';
  const link = input.parentId
    ? `/chat?space=${encodeURIComponent(input.spaceId)}&message=${encodeURIComponent(input.messageId)}&thread=${encodeURIComponent(input.parentId)}`
    : `/chat?space=${encodeURIComponent(input.spaceId)}&message=${encodeURIComponent(input.messageId)}`;
  const created = [];
  for (const watcher of watchers) {
    const keyword = matchedKeyword(text, savedKeywords(watcher.preferences, watcher.legacy));
    if (!keyword) continue;
    matched.add(watcher.user_id);
    try {
      const notification = await createNotificationIfAllowed({
        org_id: input.orgId,
        user_id: watcher.user_id,
        type: 'mention',
        title: `${name} said "${keyword}" in #${space.name}`,
        body: input.content.slice(0, 200),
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
      if (notification) created.push(notification);
    } catch {
      console.error('[keyword-alerts] a keyword alert could not be created');
    }
  }
  await emitVisibleNotifications(created).catch(() => console.error('[keyword-alerts] keyword alerts could not be sent'));
  return matched;
}
