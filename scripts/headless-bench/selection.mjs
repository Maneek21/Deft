import { pathToFileURL } from 'node:url';

export function select(branch,base,subject) {
  const proof = /^measure\/headless-proof-([a-z0-9-]+)-([0-9a-f]{40})-([0-9a-f]{40})$/.exec(branch);
  if (proof) return {owner:proof[1],base:proof[2],subject:proof[3]};
  if (branch.startsWith('measure/headless-proof-')) throw Error('Expected owner, base SHA and subject SHA');
  const piece = /^headless\/([a-z0-9-]+)$/.exec(branch);
  if (!piece && !/^measure\/headless-[0-9]+$/.test(branch)) throw Error('Unknown measurement branch');
  return {base,subject,owner:piece?.[1] ?? 'final'};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { BRANCH,BASE,SUBJECT } = process.env;
  for (const [key,value] of Object.entries(select(BRANCH,BASE,SUBJECT))) console.log(key+'='+value);
}
