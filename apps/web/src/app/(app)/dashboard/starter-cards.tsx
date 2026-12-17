'use client';

/**
 * Starter cards — first-day dashboard onboarding nudges.
 *
 * Renders three CTAs (ask Defty, invite team, create first project) above
 * the bento grid on a brand-new workspace. Each card is independently
 * dismissible via × or via clicking through the CTA (the Defty card only once
 * its DM has actually opened); dismissals persist in
 * localStorage. When the onboarding flow has been completed
 * (onboarding_state.completed === true) the component renders nothing — even
 * if dismissals haven't been written yet.
 */

import { useEffect, useState, type ComponentType } from 'react';
import { useRouter } from 'next/navigation';
import { Bot, Users, FolderPlus, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { openDeftyDm } from '@/lib/quick-actions';
import { useDashboardData } from './lib/data-provider';
import { shouldShowStarterCards } from './lib/dashboard-helpers';
import { useKeptFocus } from './lib/use-kept-focus';

type CardId = 'defty' | 'invite' | 'project';

type CardDef = {
  id: CardId;
  icon: ComponentType<{ size?: number; strokeWidth?: number }>;
  title: string;
  body: string;
  cta: string;
  href: string;
};

const CARDS: readonly CardDef[] = [
  {
    id: 'defty',
    icon: Bot,
    title: 'Ask Defty to plan your day',
    body: 'Defty can read your tasks, calendar, and messages, then suggest a focused half-day plan.',
    cta: 'Open Defty',
    href: '',
  },
  {
    id: 'invite',
    icon: Users,
    title: 'Invite your team',
    body: 'Generate one-time invite links from Settings → People and share them with your team.',
    cta: 'Invite teammates',
    href: '/settings/members',
  },
  {
    id: 'project',
    icon: FolderPlus,
    title: 'Create your first project',
    body: 'Projects hold tasks. Tasks hold work. Pick a name, pick a vibe, start there.',
    cta: 'Start a project',
    href: '/tasks',
  },
] as const;

// IDs are coupled to localStorage keys (`deft.dashboard.starter.<id>.dismissed`).
// Renaming a card id will orphan existing users' dismissals and re-show that
// card to anyone who'd previously dismissed it. Don't rename without a
// migration story for existing alpha users.
const STORAGE_PREFIX = 'deft.dashboard.starter.';
const storageKey = (id: CardId) => `${STORAGE_PREFIX}${id}.dismissed`;

function readDismissed(id: CardId): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(storageKey(id)) === 'true';
  } catch {
    return false;
  }
}

function writeDismissed(id: CardId) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey(id), 'true');
  } catch {
    /* ignore quota / privacy-mode errors */
  }
}

export const DEFTY_OPEN_ERROR = 'Could not open a chat with Defty. Try again.';

/**
 * Open Defty's DM, then dismiss the card. The card stays when the DM did not
 * open, so the person can try again. Never throws.
 */
export async function runDeftyStarterCta(
  open: () => Promise<boolean>,
  dismiss: () => void,
): Promise<boolean> {
  let opened = false;
  try {
    opened = (await open()) === true;
  } catch {
    opened = false;
  }
  if (opened) dismiss();
  return opened;
}

const DEFTY_EMAIL = 'deft-agent@system.local';

