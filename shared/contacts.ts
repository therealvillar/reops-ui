export const CONTACT_RELATIONSHIPS = ['owner', 'seller', 'buyer', 'heir', 'contractor', 'licensee', 'other'] as const
export type ContactRelationship = typeof CONTACT_RELATIONSHIPS[number]

export const CONTACT_LIMITS = {
  contacts: 20, phones: 10, emails: 10, name: 200, mailingAddress: 1000, phone: 80, email: 254, notes: 5000, existingId: 100,
} as const

interface ContactLinkDraft {
  relationship: ContactRelationship
  notes: string
}
export type ContactDraft = ContactLinkDraft & ({
  existingId?: never
  name: string
  mailingAddress: string
  phones: string[]
  emails: string[]
} | {
  existingId: string
  name?: never
  mailingAddress?: never
  phones?: never
  emails?: never
})

export interface Contact {
  id: string
  name: string
  mailingAddress: string
  phones: string[]
  emails: string[]
  createdAt: string
}
export interface PropertyContact extends Contact {
  propertyId: string
  relationship: ContactRelationship
  notes: string
  linkedAt: string
}

export function normalizeContactText(value: string): string {
  // Fold typographic variants, not meaningful apostrophes, hyphens, slashes, decimals, or unit markers.
  return value.normalize('NFKC').toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/,/g, ' ')
    .replace(/(\p{L})\.(?=\s|$)/gu, '$1')
    .replace(/\s+/g, ' ').trim()
}

export function contactMatchKey(name: string, mailingAddress: string): { name: string; mailingAddress: string } | null {
  const key = { name: normalizeContactText(name), mailingAddress: normalizeContactText(mailingAddress) }
  return [key.name, key.mailingAddress].every(value => /[\p{L}\p{N}]/u.test(value)) ? key : null
}

export function contactsMatch(left: Pick<Contact, 'name' | 'mailingAddress'>, right: Pick<Contact, 'name' | 'mailingAddress'>): boolean {
  const a = contactMatchKey(left.name, left.mailingAddress), b = contactMatchKey(right.name, right.mailingAddress)
  return a !== null && b !== null && a.name === b.name && a.mailingAddress === b.mailingAddress
}
