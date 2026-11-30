-- The public ideas board (src/ideas.rs; forum request "a public ideas board with voting"): anyone reads it, signed-in
-- people post ideas, vote (one vote each) and comment, and the maintainers mark where each idea stands.
CREATE TABLE ideas (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    author_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
    title        TEXT NOT NULL,
    body         TEXT NOT NULL DEFAULT '',
    area         TEXT NOT NULL DEFAULT 'other',
    -- open, planned, started, done, declined or duplicate
    status       TEXT NOT NULL DEFAULT 'open',
    status_note  TEXT NOT NULL DEFAULT '',
    duplicate_of UUID REFERENCES ideas(id) ON DELETE SET NULL,
    votes        INTEGER NOT NULL DEFAULT 0,
    comments     INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ideas_votes ON ideas (votes DESC, created_at DESC);

CREATE TABLE idea_votes (
    idea_id    UUID NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (idea_id, user_id)
);

CREATE TABLE idea_comments (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idea_id    UUID NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
    author_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    body       TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idea_comments_idea ON idea_comments (idea_id, created_at);
