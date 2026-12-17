import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

export function verifyProof({owner,base,subject},resolve,isAncestor) {
  const target = resolve('measure/170-ready-27-29');
  const pinnedBase = resolve('headless-base/'+owner) ?? target;
  if (!target || base !== pinnedBase || subject !== resolve('headless/'+owner) ||
      base === subject || (base !== target && !isAncestor(target,base)) || !isAncestor(base,subject)) {
    throw Error('Proof must match the published owner head and its independent base');
  }
}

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
  const selection = select(BRANCH,BASE,SUBJECT);
  if (BRANCH.startsWith('measure/headless-proof-')) {
    const git = (...args)=>spawnSync('git',['-C','event-source',...args],{encoding:'utf8'});
    verifyProof(selection,ref=>{
      const result = git('rev-parse','--verify','--quiet','refs/remotes/origin/'+ref+'^{commit}');
      if (result.status===1) return undefined;
      if (result.status!==0) throw Error('Cannot resolve published proof revision');
      return result.stdout.trim();
    },(base,head)=>git('merge-base','--is-ancestor',base,head).status===0);
  }
  for (const [key,value] of Object.entries(selection)) console.log(key+'='+value);
}
