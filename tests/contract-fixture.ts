import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'

type FixtureOptions = { imageOnly?: boolean; brokenContent?: boolean; password?: string; externalCMap?: boolean; fontSize?: number; xrefStream?: boolean }
const padding = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex')
const md5 = (value: Uint8Array) => createHash('md5').update(value).digest()
function rc4(key: Uint8Array, input: Uint8Array): Buffer {
  const state = Array.from({ length: 256 }, (_, i) => i)
  let j = 0
  for (let i = 0; i < 256; i++) {
    j = (j + state[i] + key[i % key.length]) % 256
    ;[state[i], state[j]] = [state[j], state[i]]
  }
  let i = 0
  j = 0
  return Buffer.from(input.map(byte => {
    i = (i + 1) % 256
    j = (j + state[i]) % 256
    ;[state[i], state[j]] = [state[j], state[i]]
    return byte ^ state[(state[i] + state[j]) % 256]
  }))
}
const paddedPassword = (value: string) => Buffer.concat([Buffer.from(value, 'latin1'), padding]).subarray(0, 32)

export function textPdf(text: string): Uint8Array {
  return contractPdf([text.split(/\r?\n/)])
}

/** A real xref-based PDF with compressed, hex-encoded text; safe for route/parser tests. */
export function contractPdf(pages: readonly (readonly string[])[], options: FixtureOptions = {}): Uint8Array {
  const id = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
  const owner = rc4(md5(paddedPassword('fixture-owner')).subarray(0, 5), paddedPassword(options.password ?? ''))
  const key = md5(Buffer.concat([paddedPassword(options.password ?? ''), owner, Buffer.from('fcffffff', 'hex'), id])).subarray(0, 5)
  const encrypt = options.password !== undefined
  const objects: Buffer[] = []
  function add(value: string | Buffer): number {
    objects.push(typeof value === 'string' ? Buffer.from(value, 'latin1') : value)
    return objects.length
  }
  function stream(data: Uint8Array, dictionary = ''): number {
    let bytes = deflateSync(data)
    if (encrypt) {
      const number = objects.length + 1
      const objectKey = md5(Buffer.concat([key, Buffer.from([number & 255, number >> 8 & 255, number >> 16 & 255, 0, 0])])).subarray(0, 10)
      bytes = rc4(objectKey, bytes)
    }
    return add(Buffer.concat([Buffer.from(`<< /Length ${bytes.length} /Filter /FlateDecode ${dictionary} >>\nstream\n`), bytes, Buffer.from('\nendstream')]))
  }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('')
  const font = add(options.externalCMap
    ? '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [4 0 R] >>'
    : '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
  if (options.externalCMap) add('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 0 >> >>')
  const image = options.imageOnly ? stream(new Uint8Array([0, 0, 0]), '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8') : null
  const pageIds: number[] = []
  for (const lines of pages) {
    const operators = options.imageOnly ? 'q 200 0 0 200 72 500 cm /Im1 Do Q' : options.brokenContent ? 'BT /MissingFont 12 Tf (broken' :
      `BT /F1 ${options.fontSize ?? 12} Tf 16 TL 72 740 Td\n${lines.map((line, index) => `${index ? 'T*\n' : ''}<${Buffer.from(line, 'latin1').toString('hex')}> Tj`).join('\n')}\nET`
    const contents = stream(Buffer.from(operators, 'latin1'))
    pageIds.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${image ? `/XObject << /Im1 ${image} 0 R >>` : ''} >> /Contents ${contents} 0 R >>`))
  }
  objects[1] = Buffer.from(`<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] >>`)
  const encryption = encrypt ? add(`<< /Filter /Standard /V 1 /R 2 /O <${owner.toString('hex')}> /U <${rc4(key, padding).toString('hex')}> /P -4 >>`) : null
  const output = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')]
  const offsets = [0]
  let length = output[0].length
  for (let index = 0; index < objects.length; index++) {
    offsets.push(length)
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), objects[index], Buffer.from('\nendobj\n')])
    output.push(object)
    length += object.length
  }
  const encryptionEntry = encryption ? `/Encrypt ${encryption} 0 R /ID [<${id.toString('hex')}> <${id.toString('hex')}>]` : ''
  if (options.xrefStream) {
    const number = objects.length + 1
    const entries = Buffer.alloc((number + 1) * 7)
    entries.writeUInt16BE(65535, 5)
    offsets.push(length)
    for (let index = 1; index < offsets.length; index++) {
      entries[index * 7] = 1
      entries.writeUInt32BE(offsets[index], index * 7 + 1)
    }
    const compressed = deflateSync(entries)
    output.push(Buffer.from(`${number} 0 obj\n<< /Type /XRef /Size ${number + 1} /Root 1 0 R /W [1 4 2] /Length ${compressed.length} /Filter /FlateDecode ${encryptionEntry} >>\nstream\n`), compressed, Buffer.from(`\nendstream\nendobj\nstartxref\n${length}\n%%EOF\n`))
  } else {
    output.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${offset.toString().padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${encryptionEntry} >>\nstartxref\n${length}\n%%EOF\n`))
  }
  return new Uint8Array(Buffer.concat(output))
}
