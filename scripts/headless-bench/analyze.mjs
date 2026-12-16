import { createReadStream, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { inspect } from './gates.mjs';
import { project, summarize } from './report.mjs';

const [dir, output, sha, baseline] = process.argv.slice(2);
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

let info, end;
const rows = [];
const examples = new Map();
const input = createInterface({ input: createReadStream(dir + '/samples.ndjson'), crlfDelay: Infinity });
for await (const line of input) {
  const sample = JSON.parse(line);
  if (!info) {
    info = { ...sample, sha, tokenizer: 'js-tiktoken@1.0.21/o200k_base' };
    continue;
  }
  if (sample.complete) {
    end = sample;
    continue;
  }
  const { wire, request, ...row } = sample;
  Object.assign(row, inspect(wire, row.status, row.kind, count));
  const args = { ...request.params.arguments };
  delete args.idempotency_key;
  row.request = request.method === 'tools/list' ? request : { ...request, params: { name: row.name, arguments: args } };
  if (row.ok && row.name !== 'tools/list') {
    const result = JSON.parse(wire).result;
    let data;
    try { data = JSON.parse(result.content[0].text); } catch { data = result.structuredContent; }
    const items = data?.data?.items ?? data?.data ?? data;
    if (Array.isArray(items)) row.returned = items.length;
    if ((row.name === 'task_get' && !wire.includes(args.task_id)) ||
        (row.name === 'task_create' && !wire.includes(args.title)) ||
        (row.name === 'document_get' && !wire.includes('Shipping checklist')) ||
        (['search', 'attention_digest'].includes(row.name) && !wire.includes('Parcel')) ||
        (row.name === 'list_my_tasks' && !row.returned)) {
      row.ok = false;
      row.failures.push('fixture result');
    }
  }
  const key = [row.name, row.profile, row.stage, args.limit, row.ok].join('/');
  if (!examples.has(key)) examples.set(key, { ...row, response: project(wire) });
  rows.push(row);
}

const prior = baseline && (existsSync(baseline + '/samples.json')
  ? JSON.parse(readFileSync(baseline + '/samples.json', 'utf8')) : []);
const report = summarize(info, rows, end, prior);
writeFileSync(output + '/samples.json', JSON.stringify(rows));
writeFileSync(output + '/rpc.json', JSON.stringify([...examples.values()], null, 2));
writeFileSync(output + '/summary.json', JSON.stringify(report, null, 2));
console.log(info.role, info.mode, sha, report.samples, 'samples', report.failures);
if (report.failures.length) process.exitCode = 1;
