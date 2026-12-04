import test from 'node:test'
import assert from 'node:assert/strict'
import { estimateOffer, estimateRefinance, offerRange, titlePremium } from '../shared/offer'

test('TIRBOP sale tiers round each $1,000 or fraction and support editable rates', () => {
  assert.equal(titlePremium(30000), 569)
  assert.equal(titlePremium(30000.01), 576.41)
  assert.equal(titlePremium(45000), 680.15)
  assert.equal(titlePremium(100000), 1025)
  assert.equal(titlePremium(300000), 2165)
  assert.equal(titlePremium(500000), 3305)
  assert.equal(titlePremium(1000000), 5585)
  assert.equal(titlePremium(30001, [500, 8, 6, 5, 4, 3, 2, 1, 1]), 508)
  assert.throws(() => titlePremium(NaN))
})

const acquisition = { arv: 300000, repairs: 40000, targetPercent: 65, cityPercent: 3.578, statePercent: 1,
  buyerShare: 0.5 as const, taxBasis: 155000, title: titlePremium(155000), recording: 278.75, otherClosing: 0, holding: 3000, selling: 18000 }

test('automatic MAO, conservative 10% band, independent tax basis and buyer allocation', () => {
  const input = acquisition
  const result = estimateOffer(input)
  assert.equal(result.buy, 155000)
  assert.equal(result.mao, 155000)
  assert.equal(result.offerLow, 139500)
  assert.equal(result.transferTax, 3547.95)
  assert.equal(result.closing, 5165.2)
  assert.equal(result.cashInvested, 203165.2)
  assert.equal(result.totalInvested, 221165.2)
  assert.equal(result.resaleProfit, 78834.8)
  assert.equal(estimateOffer({ ...input, buyerShare: 1 }).transferTax, 7095.9)
  assert.equal(estimateOffer({ ...input, taxBasis: 150000 }).transferTax, 3433.5)
  assert.equal(estimateOffer({ ...input, repairs: 50000 }).buy, 145000)
  assert.equal(offerRange(300000, 195000, 65), null)
  assert.equal(offerRange(300000, 250000, 65), null)
  assert.equal(offerRange(100.03, 0.02, 65)?.maximum, 64.99)
  assert.deepEqual(offerRange(100, 0, 29), { maximum: 29, minimum: 26.1 })
  assert.deepEqual(offerRange(1.15, 0, 100), { maximum: 1.15, minimum: 1.04 })
  assert.deepEqual(offerRange(62.9, 0, 100), { maximum: 62.9, minimum: 56.61 })
  assert.equal(offerRange(1e-7, 0, 65), null)
  assert.throws(() => estimateOffer({ ...input, repairs: 250000 }), /No positive offer/)
  assert.throws(() => estimateOffer({ ...input, targetPercent: 101 }))
  assert.throws(() => estimateOffer({ ...input, recording: -1 }))
  assert.throws(() => estimateOffer({ ...input, arv: 0 }))
})

test('unknown expenses stay incomplete, and resale-only costs never change hold/refi capital', () => {
  assert.equal(estimateOffer({ ...acquisition, otherClosing: null }).closing, null)
  assert.equal(estimateOffer({ ...acquisition, holding: null }).cashInvested, null)
  assert.equal(estimateOffer({ ...acquisition, selling: null }).resaleProfit, null)
  assert.equal(estimateOffer({ ...acquisition, selling: null }).cashInvested, 203165.2)
  assert.equal(estimateOffer({ ...acquisition, selling: 90000 }).cashInvested, 203165.2)
  assert.equal(estimateOffer({ ...acquisition, otherClosing: 800 }).cashInvested, 203965.2)
})

const refinance = { cashInvested: 210000, arv: 250000, ltvPercent: 75, aprPercent: 0, termYears: 30,
  costs: 5000, monthlyRent: 2000, vacancyPercent: 5, monthlyOperating: 500, monthsUntilRefi: 6 }

test('cash refinance deducts fees once, calculates zero-interest debt service and adds the refi delay to cash recovery', () => {
  const result = estimateRefinance(refinance)
  assert.equal(result.grossLoan, 187500)
  assert.equal(result.cashReturned, 182500)
  assert.equal(result.cashRemaining, 27500)
  assert.equal(result.surplusReturned, 0)
  assert.equal(result.payment, 520.83)
  assert.equal(result.effectiveRent, 1900)
  assert.equal(result.monthlyCashFlow, 879.17)
  assert.equal(result.monthsAfterRefi, 32)
  assert.equal(result.monthsFromAcquisition, 38)
  assert.equal(estimateRefinance({ ...refinance, monthsUntilRefi: 12 }).monthsFromAcquisition, 44)
  assert.equal(estimateRefinance({ ...refinance, costs: 6000 }).cashRemaining, 28500)
  assert.equal(estimateRefinance({ ...refinance, cashInvested: 182502.1, monthlyRent: 1021.53, vacancyPercent: 0 }).monthsAfterRefi, 3)
})

test('amortizing loan payments and fully recovered capital keep surplus separate from profit', () => {
  const result = estimateRefinance({ ...refinance, arv: 300000, aprPercent: 7.5 })
  assert.equal(result.grossLoan, 225000)
  assert.equal(result.payment, 1573.23)
  assert.equal(result.cashRemaining, 0)
  assert.equal(result.surplusReturned, 10000)
  assert.equal(result.monthlyCashFlow, -173.23)
  assert.equal(result.recovery, 'at-refinance')
  assert.equal(result.monthsAfterRefi, 0)
  assert.equal(result.monthsFromAcquisition, 6)
  assert.equal(estimateRefinance({ ...refinance, cashInvested: 182500 }).surplusReturned, 0)
})

test('refi expenses above proceeds require additional cash rather than fictitious cash returned', () => {
  const result = estimateRefinance({ ...refinance, costs: 200000 })
  assert.equal(result.cashReturned, 0)
  assert.equal(result.additionalRefiCash, 12500)
  assert.equal(result.cashRemaining, 222500)
})

test('nonpositive and extremely small cash flow produce no invented or unbounded payback date', () => {
  for (const monthlyOperating of [1379.17, 1500, 3000]) {
    const result = estimateRefinance({ ...refinance, monthlyOperating })
    assert.equal(result.recovery, 'no-positive-cash-flow')
    assert.equal(result.monthsAfterRefi, null)
    assert.equal(result.monthsFromAcquisition, null)
  }
  const slow = estimateRefinance({ ...refinance, monthlyOperating: 1379.16 })
  assert.equal(slow.monthlyCashFlow, 0.01)
  assert.equal(slow.recovery, 'beyond-term')
  assert.equal(slow.monthsAfterRefi, null)
  assert.equal(slow.monthsFromAcquisition, null)
})

test('incomplete, negative and invalid finance inputs reject without NaN or Infinity results', () => {
  for (const change of [{ arv: NaN }, { costs: NaN }, { monthlyOperating: NaN }, { monthlyRent: Infinity }, { costs: -1 },
    { ltvPercent: 101 }, { ltvPercent: 0 }, { aprPercent: -1 }, { termYears: 0 }, { termYears: 30.5 },
    { monthsUntilRefi: -1 }, { monthsUntilRefi: 1.5 }, { vacancyPercent: 101 }]) {
    assert.throws(() => estimateRefinance({ ...refinance, ...change }))
  }
  assert.equal(estimateRefinance({ ...refinance, monthlyRent: 0 }).recovery, 'no-positive-cash-flow')
})
