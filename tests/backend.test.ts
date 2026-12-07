import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { enqueueManual, processJobs, scheduledWork } from '../worker/ai'
import { addressSelection, searchAddress } from '../worker/address'
import { jobInsert, processEnrichmentJobs, researchAssessment, scheduleEnrichment } from '../worker/enrichment'
import { protectOrigin } from '../worker/auth'
import worker from '../worker/index'
import type { Env } from '../worker/index'
import type { AddressCandidate, AIJob, Bin, ContractDocument, Dashboard, Detail, Layer, Notification, Property, PropertyArea, PropertyResearch, Reminder, SavedView, User } from '../shared/types'
import type { Contact } from '../shared/contacts'
import { formatCurrency, parseCurrency } from '../shared/currency'
import { textPdf } from './contract-fixture'
import { MAX_CONTRACT_BYTES } from '../worker/contract-pdf'
import { pipelineStages } from '../shared/pipeline'
import { listContracts, uploadContract, verifiedContract } from '../worker/contracts'
import { HttpError } from '../worker/validation'

let mf: Miniflare, db: D1Database, env: Env
let runtimeDirectory: string | undefined
let tokens: Record<string, string>, privateKey: CryptoKey
let user: User, bin: Bin
let aiCalls: { fields: string[]; record: Record<string, unknown>; tools: unknown[] }[] = []
let aiFailures = 0
let aiOversized = false, aiBodyCancelled = false, aiBodyChunks = 0
const origin = 'https://app.example.com'
const issuer = 'https://test-team.cloudflareaccess.com'
const signingSecret = 'test-only-address-signing-secret-32-characters'
const censusCalls: string[] = []
let censusFailures = 0
let cartoCalls = 0
let areaFixture = false
let opaCalls: string[] = []
let opaMode: 'exact' | 'changed' | 'none' | 'ambiguous' | 'invalid' | 'unit' = 'exact'

async function upstream(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (url.hostname === 'test-team.cloudflareaccess.com' && url.pathname === '/cdn-cgi/access/certs') {
    const publicKey = await crypto.subtle.exportKey('jwk', await crypto.subtle.importKey('jwk', publicJwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, true, ['verify']))
    return Response.json({ keys: [{ ...publicKey, kid: 'test-key', alg: 'RS256', use: 'sig' }] })
  }
  if (url.hostname === 'geocoding.geo.census.gov') {
    assert.equal(request.method, 'GET')
    assert.equal(url.pathname, '/geocoder/locations/onelineaddress')
    assert.equal(url.searchParams.get('benchmark'), 'Public_AR_Current')
    assert.equal(url.searchParams.get('format'), 'json')
    assert.deepEqual([...url.searchParams.keys()].sort(), ['address', 'benchmark', 'format'])
    const query = url.searchParams.get('address')!
    censusCalls.push(query)
    if (query === 'Provider non-OK') return new Response('unavailable', { status: 503 })
    if (query === 'Provider redirect') return new Response(null, { status: 302, headers: { Location: 'https://unexpected.example/private' } })
    if (query === 'Malformed JSON') return new Response('{')
    if (query === 'Malformed result') return Response.json({ result: { addressMatches: {} } })
    if (query === 'Null result') return Response.json(null)
    if (query === 'No matches') return Response.json({ result: { addressMatches: [] } })
    if (query === 'Invalid matches') return Response.json({ result: { addressMatches: [
      null, {}, { matchedAddress: '', coordinates: { x: -73.2, y: 40.1 } },
      { matchedAddress: 'Out of bounds', coordinates: { x: -181, y: 91 } },
      { matchedAddress: 'String coordinates', coordinates: { x: '-73.2', y: '40.1' } },
      { matchedAddress: 'Missing coordinate', coordinates: { x: -73.2 } },
    ] } })
    if (query === 'Retry match' && censusFailures > 0) { censusFailures--; return new Response('unavailable', { status: 503 }) }
    if (query === 'Retry match') return Response.json({ result: { addressMatches: [
      { matchedAddress: '456 OAK ST, SPRINGFIELD, NY, 12345', coordinates: { x: -72.3, y: 41.2 } },
    ] } })
    if (query === 'Single match' || query === '456 Oak Street') return Response.json({ result: { addressMatches: [
      { matchedAddress: '456 OAK ST, SPRINGFIELD, NY, 12345', coordinates: { x: -72.3, y: 41.2 },
        addressComponents: { fromAddress: '456', toAddress: '456', streetName: 'OAK', suffixType: 'ST', city: 'SPRINGFIELD', state: 'NY', zip: '12345' } },
    ] } })
    if (query === 'Philadelphia scheduler fixture') return Response.json({ result: { addressMatches: [
      { matchedAddress: '820 TEST RD, PHILADELPHIA, PA, 19111', coordinates: { x: -75.13, y: 40.04 } },
    ] } })
    if (query === 'Philadelphia exact' || query === 'Philadelphia corrected') return Response.json({ result: { addressMatches: [
      { matchedAddress: `810 SUSQUEHANNA RD, PHILADELPHIA, PA, ${query === 'Philadelphia corrected' ? '19111-9999' : '19111-1342'}`, coordinates: { x: -75.13, y: 40.04 },
        addressComponents: { fromAddress: '810', toAddress: '810', streetName: 'SUSQUEHANNA', suffixType: 'RD',
          city: 'PHILADELPHIA', state: 'PA', zip: '19111' } },
    ] } })
    return Response.json({ result: { addressMatches: [
      { matchedAddress: '123 Main St, Springfield', coordinates: { x: -73.2, y: 40.1 } },
      { matchedAddress: '123 Main Street, Other City', coordinates: { x: -74.3, y: 41.2 } },
      { matchedAddress: 'Invalid partial match', coordinates: { x: -74.3, y: 95 } },
    ] } })
  }
  if (url.hostname === 'phl.carto.com') {
    assert.equal(request.method, 'GET')
    assert.equal(url.pathname, '/api/v2/sql')
    const sql = url.searchParams.get('q')!
    if (/FROM opa_properties_public WHERE (UPPER\(TRIM\(location\)\)|parcel_number=)/.test(sql)) {
      opaCalls.push(sql)
      assert.match(sql, /810 SUSQUEHANNA RD|632042200/)
      assert.doesNotMatch(sql, /ST_DWithin/)
      if (opaMode === 'invalid') return Response.json({ rows: [{ parcel_number: '632042200' }] })
      if (opaMode === 'none') return Response.json({ rows: [] })
      const row = { parcel_number: '632042200', location: '810 SUSQUEHANNA RD', zip_code: '19111-1342', unit: opaMode === 'unit' ? '2' : null,
        market_value: opaMode === 'changed' ? 240000 : 236240, number_of_bedrooms: 3, total_livable_area: 1572,
        assessment_date: '2026-09-13', owner_1: 'Synthetic Research Owner', mailing_address_1: '1 TEST ST', mailing_city_state: 'PHILADELPHIA PA', mailing_zip: '19107', unrequested_field: 'omit' }
      return Response.json({ rows: opaMode === 'ambiguous' ? [row, { ...row, parcel_number: '632042201' }] : [row] })
    }
    assert.match(sql, /(?:ST_DWithin.*|opa_account_num='[A-Za-z0-9-]+'.*)LIMIT 25$/)
    cartoCalls++
    return Response.json({ rows: areaFixture ? [{ id: 1, address: 'Example nearby' }] : [] })
  }
  if (url.hostname === 'ai.example.com') {
    assert.equal(request.headers.get('authorization'), ['Bearer', 'test-ai-key'].join(' '))
    aiCalls.push(await request.json() as typeof aiCalls[number])
    if (aiFailures > 0) { aiFailures--; return new Response('unavailable', { status: 503 }) }
    if (aiOversized) return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        aiBodyChunks++
        if (aiBodyChunks > 20) controller.close()
        else controller.enqueue(new Uint8Array(25000).fill(120))
      },
      cancel() { aiBodyCancelled = true },
    }))
    return Response.json({ result: 'Advisory analysis only. No writes.' })
  }
  throw new Error(`Unexpected upstream ${url.hostname}`)
}
let publicJwk: JsonWebKey
async function token(sub: string, overrides: Record<string, unknown> = {}) {
  return new SignJWT({ email: `${sub}@example.com`, ...overrides })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(issuer).setAudience('test-audience')
    .setSubject(sub).setIssuedAt().setExpirationTime('1h').sign(privateKey)
}
async function api<T>(path: string, method = 'GET', value?: unknown, who = 'alice', extra: Record<string, string> = {}): Promise<{ status: number; data: T; res: Response }> {
  const res = await mf.dispatchFetch(`${origin}/api/${path}`, {
    method, headers: { 'Cf-Access-Jwt-Assertion': tokens[who] ?? who, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', Origin: origin }), ...extra },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  })
  return { status: res.status, data: await res.json() as T, res: res as unknown as Response }
}
async function createProperty(name = 'Draft', extras = {}): Promise<Property> {
  const result = await api<Property>('properties', 'POST', { name, enteredAddress: '123 Main', binId: bin.id, tags: ['lead'], attributes: { price: 100, active: true },
    unlocatedDraft: true, allowDuplicate: true, ...extras })
  assert.equal(result.status, 201, JSON.stringify(result.data))
  return result.data
}
async function applyMigrations(database: { prepare(sql: string): { run(): Promise<unknown> } }, select: (name: string) => boolean = () => true) {
  const directory = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.sql') && select(name)).sort()) {
    const migration = await readFile(new URL(name, directory), 'utf8')
    // D1's exec helper splits on newlines; prepared statements preserve multi-line trigger bodies.
    for (const sql of migration.match(/CREATE TRIGGER[\s\S]*?END;|(?:PRAGMA|CREATE TABLE|CREATE INDEX|DROP TRIGGER|DROP INDEX|ALTER TABLE|INSERT|UPDATE)[\s\S]*?;/g)!) await database.prepare(sql).run()
  }
}

before(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true })
  privateKey = pair.privateKey
  publicJwk = await exportJWK(pair.publicKey)
  tokens = { alice: await token('alice'), bob: await token('bob') }
  const bundle = await build({ entryPoints: ['worker/index.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false })
  runtimeDirectory = await mkdtemp(join(process.cwd(), 'worker/.backend-test-runtime-'))
  const assetFiles = new Map([
    ['/', await readFile(new URL('../index.html', import.meta.url), 'utf8')],
    ['/app.css', await readFile(new URL('../src/style.css', import.meta.url), 'utf8')],
  ])
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-11-02', d1Databases: ['DB', 'MIGRATION_BASE', 'MIGRATION_PRODUCTION', 'MIGRATION_TEAM'], r2Buckets: ['CONTRACTS'],
    serviceBindings: { ASSETS: (request: Request) => {
      const path = new URL(request.url).pathname
      const content = assetFiles.get(path)
      return new Response(content ?? 'Not found', {
        status: content === undefined ? 404 : 200,
        headers: { 'Content-Type': path === '/app.css' ? 'text/css' : 'text/html' },
      })
    } },
    bindings: { ACCESS_TEAM_DOMAIN: 'test-team.cloudflareaccess.com', ACCESS_AUD: 'test-audience', APP_ORIGIN: origin,
      ADDRESS_TOKEN_SECRET: signingSecret, AI_ENDPOINT: 'https://ai.example.com/analyze', AI_API_KEY: 'test-ai-key' },
    outboundService: upstream as never,
  }), resourceTmpPath: join(runtimeDirectory, 'main') })
  db = await mf.getD1Database('DB') as unknown as D1Database
  await applyMigrations(db)
  env = { DB: db, ASSETS: {} as Fetcher, AI_ENDPOINT: 'https://ai.example.com/analyze', AI_API_KEY: 'test-ai-key' }
  user = (await api<User>('me')).data
  bin = (await api<Bin[]>('bins')).data[0]
})
after(async () => {
  try { await mf?.dispose() } finally {
    if (runtimeDirectory) await rm(runtimeDirectory, { recursive: true, force: true })
  }
})

test('Access verifies JWTs and isolates owners; cross-origin and forged headers fail closed', async () => {
  const me = await api<User>('me')
  assert.equal(me.status, 200); assert.equal(me.data.stamp, user.stamp)
  assert.equal(me.res.headers.get('cache-control'), 'no-store')
  assert.equal((await api('me', 'GET', undefined, 'not-a-token')).status, 401)
  const wrongAudience = await new SignJWT({ email: 'alice@example.com' }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer).setAudience('wrong').setSubject('alice').setIssuedAt().setExpirationTime('1h').sign(privateKey)
  assert.equal((await api('me', 'GET', undefined, wrongAudience)).status, 401)
  const expired = await new SignJWT({ email: 'alice@example.com' }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer).setAudience('test-audience').setSubject('alice').setIssuedAt().setExpirationTime('1s').setExpirationTime(1).sign(privateKey)
  assert.equal((await api('me', 'GET', undefined, expired)).status, 401)
  assert.equal((await api('bins', 'POST', { name: 'Blocked', color: '#ffffff' }, 'alice', { Origin: 'https://evil.example' })).status, 403)
  assert.equal((await api('bins', 'POST', { name: 'Blocked', color: '#ffffff' }, 'alice', { 'Content-Type': 'text/plain' })).status, 415)
  const p = await createProperty('Private')
  assert.equal((await api(`properties/${p.id}`, 'GET', undefined, 'bob')).status, 404)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 1, name: 'Steal' }, 'bob')).status, 404)
  assert.equal((await api(`properties/${p.id}/notes`, 'POST', { body: 'Steal' }, 'bob')).status, 404)
  assert.equal((await api(`bins/${bin.id}`, 'PATCH', { name: 'Steal' }, 'bob')).status, 404)
  assert.deepEqual((await api<Property[]>('properties', 'GET', undefined, 'bob')).data, [])
  const bobBin = (await api<Bin[]>('bins', 'GET', undefined, 'bob')).data[0]
  assert.equal((await api('properties', 'POST', { name: 'No', enteredAddress: '', unlocatedDraft: true, binId: bobBin.id })).status, 404)
})

test('Preview mutations allow only same-origin requests on provisioned Preview hostnames', () => {
  const previewEnv = { ...env, PREVIEW_WORKER_HOSTNAME: 'reops-ui.anthonyrvillar.workers.dev' }
  const previewOrigin = 'https://feature-7-reops-ui.anthonyrvillar.workers.dev'
  const mutation = (url: string, requestOrigin: string, method = 'POST', headers: Record<string, string> = {}) =>
    new Request(`${url}/api/bins`, { method, headers: { Origin: requestOrigin, 'Content-Type': 'application/json', ...headers } })

  for (const method of ['POST', 'PATCH']) {
    assert.doesNotThrow(() => protectOrigin(mutation(previewOrigin, previewOrigin, method), previewEnv))
    assert.throws(() => protectOrigin(mutation(previewOrigin, origin, method), previewEnv), { status: 403 })
    assert.throws(() => protectOrigin(mutation(previewOrigin, previewOrigin, method, { 'Sec-Fetch-Site': 'cross-site' }), previewEnv), { status: 403 })
  }
  for (const untrusted of [
    origin,
    'https://feature-7-reops-ui.anthonyrvillar.workers.dev.evil.example',
    'https://feature-7-reops-ui.evil.example',
    'http://feature-7-reops-ui.anthonyrvillar.workers.dev',
    'https://feature-7-reops-ui.anthonyrvillar.workers.dev:8443',
  ]) {
    assert.throws(() => protectOrigin(mutation(untrusted, untrusted), previewEnv), { status: 403 })
  }
  assert.throws(() => protectOrigin(mutation(previewOrigin, previewOrigin), { ...env, APP_ORIGIN: origin }), { status: 403 })
})

test('production-mode Access authenticates real Worker assets and D1 API without development auth', async () => {
  const validHeaders = { 'Cf-Access-Jwt-Assertion': tokens.alice }
  for (const [path, file] of [['/', '../index.html'], ['/app.css', '../src/style.css']]) {
    const result = await mf.dispatchFetch(`${origin}${path}`, { headers: validHeaders })
    assert.equal(result.status, 200)
    assert.equal(await result.text(), await readFile(new URL(file, import.meta.url), 'utf8'))
    assert.equal(result.headers.get('cache-control'), 'no-store')
  }
  const identity = await api<User>('me')
  assert.equal(identity.status, 200)
  assert.equal(identity.data.id, `${issuer}|alice`)
  assert.ok(await db.prepare('SELECT id FROM users WHERE id=?').bind(identity.data.id).first())

  const wrongIssuer = await new SignJWT({ email: 'alice@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer('https://wrong-team.cloudflareaccess.com')
    .setAudience('test-audience').setSubject('alice').setIssuedAt().setExpirationTime('1h').sign(privateKey)
  const wrongAudience = await new SignJWT({ email: 'alice@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(issuer)
    .setAudience('wrong-audience').setSubject('alice').setIssuedAt().setExpirationTime('1h').sign(privateKey)
  for (const path of ['/', '/app.css', '/api/me']) {
    for (const assertion of [undefined, 'invalid-token', wrongIssuer, wrongAudience]) {
      const result = await mf.dispatchFetch(`${origin}${path}`, {
        headers: assertion === undefined ? {} : { 'Cf-Access-Jwt-Assertion': assertion },
      })
      assert.equal(result.status, 401, `${path}: ${assertion === undefined ? 'missing' : 'invalid'} assertion`)
    }
  }
})

test('request byte limits are enforced before JSON decoding', async () => {
  for (const raw of ['{'.repeat(100001), JSON.stringify({ name: 'é'.repeat(50000), color: '#123456' })]) {
    const result = await mf.dispatchFetch(`${origin}/api/bins`, {
      method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': tokens.alice, Origin: origin, 'Content-Type': 'application/json' }, body: raw,
    })
    assert.equal(result.status, 413)
  }
  const malformed = await mf.dispatchFetch(`${origin}/api/bins`, {
    method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': tokens.alice, Origin: origin, 'Content-Type': 'application/json' }, body: '{',
  })
  assert.equal(malformed.status, 400)
})

test('optimistic property updates are atomic, author stamps immutable, history and notes append-only', async () => {
  const p = await createProperty('Concurrent')
  const writes = await Promise.all([
    api<Property>(`properties/${p.id}`, 'PATCH', { version: 1, name: 'First' }),
    api<Property>(`properties/${p.id}`, 'PATCH', { version: 1, name: 'Second' }),
  ])
  assert.deepEqual(writes.map(w => w.status).sort(), [200, 409])
  const d = (await api<Detail>(`properties/${p.id}`)).data
  assert.equal(d.property.version, 2)
  assert.equal(d.property.creatorStamp, user.stamp)
  assert.equal(d.property.creatorId, p.creatorId)
  assert.equal(d.property.createdAt, p.createdAt)
  assert.equal(d.history.length, 2)
  assert.equal(d.history.filter(h => h.action === 'updated').length, 1)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 2, creatorId: 'bob' })).status, 400)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 9007199254740992, name: 'Unsafe version' })).status, 400)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 1.5, name: 'Fractional version' })).status, 400)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 0, name: 'Zero version' })).status, 400)
  await api(`properties/${p.id}/notes`, 'POST', { body: '<script>alert(1)</script> is inert text' })
  const next = (await api<Detail>(`properties/${p.id}`)).data
  assert.equal(next.notes[0].actorStamp, user.stamp)
  assert.equal(next.history.length, 3)
  await assert.rejects(db.prepare("UPDATE properties SET creator_id='bob' WHERE id=?").bind(p.id).run(), /immutable property/)
  await assert.rejects(db.prepare("UPDATE property_history SET action='forged' WHERE property_id=?").bind(p.id).run(), /append-only/)
  await assert.rejects(db.prepare('DELETE FROM property_history WHERE property_id=?').bind(p.id).run(), /append-only/)
  await assert.rejects(db.prepare("UPDATE notes SET body='forged' WHERE property_id=?").bind(p.id).run(), /append-only/)
})

