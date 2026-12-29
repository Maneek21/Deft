import { sql } from 'drizzle-orm';
import { db } from '../../src/lib/db.js';

export const DAMAGED_MARK = 'DamagedFileMarkerqz';
export type Damage = 'unreadable' | 'digest';

/** Damages the stored file of an installed app and returns what puts it back. `unreadable`: it no longer parses.
 * `digest`: it parses and no longer matches its digest. */
export async function damageAppFile(installationId: string, how: Damage) {
  const write = (manifest: unknown) => db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
    await tx.execute(sql`UPDATE module_versions SET manifest = ${JSON.stringify(manifest)}::jsonb WHERE installation_id = ${installationId} AND is_active`);
  });
  const [row] = (await db.execute(sql`SELECT manifest FROM module_versions WHERE installation_id = ${installationId} AND is_active`)).rows as [{ manifest: object }];
  await write(how === 'unreadable' ? { schema_version: '1', name: DAMAGED_MARK } : { ...row.manifest, name: DAMAGED_MARK });
  return () => write(row.manifest);
}
