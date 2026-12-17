import { createServer } from 'node:http';
import { Hono } from 'hono';
import { setupSocket } from '../src/socket.js';
import { eventRoutes } from '../src/routes/events.js';
import { documents } from '@deft/db/documents';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { readNoteDocument } from '../src/lib/legacy-notes.js';
import { docsTools, humanNoteArchive, humanNoteCreate, humanNoteUpdate } from '../src/lib/mcp-tools/human/domains/docs.js';
import { documentCreateReplay } from '../src/lib/mcp-tools/documents.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { teams, teamResources, notifications, projectSpaces, attentionItems, events, jobQueue, oauthAuditEvents, nativeCreateRequests, orgMembers, orgs, projects, tasks, taskActivity, taskComments, users, spaces, spaceMembers, messages, wikiOpsLog, wikiCitations, savedViews, wikiPages } from '@deft/db/schema';
import { closeDb, db, type DbTransaction } from '../src/lib/db.js';
import { runMcpWrite } from '../src/lib/mcp-receipts.js';
import { calendarCreateAdapter, humanCalendarEventUpdate, humanCalendarEventCancel, humanCalendarEventCreate } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { humanPlatformContext, memoryWriteAdapter, humanMemoryList, humanMemoryWrite, humanWikiUpsert } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { assignedTaskPage, humanTaskCreate, humanCommentOnTask, humanTaskGet, taskBodyPage, humanTaskUpdate, humanTaskTransition, humanProjectGet, humanProjectCreate, humanProjectUpdate, humanProjectArchive, humanTaskSavedViewGet, humanTaskSavedViewList, humanTaskSavedViewCreate, humanTaskBulkUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { withIdempotency } from '../src/lib/mcp-tools/human/idempotency.js';
import { textResult } from '../src/lib/mcp-tools/types.js';
import { humanMessagePost, humanMessagesRecent, humanMessagesSearch, humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { humanFetch, humanSearch } from '../src/lib/mcp-tools/human/domains/search.js';
import { humanAttentionDigest, humanAttentionList, humanInboxList, humanInboxMarkAllRead } from '../src/lib/mcp-tools/human/domains/triage.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { humanTeamGet, humanTeamContext, humanMemberGet, humanMemberList, humanResolveMember, humanResolveTargets, humanResolveSpace, humanSpaceGet, humanSpaceList } from '../src/lib/mcp-tools/human/domains/people.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
if (process.env.DEFT_API_TEST_SHARD && !url) throw new Error('Parity tests require a disposable database');
after(closeDb);

test('native writes and receipts agree, retries read current permissions and never repeat effects', { skip: !url }, async t => {
  const orgId = randomUUID(), userId = randomUUID(), other = randomUUID();
  const room = randomUUID(), source = randomUUID();
  const ctx = { org_id: orgId, user_id: userId, role: 'member' as const,
    scopes: ['read:messages', 'read:workspace', 'read:tasks', 'read:wiki', 'read:calendar', 'write:wiki', 'write:calendar'] };
  const sockets = setupSocket(createServer());
  t.after(async () => { await sockets.close(); });
  const broadcast = t.mock.method(sockets.of('/').adapter, 'broadcast');
  const secret = randomBytes(32);
  const identity = { orgId, userId, credential: { family: 'personal' as const, tokenId: randomUUID() }, key: 'one' };
  const membership = and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId));
  const credential = async () => true;
  await db.insert(orgs).values({ id: orgId, name: 'Example', slug: orgId });
  try {
    await db.insert(users).values([{ id: userId, name: 'Writer' }, { id: other, name: 'Other', email: other + '@example.test' }]);
    await db.insert(orgMembers).values([userId, other].map(user_id => ({ org_id: orgId, user_id, role: 'member' as const })));
    const scopes = [...ctx.scopes,'write:workspace','write:messages','write:tasks'];
    const {issuePersonalMcpToken} = await import('../src/lib/mcp-token.js');
    const {writeScope, wasReplayed} = await import('../src/lib/mcp-tools/human/idempotency.js');
    const {mcpIntent} = await import('../src/lib/mcp-intent.js');
    const {env} = await import('../src/lib/env.js');
    const {createHmac} = await import('node:crypto');
    const signingKey = createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest();
    const {tokenId} = await issuePersonalMcpToken({orgId,userId,createdBy:userId,name:'Reference test',scopes});
    const live = {...ctx,principal_kind:'human' as const,token_id:tokenId};
    const prove = async (operation:string, key:string, payload:Record<string,unknown>, resource_id:string) => {
      const intent = mcpIntent(signingKey,writeScope(operation,key,live),payload);
      await db.insert(nativeCreateRequests).values({...intent,resource_id});
      return intent;
    };
    const unchanged = async () => ({
      calendar: await db.select().from(events).where(eq(events.org_id,orgId)).orderBy(events.id),
      notices: await db.select().from(notifications).where(eq(notifications.org_id,orgId)).orderBy(notifications.id),
      projects: await db.select().from(projects).where(eq(projects.org_id,orgId)).orderBy(projects.id),
      wiki: await db.select().from(wikiPages).where(eq(wikiPages.org_id,orgId)).orderBy(wikiPages.id),
      history: await db.select().from(nativeCreateRequests).where(eq(nativeCreateRequests.org_id,orgId)).orderBy(nativeCreateRequests.id),
      legacy: await db.select().from(oauthAuditEvents).where(eq(oauthAuditEvents.org_id,orgId)).orderBy(oauthAuditEvents.id),
    });
    const unsupported = async (call:()=>Promise<ReturnType<typeof textResult>>) => {
      const before = await unchanged();
      assert.deepEqual(await call(),{isError:true,structuredContent:{code:'VALIDATION_ERROR'},
        content:[{type:'text',text:'VALIDATION_ERROR: idempotency_key is not accepted for this tool.'}]});
      assert.deepEqual(await unchanged(),before);
    };
    const missingProof = await humanTaskCreate({title:'No proof',project_id:randomUUID(),idempotency_key:'unproved'},
      {...live,scopes:['write:tasks']});
    assert.match(missingProof.content[0]!.text,/^UNKNOWN_COMPLETION:/);
    assert.deepEqual((await unchanged()).history,[]);


    await db.insert(spaces).values({id: room, org_id: orgId, name: 'Readable', type: 'public'});
    await db.insert(messages).values({id: source, org_id: orgId, user_id: other, space_id: room, content: 'Source'});
    for (const target of [{space_id: room}, {space_name: 'Readable'}, {source_message_id: source}]) {
      const result = await humanWikiUpsert({scope: 'space', title: 'Unjoined', content: 'Text', ...target}, ctx);
      assert.equal(result.isError, true);
      assert.match(result.content[0]!.text, /Not a member of this space/);
    }
    assert.deepEqual(await db.select().from(wikiPages).where(eq(wikiPages.org_id, orgId)), []);
    const payload = { title: 'Agenda', body: 'Meeting notes' };
    const memory = () => runMcpWrite({ ...memoryWriteAdapter(ctx, payload, credential), secret, payload,
      scope: { ...identity, operation: 'memory_write' }, compatibility: 'new' });
    assert.equal((await humanMemoryWrite(payload, ctx)).isError, false);
    const first = await memory();
    assert.ok(first.value && 'slug' in first.value);
    assert.equal((await memory()).replayed, true);
    const pages = await db.select({ title: wikiPages.title, content: wikiPages.content, scope: wikiPages.scope,
      summary: wikiPages.summary, metadata: wikiPages.metadata }).from(wikiPages).where(eq(wikiPages.org_id, orgId));
    assert.equal(pages.length, 2);
    assert.deepEqual(pages[0], pages[1]);
    await db.update(wikiPages).set({ scope: 'user', user_id: other })
      .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.slug, first.value.slug)));
    assert.deepEqual(await memory(), { replayed: true, value: undefined });
    assert.equal((await humanFetch({id: 'wiki:' + first.value.slug}, ctx)).isError, true);
    await db.insert(spaceMembers).values({space_id: room, user_id: userId});
    const joinedInput = {scope:'space' as const,title:'Joined',content:'Text',source_message_id:source};
    await unsupported(()=>humanWikiUpsert({...joinedInput,idempotency_key:'joined'},live));
    const joined = await humanWikiUpsert(joinedInput,live);
    assert.equal(joined.isError, false);
    const wikiState = async () => ({
      pages: await db.select().from(wikiPages).where(eq(wikiPages.org_id, orgId)).orderBy(wikiPages.id),
      citations: await db.select().from(wikiCitations).where(eq(wikiCitations.org_id, orgId)),
      operations: await db.select().from(wikiOpsLog).where(eq(wikiOpsLog.org_id, orgId)).orderBy(wikiOpsLog.id),
    });
    const beforeWiki = await wikiState();
    const noMessages = {...ctx, scopes: ctx.scopes.filter(scope => scope !== 'read:messages')};
    for (const title of ['Another', 'Joined']) {
      const result = await humanWikiUpsert({scope: 'space', title, content: 'Changed', source_message_id: source,
        idempotency_key: 'without-messages-' + title}, noMessages);
      assert.equal(result.isError, true);
      assert.match(result.content[0]!.text, /read:messages/);
      assert.deepEqual(await wikiState(), beforeWiki);
    }
    const post = {space_id: room, content: 'Source', idempotency_key: 'post'};
    const chat = {...live, scopes:['write:messages','read:messages']};
    const authored = randomUUID();
    const postPayload = {space_id:room, content:'Source'};
    const absent = await humanMessagePost(post,chat);
    assert.match(absent.content[0]!.text,/^UNKNOWN_COMPLETION:/);
    assert.equal((await humanMessagePost(post,{...chat,token_id:undefined})).isError,true);
    await db.insert(messages).values({id:authored,org_id:orgId,user_id:userId,...postPayload});
    await prove('message_post',post.idempotency_key,postPayload,authored);
    await db.update(messages).set({content:'Edited'}).where(and(eq(messages.org_id,orgId),eq(messages.id,authored)));
    const verified = await humanMessagePost(post,chat);
    assert.ok(wasReplayed(verified));
    assert.equal(JSON.parse(verified.content[0]!.text).id,authored);
    const livePost = JSON.parse((await humanMessagePost(post, chat)).content[0]!.text);
    assert.equal(livePost.content, 'Edited');
    assert.equal(livePost.space_id, room);
    for (const key of ['url', 'space_name', 'target_kind']) assert.ok(!(key in livePost));
    const limited = await humanMessagePost(post, {...chat, scopes: ['write:messages']});
    assert.deepEqual(JSON.parse(limited.content[0]!.text), {id:authored});
    const meeting = { title: 'Meeting', start: '2026-01-01T10:00:00Z', end: '2026-01-01T11:00:00Z' };
    const create = () => runMcpWrite({ ...calendarCreateAdapter(ctx, meeting, credential), secret, payload: meeting,
      scope: { ...identity, operation: 'calendar_event_create' }, compatibility: 'new' });
    let webRole = 'member';
    const web = new Hono();
    web.use('*', async (c, next) => {
      c.set('user', { id: userId, org_id: orgId, email: null, role: webRole } as never);
      await next();
    });
    web.route('/api/events', eventRoutes);
    const response = await web.request('/api/events', {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(meeting),
    });
    assert.equal(response.status, 201);
    assert.equal(broadcast.mock.callCount(), 0);
    assert.deepEqual(await db.select().from(jobQueue).where(eq(jobQueue.org_id, orgId)), []);
    const saved = await create();
    assert.ok(saved.value);
    const twins = await db.select({ title: events.title, metadata: events.metadata, actor: events.actor,
      owner: events.user_id, start: events.timestamp }).from(events).where(eq(events.org_id, orgId));
    assert.equal(twins.length, 2);
    assert.deepEqual(twins[0], twins[1]);
    const event_id = saved.value.event.id;
    const change = (fields: Record<string, string>) => humanCalendarEventUpdate({event_id, ...fields}, ctx);
    const edits = await Promise.all([change({location: 'New room'}), change({end: '2026-01-01T12:00:00Z'})]);
    assert.ok(edits.every(edit => !edit.isError));
    const eventWhere = and(eq(events.org_id, orgId), eq(events.id, event_id));
    const [edited] = await db.select().from(events).where(eventWhere);
    assert.deepEqual(edited?.metadata, { ...(twins[0]!.metadata as object), location: 'New room', end: '2026-01-01T12:00:00.000Z' });
    const writeOnly = {...live, scopes:['write:calendar']};
    await unsupported(()=>humanCalendarEventCreate({...meeting,title:'Separate',idempotency_key:'only-create'},writeOnly));
    const createLimited = () => humanCalendarEventCreate({...meeting,title:'Separate'},writeOnly);
    const initialCalendar = await createLimited();
    assert.equal(initialCalendar.isError, false);
    const firstCalendar = JSON.parse(initialCalendar.content[0]!.text);
    const separate = firstCalendar.event.id;
    assert.equal(typeof separate, 'string');
    assert.deepEqual(firstCalendar, {created: true, event: {id: separate}});
    const independent = JSON.parse((await createLimited()).content[0]!.text);
    assert.notEqual(independent.event.id,separate);
    assert.deepEqual(independent,{created:true,event:{id:independent.event.id}});
    const separateWhere = and(eq(events.org_id, orgId), eq(events.id, separate));
    await unsupported(()=>humanCalendarEventUpdate({event_id:separate,location:'Changed',idempotency_key:'only-edit'},writeOnly));
    const updateLimited = () => humanCalendarEventUpdate({event_id:separate,location:'Changed'},writeOnly);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(JSON.parse((await updateLimited()).content[0]!.text), {updated: true, event: {id: separate}});
    }
    const [changed] = await db.select().from(events).where(separateWhere);
    assert.equal((changed!.metadata as Record<string, unknown>).location, 'Changed');
    await unsupported(()=>humanCalendarEventUpdate({event_id:separate,location:'',idempotency_key:'clear'},writeOnly));
    await humanCalendarEventUpdate({event_id:separate,location:''},writeOnly);
    const [cleared] = await db.select().from(events).where(separateWhere);
    assert.equal((cleared!.metadata as Record<string, unknown>).location, null);
    await db.update(events).set({metadata: {start: meeting.start}}).where(separateWhere);
    const invalid = await humanCalendarEventUpdate({event_id: separate, start: meeting.start}, writeOnly);
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0]!.text, /Invalid date format/);
    for (const target of [separate,independent.event.id]) {
      await unsupported(()=>humanCalendarEventCancel({event_id:target,idempotency_key:'only-cancel'},writeOnly));
      const cancelled = await humanCalendarEventCancel({event_id:target},writeOnly);
      assert.deepEqual(JSON.parse(cancelled.content[0]!.text),{cancelled:true});
      assert.deepEqual(await db.select().from(events).where(and(eq(events.org_id,orgId),eq(events.id,target))),[]);
    }
    assert.deepEqual(await db.select().from(events).where(separateWhere), []);
    const repeated = await humanCalendarEventUpdate({event_id, location: 'New room'}, writeOnly);
    assert.doesNotMatch(repeated.content[0]!.text, /New room|Meeting|metadata|url/);
    await db.update(events).set({event_type: 'other'}).where(eventWhere);
    assert.equal((await change({title: 'Wrong type'})).isError, true);
    assert.equal((await humanCalendarEventCancel({event_id}, ctx)).isError, true);
    await db.update(events).set({event_type: 'calendar_event'}).where(eventWhere);
    await db.update(orgMembers).set({is_active: false}).where(membership);
    assert.equal((await change({title: 'Inactive'})).isError, true);
    assert.equal((await humanCalendarEventCancel({event_id}, ctx)).isError, true);
    assert.equal((await humanCalendarEventCreate({...meeting, title: 'Inactive'}, ctx)).isError, true);
    await db.update(orgMembers).set({is_active: true}).where(membership);
    assert.equal((await db.select().from(events).where(eventWhere))[0]?.title, meeting.title);
    await db.update(events).set({ title: 'Rescheduled' }).where(and(eq(events.org_id, orgId), eq(events.id, saved.value.event.id)));
    const fresh = (await create()).value?.event;
    assert.ok(fresh && 'title' in fresh);
    assert.equal(fresh.title, 'Rescheduled');
    await unsupported(()=>humanCalendarEventCancel({event_id,idempotency_key:'cancel'},live));
    const cancel = () => humanCalendarEventCancel({event_id},live);
    assert.equal((await cancel()).isError, false);
    await db.update(orgMembers).set({is_active: false}).where(membership);
    assert.equal((await cancel()).isError, true);
    assert.equal((await humanMessagePost(post, chat)).isError, true);
    await db.update(orgMembers).set({is_active: true}).where(membership);
    assert.deepEqual(await create(), { replayed: true, value: undefined });
    assert.deepEqual(await db.select().from(jobQueue).where(eq(jobQueue.org_id, orgId)), []);

    assert.equal(broadcast.mock.callCount(), 0);
    const missing = randomUUID();
    const documentReceipt = await documentCreateReplay(ctx)({ content: [{ type: 'text',
      text: JSON.stringify({document_id: missing, title: 'Former title'}) }] });
    assert.deepEqual(JSON.parse(documentReceipt.content[0]!.text), {created: true});

    await db.update(orgMembers).set({ role: 'guest' }).where(membership);
    webRole = 'guest';
    const guestMeeting = {...meeting, title: 'Guest'};
    assert.equal((await web.request('/api/events', {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(guestMeeting),
    })).status, 201);
    assert.equal((await humanCalendarEventCreate(guestMeeting, {...ctx, role: 'guest'})).isError, false);
    const guestEvents = await db.select({metadata: events.metadata, owner: events.user_id, start: events.timestamp})
      .from(events).where(and(eq(events.org_id, orgId), eq(events.title, 'Guest')));
    assert.equal(guestEvents.length, 2);
    assert.deepEqual(guestEvents[0], guestEvents[1]);
    await assert.rejects(memory(), { code: 'FORBIDDEN' });
    assert.deepEqual(await humanMemberGet({user_id: other}, ctx), await humanMemberGet({user_id: randomUUID()}, ctx));
    const project_id = randomUUID(), hidden = randomUUID(), parent = randomUUID();
    await db.insert(projects).values([{id: project_id, org_id: orgId, name: 'Visible', prefix: 'V'},
      { id: hidden, org_id: orgId, name: 'Unrelated', prefix: 'H' }]);
    await db.insert(tasks).values({ id: parent, org_id: orgId, project_id: hidden, created_by: other, title: 'Parent', number: 1 });
    const description = 'x'.repeat(511) + String.fromCodePoint(0x1f34e) + 'long text '.repeat(120);
    await db.insert(tasks).values(Array.from({length: 51}, (_, i) => ({
      org_id: orgId, project_id, number: i+1, title: 'Task ' + i, created_by: other, assignee_id: userId,
      updated_at: new Date(1700000000000 + Math.floor(i / 2) * 1234), description, parent_task_id: parent,
    })));
    for (const limit of [1, 20, 50]) {
      const ids = new Set<string>();
      let after;
      do {
        const page = await assignedTaskPage({limit}, ctx, after);
        for (const row of page.items) {
          assert.equal(row.parent_task_id, null);
          assert.equal(ids.has(row.id), false);
          ids.add(row.id);
        }
        if (page.next) {
          const last = page.items.at(-1)!;
          assert.deepEqual(page.next, {id: last.id, updated_at: last.updated_at});
          assert.equal(Date.parse(page.next.updated_at), 1700000000000 + Math.floor((Number(last.number) - 1) / 2) * 1234);
        }
        after = page.next;
      } while (after);
      assert.equal(ids.size, 51);
    }
    const child = (await assignedTaskPage({limit: 1}, ctx)).items[0]!.id;
    const created_at = new Date('2026-01-01T01:02:03.456Z');
    const entry = {org_id: orgId, task_id: child, user_id: other, created_at};
    await db.insert(taskComments).values({...entry, content: 'Comment'});
    await db.insert(taskActivity).values({...entry, action: 'commented'});
    await db.insert(taskComments).values({...entry, content: 'Removed text', is_deleted: true});
    const detail = JSON.parse((await humanTaskGet({task_id: child}, ctx)).content[0]!.text);
    for (const item of [detail.recent_comments[0], detail.recent_activity[0]]) {
      assert.equal(item.created_at, created_at.toISOString());
      assert.equal(item.user_email, null);
    }
    assert.equal(detail.task.created_by_email, null);
    assert.equal(detail.recent_comments.length, 1);
    assert.ok(!JSON.stringify(detail).includes('Removed text'));
    for (const response of [await humanFetch({id: 'task:' + child}, ctx), await humanTaskGet({task_id: child}, ctx),
      await humanAttentionDigest({}, {...ctx, scopes: ['read:tasks']})]) {
      assert.equal(response.isError, false);
      const text = response.content[0]!.text;
      assert.ok(!text.includes(parent) && !text.includes(hidden) && !text.includes('Unrelated'));
    }
    assert.equal(JSON.parse((await humanTaskGet({task_id: child}, ctx)).content[0]!.text).task.description, description);
    let body = '';
    let cursor;
    do {
      const page = await taskBodyPage(ctx, child, 'description', cursor);
      assert.ok(page);
      body += page.text;
      cursor = page.next;
    } while (cursor);
    assert.equal(body, description);
    await db.update(orgMembers).set({is_active: false}).where(membership);
    await assert.rejects(create(), { code: 'FORBIDDEN' });
    assert.equal((await humanTaskGet({task_id: child}, ctx)).isError, true);
    assert.equal((await humanProjectGet({project_id}, ctx)).isError, true);
    assert.deepEqual(JSON.parse((await humanMemoryList({}, ctx)).content[0]!.text), []);
    const joinedPage = JSON.parse(joined.content[0]!.text);
    assert.equal((await humanFetch({id: 'wiki:' + joinedPage.slug}, ctx)).isError, true);
    const inactiveWiki = await humanWikiUpsert({title: 'Joined', content: 'Text', idempotency_key: 'joined'}, ctx);
    assert.equal(inactiveWiki.isError, true);
    assert.ok(!JSON.stringify(inactiveWiki).includes(joinedPage.id));
    assert.doesNotMatch(inactiveWiki.content[0]!.text, /Joined|slug|url/);
    const revoked = {...live, role: 'guest' as const, scopes};
    const writer = {...ctx, scopes: [...ctx.scopes, 'write:tasks', 'write:workspace']};
    // Retain the room link and lead assignment after workspace membership ends.
    const led = and(eq(projects.org_id, orgId), eq(projects.id, hidden));
    await db.update(projects).set({lead_id: userId}).where(led);
    await db.insert(projectSpaces).values({project_id, space_id: room});
    const notice = randomUUID();
    await db.insert(notifications).values({id: notice, org_id: orgId, user_id: userId, title: 'Unread', type: 'system'});
    const inactiveEffects = async () => ({
      spaces: (await db.select().from(spaces).where(eq(spaces.org_id, orgId))).length,
      messages: (await db.select().from(messages).where(eq(messages.org_id, orgId))).length,
      jobs: (await db.select().from(jobQueue).where(eq(jobQueue.org_id, orgId))).length,
      tasks: (await db.select({id: tasks.id}).from(tasks).where(eq(tasks.org_id, orgId))).length,
      counters: await db.select({counter: projects.task_counter}).from(projects).where(eq(projects.org_id, orgId)).orderBy(projects.id),
      activity: (await db.select().from(taskActivity).where(eq(taskActivity.org_id, orgId))).length,
      attention: (await db.select().from(attentionItems).where(eq(attentionItems.org_id, orgId))).length,
      receipts: (await db.select().from(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, orgId))).length,
      broadcasts: broadcast.mock.callCount(),
    });
    const workspaceCalls = (actor: typeof ctx, filtered = true) => [
      () => humanPlatformContext({trigger: {space_id: room, triggering_message_id: source}}, actor),
      () => humanAttentionDigest({space_id: filtered ? room : undefined, include_recent: false}, actor),
    ];
    for (const actor of [ctx, {...ctx, scopes: ['read:workspace']}]) {
      for (const [index, call] of workspaceCalls(actor).entries()) {
        const denied = await call();
        assert.equal(denied.isError === true, index === 0);
        if (index === 1) assert.deepEqual(JSON.parse(denied.content[0]!.text).workspace, {});
        assert.ok(!denied.content[0]!.text.includes(orgId) && !denied.content[0]!.text.includes(userId));
        assert.doesNotMatch(denied.content[0]!.text, /Writer|Visible|Unrelated|Example/);
      }
    }
    const inactiveState = async () => ({effects: await inactiveEffects(), stored: await unchanged()});
    const inactiveBefore = await inactiveState();
    assert.deepEqual(await humanAttentionList({}, writer), textResult({items: [], counts: {}}));
    assert.deepEqual(await humanInboxList({unread_only: false}, writer), textResult([]));
    for (const linkedProject of [project_id, hidden]) {
      const input = {project_id: linkedProject, title: 'Inactive linked', source_message_id: source,
        assignee_name: 'Ambiguous', idempotency_key: randomUUID()};
      for (const actor of [writer, revoked]) {
        assert.deepEqual(await humanTaskCreate(input, actor),
          textResult('FORBIDDEN: This connection cannot perform the requested action.', true));
      }
    }
    for (const call of [
      () => humanMessagePost({space_id: room, content: 'Inactive post', idempotency_key: randomUUID()}, chat),
      () => humanSendMessage({space_id: room, content: 'Inactive send', idempotency_key: randomUUID()}, chat),
      () => humanSendMessage({thread_id: source, content: 'Inactive reply', idempotency_key: randomUUID()}, chat),
      () => humanSendMessage({user_id: other, content: 'Inactive direct', idempotency_key: randomUUID()}, chat),
      () => humanTaskCreate({project_id, title: 'Inactive room', assignee_id: other, idempotency_key: randomUUID()}, writer),
      () => humanTaskCreate({project_id: hidden, title: 'Inactive lead', assignee_id: other, idempotency_key: randomUUID()}, writer),
      () => humanInboxMarkAllRead({idempotency_key: randomUUID()}, writer),
    ]) assert.equal((await call()).isError, true);
    assert.deepEqual(await inactiveState(), inactiveBefore);
    assert.equal((await db.select().from(notifications).where(eq(notifications.id, notice)))[0]!.is_read, false);
    await db.delete(notifications).where(eq(notifications.org_id, orgId));
    await db.delete(projectSpaces).where(eq(projectSpaces.space_id, room));
    await db.update(projects).set({lead_id: null}).where(led);
    assert.equal((await humanTaskUpdate({task_id: child, patch: {title: 'Inactive'}}, writer)).isError, true);
    assert.equal((await humanTaskTransition({task_id: child, status: 'done'}, writer)).isError, true);
    await db.update(orgMembers).set({is_active: true, role: 'owner'}).where(membership);
    const owner = {...live,role:'owner' as const,scopes};
    const privateRoom = randomUUID(), privateSource = randomUUID();
    await db.insert(spaces).values({id: privateRoom, org_id: orgId, name: 'Hidden source', type: 'private'});
    await db.insert(messages).values({id: privateSource, org_id: orgId, user_id: other, space_id: privateRoom, content: 'Hidden source'});
    const beforeHidden = await inactiveState();
    for (const linkedProject of [project_id, hidden]) {
      const denied = await humanTaskCreate({project_id: linkedProject, title: 'Inactive linked', source_message_id: privateSource,
        assignee_name: 'Ambiguous'}, owner);
      assert.deepEqual(denied, textResult('Source message not found or not visible', true));
      assert.deepEqual(await inactiveState(), beforeHidden);
    }
    await db.delete(messages).where(and(eq(messages.org_id, orgId), eq(messages.id, privateSource)));
    await db.delete(spaces).where(and(eq(spaces.org_id, orgId), eq(spaces.id, privateRoom)));
    await unsupported(()=>humanInboxMarkAllRead({idempotency_key:randomUUID()},owner));
    assert.deepEqual(await humanInboxMarkAllRead({},owner),textResult({marked_read:0}));
    for (const scope of ['read:workspace','read:calendar','read:tasks']) {
      for (const filter of [{space_id: room}, {space_name:'Readable'}]) {
        const refused = await humanAttentionDigest(filter, {...ctx, scopes:[scope]});
        assert.equal(refused.isError, true);
        assert.equal(refused.content[0]!.text, 'Missing MCP scope: read:messages');
      }
    }
    for (const call of workspaceCalls({...ctx, scopes: ['read:workspace']}, false)) {
      const active = await call();
      assert.equal(active.isError, false);
      const response = JSON.parse(active.content[0]!.text);
      assert.equal((response.workspace ?? response).org.id, orgId);
      assert.equal((response.workspace ?? response).user.id, userId);
      if (response.user) assert.equal(response.user.role, 'owner');
    }
    const parentWhere = and(eq(projects.org_id, orgId), eq(projects.id, hidden));
    const readChild = async () => JSON.parse((await humanTaskGet({task_id: child}, ctx)).content[0]!.text).task;
    assert.equal((await readChild()).parent_task_id, parent);
    await db.update(projects).set({is_deleted: true}).where(parentWhere);
    assert.equal((await readChild()).parent_task_id, null);
    assert.equal((await assignedTaskPage({limit: 1}, ctx)).items[0]!.parent_task_id, null);
    assert.ok(!(await humanFetch({id: 'task:' + child}, ctx)).content[0]!.text.includes(parent));
    const taskOnly = {...ctx, scopes: ['write:tasks']};
    for (const call of [
      {name:'task_update', key:'rename', payload:{task_id:child,patch:{title:'Renamed'}}, run:humanTaskUpdate},
      {name:'task_update', key:'same-user', payload:{task_id:child,patch:{assignee_id:userId}}, run:humanTaskUpdate},
      {name:'task_transition', key:'same-status', payload:{task_id:child,status:'backlog'}, run:humanTaskTransition},
    ] as const) {
      const actor = {...owner,scopes:taskOnly.scopes};
      const keyed = {...call.payload,idempotency_key:call.key};
      const send = (withKey:boolean) => call.name === 'task_update'
        ? call.run(withKey ? {...call.payload,idempotency_key:call.key} : call.payload,actor)
        : call.run(withKey ? {...call.payload,idempotency_key:call.key} : call.payload,actor);
      assert.match((await send(true)).content[0]!.text,/^UNKNOWN_COMPLETION:/);
      const initial = await send(false);
      assert.deepEqual(JSON.parse(initial.content[0]!.text),{id:child});
      await prove(call.name,keyed.idempotency_key,call.payload,child);
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await send(true);
        assert.ok(wasReplayed(result));
        assert.deepEqual(JSON.parse(result.content[0]!.text), {id: child});
        assert.ok(!result.content[0]!.text.includes(description));
      }
    }
    const currentChild = await readChild();
    assert.equal(currentChild.title, 'Renamed');
    assert.equal(currentChild.description, description);
    // Historical callbacks alone never prove that a request completed.
    const wiki = JSON.parse(joined.content[0]!.text);
    assert.equal(wiki.operation,'created');
    assert.ok(wiki.id);
    assert.deepEqual(await db.select({id:wikiPages.id}).from(wikiPages)
      .where(and(eq(wikiPages.org_id,orgId),eq(wikiPages.id,wiki.id))),[{id:wiki.id}]);
    const wikiOnly = {...owner, scopes:['write:wiki']};
    let pageId: string | undefined;
    for (const operation of ['created', 'updated']) {
      const page = {title:'Private heading',content:operation,scope:'user' as const};
      await unsupported(()=>humanWikiUpsert({...page,idempotency_key:'wiki-'+operation},wikiOnly));
      const initial = JSON.parse((await humanWikiUpsert(page,wikiOnly)).content[0]!.text);
      assert.ok(initial.id);
      pageId ??= initial.id;
      assert.deepEqual(initial, {operation, id: pageId});
      const history = await withIdempotency('wiki_upsert',{...page,idempotency_key:'wiki-'+operation},wikiOnly,
        async()=>assert.fail('Historical lookup cannot authorize a write'));
      assert.match(history.content[0]!.text,/^UNKNOWN_COMPLETION:/);
      assert.deepEqual(await db.select({id:wikiPages.id,content:wikiPages.content}).from(wikiPages)
        .where(and(eq(wikiPages.org_id,orgId),eq(wikiPages.id,initial.id))),[{id:initial.id,content:operation}]);
    }
    // No conversation exists for this pair. Both directions start independently.
    const deftyId = await ensureDeftyMembership(orgId);
    await db.insert(spaceMembers).values({space_id: room, user_id: deftyId});
    const activeRoster = JSON.parse((await humanSpaceGet({space_id: room}, chat)).content[0]!.text);
    assert.ok(activeRoster.members.some((person: {id: string}) => person.id === deftyId));
    await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, deftyId)));
    const dms = () => db.select({id: spaces.id}).from(spaces).where(and(eq(spaces.org_id, orgId), eq(spaces.type, 'dm')));
    assert.deepEqual(await dms(), []);
    const outbound = {...chat,role:'owner' as const};
    const inboundToken = await issuePersonalMcpToken({orgId,userId:other,createdBy:other,name:'Inbound',scopes:chat.scopes});
    const inbound = {...chat,user_id:other,token_id:inboundToken.tokenId};
    assert.notEqual(outbound.token_id,inbound.token_id);
    const noProof = textResult('UNKNOWN_COMPLETION: Check the original receipt before trying again.',true);
    const hiddenResult = textResult('NOT_FOUND: The item is no longer available.',true);
    const observed = async () => ({
      ...await inactiveEffects(),
      proof:await db.select().from(nativeCreateRequests).where(eq(nativeCreateRequests.org_id,orgId)).orderBy(nativeCreateRequests.id),
      comments:await db.select().from(taskComments).where(eq(taskComments.org_id,orgId)).orderBy(taskComments.id),
      posts:await db.select().from(messages).where(eq(messages.org_id,orgId)).orderBy(messages.id),
      work:await db.select().from(tasks).where(eq(tasks.org_id,orgId)).orderBy(tasks.id),
    });
    const unchangedCall = async (run:()=>Promise<ReturnType<typeof textResult>>) => {
      const before = await observed();
      const answer = await run();
      assert.deepEqual(await observed(),before);
      return answer;
    };
    const verifiedReplay = async (run:()=>Promise<ReturnType<typeof textResult>>) => {
      const result = await unchangedCall(run);
      assert.ok(wasReplayed(result),result.content[0]!.text);
      return JSON.parse(result.content[0]!.text);
    };
    const deliveryProof = async (actor:typeof outbound|typeof inbound, name:'send_message'|'message_post',
      key:string, payload:Record<string,unknown>, id:string, space:string) => {
      const rows = await db.select({user:messages.user_id,space:messages.space_id,body:messages.content}).from(messages)
        .where(and(eq(messages.org_id,orgId),eq(messages.id,id),eq(messages.is_deleted,false)));
      assert.deepEqual(rows,[{user:actor.user_id,space,body:payload.content}]);
      const intent = mcpIntent(signingKey,writeScope(name,key,actor),payload);
      await db.insert(nativeCreateRequests).values({...intent,resource_id:id});
    };
    await t.test('legacy delivery metadata cannot establish a completed native intent',async()=>{
      const legacyId=randomUUID();
      const args={user_id:other,content:'First outbound',idempotency_key:'legacy-only'};
      await db.insert(oauthAuditEvents).values({id:legacyId,org_id:orgId,user_id:userId,
        client_id:'personal-token:'+outbound.token_id,event:'mcp_idempotency_result',
        metadata:{tool_name:'send_message',idempotency_key:args.idempotency_key,
          result:textResult({id:source,content:'Private stale text',target_user_id:other})}});
      try {
        assert.deepEqual(await unchangedCall(()=>humanSendMessage(args,outbound)),noProof);
      } finally {
        await db.delete(oauthAuditEvents).where(and(eq(oauthAuditEvents.org_id,orgId),eq(oauthAuditEvents.id,legacyId)));
      }
    });
    const contacts = [
      {actor:outbound,payload:{user_id:other,content:'First outbound'},key:'first-out'},
      {actor:inbound,payload:{user_id:userId,content:'First inbound'},key:'first-in'},
    ];
    const repeatContacts = () => Promise.all(contacts.map(({actor,payload,key})=>
      humanSendMessage({...payload,idempotency_key:key},actor)));
    await t.test('fresh contact keys cannot start a conversation or enqueue delivery',async()=>{
      const before=await observed();
      assert.deepEqual(await repeatContacts(),[noProof,noProof]);
      assert.deepEqual(await observed(),before);
      assert.deepEqual(await dms(),[]);
    });

    const firstContacts = contacts.map(({payload,actor})=>()=>humanSendMessage(payload,actor));
    const proofsBefore = (await observed()).proof.length;
    const beforeContacts = await inactiveEffects();
    const sentTogether = await Promise.all(firstContacts.map(call => call()));
    for (const reply of sentTogether) assert.equal(reply.isError, false, reply.content[0]!.text);
    const conversations = await dms();
    assert.equal(conversations.length, 1);
    const dm = conversations[0]!.id;
    for (const reply of sentTogether) assert.equal(JSON.parse(reply.content[0]!.text).space_id, dm);
    const participants = await db.select({id: spaceMembers.user_id}).from(spaceMembers).where(eq(spaceMembers.space_id, dm));
    assert.deepEqual(participants.map(row => row.id).sort(), [userId, other].sort());
    const deliveredTogether = await db.select({author: messages.user_id, content: messages.content}).from(messages)
      .where(and(eq(messages.org_id, orgId), eq(messages.space_id, dm))).orderBy(messages.content);
    assert.deepEqual(deliveredTogether, [{author: other, content: 'First inbound'}, {author: userId, content: 'First outbound'}]);
    const afterContacts = await inactiveEffects();
    assert.equal(afterContacts.messages, beforeContacts.messages + 2);
    assert.equal(afterContacts.receipts,beforeContacts.receipts);
    await t.test('two authored first contacts replay from separate native proofs without new effects',async()=>{
      for (const [index,{actor,payload,key}] of contacts.entries()) {
        const id=JSON.parse(sentTogether[index]!.content[0]!.text).id;
        await deliveryProof(actor,'send_message',key,payload,id,dm);
      }
      const before=await observed();
      assert.equal(before.proof.length,proofsBefore+2);
      const again=await repeatContacts();
      assert.ok(again.every(result=>wasReplayed(result)));
      assert.deepEqual(again,sentTogether);
      assert.deepEqual(await observed(),before);
      assert.deepEqual(await inactiveEffects(),afterContacts);
    });
    const dmTarget = and(eq(spaces.org_id, orgId), eq(spaces.id, dm));
    const teamId = randomUUID();
    await db.insert(teams).values({id: teamId, org_id: orgId, name: 'Chat team', handle: 'chat-team'});
    await db.insert(teamResources).values({team_id: teamId, org_id: orgId, resource_type: 'space', resource_id: dm});
    const replayOutbound = () => unchangedCall(()=>humanSendMessage({
      user_id:other,content:'First outbound',idempotency_key:'first-out'},outbound));
    const checkDmLabels = async (visible: boolean) => {
      const profile = await humanTeamGet({team_id: teamId}, ctx);
      const context = await humanTeamContext({team_id: teamId}, ctx);
      const work = JSON.parse(context.content[0]!.text).work;
      assert.equal(work.recent_messages.length, 2);
      for (const message of work.recent_messages) assert.equal(message.space_name, visible ? 'Other, Writer' : 'Unknown');
      await db.insert(projectSpaces).values({project_id, space_id: dm});
      try {
        const projectAnswer = await humanProjectGet({project_id}, ctx);
        assert.equal(projectAnswer.isError, false);
        assert.deepEqual(JSON.parse(projectAnswer.content[0]!.text).linked_spaces,
          [{id: dm, name: visible ? 'Other, Writer' : 'Unknown', type: 'dm'}]);
      } finally {
        await db.delete(projectSpaces).where(and(eq(projectSpaces.project_id, project_id), eq(projectSpaces.space_id, dm)));
      }
      const projected=await replayOutbound();
      if (visible) assert.ok(wasReplayed(projected));
      else assert.deepEqual(projected,hiddenResult);
      const answers = [
        profile,
        ...(visible ? [projected] : []),
        await humanSpaceGet({space_id: dm}, chat),
        await humanSpaceList({type: 'dm'}, chat),
        await humanMessagesSearch({query: 'First outbound'}, chat),
        await humanSearch({query: 'First outbound'}, chat),
      ];
      for (const answer of answers) {
        assert.equal(answer.isError, false);
        assert.ok(answer.content[0]!.text.includes(dm));
        assert.equal(answer.content[0]!.text.includes('Other, Writer'), visible);
        if (!visible) {
          assert.doesNotMatch(answer.content[0]!.text, /Other|@example\.test/);
          assert.ok(!answer.content[0]!.text.includes(other));
        }
      }
      // A live DM sorts before Readable. Its unavailable label sorts after it.
      const firstRoom = JSON.parse((await humanSpaceList({limit:1}, chat)).content[0]!.text);
      assert.deepEqual(firstRoom.map((row: {id: string}) => row.id), [visible ? dm : room]);
      const channels = JSON.parse((await humanSpaceList({query:'Readable', limit:1}, chat)).content[0]!.text);
      assert.equal(channels.length, 1);
      assert.equal(channels[0].id, room);
      assert.equal(channels[0].member_count, 1);
      const matches = await humanSpaceList({type: 'dm', query: 'Other'}, chat);
      assert.equal(matches.content[0]!.text.includes(dm), visible);
      const resolved = await humanResolveSpace({query: 'Writer'}, chat);
      if (!visible) assert.doesNotMatch(resolved.content[0]!.text, /Other/);
    };
    const checkDirectory = async (peerLive: boolean) => {
      const viewer = {...ctx, scopes: ['read:workspace']};
      const listed = await humanMemberList({}, viewer);
      const context = await humanPlatformContext({}, viewer);
      for (const rows of [JSON.parse(listed.content[0]!.text), JSON.parse(context.content[0]!.text).teammates]) {
        const ids = rows.map((row: {id: string}) => row.id);
        assert.ok(ids.includes(userId) && ids.includes(deftyId));
        assert.equal(ids.includes(other), peerLive);
      }
      for (const [name, id, visible] of [['Other', other, peerLive], ['Writer', userId, true], ['Defty', deftyId, true]] as const) {
        const result = await humanMemberGet({user_id: id}, viewer);
        assert.equal(result.isError, !visible);
        for (const answer of [result, await humanResolveMember({query: name}, viewer),
          await humanResolveTargets({members: [name]}, viewer)]) {
          assert.equal(answer.content[0]!.text.includes(id), visible);
        }
      }
    };
    await checkDirectory(true);
    await checkDmLabels(true);
    const peerMembership = and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, other));
    const roomMembers = async () => JSON.parse((await humanSpaceGet({space_id: dm}, chat)).content[0]!.text).members as Array<{id: string; email: string | null}>;
    assert.equal((await roomMembers()).find(person => person.id === other)?.email, other + '@example.test');
    await db.update(orgMembers).set({role: 'guest'}).where(membership);
    assert.equal((await roomMembers()).find(person => person.id === other)?.email, null);
    await db.update(orgMembers).set({role: 'owner'}).where(membership);
    await db.update(orgMembers).set({is_active: false}).where(peerMembership);
    await checkDmLabels(false);
    assert.deepEqual((await roomMembers()).map(person => person.id), [userId]);
    const roomList = JSON.parse((await humanSpaceList({type: 'dm'}, chat)).content[0]!.text);
    assert.equal(roomList[0].member_count, 1);
    assert.equal((await humanMemberGet({user_id: other}, ctx)).isError, true);
    assert.deepEqual(await replayOutbound(),hiddenResult);
    await db.update(orgMembers).set({is_active: true}).where(peerMembership);
    // The retained workspace and room links do not make a retired employee a live DM target.
    await db.update(users).set({kind: 'agent', is_agent: true}).where(eq(users.id, other));
    await checkDirectory(false);
    await checkDmLabels(false);
    assert.deepEqual((await roomMembers()).map(person => person.id), [userId]);
    assert.deepEqual(await replayOutbound(),hiddenResult);
    const beforeAgent = await inactiveEffects();
    const refusedAgent = await humanSendMessage({user_id:other,content:'Retired'},outbound);
    assert.equal(refusedAgent.isError, true);
    assert.deepEqual(await inactiveEffects(), beforeAgent);
    await db.update(users).set({kind: 'human', is_agent: false}).where(eq(users.id, other));
    await db.delete(spaceMembers).where(and(eq(spaceMembers.user_id, other), eq(spaceMembers.space_id, dm)));
    await checkDmLabels(false);
    await db.insert(spaceMembers).values({space_id: dm, user_id: other});
    await checkDmLabels(true);
    await db.update(spaces).set({name: 'Direct'}).where(dmTarget);
    const roomInput={space_id:dm,content:'Hello'};
    const send = () => humanSendMessage({...roomInput,idempotency_key:'direct-room'},outbound);
    assert.deepEqual(await unchangedCall(send),noProof);
    const sent = JSON.parse((await humanSendMessage(roomInput,outbound)).content[0]!.text);
    assert.equal(sent.url,'/chat?space='+dm+'&message='+sent.id);
    await deliveryProof(outbound,'send_message','direct-room',roomInput,sent.id,dm);
    assert.deepEqual(await unchangedCall(send),noProof);
    assert.equal(sent.target_kind, 'space');
    assert.equal(sent.space_name, 'Direct');
    await db.update(spaces).set({is_archived: true}).where(dmTarget);
    // The reader retains the archived DM. Another joined room has live unread activity.
    const unrelatedId = randomUUID();
    await db.insert(messages).values({id: unrelatedId, org_id: orgId, space_id: room, user_id: other, content: 'Writer unrelated activity'});
    const unfiltered = JSON.parse((await humanAttentionDigest({}, chat)).content[0]!.text);
    for (const rows of [unfiltered.unread_messages, unfiltered.mentions]) {
      assert.ok(rows.some((row: {id:string}) => row.id === unrelatedId));
    }
    for (const [index, space_id] of ['', '  ', null].entries()) {
      const target: Record<string, unknown> = {space_id, space_name: 'Readable'};
      const namedInput = {...target,content:'Named message '+index};
      assert.deepEqual(await unchangedCall(()=>humanSendMessage({...namedInput,idempotency_key:randomUUID()},outbound)),noProof);
      const namedSend = await humanSendMessage(namedInput,outbound);
      assert.equal(namedSend.isError, false);
      assert.equal(JSON.parse(namedSend.content[0]!.text).space_id, room);
      const namedPage = {...target,scope:'space' as const,title:'Named page '+index,content:'Named text'};
      await unsupported(()=>humanWikiUpsert({...namedPage,idempotency_key:randomUUID()},owner));
      const namedWiki = await humanWikiUpsert(namedPage,owner);
      assert.equal(namedWiki.isError, false);
      const page = await db.select({space: wikiPages.space_id}).from(wikiPages)
        .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.id, JSON.parse(namedWiki.content[0]!.text).id)));
      assert.deepEqual(page, [{space: room}]);
      for (const read of [humanMessagesRecent, humanAttentionDigest]) {
        const namedRead = await read(target, chat);
        assert.equal(namedRead.isError, false);
        assert.ok(namedRead.content[0]!.text.includes(unrelatedId));
      }
    }
    for (const args of [{}, {space_id: room}, {space_name: 'Readable'}]) {
      const recent = await humanMessagesRecent(args, chat);
      assert.equal(recent.isError, false);
      assert.ok(recent.content[0]!.text.includes(unrelatedId));
    }
    for (const read of [humanMessagesRecent, humanAttentionDigest]) {
      for (const args of [{space_id: dm}, {space_id: dm, space_name: 'Readable'}]) {
        const result = await read(args, chat);
        assert.equal(result.isError, true);
        assert.doesNotMatch(result.content[0]!.text, /unrelated activity|Readable|Direct/);
        assert.ok(!result.content[0]!.text.includes(unrelatedId));
      }
    }
    await db.delete(messages).where(and(eq(messages.org_id, orgId), eq(messages.id, unrelatedId)));
    const beforeArchived = await inactiveEffects();
    for (const call of [
      () => humanMessagePost({space_id:dm,content:'Archived post'},outbound),
      () => humanMessagePost({space_id:dm,parent_id:sent.id,content:'Archived reply'},outbound),
      () => humanSendMessage({space_id:dm,content:'Archived send'},outbound),
      () => humanSendMessage({thread_id:sent.id,content:'Archived thread'},outbound),
    ]) {
      const refusal = await call();
      assert.equal(refusal.isError, true);
      assert.equal(refusal.content[0]!.text, 'This space is archived');
    }
    assert.deepEqual(await unchangedCall(send),hiddenResult);
    assert.deepEqual(await inactiveEffects(), beforeArchived);
    await db.update(spaces).set({is_archived: false}).where(dmTarget);
    assert.deepEqual(await unchangedCall(send),noProof);
    const currentRoom = JSON.parse((await humanMessagesRecent({space_id:dm},outbound)).content[0]!.text);
    assert.ok(JSON.stringify(currentRoom).includes(sent.id));
    for (const [key, address, kind, person] of [
      ['person', {user_id: other}, 'dm', other],
      ['thread', {thread_id: sent.id}, 'thread', null],
      ['fresh-room', {space_id: dm}, 'space', null],
    ] as const) {
      const payload = {...address,content:'Hello '+key};
      const args = {...payload,idempotency_key:key};
      assert.deepEqual(await unchangedCall(()=>humanSendMessage(args,outbound)),noProof);
      const initial = JSON.parse((await humanSendMessage(payload,outbound)).content[0]!.text);
      assert.equal(initial.space_id,dm);
      assert.equal(initial.space_name,'Direct');
      assert.equal(initial.url,'/chat?space='+dm+'&message='+initial.id);
      if (kind==='thread') assert.equal(initial.parent_id,sent.id);
      assert.equal(initial.target_kind, kind);
      assert.equal(initial.target_user_id, person);
      assert.equal(initial.target_user_email, person ? other + '@example.test' : null);
      await deliveryProof(outbound,'send_message',key,payload,initial.id,dm);
      const full = () => humanSendMessage(args,outbound);
      const limitedSend = () => humanSendMessage(args,{...outbound,scopes:['write:messages']});
      if (person) {
        assert.deepEqual(await verifiedReplay(full),initial);
        assert.deepEqual(await verifiedReplay(limitedSend),{id:initial.id});
        await db.update(users).set({name:'Renamed peer',email:other+'-new@example.test'}).where(eq(users.id,other));
        const renamed = await verifiedReplay(full);
        assert.deepEqual(renamed,{...initial,target_user_name:'Renamed peer',target_user_email:other+'-new@example.test'});
        await db.update(users).set({name:'Other',email:other+'@example.test'}).where(eq(users.id,other));
      } else {
        assert.deepEqual(await unchangedCall(full),noProof);
        assert.deepEqual(await unchangedCall(limitedSend),noProof);
      }
    }
    await db.delete(spaceMembers).where(and(eq(spaceMembers.user_id, other), eq(spaceMembers.space_id, dm)));
    const afterDeparture = await unchangedCall(()=>humanSendMessage({user_id:other,content:'Hello person',idempotency_key:'person'},outbound));
    assert.deepEqual(afterDeparture,hiddenResult);
    await db.delete(spaceMembers).where(and(eq(spaceMembers.user_id, userId), eq(spaceMembers.space_id, dm)));
    assert.deepEqual(await unchangedCall(send),hiddenResult);
    const postAgain = () => humanMessagePost({...post,idempotency_key:'new-post'},outbound);
    assert.deepEqual(await unchangedCall(postAgain),noProof);
    const posted = await humanMessagePost(postPayload,outbound);
    const message = JSON.parse(posted.content[0]!.text);
    assert.equal(message.space_id,room);
    await deliveryProof(outbound,'message_post','new-post',postPayload,message.id,room);
    assert.deepEqual(await verifiedReplay(postAgain),message);
    const transitionInput = {task_id:child,status:'todo',reason:'Private reason'};
    const transition = {...transitionInput,idempotency_key:'transition'};
    const taskWriter = {...owner,scopes:taskOnly.scopes};
    const repeatTransition = () => humanTaskTransition(transition,taskWriter);
    assert.deepEqual(await unchangedCall(repeatTransition),noProof);
    const writeTransition = await humanTaskTransition(transitionInput,taskWriter);
    assert.deepEqual(JSON.parse(writeTransition.content[0]!.text),{id:child});
    const transitions = await db.select({from:taskActivity.old_value,to:taskActivity.new_value}).from(taskActivity)
      .where(and(eq(taskActivity.org_id,orgId),eq(taskActivity.task_id,child),eq(taskActivity.user_id,userId),
        eq(taskActivity.field,'status'),eq(taskActivity.action,'status_changed')));
    assert.deepEqual(transitions,[{from:'backlog',to:'todo'}]);
    const changedTask = await prove('task_transition',transition.idempotency_key,transitionInput,child);
    assert.doesNotMatch(JSON.stringify(changedTask),/Private reason|description|title/);
    assert.deepEqual(await verifiedReplay(repeatTransition),{id:child});
    const commentInput = {task_id:child,content:'Later removed'};
    const comment = {...commentInput,idempotency_key:'comment'};
    const repeatComment = () => humanCommentOnTask(comment,owner);
    assert.deepEqual(await unchangedCall(repeatComment),noProof);
    const commentId = JSON.parse((await humanCommentOnTask(commentInput,owner)).content[0]!.text).id;
    assert.deepEqual(await db.select({id:taskComments.id,task_id:taskComments.task_id}).from(taskComments)
      .where(and(eq(taskComments.org_id,orgId),eq(taskComments.user_id,userId),eq(taskComments.id,commentId))),
      [{id:commentId,task_id:child}]);
    await prove('comment_on_task',comment.idempotency_key,commentInput,commentId);
    assert.deepEqual(await verifiedReplay(repeatComment),{id:commentId});
    await db.update(taskComments).set({is_deleted:true}).where(and(eq(taskComments.org_id,orgId),eq(taskComments.id,commentId)));
    assert.deepEqual(await unchangedCall(repeatComment),hiddenResult);
    const bundleInput = {title: 'New parent', description: 'Details', project_id, assignee_id: other,
      subtasks: [{title: 'New child'}]};
    const effects = async () => ({
      ids: (await db.select({id: tasks.id}).from(tasks).where(eq(tasks.org_id, orgId))).map(r => r.id).sort(),
      activity: (await db.select({id: taskActivity.id}).from(taskActivity).where(eq(taskActivity.org_id, orgId))).length,
      jobs: (await db.select({id: jobQueue.id}).from(jobQueue).where(eq(jobQueue.org_id, orgId))).length,
      broadcasts: broadcast.mock.callCount(),
    });
    const privateSpace = randomUUID(), privateMessage = randomUUID();
    await db.insert(spaces).values({id: privateSpace, org_id: orgId, name: 'Hidden', type: 'private'});
    await db.insert(messages).values({id: privateMessage, org_id: orgId, user_id: other, space_id: privateSpace, content: 'Hidden'});
    const beforeDenied = await effects();
    for (const source_message_id of [source, privateMessage, randomUUID()]) {
      const denied = await humanTaskCreate({...bundleInput,source_message_id},
        {...owner,scopes:source_message_id === source ? taskOnly.scopes : writer.scopes});
      assert.equal(denied.isError, true);
      assert.equal(denied.content[0]!.text, source_message_id === source ? 'Missing MCP scope: read:messages' : 'Source message not found or not visible');
      assert.deepEqual(await effects(), beforeDenied);
    }
    for (const actor of [taskOnly, writer]) {
      const payload = {...bundleInput,...(actor === writer ? {source_message_id:source} : {})};
      const args = {...payload,idempotency_key:randomUUID()};
      const verifiedActor = {...owner,scopes:actor.scopes};
      const before = await effects();
      assert.match((await humanTaskCreate(args,verifiedActor)).content[0]!.text,/^UNKNOWN_COMPLETION:/);
      assert.deepEqual(await effects(),before);
      const result = await humanTaskCreate(payload,verifiedActor);
      assert.equal(result.isError, false, result.content[0]!.text);
      const initial = JSON.parse(result.content[0]!.text);
      assert.ok(initial.id);
      if (actor === taskOnly) assert.deepEqual(initial, {id: initial.id});
      else {
        assert.equal(initial.assignee_email, other + '@example.test');
        assert.equal(initial.source_message_id, source);
        assert.equal(initial.subtasks[0].title, 'New child');
      }
      const after = await effects();
      assert.equal(after.ids.length, before.ids.length + 2);
      assert.equal(after.activity, before.activity + 2);
      await prove('task_create',args.idempotency_key,payload,initial.id);
      const replay = await humanTaskCreate(args,verifiedActor);
      assert.ok(wasReplayed(replay));
      assert.deepEqual(JSON.parse(replay.content[0]!.text),{id:initial.id});
      assert.deepEqual(await effects(), after);
    }
    const linked = randomUUID();
    await db.insert(tasks).values({id: linked, title: 'Linked', project_id, org_id: orgId, number: 500,
      created_by: userId, assignee_id: userId, status: 'todo', source_message_id: privateMessage});
    const target = and(eq(tasks.org_id, orgId), eq(tasks.id, linked));
    const activityForTarget = and(eq(taskActivity.org_id, orgId), eq(taskActivity.task_id, linked));
    const checkLinks = async (actor: typeof writer, expected: string | null) => {
      for (const call of [
        () => humanTaskGet({task_id: linked}, actor),
        () => humanFetch({id: 'task:' + linked}, actor),
        () => humanTaskUpdate({task_id: linked, patch: {assignee_id: userId}}, actor),
        () => humanTaskTransition({task_id: linked, status: 'todo'}, actor),
        () => humanTaskUpdate({task_id: linked, patch: {title: randomUUID()}}, actor),
      ]) {
        const result = await call();
        assert.equal(result.isError, false, result.content[0]!.text);
        const value = JSON.parse(result.content[0]!.text);
        assert.equal((value.task ?? value).source_message_id, expected);
        if (!expected) assert.ok(!result.content[0]!.text.includes(privateMessage));
      }
    };
    await db.insert(spaceMembers).values({space_id: privateSpace, user_id: userId});
    await checkLinks(writer, privateMessage);
    await checkLinks({...writer, scopes: ['read:tasks', 'write:tasks']}, null);
    await db.update(messages).set({is_deleted: true}).where(and(eq(messages.org_id, orgId), eq(messages.id, privateMessage)));
    await checkLinks(writer, null);
    await db.update(messages).set({is_deleted: false}).where(and(eq(messages.org_id, orgId), eq(messages.id, privateMessage)));
    await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, privateSpace), eq(spaceMembers.user_id, userId)));
    await checkLinks(writer, null);

    // Inject a history failure on the real transaction after the task UPDATE.
    const transaction = db.transaction.bind(db);
    const fault = t.mock.method(db, 'transaction', (fn: (tx: DbTransaction) => Promise<unknown>) =>
      transaction(async tx => {
        const insert = tx.insert.bind(tx);
        t.mock.method(tx, 'insert', (table: Parameters<typeof tx.insert>[0]) => {
          if (table === taskActivity) throw new Error('History unavailable');
          return insert(table);
        });
        return fn(tx);
      }));
    try {
      for (const call of [
        () => humanTaskUpdate({task_id: linked, patch: {status: 'done'}}, writer),
        () => humanTaskTransition({task_id: linked, status: 'done'}, writer),
      ]) {
        await assert.rejects(call(), /History unavailable/);
        assert.equal((await db.select().from(tasks).where(target))[0]!.status, 'todo');
      }
    } finally { fault.mock.restore(); }
    const changes = await Promise.all(['in_progress', 'done'].map(status =>
      humanTaskTransition({task_id: linked, status}, writer)));
    for (const result of changes) {
      assert.equal(result.isError, false);
      assert.equal(JSON.parse(result.content[0]!.text).source_message_id, null);
    }
    const finalStatus = (await db.select().from(tasks).where(target))[0]!.status;
    const history = await db.select().from(taskActivity).where(and(activityForTarget, eq(taskActivity.field, 'status')));
    assert.equal(history.length, 2);
    const firstChange = history.find(item => item.old_value === 'todo')!;
    const secondChange = history.find(item => item.old_value === firstChange.new_value)!;
    assert.equal(secondChange.new_value, finalStatus);
    assert.deepEqual(new Set(history.map(item => item.new_value)), new Set(['in_progress', 'done']));
    // An unkeyed lifecycle is independent of all historical project receipts.
    const projectInput = {name:'Independent',prefix:'P19'};
    await unsupported(()=>humanProjectCreate({...projectInput,idempotency_key:'separate-project'},owner));
    const created = JSON.parse((await humanProjectCreate(projectInput,owner)).content[0]!.text);
    assert.equal(created.project.prefix,projectInput.prefix);
    const edit = {project_id:created.project.id,name:'Changed'};
    await unsupported(()=>humanProjectUpdate({...edit,idempotency_key:'separate-update'},owner));
    const changedProject = JSON.parse((await humanProjectUpdate(edit,owner)).content[0]!.text);
    assert.equal(changedProject.project.name,'Changed');
    assert.equal(changedProject.url,'/tasks?project='+created.project.id);
    const retire = {project_id:created.project.id,archived:true};
    await unsupported(()=>humanProjectArchive({...retire,idempotency_key:'separate-archive'},owner));
    const retired = JSON.parse((await humanProjectArchive(retire,owner)).content[0]!.text);
    assert.equal(retired.project.id,created.project.id);
    assert.equal(retired.archived,true);
    const original = {name:'Original',prefix:'PRJ'};
    const createProject = (actor:Omit<typeof owner,'role'> & {role:'owner'|'guest'}=owner) =>
      humanProjectCreate({...original,idempotency_key:'project'},actor);
    await unsupported(()=>createProject());
    const project = JSON.parse((await humanProjectCreate(original,owner)).content[0]!.text).project;
    assert.equal(project.prefix,original.prefix);
    const newName = {project_id:project.id,name:'Changed'};
    const updateProject = () => humanProjectUpdate({...newName,idempotency_key:'change'},owner);
    await unsupported(updateProject);
    const editedProject = JSON.parse((await humanProjectUpdate(newName,owner)).content[0]!.text);
    assert.equal(editedProject.project.name,'Changed');
    assert.equal(editedProject.url,'/tasks?project='+project.id);
    const readProject = () => humanProjectGet({project_id:project.id},owner);
    const renamed = JSON.parse((await readProject()).content[0]!.text);
    assert.equal(renamed.project.id,project.id);
    assert.equal(renamed.project.name,'Changed');
    const archiveProject = () => humanProjectArchive({project_id:project.id,idempotency_key:'archive'},owner);
    await unsupported(archiveProject);
    const archivedProject = JSON.parse((await humanProjectArchive({project_id:project.id},owner)).content[0]!.text);
    assert.equal(archivedProject.archived,true);
    assert.equal(archivedProject.project.id,project.id);
    assert.deepEqual(await readProject(),textResult('project_get: project not found',true));
    const viewInput = {name:'View',config:{}};
    const view = () => humanTaskSavedViewCreate({...viewInput,idempotency_key:'view'},owner);
    assert.match((await view()).content[0]!.text,/^UNKNOWN_COMPLETION:/);
    const freshView = JSON.parse((await humanTaskSavedViewCreate(viewInput,owner)).content[0]!.text);
    assert.equal(freshView.created,true);
    await prove('task_saved_view_create','view',viewInput,freshView.saved_view.id);
    assert.ok(wasReplayed(await view()));
    const bulkReceipt = async (key:string) => {
      const rows = await db.select({metadata:oauthAuditEvents.metadata}).from(oauthAuditEvents).where(and(
        eq(oauthAuditEvents.org_id,orgId),eq(oauthAuditEvents.user_id,userId),
        eq(oauthAuditEvents.event,'mcp_idempotency_result'),eq(oauthAuditEvents.client_id,'personal-token:unknown')));
      const matches = rows.filter(({metadata:m})=>m.tool_name==='task_bulk_update' && m.idempotency_key===key);
      assert.equal(matches.length,1);
      const result = matches[0]!.metadata.result;
      assert.ok(result && typeof result==='object' && 'content' in result && Array.isArray(result.content));
      const [block] = result.content;
      assert.match(block._meta.bulkRequest,/^v3:/);
      assert.ok(block._meta.receiptMac);
      return JSON.parse(block.text);
    };
    const keyedBulk = {task_ids: [child, linked], updates: {estimation:'Private estimate'}, idempotency_key: randomUUID()};
    const beforeBulk = await effects();
    const firstBulk = await humanTaskBulkUpdate(keyedBulk, taskOnly);
    const outcome = JSON.parse(firstBulk.content[0]!.text);
    assert.deepEqual({...outcome, updated_ids: [...outcome.updated_ids].sort()}, {
      success:true, requested:2, updated:2, updated_ids:[child, linked].sort(), fields:['estimation'],
    });
    assert.deepEqual(await bulkReceipt(keyedBulk.idempotency_key),outcome);
    const afterBulk = await effects();
    assert.equal(afterBulk.activity, beforeBulk.activity + 2);
    assert.deepEqual(await humanTaskBulkUpdate(keyedBulk, taskOnly), firstBulk);
    const bulkConflict = await humanTaskBulkUpdate({...keyedBulk, updates: {estimation:'New estimate'}}, taskOnly);
    assert.equal(bulkConflict.isError, true);
    assert.doesNotMatch(bulkConflict.content[0]!.text, /estimate|updated_ids/);
    assert.deepEqual(await effects(), afterBulk);
    const bulk = () => humanTaskBulkUpdate({task_ids: [child], updates: {priority: 'p1'}, idempotency_key: 'bulk'}, writer);
    for (const call of [view,bulk]) assert.equal((await call()).isError,false);
    const viewId = JSON.parse((await view()).content[0]!.text).saved_view.id;
    await db.update(orgMembers).set({is_active: false}).where(membership);
    const changedBulk = {...keyedBulk, updates: {estimation:'New estimate'}};
    const inactiveBulk = await humanTaskBulkUpdate(changedBulk, taskOnly);
    assert.equal(inactiveBulk.isError, true);
    assert.match(inactiveBulk.content[0]!.text, /Workspace membership required/);
    const personal = await humanTaskSavedViewCreate({name: 'Inactive', config: {}, idempotency_key: randomUUID()}, writer);
    assert.equal(personal.isError, true);
    assert.deepEqual(await db.select({id: savedViews.id}).from(savedViews).where(eq(savedViews.org_id, orgId)), [{id: viewId}]);
    assert.equal((await humanTaskSavedViewGet({saved_view_id: viewId}, writer)).isError, true);
    assert.deepEqual(JSON.parse((await humanTaskSavedViewList({}, writer)).content[0]!.text), []);
    const unread = await humanAttentionDigest({include_recent: false}, {...ctx, scopes: ['read:messages']});
    assert.deepEqual(JSON.parse(unread.content[0]!.text).unread_messages, []);
    for (const retry of [createProject, updateProject, archiveProject, view, bulk, createLimited,
      repeatTransition]) {
      const inactive = await retry();
      assert.equal(inactive.isError, true);
      assert.doesNotMatch(inactive.content[0]!.text, /already_completed|Original|Changed|config/);
    }
    await db.update(orgMembers).set({is_active: true, role: 'guest'}).where(membership);
    const sharedView = {name: 'Shared', project_id, config: {filters: {projectId: project_id}}, is_shared: true};
    assert.equal((await humanTaskSavedViewCreate({...sharedView, idempotency_key: randomUUID()}, writer)).isError, true);
    const beforeGuestRetries = await effects();
    assert.deepEqual(await humanTaskBulkUpdate(changedBulk, taskOnly), bulkConflict);
    const guestBulk = await humanTaskBulkUpdate(keyedBulk, taskOnly);
    assert.equal(JSON.parse(guestBulk.content[0]!.text).status, 'already_completed');
    assert.ok(!JSON.stringify(guestBulk).includes(child) && !JSON.stringify(guestBulk).includes(linked));
    assert.deepEqual(await effects(), beforeGuestRetries);
    const guestBefore=await unchanged();
    const guestRetry=await createProject({...owner,role:'guest'});
    assert.deepEqual(guestRetry,textResult({error:"project_create: Guests can't create projects; ask a member",code:'FORBIDDEN'},true));
    assert.ok(!guestRetry.content[0]!.text.includes(project.id));
    assert.deepEqual(await unchanged(),guestBefore);
    await db.update(orgMembers).set({role: 'owner'}).where(membership);
    const sharedResult = await humanTaskSavedViewCreate(sharedView,owner);
    assert.equal(sharedResult.isError, false);
    assert.equal(JSON.parse(sharedResult.content[0]!.text).saved_view.is_shared, true);
    assert.equal((await humanTaskSavedViewCreate({...sharedView,config:{projectId:hidden}},owner)).isError,true);
    assert.deepEqual(await readProject(),textResult('project_get: project not found',true));
    await db.update(savedViews).set({name: 'Renamed'}).where(eq(savedViews.org_id, orgId));
    assert.equal(JSON.parse((await view()).content[0]!.text).saved_view.name, 'Renamed');
    const summary = {success: true, requested: 1, updated: 1, updated_ids: [child], fields: ['priority']};
    assert.deepEqual(await bulkReceipt('bulk'),summary);
    assert.deepEqual(JSON.parse((await bulk()).content[0]!.text), summary);
    await db.update(projects).set({is_deleted: true}).where(and(eq(projects.org_id, orgId), eq(projects.id, project.id)));
    await db.update(projects).set({is_deleted: true}).where(and(eq(projects.org_id, orgId), eq(projects.id, project_id)));
    const beforeDeleted = await effects();
    assert.equal((await humanTaskBulkUpdate(keyedBulk, taskOnly)).isError, true);
    for (const mutate of [
      () => humanTaskUpdate({task_id: child, patch: {title: 'Removed'}, idempotency_key: randomUUID()}, writer),
      () => humanTaskTransition({task_id: child, status: 'cancelled', idempotency_key: randomUUID()}, writer),
      () => humanCommentOnTask({task_id: child, content: 'Removed', idempotency_key: randomUUID()}, writer),
      () => humanTaskBulkUpdate({task_ids: [child], updates: {priority: 'p0'}, idempotency_key: randomUUID()}, writer),
    ]) assert.equal((await mutate()).isError, true);
    assert.deepEqual(await effects(), beforeDeleted);
    assert.equal((await bulk()).isError, true);
    await db.update(tasks).set({is_deleted: true}).where(and(eq(tasks.org_id, orgId), eq(tasks.id, child)));
    await db.delete(savedViews).where(eq(savedViews.org_id, orgId));
    for (const call of [createProject, updateProject, archiveProject, view, bulk]) {
      const result = await call();
      assert.ok(!JSON.stringify(result).includes(project.id) && !JSON.stringify(result).includes(child));
      assert.doesNotMatch(result.content[0]!.text, /Original|Changed|config/);
    }
  } finally {
    const {mcpTokens} = await import('@deft/db/schema');
    await db.delete(mcpTokens).where(eq(mcpTokens.org_id,orgId));
    await db.delete(teams).where(eq(teams.org_id, orgId));
    await db.delete(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, orgId));
    await db.delete(savedViews).where(eq(savedViews.org_id, orgId));
    await db.delete(notifications).where(eq(notifications.org_id, orgId));
    await db.delete(attentionItems).where(eq(attentionItems.org_id, orgId));
    await db.delete(projectSpaces).where(eq(projectSpaces.space_id, room));
    await db.delete(taskComments).where(eq(taskComments.org_id, orgId));
    await db.delete(taskActivity).where(eq(taskActivity.org_id, orgId));
    await db.delete(tasks).where(eq(tasks.org_id, orgId));
    await db.delete(projects).where(eq(projects.org_id, orgId));
    await db.delete(events).where(eq(events.org_id, orgId));
    await db.delete(wikiOpsLog).where(eq(wikiOpsLog.org_id, orgId));
    await db.delete(wikiPages).where(eq(wikiPages.org_id, orgId));
    await db.delete(messages).where(eq(messages.org_id, orgId));
    await db.delete(spaceMembers).where(eq(spaceMembers.user_id, userId));
    await db.delete(spaceMembers).where(eq(spaceMembers.user_id, other));
    await db.delete(spaces).where(eq(spaces.org_id, orgId));
    await db.delete(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
    await db.delete(orgs).where(eq(orgs.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(users).where(eq(users.id, other));
  }
});

