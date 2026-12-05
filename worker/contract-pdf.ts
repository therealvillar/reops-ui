import { getResolvedPDFJS } from 'unpdf'
import type { Property } from '../shared/types'
import { HttpError } from './validation'

export const MAX_CONTRACT_BYTES = 5 * 1024 * 1024
export const MAX_CONTRACT_PAGES = 25
const MAX_TEXT_CHARACTERS = 250_000
const MAX_TEXT_ITEMS = 50_000
const PARSE_TIMEOUT_MS = 15_000

type Subject = Pick<Property, 'enteredAddress' | 'normalizedAddress' | 'addressComponents'>
type Token = { value: string; start: number; end: number }
type Locality = { city: string[]; state: string | null; zip: string | null }
type Address = { street: string[]; unit: string | null; locality: Locality }

const aliases = new Map<string, string>()
for (const group of [
  'N NORTH', 'S SOUTH', 'E EAST', 'W WEST', 'NE NORTHEAST', 'NW NORTHWEST', 'SE SOUTHEAST', 'SW SOUTHWEST',
  'ALY ALLEY', 'AVE AV AVENUE', 'BLVD BOULEVARD', 'CIR CIRCLE', 'CT COURT', 'CV COVE',
  'DR DRIVE', 'EXPY EXPRESSWAY', 'EXT EXTENSION', 'FWY FREEWAY', 'HWY HIGHWAY', 'LN LANE',
  'LOOP', 'PKWY PARKWAY', 'PIKE', 'PL PLACE', 'PLZ PLAZA', 'RD ROAD', 'RDG RIDGE',
  'RUN', 'SQ SQUARE', 'ST STREET', 'TER TERRACE', 'TRL TRAIL', 'TPKE TURNPIKE', 'WAY',
  'APT APARTMENT', 'STE SUITE', 'UNIT', 'FLOOR',
]) {
  const [canonical, ...variants] = group.split(' ')
  for (const word of [canonical, ...variants]) aliases.set(word, canonical)
}
const directions = new Set(['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW'])
const unitMarkers = new Set(['#', 'APT', 'STE', 'UNIT', 'FLOOR'])
const suffixes = new Set([...aliases.values()].filter(word => !directions.has(word) && !unitMarkers.has(word)))
const houseNumber = /^\d+[A-Z]?(?:-\d+[A-Z]?)?$/
const zipCode = /^\d{5}(?:-\d{4})?$/
const states = new Set(('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND ' +
  'OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU VI AS MP').split(' '))
const cityAliases = new Map([['SAINT', 'ST'], ['FORT', 'FT'], ['MOUNT', 'MT']])
const noLocality = (): Locality => ({ city: [], state: null, zip: null })
const invalidSubject = () => new HttpError(400, 'Add a complete, unambiguous numbered street address and unit to the property before uploading a contract.')

