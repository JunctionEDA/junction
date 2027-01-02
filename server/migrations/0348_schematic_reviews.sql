-- A sheet edited by an agent needs a fresh inspection before board work. The
-- current revision is checked against ops and snapshots, including human edits.
CREATE TABLE mcp_schematic_reviews (
    doc_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    agent_edited BOOLEAN NOT NULL DEFAULT FALSE,
    viewed_seq BIGINT,
    viewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
    viewed_client TEXT,
    viewed_pages INTEGER[] NOT NULL DEFAULT '{}',
    inspected_seq BIGINT,
    inspection TEXT,
    inspected_at TIMESTAMPTZ
);

CREATE FUNCTION mark_schematic_for_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO mcp_schematic_reviews (doc_id, agent_edited)
        SELECT id, TRUE FROM documents WHERE id = NEW.doc_id AND doc_type = 'kicad_sch'
    ON CONFLICT (doc_id) DO UPDATE SET agent_edited = TRUE, viewed_seq = NULL, viewed_pages = '{}', inspected_seq = NULL,
        inspection = NULL, inspected_at = NULL;
    RETURN NEW;
END;
$$;
CREATE TRIGGER schematic_review_after_edit AFTER INSERT ON mcp_changes
    FOR EACH ROW EXECUTE FUNCTION mark_schematic_for_review();
-- Accepting a preview commits through the editor as the accepting user.
CREATE TRIGGER schematic_review_after_accept AFTER UPDATE OF status ON design_proposals
    FOR EACH ROW WHEN (NEW.status = 'accepted' AND OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION mark_schematic_for_review();
