import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { contactMatchKey, contactsMatch, normalizeContactText } from '../shared/contacts'
import { contactInsertStatements, findContactMatches, propertyContacts, validateContacts } from '../worker/contacts'
import { HttpError } from '../worker/validation'

test('contact matching folds Unicode, whitespace, casing, and common punctuation', () => {
  const name = '  Ｅxample \u00a0 O’Fixture  '
  const mailingAddress = '  100  Synthetic St.,\nUnit Ｂ–２, Exampleville  '
  assert.deepEqual(contactMatchKey(name, mailingAddress), { name: "example o'fixture", mailingAddress: '100 synthetic st unit b-2 exampleville' })
  assert.ok(contactsMatch({ name, mailingAddress }, { name: "example o'fixture", mailingAddress: '100 SYNTHETIC ST UNIT B-2 EXAMPLEVILLE' }))
  assert.equal(normalizeContactText('Cafe\u0301'), normalizeContactText('Café'))
  assert.notEqual(normalizeContactText('Café'), normalizeContactText('Cafe'))
})

test('matching requires both identity fields and preserves meaningful punctuation and unit identifiers', () => {
  for (const name of ['', ' \t\n ', ', . ']) {
    assert.equal(contactMatchKey(name, '100 Synthetic St'), null)
    assert.equal(contactsMatch({ name, mailingAddress: '100 Synthetic St' }, { name, mailingAddress: '100 Synthetic St' }), false)
  }
  for (const mailingAddress of ['', ' \t\n ', ', . ']) assert.equal(contactMatchKey('Example Entity', mailingAddress), null)
  for (const [a, b] of [['Unit 2', 'Unit 3'], ['Unit 2-A', 'Unit 2A'], ['#2', '2'], ['Unit 1.2', 'Unit 12'], ['10 1/2', '10 12']]) {
    assert.equal(contactsMatch({ name: 'Example Entity', mailingAddress: `100 Synthetic St ${a}` },
      { name: 'Example Entity', mailingAddress: `100 Synthetic St ${b}` }), false)
  }
  for (const [a, b] of [["O'Fixture", 'OFixture'], ['Example-Entity', 'Example Entity'], ['A/B', 'AB']]) {
    assert.equal(contactsMatch({ name: a, mailingAddress: '100 Synthetic St' }, { name: b, mailingAddress: '100 Synthetic St' }), false)
  }
})

test('validation accepts partial manual contacts and explicit reuse without modifying caller input', () => {
  const raw = [{ name: ' Example Entity ', mailingAddress: ' 100 Synthetic St\nUnit 2 ', phones: [' +1 (202) 555-0100 ext. 2 '],
    emails: [' Fixture+tag@example.test '], relationship: 'seller', notes: ' Call later\nManual entry ' }]
  const before = structuredClone(raw)
  assert.deepEqual(validateContacts(raw), [{ name: 'Example Entity', mailingAddress: '100 Synthetic St\nUnit 2', phones: ['+1 (202) 555-0100 ext. 2'],
    emails: ['Fixture+tag@example.test'], relationship: 'seller', notes: 'Call later\nManual entry' }])
  assert.deepEqual(raw, before)
  assert.deepEqual(validateContacts(undefined), [])
  assert.deepEqual(validateContacts([]), [])
  assert.deepEqual(validateContacts([{ existingId: ' fixture-id ', relationship: 'heir' }]), [{ existingId: 'fixture-id', relationship: 'heir', notes: '' }])
  for (const partial of [{ name: 'Entity' }, { mailingAddress: '100 Synthetic St' }, { phones: ['202-555-0100'] }, { emails: ['fixture@example.test'] }]) {
    assert.equal(validateContacts([partial]).length, 1)
  }
  assert.equal(validateContacts(Array.from({ length: 20 }, () => ({ name: 'Separate Entity', phones: Array(10).fill('202-555-0100'), emails: Array(10).fill('fixture@example.test') }))).length, 20)
})

