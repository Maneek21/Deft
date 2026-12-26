/**
 * MCP bearer verification cache: who is let in, and with what rights, is the
 * same with the cache warm as with it cold. The cache may only spare a bcrypt
 * compare whose answer is already known; every revocation, activity, version,
 * scope and membership check still reads the database on every request.
 *
 * The file also prints the CPU cost of the compare and of a request, cold
 * and warm, as `[mcp-auth-cost]` lines. Those numbers are reported, never
 * asserted.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { format } from 'node:util';
import { performance } from 'node:perf_hooks';
import { Hono } from 'hono';
import pg from 'pg';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL;
if (!DATABASE_URL || !/(?:test|ci|acceptance)/i.test(new URL(DATABASE_URL).pathname)) {
  throw new Error('MCP token cache proof requires a disposable DEFT_TEST_DATABASE_URL');
}

const ORG_ID = randomUUID();
const OWNER_ID = randomUUID();
const MEMBER_ID = randomUUID();
const LEGACY_AGENT_COUNT = 9;

type TokenModule = typeof import('../src/lib/mcp-token.js');
let db: typeof import('../src/lib/db.js').db;
let closeDb: (() => Promise<void>) | undefined;
let sql: typeof import('drizzle-orm').sql;
let bcrypt: typeof import('bcryptjs').default;
let tokens: TokenModule;
let direct: typeof import('./fixtures/headless-auth-gateway.js');
let verifiedBearerKey: typeof import('../src/lib/verified-bearer-cache.js').verifiedBearerKey;
let agentEmployeeRoutes: typeof import('../src/routes/agent-employees.js').agentEmployeeRoutes;
let mcpServerV1Routes: typeof import('../src/routes/mcp-server-v1.js').mcpServerV1Routes;
const employeeUserIds: string[] = [];

// ── output capture: no bearer, cache key or stored hash, nor a short piece
// of one, may be printed. Every console method and both process streams are
// checked BEFORE the text is passed on; a match is recorded by label only
// and is passed on masked, never as the value.
const secrets = new Map<string, string>(); // fragment -> label
const captured: string[] = [];
const leaks: string[] = [];
let lastForwarded = '';
function screen(text: string): string {
  let out = text;
  for (const [fragment, label] of secrets) {
    if (out.includes(fragment)) {
      leaks.push(label);
      out = out.split(fragment).join('*'.repeat(fragment.length));
    }
  }
  return out;
}
const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
const originalConsole = Object.fromEntries(consoleMethods.map((m) => [m, console[m]])) as Record<typeof consoleMethods[number], (...args: unknown[]) => void>;
for (const method of consoleMethods) {
  console[method] = (...args: unknown[]) => {
    const text = format(...args);
    captured.push(text);
    const checked = screen(text);
    lastForwarded = checked;
    originalConsole[method]!.call(console, checked);
  };
}
const originalWrites = { stdout: process.stdout.write, stderr: process.stderr.write };
for (const name of ['stdout', 'stderr'] as const) {
  const stream = process[name];
  const original = originalWrites[name];
  stream.write = function checkedWrite(this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]) {
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) {
      // latin1 keeps one character per byte, so a masked chunk keeps its
      // exact byte length and framed reporter output stays intact.
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('latin1');
      captured.push(text);
      const checked = screen(text);
      if (checked !== text) chunk = typeof chunk === 'string' ? checked : Buffer.from(checked, 'latin1');
    }
    return (original as (...a: unknown[]) => boolean).call(this, chunk, ...rest);
  } as typeof stream.write;
}
/** Measurement output carries numbers only, and goes through the same check. */
function report(line: string) {
  console.log(`[mcp-auth-cost] ${line}`);
}
function addSecret(fragment: string, label: string) {
  if (fragment.length >= 8) secrets.set(fragment, label);
}
function rememberSecretBearer(raw: string) {
  const key = verifiedBearerKey(raw); // the cache key
  addSecret(raw, 'bearer');
  addSecret(raw.slice(0, 18), 'bearer stored prefix');
  addSecret(raw.slice(0, 12), 'bearer short prefix');
  addSecret(raw.slice(-10), 'bearer short suffix');
  addSecret(key, 'cache key');
  addSecret(key.slice(0, 16), 'cache key short prefix');
}
function rememberSecretHash(hash: string | null | undefined) {
  if (!hash) return;
  addSecret(hash, 'stored hash');
  addSecret(hash.slice(0, 29), 'stored hash version, cost and salt');
  addSecret(hash.slice(7, 29), 'stored hash salt');
  addSecret(hash.slice(29), 'stored hash digest');
}

