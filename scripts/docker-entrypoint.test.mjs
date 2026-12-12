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
    `#!/bin/sh\ncase "$*" in\n  *inject-public-env.mjs*) exit 0 ;;\n  *src/server.ts*) exec "$FAKE_API" ;;\n  *'next start -p 3000'*) exec "$FAKE_WEB" ;;\n  *) echo "unexpected node invocation: $*" >&2; exit 99 ;;\nesac\n`,
    { mode: 0o755 },
  );

  const entrypoint = (await readFile(path.join(repoRoot, 'scripts', 'docker-entrypoint.sh'), 'utf8'))
    .replaceAll('/app/', `${toShellPath(root)}/`);
  const entrypointPath = path.join(root, 'docker-entrypoint.sh');
  await writeFile(entrypointPath, entrypoint, { mode: 0o755 });

  return {
    root,
    start() {
      return spawn(shell, [toShellPath(entrypointPath)], {
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          FAKE_API: toShellPath(path.join(root, 'api-fixture.sh')),
          FAKE_WEB: toShellPath(path.join(root, 'web-fixture.sh')),
          TERMINATION_MARKER: toShellPath(path.join(root, 'terminated')),
          API_TERMINATION_MARKER: toShellPath(path.join(root, 'api-terminated')),
          WEB_TERMINATION_MARKER: toShellPath(path.join(root, 'web-terminated')),
        },
        stdio: 'ignore',
      });
    },
  };
}

test('exits with the API failure when the web server remains alive', async (t) => {
  const fixture = await createFixture({
    api: '#!/bin/sh\nexit 7\n',
    web: '#!/bin/sh\ntrap \'exit 0\' TERM\nwhile :; do sleep 0.1; done\n',
  });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));

  const entrypoint = fixture.start();
  t.after(() => entrypoint.kill());
  assert.deepEqual(await waitForExit(entrypoint), { code: 7, signal: null });
});

test('exits with the web failure when the API remains alive', async (t) => {
  const fixture = await createFixture({
    api: '#!/bin/sh\ntrap \'echo terminated > "$TERMINATION_MARKER"; exit 0\' TERM\nwhile :; do sleep 0.1; done\n',
    web: '#!/bin/sh\nexit 9\n',
  });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));

  const entrypoint = fixture.start();
  assert.deepEqual(await waitForExit(entrypoint), { code: 9, signal: null });
  assert.equal(await readFile(path.join(fixture.root, 'terminated'), 'utf8'), 'terminated\n');
});

test('forwards SIGTERM to both children before exiting', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = await createFixture({
    api: '#!/bin/sh\ntrap \'echo terminated > "$API_TERMINATION_MARKER"; exit 0\' TERM\nwhile :; do sleep 0.1; done\n',
    web: '#!/bin/sh\ntrap \'echo terminated > "$WEB_TERMINATION_MARKER"; exit 0\' TERM\nwhile :; do sleep 0.1; done\n',
  });
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));

  const entrypoint = fixture.start();
  setTimeout(() => entrypoint.kill('SIGTERM'), 150);
  assert.deepEqual(await waitForExit(entrypoint), { code: 0, signal: null });
  assert.equal(await readFile(path.join(fixture.root, 'api-terminated'), 'utf8'), 'terminated\n');
  assert.equal(await readFile(path.join(fixture.root, 'web-terminated'), 'utf8'), 'terminated\n');
});

test('the web server keeps idle connections open longer than the proxy in front of it', async () => {
  // Caddy keeps an idle upstream connection for 120 seconds; Node's default is 5.
  const entrypoint = await readFile(path.join(repoRoot, 'scripts', 'docker-entrypoint.sh'), 'utf8');
  const timeout = Number(/next start -p 3000 --keepAliveTimeout (\d+)\)/.exec(entrypoint)?.[1]);
  assert.ok(timeout > 120_000, `web keepAliveTimeout is ${timeout}`);
});

// The container starts as root and hands over to `node`. These stand-ins record
// each step; the Docker job in ci.yml checks the same start in the real image.
async function createRootFixture({ suWorks = true, nodeCanWrite = true, runningAs = 0 } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'deft-entrypoint-root-'));
  const bin = path.join(root, 'bin');
  for (const dir of ['bin', 'uploads', 'apps/api/uploads', 'apps/web']) await mkdir(path.join(root, dir), { recursive: true });
  const stub = (name, body) => writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  await stub('id', 'echo "${FAKE_UID:-$START_UID}"');
  await stub('find', 'echo "find $1" >> "$STEPS"');
  await stub('node', [
    'user=$(id -u)',
    'case "$*" in',
    '  *inject-public-env.mjs*) echo "inject as $user" >> "$STEPS" ;;',
    '  *src/server.ts*) echo "api as $user" >> "$STEPS"; sleep 0.3; exit 7 ;;',
    '  *) echo "web as $user" >> "$STEPS"; trap "exit 0" TERM; while :; do sleep 0.1; done ;;',
    'esac',
  ].join('\n'));
  // su <user> -c <command> [args] runs a check; su <user> <file> [args] runs the script.
  await stub('su', [
    '[ "$1" = node ] || exit 98',
    'shift',
    `${suWorks ? ':' : 'exit 1'}`,
    `if [ "$1" = -c ]; then case "$2" in *test*) ${nodeCanWrite ? ':' : 'echo "$3clips"'} ;; esac; exit 0; fi`,
    'echo "switch to node" >> "$STEPS"',
    'FAKE_UID=1000 exec sh "$@"',
  ].join('\n'));
  const entrypointPath = path.join(root, 'docker-entrypoint.sh');
  const entrypoint = (await readFile(path.join(repoRoot, 'scripts', 'docker-entrypoint.sh'), 'utf8')).replaceAll('/app/', `${toShellPath(root)}/`);
  // Git for Windows puts its own tools ahead of PATH, so set it inside the script.
  await writeFile(entrypointPath, entrypoint.replace('set -eu\n', () => `set -eu\nPATH="${toShellPath(bin)}:$PATH"\nexport PATH\n`), { mode: 0o755 });
  const steps = path.join(root, 'steps');
  return {
    root,
    async run() {
      const child = spawn(shell, [toShellPath(entrypointPath)], {
        env: { ...process.env, STEPS: toShellPath(steps), START_UID: String(runningAs) },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const exit = await waitForExit(child, 15_000);
      const recorded = (await readFile(steps, 'utf8')).trim().split('\n').map((line) => line.replaceAll(toShellPath(root), ''));
      return { exit, steps: recorded, stderr };
    },
  };
}

test('started as root, it prepares uploads and runs both servers as node', async (t) => {
  const fixture = await createRootFixture();
  t.after(async () => rm(fixture.root, { recursive: true, force: true }));
  const { exit, steps } = await fixture.run();
  assert.deepEqual(exit, { code: 7, signal: null });
  assert.deepEqual(steps.slice(0, 4), ['inject as 0', 'find /uploads/', 'find /apps/api/uploads/', 'switch to node']);
  assert.deepEqual(steps.slice(4).sort(), ['api as 1000', 'web as 1000']);
});

for (const [name, options] of [
  ['the container may not change user', { suWorks: false }],
  ['node cannot write to a folder inside uploads', { nodeCanWrite: false }],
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
  assert.deepEqual(steps.sort(), ['api as 1234', 'inject as 1234', 'web as 1234']);
  assert.equal(stderr, '');
});
