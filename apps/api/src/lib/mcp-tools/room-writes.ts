import { and, eq, sql } from 'drizzle-orm';
import { tasks, wikiPages } from '@deft/db/schema';
import { db } from '../db.js';
import { resolveTaskIdentifier } from '../agent-actions.js';
import { documentsVisibleToAudience, roomReadableByAudience, wikiPageVisibleToAudienceSql } from '../defty-audience.js';
import { openDrivesForAgent } from '../agent-document-tools.js';
import { drivesVisibleToAll } from '../document-audience.js';
import { ownerCommentRefusal } from '../document-comments.js';
import { createPlaceRefusal } from '../documents.js';
import { resolveAssigneeWithMatches } from '../resolve-assignee.js';
import { agentNoteVisibleSql } from '../retrieve-context.js';
import { canReadMessage, canReadTask } from './attachments.js';
import { employeeMentionWriteError } from './native-mention-write-guard.js';
import { personalWriteRefusal, type PersonalAgent } from './personal-access.js';
import { roomLookupRefusal, WRITE_TOOL_PLACES } from './room-reads.js';
import type { ToolContext } from './types.js';

const id = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const fields = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};

/** A member's own agent makes a document only where its owner may make one. */
const ownerCreateRefusal = async (agent: PersonalAgent, orgId: string, args: Record<string, unknown>) => (agent.ownerId ? createPlaceRefusal(db, {
  orgId, userId: agent.ownerId, driveId: id(args.drive_id), folderId: id(args.folder_id), parentDocumentId: id(args.parent_document_id),
}) : 'Drive not found');

