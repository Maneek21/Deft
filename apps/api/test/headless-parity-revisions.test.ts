import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { getTableColumns } from 'drizzle-orm';
import { projects, savedViews, tasks } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { humanNoteCreate } from '../src/lib/mcp-tools/human/domains/docs.js';
import { documentCreateReplay } from '../src/lib/mcp-tools/documents.js';
import { humanAttentionDigest } from '../src/lib/mcp-tools/human/domains/triage.js';
import { humanSearch, humanFetch } from '../src/lib/mcp-tools/human/domains/search.js';
import { memoryWriteAdapter, humanMemoryWrite, humanMemoryList, humanWikiUpsert } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { humanCalendarEventCreate, humanCalendarEventCancel, humanCalendarEventUpdate } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { humanTaskSavedViewGet, humanTaskSavedViewList, humanTaskUpdate, humanTaskTransition, boundedAssignedTaskPage, humanProjectArchive, humanProjectGet, humanProjectUpdate, humanProjectCreate, humanTaskSavedViewCreate, humanTaskBulkUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { errorResult, textResult } from '../src/lib/mcp-tools/types.js';

const ctx = { org_id: 'org', user_id: 'writer', role: 'member' as const, scopes: ['write:messages', 'write:workspace'] };
const stored = textResult({ id: 'message-id', created: true, document_id: 'document-id', title: 'Old', url: '/d/document-id' });
const args = { space_id: 'room', content: 'Original', idempotency_key: 'test' };


// Personal receipt fixtures exercise the real credential checks and intent hash.
// Only the SQL results are supplied here. No missing receipt authorizes first use.
type RevisionActor = import('../src/lib/mcp-tools/human/shared.js').HumanToolContext;
const personal = (scopes: string[], role: 'member' | 'guest' = 'member') =>
  ({...ctx, role, scopes, principal_kind: 'human' as const, token_id: 'revision-token'});
const unsupportedKey = { ...errorResult('VALIDATION_ERROR: idempotency_key is not accepted for this tool.'),
  structuredContent: {code:'VALIDATION_ERROR'} };
const uncertain = errorResult('UNKNOWN_COMPLETION: Check the original receipt before trying again.');
const forbidden = errorResult('FORBIDDEN: This connection cannot perform the requested action.');

async function receiptPort(t: import('node:test').TestContext) {
  const { createHmac } = await import('node:crypto');
  const { env } = await import('../src/lib/env.js');
  const { mcpIntent } = await import('../src/lib/mcp-intent.js');
  const { writeScope, wasReplayed, withIdempotency } = await import('../src/lib/mcp-tools/human/idempotency.js');
  const secret = createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest();
  const trace: string[] = [], unexpected: string[] = [];
  const state = {
    actor: personal(ctx.scopes), active:true, revoked:false, hidden:false, malformed:false,
    receipt: undefined as ReturnType<typeof mcpIntent> & {resource_id:string} | undefined,
    trace, wasReplayed, withIdempotency,
    seed(name:string, input:Record<string,unknown>, id:string) {
      const {idempotency_key, ...payload} = input;
      assert.ok(typeof idempotency_key === 'string');
      state.receipt = {...mcpIntent(secret, writeScope(name,idempotency_key,state.actor),payload),resource_id:id};
    },
    check(...expected:string[]) {
      assert.deepEqual(unexpected, []);
      assert.deepEqual(trace.splice(0), expected);
    },
  };
  const result = (label:string, rows:unknown[] = []) => { trace.push(label); return {rows}; };
  const query = async ({text}: {text:string}, values:unknown[] = []) => {
    const sql = text.trim();
    if (/^(begin|commit|rollback)$/.test(sql)) return result(sql);
    if (sql.includes("set_config('lock_timeout'")) return result('setup');
    if (sql.includes('pg_try_advisory_xact_lock')) return result('lock',[{acquired:true}]);
    if (sql.startsWith('select') && sql.includes('from "native_create_requests"')) {
      const row = state.receipt;
      if (!row) return result('lookup');
      assert.deepEqual(values.slice(0,4),[row.id,row.org_id,row.user_id,row.operation]);
      return result('lookup',[[row.id,row.org_id,row.user_id,row.operation,
        state.malformed ? 'unreadable' : row.request_hash,row.resource_id,'2026-01-01 00:00:00']]);
    }
    if (sql.includes('from "spaces"') && sql.includes('for update')) {
      assert.ok(values.includes('message-id'));
      return result('room',state.hidden ? [] : [['room','public']]);
    }
    if (sql.startsWith('select') && sql.includes('from "messages"')) {
      // Active membership is held FOR SHARE before this room-specific lock.
      assert.match(sql,/FROM space_members sm[\s\S]*FOR KEY SHARE NOWAIT/);
      assert.doesNotMatch(sql,/"content"/);
      assert.ok(values.includes('message-id') && values.includes('room'));
      return result('message',state.hidden ? [] : [['message-id']]);
    }
    if (sql.startsWith('select') && sql.includes('from "saved_views"')) {
      assert.ok(values.includes('item') && values.includes(ctx.user_id));
      assert.match(sql,/for share/);
      const current:Record<string,unknown> = {id:'item',name:'Current',config:{},user_id:ctx.user_id,org_id:ctx.org_id};
      return result('view',state.hidden ? [] : [Object.keys(getTableColumns(savedViews)).map(key=>current[key] ?? null)]);
    }
    if (sql.startsWith('SELECT t.id FROM tasks')) {
      assert.match(sql,/FOR SHARE/);
      assert.ok(values.includes('target'));
      return result('task',state.hidden ? [] : [{id:'target'}]);
    }
    if (sql.startsWith('select') && sql.includes('from "org_members"')) {
      assert.match(sql,/is_active/);
      assert.ok(values.includes(ctx.org_id) && values.includes(ctx.user_id));
      const locked = sql.includes('for share');
      return result(locked ? 'member' : 'recheck',state.active ? [locked ? [state.actor.role] : ['membership',state.actor.role]] : []);
    }
    if (sql.startsWith('select') && sql.includes('from "mcp_tokens"')) {
      assert.match(sql,/revoked_at" is null.*for share/s);
      assert.ok(values.includes('revision-token') && values.includes('human'));
      return result('token',state.revoked ? [] : [[state.actor.scopes]]);
    }
    unexpected.push(sql);
    throw Error('Unexpected statement');
  };
  t.mock.method(pg.Pool.prototype,'query',query);
  t.mock.method(db.$client,'connect',async()=>({query,release(){trace.push('release');}}));
  t.after(()=>assert.deepEqual(unexpected,[]));
  return state;
}

for (const [tool, call] of [['message_post',humanMessagePost],['send_message',humanSendMessage],['note_create',humanNoteCreate]] as const) {
  test(tool + ' requires current authority and independent proof before redaction', async t => {
    const port = await receiptPort(t);
    const chat = tool !== 'note_create';
    const input = chat ? args : {title:'Old',content:'Original',idempotency_key:'test'};
    const start = ['begin',...(chat ? ['setup'] : []),'lock','member','token'];
    const end = ['rollback','release',...(chat ? ['recheck'] : [])];
    const tokenless = await call(input,ctx);
    assert.equal(tokenless.isError,true);
    assert.match(tokenless.content[0]!.text,/FORBIDDEN/);
    port.check(...(chat ? ['recheck'] : []));
    port.seed(tool,input,chat ? 'message-id' : 'document-id');
    port.revoked = true;
    assert.match((await call(input,port.actor)).content[0]!.text,/FORBIDDEN/);
    port.check(...start,...end);
    port.revoked = false;
    port.malformed = true;
    assert.match((await call(input,port.actor)).content[0]!.text,/UNKNOWN_COMPLETION/);
    port.check(...start,'lookup',...end);
    port.malformed = false;
    const result = await call(input,port.actor);
    assert.equal(result.isError,false);
    assert.ok(port.wasReplayed(result));
    assert.deepEqual(result,textResult(chat ? {id:'message-id'} : {created:true}));
    assert.doesNotMatch(JSON.stringify(result),/Old|Original|url|document-id/);
    port.check(...start,'lookup',...(chat ? ['room','message'] : []),'commit','release');
    if (chat) {
      port.hidden=true;
      const hidden=await call(input,port.actor);
      assert.equal(hidden.isError,true);
      assert.doesNotMatch(JSON.stringify(hidden),/Old|Original|message-id|room/);
      port.check(...start,'lookup','room','commit','release','recheck');
    }
  });
}

for (const [name, call] of [
  ['document', () => documentCreateReplay(ctx)(stored)],
] as const) {
  test(name + ' replay after read scope removal returns only an outcome', async t => {
    const targetReads: string[] = [];
    t.mock.method(pg.Pool.prototype, 'query', async (query: {text: string}) => {
      if (query.text.includes('mcp_idempotency') || query.text.includes('client_id')) return {rows: [[{result: stored}]]};
      if (query.text.includes('from "messages"')) {
        assert.match(query.text, /is_active/);
        assert.doesNotMatch(query.text, /\"content\"/);
        return {rows: [['message-id']]};
      }
      if (name !== 'document' && query.text.includes('agent_employees') && query.text.includes('org_members')) return {rows: [['member', 'human', false]]};
      targetReads.push(query.text);
      return {rows: []};
    });
    const result = await call();
    assert.equal(targetReads.length, 0);
    assert.equal(result.isError, false);
    assert.doesNotMatch(result.content[0]!.text, /Old|Original|url|document-id/);
    assert.deepEqual(JSON.parse(result.content[0]!.text),{created:true});
  });
}

test('calendar mutation takes the transaction before reading a target', async t => {
  const tx = t.mock.method(db, 'transaction', async () => { throw new Error('transaction started'); });
  t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: []}));
  for (const call of [humanCalendarEventUpdate, humanCalendarEventCancel]) {
    await assert.rejects(call({event_id: 'event', title: 'new'}, {...ctx, scopes: ['write:calendar']}), /transaction started/);
  }
  assert.equal(tx.mock.callCount(), 2);
});

