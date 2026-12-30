-- Which documents name which (src/doc_refs.rs): a part studio its Derived sources and its board, an assembly the
-- part studios of its instances, whatever project they are in.  `seq` is the point of the other document's history
-- it is held to (-1: it follows that document as it changes), and pruning keeps those points.  `at` is the point of
-- the naming document's own history this was read at (0: as it is now): a version somebody kept, or one that
-- something else is held to, still needs what it named then.  `weak`: it only says where something was made.
CREATE TABLE doc_refs (
    doc_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    at     BIGINT NOT NULL DEFAULT 0,
    to_doc UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    seq    BIGINT NOT NULL DEFAULT -1,
    weak   BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (doc_id, at, to_doc, seq)
);
CREATE INDEX doc_refs_to_doc ON doc_refs (to_doc, seq);
-- how far `documents` has been read for it
ALTER TABLE documents ADD COLUMN refs_seq BIGINT;