// An approval is another way to propose the same action. Use the canonical
// action and normalized parameters here before examining a target or queueing.
export async function roomToolRefusal(tool: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string | null> {
  if (!ctx.room) return null;
  const refusal = roomLookupRefusal(tool, ctx.room);
  if (refusal || !WRITE_TOOL_PLACES[tool] || WRITE_TOOL_PLACES[tool] === 'work') return refusal;
  return await personalWriteRefusal(tool, args, ctx) ?? await roomWriteRefusal(tool, args, ctx) ?? await employeeMentionWriteError(tool, args, ctx);
}

/** Check references before a write can disclose its target, create a DM or
 * queue a proposal. Resolved targets (e.g. default projects and work records)
 * are checked where the handler resolves them. */
export async function roomWriteRefusal(tool: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string | null> {
  const room = ctx.room;
  if (!room) return null;
  const { audience } = room;
  const target = fields(args.target);
  const patch = fields(args.patch);
  const source = id(tool === 'workspace_plan_import' ? args.message_id : args.source_message_id);
  if (source && !(await canReadMessage(source, ctx))) return 'Source message not found';

  if (tool === 'wiki_update' || tool === 'memory_update') {
    const pageId = tool === 'wiki_update' && id(args.page_id);
    const [page] = await db.select({ id: wikiPages.id }).from(wikiPages).where(and(
      eq(wikiPages.org_id, ctx.org_id), eq(wikiPages.is_deleted, false),
      pageId ? eq(wikiPages.id, pageId) : eq(wikiPages.slug, id(args.slug)),
      sql`CASE WHEN ${wikiPages.scope} = 'user' THEN ${wikiPages.agent_employee_id} = ${ctx.employee_id}
        AND ${agentNoteVisibleSql(audience) ?? sql`true`} ELSE ${wikiPageVisibleToAudienceSql(audience)} END`,
    ));
    if (!page) return 'Page not found';
  }

  if ((tool === 'task_update' || (tool === 'record_progress' && args.task_id)) && !(await canReadTask(id(args.task_id), ctx))) return 'Task not found';
  if (tool === 'task_create' || tool === 'task_update') {
    const subtasks = Array.isArray(args.subtasks) ? args.subtasks : [];
    const [current] = tool === 'task_update' ? await db.select({ assignee_id: tasks.assignee_id }).from(tasks)
      .where(and(eq(tasks.id, id(args.task_id)), eq(tasks.org_id, ctx.org_id))) : [];
    for (const row of [args, patch, ...subtasks.map(fields)]) {
      const assignee = id(row.assignee_id) || id(row.assignee_name);
      if (!assignee) continue;
      const resolved = await resolveAssigneeWithMatches(assignee, ctx.org_id, { visibleTo: audience.askerId, audience, askedBy: room.askedBy, keeps: current?.assignee_id });
      if (!resolved.ok) return resolved.refusal ?? (resolved.ambiguous
        ? `Who should I assign this to? ${resolved.matches.map(match => match.name).join(', ')}`
        : 'Assignee not found');
    }
  }
  if (tool === 'module_record_task_link' || tool === 'module_record_task_unlink') {
    const task = await resolveTaskIdentifier(id(args.task_identifier), ctx.org_id);
    if (!task || !(await canReadTask(task, ctx))) return 'Task not found';
  }
  if (tool.startsWith('document_') || tool === 'sheet_write_cells') {
    const docs = [args.document_id, args.parent_document_id].map(id).filter(Boolean);
    const visible = await documentsVisibleToAudience(audience, docs);
    if (docs.some(doc => !visible.has(doc))) return 'Document not found';
    if (tool === 'document_create') {
      const drive = id(args.drive_id);
      if (room.lookups !== 'all' && !drive && !id(args.parent_document_id)) {
        const choices = [];
        for (const row of await openDrivesForAgent(audience.askerId, ctx.org_id, audience)) {
          if (row.kind === 'personal' || (row.role !== 'edit' && row.role !== 'full')) continue;
          // eslint-disable-next-line no-await-in-loop
          if (!room.personal || !(await ownerCreateRefusal(room.personal, ctx.org_id, { drive_id: row.id }))) choices.push(row);
        }
        if (choices.length === 0) return 'Give me edit access to a shared drive everyone in this conversation can open.';
        if (choices.length !== 1) return `Choose a shared drive from ${choices.map(row => row.name).join(', ')}.`;
        args.drive_id = choices[0]!.id;
      }
      if (drive && !(await drivesVisibleToAll(ctx.org_id, [drive], [...audience.readerIds])).has(drive)) return 'Drive not found';
      const refusal = room.personal && await ownerCreateRefusal(room.personal, ctx.org_id, args);
      if (refusal) return refusal;
    }
    if (tool === 'document_comment' && room.personal) {
      const refusal = await ownerCommentRefusal(room.personal.userId, ctx.org_id, id(args.document_id));
      if (refusal) return refusal.message;
    }
  }

  const sourceSpace = id(args.source_space_id);
  if (sourceSpace && !(await roomReadableByAudience(audience, sourceSpace))) return 'Room not found';
  // In an owner DM only destinations are free. Sources still need to be readable.
  if (room.lookups === 'all' && ['document_send', 'message_post', 'send_message'].includes(tool)) return null;
  // A message can go to a wider room when everyone here can read it. Approval still applies.
  for (const space of [target.space_id, args.space_id, args.resolved_space_id, patch.space_id].map(id).filter(Boolean)) {
    if (!(await roomReadableByAudience(audience, space))) return 'Room not found';
  }
  const thread = id(target.thread_id ?? args.thread_id ?? args.parent_id);
  if (thread && !(await canReadMessage(thread, ctx))) return 'Thread not found';
  const recipient = id(target.user_id ?? args.user_id);
  if (recipient && (tool === 'send_message' || tool === 'document_send')
    && (!audience.readerIds.length || audience.readerIds.some(reader => reader !== recipient && reader !== audience.askerId))
    // A task that waits for somebody is a reason to write to them, if they can open it.
    && !(room.unasked && audience.readerIds.includes(recipient))) {
    return 'I can reply here or write to them from a direct message with my owner.';
  }
  return null;
}