test('formatted money and shorthand save and edit as numeric D1 attributes with cents preserved', async () => {
  const property = await createProperty('Currency round trip', { attributes: { Budget: parseCurrency('10k'), 'Last sold price': parseCurrency('$100,000.25') } })
  assert.equal(property.attributes.Budget, 10000)
  const updated = await api<Property>(`properties/${property.id}`, 'PATCH', {
    version: property.version, attributes: { Budget: parseCurrency(formatCurrency(123456.78)), 'Last sold price': property.attributes['Last sold price'] },
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.data.attributes.Budget, 123456.78)
  const stored = await db.prepare("SELECT json_extract(data,'$.attributes.Budget') AS amount, json_type(data,'$.attributes.Budget') AS type FROM properties WHERE id=?").bind(property.id).first<{ amount: number; type: string }>()
  assert.deepEqual(stored, { amount: 123456.78, type: 'real' })
  const reloaded = (await api<Detail>(`properties/${property.id}`)).data.property
  assert.equal(reloaded.attributes['Last sold price'], 100000.25)
  assert.equal(parseCurrency(formatCurrency(Number(reloaded.attributes.Budget))), 123456.78)
})

test('explicit viewer/editor grants allow collaboration while preserving the original creator and owner bin scope', async () => {
  const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
  const p = await createProperty('Explicit collaboration')
  const bobBin = (await api<Bin[]>('bins', 'GET', undefined, 'bob')).data[0]
  assert.equal((await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'viewer' }, 'bob')).status, 404)
  assert.equal((await api(`properties/${p.id}/members`, 'POST', { userId: 'unknown-user', role: 'editor' })).status, 404)
  assert.equal((await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'owner' })).status, 400)
  assert.equal((await api(`properties/${p.id}/members`, 'POST', { userId: 'system:scheduler', role: 'editor' })).status, 400)
  assert.equal((await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'viewer' })).status, 201)
  assert.equal((await api(`properties/${p.id}`, 'GET', undefined, 'bob')).status, 200)
  assert.equal((await api<Property[]>('properties', 'GET', undefined, 'bob')).data.some(record => record.id === p.id), true)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 1, name: 'Viewer cannot edit' }, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/notes`, 'POST', { body: 'Viewer cannot annotate' }, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/reminders`, 'POST', { title: 'Blocked', dueAt: '2030-01-01T00:00Z', timeZone: 'UTC' }, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/ai`, 'POST', { fields: ['name'], idempotencyKey: 'blocked' }, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/ai-rule`, 'PUT', { enabled: true, triggers: ['creation'], watchedFields: [], fields: ['name'] }, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/members`, 'GET', undefined, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'editor' }, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'editor' })).status, 201)
  assert.equal((await api<Bin[]>(`properties/${p.id}/bins`, 'GET', undefined, 'bob')).data.some(b => b.id === bin.id), true)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 1, binId: bobBin.id }, 'bob')).status, 404)
  const edit = await api<Property>(`properties/${p.id}`, 'PATCH', { version: 1, name: 'Editor changed it', binId: bin.id }, 'bob')
  assert.equal(edit.status, 200)
  assert.equal(edit.data.creatorId, user.id); assert.equal(edit.data.creatorStamp, user.stamp); assert.equal(edit.data.creatorName, user.name)
  assert.equal(edit.data.createdAt, p.createdAt); assert.equal(edit.data.updatedBy, bob.id)
  const authorNote = await api(`properties/${p.id}/notes`, 'POST', { body: 'Original author note' })
  assert.equal(authorNote.status, 201)
  const editorNote = await api(`properties/${p.id}/notes`, 'POST', { body: 'Editor note' }, 'bob')
  assert.equal(editorNote.status, 201)
  const reminder = (await api<Reminder>(`properties/${p.id}/reminders`, 'POST', { title: 'Original author reminder', dueAt: '2030-01-01T00:00Z', timeZone: 'UTC' })).data
  const editedReminder = await api<Reminder>(`properties/${p.id}/reminders/${reminder.id}`, 'PATCH', { title: 'Editor changed reminder' }, 'bob')
  assert.equal(editedReminder.status, 200); assert.equal(editedReminder.data.createdBy, user.id)
  assert.equal((await api(`properties/${p.id}/ai-rule`, 'PUT', { enabled: true, triggers: ['field_change'], watchedFields: ['name'], fields: ['name'] }, 'bob')).status, 200)
  const manualJob = await api<AIJob>(`properties/${p.id}/ai`, 'POST', { fields: ['name'], idempotencyKey: 'editor-authorized' }, 'bob')
  assert.equal(manualJob.status, 202)
  const d = (await api<Detail>(`properties/${p.id}`, 'GET', undefined, 'bob')).data
  assert.equal(d.aiJobs.some(job => job.id === manualJob.data.id), true)
  assert.equal((await api<Detail>(`properties/${p.id}`)).data.aiJobs.some(job => job.id === manualJob.data.id), true)
  assert.equal(d.notes[0].actorStamp, user.stamp)
  assert.equal(d.notes[1].actorStamp, bob.stamp)
  assert.equal(d.history.find(h => h.action === 'updated')!.actorStamp, bob.stamp)
  assert.equal(d.history.filter(h => h.action === 'reminder_updated').at(-1)!.actorId, bob.id)
  assert.equal(d.history.find(h => h.action === 'ai_rule_initialized')!.actorId, bob.id)
  assert.equal(d.history.find(h => h.action === 'ai_job_requested')!.actorId, bob.id)
  assert.equal((await api(`properties/${p.id}/members`, 'POST', { userId: user.id, role: 'viewer' }, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE', undefined, 'bob')).status, 403)
  assert.equal((await api(`properties/${p.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')).status, 200)
  assert.equal((await api(`properties/${p.id}`, 'GET', undefined, 'bob')).status, 404)
  assert.equal((await api(`properties/${p.id}/bins`, 'GET', undefined, 'bob')).status, 404)
  assert.equal((await api<Property[]>('properties', 'GET', undefined, 'bob')).data.some(record => record.id === p.id), false)
  assert.equal((await api<Detail>(`properties/${p.id}`)).data.history.some(h => h.action === 'member_removed'), true)
})

test('ambiguous addresses stay unlocated until a signed provider candidate is selected', async () => {
  const p = await createProperty('Address draft')
  assert.equal(p.enteredAddress, '123 Main'); assert.equal(p.verificationStatus, 'ambiguous'); assert.equal(p.latitude, null)
  assert.match(p.verificationMessage!, /Multiple US Census matches/)
  assert.equal((await api('properties', 'POST', { name: 'Forged', enteredAddress: 'x', binId: bin.id, latitude: 42, verificationStatus: 'verified' })).status, 400)
  const search = await api<{ candidates: AddressCandidate[]; message: string }>('addresses/search', 'POST', { query: '123 Main' })
  assert.equal(search.status, 200)
  assert.equal(search.data.candidates.length, 2)
  assert.equal(search.data.candidates[0].verified, true)
  assert.equal(search.data.candidates[1].verified, true)
  assert.match(search.data.message, /street-interpolated.*not rooftop.*legal address validation/)
  assert.match(search.data.candidates[0].message, /Explicit selection/)
  const verified = await api<Property>(`properties/${p.id}`, 'PATCH', { version: 1, addressToken: search.data.candidates[0].token })
  assert.equal(verified.status, 200); assert.equal(verified.data.latitude, 40.1); assert.equal(verified.data.enteredAddress, '123 Main')
  assert.equal(verified.data.normalizedAddress, '123 Main St, Springfield')
  const map = (await api<{ propertyId?: string; latitude: number }[]>('layers/properties/features')).data
  assert.equal(map.find(feature => feature.propertyId === p.id)?.latitude, 40.1)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 2, enteredAddress: 'different', addressToken: search.data.candidates[0].token })).status, 400)
  assert.equal((await api(`properties/${p.id}`, 'PATCH', { version: 2, addressToken: 'forged' })).status, 400)
  const bobBins = (await api<Bin[]>('bins', 'GET', undefined, 'bob')).data
  assert.equal((await api('properties', 'POST', { name: 'Borrow token', enteredAddress: '123 Main', binId: bobBins[0].id, addressToken: search.data.candidates[0].token }, 'bob')).status, 400)
  const moved = await api<Property>(`properties/${p.id}`, 'PATCH', { version: 2, enteredAddress: 'Changed' })
  assert.equal(moved.status, 422)
  assert.equal((await api<Detail>(`properties/${p.id}`)).data.property.latitude, 40.1)
  const secondMatch = await createProperty('Selected second Census match', { addressToken: search.data.candidates[1].token })
  assert.equal(secondMatch.verificationStatus, 'verified'); assert.equal(secondMatch.latitude, 41.2)
  assert.equal((await api<{ propertyId?: string }[]>('layers/properties/features')).data.some(feature => feature.propertyId === secondMatch.id), true)
  const expiredToken = await new SignJWT({ query: '123 Main', normalized: 'Fake', latitude: 1, longitude: 2, verified: true })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(user.id).setIssuer('reops-address').setAudience('property-selection').setIssuedAt().setExpirationTime(1).sign(new TextEncoder().encode(signingSecret))
  assert.equal((await api('properties', 'POST', { name: 'Expired', enteredAddress: '123 Main', binId: bin.id, addressToken: expiredToken })).status, 400)
})

test('unique matches are automatically geocoded on create and address edits, then persisted in D1', async () => {
  const created = await createProperty('Automatically located', { enteredAddress: 'Single match' })
  assert.equal(created.verificationStatus, 'verified')
  assert.equal(created.enteredAddress, 'Single match')
  assert.equal(created.normalizedAddress, '456 OAK ST, SPRINGFIELD, NY, 12345')
  assert.equal(created.latitude, 41.2); assert.equal(created.longitude, -72.3)
  assert.match(created.verificationMessage!, /Automatically geocoded/)
  const stored = await db.prepare('SELECT data FROM properties WHERE id=?').bind(created.id).first<{ data: string }>()
  assert.deepEqual(JSON.parse(stored!.data), created)
  assert.equal((await api<{ propertyId?: string }[]>('layers/properties/features')).data.some(feature => feature.propertyId === created.id), true)

  const draft = await createProperty('Empty address draft', { enteredAddress: '' })
  assert.equal(draft.verificationStatus, 'unverified')
  assert.equal(draft.latitude, null)
  const edited = await api<Property>(`properties/${draft.id}`, 'PATCH', { version: draft.version, enteredAddress: 'Single match' })
  assert.equal(edited.status, 200); assert.equal(edited.data.latitude, 41.2)
  assert.equal(edited.data.normalizedAddress, created.normalizedAddress)
  const untouched = await api<Property>(`properties/${created.id}`, 'PATCH', { version: created.version, name: 'Updated name' })
  assert.equal(untouched.data.verificationStatus, 'verified')
  assert.equal(untouched.data.latitude, created.latitude)
  assert.equal(untouched.data.longitude, created.longitude)
})

test('scheduled work backfills old unlocated properties without changing already located records', async () => {
  const draft = await createProperty('Legacy address', { enteredAddress: '' })
  await db.prepare("UPDATE properties SET data=json_set(data,'$.enteredAddress',?) WHERE id=?").bind('Single match', draft.id).run()
  let work!: Promise<unknown>
  await worker.scheduled({} as ScheduledController, env, { waitUntil(promise) { work = promise } } as ExecutionContext)
  await work
  const located = (await api<Detail>(`properties/${draft.id}`)).data
  assert.equal(located.property.verificationStatus, 'verified')
  assert.equal(located.property.latitude, 41.2)
  assert.equal(located.property.version, draft.version + 1)
  assert.equal(located.property.updatedBy, 'system:geocoder')
  assert.equal(located.history.at(-1)?.actorStamp, 'SYSTEM-GEOCODER')
  assert.equal((await api<{ propertyId?: string }[]>('layers/properties/features')).data.some(feature => feature.propertyId === draft.id), true)
  await worker.scheduled({} as ScheduledController, env, { waitUntil(promise) { work = promise } } as ExecutionContext)
  await work
  assert.equal((await api<Detail>(`properties/${draft.id}`)).data.property.version, draft.version + 1)
  assert.equal((await api<Detail>(`properties/${draft.id}`)).data.history.length, located.history.length)
})

test('scheduled geocoding retries provider outages without saving false coordinates', async () => {
  const draft = await createProperty('Retry old address', { enteredAddress: '' })
  const philly = await api<Property>('properties', 'POST', { enteredAddress: 'Philadelphia scheduler fixture', binId: bin.id })
  assert.equal(philly.status, 201)
  await db.prepare("UPDATE properties SET data=json_set(data,'$.enteredAddress',?) WHERE id=?").bind('Retry match', draft.id).run()
  censusFailures = 1
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    let work!: Promise<unknown>
    await worker.scheduled({} as ScheduledController, env, { waitUntil(promise) { work = promise } } as ExecutionContext)
    await assert.rejects(work, /geocoding unavailable/)
    assert.equal(censusFailures, 0)
    assert.equal(censusCalls.at(-1), 'Retry match')
    assert.equal((await api<Detail>(`properties/${draft.id}`)).data.property.verificationStatus, 'unverified')
    assert.equal(await db.prepare("SELECT count(*) AS count FROM property_gps WHERE normalized_query='RETRY MATCH'").first('count'), 0)
    assert.equal((await api<Detail>(`properties/${philly.data.id}`)).data.enrichment[0].status, 'unavailable')
    await scheduleEnrichment({ ...env, PHILADELPHIA_OPA_ENABLED: 'true' })
    assert.equal((await api<Detail>(`properties/${philly.data.id}`)).data.enrichment[0].status, 'pending')
    await processEnrichmentJobs(env)
    assert.equal((await api<Detail>(`properties/${philly.data.id}`)).data.enrichment[0].status, 'unavailable')
    await worker.scheduled({} as ScheduledController, env, { waitUntil(promise) { work = promise } } as ExecutionContext)
    await work
    const located = (await api<Detail>(`properties/${draft.id}`)).data.property
    assert.equal(located.verificationStatus, 'verified')
    assert.equal(located.latitude, 41.2)
    assert.equal(located.version, draft.version + 1)
  } finally { globalThis.fetch = originalFetch }
})

test('Census cache reuses conservatively normalized queries and canonical single-match aliases without fetching', async () => {
  const count = censusCalls.length
  const query = '  123   main  '
  const cached = await api<{ candidates: AddressCandidate[] }>('addresses/search', 'POST', { query })
  assert.equal(cached.status, 200)
  assert.equal(censusCalls.length, count)
  assert.deepEqual(cached.data.candidates.map(c => c.label), ['123 Main St, Springfield', '123 Main Street, Other City'])
  const selected = await createProperty('Normalized cache hit', { enteredAddress: query, addressToken: cached.data.candidates[0].token })
  assert.equal(selected.enteredAddress, query)
  assert.equal(selected.verificationStatus, 'verified')
  const selectedAgain = await api<Property>(`properties/${selected.id}`, 'PATCH', { version: selected.version, enteredAddress: query, addressToken: cached.data.candidates[0].token })
  assert.equal(selectedAgain.status, 200)
  assert.equal(selectedAgain.data.enteredAddress, query)
  const edited = await api<Property>(`properties/${selected.id}`, 'PATCH', { version: selectedAgain.data.version, name: 'Unrelated edit preserves selected whitespace query' })
  assert.equal(edited.status, 200)
  assert.equal(edited.data.enteredAddress, query)
  assert.equal(edited.data.verificationStatus, 'verified')
  assert.equal(edited.data.latitude, selected.latitude)
  assert.equal(edited.data.longitude, selected.longitude)
  assert.equal((await api('properties', 'POST', { name: 'Cache token mismatch', enteredAddress: '123 Main', binId: bin.id, addressToken: cached.data.candidates[0].token })).status, 400)
  const bobCached = await api<{ candidates: AddressCandidate[] }>('addresses/search', 'POST', { query }, 'bob')
  assert.equal(censusCalls.length, count)
  assert.equal((await api('properties', 'POST', { name: 'Wrong user cached token', enteredAddress: query, binId: bin.id, addressToken: bobCached.data.candidates[0].token })).status, 400)
  const rows = await db.prepare('SELECT * FROM property_gps WHERE normalized_query=? ORDER BY match_order').bind('123 MAIN').all()
  assert.equal(rows.results.length, 2)
  for (const row of rows.results) {
    assert.equal(row.provider, 'US Census Geocoder')
    assert.equal(row.benchmark, 'Public_AR_Current')
    assert.ok(Number.isFinite(Date.parse(row.fetched_at as string)))
  }
  await api('addresses/search', 'POST', { query: 'Single match' })
  const afterSingle = censusCalls.length
  const alias = await api<{ candidates: AddressCandidate[] }>('addresses/search', 'POST', { query: ' 456 oak st, springfield, ny, 12345 ' })
  assert.equal(alias.status, 200)
  assert.equal(alias.data.candidates[0].latitude, 41.2)
  assert.equal(censusCalls.length, afterSingle)
  for (const distinct of ['123 Main #1', '123 Main #2', '123 Main,', '123 Main St']) {
    await api('addresses/search', 'POST', { query: distinct })
    assert.equal(censusCalls.at(-1), distinct)
  }
  assert.equal(censusCalls.length, afterSingle + 4)
})

