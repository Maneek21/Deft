-- Sections a person sorts the channels of their side menu into, for them
-- alone. Add-only. No IF NOT EXISTS: a same-named leftover fails the upgrade
-- instead of being recorded as applied.
CREATE TABLE space_sections (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  position integer NOT NULL,
  is_open boolean NOT NULL DEFAULT true,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT space_sections_owner_key UNIQUE (org_id, user_id, id),
  CONSTRAINT space_sections_name_check CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 40)
);

CREATE UNIQUE INDEX space_sections_name_key ON space_sections (org_id, user_id, lower(name));

-- The channels in a section. A channel is in one section at most, the section
-- is the same person's, and the row goes with their membership of the channel,
-- the channel or the section.
CREATE TABLE space_section_channels (
  org_id text NOT NULL,
  user_id text NOT NULL,
  space_id text NOT NULL,
  section_id text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT space_section_channels_pkey PRIMARY KEY (space_id, user_id),
  CONSTRAINT space_section_channels_section_fk FOREIGN KEY (org_id, user_id, section_id) REFERENCES space_sections (org_id, user_id, id) ON DELETE CASCADE,
  CONSTRAINT space_section_channels_space_fk FOREIGN KEY (org_id, space_id) REFERENCES spaces (org_id, id) ON DELETE CASCADE,
  CONSTRAINT space_section_channels_member_fk FOREIGN KEY (space_id, user_id) REFERENCES space_members (space_id, user_id) ON DELETE CASCADE
);

CREATE INDEX space_section_channels_section_idx ON space_section_channels (org_id, user_id, section_id);

-- The person must be in the section's workspace. It runs only when the
-- workspace or the person changes.
CREATE FUNCTION space_section_member_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = NEW.org_id AND m.user_id = NEW.user_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'space_sections: user % is not in workspace %', NEW.user_id, NEW.org_id
    USING ERRCODE = 'foreign_key_violation';
END;
$$;

CREATE TRIGGER space_sections_member_check
  BEFORE INSERT OR UPDATE OF org_id, user_id ON space_sections
  FOR EACH ROW EXECUTE FUNCTION space_section_member_check();
