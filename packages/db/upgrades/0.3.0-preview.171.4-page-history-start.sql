-- The history of a Knowledge page starts with the first version its present
-- readers could read. The entry of changed readers in wiki_ops_log names that
-- version. This adds the starting entries that are missing, and an index to
-- find the entries of a page. No page, version or entry is changed, and a
-- second run adds nothing.
--
-- The signs of a page without its starting entry are those of
-- pagesWithoutStartingEntry in apps/api/src/lib/wiki-visibility.ts, but for
-- one: that rule also counts the pages routed to an audience of their own,
-- which have no readers as workspace pages and need no entry here.
--
-- The version is the one after the version the approval names; else the first
-- kept version replaced after the receipt of the action; else the present one.
CREATE INDEX IF NOT EXISTS wiki_ops_log_org_page ON wiki_ops_log (org_id, page_id);

-- The statement below is slow while the database has no statistics of these tables.
ANALYZE wiki_pages, wiki_page_versions, wiki_ops_log, wiki_citations, agent_actions, action_receipts;

INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by, created_at)
WITH action AS (
  -- The last action of each page.
  SELECT DISTINCT ON (done.org_id, done.params->>'slug')
    done.org_id, done.params->>'slug' AS slug, done.params->'_approval_guard'->>'page_id' AS page_id,
    CASE WHEN done.params->'_approval_guard'->>'version' ~ '^[0-9]{1,8}$' THEN (done.params->'_approval_guard'->>'version')::int + 1 END AS version,
    receipt.created_at AS receipt_at,
    -- Without a receipt the time is of another clock: a day to spare.
    COALESCE(receipt.created_at, GREATEST(done.created_at, done.executed_at) + interval '1 day') AS done_at
  FROM agent_actions done
  -- A receipt is written right after the action, by the clock of the database.
  -- One added by a migration, or of a failed attempt, tells no time.
  LEFT JOIN LATERAL (SELECT max(signed.created_at) AS created_at FROM action_receipts signed
    WHERE signed.action_id = done.id AND signed.org_id = done.org_id AND signed.decision IN ('approved', 'auto_executed')
      AND signed.signature_hmac <> 'backfill' AND signed.result_json->>'promoted' = 'true') receipt ON true
  WHERE done.action = 'memory_update' AND done.result->>'promoted' = 'true'
  ORDER BY done.org_id, done.params->>'slug', COALESCE(done.executed_at, done.created_at) DESC, done.created_at DESC, done.id DESC
), missing AS (
  SELECT page.id, page.org_id, page.version AS present, last.version AS last_version, action.receipt_at,
    CASE WHEN action.page_id = page.id THEN LEAST(action.version, page.version) END AS named
  FROM wiki_pages page
  LEFT JOIN LATERAL (
    -- The last entry of changed readers; of two for one version, the starting entry.
    SELECT entry.created_at,
      -- The version it names. When it names none, or a later one than the present: the first kept
      -- version replaced a minute or more after the entry, else the present one.
      CASE WHEN (CASE WHEN entry.details->>'version' ~ '^[0-9]{1,9}$' THEN (entry.details->>'version')::int END) <= page.version
        THEN (entry.details->>'version')::int
        ELSE COALESCE((SELECT min(kept.version) FROM wiki_page_versions kept WHERE kept.page_id = page.id AND kept.created_at >= entry.created_at + interval '1 minute'), page.version) END AS version,
      entry.details ? 'source_message_id' AS of_update,
      bool_or(entry.details->'changed_fields' @> '["scope"]'::jsonb) OVER () AS scope_known
    FROM wiki_ops_log entry WHERE entry.org_id = page.org_id AND entry.page_id = page.id
      AND (entry.details->'changed_fields' @> '["scope"]'::jsonb OR entry.details->'changed_fields' @> '["space_id"]'::jsonb)
    ORDER BY 2 DESC, 3, 1 DESC LIMIT 1
  ) last ON true
  LEFT JOIN action ON action.org_id = page.org_id AND action.slug = page.slug
  WHERE page.scope = 'org' AND CASE WHEN last.scope_known THEN
      CASE WHEN action.page_id = page.id AND action.version IS NOT NULL THEN LEAST(action.version, page.version) > last.version
        ELSE last.of_update AND action.done_at > last.created_at END
    ELSE action.slug IS NOT NULL
      OR page.created_via IN ('space_knowledge_panel', 'hermes_memory_sync')
      OR (page.created_via IN ('wiki_create', 'agent') AND page.agent_employee_id IS NULL)
      OR (page.user_id IS NOT NULL AND page.created_via IS DISTINCT FROM 'wiki_create'
        AND (page.space_id IS NOT NULL OR page.origin_space_id IS NOT NULL)
        -- A page made from a note is made for the workspace; an origin room may be added to it.
        AND (page.org_id, page.id) NOT IN (SELECT note.org_id, note.result->>'wiki_page_id' FROM agent_actions note
          WHERE note.action = 'note_to_wiki' AND note.result->>'wiki_page_id' IS NOT NULL))
      OR EXISTS (SELECT 1 FROM wiki_ops_log made WHERE made.org_id = page.org_id AND made.page_id = page.id
        AND made.operation IN ('create', 'human_mcp_upsert_create') AND made.details->>'scope' IN ('space', 'user'))
      OR page.id IN (SELECT cited.page_id FROM wiki_citations cited WHERE cited.source_type = 'knowledge_entry')
    END
), start AS (
  -- Never before the version of the last entry.
  SELECT missing.id, missing.org_id, LEAST(missing.present, GREATEST(missing.last_version, COALESCE(missing.named, (
      -- A minute to spare between the action and the next change.
      SELECT min(kept.version) FROM wiki_page_versions kept WHERE kept.page_id = missing.id AND kept.created_at >= missing.receipt_at + interval '1 minute'
    ), missing.present))) AS version,
    -- Without a receipt: when the named version was replaced, else the last change.
    COALESCE(missing.receipt_at, (
      SELECT min(kept.created_at) FROM wiki_page_versions kept WHERE kept.page_id = missing.id AND kept.version >= missing.named
    ), (
      SELECT GREATEST(page.updated_at, max(kept.created_at)) FROM wiki_pages page LEFT JOIN wiki_page_versions kept ON kept.page_id = page.id
      WHERE page.id = missing.id GROUP BY page.id
    )) AS at
  FROM missing
)
SELECT gen_random_uuid()::text, start.org_id, 'update', start.id,
  jsonb_build_object('changed_fields', jsonb_build_array('scope', 'space_id'), 'previous_version', start.version - 1, 'version', start.version),
  'system', start.at
FROM start
WHERE NOT EXISTS (SELECT 1 FROM wiki_ops_log entry WHERE entry.org_id = start.org_id AND entry.page_id = start.id
  AND entry.details @> jsonb_build_object('changed_fields', jsonb_build_array('scope'), 'version', start.version) AND NOT entry.details ? 'source_message_id');
