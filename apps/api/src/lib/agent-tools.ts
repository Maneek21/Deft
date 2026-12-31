import { APP_REMINDER_ACTION, APP_REMINDER_DESCRIPTION, APP_REMINDER_PROPERTIES, APP_REMINDER_REQUIRED } from './app-reminder-action.js';
import {
  NATIVE_MENTION_CONTENT_GUIDANCE,
  NATIVE_MENTION_PERSON_TOOL_SCHEMAS,
  NATIVE_MENTION_RESOLVE_FLAT_INPUT_SCHEMA,
} from './native-mention-agent-contract.js';
import { MODULE_OPERATION_DESCRIPTIONS } from './module-tool-descriptions.js';
import { RUNTIME_WORKFLOW_TOOL_SCHEMAS } from './app-runtime-workflow-tools.js';
import type Anthropic from '@anthropic-ai/sdk';
import {
  MODULE_OPERATION_NAMES,
  getModuleOperationInputJsonSchema,
  type ModuleOperationName,
} from '@deft/shared/modules';
import {
  APP_ACTION_OPERATION_DESCRIPTIONS,
  APP_ACTION_OPERATION_JSON_SCHEMAS,
  APP_ACTION_OPERATION_NAMES,
} from './app-action-operations.js';

const STRIPPED_JSON_SCHEMA_KEYS = new Set(['pattern', 'minLength', 'maxLength', 'propertyNames']);
const MAX_SAFE_INT_SCHEMA_BOUND = 9007199254740991;
const MIN_SAFE_INT_SCHEMA_BOUND = -9007199254740991;

function compactJsonSchemaNode(node: unknown, isPropertiesMap = false): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => compactJsonSchemaNode(item, false));
  }
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (!isPropertiesMap) {
      if (STRIPPED_JSON_SCHEMA_KEYS.has(key)) continue;
      if (key === 'maximum' && value === MAX_SAFE_INT_SCHEMA_BOUND) continue;
      if (key === 'minimum' && value === MIN_SAFE_INT_SCHEMA_BOUND) continue;
    }
    out[key] = compactJsonSchemaNode(value, !isPropertiesMap && key === 'properties');
  }
  return out;
}

/**
 * Strip Zod regex/safe-integer bound noise from advertised LLM JSON schemas.
 * Server-side Zod validation still enforces every constraint before execution.
 */
export function compactJsonSchemaForLlm<T>(schema: T): T {
  return compactJsonSchemaNode(schema, false) as T;
}

const NATIVE_RESULT_GUIDANCE: Readonly<Record<string, string>> = Object.freeze({
  capability_list:
    'Returns { resource, actions }; each binding is in result.actions, including binding_id. Inspect the result before planning capability_get and never assume an array position.',
  capability_get:
    'Returns { action, resource, inputs }; the binding id is result.action.binding_id. Inspect result.inputs before planning invocation.',
  app_binding_invoke:
    'Use exactly the selections and user_inputs required by an observed capability_get result.inputs; never invent input keys.',
});

function nativeDescription(name: string, description: string): string {
  const resultGuidance = NATIVE_RESULT_GUIDANCE[name];
  return resultGuidance ? `${description} ${resultGuidance}` : description;
}


function moduleOperationInputSchema(
  operation: ModuleOperationName,
): Anthropic.Tool['input_schema'] {
  return compactJsonSchemaForLlm(getModuleOperationInputJsonSchema(operation, {
    require_write_idempotency: true,
  })) as unknown as Anthropic.Tool['input_schema'];
}

/**
 * The native Defty adapter is generated from the same shared operation
 * vocabulary and request schemas used by MCP. Modules never add tools of
 * their own, so installing a manifest cannot expand Defty's capabilities.
 */
export const MODULE_AGENT_TOOLS: Anthropic.Tool[] = MODULE_OPERATION_NAMES.map(
  (name) => ({
    name,
    description: nativeDescription(name, MODULE_OPERATION_DESCRIPTIONS[name]),
    input_schema: moduleOperationInputSchema(name),
  }),
);

/** Fixed host-owned App operations; installed Apps never add native tools. */
export const APP_ACTION_AGENT_TOOLS: Anthropic.Tool[] = APP_ACTION_OPERATION_NAMES.map(
  (name) => ({
    name,
    description: nativeDescription(name, APP_ACTION_OPERATION_DESCRIPTIONS[name]),
    input_schema: compactJsonSchemaForLlm(APP_ACTION_OPERATION_JSON_SCHEMAS[name]) as Anthropic.Tool['input_schema'],
  }),
);

/**
 * The tools that only work on installed Apps and their records. app_run_get is
 * not one of them: runs of connected tools exist without an App.
 */
export const APP_TOOL_NAMES: ReadonlySet<string> = new Set([
  APP_REMINDER_ACTION,
  'app_runtime_action_request',
  ...[...RUNTIME_WORKFLOW_TOOL_SCHEMAS, ...MODULE_AGENT_TOOLS, ...APP_ACTION_AGENT_TOOLS]
    .map((tool) => tool.name).filter((name) => name !== 'app_run_get'),
]);

/**
 * Offered to Defty in a conversation other people can read, in place of the
 * lookups that are always refused there. It is in no other tool list and not
 * in SHARED_CONVERSATION_TOOLS, so a call is refused like a call to those.
 */
export const ASK_IN_DIRECT_MESSAGE_TOOL: Anthropic.Tool = {
  name: 'ask_in_direct_message',
  description: 'Call this when the request needs a lookup of people, channels, workload, what a person did, workspace stats, decisions, saved memories, spreadsheet cells, the calendar or App records. Not for what was written in this conversation: search_messages reads that.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
};

const DEFTY_NATIVE_MENTIONS_SEARCH_DESCRIPTION =
  'Find authorized people, agents, tasks and wikis. Copy the exact returned token into existing governed content writes; never invent IDs or use display labels as identity. Follow the native @ reference rules in the instructions.';

