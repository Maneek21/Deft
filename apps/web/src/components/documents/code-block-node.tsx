'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { MenuSelect, type MenuSelectOption } from '@/components/controls/menu-select';
import { copyOrShown } from '@/lib/copy-text';

export type CodeLanguageValue =
  | '' | 'plaintext' | 'javascript' | 'typescript' | 'python'
  | 'json' | 'bash' | 'sql' | 'css' | 'xml';

const OTHER_LANGUAGE = '__other' as const;
type SelectLanguageValue = CodeLanguageValue | typeof OTHER_LANGUAGE;

export const CODE_LANGUAGE_OPTIONS: readonly MenuSelectOption<CodeLanguageValue>[] = [
  { value: '', label: 'Auto' },
  { value: 'plaintext', label: 'Plain text' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'typescript', label: 'TypeScript' },
  { value: 'python', label: 'Python' },
  { value: 'json', label: 'JSON' },
  { value: 'bash', label: 'Bash' },
  { value: 'sql', label: 'SQL' },
  { value: 'css', label: 'CSS' },
  { value: 'xml', label: 'XML' },
];

const LANGUAGE_LABELS = new Map<string, string>(CODE_LANGUAGE_OPTIONS.map((option) => [option.value, option.label]));
const LANGUAGE_ALIASES = new Map<string, CodeLanguageValue>([
  ['js', 'javascript'], ['jsx', 'javascript'], ['mjs', 'javascript'], ['cjs', 'javascript'],
  ['ts', 'typescript'], ['tsx', 'typescript'], ['mts', 'typescript'], ['cts', 'typescript'],
  ['py', 'python'], ['sh', 'bash'], ['shell', 'bash'], ['zsh', 'bash'], ['html', 'xml'], ['svg', 'xml'],
]);

const COPY_FEEDBACK_MS = 2000;

export type CodeLanguageDisplay = { value: CodeLanguageValue | null; label: string; token: string; isOther: boolean };

/** Maps a stored language attribute to its safe single token, canonical menu value, and display label. */
export function resolveCodeLanguageDisplay(rawLanguage: unknown): CodeLanguageDisplay {
  if (rawLanguage == null) return { value: '', label: 'Auto', token: '', isOther: false };
  if (typeof rawLanguage !== 'string') return { value: null, label: 'Other', token: '', isOther: true };
  const token = rawLanguage.trim().split(/\s+/)[0] ?? '';
  if (!token) return { value: '', label: 'Auto', token: '', isOther: false };
  const normalized = token.toLowerCase();
  const canonical = (LANGUAGE_LABELS.has(normalized) ? (normalized as CodeLanguageValue) : LANGUAGE_ALIASES.get(normalized)) ?? null;
  if (canonical) return { value: canonical, label: LANGUAGE_LABELS.get(canonical)!, token, isOther: false };
  return { value: null, label: 'Other', token, isOther: true };
}

function CodeLanguageSelect({ expectedBlockId, display, onSelect }: {
  expectedBlockId: string | undefined;
  display: CodeLanguageDisplay;
  onSelect: (next: SelectLanguageValue, expectedId: string | undefined) => void;
}) {
  const [frozenId] = useState(expectedBlockId);
  const onChange = useCallback((next: SelectLanguageValue) => { onSelect(next, frozenId); }, [frozenId, onSelect]);
  return (
    <MenuSelect<SelectLanguageValue>
      ariaLabel="Code language"
      size="sm"
      variant="flat"
      value={display.value ?? OTHER_LANGUAGE}
      options={CODE_LANGUAGE_OPTIONS}
      onChange={onChange}
      renderValue={(option) => <span className="truncate font-medium text-[var(--on-surface-variant)]">{option?.label ?? display.label}</span>}
    />
  );
}