test('worst-case Unicode and JSON escapes leave room for a signed continuation', async t => {
  const rows = Array.from({length: 9}, (_, i) => ({
    id: String(i).padStart(36, 'a'), project_id: 'p'.repeat(36), assignee_id: 'a'.repeat(36),
    number: i, title: ('\u0001"\\' + String.fromCodePoint(0x10ffff)).repeat(256), status: 'todo',
    priority: 'p1', due_date: null, parent_task_id: null, updated_at: '2026-12-16T00:00:00.000001Z',
  }));
  t.mock.method(pg.Pool.prototype, 'query', async () => ({rows}));
  const page = await boundedAssignedTaskPage({limit: 50}, {...ctx, scopes: ['read:tasks']});
  assert.ok(page.items.length > 0);
  assert.equal(page.next?.id, page.items.at(-1)?.id);
  assert.equal(page.items[0]?.title_truncated, true);
  // A byte-level tokenizer consumes at least one byte per token.
  assert.ok(Buffer.byteLength(JSON.stringify(page.items)) <= 1100);
});

test('registered handler uses platform continuation and never treats caller data as a verified keyset', async t => {
  const { tasksTools, humanListMyTasks } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const rows = Array.from({length: 11}, (_, i) => ({
    id: String(i).padStart(36, 'a'), project_id: 'p'.repeat(36), assignee_id: 'a'.repeat(36),
    number: i, title: ('\u0001"\\' + String.fromCodePoint(0x10ffff)).repeat(256), status: 'todo',
    priority: 'p1', due_date: null, parent_task_id: null, updated_at: '2026-12-16T00:00:00.000001Z',
  }));
  let start = 0;
  const ceiling = '2026-12-16T00:00:01.123456Z';
  const query = t.mock.method(pg.Pool.prototype, 'query', async (sql: {text: string}, values: unknown[]) => {
    assert.match(sql.text, /t\.updated_at <= \$\d+::timestamp/);
    assert.ok(values.includes(ceiling));
    return {rows: rows.slice(start, start + 9)};
  });
  const viewer = {...ctx, scopes: ['read:tasks']};
  const handler = tasksTools.find(tool => tool.name === 'list_my_tasks')!.handler;
  assert.equal(handler, humanListMyTasks);
  const verified = new Map<string, {id: string; updated_at: string}>();
  const withPaging = {...viewer, taskPaging: {
    ceiling,
    verify: (cursor: string) => verified.get(cursor),
    sign: (position: {id: string; updated_at: string}) => {
      const opaque = String(position.id).padStart(320, 'z');
      verified.set(opaque, position);
      return opaque;
    },
  }};
  const missingCeiling = await handler({}, {...withPaging, taskPaging: {...withPaging.taskPaging, ceiling: ''}});
  assert.equal(missingCeiling.isError, true);
  assert.match(missingCeiling.content[0]!.text, /snapshot unavailable/i);
  assert.doesNotMatch(missingCeiling.content[0]!.text, /cursor/i);
  assert.equal((await handler({cursor: 'invalid'}, withPaging)).isError, true);
  assert.equal((await handler({cursor: 'invalid'}, viewer)).isError, true);
  assert.equal(query.mock.callCount(), 0);
  let cursor: string | undefined;
  do {
    const result = await handler({limit: 50, cursor}, withPaging);
    assert.equal(result.isError, false);
    const wire = JSON.stringify({jsonrpc: '2.0', id: 1, result});
    assert.ok(Buffer.byteLength(wire) <= 1500);
    const page = JSON.parse(result.content[0]!.text);
    assert.ok(page.items.length > 0);
    for (const item of page.items) assert.equal(item.id, rows[start++]!.id);
    cursor = page.page.next_cursor;
    if (cursor) assert.equal(verified.get(cursor)?.id, rows[start-1]!.id);
    assert.equal(page.page.has_more, !!cursor);
    assert.equal(page.page.truncated, true);
    if (!cursor) assert.equal(page.page.coverage, 'rescan_required');
  } while (cursor);
  assert.equal(start, rows.length);
  const empty = await handler({}, withPaging);
  assert.equal(JSON.parse(empty.content[0]!.text).page.coverage, 'best_effort');
  const secondPass = {...withPaging, taskPaging: {...withPaging.taskPaging, reconciling: true}};
  const terminal = await handler({cursor: [...verified.keys()].at(-1)}, secondPass);
  assert.equal(JSON.parse(terminal.content[0]!.text).page.coverage, 'best_effort');
});