export const AGENT_TOOLS: Anthropic.Tool[] = [
  ...RUNTIME_WORKFLOW_TOOL_SCHEMAS.map(tool => ({ name: tool.name, description: tool.description,
    input_schema: compactJsonSchemaForLlm(tool.inputSchema) as Anthropic.Tool['input_schema'] })),
  {name:'app_runtime_action_request',description:'Request one declared Runtime action for a binding supplied in authorized context. The assigned owner must approve exact input before any external effect. Owner policy can deny requests; installation grants no autonomy. Never invent a binding or actor.',
    input_schema:{type:'object',additionalProperties:false,properties:{runtime_binding_id:{type:'string',format:'uuid'},idempotency_key:{type:'string',minLength:1,maxLength:80},input:{type:'object',additionalProperties:{anyOf:[{type:'string',maxLength:16384},{type:'number'},{type:'boolean'}]}}},required:['runtime_binding_id','idempotency_key','input']}},
  ...NATIVE_MENTION_PERSON_TOOL_SCHEMAS.map(tool => ({
    name: tool.name,
    description: tool.name === 'native_mentions_search' ? DEFTY_NATIVE_MENTIONS_SEARCH_DESCRIPTION : tool.description,
    input_schema: compactJsonSchemaForLlm(
      tool.name === 'native_mentions_resolve' ? NATIVE_MENTION_RESOLVE_FLAT_INPUT_SCHEMA : tool.inputSchema,
    ) as Anthropic.Tool['input_schema'],
  })),
  {
    name: 'search_members',
    description: 'Resolve ONE person or agent by name or user ID in this workspace before assignment. Works without native mentions. Returns member or an explicit no-match/ambiguity with candidates; never choose an ambiguous person.',
    input_schema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 120 } }, required: ['query'] },
  },
  {
    name: 'list_spaces',
    description: 'Discover readable chat rooms and their exact names/IDs. Returns public rooms and private rooms you belong to. Use before selecting a room whose name is uncertain; absence does not prove an inaccessible room does not exist.',
    input_schema: { type: 'object', properties: { query: { type: 'string', maxLength: 120 }, limit: { type: 'integer', minimum: 1, maximum: 50 }, offset: { type: 'integer', minimum: 0 } }, required: [] },
  },
  {
    name: 'search_messages',
    description:
      'Search readable chat messages by literal keywords. Discover uncertain room names with list_spaces. Omit query only with an exact room ID/name to read latest messages. Empty search results do not establish that no conversations exist.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Optional literal keywords; omit to read latest messages in a resolved room' },
        space_id: { type: 'string', description: 'Exact room ID from list_spaces' },
        space_name: { type: 'string', description: 'Optional: filter to a specific space name' },
        author_name: { type: 'string', description: 'Optional: filter by message author name' },
        limit: { type: 'number', description: 'Max results (default 10)' },
      },
      required: [],
    },
  },
  {
    name: 'list_my_tasks',
    description:
      "Return tasks assigned to the current caller (primary assignee or in task_assignees). Defaults to active tasks only (excludes done and cancelled); pass a status to override.",
    input_schema: {
      type: 'object' as const,
      properties: {
        status: {
          type: 'string',
          description: 'Optional status filter (backlog, todo, in_progress, in_review, done, cancelled)',
        },
      },
      required: [],
    },
  },
  {
    name: 'search_tasks',
    description:
      'Search readable tasks by title, description or project name. For a project summary, discover the project with list_projects then filter project_name without query to list its tasks. Structural person/project filters return explicit no-match or ambiguity instead of broadening results.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search by title or description keywords' },
        status: {
          type: 'string',
          description: 'Filter by status: backlog, todo, in_progress, in_review, done',
        },
        assignee_name: { type: 'string', description: 'Filter by assignee name' },
        project_name: { type: 'string', description: 'Filter by project name' },
        priority: { type: 'string', description: 'Filter by priority: p0, p1, p2, p3' },
        overdue: { type: 'boolean', description: 'If true, only return overdue tasks' },
      },
      required: [],
    },
  },
  {
    name: 'get_task_detail',
    description: 'Get current task details, readable subtasks with their statuses and owners, comments, activity, and exact record URLs. Use this for questions about remaining subtasks; do not infer them from the description or old comments. Use returned URLs when linking records.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: {
          type: 'string',
          description: 'Task ID like DEFT-5 or the task UUID',
        },
      },
      required: ['task_identifier'],
    },
  },
  {
    name: 'create_task',
    description: 'Create a new task in a project. REQUIRES USER APPROVAL.',
    input_schema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Task title' },
        project_name: { type: 'string', description: 'The exact name of the project (e.g., "Deft v1")' },
        priority: {
          type: 'string',
          enum: ['p0', 'p1', 'p2', 'p3'],
          description: 'Priority',
        },
        assignee_name: { type: 'string', description: 'Assignee name' },
        due_date: { type: 'string', description: 'Due date in YYYY-MM-DD format' },
        description: { type: 'string', description: 'Task description. ' + NATIVE_MENTION_CONTENT_GUIDANCE },
        subtasks: {
          type: 'array',
          description:
            'Optional real subtasks to create under this task. Use this when the user asks for subtasks, checklist items, child tasks, or a multi-step task breakdown. Do not put requested subtasks only in the description.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Subtask title' },
              description: { type: 'string', description: 'Optional subtask description. ' + NATIVE_MENTION_CONTENT_GUIDANCE },
              assignee_name: { type: 'string', description: 'Optional subtask assignee name' },
              due_date: { type: 'string', description: 'Optional due date in YYYY-MM-DD format' },
              priority: {
                type: 'string',
                enum: ['p0', 'p1', 'p2', 'p3'],
                description: 'Optional subtask priority',
              },
              depends_on: {
                type: 'array',
                items: { type: 'number' },
                description: 'Optional 1-based numbers of earlier subtasks that must finish before this subtask.',
              },
            },
            required: ['title'],
          },
        },
        source_message_id: {
          type: 'string',
          description:
            'Optional — id of the chat message that prompted this task. Usually set automatically; leave empty unless you are linking to a specific different message.',
        },
        link_record: {
          type: 'string',
          description:
            'Optional — the resource_id (module_record:...) of an app record to link the new task to, from module_record_search or module_record_get. '
            + 'Set it whenever the user asks for a task for, from or linked to an app record: the same approval creates the task and links it. '
            + 'Do not plan a separate module_record_task_link for a task you are creating; it does not exist until approval.',
        },
      },
      required: ['title', 'project_name'],
    },
  },
  {
    name: 'update_task_status',
    description: 'Change the status of a task. REQUIRES USER APPROVAL.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: { type: 'string', description: 'Task ID like DEFT-5' },
        new_status: {
          type: 'string',
          enum: ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'],
        },
      },
      required: ['task_identifier', 'new_status'],
    },
  },
  {
    name: 'bulk_update_tasks',
    description: 'Apply one reviewed update to 2-50 tasks atomically. Use when the user asks to change several named tasks together. REQUIRES USER APPROVAL.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifiers: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          maxItems: 50,
          description: 'Exact task keys such as BUY-1, OPS-2, or task UUIDs.',
        },
        updates: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'] },
            priority: { type: 'string', enum: ['p0', 'p1', 'p2', 'p3'] },
            assignee_name: { type: 'string' },
            due_date: { type: ['string', 'null'] },
            start_date: { type: ['string', 'null'] },
            estimation: { type: ['string', 'null'] },
            add_label_names: { type: 'array', items: { type: 'string' }, maxItems: 50 },
            remove_label_names: { type: 'array', items: { type: 'string' }, maxItems: 50 },
          },
        },
      },
      required: ['task_identifiers', 'updates'],
    },
  },
  {
    name: 'assign_task',
    description: 'Assign a task to a team member. REQUIRES USER APPROVAL.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: { type: 'string', description: 'Task ID like DEFT-5' },
        assignee_name: {
          type: 'string',
          description: 'Name of the person to assign to',
        },
      },
      required: ['task_identifier', 'assignee_name'],
    },
  },
  {
    name: 'comment_on_task',
    description:
      'Add a comment to a task. Use this to share an update, note a blocker, or answer a question visible on the task card.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: { type: 'string', description: 'Task ID like DEFT-5 or the task UUID' },
        content: { type: 'string', description: 'Comment body (markdown). ' + NATIVE_MENTION_CONTENT_GUIDANCE },
      },
      required: ['task_identifier', 'content'],
    },
  },
  {
    name: 'set_due_date',
    description:
      'Set or clear a task due date. Pass an ISO date string (YYYY-MM-DD) or omit due_date to clear.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: { type: 'string', description: 'Task ID like DEFT-5' },
        due_date: {
          type: 'string',
          description: 'Due date in YYYY-MM-DD or ISO-8601 format. Omit or empty to clear.',
        },
      },
      required: ['task_identifier'],
    },
  },
  {
    name: 'set_priority',
    description: 'Change the priority of a task (p0 = urgent through p3 = low).',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: { type: 'string', description: 'Task ID like DEFT-5' },
        priority: { type: 'string', enum: ['p0', 'p1', 'p2', 'p3'] },
      },
      required: ['task_identifier', 'priority'],
    },
  },
  {
    name: 'add_label',
    description:
      'Attach a label to a task. If the label does not exist yet it is created with a default color.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: { type: 'string', description: 'Task ID like DEFT-5' },
        label_name: { type: 'string', description: 'Label text' },
        color: { type: 'string', description: 'Optional hex color for new labels' },
      },
      required: ['task_identifier', 'label_name'],
    },
  },
  {
    name: 'close_task',
    description: 'Mark a task as done. Thin wrapper over update_task_status.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: { type: 'string', description: 'Task ID like DEFT-5' },
      },
      required: ['task_identifier'],
    },
  },
  {
    name: 'reopen_task',
    description: 'Move a done/cancelled task back to todo.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: { type: 'string', description: 'Task ID like DEFT-5' },
      },
      required: ['task_identifier'],
    },
  },
  {
    name: 'create_reminder',
    description:
      'Set a durable reminder for the user. Fires a notification at remind_at. Reminder survives server restarts. Use for "remind me to ..." style requests.',
    input_schema: {
      type: 'object' as const,
      properties: {
        content: {
          type: 'string',
          description:
            'Reminder text that will appear in the notification title + body.',
        },
        remind_at: {
          type: 'string',
          description:
            'Fire time as ISO-8601 datetime (e.g. 2026-04-20T09:00:00Z). Must be in the future.',
        },
      },
      required: ['content', 'remind_at'],
    },
  },
  {
    name: APP_REMINDER_ACTION,
    description: APP_REMINDER_DESCRIPTION,
    input_schema: { type: 'object' as const, properties: APP_REMINDER_PROPERTIES, required: APP_REMINDER_REQUIRED },
  },
  {
    name: 'add_dependency',
    description:
      'Link two tasks with a relationship. "blocks" / "blocked_by" are orderings (A must finish before B); "relates_to" and "duplicates" are semantic pointers. Refuses edges that would close a cycle.',
    input_schema: {
      type: 'object' as const,
      properties: {
        source_task_identifier: { type: 'string', description: 'From task ID like DEFT-5' },
        target_task_identifier: { type: 'string', description: 'To task ID like DEFT-9' },
        type: {
          type: 'string',
          enum: ['blocks', 'blocked_by', 'relates_to', 'duplicates'],
        },
      },
      required: ['source_task_identifier', 'target_task_identifier', 'type'],
    },
  },
  {
    name: 'remove_dependency',
    description: 'Remove a previously-added task relationship.',
    input_schema: {
      type: 'object' as const,
      properties: {
        source_task_identifier: { type: 'string' },
        target_task_identifier: { type: 'string' },
        type: {
          type: 'string',
          enum: ['blocks', 'blocked_by', 'relates_to', 'duplicates'],
        },
      },
      required: ['source_task_identifier', 'target_task_identifier', 'type'],
    },
  },
  {
    name: 'post_message',
    description: 'Post a message in a chat space. REQUIRES USER APPROVAL.',
    input_schema: {
      type: 'object' as const,
      properties: {
        space_name: {
          type: 'string',
          description: 'Name of the space (e.g., "general", "engineering")',
        },
        content: { type: 'string', description: 'Message content. ' + NATIVE_MENTION_CONTENT_GUIDANCE },
      },
      required: ['space_name', 'content'],
    },
  },
  {
    name: 'get_workspace_stats',
    description:
      'Get workspace statistics like tasks completed, tasks created, messages sent, active contributors over a time period',
    input_schema: {
      type: 'object' as const,
      properties: {
        time_range: {
          type: 'string',
          enum: ['7d', '14d', '30d'],
          description: 'Time range for statistics',
        },
        metric: {
          type: 'string',
          description:
            'Optional: specific metric to retrieve (tasks_completed, tasks_created, messages_sent, active_users). Omit for all metrics.',
        },
      },
      required: ['time_range'],
    },
  },
  {
    name: 'get_team_workload',
    description:
      'Get each person\'s tasks: to do (backlog included), in progress, in review, overdue, due this week, and finished in the last days. A task with a co-assignee counts for both. Shows who has the most work',
    input_schema: {
      type: 'object' as const,
      properties: {
        days: {
          type: 'integer',
          minimum: 1,
          maximum: 90,
          description: 'Optional: count tasks finished in this many days (default 7)',
        },
        project_name: {
          type: 'string',
          description: 'Optional: filter by project name',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_project_progress',
    description:
      'Get project completion stats including % done, tasks by status, recent activity, and blockers',
    input_schema: {
      type: 'object' as const,
      properties: {
        project_name: {
          type: 'string',
          description: 'Project name to get progress for',
        },
      },
      required: ['project_name'],
    },
  },
  {
    name: 'list_projects',
    description:
      'List all projects in the workspace. Call this BEFORE proposing a write action that names a project, to verify the project actually exists. Returns project id, name, prefix, and whether archived. Empty array means no projects exist yet — in that case, do not propose to attach a task to any project; either ask the user to create a project first, or propose with project_name="".',
    input_schema: {
      type: 'object' as const,
      properties: {
        include_archived: {
          type: 'boolean',
          description: 'Whether to include archived/deleted projects (default false)',
        },
      },
      required: [],
    },
  },
  {
    name: 'remember',
    description:
      "Store a fact or preference for the user who asked. Use 'conversation' scope for this chat, 'user' scope for all future conversations with this user. Only that user can recall it. Team-wide knowledge is not stored here: propose a wiki page instead.",
    input_schema: {
      type: 'object' as const,
      properties: {
        key: { type: 'string', description: 'Short label for the memory (e.g., "preferred_language", "project_focus")' },
        value: { type: 'string', description: 'The fact or preference to remember' },
        scope: {
          type: 'string',
          enum: ['conversation', 'user'],
          description: "'conversation' = this chat only, 'user' = all future conversations with this user",
        },
      },
      required: ['key', 'value', 'scope'],
    },
  },
  {
    name: 'recall',
    description:
      'Retrieve stored facts and preferences. Omit key to get all memories for the scope.',
    input_schema: {
      type: 'object' as const,
      properties: {
        key: { type: 'string', description: 'Optional: specific memory key to retrieve' },
        scope: {
          type: 'string',
          enum: ['conversation', 'user', 'org'],
          description: "Optional: filter by scope. Omit to get all (user + conversation + org).",
        },
      },
      required: [],
    },
  },
  {
    name: 'search_decisions',
    description:
      'Search past team decisions. Use when someone asks "what did we decide about X" or "why did we choose Y".',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keywords' },
        space_name: { type: 'string', description: 'Optional: filter by channel' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_user_activity',
    description:
      "Get a person's recent activity: tasks they changed, messages they sent, tasks assigned to them. Use for questions about what someone has been working on.",
    input_schema: {
      type: 'object' as const,
      properties: {
        user_name: { type: 'string', description: 'Name of the person to look up' },
        days: { type: 'number', description: 'Number of days to look back (default 7)' },
      },
      required: ['user_name'],
    },
  },
  {
    name: 'get_task_dependencies',
    description:
      'Get tasks that block or are blocked by a given task. Use for understanding why something is stalled or what needs to happen first.',
    input_schema: {
      type: 'object' as const,
      properties: {
        task_identifier: {
          type: 'string',
          description: 'Task ID like DEFT-5 or the task UUID',
        },
      },
      required: ['task_identifier'],
    },
  },
  {
    name: 'search_blockers',
    description:
      'Search messages for mentions of blockers, stuck points, waiting-on items. Use for investigating why work is delayed.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keywords related to what might be blocking work' },
        days: { type: 'number', description: 'Number of days to search back (default 7)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_knowledge',
    description:
      'Search knowledge entries (decisions, resources, action items, notes) across spaces. Use for questions about team decisions, shared resources, or documented knowledge.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keywords to match against title and content' },
        space_name: { type: 'string', description: 'Optional: filter to a specific space by name' },
        type: { type: 'string', enum: ['decision', 'resource', 'action_item', 'note'], description: 'Optional: filter by entry type' },
        limit: { type: 'number', description: 'Max results (default 10)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'add_knowledge',
    description:
      'Add a knowledge entry (decision, resource, action item, or note) to a space. Use when the user asks you to capture a decision, save a link, or record something important.',
    input_schema: {
      type: 'object' as const,
      properties: {
        space_name: { type: 'string', description: 'The full name of the space to add knowledge to' },
        type: { type: 'string', enum: ['decision', 'resource', 'action_item', 'note'], description: 'Entry type' },
        title: { type: 'string', description: 'Entry title' },
        content: { type: 'string', description: 'Entry content/details' },
        metadata: {
          type: 'object',
          description: 'Type-specific metadata. For resource: { url }. For decision: { status: "proposed"|"accepted"|"revisited" }. For action_item: { status: "open"|"done" }.',
        },
      },
      required: ['space_name', 'type', 'title'],
    },
  },
  {
    name: 'create_plan',
    description:
      'Create a multi-step execution plan for complex requests. Include only steps with concrete inputs and documented result paths. Run dynamic discovery such as capability_list and capability_get before creating the plan; if a resource must be created first, end the plan there and continue after observing discovery. The plan will be shown to the user for approval before execution.',
    input_schema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Short title for the plan' },
        description: { type: 'string', description: 'What this plan accomplishes' },
        steps: {
          type: 'array',
          description: 'Ordered list of steps',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Unique step identifier' },
              description: { type: 'string', description: 'What this step does' },
              tool: { type: 'string', description: 'Tool to call' },
              params: {
                type: 'object',
                description:
                  'Tool parameters. Use $step.{id}.result.{field} only for fields documented by that tool; never guess wrappers, array positions, selections, or input keys.',
              },
              depends_on: {
                type: 'array',
                items: { type: 'string' },
                description: 'Step IDs this depends on',
              },
              condition: {
                type: 'object',
                description: 'Optional condition for execution',
              },
            },
            required: ['id', 'description', 'tool', 'params'],
          },
        },
      },
      required: ['title', 'steps'],
    },
  },
  // ─── Wiki Tools (LLM Wiki pattern) ───
  {
    name: 'wiki_search',
    description:
      'Search the team wiki for knowledge pages about concepts, decisions, preferences, entities, or facts. The wiki accumulates structured knowledge from conversations and manual entries. Use this first before searching messages — wiki pages contain synthesized, up-to-date knowledge.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search topic or keywords' },
        type: { type: 'string', enum: ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'], description: 'Optional: filter by page type' },
        scope: { type: 'string', enum: ['org', 'space', 'user'], description: 'Optional: filter by scope' },
        limit: { type: 'number', description: 'Max results (default 5)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'wiki_read',
    description:
      'Read the full content of a wiki page including its exact URL, linked pages, backlinks, and source citations. Use after wiki_search to get details on a specific topic. Link the returned URL; do not invent a wiki route.',
    input_schema: {
      type: 'object' as const,
      properties: {
        slug: { type: 'string', description: 'The page slug (from wiki_search results)' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'wiki_write',
    description:
      'Create or update a wiki page. Use to capture important knowledge, decisions, or preferences that the team should remember. For updates, provide the slug of the existing page.',
    input_schema: {
      type: 'object' as const,
      properties: {
        slug: { type: 'string', description: 'Optional: slug of existing page to update. Omit to create new.' },
        title: { type: 'string', description: 'Page title (required for new pages)' },
        content: { type: 'string', description: 'Page content in markdown. ' + NATIVE_MENTION_CONTENT_GUIDANCE },
        type: { type: 'string', enum: ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'], description: 'Page type (required for new pages)' },
        summary: { type: 'string', description: 'One-sentence summary' },
        related_slugs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Slugs of related wiki pages to link to',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'wiki_suggest_update',
    description:
      'Suggest an update to an existing wiki page based on new information from the conversation. The suggestion is saved for user review — it does NOT auto-apply. Use when you notice a wiki page is outdated or incomplete based on what you learned in this conversation.',
    input_schema: {
      type: 'object' as const,
      properties: {
        slug: { type: 'string', description: 'Slug of the wiki page to suggest updating' },
        suggested_content: { type: 'string', description: 'The suggested new content for the page' },
        reason: { type: 'string', description: 'Why this update is needed — what new information prompted it' },
      },
      required: ['slug', 'suggested_content', 'reason'],
    },
  },
  // ─── Block 2.6 — decision tools ─────────────────────────────────────
  {
    name: 'link_decision_to_tasks',
    description:
      'Link a decision to one or more tasks in your org. Creates `cross_references` rows (source=decision → target=task). Use when a conversation decision implies the team needs to act.',
    input_schema: {
      type: 'object' as const,
      properties: {
        decision_id: { type: 'string' },
        task_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
        context: { type: 'string', description: 'Optional explanation of why these tasks implement this decision.' },
      },
      required: ['decision_id', 'task_ids'],
    },
  },
  {
    name: 'mark_decision_implemented',
    description:
      'Mark a decision (wiki page with type=decision) as implemented by adding the "implemented" tag. Use after the linked tasks have been completed.',
    input_schema: {
      type: 'object' as const,
      properties: {
        decision_id: { type: 'string' },
      },
      required: ['decision_id'],
    },
  },
  // ─── Block 2.3 — canvas tools ──────────────────────────────────────
  {
    name: 'read_canvas',
    description:
      'Deprecated: use read_document on the canvas document. Read the shared canvas of a space: since canvases became documents, the space\'s canvas document, if the caller can open it. Returns title + content (Markdown) + its /d/ link.',
    input_schema: {
      type: 'object' as const,
      properties: {
        space_name: { type: 'string', description: 'Space name, e.g. "engineering".' },
      },
      required: ['space_name'],
    },
  },
  // write_canvas is retired (CONN-A1): a canvas is a document, read with
  // read_canvas and changed with edit_document. A call still lands in
  // executeToolCall, which answers WRITE_CANVAS_RETIRED_ERROR.
  // ─── Block 2.2 — thread reply ───────────────────────────────────────
  {
    name: 'post_thread_reply',
    description:
      'Reply to an existing message in its thread. Requires the parent message id; the reply inherits the parent\'s space. REQUIRES USER APPROVAL.',
    input_schema: {
      type: 'object' as const,
      properties: {
        parent_message_id: {
          type: 'string',
          description: 'The id of the message to reply to (the thread parent).',
        },
        content: { type: 'string', description: 'Reply content (plain text or minimal markdown).' },
      },
      required: ['parent_message_id', 'content'],
    },
  },
  // ─── Documents (drives, M3): read with the asker's access ───────────
  {
    name: 'search_documents',
    description:
      'Search the documents the caller can open, by words in their title or text. Returns up to `limit` matches (default 8, at most 20), each with its title, drive name, a short snippet and its /d/ link. Use read_document for the full text. In a shared chat, matches that not everyone there can open are left out, and some_left_out: true says that something was: never guess what or how many; the caller is told privately.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, description: 'Search words' },
        drive_id: { type: 'string', description: 'Optional: search only this drive' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max results (default 8)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_document',
    description:
      'Read one document the caller can open, by id. Returns its title, drive, the caller\'s role and its content as Markdown, each top-level block after a <!-- block:<id> --> line, and its /d/ link. In a shared chat, a document that not everyone there can open comes back as { id, withheld: true }: never guess its content; the caller is told privately.',
    input_schema: {
      type: 'object' as const,
      properties: {
        document_id: { type: 'string', description: 'Document id' },
      },
      required: ['document_id'],
    },
  },
  {
    name: 'read_sheet_range',
    description:
      'Read a bounded A1 range of a spreadsheet the caller can open (default A1:Z50, capped at 2,000 cells per call). Returns columns, revision, dimensions, and each row with raw A1 formulas/values, evaluated values, and formatted display strings. In a shared chat, a spreadsheet not everyone there can open comes back as { id, withheld: true }.',
    input_schema: {
      type: 'object' as const,
      properties: {
        document_id: { type: 'string', description: 'Spreadsheet document id' },
        range: { type: 'string', description: 'Optional A1 cell or range, e.g. "A1:Z50" or "B2:E20" (default "A1:Z50")' },
      },
      required: ['document_id'],
    },
  },
  {
    name: 'list_drive',
    description:
      'With no drive_id, list the drives the caller can open. With a drive_id, and optionally a folder_id in it, list that drive\'s folders and the documents the caller can open there. In a shared chat, drives and documents that not everyone there can see are left out, and some_left_out: true says that something was: never guess what or how many. A drive_id that not everyone there can see comes back as { id, withheld: true }.',
    input_schema: {
      type: 'object' as const,
      properties: {
        drive_id: { type: 'string', description: 'Optional: the drive to list' },
        folder_id: { type: 'string', description: 'Optional: a folder of that drive' },
      },
      required: [],
    },
  },
  // ─── Documents (drives, M7): write with the asker's access ──────────
  {
    name: 'create_document',
    description:
      'Create a new document from Markdown, or a new spreadsheet (`kind: "spreadsheet"`) with optional columns and initial_rows, as the person who asked: in drive_id (and folder_id in it), or (for documents) as a sub-page of parent_document_id, else in their My drive. Always waits for their one-click approval in chat.',
    input_schema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'The document or spreadsheet title' },
        kind: { type: 'string', enum: ['document', 'spreadsheet'], description: 'Optional: "document" (default) or "spreadsheet"' },
        markdown: { type: 'string', description: 'Optional (documents only): the content, as Markdown' },
        columns: {
          type: 'array',
          maxItems: 50,
          description: 'Optional (spreadsheets only): initial column definitions ({ name, type, width, format, options })',
          items: { type: 'object' },
        },
        initial_rows: {
          type: 'array',
          maxItems: 5000,
          description: 'Optional (spreadsheets only): initial row data (arrays of cell values or objects keyed by column name/letter)',
          items: {},
        },
        drive_id: { type: 'string', description: 'Optional: the drive to create it in' },
        folder_id: { type: 'string', description: 'Optional: a folder of that drive' },
        parent_document_id: { type: 'string', description: 'Optional (documents only): create it as a sub-page of this document' },
      },
      required: ['title'],
    },
  },
  {
    name: 'comment_on_document',
    description:
      'Comment on a document or spreadsheet: start a comment thread on one of its blocks (block_id, from the <!-- block:<id> --> ids read_document shows), on a spreadsheet cell/range (cell_ref such as "B5" or range such as "B5:D8"), or on the whole item. The comment is posted under your name for the person who asked, who must be able to comment. From chat it waits for their one-click approval.',
    input_schema: {
      type: 'object' as const,
      properties: {
        document_id: { type: 'string', description: 'The document or spreadsheet to comment on' },
        block_id: { type: 'string', description: 'Optional (documents): the block the comment is about' },
        cell_ref: { type: 'string', description: 'Optional (spreadsheets): A1 cell reference, e.g. "B5"' },
        range: { type: 'string', description: 'Optional (spreadsheets): A1 cell range, e.g. "B5:D8"' },
        quote: { type: 'string', description: 'Optional (documents): the text in that block the comment is about' },
        body_markdown: { type: 'string', description: 'The comment, as Markdown' },
      },
      required: ['document_id', 'body_markdown'],
    },
  },
  {
    name: 'edit_document',
    description:
      'Edit an existing document by its blocks: read_document first and use the <!-- block:<id> --> ids it shows. Each op is replace (block_id, markdown), insert_after (block_id, markdown), append (markdown) or delete (block_id). Depending on the workspace trust level, the drive, the person\'s setting and their request, the edit goes straight in (the result says landing "direct" and carries an undo action id) or waits as a suggestion only they review (landing "suggest"). A refusal means you can only comment. In a shared chat, a document not everyone there can open comes back withheld: never name or describe it.',
    input_schema: {
      type: 'object' as const,
      properties: {
        document_id: { type: 'string', description: 'The document to edit' },
        ops: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          description: 'The block operations, applied in order',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['replace', 'insert_after', 'append', 'delete'] },
              block_id: { type: 'string', description: 'The block, for replace, insert_after and delete' },
              markdown: { type: 'string', description: 'The new content, for replace, insert_after and append' },
            },
            required: ['op'],
          },
        },
        read_id: { type: 'string', description: 'The read_id of the read_document this edit is made from. What people changed since that read is kept.' },
        summary: { type: 'string', description: 'A short summary of the change, shown in the document history' },
        mode: {
          type: 'string',
          enum: ['direct', 'suggest'],
          description: 'Optional: "suggest" when the person asked to review the edit first; "direct" only when they asked for it to go straight in. Mode can only lower where an edit lands: the person\'s own words, their setting and the workspace decide whether it goes straight in.',
        },
      },
      required: ['document_id', 'ops', 'summary'],
    },
  },
  {
    name: 'write_sheet_cells',
    description:
      'Edit an existing spreadsheet using structured operations: read_sheet_range first to inspect columns and cell coordinates. Supported ops: set_cells ({ cells: [{ cell: "B2", raw }] }, max 500 cells/call), insert_rows ({ after_row_index?, count }), delete_rows ({ row_indices }), insert_cols ({ after_col?, columns }), delete_cols ({ cols }), and set_column ({ col, name?, type?, width?, format?, options? }). Lands directly (with one-click Undo) or as a Suggestion depending on trust level, drive policy, and the person\'s agent edit setting. In a shared chat, a spreadsheet not everyone there can open is refused.',
    input_schema: {
      type: 'object' as const,
      properties: {
        document_id: { type: 'string', description: 'The spreadsheet document id to edit' },
        ops: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          description: 'Structured spreadsheet operations applied in order',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['set_cells', 'insert_rows', 'delete_rows', 'insert_cols', 'delete_cols', 'set_column'] },
            },
            required: ['op'],
          },
        },
        summary: { type: 'string', description: 'A short summary of the change, shown in version history' },
        mode: {
          type: 'string',
          enum: ['direct', 'suggest'],
          description: 'Optional: "suggest" to force a reviewable suggestion; "direct" can never exceed the person\'s setting or workspace policy.',
        },
      },
      required: ['document_id', 'ops', 'summary'],
    },
  },
  // ─── Block 2.1 — note tools ─────────────────────────────────────────
  {
    name: 'search_notes',
    description:
      'Deprecated: use search_documents. Search the notes (documents, since notes became documents) the caller can open, by title/content. Returns up to `limit` matches (default 10), each with its /d/ link.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search keywords' },
        scope: {
          type: 'string',
          enum: ['mine', 'org', 'all'],
          description: 'Filter the notes you may open: your own, org-visible ones, or all of them (default).',
        },
        limit: { type: 'number', description: 'Max results (default 10)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'create_note',
    description:
      'Deprecated: use create_document. Create a new note, as a document: in the caller\'s My drive by default, shared with a space for "space", in Shared notes for "org".',
    input_schema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Note title (required, may be short)' },
        content: { type: 'string', description: 'Body: HTML (TipTap-compatible) or Markdown' },
        visibility: {
          type: 'string',
          enum: ['private', 'org', 'space'],
          description: 'Default private. Use "org" for shareable, "space" to attach to a space.',
        },
        visibility_space_id: {
          type: 'string',
          description: 'Required when visibility="space". The target space id.',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'read_note',
    description:
      'Deprecated: use read_document. Read a single note (a document, or an old note id) by id. Returns title, content (Markdown), updated_at and its /d/ link. Only a document the caller can open.',
    input_schema: {
      type: 'object' as const,
      properties: {
        note_id: { type: 'string', description: 'Note id' },
      },
      required: ['note_id'],
    },
  },
  {
    name: 'note_to_wiki',
    description:
      'Publish a document (a note) to Knowledge for the whole workspace. Creates a new Knowledge page from the document\'s title and its content as it is now; the copy is a company-level page with no room of origin, so owners, admins, members and agents can read it and guests cannot. The original document stays put (this is a copy, not a move). Works only for a document the requester created, or one in a drive open to the whole workspace, and always waits for the requester\'s approval.',
    input_schema: {
      type: 'object' as const,
      properties: {
        note_id: { type: 'string', description: 'Note id to promote' },
        type: {
          type: 'string',
          enum: ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'],
          description: 'Wiki page type. Default "fact".',
        },
      },
      required: ['note_id'],
    },
  },
  {
    name: 'document_send',
    description:
      'Create a Markdown, plain-text, or inert CSV document and share it in this Deft conversation. Always requires full human review; no file or message exists before approval.',
    input_schema: {
      type: 'object' as const,
      properties: {
        filename: {
          type: 'string',
          maxLength: 128,
          description: 'Safe filename ending in .md, .markdown, .txt, or .csv and matching mime_type.',
        },
        mime_type: {
          type: 'string',
          enum: ['text/markdown', 'text/plain', 'text/csv'],
        },
        content: {
          type: 'string',
          maxLength: 65536,
          description: 'Complete document content. CSV cells must be inert, never formulas.',
        },
        caption: {
          type: 'string',
          maxLength: 2000,
          description: 'Optional short chat caption shown above the protected attachment.',
        },
      },
      required: ['filename', 'mime_type', 'content'],
    },
  },
  ...MODULE_AGENT_TOOLS,
  ...APP_ACTION_AGENT_TOOLS,
].map((tool) => ({
  ...tool,
  input_schema: compactJsonSchemaForLlm(tool.input_schema) as Anthropic.Tool['input_schema'],
}));