test('validation rejects unknown fields, malformed values, ambiguous reuse, and oversized inputs with HttpError', () => {
  const invalid: unknown[] = [
    null, {}, 'contacts', [null], [[]], [{}], [{ notes: 'No identifying information' }], new Array(1),
    [{ ownerId: 'other', name: 'Entity' }], [{ id: 'forged', name: 'Entity' }], [{ createdAt: 'forged', name: 'Entity' }],
    [{ existingId: null }], [{ existingId: '' }], [{ existingId: undefined }], [{ existingId: 12 }],
    [{ existingId: 'a', name: '' }], [{ existingId: 'a', phones: [] }], [{ existingId: 'a', mailingAddress: '' }], [{ existingId: 'a', emails: [] }],
    [{ existingId: 'a' }, { existingId: ' a ' }], [{ existingId: 'x'.repeat(101) }],
    [{ name: 1 }], [{ name: null }], [{ name: 'Entity', mailingAddress: null }], [{ name: 'Entity', mailingAddress: {} }],
    [{ name: 'Entity', relationship: 'friend' }], [{ name: 'Entity', relationship: null }], [{ name: 'Entity', notes: [] }],
    [{ name: 'Entity', phones: null }], [{ name: 'Entity', phones: '202-555-0100' }], [{ name: 'Entity', phones: [42] }],
    [{ name: 'Entity', phones: [''] }], [{ name: 'Entity', phones: ['not a number'] }], [{ name: 'Entity', phones: ['202\n555-0100'] }],
    [{ name: 'Entity', emails: {} }], [{ name: 'Entity', emails: [null] }],
    ...['not-an-email', 'a@@example.test', 'a b@example.test', 'a@example..test', 'a@-example.test', 'a@example', '.a@example.test', 'a..b@example.test']
      .map(email => [{ name: 'Entity', emails: [email] }]),
    [{ name: 'Entity\u0000' }], [{ name: 'Entity', notes: 'a\u0000b' }],
    [{ name: 'x'.repeat(201) }], [{ mailingAddress: 'x'.repeat(1001) }], [{ name: 'Entity', notes: 'x'.repeat(5001) }],
    [{ phones: ['1'.repeat(81)] }], [{ emails: [`${'a'.repeat(250)}@example.test`] }],
    [{ name: 'Entity', phones: Array(11).fill('202-555-0100') }], [{ name: 'Entity', emails: Array(11).fill('fixture@example.test') }],
    Array.from({ length: 21 }, () => ({ name: 'Entity' })),
  ]
  for (const value of invalid) {
    assert.throws(() => validateContacts(value), error => error instanceof HttpError && error.status === 400, JSON.stringify(value))
  }
})

let mf: Miniflare, db: D1Database
const runtimeDirectory = join(process.cwd(), 'tests', `.contacts-test-runtime-${crypto.randomUUID()}`)
before(async () => {
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response("contacts test") } }',
    compatibilityDate: '2026-11-02', d1Databases: ['DB'], d1Persist: false,
  }), resourceTmpPath: runtimeDirectory })
  db = await mf.getD1Database('DB') as unknown as D1Database
  // Isolated, nonpersistent test schema only; no Wrangler/local/remote database is migrated.
  const directory = new URL('../migrations/', import.meta.url)
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    const schema = await readFile(new URL(name, directory), 'utf8')
    for (const sql of schema.match(/CREATE TRIGGER[\s\S]*?END;|(?:PRAGMA|CREATE TABLE|CREATE INDEX|DROP TRIGGER|DROP INDEX|ALTER TABLE|INSERT|UPDATE)[\s\S]*?;/g)!) await db.prepare(sql).run()
  }
  for (const owner of ['fixture-owner-a', 'fixture-owner-b', 'fixture-viewer']) {
    await db.prepare('INSERT INTO users(id,name,stamp) VALUES(?,?,?)').bind(owner, owner, owner).run()
    await db.prepare('INSERT INTO bins(id,owner_id,name,color) VALUES(?,?,?,?)').bind(`bin:${owner}`, owner, 'Inbox', '#123456').run()
  }
})
after(async () => {
  try { await mf?.dispose() } finally { await rm(runtimeDirectory, { recursive: true, force: true }) }
})

