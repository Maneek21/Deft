import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PART_TWO, uiTestParts } from './run-ui-tests.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// Read from the folder itself, not with the pattern the parts are made from.
const onDisk = readdirSync(new URL('../apps/web/src/ui-tests', import.meta.url), { recursive: true })
  .map((file) => `src/ui-tests/${file.replaceAll('\\', '/')}`)
  .filter((file) => /\.test\.tsx?$/.test(file))
  .sort();

test('the parts together are the full list, each file once', () => {
  const parts = uiTestParts();
  assert.ok(onDisk.length > 100, `found ${onDisk.length} files`);
  for (const part of parts) assert.ok(part.length > 0);
  assert.deepEqual(parts.flat().sort(), onDisk);
});

test('every file named for part 2 exists and is named once', () => {
  assert.deepEqual(PART_TWO.filter((name) => !onDisk.includes(`src/ui-tests/${name}`)), []);
  assert.equal(new Set(PART_TWO).size, PART_TWO.length);
});

test('a part that does not exist is refused', () => {
  for (const part of [[], ['0/2'], ['3/2'], ['1/3'], ['1']]) {
    const run = spawnSync(process.execPath, ['scripts/run-ui-tests.mjs', ...part], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(run.status, 1, part[0]);
    assert.match(run.stderr, /usage: /);
  }
});
