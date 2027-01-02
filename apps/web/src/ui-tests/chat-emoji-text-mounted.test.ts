import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Mounted browser tests for composer :shortcode: insertion and safe inline custom emoji rendering.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const VALID_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const VALID_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const FOX_V1_UUID = '11111111-1111-4111-8111-111111111111';
const FOX_V2_UUID = '22222222-2222-4222-8222-222222222222';
const PARROT_UUID = '33333333-3333-4333-8333-333333333333';
const PARROT_SHORT_UUID = '44444444-4444-4444-8444-444444444444';
const MEMBER_AVATAR_URL = `/api/avatars/u-member/${'a'.repeat(64)}`;

const FOX_V1 = { id: 'ce-fox-v1', name: 'party_fox', image_url: `/api/files/emoji/${FOX_V1_UUID}.png`, uploaded_by: 'u-other' };
const FOX_V2 = { id: 'ce-fox-v2', name: 'party_fox', image_url: `/api/files/emoji/${FOX_V2_UUID}.png`, uploaded_by: 'u-member' };
const PARROT = { id: 'ce-parrot', name: 'own_parrot', image_url: `/api/files/emoji/${PARROT_UUID}.png`, uploaded_by: 'u-member' };
const PARROT_SHORT = { id: 'ce-parrot-short', name: 'parrot', image_url: `/api/files/emoji/${PARROT_SHORT_UUID}.png`, uploaded_by: 'u-member' };

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, fill, ...rest }) { return createElement('img', rest); }",
  'next/dynamic': 'export default function dynamic() { return function Dynamic() { return null; }; }',
};

const HARNESS = `
import React, { StrictMode, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthContext } from './src/lib/auth-context';
import { ChatContext } from './src/lib/chat-context';
import {
  setActiveSessionCacheScope,
  setActiveSessionRole,
} from './src/lib/session-cache';
import { clearSessionLocalData } from './src/lib/session-local-data';
import { messageSender } from './src/lib/message-sender';
import { decorateSpaceChatHtml } from './src/lib/chat-links';
import { parseCustomEmojiToken, useCustomEmoji } from './src/hooks/use-custom-emoji';
import { CustomEmojiReaction } from './src/components/custom-emoji';
import { RichComposer } from './src/components/rich-composer';
import { NativeMentionContent } from './src/components/native-mention-content';
import { NativeMentionMarkdown } from './src/components/native-mention-markdown';
import { SpaceChat } from './src/components/space-chat';
import { ThreadMessageContent, ThreadPanel } from './src/components/thread-panel';
import { MESSAGE_TEXT } from './src/components/message-text';
import {
  CUSTOM_SHORTCODE_RE,
  InlineCustomEmoji,
  MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
  buildCustomEmojiByName,
  findPlainUrlRanges,
  getDocumentCustomEmojiCopyListenerCount,
  handleCustomEmojiCopy,
  hasCustomShortcodeCandidate,
  isEligibleCustomEmojiMessage,
  renderCustomEmojiChildren,
  serializeFragmentPlainText,
  splitCustomEmojiText,
  useDocumentCustomEmojiCopy,
} from './src/components/chat-emoji-text';

window.__emojiTextHelpers = {
  CUSTOM_SHORTCODE_RE,
  MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
  findPlainUrlRanges,
  getDocumentCustomEmojiCopyListenerCount,
  hasCustomShortcodeCandidate,
  buildCustomEmojiByName,
  splitCustomEmojiText,
  isEligibleCustomEmojiMessage,
  handleCustomEmojiCopy,
  serializeFragmentPlainText,
};

function makeToken(userId, orgId, sid) {
  return 'h.' + btoa(JSON.stringify({ id: userId, org_id: orgId, sid })) + '.s';
}

function ChatSurface({ roomKey, messages, reactions, showComposer, composerCustomEmoji, showDirectChildren, showInlineLink, onSent }) {
  useDocumentCustomEmojiCopy();
  const deftyUserId = 'u-defty';
  const hasCustomReaction = useMemo(
    () => reactions.some((r) => parseCustomEmojiToken(r.emoji) !== null),
    [reactions],
  );
  const hasCustomShortcode = useMemo(
    () =>
      messages.some(
        (m) =>
          isEligibleCustomEmojiMessage(m, messageSender(m, deftyUserId)) &&
          hasCustomShortcodeCandidate(m.content),
      ),
    [messages],
  );
  const { byId, items, canUse, sessionCacheScope, role } = useCustomEmoji({
    enabled: hasCustomReaction || hasCustomShortcode || Boolean(showInlineLink),
  });
  const customEmojiContext = useMemo(
    () =>
      canUse && sessionCacheScope && items.length > 0
        ? {
            byName: buildCustomEmojiByName(items),
            sessionScope: sessionCacheScope,
            role,
          }
        : null,
    [canUse, sessionCacheScope, items, role],
  );
  const none = () => {};

  return (
    <div data-room-key={roomKey} style={{ fontSize: '16px', lineHeight: '24px' }}>
      <div data-testid="messages">
        {messages.map((msg) => {
          const sender = messageSender(msg, deftyUserId);
          const eligible = isEligibleCustomEmojiMessage(msg, sender) ? customEmojiContext : null;
          const htmlInput = msg.decorate ? decorateSpaceChatHtml(msg.content, true) : msg.content;
          return (
            <article key={msg.id} data-msg-id={msg.id} className={msg.useMessageText ? MESSAGE_TEXT : undefined} style={msg.useMessageText ? undefined : { fontSize: '16px', lineHeight: '24px' }}>
              {msg.mode === 'plain-html' ? (
                <span className="message-content" dangerouslySetInnerHTML={{ __html: htmlInput }} />
              ) : msg.mode === 'html' ? (
                <NativeMentionContent className={msg.useMessageText ? 'message-content' : undefined} html={htmlInput} customEmoji={eligible} />
              ) : msg.mode === 'markdown' ? (
                <div className={msg.useMessageText ? 'message-content' : undefined}>
                  <NativeMentionMarkdown content={msg.content} chat linkifyTasks broadcasts asTyped={msg.asTyped !== false} customEmoji={eligible} />
                </div>
              ) : (
                <ThreadMessageContent
                  content={msg.content}
                  metadata={msg.metadata}
                  asTyped={sender.kind === 'human'}
                  fromDefty={sender.isDefty}
                  customEmoji={msg.forceContext ? customEmojiContext : eligible}
                />
              )}
            </article>
          );
        })}
      </div>

      {reactions.length > 0 && (
        <div data-testid="reactions" className="mt-2 flex gap-1.5">
          {reactions.map((r) => (
            <button
              key={r.emoji}
              type="button"
              className="deft-chip"
              data-reaction-token={r.emoji}
              onClick={() => {
                window.__reactionClicks = [...(window.__reactionClicks || []), r.emoji];
              }}
            >
              <CustomEmojiReaction token={r.emoji} customById={byId} size={18} sessionScope={sessionCacheScope} role={role} />
              <span>{r.count}</span>
            </button>
          ))}
        </div>
      )}

      {showInlineLink && customEmojiContext && customEmojiContext.byName.get('party_fox') && (
        <div data-testid="inline-link-wrap" className="mt-2">
          <a
            data-testid="inline-emoji-link"
            href="#inline-link-target"
            onClick={(e) => {
              e.preventDefault();
              window.__inlineLinkEvents = [
                ...(window.__inlineLinkEvents || []),
                { type: 'click', targetTag: e.target instanceof Element ? e.target.tagName.toLowerCase() : '' },
              ];
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              window.__inlineLinkEvents = [
                ...(window.__inlineLinkEvents || []),
                { type: 'contextmenu', targetTag: e.target instanceof Element ? e.target.tagName.toLowerCase() : '' },
              ];
            }}
          >
            Link <InlineCustomEmoji emoji={customEmojiContext.byName.get('party_fox')} context={customEmojiContext} /> end
          </a>
        </div>
      )}

      {showDirectChildren && (
        <div data-testid="direct-children">
          {renderCustomEmojiChildren(
            <>
              <span data-mention-id="u1">{':party_fox:'.repeat(10)}</span>
              <span data-mention-name="">{':party_fox:'.repeat(10)}</span>
              <span data-deft-display="mention">@user :party_fox:</span>
              <span data-deft-ref-kind="person">@ref :party_fox:</span>
              <code>:party_fox:</code>
              <a href="https://example.test">:party_fox:</a>
              <blockquote>:party_fox:</blockquote>
              <span>Direct {':party_fox:'.repeat(24)}</span>
            </>,
            customEmojiContext,
          )}
        </div>
      )}

      {showComposer && (
        <div data-testid="composer-wrap" className="mt-4">
          <RichComposer
            spaceId="space-1"
            placeholder="Message #launch"
            draftKey={null}
            enableCustomEmoji={composerCustomEmoji}
            pendingFiles={[]}
            onRemovePendingFile={none}
            onFileSelect={none}
            onPaste={none}
            uploading={false}
            uploadProgress={0}
            onSend={async (html, text, turn) => {
              await turn.come();
              onSent({ html, text });
            }}
          />
        </div>
      )}
    </div>
  );
}

function RealChatSurface({ activeSurface, activeSpaceId, roomMountKey, roomThreadLies, threadOpen, activeThreadParent }) {
  const [threadMessage, setThreadMessage] = useState(activeThreadParent ?? null);
  const allSpaces = useMemo(() => {
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11'];
    if (!ids.includes(activeSpaceId)) ids.push(activeSpaceId);
    return ids.map((id) => ({
      id,
      name: id === 's1' ? 'launch' : 'room-' + id,
      type: 'public',
      is_member: true,
      can_rename: false,
    }));
  }, [activeSpaceId]);
  const chatValue = useMemo(() => ({
    spaces: allSpaces,
    activeSpaceId,
    setActiveSpaceId: () => {},
    syncActiveSpaceIdFromUrl: () => {},
    presence: new Map(),
    threadMessage,
    setThreadMessage,
    unreadCounts: new Map(),
    mentionCounts: new Map(),
    markSpaceRead: () => {},
    refreshSpaces: () => {},
    orgMembers: [{ id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', avatar_url: null, kind: 'human' }],
    openDmWith: async () => false,
    startHuddle: async () => {},
    joinHuddleBySpace: async () => {},
    huddleSpaceId: null,
    huddleBusy: false,
    huddleError: null,
    clearHuddleError: () => {},
    activeHuddles: new Map(),
  }), [allSpaces, activeSpaceId, threadMessage]);

  const spaceName = activeSpaceId === 's1' ? 'launch' : 'room-' + activeSpaceId;

  return (
    <ChatContext.Provider value={chatValue}>
      {activeSurface === 'room' ? (
        <div data-testid="real-room" style={{ height: 800, display: 'flex', flexDirection: 'column' }}>
          <SpaceChat key={roomMountKey} spaceId={activeSpaceId} spaceName={spaceName} spaceType="public" />
        </div>
      ) : activeSurface === 'room-and-thread' ? (
        <div data-testid="real-room-and-thread" style={{ height: 800, display: 'flex', gap: 16 }}>
          <div data-testid="real-room" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <SpaceChat
              key={roomMountKey}
              spaceId={activeSpaceId}
              spaceName={spaceName}
              spaceType="public"
              threadLies={roomThreadLies}
            />
          </div>
          {threadOpen && activeThreadParent && (
            <div data-testid="real-thread" style={{ width: 420, display: 'flex' }}>
              <ThreadPanel
                parentMessage={activeThreadParent}
                spaceId={activeSpaceId}
                spaceName={spaceName}
                isDm={false}
                broadcasts
                onClose={() => {}}
              />
            </div>
          )}
        </div>
      ) : (
        <div data-testid="real-thread" style={{ height: 800, display: 'flex' }}>
          <ThreadPanel
            parentMessage={activeThreadParent}
            spaceId={activeSpaceId}
            spaceName={spaceName}
            isDm={false}
            broadcasts
            onClose={() => {}}
          />
        </div>
      )}
    </ChatContext.Provider>
  );
}

function Harness() {
  const initial = window.__initConfig || {};
  const [auth, setAuth] = useState(() => {
    const scope = initial.scope ?? 'org-1:u-member:s1:1';
    const user = initial.user ?? { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' };
    setActiveSessionCacheScope(scope);
    setActiveSessionRole(user?.role ?? null);
    if (scope && user?.id) {
      localStorage.setItem('deft-access-token', makeToken(user.id, initial.orgId || 'org-1', scope));
    }
    return {
      user,
      org: { id: initial.orgId || 'org-1', name: 'Deft', slug: 'deft', defty_user_id: 'u-defty' },
      paused: null,
      loading: false,
      sessionCacheScope: scope,
      login: async () => {},
      verifyTwoStep: async () => {},
      signup: async () => {},
      logout: async () => {},
      replaceUser: () => {},
      refreshUser: async () => {},
      updateOrg: () => {},
      sessionTicket: () => ({ generation: 0, identity: null }),
      adoptSession: () => true,
    };
  });
  const [roomKey, setRoomKey] = useState(initial.roomKey ?? 'space-1');
  const [surface, setSurface] = useState(initial.surface ?? 'synthetic');
  const [realSpaceId, setRealSpaceId] = useState(initial.spaceId ?? 's1');
  const [realRoomMountKey, setRealRoomMountKey] = useState(0);
  const [roomThreadLies, setRoomThreadLies] = useState(initial.roomThreadLies ?? 'beside');
  const [showThread, setShowThread] = useState(
    initial.surface === 'thread' || initial.surface === 'room-and-thread',
  );
  const [threadParent, setThreadParent] = useState(initial.threadParent ?? null);
  const [messages, setMessages] = useState(initial.messages ?? []);
  const [reactions, setReactions] = useState(initial.reactions ?? []);
  const [sent, setSent] = useState([]);
  const authRef = useRef(auth);
  authRef.current = auth;

  window.__harness = {
    setAuthState(next) {
      const current = authRef.current;
      const nextScope = next.sessionCacheScope !== undefined ? next.sessionCacheScope : current.sessionCacheScope;
      const nextUser = next.user !== undefined ? next.user : current.user;
      setActiveSessionCacheScope(nextScope);
      setActiveSessionRole(nextUser?.role ?? null);
      if (nextScope && nextUser?.id) {
        localStorage.setItem('deft-access-token', makeToken(nextUser.id, next.orgId || 'org-1', nextScope));
      } else if (!nextScope) {
        localStorage.removeItem('deft-access-token');
      }
      setAuth((prev) => ({
        ...prev,
        ...(next.user !== undefined ? { user: next.user } : {}),
        ...(next.sessionCacheScope !== undefined ? { sessionCacheScope: next.sessionCacheScope } : {}),
      }));
    },
    endSession() {
      clearSessionLocalData();
    },
    setRoomKey(next) {
      setRoomKey(next);
    },
    setSurface(next) {
      setSurface(next);
    },
    setRealSpace(nextSpaceId, remount = false) {
      setRealSpaceId(nextSpaceId);
      if (remount) {
        setRealRoomMountKey((n) => n + 1);
      }
    },
    setShowThread(next, parent) {
      if (parent !== undefined) {
        setThreadParent(parent);
      }
      setShowThread(Boolean(next));
    },
    setRoomThreadLies(next) {
      setRoomThreadLies(next);
    },
    setMessages(next) {
      setMessages(next);
    },
    setReactions(next) {
      setReactions(next);
    },
  };

  return (
    <AuthContext.Provider value={auth}>
      <main data-ready style={{ position: 'relative', minHeight: 844, padding: 16 }}>
        {initial.pageTitle && (
          <h1 data-testid="page-title" style={{ fontSize: '20px', fontWeight: 600, marginBottom: 12 }}>
            {initial.pageTitle}
          </h1>
        )}
        {surface === 'none' ? (
          <div data-testid="left-chat">Settings</div>
        ) : surface === 'room' || surface === 'thread' || surface === 'room-and-thread' ? (
          <RealChatSurface
            activeSurface={surface}
            activeSpaceId={realSpaceId}
            roomMountKey={realRoomMountKey}
            roomThreadLies={roomThreadLies}
            threadOpen={showThread}
            activeThreadParent={threadParent}
          />
        ) : (
          <ChatSurface
            key={roomKey}
            roomKey={roomKey}
            messages={messages}
            reactions={reactions}
            showComposer={Boolean(initial.showComposer)}
            composerCustomEmoji={initial.composerCustomEmoji !== false}
            showDirectChildren={Boolean(initial.showDirectChildren)}
            showInlineLink={Boolean(initial.showInlineLink)}
            onSent={(entry) => setSent((prev) => [...prev, entry])}
          />
        )}
        <output id="sent">{JSON.stringify(sent)}</output>
      </main>
    </AuthContext.Provider>
  );
}

const rootEl = window.__initConfig?.strictMode ? <StrictMode><Harness /></StrictMode> : <Harness />;
const reactRoot = createRoot(document.getElementById('root'));
window.__unmountRoot = () => reactRoot.unmount();
reactRoot.render(rootEl);
`;

const SPY_INIT_SCRIPT = `
(() => {
  const fetches = [];
  const abortedFetches = [];
  const createdUrls = [];
  const revokedUrls = [];
  const copyEvents = [];
  const pasteEvents = [];
  const documentCopyAdds = [];
  const documentCopyRemoves = [];
  let unavailableAppearances = 0;
  const origDocAdd = Document.prototype.addEventListener;
  const origDocRemove = Document.prototype.removeEventListener;
  Document.prototype.addEventListener = function(type, listener, options) {
    if (this === document && type === 'copy') {
      const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
      documentCopyAdds.push({ capture });
    }
    return origDocAdd.apply(this, arguments);
  };
  Document.prototype.removeEventListener = function(type, listener, options) {
    if (this === document && type === 'copy') {
      const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
      documentCopyRemoves.push({ capture });
    }
    return origDocRemove.apply(this, arguments);
  };
  window.addEventListener('copy', (e) => {
    copyEvents.push({ defaultPrevented: e.defaultPrevented });
  });
  window.addEventListener('paste', (e) => {
    pasteEvents.push({
      plain: e.clipboardData ? e.clipboardData.getData('text/plain') : '',
      html: e.clipboardData ? e.clipboardData.getData('text/html') : '',
    });
  }, true);
  const recordUnavailable = (node) => {
    if (!(node instanceof Element)) return;
    if (node.getAttribute('aria-label') === 'Unavailable emoji') unavailableAppearances += 1;
    unavailableAppearances += node.querySelectorAll('[aria-label="Unavailable emoji"]').length;
  };
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes') {
        if (m.target instanceof Element && m.target.getAttribute('aria-label') === 'Unavailable emoji') unavailableAppearances += 1;
      } else {
        for (const added of m.addedNodes) recordUnavailable(added);
      }
    }
  });
  const startObserving = () => {
    if (document.documentElement) observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] });
  };
  if (document.documentElement) startObserving();
  else document.addEventListener('DOMContentLoaded', startObserving, { once: true });
  window.__spies = {
    fetches,
    abortedFetches,
    createdUrls,
    revokedUrls,
    copyEvents,
    pasteEvents,
    documentCopyAdds,
    documentCopyRemoves,
    getUnavailableAppearances: () => unavailableAppearances,
  };

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    const signal = init?.signal || (input instanceof Request ? input.signal : undefined);
    if (signal) {
      if (signal.aborted) abortedFetches.push(url);
      else signal.addEventListener('abort', () => abortedFetches.push(url), { once: true });
    }
    fetches.push({
      url,
      method,
      cache: init?.cache ?? null,
      auth: headers.get('authorization'),
    });
    return origFetch(input, init);
  };

  const origCreate = URL.createObjectURL.bind(URL);
  const origRevoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (obj) => {
    const url = origCreate(obj);
    createdUrls.push(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    revokedUrls.push(url);
    return origRevoke(url);
  };

  window.__blurFocusedComposerOutside = (...nodes) => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    if (!active.closest('.deft-composer-editor')) return;
    const targetsComposer = nodes.some((node) => {
      if (!node) return false;
      const el = node instanceof Element ? node : node.parentElement;
      return Boolean(el && el.closest('.deft-composer-editor'));
    });
    if (!targetsComposer) {
      active.blur();
    }
  };
})();
`;

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitWithPausedClockSteps<T>(
  page: any,
  promise: Promise<T>,
  label: string,
  {
    stepMs = 20,
    maxFakeMs = 500,
    maxRealMs = 15_000,
    pollDelayMs = 20,
  }: {
    stepMs?: number;
    maxFakeMs?: number;
    maxRealMs?: number;
    pollDelayMs?: number;
  } = {},
): Promise<T> {
  let settled = false;
  let result!: T;
  let failure: unknown;
  let failed = false;
  const wrapped = promise.then(
    (value) => {
      settled = true;
      result = value;
    },
    (error: unknown) => {
      settled = true;
      failed = true;
      failure = error;
    },
  );

  const deadline = Date.now() + maxRealMs;
  let fakeAdvanced = 0;

  while (!settled) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        `Timed out after ${maxRealMs}ms real time (${fakeAdvanced}ms fake time) waiting for ${label}`,
      );
    }
    if (fakeAdvanced < maxFakeMs) {
      const delta = Math.min(stepMs, maxFakeMs - fakeAdvanced);
      await withTimeout(
        page.clock.runFor(delta),
        `${label} (clock.runFor(${delta}) after ${fakeAdvanced}ms fake time)`,
        remainingMs,
      );
      fakeAdvanced += delta;
    }
    if (settled) {
      break;
    }
    const sleepRemainingMs = deadline - Date.now();
    if (sleepRemainingMs <= 0) {
      throw new Error(
        `Timed out after ${maxRealMs}ms real time (${fakeAdvanced}ms fake time) waiting for ${label}`,
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await withTimeout(
        Promise.race([
          wrapped,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.min(pollDelayMs, sleepRemainingMs));
          }),
        ]),
        `${label} (poll sleep after ${fakeAdvanced}ms fake time)`,
        sleepRemainingMs,
      );
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  if (failed) {
    throw failure;
  }
  return result;
}

