import { MODULE_OPERATION_DEFINITIONS, MODULE_OPERATION_NAMES, type ModuleOperationName } from '@deft/shared/modules';
import { isRuntimeWorkflowTool } from '../../app-runtime-workflow-tools.js';
import { HUMAN_DOCUMENT_TOOL_DESCRIPTIONS } from '../documents.js';
import { personalMentionGuidance, personalMentionQuery, personalRetryKey, personalDueDateGuidance } from './schema-helpers.js';
import { isRecordValue } from './shared.js';
import { HUMAN_READ_TOOLS, HUMAN_WRITE_TOOLS, compatibilityTools } from './registry.js';

function withoutCallerSlug(schema: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(schema));
  if (clone?.inputSchema?.properties) delete clone.inputSchema.properties.caller_employee_slug;
  if (Array.isArray(clone?.inputSchema?.required)) {
    clone.inputSchema.required = clone.inputSchema.required.filter((r: string) => r !== 'caller_employee_slug');
  }
  return clone;
}

export function buildHumanToolSchemas(agentSchemas: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const compatibilitySchemas = compatibilityTools.map(tool => tool.schema());
  const existing = [...agentSchemas]
    .filter((schema) => {
      const name = String(schema.name ?? '');
      return HUMAN_READ_TOOLS.has(name) || HUMAN_WRITE_TOOLS.has(name);
    })
    .map((schema) => {
      const next = withoutCallerSlug(schema);
      if (isRuntimeWorkflowTool(String(next.name))) return next;
      // M8: a person's document tools: their own description, and no work item (that is an employee's).
      const documentDescription = HUMAN_DOCUMENT_TOOL_DESCRIPTIONS[String(next.name)];
      if (documentDescription) {
        next.description = documentDescription;
        const documentInput = next.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
        if (documentInput?.properties) delete documentInput.properties.work_item_id;
        // Fix round 1 (I5): a person's edit is identified by its idempotency_key, so it is required.
        if ((String(next.name) === 'document_edit' || String(next.name) === 'sheet_write_cells') && documentInput) {
          documentInput.properties = {
            ...(documentInput.properties ?? {}),
            idempotency_key: { type: 'string', description: 'Required. Stable key for this edit: reuse it when you retry the same edit.' },
          };
          documentInput.required = [...new Set([...(documentInput.required ?? []), 'idempotency_key'])];
        }
      }
      // Personal tools inherit the employee input shapes, but act as the connected person.
      if (next.name === 'native_mentions_search') {
        next.description = personalMentionGuidance;
        const input = next.inputSchema;
        if (isRecordValue(input) && isRecordValue(input.properties) && isRecordValue(input.properties.query)) {
          input.properties.query.description = personalMentionQuery;
        }
      }
      if (next.name === 'task_create' || next.name === 'task_update') {
        const action = next.name === 'task_create' ? 'Create a task and optional subtasks.'
          : 'Update a task. Deft rejects a patch containing only patch.due_date or patch.comment or both. With supported changes, it ignores patch.due_date and patch.comment. ' + personalDueDateGuidance
            + ' Use comment_on_task for comments. Keeping the same assignee does not queue work again.';
        next.description = action + ' Assigning an agent employee attempts dispatch. Assignment does not prove completion.';
      }
      if (next.name === 'events_query') {
        next.description = 'Read the calendar and connected-tool events you can see that are nearest to now, latest first: 50 unless limit says otherwise. It has no filter by type, source or time. With read:calendar, use calendar_list for a time range.';
        const input = next.inputSchema;
        if (isRecordValue(input) && isRecordValue(input.properties)) input.properties = { limit: input.properties.limit };
      }
      if (next.name === 'message_post') {
        next.description = 'Post to a space or thread as the connected person. Prefer send_message.';
      }
      if (HUMAN_WRITE_TOOLS.has(String(next.name))) {
        const operationName = String(next.name) as ModuleOperationName;
        const isModuleWrite = MODULE_OPERATION_NAMES.includes(operationName)
          && MODULE_OPERATION_DEFINITIONS[operationName].mode === 'write';
        next.description = `${next.description ?? ''} Acts as the connected person with the matching write permission. Reuse idempotency_key only for the same intent.`;
        next.annotations = {
          ...(next.annotations as Record<string, unknown> | undefined),
          readOnlyHint: false,
          destructiveHint: isModuleWrite
            ? MODULE_OPERATION_DEFINITIONS[operationName].destructive
            : false,
        };
        const inputSchema = next.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
        if (inputSchema?.properties && !inputSchema.properties.idempotency_key) {
          inputSchema.properties.idempotency_key = {
            type: 'string',
            description: personalRetryKey,
          };
        }
        if (isModuleWrite && inputSchema) {
          inputSchema.required = [...new Set([...(inputSchema.required ?? []), 'idempotency_key'])];
        }
        if (String(next.name) === 'memory_write') {
          next.description = `${next.description ?? ''} Prefer wiki_upsert for durable company knowledge because wiki_upsert can update an existing page by slug/title and keeps better receipts.`;
        }
        if (next.name === 'task_update' || next.name === 'message_post' || next.name === 'send_message') {
          const source = inputSchema?.properties?.source_message_id;
          if (isRecordValue(source)) source.description = 'Ignored for personal calls.';
        }
        if (next.name === 'task_update') {
          const patch = inputSchema?.properties?.patch;
          if (isRecordValue(patch) && isRecordValue(patch.properties)) {
            const { due_date, comment } = patch.properties;
            if (isRecordValue(due_date)) due_date.description = 'Ignored. The patch is rejected without a supported field. ' + personalDueDateGuidance;
            if (isRecordValue(comment)) comment.description = 'Ignored. The patch is rejected without a supported field. Use comment_on_task.';
          }
        }
        if (String(next.name) === 'task_create' && inputSchema?.properties) {
          next.description = `${next.description ?? ''} With read:workspace, use resolve_targets or resolve_project and resolve_member for unclear names. Otherwise ask for exact IDs. Never guess.`;
          inputSchema.properties.project_name = {
            type: 'string',
            description: 'Use the exact project name or ask for a confirmed project_id.',
          };
          const assignee = inputSchema.properties.assignee_name;
          if (isRecordValue(assignee)) assignee.description = 'Use a confirmed name or ask for the exact assignee ID.';
          inputSchema.properties.project_identifier = {
            type: 'string',
            description: 'Optional project prefix/key such as MKT or MKT-18. Deft resolves the project inside the user org.',
          };
          inputSchema.properties.assignee_email = {
            type: 'string',
            description: 'Optional assignee email. Use this when you know the person email but not the user id.',
          };
          inputSchema.properties.due_date = {
            type: 'string',
            description: 'Optional ISO date/timestamp for the task due date.',
          };
          inputSchema.properties.start_date = {
            type: 'string',
            description: 'Optional ISO date/timestamp for the task start date.',
          };
          inputSchema.properties.estimation = {
            type: 'string',
            description: 'Optional human estimation such as 30m, 2h, or 1d.',
          };
        }
        if (String(next.name) === 'send_message' && inputSchema?.properties) {
          next.description = 'Send to a space, thread or person as the connected person with write:messages. Prefer this over message_post. With read:workspace, use resolve_member for people. With read:messages, use resolve_space for spaces. If a lookup is unavailable or ambiguous, ask for exact IDs. Never guess. Reuse idempotency_key only for the same intent.';
          inputSchema.properties.space_id = { type: 'string', description: 'Exact target space ID.' };
          inputSchema.properties.space_name = { type: 'string', description: 'Use the exact space name or ask for a confirmed space ID.' };
          inputSchema.properties.thread_id = { type: 'string', description: 'Optional parent message id; sends as a thread reply.' };
          inputSchema.properties.user_id = { type: 'string', description: 'Optional DM target user id.' };
          inputSchema.properties.email = { type: 'string', description: 'Optional DM target email.' };
          inputSchema.properties.person_name = { type: 'string', description: 'Use a confirmed name or ask for the exact user_id.' };
          (next.inputSchema as Record<string, unknown>).additionalProperties = true;
        }
      } else {
        next.description = `${next.description ?? ''} Human personal-MCP read: scoped to the token owner's Deft permissions.`;
        next.annotations = { ...(next.annotations as Record<string, unknown> | undefined), readOnlyHint: true };
      }
      return next;
    });
  const existingNames = new Set(existing.map((schema) => String(schema.name ?? '')));
  return [
    ...compatibilitySchemas.filter((schema) => !existingNames.has(String(schema.name ?? ''))),
    ...existing,
  ];
}
