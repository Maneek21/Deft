import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { format } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { logCapacityProfile, logId, logJobName, logNumber, logQueueName, logRouteFailure, logSignal, logStartupHint } from '../src/lib/log-metadata.js';
import { createAgentMessage } from '../src/lib/agent-llm.js';
import { llm } from '../src/lib/llm.js';
import { printRequestLogLine } from '../src/lib/request-logger.js';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { handleDatabaseConnectionErrors, connectionFailure } from '../src/lib/database-connection-errors.js';

test('metadata formatters retain counts, known jobs, queues and generated IDs without coercing text', () => {
  const marker = `PRIVATE-${randomUUID()}`;
  const hostile = { toString() { throw new Error(marker); } };
  for (const value of [marker, hostile, undefined, NaN, Infinity]) {
    for (const formatter of [logNumber, logId, logJobName, logQueueName, logSignal]) {
      assert.ok(!String(formatter(value)).includes(marker));
    }
  }
  assert.equal(logNumber(42), 42);
  const id = randomUUID();
  assert.equal(logId(id), id);
  assert.equal(logId(id.slice(0, 8)), id.slice(0, 8));
  assert.equal(logJobName('agent-reply'), 'agent-reply');
  assert.equal(logQueueName('scheduled-jobs'), 'scheduled-jobs');
  assert.equal(logSignal('SIGTERM'), 'SIGTERM');
  const registry = readFileSync(new URL('../src/workers/index.ts', import.meta.url), 'utf8');
  for (const [, name] of registry.matchAll(/case '([^']+)'/g)) assert.equal(logJobName(name), name, `Register diagnostic name: ${name}`);
});

test('a route failure names the method, the route template and a closed class and code, never the message', () => {
  const marker = `PRIVATE-${randomUUID()}`;
  assert.equal(logRouteFailure('GET', '/api/drive-files/:id/content', Object.assign(new TypeError(`${marker}.pdf could not be read`), { code: 'ENOENT' })),
    'GET /api/drive-files/:id/content TypeError code=ENOENT');
  // A database error's code is found on its cause, by its SQLSTATE shape.
  const wrapped = new Error(`Failed query: select … where name = '${marker}'`, { cause: Object.assign(new Error(marker), { code: '22P02' }) });
  assert.equal(logRouteFailure('PATCH', '/api/drive-files/:id', wrapped), 'PATCH /api/drive-files/:id Error code=22P02');
  // A DOMException is named by its name, not its numeric legacy code.
  assert.equal(logRouteFailure('GET', null, new DOMException(marker, 'TimeoutError')), 'GET (no route) DOMException TimeoutError');
  // Nothing from the request, the error or a file rides in on the method, route, class or code.
  class Hostile extends Error {}
  Object.defineProperty(Hostile, 'name', { value: marker });
  const lines = [
    logRouteFailure(marker, `/api/${marker} x`, Object.assign(new Error(marker), { code: `${marker} notes.txt` })),
    logRouteFailure('GET', '/api/drive-files/:id', Object.assign(new Error(marker), { code: 'ERR_SOMETHING_NEW' })),
    logRouteFailure('GET', '/api/drive-files/:id', new Hostile(marker)),
    logRouteFailure('GET', '/api/drive-files/:id', new DOMException(marker, marker)),
    logRouteFailure('GET', '/api/drive-files/:id', `${marker} a thrown string`),
    logRouteFailure('GET', '/api/drive-files/:id', { toString() { throw new Error(marker); }, get code() { throw new Error(marker); } }),
  ];
  assert.deepEqual(lines, [
    '? (no route) Error code=?',
    'GET /api/drive-files/:id Error code=?',
    'GET /api/drive-files/:id Error',
    'GET /api/drive-files/:id DOMException ?',
    'GET /api/drive-files/:id string',
    'unclassified failure',
  ]);
  assert.ok(!lines.join('\n').includes(marker));
});

