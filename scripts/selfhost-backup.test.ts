import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import { checksumLines, parseBackupArgs } from './selfhost-backup.ts';

test('backup accepts stopped-upgrade and site overlay inputs', () => {
  assert.deepEqual(parseBackupArgs([
    '--prod', '--app-stopped', '--compose-file', 'compose.site.yml', '--backup-dir', 'safe-copy',
  ]), {
    prod: true,
    composeFiles: ['compose.site.yml'],
    backupDir: 'safe-copy',
    appStopped: true,
    dryRun: false,
  });
});

test('backup rejects unknown options', () => {
  assert.throws(() => parseBackupArgs(['--database-only']), /Unknown option/);
});

test('checksums name every file of the backup, in folders too, except the list itself', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deft-backup-'));
  try {
    const uploads = randomBytes(300_000);
    mkdirSync(join(dir, 'legacy-container-uploads'));
    writeFileSync(join(dir, 'uploads.tar'), uploads);
    writeFileSync(join(dir, 'legacy-container-uploads', 'a b.txt'), 'older');
    writeFileSync(join(dir, 'empty'), '');
    writeFileSync(join(dir, 'SHA256SUMS'), 'an earlier list');
    const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
    assert.equal(await checksumLines(dir), [
      `${sha('')}  empty\n`, `${sha('older')}  legacy-container-uploads/a b.txt\n`, `${sha(uploads)}  uploads.tar\n`,
    ].join(''));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A stand-in for docker on the PATH: a shell script, so not on Windows.
test('a backup keeps its checksums when Deft does not start again', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'deft-backup-'));
  try {
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\ncase "$*" in *" start deft") exit 7;; *" ps -aq deft") exit 0;; esac\necho data\n', { mode: 0o755 });
    writeFileSync(join(dir, 'SHA256SUMS'), 'the list of the release');
    const ran = spawnSync(process.execPath, [...process.execArgv, resolve(import.meta.dirname, 'selfhost-backup.ts'), '--prod', '--backup-dir', 'copies'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
    });
    assert.equal(ran.status, 1, ran.stderr);
    const copy = join(dir, 'copies', readdirSync(join(dir, 'copies'))[0]!);
    const sums = readFileSync(join(copy, 'SHA256SUMS'), 'utf8');
    assert.match(sums, /^[0-9a-f]{64}  database\.sql\.gz$/m);
    assert.match(sums, /^[0-9a-f]{64}  release-SHA256SUMS$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
