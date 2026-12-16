import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const names = JSON.parse(readFileSync(new URL('catalog.json', import.meta.url)));
const revisions = JSON.parse(readFileSync(new URL('catalog-revisions.json', import.meta.url)));
const personalOnly = ['app_private_resource_read','app_private_resource_search','app_private_resource_cite'];
const guest = names.read.filter(name => !/^(module_|calendar_|events_|memory_|wiki_)/.test(name));

export function checkNames(profile, role, actual, sha, trusted = revisions) {
  let expected = names[profile === 'personal' ? 'legacy' : profile];
  if (role === 'guest' && ['personal','legacy','read'].includes(profile)) expected = guest;
  if (['gateway','gatewayOAuth'].includes(profile)) expected = [...names.employee,
    'native_mentions_search','native_mentions_resolve','mention_attention_list','mention_attention_acknowledge'];
  if (profile === 'private') expected = [...names.read, ...personalOnly];
  // These two samples use the same owner in the specified density fixture.
  if (profile === 'unrelated') expected = names.read;
  if (profile === 'contributed') expected = [...names.read, ...Array.from({
    length: { member:0, guest:10, admin:50 }[role],
  }, (_,i) => 'parcel_catalog_' + i)];
  // Catalog changes need a reviewed expectation in the pinned runner, keyed by source SHA.
  expected = trusted[sha]?.[role]?.[profile] ?? expected;
  if (!expected || !isDeepStrictEqual([...actual].sort(), [...expected].sort())) throw Error('Unexpected tool catalog');
}

// While other calls are timed, inspect only the continuation. Most responses
// have no cursor. An escaped property name also requires parsing the envelope.
async function collectPages(next) {
  let cursor;
  const cursors=new Set(),pages=[];
  do {
    const page=await next(cursor);
    pages.push(page);
    cursor=page.wire.includes('nextCursor') || page.wire.includes('\\u')
      ? JSON.parse(page.wire).result?.nextCursor : undefined;
    if (cursor!==undefined) {
      if (typeof cursor!=='string' || !cursor || cursors.has(cursor) || pages.length>=128) {
        throw Error('Invalid catalog cursor');
      }
      cursors.add(cursor);
    }
  } while (cursor!==undefined);
  return pages;
}

export function validateCatalog(pages) {
  const names=new Set(),cursors=new Set();
  if (!pages.length || pages.length>128) throw Error('Invalid catalog length');
  for (const [i,page] of pages.entries()) {
    const result=JSON.parse(page.wire).result;
    if (!Array.isArray(result?.tools) || !result.tools.length) throw Error('Missing tools');
    for (const {name} of result.tools) {
      if (!name || names.has(name)) throw Error('Duplicate or missing tool');
      names.add(name);
    }
    const cursor=result.nextCursor;
    if (i===pages.length-1 ? cursor!==undefined :
        typeof cursor!=='string' || !cursor || cursors.has(cursor)) throw Error('Invalid catalog cursor');
    cursors.add(cursor);
  }
  return pages;
}

export async function catalogPages(next) {
  return validateCatalog(await collectPages(next));
}

// Keep serialization and write receipt parsing outside concurrent route work.
export async function finishBatch(id,requests,execute,signal,receipt) {
  const pages=await Promise.all(requests.map(async(request,index)=>{
    const group=await execute(request,index);
    await signal({id,index});
    return group;
  }));
  pages.forEach(receipt);
  return pages;
}

export async function walkCatalogs(firstPages, next, expires=Infinity, now=()=>performance.now()) {
  return Promise.all(firstPages.map((first,i) => {
    if (first.timedOut || first.status !== 200) return [first];
    return collectPages(cursor => {
      if (cursor===undefined) return first;
      const remaining=expires-now();
      if (remaining<=0) throw Object.assign(Error('Timeout'),{code:'BENCH_TIMEOUT'});
      return next(i,cursor,remaining);
    });
  }));
}