function evalBounded<R>(page: any, fn: () => R | Promise<R>): Promise<R>;
function evalBounded<R, A>(page: any, fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
function evalBounded<R, A>(page: any, fn: (arg?: A) => R | Promise<R>, arg?: A): Promise<R> {
  return withTimeout(
    arg === undefined ? page.evaluate(fn) : page.evaluate(fn, arg),
    'page.evaluate',
    15_000,
  );
}

const keyType = (page: any, text: string) => withTimeout(page.keyboard.type(text), `keyboard.type(${text})`, 15_000);
const keyPress = (page: any, key: string) => withTimeout(page.keyboard.press(key), `keyboard.press(${key})`, 15_000);
const countBounded = (locator: any) => withTimeout<number>(locator.count(), 'locator.count', 15_000);
const textContentBounded = (locator: any) => withTimeout<string | null>(locator.textContent(), 'locator.textContent', 15_000);
const fulfillBounded = (route: any, opts: Record<string, unknown>) =>
  withTimeout(route.fulfill(opts), 'route.fulfill', 15_000).catch(() => {});
const abortBounded = (route: any, errorCode?: string) =>
  withTimeout(errorCode ? route.abort(errorCode) : route.abort(), 'route.abort', 15_000).catch(() => {});
const wrapRoute = (route: any) => new Proxy(route, {
  get(target, prop, receiver) {
    if (prop === 'fulfill') return (opts: Record<string, unknown>) => fulfillBounded(target, opts);
    if (prop === 'abort') return (errorCode?: string) => abortBounded(target, errorCode);
    const value = Reflect.get(target, prop, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

async function waitForFrames(page: any): Promise<void> {
  await evalBounded(
    page,
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

let browser: any;
let css = '';
let js = '';
let cldrJson = '';

before(async () => {
  css = await withTimeout(
    appStyles([
      'src/components/chat-emoji-text.tsx',
      'src/components/custom-emoji.tsx',
      'src/components/custom-emoji-manager.tsx',
      'src/components/emoji-picker.tsx',
      'src/components/rich-composer.tsx',
      'src/components/native-mention-content.tsx',
      'src/components/native-mention-markdown.tsx',
      'src/components/message-text.ts',
      'src/components/space-chat.tsx',
      'src/components/thread-panel.tsx',
      'src/components/editor',
      'src/components/task-autocomplete.tsx',
      'src/components/mention-autocomplete.tsx',
    ]),
    'appStyles',
    30_000,
  );
  cldrJson = readFileSync(path.join(web, 'public/emoji/cldr-en-v1.json'), 'utf8');
  const extraNodePaths = process.env.NODE_PATH
    ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean)
    : undefined;
  const result = await withTimeout<any>(
    build({
      stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      logLevel: 'silent',
      loader: { '.css': 'empty' },
      banner: { js: 'var process = { env: {} };' },
      ...(extraNodePaths && extraNodePaths.length > 0 ? { nodePaths: extraNodePaths } : {}),
      alias: {
        'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
        '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
        '@': path.join(web, 'src'),
      },
      plugins: [{
        name: 'next-stubs',
        setup(b: any) {
          b.onResolve({ filter: /^next\/(link|image|dynamic)$/ }, (args: { path: string }) => ({ path: args.path, namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: { path: string }) => ({
            loader: 'js',
            resolveDir: web,
            contents: NEXT_STUBS[args.path]!,
          }));
        },
      }],
      define: {
        'process.env.NODE_ENV': '"test"',
        'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
      },
    }),
    'esbuild',
    30_000,
  );
  js = result.outputFiles.find((output: { path: string }) => !output.path.endsWith('.css')).text;
  browser = await withTimeout(
    chromium.launch({
      headless: true,
      ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
    }),
    'chromium.launch',
    30_000,
  );
});

after(async () => {
  if (browser) await withTimeout(browser.close(), 'browser.close', 10_000).catch(() => {});
});

type MountOptions = {
  viewport?: { width: number; height: number };
  initConfig?: Record<string, unknown>;
  onApiRoute?: (route: any, url: URL) => void | Promise<void>;
  useClock?: boolean;
};

async function mountPage(t: TestContext, options: MountOptions = {}) {
  const context = await withTimeout<any>(
    browser.newContext({
      viewport: options.viewport ?? { width: 1200, height: 844 },
      reducedMotion: 'reduce',
    }),
    'browser.newContext',
    15_000,
  );
  t.after(async () => { await withTimeout(context.close(), 'context.close', 15_000).catch(() => {}); });
  await withTimeout(context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1' }), 'grantPermissions', 15_000).catch(() => {});
  await withTimeout(context.addInitScript('globalThis.__name = (value) => value;'), 'addInitScript(__name)', 15_000);
  await withTimeout(context.addInitScript(SPY_INIT_SCRIPT), 'addInitScript(spy)', 15_000);
  const page = await withTimeout<any>(context.newPage(), 'context.newPage', 15_000);
  t.after(async () => { if (!page.isClosed()) await withTimeout(page.close(), 'page.close', 15_000).catch(() => {}); });
  page.setDefaultTimeout(15_000);
  const FIXED_CLOCK_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);
  if (options.useClock) {
    await page.clock.install({ time: FIXED_CLOCK_TIME });
    // Pause ahead of the page's own clock; if the runner was slower than the lead, read the clock again and lead further.
    for (let lead = 250; ; lead *= 2) {
      const now = await evalBounded(page, () => Date.now());
      try {
        await page.clock.pauseAt(now + lead);
        break;
      } catch (error) {
        if (!/past/i.test(String(error)) || lead >= 32_000) {
          throw error;
        }
      }
    }
  }
  const pageErrors: string[] = [];
  page.on('pageerror', (error: Error) => pageErrors.push(error.message));

  await withTimeout(
    page.route('**/*', async (route: any) => {
      const boundedRoute = wrapRoute(route);
      const url = new URL(boundedRoute.request().url());
      if (url.pathname === '/') {
        return fulfillBounded(route, { contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
      }
      if (url.pathname === '/emoji/cldr-en-v1.json') {
        return fulfillBounded(route, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: cldrJson,
        });
      }
      if (url.pathname === '/api/native-mentions/capabilities') {
        return fulfillBounded(route, { status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: true }) });
      }
      if (url.pathname === '/api/native-mentions/resolve') {
        const body = boundedRoute.request().postDataJSON?.() as { refs?: unknown[] } | null;
        const items = (body?.refs ?? []).map((ref) => ({ ref, state: 'available', label: 'Jonah :party_fox:', group: 'People' }));
        return fulfillBounded(route, { status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
      }
      if (options.onApiRoute) return options.onApiRoute(boundedRoute, url);
      return fulfillBounded(route, { status: 404, body: '' });
    }),
    'page.route',
    15_000,
  );

  await withTimeout(page.goto('http://127.0.0.1/', { timeout: 15_000 }), 'page.goto', 15_000);
  if (options.initConfig) {
    await evalBounded(page, (cfg: Record<string, unknown>) => { (window as any).__initConfig = cfg; }, options.initConfig);
  }
  await withTimeout(page.addScriptTag({ content: js }), 'page.addScriptTag', 15_000);
  await withTimeout(page.locator('[data-ready]').waitFor({ timeout: 15_000 }), 'waitFor([data-ready])', 15_000);
  return { page, pageErrors };
}

test('shortcode helpers enforce word boundaries, exact-case matching, max cap, and eligibility for people and agents', async (t) => {
  const { page, pageErrors } = await mountPage(t);
  const res = await evalBounded(page, (fox: typeof FOX_V1) => {
    const h = (window as any).__emojiTextHelpers;
    const byName = h.buildCustomEmojiByName([fox]);
    return {
      maxCap: h.MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
      matches: [':party_fox:', 'hi :party_fox:!', '(:party_fox:)', ':a::b:'].map((s: string) => h.hasCustomShortcodeCandidate(s)),
      nonMatches: [
        'foo:party_fox:bar',
        'https://example.test:8080:foo',
        'http://x:8080/:party_fox:',
        'https://example.test/:party_fox:/ok',
        'HTTP://X:8080/:party_fox:',
        '[[file:f1:a.png:image/png:1:/x]]',
        '[[deft:person:p1]]',
        ':bad-name:',
      ].map((s: string) => h.hasCustomShortcodeCandidate(s)),
      exactLookup: [byName.has('party_fox'), byName.has('Party_Fox')],
      split: h.splitCustomEmojiText('hi :party_fox: and :Party_Fox: and :missing_emoji:!', byName).map((p: any) => (p.type === 'text' ? p.value : `E:${p.item.id}`)),
      splitUrl: h.splitCustomEmojiText('see http://x:8080/:party_fox: and :party_fox:', byName).map((p: any) => (p.type === 'text' ? p.value : `E:${p.item.id}`)),
      capped: h.splitCustomEmojiText(':party_fox::party_fox::party_fox:', byName, 2).map((p: any) => (p.type === 'text' ? p.value : `E:${p.item.id}`)),
      eligible: {
        human: h.isEligibleCustomEmojiMessage({ content: '<p>:party_fox:</p>' }, { kind: 'human', isAgent: false, isDefty: false }),
        agentKind: h.isEligibleCustomEmojiMessage({ content: ':party_fox:' }, { kind: 'agent', isAgent: true, isDefty: false }),
        agentFlag: h.isEligibleCustomEmojiMessage({ content: ':party_fox:', is_agent: true }, { kind: 'human', isAgent: false, isDefty: false }),
        agentMeta: h.isEligibleCustomEmojiMessage({ content: ':party_fox:', metadata: { is_agent_reply: true } }, { kind: 'human', isAgent: false, isDefty: false }),
        webhook: h.isEligibleCustomEmojiMessage({ content: ':party_fox:' }, { kind: 'system', isAgent: false, isDefty: false }),
        forwardedMeta: h.isEligibleCustomEmojiMessage({ content: '<p>:party_fox:</p>', metadata: { forwarded: true } }, { kind: 'human', isAgent: false, isDefty: false }),
        forwardedMd: h.isEligibleCustomEmojiMessage({ content: '<blockquote>:party_fox:</blockquote><p><em>Forwarded from #general</em></p>' }, { kind: 'human', isAgent: false, isDefty: false }),
        deleted: h.isEligibleCustomEmojiMessage({ content: ':party_fox:', is_deleted: true }, { kind: 'human', isAgent: false, isDefty: false }),
      },
    };
  }, FOX_V1);

  assert.equal(res.maxCap, 24);
  assert.deepEqual(res.matches, [true, true, true, true]);
  assert.deepEqual(res.nonMatches, [false, false, false, false, false, false, false, false]);
  assert.deepEqual(res.exactLookup, [true, false]);
  assert.deepEqual(res.split, ['hi ', 'E:ce-fox-v1', ' and :Party_Fox: and :missing_emoji:!']);
  assert.deepEqual(res.splitUrl, ['see http://x:8080/:party_fox: and ', 'E:ce-fox-v1']);
  assert.deepEqual(res.capped, ['E:ce-fox-v1', 'E:ce-fox-v1', ':party_fox:']);
  assert.deepEqual(res.eligible, {
    human: true,
    agentKind: true,
    agentFlag: true,
    agentMeta: true,
    webhook: false,
    forwardedMeta: false,
    forwardedMd: false,
    deleted: false,
  });
  assert.deepEqual(pageErrors, []);
});

test('composer picker with enableCustomEmoji inserts plain :party_fox: text at caret without writing deft-frequent-emoji, while default composer stays Unicode-only', async (t) => {
  let listCalls = 0;
  const { page, pageErrors } = await mountPage(t, {
    initConfig: { showComposer: true, composerCustomEmoji: true },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        listCalls += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const editor = page.locator('.deft-composer-editor');
  await editor.waitFor();
  await waitForFrames(page);
  assert.equal(listCalls, 0, 'zero /api/emoji fetch before picker opens');

  await editor.click();
  await keyType(page, 'Ready !');
  await waitForFrames(page);
  await keyPress(page, 'ArrowLeft');
  await waitForFrames(page);

  const emojiLoaded = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  await emojiLoaded;
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.locator('img[alt=":party_fox:"]').waitFor();
  await picker.getByRole('button', { name: ':party_fox:', exact: true }).click();
  // Composer picker stays open for consecutive picks and closes on Escape.
  await picker.waitFor({ state: 'visible' });
  await keyPress(page, 'Escape');
  await picker.waitFor({ state: 'detached' });

  // Inserted as plain text at caret (zero img inside editor), and never written to deft-frequent-emoji.
  assert.equal((await textContentBounded(editor))?.trim(), 'Ready :party_fox:!');
  assert.equal(await countBounded(editor.locator('img')), 0);
  const frequentRaw = await evalBounded(page, () => localStorage.getItem('deft-frequent-emoji'));
  assert.equal(frequentRaw, null, 'shortcode pick must never write to deft-frequent-emoji');

  // Sending keeps plain :party_fox: text in both text and HTML.
  await page.getByRole('button', { name: 'Send message from composer toolbar' }).click();
  await page.waitForFunction(() => JSON.parse(document.getElementById('sent')?.textContent || '[]').length === 1);
  const sent = await evalBounded(page, () => JSON.parse(document.getElementById('sent')?.textContent || '[]'));
  assert.equal(sent[0].text, 'Ready :party_fox:!');
  assert.ok(sent[0].html.includes(':party_fox:') && !sent[0].html.includes('<img'), `expected plain HTML, got ${sent[0].html}`);
  assert.deepEqual(pageErrors, []);

  // Default composer (enableCustomEmoji=false) makes zero /api/emoji fetches and shows no Workspace tab.
  let defaultListCalls = 0;
  const { page: defaultPage, pageErrors: defaultErrors } = await mountPage(t, {
    initConfig: { showComposer: true, composerCustomEmoji: false },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') defaultListCalls += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
    },
  });
  await defaultPage.locator('.deft-composer-editor').waitFor();
  await defaultPage.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  const defaultPicker = defaultPage.getByRole('dialog', { name: 'Emoji' });
  await defaultPicker.waitFor();
  assert.equal(await countBounded(defaultPicker.getByRole('button', { name: 'Workspace' })), 0);
  await waitForFrames(defaultPage);
  assert.equal(defaultListCalls, 0);
  assert.deepEqual(defaultErrors, []);

  // Guest role with enableCustomEmoji=true gets Unicode-only picker and zero /api/emoji fetches.
  let guestListCalls = 0;
  const { page: guestPage, pageErrors: guestErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      user: { id: 'u-guest', name: 'Guest User', email: 'guest@deft.test', role: 'guest' },
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') guestListCalls += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
    },
  });
  await guestPage.locator('.deft-composer-editor').waitFor();
  await guestPage.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  const guestPicker = guestPage.getByRole('dialog', { name: 'Emoji' });
  await guestPicker.waitFor();
  assert.equal(await countBounded(guestPicker.getByRole('button', { name: 'Workspace' })), 0);
  await waitForFrames(guestPage);
  assert.equal(guestListCalls, 0);
  assert.deepEqual(guestErrors, []);
});

test('HTML and Markdown render exact-case :party_fox: inline via deduplicated authenticated no-store blob at 1em baseline and skip code, pre, links, quotes, mentions, and reference chips', async (t) => {
  const htmlContent = [
    '<p>Prose :party_fox: wrong :Party_Fox: unknown :missing_emoji: chip <span data-deft-ref-kind="person" data-deft-ref-id="p-jonah">@Person</span></p>',
    '<p>Inline <code>:party_fox:</code> and <a href="https://example.test">link <strong>:party_fox:</strong></a></p>',
    '<pre><code>block :party_fox:</code></pre>',
    '<blockquote><p>quote :party_fox:</p></blockquote>',
  ].join('');
  const mdContent = [
    'Prose :party_fox: **bold :party_fox:** *italic :party_fox:* wrong :Party_Fox: unknown :missing_emoji:',
    '',
    '- list :party_fox:',
    '',
    '| Col :party_fox: |',
    '| --- |',
    '| Cell :party_fox: |',
    '',
    'Inline `:party_fox:` link [:party_fox:](https://example.test) stronglink [**:party_fox:**](https://example.test) mention <@u-1|Alice :party_fox:> ref [[deft:person:p-jonah]]',
    '',
    '```',
    'fenced :party_fox:',
    '```',
    '',
    '> quoted :party_fox:',
    '> **quoted bold :party_fox:**',
  ].join('\n');

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showDirectChildren: true,
      messages: [
        { id: 'm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: htmlContent },
        { id: 'm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: mdContent },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait for exact-case inline foxes (1 in HTML prose, 6 in Markdown prose, 24 in direct-children) + resolved native reference chips.
  await page.waitForFunction(() => {
    const htmlImgs = document.querySelectorAll('[data-msg-id="m-html"] img[alt=":party_fox:"]');
    const mdImgs = document.querySelectorAll('[data-msg-id="m-md"] img[alt=":party_fox:"]');
    const directImgs = document.querySelectorAll('[data-testid="direct-children"] img[alt=":party_fox:"]');
    const refs = document.querySelectorAll('[data-deft-ref-kind="person"]');
    return htmlImgs.length === 1
      && mdImgs.length === 6
      && directImgs.length === 24
      && [...htmlImgs, ...mdImgs, ...directImgs].every((img) => img.getAttribute('src')?.startsWith('blob:'))
      && [...refs].every((el) => el.textContent?.includes('@Jonah :party_fox:') || el.textContent === '@ref :party_fox:');
  });

  const inspection = await evalBounded(page, () => {
    const inspect = (msgId: string) => {
      const root = document.querySelector(`[data-msg-id="${msgId}"]`)!;
      const wrappers = [...root.querySelectorAll<HTMLElement>('[data-custom-emoji="party_fox"]')];
      const imgs = [...root.querySelectorAll<HTMLImageElement>('img[alt=":party_fox:"]')];
      const skippedImgs = root.querySelectorAll('code img, pre img, a img, blockquote img, [data-deft-ref-kind] img').length;
      const firstWrap = wrappers[0]!;
      const firstImg = imgs[0]!;
      const wrapStyle = getComputedStyle(firstWrap);
      const imgStyle = getComputedStyle(firstImg);
      return {
        imgCount: imgs.length,
        rawUrlImgs: root.querySelectorAll('img[src^="/api/files/emoji/"]').length,
        skippedImgs,
        text: root.textContent || '',
        codeText: [...root.querySelectorAll('code')].map((el) => el.textContent),
        linkText: [...root.querySelectorAll('a')].map((el) => el.textContent),
        quoteText: [...root.querySelectorAll('blockquote')].map((el) => el.textContent),
        refText: [...root.querySelectorAll('[data-deft-ref-kind]')].map((el) => el.textContent),
        wrapFontSize: wrapStyle.fontSize,
        wrapDisplay: wrapStyle.display,
        imgDisplay: imgStyle.display,
        imgWidth: imgStyle.width,
        imgHeight: imgStyle.height,
        imgAlign: imgStyle.verticalAlign,
      };
    };
    const spies = (window as any).__spies;
    const direct = document.querySelector('[data-testid="direct-children"]')!;
    const allSrcs = [...document.querySelectorAll<HTMLImageElement>('img[alt=":party_fox:"]')].map((img) => img.getAttribute('src'));
    return {
      html: inspect('m-html'),
      md: inspect('m-md'),
      directImgs: direct.querySelectorAll('img[alt=":party_fox:"]').length,
      directSkippedImgs: direct.querySelectorAll('[data-mention-id] img, [data-mention-name] img, [data-deft-display] img, [data-deft-ref-kind] img, code img, a img, blockquote img').length,
      directMentionIdText: direct.querySelector('[data-mention-id]')?.textContent || '',
      directMentionNameText: direct.querySelector('[data-mention-name]')?.textContent || '',
      directDisplayText: direct.querySelector('[data-deft-display]')?.textContent || '',
      uniqueSrcs: [...new Set(allSrcs)],
      createdUrlsCount: spies.createdUrls.length,
      emojiFetches: spies.fetches.filter((f: any) => new URL(f.url).pathname === '/api/emoji'),
      imageFetches: spies.fetches.filter((f: any) => new URL(f.url).pathname.startsWith('/api/files/emoji/')),
    };
  });

  // HTML checks.
  assert.equal(inspection.html.imgCount, 1);
  assert.equal(inspection.html.rawUrlImgs, 0);
  assert.equal(inspection.html.skippedImgs, 0);
  assert.ok(inspection.html.text.includes(':Party_Fox:') && inspection.html.text.includes(':missing_emoji:'));
  assert.deepEqual(inspection.html.codeText, [':party_fox:', 'block :party_fox:']);
  assert.deepEqual(inspection.html.linkText, ['link :party_fox:']);
  assert.deepEqual(inspection.html.quoteText, ['quote :party_fox:']);
  assert.deepEqual(inspection.html.refText, ['@Jonah :party_fox:']);
  assert.equal(inspection.html.wrapDisplay, 'inline', 'HTML inline wrapper uses pure display: inline');
  assert.equal(inspection.html.imgDisplay, 'inline', 'HTML inline img uses display: inline');
  assert.equal(inspection.html.imgWidth, inspection.html.wrapFontSize, 'HTML inline img width is 1em');
  assert.equal(inspection.html.imgHeight, inspection.html.wrapFontSize, 'HTML inline img height is 1em');
  assert.equal(inspection.html.imgAlign, 'baseline', 'HTML inline img is baseline aligned');

  // Markdown checks.
  assert.equal(inspection.md.imgCount, 6);
  assert.equal(inspection.md.rawUrlImgs, 0);
  assert.equal(inspection.md.skippedImgs, 0);
  assert.ok(inspection.md.text.includes(':Party_Fox:') && inspection.md.text.includes(':missing_emoji:') && inspection.md.text.includes('@Alice :party_fox:'));
  assert.ok(inspection.md.codeText.some((t: string) => t.includes(':party_fox:')) && inspection.md.codeText.some((t: string) => t.includes('fenced :party_fox:')));
  assert.deepEqual(inspection.md.linkText, [':party_fox:', ':party_fox:']);
  assert.ok(inspection.md.quoteText[0]?.includes('quoted :party_fox:') && inspection.md.quoteText[0]?.includes('quoted bold :party_fox:'));
  assert.deepEqual(inspection.md.refText, ['@Jonah :party_fox:']);
  assert.equal(inspection.md.wrapDisplay, 'inline', 'Markdown inline wrapper uses pure display: inline');
  assert.equal(inspection.md.imgDisplay, 'inline', 'Markdown inline img uses display: inline');
  assert.equal(inspection.md.imgWidth, inspection.md.wrapFontSize, 'Markdown inline img width is 1em');
  assert.equal(inspection.md.imgHeight, inspection.md.wrapFontSize, 'Markdown inline img height is 1em');
  assert.equal(inspection.md.imgAlign, 'baseline', 'Markdown inline img is baseline aligned');

  // Direct renderCustomEmojiChildren skips data-mention-id, data-mention-name, data-deft-display, data-deft-ref-kind, code, a, blockquote without burning the 24-emoji budget.
  assert.equal(inspection.directImgs, 24);
  assert.equal(inspection.directSkippedImgs, 0);
  assert.equal(inspection.directMentionIdText, ':party_fox:'.repeat(10));
  assert.equal(inspection.directMentionNameText, ':party_fox:'.repeat(10));
  assert.equal(inspection.directDisplayText, '@user :party_fox:');

  // Shared room scope deduplicates all 31 mounts to 1 authenticated no-store fetch and 1 shared blob URL.
  assert.ok(inspection.emojiFetches.length >= 1 && inspection.emojiFetches.every((f: any) => f.cache === 'no-store' && f.auth?.startsWith('Bearer ')));
  assert.equal(inspection.imageFetches.length, 1, 'all mounts for same image_url share 1 fetch in room scope');
  assert.equal(inspection.imageFetches[0].cache, 'no-store');
  assert.ok(inspection.imageFetches[0].auth?.startsWith('Bearer '));
  assert.equal(inspection.uniqueSrcs.length, 1);
  assert.equal(inspection.createdUrlsCount, 1);
  assert.deepEqual(pageErrors, []);
});

test('forwarded messages and system notes leave :party_fox: literal and trigger zero /api/emoji or image fetches', async (t) => {
  let apiHits = 0;
  let imageHits = 0;
  const baseMessages = [
    { id: 'm-note', mode: 'thread', user_id: 'u-bot', user_kind: 'agent', content: 'Note :party_fox:', metadata: { kind: 'system_note' } },
    { id: 'm-webhook', mode: 'thread', user_id: 'u-hook', user_kind: 'system', content: 'Webhook :party_fox:' },
    { id: 'm-fwd-human', mode: 'thread', forceContext: true, user_id: 'u-member', user_kind: 'human', content: '<blockquote><p>Human :party_fox:</p></blockquote><p><em>Forwarded from #general</em></p>', metadata: { forwarded: true } },
    { id: 'm-fwd-answer', mode: 'thread', forceContext: true, user_id: 'u-member', user_kind: 'human', content: '<blockquote>Answer :party_fox:</blockquote><p><em>Forwarded from Defty</em></p>', metadata: { forwarded: true, forwarded_answer: true } },
  ];
  const { page, pageErrors } = await mountPage(t, {
    initConfig: { messages: baseMessages },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        apiHits += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageHits += 1;
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await waitForFrames(page);
  assert.equal(apiHits, 0, 'zero catalog fetches for excluded messages');
  assert.equal(imageHits, 0, 'zero image fetches for excluded messages');
  const check = await evalBounded(page, () => ({
    imgs: document.querySelectorAll('[data-testid="messages"] img').length,
    texts: ['m-note', 'm-webhook', 'm-fwd-human', 'm-fwd-answer'].map((id) => document.querySelector(`[data-msg-id="${id}"]`)?.textContent || ''),
  }));
  assert.equal(check.imgs, 0);
  for (const text of check.texts) assert.ok(text.includes(':party_fox:'), `expected literal :party_fox: in "${text}"`);

  // Even when a human message loads the catalog into the room, excluded rows still stay literal with zero image fetches of their own.
  await evalBounded(page, (msgs: unknown[]) => (window as any).__harness.setMessages(msgs), [
    ...baseMessages,
    { id: 'm-human', mode: 'thread', user_id: 'u-member', user_kind: 'human', content: '<p>Human :party_fox:</p>' },
  ]);
  await page.locator('[data-msg-id="m-human"] img[alt=":party_fox:"]').waitFor();
  await waitForFrames(page);
  assert.equal(imageHits, 1, 'only the single human message fetched the emoji image');
  const afterMixed = await evalBounded(page, () =>
    ['m-note', 'm-webhook', 'm-fwd-human', 'm-fwd-answer'].map((id) => ({
      id,
      imgs: document.querySelectorAll(`[data-msg-id="${id}"] img`).length,
      text: document.querySelector(`[data-msg-id="${id}"]`)?.textContent || '',
    })),
  );
  for (const row of afterMixed) {
    assert.equal(row.imgs, 0, `${row.id} renders zero images`);
    assert.ok(row.text.includes(':party_fox:'), `${row.id} keeps :party_fox: literal`);
  }
  assert.deepEqual(pageErrors, []);
});

test('deleting :party_fox:, demoting role to guest, or switching session unmounts portals, revokes blob URLs, restores literal :party_fox:, and keeps NativeReferenceChip intact', async (t) => {
  let catalog = [FOX_V1, PARROT];
  let holdScopeAFetch = false;
  let sawScopeA!: () => void;
  const scopeAArrived = new Promise<void>((resolve) => { sawScopeA = resolve; });
  let releaseScopeA!: () => void;
  const scopeAHold = new Promise<void>((resolve) => { releaseScopeA = resolve; });
  t.after(() => releaseScopeA());

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      messages: [
        { id: 'm-reply', mode: 'thread', user_id: 'u-defty', user_kind: 'agent', content: 'Reply :party_fox:' },
        { id: 'm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>See <span data-deft-ref-kind="person" data-deft-ref-id="p-jonah">@Person</span> with :party_fox: today</p>' },
        { id: 'm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: 'See [[deft:person:p-jonah]] with :party_fox: today' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        if (holdScopeAFetch) {
          holdScopeAFetch = false;
          sawScopeA();
          await withTimeout(scopeAHold, 'scope-A hold', 15_000).catch(() => {});
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) }).catch(() => {});
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const waitInlineLoaded = () => page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]')];
    const refs = [...document.querySelectorAll('[data-testid="messages"] [data-deft-ref-kind="person"]')];
    return imgs.length === 3 && imgs.every((i) => i.getAttribute('src')?.startsWith('blob:')) && refs.every((r) => r.textContent?.includes('@Jonah :party_fox:'));
  });
  const assertRestoredAndRevoked = async (label: string, expectedRefLabels: readonly string[] = ['@Jonah :party_fox:']) => {
    const expectedTexts = expectedRefLabels.map((ref) => `See ${ref} with :party_fox: today`);
    await page.waitForFunction((expected: string[]) => {
      const imgs = document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length;
      const mounts = document.querySelectorAll('[data-testid="messages"] [data-custom-emoji]').length;
      const htmlText = document.querySelector('[data-msg-id="m-html"]')?.textContent || '';
      const mdText = document.querySelector('[data-msg-id="m-md"]')?.textContent || '';
      const spies = (window as any).__spies;
      return imgs === 0
        && mounts === 0
        && expected.includes(htmlText)
        && expected.includes(mdText)
        && document.querySelector('[data-msg-id="m-reply"] .message-content')?.textContent === 'Reply :party_fox:'
        && spies.createdUrls.length > 0
        && spies.revokedUrls.length === spies.createdUrls.length;
    }, expectedTexts);
    const refCount = await evalBounded(page, () => document.querySelectorAll('[data-testid="messages"] [data-deft-ref-kind="person"]').length);
    assert.equal(refCount, 2, `${label}: NativeReferenceChip spans preserved`);
  };

  await waitInlineLoaded();

  // 1. Delete :party_fox: while another emoji remains in catalog (context stays non-null, only party_fox removed).
  catalog = [PARROT];
  const partialDelRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await partialDelRes;
  await assertRestoredAndRevoked('partial catalog delete');

  // 2. Restore :party_fox:, then delete entire catalog (context becomes null).
  catalog = [FOX_V1];
  const restoreRes1 = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await restoreRes1;
  await waitInlineLoaded();

  catalog = [];
  const emptyDelRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await emptyDelRes;
  await assertRestoredAndRevoked('empty catalog delete');

  // 3. Restore :party_fox:, then demote role to guest.
  catalog = [FOX_V1];
  const restoreRes2 = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await restoreRes2;
  await waitInlineLoaded();

  await evalBounded(page, () => (window as any).__harness.setAuthState({
    user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'guest' },
  }));
  await assertRestoredAndRevoked('guest demotion');

  // 4. Restore member role, start held scope-A fetch, switch session to scope-B with empty catalog, then release stale scope-A response.
  await evalBounded(page, () => (window as any).__harness.setAuthState({
    user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
  }));
  await waitInlineLoaded();

  holdScopeAFetch = true;
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await withTimeout(scopeAArrived, 'scope-A arrived', 15_000);
  catalog = [];
  const scopeBRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await evalBounded(page, () => (window as any).__harness.setAuthState({
    sessionCacheScope: 'org-2:u-other:s2:2',
    orgId: 'org-2',
    user: { id: 'u-other', name: 'Other User', email: 'other@deft.test', role: 'member' },
  }));
  await scopeBRes;
  const scopeARes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  releaseScopeA();
  await scopeARes;
  await waitForFrames(page);
  await assertRestoredAndRevoked('session switch', ['@…', '@Jonah :party_fox:']);
  assert.deepEqual(pageErrors, []);
});

test('name reuse (party_fox pointing to a new UUID) updates inline art while custom:<old-id> reaction stays unavailable', async (t) => {
  let catalog = [FOX_V1];
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      messages: [
        { id: 'm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Hi :party_fox:</p>' },
        { id: 'm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: 'Hi :party_fox:' },
      ],
      reactions: [{ emoji: 'custom:ce-fox-v1', count: 1, users: ['u-member'] }],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      if (url.pathname === FOX_V2.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_B });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const htmlImg = document.querySelector('[data-msg-id="m-html"] img[alt=":party_fox:"]')?.getAttribute('src');
    const mdImg = document.querySelector('[data-msg-id="m-md"] img[alt=":party_fox:"]')?.getAttribute('src');
    const rxImg = document.querySelector('[data-reaction-token="custom:ce-fox-v1"] img[alt=":party_fox:"]')?.getAttribute('src');
    return Boolean(htmlImg?.startsWith('blob:') && mdImg?.startsWith('blob:') && rxImg?.startsWith('blob:'));
  });

  const before = await evalBounded(page, () => ({
    htmlSrc: document.querySelector('[data-msg-id="m-html"] img[alt=":party_fox:"]')?.getAttribute('src') || '',
    mdSrc: document.querySelector('[data-msg-id="m-md"] img[alt=":party_fox:"]')?.getAttribute('src') || '',
    rxSrc: document.querySelector('[data-reaction-token="custom:ce-fox-v1"] img[alt=":party_fox:"]')?.getAttribute('src') || '',
  }));
  assert.equal(before.htmlSrc, before.mdSrc, 'inline HTML and Markdown share scoped blob URL');
  assert.equal(before.htmlSrc, before.rxSrc, 'inline emoji and reaction share scoped blob URL');

  // Replace party_fox with a brand-new ID & UUID.
  catalog = [FOX_V2];
  const reuseRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await reuseRes;

  await page.waitForFunction((prev: { htmlSrc: string; mdSrc: string; rxSrc: string }) => {
    const htmlSrc = document.querySelector('[data-msg-id="m-html"] img[alt=":party_fox:"]')?.getAttribute('src');
    const mdSrc = document.querySelector('[data-msg-id="m-md"] img[alt=":party_fox:"]')?.getAttribute('src');
    const rxUnavailable = Boolean(document.querySelector('[data-reaction-token="custom:ce-fox-v1"] [aria-label="Unavailable emoji"]'));
    const spies = (window as any).__spies;
    const v2Fetches = spies.fetches.filter((f: any) => new URL(f.url).pathname.includes('22222222-2222-4222-8222-222222222222'));
    return Boolean(
      htmlSrc?.startsWith('blob:') && htmlSrc !== prev.htmlSrc
      && mdSrc === htmlSrc
      && rxUnavailable
      && v2Fetches.length === 1
      && spies.revokedUrls.includes(prev.htmlSrc),
    );
  }, before);

  assert.deepEqual(pageErrors, []);
});

test('per-message cap of 24 across HTML/Markdown deduplicates to 1 fetch, preserves budget across excluded zones, retries 429 once on focus, and reuses across rooms while revoking on session switch', async (t) => {
  let imageStatus = 429;
  let imageFetches = 0;
  let holdInitial429 = true;
  let holdTimedOutError: Error | null = null;
  let sawInitial429!: () => void;
  const initial429Arrived = new Promise<void>((resolve) => {
    sawInitial429 = resolve;
  });
  let releaseInitial429!: () => void;
  const initial429Hold = new Promise<void>((resolve) => {
    releaseInitial429 = resolve;
  });
  t.after(() => {
    releaseInitial429();
  });
  const adjacent60 = ':party_fox:'.repeat(60);
  const html30Paras = Array.from({ length: 30 }, () => '<p>:party_fox:</p>').join('');
  const md30Paras = Array.from({ length: 30 }, () => ':party_fox:').join('\n\n');
  const htmlExcludedFirst = `<p><code>${':party_fox:'.repeat(10)}</code> <a href="https://example.test">${':party_fox:'.repeat(10)}</a></p><blockquote><p>${':party_fox:'.repeat(10)}</p></blockquote><p>${':party_fox:'.repeat(24)}</p>`;
  const mdExcludedFirst = `\`${':party_fox:'.repeat(10)}\` [${':party_fox:'.repeat(10)}](https://example.test)\n\n> ${':party_fox:'.repeat(10)}\n\n${':party_fox:'.repeat(24)}`;

  const messages = [
    { id: 'html-60', mode: 'html', user_id: 'u-member', user_kind: 'human', content: `<p>${adjacent60}</p>` },
    { id: 'md-60', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: adjacent60 },
    { id: 'html-30p', mode: 'html', user_id: 'u-member', user_kind: 'human', content: html30Paras },
    { id: 'md-30p', mode: 'markdown', asTyped: false, user_id: 'u-member', user_kind: 'human', content: md30Paras },
    { id: 'html-excl', mode: 'html', user_id: 'u-member', user_kind: 'human', content: htmlExcludedFirst },
    { id: 'md-excl', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: mdExcludedFirst },
  ];

  const { page, pageErrors } = await mountPage(t, {
    initConfig: { roomKey: 'space-cap-1', messages },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageFetches += 1;
        if (imageStatus === 429) {
          if (holdInitial429) {
            holdInitial429 = false;
            sawInitial429();
            try {
              await withTimeout(initial429Hold, 'initial 429 hold until all 144 subscribers mount', 15_000);
            } catch (error) {
              holdTimedOutError = error instanceof Error ? error : new Error(String(error));
              throw holdTimedOutError;
            }
          }
          return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Too many requests' }) });
        }
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait until the single initial fetch is in flight and all 144 Markdown + HTML portal <CustomEmojiImage> subscribers have mounted and run effects.
  await withTimeout(initial429Arrived, 'initial 429 image request', 15_000);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] [data-custom-emoji="party_fox"] > span[aria-label=":party_fox:"]').length === 144);
  await waitForFrames(page);
  const initial429Res = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url && res.status() === 429, { timeout: 15_000 });
  releaseInitial429();
  await initial429Res;
  if (holdTimedOutError) {
    throw holdTimedOutError;
  }

  // Initial 429: all 144 inline slots fall back to literal :party_fox: text with 0 Unavailable emoji icons and ONLY 1 fetch.
  await page.waitForFunction(() => {
    const slots = [...document.querySelectorAll('[data-testid="messages"] [data-custom-emoji="party_fox"]')];
    const unavailable = document.querySelectorAll('[data-testid="messages"] [aria-label="Unavailable emoji"]').length;
    const imgs = document.querySelectorAll('[data-testid="messages"] img').length;
    return slots.length === 144 && unavailable === 0 && imgs === 0 && slots.every((slot) => slot.textContent === ':party_fox:');
  });
  await waitForFrames(page);
  assert.equal(imageFetches, 1, '144 mounts share 1 initial fetch on 429');

  // Focus retries ONCE for all 144 subscribers (NOT 24 or 144 retries).
  imageStatus = 200;
  const retryRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 15_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await retryRes;
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 144 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  });
  await waitForFrames(page);
  assert.equal(imageFetches, 2, 'focus retry issued exactly 1 retry fetch across all 144 mounts');

  const stats = await evalBounded(page, () => {
    const perMsg = ['html-60', 'md-60', 'html-30p', 'md-30p', 'html-excl', 'md-excl'].map((id) => {
      const root = document.querySelector(`[data-msg-id="${id}"]`)!;
      return {
        id,
        imgs: root.querySelectorAll('img[alt=":party_fox:"]').length,
        literalCount: ((root.textContent || '').match(/:party_fox:/g) ?? []).length,
        excludedImgs: root.querySelectorAll('code img, a img, blockquote img').length,
      };
    });
    const spies = (window as any).__spies;
    return { perMsg, created: spies.createdUrls.length, revoked: spies.revokedUrls.length };
  });

  assert.deepEqual(stats.perMsg, [
    { id: 'html-60', imgs: 24, literalCount: 36, excludedImgs: 0 },
    { id: 'md-60', imgs: 24, literalCount: 36, excludedImgs: 0 },
    { id: 'html-30p', imgs: 24, literalCount: 6, excludedImgs: 0 },
    { id: 'md-30p', imgs: 24, literalCount: 6, excludedImgs: 0 },
    { id: 'html-excl', imgs: 24, literalCount: 30, excludedImgs: 0 },
    { id: 'md-excl', imgs: 24, literalCount: 30, excludedImgs: 0 },
  ]);
  assert.equal(stats.created, 1, 'exactly 1 shared blob URL created');
  assert.equal(stats.revoked, 0);

  // Switching rooms within the same session unmounts/remounts ChatSurface and reuses the shared session blob URL with 0 extra fetches.
  const firstBlob = await evalBounded(page, () => (window as any).__spies.createdUrls[0]);
  const prevRoomElTag = await evalBounded(page, () => {
    const el = document.querySelector('[data-room-key="space-cap-1"]') as (Element & { __roomMarker?: boolean }) | null;
    if (el) {
      el.__roomMarker = true;
    }
    return Boolean(el);
  });
  assert.equal(prevRoomElTag, true);
  await evalBounded(page, () => {
    (window as any).__harness.setRoomKey('space-cap-2');
  });
  await page.waitForFunction(() => {
    const room = document.querySelector('[data-room-key="space-cap-2"]') as (Element & { __roomMarker?: boolean }) | null;
    if (!room || room.__roomMarker) {
      return false;
    }
    const imgs = [...room.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 144 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  });
  await waitForFrames(page);
  const afterRoomSwitch = await evalBounded(page, () => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-room-key="space-cap-2"] [data-testid="messages"] img[alt=":party_fox:"]')];
    const spies = (window as any).__spies;
    return {
      count: imgs.length,
      uniqueSrcs: [...new Set(imgs.map((img) => img.getAttribute('src') ?? ''))],
      revokedCount: spies.revokedUrls.length,
    };
  });
  assert.equal(afterRoomSwitch.count, 144);
  assert.deepEqual(afterRoomSwitch.uniqueSrcs, [firstBlob]);
  assert.equal(afterRoomSwitch.revokedCount, 0);
  assert.equal(imageFetches, 2, 'switching rooms in the same session makes 0 extra image fetches');

  // Switching session scope immediately revokes the previous session blob URL and loads fresh in the new scope.
  const nextScopeFetch = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 15_000 });
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      sessionCacheScope: 'org-2:u-other:s2:2',
      orgId: 'org-2',
      user: { id: 'u-other', name: 'Other User', email: 'other@deft.test', role: 'member' },
    });
  });
  await nextScopeFetch;
  await page.waitForFunction((prev: string) => {
    const spies = (window as any).__spies;
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return (
      spies.revokedUrls.includes(prev) &&
      imgs.length === 144 &&
      imgs.every((img) => img.getAttribute('src') && img.getAttribute('src') !== prev)
    );
  }, firstBlob);

  // Unmounting all messages and ending the session immediately revokes the active shared blob URL.
  await evalBounded(page, () => {
    (window as any).__harness.setMessages([]);
    (window as any).__harness.endSession();
  });
  await page.waitForFunction(() => {
    const spies = (window as any).__spies;
    return spies.createdUrls.length === 2 && spies.revokedUrls.length === 2;
  });
  assert.deepEqual(pageErrors, []);
});

test('React StrictMode holds initial image fetch with zero Unavailable flashes, renders shared blob on release, and revokes blob on session end after root.unmount()', async (t) => {
  let imageFetches = 0;
  let sawImage!: () => void;
  const imageArrived = new Promise<void>((resolve) => {
    sawImage = resolve;
  });
  let releaseImage!: () => void;
  const imageHold = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  t.after(() => {
    releaseImage();
  });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      strictMode: true,
      roomKey: 'space-strict-hold',
      messages: [
        { id: 'sm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Strict :party_fox: :party_fox:</p>' },
        { id: 'sm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: 'Strict :party_fox: :party_fox:' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageFetches += 1;
        sawImage();
        await withTimeout(imageHold, 'strict-mode image hold', 15_000).catch(() => {});
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // While the single initial fetch is held pending: zero Unavailable flashes, zero aborted fetches.
  await withTimeout(imageArrived, 'strict-mode image request', 15_000);
  await waitForFrames(page);
  const whilePending = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    const placeholders = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-testid="messages"] [data-custom-emoji="party_fox"] > span[aria-label=":party_fox:"]',
      ),
    ];
    return {
      unavailableAppearances: spies.getUnavailableAppearances(),
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      created: spies.createdUrls.length,
      placeholderCount: placeholders.length,
      placeholderDisplays: placeholders.map((el) => getComputedStyle(el).display),
    };
  });
  assert.equal(imageFetches, 1, 'StrictMode issued exactly 1 non-aborted image fetch');
  assert.equal(whilePending.unavailableAppearances, 0, 'zero Unavailable emoji flashes while held request is pending');
  assert.deepEqual(whilePending.abortedImages, [], 'StrictMode replay aborted zero image fetches');
  assert.equal(whilePending.created, 0);
  assert.equal(whilePending.placeholderCount, 4, 'all 4 inline slots render loading placeholders while pending');
  assert.deepEqual(
    whilePending.placeholderDisplays,
    ['inline', 'inline', 'inline', 'inline'],
    'inline loading placeholders use pure display: inline',
  );

  // Release held 200 PNG -> all 4 slots render the single shared blob URL with zero Unavailable flashes.
  const imgRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 15_000 });
  releaseImage();
  await imgRes;
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 4 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  });
  const afterLoad = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    const srcs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')].map((img) => img.getAttribute('src'));
    return {
      unavailableAppearances: spies.getUnavailableAppearances(),
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      createdUrls: [...spies.createdUrls],
      uniqueSrcs: [...new Set(srcs)],
    };
  });
  assert.equal(imageFetches, 1);
  assert.equal(afterLoad.unavailableAppearances, 0);
  assert.deepEqual(afterLoad.abortedImages, []);
  assert.equal(afterLoad.createdUrls.length, 1);
  assert.deepEqual(afterLoad.uniqueSrcs, afterLoad.createdUrls);
  const blobUrl = afterLoad.createdUrls[0]!;

  // Unmount React root and end session -> blobUrl is revoked immediately and exactly once.
  await evalBounded(page, () => {
    (window as any).__unmountRoot();
    (window as any).__harness.endSession();
  });
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), blobUrl);
  await waitForFrames(page);
  const afterUnmount = await evalBounded(page, () => ({
    revokedUrls: [...(window as any).__spies.revokedUrls],
  }));
  assert.deepEqual(afterUnmount.revokedUrls, [blobUrl], 'session end after unmount revokes the shared blob URL exactly once');
  assert.deepEqual(pageErrors, []);
});

