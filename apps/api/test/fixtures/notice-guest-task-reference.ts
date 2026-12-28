/**
 * `noticeNamesGuestHiddenTaskSql` (lib/native-mention-visibility.ts) as it was
 * while it asked the project rule in two places, once for a named task's
 * project and once for a project named directly, copied unchanged. Do not
 * edit: it is the oracle of test/approval-rule-forms-db.test.ts.
 */
import { sql, type SQL } from 'drizzle-orm';
import { fullWorkspaceViewSql } from '../../src/lib/people-visibility-sql.js';
import { guestVisibleProjectSql, projectAliasColumns } from '../../src/lib/project-visibility.js';
import { memberProjectOrNamedTaskSql, taskAliasColumns } from '../../src/lib/task-visibility.js';

function noticeObjectSql(metadata: SQL): SQL {
  return sql`CASE WHEN jsonb_typeof(${metadata}) = 'object' THEN ${metadata} ELSE '{}'::jsonb END`;
}

export function noticeNamesGuestHiddenTaskSql(userId: string | SQL, metadata: SQL, orgId: SQL, link: SQL): SQL {
  const object = noticeObjectSql(metadata);
  const taskIds = sql`CASE WHEN jsonb_typeof(${metadata}->'task_ids') = 'array' THEN ${metadata}->'task_ids' ELSE '[]'::jsonb END
    || CASE WHEN jsonb_typeof(${metadata}->'blocking_deps') = 'array' THEN ${metadata}->'blocking_deps' ELSE '[]'::jsonb END`;
  // The link's task reference, URL-decoded only for the separators a key or id may hold.
  const ref = sql`replace(substring(${link} from '^/tasks\\?(?:[^#]*&)?task=([^&#]+)'), '%2D', '-')`;
  const refNumber = sql`substring(${ref} from '-([0-9]{1,9})$')`;
  const refPrefix = sql`left(${ref}, length(${ref}) - length(${refNumber}) - 1)`;
  return sql`(NOT ${fullWorkspaceViewSql(userId, orgId)} AND (COALESCE((
    SELECT true FROM (
        SELECT named.value AS task_id FROM jsonb_each_text(${object}) named
          WHERE right(named.key, 7) = 'task_id' OR named.key = 'taskId'
        UNION ALL SELECT listed.value FROM jsonb_array_elements_text(${taskIds}) listed
        UNION ALL SELECT ${ref}
        -- OFFSET 0: the link is taken apart once for the notice, not again for every project of the workspace.
        UNION ALL SELECT ref_task.id FROM (SELECT upper(${refPrefix}) AS prefix, ${refNumber}::int AS number OFFSET 0) link_key
          JOIN projects ref_project ON ref_project.org_id = ${orgId} AND upper(ref_project.prefix) = link_key.prefix
          JOIN tasks ref_task ON ref_task.project_id = ref_project.id AND ref_task.org_id = ${orgId}
            AND ref_task.number = link_key.number
          WHERE link_key.number IS NOT NULL
      ) noticed
      JOIN tasks noticed_task ON noticed_task.id = noticed.task_id AND noticed_task.org_id = ${orgId}
    WHERE ${memberProjectOrNamedTaskSql(userId, taskAliasColumns('noticed_task'))} IS NOT TRUE
      -- The notice also names the task's project (its key): hidden once that
      -- project is no longer connected to what the guest can see, for
      -- example after their only task in it was deleted (project-visibility.ts).
      -- A lookup by the project's key, not a join: a join let the planner
      -- hash every task of the workspace once per notice. tasks.project_id is
      -- NOT NULL with a foreign key, so the lookup always finds one row.
      OR COALESCE((SELECT ${guestVisibleProjectSql(userId, projectAliasColumns('noticed_project'))} IS NOT TRUE
        FROM projects noticed_project WHERE noticed_project.id = noticed_task.project_id), false)
    LIMIT 1), false)
    -- A notice may also name a project directly: a metadata key ending in
    -- project_id (or projectId), or a /tasks?project= link. Hidden when the
    -- guest may not see that project (project-visibility.ts). A mention in an
    -- update of the project is read as the updates are (readsProjectUpdatesSql):
    -- there a task of the project does not count.
    OR COALESCE((
      SELECT true FROM (
          SELECT named_project.value AS project_id FROM jsonb_each_text(${object}) named_project
            WHERE right(named_project.key, 10) = 'project_id' OR named_project.key = 'projectId'
          UNION ALL SELECT substring(${link} from '^/tasks\\?(?:[^#]*&)?project=([^&#]+)')
        ) noticed_ref
      -- A lookup by the project's key, not a join: a join let the planner
      -- test every project of the workspace (and scan its tasks) per notice.
      WHERE COALESCE((SELECT ${guestVisibleProjectSql(userId, projectAliasColumns('noticed_named_project'), sql`${metadata}->>'project_update_id' IS NULL`)} IS NOT TRUE
        FROM projects noticed_named_project
        WHERE noticed_named_project.id = noticed_ref.project_id AND noticed_named_project.org_id = ${orgId}), false)
      LIMIT 1), false)))`;
}
