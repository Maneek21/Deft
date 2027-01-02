/**
 * The dialogs of Chat (170): create, browse, new message, saved, scheduled, members and forward. Each is a named dialog that closes with
 * Escape, says when something could not be loaded or done, and has at most one solid button. The real components, drawn
 * in an in-memory page, with only the network and session replaced.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { before } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

let code = '';
before(async () => {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { ChatContext } from '@/lib/chat-context';
      import { CreateSpaceModal } from './src/components/create-space-modal';
      import { BrowseSpacesModal } from './src/components/browse-spaces-modal';
      import { CreateDmModal } from './src/components/create-dm-modal';
      import { SavedMessages } from './src/components/saved-messages';
      import { ScheduledPanel } from './src/components/scheduled-panel';
      import { SpaceMembersPanel } from './src/components/space-members-panel';
      import { ForwardDialog } from './src/components/forward-dialog';
      const Forward = (props) => <ForwardDialog messageId="m9" spaces={window.__spaces ?? [{ id: 'a', name: 'orchard' }, { id: 'b', name: 'garden' }]} {...props} />;
      const Members = (props) => <SpaceMembersPanel spaceId="s1" spaceName="launch" spaceType={window.__type ?? 'public'} agentToAdd={window.__agentToAdd ?? null} {...props} />;
      const all = { Forward, Members, CreateSpaceModal, BrowseSpacesModal, CreateDmModal, SavedMessages, ScheduledPanel };
      const none = () => {};
      function Page({ name }) {
        const [open, setOpen] = useState(true);
        const Shown = all[name];
        return <ChatContext.Provider value={{ refreshSpaces: none, orgMembers: window.__people ?? [], spaces: [{ id: 's1', name: 'launch', can_remove_members: window.__creator !== false }], setActiveSpaceId: (id) => { window.went = id; } }}>
          {open && <Shown onClose={() => setOpen(false)} onOpenSpace={(id) => { window.went = id; }} />}
        </ChatContext.Provider>;
      }
      window.show = (name) => createRoot(document.getElementById('root')).render(<Page name={name} />);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  code = result.outputFiles[0].text;
});

const LISTS = new Set(['/api/scheduled-messages', '/api/agent-employees', '/api/spaces/s1/members']);
type Answer = { status?: number; body: unknown } | 'network-error';
async function open(t: { after: (run: () => unknown) => void }, name: string, answers: Record<string, Answer> = {}, set: Record<string, unknown> = {}) {
  const window = new Window({ url: 'http://127.0.0.1/', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.console.timeStamp = () => {};
  window.document.body.innerHTML = '<div id="root"></div>';
  window.eval('var process = { env: {} };');
  const asked: string[] = [];
  Object.assign(window, set);
  window.__deftApiOverride = (method: string, at: string) => {
    asked.push(`${method} ${at}`);
    return answers[`${method} ${at}`] ?? (method === 'GET' && LISTS.has(at) ? { body: [] } : undefined);
  };
  window.addEventListener('error', (event: any) => { console.error(`${name}:`, event.error ?? event.message); });
  window.eval(code);
  t.after(() => window.happyDOM.close());
  window.show(name);
  const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (seen: () => unknown, what: string) => {
    for (let i = 0; i < 100; i++) { if (seen()) return; await wait(); }
    assert.fail(`${what}: ${window.document.body.textContent}`);
  };
  const dialog = () => window.document.querySelector('[role="dialog"]');
  await until(dialog, 'the dialog opens');
  return {
    window, until, dialog, wait, asked,
    named: () => window.document.getElementById(dialog().getAttribute('aria-labelledby'))?.textContent,
    buttons: () => [...dialog().querySelectorAll('button')] as any[],
    button: (label: string) => [...dialog().querySelectorAll('button')].find((b: any) => (b.getAttribute('aria-label') ?? b.textContent.trim()) === label) as any,
    text: () => dialog()?.textContent as string,
  };
}

const PEOPLE = { body: [{ id: 'u-rahul', name: 'Rahul Mehta', kind: 'human' }, { id: 'u-forge', name: 'Forge', kind: 'agent' }] };
const SPACES = { body: { spaces: [
  { id: 'a', name: 'orchard', member_count: 3, topic: 'Fruit', is_member: false }, { id: 'b', name: 'garden', member_count: 1, is_member: true },
] } };

test('New message shows an unavailable agent with whom to ask and cannot select it', async (t) => {
  const f = await open(t, 'CreateDmModal', { 'GET /api/members': { body: [
    ...PEOPLE.body, { id: 'robin', name: 'Robin', kind: 'agent', agent_can_invoke: false, agent_ask_for_access: 'Ask Dana for access' },
  ] } });
  await f.until(() => f.text().includes('Robin'), 'people loaded');
  const robin = f.buttons().find((b) => b.textContent.includes('Robin'));
  assert.equal(robin.disabled, true);
  assert.match(robin.textContent, /Ask Dana for access/);
  robin.click();
  await f.wait();
  assert.equal(f.buttons().find((b) => b.classList.contains('deft-btn-primary')).disabled, true);
  assert.equal(f.buttons().find((b) => b.textContent.includes('Forge')).disabled, false);
});

test('every dialog has a name, named buttons and at most one solid button, and closes with Escape', async (t) => {
  const answers = { 'GET /api/members': PEOPLE, 'GET /api/spaces/browse': SPACES };
  for (const [name, title] of [['CreateSpaceModal', 'Create a space'], ['BrowseSpacesModal', 'Browse spaces'], ['CreateDmModal', 'New message'],
    ['SavedMessages', 'Saved messages'], ['ScheduledPanel', 'Scheduled messages'], ['Members', 'Members'], ['Forward', 'Forward to...']] as const) {
    const f = await open(t, name, answers);
    await f.wait(300);
    assert.equal(f.named(), title);
    for (const button of f.buttons()) assert.ok((button.getAttribute('aria-label') ?? button.textContent).trim(), `${name}: a button without a name`);
    assert.ok(f.buttons().filter((button) => /deft-btn-primary/.test(button.className)).length <= 1, `${name}: one solid button`);
    f.window.document.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await f.until(() => !f.dialog(), `${name} closes`);
  }
});

test('what could not be loaded says so and can be tried again; it is never shown as nothing', async (t) => {
  for (const [name, route, nothing, then] of [
    ['SavedMessages', 'GET /api/bookmarks', /No saved messages/, []], ['ScheduledPanel', 'GET /api/scheduled-messages', /No scheduled messages/, []],
    ['CreateDmModal', 'GET /api/members', /No members/, []], ['Members', 'GET /api/spaces/s1/members', /0 members/, []],
  ] as const) {
    for (const failure of [{ status: 500, body: {} }, 'network-error'] as Answer[]) {
      const answers: Record<string, Answer> = { [route]: failure };
      const f = await open(t, name, answers);
      await f.until(() => f.dialog().querySelector('[role="alert"]'), `${name}: says it failed`);
      assert.match(f.dialog().querySelector('[role="alert"]').textContent, /could not load/i);
      assert.doesNotMatch(f.text(), nothing);
      answers[route] = { body: then };
      f.button('Retry').click();
      await f.until(() => nothing.test(f.text()), `${name}: loads on the second try`);
      assert.equal(f.dialog().querySelector('[role="alert"]'), null);
    }
  }
});

test('a scheduled message that could not be cancelled stays in the list', async (t) => {
  const answers: Record<string, Answer> = {
    'GET /api/scheduled-messages': { body: [{ id: 's1', content: '<p>Van at nine</p>', scheduled_for: '2026-12-20T09:00:00.000Z', status: 'pending' }] },
    'DELETE /api/scheduled-messages/s1': { status: 500, body: {} },
  };
  const f = await open(t, 'ScheduledPanel', answers);
  await f.until(() => /Van at nine/.test(f.text()), 'the message');
  f.button('Cancel scheduled message: Van at nine').click();
  await f.until(() => f.dialog().querySelector('[role="alert"]'), 'says it failed');
  assert.match(f.text(), /Van at nine/);
  answers['DELETE /api/scheduled-messages/s1'] = { body: {} };
  f.button('Cancel scheduled message: Van at nine').click();
  await f.until(() => !/Van at nine/.test(f.text()), 'it goes');
});

test('a saved message is opened by a button of its own, and one that could not be removed stays', async (t) => {
  const answers: Record<string, Answer> = {
    'GET /api/bookmarks': { body: [{ id: 'k1', message_id: 'm9', space_id: 's1', message_content: '<p>Gate code</p>', message_created_at: '2026-12-01T09:00:00.000Z', author_name: 'Rahul Mehta', space_name: 'launch', created_at: '2026-12-01T09:00:00.000Z' }] },
    'DELETE /api/bookmarks/m9': 'network-error',
  };
  const f = await open(t, 'SavedMessages', answers);
  await f.until(() => /Gate code/.test(f.text()), 'the message');
  assert.equal(f.dialog().querySelectorAll('button button').length, 0);
  f.button('Remove from saved').click();
  await f.until(() => f.dialog().querySelector('[role="alert"]'), 'says it failed');
  f.buttons().find((button) => /Gate code/.test(button.textContent)).click();
  await f.until(() => !f.dialog(), 'it opens the message and closes');
});

test('a space is public or private, and says which is chosen', async (t) => {
  const f = await open(t, 'CreateSpaceModal');
  assert.deepEqual(['Public', 'Private'].map((label) => f.button(label).getAttribute('aria-pressed')), ['true', 'false']);
  f.button('Private').click();
  await f.until(() => f.button('Private').getAttribute('aria-pressed') === 'true', 'private is chosen');
  assert.match(f.text(), /Public: any member of the workspace can find and join it\./);
  for (const field of f.dialog().querySelectorAll('input, textarea')) assert.ok(field.labels.length, 'a field with its label');
});

test('people and agents are picked for a message, and taken out again by name', async (t) => {
  const f = await open(t, 'CreateDmModal', { 'GET /api/members': PEOPLE });
  await f.until(() => /Rahul Mehta/.test(f.text()), 'the people');
  assert.equal(f.button('Pick someone').disabled, true);
  const rahul = () => f.buttons().find((button) => button.hasAttribute('aria-pressed') && /Rahul Mehta/.test(button.textContent));
  rahul().click();
  await f.until(() => rahul().getAttribute('aria-pressed') === 'true' && f.button('Message Rahul Mehta'), 'Rahul is picked');
  f.button('Remove Rahul Mehta').click();
  await f.until(() => rahul().getAttribute('aria-pressed') === 'false', 'and not any more');
});

test('the members panel: someone else can be removed, and an agent joins after one plain question', async (t) => {
  const f = await open(t, 'Members', {
    'GET /api/spaces/s1/members': { body: [{ id: 'u-priya', name: 'Priya Shah', email: 'priya@deft.test', kind: 'human' }, { id: 'u-rahul', name: 'Rahul Mehta', email: 'rahul@deft.test', kind: 'human' }] },
    'GET /api/members': PEOPLE,
    'GET /api/agent-employees': { body: [{ id: 'e', user_id: 'u-forge', name: 'Forge', slug: 'forge', runtime_kind: 'codex', trust_level: 'standard', unhealthy: true }] },
  });
  await f.until(() => f.button('Remove Rahul Mehta'), 'the members');
  assert.equal(f.buttons().filter((button) => button.title === 'Remove member').length, 1, 'nobody removes themselves');
  f.button('Add members').click();
  await f.until(() => f.button('Add Forge agent'), 'the agent');
  f.button('Add Forge agent').click();
  const second = () => f.window.document.querySelector('[data-testid="agent-space-add-disclosure"]');
  await f.until(second, 'what it may do');
  const question = second().closest('[role="dialog"]');
  assert.equal(f.window.document.getElementById(question.getAttribute('aria-labelledby')).textContent, 'Add Forge to #launch?');
  assert.match(second().textContent, /Forge will be able to read the messages in #launch and to write there\. It answers when someone who may use it mentions it\./);
  assert.match(second().textContent, /It is stopped now, so it will not answer yet\./);
  assert.doesNotMatch(question.textContent, /granted|fetch_unread|Certification|Trust|heartbeat|MCP|Unhealthy|Unknown|Never/i, 'nothing is said to be done before it is, and nothing from the inside');
  f.window.document.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await f.until(() => !second(), 'Escape closes that one alone');
  assert.equal(f.named(), 'Members');
});

test('170: Forward can be closed with a button, and takes the focus even when there is no chat to forward to', async (t) => {
  for (const [spaces, focus] of [[undefined, 'orchard'], [[], 'Close']] as const) {
    const f = await open(t, 'Forward', {}, spaces ? { __spaces: spaces } : {});
    const focused = () => { const at = f.window.document.activeElement; return at?.getAttribute('aria-label') ?? at?.textContent; };
    await f.until(() => focused() === focus, `the focus is on ${focus}`);
    f.button('Close').click();
    await f.until(() => !f.dialog(), 'it closes');
  }
});

test('170: Forward writes "#" or a lock for a channel, and a direct message by the other people in it', async (t) => {
  const answers: Record<string, Answer> = { 'POST /api/messages/forward': { status: 500, body: {} } };
  const f = await open(t, 'Forward', answers, {
    __people: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human' }, { id: 'u-rahul', name: 'Rahul Mehta', kind: 'human' }, { id: 'u-forge', name: 'Forge', kind: 'agent' }],
    __spaces: [
      { id: 'a', name: 'orchard', type: 'public' }, { id: 'b', name: 'pricing', type: 'private' },
      { id: 'c', name: 'Priya Shah, Rahul Mehta', type: 'dm', member_ids: ['u-priya', 'u-rahul'] },
      { id: 'd', name: 'Priya Shah, Rahul Mehta, Forge', type: 'group_dm', member_ids: ['u-priya', 'u-rahul', 'u-forge'] },
      // Someone this screen does not know: the stored name, whole, and a group message still reads as one.
      { id: 'e', name: 'Priya Shah, Mei Tan', type: 'dm', member_ids: ['u-priya', 'u-mei'] },
      // One other person is left in it: the same name and picture as the direct message above, so the word says which.
      { id: 'g', name: 'Priya Shah, Rahul Mehta, Ada Park', type: 'group_dm', member_ids: ['u-priya', 'u-rahul'] },
      { id: 'f', name: 'Priya Shah, Priya Shah, Lee Moreau', type: 'group_dm', member_ids: ['u-priya', 'u-other', 'u-lee'] },
      // Somebody who left the workspace, whom the server names: never the reader's own name.
      { id: 'h', name: 'Priya Shah, Lena Gone', type: 'dm', member_ids: ['u-priya'], past_members: [{ id: 'u-lena', name: 'Lena Gone' }] },
      { id: 'i', name: 'Priya Shah, Rahul Mehta, Lena Gone', type: 'group_dm', member_ids: ['u-priya', 'u-rahul'], past_members: [{ id: 'u-lena', name: 'Lena Gone' }] },
      { id: 'j', name: 'Priya Shah', type: 'dm', member_ids: ['u-priya'] },
    ],
  });
  const rows = f.buttons().filter((button) => button.hasAttribute('aria-pressed'));
  assert.deepEqual(rows.map((row) => [...row.querySelectorAll(':scope > .flex-1')].map((label) => label.textContent).join()), ['orchard', 'pricing', 'Rahul Mehta', 'Rahul Mehta, Forge', 'Priya Shah, Mei Tan', 'Rahul Mehta', 'Priya Shah, Priya Shah, Lee Moreau', 'Lena Gone', 'Rahul Mehta, Lena Gone', 'Priya Shah']);
  assert.deepEqual(rows.map((row) => /Group$/.test(row.textContent)), [false, false, false, true, false, true, true, false, true, false]);
  assert.equal(f.text().includes('#'), false);
  assert.deepEqual(rows.map((row) => row.querySelectorAll('[aria-label="Private channel"]').length), [0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(rows.map((row) => row.querySelectorAll('[data-avatar]').length), [0, 0, 1, 2, 1, 1, 1, 1, 2, 1]);
  assert.match(rows[6].textContent, /\+2/);
  rows[2].click();
  await f.until(() => f.dialog().querySelector('[role="alert"]'), 'says it failed');
  assert.equal(f.dialog().querySelector('[role="alert"] span').textContent, 'The message was not forwarded to Rahul Mehta.');
});

test('Forward shows the server sentence without Retry when the target space is archived, and keeps its fallback on other failures', async (t) => {
  const archived = await open(t, 'Forward', {
    'POST /api/messages/forward': { status: 409, body: { error: 'This space is archived', code: 'SPACE_ARCHIVED' } },
  }, {
    __people: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human' }],
    __spaces: [{ id: 'a', name: 'orchard', type: 'public' }],
  });
  const archivedRows = archived.buttons().filter((button) => button.hasAttribute('aria-pressed'));
  archivedRows[0].click();
  await archived.until(() => archived.dialog().querySelector('[role="alert"]'), 'shows archived refusal');
  const archivedAlert = archived.dialog().querySelector('[role="alert"]');
  assert.equal(archivedAlert.querySelector('span').textContent, 'This space is archived');
  assert.equal(archivedAlert.querySelector('button'), null, 'archived space offers no Retry');

  const other = await open(t, 'Forward', {
    'POST /api/messages/forward': { status: 500, body: { error: 'Internal failure' } },
  }, {
    __people: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human' }],
    __spaces: [{ id: 'a', name: 'orchard', type: 'public' }],
  });
  const otherRows = other.buttons().filter((button) => button.hasAttribute('aria-pressed'));
  otherRows[0].click();
  await other.until(() => other.dialog().querySelector('[role="alert"]'), 'shows fallback error');
  const otherAlert = other.dialog().querySelector('[role="alert"]');
  assert.equal(otherAlert.querySelector('span').textContent, 'The message was not forwarded to #orchard.');
  assert.equal(otherAlert.querySelector('button')?.textContent?.trim(), 'Retry');
});

test('170: only who made the channel or the group message is offered to remove someone, and it asks first', async (t) => {
  const members = {
    'GET /api/spaces/s1/members': { body: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human' }, { id: 'u-rahul', name: 'Rahul Mehta', kind: 'human' }] },
    'GET /api/members': { body: [{ id: 'u-rahul', name: 'Rahul Mehta', kind: 'human', role: 'member' }] },
  };
  const gone = 'DELETE /api/spaces/s1/members/u-rahul';
  const f = await open(t, 'Members', { ...members, [gone]: { body: { success: true } } });
  const dialogs = () => [...f.window.document.querySelectorAll('[role="dialog"]')] as any[];
  const press = (label: string) => [...dialogs().at(-1).querySelectorAll('button')].find((button: any) => button.textContent.trim() === label).click();
  await f.until(() => f.button('Remove Rahul Mehta'), 'the members');
  f.button('Remove Rahul Mehta').click();
  await f.until(() => dialogs().length === 2, 'it asks');
  assert.match(dialogs()[1].textContent, /Rahul Mehta will no longer be a member of #launch/);
  press('Cancel');
  await f.until(() => dialogs().length === 1, 'and can be left');
  assert.equal(f.asked.includes(gone), false, 'nobody was removed');
  f.button('Remove Rahul Mehta').click();
  await f.until(() => dialogs().length === 2, 'it asks again');
  press('Remove');
  await f.until(() => f.asked.includes(gone), 'and removes');
  assert.equal(f.asked.some((at) => at.endsWith('/still-named')), false, 'a member sees the tasks anyway');

  const group = await open(t, 'Members', members, { __type: 'group_dm' });
  await group.until(() => group.button('Remove Rahul Mehta'), 'the people in a group message');
  group.button('Remove Rahul Mehta').click();
  await group.until(() => /Rahul Mehta will no longer be in this group message/.test(group.window.document.body.textContent), 'it asks in its own words');

  const other = await open(t, 'Members', members, { __creator: false });
  await other.until(() => /Rahul Mehta/.test(other.text()), 'the members');
  assert.equal(other.buttons().some((button) => /^Remove /.test(button.getAttribute('aria-label') ?? '')), false);
});

test('agent_conversation uses the fresh group conversation button, blocks in-place agentToAdd, and leaves public/private normal', async (t) => {
  const answers: Record<string, Answer> = {
    'GET /api/spaces/s1/members': { body: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human' }, { id: 'u-forge', name: 'Forge', kind: 'agent' }] },
    'GET /api/members': {
      body: [
        { id: 'u-priya', name: 'Priya Shah', kind: 'human', role: 'owner' },
        { id: 'u-forge', name: 'Forge', kind: 'agent', role: 'member' },
        { id: 'u-scout', name: 'Scout', kind: 'agent', role: 'member' },
        { id: 'u-rahul', name: 'Rahul Mehta', kind: 'human', role: 'member' },
      ],
    },
    'POST /api/spaces': { status: 201, body: { id: 'group-new', type: 'group_dm', name: 'Priya Shah, Forge, Scout' } },
  };
  const dialogs = (w: any) => [...w.document.querySelectorAll('[role="dialog"]')] as any[];

  // 1. agent_conversation with suggested agentToAdd: never opens in-place disclosure, shows fresh group button (not Add members),
  //    and clicking through starts a new group_dm with zero POST /api/spaces/s1/members.
  const conv = await open(t, 'Members', answers, { __type: 'agent_conversation', __agentToAdd: 'u-scout' });
  await conv.until(() => /Forge/.test(conv.text()), 'conversation members loaded');
  await conv.wait(60);
  assert.equal(dialogs(conv.window).length, 1, 'agentToAdd must not open an in-place add disclosure on agent_conversation');
  assert.equal(conv.button('Add members'), undefined, 'agent_conversation must not show Add members');
  const startGroup = conv.button('Start a new group DM with these people');
  assert.ok(startGroup, 'agent_conversation shows the fresh group conversation button');
  startGroup.click();
  await conv.until(() => dialogs(conv.window).length === 2 && /New message/.test(dialogs(conv.window)[1].textContent), 'CreateDmModal opens');
  const dmDialog = () => dialogs(conv.window)[1];
  await conv.until(() => [...dmDialog().querySelectorAll('button')].some((b: any) => b.textContent.includes('Scout')), 'members loaded in CreateDmModal');
  [...dmDialog().querySelectorAll('button')].find((b: any) => b.textContent.includes('Scout')).click();
  await conv.until(() => [...dmDialog().querySelectorAll('button')].some((b: any) => b.textContent.includes('Start group DM (2)')), 'CTA updates for 2 recipients');
  [...dmDialog().querySelectorAll('button')].find((b: any) => b.textContent.includes('Start group DM (2)')).click();
  await conv.until(() => conv.window.went === 'group-new', 'new group conversation created');
  assert.equal(conv.asked.includes('POST /api/spaces'), true, 'created a fresh group conversation');
  assert.deepEqual(JSON.parse(JSON.stringify(conv.window.__deftLastPost)), { type: 'group_dm', name: 'Priya Shah, Forge, Scout', user_ids: ['u-forge', 'u-scout'] });
  assert.equal(conv.asked.includes('POST /api/spaces/s1/members'), false, 'must never POST to existing agent_conversation members');

  // 2. public and private rooms still show Add members and still open in-place agent disclosure when agentToAdd is set.
  for (const roomType of ['public', 'private'] as const) {
    const normal = await open(t, 'Members', answers, { __type: roomType, __agentToAdd: 'u-scout' });
    await normal.until(() => dialogs(normal.window).length === 2 && /Add Scout to #launch\?/.test(dialogs(normal.window)[1].textContent), `${roomType} still opens agentToAdd disclosure`);
    assert.ok(normal.button('Add members'), `${roomType} still shows Add members`);
  }
});

test('removing a guest shows first which tasks still name them; what could not be read does not stop it', async (t) => {
  const members = {
    'GET /api/spaces/s1/members': { body: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human' }, { id: 'u-rahul', name: 'Rahul Mehta', kind: 'human' }] },
    'GET /api/members': { body: [{ id: 'u-rahul', name: 'Rahul Mehta', kind: 'human', role: 'guest' }] },
  };
  const still = 'GET /api/spaces/s1/members/u-rahul/still-named', gone = 'DELETE /api/spaces/s1/members/u-rahul';
  const nothing = { tasks: [], task_count: 0, projects: [], project_count: 0, hidden: false };
  const ask = async (answer: Answer) => {
    const f = await open(t, 'Members', { ...members, [still]: answer, [gone]: { body: { success: true } } });
    const last = () => [...f.window.document.querySelectorAll('[role="dialog"]')].at(-1) as any;
    await f.until(() => f.button('Remove Rahul Mehta') && f.asked.includes('GET /api/members'), 'the members');
    await f.wait();
    f.button('Remove Rahul Mehta').click();
    await f.until(() => /will no longer be a member/.test(last().textContent), 'it asks');
    const remove = () => [...last().querySelectorAll('button')].find((button: any) => button.textContent === 'Remove') as any;
    return { ...f, last, remove };
  };

  const f = await ask({ body: { ...nothing, task_count: 52, hidden: true, project_count: 1, projects: [{ id: 'p1', name: 'Launch' }],
    tasks: [{ id: 't 1', ref: 'LAU-3', title: 'Check the proofs', named_as: ['assigned', 'created'] }, { id: 't2', ref: 'LAU-4', title: 'Book the hall', named_as: ['viewer'] }] } });
  await f.until(() => /because they are named on them/.test(f.last().textContent), 'the tasks');
  assert.match(f.last().textContent, /Rahul Mehta will still see these tasks, because they are named on them:/);
  const rows = (label: string) => [...f.last().querySelectorAll(`ul[aria-label="${label}"] li`)].map((row: any) => row.textContent);
  assert.deepEqual(rows('Tasks that name Rahul Mehta'), ['LAU-3 Check the proofs (assigned, created)', 'LAU-4 Book the hall (viewer)', 'and 50 more']);
  assert.deepEqual(rows('Projects Rahul Mehta leads'), ['Launch']);
  assert.match(f.last().textContent, /There may be other tasks you can't open\./);
  assert.deepEqual([...f.last().querySelectorAll('a')].map((link: any) => [link.getAttribute('href'), link.target]), [['/tasks?task=t%201', '_blank'], ['/tasks?task=t2', '_blank'], ['/tasks?project=p1', '_blank']]);
  assert.equal(f.asked.includes(gone), false);
  f.remove().click();
  await f.until(() => f.asked.includes(gone), 'and removes');

  const plain = await ask({ body: nothing });
  await plain.until(() => plain.remove().getAttribute('aria-disabled') !== 'true', 'nothing names them');
  assert.doesNotMatch(plain.last().textContent, /still see|other tasks/);

  const failed = await ask({ status: 500, body: {} });
  await failed.until(() => /Could not check which tasks still name Rahul Mehta/.test(failed.last().textContent), 'it says so');
  failed.remove().click();
  await failed.until(() => failed.asked.includes(gone), 'and removes all the same');
});

test('a message that was not forwarded says so, keeps the choice and can be sent again; only an accepted one closes the dialog', async (t) => {
  for (const failure of [{ status: 500, body: {} }, 'network-error'] as Answer[]) {
    const route = 'POST /api/messages/forward';
    const answers: Record<string, Answer> = { [route]: failure };
    const f = await open(t, 'Forward', answers);
    const sent = () => f.asked.filter((request) => request === route).length;
    const row = (name: string) => f.buttons().find((button) => button.textContent.includes(name));
    row('garden').click();
    row('garden').click();
    row('orchard').click();
    await f.until(() => f.dialog()?.querySelector('[role="alert"]'), 'says it failed, and stays open');
    assert.equal(f.dialog().querySelector('[role="alert"] span').textContent, 'The message was not forwarded to #garden.');
    assert.equal(sent(), 1, 'one send at a time');
    assert.equal(row('garden').getAttribute('aria-pressed'), 'true', 'the choice stays');
    answers[route] = { status: 201, body: { id: 'm10' } };
    f.button('Retry').click();
    await f.until(() => !f.dialog(), 'it closes once the message is forwarded');
    assert.equal(sent(), 2);
  }
});
