'use client';
import {appConsentDeadline} from '../../../../../../packages/app-kit/src/consent-lifetime';
import {useEffect,useState} from 'react';import {api} from '@/lib/api';import {boundedConfirmationJson} from '@/lib/app-experience-action-confirmation';
import {AppRequestNotice} from '../app-request-notice';
import {experienceAuthorityResponse} from '@/lib/app-experience-connection';
import {AppDataContextSchema} from '../../../../../../packages/app-kit/src/app-data';
type Account={installation_id:string;account_ref:string;store_key:string};type Op='read'|'draft'|'triage'|'send';
type Grant={id:string;revision:number;principal_kind:'defty'|'personal_mcp';principal_id:string;operations:Op[];expires_at:string};
type Context={schema_version:'deft.app_integration_permissions.v1';resource_binding_id:string;principals:{kind:Grant['principal_kind'];id:string;name:string}[];grants:Grant[]};
const ops:Op[]=['read','draft','triage','send'];const uuid=/^[a-f0-9-]{36}$/iu;
/** A fresh Defty delegation defaults to read-only access; write operations are
 * explicit opt-ins. Other principals start with nothing granted. */
export function defaultIntegrationOperations(principalKey:string):Op[]{return principalKey.startsWith('defty:')?['read']:[];}
function parseContext(raw:unknown):Context{const row=raw as Context;if(!row||row.schema_version!=='deft.app_integration_permissions.v1'||!uuid.test(row.resource_binding_id)||!Array.isArray(row.principals)||row.principals.length>101||!Array.isArray(row.grants)||row.grants.length>101||row.principals.some(p=>!p||!['defty','personal_mcp'].includes(p.kind)||!uuid.test(p.id)||typeof p.name!=='string'||p.name.length>512)||row.grants.some(g=>!g||!uuid.test(g.id)||!Number.isInteger(g.revision)||g.revision<1||!uuid.test(g.principal_id)||!['defty','personal_mcp'].includes(g.principal_kind)||!Array.isArray(g.operations)||!g.operations.length||g.operations.length>4||new Set(g.operations).size!==g.operations.length||g.operations.some(op=>!ops.includes(op))||!Number.isFinite(Date.parse(g.expires_at))))throw Error();return row;}
export function IntegrationAccessSettings({account,current,signal}:{account:Account;current:()=>boolean;signal:AbortSignal}){
 const [context,setContext]=useState<Context>(),[principal,setPrincipal]=useState(''),[operations,setOperations]=useState<Op[]>([]),[days,setDays]=useState(7),[notification,setNotification]=useState<{enabled:boolean;revision:number}>(),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const request=async(path:string,input:unknown)=>{signal.throwIfAborted();if(!current())throw Error();const value=await boundedConfirmationJson(await api.fetch(path,{method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(input)}));signal.throwIfAborted();if(!current())throw Error();return value;};
 const reload=async()=>{const [raw,setting]=await Promise.all([request('/api/app-integrations/permissions/context',account),request('/api/app-integrations/notifications/settings/read',account)]);const parsed=parseContext(raw),n=setting as {enabled:boolean;revision:number};if(typeof n.enabled!=='boolean'||!Number.isInteger(n.revision)||n.revision<0)throw Error();setContext(parsed);setNotification(n);};
 useEffect(()=>{let active=true;void reload().catch(()=>{if(active&&!signal.aborted)setNotice('Account permissions are unavailable.');});return()=>{active=false;};},[account,current,signal]);
 const selected=context?.principals.find(p=>p.kind+':'+p.id===principal),grant=context?.grants.find(g=>g.principal_kind===selected?.kind&&g.principal_id===selected.id);
 useEffect(()=>{setOperations(grant?.operations??defaultIntegrationOperations(principal));},[principal,grant]);
 const run=async(fn:()=>Promise<unknown>)=>{if(busy||!current())return;setBusy(true);setNotice('');try{await fn();await reload();setNotice('Account settings saved.');}catch{setNotice('Settings changed or are unavailable. Reopen account settings before trying again.');}finally{setBusy(false);}};
 return <section className="space-y-4 rounded-xl bg-[var(--surface-container-low)] p-4 text-sm" aria-label="Account automation permissions">
  <h3 className="font-medium">Notifications and assistant access</h3>
  <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={notification?.enabled??false} disabled={!notification||busy||!current()} onChange={event=>{const enabled=event.target.checked;void run(()=>request('/api/app-integrations/notifications/settings',{...account,enabled,expected_revision:notification!.revision}));}}/>Notify me about unread messages</label>
  <p className="text-xs text-[var(--muted)]">Notifications start off and show no message content.</p>
  <label className="block text-xs">Assistant or connected tool<select className="deft-input mt-1 block max-w-full" value={principal} disabled={!context||busy} onChange={event=>setPrincipal(event.target.value)}><option value="">Choose recipient</option>{context?.principals.map(p=><option key={p.kind+':'+p.id} value={p.kind+':'+p.id}>{p.name}</option>)}</select></label>
  {selected&&<><div className="flex flex-wrap gap-4">{ops.map(op=><label key={op} className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={operations.includes(op)} disabled={busy} onChange={event=>setOperations(value=>event.target.checked?[...value,op]:value.filter(item=>item!==op))}/>{op==='read'?'Read':op==='draft'?'Draft':op==='triage'?'Organize':'Send'}</label>)}</div>
   <p className="text-xs text-[var(--muted)]">Permissions apply only to this connected account. Send always requires review of the exact prepared message.</p>
   <label className="flex min-h-11 items-center gap-2 text-xs">Expires in<select className="deft-input w-auto!" value={days} disabled={busy} onChange={event=>setDays(Number(event.target.value))}>{[1,7,30].map(day=><option key={day} value={day}>{day} {day===1?'day':'days'}</option>)}</select></label>
   {grant&&<p className="text-xs text-[var(--muted)]">Current permission expires {new Date(grant.expires_at).toLocaleString()}.</p>}
   <div className="flex flex-wrap gap-3"><button type="button" className="deft-btn deft-btn-secondary" disabled={busy||!operations.length||!current()} onClick={()=>void run(()=>request('/api/app-integration-tools/grants',{...account,resource_binding_id:context!.resource_binding_id,principal_kind:selected.kind,principal_id:selected.id,operations,expires_at:new Date(Date.now()+days*86400000).toISOString(),expected_revision:grant?.revision??0}))}>Save selected permissions</button>{grant&&<button type="button" className="deft-btn deft-btn-secondary" disabled={busy||!current()} onClick={()=>void run(()=>request('/api/app-integration-tools/grants/'+grant.id+'/revoke',{expected_revision:grant.revision}))}>Revoke access</button>}</div>
  </>}
  {notice&&<p role="status" className="text-xs text-[var(--muted)]">{notice}</p>}
 </section>;
}
/** The target comes from the native account settings selection. The real data
 * context supplies the account ref; the UI never supplies a principal. */
