import assert from 'node:assert/strict';
import test from 'node:test';
import { api as signedIn } from './api';
import { createDocumentAndOpen, createNoteInChat, NOTE_CARD_NOTICE, NOTE_CARD_TEXT, NOTE_NOT_POSTED, runThreadSlashCommand } from './quick-actions';

// `/note` stays linked to where it was typed (CONN-A4): it makes the document
// in My drive, then posts its card back into the thread or the chat. It never
// navigates; the card opens the document. The message text never carries the
// title, so a member who can't open the document sees only the locked card
// (the 13 Nov audience rule).

const reply = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Call = { path: string; body?: unknown; headers?: unknown };
function fakeApi(answers: Record<string, () => Promise<Response> | Response>) {
  const calls: Call[] = [];
  return {
    calls,
    post: async (path: string, body?: unknown, options?: { headers?: unknown }) => {
      calls.push(options?.headers === undefined ? { path, body } : { path, body, headers: options.headers });
      const answer = answers[path];
      if (!answer) throw new Error(`unexpected POST ${path}`);
      return answer();
    },
  };
}
const router = () => { const pushed: string[] = []; return { pushed, push: (to: string) => { pushed.push(to); }, replace: (to: string) => { pushed.push(to); } }; };

/** The message the fake API answers a card's post with. */
const card = (messageId: string, documentId: string) => ({
  id: messageId, content: NOTE_CARD_TEXT, created_at: '2026-12-03T10:00:00.000Z', metadata: { documents: [{ id: documentId }], notice: 'note_card' },
});
const created = (documentId: string, messageId: string, spaceId = 's1') => ({
  '/api/drives/mine': () => reply(200, { drive: { id: 'my-drive' } }),
  '/api/documents': () => reply(201, { document: { id: documentId, title: 'ignored' } }),
  [`/api/messages/${encodeURIComponent(spaceId)}`]: () => reply(201, card(messageId, documentId)),
});

test('the card text, its notice and the not-posted message are fixed', () => {
  assert.equal(NOTE_CARD_TEXT, 'Started a document');
  assert.equal(NOTE_CARD_NOTICE, 'note_card');
  assert.equal(NOTE_NOT_POSTED, "The document is in My drive, but it couldn't be posted here.");
});

test('/note in a thread creates the document in My drive and posts a reply: parent_id, document_ids [id], text "Started a document"', async () => {
  const api = fakeApi(created('doc-7', 'msg-7'));
  const posted: unknown[] = [];
  await runThreadSlashCommand('note', 'Retro', { api: api as never, spaceId: 's1', parentId: 'parent-1', onPosted: (p) => { posted.push(p); } });
  assert.deepEqual(api.calls, [
    { path: '/api/drives/mine', body: undefined },
    { path: '/api/documents', body: { drive_id: 'my-drive', title: 'Retro' } },
    {
      path: '/api/messages/s1',
      // The notice tells the API no agent wakes for this post.
      body: { content: 'Started a document', document_ids: ['doc-7'], notice: 'note_card', parent_id: 'parent-1' },
      headers: { 'Idempotency-Key': 'note-card:doc-7' },
    },
  ]);
  // onPosted gets the posted reply, its id and the document id, so the thread shows the card and the posting prompt
  // under it without waiting for the socket.
  assert.deepEqual(posted, [{ messageId: 'msg-7', documentId: 'doc-7', message: card('msg-7', 'doc-7') }]);
});

