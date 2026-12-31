import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import {
  isInvitePreviewTokenTarget,
  isPublishedFeedTarget,
  printRequestLogLine,
  redactLogTarget,
  requestLogger,
} from '../src/lib/request-logger.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..', '..');

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 5_000) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`process did not exit within ${timeoutMs}ms`)), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function runEntrypointWithEnv(extraEnv: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), 'deft-perf2-entry-'));
  try {
    const bin = path.join(root, 'bin');
    await Promise.all([
      mkdir(bin, { recursive: true }),
      mkdir(path.join(root, 'scripts'), { recursive: true }),
      mkdir(path.join(root, 'apps', 'api', 'dist', 'server'), { recursive: true }),
      mkdir(path.join(root, 'apps', 'web'), { recursive: true }),
    ]);
    await writeFile(path.join(root, 'scripts', 'inject-public-env.mjs'), '');
    await writeFile(path.join(root, 'apps', 'api', 'dist', 'server', 'server.mjs'), '');
    await writeFile(
      path.join(bin, 'node'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *inject-public-env.mjs*) exit 0 ;;',
        '  dist/server/server.mjs) printf "%s" "${NODE_OPTIONS:-}" > "$OUT.api"; printf "%s" "$*" > "$OUT.api.args"; exit 0 ;;',
        '  *"next start -p 3000"*) printf "%s" "${NODE_OPTIONS:-}" > "$OUT.web"; while :; do sleep 0.1; done ;;',
        '  *) exit 99 ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
    const entrypoint = (await readFile(path.join(repoRoot, 'scripts', 'docker-entrypoint.sh'), 'utf8'))
      .replaceAll('/app/', './')
      .replace('set -eu\n', 'set -eu\nexport PATH="$PWD/bin:$PATH"\n');
    await writeFile(path.join(root, 'docker-entrypoint.sh'), entrypoint, { mode: 0o755 });

    const out = path.join(root, 'env');
    const env: NodeJS.ProcessEnv = { ...process.env, OUT: out, ...extraEnv };
    if (!('NODE_OPTIONS' in extraEnv)) delete env.NODE_OPTIONS;
    if (!('DEFT_API_HEAP_MB' in extraEnv)) delete env.DEFT_API_HEAP_MB;
    if (!('DEFT_WEB_HEAP_MB' in extraEnv)) delete env.DEFT_WEB_HEAP_MB;

    const child = spawn('sh', ['./docker-entrypoint.sh', 'servers'], { cwd: root, env, stdio: 'ignore' });
    const exit = await waitForExit(child, 5_000);
    assert.deepEqual(exit, { code: 0, signal: null });

    const [apiOpts, apiArgs, webOpts] = await Promise.all([
      readFile(`${out}.api`, 'utf8'),
      readFile(`${out}.api.args`, 'utf8'),
      readFile(`${out}.web`, 'utf8').catch(() => ''),
    ]);
    return { apiOpts, apiArgs, webOpts };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('docker-entrypoint sets per-process NODE_OPTIONS defaults and preserves operator flags', async () => {
  const defaults = await runEntrypointWithEnv({});
  assert.equal(defaults.apiOpts, '--max-old-space-size=640');
  assert.equal(defaults.apiArgs, 'dist/server/server.mjs');
  assert.equal(defaults.webOpts, '--max-old-space-size=256');

  const custom = await runEntrypointWithEnv({
    DEFT_API_HEAP_MB: '512',
    DEFT_WEB_HEAP_MB: '384',
    NODE_OPTIONS: '--enable-source-maps',
  });
  assert.equal(custom.apiOpts, '--max-old-space-size=512 --enable-source-maps');
  assert.equal(custom.apiArgs, 'dist/server/server.mjs');
  assert.equal(custom.webOpts, '--max-old-space-size=384 --enable-source-maps');
});

test('package manifests move db runtime tools to dependencies and web build tools to devDependencies', async () => {
  const dbPkg = JSON.parse(await readFile(path.join(repoRoot, 'packages', 'db', 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.ok(dbPkg.dependencies['drizzle-kit'], 'drizzle-kit must be in @deft/db dependencies');
  assert.ok(dbPkg.dependencies.tsx, 'tsx must be in @deft/db dependencies');
  assert.equal(dbPkg.devDependencies['drizzle-kit'], undefined);
  assert.equal(dbPkg.devDependencies.tsx, undefined);

  const webPkg = JSON.parse(await readFile(path.join(repoRoot, 'apps', 'web', 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  for (const pkg of [
    '@tailwindcss/postcss',
    'tailwindcss',
    'postcss',
    '@types/react-resizable',
    '@types/turndown',
  ]) {
    assert.equal(webPkg.dependencies[pkg], undefined, `${pkg} should not be in @deft/web dependencies`);
    assert.ok(webPkg.devDependencies[pkg], `${pkg} must be in @deft/web devDependencies`);
  }
});

test('Dockerfile uses prod-deps, excludes tests and server sourcemaps, and preserves compile-cache contract', async () => {
  const dockerfile = await readFile(path.join(repoRoot, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /FROM \$\{NODE_IMAGE\} AS prod-deps[\s\S]*pnpm --fetch-timeout 300000 install --prod --frozen-lockfile/);
  assert.match(dockerfile, /FROM \$\{NODE_IMAGE\} AS pruned-assets[\s\S]*\/app\/apps\/api\/test[\s\S]*\/app\/apps\/api\/dist\/server\/\*\.map[\s\S]*\/app\/packages\/\*\/test/);

  const runnerIdx = dockerfile.indexOf(' AS runner');
  assert.ok(runnerIdx > 0, 'Dockerfile must define AS runner');
  const runner = dockerfile.slice(runnerIdx);
  assert.match(runner, /COPY --from=prod-deps \/app\/node_modules \.\/node_modules/);
  assert.match(runner, /COPY --from=prod-deps \/app\/apps\/web\/node_modules \.\/apps\/web\/node_modules/);
  assert.match(runner, /COPY --from=prod-deps \/app\/packages\/mcp\/node_modules \.\/packages\/mcp\/node_modules/);
  assert.match(runner, /COPY --from=pruned-assets \/app\/apps\/api \.\/apps\/api/);
  assert.match(runner, /COPY --from=pruned-assets \/app\/packages \.\/packages/);
  assert.match(runner, /ln -sf \.\.\/packages\/db\/node_modules\/tsx \/app\/node_modules\/tsx/);
  assert.match(runner, /ln -sf \.\.\/\.\.\/packages\/db\/node_modules\/\.bin\/tsx \/app\/node_modules\/\.bin\/tsx/);
  assert.match(runner, /RUN node scripts\/build-api-compile-cache\.mjs/);
  // Ensure no earlier stage uses the " AS runner" prefix that would confuse tests slicing on it.
  assert.equal(dockerfile.indexOf(' AS runner'), dockerfile.lastIndexOf(' AS runner'));
  assert.equal((dockerfile.match(/^FROM .* AS runner\b/gm) ?? []).length, 1);
});

test('docker-compose.yml sets shm_size and env-overridable Postgres SSD/SaaS tuning flags', async () => {
  const compose = await readFile(path.join(repoRoot, 'docker-compose.yml'), 'utf8');
  const pgBlock = compose.slice(compose.indexOf('\n  postgres:'));
  assert.match(pgBlock, /\n {4}shm_size: 256m\n/);
  for (const flag of [
    'jit=${DEFT_PG_JIT:-off}',
    'random_page_cost=${DEFT_PG_RANDOM_PAGE_COST:-1.1}',
    'effective_io_concurrency=${DEFT_PG_EFFECTIVE_IO_CONCURRENCY:-200}',
    'shared_buffers=${DEFT_PG_SHARED_BUFFERS:-256MB}',
    'effective_cache_size=${DEFT_PG_EFFECTIVE_CACHE_SIZE:-1GB}',
    'work_mem=${DEFT_PG_WORK_MEM:-8MB}',
    'maintenance_work_mem=${DEFT_PG_MAINTENANCE_WORK_MEM:-128MB}',
    'max_connections=${DEFT_PG_MAX_CONNECTIONS:-40}',
    'min_wal_size=${DEFT_PG_MIN_WAL_SIZE:-256MB}',
    'max_wal_size=${DEFT_PG_MAX_WAL_SIZE:-2GB}',
    'autovacuum_vacuum_scale_factor=${DEFT_PG_AUTOVACUUM_VACUUM_SCALE_FACTOR:-0.05}',
    'autovacuum_analyze_scale_factor=${DEFT_PG_AUTOVACUUM_ANALYZE_SCALE_FACTOR:-0.02}',
  ]) {
    assert.ok(pgBlock.includes(flag), `missing Postgres flag: ${flag}`);
  }
});

test('request-logger replaces hono/logger and preserves exact format, exports, and redaction', async () => {
  const src = await readFile(path.join(repoRoot, 'apps', 'api', 'src', 'lib', 'request-logger.ts'), 'utf8');
  assert.doesNotMatch(src, /from 'hono\/logger'/);
  assert.doesNotMatch(src, /getColorEnabledAsync/);

  assert.equal(isPublishedFeedTarget('/api/ics/feed/secret-token'), true);
  assert.equal(isPublishedFeedTarget('/api/other'), false);
  assert.equal(isInvitePreviewTokenTarget('/api/invites/preview/abc'), true);
  assert.equal(isInvitePreviewTokenTarget('/api/invites/preview'), false);
  assert.equal(redactLogTarget('/api/tasks?q=confidential'), '<redacted>');
  assert.equal(redactLogTarget('/api/ics/feed/secret?a=1'), '/api/ics/feed/<redacted>');

  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    const app = new Hono();
    app.use('*', requestLogger);
    app.get('/api/secret/path', (c) => c.json({ ok: true }, 201));
    app.all('/weird', (c) => c.text('ok', 200));

    assert.equal((await app.request('/api/secret/path?token=xyz')).status, 201);
    assert.equal((await app.request('/weird', { method: 'PROPFIND' })).status, 200);
    printRequestLogLine('--> GET /api/ics/feed/secret \x1b[32m200\x1b[0m 1,234ms');
  } finally {
    console.log = orig;
  }

  assert.equal(lines.length, 5);
  assert.equal(lines[0], '<-- GET <redacted>');
  assert.match(lines[1]!, /^--> GET <redacted> 201 \d+(?:ms|s)$/);
  assert.equal(lines[2], '<-- OTHER <redacted>');
  assert.match(lines[3]!, /^--> OTHER <redacted> 200 \d+(?:ms|s)$/);
  assert.equal(lines[4], '--> GET /api/ics/feed/<redacted> 200 1234ms');
  for (const line of lines) {
    assert.equal(line.includes('\x1b['), false, `unexpected ANSI escape in ${line}`);
  }
});

test('server.ts configures built-in undici global dispatcher and socket.ts disables serveClient', async () => {
  const serverSrc = await readFile(path.join(repoRoot, 'apps', 'api', 'src', 'server.ts'), 'utf8');
  assert.match(serverSrc, /Symbol\.for\('undici\.globalDispatcher\.1'\)/);
  assert.match(serverSrc, /keepAliveTimeout:\s*HTTP_DISPATCHER_KEEP_ALIVE_TIMEOUT_MS/);
  assert.match(serverSrc, /HTTP_DISPATCHER_KEEP_ALIVE_TIMEOUT_MS\s*=\s*30_000/);
  assert.match(serverSrc, /HTTP_DISPATCHER_CONNECTIONS\s*=\s*64/);

  const socketSrc = await readFile(path.join(repoRoot, 'apps', 'api', 'src', 'socket.ts'), 'utf8');
  assert.match(socketSrc, /new SocketIOServer\(server, \{[\s\S]*?serveClient:\s*false,/);

  // Verify the built-in undici Agent replacement actually works with fetch().
  const sym = Symbol.for('undici.globalDispatcher.1');
  const store = globalThis as Record<PropertyKey, unknown>;
  const previous = store[sym];
  let created: { close?: () => Promise<void> } | null = null;
  const httpServer = http.createServer((_req, res) => res.end('ok'));
  try {
    if (!store[sym] && typeof Response === 'function') new Response();
    const current = store[sym] as { constructor: new (opts: { keepAliveTimeout: number; connections: number }) => { close?: () => Promise<void> } };
    assert.equal(current?.constructor?.name, 'Agent');
    created = new current.constructor({ keepAliveTimeout: 30_000, connections: 64 });
    store[sym] = created;

    const optsSym = Object.getOwnPropertySymbols(created).find((s) => String(s) === 'Symbol(options)');
    assert.ok(optsSym);
    const opts = (created as Record<PropertyKey, { keepAliveTimeout?: number; connections?: number }>)[optsSym];
    assert.equal(opts.keepAliveTimeout, 30_000);
    assert.equal(opts.connections, 64);

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');
    const res = await fetch(`http://127.0.0.1:${addr.port}/ping`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
  } finally {
    store[sym] = previous;
    await created?.close?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