test('React StrictMode recovers after transient 429 with 1 focus retry and revokes blob on session end after root.unmount()', async (t) => {
  let imageStatus = 429;
  let imageFetches = 0;
  let holdInitial429 = true;
  let holdTimedOutError: Error | null = null;
  let sawInitial429!: () => void;
  const initial429Arrived = new Promise<void>((resolve) => {
    sawInitial429 = resolve;
  });
  let releaseInitial429!: () => void;
  const initial429Hold = new Promise<void>((resolve) => {
    releaseInitial429 = resolve;
  });
  t.after(() => {
    releaseInitial429();
  });
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      strictMode: true,
      roomKey: 'space-strict-429',
      messages: [
        { id: 'sm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Strict :party_fox: :party_fox:</p>' },
        { id: 'sm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: 'Strict :party_fox: :party_fox:' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageFetches += 1;
        if (imageStatus === 429) {
          if (holdInitial429) {
            holdInitial429 = false;
            sawInitial429();
            try {
              await withTimeout(initial429Hold, 'initial StrictMode 429 hold until all 4 subscribers mount', 15_000);
            } catch (error) {
              holdTimedOutError = error instanceof Error ? error : new Error(String(error));
              throw holdTimedOutError;
            }
          }
          return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Too many requests' }) });
        }
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait until the single initial fetch is in flight and all 4 Markdown + HTML portal <CustomEmojiImage> subscribers have mounted and run StrictMode effects.
  await withTimeout(initial429Arrived, 'initial StrictMode 429 image request', 15_000);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] [data-custom-emoji="party_fox"] > span[aria-label=":party_fox:"]').length === 4);
  await waitForFrames(page);
  const initial429Res = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url && res.status() === 429, { timeout: 15_000 });
  releaseInitial429();
  await initial429Res;
  if (holdTimedOutError) {
    throw holdTimedOutError;
  }

  // StrictMode replay must NOT abort or duplicate the initial fetch; all 4 inline slots fall back to literal :party_fox: with 0 Unavailable emoji icons after 1 fetch.
  await page.waitForFunction(() => {
    const slots = [...document.querySelectorAll('[data-testid="messages"] [data-custom-emoji="party_fox"]')];
    const unavailable = document.querySelectorAll('[data-testid="messages"] [aria-label="Unavailable emoji"]').length;
    const imgs = document.querySelectorAll('[data-testid="messages"] img').length;
    return slots.length === 4 && unavailable === 0 && imgs === 0 && slots.every((slot) => slot.textContent === ':party_fox:');
  });
  await waitForFrames(page);
  const after429 = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    return {
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      created: spies.createdUrls.length,
    };
  });
  assert.equal(imageFetches, 1, 'StrictMode issued exactly 1 initial image fetch');
  assert.deepEqual(after429.abortedImages, [], 'StrictMode replay aborted zero image fetches');
  assert.equal(after429.created, 0);

  // Focus retry recovers cleanly with 1 fetch across all 4 slots and 1 shared blob URL.
  imageStatus = 200;
  const retryRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 15_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await retryRes;
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 4 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  });
  await waitForFrames(page);
  const afterRecover = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    const srcs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')].map((img) => img.getAttribute('src'));
    return {
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      createdUrls: [...spies.createdUrls],
      uniqueSrcs: [...new Set(srcs)],
    };
  });
  assert.equal(imageFetches, 2, '1 initial 429 + 1 focus retry under StrictMode');
  assert.deepEqual(afterRecover.abortedImages, []);
  assert.equal(afterRecover.createdUrls.length, 1);
  assert.equal(afterRecover.uniqueSrcs.length, 1);
  const blobUrl = afterRecover.createdUrls[0]!;

  // Unmount React root and end session -> blobUrl is revoked immediately and exactly once.
  await evalBounded(page, () => {
    (window as any).__unmountRoot();
    (window as any).__harness.endSession();
  });
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), blobUrl);
  await waitForFrames(page);
  const afterUnmount = await evalBounded(page, () => ({
    revokedUrls: [...(window as any).__spies.revokedUrls],
  }));
  assert.deepEqual(afterUnmount.revokedUrls, [blobUrl]);
  assert.deepEqual(pageErrors, []);
});

test('decorateSpaceChatHtml marks legacy HTML <@id|name> mentions including HTML entities, preserves <pre><code> verbatim, and sanitizes XSS while NativeMentionContent leaves mention labels literal', async (t) => {
  let imageHits = 0;
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      messages: [
        {
          id: 'm-legacy-mentions',
          mode: 'html',
          decorate: true,
          user_id: 'u-member',
          user_kind: 'human',
          content:
            '<p><@u1|Alice :party_fox:> and &lt;@u2|Tom &amp; Co :party_fox:&gt; and &lt;@u3|Bob :party_fox:&gt; hi :party_fox:</p>' +
            '<pre><code>&lt;@u4|Code :party_fox:&gt;</code></pre>' +
            '<script>window.__xssFired = true;</script>' +
            '<p><img src="javascript:alert(1)" onerror="window.__xssFired = true"><a href="javascript:alert(1)">:party_fox:</a></p>',
        },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageHits += 1;
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.locator('[data-msg-id="m-legacy-mentions"] img[alt=":party_fox:"]').waitFor();
  await waitForFrames(page);
  const res = await evalBounded(page, () => {
    const root = document.querySelector('[data-msg-id="m-legacy-mentions"]')!;
    return {
      imgs: root.querySelectorAll('img[alt=":party_fox:"]').length,
      jsImgs: root.querySelectorAll('img[src^="javascript:"]').length,
      mentionImgs: root.querySelectorAll('[data-mention-name] img').length,
      mentionTexts: [...root.querySelectorAll('[data-mention-name]')].map((el) => el.textContent),
      codeText: root.querySelector('pre code')?.textContent || '',
      codeMentions: root.querySelectorAll('pre [data-mention-name], code [data-mention-name]').length,
      codeImgs: root.querySelectorAll('pre img, code img').length,
      scripts: root.querySelectorAll('script').length,
      onerrorCount: root.querySelectorAll('[onerror]').length,
      jsLinks: root.querySelectorAll('a[href^="javascript:"]').length,
      xssFired: Boolean((window as any).__xssFired),
      fullText: root.textContent || '',
    };
  });

  assert.equal(imageHits, 1);
  assert.equal(res.imgs, 1, 'only prose hi :party_fox: renders an image');
  assert.equal(res.jsImgs, 0, 'javascript: img src is stripped');
  assert.equal(res.mentionImgs, 0, 'legacy HTML mentions render zero custom emoji images');
  assert.deepEqual(res.mentionTexts, ['@Alice :party_fox:', '@Tom & Co :party_fox:', '@Bob :party_fox:']);
  assert.equal(res.codeText, '<@u4|Code :party_fox:>', '<pre><code> preserves raw mention syntax verbatim');
  assert.equal(res.codeMentions, 0, '<pre><code> never wraps mentions into spans');
  assert.equal(res.codeImgs, 0, '<pre><code> renders zero custom emoji images');
  assert.equal(res.scripts, 0);
  assert.equal(res.onerrorCount, 0);
  assert.equal(res.jsLinks, 0);
  assert.equal(res.xssFired, false);
  assert.ok(res.fullText.includes('@Alice :party_fox:') && res.fullText.includes('@Tom & Co :party_fox:') && res.fullText.includes('@Bob :party_fox:'));
  assert.deepEqual(pageErrors, []);
});

test('40 inline custom emoji messages and composer shortcode picker share 1 HTTP fetch and revoke immediately on 403, deletion, role demotion, and scope change', async (t) => {
  let catalog = [FOX_V1];
  let foxFetches = 0;
  let parrotStatus = 403;
  let guestApiCalls = 0;
  let trackGuestCalls = false;

  const fortyMessages = Array.from({ length: 40 }, (_, index) => ({
    id: `m-shared-${index}`,
    mode: index % 2 === 0 ? 'html' : 'markdown',
    user_id: 'u-admin',
    user_kind: 'human',
    content: index % 2 === 0 ? `<p>Message ${index} :party_fox:</p>` : `Message ${index} :party_fox:`,
  }));

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    initConfig: {
      scope: 'org-1:u-admin:s1:1',
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
      showComposer: true,
      composerCustomEmoji: true,
      messages: fortyMessages,
    },
    onApiRoute: async (route, url) => {
      const method = route.request().method();
      if (trackGuestCalls && (url.pathname.startsWith('/api/emoji') || url.pathname.startsWith('/api/files/emoji/'))) {
        guestApiCalls += 1;
      }
      if (url.pathname === '/api/emoji' && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname === `/api/emoji/${FOX_V1.id}` && method === 'DELETE') {
        catalog = catalog.filter((item) => item.id !== FOX_V1.id);
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true }),
        });
      }
      if (url.pathname === FOX_V1.image_url) {
        foxFetches += 1;
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      if (url.pathname === PARROT.image_url) {
        if (parrotStatus !== 200) {
          return route.fulfill({
            status: parrotStatus,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Forbidden' }),
          });
        }
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_B,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // 1. All 40 inline messages (20 HTML + 20 Markdown) share 1 HTTP fetch and 1 blob URL (clock paused at 0ms elapsed).
  const pausedClockStart = await evalBounded(page, () => Date.now());
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 40 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  }, undefined, { polling: 50 });
  const initialSummary = await evalBounded(page, () => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return {
      count: imgs.length,
      uniqueSrcs: [...new Set(imgs.map((img) => img.getAttribute('src') ?? ''))],
    };
  });
  assert.equal(initialSummary.count, 40);
  assert.equal(initialSummary.uniqueSrcs.length, 1);
  assert.equal(foxFetches, 1, '40 inline messages start exactly 1 HTTP fetch');
  const sharedSrc1 = initialSummary.uniqueSrcs[0]!;

  // 2. Composer shortcode picker (Workspace tab + search) reuses the EXACT SAME blob URL with 0 extra fetches.
  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  const pickerFoxImg = picker.locator('img[alt=":party_fox:"]');
  await pickerFoxImg.waitFor();
  assert.equal(await pickerFoxImg.getAttribute('src'), sharedSrc1, 'Workspace tab shares exact blob URL with 40 inline messages');
  assert.equal(foxFetches, 1, 'opening Workspace tab makes 0 extra HTTP fetches for :party_fox:');

  await picker.getByRole('textbox', { name: 'Search emoji' }).fill('party_fox');
  await pickerFoxImg.waitFor();
  assert.equal(await pickerFoxImg.getAttribute('src'), sharedSrc1, 'composer shortcode search shares exact blob URL with 40 inline messages');
  assert.equal(foxFetches, 1, 'searching :party_fox: in composer picker makes 0 extra HTTP fetches');

  await keyPress(page, 'Escape');
  await picker.waitFor({ state: 'detached' });

  // 3. 403 on a sibling custom emoji image immediately (0ms paused clock) revokes the shared :party_fox: blob URL across all 40 messages.
  catalog = [FOX_V1, PARROT];
  await page.clock.fastForward(1);
  const catalogWithParrot = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 15_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await waitWithPausedClockSteps(page, catalogWithParrot, 'catalogWithParrot');
  const clockBefore403 = await evalBounded(page, () => Date.now());
  const parrot403 = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === PARROT.image_url && res.status() === 403,
    { timeout: 15_000 },
  );
  await evalBounded(page, (msgs: unknown[]) => {
    (window as any).__harness.setMessages(msgs);
  }, [
    ...fortyMessages,
    { id: 'm-parrot-403', mode: 'markdown', user_id: 'u-admin', user_kind: 'human', content: 'Denied :own_parrot:' },
  ]);
  await parrot403;
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), sharedSrc1, { polling: 50 });
  await page.waitForFunction(() => {
    const foxSlots = [...document.querySelectorAll('[data-testid="messages"] [data-custom-emoji="party_fox"]')];
    const parrotSlots = [...document.querySelectorAll('[data-testid="messages"] [data-custom-emoji="own_parrot"]')];
    const unavailable = document.querySelectorAll('[data-testid="messages"] [aria-label="Unavailable emoji"]').length;
    const imgs = document.querySelectorAll('[data-testid="messages"] img').length;
    return (
      foxSlots.length === 40 &&
      parrotSlots.length === 1 &&
      unavailable === 0 &&
      imgs === 0 &&
      foxSlots.every((slot) => slot.textContent === ':party_fox:') &&
      parrotSlots[0]?.textContent === ':own_parrot:'
    );
  }, undefined, { polling: 50 });
  assert.equal(await evalBounded(page, () => Date.now()), clockBefore403, '403 revocation happened at 0ms elapsed clock time');

  // 4. Reload cleanly, then DELETE :party_fox: via Manage view -> immediately (0ms paused clock) revokes blob URL and restores literal :party_fox:.
  parrotStatus = 200;
  await evalBounded(page, (msgs: unknown[]) => {
    (window as any).__harness.setMessages(msgs);
  }, fortyMessages);
  const reloadRes = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === FOX_V1.image_url && res.status() === 200,
    { timeout: 15_000 },
  );
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      sessionCacheScope: 'org-1:u-admin:s1:2',
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
    });
  });
  await waitWithPausedClockSteps(page, reloadRes, 'reloadRes');
  await page.waitForFunction((prev: string) => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 40 && imgs.every((img) => {
      const src = img.getAttribute('src');
      return Boolean(src && src.startsWith('blob:') && src !== prev);
    });
  }, sharedSrc1, { polling: 50 });
  const sharedSrc2 = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  const clockBeforeDelete = await evalBounded(page, () => Date.now());

  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByRole('button', { name: 'Manage', exact: true }).click();
  await picker.getByRole('button', { name: 'Delete :party_fox:', exact: true }).click();
  const deleteRes = page.waitForResponse(
    (res: any) => res.request().method() === 'DELETE' && new URL(res.url()).pathname === `/api/emoji/${FOX_V1.id}`,
    { timeout: 15_000 },
  );
  await picker.getByRole('button', { name: 'Delete', exact: true }).click();
  await deleteRes;
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), sharedSrc2, { polling: 50 });
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length;
    const firstText = document.querySelector('[data-msg-id="m-shared-0"]')?.textContent || '';
    return imgs === 0 && firstText === 'Message 0 :party_fox:';
  }, undefined, { polling: 50 });
  assert.equal(await evalBounded(page, () => Date.now()), clockBeforeDelete, 'deletion revocation happened at 0ms elapsed clock time');
  await keyPress(page, 'Escape');
  await picker.waitFor({ state: 'detached' });

  // 5. Restore catalog, then demote role to guest -> immediate revocation (0ms paused clock), literal text, zero guest requests even when opening composer picker.
  catalog = [FOX_V1, PARROT];
  await page.clock.fastForward(1);
  const restoreRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 15_000 });
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await waitWithPausedClockSteps(page, restoreRes, 'restoreRes');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length === 40, undefined, { polling: 50 });
  const sharedSrc3 = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  const clockBeforeGuestDemote = await evalBounded(page, () => Date.now());

  trackGuestCalls = true;
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'guest' },
    });
  });
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), sharedSrc3, { polling: 50 });
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length;
    const firstText = document.querySelector('[data-msg-id="m-shared-0"]')?.textContent || '';
    return imgs === 0 && firstText === 'Message 0 :party_fox:';
  }, undefined, { polling: 50 });
  assert.equal(await evalBounded(page, () => Date.now()), clockBeforeGuestDemote, 'guest demotion revocation happened at 0ms elapsed clock time');
  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  await picker.waitFor();
  assert.equal(await countBounded(picker.getByRole('button', { name: 'Workspace' })), 0, 'guest sees no Workspace tab');
  await page.clock.runFor(50);
  assert.equal(guestApiCalls, 0, 'guest triggers zero /api/emoji or /api/files/emoji/* fetches');
  await keyPress(page, 'Escape');
  await picker.waitFor({ state: 'detached' });
  trackGuestCalls = false;

  // 6. Restore admin role, then switch session scope -> immediate revocation (0ms paused clock) and literal text when org-2 has empty catalog.
  const restoreCatalogAgain = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  const restoreAgain = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 15_000 });
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
    });
  });
  await waitWithPausedClockSteps(
    page,
    Promise.all([restoreCatalogAgain, restoreAgain]),
    'restoreCatalogAgain and restoreAgain',
  );
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length === 40, undefined, { polling: 50 });
  const sharedSrc4 = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  const clockBeforeScopeSwitch = await evalBounded(page, () => Date.now());

  catalog = [];
  const scopeSwitchCatalog = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      sessionCacheScope: 'org-2:u-other:s2:3',
      orgId: 'org-2',
      user: { id: 'u-other', name: 'Other User', email: 'other@deft.test', role: 'member' },
    });
  });
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), sharedSrc4, { polling: 50 });
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length;
    const firstText = document.querySelector('[data-msg-id="m-shared-0"]')?.textContent || '';
    return imgs === 0 && firstText === 'Message 0 :party_fox:';
  }, undefined, { polling: 50 });
  assert.equal(await evalBounded(page, () => Date.now()), clockBeforeScopeSwitch, 'scope switch revocation happened at 0ms elapsed clock time');
  await waitWithPausedClockSteps(page, scopeSwitchCatalog, 'scopeSwitchCatalog', { maxFakeMs: 400 });
  const finalClock = await evalBounded(page, () => Date.now());
  assert.ok(finalClock - pausedClockStart < 5_000, 'total fake clock time stayed well below the 45s idle TTL');
  assert.deepEqual(pageErrors, []);
});

test('unrelated catalog refresh while HTML inline emoji image fetch is in flight does not abort or duplicate the fetch, while matched updates still apply immediately', async (t) => {
  let catalog = [FOX_V1];
  let foxV1Fetches = 0;
  let foxV2Fetches = 0;
  let sawFoxV1!: () => void;
  const foxV1Arrived = new Promise<void>((resolve) => {
    sawFoxV1 = resolve;
  });
  let releaseFoxV1!: () => void;
  const foxV1Hold = new Promise<void>((resolve) => {
    releaseFoxV1 = resolve;
  });
  t.after(() => {
    releaseFoxV1();
  });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      messages: [
        {
          id: 'm-html-only',
          mode: 'html',
          user_id: 'u-member',
          user_kind: 'human',
          content: '<p>In flight :party_fox: and code <code>:own_parrot:</code></p>',
        },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname === FOX_V1.image_url) {
        foxV1Fetches += 1;
        sawFoxV1();
        await withTimeout(foxV1Hold, 'held HTML inline emoji fetch', 15_000).catch(() => {});
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      if (url.pathname === FOX_V2.image_url) {
        foxV2Fetches += 1;
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_B,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait for the HTML portal to mount and start the single in-flight fetch for :party_fox:.
  await withTimeout(foxV1Arrived, 'initial HTML fox image request', 15_000);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-msg-id="m-html-only"] [data-custom-emoji="party_fox"]')));
  await evalBounded(page, () => {
    const span = document.querySelector('[data-msg-id="m-html-only"] [data-custom-emoji="party_fox"]') as (Element & { __samePortal?: boolean }) | null;
    if (span) {
      span.__samePortal = true;
    }
  });

  // Trigger an unrelated catalog update (adding :own_parrot:) while :party_fox: image fetch is still in flight.
  catalog = [FOX_V1, PARROT];
  const unrelatedRefresh = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === '/api/emoji' && res.status() === 200,
    { timeout: 15_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await unrelatedRefresh;
  await waitForFrames(page);

  const duringFlight = await evalBounded(page, () => {
    const span = document.querySelector('[data-msg-id="m-html-only"] [data-custom-emoji="party_fox"]') as (Element & { __samePortal?: boolean }) | null;
    const spies = (window as any).__spies;
    return {
      samePortalNode: Boolean(span?.__samePortal),
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      unavailableAppearances: spies.getUnavailableAppearances(),
      foxFetches: spies.fetches.filter((f: any) => new URL(f.url).pathname === '/api/files/emoji/11111111-1111-4111-8111-111111111111.png').length,
    };
  });
  assert.equal(duringFlight.samePortalNode, true, 'unrelated catalog update keeps the existing HTML emoji portal span mounted');
  assert.deepEqual(duringFlight.abortedImages, [], 'unrelated catalog update does not abort the in-flight image fetch');
  assert.equal(duringFlight.unavailableAppearances, 0, 'unrelated catalog update causes zero Unavailable flashes');
  assert.equal(duringFlight.foxFetches, 1, 'unrelated catalog update does not start a duplicate image fetch');
  assert.equal(foxV1Fetches, 1);

  // Release the held fetch -> renders the single shared blob URL cleanly.
  const foxV1Res = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 15_000 });
  releaseFoxV1();
  await foxV1Res;
  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-html-only"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });
  const v1Src = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-msg-id="m-html-only"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  assert.equal(foxV1Fetches, 1);

  // When :party_fox: itself changes to a new id/image_url, the HTML portal updates immediately and revokes the old blob.
  catalog = [FOX_V2, PARROT];
  const v2Fetch = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V2.image_url, { timeout: 15_000 });
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await v2Fetch;
  await page.waitForFunction((prev: string) => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-html-only"] img[alt=":party_fox:"]');
    const src = img?.getAttribute('src');
    const spies = (window as any).__spies;
    return Boolean(src && src.startsWith('blob:') && src !== prev && spies.revokedUrls.includes(prev));
  }, v1Src);
  const v2Src = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-msg-id="m-html-only"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  assert.equal(foxV2Fetches, 1);

  // When :party_fox: is removed from the catalog, the HTML message restores literal :party_fox: and revokes v2Src.
  catalog = [PARROT];
  const removeRefresh = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 15_000 });
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await removeRefresh;
  await page.waitForFunction((prev: string) => {
    const root = document.querySelector('[data-msg-id="m-html-only"]');
    const spies = (window as any).__spies;
    return (
      Boolean(root) &&
      root!.querySelectorAll('img').length === 0 &&
      root!.textContent === 'In flight :party_fox: and code :own_parrot:' &&
      spies.revokedUrls.includes(prev)
    );
  }, v2Src);
  assert.deepEqual(pageErrors, []);
});

test('composer shortcode pick inserts word-boundary spaces around adjacent word characters while keeping spaced and Unicode picks unchanged', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: { showComposer: true, composerCustomEmoji: true },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const editor = page.locator('.deft-composer-editor');
  await editor.waitFor();

  const pickPartyFox = async () => {
    await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await picker.waitFor();
    await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
    await picker.getByRole('button', { name: ':party_fox:', exact: true }).click();
    await picker.waitFor({ state: 'visible' });
    await keyPress(page, 'Escape');
    await picker.waitFor({ state: 'detached' });
  };
  const clearEditor = async () => {
    await editor.click();
    await keyPress(page, 'ControlOrMeta+a');
    await keyPress(page, 'Backspace');
    await page.waitForFunction(() => (document.querySelector('.deft-composer-editor')?.textContent || '') === '');
  };

  // 1. After "hi" -> prepends space -> "hi :party_fox:"
  await editor.click();
  await keyType(page, 'hi');
  await pickPartyFox();
  assert.equal(await textContentBounded(editor), 'hi :party_fox:');

  // 2. Between "hi" and "there" -> pads both sides -> "hi :party_fox: there"
  await clearEditor();
  await keyType(page, 'hithere');
  for (let i = 0; i < 5; i += 1) await keyPress(page, 'ArrowLeft');
  await pickPartyFox();
  assert.equal(await textContentBounded(editor), 'hi :party_fox: there');

  // 3. After "Hello " -> no extra space -> "Hello :party_fox:"
  await clearEditor();
  await keyType(page, 'Hello ');
  await pickPartyFox();
  assert.equal(await textContentBounded(editor), 'Hello :party_fox:');

  // 4. Unicode emoji pick after "hi" stays unchanged ("hi🚀"), keeps picker open for consecutive picks, closes on Escape, and still records frequent.
  await clearEditor();
  await keyType(page, 'hi');
  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('textbox', { name: 'Search emoji' }).fill('rocket');
  const rocket = picker.locator('button:not([aria-label])').first();
  await rocket.waitFor();
  await rocket.click();
  await picker.waitFor({ state: 'visible' });
  assert.equal(await textContentBounded(editor), 'hi🚀');
  // Consecutive pick works while the picker stays open.
  await rocket.click();
  await picker.waitFor({ state: 'visible' });
  assert.equal(await textContentBounded(editor), 'hi🚀🚀');
  await keyPress(page, 'Escape');
  await picker.waitFor({ state: 'detached' });

  const frequent = await evalBounded(page, () => JSON.parse(localStorage.getItem('deft-frequent-emoji') || '{}'));
  assert.deepEqual(frequent, { '🚀': 2 }, 'Unicode picks recorded in frequent while custom shortcodes were never written');
  assert.deepEqual(pageErrors, []);
});

function assertCleanClipboardHtml(html: string, label: string): void {
  assert.ok(!/<img\b/i.test(html), `${label}: text/html must not contain <img> (got: ${html})`);
  assert.ok(!/blob:/i.test(html), `${label}: text/html must not contain blob: (got: ${html})`);
  assert.ok(!/font-size\s*:\s*0/i.test(html), `${label}: text/html must not contain font-size: 0 (got: ${html})`);
  assert.ok(!/transparent/i.test(html), `${label}: text/html must not contain transparent (got: ${html})`);
  assert.ok(!/display\s*:\s*none/i.test(html), `${label}: text/html must not contain display: none (got: ${html})`);
  assert.ok(!/position\s*:\s*absolute/i.test(html), `${label}: text/html must not contain position: absolute (got: ${html})`);
}

function makeRoomMessage(
  id: string,
  content: string,
  offsetSec = 0,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    space_id: 's1',
    parent_id: null,
    content,
    user_id: 'u-member',
    user_name: 'Mira Chen',
    user_avatar: null,
    user_kind: 'human',
    is_deleted: false,
    is_pinned: false,
    edited_at: null,
    created_at: new Date(Date.UTC(2026, 9, 22, 10, 0, offsetSec)).toISOString(),
    reactions: [],
    reply_count: 0,
    latest_reply_at: null,
    file_ids: [],
    files: [],
    metadata: {},
    ...extra,
  };
}

function createRoomThreadRouteHandler(options: {
  messages: Array<ReturnType<typeof makeRoomMessage>>;
  threadParent?: ReturnType<typeof makeRoomMessage>;
  threadReplies?: Array<ReturnType<typeof makeRoomMessage>>;
  catalog?: Array<typeof FOX_V1>;
  pendingActions?: Array<Record<string, unknown>>;
  documents?: Record<string, unknown>;
  posted: Array<{ content: string; parent_id?: string }>;
}) {
  let seq = 1;
  const catalog = options.catalog ?? [FOX_V1, PARROT_SHORT];
  const messages = [...options.messages];
  const replies = [...(options.threadReplies ?? [])];
  const pendingActions = options.pendingActions ?? [];

  return async (route: any, url: URL) => {
    const method = route.request().method();
    if (url.pathname === '/api/emoji' && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(catalog),
      });
    }
    if (url.pathname === FOX_V1.image_url) {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
        body: VALID_PNG_A,
      });
    }
    if (url.pathname === PARROT_SHORT.image_url || url.pathname === PARROT.image_url) {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
        body: VALID_PNG_B,
      });
    }
    if (url.pathname === MEMBER_AVATAR_URL && method === 'GET') {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
        body: VALID_PNG_A,
      });
    }
    if (/^\/api\/messages\/[^/]+$/.test(url.pathname) && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ messages }),
      });
    }
    if (/^\/api\/messages\/[^/]+$/.test(url.pathname) && method === 'POST') {
      const body = (route.request().postDataJSON?.() ?? {}) as { content?: string; parent_id?: string };
      options.posted.push({ content: body.content ?? '', parent_id: body.parent_id });
      const created = makeRoomMessage(`m-sent-${seq++}`, body.content ?? '', 60 + seq, {
        parent_id: body.parent_id ?? null,
      });
      if (body.parent_id) {
        replies.push(created);
      } else {
        messages.push(created);
      }
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(created),
      });
    }
    if (options.threadParent && url.pathname === `/api/messages/${options.threadParent.id}/thread` && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ parent: options.threadParent, replies }),
      });
    }
    if (/^\/api\/messages\/[^/]+\/thread-read$/.test(url.pathname) && method === 'POST') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    }
    if (/^\/api\/spaces\/[^/]+\/read$/.test(url.pathname) && method === 'POST') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    }
    if (/^\/api\/spaces\/[^/]+\/members$/.test(url.pathname) && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'u-member', name: 'Mira Chen', avatar_url: null, kind: 'human' }]),
      });
    }
    if (/^\/api\/spaces\/[^/]+\/pins$/.test(url.pathname) && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    }
    if (/^\/api\/spaces\/[^/]+\/documents$/.test(url.pathname) && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          options.documents ?? { linked_drive: null, can_link: false, shared: [], next_cursor: null },
        ),
      });
    }
    if (url.pathname === '/api/agent/actions/pending-by-space' && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pendingActions) });
    }
    if (
      (url.pathname === '/api/agent/actions/settled-by-space' || url.pathname === '/api/agent-employees') &&
      method === 'GET'
    ) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    }
    if (url.pathname === '/api/bookmarks' && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    }
    if (url.pathname === '/api/members' && method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'u-member', name: 'Mira Chen', avatar_url: null, kind: 'human' }]),
      });
    }
    if (url.pathname === '/api/groups' || url.pathname === '/api/tasks/search') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  };
}

async function selectNodeContents(page: any, selector: string): Promise<void> {
  const initial = await evalBounded(page, (sel: string) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`Missing element for selection: ${sel}`);
    (window as any).__blurFocusedComposerOutside(el);
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return {
      rangeCount: selection.rangeCount,
      collapsed: selection.rangeCount > 0 ? selection.getRangeAt(0).collapsed : true,
    };
  }, selector);
  await waitForFrames(page);
  const settlement = await evalBounded(
    page,
    ({ sel, initialRangeCount, initialCollapsed }: { sel: string; initialRangeCount: number; initialCollapsed: boolean }) => {
      const el = document.querySelector(sel);
      const selection = window.getSelection();
      if (!el || !selection) {
        return { ok: false, reason: !el ? 'missing target element' : 'missing selection' };
      }
      if (initialRangeCount === 0) {
        return selection.rangeCount === 0
          ? { ok: true, reason: '' }
          : { ok: false, reason: `expected empty selection, got rangeCount=${selection.rangeCount}` };
      }
      if (selection.rangeCount === 0) {
        return { ok: false, reason: 'selection rangeCount dropped to 0' };
      }
      const range = selection.getRangeAt(0);
      if (!initialCollapsed && range.collapsed) {
        return { ok: false, reason: 'non-collapsed selection collapsed' };
      }
      const nodeComposer = (node: Node | null): Element | null => {
        if (!node) return null;
        const elem = node instanceof Element ? node : node.parentElement;
        return elem?.closest('.deft-composer-editor') ?? null;
      };
      if (!el.closest('.deft-composer-editor')) {
        if (nodeComposer(range.commonAncestorContainer)) {
          return { ok: false, reason: 'selection commonAncestorContainer moved into .deft-composer-editor' };
        }
        const anchorComposer = nodeComposer(selection.anchorNode);
        const focusComposer = nodeComposer(selection.focusNode);
        if ((anchorComposer && !el.contains(anchorComposer)) || (focusComposer && !el.contains(focusComposer))) {
          return { ok: false, reason: 'selection endpoint moved into .deft-composer-editor' };
        }
      }
      if (!initialCollapsed && !(el.contains(range.commonAncestorContainer) || range.intersectsNode(el))) {
        return { ok: false, reason: 'selection no longer intersects target element' };
      }
      return { ok: true, reason: '' };
    },
    { sel: selector, initialRangeCount: initial.rangeCount, initialCollapsed: initial.collapsed },
  );
  if (!settlement.ok) {
    throw new Error(`Selection did not settle on ${selector}: ${settlement.reason}`);
  }
}

