import { CONTACT_LIMITS, contactsMatch, type ContactDraft } from '../shared/contacts'
import type { Property, PropertyResearch } from '../shared/types'
import { researchLabels } from '../shared/research-data'
import { isMoneyField, parseCurrency } from '../shared/currency'

export interface PropertyPrefill {
  researched?: boolean
  enteredAddress: string
  addressToken?: string
  attributes: Property['attributes']
  contacts: ContactDraft[]
}

export function researchPrefill(result: PropertyResearch, addressToken?: string): PropertyPrefill {
  const data = result.assessment.data ?? {}
  const string = (key: string) => data[key] == null ? '' : String(data[key])
  const mailing = [...new Set(['mailing_care_of', 'mailing_address_1', 'mailing_address_2', 'mailing_street', 'mailing_city_state', 'mailing_zip']
    .map(string).map(value => value.trim()).filter(Boolean))].join(', ')
  const attributes: Property['attributes'] = { 'Research retrieved': result.area.fetchedAt }
  const mappings: Record<string, string> = { parcel_number: 'OPA account', owner_1: 'Owner 1', owner_2: 'Owner 2',
    sale_date: 'Last sold date', sale_price: 'Last sold price', total_livable_area: 'Living area sq ft',
    total_area: 'Lot area sq ft', frontage: 'Frontage ft', depth: 'Depth ft', zoning: 'Zoning',
    building_code_description: 'Property type', category_code_description: 'Existing use', market_value: 'OPA assessment' }
  for (const [key, name] of Object.entries(mappings)) if (data[key] != null && data[key] !== '') {
    const value = data[key]
    const amount = isMoneyField(key) && typeof value === 'string' ? parseCurrency(value, true) : NaN
    attributes[name] = Number.isFinite(amount) ? amount : value
  }
  if (mailing) attributes['Tax mailing address'] = mailing.slice(0, 2000)
  const contacts: ContactDraft[] = []
  const add = (name: string, address: string, relationship: 'owner' | 'seller' | 'buyer' | 'contractor' | 'licensee', notes: string) => {
    name = name.trim().slice(0, CONTACT_LIMITS.name); address = address.trim().slice(0, CONTACT_LIMITS.mailingAddress)
    if (!name || contacts.length >= CONTACT_LIMITS.contacts) return
    const existing = contacts.find(contact => contact.existingId === undefined && (contactsMatch(contact, { name, mailingAddress: address }) ||
      contact.name === name && contact.mailingAddress === address))
    if (existing) { existing.notes = `${existing.notes}\n${relationship[0].toUpperCase()}${relationship.slice(1)}: ${notes}`.slice(0, CONTACT_LIMITS.notes); return }
    contacts.push({ name, mailingAddress: address, phones: [], emails: [], relationship, notes })
  }
  add(string('owner_1'), mailing, 'owner', 'OPA owner 1. Verify current ownership and mailing address.')
  add(string('owner_2'), mailing, 'owner', 'OPA owner 2. Verify current ownership and mailing address.')
  for (const source of result.subjectSources ?? []) {
    if (!source.kind || source.status !== 'ok') continue
    const short = source.records.slice(0, 8).map(record => {
      const parts = [record.document_type, record.recording_date, record.permittype, record.typeofwork, record.approvedscopeofwork,
        record.permitissuedate, record.permitcompleteddate, record.status, record.violationcodetitle, record.violationstatus,
        record.licensetype, record.licensestatus, record.expirationdate].filter(value => value != null && value !== '')
      return parts.join(' | ')
    }).filter(Boolean)
    attributes[`${researchLabels[source.kind]} summary`] = (`${source.records.length}${source.limited ? '+' : ''} returned. ${short.join('; ')}`).slice(0, 2000)
    for (const record of source.records) {
      const text = (key: string) => record[key] == null ? '' : String(record[key])
      if (source.kind === 'deeds') {
        add(text('grantors'), '', 'seller', `Grantor(s) on ${text('document_id')}, recorded ${text('recording_date')}. Names may be grouped; verify each party. Mailing address not supplied.`)
        add(text('grantees'), '', 'buyer', `Grantee(s) on ${text('document_id')}, recorded ${text('recording_date')}. Names may be grouped; verify each party. Mailing address not supplied.`)
      }
      if (source.kind === 'permits') add(text('contractorname'),
        ['contractoraddress1', 'contractoraddress2', 'contractorcity', 'contractorstate', 'contractorzip'].map(text).filter(Boolean).join(', '),
        'contractor', `Permit ${text('permitnumber')}. Public permit contact, not necessarily the owner.`)
      if (source.kind === 'licenses') for (const number of [1, 2]) add(text(`ownercontact${number}name`),
        [`ownercontact${number}mailingaddress`, `ownercontact${number}city`, `ownercontact${number}state`, `ownercontact${number}zippostalcode`].map(text).filter(Boolean).join(', '),
        'licensee', `Contact on license ${text('licensenum')}. Confirm relationship and current details.`)
    }
  }
  return { researched: true, enteredAddress: result.enteredAddress, addressToken, attributes, contacts }
}
