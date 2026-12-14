'use client';

import React from 'react';

type Props = {
  icon: React.ReactNode;
  title: string;
  /** What belongs here, and the one next step. */
  description: string;
  action?: { label: string; onClick: () => void } | { label: string; href: string };
};

export function EmptyState({ icon, title, description, action }: Props) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-4 py-20">
      <div className="flex h-10 w-10 items-center justify-center rounded-[var(--radius-md)] bg-[var(--surface-container-high)] text-[var(--on-surface-variant)]">
        {icon}
      </div>
      <div className="max-w-[320px] text-center">
        <h3 className="deft-section-title text-[var(--on-surface)]">{title}</h3>
        <p className="mt-1 text-[13px] leading-[18px] text-[var(--outline)]">{description}</p>
      </div>
      {action && (
        'href' in action
          ? <a href={action.href} className="deft-btn deft-btn-primary">{action.label}</a>
          : <button type="button" onClick={action.onClick} className="deft-btn deft-btn-primary">{action.label}</button>
      )}
    </div>
  );
}
