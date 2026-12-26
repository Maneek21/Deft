// The built API server (src/scripts/build-server.ts): it holds everything the
// sources need, finds the same files, and names the sources in stack traces.
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Metafile } from 'esbuild';
import { sourceFrames } from '../src/lib/built-server-traces.js';
import { buildServer, DEFAULT_SERVER_OUT_DIR, repoRoot, SERVER_ENTRIES } from '../src/scripts/build-server.js';
import { checkServerSource, keepSourceUrls } from '../src/scripts/build-server-paths.js';

const apiRoot = join(repoRoot, 'apps', 'api');
const serverFile = join(DEFAULT_SERVER_OUT_DIR, 'server.mjs');
let metafile: Metafile;

// Fails when a source breaks one of the rules at the top of build-server.ts.
before(async () => { ({ metafile } = await buildServer()); });
after(() => rm(DEFAULT_SERVER_OUT_DIR, { recursive: true, force: true }));

const HELPER = 'apps/api/src/lib/picture-preview.ts';
const check = (source: string, file = HELPER) => checkServerSource(file, source, repoRoot);

test('a file named from import.meta.url keeps its place, and a missing or TypeScript one stops the build', async () => {
  assert.equal(keepSourceUrls(HELPER, 'const a = new URL(\'./b.mjs\', import.meta.url);'),
    `const a = new URL('./b.mjs', __deftSourceUrl("${HELPER}"));`);
  assert.deepEqual(await check('fork(new URL(\'./picture-preview-child.mjs\', import.meta.url))'), []);
  assert.deepEqual(await check('// new Worker(new URL("./gone.ts", import.meta.url))\nexport const one = import.meta.url;'), []);
  for (const [source, problem] of [
    ['read(new URL(\'./gone.json\', import.meta.url))', /gone\.json does not exist/],
    ['new Worker(new URL(\'./gone.mjs\', import.meta.url))', /gone\.mjs does not exist/],
    ['new Worker(new URL(\'./picture-preview.ts\', import.meta.url))', /is TypeScript/],
    ['fork(join(here, \'other.ts\'))', /names no \.mjs file/],
    ['spawn(process.execPath, [file])', /names no \.mjs file/],
    ['read(import.meta.dirname)', /only import\.meta\.url/],
    ['const load = (name: string) => import(name);', /written out/],
  ] as const) {
    assert.match((await check(source)).join('\n'), problem, source);
  }
});

test('the built files import nothing but Node and packages, each the copy its source would load', () => {
  assert.equal(Object.keys(metafile.outputs).filter((file) => file.endsWith('.mjs')).length, Object.keys(SERVER_ENTRIES).length);
  const inputs = Object.keys(metafile.inputs);
  assert.ok(inputs.includes('apps/api/src/workers/handlers/picture-preview.ts'), 'modules loaded later are inside');
  assert.ok(inputs.includes('packages/db/src/schema.ts'), 'workspace packages are inside');
  assert.ok(!inputs.some((file) => file.includes('node_modules/')), 'packages are outside');
  for (const { imports } of Object.values(metafile.outputs)) {
    for (const { path } of imports) assert.ok(!path.startsWith('.') || path.includes('/node_modules/') || path === './server-first.mjs', path);
  }
});

