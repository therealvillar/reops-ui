import type { Dashboard, Detail, Property, Reminder, TileConfig } from '../shared/types'
import { isPipelineStage, pipelineStages, stageColors, taskTypes, type PipelineStage } from '../shared/pipeline'
import { propertyLabel } from '../shared/property'
import { announce, api, ApiError, button, dialog, el, errorMessage, input, label, select, submitForm, titleCase } from './dom'
import { PropertyMap } from './map'
import { defaultView, isMappable } from './utils'
import { taskCalendar, taskInstant } from './task-calendar'
import { saveStage, saveStageReloadingOnConflict } from './stage-save'

export const stageBadge = (stage: PipelineStage): HTMLElement => {
  const badge = el('span', 'stage-badge', stage)
  badge.style.setProperty('--stage-color', stageColors[stage])
  return badge
}
const when = (task: Reminder) => new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
}).format(new Date(task.dueAt))

export function refreshKanbanTasks(board: HTMLElement, data: Dashboard): void {
  for (const card of board.querySelectorAll<HTMLElement>('.pipeline-lane[data-stage="Working"] .pipeline-card')) {
    const task = data.tasks.find(task => task.propertyId === card.dataset.pipelineProperty)
    const hint = card.querySelector<HTMLElement>('.card-task')
    if (hint) {
      hint.textContent = task ? `${task.taskType} · ${when(task)}` : 'Needs Task Scheduled'
      hint.classList.toggle('task-needed', !task)
    }
  }
}

export function dashboardOverview(properties: Property[], data: Dashboard, open: (id: string) => unknown, userId?: string): HTMLElement {
  const overview = el('div', 'dashboard-overview')
  const working = properties.filter(property => property.stage === 'Working')
  const needsTask = new Set(data.needsTaskPropertyIds)
  const sections: [string, Property[], string][] = [
    ['Working Properties', working, 'No properties in Working.'],
    ['Needs Task Scheduled', working.filter(property => needsTask.has(property.id)), 'Every Working property has an upcoming task.'],
    ['Progressing to Closing', properties.filter(property => property.stage === 'Contracted' || property.stage === 'Pending'), 'No properties in Contracted or Pending.'],
  ]
  const notifications = el('section', 'dashboard-section upcoming-section')
  notifications.append(el('h3', '', 'Upcoming Notifications'), el('span', 'section-count', String(data.upcoming.length)))
  const upcoming = el('div', 'dashboard-list'); upcoming.tabIndex = 0; upcoming.setAttribute('aria-label', 'All Upcoming Notifications')
  for (const task of data.upcoming) {
    const property = properties.find(property => property.id === task.propertyId)
    if (!property) continue
    const row = button('', () => open(property.id), 'dashboard-row task-row')
    row.dataset.propertyId = property.id
    row.append(el('strong', '', task.taskType), el('span', '', propertyLabel(property)), el('small', 'muted', when(task)))
    if (userId && task.createdBy !== userId && task.createdByName) row.append(el('small', 'muted', `Scheduled by ${task.createdByName}`))
    upcoming.append(row)
  }
  if (!data.upcoming.length) upcoming.append(el('p', 'muted', 'No upcoming notifications. Schedule a follow-up from a property.'))
  notifications.append(upcoming); overview.append(notifications)
  for (const [title, records, empty] of sections) {
    const section = el('section', 'dashboard-section')
    section.append(el('h3', '', titleCase(title)), el('span', 'section-count', String(records.length)))
    const list = el('div', 'dashboard-list'); list.tabIndex = 0; list.setAttribute('aria-label', title)
    for (const property of records) {
      const row = button('', () => open(property.id), 'dashboard-row')
      row.dataset.propertyId = property.id
      row.append(el('strong', '', propertyLabel(property)), stageBadge(property.stage))
      if (title === 'Needs Task Scheduled') row.append(el('small', 'task-needed', 'Schedule a follow-up'))
      list.append(row)
    }
    if (!records.length) list.append(el('p', 'muted', empty))
    section.append(list); overview.append(section)
  }
  return overview
}

