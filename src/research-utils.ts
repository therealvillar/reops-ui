import type { AreaSource } from '../shared/types'
import type { PublicRecord, ResearchKind } from '../shared/research-data'

export interface ResearchMapRecord { point: [number, number]; kind: ResearchKind; record: PublicRecord }
export interface ResearchMapGroup { point: [number, number]; records: ResearchMapRecord[] }

export function groupResearchRecords(records: ResearchMapRecord[], project: (point: [number, number]) => { x: number; y: number }): ResearchMapGroup[] {
  let groups: { records: ResearchMapRecord[]; pixels: { x: number; y: number }[] }[] = []
  for (const record of records) {
    const pixel = project(record.point)
    const touching = groups.filter(group => group.pixels.some(point => Math.hypot(point.x - pixel.x, point.y - pixel.y) < 40))
    groups = [...groups.filter(group => !touching.includes(group)), {
      records: [...touching.flatMap(group => group.records), record],
      pixels: [...touching.flatMap(group => group.pixels), pixel],
    }]
  }
  return groups.map(group => ({
    point: [group.records.reduce((sum, record) => sum + record.point[0], 0) / group.records.length,
      group.records.reduce((sum, record) => sum + record.point[1], 0) / group.records.length],
    records: group.records,
  }))
}

export function mapCardPosition(point: { x: number; y: number }, card: { width: number; height: number }, viewport: { width: number; height: number }) {
  const margin = 12, offset = 24
  const x = point.x + offset + card.width <= viewport.width - margin ? point.x + offset : point.x - offset - card.width
  const y = point.y - card.height / 2
  return {
    left: Math.max(margin, Math.min(x, viewport.width - card.width - margin)),
    top: Math.max(margin, Math.min(y, viewport.height - card.height - margin)),
  }
}

export function activityCount(source: AreaSource): string {
  return source.status !== 'ok' ? 'Not available' : `${source.records.length}${source.limited ? '+' : ''}`
}

export function offerBudget(value: number, repairs: number, costs: number, profit: number): number | null {
  if (![value, repairs, costs, profit].every(n => Number.isFinite(n) && n >= 0) || value === 0) return null
  return value - repairs - costs - profit
}

export function numericStat(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

export interface Insight { label: string; value: string; note?: string }
type SourceRecord = AreaSource['records'][number]

const usd = (value: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value)

export function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function amounts(rows: SourceRecord[], field: string, minimum = 1): number[] {
  return rows.map(row => numericStat(row[field])).filter((n): n is number => n !== null && n >= minimum)
}

function spread(values: number[], noun: string): Insight[] {
  if (!values.length) return []
  const mid = median(values)!
  const low = Math.min(...values), high = Math.max(...values)
  return [{ label: `Median ${noun}`, value: usd(mid), note: values.length === 1 ? 'From 1 record' : `Range ${usd(low)}–${usd(high)} · ${values.length} records` }]
}

function text(row: SourceRecord, field: string): string {
  const value = row[field]
  return typeof value === 'string' ? value.trim() : ''
}

function latest(rows: SourceRecord[], field: string | undefined): Insight[] {
  if (!field) return []
  const dates = rows.map(row => text(row, field).slice(0, 10)).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort()
  return dates.length ? [{ label: 'Most recent', value: dates[dates.length - 1] }] : []
}

function top(rows: SourceRecord[], field: string, label: string, count = 3): Insight[] {
  const tally = new Map<string, number>()
  for (const row of rows) {
    const value = text(row, field)
    if (value) tally.set(value, (tally.get(value) ?? 0) + 1)
  }
  if (!tally.size) return []
  const items = [...tally].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, count)
  return [{ label, value: items.map(([name, n]) => `${titleCase(name)} (${n})`).join(', ') }]
}

function titleCase(value: string): string {
  return value === value.toUpperCase() ? value.toLowerCase().replace(/\b[a-z]/g, letter => letter.toUpperCase()) : value
}

