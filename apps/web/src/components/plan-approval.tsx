'use client';

type PlanStep = {
  id: string;
  description: string;
  tool: string;
  is_write?: boolean;
  condition?: { step_id: string; on_false: string };
  status: string;
};

type PlanApprovalProps = {
  plan: {
    id: string;
    title: string;
    description?: string;
    steps: PlanStep[];
  };
  onApprove: () => void;
  onReject: () => void;
};

function StepStatusIcon({ status }: { status: string }) {
  switch (status) {
    case 'completed':
      return <span style={{ color: 'var(--status-done-fg)' }}>✓</span>;
    case 'failed':
      return <span style={{ color: 'var(--danger)' }}>✗</span>;
    case 'waiting_approval':
      return <span style={{ color: 'var(--status-review-fg)' }}>⏸</span>;
    default:
      return <span style={{ color: 'var(--outline)' }}>○</span>;
  }
}

function ToolBadge({ isWrite }: { isWrite?: boolean }) {
  return (
    <span className="deft-chip whitespace-nowrap"
      style={isWrite ? { background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' } : undefined}>
      {isWrite ? 'write — needs approval' : 'read'}
    </span>
  );
}

export default function PlanApproval({ plan, onApprove, onReject }: PlanApprovalProps) {
  // Build a map of step id -> step index for condition display
  const stepIndexMap = new Map<string, number>();
  plan.steps.forEach((step, i) => {
    stepIndexMap.set(step.id, i + 1);
  });

  return (
    <div className="deft-soft-card w-full max-w-[520px] p-4">
      <div className="mb-3">
        <span className="text-[14px] font-semibold" style={{ color: 'var(--on-surface)' }}>
          Plan — &ldquo;{plan.title}&rdquo; ({plan.steps.length} step{plan.steps.length !== 1 ? 's' : ''})
        </span>
        {plan.description && (
          <p className="mt-1 text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>{plan.description}</p>
        )}
      </div>

      <div className="mb-4 flex flex-col gap-1.5">
        {plan.steps.map((step, index) => (
          <div key={step.id}>
            <div className="flex items-start gap-2 text-[13px] leading-5">
              <span className="deft-num w-5 flex-shrink-0 text-right text-[12px]" style={{ color: 'var(--outline)' }}>{index + 1}.</span>
              <span className="flex-shrink-0"><StepStatusIcon status={step.status} /></span>
              <span className="min-w-0 flex-1 break-words" style={{ color: 'var(--on-surface)' }}>{step.description}</span>
              <span className="flex-shrink-0"><ToolBadge isWrite={step.is_write} /></span>
            </div>
            {step.condition && (
              <div className="ml-12 text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
                ↳ Condition: if step {stepIndexMap.get(step.condition.step_id) ?? '?'} {step.condition.on_false}
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="flex gap-2">
        <button type="button" onClick={onApprove} className="deft-btn deft-btn-primary deft-btn-sm">Approve &amp; Execute</button>
        <button type="button" onClick={onReject} className="deft-btn deft-btn-ghost deft-btn-sm">Reject</button>
      </div>
    </div>
  );
}