test('wiki source needs message scope before any lookup on create or update', async t => {
  const query = t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: []}));
  for (const slug of [undefined, 'existing']) {
    const result = await humanWikiUpsert({title: 'Page', content: 'Changed', source_message_id: 'source',
      scope: 'space', space_id: 'room', slug}, {...ctx, scopes: ['write:wiki', 'read:wiki']});
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /read:messages/);
  }
  assert.equal(query.mock.callCount(), 0);
});


// R145 and R393. Public validation and the internal receipt host have
// independent contracts. Neither is evidence of an initial keyed effect.
const calendarInput = {event_id:'event',title:'Private',location:'Changed',
  start:'2026-01-01T10:00:00Z',end:'2026-01-01T11:00:00Z'};
const unkeyedCases = [
  ['wiki_upsert',humanWikiUpsert,{title:'Page',content:'Text'}],
  ['calendar_event_create',humanCalendarEventCreate,calendarInput],
  ['calendar_event_update',humanCalendarEventUpdate,calendarInput],
  ['calendar_event_cancel',humanCalendarEventCancel,calendarInput],
  ['project_create',humanProjectCreate,{name:'Current',prefix:'NEW'}],
] as const;
for (const [name,call,payload] of unkeyedCases) {
  test(name+' validates live access without opening history or running a keyed effect',async t=>{
    const port=await receiptPort(t);
    port.actor=personal(['write:workspace','write:wiki','write:calendar']);
    const input={...payload,idempotency_key:'retry'};
    assert.deepEqual(await call(input,port.actor),unsupportedKey);
    port.check('begin','setup','member','token','commit','release');
    port.revoked=true;
    assert.deepEqual(await call(input,port.actor),forbidden);
    port.check('begin','setup','member','token','commit','release','recheck');
    port.revoked=false;
    assert.deepEqual(await port.withIdempotency(name,input,port.actor,async()=>assert.fail('no inferred first use')),uncertain);
    port.check('begin','lock','member','token','lookup','rollback','release');
  });
}

