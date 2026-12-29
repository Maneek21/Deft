import { sql } from 'drizzle-orm';
import { db } from '../../src/lib/db.js';

/** Removes a throwaway workspace and its people, also from tables that refuse an ordinary delete. */
export async function dropWorkspace(orgId: string, userIds: readonly string[]) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
    await tx.execute(sql`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ${orgId})`);
    const tables = await tx.execute(sql`SELECT c.table_name FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = 'org_id'`);
    for (const { table_name } of tables.rows) await tx.execute(sql`DELETE FROM ${sql.identifier(String(table_name))} WHERE org_id = ${orgId}`);
    for (const id of userIds) await tx.execute(sql`DELETE FROM users WHERE id = ${id}`);
    await tx.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`);
  });
}
