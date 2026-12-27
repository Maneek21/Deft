import { sql } from 'drizzle-orm';
import type { createAgentAccessWorkspace } from './agent-access-workspace.js';

/** The installed apps of a throwaway workspace and everything they hold, children first. Before `drop()`. */
export async function dropAppRecords({ orgId, run }: Pick<Awaited<ReturnType<typeof createAgentAccessWorkspace>>, 'orgId' | 'run'>) {
  for (const table of ['resource_relation_receipts', 'resource_relation_edges', 'resource_relation_sets', 'module_mutation_receipts', 'module_saved_views',
    'module_record_relations', 'module_records', 'module_versions', 'module_installations']) {
    await run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${orgId}`);
  }
}