test('stale concurrent reminder state changes return a conflict without overwriting the winner', async () => {
  const localEnv = { ...env, DEV_AUTH: 'true', ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined }
  const localApi = async <T>(path: string, method = 'GET', value?: unknown, database: D1Database = db) => {
    const res = await worker.fetch(new Request(`http://127.0.0.1/api/${path}`, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1' },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    }), { ...localEnv, DB: database }, {} as ExecutionContext)
    return { status: res.status, data: await res.json() as T }
  }
  const localBin = (await localApi<Bin[]>('bins')).data[0]
  const p = (await localApi<Property>('properties', 'POST', {
    name: 'Concurrent reminder edits', enteredAddress: '123 Main', unlocatedDraft: true, binId: localBin.id, tags: ['lead'], attributes: { price: 100, active: true },
  })).data
  const reminder = await localApi<Reminder>(`properties/${p.id}/reminders`, 'POST', {
    title: 'Original title', dueAt: '2030-01-01T10:00:00Z', timeZone: 'UTC',
  })
  assert.equal(reminder.status, 201)
  let releaseInitialReads!: () => void
  let releaseStaleUpdate!: () => void
  let initialReadCount = 0
  const initialReads = new Promise<void>(resolve => { releaseInitialReads = resolve })
  const winningUpdate = new Promise<void>(resolve => { releaseStaleUpdate = resolve })
  const readReminder = 'SELECT * FROM reminders WHERE id=? AND property_id=?'
  const controlledDB = new Proxy(db, {
    get(target, property) {
      if (property !== 'prepare') return Reflect.get(target, property, target)
      return (query: string) => {
        const wrap = (statement: D1PreparedStatement, values: unknown[] = []): D1PreparedStatement => new Proxy(statement, {
          get(targetStatement, member) {
            if (member === 'bind') return (...boundValues: Parameters<D1PreparedStatement['bind']>) => wrap(targetStatement.bind(...boundValues), boundValues)
            if (query === readReminder && member === 'first') return async (...args: never[]) => {
              const result = await targetStatement.first(...args)
              if (++initialReadCount === 2) releaseInitialReads()
              await initialReads
              return result
            }
            if (query.startsWith('UPDATE reminders SET') && member === 'first') return async (...args: never[]) => {
              if (values[0] === 'cancelled') await winningUpdate
              const result = await targetStatement.first(...args)
              if (values[0] === 'completed') releaseStaleUpdate()
              return result
            }
            const result = Reflect.get(targetStatement, member, targetStatement)
            return typeof result === 'function' ? result.bind(targetStatement) : result
          },
        })
        return wrap(target.prepare(query))
      }
    },
  }) as D1Database
  const patches = await Promise.all([
    localApi<Reminder>(`properties/${p.id}/reminders/${reminder.data.id}`, 'PATCH', { state: 'completed' }, controlledDB),
    localApi<Reminder>(`properties/${p.id}/reminders/${reminder.data.id}`, 'PATCH', { state: 'cancelled' }, controlledDB),
  ])
  assert.deepEqual(patches.map(result => result.status).sort(), [200, 409])
  const result = await localApi<Detail>(`properties/${p.id}`)
  assert.equal(result.data.reminders.find(item => item.id === reminder.data.id)!.state, 'completed')
})

test('Census no/invalid matches and provider failures never become successful cache entries; drafts remain available', async () => {
  for (const query of ['No matches', 'Invalid matches', 'Provider non-OK', 'Provider redirect', 'Malformed JSON', 'Malformed result', 'Null result']) {
    const beforeCalls = censusCalls.length
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await api<{ candidates?: AddressCandidate[]; message?: string }>('addresses/search', 'POST', { query })
      if (query === 'No matches' || query === 'Invalid matches') {
        assert.equal(result.status, 200)
        assert.deepEqual(result.data.candidates, [])
        assert.match(result.data.message!, /unverified draft/)
      } else {
        assert.equal(result.status, 502)
        assert.match(JSON.stringify(result.data), /draft can still be saved/)
      }
    }
    assert.equal(censusCalls.length, beforeCalls + 2)
    assert.equal(await db.prepare('SELECT COUNT(*) AS count FROM property_gps WHERE normalized_query=?').bind(query.toUpperCase()).first('count'), 0)
    const draft = await createProperty(query, { enteredAddress: query })
    assert.equal(draft.verificationStatus, query === 'No matches' || query === 'Invalid matches' ? 'failed' : 'unverified')
    assert.match(draft.verificationMessage!, query === 'No matches' || query === 'Invalid matches' ? /No valid US Census matches/ : /geocoding unavailable.*retry automatically/i)
    assert.equal(draft.latitude, null)
    assert.equal((await api<{ propertyId?: string }[]>('layers/properties/features')).data.some(feature => feature.propertyId === draft.id), false)
  }
})

test('Census request timeout and network errors are recoverable and do not cache results', async () => {
  const originalFetch = globalThis.fetch
  try {
    for (const failure of [new DOMException('Timed out', 'TimeoutError'), new TypeError('Network unavailable')]) {
      globalThis.fetch = (async (_input, options) => {
        assert.equal(options?.method, 'GET')
        assert.equal(options?.redirect, 'manual')
        assert.ok(options?.signal instanceof AbortSignal)
        throw failure
      }) as typeof fetch
      await assert.rejects(searchAddress({ ...env, ADDRESS_TOKEN_SECRET: signingSecret }, user, 'Timeout query'), /draft can still be saved/)
      assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM property_gps WHERE normalized_query='TIMEOUT QUERY'").first('count'), 0)
    }
  } finally { globalThis.fetch = originalFetch }
})

test('oversized Census response streams are cancelled and never cached', async () => {
  const originalFetch = globalThis.fetch
  let chunks = 0, cancelled = false
  try {
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks++
        controller.enqueue(new Uint8Array(25000).fill(120))
      },
      cancel() { cancelled = true },
    }))) as typeof fetch
    await assert.rejects(searchAddress({ ...env, ADDRESS_TOKEN_SECRET: signingSecret }, user, 'Oversized query'), /draft can still be saved/)
    assert.equal(cancelled, true)
    assert.ok(chunks <= 6)
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM property_gps WHERE normalized_query='OVERSIZED QUERY'").first('count'), 0)
  } finally { globalThis.fetch = originalFetch }
})

