-- The live Onshape link (src/onshape.rs): one board and three tabs of one Onshape document, kept the same both ways.

-- A person's Onshape account: an API key pair, or an OAuth grant.  Credentials are sealed with the server's key (as
-- GitHub tokens are) and never sent back.
CREATE TABLE IF NOT EXISTS onshape_accounts (
  user_id        bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('keys', 'oauth')),
  -- keys: "accessKey:secretKey"; oauth: the access token, with the refresh token beside it (every refresh gives a new one)
  sealed         bytea NOT NULL,
  sealed_refresh bytea,
  expires_at     timestamptz,
  base_url       text NOT NULL,
  -- the account at Onshape: its id there (calls are counted for it) and the name shown to the person
  account        text NOT NULL,
  name           text NOT NULL DEFAULT '',
  -- how many API calls a year Onshape allows it (2,500 on Free, Standard and student plans)
  allowance      integer NOT NULL DEFAULT 2500,
  connected_at   timestamptz NOT NULL DEFAULT now(),
  problem        text
);

CREATE TABLE IF NOT EXISTS onshape_links (
  id             uuid PRIMARY KEY,
  project_id     uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  doc_id         uuid NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
  -- whose Onshape account the calls are made with
  owner_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           text NOT NULL,
  -- the address people open the document at, and the ids in it
  base_url       text NOT NULL,
  document_id    text NOT NULL,
  workspace_id   text NOT NULL,
  data_tab       text NOT NULL,
  feature_tab    text NOT NULL,
  studio_tab     text NOT NULL,
  feature_id     text NOT NULL DEFAULT '',
  -- which text of onshape/junction.fs the Feature Studio holds: a newer server writes its own at the next send
  fs_hash        text NOT NULL DEFAULT '',
  -- options
  auto           boolean NOT NULL DEFAULT true,
  parts          text NOT NULL DEFAULT 'all' CHECK (parts IN ('all', 'tall', 'none')),
  min_height     double precision NOT NULL DEFAULT 0,
  daily_cap      integer NOT NULL DEFAULT 40,
  -- what the two sides last agreed on; only the sync writes it (web/domains/pcb/mcp/onshape-sync.ts)
  state          jsonb NOT NULL DEFAULT '{}'::jsonb,
  rev            bigint NOT NULL DEFAULT 1,
  -- the board's edit number the last complete sync started from: a higher one means the board changed since
  synced_seq     bigint NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  sent_at        timestamptz,
  checked_at     timestamptz,
  -- somebody changed the document in Onshape; echo_at: a change reported right after our own write, most likely ours
  changed_at     timestamptz,
  echo_at        timestamptz,
  webhook_id     text,
  -- SHA-256 of the secret in the webhook's address
  webhook_hash   text,
  waiting        text CHECK (waiting IN ('review')),
  problem        text,
  problem_code   text,
  -- automatic sync: the last one, failures in a row, when to try again, and who is syncing now (until when)
  auto_at        timestamptz,
  failures       integer NOT NULL DEFAULT 0,
  retry_at       timestamptz,
  lease          uuid,
  lease_until    timestamptz
);
CREATE INDEX IF NOT EXISTS onshape_links_project ON onshape_links (project_id);
CREATE INDEX IF NOT EXISTS onshape_links_owner ON onshape_links (owner_id);

-- Calls to Onshape's API that count against a plan, per account, link and day (UTC).  A link's rows outlive it, because
-- the year's count is the account's.  No link: the nil uuid.
CREATE TABLE IF NOT EXISTS onshape_calls (
  user_id        bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account        text NOT NULL,
  link_id        uuid NOT NULL,
  day            date NOT NULL,
  n              integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, account, link_id, day)
);
CREATE INDEX IF NOT EXISTS onshape_calls_link ON onshape_calls (link_id, day);

-- Webhooks at Onshape whose link is gone (its project, document or owner was deleted), to be taken away there too.
CREATE TABLE IF NOT EXISTS onshape_webhooks_gone (
  webhook_id     text PRIMARY KEY,
  owner_id       bigint NOT NULL,
  tries          integer NOT NULL DEFAULT 0,
  next_at        timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION onshape_link_gone() RETURNS trigger AS $$
BEGIN
  IF OLD.webhook_id IS NOT NULL THEN
    INSERT INTO onshape_webhooks_gone (webhook_id, owner_id) VALUES (OLD.webhook_id, OLD.owner_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS onshape_link_gone ON onshape_links;
CREATE TRIGGER onshape_link_gone AFTER DELETE ON onshape_links FOR EACH ROW EXECUTE FUNCTION onshape_link_gone();
