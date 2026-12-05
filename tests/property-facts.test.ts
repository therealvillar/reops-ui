import test from 'node:test'
import assert from 'node:assert/strict'
import { attributeRank, factFields, propertyFacts, researchFactData, savedFactData, sourceAttributeRank } from '../src/property-facts'
import { researchPrefill } from '../src/research-prefill'
import type { PropertyContact } from '../shared/contacts'
import type { Property, PropertyResearch, SourceRecord } from '../shared/types'

const research = (data: Record<string, string | number | null>): PropertyResearch => ({
  enteredAddress: '1618 w stiles st philadelphia pa 19121',
  location: { normalizedAddress: '1618 W STILES ST', verificationStatus: 'verified', verificationMessage: null, latitude: 39.97, longitude: -75.16 },
  assessment: { status: 'ok', message: '', url: 'https://example.test', lookupUrl: null, data },
  area: { county: 'philadelphia', radiusMeters: 402.336, fetchedAt: '2026-12-04T00:00:00Z', cutoff: null, sources: [] },
  subjectSources: [{ name: 'Deeds', kind: 'deeds', scope: 'subject', status: 'ok', message: '', url: 'https://example.test', limited: false, records: [
    { document_type: 'DEED', recording_date: '2019-03-01', total_consideration: 90000 },
    { document_type: 'DEED SHERIFF', recording_date: '2024-07-15T00:00:00', total_consideration: 145000 },
  ] }],
})

const opa = {
  owner_1: 'JANE OWNER', owner_2: '', mailing_address_1: '10 TEST ST', mailing_city_state: 'PHILADELPHIA PA', mailing_zip: '19107',
  sale_price: 145000, sale_date: '2024-07-15T00:00:00', market_value: 210000, building_code_description: 'ROW 2 STY MASONRY',
  category_code_description: 'SINGLE FAMILY', zoning: 'RSA5', total_livable_area: 1180, number_of_bedrooms: 3, number_of_bathrooms: 0,
  frontage: 16, depth: 0, parcel_number: '471234500', taxable_land: 0, taxable_building: 168000, year_built: '1920', number_stories: 2,
}

test('property facts follow the requested order and omit Owner 2 and unavailable fields', () => {
  const groups = propertyFacts(researchFactData(research(opa)))
  assert.deepEqual(groups.map(group => group.title), ['Owner Info', 'Sale & Assessment', 'Property Specs', 'Last Transaction & Tax Assessment'])
  assert.deepEqual(groups.flatMap(group => group.rows.map(row => row.label)), [
    'Name', 'Mailing Address', 'Last Sale Price', 'Sale Date', 'OPA Assessed Value',
    'Type', 'Use', 'Zoning', 'Sqft', 'Beds', 'Frontage',
    'Last Transaction', 'OPA Account', 'Taxable Land', 'Taxable Building', 'Year Built', 'Stories',
  ])
  const value = (label: string) => groups.flatMap(group => group.rows).find(row => row.label === label)?.value
  assert.equal(value('Mailing Address'), '10 TEST ST, PHILADELPHIA PA, 19107')
  assert.equal(value('Last Sale Price'), '$145,000')
  assert.equal(value('Sale Date'), 'Jul 15, 2024')
  assert.equal(value('Sqft'), '1,180 sq ft')
  assert.equal(value('Taxable Land'), '$0')
  assert.equal(value('Last Transaction'), 'DEED SHERIFF · Jul 15, 2024 · $145,000')
  assert.deepEqual(propertyFacts({ owner_2: 'Only second', phone: '', depth: 0 }), [{ title: 'Owner Info', rows: [{ label: 'Owner 2', value: 'Only second' }] }])
  assert.deepEqual(propertyFacts({}), [])
})

test('saved property facts prefer edited attributes, then OPA records, and add owner phone and email', () => {
  const property = { attributes: { 'Owner 1': 'Edited Owner', 'Last sold price': 150000, 'Zoning': '', 'Custom note': 'kept out' } } as unknown as Property
  const contacts = [
    { name: 'Edited Owner', relationship: 'owner', mailingAddress: 'PO BOX 1', phones: ['215-555-0100'], emails: ['owner@example.test'] },
    { name: 'Edited Owner', relationship: 'owner', mailingAddress: '', phones: ['215-555-0100'], emails: [] },
    { name: 'Seller', relationship: 'seller', mailingAddress: '', phones: ['215-555-0199'], emails: ['seller@example.test'] },
  ] as unknown as PropertyContact[]
  const records = [{ sourceId: 'philadelphia_opa', data: { zoning: 'RSA5', mailing_address_1: '10 TEST ST', mailing_zip: '19107', market_value: 210000 } }] as unknown as SourceRecord[]
  const data = savedFactData(property, contacts, [{ key: 'assessedValue', value: 220000, sourceId: 'philadelphia_opa', observedAt: '' }], records)
  assert.equal(data.owner_1, 'Edited Owner')
  assert.equal(data.owner_2, undefined)
  assert.equal(data.sale_price, 150000)
  assert.equal(data.zoning, 'RSA5')
  assert.equal(data.market_value, 220000)
  assert.equal(data.mailing_address, '10 TEST ST, 19107')
  assert.equal(data.phone, '215-555-0100')
  assert.equal(data.email, 'owner@example.test')
  assert.equal(JSON.stringify(propertyFacts(data)).includes('kept out'), false)
  assert.equal(savedFactData(property, contacts).mailing_address, 'PO BOX 1')
})

test('research prefill and attribute ordering share the canonical facts order', () => {
  const keys = Object.keys(researchPrefill(research(opa)).attributes)
  const known = factFields.flatMap(field => 'attribute' in field && keys.includes(field.attribute) ? [field.attribute] : [])
  assert.deepEqual(keys.slice(0, known.length), known)
  assert.equal(keys.includes('Owner 2'), false)
  assert.equal(keys.includes('Depth ft'), false)
  assert.deepEqual(['Custom', 'Zoning', 'owner 1', 'Last sold price'].sort((a, b) => attributeRank(a) - attributeRank(b)), ['owner 1', 'Last sold price', 'Zoning', 'Custom'])
  assert.ok(sourceAttributeRank('assessedValue') < sourceAttributeRank('zoning'))
  assert.ok(sourceAttributeRank('zoning') < sourceAttributeRank('yearBuilt'))
})
