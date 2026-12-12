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
    assert.match(html, /Post to #design/);
    assert.match(html, /Ready to review/);
    assert.doesNotMatch(html, /space-42|space_id|selected space/);
  }
});

test('message approvals name a direct recipient even with a resolved chat ID', () => {
  const html = renderCard({ action: 'send_message', params: {
    target: { user_id: 'member-42' }, resolved_space_id: 'dm-42', content: 'Hello',
  } });
  assert.match(html, /Post to Ari/);
  assert.doesNotMatch(html, /member-42|dm-42|selected space/);
});

test('message approvals keep supplied names and handle unavailable or absent targets', () => {
  const message = (params: AgentAction['params']) => renderCard({ action: 'message_post', params: { content: 'Hello', ...params } });
  assert.match(message({ space_name: 'news' }), /Post to #news/);
  assert.match(message({ target: { user_name: 'Sam' }, resolved_space_id: 'dm-123' }), /Post to Sam/);
  assert.doesNotMatch(message({ space_id: 'unknown-42' }), /unknown-42|selected space|#design/);
  assert.match(message({}), /Post to chat/);
});
