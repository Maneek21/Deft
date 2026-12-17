import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContextType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthContext } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { AgentActionCard, type AgentAction } from './agent-action-card';

const chat = {
  spaces: [{ id: 'space-42', name: 'design', type: 'channel' }],
  orgMembers: [{ id: 'member-42', name: 'Ari' }],
} as ContextType<typeof ChatContext>;

function renderCard(action: Omit<AgentAction, 'id'>, variant: 'review' | 'compact' = 'review') {
  return renderToStaticMarkup(
    <AuthContext.Provider value={{} as ContextType<typeof AuthContext>}>
      <ChatContext.Provider value={chat}>
        <AgentActionCard action={{ id: 'proposal', ...action }} variant={variant}
          onApprove={() => undefined} onReject={() => undefined} />
      </ChatContext.Provider>
    </AuthContext.Provider>,
  );
}

test('message approvals show the destination and full draft without raw routing parameters', () => {
  for (const variant of ['review', 'compact'] as const) {
    const html = renderCard({ action: 'send_message', params: {
      target: { space_id: 'space-42' }, resolved_space_id: 'space-42', content: 'Ready to review',
    } }, variant);
    assert.match(html, /wants to post in #design/);
    assert.match(html, /Ready to review/);
    assert.doesNotMatch(html, /space-42|space_id|selected space/);
  }
});

test('message approvals name a direct recipient even with a resolved chat ID', () => {
  const html = renderCard({ action: 'send_message', params: {
    target: { user_id: 'member-42' }, resolved_space_id: 'dm-42', content: 'Hello',
  } });
  assert.match(html, /wants to send a message to Ari/);
  assert.doesNotMatch(html, /member-42|dm-42|selected space/);
});

test('message approvals keep supplied names and handle unavailable or absent targets', () => {
  const message = (params: AgentAction['params']) => renderCard({ action: 'message_post', params: { content: 'Hello', ...params } });
  assert.match(message({ space_name: 'news' }), /wants to post in #news/);
  assert.match(message({ target: { user_name: 'Sam' }, resolved_space_id: 'dm-123' }), /wants to send a message to Sam/);
  assert.doesNotMatch(message({ space_id: 'unknown-42' }), /unknown-42|selected space|#design/);
  assert.match(message({}), /An agent wants to post</);
});

test('a failed capture names the failure and links to capture history without promising a retry', () => {
  const html = renderCard({ action: 'create_task', source: 'defty_capture', proposer: 'defty', params: {},
    approval_status: 'approved', error: 'Project unavailable' });
  assert.match(html, /Defty could not create a task\./);
  assert.match(html, /Project unavailable/);
  assert.match(html, /href="\/inbox\?lane=activity"/);
  assert.doesNotMatch(html, /wants to|retry|tab=captures|Task created/i);
});

test('a failed capture with no specific headline still reads as a sentence', () => {
  const html = renderCard({ action: 'task_update', source: 'defty_capture', proposer: 'defty', params: {}, status: 'failed' });
  assert.doesNotMatch(html, /wants to|could not run|retry/i);
  assert.match(html, /Defty could not update a task\./);
});

test('successful captures still open the created task and ordinary failures show the reason', () => {
  const success = renderCard({ action: 'create_task', source: 'defty_capture', proposer: 'defty', params: {},
    approval_status: 'approved', result: { task_id: 'task-1' } });
  assert.match(success, /Task created/);
  assert.match(success, /href="\/tasks\?task=task-1"/);
  const failure = renderCard({ action: 'create_task', params: {}, approval_status: 'approved', error: 'Project unavailable' });
  assert.match(failure, /Project unavailable/);
  assert.doesNotMatch(failure, /Task created|lane=activity/);
});