// R164. Independently verify current projection and access loss with an
// actor-bound native receipt. Historical response fields cannot be projected.
test('saved view replay checks proof and visibility before reading current values', async t=>{
  const port=await receiptPort(t);
  const request={name:'Original',config:{},idempotency_key:'saved_view'};
  port.actor=personal(['write:tasks','read:tasks']);
  const invoke=()=>humanTaskSavedViewCreate(request,port.actor);
  assert.deepEqual(await invoke(),uncertain);
  port.seed('task_saved_view_create',request,'item');
  port.malformed=true;
  assert.deepEqual(await invoke(),uncertain);
  assert.equal(port.trace.filter(s=>s==='view').length,0);
  port.malformed=false;
  port.revoked=true;
  assert.deepEqual(await invoke(),forbidden);
  port.revoked=false;
  port.hidden=true;
  assert.deepEqual(await invoke(),errorResult('NOT_FOUND: The item is no longer available.'));
  port.hidden=false;
  const answer=await invoke();
  assert.ok(port.wasReplayed(answer));
  assert.equal(JSON.parse(answer.content[0]!.text).saved_view.name,'Current');
  assert.doesNotMatch(JSON.stringify(answer),/Original|Private|Stale|old/);
  port.actor=personal(['write:tasks']);
  assert.deepEqual(await invoke(),textResult({created:true,saved_view:{id:'item'}}));
  assert.equal(port.trace.filter(s=>s==='member').length,6);
  assert.equal(port.trace.filter(s=>s==='lookup').length,5);
  assert.equal(port.trace.filter(s=>s==='view').length,3);
});

for (const [operation, call, expected] of [
  ['create', humanCalendarEventCreate, {created: true, event: {id: 'event'}}],
  ['update', humanCalendarEventUpdate, {updated: true, event: {id: 'event'}}],
  ['cancel', humanCalendarEventCancel, {cancelled: true}],
] as const) {
  test('write-only calendar ' + operation + ' projects the first mutation', async t => {
    t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: []}));
    const event = {id: 'event', title: 'Private', metadata: {location: 'Old room'}};
    const mutation = t.mock.fn(async () => [event]);
    let visible=false;
    const locks:string[]=[];
    const chain = {
      select: () => chain, from: () => chain, innerJoin: () => chain, where: () => chain, limit: () => chain,
      for: async (mode: string) => {
        locks.push(mode);
        if (mode === 'share') return visible || operation !== 'create' ? [{role:'member',email:null}] : [];
        return visible ? [event] : [];
      },
      insert: () => chain, values: () => chain, update: () => chain, set: () => chain,
      delete: () => chain, returning: mutation,
    };
    t.mock.method(db, 'transaction', async (fn: (tx: typeof chain) => Promise<unknown>) => fn(chain));
    const denied=await call(calendarInput,personal(['write:calendar']));
    assert.equal(denied.isError,true);
    assert.doesNotMatch(denied.content[0]!.text,/Private|Old room|Changed/);
    assert.equal(mutation.mock.callCount(),0);
    const expectedLocks=operation==='create' ? ['share'] : ['share','update'];
    assert.deepEqual(locks.splice(0),expectedLocks);
    visible=true;
    const result = await call(calendarInput,personal(['write:calendar']));
    assert.deepEqual(locks,expectedLocks);
    assert.equal(result.isError,false,operation);
    assert.doesNotMatch(result.content[0]!.text,/Private|Old room|Changed/);
    assert.equal(mutation.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(result.content[0]!.text), expected);
  });
}

