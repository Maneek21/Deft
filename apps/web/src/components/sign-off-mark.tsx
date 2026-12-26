import { CircleCheck, Clock3, History, PencilLine } from 'lucide-react';
import type { SignOffMark as Mark } from '@/lib/task-sign-offs';

const MARKS: Record<Mark['state'], { Icon: typeof Clock3; tone: 'neutral' | 'done' | 'blocked' | 'review'; text: string; says: (name: string) => string }> = {
  waiting: { Icon: Clock3, tone: 'neutral', text: 'Waiting for sign-off', says: (name) => `Waiting for ${name} to sign off` },
  signed_off: { Icon: CircleCheck, tone: 'done', text: 'Signed off', says: (name) => `Signed off by ${name}` },
  changes_wanted: { Icon: PencilLine, tone: 'blocked', text: 'Changes wanted', says: (name) => `${name} asked for changes` },
  changed: { Icon: History, tone: 'review', text: 'Changed since', says: (name) => `Changed since ${name} was asked to sign off` },
};

export const signOffTone = (state: Mark['state']) => ({ background: `var(--status-${MARKS[state].tone}-bg)`, color: `var(--status-${MARKS[state].tone}-fg)` });

/** Where a task's sign-off stands: a small mark on a card, or the icon alone in a table row. */
export function SignOffMark({ mark, iconOnly = false }: { mark: Mark | null | undefined; iconOnly?: boolean }) {
  if (!mark) return null;
  const { Icon, text, says } = MARKS[mark.state];
  const label = says(mark.person_name);
  return (
    <span className={`inline-flex min-w-0 max-w-full flex-shrink-0 items-center gap-1 rounded-[var(--radius-sm)] text-[12px] font-medium leading-4 ${iconOnly ? 'p-0.5' : 'self-start px-1.5 py-0.5'}`}
      style={signOffTone(mark.state)} title={label} data-sign-off={mark.state}>
      <Icon size={12} aria-hidden="true" className="flex-shrink-0" />
      {iconOnly ? <span className="sr-only">{label}</span> : <span className="min-w-0 truncate">{text}</span>}
    </span>
  );
}

/** The icon of a state, where the words stand beside it. */
export function SignOffIcon({ state }: { state: Mark['state'] }) {
  const { Icon } = MARKS[state];
  return <Icon size={14} aria-hidden="true" className="mt-[3px] flex-shrink-0" />;
}
