-- Contact details and link notes stay out of shared property JSON and property history.
CREATE TABLE contacts (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL CHECK(length(name) <= 200),
  mailing_address TEXT NOT NULL CHECK(length(mailing_address) <= 1000),
  normalized_name TEXT NOT NULL,
  normalized_mailing_address TEXT NOT NULL,
  phones TEXT NOT NULL CHECK(json_valid(phones) AND json_type(phones) = 'array' AND json_array_length(phones) <= 10),
  emails TEXT NOT NULL CHECK(json_valid(emails) AND json_type(emails) = 'array' AND json_array_length(emails) <= 10),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(id, owner_id)
);
CREATE INDEX contacts_owner_match ON contacts(owner_id, normalized_name, normalized_mailing_address);
CREATE TRIGGER contacts_owner_immutable BEFORE UPDATE OF owner_id ON contacts
WHEN NEW.owner_id != OLD.owner_id
BEGIN SELECT RAISE(ABORT, 'immutable contact owner'); END;

CREATE TABLE property_contacts (
  property_id TEXT NOT NULL REFERENCES properties(id),
  contact_id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  relationship TEXT NOT NULL CHECK(relationship IN ('owner','seller','buyer','heir','contractor','licensee','other')),
  notes TEXT NOT NULL CHECK(length(notes) <= 5000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(property_id, contact_id),
  FOREIGN KEY(contact_id, owner_id) REFERENCES contacts(id, owner_id)
);
CREATE INDEX property_contacts_owner ON property_contacts(owner_id, property_id);
-- Check property authorization inside the parent's batch, after the property row is created.
CREATE TRIGGER property_contacts_access BEFORE INSERT ON property_contacts
WHEN NOT EXISTS (
  SELECT 1 FROM properties p WHERE p.id = NEW.property_id AND (
    p.owner_id = NEW.owner_id OR EXISTS (
      SELECT 1 FROM property_members m
      WHERE m.property_id = p.id AND m.user_id = NEW.owner_id AND m.role = 'editor'
    )
  )
)
BEGIN SELECT RAISE(ABORT, 'property contact access denied'); END;
CREATE TRIGGER property_contacts_identity_immutable BEFORE UPDATE ON property_contacts
WHEN NEW.property_id != OLD.property_id OR NEW.contact_id != OLD.contact_id OR NEW.owner_id != OLD.owner_id
BEGIN SELECT RAISE(ABORT, 'immutable property contact identity'); END;
