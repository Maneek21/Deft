import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { ToolResult } from './mcp-tools/types.js';

const short: Record<string,string> = {
  calendar_list:'Native and imported events by time range.',
  inbox_list:'Your notifications.',
  project_list:'Active workspace projects.',
  tool_describe:'Tools by name or group. Narrow broad matches.',
  activity_query:'Read recent activity for your connections.',
  agent_employee_get:'Read employee health and limits.',
  attention_digest:'Unread messages, mentions, tasks and meetings.',
  attention_list:'List items needing attention and updates.',
  document_get:'Document or spreadsheet by ID.',
  document_search:'Accessible documents and spreadsheets by keyword.',
  drive_list:'List drives or browse a drive by ID.',
  events_query:'Query visible events with calendar access.',
  member_list:'Find visible workspace members.',
  module_list:'List accessible installed modules.',
  module_schema_get:'Read fields, relations and input contracts before editing.',
  module_record_get:'Read a record by ID.',
  module_record_incoming:'List records linking to this record.',
  module_record_latest_related:'Find the newest related records.',
  module_record_query:'Filter records in one collection using its schema.',
  module_record_search:'Search indexed fields in accessible modules.',
  module_record_task_links:'List visible tasks linked to a record.',
  platform_context:'Read workspace context for this connection.',
  project_progress:'Summarize task progress in a project.',
  resolve_member:'Name or email. Confirm ambiguous matches.',
  resolve_project:'Resolve a project name, prefix or task key.',
  resolve_space:'Visible room ID by name.',
  resolve_targets:'Resolve several names. Confirm ambiguous matches.',
  sheet_read_range:'Read a bounded A1 range.',
  task_saved_view_get:'Read saved task filters and layout.',
  team_context:'Get team details and related work.',
  team_get:'Resolve a team by ID, handle or query.',
  team_list:'List visible teams.',
  team_workload:'Summarize recent team workload.',
  workspace_capabilities:'Access, limits, update requests. Installed Apps via tools/list.',
  task_get:'Task and recent activity.',
  task_query:'Find visible tasks by status, project or assignee.',
  list_my_tasks:'Assigned tasks. paged=true for bounded pages. Merge repeats by ID.',
  task_update:'Change a task. patch.comment and patch.due_date are ignored and rejected alone. Use comment_on_task or task_bulk_update. New employee assignments may dispatch work.',
  task_create:'Create a task and optional subtasks. Use exact IDs, never guess. Employee assignment attempts dispatch, without guaranteeing completion.',
  task_bulk_update:'Update up to 50 tasks together. Clear due_date with null. Unkeyed calls run independently. Check state before retrying.',
  task_transition:'Change one task status.',
  task_saved_view_create:'Save filters and layout. Shared views are visible to others.',
  send_message:'Send as the connected person to a space, thread or DM. Use exact IDs, never guess. Prefer over message_post.',
  message_post:'Post as the connected person. Prefer send_message.',
  messages_recent:'Recent visible messages.',
  messages_search:'Search visible messages.',
  thread_fetch:'Read a message and its replies.',
  project_archive:'Archive or restore a project without deleting its tasks.',
  memory_write:'Create org-wide knowledge. Prefer wiki_upsert to update existing pages.',
  memory_recall:'Search visible wiki pages.',
  wiki_search:'Alias for memory_recall.',
  wiki_upsert:'Create or replace a wiki page by slug or title. Check audience and source first.',
  calendar_event_create:'Create a native event. No invitations are sent.',
  calendar_event_cancel:'Remove your native event. Imported events are read-only.',
  calendar_event_update:'Update your native event. Imported events are read-only.',
  native_mentions_search:'Resolve one target. Insert the exact returned token and verify its saved ref.',
  native_mentions_publish:'Notify newly mentioned people and agents after saving. Requires source write permission.',
  agent_employee_update_state:'Admin or owner only. Pause, resume or clear an unhealthy state.',
  inbox_mark_all_read:'Mark all unread notifications read.',
  approval_approve:'Approve and execute a pending action assigned to you. Inspect the effects first.',
  approval_reject:'Reject an assigned pending action.',
  search:'Readable sources with stable fetch IDs.',
  fetch:'Exact search result ID.',
  document_edit:'This tool is not available yet.',
  sheet_write_cells:'This tool is not available yet.',
  document_comment:'This tool is not available yet.',
  module_record_bulk_create:'Propose up to 100 records for review. Does not directly create records.',
  module_record_update:'Replace specified fields or relations at the expected revision.',
  module_record_archive:'Archive one record at its expected revision.',
  module_record_task_unlink:'Remove a task link without deleting the task.',
};

