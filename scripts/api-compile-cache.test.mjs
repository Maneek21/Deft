import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32';

// A small API next to the real scripts and the real tsx.
async function createFixture(t, { build = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'deft-api-compile-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const api = path.join(root, 'apps', 'api');
  for (const dir of ['scripts', 'apps/api/src/lib', 'apps/api/src/scripts', 'tmp']) await mkdir(path.join(root, dir), { recursive: true });
  for (const name of ['build-api-compile-cache.mjs', 'use-api-compile-cache.mjs']) await cp(path.join(repoRoot, 'scripts', name), path.join(root, 'scripts', name));
  await symlink(path.join(repoRoot, 'apps', 'api', 'node_modules'), path.join(api, 'node_modules'));
  await writeFile(path.join(api, 'package.json'), '{"type":"module"}');
  await writeFile(path.join(api, 'src', 'server.ts'), [
    "import { greet } from './lib/greet.js';",
    "const { fail } = await import('./lib/late.js');",
    "console.log(greet('first'));",
    'fail();',
  ].join('\n'));
  await writeFile(path.join(api, 'src', 'lib', 'greet.ts'), 'export const greet = (name: string): string => `hello ${name}`;\n');
  await writeFile(path.join(api, 'src', 'lib', 'late.ts'), 'type Unused = {\n  one: string;\n  two: string;\n};\n\nexport function fail(): never {\n  throw new Error(\'late failure\');\n}\n');
  await writeFile(path.join(api, 'src', 'lib', 'greet.test.ts'), "import './not-in-the-image.js';\n");
  await writeFile(path.join(api, 'src', 'scripts', 'tool.ts'), "import './not-in-the-image.js';\n");
  const node = (args, cwd) => spawnSync(process.execPath, args, { cwd, env: { ...process.env, TMPDIR: path.join(root, 'tmp'), TSX_DISABLE_CACHE: '' }, encoding: 'utf8' });
  const runBuild = () => node(['scripts/build-api-compile-cache.mjs'], root);
  if (build) {
    const built = runBuild();
    assert.equal(built.status, 0, built.stderr);
    assert.match(built.stdout, /kept 3 compiled files/);
    assert.doesNotMatch(built.stdout, /hello/, 'the build runs no API module');
    assert.deepEqual(await readdir(path.join(root, 'tmp')), [], 'the build leaves nothing behind');
  }
  return {
    root,
    api,
    runBuild,
    start: (...before) => node([...before, '--import', path.join(root, 'scripts', 'use-api-compile-cache.mjs'), '--import', 'tsx', 'src/server.ts'], api),
    // What tsx found compiled (links) and what it compiled itself (files).
    async cache() {
      const dir = path.join(root, 'tmp', `tsx-${process.geteuid()}`);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      return { linked: entries.filter((entry) => entry.isSymbolicLink()).length, compiled: entries.filter((entry) => entry.isFile()).length };
    },
  };
}

function assertStarted(run) {
  assert.match(run.stdout, /hello first/);
  assert.match(run.stderr, /late failure/);
  assert.match(run.stderr, /src\/lib\/late\.ts:7:9/, 'the stack names the source line');
}

test('the API start compiles nothing that the image holds compiled, on every start', { skip }, async (t) => {
  const fixture = await createFixture(t);
  assertStarted(fixture.start());
  assert.deepEqual(await fixture.cache(), { linked: 3, compiled: 0 });
  assertStarted(fixture.start());
  assert.deepEqual(await fixture.cache(), { linked: 3, compiled: 0 });
});

test('an image built a year ago still starts without compiling', { skip }, async (t) => {
  const fixture = await createFixture(t);
  assertStarted(fixture.start('--import', `data:text/javascript,${encodeURIComponent('const now = Date.now; Date.now = () => now() + 365 * 864e5;')}`));
  assert.deepEqual(await fixture.cache(), { linked: 3, compiled: 0 });
});

test('a source changed after the build is compiled again', { skip }, async (t) => {
  const fixture = await createFixture(t);
  await writeFile(path.join(fixture.api, 'src', 'lib', 'greet.ts'), 'export const greet = (name: string): string => `changed hello ${name}`;\n');
  const run = fixture.start();
  assertStarted(run);
  assert.match(run.stdout, /changed hello first/);
  assert.deepEqual(await fixture.cache(), { linked: 3, compiled: 1 });
});

test('the API starts without kept files and with damaged ones', { skip }, async (t) => {
  assertStarted((await createFixture(t, { build: false })).start());

  const damaged = await createFixture(t);
  const kept = path.join(damaged.api, 'dist', 'compile-cache');
  for (const key of await readdir(kept)) await writeFile(path.join(kept, key), '{');
  assertStarted(damaged.start());
});

test('the build fails when an API source cannot be loaded', { skip }, async (t) => {
  const fixture = await createFixture(t, { build: false });
  await writeFile(path.join(fixture.api, 'src', 'lib', 'broken.ts'), "import './missing.js';\n");
  assert.notEqual(fixture.runBuild().status, 0);
});

test('the image is built with the compiled files and starts the API with them', async () => {
  const dockerfile = await readFile(path.join(repoRoot, 'Dockerfile'), 'utf8');
  const runner = dockerfile.slice(dockerfile.indexOf(' AS runner'));
  assert.match(runner, /COPY --from=builder \/app\/scripts [\s\S]*\nRUN node scripts\/build-api-compile-cache\.mjs\n/);
  const entrypoint = await readFile(path.join(repoRoot, 'scripts', 'docker-entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /node --import \/app\/scripts\/use-api-compile-cache\.mjs --import tsx src\/server\.ts\)/);
});
