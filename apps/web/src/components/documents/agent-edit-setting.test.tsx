import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { AGENT_EDIT_MODE_OPTIONS, AgentEditSetting, saveAgentEditMode } from './agent-edit-setting';
import { documentSettingsKey } from './document-keys';

// "Agent edits to shared documents" (spec 5.7; plan Task M9): each person's
// own setting, M5's GET/PATCH /api/document-settings { agent_edit_mode }.

const SCOPE = 'org-1:user-a:session-a:0';

function markup(mode: string | undefined): string {
  const fallback = mode ? { [documentSettingsKey(SCOPE)!]: { agent_edit_mode: mode } } : {};
  return renderToStaticMarkup(createElement(SWRConfig, { value: { fallback, provider: () => new Map() } },
    createElement(AgentEditSetting, { scope: SCOPE })));
}

test('the setting\'s options read as the brief gives them, the default marked', () => {
  assert.deepEqual(AGENT_EDIT_MODE_OPTIONS.map((option) => [option.value, option.label]), [
    ['direct', 'Apply straight in'],
    ['suggest', 'Always suggest first'],
    ['suggest_when_open', 'Suggest only when someone else has the document open (default)'],
  ]);
  const html = markup('suggest_when_open');
  assert.match(html, /Agent edits to shared documents/);
  for (const option of AGENT_EDIT_MODE_OPTIONS) assert.ok(html.includes(option.label.replace(/'/g, '&#x27;')), option.label);
  /** The radio inputs that are checked, by value. */
  const checked = (source: string) => (source.match(/<input[^>]*>/g) ?? []).filter((tag) => tag.includes('checked=""'))
    .map((tag) => /value="([^"]+)"/.exec(tag)?.[1]);
  assert.deepEqual(checked(html), ['suggest_when_open']);
  assert.deepEqual(checked(markup('direct')), ['direct']);
  // Not loaded yet: nothing is checked and the choices wait.
  const loading = markup(undefined);
  assert.deepEqual(checked(loading), []);
  assert.match(loading, /<fieldset[^>]*disabled=""/);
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
