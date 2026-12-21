import { createHash } from 'node:crypto';
import { logId } from '../../lib/log-metadata.js';
import { emitCurrentMessageToSpaceViewers } from '../../lib/agent-message-run-details.js';
// Handler: agent-employee-message — processes DMs and @mentions directed at agent employees.
//
// Every agent_employees row is BYOA. Deft publishes durable Agent Channel
// events for live runtimes and also keeps a pending `agent_actions` fallback
// so pull-only MCP clients can discover the work through `fetch_unread`.
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import {
  agentActions,
  agentChannelConnections,
  agentEmployees,
  messages,
  notifications,
  orgMembers,
  users,
} from '@deft/db/schema';
import { eq, and, lte, sql } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { emitToUser, getIO } from '../../socket.js';
import { ensureDeftyMembership } from '../../lib/ensure-defty-membership.js';
import { publishAgentChannelEvent } from '../../lib/agent-channel.js';
import { dailyLimitLine, tellAdminsOfDailyLimit } from '../../lib/agent-daily-limit.js';
import { employeeCanAccessSpace } from '../../lib/mcp-tools/employee-space-access.js';
import {
  loadMessageAttachmentRecords,
  manifestsForRecords,
} from '../../lib/attachment-manifests.js';

interface AgentEmployeeMessageData {
  messageId: string;
  spaceId: string;
  orgId: string;
  employeeId: string;
  isDM: boolean;
  /** Woken by a reply in a thread it answered in before, not by a mention. */
  followed?: boolean;
}

type AgentChannelState = {
  id?: string;
  status: string;
  last_seen_at: Date | null;
} | null;

export function describeAgentDelivery(
  employeeName: string,
  connection: AgentChannelState,
  now = Date.now(),
  lastMcpCallAt: Date | null = null,
) {
  // Pull-only clients may have no channel. An explicit disconnect still takes precedence.
  const lastSeenAt = Math.max(connection?.last_seen_at?.getTime() ?? 0, lastMcpCallAt?.getTime() ?? 0);
  const isLive = (!connection || connection.status === 'connected') && lastSeenAt > 0 && now - lastSeenAt < 5 * 60_000;
  if (isLive) {
    return {
      state: 'sent' as const,
      content: `Sent to ${employeeName}. They will reply here when they pick it up.`,
    };
  }
  if (lastSeenAt) {
    return {
      state: 'queued' as const,
      content: `Queued for ${employeeName}. Their runtime is offline; Deft will deliver this when it reconnects.`,
    };
  }
  return {
    state: 'queued' as const,
    content: `Queued for ${employeeName}. Connect their runtime to deliver it.`,
  };
}

type AgentQuestion = { orgId: string; employeeId: string; spaceId: string; messageId: string };

export async function tellAskerOfDailyLimit(asked: AgentQuestion): Promise<void> {
  return tellAsker(asked, 'daily-limit');
}

/** A delivery note names an agent only when every reader can see it. Otherwise tell just the asker. */
async function notifyPrivatelyIfHidden(
  asked: AgentQuestion,
  message: { asker: string; agent: string; agentUser: string },
  id: string,
  line: (name: string | null) => string,
): Promise<boolean> {
  const { deftyConversationAudience, peopleVisibleToAudience } = await import('../../lib/defty-audience.js');
  const audience = await deftyConversationAudience(asked.orgId, asked.spaceId, message.asker);
  // Even a room whose sole reader is the asker needs the guest visibility check.
  const inRoom = (await peopleVisibleToAudience({ ...audience, shared: true }, [message.agentUser])).has(message.agentUser);
  if (inRoom) return false;
  const { peopleViewer, canSeePerson, visiblePersonIds } = await import('../../lib/people-visibility.js');
  const visible = await visiblePersonIds(await peopleViewer(asked.orgId, message.asker));
  const [notice] = await db.insert(notifications).values({
    id: createHash('sha256').update(id).digest('hex'), org_id: asked.orgId,
    user_id: message.asker, type: 'system', title: 'Your message',
    body: line(canSeePerson(visible, message.agentUser) ? message.agent : null),
    link: `/chat?space=${encodeURIComponent(asked.spaceId)}&message=${encodeURIComponent(asked.messageId)}`,
    metadata: { subtype: 'agent_message_waiting' },
  }).onConflictDoNothing().returning();
  if (notice) emitToUser(asked.orgId, message.asker, 'notification:new', notice);
  return true;
}

