export const maximumMoney = Number.MAX_SAFE_INTEGER / 100
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 20 })
const fractionalDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 20 })

export function parseCurrency(text: string, allowNegative = false): number {
  const match = /^(-)?\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(k)?$/i.exec(text.trim())
  if (!match || (match[1] && !allowNegative)) return NaN
  const [whole, fraction = ''] = match[2].replaceAll(',', '').split('.')
  const shift = match[3] ? 3 : 0
  const expanded = `${whole || '0'}${fraction.padEnd(shift, '0').slice(0, shift)}.${fraction.slice(shift) || '0'}`
  const value = Number(expanded) * (match[1] ? -1 : 1)
  return Number.isFinite(value) && Math.abs(value) <= maximumMoney ? value : NaN
}

export function formatCurrency(value: number): string {
  if (!Number.isFinite(value)) throw new Error('Cannot display an invalid monetary amount.')
  return (Number.isInteger(value) ? dollars : fractionalDollars).format(Object.is(value, -0) ? 0 : value)
}

export function formatCurrencyInput(value: string): string {
  const parsed = parseCurrency(value)
  return Number.isFinite(parsed) ? formatCurrency(parsed) : value
}

export function isMoneyField(field: string): boolean {
  const name = field.replace(/^attributes\./, '').replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ').trim().toLowerCase()
  if (/\b(date|years?|months?|days?|term|status|type|notes?|summary|count|id|account|number|percent|percentage|rate|ratio|address(?:es)?|zip|postal)\b/.test(name)) return false
  return /\b(price|budget|rent|costs?|premium|consideration|arv|tax|taxes|insurance|income|profit|investment|payment|payoff|equity|rehab|repairs)\b/.test(name) ||
    ['market value', 'assessed value', 'land value', 'improvement value', 'taxable land', 'taxable building', 'opa assessment', 'assessment', 'repairs', 'loan amount', 'loan balance'].includes(name)
}

export function displayMoneyField(value: unknown, field: string, missing = 'Not reported'): string {
  if (value == null || value === '') return missing
  if (isMoneyField(field)) {
    const amount = typeof value === 'number' ? value : typeof value === 'string' ? parseCurrency(value, true) : NaN
    if (Number.isFinite(amount)) return formatCurrency(amount)
  }
  return String(value)
}
