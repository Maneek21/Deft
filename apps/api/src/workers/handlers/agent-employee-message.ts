import { logId } from '../../lib/log-metadata.js';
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
import { eq, and, sql } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { publishAgentChannelEvent } from '../../lib/agent-channel.js';
import { tellAdminsOfDailyLimit } from '../../lib/agent-daily-limit.js';
import { refreshDeliveryLine, RUNNING_MS } from '../../lib/agent-delivery-line.js';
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
  let eventId: string;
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
      if (!published.created || !published.event) return null;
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
      return published.event.id;
    });
    if (!queued) return;
    eventId = queued;
  } catch (err) {
    console.error(`[agent-employee-message] failed to queue BYOA mention for ${logId(employeeId)}`);
    throw err;
  }

  // The line under the question, and whom to tell when nobody takes it now.
  try {
    const state = await refreshDeliveryLine(eventId);
    if (state === 'limit') await tellAdminsOfDailyLimit(orgId, employeeId);
    if (state !== 'off') return;
    await db.update(agentChannelConnections)
      .set({ status: 'disconnected', last_error: 'Runtime contact timed out', updated_at: new Date() })
      .where(and(
        eq(agentChannelConnections.org_id, orgId),
        eq(agentChannelConnections.agent_employee_id, employeeId),
        eq(agentChannelConnections.status, 'connected'),
        // Not when it has just come back.
        sql`${agentChannelConnections.last_seen_at} < now() - ${RUNNING_MS} * interval '1 millisecond'`,
      ));
    await notifyAdminsOfQueuedRuntime(orgId, employeeId, employee.name);
  } catch {
    console.warn('[agent-employee-message] could not say where the question went');
  }
}
