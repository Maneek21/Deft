import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { subset } from './pair.mjs';

export function smoke(samples,context) {
  inventory(samples,context,['quick']);
}

export function inventory(samples,context=samples[0],modes=['quick','small','large']) {
  const required = new Set(modes.flatMap(mode =>
    ['member/'+mode+'/0apps','guest/'+mode+'/10apps','admin/'+mode+'/50apps']));
  const rows = [];
  const requested=samples[0]?.requested??[];
  const pending=new Set(requested.filter(key=>[...required].some(f=>key.startsWith(f+'/'))));
  for (const sample of samples) {
    if (['run','attempt','base','head','gates','owner'].some(key=>sample[key]!==context[key])) throw Error('Wrong run');
    if (sample.proof!==context.proof || JSON.stringify(sample.requested??[])!==JSON.stringify(requested)) throw Error('Wrong proof');
    if (requested.length && (!sample.green || !/^[a-f0-9]{40}$/.test(sample.proof))) throw Error('Incomplete removal proof');
    for (const row of sample.removed??[]) {
      if (!pending.delete(row.key) || !row.key.startsWith(sample.fixture+'/') || row.owner!==sample.owner ||
          row.sha!==sample.head || !Number.isFinite(row.head) || !Number.isFinite(row.limit) || row.head>row.limit) {
        throw Error('Invalid removal proof');
      }
    }
    if (sample.complete!==true || !Array.isArray(sample.candidates)) throw Error('Incomplete measurement');
    if (!required.delete(sample.fixture) || !sample.run || !sample.owner || !/^[1-9]\d*$/.test(sample.attempt ?? '') || !/^[a-f0-9]{64}$/.test(sample.schema) ||
        ['base','head','gates'].some(side => !/^[a-f0-9]{40}$/.test(sample[side])) ||
        ['base','head','run','attempt','gates','owner'].some(key => sample[key] !== samples[0][key])) throw Error('Inconsistent matrix');
    if (!sample.candidates.every(row => row.key.startsWith(sample.fixture+'/'))) throw Error('Wrong fixture');
    rows.push(...sample.candidates);
  }
  if (pending.size) throw Error('Missing removal proof');
  if (required.size) throw Error('Missing matrix measurements ' + [...required].join(', '));
  subset(rows, rows);
  return rows.sort((a,b) => a.key.localeCompare(b.key));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const check = process.argv[2] === '--smoke';
  const samples = process.argv.slice(check?3:2).map(file => JSON.parse(readFileSync(file,'utf8')));
  const {GITHUB_RUN_ID:run,GITHUB_RUN_ATTEMPT:attempt,BASE:base,SUBJECT:head,GATES:gates,OWNER:owner}=process.env;
  const proof=process.env.GITHUB_SHA;
  if (check) {
    smoke(samples,{run,attempt,base,head,gates,owner,proof});
    process.exit(0);
  }
  const candidates = inventory(samples,{run,attempt,base,head,gates,owner,proof});
  writeFileSync('inventory-proposal.json', JSON.stringify({ base:samples[0].base, head:samples[0].head,
    run:samples[0].run, attempt:samples[0].attempt, gates:samples[0].gates, owner:samples[0].owner,proof,removed:samples.flatMap(s=>s.removed), candidates },null,2));
}
