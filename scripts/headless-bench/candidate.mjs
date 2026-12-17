import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {subset} from './pair.mjs';

const {RUNNER_TEMP:dir,OWNER:owner,BASE:base,SUBJECT:subject,ACCEPTED:accepted,GATES:gates,
  GITHUB_SHA:proof,GITHUB_EVENT_NAME:event,GITHUB_REF_NAME:ref}=process.env;
const previous=JSON.parse(readFileSync(join(dir,'accepted.json'),'utf8'));
const git=(...args)=>execFileSync('git',['-C','proof-source',...args],{encoding:'utf8'}).trim();
let current=[];
if (previous.length) {
  if (event!=='push' || ref!=='measure/headless-proof-'+owner+'-'+base+'-'+subject ||
      !accepted || accepted!==gates || git('rev-parse','HEAD')!==proof) throw Error('Missing pinned owner proof');
  // Read only data from the event commit. The runner always comes from the accepted revision.
  const request=JSON.parse(git('show',proof+':scripts/headless-bench/owner-proof.json'));
  const keys=request.remove;
  if (request.owner!==owner || request.subject!==subject || request.base!==base ||
      request.accepted!==accepted || request.gates!==gates || !Array.isArray(keys) ||
      new Set(keys).size!==keys.length || keys.some(key=>!previous.some(e=>e.key===key && e.owner===owner))) {
    throw Error('Invalid owner proof request');
  }
  current=previous.filter(entry=>!keys.includes(entry.key));
  if (current.some(entry=>entry.owner===owner)) throw Error('Incomplete owner request');
}
subset(previous,current);
writeFileSync(join(dir,'candidate.json'),JSON.stringify(current));
