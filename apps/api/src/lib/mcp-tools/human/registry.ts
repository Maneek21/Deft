import { describeSchema, describeTools } from '../../headless-platform-catalog.js';
import type { ToolResult } from '../types.js';
import { permittedRole } from '../../headless-platform-policy.js';
import { moduleTaskOperationRequiredScopes } from '@deft/shared/modules';
import {
  APP_ACTION_OPERATION_NAMES,
  APP_ACTION_OPERATION_PRIMARY_SCOPES,
  type AppActionOperationName,
} from '../../app-action-operations.js';
import { RUNTIME_WORKFLOW_SCOPES, isRuntimeWorkflowTool, runtimeWorkflowHasScopes } from '../../app-runtime-workflow-tools.js';
import { type HumanToolHandler, type HumanToolScopeRequirement, type HumanToolDescriptor } from './shared.js';
import { searchTools } from './domains/search.js';
import { tasksTools } from './domains/tasks.js';
import { agentsTools } from './domains/agents.js';
import { chatTools } from './domains/chat.js';
import { peopleTools } from './domains/people.js';
import { triageTools } from './domains/triage.js';
import { calendarTools } from './domains/calendar.js';
import { knowledgeTools } from './domains/knowledge.js';
import { docsTools } from './domains/docs.js';
import { personalTools } from './domains/personal.js';
import { appsTools } from './domains/apps.js';
import { recordsTools } from './domains/records.js';
import { jobsTools } from './domains/jobs.js';
import { resourcesTools } from './domains/resources.js';
import { filesTools } from './domains/files.js';
import { adminTools } from './domains/admin.js';

export const domains = {
  search: searchTools,
  tasks: tasksTools,
  agents: agentsTools,
  chat: chatTools,
  people: peopleTools,
  triage: triageTools,
  calendar: calendarTools,
  knowledge: knowledgeTools,
  docs: docsTools,
  personal: personalTools,
  apps: appsTools,
  records: recordsTools,
  jobs: jobsTools,
  resources: resourcesTools,
  files: filesTools,
  admin: [...adminTools, {
    name:'tool_describe', order:106, mode:'read', modeOrder:65, scope:'read:workspace', scopeOrder:101,
    schemaOrder:100, schema:() => describeSchema,
    handler:async (args,ctx): Promise<ToolResult> => {
      const { buildHumanToolSchemas } = await import('./schemas.js');
      const { toolSchemas } = await import('../index.js');
      const schemas = buildHumanToolSchemas(toolSchemas as unknown as Record<string,unknown>[]);
      return describeTools(args, schemas.flatMap(schema => {
        const name = String(schema.name);
        if (!permittedRole(ctx.role,name) || !humanToolHasRequiredScope(ctx.scopes,name)) return [];
        const group = Object.entries(domains).find(([,tools]) => tools.some(tool => tool.name === name))?.[0] ?? 'admin';
        return [{name,group,description:String(schema.description)}];
      }));
    },
  }] as HumanToolDescriptor[],
};

const registered = Object.values(domains).flat().sort((a, b) => a.order - b.order);
const names = new Set<string>();
for (const tool of registered) {
  if (!/^[a-z][a-z0-9_]*$/.test(tool.name) || Object.hasOwn(Object.prototype, tool.name)
    || names.has(tool.name) || typeof tool.handler !== 'function'
    || !['read', 'write'].includes(tool.mode)
    || (!isRuntimeWorkflowTool(tool.name) && (!tool.scope || !tool.scope.length))) {
    throw new Error('Invalid or duplicate workspace tool: ' + tool.name);
  }
  names.add(tool.name);
}
export const HUMAN_TOOLS: Record<string, HumanToolHandler> = Object.fromEntries(
  registered.map(tool => [tool.name, tool.handler]),
);

function namesFor(mode: HumanToolDescriptor['mode']) {
  return new Set(registered.filter(tool => tool.mode === mode)
    .sort((a, b) => a.modeOrder - b.modeOrder).map(tool => tool.name));
}

export const HUMAN_READ_TOOLS = namesFor('read');
export const HUMAN_WRITE_TOOLS = namesFor('write');

