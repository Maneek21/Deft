export type ConfirmedAction = {
  action: string;
  params?: unknown;
  result?: unknown;
  /** Set when the approved action failed to execute. */
  error?: string | null;
};

/** What writes a Knowledge page. */
const KNOWLEDGE_PAGES = new Set(['wiki_write', 'add_knowledge', 'note_to_wiki']);

/** Where the line is read. */
export type ConfirmationReader = {
  /** The time zone of the person a reminder is for. */
  timezone?: string;
  /** Their own chat with the agent, which nobody else reads: a Knowledge page is said by its title. */
  ownChat?: boolean;
};

function record(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function titleFrom(params: Record<string, any>, result: Record<string, any>) {
  return typeof result.title === 'string' ? result.title : typeof params.title === 'string' ? params.title : '';
}

function humanize(value: unknown) {
  return typeof value === 'string' ? value.replace(/_/g, ' ') : String(value ?? '');
}

/** "Wed, Dec 23, 2026, 6:03 PM GMT+5:30", or the words as given when they are no date. */
function momentText(value: unknown, timezone = 'UTC'): string {
  const at = new Date(String(value));
  if (Number.isNaN(at.getTime())) return String(value);
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: timezone,
  }).format(at).replace(/\u202f/g, ' ');
}

/** ` [Open it](/d/<id>)` for the document a result names, else nothing: the page checks access. */
function documentLink(result: Record<string, any>): string {
  const id = [result.document_id, result.canvas_document_id, result.note_id]
    .find((value) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value));
  return id ? ` [Open it](/d/${id})` : '';
}

/**
 * The note and canvas aliases and create_document: their outcomes never name
 * the document (fix round 5), and those of a Knowledge page never name the page.
 */
const UNNAMED_FAILURES: Readonly<Record<string, string>> = {
  create_document: 'Create document did not complete.',
  create_note: 'Create note did not complete.',
  write_canvas: 'Write canvas did not complete.',
  wiki_write: 'Wiki write did not complete.',
  add_knowledge: 'Add knowledge did not complete.',
  note_to_wiki: 'Note to wiki did not complete.',
};