function split(rows: SourceRecord[], field: string, isOpen: (value: string) => boolean, open: string, closed: string): Insight[] {
  const known = rows.map(row => text(row, field).toUpperCase()).filter(Boolean)
  if (!known.length) return []
  const openCount = known.filter(isOpen).length
  const unknown = rows.length - known.length
  return [{ label: `${open} vs ${closed}`, value: `${openCount} ${open.toLowerCase()} · ${known.length - openCount} ${closed.toLowerCase()}`, note: unknown ? `${unknown} without a status` : undefined }]
}

/** Summarizes only the returned (possibly capped) sample; never an area total or valuation. */
export function sourceInsights(source: AreaSource): Insight[] {
  if (source.status !== 'ok' || !source.records.length) return []
  const rows = source.records
  const kind = source.name.replace(/^Philadelphia /, '')
  switch (kind) {
    case 'property assessments':
      return [...spread(amounts(rows, 'market_value'), 'assessed market value'), ...latest(rows, source.dateField)]
    case 'realty transfers': {
      const deeds = rows.filter(row => text(row, 'document_type').toUpperCase().includes('DEED')).length
      const financing = rows.filter(row => /MORTGAGE|SATISFACTION|FINANCING/.test(text(row, 'document_type').toUpperCase())).length
      return [
        { label: 'Document mix', value: `${deeds} deed${deeds === 1 ? '' : 's'} · ${financing} mortgage/financing · ${rows.length - deeds - financing} other`, note: 'Recording activity, not sales volume. Prices: see recorded deeds.' },
        ...top(rows, 'document_type', 'Top document types', 2),
        ...latest(rows, source.dateField),
      ]
    }
    case 'recorded deeds': {
      const considerations = amounts(rows, 'total_consideration', 1000)
      return [
        ...spread(considerations, 'recorded deed consideration').map(item => ({ ...item, note: `${item.note} · nearest priced deeds, unverified, not comps; under $1,000 excluded` })),
        ...latest(rows, source.dateField),
      ]
    }
    case 'permits':
      return [...top(rows, 'typeofwork', 'Top work types'), ...split(rows, 'status', value => !/COMPLETED|CLOSED|EXPIRED|CANCELLED|ABANDONED|REFUSED|DENIED|REVOKED/.test(value), 'Active', 'Closed or expired'),
        ...latest(rows, source.dateField), { label: 'Declared values', value: 'Not published', note: 'This permit feed has no project value field' }]
    case 'violations':
      return [...split(rows, 'casestatus', value => value !== 'CLOSED', 'Open', 'Closed'), ...top(rows, 'violationcodetitle', 'Common violations', 2), ...latest(rows, source.dateField)]
    case 'board-ups':
      return [...top(rows, 'workorderstatus', 'Work order status'), ...latest(rows, source.dateField)]
    case 'business licenses':
      return [...split(rows, 'licensestatus', value => value === 'ACTIVE', 'Active', 'Inactive or closed'), ...top(rows, 'licensetype', 'Top license types'), ...latest(rows, source.dateField)]
    case 'demolitions':
      return [...split(rows, 'status', value => value !== 'COMPLETED', 'In progress', 'Completed'),
        { label: 'City-initiated', value: `${rows.filter(row => text(row, 'city_demo').toUpperCase() === 'YES').length} of ${rows.length}` }, ...latest(rows, source.dateField)]
    default:
      return latest(rows, source.dateField)
  }
}

export interface OfferBreakdown { label: string; value: number; sign: '' | '−' | '=' }
export function offerBreakdown(value: number, repairs: number, costs: number, profit: number): OfferBreakdown[] | null {
  const ceiling = offerBudget(value, repairs, costs, profit)
  if (ceiling === null) return null
  return [{ label: 'Expected resale', value, sign: '' }, { label: 'Repairs + contingency', value: repairs, sign: '−' },
    { label: 'Other costs', value: costs, sign: '−' }, { label: 'Target profit', value: profit, sign: '−' }, { label: 'Offer ceiling', value: ceiling, sign: '=' }]
}

export function parseCurrency(value: string): number {
  const cleaned = value.replace(/[$,\s]/g, '')
  return /^\d+(\.\d+)?$/.test(cleaned) ? Number(cleaned) : NaN
}

export function formatCurrencyInput(value: string): string {
  const parsed = parseCurrency(value)
  return Number.isFinite(parsed) ? new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(parsed) : value
}
