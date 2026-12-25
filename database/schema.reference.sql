-- Design reference only. Implement versioned migrations before production use.
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','maintainer','viewer')),
  auth_version INTEGER NOT NULL DEFAULT 1 CHECK (auth_version > 0),
  disabled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  auth_version INTEGER NOT NULL,
  csrf_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  display_prefix TEXT NOT NULL,
  label TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
  prefixes_json TEXT NOT NULL CHECK (json_valid(prefixes_json)),
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  sha512_base64 TEXT,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  storage_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready','gc_pending')),
  created_at INTEGER NOT NULL,
  gc_after INTEGER
);

CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES nodes(id),
  kind TEXT NOT NULL CHECK (kind IN ('file','folder')),
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  blob_sha256 TEXT REFERENCES blobs(sha256),
  media_type TEXT,
  created_by TEXT REFERENCES users(id),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  trash_group TEXT,
  CHECK ((kind='file' AND blob_sha256 IS NOT NULL) OR (kind='folder' AND blob_sha256 IS NULL)),
  CHECK ((id='root' AND parent_id IS NULL AND kind='folder' AND name='') OR
         (id<>'root' AND parent_id IS NOT NULL AND length(name)>0)),
  CHECK (parent_id IS NULL OR parent_id<>id)
);
CREATE UNIQUE INDEX nodes_live_name ON nodes(parent_id,name_key) WHERE deleted_at IS NULL;
CREATE INDEX nodes_blob ON nodes(blob_sha256);
CREATE INDEX nodes_trash ON nodes(deleted_at,trash_group);
INSERT INTO nodes(id,parent_id,kind,name,name_key,created_at,updated_at)
VALUES ('root',NULL,'folder','','',0,0);

CREATE TABLE upload_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  api_token_id TEXT REFERENCES api_tokens(id),
  state TEXT NOT NULL CHECK (state IN ('created','uploading','assembling','verifying','completed','failed','cancelled','expired')),
  target_json TEXT NOT NULL CHECK (json_valid(target_json)),
  expected_size INTEGER NOT NULL CHECK (expected_size BETWEEN 0 AND 8589934592),
  expected_sha256 TEXT CHECK (expected_sha256 IS NULL OR (length(expected_sha256)=64 AND expected_sha256 NOT GLOB '*[^0-9a-f]*')),
  chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
  part_count INTEGER NOT NULL CHECK (part_count >= 0),
  reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= 0),
  receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX uploads_expiry ON upload_sessions(state,expires_at);

CREATE TABLE upload_parts (
  session_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  part_index INTEGER NOT NULL CHECK (part_index >= 0),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL CHECK (length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  storage_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(session_id,part_index)
);

CREATE TABLE public_assets (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  blob_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
  node_id TEXT REFERENCES nodes(id),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  state TEXT NOT NULL CHECK (state IN ('ready','retired')),
  protected_until INTEGER,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  retired_at INTEGER
);
CREATE INDEX assets_blob ON public_assets(blob_sha256);

CREATE TABLE release_batches (
  id TEXT PRIMARY KEY,
  external_revision TEXT,
  target_json TEXT NOT NULL CHECK (json_valid(target_json)),
  state TEXT NOT NULL CHECK (state IN ('draft','validating','ready','failed','archived')),
  protected INTEGER NOT NULL DEFAULT 1 CHECK (protected IN (0,1)),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE release_items (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES release_batches(id),
  object_key TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ui-full','ui-delta','installer','app-zip','blockmap','manual-installer','historical-blockmap')),
  required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0,1)),
  expected_size INTEGER NOT NULL CHECK (expected_size > 0),
  expected_sha256 TEXT,
  expected_sha512 TEXT,
  asset_id TEXT REFERENCES public_assets(id),
  UNIQUE(batch_id,object_key)
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('assemble','verify','backup','gc','reconcile','bulk-file-operation')),
  state TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  idempotency_key TEXT UNIQUE,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  error_code TEXT,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX jobs_runnable ON jobs(state,lease_until,created_at);

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY,
  actor_id TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','token','system','anonymous')),
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  result TEXT NOT NULL CHECK (result IN ('success','failure','denied')),
  request_id TEXT NOT NULL,
  ip TEXT,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_time ON audit_events(created_at,id);

CREATE TABLE download_aggregates (
  hour_utc TEXT NOT NULL,
  origin TEXT NOT NULL,
  object_key TEXT NOT NULL,
  method TEXT NOT NULL,
  status INTEGER NOT NULL,
  traffic_class TEXT NOT NULL DEFAULT 'unknown',
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  body_bytes INTEGER NOT NULL DEFAULT 0 CHECK (body_bytes >= 0),
  total_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  PRIMARY KEY(hour_utc,origin,object_key,method,status,traffic_class)
);

CREATE TABLE log_cursors (
  source TEXT PRIMARY KEY,
  device TEXT NOT NULL,
  inode TEXT NOT NULL,
  offset_bytes INTEGER NOT NULL CHECK (offset_bytes >= 0),
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE idempotency_records (
  actor_id TEXT NOT NULL,
  route TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','completed','failed')),
  receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(actor_id,route,idempotency_key)
);
CREATE INDEX idempotency_expiry ON idempotency_records(expires_at);

CREATE TRIGGER public_asset_binding_is_immutable
BEFORE UPDATE OF object_key,blob_sha256,size_bytes ON public_assets
WHEN NEW.object_key<>OLD.object_key OR NEW.blob_sha256<>OLD.blob_sha256 OR NEW.size_bytes<>OLD.size_bytes
BEGIN
  SELECT RAISE(ABORT,'public asset binding is immutable');
END;

CREATE TRIGGER public_asset_tombstone_is_permanent
BEFORE DELETE ON public_assets
BEGIN
  SELECT RAISE(ABORT,'public asset tombstone must be retained');
END;

CREATE TRIGGER blob_identity_is_immutable
BEFORE UPDATE OF sha256,size_bytes,storage_key ON blobs
WHEN NEW.sha256<>OLD.sha256 OR NEW.size_bytes<>OLD.size_bytes OR NEW.storage_key<>OLD.storage_key
BEGIN
  SELECT RAISE(ABORT,'blob identity is immutable');
END;

CREATE TRIGGER root_cannot_be_deleted
BEFORE DELETE ON nodes WHEN OLD.id='root'
BEGIN
  SELECT RAISE(ABORT,'root cannot be deleted');
END;

CREATE TRIGGER root_cannot_be_changed
BEFORE UPDATE ON nodes
WHEN OLD.id='root' AND (NEW.id<>'root' OR NEW.parent_id IS NOT NULL OR NEW.kind<>'folder' OR
                       NEW.name<>'' OR NEW.name_key<>'' OR NEW.deleted_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT,'root cannot be changed');
END;

-- API token owner version: migration 002_token_auth_version.sql
ALTER TABLE api_tokens ADD COLUMN owner_auth_version INTEGER NOT NULL DEFAULT 1;

-- Workspace extension: migration 003_workspaces.sql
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

-- Workspace download policies: migration 004_workspace_downloads.sql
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
