import { CONTACT_LIMITS, CONTACT_RELATIONSHIPS, contactMatchKey, normalizeContactText } from '../shared/contacts'
import type { Contact, ContactDraft, ContactRelationship, PropertyContact } from '../shared/contacts'
import { workspaceRoster } from './access'
import { assert, keys, object, text } from './validation'

function contactText(value: unknown, label: string, max: number, allowEmpty = false): string {
  const result = text(value, label, max, allowEmpty).trim()
  assert(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(result), `Invalid ${label}`)
  return result
}

function channels(value: unknown, kind: 'phones' | 'emails'): string[] {
  assert(Array.isArray(value) && value.length <= CONTACT_LIMITS[kind], `Invalid contact ${kind}`)
  return Array.from(value, item => {
    const result = contactText(item, `contact ${kind}`, kind === 'phones' ? CONTACT_LIMITS.phone : CONTACT_LIMITS.email)
    assert(!/\s/.test(result) || kind === 'phones', 'Invalid contact email')
    assert(!/[\r\n\t]/.test(result), `Invalid contact ${kind}`)
    if (kind === 'emails') {
      const [local, domain] = result.split('@')
      assert(/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(result) &&
        local.length <= 64 && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..') &&
        domain.split('.').every(label => label.length <= 63), 'Invalid contact email')
    } else assert(/\p{Nd}/u.test(result), 'Invalid contact phone')
    return result
  })
}

/** Omission means no contacts; partial new contacts are allowed, but an entirely empty contact is not. */
export function validateContacts(input: unknown): ContactDraft[] {
  if (input === undefined) return []
  assert(Array.isArray(input) && input.length <= CONTACT_LIMITS.contacts, 'Invalid contacts')
  const existing = new Set<string>()
  return Array.from(input, value => {
    const draft = object(value), reuse = Object.hasOwn(draft, 'existingId')
    keys(draft, reuse ? ['existingId', 'relationship', 'notes'] : ['name', 'mailingAddress', 'phones', 'emails', 'relationship', 'notes'])
    const relationship = draft.relationship === undefined ? 'other' : draft.relationship
    assert(typeof relationship === 'string' && CONTACT_RELATIONSHIPS.includes(relationship as ContactRelationship), 'Invalid contact relationship')
    const link = { relationship: relationship as ContactRelationship,
      notes: contactText(draft.notes === undefined ? '' : draft.notes, 'contact notes', CONTACT_LIMITS.notes, true) }
    if (reuse) {
      const existingId = contactText(draft.existingId, 'existing contact ID', CONTACT_LIMITS.existingId)
      assert(!existing.has(existingId), 'Duplicate existing contact')
      existing.add(existingId)
      return { existingId, ...link }
    }
    const name = contactText(draft.name === undefined ? '' : draft.name, 'contact name', CONTACT_LIMITS.name, true)
    const mailingAddress = contactText(draft.mailingAddress === undefined ? '' : draft.mailingAddress, 'contact mailing address', CONTACT_LIMITS.mailingAddress, true)
    const phones = channels(draft.phones === undefined ? [] : draft.phones, 'phones')
    const emails = channels(draft.emails === undefined ? [] : draft.emails, 'emails')
    assert(name || mailingAddress || phones.length || emails.length, 'Provide a contact name, mailing address, phone, or email')
    return { name, mailingAddress, phones, emails, ...link }
  })
}

type ContactRow = Omit<Contact, 'phones' | 'emails'> & { phones: string; emails: string }
const contactColumns = 'c.id,c.name,c.mailing_address AS mailingAddress,c.phones,c.emails,c.created_at AS createdAt'
function contactModel(row: ContactRow): Contact {
  return { id: row.id, name: row.name, mailingAddress: row.mailingAddress,
    phones: JSON.parse(row.phones), emails: JSON.parse(row.emails), createdAt: row.createdAt }
}

