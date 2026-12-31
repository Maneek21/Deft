/**
 * The one line under a question to a connected agent, and what it says now:
 * sent, being worked on, the agent's program is not running, its limit for
 * today is reached. What is true is read from the question's event, the agent
 * and its program every time, so a caller only asks to look again. The line is
 * gone once the agent has answered. It is Deft's own notice, under Defty's name
 * (thread-turns.ts), changed in place with the events every message has.
 */
import { isConversationMessageSql, isNotHiddenMessageSql } from './thread-turns.js';
import { and, eq, sql } from 'drizzle-orm';
import { agentChannelEvents, messages, notifications, users } from '@deft/db/schema';
import { agentOwnership, STILL_RUNNING_MS } from './agent-personal-program.js';
import { acceptedAutonomousEventSql, acceptedUntil, expiredAcceptedEventSql } from './agent-work-lease.js';
import { atDailyLimit, dailyLimitLine, nextDailyResetIso, tellAgentAdmins, openQuestion, questionToAnswer } from './agent-daily-limit.js';
import { db } from './db.js';
import type { ToolContext } from './mcp-tools/types.js';
import { ensureDeftyMembership } from './ensure-defty-membership.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { readableSpaceSql } from './space-visibility.js';
import { emitToUser, getIO } from '../socket.js';

export type DeliveryState = 'waiting' | 'checks_in' | 'working' | 'off' | 'limit' | 'paused' | 'stopped' | 'failed';
/** Where the answer comes: right here (a direct message), in this thread, or in the thread under a question asked in the room. */
export type AnswerPlace = 'here' | 'thread' | 'room';

/**
 * `personalOwner` is given for an agent that answers only its owner, since
 * nobody else can act on it: "you", a name or "its owner", as the readers may
 * read them, or null when there is no such person.
 */
export function deliveryLine(agent: string, state: DeliveryState, place: AnswerPlace, ownerOnly = false, personalOwner?: string | null): string {
  const manager = ownerOnly ? 'The workspace owner' : 'An owner or admin';
  const whoCan = (act: string) => personalOwner === undefined ? `${manager} can ${act} it.`
    : personalOwner === null ? `Its owner has left. ${manager} can take it over.` : `Only ${personalOwner} can ${act} it.`;
  switch (state) {
    case 'waiting': return `Sent to ${agent}.${place === 'here' ? '' : place === 'thread' ? ' The answer comes in this thread.' : ' The answer comes in a thread under the question.'}`;
    case 'checks_in': return `Sent to ${agent}. It answers the next time it checks for messages.`;
    case 'working': return `${agent} is working on it.`;
    case 'off': return `${agent} isn't running right now. It will answer when it's back.`;
    case 'limit': return dailyLimitLine(agent, personalOwner);
    case 'stopped': return `${agent} is stopped. ${whoCan('restart')}`;
    case 'paused': return `${agent} is paused. ${whoCan('resume')}`;
    case 'failed': return `${agent} couldn't finish this answer. Ask again.`;
  }
}

/** A program that is running asks for work every second, and at most every 30 while it cannot reach Deft. */
export const RUNNING_MS = STILL_RUNNING_MS;
/** A client without such a program only calls when someone uses it, or on a schedule of its own. */
const CHECKS_IN_MS = 60 * 60_000;
const ADMIN_OFFLINE_MS = 180_000;

/**
 * Whether the agent's program is running, from when it was last heard. While
 * it works it only reports to keep its claim, so a claim that still holds
 * (`busy`) is a sign of life too.
 */
export function programState(heard: {
  busy: boolean;
  channel: string | null;
  channelMsAgo: number | null;
  callMsAgo: number | null;
}): 'running' | 'checks_in' | 'off' {
  const { busy, channel, channelMsAgo, callMsAgo } = heard;
  if (busy) return 'running';
  if (channelMsAgo !== null && channel !== 'disconnected' && channel !== 'incompatible' && channelMsAgo < RUNNING_MS) return 'running';
  // Calls from a program that has just stopped are no sign that it checks in now and then.
  const callsWithoutProgram = callMsAgo !== null && (channelMsAgo === null || channelMsAgo - callMsAgo > 5 * 60_000);
  return callsWithoutProgram && callMsAgo < CHECKS_IN_MS ? 'checks_in' : 'off';
}