test('edited notes and documents need current read scope even with a live share', { skip: !url }, async () => {
  const fx = await setupDrivesFixture('parity');
  try {
    const drive = await fx.insertDrive({kind: 'private', name: 'Notes'});
    const id = await fx.insertDocument({driveId: drive, title: 'Original', json: {type: 'doc', content: []}});
    await fx.share(id, {user: fx.people.member}, 'edit');
    const ctx = {org_id: fx.orgId, user_id: fx.people.member, role: 'member' as const,
      scopes: ['read:workspace', 'write:workspace']};
    const {orgId} = fx, userId = ctx.user_id, scopes = ctx.scopes;
    const {issuePersonalMcpToken} = await import('../src/lib/mcp-token.js');
    const {writeScope, wasReplayed} = await import('../src/lib/mcp-tools/human/idempotency.js');
    const {mcpIntent} = await import('../src/lib/mcp-intent.js');
    const {env} = await import('../src/lib/env.js');
    const {createHmac} = await import('node:crypto');
    const signingKey = createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest();
    const {tokenId} = await issuePersonalMcpToken({orgId,userId,createdBy:userId,name:'Reference test',scopes});
    const live = {...ctx,principal_kind:'human' as const,token_id:tokenId};
    const prove = async (operation:string, key:string, payload:Record<string,unknown>, resource_id:string) => {
      const intent = mcpIntent(signingKey,writeScope(operation,key,live),payload);
      await db.insert(nativeCreateRequests).values({...intent,resource_id});
      return intent;
    };
    const data = (answer:ReturnType<typeof textResult>) => JSON.parse(answer.content[0]!.text);
    const snapshot = async () => ({
      docs:await db.select().from(documents).where(eq(documents.org_id,orgId)).orderBy(documents.id),
      proofs:await db.select().from(nativeCreateRequests).where(eq(nativeCreateRequests.org_id,orgId)).orderBy(nativeCreateRequests.id),
    });
    const unproved = async (call:()=>Promise<ReturnType<typeof textResult>>) => {
      const before = await snapshot();
      const answer = await call();
      assert.equal(answer.isError,true);
      assert.equal(data(answer).code,'UNKNOWN_COMPLETION');
      assert.doesNotMatch(JSON.stringify(answer),/Original|Private|action_id|document_id|Revised/);
      assert.deepEqual(await snapshot(),before);
    };
    const denied = await humanNoteCreate({title:'Original',idempotency_key:'create-note'},ctx);
    assert.equal(data(denied).code,'FORBIDDEN');
    const poisoned = textResult({created:true,document_id:id,title:'Private',action_id:randomUUID()});
    await db.insert(oauthAuditEvents).values({id:randomUUID(),org_id:orgId,user_id:userId,client_id:'personal-token:'+tokenId,
      event:'mcp_idempotency_result',metadata:{tool_name:'note_create',idempotency_key:'poison',result:poisoned}});
    await unproved(()=>humanNoteCreate({title:'Original',idempotency_key:'poison'},live));
    const prior = {note_id:id};
    assert.deepEqual(data(await humanNoteUpdate(prior,{...live,scopes:['write:workspace']})),{updated:false});
    await prove('note_update','revocation',prior,id);
    const retry = () => humanNoteUpdate({...prior,idempotency_key:'revocation'},live);
    assert.ok(wasReplayed(await retry()));

    const limited = {...live, scopes:['write:workspace']};
    const args = {title:'Original', idempotency_key:'create-note'};
    const stored = textResult({created:true,document_id:id,title:'Original',url:'/d/'+id});
    await unproved(()=>humanNoteCreate(args,live));
    const created = data(await humanNoteCreate({title:args.title},live));
    assert.ok(created.document_id);
    await prove('note_create',args.idempotency_key,{title:args.title},created.document_id);
    const rename = {note_id:created.document_id,title:'Revised'};
    assert.deepEqual(await humanNoteUpdate(rename,limited),textResult({updated:true}));
    await db.update(documents).set({title:'Revised'}).where(and(eq(documents.org_id,orgId),eq(documents.id,id)));
    const updateArgs = {note_id:id,idempotency_key:'visible-note'};
    await unproved(()=>humanNoteUpdate(updateArgs,live));
    await prove('note_update',updateArgs.idempotency_key,prior,id);
    const current = await readNoteDocument(orgId,userId,id);
    assert.ok(current);
    const answer = await humanNoteUpdate(updateArgs,live);
    assert.ok(wasReplayed(answer));
    assert.deepEqual(data(answer),{updated:false,document_id:id,url:current.url,
      note:{id,document_id:id,url:current.url,title:'Revised',content_omitted:true,read_tool:'document_get'}});
    assert.doesNotMatch(answer.content[0]!.text,/action_id|landing|Original|Private/);
    assert.deepEqual(await humanNoteUpdate(updateArgs,limited),textResult({updated:false}));

    const createDocument = docsTools.find(tool => tool.name === 'document_create')!.handler;
    const createPrivate = async (operation:'note_create'|'document_create', payload:Record<string,string>, key:string) => {
      const call = operation === 'note_create' ? humanNoteCreate : createDocument;
      const keyed = {...payload,idempotency_key:key};
      await unproved(()=>call(keyed,limited));
      const before = await snapshot();
      assert.deepEqual(await call(payload,limited),textResult({created:true}));
      const fresh = (await snapshot()).docs.filter(row=>!before.docs.some(old=>old.id===row.id));
      assert.equal(fresh.length,1);
      assert.equal(fresh[0]!.title,payload.title);
      await prove(operation,key,payload,fresh[0]!.id);
      const complete = await snapshot();
      for (let attempt=0;attempt<2;attempt++) {
        const result = await call(keyed,limited);
        assert.ok(wasReplayed(result));
        assert.deepEqual(result,textResult({created:true}));
      }
      const visible = data(await call(keyed,live));
      assert.equal(visible.document_id,fresh[0]!.id);
      assert.deepEqual(await snapshot(),complete);
      return visible;
    };
    const doc = await createPrivate('document_create',{title:'New document'},'limited-document');
    assert.equal(doc.title,'New document');
    const visible = await createPrivate('note_create',{title:'Personal',content:'Private'},'limited-create');
    assert.equal(visible.note.title,'Personal');
    const note_id = visible.document_id;
    assert.ok(note_id);
    for (const [operation,call,payload,key,expectedResult] of [
      ['note_update',humanNoteUpdate,{note_id},'limited-noop',{updated:false}],
      ['note_update',humanNoteUpdate,{note_id,title:'Renamed'},'limited-update',{updated:true}],
      ['note_archive',humanNoteArchive,{note_id},'limited-archive',{archived:true}],
    ] as const) {
      const keyed = {...payload,idempotency_key:key};
      await unproved(()=>call(keyed,limited));
      if (operation === 'note_archive') {
        const beforePreview = await snapshot();
        assert.deepEqual(data(await call(payload,limited)),{code:'PREVIEW_REQUIRED',error:'Review and move this document to trash in Deft.'});
        assert.deepEqual(await snapshot(),beforePreview);
        const {softDeleteDocument} = await import('../src/lib/documents.js');
        const archived = await softDeleteDocument({orgId,userId,documentId:note_id});
        assert.deepEqual(archived.deletedIds,[note_id]);
      } else {
        assert.deepEqual(await call(payload,limited),textResult(expectedResult));
      }
      await prove(operation,key,payload,note_id);
      const complete = await snapshot();
      for (let attempt=0;attempt<2;attempt++) {
        const result = await call(keyed,limited);
        assert.ok(wasReplayed(result));
        assert.deepEqual(result,textResult(expectedResult));
      }
      assert.deepEqual(await snapshot(),complete);
    }
    for (const replay of [
      (viewer: typeof live) => humanNoteCreate(args,viewer),
      (viewer: typeof live) => documentCreateReplay(viewer)(stored),
    ]) {
      assert.match((await replay(live)).content[0]!.text,/Revised/);
      assert.deepEqual(data(await replay(limited)),{created:true});
    }
    assert.equal((await fx.client.query('UPDATE mcp_tokens SET revoked_at=now() WHERE org_id=$1 AND id=$2',[orgId,tokenId])).rowCount,1);
    assert.equal(data(await retry()).code,'FORBIDDEN');
  } finally {
    await db.delete(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, fx.orgId));
    await fx.client.query('DELETE FROM native_create_requests WHERE org_id=$1 AND user_id=$2',[fx.orgId,fx.people.member]);
    await fx.client.query('DELETE FROM mcp_tokens WHERE org_id=$1 AND user_id=$2',[fx.orgId,fx.people.member]);
    await fx.teardown();
  }
});
