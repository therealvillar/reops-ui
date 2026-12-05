import type { PropertyContact } from '../shared/contacts'
import type { Property, PropertyResearch, SourceAttribute, SourceRecord } from '../shared/types'
import type { PublicRecord } from '../shared/research-data'
import { formatCurrency, parseCurrency } from '../shared/currency'

type FactKind = 'text' | 'money' | 'price' | 'date' | 'count' | 'area' | 'feet' | 'year'
export interface FactRow { label: string; value: string }
export interface FactGroup { title: string; rows: FactRow[] }
type Source = Record<string, unknown>

/** Canonical property-detail order shared by research, the dossier, prefill and the attribute editor. */
export const factFields = [
  { group: 'Owner Info', label: 'Name', key: 'owner_1', attribute: 'Owner 1', kind: 'text' },
  { group: 'Owner Info', label: 'Owner 2', key: 'owner_2', attribute: 'Owner 2', kind: 'text' },
  { group: 'Owner Info', label: 'Mailing Address', key: 'mailing_address', attribute: 'Tax mailing address', kind: 'text' },
  { group: 'Owner Info', label: 'Phone', key: 'phone', kind: 'text' },
  { group: 'Owner Info', label: 'Email', key: 'email', kind: 'text' },
  { group: 'Sale & Assessment', label: 'Last Sale Price', key: 'sale_price', attribute: 'Last sold price', kind: 'price' },
  { group: 'Sale & Assessment', label: 'Sale Date', key: 'sale_date', attribute: 'Last sold date', kind: 'date' },
  { group: 'Sale & Assessment', label: 'OPA Assessed Value', key: 'market_value', attribute: 'OPA assessment', kind: 'money' },
  { group: 'Property Specs', label: 'Type', key: 'building_code_description', attribute: 'Property type', kind: 'text' },
  { group: 'Property Specs', label: 'Use', key: 'category_code_description', attribute: 'Existing use', kind: 'text' },
  { group: 'Property Specs', label: 'Zoning', key: 'zoning', attribute: 'Zoning', kind: 'text' },
  { group: 'Property Specs', label: 'Sqft', key: 'total_livable_area', attribute: 'Living area sq ft', kind: 'area' },
  { group: 'Property Specs', label: 'Beds', key: 'number_of_bedrooms', attribute: 'Bedrooms', kind: 'count' },
  { group: 'Property Specs', label: 'Baths', key: 'number_of_bathrooms', attribute: 'Bathrooms', kind: 'count' },
  { group: 'Property Specs', label: 'Frontage', key: 'frontage', attribute: 'Frontage ft', kind: 'feet' },
  { group: 'Property Specs', label: 'Depth', key: 'depth', attribute: 'Depth ft', kind: 'feet' },
  { group: 'Last Transaction & Tax Assessment', label: 'Last Transaction', key: 'last_transaction', attribute: 'Last transaction', kind: 'text' },
  { group: 'Last Transaction & Tax Assessment', label: 'OPA Account', key: 'parcel_number', attribute: 'OPA account', kind: 'text' },
  { group: 'Last Transaction & Tax Assessment', label: 'Assessment Date', key: 'assessment_date', attribute: 'Assessment date', kind: 'date' },
  { group: 'Last Transaction & Tax Assessment', label: 'Taxable Land', key: 'taxable_land', attribute: 'Taxable land', kind: 'money' },
  { group: 'Last Transaction & Tax Assessment', label: 'Taxable Building', key: 'taxable_building', attribute: 'Taxable building', kind: 'money' },
  { group: 'Last Transaction & Tax Assessment', label: 'Lot Area', key: 'total_area', attribute: 'Lot area sq ft', kind: 'area' },
  { group: 'Last Transaction & Tax Assessment', label: 'Year Built', key: 'year_built', attribute: 'Year built', kind: 'year' },
  { group: 'Last Transaction & Tax Assessment', label: 'Stories', key: 'number_stories', attribute: 'Stories', kind: 'count' },
] as const satisfies readonly { group: string; label: string; key: string; attribute?: string; kind: FactKind }[]

const sourceAttributeKeys: Record<string, string> = {
  assessedValue: 'market_value', landValue: 'taxable_land', improvementValue: 'taxable_building', yearBuilt: 'year_built',
  buildingArea: 'total_livable_area', lotArea: 'total_area', bedrooms: 'number_of_bedrooms', bathrooms: 'number_of_bathrooms',
  stories: 'number_stories', zoning: 'zoning', propertyType: 'building_code_description',
}
const attributeRanks = new Map<string, number>(factFields.flatMap((field, index) => 'attribute' in field ? [[field.attribute.toLowerCase(), index] as [string, number]] : []))
const keyRanks = new Map<string, number>(factFields.map((field, index) => [field.key, index]))