type Facts = {
  org_id: string; space_id: string; status: string; answer_thread: string | null;
  question_id: string; asker: string; agent_user: string; asked_in_thread: string | null; asked: boolean; employee_id: string; agent: string; paused: boolean; unhealthy: boolean; at_limit: boolean; next_reset: string;
  lease_ms: number | null; accepted: boolean; accepted_ms: number | null; expired: boolean; handled: boolean; closed: boolean; silence_ms: number; answered: boolean; failed: boolean;
  busy: boolean; channel: string | null; channel_ms: number | null; call_ms: number | null;
  /** Answers only its owner, who may raise its limit only as an owner or admin of the workspace. */
  personal: boolean; owner_id: string | null; owner_name: string | null; owner_raises: boolean | null;
};

/** What the line says now, or null when there is nothing left to say; and when to look again. */
function readState(facts: Facts): { state: DeliveryState | null; again: number | null } {
  const gone = { state: null, again: null };
  if (!facts.asked || facts.answered) return gone;
  if (facts.status === 'failed' || (facts.accepted && facts.failed)) return { state: 'failed', again: null };
  if (facts.expired) return { state: facts.handled ? null : 'failed', again: null };
  if (facts.status === 'completed' || facts.status === 'cancelled' || facts.closed) return gone;
  if (facts.unhealthy) return { state: 'stopped', again: null };
  if (facts.paused) return { state: 'paused', again: null };
  if (facts.at_limit) return { state: 'limit', again: null };
  const program = programState({ busy: facts.busy, channel: facts.channel, channelMsAgo: facts.channel_ms, callMsAgo: facts.call_ms });
  if (facts.lease_ms !== null) return { state: 'working', again: facts.lease_ms + 2_000 };
  if (program === 'running') return { state: facts.accepted ? 'working' : 'waiting',
    again: facts.busy ? RUNNING_MS : Math.max(1_000, RUNNING_MS - (facts.channel_ms ?? 0) + 1_000) };
  if (program === 'checks_in') return { state: program, again: Math.max(1_000, CHECKS_IN_MS - (facts.call_ms ?? 0) + 1_000) };
  return { state: 'off', again: facts.silence_ms < ADMIN_OFFLINE_MS ? ADMIN_OFFLINE_MS - facts.silence_ms + 1_000
    // The answer to a request it took is refused after this.
    : facts.accepted_ms === null ? null : facts.accepted_ms + 1_000 };
}

/**
 * Makes the line under the question of `eventId` say what is true now, and
 * looks again later by itself while that can change unheard. Safe to call at
 * any time and more than once.
 */
