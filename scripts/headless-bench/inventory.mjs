import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { subset } from './pair.mjs';

export function inventory(samples) {
  const required = new Set(['quick','small','large'].flatMap(mode =>
    ['member/'+mode+'/0apps','guest/'+mode+'/10apps','admin/'+mode+'/50apps']));
  const rows = [];
  for (const sample of samples) {
    if (!required.delete(sample.fixture) || !sample.run || !sample.owner || !/^[1-9]\d*$/.test(sample.attempt ?? '') || !/^[a-f0-9]{64}$/.test(sample.schema) ||
        ['base','head','gates'].some(side => !/^[a-f0-9]{40}$/.test(sample[side])) ||
        ['base','head','run','attempt','gates','owner'].some(key => sample[key] !== samples[0][key])) throw Error('Inconsistent matrix');
    if (!sample.candidates.every(row => row.key.startsWith(sample.fixture+'/'))) throw Error('Wrong fixture');
    rows.push(...sample.candidates);
  }
  if (required.size) throw Error('Missing matrix measurements ' + [...required].join(', '));
  subset(rows, rows);
  return rows.sort((a,b) => a.key.localeCompare(b.key));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const samples = process.argv.slice(2).map(file => JSON.parse(readFileSync(file,'utf8')));
  const candidates = inventory(samples);
  writeFileSync('inventory-proposal.json', JSON.stringify({ base:samples[0].base, head:samples[0].head,
    run:samples[0].run, attempt:samples[0].attempt, gates:samples[0].gates, owner:samples[0].owner, candidates },null,2));
}