export function kanban(
  properties: Property[], data: Dashboard, selectedId: string | undefined, moving: Set<string>,
  open: (id: string) => unknown, move: (id: string, stage: PipelineStage) => unknown,
): HTMLElement {
  const board = el('div', 'pipeline-board')
  board.setAttribute('aria-label', 'Property Pipeline')
  for (const stage of pipelineStages) {
    const records = properties.filter(property => property.stage === stage)
    const lane = el('section', 'pipeline-lane')
    lane.dataset.stage = stage; lane.style.setProperty('--stage-color', stageColors[stage])
    const heading = el('header', 'lane-heading')
    heading.append(el('h3', '', stage), el('span', 'count', String(records.length)))
    lane.append(heading)
    lane.addEventListener('dragover', event => { if (event.dataTransfer?.types.includes('text/x-reops-property')) { event.preventDefault(); lane.classList.add('drag-over') } })
    lane.addEventListener('dragleave', event => { if (!(event.relatedTarget instanceof Node) || !lane.contains(event.relatedTarget)) lane.classList.remove('drag-over') })
    lane.addEventListener('drop', event => {
      event.preventDefault(); lane.classList.remove('drag-over')
      const id = event.dataTransfer?.getData('text/x-reops-property')
      if (id && properties.some(property => property.id === id)) void move(id, stage)
    })
    for (const property of records) {
      const card = el('article', `pipeline-card${property.id === selectedId ? ' is-selected' : ''}`)
      card.dataset.pipelineProperty = property.id
      card.draggable = !moving.has(property.id)
      card.addEventListener('dragstart', event => {
        event.dataTransfer?.setData('text/x-reops-property', property.id)
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
      })
      card.addEventListener('dragend', () => board.querySelectorAll('.drag-over').forEach(lane => lane.classList.remove('drag-over')))
      card.addEventListener('click', event => {
        if (event.target instanceof Element && !event.target.closest('button, select, label, .field')) void open(property.id)
      })
      const name = button('', () => open(property.id), 'card-open')
      name.textContent = propertyLabel(property); name.dataset.propertyId = property.id
      card.append(name)
      if (property.name?.trim()) card.append(el('p', 'muted card-address', property.normalizedAddress || property.enteredAddress || 'Address needed'))
      const task = data.tasks.find(task => task.propertyId === property.id)
      if (stage === 'Working') card.append(el('p', task ? 'card-task' : 'card-task task-needed', task ? `${task.taskType} · ${when(task)}` : 'Needs Task Scheduled'))
      else card.append(el('p', 'muted card-task', stage === 'Contracted' ? 'Review contract and next steps' : stage === 'Pending' ? 'Preparing for closing' : stage === 'Closed' ? 'Closing complete' : 'Inactive'))
      if (!isMappable(property)) card.append(el('small', 'muted', 'Location not available'))
      if (property.tags.length) card.append(el('p', 'card-tags', property.tags.join(' · ')))
      const control = stageMenu(property, stage => move(property.id, stage))
      control.disabled = moving.has(property.id); control.dataset.propertyId = property.id
      card.append(label('Move To', control)); lane.append(card)
    }
    if (!records.length) lane.append(el('p', 'lane-empty', 'No properties'))
    board.append(lane)
  }
  return board
}

function stageMenu(property: Property, move: (stage: PipelineStage) => unknown): HTMLSelectElement {
  const control = select('moveStage', pipelineStages.map(stage => ({ value: stage, label: stage })), property.stage)
  control.setAttribute('aria-label', `Move ${propertyLabel(property)} to stage`)
  control.addEventListener('change', () => {
    if (isPipelineStage(control.value) && control.value !== property.stage) void move(control.value)
  })
  return control
}

export { saveStage } from './stage-save'

interface NextStepsContext {
  userId: string
  properties: () => Property[]
  dashboard: () => Dashboard
  tiles: TileConfig | string
  saved: (property: Property) => void
  refresh: () => Promise<void>
  details: (id: string) => unknown
  select: (id: string) => unknown
}