test('a route failure logs a SQLSTATE only from its closed list, and reads each value once', () => {
  const marker = `PRIVATE-${randomUUID()}`;
  // A word from a file can have a SQLSTATE's shape: only listed codes are named (Sol tester, 8 Dec).
  assert.equal(logRouteFailure('GET', '/api/drive-files/:id', Object.assign(new Error(marker), { code: 'TAXES' })), 'GET /api/drive-files/:id Error code=?');
  assert.equal(logRouteFailure('GET', '/api/drive-files/:id', Object.assign(new Error(marker), { code: '23505' })), 'GET /api/drive-files/:id Error code=23505');
  assert.equal(logRouteFailure('GET', '/api/drive-files/:id', Object.assign(new Error(marker), { code: '55P03' })), 'GET /api/drive-files/:id Error code=55P03');
  // A getter that answers the check with a listed name and the log with customer text.
  let constructorReads = 0;
  const flipping = new Error(marker);
  Object.defineProperty(flipping, 'constructor', { get() { constructorReads += 1; return { name: constructorReads === 1 ? 'TypeError' : marker }; } });
  let nameReads = 0;
  const flippingDom = new DOMException(marker, 'AbortError');
  Object.defineProperty(flippingDom, 'name', { get() { nameReads += 1; return nameReads === 1 ? 'TimeoutError' : marker; } });
  let codeReads = 0;
  const flippingCode = new Error(marker);
  Object.defineProperty(flippingCode, 'code', { get() { codeReads += 1; return codeReads === 1 ? 'ENOENT' : marker; } });
  const lines = [
    logRouteFailure('GET', '/api/drive-files/:id', flipping),
    logRouteFailure('GET', '/api/drive-files/:id', flippingDom),
    logRouteFailure('GET', '/api/drive-files/:id', flippingCode),
  ];
  assert.deepEqual(lines, [
    'GET /api/drive-files/:id TypeError',
    'GET /api/drive-files/:id DOMException TimeoutError',
    'GET /api/drive-files/:id Error code=ENOENT',
  ]);
  assert.equal(constructorReads, 1);
  assert.equal(nameReads, 1);
  assert.equal(codeReads, 1);
  assert.ok(!lines.join('\n').includes(marker));
});

test('database outage diagnostics omit driver content while releasing failed checkouts', t => {
  const marker = `PRIVATE-${randomUUID()}-database-outage`;
  const error = Object.assign(new Error(marker, { cause: new Error(marker) }), {
    code: marker, detail: marker, query: marker, stack: `Error: ${marker}\n    at ${marker}`,
  });
  const lines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { lines.push(format(...args)); });
  const pool = new EventEmitter();
  let released: Error | undefined;
  const client = Object.assign(new EventEmitter(), { release(failure?: Error) { released = failure; } });
  handleDatabaseConnectionErrors(pool as unknown as pg.Pool);
  pool.emit('error', error);
  pool.emit('connect', client);
  pool.emit('acquire', client);
  client.emit('error', error);
  assert.equal(released, error, 'recovery still destroys the failed checked-out connection');
  assert.equal(connectionFailure(client as unknown as pg.PoolClient), error);
  assert.ok(lines.some(line => line.includes('Idle connection lost')));
  assert.ok(lines.some(line => line.includes('Checked-out connection lost')));
  assert.ok(!lines.join('\n').includes(marker), lines.join('\n'));
});

test('capacity events remain parseable by the certifier and reject text or extra fields', () => {
  const marker = `PRIVATE-${randomUUID()}`;
  const lines = [
    logCapacityProfile('notification_fanout', { requested: 4, allowed: 3, total_ms: 2.5,
      attention_mode: 'queued', error: marker, token: marker, notification_insert_ms: marker }),
    logCapacityProfile('attention_projection', { notifications: 3, projected_items: 3,
      queue_delay_ms: null, projection_ms: 1.5, end_to_end_ms: 4, error: marker }),
    logCapacityProfile(marker as any, { requested: marker }),
  ];
  assert.ok(!lines.join('\n').includes(marker));
  // Use the actual certification parser, without executing its live workload.
  const source = readFileSync(new URL('../../../scripts/certify-60-person.mjs', import.meta.url), 'utf8');
  const parser = source.slice(source.indexOf('function parseCapacityProfiles('), source.indexOf('\nfunction addGateFinding('));
  const parse = new Function('latencySummary', `${parser}; return parseCapacityProfiles;`)(
    (values: number[]) => ({ p95_ms: values.length ? Math.max(...values) : null }));
  const result = parse(lines.join('\n'));
  assert.equal(result.samples, 1);
  assert.equal(result.requested_notifications, 4);
  assert.equal(result.attention_projection.jobs, 1);
  assert.equal(result.attention_projection.projected_items, 3);
  assert.equal(result.attention_projection.projection.p95_ms, 1.5);
});

test('real request middleware retains successful and failed status with color enabled and disabled', () => {
  const logger = new URL('../src/lib/request-logger.ts', import.meta.url).href;
  const code = `import {Hono} from 'hono'; import {requestLogger} from ${JSON.stringify(logger)};
    const app=new Hono(); app.use('*',requestLogger); app.get('/ok',c=>c.text('ok'));
    app.get('/fail',c=>c.text('failed',500)); await app.request('/ok'); await app.request('/fail');`;
  for (const color of [true, false]) {
    const env = { ...process.env };
    if (color) delete env.NO_COLOR; else env.NO_COLOR = '1';
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /--> GET <redacted> 200 /);
    assert.match(child.stdout, /--> GET <redacted> 500 /);
    assert.ok(!child.stdout.includes('\x1b'));
  }
});