function tokenize(value: string): { text: string; tokens: Token[] } {
  const text = value.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase()
    .replace(/['’]|(?<!\d)\.|\.(?!\d)/g, '')
    .replace(/\b(NORTH|SOUTH)[ \t-]+(EAST|WEST)\b/g, '$1$2')
    .replace(/\bFL[ \t]*(?=\d{1,3}[A-Z]?\b)/g, 'FLOOR ')
    .replace(/\b(APT|APARTMENT|UNIT|STE|SUITE|FLOOR)(?=\d)/g, '$1 ')
  return { text, tokens: Array.from(text.matchAll(/[A-Z0-9]+(?:[-/][A-Z0-9]+)*|[#&]/g), match => ({
    value: match[0], start: match.index, end: match.index + match[0].length,
  })) }
}
const canonical = (value: string) => aliases.get(value) ?? value
const cityWord = (value: string) => { const word = canonical(value); return cityAliases.get(word) ?? word }
const delimiter = (gap: string) => /[,\n;:()]/.test(gap)
function unitAt(tokens: Token[], index: number): { unit: string; end: number } | null {
  if (!tokens[index] || !unitMarkers.has(canonical(tokens[index].value))) return null
  let next = index + 1
  if (tokens[next]?.value === '#') next++
  const unit = tokens[next]?.value
  if (!unit || !/^[A-Z0-9]+(?:[-/][A-Z0-9]+)*$/.test(unit) || unitMarkers.has(canonical(unit))) return null
  return { unit, end: next + 1 }
}

function explicitUnits(value: string, locality?: string): string[] {
  if (value.length > 1000) throw invalidSubject()
  const { text, tokens } = tokenize(value)
  const result: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    if (!unitMarkers.has(canonical(tokens[index].value))) continue
    const unit = unitAt(tokens, index)
    if (!unit) throw invalidSubject()
    const next = tokens[unit.end]
    if (next && !/[,\n;]/.test(text.slice(tokens[unit.end - 1].end, next.start)) && cityWord(next.value) !== locality) throw invalidSubject()
    result.push(unit.unit)
    index = unit.end - 1
  }
  return result
}

function sourceAddress(value: string): Address {
  if (!value.trim() || value.length > 1000) throw invalidSubject()
  const { text, tokens } = tokenize(value)
  if (!tokens.length || !houseNumber.test(tokens[0].value) || text.slice(0, tokens[0].start).trim()) throw invalidSubject()
  const comma = text.indexOf(',')
  const marker = tokens.findIndex(token => unitMarkers.has(canonical(token.value)))
  let end = marker < 0 ? tokens.length : marker
  if (comma >= 0) {
    const afterComma = tokens.findIndex(token => token.start > comma)
    if (afterComma >= 0) end = Math.min(end, afterComma)
  }
  const street = tokens.slice(0, end).map(token => canonical(token.value))
  if (tokens.slice(1, end).some((token, index) => !/^\s*$/.test(text.slice(tokens[index].end, token.start)))) throw invalidSubject()
  const name = street.slice(1)
  if (name.length > 1 && directions.has(name.at(-1)!)) name.pop()
  if (suffixes.has(name.at(-1)!)) name.pop()
  if (street.length < 2 || street.length > 14 || !name.some(word => /[A-Z]/.test(word))) throw invalidSubject()
  if (street.some(word => word === '#') || street.slice(1).some(word => /^\d{5}(?:-\d{4})?$/.test(word))) throw invalidSubject()
  const units = explicitUnits(value)
  if (new Set(units).size > 1) throw invalidSubject()
  return { street, unit: units[0] ?? null, locality: parsedLocality(text, tokens, comma) }
}

/** City, state and ZIP from the comma-delimited tail of a one-line address, ignoring a leading unit segment. */
function parsedLocality(text: string, tokens: Token[], comma: number): Locality {
  if (comma < 0) return noLocality()
  let rest = tokens.filter(token => token.start > comma)
  const unit = unitAt(rest, 0)
  if (unit) rest = rest.slice(unit.end)
  const locality = noLocality()
  if (rest.length && zipCode.test(rest.at(-1)!.value)) locality.zip = rest.pop()!.value.slice(0, 5)
  if (rest.length && states.has(rest.at(-1)!.value)) locality.state = rest.pop()!.value
  // Only the first segment names the city, so a spelled-out state in a later segment is not mistaken for part of it.
  const segment = rest.findIndex((token, index) => index > 0 && delimiter(text.slice(rest[index - 1].end, token.start)))
  const city = segment < 0 ? rest : rest.slice(0, segment)
  if (city.length <= 6 && city.every(token => /^[A-Z]+(?:-[A-Z]+)*$/.test(token.value))) locality.city = city.map(token => cityWord(token.value))
  return locality
}

function subjectAddress(subject: Subject): Address {
  const parts = subject.addressComponents
  const structured = parts?.houseNumber && parts.street
    ? [parts.houseNumber, parts.predirectional, parts.street, parts.streetSuffix, parts.postdirectional].filter(Boolean).join(' ')
    : null
  const address = sourceAddress(structured || subject.normalizedAddress?.trim() || subject.enteredAddress)
  if (structured && subject.normalizedAddress?.trim() && sourceAddress(subject.normalizedAddress).street.join(' ') !== address.street.join(' ')) throw invalidSubject()
  const locality = parts?.city || parts?.state || parts?.zip ? {
    city: parts.city ? tokenize(parts.city).tokens.map(token => cityWord(token.value)) : [],
    state: parts.state && states.has(parts.state.trim().toUpperCase()) ? parts.state.trim().toUpperCase() : null,
    zip: parts.zip && /^\d{5}/.test(parts.zip.trim()) ? parts.zip.trim().slice(0, 5) : null,
  } : address.locality
  const units = [address.unit]
  // Census can omit an apartment. Never let normalization turn it into the whole building.
  for (const source of [subject.enteredAddress, subject.normalizedAddress]) {
    if (!source) continue
    units.push(...explicitUnits(source, locality.city[0]))
  }
  if (parts?.unit?.trim()) {
    const { text, tokens } = tokenize(parts.unit)
    const parsed = unitAt(tokens, 0)
    if (parsed ? parsed.end !== tokens.length : tokens.length !== 1 || unitMarkers.has(canonical(tokens[0].value)) || !/^[A-Z0-9]+(?:[-/][A-Z0-9]+)*$/.test(text.trim())) throw invalidSubject()
    units.push(parsed?.unit ?? tokens[0].value)
  }
  const specified = [...new Set(units.filter((unit): unit is string => unit !== null))]
  if (specified.length > 1) throw invalidSubject()
  return { ...address, locality, unit: specified[0] ?? null }
}

function addressKey(address: Address): string {
  const { city, state, zip } = address.locality
  return `v2:${address.street.join(' ')}${address.unit ? ` #${address.unit}` : ''}|${city.join(' ')}|${state ?? ''}|${zip ?? ''}`
}

/** Identity of the complete numbered street, unit and any known city/state/ZIP; not a geocode or a signature check. */
export function contractAddressKey(subject: Subject): string {
  return addressKey(subjectAddress(subject))
}

/** A bounded `CITY[,] STATE [ZIP]` or `[CITY] ZIP` locality starting at `index`; city-only text is not treated as locality. */
function localityAt(text: string, tokens: Token[], index: number): Locality | null {
  const city: string[] = []
  const close = (from: number, to: number) => {
    const gap = text.slice(tokens[from].end, tokens[to].start)
    return gap.length <= 20 && (gap.match(/\n/g)?.length ?? 0) <= 1 && !/[;:()]/.test(gap)
  }
  for (let at = index; at < tokens.length && at - index <= 7; at++) {
    if (at > index && !close(at - 1, at)) return null
    const value = tokens[at].value
    if (zipCode.test(value)) return { city, state: null, zip: value.slice(0, 5) }
    if (states.has(value)) {
      const next = tokens[at + 1]
      if (next && zipCode.test(next.value) && close(at, at + 1)) return { city, state: value, zip: next.value.slice(0, 5) }
      if (city.length && (!next || /[,\n;.)]/.test(text.slice(tokens[at].end, next.start)))) return { city, state: value, zip: null }
    }
    if (!/^[A-Z]+(?:-[A-Z]+)*$/.test(value)) return null
    city.push(cityWord(value))
  }
  return null
}

