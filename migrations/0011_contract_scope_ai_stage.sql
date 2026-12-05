-- 0010 is applied in production; these follow-up changes must stay additive.
-- Documents uploaded before scoping cannot be attributed to a bucket, so they match no deployment scope.
ALTER TABLE property_documents ADD COLUMN storage_scope TEXT NOT NULL DEFAULT 'unscoped'
  CHECK(length(storage_scope) BETWEEN 1 AND 300);
DROP INDEX property_documents_match;
CREATE INDEX property_documents_match ON property_documents(property_id,owner_id,storage_scope,verified_address);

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
