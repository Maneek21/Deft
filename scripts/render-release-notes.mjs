import { readFileSync } from 'node:fs';

const version = process.argv[2];
const lines = readFileSync(0, 'utf8').split(/\r?\n/);
const entries = [];
let body;

for (const line of lines) {
  if (/^##(?:\s|$)/.test(line)) {
    body = undefined;
    const heading = line.match(/^##\s+\[([^\]]+)\](?:\s|$)/);
    if (heading && heading[1] === version && /^\d/.test(version)) {
      body = [];
      entries.push(body);
    }
  } else if (/^\[Unreleased\]:/.test(line)) {
    break;
  } else if (body) {
    body.push(line);
  }
}

const notes = entries.length === 1 && entries[0].join('\n').replace(/^\n+|\n+$/g, '');
if (!notes || !notes.trim()) {
  console.error(`CHANGELOG.md must contain exactly one nonempty entry for [${version}].`);
  process.exit(1);
}
process.stdout.write(`${notes}\n`);
