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
import { knowledgeChangeAudience, knowledgeChangeNotice } from '../src/lib/knowledge-events.js';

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

test('the room hears about a page only when the room may read it; a private page tells its owner alone', () => {
  const page = { id: 'p', org_id: 'org-1', user_id: 'owner-1', agent_employee_id: null, space_id: 'room-1' };
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'org' }, 'room-1'), 'space:room-1', 'a workspace page');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'space' }, 'room-1'), 'space:room-1', 'a page of this room');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'space', space_id: 'room-2' }, 'room-1'), 'org-user:org-1:owner-1', 'another room\'s page');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'user' }, 'room-1'), 'org-user:org-1:owner-1', 'a private page');
  assert.deepEqual(knowledgeChangeAudience({ ...page, scope: 'user', user_id: null }, 'room-1'), 'space:room-1', 'a private page with no author is read through its room');
  assert.equal(knowledgeChangeAudience({ ...page, scope: 'user', user_id: null, agent_employee_id: 'emp-1' }, 'room-1'), null, 'an employee\'s private page: nobody');
  assert.equal(knowledgeChangeAudience({ id: 'p' }, 'room-1'), null, 'a page whose reach is not known: nobody');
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
