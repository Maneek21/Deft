'use client';

import { useMemo, useState, type ContextType } from 'react';
import { createRoot } from 'react-dom/client';
import ChatPage from '@/app/(app)/chat/page';
import { ChatContext } from '@/lib/chat-context';
import { clearSessionLocalData } from '@/lib/session-local-data';
import { SPACES } from './deft-chat-fixtures';

type ChatContextValue = ContextType<typeof ChatContext>;
type ThreadMessage = ChatContextValue['threadMessage'];

/** Real chat page with the layout's chat-state provider and network/socket boundaries. */
function Harness() {
  const [threadMessage, setThreadMessage] = useState<ThreadMessage>(null);
  const [activeSpaceId, setActiveSpaceId] = useState<string | null>('s1');

  const value = useMemo<ChatContextValue>(() => ({
    spaces: SPACES,
    activeSpaceId,
    setActiveSpaceId,
    syncActiveSpaceIdFromUrl: setActiveSpaceId,
    presence: new Map(),
    threadMessage,
    setThreadMessage,
    unreadCounts: new Map(),
    mentionCounts: new Map(),
    markSpaceRead: () => {},
    refreshSpaces: () => {},
    orgMembers: [],
    openDmWith: async () => false,
    startHuddle: async () => {},
    joinHuddleBySpace: async () => {},
    huddleSpaceId: null,
    huddleBusy: false,
    huddleError: null,
    clearHuddleError: () => {},
    activeHuddles: new Map(),
  }), [activeSpaceId, threadMessage]);

  return (
    <ChatContext.Provider value={value}>
      <ChatPage />
    </ChatContext.Provider>
  );
}

if (typeof window !== 'undefined') {
  localStorage.setItem('deft-access-token', 'mounted-test-token');
  let root: ReturnType<typeof createRoot>;
  if ((window as { __deftOnDocument?: boolean }).__deftOnDocument) {
    // As Next does: React owns the whole document and listens on it.
    const css = Array.from(document.querySelectorAll('style'), (style) => style.textContent).join('\n');
    root = createRoot(document);
    root.render(<html lang="en"><head><style dangerouslySetInnerHTML={{ __html: css }} /></head><body><div id="root"><Harness /></div></body></html>);
  } else {
    root = createRoot(document.getElementById('root')!);
    root.render(<Harness />);
  }
  // As going to another page of the app does, and coming back.
  Object.assign(window, {
    __deftLeaveChat: () => root.unmount(),
    __deftEndSession: () => clearSessionLocalData(),
    __deftBackToChat: () => { root = createRoot(document.getElementById('root')!); root.render(<Harness />); },
  });
}