async function tellAsker(asked: AgentQuestion, reason: 'daily-limit' | 'stopped'): Promise<void> {
  const [message] = await db.select({
    parent_id: messages.parent_id, asker: messages.user_id, agent: agentEmployees.name, agentUser: agentEmployees.user_id,
  })
    .from(messages)
    .innerJoin(agentEmployees, and(eq(agentEmployees.id, asked.employeeId), eq(agentEmployees.org_id, messages.org_id)))
    .where(and(
      eq(messages.id, asked.messageId),
      eq(messages.org_id, asked.orgId),
      eq(messages.space_id, asked.spaceId),
      eq(messages.is_deleted, false),
    ))
    .limit(1);
  if (!message) return;
  const id = `agent-${reason}:${asked.messageId}:${asked.employeeId}`;
  let ownerOnly = false;
  if (reason === 'stopped') {
    const { agentManagementView } = await import('../../lib/agent-management.js');
    ownerOnly = (await agentManagementView({ orgId: asked.orgId, userId: message.asker, role: null }, message.agentUser)).owner_only;
  }
  const restartBy = ownerOnly ? 'the workspace owner' : 'an owner or admin';
  const line = (name: string) => reason === 'daily-limit' ? dailyLimitLine(name)
    : `${name} was stopped and will not answer until ${restartBy} restarts it.`;
  if (await notifyPrivatelyIfHidden(asked, message, id, (name) => line(name ?? 'This agent'))) return;
  const [note] = await db.insert(messages).values({
    id,
    org_id: asked.orgId,
    space_id: asked.spaceId,
    user_id: await ensureDeftyMembership(asked.orgId),
    content: line(message.agent),
    parent_id: message.parent_id,
    metadata: {
      kind: 'system_note',
      subtype: 'byoa_mention_received',
      agent_employee_id: asked.employeeId,
      delivery_state: 'queued',
    } as never,
  }).onConflictDoNothing().returning();
  if (note) await emitCurrentMessageToSpaceViewers(getIO(), asked.spaceId, 'message:new', note);
}

async function notifyAdminsOfQueuedRuntime(orgId: string, employeeId: string, employeeName: string) {
  const admins = await db
    .select({ userId: orgMembers.user_id })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.is_active, true),
      sql`${orgMembers.role} IN ('owner', 'admin')`,
    ));

  for (const admin of admins) {
    const [recent] = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(
        eq(notifications.org_id, orgId),
        eq(notifications.user_id, admin.userId),
        eq(notifications.type, 'system'),
        sql`${notifications.metadata}->>'subtype' = 'agent_runtime_offline'`,
        sql`${notifications.metadata}->>'agent_employee_id' = ${employeeId}`,
        sql`${notifications.created_at} > now() - interval '24 hours'`,
      ))
      .limit(1);
    if (recent) continue;

    await db.insert(notifications).values({
      org_id: orgId,
      user_id: admin.userId,
      type: 'system',
      title: `${employeeName} is offline`,
      body: 'New work is queued and will be delivered when the runtime reconnects.',
      link: `/settings/agent-employees/${employeeId}/developer`,
      metadata: {
        subtype: 'agent_runtime_offline',
        agent_employee_id: employeeId,
      },
    });
  }
}