export function StarterCards() {
  const router = useRouter();
  const { user, org } = useAuth();
  const { openDmWith } = useChatContext();
  // Defty by id: a guest's member list carries no one else's email (Q15).
  const deftyUserId = org?.defty_user_id ?? null;
  const { core, coreError } = useDashboardData();
  const [onboardingState, setOnboardingState] = useState<{ loaded: boolean; completed: boolean; humanMemberCount: number }>({
    loaded: false,
    completed: true,
    humanMemberCount: 0,
  });
  const [deftyOpening, setDeftyOpening] = useState(false);
  const [deftyError, setDeftyError] = useState<string | null>(null);
  // A dismissed card takes its button with it: the keyboard goes to the section's title, or the page's.
  const keptFocus = useKeptFocus();
  const [dismissed, setDismissed] = useState<Record<CardId, boolean>>({
    defty: false,
    invite: false,
    project: false,
  });

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.get('/api/auth/onboarding'), api.get('/api/members')])
      .then(async ([onboardingRes, membersRes]) => {
        if (cancelled) return;
        if (!onboardingRes.ok || !membersRes.ok) {
          setOnboardingState({ loaded: false, completed: true, humanMemberCount: 0 });
          return;
        }
        const [state, rawMembers] = await Promise.all([
          onboardingRes.json().catch(() => null),
          membersRes.json().catch(() => null),
        ]);
        if (cancelled) return;
        const list = Array.isArray(rawMembers)
          ? rawMembers
          : Array.isArray(rawMembers?.members)
            ? rawMembers.members
            : [];
        const humanMemberCount = list.filter(
          (m: { kind?: string; is_agent?: boolean; email?: string }) =>
            m && m.kind !== 'agent' && !m.is_agent && m.email !== DEFTY_EMAIL,
        ).length;
        setDismissed({
          defty: readDismissed('defty'),
          invite: readDismissed('invite'),
          project: readDismissed('project'),
        });
        setOnboardingState({
          loaded: true,
          completed: state?.completed === true,
          humanMemberCount,
        });
      })
      .catch(() => {
        if (!cancelled) setOnboardingState({ loaded: false, completed: true, humanMemberCount: 0 });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const canShow = shouldShowStarterCards({
    loaded: onboardingState.loaded && core !== null && !coreError,
    onboardingCompleted: onboardingState.completed,
    projectCount: core?.projects.length ?? 0,
    humanMemberCount: onboardingState.humanMemberCount,
    role: user?.role,
  });

  if (!canShow) return null;

  const visible = CARDS.filter((c) => !dismissed[c.id]);
  if (visible.length === 0) return null;

  const dismiss = (id: CardId) => {
    if (dismissed[id]) return;
    writeDismissed(id);
    setDismissed((prev) => ({ ...prev, [id]: true }));
  };

  const handleCta = (card: CardDef) => {
    if (dismissed[card.id]) return;
    if (card.id === 'defty') {
      if (deftyOpening) return;
      setDeftyOpening(true);
      setDeftyError(null);
      void runDeftyStarterCta(() => openDeftyDm(api, openDmWith, deftyUserId), () => dismiss('defty'))
        .then((opened) => { if (!opened) setDeftyError(DEFTY_OPEN_ERROR); })
        .finally(() => setDeftyOpening(false));
      return;
    }
    writeDismissed(card.id);
    setDismissed((prev) => ({ ...prev, [card.id]: true }));
    router.push(card.href);
  };

  return (
    <section {...keptFocus} aria-label="Getting started" className="mb-3">
      <h2 className="deft-section-title mb-2 mt-0 text-[var(--on-surface)]">
        Welcome to your new workspace — three things to try first
      </h2>
      <div
        className="grid grid-cols-1 gap-3 sm:grid-cols-3"
      >
        {visible.map((card) => {
          const Icon = card.icon;
          return (
            <div key={card.id} className="deft-soft-card relative flex min-h-[120px] flex-col gap-2 px-4 py-3.5">
              <button
                type="button"
                onClick={() => dismiss(card.id)}
                aria-label={`Dismiss "${card.title}"`}
                title="Dismiss"
                className="deft-icon-button absolute right-1.5 top-1.5"
              >
                <X size={13} strokeWidth={2} />
              </button>
              <div className="flex items-center gap-2 pr-8">
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--bg-active)] text-[var(--primary)]">
                  <Icon size={14} strokeWidth={1.8} />
                </span>
                <h3 className="m-0 text-[14px] font-semibold text-[var(--on-surface)]">
                  {card.title}
                </h3>
              </div>
              <p className="m-0 flex-1 text-[13px] leading-[18px] text-[var(--on-surface-variant)]">
                {card.body}
              </p>
              <div>
                <button
                  type="button"
                  onClick={() => handleCta(card)}
                  disabled={card.id === 'defty' && deftyOpening}
                  className="deft-btn deft-btn-secondary deft-btn-sm"
                >
                  {card.id === 'defty' && deftyOpening ? 'Opening…' : `${card.cta} →`}
                </button>
                {card.id === 'defty' && deftyError && (
                  <p role="alert" className="mt-2 text-[12px] text-[var(--danger)]">
                    {deftyError}
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
