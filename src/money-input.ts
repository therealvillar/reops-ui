import { formatCurrency, parseCurrency } from '../shared/currency'
import { el, input } from './dom'

export function bindCurrencyInput(control: HTMLInputElement, active = () => true, allowNegative = false): void {
  let feedback: HTMLElement | undefined
  const clear = () => {
    control.setCustomValidity('')
    control.removeAttribute('aria-invalid')
    if (feedback) feedback.textContent = ''
  }
  control.addEventListener('input', clear)
  control.addEventListener('blur', () => {
    clear()
    if (!active() || !control.value.trim()) return
    const value = parseCurrency(control.value, allowNegative)
    if (Number.isFinite(value)) { control.value = formatCurrency(value); return }
    const message = `Enter ${allowNegative ? 'an' : 'a nonnegative'} amount such as $100,000 or 1.5k; use correctly grouped commas and no trailing text.`
    control.setCustomValidity(message); control.setAttribute('aria-invalid', 'true')
    if (!feedback) {
      feedback = el('small', 'error-text currency-feedback')
      feedback.id = `currency-${crypto.randomUUID()}`
      feedback.setAttribute('role', 'status')
      control.parentElement?.append(feedback)
      control.setAttribute('aria-describedby', [control.getAttribute('aria-describedby'), feedback.id].filter(Boolean).join(' '))
    }
    feedback.textContent = message
  })
}

export function moneyInput(name: string, value: number | '' = ''): HTMLInputElement {
  const control = input(name, value === '' ? '' : formatCurrency(value))
  control.classList.add('money-input')
  control.autocomplete = 'off'
  bindCurrencyInput(control)
  return control
}
