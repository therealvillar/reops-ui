import type { AddressCandidate, PropertyResearch } from '../shared/types'
import { announce, api, button, el, errorMessage, input, label, select } from './dom'
import { activityCount, formatCurrencyInput, numericStat, offerBreakdown, parseCurrency, sourceInsights } from './research-utils'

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

  constructor(addButton: HTMLButtonElement, private changed: () => void, private showMap: (reveal: boolean) => void) {
    this.query.placeholder = 'Enter a full US address to research before you add'
    this.query.id = 'researchAddress'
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
      this.showMap(false)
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
    controls.append(button('Show on map ↓', () => this.showMap(true), 'button small primary'), button('Clear research', () => {
      this.sequence++
      this.clear()
      this.feedback.textContent = 'Research cleared. Your saved properties are unchanged.'
    }, 'text-button'))
    header.append(title, controls)
    const grid = el('div', `research-grid${result.assessment.data ? '' : ' compact-subject'}`)
    grid.append(this.subject(result), this.budget())
    const activity = el('section', 'research-activity')
    const automated = result.area.sources.filter(source => source.status !== 'reference')
    activity.append(el('h3', '', 'Nearby investment & repair signals'),
      el('p', 'muted', `${result.area.county.toUpperCase()} · ${(result.area.radiusMeters / 1609.344).toFixed(2)} mi radius · ${result.area.cutoff ? `${result.area.cutoff.slice(0, 10)} to ${result.area.fetchedAt.slice(0, 10)}` : 'No date window applied'}`),
      el('p', 'research-limits', 'Counts and summaries describe returned records only, not area totals. Each feed is capped at 25, ordered by distance (ties by source record id, so repeat searches match). Recorded deeds are a separate sample of the nearest deeds with a recorded consideration of $1,000 or more; those considerations are unverified and not comparable sales. Assessments are not appraisals; permits do not prove completed work. Multiple records may describe one property.'))
    const counts = el('div', 'research-counts')
    for (const source of automated) {
      const item = el('article', `research-count ${source.status === 'unavailable' ? 'source-unavailable' : ''}`)
      const head = el('div', 'research-count-head')
      head.append(el('h4', '', source.name.replace('Philadelphia ', '')), el('strong', '', activityCount(source)))
      item.append(head, el('small', 'research-count-note', source.limited ? 'Sample capped · more may exist' : source.status === 'ok' ? 'Returned records' : 'Source unavailable'))
      const insights = sourceInsights(source)
      if (insights.length) {
        const list = el('dl', 'research-insights')
        for (const insight of insights) {
          const row = el('div')
          const value = el('dd', '', insight.value)
          if (insight.note) value.append(el('small', '', insight.note))
          row.append(el('dt', '', insight.label), value)
          list.append(row)
        }
        item.append(list)
      }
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
    section.append(el('h3', '', 'Subject property'))
    if (result.assessment.data) {
      if (result.assessment.lookupUrl) section.append(this.link(`Open ${result.location.normalizedAddress} in the Philadelphia Property App ↗`, result.assessment.lookupUrl))
      section.append(el('p', 'muted', result.assessment.message))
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
      section.append(this.link('Verify Philadelphia OPA dataset', result.assessment.url))
      return section
    }
    const status = el('p', 'research-subject-status')
    status.append(el('strong', '', result.assessment.status === 'disabled' ? 'Exact record lookup is off' : 'No exact record returned'), el('span', '', result.assessment.message))
    const facts = el('dl', 'research-facts compact')
    const { latitude, longitude, addressComponents } = result.location
    for (const [name, value] of [
      ['County data', result.area.county[0].toUpperCase() + result.area.county.slice(1)],
      ['ZIP', addressComponents?.zip ?? 'Not reported'],
      ['Location', latitude !== null && longitude !== null ? `${latitude.toFixed(5)}, ${longitude.toFixed(5)}` : 'Not available'],
      ['Match type', 'Census street-interpolated'],
    ] as const) {
      const item = el('div')
      item.append(el('dt', '', name), el('dd', '', value))
      facts.append(item)
    }
    section.append(status, facts, el('p', 'muted', 'No subject value is inferred from nearby parcels. Look up the parcel directly before setting resale value.'))
    if (result.assessment.lookupUrl) section.append(this.link(`Look up ${result.location.normalizedAddress} in the Philadelphia Property App ↗`, result.assessment.lookupUrl))
    section.append(this.link('Open Philadelphia OPA dataset catalog', result.assessment.url))
    return section
  }

  private budget(): HTMLElement {
    const section = el('section', 'research-budget')
    section.append(el('h3', '', 'Offer planning worksheet'), el('p', 'muted', 'Your assumptions, not an automated valuation. Include acquisition, financing, holding and selling costs.'))
    const controls: HTMLInputElement[] = []
    const fields = el('div', 'research-budget-fields')
    for (const [key, name] of [['resale', 'Expected resale value'], ['repairs', 'Repairs + contingency'], ['costs', 'All other costs'], ['profit', 'Target profit']]) {
      const control = input(key, '', 'text')
      control.inputMode = 'decimal'; control.autocomplete = 'off'; control.placeholder = '0'
      control.addEventListener('blur', () => { control.value = formatCurrencyInput(control.value) })
      const field = label(name, control)
      const wrap = el('div', 'currency-input')
      wrap.append(el('span', '', '$'), control)
      field.append(wrap)
      controls.push(control); fields.append(field)
    }
    const output = el('div', 'research-offer')
    const headline = el('p', 'offer-headline', 'Enter all four assumptions to calculate an offer ceiling.')
    headline.setAttribute('role', 'status')
    const breakdown = el('div')
    output.append(headline, breakdown)
    const update = () => {
      const values = controls.map(node => node.value.trim() === '' ? NaN : parseCurrency(node.value))
      for (const [index, control] of controls.entries()) control.setAttribute('aria-invalid', String(control.value.trim() !== '' && Number.isNaN(values[index])))
      const steps = offerBreakdown(values[0], values[1], values[2], values[3])
      breakdown.replaceChildren()
      if (!steps) {
        headline.textContent = values.some(Number.isNaN) && controls.every(node => node.value.trim() !== '')
          ? 'Use plain dollar amounts (for example 300,000). Resale value must be above zero.'
          : controls.some(node => node.value.trim() !== '') ? 'Enter all four assumptions; resale value must be above zero.' : 'Enter all four assumptions to calculate an offer ceiling.'
        return
      }
      const ceiling = steps[steps.length - 1].value
      const table = el('dl', 'offer-breakdown')
      for (const step of steps) {
        const row = el('div', step.sign === '=' ? `total${ceiling < 0 ? ' negative' : ''}` : '')
        row.append(el('dt', '', `${step.sign ? `${step.sign} ` : ''}${step.label}`), el('dd', '', money(step.value)))
        table.append(row)
      }
      headline.textContent = ceiling < 0 ? `No positive offer budget (${money(ceiling)})` : `Offer ceiling: ${money(ceiling)}`
      breakdown.append(table)
    }
    for (const control of controls) { control.addEventListener('input', update); control.addEventListener('blur', update) }
    section.append(fields, output, el('small', 'muted', 'Not an appraisal, market price, or investment recommendation. Assumptions stay in this browser tab and are not saved.'))
    return section
  }
}
