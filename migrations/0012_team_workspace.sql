-- Team workspace structure only. This migration creates no workspace, so access is unchanged until an
-- operator runs the separately approved ops/team-workspace/enable.sql and backfill.sql scripts.
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
  access_issuer TEXT NOT NULL CHECK(access_issuer LIKE 'https://%'),
  access_aud TEXT NOT NULL CHECK(length(access_aud) BETWEEN 1 AND 300),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(access_issuer, access_aud)
);
-- The roster records identities admitted by the bound Access application; background jobs use it in place of a request context.
CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(workspace_id, user_id)
);
CREATE INDEX workspace_members_user ON workspace_members(user_id, workspace_id);

-- A null workspace keeps the existing owner and property-member visibility.
ALTER TABLE properties ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
CREATE INDEX properties_workspace ON properties(workspace_id, stage);
CREATE TRIGGER properties_workspace_immutable BEFORE UPDATE OF workspace_id ON properties
WHEN OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NOT NULL AND NEW.workspace_id != OLD.workspace_id
BEGIN SELECT RAISE(ABORT, 'a property cannot move between workspaces'); END;

INSERT OR IGNORE INTO users(id,name,stamp) VALUES('system:workspace','Team Workspace','SYSTEM-WORKSPACE');
-- Sharing a property is recorded as an operator action, not as an edit by the property's last editor.
DROP TRIGGER properties_update_history;
CREATE TRIGGER properties_update_history AFTER UPDATE OF owner_id,bin_id,creator_id,created_at,updated_by,updated_at,version,data,stage ON properties BEGIN
  INSERT INTO property_history(property_id,actor_id,actor_name,actor_stamp,action,before_data,after_data)
  SELECT NEW.id,u.id,u.name,u.stamp,
    CASE WHEN NEW.stage!=OLD.stage THEN 'stage_changed' ELSE 'updated' END,
    json_set(OLD.data,'$.stage',OLD.stage),json_set(NEW.data,'$.stage',NEW.stage)
  FROM users u WHERE u.id=NEW.updated_by;
END;
CREATE TRIGGER properties_workspace_history AFTER UPDATE OF workspace_id ON properties
WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN
  INSERT INTO property_history(property_id,actor_id,actor_name,actor_stamp,action,before_data,after_data)
  SELECT NEW.id,u.id,u.name,u.stamp,
    CASE WHEN NEW.workspace_id IS NULL THEN 'workspace_unshared' ELSE 'workspace_shared' END,
    json_object('workspaceId',OLD.workspace_id),json_object('workspaceId',NEW.workspace_id)
  FROM users u WHERE u.id='system:workspace';
END;

-- Documents still belong to the property owner for the Contracted gate; uploaded_by records who uploaded them.
ALTER TABLE property_documents ADD COLUMN uploaded_by TEXT REFERENCES users(id);
CREATE TRIGGER documents_uploader BEFORE INSERT ON property_documents
WHEN NEW.uploaded_by IS NOT NULL AND NOT EXISTS(SELECT 1 FROM properties p WHERE p.id=NEW.property_id AND (
  p.owner_id=NEW.uploaded_by OR EXISTS(SELECT 1 FROM workspace_members wm JOIN workspaces w ON w.id=wm.workspace_id
    WHERE wm.workspace_id=p.workspace_id AND wm.user_id=NEW.uploaded_by AND w.active=1)))
BEGIN SELECT RAISE(ABORT,'document uploader must own the property or belong to its workspace'); END;
DROP TRIGGER documents_created_history;
CREATE TRIGGER documents_created_history AFTER INSERT ON property_documents BEGIN
  INSERT INTO property_history(property_id,actor_id,actor_name,actor_stamp,action,after_data)
  SELECT NEW.property_id,u.id,u.name,u.stamp,'contract_verified',
    json_object('documentId',NEW.id,'verifiedAt',NEW.verified_at)
  FROM users u WHERE u.id=COALESCE(NEW.uploaded_by,NEW.owner_id);
END;

-- Reminder creators keep receiving their notifications while they still belong to the property's active workspace.
DROP TRIGGER reminder_deliver_notification;
CREATE TRIGGER reminder_deliver_notification AFTER UPDATE OF state ON reminders
WHEN NEW.state='delivered' AND OLD.state='scheduled'
  AND EXISTS(SELECT 1 FROM properties p WHERE p.id=NEW.property_id
    AND (p.owner_id=NEW.owner_id OR EXISTS(
      SELECT 1 FROM property_members m WHERE m.property_id=p.id AND m.user_id=NEW.owner_id)
    OR EXISTS(SELECT 1 FROM workspace_members wm JOIN workspaces w ON w.id=wm.workspace_id
      WHERE wm.workspace_id=p.workspace_id AND wm.user_id=NEW.owner_id AND w.active=1)))
BEGIN
  INSERT OR IGNORE INTO notifications(id,owner_id,property_id,reminder_id,title)
  VALUES(lower(hex(randomblob(16))),NEW.owner_id,NEW.property_id,NEW.id,NEW.title);
END;
