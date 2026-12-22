import { logId } from '../../lib/log-metadata.js';
// Handler: agent-employee-message — processes DMs and @mentions directed at agent employees.
//
// Every agent_employees row is BYOA. Deft publishes durable Agent Channel
// events for live runtimes and also keeps a pending `agent_actions` fallback
// so pull-only MCP clients can discover the work through `fetch_unread`.
import type { JobData } from '../types.js';
import { deliveryStillOpen } from '../employee-delivery.js';
import { db } from '../../lib/db.js';
import {
  agentActions,
  agentEmployees,
  messages,
  orgMembers,
  users,
} from '@deft/db/schema';
import { eq, and } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { publishAgentChannelEvent } from '../../lib/agent-channel.js';
import { programPolls } from '../../lib/agent-personal-program.js';
import { refreshDeliveryLine } from '../../lib/agent-delivery-line.js';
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

  // A direct question can wait through a pause. Only an active agent can take it.
  const [employee] = await db.select()
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_deleted, false),
      employeeNotPostingOnlyCondition()))
    .limit(1);

  if (!employee) {
    console.warn(`[agent-employee-message] Employee ${logId(employeeId)} not found, skipping`);
    return;
  }
  if (!(await employeeCanAccessSpace(employeeId, orgId, spaceId, { forDeliveryNotice: true }))) {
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
      if (!await deliveryStillOpen(tx, job, orgId, employee.user_id)) return false;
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
      if (!published.created || !published.event) return published.event?.id ?? null;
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
    programPolls.notify(orgId, employeeId);
    eventId = queued;
  } catch (err) {
    console.error(`[agent-employee-message] failed to queue BYOA mention for ${logId(employeeId)}`);
    throw err;
  }

  // Retry after a crash between committing the event and writing its line.
  await refreshDeliveryLine(eventId);
}
