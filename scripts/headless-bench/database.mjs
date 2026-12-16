import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';

// Only the host can reach the admin socket. Read aggregate counts in postgres,
// then inspect the synthetic workspace with a separate read-only transaction.
export function snapshot(ids) {
  const {BENCH_DATABASE:container,BENCH_SIDE:side}=process.env;
  if (!['base','head'].includes(side) || !/^[a-f0-9]{64}$/.test(container)) throw Error('Database identity');
  const args=['exec','-i',container,'psql','-XqAt','-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1'];
  for (const key of ['org_id','project_id','hidden','user_id']) {
    if (typeof ids[key]!=='string' || !/^[a-f0-9-]{36}$/.test(ids[key])) throw Error('Fixture identity');
    args.push('-v',key+'='+ids[key]);
  }
  const input=String.raw`
SELECT json_build_object('evictions',(SELECT dealloc FROM pg_stat_statements_info),
  'capacity',current_setting('pg_stat_statements.max')::integer,'calls',coalesce(sum(calls),0),
  'reads',coalesce(sum(calls) FILTER (WHERE query ~* '^\s*(select|with)\M'),0))
FROM pg_stat_statements
WHERE dbid=(SELECT oid FROM pg_database WHERE datname='bench_${side}_test')
  AND userid='bench_${side}_app'::regrole AND toplevel
  AND query !~* '^\s*SET jit = off\s*;?\s*$';
\connect bench_${side}_test
BEGIN READ ONLY;
SELECT json_build_object(
  'counter',(SELECT task_counter FROM projects WHERE org_id=:'org_id' AND id=:'project_id'),
  'hidden',(SELECT md5(row_to_json(t)::text) FROM tasks t WHERE org_id=:'org_id' AND id=:'hidden'),
  'total',count(*),
  'created',coalesce(json_agg(json_build_object('title',title,'id',id,'number',number,
    'valid',project_id=:'project_id' AND created_by=:'user_id' AND NOT is_deleted AND
      assignee_id IS NULL AND status='backlog' AND priority='p2') ORDER BY number)
    FILTER (WHERE title LIKE 'Shipment %'),'[]'::json))
FROM tasks WHERE org_id=:'org_id';
COMMIT;`;
  const lines=execFileSync('docker',args,{input,encoding:'utf8',timeout:15000,stdio:['pipe','pipe','ignore']}).trim().split('\n');
  if (lines.length!==2) throw Error('Database observation');
  const stats=JSON.parse(lines[0]);
  if (stats.capacity!==10000 || stats.evictions!==0) throw Error('Incomplete database counters');
  return {...stats,...JSON.parse(lines[1])};
}

export function verifyDatabase(before,after,reported,writes) {
  const calls=after.calls-before.calls,reads=after.reads-before.reads;
  if (before.evictions!==after.evictions || ![calls,reads,before.total,before.counter].every(n=>Number.isSafeInteger(n) && n>=0) ||
      (reported && (calls!==reported.statements || reads!==reported.reads)) ||
      !before.hidden || before.hidden!==after.hidden || after.total!==before.total+writes.length ||
      after.counter!==before.counter+writes.length ||
      !isDeepStrictEqual(after.created,[...before.created,...writes.slice().sort((a,b)=>a.number-b.number)])) {
    throw Error('Database evidence mismatch');
  }
  return {calls,reads,writes:writes.length};
}

export function seriesKey(row) {
  if (row.probe) return 'probe/'+row.probe;
  return [row.profile,row.name,row.stage,row.concurrency,row.series??'',row.block??'',
    row.request?.params?.arguments?.limit??''].join('/');
}

// Check independent snapshots against the exact samples in each series.
// Setup updates are counted separately from the RPC that follows.
export function verifySeries(entries,rows,probes) {
  const expected=new Map();
  for (const row of [...rows,...probes]) {
    const key=seriesKey(row);
    const sum=expected.get(key)??{calls:0,reads:0};
    sum.calls+=row.statements+Number(['blockPrime','permissionPrime'].includes(row.stage));
    sum.reads+=row.reads;
    expected.set(key,sum);
  }
  for (const {key,calls,reads} of entries) {
    if (key.startsWith('control/')) continue;
    const sum=expected.get(key);
    if (!sum || sum.calls!==calls || sum.reads!==reads) throw Error('Database series mismatch');
    expected.delete(key);
  }
  if (expected.size) throw Error('Missing database series');
}

// Keep evidence failures in the saved summary without exposing raw entries.
export function databaseFailures(records,rounds,rows,probes) {
  if (records.length!==rounds || records.some((d,i)=>d.round!==i+1 || !Array.isArray(d.database))) {
    return ['Incomplete database evidence'];
  }
  const failures=[];
  for (const {round,database} of records) {
    try {
      verifySeries(database,rows.filter(r=>r.round===round),probes.filter(p=>(p.round??rounds)===round));
    } catch {
      failures.push('Invalid database series in round '+round);
    }
  }
  return failures;
}

// Phase, completed checkpoints, reported calls/reads and observed calls/reads. Missing counts use -1.
export function diagnostic(phase,index,reported,actual) {
  return [phase,index,reported?.statements,reported?.reads,actual?.calls,actual?.reads]
    .map(n=>Number.isSafeInteger(n) && n>=0?n:-1);
}
