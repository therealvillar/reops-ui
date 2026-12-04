import { closingSources, defaultTitleRates, estimateOffer, titleBands, titlePremium } from '../shared/offer'
import { el, input, label, select } from './dom'

const money = (value: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(value)

export function offerCalculator(): HTMLElement {
  const section = el('section', 'research-budget')
  section.id = 'offer-calculator'
  section.append(el('h3', '', 'Offer calculator'), el('p', 'muted', 'Set your resale and repair assumptions. MAO = ARV × target percentage − repairs.'))
  const fields = el('div', 'research-budget-fields')
  const controls = new Map<string, HTMLInputElement>()
  const field = (parent: HTMLElement, key: string, name: string, value: string, hint?: string, required = true) => {
    const control = input(key, value, 'number')
    control.min = '0'; control.step = '0.01'; control.required = required
    controls.set(key, control); parent.append(label(name, control, hint))
    return control
  }
  field(fields, 'arv', 'After-repair value (ARV), $', '')
  field(fields, 'repairs', 'Estimated repairs, $', '0')
  const percent = field(fields, 'targetPercent', 'Target percentage of ARV, %', '65', 'Typical planning range: 60–70%; adjustable.')
  percent.max = '100'
  field(fields, 'buy', 'Buy / offer price, $', '')
  const assumptions = el('details', 'closing-assumptions')
  assumptions.append(el('summary', '', 'Cash closing costs & other assumptions'))
  const source = (parent: HTMLElement, text: string, url: string) => {
    const link = el('a', 'research-source-link', text)
    link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'
    parent.append(link, el('small', 'muted', `Verified ${closingSources.asOf}. Rates are editable; confirm a current quote.`))
  }
  const tax = el('fieldset')
  tax.append(el('legend', '', 'Transfer tax'))
  const taxFields = el('div', 'research-budget-fields')
  field(taxFields, 'cityPercent', 'Philadelphia rate, %', '3.578').max = '100'
  field(taxFields, 'statePercent', 'Pennsylvania rate, %', '1').max = '100'
  const share = select('buyerShare', [{ value: '1', label: 'Buyer pays all' }, { value: '0.5', label: '50/50 with seller' }], '0.5')
  taxFields.append(label('Tax allocation', share))
  field(taxFields, 'taxBasis', 'Taxable consideration, $', '', 'Blank uses buy price. Assumed debt or non-arm’s-length transfers can change the basis.', false)
  tax.append(taxFields); source(tax, 'City + PA transfer tax (4.578%)', closingSources.transfer)
  const title = el('fieldset')
  title.append(el('legend', '', 'Buyer-paid title insurance'))
  const premium = el('p', 'muted')
  field(title, 'titleQuote', 'Quoted premium override, $', '', 'Optional. Blank uses the TIRBOP sale-rate schedule for the buy price.', false)
  const schedule = el('details')
  schedule.append(el('summary', '', 'Edit title rate schedule'))
  const rateInputs = defaultTitleRates.map((rate, index) => field(schedule, `titleRate${index}`,
    index === 0 ? 'Base premium through $30,000, $' : `${money(titleBands[index - 1])} to ${Number.isFinite(titleBands[index]) ? money(titleBands[index]) : 'above'}: $ per $1,000 or fraction`,
    String(rate)))
  title.append(premium, schedule)
  source(title, 'TIRBOP §5.50 sale rate, effective November 1, 2026', closingSources.title)
  const fees = el('fieldset')
  fees.append(el('legend', '', 'Recording & other costs'))
  field(fees, 'recording', 'Deed recording fee, $', '278.75', 'Cash purchase: no mortgage recording fee included.')
  source(fees, 'Philadelphia Department of Records fees', closingSources.recording)
  field(fees, 'holding', 'Holding costs, $', '0', 'Your estimate: taxes, insurance, utilities and other carrying costs.')
  field(fees, 'selling', 'Selling costs, $', '0', 'Your estimate: resale transfer tax, commissions, settlement and other fees.')
  assumptions.append(tax, title, fees)
  const output = el('div', 'research-offer')
  output.setAttribute('role', 'status')
  const value = (key: string) => {
    const control = controls.get(key)!
    return control.value.trim() ? Number(control.value) : NaN
  }
  const update = () => {
    const buy = value('buy')
    output.replaceChildren()
    try {
      const calculatedTitle = titlePremium(buy, rateInputs.map(control => Number(control.value || NaN)))
      premium.textContent = `Schedule estimate: ${money(calculatedTitle)}. Excludes endorsements, settlement charges and other title services.`
      const result = estimateOffer({
        arv: value('arv'), repairs: value('repairs'), buy, targetPercent: value('targetPercent'),
        cityPercent: value('cityPercent'), statePercent: value('statePercent'), buyerShare: share.value === '1' ? 1 : 0.5,
        taxBasis: controls.get('taxBasis')!.value === '' ? buy : value('taxBasis'),
        title: controls.get('titleQuote')!.value === '' ? calculatedTitle : value('titleQuote'),
        recording: value('recording'), holding: value('holding'), selling: value('selling'),
      })
      const list = el('dl', 'offer-breakdown')
      for (const [name, amount, total] of [
        ['Maximum allowable offer (MAO)', money(result.mao), true],
        ['Buyer transfer tax', money(result.transferTax), false],
        ['Estimated acquisition closing costs', money(result.closing), false],
        ['Cash-close wholesale spread', money(result.wholesaleSpread), true],
        ['Resale profit after entered costs', money(result.resaleProfit), false],
        ['Resale return on total invested', `${result.roiPercent.toFixed(1)}%`, false],
      ] as const) {
        const row = el('div', total ? 'total' : '')
        row.append(el('dt', '', name), el('dd', '', amount)); list.append(row)
      }
      output.append(list)
    } catch (error) {
      premium.textContent = 'Enter a buy price to estimate the title premium.'
      output.append(el('p', 'muted', controls.get('arv')!.value && controls.get('buy')!.value && error instanceof Error
        ? error.message : 'Enter ARV and a buy price to calculate MAO, closing costs and returns.'))
    }
  }
  for (const control of controls.values()) control.addEventListener('input', update)
  share.addEventListener('change', update)
  section.append(fields, output, assumptions, el('p', 'research-limits',
    'Estimates, not legal, tax or investment advice. Wholesale spread = MAO − buy price − acquisition closing costs; it assumes one cash closing and an exit at MAO, not a guaranteed assignment fee. Assignment-only or double-close deals differ. Resale profit deducts repairs, holding and selling costs; zero costs are not a quote. Not an appraisal. Inputs are not saved.'))
  update()
  return section
}
