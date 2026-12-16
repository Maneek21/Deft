/**
 * Throwaway replay (measure branch only, never merged): plays a derived request
 * timeline (kind, person index, relative time, write method and route class;
 * no ids, names or text) against the seeded synthetic workspace, in order.
 *
 * - Polls go through the real route (GET /api/attention): the sim's own polls
 *   with no lane and the default limit (cursor pages follow the person's last
 *   next_cursor), and modelled web-bell polls (lane=needs_you&limit=1).
 * - Writes are committed writes to the table of their route class (a new
 *   message for `messages`; the person's unseen items seen for
 *   `attention-seen`, as POST /api/attention/mark-all-seen does; one item
 *   acknowledged; the person's room read marker; otherwise one row of that
 *   table updated). A class whose table has no row here commits a transaction
 *   that takes an id instead, which ends the memo the same way.
 *   Background jobs commit a job_queue row.
 * - Order is kept; time is not waited out (the memo's key is the database
 *   snapshot, so only the order of commits and polls decides a hit).
 *
 *   DATABASE_URL=... node --import tsx test/k34-measure/replay.ts <label> <out dir> <timeline.json>...
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';

const [label = 'run', outDir = '.', ...timelines] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const stats = new pg.Client({ connectionString: process.env.DATABASE_URL });
await stats.connect();
await stats.query('SET jit = off');
await stats.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
const q = (text: string, values: unknown[] = []) => stats.query(text, values);

const { attentionRoutes } = await import('../../src/routes/attention.js');
const memo = await import('../../src/lib/attention-read-memo.js').catch(() => null) as null | {
  attentionReadMemoStats: () => { countHits: number; countReads: number; backfillSkips: number; backfillRuns: number };
  resetAttentionReadMemo: () => void;
};
const { closeDb } = await import('../../src/lib/db.js');

const [{ id: orgId }] = (await q("SELECT id FROM orgs WHERE slug LIKE 'synthetic-%' LIMIT 1")).rows;
const users = (await q(`SELECT om.user_id AS id, om.role, count(ai.id)::int AS items FROM org_members om
  LEFT JOIN attention_items ai ON ai.org_id = om.org_id AND ai.user_id = om.user_id
  WHERE om.org_id = $1 GROUP BY 1, 2 ORDER BY 3 DESC, 1`, [orgId])).rows as Array<{ id: string; role: string; items: number }>;
const rooms = (await q('SELECT id FROM spaces WHERE org_id = $1 ORDER BY id', [orgId])).rows.map((row) => row.id as string);
const roomOf = new Map<string, string>();
for (const row of (await q(`SELECT DISTINCT ON (sm.user_id) sm.user_id, sm.space_id FROM space_members sm JOIN spaces s ON s.id = sm.space_id
  WHERE s.org_id = $1 ORDER BY sm.user_id, sm.space_id`, [orgId])).rows) roomOf.set(row.user_id, row.space_id);

const TABLE: Record<string, string> = {
  'message-reactions': 'reactions', 'task-comments': 'task_comments', tasks: 'tasks', 'agent-actions': 'agent_actions',
  auth: 'web_sessions', 'mcp-read': 'mcp_tokens', 'mcp-write': 'mcp_tokens', wiki: 'wiki_pages', 'drive-files': 'drive_files',
  documents: 'documents', 'document-shares': 'document_shares', events: 'events', pins: 'pinned_messages', spaces: 'spaces',
};
const updatable = new Map<string, string | null>();
for (const table of new Set(Object.values(TABLE))) {
  const columns = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND table_schema = 'public' ORDER BY ordinal_position`, [table])).rows.map((row) => row.column_name as string);
  const rows = columns.length ? Number((await q(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${table} LIMIT 1) one`)).rows[0].n) : 0;
  updatable.set(table, rows > 0 ? (columns.includes('updated_at') ? 'updated_at = now()' : `${columns[0]} = ${columns[0]}`) : null);
}
const fallbacks: Record<string, number> = {};
const writesByClass: Record<string, number> = {};

async function write(cls: string, person: string) {
  writesByClass[cls] = (writesByClass[cls] ?? 0) + 1;
  if (cls === 'messages') {
    await q(`INSERT INTO messages AS k34w (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'replayed')`,
      [randomUUID(), orgId, roomOf.get(person) ?? rooms[0], person]);
    return;
  }
  if (cls === 'attention-seen') {
    await q(`UPDATE attention_items AS k34w SET state = 'open_seen', seen_at = now(), updated_at = now()
      WHERE org_id = $1 AND user_id = $2 AND state = 'open_unseen'`, [orgId, person]);
    return;
  }
  if (cls === 'attention-ack') {
    await q(`UPDATE attention_items AS k34w SET state = 'acknowledged', acknowledged_at = now(), updated_at = now()
      WHERE id = (SELECT id FROM attention_items WHERE org_id = $1 AND user_id = $2 AND state IN ('open_unseen', 'open_seen') ORDER BY last_event_at DESC LIMIT 1)`, [orgId, person]);
    return;
  }
  if (cls === 'space-read') {
    await q(`UPDATE space_members AS k34w SET last_read_at = now() WHERE user_id = $1 AND space_id = $2`, [person, roomOf.get(person) ?? rooms[0]]);
    return;
  }
  if (cls === 'job') {
    await q(`INSERT INTO job_queue AS k34w (id, org_id, queue, name, data, status) VALUES ($1, $2, 'scheduled-jobs', 'k34-replay', '{}'::jsonb, 'completed')`,
      [randomUUID(), orgId]);
    return;
  }
  const table = TABLE[cls];
  const set = table ? updatable.get(table) : null;
  if (table && set) {
    await q(`UPDATE ${table} AS k34w SET ${set} WHERE ctid = (SELECT ctid FROM ${table} LIMIT 1)`);
    return;
  }
  fallbacks[cls] = (fallbacks[cls] ?? 0) + 1;
  await q('SELECT pg_current_xact_id() AS k34w');
}

type Event = { t: number; k: 'p' | 'w'; p: number; g?: number; l?: string; n?: number; c?: string };
const pct = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : null;
const result: Record<string, unknown> = { label, users: users.length, hasMemo: Boolean(memo) };

async function dbTotals() {
  const rows = (await q(`SELECT calls, total_exec_time, total_plan_time, shared_blks_hit, shared_blks_read FROM pg_stat_statements
    WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND query NOT ILIKE '%k34w%' AND query NOT ILIKE '%pg_stat_statements%' AND query NOT ILIKE '%information_schema%'`)).rows;
  const sum = (key: string) => rows.reduce((total, row) => total + Number(row[key]), 0);
  return { statements: sum('calls'), ms: sum('total_exec_time') + sum('total_plan_time'), buffers: sum('shared_blks_hit') + sum('shared_blks_read') };
}

for (const file of timelines) {
  const name = basename(file).replace(/\.json$/, '');
  const events = (JSON.parse(readFileSync(file, 'utf8')) as { events: Event[] }).events;
  // Pattern people: the ones who poll, busiest first, onto the synthetic people with the most items first; the rest after.
  const polls = new Map<number, number>();
  for (const event of events) if (event.k === 'p') polls.set(event.p, (polls.get(event.p) ?? 0) + 1);
  const order = [...polls.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([p]) => p);
  // One account per pattern person, no modulo: pollers first (busiest onto the most items), then everyone else.
  const everyone = [...new Set(events.map((event) => event.p).filter((p) => p >= 0))];
  const rank = [...order, ...everyone.filter((p) => !order.includes(p)).sort((a, b) => a - b)];
  if (rank.length > users.length) throw new Error(`${name}: ${rank.length} people, ${users.length} accounts`);
  const personOf = (p: number) => users[rank.indexOf(p)]!;
  const apps = new Map<string, Hono>();
  const appFor = (user: { id: string; role: string }) => {
    let app = apps.get(user.id);
    if (!app) {
      app = new Hono();
      app.use('*', async (c, next) => {
        (c as unknown as { set: (key: string, value: unknown) => void }).set('user', { id: user.id, org_id: orgId, role: user.role });
        await next();
      });
      app.route('/api/attention', attentionRoutes);
      apps.set(user.id, app);
    }
    return app;
  };
  memo?.resetAttentionReadMemo();
  const cursors = new Map<string, string | null>();
  const times: Record<string, number[]> = { all: [], bell: [], fresh: [], page: [] };
  await q('SELECT pg_stat_statements_reset()');
  const started = performance.now();
  for (const event of events) {
    const user = event.p < 0 ? users[0]! : personOf(event.p);
    if (event.k === 'w') { await write(event.c ?? 'other', user.id); continue; }
    const kind = event.l ? 'bell' : event.g ? 'page' : 'fresh';
    const cursor = kind === 'page' ? cursors.get(user.id) : null;
    const path = event.l ? `/api/attention?lane=${event.l}&limit=${event.n ?? 50}`
      : cursor ? `/api/attention?cursor=${encodeURIComponent(cursor)}` : '/api/attention';
    const t0 = performance.now();
    const response = await appFor(user).request(path);
    const body = await response.json() as { next_cursor?: string | null };
    const ms = performance.now() - t0;
    if (response.status !== 200) throw new Error(`${name}: ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
    if (!event.l) cursors.set(user.id, body.next_cursor ?? null);
    times.all!.push(ms); times[kind]!.push(ms);
  }
  const wallS = (performance.now() - started) / 1000;
  const totals = await dbTotals();
  const pollCount = times.all!.length;
  const summary = (list: number[]) => { const sorted = [...list].sort((a, b) => a - b); return { n: list.length, p50: pct(sorted, 50), p95: pct(sorted, 95) }; };
  const memoStats = memo?.attentionReadMemoStats() ?? null;
  result[name] = {
    events: events.length, polls: pollCount, wallS,
    latency: Object.fromEntries(Object.entries(times).filter(([, list]) => list.length).map(([key, list]) => [key, summary(list)])),
    dbMsPerPoll: totals.ms / pollCount, buffersPerPoll: totals.buffers / pollCount, statementsPerPoll: totals.statements / pollCount,
    people: rank.length, pollers: order.length, accounts: users.length,
    memo: memoStats && {
      ...memoStats,
      countHitRate: memoStats.countHits / Math.max(1, memoStats.countHits + memoStats.countReads),
      backfillSkipRate: memoStats.backfillSkips / Math.max(1, memoStats.backfillSkips + memoStats.backfillRuns),
    },
  };
  console.log(name, JSON.stringify(result[name]));
}
result.writesByClass = writesByClass;
result.fallbacks = fallbacks;
result.updatable = Object.fromEntries(updatable);
writeFileSync(join(outDir, `replay-${label}.json`), JSON.stringify(result, null, 2));
await stats.end();
await closeDb();
process.exit(0);
