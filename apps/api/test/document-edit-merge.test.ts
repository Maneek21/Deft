/** An agent's edit of blocks people changed after it read them: only its own changes go in, and nothing they typed is lost. */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { blockHash, DOCUMENT_FRAGMENT, jsonToMarkdown, jsonToText, jsonToYDoc, markdownToJson, yDocToJson } from '@deft/doc-schema';
import { applyOpsToJson, applyToFragment, type DocumentEditOp } from '../src/lib/document-edit.js';

type Block = Parameters<typeof jsonToYDoc>[0];

const documentOf = (...markdown: string[]): Block => ({
  type: 'doc', content: markdown.map((text, i) => ({ ...markdownToJson(text).content![0]!, attrs: { ...markdownToJson(text).content![0]!.attrs, id: `b${i}` } })),
});
/** The document as it is stored: canonical JSON. */
const stored = (json: Block): Block => {
  const doc = jsonToYDoc(json);
  try { return yDocToJson(doc); } finally { doc.destroy(); }
};
const block = (json: Block, id: string) => json.content!.find((node) => node.attrs?.id === id);
const markdownOf = (json: Block, id: string) => jsonToMarkdown({ type: 'doc', content: [block(json, id)!] });
const withRead = (read: Block, ops: DocumentEditOp[]) => ops.map((op) => (
  op.op === 'replace' || op.op === 'delete' ? { ...op, read: block(read, op.block_id) ?? null } : op));

/** One block: read as `before`, changed by people to `now`, and by the agent to `agent`. The Markdown it ends as, or null when refused. */
function merge(before: string, now: string, agent: string): string | null {
  const read = stored(documentOf(before));
  const result = applyOpsToJson(stored(documentOf(now)), withRead(read, [{ op: 'replace', block_id: 'b0', markdown: agent }]));
  if (result.conflictBlockIds?.length) {
    assert.deepEqual(result.conflictBlockIds, ['b0']);
    assert.deepEqual(result.changedBlockIds, []);
    return null;
  }
  return markdownOf(stored(result.json), 'b0');
}

for (const [name, before, now, agent, expected] of [
  ['words typed at the end', 'The call is on Thursday.', 'The call is on Thursday. Bring Ada', 'The call is on Friday.', 'The call is on Friday. Bring Ada'],
  ['words typed in the middle', 'The call is on Thursday.', 'The call with Ada is on Thursday.', 'Our call is on Friday.', 'Our call with Ada is on Friday.'],
  ['words typed at the start', 'The call is on Thursday.', 'Note: The call is on Thursday.', 'Our call is on Thursday.', 'Note: Our call is on Thursday.'],
  ['both add at the end', 'Agenda', 'Agenda from Ada', 'Agenda for Friday', 'Agenda from Ada for Friday'],
  ['a word a person deleted', 'Send the long report today', 'Send the report today', 'Send the long report tomorrow', 'Send the report tomorrow'],
  ['the same change on both sides', 'Due Thursday at noon', 'Due Friday at noon sharp', 'Due Friday at noon', 'Due Friday at noon sharp'],
  ['a person\'s formatting and link', 'Read the plan before the call', 'Read **the plan** before [the call](https://example.org) starts',
    'Study the plan before the call', 'Study **the plan** before [the call](https://example.org) starts'],
  ['the agent\'s formatting and link', 'Read the plan before the call', 'Read the plan twice before the call',
    'Read **the plan** before [the call](https://example.org)', 'Read **the plan** twice before [the call](https://example.org)'],
  ['a mention a person added', 'Ask about it', 'Ask [[deft:person:user_42]] about it', 'Ask about it today', 'Ask [[deft:person:user_42]] about it today'],
  ['a heading level', '## Old plan', '## Old plan for Ada', '### New plan', '### New plan for Ada'],
  ['a paragraph made a heading', 'Old plan', 'Old plan for Ada', '## New plan', '## New plan for Ada'],
  ['a list item', '- One\n- Two\n- Three', '- One\n- Two and more\n- Three', '- First\n- Two\n- Three\n- Four', '- First\n- Two and more\n- Three\n- Four'],
  ['a list item a person added', '- One\n- Two', '- One\n- Extra\n- Two', '- One\n- Second', '- One\n- Extra\n- Second'],
  ['a list item a person deleted', '- One\n- Two\n- Three', '- One\n- Three', '- One\n- Two\n- Third', '- One\n- Third'],
  ['a checked task', '- [ ] Call Ada\n- [ ] Send it', '- [x] Call Ada\n- [ ] Send it', '- [ ] Call Ada today\n- [ ] Send it', '- [x] Call Ada today\n- [ ] Send it'],
  ['a code block', '```ts\nconst a = 1;\nconst b = 2;\n```', '```ts\nconst a = 1;\nconst b = 2;\nrun(a);\n```', '```ts\nconst a = 3;\nconst b = 2;\n```',
    '```ts\nconst a = 3;\nconst b = 2;\nrun(a);\n```'],
] as const) {
  test(`an edit keeps ${name}`, () => assert.equal(merge(before, now, agent), expected));
}

