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
import ForgotPasswordPage from '@/app/forgot-password/page';
import { AuthAlert, AuthCard, AuthScreen, RevealButton } from '@/components/auth-screen';
import { TwoStepEnrolment } from '@/components/two-step-enrolment';
import { AuthContext } from '@/lib/auth-context';
import { accessPreset, readOnlyScopes } from '@/lib/oauth-access-preset';

const source = (relative: string) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

/** Every page of this family draws itself in the shared frame. */
const PAGES = [
  'app/login/page.tsx', 'app/signup/page.tsx', 'app/invite/invite-accept.tsx', 'app/forgot-password/page.tsx',
  'app/reset-password/page.tsx', 'app/two-step-setup/page.tsx', 'app/setup-ai/page.tsx', 'app/welcome/page.tsx',
  'app/oauth/authorize/page.tsx', 'app/license/page.tsx', 'app/not-found.tsx',
];
const FILES = [...PAGES, 'components/auth-screen.tsx', 'components/two-step-enrolment.tsx', 'components/two-step-settings.tsx'];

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
  for (const [page, title] of [[NotFound, 'Page not found'], [ForgotPasswordPage, 'Ask your admin for a recovery link']] as const) {
    const html = renderToStaticMarkup(createElement(page));
    assert.match(html, new RegExp(`<h1[^>]*deft-page-title[^>]*>${title}</h1>`));
    assert.equal(html.match(/deft-btn-primary/g)?.length, 1);
    assert.match(html, /deft-soft-card/);
  }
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