const numberValue = (value: unknown): number => typeof value === 'number' ? value
  : typeof value === 'string' && value.trim() ? parseCurrency(value.trim(), true) : NaN
const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' })
const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

/** Formats a reported value, or returns null when the source leaves it blank or uses OPA's zero placeholder. */
export function factValue(value: unknown, kind: FactKind): string | null {
  if (value == null || typeof value === 'boolean') return null
  if (kind === 'text') return String(value).trim() || null
  if (kind === 'date') {
    const text = String(value).trim(), match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text)
    if (!match) return text || null
    const date = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]))
    return Number.isNaN(date.getTime()) || date.getUTCDate() !== +match[3] ? text : dateFormat.format(date)
  }
  const amount = numberValue(value)
  if (!Number.isFinite(amount)) return typeof value === 'string' ? value.trim() || null : null
  if (kind === 'money') return formatCurrency(amount)
  if (amount <= 0) return null
  if (kind === 'price') return formatCurrency(amount)
  if (kind === 'area') return `${numberFormat.format(amount)} sq ft`
  if (kind === 'feet') return `${numberFormat.format(amount)} ft`
  if (kind === 'year') return Number.isInteger(amount) ? String(amount) : null
  return numberFormat.format(amount)
}

export function mailingAddress(data: Source): string {
  return [...new Set(['mailing_care_of', 'mailing_address_1', 'mailing_address_2', 'mailing_street', 'mailing_city_state', 'mailing_zip']
    .map(key => data[key] == null ? '' : String(data[key]).trim()).filter(Boolean))].join(', ').slice(0, 2000)
}

export function lastTransaction(records: PublicRecord[]): string | null {
  const latest = records.filter(record => record.recording_date || record.document_date)
    .sort((a, b) => String(b.recording_date ?? b.document_date).localeCompare(String(a.recording_date ?? a.document_date)))[0]
  if (!latest) return null
  const consideration = numberValue(latest.total_consideration)
  return [latest.document_type, factValue(latest.recording_date ?? latest.document_date, 'date'),
    Number.isFinite(consideration) && consideration > 0 ? formatCurrency(consideration) : null]
    .filter(part => part != null && String(part).trim()).join(' · ') || null
}

/** Groups available facts in canonical order, omitting blank rows and empty groups. */
export function propertyFacts(data: Source): FactGroup[] {
  const groups: FactGroup[] = []
  for (const field of factFields) {
    const value = factValue(data[field.key], field.kind)
    if (value === null) continue
    let group = groups.at(-1)
    if (group?.title !== field.group) groups.push(group = { title: field.group, rows: [] })
    group.rows.push({ label: field.label, value })
  }
  return groups
}

export function researchFactData(result: PropertyResearch): Source {
  const data: Source = { ...(result.assessment.data ?? {}) }
  data.mailing_address = mailingAddress(data)
  data.assessment_date ??= data.market_value_date
  const deeds = result.subjectSources?.find(source => source.kind === 'deeds' && source.status === 'ok')?.records ?? []
  const transfers = result.subjectSources?.find(source => source.kind === 'transfers' && source.status === 'ok')?.records ?? []
  data.last_transaction = lastTransaction(deeds) ?? lastTransaction(transfers)
  return data
}

export function savedFactData(property: Property, contacts: PropertyContact[] = [], sourceAttributes: SourceAttribute[] = [], sourceRecords: SourceRecord[] = []): Source {
  const record = sourceRecords.find(item => item.sourceId === 'philadelphia_opa')?.data ?? {}
  const data: Source = { ...record, assessment_date: record.assessment_date ?? record.market_value_date }
  const recordMailing = mailingAddress(record)
  if (recordMailing) data.mailing_address = recordMailing
  for (const item of sourceAttributes) if (sourceAttributeKeys[item.key] && item.value != null) data[sourceAttributeKeys[item.key]] = item.value
  for (const [name, value] of Object.entries(property.attributes)) {
    const rank = attributeRanks.get(name.toLowerCase())
    if (rank !== undefined && value != null && value !== '') data[factFields[rank].key] = value
  }
  const owners = contacts.filter(contact => contact.relationship === 'owner')
  data.owner_1 ??= owners[0]?.name
  if (owners[1] && owners[1].name !== data.owner_1) data.owner_2 ??= owners[1].name
  data.mailing_address ??= owners.find(contact => contact.mailingAddress)?.mailingAddress
  data.phone = [...new Set(owners.flatMap(contact => contact.phones))].join(' · ')
  data.email = [...new Set(owners.flatMap(contact => contact.emails))].join(' · ')
  return data
}

/** Orders attribute names canonically; unknown names keep their original relative order after known details. */
export function attributeRank(name: string): number {
  return attributeRanks.get(name.toLowerCase()) ?? factFields.length
}

export function sourceAttributeRank(key: string): number {
  return keyRanks.get(sourceAttributeKeys[key] ?? key) ?? factFields.length
}
