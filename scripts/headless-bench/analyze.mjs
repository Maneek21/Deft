import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { analyzeRow, permissionRow } from './analysis.mjs';
import { project, summarize } from './report.mjs';
import { verifySeries } from './database.mjs';
import { metricRows } from './pair.mjs';

const [dir, output, sha, role, mode] = process.argv.slice(2);
const { getEncoding } = createRequire(process.env.RUNNER_TEMP + '/encoding/index.js')('js-tiktoken');
const encoder = getEncoding('o200k_base');
const cache = new Map();
function count(text) {
  if (!cache.has(text)) {
    if (cache.size >= 64) cache.clear();
    cache.set(text, encoder.encode(text, [], []).length);
  }
  return cache.get(text);
}
const ids = JSON.parse(readFileSync(dir + '/fixture.json', 'utf8'));
const schema = createHash('sha256').update(readFileSync(dir + '.schema')).update(JSON.stringify(ids)).digest('hex');
const database = [],probes = [], rows = [], examples = new Map();
let info, end;
for await (const line of createInterface({ input: createReadStream(dir + '/samples.ndjson'), crlfDelay: Infinity })) {
  let sample;
  try { sample = JSON.parse(line); } catch { throw Error('Incomplete sample record'); }
  if (end) throw Error('Unexpected sample after completion');
  if (!info) {
    if (sample.role !== role || ids.role !== role || sample.mode !== mode) throw Error('Wrong fixture');
    info = { ...sample, sha, tokenizer:'js-tiktoken@1.0.21/o200k_base' };
    continue;
  }
  if (sample.database) { database.push(sample); continue; }
  if (sample.complete) { end = sample; continue; }
  if (sample.probe) { probes.push(permissionRow(sample,count,sha,role,mode)); continue; }
  const row = analyzeRow(sample, ids, count, sha);
  const key = [row.name, row.profile, row.stage, row.request.params.arguments?.limit, row.ok].join('/');
  if (!examples.has(key)) examples.set(key, { ...row, responses:sample.pages.map(p => project(p.wire)) });
  rows.push(row);
}
const report = summarize(info, rows, end);
const fixture = [role, mode, info.size.apps + 'apps'].join('/');
const invalid = report.invalid;
report.probes = probes;
const misses=probes.filter(p=>p.probe==='gatewayMiss');
const rounds=mode==='quick'?1:3;
report.database=database;
if (database.length!==rounds || database.some((d,i)=>d.round!==i+1 || !Array.isArray(d.database))) {
  invalid.push('Incomplete database evidence');
}
for (const {round,database:entries} of database) {
  verifySeries(entries,rows.filter(r=>r.round===round),probes.filter(p=>(p.round??rounds)===round));
}
if (probes.length!==6+rounds || misses.length!==rounds || misses.some((p,i)=>p.round!==i+1) ||
    probes.some(p=>!p.valid) || ['hidden','write','module','privateCatalog','privateRead','other']
    .some(name=>!probes.some(p=>p.probe===name))) invalid.push('Missing or invalid permission probe');
const metrics = metricRows(fixture, [...rows,...probes], report.timing);
const save = (file, data) => writeFileSync(output + '/' + file + '.json', JSON.stringify(data));
save('samples',rows);
save('rpc',[...examples.values()]);
save('summary',report);
save('proof',{ fixture, schema, sha, metrics, invalid });
console.log(role, mode, sha, report.samples, 'samples', report.failures);
if (invalid.length) process.exitCode = 1;
