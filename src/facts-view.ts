import { el } from './dom'
import type { FactGroup } from './property-facts'

export function factsView(groups: FactGroup[]): HTMLElement {
  const wrapper = el('div', 'property-facts')
  for (const group of groups) {
    const section = el('section', 'fact-group'), list = el('dl', 'research-facts')
    for (const row of group.rows) {
      const item = el('div', row.value.length > 24 ? 'full-width' : '')
      item.append(el('dt', '', row.label), el('dd', '', row.value))
      list.append(item)
    }
    section.append(el('h4', '', group.title), list)
    wrapper.append(section)
  }
  return wrapper
}
