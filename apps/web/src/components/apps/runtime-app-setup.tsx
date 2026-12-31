'use client';
import { useEffect, useRef, useState } from 'react';
import { api, isSameWebSession } from '@/lib/api';
import { isSignedInStill } from '@/lib/session-writer';
import { useAuth } from '@/lib/auth-context';
import { type AppInstallation } from '@/lib/apps';
import { AppRequestError, readAppRequestError, appRequestFailureMessage } from '@/lib/app-request-error';
import { parseRuntimeSetupContext, parseRuntimeSetupTargets, type RuntimeSetupTarget, runtimeSetupWebDeadline, type RuntimeSetupContext, type RuntimeSetupRequest } from '@/lib/app-runtime-setup';
import { PrivateSyncClosure } from './private-sync-closure';
type Review = { owner_resource_binding_id?:string; schema_version:'deft.app_runtime_management_review.v1';org_id:string;installation_id:string;app_version_id:string;
  grant_snapshot_id:string;grant_snapshot_digest:string;package_digest:string;lifecycle_epoch:number;grant_epoch:number;
  operator_user_id:string;action_key:string;operation_name:string;contract_digest:string;review_digest:string;
  host_policy:{risk_class:string;review_requirement:string;review_scope:string;retry_class:string;retention_class:string} };
