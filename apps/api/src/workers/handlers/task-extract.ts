import { writableTaskCondition } from '../../lib/deleted-project.js';
import { logId } from '../../lib/log-metadata.js';
// Handler: task-extract — uses Claude Haiku to extract task fields from a message
// and sends a suggestion notification to the message author.
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import {
  agentEmployees,
  tasks,
  taskComments,
  messages,
} from '@deft/db/schema';
import { eq, and, sql, gte } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { personalWorkAllowedSql } from '../../lib/agent-personal-work.js';
import { acceptsTriggerSql } from '../../lib/agent-trigger-authority.js';
import { getOrgAIConfig, hasAnyAIProvider } from '../../lib/org-ai-config.js';
import { enqueue, QUEUE_NAMES } from '../../lib/queues.js';
import type { TriggerInvocation } from './employee-trigger.js';
import { cutText, toPlainText, truncatePlainText } from '../../lib/plain-text.js';
import { queueDeftyCreateTaskCapture } from '../../lib/defty-capture.js';
import { hasNoTaskDirective } from '../../lib/chat-observation.js';
import { emitOrgTaskEvent } from '../../socket.js';

const TASK_EXTRACT_TRIGGER_KIND = 'event:task-extract';
const ENABLE_BACKGROUND_TASK_CAPTURE = process.env.DEFT_ENABLE_BACKGROUND_TASK_CAPTURE === '1';

export async function findTaskExtractEmployee(orgId: string, messageId?: string) {
  const [row] = await db
    .select()
    .from(agentEmployees)
    .where(
      and(
        eq(agentEmployees.org_id, orgId),
        eq(agentEmployees.is_active, true),
        employeeNotPostingOnlyCondition(),
        acceptsTriggerSql({ kind: TASK_EXTRACT_TRIGGER_KIND,
          context: messageId ? sql`jsonb_build_object('message_id', ${messageId}::text)` : undefined }),
        sql`${TASK_EXTRACT_TRIGGER_KIND} = ANY(${agentEmployees.trigger_subscriptions})`,
      ),
    )
    .limit(1);
  return row ?? null;
}

interface TaskExtractJobData {
  messageId: string;
  spaceId: string;
  content: string;
  orgId: string;
  userId: string;
  classification: {
    intent: string;
    confidence: number;
    entities: {
      assignee?: string;
      project?: string;
      due_date?: string;
    };
  };
}

interface ExtractedTask {
  title: string;
  description?: string;
  priority?: string;
  assignee_name?: string;
  project_name?: string;
  skip?: boolean;
}

export function buildDeterministicTaskTitle(content: string): string {
  const plainContent = toPlainText(content)
    .replace(/^[A-Z0-9][A-Z0-9_-]{2,80}:\s*/i, '')
    .trim();
  const explicit = plainContent.match(
    /\b(?:create|add|make|open|track)\b.{0,60}?\b(?:tasks?|todos?|tickets?)\b\s*:?\s*(.+)$/i,
  );
  const candidate = (explicit?.[1]?.trim() || plainContent).replace(/[.!?]+$/g, '');
  return truncatePlainText(candidate.replace(/^please\s+/i, ''), 80) || 'Follow up from chat';
}

function hasExplicitTaskRequest(content: string): boolean {
  const plainContent = toPlainText(content);
  return /\b(?:create|add|make|open|track)\b.{0,50}\b(?:tasks?|todos?|tickets?)\b/i.test(plainContent) ||
    /\b(?:tasks?|todos?|tickets?)\s*:\s*\S+/i.test(plainContent);
}

function normalizePriority(priority?: string | null): 'p0' | 'p1' | 'p2' | 'p3' {
  const normalized = priority?.toLowerCase();
  return normalized === 'p0' || normalized === 'p1' || normalized === 'p2' || normalized === 'p3'
    ? normalized
    : 'p2';
}

async function queueTaskCreateApproval(params: {
  orgId: string;
  userId: string;
  spaceId: string;
  messageId: string;
  content: string;
  projectName?: string | null;
  title?: string | null;
  description?: string | null;
  priority?: 'p0' | 'p1' | 'p2' | 'p3' | null;
  assigneeName?: string | null;
  extraction?: 'llm' | 'deterministic';
}): Promise<boolean> {
  const {
    orgId,
    userId,
    spaceId,
    messageId,
    content,
    projectName,
    title: providedTitle,
    description,
    priority,
    assigneeName,
    extraction = 'llm',
  } = params;
  const plainContent = toPlainText(content);
  if (!plainContent) return false;
  const explicitTaskRequest = hasExplicitTaskRequest(content);

  const deterministicTitle = buildDeterministicTaskTitle(content);
  const titleSeed = explicitTaskRequest
    ? deterministicTitle
    : providedTitle || deterministicTitle;
  const title = truncatePlainText(titleSeed, 80);
  const queued = await queueDeftyCreateTaskCapture({
    orgId,
    sourceUserId: userId,
    spaceId,
    messageId,
    content,
    projectName,
    title,
    description,
    priority: priority || 'p2',
    assigneeName,
    captureKind: 'task_candidate',
    captureReason: 'A chat message looked actionable enough to capture as possible work.',
    extraction,
    approvalMode: explicitTaskRequest ? 'approval' : 'passive',
  });

  if (!queued.queued && queued.skippedReason === 'project_missing') {
    console.warn(`[task-extract] No project found for create-task capture in org ${logId(orgId)}`);
    return false;
  }

  if (!queued.queued && queued.skippedReason === 'duplicate') {
    console.log(`[task-extract] Create-task capture already queued for message ${logId(messageId)}`);
    return true;
  }

  console.log(`[task-extract] Queued <redacted> Defty task capture "<redacted>" for message ${logId(messageId)}`);
  return queued.queued;
}

