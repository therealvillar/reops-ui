ALTER TABLE properties ADD COLUMN stage TEXT NOT NULL DEFAULT 'Working'
  CHECK(stage IN ('Working','Contracted','Pending','Closed','Dead'));
CREATE INDEX properties_stage ON properties(owner_id,stage);

ALTER TABLE reminders ADD COLUMN task_type TEXT NOT NULL DEFAULT 'Follow Up'
  CHECK(task_type IN ('Not Attempted','Attempted','Contacted','DO NOT CALL','Follow Up','Negotiating','Signed','Hibernate','Active','Dead'));
ALTER TABLE reminders ADD COLUMN task_notes TEXT NOT NULL DEFAULT '';

CREATE TABLE property_documents (
  id TEXT PRIMARY KEY,
  property_id TEXT NOT NULL REFERENCES properties(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  r2_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL CHECK(size BETWEEN 1 AND 5242880),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  verified_address TEXT NOT NULL,
  created_at TEXT NOT NULL,
  verified_at TEXT NOT NULL
);
CREATE INDEX property_documents_match ON property_documents(property_id,owner_id,verified_address);
CREATE TRIGGER documents_owner BEFORE INSERT ON property_documents
WHEN NOT EXISTS(SELECT 1 FROM properties WHERE id=NEW.property_id AND owner_id=NEW.owner_id)
BEGIN SELECT RAISE(ABORT,'document owner must own the property'); END;
CREATE TRIGGER documents_no_update BEFORE UPDATE ON property_documents BEGIN SELECT RAISE(ABORT,'immutable document verification'); END;
CREATE TRIGGER documents_no_delete BEFORE DELETE ON property_documents BEGIN SELECT RAISE(ABORT,'immutable document verification'); END;
CREATE TRIGGER documents_created_history AFTER INSERT ON property_documents BEGIN
  INSERT INTO property_history(property_id,actor_id,actor_name,actor_stamp,action,after_data)
  SELECT NEW.property_id,u.id,u.name,u.stamp,'contract_verified',
    json_object('documentId',NEW.id,'verifiedAt',NEW.verified_at)
  FROM users u WHERE u.id=NEW.owner_id;
END;

DROP TRIGGER properties_update_history;
CREATE TRIGGER properties_update_history AFTER UPDATE ON properties BEGIN
  INSERT INTO property_history(property_id,actor_id,actor_name,actor_stamp,action,before_data,after_data)
  SELECT NEW.id,u.id,u.name,u.stamp,
    CASE WHEN NEW.stage!=OLD.stage THEN 'stage_changed' ELSE 'updated' END,
    json_set(OLD.data,'$.stage',OLD.stage),json_set(NEW.data,'$.stage',NEW.stage)
  FROM users u WHERE u.id=NEW.updated_by;
END;

DROP TRIGGER reminder_created_history;
CREATE TRIGGER reminder_created_history AFTER INSERT ON reminders BEGIN
  INSERT INTO property_history(property_id,actor_id,actor_name,actor_stamp,action,after_data)
  SELECT NEW.property_id,u.id,u.name,u.stamp,'reminder_created',
    json_object('id',NEW.id,'title',NEW.title,'dueAt',NEW.due_at,'timeZone',NEW.time_zone,'state',NEW.state,'taskType',NEW.task_type,'notes',NEW.task_notes)
  FROM users u WHERE u.id=NEW.created_by;
END;
DROP TRIGGER reminder_updated_history;
CREATE TRIGGER reminder_updated_history AFTER UPDATE ON reminders BEGIN
  INSERT INTO property_history(property_id,actor_id,actor_name,actor_stamp,action,before_data,after_data)
  SELECT NEW.property_id,u.id,u.name,u.stamp,
    CASE WHEN NEW.state='delivered' AND OLD.state='scheduled' THEN 'reminder_delivered' ELSE 'reminder_updated' END,
    json_object('id',OLD.id,'title',OLD.title,'dueAt',OLD.due_at,'timeZone',OLD.time_zone,'state',OLD.state,'taskType',OLD.task_type,'notes',OLD.task_notes),
    json_object('id',NEW.id,'title',NEW.title,'dueAt',NEW.due_at,'timeZone',NEW.time_zone,'state',NEW.state,'taskType',NEW.task_type,'notes',NEW.task_notes)
  FROM users u WHERE u.id=NEW.updated_by;
END;
