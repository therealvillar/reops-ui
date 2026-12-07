import type { ContractDocument, Property, User } from '../shared/types'
import type { Env } from './index'
import { workspaceId } from './access'
import { contractAddressKey, MAX_CONTRACT_BYTES, verifyContractPdf } from './contract-pdf'
import { assert, HttpError } from './validation'

const columns = 'id,property_id AS propertyId,filename,size,sha256,verified_address AS verifiedAddress,created_at AS createdAt,verified_at AS verifiedAt'

/**
 * The R2 bucket a document's object lives in. Branch Previews share the production D1 database but write to the preview
 * bucket, so a document row only counts, lists or downloads from the deployment whose bucket holds its object.
 */
export function contractStorageScope(env: Pick<Env, 'APP_ORIGIN' | 'PREVIEW_WORKER_HOSTNAME'>): string {
  if (env.PREVIEW_WORKER_HOSTNAME) return `preview:${env.PREVIEW_WORKER_HOSTNAME}`
  return env.APP_ORIGIN ? `origin:${env.APP_ORIGIN}` : 'local'
}

export async function verifiedContract(env: Env, property: Property): Promise<boolean> {
  let address: string
  try { address = contractAddressKey(property) }
  catch (error) {
    if (error instanceof HttpError) return false
    throw error
  }
  return Boolean(await env.DB.prepare('SELECT id FROM property_documents WHERE property_id=? AND owner_id=? AND storage_scope=? AND verified_address=? LIMIT 1')
    .bind(property.id, property.creatorId, contractStorageScope(env), address).first())
}

export async function listContracts(env: Env, property: Property, user: User, allowed = property.creatorId === user.id): Promise<ContractDocument[]> {
  if (!allowed) return []
  return (await env.DB.prepare(`SELECT ${columns} FROM property_documents WHERE property_id=? AND owner_id=? AND storage_scope=? ORDER BY created_at DESC,id`)
    .bind(property.id, property.creatorId, contractStorageScope(env)).all<ContractDocument>()).results
}

async function pdfBody(request: Request): Promise<Uint8Array> {
  assert(Number(request.headers.get('Content-Length') ?? 0) <= MAX_CONTRACT_BYTES, 'Contract PDF must be 5 MB or smaller.', 413)
  const reader = request.body?.getReader()
  assert(reader, 'Choose a PDF contract to upload.')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > MAX_CONTRACT_BYTES) { await reader.cancel(); throw new HttpError(413, 'Contract PDF must be 5 MB or smaller.') }
      chunks.push(chunk.value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return bytes
}

/** `allowed` is the route's owner-or-workspace decision; the insert re-checks it against the current property row. */
export async function uploadContract(request: Request, env: Env, property: Property, user: User, allowed = property.creatorId === user.id): Promise<ContractDocument> {
  assert(allowed, 'Only the property owner or its team can upload contracts.', 403)
  assert(env.CONTRACTS, 'Private contract storage is not configured. Contact the administrator.', 503)
  let filename: string
  try { filename = decodeURIComponent(request.headers.get('X-File-Name') ?? '') }
  catch (error) {
    if (error instanceof URIError) throw new HttpError(400, 'The contract filename is malformed. Choose the file again.')
    throw error
  }
  assert(filename.length > 0 && filename.length <= 200 && !/[\\/\u0000-\u001f\u007f]/.test(filename), 'Use a PDF filename of at most 200 characters without paths or control characters.')
  assert(/\.pdf$/i.test(filename), 'Choose a .pdf file; the server also verifies its contents.', 415)
  const bytes = await pdfBody(request)
  const verification = await verifyContractPdf(bytes.slice(), property)
  const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('')
  const id = crypto.randomUUID(), key = `${property.id}/${id}.pdf`, now = new Date().toISOString()
  await env.CONTRACTS.put(key, bytes, { httpMetadata: { contentType: 'application/pdf' }, customMetadata: { sha256 } })
  try {
    const stored = await env.DB.prepare(`INSERT INTO property_documents(id,property_id,owner_id,uploaded_by,storage_scope,r2_key,filename,size,sha256,verified_address,created_at,verified_at)
      SELECT ?,p.id,p.owner_id,?,?,?,?,?,?,?,?,? FROM properties p WHERE p.id=? AND p.version=?
        AND (p.owner_id=? OR (p.workspace_id IS NOT NULL AND p.workspace_id=?))
      RETURNING ${columns}`)
      .bind(id, user.id, contractStorageScope(env), key, filename, bytes.byteLength, sha256, verification.addressKey, now, now, property.id, property.version, user.id, workspaceId(user)).first<ContractDocument>()
    assert(stored, 'The property changed during verification. Reload it and upload the contract again.', 409)
    return stored
  } catch (error) {
    try { await env.CONTRACTS.delete(key) }
    catch { console.error('Failed to remove an unreferenced contract object after its metadata could not be saved.', { documentId: id }) }
    throw error
  }
}

export async function downloadContract(env: Env, property: Property, user: User, id: string, allowed = property.creatorId === user.id): Promise<Response> {
  assert(allowed, 'Only the property owner or its team can download contracts.', 403)
  assert(env.CONTRACTS, 'Private contract storage is not configured. Contact the administrator.', 503)
  const document = await env.DB.prepare('SELECT r2_key,filename FROM property_documents WHERE id=? AND property_id=? AND owner_id=? AND storage_scope=?')
    .bind(id, property.id, property.creatorId, contractStorageScope(env)).first<{ r2_key: string; filename: string }>()
  assert(document, 'Contract not found.', 404)
  const object = await env.CONTRACTS.get(document.r2_key)
  assert(object, 'The contract file is unavailable. Contact the administrator; its verification record has been preserved.', 503)
  return new Response(object.body, { headers: {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="contract.pdf"; filename*=UTF-8''${encodeURIComponent(document.filename).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`,
  } })
}
