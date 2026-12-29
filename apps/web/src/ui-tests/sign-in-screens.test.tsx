/**
 * The pages outside the workspace (170): sign-in, sign-up, invite, passwords, two-step setup, welcome, the access
 * page, licence and page not found. One card on the window ground, one solid button, a title in the serif, and no
 * colour, corner or shadow of their own.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import NotFound from '@/app/not-found';
import { AskAdminForLink } from '@/components/ask-admin-for-link';
import ForgotPasswordPage from '@/app/forgot-password/page';
import { AuthAlert, AuthCard, AuthScreen, LINK_TARGET, RevealButton } from '@/components/auth-screen';
import { TwoStepEnrolment } from '@/components/two-step-enrolment';
import { AuthContext } from '@/lib/auth-context';
import { APPROVAL_ACCESS_LABEL, ASK_DEFTY_LABEL, accessPreset, accessSummary, readOnlyScopes, scopeGroups } from '@/lib/oauth-access-preset';
import { block } from './theme-tokens';
import { serverScopes } from './server-scopes';

const source = (relative: string) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

/** Every page of this family draws itself in the shared frame. */
const PAGES = [
  'app/login/page.tsx', 'app/signup/page.tsx', 'app/invite/invite-accept.tsx', 'app/forgot-password/page.tsx',
  'app/reset-password/page.tsx', 'app/two-step-setup/page.tsx', 'app/setup-ai/page.tsx', 'app/welcome/page.tsx',
  'app/oauth/authorize/page.tsx', 'app/license/page.tsx', 'app/not-found.tsx',
];
const FILES = [...PAGES, 'components/mail-link-action.tsx', 'components/ask-admin-for-link.tsx', 'components/auth-screen.tsx', 'components/two-step-enrolment.tsx', 'components/two-step-settings.tsx'];

test('every page is drawn in the shared frame', () => {
  for (const file of PAGES) assert.match(source(file), /<AuthScreen\b/, file);
});