export async function refreshDeliveryLine(eventId: string, options?: { retry?: boolean }): Promise<DeliveryState | null> {
  const id = `agent-line:${eventId}`;
  const [event] = await db.select({ org_id: agentChannelEvents.org_id, employee_id: agentChannelEvents.agent_employee_id }).from(agentChannelEvents)
    .where(and(eq(agentChannelEvents.id, eventId), eq(agentChannelEvents.kind, 'message.created'))).limit(1);
  if (!event) return null;
  const deftyId = await ensureDeftyMembership(event.org_id);
  const { personal, liveOwner } = agentOwnership('agent');
  let warnOffline = false;
  const { state, change, notice } = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
    const ms = (from: ReturnType<typeof sql>, to: ReturnType<typeof sql>) => sql`(EXTRACT(EPOCH FROM (${to} - ${from})) * 1000)::float8`;
    const result = await tx.execute(sql`
      SELECT event.org_id, event.space_id, event.status, event.thread_id AS answer_thread, question.parent_id AS asked_in_thread,
        coalesce(NOT question.is_deleted, false) AND NOT agent.is_deleted AND question.space_id = event.space_id
          AND ${readableSpaceSql(sql`agent.user_id`, sql`event.space_id`, sql`event.org_id`)}
          AND ${readableSpaceSql(sql`question.user_id`, sql`event.space_id`, sql`event.org_id`)} AS asked,
        question.id AS question_id, question.user_id AS asker, agent.user_id AS agent_user,
        agent.id AS employee_id, agent.name AS agent, NOT agent.is_active AS paused, agent.unhealthy,
        ${atDailyLimit(sql`agent`)} AS at_limit, ${nextDailyResetIso} AS next_reset,
        CASE WHEN event.claim_token IS NOT NULL AND event.lease_expires_at > now() THEN ${ms(sql`now()`, sql`event.lease_expires_at`)} END AS lease_ms,
        ${acceptedAutonomousEventSql('event')} AS accepted,
        CASE WHEN ${acceptedAutonomousEventSql('event')} THEN ${ms(sql`now()`, acceptedUntil('event'))} END AS accepted_ms,
        coalesce(${expiredAcceptedEventSql('event')} OR (event.status = 'cancelled' AND event.completed_at = ${acceptedUntil('event')}), false) AS expired,
        EXISTS (SELECT 1 FROM agent_actions work WHERE work.id = event.payload->>'pending_action_id'
          AND work.org_id = event.org_id AND work.approval_status <> 'pending') AS closed,
        -- Within its six hours the request was closed by somebody, or the agent wrote where the answer goes, before
        -- it was asked something else there: later words can be the answer to that.
        (EXISTS (SELECT 1 FROM agent_actions work WHERE work.id = event.payload->>'pending_action_id'
          AND work.org_id = event.org_id AND work.approval_status <> 'pending' AND work.updated_at < ${acceptedUntil('event')})
          OR EXISTS (SELECT 1 FROM messages said WHERE said.org_id = event.org_id AND said.space_id = event.space_id AND said.user_id = agent.user_id
            AND said.parent_id IS NOT DISTINCT FROM event.thread_id AND NOT said.is_deleted AND ${isConversationMessageSql(sql`said.metadata`)}
            AND said.created_at > event.acked_at AND said.created_at < least(${acceptedUntil('event')},
              (SELECT min(later.created_at) FROM agent_channel_events later WHERE later.agent_employee_id = event.agent_employee_id AND later.org_id = event.org_id
                AND later.kind = 'message.created' AND later.space_id = event.space_id AND later.thread_id IS NOT DISTINCT FROM event.thread_id AND later.created_at > event.created_at)))) AS handled,
        (event.payload ? 'manual_answer_id' OR reply.status = 'completed' OR reply.written) AS answered,
        reply.status = 'failed' AS failed,
        ${ms(sql`coalesce(greatest(channel.last_seen_at, agent.last_mcp_call_at), event.created_at)`, sql`now()`)} AS silence_ms,
        EXISTS (SELECT 1 FROM agent_channel_events other WHERE other.agent_employee_id = agent.id AND other.org_id = event.org_id
          AND other.status IN ('pending', 'delivered', 'running', 'acknowledged', 'approval_pending')
          AND ((other.claim_owner NOT LIKE 'mcp-manual:%' AND other.lease_expires_at > now())
            OR (${acceptedAutonomousEventSql('other')} AND (other.payload->>'accepted_until')::timestamp > now()))) AS busy,
        channel.status AS channel, ${ms(sql`channel.last_seen_at`, sql`now()`)} AS channel_ms, ${ms(sql`agent.last_mcp_call_at`, sql`now()`)} AS call_ms,
        ${personal} AS personal, owner.id AS owner_id, owner.name AS owner_name, seat.role IN ('owner', 'admin') AS owner_raises
      FROM agent_channel_events event
      JOIN agent_employees agent ON agent.id = event.agent_employee_id AND agent.org_id = event.org_id
      LEFT JOIN LATERAL (
        SELECT status, status = 'failed' AND request_json->>'daily_action_charged' = 'true' AS written
        FROM agent_channel_delivery_attempts WHERE event_id = event.id AND org_id = event.org_id AND direction = 'inbound_reply'
        ORDER BY (status = 'completed') DESC, updated_at DESC LIMIT 1
      ) reply ON true
      LEFT JOIN messages question ON question.id = event.source_id AND question.org_id = event.org_id
      LEFT JOIN agent_channel_connections channel ON channel.agent_employee_id = agent.id AND channel.org_id = agent.org_id
      LEFT JOIN users owner ON owner.id = ${liveOwner}
      LEFT JOIN org_members seat ON seat.user_id = owner.id AND seat.org_id = agent.org_id
      WHERE event.id = ${eventId}`);
    const facts = result.rows[0] as Facts | undefined;
    if (!facts) return { state: null, change: null };
    const { state, again } = readState(facts);
    warnOffline = state === 'off' && facts.silence_ms >= ADMIN_OFFLINE_MS;
    if (again !== null) {
      // Two looks at about the same time are one.
      const at = Math.ceil((Date.now() + again) / 5_000);
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-delivery-line', { eventId, orgId: facts.org_id },
        { orgId: facts.org_id, delay: again, dedupeKey: `${id}:${at}`, executor: tx });
    }

    // A guest can read a public room without sharing any space with this agent.
    // Check every reader again before adding or editing a line with its name.
    let notice: typeof notifications.$inferSelect | undefined;
    let inRoom = false;
    let ownerOnly = false;
    let ownerNamed = false;
    let ownerAlone = false;
    /** The owner of a personal agent for somebody who reads the line; undefined for a shared agent. */
    const personalOwner = (isReader: boolean, named: boolean) => !facts.personal ? undefined
      : !facts.owner_id || (state === 'limit' && !facts.owner_raises) ? null
      : isReader ? 'you' : (named && facts.owner_name?.trim()) || 'its owner';
    const place = facts.answer_thread === null ? 'here' : facts.asked_in_thread ? 'thread' : 'room';
    if (state) {
      const { deftyConversationAudience, personVisibleToAudienceSql } = await import('./defty-audience.js');
      const audience = await deftyConversationAudience(facts.org_id, facts.space_id, facts.asker, tx);
      const visible = (person: string | null) => personVisibleToAudienceSql({ ...audience, shared: true }, sql`${person}::text`);
      const [seen] = (await tx.execute<{ agent: boolean; owner: boolean | null }>(sql`select ${visible(facts.agent_user)} as agent, ${visible(facts.owner_id)} as owner`)).rows;
      inRoom = seen?.agent === true;
      ownerNamed = seen?.owner === true;
      ownerAlone = place === 'here' && audience.readerIds.every((id) => id === facts.owner_id || id === facts.agent_user);
      if (state === 'paused' || state === 'stopped') {
        const { agentManagementView } = await import('./agent-management.js');
        ownerOnly = (await agentManagementView({ orgId: facts.org_id, userId: facts.asker, role: null }, facts.agent_user, tx)).owner_only;
      }
      const needsAttention = state === 'failed' || state === 'stopped' || state === 'paused' || state === 'limit';
      if (!inRoom && needsAttention && audience.readerIds.includes(facts.asker)) {
        const { peopleViewer, canSeePerson, visiblePersonIds } = await import('./people-visibility.js');
        const people = await visiblePersonIds(await peopleViewer(facts.org_id, facts.asker, tx), tx);
        const agent = canSeePerson(people, facts.agent_user) ? facts.agent : 'This agent';
        [notice] = await tx.insert(notifications).values({
          id: `${id}:${state}`, org_id: facts.org_id, user_id: facts.asker, type: 'system', title: 'Your message',
          link: `/chat?space=${encodeURIComponent(facts.space_id)}&message=${encodeURIComponent(facts.question_id)}`,
          body: deliveryLine(agent, state, 'here', ownerOnly, personalOwner(facts.asker === facts.owner_id, canSeePerson(people, facts.owner_id ?? ''))),
          metadata: { subtype: 'agent_message_waiting' },
        }).onConflictDoNothing().returning();
      }
    }

    const [line] = await tx.select().from(messages).where(eq(messages.id, id)).limit(1);
    if (!state || !inRoom) {
      if (!line || line.is_deleted) return { state, change: null, notice };
      await tx.update(messages).set({ is_deleted: true }).where(eq(messages.id, id));
      return { state, notice, change: { event: 'message:deleted' as const, line } };
    }
    const content = deliveryLine(facts.agent, state, place, ownerOnly, personalOwner(ownerAlone, ownerNamed));
    // Serialized by the line lock. A status change is not a user edit.
    const previous = line?.metadata as { delivery_revision?: number; delivery_reset_at?: string } | null;
    const resetAt = state === 'limit' ? facts.next_reset : undefined;
    const metadata = { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: facts.employee_id,
      delivery_state: state, delivery_reset_at: resetAt, delivery_revision: (previous?.delivery_revision ?? 0) + 1 };
    if (!line) {
      const [added] = await tx.insert(messages).values({
        id, org_id: facts.org_id, space_id: facts.space_id, user_id: deftyId, content, parent_id: facts.asked_in_thread, metadata: metadata as never,
      }).returning();
      return { state, change: { event: 'message:new' as const, line: added! } };
    }
    // Only an explicit retry may restore the note removed by cancellation.
    if (line.is_deleted ? !options?.retry : line.content === content && previous?.delivery_reset_at === resetAt) return { state, change: null };
    const [changed] = await tx.update(messages).set({ content, metadata: metadata as never, is_deleted: false }).where(eq(messages.id, id)).returning();
    const changeEvent = line.is_deleted ? 'message:new' as const : 'message:edited' as const;
    return { state, change: { event: changeEvent, line: changed! } };
  });
  if (notice) {
    const { syncNotificationToAttention } = await import('./attention.js');
    await syncNotificationToAttention(notice, { deliver: false }).catch(() => console.warn('[agent-delivery-line] notice attention copy failed'));
    emitToUser(notice.org_id, notice.user_id, 'notification:new', notice);
  }
  if (change?.event === 'message:deleted') {
    const { space_id, parent_id } = change.line;
    const room = getIO()?.to(`space:${space_id}`);
    room?.emit('message:deleted', { id, space_id });
    if (parent_id) {
      const [replies] = await db.select({
        reply_count: sql<number>`count(*)::int`,
        latest_reply_at: sql<string | null>`to_char(max(${messages.created_at}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      }).from(messages).where(and(eq(messages.parent_id, parent_id), eq(messages.is_deleted, false), isConversationMessageSql(messages.metadata), isNotHiddenMessageSql(messages.metadata)));
      room?.emit('thread:updated', { parent_id, ...replies });
    }
  } else if (change) {
    const [defty] = await db.select({ user_name: users.name, user_avatar: users.avatar_url, user_kind: users.kind })
      .from(users).where(eq(users.id, deftyId)).limit(1);
    // Loaded here: it brings every tool with it, and the channel routes need none of them.
    const { emitCurrentMessageToSpaceViewers } = await import('./agent-message-run-details.js');
    await emitCurrentMessageToSpaceViewers(getIO(), change.line.space_id, change.event, { ...change.line, ...defty });
  }
  if (warnOffline || state === 'limit') await tellAgentAdmins(event.org_id, event.employee_id, warnOffline ? 'offline' : 'limit');
  return state;
}

/**
 * A manual post can name the question it answers, or the call names its request. Only a post that names neither falls
 * back to a manual claim, then the oldest waiting question. A request the guard has inferred is not named: it is the
 * newest question, maybe one the agent has not seen. Nor is a question the agent was never given answered by such a
 * post when it was given another one in the same place within the hour: the post is about that one.
 */
export async function recordManualAnswer(
  ctx: Pick<ToolContext, 'org_id' | 'employee_id' | 'channel_event_id' | 'channel_event_inferred'>, messageId: string, source?: string | null,
) {
  const { org_id: orgId, employee_id: employeeId } = ctx;
  const eventId = ctx.channel_event_inferred ? undefined : ctx.channel_event_id;
  const named = Boolean(eventId) || typeof source === 'string';
  try {
    const { rows } = await db.execute<{ id: string }>(sql`UPDATE agent_channel_events SET
      payload = (payload - 'manual_answer_guessed') || ${JSON.stringify({ manual_answer_id: messageId, ...(named ? {} : { manual_answer_guessed: true }) })}::jsonb
      WHERE id = (SELECT e.id FROM agent_channel_events e
        JOIN messages answer ON answer.id = ${messageId} AND answer.org_id = e.org_id AND answer.space_id = e.space_id
          AND answer.parent_id IS NOT DISTINCT FROM e.thread_id AND NOT answer.is_deleted
        JOIN agent_employees author ON author.id = e.agent_employee_id AND author.org_id = e.org_id AND author.user_id = answer.user_id
        JOIN messages question ON question.id = e.source_id AND question.org_id = e.org_id AND question.space_id = e.space_id
          AND NOT question.is_deleted AND answer.created_at > question.created_at
        LEFT JOIN messages line ON line.id = 'agent-line:' || e.id AND line.org_id = e.org_id
        WHERE e.org_id = ${orgId} AND e.agent_employee_id = ${employeeId} AND e.kind = 'message.created'
          AND ${named ? questionToAnswer : openQuestion} AND NOT ${acceptedAutonomousEventSql('e')}
          AND (e.claim_owner LIKE 'mcp-manual:%' OR e.claim_token IS NULL OR e.lease_expires_at <= now())
          ${eventId ? sql`AND e.id = ${eventId}` : sql``}
          ${typeof source === 'string' ? sql`AND e.source_id = ${source}` : sql``}
          ${named ? sql`` : sql`AND (e.delivery_count > 0 OR NOT EXISTS (SELECT 1 FROM agent_channel_events given
            WHERE given.org_id = e.org_id AND given.agent_employee_id = e.agent_employee_id AND given.kind = 'message.created' AND given.id <> e.id
              AND given.space_id = e.space_id AND given.thread_id IS NOT DISTINCT FROM e.thread_id
              AND given.delivery_count > 0 AND coalesce(given.claimed_at, given.delivered_at) > now() - interval '1 hour'))`}
        ORDER BY (e.claim_owner LIKE 'mcp-manual:%') DESC NULLS LAST, e.created_at, e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED) RETURNING id`);
    if (rows[0]) await refreshDeliveryLine(rows[0].id);
  } catch { console.warn('[agent-delivery-line] could not match the answer'); }
}

type RefreshTarget = string | { eventIds: string[]; retry?: boolean } | { questionId: string } | { spaceId?: string; userId: string } | { employeeId: string };

/** Routine connection changes only visit active work. A deletion can also remove a failure notice. */
export async function refreshDeliveryLines(orgId: string, target: RefreshTarget): Promise<void> {
  try {
    // For a deleted question, probe the unique key used by the message worker
    // once per employee in this workspace. source_id alone has no index.
    const source = typeof target !== 'string' && 'questionId' in target
      ? sql`agent_employees a CROSS JOIN LATERAL (
          SELECT ev.id, ev.org_id, ev.kind, ev.source_id, ev.created_at, ev.status, ev.payload FROM agent_channel_events ev WHERE ev.org_id = a.org_id AND ev.agent_employee_id = a.id
            AND ev.idempotency_key = 'message:' || ${target.questionId}::text || ':employee:' || a.id LIMIT 1) e`
      : sql`agent_channel_events e`;
    const retry = typeof target !== 'string' && 'eventIds' in target && target.retry;
    const visibleLine = retry ? sql`line.id IS NOT NULL` : sql`NOT line.is_deleted`;
    const candidates = typeof target === 'string' ? openQuestion : sql`(${visibleLine} OR (${openQuestion}))`;
    const filter = typeof target === 'string'
      ? sql`e.agent_employee_id = ${target}`
      : 'eventIds' in target ? sql`e.id = ANY(${sql.param(target.eventIds)}::text[])`
      : 'questionId' in target ? sql`a.org_id = ${orgId} AND e.source_id = ${target.questionId}`
      : 'userId' in target ? sql`${target.spaceId ? sql`e.space_id = ${target.spaceId} AND` : sql``}
          (e.actor_user_id = ${target.userId}
          OR e.agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${orgId} AND user_id = ${target.userId}))`
      : sql`e.agent_employee_id = ${target.employeeId}`;
    const { rows: open } = await db.execute<{ id: string }>(sql`
      SELECT e.id FROM ${source} LEFT JOIN messages line ON line.id = 'agent-line:' || e.id AND line.org_id = e.org_id
      WHERE e.org_id = ${orgId} AND e.kind = 'message.created' AND ${filter} AND ${candidates}
      ORDER BY e.created_at`);
    // eslint-disable-next-line no-await-in-loop
    for (const event of open) await refreshDeliveryLine(event.id, { retry });
  } catch {
    console.warn('[agent-delivery-line] could not bring the lines up to date');
  }
}
