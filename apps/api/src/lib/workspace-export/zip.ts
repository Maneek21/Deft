import { createReadStream, createWriteStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { join } from 'node:path';
import { Zip, ZipDeflate } from 'fflate';

/** The most files a plain zip (no zip64) can list. */
export const ZIP_MAX_FILES = 65_000;

async function* filesIn(root: string, prefix = ''): AsyncGenerator<string> {
  for (const entry of (await readdir(join(root, prefix), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* filesIn(root, path);
    else if (entry.isFile()) yield path;
    else throw new Error('Not a regular file');
  }
}

/**
 * Packs `folder` into the new file `zipPath` under one top folder, read and
 * written in pieces so memory does not grow with it. Only its owner can read
 * the file. `check` is told the zip's size before every piece: one that throws stops it, and the
 * caller removes what was written. The content must be under 4 GB, and
 * `tooMany` is thrown above ZIP_MAX_FILES files.
 */
export async function packZip(folder: string, zipPath: string, topName: string, mtime: Date, check: (zipBytes: number) => void, tooMany: () => Error): Promise<number> {
  const out = createWriteStream(zipPath, { flags: 'wx', mode: 0o600, flush: true });
  out.on('error', () => undefined);
  let ready: Uint8Array[] = [];
  let bytes = 0;
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    if (chunk.length) ready.push(chunk);
  });
  const drain = async () => {
    const chunks = ready;
    check(bytes + chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    ready = [];
    for (const chunk of chunks) {
      if (out.errored) throw out.errored;
      bytes += chunk.length;
      if (!out.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          const done = () => { out.off('error', failed); resolve(); };
          const failed = (error: Error) => { out.off('drain', done); reject(error); };
          out.once('drain', done);
          out.once('error', failed);
        });
      }
    }
  };
  try {
    let count = 0;
    for await (const path of filesIn(folder)) {
      if ((count += 1) > ZIP_MAX_FILES) throw tooMany();
      const entry = new ZipDeflate(`${topName}/${path}`, { level: 6 });
      entry.mtime = mtime;
      zip.add(entry);
      for await (const chunk of createReadStream(join(folder, ...path.split('/')))) {
        entry.push(chunk as Buffer);
        await drain();
      }
      entry.push(new Uint8Array(0), true);
      await drain();
    }
    zip.end();
    await drain();
    out.end();
    await finished(out);
    return bytes;
  } catch (error) {
    out.destroy();
    await finished(out).catch(() => undefined);
    throw error;
  }
}
