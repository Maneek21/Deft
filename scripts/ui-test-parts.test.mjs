import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PINNED_PARTS, uiTestConcurrency, uiTestParts } from './run-ui-tests.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// Read from the folder itself, not with the pattern the parts are made from.
const onDisk = readdirSync(new URL('../apps/web/src/ui-tests', import.meta.url), { recursive: true })
  .map((file) => `src/ui-tests/${file.replaceAll('\\', '/')}`)
  .filter((file) => /\.test\.tsx?$/.test(file))
  .sort();

test('the parts together are the full list, each file once', () => {
  const parts = uiTestParts();
  assert.equal(parts.length, 4);
  assert.ok(onDisk.length > 100, `found ${onDisk.length} files`);
  for (const part of parts) assert.ok(part.length > 0);
  assert.deepEqual(parts.flat().sort(), onDisk);
});

test('part 4 runs both task screen files together', () => {
  const parts = uiTestParts();
  assert.deepEqual(parts[3], [
    'src/ui-tests/task-changes-mounted.test.ts',
    'src/ui-tests/task-screens-mounted.test.ts',
  ]);
});

test('every pinned file exists on disk and is named once', () => {
  const pinned = PINNED_PARTS.flat();
  assert.deepEqual(pinned.filter((name) => !onDisk.includes(`src/ui-tests/${name}`)), []);
  assert.equal(new Set(pinned).size, pinned.length);
});

test('a part that does not exist is refused', () => {
  for (const part of [[], ['0/4'], ['5/4'], ['1/2'], ['1/3'], ['1']]) {
    const run = spawnSync(process.execPath, ['scripts/run-ui-tests.mjs', ...part], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(run.status, 1, part[0]);
    assert.match(run.stderr, /usage: /);
  }
});

test('uiTestConcurrency bounds default concurrency by CPU count', () => {
  assert.deepEqual([1, 2, 3, 4, 8].map((cpus) => uiTestConcurrency(cpus)), [1, 1, 2, 2, 2]);
});