/** Tool names that require user approval before execution */
export const ACTION_TOOLS = new Set([
  'create_task',
  'update_task_status',
  'bulk_update_tasks',
  'assign_task',
  'post_message',
  'create_reminder',
  APP_REMINDER_ACTION,
  'add_knowledge',
  'wiki_write',
  // Task 3.4 — new task-mutation tools
  'comment_on_task',
  'set_due_date',
  'set_priority',
  'add_label',
  // Task 3.5 — status shortcuts
  'close_task',
  'reopen_task',
  // Task 3.6 — dependency tools
  'add_dependency',
  'remove_dependency',
  // ─── Block 2.1 — note writes ─────────────────────────────────────────
  'create_note',
  'note_to_wiki',
  // ─── Documents (M7) — create waits for its card; an edit may go straight
  // in under the chat exception (lib/agent-document-write-tools.ts) ──────
  'create_document',
  'edit_document',
  'write_sheet_cells',
  // S1: a comment waits for its card from chat; background work comments
  // under the usual trust tiers.
  'comment_on_document',
  // ─── Block 2.2 — thread reply ────────────────────────────────────────
  'post_thread_reply',
  // ─── Block 2.6 — decision writes ────────────────────────────────────
  'link_decision_to_tasks',
  'mark_decision_implemented',
  // Generic module record ↔ native task edges. Edge uniqueness makes both
  // operations retry-safe; the module and task remain independently governed.
  'module_record_task_link',
  'module_record_task_unlink',
  // Declarative module mutations. Approval tiers are sourced from the
  // shared module operation definitions in agent-approval.ts.
  'module_record_create',
  'module_record_bulk_create',
  'module_record_update',
  'module_record_archive',
  // Agent-created documents are staged only as review data. Approval creates
  // the protected file, typed link, and chat message as one governed action.
  'document_send',
]);

