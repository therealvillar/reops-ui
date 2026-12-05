import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { contractAddressKey, MAX_CONTRACT_BYTES, MAX_CONTRACT_PAGES, verifyContractPdf } from '../worker/contract-pdf'
import { HttpError } from '../worker/validation'
import { contractPdf, textPdf } from './contract-fixture'
import type { Property } from '../shared/types'

const subject: Pick<Property, 'enteredAddress' | 'normalizedAddress' | 'addressComponents'> = {
  enteredAddress: '120 North Main Street Apt. 4B, Philadelphia, PA 19107',
  normalizedAddress: '120 N MAIN ST, PHILADELPHIA, PA, 19107',
  addressComponents: { houseNumber: '120', predirectional: 'N', street: 'MAIN', streetSuffix: 'ST', city: 'PHILADELPHIA', state: 'PA', zip: '19107' },
}
const failure = (message: RegExp, status = 400) => (error: unknown) =>
  error instanceof HttpError && error.status === status && message.test(error.message)

test('canonical identities preserve entered units and reject missing/ambiguous numbered streets', () => {
  assert.equal(contractAddressKey(subject), 'v2:120 N MAIN ST #4B|PHILADELPHIA|PA|19107')
  assert.equal(contractAddressKey({ ...subject, enteredAddress: '120 N. Main St., #4B, Philadelphia' }), contractAddressKey(subject))
  assert.notEqual(contractAddressKey({ ...subject, enteredAddress: '120 N Main St Unit 4A' }), contractAddressKey(subject))
  assert.equal(contractAddressKey({ enteredAddress: '120 Northwest Oak Avenue', normalizedAddress: null }), 'v2:120 NW OAK AVE|||')
  assert.equal(contractAddressKey({ enteredAddress: '120 North Street,', normalizedAddress: null }), 'v2:120 N ST|||')
  assert.equal(contractAddressKey({ enteredAddress: '120 Main St, Miami, FL 33101', normalizedAddress: null }), 'v2:120 MAIN ST|MIAMI|FL|33101')
  assert.equal(contractAddressKey({ enteredAddress: '120 Main St FL 2, Miami, FL 33101', normalizedAddress: '120 MAIN ST, MIAMI, FL 33101' }), 'v2:120 MAIN ST #2|MIAMI|FL|33101')
  assert.equal(contractAddressKey({ ...subject, enteredAddress: '120 N Main St', addressComponents: { ...subject.addressComponents, unit: 'APT #4B' } }), contractAddressKey(subject))
  for (const enteredAddress of ['', 'Main Street', 'PO BOX 120', '120', '120 Street', '120 N Main St Unit 4 B']) {
    assert.throws(() => contractAddressKey({ enteredAddress, normalizedAddress: null }), failure(/numbered street/))
  }
  assert.throws(() => contractAddressKey({ ...subject, addressComponents: { ...subject.addressComponents, unit: '9' } }), failure(/unambiguous/))
  assert.throws(() => contractAddressKey({ ...subject, addressComponents: { ...subject.addressComponents, unit: '4 B' } }), failure(/unambiguous/))
  assert.throws(() => contractAddressKey({ ...subject, normalizedAddress: '121 N MAIN ST, PHILADELPHIA' }), failure(/unambiguous/))
})

test('extracts compressed actual PDF text, normalizing punctuation, directions and split lines', async () => {
  const bytes = textPdf('PURCHASE AGREEMENT\nSubject property:\n120 N. Main\nStreet, Apartment 4B\nPhiladelphia, PA 19107')
  const original = bytes.slice()
  assert.equal(Buffer.from(bytes).includes(Buffer.from('120 N. Main')), false)
  assert.deepEqual(await verifyContractPdf(bytes, subject), { addressKey: contractAddressKey(subject), pageCount: 1 })
  assert.deepEqual(bytes, original)
  const other = { enteredAddress: '42 North East O’Connor Road SW', normalizedAddress: null }
  assert.equal((await verifyContractPdf(contractPdf([['Property: 42 N.E. OCONNOR RD SOUTHWEST']]), other)).addressKey, contractAddressKey(other))
  assert.equal((await verifyContractPdf(contractPdf([['120 N Main St Apt 4B']], { xrefStream: true }), subject)).pageCount, 1)
})

