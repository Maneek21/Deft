import { logCapacityProfile } from './log-metadata.js';
import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import {
  agentEmployees,
  DEFAULT_NOTIFICATION_PREFERENCES,
  notifications,
  orgMembers,
  spaceMembers,
  users,
  type UserNotificationPreferences,
} from '@deft/db/schema';
import { db } from './db.js';
import { syncNotificationToAttention, syncNotificationsToAttention } from './attention.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { noticeHidesTaskFrom, noticeMayNameTask } from './native-mention-visibility.js';
import { isDoNotDisturb } from './do-not-disturb.js';

type NotificationChannel = keyof UserNotificationPreferences['channels'];
type NotificationInsert = typeof notifications.$inferInsert;

export type NotificationPolicyOptions = {
  channel?: NotificationChannel | null;
  spaceId?: string | null;
  isMention?: boolean;
  respectDnd?: boolean;
  /**
   * The person is named directly (a native @mention): a muted room, or one set
   * to "nothing", still tells them. They must still be in the room.
   */
  directTag?: boolean;
  bypassUserPreferences?: boolean;
  /**
   * Use for delivery paths backed by a database uniqueness invariant. A
   * duplicate becomes a null result so callers can suppress duplicate emits.
   */
  onConflictDoNothing?: boolean;
};

export type NotificationPolicyDecision = {
  allowed: boolean;
  reason:
    | 'allowed'
    | 'recipient_not_found'
    | 'do_not_disturb'
    | 'channel_disabled'
    | 'not_space_member'
    | 'space_muted'
    | 'space_mentions_only';
  channel: NotificationChannel | null;
};

function normalizePreferences(value: unknown): UserNotificationPreferences {
  const candidate = value as Partial<UserNotificationPreferences> | null | undefined;
  return {
    keywords: Array.isArray(candidate?.keywords)
      ? candidate.keywords.filter((keyword): keyword is string => typeof keyword === 'string')
      : [],
    channels: {
      chat: candidate?.channels?.chat ?? DEFAULT_NOTIFICATION_PREFERENCES.channels.chat,
      tasks: candidate?.channels?.tasks ?? DEFAULT_NOTIFICATION_PREFERENCES.channels.tasks,
      approvals:
        candidate?.channels?.approvals ??
        DEFAULT_NOTIFICATION_PREFERENCES.channels.approvals,
      calendar:
        candidate?.channels?.calendar ??
        DEFAULT_NOTIFICATION_PREFERENCES.channels.calendar,
      agents: candidate?.channels?.agents ?? DEFAULT_NOTIFICATION_PREFERENCES.channels.agents,
    },
    push: {
      ...DEFAULT_NOTIFICATION_PREFERENCES.push,
      ...(candidate?.push ?? {}),
      quiet_hours: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.push.quiet_hours,
        ...(candidate?.push?.quiet_hours ?? {}),
      },
    },
  };
}

export function notificationChannelForType(
  type: string,
): NotificationChannel | null {
  switch (type) {
    case 'mention':
    case 'message':
    case 'huddle_started':
      return 'chat';
    case 'task':
    case 'task_assigned':
    case 'task_updated':
    case 'blocked':
    case 'workload_imbalance':
      return 'tasks';
    case 'reminder':
      return 'calendar';
    case 'agent_suggestion':
    case 'skill_update_available':
      return 'agents';
    default:
      return null;
  }
}

function spaceLevelAllowsNotification(
  level: string | null | undefined,
  isMention: boolean,
): boolean {
  if (level === 'nothing') return false;
  if (level === 'mentions') return isMention;
  return true;
}

/**
 * Whoever was removed from the workspace may still be named somewhere, for example on a task: nothing is stored for them.
 * An agent that works counts as being in it, with a membership of its own or not.
 */
const memberOf = (orgIds: string[]) => and(eq(orgMembers.user_id, users.id), inArray(orgMembers.org_id, orgIds), eq(orgMembers.is_active, true));
const agentOf = (orgIds: string[]) => and(eq(agentEmployees.user_id, users.id), inArray(agentEmployees.org_id, orgIds), eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false));
const inWorkspace = or(isNotNull(orgMembers.id), isNotNull(agentEmployees.id));

