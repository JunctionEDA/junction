-- What a person makes once in Mechanical CAD and uses again in any project (src/cad_presets.rs): drawing templates
-- (a title block, a border and an arrangement of views), sheet metal rules.  `kind` says which one it is and `data`
-- is the JSON the app wrote.  A preset is its owner's alone, or shared with one team: the team's members use it,
-- its owner changes it.
CREATE TABLE cad_presets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id     UUID REFERENCES teams(id) ON DELETE SET NULL,
    kind        TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    data        JSONB NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- one of a name for each person and kind, whatever its letters' case
CREATE UNIQUE INDEX cad_presets_name ON cad_presets (owner_id, kind, lower(name));
CREATE INDEX cad_presets_team ON cad_presets (team_id, kind) WHERE team_id IS NOT NULL;
