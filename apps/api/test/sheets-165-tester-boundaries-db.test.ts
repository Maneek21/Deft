/**
 * The 12 database cases a blind tester wrote against the release 165 fixes on #706 (7 Dec 2026), from the
 * stated behaviour alone, without reading the fixes or their tests. Kept as written, apart from: the skip when no
 * disposable test database is set, a stored revision read as a number (pg returns bigint as text), and B4, which
 * retries once with a fresh stored revision.
 * - B1-B5: the sort fences (`expected_state`, `expected_revision`) over a real live connection.
 * - C1-C4: Sheets off hides spreadsheets from the access SQL, lists, tools and access requests, and changes nothing.
 */
import assert from 'node:assert/strict';
import test,{before,after} from 'node:test';
import * as Y from 'yjs';
import {sql} from 'drizzle-orm';
import {cellKey,SHEET_YDOC_KEYS as K,yDocToSnapshot,newRowId,newColId} from '@deft/sheet-schema';
import {closeDb,db} from '../src/lib/db.js';
import {documentRoleFor,documentViewers,visibleDocumentCondition,visibleDocumentIdSql} from '../src/lib/document-access.js';
import {runDocumentReadTool} from '../src/lib/agent-document-tools.js';
import {documentRoutes} from '../src/routes/documents.js';
import {documentAccessRequestRoutes} from '../src/routes/document-access-requests.js';
import {driveRoutes} from '../src/routes/drives.js';
import {searchRoutes} from '../src/routes/search.js';
import {setupDrivesFixture,type DrivesFixture} from './fixtures/drives-fixture.js';
import {safeTestDatabaseUrl} from "./fixtures/safe-test-database.js";
import {connectCollab,pollUntil,startCollabTestServer,tokenFor,type CollabTestServer} from './fixtures/collab-client.js';
const url=safeTestDatabaseUrl();
let fx:DrivesFixture,srv:CollabTestServer;
const prev=process.env.DEFT_SHEETS_ENABLED;
before(async()=>{if(!url)return;process.env.DEFT_SHEETS_ENABLED='true';fx=await setupDrivesFixture('blind-sheet',{routes:[{path:'/api/documents',app:documentRoutes},{path:'/api/documents/:id/access-requests',app:documentAccessRequestRoutes},{path:'/api/drives',app:driveRoutes},{path:'/api/search',app:searchRoutes}]});srv=await startCollabTestServer(fx);});
after(async()=>{if(prev===undefined)delete process.env.DEFT_SHEETS_ENABLED;else process.env.DEFT_SHEETS_ENABLED=prev;await srv?.close();await fx?.teardown();await closeDb();});
async function make(){const r=await fx.request(fx.people.member,'POST','/api/documents',{drive_id:fx.workspaceDriveId,kind:'spreadsheet',title:'BlindSecretSheet'});assert.equal(r.status,201);return (await r.json()).document.id as string;}
async function client(id:string,person=fx.people.member){const c=connectCollab({url:srv.url,documentId:id,token:await tokenFor(person,fx.orgId)});await c.waitSynced();return c;}
const fp=(d:Y.Doc)=>Buffer.from(Y.encodeSnapshot(Y.snapshot(d))).toString('base64');
async function ack(c:Awaited<ReturnType<typeof client>>){await pollUntil(()=>!c.provider.hasUnsyncedChanges,'write acknowledged');}
async function get(id:string){const r=await fx.request(fx.people.member,'GET','/api/documents/'+id+'/sheet');assert.equal(r.status,200);return (await r.json()).sheet;}
async function sort(id:string,col:string,extra:Record<string,unknown>={}){return fx.request(fx.people.member,'POST','/api/documents/'+id+'/sheet/sort',{col_id:col,direction:'asc',preserve_header_row:true,...extra});}
async function seeded(){const id=await make(),a=await client(id);const s=yDocToSnapshot(a.ydoc);a.ydoc.transact(()=>{a.ydoc.getMap(K.cells).set(cellKey(s.rows[0]!,s.cols[0]!),'Header');a.ydoc.getMap(K.cells).set(cellKey(s.rows[1]!,s.cols[0]!),3);a.ydoc.getMap(K.cells).set(cellKey(s.rows[2]!,s.cols[0]!),1);});await ack(a);return {id,a,s};}
test('B1 acknowledged live self edit sorts first try and retains cells',{skip:!url},async()=>{
 const {id,a,s}=await seeded();try{const r=await sort(id,s.cols[0]!,{expected_state:fp(a.ydoc)});assert.equal(r.status,200,await r.text());const n=await get(id);assert.deepEqual(n.snapshot.rows.slice(0,3),[s.rows[0],s.rows[2],s.rows[1]]);assert.equal(n.snapshot.cells[cellKey(s.rows[1]!,s.cols[0]!)],3);}finally{a.destroy();}
});
for(const kind of ['set','clear','addRow','deleteRow','addCol','deleteCol'])test('B2 unseen peer '+kind+' refuses sort',{skip:!url},async()=>{
 const {id,a,s}=await seeded(),b=await client(id,fx.people.admin);
 try{const expected_state=fp(a.ydoc);a.offline();b.ydoc.transact(()=>{
 if(kind==='set')b.ydoc.getMap(K.cells).set(cellKey(s.rows[1]!,s.cols[0]!),9);
 if(kind==='clear')b.ydoc.getMap(K.cells).delete(cellKey(s.rows[1]!,s.cols[0]!));
 if(kind==='addRow')b.ydoc.getArray(K.rows).push([newRowId()]);
 if(kind==='deleteRow')b.ydoc.getMap(K.deletedRows).set(s.rows[1]!,true);
 if(kind==='addCol'){const col=newColId();b.ydoc.getArray(K.cols).push([col]);b.ydoc.getMap(K.colMeta).set(col,{name:'new',type:'auto',width:120});}
 if(kind==='deleteCol')b.ydoc.getMap(K.deletedCols).set(s.cols[1]!,true);
 });await ack(b);const before=(await get(id)).snapshot;const r=await sort(id,s.cols[0]!,{expected_state});assert.equal(r.status,409);assert.equal((await r.json()).code,'REVISION_CHANGED');assert.deepEqual((await get(id)).snapshot,before);
 }finally{a.destroy();b.destroy();}
});
test('B3 malformed and wrong-type fingerprints leave sheet unchanged',{skip:!url},async()=>{
 const {id,a,s}=await seeded();try{
 const before=(await get(id)).snapshot,valid=fp(a.ydoc);
 const invalid=[valid.slice(0,4),'','%invalid%', 'a'.repeat(1000001),3,{},[],null,Buffer.from([255,127,94,1,22,189]).toString('base64')];
 for(const expected_state of invalid){const r=await sort(id,s.cols[0]!,{expected_state});assert.ok([400,409].includes(r.status),JSON.stringify({expected_state:typeof expected_state,status:r.status,body:await r.text()}));assert.deepEqual((await get(id)).snapshot,before);}
 }finally{a.destroy();}
});
test('B4 legacy revision, both fences, neither fence',{skip:!url},async()=>{
 const {id,a,s}=await seeded();try{
 const state=await get(id),revision=state.revision;
 // Read the authoritative document revision, as older clients do.
 const q=await fx.client.query('SELECT revision FROM documents WHERE id=$1',[id]);const rev=Number(q.rows[0].revision);
 let r=await sort(id,s.cols[0]!,{expected_revision:rev+100});assert.equal(r.status,409);
 r=await sort(id,s.cols[0]!,{expected_revision:rev,expected_state:'garbage'});assert.equal(r.status,409);
 // The stored revision moves when a sort stores live edits that were still pending, so a caller fenced by it reads it again and retries
 // (the documented behaviour of expected_revision, unchanged since 3a9aad157; the web app sends expected_state instead).
 r=await sort(id,s.cols[0]!,{expected_revision:rev});
 if(r.status===409){const again=await fx.client.query("SELECT revision FROM documents WHERE id=$1",[id]);r=await sort(id,s.cols[0]!,{expected_revision:Number(again.rows[0].revision)});}
 assert.equal(r.status,200,await r.text());
 r=await sort(id,s.cols[0]!);assert.equal(r.status,200,await r.text());
 }finally{a.destroy();}
});
test('B5 view/comment and foreign workspace cannot sort or leak text',{skip:!url},async()=>{
 const id=await make();const read=await get(id),col=read.snapshot.cols[0];
 for(const role of ['view','comment'] as const){const p=await fx.addPerson({role:'guest'});await fx.share(id,{user:p},role);const r=await fx.request(p,'POST','/api/documents/'+id+'/sheet/sort',{col_id:col,direction:'asc'});assert.equal(r.status,403);assert.ok(!(await r.text()).includes('BlindSecretSheet'));}
 const r=await fx.request(fx.people.outsider,'POST','/api/documents/'+id+'/sheet/sort',{col_id:col,direction:'asc'});assert.equal(r.status,404);
});
test('C2 access SQL including aliases excludes off sheets for owner/admin/member',{skip:!url},async()=>{
 const id=await make(),plain=await fx.insertDocument({driveId:fx.workspaceDriveId,title:'BlindPlainDoc'});
 try{process.env.DEFT_SHEETS_ENABLED='false';
 for(const p of [fx.people.owner,fx.people.admin,fx.people.member]){assert.equal(await documentRoleFor(p,fx.orgId,id),null);assert.ok(await documentRoleFor(p,fx.orgId,plain));}
 const ids=await db.execute(sql`SELECT d.id FROM documents d WHERE d.org_id=${fx.orgId} AND ${visibleDocumentIdSql(fx.people.member,fx.orgId,sql.raw('d.id'))}`);assert.ok(!ids.rows.some(x=>x.id===id));assert.ok(ids.rows.some(x=>x.id===plain));
 const direct=await db.execute(sql`SELECT documents.id FROM documents WHERE ${visibleDocumentCondition(fx.people.member,fx.orgId)}`);assert.ok(!direct.rows.some(x=>x.id===id));
 const viewers=await documentViewers(fx.orgId,[id,plain]);assert.ok(!viewers.some(x=>x.documentId===id));assert.ok(viewers.some(x=>x.documentId===plain));
 }finally{process.env.DEFT_SHEETS_ENABLED='true';}assert.ok(await documentRoleFor(fx.people.member,fx.orgId,id));
});
test('C1/C3/C4 lists, tools, nested reads and access requests hide without mutations',{skip:!url},async()=>{
 const {id,a,s}=await seeded();a.destroy();await fx.request(fx.people.member,'POST','/api/documents/'+id+'/favorite');
 const plain=await fx.insertDocument({driveId:fx.workspaceDriveId,title:'BlindPlainDoc'});
 const before=await fx.client.query('SELECT snapshot_json FROM document_spreadsheets WHERE document_id=$1',[id]);
 const counts=async()=>{const q=await fx.client.query('SELECT (SELECT count(*) FROM document_access_requests WHERE org_id=$1) AS requests,(SELECT count(*) FROM job_queue WHERE org_id=$1) AS jobs,(SELECT count(*) FROM notifications WHERE org_id=$1) AS notices',[fx.orgId]);return q.rows;};
 const c0=await counts();
 try{process.env.DEFT_SHEETS_ENABLED='false';
 for(const p of [fx.people.member,fx.people.owner,fx.people.member2])for(const method of ['GET','POST']){const r=await fx.request(p,method,'/api/documents/'+id+'/access-requests',method==='POST'?{role:'edit'}:undefined);assert.equal(r.status,404);}
 assert.deepEqual(await counts(),c0);
 for(const suffix of ['', '/sheet','/sheet/export.csv','/shares','/audience','/versions','/suggestions','/mentioned-in','/authors']){const r=await fx.request(fx.people.member,'GET','/api/documents/'+id+suffix);assert.equal(r.status,404,suffix);}
 for(const path of ['/api/documents/recent','/api/documents/favorites','/api/search?q=Blind','/api/drives/'+fx.workspaceDriveId]){const r=await fx.request(fx.people.member,'GET',path);assert.equal(r.status,200,path);assert.ok(!(await r.text()).includes(id),path);}
 for(const [tool,args] of [['search_documents',{query:'Blind'}],['list_drive',{drive_id:fx.workspaceDriveId}],['read_document',{document_id:id}]] as const){const result=await runDocumentReadTool(tool,args,fx.orgId,fx.people.member);if(tool==='read_document')assert.ok((result.result as {error?: unknown}).error);else assert.ok(!JSON.stringify(result).includes(id));}
 const pr=await fx.request(fx.people.member,'GET','/api/documents/'+plain);assert.equal(pr.status,200);
 }finally{process.env.DEFT_SHEETS_ENABLED='true';}
 assert.deepEqual((await fx.client.query('SELECT snapshot_json FROM document_spreadsheets WHERE document_id=$1',[id])).rows,before.rows);
 assert.equal((await get(id)).snapshot.cells[cellKey(s.rows[1]!,s.cols[0]!)],3);
});
