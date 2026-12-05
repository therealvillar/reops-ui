import L from 'leaflet'
import type { Bin, Layer, LayerFeature, Property, PropertyResearch, SavedView, TileConfig } from '../shared/types'
import { propertyLabel } from '../shared/property'
import { button, el } from './dom'
import { filterLayerFeatures, isMappable, propertyLayerVisible } from './utils'
import { recordAddress, recordCoordinates, researchFields, researchKinds, researchLabels, type ResearchKind } from '../shared/research-data'
import { groupResearchRecords, mapCardPosition, type ResearchMapGroup, type ResearchMapRecord } from './research-utils'
import { displayMoneyField } from '../shared/currency'
import { stageColors } from '../shared/pipeline'

const recordColors: Record<ResearchKind, string> = {
  assessments: '#c6c6c2', permits: '#80ffea', violations: '#ff9580', licenses: '#8aff80',
  deeds: '#9580ff', transfers: '#ff80bf', mortgages: '#ffff80', boardups: '#ffca80', demolitions: '#ffffff',
}

interface Point { id: string; label: string; latitude: number; longitude: number; color: string; propertyId?: string; layer: string }
let sessionViewport: { center: L.LatLng; zoom: number } | undefined

export class PropertyMap {
  private map: L.Map
  private references = L.layerGroup()
  private propertiesLayer = L.layerGroup()
  private selection = L.layerGroup()
  private researchLayer = L.layerGroup()
  private researchRecords = L.layerGroup()
  private research: PropertyResearch | null = null
  private researchFilterKey = ''
  private researchKinds = new Set<ResearchKind>(researchKinds)
  private recordCard = el('section', 'record-card')
  private activeRecord: { group: ResearchMapGroup; marker: L.Marker } | undefined
  private researchRadius: L.Circle | undefined
  private researchMarker: L.Marker | undefined
  private points: Point[] = []
  private pointKey = ''
  private fitted = Boolean(sessionViewport)
  private selectedId: string | undefined
  private resize: ResizeObserver
  private layoutFrame: number
  private destroyed = false
  private tileStatus = el('div', 'map-status')

  constructor(container: HTMLElement, private openDetail: (id: string) => void, tiles: TileConfig | string, private preserveViewport = true) {
    const canvas = el('div', 'map-canvas')
    canvas.setAttribute('aria-label', 'Property map. Use plus and minus to zoom; select a marker to open its dossier.')
    container.append(canvas, this.tileStatus)
    this.tileStatus.setAttribute('role', 'status')
    this.map = L.map(canvas, { keyboard: true }).setView(sessionViewport?.center ?? [39.95, -75.16], sessionViewport?.zoom ?? 11)
    if (typeof tiles === 'string') {
      this.tileStatus.textContent = `Basemap unavailable: ${tiles}. Properties remain available in Table and Board.`
    } else {
      this.tileStatus.textContent = 'Basemap: MapTiler · map data © OpenStreetMap contributors'
      const base = L.tileLayer(tiles.url, {
        tileSize: 512, zoomOffset: -1, minZoom: 1, maxZoom: tiles.maxZoom, attribution: tiles.attribution,
      }).addTo(this.map)
      base.once('tileerror', () => {
        this.tileStatus.textContent = 'MapTiler tiles failed to load. Check the browser network response, key restrictions, plan quota and CSP. Property points remain available; use Table or Board if tiles stay unavailable.'
      })
    }
    this.references.addTo(this.map)
    this.propertiesLayer.addTo(this.map)
    this.selection.addTo(this.map)
    this.researchLayer.addTo(this.map)
    this.researchRecords.addTo(this.map)
    this.recordCard.id = `map-records-${crypto.randomUUID()}`
    this.recordCard.hidden = true
    this.recordCard.setAttribute('aria-label', 'Public records at this location')
    canvas.append(this.recordCard)
    L.DomEvent.disableClickPropagation(this.recordCard)
    L.DomEvent.disableScrollPropagation(this.recordCard)
    canvas.addEventListener('mouseleave', () => this.closeRecordCard())
    canvas.addEventListener('keydown', event => {
      if (event.key === 'Escape' && this.activeRecord) {
        this.closeRecordCard(); canvas.focus({ preventScroll: true }); event.stopPropagation()
      }
      if (event.target instanceof Node && this.recordCard.contains(event.target)) event.stopPropagation()
    })
    this.map.on('click', () => this.closeRecordCard())
    this.map.on('move resize', () => this.positionRecordCard())
    this.map.on('dragstart zoomstart', () => { this.fitted = true })
    this.map.on('zoomend', () => { this.draw(); this.drawResearchRecords() })
    this.resize = new ResizeObserver(() => { if (!this.destroyed) this.map.invalidateSize({ pan: false }) })
    this.resize.observe(container)
    this.layoutFrame = requestAnimationFrame(() => this.map.invalidateSize({ pan: false }))
  }