async function queueDeterministicTaskCreateApproval(params: {
  orgId: string;
  userId: string;
  spaceId: string;
  messageId: string;
  content: string;
  projectName?: string | null;
  assigneeName?: string | null;
}): Promise<boolean> {
  return queueTaskCreateApproval({
    ...params,
    extraction: 'deterministic',
  });
}

const EXTRACTION_PROMPT = `You are a task extraction assistant. Extract a task from the user's chat message.
Return JSON only, no markdown fences.

Fields:
- title: A concise task title (under 80 chars)
- description: Optional longer description if the message has details
- priority: "p0" (urgent), "p1" (high), "p2" (medium/default), "p3" (low)
- assignee_name: Name of the person assigned (if mentioned), or null
- project_name: Name of the project (if mentioned), or null
- skip: true if the message is NOT a clear task or actionable item

Rules:
- If the message is clearly asking to do something, extract it as a task
- If the message is vague or just discussion, set skip: true
- Priority defaults to "p2" unless urgency is indicated
- Return ONLY valid JSON`;

export async function handleTaskExtract(job: JobData): Promise<void> {
  const { messageId, spaceId, content, orgId, userId, classification } = job.data as TaskExtractJobData;

  if (!ENABLE_BACKGROUND_TASK_CAPTURE) {
    console.log(`[task-extract] Background chat-to-task capture disabled; skipping ${logId(messageId)}`);
    return;
  }

  const sourceIsLive = async () => (await db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.id, messageId), eq(messages.org_id, orgId), eq(messages.space_id, spaceId),
    eq(messages.user_id, userId), eq(messages.is_deleted, false),
  )).limit(1)).length > 0;
  if (!(await sourceIsLive())) return;

  if (hasNoTaskDirective(content)) {
    console.log(`[task-extract] Skipped message ${logId(messageId)} due to explicit no-task directive`);
    return;
  }

  // Only process task_create or actionable intents
  if (classification.intent !== 'task_create' && classification.intent !== 'actionable') {
    return;
  }

  if (hasExplicitTaskRequest(content)) {
    await queueDeterministicTaskCreateApproval({
      orgId,
      userId,
      spaceId,
      messageId,
      content,
      projectName: classification.entities?.project,
      assigneeName: classification.entities?.assignee,
    });
    return;
  }

  // Phase 6 branch: if an employee subscribes to `event:task-extract`,
  // hand the extraction off. The employee owns deciding whether to
  // suggest + with what fields via its own tool calls. The native
  // suggestion path below stays as the fallback for unsubscribed orgs.
  const subscribed = await findTaskExtractEmployee(orgId, messageId);
  if (subscribed) {
    const invocation: TriggerInvocation = {
      employee_id: subscribed.id,
      org_id: orgId,
      trigger_kind: TASK_EXTRACT_TRIGGER_KIND,
      context: {
        message_id: messageId,
        space_id: spaceId,
        author_user_id: userId,
        classification,
        message_preview: cutText(toPlainText(content), 500),
      },
      goal:
        'A new message looks actionable. Inspect it, decide whether to create a task, ' +
        'and call task_create (or suggest the user create one). Reference the message id in context.',
      target_space_id: spaceId,
    };
    await enqueue(
      QUEUE_NAMES.AGENT_JOBS,
      'employee-trigger',
      invocation as unknown as Record<string, unknown>,
    );
    console.log(`[task-extract] Routed event:task-extract to <redacted> for message ${logId(messageId)}`
    );
    return;
  }

  // BYOK — fall back to env when org hasn't configured a key, but require at
  // least one provider somewhere before we do real LLM work.
  if (!(await hasAnyAIProvider(orgId))) {
    const queued = classification.intent === 'task_create'
      ? await queueDeterministicTaskCreateApproval({
        orgId,
        userId,
        spaceId,
        messageId,
        content,
        projectName: classification.entities?.project,
      })
      : false;
    if (!queued) {
      console.warn('[task-extract] No AI provider configured and no deterministic fallback applied');
    }
    return;
  }

  try {
    const { llm } = await import('../../lib/llm.js');
    const orgConfig = await getOrgAIConfig(orgId);

    // Strip HTML for the LLM
    const plainContent = toPlainText(content);

    const response = await llm({
      task: 'extract',
      system: EXTRACTION_PROMPT,
      messages: [
        {
          role: 'user',
          content: `Message: ${plainContent}`,
        },
      ],
      maxTokens: 256,
      orgConfig,
    });

    if (!(await sourceIsLive())) return;
    const text = response.text;

    let extracted: ExtractedTask;
    try {
      extracted = JSON.parse(text);
    } catch {
      console.error('[task-extract] Failed to parse LLM response:');
      if (classification.intent === 'task_create') {
        await queueDeterministicTaskCreateApproval({
          orgId,
          userId,
          spaceId,
          messageId,
          content,
          projectName: classification.entities?.project,
        });
      }
      return;
    }

    if (extracted.skip) {
      console.log(`[task-extract] Skipped message ${logId(messageId)} — not a clear task`);
      if (classification.intent === 'task_create') {
        await queueDeterministicTaskCreateApproval({
          orgId,
          userId,
          spaceId,
          messageId,
          content,
          projectName: classification.entities?.project,
        });
      }
      return;
    }

    const suggestionPriority = normalizePriority(extracted.priority);

    await queueTaskCreateApproval({
      orgId,
      userId,
      spaceId,
      messageId,
      content,
      projectName: extracted.project_name || classification.entities.project,
      title: extracted.title,
      description: extracted.description || null,
      priority: suggestionPriority,
      assigneeName: extracted.assignee_name || classification.entities.assignee || null,
      extraction: 'llm',
    });

    // Task 3.11 — if the suggestion is auto-accepted (future: autonomous
    // trust level), the created task should carry an agent-authored
    // comment explaining which message it came from. Auto-accept is not
    // wired yet (trust-level gating lands later), so this branch is
    // guarded behind `autoAccepted` which is always false today. When
    // the autonomous-trust code path lands, it should set this flag and
    // pass the new task's id in via `createdTaskId`.
    const autoAccepted = false;
    const createdTaskId: string | null = null;
    if (autoAccepted && createdTaskId) {
      await postAutoAcceptedExtractComment({
        orgId,
        taskId: createdTaskId,
        messageId,
        spaceId,
      });
      console.log(`[task-extract] Auto-accepted task created from message ${logId(messageId)}`
      );
      return;
    }

    console.log(`[task-extract] Captured possible task "<redacted>" for message ${logId(messageId)}`);
  } catch (err) {
    console.error('[task-extract] Extraction failed:');
    if (classification.intent === 'task_create') {
      await queueDeterministicTaskCreateApproval({
        orgId,
        userId,
        spaceId,
        messageId,
        content,
        projectName: classification.entities?.project,
      });
    }
  }
}

