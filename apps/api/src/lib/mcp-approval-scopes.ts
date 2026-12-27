import { inArray, or, sql, type SQL } from 'drizzle-orm';
import { agentActions } from '@deft/db/schema';

/**
 * In addition to the decision permission, a personal MCP token needs these scopes to
 * APPROVE a pending action of each kind over MCP. Approving runs the action,
 * so a token may approve only what it could do directly: each kind takes the
 * scopes of the tool a person would use to make that change themselves.
 *
 * A kind with no entry cannot be approved over MCP (the web is unchanged):
 * app_reminder_propose, which an owner or admin decides themselves.
 * Rejecting runs nothing and is not limited by this table.
 */
export const MCP_APPROVAL_WRITE_SCOPES: Readonly<Record<string, readonly string[]>> = {
  // Tasks: as task_create, task_update and comment_on_task.
  create_task: ['write:tasks'],
  task_create: ['write:tasks'],
  update_task_status: ['write:tasks'],
  bulk_update_tasks: ['write:tasks'],
  assign_task: ['write:tasks'],
  task_update: ['write:tasks'],
  comment_on_task: ['write:tasks'],
  add_task_comment: ['write:tasks'],
  set_due_date: ['write:tasks'],
  set_priority: ['write:tasks'],
  add_label: ['write:tasks'],
  close_task: ['write:tasks'],
  reopen_task: ['write:tasks'],
  add_dependency: ['write:tasks'],
  remove_dependency: ['write:tasks'],
  // A decision is tracked through the tasks it is linked to.
  link_decision_to_tasks: ['write:tasks'],
  mark_decision_implemented: ['write:tasks'],
  // A plan import creates projects (write:workspace) and their tasks.
  workspace_plan_import: ['write:workspace', 'write:tasks'],

  // Messages: as message_post and send_message.
  post_message: ['write:messages'],
  message_post: ['write:messages'],
  send_message: ['write:messages'],
  post_thread_reply: ['write:messages'],
  // A space canvas is the room's own content.
  write_canvas: ['write:messages'],
  // A document send posts the file into a room as a message.
  document_send: ['write:messages'],

  // Wiki and memory: as wiki_upsert and memory_write.
  wiki_write: ['write:wiki'],
  wiki_create: ['write:wiki'],
  wiki_update: ['write:wiki'],
  add_knowledge: ['write:wiki'],
  memory_update: ['write:wiki'],
  space_memory_set: ['write:wiki'],
  // Turning a note into a wiki page writes the wiki.
  note_to_wiki: ['write:wiki'],

  // App records: the module rule in module-action-visibility.ts also applies.
  module_record_create: ['write:modules'],
  module_record_update: ['write:modules'],
  module_record_archive: ['write:modules'],
  module_record_bulk_create: ['write:modules'],
  module_record_task_link: ['write:modules', 'write:tasks'],
  module_record_task_unlink: ['write:modules', 'write:tasks'],

  // Workspace write includes approval decisions. The independent approval
  // permission does not grant the workspace write needed to run these actions.
  create_note: ['write:workspace'],
  create_reminder: ['write:workspace'],
  create_plan: ['write:workspace'],
  manage_agent_employee: ['write:workspace'],
  manage_mcp_connection: ['write:workspace'],
  manage_triggers: ['write:workspace'],
  create_github_issue: ['write:workspace'],
  // Documents and sheets: as document_create, document_edit, sheet_write_cells and document_comment.
  create_document: ['write:workspace'],
  edit_document: ['write:workspace'],
  write_sheet_cells: ['write:workspace'],
  comment_on_document: ['write:workspace'],
  // The same App Run action can release an outbound connector write. Keep
  // its workspace permission in addition to the explicit App invocation grant.
  // Provider-specific owner and web-session checks still apply at release.
  app_run_invoke: ['invoke:apps', 'write:workspace'],
  app_record_mirror_nominate: ['write:workspace', 'write:modules'],

  // Reads that a narrow trust level can queue: nothing to write.
  list_agent_employees: [],
  get_agent_activity: [],
  get_agent_economics: [],
  space_memory_get: [],
  delegation_self_report: [],
  module_record_task_links: [],
  module_list: [],
  module_schema_get: [],
  module_record_search: [],
  module_record_query: [],
  module_record_get: [],
  module_record_incoming: [],
  module_record_latest_related: [],
};

/** Outbound connector tools (`mcp__server__tool`) need write:workspace alone. */
const CONNECTOR_TOOL_PREFIX = 'mcp__';

/** The action kinds a token with these scopes may approve over MCP. */
export function mcpApprovableActionNames(scopes: readonly string[]): string[] {
  return Object.entries(MCP_APPROVAL_WRITE_SCOPES)
    .filter(([, needed]) => needed.every((scope) => scopes.includes(scope)))
    .map(([action]) => action);
}

/** Rows a token with these scopes may approve over MCP; every other row reads as absent. */
export function mcpApprovableActionSql(scopes: readonly string[]): SQL {
  return or(
    inArray(agentActions.action, mcpApprovableActionNames(scopes)),
    scopes.includes('write:workspace')
      ? sql`left(${agentActions.action}, ${CONNECTOR_TOOL_PREFIX.length}) = ${CONNECTOR_TOOL_PREFIX}`
      : undefined,
  )!;
}
