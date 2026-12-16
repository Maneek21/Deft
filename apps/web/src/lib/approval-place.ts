/**
 * Where an agent's approval card, its receipt and a kept failed approval sit
 * in a conversation (170, piece 32).
 *
 * The server hangs an agent's action on the message it was asked in
 * (`agent_actions.message_id`, the person's request). Read in order, that put
 * the card before the agent's own words. Here the card moves under the
 * proposing agent's own message in the same thread after the request. While
 * the agent has said nothing yet, or when it cannot be told which user the
 * agent is, the card stays under the request, as before.
 *
 * - The agent is known by its user id, from the agent list this viewer may
 *   read (`agent_employee_id` → `user_id`); never by a name.
 * - A message that names an action (`metadata.agent_action_id`, as a sent file
 *   does) is that action's message, whatever its time. The request's other
 *   actions by the same agent share it, unless they name their own. No other
 *   request ever takes it, also when the named action is not on this screen.
 * - When the request itself is not loaded (an older page), a message that
 *   names an action and its request (`source_message_id`) still shows it, if
 *   the room's loaded lists have it.
 * - Otherwise an agent message is paired with the request whose action was
 *   raised nearest to it in time, among that agent's requests before it in the
 *   same thread and within PLACE_WINDOW_MS. The agent raises a card at about
 *   the time it answers, so the action's time is the best signal; and a pair
 *   never depends on which other cards are still in the list. With no times,
 *   the first free answer in list order.
 * - Notes, deleted messages and rows chat does not draw never hold a card.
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

/** An action proposed by an agent employee (the list rows carry `agent_employee_id`). */
export function isAgentEmployeeAction(action: object): boolean {
  const employeeId = (action as PlaceAction).agent_employee_id;
  return typeof employeeId === 'string' && employeeId.length > 0;
}

/** An action shown under a message other than its own: `sourceId` is still the message it was asked in. */
export type PlacedAction<A> = { sourceId: string; action: A };

/** A row the chat draws: not a tool result, not hidden (space-chat.tsx renders with this, so placement uses it too). */
export function isDrawnChatMessage(message: { metadata?: unknown }): boolean {
  const meta = (message.metadata && typeof message.metadata === 'object' ? message.metadata : {}) as Record<string, unknown>;
  return meta.kind !== 'tool_result' && meta.hidden !== true;
}

/** Changes exactly when a card, receipt or kept failure moves to another message (for useSteadyReading). */
export function placementKey(placed: ReadonlyMap<string, readonly PlacedAction<{ id: string }>[]>): string {
  const parts: string[] = [];
  for (const [anchor, list] of placed) for (const { sourceId, action } of list) if (anchor !== sourceId) parts.push(`${action.id}>${anchor}`);
  return parts.sort().join('|');
}

const timeOf = (value: string | null | undefined) => (typeof value === 'string' ? Date.parse(value) : Number.NaN);
const threadOf = (message: PlaceMessage) => message.parent_id ?? null;
const metaText = (message: PlaceMessage, key: string): string | null => {
  const meta = message.metadata as Record<string, unknown> | null | undefined;
  const value = meta && typeof meta === 'object' ? meta[key] : undefined;
  return typeof value === 'string' && value ? value : null;
};

/**
 * What `actionsFor` listed under each request before and lists no longer (dismissed or settled somewhere else, or
 * dropped from the lists). `seen` is the room's memory, one per mounted list; it only grows. placeActions lets these
 * keep the answer they were paired with, so a card that goes never moves a card still drawn (round 3, item 2).
 */
