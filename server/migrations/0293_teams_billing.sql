-- Teams and the hosted Team plan (enterprise plan, phase 1).  A team owns projects; its
-- members get a role on every team project.  Billing rows mirror Stripe; entitlements are
-- read from here, never from Stripe at request time.

CREATE TABLE teams (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name          TEXT NOT NULL,
    slug          TEXT NOT NULL UNIQUE,
    created_by    BIGINT REFERENCES users(id) ON DELETE SET NULL,
    -- 'free' until a subscription makes it 'team'; 'team' is also granted by hand (education, open hardware)
    plan          TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'team')),
    plan_note     TEXT NOT NULL DEFAULT '',
    -- the role a member gets on a team project they hold no direct role on
    member_role   TEXT NOT NULL DEFAULT 'editor' CHECK (member_role IN ('viewer', 'commenter', 'editor')),
    -- e-mail domain whose verified addresses may join without an invite (empty = off)
    join_domain   TEXT NOT NULL DEFAULT '',
    extra_credits BIGINT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at    TIMESTAMPTZ
);

CREATE TABLE team_members (
    team_id   UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role      TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'guest')),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (team_id, user_id)
);
CREATE INDEX team_members_user ON team_members (user_id);

CREATE TABLE team_invites (
    token       TEXT PRIMARY KEY,
    team_id     UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    invitee     TEXT NOT NULL DEFAULT '',   -- a GitHub login or e-mail it is meant for; empty = anyone with the link
    role        TEXT NOT NULL CHECK (role IN ('admin', 'member', 'guest')),
    created_by  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ NOT NULL DEFAULT now() + interval '14 days',
    accepted_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
    revoked_at  TIMESTAMPTZ
);
CREATE INDEX team_invites_team ON team_invites (team_id);

ALTER TABLE projects ADD COLUMN team_id UUID REFERENCES teams(id) ON DELETE SET NULL;
CREATE INDEX projects_team ON projects (team_id) WHERE team_id IS NOT NULL;

CREATE TABLE subscriptions (
    team_id              UUID PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
    provider             TEXT NOT NULL DEFAULT 'stripe',
    customer_id          TEXT NOT NULL,
    subscription_id      TEXT,
    item_id              TEXT,
    status               TEXT NOT NULL DEFAULT 'incomplete',
    billing_interval     TEXT NOT NULL DEFAULT 'year' CHECK (billing_interval IN ('month', 'year')),
    seats                INTEGER NOT NULL DEFAULT 1,
    current_period_end   TIMESTAMPTZ,
    cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
    past_due_since       TIMESTAMPTZ,
    trial_end            TIMESTAMPTZ,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX subscriptions_customer ON subscriptions (provider, customer_id);

-- Webhook events already applied (providers deliver at least once).
CREATE TABLE billing_events (
    id          TEXT PRIMARY KEY,
    kind        TEXT NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Server compute used, in credits (1 credit is about a cent of list price), per account or team.
CREATE TABLE compute_usage (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
    team_id    UUID REFERENCES teams(id) ON DELETE CASCADE,
    project_id UUID,
    kind       TEXT NOT NULL,          -- autoroute, run_python, em, spice, ...
    credits    INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX compute_usage_user ON compute_usage (user_id, created_at);
CREATE INDEX compute_usage_team ON compute_usage (team_id, created_at);

-- What people did in a team, for the team's audit view (30 days on Team; the enterprise
-- service keeps its own, longer log).
CREATE TABLE team_audit (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    team_id    UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    actor_id   BIGINT REFERENCES users(id) ON DELETE SET NULL,
    action     TEXT NOT NULL,
    target     TEXT NOT NULL DEFAULT '',
    meta       JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX team_audit_team ON team_audit (team_id, created_at DESC);
