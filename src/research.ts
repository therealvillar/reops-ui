import type { AddressCandidate, PropertyResearch, SavedView, TileConfig } from '../shared/types'
import { researchKinds, researchLabels, type ResearchKind } from '../shared/research-data'
import { announce, api, button, el, errorMessage, input, label, select } from './dom'
import { offerCalculator } from './calculator'
import { PropertyMap } from './map'
import { researchPrefill, type PropertyPrefill } from './research-prefill'
import { researchTable } from './research-table'

const names: Record<string, string> = {
  parcel_number: 'Tax ID / OPA account', building_code_description: 'Property type', category_code_description: 'Existing use',
  zoning: 'Zoning', total_livable_area: 'Living area (sq ft)', total_area: 'Lot area (sq ft)',
  frontage: 'Frontage (ft)', depth: 'Depth (ft)', owner_1: 'Owner 1', owner_2: 'Owner 2',
  sale_date: 'Last sale date', sale_price: 'Last sale price', market_value: 'OPA assessed value', year_built: 'Year built',
}
interface ResearchOptions {
  add: (prefill: PropertyPrefill) => void
  started: () => void
  preferences: () => SavedView
  saveColumns: (kind: ResearchKind, columns: string[]) => Promise<void>
  tiles: () => TileConfig | string
}

export class ResearchWorkspace {
  readonly searchRow = el('div', 'research-search-row')
  readonly panel = el('section', 'research-panel')
  result: PropertyResearch | null = null
  private query = input('researchAddress', '', 'search')
  private county = select('researchCounty', [
    { value: 'philadelphia', label: 'Philadelphia' }, { value: 'montgomery', label: 'Montgomery' },
    { value: 'bucks', label: 'Bucks' }, { value: 'delaware', label: 'Delaware' },
  ], 'philadelphia')
  private feedback = el('p', 'research-feedback')
  private candidates = el('div', 'research-candidates')
  private results = el('div')
  private sequence = 0
  private submit = el('button', 'button primary', 'Research property')
  private addressToken?: string
  private map?: PropertyMap

  constructor(addButton: HTMLButtonElement, existingButton: HTMLButtonElement, private options: ResearchOptions) {
    this.query.placeholder = 'Street address, city, state and ZIP'
    this.query.id = 'researchAddress'; this.query.required = true; this.query.maxLength = 1000
    this.query.setAttribute('aria-label', 'Property research address')
    this.county.setAttribute('aria-label', 'Nearby data county')
    const form = el('form', 'research-search')
    this.submit.type = 'submit'
    form.append(this.query, this.county, this.submit, addButton, existingButton)
    form.addEventListener('submit', event => { event.preventDefault(); if (form.reportValidity()) void this.search() })
    this.searchRow.append(form)
    this.feedback.setAttribute('role', 'status')
    this.panel.setAttribute('aria-label', 'Property research')
    this.panel.append(this.feedback, this.candidates, this.results); this.panel.hidden = true
    const invalidate = () => {
      this.sequence++; this.submit.disabled = false; this.submit.textContent = 'Research property'
      this.candidates.replaceChildren(); this.clear()
      this.feedback.textContent = 'Address or county changed. Research again to load current records.'
    }
    this.query.addEventListener('input', invalidate); this.county.addEventListener('change', invalidate)
  }

  private clear(): void {
    this.map?.destroy(); this.map = undefined; this.result = null; this.addressToken = undefined
    this.panel.removeAttribute('aria-busy'); this.results.replaceChildren()
  }

  prefill(): PropertyPrefill | undefined {
    if (this.result) return researchPrefill(this.result, this.addressToken)
    return this.query.value.trim() ? { enteredAddress: this.query.value, attributes: {}, contacts: [] } : undefined
  }

  private async search(): Promise<void> {
    const request = ++this.sequence, enteredAddress = this.query.value.trim(), county = this.county.value
    this.clear(); this.candidates.replaceChildren(); this.panel.hidden = false; this.options.started()
    this.submit.disabled = true; this.submit.textContent = 'Searching...'
    this.feedback.textContent = 'Finding the address...'
    try {
      const match = await api<{ candidates: AddressCandidate[]; message: string }>('/addresses/search', 'POST', { query: enteredAddress })
      if (request !== this.sequence) return
      if (match.candidates.length === 1) await this.load(match.candidates[0], enteredAddress, county, request)
      else {
        this.feedback.textContent = match.candidates.length ? 'Select the correct address to continue.' : 'No Census match. Check the street, city, state and ZIP, then research again.'
        for (const candidate of match.candidates) this.candidates.append(button(candidate.label, () => this.load(candidate, enteredAddress, county, request), 'button'))
      }
    } catch (error) {
      if (request === this.sequence) { this.feedback.textContent = errorMessage(error); announce(this.feedback.textContent) }
    } finally {
      if (request === this.sequence) { this.submit.disabled = false; this.submit.textContent = 'Research property' }
    }
  }

  private async load(candidate: AddressCandidate, enteredAddress: string, county: string, request: number): Promise<void> {
    if (request !== this.sequence) return
    this.submit.disabled = true; this.candidates.querySelectorAll('button').forEach(node => { node.disabled = true })
    this.feedback.textContent = 'Loading property history and nearby records...'; this.panel.setAttribute('aria-busy', 'true')
    try {
      const result = await api<PropertyResearch>('/research', 'POST', { enteredAddress, county, addressToken: candidate.token })
      if (request !== this.sequence) return
      this.result = result; this.addressToken = candidate.token; this.candidates.replaceChildren()
      this.options.started()
      this.feedback.textContent = 'Research complete. Review the property, then add it to your pipeline. No record has been saved.'
      this.render(); announce(`Research loaded for ${candidate.label}.`)
    } catch (error) {
      if (request === this.sequence) { this.feedback.textContent = errorMessage(error); announce(this.feedback.textContent) }
    } finally {
      if (request === this.sequence) {
        this.submit.disabled = false; this.submit.textContent = 'Research property'; this.panel.removeAttribute('aria-busy')
        this.candidates.querySelectorAll('button').forEach(node => { node.disabled = false })
      }
    }
  }