async function copyAndPasteIntoComposer(
  page: any,
  composerSelector = '.deft-composer-editor',
): Promise<{ plain: string; html: string; defaultPrevented: boolean }> {
  const beforeCounts = await evalBounded(page, () => ({
    copies: (window as any).__spies.copyEvents.length,
    pastes: (window as any).__spies.pasteEvents.length,
  }));
  await keyPress(page, 'ControlOrMeta+c');
  await page.waitForFunction(
    (expected: number) => (window as any).__spies.copyEvents.length > expected,
    beforeCounts.copies,
  );
  const editor = page.locator(composerSelector).first();
  await editor.click();
  await keyPress(page, 'ControlOrMeta+v');
  await page.waitForFunction(
    (expected: number) => (window as any).__spies.pasteEvents.length > expected,
    beforeCounts.pastes,
  );
  await evalBounded(
    page,
    (sel: string) =>
      new Promise<void>((resolve, reject) => {
        const deadline = performance.now() + 12_000;
        let last: {
          anchorNode: Node;
          anchorOffset: number;
          focusNode: Node;
          focusOffset: number;
        } | null = null;
        let stableFrames = 0;
        const step = () => {
          if (performance.now() >= deadline) {
            reject(new Error(`Composer selection did not settle in ${sel}`));
            return;
          }
          const composer = document.querySelector(sel);
          const selection = window.getSelection();
          const inside = Boolean(
            composer &&
            selection &&
            selection.rangeCount > 0 &&
            selection.anchorNode &&
            selection.focusNode &&
            composer.contains(selection.anchorNode) &&
            composer.contains(selection.focusNode),
          );
          if (inside && selection && selection.anchorNode && selection.focusNode) {
            const sameAsLast =
              last !== null &&
              last.anchorNode === selection.anchorNode &&
              last.anchorOffset === selection.anchorOffset &&
              last.focusNode === selection.focusNode &&
              last.focusOffset === selection.focusOffset;
            if (sameAsLast) {
              stableFrames += 1;
            } else {
              last = {
                anchorNode: selection.anchorNode,
                anchorOffset: selection.anchorOffset,
                focusNode: selection.focusNode,
                focusOffset: selection.focusOffset,
              };
              stableFrames = 1;
            }
            if (stableFrames >= 2) {
              resolve();
              return;
            }
          } else {
            last = null;
            stableFrames = 0;
          }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    composerSelector,
  );
  return evalBounded(page, () => {
    const spies = (window as any).__spies;
    const copy = spies.copyEvents[spies.copyEvents.length - 1];
    const paste = spies.pasteEvents[spies.pasteEvents.length - 1];
    return {
      plain: paste.plain as string,
      html: paste.html as string,
      defaultPrevented: Boolean(copy.defaultPrevented),
    };
  });
}

for (const surface of ['room', 'thread'] as const) {
  test(`team emoji in ${surface} messages from Defty, connected agents and older agent replies`, async (t) => {
    const parent = makeRoomMessage('root', 'Start', 0, { reply_count: 3 });
    const parent_id = surface === 'thread' ? parent.id : null;
    const messages = [
      makeRoomMessage('defty', 'Hello :party_fox: `:party_fox:` :not_in_catalog:', 1, {
        parent_id, user_id: 'u-defty', user_kind: 'agent',
      }),
      makeRoomMessage('agent', '<p>Done :party_fox: <code>:party_fox:</code></p>', 2, {
        parent_id, user_id: 'u-bot', user_kind: 'agent', metadata: { is_agent_reply: true },
      }),
      makeRoomMessage('legacy', 'Reply :party_fox: :Party_Fox:', 3, {
        parent_id, user_id: 'u-legacy', user_kind: null, metadata: { is_agent_reply: true },
      }),
    ];
    const threadParent = surface === 'thread' ? parent : undefined;
    const { page, pageErrors } = await mountPage(t, {
      initConfig: { surface, threadParent },
      onApiRoute: createRoomThreadRouteHandler({
        messages: threadParent ? [parent] : messages,
        threadParent,
        threadReplies: threadParent ? messages : [],
        posted: [],
      }),
    });
    const row = (id: string) => page.locator(
      surface === 'room' ? `[data-message-id="${id}"]` : `[data-thread-reply="${id}"]`,
    );
    for (const msg of messages) {
      await row(msg.id).locator('img[alt=":party_fox:"][src^="blob:"]').waitFor();
      assert.equal(await row(msg.id).locator('[data-custom-emoji]').count(), 1);
    }
    for (const id of ['defty', 'agent']) {
      assert.equal(await textContentBounded(row(id).locator('code')), ':party_fox:');
    }
    assert.match(await textContentBounded(row('defty')) ?? '', /:not_in_catalog:/);
    assert.match(await textContentBounded(row('legacy')) ?? '', /:Party_Fox:/);
    assert.deepEqual(pageErrors, []);
  });
}

test('copy, paste, and send preserves "Copy :party_fox: tail" in both a room (SpaceChat) and a thread (ThreadPanel)', async (t) => {
  // 1. Real SpaceChat room.
  const roomPosted: Array<{ content: string; parent_id?: string }> = [];
  const roomMsg = makeRoomMessage('m-room-copy', '<p>Copy :party_fox: tail</p>', 0);
  const { page: roomPage, pageErrors: roomErrors } = await mountPage(t, {
    initConfig: { surface: 'room' },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [roomMsg],
      posted: roomPosted,
    }),
  });

  await roomPage.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-message-id="m-room-copy"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });
  await selectNodeContents(roomPage, '[data-message-id="m-room-copy"] .message-content p');
  const roomClip = await copyAndPasteIntoComposer(roomPage);
  assert.equal(roomClip.defaultPrevented, true, 'room copy handler handled custom emoji');
  assert.equal(roomClip.plain, 'Copy :party_fox: tail', 'room text/plain preserves shortcode without stray newlines');
  assert.ok(roomClip.html.includes(':party_fox:'), `room text/html includes :party_fox: (got: ${roomClip.html})`);
  assert.ok(roomClip.html.includes('Copy') && roomClip.html.includes('tail'), `room text/html keeps surrounding text (got: ${roomClip.html})`);
  assertCleanClipboardHtml(roomClip.html, 'room copy');

  const roomEditor = roomPage.locator('.deft-composer-editor').first();
  assert.equal((await textContentBounded(roomEditor))?.trim(), 'Copy :party_fox: tail');
  const roomPostRes = roomPage.waitForResponse(
    (res: any) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/messages/s1',
    { timeout: 15_000 },
  );
  await roomPage.getByRole('button', { name: 'Send message from composer toolbar' }).click();
  await roomPostRes;
  assert.equal(roomPosted.length, 1);
  assert.equal(roomPosted[0]!.content, '<p>Copy :party_fox: tail</p>');
  assert.ok(!roomPosted[0]!.content.includes('<img'), `saved room HTML has no <img>: ${roomPosted[0]!.content}`);
  assert.deepEqual(roomErrors, []);

  // 2. Real ThreadPanel.
  const threadPosted: Array<{ content: string; parent_id?: string }> = [];
  const parentMsg = makeRoomMessage('m-thread-root', '<p>Thread starter</p>', 0, { reply_count: 1 });
  const replyMsg = makeRoomMessage('r-thread-copy', '<p>Copy :party_fox: tail</p>', 5, { parent_id: 'm-thread-root' });
  const { page: threadPage, pageErrors: threadErrors } = await mountPage(t, {
    initConfig: { surface: 'thread', threadParent: parentMsg },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [parentMsg],
      threadParent: parentMsg,
      threadReplies: [replyMsg],
      posted: threadPosted,
    }),
  });

  await threadPage.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-thread-reply="r-thread-copy"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });
  await selectNodeContents(threadPage, '[data-thread-reply="r-thread-copy"] .message-content p');
  const threadClip = await copyAndPasteIntoComposer(threadPage);
  assert.equal(threadClip.defaultPrevented, true, 'thread copy handler handled custom emoji');
  assert.equal(threadClip.plain, 'Copy :party_fox: tail', 'thread text/plain preserves shortcode without stray newlines');
  assert.ok(threadClip.html.includes(':party_fox:'), `thread text/html includes :party_fox: (got: ${threadClip.html})`);
  assert.ok(threadClip.html.includes('Copy') && threadClip.html.includes('tail'), `thread text/html keeps surrounding text (got: ${threadClip.html})`);
  assertCleanClipboardHtml(threadClip.html, 'thread copy');

  const threadEditor = threadPage.locator('.deft-composer-editor').first();
  assert.equal((await textContentBounded(threadEditor))?.trim(), 'Copy :party_fox: tail');
  const threadPostRes = threadPage.waitForResponse(
    (res: any) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/messages/s1',
    { timeout: 15_000 },
  );
  await threadPage.getByRole('button', { name: 'Send message from composer toolbar' }).click();
  await threadPostRes;
  assert.equal(threadPosted.length, 1);
  assert.equal(threadPosted[0]!.parent_id, 'm-thread-root');
  assert.equal(threadPosted[0]!.content, '<p>Copy :party_fox: tail</p>');
  assert.ok(!threadPosted[0]!.content.includes('<img'), `saved thread HTML has no <img>: ${threadPosted[0]!.content}`);
  assert.deepEqual(threadErrors, []);
});

test('two custom emoji in one message ("One :party_fox: two :parrot: end") round-trip cleanly through copy, paste, and send', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        { id: 'm-two', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>One :party_fox: two :parrot: end</p>' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1, PARROT_SHORT]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      if (url.pathname === PARROT_SHORT.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_B });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const fox = document.querySelector<HTMLImageElement>('[data-msg-id="m-two"] img[alt=":party_fox:"]');
    const parrot = document.querySelector<HTMLImageElement>('[data-msg-id="m-two"] img[alt=":parrot:"]');
    return Boolean(fox?.getAttribute('src')?.startsWith('blob:') && parrot?.getAttribute('src')?.startsWith('blob:'));
  });

  await selectNodeContents(page, '[data-msg-id="m-two"] p');
  const clip = await copyAndPasteIntoComposer(page);
  assert.equal(clip.defaultPrevented, true);
  assert.equal(clip.plain, 'One :party_fox: two :parrot: end');
  assert.ok(clip.html.includes(':party_fox:') && clip.html.includes(':parrot:'), `expected both shortcodes in html: ${clip.html}`);
  assertCleanClipboardHtml(clip.html, 'two custom emoji');

  await page.getByRole('button', { name: 'Send message from composer toolbar' }).click();
  await page.waitForFunction(() => JSON.parse(document.getElementById('sent')?.textContent || '[]').length === 1);
  const sent = await evalBounded(page, () => JSON.parse(document.getElementById('sent')?.textContent || '[]'));
  assert.equal(sent[0].text, 'One :party_fox: two :parrot: end');
  assert.ok(!sent[0].html.includes('<img'), `saved HTML has no <img>: ${sent[0].html}`);
  assert.deepEqual(pageErrors, []);
});

