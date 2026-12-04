import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { propertyArea, subjectActivity, twoYearsBefore } from '../worker/area'
import type { Property } from '../shared/types'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })
const property = { verificationStatus: 'verified', latitude: 39.95, longitude: -75.16 } as Property

test('area lookup requires valid county and saved finite geocoded coordinates', async () => {
  globalThis.fetch = async () => { throw new Error('Must not fetch') }
  for (const county of [null, 'berks', 'constructor', 'https://evil.example']) {
    await assert.rejects(propertyArea(property, county), /Choose/)
  }
  for (const overrides of [{ latitude: NaN }, { longitude: Infinity }, { longitude: 181 }, { latitude: null }, { verificationStatus: 'unverified' as const }]) {
    await assert.rejects(propertyArea({ ...property, ...overrides }, 'philadelphia'), /geocoded/)
  }
})

test('Philadelphia requests fixed spatial queries with bounded records and no tracking parameters', async () => {
  const requests: URL[] = []
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)); requests.push(url)
    assert.equal(url.hostname, 'phl.carto.com')
    assert.equal(init?.redirect, 'manual')
    const sql = url.searchParams.get('q')!
    assert.match(sql, /ST_DWithin/)
    assert.match(sql, /-75.16, 39.95/)
    assert.match(sql, /402\.336\)/)
    assert.match(sql, /\w+ >= '.*Z' AND \w+ <= '.*Z'/)
    assert.match(sql, /ORDER BY ST_Distance\(.*\), cartodb_id LIMIT 25$/)
    return Response.json({ rows: Array.from({ length: 25 }, (_, id) => ({ id, address: '<script>untrusted text</script>', the_geom: 'omitted', nested: {} })) })
  }
  const area = await propertyArea(property, 'philadelphia')
  assert.equal(requests.length, 9)
  assert.equal(area.radiusMeters, 402.336)
  assert.equal(area.county, 'philadelphia')
  assert.ok(Number.isFinite(Date.parse(area.fetchedAt)))
  assert.equal(area.cutoff, twoYearsBefore(new Date(area.fetchedAt)))
  const fields = ['recording_date', 'recording_date', 'recording_date', 'recording_date', 'permitissuedate', 'casecreateddate', 'casecreateddate', 'initialissuedate', 'start_date']
  assert.deepEqual(area.sources.filter(source => source.status === 'ok').map(source => source.dateField), fields)
  for (const [index, request] of requests.entries()) {
    const sql = request.searchParams.get('q')!
    assert.doesNotMatch(sql, /SELECT \*/)
    assert.match(sql, /ST_Y\(ST_PointOnSurface\(the_geom\)\) AS record_latitude/)
    assert.match(sql, /ST_X\(ST_PointOnSurface\(the_geom\)\) AS record_longitude/)
    assert.ok(sql.includes(`${fields[index]} >= '${area.cutoff}' AND ${fields[index]} <= '${area.fetchedAt}'`))
  }
  for (const source of area.sources.filter(source => source.status === 'ok')) {
    assert.equal(source.records.length, 25)
    assert.equal(source.limited, true)
    assert.equal(source.records[0].address, '<script>untrusted text</script>')
    assert.equal(source.records[0].the_geom, undefined)
    assert.equal(source.records[0].nested, undefined)
    assert.equal(new URL(source.url).search, '')
  }
})

test('calendar cutoff preserves UTC time and clamps leap days', () => {
  assert.equal(twoYearsBefore(new Date('2024-02-29T12:34:56.789Z')), '2022-02-28T12:34:56.789Z')
  assert.equal(twoYearsBefore(new Date('2026-03-01T00:00:00.000Z')), '2024-03-01T00:00:00.000Z')
  assert.equal(twoYearsBefore(new Date('2026-02-28T23:59:59.999Z')), '2024-02-28T23:59:59.999Z')
})

test('public source errors are isolated and empty results remain distinct', async () => {
  globalThis.fetch = async input => {
    const sql = new URL(String(input)).searchParams.get('q')!
    if (sql.includes('opa_properties_public')) throw new Error('timeout')
    if (sql.includes('rtt_summary')) return Response.json({ error: ['invalid table'] })
    if (sql.includes('business_licenses')) return new Response('bad response')
    if (sql.includes('demolitions')) return Response.json({ rows: [null] })
    return Response.json({ rows: [] })
  }
  const area = await propertyArea(property, 'philadelphia')
  assert.equal(area.sources.filter(source => source.status === 'unavailable').length, 6)
  assert.equal(area.sources.filter(source => source.status === 'ok').length, 3)
  assert.ok(area.sources.filter(source => source.status === 'ok').every(source => source.records.length === 0 && !source.limited))
})

