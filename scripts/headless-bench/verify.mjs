import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const names = JSON.parse(readFileSync(new URL('catalog.json', import.meta.url)));
const personalOnly = ['app_private_resource_read','app_private_resource_search','app_private_resource_cite'];
const guest = names.read.filter(name => !/^(module_|calendar_|events_|memory_|wiki_)/.test(name));

export function checkNames(profile, role, actual) {
  let expected = names[profile === 'personal' ? 'legacy' : profile];
  if (role === 'guest' && ['personal','legacy','read'].includes(profile)) expected = guest;
  if (profile === 'private') expected = [...names.read, ...personalOnly];
  // These two samples use the same owner in the specified density fixture.
  if (profile === 'unrelated') expected = names.read;
  if (profile === 'contributed') expected = [...names.read, ...Array.from({
    length: { member:0, guest:10, admin:50 }[role],
  }, (_,i) => 'parcel_catalog_' + i)];
  if (!expected || !isDeepStrictEqual([...actual].sort(), [...expected].sort())) throw Error('Unexpected tool catalog');
}

export async function catalogPages(next) {
  let cursor;
  const cursors = new Set(), tools = new Set(), pages = [];
  do {
    const page = await next(cursor);
    pages.push(page);
    const result = JSON.parse(page.wire).result;
    if (!Array.isArray(result?.tools) || !result.tools.length) throw Error('Missing tools');
    for (const { name } of result.tools) {
      if (!name || tools.has(name)) throw Error('Duplicate or missing tool');
      tools.add(name);
    }
    cursor = result.nextCursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursors.has(cursor) ||
        pages.length >= 128)) throw Error('Invalid catalog cursor');
    cursors.add(cursor);
  } while (cursor !== undefined);
  return pages;
}

export function validateResult(request, result, ids) {
  if (result?.isError || result?.content?.length !== 1 || result.content[0].type !== 'text') return false;
  let value;
  try { value = JSON.parse(result.content[0].text); } catch { return false; }
  if (!value || (result.structuredContent && !isDeepStrictEqual(result.structuredContent, value))) return false;
  if (value.status === 'failed' || value.error || (ids.hidden && JSON.stringify(value).includes(ids.hidden))) return false;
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
    case 'attention_digest': return data?.workspace?.user?.id === ids.user_id &&
      data.workspace.org?.id === ids.org_id && data.assigned_tasks?.[0]?.id === ids.task_id &&
      ['unread_messages','mentions'].every(key => data[key]?.[0]?.id === ids.messages[0] &&
        data[key][0].user_id === ids.owner && data[key][0].space_id === ids.space_id);
    case 'search': return Array.isArray(data) && data.length === args.limit &&
      ids.messages.every((id,i) => data.some(row => row.type === 'message' && row.id === 'message:' + id &&
        row.snippet?.includes('Parcel update ' + i)));
    default: return false;
  }
}