function propertyInsert(id: string, owner = 'fixture-owner-a') {
  const now = new Date().toISOString()
  return db.prepare('INSERT INTO properties(id,owner_id,bin_id,creator_id,created_at,updated_by,updated_at,data) VALUES(?,?,?,?,?,?,?,?)')
    .bind(id, owner, `bin:${owner}`, owner, now, owner, now, JSON.stringify({ id, enteredAddress: '100 Synthetic St' }))
}
async function save(id: string, input: unknown, owner = 'fixture-owner-a') {
  const statements = await contactInsertStatements(db, owner, id, validateContacts(input))
  await db.batch([propertyInsert(id, owner), ...statements])
  return propertyContacts(db, owner, id)
}

test('D1 saves contacts only in the property batch; matching is private and never silently deduplicates', async () => {
  const draft = { name: 'Private Example Entity', mailingAddress: '100 Synthetic St., Unit 2', phones: ['202-555-0100'], emails: ['private@example.test'],
    relationship: 'owner', notes: 'Private manual note' }
  const statements = await contactInsertStatements(db, 'fixture-owner-a', 'property-atomic', validateContacts([draft, draft]))
  assert.equal((await findContactMatches(db, 'fixture-owner-a', draft.name, draft.mailingAddress)).length, 0)
  assert.equal(await db.prepare('SELECT id FROM properties WHERE id=?').bind('property-atomic').first(), null)
  await db.batch([propertyInsert('property-atomic'), ...statements])
  const contacts = await propertyContacts(db, 'fixture-owner-a', 'property-atomic')
  assert.equal(contacts.length, 2)
  assert.notEqual(contacts[0].id, contacts[1].id)
  assert.equal(contacts[0].notes, 'Private manual note')
  assert.deepEqual(contacts[0].phones, ['202-555-0100'])
  assert.deepEqual(contacts[0].emails, ['private@example.test'])
  const matches = await findContactMatches(db, 'fixture-owner-a', 'PRIVATE EXAMPLE ENTITY', '100 synthetic st unit 2')
  assert.deepEqual(matches.map(contact => contact.id).sort(), contacts.map(contact => contact.id).sort())
  assert.ok(matches.every(contact => !('notes' in contact) && !('propertyId' in contact)))
  assert.deepEqual(await findContactMatches(db, 'fixture-owner-b', draft.name, draft.mailingAddress), [])
  const [separateBook] = await save('property-other-book', [draft], 'fixture-owner-b')
  assert.deepEqual((await findContactMatches(db, 'fixture-owner-b', draft.name, draft.mailingAddress)).map(contact => contact.id), [separateBook.id])
  assert.deepEqual(await findContactMatches(db, 'fixture-owner-a', draft.name, '100 Synthetic St Unit 3'), [])
  await save('property-partial', [{ name: 'Partial Entity' }, { mailingAddress: '200 Synthetic St' }])
  assert.deepEqual(await findContactMatches(db, 'fixture-owner-a', 'Partial Entity', ''), [])
  assert.deepEqual(await findContactMatches(db, 'fixture-owner-a', '', '200 Synthetic St'), [])
  const history = await db.prepare('SELECT after_data FROM property_history WHERE property_id=?').bind('property-atomic').all()
  assert.doesNotMatch(JSON.stringify(history.results), /Private Example Entity|private@example.test|202-555-0100|Private manual note/)
})

