'use client';

type PlanStep = {
  id: string;
  description: string;
  tool: string;
  status: string; // pending, running, completed, failed, skipped, waiting_approval
  result?: any;
  error?: string;
};

type PlanProgressProps = {
  plan: {
    id: string;
    title: string;
    steps: PlanStep[];
    status: string; // executing, paused, completed, failed
  };
  onApproveStep?: (stepId: string) => void;
  onPause?: () => void;
  onResume?: () => void;
  onAbort?: () => void;
  resumeCountdown?: number; // seconds remaining for auto-resume
};

function StepStatusIcon({ status }: { status: string }) {
  switch (status) {
    case 'running':
      return <span className="inline-flex animate-pulse motion-reduce:animate-none" style={{ color: 'var(--status-progress-fg)' }}>⟳</span>;
    case 'completed':
      return <span style={{ color: 'var(--status-done-fg)' }}>✓</span>;
    case 'failed':
      return <span style={{ color: 'var(--danger)' }}>✗</span>;
    case 'skipped':
      return <span style={{ color: 'var(--outline)' }}>↷</span>;
    case 'waiting_approval':
      return <span style={{ color: 'var(--status-review-fg)' }}>⏸</span>;
    default:
      return <span style={{ color: 'var(--outline)' }}>○</span>;
  }
}

function summarizeResult(result: any): string {
  if (!result) return '';
  if (typeof result === 'string') return result.length > 100 ? result.slice(0, 100) + '...' : result;
  if (result.summary) return String(result.summary);
  if (result.message) return String(result.message);
  return '';
}

export default function PlanProgress({
  plan,
  onApproveStep,
  onPause,
  onResume,
  onAbort,
  resumeCountdown,
}: PlanProgressProps) {
  const completedCount = plan.steps.filter((s) => s.status === 'completed').length;
  const totalCount = plan.steps.length;

  return (
    <div className="deft-soft-card w-full max-w-[520px] p-4">
      <div className="mb-3 text-[14px] font-semibold" style={{ color: 'var(--on-surface)' }}>{plan.title}</div>

      <div className="mb-4 flex flex-col gap-1.5">
        {plan.steps.map((step, index) => (
          <div key={step.id}>
            <div className="flex items-start gap-2 text-[13px] leading-5">
              <span className="deft-num w-5 flex-shrink-0 text-right text-[12px]" style={{ color: 'var(--outline)' }}>{index + 1}.</span>
              <span className="flex-shrink-0"><StepStatusIcon status={step.status} /></span>
              <span className={`min-w-0 flex-1 break-words ${step.status === 'skipped' ? 'line-through' : ''}`}
                style={{ color: step.status === 'skipped' ? 'var(--outline)' : 'var(--on-surface)' }}>
                {step.description}
              </span>
            </div>

            {step.status === 'completed' && step.result && (
              <div className="ml-12 mt-0.5 text-[12px] leading-4" style={{ color: 'var(--status-done-fg)' }}>{summarizeResult(step.result)}</div>
            )}

            {step.status === 'failed' && step.error && (
              <div className="ml-12 mt-0.5 text-[12px] leading-4" style={{ color: 'var(--danger)' }}>{step.error}</div>
            )}

            {step.status === 'waiting_approval' && onApproveStep && (
              <div className="ml-12 mt-1 flex gap-1.5">
                <button type="button" onClick={() => onApproveStep(step.id)} className="deft-btn deft-btn-primary deft-btn-sm">Approve</button>
                <button type="button" onClick={() => onAbort?.()} className="deft-btn deft-btn-ghost deft-btn-sm">Reject</button>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Auto-resume countdown */}
      {resumeCountdown != null && resumeCountdown > 0 && plan.status === 'paused' && (
        <div className="mb-3 flex items-center gap-2 text-[12px]" style={{ color: 'var(--status-review-fg)' }}>
          <span className="deft-num">Resuming in {resumeCountdown}s...</span>
          {onPause && <button type="button" onClick={onPause} className="deft-btn deft-btn-secondary deft-btn-sm">Pause</button>}
        </div>
      )}

      <div className="flex items-center justify-between pt-2 text-[12px] font-medium" style={{ borderTop: '1px solid var(--ghost-border)' }}>
        {plan.status === 'executing' && (
          <>
            <span style={{ color: 'var(--status-progress-fg)' }}>Running...</span>
            {onAbort && <button type="button" onClick={onAbort} className="deft-btn deft-btn-secondary deft-btn-sm">Abort</button>}
          </>
        )}

        {plan.status === 'paused' && !(resumeCountdown != null && resumeCountdown > 0) && (
          <>
            <span style={{ color: 'var(--status-review-fg)' }}>Paused</span>
            {onResume && <button type="button" onClick={onResume} className="deft-btn deft-btn-primary deft-btn-sm">Resume</button>}
          </>
        )}

        {plan.status === 'completed' && (
          <span style={{ color: 'var(--status-done-fg)' }}>Plan complete — {completedCount}/{totalCount} steps succeeded</span>
        )}

        {plan.status === 'failed' && (
          <span style={{ color: 'var(--danger)' }}>Plan failed — {completedCount}/{totalCount} steps succeeded</span>
        )}
      </div>
    </div>
  );
}
