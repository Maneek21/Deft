/** What a lookup sends to the model: every hit once, with the address its source has. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import { messages, orgMembers, orgs, projects, spaceMembers, spaces, tasks, users, wikiPages } from '@deft/db/schema';
import { documents, driveMembers, drives } from '@deft/db/documents';
import { executeToolCall } from '../src/lib/agent-context.js';
import { createModuleNextReadsResolver, nativeAgentToolResult } from '../src/lib/agent-module-next-reads.js';
import { closeDb, db } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const run = randomUUID().replace(/-/g, '').slice(0, 8);
const org = randomUUID(), ann = randomUUID(), ben = randomUUID(), room = randomUUID(), project = randomUUID(), drive = randomUUID();
const prefix = `S${run.slice(0, 5).toUpperCase()}`;
const resolver = createModuleNextReadsResolver({ availableToolNames: [], executeRead: async () => { throw new Error('not used'); } });

async function lookup(operation: string, input: Record<string, unknown>) {
  const { result, citations } = await executeToolCall(operation, input, org, ann);
  const kept = JSON.stringify({ result, citations });
  const formatted = await nativeAgentToolResult({ resolver, operation, input, result, sources: citations });
  assert.equal(JSON.stringify({ result, citations }), kept, 'the stored result and the citations are not changed');
  assert.deepEqual(formatted.sources, citations, 'the sources shown to people are the citations');
  return { result, citations, content: formatted.content, model: JSON.parse(formatted.content),
    before: JSON.stringify({ result, sources: citations }).length };
}

describe('search results for the model', { skip: !safeTestDatabaseUrl() }, () => {
  before(async () => {
    await db.insert(orgs).values({ id: org, name: 'Search size', slug: `search-size-${run}` });
    await db.insert(users).values([ann, ben].map((id, i) => ({ id, name: ['Ann Example', 'Ben Example'][i]!, email: `size-${i}-${run}@example.test` })));
    await db.insert(orgMembers).values([ann, ben].map((user_id) => ({ org_id: org, user_id, role: 'member' as const })));
    await db.insert(spaces).values({ id: room, org_id: org, name: `launch-${run}`, type: 'public', created_by: ann });
    await db.insert(spaceMembers).values([ann, ben].map((user_id) => ({ space_id: room, user_id })));
    await db.insert(messages).values(Array.from({ length: 10 }, (_, i) => ({ org_id: org, space_id: room, user_id: i % 2 ? ann : ben,
      content: `Launch checklist item ${i}: the copy for page ${i} is ready and waits for a last look before Friday.` })));
    await db.insert(projects).values({ id: project, org_id: org, name: 'Website launch', prefix, lead_id: ann });
    await db.insert(tasks).values(Array.from({ length: 20 }, (_, i) => ({ org_id: org, project_id: project, number: i + 1, created_by: ann,
      title: i === 3 ? 'Launch | page\n](/tasks?task=X-1)' : `Launch page ${i}: check the copy and pictures`,
      status: 'todo' as const, priority: 'p2' as const, assignee_id: i % 3 ? ann : null, due_date: i % 2 ? new Date('2026-07-01T12:00:00Z') : null })));
    await db.insert(drives).values({ id: drive, org_id: org, name: 'My drive', kind: 'personal', owner_user_id: ann, created_by: ann });
    await db.insert(driveMembers).values({ org_id: org, drive_id: drive, principal_type: 'user', principal_id: ann, role: 'full' });
    await db.insert(documents).values(Array.from({ length: 5 }, (_, i) => {
      const text = `Launch plan ${i}: who writes what, and when each page is ready. `.repeat(4);
      return { org_id: org, drive_id: drive, title: `Launch plan ${i}`, content_text: text, created_by: ann,
        content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } };
    }));
    await db.insert(wikiPages).values(Array.from({ length: 4 }, (_, i) => ({ org_id: org, scope: 'org' as const, type: 'decision' as const, user_id: ann,
      title: `Launch decision ${i}`, slug: `launch-decision-${i}-${run}`, content: `We launch page ${i} on Friday.`, summary: `Page ${i} on Friday` })));
  });
  after(async () => {
    for (const table of [messages, tasks, projects, documents, driveMembers, drives, wikiPages]) await db.delete(table).where(eq(table.org_id, org)).catch(() => undefined);
    await db.delete(spaceMembers).where(eq(spaceMembers.space_id, room));
    await db.delete(spaces).where(eq(spaces.org_id, org));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, org));
    await db.delete(orgs).where(eq(orgs.id, org)).catch(() => undefined);
    await db.delete(users).where(inArray(users.id, [ann, ben])).catch(() => undefined);
    await closeDb();
  });

  test('three lookups take less than two thirds of the text', async () => {
    const reads = [await lookup('search_tasks', { query: 'Launch' }), await lookup('search_messages', { query: 'Launch' }), await lookup('search_documents', { query: 'Launch' })];
    const before = reads.reduce((sum, read) => sum + read.before, 0), after = reads.reduce((sum, read) => sum + read.content.length, 0);
    console.log(`characters/4: ${reads.map((read) => `${Math.round(read.before / 4)} -> ${Math.round(read.content.length / 4)}`).join(', ')}; together ${Math.round(before / 4)} -> ${Math.round(after / 4)}`);
    assert.ok(after < before * 2 / 3, `${before} -> ${after}`);
  });

  for (const operation of ['search_tasks', 'list_my_tasks']) test(`${operation}: every fact once, the address as in the citation`, async () => {
    const { result, citations, model } = await lookup(operation, { query: 'Launch' });
    assert.ok(result.length > 5);
    assert.equal(model.sources, undefined);
    model.result.forEach((entry: any, i: number) => {
      const { number, project_prefix, display_name, ...facts } = result[i];
      assert.deepEqual(entry, JSON.parse(JSON.stringify({ ...facts, url: citations[i]!.url })));
      assert.equal(entry.identifier, `${project_prefix}-${number}`);
      assert.equal(display_name, `${entry.identifier} "${entry.title}"`);
    });
  });

  test('search_messages: author, text, room, time and address', async () => {
    const { result, citations, model } = await lookup('search_messages', { query: 'Launch' });
    assert.equal(model.sources, undefined);
    model.result.forEach((entry: any, i: number) => {
      const hit = result[i], source = citations[i] as any;
      assert.deepEqual(entry, { id: hit.id, content: hit.content, user_name: hit.user_name, space_name: hit.space_name,
        when: hit.source_label.slice(hit.user_name.length + 2), url: source.url, created_at: source.created_at });
      assert.ok(entry.url.includes(hit.space_id));
    });
  });

  for (const [operation, list] of [['search_documents', 'documents'], ['search_notes', 'notes'], ['wiki_search', 'pages'],
    ['search_decisions', null], ['search_knowledge', null]] as const) test(`${operation}: the hits as they are, not listed again as sources`, async () => {
    const { result, citations, model } = await lookup(operation, { query: 'Launch' });
    const hits = list ? result[list] : result, entries = list ? model.result[list] : model.result;
    assert.ok(hits.length > 0);
    assert.equal(citations.length, hits.length);
    assert.equal(model.sources, undefined);
    assert.deepEqual(entries, JSON.parse(JSON.stringify(hits)));
    if (operation === 'search_documents') assert.deepEqual(entries.map((entry: any) => entry.url), citations.map((source) => source.url));
  });
});
