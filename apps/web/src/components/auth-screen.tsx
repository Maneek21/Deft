import type { HTMLAttributes, ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Logo } from '@/components/brand/logo';
import { PersonAvatar } from '@/components/person-avatar';
import { WorkspaceLogo } from '@/components/workspace-logo';

// The frame of the pages outside the workspace (sign-in, sign-up, invite, passwords, two-step setup, welcome, the
// access page): the logo over one card on the window ground. Those pages are always in the default highlight
// (lib/theme-first-paint.ts).

const WIDTHS = { md: 'max-w-[440px]', lg: 'max-w-[520px]', xl: 'max-w-[560px]', '2xl': 'max-w-2xl' } as const;

// `align="top"` is for a card that grows once its content arrives, so what a person is reading does not move.
export function AuthScreen({ children, width = 'md', align = 'center', logo }: { children: ReactNode; /** In place of Deft's. */ logo?: ReactNode; width?: keyof typeof WIDTHS; align?: 'center' | 'top' }) {
  return (
    <div className={`flex min-h-screen flex-col items-center ${align === 'top' ? 'justify-start' : 'justify-center'} bg-[var(--surface-lowest)] px-4 py-10`}>
      <main className={`flex w-full flex-col items-center gap-6 ${WIDTHS[width]}`}>
        {logo ?? <Logo variant="wordmark" className="h-10 w-auto" priority />}
        {children}
      </main>
    </div>
  );
}

/** For a link that stands alone: a 44px target on touch and on a narrow screen, as the shared controls are. */
export const LINK_TARGET = 'max-[720px]:inline-flex max-[720px]:min-h-11 max-[720px]:min-w-11 max-[720px]:items-center max-[720px]:justify-center pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center';

/** The one floating card. */
export function AuthCard({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`deft-soft-card flex w-full flex-col gap-5 p-6 sm:p-8${className ? ` ${className}` : ''}`}>{children}</div>;
}

/** Which workspace this is about: its logo, or its first letter, with its name and who is signed in. */
export function AuthWorkspace({ name, logoUrl, person }: { name: string; logoUrl?: string | null; person?: string }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      {/* A square, so it does not read as a person. */}
      {logoUrl ? <WorkspaceLogo logoUrl={logoUrl} name={name} size={40} /> : <PersonAvatar name={name} size={40} className="rounded-lg!" />}
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="deft-section-title text-[var(--on-surface)]"><span className="sr-only">Workspace: </span><bdi>{name}</bdi></p>
        {person && <p className="text-[13px] leading-[18px] text-[var(--on-surface-variant)]">Signed in as <bdi>{person}</bdi></p>}
      </div>
    </div>
  );
}

const TONES = {
  error: 'bg-[var(--danger-subtle)] text-[var(--danger)]',
  done: 'bg-[var(--status-done-bg)] text-[var(--status-done-fg)]',
  info: 'border border-[var(--ghost-border)] bg-[var(--surface-container-low)] text-[var(--on-surface-variant)]',
} as const;

/** A message in a box. Give it role="alert" where it appears after an action, or put it in an AuthStatus. */
export function AuthAlert({ tone = 'error', children, ...rest }: HTMLAttributes<HTMLDivElement> & { tone?: keyof typeof TONES }) {
  return (
    <div {...rest} className={`rounded-lg px-4 py-3 text-[13px] leading-[18px] ${TONES[tone]}`}>
      {children}
    </div>
  );
}

/** Where a message appears after an action. It is on the page, empty, before that, so that a screen reader reads the message out. */
export function AuthStatus({ children }: { children?: ReactNode }) {
  return <div role="status" className={children ? undefined : 'sr-only'}>{children}</div>;
}

/** Shows or hides what is typed. It sits inside the right end of its field, which needs `pr-12` and a `relative` parent. */
export function RevealButton({ shown, onToggle, showLabel = 'Show password', hideLabel = 'Hide password' }: {
  shown: boolean;
  onToggle: () => void;
  showLabel?: string;
  hideLabel?: string;
}) {
  return (
    <button type="button" onClick={onToggle} aria-label={shown ? hideLabel : showLabel}
      className="deft-icon-button absolute right-0.5 top-1/2 -translate-y-1/2">
      {shown ? <EyeOff size={16} /> : <Eye size={16} />}
    </button>
  );
}
