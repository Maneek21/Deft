'use client';
import { NativeMentionContent } from '@/components/native-mention-content';
import { NativeMentionPublish } from '@/components/native-mention-publish';
import { NativeMentionBacklinks } from '@/components/native-mention-backlinks';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { appIntegrationTaskSourceHref } from '@/lib/app-integration-task-source';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { taskReferenceRow, type TaskReference } from '@/lib/task-references';
import { useAuth } from '@/lib/auth-context';
import { sanitizeHtml } from '@/lib/sanitize';
import { htmlToText, stripHtml } from '@/lib/strip-html';
import { api } from '@/lib/api';
import { hasUnsavedDescription, saveSubtaskStatus, taskActivitySummary, taskCommentIdentity, loadScopedTaskComments, taskCommentsNeedRefresh, type TaskCommentIdentity } from '@/lib/task-detail-updates';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { getSocket } from '@/lib/socket';
import { useEditor, EditorContent } from '@tiptap/react';
import { createBaseExtensions } from '@/lib/editor/shared-config';
import { registerBuiltInCommands } from '@/lib/editor/built-in-commands';
import { registerAICommands } from '@/lib/editor/ai-commands';
import { AILoadingListener } from '@/components/editor/ai-loading-listener';
import { PersonAvatar } from './person-avatar';
import { Callout } from '@/lib/editor/blocks/callout';
import { Toggle, ToggleSummary, ToggleContent } from '@/lib/editor/blocks/toggle';
import { CodeBlock } from '@/lib/editor/blocks/code-block';
import { TagPicker } from './tag-picker';
import { LabelPicker } from './label-picker';
import { TaskReactionBar } from './task-card-unified';
import { TaskModuleRecordLinks } from './task-module-record-links';
import { ProtectedDownload } from './protected-file';
import {
  X,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ArrowLeft,
  Calendar,
  Tag,
  User,
  ExternalLink,
  Loader2,
  MoreHorizontal,
  Plus,
  Check,
  Lock,
  Link2,
  Search,
  ListChecks,
  Hash,
  Paperclip,
  Upload,
  Trash2,
  Repeat,
  FileText,
} from 'lucide-react';
import { statusLabel } from '@/lib/task-status-labels';
import { createCoalescedRefresh, createSnapshotGuard, progressAfterRead, progressFromEvent, TERMINAL_AGENT_PROGRESS_STATUSES, type TaskAgentProgressEvent } from '@/lib/task-agent-progress';
import { useProjectResolvedConfig, priorityLabel, priorityFullLabel, type CanonicalPriority } from '@/hooks/use-project-resolved-config';

// Register built-in slash menu commands (idempotent).
registerBuiltInCommands();
registerAICommands();

type SourceMessage = {
  id: string;
  content: string | null;
  space_id: string;
  space_name: string | null;
  user_id: string;
  author_name: string | null;
  author_avatar: string | null;
  created_at: string;
};

type Task = {
  id: string;
  number: number;
  title: string;
  description: string | null;
  status: 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled';
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  // Primary assignee — singular (see Phase 0.3: schema.ts tasks.assignee_id)
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_avatar: string | null;
  // Additional assignees — loaded from GET /api/tasks/:id/assignees
  additional_assignees?: { user_id: string; user_name: string | null; user_avatar: string | null }[];
  created_by: string;
  creator_name: string | null;
  due_date: string | null;
  start_date: string | null;
  estimation: string | null;
  sort_order: number;
  source_message_id: string | null;
  source_message?: SourceMessage | null;
  is_deleted: boolean;
  project_id: string;
  project_prefix: string;
  project_name: string;
  project_color: string | null;
  labels: { id: string; name: string; color: string }[];
  parent_task_id: string | null;
  // Task 4.12 — recurrence cadence; null means "does not repeat".
  recurrence: 'daily' | 'weekly' | 'biweekly' | 'monthly' | null;
  // Task 4.11 — skill-defined custom field payload (deal_value, contact, etc).
  metadata?: Record<string, any> | null;
  created_at: string;
  updated_at: string;
};

function normalizeTaskDetailPayload(data: any): Task {
  return {
    ...data,
    assignee_id: data.assignee_id ?? data.assignee?.id ?? null,
    assignee_name: data.assignee_name ?? data.assignee?.name ?? null,
    assignee_avatar: data.assignee_avatar ?? data.assignee?.avatar_url ?? null,
    creator_name: data.creator_name ?? data.creator?.name ?? null,
    project_color: data.project_color ?? null,
    labels: data.labels ?? [],
    recurrence: data.recurrence ?? null,
    source_message: data.source_message ?? null,
  } as Task;
}

type Subtask = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_avatar: string | null;
  sort_order: number;
  parent_task_id: string | null;
};

type ParentTask = {
  id: string;
  number: number;
  title: string;
  project_prefix: string;
};

type DependencyTask = {
  relationship_id: string;
  task_id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  assignee_name: string | null;
  project_prefix: string;
};

type Dependencies = {
  blocks: DependencyTask[];
  blocked_by: DependencyTask[];
  relates_to: DependencyTask[];
};

type SearchResult = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  project_prefix: string;
};

type Comment = {
  id: string;
  content: string;
  user_id: string;
  user_name: string;
  user_avatar: string | null;
  created_at: string;
};

type ActivityItem = {
  id: string;
  action?: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  user_name: string | null;
  acting_agent_employee_id?: string | null;
  agent_employee_name?: string | null;
  created_at: string;
};

type AgentOutcome = {
  agent_employee_id: string;
  business_outcome: 'completed' | 'needs_human' | 'blocked' | 'failed' | 'cancelled' | 'work_completed_handoff_uncertain';
  summary: string | null;
  outcome_at: string | null;
  runtime_state: string;
  runtime_error: string | null;
  has_durable_effects: boolean;
  effects: null | {
    task_state: null | { status: string; employee_activity_count: number };
    task_comments: { count: number };
    task_activity: { count: number };
    messages: { count: number };
    agent_actions: { count: number };
    module_mutations: {
      count: number;
      artifacts: Array<{
        receipt_id: string;
        record_id: string;
        module_slug: string;
        collection_key: string;
        operation: 'create' | 'update' | 'archive';
      }>;
    };
    action_receipts: { count: number };
  };
};

type AgentEmployee = {
  id: string;
  user_id: string;
  name: string;
  avatar_url?: string | null;
  role?: string;
  runtime_kind?: string | null;
  wake_mode?: string | null;
  certification_status?: string | null;
  is_active: boolean;
  unhealthy?: boolean;
  unhealthy_reason?: string | null;
  heartbeat_interval_min?: number | null;
  last_heartbeat_at?: string | null;
  last_mcp_call_at?: string | null;
  pending_action_count?: number;
};

type Props = {
  taskId: string;
  projectPrefix: string;
  onClose: () => void;
  onUpdated: (task: Task) => void;
  onDuplicate?: (taskId: string) => void;
  onDelete?: (taskId: string) => void;
  onTaskNavigate?: (taskId: string) => void;
};

const STATUS_OPTIONS = [
  { value: 'backlog', label: statusLabel('backlog') },
  { value: 'todo', label: statusLabel('todo') },
  { value: 'in_progress', label: statusLabel('in_progress') },
  { value: 'in_review', label: statusLabel('in_review') },
  { value: 'done', label: statusLabel('done') },
  { value: 'cancelled', label: statusLabel('cancelled') },
];

const PRIORITY_OPTIONS = [
  { value: 'p0', label: 'P0 — Urgent', color: '#DC2626' },
  { value: 'p1', label: 'P1 — High', color: '#F59E0B' },
  { value: 'p2', label: 'P2 — Medium', color: '#3B82F6' },
  { value: 'p3', label: 'P3 — Low', color: '#6B7280' },
];

const STATUS_COLORS: Record<string, string> = {
  backlog: 'var(--muted)',
  todo: 'var(--foreground-secondary)',
  in_progress: 'var(--accent)',
  in_review: '#8B5CF6',
  done: 'var(--success)',
  cancelled: 'var(--danger)',
};

function formatAgentRuntimeKind(kind?: string | null): string {
  if (!kind) return 'custom MCP';
  return kind.replace(/_/g, ' ');
}