test('project and view retries restore current details while unmarked bulk results are refused', async t => {
  const viewer = {...personal(['read:workspace','write:workspace','read:tasks','write:tasks']),requestStartedAtMs:performance.now()};
  const bulk = {success: true, requested: 2, updated: 1, updated_ids: ['task'], fields: ['priority']};
  let answer = textResult({});
  const statements:string[] = [];
  const projectWrites:string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}, values: unknown[]) => {
    const sql = q.text;
    statements.push(sql);
    if (sql.includes('pg_advisory_xact_lock')) return {rows:[{}]};
    if (sql.includes('from "mcp_tokens"')) {
      assert.ok(values.includes(viewer.token_id));
      assert.match(sql,/revoked_at" is null/);
      return {rows:[[viewer.scopes]]};
    }
    if (sql.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    if (sql.includes('from "org_members"') && sql.includes('"role"')) return {rows:[['member']]};
    if (sql.includes('from "oauth_audit_events"')) {
      assert.ok(values.includes('personal-token:revision-token'));
      return {rows: [[{result: answer}]]};
    }
    if (sql.includes('from "projects"')) return {rows:[]};
    if (sql.startsWith('insert into "projects"')) {
      projectWrites.push(sql);
      const data:Record<string,unknown>={id:'item',name:'Current'};
      return {rows:[Object.keys(getTableColumns(projects)).map(key=>data[key] ?? null)]};
    }
    assert.fail('Unexpected domain SQL: '+sql);
  });
  for (const value of [{id:'item'}, {id:'item',name:'Stale',config:{body:'Private'}}]) {
    answer=textResult({created:true,project:value,url:'/old'});
    const before=statements.length;
    const payload={name:'Current',prefix:'PR'};
    const result=await humanProjectCreate(payload,viewer);
    const data=JSON.parse(result.content[0]!.text);
    assert.equal(data.project.name,'Current');
    assert.equal(data.url,'/tasks?project=item');
    assert.doesNotMatch(JSON.stringify(data),/Stale|Private|old/);
    const limited=await humanProjectCreate({...payload,prefix:'PX'},personal(['write:workspace']));
    assert.deepEqual(limited,textResult({created:true,project:{id:'item'}}));
    assert.ok(statements.slice(before).every(sql=>!sql.includes('oauth_audit_events')));
  }
  assert.equal(projectWrites.length,4);
  // The bulk handler owns checkout even when BEGIN fails. Keep the pool
  // double used by the other tools and forward only domain SQL to it.
  const pool = db.$client;
  const original = Object.getOwnPropertyDescriptor(pool, 'connect');
  const checkouts: string[][] = [];
  let failBegin = false;
  t.after(() => {
    if (original) Object.defineProperty(pool, 'connect', original);
    else assert.ok(Reflect.deleteProperty(pool, 'connect'));
    assert.deepEqual(Object.getOwnPropertyDescriptor(pool, 'connect'), original);
    for (const trace of checkouts) {
      assert.equal(trace.filter(step => step === 'release' || step === 'destroy').length, 1, trace.join(', '));
    }
  });
  Object.defineProperty(pool, 'connect', {configurable: true, value: async () => {
    const trace: string[] = [];
    checkouts.push(trace);
    let phase: 'new' | 'active' | 'failed' | 'ended' | 'released' = 'new';
    let configured = false;
    function requireOrder(valid: boolean) {
      if (!valid) trace.push('invalid transaction order');
      assert.ok(valid, trace.join(', '));
    }
    return {
      release(destroy = false) {
        trace.push(destroy ? 'destroy' : 'release');
        requireOrder(destroy ? phase === 'failed' : phase === 'ended' && configured);
        phase = 'released';
      },
      async query(q: string | {text: string}, params: unknown[] = []) {
        if (typeof q !== 'string') {
          requireOrder(phase === 'active' && configured && !/set_config|^\s*(?:set|reset)\b/i.test(q.text));
          const step = q.text.includes('pg_advisory_xact_lock') ? 'lock'
            : q.text.includes('from "org_members"') ? 'member'
            : q.text.includes('from "mcp_tokens"') ? (q.text.includes('for share') ? 'token lock' : 'token')
            : q.text.includes('from "oauth_audit_events"') ? 'receipt' : 'unexpected';
          trace.push(step);
          requireOrder(step !== 'unexpected');
          return pool.query(q, params);
        }
        if (q === `SELECT set_config('lock_timeout', least($1::int, nullif(l.setting::int, 0))::text, true) AS lock_limit,
    set_config('statement_timeout', least($2::int, nullif(s.setting::int, 0))::text, true) AS statement_limit
    FROM pg_settings l CROSS JOIN pg_settings s WHERE l.name = 'lock_timeout' AND s.name = 'statement_timeout'`) {
          const [lock, statement] = params.map(Number);
          requireOrder(phase === 'active' && !configured && params.length === 2 &&
            Number.isInteger(statement) && statement! > 0 && statement! <= 3500 &&
            Number.isInteger(lock) && lock! > 0 && lock! <= Math.min(3000, statement!));
          configured = true;
          return {rows: [{lock_limit: String(lock), statement_limit: String(statement)}]};
        } else if (q === 'BEGIN ISOLATION LEVEL READ COMMITTED') {
          requireOrder(phase === 'new');
          if (failBegin) {
            phase = 'failed';
            trace.push('BEGIN failed');
            throw new Error('Injected BEGIN failure');
          }
          trace.push('BEGIN');
          phase = 'active';
        } else if (q === 'COMMIT' || q === 'ROLLBACK') {
          requireOrder(phase === 'active' && configured);
          trace.push(q);
          phase = 'ended';
        } else {
          trace.push('unexpected control');
          assert.fail('Unexpected bulk control statement');
        }
        return {command: q.split(' ')[0], rows: []};
      },
    };
  }});
  const input = {task_ids: ['task', 'unchanged'], updates: {priority: 'p1'}, idempotency_key: 'bulk'};
  answer = textResult({...bulk, fields: ['priority', 'Private'], content: 'Old'});
  const unknown = errorResult('Check the original receipt before trying again.');
  assert.deepEqual(await humanTaskBulkUpdate(input, viewer), unknown);
  answer = textResult({success: true, updated_ids: ['task']});
  assert.deepEqual(await humanTaskBulkUpdate(input, viewer), unknown);
  failBegin = true;
  assert.deepEqual(await humanTaskBulkUpdate(input, viewer), {
    ...errorResult('This attempt made no change. Retry with the same input and reuse the key if supplied.'),
    structuredContent: {code: 'ATTEMPT_NOT_APPLIED', retryable: true},
  });
  // Inspect outside the handler too: it deliberately catches driver failures.
  const replay = ['BEGIN', 'member', 'token', 'lock', 'member', 'token lock', 'receipt', 'COMMIT', 'release'];
  assert.deepEqual(checkouts, [replay, replay, ['BEGIN failed', 'destroy']]);
  t.diagnostic('3 checkouts: 2 committed and released, 1 failed BEGIN destroyed before domain work');
});

