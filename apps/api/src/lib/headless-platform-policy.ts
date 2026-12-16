import type { ToolResult } from './mcp-tools/types.js';

// A minimal completion receipt can never serve as a historical projection.
export function guestReceiptIsSafe(result:ToolResult, trustedReplay:boolean) {
  for (const item of result.content) {
    let value;
    try { value=JSON.parse(item.text); } catch { continue; }
    if (value?.status!=='already_completed') continue;
    return trustedReplay && item.type==='text' && (result.isError===undefined||result.isError===false)
      && value.replayed===true && Object.keys(value).length===2 && result.content.length===1
      && !result.structuredContent && Object.keys(item).length===2
      && Object.keys(result).every(key=>key==='content'||key==='isError')
      && JSON.stringify(value)===item.text;
  }
  return result.structuredContent?.status!=='already_completed';
}

const documentWrites = new Set(['document_create','note_create','note_update','note_archive',
  'document_edit','sheet_write_cells','document_comment']);

function documentErrorOutcome(name:string,result:ToolResult,text:string) {
  if (!documentWrites.has(name) || !text.startsWith('{') || result.content.length!==1
    || result.content[0]?.type!=='text' || Object.keys(result.content[0]).length!==2
    || Object.keys(result).length!==2) return;
  try {
    const value=JSON.parse(text);
    // Require the adapter's compact JSON without duplicate or extra keys.
    if (JSON.stringify(value)!==text) return;
    const {code,error}=value;
    if (typeof error!=='string' || !error.trim()) return;
    if (code==='BUSY' && value.retryable===true && Object.keys(value).length===3) return 'refused';
    if (Object.keys(value).length!==2) return;
    switch (value.code) {
      case 'FORBIDDEN': case 'VALIDATION_ERROR': return 'refused';
      case 'UNKNOWN_COMPLETION': case 'UNKEYED_COMPLETION_UNKNOWN': return 'uncertain';
    }
  } catch { return; }
}

export function callOutcome(name:string, result:ToolResult, replayed=false, personalDocs=false) {
  const text=result.content[0]?.text ?? '';
  if (result.isError) {
    const detail=result.structuredContent;
    if (result.isError===true && detail && !Array.isArray(detail) && Object.hasOwn(detail,'code')
      && Object.keys(detail).length===1 && detail.code==='UNKEYED_COMPLETION_UNKNOWN') return 'uncertain';
    const docs=personalDocs && result.isError===true && documentErrorOutcome(name,result,text);
    if (docs) return docs;
    if(result.structuredContent?.code==='ATTEMPT_NOT_APPLIED'&&result.structuredContent.retryable===true)return 'refused';
    switch (text.split(':',1)[0]) {
      case 'ATTEMPT_NOT_APPLIED': case 'FORBIDDEN': case 'VALIDATION_ERROR': return 'refused';
      case 'UNKNOWN_COMPLETION': return 'uncertain';
      case 'INTENT_BUSY': return 'pending';
      case 'IDEMPOTENCY_CONFLICT': return 'conflict';
      default: return 'failed';
    }
  }
  if (replayed) return 'replayed';
  // Only this operation owns the proposal envelope. Never infer an effect
  // from a record's arbitrary status field or an App's response.
  if (name==='module_record_bulk_create') {
    try {
      const status=JSON.parse(text)?.status;
      if (status==='pending_approval'||status==='pending_retry_approval') return 'pending';
    } catch { return 'uncertain'; }
  }
  return 'ok';
}

export function canonicalName(name: string, aliases: Readonly<Record<string, string>>) {
  if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(name) || Object.hasOwn(Object.prototype, name)) return '';
  const resolved = Object.hasOwn(aliases, name) ? aliases[name]! : name;
  return Object.hasOwn(Object.prototype, resolved) ? '' : resolved;
}

export function permittedRole(role: string, name: string) {
  return role === 'owner' || role === 'admin'
    || ((role === 'guest' || role === 'member') && name !== 'agent_employee_update_state');
}

const destructive = /(?:^|_)(?:delete|unlink|overwrite|replace|remove|archive|cancel|transition|update|edit|upsert|approve|reject|revoke|resolve|mark_all|set|save|write|invoke|execute)(?:_|$)/;

export function finalHints(name: string, write: boolean, external = false, destructiveWrite = false) {
  return {
    readOnlyHint: !write,
    destructiveHint: write && (destructiveWrite || destructive.test(name)),
    idempotentHint: !write,
    openWorldHint: external || /^(app_|capability_|approval_approve$|events_query$)/.test(name),
  };
}

// Single server instance. Admission is synchronous and shared across credentials.
// A distributed deployment needs shared counters before adding another process.
export class ActorLimits {
  private readonly windows = new Map<string, { end: number; calls: number; items: number; status: number }>();
  private sweep = 0;
  take(actor: string, name: string, count: number, now = Date.now()) {
    if (now >= this.sweep) {
      for (const [key, entry] of this.windows) if (entry.end <= now) this.windows.delete(key);
      this.sweep = now + 60000;
    }
    let entry = this.windows.get(actor);
    if (!entry || entry.end <= now) {
      entry = { end: now + 60000, calls: 0, items: 0, status: 0 };
      this.windows.set(actor, entry);
    }
    if (name === 'job_get' || name === 'job_cancel') {
      if (entry.status >= 10) return entry.end - now;
      entry.status++;
      return 0;
    }
    const bulk = name.includes('_bulk_') || count > 1;
    const items = Math.max(1, count);
    const calls = bulk ? 1 + Math.ceil(items / 25) : 1;
    if (entry.calls + calls > 120 || entry.items + items > 600) return entry.end - now;
    entry.calls += calls;
    entry.items += items;
    return 0;
  }
}