// Runtime workflows use their own conjunctive scope policy below.
export const HUMAN_TOOL_SCOPES: Record<string, HumanToolScopeRequirement> = Object.fromEntries(
  registered.filter(tool => tool.scope !== undefined)
    .sort((a, b) => a.scopeOrder! - b.scopeOrder!)
    .map(tool => [tool.name, tool.scope!]),
);

// Materialize fresh schemas at discovery time. Employee inputs still take
// precedence and are cloned before applying personal descriptions.
export const compatibilityTools = registered
  .filter((tool): tool is HumanToolDescriptor & Required<Pick<HumanToolDescriptor, 'schema' | 'schemaOrder'>> =>
    tool.schema !== undefined)
  .sort((a, b) => a.schemaOrder - b.schemaOrder);

/** Array requirements are alternatives (any one scope is sufficient). */
export function humanToolHasRequiredScope(scopes: readonly string[], toolName: string): boolean {
  if (!names.has(toolName)) return false;
  if (isRuntimeWorkflowTool(toolName)) return runtimeWorkflowHasScopes(toolName, scopes);
  const taskScopes = moduleTaskOperationRequiredScopes(toolName);
  if (taskScopes) return taskScopes.every((scope) => scopes.includes(scope));
  if (APP_ACTION_OPERATION_NAMES.some((name) => name === toolName)) {
    const operation = toolName as AppActionOperationName;
    const primary = APP_ACTION_OPERATION_PRIMARY_SCOPES[operation];
    return operation === 'app_run_get'
      ? scopes.includes(primary)
      : scopes.includes('read:modules') && scopes.includes(primary);
  }
  const requirement = Object.hasOwn(HUMAN_TOOL_SCOPES, toolName) ? HUMAN_TOOL_SCOPES[toolName] : undefined;
  if (!requirement) return false;
  return Array.isArray(requirement)
    ? requirement.some((scope) => scopes.includes(scope))
    : scopes.includes(requirement as string);
}

export function humanToolScopeError(toolName: string): string | null {
  if (isRuntimeWorkflowTool(toolName)) return `Missing MCP scope: ${RUNTIME_WORKFLOW_SCOPES[toolName].join(' and ')}`;
  const taskScopes = moduleTaskOperationRequiredScopes(toolName);
  if (taskScopes) return `Missing MCP scope: ${taskScopes.join(' and ')}`;
  if (APP_ACTION_OPERATION_NAMES.some((name) => name === toolName)) {
    const operation = toolName as AppActionOperationName;
    const primary = APP_ACTION_OPERATION_PRIMARY_SCOPES[operation];
    return operation === 'app_run_get'
      ? `Missing MCP scope: ${primary}`
      : `Missing MCP scope: read:modules and ${primary}`;
  }
  const requirement = Object.hasOwn(HUMAN_TOOL_SCOPES, toolName) ? HUMAN_TOOL_SCOPES[toolName] : undefined;
  if (!requirement) return null;
  return Array.isArray(requirement)
    ? `Missing MCP scope: one of ${requirement.join(', ')}`
    : `Missing MCP scope: ${requirement}`;
}

export function humanToolChallengeScope(
  toolName: string,
  scopes: readonly string[] = [],
): string | undefined {
  if (isRuntimeWorkflowTool(toolName)) return RUNTIME_WORKFLOW_SCOPES[toolName].find(scope => !scopes.includes(scope)) ?? RUNTIME_WORKFLOW_SCOPES[toolName][0];
  const taskScopes = moduleTaskOperationRequiredScopes(toolName);
  if (taskScopes) return taskScopes.find((scope) => !scopes.includes(scope)) ?? taskScopes[0];
  if (APP_ACTION_OPERATION_NAMES.some((name) => name === toolName)) {
    const operation = toolName as AppActionOperationName;
    const primary = APP_ACTION_OPERATION_PRIMARY_SCOPES[operation];
    const required = operation === 'app_run_get' ? [primary] : ['read:modules', primary];
    return required.find((scope) => !scopes.includes(scope)) ?? required[0];
  }
  const requirement = Object.hasOwn(HUMAN_TOOL_SCOPES, toolName) ? HUMAN_TOOL_SCOPES[toolName] : undefined;
  if (!requirement) return undefined;
  return typeof requirement === 'string' ? requirement : requirement[0];
}