export async function explainNotificationPolicy(
  values: Pick<NotificationInsert, 'org_id' | 'user_id' | 'type'>,
  options: NotificationPolicyOptions = {},
  executor: Pick<typeof db, 'select'> = db,
): Promise<NotificationPolicyDecision> {
  const inferredChannel =
    options.channel === undefined
      ? notificationChannelForType(String(values.type))
      : options.channel;

  const [recipient] = await executor
    .select({
      notification_preferences: users.notification_preferences,
      status_text: users.status_text,
      status_expires_at: users.status_expires_at,
    })
    .from(users)
    .leftJoin(orgMembers, memberOf([values.org_id]))
    .leftJoin(agentEmployees, agentOf([values.org_id]))
    .where(and(eq(users.id, values.user_id), inWorkspace))
    .limit(1);

  if (!recipient) {
    return { allowed: false, reason: 'recipient_not_found', channel: inferredChannel ?? null };
  }

  if (options.respectDnd && isDoNotDisturb(recipient.status_text, recipient.status_expires_at)) {
    return { allowed: false, reason: 'do_not_disturb', channel: inferredChannel ?? null };
  }

  if (inferredChannel && !options.bypassUserPreferences) {
    const preferences = normalizePreferences(recipient.notification_preferences);
    if (preferences.channels[inferredChannel] === false) {
      return { allowed: false, reason: 'channel_disabled', channel: inferredChannel };
    }
  }

  if (options.spaceId) {
    const [membership] = await executor
      .select({
        is_muted: spaceMembers.is_muted,
        notification_level: spaceMembers.notification_level,
      })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.space_id, options.spaceId),
          eq(spaceMembers.user_id, values.user_id),
        ),
      )
      .limit(1);

    if (!membership) {
      return { allowed: false, reason: 'not_space_member', channel: inferredChannel ?? null };
    }
    if (membership.is_muted && !options.directTag) {
      return { allowed: false, reason: 'space_muted', channel: inferredChannel ?? null };
    }
    if (!options.directTag && !spaceLevelAllowsNotification(membership.notification_level, !!options.isMention)) {
      return { allowed: false, reason: 'space_mentions_only', channel: inferredChannel ?? null };
    }
  }

  return { allowed: true, reason: 'allowed', channel: inferredChannel ?? null };
}

export async function shouldCreateNotification(
  values: Pick<NotificationInsert, 'org_id' | 'user_id' | 'type'>,
  options: NotificationPolicyOptions = {},
): Promise<boolean> {
  const decision = await explainNotificationPolicy(values, options);
  return decision.allowed;
}

/**
 * Creates the notification when the recipient's policy allows it, and
 * projects it to attention. With `executor` (the caller's transaction), the
 * policy reads and the insert run on it, on one connection, and nothing is
 * projected: the projection opens a transaction of its own, so the caller
 * runs syncNotificationToAttention after its commit.
 */
export async function createNotificationIfAllowed(
  values: NotificationInsert,
  options: NotificationPolicyOptions = {},
  executor?: Pick<typeof db, 'select' | 'insert'>,
): Promise<typeof notifications.$inferSelect | null> {
  const decision = await explainNotificationPolicy(values, options, executor ?? db);
  if (!decision.allowed) return null;
  // A guest is never told about a task they may not see (task-visibility.ts).
  if (await noticeHidesTaskFrom(values, executor ?? db)) return null;

  const existingMetadata =
    values.metadata && typeof values.metadata === 'object' && !Array.isArray(values.metadata)
      ? values.metadata as Record<string, unknown>
      : {};
  const insert = (executor ?? db).insert(notifications).values({
    ...values,
    metadata: {
      ...existingMetadata,
      delivery_policy: {
        status: 'delivered',
        reason: decision.reason,
        channel: decision.channel,
        evaluated_at: new Date().toISOString(),
      },
    },
  });
  const [notification] = options.onConflictDoNothing
    ? await insert.onConflictDoNothing().returning()
    : await insert.returning();
  if (notification && !executor) {
    await syncNotificationToAttention(notification).catch((error) => {
      console.warn('[notification-policy] Attention dual-write failed');
    });
  }
  return notification ?? null;
}