test('requires a complete street and the same adjacent unit, never substring or document-wide matches', async () => {
  for (const lines of [
    ['1120 N Main St Apt 4B'], ['1200 N Main St Apt 4B'], ['120 N Maine St Apt 4B'],
    ['120 S Main St Apt 4B'], ['120 Main St Apt 4B'], ['120 N Main St W Apt 4B'],
    ['120 N Main St Extension Apt 4B'], ['120 N Main St Apt 4BA'], ['120 N Main St Apt 4'],
    ['120 N Main St'], ['120 N Main St Apt 9', 'Broker mailing address: Unit 4B'],
    ['120 N Main St', 'Another property: 999 S Oak Road, Apt 4B'],
    ['Unit 4B', '120 N Main St'], ['120 N Main St Apt', 'unrelated terms', '4B'],
    ['120-122 N Main St Apt 4B'], ['120 1/2 N Main St Apt 4B'], ['12.0 N Main St Apt 4B'],
  ]) await assert.rejects(verifyContractPdf(contractPdf([lines]), subject), failure(/exact house number/), lines.join(' / '))
  await assert.rejects(verifyContractPdf(contractPdf([['120 N Main St'], ['Unit 4B']]), subject), failure(/exact house number/))
  const noUnit = { ...subject, enteredAddress: '120 N Main Street' }
  await assert.rejects(verifyContractPdf(contractPdf([['120 N Main St Apt 9']]), noUnit), failure(/exact house number/))
  await assert.rejects(verifyContractPdf(contractPdf([['120 N Main St Louis Avenue']]), noUnit), failure(/exact house number/))
  assert.equal((await verifyContractPdf(contractPdf([['120 N Main St, Philadelphia, PA']]), noUnit)).pageCount, 1)
})

test('keys include the known locality and PDFs naming a conflicting city, state, or ZIP beside the street are rejected', async () => {
  const philly = { enteredAddress: '120 Main St, Philadelphia, PA 19107', normalizedAddress: null }
  assert.equal(contractAddressKey(philly), 'v2:120 MAIN ST|PHILADELPHIA|PA|19107')
  assert.notEqual(contractAddressKey({ enteredAddress: '120 Main St, Pittsburgh, PA 15222', normalizedAddress: null }), contractAddressKey(philly))
  assert.equal(contractAddressKey({ enteredAddress: '120 Main St, Apt 2, Philadelphia, Pennsylvania 19107', normalizedAddress: null }), 'v2:120 MAIN ST #2|PHILADELPHIA||19107')
  for (const lines of [['120 Main St, Miami, FL 33101'], ['120 Main St, Philadelphia, PA 19103'], ['120 Main St', 'Pittsburgh, PA']]) {
    await assert.rejects(verifyContractPdf(contractPdf([lines]), philly), failure(/conflicting city, state, or ZIP/), lines.join(' / '))
  }
  for (const lines of [
    ['120 Main St, Philadelphia, PA 19107'], ['Premises: 120 Main St, in the City of Philadelphia, PA.'],
    ['120 Main St; Buyer: Jane Doe'], ['120 Main Street', 'Miami Title Company, Seller agent'],
  ]) assert.equal((await verifyContractPdf(contractPdf([lines]), philly)).addressKey, contractAddressKey(philly), lines.join(' / '))
  const chestnutHill = { enteredAddress: '120 Main St', normalizedAddress: '120 MAIN ST, PHILADELPHIA, PA, 19118',
    addressComponents: { houseNumber: '120', street: 'MAIN', streetSuffix: 'ST', city: 'PHILADELPHIA', state: 'PA', zip: '19118' } }
  assert.equal((await verifyContractPdf(contractPdf([['120 Main St, Chestnut Hill, PA 19118']]), chestnutHill)).pageCount, 1)
})

test('recognizes a delimited subject city that starts with a direction or suffix word', async () => {
  const westChester = { enteredAddress: '120 Main St', normalizedAddress: '120 MAIN ST, WEST CHESTER, PA, 19380',
    addressComponents: { houseNumber: '120', street: 'MAIN', streetSuffix: 'ST', city: 'WEST CHESTER', state: 'PA', zip: '19380' } }
  const stLouis = { enteredAddress: '120 Main St, St. Louis, MO 63101', normalizedAddress: null }
  assert.equal((await verifyContractPdf(contractPdf([['120 Main St, West Chester, PA 19380']]), westChester)).addressKey, contractAddressKey(westChester))
  for (const lines of [['120 Main St, Saint Louis, MO 63101'], ['120 Main Street', 'St. Louis, Missouri'], ['120 Main St, St Louis, MO']]) {
    assert.equal((await verifyContractPdf(contractPdf([lines]), stLouis)).pageCount, 1, lines.join(' / '))
  }
  for (const lines of [['120 Main St W, West Chester, PA'], ['120 Main St', 'W, West Chester, PA'], ['120 Main St West Chester PA']]) {
    await assert.rejects(verifyContractPdf(contractPdf([lines]), westChester), failure(/exact house number/), lines.join(' / '))
  }
  await assert.rejects(verifyContractPdf(contractPdf([['120 Main St, West Chester, PA 19380']]), { enteredAddress: '120 Main St, Chester, PA', normalizedAddress: null }), failure(/exact house number/))
})

