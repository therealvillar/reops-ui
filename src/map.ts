import L from 'leaflet'
import type { Bin, Layer, LayerFeature, Property, PropertyResearch, SavedView, TileConfig } from '../shared/types'
import { propertyLabel } from '../shared/property'
import { button, el } from './dom'
import { filterLayerFeatures, isMappable, propertyLayerVisible } from './utils'
import { recordAddress, recordCoordinates, researchFields, researchKinds, researchLabels, type PublicRecord, type ResearchKind } from '../shared/research-data'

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
  private research: PropertyResearch | null = null
  private researchFilterKey = ''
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

  constructor(container: HTMLElement, private openDetail: (id: string) => void, tiles: TileConfig | string) {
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
    this.map.on('dragstart zoomstart', () => { this.fitted = true })
    this.map.on('zoomend', () => this.draw())
    this.resize = new ResizeObserver(() => { if (!this.destroyed) this.map.invalidateSize({ pan: false }) })
    this.resize.observe(container)
    this.layoutFrame = requestAnimationFrame(() => this.map.invalidateSize({ pan: false }))
  }

  update(properties: Property[], bins: Bin[], layers: Layer[], features: Map<string, LayerFeature[]>, view: SavedView): number {
    const visible = (propertyLayerVisible(view) ? properties : []).filter(isMappable)
    const points: Point[] = visible.map(p => ({
      id: p.id, label: propertyLabel(p), latitude: p.latitude!, longitude: p.longitude!,
      color: bins.find(b => b.id === p.binId)?.color ?? '#197e76', propertyId: p.id, layer: 'properties',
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
          popup.append(button('Zoom to group', () => this.map.fitBounds(L.latLngBounds(points.map(p => [p.latitude, p.longitude])), { maxZoom: 18, padding: [30, 30] }), 'button small'))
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

  updateResearch(result: PropertyResearch | null, enabled = new Set<ResearchKind>(researchKinds)): void {
    const filterKey = [...enabled].sort().join(',')
    if (result === this.research && this.researchFilterKey === filterKey) return
    this.research = result
    this.researchFilterKey = filterKey
    this.researchLayer.clearLayers()
    this.researchRadius = undefined
    this.researchMarker = undefined
    if (!result || result.location.latitude === null || result.location.longitude === null) return
    const point: [number, number] = [result.location.latitude, result.location.longitude]
    this.researchRadius = L.circle(point, { radius: result.area.radiusMeters, className: 'research-map-radius', weight: 1, fillOpacity: 0.06 }).addTo(this.researchLayer)
    const symbol = el('span', 'research-map-pin', '⌕')
    const title = `Research only: ${result.location.normalizedAddress ?? result.enteredAddress}`
    this.researchMarker = L.marker(point, { icon: L.divIcon({ html: symbol, className: 'safe-marker', iconSize: [42, 42], iconAnchor: [21, 21] }),
      title, keyboard: true, zIndexOffset: 2000 })
      .bindPopup(el('div', '', `${title}. Not saved to your pipeline.`))
      .bindTooltip(el('span', '', title), { direction: 'top', offset: [0, -18], className: 'research-tooltip' }).addTo(this.researchLayer)
    const groups = new Map<string, { point: [number, number]; records: { kind: ResearchKind; record: PublicRecord }[] }>()
    for (const source of result.area.sources) {
      if (!source.kind || !enabled.has(source.kind) || source.status !== 'ok') continue
      for (const record of source.records) {
        const point = recordCoordinates(record)
        if (!point) continue
        const key = point.join(',')
        const group = groups.get(key) ?? { point, records: [] }
        group.records.push({ kind: source.kind, record }); groups.set(key, group)
      }
    }
    for (const { point, records } of groups.values()) {
      const kinds = [...new Set(records.map(item => item.kind))]
      const symbol = el('span', 'research-record-pin', records.length > 1 ? String(records.length) : researchLabels[kinds[0]].slice(0, 2))
      symbol.style.setProperty('--pin-color', recordColors[kinds[0]])
      const dots = el('span', 'record-type-dots')
      for (const kind of kinds) { const dot = el('i'); dot.style.backgroundColor = recordColors[kind]; dots.append(dot) }
      symbol.append(dots)
      const card = () => {
        const node = el('div', 'record-hover-card')
        for (const { kind, record } of records) {
          const item = el('div', 'record-hover-item')
          item.append(el('strong', '', `${researchLabels[kind]} · ${recordAddress(record)}`))
          for (const [field, label] of Object.entries(researchFields[kind]).filter(([field]) => !['address', 'street_address', 'location'].includes(field) && record[field] != null).slice(0, 7)) {
            item.append(el('p', '', `${label}: ${record[field]}`))
          }
          node.append(item)
        }
        return node
      }
      const title = `${kinds.map(kind => researchLabels[kind]).join(', ')}: ${recordAddress(records[0].record)}`
      const marker = L.marker(point, {
        icon: L.divIcon({ html: symbol, className: 'safe-marker record-marker', iconSize: [32, 32], iconAnchor: [16, 16] }),
        title, keyboard: true, zIndexOffset: 500,
      }).bindTooltip(card, { direction: 'top', className: 'record-tooltip', interactive: true }).bindPopup(card).addTo(this.researchLayer)
      marker.getElement()?.addEventListener('focus', () => marker.openTooltip())
      marker.getElement()?.addEventListener('blur', () => marker.closeTooltip())
    }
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
    sessionViewport = { center: this.map.getCenter(), zoom: this.map.getZoom() }
    this.destroyed = true
    cancelAnimationFrame(this.layoutFrame)
    this.resize.disconnect()
    // Leaflet's pending zoom transition still reads its pane after remove().
    if (this.map.getContainer().querySelector('.leaflet-zoom-anim')) this.map.once('zoomend', () => this.map.remove())
    else this.map.remove()
  }
}