test('address signing requires a secret of at least 32 characters and reports a short one as unconfigured', async () => {
  const minimum = 'x'.repeat(32)
  const signed = await new SignJWT({ query: '123 Main', normalized: '123 Main St', verified: true, latitude: 40.1, longitude: -73.2 })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(user.id).setIssuer('reops-address').setAudience('property-selection')
    .setIssuedAt().setExpirationTime('15m').sign(new TextEncoder().encode(minimum))
  const beforeCalls = censusCalls.length
  for (const secret of [undefined, '', minimum.slice(1)]) {
    const configured = { ...env, ADDRESS_TOKEN_SECRET: secret }
    await assert.rejects(searchAddress(configured, user, '123 Main'), { status: 503, message: /signing is not configured/ })
    // A misconfigured key must surface as 503, not be disguised as an invalid selection.
    await assert.rejects(addressSelection(configured, user, '123 Main', signed), { status: 503, message: /signing is not configured/ })
  }
  assert.equal(censusCalls.length, beforeCalls)
  const selected = await addressSelection({ ...env, ADDRESS_TOKEN_SECRET: minimum }, user, '123 Main', signed)
  assert.equal(selected.verificationStatus, 'verified')

  // Route level: research has no unsigned path (single matches still carry a signed candidate), while saving
  // a unique address geocodes server-side without signing.
  const local = { ...env, DEV_AUTH: 'true', APP_ORIGIN: 'http://127.0.0.1:5173', ADDRESS_TOKEN_SECRET: minimum.slice(1) }
  const post = (path: string, body: unknown) => worker.fetch(new Request(`http://127.0.0.1/api/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' }, body: JSON.stringify(body),
  }), local, {} as ExecutionContext)
  const search = await post('addresses/search', { query: 'Single match' })
  assert.equal(search.status, 503); assert.match(JSON.stringify(await search.json()), /signing is not configured/)
  const research = await post('research', { enteredAddress: '123 Main', county: 'philadelphia', addressToken: signed })
  assert.equal(research.status, 503); assert.match(JSON.stringify(await research.json()), /signing is not configured/)
  const unsigned = await post('research', { enteredAddress: '123 Main', county: 'philadelphia' })
  assert.equal(unsigned.status, 400); assert.match(JSON.stringify(await unsigned.json()), /Search and select a geocoded address/)
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    const bins = await (await worker.fetch(new Request('http://127.0.0.1/api/bins'), local, {} as ExecutionContext)).json() as Bin[]
    const saved = await post('properties', { name: 'Unique without signing', enteredAddress: 'Single match', binId: bins[0].id, allowDuplicate: true })
    assert.equal(saved.status, 201)
    assert.equal((await saved.json() as Property).verificationStatus, 'verified')
  } finally { globalThis.fetch = originalFetch }
})

test('address selection rejects invalid coordinates and wrong token claims even when signed', async () => {
  const key = new TextEncoder().encode(signingSecret)
  const base = { query: '123 Main', normalized: '123 Main St', verified: true, latitude: 40.1, longitude: -73.2 }
  const badPayloads = [
    { latitude: 91 }, { longitude: -181 }, { latitude: NaN }, { longitude: Infinity },
    { latitude: '40.1' }, { longitude: null }, { normalized: '' }, { verified: 'true' },
  ]
  for (const changes of badPayloads) {
    const signed = await new SignJWT({ ...base, ...changes }).setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id).setIssuer('reops-address').setAudience('property-selection').setIssuedAt().setExpirationTime('15m').sign(key)
    await assert.rejects(addressSelection({ ...env, ADDRESS_TOKEN_SECRET: signingSecret }, user, '123 Main', signed), /Invalid, expired, or mismatched/)
  }
  for (const claim of ['issuer', 'audience', 'subject', 'expiry', 'issuedAt']) {
    let jwt = new SignJWT(base).setProtectedHeader({ alg: 'HS256' })
      .setSubject(claim === 'subject' ? 'someone-else' : user.id)
      .setIssuer(claim === 'issuer' ? 'wrong' : 'reops-address')
      .setAudience(claim === 'audience' ? 'wrong' : 'property-selection')
    if (claim !== 'issuedAt') jwt = jwt.setIssuedAt()
    if (claim !== 'expiry') jwt = jwt.setExpirationTime('15m')
    const signed = await jwt.sign(key)
    await assert.rejects(addressSelection({ ...env, ADDRESS_TOKEN_SECRET: signingSecret }, user, '123 Main', signed), /Invalid, expired, or mismatched/)
  }
})

test('area lookup enforces property access and inputs and fetches public data in the production Worker runtime', async () => {
  const beforeCalls = cartoCalls
  const draft = await createProperty('Area lookup draft')
  assert.equal((await api(`properties/${draft.id}/area?county=philadelphia`, 'POST', undefined, 'bob')).status, 404)
  assert.equal((await api(`properties/${draft.id}/area?county=philadelphia`, 'POST')).status, 400)
  const search = await api<{ candidates: AddressCandidate[] }>('addresses/search', 'POST', { query: '123 Main' })
  const located = await createProperty('Area lookup selected Census match', { addressToken: search.data.candidates[0].token })
  assert.equal((await api(`properties/${located.id}/area?county=philadelphia`, 'POST', undefined, 'bob')).status, 404)
  assert.equal((await api(`properties/${located.id}/area?county=unsupported`, 'POST')).status, 400)
  assert.equal((await api(`properties/${located.id}/area?county=philadelphia`, 'POST', undefined, 'alice', { Origin: 'https://evil.example' })).status, 403)
  assert.equal((await api(`properties/${located.id}/area?county=philadelphia`)).status, 404)
  assert.equal(cartoCalls, beforeCalls)
  const area = await api<PropertyArea>(`properties/${located.id}/area?county=philadelphia`, 'POST')
  assert.equal(area.status, 200)
  assert.equal(area.data.county, 'philadelphia')
  assert.equal(cartoCalls, beforeCalls + 9)
  assert.equal(area.data.sources.filter(source => source.status === 'ok').length, 9)
  assert.equal(area.data.sources.some(source => source.status === 'unavailable'), false)
  for (const source of area.data.sources.filter(source => source.status === 'ok')) {
    assert.deepEqual(source.records, [])
    assert.equal(source.limited, false)
  }
  const searchRow = await db.prepare('SELECT * FROM area_searches WHERE property_id=?').bind(located.id).first<{ id: string; user_id: string; latitude: number; longitude: number; radius_meters: number; cutoff: string; fetched_at: string }>()
  assert.ok(searchRow)
  assert.equal(searchRow.user_id, user.id)
  assert.equal(searchRow.latitude, located.latitude)
  assert.equal(searchRow.longitude, located.longitude)
  assert.equal(searchRow.radius_meters, 402.336)
  assert.equal(searchRow.cutoff, area.data.cutoff)
  assert.equal(searchRow.fetched_at, area.data.fetchedAt)
  const storedSources = await db.prepare('SELECT status, date_field FROM area_search_sources WHERE search_id=? ORDER BY source_index').bind(searchRow.id).all<{ status: string; date_field: string | null }>()
  assert.equal(storedSources.results.length, area.data.sources.length)
  assert.equal(storedSources.results[0].date_field, 'recording_date')
  const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
  assert.equal((await api(`properties/${located.id}/members`, 'POST', { userId: bob.id, role: 'viewer' })).status, 201)
  areaFixture = true
  try {
    const viewer = await api<PropertyArea>(`properties/${located.id}/area?county=philadelphia`, 'POST', undefined, 'bob')
    assert.equal(viewer.status, 200)
    const saved = await db.prepare('SELECT id,user_id FROM area_searches WHERE property_id=? AND user_id=?').bind(located.id, bob.id).first<{ id: string; user_id: string }>()
    assert.ok(saved)
    const rows = await db.prepare('SELECT c.data FROM area_search_records r JOIN area_record_content c ON c.hash=r.content_hash WHERE r.search_id=?').bind(saved.id).all<{ data: string }>()
    assert.equal(rows.results.length, 9)
    assert.deepEqual(JSON.parse(rows.results[0].data), { id: 1, address: 'Example nearby' })
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM area_record_content').first<{ count: number }>())?.count, 1)
  } finally {
    areaFixture = false
    await api(`properties/${located.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
  }
  const edited = await api<Property>(`properties/${located.id}`, 'PATCH', { version: located.version, enteredAddress: 'Single match' })
  assert.equal(edited.status, 200)
  assert.notEqual(edited.data.latitude, located.latitude)
  const originalCenter = await db.prepare('SELECT latitude,longitude FROM area_searches WHERE id=?').bind(searchRow.id).first<{ latitude: number; longitude: number }>()
  assert.deepEqual(originalCenter, { latitude: located.latitude, longitude: located.longitude })
})

test('unsaved research validates identity, origin and address selection without property-linked writes', async () => {
  const counts = async () => Promise.all(['properties', 'area_searches', 'property_enrichment_jobs', 'property_source_records'].map(table =>
    db.prepare(`SELECT count(*) AS total FROM ${table}`).first('total')))
  const before = await counts()
  const match = (await api<{ candidates: AddressCandidate[] }>('addresses/search', 'POST', { query: 'Philadelphia exact' })).data.candidates[0]
  const body = { enteredAddress: 'Philadelphia exact', county: 'philadelphia', addressToken: match.token }
  const result = await api<PropertyResearch>('research', 'POST', body)
  assert.equal(result.status, 200)
  assert.equal(result.data.location.latitude, 40.04)
  assert.equal(result.data.enteredAddress, 'Philadelphia exact')
  assert.equal(result.data.assessment.status, 'disabled')
  assert.equal(result.data.assessment.data, null)
  assert.equal(result.data.area.radiusMeters, 402.336)
  assert.equal((await api('research', 'POST', body, 'not-a-token')).status, 401)
  assert.equal((await api('research', 'POST', body, 'bob')).status, 400)
  assert.equal((await api('research', 'POST', body, 'alice', { Origin: 'https://evil.example' })).status, 403)
  assert.equal((await api('research', 'POST', body, 'alice', { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await api('research', 'POST', { ...body, enteredAddress: 'Different address' })).status, 400)
  assert.equal((await api('research', 'POST', { ...body, county: 'constructor' })).status, 400)
  assert.equal((await api('research', 'POST', { ...body, addressToken: undefined })).status, 400)
  assert.equal((await api('research', 'POST', { ...body, latitude: 1 })).status, 400)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => upstream(new Request(input, init))
  try {
    const enabled = await worker.fetch(new Request(`${origin}/api/research`, {
      method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': tokens.alice, 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(body),
    }), { ...env, ACCESS_TEAM_DOMAIN: 'test-team.cloudflareaccess.com', ACCESS_AUD: 'test-audience', APP_ORIGIN: origin,
      ADDRESS_TOKEN_SECRET: signingSecret, PHILADELPHIA_OPA_ENABLED: 'true' }, {} as ExecutionContext)
    assert.equal(enabled.status, 200)
    const data = await enabled.json() as PropertyResearch
    assert.equal(data.assessment.data?.owner_1, 'Synthetic Research Owner')
    assert.equal(data.subjectSources?.length, 8)
    assert.ok(data.subjectSources!.every(source => source.scope === 'subject' && source.status === 'ok'))
  } finally { globalThis.fetch = originalFetch }
  assert.deepEqual(await counts(), before)
})

test('unsaved exact assessment reuses permission gates, allowlist and unambiguous unit matching', async () => {
  const location = { normalizedAddress: '810 SUSQUEHANNA RD, PHILADELPHIA, PA, 19111-1342',
    latitude: 40.04, longitude: -75.13, verificationStatus: 'verified' as const, verificationMessage: null }
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => upstream(new Request(input, init))
  try {
    const calls = opaCalls.length
    const disabled = await researchAssessment(env, location)
    assert.equal(disabled.status, 'disabled')
    assert.equal(disabled.lookupUrl, 'https://property.phila.gov/?address=810+SUSQUEHANNA+RD%2C+PHILADELPHIA%2C+PA%2C+19111-1342')
    assert.equal(disabled.url, 'https://opendataphilly.org/datasets/philadelphia-properties-and-assessment-history/')
    assert.equal(opaCalls.length, calls)
    const enabled = { ...env, PHILADELPHIA_OPA_ENABLED: 'true' }
    opaMode = 'exact'
    const exact = await researchAssessment(enabled, location)
    assert.equal(exact.status, 'ok')
    assert.equal(exact.lookupUrl, disabled.lookupUrl)
    assert.equal(exact.url, disabled.url)
    assert.equal(exact.data?.market_value, 236240)
    assert.equal(exact.data?.owner_1, 'Synthetic Research Owner')
    assert.equal(exact.data?.mailing_address_1, '1 TEST ST')
    assert.equal(exact.data?.unrequested_field, undefined)
    for (const [mode, status] of [['none', 'no_match'], ['ambiguous', 'manual_review'], ['unit', 'manual_review'], ['invalid', 'unavailable']] as const) {
      opaMode = mode
      const result = await researchAssessment(enabled, location)
      assert.equal(result.status, status)
      assert.equal(result.data, null)
    }
  } finally { globalThis.fetch = originalFetch; opaMode = 'exact' }
})

test('property creation atomically saves private contacts, idempotent retries and explicit reuse', async () => {
  const body = { enteredAddress: 'Contact integration draft', unlocatedDraft: true, binId: bin.id, idempotencyKey: crypto.randomUUID(),
    contacts: [{ name: 'SYNTHETIC OWNER', mailingAddress: '1 TEST ST, PHILADELPHIA PA 19107', phones: ['215-555-0101'], emails: ['owner@example.test'], relationship: 'owner', notes: 'Review title before outreach.' }] }
  const created = await api<Property>('properties', 'POST', body)
  assert.equal(created.status, 201)
  const original = (await api<Detail>(`properties/${created.data.id}`)).data.contacts!
  assert.equal(original.length, 1)
  assert.equal(original[0].phones[0], '215-555-0101')
  const retry = await api<Property>('properties', 'POST', body)
  assert.equal(retry.data.id, created.data.id)
  assert.equal((await api<Detail>(`properties/${created.data.id}`)).data.contacts!.length, 1)
  const search = { name: 'synthetic owner', mailingAddress: '1 Test St. Philadelphia PA 19107' }
  const match = await api<Contact[]>('contacts/matches', 'POST', search)
  assert.deepEqual(match.data.map(contact => contact.id), [original[0].id])
  assert.deepEqual((await api('contacts/matches', 'POST', search, 'bob')).data, [])
  assert.equal((await api('contacts/matches', 'POST', { ...search, ownerId: user.id })).status, 400)
  assert.equal((await api('contacts/matches', 'POST', search, 'alice', { Origin: 'https://evil.example' })).status, 403)
  const reused = await createProperty('Reuse contact', { contacts: [{ existingId: original[0].id, relationship: 'seller', notes: 'Prior transaction.' }] })
  assert.equal((await api<Detail>(`properties/${reused.id}`)).data.contacts![0].id, original[0].id)
  const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
  await api(`properties/${created.data.id}/members`, 'POST', { userId: bob.id, role: 'editor' })
  assert.deepEqual((await api<Detail>(`properties/${created.data.id}`, 'GET', undefined, 'bob')).data.contacts, [])
  const bobBin = (await api<Bin[]>('bins', 'GET', undefined, 'bob')).data[0]
  const before = await db.prepare('SELECT count(*) AS total FROM properties').first('total')
  const forbidden = await api('properties', 'POST', { ...body, enteredAddress: 'Other private contact draft', binId: bobBin.id,
    idempotencyKey: crypto.randomUUID(), contacts: [{ existingId: original[0].id, relationship: 'owner', notes: '' }] }, 'bob')
  assert.equal(forbidden.status, 404)
  assert.equal(await db.prepare('SELECT count(*) AS total FROM properties').first('total'), before)
  await api(`properties/${created.data.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
})

test('safe owner-scoped layer configuration and saved preferences persist server-side', async () => {
  const layerInput = { name: 'Owner layer', color: '#12abcd', source: 'layer_points', latitudeField: 'latitude', longitudeField: 'longitude', labelField: 'label', filterableAttributes: ['category'],
    features: [{ label: 'Office', latitude: 1, longitude: 2, attributes: { category: 'office' } }] }
  const created = await api<Layer>('layers', 'POST', layerInput)
  assert.equal(created.status, 201)
  assert.equal((await api('layers', 'POST', { ...layerInput, source: 'users; DROP TABLE users' })).status, 400)
  assert.equal((await api('layers', 'POST', { ...layerInput, labelField: 'owner_id' })).status, 400)
  assert.equal((await api('layers', 'POST', { ...layerInput, features: [{ label: 'Bad', latitude: 91, longitude: 2 }] })).status, 400)
  const features = (await api<{ label: string }[]>(`layers/${created.data.id}/features`)).data
  assert.equal(features[0].label, 'Office')
  assert.equal((await api(`layers/${created.data.id}/features`, 'GET', undefined, 'bob')).status, 404)
  assert.equal((await api<Layer[]>('layers', 'GET', undefined, 'bob')).data.length, 1)
  const view = (await api<SavedView>('view')).data
  view.columns = ['name', 'attributes.price']; view.layers = ['properties', created.data.id]
  view.researchColumns = { permits: ['status', 'permitnumber', 'address'], deeds: ['grantors', 'grantees', 'recording_date'] }
  assert.equal((await api('view', 'PUT', view)).status, 200)
  assert.deepEqual((await api('view')).data, view)
  assert.notDeepEqual((await api('view', 'GET', undefined, 'bob')).data, view)
  assert.equal((await api('view', 'PUT', { ...view, columns: ['secret'] })).status, 400)
  assert.equal((await api('view', 'PUT', { ...view, researchColumns: { permits: ['owner_id'] } })).status, 400)
  assert.equal((await api('view', 'PUT', { ...view, researchColumns: { permits: ['status', 'status'] } })).status, 400)
  assert.equal((await api('view', 'PUT', { ...view, researchColumns: { unknown: [] } })).status, 400)
  assert.equal((await api('view', 'PUT', view, 'bob')).status, 400)
})

test('saved bin filters accept shared-owner catalogs without granting bin mutation privileges', async () => {
  const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
  const p = await createProperty('Shared owner bin filter')
  const extra = await api<Bin>('bins', 'POST', { name: 'Shared owner unused stage', color: '#654321' })
  assert.equal(extra.status, 201)
  const view = (await api<SavedView>('view', 'GET', undefined, 'bob')).data
  view.filters.binId = extra.data.id
  assert.equal((await api('view', 'PUT', view, 'bob')).status, 404)
  await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'viewer' })
  assert.equal((await api<Bin[]>(`properties/${p.id}/bins`, 'GET', undefined, 'bob')).data.some(b => b.id === extra.data.id), true)
  assert.equal((await api('view', 'PUT', view, 'bob')).status, 200)
  assert.equal((await api<SavedView>('view', 'GET', undefined, 'bob')).data.filters.binId, extra.data.id)
  assert.equal((await api(`bins/${extra.data.id}`, 'PATCH', { name: 'Cannot manage shared bins' }, 'bob')).status, 404)
  await api(`properties/${p.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
  assert.equal((await api('view', 'PUT', view, 'bob')).status, 404)
  view.filters.binId = (await api<Bin[]>('bins', 'GET', undefined, 'bob')).data[0].id
  assert.equal((await api('view', 'PUT', view, 'bob')).status, 200)
})

test('cron reminder delivery has atomic persisted notifications, stable authors, and no redelivery', async () => {
  const p = await createProperty('Reminders')
  const created = await api<Reminder>(`properties/${p.id}/reminders`, 'POST', { title: 'Call owner', dueAt: '2020-01-01T10:00:00-05:00', timeZone: 'America/New_York' })
  assert.equal(created.status, 201); assert.equal(created.data.dueAt, '2020-01-01T15:00:00.000Z')
  const rid = created.data.id
  assert.equal((await api(`properties/${p.id}/reminders`, 'POST', { title: 'Bad', dueAt: '2026-01-01T10:00', timeZone: 'UTC' })).status, 400)
  assert.equal((await api(`properties/${p.id}/reminders`, 'POST', { title: 'Bad date', dueAt: '2026-02-30T10:00Z', timeZone: 'UTC' })).status, 400)
  for (const invalid of ['2026-02-31T10:00Z', '2026-02-01T25:00Z', '2026-02-01T24:00Z', '2026-02-01T10:61Z', '2026-02-01T10:00:61Z', '2026-02-01T10:00+24:00', '2026-02-01T10:00+01:60', '2026-02-01T10:00+14:01', '2026-02-01T10:00+15:00']) {
    assert.equal((await api(`properties/${p.id}/reminders`, 'POST', { title: 'Invalid components', dueAt: invalid, timeZone: 'UTC' })).status, 400, invalid)
  }
  const utcWithLabel = await api<Reminder>(`properties/${p.id}/reminders`, 'POST', { title: 'UTC with display timezone', dueAt: '2030-02-01T10:00:00.000Z', timeZone: 'America/Los_Angeles' })
  assert.equal(utcWithLabel.status, 201)
  assert.equal(utcWithLabel.data.dueAt, '2030-02-01T10:00:00.000Z')
  assert.equal(utcWithLabel.data.timeZone, 'America/Los_Angeles')
  assert.equal((await api(`properties/${p.id}/reminders`, 'POST', { title: 'Bad', dueAt: '2020-01-01T10:00Z', timeZone: 'Fake/Timezone' })).status, 400)
  assert.equal((await api(`properties/${p.id}/reminders/${rid}`, 'PATCH', { state: 'delivered' })).status, 400)
  assert.equal((await api(`properties/${p.id}/reminders/${rid}`, 'PATCH', { title: 'Steal' }, 'bob')).status, 404)
  const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
  await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'editor' })
  assert.equal((await api(`properties/${p.id}/reminders/${rid}`, 'PATCH', { title: 'Human editor changed title' }, 'bob')).status, 200)
  await Promise.all([scheduledWork(env), scheduledWork(env)])
  await scheduledWork(env)
  const notifications = (await api<Notification[]>('notifications')).data.filter(n => n.propertyId === p.id)
  assert.equal(notifications.length, 1)
  const d = (await api<Detail>(`properties/${p.id}`)).data
  assert.equal(d.reminders[0].state, 'delivered'); assert.equal(d.reminders[0].createdBy, user.id)
  const delivery = d.history.filter(h => h.action === 'reminder_delivered')
  assert.equal(delivery.length, 1)
  assert.equal(delivery[0].actorId, 'system:scheduler')
  assert.equal(delivery[0].actorStamp, 'SYSTEM-SCHEDULER')
  assert.notEqual(delivery[0].actorId, user.id)
  assert.notEqual(delivery[0].actorId, bob.id)
  assert.equal(d.history.find(h => h.action === 'reminder_updated')!.actorId, bob.id)
  assert.deepEqual((await api('notifications', 'GET', undefined, 'bob')).data, [])
  assert.equal((await api(`notifications/${notifications[0].id}`, 'PATCH', { read: true }, 'bob')).status, 404)
  const read = await api<Notification>(`notifications/${notifications[0].id}`, 'PATCH', { read: true })
  const reread = await api<Notification>(`notifications/${notifications[0].id}`, 'PATCH', { read: true })
  assert.equal(read.data.readAt, reread.data.readAt)
  assert.equal((await api(`properties/${p.id}/reminders/${rid}`, 'PATCH', { state: 'scheduled' })).status, 409)
  await assert.rejects(db.prepare("UPDATE reminders SET created_by='bob' WHERE id=?").bind(rid).run(), /immutable reminder/)
  await api(`properties/${p.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
})

test('metadata-only reminder edits preserve concurrent reminder fields', async () => {
  const p = await createProperty('Reminder race safety')
  const created = await api<Reminder>(`properties/${p.id}/reminders`, 'POST', { title: 'Race target', dueAt: '2030-01-01T00:00:00Z', timeZone: 'UTC' })
  assert.equal(created.status, 201)
  const rid = created.data.id

  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    async function raceMetadataPatch(reminderId: string, patch: unknown, concurrentPatch: unknown, expectedState: Reminder['state'], expectedDueAt: string, concurrentDueAt = expectedDueAt) {
      let resume!: () => void, selected!: () => void
      const resumePatch = new Promise<void>(resolve => { resume = resolve })
      const reminderSelected = new Promise<void>(resolve => { selected = resolve })
      let shouldPause = true
      const raceDb = new Proxy(db, {
        get(target, property) {
          if (property !== 'prepare') {
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
          }
          return (sql: string) => {
            const statement = target.prepare(sql)
            if (sql !== 'SELECT * FROM reminders WHERE id=? AND property_id=?') return statement
            return {
              bind(...values: unknown[]) {
                const bound = statement.bind(...values)
                return new Proxy(bound, {
                  get(statementTarget, statementProperty) {
                    if (statementProperty !== 'first') {
                      const value = Reflect.get(statementTarget, statementProperty, statementTarget)
                      return typeof value === 'function' ? value.bind(statementTarget) : value
                    }
                    return async <T>() => {
                      const result = await statementTarget.first<T>()
                      if (shouldPause) {
                        shouldPause = false
                        selected()
                        await resumePatch
                      }
                      return result
                    }
                  },
                })
              },
            } as D1PreparedStatement
          }
        },
      })
      const raceEnv = { ...env, DB: raceDb, ACCESS_TEAM_DOMAIN: 'test-team.cloudflareaccess.com', ACCESS_AUD: 'test-audience', APP_ORIGIN: origin }
      async function patchReminder(reminderId: string, value: unknown) {
        const res = await worker.fetch(new Request(`${origin}/api/properties/${p.id}/reminders/${reminderId}`, {
          method: 'PATCH',
          headers: { 'Cf-Access-Jwt-Assertion': tokens.alice, 'Content-Type': 'application/json', Origin: origin },
          body: JSON.stringify(value),
        }), raceEnv, {} as ExecutionContext)
        return { status: res.status, data: await res.json() as Reminder }
      }

      const metadataPatch = patchReminder(reminderId, patch)
      try {
        await reminderSelected
        const concurrent = await patchReminder(reminderId, concurrentPatch)
        assert.equal(concurrent.status, 200)
        assert.equal(concurrent.data.state, expectedState)
        assert.equal(concurrent.data.dueAt, concurrentDueAt)
      } finally {
        resume()
      }
      const edited = await metadataPatch
      assert.equal(edited.status, 200)
      assert.equal(edited.data.state, expectedState)
      assert.equal(edited.data.dueAt, expectedDueAt)
    }

    await raceMetadataPatch(rid, { title: 'Title edit under race' }, { state: 'cancelled' }, 'cancelled', '2030-01-01T00:00:00.000Z')
    await raceMetadataPatch(rid, { dueAt: '2030-01-02T10:30:00Z', timeZone: 'UTC' }, { state: 'completed' }, 'completed', '2030-01-02T10:30:00.000Z', '2030-01-01T00:00:00.000Z')
    const dueDateRace = await api<Reminder>(`properties/${p.id}/reminders`, 'POST', { title: 'Postponement target', dueAt: '2030-01-01T00:00:00Z', timeZone: 'UTC' })
    assert.equal(dueDateRace.status, 201)
    await raceMetadataPatch(dueDateRace.data.id, { title: 'Title edit under postponement race' }, { dueAt: '2031-01-01T00:00:00Z' }, 'scheduled', '2031-01-01T00:00:00.000Z')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('pending AI execution rechecks collaborator grants and current automatic rule consent before sending', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  const previousRule = (await api('ai-default-rule')).data
  try {
    aiCalls = []
    const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
    const p = await createProperty('Revoked pending manual analysis')
    await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'editor' })
    const queued = await enqueueManual(env, bob.id, p, ['name'], 'revoked-before-send')
    await api(`properties/${p.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
    await processJobs(env)
    const failed = (await api<Detail>(`properties/${p.id}`)).data.aiJobs.find(job => job.id === queued.id)!
    assert.equal(failed.state, 'failed'); assert.match(failed.error!, /authorization.*revoked/i)
    assert.equal(aiCalls.length, 0)
    assert.equal((await api<Detail>(`properties/${p.id}`)).data.property.version, 1)
    const changedByEditor = await createProperty('Revoked automatic requester')
    await api(`properties/${changedByEditor.id}/ai-rule`, 'PUT', { enabled: true, triggers: ['field_change'], watchedFields: ['name'], fields: ['name'] })
    await api(`properties/${changedByEditor.id}/members`, 'POST', { userId: bob.id, role: 'editor' })
    await api(`properties/${changedByEditor.id}`, 'PATCH', { version: 1, name: 'Editor requested this automatic event' }, 'bob')
    await api(`properties/${changedByEditor.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
    await processJobs(env)
    const revokedAutomatic = (await api<Detail>(`properties/${changedByEditor.id}`)).data
    assert.equal(revokedAutomatic.aiJobs[0].state, 'failed')
    assert.match(revokedAutomatic.aiJobs[0].error!, /authorization.*revoked/i)
    assert.equal(revokedAutomatic.history.find(h => h.action === 'ai_job_requested')!.actorId, bob.id)
    assert.equal(aiCalls.length, 0)

    const enabled = { enabled: true, triggers: ['creation'], watchedFields: [], fields: ['name', 'enteredAddress'] }
    for (const changedRule of [
      { ...enabled, enabled: false },
      { ...enabled, triggers: ['reminder'] },
      { ...enabled, fields: ['name'] },
    ]) {
      await api('ai-default-rule', 'PUT', enabled)
      const auto = await createProperty('Consent changed before automatic send')
      await api(`properties/${auto.id}/ai-rule`, 'PUT', changedRule)
      await processJobs(env)
      const d = (await api<Detail>(`properties/${auto.id}`)).data
      assert.equal(d.aiJobs.length, 1)
      assert.equal(d.aiJobs[0].state, 'failed')
      assert.match(d.aiJobs[0].error!, /rule consent changed/i)
      assert.equal(d.property.version, 1)
      assert.equal(aiCalls.length, 0)
    }
  } finally {
    globalThis.fetch = originalFetch
    await api('ai-default-rule', 'PUT', previousRule)
  }
})

test('revoked recipients cannot retrieve notification titles; persisted notifications remain for later regrants', async () => {
  const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
  const p = await createProperty('Notification grant retention')
  await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'editor' })
  const reminder = await api<Reminder>(`properties/${p.id}/reminders`, 'POST', { title: 'Private event title', dueAt: '2020-01-01T00:00Z', timeZone: 'UTC' }, 'bob')
  assert.equal(reminder.status, 201)
  await scheduledWork(env)
  const notification = (await api<Notification[]>('notifications', 'GET', undefined, 'bob')).data.find(n => n.propertyId === p.id)!
  assert.ok(notification)
  await api(`properties/${p.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
  assert.equal((await api<Notification[]>('notifications', 'GET', undefined, 'bob')).data.some(n => n.propertyId === p.id), false)
  assert.equal((await api(`notifications/${notification.id}`, 'PATCH', { read: true }, 'bob')).status, 404)
  assert.equal((await api(`properties/${p.id}`, 'GET', undefined, 'bob')).status, 404)
  assert.ok(await db.prepare('SELECT id FROM notifications WHERE id=?').bind(notification.id).first())
  await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'viewer' })
  assert.equal((await api<Notification[]>('notifications', 'GET', undefined, 'bob')).data.some(n => n.id === notification.id), true)
  await api(`properties/${p.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
})

test('delivery suppresses new notifications after creator revocation and later owner title edits', async () => {
  const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
  const p = await createProperty('Revoked creator before delivery')
  await api(`properties/${p.id}/members`, 'POST', { userId: bob.id, role: 'editor' })
  const created = await api<Reminder>(`properties/${p.id}/reminders`, 'POST', { title: 'Original collaborator title', dueAt: '2020-01-01T00:00Z', timeZone: 'UTC' }, 'bob')
  assert.equal(created.status, 201)
  await api(`properties/${p.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
  const secretTitle = 'Owner-only title changed after creator revocation'
  const edited = await api<Reminder>(`properties/${p.id}/reminders/${created.data.id}`, 'PATCH', { title: secretTitle })
  assert.equal(edited.status, 200)
  assert.equal(edited.data.createdBy, bob.id)
  await Promise.all([scheduledWork(env), scheduledWork(env)])
  const notifications = await api<Notification[]>('notifications', 'GET', undefined, 'bob')
  assert.equal(notifications.status, 200)
  assert.equal(notifications.data.some(n => n.propertyId === p.id || n.title === secretTitle), false)
  assert.equal(await db.prepare('SELECT id FROM notifications WHERE reminder_id=?').bind(created.data.id).first(), null)
  assert.equal((await api(`properties/${p.id}`, 'GET', undefined, 'bob')).status, 404)
  const original = await db.prepare('SELECT created_by,owner_id FROM reminders WHERE id=?').bind(created.data.id).first<{ created_by: string; owner_id: string }>()
  assert.equal(original!.created_by, bob.id)
  assert.equal(original!.owner_id, bob.id)
})

test('AI needs explicit opt-in, creates deduplicated snapshots, never changes records, bounded retry/leases', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    const p = await createProperty('AI without opt in')
    assert.equal((await api<Detail>(`properties/${p.id}`)).data.aiJobs.length, 0)
    const r = { enabled: true, triggers: ['creation', 'field_change', 'reminder'], watchedFields: ['name'], fields: ['name'] }
    assert.equal((await api('ai-default-rule', 'PUT', r)).status, 200)
    const defaultHistory = await db.prepare('SELECT actor_id,actor_stamp FROM user_history WHERE owner_id=?').bind(user.id).all<{ actor_id: string; actor_stamp: string }>()
    assert.ok(defaultHistory.results.length > 0)
    assert.equal(defaultHistory.results.every(h => h.actor_id === user.id && h.actor_stamp === user.stamp), true)
    await assert.rejects(db.prepare("UPDATE user_history SET action='forged' WHERE owner_id=?").bind(user.id).run(), /append-only user history/)
    await assert.rejects(db.prepare('DELETE FROM user_history WHERE owner_id=?').bind(user.id).run(), /append-only user history/)
    const automated = await createProperty('AI opt in')
    let jobs = (await api<Detail>(`properties/${automated.id}`)).data.aiJobs
    assert.equal(jobs.length, 1); assert.equal(jobs[0].trigger, 'creation')
    aiCalls = []
    await Promise.all([processJobs(env), processJobs(env)])
    assert.equal(aiCalls.length, 1); assert.deepEqual(aiCalls[0].fields, ['name']); assert.deepEqual(aiCalls[0].record, { name: 'AI opt in' }); assert.deepEqual(aiCalls[0].tools, [])
    let d = (await api<Detail>(`properties/${automated.id}`)).data
    assert.equal(d.aiJobs[0].state, 'successful'); assert.equal(d.property.version, 1)
    assert.equal(d.history.filter(h => h.action === 'created').length, 1)
    assert.equal(d.history.filter(h => h.action === 'updated').length, 0)
    assert.equal(d.history.find(h => h.action === 'ai_job_requested')!.actorId, user.id)
    assert.equal(d.history.filter(h => h.action === 'ai_job_updated').every(h => h.actorId === 'system:ai-executor' && h.actorStamp === 'SYSTEM-AI'), true)
    const unchanged = await api<Property>(`properties/${automated.id}`, 'PATCH', { version: 1, tags: ['new'] })
    assert.equal(unchanged.status, 200)
    assert.equal((await api<Detail>(`properties/${automated.id}`)).data.aiJobs.length, 1)
    aiFailures = 1
    await api(`properties/${automated.id}`, 'PATCH', { version: 2, name: 'Changed authorized field' })
    await processJobs(env)
    jobs = (await api<Detail>(`properties/${automated.id}`)).data.aiJobs
    const retrying = jobs.find(j => j.trigger === 'field_change')!
    assert.equal(retrying.state, 'pending'); assert.equal(retrying.attempts, 1)
    await db.prepare("UPDATE ai_jobs SET next_attempt_at='2020-01-01T00:00:00.000Z' WHERE id=?").bind(retrying.id).run()
    await processJobs(env)
    jobs = (await api<Detail>(`properties/${automated.id}`)).data.aiJobs
    assert.equal(jobs.find(j => j.id === retrying.id)!.state, 'successful')
    assert.equal(jobs.find(j => j.id === retrying.id)!.attempts, 2)
    const reminder = await api<Reminder>(`properties/${automated.id}/reminders`, 'POST', { title: 'AI reminder', dueAt: '2020-01-01T00:00Z', timeZone: 'UTC' })
    assert.equal(reminder.status, 201)
    await Promise.all([scheduledWork(env), scheduledWork(env)])
    await scheduledWork(env)
    d = (await api<Detail>(`properties/${automated.id}`)).data
    assert.equal(d.aiJobs.filter(j => j.trigger === 'reminder').length, 1)
    assert.equal(d.property.version, 3)
    const m1 = await api<AIJob>(`properties/${automated.id}/ai`, 'POST', { fields: ['name'], idempotencyKey: 'manual-once' })
    const m2 = await api<AIJob>(`properties/${automated.id}/ai`, 'POST', { fields: ['name'], idempotencyKey: 'manual-once' })
    assert.equal(m1.status, 202); assert.equal(m1.data.id, m2.data.id)
    assert.equal((await api(`properties/${automated.id}/ai`, 'POST', { fields: ['attributes'], idempotencyKey: 'manual-once' })).status, 409)
    assert.equal((await api(`properties/${automated.id}/ai`, 'POST', { fields: ['creatorId'], idempotencyKey: 'unsafe' })).status, 400)
    assert.equal((await api(`properties/${automated.id}/ai`, 'POST', { fields: ['name'], idempotencyKey: 'steal' }, 'bob')).status, 404)
    await db.prepare("UPDATE ai_jobs SET state='failed',attempts=2 WHERE id=?").bind(m1.data.id).run()
    const retried = await api<AIJob>(`properties/${automated.id}/ai/${m1.data.id}/retry`, 'POST', {})
    assert.equal(retried.status, 202)
    const retryHistory = (await api<Detail>(`properties/${automated.id}`)).data.history.filter(h => h.action === 'ai_job_updated')
    assert.equal(retryHistory.some(h => h.actorId === user.id && (h.after as { id: string; state: string }).id === m1.data.id && (h.after as { state: string }).state === 'pending'), true)
    await db.prepare("UPDATE ai_jobs SET state='failed',attempts=3 WHERE id=?").bind(m1.data.id).run()
    assert.equal((await api(`properties/${automated.id}/ai/${m1.data.id}/retry`, 'POST', {})).status, 409)
    await db.prepare("UPDATE ai_jobs SET state='running',attempts=3,lease_until='2020-01-01T00:00:00.000Z' WHERE id=?").bind(m1.data.id).run()
    await processJobs(env)
    assert.equal((await db.prepare('SELECT state FROM ai_jobs WHERE id=?').bind(m1.data.id).first<{ state: string }>())!.state, 'failed')
    await api('ai-default-rule', 'PUT', { ...r, enabled: false })
  } finally { globalThis.fetch = originalFetch }
})

test('name-only automatic AI consent does not share the address of a property without a legacy name', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  const previousRule = (await api('ai-default-rule')).data
  try {
    aiCalls = []
    const nameOnly = { enabled: true, triggers: ['creation'], watchedFields: [], fields: ['name'] }
    assert.equal((await api('ai-default-rule', 'PUT', nameOnly)).status, 200)
    const missingName = await api<Property>('properties', 'POST', { enteredAddress: 'Single match', binId: bin.id, allowDuplicate: true })
    assert.equal(missingName.status, 201)
    assert.equal(missingName.data.name, undefined)
    await processJobs(env)
    assert.equal(aiCalls.length, 1)
    assert.deepEqual(aiCalls[0].fields, ['name'])
    assert.deepEqual(aiCalls[0].record, {})

    assert.equal((await api('ai-default-rule', 'PUT', { ...nameOnly, fields: ['enteredAddress', 'normalizedAddress'] })).status, 200)
    const authorized = await api<Property>('properties', 'POST', { enteredAddress: 'Single match', binId: bin.id, allowDuplicate: true })
    assert.equal(authorized.status, 201)
    await processJobs(env)
    assert.equal(aiCalls.length, 2)
    assert.deepEqual(aiCalls[1].fields, ['enteredAddress', 'normalizedAddress'])
    assert.deepEqual(aiCalls[1].record, { enteredAddress: 'Single match', normalizedAddress: authorized.data.normalizedAddress })
  } finally {
    globalThis.fetch = originalFetch
    await api('ai-default-rule', 'PUT', previousRule)
  }
})

test('automatic AI snapshots and stage watches read the authoritative stage column', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  const previousRule = (await api('ai-default-rule')).data
  try {
    assert.equal((await api('ai-default-rule', 'PUT', { enabled: true, triggers: ['creation', 'field_change'], watchedFields: ['stage'], fields: ['stage'] })).status, 200)
    const property = await createProperty('Stage-aware AI')
    const jobs = async () => (await db.prepare('SELECT trigger,payload FROM ai_jobs WHERE property_id=? ORDER BY created_at,id').bind(property.id).all<{ trigger: string; payload: string }>()).results
    assert.deepEqual((await jobs()).map(job => [job.trigger, JSON.parse(job.payload).stage]), [['creation', 'Working']])
    await db.prepare("UPDATE properties SET data=json_remove(data,'$.stage') WHERE id=?").bind(property.id).run()
    assert.equal((await jobs()).length, 1, 'a migrated row without $.stage keeps its stage')
    const tagged = await api<Property>(`properties/${property.id}`, 'PATCH', { version: property.version, tags: ['stage-neutral'] })
    assert.equal(tagged.status, 200)
    assert.equal((await jobs()).length, 1, 'a non-stage edit is not reported as a stage change')
    await db.prepare("UPDATE properties SET data=json_remove(data,'$.stage') WHERE id=?").bind(property.id).run()
    assert.equal((await api(`properties/${property.id}`, 'PATCH', { version: tagged.data.version, stage: 'Dead' })).status, 200)
    assert.deepEqual((await jobs()).map(job => [job.trigger, JSON.parse(job.payload).stage]), [['creation', 'Working'], ['field_change', 'Dead']])
    aiCalls = []
    await processJobs(env)
    assert.deepEqual(aiCalls.map(call => call.record), [{ stage: 'Working' }, { stage: 'Dead' }])
  } finally {
    globalThis.fetch = originalFetch
    await api('ai-default-rule', 'PUT', previousRule)
  }
})

test('oversized AI provider streams are cancelled before full buffering or decoding', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    aiOversized = true; aiBodyCancelled = false; aiBodyChunks = 0
    const p = await createProperty('Oversized provider response')
    const queued = await enqueueManual(env, user.id, p, ['name'], 'oversized-response')
    await processJobs(env)
    assert.equal(aiBodyCancelled, true)
    assert.ok(aiBodyChunks < 20, 'Must stop reading before the entire provider response')
    const d = (await api<Detail>(`properties/${p.id}`)).data
    const job = d.aiJobs.find(j => j.id === queued.id)!
    assert.equal(job.state, 'pending')
    assert.equal(job.attempts, 1)
    assert.equal(job.result, null)
    assert.match(job.error!, /provider request failed/i)
    assert.equal(d.property.version, 1)
  } finally {
    aiOversized = false
    globalThis.fetch = originalFetch
  }
})

test('local development bypass is explicit and impossible on remote requests or configured Access', async () => {
  const bundle = await build({ entryPoints: ['worker/index.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false })
  const localOptions = { modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-11-02', d1Databases: ['DB'], bindings: { DEV_AUTH: 'true', APP_ORIGIN: 'http://127.0.0.1:5173' } }
  const local = new Miniflare({ ...convertV4MiniflareOptions(localOptions), resourceTmpPath: `${process.cwd()}/worker/.backend-test-runtime/local` })
  try {
    const localDb = await local.getD1Database('DB')
    await applyMigrations(localDb)
    const localMe = await local.dispatchFetch('http://localhost/api/me')
    assert.equal(localMe.status, 200)
    assert.equal((await localMe.json() as User).id, 'local-developer')
    assert.equal((await local.dispatchFetch('https://remote.example/api/me')).status, 503)
    const forwarded = await local.dispatchFetch('http://127.0.0.1:8787/api/bins', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' }, body: JSON.stringify({ name: 'Forwarded Vite mutation', color: '#123456' }),
    })
    assert.equal(forwarded.status, 201)
    const crossSite = await local.dispatchFetch('http://127.0.0.1:8787/api/bins', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ name: 'Cross-site mutation', color: '#123456' }),
    })
    assert.equal(crossSite.status, 403)
    const unconfiguredPort = await local.dispatchFetch('http://127.0.0.1:8787/api/bins', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5174' }, body: JSON.stringify({ name: 'Unconfigured local origin', color: '#123456' }),
    })
    assert.equal(unconfiguredPort.status, 403)
    const bins = await (await local.dispatchFetch('http://localhost/api/bins')).json() as Bin[]
    const unavailable = await local.dispatchFetch('http://localhost/api/addresses/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"query":"123 Main"}' })
    assert.equal(unavailable.status, 503); assert.match(JSON.stringify(await unavailable.json()), /unverified draft/)
    const draft = await local.dispatchFetch('http://localhost/api/properties', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Empty address draft', enteredAddress: '', unlocatedDraft: true, binId: bins[0].id }) })
    assert.equal(draft.status, 201)
    const draftProperty = await draft.json() as Property
    assert.equal(draftProperty.verificationStatus, 'unverified')
    const unavailableAI = await local.dispatchFetch(`http://localhost/api/properties/${draftProperty.id}/ai`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: ['name'], idempotencyKey: 'missing-provider' }) })
    assert.equal(unavailableAI.status, 503)
    await local.setOptions({ ...convertV4MiniflareOptions({ ...localOptions, bindings: { DEV_AUTH: 'true', APP_ORIGIN: 'https://evil.example' } }), resourceTmpPath: `${process.cwd()}/worker/.backend-test-runtime/local` })
    const remoteConfiguredOrigin = await local.dispatchFetch('http://127.0.0.1:8787/api/bins', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ name: 'Remote configured origin', color: '#123456' }),
    })
    assert.equal(remoteConfiguredOrigin.status, 403)
    await local.setOptions({ ...convertV4MiniflareOptions({ ...localOptions, bindings: { DEV_AUTH: 'true', ACCESS_TEAM_DOMAIN: 'test-team.cloudflareaccess.com', ACCESS_AUD: 'test-audience' } }), resourceTmpPath: `${process.cwd()}/worker/.backend-test-runtime/local` })
    assert.equal((await local.dispatchFetch('http://localhost/api/me')).status, 401)
  } finally { await local.dispose() }
})

