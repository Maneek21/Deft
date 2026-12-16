import { createServer } from 'node:http';
import { Hono } from 'hono';
import { setupSocket } from '../src/socket.js';
import { eventRoutes } from '../src/routes/events.js';
import { documentCreateReplay } from '../src/lib/mcp-tools/documents.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { events, jobQueue, nativeCreateRequests, orgMembers, orgs, projects, tasks, users, wikiPages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { runMcpWrite } from '../src/lib/mcp-receipts.js';
import { calendarCreateAdapter } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { memoryWriteAdapter, humanMemoryWrite } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { assignedTaskPage, humanTaskGet, taskBodyPage } from '../src/lib/mcp-tools/human/domains/tasks.js';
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
    await db.insert(users).values([{ id: userId, name: 'Writer' }, { id: other, name: 'Other' }]);
    await db.insert(orgMembers).values([userId, other].map(user_id => ({ org_id: orgId, user_id, role: 'member' as const })));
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
    const meeting = { title: 'Meeting', start: '2026-01-01T10:00:00Z', end: '2026-01-01T11:00:00Z' };
    const create = () => runMcpWrite({ ...calendarCreateAdapter(ctx, meeting, credential), secret, payload: meeting,
      scope: { ...identity, operation: 'calendar_event_create' }, compatibility: 'new' });
    const web = new Hono();
    web.use('*', async (c, next) => {
      c.set('user', { id: userId, org_id: orgId, email: null, role: 'member' } as never);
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
    await db.update(events).set({ title: 'Rescheduled' }).where(and(eq(events.org_id, orgId), eq(events.id, saved.value.event.id)));
    const fresh = (await create()).value?.event;
    assert.ok(fresh && 'title' in fresh);
    assert.equal(fresh.title, 'Rescheduled');
    await db.delete(events).where(and(eq(events.org_id, orgId), eq(events.id, saved.value.event.id)));
    assert.deepEqual(await create(), { replayed: true, value: undefined });
    assert.deepEqual(await db.select().from(jobQueue).where(eq(jobQueue.org_id, orgId)), []);

    assert.equal(broadcast.mock.callCount(), 0);
    const missing = randomUUID();
    const receipt = await documentCreateReplay(ctx)({ content: [{ type: 'text',
      text: JSON.stringify({document_id: missing, title: 'Former title'}) }] });
    assert.deepEqual(JSON.parse(receipt.content[0]!.text), {created: true});

    await db.update(orgMembers).set({ role: 'guest' }).where(membership);
    await assert.rejects(memory(), { code: 'FORBIDDEN' });
    assert.deepEqual(await humanMemberGet({user_id: other}, ctx), await humanMemberGet({user_id: randomUUID()}, ctx));
    const project_id = randomUUID(), hidden = randomUUID(), parent = randomUUID();
    await db.insert(projects).values([{id: project_id, org_id: orgId, name: 'Visible', prefix: 'V'},
      { id: hidden, org_id: orgId, name: 'Unrelated', prefix: 'H' }]);
    await db.insert(tasks).values({ id: parent, org_id: orgId, project_id: hidden, created_by: other, title: 'Parent', number: 1 });
    const description = 'x'.repeat(511) + String.fromCodePoint(0x1f34e) + 'long text '.repeat(120);
    await db.insert(tasks).values(Array.from({length: 51}, (_, i) => ({
      org_id: orgId, project_id, number: i+1, title: 'Task ' + i, created_by: other, assignee_id: userId,
      updated_at: new Date(0), description, parent_task_id: parent,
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
        after = page.next;
      } while (after);
      assert.equal(ids.size, 51);
    }
    const child = (await assignedTaskPage({limit: 1}, ctx)).items[0]!.id;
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
  } finally {
    await db.delete(tasks).where(eq(tasks.org_id, orgId));
    await db.delete(projects).where(eq(projects.org_id, orgId));
    await db.delete(events).where(eq(events.org_id, orgId));
    await db.delete(wikiPages).where(eq(wikiPages.org_id, orgId));
    await db.delete(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
    await db.delete(orgs).where(eq(orgs.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(users).where(eq(users.id, other));
  }
});
