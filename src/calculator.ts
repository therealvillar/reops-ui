import { formatCurrency, parseCurrency } from '../shared/currency'
import { closingSources, defaultTitleRates, estimateOffer, estimateRefinance, offerRange, titleBands, titlePremium } from '../shared/offer'
import { el, input, label, select, titleCase } from './dom'
import { moneyInput } from './money-input'

export function offerCalculator(): HTMLElement {
  const section = el('section', 'research-budget')
  section.id = 'offer-calculator'
  section.append(el('h3', '', 'Offer Calculator'), el('p', 'muted',
    'Automatic buy ceiling = ARV × target percentage − repairs. The 10% offer band is 90–100% of that ceiling, never above it. Enter $100,000 or 100k; amounts format when you leave a field.'))
  const columns = el('div', 'calculator-columns'), acquisition = el('section', 'calculator-column'), rental = el('section', 'calculator-column')
  acquisition.append(el('h4', '', 'Cash Purchase')); rental.append(el('h4', '', 'Refinance & Rental'))
  const controls = new Map<string, HTMLInputElement>(), monetary = new Set<string>()
  const field = (parent: HTMLElement, key: string, name: string, value: number | '' = '', hint?: string, money = true, max?: number) => {
    const control = money ? moneyInput(key, value) : input(key, String(value), 'number')
    if (money) monetary.add(key)
    else { control.min = '0'; control.step = 'any'; if (max !== undefined) control.max = String(max) }
    controls.set(key, control); parent.append(label(titleCase(name), control, hint))
    return control
  }
  const fields = el('div', 'calculator-fields')
  field(fields, 'arv', 'Resale ARV')
  field(fields, 'repairs', 'Estimated repairs')
  field(fields, 'targetPercent', 'Target ARV, %', 65, 'Typical planning range: 60–70%; editable.', false, 100)
  const buy = moneyInput('automaticBuy'); buy.readOnly = true
  fields.append(label('Buy / Offer Price (Automatic)', buy, 'A ceiling, not an appraisal or guaranteed assignment fee.'))
  field(fields, 'otherClosing', 'Other acquisition closing costs', '', 'Settlement, inspections, endorsements and other fees. Enter 0 only if none.')
  field(fields, 'holding', 'Pre-refi holding costs', '', 'Total taxes, insurance, utilities and carrying costs before refi; not post-refi monthly expenses.')
  const offerOutput = el('div', 'research-offer'), resaleOutput = el('div', 'research-offer'), refiOutput = el('div', 'research-offer')
  for (const output of [offerOutput, resaleOutput, refiOutput]) output.setAttribute('role', 'status')

  const source = (parent: HTMLElement, text: string, url: string) => {
    const link = el('a', 'research-source-link', text)
    link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'
    parent.append(link, el('small', 'muted', `As of ${closingSources.asOf}. Editable estimates; confirm a current quote.`))
  }
  const assumptions = el('details', 'closing-assumptions')
  assumptions.append(el('summary', '', 'Acquisition Rates & Fees'))
  const tax = el('fieldset'), taxFields = el('div', 'calculator-fields')
  tax.append(el('legend', '', 'Transfer Tax'))
  field(taxFields, 'cityPercent', 'Philadelphia rate, %', 3.578, undefined, false, 100)
  field(taxFields, 'statePercent', 'Pennsylvania rate, %', 1, undefined, false, 100)
  const share = select('buyerShare', [{ value: '1', label: 'Buyer pays all' }, { value: '0.5', label: '50/50 with seller' }], '0.5')
  taxFields.append(label('Tax Allocation', share))
  field(taxFields, 'taxBasis', 'Taxable consideration', '', 'Blank follows the automatic buy price. Other transfers or assumed debt can change the tax basis.')
  tax.append(taxFields); source(tax, 'City + PA transfer tax', closingSources.transfer)
  const title = el('fieldset'), titleFields = el('div', 'calculator-fields')
  title.append(el('legend', '', 'Buyer-Paid Sale Title Insurance'))
  field(titleFields, 'titleQuote', 'Quoted premium override', '', 'Optional; blank follows the TIRBOP sale schedule at the automatic buy price.')
  field(titleFields, 'recording', 'Deed recording fee', 278.75, 'Cash purchase; excludes mortgage recording.')
  const premium = el('p', 'muted')
  const schedule = el('details'), rateFields = el('div', 'calculator-fields')
  schedule.append(el('summary', '', 'Edit Title Rate Schedule'))
  defaultTitleRates.forEach((rate, index) => field(rateFields, `titleRate${index}`,
    index === 0 ? 'Base premium through $30,000' : `${formatCurrency(titleBands[index - 1])} to ${Number.isFinite(titleBands[index]) ? formatCurrency(titleBands[index]) : 'above'}: per $1,000 or fraction`, rate))
  schedule.append(rateFields); title.append(titleFields, premium, schedule)
  source(title, 'TIRBOP §5.50 sale rate, effective November 1, 2026', closingSources.title)
  source(title, 'Philadelphia recording fees', closingSources.recording)
  assumptions.append(tax, title)
  const resale = el('details', 'closing-assumptions')
  resale.append(el('summary', '', 'Resale Comparison (Not The Rental Scenario)'))
  field(resale, 'selling', 'Resale-only selling costs', '', 'Commissions, resale transfer tax and exit fees; excluded from cash invested in the hold/refi scenario.')
  resale.append(resaleOutput)
  acquisition.append(fields, offerOutput, assumptions, resale)

  const refiFields = el('div', 'calculator-fields')
  field(refiFields, 'refiArv', 'Refinance ARV')
  field(refiFields, 'monthlyRent', 'Monthly rent')
  field(refiFields, 'refiCosts', 'Total refinance costs', '', 'Your lender, refi title, recording and other fees. Not the acquisition sale-rate schedule; enter 0 only if none.')
  field(refiFields, 'monthlyOperating', 'Monthly operating costs', '', 'Post-refi taxes, insurance, maintenance, capital reserves, management and HOA; exclude debt service and vacancy.')
  const refiAssumptions = el('details', 'closing-assumptions'), financing = el('div', 'calculator-fields')
  refiAssumptions.append(el('summary', '', 'Refinance & Rental Assumptions'))
  field(financing, 'ltvPercent', 'Refinance LTV, %', 75, undefined, false, 100)
  field(financing, 'aprPercent', 'Mortgage APR, %', 7.5, undefined, false, 100)
  const term = field(financing, 'termYears', 'Mortgage term, years', 30, undefined, false, 50); term.min = '1'; term.step = '1'
  field(financing, 'vacancyPercent', 'Vacancy allowance, %', 5, undefined, false, 100)
  const delay = field(financing, 'monthsUntilRefi', 'Months until refinance', 6, undefined, false, 600); delay.step = '1'
  refiAssumptions.append(financing)
  const planning = el('p', 'muted')
  rental.append(refiFields, planning, refiAssumptions, refiOutput, el('p', 'research-limits',
    'Cash acquisition: no prior loan payoff. Refi costs reduce loan proceeds once; pre-refi holding costs are already in cash invested. Pre-refi rent is excluded. Monthly cash flow assumes unchanged rent, vacancy, expenses and a fully amortizing fixed-rate loan; it excludes income tax, appreciation and sale proceeds. Recovery is projected only within the loan term. Loan proceeds and surplus cash returned are financing, not profit.'))
  columns.append(acquisition, rental)
  section.append(columns, el('p', 'research-limits', 'Illustrative estimates, not lender quotes or legal, tax or investment advice. Blank expenses leave estimates incomplete; an explicit zero means you assume no such expense. Inputs are not saved.'))
  const value = (key: string) => {
    const text = controls.get(key)!.value.trim()
    return monetary.has(key) ? parseCurrency(text) : /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text) ? Number(text) : NaN
  }
  const optional = (key: string) => controls.get(key)!.value.trim() ? value(key) : null
  const rows = (parent: HTMLElement, values: [string, string, boolean?][]) => {
    const list = el('dl', 'offer-breakdown')
    for (const [name, amount, total] of values) {
      const row = el('div', total ? 'total' : '')
      row.append(el('dt', '', titleCase(name)), el('dd', '', amount)); list.append(row)
    }
    parent.append(list)
  }
  const update = () => {
    offerOutput.replaceChildren(); resaleOutput.replaceChildren(); refiOutput.replaceChildren()
    buy.value = ''
    premium.textContent = 'Sale title premium follows the automatic buy price.'
    planning.textContent = `Illustrative, editable assumptions: ${controls.get('ltvPercent')!.value || '—'}% LTV, ${controls.get('aprPercent')!.value || '—'}% APR, ${controls.get('termYears')!.value || '—'} years, ${controls.get('vacancyPercent')!.value || '—'}% vacancy, ${controls.get('monthsUntilRefi')!.value || '—'} months to refi. Not lender quotes.`
    let acquisitionResult: ReturnType<typeof estimateOffer> | undefined
    try {
      const range = offerRange(value('arv'), value('repairs'), value('targetPercent'))
      if (!range) {
        offerOutput.append(el('p', 'calculator-unavailable', 'No viable positive offer: repairs meet or exceed the selected ARV allowance. No purchase or return is calculated.'))
      } else {
        buy.value = formatCurrency(range.maximum)
        rows(offerOutput, [['10% offer band (90–100% of ceiling)', `${formatCurrency(range.minimum)} – ${formatCurrency(range.maximum)}`, true]])
        const titleValue = optional('titleQuote') ?? titlePremium(range.maximum, defaultTitleRates.map((_, index) => value(`titleRate${index}`)))
        premium.textContent = `${controls.get('titleQuote')!.value.trim() ? 'Quoted override' : 'Schedule estimate'}: ${formatCurrency(titleValue)}. Other title/settlement services belong in other closing costs.`
        const selling = optional('selling')
        acquisitionResult = estimateOffer({
          arv: value('arv'), repairs: value('repairs'), targetPercent: value('targetPercent'),
          cityPercent: value('cityPercent'), statePercent: value('statePercent'), buyerShare: share.value === '1' ? 1 : 0.5,
          taxBasis: optional('taxBasis') ?? range.maximum, title: titleValue, recording: value('recording'),
          otherClosing: optional('otherClosing'), holding: optional('holding'), selling: selling === null || Number.isFinite(selling) ? selling : null,
        })
        const result = acquisitionResult
        rows(offerOutput, [
          ['Buyer transfer tax', formatCurrency(result.transferTax)],
          [result.closing === null ? 'Known closing fees (other costs missing)' : 'Estimated acquisition closing costs', formatCurrency(result.closing ?? result.knownClosing)],
          ['Cash invested through refi, before loan proceeds', result.cashInvested === null ? 'Incomplete expenses' : formatCurrency(result.cashInvested), true],
        ])
        if (result.cashInvested === null) offerOutput.append(el('p', 'muted', 'Complete other acquisition closing costs and pre-refi holding costs before projecting invested cash or returns.'))
        if (result.resaleProfit === null || result.roiPercent === null) resaleOutput.append(el('p', 'muted', 'Complete acquisition expenses and resale-only selling costs to estimate resale returns.'))
        else rows(resaleOutput, [['Resale profit after entered costs', formatCurrency(result.resaleProfit)], ['Resale return on total invested', `${result.roiPercent.toFixed(1)}%`]])
      }
    } catch (error) {
      offerOutput.append(el('p', 'muted', error instanceof Error ? error.message : 'Complete valid acquisition assumptions.'))
    }
    if (acquisitionResult?.cashInvested == null) {
      refiOutput.append(el('p', 'muted', 'A viable automatic offer and complete acquisition expenses are required for the refinance estimate.'))
      return
    }
    try {
      const result = estimateRefinance({
        cashInvested: acquisitionResult.cashInvested, arv: value('refiArv'), ltvPercent: value('ltvPercent'), aprPercent: value('aprPercent'),
        termYears: value('termYears'), costs: value('refiCosts'), monthlyRent: value('monthlyRent'), vacancyPercent: value('vacancyPercent'),
        monthlyOperating: value('monthlyOperating'), monthsUntilRefi: value('monthsUntilRefi'),
      })
      rows(refiOutput, [
        ['Gross refinance loan', formatCurrency(result.grossLoan)],
        ['Refinance expenses (deducted once)', formatCurrency(value('refiCosts'))],
        ['Net cash returned after refi expenses', formatCurrency(result.cashReturned)],
        ...(result.additionalRefiCash > 0 ? [['Additional cash required at refi', formatCurrency(result.additionalRefiCash)] as [string, string]] : []),
        ['Cash remaining invested', formatCurrency(result.cashRemaining), true],
        ['Surplus cash returned (not profit)', formatCurrency(result.surplusReturned)],
        ['Mortgage payment / month (principal + interest)', formatCurrency(result.payment)],
        ['Rent after vacancy / month', formatCurrency(result.effectiveRent)],
        ['Net rental cash flow / month', formatCurrency(result.monthlyCashFlow), true],
      ])
      if (result.monthsAfterRefi !== null && result.monthsFromAcquisition !== null) {
        const duration = (months: number) => `${months} months${months >= 12 ? ` (~${(months / 12).toFixed(1)} years)` : ''}`
        rows(refiOutput, [
          ['Capital recovery after refi', result.monthsAfterRefi === 0 ? 'At refinance' : duration(result.monthsAfterRefi)],
          ['Capital recovery from acquisition', duration(result.monthsFromAcquisition), true],
        ])
        if (result.monthlyCashFlow <= 0) refiOutput.append(el('p', 'calculator-unavailable', 'Loan proceeds recover the initial capital, but ongoing rental cash flow is zero or negative. This is not a profitable-rental claim.'))
      } else refiOutput.append(el('p', 'calculator-unavailable', result.recovery === 'no-positive-cash-flow'
        ? 'No rental capital-recovery timeline: monthly cash flow is zero or negative. Future sale or appreciation is not assumed.'
        : `Capital recovery is beyond the ${value('termYears')}-year loan term. No recovery date is projected beyond that modeling horizon.`))
    } catch (error) {
      refiOutput.append(el('p', 'muted', error instanceof Error ? error.message : 'Complete valid refinance assumptions.'))
    }
  }
  controls.forEach(control => control.addEventListener('input', update))
  share.addEventListener('change', update)
  update()
  return section
}