test('licensed map configuration reports an absent key without a failed request and exposes only a browser-scoped key at runtime', async () => {
  const local = { ...env, DEV_AUTH: 'true', MAPTILER_BROWSER_KEY: 'test-browser-key', MAP_TILE_ATTRIBUTION: '<source>' }
  const request = new Request('http://127.0.0.1/api/map/config')
  const missing = await worker.fetch(request, { ...local, MAPTILER_BROWSER_KEY: undefined }, {} as ExecutionContext)
  assert.equal(missing.status, 200)
  const absent = await missing.json() as Record<string, unknown>
  assert.match(String(absent.unavailable), /licensed MapTiler browser key/)
  assert.equal('url' in absent, false)
  const response = await worker.fetch(request, local, {} as ExecutionContext)
  assert.equal(response.status, 200)
  const config = await response.json() as { url: string; maxZoom: number; attribution: string }
  assert.equal(config.url, 'https://api.maptiler.com/maps/streets-v4/{z}/{x}/{y}.png?key=test-browser-key')
  assert.equal(config.maxZoom, 19)
  assert.match(config.attribution, /MapTiler.*OpenStreetMap/)
  assert.match(config.attribution, /&lt;source&gt;/)
  assert.match(response.headers.get('content-security-policy')!, /img-src 'self' data: https:\/\/api.maptiler.com/)
  assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin')
  const invalid = await worker.fetch(request, { ...local, MAP_TILE_URL: 'https://evil.example/{z}/{x}/{y}.png' }, {} as ExecutionContext)
  assert.equal(invalid.status, 503)
})

test('additive migration upgrades the original schema without changing property JSON, IDs or history', async () => {
  const bundle = await build({ entryPoints: ['worker/index.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false })
  const local = new Miniflare({ ...convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-11-02', d1Databases: ['DB'],
  }), resourceTmpPath: `${runtimeDirectory}/upgrade` })
  try {
    const database = await local.getD1Database('DB')
    await applyMigrations(database, name => name < '0007_property_enrichment.sql')
    const id = crypto.randomUUID(), owner = 'upgrade-user', binId = crypto.randomUUID()
    const data = JSON.stringify({ id, name: 'Historic label', enteredAddress: '100 Legacy St', binId })
    const now = new Date().toISOString()
    await database.prepare('INSERT INTO users(id,name,stamp) VALUES(?,?,?)').bind(owner, 'Test owner', 'TEST-OWNER').run()
    await database.prepare('INSERT INTO bins(id,owner_id,name,color) VALUES(?,?,?,?)').bind(binId, owner, 'New', '#123456').run()
    await database.prepare('INSERT INTO properties(id,owner_id,bin_id,creator_id,created_at,updated_by,updated_at,version,data) VALUES(?,?,?,?,?,?,?,?,?)')
      .bind(id, owner, binId, owner, now, owner, now, 1, data).run()
    await applyMigrations(database, name => name === '0007_property_enrichment.sql')
    const preserved = await database.prepare('SELECT owner_id,version,data,create_key,create_hash FROM properties WHERE id=?')
      .bind(id).first<{ owner_id: string; version: number; data: string; create_key: string | null; create_hash: string | null }>()
    assert.deepEqual(preserved, { owner_id: owner, version: 1, data, create_key: null, create_hash: null })
    assert.equal(await database.prepare('SELECT count(*) AS total FROM property_history WHERE property_id=?').bind(id).first('total'), 1)
    assert.deepEqual((await database.prepare('PRAGMA foreign_key_check').all()).results, [])
  } finally { await local.dispose() }
})

test('saved views distinguish missing, invalid legacy and intentionally hidden Properties preferences', async () => {
  const initial = (await api<SavedView>('view')).data
  const hidden = { ...initial, layers: [] }
  try {
    assert.equal((await api('view', 'PUT', hidden)).status, 200)
    assert.deepEqual((await api<SavedView>('view')).data.layers, [])
    await db.prepare('UPDATE preferences SET view_json=? WHERE owner_id=?')
      .bind(JSON.stringify({ columns: ['name'], sorts: [], filters: initial.filters }), user.id).run()
    const legacy = await api('view')
    assert.equal(legacy.status, 409)
    assert.match(JSON.stringify(legacy.data), /Saved view is invalid/)
  } finally { await api('view', 'PUT', initial) }
})

test('standard creation needs a geocode, explicit drafts remain possible, and creation keys prevent duplicate rows', async () => {
  const input = { enteredAddress: 'Strict draft unique', binId: bin.id, idempotencyKey: 'strict-creation-1' }
  const ambiguous = await api('properties', 'POST', input)
  assert.equal(ambiguous.status, 422)
  assert.match(JSON.stringify(ambiguous.data), /Select a match/)
  assert.equal((await api('properties', 'POST', { enteredAddress: 'Provider non-OK', binId: bin.id })).status, 502)
  const draft = await api<Property>('properties', 'POST', { ...input, unlocatedDraft: true })
  assert.equal(draft.status, 201)
  assert.equal(draft.data.verificationStatus, 'ambiguous')
  assert.equal(draft.data.name, undefined)
  const repeat = await api<Property>('properties', 'POST', { ...input, unlocatedDraft: true })
  assert.equal(repeat.status, 200)
  assert.equal(repeat.data.id, draft.data.id)
  assert.equal((await api('properties', 'POST', { ...input, unlocatedDraft: true, tags: ['changed'] })).status, 409)
  assert.equal((await api('properties', 'POST', { enteredAddress: 'Strict draft unique', binId: bin.id, unlocatedDraft: true })).status, 409)
  assert.equal((await api('properties', 'POST', { ...input, unlocatedDraft: true, idempotencyKey: 'strict-creation-2' })).status, 409)
  assert.equal((await api('properties', 'POST', { enteredAddress: '', binId: bin.id })).status, 422)
  assert.equal((await api('properties', 'POST', { enteredAddress: '', binId: bin.id, unlocatedDraft: true })).status, 201)
})

test('creation retries recover by key when the first request commits during geocoding', async () => {
  const input = { enteredAddress: 'Concurrent creation draft', binId: bin.id, unlocatedDraft: true, idempotencyKey: 'concurrent-creation-1' }
  let signalGeocoding!: () => void
  let releaseGeocoding!: () => void
  const geocoding = new Promise<void>(resolve => { signalGeocoding = resolve })
  const firstCreated = new Promise<void>(resolve => { releaseGeocoding = resolve })
  const controlledDB = new Proxy(db, {
    get(target, property) {
      if (property !== 'prepare') return Reflect.get(target, property, target)
      return (query: string) => {
        const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
          get(targetStatement, member) {
            if (member === 'bind') return (...values: Parameters<D1PreparedStatement['bind']>) => wrap(targetStatement.bind(...values))
            if (query.startsWith('SELECT matched_address,latitude,longitude,components FROM property_gps') && member === 'all')
              return async (...args: never[]) => {
                signalGeocoding()
                await firstCreated
                return targetStatement.all(...args)
              }
            const result = Reflect.get(targetStatement, member, targetStatement)
            return typeof result === 'function' ? result.bind(targetStatement) : result
          },
        })
        return wrap(target.prepare(query))
      }
    },
  }) as D1Database
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((request: RequestInfo | URL, options?: RequestInit) => upstream(new Request(request, options))) as typeof fetch
  try {
    const retry = worker.fetch(new Request(`${origin}/api/properties`, {
      method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': tokens.alice, 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(input),
    }), { ...env, DB: controlledDB, ACCESS_TEAM_DOMAIN: 'test-team.cloudflareaccess.com', ACCESS_AUD: 'test-audience', APP_ORIGIN: origin },
    {} as ExecutionContext)
    await geocoding
    const created = await api<Property>('properties', 'POST', input)
    assert.equal(created.status, 201)
    releaseGeocoding()
    const replay = await retry
    assert.equal(replay.status, 200)
    assert.equal((await replay.json() as Property).id, created.data.id)
    assert.equal(await db.prepare('SELECT COUNT(*) AS total FROM properties WHERE owner_id=? AND create_key=?')
      .bind(user.id, input.idempotencyKey).first('total'), 1)
  } finally {
    releaseGeocoding()
    globalThis.fetch = originalFetch
  }
})

