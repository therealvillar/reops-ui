import { CONTACT_LIMITS, CONTACT_RELATIONSHIPS, type Contact, type ContactDraft, type ContactRelationship } from '../shared/contacts'
import { api, button, el, errorMessage, input, label, select } from './dom'

export function contactEditor(initial: ContactDraft[] = []): { node: HTMLElement; value: () => ContactDraft[] } {
  const node = el('section', 'contact-editor stack')
  node.append(el('h3', '', 'Contacts'), el('p', 'muted', 'Private to your account. Review public-source names and mailing addresses. Add phones and emails manually; no skip-trace service is used. Matches are suggestions, never automatic merges.'))
  const rows = new Map<HTMLElement, () => ContactDraft>()
  const addButton = button('Add Contact', () => add(), 'button small')
  const add = (draft?: ContactDraft) => {
    if (rows.size >= CONTACT_LIMITS.contacts) return
    const row = el('fieldset', 'contact-fields')
    row.append(el('legend', '', 'Contact'))
    let existingId: string | undefined
    let sequence = 0
    let timer: ReturnType<typeof setTimeout>
    const name = input('contactName', draft?.name ?? ''); name.maxLength = 200
    const mailing = input('contactMailing', draft?.mailingAddress ?? ''); mailing.maxLength = 1000
    const phones = input('contactPhones', draft?.phones?.join('; ') ?? ''); phones.maxLength = 810
    const emails = input('contactEmails', draft?.emails?.join('; ') ?? ''); emails.maxLength = 2550
    const relationship = select('contactRelationship', CONTACT_RELATIONSHIPS.map(value => ({ value, label: value[0].toUpperCase() + value.slice(1) })), draft?.relationship ?? 'other')
    const notes = el('textarea'); notes.name = 'contactNotes'; notes.rows = 2; notes.maxLength = 5000; notes.value = draft?.notes ?? ''
    const matches = el('div', 'contact-matches'); matches.setAttribute('role', 'status')
    const lookup = async () => {
      const request = ++sequence
      matches.replaceChildren()
      if (!name.value.trim() || !mailing.value.trim() || existingId) return
      matches.append(el('p', 'muted', 'Checking your saved contacts...'))
      try {
        const found = await api<Contact[]>('/contacts/matches', 'POST', { name: name.value, mailingAddress: mailing.value })
        if (sequence !== request || !row.isConnected) return
        matches.replaceChildren(el('p', 'muted', found.length ? `${found.length} saved contact match${found.length === 1 ? '' : 'es'}. Confirm before reusing.` : 'No saved contact matches this name and mailing address.'))
        for (const contact of found) {
          const item = el('div', 'contact-match')
          item.append(el('strong', '', contact.name), el('p', '', contact.mailingAddress),
            el('p', '', [...contact.phones, ...contact.emails].join(' · ') || 'No saved phone or email'),
            button('Use Existing Contact', () => {
              existingId = contact.id; sequence++
              name.value = contact.name; mailing.value = contact.mailingAddress
              phones.value = contact.phones.join('; '); emails.value = contact.emails.join('; ')
              for (const control of [name, mailing, phones, emails]) control.readOnly = true
              matches.replaceChildren(el('p', '', 'Existing contact selected. Saved contact details will not be overwritten.'),
                button('Create A Separate Contact Instead', () => {
                  existingId = undefined
                  for (const control of [name, mailing, phones, emails]) control.readOnly = false
                  matches.replaceChildren(el('p', 'muted', 'A separate contact will be created. Review its details.'))
                }, 'text-button'))
            }, 'button small'))
          matches.append(item)
        }
      } catch (error) {
        if (sequence === request) matches.replaceChildren(el('p', 'error-text', `Contact lookup failed: ${errorMessage(error)}`), button('Retry Matches', lookup, 'text-button'))
      }
    }
    for (const control of [name, mailing]) control.addEventListener('input', () => {
      sequence++; matches.replaceChildren(); clearTimeout(timer); timer = setTimeout(() => { void lookup() }, 350)
    })
    const fields = el('div', 'contact-grid')
    fields.append(label('Name', name), label('Mailing Address', mailing), label('Phone(s)', phones, 'Separate numbers with semicolons.'),
      label('Email(s)', emails, 'Separate addresses with semicolons.'), label('Relationship', relationship), label('Contact Notes', notes))
    row.append(fields, matches, button('Remove Contact', () => { sequence++; clearTimeout(timer); rows.delete(row); row.remove(); addButton.disabled = false }, 'text-button'))
    const split = (value: string) => value.split(';').map(part => part.trim()).filter(Boolean)
    rows.set(row, () => ({
      ...(existingId ? { existingId } : { name: name.value, mailingAddress: mailing.value, phones: split(phones.value), emails: split(emails.value) }),
      relationship: relationship.value as ContactRelationship, notes: notes.value,
    }))
    node.insertBefore(row, addButton)
    addButton.disabled = rows.size >= CONTACT_LIMITS.contacts
    queueMicrotask(() => { void lookup() })
  }
  node.append(addButton)
  for (const draft of initial) add(draft)
  return { node, value: () => [...rows.values()].map(read => read()) }
}
