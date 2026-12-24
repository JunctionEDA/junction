-- Sync with any git host over SSH or HTTPS (src/git_remote.rs; forum request "git over SSH / any host"):
-- GitLab, Gitea, Bitbucket, a self-hosted server.  One remote per project, beside (not instead of) the GitHub link.
CREATE TABLE project_git_remotes (
    project_id  UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    url         TEXT NOT NULL,
    branch      TEXT NOT NULL,
    -- Folder inside the repository holding the project ('' = the root).
    subdir      TEXT NOT NULL DEFAULT '',
    -- 'ssh' (a deploy key the server made), 'https' (user name + access token) or 'none' (public, pull only).
    auth        TEXT NOT NULL,
    -- The deploy key: the private half AES-GCM sealed like GitHub tokens, the public half to add on the host.
    ssh_private BYTEA,
    ssh_public  TEXT,
    -- The host keys seen on the first connection, pinned from then on.
    known_hosts TEXT,
    https_user  TEXT,
    https_token BYTEA,
    linked_by   BIGINT REFERENCES users(id) ON DELETE SET NULL,
    -- The commit the project was last brought level with.
    base_commit TEXT,
    synced_at   TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Each file's git blob id the last time the two sides agreed on it (the common ancestor).
CREATE TABLE project_git_remote_files (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path       TEXT NOT NULL,
    blob_sha   TEXT NOT NULL,
    PRIMARY KEY (project_id, path)
);