export async function openNextSteps(id: string, context: NextStepsContext, targetStage?: PipelineStage, gateMessage = ''): Promise<void> {
  const modal = dialog('Property Next Steps')
  modal.node.classList.add('next-steps-dialog')
  modal.body.append(el('p', 'muted', 'Loading property…'))
  let detail: Detail, propertyMap: PropertyMap | undefined, success = '', busy = false
  modal.node.addEventListener('close', () => {
    propertyMap?.destroy()
    if (!document.querySelector('dialog[open]')) document.querySelector<HTMLElement>(`[data-property-id="${CSS.escape(id)}"]`)?.focus()
  })
  const refresh = async () => {
    const next = await api<Detail>(`/properties/${encodeURIComponent(id)}`)
    await context.refresh()
    detail = next; context.saved(detail.property)
    if (modal.node.open) render()
  }
  const move = async (stage: PipelineStage) => {
    if (busy) return
    busy = true
    try {
      context.saved(await saveStageReloadingOnConflict(detail.property, stage, latest => { detail = latest; context.saved(latest.property) }))
      targetStage = undefined; gateMessage = ''; success = `Property moved to ${stage}.`
      await refresh(); announce(success)
    } catch (error) {
      gateMessage = errorMessage(error)
      if (error instanceof ApiError && error.status === 422 && stage === 'Contracted') targetStage = stage
      render(); announce(gateMessage)
    } finally { busy = false }
  }
  const render = () => {
    propertyMap?.destroy(); propertyMap = undefined
    modal.body.replaceChildren()
    const property = detail.property, owner = detail.access?.contracts ?? property.creatorId === context.userId
    const title = el('h3', 'selected-property-title'); title.textContent = propertyLabel(property); title.tabIndex = -1
    const heading = el('div', 'selected-property-heading')
    heading.append(title, stageBadge(property.stage), button('Map & Street View', () => {
      location.scrollIntoView({ block: 'start' }); location.focus({ preventScroll: true })
    }, 'text-button location-jump'))
    modal.body.append(heading)
    if (success) { const status = el('p', 'success-message', success); status.setAttribute('role', 'status'); modal.body.append(status) }
    if (gateMessage) { const error = el('p', 'error-text', gateMessage); error.setAttribute('role', 'alert'); modal.body.append(error) }
    const layout = el('div', 'next-steps-layout'), location = el('section', 'property-location'), actions = el('section', 'property-actions')
    location.tabIndex = -1; location.setAttribute('aria-label', 'Selected Property Location')
    location.append(el('h3', '', 'Selected Property'))
    const mapHost = el('div', 'selected-property-map')
    if (isMappable(property)) {
      location.append(mapHost)
      const street = el('section', 'street-view')
      street.append(el('h3', '', 'Street View'))
      const link = el('a', 'button', 'Open Street View')
      link.href = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${property.latitude},${property.longitude}`
      link.target = '_blank'; link.rel = 'noopener noreferrer'
      const key = context.dashboard().streetViewKey
      if (key) {
        const frame = el('iframe')
        frame.title = `Street View of ${propertyLabel(property)}`; frame.loading = 'lazy'; frame.referrerPolicy = 'strict-origin-when-cross-origin'
        frame.src = `https://www.google.com/maps/embed/v1/streetview?key=${encodeURIComponent(key)}&location=${property.latitude},${property.longitude}`
        frame.allowFullscreen = true; street.append(frame)
      } else street.append(el('p', 'muted', 'An embedded Street View key is not configured. Open Google Maps to inspect this location.'))
      street.append(link); location.append(street)
    } else location.append(el('p', 'empty-inline', 'This property has no map coordinates. Add a complete address and select a Census match in its dossier to enable the map and Street View.'))
    const stage = stageMenu(property, move)
    actions.append(label('Pipeline Stage', stage))
    const instructions: Record<PipelineStage, string> = {
      Working: 'Schedule the next follow-up. A verified contract is required before moving to Contracted.',
      Contracted: 'Review the contract and move to Pending when you are preparing to close.',
      Pending: 'Confirm closing arrangements, then move to Closed when the transaction is complete.',
      Closed: 'Review the property records or change its stage if more work is needed.',
      Dead: 'This property is inactive. Move it to Working to resume follow-up.',
    }
    actions.append(el('p', 'muted', instructions[property.stage]))
    if (targetStage === 'Contracted' || property.stage === 'Contracted') actions.append(contractSection(owner))
    if (property.stage === 'Working' && targetStage !== 'Contracted') actions.append(taskForm())
    else {
      const followUp = el('details', 'next-step-disclosure')
      followUp.append(el('summary', '', 'Schedule A Follow-Up'), taskForm()); actions.append(followUp)
    }
    const upcoming = detail.reminders.filter(task => task.state === 'scheduled' && Date.parse(task.dueAt) > Date.now())
    if (upcoming.length) {
      const list = el('section', 'property-task-list'); list.append(el('h3', '', 'Scheduled Tasks'))
      for (const task of upcoming) {
        const row = el('div', 'scheduled-task')
        row.append(el('strong', '', task.taskType), el('span', 'muted', when(task)))
        if (task.notes) row.append(el('p', '', task.notes))
        row.append(button('Complete', async () => {
          try { await api(`/properties/${id}/reminders/${task.id}`, 'PATCH', { state: 'completed' }); success = 'Task completed.'; await refresh(); announce(success) }
          catch (error) { gateMessage = errorMessage(error); render(); announce(gateMessage) }
        }, 'text-button'))
        list.append(row)
      }
      actions.append(list)
    }
    if (targetStage !== 'Contracted' && property.stage !== 'Contracted') {
      const documents = el('details', 'next-step-disclosure')
      documents.append(el('summary', '', 'Contract Documents'), contractSection(owner)); actions.append(documents)
    }
    actions.append(button('Open Property Dossier', () => { modal.close(); return context.details(id) }, 'button'))
    layout.append(location, actions); modal.body.append(layout)
    if (isMappable(property)) {
      propertyMap = new PropertyMap(mapHost, selectedId => {
        if (selectedId !== id) { modal.close(); void context.select(selectedId) }
      }, context.tiles, false)
      propertyMap.update(context.properties(), [], [], new Map(), { ...structuredClone(defaultView), layers: ['properties'] })
      propertyMap.highlight(property.id)
    }
    modal.node.scrollTop = 0; title.focus({ preventScroll: true })
  }
  const taskForm = (): HTMLElement => {
    const form = el('form', 'follow-up-form')
    form.append(el('h3', '', 'Schedule Follow-Up'))
    const type = select('taskType', taskTypes.map(type => ({ value: type, label: type })), taskTypes[0])
    const calendar = taskCalendar(), time = input('taskTime', '', 'time'), notes = el('textarea')
    notes.name = 'taskNotes'; notes.rows = 2; notes.maxLength = 2000
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const typeField = label('Task Type', type, 'The task type does not change the property stage.'); typeField.classList.add('task-type')
    const timeField = label('Time (Optional)', time, `Defaults to 9:00 AM · ${timeZone}`); timeField.classList.add('task-time')
    const notesField = label('Notes (Optional)', notes); notesField.classList.add('task-notes')
    const grid = el('div', 'follow-up-grid'); grid.append(typeField, calendar.node, timeField, notesField); form.append(grid)
    submitForm(form, 'Schedule Task', async () => {
      await api(`/properties/${encodeURIComponent(id)}/reminders`, 'POST', {
        title: type.value, taskType: type.value, notes: notes.value.trim(), dueAt: taskInstant(calendar.date.value, time.value), timeZone,
      })
      success = 'Follow-up scheduled. It will appear in your upcoming notifications.'
      gateMessage = ''; await refresh(); announce(success)
    })
    return form
  }
  const contractSection = (owner: boolean): HTMLElement => {
    const section = el('section', 'contract-section')
    section.append(el('h3', '', 'Verified Contract'), el('p', detail.contractVerified ? 'contract-verified' : 'muted',
      detail.contractVerified ? 'A contract matching the current property address is on file.' : 'Upload a text-based PDF containing this property’s street address. Image-only scans, unrelated addresses, and unreadable files are rejected.'))
    if (targetStage === 'Contracted' && detail.contractVerified) section.append(button('Move To Contracted', () => move('Contracted'), 'button primary'))
    if (!owner) {
      section.append(el('p', 'muted', 'Only the property owner or its team can upload or download private contracts. Ask the owner to upload the verified contract.'))
      return section
    }
    for (const document of detail.contracts) {
      const row = el('div', 'contract-document')
      const link = el('a', 'text-button'); link.textContent = document.filename
      link.href = `/api/properties/${encodeURIComponent(id)}/contracts/${encodeURIComponent(document.id)}`
      row.append(link, el('small', 'muted', `${Math.ceil(document.size / 1024)} KB · ${new Date(document.verifiedAt).toLocaleDateString()} · Private`))
      section.append(row)
    }
    if (!context.dashboard().contractsAvailable) {
      section.append(el('p', 'error-text', 'Private contract storage is not configured on this server. Contact the administrator; uploads and moving to Contracted require it.'))
      return section
    }
    const form = el('form', 'contract-upload')
    const file = input('contract', '', 'file'); file.accept = '.pdf,application/pdf'; file.required = true
    form.append(label('Contract PDF', file, 'Maximum 5 MB and 25 pages. Include the house number, street, direction, and unit (if applicable).'))
    submitForm(form, targetStage === 'Contracted' ? 'Upload and Move to Contracted' : 'Upload Contract', async () => {
      const selected = file.files?.[0]
      if (!selected) throw new Error('Choose a PDF contract.')
      const response = await fetch(`/api/properties/${encodeURIComponent(id)}/contracts`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent(selected.name) }, body: selected,
      })
      let result: unknown
      try { result = await response.json() }
      catch { throw new Error('The upload returned an unreadable response. Reload the property to confirm whether it saved; sign in again if your session expired.') }
      if (!response.ok) throw new ApiError(result && typeof result === 'object' && 'error' in result ? String(result.error) : `Contract upload failed (${response.status}).`, response.status)
      if (!result || typeof result !== 'object' || !('id' in result) || typeof result.id !== 'string') throw new Error('The upload could not be confirmed. Reload the property before trying again.')
      detail = await api<Detail>(`/properties/${encodeURIComponent(id)}`)
      success = 'Contract verified and saved privately.'
      if (targetStage === 'Contracted') {
        context.saved(await saveStage(detail.property, 'Contracted'))
        targetStage = undefined; success = 'Contract verified. Property moved to Contracted.'
      }
      gateMessage = ''; await refresh(); announce(success)
    })
    section.append(form)
    return section
  }
  try { await refresh() }
  catch (error) { modal.body.replaceChildren(el('p', 'error-text', errorMessage(error)), button('Retry', async () => { try { await refresh() } catch (error) { announce(errorMessage(error)); modal.body.prepend(el('p', 'error-text', errorMessage(error))) } })) }
}
