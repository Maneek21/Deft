import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
import { compileFunction } from 'node:vm';
import { transformSync } from 'esbuild';
import { act, createElement, Profiler } from 'react';

const require = createRequire(import.meta.url);
const { Window } = createRequire(new URL('../../../packages/doc-schema/package.json', import.meta.url))('happy-dom');
const window = new Window();
const { document } = window;
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = require('react-dom/client');
after(() => window.close());

// Render the real component with in-memory dependencies, including every API call.
function component(file, mocks) {
  const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  const { code } = transformSync(source, { loader: 'tsx', format: 'cjs', jsx: 'automatic' });
  const mod = { exports: {} };
  compileFunction(code, ['module', 'require'])(mod, (id) => {
    if (Object.hasOwn(mocks, id)) return mocks[id];
    if (id === 'react') return require('react');
    if (id === 'react/jsx-runtime') return require('react/jsx-runtime');
    if (id === 'lucide-react') return require('lucide-react');
    throw new Error(`Unexpected dependency in ${file}: ${id}`);
  });
  return mod.exports;
}

function mount(t) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  return root;
}

async function click(label, scope = document) {
  const button = [...scope.querySelectorAll('button')].find((b) => b.textContent.includes(label));
  assert.ok(button && !button.disabled, label);
  await act(() => button.click());
}

async function pendingAction(t, action, { agentOwner = false } = {}) {
  const people = ['Ari', 'Bea', 'Cal'].map((name) => ({
    id: name, name, role: 'member', kind: 'human', is_active: true, lifecycle_status: 'active',
    stats: { active_mcp_tokens: 0, active_oauth_grants: 0 }, expertise_tags: [],
  }));
  const invite = { id: 'invite', status: 'pending', email: 'guest@example.test', user_id: agentOwner ? 'Bea' : null };
  const deletes = [];
  const details = [];
  const ok = (body) => ({ ok: true, json: async () => body });
  const pending = Promise.withResolvers();
  let finished = false;
  const api = {
    async get(path) {
      if (path === '/api/members/directory') return ok({
        members: people.filter((p) => !(finished && action === 'Remove' && p.id === 'Bea')),
        invites: finished ? [] : [invite], summary: {},
      });
      if (path === '/api/members/seats') return ok({ hosted: false });
      if (path === '/api/members/Bea/offboarding-preview') return ok({
        revoke_now: { agents: agentOwner ? [{ id: 'robin', name: 'Robin' }] : [], active_mcp_tokens: 0, active_api_keys: 0 },
        needs_reassignment: {}, counts: { primary_open_tasks: 0, led_projects: 0, led_teams: 0 },
      });
      const member = people.find((p) => path === `/api/members/${p.id}/detail`);
      assert.ok(member, path);
      details.push(member.id);
      return ok({ member, spaces: [], open_tasks: [], mcp_tokens: [], oauth_grants: [],
        pending_invites: member.id === 'Bea' && !finished ? [invite] : [] });
    },
    async delete(path) {
      deletes.push(path);
      assert.equal(path, action === 'Remove' ? '/api/members/Bea' : '/api/members/invites/invite');
      await pending.promise;
      finished = true;
      return ok({});
    },
  };
  const { default: MembersPage } = component('app/(app)/settings/members/page.tsx', {
    '@/lib/api': { api }, '@/lib/copy-text': {},
    '@/components/confirm-dialog': agentOwner ? component('components/confirm-dialog.tsx', {
      './overlay-primitives': {
        AppDialog: ({ open, title, description, children, footer }) => open
          ? createElement('div', { role: 'dialog' }, createElement('h2', null, title), description, children, footer)
          : null,
      },
    }) : () => assert.fail('No agents should need pausing for these members'),
    '@/lib/auth-context': { useAuth: () => ({ user: { id: 'viewer', role: 'owner' } }) },
    '@/lib/bulk-invite': {},
    '@/lib/buy-seats': {}, '@/components/bulk-invite-panel': {}, './personal-drive-note': {},
    './general-guests-notice': { GeneralGuestsNotice: () => null }, './leading-guests-notice': { LeadingGuestsNotice: () => null },
    '@/components/person-avatar': { PersonAvatar: () => null }, '@/components/ai-badge': { AIBadge: () => null },
    '@/hooks/use-agent-states': { useAgentStates: () => new Map(), useOthersPersonalAgents: () => new Map() }, '@/lib/agent-state': { currentAgentState: () => null },
    '@/lib/settings-request': component('lib/settings-request.ts', {}), '@/components/load-failed': { LoadFailed: () => null },
    '@/lib/people-selection': component('lib/people-selection.ts', {}),
    '@/lib/member-identity': component('lib/member-identity.ts', {}),
    '@/lib/time-zones': component('lib/time-zones.ts', {}),
  });
  const root = mount(t);
  await act(() => root.render(createElement(MembersPage)));
  await click('Bea');
  await click(action);
  if (action === 'Remove') await click('Confirm remove');
  if (action === 'Revoke' && agentOwner) {
    const dialog = () => document.querySelector('[role="dialog"]');
    assert.equal(dialog()?.querySelector('h2')?.textContent, 'Revoke the invite for guest@example.test?');
    assert.match(dialog().textContent, /Robin will pause\./);
    assert.deepEqual(deletes, []);
    await click('Cancel', dialog());
    assert.equal(dialog(), null);
    assert.deepEqual(deletes, []);
    assert.equal(shown(), 'Bea');
    await click('Revoke');
    assert.deepEqual(deletes, []);
    await click('Confirm', dialog());
    assert.equal(dialog(), null);
  }
  assert.equal(deletes.length, 1);
  return async () => {
    const before = details.length;
    await act(() => pending.resolve());
    assert.ok(finished);
    return details.slice(before);
  };
}