type Credential = { session_id:string;session_token:string;expires_at:string };
const tap={minHeight:44};
const sha=(x:unknown)=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const uuid=(x:unknown)=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x);
async function json(r:Response):Promise<unknown>{if(!r.ok)throw await readAppRequestError(r,'Runtime setup is unavailable.');const text=await r.text();if(text.length>65536)throw new Error('Runtime setup response is too large.');return JSON.parse(text);}
export function RuntimeAppSetup({app}:{app:AppInstallation}){
  const {sessionCacheScope,user}=useAuth();
  if(!sessionCacheScope||!user||app.state!=='active'||app.manifest.schema_version!=='7'||!app.manifest.runtime_actions.length)return null;
  return <TargetWorkspace key={`${sessionCacheScope}/${app.id}/${app.version_id}/${app.lifecycle_epoch}/${app.grant_epoch}`} app={app} operatorId={user.id}/>;
}
function TargetWorkspace({app,operatorId}:{app:AppInstallation;operatorId:string}){
  const [targets,setTargets]=useState<RuntimeSetupTarget[]>([]),[target,setTarget]=useState<RuntimeSetupTarget|null>(null);
  const [catalogLoading,setCatalogLoading]=useState(true),[catalogError,setCatalogError]=useState<string|null>(null),[catalogReload,setCatalogReload]=useState(0);
  useEffect(()=>{let active=true;const controller=new AbortController(),token=api.getAccessToken();setCatalogLoading(true);setCatalogError(null);
    const timer=setTimeout(()=>controller.abort(),15_000);
    void api.fetch(`/api/apps/blob/composition/${encodeURIComponent(app.id)}/runtime/targets?app_version_id=${encodeURIComponent(app.version_id)}`,{signal:controller.signal,cache:'no-store'})
      .then(json).then(value=>{const catalog=parseRuntimeSetupTargets(value);if(!catalog||catalog.installation_id!==app.id||catalog.app_version_id!==app.version_id)throw new AppRequestError('Account target list changed. Reload targets.','APP_TARGET_CATALOG_CHANGED');if(active&&!controller.signal.aborted&&isSignedInStill(token))setTargets(catalog.targets);}).catch(error=>{
        if(!active||!isSignedInStill(token))return;
        setCatalogError(appRequestFailureMessage(error,'Account targets could not be checked. Reload targets.'));
      }).finally(()=>{clearTimeout(timer);if(active&&isSignedInStill(token))setCatalogLoading(false);});
    return()=>{active=false;clearTimeout(timer);controller.abort();};
  },[app.id,app.version_id,catalogReload]);
  return <>{catalogLoading?<p role="status">Checking available accounts…</p>:catalogError?<p role="alert">{catalogError} <button type="button" className="deft-btn deft-btn-secondary" onClick={()=>setCatalogReload(n=>n+1)}>Check accounts again</button></p>:targets.length===0?<p className="text-xs">No additional accounts are available for these actions.</p>:null}<label className="mt-3 block text-sm">Account for these actions<select aria-label="Account for these actions" disabled={catalogLoading||!!catalogError} className="deft-input mt-2 block min-w-0 max-w-full sm:max-w-lg" value={target?.resource_binding_id??''} onChange={event=>setTarget(targets.find(row=>row.resource_binding_id===event.target.value)??null)}>
    <option value="">Default account</option>{targets.map(row=><option key={row.resource_binding_id} value={row.resource_binding_id}>{row.target_key.replaceAll('_',' ')} / {row.resource_key}</option>)}
  </select></label>{!catalogLoading&&!catalogError&&<Workspace key={target?.resource_binding_id??'primary'} app={app} operatorId={operatorId} target={target}/>}</>;

}
function Workspace({app,operatorId,target}:{app:AppInstallation;operatorId:string;target:RuntimeSetupTarget|null}){
  const [context,setContext]=useState<RuntimeSetupContext|null>(null),[review,setReview]=useState<{value:Review;request:RuntimeSetupRequest}|null>(null);
  const [credential,setCredential]=useState<Credential|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null);
  const sessionAnchor=useRef(api.getAccessToken());
  const generation=useRef(0),pending=useRef<AbortController|null>(null),credentialDeadline=useRef(0),expiryTimer=useRef<ReturnType<typeof setTimeout>|null>(null),scheduleExpiryRef=useRef<(()=>void)|null>(null);
  const base='/api/apps/blob/composition/runtime';
  const clearExpiryTimer=()=>{if(expiryTimer.current!==null){clearTimeout(expiryTimer.current);expiryTimer.current=null;}};
  const clear=()=>{generation.current++;pending.current?.abort();credentialDeadline.current=0;clearExpiryTimer();setCredential(null);setReview(null);setContext(null);setBusy(false);setError(null);setNotice(null);};
  const begin=()=>{pending.current?.abort();const controller=new AbortController();pending.current=controller;return {id:++generation.current,controller,token:api.getAccessToken()};};
  const current=(s:ReturnType<typeof begin>)=>s.id===generation.current&&!s.controller.signal.aborted&&!document.hidden
    &&isSameWebSession(s.token,localStorage.getItem('deft-access-token'))&&runtimeSetupWebDeadline(localStorage.getItem('deft-access-token'))>Date.now();
  const fetchContext=async(signal:AbortSignal)=>{
    const body=parseRuntimeSetupContext(await json(await api.fetch(`/api/apps/blob/composition/${encodeURIComponent(app.id)}/runtime/context?app_version_id=${encodeURIComponent(app.version_id)}${target?'&owner_resource_binding_id='+encodeURIComponent(target.resource_binding_id):''}`,{signal,cache:'no-store'})));
    if(!body||body.target?.resource_binding_id!==target?.resource_binding_id||body.target?.target_key!==target?.target_key||body.target?.resource_key!==target?.resource_key||body.installation_id!==app.id||body.app_version_id!==app.version_id||body.package_digest!==app.package_digest||body.lifecycle_epoch!==app.lifecycle_epoch||body.grant_epoch!==app.grant_epoch||body.operator_user_id!==operatorId)throw new Error('The App or operator changed. Refresh Apps before setup.');
    return body;
  };
  const load=async()=>{if(document.hidden)return;const s=begin();setBusy(true);setError(null);
    try{const body=await fetchContext(s.controller.signal);if(current(s))setContext(body);}catch(e){if(current(s))setError(e instanceof Error?e.message:'Runtime setup unavailable.');}finally{if(current(s))setBusy(false);}};
  useEffect(()=>{
    const checkDeadline=()=>{
      clearExpiryTimer();
      const now=Date.now();
      const storedToken=localStorage.getItem('deft-access-token');
      const webDeadline=runtimeSetupWebDeadline(storedToken);
      if(!isSameWebSession(sessionAnchor.current,storedToken)||webDeadline<=now){clear();return;}
      if(credentialDeadline.current&&credentialDeadline.current<=now){
        credentialDeadline.current=0;
        setCredential(null);
        setNotice('The operator credential expired. Issue a new one explicitly when needed.');
      }
      const next=credentialDeadline.current?Math.min(webDeadline,credentialDeadline.current):webDeadline;
      if(Number.isFinite(next)){
        // Clamp delay to safe 32-bit signed integer range so long sessions re-arm cleanly.
        expiryTimer.current=setTimeout(checkDeadline,Math.min(Math.max(next-now,0),2_147_483_647));
      }
    };
    scheduleExpiryRef.current=checkDeadline;
    void load();
    checkDeadline();
    const hidden=()=>{if(document.hidden)clear();else{checkDeadline();void load();}};
    const storage=(event:StorageEvent)=>{if(['deft-access-token','deft-refresh-token'].includes(event.key||''))clear();};
    document.addEventListener('visibilitychange',hidden);addEventListener('pagehide',clear);addEventListener('storage',storage);
    return()=>{generation.current++;pending.current?.abort();credentialDeadline.current=0;scheduleExpiryRef.current=null;clearExpiryTimer();document.removeEventListener('visibilitychange',hidden);removeEventListener('pagehide',clear);removeEventListener('storage',storage);};
    // Workspace key fences the current auth scope and immutable App pins.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);
  const prepare=async(request:RuntimeSetupRequest)=>{const s=begin();setBusy(true);setReview(null);setCredential(null);credentialDeadline.current=0;scheduleExpiryRef.current?.();setError(null);setNotice(null);
    try{const body=await json(await api.fetch(base+'/reviews/prepare',{method:'POST',body:JSON.stringify(request),signal:s.controller.signal})) as {review:Review};const value=body.review;
      if(!value||value.owner_resource_binding_id!==request.owner_resource_binding_id||value.schema_version!=='deft.app_runtime_management_review.v1'||value.installation_id!==request.installation_id||value.app_version_id!==request.expected_app_version_id
        ||value.package_digest!==request.expected_package_digest||value.grant_snapshot_digest!==request.expected_grant_snapshot_digest||value.lifecycle_epoch!==request.expected_lifecycle_epoch||value.grant_epoch!==request.expected_grant_epoch
        ||value.operator_user_id!==request.operator_user_id||value.action_key!==request.action_key||value.grant_snapshot_id!==context?.grant_snapshot_id||!sha(value.review_digest)||!sha(value.contract_digest)
        ||value.host_policy?.risk_class!=='external_write'||value.host_policy.review_requirement!=='always'||value.host_policy.review_scope!=='per_invocation'||value.host_policy.retry_class!=='unsafe_or_unknown'||value.host_policy.retention_class!=='standard')throw new Error('The exact Runtime review changed. Reload setup.');
      if(current(s))setReview({value,request});
    }catch(e){if(current(s))setError(e instanceof Error?e.message:'Review unavailable.');}finally{if(current(s))setBusy(false);}};
  const activate=async()=>{if(!review)return;const expected=review,s=begin();setBusy(true);setError(null);
    try{await json(await api.fetch(base+'/bindings/activate',{method:'POST',signal:s.controller.signal,body:JSON.stringify({...expected.request,expected_review_digest:expected.value.review_digest,accept_host_policy:true})}));
      const body=await fetchContext(s.controller.signal);if(current(s)){setContext(body);setReview(null);setNotice('Operator binding active. Issue a credential only when configuring its provider.');}
    }catch{if(!current(s))return;setReview(null);try{const body=await fetchContext(s.controller.signal);if(current(s)){setContext(body);const found=body.actions.find(row=>row.key===expected.request.action_key&&row.review_request.owner_resource_binding_id===expected.request.owner_resource_binding_id)?.binding;
          if(found?.operator_user_id===operatorId&&found.state==='active'){setNotice('Operator binding is active. Activation was not repeated.');return;}}}catch{/* Never retry an ambiguous activation automatically. */}
      if(current(s))setError('Activation could not be confirmed. Reload setup before reviewing again.');
    }finally{if(current(s))setBusy(false);}};
  const issue=async(bindingId:string)=>{const s=begin();setBusy(true);setError(null);setCredential(null);credentialDeadline.current=0;scheduleExpiryRef.current?.();setNotice(null);
    try{const body=await json(await api.fetch(`${base}/bindings/${encodeURIComponent(bindingId)}/sessions`,{method:'POST',body:'{}',signal:s.controller.signal})) as {session:Credential};const value=body.session;
      if(!value||Object.keys(value).sort().join(',')!=='expires_at,session_id,session_token'||!uuid(value.session_id)||typeof value.session_token!=='string'||value.session_token.length<32||value.session_token.length>512||typeof value.expires_at!=='string'||!Number.isFinite(Date.parse(value.expires_at)))throw new Error('Credential response unavailable.');
      const deadline=Math.min(Date.parse(value.expires_at),runtimeSetupWebDeadline(localStorage.getItem('deft-access-token')));
      if(current(s)&&deadline>Date.now()){credentialDeadline.current=deadline;scheduleExpiryRef.current?.();setCredential(value);setNotice('Shown once in this page. Keep it private in your provider configuration.');}
    }catch{if(current(s))setError('Credential delivery could not be confirmed. No automatic reissue. Any created credential remains subject to its expiry.');}finally{if(current(s))setBusy(false);}};
  const showCredential=isSignedInStill(sessionAnchor.current)&&credential&&credentialDeadline.current>Date.now()&&runtimeSetupWebDeadline(api.getAccessToken())>Date.now();
  return <section aria-label="Runtime action setup" className="mt-4 min-w-0 space-y-3 border-t border-[var(--ghost-border)] pt-3 text-sm">
    <h3 className="break-words font-semibold">Action access{target?` — ${target.target_key.replaceAll('_',' ')} / ${target.resource_key}`:''}</h3><p>Review each action you want to manage. Each use still needs its own approval in Deft. Approving an action here does not connect its account.</p>
    {busy&&<p role="status">Checking action access…</p>}{error&&<p role="alert" className="break-words">{error}</p>}{notice&&<p role="status" className="break-words">{notice}</p>}
    {!context&&!busy&&<button className="deft-btn deft-btn-secondary" onClick={()=>void load()}>Reload setup</button>}
    {review?<div className="space-y-2"><h4 className="font-semibold">Review {context?.actions.find(row=>row.key===review.request.action_key)?.label||review.request.action_key}</h4>
      <p>You will operate this exact App version and action. Effects require per-invocation approval; unsafe or unknown outcomes are never automatically retried.</p>
      <details><summary className="cursor-pointer py-2">Exact package and action</summary><p className="break-words text-xs">{review.value.action_key}</p><code className="block break-all text-xs">{review.value.package_digest}</code></details><div className="flex flex-wrap gap-2"><button className="deft-btn deft-btn-secondary" disabled={busy} onClick={()=>void activate()}>Accept operator review</button><button className="deft-btn deft-btn-secondary" disabled={busy} onClick={()=>setReview(null)}>Cancel review</button></div></div>
      :context&&<ul className="space-y-3">{context.actions.map(action=><li key={action.key} className="min-w-0 space-y-1"><p className="font-medium break-words">{action.label}</p>
        <p className="text-xs">{action.binding?`Access ${action.binding.state.replaceAll('_',' ')}; ${action.binding.operator_user_id===operatorId?'managed by you':'managed by another person'}.`:'Action access has not been reviewed.'}</p>
        {action.binding&&target?<p className="text-xs">Owner target binding {action.binding.state}; registration {action.binding.registration_state}. Provider credentials are not issued here.</p>:action.binding?<button className="deft-btn deft-btn-secondary" disabled={busy||!action.binding.can_issue_session} onClick={()=>void issue(action.binding!.id)}>Issue provider credential</button>
          :<button className="deft-btn deft-btn-secondary" disabled={busy} onClick={()=>void prepare(action.review_request)}>Review action access</button>}</li>)}</ul>}
    {showCredential&&<div className="space-y-2"><p className="font-semibold">One-time operator credential</p><p>Expires {new Date(credential.expires_at).toLocaleString()}. Hiding this display does not revoke the credential.</p>
      <textarea aria-label="Operator provider credential" readOnly className="deft-input min-w-0 break-all font-mono" rows={5} value={JSON.stringify(credential,null,2)}/>
      <button className="deft-btn deft-btn-secondary" onClick={()=>{setCredential(null);credentialDeadline.current=0;setNotice('Credential display cleared. Its existing expiry still applies.');}}>Hide credential</button></div>}
    {context&&target&&<PrivateSyncClosure key={`${operatorId}/${context.installation_id}/${context.app_version_id}/${context.grant_snapshot_id}/${context.lifecycle_epoch}/${context.grant_epoch}/${target.resource_binding_id}/${JSON.stringify(context.actions.map(row=>[row.binding?.registration_id,row.binding?.registration_state]))}`} context={context} target={target} actorId={operatorId}/>}
  </section>;
}
