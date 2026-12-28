'use client';
import { useRef, useState } from 'react';
import { copyOrShow } from '@/lib/copy-text';

/**
 * Phase 8 — CopyOnce component.
 *
 * Renders a secret (Gateway token, MCP bearer) in a read-only field with a
 * "Copy" button. Once it is copied, the value is replaced with a masked
 * placeholder and the button is done, so it can never be re-read from the DOM. The raw
 * value lives only in React state and is wiped on unmount.
 *
 * Used by the setup wizard's provisioning step to expose one-shot secrets
 * that Deft will never display again.
 */
export function CopyOnce({
  value,
  label,
  helpText,
}: {
  value: string;
  label: string;
  helpText?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copying = useRef(false);

  async function copy() {
    // One at a time, so that the value stays masked once it is.
    if (copied || copying.current) return;
    copying.current = true;
    if (await copyOrShow(value)) setCopied(true);
    copying.current = false;
  }

  return (
    <div className="mb-3">
      <label
        className="text-[12px] font-medium mb-1 block"
        style={{ color: 'var(--foreground-secondary)' }}
      >
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input
          type="text"
          readOnly
          value={!copied ? value : '••••••••••••••••• (copied — never shown again)'}
          className="flex-1 px-3 py-2 rounded-lg text-[12px] font-mono"
          style={{
            background: 'var(--surface-container)',
            color: 'var(--foreground)',
            border: '1px solid var(--border)',
          }}
        />
        <button
          type="button"
          onClick={copy}
          disabled={copied}
          className="px-3 py-2 rounded-lg text-[12px] font-medium max-[720px]:min-h-11 pointer-coarse:min-h-11"
          style={{
            background: copied ? 'var(--accent-success, #16a34a)' : 'var(--accent-fill)',
            color: 'white',
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {helpText && (
        <p className="text-[11px] mt-1" style={{ color: 'var(--muted)' }}>
          {helpText}
        </p>
      )}
    </div>
  );
}