const shown = () => document.querySelector('aside h3')?.textContent;
for (const action of ['Revoke', 'Remove']) {
  test(`${action} keeps a member selected while the action was pending`, async (t) => {
    const finish = await pendingAction(t, action);
    await click('Cal');
    assert.equal(shown(), 'Cal');
    const requests = await finish();
    assert.equal(shown(), 'Cal');
    assert.deepEqual(requests, []);
  });
}

test('Revoking an agent owner invite waits for confirmation and cancel leaves the invite intact', async (t) => {
  const finish = await pendingAction(t, 'Revoke', { agentOwner: true });
  assert.deepEqual(await finish(), ['Bea']);
  assert.equal(shown(), 'Bea');
});

test('Revoke refreshes the selected member when the selection stays put', async (t) => {
  const finish = await pendingAction(t, 'Revoke');
  assert.deepEqual(await finish(), ['Bea']);
  assert.equal(shown(), 'Bea');
});

test('Remove selects the first remaining member when the selection stays put', async (t) => {
  const finish = await pendingAction(t, 'Remove');
  assert.deepEqual(await finish(), ['Ari']);
  assert.equal(shown(), 'Ari');
});

test('Report a problem keeps typing but opens with no previous text on the first render', async (t) => {
  const { ReportProblemDialog } = component('components/report-problem-dialog.tsx', {
    './overlay-primitives': { AppDialog: ({ open = true, children }) => open ? children : null },
    '@/lib/api': {}, '@/lib/error-telemetry': {},
  });
  const root = mount(t);
  const field = () => document.querySelector('textarea');
  const values = [];
  // Observe each commit before passive effects can hide stale text.
  const onRender = () => values.push(field()?.value);
  const render = (open) => act(() => root.render(createElement(Profiler, { id: 'report', onRender },
    createElement(ReportProblemDialog, { open, onClose() {} }))));
  await render(true);
  const input = field();
  await act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, 'The calendar is empty.');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await render(true);
  assert.equal(field().value, 'The calendar is empty.');
  await render(false);
  assert.equal(field(), null);
  values.length = 0;
  await render(true);
  assert.equal(values[0], '');
});
