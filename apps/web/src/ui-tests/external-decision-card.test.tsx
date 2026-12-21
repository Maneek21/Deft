// The card for a decision an agent waits for, drawn without a browser: what it
// is waiting for, who asked for it, and only the buttons this person may use.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContextType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AuthContext } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';

const decision = (extra: Partial<AgentAction> = {}): AgentAction => ({
  id: 'd1', action: 'external_decision', approval_status: 'pending', status: 'pending', approval_tier: 'full', created_at: new Date().toISOString(),
  params: { external_system: 'GitHub', external_operation: 'merge', target_ref: 'acme/web#412', summary: 'Merge the pricing page' },
  result: { state: 'accepted', expires_at: new Date(Date.now() + 3_600_000).toISOString() },
  proposer: 'employee', source: 'external_decision', employee_name: 'Robin', requested_by_name: 'Dana Smith', requested_by_viewer: false,
  viewer_can_approve: true, viewer_can_reject: true, ...extra,
});

function markup(action: AgentAction) {
  return renderToStaticMarkup(
    <AuthContext.Provider value={{} as unknown as ContextType<typeof AuthContext>}>
      <ChatContext.Provider value={{ spaces: [], orgMembers: [] } as unknown as ContextType<typeof ChatContext>}>
        <AgentActionCard action={action} variant="review" onApprove={() => undefined} onReject={() => undefined} />
      </ChatContext.Provider>
    </AuthContext.Provider>,
  );
}
const read = (html: string) => [...`>${html}<`.matchAll(/>([^<]+)</g)].map((found) => found[1]).join(' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((match) => read(match[1]!));

test('a new decision reads as waiting for a decision, not as accepted', () => {
  const said = read(markup(decision()));
  assert.match(said, /Waiting for a decision/);
  assert.doesNotMatch(said, /Accepted/);
  assert.doesNotMatch(read(markup(decision({ approval_status: 'approved', result: { state: 'authorized' } }))), /Accepted|Waiting for a decision/);
});

test('the card names the agent and who asked', () => {
  assert.match(read(markup(decision())), /Proposed by Robin, asked by Dana Smith/);
  assert.match(read(markup(decision({ requested_by_viewer: true }))), /Proposed by Robin, asked by you/);
  const unknown = read(markup(decision({ requested_by_name: null })));
  assert.match(unknown, /Proposed by Robin/);
  assert.doesNotMatch(unknown, /asked by/);
});

test('a button this person may not use is not shown', () => {
  assert.deepEqual(buttons(markup(decision())), ['Reject', 'Authorize']);
  assert.deepEqual(buttons(markup(decision({ viewer_can_approve: false }))), ['Reject']);
  const onlooker = markup(decision({ viewer_can_approve: false, viewer_can_reject: false }));
  assert.deepEqual(buttons(onlooker), []);
  assert.match(read(onlooker), /Waiting for review/);

  const reported = { approval_status: 'approved', status: 'approved', result: { state: 'reported', external_id: '412' } };
  assert.deepEqual(buttons(markup(decision({ ...reported, viewer_can_verify: true }))), ['Mark Verified']);
  assert.deepEqual(buttons(markup(decision({ ...reported, viewer_can_verify: false }))), []);
  assert.deepEqual(buttons(markup(decision(reported))), []);
});
