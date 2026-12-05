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
  storage_scope TEXT NOT NULL CHECK(length(storage_scope) BETWEEN 1 AND 300),
  r2_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL CHECK(size BETWEEN 1 AND 5242880),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  verified_address TEXT NOT NULL,
  created_at TEXT NOT NULL,
  verified_at TEXT NOT NULL
);
CREATE INDEX property_documents_match ON property_documents(property_id,owner_id,storage_scope,verified_address);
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
-- AI jobs read the authoritative stage column; migrated rows have no $.stage in data.
DROP TRIGGER ai_creation_rule;
CREATE TRIGGER ai_creation_rule AFTER INSERT ON properties BEGIN
  INSERT INTO ai_rules(property_id,owner_id,rule_json,updated_by)
  SELECT NEW.id,NEW.owner_id,p.default_ai_rule,NEW.creator_id FROM preferences p
  WHERE p.owner_id=NEW.owner_id AND p.default_ai_rule IS NOT NULL;
  INSERT OR IGNORE INTO ai_jobs(id,property_id,owner_id,fields,payload,trigger,event_key,requested_by,updated_by)
  SELECT lower(hex(randomblob(16))),NEW.id,NEW.owner_id,json_extract(p.default_ai_rule,'$.fields'),json_set(NEW.data,'$.stage',NEW.stage),
    'creation','creation:' || NEW.id,NEW.creator_id,NEW.creator_id
  FROM preferences p WHERE p.owner_id=NEW.owner_id AND json_extract(p.default_ai_rule,'$.enabled')=1
    AND EXISTS(SELECT 1 FROM json_each(p.default_ai_rule,'$.triggers') WHERE value='creation');
END;
DROP TRIGGER ai_property_change;
CREATE TRIGGER ai_property_change AFTER UPDATE ON properties BEGIN
  INSERT OR IGNORE INTO ai_jobs(id,property_id,owner_id,fields,payload,trigger,event_key,requested_by,updated_by)
  SELECT lower(hex(randomblob(16))),NEW.id,NEW.owner_id,json_extract(r.rule_json,'$.fields'),json_set(NEW.data,'$.stage',NEW.stage),
    'field_change','change:' || NEW.id || ':' || NEW.version,NEW.updated_by,NEW.updated_by
  FROM ai_rules r WHERE r.property_id=NEW.id AND json_extract(r.rule_json,'$.enabled')=1
    AND EXISTS(SELECT 1 FROM json_each(r.rule_json,'$.triggers') WHERE value='field_change')
    AND EXISTS(SELECT 1 FROM json_each(r.rule_json,'$.watchedFields') f
      WHERE json_extract(json_set(OLD.data,'$.stage',OLD.stage),'$.' || f.value) IS NOT json_extract(json_set(NEW.data,'$.stage',NEW.stage),'$.' || f.value));
END;
DROP TRIGGER ai_reminder_delivery;
CREATE TRIGGER ai_reminder_delivery AFTER UPDATE OF state ON reminders
WHEN NEW.state='delivered' AND OLD.state='scheduled' BEGIN
  INSERT OR IGNORE INTO ai_jobs(id,property_id,owner_id,fields,payload,trigger,event_key,requested_by,updated_by)
  SELECT lower(hex(randomblob(16))),NEW.property_id,NEW.owner_id,json_extract(r.rule_json,'$.fields'),json_set(p.data,'$.stage',p.stage),
    'reminder','reminder:' || NEW.id,NEW.updated_by,NEW.updated_by
  FROM ai_rules r JOIN properties p ON p.id=r.property_id
  WHERE r.property_id=NEW.property_id AND json_extract(r.rule_json,'$.enabled')=1
    AND EXISTS(SELECT 1 FROM json_each(r.rule_json,'$.triggers') WHERE value='reminder');
END;
