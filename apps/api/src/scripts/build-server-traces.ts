// Works out a built file's source map once, at build time, into the two small
// files that lib/built-server-traces.ts reads when an error is written.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import type { BuiltNames } from '../lib/built-server-traces.js';

const DIGITS = new Map([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map((digit, value) => [digit, value]));

/** The numbers of one entry of a source map's `mappings`. */
function numbersOf(entry: string): number[] {
  const numbers: number[] = [];
  let value = 0;
  let shift = 0;
  for (const digit of entry) {
    const bits = DIGITS.get(digit)!;
    value |= (bits & 31) << shift;
    shift += 5;
    if (bits & 32) continue;
    numbers.push(value & 1 ? -(value >> 1) : value >> 1);
    value = 0;
    shift = 0;
  }
  return numbers;
}

export async function writeTraceFiles(builtFile: string, repoRoot: string): Promise<void> {
  const built = (await readFile(builtFile, 'utf8')).split('\n');
  const map = JSON.parse(await readFile(`${builtFile}.map`, 'utf8')) as { sources: string[]; names: string[]; mappings: string };
  const names = new Map<string, string>();
  const kept = new Set<string>();
  const before: number[] = [];
  const records: number[] = [];
  let source = 0;
  let line = 0;
  let column = 0;
  let name = 0;
  map.mappings.split(';').forEach((entries, builtLine) => {
    before.push(records.length / 4);
    let builtColumn = 0;
    let last = '';
    for (const entry of entries ? entries.split(',') : []) {
      const [columns, ...rest] = numbersOf(entry);
      builtColumn += columns!;
      if (rest.length < 3) continue;
      source += rest[0]!;
      line += rest[1]!;
      column += rest[2]!;
      const word = /^[\w$]+/.exec(built[builtLine]!.slice(builtColumn, builtColumn + 200))?.[0];
      if (rest.length > 3) {
        name += rest[3]!;
        if (word && word !== map.names[name]) {
          // Two names that became the same one say nothing for certain either.
          if ((names.get(word) ?? map.names[name]) !== map.names[name]) kept.add(word);
          names.set(word, map.names[name]!);
        }
      } else if (word) kept.add(word);
      // The line is what a trace needs: one record for each stretch of the same source line.
      if (last === `${source}:${line}`) continue;
      last = `${source}:${line}`;
      records.push(builtColumn, source, line, column);
    }
  });
  const lines = before.length;
  before.push(records.length / 4);
  const all = [lines, ...before];
  const bytes = Buffer.alloc((all.length + records.length) * 4);
  all.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  records.forEach((value, index) => bytes.writeUInt32LE(value, (all.length + index) * 4));
  await writeFile(`${builtFile}.lines`, bytes);
  const output: BuiltNames = {
    sources: map.sources.map((path) => relative(repoRoot, resolve(dirname(builtFile), path)).split(sep).join('/')),
    // A changed name that is also somebody's own name says nothing for certain: it stays.
    names: Object.fromEntries([...names].filter(([word]) => !kept.has(word))),
  };
  await writeFile(`${builtFile}.sources.json`, JSON.stringify(output));
}
