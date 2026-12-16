/**
 * Throwaway measurement (measure branch only, never merged): times
 * GET /api/attention (default lane, limit 50) for the person with the most
 * items and for a guest, and the message-edit notice refresh, on the seeded
 * synthetic workspace. DB time and buffers come from pg_stat_statements; one
 * extra call's statements are explained (ANALYZE, BUFFERS).
 *
 *   DATABASE_URL=... node --import tsx test/k34-measure/measure.ts <label> <out dir>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import pg from 'pg';

const label = process.argv[2] ?? 'run';
const outDir = process.argv[3] ?? '.';
const POLLS = Number(process.env.K34_POLLS ?? 200);
const EDITS = Number(process.env.K34_EDITS ?? 50);
mkdirSync(outDir, { recursive: true });

const stats = new pg.Client({ connectionString: process.env.DATABASE_URL });
await stats.connect();
await stats.query('SET jit = off');
await stats.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
const q = (text: string, values: unknown[] = []) => stats.query(text, values);

const { attentionRoutes } = await import('../../src/routes/attention.js');
const { refreshMessageNoticeText } = await import('../../src/lib/message-notice-edit.js');
const { db, closeDb } = await import('../../src/lib/db.js');

const [{ id: orgId }] = (await q("SELECT id FROM orgs WHERE slug LIKE 'synthetic-%' LIMIT 1")).rows;
const persona = async (where: string) => (await q(`SELECT ai.user_id AS id, om.role, count(*)::int AS items
  FROM attention_items ai JOIN org_members om ON om.user_id = ai.user_id AND om.org_id = ai.org_id
  WHERE ai.org_id = $1 ${where} GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 1`, [orgId])).rows[0] as { id: string; role: string; items: number };
const personas = { heavy: await persona(''), guest: await persona("AND om.role = 'guest'") };

/** Every statement the app's pools send while `run` runs (not this script's own client). */
async function capture(run: () => Promise<unknown>) {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  const seen: Array<{ text: string; values: unknown[] }> = [];
  proto.query = function (this: unknown, ...args: unknown[]) {
    if (this !== stats) {
      const [first, second] = args as [unknown, unknown];
      const text = typeof first === 'string' ? first : (first as { text?: string })?.text;
      const values = Array.isArray(second) ? second : (first as { values?: unknown[] })?.values;
      if (typeof text === 'string') seen.push({ text, values: Array.isArray(values) ? values : [] });
    }
    return original.apply(this, args);
  };
  try { await run(); } finally { proto.query = original; }
  return seen;
}