test('a frame of the built server names the same file and line as its source map', async () => {
  const builtUrl = pathToFileURL(serverFile).href;
  const toSource = sourceFrames({ builtUrl, linesFile: `${serverFile}.lines`, namesFile: `${serverFile}.sources.json`, root: '/app/' });
  const map = new SourceMap(JSON.parse(await readFile(`${serverFile}.map`, 'utf8')));
  const built = (await readFile(serverFile, 'utf8')).split('\n');
  let compared = 0;
  for (let line = 30; line < built.length; line += 97) {
    for (const column of new Set([built[line]!.search(/\S/), built[line]!.length >> 1, built[line]!.length - 1])) {
      const entry = column < 0 ? {} : map.findEntry(line, column);
      if (!('originalSource' in entry)) continue;
      const [frame] = toSource([`run (${builtUrl}:${line + 1}:${column + 1})`]);
      const wanted = `run (/app/${entry.originalSource.replace(/^(\.\.\/)+/, '').replace(/^(src|dist)\//, 'apps/api/$1/')}:${entry.originalLine + 1}:`;
      assert.ok(frame!.startsWith(wanted), `${frame} is not ${wanted}`);
      compared += 1;
    }
  }
  assert.ok(compared > 3_000, `${compared} positions`);
  const others = ['node:internal/x:1:2', 'run (file:///app/node_modules/pg/lib/client.js:3:4)', `run (${builtUrl}:99999999:1)`];
  assert.deepEqual(toSource(others), others);
  const broken = sourceFrames({ builtUrl, linesFile: '/no/file', namesFile: '/no/file', root: '/app/' });
  assert.deepEqual(broken([`run (${builtUrl}:40:1)`]), [`run (${builtUrl}:40:1)`]);
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

test('the built server starts without tsx, names its sources in a stack trace, and stops cleanly', async () => {
  // Writes the first stack in which the API's own code asks for the time after it listens.
  const probe = `const now = Date.now; let on = true;
    Date.now = () => { if (on && globalThis.probe) { const { stack } = new Error('probe');
      if (stack.includes('schema-' + 'applied')) { on = false; console.log('STACK' + JSON.stringify(stack)); } } return now(); };
    process.on('SIGUSR2', () => { globalThis.probe = true; console.log('PROBE'); });`;
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(probe)}`, serverFile], {
    cwd: apiRoot, env: { ...process.env, API_PORT: String(port), PORT: String(port), DEFT_PAUSED_START: 'true', NODE_OPTIONS: '', DEBUG: 'socket.io*,engine*' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const closed = once(child, 'close');
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 60_000; !(await done());) {
      assert.ok(child.exitCode === null && Date.now() < end, output);
      await new Promise((next) => setTimeout(next, 100));
    }
  };
  const health = () => fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok, () => false);
  try {
    await until(health);
    assert.doesNotMatch(output, /socket\.io|engine/, 'server-first.ts ran before the packages loaded');
    child.kill('SIGUSR2');
    await until(() => output.includes('PROBE'));
    await until(async () => { await health(); return /STACK.*\n/.test(output); });
    const stack = JSON.parse(/STACK(.*)\n/.exec(output)![1]!) as string;
    assert.match(stack, /^Error: probe\n/);
    assert.doesNotMatch(stack, /dist\/server/);
    const [, name, file, line] = /at (?:async )?(\w+) \((.*\/apps\/api\/src\/lib\/schema-applied\.ts):(\d+):\d+\)/.exec(stack) ?? assert.fail(stack);
    assert.match((await readFile(file!, 'utf8')).split('\n')[Number(line) - 1]!, /\bnow\(\)/);
    assert.doesNotMatch(name!, /\d$/, 'the name in the source, not the built one');
    child.kill('SIGTERM');
    assert.deepEqual(await closed, [0, null], output);
  } finally {
    child.kill('SIGKILL');
  }
});

test('the built process for a person\'s download starts without tsx and answers', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'deft-built-download-'));
  try {
    const child = fork(join(DEFAULT_SERVER_OUT_DIR, 'member-download-process.mjs'), [], {
      cwd: apiRoot, execArgv: [], env: { DATABASE_URL: process.env.DATABASE_URL }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const closed = once(child, 'close');
    const answered = once(child, 'message');
    child.send({
      folder, id: 'one', orgId: 'no-such-workspace', userId: 'nobody', topName: 'none', uploads: folder, deftVersion: null,
      limits: { maxBytes: 1e6, keepFreeBytes: 0, roomShare: 1, maxMs: 10_000 }, zip: { mostBytes: 1e6, roomBytes: 1e6 },
    });
    assert.deepEqual((await answered)[0], { ok: false, failure: 'error' });
    assert.deepEqual(await closed, [0, null]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