test('no page holds a colour, corner or shadow of its own', () => {
  for (const file of FILES) {
    const text = source(file);
    assert.doesNotMatch(text, /(?<![&\w])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b|\brgba?\(/, `${file}: a colour`);
    assert.doesNotMatch(text, /boxShadow|borderRadius|shadow-(?:sm|md|lg|xl|2xl)\b/, `${file}: a corner or shadow`);
    assert.doesNotMatch(text, /blur\(/, `${file}: a glow`);
    assert.doesNotMatch(text, /(?:color|text-)[^\n]{0,12}\bwhite\b/, `${file}: white of its own`);
  }
});

test('labels are in sentence case, and the sparkles are gone', () => {
  for (const file of FILES) {
    assert.doesNotMatch(source(file), /\buppercase\b/, file);
    assert.doesNotMatch(source(file), /Sparkles/, file);
  }
});

test('a filled button is the shared one, so its hover, edge in dark and busy ring come with it', () => {
  for (const file of FILES) assert.doesNotMatch(source(file), /var\(--(?:accent-fill|danger-fill)\)/, file);
});

test('error text on a red tint sits on --danger-subtle', () => {
  for (const file of FILES) assert.doesNotMatch(source(file), /var\(--error\)|147\s*,\s*0\s*,\s*10/, file);
  // Red words are never bare on the card: every message goes through the frame's alert, which brings the tint.
  for (const file of FILES.filter((name) => name !== 'components/auth-screen.tsx')) {
    assert.doesNotMatch(source(file), /<(?:p|div|span)\b[^>]*text-\[var\(--danger\)\]/, `${file}: red words with no tint`);
  }
});

test('the frame: the logo over one floating card on the window ground', () => {
  const html = renderToStaticMarkup(
    createElement(AuthScreen, null, createElement(AuthCard, null, 'inside')),
  );
  assert.match(html, /<main\b/);
  assert.match(html, /bg-\[var\(--surface-lowest\)\]/);
  assert.match(html, /deft-soft-card/);
  assert.match(html, /alt="Deft"/);
  assert.match(html, />inside</);
});

test('a message box: red for an error, green when done, a well for a fact', () => {
  const draw = (tone: 'error' | 'done' | 'info') => renderToStaticMarkup(createElement(AuthAlert, { tone, role: 'alert' }, 'x'));
  assert.match(draw('error'), /bg-\[var\(--danger-subtle\)\][^"]*text-\[var\(--danger\)\]/);
  assert.match(draw('done'), /bg-\[var\(--status-done-bg\)\][^"]*text-\[var\(--status-done-fg\)\]/);
  assert.match(draw('info'), /bg-\[var\(--surface-container-low\)\]/);
  assert.match(draw('info'), /role="alert"/);
});

test('show and hide password keeps its name and takes the touch floor of an icon button', () => {
  const draw = (shown: boolean) => renderToStaticMarkup(createElement(RevealButton, { shown, onToggle() {} }));
  assert.match(draw(false), /aria-label="Show password"/);
  assert.match(draw(true), /aria-label="Hide password"/);
  assert.match(draw(false), /type="button"/);
  assert.match(draw(false), /deft-icon-button/);
});

test('page not found and forgot password: a title in the serif and one solid button', () => {
  for (const [page, title] of [[NotFound, 'Page not found'], [AskAdminForLink, 'Ask your admin for a recovery link']] as const) {
    const html = renderToStaticMarkup(createElement(page));
    assert.match(html, new RegExp(`<h1[^>]*deft-page-title[^>]*>${title}</h1>`));
    assert.equal(html.match(/deft-btn-primary/g)?.length, 1);
    assert.match(html, /deft-soft-card/);
  }
  // Which of its two screens it is depends on the server's answer: before it, neither.
  assert.doesNotMatch(renderToStaticMarkup(createElement(ForgotPasswordPage)), /<h1|deft-soft-card/);
});

test('L-121: the chosen access option is the one the ticked boxes are', () => {
  const available = ['read:tasks', 'write:tasks', 'read:wiki', 'offline_access'];
  // What "Read only" sends, in the order it always has: the reads, then staying connected.
  assert.deepEqual(readOnlyScopes(available), ['read:tasks', 'read:wiki', 'offline_access']);
  assert.deepEqual(accessPreset(['offline_access', 'read:wiki', 'read:tasks'], available), { readOnly: true, all: false });
  assert.deepEqual(accessPreset(available, available), { readOnly: false, all: true });
});

test('L-121: a mix of boxes is neither option', () => {
  const available = ['read:tasks', 'read:wiki', 'write:tasks', 'write:wiki'];
  for (const selected of [['read:tasks'], ['read:tasks', 'read:wiki', 'write:tasks'], ['write:tasks'], []]) {
    assert.deepEqual(accessPreset(selected, available), { readOnly: false, all: false }, selected.join(' ') || 'nothing');
  }
});

test('L-121: an app that asks only to read has two options that are the same, and both say so', () => {
  const available = ['read:tasks', 'offline_access'];
  assert.deepEqual(accessPreset(available, available), { readOnly: true, all: true });
});

test('L-122: setup offers Cancel only where it was given a way back', () => {
  const auth = { sessionTicket: () => ({ identity: 'user:session' }), adoptSession() {} };
  const draw = (props: { onCancel?: () => void }) => renderToStaticMarkup(
    createElement(AuthContext.Provider, { value: auth as never }, createElement(TwoStepEnrolment, { onFinished() {}, ...props })),
  );
  assert.match(draw({ onCancel() {} }), />Cancel</);
  assert.doesNotMatch(draw({}), />Cancel</);
});

test('every permission the server offers has its own box, a name added later included', () => {
  const server = serverScopes('REMOTE_MCP_AUTHORIZATION_SCOPES');
  assert.equal(server.length, 18);
  const offered = [...server, 'admin:later'];
  const groups = scopeGroups(offered);
  assert.deepEqual([...groups.read, ...groups.actions, ...groups.session].sort(), [...offered].sort(), 'each in one group');
  for (const scope of ['invoke:apps', 'admin:later']) assert.ok(groups.actions.includes(scope), `${scope} is an action`);
  assert.deepEqual(groups.session, ['offline_access']);
  // And the page says in words what each of them allows.
  const page = source('app/oauth/authorize/page.tsx');
  for (const scope of server) {
    if (scope === 'approve:actions') {
      assert.match(page, /'approve:actions': APPROVAL_ACCESS_LABEL,/);
      assert.match(APPROVAL_ACCESS_LABEL, /^Approve or reject pending agent actions\b[^.]*\./);
      assert.match(APPROVAL_ACCESS_LABEL, /requires permission to make that change\./);
    } else if (scope === 'ask:defty') {
      assert.match(page, /'ask:defty': ASK_DEFTY_LABEL,/);
      assert.equal(ASK_DEFTY_LABEL, "Ask Defty to write something from a text that the app sends along. It uses your workspace's AI provider and its key.");
    } else {
      assert.ok(page.includes(`'${scope}': '`) || page.includes(`  ${scope}: '`), scope);
    }
  }
});

test('the access page: a long app name wraps in the notice, and "Cannot" is said in words', () => {
  const page = source('app/oauth/authorize/page.tsx');
  assert.match(page, /\[overflow-wrap:anywhere\][^"]*">\s*<strong[^>]*><bdi>\{appName\}<\/bdi>/);
  assert.match(page, /function Cannot\b[^]*?aria-hidden="true"[^]*?<span className="sr-only">Cannot: <\/span>/);
  assert.match(page, /function Can\b[^\n]*\n[^\n]*aria-hidden="true"/);
});

test('a new message is announced, and words that are always there are not', () => {
  for (const file of FILES) {
    const text = source(file);
    for (const { index, 1: attributes, 2: body } of text.matchAll(/<AuthAlert\b([^>]*)>([^]*?)<\/AuthAlert>/g)) {
      const where = `${file}: ${body!.trim()}`;
      if (/\{(?:error|err|postError|passwordError|sessionChanged)\}/.test(body!)) assert.match(attributes!, /role="alert"/, where);
      else if (/tone="done"/.test(attributes!)) {
        // Its region is on the page before it.
        assert.match(text.slice(0, index), /<AuthStatus>\s*\{[^{}]*$/, where);
        assert.doesNotMatch(attributes!, /role=/, where);
      }
      else assert.doesNotMatch(attributes!, /role=/, where);
    }
  }
});

test('the card is as wide as the invite card, so the sign-in title is one line on a laptop', () => {
  assert.match(renderToStaticMarkup(createElement(AuthScreen, null, 'x')), /max-w-\[440px\]/);
});

test('titles and text start on the same side on every one of these cards', () => {
  for (const file of FILES) assert.doesNotMatch(source(file), /<(?:AuthCard|h1|h2|div)\b[^>]*className="[^"]*\btext-center\b/, file);
});

test('no password box is filled with dots before anything is typed', () => {
  for (const file of FILES) assert.doesNotMatch(source(file), /placeholder=["{'`][^"'`}]*•/, file);
});

test('a link that stands alone is a 44px target on touch', () => {
  for (const need of ['pointer-coarse:min-h-11', 'pointer-coarse:min-w-11', 'max-[720px]:min-h-11', 'max-[720px]:min-w-11']) assert.ok(LINK_TARGET.split(' ').includes(need), need);
  for (const file of FILES) {
    for (const [tag] of source(file).matchAll(/<(?:Link|a)\b[^>]*>/g)) assert.match(tag, /LINK_TARGET|deft-btn|min-h-11|\bp-4\b|className=\{well\}/, `${file}: ${tag}`);
  }
});

test('the licence links are flat wells, and the first message box is named by its heading', () => {
  assert.doesNotMatch(source('app/license/page.tsx'), /deft-soft-card/);
  const welcome = source('app/welcome/page.tsx');
  assert.match(welcome, /<h2 id="welcome-first-message"/);
  assert.match(welcome, /<textarea[^]{0,120}aria-labelledby="welcome-first-message"/);
});

test('tick boxes are the shared one, so they take the highlight and the whole row is the target', () => {
  for (const file of FILES) assert.doesNotMatch(source(file), /type="checkbox"/, `${file}: the browser's own box`);
  for (const file of ['app/oauth/authorize/page.tsx', 'components/two-step-enrolment.tsx']) assert.match(source(file), /<Checkbox\b/, file);
});

test('the typewriter face is for codes and keys, not for a time zone', () => {
  assert.doesNotMatch(source('app/welcome/page.tsx'), /font-mono/);
});

test('the access summary names only what is ticked', () => {
  const of = (...selected: string[]) => accessSummary(selected, 'ada@example.test');
  assert.match(of('read:tasks', 'write:tasks'), /can read your accessible workspace context plus/);
  assert.doesNotMatch(of('invoke:apps'), /read/);
  assert.match(of('invoke:apps'), /can perform the approved actions shown below/);
  assert.match(of('read:tasks', 'offline_access'), /^This read-only connector/);
  for (const nothing of [[], ['offline_access']]) assert.doesNotMatch(of(...nothing), /can (?:read|see|perform)/);
  assert.equal(of('offline_access'), 'Choose a read permission or an action to continue.');
});

test('the access page: the count has its own line, the heading fits both kinds of line, and the card starts at the top', () => {
  const page = source('app/oauth/authorize/page.tsx');
  assert.match(page, /of \{availableScopes\.length\} \{[^}]*'permissions'\} on</);
  assert.doesNotMatch(page, /Your own choice|This app can also/);
  assert.match(page, /'What this app can and cannot do'/);
  assert.match(page, /<AuthScreen width="xl" align="top">/);
  assert.match(renderToStaticMarkup(createElement(AuthScreen, { align: 'top' } as Parameters<typeof AuthScreen>[0], 'x')), /justify-start/);
});

test('an unknown address is violet from the first paint, with the very values of the default highlight', () => {
  assert.match(source('app/not-found.tsx'), /data-default-highlight/);
  const names = ['--hl-fill', '--hl-fill-hover', '--hl-soft', '--hl-text', '--hl-ring'];
  for (const [rule, violet] of [[':root[data-accent]:has([data-default-highlight])', ':root'], ['.light[data-accent]:has([data-default-highlight])', '.light']] as const) {
    assert.deepEqual(block(rule), Object.fromEntries(names.map((name) => [name, block(violet)[name]])), rule);
  }
});

test('the last welcome step says just "Skip" on a phone, and keeps the sentence as its name', () => {
  const page = source('app/welcome/page.tsx');
  assert.match(page, /<span className="sm:hidden">Skip<\/span>/);
  assert.match(page, /aria-label=\{skipLabel\}/);
});