export function goneActions<A extends { id: string }>(seen: Map<string, Map<string, A>>, messageIds: readonly string[],
  actionsFor: (messageId: string) => readonly A[] | undefined): (messageId: string) => readonly A[] | undefined {
  const gone = new Map<string, A[]>();
  for (const id of messageIds) {
    const listed = actionsFor(id) ?? [];
    const before = seen.get(id);
    if (before) {
      const now = new Set(listed.map((action) => action.id));
      const left = [...before.values()].filter((action) => !now.has(action.id));
      if (left.length > 0) gone.set(id, left);
    }
    if (listed.length === 0) continue;
    const memory = before ?? new Map<string, A>();
    for (const action of listed) memory.set(action.id, action);
    seen.set(id, memory);
  }
  return (messageId) => gone.get(messageId);
}

/**
 * The actions to draw under each message, by message id, in list order.
 * `agentUserIds` maps an agent employee id to its user id; null while it is
 * unknown (not read yet, or the read failed), which leaves every card where
 * the server hung it. `shownElsewhere` holds requests drawn outside `messages`
 * (a thread's parent), whose actions are never drawn here. `gone` gives the
 * actions a request listed before and no longer (goneActions): they still take
 * part in the pairing, so the cards left keep their places, and are not drawn.
 */
export function placeActions<A extends PlaceAction>(input: {
  messages: readonly PlaceMessage[];
  actionsFor: (messageId: string) => readonly A[] | undefined;
  agentUserIds: ReadonlyMap<string, string> | null;
  windowMs?: number;
  shownElsewhere?: ReadonlySet<string>;
  gone?: (messageId: string) => readonly A[] | undefined;
}): Map<string, PlacedAction<A>[]> {
  const { messages, actionsFor, agentUserIds, windowMs = PLACE_WINDOW_MS, shownElsewhere, gone } = input;
  const placed = new Map<string, PlacedAction<A>[]>();
  const put = (anchorId: string, entry: PlacedAction<A>) => {
    const list = placed.get(anchorId);
    if (list) list.push(entry);
    else placed.set(anchorId, [entry]);
  };

  const times = messages.map((message) => timeOf(message.created_at));
  const loaded = new Set(messages.map((message) => message.id));
  const holdsCard = (message: PlaceMessage) => !message.is_deleted && isDrawnChatMessage(message) && !isTrustedSystemMessage(message.metadata);
  /** j comes after i: by time when both are known and differ, else by list order. */
  const after = (j: number, i: number) => {
    const tj = times[j]!, ti = times[i]!;
    return Number.isFinite(tj) && Number.isFinite(ti) && tj !== ti ? tj > ti : j > i;
  };
  /** How far message j is from an action's time; Infinity when either time is unknown (then list order decides). */
  const gap = (j: number, actionAt: number) => {
    const at = times[j]!;
    return Number.isFinite(at) && Number.isFinite(actionAt) ? Math.abs(at - actionAt) : Number.POSITIVE_INFINITY;
  };

  // The messages that may hold a card, by thread and sender, in list order; and those that name an action.
  const bySender = new Map<string, number[]>();
  const naming = new Map<string, number>();
  const namesAction = new Set<number>();
  messages.forEach((message, index) => {
    if (!holdsCard(message)) return;
    const key = `${threadOf(message)}\u0000${message.user_id}`;
    const list = bySender.get(key);
    if (list) list.push(index);
    else bySender.set(key, [index]);
    const named = metaText(message, 'agent_action_id');
    if (named) {
      namesAction.add(index);
      if (!naming.has(named)) naming.set(named, index);
    }
  });

  // A request's actions, with those it listed before and no longer: those still claim their answer, unseen.
  const sources: Array<{ index: number; actions: readonly A[] }> = [];
  const ghosts = new Set<string>();
  messages.forEach((message, index) => {
    const listed = actionsFor(message.id) ?? [];
    const left = (gone?.(message.id) ?? []).filter((action) => !listed.some((other) => other.id === action.id));
    for (const action of left) ghosts.add(action.id);
    const actions = left.length > 0 ? [...listed, ...left] : listed;
    if (actions.length > 0) sources.push({ index, actions });
  });
  const agentUser = (action: A): string | null => {
    const employeeId = action.agent_employee_id;
    return (typeof employeeId === 'string' && employeeId ? agentUserIds?.get(employeeId) : undefined) ?? null;
  };
  /** The action's agent user, where it is known and is not the request's own sender. */
  const userOf = (action: A, source: PlaceMessage): string | null => {
    const userId = agentUser(action);
    return userId && userId !== source.user_id ? userId : null;
  };
  const turnKey = (index: number, userId: string) => `${index}\u0000${userId}`;

  // First, a message that names its action belongs to that action; its request's other actions by the same agent
  // share the first such message.
  const anchorOf = new Map<string, number>();
  const exactTurn = new Map<string, number>();
  for (const { index, actions } of sources) {
    const source = messages[index]!;
    for (const action of actions) {
      const userId = userOf(action, source);
      const named = naming.get(action.id);
      if (!userId || named === undefined) continue;
      const message = messages[named]!;
      if (message.user_id !== userId || threadOf(message) !== threadOf(source) || !after(named, index)) continue;
      anchorOf.set(action.id, named);
      const turn = turnKey(index, userId);
      const first = exactTurn.get(turn);
      if (first === undefined || named < first) exactTurn.set(turn, named);
    }
  }

  // Then each remaining request and agent (a turn) is paired with that agent's free message nearest its actions' time.
  type Turn = { key: string; index: number; userId: string; actionTimes: number[] };
  const turns = new Map<string, Turn>();
  for (const { index, actions } of sources) {
    const source = messages[index]!;
    for (const action of actions) {
      const userId = userOf(action, source);
      if (!userId || anchorOf.has(action.id)) continue;
      const key = turnKey(index, userId);
      if (exactTurn.has(key)) continue;
      const turn = turns.get(key) ?? { key, index, userId, actionTimes: [] };
      turn.actionTimes.push(timeOf(action.created_at));
      turns.set(key, turn);
    }
  }
  const pairs: Array<{ turn: Turn; j: number; distance: number }> = [];
  for (const turn of turns.values()) {
    const thread = threadOf(messages[turn.index]!);
    for (const j of bySender.get(`${thread}\u0000${turn.userId}`) ?? []) {
      // A message that names an action is that action's alone, also when the named one is not on this screen.
      if (namesAction.has(j) || !after(j, turn.index)) continue;
      const distances = turn.actionTimes.map((actionAt) => gap(j, actionAt));
      if (!distances.some((distance) => !Number.isFinite(distance) || distance <= windowMs)) continue;
      pairs.push({ turn, j, distance: Math.min(...distances) });
    }
  }
  pairs.sort((a, b) => (a.distance === b.distance ? a.turn.index - b.turn.index || a.j - b.j : a.distance - b.distance));
  const turnAnchor = new Map<string, number>();
  const used = new Set<number>();
  for (const { turn, j } of pairs) {
    if (turnAnchor.has(turn.key) || used.has(j)) continue;
    turnAnchor.set(turn.key, j);
    used.add(j);
  }

  for (const { index, actions } of sources) {
    const source = messages[index]!;
    for (const action of actions) {
      if (ghosts.has(action.id)) continue;
      const userId = userOf(action, source);
      const key = userId ? turnKey(index, userId) : null;
      const anchor = anchorOf.get(action.id) ?? (key ? exactTurn.get(key) ?? turnAnchor.get(key) : undefined);
      put(messages[anchor ?? index]!.id, { sourceId: source.id, action });
    }
  }

  // A request outside the loaded messages: the message naming its action and the request still shows it.
  messages.forEach((message, j) => {
    const named = metaText(message, 'agent_action_id');
    const sourceId = metaText(message, 'source_message_id');
    if (!named || !sourceId || naming.get(named) !== j || !holdsCard(message) || loaded.has(sourceId) || shownElsewhere?.has(sourceId)) return;
    const action = actionsFor(sourceId)?.find((candidate) => candidate.id === named);
    if (action && agentUser(action) === message.user_id) put(message.id, { sourceId, action });
  });
  return placed;
}
