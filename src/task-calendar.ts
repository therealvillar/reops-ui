import { button, el, input, label } from './dom'

const dateKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

export function taskInstant(date: string, time: string, now = Date.now()): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (time && !/^\d{2}:\d{2}$/.test(time))) throw new Error('Choose a date and a valid time.')
  const wall = `${date}T${time || '09:00'}`, value = new Date(wall)
  const matches = (candidate: Date) => `${dateKey(candidate)}T${String(candidate.getHours()).padStart(2, '0')}:${String(candidate.getMinutes()).padStart(2, '0')}` === wall
  if (!Number.isFinite(value.getTime()) || !matches(value)) throw new Error('This local date or time does not exist. Choose another time.')
  if ([-120, -90, -60, -30, 30, 60, 90, 120].some(minutes => matches(new Date(value.getTime() + minutes * 60000)))) {
    throw new Error('This time occurs twice during a daylight-saving change. Choose another time, or use the dossier reminder editor with an explicit UTC offset.')
  }
  if (value.getTime() <= now) throw new Error('Choose a future date or time. A blank time uses 9:00 AM.')
  return value.toISOString()
}

export function taskCalendar(): { node: HTMLElement; date: HTMLInputElement } {
  const node = el('div', 'task-calendar'), date = input('taskDate', '', 'date')
  date.required = true
  const today = new Date()
  date.min = dateKey(today)
  let month = new Date(today.getFullYear(), today.getMonth(), 1)
  const header = el('div', 'calendar-heading'), grid = el('div', 'calendar-days')
  grid.setAttribute('role', 'group'); grid.setAttribute('aria-label', 'Choose a follow-up date')
  const monthLabel = el('strong')
  const previous = button('‹', () => { month = new Date(month.getFullYear(), month.getMonth() - 1, 1); render() }, 'icon-button')
  previous.setAttribute('aria-label', 'Previous Month')
  const next = button('›', () => { month = new Date(month.getFullYear(), month.getMonth() + 1, 1); render() }, 'icon-button')
  next.setAttribute('aria-label', 'Next Month')
  header.append(previous, monthLabel, next)
  const render = () => {
    monthLabel.textContent = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(month)
    previous.disabled = month.getFullYear() === today.getFullYear() && month.getMonth() === today.getMonth()
    grid.replaceChildren()
    for (const day of ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']) grid.append(el('span', 'calendar-weekday', day))
    for (let offset = 0; offset < month.getDay(); offset++) grid.append(el('span'))
    const last = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()
    for (let day = 1; day <= last; day++) {
      const value = new Date(month.getFullYear(), month.getMonth(), day), key = dateKey(value)
      const control = button(String(day), () => {
        date.value = key; render()
        grid.querySelector<HTMLButtonElement>(`[data-date="${key}"]`)?.focus()
        date.dispatchEvent(new Event('change', { bubbles: true }))
      }, 'calendar-day')
      control.dataset.date = key
      control.disabled = key < date.min
      control.setAttribute('aria-label', new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(value))
      control.setAttribute('aria-pressed', String(date.value === key))
      if (key === date.min) control.setAttribute('aria-current', 'date')
      grid.append(control)
    }
  }
  date.addEventListener('change', () => {
    if (date.value) { const selected = new Date(`${date.value}T12:00`); month = new Date(selected.getFullYear(), selected.getMonth(), 1); render() }
  })
  node.append(label('Follow-Up Date', date), header, grid)
  render()
  return { node, date }
}
