import { maximumMoney } from './currency'

export const closingSources = {
  asOf: '2026-12-04',
  transfer: 'https://www.phila.gov/services/payments-assistance-taxes/taxes/property-and-real-estate-taxes/realty-transfer-tax/',
  title: 'https://patitleratingbureau.org/wp-content/uploads/2026/11/TIRBOP-Rate-Manual-FINAL-APPROVED-11-01-26-4932-5924-1403-v1.pdf',
  recording: 'https://www.phila.gov/departments/department-of-records/document-recording-and-service-fees/',
}
export const titleBands = [30000, 45000, 100000, 500000, 1000000, 2000000, 7000000, 30000000, Infinity]
export const defaultTitleRates = [569, 7.41, 6.27, 5.70, 4.56, 3.42, 2.28, 1.71, 1.42]
const cents = (value: number) => {
  if (!Number.isFinite(value) || Math.abs(value) > maximumMoney) throw new Error('Amounts exceed the supported monetary precision.')
  return Math.round((value + Number.EPSILON) * 100) / 100
}
const nonnegative = (values: number[]) => values.every(value => Number.isFinite(value) && value >= 0 && value <= maximumMoney)
const decimal = (value: number) => {
  const [mantissa, exponent = '0'] = String(value).split('e')
  const places = (mantissa.split('.')[1]?.length ?? 0) - Number(exponent)
  return { units: BigInt(mantissa.replace('.', '')) * 10n ** BigInt(Math.max(0, -places)), places: Math.max(0, places) }
}

export function titlePremium(amount: number, rates = defaultTitleRates): number {
  if (!nonnegative([amount, ...rates]) || rates.length !== titleBands.length) throw new Error('Enter nonnegative title amounts and all nine rates.')
  let total = rates[0]
  for (let i = 1; i < titleBands.length && amount > titleBands[i - 1]; i++) {
    total += Math.ceil((Math.min(amount, titleBands[i]) - titleBands[i - 1]) / 1000) * rates[i]
  }
  return cents(total)
}

export interface OfferInputs {
  arv: number; repairs: number; targetPercent: number
  cityPercent: number; statePercent: number; buyerShare: 0.5 | 1
  taxBasis: number; title: number; recording: number
  otherClosing: number | null; holding: number | null; selling: number | null
}

export function offerRange(arv: number, repairs: number, targetPercent: number) {
  if (!nonnegative([arv, repairs, targetPercent]) || arv <= 0 || targetPercent > 100) throw new Error('Enter a positive ARV, nonnegative repairs, and a target percentage from 0 to 100.')
  // Decimal arithmetic keeps binary rounding from moving an exact cent across the offer ceiling.
  const a = decimal(arv), r = decimal(repairs), p = decimal(targetPercent)
  const places = Math.max(a.places + p.places, r.places)
  const ceiling = (a.units * p.units * 10n ** BigInt(places - a.places - p.places) -
    r.units * 100n * 10n ** BigInt(places - r.places)) / 10n ** BigInt(places)
  if (ceiling <= 0n) return null
  return { maximum: Number(ceiling) / 100, minimum: Number((ceiling * 9n + 9n) / 10n) / 100 }
}

export function estimateOffer(input: OfferInputs) {
  const range = offerRange(input.arv, input.repairs, input.targetPercent)
  if (!range) throw new Error('No positive offer is available: repairs meet or exceed the selected ARV allowance.')
  if (!nonnegative([input.cityPercent, input.statePercent, input.taxBasis, input.title, input.recording,
    ...[input.otherClosing, input.holding, input.selling].filter((value): value is number => value !== null)]) ||
      input.cityPercent > 100 || input.statePercent > 100 || ![0.5, 1].includes(input.buyerShare)) {
    throw new Error('Enter nonnegative acquisition costs and valid transfer-tax percentages.')
  }
  const buy = range.maximum
  const transferTax = cents(input.taxBasis * (input.cityPercent + input.statePercent) / 100 * input.buyerShare)
  const knownClosing = cents(transferTax + input.title + input.recording)
  const closing = input.otherClosing === null ? null : cents(knownClosing + input.otherClosing)
  const cashInvested = closing === null || input.holding === null ? null : cents(buy + input.repairs + closing + input.holding)
  const totalInvested = cashInvested === null || input.selling === null ? null : cents(cashInvested + input.selling)
  const resaleProfit = totalInvested === null ? null : cents(input.arv - totalInvested)
  return { mao: buy, buy, offerLow: range.minimum, transferTax, knownClosing, closing, cashInvested, totalInvested, resaleProfit,
    roiPercent: resaleProfit === null || totalInvested === null ? null : resaleProfit / totalInvested * 100 }
}

export interface RefinanceInputs {
  cashInvested: number; arv: number; ltvPercent: number; aprPercent: number; termYears: number
  costs: number; monthlyRent: number; vacancyPercent: number; monthlyOperating: number; monthsUntilRefi: number
}

export function estimateRefinance(input: RefinanceInputs) {
  if (!nonnegative(Object.values(input)) || input.cashInvested <= 0 || input.arv <= 0 ||
      input.ltvPercent <= 0 || input.ltvPercent > 100 || input.aprPercent > 100 || input.vacancyPercent > 100 ||
      !Number.isInteger(input.termYears) || input.termYears < 1 || input.termYears > 50 ||
      !Number.isSafeInteger(input.monthsUntilRefi) || input.monthsUntilRefi > 600) {
    throw new Error('Complete the refinance assumptions: positive value and LTV (up to 100%), nonnegative amounts/rates, a 1–50 year term, and 0–600 whole months to refinance.')
  }
  const percentageAmount = (amount: number, percent: number, complement = false) => {
    const a = decimal(amount), p = decimal(percent)
    const scale = 10n ** BigInt(a.places + p.places)
    const units = complement ? 100n * 10n ** BigInt(p.places) - p.units : p.units
    return Number((2n * a.units * units + scale) / (2n * scale)) / 100
  }
  const grossLoan = percentageAmount(input.arv, input.ltvPercent)
  if (grossLoan <= 0) throw new Error('The assumed refinance does not produce a positive loan.')
  const netProceeds = cents(grossLoan - input.costs)
  const cashRemaining = cents(Math.max(0, input.cashInvested - netProceeds))
  const surplusReturned = cents(Math.max(0, netProceeds - input.cashInvested))
  const termMonths = input.termYears * 12, rate = input.aprPercent / 1200
  const payment = cents(rate === 0 ? grossLoan / termMonths : grossLoan * rate / -Math.expm1(-termMonths * Math.log1p(rate)))
  const effectiveRent = percentageAmount(input.monthlyRent, input.vacancyPercent, true)
  const monthlyCashFlow = cents(effectiveRent - input.monthlyOperating - payment)
  const paybackMonths = monthlyCashFlow > 0 ? Math.ceil(Math.round(cashRemaining * 100) / Math.round(monthlyCashFlow * 100)) : null
  const recovery = cashRemaining === 0 ? 'at-refinance' : paybackMonths === null ? 'no-positive-cash-flow'
    : paybackMonths > termMonths ? 'beyond-term' : 'projected'
  const monthsAfterRefi = recovery === 'at-refinance' ? 0 : recovery === 'projected' ? paybackMonths : null
  return { grossLoan, netProceeds, cashReturned: Math.max(0, netProceeds), additionalRefiCash: Math.max(0, -netProceeds),
    cashRemaining, surplusReturned, payment, effectiveRent, monthlyCashFlow, recovery, monthsAfterRefi,
    monthsFromAcquisition: monthsAfterRefi === null ? null : input.monthsUntilRefi + monthsAfterRefi }
}