test('the title is the document\'s and never in the message text', async () => {
  const api = fakeApi(created('doc-8', 'msg-8'));
  const title = 'Acquisition plan A4-CANARY-TITLE';
  const outcome = await createNoteInChat({ api: api as never }, { spaceId: 's1', parentId: 'parent-1' }, `  ${title}  `);
  assert.deepEqual(outcome, { ok: true, documentId: 'doc-8', messageId: 'msg-8', message: card('msg-8', 'doc-8') });
  assert.deepEqual(api.calls[1], { path: '/api/documents', body: { drive_id: 'my-drive', title } });
  const post = api.calls[2]!;
  assert.equal((post.body as { content: string }).content, NOTE_CARD_TEXT);
  assert.doesNotMatch(JSON.stringify(post), /A4-CANARY-TITLE|Acquisition/, 'no field of the post carries the title');

  // With no title the document is untitled, and the post is the same.
  const untitled = fakeApi(created('doc-9', 'msg-9'));
  await createNoteInChat({ api: untitled as never }, { spaceId: 's1' });
  assert.deepEqual(untitled.calls[1], { path: '/api/documents', body: { drive_id: 'my-drive' } });
  assert.deepEqual(untitled.calls[2]!.body, { content: NOTE_CARD_TEXT, document_ids: ['doc-9'], notice: 'note_card' });
});

test('/note in the chat posts the card with no parent_id; nothing navigates', async () => {
  const api = fakeApi(created('doc-1', 'msg-1', 'space 2'));
  const r = router();
  // A router handed in by mistake is never used: the card opens the document, /note doesn't.
  const outcome = await createNoteInChat({ api: api as never, router: r } as never, { spaceId: 'space 2' }, 'Plan');
  // The outcome carries the posted message, so the chat shows its card at once, socket or not.
  assert.deepEqual(outcome, { ok: true, documentId: 'doc-1', messageId: 'msg-1', message: card('msg-1', 'doc-1') });
  const post = api.calls[2]!;
  assert.equal(post.path, '/api/messages/space%202');
  assert.deepEqual(post.body, { content: NOTE_CARD_TEXT, document_ids: ['doc-1'], notice: 'note_card' });
  assert.equal(Object.hasOwn(post.body as object, 'parent_id'), false);
  assert.deepEqual(r.pushed, []);
});

test('the post carries Idempotency-Key note-card:<documentId>; a second /note while one is in flight makes one document and one card', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let documents = 0;
  const api = fakeApi({
    '/api/drives/mine': async () => { await gate; return reply(200, { drive: { id: 'my-drive' } }); },
    '/api/documents': () => { documents += 1; return reply(201, { document: { id: `doc-${documents}` } }); },
    '/api/messages/s1': () => reply(201, { id: `msg-${documents}` }),
  });
  const posted: unknown[] = [];
  const deps = { api: api as never, spaceId: 's1', parentId: 'parent-1', onPosted: (p: unknown) => { posted.push(p); } };
  const first = createNoteInChat({ api: api as never }, { spaceId: 's1', parentId: 'parent-1' }, 'One');
  const second = createNoteInChat({ api: api as never }, { spaceId: 's1', parentId: 'parent-1' }, 'Two');
  assert.equal(first, second, 'the second call gets the same promise');
  const third = runThreadSlashCommand('note', 'Three', deps);
  release();
  await third;
  assert.deepEqual(await Promise.all([first, second]), [
    { ok: true, documentId: 'doc-1', messageId: 'msg-1', message: { id: 'msg-1' } },
    { ok: true, documentId: 'doc-1', messageId: 'msg-1', message: { id: 'msg-1' } },
  ]);
  assert.equal(api.calls.filter((call) => call.path === '/api/documents').length, 1, 'one document');
  const posts = api.calls.filter((call) => call.path === '/api/messages/s1');
  assert.equal(posts.length, 1, 'one card');
  assert.deepEqual(posts[0]!.headers, { 'Idempotency-Key': 'note-card:doc-1' });
  assert.deepEqual(posted, [{ messageId: 'msg-1', documentId: 'doc-1', message: { id: 'msg-1' } }]);

  // Once it settles, the next /note makes a new document with its own key.
  assert.deepEqual(await createNoteInChat({ api: api as never }, { spaceId: 's1', parentId: 'parent-1' }),
    { ok: true, documentId: 'doc-2', messageId: 'msg-2', message: { id: 'msg-2' } });
  assert.deepEqual(api.calls.at(-1)!.headers, { 'Idempotency-Key': 'note-card:doc-2' });
});

