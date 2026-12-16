import { errorResult, textResult, type ToolResult } from '../../types.js';
import { humanModuleActor } from '../../../module-service.js';
import {
  APP_ACTION_OPERATION_NAMES,
  APP_ACTION_OPERATION_PRIMARY_SCOPES,
  executeAppActionOperation,
  type AppActionOperationName,
} from '../../../app-action-operations.js';
import { RUNTIME_WORKFLOW_NAMES, humanRuntimeWorkflowTool } from '../../../app-runtime-workflow-tools.js';
import { type HumanToolContext, type HumanToolDescriptor } from '../shared.js';

async function humanAppActionOperation(
  operation: AppActionOperationName,
  args: Record<string, unknown>,
  ctx: HumanToolContext,
): Promise<ToolResult> {
  if (!ctx.token_id) return errorResult('App tools require one exact MCP token authority');
  const { humanToolHasRequiredScope, humanToolScopeError } = await import('../registry.js');
  if (!humanToolHasRequiredScope(ctx.scopes, operation)) {
    return errorResult(humanToolScopeError(operation) ?? 'Missing MCP scope');
  }
  const result = await executeAppActionOperation({
    actor: humanModuleActor({
      orgId: ctx.org_id,
      userId: ctx.user_id,
      role: ctx.role,
      source: 'mcp',
      scopes: ctx.scopes,
    }),
    token_authorities: [{
      token_kind: ctx.principal_kind === 'oauth' ? 'oauth' : 'mcp',
      token_id: ctx.token_id,
    }],
  }, operation, args);
  return textResult(result);
}

// The workflow and App contracts supply the operation names and live scope checks.
const workflowModes = {
  app_runtime_action_list: { mode: 'read', modeOrder: 0 },
  app_runtime_action_get: { mode: 'read', modeOrder: 1 },
  app_action_batch_propose: { mode: 'write', modeOrder: 0 },
  app_action_batch_get: { mode: 'read', modeOrder: 2 },
  app_action_batch_cancel: { mode: 'write', modeOrder: 1 },
} as const;

const actionModes = {
  capability_list: { mode: 'read', modeOrder: 62 },
  capability_get: { mode: 'read', modeOrder: 63 },
  app_binding_invoke: { mode: 'write', modeOrder: 40 },
  app_run_get: { mode: 'read', modeOrder: 64 },
} as const;

export const appsTools: HumanToolDescriptor[] = [
  ...RUNTIME_WORKFLOW_NAMES.map((name, order): HumanToolDescriptor => ({
    name, order, ...workflowModes[name],
    handler: (args, ctx) => humanRuntimeWorkflowTool(name, args, ctx),
  })),
  ...APP_ACTION_OPERATION_NAMES.map((name, index): HumanToolDescriptor => ({
    name, order: 21 + index, ...actionModes[name],
    scope: APP_ACTION_OPERATION_PRIMARY_SCOPES[name], scopeOrder: 97 + index,
    handler: (args, ctx) => humanAppActionOperation(name, args, ctx),
  })),
];
