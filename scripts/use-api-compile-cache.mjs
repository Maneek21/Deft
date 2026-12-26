// Loaded before tsx when the API starts (docker-entrypoint.sh). Links the files
// that build-api-compile-cache.mjs kept into the folder where tsx looks for
// earlier results, so the API does not compile them again.
//
// tsx reads <tmp>/tsx-<user>/<period>-<key>. A period is 1e8 ms and old ones
// expire, so the links get their names here and not when the image is built.
// Anything missing is compiled as usual: this never stops the API.
// With TSX_DISABLE_CACHE set, tsx reads no earlier results: there is nothing to do.
import { mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function linkKeptFiles() {
  const kept = fileURLToPath(new URL('../apps/api/dist/compile-cache', import.meta.url));
  const keys = readdirSync(kept);
  const target = path.join(tmpdir(), `tsx-${process.geteuid()}`);
  mkdirSync(target, { recursive: true });
  const period = Math.floor(Date.now() / 1e8);
  for (const key of keys) {
    try {
      symlinkSync(path.join(kept, key), path.join(target, `${period}-${key}`));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

try {
  if (!process.env.TSX_DISABLE_CACHE) linkKeptFiles();
} catch {
  // No kept files, or no place for the links: tsx compiles the sources itself.
}
