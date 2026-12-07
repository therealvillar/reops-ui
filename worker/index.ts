import type { AIRule, Bin, Dashboard, Detail, Layer, LayerFeature, Note, Property, PropertyAccess, Reminder, User } from '../shared/types'
import { propertyLabel } from '../shared/property'
import { isPipelineStage, isTaskType } from '../shared/pipeline'
import { canEdit, canView, workspaceId, workspaceRoster } from './access'
import { authenticate, protectOrigin } from './auth'
import { addressSelection, backfillAddresses, geocodeAddress, savedAddress, searchAddress } from './address'
import { propertyArea, recordArea, subjectActivity } from './area'
import { contactInsertStatements, findContactMatches, propertyContacts, validateContacts } from './contacts'
import { contractStorageScope, downloadContract, listContracts, uploadContract, verifiedContract } from './contracts'
import { contractAddressKey } from './contract-pdf'
import { enqueueManual, jobModel, processJobs, requireAI, scheduledWork, type JobRow } from './ai'
import { enqueueRefresh, enrichmentSources, jobInsert, processEnrichmentJobs, propertyEnrichment, researchAssessment, scheduleEnrichment } from './enrichment'
import { tileConfig } from './tile'
import { aiFields, assert, attributes, color, DEFAULT_VIEW, dueAt, HttpError, keys, object, rule, savedView, strings, text, timeZone } from './validation'

export interface Env {
  DB: D1Database
  ASSETS: Fetcher
  CONTRACTS?: R2Bucket
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
  APP_ORIGIN?: string
  PREVIEW_WORKER_HOSTNAME?: string
  DEV_AUTH?: string
  ADDRESS_TOKEN_SECRET?: string
  BUCKS_PARCELS_ENABLED?: string
  DELAWARE_ZONING_ENABLED?: string
  AI_ENDPOINT?: string
  AI_API_KEY?: string
  MAPTILER_BROWSER_KEY?: string
  GOOGLE_MAPS_EMBED_KEY?: string
  MAP_TILE_URL?: string
  MAP_TILE_MAX_ZOOM?: string
  MAP_TILE_ATTRIBUTION?: string
  PHILADELPHIA_OPA_ENABLED?: string
}
interface PropertyRow { id: string; owner_id: string; version: number; data: string; stage: Property['stage'] }
interface ReminderRow {
  id: string; property_id: string; title: string; due_at: string; time_zone: string
  state: Reminder['state']; error: string | null; created_by: string
  task_type: Reminder['taskType']; task_notes: string; created_by_name?: string | null
}
const propertyModel = (row: PropertyRow): Property => ({ ...JSON.parse(row.data), stage: row.stage })
const reminderModel = (r: ReminderRow): Reminder => ({ id: r.id, propertyId: r.property_id, title: r.title, dueAt: r.due_at, timeZone: r.time_zone, state: r.state, error: r.error, createdBy: r.created_by, taskType: r.task_type, notes: r.task_notes,
  ...(r.created_by_name ? { createdByName: r.created_by_name } : {}) })
