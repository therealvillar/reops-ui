#!/usr/bin/env node
// LOCAL DEVELOPMENT ONLY. Repairs a local D1 database that was migrated with the unreleased draft of
// 0010_pipeline_contracts.sql, which already created property_documents.storage_scope. On such a database
// `wrangler d1 migrations apply reops --local` fails in 0011 with "duplicate column name: storage_scope".
//
// Usage, from the repository root with `wrangler dev` stopped:
//   node ops/local-d1/repair-0011-drift.mjs           diagnose only; changes nothing
//   node ops/local-d1/repair-0011-drift.mjs --apply   back up .wrangler/state/v3/d1, repair, verify, record 0011
//
// The repair never edits a migration file and never touches a remote database. It builds a reference database
// from the real migrations 0001-0011, then rebuilds property_documents and the 0011 triggers from that reference in
// one transaction, copying every row. 0011 is recorded in the ledger only after the whole schema matches the
// reference exactly and every table's data is unchanged.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MIGRATION = '0011_contract_scope_ai_stage.sql'
const TABLE = 'property_documents'
const LEDGER = 'd1_migrations'
const COPY = '_repair_0011_property_documents'
const apply = process.argv.includes('--apply')
const root = resolve(process.cwd())
const persistRoot = join(root, '.wrangler', 'state', 'v3')

const fail = message => { console.error(`\nSTOPPED: ${message}\nNo further changes were made.`); process.exit(1) }
const log = message => console.log(message)

if (!existsSync(join(root, 'wrangler.jsonc')) || !existsSync(join(root, 'migrations', MIGRATION))) fail('Run this from the reops-ui repository root.')
if (!existsSync(join(persistRoot, 'd1'))) fail(`No local D1 state at ${join(persistRoot, 'd1')}.`)
const require = createRequire(join(root, 'package.json'))
const wranglerBin = join(dirname(require.resolve('wrangler/package.json')), 'bin', 'wrangler.js')
const { getPlatformProxy } = await import(pathToFileURL(require.resolve('wrangler')).href)

const migrationNames = (await readdir(join(root, 'migrations'))).filter(name => name.endsWith('.sql')).sort()
const before = migrationNames.filter(name => name < MIGRATION)
const migrationText = await readFile(join(root, 'migrations', MIGRATION), 'utf8')
const migrationTriggers = [...migrationText.matchAll(/CREATE TRIGGER\s+(\w+)/g)].map(match => match[1])

