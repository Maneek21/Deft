'use client';

import { createContext, useContext } from 'react';
import type { ActiveHuddleInfo, HuddleClientError } from './huddle-types';
import type { NotificationLevels } from './notification-levels';
import type { LostSpaceLedger } from './space-access';
import type { SenderKind } from './message-sender';

type Space = {
  id: string;
  name: string;
  type: string;
  can_rename?: boolean;
  /** The reader made this channel or group message, and can take people out of it. */
  can_remove_members?: boolean;
  description: string | null;
  topic: string | null;
  is_default: boolean;
  is_muted?: boolean;
  notification_level?: string;
  last_read_message_id?: string | null;
  last_read_at?: string | null;
  /** Of a direct chat: who is in it, and who of them left the workspace or is paused. */
  member_ids?: string[];
  past_members?: Array<{ id: string; name: string; left?: boolean }>;
};

type ThreadMessage = {
  id: string;
  content: string;
  space_id?: string;
  user_id: string;
  user_name: string;
  user_avatar: string | null;
  user_kind?: SenderKind;
  is_deleted: boolean;
  edited_at: string | null;
  created_at: string;
  reactions?: { emoji: string; count: number; users: string[] }[];
  file_ids?: string[];
};

export type OrgMember = {
  id: string;
  name: string;
  email: string;
  kind?: 'human' | 'agent' | 'system';
  role?: string;
  agent_slug?: string | null;
  agent_handle_aliases?: string[] | null;
  avatar_url: string | null;
  status_emoji?: string | null;
  status_text?: string | null;
};

type ChatContextType = {
  spaces: Space[];
  notificationLevels?: NotificationLevels;
  activeSpaceId: string | null;
  /** Navigates to the space — updates state AND pushes/replaces the URL. */
  setActiveSpaceId: (id: string) => void;
  /** State-only sync from URL. Does NOT navigate. Used by chat/page when the
   *  URL changes (back/forward, deep link) to keep activeSpaceId in step
   *  without re-entering setActiveSpaceId's router.replace and racing it. */
  syncActiveSpaceIdFromUrl: (id: string) => void;
  /** userId → 'online' | 'idle' | 'offline' */
  presence: Map<string, 'online' | 'idle' | 'offline'>;
  threadMessage: ThreadMessage | null;
  setThreadMessage: (msg: ThreadMessage | null) => void;
  unreadCounts: Map<string, number>;
  /** False until unreadCounts holds the server's answer (an empty map before that says nothing). Absent: a provider that does not track it, taken as loaded. */
  unreadCountsLoaded?: boolean;
  mentionCounts: Map<string, number>;
  /** Reading the whole room answers how far it was read before (a time), or null when that is not known. */
  markSpaceRead: (spaceId: string, through?: string) => void | Promise<string | null>;
  refreshSpaces: () => void;
  orgMembers: OrgMember[];
  /** A missing handle is meaningful only after a successful member lookup. */
  orgMembersLoaded?: boolean;
  refreshOrgMembers?: () => void;
  /** Opens (or reuses) a DM and selects it. Resolves true only when it opened. */
  openDmWith: (memberId: string, memberName?: string) => Promise<boolean>;
  startHuddle?: (spaceId: string) => Promise<void>;
  joinHuddleBySpace?: (spaceId: string) => Promise<void>;
  huddleSpaceId?: string | null;
  huddleBusy: boolean;
  huddleError: HuddleClientError | null;
  clearHuddleError: () => void;
  activeHuddles: Map<string, ActiveHuddleInfo>;
  /** The space this person just lost while it was open (lib/space-access.ts); the chat page says so instead of showing it. */
  accessLostSpaceId?: string | null;
  /** Forgets {@link accessLostSpaceId} once another space is opened. */
  clearAccessLost?: () => void;
  /**
   * The layout's record of the spaces this screen lost (W2-LIFE-003). A
   * screen that reads its own chat list (the Inbox's chat names, B4) marks
   * it before the read and filters the answer through it, so a read already
   * in flight when a space is lost can't bring that space back.
   */
  spaceLossLedger?: Pick<LostSpaceLedger, 'mark' | 'filterRead'>;
};

export const ChatContext = createContext<ChatContextType>({
  spaces: [],
  activeSpaceId: null,
  setActiveSpaceId: () => {},
  syncActiveSpaceIdFromUrl: () => {},
  presence: new Map(),
  threadMessage: null,
  setThreadMessage: () => {},
  unreadCounts: new Map(),
  mentionCounts: new Map(),
  markSpaceRead: () => {},
  refreshSpaces: () => {},
  orgMembers: [],
  openDmWith: async () => false,
  startHuddle: async () => {},
  joinHuddleBySpace: async () => {},
  huddleBusy: false,
  huddleError: null,
  clearHuddleError: () => {},
  activeHuddles: new Map(),
});

export function useChatContext() {
  return useContext(ChatContext);
}