test('failed-to-load inline custom emoji (403, 404, 429, 500, network error) falls back to literal :party_fox: while reaction keeps Unavailable emoji and copy/paste/send preserves shortcode', async (t) => {
  const failureCases: Array<{ label: string; respond: (route: any) => Promise<void> }> = [
    { label: '403', respond: (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Forbidden' }) }) },
    { label: '404', respond: (route) => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found' }) }) },
    { label: '429', respond: (route) => route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Too many requests' }) }) },
    { label: '500', respond: (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Server error' }) }) },
    { label: 'network-error', respond: (route) => route.abort('failed') },
  ];

  for (const failure of failureCases) {
    const { page, pageErrors } = await mountPage(t, {
      initConfig: {
        showComposer: true,
        composerCustomEmoji: true,
        messages: [
          { id: 'm-agent-fail', mode: 'thread', user_id: 'u-defty', user_kind: 'agent', content: 'Reply :party_fox: here' },
          { id: 'm-fail', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Fail :party_fox: here</p>' },
        ],
        reactions: [{ emoji: 'custom:ce-fox-v1', count: 1, users: ['u-member'] }],
      },
      onApiRoute: async (route, url) => {
        if (url.pathname === '/api/emoji') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
        }
        if (url.pathname === FOX_V1.image_url) {
          return failure.respond(route);
        }
        return route.fulfill({ status: 404, body: '' });
      },
    });

    await page.waitForFunction(() => {
      const msg = document.querySelector('[data-msg-id="m-fail"]');
      const msgImgs = msg?.querySelectorAll('img').length ?? -1;
      const msgUnavailable = msg?.querySelectorAll('[aria-label="Unavailable emoji"]').length ?? -1;
      const rxUnavailable = document.querySelectorAll('[data-testid="reactions"] [aria-label="Unavailable emoji"]').length;
      const reply = document.querySelector('[data-msg-id="m-agent-fail"] .message-content');
      return reply?.textContent === 'Reply :party_fox: here' && !reply.querySelector('img')
        && msg?.textContent === 'Fail :party_fox: here' && msgImgs === 0 && msgUnavailable === 0 && rxUnavailable === 1;
    });

    await selectNodeContents(page, '[data-msg-id="m-fail"] p');
    const clip = await copyAndPasteIntoComposer(page);
    assert.equal(clip.plain, 'Fail :party_fox: here', `${failure.label}: plain text preserved`);
    assert.ok(clip.html.includes(':party_fox:'), `${failure.label}: html preserved`);
    assertCleanClipboardHtml(clip.html, `${failure.label} fallback copy`);

    await page.getByRole('button', { name: 'Send message from composer toolbar' }).click();
    await page.waitForFunction(() => JSON.parse(document.getElementById('sent')?.textContent || '[]').length === 1);
    const sent = await evalBounded(page, () => JSON.parse(document.getElementById('sent')?.textContent || '[]'));
    assert.equal(sent[0].text, 'Fail :party_fox: here', `${failure.label}: sent text preserved`);
    assert.deepEqual(pageErrors, [], `${failure.label}: zero page errors`);
  }
});

test('triple-click selects across inline custom emoji ("Copy :party_fox: tail") and copy/paste/send preserves the whole line', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        { id: 'm-triple-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Copy :party_fox: tail</p>' },
        { id: 'm-triple-next', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Next line below</p>' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-triple-html"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });

  // Triple-click on the "Copy" portion of the paragraph.
  const para = page.locator('[data-msg-id="m-triple-html"] p');
  const box = await withTimeout<any>(para.boundingBox(), 'para.boundingBox', 15_000);
  assert.ok(box, 'paragraph bounding box exists');
  await page.mouse.click(box.x + 12, box.y + box.height / 2, { clickCount: 3 });

  const selectedText = await evalBounded(page, () => window.getSelection()?.toString() ?? '');
  assert.ok(
    selectedText.includes('Copy') && selectedText.includes('tail'),
    `triple-click must select past the inline emoji (got selection "${selectedText}")`,
  );

  const clip = await copyAndPasteIntoComposer(page);
  assert.equal(clip.defaultPrevented, true);
  assert.equal(clip.plain, 'Copy :party_fox: tail', 'triple-click copy preserves exact single-line text without stray newlines');
  assert.ok(clip.html.includes('Copy') && clip.html.includes(':party_fox:') && clip.html.includes('tail'), `triple-click html preserves full line: ${clip.html}`);
  assertCleanClipboardHtml(clip.html, 'triple-click copy');

  await page.getByRole('button', { name: 'Send message from composer toolbar' }).click();
  await page.waitForFunction(() => JSON.parse(document.getElementById('sent')?.textContent || '[]').length === 1);
  const sent = await evalBounded(page, () => JSON.parse(document.getElementById('sent')?.textContent || '[]'));
  assert.equal(sent[0].text, 'Copy :party_fox: tail');
  assert.deepEqual(pageErrors, []);
});

test('copy handler covers cross-message selection in room and thread, leaves non-emoji selections native, and preserves mixed mention/link/list/paragraph formatting', async (t) => {
  // Edge case 1a: Room cross-message drag from a message WITHOUT an emoji into a message WITH an emoji,
  // spanning a blob user_avatar, a custom-emoji reaction, a transparent row wrapper, and a [hidden] placeholder.
  const roomMessages = [
    makeRoomMessage('m-plain-start', '<p>First plain message</p>', 0, {
      user_avatar: MEMBER_AVATAR_URL,
      reactions: [{ emoji: 'custom:ce-fox-v1', count: 2, users: ['u-member'] }],
    }),
    makeRoomMessage('m-emoji-end', '<p>Second :party_fox: message</p>', 600, {
      user_avatar: MEMBER_AVATAR_URL,
    }),
  ];
  const roomPendingAction = {
    id: 'p1',
    message_id: 'm-plain-start',
    action: 'create_task',
    agent_employee_id: null,
    employee_name: null,
    proposer: 'defty',
    params: { title: 'Follow up launch task', description: 'Check details', priority: 'p1' },
    approval_status: 'pending',
    approval_tier: 'quick',
    created_at: new Date(Date.UTC(2026, 9, 22, 10, 0, 1)).toISOString(),
    review_level: 'card',
    connected_tool: false,
    content_withheld: false,
    content_redacted: false,
    target: null,
  };
  const { page: roomPage, pageErrors: roomErrors } = await mountPage(t, {
    initConfig: { surface: 'room' },
    onApiRoute: createRoomThreadRouteHandler({
      messages: roomMessages,
      pendingActions: [roomPendingAction],
      posted: [],
    }),
  });
  await roomPage.waitForFunction(() => {
    const inlineImg = document.querySelector<HTMLImageElement>('[data-message-id="m-emoji-end"] .message-content img[alt=":party_fox:"]');
    const rxImg = document.querySelector<HTMLImageElement>('[data-message-id="m-plain-start"] button img[alt=":party_fox:"]');
    const avatarImg = document.querySelector<HTMLImageElement>('[data-message-id="m-emoji-end"] img[data-avatar="person"]');
    const hiddenPlace = document.querySelector('[data-message-id="m-plain-start"] span[hidden][data-approval-place="p1"]');
    return Boolean(
      inlineImg?.getAttribute('src')?.startsWith('blob:') &&
      rxImg?.getAttribute('src')?.startsWith('blob:') &&
      avatarImg?.getAttribute('src')?.startsWith('blob:') &&
      hiddenPlace,
    );
  });
  await evalBounded(roomPage, () => {
    const startP = document.querySelector('[data-message-id="m-plain-start"] .message-content p')!;
    const endP = document.querySelector('[data-message-id="m-emoji-end"] .message-content p')!;
    (window as any).__blurFocusedComposerOutside(startP, endP);
    const range = document.createRange();
    range.setStart(startP.firstChild!, 0);
    range.setEnd(endP.lastChild!, endP.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });
  const roomCrossClip = await copyAndPasteIntoComposer(roomPage);
  assert.equal(roomCrossClip.defaultPrevented, true, 'SpaceChat list container catches cross-message copy starting outside emoji message');
  assert.ok(
    roomCrossClip.plain.includes('First plain message') && roomCrossClip.plain.includes('Second :party_fox: message'),
    `room cross-message plain text preserves both messages (got: ${JSON.stringify(roomCrossClip.plain)})`,
  );
  assertCleanClipboardHtml(roomCrossClip.html, 'room cross-message copy');
  assert.ok(
    !roomCrossClip.html.includes('data-approval-place') && !roomCrossClip.html.includes('data-approval-source'),
    `room cross-message html strips hidden approval placeholders (${roomCrossClip.html})`,
  );
  const roomHiddenCount = await evalBounded(roomPage, (html: string) => {
    const d = document.createElement('div');
    d.innerHTML = html;
    return d.querySelectorAll('[hidden]').length;
  }, roomCrossClip.html);
  assert.equal(roomHiddenCount, 0, 'room cross-message html contains zero [hidden] elements');
  assert.ok(roomCrossClip.html.includes(':party_fox:'), 'room cross-message html contains :party_fox:');
  assert.deepEqual(roomErrors, []);

  // Edge case 1b: Thread cross-message drag from a reply WITHOUT an emoji into a reply WITH an emoji,
  // spanning a blob user_avatar, a custom-emoji reaction, a transparent row wrapper, and a [hidden] placeholder.
  const threadRoot = makeRoomMessage('m-t-root', '<p>Thread root</p>', 0, {
    reply_count: 2,
    user_avatar: MEMBER_AVATAR_URL,
  });
  const threadReplies = [
    makeRoomMessage('r-plain-start', '<p>Reply without emoji</p>', 5, {
      parent_id: 'm-t-root',
      user_avatar: MEMBER_AVATAR_URL,
      reactions: [{ emoji: 'custom:ce-fox-v1', count: 2, users: ['u-member'] }],
    }),
    makeRoomMessage('r-emoji-end', '<p>Reply with :party_fox: here</p>', 10, {
      parent_id: 'm-t-root',
      user_avatar: MEMBER_AVATAR_URL,
    }),
  ];
  const threadPendingAction = {
    ...roomPendingAction,
    message_id: 'r-plain-start',
  };
  const { page: threadPage, pageErrors: threadErrors } = await mountPage(t, {
    initConfig: { surface: 'thread', threadParent: threadRoot },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [threadRoot],
      threadParent: threadRoot,
      threadReplies,
      pendingActions: [threadPendingAction],
      posted: [],
    }),
  });
  await threadPage.waitForFunction(() => {
    const inlineImg = document.querySelector<HTMLImageElement>('[data-thread-reply="r-emoji-end"] .message-content img[alt=":party_fox:"]');
    const rxImg = document.querySelector<HTMLImageElement>('[data-thread-reply="r-plain-start"] button img[alt=":party_fox:"]');
    const avatarImg = document.querySelector<HTMLImageElement>('[data-thread-reply="r-emoji-end"] img[data-avatar="person"]');
    const hiddenPlace = document.querySelector('[data-thread-reply="r-plain-start"] span[hidden][data-approval-place="p1"]');
    return Boolean(
      inlineImg?.getAttribute('src')?.startsWith('blob:') &&
      rxImg?.getAttribute('src')?.startsWith('blob:') &&
      avatarImg?.getAttribute('src')?.startsWith('blob:') &&
      hiddenPlace,
    );
  });
  await evalBounded(threadPage, () => {
    const startP = document.querySelector('[data-thread-reply="r-plain-start"] .message-content p')!;
    const endP = document.querySelector('[data-thread-reply="r-emoji-end"] .message-content p')!;
    (window as any).__blurFocusedComposerOutside(startP, endP);
    const range = document.createRange();
    range.setStart(startP.firstChild!, 0);
    range.setEnd(endP.lastChild!, endP.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });
  const threadCrossClip = await copyAndPasteIntoComposer(threadPage);
  assert.equal(threadCrossClip.defaultPrevented, true, 'ThreadPanel container catches cross-message copy starting outside emoji reply');
  assert.ok(
    threadCrossClip.plain.includes('Reply without emoji') && threadCrossClip.plain.includes('Reply with :party_fox: here'),
    `thread cross-message plain text preserves both replies (got: ${JSON.stringify(threadCrossClip.plain)})`,
  );
  assertCleanClipboardHtml(threadCrossClip.html, 'thread cross-message copy');
  assert.ok(
    !threadCrossClip.html.includes('data-approval-place') && !threadCrossClip.html.includes('data-approval-source'),
    `thread cross-message html strips hidden approval placeholders (${threadCrossClip.html})`,
  );
  const threadHiddenCount = await evalBounded(threadPage, (html: string) => {
    const d = document.createElement('div');
    d.innerHTML = html;
    return d.querySelectorAll('[hidden]').length;
  }, threadCrossClip.html);
  assert.equal(threadHiddenCount, 0, 'thread cross-message html contains zero [hidden] elements');
  assert.ok(threadCrossClip.html.includes(':party_fox:'));
  assert.deepEqual(threadErrors, []);

  // Edge cases 2 & 3: No-emoji native copy (no preventDefault) and mixed mention + link + list + two paragraphs.
  const mixedHtml =
    '<p>Intro <@u1|Alice> and <a href="https://example.test/docs">docs</a></p>' +
    '<ul><li>Item :party_fox: one</li><li>Item two</li></ul>' +
    '<p>Second paragraph</p>';
  const plainRichHtml =
    '<p>Hello <@u1|Alice> check <a href="https://example.test">link</a> and <code>x = 1</code></p>' +
    '<ul><li>Alpha</li><li>Beta</li></ul>';
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        { id: 'm-no-emoji', mode: 'html', decorate: true, user_id: 'u-member', user_kind: 'human', content: plainRichHtml },
        { id: 'm-mixed', mode: 'html', decorate: true, user_id: 'u-member', user_kind: 'human', content: mixedHtml },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-mixed"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });

  // Edge case 2: Selection with no custom emoji -> handleCustomEmojiCopy does NOT call preventDefault().
  await selectNodeContents(page, '[data-msg-id="m-no-emoji"]');
  const beforeCopies = await evalBounded(page, () => (window as any).__spies.copyEvents.length);
  await keyPress(page, 'ControlOrMeta+c');
  await page.waitForFunction((n: number) => (window as any).__spies.copyEvents.length > n, beforeCopies);
  const noEmojiDefaultPrevented = await evalBounded(page, () => {
    const events = (window as any).__spies.copyEvents;
    return Boolean(events[events.length - 1].defaultPrevented);
  });
  assert.equal(noEmojiDefaultPrevented, false, 'copy without custom emoji must NOT call preventDefault()');

  // Edge case 3: Mixed mention, link, list, two paragraphs + custom emoji.
  await selectNodeContents(page, '[data-msg-id="m-mixed"]');
  const mixedClip = await copyAndPasteIntoComposer(page);
  assert.equal(mixedClip.defaultPrevented, true);
  assert.equal(
    mixedClip.plain,
    'Intro @Alice and docs\n\nItem :party_fox: one\nItem two\n\nSecond paragraph',
    'mixed text/plain preserves paragraph breaks, list line breaks, mention, link, and inline shortcode without stray newlines',
  );
  assertCleanClipboardHtml(mixedClip.html, 'mixed rich copy');
  assert.ok(mixedClip.html.includes('href="https://example.test/docs"'), `mixed html preserves <a> href: ${mixedClip.html}`);
  assert.ok(mixedClip.html.includes('<ul') && mixedClip.html.includes('<li'), `mixed html preserves <ul><li>: ${mixedClip.html}`);
  assert.ok(mixedClip.html.includes('<p>'), `mixed html preserves <p>: ${mixedClip.html}`);
  assert.ok(mixedClip.html.includes('@Alice') && mixedClip.html.includes('data-mention-name'), `mixed html preserves mention chip: ${mixedClip.html}`);
  assert.ok(mixedClip.html.includes('Item :party_fox: one'), `mixed html replaces custom emoji with :party_fox:: ${mixedClip.html}`);
  assert.deepEqual(pageErrors, []);
});

test('leading <pre> and <blockquote> via NativeMentionContent have 0px top-offset delta vs plain HTML, and plain-text http(s):// URLs skip custom emoji conversion', async (t) => {
  // 1. Check 0px delta for leading <pre> and leading <blockquote> inside REAL SpaceChat & ThreadPanel rendering (no extra wrapper around NativeMentionContent).
  const layoutMessages = [
    makeRoomMessage('m-plain-pre', '<pre><code>const a = 1;</code></pre>', 0),
    makeRoomMessage('m-nmc-pre', '<pre><code>const a = 1;</code></pre><p>:party_fox:</p>', 10),
    makeRoomMessage('m-plain-bq', '<blockquote><p>Quoted text</p></blockquote>', 20),
    makeRoomMessage('m-nmc-bq', '<blockquote><p>Quoted text</p></blockquote><p>:party_fox:</p>', 30),
    makeRoomMessage('m-url-only', '<p>http://x:8080/:party_fox:</p>', 40),
    makeRoomMessage('m-url-mixed', '<p>http://x:8080/:party_fox: and :party_fox:</p>', 50),
  ];

  const { page: roomPage, pageErrors: roomErrors } = await mountPage(t, {
    initConfig: { surface: 'room' },
    onApiRoute: createRoomThreadRouteHandler({ messages: layoutMessages, posted: [] }),
  });

  await roomPage.waitForFunction(() => {
    const preImg = document.querySelector<HTMLImageElement>('[data-message-id="m-nmc-pre"] img[alt=":party_fox:"]');
    const bqImg = document.querySelector<HTMLImageElement>('[data-message-id="m-nmc-bq"] img[alt=":party_fox:"]');
    const mixImg = document.querySelector<HTMLImageElement>('[data-message-id="m-url-mixed"] img[alt=":party_fox:"]');
    return Boolean(
      preImg?.getAttribute('src')?.startsWith('blob:') &&
      bqImg?.getAttribute('src')?.startsWith('blob:') &&
      mixImg?.getAttribute('src')?.startsWith('blob:'),
    );
  });

  const roomMeasurements = await evalBounded(roomPage, () => {
    const topOffset = (msgId: string, tag: string) => {
      const words = document.querySelector<HTMLElement>(`[data-message-id="${msgId}"] [data-knowledge-words]`)!;
      const block = words.querySelector<HTMLElement>(tag)!;
      return {
        delta: Math.round((block.getBoundingClientRect().top - words.getBoundingClientRect().top) * 100) / 100,
        marginTop: getComputedStyle(block).marginTop,
      };
    };
    const urlOnly = document.querySelector('[data-message-id="m-url-only"] .message-content')!;
    const urlMixed = document.querySelector('[data-message-id="m-url-mixed"] .message-content')!;
    return {
      plainPre: topOffset('m-plain-pre', 'pre'),
      nmcPre: topOffset('m-nmc-pre', 'pre'),
      plainBq: topOffset('m-plain-bq', 'blockquote'),
      nmcBq: topOffset('m-nmc-bq', 'blockquote'),
      urlOnlyImgs: urlOnly.querySelectorAll('img').length,
      urlOnlyText: urlOnly.textContent || '',
      urlMixedImgs: urlMixed.querySelectorAll('img').length,
      urlMixedText: urlMixed.textContent || '',
    };
  });

  assert.equal(roomMeasurements.nmcPre.marginTop, '0px', 'SpaceChat NativeMentionContent leading <pre> collapses top margin to 0px');
  assert.equal(roomMeasurements.nmcPre.delta, roomMeasurements.plainPre.delta, 'SpaceChat leading <pre> has 0px top-offset delta vs plain HTML');
  assert.equal(roomMeasurements.nmcBq.marginTop, '0px', 'SpaceChat NativeMentionContent leading <blockquote> collapses top margin to 0px');
  assert.equal(roomMeasurements.nmcBq.delta, roomMeasurements.plainBq.delta, 'SpaceChat leading <blockquote> has 0px top-offset delta vs plain HTML');
  assert.equal(roomMeasurements.urlOnlyImgs, 0, 'plain-text http://x:8080/:party_fox: renders zero custom emoji <img>');
  assert.equal(roomMeasurements.urlOnlyText, 'http://x:8080/:party_fox:', 'plain-text URL stays literal text');
  assert.equal(roomMeasurements.urlMixedImgs, 1, 'mixed URL + shortcode converts only the standalone :party_fox:');
  assert.ok(roomMeasurements.urlMixedText.includes('http://x:8080/:party_fox:'), 'URL part remains literal text');
  assert.deepEqual(roomErrors, []);

  // 2. Verify identical 0px delta for leading <pre> and <blockquote> in ThreadPanel too.
  const tParent = makeRoomMessage('m-t-layout-root', '<p>Layout check</p>', 0, { reply_count: 4 });
  const tReplies = [
    makeRoomMessage('r-plain-pre', '<pre><code>const a = 1;</code></pre>', 1, { parent_id: 'm-t-layout-root' }),
    makeRoomMessage('r-nmc-pre', '<pre><code>const a = 1;</code></pre><p>:party_fox:</p>', 2, { parent_id: 'm-t-layout-root' }),
    makeRoomMessage('r-plain-bq', '<blockquote><p>Quoted text</p></blockquote>', 3, { parent_id: 'm-t-layout-root' }),
    makeRoomMessage('r-nmc-bq', '<blockquote><p>Quoted text</p></blockquote><p>:party_fox:</p>', 4, { parent_id: 'm-t-layout-root' }),
  ];
  const { page: threadPage, pageErrors: threadErrors } = await mountPage(t, {
    initConfig: { surface: 'thread', threadParent: tParent },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [tParent],
      threadParent: tParent,
      threadReplies: tReplies,
      posted: [],
    }),
  });
  await threadPage.waitForFunction(() => {
    const preImg = document.querySelector<HTMLImageElement>('[data-thread-reply="r-nmc-pre"] img[alt=":party_fox:"]');
    const bqImg = document.querySelector<HTMLImageElement>('[data-thread-reply="r-nmc-bq"] img[alt=":party_fox:"]');
    return Boolean(preImg?.getAttribute('src')?.startsWith('blob:') && bqImg?.getAttribute('src')?.startsWith('blob:'));
  });
  const threadMeasurements = await evalBounded(threadPage, () => {
    const topOffset = (replyId: string, tag: string) => {
      const words = document.querySelector<HTMLElement>(`[data-thread-reply="${replyId}"] [data-knowledge-words]`)!;
      const block = words.querySelector<HTMLElement>(tag)!;
      return {
        delta: Math.round((block.getBoundingClientRect().top - words.getBoundingClientRect().top) * 100) / 100,
        marginTop: getComputedStyle(block).marginTop,
      };
    };
    return {
      plainPre: topOffset('r-plain-pre', 'pre'),
      nmcPre: topOffset('r-nmc-pre', 'pre'),
      plainBq: topOffset('r-plain-bq', 'blockquote'),
      nmcBq: topOffset('r-nmc-bq', 'blockquote'),
    };
  });
  assert.equal(threadMeasurements.nmcPre.marginTop, '0px', 'ThreadPanel NativeMentionContent leading <pre> collapses top margin to 0px');
  assert.equal(threadMeasurements.nmcPre.delta, threadMeasurements.plainPre.delta, 'ThreadPanel leading <pre> has 0px top-offset delta vs plain HTML');
  assert.equal(threadMeasurements.nmcBq.marginTop, '0px', 'ThreadPanel NativeMentionContent leading <blockquote> collapses top margin to 0px');
  assert.equal(threadMeasurements.nmcBq.delta, threadMeasurements.plainBq.delta, 'ThreadPanel leading <blockquote> has 0px top-offset delta vs plain HTML');
  assert.deepEqual(threadErrors, []);
});

test('balanced-paren URLs keep shortcodes inside URLs literal while unmatched closing parens allow trailing shortcodes', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      messages: [
        {
          id: 'm-url-paren-a',
          mode: 'html',
          user_id: 'u-member',
          user_kind: 'human',
          content: '<p>https://example.test/a(b)/:party_fox:</p>',
        },
        {
          id: 'm-url-paren-b',
          mode: 'html',
          user_id: 'u-member',
          user_kind: 'human',
          content: '<p>https://x.test/Foo_(:party_fox:)</p>',
        },
        {
          id: 'm-url-paren-c',
          mode: 'html',
          user_id: 'u-member',
          user_kind: 'human',
          content: '<p>(https://x.test/ok):party_fox:</p>',
        },
        {
          id: 'm-url-paren-md',
          mode: 'markdown',
          user_id: 'u-member',
          user_kind: 'human',
          content: 'https://example.test/a(b)/:party_fox: and https://x.test/Foo_(:party_fox:) and (https://x.test/ok) :party_fox:',
        },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const htmlImg = document.querySelector<HTMLImageElement>('[data-msg-id="m-url-paren-c"] img[alt=":party_fox:"]');
    const mdImg = document.querySelector<HTMLImageElement>('[data-msg-id="m-url-paren-md"] img[alt=":party_fox:"]');
    return Boolean(htmlImg?.getAttribute('src')?.startsWith('blob:') && mdImg?.getAttribute('src')?.startsWith('blob:'));
  });

  const result = await evalBounded(page, (fox: typeof FOX_V1) => {
    const h = (window as any).__emojiTextHelpers;
    const byName = h.buildCustomEmojiByName([fox]);
    const t0 = performance.now();
    const stressText = 'https://a.test/)'.repeat(5_000) + ':party_fox:';
    const stressRanges = h.findPlainUrlRanges(stressText);
    const stressMs = performance.now() - t0;
    return {
      helperCandidates: {
        balancedPath: h.hasCustomShortcodeCandidate('https://example.test/a(b)/:party_fox:'),
        balancedParenWrap: h.hasCustomShortcodeCandidate('https://x.test/Foo_(:party_fox:)'),
        unmatchedClose: h.hasCustomShortcodeCandidate('(https://x.test/ok):party_fox:'),
        twoWrappedUrls: h.hasCustomShortcodeCandidate('(https://a.test)(https://b.test/:party_fox:)'),
      },
      helperSplits: {
        balancedPath: h.splitCustomEmojiText('https://example.test/a(b)/:party_fox:', byName).map((p: any) => (p.type === 'text' ? p.value : `E:${p.item.id}`)),
        balancedParenWrap: h.splitCustomEmojiText('https://x.test/Foo_(:party_fox:)', byName).map((p: any) => (p.type === 'text' ? p.value : `E:${p.item.id}`)),
        unmatchedClose: h.splitCustomEmojiText('(https://x.test/ok):party_fox:', byName).map((p: any) => (p.type === 'text' ? p.value : `E:${p.item.id}`)),
      },
      stressCount: stressRanges.length,
      stressMs,
      dom: {
        aImgs: document.querySelectorAll('[data-msg-id="m-url-paren-a"] img').length,
        aText: document.querySelector('[data-msg-id="m-url-paren-a"]')?.textContent || '',
        bImgs: document.querySelectorAll('[data-msg-id="m-url-paren-b"] img').length,
        bText: document.querySelector('[data-msg-id="m-url-paren-b"]')?.textContent || '',
        cImgs: document.querySelectorAll('[data-msg-id="m-url-paren-c"] img[alt=":party_fox:"]').length,
        cText: document.querySelector('[data-msg-id="m-url-paren-c"]')?.textContent || '',
        mdImgs: document.querySelectorAll('[data-msg-id="m-url-paren-md"] img[alt=":party_fox:"]').length,
        mdText: document.querySelector('[data-msg-id="m-url-paren-md"]')?.textContent || '',
      },
    };
  }, FOX_V1);

  assert.deepEqual(result.helperCandidates, {
    balancedPath: false,
    balancedParenWrap: false,
    unmatchedClose: true,
    twoWrappedUrls: false,
  });
  assert.deepEqual(result.helperSplits, {
    balancedPath: ['https://example.test/a(b)/:party_fox:'],
    balancedParenWrap: ['https://x.test/Foo_(:party_fox:)'],
    unmatchedClose: ['(https://x.test/ok)', 'E:ce-fox-v1'],
  });
  assert.equal(result.stressCount, 5_000, 'linear URL scanner handles repeated unmatched closing parens');
  assert.ok(result.stressMs < 1_000, `URL scanner stayed linear (took ${result.stressMs}ms)`);
  assert.equal(result.dom.aImgs, 0);
  assert.equal(result.dom.aText, 'https://example.test/a(b)/:party_fox:');
  assert.equal(result.dom.bImgs, 0);
  assert.equal(result.dom.bText, 'https://x.test/Foo_(:party_fox:)');
  assert.equal(result.dom.cImgs, 1);
  assert.equal(result.dom.cText, '(https://x.test/ok)');
  assert.equal(result.dom.mdImgs, 1);
  assert.ok(
    result.dom.mdText.includes('https://example.test/a(b)/:party_fox:') &&
    result.dom.mdText.includes('https://x.test/Foo_(:party_fox:)') &&
    result.dom.mdText.includes('(https://x.test/ok)'),
    `markdown kept both balanced-paren URLs literal: ${result.dom.mdText}`,
  );
  assert.deepEqual(pageErrors, []);
});

test('copy preserves empty table cells, prunes empty partial-cell list items, preserves inline formatting through span, guards single-editable and malformed nodes, and stays linear on deep wrappers', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        {
          id: 'm-table',
          mode: 'html',
          user_id: 'u-member',
          user_kind: 'human',
          content: '<table><tbody><tr><td></td><td>:party_fox:</td><td></td></tr></tbody></table>',
        },
        {
          id: 'm-table-partial',
          mode: 'html',
          user_id: 'u-member',
          user_kind: 'human',
          content: '<table><tbody><tr><td><ul><li>old</li><li>:party_fox:</li></ul></td><td>next</td></tr></tbody></table>',
        },
        {
          id: 'm-em-span',
          mode: 'html',
          user_id: 'u-member',
          user_kind: 'human',
          content: '<p><em><span>Inside :party_fox: emphasis</span></em></p>',
        },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const tableImg = document.querySelector<HTMLImageElement>('[data-msg-id="m-table"] img[alt=":party_fox:"]');
    const partialImg = document.querySelector<HTMLImageElement>('[data-msg-id="m-table-partial"] img[alt=":party_fox:"]');
    const emImg = document.querySelector<HTMLImageElement>('[data-msg-id="m-em-span"] img[alt=":party_fox:"]');
    return Boolean(
      tableImg?.getAttribute('src')?.startsWith('blob:') &&
      partialImg?.getAttribute('src')?.startsWith('blob:') &&
      emImg?.getAttribute('src')?.startsWith('blob:'),
    );
  });

  // 1a. Empty leading/trailing <td> cells preserve tab alignment (\t:party_fox:\t).
  await selectNodeContents(page, '[data-msg-id="m-table"] tr');
  const tableClip = await copyAndPasteIntoComposer(page);
  assert.equal(tableClip.defaultPrevented, true);
  assert.equal(tableClip.plain, '\t:party_fox:\t', 'empty leading and trailing table cells preserve tab alignment');
  assertCleanClipboardHtml(tableClip.html, 'empty table cells copy');
  assert.equal((tableClip.html.match(/<td\b/gi) ?? []).length, 3, `expected 3 <td> cells in clipboard HTML: ${tableClip.html}`);
  assert.ok(tableClip.html.includes(':party_fox:'));

  // 1b. Partial cross-cell selection inside <td><ul><li>old</li><li>:party_fox:</li></ul></td> prunes the empty leading <li> while keeping <td>.
  await evalBounded(page, () => {
    const oldLi = document.querySelector('[data-msg-id="m-table-partial"] li')!;
    const cells = document.querySelectorAll('[data-msg-id="m-table-partial"] td');
    const nextCell = cells[1]!;
    (window as any).__blurFocusedComposerOutside(oldLi, nextCell);
    const range = document.createRange();
    range.setStart(oldLi.firstChild!, oldLi.firstChild!.textContent!.length);
    range.setEnd(nextCell.firstChild!, nextCell.firstChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });
  const partialTableClip = await copyAndPasteIntoComposer(page);
  assert.equal(partialTableClip.defaultPrevented, true);
  assert.equal(partialTableClip.plain, ':party_fox:\tnext', 'partial cross-cell copy omits empty leading list item and keeps cell tab');
  assertCleanClipboardHtml(partialTableClip.html, 'partial cross-cell list copy');
  const partialCellCheck = await evalBounded(page, (html: string) => {
    const div = document.createElement('div');
    div.innerHTML = html;
    const tds = [...div.querySelectorAll('td')];
    const lis = [...div.querySelectorAll('li')];
    return {
      tdCount: tds.length,
      liCount: lis.length,
      liTexts: lis.map((li) => li.textContent ?? ''),
    };
  }, partialTableClip.html);
  assert.equal(partialCellCheck.tdCount, 2, `partial cross-cell html preserves both <td> cells (got: ${partialTableClip.html})`);
  assert.deepEqual(partialCellCheck.liTexts, [':party_fox:'], `partial cross-cell html prunes empty leading <li> (got: ${partialTableClip.html})`);

  // 2. Selection inside <em><span>... :party_fox: ...</span></em> preserves <em> in clipboard text/html.
  await selectNodeContents(page, '[data-msg-id="m-em-span"] em > span');
  const emClip = await copyAndPasteIntoComposer(page);
  assert.equal(emClip.defaultPrevented, true);
  assert.equal(emClip.plain, 'Inside :party_fox: emphasis');
  assertCleanClipboardHtml(emClip.html, 'em span copy');
  assert.ok(
    /<em\b[^>]*>[\s\S]*Inside :party_fox: emphasis[\s\S]*<\/em>/i.test(emClip.html),
    `expected enclosing <em> preserved through inner <span> (got: ${emClip.html})`,
  );

  // Build synthetic fixture nodes inside and outside [data-testid="messages"] for editable, containment,
  // malformed attribute, hidden text, transparent chrome styles, and deep single-child wrapper tests.
  await evalBounded(page, () => {
    const messagesHost = document.querySelector('[data-testid="messages"]')!;
    const blobSrc =
      document.querySelector<HTMLImageElement>('[data-msg-id="m-em-span"] img[alt=":party_fox:"]')?.getAttribute('src') ??
      'blob:http://127.0.0.1/test-blob';

    const makeEmojiSpan = (name: string, withImg = true) => {
      const span = document.createElement('span');
      span.setAttribute('data-custom-emoji', name);
      if (withImg) {
        const img = document.createElement('img');
        img.src = blobSrc;
        img.alt = `:${name}:`;
        span.appendChild(img);
      } else {
        span.textContent = 'fallback';
      }
      return span;
    };

    // Bare contenteditable inside messages host.
    const ceBare = document.createElement('div');
    ceBare.setAttribute('data-testid', 'ce-bare');
    ceBare.setAttribute('contenteditable', '');
    ceBare.append('Bare ', makeEmojiSpan('party_fox'), ' end');
    messagesHost.appendChild(ceBare);

    // contenteditable="plaintext-only" inside messages host.
    const cePlain = document.createElement('div');
    cePlain.setAttribute('data-testid', 'ce-plaintext');
    cePlain.setAttribute('contenteditable', 'plaintext-only');
    cePlain.append('Plain ', makeEmojiSpan('party_fox'), ' end');
    messagesHost.appendChild(cePlain);

    // Non-editable sibling across an embedded input + textarea (cross-area selection must preserve :party_fox: without leaking .value).
    const crossEditableWrap = document.createElement('div');
    crossEditableWrap.setAttribute('data-testid', 'cross-editable');
    const preP = document.createElement('p');
    preP.append('Before ', makeEmojiSpan('party_fox'));
    const input = document.createElement('input');
    input.value = 'secret-input-val';
    const textarea = document.createElement('textarea');
    textarea.value = 'secret-textarea-val';
    const postP = document.createElement('p');
    postP.textContent = 'After';
    crossEditableWrap.append(preP, input, textarea, postP);
    messagesHost.appendChild(crossEditableWrap);

    // Malformed / empty data-custom-emoji attributes alone.
    const malformedEmpty = document.createElement('p');
    malformedEmpty.setAttribute('data-testid', 'malformed-empty');
    malformedEmpty.append('Empty ', makeEmojiSpan('', false), ' end');
    messagesHost.appendChild(malformedEmpty);

    const malformedBad = document.createElement('p');
    malformedBad.setAttribute('data-testid', 'malformed-bad');
    malformedBad.append('Bad ', makeEmojiSpan('bad-name!', false), ' end');
    messagesHost.appendChild(malformedBad);

    // Deeply nested single-child wrappers (45 levels deep) around an emoji + transparent chrome + hidden node.
    const deepRoot = document.createElement('div');
    deepRoot.setAttribute('data-testid', 'deep-wrappers');
    let cur: HTMLElement = deepRoot;
    for (let depth = 0; depth < 45; depth += 1) {
      const next = document.createElement(depth % 2 === 0 ? 'div' : 'span');
      if (depth === 0) {
        next.setAttribute(
          'style',
          'background-color: transparent; border: 1px solid transparent; outline-color: transparent;',
        );
      }
      cur.appendChild(next);
      cur = next;
    }
    const hiddenNode = document.createElement('span');
    hiddenNode.setAttribute('hidden', '');
    hiddenNode.textContent = 'HIDDEN_SHOULD_NOT_COPY';
    cur.append('Deep ', hiddenNode, makeEmojiSpan('party_fox'), ' end');
    messagesHost.appendChild(deepRoot);

    // Sibling element OUTSIDE [data-testid="messages"].
    const outside = document.createElement('div');
    outside.setAttribute('data-testid', 'outside-host');
    outside.append('Outside ', makeEmojiSpan('party_fox'), ' text');
    messagesHost.parentElement!.appendChild(outside);
  });

  const copyExpectNative = async (selectFn: () => void, label: string) => {
    await evalBounded(page, selectFn);
    const beforeCopies = await evalBounded(page, () => (window as any).__spies.copyEvents.length);
    await keyPress(page, 'ControlOrMeta+c');
    await page.waitForFunction((n: number) => (window as any).__spies.copyEvents.length > n, beforeCopies);
    const prevented = await evalBounded(page, () => {
      const events = (window as any).__spies.copyEvents;
      return Boolean(events[events.length - 1].defaultPrevented);
    });
    assert.equal(prevented, false, `${label}: must leave native copy untouched (!defaultPrevented)`);
  };

  // 3. Wholly inside bare contenteditable or contenteditable="plaintext-only" stays native; cross-area selections across form inputs or outside the message list rewrite :party_fox: without leaking form .value.
  await copyExpectNative(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="ce-bare"]')!;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }, 'bare contenteditable');

  await copyExpectNative(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="ce-plaintext"]')!;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }, 'contenteditable="plaintext-only"');

  await selectNodeContents(page, '[data-testid="cross-editable"]');
  const crossFormClip = await copyAndPasteIntoComposer(page);
  assert.equal(crossFormClip.defaultPrevented, true, 'cross-area selection spanning embedded form controls rewrites custom emoji');
  assert.equal(crossFormClip.plain, 'Before :party_fox:\n\nAfter');
  assert.ok(!crossFormClip.plain.includes('secret-input-val') && !crossFormClip.plain.includes('secret-textarea-val'), 'cross-area copy must not leak form .value into text/plain');
  assert.ok(!crossFormClip.html.includes('secret-input-val') && !crossFormClip.html.includes('secret-textarea-val'), 'cross-area copy must not leak form .value into text/html');
  assert.ok(crossFormClip.html.includes('Before :party_fox:') && crossFormClip.html.includes('After'));
  assertCleanClipboardHtml(crossFormClip.html, 'cross-editable form controls copy');

  await evalBounded(page, () => {
    const startEl = document.querySelector('[data-msg-id="m-em-span"] em > span')!;
    const outsideEl = document.querySelector('[data-testid="outside-host"]')!;
    (window as any).__blurFocusedComposerOutside(startEl, outsideEl);
    const range = document.createRange();
    range.setStart(startEl.firstChild!, 0);
    range.setEnd(outsideEl.lastChild!, outsideEl.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });
  const outsideCrossClip = await copyAndPasteIntoComposer(page);
  assert.equal(outsideCrossClip.defaultPrevented, true, 'document copy handler rewrites selections extending outside message list');
  assert.ok(
    outsideCrossClip.plain.includes('Inside :party_fox: emphasis') && outsideCrossClip.plain.includes('Outside :party_fox: text'),
    `cross-boundary plain text preserves shortcodes (got: ${JSON.stringify(outsideCrossClip.plain)})`,
  );
  assertCleanClipboardHtml(outsideCrossClip.html, 'selection extending outside message list');

  // 4. Malformed / empty data-custom-emoji attributes alone leave native copy untouched.
  await copyExpectNative(() => {
    const el = document.querySelector('[data-testid="malformed-empty"]')!;
    (window as any).__blurFocusedComposerOutside(el);
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }, 'empty data-custom-emoji attribute');

  await copyExpectNative(() => {
    const el = document.querySelector('[data-testid="malformed-bad"]')!;
    (window as any).__blurFocusedComposerOutside(el);
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }, 'malformed data-custom-emoji attribute');

  // 5. Deeply nested single-child wrappers (45 levels) complete promptly in linear time and strip hidden/transparent styles.
  await selectNodeContents(page, '[data-testid="deep-wrappers"]');
  const deepStart = Date.now();
  const deepClip = await copyAndPasteIntoComposer(page);
  const deepElapsedMs = Date.now() - deepStart;
  assert.equal(deepClip.defaultPrevented, true);
  assert.equal(deepClip.plain, 'Deep :party_fox: end');
  assert.ok(!deepClip.plain.includes('HIDDEN_SHOULD_NOT_COPY'), 'hidden text never leaks to text/plain');
  assert.ok(!deepClip.html.includes('HIDDEN_SHOULD_NOT_COPY'), 'hidden text never leaks to text/html');
  assert.ok(!/style=""/i.test(deepClip.html), `empty style attribute is removed (got: ${deepClip.html})`);
  assertCleanClipboardHtml(deepClip.html, 'deeply nested wrappers copy');
  assert.ok(deepElapsedMs < 5_000, `45 nested wrappers completed promptly (${deepElapsedMs}ms)`);
  assert.deepEqual(pageErrors, []);
});

test('cross-message copy removes clickable ProtectedImage blob attachments even with shortcode alt while preserving CustomEmojiReaction chips', async (t) => {
  const roomMessages = [
    makeRoomMessage('m-att-start', '<p>Attachment start</p>', 0, {
      files: [
        {
          id: 'f-fox-attachment',
          url: '/api/files/f-fox-attachment',
          name: ':party_fox:',
          type: 'image/png',
          size: VALID_PNG_A.length,
        },
      ],
      reactions: [{ emoji: 'custom:ce-parrot', count: 3, users: ['u-member'] }],
    }),
    makeRoomMessage('m-att-end', '<p>End :parrot: message</p>', 600),
  ];
  const baseHandler = createRoomThreadRouteHandler({
    messages: roomMessages,
    catalog: [FOX_V1, PARROT, PARROT_SHORT],
    posted: [],
  });
  const { page, pageErrors } = await mountPage(t, {
    initConfig: { surface: 'room' },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/files/f-fox-attachment' && route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return baseHandler(route, url);
    },
  });

  await page.waitForFunction(() => {
    const attachmentImg = document.querySelector<HTMLImageElement>(
      '[data-message-id="m-att-start"] button img[alt=":party_fox:"]',
    );
    const reactionImg = document.querySelector<HTMLImageElement>(
      '[data-message-id="m-att-start"] button img[data-custom-emoji-reaction][alt=":own_parrot:"]',
    );
    const inlineImg = document.querySelector<HTMLImageElement>(
      '[data-message-id="m-att-end"] .message-content img[alt=":parrot:"]',
    );
    return Boolean(
      attachmentImg?.getAttribute('src')?.startsWith('blob:') &&
      reactionImg?.getAttribute('src')?.startsWith('blob:') &&
      inlineImg?.getAttribute('src')?.startsWith('blob:'),
    );
  });

  const markerState = await evalBounded(page, () => {
    const attachmentImg = document.querySelector<HTMLImageElement>(
      '[data-message-id="m-att-start"] button img[alt=":party_fox:"]',
    );
    const reactionImg = document.querySelector<HTMLImageElement>(
      '[data-message-id="m-att-start"] button img[alt=":own_parrot:"]',
    );
    const inlineImg = document.querySelector<HTMLImageElement>(
      '[data-message-id="m-att-end"] .message-content img[alt=":parrot:"]',
    );
    return {
      attachmentHasMarker: attachmentImg?.hasAttribute('data-custom-emoji-reaction') ?? null,
      reactionHasMarker: reactionImg?.hasAttribute('data-custom-emoji-reaction') ?? null,
      inlineHasMarker: inlineImg?.hasAttribute('data-custom-emoji-reaction') ?? null,
    };
  });
  assert.deepEqual(markerState, {
    attachmentHasMarker: false,
    reactionHasMarker: true,
    inlineHasMarker: false,
  });

  await evalBounded(page, () => {
    const startP = document.querySelector('[data-message-id="m-att-start"] .message-content p')!;
    const endP = document.querySelector('[data-message-id="m-att-end"] .message-content p')!;
    (window as any).__blurFocusedComposerOutside(startP, endP);
    const range = document.createRange();
    range.setStart(startP.firstChild!, 0);
    range.setEnd(endP.lastChild!, endP.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });

  const clip = await copyAndPasteIntoComposer(page);
  assert.equal(clip.defaultPrevented, true, 'cross-message copy handled custom emoji');
  assert.ok(
    !clip.plain.includes(':party_fox:'),
    `clickable attachment alt=":party_fox:" must not become shortcode in text/plain (got: ${JSON.stringify(clip.plain)})`,
  );
  assert.ok(
    !clip.html.includes(':party_fox:'),
    `clickable attachment alt=":party_fox:" must not become shortcode in text/html (got: ${clip.html})`,
  );
  assert.ok(
    clip.plain.includes(':own_parrot:'),
    `real CustomEmojiReaction chip must be preserved as :own_parrot: in text/plain (got: ${JSON.stringify(clip.plain)})`,
  );
  assert.ok(
    clip.html.includes(':own_parrot:'),
    `real CustomEmojiReaction chip must be preserved as :own_parrot: in text/html (got: ${clip.html})`,
  );
  assert.ok(
    clip.plain.includes('Attachment start') && clip.plain.includes('End :parrot: message'),
    `cross-message plain text preserves start and end messages (got: ${JSON.stringify(clip.plain)})`,
  );
  assert.ok(!/blob:/i.test(clip.plain), `text/plain contains zero blob: URLs (got: ${JSON.stringify(clip.plain)})`);
  assertCleanClipboardHtml(clip.html, 'clickable attachment vs CustomEmojiReaction copy');
  assert.deepEqual(pageErrors, []);
});

test('document copy handles message-to-composer and composer-to-message selections, Ctrl+X in composer, page-title-to-message, and Ctrl+A', async (t) => {
  const roomMsg = makeRoomMessage('m-closing', '<p>closing :party_fox: line</p>', 0);
  const { page, pageErrors } = await mountPage(t, {
    initConfig: { surface: 'room', pageTitle: 'Launch Plan' },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [roomMsg],
      posted: [],
    }),
  });

  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-message-id="m-closing"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });

  const editor = page.locator('.deft-composer-editor').first();
  const resetComposerText = async (value: string) => {
    await editor.click();
    await keyPress(page, 'ControlOrMeta+a');
    await keyPress(page, 'Backspace');
    if (value) {
      await keyType(page, value);
    }
    await page.waitForFunction(
      (expected: string) => (document.querySelector('.deft-composer-editor')?.textContent ?? '').trim() === expected,
      value,
    );
  };

  // 1. Message list -> composer below ("closing :party_fox: line" -> composer).
  await resetComposerText('draft words');
  await evalBounded(page, () => {
    const msgP = document.querySelector('[data-message-id="m-closing"] .message-content p')!;
    const composer = document.querySelector<HTMLElement>('.deft-composer-editor')!;
    const composerP = composer.querySelector('p')!;
    const range = document.createRange();
    range.setStart(msgP.firstChild!, 0);
    range.setEnd(composerP.firstChild!, 5);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    composer.blur();
  });
  const forwardClip = await copyAndPasteIntoComposer(page);
  assert.equal(forwardClip.defaultPrevented, true, 'message-to-composer copy handles custom emoji');
  assert.ok(
    forwardClip.plain.includes('closing :party_fox: line') && forwardClip.plain.includes('draft'),
    `message-to-composer plain text preserves shortcode and composer tail (got: ${JSON.stringify(forwardClip.plain)})`,
  );
  assert.ok(forwardClip.html.includes(':party_fox:'), `message-to-composer html includes :party_fox: (got: ${forwardClip.html})`);
  assertCleanClipboardHtml(forwardClip.html, 'message-to-composer copy');

  // 2. Reverse direction: anchor inside composer (.ProseMirror) -> focus inside message list, with copy event.target inside contenteditable.
  await resetComposerText('draft words');
  const reverseSetup = await evalBounded(page, () => {
    const msgP = document.querySelector('[data-message-id="m-closing"] .message-content p')!;
    const composer = document.querySelector<HTMLElement>('.deft-composer-editor')!;
    const composerP = composer.querySelector('p')!;
    const sel = window.getSelection()!;
    sel.setBaseAndExtent(composerP.firstChild!, 5, msgP.firstChild!, 0);
    // Blur after setting selection so ProseMirror's focus timer does not overwrite the DOM range before Ctrl+C.
    composer.blur();
    (window as any).__reverseCopyTargetInEditable = false;
    document.addEventListener(
      'copy',
      (e) => {
        const target = e.target instanceof Node ? e.target : null;
        (window as any).__reverseCopyTargetInEditable = Boolean(target && composer.contains(target));
      },
      { capture: true, once: true },
    );
    return {
      anchorInComposer: Boolean(sel.anchorNode && composer.contains(sel.anchorNode)),
      focusInMsg: Boolean(sel.focusNode && msgP.contains(sel.focusNode)),
    };
  });
  assert.equal(reverseSetup.anchorInComposer, true, 'reverse selection anchor starts inside composer');
  assert.equal(reverseSetup.focusInMsg, true, 'reverse selection focus ends inside message list');
  const reverseClip = await copyAndPasteIntoComposer(page);
  const reverseTargetInEditable = await evalBounded(page, () => Boolean((window as any).__reverseCopyTargetInEditable));
  assert.equal(reverseTargetInEditable, true, 'reverse copy event.target was inside contenteditable composer');
  assert.equal(reverseClip.defaultPrevented, true, 'composer-to-message copy handles custom emoji even when event.target is inside contenteditable');
  assert.ok(
    reverseClip.plain.includes('closing :party_fox: line') && reverseClip.plain.includes('draft'),
    `composer-to-message plain text preserves shortcode and composer text (got: ${JSON.stringify(reverseClip.plain)})`,
  );
  assert.ok(reverseClip.html.includes(':party_fox:'), `composer-to-message html includes :party_fox: (got: ${reverseClip.html})`);
  assertCleanClipboardHtml(reverseClip.html, 'composer-to-message copy');

  // 2b. Focused contenteditable above message list -> ending inside message list (range.startContainer in contenteditable, range.endContainer in message list).
  const topEditableSetup = await evalBounded(page, () => {
    const title = document.querySelector('[data-testid="page-title"]')!;
    const topCe = document.createElement('div');
    topCe.setAttribute('data-testid', 'top-editable');
    topCe.setAttribute('contenteditable', 'true');
    const topP = document.createElement('p');
    topP.textContent = 'top editable note';
    topCe.appendChild(topP);
    title.insertAdjacentElement('afterend', topCe);
    topCe.focus();
    const msgP = document.querySelector('[data-message-id="m-closing"] .message-content p')!;
    const range = document.createRange();
    range.setStart(topP.firstChild!, 0);
    range.setEnd(msgP.lastChild!, msgP.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    (window as any).__topCeCopyTargetInEditable = false;
    document.addEventListener(
      'copy',
      (e) => {
        const target = e.target instanceof Node ? e.target : null;
        (window as any).__topCeCopyTargetInEditable = Boolean(target && topCe.contains(target));
      },
      { capture: true, once: true },
    );
    return document.activeElement === topCe;
  });
  assert.equal(topEditableSetup, true, 'top contenteditable is focused');
  const topEditableClip = await copyAndPasteIntoComposer(page);
  const topTargetInEditable = await evalBounded(page, () => {
    const hit = Boolean((window as any).__topCeCopyTargetInEditable);
    document.querySelector('[data-testid="top-editable"]')?.remove();
    return hit;
  });
  assert.equal(topTargetInEditable, true, 'top-editable copy event.target was inside focused contenteditable');
  assert.equal(topEditableClip.defaultPrevented, true, 'selection starting in focused contenteditable and ending in message list rewrites custom emoji');
  assert.ok(
    topEditableClip.plain.includes('top editable note') && topEditableClip.plain.includes('closing :party_fox: line'),
    `top-editable-to-message plain text preserves both regions (got: ${JSON.stringify(topEditableClip.plain)})`,
  );
  assert.ok(topEditableClip.html.includes(':party_fox:'), `top-editable-to-message html includes :party_fox: (got: ${topEditableClip.html})`);
  assertCleanClipboardHtml(topEditableClip.html, 'top-editable-to-message copy');

  // 3. Ctrl+X wholly inside composer still cuts natively.
  await resetComposerText('draft words');
  await evalBounded(page, () => {
    const composer = document.querySelector<HTMLElement>('.deft-composer-editor')!;
    const composerP = composer.querySelector('p')!;
    composer.focus();
    const range = document.createRange();
    range.setStart(composerP.firstChild!, 0);
    range.setEnd(composerP.firstChild!, 5);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await keyPress(page, 'ControlOrMeta+x');
  await page.waitForFunction(
    () => (document.querySelector('.deft-composer-editor')?.textContent ?? '').trim() === 'words',
  );
  const beforeCutPaste = await evalBounded(page, () => (window as any).__spies.pasteEvents.length);
  await keyPress(page, 'ControlOrMeta+v');
  await page.waitForFunction((n: number) => (window as any).__spies.pasteEvents.length > n, beforeCutPaste);
  const cutPaste = await evalBounded(page, () => {
    const events = (window as any).__spies.pasteEvents;
    return events[events.length - 1].plain as string;
  });
  assert.equal(cutPaste, 'draft', 'Ctrl+X inside composer places cut text on clipboard');

  // 4. Selection from page title into a message.
  await evalBounded(page, () => {
    const title = document.querySelector('[data-testid="page-title"]')!;
    const msgP = document.querySelector('[data-message-id="m-closing"] .message-content p')!;
    (window as any).__blurFocusedComposerOutside(title, msgP);
    const range = document.createRange();
    range.setStart(title.firstChild!, 0);
    range.setEnd(msgP.lastChild!, msgP.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });
  const titleClip = await copyAndPasteIntoComposer(page);
  assert.equal(titleClip.defaultPrevented, true, 'page-title-to-message copy handles custom emoji');
  assert.ok(
    titleClip.plain.includes('Launch Plan') && titleClip.plain.includes('closing :party_fox: line'),
    `page-title-to-message plain text preserves title and shortcode (got: ${JSON.stringify(titleClip.plain)})`,
  );
  assert.ok(
    titleClip.html.includes('Launch Plan') && titleClip.html.includes(':party_fox:'),
    `page-title-to-message html preserves title and shortcode (got: ${titleClip.html})`,
  );
  assertCleanClipboardHtml(titleClip.html, 'page-title-to-message copy');

  // 5. Ctrl+A across the page preserves :party_fox: cleanly in both text/html and text/plain.
  await resetComposerText('');
  await page.locator('[data-testid="page-title"]').click();
  await keyPress(page, 'ControlOrMeta+a');
  const selectedAllText = await evalBounded(page, () => window.getSelection()?.toString() ?? '');
  assert.ok(
    selectedAllText.includes('Launch Plan') && selectedAllText.includes('closing'),
    `Ctrl+A selected across the whole page (got: ${JSON.stringify(selectedAllText.slice(0, 120))})`,
  );
  const allClip = await copyAndPasteIntoComposer(page);
  assert.equal(allClip.defaultPrevented, true, 'Ctrl+A page copy handles custom emoji');
  assert.ok(
    allClip.plain.includes('Launch Plan') && allClip.plain.includes('closing :party_fox: line'),
    `Ctrl+A text/plain preserves page title and :party_fox: (got: ${JSON.stringify(allClip.plain)})`,
  );
  assert.ok(
    allClip.html.includes('Launch Plan') && allClip.html.includes(':party_fox:'),
    `Ctrl+A text/html preserves page title and :party_fox: (got: ${allClip.html})`,
  );
  assert.ok(!/<img\b/i.test(allClip.html) && !/blob:/i.test(allClip.html), `Ctrl+A html has no <img> or blob: (got: ${allClip.html})`);
  assert.ok(!/blob:/i.test(allClip.plain), `Ctrl+A text/plain has no blob: (got: ${JSON.stringify(allClip.plain)})`);
  assert.deepEqual(pageErrors, []);
});

test('document copy listener is ref-counted across room + thread, 10 room switches, and leaving chat, and preserves cross-surface room-to-thread shortcodes once', async (t) => {
  const threadParent = makeRoomMessage('m-rt-parent', '<p>Thread root</p>', 0, { reply_count: 1 });
  const roomMsg = makeRoomMessage('m-rt-room', '<p>Room :party_fox: message</p>', 5);
  const replyMsg = makeRoomMessage('r-rt-reply', '<p>Thread :parrot: reply</p>', 10, { parent_id: 'm-rt-parent' });
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      surface: 'room-and-thread',
      threadParent,
    },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [threadParent, roomMsg],
      threadParent,
      threadReplies: [replyMsg],
      posted: [],
    }),
  });

  await page.waitForFunction(() => {
    const roomImg = document.querySelector<HTMLImageElement>('[data-testid="real-room"] [data-message-id="m-rt-room"] img[alt=":party_fox:"]');
    const threadImg = document.querySelector<HTMLImageElement>('[data-testid="real-thread"] [data-thread-reply="r-rt-reply"] img[alt=":parrot:"]');
    return Boolean(roomImg?.getAttribute('src')?.startsWith('blob:') && threadImg?.getAttribute('src')?.startsWith('blob:'));
  });

  const initialListenerState = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    return {
      count: (window as any).__emojiTextHelpers.getDocumentCustomEmojiCopyListenerCount(),
      adds: [...spies.documentCopyAdds],
      removes: [...spies.documentCopyRemoves],
    };
  });
  assert.equal(initialListenerState.count, 1, 'room + thread open together share 1 document copy listener');
  assert.equal(initialListenerState.adds.length, 1, 'document.addEventListener("copy") called once on 0 -> 1');
  assert.equal(initialListenerState.adds[0].capture, false, 'document copy listener registers in bubble phase');
  assert.equal(initialListenerState.removes.length, 0);

  // Cross-surface selection from room message into thread reply preserves each shortcode exactly once.
  await evalBounded(page, () => {
    const roomP = document.querySelector('[data-testid="real-room"] [data-message-id="m-rt-room"] .message-content p')!;
    const replyP = document.querySelector('[data-testid="real-thread"] [data-thread-reply="r-rt-reply"] .message-content p')!;
    (window as any).__blurFocusedComposerOutside(roomP, replyP);
    const range = document.createRange();
    range.setStart(roomP.firstChild!, 0);
    range.setEnd(replyP.lastChild!, replyP.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });
  const crossSurfaceClip = await copyAndPasteIntoComposer(page);
  assert.equal(crossSurfaceClip.defaultPrevented, true);
  assert.ok(
    crossSurfaceClip.plain.includes('Room :party_fox: message') &&
      crossSurfaceClip.plain.includes('Thread :parrot: reply'),
    `cross-surface plain text includes both room and thread messages (got: ${JSON.stringify(crossSurfaceClip.plain)})`,
  );
  assert.equal((crossSurfaceClip.plain.match(/:party_fox:/g) ?? []).length, 1, 'room :party_fox: preserved exactly once in text/plain');
  assert.equal((crossSurfaceClip.plain.match(/:parrot:/g) ?? []).length, 1, 'thread :parrot: preserved exactly once in text/plain');
  assert.equal((crossSurfaceClip.html.match(/:party_fox:/g) ?? []).length, 1, 'room :party_fox: preserved exactly once in text/html');
  assert.equal((crossSurfaceClip.html.match(/:parrot:/g) ?? []).length, 1, 'thread :parrot: preserved exactly once in text/html');
  assertCleanClipboardHtml(crossSurfaceClip.html, 'room-to-thread cross-surface copy');

  // Closing thread while room stays open keeps count at 1 without removing listener.
  await evalBounded(page, () => (window as any).__harness.setShowThread(false));
  await page.locator('[data-testid="real-thread"]').waitFor({ state: 'detached' });
  const afterCloseThread = await evalBounded(page, () => ({
    count: (window as any).__emojiTextHelpers.getDocumentCustomEmojiCopyListenerCount(),
    removes: (window as any).__spies.documentCopyRemoves.length,
  }));
  assert.equal(afterCloseThread.count, 1, 'closing thread while room stays open keeps listener count at 1');
  assert.equal(afterCloseThread.removes, 0, 'closing thread does not remove document copy listener while room is open');

  // 10 room switches (mixing prop updates and full SpaceChat remounts) keep listener count at 1.
  for (let i = 2; i <= 11; i += 1) {
    const remount = i % 2 === 0;
    await evalBounded(page, ({ id, shouldRemount }: { id: string; shouldRemount: boolean }) => {
      (window as any).__harness.setRealSpace(id, shouldRemount);
    }, { id: `s${i}`, shouldRemount: remount });
    await waitForFrames(page);
    const count = await evalBounded(page, () => (window as any).__emojiTextHelpers.getDocumentCustomEmojiCopyListenerCount());
    assert.equal(count, 1, `listener count stays 1 after room switch #${i - 1} (space=s${i}, remount=${remount})`);
  }

  // Leaving chat drops listener count to 0 and balances addEventListener/removeEventListener.
  await evalBounded(page, () => (window as any).__harness.setSurface('none'));
  await page.locator('[data-testid="left-chat"]').waitFor();
  const afterLeave = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    return {
      count: (window as any).__emojiTextHelpers.getDocumentCustomEmojiCopyListenerCount(),
      adds: spies.documentCopyAdds.length,
      removes: spies.documentCopyRemoves.length,
    };
  });
  assert.equal(afterLeave.count, 0, 'leaving chat drops document copy listener count to 0');
  assert.equal(afterLeave.removes, afterLeave.adds, 'every registered document copy listener was removed on unmount');
  assert.deepEqual(pageErrors, []);
});