test('D1 explicit reuse preserves the private contact and keeps relationship and notes on each link', async () => {
  const [original] = await save('property-original', [{ name: "Reusable O'Fixture", mailingAddress: '300 Synthetic St', phones: ['202-555-0101'],
    relationship: 'seller', notes: 'First property note' }])
  const before = await db.prepare('SELECT * FROM contacts WHERE id=?').bind(original.id).first()
  const [reused] = await save('property-reused', [{ existingId: original.id, relationship: 'contractor', notes: 'Second property note' }])
  assert.equal(reused.id, original.id)
  assert.equal(reused.relationship, 'contractor')
  assert.equal(reused.notes, 'Second property note')
  assert.deepEqual(await db.prepare('SELECT * FROM contacts WHERE id=?').bind(original.id).first(), before)
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-a', 'property-original'), [original])
  for (const existingId of [original.id, 'missing-contact']) {
    await assert.rejects(contactInsertStatements(db, 'fixture-owner-b', 'property-invalid', validateContacts([
      { name: 'Must not be written' }, { existingId },
    ])), error => error instanceof HttpError && error.status === 404)
  }
  assert.equal(await db.prepare('SELECT id FROM contacts WHERE name=?').bind('Must not be written').first(), null)
  await assert.rejects(contactInsertStatements(db, 'fixture-owner-a', 'property-invalid', [{ existingId: original.id, phones: ['202-555-0102'] }] as never),
    error => error instanceof HttpError && error.status === 400)
})

test('D1 collaborators see only their own contacts, and revocation also hides their property links', async () => {
  const [ownerContact] = await save('property-shared', [{ name: 'Owner Private Entity', emails: ['owner-private@example.test'], notes: 'Owner private note' }])
  await db.batch([
    db.prepare("INSERT INTO property_members(property_id,user_id,role) VALUES(?,?,'editor')").bind('property-shared', 'fixture-owner-b'),
    db.prepare("INSERT INTO property_members(property_id,user_id,role) VALUES(?,?,'viewer')").bind('property-shared', 'fixture-viewer'),
  ])
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-b', 'property-shared'), [])
  assert.deepEqual(await propertyContacts(db, 'fixture-viewer', 'property-shared'), [])
  await assert.rejects(contactInsertStatements(db, 'fixture-owner-b', 'property-shared', validateContacts([{ existingId: ownerContact.id }])),
    error => error instanceof HttpError && error.status === 404)
  await db.batch(await contactInsertStatements(db, 'fixture-owner-b', 'property-shared', validateContacts([
    { name: 'Editor Private Entity', emails: ['editor-private@example.test'], notes: 'Editor private note' },
  ])))
  const editorContacts = await propertyContacts(db, 'fixture-owner-b', 'property-shared')
  assert.deepEqual(editorContacts.map(contact => contact.name), ['Editor Private Entity'])
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-a', 'property-shared'), [ownerContact])
  const viewerStatements = await contactInsertStatements(db, 'fixture-viewer', 'property-shared', validateContacts([{ name: 'Blocked Viewer Entity' }]))
  await assert.rejects(db.batch(viewerStatements), /property contact access denied/)
  assert.equal(await db.prepare('SELECT id FROM contacts WHERE name=?').bind('Blocked Viewer Entity').first(), null)
  await db.prepare('DELETE FROM property_members WHERE property_id=? AND user_id=?').bind('property-shared', 'fixture-owner-b').run()
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-b', 'property-shared'), [])
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-b', 'missing-property'), [])
})

