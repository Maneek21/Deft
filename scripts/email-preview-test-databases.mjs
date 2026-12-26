import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

export const TEST_POSTGRES_IMAGE='pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b';
// The same pinned digest may also come through Google's public Docker Hub mirror.
export const TEST_POSTGRES_IMAGES=Object.freeze([TEST_POSTGRES_IMAGE,`mirror.gcr.io/${TEST_POSTGRES_IMAGE}`]);
const identity='SELECT current_database(),current_user,inet_server_port(),host(inet_server_addr())';
const ledger="SELECT version,checksum,kind FROM deft_schema_migrations ORDER BY version";
const fingerprint=value=>createHash('sha256').update(value).digest('hex');
const waitBuffer=new Int32Array(new SharedArrayBuffer(4));

/** Wait for a just-exited test process to disappear from pg_stat_activity.
 * PostgreSQL can retain the backend for a few milliseconds after the Node
 * child has exited. Keep the destructive guard fail-closed, revalidate the
 * fixture identity before every observation, and never terminate a client. */
export function waitForNoDatabaseClients({assertIdentity,count,timeoutMs=5000,
 now=Date.now,pause=ms=>Atomics.wait(waitBuffer,0,0,ms),
 diagnose=()=>'',
 error='never force-disconnect another client during CI isolation'}){
 assert.ok(Number.isSafeInteger(timeoutMs)&&timeoutMs>0);
 const deadline=now()+timeoutMs;
 while(true){
  assertIdentity();
  const clients=count();
  assert.match(clients,/^\d+$/,'invalid active-client count');
  if(clients==='0')return;
  const remaining=deadline-now();
  if(remaining<=0){const detail=diagnose();assert.fail(`${error}${detail?`: ${detail}`:''}`);}
  pause(Math.min(100,remaining));
 }
}

/** Destructive operations are confined to named ephemeral databases in the
 * exact GitHub service container. Never disconnect clients or disable guards. */
