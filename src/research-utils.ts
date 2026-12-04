import type { AreaSource } from '../shared/types'

export function activityCount(source: AreaSource): string {
  return source.status !== 'ok' ? 'Not available' : `${source.records.length}${source.limited ? '+' : ''}`
}

export function offerBudget(value: number, repairs: number, costs: number, profit: number): number | null {
  if (![value, repairs, costs, profit].every(n => Number.isFinite(n) && n >= 0) || value === 0) return null
  return value - repairs - costs - profit
}

export function numericStat(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}
