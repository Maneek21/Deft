import {
  MODULE_OPERATION_DEFINITIONS,
  MODULE_OPERATION_NAMES,
  type ModuleOperationName,
} from '@deft/shared/modules';
import { sanitizeModuleActionParamsForHistory } from './module-service.js';
import { sanitizeActionResultForReceipt } from './receipt-params.js';
import {
  durableAgentActionResult,
  durableAgentActionResultFromMetadata,
  type DurableAgentActionResult,
} from './agent-tool-result.js';

const MODULE_OPERATION_SET = new Set<string>(MODULE_OPERATION_NAMES);
const MODULE_TASK_LINK_TOOL_SET = new Set([
  'module_record_task_links',
  'module_record_task_link',
  'module_record_task_unlink',
]);

type ToolNameRegistry = Map<string, string>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isModuleOperationName(value: unknown): value is ModuleOperationName {
  return typeof value === 'string' && MODULE_OPERATION_SET.has(value);
}

function isGovernedModuleToolName(value: unknown): value is string {
  return isModuleOperationName(value)
    || (typeof value === 'string' && MODULE_TASK_LINK_TOOL_SET.has(value));
}

function sanitizeModuleTaskLinkToolInput(value: unknown): Record<string, unknown> {
  const input = isRecord(value) ? value : {};
  const safe: Record<string, unknown> = {};
  for (const key of ['resource_id', 'task_identifier']) {
    if (typeof input[key] === 'string') safe[key] = input[key];
  }
  return safe;
}

function sanitizeGovernedModuleToolInput(
  toolName: string,
  value: unknown,
): Record<string, unknown> {
  return MODULE_TASK_LINK_TOOL_SET.has(toolName)
    ? sanitizeModuleTaskLinkToolInput(value)
    : sanitizeModuleToolInput(toolName as ModuleOperationName, value);
}

/**
 * Persist only the identity/concurrency shape of a module call. Record values,
 * search terms, filter values, and idempotency keys must remain in the current
 * in-memory turn and never become durable agent history.
 */
export function sanitizeModuleToolInput(
  operation: ModuleOperationName,
  value: unknown,
): Record<string, unknown> {
  if (MODULE_OPERATION_DEFINITIONS[operation].mode === 'write') {
    return sanitizeModuleActionParamsForHistory(operation, value);
  }

  const input = isRecord(value) ? value : {};
  const safe: Record<string, unknown> = {};
  for (const key of ['module_id', 'collection_key', 'record_id']) {
    if (typeof input[key] === 'string') safe[key] = input[key];
  }
  if (typeof input.limit === 'number') safe.limit = input.limit;
  if (Array.isArray(input.filters)) {
    safe.filter_fields = input.filters
      .filter(isRecord)
      .map((filter) => ({
        ...(typeof filter.field === 'string' ? { field: filter.field } : {}),
        ...(typeof filter.operator === 'string' ? { operator: filter.operator } : {}),
      }));
  }
  return safe;
}

function redactedModuleToolResult(operation: string): string {
  return JSON.stringify({
    status: 'module_result_redacted',
    operation,
    message: 'Module data is not retained in agent history. Run the tool again for current data.',
  });
}

/** The params of a module call as history keeps them; null for any other tool. Params in that form already stay as they are. */
export function moduleToolParamsForHistory(tool: unknown, params: unknown): Record<string, unknown> | null {
  if (!isGovernedModuleToolName(tool)) return null;
  const safe = sanitizeGovernedModuleToolInput(tool, params);
  return isRecord(params) && Object.keys(params).every((key) => key in safe || key === 'filter_fields') ? params : safe;
}

/** What a module call answered, without values: a change keeps its ids. A result in that form already stays as it is. */
export function moduleToolResultForHistory(tool: string, result: unknown): Record<string, unknown> {
  const kept = durableAgentActionResultFromMetadata(result);
  if (kept?.operation === tool) return kept;
  return JSON.parse(durableOrRedactedModuleToolResult(tool, result)) as Record<string, unknown>;
}

/**
 * The steps of a plan without a value of any app record, also inside a step that makes a plan. A step that is no
 * module call keeps its params, and its result unless that names app records. Where a step uses an app, a condition
 * keeps which result it looks at and not what it compares that with, also in a plan that such a plan makes.
 */
export function planStepsForHistory(steps: unknown, madeByPlanWithApps = false): unknown {
  if (!Array.isArray(steps)) return steps;
  const usesApps = madeByPlanWithApps || /"(module_|link_record")/.test(JSON.stringify(steps));
  return steps.map((step) => {
    if (!isRecord(step)) return step;
    const { tool, params, result, condition } = step;
    const kept = tool === 'create_plan' ? withPlanStepsForHistory(params, usesApps) : moduleToolParamsForHistory(tool, params) ?? params;
    return {
      ...step,
      ...(params === undefined ? {} : { params: kept }),
      ...(usesApps && isRecord(condition) ? { condition: conditionForHistory(condition) } : {}),
      ...(result === undefined || result === null ? {} : { result: stepResultForHistory(tool, result) }),
    };
  });
}