test('enrichment is durable, source-gated, exact-matched, provenance-preserving and does not change CRM data', async () => {
  const result = await api<Property>('properties', 'POST', {
    enteredAddress: 'Philadelphia exact', binId: bin.id, attributes: { assessedValue: 1 }, idempotencyKey: 'philly-1',
  })
  assert.equal(result.status, 201)
  const property = result.data
  assert.equal(property.name, undefined)
  assert.equal(property.normalizedAddress, '810 SUSQUEHANNA RD, PHILADELPHIA, PA, 19111-1342')
  assert.deepEqual(property.addressComponents, { houseNumber: '810', street: 'SUSQUEHANNA', streetSuffix: 'RD',
    city: 'PHILADELPHIA', state: 'PA', zip: '19111' })
  assert.equal((await api<Property>('properties', 'POST', {
    enteredAddress: 'Philadelphia exact', binId: bin.id, attributes: { assessedValue: 1 }, idempotencyKey: 'philly-1',
  })).data.id, property.id)
  assert.equal((await api('properties', 'POST', { enteredAddress: 'Philadelphia exact', binId: bin.id })).status, 409)
  assert.equal((await api(`properties/${property.id}/enrichment`, 'POST', { idempotencyKey: 'unauthorized' }, 'bob')).status, 404)
  const queued = (await api<Detail>(`properties/${property.id}`)).data
  assert.equal(queued.enrichment[0].status, 'pending')
  assert.equal(queued.sourceRecords.length, 0)
  assert.equal(queued.enrichmentSources.find(s => s.id === 'philadelphia_opa')?.enabled, false)
  const before = opaCalls.length
  await processEnrichmentJobs(env)
  assert.equal(opaCalls.length, before)
  assert.equal((await api<Detail>(`properties/${property.id}`)).data.enrichment[0].status, 'unavailable')
  const old = new Date(Date.now() - 11 * 60000).toISOString()
  await db.prepare('UPDATE property_enrichment_jobs SET created_at=? WHERE property_id=?').bind(old, property.id).run()
  const refresh = await api(`properties/${property.id}/enrichment`, 'POST', { idempotencyKey: 'opa-1' })
  assert.equal(refresh.status, 202)
  const again = await api(`properties/${property.id}/enrichment`, 'POST', { idempotencyKey: 'opa-1' })
  assert.equal(again.status, 202)
  assert.deepEqual(refresh.data, again.data)
  assert.equal((await api(`properties/${property.id}/enrichment`, 'POST', { idempotencyKey: 'opa-2' })).status, 409)
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    opaMode = 'exact'
    await processEnrichmentJobs({ ...env, PHILADELPHIA_OPA_ENABLED: 'true' })
    const finished = (await api<Detail>(`properties/${property.id}`)).data
    assert.equal(finished.enrichment[0].status, 'complete')
    assert.equal(finished.sourceRecords.length, 1)
    assert.equal(finished.sourceRecords[0].sourceRecordId, '632042200')
    assert.equal(finished.sourceRecords[0].matchConfidence, 'strong_address')
    assert.equal(finished.sourceRecords[0].data.owner_1, undefined)
    assert.equal(finished.sourceAttributes.find(attr => attr.key === 'assessedValue')?.value, 236240)
    assert.equal(finished.property.attributes.assessedValue, 1)
    assert.equal(finished.property.version, property.version)
    assert.equal(finished.history.find(item => item.action === 'enrichment_updated' && (item.after as { status: string }).status === 'complete')?.actorId, 'system:enricher')
    assert.match(opaCalls.at(-1)!, /UPPER\(TRIM\(location\)\).*LEFT\(zip_code,5\)/)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM property_identity WHERE property_id=?').bind(property.id).first('total'), 1)
    await db.prepare('UPDATE property_enrichment_jobs SET created_at=? WHERE id=?').bind(old, (refresh.data as { id: string }).id).run()
    opaMode = 'changed'
    assert.equal((await api(`properties/${property.id}/enrichment`, 'POST', { idempotencyKey: 'opa-2' })).status, 202)
    await processEnrichmentJobs({ ...env, PHILADELPHIA_OPA_ENABLED: 'true' })
    const changed = (await api<Detail>(`properties/${property.id}`)).data
    assert.equal(changed.sourceRecords.length, 1)
    assert.equal(changed.sourceRecords[0].matchConfidence, 'exact_parcel')
    assert.equal(changed.sourceAttributes.find(attr => attr.key === 'assessedValue')?.value, 240000)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM property_source_records WHERE property_id=?').bind(property.id).first('total'), 2)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM property_source_records WHERE property_id=? AND superseded_at IS NOT NULL').bind(property.id).first('total'), 1)
    assert.match(opaCalls.at(-1)!, /parcel_number='632042200'/)
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [])
    const corrected = await api<Property>(`properties/${property.id}`, 'PATCH', { version: property.version, enteredAddress: 'Philadelphia corrected' })
    assert.equal(corrected.status, 200)
    assert.equal(corrected.data.normalizedAddress, '810 SUSQUEHANNA RD, PHILADELPHIA, PA, 19111-9999')
    opaMode = 'exact'
    await processEnrichmentJobs({ ...env, PHILADELPHIA_OPA_ENABLED: 'true' })
    const rematched = (await api<Detail>(`properties/${property.id}`)).data
    assert.equal(rematched.enrichment[0].status, 'complete')
    assert.equal(rematched.sourceRecords.length, 1)
    assert.equal(rematched.sourceRecords[0].data.market_value, 236240)
    assert.equal(rematched.sourceAttributes.find(attr => attr.key === 'assessedValue')?.value, 236240)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM property_source_records WHERE property_id=?').bind(property.id).first('total'), 3)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM property_identity WHERE property_id=?').bind(property.id).first('total'), 2)
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [])
    await db.prepare('UPDATE property_enrichment_jobs SET created_at=? WHERE property_id=?').bind(old, property.id).run()
    assert.equal((await api(`properties/${property.id}/enrichment`, 'POST', { idempotencyKey: 'opa-corrected' })).status, 202)
    await processEnrichmentJobs({ ...env, PHILADELPHIA_OPA_ENABLED: 'true' })
    assert.match(opaCalls.at(-1)!, /parcel_number='632042200'/)
    assert.equal((await api<Detail>(`properties/${property.id}`)).data.enrichment[0].status, 'complete')
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [])
    const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
    await api(`properties/${property.id}/members`, 'POST', { userId: bob.id, role: 'viewer' })
    assert.equal((await api(`properties/${property.id}/enrichment`, 'POST', { idempotencyKey: 'viewer' }, 'bob')).status, 403)
    assert.equal((await api<Detail>(`properties/${property.id}`, 'GET', undefined, 'bob')).data.sourceAttributes.length > 0, true)
    await api(`properties/${property.id}/members/${encodeURIComponent(bob.id)}`, 'DELETE')
    assert.equal((await api(`properties/${property.id}`, 'GET', undefined, 'bob')).status, 404)
    const edited = await api<Property>(`properties/${property.id}`, 'PATCH', { version: corrected.data.version, enteredAddress: 'Single match' })
    assert.equal(edited.status, 200)
    assert.equal(edited.data.latitude, 41.2)
    const changedAddress = (await api<Detail>(`properties/${property.id}`)).data
    assert.equal(changedAddress.sourceRecords.length, 0)
    assert.equal(changedAddress.sourceAttributes.length, 0)
    assert.equal(changedAddress.property.attributes.assessedValue, 1)
  } finally { opaMode = 'exact'; globalThis.fetch = originalFetch }
})

test('ambiguous and malformed OPA results never become matched property facts', async () => {
  const first = await api<Property>('properties', 'POST', {
    enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'philly-ambiguous',
  })
  assert.equal(first.status, 201)
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    const enabled = { ...env, PHILADELPHIA_OPA_ENABLED: 'true' }
    opaMode = 'ambiguous'
    await processEnrichmentJobs(enabled)
    const review = (await api<Detail>(`properties/${first.data.id}`)).data
    assert.equal(review.enrichment[0].status, 'manual_review')
    assert.match(review.enrichment[0].lastError!, /Ambiguous/)
    assert.equal(review.sourceRecords.length, 0)
    opaMode = 'unit'
    const unit = await api<Property>('properties', 'POST', {
      enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'philly-unit',
    })
    assert.equal(unit.status, 201)
    await processEnrichmentJobs(enabled)
    assert.equal((await api<Detail>(`properties/${unit.data.id}`)).data.enrichment[0].status, 'manual_review')
    const second = await api<Property>('properties', 'POST', {
      enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'philly-invalid',
    })
    assert.equal(second.status, 201)
    opaMode = 'invalid'
    for (let attempt = 1; attempt <= 3; attempt++) {
      await processEnrichmentJobs(enabled)
      const job = (await api<Detail>(`properties/${second.data.id}`)).data.enrichment[0]
      assert.equal(job.attempts, attempt)
      assert.equal(job.status, attempt === 3 ? 'failed' : 'pending')
      if (attempt < 3) await db.prepare("UPDATE property_enrichment_jobs SET next_attempt_at='2020-01-01T00:00:00Z' WHERE id=?")
        .bind(job.id).run()
    }
    const invalid = (await api<Detail>(`properties/${second.data.id}`)).data
    assert.equal(invalid.sourceRecords.length, 0)
    assert.equal(invalid.sourceAttributes.length, 0)
    assert.match(invalid.enrichment[0].lastError!, /unsupported schema/)
  } finally { opaMode = 'exact'; globalThis.fetch = originalFetch }
})

test('enrichment duplicate checks ignore historical addresses and use the scheduled property owner', async () => {
  const enabled = { ...env, PHILADELPHIA_OPA_ENABLED: 'true' }
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    const former = await api<Property>('properties', 'POST', {
      enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'historical-parcel',
    })
    assert.equal(former.status, 201)
    await processEnrichmentJobs(enabled)
    assert.equal((await api<Detail>(`properties/${former.data.id}`)).data.enrichment[0].status, 'complete')
    const moved = await api<Property>(`properties/${former.data.id}`, 'PATCH', {
      version: former.data.version, enteredAddress: 'Single match',
    })
    assert.equal(moved.status, 200)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM property_identity WHERE property_id=?')
      .bind(former.data.id).first('total'), 1)

    const current = await api<Property>('properties', 'POST', {
      enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'current-parcel',
    })
    assert.equal(current.status, 201)
    await processEnrichmentJobs(enabled)
    assert.equal((await api<Detail>(`properties/${current.data.id}`)).data.enrichment[0].status, 'complete')

    const scheduled = await api<Property>('properties', 'POST', {
      enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'scheduled-duplicate',
    })
    assert.equal(scheduled.status, 201)
    await db.prepare("UPDATE property_enrichment_jobs SET status='unavailable' WHERE property_id=?")
      .bind(scheduled.data.id).run()
    await jobInsert(env, scheduled.data, 'system:enricher', `scheduled:test:${scheduled.data.id}`)!.run()
    await processEnrichmentJobs(enabled)
    const review = (await api<Detail>(`properties/${scheduled.data.id}`)).data
    assert.equal(review.enrichment[0].status, 'manual_review')
    assert.match(review.enrichment[0].lastError!, /already linked to another accessible property/)
    assert.equal(review.sourceRecords.length, 0)
  } finally { globalThis.fetch = originalFetch }
})

test('manual refresh guards active jobs and cooldown within the insert', async () => {
  const property = await api<Property>('properties', 'POST', {
    enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'guarded-refresh',
  })
  assert.equal(property.status, 201)
  const old = new Date(Date.now() - 11 * 60000).toISOString()
  await db.prepare("UPDATE property_enrichment_jobs SET status='unavailable',created_at=? WHERE property_id=?")
    .bind(old, property.data.id).run()
  const refreshAfter = new Date(Date.now() - 10 * 60000).toISOString()
  const firstKey = `manual:${user.id}:${property.data.id}:racing-1`
  const secondKey = `manual:${user.id}:${property.data.id}:racing-2`
  await db.batch([
    jobInsert(env, property.data, user.id, firstKey, { refreshAfter })!,
    jobInsert(env, property.data, user.id, secondKey, { refreshAfter })!,
  ])
  assert.equal(await db.prepare('SELECT count(*) AS total FROM property_enrichment_jobs WHERE event_key IN (?,?)')
    .bind(firstKey, secondKey).first('total'), 1)
  assert.equal((await api(`properties/${property.data.id}/enrichment`, 'POST', { idempotencyKey: 'active-race' })).status, 409)
  await db.prepare("UPDATE property_enrichment_jobs SET status='complete' WHERE event_key=?").bind(firstKey).run()
  await jobInsert(env, property.data, user.id, `manual:${user.id}:${property.data.id}:cooldown-race`, { refreshAfter })!.run()
  assert.equal(await db.prepare('SELECT count(*) AS total FROM property_enrichment_jobs WHERE property_id=?')
    .bind(property.data.id).first('total'), 2)
  assert.equal((await api(`properties/${property.data.id}/enrichment`, 'POST', { idempotencyKey: 'recent-race' })).status, 429)
})

test('address-edit enrichment job requires its guarded update to succeed', async () => {
  const property = await api<Property>('properties', 'POST', {
    enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'guarded-edit',
  })
  assert.equal(property.status, 201)
  const winner = await api<Property>(`properties/${property.data.id}`, 'PATCH', {
    version: property.data.version, enteredAddress: 'Philadelphia scheduler fixture',
  })
  assert.equal(winner.status, 200)
  const winnerKey = `address:${property.data.id}:${winner.data.version}`
  assert.equal(await db.prepare('SELECT count(*) AS total FROM property_enrichment_jobs WHERE event_key=?')
    .bind(winnerKey).first('total'), 1)

  const loserKey = `${winnerKey}:loser`
  const historyBefore = await db.prepare('SELECT count(*) AS total FROM property_history WHERE property_id=?')
    .bind(property.data.id).first('total')
  const losing = { ...property.data, version: winner.data.version }
  const [update] = await db.batch([
    db.prepare('UPDATE properties SET version=?,data=? WHERE id=? AND version=? RETURNING id')
      .bind(losing.version, JSON.stringify(losing), losing.id, property.data.version),
    jobInsert(env, losing, user.id, loserKey, { afterUpdate: true })!,
  ])
  assert.deepEqual(update.results, [])
  assert.equal(await db.prepare('SELECT count(*) AS total FROM property_enrichment_jobs WHERE event_key=?')
    .bind(loserKey).first('total'), 0)
  assert.equal(await db.prepare('SELECT count(*) AS total FROM property_history WHERE property_id=?')
    .bind(property.data.id).first('total'), historyBefore)
  assert.equal((await api<Detail>(`properties/${property.data.id}`)).data.property.normalizedAddress,
    winner.data.normalizedAddress)
})

test('scheduler ignores old manual reviews after a successful refresh or address change', async () => {
  const enabled = { ...env, PHILADELPHIA_OPA_ENABLED: 'true' }
  const property = await api<Property>('properties', 'POST', {
    enteredAddress: 'Philadelphia exact', binId: bin.id, allowDuplicate: true, idempotencyKey: 'review-scheduler',
  })
  assert.equal(property.status, 201)
  const old = new Date(Date.now() - 31 * 86400000).toISOString()
  await db.prepare("UPDATE property_enrichment_jobs SET status='manual_review',created_at=? WHERE property_id=?")
    .bind(old, property.data.id).run()
  await scheduleEnrichment(enabled)
  assert.equal(await db.prepare("SELECT count(*) AS total FROM property_enrichment_jobs WHERE property_id=? AND event_key LIKE 'scheduled:%'")
    .bind(property.data.id).first('total'), 0)

  const refresh = await api(`properties/${property.data.id}/enrichment`, 'POST', { idempotencyKey: 'resolved-review' })
  assert.equal(refresh.status, 202)
  await db.prepare("UPDATE property_enrichment_jobs SET status='complete',created_at=? WHERE event_key=?")
    .bind(old, `manual:${user.id}:${property.data.id}:resolved-review`).run()
  await scheduleEnrichment(enabled)
  assert.equal(await db.prepare("SELECT count(*) AS total FROM property_enrichment_jobs WHERE property_id=? AND event_key LIKE 'scheduled:%'")
    .bind(property.data.id).first('total'), 1)

  const corrected = await api<Property>(`properties/${property.data.id}`, 'PATCH', {
    version: property.data.version, enteredAddress: 'Philadelphia scheduler fixture',
  })
  assert.equal(corrected.status, 200)
  await db.prepare("UPDATE property_enrichment_jobs SET status='unavailable',created_at=? WHERE property_id=? AND matched_address=?")
    .bind(old, property.data.id, corrected.data.normalizedAddress).run()
  await scheduleEnrichment(enabled)
  assert.equal(await db.prepare("SELECT count(*) AS total FROM property_enrichment_jobs WHERE property_id=? AND event_key LIKE 'scheduled:%'")
    .bind(property.data.id).first('total'), 2)
})

async function contractUpload(property: Property, bytes: Uint8Array, who = 'alice', headers: Record<string, string> = {}) {
  const res = await mf.dispatchFetch(`${origin}/api/properties/${property.id}/contracts`, {
    method: 'POST', headers: { Origin: origin, 'Cf-Access-Jwt-Assertion': tokens[who], 'Content-Type': 'application/pdf', 'X-File-Name': 'purchase-agreement.pdf', ...headers }, body: bytes,
  })
  return { status: res.status, data: await res.json() as ContractDocument & { error?: string }, res }
}

