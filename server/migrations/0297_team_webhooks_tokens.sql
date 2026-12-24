-- Team webhooks and org API tokens (src/teamhooks.rs, src/tokens.rs), Enterprise plan features.

-- The Enterprise plan: granted by hand (a contract) like a Team grant, `plan = 'enterprise'` with a note.
ALTER TABLE teams DROP CONSTRAINT IF EXISTS teams_plan_check;
ALTER TABLE teams ADD CONSTRAINT teams_plan_check CHECK (plan IN ('free', 'team', 'enterprise'));

-- An HTTPS endpoint that hears of a team's events, signed with its own secret (sealed like GitHub tokens).
CREATE TABLE IF NOT EXISTS team_webhooks (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  team_id         uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name            text NOT NULL DEFAULT '',
  url             text NOT NULL,
  events          text[] NOT NULL DEFAULT '{*}',
  sealed_secret   bytea NOT NULL,
  enabled         boolean NOT NULL DEFAULT true,
  disabled_reason text,
  -- dead deliveries in a row (every retry failed); the hook turns itself off at DISABLE_AFTER
  failures        integer NOT NULL DEFAULT 0,
  created_by      bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_status     integer,
  last_error      text,
  last_at         timestamptz
);
CREATE INDEX IF NOT EXISTS team_webhooks_team ON team_webhooks (team_id);

-- Each event to each hook, kept until delivered or out of retries (and 30 days after, for the log).
CREATE TABLE IF NOT EXISTS team_webhook_deliveries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hook_id         bigint NOT NULL REFERENCES team_webhooks(id) ON DELETE CASCADE,
  team_id         uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  event           text NOT NULL,
  payload         jsonb NOT NULL,
  -- pending (waiting for an attempt), ok, dead (out of retries), test (a "send test" ping)
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ok', 'dead', 'test')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_status     integer,
  last_error      text,
  duration_ms     integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz
);
CREATE INDEX IF NOT EXISTS team_webhook_deliveries_due ON team_webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS team_webhook_deliveries_hook ON team_webhook_deliveries (hook_id, created_at DESC);

-- A token's bot: an account that is no person, member of one team, reaching only that team's projects.
ALTER TABLE users ADD COLUMN IF NOT EXISTS bot_team_id uuid REFERENCES teams(id) ON DELETE CASCADE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS bot_scope text CHECK (bot_scope IN ('read', 'write', 'admin'));

CREATE TABLE IF NOT EXISTS team_tokens (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  team_id      uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  bot_user_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         text NOT NULL,
  -- the first characters after jt_, to tell tokens apart; the token itself is kept only as its SHA-256
  prefix       text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  scope        text NOT NULL CHECK (scope IN ('read', 'write', 'admin')),
  created_by   bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz,
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS team_tokens_team ON team_tokens (team_id);
