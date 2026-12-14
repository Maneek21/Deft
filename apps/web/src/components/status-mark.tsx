import { statusVisual } from '@/lib/task-visuals';

type Props = {
  status: string;
  /** The shape's size in px. */
  size?: number;
  /** Writes the status word after the shape. */
  label?: boolean;
  /** For a mark whose word is already written right beside it: hidden from screen readers. */
  decorative?: boolean;
  className?: string;
};

/** A task status: its shape in its colour. On its own it is named for screen readers and on hover. */
export function StatusMark({ status, size = 12, label = false, decorative = false, className }: Props) {
  const visual = statusVisual(status);
  const Icon = visual.icon;
  const named = !label && !decorative;
  return (
    <span
      className={`inline-flex flex-shrink-0 items-center gap-1${className ? ` ${className}` : ''}`}
      style={{ color: visual.fg }}
      role={named ? 'img' : undefined}
      aria-label={named ? visual.label : undefined}
      title={named ? visual.label : undefined}
      aria-hidden={decorative || undefined}
    >
      <Icon size={size} aria-hidden="true" />
      {label && <span>{visual.label}</span>}
    </span>
  );
}
