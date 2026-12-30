import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { taskDescriptionBlocks, taskDescriptionHtml } from '@deft/shared/rich-text';
import { setActiveSessionCacheScope } from './session-cache';
import { hasSaved, startTaskChange, taskChangeSent, tasksRead } from './task-saves';
import { PAUSED_WRITE_MESSAGE } from './paused-notice';
import {
  combineDescriptions, DescriptionRefused, dropDescriptionDraft, keepDescriptionDraft, onlyOrderDiffers, sameDescription, saveTaskDescription, settleDescriptionDraft,
} from './task-description-save';

// Somebody is signed in: without that no change of a task is sent.
setActiveSessionCacheScope('test');

const source = readFileSync(new URL('../components/task-detail.tsx', import.meta.url), 'utf8')
  + readFileSync(new URL('./use-task-description.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('task-detail.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function initializer(name: string) {
  let found: string | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) found = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `Actual TaskDetail ${name} must exist`);
  return ts.transpileModule(`globalThis.actual = ${found};`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(api: any) {
  const state = { task: { id: 'A', description: 'Initial' } as any, description: 'Edited', notice: '', updates: [] as any[], toasts: [] as string[] };
  const context: any = { api, taskId: 'A', task: state.task, descValue: 'Edited',
    leaveIfGone: { current() {} }, access: { current: { refused: false } }, reads: { current: { begun: 0, shown: 0, running: new Map() } }, taskChangeSent, hasSaved, tasksRead, startTaskChange, startRead: () => () => context.activeTaskId.current === 'A', panelOpen: { current: true }, titleRef: { current: null }, descriptionDraftKey: null, projectPrefix: 'KEY',
    DescriptionRefused, sameDescription, saveTaskDescription, settleDescriptionDraft, loadTaskRef: { current: async () => {} },
    writing: { key: 'KEY-1', saving: 0, dirty: true, revision: 1, html: 'Edited', queue: Promise.resolve() },
    sameWriter: () => true, cancelDescriptionSave: () => {}, descriptionWaits: (key: string) => key,
    receiveDescription: { current: () => assert.fail('A stale load cannot adopt description bytes') }, offerOtherDescription(value: any) { context.writing.other = value; },
    callbacks: { current: { onGone() {}, onSaved(result: any) { state.task = { ...state.task, ...result }; state.updates.push(result); } } },
    toast: (event: any) => { state.toasts.push(event.message); }, activeTaskId: { current: 'A' },
    clearTimeout, useCallback: (fn: any) => fn, normalizeTaskDetailPayload: (value: any) => value,
    setSaveNotice: (value: string) => { state.notice = value; },
    setTask: (value: any) => { state.task = typeof value === 'function' ? value(state.task) : value; },
    setDescValue: (value: string) => { state.description = value; },
    onUpdated: (value: any) => { state.updates.push(value); },
    setTogether() {}, showMarkRef: { current() {} }, setLoading() {}, setTitleValue() {}, setSubtasks() {}, setParentTask() {}, setAgentProgress() {}, setAgentOutcome() {},
  };
  context.writing.view = { ...context.callbacks.current, setSaveNotice: context.setSaveNotice, offerOtherDescription: context.offerOtherDescription };
  vm.createContext(context);
  function actual(name: string) { vm.runInContext(initializer(name), context); return context.actual; }
  return { state, context, actual };
}
const response = (description: string) => ({ ok: true, json: async () => ({ id: 'A', description }) });

test('late task loads cannot replace another task or its description', async () => {
  const held = deferred<any>(), fx = fixture({ get: () => held.promise });
  const pending = fx.actual('loadTask')();
  fx.context.activeTaskId.current = 'B'; fx.state.task = { id: 'B' };
  held.resolve(response('Old A')); await pending;
  assert.equal(fx.state.task.id, 'B'); assert.equal(fx.state.description, 'Edited');
});

test('a load started before an edit cannot overwrite the newer description', async () => {
  const held = deferred<any>(), fx = fixture({ get: () => held.promise });
  const read: unknown[] = [];
  fx.context.receiveDescription.current = (saved: any, revision: number) => { read.push([saved.description, revision]); };
  fx.context.writing.dirty = false;
  const pending = fx.actual('loadTask')();
  fx.context.writing.revision++; fx.context.writing.dirty = true;
  held.resolve(response('Old saved text')); await pending;
  assert.equal(fx.state.description, 'Edited');
  assert.deepEqual(read, [['Old saved text', 1]], 'it is handed on with the edit it began before');
});

test('switching tasks while response JSON decodes cannot apply the old task', async () => {
  const body = deferred<any>(), entered = deferred<void>();
  const fx = fixture({ get: async () => ({ ok: true, json: () => { entered.resolve(undefined); return body.promise; } }) });
  const pending = fx.actual('loadTask')(); await entered.promise;
  fx.context.activeTaskId.current = 'B'; fx.state.task = { id: 'B' };
  body.resolve({ id: 'A', description: 'Old A' }); await pending;
  assert.equal(fx.state.task.id, 'B'); assert.equal(fx.state.description, 'Edited');
});

test('a read counts as running until its body is decoded, also when that fails', async () => {
  for (const fails of [false, true]) {
    const body = deferred<any>(), entered = deferred<void>();
    const fx = fixture({ get: async () => ({ ok: true, json: () => { entered.resolve(undefined); return body.promise; } }) });
    fx.context.receiveDescription.current = () => {};
    const pending = fx.actual('loadTask')(); await entered.promise;
    const { running } = fx.context.reads.current;
    assert.equal(running.size, 1);
    body.resolve(fails ? Promise.reject(new Error('cut off')) : { id: 'A', description: 'Saved' });
    if (fails) await assert.rejects(pending, /cut off/);
    else assert.equal(await pending, true);
    assert.equal(running.size, 0);
  }
});

test('actual description saves serialize requests and only the latest revision clears dirty state', async () => {
  const first = deferred<any>(), second = deferred<any>(), calls: string[] = [];
  const fx = fixture({ patch: (_url: string, input: any) => { calls.push(input.description); return calls.length === 1 ? first.promise : second.promise; } });
  const save = fx.actual('saveDescription'), one = save('First');
  await Promise.resolve(); assert.deepEqual(calls, ['First']);
  fx.context.writing.revision++;
  const two = save('Second'); await Promise.resolve(); assert.deepEqual(calls, ['First']);
  first.resolve(response('First')); await one;
  assert.equal(fx.context.writing.dirty, true);
  await Promise.resolve(); assert.deepEqual(calls, ['First', 'Second']);
  second.resolve(response('Second')); await two;
  assert.equal(fx.context.writing.dirty, false); assert.equal(fx.state.notice, 'Description saved');
  assert.equal(fx.state.task.description, 'Second');
});

test('failed saves remain dirty and explicit flush retries the retained current text', async () => {
  let calls = 0;
  const fx = fixture({ patch: async () => ++calls === 1 ? { ok: false } : response('Edited') });
  fx.context.saveDescription = fx.actual('saveDescription');
  await assert.rejects(fx.context.saveDescription('Edited'), /Description could not be saved/);
  assert.equal(fx.context.writing.dirty, true); assert.match(fx.state.notice, /not saved/);
  await fx.actual('flushDescription')();
  assert.equal(calls, 2); assert.equal(fx.context.writing.dirty, false);
  assert.equal(fx.state.notice, 'Description saved');
});

test('a save completed after switching tasks cannot publish an update or notice into the new task', async () => {
  const held = deferred<any>(), fx = fixture({ patch: () => held.promise });
  const pending = fx.actual('saveDescription')('A text'); await Promise.resolve();
  fx.context.activeTaskId.current = 'B'; fx.context.writing.view = null; fx.context.writing.revision++;
  fx.state.task = { id: 'B' }; fx.state.notice = 'B notice';
  held.resolve(response('A text')); await pending;
  assert.equal(fx.state.task.id, 'B'); assert.equal(fx.state.notice, 'B notice');
  assert.equal(fx.state.updates.length, 0); assert.equal(fx.context.writing.dirty, true);
});

/** A server that keeps one task, with someone else's changes slipped in before each save arrives. */
function server(slippedIn: Array<Record<string, string>>) {
  const task = { id: 'A', description: '<p>Base</p>', status: 'todo', updated_at: '2026-12-01T09:00:00.000Z' };
  const bases: Array<string | undefined> = [];
  const patch = async (body: { description: string; expected_updated_at?: string }) => {
    bases.push(body.expected_updated_at);
    const change = slippedIn.shift();
    const tick = () => { task.updated_at = new Date(Date.parse(task.updated_at) + 1000).toISOString(); };
    if (change) { Object.assign(task, change); tick(); }
    if (body.expected_updated_at !== task.updated_at) return { ok: false, status: 409, json: async () => ({ code: 'TASK_STALE', current_task: { ...task } }) } as Response;
    task.description = body.description; tick();
    return { ok: true, status: 200, json: async () => ({ ...task }) } as Response;
  };
  return { task, bases, patch };
}
const base = { description: '<p>Base</p>', updated_at: '2026-12-01T09:00:00.000Z' };

test('a save names the version it is based on, and goes again when only the rest of the task changed', async () => {
  const quiet = server([{ status: 'done' }, { status: 'todo' }]);
  const saved = await saveTaskDescription(quiet.patch, base, '<p>Mine</p>');
  assert.equal(saved.kind, 'saved');
  assert.equal(quiet.task.description, '<p>Mine</p>');
  assert.equal(quiet.bases[0], base.updated_at);
  assert.equal(quiet.bases.length, 3);
});

test('a save never goes over a description somebody else wrote', async () => {
  const theirs = server([{ status: 'done' }, { description: '<p>Theirs</p>' }]);
  assert.deepEqual(await saveTaskDescription(theirs.patch, base, '<p>Mine</p>'),
    { kind: 'changed', other: { description: '<p>Theirs</p>', updated_at: '2026-12-01T09:00:02.000Z' } });
  assert.equal(theirs.task.description, '<p>Theirs</p>');
  // The same words from an earlier try whose answer was lost: that is this person's own save.
  const own = server([{ description: '<p>Mine</p>' }]);
  assert.equal((await saveTaskDescription(own.patch, base, '<p>Mine</p>')).kind, 'saved');
});

test('a task that keeps changing, or a server that refuses, ends in an error and not in a loop', async () => {
  const busy = server(Array.from({ length: 50 }, (_, i) => ({ status: i % 2 ? 'todo' : 'done' })));
  await assert.rejects(saveTaskDescription(busy.patch, base, '<p>Mine</p>'), /could not be saved/);
  assert.equal(busy.bases.length, 5);
  let asked = 0;
  await assert.rejects(saveTaskDescription(async () => { asked += 1; return { ok: false, status: 500, json: async () => ({}) } as Response; }, base, '<p>Mine</p>'), /could not be saved/);
  assert.equal(asked, 1);
});

test('Keep both preserves both texts in order, including repeated words and whole blocks', () => {
  const samples = [
    'One line', 'two\nlines', 'First line<br>second line', 'See <a href="/page">the page</a> now',
    '<b>Note:</b> check stock', '<p>A</p><p>A</p>', '<ul><li>one</li><li>two</li></ul>',
    '<table><tbody><tr><td><p>one</p></td></tr></tbody></table>', '<p><img src="/files/1" alt="diagram"></p>',
  ];
  for (const text of samples) {
    const both = combineDescriptions(text, text, '<p>theirs</p>');
    assert.equal(both, taskDescriptionHtml(text) + '<p>theirs</p>');
    assert.equal(combineDescriptions('', '<p>mine</p>', text), '<p>mine</p>' + taskDescriptionHtml(text));
  }
  assert.equal(combineDescriptions('', '<p>Intro</p><p>one</p>', '<p>Intro</p><p>two</p>'), '<p>Intro</p><p>one</p><p>two</p>');
  assert.equal(combineDescriptions('one', 'one', 'two'), '<p>one</p><p>two</p>');
  let seed = 41;
  const random = () => (seed = (seed * 16807) % 2147483647);
  const words = () => Array.from({ length: 1 + random() % 15 }, () => String.fromCharCode(97 + random() % 5));
  const wrap = (letters: string[]) => letters.map(letter => '<p>' + letter + '</p>').join('');
  for (let i = 0; i < 500; i++) {
    const pair = [words(), words()];
    const both = combineDescriptions(wrap(words()), wrap(pair[0]!), wrap(pair[1]!)).replace(/<\/?p>/g, '');
    for (const side of pair) assert.match(both, new RegExp(side.join('.*')));
  }
});

test('a permanent refusal cancels later writes already queued from the same editor', async () => {
  let count = 0;
  const fx = fixture({ patch: async () => { count++; return { status: 403, ok: false }; } });
  fx.context.keptDescriptionDraft = () => null;
  const save = fx.actual('saveDescription');
  await Promise.all([save('One'), save('Two')]);
  assert.equal(count, 1);
  assert.equal(fx.context.writing.dirty, true);
  assert.match(fx.context.writing.refusal, /no longer available/);
});

test('Keep both preserves imported markup and accessibility attributes exactly', () => {
  const imported = [
    '<p><img src="/logo.png" style="max-width:100%;height:auto" alt="Logo"></p>',
    '<img src="/image.png" srcset="/large.png 2x" sizes="50vw" referrerpolicy="no-referrer">',
    '<table><thead><tr><th scope="col">Name</th></tr></thead></table>',
    '<p style="font-size: 16px"><a href="/docs" aria-label="Read docs">Docs</a></p>',
    '<details name="faq" open><summary>More</summary><p>Answer</p></details>',
    '<blockquote cite="https://example.org"><p>Quote</p></blockquote>',
    '<p>Meet at <time datetime="09:30">nine thirty</time> <small>local</small></p>',
  ];
  assert.deepEqual(taskDescriptionBlocks(imported.join('')), imported);
  assert.equal(combineDescriptions('', '<p>Mine</p>', imported.join('')), '<p>Mine</p>' + imported.join(''));
});

test('Keep both shares paragraphs across plain and formatted descriptions', () => {
  const mine = '<p>Intro</p><p>Mine</p><p>Footer</p>';
  const merged = '<p>Intro</p><p>Mine</p><p>Theirs</p><p>Footer</p>';
  assert.equal(combineDescriptions('', mine, 'Intro\n\nTheirs\n\nFooter'), merged);
  assert.equal(combineDescriptions('', mine, '<p>Intro</p>\n<p>Theirs</p>\n<p>Footer</p>'), merged);
  assert.equal(combineDescriptions('', mine, 'Intro\n\nMine\n\nFooter'), mine);
  assert.equal(combineDescriptions('', 'First\n\nShared\n\nEnd', 'Other\n\nShared\n\nLast'),
    '<p>First</p><p>Other</p><p>Shared</p><p>End</p><p>Last</p>');
});

test('Keep both preserves each version without doubling the unchanged paragraphs in 500 concurrent edits', () => {
  let seed = 42;
  const random = () => (seed = (seed * 48271) % 2147483647);
  let lost = 0, doubled = 0;
  const base = ['<p>P1</p>', '<p>P2</p>', '<p>P3</p>', '<p></p>', '<p>P4</p>'];
  for (let i = 0; i < 500; i++) {
    const mine = [...base];
    const other = [...base, '<p>Other_' + i + '</p>'];
    const op = random() % 3;
    if (op === 0) mine.unshift('<p></p>');
    else if (op === 1) mine.splice(1, 0, '<p>Mine_' + i + '</p>');
    else mine.unshift(mine.pop()!);
    const blocks = taskDescriptionBlocks(combineDescriptions(base.join(''), mine.join(''), other.join('')));
    for (const side of [mine, other]) {
      let next = 0;
      for (const block of blocks) if (block === side[next]) next++;
      if (next !== side.length) lost++;
    }
    if (base.slice(0, 3).some(p => blocks.filter(block => block === p).length > 1)) doubled++;
  }
  assert.deepEqual({ lost, doubled }, { lost: 0, doubled: 0 });
});

test('Keep both aligns a repeated divider and bounds work on large edits', () => {
  const body = '<p>First</p><p>Second</p><p>Third</p>';
  for (const divider of ['<p></p>', '<hr>']) {
    const mine = '<p>Header</p>' + divider + body + divider + '<p>Footer</p>';
    const other = '<p>New header</p>' + body + divider + '<p>Footer</p>';
    assert.equal(combineDescriptions('', mine, other), '<p>Header</p>' + divider + other);
  }
  const many = '<p>Mine</p>'.repeat(3000), more = '<p>Theirs</p>'.repeat(3000);
  assert.equal(combineDescriptions('', body + many + body, body + more + body), body + many + more + body);
  const middle = body.repeat(500);
  const mine = '<p>Mine</p><p></p>' + middle + '<p></p><p>Last</p>';
  const other = '<p>Theirs</p>' + middle + '<p></p><p>End</p>';
  assert.equal(combineDescriptions('', mine, other),
    '<p>Mine</p><p></p><p>Theirs</p>' + middle + '<p></p><p>Last</p><p>End</p>');
});

test('two versions that differ only in the order of their blocks are told from all others', () => {
  const html = (rows: Array<string | number>) => rows.map((row) => `<p>${row}</p>`).join('');
  for (const [n, pad] of [[3, 0], [4, 0], [1200, 0], [3, 600]] as const) {
    const rows = Array.from({ length: n }, (_, i) => i + 1);
    const wrap = (list: number[]) => '<p>start</p>'.repeat(pad) + html(list) + '<p>end</p>'.repeat(pad);
    assert.equal(onlyOrderDiffers(wrap([...rows.slice(1), rows[0]!]), wrap([rows.at(-1)!, ...rows.slice(0, -1)])), true, `n=${n} pad=${pad}`);
  }
  assert.equal(onlyOrderDiffers(html([1, 2, 1, 3]), html([3, 1, 1, 2])), true, 'a block that stands there twice');
  assert.equal(onlyOrderDiffers('One\n\nTwo', html(['Two', 'One'])), true, 'plain text and formatted text');
  for (const [mine, other] of [
    [[1, 2, 3], [1, 2, 3]], [['A', 'B', 'B'], ['B', 'A', 'A']], [[2, 3, 1], [1, '2 changed', 3]], [[2, 3], [3, 1, 2]], [[1, 2, 3, 4], [3, 1, 2]], [[], [1]], [[], []],
  ]) assert.equal(onlyOrderDiffers(html(mine!), html(other!)), false, JSON.stringify([mine, other]));
});

for (const choice of ['other', 'both', 'mine'] as const) {
  test(`a save that waited behind another change is not sent after a version was chosen (${choice})`, async () => {
    const sent: any[] = [];
    const first = deferred<any>();
    const fx = fixture({ patch: async (_path: string, body: any) => {
      sent.push(body);
      return sent.length === 1 ? first.promise : { ok: true, status: 200, json: async () => ({ id: 'A', description: body.description, updated_at: '2026-12-30T10:00:09.000Z' }) };
    } });
    Object.assign(fx.context, {
      combineDescriptions, dropDescriptionDraft, keepDescriptionDraft, taskDescriptionHtml, taskDescriptionPreview: () => null, descriptionDraftKey: null,
      showDescription: (html: string) => { fx.state.description = html; }, descValue: '<p>Later words</p>',
    });
    Object.assign(fx.context.writing, { base: { description: '<p>Initial</p>', updated_at: '2026-12-30T10:00:00.000Z' }, choices: 0, preview: null, other: null });
    const save = fx.actual('saveDescription');
    fx.context.saveDescription = save;
    const before = save('<p>First words</p>');
    const priority = startTaskChange('A', ['priority'], { change: { priority: 'p1' }, shown: { priority: 'p2' } });
    const slow = deferred<any>();
    void priority.send(() => slow.promise);
    const waits = save('<p>Later words</p>');
    first.resolve({ ok: false, status: 409, json: async () => ({ code: 'TASK_STALE', current_task: { description: '<p>Theirs</p>', updated_at: '2026-12-30T10:00:05.000Z' } }) });
    await before;
    assert.equal(fx.context.writing.other.description, '<p>Theirs</p>');
    fx.actual('chooseDescription')(choice);
    assert.equal(fx.state.notice, choice === 'other' ? '' : 'Saving description…', 'while it waits behind the other change');
    slow.resolve({});
    priority.saved({ fields: { priority: 'p1' } });
    await waits;
    await fx.context.writing.queue;
    assert.deepEqual(sent.slice(1).map((body) => body.description), choice === 'other' ? [] : [choice === 'mine' ? '<p>Later words</p>' : '<p>Later words</p><p>Theirs</p>']);
    assert.equal(fx.context.writing.dirty, false);
    assert.equal(fx.context.writing.html, { other: '<p>Theirs</p>', mine: '<p>Later words</p>', both: '<p>Later words</p><p>Theirs</p>' }[choice], 'what the task shows when it is opened again');
  });
}

test('a description save that settles without a mounted panel clears only its own revision', async () => {
  for (const editedAgain of [false, true]) {
    const held = deferred<any>(), fx = fixture({ patch: () => held.promise });
    const pending = fx.actual('saveDescription')('Edited');
    await Promise.resolve();
    fx.context.writing.view = null;
    if (editedAgain) fx.context.writing.revision++;
    fx.state.notice = 'Another task';
    held.resolve(response('Edited'));
    await pending;
    assert.equal(fx.context.writing.dirty, editedAgain);
    assert.equal(fx.state.notice, 'Another task');
    assert.equal(fx.state.updates.length, 0);
  }
});

test('a 503 PAUSED description save shows the paused reason and keeps the draft dirty', async () => {
  const paused = new Response(JSON.stringify({ code: 'PAUSED', error: PAUSED_WRITE_MESSAGE }), { status: 503 });
  const fx = fixture({ patch: async () => paused.clone() });
  const save = fx.actual('saveDescription');
  await assert.rejects(save('Edited'), (err: { message?: string; code?: string }) =>
    err.code === 'PAUSED' && err.message === PAUSED_WRITE_MESSAGE);
  assert.equal(fx.context.writing.dirty, true);
  assert.equal(fx.state.notice, PAUSED_WRITE_MESSAGE);
});