function conflictingLocality(found: Locality, subject: Locality): boolean {
  if (found.zip && subject.zip && found.zip !== subject.zip) return true
  if (found.state && subject.state && found.state !== subject.state) return true
  // A matching ZIP outranks city-name variants such as neighborhood names.
  if (!found.city.length || !subject.city.length || (found.zip && found.zip === subject.zip)) return false
  // Prose such as "in the City of Philadelphia, PA" ends with the subject city; "Chester" alone does not end with "West Chester".
  return found.city.slice(-subject.city.length).join(' ') !== subject.city.join(' ')
}

function containsAddress(pageText: string, address: Address): boolean {
  const { text, tokens } = tokenize(pageText)
  const city = address.locality.city
  /** Index after the subject's complete city name at `index`, or -1. */
  function cityEnd(index: number): number {
    if (!city.length) return -1
    for (let offset = 0; offset < city.length; offset++) {
      const token = tokens[index + offset]
      if (!token || cityWord(token.value) !== city[offset]) return -1
      if (offset > 0 && !/^\s+$/.test(text.slice(tokens[index + offset - 1].end, token.start))) return -1
    }
    const end = index + city.length, after = tokens[end]
    if (after && !delimiter(text.slice(tokens[end - 1].end, after.start)) && !states.has(after.value) && !zipCode.test(after.value)) return -1
    return end
  }
  function boundary(end: number): boolean {
    if (end === tokens.length) return true
    const next = canonical(tokens[end].value)
    const delimited = delimiter(text.slice(tokens[end - 1].end, tokens[end].start))
    // Recognize the subject's delimited city (West Chester, St Louis) before treating W/ST as a street continuation.
    if (delimited && cityEnd(end) >= 0) return true
    if (directions.has(next) || suffixes.has(next) || unitMarkers.has(next)) return false
    return delimited || cityEnd(end) >= 0 || /^(IS|WAS|WILL|SHALL)$/.test(next)
  }
  function conflicts(end: number): boolean {
    if (end === tokens.length) return false
    if (!delimiter(text.slice(tokens[end - 1].end, tokens[end].start)) && cityEnd(end) < 0) return false
    const found = localityAt(text, tokens, end)
    return Boolean(found && conflictingLocality(found, address.locality))
  }
  for (let start = 0; start < tokens.length; start++) {
    if (tokens[start].value !== address.street[0]) continue
    const previous = tokens[start - 1]
    if (previous && (/^\d/.test(previous.value) || unitMarkers.has(canonical(previous.value))) &&
      !/[,;\n:]/.test(text.slice(previous.end, tokens[start].start))) continue
    if (/[-/]\s*$/.test(text.slice(previous?.end ?? 0, tokens[start].start))) continue
    let end = start
    for (; end - start < address.street.length; end++) {
      if (!tokens[end] || canonical(tokens[end].value) !== address.street[end - start]) break
      if (end > start) {
        const gap = text.slice(tokens[end - 1].end, tokens[end].start)
        if (gap.length > 40 || (gap.match(/\n/g)?.length ?? 0) > 2 || !/^[\s,]*$/.test(gap)) break
      }
    }
    if (end - start !== address.street.length) continue
    const unit = unitAt(tokens, end)
    if (unit) {
      const gap = text.slice(tokens[end - 1].end, tokens[end].start)
      if (unit.unit !== address.unit || gap.length > 40 || (gap.match(/\n/g)?.length ?? 0) > 2 || !/^[\s,]*$/.test(gap) || !boundary(unit.end)) continue
      // Unit labels and their value must be adjacent, not found elsewhere on the page.
      if (tokens[unit.end - 1].start - tokens[end].end > 20 ||
        !/^[\s,#]*$/.test(text.slice(tokens[end].end, tokens[unit.end - 1].start))) continue
      if (conflicts(unit.end)) continue
      return true
    }
    if (!address.unit && boundary(end) && !conflicts(end)) return true
  }
  return false
}

function checkEnvelope(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_CONTRACT_BYTES) throw new HttpError(413, 'Contract PDFs must be 5 MiB or smaller.')
  const decoder = new TextDecoder('latin1')
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n \t]/.test(decoder.decode(bytes.subarray(0, 16)))) {
    throw new HttpError(400, 'Upload a real PDF file, not a renamed image or document.')
  }
  const footer = /startxref[\r\n \t]+(\d+)[\r\n \t]+%%EOF[\s\0]*$/.exec(decoder.decode(bytes.subarray(Math.max(0, bytes.length - 1024))))
  const xref = footer ? Number(footer[1]) : -1
  if (xref < 9 || xref >= bytes.length || !Number.isSafeInteger(xref)) throw new HttpError(400, 'The PDF is incomplete or damaged. Export it again and upload the complete file.')
  const crossReference = decoder.decode(bytes.subarray(xref, xref + 2048))
  if (!/^xref[\r\n \t]/.test(crossReference) &&
    !/^\d+\s+\d+\s+obj\s*<<[\s\S]*?\/Type\s*\/XRef\b/.test(crossReference)) {
    throw new HttpError(400, 'The PDF cross-reference structure is damaged. Export a new searchable PDF.')
  }
  // PDF.js repairs bad classic xref offsets even with stopAtErrors. Do not accept those repairs.
  const pending = [xref], checked = new Set<number>()
  let entries = 0
  while (pending.length) {
    const offset = pending.pop()!
    if (checked.has(offset) || checked.size >= 32 || offset < 9 || offset >= bytes.length) throw new HttpError(400, 'The PDF cross-reference chain is damaged or too complex. Export a new searchable PDF.')
    checked.add(offset)
    const section = decoder.decode(bytes.subarray(offset))
    if (!section.startsWith('xref')) {
      if (!/^\d+\s+\d+\s+obj\s*<<[\s\S]*?\/Type\s*\/XRef\b/.test(section.slice(0, 2048))) throw new HttpError(400, 'The PDF cross-reference chain is damaged. Export a new searchable PDF.')
      continue // Stream-based xrefs are parsed by PDF.js.
    }
    let remaining = section.slice(4).trimStart()
    while (!remaining.startsWith('trailer')) {
      const subsection = /^(\d+)[ \t]+(\d+)[ \t]*[\r\n]+/.exec(remaining)
      if (!subsection) throw new HttpError(400, 'The PDF cross-reference table is damaged. Export a new searchable PDF.')
      const first = Number(subsection[1]), count = Number(subsection[2])
      entries += count
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || count < 1 || entries > 100_000) throw new HttpError(400, 'The PDF cross-reference table is too complex. Export a simpler searchable PDF.')
      remaining = remaining.slice(subsection[0].length)
      for (let index = 0; index < count; index++) {
        const entry = /^(\d{10})[ \t]+(\d{5})[ \t]+([nf])[ \t]*(?:\r\n|\r|\n)/.exec(remaining)
        if (!entry) throw new HttpError(400, 'The PDF cross-reference table is damaged. Export a new searchable PDF.')
        if (entry[3] === 'n') {
          const position = Number(entry[1])
          const object = /^(\d+)\s+(\d+)\s+obj\b/.exec(decoder.decode(bytes.subarray(position, position + 64)))
          if (!object || Number(object[1]) !== first + index || Number(object[2]) !== Number(entry[2])) throw new HttpError(400, 'The PDF contains damaged object references. Export a new searchable PDF.')
        }
        remaining = remaining.slice(entry[0].length)
      }
      remaining = remaining.trimStart()
    }
    const trailer = /^trailer\s*<<([\s\S]*?)>>\s*startxref\b/.exec(remaining)
    if (!trailer) throw new HttpError(400, 'The PDF trailer is damaged. Export a new searchable PDF.')
    for (const field of ['Prev', 'XRefStm']) {
      const previous = new RegExp(`/${field}\\s+(\\d+)\\b`).exec(trailer[1])
      if (previous) pending.push(Number(previous[1]))
    }
  }
}