// ── query spy: records each SQL text, and can reorder the rows of the
// first-class prefix read so a test controls the order it returns. ──
const queryLog: string[] = [];
let scannedEmployees: string[] = [];
let prefixRowsFirst: string | null = null;
const originalClientQuery = pg.Client.prototype.query;
function rowHas(row: unknown, id: string): boolean {
  return (Array.isArray(row) ? row : Object.values(row as object)).includes(id);
}
function adjust(text: string, result: unknown) {
  const res = result as { rows?: unknown[] } | undefined;
  if (res?.rows && /from "agent_employees"/i.test(text) && /"mcp_token_hash"/.test(text) && !/limit|count\(/i.test(text)) {
    scannedEmployees = res.rows.map(row => Array.isArray(row) ? row[0] : (row as { id: string }).id);
  }
  if (prefixRowsFirst && res?.rows && /from "mcp_tokens"/i.test(text) && /"token_prefix" = \$1/.test(text)) {
    const first = prefixRowsFirst;
    res.rows = [...res.rows].sort((a, b) => Number(rowHas(b, first)) - Number(rowHas(a, first)));
  }
  return result;
}
pg.Client.prototype.query = function spiedQuery(this: unknown, ...args: unknown[]) {
  const config = args[0] as string | { text?: string } | undefined;
  const text = typeof config === 'string' ? config : config?.text ?? '';
  queryLog.push(text);
  const last = args.length - 1;
  if (typeof args[last] === 'function') {
    const callback = args[last] as (err: unknown, res: unknown) => void;
    args[last] = (err: unknown, res: unknown) => callback(err, err ? res : adjust(text, res));
    return (originalClientQuery as (...a: unknown[]) => unknown).apply(this, args);
  }
  const result = (originalClientQuery as (...a: unknown[]) => unknown).apply(this, args);
  if (result && typeof (result as Promise<unknown>).then === 'function') {
    return (result as Promise<unknown>).then((res) => adjust(text, res));
  }
  return result;
} as typeof pg.Client.prototype.query;
/** Gateway reads of agent_employees: the ones that select the stored hash. */
function gatewayReads(texts: string[]) {
  return texts.filter((t) => /from "agent_employees"/i.test(t) && /"mcp_token_hash"/.test(t));
}

const rowsOf = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

before(async () => {
  process.env.DATABASE_URL = DATABASE_URL;
  ({ db, closeDb } = await import('../src/lib/db.js'));
  ({ sql } = await import('drizzle-orm'));
  bcrypt = (await import('bcryptjs')).default;
  tokens = await import('../src/lib/mcp-token.js');
  direct = await import('./fixtures/headless-auth-gateway.js');
  ({ verifiedBearerKey } = await import('../src/lib/verified-bearer-cache.js'));
  ({ agentEmployeeRoutes } = await import('../src/routes/agent-employees.js'));
  ({ mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js'));
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${ORG_ID}, 'Token Cache Org', ${'tcache-' + ORG_ID.slice(0, 8)})`);
  await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${OWNER_ID}, ${OWNER_ID + '@test.local'}, 'Cache Owner')`);
  await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${MEMBER_ID}, ${MEMBER_ID + '@test.local'}, 'Cache Member')`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG_ID}, ${OWNER_ID}, 'owner', true)`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG_ID}, ${MEMBER_ID}, 'member', true)`);
});

after(async () => {
  for (const method of consoleMethods) console[method] = originalConsole[method]! as never;
  process.stdout.write = originalWrites.stdout;
  process.stderr.write = originalWrites.stderr;
  pg.Client.prototype.query = originalClientQuery;
  const cleanup = [
    // Even if a delete below is blocked, no live hash of this file is left for later gateway scans.
    sql`UPDATE agent_employees SET mcp_token_hash = NULL, is_active = false WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM mcp_tokens WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM api_keys WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM agent_channel_tokens WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ORG_ID})`,
    sql`DELETE FROM agent_actions WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM activity_log WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM agent_employees WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM org_member_privilege_history WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM org_members WHERE org_id = ${ORG_ID}`,
  ];
  for (const statement of cleanup) await db.execute(statement).catch(() => undefined);
  for (const id of [OWNER_ID, MEMBER_ID, ...employeeUserIds]) {
    await db.execute(sql`DELETE FROM users WHERE id = ${id}`).catch(() => undefined);
  }
  await db.execute(sql`DELETE FROM orgs WHERE id = ${ORG_ID}`).catch(() => undefined);
  await closeDb?.();
});

function app() {
  const hono = new Hono();
  hono.use('/api/*', async (c, next) => {
    c.set('user' as never, { id: OWNER_ID, org_id: ORG_ID, email: OWNER_ID + '@test.local', role: 'owner' } as never);
    await next();
  });
  hono.route('/api/agent-employees', agentEmployeeRoutes);
  hono.route('/api/mcp/v1', mcpServerV1Routes);
  return hono;
}

const cache = () => tokens.mcpTokenVerificationCacheForTests;
function counters() {
  return cache().stats();
}
function since(start: ReturnType<typeof counters>) {
  const now = counters();
  return {
    compares: now.bcrypt_compares - start.bcrypt_compares,
    prefix: now.prefix_compares - start.prefix_compares,
    gateway: now.gateway_compares - start.gateway_compares,
    hits: now.hits - start.hits,
    misses: now.misses - start.misses,
    size: now.size,
  };
}

async function refusal(promise: Promise<unknown>): Promise<{ status: number; code: string; message: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    return { status: e.status ?? -1, code: e.code ?? '', message: e.message ?? '' };
  }
}

async function createAgent(name: string): Promise<{ employeeId: string; userId: string; raw: string }> {
  const created = await app().request('/api/agent-employees', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, role: 'custom', system_prompt: 'Do the work.' }),
  });
  assert.equal(created.status, 201, `create ${name}: ${created.status}`);
  const body = await created.json() as { employee: { id: string }; user_id: string; api_key: string };
  employeeUserIds.push(body.user_id);
  rememberSecretBearer(body.api_key);
  assert.ok(/^deft_[0-9a-f]{64}$/.test(body.api_key), 'employee keys have a 32-byte hex suffix');
  const [row] = rowsOf<{ token_hash: string }>(await db.execute(sql`SELECT token_hash FROM mcp_tokens WHERE org_id = ${ORG_ID} AND agent_employee_id = ${body.employee.id} AND revoked_at IS NULL`));
  rememberSecretHash(row?.token_hash);
  return { employeeId: body.employee.id, userId: body.user_id, raw: body.api_key };
}

async function storedRounds(sqlText: ReturnType<typeof sql>): Promise<number> {
  const [row] = rowsOf<{ hash: string }>(await db.execute(sqlText));
  assert.ok(row?.hash);
  return bcrypt.getRounds(row.hash);
}

async function measureGatewayMiss(raw: string) {
  const { agentEmployees, apiKeys, mcpTokens } = await import('@deft/db/schema');
  const { and, eq, isNotNull, isNull } = await import('drizzle-orm');
  return db.transaction(async tx => {
    // Other suites can change employee rows during bcrypt. Compare independent
    // left-join results with the resolver's scan in the very same snapshot.
    const eligible = await tx.select({ id: agentEmployees.id }).from(agentEmployees).leftJoin(mcpTokens, and(
      eq(mcpTokens.org_id, agentEmployees.org_id), eq(mcpTokens.agent_employee_id, agentEmployees.id),
      eq(mcpTokens.token_hash, agentEmployees.mcp_token_hash),
    )).leftJoin(apiKeys, and(
      // An older key that is off in the list of keys is not one to compare with.
      eq(apiKeys.org_id, agentEmployees.org_id), eq(apiKeys.agent_employee_id, agentEmployees.id),
      eq(apiKeys.key_hash, agentEmployees.mcp_token_hash), eq(apiKeys.is_active, false),
    )).where(and(isNotNull(agentEmployees.mcp_token_hash), eq(agentEmployees.is_active, true),
      eq(agentEmployees.is_deleted, false), isNull(mcpTokens.id), isNull(apiKeys.id)));
    scannedEmployees = [];
    const start = counters();
    const select = db.select;
    db.select = tx.select.bind(tx);
    try {
      assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
    } finally {
      db.select = select;
    }
    const cost = since(start);
    assert.deepEqual([...scannedEmployees].sort(), eligible.map(row => row.id).sort());
    assert.equal(cost.gateway, scannedEmployees.length);
    return cost;
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

// ── measurement helpers (printed, never asserted) ──
type Sample = { cpu: number; wall: number };
function summarize(samples: Sample[]) {
  const pick = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    return `median=${median.toFixed(2)} min=${sorted[0]!.toFixed(2)} max=${sorted[sorted.length - 1]!.toFixed(2)}`;
  };
  return `n=${samples.length} cpu_ms ${pick(samples.map((s) => s.cpu))} wall_ms ${pick(samples.map((s) => s.wall))}`;
}
async function sample(fn: () => unknown): Promise<Sample> {
  const cpu0 = process.cpuUsage();
  const wall0 = performance.now();
  await fn();
  const cpu = process.cpuUsage(cpu0);
  return { cpu: (cpu.user + cpu.system) / 1000, wall: performance.now() - wall0 };
}
/** Cold = the cache emptied before each request, which runs today's queries and compares. */
async function measureColdAndWarm(label: string, fn: () => unknown, n: number) {
  const cold: Sample[] = [];
  let coldCompares = 0;
  for (let i = 0; i < n; i += 1) {
    cache().clear();
    // eslint-disable-next-line no-await-in-loop
    cold.push(await sample(fn));
    coldCompares += counters().bcrypt_compares;
  }
  cache().clear();
  await fn(); // first request fills the cache
  const warm: Sample[] = [];
  const start = counters();
  for (let i = 0; i < n; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    warm.push(await sample(fn));
  }
  const warmCompares = since(start).compares;
  report(`${label} before(first request / cache empty) ${summarize(cold)} compares_per_request=${(coldCompares / n).toFixed(2)}`);
  report(`${label} after(hit) ${summarize(warm)} compares_per_request=${(warmCompares / n).toFixed(2)}`);
}

// ─────────────────────────────────────────────────────────────────────────

test('measure: bcryptjs compare CPU at cost 10 and cost 12', async () => {
  const raw = randomBytes(32).toString('base64url');
  for (const rounds of [10, 12]) {
    const hash = await bcrypt.hash(raw, rounds);
    const samples: Sample[] = [];
    const n = rounds === 10 ? 25 : 21;
    for (let i = 0; i < n; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      samples.push(await sample(() => bcrypt.compare(raw, hash)));
    }
    report(`bcryptjs.compare cost=${rounds} ${summarize(samples)} node=${process.version} arch=${process.arch}`);
  }
});

const legacy: Array<{ employeeId: string; raw: string; hash: string }> = [];

test(`gateway path: ${LEGACY_AGENT_COUNT} legacy employee hashes; a hit reads one employee and runs no compare`, async () => {
  for (let i = 0; i < LEGACY_AGENT_COUNT; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const agent = await createAgent(`Legacy Scout ${i}`);
    const raw = randomBytes(32).toString('base64url');
    // eslint-disable-next-line no-await-in-loop
    const hash = await bcrypt.hash(raw, 10);
    rememberSecretBearer(raw);
    rememberSecretHash(hash);
    // A legacy credential: the employee hash only, with no mcp_tokens row.
    // eslint-disable-next-line no-await-in-loop
    await db.execute(sql`DELETE FROM mcp_tokens WHERE agent_employee_id = ${agent.employeeId}`);
    // eslint-disable-next-line no-await-in-loop
    await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${hash} WHERE id = ${agent.employeeId}`);
    legacy.push({ employeeId: agent.employeeId, raw, hash });
  }
  const [scan] = rowsOf<{ total: number; outside: number }>(await db.execute(sql`
    SELECT count(*)::int AS total, count(*) FILTER (WHERE org_id <> ${ORG_ID})::int AS outside
    FROM agent_employees WHERE mcp_token_hash IS NOT NULL AND is_active = true AND is_deleted = false`));
  report(`gateway scan size: ${scan!.total} live employees with a hash (${scan!.outside} from other orgs in this database)`);

  const target = legacy[LEGACY_AGENT_COUNT - 1]!;
  cache().clear();
  let start = counters();
  const first = await tokens.resolveMcpPrincipal(target.raw);
  const firstCost = since(start);
  assert.equal(first.kind, 'agent');
  assert.equal(first.token_id, undefined, 'a legacy hash has no first-class token id');
  assert.equal((first as { gateway_employees: Array<{ employee_id: string }> }).gateway_employees[0]!.employee_id, target.employeeId);
  assert.ok(firstCost.compares >= 1);
  assert.equal(firstCost.size, 1);

  start = counters();
  let queriesFrom = queryLog.length;
  const second = await tokens.resolveMcpPrincipal(target.raw);
  const secondCost = since(start);
  assert.deepEqual(second, first);
  assert.equal(secondCost.compares, 0, 'a hit scans no other agent');
  assert.equal(secondCost.hits, 1);
  // Exactly one gateway read, filtered to the cached employee's id, with a limit.
  let reads = gatewayReads(queryLog.slice(queriesFrom));
  assert.equal(reads.length, 1, 'a hit reads one employee row');
  assert.match(reads[0]!, /"agent_employees"\."id" = \$\d+/);
  assert.match(reads[0]!, /limit \$\d+/i);
  assert.equal(tokens.firstClassMcpAuthentication(second), null, 'a legacy hash never gets a first-class record');

  // The standalone test fixture now has its own cache. Prime it separately.
  const coldFrom = queryLog.length;
  const directCold = await direct.resolveGatewayToken(target.raw);
  assert.equal(gatewayReads(queryLog.slice(coldFrom)).length, 2);
  assert.equal(directCold.gateway_employees[0]!.employee_id, target.employeeId);
  const directStart = direct.directComparisons();
  start = counters();
  queriesFrom = queryLog.length;
  const gateway = await direct.resolveGatewayToken(target.raw);
  assert.equal(direct.directComparisons(), directStart);
  assert.equal(since(start).compares, 0);
  reads = gatewayReads(queryLog.slice(queriesFrom));
  assert.equal(reads.length, 1);
  assert.match(reads[0]!, /"agent_employees"\."id" = \$\d+/);
  assert.equal(gateway.gateway_employees[0]!.employee_id, target.employeeId);

  report(`compares per request, legacy employee hash (gateway path, scan=${scan!.total}): first=${firstCost.compares} hit=${secondCost.compares}`);
  await measureColdAndWarm(`resolveMcpPrincipal legacy-hash gateway scan=${scan!.total}`, () => tokens.resolveMcpPrincipal(target.raw), 11);
});

