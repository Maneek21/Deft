/**
 * Throwaway (measure branch only): EXPLAIN (ANALYZE, BUFFERS) of the app-run
 * reconciliation's event lookup before (workspace events by source event) and
 * after (bounded by the people holding an item of the Run), on the seeded
 * synthetic workspace, for a Run one person got, one several people got, and
 * one nobody got. The Run notices are added here; every value is made up.
 *
 *   DATABASE_URL=... node --import tsx test/k34-measure/a2-explain.ts <out dir>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const outDir = process.argv[2] ?? '.';
mkdirSync(outDir, { recursive: true });
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query('SET jit = off');
const q = (text: string, values: unknown[] = []) => client.query(text, values);
const { db, closeDb } = await import('../../src/lib/db.js');
const { reconciledRunEventQuery, reconciledRunRecipients } = await import('../../src/lib/app-run-maintenance-attention.js');
const { attentionItems } = await import('@deft/db/schema');
const { and, eq } = await import('drizzle-orm');

const [{ id: orgId }] = (await q("SELECT id FROM orgs WHERE slug LIKE 'synthetic-%' LIMIT 1")).rows;
const people = (await q('SELECT user_id FROM org_members WHERE org_id = $1 ORDER BY user_id LIMIT 3', [orgId])).rows.map((row) => row.user_id as string);
const runs = { one: randomUUID(), several: randomUUID(), nobody: randomUUID() };
async function notice(userId: string, runId: string, kind: string) {
  const itemId = randomUUID();
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,state,dedupe_key,source_type,source_id,source_event_id,title,last_event_at)
    VALUES($1,$2,$3,$4,'updates','open_unseen',$5,'app_run',$6,$7,'App Run',now())`,
  [itemId, orgId, userId, `app_run_${kind}`, `app-run:${kind}:${runId}`, runId, `app-run:${runId}:${kind}`]);
  await q(`INSERT INTO attention_events(id,org_id,attention_item_id,user_id,event_type,source_event_id,payload) VALUES($1,$2,$3,$4,'source_event',$5,$6)`,
    [randomUUID(), orgId, itemId, userId, `app-run:${runId}:${kind}`, JSON.stringify({ source_type: 'app_run', source_id: runId })]);
}
await notice(people[0]!, runs.one, 'failure');
await notice(people[0]!, runs.one, 'reconciled');
await notice(people[0]!, runs.several, 'unknown_outcome');
await notice(people[1]!, runs.several, 'reconciled');
await notice(people[2]!, runs.several, 'reconciled');
await q('ANALYZE attention_items');
await q('ANALYZE attention_events');

const before = (runId: string) => ({
  text: 'select "id" from "attention_events" where ("attention_events"."org_id" = $1 and "attention_events"."source_event_id" = $2 and "attention_events"."event_type" = $3) limit $4',
  values: [orgId, `app-run:${runId}:reconciled`, 'source_event', 1],
});
const recipientsStatement = (runId: string) => { const built = db.selectDistinct({ user_id: attentionItems.user_id }).from(attentionItems).where(and(
  eq(attentionItems.org_id, orgId), eq(attentionItems.source_type, 'app_run'), eq(attentionItems.source_id, runId))).toSQL(); return { text: built.sql, values: built.params }; };
const after = async (runId: string) => {
  const recipients = await reconciledRunRecipients(db, orgId, runId);
  if (recipients.length === 0) return null;
  const built = reconciledRunEventQuery(db, orgId, runId, recipients).toSQL();
  return { text: built.sql, values: built.params };
};

let out = '';
const summary: Record<string, unknown> = {};
for (const [name, runId] of Object.entries(runs)) {
  const afterEvents = await after(runId);
  const statements: Array<[string, { text: string; values: unknown[] } | null]> = [
    ['before', before(runId)], ['after: the people', recipientsStatement(runId)], ['after: their event', afterEvents]];
  for (const [side, statement] of statements) {
    if (!statement) { out += `\n######## ${name} / ${side}: nobody got a notice, no statement\n`; summary[`${name}_${side}`] = { rows: 0, ms: 0, buffers: 0, skipped: true }; continue; }
    // Twice: the first warms the cache; the second is reported.
    await q(`EXPLAIN (ANALYZE, BUFFERS) ${statement.text}`, statement.values);
    const json = (await q(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.text}`, statement.values)).rows[0]['QUERY PLAN'][0];
    const text = (await q(`EXPLAIN (ANALYZE, BUFFERS) ${statement.text}`, statement.values)).rows.map((row) => row['QUERY PLAN']).join('\n');
    const rows = (await q(statement.text, statement.values)).rows.length;
    summary[`${name}_${side}`] = { rows, ms: json['Planning Time'] + json['Execution Time'], buffers: json.Plan['Shared Hit Blocks'] + json.Plan['Shared Read Blocks'] };
    out += `\n######## ${name} / ${side}: ${rows} row(s)\n${statement.text}\n${text}\n`;
  }
}
const events = (await q('SELECT count(*)::int AS n FROM attention_events WHERE org_id = $1', [orgId])).rows[0].n;
writeFileSync(join(outDir, 'a2-plans.txt'), `attention_events in the workspace: ${events}\n${out}`);
writeFileSync(join(outDir, 'a2.json'), JSON.stringify({ events, ...summary }, null, 2));
console.log(JSON.stringify(summary));
await client.end();
await closeDb();
process.exit(0);
