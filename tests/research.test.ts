import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activityCount, formatCurrencyInput, median, numericStat, offerBreakdown, offerBudget, parseCurrency, sourceInsights } from '../src/research-utils'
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

test('transfer summaries describe the document mix; deed prices come only from the deed sample and stay labeled unverified', () => {
  const transfers: AreaSource = { name: 'Philadelphia realty transfers', url: 'https://phl.carto.com', status: 'ok', message: '', limited: true, dateField: 'recording_date', records: [
    { document_type: 'DEED', total_consideration: 200000, recording_date: '2025-01-02T00:00:00Z' },
    { document_type: 'MORTGAGE', total_consideration: 900000, recording_date: '2026-05-01T00:00:00Z' },
    { document_type: 'POWER OF ATTORNEY', recording_date: '2025-03-01T00:00:00Z' },
  ] }
  const mix = sourceInsights(transfers)
  assert.equal(mix[0].value, '1 deed · 1 mortgage/financing · 1 other')
  assert.ok(!mix.some(i => i.label.startsWith('Median')))
  assert.equal(mix.find(i => i.label === 'Most recent')?.value, '2026-05-01')
  const deeds: AreaSource = { ...transfers, name: 'Philadelphia recorded deeds', records: [
    { document_type: 'DEED', total_consideration: 200000, recording_date: '2025-01-02T00:00:00Z' },
    { document_type: "SHERIFF'S DEED", total_consideration: 100000, recording_date: '2026-03-04T00:00:00Z' },
    { document_type: 'DEED', total_consideration: 1, recording_date: '2025-06-01T00:00:00Z' },
  ] }
  assert.deepEqual(sourceInsights(deeds)[0], { label: 'Median recorded deed consideration', value: '$150,000', note: 'Range $100,000–$200,000 · 2 records · nearest priced deeds, unverified, not comps; under $1,000 excluded' })
})

test('violation and permit summaries split open from closed without counting missing statuses', () => {
  const violations: AreaSource = { name: 'Philadelphia violations', url: '', status: 'ok', message: '', limited: false, records: [
    { casestatus: 'IN VIOLATION', violationcodetitle: 'VACANT LOT' }, { casestatus: 'CLOSED' }, { casestatus: null },
  ] }
  assert.deepEqual(sourceInsights(violations)[0], { label: 'Open vs Closed', value: '1 open · 1 closed', note: '1 without a status' })
  const permits: AreaSource = { name: 'Philadelphia permits', url: '', status: 'ok', message: '', limited: false, records: [
    { typeofwork: 'ALTERATION', status: 'Issued' }, { typeofwork: 'ALTERATION', status: 'COMPLETED' }, { typeofwork: 'NEW CONSTRUCTION', status: 'Expired' },
  ] }
  const permitInsights = sourceInsights(permits)
  assert.equal(permitInsights[0].value, 'Alteration (2), New Construction (1)')
  assert.equal(permitInsights[1].value, '1 active · 2 closed or expired')
  assert.equal(sourceInsights({ ...permits, status: 'unavailable' }).length, 0)
})

test('median handles even samples and currency inputs reject non-amounts', () => {
  assert.equal(median([3, 1, 4, 2]), 2.5)
  assert.equal(median([]), null)
  assert.equal(parseCurrency('$300,000'), 300000)
  for (const bad of ['-5', '3e5', 'abc', '']) assert.ok(Number.isNaN(parseCurrency(bad)))
  assert.equal(formatCurrencyInput('300000'), '$300,000')
  assert.equal(offerBreakdown(300000, 50000, 30000, 40000)?.at(-1)?.value, 180000)
})
