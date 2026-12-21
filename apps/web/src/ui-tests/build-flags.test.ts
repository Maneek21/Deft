/**
 * Every NEXT_PUBLIC_FEATURE_* switch the web app reads is compiled in at build
 * time, so a Docker build ignores one the Dockerfile does not declare.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('..', import.meta.url));
const dockerfile = readFileSync(new URL('../../../../Dockerfile', import.meta.url), 'utf8').split(/\r?\n/);

function flagsRead(): string[] {
  const flags = new Set<string>();
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    for (const [, flag] of readFileSync(src + file, 'utf8').matchAll(/process\.env\.(NEXT_PUBLIC_FEATURE_[A-Z0-9_]+)/g)) flags.add(flag!);
  }
  return [...flags].sort();
}

test('the Dockerfile declares every feature switch the web app reads, off by default', () => {
  const flags = flagsRead();
  assert.ok(flags.includes('NEXT_PUBLIC_FEATURE_WORK_RECORD_HANDOFF'), 'the search finds the switches');
  const missing = flags.filter((flag) => !dockerfile.includes('ARG ' + flag + '=false') || !dockerfile.includes('ENV ' + flag + '=$' + flag));
  assert.deepEqual(missing, []);
});
