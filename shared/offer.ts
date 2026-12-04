export const closingSources = {
  asOf: '2026-12-04',
  transfer: 'https://www.phila.gov/services/payments-assistance-taxes/taxes/property-and-real-estate-taxes/realty-transfer-tax/',
  title: 'https://patitleratingbureau.org/wp-content/uploads/2026/11/TIRBOP-Rate-Manual-FINAL-APPROVED-11-01-26-4932-5924-1403-v1.pdf',
  recording: 'https://www.phila.gov/departments/department-of-records/document-recording-and-service-fees/',
}
export const titleBands = [30000, 45000, 100000, 500000, 1000000, 2000000, 7000000, 30000000, Infinity]
export const defaultTitleRates = [569, 7.41, 6.27, 5.70, 4.56, 3.42, 2.28, 1.71, 1.42]
const cents = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
const nonnegative = (values: number[]) => values.every(value => Number.isFinite(value) && value >= 0)

export function titlePremium(amount: number, rates = defaultTitleRates): number {
  if (!nonnegative([amount, ...rates]) || rates.length !== titleBands.length) throw new Error('Enter nonnegative title amounts and all nine rates.')
  let total = rates[0]
  for (let i = 1; i < titleBands.length && amount > titleBands[i - 1]; i++) {
    total += Math.ceil((Math.min(amount, titleBands[i]) - titleBands[i - 1]) / 1000) * rates[i]
  }
  return cents(total)
}

export interface OfferInputs {
  arv: number; repairs: number; targetPercent: number; buy: number
  cityPercent: number; statePercent: number; buyerShare: 0.5 | 1
  taxBasis: number; title: number; recording: number; holding: number; selling: number
}

export function estimateOffer(input: OfferInputs) {
  if (!nonnegative(Object.values(input)) || input.arv <= 0 || input.buy <= 0 ||
      input.targetPercent > 100 || input.cityPercent > 100 || input.statePercent > 100 ||
      ![0.5, 1].includes(input.buyerShare)) throw new Error('Enter positive ARV and buy price, nonnegative costs, and percentages from 0 to 100.')
  const mao = cents(input.arv * input.targetPercent / 100 - input.repairs)
  const transferTax = cents(input.taxBasis * (input.cityPercent + input.statePercent) / 100 * input.buyerShare)
  const closing = cents(transferTax + input.title + input.recording)
  const totalInvested = cents(input.buy + input.repairs + closing + input.holding + input.selling)
  const resaleProfit = cents(input.arv - totalInvested)
  return { mao, transferTax, closing, totalInvested, resaleProfit,
    wholesaleSpread: cents(mao - input.buy - closing),
    roiPercent: resaleProfit / totalInvested * 100 }
}