  update(properties: Property[], _bins: Bin[], layers: Layer[], features: Map<string, LayerFeature[]>, view: SavedView): number {
    const visible = (propertyLayerVisible(view) ? properties : []).filter(isMappable)
    const points: Point[] = visible.map(p => ({
      id: p.id, label: propertyLabel(p), latitude: p.latitude!, longitude: p.longitude!,
      color: stageColors[p.stage], propertyId: p.id, layer: 'properties',
    }))
    for (const layer of layers.filter(l => l.id !== 'properties' && view.layers.includes(l.id))) {
      for (const feature of filterLayerFeatures(layer, features.get(layer.id) ?? [], view)) {
        if (!Number.isFinite(feature.latitude) || !Number.isFinite(feature.longitude) ||
            Math.abs(feature.latitude) > 90 || Math.abs(feature.longitude) > 180) continue
        points.push({ ...feature, color: layer.color, layer: layer.id })
      }
    }
    if (!this.fitted && points.length) {
      this.fitted = true
      const focus = visible.length ? points.filter(p => p.propertyId) : points
      if (focus.length === 1) this.map.setView([focus[0].latitude, focus[0].longitude], 15, { animate: false })
      else this.map.fitBounds(L.latLngBounds(focus.map(p => [p.latitude, p.longitude])), { padding: [48, 48], maxZoom: 15, animate: false })
    }
    const key = JSON.stringify(points)
    if (key !== this.pointKey) {
      this.points = points
      this.pointKey = key
      this.draw()
    }
    return points.length
  }

  private draw(focusPropertyId?: string): void {
    if (this.destroyed) return
    this.references.clearLayers()
    this.propertiesLayer.clearLayers()
    this.selection.clearLayers()
    const groups = new Map<string, Point[]>()
    for (const point of this.points) {
      const projected = this.map.project([point.latitude, point.longitude], this.map.getZoom())
      const cell = this.map.getZoom() < 16 ? 56 : 20
      const key = `${point.layer}:${Math.floor(projected.x / cell)}:${Math.floor(projected.y / cell)}`
      const group = groups.get(key)
      if (group) group.push(point)
      else groups.set(key, [point])
    }
    for (const points of groups.values()) {
      const point = points[0]
      const center: [number, number] = [
        points.reduce((n, p) => n + p.latitude, 0) / points.length,
        points.reduce((n, p) => n + p.longitude, 0) / points.length,
      ]
      const groupContainsSelected = this.selectedId !== undefined && points.some(p => p.propertyId === this.selectedId)
      const selected = points.length === 1 && groupContainsSelected
      const symbol = el('span', `map-pin${points.length > 1 ? ' cluster' : ''}${selected ? ' selected' : ''}`,
        points.length > 1 ? String(points.length) : point.propertyId ? '⌂' : '•')
      symbol.style.setProperty('--pin-color', points.some(p => p.color !== point.color) ? 'var(--action)' : point.color)
      const marker = L.marker(center, {
        icon: L.divIcon({ html: symbol, className: 'safe-marker', iconSize: [34, 34], iconAnchor: [17, 17] }),
        title: points.length > 1 ? `${points.length} nearby locations — select to explore` : point.label,
        keyboard: true, zIndexOffset: selected ? 1000 : 0,
      })
      if (points.length > 1) {
        marker.bindPopup(() => {
          const popup = el('div', 'cluster-list')
          popup.append(el('strong', '', `${points.length} nearby locations`))
          popup.append(button('Zoom To Group', () => this.map.fitBounds(L.latLngBounds(points.map(p => [p.latitude, p.longitude])), { maxZoom: 18, padding: [30, 30] }), 'button small'))
          for (const item of points.slice(0, 100)) {
            popup.append(item.propertyId
              ? button(item.label, () => this.select(item.propertyId!), 'text-button')
              : el('p', '', item.label))
          }
          if (points.length > 100) popup.append(el('p', '', `${points.length - 100} additional locations. Zoom further or use Table to explore the full property list.`))
          return popup
        })
      } else if (point.propertyId) marker.on('click', () => this.select(point.propertyId!))
      else marker.bindPopup(el('div', '', point.label))
      marker.bindTooltip(el('span', '', points.length > 1 ? `${points.length} locations` : point.label))
      marker.addTo(selected ? this.selection : point.propertyId ? this.propertiesLayer : this.references)
      const element = marker.getElement()
      element?.setAttribute('aria-label', points.length > 1 ? `${points.length} nearby locations — select to explore` : point.label)
      const returnFocusId = points.length === 1 ? point.propertyId : groupContainsSelected ? this.selectedId : undefined
      if (returnFocusId) element?.setAttribute('data-property-id', returnFocusId)
      if (focusPropertyId && focusPropertyId === returnFocusId) element?.focus()
    }
  }

