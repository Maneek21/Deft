import { sql } from 'drizzle-orm';
import type { createAgentAccessWorkspace } from './agent-access-workspace.js';

/** The installed apps of a throwaway workspace and everything they hold, children first. Before `drop()`. */
export async function dropAppRecords({ orgId, run }: Pick<Awaited<ReturnType<typeof createAgentAccessWorkspace>>, 'orgId' | 'run'>) {
  for (const table of ['resource_relation_receipts', 'resource_relation_edges', 'resource_relation_sets', 'module_mutation_receipts', 'module_saved_views',
    'module_record_relations', 'module_records', 'module_versions', 'module_installations']) {
    // In parts: a busy machine cannot delete a very long list within the time one statement has.
    const some = sql`DELETE FROM ${sql.raw(table)} WHERE id IN (SELECT id FROM ${sql.raw(table)} WHERE org_id = ${orgId} LIMIT ${table === 'resource_relation_sets' ? 100 : 15_000})`;
    while ((await run(some)).rowCount) { /* until none is left */ }
  }
}