export function testDatabaseIsolation({docker,mainContainer,predecessorContainer,runId,attempt,disposableId,record=()=>{},
 now=Date.now,pause=ms=>Atomics.wait(waitBuffer,0,0,ms)}){
 assert.match(mainContainer??'',/^[a-f0-9]{64}$/);
 assert.match(disposableId??'',/^[a-f0-9]{64}$/,'the disposable database id must be 64 lowercase hex characters');
 assert.match(runId??'',/^\d+$/);assert.match(attempt??'',/^\d+$/);
 assert.equal(predecessorContainer,`email-mailbox-predecessor-${runId}-${attempt}`);
 const template=`deft_preview_template_${runId}_${attempt}`;
 assert.ok(template.length<=63);
 const query=(container,user,port,database,sql)=>docker(['exec',...(container===mainContainer?['--env','PGPASSWORD=postgres']:[]),container,'psql','-h','127.0.0.1','-p',port,
  '-U',user,'-d',database,'--set','ON_ERROR_STOP=1','-AtF','|','-c',sql]);
 const main=(database,sql)=>query(mainContainer,'postgres','5432',database,sql);
 let ledgerDigest;
 function assertMainIdentity(){
  const [current]=JSON.parse(docker(['inspect',mainContainer]));
  assert.equal(current.Id,mainContainer);assert.equal(current.State.Running,true);
  assert.ok(TEST_POSTGRES_IMAGES.includes(current.Config.Image),current.Config.Image);
  for(const value of ['POSTGRES_USER=postgres','POSTGRES_PASSWORD=postgres','POSTGRES_DB=deft_test'])assert.ok(current.Config.Env.includes(value));
  assert.equal(current.Config.Labels['deft.test_fixture'],'email-preview-api');
  assert.equal(current.Config.Labels['deft.test_run'],runId);
  assert.equal(current.Config.Labels['deft.test_attempt'],attempt);
  assert.deepEqual(current.HostConfig.PortBindings['5432/tcp'],[{HostIp:'',HostPort:'5432'}]);
  assert.equal(main('deft_test',identity),'deft_test|postgres|5432|127.0.0.1');
 }
 function assertMain(){
  waitForNoDatabaseClients({assertIdentity:assertMainIdentity,
   // Every Docker call also checks the runner's unchanged aggregate deadline.
   count:()=>main('postgres',`SELECT count(*) FROM pg_stat_activity WHERE datname IN ('deft_test','${template}')`),
   now,pause});
 }
 function verifyLedger(database){
  const actual=fingerprint(main(database,ledger));
  if(ledgerDigest)assert.equal(actual,ledgerDigest,'clones must retain the reviewed immutable migration ledger');
  return actual;
 }
 // Tests that need a disposable database check deft.disposable_id in this
 // database's catalog settings. CREATE DATABASE ... TEMPLATE does not copy a
 // database's settings, so deft_test is marked again each time it is created,
 // right after its identity check, and the mark is read back.
 const marked=`SELECT count(*) FROM pg_catalog.pg_db_role_setting s
 JOIN pg_catalog.pg_database d ON d.oid=s.setdatabase AND s.setrole=0
 CROSS JOIN LATERAL unnest(s.setconfig) AS settings(entry)
 WHERE d.datname=current_database() AND entry='deft.disposable_id=${disposableId}'`;
 function markMain(){
  main('postgres',`ALTER DATABASE deft_test SET deft.disposable_id='${disposableId}'`);
  assert.equal(main('deft_test',marked),'1','the disposable test database mark must read back');
 }
 function createTemplate(){
  assertMain();
  assert.equal(main('postgres',`SELECT count(*) FROM pg_database WHERE datname='${template}'`),'0');
  assert.equal(main('deft_test','SELECT count(*) FROM deft_schema_migrations'),'159');
  assert.equal(main('deft_test','SELECT (SELECT count(*) FROM app_runs)+(SELECT count(*) FROM app_run_secret_payloads)+(SELECT count(*) FROM app_run_receipts)'),'0',
   'the seeded template must contain no retained Run authority or ciphertext');
  ledgerDigest=verifyLedger('deft_test');
  const start=Date.now();
  main('postgres',`CREATE DATABASE ${template} TEMPLATE deft_test OWNER postgres`);
  verifyLedger(template);
  assert.equal(main('deft_test',identity),'deft_test|postgres|5432|127.0.0.1');
  markMain();
  record({phase:'template',elapsed_ms:Date.now()-start,ledger_sha256:ledgerDigest,
   size_bytes:Number(main(template,'SELECT pg_database_size(current_database())'))});
 }
 function restoreMain(file,phase){
  assert.ok(ledgerDigest,'create and verify the seeded template first');
  assertMain();verifyLedger(template);
  const start=Date.now();
  main('postgres','DROP DATABASE deft_test');
  main('postgres',`CREATE DATABASE deft_test TEMPLATE ${template} OWNER postgres`);
  assert.equal(main('deft_test',identity),'deft_test|postgres|5432|127.0.0.1');
  markMain();
  verifyLedger('deft_test');
  record({phase,file,elapsed_ms:Date.now()-start,ledger_sha256:ledgerDigest});
 }
 function prepareAutomation(){
  assert.ok(ledgerDigest);assertMain();verifyLedger(template);
  const [current]=JSON.parse(docker(['inspect',predecessorContainer]));
  assert.ok(TEST_POSTGRES_IMAGES.includes(current.Config.Image),current.Config.Image);assert.equal(current.State.Running,true);
  assert.equal(current.Config.Labels['deft.test_fixture'],'email-mailbox-predecessor');
  assert.equal(current.Config.Labels['deft.test_run'],runId);assert.equal(current.Config.Labels['deft.test_attempt'],attempt);
  assert.equal(current.HostConfig.NetworkMode,'host');
  assert.deepEqual(current.Config.Cmd,['postgres','-c','listen_addresses=127.0.0.1','-p','55435']);
  const target='gate_g_20260926_automation_renewal';
  const remote=(database,sql)=>query(predecessorContainer,'gate_g_test','55435',database,sql);
  assert.equal(remote('postgres',identity),'postgres|gate_g_test|55435|127.0.0.1');
  assert.equal(remote('postgres',`SELECT count(*) FROM pg_database WHERE datname='${target}'`),'0');
  assert.equal(remote('postgres',`SELECT count(*) FROM pg_stat_activity WHERE datname='${target}'`),'0');
  const start=Date.now();
  remote('postgres',`CREATE DATABASE ${target} OWNER gate_g_test`);
  const dump=docker(['exec','--env','PGPASSWORD=postgres',mainContainer,'pg_dump','-h','127.0.0.1','-p','5432','-U','postgres',
   '--no-owner','--no-acl','-d',template]);
  assert.ok(Buffer.byteLength(dump)<128*1024*1024,'bounded synthetic seeded template only');
  docker(['exec','-i',predecessorContainer,'psql','-h','127.0.0.1','-p','55435','-U','gate_g_test',
   '-d',target,'--set','ON_ERROR_STOP=1'],{input:dump});
  assert.equal(remote(target,identity),`${target}|gate_g_test|55435|127.0.0.1`);
  assert.equal(fingerprint(remote(target,ledger)),ledgerDigest);
  record({phase:'automation-schema',elapsed_ms:Date.now()-start,ledger_sha256:ledgerDigest});
 }
 return {assertMain,createTemplate,restoreMain,prepareAutomation};
}
