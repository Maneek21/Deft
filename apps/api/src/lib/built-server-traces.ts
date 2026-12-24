// Stack traces of the built API server name the file and line of the source,
// as they do when the API runs from its sources.
//
// Node can do this itself (--enable-source-maps), but then it keeps the whole
// map in memory. Here the build has worked the map out
// (scripts/build-server-traces.ts), and an error reads only the entries of its
// own lines from the disk.
//
// server-first.ts imports this first. It does nothing when the API runs from source.
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isBuiltServer } from './built-server.js';

/**
 * `<built file>.lines`, all numbers 32 bits, little-endian. First the number of
 * lines of the built file, then for each line, and once more at the end, the
 * number of records before it; then the records: column in the built line,
 * which source, line and column there (all counted from 0). A record holds up to the next one.
 */
export const RECORD_BYTES = 16;
/** `<built file>.sources.json`: the sources, from the repository root, and the names that the build had to change. */
export type BuiltNames = { sources: string[]; names: Record<string, string> };

export type TraceFiles = { builtUrl: string; linesFile: string; namesFile: string; root: string };

/** Turns one frame ("fn (file:line:column)") into the source's; anything it does not know stays as it is. */
export function sourceFrames(files: TraceFiles): (frames: string[]) => string[] {
  let known: BuiltNames | null = null;
  const place = `${files.builtUrl}:`;

  function sourceOf(fd: number, line: number, column: number): string | null {
    const read = (at: number, bytes: number) => {
      const buffer = Buffer.alloc(bytes);
      return readSync(fd, buffer, 0, bytes, at) === bytes ? buffer : null;
    };
    const lines = read(0, 4)?.readUInt32LE(0) ?? 0;
    if (line < 1 || line > lines) return null;
    const range = read(4 * line, 8);
    if (!range) return null;
    // The last record at or before the place: of this line, or else the one before its first.
    const first = Math.max(0, range.readUInt32LE(0) - 1);
    const count = range.readUInt32LE(4) - first;
    const records = count > 0 ? read(4 * (lines + 2) + first * RECORD_BYTES, count * RECORD_BYTES) : null;
    if (!records) return null;
    let at = 0;
    while (at + 1 < count && records.readUInt32LE((at + 1) * RECORD_BYTES) < column) at += 1;
    const [source, sourceLine, sourceColumn] = [4, 8, 12].map((offset) => records.readUInt32LE(at * RECORD_BYTES + offset));
    const file = known!.sources[source!];
    return file === undefined ? null : `${files.root}${file}:${sourceLine! + 1}:${sourceColumn! + 1}`;
  }

  return (frames) => {
    if (!frames.some((frame) => frame.includes(place))) return frames;
    let fd: number | null = null;
    try {
      known ??= JSON.parse(readFileSync(files.namesFile, 'utf8')) as BuiltNames;
      const { names } = known;
      const open = fd = openSync(files.linesFile, 'r');
      return frames.map((frame) => {
        const start = frame.indexOf(place);
        const position = start < 0 ? null : /^(\d+):(\d+)(\)?)$/.exec(frame.slice(start + place.length));
        const source = position && sourceOf(open, Number(position[1]), Number(position[2]));
        if (!source) return frame;
        const name = frame.slice(0, start).replace(/ ?\($/, '')
          .replace(/[\w$]+/g, (word) => (Object.hasOwn(names, word) ? names[word]! : word));
        return `${name || '<anonymous>'} (${source})`;
      });
    } catch {
      return frames;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  };
}

if (isBuiltServer) {
  const built = new URL('../../dist/server/server.mjs', import.meta.url);
  const file = fileURLToPath(built);
  const toSource = sourceFrames({
    builtUrl: built.href, linesFile: `${file}.lines`, namesFile: `${file}.sources.json`,
    root: fileURLToPath(new URL('../../../../', import.meta.url)),
  });
  // Node's own, which writes the first line and joins the frames.
  const write = Error.prepareStackTrace;
  if (write) Error.prepareStackTrace = (error, frames) => write(error, toSource(frames.map(String)) as unknown as NodeJS.CallSite[]);
}
