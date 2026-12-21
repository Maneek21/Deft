import type { ToastInput } from '@/components/toast';
import { htmlToText } from '@deft/shared/rich-text';
import { api } from './api';
import { getActiveSessionCacheScope } from './session-cache';
import { findUnboundAiHandle, type MentionIdentity } from './mention-suggestions';

/**
 * An agent this person may not use: whom to ask, in the words the server sends
 * with the member. Undefined for a person, and for an agent they may use.
 */
export function askForAccess(member: { agent_can_invoke?: boolean; agent_ask_for_access?: string | null } | undefined): string | undefined {
  return member?.agent_can_invoke === false ? member.agent_ask_for_access || 'Ask an admin for access' : undefined;
}

export function personFieldOption(member: { name: string; agent_can_invoke?: boolean; agent_ask_for_access?: string | null }) {
  const hint = askForAccess(member);
  return { disabled: Boolean(hint), label: hint ? `${member.name} · ${hint}` : member.name };
}

/** The line that comes back to the sender alone when what they sent names an agent they may not use. */
export function agentAccessNotice(answer: unknown): string | null {
  const line = (answer as { agent_access_notice?: unknown } | null)?.agent_access_notice;
  return typeof line === 'string' && line ? line : null;
}

export type AgentNotInRoom = { user_id: string; message: string; can_add: boolean };

/** The agents a message names that are not in its room, as the server tells its sender alone. */
export function agentsNotInRoom(answer: unknown): AgentNotInRoom[] {
  const agents = (answer as { agents_not_in_room?: unknown } | null)?.agents_not_in_room;
  return Array.isArray(agents) ? agents.filter((agent): agent is AgentNotInRoom => typeof agent?.user_id === 'string' && typeof agent?.message === 'string') : [];
}

const ADD_AGENT_EVENT = 'deft-add-agent-to-room';

// getText() alone includes quoted examples, link labels, code and picked names.
function typedMessage(text: string, html?: string) {
  if (!text.includes('@')) return '';
  if (html) {
    const body = document.createElement('template');
    body.innerHTML = html;
    for (const part of body.content.querySelectorAll('pre, code, blockquote, q, a, [data-mention-uuid], [data-deft-ref-kind]')) {
      part.replaceWith(' ');
    }
    text = htmlToText(body.innerHTML, { blockSeparator: '\n' });
  }
  // Pair code fences before removing quoted lines, which can contain the
  // closing fence. Only a fence on its own line can start an unfinished block.
  return text
    .replace(/(```|~~~)[\s\S]*?\1/g, ' ')
    .replace(/^[ \t]*(?:```|~~~)[\w.+-]*[ \t]*\r?\n[\s\S]*/m, ' ')
    .replace(/``[^\n]*?``|`[^`\n]*`/g, ' ')
    .replace(/^[ \t]*(?:-+[ \t]*)?(?:begin forwarded message:|forwarded message[ \t]*[-:]|original message[ \t]*-)[\s\S]*/im, ' ')
    .replace(/^[ \t]*>[^\n]*/gm, ' ')
    .replace(/\[[^[\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/g, ' ')
    .replace(/“[^”\n]*”|"[^"\n]*"/g, ' ');
}

function couldBePerson(handle: string, members: readonly MentionIdentity[]) {
  return members.some(member => member.kind !== 'agent' && member.name?.toLowerCase().split(/\s+/).includes(handle));
}

/** Tells the sender about those agents; "Add to room" opens the room's own question about adding an agent. */
export async function sayAgentsNotInRoom(answer: unknown, spaceId: string, toast: (toast: ToastInput) => void,
  sent?: { text: string; html?: string; members: readonly MentionIdentity[] }): Promise<void> {
  const absent = agentsNotInRoom(answer);
  for (const agent of absent) {
    toast({
      message: agent.message, tone: 'error',
      ...(agent.can_add === true ? { action: { label: 'Add to room', run: async () => {
        window.dispatchEvent(new CustomEvent(ADD_AGENT_EVENT, { detail: { spaceId, userId: agent.user_id } }));
      } } } : {}),
    });
  }
  if (absent.length || agentAccessNotice(answer) || !sent?.members.length) return;
  const text = typedMessage(sent.text, sent.html);
  for (const [, name] of text.toLowerCase().matchAll(/(?:^|\s)@([\w-]+)(?=$|\s|[,!?:;]|\.(?=$|\s))/g)) {
    const handle = findUnboundAiHandle(name, sent.members);
    if (handle && handle === name && !couldBePerson(handle, sent.members)) {
      // The sender may have just connected this agent, or another admin may have done so.
      // Only a fresh answer for this session can confirm the name is still unbound.
      const scope = getActiveSessionCacheScope();
      if (!scope) return;
      try {
        const response = await api.get('/api/members');
        if (!response.ok) return;
        const members = await response.json();
        if (!Array.isArray(members) || !members.length || scope !== getActiveSessionCacheScope()
          || !findUnboundAiHandle(handle, members) || couldBePerson(handle, members)) return;
      } catch { return; }
      toast({ message: `@${handle} isn't connected, so it won't reply.`, tone: 'error' });
      break;
    }
  }
}

/** Calls `open` when someone chose to add an agent to `spaceId`. */
export function onAddAgentToRoom(spaceId: string, open: (userId: string) => void): () => void {
  const listen = (event: Event) => {
    const asked = (event as CustomEvent<{ spaceId: string; userId: string }>).detail;
    if (asked.spaceId === spaceId) open(asked.userId);
  };
  window.addEventListener(ADD_AGENT_EVENT, listen);
  return () => window.removeEventListener(ADD_AGENT_EVENT, listen);
}
