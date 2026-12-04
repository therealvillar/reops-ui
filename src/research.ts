import type { AddressCandidate, PropertyResearch } from '../shared/types'
import { announce, api, button, el, errorMessage, input, label, select } from './dom'
import { activityCount, numericStat, offerBudget } from './research-utils'

const money = (value: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value)
const names: Record<string, string> = {
  market_value: 'Assessed market value', sale_price: 'Last recorded sale', sale_date: 'Sale date',
  assessment_date: 'Assessment date', market_value_date: 'Value date', parcel_number: 'OPA parcel',
  total_livable_area: 'Living area (sq ft)', total_area: 'Lot area (sq ft)', year_built: 'Year built',
  number_of_bedrooms: 'Bedrooms', number_of_bathrooms: 'Bathrooms', number_stories: 'Stories',
  zoning: 'Zoning', building_code_description: 'Property type',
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

  constructor(addButton: HTMLButtonElement, private changed: () => void, private showMap: () => void) {
    this.query.placeholder = 'Enter a full US address to research before you add'
    this.query.required = true
    this.query.maxLength = 1000
    this.query.setAttribute('aria-label', 'Property research address')
    this.county.setAttribute('aria-label', 'Nearby data county')
    const form = el('form', 'research-search')
    this.submit.type = 'submit'
    form.append(this.query, this.county, this.submit)
    form.addEventListener('submit', event => { event.preventDefault(); if (form.reportValidity()) void this.search() })
    this.searchRow.append(form, addButton)
    this.feedback.setAttribute('role', 'status')
    this.panel.setAttribute('aria-label', 'Property research')
    this.panel.append(this.feedback, this.candidates, this.results)
    this.feedback.textContent = 'Research any address without adding it to your pipeline. Select the county for nearby public data.'
    const invalidate = () => {
      this.sequence++
      this.submit.disabled = false
      this.submit.textContent = 'Research property'
      this.candidates.replaceChildren()
      this.clear()
      this.feedback.textContent = 'Address or county changed. Search again to refresh the research.'
    }
    this.query.addEventListener('input', invalidate)
    this.county.addEventListener('change', invalidate)
  }

  private clear(): void {
    this.result = null
    this.panel.removeAttribute('aria-busy')
    this.results.replaceChildren()
    this.changed()
  }

  private async search(): Promise<void> {
    const request = ++this.sequence
    const enteredAddress = this.query.value.trim()
    const county = this.county.value
    this.clear()
    this.candidates.replaceChildren()
    this.submit.disabled = true
    this.submit.textContent = 'Searching…'
    this.feedback.textContent = 'Finding a Census address match…'
    try {
      const match = await api<{ candidates: AddressCandidate[]; message: string }>('/addresses/search', 'POST', { query: enteredAddress })
      if (request !== this.sequence) return
      this.submit.disabled = true
      if (match.candidates.length === 1) await this.load(match.candidates[0], enteredAddress, county, request)
      else {
        this.feedback.textContent = match.candidates.length ? 'Select the correct Census match to research this location.' : 'No Census match. Enter the street, city, state and ZIP, then search again.'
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
    this.submit.disabled = true
    this.candidates.querySelectorAll('button').forEach(node => { node.disabled = true })
    this.feedback.textContent = 'Loading subject statistics and nearby public activity…'
    this.panel.setAttribute('aria-busy', 'true')
    try {
      const result = await api<PropertyResearch>('/research', 'POST', { enteredAddress, county, addressToken: candidate.token })
      if (request !== this.sequence) return
      this.result = result
      this.candidates.replaceChildren()
      this.feedback.textContent = 'Research only · no property record created. Census locations are street-interpolated, not rooftop or legal verification.'
      this.render()
      this.showMap()
      announce(`Research loaded for ${candidate.label}. No property record created.`)
    } catch (error) {
      if (request === this.sequence) { this.feedback.textContent = errorMessage(error); announce(this.feedback.textContent) }
    } finally {
      if (request === this.sequence) {
        this.submit.disabled = false
        this.submit.textContent = 'Research property'
        this.panel.removeAttribute('aria-busy')
        this.candidates.querySelectorAll('button').forEach(node => { node.disabled = false })
      }
    }
  }

  private render(): void {
    const result = this.result!
    this.results.replaceChildren()
    const header = el('div', 'research-heading')
    const title = el('div')
    title.append(el('h2', '', result.location.normalizedAddress ?? result.enteredAddress), el('p', 'muted', `Entered: ${result.enteredAddress}`))
    const controls = el('div', 'button-row')
    controls.append(button('Show on map', () => {
      this.showMap()
      document.getElementById('workspace')?.scrollIntoView({ block: 'start' })
    }, 'button small'), button('Clear research', () => {
      this.sequence++
      this.clear()
      this.feedback.textContent = 'Research cleared. Your saved properties are unchanged.'
    }, 'text-button'))
    header.append(title, controls)
    const grid = el('div', 'research-grid')
    grid.append(this.subject(result), this.budget())
    const activity = el('section', 'research-activity')
    const automated = result.area.sources.filter(source => source.status !== 'reference')
    activity.append(el('h3', '', 'Nearby investment & repair signals'),
      el('p', 'muted', `${result.area.county.toUpperCase()} · ${(result.area.radiusMeters / 1609.344).toFixed(2)} mi radius · ${result.area.cutoff ? `${result.area.cutoff.slice(0, 10)} to ${result.area.fetchedAt.slice(0, 10)}` : 'No date window applied'}`),
      el('p', 'research-limits', 'Counts are returned records, not area totals. Each feed is capped at 25, ordered by distance. Transfers are not verified comparable sales; permits do not prove completed work. Multiple records may describe one property.'))
    const counts = el('div', 'research-counts')
    for (const source of automated) {
      const item = el('div', `research-count ${source.status === 'unavailable' ? 'source-unavailable' : ''}`)
      item.append(el('span', '', source.name.replace('Philadelphia ', '')), el('strong', '', activityCount(source)), el('small', '', source.limited ? 'Sample capped · more may exist' : source.status === 'ok' ? 'Returned records' : 'Source unavailable'))
      counts.append(item)
    }
    if (!automated.length) counts.append(el('p', '', 'No automated feed is enabled for this county. See source permissions and reference links below.'))
    activity.append(counts)
    const sources = el('div', 'research-sources')
    for (const source of result.area.sources) {
      const details = el('details')
      const summary = el('summary', '', `${source.name} · ${source.status === 'reference' ? 'Reference only' : activityCount(source)}`)
      details.append(summary, el('p', 'muted', source.message), this.link('Open source', source.url))
      if (source.dateMeaning) details.append(el('p', 'muted', `${source.dateMeaning} (${source.dateField})`))
      if (source.records.length) {
        const scroller = el('div', 'table-scroll')
        const table = el('table', 'property-table')
        const columns = [...new Set(source.records.flatMap(row => Object.keys(row)))]
        const head = el('thead'), row = el('tr')
        for (const column of columns) { const th = el('th', '', column.replaceAll('_', ' ')); th.scope = 'col'; row.append(th) }
        head.append(row)
        const body = el('tbody')
        for (const record of source.records) {
          const tr = el('tr')
          for (const column of columns) tr.append(el('td', '', record[column] === null || record[column] === undefined ? '—' : String(record[column])))
          body.append(tr)
        }
        table.append(el('caption', 'sr-only', source.name), head, body); scroller.append(table); details.append(scroller)
      }
      sources.append(details)
    }
    activity.append(sources, el('p', 'muted', `Retrieved ${new Date(result.area.fetchedAt).toLocaleString()}. Public records may lag current conditions. Verify title, occupancy, condition and completed work before an offer.`))
    this.results.append(header, grid, activity)
  }

  private link(text: string, url: string): HTMLAnchorElement {
    const link = el('a', 'research-source-link', text)
    link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'
    return link
  }

  private subject(result: PropertyResearch): HTMLElement {
    const section = el('section', 'research-subject')
    section.append(el('h3', '', 'Subject property'), el('p', 'muted', result.assessment.message))
    if (result.assessment.data) {
      const list = el('dl', 'research-facts')
      for (const [key, name] of Object.entries(names)) {
        const value = result.assessment.data[key]
        const number = numericStat(value)
        const display = value === null || value === undefined ? 'Not reported' : ['market_value', 'sale_price'].includes(key)
          ? number === null ? 'Not reported' : money(number) : String(value)
        const item = el('div')
        item.append(el('dt', '', name), el('dd', '', display))
        list.append(item)
      }
      section.append(list)
    } else section.append(el('p', 'research-no-value', 'Subject statistics are not available. No value has been inferred from nearby parcels.'))
    section.append(this.link('Verify Philadelphia OPA source', result.assessment.url))
    return section
  }

  private budget(): HTMLElement {
    const section = el('section', 'research-budget')
    section.append(el('h3', '', 'Offer planning worksheet'), el('p', 'muted', 'Your assumptions, not an automated valuation. Include acquisition, financing, holding and selling costs.'))
    const controls: HTMLInputElement[] = []
    const fields = el('div', 'research-budget-fields')
    for (const [key, name] of [['resale', 'Expected resale value ($)'], ['repairs', 'Repairs + contingency ($)'], ['costs', 'All other costs ($)'], ['profit', 'Target profit ($)']]) {
      const control = input(key, '', 'number')
      control.min = '0'; control.step = 'any'; control.placeholder = 'Enter your estimate'
      controls.push(control); fields.append(label(name, control))
    }
    const output = el('p', 'research-offer', 'Enter all four assumptions to calculate an offer ceiling.')
    output.setAttribute('role', 'status')
    for (const control of controls) control.addEventListener('input', () => {
      const [value, repairs, costs, profit] = controls.map(node => node.value === '' || !node.validity.valid ? NaN : node.valueAsNumber)
      const ceiling = offerBudget(value, repairs, costs, profit)
      output.textContent = ceiling === null ? 'Enter valid, non-negative assumptions; resale value must be above zero.'
        : ceiling < 0 ? `No positive offer budget: ${money(ceiling)} after costs and profit.` : `Your calculated offer ceiling: ${money(ceiling)}`
    })
    section.append(fields, output, el('small', 'muted', 'Resale − repairs − other costs − profit. Not an appraisal, market price, or investment recommendation. Assumptions are not saved.'))
    return section
  }
}
