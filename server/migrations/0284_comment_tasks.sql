-- Comment tasks (Altium's Tasks): a thread's first comment can be a task with an assignee (a person with access to
-- the project), a state (todo, in_progress, done) and a due date.  A done task resolves its thread.
ALTER TABLE comments ADD COLUMN IF NOT EXISTS assignee_id BIGINT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE comments ADD COLUMN IF NOT EXISTS task_state TEXT;
ALTER TABLE comments ADD COLUMN IF NOT EXISTS due_on DATE;
CREATE INDEX IF NOT EXISTS comments_assignee_idx ON comments (assignee_id) WHERE assignee_id IS NOT NULL;
