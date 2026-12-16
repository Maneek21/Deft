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
SELECT json_build_object('calls',coalesce(sum(calls),0),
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
  return {...JSON.parse(lines[0]),...JSON.parse(lines[1])};
}

export function verifyDatabase(before,after,reported,writes) {
  const calls=after.calls-before.calls,reads=after.reads-before.reads;
  if (![calls,reads,before.total,before.counter].every(n=>Number.isSafeInteger(n) && n>=0) ||
      (reported && (calls!==reported.statements || reads!==reported.reads)) ||
      !before.hidden || before.hidden!==after.hidden || after.total!==before.total+writes.length ||
      after.counter!==before.counter+writes.length ||
      !isDeepStrictEqual(after.created,[...before.created,...writes.slice().sort((a,b)=>a.number-b.number)])) {
    throw Error('Database evidence mismatch');
  }
  return {calls,reads,writes:writes.length};
}