  private select(id: string): void {
    const focusedInMap = this.map.getContainer().contains(document.activeElement)
    this.selectedId = id
    this.draw(focusedInMap ? id : undefined)
    this.openDetail(id)
  }

  highlight(id: string): void {
    const point = this.points.find(point => point.propertyId === id)
    this.selectedId = id
    if (point) this.map.setView([point.latitude, point.longitude], 18, { animate: false })
    this.draw()
  }

  updateResearch(result: PropertyResearch | null, enabled = new Set<ResearchKind>(researchKinds)): void {
    const filterKey = [...enabled].sort().join(',')
    if (result === this.research && this.researchFilterKey === filterKey) return
    this.research = result
    this.researchFilterKey = filterKey
    this.researchKinds = new Set(enabled)
    this.closeRecordCard()
    this.researchRecords.clearLayers()
    this.researchLayer.clearLayers()
    this.researchRadius = undefined
    this.researchMarker = undefined
    if (!result || result.location.latitude === null || result.location.longitude === null) return
    const point: [number, number] = [result.location.latitude, result.location.longitude]
    this.researchRadius = L.circle(point, { radius: result.area.radiusMeters, className: 'research-map-radius', weight: 1, fillOpacity: 0.06 }).addTo(this.researchLayer)
    this.drawResearchRecords()
  }

  private drawResearchRecords(): void {
    if (this.destroyed) return
    this.closeRecordCard()
    this.researchRecords.clearLayers()
    if (this.researchMarker) this.researchLayer.removeLayer(this.researchMarker)
    this.researchMarker = undefined
    if (!this.research || this.research.location.latitude === null || this.research.location.longitude === null) return
    const entries: ResearchMapRecord[] = []
    for (const source of this.research?.area.sources ?? []) {
      if (!source.kind || !this.researchKinds.has(source.kind) || source.status !== 'ok') continue
      for (const record of source.records) {
        const point = recordCoordinates(record)
        if (point) entries.push({ point, kind: source.kind, record })
      }
    }
    const groups = groupResearchRecords(entries, point => this.map.project(point, this.map.getZoom()))
    const subjectPoint: [number, number] = [this.research.location.latitude, this.research.location.longitude]
    const subjectPixel = this.map.project(subjectPoint, this.map.getZoom())
    const subjectGroups = groups.filter(group => this.map.project(group.point, this.map.getZoom()).distanceTo(subjectPixel) < 40)
    const subjectGroup = subjectGroups[0]
    if (subjectGroup) {
      subjectGroup.records = subjectGroups.flatMap(group => group.records)
      for (const group of subjectGroups.slice(1)) groups.splice(groups.indexOf(group), 1)
    }
    const subjectSymbol = el('span', 'research-map-pin', '⌕')
    if (subjectGroup) subjectSymbol.append(el('span', 'subject-record-count', String(subjectGroup.records.length)))
    const subjectTitle = `Research only: ${this.research.location.normalizedAddress ?? this.research.enteredAddress}`
    this.researchMarker = L.marker(subjectPoint, {
      icon: L.divIcon({ html: subjectSymbol, className: 'safe-marker', iconSize: [42, 42], iconAnchor: [21, 21] }),
      title: subjectTitle, keyboard: true, zIndexOffset: 2000,
    }).addTo(this.researchLayer)
    if (!subjectGroup) {
      this.researchMarker.bindPopup(el('div', '', `${subjectTitle}. Not saved to your pipeline.`))
        .bindTooltip(el('span', '', subjectTitle), { direction: 'top', offset: [0, -18], className: 'research-tooltip' })
    }
    for (const group of groups) {
      const { point, records } = group
      const kinds = [...new Set(records.map(item => item.kind))]
      const symbol = el('span', 'research-record-pin', records.length > 1 ? String(records.length) : researchLabels[kinds[0]].slice(0, 2))
      symbol.style.setProperty('--pin-color', recordColors[kinds[0]])
      const dots = el('span', 'record-type-dots')
      for (const kind of kinds) { const dot = el('i'); dot.style.backgroundColor = recordColors[kind]; dots.append(dot) }
      symbol.append(dots)
      const title = `${records.length} ${records.length === 1 ? 'record' : 'records'} · ${kinds.map(kind => researchLabels[kind]).join(', ')}`
      const marker = group === subjectGroup ? this.researchMarker : L.marker(point, {
        icon: L.divIcon({ html: symbol, className: 'safe-marker record-marker', iconSize: [32, 32], iconAnchor: [16, 16] }),
        title, keyboard: true, zIndexOffset: 500,
      }).addTo(this.researchRecords)
      if (group === subjectGroup) {
        subjectSymbol.append(dots)
        marker.getElement()?.classList.add('record-marker')
        marker.getElement()?.setAttribute('title', `${subjectTitle} · ${title}`)
      }
      marker.getElement()?.setAttribute('aria-label', group === subjectGroup ? `${subjectTitle} · ${title}` : title)
      marker.on('mouseover click', () => this.openRecordCard(group, marker))
      marker.getElement()?.addEventListener('focus', () => this.openRecordCard(group, marker))
      marker.getElement()?.setAttribute('aria-controls', this.recordCard.id)
      marker.getElement()?.setAttribute('aria-expanded', 'false')
    }
  }

