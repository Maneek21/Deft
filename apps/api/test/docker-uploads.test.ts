import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { test } from 'node:test';

const rules = readFileSync(new URL('../../../.dockerignore', import.meta.url), 'utf8')
  .split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));

// The root-relative globs in this file match a path or one of its parent directories.
function excluded(path: string): boolean {
  const parts = path.split('/');
  const paths = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  let ignored = false;
  for (const rule of rules) {
    const pattern = rule.replace(/^!?\/?/, '').replace(/\/$/, '');
    if (paths.some((part) => posix.matchesGlob(part, pattern))) ignored = !rule.startsWith('!');
  }
  return ignored;
}

test('Docker excludes both local upload roots and keeps API source and fixtures', () => {
  for (const file of ['uploads/image.png', 'apps/api/uploads/file.pdf', 'apps/api/uploads/clips/clip.webm']) {
    assert.ok(excluded(file), file);
  }
  for (const file of ['apps/api/src/lib/uploads-root.ts', 'apps/api/src/routes/upload.ts', 'apps/api/test/fixtures/uploads/image.png']) {
    assert.ok(!excluded(file), file);
  }
});
