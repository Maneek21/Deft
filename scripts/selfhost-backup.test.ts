import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
