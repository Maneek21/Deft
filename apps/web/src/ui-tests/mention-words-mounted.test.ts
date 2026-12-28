import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The @ list of the message box with names of several words and with mention groups, mounted in Chromium with the network
// replaced: with native references on, and the older list with them off. Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
let browser: import('playwright').Browser;
let css: string, bundle: string;

before(async () => {
  css = await appStyles(['src/components/rich-composer.tsx', 'src/components/editor/native-mention-popup.tsx', 'src/components/mention-autocomplete.tsx']);
  const result = await build({
    stdin: { loader: 'tsx', resolveDir: web, contents: `
      import { createRoot } from 'react-dom/client';
      import { RichComposer } from '@/components/rich-composer';
      import { AuthContext } from '@/lib/auth-context';
      import { ChatContext } from '@/lib/chat-context';
      import { NativeMentionTextarea } from '@/components/native-mention-textarea';
      import { useState } from 'react';
      import { EditorContent, useEditor } from '@tiptap/react';
      import StarterKit from '@tiptap/starter-kit';
      import { NativeMention } from '@/lib/editor/native-mention-extension';
      import { SlashMenu } from '@/lib/editor/slash-menu-extension';
      import { registerBuiltInCommands } from '@/lib/editor/built-in-commands';
      registerBuiltInCommands();
      import { CommentsPanel } from '@/components/documents/comments-panel';
      import { api } from '@/lib/api';
      import { chatDraftKey, keepOnlyChatDraftsFor } from '@/lib/chat-drafts';
      import { nativeMentionsAvailable } from '@/lib/native-mentions';

      localStorage.setItem('deft-access-token', 'x.' + btoa(JSON.stringify({ id: 'me', org_id: 'o', sid: 's' })) + '.x');
      const people = [['jo', 'Jo'], ['berg', 'Jonah Berg'], ['lind', 'Jonah Lind'], ['mara', 'Mara Launcher'], ...(window.people ?? [])];
      const row = (kind, id, label, group) => ({ ref: { resource_type: kind, resource_id: id }, state: 'available', label, group });
      const everything = [...people.map(([id, name]) => row('person', id, name, 'People')),
        row('task', 't1', 'LAU-1 · Launch checklist', 'Tasks'), row('task', 't2', 'LAU-2 · Recall customers', 'Tasks'),
        row('document', 'd1', 'Launch blog', 'Documents'), ...(window.agents ?? []).map(([label, agent_handle]) => ({ ...row('person', agent_handle, label, 'Agents'), agent_handle }))];
      const mine = localStorage.getItem('deft-access-token');
      api.getAccessToken = () => mine;
      window.asked = [];
      api.get = async (url) => {
        if (url.endsWith('/capabilities')) return Response.json({ enabled: window.native });
        if (url === '/api/groups') return window.groups ? Response.json(window.groups) : new Response('{}', { status: 500 });
        if (url.startsWith('/api/tasks/search')) return Response.json([{ id: 't1', number: 1, title: 'Launch checklist', status: 'todo', priority: 'p1', project_prefix: 'LAU' }]);
        if (url === '/api/members') await new Promise(resolve => setTimeout(resolve, window.wait ?? 0));
        if (url === '/api/members') return Response.json(people.map(([id, name]) => ({ id, name, kind: 'human' }))
          .concat((window.agents ?? []).map(([name, agent_slug]) => ({ id: agent_slug, name, kind: 'agent', agent_slug }))));
        if (url.startsWith('/api/native-mentions/search?')) {
          const words = new URL(url, 'http://words.test').searchParams.get('q').toLowerCase();
          window.asked.push(words);
          const slow = window.slow?.[words]?.shift();
          await new Promise(resolve => setTimeout(resolve, slow ?? window.wait ?? 0));
          if (slow) { window.late = true; return Response.json({ items: [] }); }
          if (window.fails === 'offline') throw new TypeError('Failed to fetch');
          if (window.fails) return new Response('{}', { status: 500 });
          return Response.json({ items: everything.filter(item => (item.label + ' ' + (item.agent_handle ?? '')).toLowerCase().includes(words)) });
        }
        return Response.json([]);
      };
      api.post = async () => Response.json({ items: everything });
      const orgMembers = people.map(([id, name]) => ({ id, name, kind: 'human' }));
      nativeMentionsAvailable();
      window.addEventListener('deft-native-mention-capability', () => { window.ready = true; });
      const who = { orgId: 'o', userId: 'me' };
      if (window.draft) keepOnlyChatDraftsFor(who);
      window.emptied = 0;
      const Written = () => <EditorContent editor={useEditor({ immediatelyRender: false, extensions: [StarterKit, ...(window.beside === 'slash' ? [SlashMenu.configure({ surface: 'document' })] : [NativeMention.configure({ surface: 'document' })])],
        editorProps: { attributes: { class: 'deft-composer-editor', 'aria-label': 'Document' } } })} />;
      const Page = () => {
        const [turn, setTurn] = useState(0);
        const [words, setWords] = useState('');
        window.again = () => setTurn(turn + 1);
        return (
        <AuthContext.Provider value={{user: {id: 'me', role: 'member'}}}>
          <ChatContext.Provider value={{orgMembers, orgMembersLoaded: true}}>
            <div style={{paddingTop: 420}}>
              {window.field && <NativeMentionTextarea aria-label="Field" value={words} onChange={event => setWords(event.target.value)} />}
              {(window.beside === 'document' || window.beside === 'slash') && <Written />}
              {window.beside === 'comment' && <CommentsPanel documentId="doc" scope="o:me:s" role="edit" selfId="me" onDraftDone={() => {}} activeId={null} onActivate={() => {}}
                draft={{ block_id: 'b', anchor: { from: '', to: '', quote: 'Launch' } }} />}
              {!window.beside && <RichComposer key={turn} spaceId="room" placeholder="Message #general" draftKey={window.draft ? chatDraftKey(who, 'room') : null}
                onEmptied={() => { window.emptied += 1; }} pendingFiles={[]} onSend={async (_, text) => { window.sent = text; }} />}
            </div>
          </ChatContext.Provider>
        </AuthContext.Provider>);
      };
      createRoot(document.getElementById('root')).render(<Page />);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, define: { 'process.env.NODE_ENV': '"test"' },
    alias: { '@': path.join(web, 'src'), 'lucide-react': require.resolve('lucide-react') },
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE });
});
after(async () => { await browser?.close(); });

const GROUPS = [{ id: 'g1', name: 'Launch crew', handle: 'launch-crew', member_count: 3 }, { id: 'g2', name: 'Editors', handle: 'launch', member_count: 2 }];

async function open(t: TestContext, { native = true, groups = GROUPS as object[] | null, wait = 0, ...more }: Record<string, unknown> & { native?: boolean; groups?: object[] | null; wait?: number } = {}) {
  const page = await browser.newPage({ viewport: { width: 820, height: 640 } });
  t.after(() => page.close());
  page.setDefaultTimeout(6000);
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto('http://words.test/chat');
  await page.evaluate(data => { Object.assign(window, data); }, { native, groups, wait, ...more });
  await page.addScriptTag({ content: bundle });
  await page.waitForFunction(() => (window as any).ready);
  const editor = more.beside === 'comment' ? page.locator('textarea') : page.locator('.deft-composer-editor');
  await editor.click();
  const list = native ? page.getByRole('listbox') : page.locator('[data-dock-popup]').filter({ has: page.locator('.deft-menu-item') });
  const rows = list.locator('.deft-menu-item');
  /** Waits for the names of the list, in order; none means that it is closed. */
  const shows = async (...names: string[]) => {
    for (let left = 100; ; left -= 1) {
      const open = await list.count() > 0;
      const now = open ? await rows.evaluateAll(all => all.map(one => one.textContent)) : [];
      const settled = names.length ? now.length === names.length && names.every((name, i) => now[i]!.includes(name)) : !open;
      if (settled) return;
      assert.ok(left, `expected ${JSON.stringify(names)}, the list is ${open ? JSON.stringify(now) : 'closed'}`);
      await page.waitForTimeout(30);
    }
  };
  const chosen = () => list.locator('.deft-option-chosen').innerText();
  const text = () => editor.innerText().then(value => value.replace(/\u00a0/g, ' ').trimEnd());
  /** Waits for the text of the box: the name of a person who was picked comes a moment later. */
  const reads = async (words: RegExp) => {
    for (let left = 100; ; left -= 1) {
      const now = await text();
      if (words.test(now)) return;
      assert.ok(left, `expected ${words}, the box has ${JSON.stringify(now)}`);
      await page.waitForTimeout(30);
    }
  };
  const sent = () => page.evaluate(() => (window as any).sent as string | undefined);
  const type = (value: string) => page.keyboard.type(value, { delay: 5 });
  return { page, shows, chosen, text, reads, sent, type, press: (key: string) => page.keyboard.press(key) };
}

for (const native of [true, false]) {
  const which = native ? 'the @ list' : 'the older @ list';

  test(`${which} goes on after a space and picks the person whose name was typed`, async t => {
    const at = await open(t, { native });
    await at.type('@Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.type(' ');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.type('L');
    await at.shows('Jonah Lind');
    await at.press('Enter');
    await at.shows();
    await at.reads(/Jonah Lind/);
    assert.equal(await at.sent(), undefined);
  });

  test(`${which} ends when nothing fits, comes back with a corrected letter, and Enter then sends`, async t => {
    const at = await open(t, { native });
    await at.type('@Jonah x');
    await at.shows();
    await at.press('Backspace');
    await at.type('B');
    await at.shows('Jonah Berg');
    await at.type(' is in');
    await at.shows();
    await at.press('Enter');
    await at.page.waitForFunction(() => (window as any).sent === '@Jonah B is in');
  });

  test(`${which} puts an exact handle or name first, offers groups, and puts @all first once it is written out`, async t => {
    const at = await open(t, { native });
    await at.type('@launch');
    if (native) await at.shows('@launch', '@launch-crew', 'Mara Launcher', 'Launch checklist', 'Launch blog');
    else await at.shows('@launch', '@launch-crew', 'Mara Launcher');
    assert.match(await at.chosen(), /^@launch\b(?!-)/);
    await at.type('-c');
    await at.shows('@launch-crew');
    await at.press('Enter');
    await at.shows();
    assert.equal(await at.text(), '@launch-crew');
    await at.type('ready?');
    await at.press('Enter');
    await at.page.waitForFunction(() => (window as any).sent === '@launch-crew ready?');

    const jo = await open(t, { native });
    await jo.type('@jo');
    await jo.shows('Jo', 'Jonah Berg', 'Jonah Lind');
    const all = await open(t, { native });
    await all.type('@all');
    if (native) await all.shows('@all', 'Recall customers'); else await all.shows('@all');
  });

  test(`${which} has a written @all above Allan and an agent whose handle begins with it, and below them until then`, async t => {
    const at = await open(t, { native, people: [['allan', 'Allan Reyes']], agents: [['Quill', 'all-hands']] });
    const tasks = native ? ['Recall customers'] : [];
    await at.type('@al');
    await at.shows('Allan Reyes', 'Quill', ...tasks, '@all');
    assert.match(await at.chosen(), /Allan Reyes/);
    await at.type('l');
    await at.shows('@all', 'Allan Reyes', 'Quill', ...tasks);
    assert.match(await at.chosen(), /@all/);
    await at.press('Enter');
    await at.shows();
    await at.reads(/^@all$/);
    await at.type('@all');
    await at.shows('@all', 'Allan Reyes', 'Quill', ...tasks);
    await at.press('ArrowDown');
    assert.match(await at.chosen(), /Allan Reyes/);
    await at.press('ArrowDown');
    assert.match(await at.chosen(), /Quill/);
    await at.press('ArrowUp');
    await at.press('Enter');
    await at.shows();
    await at.reads(/^@all\s+@?Allan Reyes$/);
    assert.equal(await at.sent(), undefined);
  });

  test(`${which} has a person whose name is written out first, and the channel lines last`, async t => {
    const at = await open(t, { native, people: [['allan', 'Allan Reyes'], ['al', 'Al']] });
    await at.type('@al');
    await at.shows('Al', 'Allan Reyes', ...(native ? ['Recall customers'] : []), '@all');
    assert.match(await at.chosen(), /Al$/);
    await at.press('Enter');
    await at.shows();
    await at.reads(/^@?Al$/);
  });

  test(`${which} opens with its channel lines for a second @ after Escape`, async t => {
    const at = await open(t, { native });
    await at.type('@Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.press('Escape');
    await at.shows();
    await at.type(' and @here');
    await at.shows('@here');
    await at.press('Enter');
    await at.shows();
    assert.equal(await at.text(), '@Jonah and @here');
  });

  test(`${which} stays closed after Escape for letters typed and taken away, until that @ is gone or another is written`, async t => {
    const at = await open(t, { native });
    const closed = async () => { await at.page.waitForTimeout(120); await at.shows(); };
    await at.type('hi @Jona');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.press('Escape');
    await at.shows();
    await at.type('h');
    await closed();
    for (let left = 5; left; left -= 1) { await at.press('Backspace'); await closed(); }
    await at.type('Jonah');
    await closed();
    if (native) {
      // Text put in before it moves it, and the cursor may go and come back.
      await at.press('Home');
      await at.type('oh ');
      await at.press('End');
      // The same text put in again is the same @.
      await at.page.locator('.deft-composer-editor').evaluate((element: any) => element.editor.commands.setContent(element.editor.getJSON()));
      await at.press('End');
      await closed();
    }
    await at.type(' B');
    await closed();
    await at.press('Backspace');
    await at.press('Backspace');
    await closed();
    await at.press('Backspace');
    await closed();
    for (let left = 5; left; left -= 1) await at.press('Backspace');
    assert.equal(await at.text(), native ? 'oh hi' : 'hi');
    await at.type('@Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.press('Escape');
    await at.type(' or @Jo');
    await at.shows('Jo', 'Jonah Berg', 'Jonah Lind');
    await at.press('ArrowDown');
    await at.press('Enter');
    await at.shows();
    await at.reads(/hi @Jonah or/);
  });

  test(`${which} leaves Enter alone with nothing to pick`, async t => {
    const at = await open(t, { native });
    await at.type('ask @nobody');
    if (native) await at.page.getByText('No matching references').waitFor(); else await at.shows();
    await at.press('Enter');
    await at.page.waitForFunction(() => (window as any).sent === 'ask @nobody');
  });

  test(`${which} is closed: the draft is kept, and a text taken out is told once`, async t => {
    const at = await open(t, { native, draft: true });
    const emptied = () => at.page.evaluate(() => (window as any).emptied);
    await at.type('@Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.press('Escape');
    await at.type(' is in');
    await at.page.evaluate(() => (window as any).again());
    await at.page.waitForFunction(() => document.querySelector('.deft-composer-editor')?.textContent === '@Jonah is in');
    await at.page.locator('.deft-composer-editor').click();
    assert.equal(await emptied(), 0);
    await at.press('Control+a');
    await at.press('Backspace');
    assert.equal(await emptied(), 1);
    await at.type('@Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.press('Escape');
    await at.press('Enter');
    await at.page.waitForFunction(() => (window as any).sent === '@Jonah');
    assert.equal(await emptied(), 1, 'what is sent is not taken out');
    await at.type('@Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
  });

  test(`${which} rests after a handle or name that is written out: Enter sends it`, async t => {
    for (const written of ['@launch', '@all', '@Jo']) {
      const at = await open(t, { native });
      await at.type(written);
      await at.page.waitForTimeout(150);
      await at.type(' ');
      await at.shows();
      await at.press('Enter');
      await at.page.waitForFunction(words => (window as any).sent?.trim() === words, written);
    }
  });

  test(`${which} finds names with other letters and signs`, async t => {
    const people = [['brg', 'José Braga'], ['nl', "Rhys O'Neil Ward"], ['ptl', 'Dr. Patel'], ['ptr', 'Dr. Peters']];
    const at = await open(t, { native, people });
    for (const [words, name] of [['José B', 'José Braga'], ["O'Neil W", "O'Neil Ward"], ['Dr. Pa', 'Dr. Patel']] as const) {
      await at.type(`@${words}`);
      await at.shows(name);
      await at.press('Enter');
      await at.shows();
    }
    await at.reads(/José Braga.*O'Neil Ward.*Dr\. Patel/s);
    assert.equal(await at.sent(), undefined);
  });

  test(`${which} stays closed for a group that was picked and after Escape, and opens for the next @`, async t => {
    const at = await open(t, { native, groups: [{ id: 'g3', name: 'Ops lead', handle: 'ops' }] });
    await at.type('@op');
    await at.shows('@ops');
    await at.press('Enter');
    await at.type('lead');
    await at.page.waitForTimeout(150);
    await at.shows();
    await at.type(' and @Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.press('Escape');
    await at.shows();
    await at.type(' B');
    await at.page.waitForTimeout(150);
    await at.shows();
    await at.type(' or @Jonah L');
    await at.shows('Jonah Lind');
    await at.press('Escape');
    await at.press('Backspace');
    await at.page.waitForTimeout(150);
    await at.shows();
    await at.press('Enter');
    await at.page.waitForFunction(() => (window as any).sent === '@ops lead and @Jonah B or @Jonah ' || (window as any).sent === '@ops lead and @Jonah B or @Jonah');
    await at.type('@Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
  });
}

test('the older @ list is empty, and picks nobody, once another person signed in, in another tab', async t => {
  const otherSignsIn = (page: import('playwright').Page) => page.evaluate(() => localStorage.setItem('deft-access-token', 'x.' + btoa(JSON.stringify({ id: 'mara', org_id: 'o', sid: 's2' })) + '.x'));
  const first = await open(t, { native: false });
  await first.type('@Jonah');
  await first.shows('Jonah Berg', 'Jonah Lind');
  await otherSignsIn(first.page);
  await first.press('Enter');
  await first.shows();
  assert.equal(await first.text(), '@Jonah');

  // The people come after the other person signed in.
  const late = await open(t, { native: false, wait: 500 });
  await late.type('@Jonah');
  await otherSignsIn(late.page);
  await late.page.waitForTimeout(800);
  assert.equal(await late.page.getByText('Jonah Berg').count(), 0);
});

test('a lookup that failed says so, leaves Enter alone, and the next letter looks again', async t => {
  for (const fails of ['offline', 'refused']) {
    const at = await open(t);
    const alert = at.page.getByRole('listbox').getByRole('alert');
    await at.type('@Jonah');
    await at.shows('Jonah Berg', 'Jonah Lind');
    await at.page.evaluate(value => { (window as any).fails = value; }, fails);
    await at.type(' ');
    await alert.waitFor();
    await at.type('L');
    await alert.waitFor();
    await at.page.evaluate(() => { (window as any).fails = undefined; });
    await at.type('i');
    await at.shows('Jonah Lind');
    await at.page.evaluate(value => { (window as any).fails = value; }, fails);
    await at.type('n');
    await alert.waitFor();
    await at.press('Enter');
    await at.page.waitForFunction(() => (window as any).sent === '@Jonah Lin');
  }
});

test('a lookup that failed still offers @here and @all, where they stand otherwise', async t => {
  const at = await open(t, { fails: 'refused' });
  await at.type('@al');
  await at.shows('@all');
  await at.page.getByRole('listbox').getByRole('alert').waitFor();
  await at.press('Enter');
  await at.shows();
  assert.equal(await at.text(), '@all');
});

test('the @ list of a plain text field starts at its first line again for other words', async t => {
  const at = await open(t, { field: true });
  await at.page.getByLabel('Field').click();
  await at.type('@jona');
  await at.shows('Jonah Berg', 'Jonah Lind');
  await at.press('ArrowDown');
  assert.equal(await at.chosen(), 'Jonah Lind');
  await at.type('h');
  await at.page.waitForTimeout(150);
  await at.shows('Jonah Berg', 'Jonah Lind');
  assert.equal(await at.chosen(), 'Jonah Berg');
});

test('an older answer changes nothing after a newer one, after Escape, or for the next @', async t => {
  const late = async (at: Awaited<ReturnType<typeof open>>) => {
    await at.page.waitForFunction(() => (window as any).late);
    await at.page.waitForTimeout(100);
    await at.shows('Jonah Lind');
  };
  const at = await open(t, { slow: { 'jonah l': [500] } });
  await at.type('@Jonah L');
  await at.press('Backspace');
  await at.type('L');
  await at.shows('Jonah Lind');
  await late(at);

  const closed = await open(t, { slow: { 'jonah l': [700] } });
  await closed.type('@Jonah L');
  await closed.press('Escape');
  await closed.type(' @Jonah L');
  await closed.shows('Jonah Lind');
  await late(closed);
});

test('what was picked for one @ does not close the list of the next', async t => {
  const at = await open(t);
  await at.type('@launch');
  await at.shows('@launch', '@launch-crew', 'Mara Launcher', 'Launch checklist', 'Launch blog');
  await at.press('Enter');
  await at.type('see @launch b');
  await at.shows('Launch blog');
});

test('a title of several words is found and put in', async t => {
  const at = await open(t);
  await at.type('see @launch b');
  await at.shows('Launch blog');
  await at.press('Enter');
  await at.shows();
  await at.reads(/^see\s+Launch blog/);
  assert.equal(await at.sent(), undefined);
});

test('words typed before the answers come do not keep the list, and Enter, open', async t => {
  const at = await open(t, { wait: 120 });
  await at.type('@all lunch is here');
  await at.shows();
  await at.press('Enter');
  await at.page.waitForFunction(() => (window as any).sent === '@all lunch is here');
  const asked = await at.page.evaluate(() => (window as any).asked as string[]);
  assert.ok(asked.length < '@all lunch is here'.length, `the search stops once nothing fits: ${asked}`);
});

test('Escape closes the list for the words that follow too', async t => {
  const at = await open(t);
  await at.type('@Jonah');
  await at.shows('Jonah Berg', 'Jonah Lind');
  await at.press('Escape');
  await at.type(' B');
  await at.page.waitForTimeout(150);
  await at.shows();
});

test('groups that could not be read leave the rest of the list', async t => {
  const at = await open(t, { groups: null });
  await at.type('@launch');
  await at.shows('Mara Launcher', 'Launch checklist', 'Launch blog');
});

test('another answer starts at its first line again', async t => {
  const at = await open(t);
  await at.type('@jo');
  await at.shows('Jo', 'Jonah Berg', 'Jonah Lind');
  await at.press('ArrowDown');
  await at.press('ArrowDown');
  assert.equal(await at.chosen(), 'Jonah Lind');
  await at.type('nah');
  await at.shows('Jonah Berg', 'Jonah Lind');
  assert.equal(await at.chosen(), 'Jonah Berg');
});

test('an agent whose handle was typed comes first, before those it is only a part of', async t => {
  const at = await open(t, { agents: [['Lister', 'lister'], ['Quill', 'list']] });
  await at.type('@list');
  await at.shows('Quill', 'Lister', 'Launch checklist');
  assert.match(await at.chosen(), /Quill/);
  await at.type(' ');
  await at.shows();
});

/** Escape as it gives up a word of an input method; whether anything around the editor heard it. */
const giveUpWord = (page: import('playwright').Page, more: object) => page.evaluate((how) => {
  const heard: Event[] = [];
  document.body.addEventListener('keydown', (event) => { heard.push(event); }, { once: true });
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...how }));
  return heard.some((event) => (event as KeyboardEvent).key === 'Escape');
}, more);
const COMPOSING = [{ isComposing: true }, { keyCode: 229 }];

for (const [where, how] of [['a room or a thread', {}], ['a room or a thread, the older list', { native: false }], ['a document', { beside: 'document' }], ['a comment on a document', { beside: 'comment', native: false }]] as const) {
  test(`an Escape that gives up a word of an input method leaves the @ list open in ${where}, and the next Escape closes it`, async t => {
    const at = await open(t, how);
    await at.type('@Jona');
    await at.shows('Jonah Berg', 'Jonah Lind');
    for (const key of COMPOSING) {
      const heard = await giveUpWord(at.page, key);
      // A comment stands in the page itself; its panel leaves such a key alone.
      if (where !== 'a comment on a document') assert.equal(heard, false, 'nothing around it closes either');
      await at.page.waitForTimeout(100);
      await at.shows('Jonah Berg', 'Jonah Lind');
    }
    await at.type('h L');
    await at.shows('Jonah Lind');
    await at.press('Escape');
    await at.shows();
    await at.press('Backspace');
    await at.page.waitForTimeout(150);
    await at.shows();
  });
}

test('an Escape that gives up a word of an input method leaves the # list open, and the next Escape closes it', async t => {
  const at = await open(t);
  const list = at.page.getByText('Launch checklist');
  await at.type('see #LAU');
  await list.waitFor();
  for (const key of COMPOSING) {
    assert.equal(await giveUpWord(at.page, key), false);
    await at.page.waitForTimeout(100);
    assert.equal(await list.count(), 1);
  }
  await at.press('Escape');
  await list.waitFor({ state: 'detached' });
  assert.equal(await at.text(), 'see #LAU');
});

test('a key that belongs to an input method picks nothing from the @ list', async t => {
  const at = await open(t);
  await at.type('@jo');
  await at.shows('Jo', 'Jonah Berg', 'Jonah Lind');
  const press = (key: string) => at.page.locator('.deft-composer-editor').evaluate((editor, pressed) => {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: pressed, keyCode: 229, bubbles: true, cancelable: true }));
  }, key);
  await press('ArrowDown');
  await at.page.waitForTimeout(100);
  assert.match(await at.chosen(), /^Jo$/);
  // What the editor does with it is its own matter: no name is put in.
  await press('Enter');
  await at.page.waitForTimeout(100);
  assert.equal(await at.text(), '@jo');
  assert.equal(await at.sent(), undefined);
});

const pressComposed = (page: import('playwright').Page, key: string, more: object) => page.evaluate(([name, how]) => {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name as string, bubbles: true, cancelable: true, ...(how as object) }));
}, [key, more] as const);

for (const [where, how] of [['a room', {}], ['a document', { beside: 'slash' }]] as const) {
  test(`Enter and Escape of an input method pick nothing from the / menu and leave it open in ${where}`, async t => {
    const at = await open(t, how);
    const menu = at.page.locator('.deft-menu-surface').filter({ hasText: 'Blocks' });
    await at.type('/bullet');
    await menu.waitFor();
    for (const key of COMPOSING) {
      assert.equal(await giveUpWord(at.page, key), false, 'nothing around it closes either');
      // A made-up Enter is a new line to a document's own editor, which knows of no word being composed: that comes last.
      for (const pressed of where === 'a document' ? ['ArrowDown'] : ['Enter', 'ArrowDown']) await pressComposed(at.page, pressed, key);
      await at.page.waitForTimeout(100);
      assert.equal(await menu.count(), 1);
      assert.equal(await at.page.locator('.deft-composer-editor').textContent(), '/bullet');
      assert.match(await menu.locator('.deft-option-chosen').innerText(), /Bullet list/);
    }
    if (where === 'a document') {
      await pressComposed(at.page, 'Enter', COMPOSING[0]!);
      assert.equal(await at.page.locator('.deft-composer-editor li').count(), 0);
      await at.press('Control+a');
      await at.type('/bullet');
      await menu.waitFor();
    }
    // After the word both are the menu's again.
    await at.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    await at.press('Control+a');
    await at.type('/bullet');
    await menu.waitFor();
    await at.press('Enter');
    await menu.waitFor({ state: 'detached' });
    assert.equal(await at.page.locator('.deft-composer-editor li').count(), 1);
  });
}
