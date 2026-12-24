/** Under a message that a schedule posted as its owner (apps/api/src/lib/agent-schedules.ts). Only the server sets this. */
export function SentBySchedule({ metadata }: { metadata: unknown }) {
  const schedule = metadata && typeof metadata === 'object' ? (metadata as { schedule?: unknown }).schedule : null;
  if (!schedule) return null;
  const byWebhook = (schedule as { started_by?: unknown }).started_by === 'webhook';
  return (
    <span data-sent-by-schedule="" className="mt-0.5 block text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
      Sent by a schedule{byWebhook && ', started by a webhook'}
    </span>
  );
}
