import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shell = process.env.SH ?? (process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\sh.exe' : 'sh');

function toShellPath(value) {
  if (process.platform !== 'win32') return value;
  return value.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll('\\', '/');
}

function waitForExit(child, timeoutMs = 1_500) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`entrypoint did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function writeEntrypoint(root) {
  // Use paths relative to the fixture, even when the temp folder contains spaces.
  // Git for Windows puts its own tools ahead of PATH, so set it inside the script.
  const entrypoint = (await readFile(path.join(repoRoot, 'scripts', 'docker-entrypoint.sh'), 'utf8'))
    .replaceAll('/app/', './')
    .replace('set -eu\n', 'set -eu\nexport PATH="$PWD/bin:$PATH"\n');
  await writeFile(path.join(root, 'docker-entrypoint.sh'), entrypoint, { mode: 0o755 });
}

async function createFixture({ api, web }) {
  const root = await mkdtemp(path.join(tmpdir(), 'deft-entrypoint-'));
  const bin = path.join(root, 'bin');
  const appScripts = path.join(root, 'scripts');
  const apiDir = path.join(root, 'apps', 'api');
  const webDir = path.join(root, 'apps', 'web');
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(appScripts, { recursive: true }), mkdir(apiDir, { recursive: true }), mkdir(webDir, { recursive: true })]);

  await writeFile(path.join(appScripts, 'inject-public-env.mjs'), '');
  await writeFile(path.join(root, 'api-fixture.sh'), api, { mode: 0o755 });
  await writeFile(path.join(root, 'web-fixture.sh'), web, { mode: 0o755 });
  await writeFile(
    path.join(bin, 'node'),
    `#!/bin/sh\ncase "$*" in\n  *inject-public-env.mjs*) exit 0 ;;\n  *src/server.ts* | dist/server/server.mjs) printf '%s' "$*" > "$TERMINATION_MARKER.api"; exec "$FAKE_API" ;;\n  *'next start -p 3000'*) exec "$FAKE_WEB" ;;\n  *) echo "unexpected node invocation: $*" >&2; exit 99 ;;\nesac\n`,
    { mode: 0o755 },
  );

  await writeEntrypoint(root);

  return {
    root,
    start() {
      return spawn(shell, ['./docker-entrypoint.sh', 'servers'], {
        cwd: root,
        env: {
          ...process.env,
          FAKE_API: toShellPath(path.join(root, 'api-fixture.sh')),
          FAKE_WEB: toShellPath(path.join(root, 'web-fixture.sh')),
          TERMINATION_MARKER: toShellPath(path.join(root, 'terminated')),
        },
        stdio: 'ignore',
      });
    },
  };
}

// Fails once the other server can be stopped, so that a slow start of the other
// one does not count as a failed stop.
const failingServer = (code) => `#!/bin/sh\nuntil [ -f "$TERMINATION_MARKER.ready" ]; do sleep 0.05; done\nexit ${code}\n`;

test('exits with the API failure when the web server remains alive', async (t) => {
  const fixture = await createFixture({
    api: failingServer(7),
    web: '#!/bin/sh\ntrap \'exit 0\' TERM\n: > "$TERMINATION_MARKER.ready"\nwhile :; do sleep 0.1; done\n',
  });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));

  const entrypoint = fixture.start();
  t.after(() => entrypoint.kill());
  assert.deepEqual(await waitForExit(entrypoint, 5_000), { code: 7, signal: null });
});

test('exits with the web failure when the API remains alive', async (t) => {
  const fixture = await createFixture({
    api: '#!/bin/sh\ntrap \'echo terminated > "$TERMINATION_MARKER"; exit 0\' TERM\n: > "$TERMINATION_MARKER.ready"\nwhile :; do sleep 0.1; done\n',
    web: failingServer(9),
  });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));

  const entrypoint = fixture.start();
  t.after(() => entrypoint.kill());
  assert.deepEqual(await waitForExit(entrypoint, 5_000), { code: 9, signal: null });
  assert.equal(await readFile(path.join(fixture.root, 'terminated'), 'utf8'), 'terminated\n');
});

