import type { ReactNode } from 'react';

/** The quotes a forwarded answer stands in, and under them the line that says where it comes from. */
export function ForwardedAnswer({ quotes, label, children }: { quotes: number; label: ReactNode; children: ReactNode }) {
  let quoted = children;
  for (let i = 0; i < quotes; i += 1) quoted = <blockquote>{quoted}</blockquote>;
  return <div className="message-content">{quoted}{label}</div>;
}