test('request formatter retains long durations and rejects unrecognized status text', t => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => { lines.push(line); });
  printRequestLogLine('--> GET /private \x1b[31m500\x1b[0m 1,234s');
  printRequestLogLine('--> GET /private PRIVATE-STATUS PRIVATE-TIME');
  assert.equal(lines[0], '--> GET <redacted> 500 1234s');
  assert.equal(lines[1], '--> GET <redacted>');
});

test('provider debug environment cannot log prompts, keys or provider errors through either Anthropic adapter', async t => {
  const previous = process.env.ANTHROPIC_LOG;
  process.env.ANTHROPIC_LOG = 'debug';
  const marker = `PRIVATE-${randomUUID()}`;
  const lines: string[] = [];
  for (const method of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { lines.push(format(...args)); });
  }
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(marker, { status: 400, headers: { 'Content-Type': 'text/plain' } });
  });
  try {
    await assert.rejects(createAgentMessage({ resolved: { provider: 'anthropic', model: 'test', apiKey: marker },
      system: marker, messages: [{ role: 'user', content: marker }], tools: [], maxTokens: 8 }));
    await assert.rejects(llm({ task: 'classify', system: marker, messages: [{ role: 'user', content: marker }],
      orgConfig: { ai_models: { classify: { provider: 'anthropic', model: 'test' } }, api_keys: { anthropic: marker } } }));
    assert.equal(requests, 2, 'both real SDK adapters must reach the fake transport');
    assert.ok(!lines.join('\n').includes(marker));
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_LOG; else process.env.ANTHROPIC_LOG = previous;
  }
});

test('fatal exceptions and rejections exit without Node printing customer-bearing errors', () => {
  const module = new URL('../src/lib/content-free-process-errors.ts', import.meta.url).href;
  const marker = `PRIVATE-${randomUUID()}`;
  for (const mode of ['throw', 'reject']) {
    const code = `await import(${JSON.stringify(module)}); const error=Object.assign(new Error(${JSON.stringify(marker)}),
      {query:${JSON.stringify(marker)},cause:new Error(${JSON.stringify(marker)})});
      ${mode === 'throw' ? 'throw error;' : 'Promise.reject(error);'}`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /\[process\] Un(?:caught exception|handled rejection); exiting/);
    assert.ok(!(child.stdout + child.stderr).includes(marker));
  }
});

test('startup hints retain closed remediation and never echo supplied values or unknown codes', () => {
  const marker = `PRIVATE-${randomUUID()}`;
  for (const prefix of ['DEFT_HOSTED must be exactly', 'DEFT_PAUSED_START must be exactly', 'DEFT_PAUSED_REASON must be one of',
    'JWT_SECRET must be', 'JWT_REFRESH_SECRET must be', 'ENCRYPTION_KEY must be',
    'DEFT_SETUP_TOKEN_SHA256 must be', 'DEFT_SETUP_TOKEN_EXPIRES_AT must be',
    'DEFT_DATABASE_POOL_MAX_LIFETIME_SECONDS must be', 'DEFT_DATABASE_POOL_IDLE_TIMEOUT_SECONDS must be',
    'Hosted mode needs a usable seat statement setup:']) {
    const hint = logStartupHint(new Error(`${prefix} ${marker}`));
    assert.notEqual(hint, 'Unclassified fatal error');
    assert.ok(!hint.includes(marker));
  }
  assert.equal(logStartupHint(Object.assign(new Error(marker), { code: marker })), 'Unclassified fatal error');
  assert.equal(logStartupHint({ get code() { throw new Error(marker); } }), 'Unclassified fatal error');
  assert.match(logStartupHint(Object.assign(new Error(marker), { code: 'EADDRINUSE' })), /EADDRINUSE/);
  for (const code of ['APP_RUN_LEGACY_ROLLOUT_INVALID', 'APP_RUN_ORIGIN_ROLLOUT_INVALID', 'APP_AUTOMATION_ROLLOUT_INVALID']) {
    const hint = logStartupHint(Object.assign(new Error(marker), { code }));
    assert.notEqual(hint, 'Unclassified fatal error');
    assert.ok(!hint.includes(marker));
  }
});

