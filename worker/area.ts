import type { AreaCounty, AreaSource, Property, PropertyArea } from '../shared/types'
import { assert } from './validation'
import { researchFields, type ResearchKind } from '../shared/research-data'

const radiusMeters = 500
const philadelphiaRadiusMeters = 402.336
const limit = 25
const carto = 'https://phl.carto.com/api/v2/sql'
// cartodb_id is the unique, non-null CARTO row id on every table below; it breaks distance ties
// (e.g. a deed and its mortgages sharing one parcel point) so identical searches return identical samples.
const philadelphiaSources: readonly { kind: ResearchKind; table: string; name: string; dateField: string; dateMeaning: string; filter?: string }[] = [
  { kind: 'assessments', table: 'opa_properties_public', name: 'Philadelphia property assessments', dateField: 'recording_date', dateMeaning: 'Most recent recording date (event-date proxy, not property creation)' },
  { kind: 'transfers', table: 'rtt_summary', name: 'Philadelphia realty transfers', dateField: 'recording_date', dateMeaning: 'Transfer recording date' },
  // Mortgages outnumber deeds and crowd them out of the mixed sample, so prices come from a deed-only sample.
  { kind: 'deeds', table: 'rtt_summary', name: 'Philadelphia recorded deeds', dateField: 'recording_date', dateMeaning: 'Deed recording date',
    filter: `document_type LIKE '%DEED%' AND total_consideration >= 1000` },
  { kind: 'mortgages', table: 'rtt_summary', name: 'Philadelphia mortgages', dateField: 'recording_date', dateMeaning: 'Mortgage document recording date', filter: "document_type LIKE '%MORTGAGE%'" },
  { kind: 'permits', table: 'permits', name: 'Philadelphia permits', dateField: 'permitissuedate', dateMeaning: 'Permit issue date' },
  { kind: 'violations', table: 'violations', name: 'Philadelphia violations', dateField: 'casecreateddate', dateMeaning: 'Case creation date' },
  { kind: 'boardups', table: 'clean_seal', name: 'Philadelphia board-ups', dateField: 'casecreateddate', dateMeaning: 'Case creation date' },
  { kind: 'licenses', table: 'business_licenses', name: 'Philadelphia business licenses', dateField: 'initialissuedate', dateMeaning: 'Initial issue date' },
  { kind: 'demolitions', table: 'demolitions', name: 'Philadelphia demolitions', dateField: 'start_date', dateMeaning: 'Demolition start date (event-date proxy)' },
]

function sourceColumns(kind: ResearchKind): string {
  const extra = kind === 'licenses' ? ['ownercontact1name', 'ownercontact1mailingaddress', 'ownercontact1city', 'ownercontact1state', 'ownercontact1zippostalcode',
    'ownercontact2name', 'ownercontact2mailingaddress', 'ownercontact2city', 'ownercontact2state', 'ownercontact2zippostalcode'] : []
  return [...new Set(['cartodb_id', kind === 'assessments' ? 'parcel_number' : 'opa_account_num', ...Object.keys(researchFields[kind]), ...extra,
    'ST_Y(ST_PointOnSurface(the_geom)) AS record_latitude', 'ST_X(ST_PointOnSurface(the_geom)) AS record_longitude'])].join(',')
}

export async function subjectActivity(parcel: string): Promise<AreaSource[]> {
  assert(/^[0-9A-Za-z-]{1,30}$/.test(parcel), 'Invalid OPA account')
  return Promise.all(philadelphiaSources.filter(source => source.kind !== 'assessments').map(async ({ table, kind, name, dateField, dateMeaning, filter }) => {
    const query = new URL(carto)
    const subjectFilter = kind === 'deeds' ? "document_type LIKE '%DEED%'" : filter
    query.searchParams.set('q', `SELECT ${sourceColumns(kind)} FROM ${table} WHERE opa_account_num='${parcel}'${subjectFilter ? ` AND ${subjectFilter}` : ''} ORDER BY ${dateField} DESC NULLS LAST, cartodb_id DESC LIMIT ${limit}`)
    const source = await loadSource(name, `https://cityofphiladelphia.github.io/carto-api-explorer/#${table}`, query)
    return { ...source, kind, scope: 'subject' as const, dateField, dateMeaning,
      message: source.status === 'ok' ? `${source.records.length} records joined by OPA account ${parcel}; latest ${limit} per feed, including older licenses. Verify the unit and document.` : source.message }
  }))
}

