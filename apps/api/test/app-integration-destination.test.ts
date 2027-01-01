import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {taskPrioritySchema,taskStatusSchema} from '../src/lib/task-priority.js';
import {stripTypeScriptTypes} from 'node:module';
import {createAppIntegrationDestination} from '../src/lib/app-integration-destination.js';
import {appIntegrationSourceDigest} from '../src/lib/app-integration-source.js';
const uuid=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function fixture(withState=false){
 let now=1000,inTx=false,writes=0,after=0,version=1,changed=false,expireOnCreate=false,sourceAllowed=true,audienceAllowed=true,changeAudienceOnCreate=false;
 let receipts=new Map<string,any>();
 let destinationRevision=1,stateReads=0;
 const caller={org_id:uuid(1),user_id:uuid(2),kind:'human' as const,principal_id:uuid(3)};
 const source={installation_id:uuid(4),account_ref:'account_one',store_key:'inbox',ref:{resource_key:'message',record_id:uuid(5),content_digest:'sha256:'+'a'.repeat(64)}};
 const snapshot=()=>({caller,purpose:'transfer',publication:{target:{...source,resource_binding_id:uuid(6),projection_id:uuid(7)},checkpoint_id:uuid(8),generation:1,cursor_sequence:1,projection_revision:'r1',applied_sequence:1,payload_digest:'sha256:'+'b'.repeat(64),observed_at:'2026-10-11T00:00:00Z',partial:true},authority:{identity:'grant1',expires_at:2000},resource:{record_id:source.ref.record_id,content_digest:changed?'sha256:'+'c'.repeat(64):source.ref.content_digest},presentation:{plain_text:'Observed source body'}});
 const service=createAppIntegrationDestination<any>({clock:()=>now,transaction:async fn=>{assert.equal(inTx,false);inTx=true;const old=new Map(receipts),oldWrites=writes;try{return await fn({});}catch(e){receipts=old;writes=oldWrites;throw e;}finally{inTx=false;}},source:{resolve:async()=>{assert.equal(inTx,false);return snapshot().publication.target;},read:async()=>{assert.equal(inTx,false);if(!sourceAllowed)throw Error('SOURCE_DENIED');return snapshot() as any;},guard:async()=>{}},audience:async()=>{if(!audienceAllowed)throw Error('APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED');return {identity:{version},visibility:'private',label:'Only you',member_count:1};},
 ...(withState?{reviewState:async()=>{assert.equal(inTx,true);stateReads++;return {identity:{revision:destinationRevision},summary:{has_local_edits:destinationRevision>1}};}}:{}),receipt:async(_tx,c,id)=>receipts.get(c.user_id+id)??null,reserve:async(_tx,c,input)=>{const key=c.user_id+input.request_id;if(receipts.has(key))return false;receipts.set(key,{...input});return true;},create:async()=>{writes++;destinationRevision++;if(changeAudienceOnCreate)version++;if(expireOnCreate)now=2001;return {destination_kind:'note',destination_id:uuid(9),destination_url:'/notes/'+uuid(9),replayed:false};},visibleResult:async()=>{},complete:async(_tx,c,id,result)=>{receipts.set(c.user_id+id,{...receipts.get(c.user_id+id),result});},afterCommit:async()=>{assert.equal(inTx,false);after++;}});
 const input={source,destination:{kind:'note',visibility:'private',space_id:null},title:'Reviewed note',mode:'excerpt',excerpt:'Observed source'};
 return {service,caller,input,snapshot,changeDestination:()=>{destinationRevision++},get stateReads(){return stateReads},get writes(){return writes},get after(){return after},revokeSource:()=>{sourceAllowed=false},restoreSource:()=>{sourceAllowed=true},denyAudience:()=>{audienceAllowed=false},changeSource:()=>{changed=true},changeAudience:()=>{version++},changeAudienceDuringCreate:()=>{changeAudienceOnCreate=true},advanceClock:(t:number)=>{now=t},expire:()=>{expireOnCreate=true}};
}
const isReviewChanged=(error:unknown)=>error instanceof Error&&error.name==='AppIntegrationDestinationReviewChangedError'&&(error as {code?:string}).code==='APP_INTEGRATION_DESTINATION_REVIEW_CHANGED'&&error.message==='APP_INTEGRATION_DESTINATION_REVIEW_CHANGED';
test('exact review, original UUID replay and lost ACK status create once',async()=>{const f=fixture(),r=await f.service.review(f.caller,f.input);const input={...f.input,request_id:uuid(10),review_digest:r.review_digest};await f.service.commit(f.caller,input);assert.equal((await f.service.commit(f.caller,input)).replayed,true);assert.equal((await f.service.status(f.caller,uuid(10))).replayed,true);assert.equal(f.writes,1);assert.equal(f.after,1);await assert.rejects(f.service.commit(f.caller,{...input,title:'Changed'}),/CONFLICT/);});
test('source digest or audience changed after review reports review changed and writes nothing',async()=>{for(const kind of ['source','audience','during-create']){const f=fixture(),r=await f.service.review(f.caller,f.input);if(kind==='source')f.changeSource();else if(kind==='audience')f.changeAudience();else f.changeAudienceDuringCreate();await assert.rejects(f.service.commit(f.caller,{...f.input,request_id:uuid(10),review_digest:r.review_digest}),isReviewChanged);assert.equal(f.writes,0);assert.equal(f.after,0);await assert.rejects(f.service.status(f.caller,uuid(10)),/CHANGED_OR_DENIED/);}});
test('access denial and expired review stay changed-or-denied even when audience also changed',async()=>{
 const deniedDest=fixture(),r1=await deniedDest.service.review(deniedDest.caller,deniedDest.input);
 deniedDest.changeAudience();deniedDest.denyAudience();
 await assert.rejects(deniedDest.service.commit(deniedDest.caller,{...deniedDest.input,request_id:uuid(10),review_digest:r1.review_digest}),/CHANGED_OR_DENIED/);
 assert.equal(deniedDest.writes,0);
 const deniedSource=fixture(),r2=await deniedSource.service.review(deniedSource.caller,deniedSource.input);
 deniedSource.changeAudience();deniedSource.revokeSource();
 await assert.rejects(deniedSource.service.commit(deniedSource.caller,{...deniedSource.input,request_id:uuid(10),review_digest:r2.review_digest}),/SOURCE_DENIED/);
 assert.equal(deniedSource.writes,0);
 const expiredBefore=fixture(),r3=await expiredBefore.service.review(expiredBefore.caller,expiredBefore.input);
 expiredBefore.changeAudience();expiredBefore.advanceClock(2001);
 await assert.rejects(expiredBefore.service.commit(expiredBefore.caller,{...expiredBefore.input,request_id:uuid(10),review_digest:r3.review_digest}),/CHANGED_OR_DENIED/);
 assert.equal(expiredBefore.writes,0);
});
test('expiry at final guard rolls native write and reserved UUID back',async()=>{const f=fixture(),r=await f.service.review(f.caller,f.input);f.expire();await assert.rejects(f.service.commit(f.caller,{...f.input,request_id:uuid(10),review_digest:r.review_digest}),/CHANGED_OR_DENIED/);assert.equal(f.writes,0);assert.equal(f.after,0);});
test('unobserved excerpt, capture policy and foreign receipt owner denied',async()=>{const f=fixture();await assert.rejects(f.service.review(f.caller,{...f.input,excerpt:'Invented'}));await assert.rejects(f.service.review({...f.caller,kind:'capture_policy'},f.input));const r=await f.service.review(f.caller,f.input);await f.service.commit(f.caller,{...f.input,request_id:uuid(10),review_digest:r.review_digest});await assert.rejects(f.service.status({...f.caller,user_id:uuid(20)},uuid(10)));});