  private render(): void {
    const result = this.result!
    const header = el('div', 'research-heading'), title = el('div'), controls = el('div', 'button-row')
    title.append(el('h2', '', result.location.normalizedAddress ?? result.enteredAddress), el('p', 'muted', `Entered: ${result.enteredAddress}`))
    controls.append(button('Add property', () => this.options.add(researchPrefill(result, this.addressToken)), 'button primary'),
      button('Clear research', () => { this.sequence++; this.clear(); this.panel.hidden = true }, 'text-button'))
    header.append(title, controls)
    const grid = el('div', 'research-grid')
    grid.append(this.subject(result), offerCalculator())
    const history = el('section', 'research-activity')
    history.append(el('h3', '', 'Subject history'), el('p', 'muted',
      'Matched by OPA account, not proximity. Latest 25 records per feed, including active and past licenses. Verify the unit and current status.'))
    const sources = el('div', 'research-sources')
    for (const source of result.subjectSources ?? []) sources.append(researchTable(source, source.kind ? this.options.preferences().researchColumns?.[source.kind] : undefined, this.options.saveColumns))
    if (!result.subjectSources?.length) sources.append(el('p', 'muted', 'No exact OPA account history is available. Nearby records below are not evidence about this property.'))
    history.append(sources, el('p', 'research-limits',
      'RTT lists recorded document parties, not current contact addresses, loan balances or interest rates. A mortgage record alone does not establish a refinance. Permits describe approved scope, not verified completion; license and violation status may lag.'))
    const nearby = el('section', 'research-activity')
    nearby.append(el('h3', '', 'Nearby records'), el('p', 'muted',
      `${result.area.county[0].toUpperCase()}${result.area.county.slice(1)} · ${(result.area.radiusMeters / 1609.344).toFixed(2)} mi radius · ${result.area.cutoff?.slice(0, 10) ?? 'No date filter'} to ${result.area.fetchedAt.slice(0, 10)}. Up to 25 nearest records per type, not area totals or comparable sales.`))
    const filters = el('fieldset', 'research-map-filters')
    filters.append(el('legend', '', 'Show record types on map'))
    const enabled = new Set<ResearchKind>(researchKinds)
    for (const kind of researchKinds) {
      const source = result.area.sources.find(source => source.kind === kind)
      if (!source) continue
      const checkbox = input(`map-${kind}`, '', 'checkbox'); checkbox.checked = true; checkbox.disabled = source.status !== 'ok'
      const field = label(`${researchLabels[kind]} (${source.status === 'ok' ? source.records.length : 'unavailable'})`, checkbox)
      field.classList.add('map-filter'); field.dataset.kind = kind
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) enabled.add(kind); else enabled.delete(kind)
        this.map?.updateResearch(result, enabled)
      })
      filters.append(field)
    }
    const mapContainer = el('div', 'research-map')
    nearby.append(filters, el('p', 'muted', 'Subject is always shown. Hover, focus or tap a marker for details. Numbered markers list every grouped record; zoom in to separate nearby locations. Records without coordinates remain in the tables.'), mapContainer)
    const tables = el('div', 'research-sources')
    for (const source of result.area.sources) tables.append(researchTable(source, source.kind ? this.options.preferences().researchColumns?.[source.kind] : undefined, this.options.saveColumns))
    nearby.append(tables, el('p', 'research-limits', `Retrieved ${new Date(result.area.fetchedAt).toLocaleString()}. Public records can lag current conditions. Census coordinates are street-interpolated, not legal parcel boundaries. Verify title, occupancy and condition before an offer.`))
    this.results.replaceChildren(header, grid, history, nearby)
    this.map = new PropertyMap(mapContainer, () => {}, this.options.tiles())
    this.map.updateResearch(result, enabled); this.map.focusResearch()
  }

  private subject(result: PropertyResearch): HTMLElement {
    const section = el('section', 'research-subject')
    section.append(el('h3', '', 'Property details'), el('p', 'muted', result.assessment.message))
    if (result.assessment.data) {
      const facts = el('dl', 'research-facts')
      for (const [key, name] of Object.entries(names)) {
        const value = result.assessment.data[key], row = el('div')
        const display = typeof value === 'number' && ['sale_price', 'market_value'].includes(key)
          ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value)
          : value == null || value === '' ? 'Not reported' : String(value)
        row.append(el('dt', '', name), el('dd', '', display)); facts.append(row)
      }
      const mailing = el('div', 'full-width'), address = researchPrefill(result).attributes['Tax mailing address']
      mailing.append(el('dt', '', 'Tax billing / mailing address'), el('dd', '', address ? String(address) : 'Not reported')); facts.append(mailing)
      section.append(facts)
    } else section.append(el('p', 'research-subject-status', 'No exact subject record. No value or owner is inferred from nearby properties.'))
    const link = el('a', 'research-source-link', 'Verify in Philadelphia Property App')
    link.href = result.assessment.lookupUrl ?? result.assessment.url; link.target = '_blank'; link.rel = 'noopener noreferrer'
    section.append(link, el('p', 'research-limits', 'OPA assessment is not an appraisal. Dimensions are source-reported; a survey is needed to verify boundaries.'))
    return section
  }
}