test('gateway path: after the employee hash changes, the old bearer is refused and the new one works', async () => {
  const target = legacy[0]!;
  await direct.resolveGatewayToken(target.raw);
  await tokens.resolveMcpPrincipal(target.raw); // warm
  assert.equal(await refusal(tokens.resolveMcpPrincipal(target.raw)), 'ok');

  const raw2 = randomBytes(32).toString('base64url');
  const hash2 = await bcrypt.hash(raw2, 10);
  rememberSecretBearer(raw2);
  rememberSecretHash(hash2);
  await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${hash2} WHERE id = ${target.employeeId}`);

  const start = counters();
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(target.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
  assert.deepEqual(await refusal(direct.resolveGatewayToken(target.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
  assert.ok(since(start).compares >= 1, 'the stale entry was dropped and the full compare ran');
  const fresh = await tokens.resolveMcpPrincipal(raw2);
  assert.equal((fresh as { gateway_employees: Array<{ employee_id: string }> }).gateway_employees[0]!.employee_id, target.employeeId);
  target.raw = raw2;
  target.hash = hash2;
});

test('gateway path: a deactivated or deleted legacy employee is refused with the cache warm', async () => {
  const target = legacy[1]!;
  await tokens.resolveMcpPrincipal(target.raw);
  await db.execute(sql`UPDATE agent_employees SET is_active = false WHERE id = ${target.employeeId}`);
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(target.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
  await db.execute(sql`UPDATE agent_employees SET is_active = true WHERE id = ${target.employeeId}`);
  assert.equal(await refusal(tokens.resolveMcpPrincipal(target.raw)), 'ok');
  await direct.resolveGatewayToken(target.raw);
  await db.execute(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${target.employeeId}`);
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(target.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
  assert.deepEqual(await refusal(direct.resolveGatewayToken(target.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
  await db.execute(sql`UPDATE agent_employees SET is_deleted = false WHERE id = ${target.employeeId}`);
});

test('unknown bearer (miss path): never cached, costs one compare per eligible employee hash', async () => {
  const mirrored = await createAgent('Mirrored Scout');
  // An older key, on the agent's row alone, that was switched off in the list of keys.
  const ended = await createAgent('Ended Scout');
  await db.execute(sql`INSERT INTO api_keys (id, org_id, agent_employee_id, name, key_hash, key_prefix, permissions, is_active, created_by)
    SELECT gen_random_uuid()::text, org_id, id, 'Older key', mcp_token_hash, 'deft_older', ARRAY['read:tasks'], false, ${OWNER_ID} FROM agent_employees WHERE id = ${ended.employeeId}`);
  await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id = ${ORG_ID} AND agent_employee_id = ${ended.employeeId}`);
  const unknown = randomBytes(32).toString('base64url');
  rememberSecretBearer(unknown);
  cache().clear();
  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const cost = await measureGatewayMiss(unknown);
    assert.equal(cost.size, 0, 'a refused bearer is never cached');
    assert.equal(cost.hits, 0);
    assert.equal(cost.prefix, 0, 'no first-class row has this prefix');
    assert.ok(legacy.every(item => scannedEmployees.includes(item.employeeId)));
    assert.ok(!scannedEmployees.includes(mirrored.employeeId));
    assert.ok(!scannedEmployees.includes(ended.employeeId), 'an older key that is off is not compared');
    assert.equal(cost.compares, cost.prefix + cost.gateway);
    if (i === 0) report(`compares per request, unknown bearer (miss path): ${cost.compares} (unchanged by the cache)`);
  }
  await measureColdAndWarm('resolveMcpPrincipal unknown-bearer', () => refusal(tokens.resolveMcpPrincipal(unknown)), 5);
});

let primary: { employeeId: string; userId: string; raw: string };

test('miss then hit: the second request skips bcrypt and returns an equal principal and record', async () => {
  primary = await createAgent('Primary Scout');
  report(`path: agent token from POST /api/agent-employees -> first-class mcp_tokens, cost=${await storedRounds(sql`SELECT token_hash AS hash FROM mcp_tokens WHERE agent_employee_id = ${primary.employeeId} AND revoked_at IS NULL`)}`);
  cache().clear();
  let start = counters();
  const first = await tokens.resolveMcpPrincipal(primary.raw);
  const miss = since(start);
  assert.equal(first.kind, 'agent');
  assert.ok(first.token_id, 'first-class token');
  assert.equal(miss.compares, 1);
  assert.equal(miss.misses, 1);
  assert.equal(miss.size, 1, 'the successful compare filled the cache');
  const firstRecord = tokens.firstClassMcpAuthentication(first);
  assert.ok(firstRecord);

  start = counters();
  const second = await tokens.resolveMcpPrincipal(primary.raw);
  const hit = since(start);
  assert.equal(hit.compares, 0, 'the hit ran no bcrypt compare');
  assert.equal(hit.hits, 1);
  assert.notEqual(second, first, 'a fresh principal object');
  assert.deepEqual(second, first);
  assert.deepEqual(tokens.firstClassMcpAuthentication(second), firstRecord);
  assert.ok(Object.isFrozen(tokens.firstClassMcpAuthentication(second)));

  // last_used_at is written on the hit as on the compare.
  await db.execute(sql`UPDATE mcp_tokens SET last_used_at = NULL WHERE id = ${first.token_id!}`);
  await tokens.resolveMcpPrincipal(primary.raw);
  const [used] = rowsOf<{ last_used_at: Date | null }>(await db.execute(sql`SELECT last_used_at FROM mcp_tokens WHERE id = ${first.token_id!}`));
  assert.ok(used?.last_used_at, 'last_used_at updated on a hit');

  report(`compares per request, first-class agent token (cost 12): first=${miss.compares} hit=${hit.compares}`);
  await measureColdAndWarm('resolveMcpPrincipal first-class agent cost=12', () => tokens.resolveMcpPrincipal(primary.raw), 11);
});

test('one HTTP request resolves the bearer once (POST /ping, JSON-RPC tools/list and tools/call)', async () => {
  const requests: Array<[string, RequestInit & { path: string }]> = [
    ['POST /api/mcp/v1/ping', { path: '/api/mcp/v1/ping', method: 'POST', body: '{}' }],
    ['JSON-RPC tools/list', { path: '/api/mcp/v1', method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }],
    ['JSON-RPC tools/call fetch_unread', { path: '/api/mcp/v1', method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fetch_unread', arguments: { caller_employee_slug: 'unused' } } }) }],
  ];
  for (const [label, init] of requests) {
    const send = () => app().request(init.path, { method: init.method, body: init.body, headers: { 'content-type': 'application/json', authorization: `Bearer ${primary.raw}` } });
    cache().clear();
    let start = counters();
    // eslint-disable-next-line no-await-in-loop
    const cold = await send();
    const coldCost = since(start);
    start = counters();
    // eslint-disable-next-line no-await-in-loop
    const warm = await send();
    const warmCost = since(start);
    assert.equal(warm.status, cold.status);
    assert.equal(coldCost.compares, 1, `${label}: one compare, so one resolve, per request`);
    assert.equal(warmCost.compares, 0);
    report(`http ${label}: status=${cold.status} compares first=${coldCost.compares} hit=${warmCost.compares}`);
  }
  const ping = () => app().request('/api/mcp/v1/ping', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', authorization: `Bearer ${primary.raw}` } });
  await measureColdAndWarm('http POST /api/mcp/v1/ping first-class agent cost=12', ping, 11);
  const legacyPing = () => app().request('/api/mcp/v1/ping', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', authorization: `Bearer ${legacy[LEGACY_AGENT_COUNT - 1]!.raw}` } });
  await measureColdAndWarm('http POST /api/mcp/v1/ping legacy-hash gateway', legacyPing, 11);
});

test('regenerate (route): the old bearer is refused on its next request, the new one works', async () => {
  await tokens.resolveMcpPrincipal(primary.raw); // warm
  const res = await app().request(`/api/agent-employees/${primary.employeeId}/regenerate-token`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { api_key: string; mcp_token_id: string };
  rememberSecretBearer(body.api_key);
  report(`path: agent token from POST /api/agent-employees/:id/regenerate-token -> first-class mcp_tokens, cost=${await storedRounds(sql`SELECT token_hash AS hash FROM mcp_tokens WHERE id = ${body.mcp_token_id}`)}`);
  rememberSecretHash(rowsOf<{ token_hash: string }>(await db.execute(sql`SELECT token_hash FROM mcp_tokens WHERE id = ${body.mcp_token_id}`))[0]?.token_hash);

  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(primary.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
  const ping = await app().request('/api/mcp/v1/ping', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', authorization: `Bearer ${primary.raw}` } });
  assert.equal(ping.status, 401);
  const fresh = await tokens.resolveMcpPrincipal(body.api_key);
  assert.equal(fresh.token_id, body.mcp_token_id);
  primary.raw = body.api_key;
});

test('regenerate (issueEmployeeToken, revoke existing): the old bearer gets 401, the new one works', async () => {
  const agent = await createAgent('Rotating Scout');
  await tokens.resolveMcpPrincipal(agent.raw);
  assert.equal(await refusal(tokens.resolveMcpPrincipal(agent.raw)), 'ok'); // warm hit
  const next = await tokens.issueEmployeeToken(ORG_ID, agent.employeeId);
  rememberSecretBearer(next);
  rememberSecretHash(rowsOf<{ token_hash: string }>(await db.execute(sql`SELECT token_hash FROM mcp_tokens WHERE agent_employee_id = ${agent.employeeId} AND revoked_at IS NULL`))[0]?.token_hash);
  report(`path: agent token from issueEmployeeToken -> first-class mcp_tokens, cost=${await storedRounds(sql`SELECT token_hash AS hash FROM mcp_tokens WHERE agent_employee_id = ${agent.employeeId} AND revoked_at IS NULL`)}`);

  const sizeBefore = counters().size;
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(agent.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
  assert.equal(counters().size, sizeBefore - 1, 'the old bearer entry was dropped');
  assert.equal(await refusal(tokens.resolveMcpPrincipal(next)), 'ok');
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(agent.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });

  await measureColdAndWarm('resolveMcpPrincipal first-class agent cost=10', () => tokens.resolveMcpPrincipal(next), 11);
});

test('revoke: a revoked mcp_tokens row is refused on the very next request with the cache warm', async () => {
  const agent = await createAgent('Revoked Scout');
  const first = await tokens.resolveMcpPrincipal(agent.raw);
  await tokens.resolveMcpPrincipal(agent.raw);
  const sizeBefore = counters().size;
  await db.execute(sql`UPDATE mcp_tokens SET revoked_at = now() WHERE id = ${first.token_id!}`);
  const start = counters();
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(agent.raw)), { status: 401, code: 'unauthorized', message: 'Invalid bearer token' });
  const cost = since(start);
  assert.equal(cost.compares, 0, 'refused from the fresh row, no compare needed');
  assert.equal(cost.size, sizeBefore - 1, 'the refused entry was dropped');
  const ping = await app().request('/api/mcp/v1/ping', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', authorization: `Bearer ${agent.raw}` } });
  assert.equal(ping.status, 401);
});

test('employee deactivated or deleted: refused on the next request with the cache warm', async () => {
  const agent = await createAgent('Paused Scout');
  await tokens.resolveMcpPrincipal(agent.raw);
  await tokens.resolveMcpPrincipal(agent.raw);
  const inactive = { status: 403, code: 'forbidden', message: 'Agent employee is inactive or unavailable' };

  await db.execute(sql`UPDATE agent_employees SET is_active = false WHERE id = ${agent.employeeId}`);
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(agent.raw)), inactive);
  await db.execute(sql`UPDATE agent_employees SET is_active = true WHERE id = ${agent.employeeId}`);
  await tokens.resolveMcpPrincipal(agent.raw);
  await tokens.resolveMcpPrincipal(agent.raw); // warm again

  await db.execute(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${agent.employeeId}`);
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(agent.raw)), inactive);
  await db.execute(sql`UPDATE agent_employees SET is_deleted = false WHERE id = ${agent.employeeId}`);
});