export function twoYearsBefore(now: Date): string {
  const date = new Date(now)
  const day = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCFullYear(date.getUTCFullYear() - 2)
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(day, lastDay))
  return date.toISOString()
}
export interface AreaOptions {
  BUCKS_PARCELS_ENABLED?: string
  DELAWARE_ZONING_ENABLED?: string
}
const countyGIS = {
  montgomery: { name: 'Montgomery County GIS parcels', url: 'https://services1.arcgis.com/kOChldNuKsox8qZD/arcgis/rest/services/Montgomery_County_Parcels/FeatureServer/6' },
  bucks: { name: 'Bucks County parcels', url: 'https://services3.arcgis.com/SP47Tddf7RK32lBU/arcgis/rest/services/Bucks_County_Parcels/FeatureServer/0' },
  delaware: { name: 'Delaware County Planning Department zoning', url: 'https://gis.delcopa.gov/arcgis/rest/services/SLD_Review/Delaware_County_Zoning/FeatureServer/0' },
}
const references: Record<AreaCounty, { name: string; url: string }[]> = {
  philadelphia: [
    { name: 'Philadelphia metadata catalog', url: 'https://metadata.phila.gov/' },
    { name: 'Philadelphia sheriff auctions', url: 'https://www.bid4assets.com/philaforeclosures' },
  ],
  montgomery: [
    { name: 'Montgomery sheriff auctions', url: 'https://www.bid4assets.com/MontcoPASheriff' },
    { name: 'Montgomery post-sale distributions', url: 'https://www.montgomerycountypa.gov/1475/Post-Sale-Distributions' },
  ],
  bucks: [
    { name: 'Bucks County maps', url: 'https://maps.buckscounty.gov/' },
    { name: 'Bucks parcel and floodplain viewer', url: 'https://bucksgis.maps.arcgis.com/apps/webappviewer/index.html?id=2eda3020dd9847eaa00d1d6c0764a607' },
  ],
  delaware: [
    { name: 'Delaware County zoning catalog', url: 'https://delaware-county-pennsylvania-dcpd.hub.arcgis.com/datasets/delaware-county-zoning/explore' },
  ],
}

async function publicJSON(url: URL): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'manual' })
  if (!response.ok || !response.body) throw new Error('Public service unavailable')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > 1000000) throw new Error('Public response too large')
      chunks.push(value)
    }
  } finally { await reader.cancel() }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  const data: unknown = JSON.parse(new TextDecoder().decode(bytes))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid public response')
  return data as Record<string, unknown>
}

function records(rows: unknown[]): AreaSource['records'] {
  return rows.slice(0, limit).map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid public record')
    return Object.fromEntries(Object.entries(row).filter(([key, value]) =>
      key !== 'the_geom' && key !== 'the_geom_webmercator' &&
      (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))))
      .slice(0, 60).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 2000) : value])) as AreaSource['records'][number]
  })
}

async function loadSource(name: string, url: string, query: URL, arcgis = false): Promise<AreaSource> {
  try {
    const data = await publicJSON(query)
    if (data.error || data.errors) throw new Error('Public service error')
    const rows = arcgis ? data.features : data.rows
    if (!Array.isArray(rows)) throw new Error('Invalid public records')
    const result = records(arcgis ? rows.map(feature => feature?.attributes) : rows)
    return { name, url, status: 'ok', message: result.length ? `${result.length} nearby public records. Source: ${name}.` : 'No nearby records returned by this source.',
      records: result, limited: rows.length >= limit || data.exceededTransferLimit === true }
  } catch {
    return { name, url, status: 'unavailable', message: 'This public service is unavailable or returned an unsupported response. Open the source to check directly.', records: [], limited: false }
  }
}

function buffer(longitude: number, latitude: number) {
  const radians = Math.PI / 180
  const lat = latitude * radians, lon = longitude * radians
  const distance = radiusMeters / 6371008.8
  const ring = Array.from({ length: 64 }, (_, index) => {
    const bearing = index * 2 * Math.PI / 64
    const y = Math.asin(Math.sin(lat) * Math.cos(distance) + Math.cos(lat) * Math.sin(distance) * Math.cos(bearing))
    const x = lon + Math.atan2(Math.sin(bearing) * Math.sin(distance) * Math.cos(lat), Math.cos(distance) - Math.sin(lat) * Math.sin(y))
    return [x / radians, y / radians]
  })
  return { rings: [[...ring, ring[0]]], spatialReference: { wkid: 4326 } }
}