for (const [name, built, command] of [
  ['starts the API from the built file when the image holds it', true, /^dist\/server\/server\.mjs$/],
  ['starts the API from its sources when there is no built file', false, /^--import \S+use-api-compile-cache\.mjs --import tsx src\/server\.ts$/],
]) {
  test(name, async (t) => {
    const fixture = await createFixture({ api: '#!/bin/sh\nexit 7\n', web: '#!/bin/sh\ntrap \'exit 0\' TERM\nwhile :; do sleep 0.1; done\n' });
    t.after(async () => rm(fixture.root, { recursive: true, force: true }));
    if (built) {
      await mkdir(path.join(fixture.root, 'apps', 'api', 'dist', 'server'), { recursive: true });
      await writeFile(path.join(fixture.root, 'apps', 'api', 'dist', 'server', 'server.mjs'), '');
    }
    const entrypoint = fixture.start();
    t.after(() => entrypoint.kill());
    assert.deepEqual(await waitForExit(entrypoint, 5_000), { code: 7, signal: null });
    assert.match(await readFile(path.join(fixture.root, 'terminated.api'), 'utf8'), command);
  });
}

const idleServer = (name) => `#!/bin/sh\ntrap 'echo ${name} >> "$TERMINATION_MARKER"; exit 0' TERM\necho ready >> "$TERMINATION_MARKER"\nwhile :; do sleep 0.1; done\n`;

// Records who starts each `sleep`, then runs the real one.
async function recordSleeps(root) {
  await writeFile(
    path.join(root, 'bin', 'sleep'),
    '#!/bin/sh\necho "$PPID $1" >> "$TERMINATION_MARKER.sleeps"\nPATH=/usr/bin:/bin exec sleep "$1"\n',
    { mode: 0o755 },
  );
}

// Turns the entrypoint's own sleep into a long one and records its process ID.
async function lengthenSleep(root) {
  await writeFile(
    path.join(root, 'bin', 'sleep'),
    '#!/bin/sh\nPATH=/usr/bin:/bin\nif [ "$1" = 1 ]; then echo "$$" > "$TERMINATION_MARKER.sleep"; exec sleep 30; fi\nexec sleep "$1"\n',
    { mode: 0o755 },
  );
}

async function waitForSleep(root) {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const pid = Number(await readFile(path.join(root, 'terminated.sleep'), 'utf8').catch(() => ''));
    if (pid) return pid;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the entrypoint did not start its sleep');
}

function isRunning(pid) {
  try { return process.kill(pid, 0); } catch { return false; }
}

async function waitForServers(root) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const lines = await readFile(path.join(root, 'terminated'), 'utf8').catch(() => '');
    if (lines.split('ready').length === 3) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the servers did not start');
}