test('/note in two different places at once makes one document for each', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let documents = 0;
  let messages = 0;
  const api = fakeApi({
    '/api/drives/mine': async () => { await gate; return reply(200, { drive: { id: 'my-drive' } }); },
    '/api/documents': () => { documents += 1; return reply(201, { document: { id: `doc-${documents}` } }); },
    '/api/messages/s1': () => { messages += 1; return reply(201, { id: `msg-${messages}` }); },
  });
  const threadA = createNoteInChat({ api: api as never }, { spaceId: 's1', parentId: 'thread-a' });
  const threadB = createNoteInChat({ api: api as never }, { spaceId: 's1', parentId: 'thread-b' });
  const chat = createNoteInChat({ api: api as never }, { spaceId: 's1' });
  assert.notEqual(threadA, threadB);
  assert.notEqual(threadA, chat);
  release();
  const outcomes = await Promise.all([threadA, threadB, chat]);
  assert.ok(outcomes.every((outcome) => outcome.ok));
  assert.equal(new Set(outcomes.map((outcome) => outcome.ok && outcome.documentId)).size, 3);
  const parents = api.calls.filter((call) => call.path === '/api/messages/s1').map((call) => (call.body as { parent_id?: string }).parent_id ?? null);
  assert.deepEqual(parents.sort(), [null, 'thread-a', 'thread-b'].sort());
});

test('a failed post leaves the document in My drive and says NOTE_NOT_POSTED; a refused create posts nothing', async () => {
  const failures: Array<() => Response | Promise<Response>> = [
    () => reply(500, { error: 'boom', code: 'INTERNAL_ERROR' }),
    () => reply(409, { error: 'This space is archived', code: 'SPACE_ARCHIVED' }),
    () => { throw new TypeError('offline'); },
    () => reply(201, { content: NOTE_CARD_TEXT }), // an answer without the message's id
  ];
  for (const fail of failures) {
    const api = fakeApi({ ...created('doc-3', 'unused'), '/api/messages/s1': fail });
    const outcome = await createNoteInChat({ api: api as never }, { spaceId: 's1', parentId: 'parent-1' }, 'Kept');
    assert.deepEqual(outcome, { ok: false, message: NOTE_NOT_POSTED, documentId: 'doc-3' });
    assert.deepEqual(api.calls.map((call) => call.path), ['/api/drives/mine', '/api/documents', '/api/messages/s1'], 'the document was made');

    // In a thread the failure is thrown as its message, and the prompt isn't offered.
    const again = fakeApi({ ...created('doc-4', 'unused'), '/api/messages/s1': fail });
    const posted: unknown[] = [];
    await assert.rejects(
      runThreadSlashCommand('note', 'Kept', { api: again as never, spaceId: 's1', parentId: 'parent-1', onPosted: (p) => { posted.push(p); } }),
      { message: NOTE_NOT_POSTED },
    );
    assert.deepEqual(posted, []);
  }

  // A refused create posts nothing and says why.
  const refusals: Array<[Record<string, () => Response | Promise<Response>>, string]> = [
    [{ '/api/drives/mine': () => reply(503, { error: 'paused', code: 'PAUSED' }) }, 'The workspace is paused right now. Try again when it resumes.'],
    [{ '/api/drives/mine': () => reply(200, { drive: { id: 'my-drive' } }), '/api/documents': () => reply(403, { error: 'no', code: 'FORBIDDEN' }) },
      "You can't create documents in your drive."],
    [{ '/api/drives/mine': () => reply(200, { drive: { id: 'my-drive' } }), '/api/documents': () => reply(400, { error: 'Title too long', code: 'VALIDATION_ERROR' }) },
      'Title too long'],
  ];
  for (const [answers, message] of refusals) {
    const api = fakeApi(answers);
    assert.deepEqual(await createNoteInChat({ api: api as never }, { spaceId: 's1' }), { ok: false, message });
    assert.equal(api.calls.some((call) => call.path.startsWith('/api/messages/')), false, 'nothing was posted');
    const posted: unknown[] = [];
    await assert.rejects(runThreadSlashCommand('note', '', { api: fakeApi(answers) as never, spaceId: 's1', parentId: 'parent-1', onPosted: (p) => { posted.push(p); } }),
      { message });
    assert.deepEqual(posted, []);
  }

  // A failure clears the in-flight guard, so the next /note runs.
  const api = fakeApi(created('doc-5', 'msg-5'));
  assert.deepEqual(await createNoteInChat({ api: api as never }, { spaceId: 's1' }), { ok: true, documentId: 'doc-5', messageId: 'msg-5', message: card('msg-5', 'doc-5') });
});

