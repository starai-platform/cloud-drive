CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name)>0),
  name_key TEXT NOT NULL UNIQUE,
  root_id TEXT NOT NULL UNIQUE REFERENCES nodes(id) DEFERRABLE INITIALLY DEFERRED,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO workspaces(id,name,name_key,root_id,created_at,updated_at)
VALUES ('default','默认空间','默认空间','root',strftime('%s','now')*1000,strftime('%s','now')*1000);

-- SQLite cannot ADD a REFERENCES column with a non-NULL default while foreign_keys=ON.
-- The equivalent existence and parent-boundary constraints are enforced by triggers.
ALTER TABLE nodes ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'default';
DROP INDEX nodes_live_name;
CREATE UNIQUE INDEX nodes_live_name ON nodes(workspace_id,parent_id,name_key) WHERE deleted_at IS NULL;
CREATE INDEX nodes_workspace_parent ON nodes(workspace_id,parent_id,deleted_at);

CREATE TRIGGER node_workspace_must_exist
BEFORE INSERT ON nodes
WHEN NOT EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT,'workspace must exist'); END;

CREATE TRIGGER node_workspace_is_immutable
BEFORE UPDATE OF workspace_id ON nodes WHEN NEW.workspace_id<>OLD.workspace_id
BEGIN SELECT RAISE(ABORT,'node workspace is immutable'); END;

CREATE TRIGGER node_parent_workspace_insert
BEFORE INSERT ON nodes WHEN NEW.id<>'root' AND NOT (
  EXISTS(SELECT 1 FROM nodes p WHERE p.id=NEW.parent_id AND p.workspace_id=NEW.workspace_id AND p.kind='folder') OR
  (NEW.parent_id='root' AND NEW.kind='folder' AND NEW.workspace_id<>'default' AND
   EXISTS(SELECT 1 FROM workspaces w WHERE w.id=NEW.workspace_id AND w.root_id=NEW.id))
)
BEGIN SELECT RAISE(ABORT,'parent must belong to the same workspace'); END;

CREATE TRIGGER node_parent_workspace_update
BEFORE UPDATE OF parent_id ON nodes WHEN NEW.id<>'root' AND NOT (
  EXISTS(SELECT 1 FROM nodes p WHERE p.id=NEW.parent_id AND p.workspace_id=NEW.workspace_id AND p.kind='folder') OR
  (NEW.parent_id='root' AND NEW.kind='folder' AND NEW.workspace_id<>'default' AND
   EXISTS(SELECT 1 FROM workspaces w WHERE w.id=NEW.workspace_id AND w.root_id=NEW.id))
)
BEGIN SELECT RAISE(ABORT,'parent must belong to the same workspace'); END;

CREATE TRIGGER workspace_root_cannot_be_changed
BEFORE UPDATE ON nodes WHEN EXISTS(SELECT 1 FROM workspaces WHERE root_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'workspace root is immutable'); END;

CREATE TRIGGER workspace_root_cannot_be_deleted
BEFORE DELETE ON nodes WHEN EXISTS(SELECT 1 FROM workspaces WHERE root_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'workspace root cannot be deleted'); END;

CREATE TRIGGER workspace_binding_is_immutable
BEFORE UPDATE OF id,root_id ON workspaces WHEN NEW.id<>OLD.id OR NEW.root_id<>OLD.root_id
BEGIN SELECT RAISE(ABORT,'workspace root binding is immutable'); END;

CREATE TRIGGER workspace_existing_root_must_match
BEFORE INSERT ON workspaces WHEN EXISTS(
  SELECT 1 FROM nodes n WHERE n.id=NEW.root_id AND (n.workspace_id<>NEW.id OR n.kind<>'folder' OR n.deleted_at IS NOT NULL)
)
BEGIN SELECT RAISE(ABORT,'workspace root must match its workspace'); END;

CREATE TRIGGER workspace_cannot_be_deleted
BEFORE DELETE ON workspaces
BEGIN SELECT RAISE(ABORT,'workspace deletion is not supported'); END;