// Calendar read tools are always available because native + ICS events are
// stored in Deft without a provider OAuth connection.
export const CALENDAR_READ_TOOLS: Anthropic.Tool[] = [
  {
    name: 'check_calendar',
    description: 'Check the user\'s Deft calendar for events and meetings, including native events and imported ICS feeds.',
    input_schema: {
      type: 'object' as const,
      properties: {
        date: { type: 'string', description: 'Date to check (YYYY-MM-DD). Default: today' },
        query: { type: 'string', description: 'Search for events by title or attendee' },
      },
      required: [],
    },
  },
];

export const GITHUB_TOOLS: Anthropic.Tool[] = [
  {
    name: 'check_github_prs',
    description: 'Check open pull requests, recent merges, review requests from GitHub.',
    input_schema: {
      type: 'object' as const,
      properties: {
        state: { type: 'string', enum: ['open', 'merged', 'closed'], description: 'Filter by PR state' },
        repo: { type: 'string', description: 'Filter by repository name' },
      },
      required: [],
    },
  },
];

// Action tools for github that require approval
export const GITHUB_ACTION_TOOLS = ['create_github_issue'];

// ─── Manager / Team Tools ───

export const MANAGER_TOOLS: Anthropic.Tool[] = [
  {
    name: 'get_team_health',
    description:
      'Get current health status for team members. Shows activity, overdue tasks, and engagement signals per person.',
    input_schema: {
      type: 'object' as const,
      properties: {
        user_name: {
          type: 'string',
          description: 'Optional: filter to a specific team member by name',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_team_performance',
    description:
      'Analyze team velocity and output. Shows tasks completed per week, trends, and per-person breakdowns.',
    input_schema: {
      type: 'object' as const,
      properties: {
        timeframe: {
          type: 'string',
          enum: ['7d', '14d', '30d'],
          description: 'Timeframe for analysis (default: 30d)',
        },
        project_name: {
          type: 'string',
          description: 'Optional: filter by project name',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_workload_balance',
    description:
      'Show how work is distributed across the team. Identifies overloaded and underloaded members.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'prep_oneone',
    description:
      'Generate a 1:1 prep for meeting with a team member. REQUIRES MANAGER ROLE.',
    input_schema: {
      type: 'object' as const,
      properties: {
        person: {
          type: 'string',
          description: 'Name of the person you are meeting with',
        },
      },
      required: ['person'],
    },
  },
  {
    name: 'find_expert',
    description:
      'Find who has expertise on a topic. Searches the people expertise graph.',
    input_schema: {
      type: 'object' as const,
      properties: {
        topic: {
          type: 'string',
          description: 'Topic or skill to search for',
        },
      },
      required: ['topic'],
    },
  },
  {
    name: 'get_team_dynamics',
    description:
      'Show collaboration patterns and relationships. Reveals who works closely together, mentoring pairs, and potential tensions.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'analyze_skills_gap',
    description:
      'Identify missing skills and single points of failure in the team for hiring decisions.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_burnout_risks',
    description:
      'Show team members showing signs of strain. MANAGER ONLY. Returns patterns without message content.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
];

/** Tool names that require manager (owner/admin) role */
export const MANAGER_ONLY_TOOLS = new Set([
  'prep_oneone',
  'get_burnout_risks',
]);

// ─── Superintendent Tools (Defty only, not agent employees) ───

export const SUPERINTENDENT_TOOLS: Anthropic.Tool[] = [
  {
    name: 'list_agent_employees',
    description:
      'List all agent employees in the organization with their status, role, daily action usage, and last active timestamp.',
    input_schema: {
      type: 'object' as const,
      properties: {
        status_filter: {
          type: 'string',
          enum: ['active', 'paused', 'all'],
          description: 'Filter by status. Default: all',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_agent_activity',
    description:
      'Get recent agent actions across employees. Optionally filter by a specific employee.',
    input_schema: {
      type: 'object' as const,
      properties: {
        employee_id: { type: 'string', description: 'Optional: filter to a specific employee by ID' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
      required: [],
    },
  },
  {
    name: 'get_agent_economics',
    description:
      'Get token spend and action counts per employee. Shows daily usage, limits, and active status.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'manage_mcp_connection',
    description:
      'Add, remove, test, or update an MCP (Model Context Protocol) connection. REQUIRES USER APPROVAL.',
    input_schema: {
      type: 'object' as const,
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'remove', 'test', 'update'],
          description: 'Action to perform',
        },
        connection_id: { type: 'string', description: 'Connection ID (required for remove/test/update)' },
        name: { type: 'string', description: 'Connection name (required for add)' },
        server_url: { type: 'string', description: 'MCP server URL (required for add)' },
        transport: {
          type: 'string',
          enum: ['stdio', 'sse', 'streamable-http'],
          description: 'Transport type',
        },
        auth_type: {
          type: 'string',
          enum: ['none', 'bearer', 'api_key'],
          description: 'Authentication type',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'manage_triggers',
    description:
      'Create, update, disable, enable, delete, or list triggers for agent employees. REQUIRES USER APPROVAL.',
    input_schema: {
      type: 'object' as const,
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'disable', 'enable', 'delete', 'list'],
          description: 'Action to perform',
        },
        trigger_id: { type: 'string', description: 'Trigger ID (required for update/disable/enable/delete)' },
        employee_id: { type: 'string', description: 'Employee ID to attach trigger to (required for create)' },
        event_type: { type: 'string', description: 'Event type that fires the trigger (e.g., "task:overdue", "pr:merged")' },
        conditions: {
          type: 'object',
          description: 'Conditions that must be met for the trigger to fire',
        },
        action_template: {
          type: 'object',
          description: 'Action template to execute when trigger fires',
        },
      },
      required: ['action'],
    },
  },
];

/** Superintendent tool names that require user approval before execution */
export const SUPERINTENDENT_ACTION_TOOLS = new Set([
  'manage_mcp_connection',
  'manage_triggers',
]);