function formatRuntimeContact(value?: string | null): string {
  if (!value) return 'No MCP contact yet';
  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60000));
  if (elapsedMinutes < 1) return 'Just now';
  if (elapsedMinutes < 60) return `${elapsedMinutes}m ago`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}h ago`;
  return `${Math.floor(elapsedHours / 24)}d ago`;
}

function formatStatusLabel(status: string): string {
  return statusLabel(status);
}

function formatPriorityLabel(priority: string): string {
  const map: Record<string, string> = {
    p0: 'P0 (Critical)', p1: 'P1 (High)', p2: 'P2 (Medium)', p3: 'P3 (Low)',
  };
  return map[priority] || priority;
}

function formatFieldName(field: string): string {
  const map: Record<string, string> = {
    status: 'Status', priority: 'Priority', assignee_id: 'Assignee',
    title: 'Title', description: 'Description', due_date: 'Due Date',
  };
  return map[field] || field;
}

function formatActivityValue(field: string, value: string | null, members?: { id: string; name: string }[]): string {
  if (!value) return 'none';
  if (field === 'status') return formatStatusLabel(value);
  if (field === 'priority') return formatPriorityLabel(value);
  if (field === 'assignee_id' && members) {
    const member = members.find(m => m.id === value);
    return member ? member.name : value;
  }
  return value;
}

/**
 * Task 4.11 — Renders a label/input pair for one skill-defined custom field.
 * Sits inside the task-detail 2-column grid so its children live in the same
 * row as the other metadata fields. Auto-saves on blur (text / textarea /
 * url / number) or on change (select / date / user) via the `onChange` prop,
 * which the caller debounces + merges into `tasks.metadata` JSONB.
 */
function CustomFieldRow({
  field,
  value,
  onChange,
  members,
}: {
  field: { id: string; label: string; type: string; options?: string[] };
  value: any;
  onChange: (v: any) => void | Promise<void>;
  members: { id: string; name: string; avatar_url: string | null }[];
}) {
  const labelCell = (
    <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
      {field.label}
    </span>
  );

  const inputStyle: React.CSSProperties = {
    background: 'transparent',
    border: '1px solid var(--border)',
    color: 'var(--foreground)',
    fontFamily: 'var(--font-body)',
    borderRadius: '6px',
    padding: '4px 8px',
    fontSize: '13px',
    outline: 'none',
    width: '100%',
  };

  let inputCell: React.ReactNode;

  switch (field.type) {
    case 'textarea':
      inputCell = (
        <textarea
          defaultValue={value ?? ''}
          onBlur={(e) => onChange(e.target.value || null)}
          rows={3}
          style={{ ...inputStyle, resize: 'vertical' }}
          placeholder="—"
        />
      );
      break;
    case 'select':
      inputCell = (
        <select
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value || null)}
          style={inputStyle}
        >
          <option value="">—</option>
          {(field.options ?? []).map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      );
      break;
    case 'date':
      inputCell = (
        <input
          type="date"
          value={value ? String(value).slice(0, 10) : ''}
          onChange={(e) => onChange(e.target.value || null)}
          style={inputStyle}
        />
      );
      break;
    case 'number':
    case 'currency':
      inputCell = (
        <input
          type="number"
          defaultValue={value ?? ''}
          onBlur={(e) => {
            const raw = e.target.value;
            if (raw === '') {
              onChange(null);
            } else {
              const n = Number(raw);
              if (!Number.isNaN(n)) onChange(n);
            }
          }}
          style={inputStyle}
          placeholder={field.type === 'currency' ? '0' : '—'}
        />
      );
      break;
    case 'url':
      inputCell = (
        <input
          type="url"
          defaultValue={value ?? ''}
          onBlur={(e) => onChange(e.target.value || null)}
          style={inputStyle}
          placeholder="https://…"
        />
      );
      break;
    case 'user':
      inputCell = (
        <select
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value || null)}
          style={inputStyle}
        >
          <option value="">Unassigned</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      );
      break;
    case 'text':
    default:
      inputCell = (
        <input
          type="text"
          defaultValue={value ?? ''}
          onBlur={(e) => onChange(e.target.value || null)}
          style={inputStyle}
          placeholder="—"
        />
      );
  }

  return (
    <>
      {labelCell}
      {inputCell}
    </>
  );
}

/**
 * Task 6.2 — Activity diff view.
 *
 * For short/simple fields (status, priority, assignee, title, due_date,
 * etc.) we render `old` → `new` inline with a subtle strikethrough on the
 * old value so the transition reads at a glance.
 *
 * For `description` changes the values can be multi-paragraph HTML, so we
 * strip tags, split by newline, and run a minimal longest-common-subsequence
 * line diff inline (no external dep). The diff starts collapsed and toggles
 * on click.
 */
function htmlToLines(html: string | null): string[] {
  if (!html) return [];
  const decoded = htmlToText(html, {
    blockSeparator: '\n',
    inlineSeparator: '',
  });
  return decoded.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

type DiffOp = { op: 'eq' | 'add' | 'del'; text: string };

function lineDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  // Classic LCS table; O(N*M) is fine — activity diffs are small by nature.
  const n = oldLines.length;
  const m = newLines.length;
  const table: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      table[i][j] =
        oldLines[i - 1] === newLines[j - 1]
          ? table[i - 1][j - 1] + 1
          : Math.max(table[i - 1][j], table[i][j - 1]);
    }
  }
  const out: DiffOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (oldLines[i - 1] === newLines[j - 1]) {
      out.push({ op: 'eq', text: oldLines[i - 1] });
      i--;
      j--;
    } else if (table[i - 1][j] >= table[i][j - 1]) {
      out.push({ op: 'del', text: oldLines[i - 1] });
      i--;
    } else {
      out.push({ op: 'add', text: newLines[j - 1] });
      j--;
    }
  }
  while (i > 0) {
    out.push({ op: 'del', text: oldLines[i - 1] });
    i--;
  }
  while (j > 0) {
    out.push({ op: 'add', text: newLines[j - 1] });
    j--;
  }
  return out.reverse();
}

function DescriptionDiff({ oldValue, newValue }: { oldValue: string | null; newValue: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const diff = lineDiff(htmlToLines(oldValue), htmlToLines(newValue));
  const adds = diff.filter((d) => d.op === 'add').length;
  const dels = diff.filter((d) => d.op === 'del').length;
  return (
    <div className="mt-1">
      <button
        onClick={() => setExpanded((v) => !v)}
        className="text-[11px] font-medium px-1.5 py-0.5 rounded inline-flex items-center gap-1"
        style={{
          color: 'var(--muted)',
          background: 'var(--surface-container-high)',
          fontFamily: 'var(--font-heading)',
        }}
      >
        {expanded ? 'Hide diff' : 'Show diff'}
        <span style={{ color: 'var(--success)' }}>+{adds}</span>
        <span style={{ color: 'var(--danger)' }}>-{dels}</span>
      </button>
      {expanded && (
        <pre
          className="mt-1 rounded-md p-2 overflow-x-auto text-[11px] leading-relaxed"
          style={{
            background: 'var(--surface-container-low)',
            border: '1px solid var(--border)',
            fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, monospace)',
            whiteSpace: 'pre-wrap',
          }}
        >
          {diff.map((d, idx) => {
            const marker = d.op === 'add' ? '+' : d.op === 'del' ? '-' : ' ';
            const color = d.op === 'add' ? 'var(--success)' : d.op === 'del' ? 'var(--danger)' : 'var(--foreground-secondary)';
            const bg =
              d.op === 'add' ? 'rgba(34, 197, 94, 0.08)'
              : d.op === 'del' ? 'rgba(220, 38, 38, 0.08)'
              : 'transparent';
            return (
              <div key={idx} style={{ color, background: bg, padding: '0 4px' }}>
                {marker} {d.text}
              </div>
            );
          })}
        </pre>
      )}
    </div>
  );
}

function DescriptionEditor({ value, onChange, onBlur }: { value: string; onChange: (html: string) => void; onBlur: () => void }) {
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      ...createBaseExtensions({
        surface: 'task',
        placeholder: 'Add a description... Type / for commands.',
        disable: ['codeBlock'],
      }),
      Callout,
      Toggle,
      ToggleSummary,
      ToggleContent,
      CodeBlock,
    ],
    content: value || '',
    onUpdate: ({ editor }) => onChange(editor.getHTML()),
    onBlur,
    editorProps: {
      attributes: { class: 'deft-editor' },
    },
  });

  useEffect(() => {
    if (!editor || value === editor.getHTML()) return;
    let active = true;
    // React node views flush on creation; keep that outside React's effect phase.
    queueMicrotask(() => {
      if (active && !editor.isDestroyed && value !== editor.getHTML()) {
        editor.commands.setContent(value || '', { emitUpdate: false });
      }
    });
    return () => { active = false; };
  }, [value, editor]);

  return (
    <div
      className="rounded-md min-h-[100px] text-[13px]"
      style={{
        border: '1px solid var(--border)',
        color: 'var(--foreground)',
        fontFamily: 'var(--font-body)',
        lineHeight: '1.6',
      }}
    >
      <EditorContent editor={editor} />
    </div>
  );
}

export function TaskDetail({ taskId, projectPrefix, onClose, onUpdated, onDuplicate, onDelete, onTaskNavigate }: Props) {
  const { user, sessionCacheScope } = useAuth();
  const router = useRouter();
  const [task, setTask] = useState<Task | null>(null);
  const { config: resolvedConfig } = useProjectResolvedConfig(task?.project_id ?? null);
  const [loading, setLoading] = useState(true);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleValue, setTitleValue] = useState('');
  const [descValue, setDescValue] = useState('');
  // Task 6.1 — tabbed navigation. Description is the default surface; the
  // other tabs host sections that used to stack in the flat layout. Top of
  // modal (title + status + priority + assignee + due date) stays visible
  // above the tab strip.
  type TabKey = 'description' | 'subtasks' | 'dependencies' | 'comments' | 'activity' | 'attachments' | 'references';
  const VALID_TABS: readonly TabKey[] = [
    'description',
    'subtasks',
    'dependencies',
    'comments',
    'activity',
    'attachments',
    'references',
  ] as const;
  const initialTab = ((): TabKey => {
    if (typeof window === 'undefined') return 'description';
    if (new URLSearchParams(window.location.search).has('comment')) return 'comments';
    const hash = window.location.hash.replace(/^#/, '') as TabKey;
    return (VALID_TABS as readonly string[]).includes(hash) ? hash : 'description';
  })();
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTab, loading]);
  const handleTabChange = useCallback((tab: TabKey) => {
    setActiveTab(tab);
    if (typeof window !== 'undefined') {
      // Update hash without re-triggering nav events.
      const url = new URL(window.location.href);
      url.hash = tab;
      window.history.replaceState(null, '', url.toString());
    }
  }, []);
  // React to external hash changes (deep-link or back/forward nav).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onHashChange = () => {
      const hash = window.location.hash.replace(/^#/, '') as TabKey;
      if ((VALID_TABS as readonly string[]).includes(hash)) {
        setActiveTab(hash);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
    // VALID_TABS is module-constant; intentionally omitted from deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const commentIdentityRef = useRef<TaskCommentIdentity | null>(null);
  const commentIdentity = taskCommentIdentity(commentIdentityRef.current, taskId, sessionCacheScope);
  commentIdentityRef.current = commentIdentity;
  const [commentState, setCommentState] = useState<{ identity: TaskCommentIdentity | null; rows: Comment[]; status: 'loading' | 'loaded' | 'error' }>({ identity: null, rows: [], status: 'loading' });
  const comments = commentState.identity === commentIdentity ? commentState.rows : [];
  const commentStatus = commentState.identity === commentIdentity ? commentState.status : 'loading';
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [newComment, setNewComment] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  const commentEditor = useEditor({
    immediatelyRender: false,
    onUpdate: ({ editor }) => setNewComment(editor.getText()),
    extensions: [
      ...createBaseExtensions({
        surface: 'task-comment',
        placeholder: 'Add a comment... Type / for commands.',
        disable: ['heading', 'codeBlock'],
      }),
      CodeBlock,
    ],
    editorProps: { attributes: { class: 'deft-editor' } },
  });
  const [openDropdown, setOpenDropdown] = useState<string | null>(null);
  const [members, setMembers] = useState<{ id: string; name: string; avatar_url: string | null }[]>([]);
  const [agentEmployees, setAgentEmployees] = useState<AgentEmployee[]>([]);
  const [agentHandoffBusy, setAgentHandoffBusy] = useState(false);
  const [agentHandoffMessage, setAgentHandoffMessage] = useState<string | null>(null);
  const [detailMenuOpen, setDetailMenuOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [metadataExpanded, setMetadataExpanded] = useState(false);
  useEffect(() => {
    setMetadataExpanded(false);
  }, [taskId]);
  const [taskTags, setTaskTags] = useState<{ id: string; name: string; color: string | null }[]>([]);

  // Task 3.10 — live agent progress strip. Populated by `task:agent_progress`
  // socket events scoped to this open task. Only the most recent agent's
  // state is kept; if another agent takes over (rare), the latest event wins.
  const [agentProgress, setAgentProgress] = useState<{
    agent_employee_id: string | null;
    step_index: number;
    step_description: string;
    status: 'queued' | 'pending' | 'delivered' | 'acknowledged' | 'started' | 'approval_pending' | 'needs_human' | 'blocked' | 'completed' | 'failed' | 'cancelled';
    total_steps: number;
    error?: string;
  } | null>(null);
  const [agentOutcome, setAgentOutcome] = useState<AgentOutcome | null>(null);

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  // Subtask state
  const [subtasks, setSubtasks] = useState<Subtask[]>([]);
  const [parentTask, setParentTask] = useState<ParentTask | null>(null);
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const [creatingSubtask, setCreatingSubtask] = useState(false);

  // Dependency state
  const [dependencies, setDependencies] = useState<Dependencies>({ blocks: [], blocked_by: [], relates_to: [] });
  const [addingDependency, setAddingDependency] = useState(false);
  const [depSearchQuery, setDepSearchQuery] = useState('');
  const [depSearchResults, setDepSearchResults] = useState<SearchResult[]>([]);
  const [depType, setDepType] = useState<'blocks' | 'blocked_by' | 'relates_to'>('blocked_by');
  const [searchingDeps, setSearchingDeps] = useState(false);

  // Attachments state
  const [attachments, setAttachments] = useState<{ id: string; filename: string; mime_type: string; size_bytes: number; storage_key: string; created_at: string }[]>([]);
  const attachFileRef = useRef<HTMLInputElement>(null);
  // Task 6.5 — upload state: progress percent (0–100), the last failed file
  // (so we can render a Retry button), and the in-flight XHR (cancel-on-unmount).
  const [uploadState, setUploadState] = useState<{
    status: 'idle' | 'uploading' | 'error';
    filename?: string;
    progress?: number;
    error?: string;
  }>({ status: 'idle' });
  const pendingUploadRef = useRef<File | null>(null);
  const uploadXhrRef = useRef<XMLHttpRequest | null>(null);

  // References state (backlinks)
  const [references, setReferences] = useState<TaskReference[]>([]);
  const [moduleReferenceCount, setModuleReferenceCount] = useState(0);
  const sourceMessage = task?.source_message ?? null;
  const appSourceHref = appIntegrationTaskSourceHref(task?.metadata);
  const sourceMessageHref = sourceMessage
    ? `/chat?space=${sourceMessage.space_id}&message=${sourceMessage.id}`
    : null;
  const sourceMessagePreview = sourceMessage
    ? stripHtml(sourceMessage.content).slice(0, 220)
    : '';
  const visibleReferenceCount = references.length
    + (user?.role !== 'guest' ? moduleReferenceCount : 0)
    + (sourceMessage ? 1 : 0);

  const titleRef = useRef<HTMLInputElement>(null);
  const dueDateInputRef = useRef<HTMLInputElement>(null);
  const startDateInputRef = useRef<HTMLInputElement>(null);
  const subtaskCreateIntentRef = useRef<{ projectId: string; intent: ReturnType<typeof createNativeCreateIntent> } | null>(null);
  const titleDebounce = useRef<ReturnType<typeof setTimeout>>(undefined);
  const descriptionDebounce = useRef<ReturnType<typeof setTimeout>>(undefined);
  const descriptionQueue = useRef<Promise<void>>(Promise.resolve());
  const savedDescriptionContents = useRef(new Map<string, string>());
  const rememberSavedDescription = useCallback((id: string, html: string) => {
    const saved = savedDescriptionContents.current;
    saved.delete(id); saved.set(id, html);
    if (saved.size > 2) saved.delete(saved.keys().next().value!);
  }, []);
  const pendingDescriptionSave = useRef<(() => Promise<void>) | null>(null);
  const descriptionRevision = useRef(0);
  const descriptionDirty = useRef(false);
  const activeTaskId = useRef(taskId);
  const descriptionTaskId = activeTaskId;
  const [saveNotice, setSaveNotice] = useState('');
  const [subtaskSaving, setSubtaskSaving] = useState<string | null>(null);
  useEffect(() => {
    activeTaskId.current = taskId; descriptionDirty.current = false; ++descriptionRevision.current;
    setSaveNotice('');
    return () => {
      clearTimeout(descriptionDebounce.current);
      const save = pendingDescriptionSave.current; pendingDescriptionSave.current = null;
      if (save) void save().catch(() => {});
    };
  }, [taskId]);
  const saveDescription = (html: string) => {
    const targetId = taskId;
    const revision = descriptionRevision.current;
    const operation = descriptionQueue.current.then(async () => {
      if (activeTaskId.current === targetId) setSaveNotice('Saving description…');
      if (savedDescriptionContents.current.get(targetId) === html) {
        if (activeTaskId.current === targetId && descriptionRevision.current === revision) { descriptionDirty.current = false; setSaveNotice('Description saved'); }
        return;
      }
      const response = await api.patch(`/api/tasks/${targetId}`, { description: html });
      if (!response.ok) throw new Error('Description could not be saved. Retry before notifying.');
      const result = await response.json();
      rememberSavedDescription(targetId, result.description ?? html);
      if (activeTaskId.current === targetId) {
        if (descriptionRevision.current === revision) { descriptionDirty.current = false; setSaveNotice('Description saved'); }
        setTask(previous => previous?.id === targetId ? { ...previous, ...result } : previous);
        if (task?.id === targetId) onUpdated({ ...task, ...result });
      }
    });
    descriptionQueue.current = operation.catch(() => {});
    return operation.catch(error => {
      if (activeTaskId.current === targetId && descriptionRevision.current === revision) {
        setSaveNotice('Description not saved. Try again before leaving.');
      }
      throw error;
    });
  };
  const flushDescription = async () => {
    clearTimeout(descriptionDebounce.current);
    if (!descriptionDirty.current) return;
    const save = pendingDescriptionSave.current;
    pendingDescriptionSave.current = null;
    try { await (save ? save() : saveDescription(descValue)); } catch { /* The save notice retains the explicit retry. */ }
  };
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (hasUnsavedDescription(pendingDescriptionSave.current ? '' : undefined, descriptionDirty.current)) {
        event.preventDefault(); event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => { window.removeEventListener('beforeunload', warn); };
  }, []);
  const depSearchDebounce = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Load task
  const loadTask = useCallback(async (background = false) => {
    if (!background) setLoading(true);
    const revision = descriptionRevision.current;
    const res = await api.get(`/api/tasks/${taskId}`);
    if (activeTaskId.current !== taskId) return;
    if (res.ok) {
      const data = await res.json();
      if (activeTaskId.current !== taskId) return;
      const normalized = normalizeTaskDetailPayload(data);
      setTask(normalized);
      setTitleValue(normalized.title);
      if (!descriptionDirty.current && descriptionRevision.current === revision) {
        rememberSavedDescription(taskId, normalized.description || '');
        setDescValue(normalized.description || '');
      }
      setSubtasks(data.subtasks || []);
      setParentTask(data.parent_task || null);
      setAgentProgress(data.agent_outcome ? null : data.agent_progress || null);
      setAgentOutcome(data.agent_outcome || null);
    }
    setLoading(false);
  }, [taskId, rememberSavedDescription]);

  useEffect(() => {
    loadTask();
  }, [loadTask]);

  // Step text comes from the task read, which only readers of the task get;
  // progress events carry state only. A burst of events refreshes it once at a time.
  // A terminal event reloads the whole task; a progress read that started
  // before it must not be applied afterwards.
  const progressSnapshots = useMemo(() => createSnapshotGuard(), [taskId]);
  const refreshAgentProgress = useMemo(() => createCoalescedRefresh(async () => {
    const isCurrent = progressSnapshots.capture();
    const res = await api.get(`/api/tasks/${taskId}`);
    if (activeTaskId.current !== taskId || !res.ok || !isCurrent()) return;
    const data = await res.json();
    if (activeTaskId.current !== taskId || !isCurrent()) return;
    setAgentOutcome(data.agent_outcome || null);
    setAgentProgress((current) => progressAfterRead(current, data));
  }), [taskId, progressSnapshots]);

  // Socket: live updates for the currently-open task
  useEffect(() => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
    if (!token) return;
    const socket = getSocket(token);

    const onUpdated = (payload: { id: string } & Record<string, unknown>) => {
      if (payload.id !== taskId) return;
      // Refetch for canonical shape (includes joined fields like assignee_name, labels, subtasks)
      void loadTask(true);
    };
    const onDeleted = (payload: { id: string }) => {
      if (payload.id !== taskId) return;
      onClose();
    };

    // Task 3.10 — live agent progress. The server emits to `org:${orgId}`,
    // so we filter by task_id here. The event's neutral state shows until the
    // task read returns the step text.
    const onAgentProgress = (payload: TaskAgentProgressEvent) => {
      if (payload.task_id !== taskId) return;
      setAgentProgress(progressFromEvent(payload));
      if (TERMINAL_AGENT_PROGRESS_STATUSES.includes(payload.status)) {
        progressSnapshots.invalidate();
        void loadTask();
      } else {
        void refreshAgentProgress();
      }
    };

    socket.on('task:updated', onUpdated);
    socket.on('task:deleted', onDeleted);
    socket.on('task:agent_progress', onAgentProgress);
    return () => {
      socket.off('task:updated', onUpdated);
      socket.off('task:deleted', onDeleted);
      socket.off('task:agent_progress', onAgentProgress);
    };
  }, [taskId, loadTask, onClose, refreshAgentProgress, progressSnapshots]);

  // Task 3.10 — auto-dismiss the agent progress strip once the agent has
  // finished. Completed steps clear after 5s; failed steps linger 30s so the
  // user has time to read the error before it disappears.
  useEffect(() => {
    if (!agentProgress) return;
    if (agentProgress.status !== 'completed' && agentProgress.status !== 'failed') return;
    const delayMs = agentProgress.status === 'failed' ? 30_000 : 5_000;
    const timer = setTimeout(() => setAgentProgress(null), delayMs);
    return () => clearTimeout(timer);
  }, [agentProgress]);

  // Clear the progress strip when we switch to a different task so state
  // from the previous task doesn't bleed across.
  useEffect(() => {
    setAgentProgress(null);
  }, [taskId]);

  // Load tags for this task
  const loadTaskTags = useCallback(async () => {
    const res = await api.get(`/api/tags/entity/task/${taskId}`);
    if (res.ok) {
      setTaskTags(await res.json());
    }
  }, [taskId]);

  useEffect(() => {
    loadTaskTags();
  }, [loadTaskTags]);

  // Load attachments
  useEffect(() => {
    api.get(`/api/tasks/${taskId}/attachments`).then(async (res) => {
      if (res.ok) setAttachments(await res.json());
    }).catch(() => {});
  }, [taskId]);

  // Load dependencies
  const loadDependencies = useCallback(async () => {
    const res = await api.get(`/api/tasks/${taskId}/dependencies`);
    if (res.ok) setDependencies(await res.json());
  }, [taskId]);

  useEffect(() => {
    loadDependencies();
  }, [loadDependencies]);

  // Load references (backlinks)
  const loadReferences = useCallback(async () => {
    const res = await api.get(`/api/tasks/${taskId}/references`);
    if (res.ok) {
      const data = await res.json();
      setReferences(data.references || []);
    }
  }, [taskId]);

  useEffect(() => {
    loadReferences();
  }, [loadReferences]);

  // Load comments
  const loadComments = useCallback(async () => {
    if (!commentIdentity.sessionScope || commentIdentityRef.current !== commentIdentity) return;
    setCommentState(previous => ({ identity: commentIdentity, rows: previous.identity === commentIdentity ? previous.rows : [], status: 'loading' }));
    const outcome = await loadScopedTaskComments<Comment>(commentIdentity, () => commentIdentityRef.current,
      () => api.get(`/api/tasks/${commentIdentity.taskId}/comments`),
      rows => setCommentState({ identity: commentIdentity, rows, status: 'loaded' }));
    if (outcome === 'error' && commentIdentityRef.current === commentIdentity) {
      setCommentState(previous => ({ identity: commentIdentity, rows: previous.identity === commentIdentity ? previous.rows : [], status: 'error' }));
    }
  }, [commentIdentity]);

  const commentEntryRef = useRef<{ identity: TaskCommentIdentity; tab: TabKey } | null>(null);
  useEffect(() => {
    const previous = commentEntryRef.current;
    commentEntryRef.current = { identity: commentIdentity, tab: activeTab };
    if (taskCommentsNeedRefresh(previous?.identity ?? null, previous?.tab ?? null, commentIdentity, activeTab)) loadComments();
  }, [activeTab, commentIdentity, loadComments]);

  const commentDraftIdentityRef = useRef<TaskCommentIdentity | null>(null);
  useEffect(() => {
    if (commentDraftIdentityRef.current === commentIdentity) return;
    commentDraftIdentityRef.current = commentIdentity;
    setNewComment('');
    setSubmittingComment(false);
    commentEditor?.commands.clearContent();
  }, [commentIdentity, commentEditor]);

  // Load activity
  useEffect(() => {
    if (activeTab !== 'comments') return;
    const id = new URLSearchParams(window.location.search).get('comment');
    if (id && comments.some(comment => comment.id === id)) {
      document.getElementById('task-comment-' + id)?.scrollIntoView({ block: 'center' });
    }
  }, [activeTab, comments]);

  const loadActivity = useCallback(async () => {
    const res = await api.get(`/api/tasks/${taskId}/activity`);
    if (res.ok) setActivity(await res.json());
  }, [taskId]);

  // Subtask handlers
  const handleAddSubtask = async () => {
    if (!newSubtaskTitle.trim() || creatingSubtask || !task) return;
    setCreatingSubtask(true);
    try {
      const body = {
        title: newSubtaskTitle.trim(),
        parent_task_id: taskId,
        priority: task.priority,
        status: 'todo',
      };
      if (subtaskCreateIntentRef.current?.projectId !== task.project_id) {
        subtaskCreateIntentRef.current = { projectId: task.project_id, intent: createNativeCreateIntent(`task:${task.project_id}:subtask:${taskId}`) };
      }
      const intent = subtaskCreateIntentRef.current.intent;
      const intentKey = await intent.keyFor(body);
      const res = await api.post(`/api/projects/${task.project_id}/tasks`, body, { headers: { 'Idempotency-Key': intentKey } });
      if (res.ok) {
        intent.acknowledgeSuccess(intentKey);
        setNewSubtaskTitle('');
        setAddingSubtask(false);
        loadTask(); // Reload to get updated subtasks
      }
    } finally {
      setCreatingSubtask(false);
    }
  };

  const handleToggleSubtaskStatus = async (subtask: Subtask, newStatus = subtask.status === 'done' ? 'in_progress' : 'done') => {
    if (subtaskSaving) return;
    setSubtaskSaving(subtask.id);
    try {
      const status = await saveSubtaskStatus(() => api.patch(`/api/tasks/${subtask.id}`, { status: newStatus }));
      if (descriptionTaskId.current !== taskId) return;
      setSubtasks((prev) => prev.map((s) => s.id === subtask.id ? { ...s, status } : s));
      setSaveNotice('Subtask status saved');
    } catch (error) {
      setSaveNotice(error instanceof Error && error.message.startsWith('Subtask status') ? error.message : 'Subtask status was not saved. Check your connection and try again.');
    } finally {
      setSubtaskSaving(null);
    }
  };

  // Dependency handlers
  const handleDepSearch = (query: string) => {
    setDepSearchQuery(query);
    clearTimeout(depSearchDebounce.current);
    if (query.trim().length < 2) {
      setDepSearchResults([]);
      return;
    }
    depSearchDebounce.current = setTimeout(async () => {
      setSearchingDeps(true);
      const res = await api.get(`/api/tasks/search?q=${encodeURIComponent(query.trim())}`);
      if (res.ok) {
        const results: SearchResult[] = await res.json();
        // Filter out current task and already-linked tasks
        const existingIds = new Set([
          ...dependencies.blocks.map((d) => d.task_id),
          ...dependencies.blocked_by.map((d) => d.task_id),
          ...dependencies.relates_to.map((d) => d.task_id),
          taskId,
        ]);
        setDepSearchResults(results.filter((r) => !existingIds.has(r.id)));
      }
      setSearchingDeps(false);
    }, 300);
  };

  const handleAddDependency = async (targetTaskId: string) => {
    const res = await api.post(`/api/tasks/${taskId}/dependencies`, {
      target_task_id: targetTaskId,
      type: depType,
    });
    if (res.ok) {
      setAddingDependency(false);
      setDepSearchQuery('');
      setDepSearchResults([]);
      loadDependencies();
    }
  };

  const handleRemoveDependency = async (relationshipId: string) => {
    const res = await api.delete(`/api/tasks/${taskId}/dependencies/${relationshipId}`);
    if (res.ok) {
      loadDependencies();
    }
  };

  // Load members
  useEffect(() => {
    async function load() {
      const res = await api.get('/api/members');
      if (res.ok) setMembers(await res.json());
    }
    load();
  }, []);

  // Load agent employees
  useEffect(() => {
    api.get('/api/agent-employees?expand=stats').then(async (res) => {
      if (res.ok) {
        const data = await res.json();
        setAgentEmployees(data.filter((e: AgentEmployee) => e.is_active));
      }
    });
  }, []);

  useEffect(() => {
    if (activeTab === 'activity') loadActivity();
  }, [activeTab, loadActivity]);

  // Title edit with debounce
  const handleTitleChange = (value: string) => {
    setTitleValue(value);
    clearTimeout(titleDebounce.current);
    titleDebounce.current = setTimeout(async () => {
      if (value.trim() && task) {
        const res = await api.patch(`/api/tasks/${taskId}`, { title: value.trim() });
        if (res.ok) {
          const apiResult = await res.json();
          const merged = { ...task, ...apiResult };
          setTask(merged);
          onUpdated(merged);
        }
      }
    }, 500);
  };

  const handleFieldUpdate = async (field: string, value: string | null) => {
    setOpenDropdown(null);
    if (!task) return;
    const res = await api.patch(`/api/tasks/${taskId}`, { [field]: value });
    if (res.ok) {
      const apiResult = await res.json();
      // Merge API result into existing task to preserve joined fields (project_prefix, assignee_name, labels, etc.)
      const merged = { ...task, ...apiResult };
      // If assignee changed, update the name from members list or agent employees
      if (field === 'assignee_id') {
        const member = members.find(m => m.id === value);
        const agent = agentEmployees.find(e => e.user_id === value);
        merged.assignee_name = member?.name || (agent ? `${agent.name} (AI)` : null);
        merged.assignee_avatar = member?.avatar_url || null;
      }
      setTask(merged);
      onUpdated(merged);
    }
  };

  const handleAgentHandoff = async () => {
    if (!task || agentHandoffBusy) return;
    setAgentHandoffBusy(true);
    setAgentHandoffMessage(null);
    try {
      const res = await api.post(`/api/tasks/${taskId}/agent-handoff`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAgentHandoffMessage(data.error || 'Could not queue this task for the agent employee.');
        return;
      }
      setAgentHandoffMessage('Queued for the assigned agent employee.');
      if (data.employee?.id) {
        setAgentEmployees((prev) =>
          prev.map((employee) => employee.id === data.employee.id
            ? { ...employee, ...data.employee }
            : employee
          )
        );
      }
      setAgentProgress({
        agent_employee_id: data.employee?.id ?? null,
        step_index: 0,
        step_description: `Task queued for ${data.employee?.name ?? 'agent employee'}`,
        status: 'queued',
        total_steps: 1,
      });
    } finally {
      setAgentHandoffBusy(false);
    }
  };

  const handleAddComment = async () => {
    const html = commentEditor?.getHTML() ?? '';
    const text = commentEditor?.getText() ?? '';
    if (!text.trim() || submittingComment) return;
    const submittedIdentity = commentIdentity;
    setSubmittingComment(true);
    const res = await api.post(`/api/tasks/${taskId}/comments`, { content: html });
    if (commentIdentityRef.current !== submittedIdentity) return;
    if (res.ok) {
      commentEditor?.commands.clearContent();
      setNewComment('');
      loadComments();
    }
    setSubmittingComment(false);
  };

  /**
   * Task 6.5 — upload with progress. `fetch` doesn't expose upload progress,
   * so we drop down to XHR. On completion we append the parsed metadata to
   * local state; on failure we surface an inline error with a retry button.
   * Large files (>10MB) prompt before firing the request.
   */
  const LARGE_FILE_BYTES = 10 * 1024 * 1024;
  const performUpload = useCallback((file: File) => {
    if (!task) return;
    const accessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
    const apiBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
    const xhr = new XMLHttpRequest();
    uploadXhrRef.current = xhr;
    pendingUploadRef.current = file;
    setUploadState({ status: 'uploading', filename: file.name, progress: 0 });
    xhr.open('POST', `${apiBase}/api/upload?task_id=${task.id}`);
    if (accessToken) xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);
    xhr.upload.addEventListener('progress', (evt) => {
      if (evt.lengthComputable) {
        const pct = Math.round((evt.loaded / evt.total) * 100);
        setUploadState((s) => (s.status === 'uploading' ? { ...s, progress: pct } : s));
      }
    });
    xhr.addEventListener('load', () => {
      uploadXhrRef.current = null;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText);
          setAttachments((prev) => [...prev, {
            id: data.id,
            filename: data.name || file.name,
            mime_type: data.type || file.type,
            size_bytes: data.size || file.size,
            storage_key: data.url || data.id,
            created_at: new Date().toISOString(),
          }]);
          pendingUploadRef.current = null;
          setUploadState({ status: 'idle' });
        } catch (err) {
          setUploadState({ status: 'error', filename: file.name, error: 'Bad server response' });
        }
      } else {
        // The server's reason when it gives one (a full workspace storage, a file too large), else the status.
        let reason = `Upload failed (${xhr.status})`;
        try {
          const body = JSON.parse(xhr.responseText) as { error?: unknown };
          if (typeof body.error === 'string' && body.error.trim()) reason = body.error;
        } catch { /* not JSON: keep the status */ }
        setUploadState({ status: 'error', filename: file.name, error: reason });
      }
    });
    xhr.addEventListener('error', () => {
      uploadXhrRef.current = null;
      setUploadState({ status: 'error', filename: file.name, error: 'Network error' });
    });
    xhr.addEventListener('abort', () => {
      uploadXhrRef.current = null;
    });
    const formData = new FormData();
    formData.append('file', file);
    xhr.send(formData);
  }, [task]);

  const startUpload = useCallback((file: File) => {
    if (file.size > LARGE_FILE_BYTES) {
      const mb = (file.size / (1024 * 1024)).toFixed(1);
      const ok = typeof window !== 'undefined'
        ? window.confirm(`"${file.name}" is ${mb}MB — larger than 10MB. Upload anyway?`)
        : true;
      if (!ok) return;
    }
    performUpload(file);
  }, [performUpload, LARGE_FILE_BYTES]);

  const retryUpload = useCallback(() => {
    const file = pendingUploadRef.current;
    if (file) performUpload(file);
  }, [performUpload]);

  // Abort any in-flight upload on unmount so we don't leak the request.
  useEffect(() => {
    return () => {
      uploadXhrRef.current?.abort();
    };
  }, []);

  if (loading || !task) {
    return (
      <div
        className={isMobile
          ? "fixed inset-0 z-50 flex items-center justify-center"
          : "w-[450px] flex-shrink-0 flex items-center justify-center"
        }
        style={{ borderLeft: isMobile ? 'none' : '1px solid var(--border)', background: 'var(--card-bg)' }}
      >
        <Loader2 size={20} className="animate-spin" style={{ color: 'var(--muted)' }} />
      </div>
    );
  }

  const priorityInfo = PRIORITY_OPTIONS.find((p) => p.value === task.priority);
  const hidePrefixIds = resolvedConfig?.hide_prefix_ids ?? false;
  const priorityDisplay = priorityInfo
    ? { ...priorityInfo, label: priorityFullLabel(task.priority as CanonicalPriority, resolvedConfig?.priority_vocab) }
    : undefined;
  const resolvedStatusOptions =
    resolvedConfig && resolvedConfig.statuses && resolvedConfig.statuses.length > 0
      ? [...resolvedConfig.statuses]
          .sort((a, b) => a.order - b.order)
          .map((s) => ({ value: s.id, label: s.label, color: s.color }))
      : STATUS_OPTIONS.map((s) => ({ value: s.value, label: s.label, color: STATUS_COLORS[s.value] ?? 'var(--muted)' }));
  const currentStatusOption = resolvedStatusOptions.find((s) => s.value === task.status);
  const selectableStatusOptions = resolvedStatusOptions.filter((option) =>
    option.value === task.status || !resolvedConfig?.allowed_transitions
    || (resolvedConfig.allowed_transitions[task.status] ?? []).includes(option.value));
  const assignedAgent = task.assignee_id
    ? agentEmployees.find((employee) => employee.user_id === task.assignee_id)
    : null;

  return (
    <>
      <AILoadingListener />
      {/* Click-away for dropdowns */}
      {openDropdown && (
        <div className="fixed inset-0 z-10" onClick={() => setOpenDropdown(null)} />
      )}

      <div
        className={isMobile
          ? "fixed inset-0 z-50 flex flex-col overflow-hidden"
          : "w-[450px] flex-shrink-0 flex flex-col h-full overflow-hidden"
        }
        style={{
          borderLeft: isMobile ? 'none' : '1px solid var(--border)',
          background: 'var(--card-bg)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-5 h-[52px] flex-shrink-0"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-2">
            {isMobile && (
              <button
                onClick={onClose}
                aria-label="Back to tasks"
                className="p-1 rounded-md mr-1"
                style={{ color: 'var(--muted)' }}
              >
                <ArrowLeft size={18} strokeWidth={1.5} />
              </button>
            )}
            {!hidePrefixIds && (
              <span
                className="text-[12px] font-semibold"
                style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
              >
                {projectPrefix || task.project_prefix}-{task.number}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {task.source_message_id && (
              <button
                onClick={() => {
                  if (sourceMessageHref) router.push(sourceMessageHref);
                }}
                className="p-1.5 rounded-md"
                style={{ color: 'var(--muted)' }}
                title="View capture source"
                disabled={!sourceMessageHref}
              >
                <ExternalLink size={14} />
              </button>
            )}
            <div className="relative">
              <button
                onClick={() => setDetailMenuOpen(!detailMenuOpen)}
                aria-label="Task options"
                aria-expanded={detailMenuOpen}
                className="p-1.5 rounded-md"
                style={{ color: 'var(--muted)', transition: 'color 150ms' }}
                onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--foreground)')}
                onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--muted)')}
              >
                <MoreHorizontal size={16} />
              </button>
              {detailMenuOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setDetailMenuOpen(false)} />
                  <div className="absolute right-0 top-full mt-1 w-36 rounded-lg py-1 z-20"
                    style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-md)' }}>
                    <button className="w-full text-left px-3 py-1.5 text-[12px]"
                      style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      onClick={() => { setDetailMenuOpen(false); onDuplicate?.(taskId); }}>Duplicate</button>
                    <button className="w-full text-left px-3 py-1.5 text-[12px]"
                      style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      onClick={() => {
                        setDetailMenuOpen(false);
                        const url = `${window.location.origin}/tasks?task=${projectPrefix || task.project_prefix}-${task.number}`;
                        navigator.clipboard.writeText(url);
                      }}>Copy link</button>
                    <button className="w-full text-left px-3 py-1.5 text-[12px]"
                      style={{ color: 'var(--danger)', fontFamily: 'var(--font-body)' }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      onClick={() => { setDetailMenuOpen(false); onDelete?.(taskId); }}>Delete</button>
                  </div>
                </>
              )}
            </div>
            <button
              onClick={onClose}
              aria-label="Close task"
              className="p-1.5 rounded-md"
              style={{ color: 'var(--muted)', transition: 'color 150ms' }}
              onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--foreground)')}
              onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--muted)')}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          {/* Title */}
          <div className="px-5 pt-5 pb-3">
            {editingTitle ? (
              <input
                ref={titleRef}
                value={titleValue}
                onChange={(e) => handleTitleChange(e.target.value)}
                onBlur={() => setEditingTitle(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation(); // Prevent panel close
                    setEditingTitle(false);
                    setTitleValue(task?.title || '');
                  }
                  if (e.key === 'Enter') setEditingTitle(false);
                }}
                className="w-full text-[18px] font-semibold bg-transparent outline-none"
                style={{
                  color: 'var(--foreground)',
                  fontFamily: 'var(--font-heading)',
                  letterSpacing: '-0.01em',
                }}
                autoFocus
              />
            ) : (
              <h2
                onClick={() => {
                  setEditingTitle(true);
                  setTimeout(() => titleRef.current?.focus(), 0);
                }}
                className="text-[18px] font-semibold cursor-text"
                style={{
                  color: 'var(--foreground)',
                  fontFamily: 'var(--font-heading)',
                  letterSpacing: '-0.01em',
                }}
              >
                {task.title}
              </h2>
            )}
            {/* Task 6.3 — reaction bar sits under the title so it stays
                visible regardless of which tab is active. */}
            <div className="mt-2">
              <TaskReactionBar taskId={taskId} />
            </div>
          </div>

          {/* Fields grid */}
          <div className="px-5 pb-4 grid grid-cols-[100px_1fr] gap-y-2.5 items-center">
            {/* Status */}
            <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
              Status
            </span>
            <div className="relative">
              <button
                onClick={() => setOpenDropdown(openDropdown === 'status' ? null : 'status')}
                className="flex items-center gap-2 px-2 py-1 rounded-md text-[13px]"
                style={{
                  color: 'var(--foreground)',
                  fontFamily: 'var(--font-body)',
                  transition: 'background 150ms',
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <div className="w-2 h-2 rounded-full" style={{ background: currentStatusOption?.color || 'var(--muted)' }} />
                {currentStatusOption?.label ?? statusLabel(task.status)}
                <ChevronDown size={12} style={{ color: 'var(--muted)' }} />
              </button>
              {openDropdown === 'status' && (
                <div
                  className="absolute top-full left-0 mt-1 w-44 rounded-lg py-1 z-20"
                  style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-lg)' }}
                >
                  {selectableStatusOptions.map((opt) => (
                    <button
                      key={opt.value}
                      onClick={() => handleFieldUpdate('status', opt.value)}
                      className="w-full text-left px-3 py-1.5 flex items-center gap-2 text-[13px]"
                      style={{
                        color: task.status === opt.value ? 'var(--accent)' : 'var(--foreground)',
                        fontFamily: 'var(--font-body)',
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      <div className="w-2 h-2 rounded-full" style={{ background: opt.color || 'var(--muted)' }} />
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Priority */}
            <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
              Priority
            </span>
            <div className="relative">
              <button
                onClick={() => setOpenDropdown(openDropdown === 'priority' ? null : 'priority')}
                className="flex items-center gap-2 px-2 py-1 rounded-md text-[13px]"
                style={{
                  color: 'var(--foreground)',
                  fontFamily: 'var(--font-body)',
                  transition: 'background 150ms',
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <div className="w-2 h-2 rounded-full" style={{ background: priorityInfo?.color }} />
                {priorityDisplay?.label}
                <ChevronDown size={12} style={{ color: 'var(--muted)' }} />
              </button>
              {openDropdown === 'priority' && (
                <div
                  className="absolute top-full left-0 mt-1 w-48 rounded-lg py-1 z-20"
                  style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-lg)' }}
                >
                  {PRIORITY_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      onClick={() => handleFieldUpdate('priority', opt.value)}
                      className="w-full text-left px-3 py-1.5 flex items-center gap-2 text-[13px]"
                      style={{
                        color: task.priority === opt.value ? 'var(--accent)' : 'var(--foreground)',
                        fontFamily: 'var(--font-body)',
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      <div className="w-2 h-2 rounded-full" style={{ background: opt.color }} />
                      {priorityFullLabel(opt.value as CanonicalPriority, resolvedConfig?.priority_vocab)}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Assignee (primary) */}
            <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
              <User size={12} className="inline mr-1" />
              Assignee
            </span>
            <div className="relative">
              <button
                onClick={() => setOpenDropdown(openDropdown === 'assignee' ? null : 'assignee')}
                className="flex items-center gap-2 px-2 py-1 rounded-md text-[13px]"
                style={{
                  color: task.assignee_name ? 'var(--foreground)' : 'var(--muted)',
                  fontFamily: 'var(--font-body)',
                  transition: 'background 150ms',
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                {task.assignee_name ? (
                  <>
                    <PersonAvatar name={task.assignee_name} avatarUrl={task.assignee_avatar} size={20} fontSize={10} />
                    {task.assignee_name}
                  </>
                ) : (
                  'Unassigned'
                )}
                <ChevronDown size={12} style={{ color: 'var(--muted)' }} />
              </button>
              {/* Phase 0.3 — summarize primary + additional assignees */}
              {(task.additional_assignees?.length ?? 0) > 0 && (
                <div
                  className="text-[11px] mt-1 px-2"
                  style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}
                >
                  Primary: {task.assignee_name || 'Unassigned'}
                  {' • '}
                  Additional:{' '}
                  {task.additional_assignees!
                    .map((a) => a.user_name || 'Unknown')
                    .join(', ')}
                </div>
              )}
              {openDropdown === 'assignee' && (
                <div
                  className="absolute top-full left-0 mt-1 w-52 rounded-lg py-1 z-20"
                  style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-lg)' }}
                >
                  <button
                    onClick={() => handleFieldUpdate('assignee_id', null)}
                    className="w-full text-left px-3 py-1.5 text-[13px]"
                    style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  >
                    Unassigned
                  </button>
                  {members
                    .filter((m) => !agentEmployees.some((e) => e.user_id === m.id))
                    .map((m) => (
                    <button
                      key={m.id}
                      onClick={() => handleFieldUpdate('assignee_id', m.id)}
                      className="w-full text-left px-3 py-1.5 flex items-center gap-2 text-[13px]"
                      style={{
                        color: task.assignee_id === m.id ? 'var(--accent)' : 'var(--foreground)',
                        fontFamily: 'var(--font-body)',
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      <PersonAvatar name={m.name} avatarUrl={m.avatar_url} size={20} fontSize={10} />
                      {m.name}
                    </button>
                  ))}
                  {agentEmployees.length > 0 && (
                    <>
                      <div className="my-1" style={{ borderTop: '1px solid var(--border)' }} />
                      <div className="px-3 py-1 text-[11px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                        AI Agents
                      </div>
                      {agentEmployees.map((emp) => (
                        <button
                          key={emp.user_id}
                          onClick={() => handleFieldUpdate('assignee_id', emp.user_id)}
                          className="w-full text-left px-3 py-1.5 flex items-center gap-2 text-[13px]"
                          style={{
                            color: task.assignee_id === emp.user_id ? 'var(--accent)' : 'var(--foreground)',
                            fontFamily: 'var(--font-body)',
                          }}
                          onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                          onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                        >
                          <PersonAvatar name={emp.name} avatarUrl={emp.avatar_url} kind="agent" size={20} fontSize={10} />
                          {emp.name}
                          <span className="text-[10px] px-1 py-0.5 rounded" style={{ background: 'var(--hover-tint)', color: 'var(--muted)' }}>AI</span>
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Due Date */}
            <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
              <Calendar size={12} className="inline mr-1" />
              Due date
            </span>
            <div className="flex items-center gap-1 relative">
              <button
                type="button"
                aria-label={task.due_date ? `Due date: ${new Date(task.due_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : 'Set due date'}
                className="text-[13px] px-2 py-1 cursor-pointer rounded-md"
                style={{
                  color: task.due_date ? 'var(--foreground)' : 'var(--muted)',
                  fontFamily: 'var(--font-body)',
                }}
                onClick={() => {
                  dueDateInputRef.current?.showPicker?.();
                  dueDateInputRef.current?.click();
                }}
              >
                {task.due_date
                  ? new Date(task.due_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
                  : 'Set due date'}
              </button>
              <input
                ref={dueDateInputRef}
                type="date"
                value={task.due_date ? new Date(task.due_date).toISOString().split('T')[0] : ''}
                onChange={(e) => handleFieldUpdate('due_date', e.target.value || null)}
                className="w-0 h-0 opacity-0 absolute"
                tabIndex={-1}
              />
              {task.due_date && (
                <button
                  type="button"
                  aria-label="Clear due date"
                  className="px-1 py-1 rounded-md text-[13px]"
                  style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}
                  onClick={() => handleFieldUpdate('due_date', null)}
                >
                  ×
                </button>
              )}
            </div>

            {/* Secondary fields — hidden on mobile until expanded */}
            {(!isMobile || metadataExpanded) && (
              <>
                {/* Estimation */}
                <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                  Size
                </span>
                <div className="flex gap-1 flex-wrap">
                  {['XS', 'S', 'M', 'L', 'XL'].map(size => (
                    <button key={size} onClick={() => handleFieldUpdate('estimation', size.toLowerCase())}
                      className="px-2 py-0.5 rounded text-[10px] font-medium transition-colors"
                      style={{
                        background: task.estimation === size.toLowerCase() ? 'var(--primary-container)' : 'var(--surface-container-low)',
                        color: task.estimation === size.toLowerCase() ? 'white' : 'var(--muted)',
                        fontFamily: 'var(--font-heading)',
                      }}>
                      {size}
                    </button>
                  ))}
                  {task.estimation && (
                    <button onClick={() => handleFieldUpdate('estimation', null)}
                      className="px-1 py-0.5 rounded text-[10px]"
                      style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}>
                      ×
                    </button>
                  )}
                </div>

                {/* Start Date */}
                <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                  <Calendar size={12} className="inline mr-1" />
                  Start date
                </span>
                <div className="flex items-center gap-1 relative">
                  <span
                    className="text-[13px] px-2 py-1 cursor-pointer rounded-md"
                    style={{
                      color: task.start_date ? 'var(--foreground)' : 'var(--muted)',
                      fontFamily: 'var(--font-body)',
                    }}
                    onClick={() => {
                      startDateInputRef.current?.showPicker?.();
                      startDateInputRef.current?.click();
                    }}
                  >
                    {task.start_date
                      ? new Date(task.start_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
                      : 'Set start date'}
                  </span>
                  <input
                    ref={startDateInputRef}
                    type="date"
                    value={task.start_date ? new Date(task.start_date).toISOString().split('T')[0] : ''}
                    onChange={(e) => handleFieldUpdate('start_date', e.target.value || null)}
                    className="w-0 h-0 opacity-0 absolute"
                    tabIndex={-1}
                  />
                </div>

                {/* Task 4.12 — Recurrence. Persists as tasks.recurrence via
                    PATCH; the completion spawner on the API reads this to
                    generate the next occurrence when status transitions to
                    done/cancelled. */}
                <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                  <Repeat size={12} className="inline mr-1" />
                  Repeats
                </span>
                <select
                  value={task.recurrence ?? ''}
                  onChange={(e) => handleFieldUpdate('recurrence', e.target.value || null)}
                  className="text-[13px] px-2 py-1 rounded-md bg-transparent"
                  style={{
                    color: task.recurrence ? 'var(--foreground)' : 'var(--muted)',
                    fontFamily: 'var(--font-body)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <option value="">None</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="biweekly">Every 2 weeks</option>
                  <option value="monthly">Monthly</option>
                </select>

                {/* Created date */}
                <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                  <Calendar size={12} className="inline mr-1" />
                  Created
                </span>
                <span className="text-[13px]" style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}>
                  {new Date(task.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                </span>

                {/* Labels */}
                <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                  <Tag size={12} className="inline mr-1" />
                  Labels
                </span>
                <LabelPicker
                  taskId={taskId}
                  appliedLabels={task.labels}
                  onLabelsChange={(labels) => {
                    const next = { ...task, labels };
                    setTask(next);
                    onUpdated(next);
                  }}
                />

                {/* Task 4.11 — Custom fields from resolved skill config */}
                {(resolvedConfig?.custom_fields ?? []).map((field) => {
                  const value = task.metadata?.[field.id];
                  const handleChange = async (newVal: any) => {
                    const res = await api.patch(`/api/tasks/${taskId}`, {
                      metadata: { [field.id]: newVal },
                    });
                    if (res.ok) {
                      const apiResult = await res.json();
                      const merged = { ...task, ...apiResult };
                      setTask(merged);
                      onUpdated(merged);
                    }
                  };
                  return (
                    <CustomFieldRow
                      key={field.id}
                      field={field}
                      value={value}
                      onChange={handleChange}
                      members={members}
                    />
                  );
                })}

                {/* Tags */}
                <span className="text-[12px] font-medium" style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                  <Hash size={12} className="inline mr-1" />
                  Tags
                </span>
                <TagPicker
                  entityType="task"
                  entityId={taskId}
                  appliedTags={taskTags}
                  onTagsChange={setTaskTags}
                />
              </>
            )}
          </div>

          {assignedAgent && (
            <div
              className="mx-5 mb-3 rounded-md p-3"
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                fontFamily: 'var(--font-body)',
              }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[12px] font-semibold" style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}>
                    Agent handoff
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-[11px]" style={{ color: 'var(--muted)' }}>
                    <span>{formatAgentRuntimeKind(assignedAgent.runtime_kind)}</span>
                    <span>/</span>
                    <span>{assignedAgent.wake_mode || 'manual'}</span>
                    <span>/</span>
                    <span>{assignedAgent.certification_status || 'uncertified'}</span>
                    <span>/</span>
                    <span>{assignedAgent.pending_action_count ?? 0} pending</span>
                  </div>
                  <div className="mt-1 text-[11px]" style={{ color: assignedAgent.unhealthy ? 'var(--danger)' : 'var(--muted)' }}>
                    {assignedAgent.unhealthy
                      ? `Unhealthy: ${assignedAgent.unhealthy_reason || 'runtime needs attention'}`
                      : `Last MCP contact: ${formatRuntimeContact(assignedAgent.last_mcp_call_at || assignedAgent.last_heartbeat_at)}`}
                  </div>
                  {agentHandoffMessage && (
                    <div className="mt-2 text-[11px]" style={{ color: agentHandoffMessage.startsWith('Queued') ? 'var(--success)' : 'var(--danger)' }}>
                      {agentHandoffMessage}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleAgentHandoff}
                  disabled={agentHandoffBusy || assignedAgent.unhealthy}
                  className="px-2.5 py-1.5 rounded-md text-[11px] font-medium flex items-center gap-1.5 flex-shrink-0 disabled:opacity-60"
                  style={{
                    background: 'var(--primary-container)',
                    color: 'white',
                    fontFamily: 'var(--font-heading)',
                  }}
                >
                  {agentHandoffBusy && <Loader2 size={11} className="animate-spin" />}
                  Check now
                </button>
              </div>
            </div>
          )}

          {/* Mobile expand/collapse toggle */}
          {isMobile && (
            <button
              onClick={() => setMetadataExpanded(!metadataExpanded)}
              className="w-full text-center py-1.5 text-[11px] font-medium"
              style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
            >
              {metadataExpanded
                ? <><ChevronUp size={11} className="inline" /> Less details</>
                : <><ChevronDown size={11} className="inline" /> More details</>
              }
            </button>
          )}

          {/* Task 3.10 — live agent progress strip */}
          {agentProgress && (() => {
            const employee = agentEmployees.find(
              (e) => e.id === agentProgress.agent_employee_id,
            );
            const agentLabel = employee?.name ? `${employee.name} (AI)` : 'Agent';
            const stepNum = agentProgress.step_index + 1;
            const total = agentProgress.total_steps;
            const isFailed = agentProgress.status === 'failed' || agentProgress.status === 'cancelled';
            const isDone = agentProgress.status === 'completed';
            const isQueued = ['queued', 'pending', 'delivered', 'acknowledged'].includes(agentProgress.status);
            const needsHuman = agentProgress.status === 'needs_human' || agentProgress.status === 'blocked' || agentProgress.status === 'approval_pending';
            const bg = isFailed ? '#fef2f2' : isDone ? '#f0fdf4' : needsHuman ? '#fffbeb' : isQueued ? 'var(--surface)' : 'var(--muted-bg, #f3f4f6)';
            const fg = isFailed ? '#991b1b' : isDone ? '#166534' : needsHuman ? '#92400e' : 'var(--foreground)';
            const border = isFailed ? '#fecaca' : isDone ? '#bbf7d0' : needsHuman ? '#fde68a' : 'var(--border)';
            return (
              <div
                className="mx-5 mb-3 px-3 py-2 rounded-md text-[12px] flex items-center gap-2"
                style={{
                  background: bg,
                  color: fg,
                  border: `1px solid ${border}`,
                  fontFamily: 'var(--font-body)',
                }}
              >
                <span aria-hidden className="inline-block">
                  {isFailed ? '!' : isDone ? '✓' : '•'}
                </span>
                <span className="flex-1 truncate">
                  {isFailed ? (
                    <>
                      <strong>{agentLabel}</strong> hit an error:{' '}
                      {agentProgress.error || agentProgress.step_description}
                    </>
                  ) : isDone ? (
                    <>
                      <strong>{agentLabel}</strong> finished: {agentProgress.step_description}
                    </>
                  ) : needsHuman ? (
                    <>
                      <strong>{agentLabel}</strong> needs attention: {agentProgress.step_description}
                    </>
                  ) : isQueued ? (
                    <>
                      <strong>{agentLabel}</strong> has this queued: {agentProgress.step_description}
                    </>
                  ) : (
                    <>
                      <strong>{agentLabel}</strong> is on step {stepNum} of {total}:{' '}
                      {agentProgress.step_description}
                    </>
                  )}
                </span>
              </div>
            );
          })()}

          {agentOutcome && (() => {
            const employee = agentEmployees.find((candidate) => candidate.id === agentOutcome.agent_employee_id);
            const employeeName = employee?.name ?? 'Agent employee';
            const uncertain = agentOutcome.business_outcome === 'work_completed_handoff_uncertain';
            const failed = agentOutcome.business_outcome === 'failed' || agentOutcome.business_outcome === 'cancelled';
            const needsHuman = agentOutcome.business_outcome === 'needs_human' || agentOutcome.business_outcome === 'blocked';
            const title = uncertain
              ? 'Work completed; final handoff uncertain'
              : failed
                ? 'Work did not complete'
                : needsHuman
                  ? 'Work needs human input'
                  : 'Work completed';
            const effects = agentOutcome.effects;
            const evidence = [
              effects?.task_comments.count ? `${effects.task_comments.count} task comment${effects.task_comments.count === 1 ? '' : 's'}` : null,
              effects?.task_activity.count ? `${effects.task_activity.count} task change${effects.task_activity.count === 1 ? '' : 's'}` : null,
              effects?.module_mutations.count ? `${effects.module_mutations.count} app record change${effects.module_mutations.count === 1 ? '' : 's'}` : null,
              effects?.action_receipts.count ? `${effects.action_receipts.count} signed receipt${effects.action_receipts.count === 1 ? '' : 's'}` : null,
            ].filter((value): value is string => Boolean(value));
            return (
              <section
                className="mx-5 mb-3 rounded-lg px-3 py-3"
                style={{
                  background: failed ? '#fef2f2' : needsHuman ? '#fffbeb' : '#f0fdf4',
                  border: `1px solid ${failed ? '#fecaca' : needsHuman ? '#fde68a' : '#bbf7d0'}`,
                }}
                aria-label="Agent work outcome"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[12px] font-semibold" style={{ color: failed ? '#991b1b' : needsHuman ? '#92400e' : '#166534' }}>
                      {title}
                    </p>
                    <p className="mt-0.5 text-[11px]" style={{ color: 'var(--foreground-secondary)' }}>
                      {employeeName}{agentOutcome.summary ? ` · ${agentOutcome.summary}` : ''}
                    </p>
                  </div>
                  {agentOutcome.outcome_at && (
                    <time className="shrink-0 text-[10px]" style={{ color: 'var(--muted)' }}>
                      {new Date(agentOutcome.outcome_at).toLocaleString()}
                    </time>
                  )}
                </div>
                {evidence.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Durable work evidence">
                    {evidence.map((label) => (
                      <span key={label} className="rounded-full px-2 py-0.5 text-[10px]" style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)', border: '1px solid var(--border)' }}>
                        {label}
                      </span>
                    ))}
                  </div>
                )}
                {effects?.module_mutations.artifacts && effects.module_mutations.artifacts.length > 0 && (
                  <div className="mt-2 flex flex-col gap-1">
                    {effects.module_mutations.artifacts.map((artifact) => (
                      <a
                        key={artifact.receipt_id}
                        href={`/modules/${encodeURIComponent(artifact.module_slug)}/${encodeURIComponent(artifact.collection_key)}/${encodeURIComponent(artifact.record_id)}`}
                        className="inline-flex items-center gap-1 text-[11px] font-medium"
                        style={{ color: 'var(--primary)' }}
                      >
                        <ExternalLink size={11} />
                        Open {artifact.module_slug} {artifact.operation} artifact
                      </a>
                    ))}
                  </div>
                )}
                <div className="mt-2 border-t pt-2 text-[10px]" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                  Runtime transport: {agentOutcome.runtime_error ? `degraded · ${agentOutcome.runtime_error}` : agentOutcome.runtime_state.replaceAll('_', ' ')}
                </div>
              </section>
            );
          })()}

          {/* Task 6.1 — tab navigation strip */}
          <div
            className="flex px-3 overflow-x-auto"
            style={{ borderTop: '1px solid var(--border)', borderBottom: '1px solid var(--border)' }}
          >
            {([
              { key: 'description', label: 'Description' },
              { key: 'subtasks', label: task.parent_task_id ? 'Parent' : 'Subtasks', badge: task.parent_task_id ? undefined : subtasks.length || undefined },
              { key: 'dependencies', label: 'Dependencies', badge: dependencies.blocks.length + dependencies.blocked_by.length + dependencies.relates_to.length || undefined },
              { key: 'comments', label: 'Comments', badge: comments.length || undefined },
              { key: 'activity', label: 'Activity' },
              { key: 'attachments', label: 'Attachments', badge: attachments.length || undefined },
              { key: 'references', label: 'References', badge: visibleReferenceCount || undefined },
            ] as { key: TabKey; label: string; badge?: number }[]).map((t) => (
              <button
                key={t.key}
                ref={activeTab === t.key ? activeTabRef : undefined}
                aria-pressed={activeTab === t.key}
                onClick={() => handleTabChange(t.key)}
                className="flex items-center gap-1.5 px-3 py-2.5 text-[12px] font-medium whitespace-nowrap"
                style={{
                  color: activeTab === t.key ? 'var(--accent)' : 'var(--muted)',
                  borderBottom: activeTab === t.key ? '2px solid var(--accent)' : '2px solid transparent',
                  fontFamily: 'var(--font-heading)',
                  transition: 'color 150ms',
                }}
              >
                {t.label}
                {typeof t.badge === 'number' && t.badge > 0 && (
                  <span
                    className="text-[10px] font-medium px-1.5 py-0.5 rounded-full"
                    style={{ background: 'var(--surface-container-high)', color: 'var(--muted)' }}
                  >
                    {t.badge}
                  </span>
                )}
              </button>
            ))}
          </div>

          {/* Description tab */}
          {saveNotice && <p role="status" className="px-5 py-2 text-xs">{saveNotice}</p>}
          {activeTab === 'description' && (
          <div className="px-5 pb-4" style={{ paddingTop: '16px' }}>
            <h3
              className="text-[12px] font-semibold mb-2 uppercase tracking-wide"
              style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
            >
              Description
            </h3>
            {appSourceHref && <p className="mb-3 text-sm"><a href={appSourceHref} className="font-medium hover:underline">Open original source (requires access)</a></p>}
            <DescriptionEditor
              key={taskId}
              value={descValue}
              onBlur={flushDescription}
              onChange={(html) => {
                descriptionDirty.current = true; ++descriptionRevision.current;
                setDescValue(html);
                // Auto-save after editing
                setSaveNotice('Description not yet saved');
                clearTimeout(descriptionDebounce.current);
                const save = () => saveDescription(html);
                pendingDescriptionSave.current = save;
                descriptionDebounce.current = setTimeout(() => {
                  if (pendingDescriptionSave.current === save) pendingDescriptionSave.current = null;
                  void save().catch(() => {});
                }, 800);
              }}
            />
            {['Description not yet saved', 'Description not saved. Try again before leaving.'].includes(saveNotice) && <button onClick={() => void flushDescription()}>Save description</button>}
            <NativeMentionPublish source={{ kind: 'task', id: taskId }} content={descValue}
              prepare={async () => {
                clearTimeout(descriptionDebounce.current);
                pendingDescriptionSave.current = null;
                await saveDescription(descValue);
              }} />
            {/* Fix 4: quick comment entry point always visible on description tab */}
            <div
              className="mt-4 pt-3"
              style={{ borderTop: '1px solid var(--border)' }}
            >
              <button
                onClick={() => handleTabChange('comments')}
                className="w-full text-left px-3 py-2 rounded-lg text-[13px]"
                style={{
                  background: 'var(--surface-container-low)',
                  border: '1px solid var(--border)',
                  color: 'var(--muted)',
                  fontFamily: 'var(--font-body)',
                }}
              >
                Add a comment...{comments.length > 0 ? ` (${comments.length})` : ''}
              </button>
            </div>
          </div>
          )}

          {/* Attachments tab */}
          {activeTab === 'attachments' && (
          <div className="px-5 pb-4" style={{ paddingTop: '16px' }}>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-[12px] font-semibold uppercase tracking-wide flex items-center gap-1.5"
                style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                <Paperclip size={13} />
                Attachments
                {attachments.length > 0 && (
                  <span className="text-[11px] font-normal ml-1" style={{ color: 'var(--muted)' }}>
                    {attachments.length}
                  </span>
                )}
              </h3>
              <button onClick={() => attachFileRef.current?.click()}
                className="text-[11px] font-medium flex items-center gap-1 px-1.5 py-0.5 rounded"
                style={{ color: 'var(--accent)', fontFamily: 'var(--font-heading)' }}>
                <Upload size={11} /> Add file
              </button>
              <input ref={attachFileRef} type="file" className="hidden" onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                startUpload(file);
                e.target.value = '';
              }} />
            </div>
            {/* Task 6.5 — upload progress / error strip */}
            {uploadState.status === 'uploading' && (
              <div className="mb-2 px-2 py-1.5 rounded-md" style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border)' }}>
                <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}>
                  <Loader2 size={11} className="animate-spin" style={{ color: 'var(--accent)' }} />
                  <span className="flex-1 truncate">{uploadState.filename}</span>
                  <span style={{ color: 'var(--muted)' }}>{uploadState.progress ?? 0}%</span>
                </div>
                <div className="h-1 mt-1 rounded-full overflow-hidden" style={{ background: 'var(--border)' }}>
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${uploadState.progress ?? 0}%`,
                      background: 'var(--accent)',
                      transition: 'width 150ms',
                    }}
                  />
                </div>
              </div>
            )}
            {uploadState.status === 'error' && (
              <div
                className="mb-2 px-2 py-1.5 rounded-md flex items-center gap-2 text-[11px]"
                style={{
                  background: 'rgba(220, 38, 38, 0.08)',
                  border: '1px solid rgba(220, 38, 38, 0.3)',
                  color: 'var(--danger)',
                  fontFamily: 'var(--font-body)',
                }}
              >
                <span className="flex-1 truncate">
                  {uploadState.filename ? `"${uploadState.filename}" — ` : ''}
                  {uploadState.error || 'Upload failed'}
                </span>
                <button
                  onClick={retryUpload}
                  className="px-2 py-0.5 rounded font-medium"
                  style={{ background: 'var(--primary-container)', color: 'white', fontFamily: 'var(--font-heading)' }}
                >
                  Retry
                </button>
                <button
                  onClick={() => { pendingUploadRef.current = null; setUploadState({ status: 'idle' }); }}
                  className="p-0.5 rounded"
                  style={{ color: 'var(--muted)' }}
                  title="Dismiss"
                >
                  <X size={11} />
                </button>
              </div>
            )}
            {attachments.length > 0 ? (
              <div className="space-y-1.5">
                {attachments.map((file) => (
                  <div key={file.id} className="flex items-center gap-2 px-2 py-1.5 rounded-md"
                    style={{ background: 'var(--surface-container-highest)' }}>
                    <Paperclip size={12} style={{ color: 'var(--muted)' }} />
                    <ProtectedDownload file={{ id: file.id, name: file.filename }}
                      className="text-[12px] flex-1 truncate hover:underline"
                      style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}>
                      {file.filename}
                    </ProtectedDownload>
                    <span className="text-[10px] flex-shrink-0" style={{ color: 'var(--muted)' }}>
                      {file.size_bytes < 1024 ? `${file.size_bytes} B` : file.size_bytes < 1048576 ? `${(file.size_bytes / 1024).toFixed(1)} KB` : `${(file.size_bytes / 1048576).toFixed(1)} MB`}
                    </span>
                    <button onClick={async () => {
                      await api.delete(`/api/files/${file.id}`);
                      setAttachments(prev => prev.filter(f => f.id !== file.id));
                    }} className="p-0.5 rounded hover:opacity-70" style={{ color: 'var(--muted)' }}>
                      <Trash2 size={11} />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px]" style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}>
                No attachments yet
              </p>
            )}
          </div>
          )}

          {/* Subtasks tab (only for non-subtasks) */}
          {activeTab === 'subtasks' && !task.parent_task_id && (
            <div className="px-5 pb-4" style={{ paddingTop: '16px' }}>
              <div className="flex items-center justify-between mb-2">
                <h3
                  className="text-[12px] font-semibold uppercase tracking-wide flex items-center gap-1.5"
                  style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
                >
                  <ListChecks size={13} />
                  Subtasks
                  {subtasks.length > 0 && (
                    <span className="text-[11px] font-normal ml-1" style={{ color: 'var(--muted)' }}>
                      {subtasks.filter((s) => s.status === 'done').length}/{subtasks.length}
                    </span>
                  )}
                </h3>
                <button
                  onClick={() => setAddingSubtask(true)}
                  className="text-[11px] font-medium flex items-center gap-1 px-1.5 py-0.5 rounded"
                  style={{
                    color: 'var(--accent)',
                    fontFamily: 'var(--font-heading)',
                    transition: 'background 150ms',
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                >
                  <Plus size={12} />
                  Add
                </button>
              </div>

              {/* Subtask progress bar */}
              {subtasks.length > 0 && (
                <div className="mb-2">
                  <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--border)' }}>
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${(subtasks.filter((s) => s.status === 'done').length / subtasks.length) * 100}%`,
                        background: subtasks.every((s) => s.status === 'done') ? 'var(--success)' : 'var(--accent)',
                        transition: 'width 200ms',
                      }}
                    />
                  </div>
                </div>
              )}

              {/* Subtask list */}
              <div className="flex flex-col gap-0.5">
                {subtasks.map((subtask) => (
                  <div
                    key={subtask.id}
                    className="flex items-center gap-2 px-2 py-1.5 rounded-md group/subtask"
                    style={{ transition: 'background 100ms' }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  >
                    {/* Checkbox */}
                    <button
                      onClick={() => handleToggleSubtaskStatus(subtask)}
                      aria-label={subtask.status === 'done' ? `Reopen ${subtask.title}` : `Complete ${subtask.title}`}
                      title="Use the status menu to follow the task workflow"
                      disabled={!!subtaskSaving || !(resolvedConfig?.allowed_transitions?.[subtask.status] ?? []).includes(subtask.status === 'done' ? 'in_progress' : 'done')}
                      className="w-4 h-4 rounded flex items-center justify-center flex-shrink-0"
                      style={{
                        border: subtask.status === 'done' ? 'none' : '1.5px solid var(--border)',
                        background: subtask.status === 'done' ? 'var(--success)' : 'transparent',
                        transition: 'all 150ms',
                      }}
                    >
                      {subtask.status === 'done' && <Check size={10} strokeWidth={3} style={{ color: 'white' }} />}
                    </button>

                    {/* Title - clickable to navigate */}
                    <button
                      onClick={() => onTaskNavigate?.(subtask.id)}
                      className="flex-1 text-left text-[13px] truncate"
                      style={{
                        color: subtask.status === 'done' ? 'var(--muted)' : 'var(--foreground)',
                        fontFamily: 'var(--font-body)',
                        textDecoration: subtask.status === 'done' ? 'line-through' : 'none',
                      }}
                    >
                      {subtask.title}
                    </button>

                    {/* Priority dot */}
                    <div
                      className="w-2 h-2 rounded-full flex-shrink-0"
                      style={{
                        background:
                          subtask.priority === 'p0' ? '#DC2626' :
                          subtask.priority === 'p1' ? '#F59E0B' :
                          subtask.priority === 'p2' ? '#3B82F6' : '#6B7280',
                      }}
                    />

                    {/* Assignee avatar */}
                    <select aria-label={`Status of ${subtask.title}`} value={subtask.status} disabled={!!subtaskSaving}
                      onChange={(event) => void handleToggleSubtaskStatus(subtask, event.target.value)}>
                      {[subtask.status, ...(resolvedConfig?.allowed_transitions?.[subtask.status] ?? [])].map((status) =>
                        <option key={status} value={status}>{statusLabel(status)}</option>)}
                    </select>
                    {subtask.assignee_name && (
                      <PersonAvatar
                        name={subtask.assignee_name}
                        avatarUrl={subtask.assignee_avatar}
                        size={16}
                        fontSize={8}
                        title={subtask.assignee_name}
                      />
                    )}
                  </div>
                ))}
              </div>

              {/* Inline add subtask */}
              {addingSubtask && (
                <div className="flex items-center gap-2 mt-1 px-2">
                  <div className="w-4 h-4 rounded flex-shrink-0" style={{ border: '1.5px solid var(--border)' }} />
                  <input
                    autoFocus
                    value={newSubtaskTitle}
                    onChange={(e) => setNewSubtaskTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleAddSubtask();
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        subtaskCreateIntentRef.current?.intent.cancel();
                        setAddingSubtask(false);
                        setNewSubtaskTitle('');
                      }
                    }}
                    onBlur={() => {
                      if (!newSubtaskTitle.trim()) {
                        subtaskCreateIntentRef.current?.intent.cancel();
                        setAddingSubtask(false);
                        setNewSubtaskTitle('');
                      }
                    }}
                    placeholder="Subtask title..."
                    className="flex-1 text-[13px] bg-transparent outline-none"
                    style={{
                      color: 'var(--foreground)',
                      fontFamily: 'var(--font-body)',
                    }}
                    disabled={creatingSubtask}
                  />
                  {creatingSubtask ? (
                    <Loader2 size={12} className="animate-spin" style={{ color: 'var(--muted)' }} />
                  ) : newSubtaskTitle.trim() ? (
                    <button
                      onClick={(e) => { e.preventDefault(); handleAddSubtask(); }}
                      className="flex-shrink-0 p-1 rounded"
                      style={{ color: 'var(--accent)' }}
                      title="Add subtask"
                    >
                      <Plus size={14} />
                    </button>
                  ) : null}
                </div>
              )}

              {subtasks.length === 0 && !addingSubtask && (
                <p className="text-[12px] px-2" style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}>
                  No subtasks yet
                </p>
              )}
            </div>
          )}

          {/* Parent task breadcrumb (if this is a subtask) — lives on the
              "subtasks" tab, where we relabel the tab to "Parent". */}
          {activeTab === 'subtasks' && parentTask && (
            <div className="px-5 pb-3" style={{ paddingTop: '12px' }}>
              <button
                onClick={() => onTaskNavigate?.(parentTask.id)}
                className="flex items-center gap-1.5 text-[12px] font-medium px-2 py-1 rounded-md"
                style={{
                  color: 'var(--accent)',
                  fontFamily: 'var(--font-heading)',
                  transition: 'background 150ms',
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <ChevronLeft size={14} />
                Back to {parentTask.project_prefix}-{parentTask.number}: {parentTask.title}
              </button>
            </div>
          )}

          {/* Dependencies tab */}
          {activeTab === 'dependencies' && (
          <div className="px-5 pb-4" style={{ paddingTop: '16px' }}>
            <div className="flex items-center justify-between mb-2">
              <h3
                className="text-[12px] font-semibold uppercase tracking-wide flex items-center gap-1.5"
                style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
              >
                <Link2 size={13} />
                Dependencies
              </h3>
              <button
                onClick={() => setAddingDependency(true)}
                className="text-[11px] font-medium flex items-center gap-1 px-1.5 py-0.5 rounded"
                style={{
                  color: 'var(--accent)',
                  fontFamily: 'var(--font-heading)',
                  transition: 'background 150ms',
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <Plus size={12} />
                Add
              </button>
            </div>

            {/* Blocked by list */}
            {dependencies.blocked_by.length > 0 && (
              <div className="mb-2">
                <span
                  className="text-[10px] font-semibold uppercase tracking-wider mb-1 block"
                  style={{ color: 'var(--danger)', fontFamily: 'var(--font-heading)' }}
                >
                  Blocked by
                </span>
                <div className="flex flex-col gap-0.5">
                  {dependencies.blocked_by.map((dep) => (
                    <div
                      key={dep.relationship_id}
                      className="flex items-center gap-2 px-2 py-1.5 rounded-md group/dep"
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      <Lock size={11} style={{ color: 'var(--danger)' }} className="flex-shrink-0" />
                      <span
                        className="text-[11px] font-medium px-1.5 py-0.5 rounded"
                        style={{
                          background: 'var(--surface)',
                          color: 'var(--muted)',
                          fontFamily: 'var(--font-heading)',
                        }}
                      >
                        {dep.project_prefix}-{dep.number}
                      </span>
                      <button
                        onClick={() => onTaskNavigate?.(dep.task_id)}
                        className="flex-1 text-left text-[12px] truncate"
                        style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                      >
                        {dep.title}
                      </button>
                      <div
                        className="w-2 h-2 rounded-full flex-shrink-0"
                        style={{ background: STATUS_COLORS[dep.status] || 'var(--muted)' }}
                      />
                      <button
                        onClick={() => handleRemoveDependency(dep.relationship_id)}
                        className="opacity-0 group-hover/dep:opacity-100 p-0.5 rounded"
                        style={{ color: 'var(--muted)', transition: 'opacity 150ms' }}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Blocks list */}
            {dependencies.blocks.length > 0 && (
              <div className="mb-2">
                <span
                  className="text-[10px] font-semibold uppercase tracking-wider mb-1 block"
                  style={{ color: 'var(--accent)', fontFamily: 'var(--font-heading)' }}
                >
                  Blocks
                </span>
                <div className="flex flex-col gap-0.5">
                  {dependencies.blocks.map((dep) => (
                    <div
                      key={dep.relationship_id}
                      className="flex items-center gap-2 px-2 py-1.5 rounded-md group/dep"
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      <span
                        className="text-[11px] font-medium px-1.5 py-0.5 rounded"
                        style={{
                          background: 'var(--surface)',
                          color: 'var(--muted)',
                          fontFamily: 'var(--font-heading)',
                        }}
                      >
                        {dep.project_prefix}-{dep.number}
                      </span>
                      <button
                        onClick={() => onTaskNavigate?.(dep.task_id)}
                        className="flex-1 text-left text-[12px] truncate"
                        style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                      >
                        {dep.title}
                      </button>
                      <div
                        className="w-2 h-2 rounded-full flex-shrink-0"
                        style={{ background: STATUS_COLORS[dep.status] || 'var(--muted)' }}
                      />
                      <button
                        onClick={() => handleRemoveDependency(dep.relationship_id)}
                        className="opacity-0 group-hover/dep:opacity-100 p-0.5 rounded"
                        style={{ color: 'var(--muted)', transition: 'opacity 150ms' }}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Relates to list */}
            {dependencies.relates_to.length > 0 && (
              <div className="mb-2">
                <span
                  className="text-[10px] font-semibold uppercase tracking-wider mb-1 block"
                  style={{ color: 'var(--foreground-secondary)', fontFamily: 'var(--font-heading)' }}
                >
                  Related
                </span>
                <div className="flex flex-col gap-0.5">
                  {dependencies.relates_to.map((dep) => (
                    <div
                      key={dep.relationship_id}
                      className="flex items-center gap-2 px-2 py-1.5 rounded-md group/dep"
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      <span
                        className="text-[11px] font-medium px-1.5 py-0.5 rounded"
                        style={{
                          background: 'var(--surface)',
                          color: 'var(--muted)',
                          fontFamily: 'var(--font-heading)',
                        }}
                      >
                        {dep.project_prefix}-{dep.number}
                      </span>
                      <button
                        onClick={() => onTaskNavigate?.(dep.task_id)}
                        className="flex-1 text-left text-[12px] truncate"
                        style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                      >
                        {dep.title}
                      </button>
                      <div
                        className="w-2 h-2 rounded-full flex-shrink-0"
                        style={{ background: STATUS_COLORS[dep.status] || 'var(--muted)' }}
                      />
                      <button
                        onClick={() => handleRemoveDependency(dep.relationship_id)}
                        className="opacity-0 group-hover/dep:opacity-100 p-0.5 rounded"
                        style={{ color: 'var(--muted)', transition: 'opacity 150ms' }}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {dependencies.blocks.length === 0 && dependencies.blocked_by.length === 0 && dependencies.relates_to.length === 0 && !addingDependency && (
              <p className="text-[12px] px-2" style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}>
                No dependencies
              </p>
            )}

            {/* Add dependency inline */}
            {addingDependency && (
              <div className="mt-2 rounded-lg p-3" style={{ border: '1px solid var(--border)', background: 'var(--surface)' }}>
                {/* Type selector */}
                <div className="flex items-center gap-1 mb-2">
                  {(['blocked_by', 'blocks', 'relates_to'] as const).map((t) => (
                    <button
                      key={t}
                      onClick={() => setDepType(t)}
                      className="text-[11px] font-medium px-2 py-1 rounded"
                      style={{
                        background: depType === t ? 'var(--accent-subtle)' : 'transparent',
                        color: depType === t ? 'var(--accent)' : 'var(--muted)',
                        fontFamily: 'var(--font-heading)',
                        transition: 'all 150ms',
                      }}
                    >
                      {t === 'blocked_by' ? 'Blocked by' : t === 'blocks' ? 'Blocks' : 'Relates to'}
                    </button>
                  ))}
                </div>

                {/* Search input */}
                <div className="relative">
                  <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2" style={{ color: 'var(--muted)' }} />
                  <input
                    autoFocus
                    value={depSearchQuery}
                    onChange={(e) => handleDepSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setAddingDependency(false);
                        setDepSearchQuery('');
                        setDepSearchResults([]);
                      }
                    }}
                    placeholder="Search tasks by title or ID..."
                    className="w-full text-[12px] bg-transparent outline-none pl-7 pr-2 py-1.5 rounded"
                    style={{
                      color: 'var(--foreground)',
                      fontFamily: 'var(--font-body)',
                      border: '1px solid var(--border)',
                    }}
                  />
                </div>

                {/* Search results */}
                {depSearchResults.length > 0 && (
                  <div className="mt-1 flex flex-col gap-0.5 max-h-32 overflow-y-auto">
                    {depSearchResults.map((r) => (
                      <button
                        key={r.id}
                        onClick={() => handleAddDependency(r.id)}
                        className="w-full text-left flex items-center gap-2 px-2 py-1.5 rounded text-[12px]"
                        style={{
                          color: 'var(--foreground)',
                          fontFamily: 'var(--font-body)',
                          transition: 'background 100ms',
                        }}
                        onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      >
                        <span
                          className="text-[10px] font-medium px-1 py-0.5 rounded"
                          style={{ background: 'var(--surface)', color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
                        >
                          {r.project_prefix}-{r.number}
                        </span>
                        <span className="truncate">{r.title}</span>
                        <div
                          className="w-2 h-2 rounded-full flex-shrink-0 ml-auto"
                          style={{ background: STATUS_COLORS[r.status] || 'var(--muted)' }}
                        />
                      </button>
                    ))}
                  </div>
                )}

                {searchingDeps && (
                  <div className="flex items-center justify-center py-2">
                    <Loader2 size={12} className="animate-spin" style={{ color: 'var(--muted)' }} />
                  </div>
                )}

                {depSearchQuery.length >= 2 && depSearchResults.length === 0 && !searchingDeps && (
                  <p className="text-[11px] py-2 text-center" style={{ color: 'var(--muted)' }}>
                    No matching tasks found
                  </p>
                )}

                <div className="flex justify-end mt-2">
                  <button
                    onClick={() => { setAddingDependency(false); setDepSearchQuery(''); setDepSearchResults([]); }}
                    className="text-[11px] font-medium px-2 py-1 rounded"
                    style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
          )}

          {/* References tab */}
          {activeTab === 'references' && (
            <div className="px-5 pb-4" style={{ paddingTop: '16px' }}>
              <NativeMentionBacklinks kind="task" id={taskId} />
              <h3 className="text-[12px] font-semibold mb-2 uppercase tracking-wide flex items-center gap-1.5"
                style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}>
                <Link2 size={12} />
                {visibleReferenceCount === 0
                  ? 'Other references'
                  : `${visibleReferenceCount} other reference${visibleReferenceCount !== 1 ? 's' : ''}`}
              </h3>
              {user && user.role !== 'guest' && (
                <TaskModuleRecordLinks
                  taskId={taskId}
                  canEdit
                  onCountChange={setModuleReferenceCount}
                />
              )}
              {visibleReferenceCount === 0 ? (
                <p className="mt-2 px-2 text-[12px]" style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}>
                  No other references are linked to this task yet.
                </p>
              ) : (
                <div className="mt-2 space-y-1.5">
                  {sourceMessage && (
                    <div
                      onClick={() => {
                        if (sourceMessageHref) {
                          router.push(sourceMessageHref);
                        }
                      }}
                      className="flex items-start gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-[var(--bg-hover)] transition-colors min-w-0"
                      style={{ background: 'var(--surface-container)' }}
                    >
                      <PersonAvatar
                        name={sourceMessage.author_name}
                        avatarUrl={sourceMessage.author_avatar}
                        size={24}
                        fontSize={9}
                        className="mt-0.5"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 mb-0.5">
                          <span className="text-[12px] font-medium" style={{ color: 'var(--foreground)' }}>
                            Work capture source
                          </span>
                          <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded"
                            style={{ background: 'var(--bg-active)', color: 'var(--primary)' }}>
                            <ExternalLink size={9} />
                            Chat receipt
                          </span>
                          {sourceMessage.space_name && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded"
                              style={{ background: 'var(--surface-container-high)', color: 'var(--muted)' }}>
                              #{sourceMessage.space_name}
                            </span>
                          )}
                          {sourceMessage.author_name && (
                            <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
                              by {sourceMessage.author_name}
                            </span>
                          )}
                        </div>
                        {sourceMessagePreview && (
                          <p className="text-[11px] line-clamp-2 break-words [overflow-wrap:anywhere]" style={{ color: 'var(--muted)', lineHeight: '1.4' }}>
                            {sourceMessagePreview}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                  {references.map(ref => {
                    const row = taskReferenceRow(ref);
                    if (row.kind === 'document') {
                      return (
                        <Link key={ref.id} href={row.href}
                          className="flex items-start gap-2.5 px-3 py-2 rounded-lg hover:bg-[var(--bg-hover)] transition-colors"
                          style={{ background: 'var(--surface-container)' }}>
                          <span className="mt-0.5 w-6 shrink-0 text-center text-[15px] leading-6" style={{ color: 'var(--muted)' }}>
                            {row.icon ?? <FileText size={16} className="inline" />}
                          </span>
                          <div className="flex-1 min-w-0">
                            <span className="block text-[12px] font-medium truncate" style={{ color: 'var(--foreground)' }}>
                              {row.title}
                            </span>
                            {row.preview && (
                              <p className="text-[11px] truncate" style={{ color: 'var(--muted)', lineHeight: '1.4' }}>
                                {row.preview}
                              </p>
                            )}
                          </div>
                        </Link>
                      );
                    }
                    if (row.kind === 'other') {
                      return (
                        <div key={ref.id} className="px-3 py-2 rounded-lg text-[12px]"
                          style={{ background: 'var(--surface-container)', color: 'var(--muted)' }}>
                          {ref.author_name || 'Unknown'}
                        </div>
                      );
                    }
                    return (
                    <div key={ref.id}
                      onClick={() => {
                        if (row.href) router.push(row.href);
                      }}
                      className="flex items-start gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
                      style={{ background: 'var(--surface-container)' }}>
                      <PersonAvatar name={ref.author_name} avatarUrl={ref.author_avatar} size={24} fontSize={9} className="mt-0.5" />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-0.5">
                          <span className="text-[12px] font-medium" style={{ color: 'var(--foreground)' }}>
                            {ref.author_name || 'Unknown'}
                          </span>
                          {ref.space_name && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded"
                              style={{ background: 'var(--surface-container-high)', color: 'var(--muted)' }}>
                              #{ref.space_name}
                            </span>
                          )}
                        </div>
                        {ref.message_preview && (
                          <p className="text-[11px] truncate" style={{ color: 'var(--muted)', lineHeight: '1.4' }}>
                            {ref.message_preview}
                          </p>
                        )}
                      </div>
                    </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Comments tab */}
          {activeTab === 'comments' && (
            <div className="px-5 py-3">
                <div className="flex flex-col gap-3">
                  {(commentStatus !== 'loaded' || comments.length === 0) && (
                    <p className="text-[13px] py-4 text-center" style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}>
                      {commentStatus === 'loading' ? 'Loading comments...' : commentStatus === 'error' ? 'Comments could not be loaded.' : 'No comments yet'}
                    </p>
                  )}
                  {comments.map((c) => (
                    <div key={c.id} id={`task-comment-${c.id}`} className="flex gap-2.5">
                      <PersonAvatar name={c.user_name} avatarUrl={c.user_avatar} size={24} fontSize={10} className="mt-0.5" />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className="text-[12px] font-semibold"
                            style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}
                          >
                            {c.user_name}
                          </span>
                          <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                            {new Date(c.created_at).toLocaleDateString('en-US', {
                              month: 'short',
                              day: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                            })}
                          </span>
                        </div>
                        <div className="deft-editor text-[13px] mt-0.5"><NativeMentionContent html={c.content} /></div>
                      </div>
                    </div>
                  ))}

                  {/* Add comment */}
                  <div className="flex gap-2 mt-2">
                    <PersonAvatar name={user?.name} avatarUrl={user?.avatar_url} size={24} fontSize={10} className="mt-1" />
                    <div className="flex-1">
                      <div
                        className="rounded-lg overflow-hidden"
                        style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border)' }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                            handleAddComment();
                          }
                        }}
                      >
                        <div className="px-3 py-2 min-h-[80px] max-h-[200px] overflow-y-auto">
                          <EditorContent editor={commentEditor} />
                        </div>
                      </div>
                      <div className="flex justify-end mt-1.5">
                        <button
                          onClick={handleAddComment}
                          disabled={!newComment.trim() || submittingComment}
                          className="text-[12px] font-medium px-3 py-1 rounded-md text-white disabled:opacity-50"
                          style={{
                            background: 'var(--primary-container)',
                            fontFamily: 'var(--font-heading)',
                            transition: 'opacity 150ms',
                          }}
                        >
                          {submittingComment ? 'Sending...' : 'Comment'}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
            </div>
          )}

          {/* Activity tab */}
          {activeTab === 'activity' && (
            <div className="px-5 py-3">
              <div className="flex flex-col gap-2.5">
                {activity.length === 0 && (
                  <p className="text-[13px] py-4 text-center" style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}>
                    No activity yet
                  </p>
                )}
                {activity.map((a) => {
                  const dotColor = a.field === 'status' ? '#3B82F6'
                    : a.field === 'assignee_id' ? '#8B5CF6'
                    : a.field === 'priority' ? '#F97316'
                    : a.field === 'comment' ? '#22C55E'
                    : 'var(--muted)';
                  const isDescription = a.field === 'description';
                  // Task 6.2 — inline old → new with strikethrough on the
                  // outgoing value. Description rows get a collapsible
                  // line-level diff rendered below the one-liner summary.
                  const oldLabel = formatActivityValue(a.field, a.old_value, members);
                  const newLabel = formatActivityValue(a.field, a.new_value, members);
                  const isAgentHandoff = a.action === 'agent_handoff_queued';
                  const isAgentProgress = a.action === 'agent_progress';
                  const actorName = a.agent_employee_name ?? a.user_name ?? 'Agent employee';
                  return (
                  <div key={a.id} className="flex items-start gap-2.5 text-[12px]">
                    <div
                      className="w-1.5 h-1.5 rounded-full mt-1.5 flex-shrink-0"
                      style={{ background: dotColor }}
                    />
                    <div className="flex-1 min-w-0">
                      <span style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)', fontWeight: 600 }}>
                        {actorName}{a.agent_employee_name ? ' (AI)' : ''}
                      </span>{' '}
                      <span style={{ color: 'var(--foreground-secondary)', fontFamily: 'var(--font-body)' }}>
                        {isAgentProgress ? (
                          <>
                            reported {a.old_value?.replaceAll('_', ' ') ?? 'progress'}: {' '}
                            <span style={{ color: 'var(--foreground)', fontWeight: 500 }}>{a.new_value}</span>
                          </>
                        ) : isAgentHandoff ? (
                          <>
                            queued work for{' '}
                            <span style={{ color: 'var(--foreground)', fontWeight: 500 }}>
                              {newLabel}
                            </span>
                          </>
                        ) : (
                          <>{taskActivitySummary(a.action, a.field) ?? `changed ${formatFieldName(a.field)}`}</>
                        )}
                        {!!a.field && !isDescription && !isAgentHandoff && !isAgentProgress && (
                          <>
                            {': '}
                            <span style={{ color: 'var(--muted)', textDecoration: 'line-through', textDecorationColor: 'var(--muted)' }}>
                              {oldLabel}
                            </span>
                            {' → '}
                            <span style={{ color: 'var(--foreground)', fontWeight: 500 }}>
                              {newLabel}
                            </span>
                          </>
                        )}
                      </span>
                      {isDescription && (
                        <DescriptionDiff oldValue={a.old_value} newValue={a.new_value} />
                      )}
                      <div className="mt-0.5" style={{ color: 'var(--muted)' }}>
                        {new Date(a.created_at).toLocaleDateString('en-US', {
                          month: 'short',
                          day: 'numeric',
                          hour: 'numeric',
                          minute: '2-digit',
                        })}
                      </div>
                    </div>
                  </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