export async function propertyArea(property: Pick<Property, 'verificationStatus' | 'latitude' | 'longitude'>, county: string | null, options: AreaOptions = {}): Promise<PropertyArea> {
  assert(county !== null && Object.hasOwn(references, county), 'Choose Philadelphia, Montgomery, Bucks, or Delaware County')
  assert(property.verificationStatus === 'verified' && typeof property.latitude === 'number' && Number.isFinite(property.latitude) && Math.abs(property.latitude) <= 90 &&
    typeof property.longitude === 'number' && Number.isFinite(property.longitude) && Math.abs(property.longitude) <= 180, 'Select a geocoded address before loading nearby data')
  const selected = county as AreaCounty
  const fetchedAt = new Date().toISOString()
  const cutoff = selected === 'philadelphia' ? twoYearsBefore(new Date(fetchedAt)) : null
  const sources: AreaSource[] = references[selected].map(source => ({
    ...source, status: 'reference', message: 'Reference website only; not an automated or property-matched feed.', records: [], limited: false,
  }))
  const queries: Promise<AreaSource>[] = []
  if (selected === 'philadelphia') {
    for (const { table, kind, name, dateField, dateMeaning, filter } of philadelphiaSources) {
      const query = new URL(carto)
      query.searchParams.set('q', `SELECT ${sourceColumns(kind)} FROM ${table} WHERE ${dateField} >= '${cutoff}' AND ${dateField} <= '${fetchedAt}'${filter ? ` AND ${filter}` : ''} AND ST_DWithin(the_geom::geography, ST_SetSRID(ST_MakePoint(${property.longitude}, ${property.latitude}), 4326)::geography, ${philadelphiaRadiusMeters}) ORDER BY ST_Distance(the_geom::geography, ST_SetSRID(ST_MakePoint(${property.longitude}, ${property.latitude}), 4326)::geography), cartodb_id LIMIT ${limit}`)
      queries.push(loadSource(name, `https://cityofphiladelphia.github.io/carto-api-explorer/#${table}`, query).then(source => ({ ...source, kind, scope: 'nearby' as const, dateField, dateMeaning })))
    }
  } else {
    const source = countyGIS[selected]
    const allowed = selected === 'montgomery' || (selected === 'bucks' ? options.BUCKS_PARCELS_ENABLED : options.DELAWARE_ZONING_ENABLED) === 'true'
    if (allowed) {
      const query = new URL(`${source.url}/query`)
      query.search = new URLSearchParams({
        f: 'json', where: '1=1', geometry: JSON.stringify(buffer(property.longitude!, property.latitude!)),
        geometryType: 'esriGeometryPolygon', inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
        outFields: '*', returnGeometry: 'false', resultRecordCount: String(limit),
      }).toString()
      queries.push(loadSource(source.name, source.url, query, true))
    } else {
      sources.unshift({ ...source, status: 'reference', records: [], limited: false, message: selected === 'bucks'
        ? 'Automated lookup disabled: published parcel terms prohibit commercial use or resale. Obtain permission before enabling BUCKS_PARCELS_ENABLED.'
        : 'Automated lookup disabled: the zoning catalog provides no reuse license and requests permission. Obtain permission before enabling DELAWARE_ZONING_ENABLED.' })
    }
  }
  sources.push({ name: 'Berks sheriff auctions (outside the four-county area)', url: 'https://www.bid4assets.com/berkscountysheriffsales', status: 'reference', message: 'Supplemental user-provided reference only; not a nearby or property-matched feed.', records: [], limited: false })
  return { county: selected, radiusMeters: selected === 'philadelphia' ? philadelphiaRadiusMeters : radiusMeters, fetchedAt, cutoff, sources: [...await Promise.all(queries), ...sources] }
}

export async function recordArea(db: D1Database, property: Property, userId: string, area: PropertyArea): Promise<void> {
  const id = crypto.randomUUID()
  const statements = [db.prepare('INSERT INTO area_searches(id,property_id,user_id,county,latitude,longitude,radius_meters,cutoff,fetched_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(id, property.id, userId, area.county, property.latitude, property.longitude, area.radiusMeters, area.cutoff, area.fetchedAt)]
  for (const [index, source] of area.sources.entries()) {
    statements.push(db.prepare('INSERT INTO area_search_sources(search_id,source_index,name,url,status,message,limited,date_field,date_meaning) VALUES(?,?,?,?,?,?,?,?,?)')
      .bind(id, index, source.name, source.url, source.status, source.message, Number(source.limited), source.dateField ?? null, source.dateMeaning ?? null))
    for (const [position, record] of source.records.entries()) {
      const data = JSON.stringify(record)
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
      const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
      statements.push(db.prepare('INSERT OR IGNORE INTO area_record_content(hash,data) VALUES(?,?)').bind(hash, data))
      statements.push(db.prepare('INSERT INTO area_search_records(search_id,source_index,position,content_hash) VALUES(?,?,?,?)').bind(id, index, position, hash))
    }
  }
  await db.batch(statements)
}
