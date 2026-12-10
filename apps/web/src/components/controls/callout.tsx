'use client';

import type { JSX, ReactNode } from 'react';
import { Info, AlertTriangle, AlertCircle, X } from 'lucide-react';

/**
 * A tinted notice. It is a polite `status` whatever its tone, so a static
 * warning isn't announced on every visit (final review M2); pass `urgent` for
 * what must interrupt: a refusal or an error right after the person acted.
 */
export function Callout({ tone, children, icon, action, onClose, closeLabel, urgent = false }: {
  tone: 'info' | 'warn' | 'error'; children: ReactNode; icon?: ReactNode;
  action?: ReactNode; onClose?: () => void; closeLabel?: string; urgent?: boolean;
}): JSX.Element {
  const Icon = tone === 'info' ? Info : tone === 'warn' ? AlertTriangle : AlertCircle;
  const color = `var(--callout-${tone})`;
  return <div role={urgent ? 'alert' : 'status'} className="flex items-start gap-2 rounded-[10px] border p-3 text-[13px]"
    style={{ color: 'var(--on-surface)', borderColor: `color-mix(in srgb, ${color} 35%, transparent)`, background: `color-mix(in srgb, ${color} 10%, transparent)` }}>
    <span aria-hidden="true" className="mt-0.5 shrink-0" style={{ color }}>{icon ?? <Icon size={16}/>}</span>
    <div className="min-w-0 flex-1">{children}</div>
    {action}
    {onClose && <button type="button" aria-label={closeLabel ?? 'Dismiss'} onClick={onClose} className="deft-control deft-control-sm inline-flex shrink-0 items-center justify-center rounded-lg"><X size={16} aria-hidden="true"/></button>}
  </div>;
}
