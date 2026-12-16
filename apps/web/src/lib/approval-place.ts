/**
 * Where an agent's approval card, its receipt and a kept failed approval sit
 * in a conversation (170, piece 32).
 *
 * The server hangs an agent's action on the message it was asked in
 * (`agent_actions.message_id`, the person's request). Read in order, that put
 * the card before the agent's own words. Here the card moves under the
 * proposing agent's own message: the first message by that agent in the same
 * thread after the request, near the action's time. While the agent has said
 * nothing yet, or when it cannot be told which user the agent is, the card
 * stays under the request, as before.
 *
 * - The agent is known by its user id, from the agent list this viewer may
 *   read (`agent_employee_id` → `user_id`); never by a name.
 * - A message that names the action (`metadata.agent_action_id`, as a sent
 *   file does) is that action's message, whatever its time.
 * - Otherwise each request, in list order, takes the agent's first message
 *   after it that no earlier request has taken, within PLACE_WINDOW_MS of the
 *   action, so two requests back to back each get their own answer.
 * - Notes (server-written system rows) and deleted messages never hold a card.
 */
import { isTrustedSystemMessage } from '@/lib/message-presentation';

/** How far the agent's message may be from the action's time, either way. */
export const PLACE_WINDOW_MS = 15 * 60 * 1000;

export type PlaceMessage = {
  id: string;
  user_id: string;
  created_at?: string | null;
  parent_id?: string | null;
  is_deleted?: boolean;
  metadata?: unknown;
};

export type PlaceAction = {
  id: string;
  agent_employee_id?: string | null;
  created_at?: string | null;
};

/** An action shown under a message other than its own: `sourceId` is still the message it was asked in. */
export type PlacedAction<A> = { sourceId: string; action: A };

/** Changes exactly when a card, receipt or kept failure moves to another message (for useSteadyReading). */
export function placementKey(placed: ReadonlyMap<string, readonly PlacedAction<{ id: string }>[]>): string {
  const parts: string[] = [];
  for (const [anchor, list] of placed) for (const { sourceId, action } of list) if (anchor !== sourceId) parts.push(`${action.id}>${anchor}`);
  return parts.sort().join('|');
}

const timeOf = (value: string | null | undefined) => (typeof value === 'string' ? Date.parse(value) : Number.NaN);
const threadOf = (message: PlaceMessage) => message.parent_id ?? null;

/**
 * The actions to draw under each message, by message id, in list order.
 * `agentUserIds` maps an agent employee id to its user id; null while it is
 * unknown (not read yet, or the read failed), which leaves every card where
 * the server hung it.
 */
export function placeActions<A extends PlaceAction>(input: {
  messages: readonly PlaceMessage[];
  actionsFor: (messageId: string) => readonly A[] | undefined;
  agentUserIds: ReadonlyMap<string, string> | null;
  windowMs?: number;
}): Map<string, PlacedAction<A>[]> {
  const { messages, actionsFor, agentUserIds, windowMs = PLACE_WINDOW_MS } = input;
  const placed = new Map<string, PlacedAction<A>[]>();
  const put = (anchorId: string, entry: PlacedAction<A>) => {
    const list = placed.get(anchorId);
    if (list) list.push(entry);
    else placed.set(anchorId, [entry]);
  };

  const times = messages.map((message) => timeOf(message.created_at));
  const holdsCard = (message: PlaceMessage) => !message.is_deleted && !isTrustedSystemMessage(message.metadata);
  /** j comes after i: by time when both are known and differ, else by list order. */
  const after = (j: number, i: number) => {
    const tj = times[j]!, ti = times[i]!;
    return Number.isFinite(tj) && Number.isFinite(ti) && tj !== ti ? tj > ti : j > i;
  };
  const near = (j: number, actionAt: number) => {
    const at = times[j]!;
    return !Number.isFinite(at) || !Number.isFinite(actionAt) || Math.abs(at - actionAt) <= windowMs;
  };

  // The messages that may hold a card, by thread and sender, in list order; and those that name an action.
  const bySender = new Map<string, number[]>();
  const naming = new Map<string, number>();
  messages.forEach((message, index) => {
    if (!holdsCard(message)) return;
    const key = `${threadOf(message)}\u0000${message.user_id}`;
    const list = bySender.get(key);
    if (list) list.push(index);
    else bySender.set(key, [index]);
    const meta = message.metadata as Record<string, unknown> | null | undefined;
    const named = meta && typeof meta === 'object' ? meta.agent_action_id : undefined;
    if (typeof named === 'string' && named && !naming.has(named)) naming.set(named, index);
  });

  // Each action's agent user, where it is known and is not the request's own sender.
  const sources: Array<{ index: number; actions: readonly A[] }> = [];
  messages.forEach((message, index) => {
    const actions = actionsFor(message.id);
    if (actions && actions.length > 0) sources.push({ index, actions });
  });
  const userOf = (action: A, source: PlaceMessage): string | null => {
    const employeeId = action.agent_employee_id;
    const userId = typeof employeeId === 'string' && employeeId ? agentUserIds?.get(employeeId) : undefined;
    return userId && userId !== source.user_id ? userId : null;
  };

  // First, a message that names its action belongs to that action, so no other request takes it.
  const taken = new Set<number>();
  const anchorOf = new Map<string, number>();
  for (const { index, actions } of sources) {
    const source = messages[index]!;
    for (const action of actions) {
      const userId = userOf(action, source);
      const named = naming.get(action.id);
      if (!userId || named === undefined) continue;
      const message = messages[named]!;
      if (message.user_id !== userId || threadOf(message) !== threadOf(source) || !after(named, index)) continue;
      anchorOf.set(action.id, named);
      taken.add(named);
    }
  }

  // Then each request, in list order, takes its agent's first free message after it.
  const turnOf = new Map<string, number>();
  for (const { index, actions } of sources) {
    const source = messages[index]!;
    for (const action of actions) {
      let anchor = anchorOf.get(action.id);
      const userId = userOf(action, source);
      if (anchor === undefined && userId) {
        const turn = `${index}\u0000${userId}`;
        anchor = turnOf.get(turn);
        if (anchor === undefined) {
          const actionAt = timeOf(action.created_at);
          anchor = (bySender.get(`${threadOf(source)}\u0000${userId}`) ?? [])
            .find((j) => !taken.has(j) && after(j, index) && near(j, actionAt));
          if (anchor !== undefined) {
            taken.add(anchor);
            turnOf.set(turn, anchor);
          }
        }
      }
      put(messages[anchor ?? index]!.id, { sourceId: source.id, action });
    }
  }
  return placed;
}