test('contracts verify real PDFs in workerd, remain private in R2, and gate only Contracted transitions', async () => {
  let property = await createProperty('Contract subject', { enteredAddress: 'Single match' })
  assert.equal(property.stage, 'Working')
  const path = `properties/${property.id}`
  assert.equal((await api(path, 'PATCH', { version: property.version, stage: 'Unknown' })).status, 400)
  assert.equal((await api(path, 'PATCH', { version: property.version, stage: 'Contracted' })).status, 422)
  assert.equal((await api<Detail>(path)).data.property.version, property.version)
  const bucket = await mf.getR2Bucket('CONTRACTS')
  const before = (await bucket.list()).objects.length
  for (const text of ['457 Oak Street', '456 Pine Street', '456 North Oak Street']) {
    const wrong = await contractUpload(property, textPdf(text))
    assert.equal(wrong.status, 400, JSON.stringify(wrong.data))
  }
  assert.equal((await contractUpload(property, new TextEncoder().encode('not a PDF'))).status, 400)
  assert.equal((await contractUpload(property, textPdf(''))).status, 400)
  // Over HTTP, workerd's deliberate early 413 races undici's body upload (ECONNRESET), so exercise both byte limits in-process.
  const oversizeRequest = (body: BodyInit, headers: Record<string, string> = {}) => new Request(`${origin}/api/${path}/contracts`, {
    method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'large.pdf', ...headers }, body, duplex: 'half',
  } as RequestInit)
  const contractEnv = { ...env, CONTRACTS: bucket as unknown as R2Bucket }
  await assert.rejects(uploadContract(oversizeRequest(textPdf('456 Oak Street'), { 'Content-Length': String(MAX_CONTRACT_BYTES + 1) }), contractEnv, property, user),
    error => error instanceof HttpError && error.status === 413)
  const streamed = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(MAX_CONTRACT_BYTES)); controller.enqueue(new Uint8Array(1)); controller.close() } })
  await assert.rejects(uploadContract(oversizeRequest(streamed), contractEnv, property, user), error => error instanceof HttpError && error.status === 413)
  assert.equal((await bucket.list()).objects.length, before)
  const bytes = textPdf('Purchase agreement for 456 Oak Street, Springfield NY 12345.')
  const uploaded = await contractUpload(property, bytes)
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data))
  assert.match(uploaded.data.sha256, /^[a-f0-9]{64}$/)
  assert.equal(uploaded.data.size, bytes.byteLength)
  assert.equal((await bucket.list()).objects.length, before + 1)
  assert.equal((await api<Detail>(path)).data.contractVerified, true)
  const download = await mf.dispatchFetch(`${origin}/api/${path}/contracts/${uploaded.data.id}`, { headers: { 'Cf-Access-Jwt-Assertion': tokens.alice } })
  assert.equal(download.status, 200)
  assert.match(download.headers.get('content-disposition')!, /^attachment;/)
  assert.equal(download.headers.get('cache-control'), 'no-store')
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes)

  const bob = (await api<User>('me', 'GET', undefined, 'bob')).data
  assert.equal((await api(`${path}/contracts`, 'GET', undefined, 'bob')).status, 404)
  assert.equal((await api(`${path}/members`, 'POST', { userId: bob.id, role: 'editor' })).status, 201)
  assert.equal((await contractUpload(property, bytes, 'bob')).status, 403)
  assert.equal((await api(`${path}/contracts/${uploaded.data.id}`, 'GET', undefined, 'bob')).status, 403)
  const shared = (await api<Detail>(path, 'GET', undefined, 'bob')).data
  assert.deepEqual(shared.contracts, [])
  assert.equal(shared.contractVerified, true)
  for (const stage of [...pipelineStages.slice(1), 'Working', 'Contracted']) {
    const moved = await api<Property>(path, 'PATCH', { version: property.version, stage })
    assert.equal(moved.status, 200, JSON.stringify(moved.data))
    property = moved.data
    assert.equal(property.stage, stage)
    assert.equal(property.binId, bin.id)
  }
  assert.equal((await api(path, 'PATCH', { version: property.version, enteredAddress: 'Philadelphia exact' })).status, 422)
  property = (await api<Property>(path, 'PATCH', { version: property.version, stage: 'Working' })).data
  property = (await api<Property>(path, 'PATCH', { version: property.version, enteredAddress: 'Philadelphia exact' })).data
  assert.equal((await api<Detail>(path)).data.contractVerified, false)
  assert.equal((await api(path, 'PATCH', { version: property.version, stage: 'Contracted' })).status, 422)
  assert.ok((await api<Detail>(path)).data.history.some(event => event.action === 'stage_changed' && (event.after as Property).stage === 'Contracted'))
})

test('raw PDF uploads retain origin protections and cannot widen the JSON mutation surface', async () => {
  const property = await createProperty('Upload origin', { enteredAddress: 'Single match' })
  const bytes = textPdf('456 Oak Street')
  assert.equal((await contractUpload(property, bytes, 'alice', { Origin: 'https://other.example' })).status, 403)
  assert.equal((await contractUpload(property, bytes, 'alice', { Origin: '' })).status, 403)
  assert.equal((await contractUpload(property, bytes, 'alice', { 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  assert.equal((await contractUpload(property, bytes, 'alice', { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await contractUpload(property, bytes, 'alice', { 'X-File-Name': 'contract.txt' })).status, 415)
  assert.equal((await contractUpload(property, bytes, 'alice', { 'X-File-Name': '%broken' })).status, 400)
  assert.equal((await api('properties', 'POST', {}, 'alice', { 'Content-Type': 'application/pdf' })).status, 415)
  const request = () => new Request(`${origin}/api/properties/${property.id}/contracts`, {
    method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'contract.pdf' }, body: bytes,
  })
  await assert.rejects(uploadContract(request(), env, property, user), error => error instanceof HttpError && error.status === 503)
  const bucket = await mf.getR2Bucket('CONTRACTS'), count = (await bucket.list()).objects.length
  await assert.rejects(uploadContract(request(), { ...env, CONTRACTS: bucket as unknown as R2Bucket }, { ...property, version: property.version + 1 }, user),
    error => error instanceof HttpError && error.status === 409)
  assert.equal((await bucket.list()).objects.length, count, 'metadata conflict removes the unreferenced R2 object')
})

test('branch Preview contracts stay in their own storage scope although Previews share the production database', async () => {
  const property = await createProperty('Preview contract', { enteredAddress: 'Single match' })
  const preview = { ...env, APP_ORIGIN: origin, PREVIEW_WORKER_HOSTNAME: 'reops-ui.example.workers.dev', CONTRACTS: await mf.getR2Bucket('CONTRACTS') as unknown as R2Bucket }
  const stored = await uploadContract(new Request(`${origin}/api/properties/${property.id}/contracts`, {
    method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'preview.pdf' }, body: textPdf('Agreement for 456 Oak Street, Springfield NY 12345.'),
  }), preview, property, user)
  assert.equal(await verifiedContract(preview, property), true)
  assert.deepEqual((await listContracts(preview, property, user)).map(contract => contract.id), [stored.id])
  const path = `properties/${property.id}`
  const detail = (await api<Detail>(path)).data
  assert.equal(detail.contractVerified, false)
  assert.deepEqual(detail.contracts, [])
  assert.equal((await api(`${path}/contracts/${stored.id}`)).status, 404)
  assert.equal((await api(path, 'PATCH', { version: property.version, stage: 'Contracted' })).status, 422)
})

test('scheduled geocoding keeps a contracted address when the new geocode would invalidate its verified contract', async () => {
  const draft = await createProperty('Contracted draft', { enteredAddress: '' })
  await db.prepare("UPDATE properties SET data=json_set(data,'$.enteredAddress',?) WHERE id=?").bind('456 Oak Street', draft.id).run()
  const path = `properties/${draft.id}`
  let property = (await api<Detail>(path)).data.property
  assert.equal(property.verificationStatus, 'unverified')
  assert.equal((await contractUpload(property, textPdf('Purchase agreement for 456 Oak Street.'))).status, 201)
  const contracted = await api<Property>(path, 'PATCH', { version: property.version, stage: 'Contracted' })
  assert.equal(contracted.status, 200, JSON.stringify(contracted.data))
  property = contracted.data
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  // Earlier provider-failure drafts are older and would fill the 5-row backfill batch; park them so this row is processed.
  const parked = (await db.prepare("SELECT id FROM properties WHERE json_extract(data,'$.verificationStatus')='unverified' AND id<>?")
    .bind(draft.id).all<{ id: string }>()).results.map(row => row.id)
  const setStatus = (status: string) => Promise.all(parked.map(id => db.prepare("UPDATE properties SET data=json_set(data,'$.verificationStatus',?) WHERE id=?").bind(status, id).run()))
  await setStatus('ambiguous')
  try {
    for (let run = 0; run < 2; run++) {
      let work!: Promise<unknown>
      await worker.scheduled({} as ScheduledController, { ...env, APP_ORIGIN: origin }, { waitUntil(promise) { work = promise } } as ExecutionContext)
      await work
    }
  } finally {
    globalThis.fetch = originalFetch
    await setStatus('unverified')
  }
  const held = (await api<Detail>(path)).data
  assert.equal(held.contractVerified, true)
  assert.equal(held.property.stage, 'Contracted')
  assert.equal(held.property.enteredAddress, '456 Oak Street')
  assert.equal(held.property.normalizedAddress, property.normalizedAddress)
  assert.equal(held.property.latitude, property.latitude)
  assert.equal(held.property.verificationStatus, 'failed')
  assert.match(held.property.verificationMessage, /verified contract/)
  assert.equal(held.property.updatedBy, 'system:geocoder')
  assert.equal(held.property.version, property.version + 1, 'the held state leaves the retry queue')
})

test('follow-up tasks feed the dashboard and cron notifications without changing the property stage', async () => {
  const property = await createProperty('Task subject')
  const path = `properties/${property.id}/reminders`, dueAt = new Date(Date.now() + 86400000).toISOString()
  assert.ok((await api<Dashboard>('dashboard')).data.needsTaskPropertyIds.includes(property.id))
  assert.equal((await api(path, 'POST', { taskType: 'Invented', dueAt, timeZone: 'UTC' })).status, 400)
  assert.equal((await api(path, 'POST', { taskType: 'Follow Up', dueAt: new Date(0).toISOString(), timeZone: 'UTC' })).status, 400)
  const created = await api<Reminder>(path, 'POST', { taskType: 'DO NOT CALL', notes: 'Review correspondence only.', dueAt, timeZone: 'UTC' })
  assert.equal(created.status, 201)
  assert.equal(created.data.notes, 'Review correspondence only.')
  assert.equal((await api<Detail>(`properties/${property.id}`)).data.property.stage, 'Working')
  const dashboard = (await api<Dashboard>('dashboard')).data
  assert.ok(dashboard.upcoming.some(task => task.id === created.data.id && task.taskType === 'DO NOT CALL'))
  assert.equal(dashboard.needsTaskPropertyIds.includes(property.id), false)
  assert.equal((await api(`${path}/${created.data.id}`, 'PATCH', { state: 'completed' })).status, 200)
  assert.ok((await api<Dashboard>('dashboard')).data.needsTaskPropertyIds.includes(property.id))
  const next = await api<Reminder>(path, 'POST', { taskType: 'Signed', dueAt, timeZone: 'UTC' })
  await db.prepare('UPDATE reminders SET due_at=?,updated_by=? WHERE id=?').bind(new Date(Date.now() - 60000).toISOString(), user.id, next.data.id).run()
  await scheduledWork(env)
  assert.ok((await api<Notification[]>('notifications')).data.some(notification => notification.propertyId === property.id && notification.title === 'Signed'))
  assert.equal((await api<Detail>(`properties/${property.id}`)).data.property.stage, 'Working')
})

test('pipeline migration preserves every existing column and row and adds non-destructive defaults', async () => {
  const legacy = await mf.getD1Database('MIGRATION_BASE')
  await applyMigrations(legacy, name => name < '0010')
  const property = await createProperty('Migration source')
  const { stage: _stage, ...data } = property
  await legacy.prepare('INSERT INTO users(id,name,stamp) VALUES(?,?,?)').bind(user.id, user.name, user.stamp).run()
  await legacy.prepare('INSERT INTO bins(id,owner_id,name,color,position) VALUES(?,?,?,?,?)').bind(bin.id, user.id, bin.name, bin.color, bin.position).run()
  await legacy.prepare('INSERT INTO properties(id,owner_id,bin_id,creator_id,created_at,updated_by,updated_at,version,data) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(data.id, user.id, data.binId, user.id, data.createdAt, user.id, data.updatedAt, data.version, JSON.stringify(data)).run()
  await legacy.prepare("INSERT INTO reminders(id,property_id,owner_id,title,due_at,time_zone,created_by,updated_by) VALUES('legacy-task',?,?,?,?,'UTC',?,?)")
    .bind(data.id, user.id, 'Original reminder', new Date(Date.now() + 86400000).toISOString(), user.id, user.id).run()
  const tables = (await legacy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all<{ name: string }>()).results
  const snapshot = []
  for (const { name } of tables) {
    const columns = (await legacy.prepare(`PRAGMA table_info("${name}")`).all<{ name: string }>()).results.map(column => `"${column.name}"`).join(',')
    const query = `SELECT ${columns} FROM "${name}" ORDER BY rowid`
    snapshot.push({ query, rows: (await legacy.prepare(query).all()).results })
  }
  await applyMigrations(legacy, name => name.startsWith('0010'))
  for (const entry of snapshot) assert.deepEqual((await legacy.prepare(entry.query).all()).results, entry.rows, entry.query)
  assert.equal(await legacy.prepare('SELECT stage FROM properties WHERE id=?').bind(data.id).first('stage'), 'Working')
  assert.equal(await legacy.prepare("SELECT task_type FROM reminders WHERE id='legacy-task'").first('task_type'), 'Follow Up')
  assert.deepEqual((await legacy.prepare('PRAGMA foreign_key_check').all()).results, [])
})

test('migrations already applied in production are never edited', async () => {
  const applied: Record<string, string> = {
    '0001_initial.sql': '3949c2c2d0b2c542b997e8d38b9338a9aca1fd5a62944077d8a56b2824f8075d',
    '0002_property_members.sql': '5a67cbc304f9b6cd7641256b06d5c80bf45b62bc9d8a72e9f44fa85d16754008',
    '0003_system_attribution.sql': 'ed0c0bb80e8ce149a75054efecc278ae5957b640650be5699a9094b0cd7a9b65',
    '0004_notification_consent.sql': '79d4077b0874cc47aea0107d9f9c79638487979ae74c38963fd858546a1a7281',
    '0005_property_gps.sql': 'd3a90ddb4904832c244b8cdcddeb4a041296aa6833c578d4f0c95119844eb307',
    '0006_geocoder_actor.sql': 'a5ad7af1678f2b80e9a24f9d871f2dccfe549c6a594539eb59bc3e18cdef16f1',
    '0007_property_enrichment.sql': '363da73aa9c9dc9994558d33ed3f109b736a4f117ca2d4414e6eff8ff1bf336b',
    '0008_area_searches.sql': 'd98d296da51608b1112553e058b249e47f6bbb56ce213fa7b625928ff563c593',
    '0009_property_contacts.sql': '7549c0f1bb3e0d74d74543863994727f05ed21064945fdf1cce57c2efc4c1c88',
    '0010_pipeline_contracts.sql': '984b695f2b4b4c4fe96ad668f7f23c8eed388637e645b8c075f74d4c52939aa0',
    '0011_contract_scope_ai_stage.sql': '59d3389c3a9fe317d30aaeda8d86704d317866eb0118e63b99eb487dfce7248a',
  }
  for (const [name, expected] of Object.entries(applied)) {
    const text = (await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n')
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, '0')).join('')
    assert.equal(digest, expected, `${name} was applied in production; add a new migration instead of editing it`)
  }
})

test('0011 repairs the production 0010 schema so property detail and contract queries stop failing', async () => {
  const production = await mf.getD1Database('MIGRATION_PRODUCTION') as unknown as D1Database
  await applyMigrations(production, name => name < '0011')
  const property = await createProperty('Production upgrade', { enteredAddress: 'Single match' })
  const { stage: _stage, ...data } = property
  await production.prepare('INSERT INTO users(id,name,stamp) VALUES(?,?,?)').bind(user.id, user.name, user.stamp).run()
  await production.prepare('INSERT INTO bins(id,owner_id,name,color,position) VALUES(?,?,?,?,?)').bind(bin.id, user.id, bin.name, bin.color, bin.position).run()
  await production.prepare("INSERT INTO properties(id,owner_id,bin_id,creator_id,created_at,updated_by,updated_at,version,data,stage) VALUES(?,?,?,?,?,?,?,?,?,'Pending')")
    .bind(data.id, user.id, data.binId, user.id, data.createdAt, user.id, data.updatedAt, data.version, JSON.stringify(data)).run()
  const now = new Date().toISOString()
  await production.prepare("INSERT INTO property_documents(id,property_id,owner_id,r2_key,filename,size,sha256,verified_address,created_at,verified_at) VALUES('legacy-doc',?,?,'legacy/key.pdf','legacy.pdf',10,?,'456 oak',?,?)")
    .bind(data.id, user.id, 'a'.repeat(64), now, now).run()
  const productionEnv = { ...env, DB: production, APP_ORIGIN: origin }
  await assert.rejects(verifiedContract(productionEnv, property), /no such column: storage_scope/, 'the deployed code fails on the applied 0010 schema')
  await assert.rejects(listContracts(productionEnv, property, user), /no such column: storage_scope/)

  const tables = (await production.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all<{ name: string }>()).results
  const snapshot = []
  for (const { name } of tables) {
    const columns = (await production.prepare(`PRAGMA table_info("${name}")`).all<{ name: string }>()).results.map(column => `"${column.name}"`).join(',')
    const query = `SELECT ${columns} FROM "${name}" ORDER BY rowid`
    snapshot.push({ query, rows: (await production.prepare(query).all()).results })
  }
  await applyMigrations(production, name => name.startsWith('0011'))
  for (const entry of snapshot) assert.deepEqual((await production.prepare(entry.query).all()).results, entry.rows, entry.query)
  assert.equal(await production.prepare("SELECT storage_scope FROM property_documents WHERE id='legacy-doc'").first('storage_scope'), 'unscoped')
  assert.equal(await verifiedContract(productionEnv, property), false, 'unattributed legacy documents fail closed')
  assert.deepEqual(await listContracts(productionEnv, property, user), [])
  assert.match(String(await production.prepare("SELECT sql FROM sqlite_master WHERE name='property_documents_match'").first('sql')), /storage_scope/)
  for (const name of ['ai_creation_rule', 'ai_property_change', 'ai_reminder_delivery'])
    assert.match(String(await production.prepare('SELECT sql FROM sqlite_master WHERE type=? AND name=?').bind('trigger', name).first('sql')), /json_set\([^)]*'\$\.stage'/)
  await production.prepare('INSERT INTO ai_rules(property_id,owner_id,rule_json,updated_by) VALUES(?,?,?,?)')
    .bind(data.id, user.id, JSON.stringify({ enabled: true, triggers: ['field_change'], watchedFields: ['stage'], fields: ['stage'] }), user.id).run()
  await production.prepare("UPDATE properties SET stage='Closed',version=version+1 WHERE id=?").bind(data.id).run()
  assert.equal(JSON.parse(String(await production.prepare('SELECT payload FROM ai_jobs WHERE property_id=?').bind(data.id).first('payload'))).stage, 'Closed')
  assert.deepEqual((await production.prepare('PRAGMA foreign_key_check').all()).results, [])
})

/** Runs an operator script from ops/team-workspace the way `wrangler d1 execute --file` would, ignoring commented-out SQL. */
async function teamScript(database: { prepare(sql: string): { run(): Promise<unknown> } }, name: string) {
  const script = (await readFile(new URL(`../ops/team-workspace/${name}`, import.meta.url), 'utf8')).replace(/^\s*--.*$/gm, '')
  for (const sql of script.match(/(?:INSERT|UPDATE)[\s\S]*?;/g)!) await database.prepare(sql).run()
}
async function tableSnapshot(database: D1Database, skipColumn = '') {
  const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all<{ name: string }>()).results
  const snapshot: { table: string; query: string; rows: unknown[] }[] = []
  for (const { name } of tables) {
    const columns = (await database.prepare(`PRAGMA table_info("${name}")`).all<{ name: string }>()).results
      .filter(column => column.name !== skipColumn).map(column => `"${column.name}"`).join(',')
    const query = `SELECT ${columns} FROM "${name}" ORDER BY rowid`
    snapshot.push({ table: name, query, rows: (await database.prepare(query).all()).results })
  }
  return snapshot
}

test('team workspace members share one dataset with preserved attribution; outsiders, private records, and deactivation stay closed', async () => {
  tokens.carol = await token('carol'); tokens.dave = await token('dave')
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => upstream(new Request(input, init))) as typeof fetch
  try {
    const carol = (await api<User>('me', 'GET', undefined, 'carol')).data
    assert.equal(carol.workspace, null, 'no workspace exists until an operator enables one')
    const carolBin = (await api<Bin[]>('bins', 'GET', undefined, 'carol')).data[0]
    const create = async (name: string, extras: Record<string, unknown> = {}) => {
      const created = await api<Property>('properties', 'POST', { name, enteredAddress: '123 Main', binId: carolBin.id, tags: ['lead'], attributes: { price: 100 },
        unlocatedDraft: true, allowDuplicate: true, ...extras }, 'carol')
      assert.equal(created.status, 201, JSON.stringify(created.data))
      return created.data
    }
    const board = async (who: string) => (await api<Property[]>('properties', 'GET', undefined, who)).data.map(p => `${p.id}:${p.stage}:${p.name}`).sort()
    const privateBefore = await create('Private before enable')
    assert.equal((await api(`properties/${privateBefore.id}`, 'GET', undefined, 'dave')).status, 404)

    const now = new Date().toISOString()
    await db.batch([
      db.prepare("INSERT INTO workspaces(id,name,access_issuer,access_aud) VALUES('outside-team','Outside Team',?,'outside-audience')").bind(issuer),
      db.prepare("INSERT INTO users(id,name,stamp) VALUES('outside-user','outsider@example.com','OUTSIDE1')"),
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id) VALUES('outside-team','outside-user')"),
      db.prepare("INSERT INTO bins(id,owner_id,name,color,position) VALUES('bin:outside','outside-user','Inbox','#123456',0)"),
      db.prepare("INSERT INTO properties(id,owner_id,bin_id,creator_id,created_at,updated_by,updated_at,data,workspace_id) VALUES('outside-property','outside-user','bin:outside','outside-user',?,'outside-user',?,?,'outside-team')")
        .bind(now, now, JSON.stringify({ id: 'outside-property', name: 'Outside', enteredAddress: '1 Outside St' })),
      db.prepare("INSERT INTO workspaces(id,name,access_issuer,access_aud) VALUES('reops-team','RE:OPS Team',?,'test-audience')").bind(issuer),
    ])
    const team = { id: 'reops-team', name: 'RE:OPS Team' }
    assert.deepEqual((await api<User>('me', 'GET', undefined, 'carol')).data.workspace, team)
    const dave = (await api<User>('me', 'GET', undefined, 'dave')).data
    assert.deepEqual(dave.workspace, team)
    assert.equal((await api(`properties/${privateBefore.id}`, 'GET', undefined, 'dave')).status, 404, 'enabling never discloses existing records')
    assert.equal((await api('properties', 'POST', { name: 'Forged', enteredAddress: '', unlocatedDraft: true, binId: carolBin.id, workspaceId: 'outside-team' }, 'carol')).status, 400,
      'a client-supplied workspace is rejected, not trusted')

    const shared = await create('Team shared', { enteredAddress: 'Single match',     contacts: [{ name: 'Team Seller Entity', mailingAddress: '9 Team Way', phones: [], emails: [], relationship: 'owner', notes: 'Seller prefers mornings' }] })
    const path = `properties/${shared.id}`
    const daveView = (await api<Detail>(path, 'GET', undefined, 'dave')).data
    assert.deepEqual(daveView.access, { edit: true, contracts: true, team: true })
        assert.deepEqual(daveView.contacts!.map(contact => [contact.name, contact.notes]), [['Team Seller Entity', 'Seller prefers mornings']])
    assert.deepEqual(await board('dave'), [`${shared.id}:Working:Team shared`])
    for (const who of ['carol', 'dave']) assert.ok((await api<Dashboard>('dashboard', 'GET', undefined, who)).data.needsTaskPropertyIds.includes(shared.id), who)

    const edited = await api<Property>(path, 'PATCH', { version: shared.version, name: 'Team shared, edited' }, 'dave')
    assert.equal(edited.status, 200, JSON.stringify(edited.data))
    assert.equal(edited.data.creatorId, carol.id); assert.equal(edited.data.createdAt, shared.createdAt); assert.equal(edited.data.updatedBy, dave.id)
    assert.equal((await api(`${path}/notes`, 'POST', { body: 'Dave called the seller' }, 'dave')).status, 201)
    const dueAt = new Date(Date.now() + 86400000).toISOString()
    const task = await api<Reminder>(`${path}/reminders`, 'POST', { taskType: 'Follow Up', notes: 'Send comps', dueAt, timeZone: 'UTC' }, 'dave')
    assert.equal(task.status, 201, JSON.stringify(task.data))
    for (const who of ['carol', 'dave']) {
      const dashboard = (await api<Dashboard>('dashboard', 'GET', undefined, who)).data
      const upcoming = dashboard.upcoming.find(item => item.id === task.data.id)
      assert.equal(upcoming?.createdBy, dave.id, who); assert.equal(upcoming?.createdByName, 'dave@example.com', who)
      assert.equal(dashboard.needsTaskPropertyIds.includes(shared.id), false, who)
    }

    const bytes = textPdf('Purchase agreement for 456 Oak Street, Springfield NY 12345.')
    const uploaded = await contractUpload(shared, bytes, 'dave')
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data))
    assert.deepEqual({ ...await db.prepare('SELECT owner_id AS owner,uploaded_by AS uploader FROM property_documents WHERE id=?').bind(uploaded.data.id).first() },
      { owner: carol.id, uploader: dave.id })
    assert.deepEqual((await api<Detail>(path, 'GET', undefined, 'carol')).data.contracts.map(document => document.id), [uploaded.data.id])
    const download = await mf.dispatchFetch(`${origin}/api/${path}/contracts/${uploaded.data.id}`, { headers: { 'Cf-Access-Jwt-Assertion': tokens.carol } })
    assert.equal(download.status, 200)
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes)
    const version = (await api<Detail>(path, 'GET', undefined, 'dave')).data.property.version
    const contracted = await api<Property>(path, 'PATCH', { version, stage: 'Contracted' }, 'dave')
    assert.equal(contracted.status, 200, JSON.stringify(contracted.data))
    assert.deepEqual(await board('dave'), [`${shared.id}:Contracted:Team shared, edited`])
    assert.deepEqual(await board('carol'), [`${privateBefore.id}:Working:Private before enable`, `${shared.id}:Contracted:Team shared, edited`].sort())

    const ownerView = (await api<Detail>(path, 'GET', undefined, 'carol')).data
    const actors = (action: string) => ownerView.history.filter(entry => entry.action === action).map(entry => entry.actorId)
    assert.deepEqual(actors('created'), [carol.id])
    assert.ok(actors('updated').includes(dave.id))
    assert.deepEqual(actors('reminder_created'), [dave.id])
    assert.deepEqual(actors('contract_verified'), [dave.id])
    assert.deepEqual(actors('stage_changed'), [dave.id])
    assert.equal(ownerView.notes.at(-1)?.actorId, dave.id)

    for (const who of ['carol', 'dave']) {
      assert.equal((await api('properties/outside-property', 'GET', undefined, who)).status, 404, who)
      assert.equal((await api('properties/outside-property', 'PATCH', { version: 1, name: 'Cross-team edit' }, who)).status, 404, who)
      assert.equal((await api('properties/outside-property/reminders', 'POST', { taskType: 'Follow Up', dueAt, timeZone: 'UTC' }, who)).status, 404, who)
      assert.equal((await api('properties/outside-property/contracts/any', 'GET', undefined, who)).status, 404, who)
      assert.equal((await board(who)).some(entry => entry.startsWith('outside-property')), false, who)
    }
    const outsideToken = await new SignJWT({ email: 'outsider@example.com' }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(issuer).setAudience('outside-audience').setSubject('outside-user').setIssuedAt().setExpirationTime('1h').sign(privateKey)
    assert.equal((await api(path, 'GET', undefined, outsideToken)).status, 401, 'another Access application cannot reach this team')

    await db.prepare('UPDATE reminders SET due_at=?,updated_by=? WHERE id=?').bind(new Date(Date.now() - 60000).toISOString(), dave.id, task.data.id).run()
    await scheduledWork(env)
    assert.ok((await api<Notification[]>('notifications', 'GET', undefined, 'dave')).data.some(notification => notification.propertyId === shared.id))
    assert.equal((await api<Notification[]>('notifications', 'GET', undefined, 'carol')).data.some(notification => notification.propertyId === shared.id), false,
      'notifications stay personal to the task creator')

    await teamScript(db, 'backfill.sql')
    await teamScript(db, 'backfill.sql')
    assert.deepEqual(await board('dave'), await board('carol'))
    const backfilled = (await api<Detail>(`properties/${privateBefore.id}`, 'GET', undefined, 'dave')).data
    assert.deepEqual(backfilled.history.filter(entry => entry.action.startsWith('workspace_')).map(entry => [entry.action, entry.actorId]),
      [['workspace_shared', 'system:workspace']])
    assert.equal(backfilled.property.version, privateBefore.version); assert.equal(backfilled.property.updatedBy, carol.id)

    const job = await api<AIJob>(`${path}/ai`, 'POST', { fields: ['name'], idempotencyKey: 'team-member-request' }, 'dave')
    assert.equal(job.status, 202, JSON.stringify(job.data))
    assert.ok((await api<Detail>(path, 'GET', undefined, 'carol')).data.aiJobs.some(item => item.id === job.data.id))
    // The route also starts processing through waitUntil; let that attempt settle so the queue below is deterministic.
    for (let wait = 0; wait < 50; wait++) {
      const row = await db.prepare('SELECT state,attempts FROM ai_jobs WHERE id=?').bind(job.data.id).first<{ state: string; attempts: number }>()
      if (row && row.attempts > 0 && row.state !== 'running') break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const current = (await api<Detail>(path, 'GET', undefined, 'dave')).data.property
    const allowed = await enqueueManual(env, dave.id, current, ['name'], 'team-member-allowed', 'reops-team')
    aiCalls = []
    await processJobs(env)
    assert.equal(await db.prepare('SELECT state FROM ai_jobs WHERE id=?').bind(allowed.id).first('state'), 'successful')
    assert.equal(aiCalls.length, 1)
    const queued = await enqueueManual(env, dave.id, current, ['name'], 'team-member-revoked', 'reops-team')
    await teamScript(db, 'rollback.sql')
    aiCalls = []
    await processJobs(env)
    const afterRollback = (await api<Detail>(path, 'GET', undefined, 'carol')).data
    const revoked = afterRollback.aiJobs.find(item => item.id === queued.id)!
    assert.equal(revoked.state, 'failed'); assert.match(revoked.error!, /authorization.*revoked/i)
    assert.equal(aiCalls.length, 0)
    assert.equal((await api<User>('me', 'GET', undefined, 'dave')).data.workspace, null)
    assert.equal((await api(path, 'GET', undefined, 'dave')).status, 404)
    assert.deepEqual(await board('dave'), [])
    assert.equal((await api<Dashboard>('dashboard', 'GET', undefined, 'dave')).data.upcoming.some(item => item.propertyId === shared.id), false)
    assert.equal(afterRollback.access?.contracts, true, 'the creator keeps the property and its contracts')
    assert.deepEqual(afterRollback.contracts.map(document => document.id), [uploaded.data.id])
  } finally {
    globalThis.fetch = originalFetch
    await db.prepare("UPDATE workspaces SET active=0 WHERE id IN ('reops-team','outside-team')").run()
  }
})

