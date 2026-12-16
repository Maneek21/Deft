import { createServer } from 'node:http';
import { Hono } from 'hono';
import { setupSocket } from '../src/socket.js';
import { eventRoutes } from '../src/routes/events.js';
import { documents } from '@deft/db/documents';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { humanNoteCreate } from '../src/lib/mcp-tools/human/domains/docs.js';
import { documentCreateReplay } from '../src/lib/mcp-tools/documents.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { events, jobQueue, nativeCreateRequests, orgMembers, orgs, projects, tasks, taskActivity, taskComments, users, spaces, spaceMembers, messages, wikiOpsLog, savedViews, wikiPages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { runMcpWrite } from '../src/lib/mcp-receipts.js';
import { calendarCreateAdapter, humanCalendarEventUpdate, humanCalendarEventCancel, humanCalendarEventCreate } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { memoryWriteAdapter, humanMemoryWrite, humanWikiUpsert } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { assignedTaskPage, humanCommentOnTask, humanTaskGet, taskBodyPage, humanTaskUpdate, humanTaskTransition, humanProjectCreate, humanProjectUpdate, humanProjectArchive, humanTaskSavedViewCreate, humanTaskBulkUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { withIdempotency } from '../src/lib/mcp-tools/human/idempotency.js';
import { textResult } from '../src/lib/mcp-tools/types.js';
import { humanMessagePost } from '../src/lib/mcp-tools/human/domains/chat.js';
import { humanFetch } from '../src/lib/mcp-tools/human/domains/search.js';
import { humanAttentionDigest } from '../src/lib/mcp-tools/human/domains/triage.js';
import { humanMemberGet } from '../src/lib/mcp-tools/human/domains/people.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
if (process.env.DEFT_API_TEST_SHARD && !url) throw new Error('Parity tests require a disposable database');
after(closeDb);

test('native writes and receipts agree, retries read current permissions and never repeat effects', { skip: !url }, async t => {
  const orgId = randomUUID(), userId = randomUUID(), other = randomUUID();
  const ctx = { org_id: orgId, user_id: userId, role: 'member' as const,
    scopes: ['read:workspace', 'read:tasks', 'read:wiki', 'read:calendar', 'write:wiki', 'write:calendar'] };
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
    const room = randomUUID(), source = randomUUID();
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
    assert.ok(first.value);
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
    const joined = await humanWikiUpsert({scope: 'space', title: 'Joined', content: 'Text', source_message_id: source}, ctx);
    assert.equal(joined.isError, false);
    const post = {space_id: room, content: 'Source', idempotency_key: 'post'};
    const chat = {...ctx, scopes: ['write:messages', 'read:messages']};
    await withIdempotency('message_post', post, chat, async () => textResult({id: source, content: 'Source'}));
    await db.update(messages).set({content: 'Edited'}).where(and(eq(messages.org_id, orgId), eq(messages.id, source)));
    assert.match((await humanMessagePost(post, chat)).content[0]!.text, /Edited/);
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
    const receipt = await documentCreateReplay(ctx)({ content: [{ type: 'text',
      text: JSON.stringify({document_id: missing, title: 'Former title'}) }] });
    assert.deepEqual(JSON.parse(receipt.content[0]!.text), {created: true});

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
    const writer = {...ctx, scopes: [...ctx.scopes, 'write:tasks', 'write:workspace']};
    assert.equal((await humanTaskUpdate({task_id: child, patch: {title: 'Inactive'}}, writer)).isError, true);
    assert.equal((await humanTaskTransition({task_id: child, status: 'done'}, writer)).isError, true);
    await db.update(orgMembers).set({is_active: true, role: 'owner'}).where(membership);
    const commentId = randomUUID();
    await db.insert(taskComments).values({...entry, id: commentId, user_id: userId, content: 'Later removed'});
    const comment = {task_id: child, content: 'Later removed', idempotency_key: 'comment'};
    await withIdempotency('comment_on_task', comment, writer, async () => textResult({id: commentId}));
    assert.equal((await humanCommentOnTask(comment, writer)).isError, false);
    await db.update(taskComments).set({is_deleted: true}).where(and(eq(taskComments.org_id, orgId), eq(taskComments.id, commentId)));
    assert.equal((await humanCommentOnTask(comment, writer)).isError, true);
    const createProject = () => humanProjectCreate({name: 'Original', prefix: 'PRJ', idempotency_key: 'project'}, writer);
    const project = JSON.parse((await createProject()).content[0]!.text).project;
    const updateProject = () => humanProjectUpdate({project_id: project.id, name: 'Changed', idempotency_key: 'change'}, writer);
    const archiveProject = () => humanProjectArchive({project_id: project.id, idempotency_key: 'archive'}, writer);
    const view = () => humanTaskSavedViewCreate({name: 'View', config: {}, idempotency_key: 'view'}, writer);
    const bulk = () => humanTaskBulkUpdate({task_ids: [child], updates: {priority: 'p1'}, idempotency_key: 'bulk'}, writer);
    for (const call of [updateProject, archiveProject, view, bulk]) assert.equal((await call()).isError, false);
    await db.update(projects).set({is_deleted: true}).where(and(eq(projects.org_id, orgId), eq(projects.id, project.id)));
    await db.update(tasks).set({is_deleted: true}).where(and(eq(tasks.org_id, orgId), eq(tasks.id, child)));
    await db.delete(savedViews).where(eq(savedViews.org_id, orgId));
    for (const call of [createProject, updateProject, archiveProject, view, bulk]) {
      const result = await call();
      assert.ok(!JSON.stringify(result).includes(project.id) && !JSON.stringify(result).includes(child));
      assert.doesNotMatch(result.content[0]!.text, /Original|Changed|config/);
    }
  } finally {
    await db.delete(savedViews).where(eq(savedViews.org_id, orgId));
    await db.delete(taskComments).where(eq(taskComments.org_id, orgId));
    await db.delete(taskActivity).where(eq(taskActivity.org_id, orgId));
    await db.delete(tasks).where(eq(tasks.org_id, orgId));
    await db.delete(projects).where(eq(projects.org_id, orgId));
    await db.delete(events).where(eq(events.org_id, orgId));
    await db.delete(wikiOpsLog).where(eq(wikiOpsLog.org_id, orgId));
    await db.delete(wikiPages).where(eq(wikiPages.org_id, orgId));
    await db.delete(messages).where(eq(messages.org_id, orgId));
    await db.delete(spaceMembers).where(eq(spaceMembers.user_id, userId));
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
    const limited = {...ctx, scopes: ['write:workspace']};
    for (const replay of [
      (viewer: typeof ctx) => humanNoteCreate(args, viewer),
      (viewer: typeof ctx) => documentCreateReplay(viewer)(stored),
    ]) {
      assert.match((await replay(ctx)).content[0]!.text, /Revised/);
      assert.deepEqual(JSON.parse((await replay(limited)).content[0]!.text), {created: true});
    }
  } finally {
    await fx.teardown();
  }
});
