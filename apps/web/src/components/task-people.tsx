import { PersonAvatar } from '@/components/person-avatar';

/**
 * Who is on a task: the assignee last, up to two others before them, then how many more. A face that stands alone has its
 * name, read and shown on hover; `named` is for the assignee whose name is written beside it, and says it only once.
 */
export type TaskPerson = { id: string; name: string | null; avatar: string | null; kind?: string | null; isDefty?: boolean };

type PeopleOfTask = {
  assignee_id?: string | null;
  assignee_name?: string | null;
  assignee_avatar?: string | null;
  assignee_kind?: string | null;
  assignee_is_defty?: boolean;
  additional_assignees?: { user_id: string; user_name: string | null; user_avatar: string | null; user_kind?: string | null; user_is_defty?: boolean }[];
};

const EDGE = { boxShadow: '0 0 0 1px var(--surface-container)' };

export function TaskPeople({ task, size = 22, named = false }: { task: PeopleOfTask; size?: number; named?: boolean }) {
  const extras = task.additional_assignees ?? [];
  const shown = extras.slice(0, 2);
  const more = extras.slice(2);
  if (!task.assignee_name && extras.length === 0) return null;
  const alone = extras.length === 0;
  const others = more.map((person) => person.user_name ?? 'Someone').join(', ');
  return (
    <div className="flex flex-shrink-0 items-center -space-x-1">
      {shown.map((person) => (
        <PersonAvatar key={person.user_id} name={person.user_name} avatarUrl={person.user_avatar} kind={person.user_kind} isDefty={person.user_is_defty} size={size} title={person.user_name ?? 'Someone'} ariaLabel={person.user_name ?? 'Someone'} style={EDGE} />
      ))}
      {more.length > 0 && (
        <span
          className="deft-num flex flex-shrink-0 items-center justify-center rounded-full pl-0.5 pr-1.5 text-[11px] font-semibold leading-none"
          style={{ minWidth: size, height: size, background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)', ...EDGE }}
          role="img"
          aria-label={`${more.length} more: ${others}`}
          title={others}
        >
          +{more.length}
        </span>
      )}
      {task.assignee_name && (
        <PersonAvatar name={task.assignee_name} avatarUrl={task.assignee_avatar} kind={task.assignee_kind} isDefty={task.assignee_is_defty} size={size} title={named ? undefined : alone ? task.assignee_name : `Primary: ${task.assignee_name}`} ariaLabel={named ? undefined : `Assigned to ${task.assignee_name}`} style={alone ? undefined : EDGE} />
      )}
    </div>
  );
}