test('checked status retains public result, current transfer source and foreign-owner denial',async()=>{
 const f=fixture(),r=await f.service.review(f.caller,f.input);await f.service.commit(f.caller,{...f.input,request_id:uuid(10),review_digest:r.review_digest});const checked=await f.service.statusWithSource(f.caller,uuid(10));assert.equal(checked.snapshot.purpose,'transfer');assert.deepEqual(checked.snapshot.caller,f.caller);assert.deepEqual(checked.result,await f.service.status(f.caller,uuid(10)));await assert.rejects(f.service.statusWithSource({...f.caller,user_id:uuid(20)},uuid(10)));assert.equal(f.writes,1);
});

test('Task details are bounded, task-only and included in review and original-request identity',async()=>{
 const f=fixture(),input={...f.input,destination:{kind:'task',project_id:uuid(40)},title:'Follow up',task_details:{description:'Discuss the proposal',status:'todo',priority:'p1',assignee_id:uuid(2),due_date:'2026-10-20'}};
 const reviewed=await f.service.review(f.caller,input);
 await assert.rejects(f.service.commit(f.caller,{...input,task_details:{...input.task_details,assignee_id:uuid(41)},request_id:uuid(42),review_digest:reviewed.review_digest}),isReviewChanged);
 assert.equal(f.writes,0);await f.service.commit(f.caller,{...input,request_id:uuid(42),review_digest:reviewed.review_digest});assert.equal(f.writes,1);
 for(const bad of [{...input,task_details:{due_date:'2026-02-30'}},{...input,task_details:{priority:'p9'}},{...input,task_details:{description:'x'.repeat(20001)}},{...input,task_details:{assignee_id:'foreign'}},{...f.input,task_details:input.task_details}])await assert.rejects(f.service.review(f.caller,bad));
});