export async function handleAgentEmployeeMessage(job: JobData): Promise<void> {
  const { messageId, spaceId, orgId, employeeId, isDM, followed } = job.data as AgentEmployeeMessageData;

  console.log(`[agent-employee-message] Processing <redacted> for employee ${logId(employeeId)} in space ${logId(spaceId)}`);

  // Block agent→agent mentions (prevent loops)
  const [triggerMsg] = await db.select().from(messages)
    .where(and(
      eq(messages.id, messageId),
      eq(messages.org_id, orgId),
      eq(messages.space_id, spaceId),
      eq(messages.is_deleted, false),
    ))
    .limit(1);
  if (!triggerMsg) return;

  const [author] = await db.select().from(users)
    .where(eq(users.id, triggerMsg.user_id))
    .limit(1);
  if (author?.is_agent) return; // Agent employees cannot trigger other agents
  // The author's workspace role when the message is handled, recorded with the delivery.
  const [authorMembership] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, triggerMsg.user_id), eq(orgMembers.is_active, true)))
    .limit(1);

  // 1. Load employee and verify it's active
  const [employee] = await db.select()
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_active, true),
      employeeNotPostingOnlyCondition()))
    .limit(1);

  if (!employee) {
    console.warn(`[agent-employee-message] Employee ${logId(employeeId)} not found or inactive, skipping`);
    return;
  }
  if (!(await employeeCanAccessSpace(employeeId, orgId, spaceId))) {
    console.warn(`[agent-employee-message] Employee ${logId(employeeId)} cannot access space ${logId(spaceId)}, skipping`);
    return;
  }

  // Queue a pull fallback and publish the same work to the durable live
  // channel. A runtime may consume either path; terminal channel handling
  // closes the linked fallback row so Inbox does not retain phantom work.
  try {
    const attachmentRecords = await loadMessageAttachmentRecords({ messageId, orgId });
    const attachmentManifests = await manifestsForRecords(attachmentRecords);
    const candidateActionId = crypto.randomUUID();
    const queued = await db.transaction(async tx => {
      const replyThreadId = isDM
        ? (triggerMsg.parent_id ?? null)
        : (triggerMsg.parent_id ?? messageId);

      const published = await publishAgentChannelEvent({
        executor: tx,
        orgId,
        employeeId,
        kind: 'message.created',
        sourceKind: 'message',
        sourceId: messageId,
        spaceId,
        threadId: replyThreadId,
        actorUserId: author!.id,
        idempotencyKey: `message:${messageId}:employee:${employeeId}`,
        payload: {
          message_id: messageId,
          space_id: spaceId,
          parent_id: triggerMsg.parent_id ?? null,
          reply_thread_id: replyThreadId,
          author_id: author!.id,
          author_name: author!.name,
          author_role: authorMembership?.role ?? null,
          content: triggerMsg.content,
          is_dm: isDM,
          ...(followed ? { followed: true } : {}),
          attachments: attachmentManifests,
          pending_action_id: candidateActionId,
        },
      });
      if (!published.created || !published.event) return false;
      await tx.insert(agentActions).values({
        id: candidateActionId,
        channel_event_id: published.event.id,
        org_id: orgId,
        user_id: author!.id,
        agent_employee_id: employeeId,
        message_id: messageId,
        source: 'mention',
        action: 'chat_mention',
        params: {
          message_id: messageId,
          space_id: spaceId,
          author_name: author!.name,
          content: triggerMsg.content,
          is_dm: isDM,
          attachments: attachmentManifests,
        },
        approval_tier: 'auto',
        approval_status: 'pending',
      });
      return true;
    });
    if (!queued) return;
  } catch (err) {
    console.error(`[agent-employee-message] failed to queue BYOA mention for ${logId(employeeId)}`);
    throw err;
  }

  // Post a subtle system note so the human knows the mention landed.
  // Authored by the Defty system user, not the BYOA agent itself —
  // this is a platform notice rendered as a centered pill via
  // `metadata.kind === 'system_note'` (no avatar, no author block).
  try {
    if (employee.unhealthy) {
      await tellAsker({ orgId, employeeId, spaceId, messageId }, 'stopped');
      return;
    }
    if (employee.daily_action_count >= employee.max_daily_actions) {
      await tellAdminsOfDailyLimit(orgId, employeeId);
      await tellAskerOfDailyLimit({ orgId, employeeId, spaceId, messageId });
      return;
    }

    const [connection] = await db
      .select({
        id: agentChannelConnections.id,
        status: agentChannelConnections.status,
        last_seen_at: agentChannelConnections.last_seen_at,
      })
      .from(agentChannelConnections)
      .where(and(
        eq(agentChannelConnections.org_id, orgId),
        eq(agentChannelConnections.agent_employee_id, employeeId),
      ))
      .limit(1);
    const now = Date.now();
    const deliveryFor = (name: string) => describeAgentDelivery(name, connection ?? null, now, employee.last_mcp_call_at);
    const delivery = deliveryFor(employee.name);

    if (delivery.state === 'queued') {
      if (connection?.status === 'connected' && connection.id && connection.last_seen_at) {
        await db.update(agentChannelConnections)
          .set({ status: 'disconnected', last_error: 'Runtime contact timed out', updated_at: new Date() })
          .where(and(
            eq(agentChannelConnections.id, connection.id),
            eq(agentChannelConnections.status, 'connected'),
            lte(agentChannelConnections.last_seen_at, connection.last_seen_at),
          ));
      }
      try {
        await notifyAdminsOfQueuedRuntime(orgId, employeeId, employee.name);
      } catch (alertError) {
        console.warn('[agent-employee-message] offline runtime alert failed:'
        );
      }
    }

    if (await notifyPrivatelyIfHidden(
      { orgId, employeeId, spaceId, messageId },
      { asker: triggerMsg.user_id, agent: employee.name, agentUser: employee.user_id },
      `agent-delivery:${messageId}:${employeeId}`,
      (name) => deliveryFor(name ?? 'this agent').content,
    )) return;

    const io = getIO();
    const deftyUserId = await ensureDeftyMembership(orgId);
    const [sysMsg] = await db
      .insert(messages)
      .values({
        org_id: orgId,
        space_id: spaceId,
        user_id: deftyUserId,
        content: delivery.content,
        parent_id: triggerMsg.parent_id ?? null,
        metadata: {
          kind: 'system_note',
          subtype: 'byoa_mention_received',
          agent_employee_id: employeeId,
          wake_mode: employee.wake_mode,
          delivery_state: delivery.state,
          channel_status: connection?.status ?? 'never_connected',
          channel_last_seen_at: connection?.last_seen_at ?? null,
          last_mcp_call_at: employee.last_mcp_call_at,
          last_heartbeat_at: employee.last_heartbeat_at,
        } as never,
      })
      .returning();
    if (sysMsg && io) {
      await emitCurrentMessageToSpaceViewers(io, spaceId, 'message:new', sysMsg);
    }
  } catch (err) {
    console.warn(`[agent-employee-message] BYOA system-note post failed:`
    );
  }
}
