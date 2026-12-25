ALTER TABLE workspaces ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('public','private'));
ALTER TABLE workspaces ADD COLUMN slug TEXT NOT NULL DEFAULT '';
ALTER TABLE workspaces ADD COLUMN download_rate_limit INTEGER NOT NULL DEFAULT 0 CHECK(download_rate_limit>=0);
ALTER TABLE workspaces ADD COLUMN blocked_ips_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(blocked_ips_json) AND json_type(blocked_ips_json)='array');
ALTER TABLE workspaces ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 1 CHECK(policy_version>0);
UPDATE workspaces SET slug=CASE WHEN id='default' THEN 'default' ELSE 'space-'||id END;
CREATE UNIQUE INDEX workspaces_slug ON workspaces(slug COLLATE NOCASE);

CREATE TABLE workspace_download_tokens (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  node_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id),
  owner_auth_version INTEGER NOT NULL,
  policy_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  CHECK(expires_at>created_at)
);
CREATE INDEX workspace_download_tokens_listing ON workspace_download_tokens(workspace_id,created_at,id);
CREATE INDEX workspace_download_tokens_expiry ON workspace_download_tokens(expires_at);

CREATE TRIGGER workspace_download_token_node_scope
BEFORE INSERT ON workspace_download_tokens WHEN NEW.node_id IS NOT NULL AND NOT EXISTS
  (SELECT 1 FROM nodes WHERE id=NEW.node_id AND workspace_id=NEW.workspace_id AND kind='file' AND deleted_at IS NULL)
BEGIN SELECT RAISE(ABORT,'download token node must be a live file in its workspace'); END;

CREATE TRIGGER workspace_download_token_binding_is_immutable
BEFORE UPDATE OF workspace_id,node_id,owner_id,owner_auth_version,policy_version,token_hash ON workspace_download_tokens
BEGIN SELECT RAISE(ABORT,'download token binding is immutable'); END;