test('membership: a human token is refused once its owner is deactivated; it works again when reactivated', async () => {
  const issued = await tokens.issuePersonalMcpToken({ orgId: ORG_ID, userId: MEMBER_ID, name: 'cache member', scopes: ['read:workspace'], createdBy: MEMBER_ID });
  rememberSecretBearer(issued.raw);
  rememberSecretHash(rowsOf<{ token_hash: string }>(await db.execute(sql`SELECT token_hash FROM mcp_tokens WHERE id = ${issued.tokenId}`))[0]?.token_hash);
  report(`path: personal token from issuePersonalMcpToken -> first-class mcp_tokens (human), cost=${await storedRounds(sql`SELECT token_hash AS hash FROM mcp_tokens WHERE id = ${issued.tokenId}`)}`);
  cache().clear();
  const first = await tokens.resolveMcpPrincipal(issued.raw);
  const record = tokens.firstClassMcpAuthentication(first);
  let start = counters();
  const second = await tokens.resolveMcpPrincipal(issued.raw);
  assert.equal(since(start).compares, 0);
  assert.deepEqual(second, first);
  assert.deepEqual(tokens.firstClassMcpAuthentication(second), record);

  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ORG_ID} AND user_id = ${MEMBER_ID}`);
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(issued.raw)), { status: 403, code: 'forbidden', message: 'MCP token owner is not an active org member' });
  await db.execute(sql`UPDATE org_members SET is_active = true, role = 'admin' WHERE org_id = ${ORG_ID} AND user_id = ${MEMBER_ID}`);
  start = counters();
  const back = await tokens.resolveMcpPrincipal(issued.raw);
  assert.equal(since(start).compares, 1, 'the refused entry was dropped, so a full compare ran');
  assert.equal((back as { role: string }).role, 'admin', 'the role is read fresh');
  start = counters();
  const backHit = await tokens.resolveMcpPrincipal(issued.raw);
  assert.equal(since(start).compares, 0);
  assert.equal((backHit as { role: string }).role, 'admin');
  await db.execute(sql`UPDATE org_members SET role = 'member' WHERE org_id = ${ORG_ID} AND user_id = ${MEMBER_ID}`);
  assert.equal((await tokens.resolveMcpPrincipal(issued.raw) as { role: string }).role, 'member', 'a role change shows up on a hit');

  await measureColdAndWarm('resolveMcpPrincipal first-class human cost=10', () => tokens.resolveMcpPrincipal(issued.raw), 11);
});

test('versions and scopes: each bump shows up fresh in the first-class record on a hit', async () => {
  const agent = await createAgent('Versioned Scout');
  const first = await tokens.resolveMcpPrincipal(agent.raw);
  const r0 = tokens.firstClassMcpAuthentication(first)!;
  const hitWith = async () => {
    const start = counters();
    const principal = await tokens.resolveMcpPrincipal(agent.raw);
    assert.equal(since(start).compares, 0, 'served from a verified hit');
    return { principal, record: tokens.firstClassMcpAuthentication(principal)! };
  };

  // The three versions are kept by database triggers: each moves only when an
  // authority column of its row changes, so each bump is a real change.
  await db.execute(sql`UPDATE mcp_tokens SET scopes = array_append(scopes, 'read:apps') WHERE id = ${first.token_id!}`);
  let { principal, record } = await hitWith();
  assert.equal(record.token_authorization_version, r0.token_authorization_version + 1);
  assert.ok(principal.scopes.includes('read:apps'), 'scopes read fresh on a hit');
  assert.ok(record.scopes.includes('read:apps'));

  await db.execute(sql`UPDATE agent_employees SET disabled_tools = array_append(coalesce(disabled_tools, '{}'::text[]), 'task_create') WHERE id = ${agent.employeeId}`);
  ({ principal, record } = await hitWith());
  assert.equal(record.employee_authorization_version, r0.employee_authorization_version! + 1);
  assert.ok((principal as { gateway_employees: Array<{ disabled_tools: string[] }> }).gateway_employees[0]!.disabled_tools.includes('task_create'));

  await db.execute(sql`UPDATE org_members SET role = (CASE WHEN role = 'guest' THEN 'member' ELSE 'guest' END)::org_role WHERE org_id = ${ORG_ID} AND user_id = ${agent.userId}`);
  ({ principal, record } = await hitWith());
  assert.equal(record.membership_authorization_version, r0.membership_authorization_version + 1, 'the agent membership version flows through on a hit');

  assert.deepEqual(
    { ...record },
    {
      ...r0,
      token_authorization_version: r0.token_authorization_version + 1,
      employee_authorization_version: r0.employee_authorization_version! + 1,
      membership_authorization_version: r0.membership_authorization_version + 1,
      scopes: [...r0.scopes, 'read:apps'].sort(),
    },
  );
});

const REFUSED = { status: 401, code: 'unauthorized', message: 'Invalid bearer token' };
const tokenIdOf = (principal: unknown) => (principal as { token_id?: string }).token_id;

test('same bearer on two first-class rows: the row the prefix read returns first decides, cold or warm', async () => {
  for (const revoke of ['first inserted', 'second inserted'] as const) {
    // eslint-disable-next-line no-await-in-loop
    const agent = await createAgent(`Twin Scout ${revoke}`);
    // eslint-disable-next-line no-await-in-loop
    const [original] = rowsOf<{ id: string }>(await db.execute(sql`
      SELECT id FROM mcp_tokens WHERE org_id = ${ORG_ID} AND agent_employee_id = ${agent.employeeId} AND revoked_at IS NULL`));
    // The same raw bearer on a second row, with its own salted hash.
    // eslint-disable-next-line no-await-in-loop
    const twin = await tokens.issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: agent.employeeId, rawToken: agent.raw, bcryptRounds: 10 });
    rememberSecretHash(twin.tokenHash);
    assert.notEqual(twin.tokenId, original!.id);
    const [revokedId, liveId] = revoke === 'first inserted' ? [original!.id, twin.tokenId] : [twin.tokenId, original!.id];
    // eslint-disable-next-line no-await-in-loop
    await db.execute(sql`UPDATE mcp_tokens SET revoked_at = now() WHERE id = ${revokedId}`);
    try {
      // Live row returned first: accepted, and the cache now holds that row.
      prefixRowsFirst = liveId;
      cache().clear();
      // eslint-disable-next-line no-await-in-loop
      assert.equal(tokenIdOf(await tokens.resolveMcpPrincipal(agent.raw)), liveId);
      let start = counters();
      // eslint-disable-next-line no-await-in-loop
      assert.equal(tokenIdOf(await tokens.resolveMcpPrincipal(agent.raw)), liveId);
      assert.equal(since(start).compares, 0, 'a hit at the cached row\'s own position');

      // Revoked row returned first, cache warm on the live row: the earlier
      // row is compared, matches, and decides; the request is refused.
      prefixRowsFirst = revokedId;
      start = counters();
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(agent.raw)), REFUSED);
      const warm = since(start);
      assert.equal(warm.prefix, 1, 'the earlier row was compared and the cached row was not reached');
      assert.equal(warm.gateway, 0, 'no fall-through to the employee hash');
      assert.equal(warm.hits, 0);
      assert.equal(warm.size, 0, 'the entry was dropped');

      // The same with the cache cold.
      cache().clear();
      start = counters();
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(agent.raw)), REFUSED);
      const cold = since(start);
      assert.equal(cold.prefix, 1);
      assert.equal(cold.gateway, 0);
      assert.equal(cold.size, 0);
    } finally {
      prefixRowsFirst = null;
    }
  }
});

test('cross path: cached on the gateway path, then a revoked first-class row for the same bearer: refused, no gateway fall-through, entry dropped', async () => {
  const target = legacy[2]!;
  cache().clear();
  assert.equal(tokenIdOf(await tokens.resolveMcpPrincipal(target.raw)), undefined, 'matched on the gateway path');
  let start = counters();
  await tokens.resolveMcpPrincipal(target.raw);
  assert.deepEqual([since(start).compares, since(start).hits, since(start).size], [0, 1, 1], 'a gateway hit');

  const issued = await tokens.issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: target.employeeId, rawToken: target.raw, bcryptRounds: 10 });
  rememberSecretHash(issued.tokenHash);
  // Keep the employee hash the gateway entry was verified against, so only
  // the new first-class row can change the answer.
  await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${target.hash} WHERE id = ${target.employeeId}`);
  await db.execute(sql`DELETE FROM mcp_tokens WHERE token_hash = ${target.hash}`); // the issue recorded it as ended
  await db.execute(sql`UPDATE mcp_tokens SET revoked_at = now() WHERE id = ${issued.tokenId}`);

  start = counters();
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(target.raw)), REFUSED);
  const cost = since(start);
  assert.equal(cost.prefix, 1, 'the first-class row was compared and matched');
  assert.equal(cost.gateway, 0, 'no fall-through to the employee hash');
  assert.equal(cost.hits, 0);
  assert.equal(cost.size, 0, 'the gateway entry was dropped');
  assert.deepEqual(await refusal(tokens.resolveMcpPrincipal(target.raw)), REFUSED, 'refused again with nothing cached');
});

