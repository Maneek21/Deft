import { sql, type SQL } from 'drizzle-orm';
import { db } from './db.js';
import { purgeExpiredPrivateAppCustody } from './app-private-file-custody.js';
/** Expiry denies reads immediately; this bounded sweep destroys retained ciphertext and tombstones. */
export async function purgeExpiredPrivateAppState(): Promise<number> {
  const presence = await db.execute(sql<{ present: string | null }>`SELECT to_regclass('public.app_private_state_records')::text AS present`);
  if (!presence.rows[0]?.present) return 0;
  const custody = await db.execute(sql<{ present: string | null }>`SELECT to_regclass('public.app_action_payloads')::text AS present`);
  if (custody.rows[0]?.present) await db.transaction(tx => purgeExpiredPrivateAppCustody(tx));
  const result = await db.execute(sql`WITH expired AS (
    SELECT ctid FROM app_private_state_records WHERE expires_at <= clock_timestamp()
    ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
  ) DELETE FROM app_private_state_records target USING expired WHERE target.ctid=expired.ctid RETURNING target.record_id`);
  return result.rows.length;
}

/** Whether the sweep above has anything to purge. */
export function expiredPrivateAppStateSql(): SQL {
  return sql`(EXISTS (SELECT 1 FROM app_private_state_records WHERE expires_at <= clock_timestamp())
    OR EXISTS (SELECT 1 FROM app_action_payloads WHERE purged_at IS NULL AND expires_at <= clock_timestamp())
    OR EXISTS (SELECT 1 FROM app_private_files WHERE purged_at IS NULL AND expires_at <= clock_timestamp()))`;
}