const taskDescriptions: Record<string, string> = {
  comment_on_task:'Comment as yourself on visible tasks. Reuse keys only for the same intent.',
  project_create:'Create a project with fixed workflow defaults.',
  project_get:'Project by ID with task counts and visible linked spaces.',
  project_progress:'Project task progress.',
  task_create:'Create a task and optional subtasks. Exact IDs, never guess. Employee assignment attempts dispatch without guaranteed completion.',
  task_query:'Visible tasks by status, project or assignee.',
  task_saved_view_create:'Save layout and filters. Others see shared views.',
  task_saved_view_get:'Saved filters and layout.',
  task_saved_view_list:'Your personal and shared views.',
  task_update:'patch.comment and patch.due_date are ignored and rejected alone. Use comment_on_task or task_bulk_update. New employee assignments may dispatch work.',
  team_workload:'Recent team workload.',
  task_bulk_update:'50 tasks. null clears due_date. Unkeyed calls repeat. Check before retrying.',
};

export const starterNames = new Set([
  'workspace_capabilities','tool_describe','search','fetch','attention_digest','list_my_tasks',
  'task_get','project_list','messages_recent','resolve_member','resolve_space','document_search',
  'document_get','calendar_list','inbox_list',
]);

export function compactSchema(schema: Record<string,unknown>, employee = false, shortTasks = false) {
  const rest = { ...schema };
  delete rest.title;
  const name = String(schema.name);
  const description = String(schema.description ?? '').replace(/ Human personal-MCP (read|write):[^.]*\./g,'')
    .replace(' Acts as the connected person with the matching write permission. Reuse idempotency_key only for the same intent.','')
    .replace(' Reuse idempotency_key when retrying the same intent.','');
  // Omit redundant prose only. Never remove fields named description or any constraints.
  function compact(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(compact);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([key,v]) => key !== 'description' || typeof v !== 'string'
        || /ignored|reject|clear|permission|replace|visible|shared|confirm|exact|revision|omit|overwrite|notify/i.test(v))
      .map(([key,v]) => [key,['const','enum','default','examples'].includes(key) ? v : compact(v)]));
  }
  const personal = (shortTasks ? taskDescriptions[name] : undefined) ?? short[name] ?? description;
  return { ...rest, name, description:employee ? description : personal, inputSchema:compact(schema.inputSchema) };
}

export const describeInput = z.object({ query:z.string().trim().min(1).max(80).optional(),
  group:z.string().trim().min(1).max(40).optional() }).strict();
const match = z.object({ name:z.string(),group:z.string(),description:z.string() }).strict();
const output = z.object({ status:z.literal('ok'),data:z.object({ matches:z.array(match), guidance:z.string() }).strict(),
  request_id:z.string().uuid() }).strict();
export const describeSchema = {
  name:'tool_describe', description:'Find available workspace tools by name or group. Narrow broad matches.',
  inputSchema:{ type:'object', additionalProperties:false, properties:{ query:{type:'string',maxLength:80}, group:{type:'string',maxLength:40} } },
  outputSchema:{ type:'object',additionalProperties:false,required:['status','data','request_id'],properties:{
    status:{const:'ok'}, request_id:{type:'string'}, data:{type:'object',additionalProperties:false,required:['matches','guidance'],
      properties:{guidance:{type:'string'},matches:{type:'array',items:{type:'object',additionalProperties:false,
        required:['name','group','description'],properties:{name:{type:'string'},group:{type:'string'},description:{type:'string'}}}}}},
  }},
};
export function describeTools(input:unknown, tools:z.infer<typeof match>[]):ToolResult {
  const parsed = describeInput.safeParse(input);
  if (!parsed.success) return { isError:true,content:[{type:'text',text:'Use a tool name or group.'}] };
  const {query,group} = parsed.data;
  const matches = tools.filter(tool => (!group || group === tool.group) &&
    (!query || tool.name.includes(query.toLowerCase()))).sort((a,b) => Number(b.name === query)-Number(a.name === query));
  const value = output.parse({status:'ok',request_id:randomUUID(),data:{
    matches:matches.slice(0,3),guidance:matches.length > 3 ? 'Narrow the query for more matches.' :
      'For example, search for task_get. Reconnect to change permissions. Use tools/list for installed Apps.',
  }});
  return {structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]};
}