test('document copy leaves zero-emoji pages, pre-handled defaultPrevented events, and single-editable selections untouched', async (t) => {
  // 1. Page with zero custom emoji anywhere leaves native copy untouched.
  const plainMsg = makeRoomMessage('m-zero-emoji', '<p>Plain room message without emoji</p>', 0);
  const { page: plainPage, pageErrors: plainErrors } = await mountPage(t, {
    initConfig: { surface: 'room', pageTitle: 'Plain Room' },
    onApiRoute: createRoomThreadRouteHandler({ messages: [plainMsg], posted: [] }),
  });
  await plainPage.locator('[data-message-id="m-zero-emoji"] .message-content p').waitFor();
  await selectNodeContents(plainPage, '[data-message-id="m-zero-emoji"] .message-content p');
  const beforePlainCopy = await evalBounded(plainPage, () => (window as any).__spies.copyEvents.length);
  await keyPress(plainPage, 'ControlOrMeta+c');
  await plainPage.waitForFunction((n: number) => (window as any).__spies.copyEvents.length > n, beforePlainCopy);
  const plainPrevented = await evalBounded(plainPage, () => {
    const events = (window as any).__spies.copyEvents;
    return Boolean(events[events.length - 1].defaultPrevented);
  });
  assert.equal(plainPrevented, false, 'zero custom emoji anywhere leaves native copy untouched');
  assert.deepEqual(plainErrors, []);

  // 2. Pre-handled defaultPrevented event + all single-editable kinds (input, textarea, contenteditable="true", bare contenteditable, plaintext-only, .ProseMirror).
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        { id: 'm-prehandled', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Prehandled :party_fox: line</p>' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-prehandled"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });

  // Pre-handled bubble-phase copy listener on the message runs before document bubble listener and is left untouched.
  await evalBounded(page, () => {
    const msg = document.querySelector<HTMLElement>('[data-msg-id="m-prehandled"]')!;
    msg.addEventListener('copy', (e) => {
      e.clipboardData?.setData('text/plain', 'PREHANDLED_COPY');
      e.clipboardData?.setData('text/html', '<b>PREHANDLED_COPY</b>');
      e.preventDefault();
    });
  });
  await selectNodeContents(page, '[data-msg-id="m-prehandled"] p');
  const prehandledClip = await copyAndPasteIntoComposer(page);
  assert.equal(prehandledClip.defaultPrevented, true);
  assert.equal(prehandledClip.plain, 'PREHANDLED_COPY', 'pre-handled defaultPrevented copy is not overwritten by document listener');
  assert.ok(prehandledClip.html.includes('PREHANDLED_COPY') && !prehandledClip.html.includes(':party_fox:'), `pre-handled html untouched (got: ${prehandledClip.html})`);

  // Create single-editable fixtures: input, textarea, contenteditable="true" (with nested contenteditable="true"), bare contenteditable, plaintext-only.
  await evalBounded(page, () => {
    const main = document.querySelector('main')!;
    const blobSrc =
      document.querySelector<HTMLImageElement>('[data-msg-id="m-prehandled"] img[alt=":party_fox:"]')?.getAttribute('src') ??
      'blob:http://127.0.0.1/test-blob';

    const makeEmoji = () => {
      const span = document.createElement('span');
      span.setAttribute('data-custom-emoji', 'party_fox');
      const img = document.createElement('img');
      img.src = blobSrc;
      img.alt = ':party_fox:';
      span.appendChild(img);
      return span;
    };

    const input = document.createElement('input');
    input.setAttribute('data-testid', 'edit-input');
    input.value = 'Input :party_fox: text';

    const textarea = document.createElement('textarea');
    textarea.setAttribute('data-testid', 'edit-textarea');
    textarea.value = 'Textarea :party_fox: text';

    const ceTrue = document.createElement('div');
    ceTrue.setAttribute('data-testid', 'edit-ce-true');
    ceTrue.setAttribute('contenteditable', 'true');
    const nestedCe = document.createElement('span');
    nestedCe.setAttribute('contenteditable', 'true');
    nestedCe.append('nested ', makeEmoji());
    ceTrue.append('Outer ', nestedCe, ' end');

    const ceBare = document.createElement('div');
    ceBare.setAttribute('data-testid', 'edit-ce-bare');
    ceBare.setAttribute('contenteditable', '');
    ceBare.append('Bare ', makeEmoji(), ' end');

    const cePlain = document.createElement('div');
    cePlain.setAttribute('data-testid', 'edit-ce-plain');
    cePlain.setAttribute('contenteditable', 'plaintext-only');
    cePlain.append('Plain ', makeEmoji(), ' end');

    main.append(input, textarea, ceTrue, ceBare, cePlain);
  });

  const assertSingleEditableNative = async (setupFn: () => void, label: string) => {
    await evalBounded(page, setupFn);
    const before = await evalBounded(page, () => (window as any).__spies.copyEvents.length);
    await keyPress(page, 'ControlOrMeta+c');
    await page.waitForFunction((n: number) => (window as any).__spies.copyEvents.length > n, before);
    const prevented = await evalBounded(page, () => {
      const events = (window as any).__spies.copyEvents;
      return Boolean(events[events.length - 1].defaultPrevented);
    });
    assert.equal(prevented, false, `${label}: copy wholly inside one editable field must stay native (!defaultPrevented)`);
  };

  await assertSingleEditableNative(() => {
    const input = document.querySelector<HTMLInputElement>('[data-testid="edit-input"]')!;
    input.focus();
    input.select();
  }, 'input');

  await assertSingleEditableNative(() => {
    const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="edit-textarea"]')!;
    textarea.focus();
    textarea.select();
  }, 'textarea');

  await assertSingleEditableNative(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="edit-ce-true"]')!;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }, 'contenteditable="true" with nested contenteditable');

  await assertSingleEditableNative(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="edit-ce-bare"]')!;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }, 'bare contenteditable');

  await assertSingleEditableNative(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="edit-ce-plain"]')!;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }, 'contenteditable="plaintext-only"');

  // .ProseMirror composer copy: ProseMirror handles its own copy (writing data-pm-slice), and handleCustomEmojiCopy itself bails out on a single .ProseMirror editing host.
  const editor = page.locator('.deft-composer-editor').first();
  await editor.click();
  await keyPress(page, 'ControlOrMeta+a');
  await keyPress(page, 'Backspace');
  await keyType(page, 'Composer :party_fox: text');
  await keyPress(page, 'ControlOrMeta+a');
  const pmClip = await copyAndPasteIntoComposer(page);
  assert.equal(pmClip.plain, 'Composer :party_fox: text', '.ProseMirror native copy preserves text');
  assert.ok(pmClip.html.includes('data-pm-slice'), `.ProseMirror own copy payload stays untouched (got: ${pmClip.html})`);

  const pmHandlerPrevented = await evalBounded(page, () => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror')!;
    pm.focus();
    const range = document.createRange();
    range.selectNodeContents(pm);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const dt = new DataTransfer();
    const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: dt });
    Object.defineProperty(ev, 'target', { value: pm.firstElementChild ?? pm });
    (window as any).__emojiTextHelpers.handleCustomEmojiCopy(ev);
    return ev.defaultPrevented;
  });
  assert.equal(pmHandlerPrevented, false, 'handleCustomEmojiCopy leaves selection wholly inside .ProseMirror untouched (!defaultPrevented)');

  assert.deepEqual(pageErrors, []);
});

test('inline custom emoji uses pointer-events: none for loading placeholder, triple-click, click, and right-click while reaction img stays clickable', async (t) => {
  let sawImage!: () => void;
  const imageArrived = new Promise<void>((resolve) => {
    sawImage = resolve;
  });
  let releaseImage!: () => void;
  const imageHold = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  t.after(() => {
    releaseImage();
  });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      showInlineLink: true,
      messages: [
        { id: 'm-pe-line', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Copy :party_fox: tail</p>' },
      ],
      reactions: [{ emoji: 'custom:ce-fox-v1', count: 1, users: ['u-member'] }],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        sawImage();
        await withTimeout(imageHold, 'pointer-events image hold', 15_000).catch(() => {});
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // 1. Inline loading placeholder has pointer-events: none.
  await withTimeout(imageArrived, 'pointer-events image fetch', 15_000);
  await page.waitForFunction(() =>
    Boolean(document.querySelector('[data-msg-id="m-pe-line"] [data-custom-emoji="party_fox"] > span[aria-label=":party_fox:"]')),
  );
  const placeholderPointerEvents = await evalBounded(page, () => {
    const el = document.querySelector<HTMLElement>(
      '[data-msg-id="m-pe-line"] [data-custom-emoji="party_fox"] > span[aria-label=":party_fox:"]',
    )!;
    return getComputedStyle(el).pointerEvents;
  });
  assert.equal(placeholderPointerEvents, 'none', 'inline loading placeholder uses pointer-events: none');

  // 2. Release image -> inline img has pointer-events: none while reaction img keeps pointer-events !== none.
  const imgRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 15_000 });
  releaseImage();
  await imgRes;
  await page.waitForFunction(() => {
    const inlineImg = document.querySelector<HTMLImageElement>('[data-msg-id="m-pe-line"] img[alt=":party_fox:"]');
    const linkImg = document.querySelector<HTMLImageElement>('[data-testid="inline-emoji-link"] img[alt=":party_fox:"]');
    const rxImg = document.querySelector<HTMLImageElement>('[data-reaction-token="custom:ce-fox-v1"] img[alt=":party_fox:"]');
    return Boolean(
      inlineImg?.getAttribute('src')?.startsWith('blob:') &&
      linkImg?.getAttribute('src')?.startsWith('blob:') &&
      rxImg?.getAttribute('src')?.startsWith('blob:'),
    );
  });

  const pointerStyles = await evalBounded(page, () => {
    const inlineImg = document.querySelector<HTMLImageElement>('[data-msg-id="m-pe-line"] img[alt=":party_fox:"]')!;
    const rxImg = document.querySelector<HTMLImageElement>('[data-reaction-token="custom:ce-fox-v1"] img[alt=":party_fox:"]')!;
    return {
      inline: getComputedStyle(inlineImg).pointerEvents,
      reaction: getComputedStyle(rxImg).pointerEvents,
    };
  });
  assert.equal(pointerStyles.inline, 'none', 'inline custom emoji img has pointer-events: none');
  assert.notEqual(pointerStyles.reaction, 'none', 'reaction custom emoji img keeps pointer-events enabled');

  // 3. Clicking & right-clicking directly on the center of the inline img hits the enclosing row/text and link (never the img).
  await evalBounded(page, () => {
    const row = document.querySelector<HTMLElement>('[data-msg-id="m-pe-line"]')!;
    (window as any).__rowHitEvents = [];
    row.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      (window as any).__rowHitEvents.push({
        type: 'click',
        tag: target?.tagName.toLowerCase() ?? '',
        inParagraph: Boolean(target?.closest('[data-msg-id="m-pe-line"] p')),
      });
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const target = e.target instanceof Element ? e.target : null;
      (window as any).__rowHitEvents.push({
        type: 'contextmenu',
        tag: target?.tagName.toLowerCase() ?? '',
        inParagraph: Boolean(target?.closest('[data-msg-id="m-pe-line"] p')),
      });
    });
  });

  const inlineBox = await withTimeout<any>(
    page.locator('[data-msg-id="m-pe-line"] img[alt=":party_fox:"]').boundingBox(),
    'inlineImg.boundingBox',
    15_000,
  );
  assert.ok(inlineBox && inlineBox.width > 0 && inlineBox.height > 0, 'inline img has non-zero bounding box');
  const inlineCx = inlineBox.x + inlineBox.width / 2;
  const inlineCy = inlineBox.y + inlineBox.height / 2;

  const elementAtInline = await evalBounded(page, ({ x, y }: { x: number; y: number }) => {
    const hit = document.elementFromPoint(x, y);
    return {
      tag: hit?.tagName.toLowerCase() ?? '',
      inParagraph: Boolean(hit?.closest('[data-msg-id="m-pe-line"] p')),
    };
  }, { x: inlineCx, y: inlineCy });
  assert.notEqual(elementAtInline.tag, 'img', 'elementFromPoint at inline img center passes through img');
  assert.equal(elementAtInline.inParagraph, true, 'elementFromPoint at inline img center hits enclosing message paragraph');

  await page.mouse.click(inlineCx, inlineCy);
  await page.mouse.click(inlineCx, inlineCy, { button: 'right' });
  const rowHits = await evalBounded(page, () => (window as any).__rowHitEvents);
  assert.equal(rowHits.length, 2, 'click and right-click on inline img reached enclosing message row');
  assert.equal(rowHits[0].type, 'click');
  assert.notEqual(rowHits[0].tag, 'img');
  assert.equal(rowHits[0].inParagraph, true);
  assert.equal(rowHits[1].type, 'contextmenu');
  assert.notEqual(rowHits[1].tag, 'img');
  assert.equal(rowHits[1].inParagraph, true);

  // Also check click & right-click on an inline emoji inside an enclosing link.
  const linkImgBox = await withTimeout<any>(
    page.locator('[data-testid="inline-emoji-link"] img[alt=":party_fox:"]').boundingBox(),
    'linkImg.boundingBox',
    15_000,
  );
  assert.ok(linkImgBox && linkImgBox.width > 0 && linkImgBox.height > 0, 'link inline img has bounding box');
  const linkCx = linkImgBox.x + linkImgBox.width / 2;
  const linkCy = linkImgBox.y + linkImgBox.height / 2;
  await page.mouse.click(linkCx, linkCy);
  await page.mouse.click(linkCx, linkCy, { button: 'right' });
  const linkHits = await evalBounded(page, () => (window as any).__inlineLinkEvents ?? []);
  assert.equal(linkHits.length, 2, 'click and right-click on inline img inside link hit enclosing link');
  assert.equal(linkHits[0].type, 'click');
  assert.notEqual(linkHits[0].targetTag, 'img');
  assert.equal(linkHits[1].type, 'contextmenu');
  assert.notEqual(linkHits[1].targetTag, 'img');

  // 4. Triple-clicking directly on the center of the inline img selects the full line and copies :party_fox:.
  await page.mouse.click(inlineCx, inlineCy, { clickCount: 3 });
  const tripleSelected = await evalBounded(page, () => window.getSelection()?.toString() ?? '');
  assert.ok(
    tripleSelected.includes('Copy') && tripleSelected.includes('tail'),
    `triple-click on inline img center selects the full line (got: ${JSON.stringify(tripleSelected)})`,
  );
  const tripleClip = await copyAndPasteIntoComposer(page);
  assert.equal(tripleClip.defaultPrevented, true);
  assert.equal(tripleClip.plain, 'Copy :party_fox: tail');
  assert.ok(tripleClip.html.includes(':party_fox:'));
  assertCleanClipboardHtml(tripleClip.html, 'triple-click on inline img center copy');

  // 5. Reaction img keeps pointer-events enabled and clicking its center fires the reaction button click.
  const rxBox = await withTimeout<any>(
    page.locator('[data-reaction-token="custom:ce-fox-v1"] img[alt=":party_fox:"]').boundingBox(),
    'rxImg.boundingBox',
    15_000,
  );
  assert.ok(rxBox && rxBox.width > 0 && rxBox.height > 0, 'reaction img has non-zero bounding box');
  const rxCx = rxBox.x + rxBox.width / 2;
  const rxCy = rxBox.y + rxBox.height / 2;
  const elementAtRx = await evalBounded(page, ({ x, y }: { x: number; y: number }) => {
    const hit = document.elementFromPoint(x, y);
    return {
      tag: hit?.tagName.toLowerCase() ?? '',
      alt: hit?.getAttribute('alt') ?? '',
    };
  }, { x: rxCx, y: rxCy });
  assert.equal(elementAtRx.tag, 'img', 'reaction img still receives pointer hit-testing');
  assert.equal(elementAtRx.alt, ':party_fox:');
  await page.mouse.click(rxCx, rxCy);
  const reactionClicks = await evalBounded(page, () => (window as any).__reactionClicks ?? []);
  assert.deepEqual(reactionClicks, ['custom:ce-fox-v1'], 'clicking directly on reaction img fires reaction button click');
  assert.deepEqual(pageErrors, []);
});

test('copy excludes CSS-hidden room messages, hidden custom emoji, and hidden unsent composer draft while Docs tab is open beside a thread', async (t) => {
  // 1. Docs + CSS-hidden room messages (with :parrot:) + hidden unsent composer draft + visible open thread (with :party_fox:).
  const parentWithEmoji = makeRoomMessage('m-docs-parent', '<p>Thread root parent</p>', 0, { reply_count: 1 });
  const hiddenRoomMsg = makeRoomMessage('m-docs-hidden-room', '<p>Hidden room :parrot: secret message</p>', 5);
  const hiddenRoomMsg2 = makeRoomMessage('m-docs-hidden-room-2', '<p>Hidden room follow-up secret</p>', 8);
  const visibleThreadReply = makeRoomMessage('r-docs-visible-fox', '<p>Visible thread :party_fox: reply</p>', 10, {
    parent_id: 'm-docs-parent',
  });
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      surface: 'room-and-thread',
      threadParent: parentWithEmoji,
    },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [parentWithEmoji, hiddenRoomMsg, hiddenRoomMsg2],
      threadParent: parentWithEmoji,
      threadReplies: [visibleThreadReply],
      documents: {
        linked_drive: null,
        can_link: false,
        shared: [
          {
            id: 'doc-visible-1',
            title: 'Visible Launch Doc',
            home: { drive_name: 'Workspace', folder_name: null },
            role: 'edit',
            last_edited_at: null,
            last_edited_by: null,
          },
        ],
        next_cursor: null,
      },
      posted: [],
    }),
  });

  await page.waitForFunction(() => {
    const roomImg = document.querySelector<HTMLImageElement>(
      '[data-testid="real-room"] [data-message-id="m-docs-hidden-room"] img[alt=":parrot:"]',
    );
    const threadImg = document.querySelector<HTMLImageElement>(
      '[data-testid="real-thread"] [data-thread-reply="r-docs-visible-fox"] img[alt=":party_fox:"]',
    );
    return Boolean(
      roomImg?.getAttribute('src')?.startsWith('blob:') &&
      threadImg?.getAttribute('src')?.startsWith('blob:'),
    );
  });

  // Type an unsent draft in the room composer before switching to Docs.
  const roomEditor = page.locator('[data-testid="real-room"] .deft-composer-editor').first();
  await roomEditor.click();
  await keyType(page, 'Unsent secret room draft');
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="real-room"] .deft-composer-editor')?.textContent ?? '').includes('Unsent secret room draft'),
  );

  // Switch the room to Docs (keeps room messages and composer mounted with className="hidden").
  await page.locator('[data-testid="real-room"] [data-chat-tabs]').getByRole('tab', { name: 'Docs' }).click();
  await page.locator('[data-testid="real-room"]').getByText('Visible Launch Doc').waitFor();

  const hiddenDomCheck = await evalBounded(page, () => {
    const room = document.querySelector('[data-testid="real-room"]')!;
    const msgEl = room.querySelector<HTMLElement>('[data-message-id="m-docs-hidden-room"]')!;
    const msgScrollHidden = msgEl.closest<HTMLElement>('.hidden');
    const composerEl = room.querySelector<HTMLElement>('.deft-composer-editor')!;
    const composerHidden = composerEl.closest<HTMLElement>('.hidden');
    return {
      msgMounted: Boolean(msgEl),
      msgWrapperDisplay: msgScrollHidden ? getComputedStyle(msgScrollHidden).display : null,
      msgOwnDisplay: getComputedStyle(msgEl).display,
      composerMounted: Boolean(composerEl),
      composerWrapperDisplay: composerHidden ? getComputedStyle(composerHidden).display : null,
      composerHasDraft: (composerEl.textContent ?? '').includes('Unsent secret room draft'),
    };
  });
  assert.equal(hiddenDomCheck.msgMounted, true, 'hidden room message stays mounted behind Docs tab');
  assert.equal(hiddenDomCheck.msgWrapperDisplay, 'none', 'room message list wrapper is CSS display: none');
  assert.notEqual(hiddenDomCheck.msgOwnDisplay, 'none', 'child message row does not inherit display: none');
  assert.equal(hiddenDomCheck.composerMounted, true, 'hidden room composer stays mounted behind Docs tab');
  assert.equal(hiddenDomCheck.composerWrapperDisplay, 'none', 'room composer wrapper is CSS display: none');
  assert.equal(hiddenDomCheck.composerHasDraft, true, 'unsent draft remains mounted inside hidden room composer');

  // Cross-surface selection from visible Docs title through the hidden room messages/draft into the visible thread reply.
  await evalBounded(page, () => {
    const room = document.querySelector('[data-testid="real-room"]')!;
    const walker = document.createTreeWalker(room, NodeFilter.SHOW_TEXT);
    let docText: Text | null = null;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if ((node.nodeValue ?? '').includes('Visible Launch Doc')) {
        docText = node;
        break;
      }
    }
    const threadP = document.querySelector('[data-testid="real-thread"] [data-thread-reply="r-docs-visible-fox"] .message-content p')!;
    if (!docText || !threadP.lastChild) {
      throw new Error('Missing Visible Launch Doc or visible thread reply text node');
    }
    (window as any).__blurFocusedComposerOutside(docText, threadP);
    const range = document.createRange();
    range.setStart(docText, 0);
    range.setEnd(threadP.lastChild, threadP.lastChild.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });

  const docsToThreadClip = await copyAndPasteIntoComposer(page, '[data-testid="real-thread"] .deft-composer-editor');
  assert.equal(docsToThreadClip.defaultPrevented, true, 'visible thread :party_fox: activates custom emoji copy');
  assert.ok(
    docsToThreadClip.plain.includes('Visible Launch Doc') &&
      docsToThreadClip.plain.includes('Visible thread :party_fox: reply'),
    `text/plain keeps visible Docs + thread :party_fox: (got: ${JSON.stringify(docsToThreadClip.plain)})`,
  );
  assert.ok(
    docsToThreadClip.html.includes('Visible Launch Doc') &&
      docsToThreadClip.html.includes(':party_fox:'),
    `text/html keeps visible Docs + thread :party_fox: (got: ${docsToThreadClip.html})`,
  );
  assert.equal(
    (docsToThreadClip.plain.match(/Thread root parent/g) ?? []).length,
    1,
    `thread parent copied once from visible thread, not duplicated from hidden room list (got: ${JSON.stringify(docsToThreadClip.plain)})`,
  );
  assert.equal(
    (docsToThreadClip.html.match(/Thread root parent/g) ?? []).length,
    1,
    `thread parent HTML copied once from visible thread, not duplicated from hidden room list (got: ${docsToThreadClip.html})`,
  );
  for (const forbidden of ['Hidden room', 'Hidden room follow-up secret', ':parrot:', 'Unsent secret room draft']) {
    assert.ok(
      !docsToThreadClip.plain.includes(forbidden),
      `text/plain must exclude hidden content "${forbidden}" (got: ${JSON.stringify(docsToThreadClip.plain)})`,
    );
    assert.ok(
      !docsToThreadClip.html.includes(forbidden),
      `text/html must exclude hidden content "${forbidden}" (got: ${docsToThreadClip.html})`,
    );
  }
  assertCleanClipboardHtml(docsToThreadClip.html, 'Docs to thread with hidden room messages/draft');
  assert.deepEqual(pageErrors, []);

  // 2. Docs + CSS-hidden room message WITH :party_fox: + visible open thread with NO custom emoji -> native copy untouched.
  const parentPlain = makeRoomMessage('m-docs-plain-parent', '<p>Plain thread root parent</p>', 0, { reply_count: 1 });
  const hiddenRoomEmojiOnly = makeRoomMessage('m-docs-hidden-fox', '<p>Hidden room :party_fox: only</p>', 5);
  const plainThreadReply = makeRoomMessage('r-docs-plain-reply', '<p>Plain visible thread reply</p>', 10, {
    parent_id: 'm-docs-plain-parent',
  });
  const { page: plainPage, pageErrors: plainErrors } = await mountPage(t, {
    initConfig: {
      surface: 'room-and-thread',
      threadParent: parentPlain,
    },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [parentPlain, hiddenRoomEmojiOnly],
      threadParent: parentPlain,
      threadReplies: [plainThreadReply],
      documents: {
        linked_drive: null,
        can_link: false,
        shared: [
          {
            id: 'doc-visible-2',
            title: 'Visible Plain Doc',
            home: { drive_name: 'Workspace', folder_name: null },
            role: 'edit',
            last_edited_at: null,
            last_edited_by: null,
          },
        ],
        next_cursor: null,
      },
      posted: [],
    }),
  });

  await plainPage.waitForFunction(() => {
    const roomImg = document.querySelector<HTMLImageElement>(
      '[data-testid="real-room"] [data-message-id="m-docs-hidden-fox"] img[alt=":party_fox:"]',
    );
    const replyP = document.querySelector('[data-testid="real-thread"] [data-thread-reply="r-docs-plain-reply"] .message-content p');
    return Boolean(roomImg?.getAttribute('src')?.startsWith('blob:') && replyP);
  });

  const plainRoomEditor = plainPage.locator('[data-testid="real-room"] .deft-composer-editor').first();
  await plainRoomEditor.click();
  await keyType(plainPage, 'Hidden draft never leaked');
  await plainPage.locator('[data-testid="real-room"] [data-chat-tabs]').getByRole('tab', { name: 'Docs' }).click();
  await plainPage.locator('[data-testid="real-room"]').getByText('Visible Plain Doc').waitFor();

  await evalBounded(plainPage, () => {
    const room = document.querySelector('[data-testid="real-room"]')!;
    const walker = document.createTreeWalker(room, NodeFilter.SHOW_TEXT);
    let docText: Text | null = null;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if ((node.nodeValue ?? '').includes('Visible Plain Doc')) {
        docText = node;
        break;
      }
    }
    const replyP = document.querySelector('[data-testid="real-thread"] [data-thread-reply="r-docs-plain-reply"] .message-content p')!;
    if (!docText || !replyP.lastChild) {
      throw new Error('Missing Visible Plain Doc or plain thread reply');
    }
    (window as any).__blurFocusedComposerOutside(docText, replyP);
    const range = document.createRange();
    range.setStart(docText, 0);
    range.setEnd(replyP.lastChild, replyP.lastChild.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });

  const plainDocsClip = await copyAndPasteIntoComposer(plainPage, '[data-testid="real-thread"] .deft-composer-editor');
  assert.equal(plainDocsClip.defaultPrevented, false, 'hidden room custom emoji alone must NOT trigger custom copy handler');
  assert.ok(
    plainDocsClip.plain.includes('Visible Plain Doc') &&
      plainDocsClip.plain.includes('Plain visible thread reply'),
    `native copy preserves visible Docs and thread text (got: ${JSON.stringify(plainDocsClip.plain)})`,
  );
  assert.equal(
    (plainDocsClip.plain.match(/Plain thread root parent/g) ?? []).length,
    1,
    `plain thread parent copied once from visible thread (got: ${JSON.stringify(plainDocsClip.plain)})`,
  );
  for (const forbidden of ['Hidden room', ':party_fox:', 'Hidden draft never leaked']) {
    assert.ok(
      !plainDocsClip.plain.includes(forbidden),
      `native text/plain must not leak hidden content "${forbidden}" (got: ${JSON.stringify(plainDocsClip.plain)})`,
    );
    assert.ok(
      !plainDocsClip.html.includes(forbidden),
      `native text/html must not leak hidden content "${forbidden}" (got: ${plainDocsClip.html})`,
    );
  }
  assert.deepEqual(plainErrors, []);
});