test('actual Task adapter checks current assignee membership and forwards reviewed details to native constructor',async()=>{
 const source=readFileSync(new URL('../src/lib/app-integration-task.ts',import.meta.url),'utf8'),start=source.indexOf('export const appIntegrationTaskAdapter'),end=source.indexOf('export async function afterAppIntegrationTaskCommit');
 let rulesStartedFor=0;const nativeSource=readFileSync(new URL('../src/lib/native-task-create.ts',import.meta.url),'utf8'),nativeBody=stripTypeScriptTypes(nativeSource.slice(nativeSource.indexOf('export async function createNativeTask')).replace('export async function','async function'),{mode:'transform'});
 const createNative=new Function('reserveNextTaskNumber','tasks','taskActivity','taskPrioritySchema','taskStatusSchema','newTaskChanges','startTaskRules','newTaskPlaceSql',nativeBody+';return createNativeTask;')(async()=>7,'tasks','activity',taskPrioritySchema,taskStatusSchema,
  (made:unknown[])=>made,async(_tx:unknown,input:{changes:unknown[]})=>{rulesStartedFor+=input.changes.length;return [];},(orgId:string,projectId:string)=>['end of',orgId,projectId]);
 const askedRules:unknown[]=[],adapter=new Function('and','eq','sql','inArray','or','newTaskRuleAssignees','orgMembers','projects','visibleTaskSql','createNativeTask',stripTypeScriptTypes(source.slice(start,end).replace('export const','const'),{mode:'transform'})+';return appIntegrationTaskAdapter;')((...v:unknown[])=>v,(...v:unknown[])=>v,(...v:unknown[])=>v,(...v:unknown[])=>v,(...v:unknown[])=>v,async(_tx:unknown,asked:unknown)=>{askedRules.push(asked);return [];},{},{},(...v:unknown[])=>v,createNative);
 const pgSource=readFileSync(new URL('../src/lib/app-integration-destination-postgres.ts',import.meta.url),'utf8'),pgBody=stripTypeScriptTypes(pgSource.slice(pgSource.indexOf('export function appIntegrationDestinationPostgres')).replace('export function','function'),{mode:'transform'});
 const postgres=new Function('deny',pgBody+';return appIntegrationDestinationPostgres;')(()=>Error('denied'))({task:adapter});
 const caller={org_id:uuid(1),user_id:uuid(2)},details={description:'Review proposal',status:'todo',priority:'p1',assignee_id:uuid(50),due_date:'2026-10-20'},destination={kind:'task',project_id:uuid(40)};let member=true,created:any;
 const tx={select:()=>({from:(table:unknown)=>({where:()=>({for:async()=>table===undefined?[]:[]})})}),insert:(table:string)=>({values:(value:any)=>{if(table==='tasks')created=value;return {returning:async()=>[{id:uuid(70),...value}]};}})};
 const audienceTx=()=>{let calls=0;const rows=()=>[{id:uuid(51),user_id:caller.user_id},...(member?[{id:uuid(52),user_id:details.assignee_id}]:[])];return {select:()=>({from:()=>({where:()=>({for:async()=>++calls===1?[{id:uuid(40),name:'Project'}]:rows(),then:(resolve:(v:unknown)=>void)=>resolve(rows())})})})};};
 await postgres.audience(audienceTx(),caller,destination,details);assert.deepEqual(askedRules,[{orgId:uuid(1),projectId:uuid(40),assigned:true}]);member=false;await assert.rejects(postgres.audience(audienceTx(),caller,destination,details),/CHANGED_OR_DENIED/);member=true;
 await postgres.create(tx,caller,{destination,title:'Follow up',mode:'source_link',task_details:details},{publication:{observed_at:'2026-10-16T00:00:00Z',partial:true}},uuid(60));
 assert.equal(created.assignee_id,details.assignee_id);assert.equal(created.status,'todo');assert.deepEqual(created.sort_order,['end of',uuid(1),uuid(40)]);assert.equal(created.priority,'p1');assert.equal(created.due_date.toISOString(),'2026-10-20T00:00:00.000Z');assert.match(created.description,/Review proposal/);assert.ok(created.description.includes('/apps/source/transfer/'+uuid(60)));assert.equal(created.source_message_id,undefined);assert.equal(created.org_id,caller.org_id);assert.equal(rulesStartedFor,1,'the new task starts the task rules');
});

