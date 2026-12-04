import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activityCount, numericStat, offerBudget } from '../src/research-utils'
import type { AreaSource } from '../shared/types'

test('activity counts distinguish unavailable feeds from zero and label capped samples', () => {
  const source: AreaSource = { name: 'Permits', url: 'https://metadata.phila.gov', status: 'ok', records: [], message: '', limited: false }
  assert.equal(activityCount(source), '0')
  assert.equal(activityCount({ ...source, status: 'unavailable' }), 'Not available')
  assert.equal(activityCount({ ...source, records: Array(25).fill({}), limited: true }), '25+')
})

test('offer worksheet subtracts all assumptions without inventing or clamping a positive price', () => {
  assert.equal(offerBudget(300000, 50000, 30000, 40000), 180000)
  assert.equal(offerBudget(50000, 60000, 10000, 10000), -30000)
  for (const invalid of [NaN, Infinity, -1]) assert.equal(offerBudget(300000, invalid, 0, 0), null)
  assert.equal(offerBudget(0, 0, 0, 0), null)
})

test('missing and nonnumeric subject values are not treated as zero assessments', () => {
  for (const value of [null, undefined, '', 'unknown', '100000', NaN, -1]) assert.equal(numericStat(value), null)
  assert.equal(numericStat(0), 0)
  assert.equal(numericStat(236240), 236240)
})
