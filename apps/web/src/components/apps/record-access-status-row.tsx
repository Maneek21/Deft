export function RecordAccessStatusRow({label,storeKey,active,busy,onReview,onRevoke}:{label:string;storeKey:string;active:boolean;busy:boolean;onReview:()=>void;onRevoke?:()=>void}){
 return <div className="flex flex-wrap items-center justify-between gap-2"><span>{label} {'\u00b7'} {storeKey.replaceAll('_',' ')} {active?'access enabled':'access needed to save'}</span>
  {!active&&<button type="button" className="deft-btn deft-btn-secondary" disabled={busy} onClick={onReview}>Review private record access</button>}{active&&onRevoke&&<button type="button" className="deft-btn deft-btn-secondary" disabled={busy} onClick={onRevoke}>Revoke private record access</button>}</div>;
}
