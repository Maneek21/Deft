/**
 * Throwaway (measure branch only, never merged): the mixed bell case. One
 * person's needs_you lane starts with a message item followed by an approval
 * item, so the page (limit 1) shows the message and the lookahead row is the
 * approval. Polls GET /api/attention?lane=needs_you&limit=1 and reports DB ms,
 * statements and buffers per poll from pg_stat_statements, and latency.
 *
 *   DATABASE_URL=... node --import tsx test/k34-measure/f9.ts <label> <out dir>
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import pg from 'pg';

const [label = 'run', outDir = '.'] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const stats = new pg.Client({ connectionString: process.env.DATABASE_URL });
await stats.connect();
await stats.query('SET jit = off');
await stats.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
const q = (text: string, values: unknown[] = []) => stats.query(text, values);
const { attentionRoutes } = await import('../../src/routes/attention.js');
const { closeDb } = await import('../../src/lib/db.js');

const [{ id: orgId }] = (await q("SELECT id FROM orgs WHERE slug LIKE 'synthetic-%' LIMIT 1")).rows;
const OPEN = "('open_unseen','open_seen','acknowledged')";
// A person with an open approval of an action they asked for, anchored in a room they are in, and an open
// message item from a room they are in: both visible to them under the rule.
const [pick] = (await q(`
  SELECT ap.user_id, om.role, ap.id AS approval, mi.id AS message
  FROM attention_items ap
  JOIN agent_actions aa ON aa.id = ap.source_id AND aa.org_id = ap.org_id AND aa.user_id = ap.user_id AND aa.approval_status = 'pending'
  JOIN messages am ON am.id = aa.message_id
  JOIN space_members asm ON asm.space_id = am.space_id AND asm.user_id = ap.user_id
  JOIN org_members om ON om.org_id = ap.org_id AND om.user_id = ap.user_id AND om.is_active
  JOIN LATERAL (
    SELECT i.id FROM attention_items i
    JOIN messages m ON m.id = i.source_id AND m.is_deleted = false
    JOIN space_members sm ON sm.space_id = m.space_id AND sm.user_id = i.user_id
    WHERE i.org_id = ap.org_id AND i.user_id = ap.user_id AND i.source_type = 'message' AND i.state IN ${OPEN}
    LIMIT 1
  ) mi ON true
  WHERE ap.org_id = $1 AND ap.source_type = 'agent_action' AND ap.state IN ${OPEN}
  ORDER BY ap.user_id LIMIT 1`, [orgId])).rows;
if (!pick) throw new Error('no person with both a visible approval and a visible message item');
await q(`UPDATE attention_items SET lane = 'needs_you', state = 'open_unseen', last_event_at = now() + interval '2 days' WHERE id = $1`, [pick.message]);
await q(`UPDATE attention_items SET lane = 'needs_you', state = 'open_unseen', last_event_at = now() + interval '1 day' WHERE id = $1`, [pick.approval]);
await q('ANALYZE attention_items');

const app = new Hono();
app.use('*', async (c, next) => {
  (c as unknown as { set: (key: string, value: unknown) => void }).set('user', { id: pick.user_id, org_id: orgId, role: pick.role });
  await next();
});
app.route('/api/attention', attentionRoutes);
const poll = async (cursor?: string) => {
  const response = await app.request(`/api/attention?lane=needs_you&limit=1${cursor ? `&cursor=${cursor}` : ''}`);
  const body = await response.json() as { items: Array<{ id: string }>; next_cursor: string | null };
  if (response.status !== 200) throw new Error(`${response.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
};
const first = await poll();
if (first.items[0]?.id !== pick.message || !first.next_cursor) {
  throw new Error(`expected the message first with a cursor, got ${JSON.stringify(first.items.map((item) => item.id))}`);
}
const second = await poll(first.next_cursor);
if (second.items[0]?.id !== pick.approval) {
  throw new Error(`expected the approval on the next page, got ${JSON.stringify(second.items.map((item) => item.id))}`);
}
console.log('f9 preflight: page 1 shows the message, page 2 shows the approval');
for (let i = 0; i < 20; i += 1) await poll();

await q('SELECT pg_stat_statements_reset()');
const times: number[] = [];
const POLLS = 200;
for (let i = 0; i < POLLS; i += 1) {
  const t0 = performance.now();
  await poll();
  times.push(performance.now() - t0);
}
const rows = (await q(`SELECT query, calls, total_exec_time, total_plan_time, shared_blks_hit, shared_blks_read FROM pg_stat_statements
  WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND query NOT ILIKE '%pg_stat_statements%'`)).rows;
const sum = (list: typeof rows, key: string) => list.reduce((total, row) => total + Number(row[key]), 0);
const gate = rows.filter((row) => String(row.query).includes('review_role'));
const sorted = [...times].sort((a, b) => a - b);
const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
const result = {
  label, polls: POLLS,
  dbMsPerPoll: (sum(rows, 'total_exec_time') + sum(rows, 'total_plan_time')) / POLLS,
  planMsPerPoll: sum(rows, 'total_plan_time') / POLLS,
  statementsPerPoll: sum(rows, 'calls') / POLLS,
  buffersPerPoll: (sum(rows, 'shared_blks_hit') + sum(rows, 'shared_blks_read')) / POLLS,
  reviewGateStatementsPerPoll: sum(gate, 'calls') / POLLS,
  reviewGateMsPerPoll: (sum(gate, 'total_exec_time') + sum(gate, 'total_plan_time')) / POLLS,
  p50: pct(50), p95: pct(95),
};
console.log('f9', JSON.stringify(result));
writeFileSync(join(outDir, `f9-${label}.json`), JSON.stringify(result, null, 2));
await stats.end();
await closeDb();
process.exit(0);