test('a thread composer leaves every other command alone: no request, no prompt', async () => {
  const api = fakeApi(created('doc-6', 'msg-6'));
  const posted: unknown[] = [];
  for (const command of ['task', 'remind', 'status', 'mute', 'dnd', 'search']) {
    await runThreadSlashCommand(command, 'x', { api: api as never, spaceId: 's1', parentId: 'parent-1', onPosted: (p) => { posted.push(p); } });
  }
  assert.deepEqual(api.calls, []);
  assert.deepEqual(posted, []);
});

test('nothing more is sent, and no page opens, once somebody else is signed in; a renewed sign-in goes on', async (t) => {
  const stored = new Map<string, string>();
  const had = ['window', 'localStorage'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { pathname: '/chat', href: '/chat' } } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key),
  } });
  t.after(() => {
    signedIn.useStoredTokens(null, null);
    for (const [name, own] of had) if (own) Object.defineProperty(globalThis, name, own); else Reflect.deleteProperty(globalThis, name);
  });
  const signIn = (id: string, turn = 0) => {
    const token = `head.${btoa(JSON.stringify({ id, org_id: 'northwind', sid: `sid-${id}`, turn }))}.sign`;
    signedIn.setTokens(token, token);
  };
  const steps = ['/api/drives/mine', '/api/documents', '/api/messages/s1'];
  /** Who is signed in once the answer to this step is there. */
  const during = (step: number, next: () => void) => {
    signIn('ana');
    const answers = created('doc-3', 'msg-3') as Record<string, () => Response>;
    const answer = answers[steps[step]!]!;
    return fakeApi({ ...answers, [steps[step]!]: () => { next(); return answer(); } });
  };
  for (const [who, next, goesOn] of [['somebody else', () => signIn('bo'), false], ['the same person', () => signIn('ana', 1), true]] as const) {
    for (const step of [0, 1]) {
      const note = during(step, next);
      const outcome = await createNoteInChat({ api: note as never }, { spaceId: 's1' });
      assert.equal(outcome.ok, goesOn, `${who}, note, step ${step}`);
      assert.deepEqual(note.calls.map((call) => call.path), goesOn ? steps : steps.slice(0, step + 1), `${who}, note, step ${step}`);
      const page = during(step, next);
      const r = router();
      await createDocumentAndOpen(page as never, r as never);
      assert.deepEqual(page.calls.map((call) => call.path), goesOn ? steps.slice(0, 2) : steps.slice(0, step + 1), `${who}, document, step ${step}`);
      assert.deepEqual(r.pushed, goesOn ? ['/d/doc-3'] : [], `${who}, document, step ${step}`);
    }
  }

  // Whoever signs in while a request is still on its way gets their own document, not the end of that one.
  signIn('ana');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slow = fakeApi({ ...created('doc-4', 'msg-4'), '/api/drives/mine': async () => { await gate; return reply(200, { drive: { id: 'my-drive' } }); } });
  const [left, next] = [router(), router()];
  const hers = [createDocumentAndOpen(slow as never, left as never), createNoteInChat({ api: slow as never }, { spaceId: 's1' })];
  signIn('bo');
  const quick = fakeApi(created('doc-5', 'msg-5'));
  const his = [await createDocumentAndOpen(quick as never, next as never), await createNoteInChat({ api: quick as never }, { spaceId: 's1' })];
  release();
  assert.deepEqual([...his, ...await Promise.all(hers)].map((outcome) => outcome.ok), [true, true, false, false]);
  assert.deepEqual([left.pushed, next.pushed], [[], ['/d/doc-5']]);
});
