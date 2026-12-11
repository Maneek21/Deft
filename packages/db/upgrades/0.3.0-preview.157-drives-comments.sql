-- Drives and documents, checkpoint 3: comments and who wrote each block.
-- Add-only. It holds document_comments and document_comment_replies (S1),
-- document_block_authors (S5 writes it) and the two notification labels the
-- comments send; tables are added to this file while it is unreleased.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.

-- A comment thread on a document (S1), anchored to a top-level block
-- (block_id) and a text range in it (anchor: { from, to } as base64 Yjs
-- relative positions, and the quoted text). body_json is the comment as
-- editor JSON, body_text its plain text (with mention tokens). author_user_id
-- is the person it is from: for Defty, the person who asked; for an agent
-- employee, its own user. agent_user_id is the agent that wrote it, and
-- action_id the agent action it came from. An agent's comment that waits for
-- approval is stored deleted and shown once its action runs. A thread is
-- resolved (resolved_at, resolved_by) or open; deleting it is a soft delete.
-- request_key names the MCP request that made it (document_comment, the
-- caller and its idempotency_key, the document and the comment), one thread
-- per request: a retry finds it instead of making another. The document key
-- is org-qualified.
CREATE TABLE document_comments (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  document_id text NOT NULL,
  block_id text,
  anchor jsonb,
  body_json jsonb NOT NULL,
  body_text text NOT NULL,
  author_user_id text NOT NULL REFERENCES users(id),
  agent_user_id text REFERENCES users(id),
  action_id text,
  request_key text,
  resolved_at timestamp,
  resolved_by text,
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT document_comments_org_id_id_key UNIQUE (org_id, id),
  CONSTRAINT document_comments_org_request_key UNIQUE (org_id, request_key),
  CONSTRAINT document_comments_document_fk FOREIGN KEY (org_id, document_id) REFERENCES documents (org_id, id)
);

-- A document's threads, open (resolved_at null) or resolved.
CREATE INDEX document_comments_document_resolved_idx ON document_comments (document_id, resolved_at);

-- A reply in a thread. The thread key is org-qualified.
CREATE TABLE document_comment_replies (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  comment_id text NOT NULL,
  body_json jsonb NOT NULL,
  body_text text NOT NULL,
  author_user_id text NOT NULL REFERENCES users(id),
  agent_user_id text REFERENCES users(id),
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT document_comment_replies_comment_fk FOREIGN KEY (org_id, comment_id) REFERENCES document_comments (org_id, id)
);

-- A thread's replies.
CREATE INDEX document_comment_replies_comment_idx ON document_comment_replies (comment_id);

-- Who wrote each block of a document (S5): who created it, and who wrote it
-- last, a person or an agent (agents by their user). One row per block; the
-- document key is org-qualified.
CREATE TABLE document_block_authors (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id),
  document_id text NOT NULL,
  block_id text NOT NULL,
  created_by_user_id text,
  created_by_agent_id text,
  last_user_id text,
  last_agent_id text,
  last_written_at timestamp NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT document_block_authors_document_fk FOREIGN KEY (org_id, document_id) REFERENCES documents (org_id, id),
  CONSTRAINT document_block_authors_document_block_key UNIQUE (document_id, block_id)
);

-- Every person and agent a comment, reply or block author row names must have
-- an org_members row in the row's workspace (users are global), and a
-- comment's action must be one of its workspace's actions, checked when any
-- of them or the org is written, as document_suggestion_check does. A
-- trigger for the action because agent_actions has no (org_id, id) key and
-- an upgrade may not add one.
CREATE FUNCTION document_comment_member_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  people text[];
  person text;
BEGIN
  IF TG_TABLE_NAME = 'document_comments' THEN
    people := ARRAY[NEW.author_user_id, NEW.agent_user_id, NEW.resolved_by];
    IF NEW.action_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.agent_actions a WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id) THEN
      RAISE EXCEPTION 'document_comments: action % is not in workspace %', NEW.action_id, NEW.org_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  ELSIF TG_TABLE_NAME = 'document_comment_replies' THEN
    people := ARRAY[NEW.author_user_id, NEW.agent_user_id];
  ELSIF TG_TABLE_NAME = 'document_block_authors' THEN
    people := ARRAY[NEW.created_by_user_id, NEW.created_by_agent_id, NEW.last_user_id, NEW.last_agent_id];
  ELSE
    RAISE EXCEPTION 'document_comment_member_check: unexpected table %', TG_TABLE_NAME;
  END IF;
  FOREACH person IN ARRAY people LOOP
    IF person IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = person) THEN
      RAISE EXCEPTION '%: user % is not in workspace %', TG_TABLE_NAME, person, NEW.org_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER document_comments_member_check
  BEFORE INSERT OR UPDATE OF org_id, author_user_id, agent_user_id, action_id, resolved_by ON document_comments
  FOR EACH ROW EXECUTE FUNCTION document_comment_member_check();

CREATE TRIGGER document_comment_replies_member_check
  BEFORE INSERT OR UPDATE OF org_id, author_user_id, agent_user_id ON document_comment_replies
  FOR EACH ROW EXECUTE FUNCTION document_comment_member_check();

CREATE TRIGGER document_block_authors_member_check
  BEFORE INSERT OR UPDATE OF org_id, created_by_user_id, created_by_agent_id, last_user_id, last_agent_id ON document_block_authors
  FOR EACH ROW EXECUTE FUNCTION document_comment_member_check();

ALTER TYPE notification_type ADD VALUE 'document_comment';
ALTER TYPE notification_type ADD VALUE 'document_mention';
