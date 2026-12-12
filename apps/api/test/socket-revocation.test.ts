// The API suite has service credentials and a TS loader. Never inherit either.
// Run the real handlers with native type stripping in a clean, guarded process.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

function isolated(args: string[], expected: number, reason?: string) {
  const child = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', '--experimental-strip-types',
    '--import', './revocation-guard.mjs', ...args,
  ], {
    cwd: new URL('./fixtures/', import.meta.url),
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, windir: process.env.windir } : {},
    encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, expected, child.stdout + child.stderr);
  if (reason) assert.ok(child.stderr.includes('Unexpected access: ' + reason), child.stderr);
  return child.stdout;
}

test('removal routes revoke realtime access in isolation', () => {
  for (const [probe, reason] of [
    ["await import('pg')", 'client import'],
    ["(await import('./revocation-fakes.mjs')).db.select()", 'service'],
    ["(await import('./revocation-fakes.mjs')).createNotificationIfAllowed()", 'service'],
    ["await (await import('../../src/socket.ts')).getAuthorizedHuddleRecipientIds()", 'service'],
    ["(await import('node:net')).Socket.prototype.connect({host:'blocked.invalid'})", 'network'],
    ["await fetch()", 'network'],
  ] as const) {
    isolated(['--input-type=module', '-e', `try { ${probe} } catch {}`], 86, reason);
  }
  const output = isolated(['./revocation-routes.mjs'], 0);
  assert.match(output, /Finished route scenarios/, output);
});
