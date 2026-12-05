import type { Detail, Property } from '../shared/types'
import type { PipelineStage } from '../shared/pipeline'
import { api, ApiError } from './dom'

export const saveStage = (property: Property, stage: PipelineStage): Promise<Property> =>
  api<Property>(`/properties/${encodeURIComponent(property.id)}`, 'PATCH', { version: property.version, stage })

/** Saves a stage; on a version conflict, hands back the latest detail so a retry uses the current version. */
export async function saveStageReloadingOnConflict(property: Property, stage: PipelineStage, reloaded: (detail: Detail) => void): Promise<Property> {
  try { return await saveStage(property, stage) }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error
    let latest: Detail
    try { latest = await api<Detail>(`/properties/${encodeURIComponent(property.id)}`) }
    catch { throw new ApiError(`${error.message} The latest version could not be loaded; close and reopen this property.`, 409) }
    reloaded(latest)
    throw new ApiError(`${error.message} The latest version is now shown; review it and choose the stage again.`, 409)
  }
}