async function explainAll(statements: Array<{ text: string; values: unknown[] }>) {
  const out: Array<{ text: string; planMs: number; execMs: number; hit: number; read: number; plan: string }> = [];
  for (const statement of statements) {
    if (!/^\s*(select|with)\b/i.test(statement.text)) continue;
    try {
      const json = (await q(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.text}`, statement.values)).rows[0]['QUERY PLAN'][0];
      const text = (await q(`EXPLAIN (ANALYZE, BUFFERS) ${statement.text}`, statement.values)).rows.map((row) => row['QUERY PLAN']).join('\n');
      out.push({
        text: statement.text, planMs: json['Planning Time'], execMs: json['Execution Time'],
        hit: json.Plan['Shared Hit Blocks'] + (json.Planning?.['Shared Hit Blocks'] ?? 0),
        read: json.Plan['Shared Read Blocks'] + (json.Planning?.['Shared Read Blocks'] ?? 0), plan: text,
      });
    } catch (error) {
      out.push({ text: statement.text, planMs: 0, execMs: 0, hit: 0, read: 0, plan: `EXPLAIN failed: ${(error as Error).message}` });
    }
  }
  return out;
}

const tableStats = async () => Object.fromEntries((await q(`SELECT relname, seq_scan, seq_tup_read, idx_scan FROM pg_stat_user_tables
  WHERE relname IN ('attention_items','attention_events','notifications','agent_actions','messages')`)).rows
  .map((row) => [row.relname, { seq_scan: Number(row.seq_scan), seq_tup_read: Number(row.seq_tup_read), idx_scan: Number(row.idx_scan) }]));
const flushWait = () => new Promise((resolve) => setTimeout(resolve, 11_000));

async function statementStats(top = 12) {
  const rows = (await q(`SELECT calls, total_exec_time, total_plan_time, shared_blks_hit, shared_blks_read, rows, left(regexp_replace(query, '\\s+', ' ', 'g'), 400) AS query
    FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND query NOT ILIKE '%pg_stat_statements%' AND query NOT ILIKE 'EXPLAIN%' AND query NOT ILIKE '%pg_current_xact_id%'`)).rows;
  const sum = (key: string) => rows.reduce((total, row) => total + Number(row[key]), 0);
  return {
    statements: sum('calls'), execMs: sum('total_exec_time'), planMs: sum('total_plan_time'),
    hit: sum('shared_blks_hit'), read: sum('shared_blks_read'),
    top: rows.sort((a, b) => (Number(b.total_exec_time) + Number(b.total_plan_time)) - (Number(a.total_exec_time) + Number(a.total_plan_time)))
      .slice(0, top).map((row) => ({ calls: Number(row.calls), execMs: Number(row.total_exec_time), planMs: Number(row.total_plan_time),
        blocks: Number(row.shared_blks_hit) + Number(row.shared_blks_read), rows: Number(row.rows), query: row.query })),
  };
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
const result: Record<string, unknown> = { label, polls: POLLS, edits: EDITS, personas };
let plans = '';

async function measure(name: string, calls: number, once: () => Promise<unknown>, warmup = 10, busy = false) {
  for (let i = 0; i < warmup; i += 1) await once();
  await flushWait();
  const tablesBefore = await tableStats();
  await q('SELECT pg_stat_statements_reset()');
  const times: number[] = [];
  for (let i = 0; i < calls; i += 1) {
    // Busy: another transaction that writes commits before every call (it takes a transaction id).
    if (busy) await q('SELECT pg_current_xact_id()');
    const started = performance.now();
    await once();
    times.push(performance.now() - started);
  }
  await flushWait();
  const tablesAfter = await tableStats();
  const statementsRun = await statementStats();
  const sorted = [...times].sort((a, b) => a - b);
  const tables = Object.fromEntries(Object.keys(tablesAfter).map((table) => [table, {
    seq_scan_per_call: (tablesAfter[table]!.seq_scan - (tablesBefore[table]?.seq_scan ?? 0)) / calls,
    seq_tup_read_per_call: (tablesAfter[table]!.seq_tup_read - (tablesBefore[table]?.seq_tup_read ?? 0)) / calls,
    idx_scan_per_call: (tablesAfter[table]!.idx_scan - (tablesBefore[table]?.idx_scan ?? 0)) / calls,
  }]));
  const captured = await capture(once);
  const explained = await explainAll(captured);
  plans += `\n\n######## ${label} / ${name}: ${captured.length} statements in one call\n`;
  for (const entry of explained) {
    plans += `\n==== plan ${entry.planMs.toFixed(2)} ms, exec ${entry.execMs.toFixed(2)} ms, buffers ${entry.hit + entry.read}\n${entry.text.replace(/\s+/g, ' ').slice(0, 1500)}\n${entry.plan}\n`;
  }
  result[name] = {
    calls, p50: pct(sorted, 50), p95: pct(sorted, 95), max: sorted.at(-1), mean: times.reduce((a, b) => a + b, 0) / calls,
    dbMsPerCall: (statementsRun.execMs + statementsRun.planMs) / calls,
    dbExecMsPerCall: statementsRun.execMs / calls, dbPlanMsPerCall: statementsRun.planMs / calls,
    buffersPerCall: (statementsRun.hit + statementsRun.read) / calls, statementsPerCall: statementsRun.statements / calls,
    tables, top: statementsRun.top,
    explainOneCall: {
      statements: captured.length,
      explained: explained.length,
      sumMs: explained.reduce((total, entry) => total + entry.planMs + entry.execMs, 0),
      buffers: explained.reduce((total, entry) => total + entry.hit + entry.read, 0),
    },
  };
  console.log(name, JSON.stringify({ p50: pct(sorted, 50), p95: pct(sorted, 95), dbMsPerCall: (result[name] as { dbMsPerCall: number }).dbMsPerCall,
    buffersPerCall: (result[name] as { buffersPerCall: number }).buffersPerCall, statementsPerCall: statementsRun.statements / calls }));
}

const shapes: Array<[string, string, boolean]> = [
  ['default', '/api/attention?limit=50', false],
  ['bell', '/api/attention?lane=needs_you&limit=1', false],
  ['needs_you60', '/api/attention?lane=needs_you&state=open&limit=60', false],
  ['default_busy', '/api/attention?limit=50', true],
  ['bell_busy', '/api/attention?lane=needs_you&limit=1', true],
];
for (const [name, person] of Object.entries(personas)) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as unknown as { set: (key: string, value: unknown) => void }).set('user', { id: person.id, org_id: orgId, role: person.role });
    await next();
  });
  app.route('/api/attention', attentionRoutes);
  for (const [shape, path, busy] of shapes) {
    let last: unknown = null;
    const poll = async () => {
      const response = await app.request(path);
      if (response.status !== 200) throw new Error(`${name}: ${response.status} ${await response.text()}`);
      last = await response.json();
    };
    await measure(`${shape}_${name}`, POLLS, poll, 10, busy);
    const body = last as { items: Array<{ id: string }>; counts: unknown; next_cursor: string | null };
    result[`response_${shape}_${name}`] = { items: body.items.length, ids: body.items.map((item) => item.id), counts: body.counts, next: body.next_cursor };
  }
}