export function validateResult(request, result, ids) {
  if (result?.isError || result?.content?.length !== 1 || result.content[0].type !== 'text') return false;
  let value;
  try { value = JSON.parse(result.content[0].text); } catch { return false; }
  if (!value || (result.structuredContent && !isDeepStrictEqual(result.structuredContent, value))) return false;
  const wire = JSON.stringify(result);
  if (value.status === 'failed' || value.error || (ids.hidden && wire.includes(ids.hidden)) ||
      wire.includes('Restricted shipment') || (ids.role === 'guest' && wire.includes(ids.owner + '@example.test'))) return false;
  const { name, arguments: args } = request.params;
  const data = value.status === 'ok' ? value.data : value;
  const task = (row, i) => row?.id === ids.assigned[i] && row.title === 'Parcel ' + i &&
    row.project_id === ids.project_id && row.assignee_id === ids.user_id && !row.parent_task_id;
  switch (name) {
    case 'task_get': return args.task_id === ids.task_id && task(data?.task, 0);
    case 'list_my_tasks': {
      const rows = data?.items ?? data;
      return Array.isArray(rows) && rows.length === args.limit && rows.every(task);
    }
    case 'document_get': return data?.id === ids.document_id && data.title === 'Parcel 42' &&
      data.markdown?.includes('Shipping checklist') && data.drive?.id === ids.drive_id;
    case 'task_create': return typeof data?.id === 'string' && data.title === args.title &&
      data.project_id === ids.project_id && data.task_id === data.id && data.status === 'backlog' &&
      data.assignee_id === null && data.priority === 'p2' && data.identifier === data.task_key &&
      Number.isInteger(data.number) && data.task_key === 'ORD-' + data.number;
    case 'attention_digest': {
      // All seeded tasks share priority and have no due date. Updated time
      // orders them newest first, just as creation time orders both feeds.
      const limit=args?.limit;
      if (!Number.isInteger(limit) || limit<1 || limit>50 ||
          data?.workspace?.user?.id!==ids.user_id || data.workspace.org?.id!==ids.org_id) return false;
      const matches=(rows,expected,check)=>Array.isArray(rows) && rows.length===limit &&
        Array.isArray(expected) && expected.length>=limit &&
        rows.every((row,i)=>row?.id===expected[i] && check(row,i));
      return matches(data.assigned_tasks,ids.assigned,(row,i)=>
        (row.title===undefined || row.title==='Parcel '+i) &&
        (row.task_key===undefined || row.task_key==='ORD-'+(i+1)) &&
        (row.project_id===undefined || row.project_id===ids.project_id) &&
        (row.assignee_id===undefined || row.assignee_id===ids.user_id)) &&
        ['unread_messages','mentions'].every(key=>matches(data[key],ids.messages,row=>
          row.user_id===ids.owner && row.space_id===ids.space_id));
    }
    case 'search': return Array.isArray(data) && data.length === args.limit &&
      ids.messages.every((id,i) => data.some(row => row.type === 'message' && row.id === 'message:' + id &&
        row.snippet?.includes('Parcel update ' + i)));
    default: return false;
  }
}

export function denial(status,body,text) {
  const expected = text === 'write:tasks' ? { jsonrpc:'2.0',id:1,error:{
    code:-32002,message:'Missing MCP scope: write:tasks',data:{status:403,code:'insufficient_scope'} } } :
    { jsonrpc:'2.0',id:1,result:{isError:true,content:[{type:'text',text}]} };
  if (status !== (expected.error ? 403 : 200) || !isDeepStrictEqual(body,expected)) throw Error('Unexpected denial');
}

// Only after checking returned fields against requests and stored effects. Preserve every other field.
export function comparable(name,result,number) {
  if (!['task_create','attention_digest'].includes(name)) return result;
  const copy = structuredClone(result);
  function normalize(value) {
    const data = value.status === 'ok' ? value.data : value;
    const date = name === 'attention_digest' ? 'generated_at' : 'created_at';
    if (Object.hasOwn(data,date)) {
      if (typeof data[date] !== 'string' || new Date(data[date]).toISOString() !== data[date]) throw Error('Unexpected timestamp');
      data[date] = '2026-12-16T00:00:00.000Z';
    }
    if (name === 'task_create') {
      if (typeof data.id!=='string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data.id) || !Number.isInteger(number)) throw Error('Unexpected write');
      data.id = data.task_id = '19511a83-34b7-495b-84eb-ad77b902b33a';
      data.number = number;
      data.identifier = data.task_key = 'ORD-' + number;
    }
    return value;
  }
  copy.content[0].text = JSON.stringify(normalize(JSON.parse(copy.content[0].text)));
  if (copy.structuredContent) normalize(copy.structuredContent);
  return copy;
}

export function moduleRead(body,web) {
  const result = body?.result;
  const text = result?.content?.[0]?.text;
  const expected = {content:[{type:'text',text}]};
  if (Object.hasOwn(result,'isError')) expected.isError=false;
  if (Object.hasOwn(result,'structuredContent')) expected.structuredContent=web;
  if (!isDeepStrictEqual(JSON.parse(text),web) ||
      !isDeepStrictEqual(body,{jsonrpc:'2.0',id:1,result:expected})) throw Error('Unexpected module response');
}

export function privateRead(body,grantId) {
  const text = body.result?.content?.[0]?.text;
  const value = JSON.parse(text);
  const expected = {schema_version:'deft.app_private_mcp_record.v1',grant_id:grantId,
    label:'Private App record',freshness:'unknown',expires_at:new Date(value.expires_at).toISOString(),
    data:{body:'Parcel 42'}};
  if (!isDeepStrictEqual(value,expected) || !isDeepStrictEqual(body,
    {jsonrpc:'2.0',id:1,result:{content:[{type:'text',text}]}})) throw Error('Unexpected private record');
}
