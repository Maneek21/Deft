import { and, eq, notInArray, sql } from 'drizzle-orm';
import { orgMembers, spaceMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { INBOX_THROUGH_DO_NOT_DISTURB } from './do-not-disturb.js';
import { keywordSearchText, matchedKeyword, type KeywordPatterns } from './keyword-text.js';

export { keywordSearchText, matchedKeyword, type KeywordPatterns };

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

/**
 * Keyword alerts (Settings → Profile → Keyword alerts): a new message in a
 * channel (a public or private room, or a thread reply in one) tells each
 * member of that room who saved a keyword the message holds, as a whole word,
 * any letter case. One alert per message, like a mention: needs-you in the
 * Inbox with the message's text, and a phone alert under the chat alert rules.
 *
 * Nobody in `excludeUserIds` hears of it: the sender, whoever is told about
 * this message another way (the people @mentioned in it and, for a reply, the
 * parent's author). `noticeId` names each person's one notice of it, so
 * running this again tells nobody twice. `content` is what is searched, `body`
 * what the alert shows. A
 * direct or group message tells everyone in it already, so it is skipped.
 * Only active human members of the room are told, so only people who can
 * read the message; the notification policy decides the rest as it does for
 * a mention: do-not-disturb, a muted room, chat alerts turned off.
 *
 * Returns everyone whose keyword matched, told or not, so the caller leaves
 * them out of the message's other notices: one alert per message. That holds
 * for an alert that could not be made too: the next attempt makes it.
 */
export async function notifyKeywordWatchers(input: {
  orgId: string;
  spaceId: string;
  space: { type: string; name: string };
  messageId: string;
  parentId: string | null;
  senderName: string | null | undefined;
  content: string;
  body: string | null;
  excludeUserIds: Iterable<string>;
  noticeId: (userId: string) => string;
  /** One person's alert could not be made; the others are. */
  onFailure: () => void;
}): Promise<Set<string>> {
  const matched = new Set<string>();
  const { space, body } = input;
  if (space.type !== 'public' && space.type !== 'private') return matched;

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
      notInArray(users.id, [...new Set(input.excludeUserIds)]),
      // Only people with keywords saved (savedKeywords' rule: a list in their
      // preferences wins, even empty; else the older field), so a large room
      // reads only its few watchers.
      sql`(CASE WHEN jsonb_typeof(${users.notification_preferences}->'keywords') = 'array'
        THEN jsonb_array_length(${users.notification_preferences}->'keywords') > 0
        ELSE coalesce(cardinality(${users.notification_keywords}), 0) > 0 END)`,
    ));
  if (watchers.length === 0) return matched;
  const text = keywordSearchText(input.content);
  const name = input.senderName || 'Someone';
  const link = input.parentId
    ? `/chat?space=${encodeURIComponent(input.spaceId)}&message=${encodeURIComponent(input.messageId)}&thread=${encodeURIComponent(input.parentId)}`
    : `/chat?space=${encodeURIComponent(input.spaceId)}&message=${encodeURIComponent(input.messageId)}`;
  const created = [];
  const patterns: KeywordPatterns = new Map();
  const hits: Array<{ userId: string; keyword: string }> = [];
  for (const watcher of watchers) {
    const keyword = matchedKeyword(text, savedKeywords(watcher.preferences, watcher.legacy), patterns);
    if (!keyword) continue;
    matched.add(watcher.user_id);
    hits.push({ userId: watcher.user_id, keyword });
  }
  for (let i = 0; i < hits.length; i += 6) {
    const chunk = hits.slice(i, i + 6);
    const results = await Promise.all(chunk.map(async ({ userId, keyword }) => {
      try {
        return await createNotificationIfAllowed({
          id: input.noticeId(userId),
          org_id: input.orgId,
          user_id: userId,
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
        }, { channel: 'chat', spaceId: input.spaceId, isMention: true, onConflictDoNothing: true, ...INBOX_THROUGH_DO_NOT_DISTURB });
      } catch {
        input.onFailure();
        return null;
      }
    }));
    for (const notification of results) if (notification) created.push(notification);
  }
  await emitVisibleNotifications(created).catch(() => console.error('[keyword-alerts] keyword alerts could not be sent'));
  return matched;
}
