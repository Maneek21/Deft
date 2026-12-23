/**
 * The process that makes one person's download (lib/member-exports.ts starts
 * it, one at a time): the exporter's view of that one member, without the
 * files, packed as a zip. A process of its own, so its memory and its work
 * stay apart from the server's, and stopping it is one signal. Like the rest
 * of this folder it never loads the app's database client.
 *
 * It writes `<id>.tmp/` and `<id>.zip.partial` in `folder` and names the zip
 * `<id>.zip` only once it is whole. The server removes what is left over.
 */
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDiskFullError, measureStorage } from '../workspace-limits.js';
import { exportWorkspace } from './export.js';
import { packZip } from './zip.js';

export type DownloadLimits = Readonly<{
  /** The most content, before packing. A plain zip holds less than 4 GB. */
  maxBytes: number;
  /** Room the disk must have to start, and room that always stays free. */
  startBytes: number;
  keepFreeBytes: number;
  maxMs: number;
}>;
export type DownloadRequest = Readonly<{
  folder: string; id: string; orgId: string; userId: string; topName: string; uploads: string; deftVersion: string | null; limits: DownloadLimits;
}>;
export type DownloadAnswer = { ok: true; size: number } | { ok: false; failure: 'too_large' | 'no_space' | 'error' };

class Stopped extends Error {
  constructor(readonly failure: 'too_large' | 'no_space') { super(failure); }
}

/** What can still be written: free space, and on a hosted workspace what is left of its storage. */
async function roomIn(folder: string): Promise<number> {
  const measured = await measureStorage(folder);
  if (!measured) throw new Error('The disk could not be measured');
  return measured.hosted ? measured.remainingBytes : measured.freeBytes;
}

export async function makeDownload(request: DownloadRequest, databaseUrl: string): Promise<DownloadAnswer> {
  const { folder, id, limits } = request;
  const content = join(folder, `${id}.tmp`);
  const partial = join(folder, `${id}.zip.partial`);
  let stopped: Stopped | null = null;
  const check = () => { if (stopped) throw stopped; };
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    if (await roomIn(folder) < limits.startBytes) return { ok: false, failure: 'no_space' };
    timer = setInterval(() => {
      roomIn(folder).then((room) => { if (room < limits.keepFreeBytes) stopped ??= new Stopped('no_space'); }, () => undefined);
    }, 500);
    let written = 0;
    const { manifest } = await exportWorkspace({
      databaseUrl, workspace: request.orgId, scope: { kind: 'member', member: request.userId }, uploadsDir: request.uploads, outDir: content,
      deftVersion: request.deftVersion,
      filesLeftOutReason: 'Files are not part of this download. Each one you can see is listed in data/files.jsonl; download it in Deft.',
      onBytes: (bytes) => {
        written += bytes;
        if (written > limits.maxBytes) stopped ??= new Stopped('too_large');
        check();
      },
    });
    const size = await packZip(content, partial, request.topName, new Date(manifest.as_of), check, () => new Stopped('too_large'));
    await rm(content, { recursive: true, force: true });
    await rename(partial, join(folder, `${id}.zip`));
    return { ok: true, size };
  } catch (error) {
    if (error instanceof Stopped) return { ok: false, failure: error.failure };
    return { ok: false, failure: isDiskFullError(error) ? 'no_space' : 'error' };
  } finally {
    clearInterval(timer);
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  // Nobody but the server reads what is written here.
  process.umask(0o077);
  // The server is gone: nobody waits for this any more.
  process.once('disconnect', () => process.exit(1));
  process.once('message', (request) => {
    void makeDownload(request as DownloadRequest, process.env.DATABASE_URL ?? '').then((answer) => {
      process.send!(answer, () => process.exit(0));
    });
  });
}