test('0012 keeps production-shaped data private until approved scripts enable and back-fill one Access-bound team', async () => {
  const database = await mf.getD1Database('MIGRATION_TEAM') as unknown as D1Database
  await applyMigrations(database, name => name < '0012')
  const accessIssuer = 'https://anthonyvillar.cloudflareaccess.com'
  const [memberA, memberB, absent] = ['member-a', 'member-b', 'not-signed-in'].map(sub => `${accessIssuer}|${sub}`)
  const now = new Date().toISOString(), due = new Date(Date.now() + 86400000).toISOString()
  await database.batch([memberA, memberB, absent].flatMap((id, index) => [
    database.prepare('INSERT INTO users(id,name,stamp) VALUES(?,?,?)').bind(id, `member${index}@example.com`, `STAMP${index}`),
    database.prepare("INSERT INTO bins(id,owner_id,name,color,position) VALUES(?,?,'Inbox','#64748b',0)").bind(`inbox:${id}`, id),
    database.prepare("INSERT INTO properties(id,owner_id,bin_id,creator_id,created_at,updated_by,updated_at,version,data,stage) VALUES(?,?,?,?,?,?,?,3,?,'Pending')")
      .bind(`property-${index}`, id, `inbox:${id}`, id, now, id, now, JSON.stringify({ id: `property-${index}`, enteredAddress: `${index} Fixture St` })),
  ]))
  await database.batch([
    database.prepare("INSERT INTO reminders(id,property_id,owner_id,title,due_at,time_zone,created_by,updated_by) VALUES('fixture-task','property-0',?,'Follow Up',?,'UTC',?,?)").bind(memberA, due, memberA, memberA),
    database.prepare("INSERT INTO property_members(property_id,user_id,role) VALUES('property-0',?,'viewer')").bind(absent),
    database.prepare("INSERT INTO property_documents(id,property_id,owner_id,r2_key,filename,size,sha256,verified_address,created_at,verified_at,storage_scope) VALUES('fixture-doc','property-0',?,'property-0/fixture.pdf','contract.pdf',10,?,'0 fixture',?,?,'fixture-scope')")
      .bind(memberA, 'b'.repeat(64), now, now),
  ])
  const before = await tableSnapshot(database)
  await applyMigrations(database, name => name.startsWith('0012'))
  for (const entry of before) {
    const rows = (await database.prepare(entry.query).all<{ id?: string }>()).results
    assert.deepEqual(entry.table === 'users' ? rows.filter(row => row.id !== 'system:workspace') : rows, entry.rows, entry.query)
  }
  assert.equal(await database.prepare("SELECT name FROM users WHERE id='system:workspace'").first('name'), 'Team Workspace')
  assert.equal(await database.prepare('SELECT count(*) AS total FROM workspaces').first('total'), 0, '0012 alone shares nothing')
  assert.equal(await database.prepare('SELECT count(*) AS total FROM properties WHERE workspace_id IS NOT NULL').first('total'), 0)
  assert.equal(await database.prepare("SELECT uploaded_by FROM property_documents WHERE id='fixture-doc'").first('uploaded_by'), null)

  await teamScript(database, 'enable.sql')
  const wrangler = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
  const domains = new Set([...wrangler.matchAll(/"ACCESS_TEAM_DOMAIN":\s*"([^"]+)"/g)].map(match => `https://${match[1]}`))
  const audiences = new Set([...wrangler.matchAll(/"ACCESS_AUD":\s*"([^"]+)"/g)].map(match => match[1]))
  assert.equal(domains.size, 1); assert.equal(audiences.size, 1)
  assert.deepEqual({ ...await database.prepare("SELECT access_issuer AS issuer,access_aud AS audience,active FROM workspaces WHERE id='reops-team'").first() },
    { issuer: [...domains][0], audience: [...audiences][0], active: 1 }, 'enable.sql binds exactly the deployed Access application')
  for (const id of [memberA, memberB]) await database.prepare(`INSERT OR IGNORE INTO workspace_members(workspace_id,user_id)
    SELECT id,? FROM workspaces WHERE access_issuer=? AND access_aud=? AND active=1`).bind(id, accessIssuer, [...audiences][0]).run()
  assert.equal(await database.prepare('SELECT count(*) AS total FROM properties WHERE workspace_id IS NOT NULL').first('total'), 0, 'enable.sql alone shares nothing')

  const enabled = await tableSnapshot(database, 'workspace_id')
  await teamScript(database, 'backfill.sql')
  await teamScript(database, 'backfill.sql')
  for (const entry of enabled.filter(item => item.table !== 'property_history'))
    assert.deepEqual((await database.prepare(entry.query).all()).results, entry.rows, `back-fill changes only workspace_id: ${entry.query}`)
  const history = enabled.find(item => item.table === 'property_history')!
  const afterHistory = (await database.prepare(history.query).all<{ actor_id: string; action: string; property_id: string }>()).results
  assert.deepEqual(afterHistory.slice(0, history.rows.length), history.rows)
  assert.deepEqual(afterHistory.slice(history.rows.length).map(entry => [entry.property_id, entry.actor_id, entry.action]),
    [['property-0', 'system:workspace', 'workspace_shared'], ['property-1', 'system:workspace', 'workspace_shared']], 'one attributed row per shared property, idempotent')
  assert.deepEqual((await database.prepare('SELECT id,workspace_id AS workspace FROM properties ORDER BY id').all()).results,
    [{ id: 'property-0', workspace: 'reops-team' }, { id: 'property-1', workspace: 'reops-team' }, { id: 'property-2', workspace: null }],
    'owners who never signed in stay private')

  const document = (id: string, uploader: string) => database.prepare(`INSERT INTO property_documents(id,property_id,owner_id,uploaded_by,storage_scope,r2_key,filename,size,sha256,verified_address,created_at,verified_at)
    VALUES(?,'property-0',?,?,'fixture-scope',?,'contract.pdf',10,?,'0 fixture',?,?)`).bind(id, memberA, uploader, `property-0/${id}.pdf`, 'c'.repeat(64), now, now)
  await assert.rejects(document('outsider-doc', absent).run(), /uploader must own the property or belong to its workspace/)
  await document('member-doc', memberB).run()
  assert.equal(await database.prepare("SELECT actor_id FROM property_history WHERE action='contract_verified' AND after_data LIKE '%member-doc%'").first('actor_id'), memberB)
  await assert.rejects(database.prepare("UPDATE properties SET workspace_id='elsewhere' WHERE id='property-0'").run(), /cannot move between workspaces/)

  const deliver = async (id: string) => {
    await database.prepare("INSERT INTO reminders(id,property_id,owner_id,title,due_at,time_zone,created_by,updated_by) VALUES(?,'property-0',?,'Team task',?,'UTC',?,?)")
      .bind(id, memberB, due, memberB, memberB).run()
    await database.prepare("UPDATE reminders SET state='delivered' WHERE id=?").bind(id).run()
    return database.prepare('SELECT owner_id FROM notifications WHERE reminder_id=?').bind(id).first('owner_id')
  }
  assert.equal(await deliver('team-task'), memberB, 'a current member receives their own task notification')
  await teamScript(database, 'rollback.sql')
  assert.equal(await database.prepare("SELECT active FROM workspaces WHERE id='reops-team'").first('active'), 0)
  assert.equal(await deliver('after-rollback'), null, 'deactivation stops roster-based delivery')
  await assert.rejects(document('after-rollback-doc', memberB).run(), /uploader must own the property/)
  assert.equal(await database.prepare("SELECT workspace_id FROM properties WHERE id='property-0'").first('workspace_id'), 'reops-team', 'rollback deletes nothing')
  assert.deepEqual((await database.prepare('PRAGMA foreign_key_check').all()).results, [])
})
