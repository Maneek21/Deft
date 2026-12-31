/**
 * Message search looks in the words people see: not in tags, addresses behind a link, markers or ids.
 *
 * Run: pnpm --filter @deft/api test test/search-visible-words-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { slackPayloadToMarkdown } from '@deft/shared';

const { closeDb, db } = await import('../src/lib/db.js');
const { messageSearchMatch } = await import('../src/lib/message-search-match.js');
const { searchMessagesPage } = await import('../src/routes/search.js');
const { humanSearch } = await import('../src/lib/mcp-tools/human.js');
const { executeToolCall } = await import('../src/lib/agent-context.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID();
const me = randomUUID();
const room = randomUUID();

const HOOK = { channel_hook: { id: 'h', name: 'Builds' } };
const LINK = 'target="_blank" rel="noopener noreferrer nofollow"';
const MESSAGES: Record<string, string> = {
  link: `<p>The menu is <a ${LINK} href="https://bakery.example/spring_menu">here</a></p>`,
  mention: '<p><span class="mention" data-deft-ref-kind="person" data-deft-ref-id="abc_blank_1">@Kai Moreno</span> brings bread</p>',
  token: 'Ask [[deft:person:abc_blank_2]] about the oven',
  bold: '<p>Please <strong>order</strong> flour</p><p>before noon</p>',
  signs: '<p>Q&amp;A at 5 &lt; 6&nbsp;pm, "quoted" isn\'t it</p>',
  code: '<pre><code class="language-python">def bake_bread(): return 50%</code></pre>',
  file: '[[file:f_1:oven plan.pdf:application/pdf:120:/api/files/f_1]] <p>Have a look</p>',
  typed: 'The value of snake_case is 5 < 6 and path C:\\oven',
  markdown: 'Read **the whole** story [on our page](https://bakery.example/long-story) now',
  path: slackPayloadToMarkdown({ text: 'See docs\\web-3.4' })!,
  hook: slackPayloadToMarkdown({ text: 'Build web-3 took 4.2 min_max!' })!,
  plain: 'blank page',
  minutes: '< 5 minutes left',
  most: '<= 10 loaves',
  heart: '<3',
  more: '<- a > b',
  told: '<@old_id_7|Riya> has the keys',
  toldHtml: '<p>&lt;@old_id_8|Riya&gt; has the van</p>',
  toldSigns: '<p>&lt;@old_id_9|Bread &amp; Butter&gt; is open</p>',
  fences: '```\nrye\n```\n```erlang\nspelt\n```',
  brackets: 'Pick [one [cake](https://bakery.example/list?tart[]=1&jam[a]=2) or [pie](/pies[1]) and [bun](/b "see [note]")',
  bracketFile: '[[file:f_2:rolls [new.pdf:application/pdf:120:/api/files/f_2]] [[clip:clip_9]] baked',
  fence: 'Try this:\n```haskell\nmain = bake\n```',
};
const ids = new Map<string, string>();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query("INSERT INTO users(id,email,name) VALUES($1,$1||'@words.test','Person')", [me]);
  await c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, me]);
  await c.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'bakery','public',$3)", [room, org, me]);
  await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, me]);
  for (const [name, content] of Object.entries(MESSAGES)) {
    const id = randomUUID();
    ids.set(id, name);
    await c.query('INSERT INTO messages(id,org_id,space_id,user_id,content,metadata) VALUES($1,$2,$3,$4,$5,$6)', [id, org, room, me, content, name === 'hook' || name === 'path' ? HOOK : {}]);
  }
});

after(async () => {
  await c.query('DELETE FROM messages WHERE org_id=$1', [org]);
  await c.query('DELETE FROM space_members WHERE space_id=$1', [room]);
  for (const table of ['spaces', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=$1', [me]).catch(() => undefined);
  await c.end();
  await closeDb();
});

const found = async (q: string) => (await searchMessagesPage({ user: { id: me, org_id: org }, q, limit: 50 })).messages.map((row) => ids.get(row.id)!).sort();

test('what is only in the code of a message is not found', async () => {
  assert.deepEqual(await found('blank'), ['plain']);
  assert.deepEqual(await found('_'), ['code', 'hook', 'typed']);
  for (const hidden of ['noopener', 'href', 'spring_menu', 'long-story', 'bakery.example', 'data-deft-ref-kind', '[[deft:', '[[file:', 'application/pdf', 'language', 'amp', 'nbsp', 'strong', '<p>']) {
    assert.deepEqual(await found(hidden), [], hidden);
  }
});

test('the words people see are found, also across bold words, lines and signs', async () => {
  const cases: Array<[string, string[]]> = [
    ['the menu is here', ['link']], ['KAI moreno brings', ['mention']], ['please order flour before', ['bold']],
    ['Q&A', ['signs']], ['5 < 6', ['signs', 'typed']], ['6 pm', ['signs']], ['"quoted" isn\'t', ['signs']],
    ['bake_bread():', ['code']], ['50%', ['code']], ['oven plan.pdf', ['file']], ['have a look', ['file']],
    ['snake_case', ['typed']], ['C:\\oven', ['typed']],
    ['the whole story on our page now', ['markdown']], ['**the whole**', ['markdown']],
    ['web-3 took 4.2 min_max!', ['hook']], ['  order   flour ', ['bold']],
  ];
  for (const [words, names] of cases) assert.deepEqual(await found(words), names, words);
});

test('brackets in a link or in the name of a file change nothing', async () => {
  assert.deepEqual(await found('[one cake or pie and bun'), ['brackets']);
  assert.deepEqual(await found('rolls [new.pdf'), ['bracketFile']);
  for (const hidden of ['tart', 'jam', 'pies', 'f_2', 'clip_9', 'see [note']) assert.deepEqual(await found(hidden), [], hidden);
});

test('% and _ stand for themselves', async () => {
  assert.deepEqual(await found('%'), ['code']);
  assert.deepEqual(await found('snake%case'), []);
  assert.deepEqual(await found('snake_c_se'), []);
});

test('Defty\'s message search follows the same rule', async () => {
  const names = async (query: string) => {
    const { result } = await executeToolCall('search_messages', { query, limit: 50 }, org, me);
    return (result as Array<{ id: string }>).map((row) => ids.get(row.id)!).sort();
  };
  assert.deepEqual(await names('blank'), ['plain']);
  assert.deepEqual(await names('order flour'), ['bold']);
});

test('a plain message that starts with < is found by its signs', async () => {
  assert.deepEqual(await found('<'), ['heart', 'minutes', 'more', 'most', 'signs', 'typed']);
  assert.deepEqual(await found('>'), ['more']);
  for (const [words, name] of [['< 5 minutes left', 'minutes'], ['<= 10', 'most'], ['<3', 'heart'], ['a > b', 'more']] as const) assert.deepEqual(await found(words), [name], words);
});

test('quotes and a backslash are found, and no words find nothing', async () => {
  assert.deepEqual(await found('"'), ['signs']);
  assert.deepEqual(await found("'"), ['signs']);
  // As written in Markdown too, where it stands before a sign.
  assert.deepEqual(await found('\\'), ['hook', 'path', 'typed']);
  for (const blank of ['', '  ', '\u00a0']) assert.deepEqual(await found(blank), [], JSON.stringify(blank));
});

test('an older mention is read as its name, and the language of a block of code is not read', async () => {
  assert.deepEqual(await found('@riya has the'), ['told', 'toldHtml']);
  assert.deepEqual(await found('old_id'), []);
  assert.deepEqual(await found('haskell'), []);
  assert.deepEqual(await found('main = bake'), ['fence']);
  assert.deepEqual(await found('@bread & butter is'), ['toldSigns']);
  assert.deepEqual([await found('spelt'), await found('erlang')], [['fences'], []]);
});

const reads = async (content: string, words: string) => {
  const { rows } = await db.execute(sql`SELECT (${messageSearchMatch(words, sql`made.content`)}) AS found FROM (SELECT ${content}::text AS content) made`) as unknown as { rows: Array<{ found: boolean }> };
  return rows[0]!.found;
};

test('the words after a < that opens no tag are found', async () => {
  assert.equal(await reads('<p>Check <x in the log</p><p>Order flour tomorrow</p>', 'order flour'), true);
  assert.equal(await reads('<p>a <b order <br> c</p>', 'c'), true);
});

test('an older mention whose name ends in & is read as its name', async () => {
  for (const name of ['AT&', 'A&G', 'A&gt', '&', 'A&&g', 'Q&A&']) {
    const message = `<p>&lt;@old_id|${name}&gt; is open</p>`;
    assert.equal(await reads(message, `@${name} is open`), true, name);
    assert.equal(await reads(message, 'old_id'), false, name);
  }
});

test('the search tool of connected assistants follows the same rule', async () => {
  const names = async (query: string) => {
    const answer = await humanSearch({ query, limit: 20 }, { org_id: org, user_id: me, role: 'member', scopes: ['read:messages'] } as never);
    return (JSON.parse(answer.content[0]!.text) as Array<{ id: string }>).map((row) => ids.get(row.id.replace('message:', ''))!).sort();
  };
  for (const words of ['blank', 'order flour', '%', '_', 'href', 'snake_c_se', 'web-3', '4.2', 'docs\\web-3.4', '< 5 minutes', '@riya']) {
    assert.deepEqual(await names(words), await found(words), words);
  }
  assert.deepEqual(await names('docs\\web-3.4'), ['path']);
  assert.deepEqual(await names('4.2'), ['hook']);
});

test('a top-level pre code message matches its visible code and never its markup tags', async () => {
  assert.deepEqual(await found('bake_bread'), ['code']);
  for (const hidden of ['<pre>', '</pre>', '<code>', 'pre', 'language-python']) {
    assert.deepEqual(await found(hidden), [], hidden);
  }
});

test('a message starting with a non-block-first tag still treats nested pre as HTML', async () => {
  const id = randomUUID();
  ids.set(id, 'divPre');
  await c.query(
    'INSERT INTO messages(id,org_id,space_id,user_id,content,metadata) VALUES($1,$2,$3,$4,$5,$6)',
    [id, org, room, me, '<div><pre><code>def knead_dough(): return 1</code></pre></div>', {}],
  );
  try {
    assert.deepEqual(await found('knead_dough'), ['divPre']);
    for (const hidden of ['div', 'pre', 'code', '<pre>']) {
      assert.deepEqual(await found(hidden), [], hidden);
    }
  } finally {
    ids.delete(id);
    await c.query('DELETE FROM messages WHERE id=$1', [id]);
  }
});
