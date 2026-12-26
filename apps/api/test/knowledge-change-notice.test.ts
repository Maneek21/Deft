/**
 * What a chat's room hears when Knowledge changes (170): the page's id, the
 * chat and the source message, never the page. Everyone in the room hears it,
 * whether or not they may open the page, so a private page's title, slug or
 * words must not ride on it. Every sender goes through knowledgeChangeNotice.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deliverKnowledgeChange, knowledgeChangeAudience, knowledgeChangeNotice } from '../src/lib/knowledge-events.js';

const src = fileURLToPath(new URL('../src', import.meta.url));

test('a notice holds the page id, the chat and the source message, and nothing else of the page', () => {
  const privatePage = {
    id: 'page-1', title: 'Salary bands for 2027', slug: 'salary-bands-2027', content: 'Band C is 140k',
    scope: 'user', user_id: 'owner-1', metadata: { secret: true },
  };
  assert.deepEqual(knowledgeChangeNotice(privatePage, 'room-1', 'message-1'), { id: 'page-1', space_id: 'room-1', source_message_id: 'message-1' });
  assert.deepEqual(knowledgeChangeNotice({ id: 'page-2' }, 'room-1'), { id: 'page-2', space_id: 'room-1', source_message_id: null });
  assert.ok(!JSON.stringify(knowledgeChangeNotice(privatePage, 'room-1')).match(/Salary|salary|140k|owner-1/));
});

test('the room hears about a page only when the room may read it; otherwise its author is the only one who might', () => {
  const page = { id: 'p', org_id: 'org-1', user_id: 'owner-1', agent_employee_id: null, space_id: 'room-1' };
  const author = { author: 'owner-1', org: 'org-1' };
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'org', space_id: null, origin_space_id: 'room-1' }, 'room-1'), 'space:room-1', 'a workspace page from this room');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'org' }, 'room-1'), 'space:room-1', 'a workspace page of this room');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'org', space_id: null, origin_space_id: 'room-2' }, 'room-1'), author,
    'a workspace page from another room: the room (and any guest in it) hears nothing, not even its id');
  assert.equal(knowledgeChangeAudience({ id: 'p', org_id: 'org-1', scope: 'org', space_id: null, origin_space_id: null }, 'room-1'), null,
    'a workspace page from no room, with no author: nobody');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'space' }, 'room-1'), 'space:room-1', 'a page of this room');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'space', space_id: 'room-2' }, 'room-1'), author, 'another room\'s page: its author, if they may');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'user' }, 'room-1'), author, 'a private page: its author, if they may');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'user', user_id: null }, 'room-1'), 'space:room-1', 'a private page with no author is read through its room');
  assert.equal(knowledgeChangeAudience({ ...page, scope: 'user', user_id: null, agent_employee_id: 'emp-1' }, 'room-1'), null, 'an employee\'s private page: nobody');
  assert.equal(knowledgeChangeAudience({ id: 'p' }, 'room-1'), null, 'a page whose reach is not known: nobody');
});

test('the author hears only when they may open the page and read the chat; else nobody does', async () => {
  const page = { id: 'p', org_id: 'org-1', user_id: 'owner-1', scope: 'space', space_id: 'room-2' };
  for (const [may, heard] of [[false, []], [true, [['org-user:org-1:owner-1', 'knowledge:updated', { id: 'p', space_id: 'room-1', source_message_id: 'm-1' }]]]] as const) {
    const sent: unknown[] = [];
    const asked: unknown[] = [];
    await deliverKnowledgeChange('knowledge:updated', 'room-1', page, 'm-1', {
      authorMayHear: async (pageId, orgId, userId, spaceId) => { asked.push([pageId, orgId, userId, spaceId]); return may; },
      guestsMayHear: async () => { throw new Error('not asked'); },
      send: (to, event, notice) => { sent.push([to, event, notice]); },
    });
    assert.deepEqual(asked, [['p', 'org-1', 'owner-1', 'room-1']], 'the author is checked against the page and the chat');
    assert.deepEqual(sent, heard, may ? 'told' : 'nobody is told');
  }
  // A page the room may read is told to the room with no author check.
  const sent: unknown[] = [];
  await deliverKnowledgeChange('knowledge:created', 'room-1', { id: 'q', scope: 'org', origin_space_id: 'room-1' }, null, {
    authorMayHear: async () => { throw new Error('not asked'); },
    guestsMayHear: async () => true,
    send: (to, event, notice) => { sent.push([to, event, notice]); },
  });
  assert.deepEqual(sent, [['space:room-1', 'knowledge:created', { id: 'q', space_id: 'room-1', source_message_id: null }]]);
});

test('a workspace page with text of another room is told to the members in its room, not to the guests', async () => {
  const notice = { id: 'q', space_id: 'room-1', source_message_id: null };
  for (const [page, heard] of [
    [{ id: 'q', org_id: 'org-1', scope: 'org', origin_space_id: 'room-1' }, [['space:room-1', 'knowledge:updated', notice, 'org-1']]],
    [{ id: 'q', scope: 'org', origin_space_id: 'room-1' }, []],
  ] as const) {
    const sent: unknown[] = [], asked: unknown[] = [];
    await deliverKnowledgeChange('knowledge:updated', 'room-1', page, null, {
      authorMayHear: async () => { throw new Error('not asked'); },
      guestsMayHear: async (...args) => { asked.push(args); return false; },
      send: (...args) => { sent.push(args); },
    });
    assert.deepEqual(asked, [['q', 'room-1']]);
    assert.deepEqual(sent, heard, 'org_id' in page ? 'members only' : 'a page whose workspace is not known: nobody');
  }
});

test('a failed author check or send never rejects: nothing is sent, and the warning names no content', async (t) => {
  const warned: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warned.push(args.map(String).join(' ')); });
  const page = { id: 'p-secret', org_id: 'org-1', user_id: 'owner-1', scope: 'user' };
  const sent: unknown[] = [];
  await deliverKnowledgeChange('knowledge:created', 'room-1', page, 'm-1', {
    authorMayHear: async () => { throw new Error('connection reset: Budget freeze'); },
    guestsMayHear: async () => true,
    send: (to, event, notice) => { sent.push([to, event, notice]); },
  });
  assert.deepEqual(sent, [], 'nothing is sent');
  await deliverKnowledgeChange('knowledge:created', 'room-1', { id: 'q', scope: 'org', origin_space_id: 'room-1' }, null, {
    authorMayHear: async () => true,
    guestsMayHear: async () => true,
    send: () => { throw new Error('socket closed'); },
  });
  assert.equal(warned.length, 2, 'each failure is warned about once');
  for (const line of warned) {
    assert.doesNotMatch(line, /Budget|p-secret|owner-1|room-1|connection reset|socket closed/, 'no page, person, room or error text');
  }
});

test('every knowledge event the API sends goes through the notice; no sender builds its own', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.ts$/.test(name)) files.push(full);
    }
  };
  walk(src);
  const own = files.filter((file) => !file.endsWith(path.join('lib', 'knowledge-events.ts')))
    .filter((file) => /\.emit\(\s*['"`]knowledge:/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(own, [], 'a knowledge event sent without knowledgeChangeNotice');
  const senders = files.filter((file) => /emit(Room)?KnowledgeChange\(/.test(readFileSync(file, 'utf8'))).map((file) => path.relative(src, file).replace(/\\/g, '/')).sort();
  for (const sender of ['lib/mcp-tools/wiki-create.ts', 'routes/knowledge.ts', 'workers/handlers/memory-extract.ts']) {
    assert.ok(senders.includes(sender), `${sender} sends through the notice`);
  }
});