// Task 3.11 — when an extraction is auto-accepted (autonomous trust path,
// not yet wired up), drop a proactive agent-authored comment on the new
// task explaining which chat message it came from. Uses the first active
// `event:task-extract` employee in the org as the author (their shadow
// user_id); silently no-ops if no such employee exists. Dedups within 7d
// on the (task_id, agent_user_id) pair so replayed jobs do not spam.
const AUTO_ACCEPT_COMMENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export async function postAutoAcceptedExtractComment(params: {
  orgId: string;
  taskId: string;
  messageId: string;
  spaceId: string;
}): Promise<void> {
  const { orgId, taskId, messageId, spaceId } = params;
  try {
    const employee = await findTaskExtractEmployee(orgId, messageId);
    if (!employee) return;

    // Confirm the task exists + belongs to the org (defense in depth —
    // taskComments.task_id FK would catch ghosts but we want a clear log).
    const [taskRow] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition(),
        // An automated comment has no human authorizing it.
        personalWorkAllowedSql({ kind: 'seat', orgId, userId: employee.user_id, actor: null })))
      .limit(1);
    if (!taskRow) return;

    const since = new Date(Date.now() - AUTO_ACCEPT_COMMENT_WINDOW_MS);
    const existing = await db
      .select({ id: taskComments.id })
      .from(taskComments)
      .where(
        and(
          eq(taskComments.task_id, taskId),
          eq(taskComments.user_id, employee.user_id),
          eq(taskComments.is_deleted, false),
          gte(taskComments.created_at, since),
        ),
      )
      .limit(1);
    if (existing.length > 0) return;

    const body =
      `Auto-created this task from a message in #${spaceId} ` +
      `(message id ${messageId}). Review and adjust if I got the details wrong.`;

    await db.insert(taskComments).values({
      org_id: orgId,
      task_id: taskId,
      user_id: employee.user_id,
      content: body,
    });
    emitOrgTaskEvent(orgId, 'task:updated', { id: taskId, changed_fields: ['comments'] });
  } catch (err) {
    console.error(`[task-extract] Failed to post auto-accept comment on task ${logId(params.taskId)}:`
    );
  }
}
