import type pg from 'pg';

const ZEROS = '0'.repeat(64);

/** Inserts a row with these values; every other required column gets a filler of its type. */
export async function insertBareRow(client: pg.Client, table: string, values: Record<string, unknown>): Promise<void> {
  const { rows } = await client.query<{ name: string; type: string }>(`SELECT column_name AS name, data_type AS type
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL`, [table]);
  const row: Record<string, unknown> = { ...values };
  for (const { name, type } of rows) {
    if (name in row) continue;
    row[name] = type === 'integer' ? 1 : type === 'jsonb' ? '{}' : type.startsWith('timestamp') ? new Date().toISOString()
      : name.endsWith('_digest') ? `sha256:${ZEROS}` : 'x';
  }
  const names = Object.keys(row);
  await client.query(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})`,
    Object.values(row));
}