const propertyLayer: Layer = { id: 'properties', name: 'Properties', color: '#80ffea', source: 'properties', latitudeField: 'latitude', longitudeField: 'longitude', labelField: 'displayAddress', filterableAttributes: ['stage', 'binId', 'tags', 'verificationStatus'] }
const response = (body: unknown, status = 200) => Response.json(body, { status })
async function body(request: Request) {
  assert(Number(request.headers.get('Content-Length') ?? 0) <= 100000, 'Request body too large', 413)
  const reader = request.body?.getReader()
  assert(reader, 'JSON request body required')
  const chunks: Uint8Array[] = []; let size = 0
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    size += chunk.value.byteLength
    if (size > 100000) { await reader.cancel(); throw new HttpError(413, 'Request body too large') }
    chunks.push(chunk.value)
  }
  const bytes = new Uint8Array(size); let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  try { return object(JSON.parse(new TextDecoder().decode(bytes))) } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'Invalid JSON')
  }
}
async function accessibleProperty(env: Env, user: User, id: string, edit = false): Promise<{ property: Property; access: PropertyAccess }> {
  const workspace = workspaceId(user)
  const row = await env.DB.prepare(`SELECT p.id,p.owner_id,p.version,p.data,p.stage,p.workspace_id,m.role FROM properties p
    LEFT JOIN property_members m ON m.property_id=p.id AND m.user_id=?
    WHERE p.id=? AND (p.owner_id=? OR m.user_id IS NOT NULL OR (p.workspace_id IS NOT NULL AND p.workspace_id=?))`)
    .bind(user.id, id, user.id, workspace).first<PropertyRow & { workspace_id: string | null; role: 'viewer' | 'editor' | null }>()
  assert(row, 'Property not found', 404)
  const owner = row.owner_id === user.id, team = row.workspace_id !== null && row.workspace_id === workspace
  const access: PropertyAccess = { edit: owner || row.role === 'editor' || team, contracts: owner || team, team }
  assert(!edit || access.edit, 'This property is read-only for your account', 403)
  return { property: propertyModel(row), access }
}
async function ownedBin(env: Env, user: User, id: unknown, ownerId = user.id) {
  const binId = text(id, 'binId', 300)
  assert(await env.DB.prepare('SELECT id FROM bins WHERE id=? AND owner_id=?').bind(binId, ownerId).first(), 'Bin not found', 404)
  return binId
}
async function listLayers(env: Env, user: User): Promise<Layer[]> {
  const rows = await env.DB.prepare('SELECT id,name,color,source,latitude_field AS latitudeField,longitude_field AS longitudeField,label_field AS labelField,filterable_attributes AS attrs FROM layers WHERE owner_id=? ORDER BY name').bind(user.id).all<Layer & { attrs: string }>()
  return [propertyLayer, ...rows.results.map(({ attrs, ...l }) => ({ ...l, filterableAttributes: JSON.parse(attrs) }))]
}
async function detail(env: Env, user: User, property: Property, access: PropertyAccess): Promise<Detail> {
  const id = property.id
  const [notes, history, reminders, jobs, aiRule, enrichment, contacts, contracts, contractVerified] = await Promise.all([
    env.DB.prepare('SELECT id,body,actor_id AS actorId,actor_name AS actorName,actor_stamp AS actorStamp,created_at AS createdAt FROM notes WHERE property_id=? ORDER BY created_at,id').bind(id).all<Note>(),
    env.DB.prepare('SELECT id,actor_id AS actorId,actor_name AS actorName,actor_stamp AS actorStamp,action,created_at AS createdAt,before_data,after_data FROM property_history WHERE property_id=? ORDER BY created_at,id').bind(id).all<{ id: string; actorId: string; actorName: string; actorStamp: string; action: string; createdAt: string; before_data: string | null; after_data: string }>(),
    env.DB.prepare('SELECT r.*,u.name AS created_by_name FROM reminders r LEFT JOIN users u ON u.id=r.created_by WHERE r.property_id=? ORDER BY r.due_at').bind(id).all<ReminderRow>(),
    env.DB.prepare('SELECT * FROM ai_jobs WHERE property_id=? ORDER BY created_at DESC').bind(id).all<JobRow>(),
    env.DB.prepare('SELECT rule_json FROM ai_rules WHERE property_id=?').bind(id).first<{ rule_json: string }>(),
    propertyEnrichment(env, property),
    propertyContacts(env.DB, user.id, property.id, workspaceId(user)),
    listContracts(env, property, user, access.contracts),
    verifiedContract(env, property),
  ])
  return { property, access, notes: notes.results, history: history.results.map(({ before_data, after_data, ...h }) => ({ ...h, before: before_data ? JSON.parse(before_data) : null, after: JSON.parse(after_data) })),
    reminders: reminders.results.map(reminderModel), aiJobs: jobs.results.map(jobModel), aiRule: aiRule ? JSON.parse(aiRule.rule_json) : null,
    enrichmentSources: enrichmentSources(env), ...enrichment, contacts, contracts, contractVerified }
}
async function requestHash(value: Record<string, unknown>): Promise<string> {
  const { idempotencyKey: _, ...payload } = value
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(payload)))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}
async function creationByKey(env: Env, user: User, key: string, hash: string): Promise<Property | null> {
  const previous = await env.DB.prepare('SELECT id,owner_id,version,data,stage,create_hash FROM properties WHERE owner_id=? AND create_key=?')
    .bind(user.id, key).first<PropertyRow & { create_hash: string | null }>()
  if (!previous) return null
  assert(previous.create_hash === hash, 'Idempotency key was already used for a different property request', 409)
  return propertyModel(previous)
}
async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  if (!url.pathname.startsWith('/api/')) {
    // The SPA and all API data use the same fail-closed identity gate.
    await authenticate(request, env)
    return env.ASSETS.fetch(request)
  }
  protectOrigin(request, env)
  const user = await authenticate(request, env)
  const parts = url.pathname.slice(5).split('/').map(p => decodeURIComponent(p))
  const [resource, id, sub, subId, action] = parts
  const method = request.method
  if (resource === 'me' && parts.length === 1 && method === 'GET') return response(user)
  if (resource === 'map' && id === 'config' && parts.length === 2 && method === 'GET') return response(tileConfig(env))
  if (resource === 'dashboard' && parts.length === 1 && method === 'GET') {
    const now = new Date().toISOString(), view = canView(user)
    // A task counts only while its creator can still reach the property; workspace tasks are visible to the whole team.
    const [reminders, working] = await Promise.all([
      env.DB.prepare(`SELECT r.*,u.name AS created_by_name,(p.workspace_id IS NOT NULL AND p.workspace_id=?) AS team
        FROM reminders r JOIN properties p ON p.id=r.property_id LEFT JOIN users u ON u.id=r.created_by
        WHERE r.state='scheduled' AND r.due_at>? AND ${view.sql}
        AND (p.owner_id=r.created_by OR EXISTS(SELECT 1 FROM property_members m WHERE m.property_id=p.id AND m.user_id=r.created_by) OR ${workspaceRoster('p', 'r.created_by')})
        ORDER BY r.due_at,r.id`).bind(workspaceId(user), now, ...view.params).all<ReminderRow & { team: number }>(),
      env.DB.prepare(`SELECT p.id FROM properties p WHERE p.stage='Working' AND ${view.sql}`).bind(...view.params).all<{ id: string }>(),
    ])
    const tasks = reminders.results.map(reminderModel), scheduled = new Set(tasks.map(task => task.propertyId))
    return response({ tasks, upcoming: tasks.filter((task, index) => task.createdBy === user.id || reminders.results[index].team === 1),
      needsTaskPropertyIds: working.results.filter(property => !scheduled.has(property.id)).map(property => property.id),
      contractsAvailable: Boolean(env.CONTRACTS), streetViewKey: env.GOOGLE_MAPS_EMBED_KEY || null } satisfies Dashboard)
  }
  if (resource === 'contacts' && id === 'matches' && parts.length === 2 && method === 'POST') {
    const b = await body(request); keys(b, ['name', 'mailingAddress'])
    return response(await findContactMatches(env.DB, user.id, text(b.name, 'contact name', 200, true),
      text(b.mailingAddress, 'mailing address', 1000, true)))
  }
  if (resource === 'research' && parts.length === 1 && method === 'POST') {
    const b = await body(request); keys(b, ['enteredAddress', 'addressToken', 'county'])
    const enteredAddress = text(b.enteredAddress, 'enteredAddress', 1000)
    const location = await addressSelection(env, user, enteredAddress, b.addressToken)
    assert(location.verificationStatus === 'verified', 'Search and select a geocoded address before researching')
    const county = text(b.county, 'county', 30)
    assert(['philadelphia', 'montgomery', 'bucks', 'delaware'].includes(county), 'Choose Philadelphia, Montgomery, Bucks, or Delaware County')
    const [area, assessment] = await Promise.all([propertyArea(location, county, env), researchAssessment(env, location)])
    const parcel = assessment.data?.parcel_number
    const subjectSources = assessment.status === 'ok' && typeof parcel === 'string' && /^[0-9A-Za-z-]{1,30}$/.test(parcel)
      ? await subjectActivity(parcel) : []
    // Ad-hoc research has no property identity: do not enqueue ingestion or write property-linked history.
    return response({ enteredAddress, location, area, assessment, subjectSources })
  }
  if (resource === 'bins' && !sub) {
    if (!id && method === 'GET') return response((await env.DB.prepare('SELECT id,name,color,position FROM bins WHERE owner_id=? ORDER BY position,id').bind(user.id).all<Bin>()).results)
    if (!id && method === 'POST') {
      const b = await body(request); keys(b, ['name', 'color'])
      const bin: Bin = { id: crypto.randomUUID(), name: text(b.name, 'bin name'), color: color(b.color), position: 0 }
      const max = await env.DB.prepare('SELECT COALESCE(MAX(position),-1)+1 AS position FROM bins WHERE owner_id=?').bind(user.id).first<{ position: number }>()
      bin.position = max!.position
      await env.DB.prepare('INSERT INTO bins(id,owner_id,name,color,position) VALUES(?,?,?,?,?)').bind(bin.id, user.id, bin.name, bin.color, bin.position).run()
      return response(bin, 201)
    }
    if (id && method === 'PATCH') {
      const old = await env.DB.prepare('SELECT id,name,color,position FROM bins WHERE id=? AND owner_id=?').bind(id, user.id).first<Bin>()
      assert(old, 'Bin not found', 404)
      const b = await body(request); keys(b, ['name', 'color', 'position'])
      if (b.name !== undefined) old.name = text(b.name, 'bin name')
      if (b.color !== undefined) old.color = color(b.color)
      if (b.position !== undefined) { assert(Number.isInteger(b.position) && Number(b.position) >= 0 && Number(b.position) <= 100000, 'Invalid position'); old.position = b.position as number }
      await env.DB.prepare('UPDATE bins SET name=?,color=?,position=? WHERE id=? AND owner_id=?').bind(old.name, old.color, old.position, id, user.id).run()
      return response(old)
    }
  }
  if (resource === 'properties') {
    if (!id && method === 'GET') {
      const view = canView(user)
      return response((await env.DB.prepare(`SELECT p.id,p.owner_id,p.version,p.data,p.stage FROM properties p WHERE ${view.sql} ORDER BY p.created_at DESC,p.id`).bind(...view.params).all<PropertyRow>()).results.map(propertyModel))
    }
    if (!id && method === 'POST') {
      const b = await body(request); keys(b, ['name', 'enteredAddress', 'binId', 'tags', 'attributes', 'addressToken', 'unlocatedDraft', 'allowDuplicate', 'idempotencyKey', 'contacts'])
      assert(b.unlocatedDraft === undefined || b.unlocatedDraft === true, 'unlocatedDraft must be true when provided')
      assert(b.allowDuplicate === undefined || b.allowDuplicate === true, 'allowDuplicate must be true when provided')
      const key = b.idempotencyKey === undefined ? null : text(b.idempotencyKey, 'idempotencyKey', 100)
      const hash = key ? await requestHash(b) : null
      if (key) {
        const previous = await creationByKey(env, user, key, hash!)
        if (previous) return response(previous)
      }
      const enteredAddress = text(b.enteredAddress, 'enteredAddress', 1000, true)
      const selected = b.addressToken === undefined
        ? b.unlocatedDraft ? await savedAddress(env, enteredAddress) : await geocodeAddress(env, enteredAddress)
        : await addressSelection(env, user, enteredAddress, b.addressToken)
      assert(b.unlocatedDraft === true || selected.verificationStatus === 'verified',
        `${selected.verificationMessage ?? 'A selected Census match is required'}. Select a match or explicitly create an unlocated draft.`, 422)
      if (!b.allowDuplicate && enteredAddress.trim()) {
        const view = canView(user)
        const duplicate = await env.DB.prepare(`SELECT p.id FROM properties p WHERE ${view.sql} AND (UPPER(TRIM(json_extract(p.data,'$.enteredAddress')))=UPPER(TRIM(?)) OR (? IS NOT NULL AND UPPER(TRIM(json_extract(p.data,'$.normalizedAddress')))=UPPER(TRIM(?)))) LIMIT 1`)
          .bind(...view.params, enteredAddress, selected.normalizedAddress, selected.normalizedAddress).first<{ id: string }>()
        if (duplicate && key) {
          const previous = await creationByKey(env, user, key, hash!)
          if (previous) return response(previous)
        }
        assert(!duplicate, `A property at this address is already in your accessible portfolio (${duplicate?.id}). Check it before creating another, or explicitly allow a separate record.`, 409)
      }
      const now = new Date().toISOString()
      const p: Property = { id: crypto.randomUUID(), stage: 'Working', ...(b.name === undefined ? {} : { name: text(b.name, 'legacy name') }), enteredAddress, ...selected, binId: await ownedBin(env, user, b.binId),
        tags: strings(b.tags ?? [], 'tags'), attributes: attributes(b.attributes ?? {}), creatorId: user.id, creatorStamp: user.stamp, creatorName: user.name,
        createdAt: now, updatedBy: user.id, updatedAt: now, version: 1 }
      // New records join the creator's trusted Access workspace; without one they stay private to the creator.
      const inserts = [env.DB.prepare('INSERT INTO properties(id,owner_id,bin_id,creator_id,created_at,updated_by,updated_at,version,data,create_key,create_hash,workspace_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(p.id, user.id, p.binId, user.id, now, user.id, now, 1, JSON.stringify(p), key, hash, workspaceId(user))]
      inserts.push(...await contactInsertStatements(env.DB, user.id, p.id, validateContacts(b.contacts)))
      const job = jobInsert(env, p, user.id, `creation:${p.id}:philadelphia_opa`)
      if (job) inserts.push(job)
      try { await env.DB.batch(inserts) }
      catch (error) {
        if (key && error instanceof Error && /UNIQUE constraint failed: properties.owner_id, properties.create_key/.test(error.message)) {
          const previous = await creationByKey(env, user, key, hash!)
          if (previous) return response(previous)
        }
        throw error
      }
      return response(p, 201)
    }
    if (id) {
      const areaSearch = sub === 'area' && parts.length === 3 && method === 'POST'
      const { property: p, access } = await accessibleProperty(env, user, id, !areaSearch && !['GET', 'HEAD'].includes(method))
      if (sub === 'contracts') {
        assert(access.contracts, 'Only the property owner or its team can access contracts.', 403)
        if (parts.length === 3 && method === 'POST') return response(await uploadContract(request, env, p, user, access.contracts), 201)
        if (parts.length === 3 && method === 'GET') return response(await listContracts(env, p, user, access.contracts))
        if (parts.length === 4 && method === 'GET') return downloadContract(env, p, user, subId, access.contracts)
      }
      if (areaSearch) {
        const area = await propertyArea(p, url.searchParams.get('county'), env)
        await recordArea(env.DB, p, user.id, area)
        return response(area)
      }
      if (sub === 'enrichment' && parts.length === 3 && method === 'POST') {
        const b = await body(request); keys(b, ['idempotencyKey'])
        return response(await enqueueRefresh(env, p, user.id, text(b.idempotencyKey, 'idempotencyKey', 100)), 202)
      }
      if (sub === 'bins' && !subId && method === 'GET') return response((await env.DB.prepare('SELECT id,name,color,position FROM bins WHERE owner_id=? ORDER BY position,id').bind(p.creatorId).all<Bin>()).results)
      if (sub === 'members' && !action) {
        assert(p.creatorId === user.id, 'Only the property owner can manage access', 403)
        if (!subId && method === 'GET') return response((await env.DB.prepare('SELECT m.user_id AS userId,u.name,u.stamp,m.role FROM property_members m JOIN users u ON u.id=m.user_id WHERE m.property_id=? ORDER BY u.name,m.user_id').bind(id).all()).results)
        if (!subId && method === 'POST') {
          const b = await body(request); keys(b, ['userId', 'role'])
          const memberId = text(b.userId, 'userId', 500)
          assert(memberId !== user.id, 'The owner already has full access')
          assert(!memberId.startsWith('system:'), 'System actors cannot receive login grants')
          assert(b.role === 'viewer' || b.role === 'editor', 'Role must be viewer or editor')
          assert(await env.DB.prepare('SELECT id FROM users WHERE id=?').bind(memberId).first(), 'User not found. Ask them to sign in and copy their stable user ID first.', 404)
          await env.DB.prepare('INSERT INTO property_members(property_id,user_id,role) VALUES(?,?,?) ON CONFLICT(property_id,user_id) DO UPDATE SET role=excluded.role').bind(id, memberId, b.role).run()
          return response(await env.DB.prepare('SELECT m.user_id AS userId,u.name,u.stamp,m.role FROM property_members m JOIN users u ON u.id=m.user_id WHERE m.property_id=? AND m.user_id=?').bind(id, memberId).first(), 201)
        }
        if (subId && method === 'DELETE') {
          if (request.body) { const b = await body(request); keys(b, []) }
          const removed = await env.DB.prepare('DELETE FROM property_members WHERE property_id=? AND user_id=? RETURNING user_id').bind(id, subId).first()
          assert(removed, 'Membership not found', 404)
          return response({ removed: true })
        }
      }
      if (!sub && method === 'GET') return response(await detail(env, user, p, access))
      if (!sub && method === 'PATCH') {
        const b = await body(request); keys(b, ['version', 'name', 'enteredAddress', 'binId', 'stage', 'tags', 'attributes', 'addressToken'])
        assert(Object.keys(b).some(key => key !== 'version'), 'Include at least one changed field')
        assert(Number.isSafeInteger(b.version) && Number(b.version) > 0 && Number(b.version) < Number.MAX_SAFE_INTEGER, 'A safe positive version with room to increment is required')
        assert(p.version === b.version, 'Property changed. Reload before saving.', 409)
        const next = { ...p }
        if (b.stage !== undefined) { assert(isPipelineStage(b.stage), 'Choose Working, Contracted, Pending, Closed, or Dead.'); next.stage = b.stage }
        if (b.name !== undefined) next.name = text(b.name, 'name')
        if (b.enteredAddress !== undefined) next.enteredAddress = text(b.enteredAddress, 'enteredAddress', 1000, true)
        if (b.binId !== undefined) next.binId = await ownedBin(env, user, b.binId, p.creatorId)
        if (b.tags !== undefined) next.tags = strings(b.tags, 'tags')
        if (b.attributes !== undefined) next.attributes = attributes(b.attributes)
        if (b.addressToken !== undefined) Object.assign(next, await addressSelection(env, user, next.enteredAddress, b.addressToken))
        else if (next.enteredAddress !== p.enteredAddress || (b.enteredAddress !== undefined && p.verificationStatus !== 'verified')) {
          const location = next.enteredAddress !== p.enteredAddress && p.verificationStatus === 'verified'
            ? await geocodeAddress(env, next.enteredAddress) : await savedAddress(env, next.enteredAddress)
          assert(p.verificationStatus !== 'verified' || location.verificationStatus === 'verified',
            'Select a Census candidate before replacing a geocoded address; the previous location was preserved.', 422)
          Object.assign(next, location)
        }
        if (next.stage === 'Contracted') assert(await verifiedContract(env, next), 'Upload a verified PDF contract containing this property’s current address before moving to Contracted.', 422)
        const contractKey = next.stage === 'Contracted' ? contractAddressKey(next) : ''
        next.version++; next.updatedBy = user.id; next.updatedAt = new Date().toISOString()
        const edit = canEdit(user, 'properties')
        const statement = env.DB.prepare(`UPDATE properties SET bin_id=?,stage=?,updated_by=?,updated_at=?,version=?,data=?
          WHERE id=? AND owner_id=? AND version=? AND ${edit.sql}
          AND (?!='Contracted' OR EXISTS(SELECT 1 FROM property_documents d WHERE d.property_id=properties.id AND d.owner_id=properties.owner_id AND d.storage_scope=? AND d.verified_address=?))
          RETURNING id,owner_id,version,data,stage`)
          .bind(next.binId, next.stage, user.id, next.updatedAt, next.version, JSON.stringify(next), id, p.creatorId, b.version, ...edit.params, next.stage, contractStorageScope(env), contractKey)
        const job = next.normalizedAddress !== p.normalizedAddress ? jobInsert(env, next, user.id, `address:${id}:${next.version}`, { afterUpdate: true }) : null
        const updated = job
          ? (await env.DB.batch([statement, job]))[0].results[0] as PropertyRow | undefined
          : await statement.first<PropertyRow>()
        assert(updated, 'Property changed. Reload before saving.', 409)
        return response(propertyModel(updated))
      }
      if (sub === 'notes' && !subId && method === 'POST') {
        const b = await body(request); keys(b, ['body'])
        const noteId = crypto.randomUUID(), edit = canEdit(user)
        const note = await env.DB.prepare(`INSERT INTO notes(id,property_id,body,actor_id,actor_name,actor_stamp) SELECT ?,p.id,?,?,?,? FROM properties p WHERE p.id=? AND ${edit.sql} RETURNING id,body,actor_id AS actorId,actor_name AS actorName,actor_stamp AS actorStamp,created_at AS createdAt`)
          .bind(noteId, text(b.body, 'note body', 10000), user.id, user.name, user.stamp, id, ...edit.params).first()
        assert(note, 'Property access changed; reload', 403)
        return response(note, 201)
      }
      if (sub === 'reminders' && !action) {
        if (!subId && method === 'POST') {
          const b = await body(request); keys(b, ['title', 'dueAt', 'timeZone', 'taskType', 'notes'])
          const type = b.taskType ?? 'Follow Up'
          assert(isTaskType(type), 'Choose a supported follow-up task type.')
          const instant = dueAt(b.dueAt)
          if (b.taskType !== undefined) assert(Date.parse(instant) > Date.now(), 'Schedule the follow-up for a future date and time.')
          const reminderId = crypto.randomUUID(), edit = canEdit(user)
          const reminder = await env.DB.prepare(`INSERT INTO reminders(id,property_id,owner_id,title,due_at,time_zone,created_by,updated_by,task_type,task_notes) SELECT ?,p.id,?,?,?,?,?,?,?,? FROM properties p WHERE p.id=? AND ${edit.sql} RETURNING *`)
            .bind(reminderId, user.id, text(b.title ?? type, 'reminder title', 500), instant, timeZone(b.timeZone), user.id, user.id, type, text(b.notes ?? '', 'task notes', 2000, true), id, ...edit.params).first<ReminderRow>()
          assert(reminder, 'Property access changed; reload', 403)
          return response(reminderModel(reminder), 201)
        }
        if (subId && method === 'PATCH') {
          const old = await env.DB.prepare('SELECT * FROM reminders WHERE id=? AND property_id=?').bind(subId, id).first<ReminderRow>()
          assert(old, 'Reminder not found', 404)
          const b = await body(request); keys(b, ['title', 'dueAt', 'timeZone', 'state', 'taskType', 'notes'])
          assert(Object.keys(b).length > 0, 'Include at least one reminder field')
          const assignments: string[] = []
          const values: unknown[] = []
          if (b.taskType !== undefined) { assert(isTaskType(b.taskType), 'Choose a supported follow-up task type.'); assignments.push('task_type=?'); values.push(b.taskType) }
          if (b.notes !== undefined) { assignments.push('task_notes=?'); values.push(text(b.notes, 'task notes', 2000, true)) }
          if (b.title !== undefined) { assignments.push('title=?'); values.push(text(b.title, 'reminder title', 500)) }
          if (b.dueAt !== undefined) { assignments.push('due_at=?'); values.push(dueAt(b.dueAt)) }
          if (b.timeZone !== undefined) { assignments.push('time_zone=?'); values.push(timeZone(b.timeZone)) }
          if (b.state !== undefined) {
            assert(['completed', 'cancelled', 'scheduled'].includes(b.state as string), 'Only scheduled, completed, or cancelled can be selected; delivery is server-controlled')
            assert(!(old.state === 'delivered' && b.state === 'scheduled'), 'Create a new reminder to schedule another delivery', 409)
            const delivered = await env.DB.prepare('SELECT id FROM notifications WHERE reminder_id=?').bind(subId).first()
            assert(!(delivered && b.state === 'scheduled'), 'Create a new reminder to schedule another delivery', 409)
            assignments.push('state=?', 'error=NULL')
            values.push(b.state)
          }
          assignments.push('updated_by=?')
          const edit = canEdit(user)
          values.push(user.id, subId, id, ...edit.params)
          const stateGuard = b.state === undefined ? '' : ' AND state=?'
          const deliveryGuard = b.state === 'scheduled' ? " AND state!='delivered' AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.reminder_id=reminders.id)" : ''
          if (b.state !== undefined) values.push(old.state)
          const updated = await env.DB.prepare(`UPDATE reminders SET ${assignments.join(',')} WHERE id=? AND property_id=? AND EXISTS(SELECT 1 FROM properties p WHERE p.id=reminders.property_id AND ${edit.sql})${stateGuard}${deliveryGuard} RETURNING *`)
            .bind(...values).first<ReminderRow>()
          assert(updated, b.state === undefined ? 'Property access changed; reload' : 'Reminder state changed. Reload before saving.', b.state === undefined ? 403 : 409)
          return response(reminderModel(updated))
        }
      }
      if (sub === 'ai-rule' && !subId && method === 'PUT') {
        const r = rule(await body(request)), edit = canEdit(user)
        const saved = await env.DB.prepare(`INSERT INTO ai_rules(property_id,owner_id,rule_json,updated_by) SELECT p.id,p.owner_id,?,? FROM properties p WHERE p.id=? AND ${edit.sql} ON CONFLICT(property_id) DO UPDATE SET rule_json=excluded.rule_json,updated_by=excluded.updated_by RETURNING property_id`)
          .bind(JSON.stringify(r), user.id, id, ...edit.params).first()
        assert(saved, 'Property access changed; reload', 403)
        return response(r)
      }
      if (sub === 'ai' && !subId && method === 'POST') {
        const b = await body(request); keys(b, ['fields', 'idempotencyKey'])
        const job = await enqueueManual(env, user.id, p, aiFields(b.fields), text(b.idempotencyKey, 'idempotencyKey', 100), workspaceId(user))
        ctx.waitUntil(processJobs(env))
        return response(job, 202)
      }
      if (sub === 'ai' && subId && action === 'retry' && parts.length === 5 && method === 'POST') {
        const b = await body(request); keys(b, [])
        requireAI(env)
        const old = await env.DB.prepare('SELECT * FROM ai_jobs WHERE id=? AND property_id=?').bind(subId, id).first<JobRow>()
        assert(old, 'AI job not found', 404)
        assert(old.state === 'failed' && old.attempts < 3, 'Only failed jobs with remaining attempts can be retried', 409)
        const edit = canEdit(user)
        const updated = await env.DB.prepare(`UPDATE ai_jobs SET state='pending',error=NULL,next_attempt_at=NULL,updated_by=? WHERE id=? AND property_id=? AND state='failed' AND attempts<3 AND EXISTS(SELECT 1 FROM properties p WHERE p.id=ai_jobs.property_id AND ${edit.sql}) RETURNING *`).bind(user.id, subId, id, ...edit.params).first<JobRow>()
        assert(updated, 'Job changed; reload', 409)
        ctx.waitUntil(processJobs(env))
        return response(jobModel(updated), 202)
      }
    }
  }
  if (resource === 'addresses' && id === 'search' && parts.length === 2 && method === 'POST') {
    const b = await body(request); keys(b, ['query'])
    return response(await searchAddress(env, user, text(b.query, 'address query', 1000)))
  }
  if (resource === 'view' && parts.length === 1) {
    if (method === 'GET') {
      const row = await env.DB.prepare('SELECT view_json FROM preferences WHERE owner_id=?').bind(user.id).first<{ view_json: string | null }>()
      if (!row?.view_json) return response(DEFAULT_VIEW)
      try { return response(savedView(JSON.parse(row.view_json))) }
      catch { throw new HttpError(409, 'Saved view is invalid or from an older version. The default view is shown; save it to replace the old preference.') }
    }
    if (method === 'PUT') {
      const v = savedView(await body(request)), available = await listLayers(env, user)
      assert(v.layers.every(id => available.some(l => l.id === id)), 'Unknown view layer')
      if (v.filters.binId) {
        const view = canView(user)
        const visible = await env.DB.prepare(`SELECT b.id FROM bins b WHERE b.id=? AND (b.owner_id=? OR EXISTS(SELECT 1 FROM properties p WHERE p.owner_id=b.owner_id AND ${view.sql}))`)
          .bind(v.filters.binId, user.id, ...view.params).first()
        assert(visible, 'Bin not found', 404)
      }
      await env.DB.prepare('INSERT INTO preferences(owner_id,view_json) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET view_json=excluded.view_json').bind(user.id, JSON.stringify(v)).run()
      return response(v)
    }
  }
  if (resource === 'ai-default-rule' && parts.length === 1) {
    if (method === 'GET') {
      const row = await env.DB.prepare('SELECT default_ai_rule FROM preferences WHERE owner_id=?').bind(user.id).first<{ default_ai_rule: string | null }>()
      return response(row?.default_ai_rule ? JSON.parse(row.default_ai_rule) : { enabled: false, triggers: ['creation'], watchedFields: [], fields: ['enteredAddress'] } satisfies AIRule)
    }
    if (method === 'PUT') {
      const r = rule(await body(request))
      await env.DB.prepare('INSERT INTO preferences(owner_id,default_ai_rule) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET default_ai_rule=excluded.default_ai_rule').bind(user.id, JSON.stringify(r)).run()
      return response(r)
    }
  }
  if (resource === 'layers') {
    if (!id && method === 'GET') return response(await listLayers(env, user))
    if (!id && method === 'POST') {
      const b = await body(request); keys(b, ['name', 'color', 'source', 'latitudeField', 'longitudeField', 'labelField', 'filterableAttributes', 'features'])
      assert(b.source === 'layer_points' && b.latitudeField === 'latitude' && b.longitudeField === 'longitude' && b.labelField === 'label', 'Only the owner-scoped layer_points source and whitelisted latitude/longitude/label columns are supported')
      const filterable = strings(b.filterableAttributes ?? ['category', 'status'], 'filterable attributes', 2)
      assert(filterable.every(f => ['category', 'status'].includes(f)), 'Unsupported layer attribute')
      const layer: Layer = { id: crypto.randomUUID(), name: text(b.name, 'layer name'), color: color(b.color), source: 'layer_points', latitudeField: 'latitude', longitudeField: 'longitude', labelField: 'label', filterableAttributes: filterable }
      assert(b.features === undefined || (Array.isArray(b.features) && b.features.length <= 200), 'At most 200 layer features')
      const inserts = [env.DB.prepare('INSERT INTO layers(id,owner_id,name,color,source,latitude_field,longitude_field,label_field,filterable_attributes) VALUES(?,?,?,?,?,?,?,?,?)').bind(layer.id, user.id, layer.name, layer.color, layer.source, layer.latitudeField, layer.longitudeField, layer.labelField, JSON.stringify(filterable))]
      for (const feature of (b.features ?? []) as unknown[]) {
        const f = object(feature); keys(f, ['label', 'latitude', 'longitude', 'attributes'])
        assert(typeof f.latitude === 'number' && Number.isFinite(f.latitude) && Math.abs(f.latitude) <= 90 && typeof f.longitude === 'number' && Number.isFinite(f.longitude) && Math.abs(f.longitude) <= 180, 'Invalid feature coordinates')
        const a = object(f.attributes ?? {}); keys(a, ['category', 'status'])
        const category = a.category === undefined || a.category === null ? null : text(a.category, 'category', 200)
        const status = a.status === undefined || a.status === null ? null : text(a.status, 'status', 200)
        inserts.push(env.DB.prepare('INSERT INTO layer_points(id,layer_id,owner_id,latitude,longitude,label,category,status) VALUES(?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(), layer.id, user.id, f.latitude, f.longitude, text(f.label, 'feature label'), category, status))
      }
      await env.DB.batch(inserts)
      return response(layer, 201)
    }
    if (id && sub === 'features' && parts.length === 3 && method === 'GET') {
      if (id === 'properties') {
        const view = canView(user)
        const props = (await env.DB.prepare(`SELECT p.id,p.owner_id,p.version,p.data,p.stage FROM properties p WHERE ${view.sql}`).bind(...view.params).all<PropertyRow>()).results.map(propertyModel)
        return response(props.filter(p => p.verificationStatus === 'verified' && p.latitude !== null && p.longitude !== null &&
          Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180).map(p => ({
          id: p.id, propertyId: p.id, label: propertyLabel(p), latitude: p.latitude!, longitude: p.longitude!,
          attributes: { ...p.attributes, stage: p.stage, binId: p.binId, tags: p.tags.join(', '), verificationStatus: p.verificationStatus },
        } satisfies LayerFeature)))
      }
      const layer = await env.DB.prepare('SELECT id FROM layers WHERE id=? AND owner_id=?').bind(id, user.id).first()
      assert(layer, 'Layer not found', 404)
      const features = await env.DB.prepare('SELECT id,label,latitude,longitude,category,status FROM layer_points WHERE layer_id=? AND owner_id=? ORDER BY id').bind(id, user.id).all<{ id: string; label: string; latitude: number; longitude: number; category: string | null; status: string | null }>()
      return response(features.results.map(({ category, status, ...f }) => ({ ...f, attributes: { category, status } })))
    }
  }
  if (resource === 'notifications' && !sub) {
    // Delivery and read state stay personal; the property check now also admits the recipient's workspace.
    const view = canView(user)
    if (!id && method === 'GET') return response((await env.DB.prepare(`SELECT n.id,n.property_id AS propertyId,n.title,n.created_at AS createdAt,n.read_at AS readAt FROM notifications n WHERE n.owner_id=? AND EXISTS(SELECT 1 FROM properties p WHERE p.id=n.property_id AND ${view.sql}) ORDER BY n.created_at DESC,n.id`).bind(user.id, ...view.params).all()).results)
    if (id && method === 'PATCH') {
      const b = await body(request); keys(b, ['read']); assert(b.read === true, 'read must be true')
      const notification = await env.DB.prepare(`UPDATE notifications SET read_at=COALESCE(read_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE id=? AND owner_id=? AND EXISTS(SELECT 1 FROM properties p WHERE p.id=notifications.property_id AND ${view.sql}) RETURNING id,property_id AS propertyId,title,created_at AS createdAt,read_at AS readAt`).bind(id, user.id, ...view.params).first()
      assert(notification, 'Notification not found', 404)
      return response(notification)
    }
  }
  throw new HttpError(404, 'API route not found')
}
function secureHeaders(res: Response, env: Env): Response {
  const result = new Response(res.body, res)
  result.headers.set('X-Content-Type-Options', 'nosniff')
  result.headers.set('Referrer-Policy', env.MAPTILER_BROWSER_KEY || env.GOOGLE_MAPS_EMBED_KEY ? 'strict-origin-when-cross-origin' : 'same-origin')
  result.headers.set('X-Frame-Options', 'DENY')
  result.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  result.headers.set('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:${env.MAPTILER_BROWSER_KEY ? ' https://api.maptiler.com' : ''}; connect-src 'self'; font-src 'self'; frame-src ${env.GOOGLE_MAPS_EMBED_KEY ? 'https://www.google.com' : "'none'"}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`)
  result.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  result.headers.set('Cache-Control', 'no-store')
  return result
}
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try { return secureHeaders(await route(request, env, ctx), env) } catch (error) {
      if (error instanceof HttpError) return secureHeaders(response({ error: error.message }, error.status), env)
      if (error instanceof URIError) return secureHeaders(response({ error: 'Malformed path' }, 400), env)
      if (error instanceof Error && /UNIQUE constraint failed: bins/.test(error.message)) return secureHeaders(response({ error: 'A bin with this name already exists' }, 409), env)
      // Never include database/provider errors or credentials in responses or logs.
      return secureHeaders(response({ error: 'Internal service error' }, 500), env)
    }
  },
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async () => {
      const results = await Promise.allSettled([
        scheduledWork(env),
        backfillAddresses(env),
        (async () => { await scheduleEnrichment(env); await processEnrichmentJobs(env) })(),
      ])
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length > 1) throw new AggregateError(failures.map(result => result.reason), 'Multiple scheduled tasks failed')
      if (failures.length) throw failures[0].reason
    })())
  },
}
