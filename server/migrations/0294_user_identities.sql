-- Sign in with Google or Microsoft beside GitHub (src/oidc.rs).  An identity (provider, subject)
-- belongs to one account.  Accounts made through these providers have no GitHub id; they get a
-- placeholder from this sequence, far below anything real (GitHub ids are positive) or used in tests.
CREATE TABLE IF NOT EXISTS user_identities (
  provider     text NOT NULL CHECK (provider IN ('google', 'microsoft')),
  subject      text NOT NULL,
  user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS user_identities_user_idx ON user_identities (user_id);

CREATE SEQUENCE IF NOT EXISTS oidc_user_github_id INCREMENT BY -1 MAXVALUE -1000000000000 START WITH -1000000000000;