/** In a plan that another plan made, what its maker had read stands in the place of `field`. */
function conditionForHistory({ field, value: _value, ...condition }: Record<string, unknown>): Record<string, unknown> {
  return { ...(typeof field === 'string' && /^\$step\.\S+$/.test(field) ? { field } : {}), ...condition };
}

function stepResultForHistory(tool: unknown, result: unknown): unknown {
  if (tool === 'create_task') return sanitizeActionResultForReceipt(tool, result);
  return isGovernedModuleToolName(tool) || JSON.stringify(result).includes('"module_') ? moduleToolResultForHistory(String(tool), result) : result;
}

/** The input of a create_plan call, its steps as planStepsForHistory keeps them. */
function withPlanStepsForHistory(input: unknown, madeByPlanWithApps = false): unknown {
  return isRecord(input) && Array.isArray(input.steps) ? { ...input, steps: planStepsForHistory(input.steps, madeByPlanWithApps) } : input;
}

/** The stored result of a create_task call: the linked record by its id, without its title. */
function createTaskResultForStorage(content: unknown): unknown {
  if (typeof content !== 'string') return content;
  try {
    const result: unknown = JSON.parse(content);
    const kept = sanitizeActionResultForReceipt('create_task', result);
    return kept === result ? content : JSON.stringify(kept);
  } catch {
    return content;
  }
}

function durableOrRedactedModuleToolResult(
  operation: string,
  value: unknown,
  trustedDurableResult?: DurableAgentActionResult,
): string {
  const durableResult = durableAgentActionResult(operation, value);
  if (durableResult) return JSON.stringify(durableResult);
  if (typeof value === 'string' && trustedDurableResult?.operation === operation) {
    try {
      const storedResult = durableAgentActionResultFromMetadata(JSON.parse(value));
      if (storedResult && JSON.stringify(storedResult) === JSON.stringify(trustedDurableResult)) {
        return JSON.stringify(storedResult);
      }
    } catch {
      // Fall through to the standard redaction below.
    }
  }
  return redactedModuleToolResult(operation);
}

/**
 * Sanitize Anthropic-shaped tool blocks while preserving valid tool_use /
 * tool_result pairs. Pass the same registry across ordered message rows so a
 * result can be matched to the tool call that produced it.
 */
export function sanitizeAgentBlocksForStorage(
  value: unknown,
  toolNames: ToolNameRegistry = new Map(),
  trustedDurableResult?: DurableAgentActionResult,
): unknown {
  if (!Array.isArray(value)) return value;

  return value.map((block) => {
    if (!isRecord(block)) return block;
    if (
      block.type === 'tool_use'
      && typeof block.id === 'string'
      && typeof block.name === 'string'
    ) {
      toolNames.set(block.id, block.name);
      if (block.name === 'create_plan') return { ...block, input: withPlanStepsForHistory(block.input) };
      if (!isGovernedModuleToolName(block.name)) return block;
      return {
        ...block,
        input: sanitizeGovernedModuleToolInput(block.name, block.input),
      };
    }

    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      const operation = toolNames.get(block.tool_use_id);
      if (operation === 'create_task') return { ...block, content: createTaskResultForStorage(block.content) };
      if (!isGovernedModuleToolName(operation)) return block;
      return {
        ...block,
        content: durableOrRedactedModuleToolResult(operation, block.content, trustedDurableResult),
      };
    }
    return block;
  });
}

export function sanitizeAgentToolCallsForStorage(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((call) => {
    if (!isRecord(call)) return call;
    if (call.tool === 'create_plan') return { ...call, params: withPlanStepsForHistory(call.params) };
    if (!isGovernedModuleToolName(call.tool)) return call;
    return {
      ...call,
      params: sanitizeGovernedModuleToolInput(call.tool, call.params),
    };
  });
}

export function sanitizeAgentMetadataForStorage(
  value: unknown,
  toolNames: ToolNameRegistry = new Map(),
  trustedDurableResult?: DurableAgentActionResult,
): Record<string, unknown> {
  const metadata = isRecord(value) ? value : {};
  return {
    ...metadata,
    ...(Object.hasOwn(metadata, 'agent_blocks')
      ? { agent_blocks: sanitizeAgentBlocksForStorage(metadata.agent_blocks, toolNames, trustedDurableResult) }
      : {}),
    ...(Object.hasOwn(metadata, 'tool_calls')
      ? { tool_calls: sanitizeAgentToolCallsForStorage(metadata.tool_calls) }
      : {}),
  };
}
