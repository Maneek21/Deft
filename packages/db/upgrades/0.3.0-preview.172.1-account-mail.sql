-- What a hosted workspace's emails need to know about a person: whether they
-- confirmed their address, the one-time links sent to it, and the email about
-- messages they missed. Self-hosted Deft sends no email and leaves both tables
-- empty. Add-only.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
--
-- The row belongs to the account (users row), like two-step verification, and
-- goes with it. An address counts as confirmed only while confirmed_email is
-- the account's address; the application clears it once it is not.
CREATE TABLE public.user_mail (
  user_id text PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  confirmed_email text,
  confirmed_at timestamp with time zone,
  missed_off_at timestamp with time zone,
  last_used_at timestamp,
  missed_asked_at timestamp with time zone,
  missed_tried_at timestamp with time zone,
  missed_answered_at timestamp with time zone,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT user_mail_confirmed_check CHECK ((confirmed_email IS NULL) = (confirmed_at IS NULL))
);

-- The links themselves are not kept, only what each may do.
CREATE TABLE public.user_mail_links (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES public.orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('confirm', 'password_reset')),
  email text NOT NULL,
  password_version integer NOT NULL,
  role text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  used_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX user_mail_links_user_kind_created_idx ON public.user_mail_links (user_id, kind, created_at);
