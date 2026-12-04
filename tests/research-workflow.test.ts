import test from 'node:test'
import assert from 'node:assert/strict'
import { orderedResearchColumns, recordCoordinates, researchFields } from '../shared/research-data'
import { researchPrefill } from '../src/research-prefill'
import { groupResearchRecords, mapCardPosition, type ResearchMapRecord } from '../src/research-utils'
import { savedView, DEFAULT_VIEW } from '../worker/validation'
import type { PropertyResearch } from '../shared/types'

test('saved research column orders preserve custom order and append newly available fields', () => {
  const saved = savedView({ ...DEFAULT_VIEW, researchColumns: { permits: ['status', 'permitnumber'] } })
  const restored = savedView(JSON.parse(JSON.stringify(saved)))
  const columns = orderedResearchColumns('permits', restored.researchColumns!.permits)
  assert.deepEqual(columns.slice(0, 2), ['status', 'permitnumber'])
  assert.equal(new Set(columns).size, Object.keys(researchFields.permits).length)
  assert.deepEqual(orderedResearchColumns('permits', ['unknown', 'status', 'status']).slice(0, 2), ['status', 'address'])
  assert.throws(() => savedView({ ...DEFAULT_VIEW, researchColumns: { permits: ['contractor_password'] } }))
})

test('research prefill uses subject owners/history, never nearby owners or estimated loan balances', () => {
  const result: PropertyResearch = {
    enteredAddress: 'Original entered query', location: { normalizedAddress: 'NORMALIZED', verificationStatus: 'verified', verificationMessage: null, latitude: 39.95, longitude: -75.16 },
    assessment: { status: 'ok', message: '', url: 'https://example.test', lookupUrl: null,
      data: { owner_1: 'Example owner', owner_2: 'Second owner', mailing_address_1: '10 TEST ST', mailing_city_state: 'PHILADELPHIA PA', mailing_zip: '19107', parcel_number: '123', sale_price: 150000, frontage: 18, depth: 70 } },
    area: { county: 'philadelphia', radiusMeters: 402.336, fetchedAt: '2026-12-04T00:00:00Z', cutoff: null,
      sources: [{ name: 'Nearby deeds', kind: 'deeds', scope: 'nearby', status: 'ok', message: '', url: 'https://example.test', limited: false, records: [{ grantors: 'Unrelated owner' }] }] },
    subjectSources: [
      { name: 'Permits', kind: 'permits', scope: 'subject', status: 'ok', message: '', url: 'https://example.test', limited: false, records: [{ contractorname: 'Example contractor', contractoraddress1: '20 TEST ST', contractorcity: 'PHILADELPHIA', approvedscopeofwork: 'Roof replacement', permitnumber: 'P1' }] },
      { name: 'Mortgages', kind: 'mortgages', scope: 'subject', status: 'ok', message: '', url: 'https://example.test', limited: false, records: [{ document_type: 'MORTGAGE', recording_date: '2026-01-02', total_consideration: 0 }] },
      { name: 'Licenses', kind: 'licenses', scope: 'subject', status: 'ok', message: '', url: 'https://example.test', limited: false, records: [{ ownercontact1name: 'Example owner', ownercontact1mailingaddress: '10 TEST ST', ownercontact1city: 'PHILADELPHIA', ownercontact1state: 'PA', ownercontact1zippostalcode: '19107', licensenum: 'L1', licensestatus: 'ACTIVE' }] },
    ],
  }
  const prefill = researchPrefill(result, 'signed-candidate')
  assert.equal(prefill.enteredAddress, 'Original entered query')
  assert.equal(prefill.addressToken, 'signed-candidate')
  assert.equal(prefill.attributes['Tax mailing address'], '10 TEST ST, PHILADELPHIA PA, 19107')
  assert.equal(prefill.attributes['Last sold price'], 150000)
  assert.deepEqual(prefill.contacts.map(contact => contact.name), ['Example owner', 'Second owner', 'Example contractor'])
  assert.match(prefill.contacts[0].notes, /\nLicensee:/)
  assert.match(String(prefill.attributes['Mortgages summary']), /MORTGAGE.*2026-01-02/)
  assert.doesNotMatch(JSON.stringify(prefill), /Unrelated owner|balance|refinance/i)
  assert.deepEqual(recordCoordinates({ record_latitude: 39.95, record_longitude: -75.16 }), [39.95, -75.16])
  assert.equal(recordCoordinates({ record_latitude: null, record_longitude: -75.16 }), null)
  assert.equal(recordCoordinates({ record_latitude: 999, record_longitude: -75.16 }), null)
})

test('research map groups coincident and overlapping markers without losing records, and separates them on zoom', () => {
  const records: ResearchMapRecord[] = [
    { point: [0, 0], kind: 'permits', record: { permitnumber: 'P1' } },
    { point: [0, 0], kind: 'violations', record: { violationnumber: 'V1' } },
    { point: [70, 0], kind: 'licenses', record: { licensenum: 'L1' } },
    { point: [35, 0], kind: 'deeds', record: { document_id: 'D1' } },
    { point: [300, 100], kind: 'mortgages', record: { document_id: 'M1' } },
  ]
  const groups = groupResearchRecords(records, ([x, y]) => ({ x, y }))
  assert.deepEqual(groups.map(group => group.records.length), [4, 1])
  assert.deepEqual(groups[0].point, [26.25, 0])
  assert.deepEqual(groups.flatMap(group => group.records), [records[0], records[1], records[2], records[3], records[4]])
  const zoomed = groupResearchRecords(records, ([x, y]) => ({ x: x * 2, y: y * 2 }))
  assert.deepEqual(zoomed.map(group => group.records.length), [2, 1, 1, 1])
  assert.deepEqual(groupResearchRecords([], ([x, y]) => ({ x, y })), [])
})

test('record cards flip and stay inset from every map edge on desktop and narrow mobile maps', () => {
  for (const viewport of [{ width: 900, height: 480 }, { width: 300, height: 420 }]) {
    const card = { width: Math.min(340, viewport.width - 24), height: 310 }
    for (const x of [0, viewport.width / 2, viewport.width]) {
      for (const y of [0, viewport.height / 2, viewport.height]) {
        const position = mapCardPosition({ x, y }, card, viewport)
        assert.ok(position.left >= 12 && position.left + card.width <= viewport.width - 12)
        assert.ok(position.top >= 12 && position.top + card.height <= viewport.height - 12)
      }
    }
  }
  assert.equal(mapCardPosition({ x: 600, y: 240 }, { width: 340, height: 300 }, { width: 900, height: 480 }).left, 236)
})
