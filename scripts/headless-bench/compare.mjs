import { readFileSync, writeFileSync } from 'node:fs';
import { compare } from './pair.mjs';
const [out, prior, owner, expectedBase, expectedHead, role, mode] = process.argv.slice(2);
const read = path => JSON.parse(readFileSync(path,'utf8'));
const base = read(out + '/base/proof.json');
const head = read(out + '/head/proof.json');
const accepted = read(prior);
const entries = read(process.env.RUNNER_TEMP + '/candidate.json');
const requested=accepted.filter(e=>!entries.some(row=>row.key===e.key)).map(e=>e.key);
const report = compare(base,head,accepted,entries,owner);
const fixture = role + '/' + mode + '/' + ({member:0,guest:10,admin:50})[role] + 'apps';
const matched = base.sha === expectedBase && head.sha === expectedHead && base.fixture === fixture && head.fixture === fixture;
if (!matched) report.failures.push('Revision or fixture mismatch');
if (accepted.some(row => !/^(member\/(quick|small|large)\/0|guest\/(quick|small|large)\/10|admin\/(quick|small|large)\/50)apps\//.test(row.key))) {
  report.failures.push('Missing matrix coverage');
}
const provenance = { proof:process.env.GITHUB_SHA,requested,base:base.sha, head:head.sha, owner, fixture, schema:base.schema, run:process.env.GITHUB_RUN_ID,
  attempt:process.env.GITHUB_RUN_ATTEMPT, gates:process.env.GATES };
writeFileSync(out + '/comparison.json', JSON.stringify({ ...provenance, ...report }));
// A measured inventory is evidence only. Acceptance requires a separate pinned revision.
if (matched && !base.invalid.length && !head.invalid.length && base.schema === head.schema &&
    (!requested.length || !report.failures.length) && report.failures.every(f=>f.startsWith('Absolute limit '))) {
  const receipt = JSON.stringify({ ...provenance, complete:true,green:!report.failures.length,removed:report.removed,candidates:report.historical });
  writeFileSync(out + '/inventory.json',receipt);
  if (mode === 'quick') {
    writeFileSync(out + '/smoke.json',receipt);
  }
}
console.log('Absolute misses',report.absolute.length,'changes',report.deltas.length,'failures',report.failures.length);
console.log(report.failures.slice(0,12));
if (report.failures.length) process.exitCode = 1;
