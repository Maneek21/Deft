import type { ApprovalTarget } from './approval-action';
import { stripHtml } from './strip-html';

type Action = { action: string; params: any; approval_status: string; executed_at: string | null; error: string | null; result?: any; target?: ApprovalTarget | null };

function cleanParam(value: unknown): string {
  return typeof value === 'string' ? stripHtml(value).trim() : '';
}

function cleanActionLabel(action: string): string {
  const trimmed = (action || '').trim();
  return trimmed ? trimmed.replace(/_/g, ' ') : 'agent action';
}

export function agentActivityCopy(action: Action): string {
  const p = action.params && typeof action.params === 'object' ? action.params : {};
  const failed = Boolean(action.error || action.result?.error || action.result?.success === false
    || ['failed', 'error'].includes(action.result?.status));
  const completed = action.approval_status === 'approved' && Boolean(action.executed_at) && !failed;

  const title = cleanParam(p.title);
  // The name the project has now, as this reader may see it. The card's own name is from the day it was made.
  const projectName = cleanParam(action.target?.kind === 'project' ? action.target.name : p.project_name);
  const inProject = projectName ? ` in ${projectName}` : '';
  const taskId = cleanParam(p.task_identifier);
  const newStatus = cleanParam(p.new_status).replace(/_/g, ' ');
  const assignee = cleanParam(p.assignee_name);
  const spaceName = cleanParam(p.space_name);
  const knowledgeType = cleanParam(p.type);
  const wikiLabel = title || cleanParam(p.slug);

  if (completed) {
    switch (action.action) {
      case 'create_task':
      case 'task_create':
        return `${title ? `Created task “${title}”` : 'Created a task'}${inProject}`;
      case 'update_task_status':
        if (taskId && newStatus) return `Moved ${taskId} to ${newStatus}`;
        if (taskId) return `Updated status on ${taskId}`;
        return 'Updated task status';
      case 'assign_task':
        if (taskId && assignee) return `Assigned ${taskId} to ${assignee}`;
        if (taskId) return `Assigned ${taskId}`;
        return 'Assigned a task';
      case 'post_message':
        return spaceName ? `Posted in #${spaceName}` : 'Posted a message';
      case 'add_knowledge':
        if (title && knowledgeType) return `Added ${knowledgeType}: “${title}”`;
        if (title) return `Added knowledge: “${title}”`;
        return 'Added a knowledge entry';
      case 'wiki_write':
        return wikiLabel ? `Updated wiki: ${wikiLabel}` : 'Updated a wiki page';
      default:
        return cleanActionLabel(action.action);
    }
  }

  let subject: string;
  if (action.action === 'create_task' || action.action === 'task_create') {
    subject = `${title ? `task “${title}”` : 'a task'}${inProject}`;
  } else if (action.action === 'wiki_write') {
    subject = wikiLabel ? `wiki update: ${wikiLabel}` : 'a wiki update';
  } else if (action.action === 'update_task_status') {
    subject = taskId && newStatus
      ? `moving ${taskId} to ${newStatus}`
      : 'a task status update';
  } else if (action.action === 'assign_task') {
    subject = taskId && assignee
      ? `assigning ${taskId} to ${assignee}`
      : 'a task assignment';
  } else if (action.action === 'post_message') {
    subject = spaceName ? `a message in #${spaceName}` : 'a message';
  } else if (action.action === 'add_knowledge') {
    subject = title ? `knowledge entry “${title}”` : 'a knowledge entry';
  } else {
    subject = cleanActionLabel(action.action);
  }

  if (failed) return `Failed action: ${subject}`;
  if (action.approval_status === 'pending') return `Proposed ${subject}`;
  if (action.approval_status === 'rejected') return `Rejected proposal: ${subject}`;
  if (action.approval_status === 'expired') return `Expired proposal: ${subject}`;
  if (action.approval_status === 'approved') return `Approved, awaiting execution: ${subject}`;
  return `Action proposal: ${subject}`;
}