test('distance ties are broken by the unique CARTO row id so identical searches return identical samples', async () => {
  // Simulate a server that returns tied rows in arbitrary order unless the query fixes the order.
  const tied = [{ cartodb_id: 9, document_type: 'MORTGAGE' }, { cartodb_id: 3, document_type: 'DEED' }, { cartodb_id: 5, document_type: 'DEED' }]
  let call = 0
  globalThis.fetch = async input => {
    const sql = new URL(String(input)).searchParams.get('q')!
    const ordered = /ORDER BY ST_Distance\(.*\), cartodb_id LIMIT 25$/.test(sql)
    const rows = ordered ? [...tied].sort((a, b) => a.cartodb_id - b.cartodb_id) : (call++ % 2 ? [...tied].reverse() : tied)
    return Response.json({ rows: sql.includes("document_type LIKE '%DEED%'") ? rows.filter(row => row.document_type === 'DEED') : rows })
  }
  const ids = async () => (await propertyArea(property, 'philadelphia')).sources.filter(source => source.status === 'ok').map(source => source.records.map(row => row.cartodb_id))
  const first = await ids()
  assert.deepEqual(await ids(), first)
  assert.deepEqual(first[1], [3, 5, 9])
  const deeds = (await propertyArea(property, 'philadelphia')).sources.find(source => source.name === 'Philadelphia recorded deeds')!
  assert.deepEqual(deeds.records.map(row => row.cartodb_id), [3, 5])
  assert.equal(deeds.dateField, 'recording_date')
})

test('oversized public responses are cancelled and reported unavailable', async () => {
  let cancelled = 0
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1000001)) },
    cancel() { cancelled++ },
  }))
  const area = await propertyArea(property, 'philadelphia')
  assert.equal(cancelled, 9)
  assert.equal(area.sources.filter(source => source.status === 'unavailable').length, 9)
})

test('public-service redirects are rejected rather than followed', async () => {
  globalThis.fetch = async (_, init) => {
    assert.equal(init?.redirect, 'manual')
    return new Response(null, { status: 302, headers: { Location: 'https://unapproved.example/' } })
  }
  const area = await propertyArea(property, 'philadelphia')
  assert.equal(area.sources.filter(source => source.status === 'unavailable').length, 9)
})

test('subject history joins exact OPA account and includes old licenses and unpriced deeds', async () => {
  const queries: string[] = []
  globalThis.fetch = async input => {
    const sql = new URL(String(input)).searchParams.get('q')!
    queries.push(sql)
    assert.match(sql, /WHERE opa_account_num='123456789'/)
    assert.doesNotMatch(sql, /ST_DWithin|>=|SELECT \*/)
    assert.match(sql, /ORDER BY \w+ DESC NULLS LAST, cartodb_id DESC LIMIT 25$/)
    return Response.json({ rows: [{ opa_account_num: '123456789', licensestatus: 'ACTIVE', initialissuedate: '2000-01-01' }] })
  }
  const sources = await subjectActivity('123456789')
  assert.equal(sources.length, 8)
  assert.ok(sources.every(source => source.scope === 'subject' && source.status === 'ok'))
  assert.match(queries.find(query => query.includes('FROM permits'))!, /approvedscopeofwork.*contractorname/)
  assert.match(queries.find(query => query.includes('FROM business_licenses'))!, /ownercontact1name/)
  await assert.rejects(subjectActivity("x' OR 1=1"), /Invalid OPA account/)
})

test('county reference sites are explicit links, never scraped or treated as matched records', async () => {
  globalThis.fetch = async () => Response.json({ features: [] })
  const area = await propertyArea(property, 'montgomery')
  for (const source of area.sources.filter(source => source.status === 'reference')) {
    assert.match(source.message, /not (an automated or property-matched|a nearby or property-matched) feed/)
    assert.deepEqual(source.records, [])
    assert.equal(source.limited, false)
  }
  assert.ok(area.sources.some(source => source.url === 'https://www.bid4assets.com/MontcoPASheriff'))
})

test('ArcGIS uses explicit WGS84 polygon buffers and permission-gates restricted datasets', async () => {
  const requests: URL[] = []
  globalThis.fetch = async input => {
    const url = new URL(String(input)); requests.push(url)
    assert.equal(url.searchParams.get('geometryType'), 'esriGeometryPolygon')
    assert.equal(url.searchParams.get('inSR'), '4326')
    assert.equal(url.searchParams.get('returnGeometry'), 'false')
    assert.equal(url.searchParams.get('resultRecordCount'), '25')
    const geometry = JSON.parse(url.searchParams.get('geometry')!)
    assert.equal(geometry.rings[0].length, 65)
    assert.deepEqual(geometry.rings[0][0], geometry.rings[0][64])
    assert.ok(geometry.rings[0].every(([x, y]: number[]) => Math.abs(x + 75.16) < 0.01 && Math.abs(y - 39.95) < 0.01))
    return Response.json({ features: [{ attributes: { PARCEL_NUM: '1', ADDRESS: 'Example' } }], exceededTransferLimit: true })
  }
  for (const county of ['bucks', 'delaware']) {
    const result = await propertyArea(property, county)
    assert.match(result.sources[0].message, /permission/)
  }
  assert.equal(requests.length, 0)
  for (const county of ['montgomery', 'bucks', 'delaware']) {
    const result = await propertyArea(property, county, { BUCKS_PARCELS_ENABLED: 'true', DELAWARE_ZONING_ENABLED: 'true' })
    assert.equal(result.sources[0].status, 'ok')
    assert.equal(result.sources[0].records[0].PARCEL_NUM, '1')
    assert.equal(result.sources[0].limited, true)
  }
  assert.equal(requests.length, 3)
  assert.match(requests[0].pathname, /FeatureServer\/6\/query$/)
})