test('while both servers run, it checks them about once a second', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = await createFixture({ api: idleServer('api'), web: idleServer('web') });
  await recordSleeps(fixture.root);
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));

  const entrypoint = fixture.start();
  t.after(() => entrypoint.kill());
  await waitForServers(fixture.root);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const sleeps = (await readFile(path.join(fixture.root, 'terminated.sleeps'), 'utf8')).trim().split('\n');
  const own = sleeps.filter((line) => line.startsWith(`${entrypoint.pid} `));
  assert.ok(own.length >= 1 && own.length <= 4, `started ${own.length} processes in two seconds`);
  entrypoint.kill('SIGTERM');
  assert.deepEqual(await waitForExit(entrypoint), { code: 0, signal: null });
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} during the sleep between two checks stops both servers and the sleep at once`, { skip: process.platform === 'win32' }, async (t) => {
    const fixture = await createFixture({ api: idleServer('api'), web: idleServer('web') });
    await lengthenSleep(fixture.root);
    t.after(async () => rm(fixture.root, { recursive: true, force: true }));

    const entrypoint = fixture.start();
    t.after(() => entrypoint.kill());
    await waitForServers(fixture.root);
    const sleep = await waitForSleep(fixture.root);
    t.after(() => { if (isRunning(sleep)) process.kill(sleep, 'SIGKILL'); });
    entrypoint.kill(signal);
    assert.deepEqual(await waitForExit(entrypoint, 500), { code: 0, signal: null });
    assert.equal(isRunning(sleep), false, 'the sleep ended with the servers');
    const marker = await readFile(path.join(fixture.root, 'terminated'), 'utf8');
    assert.deepEqual(marker.trim().split('\n').sort(), ['api', 'ready', 'ready', 'web']);
  });
}

test('the web server keeps idle connections open longer than the proxy in front of it', async () => {
  // Caddy keeps an idle upstream connection for 120 seconds; Node's default is 5.
  const entrypoint = await readFile(path.join(repoRoot, 'scripts', 'docker-entrypoint.sh'), 'utf8');
  const timeout = Number(/next start -p 3000 --keepAliveTimeout (\d+)\)/.exec(entrypoint)?.[1]);
  assert.ok(timeout > 120_000, `web keepAliveTimeout is ${timeout}`);
});

// The container starts as root and hands over to `node`. These stand-ins record
// each step; the Docker job in ci.yml checks the same start in the real image.
async function createRootFixture({ suWorks = true, nodeCanWrite = true, probeFails = false, runningAs = 0, connectionConfig = false, nodeCanReadConfig = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'deft-entrypoint-root-'));
  const bin = path.join(root, 'bin');
  for (const dir of ['bin', 'uploads', 'apps/api/uploads/older clips', 'apps/web']) await mkdir(path.join(root, dir), { recursive: true });
  const configFile = connectionConfig ? path.join(root, 'connections.json') : null;
  if (configFile) await writeFile(configFile, '{"entries":[]}\n', { mode: 0o600 });
  const stub = (name, body) => writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  await stub('id', 'echo "${FAKE_UID:-$START_UID}"');
  // Stub ownership changes, but let the shell parse the probe and find visit real directories.
  await stub('find', [
    'if [ "$FAKE_UID" != 1000 ]; then echo "find $1" >> "$STEPS"; exit 0; fi',
    probeFails ? 'exit 1' : 'exec /usr/bin/find "$@"',
  ].join('\n'));
  await stub('test', nodeCanWrite ? 'exit 0' : '[ "$2" != "./apps/api/uploads/older clips" ]');
  await stub('node', [
    'user=$(id -u)',
    'case "$*" in',
    '  *inject-public-env.mjs*) echo "inject as $user" >> "$STEPS"; exit 0 ;;',
    '  *src/server.ts*) server=api ;;',
    '  *) server=web ;;',
    'esac',
    'trap \'echo "$server stopped" >> "$STEPS"; exit 0\' TERM',
    'echo "$server as $user" >> "$STEPS"',
    'if [ "$server" = api ] && [ "$STOP_AFTER_START" != 1 ]; then sleep 0.3; exit 7; fi',
    'for i in $(seq 1 80); do sleep 0.1; done; exit 99',
  ].join('\n'));
  // su <user> -c <command> [args] runs a check; su <user> <file> [args] runs the script.
  await stub('su', [
    '[ "$1" = node ] || exit 98',
    'shift',
    `${suWorks ? ':' : 'exit 1'}`,
    '[ "$1" = -c ] || echo "switch to node" >> "$STEPS"',
    nodeCanReadConfig ? ':' : 'if [ "$1" = -c ] && case "$2" in *DEFT_APP_CONNECTION_HTTP_CONFIG*) true ;; *) false ;; esac; then exit 1; fi',
    'FAKE_UID=1000 exec sh "$@"',
  ].join('\n'));
  await writeEntrypoint(root);
  const steps = path.join(root, 'steps');
  return {
    root,
    async run({ stopAfterStart = false } = {}) {
      // Signal the same process that started as root, after both servers have installed traps.
      const args = stopAfterStart ? ['-c', `
        sh ./docker-entrypoint.sh &
        pid=$!
        until [ -f "$STEPS" ] && grep -q '^api as ' "$STEPS" && grep -q '^web as ' "$STEPS"; do
          kill -0 "$pid" || exit 1
          sleep 0.1
        done
        kill -TERM "$pid"
        wait "$pid"
      `] : ['./docker-entrypoint.sh'];
      const env = { ...process.env, STEPS: toShellPath(steps), START_UID: String(runningAs), STOP_AFTER_START: stopAfterStart ? '1' : '0' };
      if (configFile) env.DEFT_APP_CONNECTION_HTTP_CONFIG = toShellPath(configFile);
      else delete env.DEFT_APP_CONNECTION_HTTP_CONFIG;
      const child = spawn(shell, args, {
        cwd: root,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const exit = await waitForExit(child, 15_000);
      const recorded = (await readFile(steps, 'utf8')).trim().split('\n');
      return { exit, steps: recorded, stderr };
    },
  };
}

test('started as root, it prepares uploads and runs both servers as node', async (t) => {
  const fixture = await createRootFixture();
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));
  const { exit, steps } = await fixture.run();
  assert.deepEqual(exit, { code: 7, signal: null });
  assert.deepEqual(steps.slice(0, 4), ['inject as 0', 'find ./uploads/', 'find ./apps/api/uploads/', 'switch to node']);
  assert.deepEqual(steps.slice(4).sort(), ['api as 1000', 'web as 1000', 'web stopped']);
});

test('started as root with a connection file readable by node, it switches to node', async (t) => {
  const fixture = await createRootFixture({ connectionConfig: true, nodeCanReadConfig: true });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));
  const { exit, steps, stderr } = await fixture.run();
  assert.deepEqual(exit, { code: 7, signal: null });
  assert.equal(stderr, '');
  assert.deepEqual(steps.slice(4).sort(), ['api as 1000', 'web as 1000', 'web stopped']);
});

test('started as root with a connection file unreadable by node, it stays root and warns', async (t) => {
  const fixture = await createRootFixture({ connectionConfig: true, nodeCanReadConfig: false });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));
  const { exit, steps, stderr } = await fixture.run();
  assert.deepEqual(exit, { code: 7, signal: null });
  assert.match(stderr, /Deft is running as root/);
  assert.deepEqual(steps.filter((step) => / as /.test(step)).sort(), ['api as 0', 'inject as 0', 'web as 0']);
});

test('forwards SIGTERM to both children after switching to node and exits cleanly', async (t) => {
  const fixture = await createRootFixture();
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));
  const { exit, steps } = await fixture.run({ stopAfterStart: true });
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.deepEqual(steps.slice(4, 6).sort(), ['api as 1000', 'web as 1000']);
  assert.deepEqual(steps.slice(6).sort(), ['api stopped', 'web stopped']);
});

for (const [name, options] of [
  ['the container may not change user', { suWorks: false }],
  ['node cannot write to a folder inside uploads', { nodeCanWrite: false }],
  ['the uploads scan fails without printing a path', { probeFails: true }],
]) {
  test(`started as root, it keeps running as root and says why when ${name}`, async (t) => {
    const fixture = await createRootFixture(options);
    t.after(async () => rm(fixture.root, { recursive: true, force: true }));
    const { exit, steps, stderr } = await fixture.run();
    assert.deepEqual(exit, { code: 7, signal: null });
    assert.deepEqual(steps.filter((step) => / as /.test(step)).sort(), ['api as 0', 'inject as 0', 'web as 0']);
    assert.match(stderr, /Deft is running as root/);
    if (options.suWorks === false) assert.ok(!steps.some((step) => step.startsWith('find')), 'owners stay as they are when the user cannot change');
  });
}

test('started as another user, it changes no owner and no user', async (t) => {
  const fixture = await createRootFixture({ runningAs: 1234 });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));
  const { steps, stderr } = await fixture.run();
  assert.deepEqual(steps.sort(), ['api as 1234', 'inject as 1234', 'web as 1234', 'web stopped']);
  assert.equal(stderr, '');
});

test('a stop does not wait for a web server that keeps its connections open', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = await createFixture({
    api: idleServer('api'),
    web: '#!/bin/sh\ntrap \'\' TERM\necho ready >> "$TERMINATION_MARKER"\nwhile :; do sleep 0.1; done\n',
  });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));
  const entrypoint = fixture.start();
  t.after(() => entrypoint.kill('SIGKILL'));
  const marker = path.join(fixture.root, 'terminated');
  while (((await readFile(marker, 'utf8').catch(() => '')).match(/ready/g) ?? []).length < 2) await new Promise((resolve) => setTimeout(resolve, 50));
  entrypoint.kill('SIGTERM');
  assert.deepEqual(await waitForExit(entrypoint, 6_000), { code: 0, signal: null });
  assert.match(await readFile(marker, 'utf8'), /api/);
});