  private openRecordCard(group: ResearchMapGroup, marker: L.Marker): void {
    this.closeRecordCard()
    this.activeRecord = { group, marker }
    const heading = el('div', 'record-card-heading')
    const close = button('×', () => { this.closeRecordCard(); this.map.getContainer().focus({ preventScroll: true }) }, 'icon-button')
    close.setAttribute('aria-label', 'Close record details')
    heading.append(el('strong', '', `${marker === this.researchMarker ? 'Research subject · ' : ''}${group.records.length} ${group.records.length === 1 ? 'record' : 'records'} at this marker`), close)
    const content = el('div', 'record-hover-card')
    content.tabIndex = 0
    content.setAttribute('aria-label', 'Grouped public records')
    for (const { kind, record } of group.records) {
      const item = el('div', 'record-hover-item')
      item.append(el('strong', '', `${researchLabels[kind]} · ${recordAddress(record)}`))
      for (const [field, label] of Object.entries(researchFields[kind]).filter(([field]) => !['address', 'street_address', 'location'].includes(field) && record[field] != null).slice(0, 7)) {
        item.append(el('p', '', `${label}: ${displayMoneyField(record[field], field)}`))
      }
      content.append(item)
    }
    this.recordCard.replaceChildren(heading, content)
    this.recordCard.hidden = false
    marker.getElement()?.setAttribute('aria-expanded', 'true')
    this.positionRecordCard()
  }

  private positionRecordCard(): void {
    if (!this.activeRecord || this.destroyed) return
    const point = this.map.latLngToContainerPoint(this.activeRecord.marker.getLatLng()), viewport = this.map.getSize()
    if (point.x < 0 || point.y < 0 || point.x > viewport.x || point.y > viewport.y) { this.closeRecordCard(); return }
    const { left, top } = mapCardPosition(point, this.recordCard.getBoundingClientRect(), { width: viewport.x, height: viewport.y })
    this.recordCard.style.left = `${left}px`; this.recordCard.style.top = `${top}px`
  }

  private closeRecordCard(): void {
    this.activeRecord?.marker.getElement()?.setAttribute('aria-expanded', 'false')
    this.activeRecord = undefined
    this.recordCard.hidden = true
  }

  focusResearch(reveal = false): void {
    if (!this.researchRadius) return
    this.map.invalidateSize({ pan: false })
    this.map.fitBounds(this.researchRadius.getBounds(), { padding: [36, 36], maxZoom: 16, animate: false })
    if (reveal) {
      this.researchMarker?.openTooltip()
      const pin = this.researchMarker?.getElement()
      pin?.classList.remove('research-pulse'); void pin?.offsetWidth; pin?.classList.add('research-pulse')
      pin?.focus({ preventScroll: true })
    }
  }

  destroy(): void {
    if (this.preserveViewport) sessionViewport = { center: this.map.getCenter(), zoom: this.map.getZoom() }
    this.destroyed = true
    this.closeRecordCard()
    cancelAnimationFrame(this.layoutFrame)
    this.resize.disconnect()
    // Leaflet's pending zoom transition still reads its pane after remove().
    if (this.map.getContainer().querySelector('.leaflet-zoom-anim')) this.map.once('zoomend', () => this.map.remove())
    else this.map.remove()
  }
}