export function summarizeConfirmedAction(action: ConfirmedAction, reader: ConfirmationReader = {}) {
  const params = record(action.params);
  const result = record(action.result);
  const title = titleFrom(params, result);
  const page = reader.ownChat && title.trim() ? ` "${title.trim()}"` : '';

  switch (action.action) {
    case 'create_task':
    case 'task_create': {
      const identifier = typeof result.identifier === 'string'
        ? result.identifier
        : typeof result.prefix === 'string' && typeof result.number === 'number'
          ? `${result.prefix}-${result.number}`
          : 'the task';
      const subtasks = Array.isArray(result.subtasks) ? result.subtasks.length : 0;
      const link = result.linked_record && typeof result.linked_record === 'object' ? result.linked_record as Record<string, unknown> : null;
      const linkNote = !link ? '' : link.error
        ? ' It could not be linked to the App record; link it from the record.'
        : ' Linked to the App record.';
      return `Created ${identifier}${title ? `: ${title}` : ''}${subtasks ? ` with ${subtasks} subtasks` : ''}.${linkNote}`;
    }
    case 'update_task_status': {
      const task = params.task_identifier ?? result.task_identifier;
      const status = humanize(result.new_status ?? params.new_status);
      return status ? `${task ?? 'The task'} is now ${status}.` : `Changed the status of ${task ?? 'the task'}.`;
    }
    case 'assign_task':
      return `Assigned ${params.task_identifier ?? 'the task'}${params.assignee_name ? ` to ${params.assignee_name}` : ''}.`;
    case 'comment_on_task':
      return `Added a comment to ${params.task_identifier ?? 'the task'}.`;
    case 'set_due_date':
      return params.task_identifier || params.due_date || result.due_date
        ? `Set ${params.task_identifier ?? 'the task'} due date to ${params.due_date ?? result.due_date ?? 'the requested date'}.` : 'Set the due date of the task.';
    case 'post_message':
      return `Posted the message${result.space ?? params.space_name ? ` in #${String(result.space ?? params.space_name).replace(/^#/, '')}` : ''}.`;
    case 'post_thread_reply':
      return 'Posted the reply in the selected thread.';
    // In a room a page is said without its title, and without its slug, which is the title.
    case 'wiki_write':
      return `${result.action === 'updated' ? 'Updated' : 'Created'} ${page ? `the wiki page${page}` : 'a wiki page'}.`;
    case 'add_knowledge':
      return page ? `Saved${page} to knowledge.` : 'Saved the item to knowledge.';
    case 'note_to_wiki':
      return `Published ${page.trim() || 'the document'} to Knowledge for the whole workspace.`;
    // M7: posted in the chat, so none of these names the document (rule C4,
    // fix round 5 for the note and canvas aliases): the link opens it only for
    // the people who can, and its title is theirs to read there.
    case 'create_note':
    case 'create_document':
      return `Created a document.${documentLink(result)}`;
    // S1: never the comment's text or the document's title.
    case 'comment_on_document':
      return `Added the comment.${documentLink(result)}`;
    case 'edit_document':
      return `${result.status === 'partially_accepted' ? 'Applied part of the suggested edit.' : 'Applied the suggested edit.'}${documentLink({ ...params, ...result })}`;
    case 'write_canvas':
      return `Updated the canvas.${documentLink(result)}`;
    case 'create_reminder':
      return `Set the reminder${params.remind_at ? ` for ${momentText(params.remind_at, reader.timezone)}` : ''}.`;
    case 'app_reminder_propose':
      // Guests of the room read this: nothing of the app.
      return 'Set the reminder.';
    case 'link_decision_to_tasks': {
      const count = Array.isArray(params.task_ids) ? params.task_ids.length : Number(result.linked_count ?? 0);
      return `Linked the decision to ${count || 'the selected'} task${count === 1 ? '' : 's'}.`;
    }
    case 'mark_decision_implemented':
      return 'Marked the decision as implemented.';
    case 'add_dependency':
      return `Linked ${params.source_task_identifier ?? 'the source task'} to ${params.target_task_identifier ?? 'the target task'}.`;
    default:
      return `Completed ${humanize(action.action)}.`;
  }
}

/** Plain label for an approved action that did not complete. */
export function summarizeFailedAction(action: ConfirmedAction, reader: ConfirmationReader = {}) {
  const params = record(action.params);
  // M7: a document's title is never posted in the chat (rule C4; the note and canvas aliases since fix round 5).
  if (Object.hasOwn(UNNAMED_FAILURES, action.action) && !(reader.ownChat && KNOWLEDGE_PAGES.has(action.action))) return UNNAMED_FAILURES[action.action]!;
  if (action.action === 'edit_document') return 'Edit document did not complete.';
  const target = typeof params.title === 'string' && params.title.trim()
    ? params.title.trim()
    : typeof params.task_identifier === 'string' && params.task_identifier.trim()
      ? params.task_identifier.trim()
      : '';
  const label = humanize(action.action);
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}${target ? ` "${target}"` : ''} did not complete.`;
}

export function formatApprovalConfirmation(actions: ConfirmedAction[], reader: ConfirmationReader = {}) {
  const succeeded = actions.filter((action) => !action.error).map((action) => summarizeConfirmedAction(action, reader));
  const failed = actions.filter((action) => action.error).map((action) => summarizeFailedAction(action, reader));
  const lines: string[] = [];
  if (succeeded.length === 1) {
    lines.push(`Done - ${succeeded[0]}`);
  } else if (succeeded.length > 1) {
    lines.push(`Done - completed ${succeeded.length} approved actions.`, ...succeeded.map((summary) => `- ${summary}`));
  }
  if (failed.length === 1) {
    lines.push(`Failed - ${failed[0]}`);
  } else if (failed.length > 1) {
    lines.push(`Failed - ${failed.length} approved actions did not complete.`, ...failed.map((summary) => `- ${summary}`));
  }
  return lines.join('\n');
}
