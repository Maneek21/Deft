import { createHash } from 'node:crypto';
import {
  ModuleRecordBulkCreateRequestSchema,
  type ModuleRecordBulkCreateRequest,
  MODULE_OPERATION_RESULT_SCHEMAS,
  type ModuleActor,
  type ModuleMutationResult,
} from '@deft/shared/modules';
import { ModuleError } from './module-errors.js';
import { createModuleRecord, preflightModuleMutation } from './module-service.js';

export const MODULE_RECORD_BULK_CREATE_ACTION = 'module_record_bulk_create' as const;
export const MAX_MODULE_BULK_CREATE_ROWS = 100;

export const ModuleRecordBulkCreateParamsSchema = ModuleRecordBulkCreateRequestSchema;
export type ModuleRecordBulkCreateParams = ModuleRecordBulkCreateRequest;

export type ModuleRecordBulkCreateProgress = {
  module_id: string;
  collection_key: string;
  status: 'completed' | 'partial_failed';
  requested: number;
  created: number;
  replayed: number;
  failed: 0 | 1;
  failed_index: number | null;
  resource_ids: string[];
};

export type ModuleRecordBulkCreateResult = ModuleRecordBulkCreateProgress & {
  status: 'completed';
  failed: 0;
  failed_index: null;
};

export class ModuleRecordBulkCreateError extends Error {
  constructor(
    message: string,
    public readonly progress: ModuleRecordBulkCreateProgress & {
      status: 'partial_failed';
      failed: 1;
      failed_index: number;
    },
  ) {
    super(message);
    this.name = 'ModuleRecordBulkCreateError';
  }
}

export function isModuleRecordBulkCreateAction(action: string): boolean {
  return action === MODULE_RECORD_BULK_CREATE_ACTION;
}

/**
 * True for a stored bulk create that a person proposed with their own MCP
 * token. Only the personal MCP adapter can persist this marker: a marker in
 * model- or agent-supplied params is stripped before the row is written.
 * Such an import runs as that person once approved; every other bulk create
 * runs as Defty or the agent employee, under the app's agent access setting.
 */