test('server import order preserves startup setting diagnostics without their supplied values', () => {
  const bootstrap = new URL('../src/lib/content-free-process-errors.ts', import.meta.url).href;
  const envModule = new URL('../src/lib/env.ts', import.meta.url).href;
  const pausedModule = new URL('../src/lib/paused-start.ts', import.meta.url).href;
  const marker = `PRIVATE-${randomUUID()}`;
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ DEFT_HOSTED: marker }, /Invalid DEFT_HOSTED/],
    [{ DEFT_PAUSED_START: marker }, /Invalid DEFT_PAUSED_START/],
    [{ DEFT_PAUSED_START: 'true', DEFT_PAUSED_REASON: marker }, /Invalid DEFT_PAUSED_REASON/],
    [{ DEFT_PAUSED_REASON: marker }, /Invalid DEFT_PAUSED_REASON/],
    [{ NODE_ENV: 'production', JWT_SECRET: `${marker} ` }, /Invalid JWT_SECRET/],
    [{ NODE_ENV: 'production', JWT_SECRET: 's'.repeat(48), JWT_REFRESH_SECRET: 's'.repeat(48) }, /must be different/],
    [{ NODE_ENV: 'production', ENCRYPTION_KEY: 'short' }, /Invalid ENCRYPTION_KEY/],
    [{ DEFT_CELL_ID: marker }, /Hosted-only settings require DEFT_HOSTED=true/],
    [{ DEFT_APP_RUN_LEGACY_MCP_CUTOVER_ENABLED: 'true' }, /Legacy MCP cutover needs Run execution enabled/],
    [{ DEFT_APP_RUN_APP_ORIGIN_ENABLED: 'true' }, /App-origin Run intake needs Run execution and Apps enabled/],
    [{ DEFT_APP_AUTOMATIONS_ENABLED: 'true' }, /App automations need Apps, Run execution and app-origin intake enabled/],
  ];
  for (const [settings, expected] of cases) {
    const env = { ...process.env };
    for (const key of ['DEFT_SETUP_TOKEN_SHA256', 'DEFT_SETUP_TOKEN_EXPIRES_AT', 'DEFT_CELL_ID', 'DEFT_PAUSED_REASON',
      'DEFT_SEAT_PUBLIC_KEYS', 'DEFT_SEAT_STATEMENT_URL', 'DEFT_SEAT_FETCH_TOKEN']) delete env[key];
    Object.assign(env, { NODE_ENV: 'test', DEFT_HOSTED: 'false', DEFT_PAUSED_START: 'false',
      JWT_SECRET: 'a'.repeat(48), JWT_REFRESH_SECRET: 'b'.repeat(48), ENCRYPTION_KEY: 'c'.repeat(48),
      DEFT_APPS_ENABLED: 'false', DEFT_APP_RUNS_ENABLED: 'false', DEFT_APP_RUN_LEGACY_MCP_CUTOVER_ENABLED: 'false',
      DEFT_APP_RUN_APP_ORIGIN_ENABLED: 'false', DEFT_APP_AUTOMATIONS_ENABLED: 'false' }, settings);
    const code = `await import(${JSON.stringify(bootstrap)}); await import(${JSON.stringify(envModule)});
      const paused = await import(${JSON.stringify(pausedModule)}); paused.assertPausedStartSettingValid();`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, expected);
    assert.ok(!(child.stdout + child.stderr).includes(marker));
  }
});

test('listen failures retain a safe system code without logging paths or error messages', () => {
  const bootstrap = new URL('../src/lib/content-free-process-errors.ts', import.meta.url).href;
  const code = `await import(${JSON.stringify(bootstrap)}); const net=await import('node:net');
    const first=net.createServer(); await new Promise(resolve=>first.listen(0,'127.0.0.1',resolve));
    net.createServer().listen(first.address().port,'127.0.0.1');`;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /EADDRINUSE: API listen port is already in use/);
});

test('Socket.IO debug opt-in cannot print emitted customer event payloads in the server bootstrap', () => {
  const bootstrap = new URL('../src/lib/content-free-process-errors.ts', import.meta.url).href;
  const marker = `PRIVATE-${randomUUID()}`;
  for (const fromEnvironment of [true, false]) {
    const env = { ...process.env };
    if (fromEnvironment) env.DEBUG = 'socket.io*,engine*'; else delete env.DEBUG;
    const code = `await import(${JSON.stringify(bootstrap)});
      const dotenv=(await import('dotenv')).default;
      dotenv.populate(process.env, {DEBUG:'socket.io*,engine*'});
      const {Server}=await import('socket.io');
      const io=new Server(); io.emit('message:new', ${JSON.stringify(marker)});`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.ok(!(child.stdout + child.stderr).includes(marker));
  }
});