test('D1 batch failure rolls back the property, history, contacts, and links', async () => {
  const statements = await contactInsertStatements(db, 'fixture-owner-a', 'property-rollback', validateContacts([
    { name: 'Rollback Entity', mailingAddress: '400 Synthetic St' },
  ]))
  await assert.rejects(db.batch([propertyInsert('property-rollback'), ...statements, propertyInsert('property-rollback')]), /UNIQUE constraint failed/)
  for (const table of ['properties', 'property_history', 'property_contacts']) {
    const column = table === 'properties' ? 'id' : 'property_id'
    assert.equal(await db.prepare(`SELECT ${column} FROM ${table} WHERE ${column}=?`).bind('property-rollback').first(), null)
  }
  assert.deepEqual(await findContactMatches(db, 'fixture-owner-a', 'Rollback Entity', '400 Synthetic St'), [])
  const [existing] = await save('property-race-source', [{ name: 'Deleted Before Batch', mailingAddress: '500 Synthetic St' }])
  const reuse = await contactInsertStatements(db, 'fixture-owner-a', 'property-race-target', validateContacts([
    { name: 'Also Rollback Entity', mailingAddress: '600 Synthetic St' }, { existingId: existing.id },
  ]))
  await db.batch([
    db.prepare('DELETE FROM property_contacts WHERE contact_id=?').bind(existing.id),
    db.prepare('DELETE FROM contacts WHERE id=?').bind(existing.id),
  ])
  await assert.rejects(db.batch([propertyInsert('property-race-target'), ...reuse]), /FOREIGN KEY constraint failed/)
  assert.equal(await db.prepare('SELECT id FROM properties WHERE id=?').bind('property-race-target').first(), null)
  assert.deepEqual(await findContactMatches(db, 'fixture-owner-a', 'Also Rollback Entity', '600 Synthetic St'), [])
})

test('D1 enforces contact ownership in links even if application prevalidation is bypassed', async () => {
  const [contact] = await save('property-fk-source', [{ name: 'Foreign Key Fixture', mailingAddress: '700 Synthetic St' }])
  await assert.rejects(db.batch([
    propertyInsert('property-fk-target', 'fixture-owner-b'),
    db.prepare('INSERT INTO property_contacts(property_id,contact_id,owner_id,relationship,notes) VALUES(?,?,?,?,?)')
      .bind('property-fk-target', contact.id, 'fixture-owner-b', 'other', ''),
  ]), /FOREIGN KEY constraint failed/)
  assert.equal(await db.prepare('SELECT id FROM properties WHERE id=?').bind('property-fk-target').first(), null)
  await assert.rejects(db.prepare('UPDATE contacts SET owner_id=? WHERE id=?').bind('fixture-owner-b', contact.id).run(), /immutable contact owner/)
})

test('D1 team workspace shows current members their colleagues\u2019 property links but never contact books or outsider links', async () => {
  const [ownerContact] = await save('property-team', [{ name: 'Team Shared Entity', emails: ['team-shared@example.test'], notes: 'Team visible note' }])
  await db.batch([
    db.prepare("INSERT INTO workspaces(id,name,access_issuer,access_aud) VALUES('fixture-team','Fixture Team','https://fixture.example','fixture-aud')"),
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id) VALUES('fixture-team','fixture-owner-a'),('fixture-team','fixture-owner-b')"),
    db.prepare("UPDATE properties SET workspace_id='fixture-team' WHERE id='property-team'"),
  ])
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-b', 'property-team', 'fixture-team'), [ownerContact])
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-b', 'property-team'), [], 'no trusted workspace means no team visibility')
  assert.deepEqual(await propertyContacts(db, 'fixture-viewer', 'property-team', 'other-team'), [])
  await assert.rejects(contactInsertStatements(db, 'fixture-owner-b', 'property-team', validateContacts([{ existingId: ownerContact.id }])),
    error => error instanceof HttpError && error.status === 404)
  const history = await db.prepare("SELECT actor_id AS actor, action FROM property_history WHERE property_id='property-team' AND action LIKE 'workspace_%'").all()
  assert.deepEqual(history.results, [{ actor: 'system:workspace', action: 'workspace_shared' }])
  await db.prepare("DELETE FROM workspace_members WHERE workspace_id='fixture-team' AND user_id='fixture-owner-a'").run()
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-b', 'property-team', 'fixture-team'), [], 'a removed member\u2019s links leave the team view')
  assert.deepEqual(await propertyContacts(db, 'fixture-owner-a', 'property-team'), [ownerContact], 'the creator keeps their own link')
  await assert.rejects(db.prepare("UPDATE properties SET workspace_id='other' WHERE id='property-team'").run(), /cannot move between workspaces/)
})