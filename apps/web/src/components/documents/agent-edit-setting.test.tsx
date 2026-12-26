import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { AGENT_EDIT_MODE_OPTIONS, AgentEditSetting, saveAgentEditMode } from './agent-edit-setting';
import { documentSettingsKey } from './document-keys';
import { AGENT_EDIT_MODE_DESCRIPTION, AGENT_EDIT_MODE_LABEL } from '@/lib/document-copy';

// "Agent edits to shared documents" (spec 5.7; plan Task M9): each person's
// own setting, M5's GET/PATCH /api/document-settings { agent_edit_mode }.

const SCOPE = 'org-1:user-a:session-a:0';

function markup(mode: string | undefined): string {
  const fallback = mode ? { [documentSettingsKey(SCOPE)!]: { agent_edit_mode: mode } } : {};
  return renderToStaticMarkup(createElement(SWRConfig, { value: { fallback, provider: () => new Map() } },
    createElement(AgentEditSetting, { scope: SCOPE })));
}

const ORDER = ['suggest_when_open', 'suggest', 'direct'] as const;

test('the setting is a radiogroup of three cards in the design\'s order, labels and descriptions from document-copy (U11)', () => {
  assert.deepEqual(AGENT_EDIT_MODE_OPTIONS.map((option) => [option.value, option.label]), ORDER.map((mode) => [mode, AGENT_EDIT_MODE_LABEL[mode]]));
  assert.deepEqual(ORDER.map((mode) => AGENT_EDIT_MODE_LABEL[mode]), ['Suggest when someone else is in the document', 'Always suggest first', 'Apply straight in']);
  const html = markup('suggest_when_open');
  assert.match(html, /<section[^>]*id="agent-edits"/);
  assert.match(html, /<h2[^>]*>Agent edits to shared documents<\/h2>/);
  assert.match(html, /When you ask Defty or another agent to change a document\./);
  assert.match(html, /Saying “just do it” or “suggest it” in a request overrides this for that request\. Drives that require suggestions, and workspaces on Conservative trust, always suggest\. Defty and the workspace&#x27;s agents also always suggest in documents and sheets that guests can open\./);
  assert.match(html, /<div role="radiogroup" aria-label="Agent edits to shared documents"/);
  // The three labels and descriptions, in order.
  let at = 0;
  for (const mode of ORDER) {
    for (const text of [AGENT_EDIT_MODE_LABEL[mode], AGENT_EDIT_MODE_DESCRIPTION[mode]]) {
      const found = html.indexOf(text, at);
      assert.ok(found >= at, `${mode}: "${text}" in order`);
      at = found + text.length;
    }
  }
  assert.equal(html.match(/Recommended/g)?.length, 1, '"Recommended" once');
  const badge = html.indexOf('Recommended');
  assert.ok(badge > html.indexOf(AGENT_EDIT_MODE_LABEL.suggest_when_open) && badge < html.indexOf(AGENT_EDIT_MODE_DESCRIPTION.suggest_when_open), 'on the first card');
  assert.doesNotMatch(html, /\(default\)/);
  assert.doesNotMatch(html, /<fieldset/);
  /** The radio inputs that are checked, by value. */
  const checked = (source: string) => (source.match(/<input[^>]*>/g) ?? []).filter((tag) => tag.includes('checked=""'))
    .map((tag) => /value="([^"]+)"/.exec(tag)?.[1]);
  assert.deepEqual(checked(html), ['suggest_when_open']);
  assert.deepEqual(checked(markup('direct')), ['direct']);
  const inputs = html.match(/<input[^>]*>/g) ?? [];
  assert.equal(inputs.length, 3);
  for (const tag of inputs) assert.match(tag, /name="agent_edit_mode"/);
});

test('while the setting loads: three 64 px skeleton cards and no choices', () => {
  const loading = markup(undefined);
  const skeletons = loading.match(/class="[^"]*\bskeleton\b[^"]*"/g) ?? [];
  assert.equal(skeletons.length, 3);
  for (const tag of skeletons) assert.match(tag, /\bh-16\b/);
  assert.doesNotMatch(loading, /role="radiogroup"/);
  assert.doesNotMatch(loading, /<input/);
});

test('choosing an option saves it with PATCH and answers the saved mode, or a message', async () => {
  const sent: Array<{ path: string; body: unknown }> = [];
  const ok = { patch: async (path: string, body: unknown) => { sent.push({ path, body }); return new Response(JSON.stringify({ agent_edit_mode: 'suggest' }), { status: 200 }); } };
  assert.deepEqual(await saveAgentEditMode(ok, 'suggest'), { ok: true, mode: 'suggest' });
  assert.deepEqual(sent, [{ path: '/api/document-settings', body: { agent_edit_mode: 'suggest' } }]);
  const inactive = { patch: async () => new Response(JSON.stringify({ error: 'x', code: 'ORG_MEMBERSHIP_INACTIVE' }), { status: 403 }) };
  assert.deepEqual(await saveAgentEditMode(inactive, 'direct'), { ok: false, message: 'Could not save the setting. Try again.' });
  const offline = { patch: async () => { throw new Error('offline'); } };
  assert.deepEqual(await saveAgentEditMode(offline, 'direct'), { ok: false, message: 'Could not save the setting. Try again.' });
});
