import { ZodError } from 'zod';
import { z } from 'zod';
import { MODULE_OPERATION_RESULT_SCHEMAS } from '@deft/shared/modules';

const DurableModuleMutationResultSchema = z.strictObject({
  status: z.literal('completed'),
  operation: z.enum([
    'module_record_create',
    'module_record_update',
  ]),
  resource_id: z.string().min(1).max(512),
  record_id: z.string().min(1).max(255),
  installation_id: z.string().min(1).max(255),
  module_id: z.string().min(1).max(255),
  collection_key: z.string().min(1).max(255),
  revision: z.number().int().nonnegative(),
  archived: z.boolean(),
  changed_fields: z.array(z.string().min(1).max(255)).max(256),
  replayed: z.boolean(),
});

export const DurableAgentActionResultSchema = DurableModuleMutationResultSchema;

export type DurableAgentActionResult = z.infer<typeof DurableAgentActionResultSchema>;

function parseResultContent(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Keep only schema-validated mutation identity/status facts for a later agent
 * turn. Record values, raw inputs, idempotency material, and provider output
 * never enter this projection.
 */
export function durableAgentActionResult(
  operation: string,
  value: unknown,
): DurableAgentActionResult | null {
  const candidate = parseResultContent(value);
  if (
    operation !== 'module_record_create'
    && operation !== 'module_record_update'
  ) return null;

  const parsed = MODULE_OPERATION_RESULT_SCHEMAS[operation].safeParse(candidate);
  if (!parsed.success) return null;
  return DurableModuleMutationResultSchema.parse({
    status: 'completed',
    operation,
    resource_id: parsed.data.resource_id,
    record_id: parsed.data.record_id,
    installation_id: parsed.data.installation_id,
    module_id: parsed.data.module_id,
    collection_key: parsed.data.collection_key,
    revision: parsed.data.revision,
    archived: parsed.data.archived,
    changed_fields: parsed.data.changed_fields,
    replayed: parsed.data.replayed,
  });
}

export function durableAgentActionResultFromMetadata(value: unknown): DurableAgentActionResult | null {
  const parsed = DurableAgentActionResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function durableAgentActionResultHistoryText(result: DurableAgentActionResult): string {
  return `The ${result.operation} operation completed with durable result identifiers: ${JSON.stringify(result)}. Reuse these identifiers for later steps, and check the latest record revision before an update.`;
}

type Hit = Record<string, unknown>;
type HitSource = { id?: unknown; url?: unknown; created_at?: unknown };

/** Fields that other fields of the same hit already spell out, by lookup. */
const taskHit = ({ number: _number, project_prefix: _prefix, display_name: _name, ...hit }: Hit): Hit => hit;
const messageHit = ({ source_url: url, source_label: label, space_id: spaceId, user_name: author, ...hit }: Hit): Hit => ({
  ...hit,
  user_name: author,
  // The label is "<author>, <age>"; the address holds the room's id.
  ...(typeof label === 'string' && label.startsWith(`${author}, `) ? { when: label.slice(`${author}, `.length) } : { source_label: label }),
  ...(typeof url === 'string' && typeof spaceId === 'string' && url.includes(encodeURIComponent(spaceId)) ? {} : { space_id: spaceId }),
  url,
});
const SEARCH_HITS: Record<string, { list?: string; hit?: (hit: Hit) => Hit }> = {
  search_tasks: { hit: taskHit },
  list_my_tasks: { hit: taskHit },
  search_messages: { hit: messageHit },
  // In chat this lookup is run as search_messages (agent-runner.ts).
  search_blockers: { hit: (hit) => ('source_url' in hit ? messageHit(hit) : hit) },
  search_knowledge: {},
  search_decisions: {},
  search_documents: { list: 'documents' },
  search_notes: { list: 'notes' },
  wiki_search: { list: 'pages' },
};

/**
 * A search result as the model reads it: one entry per hit, holding the hit's
 * own source address instead of repeating the hit in `sources`. A source that
 * does not belong to exactly one hit, or whose address differs from the hit's
 * own, stays in `sources`. What was held back ({ id, withheld: true }) and the
 * rest of the result stay as they are. Stored results and the citations shown
 * to people are not made from this.
 */
function searchResultForModel(operation: string | undefined, result: unknown, sources: unknown[]): { result: unknown; sources: unknown[] } | null {
  const shape = operation !== undefined && Object.hasOwn(SEARCH_HITS, operation) ? SEARCH_HITS[operation]! : null;
  if (!shape || !result || typeof result !== 'object') return null;
  const hits: unknown = shape.list ? (result as Hit)[shape.list] : result;
  if (!Array.isArray(hits) || !hits.every((hit) => hit && typeof hit === 'object' && typeof hit.id === 'string')) return null;

  const byId = new Map<string, HitSource[]>();
  for (const source of sources as HitSource[]) {
    if (typeof source?.id === 'string') byId.set(source.id, [...(byId.get(source.id) ?? []), source]);
  }
  const counts = new Map<string, number>();
  for (const { id } of hits) counts.set(id, (counts.get(id) ?? 0) + 1);
  const folded = new Set<unknown>();
  const entries = (hits as Array<Hit & { id: string }>).map((hit) => {
    const entry: Hit = hit.withheld === true || !shape.hit ? { ...hit } : shape.hit(hit);
    const own = byId.get(hit.id);
    const source = own?.length === 1 && counts.get(hit.id) === 1 && hit.withheld !== true ? own[0]! : null;
    if (!source || (source.url !== undefined && entry.url !== undefined && entry.url !== source.url)) return entry;
    folded.add(source);
    return {
      ...entry,
      ...(source.created_at !== undefined && entry.created_at === undefined ? { created_at: source.created_at } : {}),
      ...(source.url !== undefined ? { url: source.url } : {}),
    };
  });
  return {
    result: shape.list ? { ...result, [shape.list]: entries } : entries,
    sources: sources.filter((source) => !folded.has(source)),
  };
}

export function agentToolResultContent(
  result: unknown,
  sources: unknown[],
  nextReads?: unknown,
  relationshipContext?: unknown,
  operation?: string,
): string {
  const search = searchResultForModel(operation, result, sources);
  return JSON.stringify({
    result: search ? search.result : result,
    ...(search && search.sources.length === 0 ? {} : { sources: search ? search.sources : sources }),
    ...(nextReads ? { next_reads: nextReads } : {}),
    ...(relationshipContext ? { relationship_context: relationshipContext } : {}),
  });
}

/** Safe, recoverable evidence for the model; no raw input or exception details. */
export function agentToolFailure(error: unknown) {
  if (error instanceof ZodError) {
    return {
      code: 'VALIDATION_ERROR',
      error: 'Invalid tool arguments. Read the tool schema and retry with corrected arguments.',
      fields: error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })),
    };
  }
  return { code: 'TOOL_FAILED', error: 'The tool could not complete this lookup. Report the failure; do not interpret it as missing records.' };
}