test('an edit keeps what a person typed in a table cell and a row they added', () => {
  const rows = (...lines: string[]) => ['| Owner | Day |', '| --- | --- |', ...lines].join('\n');
  const result = merge(rows('| Ada | Friday |', '| Bo | Monday |'), rows('| Ada Lovelace | Friday |', '| Bo | Monday |', '| Cy | Sunday |'),
    rows('| Ada | Tuesday |', '| Bo | Monday |'));
  assert.ok(result);
  assert.deepEqual(result.split('\n').slice(2).map((line) => line.split('|').map((cell) => cell.trim()).filter(Boolean)),
    [['Ada Lovelace', 'Tuesday'], ['Bo', 'Monday'], ['Cy', 'Sunday']]);
});

for (const [name, before, now, agent] of [
  ['the same word', 'The call is on Thursday', 'The call is on Monday', 'The call is on Friday'],
  ['letters added to a word it replaces', 'The call is on Thursday', 'The call is on Thursdays', 'The call is on Friday'],
  ['words typed inside a phrase it replaces', 'Send draft report', 'Send draft budget report', 'Send final summary'],
  ['a list item it removes', '- One\n- Two\n- Three', '- One\n- Two and more\n- Three', '- One\n- Three'],
  ['a link it changes too', 'See [this](https://a.example)', 'See [this](https://b.example)', 'See [this](https://c.example)'],
  ['text it turns into a list', 'Milk and eggs', 'Milk and eggs and tea', '- Milk\n- Eggs'],
  ['a row where it adds a column', '| A | B |\n| --- | --- |\n| 1 | 2 |', '| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |', '| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 9 |'],
] as const) {
  test(`an edit is refused when people changed ${name}`, () => assert.equal(merge(before, now, agent), null));
}

test('a deletion is refused for a block that changed or was never read, and one bad operation refuses the edit', () => {
  const read = stored(documentOf('One', 'Two'));
  const now = stored(documentOf('One', 'Two and more', 'Three'));
  const conflicts = (ops: DocumentEditOp[]) => applyOpsToJson(now, withRead(read, ops)).conflictBlockIds;
  assert.deepEqual(conflicts([{ op: 'delete', block_id: 'b0' }]), []);
  assert.deepEqual(conflicts([{ op: 'delete', block_id: 'b1' }]), ['b1']);
  assert.deepEqual(conflicts([{ op: 'delete', block_id: 'b2' }]), ['b2']);
  assert.deepEqual(conflicts([{ op: 'replace', block_id: 'b0', markdown: 'First' }, { op: 'replace', block_id: 'b2', markdown: 'Third' }]), ['b2']);
});

test('a second operation on a block follows the first, not what was read', () => {
  const read = stored(documentOf('One two'));
  const now = stored(documentOf('One two typed'));
  const again = applyOpsToJson(now, withRead(read, [{ op: 'replace', block_id: 'b0', markdown: 'First two' }, { op: 'replace', block_id: 'b0', markdown: 'First second' }]));
  assert.equal(markdownOf(again.json, 'b0'), 'First second typed');
  const gone = applyOpsToJson(now, withRead(read, [{ op: 'replace', block_id: 'b0', markdown: 'First two' }, { op: 'delete', block_id: 'b0' }]));
  assert.deepEqual(gone.conflictBlockIds, ['b0']);
});

test('a block a person moved is edited where it is now, and one they deleted is missing', () => {
  const read = stored(documentOf('One', 'Two', 'Three'));
  const now: Block = { ...read, content: [read.content![2]!, read.content![0]!] };
  const moved = applyOpsToJson(now, withRead(read, [{ op: 'replace', block_id: 'b2', markdown: 'Third' }]));
  assert.deepEqual([moved.conflictBlockIds, moved.json.content!.map((node) => jsonToText({ type: 'doc', content: [node] }).trim())], [[], ['Third', 'One']]);
  assert.deepEqual(applyOpsToJson(now, withRead(read, [{ op: 'replace', block_id: 'b1', markdown: 'Second' }])).missingBlockIds, ['b1']);
});

test('a block an agent wrote is known again once stored, so its next operation needs no merge', () => {
  for (const markdown of ['Text **bold** [link](https://example.org)', '## Title', '- One\n  - Two', '3. Three\n4. Four', '- [x] Done', '> Quote', '```ts\nrun();\n```',
    '| A | B |\n| --- | --- |\n| 1 | 2 |', '<div data-callout><p>Note</p></div>', '![Chart](deft-file:file_1)', '---', '<div data-task-view></div>']) {
    const result = applyOpsToJson(stored(documentOf('One')), [{ op: 'replace', block_id: 'b0', markdown }]);
    assert.equal(blockHash(block(stored(result.json), 'b0')!), blockHash(result.agentBlocks.get('b0')!), markdown);
  }
});

