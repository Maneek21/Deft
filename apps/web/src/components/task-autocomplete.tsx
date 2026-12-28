'use client';

import { useState, useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { priorityVisual } from '@/lib/task-visuals';
import { RecordKey } from './record-key';
import { StatusMark } from './status-mark';

type TaskResult = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  project_prefix: string;
};

type Props = {
  query: string;
  onSelect: (task: TaskResult) => void;
  onClose: () => void;
  anchorRef?: React.RefObject<HTMLElement | null>;
  /** Reports how many tasks are listed, so the composer knows whether Enter belongs to the popup. */
  onResultCountChange?: (count: number) => void;
};

export function TaskAutocomplete({ query, onSelect, onClose, anchorRef, onResultCountChange }: Props) {
  const [results, setResults] = useState<TaskResult[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!query) { setResults([]); return; }
    let overtaken = false;
    const timer = setTimeout(async () => {
      const res = await api.get(`/api/tasks/search?q=${encodeURIComponent(query)}`);
      if (res.ok) {
        const data = await res.json();
        if (overtaken) return;
        setResults(data.slice(0, 8));
        setSelectedIndex(0);
      }
    }, 150); // debounce
    return () => { overtaken = true; clearTimeout(timer); };
  }, [query]);

  useEffect(() => {
    onResultCountChange?.(results.length);
  }, [results.length, onResultCountChange]);
  useEffect(() => () => onResultCountChange?.(0), [onResultCountChange]);

  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      // A key that confirms an IME composition is not a pick.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); setSelectedIndex(i => Math.min(i + 1, results.length - 1)); }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSelectedIndex(i => Math.max(i - 1, 0)); }
      // Enter or Tab picks, like the @ popup; Shift+Enter is a newline.
      if (((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') && results.length > 0) {
        e.preventDefault();
        onSelect(results[selectedIndex]!);
      }
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [results, selectedIndex, onSelect, onClose]);

  if (results.length === 0) return null;

  // Position above the anchor
  let style: React.CSSProperties = { position: 'fixed', zIndex: 110 };
  if (anchorRef?.current) {
    const rect = anchorRef.current.getBoundingClientRect();
    style.bottom = window.innerHeight - rect.top + 4;
    style.left = rect.left;
  }

  return (
    <div ref={ref} style={style} className="deft-menu-surface max-h-[300px] w-[360px] max-w-[calc(100vw-1rem)] overflow-y-auto p-1">
      {results.map((task, i) => (
        <button key={task.id} onClick={() => onSelect(task)}
          type="button"
          className={`deft-menu-item flex w-full items-center gap-2 px-2 py-1 text-left !text-[var(--on-surface)]${i === selectedIndex ? ' deft-option-chosen' : ''}`}>
          <RecordKey value={`${task.project_prefix}-${task.number}`} />
          <span className="min-w-0 flex-1 truncate text-[13px]">
            {task.title}
          </span>
          <StatusMark status={task.status} label className="text-[12px]" />
          <span className="flex-shrink-0 text-[12px] font-semibold" style={{ color: priorityVisual(task.priority).fg }}>{priorityVisual(task.priority).label}</span>
        </button>
      ))}
    </div>
  );
}
