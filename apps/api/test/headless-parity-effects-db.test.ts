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
    const joined = await humanWikiUpsert({scope: 'space', title: 'Joined', content: 'Text', source_message_id: source, idempotency_key: 'joined'}, ctx);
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
    const chat = {...ctx, scopes: ['write:messages', 'read:messages']};
    await withIdempotency('message_post', post, chat, async () => textResult({id: source, content: 'Source'}));
    await db.update(messages).set({content: 'Edited'}).where(and(eq(messages.org_id, orgId), eq(messages.id, source)));
    const livePost = JSON.parse((await humanMessagePost(post, chat)).content[0]!.text);
    assert.equal(livePost.content, 'Edited');
    assert.equal(livePost.space_id, room);
    for (const key of ['url', 'space_name', 'target_kind']) assert.ok(!(key in livePost));
    const limited = await humanMessagePost(post, {...chat, scopes: ['write:messages']});
    assert.deepEqual(JSON.parse(limited.content[0]!.text), {id: source});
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
    const writeOnly = {...ctx, scopes: ['write:calendar']};
    const createLimited = () => humanCalendarEventCreate({...meeting, title: 'Separate', idempotency_key: 'only-create'}, writeOnly);
    const initialCalendar = await createLimited();
    assert.equal(initialCalendar.isError, false);
    const firstCalendar = JSON.parse(initialCalendar.content[0]!.text);
    const separate = firstCalendar.event.id;
    assert.equal(typeof separate, 'string');
    assert.deepEqual(firstCalendar, {created: true, event: {id: separate}});
    assert.deepEqual(JSON.parse((await createLimited()).content[0]!.text), {created: true, event: {id: separate}});
    const separateWhere = and(eq(events.org_id, orgId), eq(events.id, separate));
    const updateLimited = () => humanCalendarEventUpdate({event_id: separate, location: 'Changed', idempotency_key: 'only-edit'}, writeOnly);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(JSON.parse((await updateLimited()).content[0]!.text), {updated: true, event: {id: separate}});
    }
    const [changed] = await db.select().from(events).where(separateWhere);
    assert.equal((changed!.metadata as Record<string, unknown>).location, 'Changed');
    await humanCalendarEventUpdate({event_id: separate, location: '', idempotency_key: 'clear'}, writeOnly);
    const [cleared] = await db.select().from(events).where(separateWhere);
    assert.equal((cleared!.metadata as Record<string, unknown>).location, null);
    await db.update(events).set({metadata: {start: meeting.start}}).where(separateWhere);
    const invalid = await humanCalendarEventUpdate({event_id: separate, start: meeting.start}, writeOnly);
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0]!.text, /Invalid date format/);
    const cancelLimited = () => humanCalendarEventCancel({event_id: separate, idempotency_key: 'only-cancel'}, writeOnly);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(JSON.parse((await cancelLimited()).content[0]!.text), {cancelled: true});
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
    const cancel = () => humanCalendarEventCancel({event_id, idempotency_key: 'cancel'}, ctx);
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
    const inactiveBefore = await inactiveEffects();
    assert.deepEqual(await humanAttentionList({}, writer), textResult({items: [], counts: {}}));
    assert.deepEqual(await humanInboxList({unread_only: false}, writer), textResult([]));
    for (const linkedProject of [project_id, hidden]) {
      const denied = await humanTaskCreate({project_id: linkedProject, title: 'Inactive linked', source_message_id: source,
        assignee_name: 'Ambiguous', idempotency_key: randomUUID()}, writer);
      assert.equal(denied.isError, true);
      assert.equal(denied.content[0]!.text, 'Source message not found or not visible');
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
    assert.deepEqual(await inactiveEffects(), inactiveBefore);
    assert.equal((await db.select().from(notifications).where(eq(notifications.id, notice)))[0]!.is_read, false);
    await db.delete(notifications).where(eq(notifications.org_id, orgId));
    await db.delete(projectSpaces).where(eq(projectSpaces.space_id, room));
    await db.update(projects).set({lead_id: null}).where(led);
    assert.equal((await humanTaskUpdate({task_id: child, patch: {title: 'Inactive'}}, writer)).isError, true);
    assert.equal((await humanTaskTransition({task_id: child, status: 'done'}, writer)).isError, true);
    await db.update(orgMembers).set({is_active: true, role: 'owner'}).where(membership);
    assert.deepEqual(await humanInboxMarkAllRead({idempotency_key: randomUUID()}, writer), textResult({marked_read: 0}));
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
      () => humanTaskUpdate({task_id: child, patch: {title: 'Renamed'}, idempotency_key: 'rename'}, taskOnly),
      () => humanTaskUpdate({task_id: child, patch: {assignee_id: userId}, idempotency_key: 'same-user'}, taskOnly),
      () => humanTaskTransition({task_id: child, status: 'backlog', idempotency_key: 'same-status'}, taskOnly),
    ]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await call();
        assert.deepEqual(JSON.parse(result.content[0]!.text), {id: child});
        assert.ok(!result.content[0]!.text.includes(description));
      }
    }
    const currentChild = await readChild();
    assert.equal(currentChild.title, 'Renamed');
    assert.equal(currentChild.description, description);
    const receipt = async (tool: string, idempotency_key: string) => {
      const stored = await withIdempotency(tool, {idempotency_key}, writer, async () => assert.fail('Missing receipt'));
      return JSON.parse(stored.content[0]!.text);
    };
    const wiki = JSON.parse(joined.content[0]!.text);
    assert.deepEqual(await receipt('wiki_upsert', 'joined'), {operation: 'created', id: wiki.id});
    const wikiOnly = {...ctx, scopes: ['write:wiki']};
    let pageId: string | undefined;
    for (const operation of ['created', 'updated']) {
      const upsert = () => humanWikiUpsert({title: 'Private heading', content: operation, scope: 'user',
        idempotency_key: 'wiki-' + operation}, wikiOnly);
      const initial = JSON.parse((await upsert()).content[0]!.text);
      assert.ok(initial.id);
      pageId ??= initial.id;
      assert.deepEqual(initial, {operation, id: pageId});
      assert.deepEqual(await receipt('wiki_upsert', 'wiki-' + operation), initial);
      assert.deepEqual(JSON.parse((await upsert()).content[0]!.text), initial);
    }
    // No conversation exists for this pair. Both directions start independently.
    const deftyId = await ensureDeftyMembership(orgId);
    await db.insert(spaceMembers).values({space_id: room, user_id: deftyId});
    const activeRoster = JSON.parse((await humanSpaceGet({space_id: room}, chat)).content[0]!.text);
    assert.ok(activeRoster.members.some((person: {id: string}) => person.id === deftyId));
    await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, deftyId)));
    const dms = () => db.select({id: spaces.id}).from(spaces).where(and(eq(spaces.org_id, orgId), eq(spaces.type, 'dm')));
    assert.deepEqual(await dms(), []);
    const firstContacts = [
      () => humanSendMessage({user_id: other, content: 'First outbound', idempotency_key: 'first-out'}, chat),
      () => humanSendMessage({user_id: userId, content: 'First inbound', idempotency_key: 'first-in'}, {...chat, user_id: other}),
    ];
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
    assert.equal(afterContacts.receipts, beforeContacts.receipts + 2);
    assert.deepEqual(await Promise.all(firstContacts.map(call => call())), sentTogether);
    assert.deepEqual(await inactiveEffects(), afterContacts);
    const dmTarget = and(eq(spaces.org_id, orgId), eq(spaces.id, dm));
    const teamId = randomUUID();
    await db.insert(teams).values({id: teamId, org_id: orgId, name: 'Chat team', handle: 'chat-team'});
    await db.insert(teamResources).values({team_id: teamId, org_id: orgId, resource_type: 'space', resource_id: dm});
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
      const answers = [
        profile,
        await firstContacts[0]!(),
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
    const maskedPeer = JSON.parse((await firstContacts[0]!()).content[0]!.text);
    assert.equal(maskedPeer.content, 'First outbound');
    for (const field of ['target_user_id', 'target_user_name', 'target_user_email']) assert.equal(maskedPeer[field], null);
    await db.update(orgMembers).set({is_active: true}).where(peerMembership);
    // The retained workspace and room links do not make a retired employee a live DM target.
    await db.update(users).set({kind: 'agent', is_agent: true}).where(eq(users.id, other));
    await checkDirectory(false);
    await checkDmLabels(false);
    assert.deepEqual((await roomMembers()).map(person => person.id), [userId]);
    const maskedAgent = JSON.parse((await firstContacts[0]!()).content[0]!.text);
    assert.equal(maskedAgent.target_user_id, null);
    const beforeAgent = await inactiveEffects();
    const refusedAgent = await humanSendMessage({user_id: other, content: 'Retired', idempotency_key: randomUUID()}, chat);
    assert.equal(refusedAgent.isError, true);
    assert.deepEqual(await inactiveEffects(), beforeAgent);
    await db.update(users).set({kind: 'human', is_agent: false}).where(eq(users.id, other));
    await db.delete(spaceMembers).where(and(eq(spaceMembers.user_id, other), eq(spaceMembers.space_id, dm)));
    await checkDmLabels(false);
    await db.insert(spaceMembers).values({space_id: dm, user_id: other});
    await checkDmLabels(true);
    await db.update(spaces).set({name: 'Direct'}).where(dmTarget);
    const send = () => humanSendMessage({space_id: dm, content: 'Hello', idempotency_key: 'direct-room'}, chat);
    const sent = JSON.parse((await send()).content[0]!.text);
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
      const namedSend = await humanSendMessage({...target, content: 'Named message ' + index, idempotency_key: randomUUID()}, chat);
      assert.equal(namedSend.isError, false);
      assert.equal(JSON.parse(namedSend.content[0]!.text).space_id, room);
      const namedWiki = await humanWikiUpsert({...target, scope: 'space', title: 'Named page ' + index,
        content: 'Named text', idempotency_key: randomUUID()}, ctx);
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
      () => humanMessagePost({space_id: dm, content: 'Archived post', idempotency_key: randomUUID()}, chat),
      () => humanMessagePost({space_id: dm, parent_id: sent.id, content: 'Archived reply', idempotency_key: randomUUID()}, chat),
      () => humanSendMessage({space_id: dm, content: 'Archived send', idempotency_key: randomUUID()}, chat),
      () => humanSendMessage({thread_id: sent.id, content: 'Archived thread', idempotency_key: randomUUID()}, chat),
    ]) {
      const refusal = await call();
      assert.equal(refusal.isError, true);
      assert.equal(refusal.content[0]!.text, 'This space is archived');
    }
    assert.deepEqual(await inactiveEffects(), beforeArchived);
    await db.update(spaces).set({is_archived: false}).where(dmTarget);
    const retried = JSON.parse((await send()).content[0]!.text);
    assert.equal(retried.url, '/chat?space=' + dm + '&message=' + sent.id);
    assert.equal(retried.space_name, 'Direct');
    assert.deepEqual(retried, sent);
    for (const [key, address, kind, person] of [
      ['person', {user_id: other}, 'dm', other],
      ['thread', {thread_id: sent.id}, 'thread', null],
      ['fresh-room', {space_id: dm}, 'space', null],
    ] as const) {
      const args = {...address, content: 'Hello ' + key, idempotency_key: key};
      const initial = JSON.parse((await humanSendMessage(args, chat)).content[0]!.text);
      assert.equal(initial.target_kind, kind);
      assert.equal(initial.target_user_id, person);
      assert.equal(initial.target_user_email, person ? other + '@example.test' : null);
      assert.deepEqual(await receipt('send_message', key), {id: initial.id, space_id: dm, target_kind: kind, target_user_id: person});
      assert.deepEqual(JSON.parse((await humanSendMessage(args, chat)).content[0]!.text), initial);
      assert.deepEqual(JSON.parse((await humanSendMessage(args, {...chat, scopes: ['write:messages']})).content[0]!.text), {id: initial.id});
    }
    await db.delete(spaceMembers).where(and(eq(spaceMembers.user_id, other), eq(spaceMembers.space_id, dm)));
    const afterDeparture = await humanSendMessage({user_id: other, content: 'Hello person', idempotency_key: 'person'}, chat);
    assert.equal(afterDeparture.isError, false);
    const delivered = JSON.parse(afterDeparture.content[0]!.text);
    assert.equal(delivered.content, 'Hello person');
    for (const key of ['target_user_id', 'target_user_name', 'target_user_email']) assert.equal(delivered[key], null);
    await db.delete(spaceMembers).where(and(eq(spaceMembers.user_id, userId), eq(spaceMembers.space_id, dm)));
    assert.equal((await send()).isError, true);
    const posted = await humanMessagePost({...post, idempotency_key: 'new-post'}, chat);
    const message = JSON.parse(posted.content[0]!.text);
    assert.deepEqual(await receipt('message_post', 'new-post'), {id: message.id, space_id: room});
    const transition = {task_id: child, status: 'todo', reason: 'Private reason', idempotency_key: 'transition'};
    const writeTransition = await humanTaskTransition(transition, taskOnly);
    assert.deepEqual(JSON.parse(writeTransition.content[0]!.text), {id: child});
    const changedTask = await receipt('task_transition', 'transition');
    assert.deepEqual(changedTask.transition, {from: 'backlog', to: 'todo'});
    assert.doesNotMatch(JSON.stringify(changedTask), /Private reason|description|title/);
    const comment = {task_id: child, content: 'Later removed', idempotency_key: 'comment'};
    const commentId = JSON.parse((await humanCommentOnTask(comment, writer)).content[0]!.text).id;
    assert.deepEqual(await receipt('comment_on_task', 'comment'), {id: commentId, task_id: child});
    assert.equal((await humanCommentOnTask(comment, writer)).isError, false);
    await db.update(taskComments).set({is_deleted: true}).where(and(eq(taskComments.org_id, orgId), eq(taskComments.id, commentId)));
    assert.equal((await humanCommentOnTask(comment, writer)).isError, true);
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
      const denied = await humanTaskCreate({...bundleInput, source_message_id, idempotency_key: randomUUID()},
        source_message_id === source ? taskOnly : writer);
      assert.equal(denied.isError, true);
      assert.equal(denied.content[0]!.text, source_message_id === source ? 'Missing MCP scope: read:messages' : 'Source message not found or not visible');
      assert.deepEqual(await effects(), beforeDenied);
    }
    for (const actor of [taskOnly, writer]) {
      const args = {...bundleInput, idempotency_key: randomUUID(), ...(actor === writer ? {source_message_id: source} : {})};
      const before = await effects();
      const result = await humanTaskCreate(args, actor);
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
      assert.deepEqual(JSON.parse((await humanTaskCreate(args, actor)).content[0]!.text), {id: initial.id});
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
        () => humanTaskUpdate({task_id: linked, patch: {assignee_id: userId}, idempotency_key: randomUUID()}, actor),
        () => humanTaskTransition({task_id: linked, status: 'todo', idempotency_key: randomUUID()}, actor),
        () => humanTaskUpdate({task_id: linked, patch: {title: randomUUID()}, idempotency_key: randomUUID()}, actor),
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
        () => humanTaskUpdate({task_id: linked, patch: {status: 'done'}, idempotency_key: randomUUID()}, writer),
        () => humanTaskTransition({task_id: linked, status: 'done', idempotency_key: randomUUID()}, writer),
      ]) {
        await assert.rejects(call(), /History unavailable/);
        assert.equal((await db.select().from(tasks).where(target))[0]!.status, 'todo');
      }
    } finally { fault.mock.restore(); }
    const changes = await Promise.all(['in_progress', 'done'].map(status =>
      humanTaskTransition({task_id: linked, status, idempotency_key: randomUUID()}, writer)));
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
    const createProject = () => humanProjectCreate({name: 'Original', prefix: 'PRJ', idempotency_key: 'project'}, writer);
    const project = JSON.parse((await createProject()).content[0]!.text).project;
    const updateProject = () => humanProjectUpdate({project_id: project.id, name: 'Changed', idempotency_key: 'change'}, writer);
    const archiveProject = () => humanProjectArchive({project_id: project.id, idempotency_key: 'archive'}, writer);
    const view = () => humanTaskSavedViewCreate({name: 'View', config: {}, idempotency_key: 'view'}, writer);
    const keyedBulk = {task_ids: [child, linked], updates: {estimation:'Private estimate'}, idempotency_key: randomUUID()};
    const beforeBulk = await effects();
    const firstBulk = await humanTaskBulkUpdate(keyedBulk, taskOnly);
    const outcome = JSON.parse(firstBulk.content[0]!.text);
    assert.deepEqual({...outcome, updated_ids: [...outcome.updated_ids].sort()}, {
      success:true, requested:2, updated:2, updated_ids:[child, linked].sort(), fields:['estimation'],
    });
    assert.deepEqual(await receipt('task_bulk_update', keyedBulk.idempotency_key), outcome);
    const afterBulk = await effects();
    assert.equal(afterBulk.activity, beforeBulk.activity + 2);
    assert.deepEqual(await humanTaskBulkUpdate(keyedBulk, taskOnly), firstBulk);
    const bulkConflict = await humanTaskBulkUpdate({...keyedBulk, updates: {estimation:'New estimate'}}, taskOnly);
    assert.equal(bulkConflict.isError, true);
    assert.doesNotMatch(bulkConflict.content[0]!.text, /estimate|updated_ids/);
    assert.deepEqual(await effects(), afterBulk);
    const bulk = () => humanTaskBulkUpdate({task_ids: [child], updates: {priority: 'p1'}, idempotency_key: 'bulk'}, writer);
    for (const call of [updateProject, archiveProject, view, bulk]) assert.equal((await call()).isError, false);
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
      () => humanTaskTransition(transition, taskOnly)]) {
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
    const guestRetry = await createProject();
    assert.equal(JSON.parse(guestRetry.content[0]!.text).status, 'already_completed');
    assert.ok(!guestRetry.content[0]!.text.includes(project.id));
    await db.update(orgMembers).set({role: 'owner'}).where(membership);
    const sharedResult = await humanTaskSavedViewCreate({...sharedView, idempotency_key: randomUUID()}, writer);
    assert.equal(sharedResult.isError, false);
    assert.equal(JSON.parse(sharedResult.content[0]!.text).saved_view.is_shared, true);
    assert.equal((await humanTaskSavedViewCreate({...sharedView, config: {projectId: hidden}, idempotency_key: randomUUID()}, writer)).isError, true);
    const editedProject = JSON.parse((await createProject()).content[0]!.text);
    assert.equal(editedProject.project.name, 'Changed');
    assert.equal(editedProject.url, '/tasks?project=' + project.id);
    await db.update(savedViews).set({name: 'Renamed'}).where(eq(savedViews.org_id, orgId));
    assert.equal(JSON.parse((await view()).content[0]!.text).saved_view.name, 'Renamed');
    const summary = {success: true, requested: 1, updated: 1, updated_ids: [child], fields: ['priority']};
    assert.deepEqual(await receipt('task_bulk_update', 'bulk'), summary);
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
    const args = {title: 'Original', idempotency_key: 'create-note'};
    const stored = textResult({created: true, document_id: id, title: 'Original', url: '/d/' + id});
    await withIdempotency('note_create', args, ctx, async () => stored);
    await db.update(documents).set({title: 'Revised'}).where(and(eq(documents.org_id, fx.orgId), eq(documents.id, id)));
    const updateArgs = {note_id: id, idempotency_key: 'visible-note'};
    const outcome = {updated: true, landing: 'direct', action_id: randomUUID()};
    await withIdempotency('note_update', updateArgs, ctx, async () => textResult({...outcome, document_id: id}));
    const current = await readNoteDocument(fx.orgId, ctx.user_id, id);
    assert.ok(current);
    const expected = textResult({...outcome, document_id: id, url: current.url, note: {...current, document_id: id}});
    assert.equal(JSON.stringify(await humanNoteUpdate(updateArgs, ctx)), JSON.stringify(expected));
    const limited = {...ctx, scopes: ['write:workspace']};
    const createDocument = docsTools.find(tool => tool.name === 'document_create')!.handler;
    const docArgs = {title: 'New document', idempotency_key: 'limited-document'};
    assert.deepEqual(await createDocument(docArgs, limited), textResult({created: true}));
    assert.deepEqual(await createDocument(docArgs, limited), textResult({created: true}));
    assert.equal(JSON.parse((await createDocument(docArgs, ctx)).content[0]!.text).title, 'New document');
    const createArgs = {title: 'Personal', content: 'Private', idempotency_key: 'limited-create'};
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await humanNoteCreate(createArgs, limited), textResult({created: true}));
    }
    const visible = JSON.parse((await humanNoteCreate(createArgs, ctx)).content[0]!.text);
    assert.equal(visible.note.title, 'Personal');
    const note_id = visible.document_id;
    assert.ok(note_id);
    for (const [call, expectedResult] of [
      [() => humanNoteUpdate({note_id, idempotency_key: 'limited-noop'}, limited), {updated: false}],
      [() => humanNoteUpdate({note_id, title: 'Renamed', idempotency_key: 'limited-update'}, limited), {updated: true}],
      [() => humanNoteArchive({note_id, idempotency_key: 'limited-archive'}, limited), {archived: true}],
    ] as const) {
      assert.deepEqual(await call(), textResult(expectedResult));
      assert.deepEqual(await call(), textResult(expectedResult));
    }
    for (const replay of [
      (viewer: typeof ctx) => humanNoteCreate(args, viewer),
      (viewer: typeof ctx) => documentCreateReplay(viewer)(stored),
    ]) {
      assert.match((await replay(ctx)).content[0]!.text, /Revised/);
      assert.deepEqual(JSON.parse((await replay(limited)).content[0]!.text), {created: true});
    }
  } finally {
    await db.delete(oauthAuditEvents).where(eq(oauthAuditEvents.org_id, fx.orgId));
    await fx.teardown();
  }
});