test('wiki and project reads require a current workspace member', async t => {
  const viewer = {...ctx, scopes: ['read:wiki', 'read:workspace', 'write:wiki']};
  const membership:string[]=[];
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.startsWith('select "id", "role" from "org_members"')) {
      membership.push(q.text);
      return {rows:[]};
    }
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    queries.push(q.text);
    return {rows: []};
  });
  await humanMemoryList({}, viewer);
  await humanFetch({id: 'wiki:slug'}, viewer);
  const denied=await humanWikiUpsert({title: 'Page', content: 'Text', idempotency_key: 'retry'}, viewer);
  assert.deepEqual(denied,errorResult('Workspace membership required'));
  assert.equal(membership.length,1);
  assert.match(membership[0]!,/is_active/);
  await humanMemoryList({type:'fact'},viewer);
  await humanProjectGet({project_id: 'project'}, viewer);
  assert.equal(queries.length, 4);
  for (const q of queries) assert.match(q, /live_reader\.is_active = true/);
});

test('a missing project during an ordinary edit reports not found', async t => {
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) =>
    ({rows: q.text.startsWith('select') && q.text.includes('from "projects"') ? [['project']] : []}));
  const response = await humanProjectUpdate({project_id: 'project', name: 'Changed'}, ctx);
  assert.equal(response.isError, true);
  assert.match(response.content[0]!.text, /Project not found/);
});

for (const [kind, call] of [
  ['edit', () => humanTaskUpdate({task_id: 'task', patch: {priority: 'p1'}}, {...ctx, scopes: ['write:tasks']})],
  ['same assignee', () => humanTaskUpdate({task_id: 'task', patch: {assignee_id: 'writer'}}, {...ctx, scopes: ['write:tasks']})],
  ['same status', () => humanTaskTransition({task_id: 'task', status: 'todo'}, {...ctx, scopes: ['write:tasks']})],
] as const) {
  test('write-only task result omits private description on ' + kind, async t => {
    t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
    const values: Record<string, unknown> = {id: 'task', title: 'Secret', description: 'Private text',
      status: 'todo', priority: 'p2', assignee_id: 'writer', project_id: 'project'};
    const row = Object.keys(getTableColumns(tasks)).map(key => values[key] ?? null);
    t.mock.method(pg.Pool.prototype, 'query', async (query: {text: string}) => {
      if (query.text.startsWith('update "tasks"') || query.text.includes('from "tasks"')) return {rows: [row]};
      return {rows: []};
    });
    const result = await call();
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0]!.text), {id: 'task'});
  });
}