test('without what the agent read, an operation applies as written', () => {
  const result = applyOpsToJson(stored(documentOf('Changed')), [{ op: 'replace', block_id: 'b0', markdown: 'New' }]);
  assert.equal(markdownOf(result.json, 'b0'), 'New');
});

test('two people typing in random places during an edit lose nothing, and every side ends with the same text', () => {
  let seed = 41_177;
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  };
  let applied = 0;
  let merged = 0;
  let refused = 0;
  for (let round = 0; round < 400; round++) {
    let count = 0;
    const words = (n: number) => Array.from({ length: n }, () => `w${round}x${count++}`).join(' ');
    const read = stored(documentOf(words(6), `## ${words(3)}`, `- ${words(2)}\n- ${words(3)}\n- ${words(2)}`,
      `| ${words(1)} | ${words(1)} |\n| --- | --- |\n| ${words(2)} | ${words(2)} |`, `> ${words(4)}`));
    const server = jsonToYDoc(read);
    const people = [new Y.Doc(), new Y.Doc()];
    const send = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
    people.forEach((person) => send(server, person));
    const typed: string[] = [];
    const deleted: string[] = [];

    const textsOf = (node: Y.XmlElement | Y.XmlFragment): Y.XmlText[] => node.toArray().flatMap((child) => (
      child instanceof Y.XmlText ? [child] : textsOf(child as Y.XmlElement)));
    const type = () => {
      const person = people[pick(2)]!;
      const texts = textsOf(person.getXmlFragment(DOCUMENT_FRAGMENT));
      const run = texts[pick(texts.length)]!;
      const now = run.toString();
      const spans = [...now.matchAll(/w\d+x\d+/g)];
      if (pick(8) === 0 && spans.length) {
        const span = spans[pick(spans.length)]!;
        run.delete(span.index, span[0].length);
        deleted.push(span[0]);
        return;
      }
      const word = `T${typed.length}T`;
      typed.push(word);
      // At a word's edge, or now and then inside a word that was there from the start.
      const edges = [0, now.length, ...[...now.matchAll(/ /g)].map((space) => space.index)];
      const inside = spans.map((span) => span.index + 1);
      const at = pick(4) === 0 && inside.length ? inside[pick(inside.length)]! : edges[pick(edges.length)]!;
      run.insert(at, at === 0 ? `${word} ` : ` ${word}`);
    };
    const some = (n: number, each: () => void) => { for (let i = pick(n); i > 0; i--) each(); };

    // People type and their letters reach the server in any order, before the edit and around it.
    some(16, () => { type(); if (pick(2)) send(people[pick(2)]!, server); if (pick(3) === 0) send(server, people[pick(2)]!); });

    const targets = [...new Set(Array.from({ length: 1 + pick(3) }, () => `b${pick(5)}`))];
    const removed: string[] = [];
    const added: string[] = [];
    const ops = targets.map((id): DocumentEditOp => {
      let markdown = markdownOf(read, id);
      const old = [...markdown.matchAll(/w\d+x\d+/g)].map((match) => match[0]);
      const word = old[pick(old.length)]!;
      const next = `A${added.length}A`;
      if (pick(4) === 0) markdown = markdown.replace(word, `${word} ${next}`);
      else {
        markdown = markdown.replace(word, next);
        removed.push(word);
      }
      added.push(next);
      return { op: 'replace', block_id: id, markdown };
    });
    const current = yDocToJson(server);
    const result = applyOpsToJson(current, withRead(read, ops));
    if (result.conflictBlockIds?.length) refused++;
    else {
      applyToFragment(server, result.json, result.changedBlockIds);
      applied++;
      if (targets.some((id) => markdownOf(current, id) !== markdownOf(read, id))) merged++;
    }

    some(4, type);
    for (let i = 0; i < 2; i++) for (const person of pick(2) ? people : [...people].reverse()) { send(person, server); send(server, person); }
    const final = jsonToText(yDocToJson(server));
    for (const person of people) assert.equal(jsonToText(yDocToJson(person)), final, `round ${round}: every side has the same text`);
    for (const word of typed) assert.ok(final.includes(word), `round ${round}: ${word} is kept in ${final}`);
    for (const word of deleted) assert.ok(!final.includes(`${word} `), `round ${round}: ${word} stays deleted`);
    if (!result.conflictBlockIds?.length) {
      for (const word of added) assert.ok(final.includes(word), `round ${round}: the agent's ${word} is in ${final}`);
      for (const word of removed) assert.ok(!new RegExp(`${word}(?!\\d)`).test(final), `round ${round}: ${word} was replaced in ${final}`);
    }
    [server, ...people].forEach((doc) => doc.destroy());
  }
  assert.ok(applied > 150 && merged > 60 && refused > 10, `each outcome was covered: ${JSON.stringify({ applied, merged, refused })}`);
});
