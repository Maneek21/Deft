import { errorResult, textResult, type ToolResult } from '../../types.js';
import {
  MODULE_OPERATION_NAMES,
  MODULE_OPERATION_DEFINITIONS,
  moduleTaskOperationRequiredScopes,
  type ModuleOperationName,
} from '@deft/shared/modules';
import { humanModuleActor } from '../../../module-service.js';
import { executeHumanModuleTaskWrite, isModuleTaskWriteOperation } from '../../../module-task-write-operation.js';
import { proposeHumanModuleBulkCreate } from '../../../agent-actions.js';
import { isModuleRecordBulkCreateAction } from '../../../module-record-bulk-create.js';
import { executeModuleMcpOperationForActor, moduleOperationErrorResult, parseModuleOperationArgs } from '../../modules.js';
import { type HumanToolContext, requireScope, type HumanToolDescriptor } from '../shared.js';

export async function humanModuleOperation(
  operation: ModuleOperationName,
  args: Record<string, unknown>,
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const taskScopes = moduleTaskOperationRequiredScopes(operation);
  if (taskScopes && !taskScopes.every((scope) => ctx.scopes.includes(scope))) {
    return errorResult(`Missing MCP scope: ${taskScopes.join(' and ')}`);
  }
  const requiredScope = MODULE_OPERATION_DEFINITIONS[operation].mode === 'read'
    ? 'read:modules'
    : 'write:modules';
  const scopeError = requireScope(ctx, requiredScope);
  if (scopeError) return scopeError;
  if (
    MODULE_OPERATION_DEFINITIONS[operation].mode === 'write'
    && (typeof args.idempotency_key !== 'string' || !args.idempotency_key.trim())
  ) {
    return errorResult(`${operation} requires idempotency_key for retry-safe human writes`);
  }
  try {
    const input = parseModuleOperationArgs(operation, args);
    const actor = humanModuleActor({
      orgId: ctx.org_id,
      userId: ctx.user_id,
      role: ctx.role,
      source: 'mcp',
      scopes: ctx.scopes,
    });
    if (isModuleTaskWriteOperation(operation)) {
      return textResult(await executeHumanModuleTaskWrite(operation, actor, input,
        ctx.client_id ?? `personal-token:${ctx.token_id ?? 'unknown'}`));
    }
    if (isModuleRecordBulkCreateAction(operation)) {
      const proposal = await proposeHumanModuleBulkCreate({
        input: input as Record<string, unknown>,
        orgId: ctx.org_id,
        userId: ctx.user_id,
        clientId: ctx.client_id ?? `personal-token:${ctx.token_id ?? 'unknown'}`,
      });
      if (proposal.requiresApproval) {
        return textResult({
          action_id: proposal.actionId,
          status: proposal.isRetry ? 'pending_retry_approval' : 'pending_approval',
          approval_tier: 'full',
          message: proposal.isRetry
            ? 'Bulk create retry requires fresh human approval in Deft. Open /inbox to review it. No additional records have been created.'
            : 'Bulk create requires human approval in Deft. Open /inbox to review it. No records have been created.',
          url: '/inbox?lane=needs_you',
        });
      }
      if (!proposal.success) return errorResult(proposal.error ?? 'Bulk-create proposal failed');
      return textResult(proposal.result);
    }
    return await executeModuleMcpOperationForActor(operation, actor, input);
  } catch (error) {
    return moduleOperationErrorResult(operation, error);
  }
}

// Task links preceded record writes in dispatch, but followed them in the
// public scope object. Keep both orders while using the shared operation modes.
const scopeOrder: Record<ModuleOperationName, number> = {
  module_list: 83,
  module_schema_get: 84,
  module_record_search: 85,
  module_record_query: 86,
  module_record_get: 87,
  module_record_incoming: 88,
  module_record_latest_related: 89,
  module_record_create: 90,
  module_record_bulk_create: 91,
  module_record_update: 92,
  module_record_archive: 93,
  module_record_task_links: 94,
  module_record_task_link: 95,
  module_record_task_unlink: 96,
};

const nextPosition = { read: 4, write: 3 };
export const recordsTools = MODULE_OPERATION_NAMES.map((name, index): HumanToolDescriptor => {
  const { mode } = MODULE_OPERATION_DEFINITIONS[name];
  return {
    name, order: 7 + index, mode, modeOrder: nextPosition[mode]++,
    scope: mode === 'read' ? 'read:modules' : 'write:modules',
    scopeOrder: scopeOrder[name],
    handler: (args, ctx) => humanModuleOperation(name, args, ctx),
  };
});