export function hasHumanMcpBulkProvenance(row: {
  action: string;
  source: string | null;
  agent_employee_id: string | null;
  params: unknown;
}): boolean {
  const params = row.params && typeof row.params === 'object' && !Array.isArray(row.params)
    ? row.params as Record<string, unknown>
    : {};
  const marker = params.__deft_human_mcp_principal;
  const principal = marker && typeof marker === 'object' && !Array.isArray(marker)
    ? marker as Record<string, unknown>
    : {};
  return row.action === MODULE_RECORD_BULK_CREATE_ACTION
    && row.source === 'mcp'
    && !row.agent_employee_id
    && principal.kind === 'human_mcp_v1'
    && typeof principal.client_id === 'string'
    && principal.client_id.length > 0
    && principal.client_id.length <= 256;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

export function moduleBulkCreateInputDigest(value: ModuleRecordBulkCreateParams): string {
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(stableValue({
      module_id: value.module_id,
      collection_key: value.collection_key,
      expected_manifest_digest: value.expected_manifest_digest,
      rows: value.rows,
    })))
    .digest('hex')}`;
}

function rowIdempotencyKey(input: ModuleRecordBulkCreateParams, index: number): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(stableValue({ batch: input.idempotency_key, index, row: input.rows[index] })))
    .digest('hex')
    .slice(0, 40);
  return `bulk-row:${digest}`;
}

export function sanitizeModuleBulkCreateParamsForHistory(value: unknown): Record<string, unknown> {
  const parsed = ModuleRecordBulkCreateParamsSchema.safeParse(value);
  if (!parsed.success) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const source = value as Record<string, unknown>;
    const safe: Record<string, unknown> = {};
    for (const key of [
      'module_id',
      'module_name',
      'collection_key',
      'collection_name',
      'expected_manifest_digest',
      'source_file_name',
      'input_digest',
    ]) {
      if (typeof source[key] === 'string') safe[key] = source[key];
    }
    if (typeof source.row_count === 'number') safe.row_count = source.row_count;
    if (Array.isArray(source.changed_fields)) {
      safe.changed_fields = source.changed_fields.filter((field): field is string => typeof field === 'string');
    }
    return safe;
  }
  const changedFields = new Set<string>();
  for (const row of parsed.data.rows) {
    Object.keys(row.data).forEach((field) => changedFields.add(field));
  }
  return {
    module_id: parsed.data.module_id,
    module_name: parsed.data.module_name ?? parsed.data.module_id,
    collection_key: parsed.data.collection_key,
    collection_name: parsed.data.collection_name ?? parsed.data.collection_key,
    expected_manifest_digest: parsed.data.expected_manifest_digest,
    ...(parsed.data.source_file_name ? { source_file_name: parsed.data.source_file_name } : {}),
    row_count: parsed.data.rows.length,
    changed_fields: [...changedFields].sort(),
    input_digest: moduleBulkCreateInputDigest(parsed.data),
  };
}

/**
 * History params for a stored bulk create that is being settled. A person's
 * own import (hasHumanMcpBulkProvenance) keeps the marker that names them, as
 * the approve paths already do; any other row keeps no marker.
 */
export function bulkCreateHistoryParamsForRow(row: Parameters<typeof hasHumanMcpBulkProvenance>[0]): Record<string, unknown> {
  const history = sanitizeModuleBulkCreateParamsForHistory(row.params);
  if (!hasHumanMcpBulkProvenance(row)) return history;
  const { client_id: clientId } = (row.params as { __deft_human_mcp_principal: { client_id: string } }).__deft_human_mcp_principal;
  return { ...history, __deft_human_mcp_principal: { kind: 'human_mcp_v1', client_id: clientId } };
}

export async function preflightModuleRecordBulkCreate(
  actor: ModuleActor,
  value: unknown,
): Promise<ModuleRecordBulkCreateParams> {
  const input = ModuleRecordBulkCreateParamsSchema.parse(value);
  for (const [index, row] of input.rows.entries()) {
    await preflightModuleMutation(actor, 'module_record_create', {
      module_id: input.module_id,
      collection_key: input.collection_key,
      data: row.data,
      expected_manifest_digest: input.expected_manifest_digest,
      idempotency_key: rowIdempotencyKey(input, index),
    });
  }
  return input;
}

export async function executeModuleRecordBulkCreate(
  actor: ModuleActor,
  value: unknown,
): Promise<ModuleRecordBulkCreateResult> {
  const input = ModuleRecordBulkCreateParamsSchema.parse(value);
  const mutations: ModuleMutationResult[] = [];
  for (const [index, row] of input.rows.entries()) {
    try {
      const created = await createModuleRecord(actor, {
        module_id: input.module_id,
        collection_key: input.collection_key,
        data: row.data,
        expected_manifest_digest: input.expected_manifest_digest,
        idempotency_key: rowIdempotencyKey(input, index),
      });
      mutations.push(created.mutation);
    } catch (error) {
      // Drizzle includes bound SQL parameters in generic query errors. Those
      // values are persisted on the parent action and signed receipt, so only
      // established ModuleError messages may cross this batch boundary.
      const detail = error instanceof ModuleError ? error.message : 'record creation failed';
      throw new ModuleRecordBulkCreateError(
        `Bulk import stopped at row ${index + 1}: ${detail}`,
        {
          module_id: input.module_id,
          collection_key: input.collection_key,
          requested: input.rows.length,
          created: mutations.filter((mutation) => !mutation.replayed).length,
          replayed: mutations.filter((mutation) => mutation.replayed).length,
          resource_ids: mutations.map((mutation) => mutation.resource_id),
          status: 'partial_failed' as const,
          failed: 1,
          failed_index: index,
        },
      );
    }
  }
  return MODULE_OPERATION_RESULT_SCHEMAS.module_record_bulk_create.parse({
    module_id: input.module_id,
    collection_key: input.collection_key,
    requested: input.rows.length,
    created: mutations.filter((mutation) => !mutation.replayed).length,
    replayed: mutations.filter((mutation) => mutation.replayed).length,
    resource_ids: mutations.map((mutation) => mutation.resource_id),
    status: 'completed', failed: 0, failed_index: null,
  }) as ModuleRecordBulkCreateResult;
}
