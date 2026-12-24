-- Jira link (src/jira.rs): a project's issues in Jira, optionally made from a comment thread.
CREATE TABLE IF NOT EXISTS jira_links (
  project_id   uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  issue_key    text NOT NULL,
  issue_url    text NOT NULL,
  summary      text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT '',
  comment_id   bigint REFERENCES comments(id) ON DELETE SET NULL,
  created_by   bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, issue_key)
);
CREATE INDEX IF NOT EXISTS jira_links_comment_idx ON jira_links (comment_id);