/**
 * Validate locally on the server. No OCR, external assets, or authenticity/signature claims.
 * The pinned PDF.js 6 build has no eval/Function compilation path (or isEvalSupported option).
 */
export async function verifyContractPdf(bytes: Uint8Array, subject: Subject): Promise<{ addressKey: string; pageCount: number }> {
  checkEnvelope(bytes)
  const address = subjectAddress(subject)
  const { getDocument } = await getResolvedPDFJS()
  let requestedExternalResource = false
  class NoExternalData {
    async fetch(): Promise<never> {
      requestedExternalResource = true
      throw new Error('External PDF resources are disabled')
    }
  }
  const task = getDocument({
    // PDF.js owns its input. Preserve the caller's bytes for subsequent object storage.
    data: bytes.slice(), verbosity: 0, stopAtErrors: true,
    useSystemFonts: true, disableFontFace: true, useWorkerFetch: false, BinaryDataFactory: NoExternalData,
    useWasm: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    maxImageSize: 0, enableXfa: false, disableRange: true, disableStream: true, disableAutoFetch: true,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const verify = async () => {
      const pdf = await task.promise
      if (!Number.isInteger(pdf.numPages) || pdf.numPages < 1 || pdf.numPages > MAX_CONTRACT_PAGES) {
        throw new HttpError(400, `Contract PDFs must contain 1–${MAX_CONTRACT_PAGES} pages.`)
      }
      // Permissions are null only for unencrypted documents; avoid decoding arbitrary XMP metadata.
      if (await pdf.getPermissions() !== null) throw new HttpError(400, 'Encrypted PDFs are not accepted. Export an unencrypted searchable PDF.')
      let characters = 0, items = 0, matched = false, readable = false
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number)
        const reader = page.streamTextContent().getReader()
        let finished = false
        try {
          let text = ''
          while (true) {
            const chunk = await reader.read()
            if (chunk.done) { finished = true; break }
            for (const item of chunk.value.items) {
              if (!('str' in item)) continue
              characters += item.str.length + 1
              items++
              if (characters > MAX_TEXT_CHARACTERS || items > MAX_TEXT_ITEMS) {
                throw new HttpError(400, 'The PDF contains too much text to verify safely. Upload a shorter contract PDF.')
              }
              text += `${item.str}${item.hasEOL ? '\n' : ' '}`
            }
          }
          if (requestedExternalResource) throw new HttpError(400, 'The PDF requires external fonts or character maps. Export a self-contained searchable PDF.')
          readable ||= /[A-Za-z0-9]/.test(text)
          matched ||= containsAddress(text, address)
        } finally {
          if (!finished) await reader.cancel(new Error('Contract verification stopped'))
          reader.releaseLock()
          page.cleanup()
        }
      }
      if (!readable) throw new HttpError(400, 'No readable text was found. Upload a searchable PDF with a text layer, not an image-only scan.')
      if (!matched) throw new HttpError(400, 'The PDF must contain the property’s exact house number, street, direction, and any unit together in its searchable text, with no conflicting city, state, or ZIP beside it. Upload the correct contract.')
      return { addressKey: addressKey(address), pageCount: pdf.numPages }
    }
    return await Promise.race([verify(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(400, 'The PDF took too long to read. Export a simpler searchable PDF.')), PARSE_TIMEOUT_MS)
    })])
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error instanceof Error && error.name === 'PasswordException') throw new HttpError(400, 'Encrypted PDFs are not accepted. Export an unencrypted searchable PDF.')
    throw new HttpError(400, 'The PDF is damaged or unreadable. Export a new searchable PDF with a readable text layer.')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    await task.destroy()
  }
}
