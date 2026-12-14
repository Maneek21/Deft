/** A label: its name in readable text, with a dot in the colour someone gave it. The colour is data, so it never has to carry the words. */
export function TaskLabelChip({ name, color, children }: { name: string; color: string; children?: React.ReactNode }) {
  return (
    <span className="deft-chip px-2 py-0" title={name.length > 24 ? name : undefined}>
      <span aria-hidden="true" className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: color }} />
      <span className="min-w-0 truncate">{name}</span>
      {children}
    </span>
  );
}