test('copy handles visibility: hidden with nested visibility: visible descendants, excludes form controls across cross-area selections, and handles hidden/form boundary starts', async (t) => {
  // 1. visibility: hidden wrapper containing hidden text + hidden :party_fox: AND nested visibility: visible child.
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        { id: 'm-vis-seed', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Visible :party_fox: anchor</p>' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-vis-seed"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });

  await evalBounded(page, () => {
    const host = document.querySelector('[data-testid="messages"]')!;
    const blobSrc =
      document.querySelector<HTMLImageElement>('[data-msg-id="m-vis-seed"] img[alt=":party_fox:"]')?.getAttribute('src') ?? '';

    const makeEmoji = (name = 'party_fox') => {
      const span = document.createElement('span');
      span.setAttribute('data-custom-emoji', name);
      const img = document.createElement('img');
      img.src = blobSrc;
      img.alt = `:${name}:`;
      span.appendChild(img);
      return span;
    };

    // Case 3a: visible message + visibility: hidden wrapper with hidden text, hidden :party_fox:, and visibility: visible plain child.
    const visBlock = document.createElement('div');
    visBlock.setAttribute('data-testid', 'vis-hidden-combo');
    const visLead = document.createElement('p');
    visLead.append('Lead ', makeEmoji(), ' ok');
    const hiddenWrap = document.createElement('div');
    hiddenWrap.setAttribute('data-testid', 'vis-hidden-only');
    hiddenWrap.style.visibility = 'hidden';
    const visChild = document.createElement('span');
    visChild.style.visibility = 'visible';
    visChild.textContent = 'Visible nested descendant';
    hiddenWrap.append('Hidden outer text ', makeEmoji(), ' ', visChild, ' trailing hidden');
    visBlock.append(visLead, hiddenWrap);
    host.appendChild(visBlock);

    // Case 3b: visibility: hidden inline ancestor inside <strong> wrapping a visibility: visible child with :party_fox:.
    const ancestorWrap = document.createElement('p');
    ancestorWrap.setAttribute('data-testid', 'vis-ancestor-wrap');
    const strong = document.createElement('strong');
    const hiddenEm = document.createElement('em');
    hiddenEm.style.visibility = 'hidden';
    const visInner = document.createElement('span');
    visInner.setAttribute('data-testid', 'vis-ancestor-inner');
    visInner.style.visibility = 'visible';
    visInner.append('Keep strong ', makeEmoji(), ' text');
    hiddenEm.append('Hidden em text ', visInner);
    strong.appendChild(hiddenEm);
    ancestorWrap.appendChild(strong);
    host.appendChild(ancestorWrap);

    // Case 4b: Hidden subtree + form controls immediately preceding a visible message for start-in-excluded-subtree boundary tests.
    const boundaryWrap = document.createElement('div');
    boundaryWrap.setAttribute('data-testid', 'excluded-boundary-wrap');
    const cssHiddenDiv = document.createElement('div');
    cssHiddenDiv.className = 'hidden';
    cssHiddenDiv.setAttribute('data-testid', 'boundary-css-hidden');
    cssHiddenDiv.append('Hidden boundary text ', makeEmoji());
    const selectEl = document.createElement('select');
    selectEl.setAttribute('data-testid', 'boundary-select');
    for (const label of ['All messages', 'Mentions only', 'Muted']) {
      const opt = document.createElement('option');
      opt.textContent = label;
      selectEl.appendChild(opt);
    }
    const taEl = document.createElement('textarea');
    taEl.setAttribute('data-testid', 'boundary-textarea');
    taEl.textContent = 'unsent form note';
    const visEndP = document.createElement('p');
    visEndP.setAttribute('data-testid', 'boundary-visible-end');
    visEndP.append('Boundary ', makeEmoji(), ' end');
    boundaryWrap.append(cssHiddenDiv, selectEl, taEl, visEndP);
    host.appendChild(boundaryWrap);
  });

  // 3a: visibility: hidden with nested visibility: visible child alongside visible :party_fox:.
  await selectNodeContents(page, '[data-testid="vis-hidden-combo"]');
  const visComboClip = await copyAndPasteIntoComposer(page);
  assert.equal(visComboClip.defaultPrevented, true);
  assert.ok(
    visComboClip.plain.includes('Lead :party_fox: ok') &&
      visComboClip.plain.includes('Visible nested descendant'),
    `visibility: hidden combo keeps visible text and visible descendant (got: ${JSON.stringify(visComboClip.plain)})`,
  );
  assert.equal((visComboClip.plain.match(/:party_fox:/g) ?? []).length, 1, 'hidden :party_fox: excluded from text/plain');
  assert.equal((visComboClip.html.match(/:party_fox:/g) ?? []).length, 1, 'hidden :party_fox: excluded from text/html');
  assert.ok(
    !visComboClip.plain.includes('Hidden outer text') && !visComboClip.plain.includes('trailing hidden'),
    `hidden text excluded from text/plain (got: ${JSON.stringify(visComboClip.plain)})`,
  );
  assert.ok(
    !visComboClip.html.includes('Hidden outer text') && !visComboClip.html.includes('trailing hidden'),
    `hidden text excluded from text/html (got: ${visComboClip.html})`,
  );
  assert.ok(
    !/visibility\s*:\s*(?:hidden|collapse)/i.test(visComboClip.html),
    `clipboard HTML must not contain visibility: hidden/collapse (got: ${visComboClip.html})`,
  );
  assertCleanClipboardHtml(visComboClip.html, 'visibility: hidden with visible child');

  // 3b: selecting ONLY the visibility: hidden wrapper (hidden :party_fox:, visible plain child) leaves native copy untouched.
  await selectNodeContents(page, '[data-testid="vis-hidden-only"]');
  const beforeHiddenOnlyCopy = await evalBounded(page, () => (window as any).__spies.copyEvents.length);
  await keyPress(page, 'ControlOrMeta+c');
  await page.waitForFunction((n: number) => (window as any).__spies.copyEvents.length > n, beforeHiddenOnlyCopy);
  const hiddenOnlyPrevented = await evalBounded(page, () => {
    const events = (window as any).__spies.copyEvents;
    return Boolean(events[events.length - 1].defaultPrevented);
  });
  assert.equal(hiddenOnlyPrevented, false, 'hidden :party_fox: inside visibility: hidden does not trigger custom copy');

  // 3c: wrapFragmentWithContext skips visibility: hidden <em> ancestor while preserving outer <strong>.
  await selectNodeContents(page, '[data-testid="vis-ancestor-inner"]');
  const visAncestorClip = await copyAndPasteIntoComposer(page);
  assert.equal(visAncestorClip.defaultPrevented, true);
  assert.equal(visAncestorClip.plain, 'Keep strong :party_fox: text');
  assert.ok(/<strong\b/i.test(visAncestorClip.html), `outer <strong> preserved (got: ${visAncestorClip.html})`);
  assert.ok(!/<em\b/i.test(visAncestorClip.html), `visibility: hidden <em> skipped (got: ${visAncestorClip.html})`);
  assert.ok(
    !/visibility\s*:\s*(?:hidden|collapse)/i.test(visAncestorClip.html),
    `no visibility: hidden in wrapped clipboard HTML (got: ${visAncestorClip.html})`,
  );
  assertCleanClipboardHtml(visAncestorClip.html, 'visibility: hidden inline ancestor wrap');

  // 4b: Selections starting inside CSS-hidden div, <select><option>, or <textarea> and ending in a visible :party_fox: message.
  for (const [label, startSelector] of [
    ['css-hidden', '[data-testid="boundary-css-hidden"]'],
    ['select-option', '[data-testid="boundary-select"] option'],
    ['textarea', '[data-testid="boundary-textarea"]'],
  ] as const) {
    await evalBounded(page, (selStr: string) => {
      const startEl = document.querySelector(selStr)!;
      const endEl = document.querySelector('[data-testid="boundary-visible-end"]')!;
      (window as any).__blurFocusedComposerOutside(startEl, endEl);
      const range = document.createRange();
      range.setStart(startEl.firstChild!, 0);
      range.setEnd(endEl.lastChild!, endEl.lastChild!.textContent!.length);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    }, startSelector);
    const clip = await copyAndPasteIntoComposer(page);
    assert.equal(clip.defaultPrevented, true, `${label} start boundary handles visible :party_fox:`);
    assert.equal(clip.plain, 'Boundary :party_fox: end', `${label} start boundary copies only visible text`);
    assert.equal((clip.html.match(/:party_fox:/g) ?? []).length, 1, `${label} start boundary preserves visible :party_fox: once`);
    for (const leaked of ['Hidden boundary text', 'All messages', 'Mentions only', 'Muted', 'unsent form note']) {
      assert.ok(!clip.plain.includes(leaked), `${label}: plain excludes "${leaked}"`);
      assert.ok(!clip.html.includes(leaked), `${label}: html excludes "${leaked}"`);
    }
    assert.ok(
      !/<(?:select|option|optgroup|datalist|input|textarea)\b/i.test(clip.html),
      `${label}: html excludes form tags (got: ${clip.html})`,
    );
    assertCleanClipboardHtml(clip.html, `${label} start boundary copy`);
  }
  assert.deepEqual(pageErrors, []);

  // 2. Cross-area selection spanning real SpaceChat header <select> + <select> (All messages, Mentions only, Muted),
  // <input value="filter query">, <textarea>unsent form note</textarea>, and a visible message with :party_fox:.
  const roomMsg = makeRoomMessage('m-form-room', '<p>Visible message :party_fox: body</p>', 0);
  const { page: roomPage, pageErrors: roomErrors } = await mountPage(t, {
    initConfig: { surface: 'room' },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [roomMsg],
      posted: [],
    }),
  });

  await roomPage.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>(
      '[data-message-id="m-form-room"] img[alt=":party_fox:"]',
    );
    const headerSelect = document.querySelector('[data-chat-header] select');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:') && headerSelect);
  });

  await evalBounded(roomPage, () => {
    const header = document.querySelector('[data-chat-header]')!;
    const formStrip = document.createElement('div');
    formStrip.setAttribute('data-testid', 'form-controls-strip');

    const extraSelect = document.createElement('select');
    extraSelect.setAttribute('aria-label', 'Extra notification filter');
    for (const label of ['All messages', 'Mentions only', 'Muted']) {
      const opt = document.createElement('option');
      opt.value = label.toLowerCase();
      opt.textContent = label;
      extraSelect.appendChild(opt);
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.setAttribute('value', 'filter query');
    input.value = 'filter query';

    const textarea = document.createElement('textarea');
    textarea.textContent = 'unsent form note';
    textarea.value = 'unsent form note';

    formStrip.append(extraSelect, input, textarea);
    header.insertAdjacentElement('afterend', formStrip);

    const headerTitle = header.querySelector('h2')!;
    const msgP = document.querySelector('[data-message-id="m-form-room"] .message-content p')!;
    (window as any).__blurFocusedComposerOutside(headerTitle, msgP);
    const range = document.createRange();
    range.setStart(headerTitle.firstChild!, 0);
    range.setEnd(msgP.lastChild!, msgP.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });

  const formClip = await copyAndPasteIntoComposer(roomPage);
  assert.equal(formClip.defaultPrevented, true, 'cross-area header + form controls + message copy handles :party_fox:');
  assert.ok(
    formClip.plain.includes('Visible message :party_fox: body'),
    `text/plain preserves :party_fox: message (got: ${JSON.stringify(formClip.plain)})`,
  );
  assert.ok(
    formClip.html.includes(':party_fox:') && formClip.html.includes('Visible message'),
    `text/html preserves :party_fox: message (got: ${formClip.html})`,
  );

  const parsedFormControls = await evalBounded(roomPage, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    return holder.querySelectorAll('select, option, optgroup, datalist, input, textarea').length;
  }, formClip.html);
  assert.equal(parsedFormControls, 0, `clipboard HTML contains zero form control elements (got: ${formClip.html})`);
  assert.ok(
    !/<(?:select|option|optgroup|datalist|input|textarea)\b/i.test(formClip.html),
    `clipboard HTML contains zero form control tags (got: ${formClip.html})`,
  );

  for (const leaked of ['All messages', 'Mentions only', 'Muted', 'Mute', 'filter query', 'unsent form note']) {
    assert.ok(
      !formClip.plain.includes(leaked),
      `text/plain must exclude form label/value "${leaked}" (got: ${JSON.stringify(formClip.plain)})`,
    );
    assert.ok(
      !formClip.html.includes(leaked),
      `text/html must exclude form label/value "${leaked}" (got: ${formClip.html})`,
    );
  }
  assertCleanClipboardHtml(formClip.html, 'cross-area room header select + input + textarea copy');
  assert.deepEqual(roomErrors, []);
});

test('copy excludes covered [inert] room messages, covered emoji, and unsent draft behind a visible thread panel', async (t) => {
  // Case A: visible :party_fox: in thread + covered [inert] room messages, covered :parrot:, and unsent room draft.
  const parentMsg = makeRoomMessage('m-inert-parent', '<p>Thread root parent</p>', 0, { reply_count: 1 });
  const coveredRoomMsg = makeRoomMessage('m-inert-room-emoji', '<p>Covered room :parrot: secret message</p>', 5);
  const coveredRoomMsg2 = makeRoomMessage('m-inert-room-plain', '<p>Covered room follow-up secret</p>', 8);
  const visibleThreadReply = makeRoomMessage('r-inert-visible-fox', '<p>Visible thread :party_fox: reply</p>', 10, {
    parent_id: 'm-inert-parent',
  });
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      surface: 'room-and-thread',
      pageTitle: 'Covered Room Copy Check',
      threadParent: parentMsg,
    },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [parentMsg, coveredRoomMsg, coveredRoomMsg2],
      threadParent: parentMsg,
      threadReplies: [visibleThreadReply],
      posted: [],
    }),
  });

  await page.waitForFunction(() => {
    const roomImg = document.querySelector<HTMLImageElement>(
      '[data-testid="real-room"] [data-message-id="m-inert-room-emoji"] img[alt=":parrot:"]',
    );
    const threadImg = document.querySelector<HTMLImageElement>(
      '[data-testid="real-thread"] [data-thread-reply="r-inert-visible-fox"] img[alt=":party_fox:"]',
    );
    return Boolean(
      roomImg?.getAttribute('src')?.startsWith('blob:') &&
      threadImg?.getAttribute('src')?.startsWith('blob:'),
    );
  });

  // Type an unsent draft in the room composer before the thread overlay covers the room with inert="".
  const roomEditor = page.locator('[data-testid="real-room"] .deft-composer-editor').first();
  await roomEditor.click();
  await keyType(page, 'Unsent covered room draft');
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="real-room"] .deft-composer-editor')?.textContent ?? '').includes('Unsent covered room draft'),
  );

  // Switch SpaceChat to threadLies="covers", matching space-chat.tsx:1864 (inert={lies === 'covers'}).
  await evalBounded(page, () => (window as any).__harness.setRoomThreadLies('covers'));
  await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="real-room"] [inert]')));

  const inertDomCheck = await evalBounded(page, () => {
    const room = document.querySelector('[data-testid="real-room"]')!;
    const inertHost = room.querySelector<HTMLElement>('[inert]');
    const msgEl = room.querySelector<HTMLElement>('[data-message-id="m-inert-room-emoji"]');
    const composerEl = room.querySelector<HTMLElement>('.deft-composer-editor');
    const threadEl = document.querySelector<HTMLElement>('[data-testid="real-thread"]');
    return {
      hasInertAttr: Boolean(inertHost?.hasAttribute('inert')),
      inertProp: Boolean(inertHost?.inert),
      msgInsideInert: Boolean(msgEl && inertHost?.contains(msgEl)),
      draftInsideInert: Boolean(composerEl && inertHost?.contains(composerEl) && (composerEl.textContent ?? '').includes('Unsent covered room draft')),
      threadNotInert: Boolean(threadEl && !threadEl.closest('[inert]')),
    };
  });
  assert.deepEqual(inertDomCheck, {
    hasInertAttr: true,
    inertProp: true,
    msgInsideInert: true,
    draftInsideInert: true,
    threadNotInert: true,
  });

  // Select across the room-and-thread container (spanning the entire covered [inert] room and visible thread).
  await selectNodeContents(page, '[data-testid="real-room-and-thread"]');
  const inertCaseAClip = await copyAndPasteIntoComposer(page, '[data-testid="real-thread"] .deft-composer-editor');
  assert.equal(inertCaseAClip.defaultPrevented, true, 'visible thread :party_fox: activates custom emoji copy');
  assert.ok(
    inertCaseAClip.plain.includes('Visible thread :party_fox: reply'),
    `text/plain keeps visible thread :party_fox: (got: ${JSON.stringify(inertCaseAClip.plain)})`,
  );
  assert.ok(
    inertCaseAClip.html.includes('Visible thread') && inertCaseAClip.html.includes(':party_fox:'),
    `text/html keeps visible thread :party_fox: (got: ${inertCaseAClip.html})`,
  );
  assert.equal(
    (inertCaseAClip.plain.match(/Thread root parent/g) ?? []).length,
    1,
    `thread root copied once from visible thread, not from covered room (got: ${JSON.stringify(inertCaseAClip.plain)})`,
  );
  assert.equal(
    (inertCaseAClip.html.match(/Thread root parent/g) ?? []).length,
    1,
    `thread root HTML copied once from visible thread (got: ${inertCaseAClip.html})`,
  );
  for (const forbidden of ['Covered room', 'Covered room follow-up secret', ':parrot:', 'Unsent covered room draft']) {
    assert.ok(
      !inertCaseAClip.plain.includes(forbidden),
      `text/plain must exclude covered [inert] room content "${forbidden}" (got: ${JSON.stringify(inertCaseAClip.plain)})`,
    );
    assert.ok(
      !inertCaseAClip.html.includes(forbidden),
      `text/html must exclude covered [inert] room content "${forbidden}" (got: ${inertCaseAClip.html})`,
    );
  }
  assertCleanClipboardHtml(inertCaseAClip.html, 'covered [inert] room behind visible thread (Case A)');
  assert.deepEqual(pageErrors, []);

  // Case B: only covered [inert] room has :party_fox:, visible thread has NO custom emoji -> native copy untouched.
  const plainParent = makeRoomMessage('m-inert-plain-parent', '<p>Plain thread root parent</p>', 0, { reply_count: 1 });
  const coveredEmojiOnly = makeRoomMessage('m-inert-room-fox', '<p>Covered room :party_fox: only</p>', 5);
  const plainThreadReply = makeRoomMessage('r-inert-plain-reply', '<p>Plain visible thread reply</p>', 10, {
    parent_id: 'm-inert-plain-parent',
  });
  const { page: plainPage, pageErrors: plainErrors } = await mountPage(t, {
    initConfig: {
      surface: 'room-and-thread',
      pageTitle: 'Plain Covered Room Check',
      threadParent: plainParent,
    },
    onApiRoute: createRoomThreadRouteHandler({
      messages: [plainParent, coveredEmojiOnly],
      threadParent: plainParent,
      threadReplies: [plainThreadReply],
      posted: [],
    }),
  });

  await plainPage.waitForFunction(() => {
    const roomImg = document.querySelector<HTMLImageElement>(
      '[data-testid="real-room"] [data-message-id="m-inert-room-fox"] img[alt=":party_fox:"]',
    );
    const replyP = document.querySelector('[data-testid="real-thread"] [data-thread-reply="r-inert-plain-reply"] .message-content p');
    return Boolean(roomImg?.getAttribute('src')?.startsWith('blob:') && replyP);
  });

  const plainRoomEditor = plainPage.locator('[data-testid="real-room"] .deft-composer-editor').first();
  await plainRoomEditor.click();
  await keyType(plainPage, 'Covered draft never leaked');
  await evalBounded(plainPage, () => (window as any).__harness.setRoomThreadLies('covers'));
  await plainPage.waitForFunction(() => Boolean(document.querySelector('[data-testid="real-room"] [inert]')));

  await evalBounded(plainPage, () => {
    const title = document.querySelector('[data-testid="page-title"]')!;
    const replyP = document.querySelector('[data-testid="real-thread"] [data-thread-reply="r-inert-plain-reply"] .message-content p')!;
    (window as any).__blurFocusedComposerOutside(title, replyP);
    const range = document.createRange();
    range.setStart(title.firstChild!, 0);
    range.setEnd(replyP.lastChild!, replyP.lastChild!.textContent!.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  });

  const inertCaseBClip = await copyAndPasteIntoComposer(plainPage, '[data-testid="real-thread"] .deft-composer-editor');
  assert.equal(inertCaseBClip.defaultPrevented, false, 'covered [inert] room :party_fox: alone must NOT trigger custom copy');
  assert.ok(
    inertCaseBClip.plain.includes('Plain Covered Room Check') &&
      inertCaseBClip.plain.includes('Plain visible thread reply'),
    `native copy preserves visible title and thread text (got: ${JSON.stringify(inertCaseBClip.plain)})`,
  );
  for (const forbidden of ['Covered room', ':party_fox:', 'Covered draft never leaked']) {
    assert.ok(
      !inertCaseBClip.plain.includes(forbidden),
      `native text/plain must not leak covered [inert] content "${forbidden}" (got: ${JSON.stringify(inertCaseBClip.plain)})`,
    );
    assert.ok(
      !inertCaseBClip.html.includes(forbidden),
      `native text/html must not leak covered [inert] content "${forbidden}" (got: ${inertCaseBClip.html})`,
    );
  }
  assert.deepEqual(plainErrors, []);
});

test('copy preserves neutral table shells for visibility: hidden cells and rows while emitting zero markup for wholly hidden tables', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        { id: 'm-tbl-seed', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Seed :party_fox: anchor</p>' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-tbl-seed"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });

  await evalBounded(page, () => {
    const host = document.querySelector('[data-testid="messages"]')!;
    const blobSrc =
      document.querySelector<HTMLImageElement>('[data-msg-id="m-tbl-seed"] img[alt=":party_fox:"]')?.getAttribute('src') ?? '';

    const makeEmoji = (name = 'party_fox') => {
      const span = document.createElement('span');
      span.setAttribute('data-custom-emoji', name);
      const img = document.createElement('img');
      img.src = blobSrc;
      img.alt = `:${name}:`;
      span.appendChild(img);
      return span;
    };

    // 1. Visible row with middle visibility: hidden cell.
    const t1 = document.createElement('table');
    t1.setAttribute('data-testid', 'tbl-hidden-mid');
    const tb1 = document.createElement('tbody');
    const tr1 = document.createElement('tr');
    const c1a = document.createElement('td');
    c1a.textContent = 'A';
    const c1b = document.createElement('td');
    c1b.style.visibility = 'hidden';
    c1b.className = 'secret-cell';
    c1b.textContent = 'secret';
    const c1c = document.createElement('td');
    c1c.appendChild(makeEmoji());
    tr1.append(c1a, c1b, c1c);
    tb1.appendChild(tr1);
    t1.appendChild(tb1);
    host.appendChild(t1);

    // 1b. Hidden td with colspan/rowspan keeps only colspan/rowspan on neutral td.
    const t1Span = document.createElement('table');
    t1Span.setAttribute('data-testid', 'tbl-hidden-span');
    const tb1Span = document.createElement('tbody');
    const tr1Span = document.createElement('tr');
    const s1a = document.createElement('td');
    s1a.textContent = 'Left';
    const s1b = document.createElement('td');
    s1b.style.visibility = 'hidden';
    s1b.className = 'hidden-span-cls';
    s1b.setAttribute('colspan', '2');
    s1b.setAttribute('rowspan', '3');
    s1b.textContent = 'secret-span';
    const s1c = document.createElement('td');
    s1c.appendChild(makeEmoji());
    tr1Span.append(s1a, s1b, s1c);
    tb1Span.appendChild(tr1Span);
    t1Span.appendChild(tb1Span);
    host.appendChild(t1Span);

    // 2. visibility: hidden td containing "secret" + <span style="visibility:visible">keep</span> alongside :party_fox:.
    const t2 = document.createElement('table');
    t2.setAttribute('data-testid', 'tbl-hidden-td-visible-child');
    const tb2 = document.createElement('tbody');
    const tr2 = document.createElement('tr');
    const c2a = document.createElement('td');
    c2a.style.visibility = 'hidden';
    c2a.className = 'hidden-keep-cell';
    const keepSpan = document.createElement('span');
    keepSpan.style.visibility = 'visible';
    keepSpan.textContent = 'keep';
    c2a.append('secret ', keepSpan);
    const c2b = document.createElement('td');
    c2b.appendChild(makeEmoji());
    tr2.append(c2a, c2b);
    tb2.appendChild(tr2);
    t2.appendChild(tb2);
    host.appendChild(t2);

    // 3. Wholly visibility: hidden table containing hidden :party_fox: and zero visible descendants.
    const t3Wrap = document.createElement('div');
    t3Wrap.setAttribute('data-testid', 'tbl-wholly-hidden-combo');
    const t3Lead = document.createElement('p');
    t3Lead.append('Before ', makeEmoji(), ' visible');
    const t3 = document.createElement('table');
    t3.setAttribute('data-testid', 'tbl-wholly-hidden');
    t3.style.visibility = 'hidden';
    const tb3 = document.createElement('tbody');
    const tr3 = document.createElement('tr');
    tr3.setAttribute('data-testid', 'tbl-wholly-hidden-tr');
    const c3a = document.createElement('td');
    c3a.textContent = 'hidden A';
    const c3b = document.createElement('td');
    c3b.append('hidden ', makeEmoji());
    tr3.append(c3a, c3b);
    tb3.appendChild(tr3);
    t3.appendChild(tb3);
    t3Wrap.append(t3Lead, t3);
    host.appendChild(t3Wrap);

    // 4. visibility: hidden tr with visible outer cells and hidden middle cell.
    const t4 = document.createElement('table');
    t4.setAttribute('data-testid', 'tbl-hidden-tr');
    const tb4 = document.createElement('tbody');
    const tr4 = document.createElement('tr');
    tr4.setAttribute('data-testid', 'tbl-hidden-tr-row');
    tr4.style.visibility = 'hidden';
    tr4.className = 'hidden-row-cls';
    const c4a = document.createElement('td');
    c4a.style.visibility = 'visible';
    c4a.textContent = 'A';
    const c4b = document.createElement('td');
    c4b.textContent = 'secret';
    const c4c = document.createElement('td');
    c4c.style.visibility = 'visible';
    c4c.appendChild(makeEmoji());
    tr4.append(c4a, c4b, c4c);
    tb4.appendChild(tr4);
    t4.appendChild(tb4);
    host.appendChild(t4);

    // 5. visibility: hidden ul wrapping visibility: visible li (wrapFragmentWithContext neutral list shell).
    const ul5 = document.createElement('ul');
    ul5.setAttribute('data-testid', 'ul-hidden-wrap');
    ul5.style.visibility = 'hidden';
    ul5.className = 'hidden-list-cls';
    const li5 = document.createElement('li');
    li5.style.visibility = 'visible';
    li5.append('Item ', makeEmoji());
    ul5.appendChild(li5);
    host.appendChild(ul5);
  });

  // 1. Visible row with middle visibility: hidden cell.
  await selectNodeContents(page, '[data-testid="tbl-hidden-mid"]');
  const midClip = await copyAndPasteIntoComposer(page);
  assert.equal(midClip.defaultPrevented, true);
  assert.equal(midClip.plain, 'A\t\t:party_fox:', 'preserves empty middle cell column alignment in text/plain');
  assert.ok(!midClip.plain.includes('secret') && !midClip.html.includes('secret'), 'excludes hidden cell text');
  assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(midClip.html), `no visibility: hidden in HTML (got: ${midClip.html})`);
  const midDom = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const tds = [...holder.querySelectorAll('td')];
    return {
      tdCount: tds.length,
      texts: tds.map((td) => td.textContent ?? ''),
      midStyle: tds[1]?.getAttribute('style'),
      midClass: tds[1]?.getAttribute('class'),
    };
  }, midClip.html);
  assert.deepEqual(midDom, {
    tdCount: 3,
    texts: ['A', '', ':party_fox:'],
    midStyle: null,
    midClass: null,
  });
  assertCleanClipboardHtml(midClip.html, 'visible row with hidden middle cell');

  // 1b. Neutral td preserves only colspan/rowspan and strips style/class.
  await selectNodeContents(page, '[data-testid="tbl-hidden-span"]');
  const spanClip = await copyAndPasteIntoComposer(page);
  assert.equal(spanClip.defaultPrevented, true);
  assert.equal(spanClip.plain, 'Left\t\t:party_fox:');
  const spanDom = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const mid = holder.querySelectorAll('td')[1];
    return mid
      ? {
          colspan: mid.getAttribute('colspan'),
          rowspan: mid.getAttribute('rowspan'),
          style: mid.getAttribute('style'),
          cls: mid.getAttribute('class'),
        }
      : null;
  }, spanClip.html);
  assert.deepEqual(spanDom, { colspan: '2', rowspan: '3', style: null, cls: null });
  assertCleanClipboardHtml(spanClip.html, 'hidden td with colspan/rowspan');

  // 2. visibility: hidden td with "secret" + visible <span>keep</span> alongside :party_fox:.
  await selectNodeContents(page, '[data-testid="tbl-hidden-td-visible-child"]');
  const keepClip = await copyAndPasteIntoComposer(page);
  assert.equal(keepClip.defaultPrevented, true);
  assert.equal(keepClip.plain, 'keep\t:party_fox:', 'preserves visible child inside hidden td in text/plain');
  assert.ok(!keepClip.plain.includes('secret') && !keepClip.html.includes('secret'), 'excludes hidden sibling text');
  assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(keepClip.html), `no visibility: hidden in HTML (got: ${keepClip.html})`);
  const keepDom = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const tds = [...holder.querySelectorAll('td')];
    return {
      tdCount: tds.length,
      texts: tds.map((td) => td.textContent ?? ''),
      firstStyle: tds[0]?.getAttribute('style'),
      firstClass: tds[0]?.getAttribute('class'),
    };
  }, keepClip.html);
  assert.deepEqual(keepDom, {
    tdCount: 2,
    texts: ['keep', ':party_fox:'],
    firstStyle: null,
    firstClass: null,
  });
  assertCleanClipboardHtml(keepClip.html, 'hidden td with visible descendant');

  // 3a. Wholly visibility: hidden table (and its tr directly) do not trigger custom copy.
  for (const selector of ['[data-testid="tbl-wholly-hidden"]', '[data-testid="tbl-wholly-hidden-tr"]']) {
    await selectNodeContents(page, selector);
    const before = await evalBounded(page, () => (window as any).__spies.copyEvents.length);
    await keyPress(page, 'ControlOrMeta+c');
    await page.waitForFunction((n: number) => (window as any).__spies.copyEvents.length > n, before);
    const prevented = await evalBounded(page, () => {
      const events = (window as any).__spies.copyEvents;
      return Boolean(events[events.length - 1].defaultPrevented);
    });
    assert.equal(prevented, false, `${selector}: wholly visibility: hidden table/row must not trigger custom copy`);
  }

  // 3b. Visible :party_fox: + wholly visibility: hidden table emits zero empty table/row/cell markup.
  await selectNodeContents(page, '[data-testid="tbl-wholly-hidden-combo"]');
  const whollyHiddenComboClip = await copyAndPasteIntoComposer(page);
  assert.equal(whollyHiddenComboClip.defaultPrevented, true);
  assert.equal(whollyHiddenComboClip.plain, 'Before :party_fox: visible');
  assert.equal((whollyHiddenComboClip.html.match(/:party_fox:/g) ?? []).length, 1);
  assert.ok(!whollyHiddenComboClip.plain.includes('hidden') && !whollyHiddenComboClip.html.includes('hidden'));
  assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(whollyHiddenComboClip.html));
  const emptyTableNodes = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    return holder.querySelectorAll('table, thead, tbody, tfoot, tr, td, th').length;
  }, whollyHiddenComboClip.html);
  assert.equal(emptyTableNodes, 0, `wholly hidden table emits zero table markup (got: ${whollyHiddenComboClip.html})`);
  assertCleanClipboardHtml(whollyHiddenComboClip.html, 'visible message + wholly hidden table');

  // 4. visibility: hidden tr with visible outer cells and hidden middle cell (both whole table and tr-commonAncestor selections).
  for (const [label, selector] of [
    ['whole table with hidden tr', '[data-testid="tbl-hidden-tr"]'],
    ['commonAncestor = hidden tr', '[data-testid="tbl-hidden-tr-row"]'],
  ] as const) {
    await selectNodeContents(page, selector);
    const hiddenTrClip = await copyAndPasteIntoComposer(page);
    assert.equal(hiddenTrClip.defaultPrevented, true, `${label}: activates custom copy`);
    assert.equal(hiddenTrClip.plain, 'A\t\t:party_fox:', `${label}: preserves all 3 columns in text/plain`);
    assert.ok(!hiddenTrClip.plain.includes('secret') && !hiddenTrClip.html.includes('secret'), `${label}: excludes secret`);
    assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(hiddenTrClip.html), `${label}: no visibility: hidden (got: ${hiddenTrClip.html})`);
    const hiddenTrDom = await evalBounded(page, (html: string) => {
      const holder = document.createElement('div');
      holder.innerHTML = html;
      const tr = holder.querySelector('tr');
      const tds = [...holder.querySelectorAll('td')];
      return {
        hasTr: Boolean(tr),
        trStyle: tr?.getAttribute('style') ?? null,
        trClass: tr?.getAttribute('class') ?? null,
        tdCount: tds.length,
        texts: tds.map((td) => td.textContent ?? ''),
      };
    }, hiddenTrClip.html);
    assert.deepEqual(hiddenTrDom, {
      hasTr: true,
      trStyle: null,
      trClass: null,
      tdCount: 3,
      texts: ['A', '', ':party_fox:'],
    }, `${label}: neutral tr with 3 columns`);
    assertCleanClipboardHtml(hiddenTrClip.html, label);
  }

  // 5. visibility: hidden ul with visible li preserves a neutral <ul> shell when commonAncestor is the <ul>.
  await selectNodeContents(page, '[data-testid="ul-hidden-wrap"]');
  const hiddenUlClip = await copyAndPasteIntoComposer(page);
  assert.equal(hiddenUlClip.defaultPrevented, true);
  assert.equal(hiddenUlClip.plain, 'Item :party_fox:');
  assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(hiddenUlClip.html));
  const hiddenUlDom = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const ul = holder.querySelector('ul');
    const li = holder.querySelector('li');
    return {
      hasUl: Boolean(ul),
      ulStyle: ul?.getAttribute('style') ?? null,
      ulClass: ul?.getAttribute('class') ?? null,
      liText: li?.textContent ?? '',
    };
  }, hiddenUlClip.html);
  assert.deepEqual(hiddenUlDom, {
    hasUl: true,
    ulStyle: null,
    ulClass: null,
    liText: 'Item :party_fox:',
  });
  assertCleanClipboardHtml(hiddenUlClip.html, 'visibility: hidden ul with visible li');
  assert.deepEqual(pageErrors, []);
});

