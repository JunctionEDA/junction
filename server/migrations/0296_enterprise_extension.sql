-- The open extension API (src/ext.rs): what an enterprise service (junction-ee) may set in the core,
-- and what the core enforces from it.  Nothing here is set without that service.

-- Identities from SAML connections and SCIM provisioning, beside Google and Microsoft.
ALTER TABLE user_identities DROP CONSTRAINT IF EXISTS user_identities_provider_check;
ALTER TABLE user_identities ADD CONSTRAINT user_identities_provider_check
  CHECK (provider IN ('google', 'microsoft', 'scim') OR provider ~ '^saml:[a-z0-9][a-z0-9-]{0,62}$');

-- A deprovisioned account (SCIM active=false) can no longer sign in or use a token.
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at timestamptz;

-- Org policies a team's enterprise admin sets: {noPublic, noCopy, noShareLinks, restrictSharing, inviteDomains[]}.
ALTER TABLE teams ADD COLUMN IF NOT EXISTS policies jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Custom roles: a base project role plus what it may do beyond (or short of) it.
CREATE TABLE IF NOT EXISTS team_roles (
  team_id     uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name        text NOT NULL,
  base_role   text NOT NULL CHECK (base_role IN ('viewer', 'commenter', 'editor')),
  can_share   boolean NOT NULL DEFAULT false,
  can_copy    boolean NOT NULL DEFAULT false,
  can_release boolean NOT NULL DEFAULT false,
  can_manage  boolean NOT NULL DEFAULT false,
  description text NOT NULL DEFAULT '',
  PRIMARY KEY (team_id, name)
);
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS custom_role text;

-- Email domains whose people sign in through a team's SAML connection; enforce = no other way in.
CREATE TABLE IF NOT EXISTS sso_domains (
  domain     text PRIMARY KEY,
  team_id    uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  connection text NOT NULL,
  enforce    boolean NOT NULL DEFAULT false
);