test('wiki source missing, hidden or lost during the write has one response and no unguarded lookup', async t => {
  const viewer = {...ctx, scopes: ['write:wiki', 'read:messages']};
  let inTransaction = false;
  const lookups: string[] = [];
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
    inTransaction = true;
    try { return await fn(db); } finally { inTransaction = false; }
  });
  let initiallyReadable = false;
  t.mock.method(pg.Pool.prototype, 'query', async (query: {text: string}) => {
    if (query.text.includes('from "messages"')) {
      lookups.push(query.text);
      return {rows: initiallyReadable && !inTransaction ? [['source', 'room', 'writer', 'Private']] : []};
    }
    if (query.text.includes('from "org_members"')) return {rows: [['member']]};
    if (query.text.includes('from "spaces"')) return {rows: [['room']]};
    return {rows: []};
  });
  for (const id of ['missing', 'hidden', 'removed']) {
    initiallyReadable = id === 'removed';
    lookups.length = 0;
    const result = await humanWikiUpsert({title: 'Page', content: 'Text', source_message_id: id}, viewer);
    assert.equal(result.isError, true);
    assert.equal(result.content[0]!.text, 'Source message not found or not visible');
    assert.equal(lookups.length, initiallyReadable ? 2 : 1);
    for (const statement of lookups) assert.match(statement, /space_members/);
  }
});

test('first project edits, no-ops, archive and view creation return references to write-only callers', async t => {
  const writer = {...ctx, scopes: ['write:tasks', 'write:workspace']};
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: []};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    if (q.text.startsWith('select "lead_id"')) return {rows: [[null]]};
    const data: Record<string, unknown> = {id: 'item', name: 'Private', config: {body: 'Private'}, is_archived: true};
    const table = q.text.includes('insert into "saved_views"') ? savedViews : projects;
    return {rows: [Object.keys(getTableColumns(table)).map(field => data[field] ?? null)]};
  });
  const project_id = 'item';
  for (const [call, expected] of [
    [() => humanProjectUpdate({project_id, name: 'New'}, writer), {updated: true}],
    [() => humanProjectUpdate({project_id, lead_id: null}, writer), {updated: false}],
    [() => humanProjectArchive({project_id}, writer), {archived: true}],
  ] as const) {
    assert.deepEqual(JSON.parse((await call()).content[0]!.text), {...expected, project: {id: 'item'}});
  }
  const view = await humanTaskSavedViewCreate({name: 'New', config: {}}, writer);
  assert.deepEqual(JSON.parse(view.content[0]!.text), {created: true, saved_view: {id: 'item'}});
});

test('lead edit distinguishes a deleted project from a concurrent lead change', async t => {
  let exists = false;
  let changed = false;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: []};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['owner', 'human', false]]};
    if (q.text.startsWith('select "role"')) return {rows: [['owner']]};
    if (q.text.startsWith('select "lead_id"')) return {rows: [['former']]};
    if (q.text.startsWith('update "projects"')) { changed = true; return {rows: []}; }
    return {rows: !changed || exists ? [['project']] : []};
  });
  for (exists of [false, true]) {
    changed = false;
    const response = await humanProjectUpdate({project_id: 'project', lead_id: null}, ctx);
    assert.equal(changed, true);
    assert.equal(response.isError, true);
    assert.match(response.content[0]!.text, exists ? /CONFLICT/ : /Project not found/);
  }
});

const protectedCases = [
  ['task_update',humanTaskUpdate,{task_id:'target',patch:{title:'Original'},idempotency_key:'retry'},'target'],
  ['task_saved_view_create',humanTaskSavedViewCreate,{name:'Original',config:{},idempotency_key:'retry'},'item'],
] as const;
for (const [name,call,input,resource] of protectedCases) {
  test(name+' never projects malformed or revoked guest history',async t=>{
    const port=await receiptPort(t);
    port.actor=personal(['write:tasks'],'guest');
    port.seed(name,input,resource);
    port.malformed=true;
    assert.deepEqual(await call(input,port.actor),uncertain);
    port.check('begin','lock','member','token','lookup','rollback','release');
    port.malformed=false;
    port.revoked=true;
    assert.deepEqual(await call(input,port.actor),forbidden);
    port.check('begin','lock','member','token','rollback','release');
    port.revoked=false;
    const verified=await call(input,port.actor);
    assert.ok(port.wasReplayed(verified));
    assert.equal(JSON.parse(verified.content[0]!.text).status,'already_completed');
    assert.doesNotMatch(JSON.stringify(verified),/target|Private|Original|Current|item/);
  });
}

test('inactive retries fail across domains while active guest retries remain private', async t => {
  const port=await receiptPort(t);
  const scopes=['write:wiki','write:calendar','write:tasks','write:workspace'];
  for (const [name,call,input] of [...unkeyedCases,...protectedCases] as const) {
    const keyed={...input,idempotency_key:'retry'};
    port.actor=personal(scopes);
    port.active=false;
    const inactive=await call(keyed,port.actor);
    assert.equal(inactive.isError,true);
    assert.doesNotMatch(inactive.content[0]!.text,/target|Private|already_completed/);
    assert.deepEqual(inactive,name.startsWith('task_') ? forbidden : errorResult('Workspace membership required'));
    port.active=true;
    port.actor=personal(scopes,'guest');
    const protectedCase=protectedCases.find(([operation])=>operation===name);
    if (protectedCase) port.seed(name,keyed,protectedCase[3]);
    const guest=await call(keyed,port.actor);
    assert.doesNotMatch(guest.content[0]!.text,/target|Private|Original|Current/);
    if (protectedCase) {
      assert.equal(guest.isError,false);
      assert.ok(port.wasReplayed(guest));
      assert.equal(JSON.parse(guest.content[0]!.text).status,'already_completed');
    } else if (name==='wiki_upsert' || name==='project_create') {
      assert.equal(guest.isError,true);
      assert.match(guest.content[0]!.text,/guest/i);
    } else assert.deepEqual(guest,unsupportedKey);
  }
  assert.equal(port.trace.filter(step=>step==='lookup').length,2);
});