test('rejects non-PDFs, oversized files, incomplete or damaged structure before accepting any text', async () => {
  await assert.rejects(verifyContractPdf(new Uint8Array(MAX_CONTRACT_BYTES + 1), subject), failure(/5 MiB/, 413))
  for (const bytes of [new Uint8Array(), new TextEncoder().encode('120 N Main St Apt 4B'), new TextEncoder().encode('%PDF-1.7\n120 N Main St Apt 4B\n%%EOF')]) {
    await assert.rejects(verifyContractPdf(bytes, subject), failure(/real PDF|incomplete|damaged/))
  }
  const valid = contractPdf([['120 N Main St Apt 4B']])
  await assert.rejects(verifyContractPdf(valid.subarray(0, valid.length - 10), subject), failure(/incomplete|damaged/))
  const corrupt = new TextDecoder('latin1').decode(valid).replace(/startxref\n\d+/, 'startxref\n10')
  await assert.rejects(verifyContractPdf(Uint8Array.from(corrupt, c => c.charCodeAt(0)), subject), failure(/structure/))
  const badOffset = Buffer.from(valid).toString('latin1').replace('0000000015 00000 n', '0000000016 00000 n')
  await assert.rejects(verifyContractPdf(new Uint8Array(Buffer.from(badOffset, 'latin1')), subject), failure(/damaged object references/))
})

test('rejects image-only, broken, encrypted and externally dependent PDFs', async () => {
  await assert.rejects(verifyContractPdf(contractPdf([[]], { imageOnly: true }), subject), failure(/searchable PDF.*text layer.*image-only/))
  await assert.rejects(verifyContractPdf(contractPdf([[]], { brokenContent: true }), subject), failure(/unreadable|readable text/))
  for (const password of ['', 'not-empty']) {
    await assert.rejects(verifyContractPdf(contractPdf([['120 N Main St Apt 4B']], { password }), subject), failure(/Encrypted PDFs/))
  }
  await assert.rejects(verifyContractPdf(contractPdf([['120 N Main St Apt 4B']], { externalCMap: true }), subject), failure(/external|unreadable/))
})

test('enforces page and extracted-text limits even after an address matched', async () => {
  await assert.rejects(verifyContractPdf(contractPdf(Array.from({ length: MAX_CONTRACT_PAGES + 1 }, () => ['120 N Main St Apt 4B'])), subject), failure(/1–25 pages/))
  assert.equal((await verifyContractPdf(contractPdf(Array.from({ length: MAX_CONTRACT_PAGES }, () => ['120 N Main St Apt 4B'])), subject)).pageCount, MAX_CONTRACT_PAGES)
  await assert.rejects(verifyContractPdf(contractPdf([['120 N Main St Apt 4B'], Array.from({ length: 40 }, () => 'A'.repeat(7000))], { fontSize: 0.01 }), subject), failure(/too much text/))
})

test('bundles and parses in workerd with no DOM, Node compatibility flag, or outbound requests', async () => {
  const bundle = await build({
    stdin: {
      contents: `import { verifyContractPdf } from './worker/contract-pdf';
        export default { async fetch(request) {
          try { return Response.json(await verifyContractPdf(new Uint8Array(await request.arrayBuffer()), JSON.parse(request.headers.get('subject')))); }
          catch (error) { return Response.json({ error: error.message }, { status: error.status ?? 500 }); }
        } };`,
      resolveDir: process.cwd(), sourcefile: 'contract-smoke.ts', loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'browser', conditions: ['workerd'], target: 'es2022', write: false,
  })
  const runtimeDirectory = await mkdtemp(join(process.cwd(), 'tests', '.contract-runtime-'))
  let outbound = 0
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-11-02',
    outboundService: (() => { outbound++; throw new Error('PDF parsing must not access the network') }) as never,
  }), resourceTmpPath: join(runtimeDirectory, 'main') })
  try {
    const request = (bytes: Uint8Array) => mf.dispatchFetch('https://contract.test/', {
      method: 'POST', headers: { subject: JSON.stringify(subject) }, body: bytes,
    })
    const good = await request(contractPdf([['PURCHASE AGREEMENT', '120 North Main Street, Unit 4B']]))
    assert.equal(good.status, 200, await good.clone().text())
    assert.deepEqual(await good.json(), { addressKey: contractAddressKey(subject), pageCount: 1 })
    const compressedXref = await request(contractPdf([['120 N Main St Apt 4B']], { xrefStream: true }))
    assert.equal(compressedXref.status, 200, await compressedXref.text())
    for (const bytes of [
      contractPdf([['1120 N Main St Apt 4B']]), contractPdf([['120 N Main St Apt 9', 'Unit 4B']]),
      contractPdf([[]], { imageOnly: true }), contractPdf([[]], { brokenContent: true }),
      contractPdf([['120 N Main St Apt 4B']], { password: '' }),
      contractPdf([['120 N Main St Apt 4B']], { externalCMap: true }),
      contractPdf(Array.from({ length: MAX_CONTRACT_PAGES + 1 }, () => ['120 N Main St Apt 4B'])),
      contractPdf([['120 N Main St Apt 4B'], Array.from({ length: 40 }, () => 'A'.repeat(7000))], { fontSize: 0.01 }),
    ]) {
      const result = await request(bytes)
      assert.equal(result.status, 400, await result.text())
    }
    assert.equal(outbound, 0)
  } finally {
    await mf.dispose()
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
})
