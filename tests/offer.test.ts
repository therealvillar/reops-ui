import test from 'node:test'
import assert from 'node:assert/strict'
import { estimateOffer, titlePremium } from '../shared/offer'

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

test('MAO and cash-closing return use independent tax basis and buyer allocation', () => {
  const input = { arv: 300000, repairs: 40000, targetPercent: 65, buy: 120000, cityPercent: 3.578, statePercent: 1,
    buyerShare: 0.5 as const, taxBasis: 120000, title: titlePremium(120000), recording: 278.75, holding: 3000, selling: 18000 }
  const result = estimateOffer(input)
  assert.equal(result.mao, 155000)
  assert.equal(result.transferTax, 2746.8)
  assert.equal(result.closing, 4164.55)
  assert.equal(result.wholesaleSpread, 30835.45)
  assert.equal(result.resaleProfit, 114835.45)
  assert.equal(estimateOffer({ ...input, buyerShare: 1 }).transferTax, 5493.6)
  assert.equal(estimateOffer({ ...input, taxBasis: 150000 }).transferTax, 3433.5)
  assert.equal(estimateOffer({ ...input, repairs: 250000 }).mao, -55000)
  assert.throws(() => estimateOffer({ ...input, targetPercent: 101 }))
  assert.throws(() => estimateOffer({ ...input, recording: -1 }))
  assert.throws(() => estimateOffer({ ...input, buy: 0 }))
})