/** Of `values`, those whose recipients' policy allows them, read once for all: as they are to be stored. */
export async function allowedNotifications(
  values: NotificationInsert[],
  options: NotificationPolicyOptions = {},
  executor: Pick<typeof db, 'select'> = db,
): Promise<NotificationInsert[]> {
  if (values.length === 0) return [];
  const first = values[0]!;

  const inferredChannel = options.channel === undefined
    ? notificationChannelForType(String(first.type))
    : options.channel;
  const userIds = Array.from(new Set(values.map((value) => value.user_id)));
  const orgIds = Array.from(new Set(values.map((value) => value.org_id)));
  const recipients = await executor
    .select({
      id: users.id,
      member_of: orgMembers.org_id,
      agent_of: agentEmployees.org_id,
      notification_preferences: users.notification_preferences,
      status_text: users.status_text,
      status_expires_at: users.status_expires_at,
      is_muted: spaceMembers.is_muted,
      notification_level: spaceMembers.notification_level,
    })
    .from(users)
    .leftJoin(orgMembers, memberOf(orgIds))
    .leftJoin(agentEmployees, agentOf(orgIds))
    .leftJoin(
      spaceMembers,
      options.spaceId
        ? and(eq(spaceMembers.user_id, users.id), eq(spaceMembers.space_id, options.spaceId))
        : eq(spaceMembers.user_id, sqlNeverMatches()),
    )
    .where(and(inArray(users.id, userIds), inWorkspace));
  const recipientById = new Map(recipients.flatMap((recipient) => [recipient.member_of, recipient.agent_of].map((org) => [`${org} ${recipient.id}`, recipient] as const)));
  const evaluatedAt = new Date().toISOString();

  // A guest is never told about a task they may not see (task-visibility.ts).
  // Only notifications that may name a task pay for the check.
  const hidesTask = new Set<NotificationInsert>();
  for (const value of values) {
    if (noticeMayNameTask(value.metadata, value.link) && await noticeHidesTaskFrom(value, executor)) hidesTask.add(value);
  }
  return values.flatMap((value) => {
    if (hidesTask.has(value)) return [];
    const recipient = recipientById.get(`${value.org_id} ${value.user_id}`);
    if (!recipient) return [];
    if (options.respectDnd && isDoNotDisturb(recipient.status_text, recipient.status_expires_at)) return [];
    if (inferredChannel && !options.bypassUserPreferences) {
      const preferences = normalizePreferences(recipient.notification_preferences);
      if (preferences.channels[inferredChannel] === false) return [];
    }
    if (options.spaceId) {
      if (recipient.is_muted === null || recipient.is_muted === undefined) return [];
      if (recipient.is_muted && !options.directTag) return [];
      if (!options.directTag && !spaceLevelAllowsNotification(recipient.notification_level, !!options.isMention)) return [];
    }
    const existingMetadata = value.metadata && typeof value.metadata === 'object' && !Array.isArray(value.metadata)
      ? value.metadata as Record<string, unknown>
      : {};
    return [{
      ...value,
      metadata: {
        ...existingMetadata,
        delivery_policy: { status: 'delivered', reason: 'allowed', channel: inferredChannel ?? null, evaluated_at: evaluatedAt },
      },
    }];
  });
}

/**
 * Apply one shared policy context to many recipients with a single policy
 * read and a single insert. With `executor` (the caller's transaction) the
 * reads, the insert and the queued projection to attention are all part of it.
 */
export async function createNotificationsIfAllowed(
  values: NotificationInsert[],
  options: NotificationPolicyOptions = {},
  executor?: Pick<typeof db, 'select' | 'insert' | 'execute'>,
): Promise<Array<typeof notifications.$inferSelect>> {
  if (values.length === 0) return [];
  const traceEnabled = process.env.DEFT_CAPACITY_TRACE === '1';
  const startedAt = performance.now();
  const allowed = await allowedNotifications(values, options, executor);
  const policyReadAt = performance.now();

  if (allowed.length === 0) {
    if (traceEnabled) {
      console.info(logCapacityProfile('notification_fanout', {
        requested: values.length,
        allowed: 0,
        policy_read_ms: Math.round((policyReadAt - startedAt) * 10) / 10,
        notification_insert_ms: 0,
        attention_sync_ms: 0,
        total_ms: Math.round((performance.now() - startedAt) * 10) / 10,
      }));
    }
    return [];
  }
  const insert = (executor ?? db).insert(notifications).values(allowed);
  const inserted = options.onConflictDoNothing ? await insert.onConflictDoNothing().returning() : await insert.returning();
  const insertedAt = performance.now();
  const byOrg = new Map<string, Array<typeof notifications.$inferSelect>>();
  for (const notification of inserted) {
    const group = byOrg.get(notification.org_id) ?? [];
    group.push(notification);
    byOrg.set(notification.org_id, group);
  }
  let attentionMode = 'queued';
  for (const [orgId, orgNotifications] of byOrg) {
    try {
      await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, 'notification-attention-sync', {
        orgId,
        notificationIds: orgNotifications.map((notification) => notification.id),
        enqueuedAt: new Date().toISOString(),
      }, { maxAttempts: 5, executor });
    } catch (error) {
      // The caller's transaction is void now, and its notices with it.
      if (executor) throw error;
      attentionMode = 'synchronous_fallback';
      console.warn('[notification-policy] Attention queue insert failed; projecting synchronously');
      await syncNotificationsToAttention(orgNotifications);
    }
  }
  const attentionQueuedAt = performance.now();
  if (traceEnabled) {
    console.info(logCapacityProfile('notification_fanout', {
      requested: values.length,
      allowed: inserted.length,
      policy_read_ms: Math.round((policyReadAt - startedAt) * 10) / 10,
      notification_insert_ms: Math.round((insertedAt - policyReadAt) * 10) / 10,
      attention_enqueue_ms: Math.round((attentionQueuedAt - insertedAt) * 10) / 10,
      attention_mode: attentionMode,
      total_ms: Math.round((attentionQueuedAt - startedAt) * 10) / 10
    }));
  }
  return inserted;
}

// Drizzle requires an expression for a LEFT JOIN even when no space policy is
// requested. A false text comparison keeps the join empty in that uncommon path.
function sqlNeverMatches() {
  return '__deft_no_space__';
}
