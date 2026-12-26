import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as Y from 'yjs';
import { Editor } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { ensureBlockIds, jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { collaboratorName, namesWithDefty } from '@/lib/collab-people';
import { createDocumentExtensions } from './document-extensions';
import {
  activeHighlights, agentHighlightsKey, highlightLabel, highlightPlan, nextHighlightExpiry, AGENT_HIGHLIGHT_KEY, AGENT_HIGHLIGHT_MAP,
} from './agent-highlights';

// Agent-edit highlights (spec 5.7; M4 stores them, M9 draws them). An agent's
// direct edit puts { blockIds, agentUserId, askerUserId, until } in the live
// document's Y map `deft_meta`, key `agent_highlights`: people by id only.
// Each viewer names them through their own members list (the people rule),
// "A collaborator" for anyone hidden from them, as F12's presence does. The
// highlight goes when `until` has passed. Drawing it is decoration only: the
// editor never writes the blocks it receives, or the highlight list.

const NOW = Date.parse('2026-11-30T10:00:00.000Z');
const LATER = '2026-11-30T10:30:00.000Z';
const PAST = '2026-11-30T09:59:00.000Z';
const names = new Map([['u-defty', 'Defty'], ['u-sam', 'Sam']]);
const nameFor = (id: unknown) => collaboratorName(names, id);

const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const CONTENT = ensureBlockIds({ type: 'doc', content: [
  paragraph('blk-a', 'When a card payment fails, the sheet stays open.'),
  paragraph('blk-b', 'Retries stop after three attempts.'),
  { type: 'bulletList', attrs: { id: 'blk-c' }, content: [{ type: 'listItem', content: [paragraph('blk-c1', 'Every failed attempt is logged')] }] },
  paragraph('blk-d', 'Open work'),
] });

test('carry-forward 1: highlight names come from the ids, per viewer, never from the stored entry', () => {
  const entry = { blockIds: ['blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: LATER };
  assert.equal(highlightLabel(entry, nameFor), 'Defty · for Sam', 'the mockup\'s "Defty · for Sam"');
  // A viewer whose members list hides the asker (a guest who shares no chat with them).
  const guestNames = new Map([['u-defty', 'Defty']]);
  assert.equal(highlightLabel(entry, (id) => collaboratorName(guestNames, id)), 'Defty · for A collaborator');
  assert.equal(highlightLabel(entry, (id) => collaboratorName(new Map(), id)), 'A collaborator · for A collaborator');
  // Fix round 1 (I2): a guest whose members list hides Defty still reads "Defty" (its id from GET /api/auth/me).
  const hiddenDefty = namesWithDefty(new Map([['u-ana', 'Ana']]), 'u-defty');
  assert.equal(highlightLabel(entry, (id) => collaboratorName(hiddenDefty, id)), 'Defty · for A collaborator');
  // Fix round 2 (I2): a conflicting members-list name for Defty's id ("Deft") never wins; the asker keeps theirs.
  const conflicting = namesWithDefty(new Map([['u-defty', 'Deft'], ['u-sam', 'Sam']]), 'u-defty');
  assert.equal(highlightLabel(entry, (id) => collaboratorName(conflicting, id)), 'Defty · for Sam');
  // A name smuggled into the stored entry is never shown.
  const forged = { ...entry, agentName: 'Mallory', askerName: 'Eve' } as never;
  assert.equal(highlightLabel(forged, (id) => collaboratorName(guestNames, id)), 'Defty · for A collaborator');
});

test('an edit through a person\'s own app names the app, not the person twice', () => {
  const own = { blockIds: ['blk-b'], agentUserId: 'u-sam', askerUserId: 'u-sam', until: LATER, appName: 'Claude' };
  assert.equal(highlightLabel(own, nameFor), 'Claude (AI app) · for Sam');
  assert.equal(highlightLabel({ ...own, appName: undefined }, nameFor, 2), 'AI app · for Sam · 2 edits');
  // An agent's own entry never takes a name from the stored one.
  assert.equal(highlightLabel({ ...own, agentUserId: 'u-defty' }, nameFor), 'Defty · for Sam');
});

test('a highlight fades once its time has passed; malformed entries are ignored', () => {
  const stored = [
    { blockIds: ['blk-a'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: PAST },
    { blockIds: ['blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: LATER },
    { blockIds: 'blk-c', agentUserId: 'u-defty', askerUserId: 'u-sam', until: LATER },
    { blockIds: ['blk-d'], agentUserId: 'u-defty', until: LATER },
    null,
  ];
  assert.deepEqual(activeHighlights(stored, NOW).map((h) => h.blockIds), [['blk-b']]);
  assert.deepEqual(activeHighlights(stored, Date.parse(LATER) + 1), [], 'gone after its time');
  assert.deepEqual(activeHighlights('nonsense', NOW), []);
  assert.equal(nextHighlightExpiry(activeHighlights(stored, NOW)), Date.parse(LATER));
  assert.equal(nextHighlightExpiry([]), null);
});

/** The live editor's state over `json`, with every plugin the live editor has (no view: decorations and transactions only). */
function liveState(ydoc: Y.Doc, json: unknown, now: () => number) {
  const provider = { awareness: { clientID: 1, doc: ydoc, getStates: () => new Map(), getLocalState: () => ({}), setLocalState() {}, setLocalStateField() {}, on() {}, off() {} } };
  const editor = new Editor({
    element: null,
    content: json as never,
    extensions: createDocumentExtensions({ ydoc, provider: provider as never, user: { id: 'u-viewer', color: '#2563eb' }, nameFor, upload: null, now }),
  });
  const state = EditorState.create({ schema: editor.schema, doc: editor.schema.nodeFromJSON(json as never), plugins: editor.extensionManager.plugins });
  return { editor, state };
}

test('carry-forward 1: the live editor draws the highlight and doesn\'t rewrite the blocks it receives', () => {
  // The document as the server stores it, with the highlight M4 wrote.
  const ydoc = jsonToYDoc(CONTENT);
  ydoc.getMap(AGENT_HIGHLIGHT_MAP).set(AGENT_HIGHLIGHT_KEY, [
    { blockIds: ['blk-b', 'blk-c'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: LATER },
    { blockIds: ['blk-a'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: PAST },
  ]);
  const received = yDocToJson(ydoc);
  const before = Y.encodeStateAsUpdate(ydoc);
  let clock = NOW;
  const { editor, state: initial } = liveState(ydoc, received, () => clock);
  try {
    // The highlight: its blocks, and one label before the first of them.
    const plan = highlightPlan(initial.doc, activeHighlights(ydoc.getMap(AGENT_HIGHLIGHT_MAP).get(AGENT_HIGHLIGHT_KEY), clock), nameFor);
    assert.deepEqual(plan.blocks.map((b) => b.blockId), ['blk-b', 'blk-c']);
    assert.deepEqual(plan.labels.map((l) => l.text), ['Defty · for Sam']);
    assert.ok(agentHighlightsKey.getState(initial)!.find().length > 0, 'the plugin draws it');

    // A refresh (names loaded, the map changed), a remote update applied as the Yjs binding applies it, and the clock passing the highlight's time.
    let state = initial.apply(initial.tr.setMeta(agentHighlightsKey, 'refresh'));
    const remote = state.tr.replaceWith(0, state.doc.content.size, editor.schema.nodeFromJSON(received as never).content);
    remote.setMeta(ySyncPluginKey, { isChangeOrigin: true });
    state = state.apply(remote);
    clock = Date.parse(LATER) + 1;
    state = state.apply(state.tr.setMeta(agentHighlightsKey, 'refresh'));
    assert.equal(agentHighlightsKey.getState(state)!.find().length, 0, 'the highlight has faded');

    // The blocks are exactly what was received: same ids, same content, in the same order.
    assert.deepEqual(JSON.parse(JSON.stringify(state.doc.toJSON())), received);
    // The highlight list and the document's Yjs state are untouched: drawing reads, never writes.
    assert.deepEqual(Y.encodeStateAsUpdate(ydoc), before);
    assert.deepEqual(yDocToJson(ydoc), received);
  } finally {
    editor.destroy();
  }
});

// DOCS-UI U5 (design 3.7): a stronger tint and bar from the --agent-edit-* tokens, a 12 px label with a pen icon, and
// `onChange` (createDocumentExtensions' onAgentEdit) when an agent's edit changes the highlight list, so the page reads
// its "Edited" line again.

/** A DOM for drawing widgets: happy-dom, which @deft/doc-schema already depends on (no new package here). */
function withDom<T>(run: () => T): T {
  const docSchema = createRequire(fileURLToPath(new URL('../../../../../packages/doc-schema/package.json', import.meta.url)));
  const { Window } = docSchema('happy-dom') as { Window: new () => { document: Document; close(): void } };
  const window = new Window();
  const previous = (globalThis as { document?: Document }).document;
  (globalThis as { document?: Document }).document = window.document;
  try {
    return run();
  } finally {
    (globalThis as { document?: Document }).document = previous;
    window.close();
  }
}

type Drawn = { type: { attrs?: Record<string, string>; toDOM?: (...args: unknown[]) => HTMLElement } };

test('U5: the highlight uses the agent-edit tokens; its label is 12 px with a pen icon', () => {
  const ydoc = jsonToYDoc(CONTENT);
  ydoc.getMap(AGENT_HIGHLIGHT_MAP).set(AGENT_HIGHLIGHT_KEY, [{ blockIds: ['blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: LATER }]);
  const { editor, state } = liveState(ydoc, yDocToJson(ydoc), () => NOW);
  try {
    const drawn = agentHighlightsKey.getState(state)!.find().map((d) => d as unknown as Drawn);
    const block = drawn.find((d) => d.type.attrs?.['data-agent-highlight']);
    // Fix round 1: a class (globals.css draws the --agent-edit-bg tint), with no inline style, so a suggestion
    // under review on the same block draws over it.
    assert.equal(block!.type.attrs!.class, 'deft-agent-edit');
    assert.equal(block!.type.attrs!.style, undefined);
    const css = readFileSync(fileURLToPath(new URL('../../app/globals.css', import.meta.url)), 'utf8');
    const rule = (selector: string) => css.indexOf(`${selector} {`) >= 0 ? css.indexOf(`${selector} {`) : css.indexOf(`${selector},`);
    // 170: the tint alone, with no bar on the block's edge.
    const highlight = /\.deft-agent-edit \{([^}]*)\}/.exec(css)?.[1] ?? '';
    assert.match(highlight, /background-color: var\(--agent-edit-bg\);/);
    assert.doesNotMatch(highlight, /box-shadow|border-left/);
    for (const selector of ['.deft-sg-old', '.deft-sg-removed', '.deft-sg-conflict']) {
      assert.ok(rule(selector) > rule('.deft-agent-edit') && rule('.deft-agent-edit') >= 0, `${selector} comes after .deft-agent-edit, so it wins`);
    }
    const widget = drawn.find((d) => typeof d.type.toDOM === 'function');
    withDom(() => {
      const label = widget!.type.toDOM!();
      assert.equal(label.style.fontSize, '12px');
      assert.ok(label.querySelector('svg'), 'the pen icon');
      assert.equal(label.querySelector('svg')!.getAttribute('stroke'), 'currentColor');
      assert.equal(label.textContent, 'Defty · for Sam');
    });
  } finally {
    editor.destroy();
  }
});

test('U5: onChange fires once after an agent edit changes the highlight list', async () => {
  const ydoc = jsonToYDoc(CONTENT);
  let calls = 0;
  const provider = { awareness: { clientID: 1, doc: ydoc, getStates: () => new Map(), getLocalState: () => ({}), setLocalState() {}, setLocalStateField() {}, on() {}, off() {} } };
  const editor = new Editor({
    element: null,
    content: yDocToJson(ydoc) as never,
    extensions: createDocumentExtensions({
      ydoc, provider: provider as never, user: { id: 'u-viewer', color: '#2563eb' }, nameFor, upload: null, now: () => NOW,
      onAgentEdit: () => { calls += 1; },
    }),
  });
  const plugin = editor.extensionManager.plugins.find((p) => (p.spec as { key?: unknown }).key === agentHighlightsKey)!;
  let state = EditorState.create({ schema: editor.schema, doc: editor.schema.nodeFromJSON(yDocToJson(ydoc) as never), plugins: [plugin] });
  const view = { get state() { return state; }, dispatch: (tr: never) => { state = state.apply(tr); }, isDestroyed: false };
  const hook = plugin.spec.view!(view as never);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  try {
    await settle();
    assert.equal(calls, 0, 'nothing yet');
    ydoc.getMap(AGENT_HIGHLIGHT_MAP).set(AGENT_HIGHLIGHT_KEY, [{ blockIds: ['blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: LATER }]);
    await settle();
    assert.equal(calls, 1);
    assert.ok(agentHighlightsKey.getState(state)!.find().length > 0, 'and it is drawn');
    ydoc.getMap(AGENT_HIGHLIGHT_MAP).set('other', 1);
    await settle();
    assert.equal(calls, 1, 'another key in deft_meta is not an agent edit');
  } finally {
    hook.destroy?.();
    editor.destroy();
  }
});

// DOCS-UI polish2 D2: an agent that edits the same block again doesn't stack a second label on it. Each block shows
// one label, for its latest edit, with the repeats folded into a count ("Scribe · for Olive Owner · 3 edits"); the
// per-edit detail stays in History. Names still come only from the viewer's own list (C4).
test('polish2 D2: one label per block, for the latest edit, with repeats folded into a count', () => {
  const ydoc = jsonToYDoc(CONTENT);
  const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
  const stored = [
    { blockIds: ['blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: PAST },
    { blockIds: ['blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(10) },
    { blockIds: ['blk-d'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(15) },
    { blockIds: ['blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(20) },
    { blockIds: ['blk-b', 'blk-c'], agentUserId: 'u-scribe', askerUserId: 'u-olive', until: at(25) },
  ];
  ydoc.getMap(AGENT_HIGHLIGHT_MAP).set(AGENT_HIGHLIGHT_KEY, stored);
  const { editor, state } = liveState(ydoc, yDocToJson(ydoc), () => NOW);
  try {
    const people = new Map([['u-defty', 'Defty'], ['u-sam', 'Sam'], ['u-scribe', 'Scribe'], ['u-olive', 'Olive Owner']]);
    const plan = highlightPlan(state.doc, activeHighlights(stored, NOW), (id) => collaboratorName(people, id));
    // Fix round 1 (review I1): each affected block counts on its own. blk-b: three edits still in time (the expired one
    // isn't counted), the latest Scribe's for Olive Owner; blk-c: only Scribe's (the second block of that edit); blk-d.
    assert.deepEqual(plan.labels.map((l) => l.text), ['Scribe · for Olive Owner · 3 edits', 'Scribe · for Olive Owner', 'Defty · for Sam']);
    assert.deepEqual(plan.labels.map((l) => l.blockIds), [['blk-b'], ['blk-c'], ['blk-d']]);
    assert.deepEqual(plan.blocks.map((b) => b.blockId), ['blk-b', 'blk-c', 'blk-d']);
    // A tie on time goes to the later entry.
    const tie = [
      { blockIds: ['blk-a'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(5) },
      { blockIds: ['blk-a'], agentUserId: 'u-scribe', askerUserId: 'u-sam', until: at(5) },
    ];
    assert.deepEqual(highlightPlan(state.doc, tie, (id) => collaboratorName(people, id)).labels.map((l) => l.text), ['Scribe · for Sam · 2 edits']);
    // A viewer whose list hides the asker still sees only "A collaborator", with the count.
    const guest = new Map([['u-scribe', 'Scribe']]);
    assert.deepEqual(highlightPlan(state.doc, activeHighlights(stored, NOW), (id) => collaboratorName(guest, id)).labels.map((l) => l.text),
      ['Scribe · for A collaborator · 3 edits', 'Scribe · for A collaborator', 'A collaborator · for A collaborator']);
    // The plugin draws three labels (one per block), not five.
    const widgets = agentHighlightsKey.getState(state)!.find().filter((d) => typeof (d as unknown as Drawn).type.toDOM === 'function');
    assert.equal(widgets.length, 3);
    assert.equal(highlightLabel({ agentUserId: 'u-scribe', askerUserId: 'u-olive' }, (id) => collaboratorName(people, id), 3), 'Scribe · for Olive Owner · 3 edits');
    assert.equal(highlightLabel({ agentUserId: 'u-scribe', askerUserId: 'u-olive' }, (id) => collaboratorName(people, id), 1), 'Scribe · for Olive Owner');
  } finally {
    editor.destroy();
  }
});
// Polish2 fix round 1 (review I1): the latest edit and the count are worked out per affected block, each block once per
// edit. Consecutive blocks whose latest edit and count are the same share one label, at the first of them (a lone edit
// over several blocks reads once, as the mockup's label does); `blockIds` says which blocks a label is for.
test('polish2 r1 (I1): an edit counts on every block it touches; overlapping edits attribute each block to its own latest', () => {
  const ydoc = jsonToYDoc(CONTENT);
  const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
  const { editor, state } = liveState(ydoc, yDocToJson(ydoc), () => NOW);
  try {
    const people = new Map([['u-old', 'Old agent'], ['u-new', 'New agent'], ['u-sam', 'Sam']]);
    const plan = (stored: AgentHighlightLike[]) => {
      const drawn = highlightPlan(state.doc, activeHighlights(stored, NOW), (id) => collaboratorName(people, id));
      return drawn.labels.map((l) => [l.text, l.blockIds]);
    };
    // An older edit on B, then a later one on A and B: B's latest is the later one, and B has 2 edits.
    assert.deepEqual(plan([
      { blockIds: ['blk-b'], agentUserId: 'u-old', askerUserId: 'u-sam', until: at(5) },
      { blockIds: ['blk-a', 'blk-b'], agentUserId: 'u-new', askerUserId: 'u-sam', until: at(10) },
    ]), [['New agent · for Sam', ['blk-a']], ['New agent · for Sam · 2 edits', ['blk-b']]]);
    // The same, listed the other way round (time decides, not the list).
    assert.deepEqual(plan([
      { blockIds: ['blk-a', 'blk-b'], agentUserId: 'u-new', askerUserId: 'u-sam', until: at(10) },
      { blockIds: ['blk-b'], agentUserId: 'u-old', askerUserId: 'u-sam', until: at(5) },
    ]), [['New agent · for Sam', ['blk-a']], ['New agent · for Sam · 2 edits', ['blk-b']]]);
    // A lone edit over A and B: both blocks are its, under one label.
    assert.deepEqual(plan([{ blockIds: ['blk-a', 'blk-b'], agentUserId: 'u-new', askerUserId: 'u-sam', until: at(10) }]),
      [['New agent · for Sam', ['blk-a', 'blk-b']]]);
    // A lone edit over A and C, with B untouched between: each has its own label.
    assert.deepEqual(plan([{ blockIds: ['blk-a', 'blk-c'], agentUserId: 'u-new', askerUserId: 'u-sam', until: at(10) }]),
      [['New agent · for Sam', ['blk-a']], ['New agent · for Sam', ['blk-c']]]);
    // A block listed twice in one edit counts once.
    assert.deepEqual(plan([{ blockIds: ['blk-b', 'blk-b'], agentUserId: 'u-old', askerUserId: 'u-sam', until: at(5) }]),
      [['Old agent · for Sam', ['blk-b']]]);
    // Names still come only from the viewer's list: a hidden agent is "A collaborator", the count unchanged.
    const hidden = highlightPlan(state.doc, activeHighlights([
      { blockIds: ['blk-b'], agentUserId: 'u-old', askerUserId: 'u-sam', until: at(5) },
      { blockIds: ['blk-a', 'blk-b'], agentUserId: 'u-new', askerUserId: 'u-sam', until: at(10) },
    ], NOW), (id) => collaboratorName(new Map([['u-sam', 'Sam']]), id));
    assert.deepEqual(hidden.labels.map((l) => l.text), ['A collaborator · for Sam', 'A collaborator · for Sam · 2 edits']);
  } finally {
    editor.destroy();
  }
});

type AgentHighlightLike = { blockIds: string[]; agentUserId: string; askerUserId: string; until: string };
// Polish2 fix round 2 (review I1, the coordinator's ruling): a run of adjacent blocks with the same latest edit and count
// keeps one label, and now reads as one group. Each highlighted block's decoration says where it sits in its run
// (data-agent-run: single, start, middle, end), so the tint and bar run on with no gap (globals.css); a run of two or
// more says its extent to assistive tech ("applies to 2 paragraphs below"). A neighbouring run has its own label.
test('polish2 r2 (I1): runs carry their place, one label with its extent, and a boundary between runs', () => {
  const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
  const draw = (stored: unknown[]) => {
    const ydoc = jsonToYDoc(CONTENT);
    ydoc.getMap(AGENT_HIGHLIGHT_MAP).set(AGENT_HIGHLIGHT_KEY, stored);
    const { editor, state } = liveState(ydoc, yDocToJson(ydoc), () => NOW);
    try {
      const drawn = agentHighlightsKey.getState(state)!.find() as unknown as Array<Drawn & { from: number }>;
      const runs = drawn.filter((d) => d.type.attrs?.['data-agent-highlight']).sort((a, b) => a.from - b.from)
        .map((d) => d.type.attrs!['data-agent-run']);
      const labels = withDom(() => drawn.filter((d) => typeof d.type.toDOM === 'function').sort((a, b) => a.from - b.from).map((d) => {
        const label = d.type.toDOM!();
        const extent = label.querySelector('[data-agent-run-extent]');
        return { text: label.textContent, extent: extent?.textContent ?? null };
      }));
      const plan = highlightPlan(state.doc, activeHighlights(stored, NOW), nameFor);
      return { runs, labels, extents: plan.labels.map((l) => l.extent ?? null) };
    } finally {
      editor.destroy();
    }
  };
  // A lone edit on A and B: one label, marked as a 2-block run; A starts the run and B ends it.
  const lone = draw([{ blockIds: ['blk-a', 'blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(10) }]);
  assert.deepEqual(lone.runs, ['start', 'end']);
  assert.deepEqual(lone.labels, [{ text: 'Defty · for Sam · applies to 2 paragraphs below', extent: ' · applies to 2 paragraphs below' }]);
  assert.deepEqual(lone.extents, ['applies to 2 paragraphs below']);
  // Three blocks (the list among them): start, middle, end; "blocks", since not all are paragraphs.
  const three = draw([{ blockIds: ['blk-a', 'blk-b', 'blk-c'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(10) }]);
  assert.deepEqual(three.runs, ['start', 'middle', 'end']);
  assert.deepEqual(three.extents, ['applies to 3 blocks below']);
  // Two adjacent runs with different latest edits: two labels, each run with its own start and end (the boundary).
  const two = draw([
    { blockIds: ['blk-a', 'blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(5) },
    { blockIds: ['blk-c', 'blk-d'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(10) },
  ]);
  assert.deepEqual(two.runs, ['start', 'end', 'start', 'end']);
  assert.equal(two.labels.length, 2);
  assert.deepEqual(two.extents, ['applies to 2 paragraphs below', 'applies to 2 blocks below']);
  // A block of its own: "single", and no extent.
  const single = draw([{ blockIds: ['blk-b'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: at(10) }]);
  assert.deepEqual(single.runs, ['single']);
  assert.deepEqual(single.labels, [{ text: 'Defty · for Sam', extent: null }]);
  // The stylesheet joins a run: no margin inside it (padding keeps the spacing), so the tint and bar have no gap.
  const css = readFileSync(fileURLToPath(new URL('../../app/globals.css', import.meta.url)), 'utf8');
  assert.match(css, /\.deft-agent-edit\[data-agent-run="start"\],\s*\.deft-agent-edit\[data-agent-run="middle"\] \{[^}]*margin-bottom: 0;/);
  assert.match(css, /\.deft-agent-edit\[data-agent-run="middle"\],\s*\.deft-agent-edit\[data-agent-run="end"\] \{[^}]*margin-top: 0;[^}]*padding-top: 4px;/);
});