test('both status interfaces require current source access after a successful original commit',async()=>{
 const f=fixture(),review=await f.service.review(f.caller,f.input),request_id=uuid(80);
 const created=await f.service.commit(f.caller,{...f.input,request_id,review_digest:review.review_digest});f.revokeSource();
 await assert.rejects(f.service.status(f.caller,request_id),/SOURCE_DENIED/);
 await assert.rejects(f.service.statusWithSource(f.caller,request_id),/SOURCE_DENIED/);assert.equal(f.writes,1);
 f.restoreSource();assert.equal((await f.service.status(f.caller,request_id)).destination_id,created.destination_id);assert.equal(f.writes,1);
});


test('destination revision changes require fresh review; own writes and exact replay retain the reviewed intent',async()=>{
 const f=fixture(true),review=await f.service.review(f.caller,f.input);
 assert.deepEqual(review.destination_state,{has_local_edits:false});
 f.changeDestination();
 await assert.rejects(f.service.commit(f.caller,{...f.input,request_id:uuid(90),review_digest:review.review_digest}),isReviewChanged);
 assert.equal(f.writes,0);
 const fresh=await f.service.review(f.caller,f.input);
 assert.notEqual(fresh.review_digest,review.review_digest);
 assert.deepEqual(fresh.destination_state,{has_local_edits:true});
 const intent={...f.input,request_id:uuid(90),review_digest:fresh.review_digest};
 const created=await f.service.commit(f.caller,intent);assert.equal(f.writes,1);
 f.changeDestination();const reads=f.stateReads;
 assert.equal((await f.service.commit(f.caller,intent)).destination_id,created.destination_id);
 assert.equal(f.stateReads,reads,'replay does not mutate or reinterpret current destination state');
 assert.equal(f.writes,1);
});

test('destinations without a revision port keep their original public review shape',async()=>{
 const f=fixture(),review=await f.service.review(f.caller,f.input);
 const c=f.caller,s=f.snapshot();
 assert.equal(review.review_digest,appIntegrationSourceDigest(['deft.app_integration_destination_review.v1',c.org_id,c.user_id,c.kind,c.principal_id,f.input,{publication:s.publication,authority_identity:s.authority.identity,resource:s.resource},{version:1}]));
 assert.equal(Object.hasOwn(review,'destination_state'),false);
 assert.equal(Object.hasOwn(review.audience,'legacy_identity'),false);
 assert.equal(f.stateReads,0);
});

