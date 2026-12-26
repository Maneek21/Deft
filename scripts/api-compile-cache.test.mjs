import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
    // Shows the error and ends by itself: an uncaught one can end the process
    // before tsx has written its files.
    'try { fail(); } catch (error) { console.error(error); }',
  ].join('\n'));
  await writeFile(path.join(api, 'src', 'lib', 'greet.ts'), 'export const greet = (name: string): string => `hello ${name}`;\n');
  await writeFile(path.join(api, 'src', 'lib', 'late.ts'), 'type Unused = {\n  one: string;\n  two: string;\n};\n\nexport function fail(): never {\n  throw new Error(\'late failure\');\n}\n');
  await writeFile(path.join(api, 'src', 'lib', 'greet.test.ts'), "import './not-in-the-image.js';\n");
  await writeFile(path.join(api, 'src', 'scripts', 'tool.ts'), "import './not-in-the-image.js';\n");
  const environment = (env) => ({ ...process.env, TMPDIR: path.join(root, 'tmp'), TSX_DISABLE_CACHE: '', ...env });
  const node = (args, cwd, env) => spawnSync(process.execPath, args, { cwd, env: environment(env), encoding: 'utf8' });
  const runBuild = (env) => node(['scripts/build-api-compile-cache.mjs'], root, env);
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
    runBuildWithOpenFiles: (limit) => spawnSync('sh', ['-c', `ulimit -n ${limit} && exec "$TEST_NODE" scripts/build-api-compile-cache.mjs`], { cwd: root, env: environment({ TEST_NODE: process.execPath }), encoding: 'utf8' }),
    start: (before = [], env = {}) => node([...before, '--import', path.join(root, 'scripts', 'use-api-compile-cache.mjs'), '--import', 'tsx', 'src/server.ts'], api, env),
    // What tsx found compiled (links) and what it compiled itself (files).
    async cache() {
      const dir = path.join(root, 'tmp', `tsx-${process.geteuid()}`);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      return { linked: entries.filter((entry) => entry.isSymbolicLink()).length, compiled: entries.filter((entry) => entry.isFile()).length };
    },
  };
}

function assertStarted(run) {
  assert.equal(run.status, 0, run.stderr);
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
  assertStarted(fixture.start(['--import', `data:text/javascript,${encodeURIComponent('const now = Date.now; Date.now = () => now() + 365 * 864e5;')}`]));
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

test('the build keeps every file when few files may be open at once', { skip }, async (t) => {
  const fixture = await createFixture(t, { build: false });
  const names = Array.from({ length: 600 }, (_, index) => `many-${index}`);
  await Promise.all(names.map((name) => writeFile(path.join(fixture.api, 'src', 'lib', `${name}.ts`), `export const name: string = '${name}';\n`)));
  const built = fixture.runBuildWithOpenFiles(256);
  assert.equal(built.status, 0, built.stderr);
  assert.match(built.stdout, /kept 603 compiled files/);
});

test('the build fails when one source has no file, even with enough files', { skip }, async (t) => {
  const fixture = await createFixture(t, { build: false });
  // tsx loses the file of greet.ts, while a file from outside src makes up for it in the count.
  await writeFile(path.join(fixture.root, 'outside.ts'), 'export const outside: number = 1;\n');
  await writeFile(path.join(fixture.api, 'src', 'lib', 'inside.ts'), "export { outside } from '../../../../outside.js';\n");
  const modules = path.join(fixture.api, 'node_modules');
  await rm(modules);
  await mkdir(path.join(modules, 'tsx'), { recursive: true });
  await writeFile(path.join(modules, 'tsx', 'package.json'), '{"type":"module","exports":"./index.js"}');
  await writeFile(path.join(modules, 'tsx', 'index.js'), `
    import { readFileSync, readdirSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    process.on('exit', () => {
      const cache = tmpdir() + '/tsx-' + process.geteuid() + '/';
      for (const name of readdirSync(cache)) if (readFileSync(cache + name, 'utf8').includes('greet.ts')) rmSync(cache + name);
    });
    await import(${JSON.stringify(import.meta.resolve('tsx', pathToFileURL(path.join(repoRoot, 'package.json'))))});
  `);
  const built = fixture.runBuild();
  assert.notEqual(built.status, 0, built.stdout);
  assert.match(built.stderr, /tsx kept no file for .*greet\.ts/);
});

for (const [name, value] of [
  ['TSX_DISABLE_CACHE', () => '1'],
  ['NODE_V8_COVERAGE', (root) => path.join(root, 'coverage')],
  ['NODE_OPTIONS', () => '--inspect-port=0 --no-warnings --import=data:text/javascript,console.log(%22inherited%22)'],
]) {
  test(`${name} set during the build changes nothing in the image`, { skip }, async (t) => {
    const fixture = await createFixture(t, { build: false });
    const built = fixture.runBuild({ [name]: value(fixture.root) });
    assert.equal(built.status, 0, built.stderr);
    assert.match(built.stdout, /kept 3 compiled files/);
    // NODE_OPTIONS reaches the script itself, but not the process that compiles.
    assert.ok(built.stdout.split('inherited').length <= 2, built.stdout);
    assertStarted(fixture.start([], { NODE_V8_COVERAGE: undefined }));
    assert.deepEqual(await fixture.cache(), { linked: 3, compiled: 0 });
  });
}

test('the start links nothing when tsx keeps no files', { skip }, async (t) => {
  const fixture = await createFixture(t);
  assertStarted(fixture.start([], { TSX_DISABLE_CACHE: '1' }));
  assert.deepEqual(await fixture.cache(), { linked: 0, compiled: 0 });
});

test('CI compares the links of an image started without the built file with the files that image holds', async () => {
  const ci = await readFile(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  const step = ci.slice(ci.indexOf('- name: Verify the API also starts from the sources the image holds compiled')).split('\n      - name: ')[0];
  assert.match(step, /rm -r \/app\/apps\/api\/dist\/server\n/);
  assert.match(step, /kept="\$\(find \/app\/apps\/api\/dist\/compile-cache -type f \| wc -l\)"/);
  assert.match(step, /test "\$kept" -gt 0 && test "\$linked" -eq "\$kept"/);
});

test('the image is built with the compiled files and starts the API with them when there is no built file', async () => {
  const dockerfile = await readFile(path.join(repoRoot, 'Dockerfile'), 'utf8');
  const runner = dockerfile.slice(dockerfile.indexOf(' AS runner'));
  assert.match(runner, /COPY --from=builder \/app\/scripts [\s\S]*\nRUN node scripts\/build-api-compile-cache\.mjs\n/);
  const entrypoint = await readFile(path.join(repoRoot, 'scripts', 'docker-entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /node --import \/app\/scripts\/use-api-compile-cache\.mjs --import tsx src\/server\.ts\)/);
});