test('cross path: cached on the gateway path, then a live first-class row for the same bearer: the first-class principal, and the entry becomes first-class', async () => {
  const target = legacy[3]!;
  cache().clear();
  assert.equal(tokenIdOf(await tokens.resolveMcpPrincipal(target.raw)), undefined, 'matched on the gateway path');

  const issued = await tokens.issueScopedEmployeeMcpToken({ orgId: ORG_ID, employeeId: target.employeeId, rawToken: target.raw, bcryptRounds: 10 });
  rememberSecretHash(issued.tokenHash);
  await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${target.hash} WHERE id = ${target.employeeId}`);
  await db.execute(sql`DELETE FROM mcp_tokens WHERE token_hash = ${target.hash}`); // the issue recorded it as ended

  let start = counters();
  const principal = await tokens.resolveMcpPrincipal(target.raw);
  const cost = since(start);
  assert.equal(principal.kind, 'agent');
  assert.equal(tokenIdOf(principal), issued.tokenId, 'the first-class row decides');
  assert.ok(tokens.firstClassMcpAuthentication(principal), 'with a first-class record');
  assert.equal(cost.prefix, 1);
  assert.equal(cost.gateway, 0);
  assert.equal(cost.size, 1, 'one entry for this bearer');

  // The entry is now first-class: the next request hits on the first-class path.
  start = counters();
  const again = await tokens.resolveMcpPrincipal(target.raw);
  const hit = since(start);
  assert.deepEqual(again, principal);
  assert.equal(hit.compares, 0);
  assert.equal(hit.hits, 1);
});

test('wrong token with the same 18-character prefix: misses, runs bcrypt and is refused', async () => {
  const agent = await createAgent('Prefix Scout');
  await tokens.resolveMcpPrincipal(agent.raw); // the real bearer is cached
  const tail = agent.raw.slice(18);
  const flipped = tail.split('').map((ch) => (ch === 'a' ? 'b' : 'a')).join('');
  const impostor = agent.raw.slice(0, 18) + flipped;
  assert.ok(impostor !== agent.raw);
  assert.equal(impostor.length, agent.raw.length);
  rememberSecretBearer(impostor);

  const sizeBefore = counters().size;
  const cost = await measureGatewayMiss(impostor);
  assert.equal(cost.prefix, 1, 'the one first-class row with this prefix was compared');
  assert.ok(legacy.every(item => scannedEmployees.includes(item.employeeId)));
  assert.ok(!scannedEmployees.includes(agent.employeeId));
  assert.equal(cost.hits, 0);
  assert.equal(cost.size, sizeBefore, 'nothing was cached for the impostor and the real entry stayed');
  const ping = await app().request('/api/mcp/v1/ping', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', authorization: `Bearer ${impostor}` } });
  assert.equal(ping.status, 401);
  assert.equal(await refusal(tokens.resolveMcpPrincipal(agent.raw)), 'ok', 'the real bearer still works');
});

test('output check: a short piece of a secret written to the console or a stream is caught and masked', () => {
  const canary = randomBytes(24).toString('base64url');
  const piece = canary.slice(3, 13); // a 10-character piece, not a whole value
  const leaksBefore = leaks.length;
  secrets.set(piece, 'self-test piece');
  try {
    console.log(`self-test ${canary}`);
    assert.equal(leaks.length, leaksBefore + 1);
    assert.equal(leaks[leaks.length - 1], 'self-test piece');
    assert.ok(!lastForwarded.includes(piece), 'the piece was masked before it was passed on');
    process.stderr.write(`self-test ${piece}\n`);
    assert.equal(leaks.length, leaksBefore + 2, 'a direct stream write is checked too');
  } finally {
    secrets.delete(piece);
    leaks.splice(leaksBefore);
  }
});

test('logs: no bearer, cache key or stored hash, nor a short piece of one, was printed', () => {
  assert.ok(secrets.size > 0);
  // Checked at write time; anything printed before a value was known is checked here.
  assert.deepEqual([...new Set(leaks)], [], 'a secret appeared in output (labels shown, never values)');
  const output = captured.join('\n');
  const late = [...secrets].filter(([fragment]) => output.includes(fragment)).map(([, label]) => label);
  assert.deepEqual([...new Set(late)], [], 'a secret appeared in output (labels shown, never values)');
});
