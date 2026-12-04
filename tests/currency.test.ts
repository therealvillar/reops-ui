import test from 'node:test'
import assert from 'node:assert/strict'
import { displayMoneyField, formatCurrency, formatCurrencyInput, isMoneyField, parseCurrency } from '../shared/currency'
import { displayValue, matchesAttribute } from '../src/utils'
import { attributes } from '../worker/validation'

test('strict currency entry accepts grouped dollars and decimal k shorthand without truncation', () => {
  for (const [text, value] of [['10k', 10000], ['1.5K', 1500], ['$ 1,000.50', 1000.5], ['1.001k', 1001],
    ['1.00001K', 1000.01], ['.5k', 500], ['  $100,000  ', 100000], ['0', 0], ['278.75', 278.75]] as const) {
    assert.equal(parseCurrency(text), value, text)
  }
  for (const text of ['', ' ', '10kk', '10k extra', '$1,00', '1,0000', '1 000', '12oops', '100.', '1..5',
    '$$10', '10$', 'Infinity', 'NaN', '1e3', '+100', '-1', '$-1', '999999999999999999999']) {
    assert.ok(Number.isNaN(parseCurrency(text)), text)
  }
  assert.equal(parseCurrency('-$1,234.56', true), -1234.56)
})

test('money display and editing round-trip to numeric payloads without dropping cents or stored precision', () => {
  assert.equal(formatCurrency(100000), '$100,000')
  assert.equal(formatCurrency(278.75), '$278.75')
  assert.equal(formatCurrency(1000.5), '$1,000.50')
  assert.equal(formatCurrencyInput('1.5k'), '$1,500')
  assert.equal(formatCurrencyInput('1,50'), '1,50')
  for (const amount of [0, 0.01, 100000, 123456.78, 1234.56789, 999999999.99]) {
    const payload = attributes(JSON.parse(JSON.stringify({ Budget: parseCurrency(formatCurrency(amount)) })))
    assert.equal(payload.Budget, amount)
    assert.equal(typeof payload.Budget, 'number')
  }
})

test('research and portfolio money fields format without turning account IDs, years or rates into money', () => {
  for (const key of ['sale_price', 'market_value', 'total_consideration', 'taxable_land', 'assessedValue', 'attributes.Budget', 'Last sold price', 'OPA assessment']) {
    assert.equal(displayMoneyField(123456.78, key), '$123,456.78', key)
  }
  for (const key of ['parcel_number', 'year_built', 'total_area', 'frontage', 'loanRate', 'sale_date', 'Permits summary', 'Tax ID', 'Repair days']) {
    assert.equal(isMoneyField(key), false, key)
    assert.equal(displayMoneyField(1234, key), '1234', key)
  }
  assert.equal(displayMoneyField('not published', 'market_value'), 'not published')
  assert.equal(displayMoneyField(null, 'market_value'), 'Not reported')
  assert.equal(displayValue(100000, 'attributes.Budget'), '$100,000')
  assert.equal(matchesAttribute({ Budget: 100000 }, 'Budget', '>= $100,000'), true)
  assert.equal(matchesAttribute({ Budget: 100000 }, 'Budget', '< 101k'), true)
  assert.equal(matchesAttribute({ Budget: 100000 }, 'Budget', '= 100kgarbage'), false)
})
