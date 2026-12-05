import { orderedResearchColumns, researchFields, researchLabels, type ResearchKind } from '../shared/research-data'
import type { AreaSource } from '../shared/types'
import { announce, button, el, errorMessage, titleCase } from './dom'
import { displayMoneyField } from '../shared/currency'

export function researchTable(source: AreaSource, saved: string[] | undefined, save: (kind: ResearchKind, columns: string[]) => Promise<void>): HTMLElement {
  const details = el('details', 'record-source')
  details.append(el('summary', '', titleCase(`${source.kind ? researchLabels[source.kind] : source.name.replace('Philadelphia ', '')} · ${source.status === 'ok' ? `${source.records.length}${source.limited ? '+' : ''}` : source.status}`)),
    el('p', 'muted', source.message))
  const link = el('a', 'research-source-link', 'Open official source')
  link.href = source.url; link.target = '_blank'; link.rel = 'noopener noreferrer'
  details.append(link)
  if (!source.records.length) return details
  if (!source.kind) {
    const scroller = el('div', 'table-scroll'), table = el('table', 'property-table')
    const columns = [...new Set(source.records.flatMap(record => Object.keys(record)))]
    const head = el('thead'), heading = el('tr'), body = el('tbody')
    for (const column of columns) { const cell = el('th', '', titleCase(column.replaceAll('_', ' '))); cell.scope = 'col'; heading.append(cell) }
    head.append(heading)
    for (const record of source.records) {
      const row = el('tr')
      for (const column of columns) row.append(el('td', '', displayMoneyField(record[column], column)))
      body.append(row)
    }
    table.append(head, body); scroller.append(table); details.append(scroller)
    return details
  }
  const kind = source.kind
  let columns = orderedResearchColumns(kind, saved)
  const order = el('details', 'column-order')
  order.append(el('summary', '', 'Reorder Columns'))
  const items = el('div', 'column-order-list')
  const feedback = el('p', 'muted'); feedback.setAttribute('role', 'status')
  const scroller = el('div', 'table-scroll')
  scroller.tabIndex = 0; scroller.setAttribute('aria-label', `${source.name} table; scroll horizontally for more fields`)
  const draw = (focus?: string) => {
    items.replaceChildren()
    for (const [index, column] of columns.entries()) {
      const row = el('div', 'column-order-item')
      row.append(el('span', '', researchFields[kind][column]))
      for (const [direction, offset] of [['Move earlier', -1], ['Move later', 1]] as const) {
        const control = button(offset === -1 ? '↑' : '↓', () => {
          const next = index + offset
          ;[columns[index], columns[next]] = [columns[next], columns[index]]
          draw(`${column}:${direction}`); feedback.textContent = 'Order changed. Save it as your default.'
        }, 'button small')
        control.disabled = index + offset < 0 || index + offset >= columns.length
        control.setAttribute('aria-label', `${direction}: ${researchFields[kind][column]}`)
        control.dataset.orderControl = `${column}:${direction}`
        row.append(control)
      }
      items.append(row)
    }
    const table = el('table', 'property-table research-table')
    table.append(el('caption', 'sr-only', `${source.scope === 'subject' ? 'Subject history' : 'Nearby records'}: ${source.name}`))
    const head = el('thead'), heading = el('tr')
    for (const column of columns) { const cell = el('th', '', titleCase(researchFields[kind][column])); cell.scope = 'col'; heading.append(cell) }
    head.append(heading)
    const body = el('tbody')
    for (const record of source.records) {
      const row = el('tr')
      for (const column of columns) {
        const value = record[column]
        const contactNumber = /^ownercontact([12])mailingaddress$/.exec(column)?.[1]
        const display = contactNumber ? [value, record[`ownercontact${contactNumber}city`], record[`ownercontact${contactNumber}state`], record[`ownercontact${contactNumber}zippostalcode`]].filter(Boolean).join(', ')
          : displayMoneyField(value, column)
        row.append(el('td', '', display || 'Not reported'))
      }
      body.append(row)
    }
    table.append(head, body); scroller.replaceChildren(table)
    if (focus) {
      const control = [...items.querySelectorAll<HTMLButtonElement>('button')].find(item => item.dataset.orderControl === focus)
      const focusable = control?.disabled ? control.parentElement?.querySelector<HTMLButtonElement>('button:not(:disabled)') : control
      focusable?.focus()
    }
  }
  const saveButton = button('Save Column Order As Default', async () => {
    saveButton.disabled = true
    try { await save(kind, [...columns]); feedback.textContent = 'Default column order saved to your account.'; announce(feedback.textContent) }
    catch (error) { feedback.textContent = `Could not save column order: ${errorMessage(error)}` }
    finally { saveButton.disabled = false }
  }, 'button small')
  order.append(items, saveButton, feedback); details.append(order, scroller); draw()
  return details
}