test('a waiting task approval signed with legacy_identity commits while unchanged, while a destination without legacy_identity refuses old approvals',async()=>{
 let currentVersion=2,legacyVersion=1,writes=0;
 const receipts=new Map<string,any>();
 const caller={org_id:uuid(1),user_id:uuid(2),kind:'human' as const,principal_id:uuid(3)};
 const source={installation_id:uuid(4),account_ref:'account_one',store_key:'inbox',ref:{resource_key:'message',record_id:uuid(5),content_digest:'sha256:'+'a'.repeat(64)}};
 const snapshot=()=>({caller,purpose:'transfer',publication:{target:{...source,resource_binding_id:uuid(6),projection_id:uuid(7)},checkpoint_id:uuid(8),generation:1,cursor_sequence:1,projection_revision:'r1',applied_sequence:1,payload_digest:'sha256:'+'b'.repeat(64),observed_at:'2026-10-11T00:00:00Z',partial:true},authority:{identity:'grant1',expires_at:2000},resource:{record_id:source.ref.record_id,content_digest:source.ref.content_digest},presentation:{plain_text:'Observed source body'}});
 const service=createAppIntegrationDestination<any>({clock:()=>1000,transaction:async fn=>fn({}),source:{resolve:async()=>snapshot().publication.target,read:async()=>snapshot() as any,guard:async()=>{}},audience:async(_tx,_c,dest)=>dest.kind==='task'?{identity:{project:dest.project_id,readers:[currentVersion]},legacy_identity:{project:dest.project_id,members:[legacyVersion]},visibility:'space',label:'Project members',member_count:4}:{identity:{space:dest.space_id,readers:[currentVersion]},visibility:'space',label:'Everyone who can open this room',member_count:4},receipt:async(_tx,c,id)=>receipts.get(c.user_id+id)??null,reserve:async(_tx,c,input)=>{const k=c.user_id+input.request_id;if(receipts.has(k))return false;receipts.set(k,{...input});return true;},create:async(_tx,_c,value)=>{writes++;return {destination_kind:value.destination.kind,destination_id:uuid(9),destination_url:'/'+value.destination.kind,replayed:false};},visibleResult:async()=>{},complete:async(_tx,c,id,result)=>{receipts.set(c.user_id+id,{...receipts.get(c.user_id+id),result});}});
 const taskInput={source,destination:{kind:'task' as const,project_id:uuid(40)},title:'Reviewed task',mode:'source_link' as const};
 const chatInput={source,destination:{kind:'chat' as const,space_id:uuid(30)},title:'Reviewed chat',mode:'source_link' as const};
 const s=snapshot();
 const legacyTaskDigest=appIntegrationSourceDigest(['deft.app_integration_destination_review.v1',caller.org_id,caller.user_id,caller.kind,caller.principal_id,taskInput,{publication:s.publication,authority_identity:s.authority.identity,resource:s.resource},{project:uuid(40),members:[1]}]);
 const freshTaskReview=await service.review(caller,taskInput);
 assert.notEqual(freshTaskReview.review_digest,legacyTaskDigest);
 assert.equal(Object.hasOwn(freshTaskReview.audience,'legacy_identity'),false);
 await service.commit(caller,{...taskInput,request_id:uuid(11),review_digest:legacyTaskDigest});
 assert.equal(writes,1);
 legacyVersion=99;
 await assert.rejects(service.commit(caller,{...taskInput,request_id:uuid(12),review_digest:legacyTaskDigest}),isReviewChanged);
 assert.equal(writes,1);

 // Public chat room returns no legacy_identity: a waiting old approval is refused and writes nothing, while a fresh one commits.
 const legacyChatDigest=appIntegrationSourceDigest(['deft.app_integration_destination_review.v1',caller.org_id,caller.user_id,caller.kind,caller.principal_id,chatInput,{publication:s.publication,authority_identity:s.authority.identity,resource:s.resource},{space:uuid(30),members:[currentVersion]}]);
 await assert.rejects(service.commit(caller,{...chatInput,request_id:uuid(13),review_digest:legacyChatDigest}),isReviewChanged);
 assert.equal(writes,1);
 const freshChatReview=await service.review(caller,chatInput);
 await service.commit(caller,{...chatInput,request_id:uuid(14),review_digest:freshChatReview.review_digest});
 assert.equal(writes,2);
});