export function CurrentIntegrationAccessSettings({installationId,targetKey,storeKeys,scopeKey}:{installationId:string;targetKey:string;storeKeys:readonly string[];scopeKey:string}){
 const [state,setState]=useState<'loading'|'denied'|'unavailable'|'ready'>('loading'),[retry,setRetry]=useState(0);
 const [value,setValue]=useState<{account:Account;current:()=>boolean;signal:AbortSignal}>();
 useEffect(()=>{const abort=new AbortController();setValue(undefined);void api.fetch('/api/app-data/installations/'+encodeURIComponent(installationId)+'/context?target_key='+encodeURIComponent(targetKey),{signal:abort.signal,cache:'no-store'}).then(async response=>{
   if(experienceAuthorityResponse(response)==='denied'){
    if(!abort.signal.aborted)setState('denied');
    return;
   }
   const context=AppDataContextSchema.parse(await boundedConfirmationJson(response)),target=context.targets[0],stores=target?.stores.filter(s=>storeKeys.includes(s.declaration.key)&&s.declaration.source_projection&&s.consent&&appConsentDeadline(s.consent.expires_at,s.consent.consent_lifetime)>Date.now());if(abort.signal.aborted)return;
   if(context.installation_id!==installationId||target&&target.target_key!==targetKey)throw Error();
   if(context.targets.length!==1||!target||stores?.length!==1){setState('denied');return;}
   setState('ready');setValue({account:{installation_id:installationId,account_ref:target.account.account_ref,store_key:stores[0]!.declaration.key},current:()=>!abort.signal.aborted,signal:abort.signal});}).catch(()=>{if(!abort.signal.aborted)setState('unavailable');});
  return()=>abort.abort();
 },[installationId,targetKey,storeKeys,scopeKey,retry]);
 if(state==='unavailable')return <AppRequestNotice message="Account permissions are unavailable." action={
  <button type="button" className="deft-btn deft-btn-secondary" onClick={()=>setRetry(n=>n+1)}>Retry</button>}/>;
 if(state==='loading')return null;
 return value?<IntegrationAccessSettings {...value}/>:<p role="status" className="text-xs text-[var(--muted)]">Review account access to manage notifications and assistant permissions.</p>;
}