test('saved view reads and unread messages guard membership in their data queries', async t => {
  const statements: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('saved_views') || q.text.includes('sm.last_read_at')) statements.push(q.text);
    if (q.text.includes('from "users"')) return {rows: [['Reader']]};
    return {rows: []};
  });
  const viewer = {...ctx, scopes: ['read:tasks']};
  await humanTaskSavedViewGet({saved_view_id: 'view'}, viewer);
  await humanTaskSavedViewList({}, viewer);
  await humanAttentionDigest({include_recent: false}, {...ctx, scopes: ['read:messages']});
  assert.equal(statements.length, 3);
  for (const statement of statements) assert.match(statement, /live_reader\.is_active = true/);
});

test('stale owner claims cannot query App records after a guest downgrade or deactivation', async t => {
  const queries: string[] = [];
  let active = true;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    return {rows: active && q.text.includes('from "org_members"') ? [['member', 'guest']] : []};
  });
  for (active of [true, false]) {
    queries.length = 0;
    const result = await humanSearch({query: 'Example'}, {...ctx, role: 'owner', scopes: ['read:modules']});
    assert.deepEqual(JSON.parse(result.content[0]!.text), []);
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /from "org_members"/);
    assert.doesNotMatch(queries[0]!, /module_records/);
    queries.length = 0;
    const fetched = await humanFetch({id: 'module_record:example'}, {...ctx, role: 'owner', scopes: ['read:modules']});
    assert.equal(fetched.isError, true);
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /from "org_members"/);
    assert.doesNotMatch(queries[0]!, /module_records/);
  }
});

test('write-only memory returns only an outcome for both direct writes and adapter projection', async t => {
  const writer = {...ctx, scopes: ['write:wiki']};
  const input = {title: 'Private', body: 'Text'};
  t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: [['private-slug', new Date()]]}));
  const direct = await humanMemoryWrite(input, writer);
  assert.deepEqual(JSON.parse(direct.content[0]!.text), {created: true});
  const adapter = memoryWriteAdapter(writer, input, async () => true);
  const projection = await adapter.project(db as unknown as Parameters<typeof adapter.project>[0], 'id');
  assert.deepEqual(projection, {created: true});
});

test('undecodable matches refuse inactive task, chat and calendar callers before revealing completion state', async t => {
  const port=await receiptPort(t);
  const calls = [
    ['task_update',humanTaskUpdate,{task_id:'target',patch:{title:'Original'},idempotency_key:'corrupt'}],
    ['message_post',humanMessagePost,args],
    ['send_message',humanSendMessage,args],
    ['calendar_event_create',humanCalendarEventCreate,{...calendarInput,idempotency_key:'corrupt'}],
    ['calendar_event_update',humanCalendarEventUpdate,{...calendarInput,idempotency_key:'corrupt'}],
    ['calendar_event_cancel',humanCalendarEventCancel,{...calendarInput,idempotency_key:'corrupt'}],
  ] as const;
  const scopes=['write:messages','write:tasks','write:calendar'];
  port.malformed=true;
  for (const [name,call,input] of calls) {
    const before=port.trace.filter(step=>step==='lookup').length;
    port.actor=personal(scopes);
    port.active=false;
    const inactive=await call(input,port.actor);
    assert.deepEqual(inactive,name==='task_update' ? forbidden : errorResult('Workspace membership required'));
    assert.equal(port.trace.filter(step=>step==='lookup').length,before);
    port.active=true;
    for (const role of ['member','guest'] as const) {
      port.actor=personal(scopes,role);
      port.seed(name,input,'target');
      const isCalendar=name.startsWith('calendar_');
      if (isCalendar) assert.deepEqual(await call(input,port.actor),unsupportedKey);
      const result=isCalendar
        ? await port.withIdempotency(name,input,port.actor,async()=>assert.fail('no mutation on corrupt history'))
        : await call(input,port.actor);
      assert.deepEqual(result,uncertain);
      assert.equal(port.wasReplayed(result),false);
    }
    // Exercise the decoder independently with a second invalid field. The
    // inactive request above must never contribute a history lookup.
    port.actor=personal(scopes);
    port.seed(name,input,'invalid receipt id');
    port.malformed=false;
    assert.deepEqual(await port.withIdempotency(name,input,port.actor,async()=>assert.fail('no effect')),uncertain);
    port.malformed=true;
    assert.equal(port.trace.filter(step=>step==='lookup').length,before+3);
  }
  assert.equal(port.trace.filter(s=>s==='lookup').length,3*calls.length);
  assert.deepEqual(port.trace.filter(s=>['task','message','room','view'].includes(s)),[]);
});