test('copy excludes content-visibility: hidden, selections ending inside excluded subtrees, and handles multi-range selections', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        { id: 'm-reg-seed', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Seed :party_fox: ok</p>' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-reg-seed"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });

  await evalBounded(page, () => {
    const host = document.querySelector('[data-testid="messages"]')!;
    const blobSrc =
      document.querySelector<HTMLImageElement>('[data-msg-id="m-reg-seed"] img[alt=":party_fox:"]')?.getAttribute('src') ?? '';

    const makeEmoji = (name = 'party_fox') => {
      const span = document.createElement('span');
      span.setAttribute('data-custom-emoji', name);
      const img = document.createElement('img');
      img.src = blobSrc;
      img.alt = `:${name}:`;
      span.appendChild(img);
      return span;
    };

    // 1. content-visibility: hidden subtree containing :party_fox:.
    const cvCombo = document.createElement('div');
    cvCombo.setAttribute('data-testid', 'cv-combo');
    const cvVisible = document.createElement('p');
    cvVisible.append('Visible cv ', makeEmoji(), ' ok');
    const cvHidden = document.createElement('div');
    cvHidden.setAttribute('data-testid', 'cv-hidden-only');
    cvHidden.style.setProperty('content-visibility', 'hidden');
    cvHidden.append('Hidden cv secret ', makeEmoji());
    cvCombo.append(cvVisible, cvHidden);
    host.appendChild(cvCombo);

    const cvPlainCombo = document.createElement('div');
    cvPlainCombo.setAttribute('data-testid', 'cv-plain-combo');
    const cvPlain = document.createElement('p');
    cvPlain.textContent = 'Plain visible cv lead';
    const cvHidden2 = document.createElement('div');
    cvHidden2.style.setProperty('content-visibility', 'hidden');
    cvHidden2.append('Hidden cv emoji ', makeEmoji());
    cvPlainCombo.append(cvPlain, cvHidden2);
    host.appendChild(cvPlainCombo);

    // 2. Visible start with :party_fox: followed by excluded subtrees (<select>, display: none, [inert]).
    const endBoundaryWrap = document.createElement('div');
    endBoundaryWrap.setAttribute('data-testid', 'end-boundary-wrap');
    const visStart = document.createElement('p');
    visStart.setAttribute('data-testid', 'end-boundary-start');
    visStart.append('Visible start ', makeEmoji(), ' keep');

    const endSelect = document.createElement('select');
    endSelect.setAttribute('data-testid', 'end-boundary-select');
    for (const label of ['Opt Alpha', 'Opt Beta']) {
      const opt = document.createElement('option');
      opt.textContent = label;
      endSelect.appendChild(opt);
    }

    const endDisplayNone = document.createElement('div');
    endDisplayNone.className = 'hidden';
    endDisplayNone.setAttribute('data-testid', 'end-boundary-display-none');
    endDisplayNone.append('Hidden tail ', makeEmoji(), ' end');

    const endInert = document.createElement('div');
    endInert.setAttribute('inert', '');
    endInert.setAttribute('data-testid', 'end-boundary-inert');
    endInert.append('Inert tail ', makeEmoji(), ' end');

    endBoundaryWrap.append(visStart, endSelect, endDisplayNone, endInert);
    host.appendChild(endBoundaryWrap);

    // 3. Multi-range selection container.
    const multiWrap = document.createElement('div');
    multiWrap.setAttribute('data-testid', 'multi-range-wrap');
    const seg1 = document.createElement('p');
    seg1.setAttribute('data-testid', 'multi-seg-1');
    const seg1Hidden = document.createElement('span');
    seg1Hidden.className = 'hidden';
    seg1Hidden.textContent = 'Secret seg one';
    const seg1Inert = document.createElement('span');
    seg1Inert.setAttribute('inert', '');
    seg1Inert.textContent = 'Inert seg one';
    seg1.append('First ', makeEmoji(), ' part', seg1Hidden, seg1Inert);

    const mid = document.createElement('p');
    mid.textContent = 'Unselected middle paragraph';

    const seg2 = document.createElement('p');
    seg2.setAttribute('data-testid', 'multi-seg-2');
    const seg2VisHidden = document.createElement('span');
    seg2VisHidden.style.visibility = 'hidden';
    seg2VisHidden.textContent = 'Secret seg two';
    seg2.append('Second ', makeEmoji(), ' part', seg2VisHidden);

    multiWrap.append(seg1, mid, seg2);
    host.appendChild(multiWrap);
  });

  // 1a. content-visibility: hidden alone (and plain visible + content-visibility: hidden emoji) does not trigger custom copy.
  for (const selector of ['[data-testid="cv-hidden-only"]', '[data-testid="cv-plain-combo"]']) {
    await selectNodeContents(page, selector);
    const before = await evalBounded(page, () => (window as any).__spies.copyEvents.length);
    await keyPress(page, 'ControlOrMeta+c');
    await page.waitForFunction((n: number) => (window as any).__spies.copyEvents.length > n, before);
    const prevented = await evalBounded(page, () => {
      const events = (window as any).__spies.copyEvents;
      return Boolean(events[events.length - 1].defaultPrevented);
    });
    assert.equal(prevented, false, `${selector}: content-visibility: hidden emoji must not trigger custom copy`);
  }

  // 1b. Visible :party_fox: + content-visibility: hidden subtree excludes hidden content and emoji.
  await selectNodeContents(page, '[data-testid="cv-combo"]');
  const cvClip = await copyAndPasteIntoComposer(page);
  assert.equal(cvClip.defaultPrevented, true);
  assert.equal(cvClip.plain, 'Visible cv :party_fox: ok');
  assert.equal((cvClip.html.match(/:party_fox:/g) ?? []).length, 1);
  assert.ok(!cvClip.plain.includes('Hidden cv secret') && !cvClip.html.includes('Hidden cv secret'));
  assert.ok(!/content-visibility/i.test(cvClip.html), `no content-visibility in HTML (got: ${cvClip.html})`);
  assertCleanClipboardHtml(cvClip.html, 'content-visibility: hidden exclusion');

  // 2. Selection starting in visible message with :party_fox: and ending inside <select>, display: none, and [inert].
  for (const [label, endSelector] of [
    ['select-option', '[data-testid="end-boundary-select"] option'],
    ['display-none', '[data-testid="end-boundary-display-none"]'],
    ['inert', '[data-testid="end-boundary-inert"]'],
  ] as const) {
    const directResult = await evalBounded(page, (selStr: string) => {
      const startEl = document.querySelector('[data-testid="end-boundary-start"]')!;
      const endEl = document.querySelector(selStr)!;
      (window as any).__blurFocusedComposerOutside(startEl, endEl);
      const range = document.createRange();
      range.setStart(startEl.firstChild!, 0);
      range.setEnd(endEl.lastChild!, (endEl.lastChild!.textContent ?? '').length);

      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      // If Chromium clamps Selection.addRange out of inert/excluded nodes, also invoke handleCustomEmojiCopy
      // directly with the exact un-clamped Range so the end-in-excluded clone path is exercised deterministically.
      const keptExactEnd =
        sel.rangeCount === 1 && endEl.contains(sel.getRangeAt(0).endContainer);
      if (keptExactEnd) {
        return { usedDirect: false, plain: '', html: '', defaultPrevented: false };
      }

      const origGetSelection = window.getSelection;
      const dt = new DataTransfer();
      const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: dt });
      Object.defineProperty(window, 'getSelection', {
        configurable: true,
        value: () => ({
          isCollapsed: false,
          rangeCount: 1,
          getRangeAt: () => range,
        }),
      });
      try {
        (window as any).__emojiTextHelpers.handleCustomEmojiCopy(ev);
      } finally {
        Object.defineProperty(window, 'getSelection', {
          configurable: true,
          value: origGetSelection,
        });
      }
      return {
        usedDirect: true,
        plain: dt.getData('text/plain'),
        html: dt.getData('text/html'),
        defaultPrevented: ev.defaultPrevented,
      };
    }, endSelector);

    const clip = directResult.usedDirect
      ? {
          plain: directResult.plain,
          html: directResult.html,
          defaultPrevented: directResult.defaultPrevented,
        }
      : await copyAndPasteIntoComposer(page);

    assert.equal(clip.defaultPrevented, true, `${label} end boundary handles visible :party_fox:`);
    assert.equal(clip.plain, 'Visible start :party_fox: keep', `${label} end boundary preserves only visible message`);
    assert.equal((clip.html.match(/:party_fox:/g) ?? []).length, 1, `${label} end boundary keeps 1 :party_fox:`);
    for (const leaked of ['Opt Alpha', 'Opt Beta', 'Hidden tail', 'Inert tail']) {
      assert.ok(!clip.plain.includes(leaked), `${label}: plain excludes "${leaked}" (got: ${JSON.stringify(clip.plain)})`);
      assert.ok(!clip.html.includes(leaked), `${label}: html excludes "${leaked}" (got: ${clip.html})`);
    }
    assert.ok(
      !/<(?:select|option|optgroup|datalist)\b/i.test(clip.html),
      `${label}: html excludes select/option tags (got: ${clip.html})`,
    );
    assertCleanClipboardHtml(clip.html, `${label} end boundary copy`);
  }

  // 3. Multi-range selection (native Selection.addRange if Chromium supports >1 range, else mock multi-range Selection).
  const multiResult = await evalBounded(page, () => {
    const seg1 = document.querySelector('[data-testid="multi-seg-1"]')!;
    const seg2 = document.querySelector('[data-testid="multi-seg-2"]')!;
    (window as any).__blurFocusedComposerOutside(seg1, seg2);
    const r1 = document.createRange();
    r1.selectNodeContents(seg1);
    const r2 = document.createRange();
    r2.selectNodeContents(seg2);

    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r1);
    sel.addRange(r2);

    if (sel.rangeCount >= 2) {
      return { usedDirect: false, plain: '', html: '', defaultPrevented: false };
    }

    const ranges = [r1, r2];
    const origGetSelection = window.getSelection;
    const dt = new DataTransfer();
    const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: dt });
    Object.defineProperty(window, 'getSelection', {
      configurable: true,
      value: () => ({
        isCollapsed: false,
        rangeCount: ranges.length,
        getRangeAt: (idx: number) => ranges[idx],
      }),
    });
    try {
      (window as any).__emojiTextHelpers.handleCustomEmojiCopy(ev);
    } finally {
      Object.defineProperty(window, 'getSelection', {
        configurable: true,
        value: origGetSelection,
      });
    }
    return {
      usedDirect: true,
      plain: dt.getData('text/plain'),
      html: dt.getData('text/html'),
      defaultPrevented: ev.defaultPrevented,
    };
  });

  const multiClip = multiResult.usedDirect
    ? {
        plain: multiResult.plain,
        html: multiResult.html,
        defaultPrevented: multiResult.defaultPrevented,
      }
    : await copyAndPasteIntoComposer(page);

  assert.equal(multiClip.defaultPrevented, true, 'multi-range selection handles custom emoji copy');
  assert.equal(
    multiClip.plain,
    'First :party_fox: part\nSecond :party_fox: part',
    `multi-range text/plain preserves both segments cleanly (got: ${JSON.stringify(multiClip.plain)})`,
  );
  assert.equal((multiClip.html.match(/:party_fox:/g) ?? []).length, 2, 'multi-range text/html preserves both :party_fox:');
  assert.ok(
    multiClip.html.includes('First') && multiClip.html.includes('Second'),
    `multi-range text/html contains both segments (got: ${multiClip.html})`,
  );
  for (const leaked of ['Secret seg one', 'Inert seg one', 'Secret seg two', 'Unselected middle paragraph']) {
    assert.ok(!multiClip.plain.includes(leaked), `multi-range plain excludes "${leaked}"`);
    assert.ok(!multiClip.html.includes(leaked), `multi-range html excludes "${leaked}"`);
  }
  assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(multiClip.html), 'multi-range html has no visibility: hidden');
  assertCleanClipboardHtml(multiClip.html, 'multi-range selection copy');
  assert.deepEqual(pageErrors, []);
});

test('copy drops rows of all-hidden cells, validates neutral cell spans, and preserves neutral list shells', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      messages: [
        { id: 'm-r12-seed', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Seed :party_fox: ready</p>' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-r12-seed"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });

  await evalBounded(page, () => {
    const host = document.querySelector('[data-testid="messages"]')!;
    const blobSrc =
      document.querySelector<HTMLImageElement>('[data-msg-id="m-r12-seed"] img[alt=":party_fox:"]')?.getAttribute('src') ?? '';

    const makeEmoji = (name = 'party_fox') => {
      const span = document.createElement('span');
      span.setAttribute('data-custom-emoji', name);
      const img = document.createElement('img');
      img.src = blobSrc;
      img.alt = `:${name}:`;
      span.appendChild(img);
      return span;
    };

    // 1a. Visible :party_fox: + table whose visible <tr> has ONLY visibility: hidden <td>/<th> cells (with inter-cell whitespace).
    const allHiddenOnlyWrap = document.createElement('div');
    allHiddenOnlyWrap.setAttribute('data-testid', 'r12-all-hidden-only-wrap');
    const allHiddenLead = document.createElement('p');
    allHiddenLead.append('Lead ', makeEmoji(), ' outside');
    const allHiddenTable = document.createElement('table');
    const allHiddenTbody = document.createElement('tbody');
    const allHiddenVisibleTr = document.createElement('tr');
    allHiddenVisibleTr.setAttribute('data-testid', 'r12-all-hidden-visible-tr');
    const ahTd = document.createElement('td');
    ahTd.style.visibility = 'hidden';
    ahTd.textContent = 'secret td';
    const ahTh = document.createElement('th');
    ahTh.style.visibility = 'hidden';
    ahTh.append('secret th ', makeEmoji());
    allHiddenVisibleTr.append('\n  ', ahTd, '\n  ', ahTh, '\n');
    allHiddenTbody.append('\n  ', allHiddenVisibleTr, '\n');
    allHiddenTable.append('\n', allHiddenTbody, '\n');
    allHiddenOnlyWrap.append(allHiddenLead, allHiddenTable);
    host.appendChild(allHiddenOnlyWrap);

    // 1b. Mixed selection with visible :party_fox:, visible <tr> of all-hidden cells, AND visible row with genuinely empty visible <td></td>.
    const mixedTableWrap = document.createElement('div');
    mixedTableWrap.setAttribute('data-testid', 'r12-mixed-rows-wrap');
    const mixedLead = document.createElement('p');
    mixedLead.append('Mixed ', makeEmoji(), ' note');
    const mixedTable = document.createElement('table');
    const mixedTbody = document.createElement('tbody');
    const droppedRow = document.createElement('tr');
    const drTd = document.createElement('td');
    drTd.style.visibility = 'hidden';
    drTd.textContent = 'hidden row td';
    const drTh = document.createElement('th');
    drTh.style.visibility = 'hidden';
    drTh.textContent = 'hidden row th';
    droppedRow.append(drTd, drTh);

    const keptRow = document.createElement('tr');
    const krA = document.createElement('td');
    krA.textContent = 'A';
    const krEmpty = document.createElement('td');
    const krB = document.createElement('td');
    krB.textContent = 'B';
    keptRow.append(krA, krEmpty, krB);

    mixedTbody.append(droppedRow, keptRow);
    mixedTable.appendChild(mixedTbody);
    mixedTableWrap.append(mixedLead, mixedTable);
    host.appendChild(mixedTableWrap);

    // 2. Hidden <th> with visible descendant + hidden <td>s with empty/invalid vs valid colspan/rowspan.
    const spanTable = document.createElement('table');
    spanTable.setAttribute('data-testid', 'r12-span-validation-table');
    const spanTbody = document.createElement('tbody');
    const spanTr = document.createElement('tr');

    const hiddenTh = document.createElement('th');
    hiddenTh.style.visibility = 'hidden';
    hiddenTh.className = 'hidden-th-cls';
    hiddenTh.setAttribute('colspan', '2');
    hiddenTh.setAttribute('rowspan', 'abc');
    const visibleThChild = document.createElement('span');
    visibleThChild.style.visibility = 'visible';
    visibleThChild.textContent = 'Header keep';
    hiddenTh.append('secret header ', visibleThChild);

    const hiddenBadTd = document.createElement('td');
    hiddenBadTd.style.visibility = 'hidden';
    hiddenBadTd.className = 'hidden-bad-td';
    hiddenBadTd.setAttribute('colspan', '');
    hiddenBadTd.setAttribute('rowspan', 'abc');
    hiddenBadTd.textContent = 'secret bad spans';

    const hiddenGoodTd = document.createElement('td');
    hiddenGoodTd.style.visibility = 'hidden';
    hiddenGoodTd.className = 'hidden-good-td';
    hiddenGoodTd.setAttribute('colspan', '2');
    hiddenGoodTd.setAttribute('rowspan', '0');
    hiddenGoodTd.textContent = 'secret good colspan';

    const visibleEndTd = document.createElement('td');
    visibleEndTd.append('Done ', makeEmoji());

    spanTr.append(hiddenTh, hiddenBadTd, hiddenGoodTd, visibleEndTd);
    spanTbody.appendChild(spanTr);
    spanTable.appendChild(spanTbody);
    host.appendChild(spanTable);

    // 3. Outer container with visibility: hidden <ul> and <ol start="3"> containing visible <li> / nested visible spans + wholly hidden lists.
    const listOuter = document.createElement('div');
    listOuter.setAttribute('data-testid', 'r12-list-outer');

    const listLead = document.createElement('p');
    listLead.append('List intro ', makeEmoji());

    const hiddenUl = document.createElement('ul');
    hiddenUl.style.visibility = 'hidden';
    hiddenUl.className = 'hidden-ul-cls';
    const ulVisLi = document.createElement('li');
    ulVisLi.style.visibility = 'visible';
    ulVisLi.textContent = 'Alpha bullet';
    const ulHiddenLi = document.createElement('li');
    ulHiddenLi.textContent = 'Secret bullet';
    const ulNestedLi = document.createElement('li');
    ulNestedLi.className = 'hidden-li-cls';
    const ulNestedSpan = document.createElement('span');
    ulNestedSpan.style.visibility = 'visible';
    ulNestedSpan.append('Beta ', makeEmoji(), ' nested');
    ulNestedLi.append('Secret prefix ', ulNestedSpan);
    hiddenUl.append(ulVisLi, ulHiddenLi, ulNestedLi);

    const hiddenOl = document.createElement('ol');
    hiddenOl.setAttribute('data-testid', 'r12-hidden-ol-start');
    hiddenOl.style.visibility = 'hidden';
    hiddenOl.className = 'hidden-ol-cls';
    hiddenOl.setAttribute('start', '3');
    const olVisLi = document.createElement('li');
    olVisLi.style.visibility = 'visible';
    olVisLi.textContent = 'Step three';
    const olValLi = document.createElement('li');
    olValLi.className = 'hidden-ol-li-cls';
    olValLi.setAttribute('value', '7');
    const olValSpan = document.createElement('span');
    olValSpan.style.visibility = 'visible';
    olValSpan.textContent = 'Step seven';
    olValLi.append('Secret step ', olValSpan);
    const olBadValLi = document.createElement('li');
    olBadValLi.setAttribute('value', 'bad');
    const olBadValSpan = document.createElement('span');
    olBadValSpan.style.visibility = 'visible';
    olBadValSpan.append('Step ', makeEmoji(), ' end');
    olBadValLi.append('Secret bad ', olBadValSpan);
    const olHiddenLi = document.createElement('li');
    olHiddenLi.textContent = 'Secret ordered item';
    hiddenOl.append(olVisLi, olValLi, olBadValLi, olHiddenLi);

    const whollyHiddenUl = document.createElement('ul');
    whollyHiddenUl.style.visibility = 'hidden';
    const whUlLi = document.createElement('li');
    whUlLi.append('Wholly hidden ul ', makeEmoji());
    whollyHiddenUl.appendChild(whUlLi);

    const whollyHiddenOl = document.createElement('ol');
    whollyHiddenOl.style.visibility = 'hidden';
    whollyHiddenOl.setAttribute('start', '9');
    const whOlLi = document.createElement('li');
    whOlLi.textContent = 'Wholly hidden ol item';
    whollyHiddenOl.appendChild(whOlLi);

    listOuter.append(listLead, hiddenUl, hiddenOl, whollyHiddenUl, whollyHiddenOl);
    host.appendChild(listOuter);
  });

  // 1a-direct: Selecting just the visible <tr> whose cells are all visibility: hidden must not activate custom copy.
  await selectNodeContents(page, '[data-testid="r12-all-hidden-visible-tr"]');
  const beforeHiddenTrCopy = await evalBounded(page, () => (window as any).__spies.copyEvents.length);
  await keyPress(page, 'ControlOrMeta+c');
  await page.waitForFunction((n: number) => (window as any).__spies.copyEvents.length > n, beforeHiddenTrCopy);
  const hiddenTrPrevented = await evalBounded(page, () => {
    const events = (window as any).__spies.copyEvents;
    return Boolean(events[events.length - 1].defaultPrevented);
  });
  assert.equal(hiddenTrPrevented, false, 'visible <tr> with all-hidden cells must not trigger custom copy');

  // 1a: Mixed selection of visible :party_fox: + table whose visible <tr> has all-hidden cells emits zero table/row/cell markup.
  await selectNodeContents(page, '[data-testid="r12-all-hidden-only-wrap"]');
  const allHiddenClip = await copyAndPasteIntoComposer(page);
  assert.equal(allHiddenClip.defaultPrevented, true);
  assert.equal(allHiddenClip.plain, 'Lead :party_fox: outside', 'no tab-only line from all-hidden visible row');
  assert.ok(!allHiddenClip.plain.includes('\t'), `text/plain must not contain stray tab (got: ${JSON.stringify(allHiddenClip.plain)})`);
  assert.ok(!allHiddenClip.plain.includes('secret') && !allHiddenClip.html.includes('secret'));
  const allHiddenTableNodes = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    return holder.querySelectorAll('table, thead, tbody, tfoot, tr, td, th').length;
  }, allHiddenClip.html);
  assert.equal(allHiddenTableNodes, 0, `all-hidden visible row table emits zero table markup (got: ${allHiddenClip.html})`);
  assertCleanClipboardHtml(allHiddenClip.html, 'visible :party_fox: + visible <tr> of all-hidden cells');

  // 1b: Mixed selection drops the all-hidden visible row while preserving another visible row with genuinely empty visible <td></td>.
  await selectNodeContents(page, '[data-testid="r12-mixed-rows-wrap"]');
  const mixedClip = await copyAndPasteIntoComposer(page);
  assert.equal(mixedClip.defaultPrevented, true);
  assert.equal(
    mixedClip.plain,
    'Mixed :party_fox: note\n\nA\t\tB',
    `drops all-hidden row and preserves empty visible cell alignment (got: ${JSON.stringify(mixedClip.plain)})`,
  );
  assert.ok(
    !mixedClip.plain.split('\n').some((line) => /^\t+$/.test(line)),
    `text/plain has zero tab-only lines (got: ${JSON.stringify(mixedClip.plain)})`,
  );
  assert.ok(!mixedClip.plain.includes('hidden row') && !mixedClip.html.includes('hidden row'));
  const mixedDom = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    return {
      trCount: holder.querySelectorAll('tr').length,
      thCount: holder.querySelectorAll('th').length,
      tdTexts: [...holder.querySelectorAll('td')].map((td) => td.textContent ?? ''),
    };
  }, mixedClip.html);
  assert.deepEqual(mixedDom, {
    trCount: 1,
    thCount: 0,
    tdTexts: ['A', '', 'B'],
  });
  assertCleanClipboardHtml(mixedClip.html, 'mixed table with dropped all-hidden row and kept empty-cell row');

  // 2: Hidden <th> with visible descendant + hidden <td>s with valid vs empty/invalid colspan/rowspan.
  await selectNodeContents(page, '[data-testid="r12-span-validation-table"]');
  const spanValidClip = await copyAndPasteIntoComposer(page);
  assert.equal(spanValidClip.defaultPrevented, true);
  assert.equal(
    spanValidClip.plain,
    'Header keep\t\t\tDone :party_fox:',
    `preserves visible descendant of hidden <th> and hidden cell columns (got: ${JSON.stringify(spanValidClip.plain)})`,
  );
  assert.ok(!spanValidClip.plain.includes('secret') && !spanValidClip.html.includes('secret'));
  assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(spanValidClip.html), `no visibility: hidden in HTML (got: ${spanValidClip.html})`);
  const spanValidDom = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const th = holder.querySelector('th');
    const tds = [...holder.querySelectorAll('td')];
    return {
      th: th
        ? {
            text: th.textContent ?? '',
            colspan: th.getAttribute('colspan'),
            rowspan: th.getAttribute('rowspan'),
            style: th.getAttribute('style'),
            cls: th.getAttribute('class'),
          }
        : null,
      tds: tds.map((td) => ({
        text: td.textContent ?? '',
        colspan: td.getAttribute('colspan'),
        rowspan: td.getAttribute('rowspan'),
        style: td.getAttribute('style'),
        cls: td.getAttribute('class'),
      })),
    };
  }, spanValidClip.html);
  assert.deepEqual(spanValidDom, {
    th: {
      text: 'Header keep',
      colspan: '2',
      rowspan: null,
      style: null,
      cls: null,
    },
    tds: [
      { text: '', colspan: null, rowspan: null, style: null, cls: null },
      { text: '', colspan: '2', rowspan: null, style: null, cls: null },
      { text: 'Done :party_fox:', colspan: null, rowspan: null, style: null, cls: null },
    ],
  });
  assertCleanClipboardHtml(spanValidClip.html, 'hidden th with visible descendant and span validation');

  // 3a: Outer-container selection preserves neutral <ul> and <ol start="3"> shells and drops wholly hidden lists.
  await selectNodeContents(page, '[data-testid="r12-list-outer"]');
  const listOuterClip = await copyAndPasteIntoComposer(page);
  assert.equal(listOuterClip.defaultPrevented, true);
  assert.equal(
    listOuterClip.plain,
    'List intro :party_fox:\n\nAlpha bullet\nBeta :party_fox: nested\n\nStep three\nStep seven\nStep :party_fox: end',
    `text/plain preserves all visible list items cleanly (got: ${JSON.stringify(listOuterClip.plain)})`,
  );
  assert.equal((listOuterClip.html.match(/:party_fox:/g) ?? []).length, 3, 'keeps only the 3 visible :party_fox: occurrences');
  for (const secret of ['Secret bullet', 'Secret prefix', 'Secret step', 'Secret bad', 'Secret ordered item', 'Wholly hidden']) {
    assert.ok(!listOuterClip.plain.includes(secret), `text/plain excludes "${secret}"`);
    assert.ok(!listOuterClip.html.includes(secret), `text/html excludes "${secret}"`);
  }
  assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(listOuterClip.html), `no visibility: hidden in HTML (got: ${listOuterClip.html})`);
  const listOuterDom = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const uls = [...holder.querySelectorAll('ul')];
    const ols = [...holder.querySelectorAll('ol')];
    const ulLis = uls[0] ? [...uls[0].children] : [];
    const olLis = ols[0] ? [...ols[0].children] : [];
    return {
      ulCount: uls.length,
      olCount: ols.length,
      ulStyle: uls[0]?.getAttribute('style') ?? null,
      ulClass: uls[0]?.getAttribute('class') ?? null,
      ulItems: ulLis.map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: el.textContent ?? '',
        cls: el.getAttribute('class'),
      })),
      olStart: ols[0]?.getAttribute('start') ?? null,
      olStyle: ols[0]?.getAttribute('style') ?? null,
      olClass: ols[0]?.getAttribute('class') ?? null,
      olItems: olLis.map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: el.textContent ?? '',
        value: el.getAttribute('value'),
        cls: el.getAttribute('class'),
      })),
    };
  }, listOuterClip.html);
  assert.deepEqual(listOuterDom, {
    ulCount: 1,
    olCount: 1,
    ulStyle: null,
    ulClass: null,
    ulItems: [
      { tag: 'li', text: 'Alpha bullet', cls: null },
      { tag: 'li', text: 'Beta :party_fox: nested', cls: null },
    ],
    olStart: '3',
    olStyle: null,
    olClass: null,
    olItems: [
      { tag: 'li', text: 'Step three', value: null, cls: null },
      { tag: 'li', text: 'Step seven', value: '7', cls: null },
      { tag: 'li', text: 'Step :party_fox: end', value: null, cls: null },
    ],
  });
  assertCleanClipboardHtml(listOuterClip.html, 'outer container with hidden ul/ol shells and wholly hidden lists');

  // 3b: Selecting directly inside the hidden <ol start="3"> preserves <ol start="3"> via wrapFragmentWithContext.
  await selectNodeContents(page, '[data-testid="r12-hidden-ol-start"]');
  const olAncestorClip = await copyAndPasteIntoComposer(page);
  assert.equal(olAncestorClip.defaultPrevented, true);
  assert.equal(olAncestorClip.plain, 'Step three\nStep seven\nStep :party_fox: end');
  assert.ok(!/visibility\s*:\s*(?:hidden|collapse)/i.test(olAncestorClip.html));
  const olAncestorDom = await evalBounded(page, (html: string) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const ol = holder.querySelector('ol');
    return ol
      ? {
          start: ol.getAttribute('start'),
          style: ol.getAttribute('style'),
          cls: ol.getAttribute('class'),
          items: [...ol.children].map((li) => ({
            text: li.textContent ?? '',
            value: li.getAttribute('value'),
          })),
        }
      : null;
  }, olAncestorClip.html);
  assert.deepEqual(olAncestorDom, {
    start: '3',
    style: null,
    cls: null,
    items: [
      { text: 'Step three', value: null },
      { text: 'Step seven', value: '7' },
      { text: 'Step :party_fox: end', value: null },
    ],
  });
  assertCleanClipboardHtml(olAncestorClip.html, 'commonAncestor hidden ol with start attribute');
  assert.deepEqual(pageErrors, []);
});
