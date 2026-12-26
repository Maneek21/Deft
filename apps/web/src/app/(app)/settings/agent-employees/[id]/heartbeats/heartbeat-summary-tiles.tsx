export type HeartbeatCostSummary = {
  total_actions: number;
  turn_count: number;
};

/** The scheduled checks of the last 24 hours, and how many of them gave the agent work. */
export function HeartbeatSummaryTiles({ summary }: { summary: HeartbeatCostSummary }) {
  return (
    <div className="grid grid-cols-2 gap-4 mb-6">
      {[['Checks in 24 hours', summary.turn_count], ['Checks that gave it work', summary.total_actions]].map(([label, value]) => (
        <div key={label} className="deft-soft-card p-4">
          <div className="text-xs text-[var(--on-surface-variant)]">{label}</div>
          <div className="text-2xl font-semibold mt-1">{value}</div>
        </div>
      ))}
    </div>
  );
}