// Reference: the real migrations up to and including 0011, applied by this project's wrangler into a throwaway store.
const scratch = await mkdtemp(join(tmpdir(), 'reops-0011-reference-'))
let reference, local
try {
  await mkdir(join(scratch, 'migrations'))
  for (const name of [...before, MIGRATION]) await cp(join(root, 'migrations', name), join(scratch, 'migrations', name))
  await writeFile(join(scratch, 'wrangler.json'), JSON.stringify({
    name: 'reops-0011-reference', compatibility_date: '2026-11-02',
    d1_databases: [{ binding: 'DB', database_name: 'reops', database_id: '00000000-0000-4000-8000-000000000011', migrations_dir: 'migrations' }],
  }))
  log('Building a reference database from migrations 0001-0011...')
  execFileSync(process.execPath, [wranglerBin, 'd1', 'migrations', 'apply', 'reops', '--local', '--persist-to', join(scratch, 'state'), '-c', join(scratch, 'wrangler.json')],
    { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' } })
  reference = await getPlatformProxy({ configPath: join(scratch, 'wrangler.json'), persist: { path: join(scratch, 'state', 'v3') }, remoteBindings: false })
  const ref = await snapshot(reference.env.DB)
  if (ref.ledger.join() !== [...before, MIGRATION].join()) fail('The reference build did not apply 0001-0011 as expected.')

  let backup = null
  if (apply) {
    backup = join(root, '.wrangler', 'state', 'backups', `repair-0011-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    await mkdir(backup, { recursive: true })
    await cp(join(persistRoot, 'd1'), join(backup, 'd1'), { recursive: true, errorOnExist: true })
    log(`Backed up ${join(persistRoot, 'd1')} to ${join(backup, 'd1')}`)
  }

  local = await getPlatformProxy({ configPath: join(root, 'wrangler.jsonc'), persist: { path: persistRoot }, remoteBindings: false })
  const db = local.env.DB
  const pre = await snapshot(db)
  log(`Local ledger: ${pre.ledger.length ? `${pre.ledger[0]} .. ${pre.ledger.at(-1)} (${pre.ledger.length})` : 'empty'}`)

  if (pre.ledger.includes(MIGRATION)) { log(`${MIGRATION} is already recorded. Nothing to repair; run: npx wrangler d1 migrations apply reops --local`); process.exit(0) }
  if (pre.ledger.join() !== before.join()) fail(`Expected the local ledger to be exactly ${before[0]}..${before.at(-1)}; found: ${pre.ledger.join(', ') || 'none'}.`)
  const fk = await db.prepare('PRAGMA foreign_key_check').all()
  if (fk.results.length) fail(`The local database has ${fk.results.length} foreign key violation(s); repair them first.`)

  const touched = key => key === `table:${TABLE}` || ref.objects.get(key)?.tbl_name === TABLE || pre.objects.get(key)?.tbl_name === TABLE ||
    migrationTriggers.some(name => key === `trigger:${name}`)
  const outside = [...new Set([...ref.objects.keys(), ...pre.objects.keys()])].filter(key => !touched(key))
  const unexpected = outside.filter(key => !sameObject(pre.objects.get(key), ref.objects.get(key)))
  if (unexpected.length) fail(`Schema objects outside ${MIGRATION} differ from the reference: ${unexpected.join(', ')}.`)
  if (!pre.columns[TABLE]) fail(`${TABLE} does not exist locally.`)
  if (!pre.columns[TABLE].some(column => column.name === 'storage_scope')) fail(`${TABLE} has no storage_scope column, so this is not the draft-0010 drift. Run: npx wrangler d1 migrations apply reops --local`)
  const shape = columns => columns.map(({ name, type, notnull, pk, hidden }) => JSON.stringify({ name, type, notnull, pk, hidden })).sort().join('\n')
  if (shape(pre.columns[TABLE]) !== shape(ref.columns[TABLE])) fail(`${TABLE} columns differ from the reference beyond column order and the storage_scope default.`)

  const alreadyRebuilt = [...ref.objects.keys()].filter(touched).every(key => sameObject(pre.objects.get(key), ref.objects.get(key))) &&
    [...pre.objects.keys()].filter(touched).every(key => ref.objects.has(key))
  const plan = []
  if (!alreadyRebuilt) {
    const columns = ref.columns[TABLE].map(column => quote(column.name)).join(',')
    plan.push(`CREATE TABLE ${quote(COPY)} AS SELECT * FROM ${quote(TABLE)}`)
    plan.push(`DROP TABLE ${quote(TABLE)}`)
    plan.push(ref.objects.get(`table:${TABLE}`).sql)
    // Rows are restored before triggers exist, so no duplicate contract_verified history is written.
    plan.push(`INSERT INTO ${quote(TABLE)}(${columns}) SELECT ${columns} FROM ${quote(COPY)}`)
    plan.push(`DROP TABLE ${quote(COPY)}`)
    for (const [key, object] of ref.objects) if (object.tbl_name === TABLE && key !== `table:${TABLE}` && object.sql) plan.push(object.sql)
    for (const name of migrationTriggers) if (ref.objects.get(`trigger:${name}`)?.tbl_name !== TABLE) {
      plan.push(`DROP TRIGGER IF EXISTS ${quote(name)}`)
      plan.push(ref.objects.get(`trigger:${name}`).sql)
    }
  }
  log(alreadyRebuilt ? 'Schema already matches the reference; only the ledger entry is missing.'
    : `Draft-0010 drift confirmed: ${TABLE} has storage_scope without the 0011 default and column position. Planned transaction:\n${plan.map(sql => `  ${sql.split('\n')[0]}${sql.includes('\n') ? ' ...' : ''}`).join('\n')}`)
  if (!apply) { log('\nDiagnosis only; nothing was changed. Re-run with --apply to back up, repair and record 0011.'); process.exit(0) }

  if (plan.length) await db.batch(plan.map(sql => db.prepare(sql)))
  const post = await snapshot(db)
  const schemaDiff = [...new Set([...ref.objects.keys(), ...post.objects.keys()])].filter(key => !sameObject(post.objects.get(key), ref.objects.get(key)))
  if (schemaDiff.length) fail(`After the rebuild these objects still differ from the reference: ${schemaDiff.join(', ')}. Restore the backup at ${backup}.`)
  for (const table of Object.keys(ref.columns)) if (JSON.stringify(post.columns[table]) !== JSON.stringify(ref.columns[table]))
    fail(`Columns of ${table} differ from the reference after the rebuild. Restore the backup at ${backup}.`)
  const dataDiff = [...new Set([...Object.keys(pre.data), ...Object.keys(post.data)])].filter(table => pre.data[table] !== post.data[table])
  if (dataDiff.length) fail(`Row data changed in: ${dataDiff.join(', ')}. Restore the backup at ${backup}.`)
  const postFk = await db.prepare('PRAGMA foreign_key_check').all()
  const check = await db.prepare('PRAGMA quick_check').all()
  if (postFk.results.length || Object.values(check.results[0] ?? {})[0] !== 'ok') fail(`Integrity checks failed after the rebuild. Restore the backup at ${backup}.`)
  log(`Verified: schema identical to the reference, rows unchanged in all ${Object.keys(post.data).length} tables (${post.rows[TABLE]} ${TABLE} rows), 0 foreign key violations, quick_check ok.`)

  await db.prepare(`INSERT INTO ${LEDGER}(name) VALUES(?)`).bind(MIGRATION).run()
  const ledger = (await db.prepare(`SELECT name FROM ${LEDGER} ORDER BY id`).all()).results.map(row => row.name)
  if (ledger.join() !== [...before, MIGRATION].join()) fail(`Unexpected ledger after recording ${MIGRATION}: ${ledger.join(', ')}.`)
  log(`Recorded ${MIGRATION}. Backup kept at ${backup}.\nNext: npx wrangler d1 migrations apply reops --local`)
} finally {
  await local?.dispose()
  await reference?.dispose()
  await rm(scratch, { recursive: true, force: true })
}

function quote(name) { return `"${String(name).replaceAll('"', '""')}"` }
function sameObject(a, b) { return !!a && !!b && a.tbl_name === b.tbl_name && a.sql === b.sql }
async function snapshot(db) {
  const objects = new Map()
  const rows = (await db.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name != ? ORDER BY type,name`).bind(LEDGER).all()).results
  for (const row of rows) objects.set(`${row.type}:${row.name}`, { tbl_name: row.tbl_name, sql: row.sql })
  const ledgerExists = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").bind(LEDGER).first()
  const ledger = ledgerExists ? (await db.prepare(`SELECT name FROM ${LEDGER} ORDER BY id`).all()).results.map(row => row.name) : []
  const columns = {}, data = {}, counts = {}
  for (const { name } of rows.filter(row => row.type === 'table')) {
    columns[name] = (await db.prepare(`PRAGMA table_xinfo(${quote(name)})`).all()).results
    // Fingerprint independent of row order and column position.
    const lines = (await db.prepare(`SELECT * FROM ${quote(name)}`).all()).results
      .map(row => JSON.stringify(Object.keys(row).sort().map(key => [key, value(row[key])]))).sort()
    data[name] = createHash('sha256').update(lines.join('\n')).digest('hex')
    counts[name] = lines.length
  }
  return { objects, ledger, columns, data, rows: counts }
}
function value(v) {
  if (v instanceof ArrayBuffer) return { blob: Buffer.from(v).toString('hex') }
  if (ArrayBuffer.isView(v)) return { blob: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex') }
  return v
}
