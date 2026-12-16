import {randomUUID,createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {assertNotPaused} from './paused-start.js';
import {AppError} from './app-errors.js';
import {AppDataRuntimeRequestSchema,AppDataRuntimeAuthorityRequestSchema,AppDataRuntimeAuthorityResultSchema,canonicalAppDataJson,type AppDataRuntimeRequest} from '@deft/app-kit/core';
import type {AppIntegrationSourceCaller,AppIntegrationSourceAuthority} from './app-integration-source.js';
import type {AppIntegrationSourcePurpose,AppIntegrationSourceTarget} from '../../../../packages/app-kit/src/app-integration-source.js';
export type AppIntegrationAccountScope=Readonly<{installation_id:string;account_ref:string;store_key:string}>;
export type AppIntegrationCurrentAccount=AppIntegrationSourceAuthority&Readonly<{resource_binding_id:string;resource_key:string;
 scope:AppDataRuntimeRequest['scope'];connection:AppDataRuntimeRequest['connection'];authority:AppDataRuntimeRequest['authority'];profile:unknown;transport_digest?:string}>;
export type AppIntegrationInvocation=Readonly<{caller:AppIntegrationSourceCaller;target:AppIntegrationAccountScope;purpose:AppIntegrationSourcePurpose;
 identity:string;authority_expires_at:number;context:ReturnType<typeof AppDataRuntimeAuthorityRequestSchema.parse>;state:'inflight'|'completed'|'indeterminate'}>;
export interface AppIntegrationDataGatewayPorts<Tx>{
 /** Concrete principal/policy authority must bind actual token version, private
  * DM or enabled capture policy revision; no caller is accepted from Runtime. */
 account(caller:AppIntegrationSourceCaller,target:AppIntegrationAccountScope,purpose:AppIntegrationSourcePurpose,tx?:Tx,phase?:'journal'):Promise<AppIntegrationCurrentAccount>;
 journal:{begin(row:AppIntegrationInvocation):Promise<boolean>;read(id:string):Promise<AppIntegrationInvocation|null>;
  finish(id:string,state:'completed'|'indeterminate',original:AppIntegrationInvocation,deadline:number):Promise<boolean|void>};
 /** Optional credential-only entry check; never replaces current account authority or final authenticate. */
 preauthenticate?(scope:AppDataRuntimeRequest['scope'],authorization:string|undefined):Promise<void>;
 reviewTransport?(account:AppIntegrationCurrentAccount):Promise<string>;
 authenticate(scope:AppDataRuntimeRequest['scope'],authorization:string|undefined,pin?:string):Promise<void>;
 transport(account:AppIntegrationCurrentAccount|((tx:Tx)=>Promise<AppIntegrationCurrentAccount>),request:AppDataRuntimeRequest,signal:AbortSignal,
  boundary?:{verify(account:AppIntegrationCurrentAccount,pin:string):void;check(locked?:AppIntegrationInvocation|null):Promise<void>;sending():void}):Promise<{result?:{request_id:string;operation:string;input_digest:string;outcome:string}}>;clock?:()=>number;
}
const denied=()=>new Error('APP_INTEGRATION_DATA_ACCESS_DENIED');
const stale=()=>new AppError('Integration admission changed','APP_STALE',409);
const uncertain=()=>new AppError('Integration dispatch unconfirmed','APP_RUNTIME_UNAVAILABLE',503,{outcome:'indeterminate',retryable:false});
const digest=(value:unknown)=>'sha256:'+createHash('sha256').update(canonicalAppDataJson(value)).digest('hex');
/** Existing public data protocol with a separate metadata-only retained actor
 * journal. No browser SID, new provider executor or content in the journal. */
export function createAppIntegrationDataGateway<Tx>(ports:AppIntegrationDataGatewayPorts<Tx>){
 const now=ports.clock??Date.now;
 async function currentAccount(caller:AppIntegrationSourceCaller,target:AppIntegrationAccountScope,purpose:AppIntegrationSourcePurpose,tx?:Tx){
  const account=await ports.account(caller,target,purpose,tx);
  return validateAccount(account,caller,target);
 }
 function validateAccount(account:AppIntegrationCurrentAccount,caller:AppIntegrationSourceCaller,target:AppIntegrationAccountScope){
  if(!account.identity||!Number.isFinite(account.expires_at)||account.expires_at<=now()
   ||account.scope.org_id!==caller.org_id||account.scope.owner_user_id!==caller.user_id
   ||account.scope.installation_id!==target.installation_id||account.connection.account_ref!==target.account_ref)throw denied();return account;
 }
 // Per-process only, lost on restart and not shared across instances.
 // Fixed storage per gateway: 1024 UUIDs and deadlines, 24 KiB total.
 // Infinity reserves an active slot even if a provider outlives its deadline.
 const deadlines=new Float64Array(1024);
 const ids=Buffer.alloc(deadlines.length*16);
 function reserve(id:string){
  const key=Buffer.from(id.replaceAll('-',''),'hex'),time=now();
  let slot=-1;
  for(let i=0;i<deadlines.length;i++){
   if(deadlines[i]!<=time){if(slot<0)slot=i;continue;}
   if(ids.compare(key,0,16,i*16,i*16+16)===0)throw uncertain();
  }
  if(slot<0)throw new AppError('Integration dispatch capacity reached','APP_RUNTIME_UNAVAILABLE',503,{reason:'dispatch_capacity',retryable:true});
  key.copy(ids,slot*16);
  deadlines[slot]=Infinity;
  return slot;
 }
 const proofJournal:typeof ports.journal & {
  withProof?<T>(id:string,work:(tx:Tx,locked:AppIntegrationInvocation|null,review:(account:AppIntegrationCurrentAccount)=>Promise<string>)=>Promise<T>):Promise<T>;
 }=ports.journal;
 async function dataAccount(caller:AppIntegrationSourceCaller,target:AppIntegrationAccountScope,purpose:AppIntegrationSourcePurpose,tx?:Tx){
  const account=structuredClone(await ports.account(caller,target,purpose,tx,tx?'journal':undefined));
  checkTime(account.expires_at);
  return validateAccount(account,caller,target);
 }
 function checkTime(deadline:number){
  if(!Number.isFinite(deadline)||!(deadline>now()))throw ports.reviewTransport?stale():denied();
 }
 async function retained(id:string,original?:AppIntegrationInvocation){
  const row=structuredClone(await ports.journal.read(id));
  if(!row||row.state!=='inflight'||row.context.request_id!==id||original&&!isDeepStrictEqual(original,row))throw ports.reviewTransport?stale():denied();
  checkTime(Math.min(Date.parse(row.context.expires_at),row.authority_expires_at));
  return row;
 }
 // Only the journal stores this commitment. Public envelopes and the account
 // identity used by projections and tools remain independent of transport.
 async function admission(account:AppIntegrationCurrentAccount,row:Omit<AppIntegrationInvocation,'identity'|'state'>){
  const pin=ports.reviewTransport?await ports.reviewTransport(account):account.transport_digest;
  return commitment(account,row,pin);
 }
 function commitment(account:AppIntegrationCurrentAccount,row:Omit<AppIntegrationInvocation,'identity'|'state'>,pin:string|undefined){
  if(ports.reviewTransport&&!pin)throw stale();
  checkTime(Math.min(account.expires_at,row.authority_expires_at,Date.parse(row.context.expires_at)));
  return {pin,identity:pin?digest({principal:account.identity,pin,caller:JSON.parse(JSON.stringify(row.caller)),target:row.target,purpose:row.purpose,
   authority_expires_at:row.authority_expires_at,context:row.context}):account.identity};
 }
 async function same(row:AppIntegrationInvocation){
  const account=await dataAccount(row.caller,row.target,row.purpose);
  const {identity,pin}=await admission(account,row);
  match(row,account,identity);
  return {account,pin};
 }
 function match(row:AppIntegrationInvocation,account:AppIntegrationCurrentAccount,identity:string){
  if(identity!==row.identity||!isDeepStrictEqual(account.scope,row.context.scope)||!isDeepStrictEqual(account.connection,row.context.connection)
   ||!isDeepStrictEqual(account.authority,row.context.authority))throw ports.reviewTransport?stale():denied();
 }
 return Object.freeze({currentAccount,
  async current(caller:AppIntegrationSourceCaller,target:AppIntegrationAccountScope,purpose:AppIntegrationSourcePurpose){
   const account=await currentAccount(caller,target,purpose);return {identity:account.identity,expires_at:account.expires_at};},
  async mint(caller:AppIntegrationSourceCaller,target:AppIntegrationSourceTarget,purpose:AppIntegrationSourcePurpose,
   operation:AppDataRuntimeRequest['operation'],input:Record<string,unknown>,max_ms=5000){
   assertNotPaused('an App integration invocation');
   if(!Number.isSafeInteger(max_ms)||max_ms<1||max_ms>30000)throw denied();
   // This shared source gateway discloses one observed presentation only.
   // Draft/triage/Send tool admissions use their independent operation grants.
   if((purpose==='notification_projection')!==(caller.kind==='notification_policy')||purpose==='notification_projection'&&operation!=='resource_read_metadata'||!['resource_read_presentation','resource_read_metadata'].includes(operation)||input.store_key!==target.store_key||input.resource_key!==target.ref.resource_key
    ||input.record_id!==target.ref.record_id||input.content_digest!==target.ref.content_digest)throw denied();
   const account=await dataAccount(caller,target,purpose);
   if(account.resource_binding_id!==target.resource_binding_id)throw denied();
   const request=AppDataRuntimeRequestSchema.parse({schema_version:'deft.app_data_runtime.v1',request_id:randomUUID(),scope:account.scope,
    connection:account.connection,authority:account.authority,operation,input,expires_at:new Date(Math.min(now()+max_ms,account.expires_at)).toISOString()});
   const {input:discard,...envelope}=request;void discard;
   const context=AppDataRuntimeAuthorityRequestSchema.parse({...envelope,schema_version:'deft.app_data_authority.v1',input_digest:digest({operation,input})});
   const scope={installation_id:target.installation_id,account_ref:target.account_ref,store_key:target.store_key};
   const row=structuredClone({caller,target:scope,purpose,authority_expires_at:account.expires_at,context});
   const {identity}=await admission(account,row);
   if(!await ports.journal.begin({...row,identity,state:'inflight'}))throw denied();
   checkTime(Date.parse(request.expires_at));
   return request;
  },
  async dispatch(request:AppDataRuntimeRequest,signal?:AbortSignal){
   assertNotPaused('an App integration invocation');
   const parsed=AppDataRuntimeRequestSchema.parse(request),row=await retained(parsed.request_id);
   const {input:discard,...envelope}=parsed;void discard;
   if(!isDeepStrictEqual(row.context,{...envelope,schema_version:'deft.app_data_authority.v1',input_digest:digest({operation:parsed.operation,input:parsed.input})}))throw denied();
   const id=parsed.request_id;
   signal?.throwIfAborted();
   const expires=Date.parse(parsed.expires_at),slot=reserve(id);
   const controller=new AbortController(),abort=()=>controller.abort(signal?.reason);signal?.addEventListener('abort',abort,{once:true});
   const timer=setTimeout(()=>controller.abort(),Math.max(1,expires-now()));
   let sent=false,deadline=Math.min(row.authority_expires_at,Date.parse(parsed.expires_at));
   const live=()=>{checkTime(deadline);controller.signal.throwIfAborted();};
   try{
    // Resolve once, after the journal wait. The selected runtime's proof
    // must open the original mint commitment before serialization.
    const resolve=async(tx:Tx)=>{
     const account=await dataAccount(row.caller,row.target,row.purpose,tx);
     deadline=Math.min(deadline,account.expires_at);
     live();
     return {...account,expires_at:deadline};
    };
    const account=ports.reviewTransport?resolve:(await same(row)).account;
    if(typeof account!=='function')deadline=Math.min(deadline,account.expires_at);
    live();
    // Legacy transports have no send hook. Treat entry as a possible send.
    sent=!ports.reviewTransport;
    const reply=await ports.transport(typeof account==='function'?account:{...account,expires_at:deadline},parsed,controller.signal,{
     verify:(current,pin)=>match(row,current,commitment(current,row,pin).identity),
     check:async(locked?:AppIntegrationInvocation|null)=>{
      if(locked===undefined)await retained(id,row);
      else if(!isDeepStrictEqual(locked,row))throw stale();
      live();
     },sending:()=>{live();sent=true;}
    });
    live();
    if(!sent||!reply.result||reply.result.request_id!==id||reply.result.operation!==parsed.operation
     ||reply.result.input_digest!==row.context.input_digest||!['completed','conflict','not_found'].includes(reply.result.outcome))throw uncertain();
    await retained(id,row);
    const final=await same(row);
    deadline=Math.min(deadline,final.account.expires_at);
    live();
    if(await ports.journal.finish(id,'completed',row,deadline)!==true)throw uncertain();
    live();
    return reply;
   }catch(error){
    try{await ports.journal.finish(id,'indeterminate',row,deadline);}catch{/* Never replace the dispatch outcome with a cleanup error. */}
    if(sent)throw uncertain();
    throw error;
   }finally{deadlines[slot]=sent?expires:0;clearTimeout(timer);signal?.removeEventListener('abort',abort);}
  },
  async callback(raw:unknown,authorization:string|undefined){const input=AppDataRuntimeAuthorityRequestSchema.parse(raw);
   if(ports.preauthenticate)await ports.preauthenticate(input.scope,authorization);else await ports.authenticate(input.scope,authorization);
   const row=await retained(input.request_id);
   if(!isDeepStrictEqual(row.context,input))throw denied();const {account,pin}=await same(row);
   await retained(input.request_id,row);await ports.authenticate(input.scope,authorization,pin);
   // A transport-bound callback requires a lock spanning the final proof.
   // Credential-only fixtures retain their original ordered port checks.
   if((ports.reviewTransport||pin)&&!proofJournal.withProof)throw stale();
   let live:AppIntegrationCurrentAccount;
   if(proofJournal.withProof)live=await proofJournal.withProof(input.request_id,async(tx,locked,review)=>{
    if(!isDeepStrictEqual(locked,row))throw stale();
    checkTime(Math.min(Date.parse(input.expires_at),account.expires_at,row.authority_expires_at));
    const current=structuredClone(await ports.account(row.caller,row.target,row.purpose,tx,'journal'));
    if(current.identity!==account.identity||!isDeepStrictEqual(current.scope,input.scope)
     ||!isDeepStrictEqual(current.connection,input.connection)||!isDeepStrictEqual(current.authority,input.authority)
     ||await review(current)!==pin)throw stale();
    return current;
   });
   else{
    live=(await same(row)).account;
    await retained(input.request_id,row);
   }
   const deadline=Math.min(Date.parse(input.expires_at),account.expires_at,live.expires_at,row.authority_expires_at);
   checkTime(deadline);
   if(live.transport_digest!==account.transport_digest||account.identity!==live.identity||!isDeepStrictEqual(row.context,input))throw denied();
   return AppDataRuntimeAuthorityResultSchema.parse({...input,allowed:true,expires_at:new Date(deadline).toISOString()});
  }
 });
}