/** Suggestions only: callers must explicitly choose existingId or create a separate contact. */
export async function findContactMatches(db: D1Database, userId: string, name: string, mailingAddress: string): Promise<Contact[]> {
  text(userId, 'user ID', 500)
  const key = contactMatchKey(contactText(name, 'contact name', CONTACT_LIMITS.name, true),
    contactText(mailingAddress, 'contact mailing address', CONTACT_LIMITS.mailingAddress, true))
  if (!key) return []
  const rows = await db.prepare(`SELECT ${contactColumns} FROM contacts c WHERE c.owner_id=? AND c.normalized_name=? AND c.normalized_mailing_address=? ORDER BY c.created_at,c.id`)
    .bind(userId, key.name, key.mailingAddress).all<ContactRow>()
  return rows.results.map(contactModel)
}

/** Reads ownership only; append these statements AFTER the property INSERT in one db.batch(). Never updates existing contacts. */
export async function contactInsertStatements(db: D1Database, userId: string, propertyId: string, drafts: ContactDraft[]): Promise<D1PreparedStatement[]> {
  text(userId, 'user ID', 500); text(propertyId, 'property ID', 300)
  const validated = validateContacts(drafts)
  const existingIds = validated.flatMap(draft => draft.existingId === undefined ? [] : [draft.existingId])
  if (existingIds.length) {
    const owned = await db.prepare(`SELECT id FROM contacts WHERE owner_id=? AND id IN (${existingIds.map(() => '?').join(',')})`)
      .bind(userId, ...existingIds).all<{ id: string }>()
    assert(owned.results.length === existingIds.length, 'Contact not found', 404)
  }
  const statements: D1PreparedStatement[] = [], now = new Date().toISOString()
  for (const draft of validated) {
    const contactId = draft.existingId ?? crypto.randomUUID()
    if (draft.existingId === undefined) {
      statements.push(db.prepare('INSERT INTO contacts(id,owner_id,name,mailing_address,normalized_name,normalized_mailing_address,phones,emails,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .bind(contactId, userId, draft.name, draft.mailingAddress, normalizeContactText(draft.name), normalizeContactText(draft.mailingAddress),
          JSON.stringify(draft.phones), JSON.stringify(draft.emails), now))
    }
    statements.push(db.prepare('INSERT INTO property_contacts(property_id,contact_id,owner_id,relationship,notes,created_at) VALUES(?,?,?,?,?,?)')
      .bind(propertyId, contactId, userId, draft.relationship, draft.notes, now))
  }
  return statements
}

/**
 * A per-record grant never grants access to another user's private contacts or link notes. On a workspace property, links
 * made by current members of that active workspace are visible to the workspace; contact address books stay per-user.
 */
export async function propertyContacts(db: D1Database, userId: string, propertyId: string, workspaceId: string | null = null): Promise<PropertyContact[]> {
  text(userId, 'user ID', 500); text(propertyId, 'property ID', 300)
  const rows = await db.prepare(`SELECT ${contactColumns},pc.property_id AS propertyId,pc.relationship,pc.notes,pc.created_at AS linkedAt
    FROM property_contacts pc JOIN contacts c ON c.id=pc.contact_id AND c.owner_id=pc.owner_id
    JOIN properties p ON p.id=pc.property_id
    WHERE pc.property_id=?
      AND (pc.owner_id=? OR (p.workspace_id IS NOT NULL AND p.workspace_id=? AND ${workspaceRoster('p', 'pc.owner_id')}))
      AND (p.owner_id=? OR EXISTS(SELECT 1 FROM property_members m WHERE m.property_id=p.id AND m.user_id=?) OR (p.workspace_id IS NOT NULL AND p.workspace_id=?))
    ORDER BY pc.created_at,c.id`).bind(propertyId, userId, workspaceId, userId, userId, workspaceId)
    .all<ContactRow & Pick<PropertyContact, 'propertyId' | 'relationship' | 'notes' | 'linkedAt'>>()
  return rows.results.map(row => ({ ...contactModel(row), propertyId: row.propertyId, relationship: row.relationship, notes: row.notes, linkedAt: row.linkedAt }))
}