// The App Run reconciliation's event lookup (lib/app-run-maintenance-attention.ts:51): org and source, no person.
{
  const [{ source }] = (await q(`SELECT source_event_id AS source FROM attention_events WHERE org_id = $1 AND event_type = 'source_event' LIMIT 1`, [orgId])).rows;
  const sample = { text: `select "id" from "attention_events" where ("attention_events"."org_id" = $1 and "attention_events"."source_event_id" = $2 and "attention_events"."event_type" = $3) limit $4`,
    values: [orgId, 'app-run:none:reconciled', 'source_event', 1] };
  const found = { ...sample, values: [orgId, source, 'source_event', 1] };
  const explained = await explainAll([sample, found]);
  plans += `\n\n######## ${label} / app-run reconciliation lookup\n`;
  for (const entry of explained) plans += `\n==== plan ${entry.planMs.toFixed(2)} ms, exec ${entry.execMs.toFixed(2)} ms, buffers ${entry.hit + entry.read}\n${entry.plan}\n`;
  result.app_run_lookup = explained.map((entry) => ({ ms: entry.planMs + entry.execMs, buffers: entry.hit + entry.read }));
}

// The edit of a busy message: its notices' text refreshed, rolled back each time.
const [{ busy, room }] = (await q(`SELECT n.metadata->>'message_id' AS busy, n.metadata->>'space_id' AS room FROM notifications n
  WHERE n.org_id = $1 AND n.body = 'busy' LIMIT 1`, [orgId])).rows;
class Rollback extends Error {}
let edit = 0;
const editOnce = async () => {
  edit += 1;
  try {
    await db.transaction(async (tx) => {
      await refreshMessageNoticeText(tx as never, { id: busy, orgId, spaceId: room, parentId: null, content: `edited ${edit}`, mentionedUserIds: [] });
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
};
await measure('notice_edit', EDITS, editOnce, 3);

writeFileSync(join(outDir, `${label}.json`), JSON.stringify(result, null, 2));
writeFileSync(join(outDir, `${label}-plans.txt`), plans);
console.log(JSON.stringify(result, null, 2).slice(0, 20_000));
await stats.end();
await closeDb();
process.exit(0);