/** Docs code block node view: non-editable top controls (language + copy) over a ProseMirror-owned code region. */
export function DocumentCodeBlockView({ node, editor, extension, getPos, updateAttributes }: NodeViewProps) {
  const [editable, setEditable] = useState(() => editor.isEditable);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; clearTimer(); };
  }, [clearTimer]);

  useEffect(() => {
    const sync = () => setEditable(editor.isEditable);
    editor.on('transaction', sync);
    editor.on('update', sync);
    return () => { editor.off('transaction', sync); editor.off('update', sync); };
  }, [editor]);

  const display = resolveCodeLanguageDisplay(node.attrs.language);
  const rawPrefix = (extension.options as { languageClassPrefix?: string | null } | undefined)?.languageClassPrefix;
  const prefix = rawPrefix === undefined ? 'language-' : (rawPrefix ?? '');
  const languageClass = display.token && prefix ? `${prefix}${display.token}` : '';
  const blockId = typeof node.attrs.id === 'string' && node.attrs.id ? node.attrs.id : undefined;

  const onLanguageChange = useCallback((next: SelectLanguageValue, expectedId: string | undefined) => {
    if (next === OTHER_LANGUAGE || editor.isDestroyed || !editor.isEditable || typeof getPos !== 'function') return;
    const pos = getPos();
    if (typeof pos !== 'number') return;
    const current = editor.state.doc.nodeAt(pos);
    if (!current || current.type !== node.type) return;
    const sameBlock = expectedId ? current.attrs.id === expectedId : current.eq(node);
    if (!sameBlock) return;
    updateAttributes({ language: next || null });
  }, [editor, getPos, node, updateAttributes]);

  const onCopy = useCallback(async () => {
    clearTimer();
    setCopyState((prev) => (prev === 'failed' ? 'idle' : prev));
    const seq = ++copySeqRef.current;
    const pos = typeof getPos === 'function' ? getPos() : undefined;
    const current = typeof pos === 'number' && !editor.isDestroyed ? editor.state.doc.nodeAt(pos) : null;
    const result = await copyOrShown((current && current.type === node.type ? current : node).textContent);
    if (!mountedRef.current || copySeqRef.current !== seq) return;
    if (result === 'copied') {
      setCopyState('copied');
      timerRef.current = setTimeout(() => { timerRef.current = null; if (mountedRef.current) setCopyState('idle'); }, COPY_FEEDBACK_MS);
    } else if (result === 'failed') {
      setCopyState('failed');
    } else {
      setCopyState('idle');
    }
  }, [clearTimer, editor, getPos, node]);

  const statusText = copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Couldn’t copy code' : '';

  return (
    <NodeViewWrapper
      data-id={blockId}
      data-code-block=""
      className="min-w-0 max-w-full not-print:my-3.5 not-print:rounded-md not-print:bg-[var(--surface-container-high)] [.deft-agent-edit_&]:my-0 [.deft-agent-edit_&]:bg-transparent [.deft-sg-old_&]:bg-transparent [.deft-sg-removed_&]:bg-transparent [.deft-sg-old_&_[class*=hljs-]]:text-inherit [.deft-sg-removed_&_[class*=hljs-]]:text-inherit [.deft-sg-conflict_&]:shadow-[inset_0_0_0_1px_var(--conflict-fg)]"
    >
      <div
        data-code-block-controls=""
        data-print-hide=""
        contentEditable={false}
        className="flex min-h-[36px] min-w-0 select-none items-center justify-between gap-2 border-b border-[var(--outline-variant)] px-3 text-[12.5px] leading-4 text-[var(--on-surface-variant)] [font-family:var(--font-sans)] max-[720px]:min-h-[44px] pointer-coarse:min-h-[44px] print:hidden [.deft-sg-old_&]:no-underline [.deft-sg-removed_&]:no-underline"
      >
        <div className="flex min-w-0 items-center">
          {editable ? (
            <CodeLanguageSelect key={blockId ?? 'unkeyed'} expectedBlockId={blockId} display={display} onSelect={onLanguageChange} />
          ) : (
            <span data-code-language-badge="" className="min-w-0 truncate px-1 text-[12.5px] font-medium text-[var(--on-surface-variant)]">
              {display.label}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={copyState === 'copied' ? 'Copied' : 'Copy code'}
            onClick={() => { void onCopy(); }}
            className="deft-control deft-control-sm inline-flex items-center gap-1.5 rounded-[var(--radius-md)] px-2 text-[12.5px] font-medium text-[var(--on-surface-variant)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--on-surface)] active:bg-[var(--surface-container-highest)]"
          >
            {copyState === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            <span>{copyState === 'copied' ? 'Copied' : 'Copy'}</span>
          </button>
          <span role="status" aria-live="polite" className="sr-only">{statusText}</span>
        </div>
      </div>
      <pre className="not-print:my-0! not-print:overflow-x-auto not-print:rounded-t-none! not-print:rounded-b-md! not-print:bg-transparent! not-print:px-4 not-print:py-3 not-print:leading-[20px] [font-family:var(--font-mono)]">
        <NodeViewContent<'code'> as="code" className={languageClass || undefined} style={{ display: 'block', whiteSpace: 'pre' }} />
      </pre>
    </NodeViewWrapper>
  );
}
